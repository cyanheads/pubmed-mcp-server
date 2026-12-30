/**
 * @fileoverview End-to-end coverage for the closing statements of
 * `pubmed_fetch_fulltext` that nothing but their own words identifies (#395), and for
 * its acknowledgments under any usual heading (#399): the real handler, JATS parser and
 * NcbiService behind a stubbed global fetch. The markup is what PMC deposits for the
 * articles named, trimmed.
 * @module tests/mcp-server/tools/definitions/fetch-fulltext-statements.test
 */

import { createMockContext, getEnrichment } from '@cyanheads/mcp-ts-core/testing';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { textBlocks } from '../../../_helpers.js';
import { stubPmcFileLookup } from '../../../services/pmc-files/_lookup-stub.js';

// Before the tool modules load: the fulltext tool reads the server config at import time.
vi.stubEnv('NCBI_API_KEY', '');
vi.stubEnv('NCBI_REQUEST_DELAY_MS', '50');
vi.stubEnv('EUROPEPMC_ENABLED', 'false');
vi.stubEnv('UNPAYWALL_EMAIL', '');

const { initNcbiService } = await import('@/services/ncbi/ncbi-service.js');
const { fetchFulltextTool } = await import('@/mcp-server/tools/definitions/fetch-fulltext.tool.js');

stubPmcFileLookup();

const RESULTS = 'Spine density fell in both groups.';

/** An article with one Results section, `meta` in its metadata and `back` after its body. */
const article = (pmcid: string, { back = '', meta = '' }: { back?: string; meta?: string }) =>
  `<article article-type="research-article"><front><article-meta><article-id pub-id-type="pmcid">${pmcid}</article-id><article-id pub-id-type="pmcid-ver">${pmcid}.1</article-id><title-group><article-title>Article ${pmcid}</article-title></title-group>${meta}</article-meta></front><body><sec><title>Results</title><p>${RESULTS}</p></sec></body><back>${back}</back></article>`;

const notes = (...footnotes: string[]) => `<author-notes>${footnotes.join('')}</author-notes>`;
const fn = (type: string, text: string) => `<fn fn-type="${type}"><p>${text}</p></fn>`;
const sec = (title: string, text: string) => `<sec><title>${title}</title><p>${text}</p></sec>`;

const NO_INTERESTS = 'The authors declare no competing financial interests.';
const CONTRIBUTIONS = 'S.C. designed research; L.O.V. wrote the paper.';
const THANKS_AND_GRANT =
  'We thank Marc Schönwiesner for his support. This work was supported by Grant PO 548/18-1 by the Deutsche Forschungsgemeinschaft to S.P.';
const THANKS = 'The authors thank the participants of the Swiss cohort.';
const GRANT = 'The cohort is funded by the Swiss MS Society.';
const FUNDED_THANKS = `This work was supported and funded by GSK. ${THANKS}`;

const ARTICLES: Record<string, string> = {
  // eNeuro types the sentence `other` and heads it with nothing.
  '9121914': article('PMC9121914', {
    meta: notes(
      fn('other', NO_INTERESTS),
      fn('con', `Author contributions: ${CONTRIBUTIONS}`),
      fn('other', 'S.C.’s present address: Sanofi, Cambridge, MA 01241.'),
    ),
  }),
  // As eNeuro has deposited its thanks and grants since 2026.
  '13649639': article('PMC13649639', {
    meta: notes(fn('COI-statement', NO_INTERESTS), fn('other', THANKS_AND_GRANT)),
  }),
  '10827899': article('PMC10827899', {
    back: `<ack><title>Acknowledgements</title><p>${THANKS}</p></ack>${sec('Funding', GRANT)}`,
  }),
  // The untitled <ack> of most articles, which the response titles `Acknowledgments`.
  '10506534': article('PMC10506534', { back: `<ack><p>${THANKS}</p></ack>` }),
  '13393110': article('PMC13393110', {
    back: `<ack><title>Notes</title><p><bold>Acknowledgments.</bold> ${THANKS}</p></ack>`,
  }),
  '12936911': article('PMC12936911', {
    back: sec('Acknowledgements and funding', `${THANKS} ${GRANT}`),
  }),
  '6332149': article('PMC6332149', { back: sec('Funding', GRANT) }),
  '12949228': article('PMC12949228', {
    back: `<ack><title>Acknowledgements</title><p>${FUNDED_THANKS}</p></ack>`,
  }),
};

let fetchSpy: ReturnType<typeof vi.spyOn>;

beforeAll(() => {
  fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = new URL(String(input));
    const xml = ARTICLES[url.searchParams.get('id') ?? ''];
    if (!url.pathname.endsWith('/efetch.fcgi') || !xml)
      throw new Error(`unexpected request ${url.href}`);
    return new Response(`<?xml version="1.0"?><pmc-articleset>${xml}</pmc-articleset>`);
  });
  initNcbiService();
});

afterAll(() => {
  fetchSpy.mockRestore();
  vi.unstubAllEnvs();
});

/** One article's sections in `structuredContent`, its `content[]` text, and the notice. */
async function fetchArticle(pmcid: string, sections?: string[]) {
  const ctx = createMockContext({ errors: fetchFulltextTool.errors });
  const result = await fetchFulltextTool.handler(
    fetchFulltextTool.input.parse({ pmcids: [pmcid], ...(sections && { sections }) }),
    ctx,
  );
  const [found] = result.articles;
  if (found?.source !== 'pmc') throw new Error('expected a pmc article');
  const text = textBlocks(fetchFulltextTool.format!(result))
    .map((block) => block.text)
    .join('\n');
  return { notice: getEnrichment(ctx).notice, sections: found.sections, text };
}

const COMPETING = { title: 'Competing Interests', text: NO_INTERESTS };

describe('a competing-interest statement with no heading or type (#395)', () => {
  it('comes back as a section of its own on both surfaces, and an address does not', async () => {
    const { notice, sections, text } = await fetchArticle('PMC9121914');

    expect(sections).toEqual([
      { title: 'Results', text: RESULTS },
      COMPETING,
      { title: 'Author contributions', text: CONTRIBUTIONS },
    ]);
    expect(text).toContain(`#### Competing Interests\n${NO_INTERESTS}`);
    expect(text).not.toContain('Sanofi');
    expect(notice).toBeUndefined();
  });

  it.each([
    'competing interests',
    'Conflict of Interest',
    'disclosures',
    'declarations of interest',
  ])('is found by %j, with no miss', async (term) => {
    const { notice, sections, text } = await fetchArticle('PMC9121914', [term]);

    expect(sections).toEqual([COMPETING]);
    expect(text).toContain(NO_INTERESTS);
    expect(text).not.toContain(RESULTS);
    expect(notice).toBeUndefined();
  });
});

describe('acknowledgments under any usual heading (#399)', () => {
  const SPELLINGS = ['acknowledgments', 'acknowledgements', 'Acknowledgment', 'ACKNOWLEDGEMENT'];

  it.each(SPELLINGS)('are found by %j, under the title they have', async (term) => {
    for (const [pmcid, title, text] of [
      ['PMC10827899', 'Acknowledgements', THANKS],
      ['PMC10506534', 'Acknowledgments', THANKS],
      ['PMC13393110', 'Notes', `Acknowledgments. ${THANKS}`],
      ['PMC12936911', 'Acknowledgements and funding', `${THANKS} ${GRANT}`],
      ['PMC13649639', 'Acknowledgments and Funding', THANKS_AND_GRANT],
    ] as const) {
      const found = await fetchArticle(pmcid, [term]);
      expect(found.sections, pmcid).toEqual([{ title, text }]);
      expect(found.text, pmcid).toContain(`#### ${title}\n${text}`);
      expect(found.notice, pmcid).toBeUndefined();
    }
  });

  it('are not what `funding` asks for, unless the heading names both', async () => {
    const titled = async (pmcid: string) =>
      (await fetchArticle(pmcid, ['funding'])).sections.map((section) => section.title);
    expect(await titled('PMC10827899')).toEqual(['Funding']);
    expect(await titled('PMC12936911')).toEqual(['Acknowledgements and funding']);
    expect(await titled('PMC13649639')).toEqual(['Acknowledgments and Funding']);
    const { notice, sections } = await fetchArticle('PMC10506534', ['funding']);
    expect(sections).toEqual([]);
    expect(notice).toContain(
      'matched the requested section filter (funding) for article PMC10506534',
    );
  });

  it('are what `funding` asks for when they say who funded the work', async () => {
    const acknowledgements = { title: 'Acknowledgements', text: FUNDED_THANKS };
    const both = await fetchArticle('PMC12949228', ['Results', 'funding']);
    expect(both.sections).toEqual([{ title: 'Results', text: RESULTS }, acknowledgements]);
    expect(both.text).toContain(`#### Acknowledgements\n${FUNDED_THANKS}`);
    expect(both.notice).toBeUndefined();

    const byTitle = await fetchArticle('PMC12949228', ['acknowledg']);
    expect(byTitle.sections).toEqual([acknowledgements]);
  });

  it('are found beside the other terms of the call, each once, in document order', async () => {
    const { notice, sections } = await fetchArticle('PMC10827899', [
      'acknowledgements',
      'acknowledgments',
      'sources of funding',
      'results',
    ]);
    expect(sections.map((section) => section.title)).toEqual([
      'Results',
      'Acknowledgements',
      'Funding',
    ]);
    expect(notice).toBeUndefined();
  });

  it('are reported missing where the article has none', async () => {
    const { notice, sections } = await fetchArticle('PMC6332149', ['acknowledgments']);
    expect(sections).toEqual([]);
    expect(notice).toContain(
      'matched the requested section filter (acknowledgments) for article PMC6332149',
    );
  });

  it('are named among the subjects the filter knows', () => {
    const { description = '' } = fetchFulltextTool.input.shape.sections;
    expect(description).toMatch(/The subjects are [^.]*\backnowledgments\b[^.]*\./);
  });
});
