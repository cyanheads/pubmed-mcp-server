/**
 * @fileoverview `includeGeoSeries` on `pubmed_fetch_articles` (#384), end to end: the real
 * NcbiService, client, queue, retry loop, and response handler at the server's default
 * settings, behind a stubbed global fetch and a fake clock. Covers what the lookup adds to
 * both surfaces, and that no failure, delay, or cut-off answer of it ever costs the
 * articles or reads as "NCBI links none".
 * @module tests/mcp-server/tools/definitions/_geo-series.test
 */

import type { ContentBlock } from '@cyanheads/mcp-ts-core';
import { createMockContext, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { readCommonMark, textBlocks } from '../../../_helpers.js';
import { driveUntilSettled, track } from '../../../services/ncbi/_fake-clock.js';
import {
  articleSetXml,
  GENEREVIEWS_CHAPTER_XML,
} from '../../../services/ncbi/parsing/_book-fixtures.js';
import {
  BLANK_FIELDS_SERIES,
  CUT_AND_TAG_TITLE,
  elinkDocument,
  elinkXml,
  FIGSHARE_PMID,
  type GeoDocument,
  geoDocumentXml,
  geoSummaryXml,
  HIPS_PMID,
  HIPS_SERIES,
  idList,
  SHARED_SERIES,
  undescribedDocumentXml,
} from '../../../services/ncbi/parsing/_geo-fixtures.js';
import { consortiumRecordXml } from '../../../services/ncbi/parsing/_investigator-fixtures.js';

vi.mock('@cyanheads/mcp-ts-core/utils', async () => {
  const actual = await vi.importActual<typeof import('@cyanheads/mcp-ts-core/utils')>(
    '@cyanheads/mcp-ts-core/utils',
  );
  return {
    ...actual,
    logger: { debug: vi.fn(), info: vi.fn(), notice: vi.fn(), warning: vi.fn(), error: vi.fn() },
    requestContextService: { createRequestContext: vi.fn(() => ({ requestId: 'test' })) },
  };
});

/** Fake-clock origin. Nonzero so no scheduler reads a zero timestamp as "never started". */
const T0 = 1_000_000;
/** The keyless default gap between two NCBI request starts. */
const GAP_MS = 400;
/** The tool call's deadline at the default settings. */
const CALL_DEADLINE_MS = 50_000;

type Endpoint = 'efetch' | 'elink' | 'esummary';

/**
 * How a planned request answers: a 200 with this body, an HTTP status, or an object naming
 * what goes wrong. `hang` never answers; `stall` sends its text and then nothing more;
 * `cut` sends its text and ends the body there; `reset` sends it and fails the body. Each
 * one still open ends when the request's signal aborts.
 */
type Reply =
  | string
  | number
  | { hang: true }
  | { stall: string }
  | { cut: string }
  | { reset: string }
  | { body: string; latencyMs: number };

interface SentRequest {
  atMs: number;
  endpoint: Endpoint;
  params: URLSearchParams;
}

let plans: Record<Endpoint, Reply[]>;
let sent: SentRequest[];
/** Runs as each request goes out, before it is answered. */
let onRequest: (endpoint: Endpoint) => void;

function respond(reply: Reply, signal: AbortSignal): Promise<Response> {
  if (typeof reply === 'number') return Promise.resolve(new Response('', { status: reply }));
  if (typeof reply === 'string') return Promise.resolve(new Response(reply, { status: 200 }));
  if ('hang' in reply) {
    return new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
  }
  if ('latencyMs' in reply) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => resolve(new Response(reply.body)), reply.latencyMs);
      signal.addEventListener(
        'abort',
        () => {
          clearTimeout(timer);
          reject(signal.reason);
        },
        { once: true },
      );
    });
  }
  const text = 'stall' in reply ? reply.stall : 'cut' in reply ? reply.cut : reply.reset;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(text));
      if ('cut' in reply) controller.close();
      else if ('reset' in reply) controller.error(new TypeError('terminated'));
      else signal.addEventListener('abort', () => controller.error(signal.reason), { once: true });
    },
  });
  return Promise.resolve(new Response(body, { status: 200 }));
}

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers({ now: T0 });
  // Pin backoff jitter so a retry's sleep is exactly its exponential value.
  vi.spyOn(Math, 'random').mockReturnValue(0.5);
  // Unset, so every one of these takes the server's default.
  for (const name of [
    'NCBI_API_KEY',
    'NCBI_ADMIN_EMAIL',
    'NCBI_REQUEST_DELAY_MS',
    'NCBI_MAX_RETRIES',
    'NCBI_MAX_CONCURRENT',
    'NCBI_TIMEOUT_MS',
    'NCBI_TOTAL_DEADLINE_MS',
    'EUROPEPMC_TOTAL_DEADLINE_MS',
  ]) {
    vi.stubEnv(name, '');
  }
  plans = { efetch: [], elink: [], esummary: [] };
  sent = [];
  onRequest = () => {};
  vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
    const url = new URL(String(input));
    const endpoint = /\/(efetch|elink|esummary)\.fcgi$/.exec(url.pathname)?.[1] as Endpoint;
    const params =
      init?.method === 'POST' ? new URLSearchParams(String(init.body)) : url.searchParams;
    const replies = plans[endpoint];
    const reply = replies[Math.min(count(endpoint), replies.length - 1)];
    sent.push({ endpoint, params, atMs: Date.now() - T0 });
    onRequest(endpoint);
    if (reply === undefined) return Promise.reject(new Error(`no reply planned for ${endpoint}`));
    return respond(reply, init?.signal as AbortSignal);
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const count = (endpoint: Endpoint) => sent.filter((r) => r.endpoint === endpoint).length;

interface GeoSeries {
  accession: string;
  organisms?: string[];
  sampleCount?: number;
  title?: string;
  types?: string[];
}

interface Structured {
  articles: { geoSeries?: GeoSeries[]; pmid: string; recordType: string }[];
  deferred?: { ids: string[]; returnedCharacters: number };
  notice?: string;
  truncated?: boolean;
}

/** The tool over a freshly built service at the default settings. */
async function buildTool() {
  const { initNcbiService } = await import('@/services/ncbi/ncbi-service.js');
  initNcbiService();
  return (await import('@/mcp-server/tools/definitions/fetch-articles.tool.js')).fetchArticlesTool;
}

/** Runs one call to the end on the fake clock: what a client receives, and when. */
async function call(args: {
  includeGeoSeries?: boolean;
  maxResponseCharacters?: number;
  pmids: string[];
}) {
  const tool = await buildTool();
  const pending = runToolContract(tool, args);
  await driveUntilSettled(track(pending), CALL_DEADLINE_MS + 1_000);
  const result = await pending;
  expect(result.isError).toBeFalsy();
  const structured = result.structuredContent as unknown as Structured;
  return {
    elapsedMs: Date.now() - T0,
    structured,
    text: textBlocks(result.content as ContentBlock[])
      .map((block) => block.text)
      .join('\n'),
    /** Each article's accessions, or `undefined` where the field is absent. */
    accessions: Object.fromEntries(
      structured.articles.map((a) => [a.pmid, a.geoSeries?.map((s) => s.accession)]),
    ),
  };
}

const articles = (...pmids: string[]) =>
  articleSetXml(...pmids.map((pmid) => consortiumRecordXml('', pmid)));
const uidsOf = (docs: readonly GeoDocument[]) => docs.map((doc) => doc.uid);
const summaryOf = (docs: readonly GeoDocument[]) => geoSummaryXml(docs.map(geoDocumentXml));
const FIGSHARE_SERIES: GeoDocument = {
  ...(HIPS_SERIES[0] as GeoDocument),
  uid: '200225147',
  accession: 'GSE225147',
  pmids: [FIGSHARE_PMID],
};

/** Plans a call whose lookup answers in full: `docs` linked to `pmids`. */
function planFull(pmids: string[], docs: readonly GeoDocument[]) {
  plans.efetch = [articles(...pmids)];
  plans.elink = [elinkXml(pmids, uidsOf(docs))];
  plans.esummary = [summaryOf(docs)];
}

describe('includeGeoSeries: a lookup that answers', () => {
  it('returns the eight series of 37587336 and the one of 37588058 on both surfaces', async () => {
    planFull([HIPS_PMID, FIGSHARE_PMID], [...HIPS_SERIES, FIGSHARE_SERIES]);

    const { structured, text, accessions } = await call({
      pmids: [HIPS_PMID, FIGSHARE_PMID],
      includeGeoSeries: true,
    });

    expect(accessions).toEqual({
      [HIPS_PMID]: [
        'GSE246103',
        'GSE239579',
        'GSE178779',
        'GSE160933',
        'GSE159718',
        'GSE159297',
        'GSE159296',
        'GSE159114',
      ],
      [FIGSHARE_PMID]: ['GSE225147'],
    });
    expect(structured.articles[0]?.geoSeries?.[7]).toEqual({
      accession: 'GSE159114',
      title:
        'Transient naive reprogramming corrects hiPS cells functionally and epigenetically [RNA-Seq]',
      types: ['Expression profiling by high throughput sequencing'],
      organisms: ['Homo sapiens'],
      sampleCount: 12,
    });
    expect(structured).not.toHaveProperty('notice');
    expect(text).toContain('#### GEO Series (8)');
    expect(text).toContain('#### GEO Series (1)');
    expect(readCommonMark(text)).toContain(
      'GSE159297 — Transient naive reprogramming corrects hiPS cells functionally and epigenetically — Types: Expression profiling by high throughput sequencing; Methylation profiling by high throughput sequencing; Genome binding/occupancy profiling by high throughput sequencing — Organisms: Homo sapiens — Samples: 112',
    );
    // EFetch, one ELink for both articles, one ESummary for all nine series.
    expect(sent.map((r) => [r.endpoint, r.params.get('db'), r.params.get('id')])).toEqual([
      ['efetch', 'pubmed', `${HIPS_PMID},${FIGSHARE_PMID}`],
      ['elink', 'gds', `${HIPS_PMID},${FIGSHARE_PMID}`],
      ['esummary', 'gds', uidsOf([...HIPS_SERIES, FIGSHARE_SERIES]).join(',')],
    ]);
  });

  it('puts one series under both requested articles it cites', async () => {
    const pmids = SHARED_SERIES.pmids.slice(0, 2);
    planFull(pmids, [SHARED_SERIES]);
    const { accessions } = await call({ pmids, includeGeoSeries: true });
    expect(accessions).toEqual({ '37864274': ['GSE217517'], '40197327': ['GSE217517'] });
  });

  it('gives an article NCBI links no series to `[]`, and says so in content[]', async () => {
    plans.efetch = [articles('31535829', '15345032')];
    // The second article is linked to a platform and a curated DataSet alone.
    plans.elink = [elinkXml(['31535829', '15345032'], ['100016188', '5526'])];

    const { accessions, structured, text } = await call({
      pmids: ['31535829', '15345032'],
      includeGeoSeries: true,
    });

    expect(accessions).toEqual({ '31535829': [], '15345032': [] });
    expect(text.match(/\*\*GEO Series:\*\* none linked by NCBI/g)).toHaveLength(2);
    expect(structured).not.toHaveProperty('notice');
    expect(count('esummary')).toBe(0);
  });

  it('omits what GEO leaves blank on both surfaces (GSE232215)', async () => {
    planFull(['37963886'], [BLANK_FIELDS_SERIES]);
    const { structured, text } = await call({ pmids: ['37963886'], includeGeoSeries: true });
    const [series] = structured.articles[0]?.geoSeries ?? [];
    expect(Object.keys(series ?? {})).toEqual(['accession', 'title', 'types']);
    const line = text.split('\n').find((l) => l.startsWith('- GSE232215'));
    expect(line).toMatch(/Types: Third-party reanalysis; .* sequencing$/);
    expect(line).not.toMatch(/Organisms|Samples/);
  });

  it('renders a title holding Markdown characters as the text it is', async () => {
    planFull([HIPS_PMID], [{ ...(HIPS_SERIES[0] as GeoDocument), title: CUT_AND_TAG_TITLE }]);
    const { structured, text } = await call({ pmids: [HIPS_PMID], includeGeoSeries: true });
    const title = structured.articles[0]?.geoSeries?.[0]?.title as string;
    expect(title).toMatch(/ \[CUT&Tag \]$/);
    expect(text).not.toContain('[CUT&Tag ]');
    expect(readCommonMark(text)).toContain(`GSE246103 — ${title} — Types:`);
  });

  it('lists 300 series of one article in full on both surfaces', async () => {
    const docs = Array.from(
      { length: 300 },
      (_, i): GeoDocument => ({
        uid: String(200_020_000 - i),
        accession: `GSE${20_000 - i}`,
        title: `Series ${i} of *_many_*`,
        gdsType: 'Other; Third-party reanalysis',
        taxon: 'Drosophila melanogaster; Homo sapiens',
        nSamples: String(i + 1),
        pmids: ['21430782'],
      }),
    );
    planFull(['21430782'], docs);

    const { structured, text } = await call({ pmids: ['21430782'], includeGeoSeries: true });

    const series = structured.articles[0]?.geoSeries ?? [];
    expect(series).toHaveLength(300);
    expect(text).toContain('#### GEO Series (300)');
    const rendered = readCommonMark(text);
    for (const [i, s] of series.entries()) {
      expect(s.sampleCount).toBe(i + 1);
      expect(rendered).toContain(
        `GSE${20_000 - i} — Series ${i} of *_many_* — Types: Other; Third-party reanalysis — Organisms: Drosophila melanogaster; Homo sapiens — Samples: ${i + 1}`,
      );
    }
    // 300 UIDs run past the length the client sends in a URL, so ESummary goes out as a POST.
    expect(sent.at(-1)?.params.get('id')?.split(',')).toHaveLength(300);
  });

  it('asks about journal articles only, by the PMID EFetch returned, and leaves a book without the field', async () => {
    plans.efetch = [articleSetXml(consortiumRecordXml('', HIPS_PMID), GENEREVIEWS_CHAPTER_XML)];
    plans.elink = [elinkXml([HIPS_PMID], uidsOf(HIPS_SERIES))];
    plans.esummary = [summaryOf(HIPS_SERIES)];
    const { accessions, text } = await call({
      pmids: [`00${HIPS_PMID}`, '20301425', '99999999'],
      includeGeoSeries: true,
    });
    expect(accessions[HIPS_PMID]).toHaveLength(8);
    expect(accessions).toHaveProperty('20301425', undefined);
    expect(text.match(/GEO Series/g)).toHaveLength(1);
    expect(sent.find((r) => r.endpoint === 'elink')?.params.get('id')).toBe(HIPS_PMID);
  });

  it.each([
    ['only a book', articleSetXml(GENEREVIEWS_CHAPTER_XML), undefined],
    ['no article', articleSetXml(), /^No articles were returned/],
  ])('sends no lookup when EFetch returned %s', async (_label, body, notice) => {
    plans.efetch = [body];
    const { structured, text } = await call({ pmids: ['20301425'], includeGeoSeries: true });
    expect(sent.map((r) => r.endpoint)).toEqual(['efetch']);
    if (notice) expect(structured.notice).toMatch(notice);
    else expect(structured).not.toHaveProperty('notice');
    expect(text).not.toContain('GEO');
  });
});

describe('includeGeoSeries: off', () => {
  it('sends EFetch alone and returns the flagged answer less the field, byte for byte', async () => {
    planFull([HIPS_PMID, FIGSHARE_PMID], [...HIPS_SERIES, FIGSHARE_SERIES]);
    const pmids = [HIPS_PMID, FIGSHARE_PMID];
    const plain = await call({ pmids });
    expect(sent.map((r) => r.endpoint)).toEqual(['efetch']);
    const off = await call({ pmids, includeGeoSeries: false });
    expect(sent.map((r) => r.endpoint)).toEqual(['efetch', 'efetch']);
    const on = await call({ pmids, includeGeoSeries: true });

    expect(JSON.stringify(plain.structured)).toBe(JSON.stringify(off.structured));
    expect(plain.text).toBe(off.text);
    expect(plain.text).not.toContain('GEO');
    const stripped = {
      ...on.structured,
      articles: on.structured.articles.map(({ geoSeries: _geoSeries, ...rest }) => rest),
    };
    expect(JSON.stringify(plain.structured)).toBe(JSON.stringify(stripped));
  });
});

/** What every failed lookup leaves: the articles, no field, no GEO block, and this notice. */
const failedNotice = (reason: string, retry = true) =>
  `NCBI did not return the GEO series for these 2 articles (\`${reason}\`), so \`geoSeries\` is missing; that does not mean there are none.${retry ? ' Call again to get them.' : ''}`;

describe('includeGeoSeries: a lookup that fails costs the field alone', () => {
  const pmids = [HIPS_PMID, FIGSHARE_PMID];
  const docs = [...HIPS_SERIES, FIGSHARE_SERIES];
  const ELINK = elinkXml(pmids, uidsOf(docs));
  const SUMMARY = summaryOf(docs);
  const midSamples = SUMMARY.slice(0, SUMMARY.lastIndexOf('<Samples>') + 60);
  const midDocuments = SUMMARY.slice(0, SUMMARY.lastIndexOf('<DocumentSummary uid='));
  const embedded = (content: string) =>
    elinkDocument(`<LinkSet>${idList(pmids)}${content}</LinkSet>`);

  /** Runs the failing call and checks what is left of it. */
  async function expectDegraded(reason: string, retry = true) {
    const { structured, text, elapsedMs, accessions } = await call({
      pmids,
      includeGeoSeries: true,
    });
    expect(accessions).toEqual({ [HIPS_PMID]: undefined, [FIGSHARE_PMID]: undefined });
    for (const article of structured.articles) expect(article).not.toHaveProperty('geoSeries');
    expect(structured.notice).toBe(failedNotice(reason, retry));
    expect(text).toContain('NCBI did not return the GEO series for these 2 articles');
    expect(text).not.toMatch(/GEO Series(?: \(|:)/);
    return elapsedMs;
  }

  it.each<[string, Reply, Reply | undefined, string, boolean?]>([
    [
      'ELink reporting an error',
      elinkDocument('<ERROR>Backend down</ERROR>'),
      undefined,
      'ncbi_unreachable',
    ],
    [
      'ELink reporting one in its LinkSet',
      embedded('<ERROR>Backend down</ERROR>'),
      undefined,
      'ncbi_unreachable',
    ],
    [
      'ELink reporting one in its LinkSetDb',
      embedded(
        '<LinkSetDb><DbTo>gds</DbTo><LinkName>pubmed_gds</LinkName><ERROR>Backend down</ERROR></LinkSetDb>',
      ),
      undefined,
      'ncbi_unreachable',
    ],
    [
      'ELink answering for one article of two',
      elinkXml([HIPS_PMID], uidsOf(HIPS_SERIES)),
      undefined,
      'ncbi_invalid_response',
    ],
    ['ELink cut off mid-body', { cut: ELINK.slice(0, -120) }, undefined, 'ncbi_invalid_response'],
    ['ELink failing mid-body', { reset: ELINK.slice(0, -120) }, undefined, 'ncbi_unreachable'],
    [
      'ELink answering an HTML page',
      '<html><body>Blocked</body></html>',
      undefined,
      'ncbi_unreachable',
    ],
    ['ELink answering 500', 500, undefined, 'ncbi_unreachable'],
    ['ELink answering 429', 429, undefined, 'ncbi_rate_limited'],
    [
      'ELink linking a record of no known kind',
      elinkXml(pmids, ['200159114', '400000001']),
      undefined,
      'ncbi_invalid_response',
    ],
    ['ESummary answering 500', ELINK, 500, 'ncbi_unreachable'],
    ['ESummary cut off inside a sample list', ELINK, { cut: midSamples }, 'ncbi_invalid_response'],
    ['ESummary cut off between two series', ELINK, { cut: midDocuments }, 'ncbi_invalid_response'],
    ['ESummary failing mid-body', ELINK, { reset: midSamples }, 'ncbi_unreachable'],
    ['ESummary holding no summary', ELINK, geoSummaryXml([]), 'ncbi_invalid_response'],
    [
      'ESummary reporting an error',
      ELINK,
      '<eSummaryResult><ERROR>Backend down</ERROR></eSummaryResult>',
      'ncbi_unreachable',
    ],
    [
      'ESummary finding nothing at all',
      ELINK,
      '<eSummaryResult><ERROR>Empty id list - nothing to do</ERROR></eSummaryResult>',
      'ncbi_resource_not_found',
      false,
    ],
  ])('%s', async (_label, elink, esummary, reason, retry) => {
    plans.efetch = [articles(...pmids)];
    plans.elink = [elink];
    if (esummary !== undefined) plans.esummary = [esummary];
    // Half of what EFetch left of the 50 s, whatever the failure and its retries.
    expect(await expectDegraded(reason, retry)).toBeLessThanOrEqual(CALL_DEADLINE_MS / 2);
  });

  it('names no reason and offers no retry for a request NCBI rejects', async () => {
    plans.efetch = [articles(...pmids)];
    plans.elink = [400];
    const { structured } = await call({ pmids, includeGeoSeries: true });
    expect(structured.notice).toBe(
      'NCBI did not return the GEO series for these 2 articles, so `geoSeries` is missing; that does not mean there are none.',
    );
    expect(count('elink')).toBe(1);
  });

  describe('and the time it may take', () => {
    /** The call's first request goes out at once; the lookup's share is half of what is left. */
    it.each<[string, Reply, Reply, number]>([
      ['ELink never answering', { hang: true }, SUMMARY, 25_000],
      ['ELink stalling mid-body', { stall: ELINK.slice(0, -120) }, SUMMARY, 25_000],
      ['ESummary never answering', ELINK, { hang: true }, 25_000],
      ['ESummary stalling inside a sample list', ELINK, { stall: midSamples }, 25_000],
      [
        'ELink answering at 20 s and ESummary never',
        { body: ELINK, latencyMs: 20_000 },
        { hang: true },
        25_000,
      ],
      [
        'both answering, together past the share',
        { body: ELINK, latencyMs: 13_000 },
        { body: SUMMARY, latencyMs: 13_000 },
        25_000,
      ],
    ])('%s: the articles go out at 25 s', async (_label, elink, esummary, settledAtMs) => {
      plans.efetch = [articles(...pmids)];
      plans.elink = [elink];
      plans.esummary = [esummary];
      expect(await expectDegraded('ncbi_deadline_exceeded')).toBe(settledAtMs);
    });

    it('keeps a slow lookup that ends inside its share', async () => {
      planFull(pmids, docs);
      plans.elink = [{ body: ELINK, latencyMs: 12_000 }];
      plans.esummary = [{ body: SUMMARY, latencyMs: 12_000 }];
      const { accessions, elapsedMs, structured } = await call({ pmids, includeGeoSeries: true });
      expect(accessions[FIGSHARE_PMID]).toEqual(['GSE225147']);
      expect(structured).not.toHaveProperty('notice');
      expect(elapsedMs).toBe(GAP_MS + 24_000);
    });

    it('halves what a slow EFetch left, so the answer still lands inside the call’s 50 s', async () => {
      plans.efetch = [{ body: articles(...pmids), latencyMs: 28_000 }];
      plans.elink = [{ hang: true }];
      expect(await expectDegraded('ncbi_deadline_exceeded')).toBe(39_000);
    });

    it('sends nothing when EFetch used the whole deadline', async () => {
      plans.efetch = [articles(...pmids)];
      onRequest = (endpoint) => {
        if (endpoint === 'efetch') vi.setSystemTime(T0 + CALL_DEADLINE_MS);
      };
      await expectDegraded('ncbi_deadline_exceeded');
      expect(sent.map((r) => r.endpoint)).toEqual(['efetch']);
    });
  });

  it.each<[string, Endpoint]>([
    ['ELink', 'elink'],
    ['ESummary', 'esummary'],
  ])(
    'rejects with the caller’s reason when the call is cancelled during %s',
    async (_label, at) => {
      const tool = await buildTool();
      plans.efetch = [articles(...pmids)];
      plans.elink = [at === 'elink' ? { hang: true } : ELINK];
      plans.esummary = [{ hang: true }];
      const controller = new AbortController();
      const reason = new DOMException('The caller cancelled the request.', 'AbortError');
      onRequest = (endpoint) => {
        if (endpoint === at) setTimeout(() => controller.abort(reason), 1_000);
      };
      const ctx = createMockContext({ errors: tool.errors, signal: controller.signal });
      const handle = track(
        Promise.resolve(tool.handler(tool.input.parse({ pmids, includeGeoSeries: true }), ctx)),
      );
      const outcome = await driveUntilSettled(handle);
      expect(outcome).toMatchObject({ ok: false });
      expect((outcome as { error: unknown }).error).toBe(reason);
      expect(Date.now() - T0).toBeLessThan(3_000);
    },
  );

  it('still rejects on a failure that is no upstream one', async () => {
    const tool = await buildTool();
    const { getNcbiService } = await import('@/services/ncbi/ncbi-service.js');
    plans.efetch = [articles(...pmids)];
    const defect = new TypeError('a defect');
    vi.spyOn(getNcbiService(), 'geoSeries').mockRejectedValue(defect);
    const handle = track(
      Promise.resolve(
        tool.handler(
          tool.input.parse({ pmids, includeGeoSeries: true }),
          createMockContext({ errors: tool.errors }),
        ),
      ),
    );
    expect(await driveUntilSettled(handle)).toEqual({ ok: false, error: defect });
  });
});

describe('includeGeoSeries: a series NCBI does not describe', () => {
  const [scRna] = HIPS_SERIES as [GeoDocument];

  it('is named, the described ones stay, and an article with none is never `[]`', async () => {
    plans.efetch = [articles(HIPS_PMID, FIGSHARE_PMID)];
    plans.elink = [elinkXml([HIPS_PMID, FIGSHARE_PMID], [scRna.uid, '200225147'])];
    plans.esummary = [geoSummaryXml([geoDocumentXml(scRna), undescribedDocumentXml('200225147')])];

    const { accessions, structured, text } = await call({
      pmids: [HIPS_PMID, FIGSHARE_PMID],
      includeGeoSeries: true,
    });

    expect(accessions).toEqual({ [HIPS_PMID]: ['GSE246103'], [FIGSHARE_PMID]: undefined });
    expect(structured.articles[1]).not.toHaveProperty('geoSeries');
    expect(structured.notice).toBe(
      'NCBI links GSE225147 to these 2 articles but gave no usable summary of it, so which article has it is unknown: any `geoSeries` list here can be short of it, and an article without `geoSeries` can have it.',
    );
    expect(text).toContain('NCBI links GSE225147 to these 2 articles');
    expect(text).not.toContain('none linked by NCBI');
  });

  it('is named when ESummary leaves it out or it cites none of the articles', async () => {
    const elsewhere = { ...FIGSHARE_SERIES, pmids: ['999'] };
    plans.efetch = [articles(HIPS_PMID, FIGSHARE_PMID)];
    plans.elink = [elinkXml([HIPS_PMID, FIGSHARE_PMID], [scRna.uid, elsewhere.uid, '200000007'])];
    plans.esummary = [summaryOf([scRna, elsewhere])];
    const { structured } = await call({
      pmids: [HIPS_PMID, FIGSHARE_PMID],
      includeGeoSeries: true,
    });
    expect(structured.notice).toBe(
      'NCBI links GSE225147, GSE7 to these 2 articles but gave no usable summary of them, so which article has them is unknown: any `geoSeries` list here can be short of them, and an article without `geoSeries` can have them.',
    );
  });

  it.each([
    [
      'beside a described one',
      [geoDocumentXml(scRna)],
      ['GSE246103'],
      '`geoSeries` is short of it',
    ],
    ['alone', [], undefined, '`geoSeries` is missing'],
  ])(
    '%s, for a single article, says what its list lacks',
    async (_label, described, list, effect) => {
      plans.efetch = [articles(HIPS_PMID)];
      plans.elink = [
        elinkXml([HIPS_PMID], [...(described.length > 0 ? [scRna.uid] : []), '200999999']),
      ];
      plans.esummary = [geoSummaryXml([...described, undescribedDocumentXml('200999999')])];
      const { accessions, structured } = await call({ pmids: [HIPS_PMID], includeGeoSeries: true });
      expect(accessions).toEqual({ [HIPS_PMID]: list });
      expect(structured.notice).toBe(
        `NCBI links GSE999999 to this article but gave no usable summary of it, so ${effect}.`,
      );
    },
  );
});

describe('includeGeoSeries: more than 1,000 series', () => {
  const many = Array.from({ length: 21_257 }, (_, i) => String(200_100_000 + i));

  it.each([
    [
      ['22955616'],
      'NCBI links 21,257 GEO series to this article, more than the 1,000 one call describes, so `geoSeries` is missing.',
    ],
    [
      ['22955616', HIPS_PMID],
      'NCBI links 21,257 GEO series to these 2 articles together, more than the 1,000 one call describes, so `geoSeries` is missing. Ask for fewer articles at a time.',
    ],
  ])('for %j: gives the count, lists none, and asks ESummary nothing', async (pmids, notice) => {
    plans.efetch = [articles(...pmids)];
    plans.elink = [elinkXml(pmids, many)];
    const { structured, text } = await call({ pmids, includeGeoSeries: true });
    expect(structured.articles.map((a) => a.pmid)).toEqual(pmids);
    for (const article of structured.articles) expect(article).not.toHaveProperty('geoSeries');
    expect(structured.notice).toBe(notice);
    expect(text).toContain('NCBI links 21,257 GEO series');
    expect(text).not.toMatch(/GEO Series(?: \(|:)/);
    expect(count('esummary')).toBe(0);
  });
});

describe('includeGeoSeries under maxResponseCharacters', () => {
  const pmids = [HIPS_PMID, FIGSHARE_PMID];
  const docs = [...HIPS_SERIES, FIGSHARE_SERIES];

  it('counts the series in the size of their article', async () => {
    planFull(pmids, docs);
    const bare = await call({ pmids });
    const full = await call({ pmids, includeGeoSeries: true });
    const sizes = (s: Structured) => s.articles.map((a) => JSON.stringify(a).length);
    const bareTotal = sizes(bare.structured).reduce((n, size) => n + size, 0);
    const [first, second] = sizes(full.structured) as [number, number];
    expect(first).toBeGreaterThan(bareTotal);

    const exact = await call({
      pmids,
      includeGeoSeries: true,
      maxResponseCharacters: first + second,
    });
    expect(exact.structured.articles).toHaveLength(2);
    expect(exact.structured).not.toHaveProperty('deferred');

    const short = await call({
      pmids,
      includeGeoSeries: true,
      maxResponseCharacters: first + second - 1,
    });
    expect(short.accessions).toEqual({ [HIPS_PMID]: HIPS_SERIES.map((d) => d.accession) });
    expect(short.structured.deferred).toMatchObject({
      ids: [FIGSHARE_PMID],
      returnedCharacters: first,
    });

    // The size that fits both articles without their series defers the first with them.
    const small = await call({ pmids, includeGeoSeries: true, maxResponseCharacters: bareTotal });
    expect(small.structured.articles).toEqual([]);
    expect(small.structured.deferred?.ids).toEqual(pmids);
  });

  it.each<[string, () => void, string]>([
    [
      'a failed lookup',
      () => {
        plans.elink = [elinkDocument('<LinkSet><ERROR>Backend down</ERROR></LinkSet>')];
      },
      failedNotice('ncbi_unreachable'),
    ],
    [
      'an undescribed series',
      () => {
        plans.esummary = [
          geoSummaryXml([...HIPS_SERIES.map(geoDocumentXml), undescribedDocumentXml('200225147')]),
        ];
      },
      'NCBI links GSE225147 to these 2 articles but gave no usable summary of it, so which article has it is unknown: any `geoSeries` list here can be short of it, and an article without `geoSeries` can have it.',
    ],
    [
      'too many series',
      () => {
        plans.elink = [
          elinkXml(
            pmids,
            Array.from({ length: 1_001 }, (_, i) => String(200_000_001 + i)),
          ),
        ];
      },
      'NCBI links 1,001 GEO series to these 2 articles together, more than the 1,000 one call describes, so `geoSeries` is missing. Ask for fewer articles at a time.',
    ],
  ])('keeps the deferral notice beside the one for %s', async (_label, plan, geoNotice) => {
    planFull(pmids, docs);
    plan();
    const { structured, text } = await call({
      pmids,
      includeGeoSeries: true,
      maxResponseCharacters: 1,
    });
    expect(structured.truncated).toBe(true);
    expect(structured.notice).toMatch(
      /^The first article alone exceeds the requested maxResponseCharacters of 1,/,
    );
    expect(structured.notice?.endsWith(` ${geoNotice}`)).toBe(true);
    expect(text).toContain('The first article alone exceeds');
    expect(text).toContain(geoNotice.slice(0, 40));
  });
});
