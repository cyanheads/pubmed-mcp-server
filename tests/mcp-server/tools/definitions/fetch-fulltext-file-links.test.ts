/**
 * @fileoverview End-to-end coverage for the PDF and file links of
 * `pubmed_fetch_fulltext` (#381): the real handler, JATS parser, and PMC file lookup,
 * with NCBI, Europe PMC, and Unpaywall stubbed at their services and the open-data
 * bucket at global `fetch`. The bucket answers with JSON captured from it, or with a
 * listing built in the same form.
 *
 * What the suite holds the step to: a link only for a file PMC lists for the version
 * the article's XML names; an article never lost, changed, or held up past 5 seconds by
 * its lookup; and an article whose files were not checked named as such, so that never
 * reads as "PMC lists no file".
 * @module tests/mcp-server/tools/definitions/fetch-fulltext-file-links.test
 */

import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, getEnrichment } from '@cyanheads/mcp-ts-core/testing';
import { XMLParser } from 'fast-xml-parser';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ORDERED_XML_PARSER_OPTIONS } from '@/services/ncbi/parsing/ordered-xml-parser-options.js';

import { textBlocks } from '../../../_helpers.js';
import {
  BUCKET_HOST,
  bucketJson,
  errorResponse,
  hangingUntilAborted,
  objectResponse,
  stubBucketFetch,
} from '../../../services/pmc-files/_bucket-fixtures.js';
import { refuseNetwork } from '../../../services/pmc-files/_lookup-stub.js';

const mockEFetch = vi.fn();
const mockIdConvert = vi.fn();
const mockGetEpmcService = vi.fn();
const mockGetUnpaywallService = vi.fn();

vi.mock('@/services/ncbi/ncbi-service.js', () => ({
  getNcbiService: () => ({ eFetch: mockEFetch, idConvert: mockIdConvert }),
}));
vi.mock('@/services/europe-pmc/europe-pmc-service.js', () => ({
  getEuropePmcService: () => mockGetEpmcService(),
}));
vi.mock('@/services/unpaywall/unpaywall-service.js', () => ({
  getUnpaywallService: () => mockGetUnpaywallService(),
}));

const { fetchFulltextTool } = await import('@/mcp-server/tools/definitions/fetch-fulltext.tool.js');

refuseNetwork();

// ─── Articles ────────────────────────────────────────────────────────────────

interface StagedArticle {
  /** JATS inside the Results section, after its paragraph. */
  results?: string;
  /** The `pmcid-ver` article ID, `null` for an article whose XML names no version. */
  versionId?: string | null;
}

const fig = (label: string, href: string) =>
  `<fig><label>${label}</label><caption><p>Caption of ${label}.</p></caption><graphic xlink:href="${href}"/></fig>`;
const suppl = (label: string, href?: string) =>
  `<supplementary-material><label>${label}</label>${href ? `<media xlink:href="${href}"/>` : '<p>Described only.</p>'}</supplementary-material>`;

/** An article of two sections; `results` lands in the second. */
function jats(pmcid: string, { versionId = `${pmcid}.1`, results = '' }: StagedArticle = {}) {
  const version = versionId ? `<article-id pub-id-type="pmcid-ver">${versionId}</article-id>` : '';
  return `<article article-type="research-article"><front><article-meta>
<article-id pub-id-type="pmcid">${pmcid}</article-id>${version}
<title-group><article-title>Article ${pmcid}</article-title></title-group>
</article-meta></front><body>
<sec><title>Introduction</title><p>Introduction of ${pmcid}, long enough to be worth cutting.</p></sec>
<sec><title>Results</title><p>Results of ${pmcid}.</p>${results}</sec>
</body></article>`;
}

/** PMC EFetch answers with `articles`, whatever was asked for. */
function efetchAnswers(...articles: string[]): void {
  mockEFetch.mockImplementation(async () =>
    new XMLParser(ORDERED_XML_PARSER_OPTIONS).parse(
      `<pmc-articleset>${articles.join('')}</pmc-articleset>`,
    ),
  );
}

/** PMC11711298 as deposited: five figures, one supplement, and one with no file. */
const OAT_ARTICLE = jats('PMC11711298', {
  versionId: 'PMC11711298.2',
  results: [
    ...[1, 2, 3, 4, 5].map((n) => fig(`FIGURE ${n}`, `TPG2-18-e20549-g00${n}.jpg`)),
    suppl('Table S1', 'TPG2-18-e20549-s001.pdf'),
    suppl('Data S2'),
  ].join(''),
});
const OAT_FOLDER = `https://${BUCKET_HOST}/PMC11711298.2`;

// ─── The bucket ──────────────────────────────────────────────────────────────

const MD5 = '0123456789abcdef0123456789abcdef';

/** The bucket's JSON for `versionId`, listing its PDF and `media`. */
function listing(versionId: string, media: string[] = []): Response {
  const address = (name: string) => `s3://pmc-oa-opendata/${versionId}/${name}?md5=${MD5}`;
  const [pmcid, version] = versionId.split('.');
  return objectResponse(
    JSON.stringify({
      pmcid,
      version: Number(version),
      pdf_url: address(`${versionId}.pdf`),
      ...(media.length > 0 && { media_urls: media.map(address) }),
    }),
  );
}

const versionOf = (url: URL) => url.pathname.split('/')[1] ?? '';

/** The bucket holds the captured JSON files and nothing else. */
const captured = () =>
  stubBucketFetch((url) => {
    expect(url.pathname).toBe(`/${versionOf(url)}/${versionOf(url)}.json`);
    try {
      return objectResponse(bucketJson(versionOf(url)));
    } catch {
      return errorResponse(404, 'NoSuchKey');
    }
  });
const nothingHeld = () => stubBucketFetch(() => errorResponse(404, 'NoSuchKey'));

// ─── Calls ───────────────────────────────────────────────────────────────────

type ToolInput = Parameters<typeof fetchFulltextTool.input.parse>[0];

function start(input: ToolInput, signal?: AbortSignal) {
  const ctx = createMockContext({ errors: fetchFulltextTool.errors, ...(signal && { signal }) });
  const call = Promise.resolve(
    fetchFulltextTool.handler(fetchFulltextTool.input.parse(input), ctx),
  );
  return { ctx, call };
}

/** One call run to its end under the fake clock, with what it returned and how long it took. */
async function run(input: ToolInput) {
  const startedAt = Date.now();
  const { ctx, call } = start(input);
  let elapsedMs = 0;
  const timed = call.then((value) => {
    elapsedMs = Date.now() - startedAt;
    return value;
  });
  await vi.runAllTimersAsync();
  const result = await timed;
  // Nothing internal rides the articles: the strict reading of the schema is the result itself.
  expect(fetchFulltextTool.output.parse(result)).toEqual(result);
  const text = textBlocks(fetchFulltextTool.format!(result))
    .map((block) => block.text)
    .join('\n');
  return { result, text, elapsedMs, notice: getEnrichment(ctx).notice as string | undefined };
}

type Result = Awaited<ReturnType<typeof run>>['result'];

/** The PMC-shaped articles of a result. */
const pmcArticles = ({ articles }: Result) =>
  articles.flatMap((article) => (article.source === 'pmc' ? [article] : []));
const onlyArticle = (result: Result) => {
  const [article, ...others] = pmcArticles(result);
  if (!article || others.length > 0) throw new Error('expected one PMC article');
  return article;
};

const FAILED =
  "PMC's open-data bucket gave no usable answer in time. The returned text is not affected; repeat the call to try again.";
const notChecked = (...ids: string[]) =>
  `Links to the PDF and files could not be checked for ${ids.join(', ')}: ${FAILED}`;
const notLookedUp = (...ids: string[]) =>
  `Links to the PDF and files were not looked up for ${ids.join(', ')}: the copy returned does not name the PMC version its files are kept under. Open the article at its \`pmcUrl\` to find them.`;

const NOTE_WITH_LINKS =
  "> `file` is the name as deposited; `Link` downloads that file from PMC's open-data bucket. An item without a link has no file there that PMC lists: open the article at the PMC link above to view it.";
const NOTE_WITHOUT_LINKS =
  '> `file` is the pointer exactly as deposited — a name inside the PMC deposit, not a fetchable URL. Open the article at the PMC link above to view it.';

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  mockEFetch.mockReset();
  mockIdConvert.mockReset().mockResolvedValue([]);
  mockGetEpmcService.mockReset().mockReturnValue(undefined);
  mockGetUnpaywallService.mockReset().mockReturnValue(undefined);
});

afterEach(() => {
  vi.useRealTimers();
});

// ─── What is linked ──────────────────────────────────────────────────────────

describe('links to the files PMC lists', () => {
  it('links the PDF and every asset whose file is listed, on both surfaces', async () => {
    efetchAnswers(OAT_ARTICLE);
    const fetchMock = captured();
    const { result, text, notice } = await run({ pmcids: ['PMC11711298'] });

    const article = onlyArticle(result);
    expect(article.pdfUrl).toBe(`${OAT_FOLDER}/PMC11711298.2.pdf`);
    expect(article.assets?.map(({ label, href, url }) => ({ label, href, url }))).toEqual([
      ...[1, 2, 3, 4, 5].map((n) => ({
        label: `FIGURE ${n}`,
        href: `TPG2-18-e20549-g00${n}.jpg`,
        url: `${OAT_FOLDER}/TPG2-18-e20549-g00${n}.jpg`,
      })),
      {
        label: 'Table S1',
        href: 'TPG2-18-e20549-s001.pdf',
        url: `${OAT_FOLDER}/TPG2-18-e20549-s001.pdf`,
      },
      { label: 'Data S2', href: undefined, url: undefined },
    ]);

    const lines = text.split('\n');
    expect(lines).toContain(`**PDF:** <${OAT_FOLDER}/PMC11711298.2.pdf>`);
    expect(lines.filter((line) => line.startsWith('Link: '))).toEqual([
      ...[1, 2, 3, 4, 5].map((n) => `Link: <${OAT_FOLDER}/TPG2-18-e20549-g00${n}.jpg>`),
      `Link: <${OAT_FOLDER}/TPG2-18-e20549-s001.pdf>`,
    ]);
    expect(notice).toBeUndefined();
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it('asks for the version the XML names, whatever other versions there are', async () => {
    efetchAnswers(jats('PMC13142837', { versionId: 'PMC13142837.1' }));
    const fetchMock = stubBucketFetch((url) => listing(versionOf(url)));
    const { result } = await run({ pmcids: ['PMC13142837'] });

    expect(onlyArticle(result).pdfUrl).toBe(
      `https://${BUCKET_HOST}/PMC13142837.1/PMC13142837.1.pdf`,
    );
    expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual([
      `https://${BUCKET_HOST}/PMC13142837.1/PMC13142837.1.json`,
    ]);
  });

  it('encodes a file name in the link and keeps `href` as deposited, for each asset naming it', async () => {
    const name = 'usg-24015-Supplementary-Table-1,2.pdf';
    efetchAnswers(
      jats('PMC11222129', { results: `${suppl('Table S1', name)}${suppl('Table S2', name)}` }),
    );
    captured();
    const { result, text } = await run({ pmcids: ['PMC11222129'] });

    const url = `https://${BUCKET_HOST}/PMC11222129.1/usg-24015-Supplementary-Table-1%2C2.pdf`;
    expect(onlyArticle(result).assets).toEqual([
      expect.objectContaining({ label: 'Table S1', href: name, url }),
      expect.objectContaining({ label: 'Table S2', href: name, url }),
    ]);
    expect(text.split(`Link: <${url}>`)).toHaveLength(3);
  });

  it('matches a file by its exact name alone', async () => {
    const video = 'cureus-0008-000000000517-i01.mp4';
    efetchAnswers(
      jats('PMC4818075', {
        results: `${suppl('Video 1', video)}${suppl('Video 2', video.toUpperCase())}${suppl('Video 3', 'cureus-0008-000000000517-i01')}`,
      }),
    );
    captured();
    const { result } = await run({ pmcids: ['PMC4818075'] });
    expect(onlyArticle(result).assets?.map(({ url }) => url)).toEqual([
      `https://${BUCKET_HOST}/PMC4818075.1/${video}`,
      undefined,
      undefined,
    ]);
  });

  it.each([
    ['a version PMC holds without files', 'PMC6910084'],
    ['a version the bucket does not hold (404)', 'PMC2570403'],
  ])('sets no link and says nothing for %s, which is an answer', async (_label, pmcid) => {
    efetchAnswers(jats(pmcid, { results: fig('Figure 1', 'nihms-f1.jpg') }));
    const fetchMock = captured();
    const { result, text, notice } = await run({ pmcids: [pmcid] });

    expect(fetchMock).toHaveBeenCalledOnce();
    const article = onlyArticle(result);
    expect(article).not.toHaveProperty('pdfUrl');
    expect(article.assets?.[0]).not.toHaveProperty('url');
    expect(text).not.toMatch(/\*\*PDF:|^Link: /m);
    expect(notice).toBeUndefined();
  });
});

describe('the note above the asset list', () => {
  const noteFor = async (media: string[]) => {
    efetchAnswers(
      jats('PMC42', { results: `${fig('Figure 1', 'a.jpg')}${fig('Figure 2', 'b.jpg')}` }),
    );
    stubBucketFetch((url) => listing(versionOf(url), media));
    const { text } = await run({ pmcids: ['PMC42'] });
    const lines = text.split('\n');
    return lines[lines.indexOf('#### Assets (2)') + 2];
  };

  it('reads as before when no item is linked', async () => {
    expect(await noteFor([])).toBe(NOTE_WITHOUT_LINKS);
  });

  it.each([
    ['some items are', ['b.jpg']],
    ['every item is', ['a.jpg', 'b.jpg']],
  ])('says what an item without a link lacks when %s linked', async (_label, media) => {
    expect(await noteFor(media)).toBe(NOTE_WITH_LINKS);
  });

  it('claims nothing about PMC’s listing when the lookup failed', async () => {
    efetchAnswers(jats('PMC42', { results: fig('Figure 1', 'a.jpg') }));
    stubBucketFetch(() => errorResponse(403, 'AccessDenied'));
    const { text } = await run({ pmcids: ['PMC42'] });
    expect(text).toContain(NOTE_WITHOUT_LINKS);
    expect(text).not.toContain('PMC lists');
  });
});

// ─── Which articles are looked up ────────────────────────────────────────────

describe('articles from the later tiers', () => {
  /** Europe PMC serves `xml` for whatever is searched. */
  function epmcServes(xml: string, hit: Record<string, unknown> = {}): void {
    const nodes = new XMLParser(ORDERED_XML_PARSER_OPTIONS).parse(xml) as unknown[];
    mockGetEpmcService.mockReturnValue({
      search: vi.fn().mockResolvedValue({
        hits: [
          {
            id: '9858518',
            source: 'MED',
            isOpenAccess: 'Y',
            fullTextIdList: { fullTextId: ['PMC2212422'] },
            ...hit,
          },
        ],
      }),
      fullTextXml: vi.fn().mockResolvedValue({ kind: 'found', xml }),
      parseFullTextXml: () => nodes[0],
    });
  }

  it('links an article Europe PMC served when its XML names a version', async () => {
    efetchAnswers();
    epmcServes(jats('PMC2212422', { results: fig('Figure 1', '981366.f1.jpg') }));
    stubBucketFetch((url) => listing(versionOf(url), ['981366.f1.jpg']));
    const { result, notice } = await run({ pmcids: ['PMC2212422'] });

    const article = onlyArticle(result);
    expect(article.viaSource).toBe('europepmc');
    expect(article.pdfUrl).toBe(`https://${BUCKET_HOST}/PMC2212422.1/PMC2212422.1.pdf`);
    expect(article.assets?.[0]?.url).toBe(`https://${BUCKET_HOST}/PMC2212422.1/981366.f1.jpg`);
    expect(notice).toBeUndefined();
  });

  it('sends no lookup for one whose XML names no version, and says it was not looked up', async () => {
    efetchAnswers();
    epmcServes(jats('PMC11711298', { versionId: null }));
    const fetchMock = captured();
    const { result, notice } = await run({ pmcids: ['PMC11711298'] });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(onlyArticle(result)).not.toHaveProperty('pdfUrl');
    expect(notice).toBe(notLookedUp('PMC11711298'));
  });

  it('says nothing for a preprint outside PMC, which has no files there', async () => {
    efetchAnswers();
    epmcServes(
      jats('PMC1', { versionId: null }).replace(
        /<article-id pub-id-type="pmcid">.*?<\/article-id>/,
        '',
      ),
      { id: 'PPR900001', source: 'PPR', doi: '10.1101/preprint' },
    );
    const fetchMock = captured();
    const { result, notice } = await run({ dois: ['10.1101/preprint'] });

    expect(onlyArticle(result)).toMatchObject({ epmcId: 'PPR900001' });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(notice).toBeUndefined();
  });

  it('leaves an Unpaywall copy as it is beside a linked PMC article', async () => {
    mockIdConvert.mockImplementation(async (ids: string[]) =>
      ids.map((id) => ({ 'requested-id': id, doi: id })),
    );
    efetchAnswers(jats('PMC42'));
    mockGetUnpaywallService.mockReturnValue({
      resolve: vi.fn().mockResolvedValue({
        kind: 'found',
        location: { url: 'https://example.org/oa', host_type: 'repository' },
      }),
      fetchContent: vi.fn().mockResolvedValue({
        kind: 'html',
        fetchedUrl: 'https://example.org/oa',
        body: `<html><body><article><h1>Copy</h1><p>${'Open-access text. '.repeat(40)}</p></article></body></html>`,
      }),
    });
    const fetchMock = stubBucketFetch((url) => listing(versionOf(url)));
    // The extractor runs in a worker, whose own timers need the real clock.
    vi.useRealTimers();
    const { ctx, call } = start({ pmcids: ['PMC42'], dois: ['10.1000/oa'] });
    const result = await call;

    expect(result.articles.map((a) => a.source)).toEqual(['pmc', 'unpaywall']);
    expect(result.articles[0]).toHaveProperty('pdfUrl');
    expect(result.articles[1]).not.toHaveProperty('pdfUrl');
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(getEnrichment(ctx).notice).toBeUndefined();
  });
});

// ─── Filters and budgets ─────────────────────────────────────────────────────

describe('beside the filters and budgets', () => {
  const FIGURED = jats('PMC42', { results: `${fig('Figure 1', 'a.jpg')}${suppl('S1', 'b.pdf')}` });
  const PDF = `https://${BUCKET_HOST}/PMC42.1/PMC42.1.pdf`;
  const linkedFigured = () => stubBucketFetch((url) => listing(versionOf(url), ['a.jpg', 'b.pdf']));

  it.each([
    ['includeAssets: false', { includeAssets: false }, undefined],
    ['a sections filter that leaves them out', { sections: ['Introduction'] }, undefined],
    ['a sections filter that keeps them', { sections: ['Results'] }, 2],
    ['maxSections', { maxSections: 1 }, 2],
    ['a body budget that drops one', { maxCharacters: 148 }, 1],
    ['outline mode', { maxCharacters: 30, overflowMode: 'outline' as const }, undefined],
  ])(
    'returns the PDF link, and links on the assets that survive, under %s',
    async (_label, options, assets) => {
      efetchAnswers(FIGURED);
      linkedFigured();
      const { result } = await run({ pmcids: ['PMC42'], ...options });
      const article = onlyArticle(result);
      expect(article.pdfUrl).toBe(PDF);
      expect(article.assets?.length).toBe(assets);
      expect(article.assets?.every((asset) => asset.url) ?? true).toBe(true);
    },
  );

  it('spends no `maxCharacters` on links', async () => {
    // Room for both sections and the figure (145 characters), not for the supplement after it.
    const budget = { pmcids: ['PMC42'], maxCharacters: 148 };
    efetchAnswers(FIGURED);
    nothingHeld();
    const without = await run(budget);
    linkedFigured();
    const withLinks = await run(budget);

    expect(without.result.truncation).toBeDefined();
    expect(withLinks.result.truncation).toEqual(without.result.truncation);
    expect(onlyArticle(withLinks.result).assets).toHaveLength(1);
  });

  it('counts links against `maxResponseCharacters`', async () => {
    efetchAnswers(FIGURED);
    nothingHeld();
    const ceiling = JSON.stringify(onlyArticle((await run({ pmcids: ['PMC42'] })).result)).length;
    const input = { pmcids: ['PMC42'], maxResponseCharacters: ceiling };
    expect((await run(input)).result.totalReturned).toBe(1);

    linkedFigured();
    const { result } = await run(input);
    expect(result.totalReturned).toBe(0);
    const linked = onlyArticle((await run({ pmcids: ['PMC42'] })).result);
    expect(result.deferred?.nextDeferredCharacters).toBe(JSON.stringify(linked).length);
  });

  it('names a returned article whose lookup failed, and never a deferred one', async () => {
    efetchAnswers(jats('PMC1'), jats('PMC2'), jats('PMC3', { versionId: null }));
    stubBucketFetch(() => errorResponse(403, 'AccessDenied'));
    const input = { pmcids: ['PMC1', 'PMC2', 'PMC3'] };
    const whole = await run(input);
    expect(whole.notice).toBe(`${notChecked('PMC1', 'PMC2')} ${notLookedUp('PMC3')}`);

    const first = whole.result.articles[0];
    const { result, notice } = await run({
      ...input,
      maxResponseCharacters: JSON.stringify(first).length,
    });
    expect(result.deferred?.ids).toEqual(['PMC2', 'PMC3']);
    expect(notice).toMatch(/^Response character budget reached: /);
    expect(notice?.endsWith(` ${notChecked('PMC1')}`)).toBe(true);
    expect(notice).not.toContain('were not looked up');
  });
});

// ─── Lookups that fail ───────────────────────────────────────────────────────

describe('a lookup that fails', () => {
  const FIGURED = jats('PMC42', { results: fig('Figure 1', 'a.jpg') });

  it.each([
    ['HTTP 403', () => errorResponse(403, 'AccessDenied')],
    ['HTTP 503', () => errorResponse(503, 'SlowDown')],
    ['a network error', () => Promise.reject(new TypeError('fetch failed'))],
    ['an unreadable body', () => objectResponse('<html>Sign in</html>')],
    ['JSON that names no article (#391)', () => objectResponse('{}')],
    ['another article’s listing (#391)', () => listing('PMC43.1', ['a.jpg'])],
    ['a hang', hangingUntilAborted],
  ])(
    'returns the article unchanged and names it as not checked, on %s',
    async (_label, respond) => {
      efetchAnswers(FIGURED);
      nothingHeld();
      const untouched = await run({ pmcids: ['PMC42'] });
      expect(untouched.notice).toBeUndefined();

      stubBucketFetch(respond);
      const { result, text, elapsedMs, notice } = await run({ pmcids: ['PMC42'] });
      expect(result).toEqual(untouched.result);
      expect(text).toBe(untouched.text);
      expect(notice).toBe(notChecked('PMC42'));
      expect(elapsedMs).toBeLessThanOrEqual(5_000);
    },
  );

  it('returns ten articles in order when their lookups hang, fail, find nothing, and answer at once', async () => {
    const pmcids = Array.from({ length: 10 }, (_, i) => `PMC${101 + i}`);
    // EFetch answers in an order of its own.
    efetchAnswers(
      ...pmcids.toReversed().map((id) => jats(id, { results: fig('Figure 1', 'a.jpg') })),
    );
    nothingHeld();
    const untouched = await run({ pmcids });

    const startedAt = Date.now();
    const sentAt = new Map<string, number[]>();
    stubBucketFetch((url, init) => {
      const id = versionOf(url).replace(/\.1$/, '');
      sentAt.set(id, [...(sentAt.get(id) ?? []), Date.now() - startedAt]);
      switch (id) {
        case 'PMC102':
          return hangingUntilAborted(url, init);
        case 'PMC103':
          return errorResponse(403, 'AccessDenied');
        case 'PMC105':
          return errorResponse(503, 'SlowDown');
        case 'PMC106':
          return Promise.reject(new TypeError('fetch failed'));
        case 'PMC107':
        case 'PMC108':
          return errorResponse(404, 'NoSuchKey');
        default:
          return listing(`${id}.1`, ['a.jpg']);
      }
    });
    const { result, elapsedMs, notice } = await run({ pmcids });

    const linked = ['PMC101', 'PMC104', 'PMC109', 'PMC110'];
    expect(result.articles.map((a) => a.pmcId)).toEqual(pmcids);
    expect(pmcArticles(result)).toEqual(
      pmcArticles(untouched.result).map((article) => {
        const id = article.pmcId ?? '';
        if (!linked.includes(id)) return article;
        const folder = `https://${BUCKET_HOST}/${id}.1`;
        return {
          ...article,
          pdfUrl: `${folder}/${id}.1.pdf`,
          assets: article.assets?.map((asset) => ({ ...asset, url: `${folder}/a.jpg` })),
        };
      }),
    );
    expect(notice).toBe(notChecked('PMC102', 'PMC103', 'PMC105', 'PMC106'));
    // All ten go out together, and the hang alone sets how long the call takes.
    expect([...sentAt.values()].map(([first]) => first)).toEqual(Array(10).fill(0));
    expect(elapsedMs).toBe(5_000);
  });

  it('ends with the call’s deadline when less than 5 seconds of it are left', async () => {
    const parsed = new XMLParser(ORDERED_XML_PARSER_OPTIONS).parse(
      `<pmc-articleset>${FIGURED}</pmc-articleset>`,
    );
    mockEFetch.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 48_800));
      return parsed;
    });
    stubBucketFetch(hangingUntilAborted);
    const { result, elapsedMs, notice } = await run({ pmcids: ['PMC42'] });
    expect(elapsedMs).toBe(50_000);
    expect(result.totalReturned).toBe(1);
    expect(notice).toBe(notChecked('PMC42'));
  });

  it('sends nothing once the call’s deadline is spent, and says so', async () => {
    const parsed = new XMLParser(ORDERED_XML_PARSER_OPTIONS).parse(
      `<pmc-articleset>${FIGURED}${jats('PMC43')}</pmc-articleset>`,
    );
    mockEFetch.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50_000));
      return parsed;
    });
    const fetchMock = captured();
    const { result, elapsedMs, notice } = await run({ pmcids: ['PMC42', 'PMC43'] });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(elapsedMs).toBe(50_000);
    expect(result.totalReturned).toBe(2);
    expect(notice).toBe(notChecked('PMC42', 'PMC43'));
  });

  it('ends the call when the caller cancels during the lookups', async () => {
    efetchAnswers(FIGURED, jats('PMC43'));
    const started = Promise.withResolvers<void>();
    stubBucketFetch((url, init) => {
      if (versionOf(url) === 'PMC43.1') return errorResponse(403, 'AccessDenied');
      started.resolve();
      return hangingUntilAborted(url, init);
    });
    const controller = new AbortController();
    const { ctx, call } = start({ pmcids: ['PMC42', 'PMC43'] }, controller.signal);
    await started.promise;
    controller.abort(new DOMException('The client went away', 'AbortError'));

    await expect(call).rejects.toMatchObject({ code: JsonRpcErrorCode.RequestCancelled });
    expect(getEnrichment(ctx)).not.toHaveProperty('notice');
  });
});
