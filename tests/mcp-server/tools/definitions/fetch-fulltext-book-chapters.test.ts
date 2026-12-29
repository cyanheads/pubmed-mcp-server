/**
 * @fileoverview End-to-end coverage for the NCBI Bookshelf chapters of
 * `pubmed_fetch_fulltext` (#382): the real handler, NcbiService, EuropePmcService, and
 * chapter reader, behind a stubbed global `fetch`, with Unpaywall stubbed at its service.
 *
 * The chapters are hand-written BITS fragments: their markup is what Europe PMC's
 * `bookXML` sends, their words are not from any chapter. The refusal and failure bodies
 * are what Europe PMC answers. Reading the markup itself is covered in
 * `tests/services/ncbi/parsing/book-chapter-parser.test.ts`.
 * @module tests/mcp-server/tools/definitions/fetch-fulltext-book-chapters.test
 */

import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { textBlocks } from '../../../_helpers.js';
import {
  ADA_WHOLE_BOOK_XML,
  articleSetXml,
  STATPEARLS_CHAPTER_XML,
} from '../../../services/ncbi/parsing/_book-fixtures.js';
import { stubPmcFileLookup } from '../../../services/pmc-files/_lookup-stub.js';

const mockGetUnpaywallService = vi.fn();
vi.mock('@/services/unpaywall/unpaywall-service.js', () => ({
  getUnpaywallService: () => mockGetUnpaywallService(),
}));
// The real extractor runs in a worker, whose start a loaded machine can hold past a test's time.
vi.mock('@/services/unpaywall/html-extraction.js', () => ({
  extractHtml: async () => ({ content: 'The tide rises and falls.' }),
}));

// Before the tool modules load: the services read the server config once.
vi.stubEnv('NCBI_API_KEY', '');
vi.stubEnv('NCBI_REQUEST_DELAY_MS', '50');
vi.stubEnv('EUROPEPMC_ENABLED', 'true');
vi.stubEnv('EUROPEPMC_REQUEST_DELAY_MS', '50');
vi.stubEnv('EUROPEPMC_MAX_RETRIES', '0');

const { initNcbiService } = await import('@/services/ncbi/ncbi-service.js');
const { initEuropePmcService } = await import('@/services/europe-pmc/europe-pmc-service.js');
const { fetchFulltextTool } = await import('@/mcp-server/tools/definitions/fetch-fulltext.tool.js');

const lookupPmcFiles = stubPmcFileLookup();

// ─── Records ─────────────────────────────────────────────────────────────────

const CHAPTER = '28613623';
const OTHER_CHAPTER = '20301425';
const WHOLE_BOOK = '28813131';

interface ChapterXml {
  back?: string;
  body?: string;
  bookTitle?: string;
  /** Dates of the chapter, as `<pub-history>` or `<pub-date>`. */
  dates?: string;
  partMeta?: string;
  title?: string;
}

const updated = (year: number, month?: number, day?: number) =>
  `<pub-history><date date-type="updated">${day ? `<day>${day}</day>` : ''}${month ? `<month>${month}</month>` : ''}<year>${year}</year></date></pub-history>`;

const INTRODUCTION = '<sec><title>Introduction</title><p>Water rises twice a day.</p></sec>';
const MANAGEMENT =
  '<sec><title>Management</title><p>Move the boats.</p><sec><title>Surgery</title><p>Shorten the mooring lines.</p></sec></sec>';

/** A chapter as `bookXML` sends it, dated 2025-02-26 unless `dates` says otherwise. */
const chapterXml = ({
  back = '',
  body = INTRODUCTION + MANAGEMENT,
  bookTitle = 'Handbook of Tides',
  dates = updated(2025, 2, 26),
  partMeta = '',
  title = 'Spring Tides',
}: ChapterXml = {}) =>
  `<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE book-part-wrapper PUBLIC "-//NLM//DTD BITS Book Interchange DTD v2.0 20151225//EN" "BITS-book2.dtd"><book-part-wrapper content-type="chapter"><book-meta><book-title-group><book-title>${bookTitle}</book-title></book-title-group><publisher><publisher-name>Harbour Press</publisher-name></publisher><permissions><license xlink:href="https://license.example/nc-nd"><license-p>Share it unchanged.</license-p></license></permissions></book-meta><book-part book-part-type="chapter"><book-part-meta><title-group><title>${title}</title></title-group><contrib-group><contrib contrib-type="author"><name><surname>Pool</surname><given-names>A</given-names></name></contrib></contrib-group>${dates}${partMeta}</book-part-meta><body>${body}</body><back>${back}</back></book-part></book-part-wrapper>`;

const CONTENTS_LINE = 'Neap Tides in Harbours';
const WRAPPED_BOOK = `<book-part-wrapper content-type="toc"><book-meta><book-title-group><book-title>Handbook of Tides</book-title></book-title-group></book-meta><toc><toc-entry><title>${CONTENTS_LINE}</title></toc-entry></toc></book-part-wrapper>`;
const BARE_BOOK = `<book-part book-part-type="toc"><book-meta><book-title-group><book-title>Handbook of Tides</book-title></book-title-group></book-meta><body><list list-type="simple"><list-item><p><related-object link-type="booklink">${CONTENTS_LINE}</related-object></p></list-item></list></body></book-part>`;

/** Europe PMC's answer, under HTTP 200, for a record it holds no text for. */
const REFUSAL =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><ns4:fullTextXMLBean xmlns:slx="http://www.scholix.org" xmlns:epmc="https://www.europepmc.org/data" xmlns:ns4="http://webservice.cdb.ebi.ac.uk/"><fullTextXML><pmId>41325508</pmId><message>Article is not either Open Access article or a valid NBK/PM ID</message><isOpenAccess>N</isOpenAccess></fullTextXML></ns4:fullTextXMLBean>';

/** A report Bookshelf keeps as its executive summary alone, its book's title broken as deposited. */
const REPORT = '17313907';
const SUMMARY_LINE = 'The harbour should buy two gauges.';
const SUMMARIES_BOOK = 'NIHR Health Technology Assessment programme: Executive\nSummaries';
const SUMMARY_XML = chapterXml({
  body: `<sec><title>Background</title><p>Harbours flood.</p></sec><sec><title>Results</title><p>${SUMMARY_LINE}</p><sec><title>Costs</title><p>A gauge costs little.</p></sec></sec>`,
  bookTitle: SUMMARIES_BOOK,
});

const pageOf = (pmid: string) => `https://www.ncbi.nlm.nih.gov/books/NBK${pmid}/`;

/** What a Europe PMC search returns for a Bookshelf record. */
const bookHit = (pmid: string, fields: Record<string, unknown> = {}) => ({
  id: pmid,
  source: 'MED',
  pmid,
  title: 'Spring Tides.',
  isOpenAccess: 'Y',
  hasBook: 'Y',
  bookid: `NBK${pmid}`,
  bookOrReportDetails: { publisher: 'Harbour Press, Hull (UK)' },
  firstPublicationDate: '2025-02-26',
  ...fields,
});

/** An article, open access in Europe PMC and in PMC, though the ID Converter places none here. */
const articleHit = (pmid: string, fields: Record<string, unknown> = {}) => ({
  id: pmid,
  source: 'MED',
  pmid,
  title: 'An article.',
  isOpenAccess: 'Y',
  hasBook: 'N',
  fullTextIdList: { fullTextId: [`PMC${pmid}`] },
  firstPublicationDate: '2025-02-26',
  ...fields,
});
const articleJats = (pmid: string, body = '<sec><title>Methods</title><p>Read it.</p></sec>') =>
  `<article><front><article-meta><article-id pub-id-type="pmcid">PMC${pmid}</article-id><article-id pub-id-type="pmcid-ver">PMC${pmid}.1</article-id><article-id pub-id-type="pmid">${pmid}</article-id><title-group><article-title>An article</article-title></title-group></article-meta></front><body>${body}</body></article>`;

// ─── Upstream stub ───────────────────────────────────────────────────────────

/** Search answers, by PMID or lower-cased DOI. */
const hits = new Map<string, Record<string, unknown>>();
/** `bookXML` answers by id: a body sent under HTTP 200, or a status to fail with. */
const bookXml = new Map<string, string | number>();
const fullTextXml = new Map<string, string>();
/** PubMed's EFetch body for the DOI lookup. */
let pubmedXml = articleSetXml();
/** The status a search fails with. */
let searchStatus = 200;
let requested: string[] = [];

const answer = (body: string | number | undefined) =>
  typeof body === 'string'
    ? new Response(body, { headers: { 'content-type': 'application/xml' } })
    : new Response(`{"status":${body ?? 404},"error":"Internal Server Error"}`, {
        status: body ?? 404,
      });

function upstream(url: URL): Response {
  if (url.pathname.includes('/idconv/')) {
    const idType = url.searchParams.get('idtype') ?? '';
    const ids = (url.searchParams.get('ids') ?? '').split(',');
    return Response.json({
      status: 'ok',
      records: ids.map((id) => ({
        'requested-id': id,
        [idType]: idType === 'pmid' ? Number(id) : id,
        status: 'error',
        errmsg: 'Identifier not found in PMC',
      })),
    });
  }
  if (url.pathname.endsWith('/efetch.fcgi')) return new Response(pubmedXml);
  if (url.pathname.endsWith('/search')) {
    if (searchStatus !== 200) return answer(searchStatus);
    const query = url.searchParams.get('query') ?? '';
    const id = query.match(/^EXT_ID:(\d+) AND SRC:MED$/)?.[1] ?? query.match(/^DOI:"(.+)"$/)?.[1];
    const hit = hits.get(id?.toLowerCase() ?? '');
    return Response.json({
      version: '6.9',
      hitCount: hit ? 1 : 0,
      resultList: { result: hit ? [hit] : [] },
    });
  }
  const [, id = '', endpoint] = url.pathname.match(/\/rest\/([^/]+)\/(bookXML|fullTextXML)$/) ?? [];
  if (endpoint === 'bookXML') return answer(bookXml.get(id));
  if (endpoint === 'fullTextXML') return answer(fullTextXml.get(id));
  throw new Error(`unexpected request ${url.href}`);
}

/** Serve `pmid` as a chapter Europe PMC holds. */
function serveChapter(pmid: string, xml = chapterXml(), hit: Record<string, unknown> = {}): void {
  hits.set(pmid, bookHit(pmid, hit));
  bookXml.set(pmid, xml);
}
function serveArticle(pmid: string, xml = articleJats(pmid), hit: Record<string, unknown> = {}) {
  hits.set(pmid, articleHit(pmid, hit));
  fullTextXml.set(`PMC${pmid}`, xml);
}

const mockResolve = vi.fn();
const mockFetchContent = vi.fn();
/** Run the Unpaywall tier, with no copy of anything unless a test says otherwise. */
function withUnpaywall(): void {
  mockGetUnpaywallService.mockReturnValue({ resolve: mockResolve, fetchContent: mockFetchContent });
}
/** Run the Unpaywall tier with a copy, as a web page, of whatever it is asked for. */
function withUnpaywallCopy(): void {
  withUnpaywall();
  const url = 'https://oa.example/book';
  mockResolve.mockResolvedValue({ kind: 'found', location: { url } });
  mockFetchContent.mockResolvedValue({ kind: 'html', fetchedUrl: url, body: '<html/>' });
}

beforeAll(() => {
  vi.stubGlobal('fetch', async (input: string | URL | Request) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    requested.push(url.pathname.replace('/europepmc/webservices/rest', ''));
    return upstream(url);
  });
  initNcbiService();
  initEuropePmcService();
});

beforeEach(() => {
  for (const table of [hits, bookXml, fullTextXml]) table.clear();
  requested = [];
  pubmedXml = articleSetXml();
  searchStatus = 200;
  mockGetUnpaywallService.mockReset().mockReturnValue(undefined);
  mockResolve.mockReset().mockResolvedValue({ kind: 'no-oa', reason: 'No open-access copy' });
  mockFetchContent.mockReset();
});

afterAll(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

// ─── Calls ───────────────────────────────────────────────────────────────────

type ToolInput = Parameters<typeof runToolContract<typeof fetchFulltextTool>>[1];
type Output = Awaited<ReturnType<typeof fetchFulltextTool.handler>> & {
  notice?: string;
  truncated?: boolean;
};

async function call(input: ToolInput) {
  const result = await runToolContract(fetchFulltextTool, input);
  expect(result.isError).toBeFalsy();
  const text = textBlocks(result.content)
    .map((block) => block.text)
    .join('\n');
  return { output: result.structuredContent as unknown as Output, text };
}

/** The article at `index`, narrowed to the structured shape. */
function structured(output: Output, index = 0) {
  const article = output.articles[index];
  if (article?.source !== 'pmc') throw new Error(`article ${index} is not structured`);
  return article;
}

const titles = (output: Output) => structured(output).sections.map((section) => section.title);
const bookRequests = () => requested.filter((path) => path.endsWith('/bookXML'));
/** One id's miss as its reason, then what Europe PMC reported. */
function missOf(output: Output, id: string) {
  const entry = output.unavailable?.find((miss) => miss.id === id);
  const { outcome, detail } = entry?.triedTiers.find((tier) => tier.tier === 'europepmc') ?? {};
  return { reason: entry?.reason, outcome, detail };
}

// ─── A chapter ───────────────────────────────────────────────────────────────

describe('a chapter Europe PMC holds (#382)', () => {
  it('comes back as structured text with its book, on both output surfaces', async () => {
    serveChapter(CHAPTER);

    const { output, text } = await call({ pmids: [CHAPTER] });

    expect(bookRequests()).toEqual([`/${CHAPTER}/bookXML`]);
    expect(output.articles).toEqual([
      {
        source: 'pmc',
        viaSource: 'europepmc',
        epmcId: CHAPTER,
        epmcSource: 'MED',
        pmid: CHAPTER,
        pubmedUrl: `https://pubmed.ncbi.nlm.nih.gov/${CHAPTER}/`,
        title: 'Spring Tides',
        authors: [{ lastName: 'Pool', givenNames: 'A' }],
        licenses: [{ text: 'Share it unchanged.', urls: ['https://license.example/nc-nd'] }],
        book: {
          title: 'Handbook of Tides',
          publisher: 'Harbour Press',
          accession: `NBK${CHAPTER}`,
          url: pageOf(CHAPTER),
          lastUpdated: '2025-02-26',
        },
        sections: [
          { title: 'Introduction', text: 'Water rises twice a day.' },
          {
            title: 'Management',
            text: 'Move the boats.',
            subsections: [{ title: 'Surgery', text: 'Shorten the mooring lines.' }],
          },
        ],
      },
    ]);
    expect(output.unavailable).toBeUndefined();
    expect(output.notice).toBeUndefined();

    expect(text).toContain('**Source:** Europe PMC (structured BITS, source: MED)');
    expect(text).toContain('**Book:** Handbook of Tides — Harbour Press');
    expect(text).toContain(`**Bookshelf ID:** NBK${CHAPTER}`);
    expect(text).toContain(`**Bookshelf:** <${pageOf(CHAPTER)}>`);
    expect(text).toContain('**Last updated:** 2025-02-26');
    expect(text).toContain('Share it unchanged.');
    expect(text).toContain('#### Management\nMove the boats.');
    expect(text).toContain('##### Surgery\nShorten the mooring lines.');
    expect(text).not.toMatch(/\*\*(?:PMCID|PMC|Published):\*\*/);
  });

  it('is found by its DOI, and takes the DOI Europe PMC has when its own text states none', async () => {
    const doi = '10.1000/Tides_16';
    hits.set(doi.toLowerCase(), bookHit(CHAPTER, { doi }));
    bookXml.set(CHAPTER, chapterXml());

    const { output, text } = await call({ dois: [doi] });

    expect(structured(output)).toMatchObject({ doi, pmid: CHAPTER, epmcId: CHAPTER });
    expect(text).toContain(`**DOI:** ${doi}`);
  });

  it('is fetched and returned once for a PMID and a DOI that both name it', async () => {
    serveChapter(CHAPTER);
    hits.set('10.1000/tides_16', bookHit(CHAPTER, { doi: '10.1000/tides_16' }));

    const { output } = await call({ pmids: [CHAPTER], dois: ['10.1000/tides_16'] });

    expect(output.articles.map((article) => article.pmid)).toEqual([CHAPTER]);
    expect(output.unavailable).toBeUndefined();
    expect(bookRequests()).toEqual([`/${CHAPTER}/bookXML`]);
  });

  it('returns its tables, its references when asked, and its publication date', async () => {
    serveChapter(
      CHAPTER,
      chapterXml({
        dates: '<pub-date date-type="pub"><day>4</day><month>9</month><year>2024</year></pub-date>',
        body: `${INTRODUCTION}<sec><title>Heights</title><p>See Table 1.</p><table-wrap id="t1"><label>Table 1</label><table><thead><tr><th>Port</th></tr></thead><tbody><tr><td>Hull</td></tr></tbody></table></table-wrap></sec>`,
        back: '<ref-list><title>References</title><ref id="r1"><label>1.</label><mixed-citation>Pool A. Gauges.</mixed-citation></ref></ref-list>',
      }),
    );

    const without = await call({ pmids: [CHAPTER] });
    const { output, text } = await call({ pmids: [CHAPTER], includeReferences: true });

    expect(structured(without.output).references).toBeUndefined();
    expect(structured(output)).toMatchObject({
      publicationDate: { year: '2024', month: '9', day: '4' },
      references: [{ id: 'r1', label: '1.', citation: 'Pool A. Gauges.' }],
      tables: [{ id: 't1', label: 'Table 1', rows: [['Port'], ['Hull']], sectionTitle: 'Heights' }],
    });
    expect(structured(output).book).not.toHaveProperty('lastUpdated');
    expect(text).toContain('**Published:** 2024-09-04');
    expect(text).toContain('| Hull |');
    expect(text).toContain('Pool A. Gauges.');
  });

  it('sends the reader of its figures to Bookshelf, never to a PMC page it does not have', async () => {
    serveChapter(
      CHAPTER,
      chapterXml({
        body: `${INTRODUCTION}<fig id="f1"><label>Figure 1</label><graphic xlink:href="gauge1"/></fig>`,
      }),
    );

    const { output, text } = await call({ pmids: [CHAPTER] });

    expect(structured(output).assets).toMatchObject([{ label: 'Figure 1', href: 'gauge1' }]);
    expect(text).toContain(
      'a name inside the NCBI Bookshelf deposit, not a fetchable URL. Open the chapter on NCBI Bookshelf to view it.',
    );
    expect(text).not.toContain('PMC link above');
    // PMC holds no files for it, so none are looked up and none are reported unchecked.
    expect(lookupPmcFiles).not.toHaveBeenCalled();
    expect(output.notice).toBeUndefined();
  });

  it('leaves `book` off an article returned beside it, and an article’s hit asks for no book', async () => {
    serveChapter(CHAPTER);
    serveArticle('30000001');
    // Listed in Bookshelf, and with a full-text id of its own, as 6 records in Europe PMC are.
    serveArticle('30000002', articleJats('30000002'), { hasBook: 'Y', bookid: 'NBK2' });

    const { output, text } = await call({ pmids: [CHAPTER, '30000001', '30000002'] });

    expect(bookRequests()).toEqual([`/${CHAPTER}/bookXML`]);
    expect(output.articles.map((article) => 'book' in article)).toEqual([true, false, false]);
    expect(text.match(/\*\*Book:\*\*/g)).toHaveLength(1);
    expect(text).toContain('structured JATS');
  });
});

// ─── No text ─────────────────────────────────────────────────────────────────

describe('a Bookshelf record with no text to return (#382)', () => {
  it.each([
    ['wrapped', WRAPPED_BOOK],
    ['bare, its contents list in a body', BARE_BOOK],
  ])('reports a whole book as one, never its contents list as text: %s', async (_, xml) => {
    serveChapter(WHOLE_BOOK, xml);

    const { output, text } = await call({ pmids: [WHOLE_BOOK] });

    expect(output.articles).toEqual([]);
    expect(missOf(output, WHOLE_BOOK)).toEqual({
      reason: 'no-doi',
      outcome: 'no-body',
      detail: `EPMC holds only the title pages and table of contents of this NCBI Bookshelf book. Read the text at ${pageOf(WHOLE_BOOK)}`,
    });
    expect(text).toContain(pageOf(WHOLE_BOOK));
    expect(text + JSON.stringify(output)).not.toContain(CONTENTS_LINE);
  });

  it('reports the refusal Europe PMC sends under HTTP 200', async () => {
    serveChapter('41325508', REFUSAL);

    const { output, text } = await call({ pmids: ['41325508'] });

    expect(missOf(output, '41325508')).toEqual({
      reason: 'no-doi',
      outcome: 'no-fulltext',
      detail: `EPMC marks this NCBI Bookshelf record open access but holds no text for it. Read the text at ${pageOf('41325508')}`,
    });
    expect(text).toContain(pageOf('41325508'));
    expect(output.notice).toBeUndefined();
  });

  it('sends no bookXML request for a record outside the open-access subset', async () => {
    serveChapter('34524751', chapterXml(), { isOpenAccess: 'N' });

    const { output } = await call({ pmids: ['34524751'] });

    expect(bookRequests()).toEqual([]);
    expect(missOf(output, '34524751')).toEqual({
      reason: 'no-doi',
      outcome: 'no-fulltext',
      detail: `EPMC does not mark this NCBI Bookshelf record open access, so it serves no text for it. Read the text at ${pageOf('34524751')}`,
    });
  });

  it('reports a chapter whose deposit has no body', async () => {
    serveChapter(CHAPTER, chapterXml({ body: '' }));

    const { output } = await call({ pmids: [CHAPTER] });

    expect(missOf(output, CHAPTER)).toMatchObject({
      outcome: 'no-body',
      detail: `EPMC holds no body text for this NCBI Bookshelf chapter. Read the text at ${pageOf(CHAPTER)}`,
    });
    expect(output.notice).toContain(`No body text could be retrieved for article ${CHAPTER} —`);
  });

  it.each([
    ['a book that is itself a summary', { bookTitle: 'Tide Gauges: Executive Summary' }],
    ['a book on summaries', { bookTitle: 'Executive Summaries of Tide Reports' }],
    ['a chapter so titled', { title: 'Executive Summaries' }],
  ])('returns the text of %s', async (_, chapter) => {
    serveChapter(CHAPTER, chapterXml(chapter));

    const { output } = await call({ pmids: [CHAPTER] });

    expect(titles(output)).toEqual(['Introduction', 'Management']);
    expect(output.unavailable).toBeUndefined();
    expect(output.notice).toBeUndefined();
  });

  it('reads a 404 as a record with no text', async () => {
    serveChapter(CHAPTER);
    bookXml.set(CHAPTER, 404);

    const { output } = await call({ pmids: [CHAPTER] });

    expect(missOf(output, CHAPTER)).toMatchObject({ reason: 'no-doi', outcome: 'no-fulltext' });
  });
});

describe('a failed bookXML request (#382)', () => {
  it.each<[string, string | number, RegExp]>([
    ['HTTP 500', 500, /^Fetch failed for .*Status: 500/],
    ['HTTP 403', 403, /^Fetch failed for .*Status: 403/],
    ['a body cut short', chapterXml().slice(0, 700), /^Received invalid XML from Europe PMC\./],
    ['an empty body', '', /^Received invalid XML from Europe PMC\./],
    [
      'a web page',
      '<html><body><p>Down for maintenance</p></body></html>',
      /^Europe PMC answered bookXML with neither a book nor a refusal\./,
    ],
  ])('is a service error, not a missing DOI: %s', async (_, body, detail) => {
    serveChapter(CHAPTER);
    bookXml.set(CHAPTER, body);

    const { output, text } = await call({ pmids: [CHAPTER] });

    const miss = missOf(output, CHAPTER);
    expect(miss).toMatchObject({ reason: 'service-error', outcome: 'service-error' });
    expect(miss.detail).toMatch(detail);
    expect(miss.detail).toMatch(/[.!?)] Read the text at https:\/\/\S+$/);
    expect(miss.detail).toContain(`Read the text at ${pageOf(CHAPTER)}`);
    expect(output.unavailable?.[0]?.triedTiers.at(-1)).toMatchObject({
      tier: 'unpaywall',
      outcome: 'no-doi',
    });
    expect(text).toContain(`[pmid] ${CHAPTER} — service-error`);
  });

  it('costs the other chapters of the call nothing', async () => {
    serveChapter(CHAPTER);
    serveChapter(OTHER_CHAPTER);
    bookXml.set(CHAPTER, 500);

    const { output } = await call({ pmids: [CHAPTER, OTHER_CHAPTER] });

    expect(output.articles.map((article) => article.pmid)).toEqual([OTHER_CHAPTER]);
    expect(output.unavailable?.map((miss) => miss.id)).toEqual([CHAPTER]);
  });

  it('is a service error too when the search ahead of it failed', async () => {
    searchStatus = 503;

    const { output } = await call({ pmids: [CHAPTER] });

    expect(missOf(output, CHAPTER)).toMatchObject({
      reason: 'service-error',
      outcome: 'service-error',
    });
  });

  it('gives way to what Unpaywall answers once a DOI is known', async () => {
    withUnpaywall();
    serveChapter(CHAPTER, chapterXml(), { doi: '10.1000/tides' });
    bookXml.set(CHAPTER, 500);

    const { output } = await call({ pmids: [CHAPTER] });

    expect(missOf(output, CHAPTER)).toMatchObject({ reason: 'no-oa', outcome: 'service-error' });
  });
});

// ─── The DOI lookup behind Unpaywall ─────────────────────────────────────────

describe('the DOI of a Bookshelf record PubMed holds (#382)', () => {
  /** STATPEARLS_CHAPTER_XML with a DOI of its own, where PubMed puts one. */
  const chapterWithDoi = STATPEARLS_CHAPTER_XML.replace(
    '</ArticleIdList>',
    '<ArticleId IdType="doi">10.1000/tides_16</ArticleId></ArticleIdList>',
  );

  it('is the chapter’s, so Unpaywall is asked for it', async () => {
    withUnpaywall();
    pubmedXml = articleSetXml(chapterWithDoi);
    hits.set('29262038', bookHit('29262038', { isOpenAccess: 'N' }));

    const { output } = await call({ pmids: ['29262038'] });

    expect(mockResolve.mock.calls.map(([doi]) => doi)).toEqual(['10.1000/tides_16']);
    expect(output.unavailable).toMatchObject([{ id: '29262038', reason: 'no-oa' }]);
  });

  it('is never one PubMed states for the chapter’s book', async () => {
    withUnpaywall();
    pubmedXml = articleSetXml(
      STATPEARLS_CHAPTER_XML.replace(
        '</Book>',
        '<ELocationID EIdType="doi" ValidYN="Y">10.1000/tides</ELocationID></Book>',
      ),
    );
    hits.set('29262038', bookHit('29262038', { isOpenAccess: 'N' }));

    const { output } = await call({ pmids: ['29262038'] });

    expect(pubmedXml).toContain('10.1000/tides');
    expect(mockResolve).not.toHaveBeenCalled();
    expect(output.unavailable).toMatchObject([{ id: '29262038', reason: 'no-doi' }]);
  });

  it('is the book’s for a record of the whole book', async () => {
    withUnpaywall();
    pubmedXml = articleSetXml(ADA_WHOLE_BOOK_XML);
    serveChapter('42715368', WRAPPED_BOOK);

    await call({ pmids: ['42715368'] });

    expect(mockResolve).toHaveBeenCalledOnce();
    expect(mockResolve.mock.calls[0]?.[0]).toMatch(/^10\.23/);
  });
});

// ─── The notice for records retrieved without text ───────────────────────────

describe('the notice for a whole book (#382)', () => {
  const TAIL =
    'See `triedTiers` on the `unavailable` entry for what each tier reported, and use `pubmed_fetch_articles` for the abstract and metadata.';
  const FRONT_MATTER = articleJats('30000001', '');

  it('says what Europe PMC holds of it and where to read it', async () => {
    serveChapter(WHOLE_BOOK, WRAPPED_BOOK);

    const { output, text } = await call({ pmids: [WHOLE_BOOK] });

    expect(output.notice).toBe(
      `No text could be retrieved for a whole NCBI Bookshelf book — Europe PMC holds only its title pages and table of contents, and no later tier recovered a copy: ${WHOLE_BOOK} (read it at ${pageOf(WHOLE_BOOK)}). ${TAIL}`,
    );
    expect(text).toContain(output.notice);
  });

  it('names each of several, and the PMID of one requested by DOI', async () => {
    serveChapter(WHOLE_BOOK, WRAPPED_BOOK);
    hits.set('10.3310/hsdr06040', bookHit('29377652', { doi: '10.3310/hsdr06040' }));
    bookXml.set('29377652', BARE_BOOK);

    const { output } = await call({ pmids: [WHOLE_BOOK], dois: ['10.3310/hsdr06040'] });

    expect(output.notice).toBe(
      `No text could be retrieved for 2 whole NCBI Bookshelf books — Europe PMC holds only their title pages and tables of contents, and no later tier recovered a copy: ${WHOLE_BOOK} (read it at ${pageOf(WHOLE_BOOK)}); 10.3310/hsdr06040 (PMID 29377652, read it at ${pageOf('29377652')}). ${TAIL}`,
    );
  });

  it('keeps apart, in one call, an article retrieved as front matter and a whole book', async () => {
    serveChapter(WHOLE_BOOK, WRAPPED_BOOK);
    serveArticle('30000001', FRONT_MATTER);

    const { output, text } = await call({ pmids: [WHOLE_BOOK, '30000001'] });

    expect(output.notice).toBe(
      `No body text could be retrieved for article 30000001 — the full-text source returned front matter and abstract only, and no later tier recovered a copy. No text could be retrieved for a whole NCBI Bookshelf book — Europe PMC holds only its title pages and table of contents, and no later tier recovered a copy: ${WHOLE_BOOK} (read it at ${pageOf(WHOLE_BOOK)}). ${TAIL}`,
    );
    expect(text).toContain(output.notice);
  });

  it('says nothing of books for an article retrieved as front matter alone', async () => {
    serveArticle('30000001', FRONT_MATTER);

    const { output } = await call({ pmids: ['30000001'] });

    expect(output.notice).toBe(
      `No body text could be retrieved for article 30000001 — the full-text source returned front matter and abstract only, and no later tier recovered a copy. ${TAIL}`,
    );
  });

  it('is absent once a later tier recovers the book', async () => {
    serveChapter(WHOLE_BOOK, WRAPPED_BOOK, { doi: '10.3310/hsdr05200' });
    withUnpaywallCopy();

    const { output } = await call({ pmids: [WHOLE_BOOK] });

    expect(output.articles).toMatchObject([{ source: 'unpaywall', pmid: WHOLE_BOOK }]);
    expect(output.notice).toBeUndefined();
  });
});

// ─── A report held as its executive summary ──────────────────────────────────

describe('a report Europe PMC holds only the executive summary of (#397)', () => {
  const DOI = '10.3310/hta11090';
  const NOT_CONFIGURED = 'not-attempted, UNPAYWALL_EMAIL is not set';
  const NO_COPY = 'no-oa, No open-access copy';
  const summaryNotice = (...reports: string[]) =>
    `Only the executive summary, not the full report, was returned for an NCBI Bookshelf report. Europe PMC holds no more of its text, and Unpaywall, which can have the full report, returned no copy: ${reports.join('; ')}.`;
  const summariesNotice = (count: number, ...reports: string[]) =>
    `Only the executive summary, not the full report, was returned for each of ${count} NCBI Bookshelf reports. Europe PMC holds no more of their text, and Unpaywall, which can have the full reports, returned no copy: ${reports.join('; ')}.`;

  it('comes back as a chapter does, with a notice that it is the summary', async () => {
    serveChapter(REPORT, SUMMARY_XML, { doi: DOI });

    const { output, text } = await call({ pmids: [REPORT] });

    expect(output.unavailable).toBeUndefined();
    expect(output.totalReturned).toBe(1);
    expect(structured(output)).toMatchObject({
      source: 'pmc',
      viaSource: 'europepmc',
      pmid: REPORT,
      doi: DOI,
      epmcId: REPORT,
      book: {
        title: 'NIHR Health Technology Assessment programme: Executive Summaries',
        accession: `NBK${REPORT}`,
        url: pageOf(REPORT),
      },
      sections: [
        { title: 'Background', text: 'Harbours flood.' },
        {
          title: 'Results',
          text: SUMMARY_LINE,
          subsections: [{ title: 'Costs', text: 'A gauge costs little.' }],
        },
      ],
    });
    expect(output.notice).toBe(summaryNotice(`${REPORT} (${NOT_CONFIGURED})`));
    expect(text).toContain(output.notice);
    expect(text).toContain(`#### Results\n${SUMMARY_LINE}`);
    expect(text).not.toContain('Unavailable');
  });

  it('is found by its DOI, and returned once for a PMID and a DOI that both name it', async () => {
    serveChapter(REPORT, SUMMARY_XML, { doi: DOI });
    hits.set(DOI, bookHit(REPORT, { doi: DOI }));

    const byDoi = await call({ dois: [DOI] });
    requested = [];
    const byBoth = await call({ pmids: [REPORT], dois: [DOI] });

    for (const { output } of [byDoi, byBoth]) {
      expect(output.articles).toMatchObject([{ pmid: REPORT, doi: DOI }]);
      expect(output.unavailable).toBeUndefined();
      expect(output.notice).toBe(summaryNotice(`${REPORT} (${NOT_CONFIGURED})`));
    }
    expect(bookRequests()).toEqual([`/${REPORT}/bookXML`]);
  });

  it('gives way to a copy Unpaywall has, which can be the whole report', async () => {
    serveChapter(REPORT, SUMMARY_XML, { doi: DOI });
    withUnpaywallCopy();

    const { output, text } = await call({ pmids: [REPORT], sections: ['Costs'], maxCharacters: 5 });

    expect(mockResolve.mock.calls.map(([doi]) => doi)).toEqual([DOI]);
    expect(output.articles).toMatchObject([{ source: 'unpaywall', pmid: REPORT }]);
    // Nothing the filters and budget took from the summary is reported for the copy.
    expect(output.truncation?.articles).toHaveLength(1);
    expect(output.truncation).toMatchObject({ omittedSections: 0 });
    expect(output.notice).not.toMatch(/summary|section filter/);
    expect(text).not.toContain('A gauge costs little.');
  });

  it.each<[string, () => void, string]>([
    ['has no copy', () => {}, NO_COPY],
    [
      'could not be asked',
      () => mockResolve.mockRejectedValue(new Error('Unpaywall is down')),
      'service-error, Unpaywall is down',
    ],
    [
      'has a copy that does not download',
      () => {
        withUnpaywallCopy();
        mockFetchContent.mockRejectedValue(new Error('Status: 403'));
      },
      'fetch-failed, Status: 403',
    ],
    [
      'fails with a sentence of its own, whose period is left to the notice',
      () => {
        withUnpaywallCopy();
        mockFetchContent.mockRejectedValue(new Error('Not downloaded. A proxy can cause this.'));
      },
      'fetch-failed, Not downloaded. A proxy can cause this',
    ],
  ])('is returned when Unpaywall %s, with what Unpaywall reported', async (_, arrange, report) => {
    serveChapter(REPORT, SUMMARY_XML, { doi: DOI });
    withUnpaywall();
    arrange();

    const { output, text } = await call({ pmids: [REPORT] });

    expect(titles(output)).toEqual(['Background', 'Results']);
    expect(output.unavailable).toBeUndefined();
    expect(output.notice).toBe(summaryNotice(`${REPORT} (${report})`));
    expect(text).toContain(output.notice);
  });

  it('is filtered, capped, and outlined as a chapter is', async () => {
    serveChapter(REPORT, SUMMARY_XML, { doi: DOI });
    const notice = summaryNotice(`${REPORT} (${NOT_CONFIGURED})`);

    const filtered = await call({ pmids: [REPORT], sections: ['Costs', 'Harms'] });
    expect(titles(filtered.output)).toEqual(['Results']);
    expect(filtered.output.notice).toBe(
      `No section or subsection title in ${REPORT} matched the requested term (Harms); the other term matched. To list this article's section and subsection headings, call again with \`overflowMode: "outline"\` and a small \`maxCharacters\`, without \`sections\`. ${notice}`,
    );

    const capped = await call({ pmids: [REPORT], maxSections: 1 });
    expect(titles(capped.output)).toEqual(['Background']);
    expect(capped.output.sectionCap).toEqual({
      maxSections: 1,
      articles: [{ id: REPORT, omittedSections: [{ title: 'Results' }] }],
    });
    expect(capped.output.notice).toContain(notice);

    const outlined = await call({ pmids: [REPORT], overflowMode: 'outline', maxCharacters: 1 });
    expect(titles(outlined.output)).toEqual(['Background', 'Results']);
    expect(outlined.output.truncation?.articles).toMatchObject([{ id: REPORT }]);
    expect(outlined.text).toContain('##### Costs');
    expect(outlined.output.notice).toContain(notice);
  });

  it('keeps its place beside a whole book, a chapter, and an article', async () => {
    withUnpaywall();
    serveChapter(REPORT, SUMMARY_XML, { doi: DOI });
    serveChapter(WHOLE_BOOK, WRAPPED_BOOK, { doi: '10.3310/hsdr05200' });
    serveChapter(CHAPTER);
    serveArticle('30000001');

    const { output, text } = await call({ pmids: [CHAPTER, REPORT, WHOLE_BOOK, '30000001'] });

    expect(output.articles.map((article) => article.pmid)).toEqual([CHAPTER, REPORT, '30000001']);
    expect(output.unavailable).toMatchObject([
      {
        id: WHOLE_BOOK,
        triedTiers: [{ tier: 'pmc' }, { outcome: 'no-body' }, { outcome: 'no-oa' }],
      },
    ]);
    expect(output.notice).toMatch(/^No text could be retrieved for a whole NCBI Bookshelf book — /);
    expect(output.notice?.endsWith(summaryNotice(`${REPORT} (${NO_COPY})`))).toBe(true);
    expect(text).toContain(output.notice);
  });

  it('is named once among ten in a call, beside the others Unpaywall answered alike', async () => {
    withUnpaywall();
    const ids = Array.from({ length: 10 }, (_, i) => String(17313901 + i));
    for (const id of ids) serveChapter(id, SUMMARY_XML, { doi: `10.3310/${id}` });
    mockResolve.mockImplementation(async (doi: string) => {
      if (doi.endsWith('3')) throw new Error('Unpaywall is down');
      return { kind: 'no-oa', reason: 'No open-access copy' };
    });

    const { output } = await call({ pmids: ids });

    expect(output.articles.map((article) => article.pmid)).toEqual(ids);
    expect(output.unavailable).toBeUndefined();
    expect(output.notice).toBe(
      summariesNotice(
        10,
        `${ids.filter((id) => !id.endsWith('3')).join(', ')} (${NO_COPY})`,
        `17313903 (service-error, Unpaywall is down)`,
      ),
    );
  });

  it('leaves the notice with a summary the response budget deferred', async () => {
    serveChapter(REPORT, SUMMARY_XML, { doi: DOI });
    serveChapter('20569652', SUMMARY_XML, { doi: '10.3310/hta14310' });

    const { output } = await call({ pmids: [REPORT, '20569652'], maxResponseCharacters: 1200 });

    expect(output.articles.map((article) => article.pmid)).toEqual([REPORT]);
    expect(output.deferred?.ids).toEqual(['20569652']);
    expect(output.notice).toContain(
      `${summaryNotice(`${REPORT} (${NOT_CONFIGURED})`)} Response character budget reached:`,
    );
  });

  it('serves an id Unpaywall’s step finds to name the same report by DOI', async () => {
    withUnpaywall();
    // PubMed gives 29262038 the report's DOI, and Europe PMC has no record under that PMID.
    pubmedXml = articleSetXml(
      STATPEARLS_CHAPTER_XML.replace(
        '</ArticleIdList>',
        `<ArticleId IdType="doi">${DOI}</ArticleId></ArticleIdList>`,
      ),
    );
    serveChapter(REPORT, SUMMARY_XML, { doi: DOI });

    for (const pmids of [
      ['29262038', REPORT],
      [REPORT, '29262038'],
    ]) {
      mockResolve.mockClear();
      const { output } = await call({ pmids });

      expect(mockResolve).toHaveBeenCalledOnce();
      expect(output.articles).toMatchObject([{ epmcId: REPORT, doi: DOI }]);
      expect(output.unavailable).toBeUndefined();
      expect(output.notice).toBe(summaryNotice(`${REPORT} (${NO_COPY})`));
    }
  });

  it('is unavailable when its deposit has no body', async () => {
    serveChapter(REPORT, chapterXml({ body: '', bookTitle: SUMMARIES_BOOK }));

    const { output } = await call({ pmids: [REPORT] });

    expect(output.articles).toEqual([]);
    expect(missOf(output, REPORT)).toMatchObject({
      outcome: 'no-body',
      detail: `EPMC holds no body text for this NCBI Bookshelf chapter. Read the text at ${pageOf(REPORT)}`,
    });
    expect(output.notice).toContain(`No body text could be retrieved for article ${REPORT} —`);
  });
});

// ─── The notice for dated text ───────────────────────────────────────────────

describe('the notice for a chapter whose text is over a year older than its record (#382)', () => {
  const dated = (id: string, textDate: string, recordDate: string) =>
    `${id} (text dated ${textDate}, record dated ${recordDate}, current version at ${pageOf(id)})`;
  const olderText = (...chapters: string[]) =>
    chapters.length === 1
      ? `The text Europe PMC holds for an NCBI Bookshelf chapter is over a year older than its record there, so it may be out of date: ${chapters[0]}.`
      : `The text Europe PMC holds for ${chapters.length} NCBI Bookshelf chapters is over a year older than their records there, so it may be out of date: ${chapters.join('; ')}.`;

  it.each<[string, string, string, string | undefined]>([
    ['seven years', updated(2015, 7, 10), '2022-03-23', '2015-07-10'],
    ['one day over a year', updated(2021, 3, 22), '2022-03-23', '2021-03-22'],
    ['exactly a year', updated(2021, 3, 23), '2022-03-23', undefined],
    ['a day under a year', updated(2021, 3, 24), '2022-03-23', undefined],
    ['the same day', updated(2022, 3, 23), '2022-03-23', undefined],
    ['newer than the record', updated(2025, 2, 26), '2022-03-23', undefined],
    ['a leap day and 366 days', updated(2020, 2, 29), '2021-03-01', '2020-02-29'],
    ['a leap day and 365 days', updated(2020, 2, 29), '2021-02-28', undefined],
    ['a month that ended over a year before', updated(2021, 2), '2022-03-01', '2021-02'],
    ['a month that may have ended a year before', updated(2021, 3), '2022-03-23', undefined],
    ['a year that ended over a year before', updated(2020), '2022-01-01', '2020'],
    ['a year that may have ended a year before', updated(2021), '2022-12-31', undefined],
    ['no date in the text', '', '2022-03-23', undefined],
  ])('compares the two dates: %s', async (_, dates, recordDate, textDate) => {
    serveChapter(CHAPTER, chapterXml({ dates }), { firstPublicationDate: recordDate });

    const { output, text } = await call({ pmids: [CHAPTER] });

    expect(output.articles).toHaveLength(1);
    expect(output.notice).toBe(
      textDate === undefined ? undefined : olderText(dated(CHAPTER, textDate, recordDate)),
    );
    if (output.notice) expect(text).toContain(output.notice);
  });

  it('is absent when Europe PMC gives the record no date', async () => {
    serveChapter(CHAPTER, chapterXml({ dates: updated(1999) }), {
      firstPublicationDate: undefined,
    });

    const { output } = await call({ pmids: [CHAPTER] });

    expect(output.articles).toHaveLength(1);
    expect(output.notice).toBeUndefined();
  });

  it('is absent for an article as far apart', async () => {
    const old = articleJats('30000001').replace(
      '</article-meta>',
      '<pub-date pub-type="epub"><year>1999</year></pub-date></article-meta>',
    );
    serveArticle('30000001', old, { firstPublicationDate: '2022-03-23' });

    const { output } = await call({ pmids: ['30000001'] });

    expect(structured(output).publicationDate).toEqual({ year: '1999' });
    expect(output.notice).toBeUndefined();
  });

  it('names each such chapter in the order they are returned, and no other', async () => {
    const recordDate = '2022-03-23';
    serveChapter(CHAPTER, chapterXml({ dates: updated(2015, 7, 10) }), {
      firstPublicationDate: recordDate,
    });
    serveChapter('30000003');
    serveChapter(OTHER_CHAPTER, chapterXml({ dates: updated(2018, 1, 5) }), {
      firstPublicationDate: recordDate,
    });

    const { output } = await call({ pmids: [OTHER_CHAPTER, '30000003', CHAPTER] });

    expect(output.notice).toBe(
      olderText(
        dated(OTHER_CHAPTER, '2018-01-05', recordDate),
        dated(CHAPTER, '2015-07-10', recordDate),
      ),
    );
  });

  it('leaves out a chapter the response budget deferred, and joins the notice that names it', async () => {
    const hit = { firstPublicationDate: '2022-03-23' };
    serveChapter(CHAPTER, chapterXml({ dates: updated(2015, 7, 10) }), hit);
    serveChapter(OTHER_CHAPTER, chapterXml({ dates: updated(2018, 1, 5) }), hit);

    const { output } = await call({
      pmids: [CHAPTER, OTHER_CHAPTER],
      maxResponseCharacters: 1000,
    });

    expect(output.articles.map((article) => article.pmid)).toEqual([CHAPTER]);
    expect(output.notice).toContain(
      `${olderText(dated(CHAPTER, '2015-07-10', '2022-03-23'))} Response character budget reached:`,
    );
    expect(output.notice).toContain(`1 resolved article(s) were deferred whole: ${OTHER_CHAPTER}.`);
  });
});

// ─── Filters and budgets ─────────────────────────────────────────────────────

/**
 * Each notice that tells the caller to call again is followed here as it reads, so a
 * chapter, which has a PMID and no PMC ID, gets back what the notice promises.
 */
describe('the notices a chapter shares with articles (#382)', () => {
  beforeEach(() => serveChapter(CHAPTER));

  it('finds no Methods or Results in a chapter, and says how to list the headings it has', async () => {
    const { output, text } = await call({ pmids: [CHAPTER], sections: ['Methods', 'Results'] });

    expect(titles(output)).toEqual([]);
    expect(output.notice).toBe(
      `No section or subsection title, at any nesting depth, matched the requested section filter (Methods, Results) for article ${CHAPTER}. The full text was retrieved but every section, back matter included, was filtered out. Retry without \`sections\`. To list this article's section and subsection headings first, call again with \`overflowMode: "outline"\` and a small \`maxCharacters\`, without \`sections\`.`,
    );
    expect(text).toContain(output.notice);

    const outline = await call({ pmids: [CHAPTER], overflowMode: 'outline', maxCharacters: 1 });
    expect(titles(outline.output)).toEqual(['Introduction', 'Management']);
    expect(outline.text).toContain('##### Surgery');
    expect(titles((await call({ pmids: [CHAPTER], sections: ['Surgery'] })).output)).toEqual([
      'Management',
    ]);
  });

  it('names the terms that matched nothing beside one that did', async () => {
    const { output } = await call({ pmids: [CHAPTER], sections: ['Methods', 'surgery'] });

    expect(titles(output)).toEqual(['Management']);
    expect(output.notice).toContain(
      `No section or subsection title in ${CHAPTER} matched the requested term (Methods); the other term matched.`,
    );
  });

  it('names the sections maxSections cut by titles that bring them back', async () => {
    const { output } = await call({ pmids: [CHAPTER], maxSections: 1 });

    expect(titles(output)).toEqual(['Introduction']);
    expect(output.notice).toContain(
      `the first 1 of 2 top-level sections of ${CHAPTER} and left out 1: Management.`,
    );
    const [cut] = output.sectionCap?.articles ?? [];
    expect(cut?.id).toBe(CHAPTER);
    const { output: again } = await call({
      pmids: [CHAPTER],
      sections: cut?.omittedSections.map((section) => section.title ?? ''),
    });
    expect(titles(again)).toEqual(['Management']);
  });

  it('defers a chapter under the field and the size that return it', async () => {
    const { output, text } = await call({ pmids: [CHAPTER], maxResponseCharacters: 100 });

    expect(output.articles).toEqual([]);
    expect(output.deferred).toMatchObject({ idType: 'pmid', ids: [CHAPTER] });
    expect(text).toContain(`with these pmid ids as \`pmids\`: ${CHAPTER}`);
    const next = output.deferred?.nextDeferredCharacters ?? 0;
    const again = await call({ pmids: [CHAPTER], maxResponseCharacters: next });
    expect(again.output.articles.map((article) => article.pmid)).toEqual([CHAPTER]);
  });

  it('hands back chapters past the per-call limit under the field that takes them', async () => {
    const ids = Array.from({ length: 11 }, (_, i) => String(40000001 + i));
    for (const id of ids) serveChapter(id);

    const { output } = await call({ pmids: ids });

    expect(output.totalReturned).toBe(10);
    expect(output.overLimit).toEqual({ limit: 10, idType: 'pmid', ids: ['40000011'] });
    expect(output.notice).toContain(
      '1 more was not fetched: 40000011. Re-call pubmed_fetch_fulltext with those ids under `pmids`',
    );
  });

  it('names a table deposited as an image by the chapter it came from', async () => {
    serveChapter(
      CHAPTER,
      chapterXml({
        body: `${INTRODUCTION}<table-wrap id="t1"><label>Table 1</label><graphic xlink:href="heights"/></table-wrap>`,
      }),
    );

    const { output } = await call({ pmids: [CHAPTER] });

    expect(structured(output).tables).toMatchObject([
      { rows: [], unextractableReason: 'graphic-only' },
    ]);
    expect(output.notice).toContain(`Table 1 (${CHAPTER}, graphic-only)`);
  });
});
