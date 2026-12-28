/**
 * @fileoverview Tests for the NIH iCite service and its HTTP client: the
 * request shape (one GET, the pinned `fl` list, the URL bound), record
 * normalization over captured rows, the unrequested-record guard, and the retry
 * ladder — status mapping, reason stamping, and the total deadline. `fetch` is
 * stubbed at the global, so `fetchWithTimeout`'s real status mapping and
 * `withRetry`'s real backoff run under every case.
 * @module tests/services/icite/icite-service.test
 */

import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { IciteApiClient } from '@/services/icite/api-client.js';
import { IciteService } from '@/services/icite/icite-service.js';
import { ICITE_DEADLINE_MS } from '@/services/icite/types.js';

import {
  fetchedUrl,
  hangingUntilAborted,
  jsonResponse,
  pubsFrom,
  SAMPLE_ROWS,
  sampleRow,
  stallingAfterHeaders,
  stubIciteFetch,
} from './_icite-fixtures.js';

const TIMEOUT_MS = 20_000;

function makeService(maxRetries = 0): IciteService {
  return new IciteService(new IciteApiClient(), TIMEOUT_MS, maxRetries);
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('request shape', () => {
  it('sends one GET to /api/pubs with the PMIDs in order and the pinned fl list', async () => {
    const fetchMock = stubIciteFetch();
    await makeService().fetchRecords(['9500320', '1', '23456789'], createMockContext());

    expect(fetchMock).toHaveBeenCalledOnce();
    const url = fetchedUrl(fetchMock);
    expect(`${url.origin}${url.pathname}`).toBe('https://icite.od.nih.gov/api/pubs');
    expect(url.searchParams.get('pmids')).toBe('9500320,1,23456789');
    expect(url.searchParams.get('fl')).toBe(
      'pmid,title,year,journal,doi,is_research_article,is_clinical,provisional,citation_count,citations_per_year,expected_citations_per_year,field_citation_rate,relative_citation_ratio,nih_percentile,apt,human,animal,molecular_cellular,citedByClinicalArticle,cited_by_clin',
    );
    expect([...url.searchParams.keys()]).toEqual(['pmids', 'fl']);
    expect(fetchMock.mock.calls[0]?.[1]?.method ?? 'GET').toBe('GET');
  });

  it.each([
    ['200 eight-digit PMIDs', Array.from({ length: 200 }, (_, i) => String(23_456_789 + i))],
    [
      '200 PMIDs at the largest value sent',
      Array.from({ length: 200 }, (_, i) => String(1_000_000_000 - i)),
    ],
  ])('keeps the request URL for %s under 4,000 characters', async (_label, pmids) => {
    const fetchMock = stubIciteFetch(() => jsonResponse({ data: [] }));
    await makeService().fetchRecords(pmids, createMockContext());

    expect(fetchMock).toHaveBeenCalledOnce();
    const sent = String(fetchMock.mock.calls[0]?.[0]);
    expect(sent.length).toBeLessThan(4_000);
    expect(new URL(sent).searchParams.get('pmids')?.split(',')).toEqual(pmids);
  });
});

describe('record normalization', () => {
  async function fetchOne(pmid: string) {
    stubIciteFetch();
    const [record] = await makeService().fetchRecords([pmid], createMockContext());
    return record;
  }

  it('maps a fully scored row to every field, counting cited_by_clin and keeping its PMIDs', async () => {
    expect(await fetchOne('23456789')).toEqual({
      pmid: '23456789',
      title:
        'Hospital volume is associated with survival but not multimodality therapy in Medicare patients with advanced head and neck cancer.',
      year: 2013,
      journal: 'Cancer',
      doi: '10.1002/cncr.27976',
      isResearchArticle: true,
      isClinical: false,
      relativeCitationRatio: 1.972190464032035,
      rcrProvisional: false,
      nihPercentile: 73,
      citationCount: 53,
      citationsPerYear: 4.076923076923077,
      expectedCitationsPerYear: 2.0672055520378247,
      fieldCitationRate: 5.24475244958888,
      apt: 0.75,
      human: 1,
      animal: 0,
      molecularCellular: 0,
      citedByClinicalArticle: true,
      clinicalCitationCount: 3,
      clinicalCitationPmids: ['25488965', '41057590', '29180076'],
    });
  });

  it('leaves a null RCR, percentile, expected rate, and DOI absent, with no provisional flag', async () => {
    const record = await fetchOne('14907713');
    expect(record).toEqual({
      pmid: '14907713',
      title: 'Protein measurement with the Folin phenol reagent.',
      year: 1951,
      journal: 'J Biol Chem',
      isResearchArticle: true,
      isClinical: false,
      citationCount: 289010,
      citationsPerYear: 3853.4666666666667,
      fieldCitationRate: 3.356447854153346,
      apt: 0.25,
      human: 0,
      animal: 0,
      molecularCellular: 0,
      citedByClinicalArticle: true,
      clinicalCitationCount: 1045,
      clinicalCitationPmids: (sampleRow('14907713').cited_by_clin as number[]).map(String),
    });
  });

  it('keeps the clinical citing PMIDs in the order iCite lists them, one per counted citation', async () => {
    const record = await fetchOne('14907713');
    // Neither numeric nor lexicographic order: iCite's own.
    expect(record?.clinicalCitationPmids?.slice(0, 4)).toEqual([
      '11684527',
      '1084',
      '2254711',
      '23025591',
    ]);
    expect(record?.clinicalCitationPmids).toHaveLength(1045);
    expect(record?.clinicalCitationCount).toBe(1045);
  });

  it.each([
    ['citedByClinicalArticle: false', false],
    ['citedByClinicalArticle: true', true],
  ])('lists no PMIDs for an empty cited_by_clin beside %s', async (_label, cited) => {
    const rows = new Map([
      ['23456789', { ...sampleRow('23456789'), citedByClinicalArticle: cited, cited_by_clin: [] }],
    ]);
    stubIciteFetch(pubsFrom(rows));
    const [record] = await makeService().fetchRecords(['23456789'], createMockContext());

    expect(record).toMatchObject({ citedByClinicalArticle: cited, clinicalCitationCount: 0 });
    expect(record).not.toHaveProperty('clinicalCitationPmids');
  });

  it('keeps a list beside an absent citedByClinicalArticle, whose count stays unknown', async () => {
    const { citedByClinicalArticle: _flag, ...row } = sampleRow('23456789');
    stubIciteFetch(pubsFrom(new Map([['23456789', row]])));
    const [record] = await makeService().fetchRecords(['23456789'], createMockContext());

    expect(record?.clinicalCitationPmids).toEqual(['25488965', '41057590', '29180076']);
    expect(record).not.toHaveProperty('clinicalCitationCount');
  });

  it('reads a digit-string entry as the PMID it spells', async () => {
    const rows = new Map([
      ['23456789', { ...sampleRow('23456789'), cited_by_clin: [25488965, '41057590'] }],
    ]);
    stubIciteFetch(pubsFrom(rows));
    const [record] = await makeService().fetchRecords(['23456789'], createMockContext());
    expect(record?.clinicalCitationPmids).toEqual(['25488965', '41057590']);
  });

  it.each([
    ['a null entry', [25488965, null]],
    ['a zero', [25488965, 0]],
    ['a fraction', [25488965, 1.5]],
    ['a zero-padded string', [25488965, '041057590']],
    ['an object', [25488965, { pmid: 41057590 }]],
  ])('drops the whole list when it holds %s, keeping its count', async (_label, list) => {
    const rows = new Map([['23456789', { ...sampleRow('23456789'), cited_by_clin: list }]]);
    stubIciteFetch(pubsFrom(rows));
    const [record] = await makeService().fetchRecords(['23456789'], createMockContext());

    expect(record).toMatchObject({ citedByClinicalArticle: true, clinicalCitationCount: 2 });
    expect(record).not.toHaveProperty('clinicalCitationPmids');
  });

  it.each([
    ['38538943', { relativeCitationRatio: 1.0247186630955916, rcrProvisional: true }],
    ['40140593', { relativeCitationRatio: 1.250743984792145, rcrProvisional: true }],
  ])('keeps provisional: true beside the RCR of %s', async (pmid, expected) => {
    expect(await fetchOne(pmid)).toMatchObject(expected);
  });

  it('drops provisional: false when iCite reports no RCR', async () => {
    const record = await fetchOne('40140594');
    expect(sampleRow('40140594')).toMatchObject({
      provisional: false,
      relative_citation_ratio: null,
    });
    expect(record).not.toHaveProperty('relativeCitationRatio');
    expect(record).not.toHaveProperty('rcrProvisional');
    expect(record).not.toHaveProperty('nihPercentile');
    expect(record).toMatchObject({ citationCount: 0, clinicalCitationCount: 0 });
  });

  it('reads a null cited_by_clin beside citedByClinicalArticle: false as zero clinical citations', async () => {
    expect(sampleRow('1')).toMatchObject({ citedByClinicalArticle: false, cited_by_clin: null });
    const record = await fetchOne('1');
    expect(record).toMatchObject({
      citedByClinicalArticle: false,
      clinicalCitationCount: 0,
      relativeCitationRatio: 3.0710986551182264,
    });
    expect(record).not.toHaveProperty('clinicalCitationPmids');
  });

  it('returns an unscored row with its identity and content fields only', async () => {
    expect(await fetchOne('42791233')).toEqual({
      pmid: '42791233',
      title:
        'Comprehensive Metabolic Profiling of Brucea javanica Oil Oral Emulsion in Rat Serum by Ultrahigh Performance Liquid Chromatography Time-of-Flight Mass Spectrometry and Its Correlation With Anti-Glioblastoma Activity.',
      year: 2026,
      journal: 'Biomed Chromatogr',
      doi: '10.1002/bmc.70628',
      isResearchArticle: true,
      isClinical: false,
      human: 0.14285714285714285,
      animal: 0.5714285714285714,
      molecularCellular: 0.2857142857142857,
    });
  });

  it('keeps the title as iCite serves it, markup included, for the tool to render', async () => {
    expect((await fetchOne('41304192'))?.title).toBe(sampleRow('41304192').title);
  });

  it('leaves the clinical count unknown and lists no PMIDs when the flag is set but the list is null, and drops mistyped values', async () => {
    const rows = new Map([
      [
        '23456789',
        {
          ...sampleRow('23456789'),
          cited_by_clin: null,
          relative_citation_ratio: '1.97',
          year: null,
          title: '   ',
        },
      ],
    ]);
    stubIciteFetch(pubsFrom(rows));
    const [record] = await makeService().fetchRecords(['23456789'], createMockContext());

    expect(record).toMatchObject({ citedByClinicalArticle: true, citationCount: 53 });
    for (const key of [
      'clinicalCitationCount',
      'clinicalCitationPmids',
      'relativeCitationRatio',
      'rcrProvisional',
      'year',
      'title',
    ]) {
      expect(record).not.toHaveProperty(key);
    }
  });

  it('returns records in the order iCite sends them', async () => {
    stubIciteFetch();
    const records = await makeService().fetchRecords(
      ['9500320', '1', '23456789'],
      createMockContext(),
    );
    expect(records.map((r) => r.pmid)).toEqual(['1', '23456789', '9500320']);
  });
});

/**
 * The same PMID list draws the same answer, so the failure carries `retryable:
 * false` itself — the framework fills only the contract's recovery hint onto a
 * service throw, never its `retryable`. (#278)
 */
describe('unrequested-record guard', () => {
  it('fails as a non-retryable icite_unrequested_record, without retrying, when iCite answers with a PMID not sent', async () => {
    // iCite's answer to a list holding no PMID it accepts: its first records from PMID 1.
    const fetchMock = stubIciteFetch(() => jsonResponse({ data: [sampleRow('1')] }));
    const error = await makeService(3)
      .fetchRecords(['23456789'], createMockContext())
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(McpError);
    expect((error as McpError).code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect((error as McpError).data).toEqual({
      reason: 'icite_unrequested_record',
      retryable: false,
      unrequestedPmid: '1',
    });
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it('fails the same way on a record whose PMID is not a PMID', async () => {
    const fetchMock = stubIciteFetch(() => jsonResponse({ data: [{ pmid: 0 }] }));
    await expect(
      makeService(3).fetchRecords(['23456789'], createMockContext()),
    ).rejects.toMatchObject({
      data: { reason: 'icite_unrequested_record', retryable: false, unrequestedPmid: '0' },
    });
    expect(fetchMock).toHaveBeenCalledOnce();
  });
});

describe('failures and retries', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** Run a call to completion under the fake clock and return what it threw. */
  async function settle(call: Promise<unknown>): Promise<unknown> {
    const outcome = call.then(
      () => {
        throw new Error('expected the call to fail');
      },
      (error: unknown) => error,
    );
    await vi.runAllTimersAsync();
    return outcome;
  }

  it.each([
    ['a non-JSON body', () => new Response('<html>Bad gateway</html>', { status: 200 })],
    ['JSON without a data list', () => jsonResponse({ message: 'maintenance' })],
  ])('retries %s, then fails as icite_invalid_response', async (_label, reply) => {
    const fetchMock = stubIciteFetch(reply);
    const error = await settle(makeService(2).fetchRecords(['23456789'], createMockContext()));

    expect(error).toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: { reason: 'icite_invalid_response', retryAttempts: 3 },
    });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('reports HTTP 5xx on every attempt as icite_unreachable', async () => {
    const fetchMock = stubIciteFetch(() => new Response('upstream down', { status: 503 }));
    const error = await settle(makeService(2).fetchRecords(['23456789'], createMockContext()));

    expect(error).toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: { reason: 'icite_unreachable', retryAttempts: 3, status: 503 },
    });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('leaves an HTTP 501 without a reason, since every iCite outage reason promises a retry can help', async () => {
    const fetchMock = stubIciteFetch(() => new Response('not implemented', { status: 501 }));
    const error = await settle(makeService(2).fetchRecords(['23456789'], createMockContext()));

    expect(error).toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: { retryable: false, status: 501 },
    });
    expect((error as McpError).data).not.toHaveProperty('reason');
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it('reports a network failure on every attempt as icite_unreachable', async () => {
    stubIciteFetch(() => Promise.reject(new TypeError('fetch failed')));
    const error = await settle(makeService(1).fetchRecords(['23456789'], createMockContext()));

    expect(error).toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: { reason: 'icite_unreachable', retryAttempts: 2 },
    });
  });

  it('recovers when a retry succeeds', async () => {
    let attempt = 0;
    const fetchMock = stubIciteFetch((url) =>
      ++attempt === 1 ? new Response('busy', { status: 502 }) : pubsFrom()(url),
    );
    const call = makeService(2).fetchRecords(['23456789'], createMockContext());
    await vi.runAllTimersAsync();

    await expect(call).resolves.toEqual([expect.objectContaining({ pmid: '23456789' })]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('waits out the Retry-After of a 429 and keeps it in seconds, with no reason stamped', async () => {
    const start = Date.now();
    const starts: number[] = [];
    stubIciteFetch(() => {
      starts.push(Date.now() - start);
      return new Response('slow down', { status: 429, headers: { 'retry-after': '3' } });
    });
    const error = await settle(makeService(1).fetchRecords(['23456789'], createMockContext()));

    expect(error).toMatchObject({
      code: JsonRpcErrorCode.RateLimited,
      data: { retryAfter: 3, retryAttempts: 2 },
    });
    expect((error as McpError).data?.reason).toBeUndefined();
    // The backoff alone would send the retry after 1 s.
    expect(starts).toEqual([0, 3_000]);
  });

  it('settles a stalled upstream at the total deadline as icite_deadline_exceeded', async () => {
    const fetchMock = stubIciteFetch(hangingUntilAborted);
    const start = Date.now();
    const error = await settle(makeService(3).fetchRecords(['23456789'], createMockContext()));

    expect(error).toMatchObject({
      code: JsonRpcErrorCode.Timeout,
      message: `NIH iCite request deadline (${ICITE_DEADLINE_MS}ms) exceeded`,
      data: { reason: 'icite_deadline_exceeded', deadlineMs: ICITE_DEADLINE_MS },
    });
    expect(Date.now() - start).toBe(ICITE_DEADLINE_MS);
    // 20 s + 20 s per-attempt timeouts with backoff between leave the third
    // attempt only what remains of the deadline; there is no fourth.
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('runs the whole ladder on a body that stalls after its 200 headers, ending at the total deadline', async () => {
    const fetchMock = stubIciteFetch(stallingAfterHeaders);
    const start = Date.now();
    const error = await settle(makeService(3).fetchRecords(['23456789'], createMockContext()));

    expect(error).toMatchObject({
      code: JsonRpcErrorCode.Timeout,
      data: { reason: 'icite_deadline_exceeded', deadlineMs: ICITE_DEADLINE_MS },
    });
    expect(Date.now() - start).toBe(ICITE_DEADLINE_MS);
    // The per-request timeout covers the body: each stalled read ends at 20 s.
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  /**
   * The tool call's deadline, passed down beside the caller's signal: the call runs
   * under it or under iCite's own deadline, whichever leaves less time, and an
   * expiry reports the length of the one that fired. (#310)
   */
  describe('under a tool call deadline', () => {
    /** A deadline `totalMs` long with `leftMs` of it left. */
    const deadlineWith = (leftMs: number, totalMs: number) => ({
      expiresAt: Date.now() + leftMs,
      totalMs,
    });

    /** Run a call under the fake clock; return what it threw and the instant it settled. */
    async function settleTimed(call: Promise<unknown>) {
      const start = Date.now();
      let settledAfterMs: number | undefined;
      const outcome = call.then(
        () => {
          throw new Error('expected the call to fail');
        },
        (error: unknown) => {
          settledAfterMs = Date.now() - start;
          return error;
        },
      );
      await vi.runAllTimersAsync();
      return { error: await outcome, settledAfterMs };
    }

    it('settles at the instant the deadline runs out when it leaves less time than iCite’s own', async () => {
      const fetchMock = stubIciteFetch(hangingUntilAborted);
      const { error, settledAfterMs } = await settleTimed(
        makeService(3).fetchRecords(
          ['23456789'],
          createMockContext(),
          deadlineWith(30_000, 60_000),
        ),
      );

      expect(error).toMatchObject({
        code: JsonRpcErrorCode.Timeout,
        message: 'NIH iCite request deadline (60000ms) exceeded',
        data: { reason: 'icite_deadline_exceeded', deadlineMs: 60_000 },
      });
      expect(settledAfterMs).toBe(30_000);
      // A 20 s attempt, 1 s of backoff, and the second attempt cut at 30 s.
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('still ends at iCite’s own deadline, reporting its length, when the call has more time left', async () => {
      stubIciteFetch(hangingUntilAborted);
      const { error, settledAfterMs } = await settleTimed(
        makeService(3).fetchRecords(
          ['23456789'],
          createMockContext(),
          deadlineWith(120_000, 120_000),
        ),
      );

      expect(error).toMatchObject({
        code: JsonRpcErrorCode.Timeout,
        data: { reason: 'icite_deadline_exceeded', deadlineMs: ICITE_DEADLINE_MS },
      });
      expect(settledAfterMs).toBe(ICITE_DEADLINE_MS);
    });

    it.each([0, 1])(
      'sends nothing and arms no timer on a deadline with %i ms left',
      async (leftMs) => {
        const fetchMock = stubIciteFetch();
        const error = await makeService(3)
          .fetchRecords(['23456789'], createMockContext(), deadlineWith(leftMs, 60_000))
          .catch((e: unknown) => e);

        expect(error).toMatchObject({
          code: JsonRpcErrorCode.Timeout,
          message: 'NIH iCite request deadline (60000ms) exceeded',
          data: { reason: 'icite_deadline_exceeded', deadlineMs: 60_000 },
        });
        expect(fetchMock).not.toHaveBeenCalled();
        expect(vi.getTimerCount()).toBe(0);
      },
    );

    it("passes a caller's cancellation through, never as the deadline", async () => {
      const controller = new AbortController();
      const fetchMock = stubIciteFetch(hangingUntilAborted);
      const call = makeService(3)
        .fetchRecords(
          ['23456789'],
          createMockContext({ signal: controller.signal }),
          deadlineWith(30_000, 60_000),
        )
        .catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(100);
      controller.abort();
      const error = await call;

      expect(fetchMock).toHaveBeenCalledOnce();
      expect(error).toMatchObject({ code: JsonRpcErrorCode.RequestCancelled });
      expect((error as McpError).data?.reason).toBeUndefined();
    });

    it("passes a caller's cancellation through when the deadline is spent too", async () => {
      const controller = new AbortController();
      controller.abort();
      stubIciteFetch(hangingUntilAborted);
      const error = await settle(
        makeService(3).fetchRecords(
          ['23456789'],
          createMockContext({ signal: controller.signal }),
          deadlineWith(0, 60_000),
        ),
      );

      expect(error).toMatchObject({ code: JsonRpcErrorCode.RequestCancelled });
      expect((error as McpError).data?.reason).toBeUndefined();
    });
  });

  /**
   * Attempts that end on a Timeout while the deadline has not fired — retries spent,
   * or the next backoff would not fit the time left — are `icite_timed_out`, and the
   * framework's `retry_deadline_exceeded` never reaches the caller. (#310)
   */
  describe('attempts that time out', () => {
    it('reports per-request timeouts on every attempt as icite_timed_out once retries run out', async () => {
      const fetchMock = stubIciteFetch(hangingUntilAborted);
      const error = await settle(makeService(1).fetchRecords(['23456789'], createMockContext()));

      expect(error).toMatchObject({
        code: JsonRpcErrorCode.Timeout,
        data: { reason: 'icite_timed_out', retryAttempts: 2, errorSource: 'FetchTimeout' },
      });
      expect((error as McpError).message).toMatch(/\(failed after 2 attempts\)$/);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('reports an HTTP 504 on every attempt as icite_timed_out', async () => {
      const fetchMock = stubIciteFetch(() => new Response('gateway timeout', { status: 504 }));
      const error = await settle(makeService(2).fetchRecords(['23456789'], createMockContext()));

      expect(error).toMatchObject({
        code: JsonRpcErrorCode.Timeout,
        data: { reason: 'icite_timed_out', retryAttempts: 3, status: 504 },
      });
      expect(fetchMock).toHaveBeenCalledTimes(3);
    });

    it('reports a timeout as icite_timed_out when the next backoff would not fit the time left', async () => {
      const fetchMock = stubIciteFetch(hangingUntilAborted);
      // The first attempt times out at 20 s with 500 ms left: a 1 s backoff cannot fit.
      const error = await settle(
        makeService(3).fetchRecords(['23456789'], createMockContext(), {
          expiresAt: Date.now() + 20_500,
          totalMs: 60_000,
        }),
      );

      expect(error).toMatchObject({
        code: JsonRpcErrorCode.Timeout,
        data: { reason: 'icite_timed_out', retryAttempts: 1, errorSource: 'FetchTimeout' },
      });
      expect((error as McpError).message).toMatch(/\(failed after 1 attempt\)$/);
      expect(fetchMock).toHaveBeenCalledOnce();
    });

    it('reports an HTTP 5xx as icite_unreachable when the next backoff would not fit the time left', async () => {
      stubIciteFetch(() => new Response('upstream down', { status: 503 }));
      const error = await settle(
        makeService(3).fetchRecords(['23456789'], createMockContext(), {
          expiresAt: Date.now() + 500,
          totalMs: 60_000,
        }),
      );

      expect(error).toMatchObject({
        code: JsonRpcErrorCode.ServiceUnavailable,
        data: { reason: 'icite_unreachable', retryAttempts: 1, status: 503 },
      });
    });
  });

  it("passes a caller's cancellation through without stamping a reason or retrying", async () => {
    const controller = new AbortController();
    const fetchMock = stubIciteFetch(hangingUntilAborted);
    const call = makeService(3)
      .fetchRecords(['23456789'], createMockContext({ signal: controller.signal }))
      .catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(100);
    controller.abort();
    const error = await call;

    expect(fetchMock).toHaveBeenCalledOnce();
    expect(error).toMatchObject({ code: JsonRpcErrorCode.RequestCancelled });
    expect((error as McpError).data?.reason).toBeUndefined();
  });

  describe('a service built by initIciteService', () => {
    afterEach(() => {
      vi.unstubAllEnvs();
      vi.resetModules();
    });

    it('runs on the Europe PMC per-request timeout and retry count, not NCBI’s', async () => {
      vi.stubEnv('EUROPEPMC_TIMEOUT_MS', '5000');
      vi.stubEnv('EUROPEPMC_MAX_RETRIES', '1');
      vi.stubEnv('NCBI_TIMEOUT_MS', '8000');
      vi.stubEnv('NCBI_MAX_RETRIES', '4');
      // Fresh modules, so the server config is parsed from the stubbed environment.
      vi.resetModules();
      const mod = await import('@/services/icite/icite-service.js');
      mod.initIciteService();
      const t0 = Date.now();
      const starts: number[] = [];
      const fetchMock = stubIciteFetch((url, init) => {
        starts.push(Date.now() - t0);
        return hangingUntilAborted(url, init);
      });

      const error = await settle(
        mod.getIciteService().fetchRecords(['23456789'], createMockContext()),
      );

      expect(error).toMatchObject({
        code: JsonRpcErrorCode.Timeout,
        data: { reason: 'icite_timed_out', retryAttempts: 2, errorSource: 'FetchTimeout' },
      });
      // Two 5 s attempts with the 1 s backoff between them.
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(starts).toEqual([0, 6_000]);
      expect(Date.now() - t0).toBe(11_000);
    });
  });
});

/**
 * The citing-list request behind `pubmed_find_related` `cited_by` (#339). Rows
 * 10000001 and 43055705 are live `/pubs` answers under its `fl` list
 * (2026-12-05): a scored record with ten citers, and a 2026 record iCite counts
 * no citations for, whose `cited_by` it leaves null.
 */
describe('fetchCitedBy', () => {
  const ROW_10000001 = {
    _id: '10000001',
    pmid: 10000001,
    citation_count: 10,
    cited_by: [
      39530364, 10007509, 32728238, 9913185, 21231188, 9054356, 9977700, 27897145, 38681681,
      36781905,
    ],
  };
  const ROW_43055705 = { _id: '43055705', pmid: 43055705, citation_count: 0, cited_by: null };

  const answering = (row: Record<string, unknown>) =>
    stubIciteFetch(pubsFrom(new Map([[String(row.pmid), row]])));
  const citedBy = (pmid: string, signal = new AbortController().signal) =>
    makeService().fetchCitedBy(pmid, createMockContext(), signal);

  it('sends one GET to /api/pubs for the PMID with its own fl list, leaving the metrics list as it was', async () => {
    const fetchMock = answering(ROW_10000001);
    await citedBy('10000001');

    expect(fetchMock).toHaveBeenCalledOnce();
    const url = fetchedUrl(fetchMock);
    expect(`${url.origin}${url.pathname}`).toBe('https://icite.od.nih.gov/api/pubs');
    expect(url.searchParams.get('pmids')).toBe('10000001');
    expect(url.searchParams.get('fl')).toBe('pmid,citation_count,cited_by');
    expect([...url.searchParams.keys()]).toEqual(['pmids', 'fl']);
  });

  it('lists every citing PMID as a number, in the order iCite sends them', async () => {
    answering(ROW_10000001);
    expect(await citedBy('10000001')).toEqual({ kind: 'listed', pmids: ROW_10000001.cited_by });
  });

  it('reads a digit-string entry as the PMID it spells', async () => {
    answering({ ...ROW_10000001, cited_by: [39530364, '10007509'] });
    expect(await citedBy('10000001')).toEqual({ kind: 'listed', pmids: [39530364, 10007509] });
  });

  it('reads a null cited_by beside citation_count 0 as a record with no citers', async () => {
    answering(ROW_43055705);
    expect(await citedBy('43055705')).toEqual({ kind: 'listed', pmids: [] });
  });

  it.each([
    ['a nonzero citation_count', { citation_count: 5 }],
    ['a null citation_count', { citation_count: null }],
    ['no citation_count', { citation_count: undefined }],
  ])('leaves the citers unknown when cited_by is null beside %s', async (_label, count) => {
    answering({ ...ROW_43055705, ...count });
    expect(await citedBy('43055705')).toEqual({ kind: 'unlisted' });
  });

  it.each([
    ['a null entry', [39530364, null]],
    ['a zero', [39530364, 0]],
    ['a fraction', [39530364, 1.5]],
    ['a negative number', [39530364, -5]],
    ['a number past the PMID ceiling', [39530364, 1_000_000_001]],
    ['a zero-padded string', [39530364, '010007509']],
    ['an object', [39530364, { pmid: 10007509 }]],
    ['a string, not a list', '39530364,10007509'],
    ['an object, not a list', { 0: 39530364 }],
  ])(
    'leaves the citers unknown, never partly listed, when cited_by holds %s',
    async (_label, list) => {
      answering({ ...ROW_10000001, cited_by: list });
      expect(await citedBy('10000001')).toEqual({ kind: 'unlisted' });
    },
  );

  it('answers no_record for a PMID absent from iCite’s data', async () => {
    const fetchMock = stubIciteFetch(() => jsonResponse({ data: [] }));
    expect(await citedBy('999999999')).toEqual({ kind: 'no_record' });
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it.each(['0', '1000000001', '99999999999999999999'])(
    'answers no_record for %s, a PMID iCite cannot be sent, without a request',
    async (pmid) => {
      const fetchMock = stubIciteFetch();
      expect(await citedBy(pmid)).toEqual({ kind: 'no_record' });
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  it('fails as a non-retryable icite_unrequested_record, without retrying, on a record for another PMID', async () => {
    const fetchMock = stubIciteFetch(() => jsonResponse({ data: [ROW_43055705] }));
    const error = await makeService(3)
      .fetchCitedBy('10000001', createMockContext(), new AbortController().signal)
      .catch((e: unknown) => e);

    expect(error).toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: { reason: 'icite_unrequested_record', retryable: false, unrequestedPmid: '43055705' },
    });
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  /**
   * A status the retry ladder never repeats keeps the code `fetchWithTimeout` maps it
   * to, with no service reason stamped: the tool records it as `unclassified_error`
   * and offers no retry.
   */
  it.each([
    ['403', 403, JsonRpcErrorCode.Forbidden],
    ['404', 404, JsonRpcErrorCode.NotFound],
    ['422', 422, JsonRpcErrorCode.ValidationError],
  ] as const)(
    'fails at once on an HTTP %s with its mapped code and no reason, sending one request',
    async (_label, status, code) => {
      const fetchMock = stubIciteFetch(() => new Response('refused', { status }));
      const error = await makeService(3)
        .fetchCitedBy('10000001', createMockContext(), new AbortController().signal)
        .catch((e: unknown) => e);

      expect(error).toBeInstanceOf(McpError);
      expect((error as McpError).code).toBe(code);
      expect((error as McpError).data).toMatchObject({ status });
      expect((error as McpError).data?.reason).toBeUndefined();
      expect(fetchMock).toHaveBeenCalledOnce();
    },
  );

  describe('under the shared retry ladder', () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      vi.spyOn(Math, 'random').mockReturnValue(0.5);
    });

    afterEach(() => {
      vi.restoreAllMocks();
    });

    async function settle(call: Promise<unknown>): Promise<unknown> {
      const outcome = call.then(
        () => {
          throw new Error('expected the call to fail');
        },
        (error: unknown) => error,
      );
      await vi.runAllTimersAsync();
      return outcome;
    }

    /**
     * `pubmed_find_related` waits for this list beside ELink's, so a degraded iCite
     * gets one retry here however many the metrics request is built for.
     */
    it('retries an HTTP 5xx once, though built for more, and reports it as icite_unreachable', async () => {
      const fetchMock = stubIciteFetch(() => new Response('upstream down', { status: 503 }));
      const start = Date.now();
      const error = await settle(
        makeService(3).fetchCitedBy('10000001', createMockContext(), new AbortController().signal),
      );

      expect(error).toMatchObject({
        code: JsonRpcErrorCode.ServiceUnavailable,
        data: { reason: 'icite_unreachable', retryAttempts: 2, status: 503 },
      });
      expect(fetchMock).toHaveBeenCalledTimes(2);
      // The one 1 s backoff (jitter pinned to its midpoint).
      expect(Date.now() - start).toBe(1_000);
    });

    it('makes no retry when the service is built for none', async () => {
      const fetchMock = stubIciteFetch(() => new Response('upstream down', { status: 503 }));
      const error = await settle(
        makeService(0).fetchCitedBy('10000001', createMockContext(), new AbortController().signal),
      );

      expect(error).toMatchObject({ data: { reason: 'icite_unreachable', retryAttempts: 1 } });
      expect(fetchMock).toHaveBeenCalledOnce();
    });

    it('times out a body that stalls after its 200 headers on both of its attempts, as icite_timed_out', async () => {
      const fetchMock = stubIciteFetch(stallingAfterHeaders);
      const start = Date.now();
      const error = await settle(
        makeService(3).fetchCitedBy('10000001', createMockContext(), new AbortController().signal),
      );

      expect(error).toMatchObject({
        code: JsonRpcErrorCode.Timeout,
        data: { reason: 'icite_timed_out', retryAttempts: 2 },
      });
      // Two 20 s per-request timeouts, each cutting a stalled body read, and the 1 s backoff.
      expect(Date.now() - start).toBe(41_000);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('settles a stalled upstream at the time the tool call’s deadline leaves, as icite_deadline_exceeded', async () => {
      stubIciteFetch(hangingUntilAborted);
      const start = Date.now();
      const error = await settle(
        makeService(3).fetchCitedBy('10000001', createMockContext(), new AbortController().signal, {
          expiresAt: Date.now() + 25_000,
          totalMs: 25_000,
        }),
      );

      expect(error).toMatchObject({
        code: JsonRpcErrorCode.Timeout,
        data: { reason: 'icite_deadline_exceeded', deadlineMs: 25_000 },
      });
      expect(Date.now() - start).toBe(25_000);
    });

    it('passes an abort of the signal it was handed through as a cancellation, not a deadline', async () => {
      const controller = new AbortController();
      const fetchMock = stubIciteFetch(hangingUntilAborted);
      const call = makeService(3)
        .fetchCitedBy('10000001', createMockContext(), controller.signal)
        .catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(100);
      controller.abort();
      const error = await call;

      expect(fetchMock).toHaveBeenCalledOnce();
      expect(error).toMatchObject({ code: JsonRpcErrorCode.RequestCancelled });
      expect((error as McpError).data?.reason).toBeUndefined();
    });
  });

  it('runs under the signal it was handed, not ctx.signal, which an aborted context does not cut short', async () => {
    const aborted = new AbortController();
    aborted.abort();
    answering(ROW_10000001);
    const result = await makeService().fetchCitedBy(
      '10000001',
      createMockContext({ signal: aborted.signal }),
      new AbortController().signal,
    );
    expect(result).toEqual({ kind: 'listed', pmids: ROW_10000001.cited_by });
  });
});

it('fixture holds the ten captured rows the suites use', () => {
  expect([...SAMPLE_ROWS.keys()].sort()).toEqual(
    [
      '1',
      '14907713',
      '23456789',
      '35355019',
      '38538943',
      '40140593',
      '40140594',
      '41304192',
      '42791233',
      '9500320',
    ].sort(),
  );
});
