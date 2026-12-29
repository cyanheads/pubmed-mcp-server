/**
 * @fileoverview What `pubmed_fetch_fulltext` returns for supplementary files deposited
 * outside `<supplementary-material>`, or several in one (#387): the entries and their
 * links on both surfaces, and what the `sections` filter, `includeAssets`, and the
 * character budget do with them. The real handler and JATS parser run, with NCBI, Europe
 * PMC, Unpaywall, and the PMC file lookup stubbed at their services.
 * `pmc-asset-files.test.ts` covers which element is read as what.
 * @module tests/mcp-server/tools/definitions/fetch-fulltext-supplementary-files.test
 */

import { createMockContext, getEnrichment } from '@cyanheads/mcp-ts-core/testing';
import { XMLParser } from 'fast-xml-parser';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ORDERED_XML_PARSER_OPTIONS } from '@/services/ncbi/parsing/ordered-xml-parser-options.js';

import { textBlocks } from '../../../_helpers.js';
import { stubPmcFileLookup } from '../../../services/pmc-files/_lookup-stub.js';

const mockEFetch = vi.fn();

vi.mock('@/services/ncbi/ncbi-service.js', () => ({
  getNcbiService: () => ({ eFetch: mockEFetch, idConvert: vi.fn().mockResolvedValue([]) }),
}));
vi.mock('@/services/europe-pmc/europe-pmc-service.js', () => ({
  getEuropePmcService: () => undefined,
}));
vi.mock('@/services/unpaywall/unpaywall-service.js', () => ({
  getUnpaywallService: () => undefined,
}));

const { fetchFulltextTool } = await import('@/mcp-server/tools/definitions/fetch-fulltext.tool.js');

const lookup = stubPmcFileLookup();

const FOLDER = 'https://pmc-oa-opendata.s3.amazonaws.com/PMC1.1';

/** PMC lists `names` for the article. */
function pmcLists(...names: string[]): void {
  lookup.mockResolvedValue({
    versionId: 'PMC1.1',
    isRetracted: false,
    media: new Map(names.map((name) => [name, { md5: '', name, url: `${FOLDER}/${name}` }])),
  });
}

const section = (title: string, content: string) => `<sec><title>${title}</title>${content}</sec>`;

const inline = (href: string, words: string) =>
  `<inline-supplementary-material xlink:href="${href}">${words}</inline-supplementary-material>`;

/** One article in the three forms: a lone `<media>`, links in sentences, and an item of two files. */
const ARTICLE = [
  section(
    'Methods',
    `<p>Primers are in ${inline('s001.pdf', 'Supplement 1')}, and counts in ${inline('s002.csv', 'Table S2')}.</p>`,
  ),
  section('Results', `<p>Counts rose (${inline('s001.pdf', 'Supplement 1')}, Fig. S1).</p>`),
  section(
    'Additional files',
    '<p><media id="MOESM1" xlink:href="MOESM1_ESM.doc"><label>Additional file 1:</label><caption><p>Survey. (DOC 80 kb)</p></caption></media></p>',
  ),
  section(
    'Supplementary Data',
    '<supplementary-material id="PMC_1"><caption><title>All data</title></caption><media xlink:href="index.html"/><media xlink:href="all.zip"/></supplementary-material>' +
      '<supplementary-material id="SD1"><media xlink:href="s001.pdf"/></supplementary-material>',
  ),
].join('');

beforeEach(() => {
  mockEFetch
    .mockReset()
    .mockImplementation(async () =>
      new XMLParser(ORDERED_XML_PARSER_OPTIONS).parse(
        `<pmc-articleset><article><front><article-meta><article-id pub-id-type="pmcid">PMC1</article-id><article-id pub-id-type="pmcid-ver">PMC1.1</article-id></article-meta></front><body>${ARTICLE}</body></article></pmc-articleset>`,
      ),
    );
});

/** One call for the article, as each surface carries it. */
async function fetchArticle(options: Record<string, unknown> = {}) {
  const ctx = createMockContext({ errors: fetchFulltextTool.errors });
  const input = fetchFulltextTool.input.parse({ pmcids: ['PMC1'], ...options });
  const result = await fetchFulltextTool.handler(input, ctx);
  // Nothing the parser keeps for the filter rides out: the schema's strict reading is the result itself.
  expect(fetchFulltextTool.output.parse(result)).toEqual(result);
  const [article] = result.articles;
  if (article?.source !== 'pmc') throw new Error('expected one PMC article');
  const text = textBlocks(fetchFulltextTool.format!(result))
    .map((block) => block.text)
    .join('\n');
  return { article, result, text, notice: getEnrichment(ctx).notice as string | undefined };
}

const SUPPLEMENT = { assetType: 'supplementary-material' };

describe('supplementary files on both surfaces (#387)', () => {
  it('lists each file once, linked when PMC lists it', async () => {
    pmcLists('s001.pdf', 's002.csv', 'MOESM1_ESM.doc', 'all.zip');
    const { article, text } = await fetchArticle();

    expect(article.assets).toEqual([
      {
        ...SUPPLEMENT,
        label: 'Table S2',
        sectionTitle: 'Methods',
        href: 's002.csv',
        url: `${FOLDER}/s002.csv`,
      },
      {
        ...SUPPLEMENT,
        id: 'MOESM1',
        label: 'Additional file 1',
        caption: 'Survey. (DOC 80 kb)',
        sectionTitle: 'Additional files',
        href: 'MOESM1_ESM.doc',
        url: `${FOLDER}/MOESM1_ESM.doc`,
      },
      {
        ...SUPPLEMENT,
        id: 'PMC_1',
        caption: 'All data',
        sectionTitle: 'Supplementary Data',
        href: 'index.html',
      },
      {
        ...SUPPLEMENT,
        id: 'PMC_1',
        caption: 'All data',
        sectionTitle: 'Supplementary Data',
        href: 'all.zip',
        url: `${FOLDER}/all.zip`,
      },
      {
        ...SUPPLEMENT,
        id: 'SD1',
        label: 'Supplement 1',
        sectionTitle: 'Supplementary Data',
        href: 's001.pdf',
        url: `${FOLDER}/s001.pdf`,
      },
    ]);

    expect(text).toContain('#### Assets (5)');
    for (const { href, url } of article.assets ?? []) {
      expect(text.split(`file: ${href}*`), href).toHaveLength(2);
      if (url) expect(text).toContain(`Link: <${url}>`);
    }
    expect(text).toContain('##### Additional file 1 — Survey. (DOC 80 kb)');
  });

  it('leaves a link’s words in its sentence and a marker where a file was lifted', async () => {
    const { article } = await fetchArticle();
    expect(article.sections.map(({ title, text }) => [title, text])).toEqual([
      ['Methods', 'Primers are in Supplement 1, and counts in Table S2.'],
      ['Results', 'Counts rose (Supplement 1, Fig. S1).'],
      ['Additional files', '[Supplementary: Additional file 1]'],
      ['Supplementary Data', '[Supplementary]\n\n[Supplementary]'],
    ]);
  });

  it('removes every marker with `includeAssets: false`, one an item took no label from included', async () => {
    const { article, text } = await fetchArticle({ includeAssets: false });
    expect(article).not.toHaveProperty('assets');
    expect(article.sections.map((entry) => entry.text)).toEqual([
      'Primers are in Supplement 1, and counts in Table S2.',
      'Counts rose (Supplement 1, Fig. S1).',
      '',
      '',
    ]);
    expect(text).not.toContain('Supplementary]');
  });
});

describe('the `sections` filter and a supplementary file (#387)', () => {
  it.each([
    [['Methods'], ['s002.csv', 's001.pdf']],
    // Linked from both and listed by neither: the same file, whichever section is asked for.
    [['Results'], ['s001.pdf']],
    [['Additional files'], ['MOESM1_ESM.doc']],
    [['Supplementary Data'], ['index.html', 'all.zip', 's001.pdf']],
  ])('returns with %j the files that section links', async (sections, files) => {
    const { article } = await fetchArticle({ sections });
    expect(article.sections.map(({ title }) => title)).toEqual(sections);
    expect(article.assets?.map(({ href }) => href)).toEqual(files);
  });
});

describe('the character budget and a supplementary file (#387)', () => {
  /** The four sections' text, all of it body: what is left of a budget goes to the files. */
  const BODY = 154;

  it('counts each file, and names the dropped ones apart where they share a name', async () => {
    const { article, result, text } = await fetchArticle({ maxCharacters: BODY + 60 });
    // `Table S2` + `s002.csv`, then the additional file's 50 characters do not fit.
    expect(article.assets?.map(({ href }) => href)).toEqual(['s002.csv']);
    expect(result.truncation?.articles[0]?.omittedAssetNames).toEqual([
      'Additional file 1',
      'PMC_1 (index.html)',
      'PMC_1 (all.zip)',
      'Supplement 1',
    ]);
    expect(text).toContain(
      '4 asset(s) dropped whole: Additional file 1, PMC_1 (index.html), PMC_1 (all.zip), Supplement 1\n',
    );
  });

  it('leaves an article whole that fits', async () => {
    const { article, result } = await fetchArticle({ maxCharacters: 1_000 });
    expect(result.truncation).toBeUndefined();
    expect(article.assets).toHaveLength(5);
  });
});
