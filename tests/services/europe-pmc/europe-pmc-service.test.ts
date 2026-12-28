/**
 * @fileoverview Tests for the Europe PMC service.
 * @module tests/services/europe-pmc/europe-pmc-service.test
 */

import { readFileSync } from 'node:fs';

import { z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { CallDeadline } from '@/services/call-deadline.js';

const mockFetchWithTimeout = vi.fn();

vi.mock('@cyanheads/mcp-ts-core/utils', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('@cyanheads/mcp-ts-core/utils');
  return {
    ...actual,
    fetchWithTimeout: mockFetchWithTimeout,
  };
});

const { defaultIsTransient } = await import('@cyanheads/mcp-ts-core/utils');
const { fetchWithTimeout: realFetchWithTimeout } = await vi.importActual<
  typeof import('@cyanheads/mcp-ts-core/utils')
>('@cyanheads/mcp-ts-core/utils');
const { EuropePmcApiClient } = await import('@/services/europe-pmc/api-client.js');
const { createEuropePmcRequestQueue } = await import('@/services/europe-pmc/request-queue.js');
const { EuropePmcService } = await import('@/services/europe-pmc/europe-pmc-service.js');
const { parsePmcArticle } = await import('@/services/ncbi/parsing/pmc-article-parser.js');

function jsonResponse(body: unknown, init: ResponseInit = {}) {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
    ...init,
  });
}

function xmlResponse(body: string, init: ResponseInit = {}) {
  return new Response(body, {
    status: 200,
    headers: { 'content-type': 'application/xml' },
    ...init,
  });
}

/**
 * Reproduce what `fetchWithTimeout` actually does on a non-2xx: it throws a
 * status-mapped `McpError` carrying `errorSource: 'FetchHttpError'`, never
 * resolves with the failing `Response`. `expectedStatuses` only lowers the log
 * severity. Mocking a resolved 404/503 `Response` models a state the real helper
 * cannot produce, and certifies branches that never execute. (#90) `retryAfter`
 * is the header read as whole seconds, whichever form it was sent in.
 */
function httpErrorRejection(
  status: number,
  code: JsonRpcErrorCode,
  body = '',
  retryAfter?: number,
) {
  return new McpError(code, `Fetch failed for <upstream>. Status: ${status}`, {
    status,
    statusText: '',
    body,
    statusCode: status,
    responseBody: body,
    ...(retryAfter !== undefined && { retryAfter }),
    errorSource: 'FetchHttpError',
  });
}

/**
 * The search parameters a request carried, whichever method sent them: the URL's
 * query on a GET, the form body on a POST. (#321)
 */
function paramsOf(url: string, init?: RequestInit): URLSearchParams {
  return init?.method === 'POST'
    ? new URLSearchParams(String(init.body))
    : new URL(url).searchParams;
}

/** The parameters of every request the stubbed `fetchWithTimeout` received, in order. */
const sentParams = (): URLSearchParams[] =>
  mockFetchWithTimeout.mock.calls.map(([url, , , init]) =>
    paramsOf(String(url), init as RequestInit | undefined),
  );

/** How each request the stubbed `fetchWithTimeout` received was sent: method and URL. */
const sentRoutes = (): string[] =>
  mockFetchWithTimeout.mock.calls.map(
    ([url, , , init]) => `${(init as RequestInit | undefined)?.method ?? 'GET'} ${String(url)}`,
  );

const EPMC_REST = 'https://www.ebi.ac.uk/europepmc/webservices/rest';
const POST_ROUTE = `POST ${EPMC_REST}/searchPOST`;

/**
 * 300 OR-joined `TITLE_ABS` clauses, about 9 KB: past the 2,000-character
 * composed length at which a search is POSTed, and past the URL length Europe
 * PMC accepts. (#321)
 */
const LONG_QUERY = Array.from({ length: 300 }, (_, i) => `TITLE_ABS:"term${i + 1} therapy"`).join(
  ' OR ',
);

/** The error a 503 ends as when no retries are configured. */
const UNREACHABLE_AFTER_ONE_503 = {
  code: JsonRpcErrorCode.ServiceUnavailable,
  message: expect.stringMatching(/Status: 503 \(failed after 1 attempt\)$/),
  data: { reason: 'europepmc_unreachable', attempts: 1 },
};

/** `EUROPEPMC_TOTAL_DEADLINE_MS`'s default: one call's budget across every attempt. */
const DEADLINE_MS = 45_000;

function makeService(
  opts: {
    email?: string;
    maxRetries?: number;
    minStartGapMs?: number;
    totalDeadlineMs?: number;
  } = {},
) {
  const client = new EuropePmcApiClient({
    timeoutMs: 20000,
    ...(opts.email && { email: opts.email }),
  });
  const queue = createEuropePmcRequestQueue(opts.minStartGapMs ?? 0);
  return new EuropePmcService(
    client,
    queue,
    opts.maxRetries ?? 0,
    opts.totalDeadlineMs ?? DEADLINE_MS,
  );
}

describe('EuropePmcService.search', () => {
  beforeEach(() => {
    mockFetchWithTimeout.mockReset();
  });

  it('parses a normal search response and exposes cursor pagination', async () => {
    mockFetchWithTimeout.mockResolvedValue(
      jsonResponse({
        hitCount: 42,
        nextCursorMark: 'NEXT_CURSOR',
        request: { cursorMark: '*', queryString: 'foo AND (SRC:"MED")' },
        resultList: {
          result: [
            {
              id: '1',
              source: 'MED',
              pmid: '1',
              title: 'A paper',
              doi: '10.1/x',
              isOpenAccess: 'Y',
              inEPMC: 'Y',
              abstractText: 'Abstract',
              firstPublicationDate: '2025-01-02',
            },
          ],
        },
      }),
    );

    const service = makeService();
    const result = await service.search({
      query: 'foo',
      sources: ['MED'],
      pageSize: 1,
      cursorMark: '*',
    });

    expect(result.hits).toHaveLength(1);
    expect(result.hits[0]?.source).toBe('MED');
    expect(result.hitCount).toBe(42);
    expect(result.nextCursorMark).toBe('NEXT_CURSOR');
    expect(result.cursorMark).toBe('*');
  });

  it('normalizes a single-hit response (scalar `result`, not array)', async () => {
    mockFetchWithTimeout.mockResolvedValue(
      jsonResponse({
        hitCount: 1,
        request: { cursorMark: '*' },
        resultList: { result: { id: 'PPR1', source: 'PPR', doi: '10.21203/x' } },
      }),
    );

    const service = makeService();
    const result = await service.search({ query: 'preprint', sources: ['PPR'] });

    expect(result.hits).toHaveLength(1);
    expect(result.hits[0]?.id).toBe('PPR1');
  });

  it('omits `nextCursorMark` when EPMC echoes the same cursor (final page sentinel)', async () => {
    mockFetchWithTimeout.mockResolvedValue(
      jsonResponse({
        hitCount: 1,
        nextCursorMark: 'CURSOR_X',
        request: { cursorMark: 'CURSOR_X' },
        resultList: { result: [{ id: '7', source: 'PMC' }] },
      }),
    );

    const service = makeService();
    const result = await service.search({ query: 'foo', pageSize: 1, cursorMark: 'CURSOR_X' });
    expect(result.nextCursorMark).toBeUndefined();
  });

  it('omits the fresh `nextCursorMark` Europe PMC returns on the short last page of a cursor walk', async () => {
    mockFetchWithTimeout.mockResolvedValue(
      jsonResponse({
        hitCount: 170,
        nextCursorMark: 'CURSOR_8',
        request: { cursorMark: 'CURSOR_7' },
        resultList: {
          result: Array.from({ length: 20 }, (_, i) => ({ id: `${i}`, source: 'MED' })),
        },
      }),
    );

    const service = makeService();
    const result = await service.search({ query: 'foo', pageSize: 25, cursorMark: 'CURSOR_7' });

    expect(result.hits).toHaveLength(20);
    expect(result.nextCursorMark).toBeUndefined();
  });

  it.each([
    ['an explicit pageSize', { pageSize: 3 }, 3],
    ['the default pageSize', {}, 25],
  ])('keeps `nextCursorMark` after a full page at %s', async (_label, size, count) => {
    mockFetchWithTimeout.mockResolvedValue(
      jsonResponse({
        hitCount: 500,
        nextCursorMark: 'CURSOR_2',
        request: { cursorMark: '*' },
        resultList: {
          result: Array.from({ length: count }, (_, i) => ({ id: `${i}`, source: 'MED' })),
        },
      }),
    );

    const service = makeService();
    const result = await service.search({ query: 'foo', ...size });

    expect(result.nextCursorMark).toBe('CURSOR_2');
  });

  it('builds query with source filter when sources are provided', async () => {
    mockFetchWithTimeout.mockResolvedValue(jsonResponse({ hitCount: 0 }));

    const service = makeService();
    await service.search({ query: 'cancer', sources: ['MED', 'PMC', 'PPR'] });

    const sent = new URL(String(mockFetchWithTimeout.mock.calls[0]?.[0])).searchParams.get('query');
    expect(sent).toBe('(cancer) AND (SRC:"MED" OR SRC:"PMC" OR SRC:"PPR")');
  });

  it('returns the query Europe PMC echoes back as the effective query', async () => {
    mockFetchWithTimeout.mockResolvedValue(
      jsonResponse({ hitCount: 2595, request: { queryString: '(alphafold) AND (SRC:"PPR")' } }),
    );

    const result = await makeService().search({ query: 'alphafold', sources: ['PPR'] });

    expect(result.query).toBe('(alphafold) AND (SRC:"PPR")');
  });

  it.each([
    ['no `request` echo at all', {}],
    ['a `request` echo with no `queryString`', { request: { cursorMark: '*' } }],
  ])('falls back to the query it sent, source filter included, on %s', async (_label, echo) => {
    mockFetchWithTimeout.mockResolvedValue(jsonResponse({ hitCount: 3, ...echo }));

    const result = await makeService().search({ query: ' alphafold ', sources: ['MED', 'PPR'] });

    const sent = new URL(mockFetchWithTimeout.mock.calls[0]?.[0] as string).searchParams.get(
      'query',
    );
    expect(result.query).toBe('(alphafold) AND (SRC:"MED" OR SRC:"PPR")');
    expect(result.query).toBe(sent);
  });

  it('sends an unfiltered query when sources is omitted', async () => {
    mockFetchWithTimeout.mockResolvedValue(jsonResponse({ hitCount: 0 }));
    const service = makeService();
    await service.search({ query: 'cancer' });
    const url = mockFetchWithTimeout.mock.calls[0]?.[0] as string;
    const decoded = decodeURIComponent(url);
    expect(decoded).not.toContain('SRC:');
  });

  it('URL-encodes a DOI query so slashes survive', async () => {
    mockFetchWithTimeout.mockResolvedValue(jsonResponse({ hitCount: 0 }));
    const service = makeService();
    await service.search({ query: 'DOI:"10.21203/rs.3.rs-9010375/v1"' });
    const url = mockFetchWithTimeout.mock.calls[0]?.[0] as string;
    expect(url).toContain('10.21203%2Frs.3.rs-9010375%2Fv1');
  });

  it('throws SerializationError on non-JSON body', async () => {
    mockFetchWithTimeout.mockResolvedValue(new Response('<html>not json</html>', { status: 200 }));
    const service = makeService();
    await expect(service.search({ query: 'foo' })).rejects.toMatchObject({
      data: { reason: 'europepmc_invalid_response' },
    });
  });

  it('splits diagnosis (message) from recovery hint on invalid sort — not byte-identical (#75)', async () => {
    // EPMC returns a {version}-only envelope when sort is invalid — no hitCount,
    // no request echo, no resultList. Without detection this falls through to
    // hitCount: 0 and the caller thinks the query had no matches.
    mockFetchWithTimeout.mockResolvedValue(jsonResponse({ version: '6.10' }));
    const service = makeService();
    const err = (await service
      .search({ query: 'cancer', sort: 'FIRST_PIDATE desc' })
      .catch((e: unknown) => e)) as {
      message: string;
      data: { reason: string; sort: string; recovery: { hint: string } };
    };

    expect(err.data.reason).toBe('europepmc_invalid_input');
    expect(err.data.sort).toBe('FIRST_PIDATE desc');
    // Message carries the diagnosis (names the bad field); hint carries the next step.
    expect(err.message).toContain('FIRST_PIDATE desc');
    expect(err.data.recovery.hint).toContain('documented sort');
    // The bug (#75): message and recovery hint were the same string, rendering
    // identical Error:/Recovery: blocks. They must differ now.
    expect(err.data.recovery.hint).not.toBe(err.message);
  });

  it('splits diagnosis from recovery hint when a cursorMark draws the envelope on every attempt (#75)', async () => {
    mockFetchWithTimeout.mockResolvedValue(jsonResponse({ version: '6.10' }));
    const service = makeService();
    const err = (await service
      .search({ query: 'cancer', cursorMark: 'BAD_CURSOR' })
      .catch((e: unknown) => e)) as {
      message: string;
      data: { reason: string; cursorMark: string; recovery: { hint: string } };
    };

    expect(err.data.reason).toBe('europepmc_invalid_input');
    expect(err.data.cursorMark).toBe('BAD_CURSOR');
    expect(err.message).toContain('BAD_CURSOR');
    expect(err.data.recovery.hint).toContain('cursorMark');
    expect(err.data.recovery.hint).not.toBe(err.message);
  });

  it('surfaces EPMC `errMsg` (e.g. empty query) instead of falling through to 0 hits', async () => {
    mockFetchWithTimeout.mockResolvedValue(
      jsonResponse({
        errCode: 400,
        errMsg:
          'No search criteria provided. Please provide a search criteria which is less than 1500 characters.',
      }),
    );
    const service = makeService();
    await expect(service.search({ query: '' })).rejects.toMatchObject({
      data: {
        reason: 'europepmc_invalid_input',
        retryable: false,
        epmcErrCode: 400,
        epmcErrMsg: expect.stringContaining('No search criteria'),
        recovery: { hint: expect.stringContaining('No search criteria') },
      },
    });
  });

  it('treats a legitimate 0-hit response as success (not silent rejection)', async () => {
    mockFetchWithTimeout.mockResolvedValue(
      jsonResponse({
        hitCount: 0,
        request: { queryString: 'foo', cursorMark: '*' },
        resultList: { result: [] },
      }),
    );
    const service = makeService();
    const result = await service.search({ query: 'foo' });
    expect(result.hitCount).toBe(0);
    expect(result.hits).toEqual([]);
  });

  it('passes a sort param through to EPMC in the URL', async () => {
    mockFetchWithTimeout.mockResolvedValue(
      jsonResponse({
        hitCount: 1,
        request: { queryString: 'cancer', cursorMark: '*', sort: 'CITED desc' },
        resultList: { result: [{ id: '1', source: 'MED' }] },
      }),
    );
    const service = makeService();
    await service.search({ query: 'cancer', sort: 'CITED desc' });
    const url = mockFetchWithTimeout.mock.calls[0]?.[0] as string;
    expect(url).toContain('sort=CITED+desc');
  });

  it('throws ServiceUnavailable on 5xx', async () => {
    mockFetchWithTimeout.mockRejectedValue(
      httpErrorRejection(503, JsonRpcErrorCode.ServiceUnavailable, 'down'),
    );
    const service = makeService();
    await expect(service.search({ query: 'foo' })).rejects.toMatchObject(UNREACHABLE_AFTER_ONE_503);
  });

  it('throws ServiceUnavailable with europepmc_unreachable on network failure', async () => {
    mockFetchWithTimeout.mockRejectedValue(new Error('connect ETIMEDOUT'));
    const service = makeService();
    await expect(service.search({ query: 'foo' })).rejects.toMatchObject({
      data: {
        reason: 'europepmc_unreachable',
      },
    });
  });

  it('sends an exactly-empty cursorMark as written (Europe PMC reads it as the first page)', async () => {
    mockFetchWithTimeout.mockResolvedValue(jsonResponse({ hitCount: 0 }));
    const result = await makeService().search({ query: 'malaria', cursorMark: '' });

    const url = new URL(String(mockFetchWithTimeout.mock.calls[0]?.[0]));
    expect(url.searchParams.get('cursorMark')).toBe('');
    expect(result.cursorMark).toBe('');
  });
});

/**
 * Europe PMC matches nothing when a query is exactly one `EXT_ID` clause ANDed
 * with one `SRC` clause and either value is quoted, so a one-entry `sources`
 * list repeats its source (#175). Asserted on the query as it reaches the wire.
 */
describe('EuropePmcService.search — source clause (#175)', () => {
  beforeEach(() => {
    mockFetchWithTimeout.mockReset();
    mockFetchWithTimeout.mockImplementation(() => Promise.resolve(jsonResponse({ hitCount: 0 })));
  });

  const sentQuery = () =>
    new URL(String(mockFetchWithTimeout.mock.calls[0]?.[0])).searchParams.get('query');

  /** A lone EXT_ID clause ANDed with a lone SRC clause — the shape Europe PMC answers with 0. */
  const BARE_EXT_ID_SRC_PAIR = /^\(EXT_ID:[^()]*\) AND \(SRC:"?[A-Z]+"?\)$/;

  it.each(['MED', 'PMC', 'PPR', 'PAT', 'AGR'] as const)(
    'repeats a lone %s source, so the sent query is never a bare EXT_ID + SRC pair',
    async (source) => {
      await makeService().search({ query: 'EXT_ID:32669217', sources: [source] });

      expect(sentQuery()).toBe(`(EXT_ID:32669217) AND (SRC:"${source}" OR SRC:"${source}")`);
      expect(sentQuery()).not.toMatch(BARE_EXT_ID_SRC_PAIR);
    },
  );

  it.each([
    ['an unquoted EXT_ID', 'EXT_ID:32669217', '(EXT_ID:32669217) AND (SRC:"MED" OR SRC:"MED")'],
    ['a quoted EXT_ID', 'EXT_ID:"32669217"', '(EXT_ID:"32669217") AND (SRC:"MED" OR SRC:"MED")'],
    ['free text', ' malaria ', '(malaria) AND (SRC:"MED" OR SRC:"MED")'],
  ])('gives %s the same single-source shape', async (_label, query, expected) => {
    await makeService().search({ query, sources: ['MED'] });
    expect(sentQuery()).toBe(expected);
  });

  it('reports the repeated clause it sent when Europe PMC echoes no query', async () => {
    const result = await makeService().search({ query: 'EXT_ID:PPR1283828', sources: ['PPR'] });

    expect(result.query).toBe('(EXT_ID:PPR1283828) AND (SRC:"PPR" OR SRC:"PPR")');
    expect(result.query).toBe(sentQuery());
  });

  it.each([
    [['MED', 'PMC'], '(EXT_ID:32669217) AND (SRC:"MED" OR SRC:"PMC")'],
    [['MED', 'PMC', 'PPR'], '(EXT_ID:32669217) AND (SRC:"MED" OR SRC:"PMC" OR SRC:"PPR")'],
    [
      ['MED', 'PMC', 'PPR', 'PAT', 'AGR'],
      '(EXT_ID:32669217) AND (SRC:"MED" OR SRC:"PMC" OR SRC:"PPR" OR SRC:"PAT" OR SRC:"AGR")',
    ],
  ] as const)('leaves a multi-source clause byte-identical for %j', async (sources, expected) => {
    await makeService().search({ query: 'EXT_ID:32669217', sources });
    expect(sentQuery()).toBe(expected);
  });

  it('sends the trimmed query with no source clause when sources is omitted or empty', async () => {
    await makeService().search({ query: ' EXT_ID:32669217 ' });
    await makeService().search({ query: 'EXT_ID:32669217', sources: [] });

    const sent = mockFetchWithTimeout.mock.calls.map((call) =>
      new URL(String(call[0])).searchParams.get('query'),
    );
    expect(sent).toEqual(['EXT_ID:32669217', 'EXT_ID:32669217']);
  });
});

/**
 * A search whose composed query string — every parameter it sends, source
 * filter and encoding included — passes 2,000 characters goes to `/searchPOST`
 * as a form body; one at or under 2,000 keeps its GET. Europe PMC refuses a long
 * URL with HTTP 400 or 414 and serves the same parameters posted. A 413 or 414
 * that still arrives is the caller's input, not an outage. (#321)
 */
describe('EuropePmcService.search — GET or POST by composed length (#321)', () => {
  const USER_AGENT = 'pubmed-mcp-server (+https://github.com/cyanheads/pubmed-mcp-server)';
  /** `query=` plus the four fixed parameters of a first-page core search: 6 + 12 + 16 + 12 + 13. */
  const FIXED_CHARS = 59;
  const FIXED_TAIL = '&format=json&resultType=core&pageSize=25&cursorMark=*';

  /** The one request sent: its URL and init. */
  const onlyCall = () => {
    expect(mockFetchWithTimeout).toHaveBeenCalledTimes(1);
    const [url, timeoutMs, , init] = mockFetchWithTimeout.mock.calls[0] as [
      string,
      number,
      unknown,
      RequestInit,
    ];
    return { url, timeoutMs, init };
  };

  /** The init of a POSTed search, its signal aside. */
  const postInit = (body: string) => ({
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'User-Agent': USER_AGENT,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body,
  });

  const settle = (promise: Promise<unknown>) =>
    promise.then(
      () => undefined,
      (e: unknown) => e as McpError,
    );

  beforeEach(() => {
    mockFetchWithTimeout.mockReset();
    mockFetchWithTimeout.mockImplementation(() => Promise.resolve(jsonResponse({ hitCount: 0 })));
  });

  it('sends a short search as the same GET it always has: URL, timeout, and headers', async () => {
    await makeService().search({
      query: 'TITLE_ABS:"music therapy" AND PUB_YEAR:2024',
      sources: ['MED', 'PMC', 'PPR'],
    });

    const { url, timeoutMs, init } = onlyCall();
    expect(url).toBe(
      `${EPMC_REST}/search?query=%28TITLE_ABS%3A%22music+therapy%22+AND+PUB_YEAR%3A2024%29+AND+%28SRC%3A%22MED%22+OR+SRC%3A%22PMC%22+OR+SRC%3A%22PPR%22%29${FIXED_TAIL}`,
    );
    expect(timeoutMs).toBe(20000);
    expect(Object.keys(init).sort()).toEqual(['headers', 'signal']);
    expect(init.headers).toEqual({ Accept: 'application/json', 'User-Agent': USER_AGENT });
  });

  it('keeps a search whose composed query string is exactly 2,000 characters on GET', async () => {
    const query = 'a'.repeat(2000 - FIXED_CHARS);
    await makeService().search({ query });

    const { url, init } = onlyCall();
    const queryString = `query=${query}${FIXED_TAIL}`;
    expect(queryString).toHaveLength(2000);
    expect(url).toBe(`${EPMC_REST}/search?${queryString}`);
    expect(init.method).toBeUndefined();
    expect(init.body).toBeUndefined();
  });

  it('POSTs a search whose composed query string is 2,001 characters, carrying it as the form body', async () => {
    const query = 'a'.repeat(2001 - FIXED_CHARS);
    await makeService().search({ query });

    const { url, init } = onlyCall();
    const body = `query=${query}${FIXED_TAIL}`;
    expect(body).toHaveLength(2001);
    expect(url).toBe(`${EPMC_REST}/searchPOST`);
    expect(init).toEqual({ ...postInit(body), signal: expect.any(AbortSignal) });
  });

  it.each([
    ['the source filter', { query: 'a'.repeat(1900), sources: ['MED'] as const }, 1900],
    ['percent-encoding', { query: 'a b:'.repeat(400) }, 1600],
  ])(
    'POSTs a caller query under 2,000 characters that %s pushes past it',
    async (_label, params, rawLength) => {
      expect(params.query).toHaveLength(rawLength);
      await makeService().search(params);

      expect(sentRoutes()).toEqual([POST_ROUTE]);
      const sentQuery = sentParams()[0]?.get('query');
      expect(sentQuery).toBe(
        'sources' in params ? `(${params.query}) AND (SRC:"MED" OR SRC:"MED")` : params.query,
      );
    },
  );

  it('counts the configured contact email: the same query is a GET without it and a POST with it, the email in the body', async () => {
    // 1,990 composed characters without the email; `&email=ops%40example.org` adds 24.
    const query = 'a'.repeat(1990 - FIXED_CHARS);

    await makeService().search({ query });
    await makeService({ email: 'ops@example.org' }).search({ query });

    expect(sentRoutes()).toEqual([
      `GET ${EPMC_REST}/search?query=${query}${FIXED_TAIL}`,
      POST_ROUTE,
    ]);
    const init = mockFetchWithTimeout.mock.calls[1]?.[3] as RequestInit;
    expect(init.body).toBe(`query=${query}${FIXED_TAIL}&email=ops%40example.org`);
    expect(sentParams()[1]?.get('email')).toBe('ops@example.org');
  });

  it('carries exactly the parameters a GET would, in the same order, and nothing on the URL', async () => {
    await makeService({ email: 'ops@example.org' }).search({
      query: LONG_QUERY,
      sources: ['MED', 'PPR'],
      resultType: 'lite',
      pageSize: 10,
      cursorMark: 'AoIIQGHhvig1NjkyMjI1MQ==',
      sort: 'CITED desc',
    });

    expect(sentRoutes()).toEqual([POST_ROUTE]);
    const params = sentParams()[0] as URLSearchParams;
    expect([...params.entries()]).toEqual([
      ['query', `(${LONG_QUERY}) AND (SRC:"MED" OR SRC:"PPR")`],
      ['format', 'json'],
      ['resultType', 'lite'],
      ['pageSize', '10'],
      ['cursorMark', 'AoIIQGHhvig1NjkyMjI1MQ=='],
      ['sort', 'CITED desc'],
      ['email', 'ops@example.org'],
    ]);
  });

  it('pages a POSTed search by cursor: the first page hands back its cursor, and the next request posts it', async () => {
    const page = (ids: string[], next: string) =>
      jsonResponse({
        hitCount: 4575,
        nextCursorMark: next,
        request: { queryString: `(${LONG_QUERY})`, cursorMark: '*' },
        resultList: { result: ids.map((id) => ({ id, source: 'MED', pmid: id })) },
      });
    const firstIds = Array.from({ length: 25 }, (_, i) => `${42000000 + i}`);
    const secondIds = Array.from({ length: 25 }, (_, i) => `${41000000 + i}`);
    mockFetchWithTimeout
      .mockResolvedValueOnce(page(firstIds, 'AoIIQGHhvig1NjkyMjI1MQ=='))
      .mockResolvedValueOnce(page(secondIds, 'AoIIQFYnlSg1NTk3MjkwMQ=='));

    const service = makeService();
    const first = await service.search({ query: LONG_QUERY });
    const second = await service.search({
      query: LONG_QUERY,
      cursorMark: first.nextCursorMark as string,
    });

    expect(first).toMatchObject({ hitCount: 4575, nextCursorMark: 'AoIIQGHhvig1NjkyMjI1MQ==' });
    expect(second).toMatchObject({
      hitCount: 4575,
      cursorMark: 'AoIIQGHhvig1NjkyMjI1MQ==',
      nextCursorMark: 'AoIIQFYnlSg1NTk3MjkwMQ==',
    });
    expect(second.hits.map((h) => h.id)).toEqual(secondIds);
    expect(sentRoutes()).toEqual([POST_ROUTE, POST_ROUTE]);
    expect(sentParams().map((p) => p.get('cursorMark'))).toEqual(['*', 'AoIIQGHhvig1NjkyMjI1MQ==']);
  });

  it('POSTs a fetchRecords batch whose lookup query passes the threshold', async () => {
    const ids = Array.from({ length: 25 }, (_, i) => `PMC${String(i).padStart(62, '0')}`);
    await makeService().fetchRecords(ids.map((epmcId) => ({ source: 'PMC' as const, epmcId })));

    expect(sentRoutes()).toEqual([POST_ROUTE]);
    expect(sentParams()[0]?.get('query')).toBe(
      ids.map((id) => `(EXT_ID:${id} AND SRC:PMC) OR (PMCID:${id})`).join(' OR '),
    );
    expect(sentParams()[0]?.get('pageSize')).toBe('25');
  });

  /** The recovery a search too long for Europe PMC carries. */
  const TOO_LONG_HINT =
    'Shorten the query: split its OR-joined clauses across several searches and merge the hits by `epmcId`.';

  it.each([
    ['a 414 on a GET', 414, 'TITLE_ABS:"music therapy"', 'GET'],
    ['a 413 on a POST', 413, LONG_QUERY, 'POST'],
  ])(
    'ends %s as non-retryable europepmc_invalid_input naming the split, with no retry',
    async (_label, status, query, method) => {
      mockFetchWithTimeout.mockReset();
      mockFetchWithTimeout.mockRejectedValue(
        httpErrorRejection(status, JsonRpcErrorCode.InvalidRequest, '<html>Too Large</html>'),
      );

      const err = await settle(makeService({ maxRetries: 3 }).search({ query }));

      expect(err).toBeInstanceOf(McpError);
      expect(err?.code).toBe(JsonRpcErrorCode.ValidationError);
      expect(err?.message).toBe(
        `Europe PMC refused the search as too long to accept (HTTP ${status}).`,
      );
      expect(err?.data).toMatchObject({
        reason: 'europepmc_invalid_input',
        retryable: false,
        status,
        recovery: { hint: TOO_LONG_HINT },
      });
      expect(defaultIsTransient(err)).toBe(false);
      expect(mockFetchWithTimeout).toHaveBeenCalledTimes(1);
      expect(sentRoutes()[0]?.split(' ')[0]).toBe(method);
    },
  );

  it('keeps a bare 400 on a POSTed search at InvalidParams, unretried and with no reason', async () => {
    mockFetchWithTimeout.mockReset();
    mockFetchWithTimeout.mockRejectedValue(
      httpErrorRejection(400, JsonRpcErrorCode.InvalidParams, 'HTTP Status 400 – Bad Request'),
    );

    const err = await settle(makeService({ maxRetries: 3 }).search({ query: LONG_QUERY }));

    expect(err?.code).toBe(JsonRpcErrorCode.InvalidParams);
    expect(err?.data?.reason).toBeUndefined();
    expect(sentRoutes()).toEqual([POST_ROUTE]);
  });
});

/**
 * Upstream failures (#152) and the empty `{ version }` envelope (#159) both run
 * inside the service's retry loop. These drive the real client, queue, and retry
 * loop with a stubbed `fetchWithTimeout` and zero-delay backoff, and count the
 * upstream requests — a classification that skipped or burned the retry budget
 * would still surface the same code.
 */
describe('EuropePmcService.search — upstream failures and empty envelopes (#152, #159)', () => {
  const MAX_RETRIES = 3;
  const EXHAUSTED = MAX_RETRIES + 1;

  const envelope = () => jsonResponse({ version: '6.9' });
  const results = () =>
    jsonResponse({
      hitCount: 1,
      request: { queryString: 'CRISPR', cursorMark: '*' },
      resultList: { result: [{ id: '1', source: 'MED' }] },
    });

  let setTimeoutSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    mockFetchWithTimeout.mockReset();
    // Fire backoff sleeps at once so an exhausted retry chain doesn't actually wait.
    // The total-deadline clock never fires, so no call expires the moment it starts.
    setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
      fn: () => void,
      ms?: number,
    ) => {
      if (typeof ms !== 'number' || ms < DEADLINE_MS) fn();
      return 0 as unknown as ReturnType<typeof setTimeout>;
    }) as unknown as typeof setTimeout);
  });

  afterEach(() => {
    setTimeoutSpy.mockRestore();
  });

  const service = () => makeService({ maxRetries: MAX_RETRIES });
  type Svc = ReturnType<typeof service>;

  describe('HTTP failures on /search (#152)', () => {
    it('retries a 404 and ends as europepmc_unreachable, never a bare NotFound', async () => {
      mockFetchWithTimeout.mockRejectedValue(
        httpErrorRejection(404, JsonRpcErrorCode.NotFound, 'nope'),
      );
      await expect(service().search({ query: 'cancer', pageSize: 1 })).rejects.toMatchObject({
        code: JsonRpcErrorCode.ServiceUnavailable,
        message: expect.stringMatching(
          new RegExp(`Status: 404.*\\(failed after ${EXHAUSTED} attempts\\)$`),
        ),
        data: { reason: 'europepmc_unreachable' },
      });
      expect(mockFetchWithTimeout).toHaveBeenCalledTimes(EXHAUSTED);
    });

    it('returns results when a 404 clears on the next attempt', async () => {
      mockFetchWithTimeout
        .mockRejectedValueOnce(httpErrorRejection(404, JsonRpcErrorCode.NotFound))
        .mockResolvedValueOnce(results());
      const result = await service().search({ query: 'CRISPR' });
      expect(result.hitCount).toBe(1);
      expect(mockFetchWithTimeout).toHaveBeenCalledTimes(2);
    });

    it.each([500, 503])('retries a %i and ends as europepmc_unreachable', async (status) => {
      mockFetchWithTimeout.mockRejectedValue(
        httpErrorRejection(status, JsonRpcErrorCode.ServiceUnavailable, 'down'),
      );
      await expect(service().search({ query: 'cancer' })).rejects.toMatchObject({
        code: JsonRpcErrorCode.ServiceUnavailable,
        message: expect.stringMatching(
          new RegExp(`Status: ${status}.*\\(failed after ${EXHAUSTED} attempts\\)$`),
        ),
        data: { reason: 'europepmc_unreachable' },
      });
      expect(mockFetchWithTimeout).toHaveBeenCalledTimes(EXHAUSTED);
    });

    it('carries a 503 Retry-After through to the terminal error', async () => {
      mockFetchWithTimeout.mockRejectedValue(
        httpErrorRejection(503, JsonRpcErrorCode.ServiceUnavailable, 'down', 9),
      );
      await expect(service().search({ query: 'cancer' })).rejects.toMatchObject({
        code: JsonRpcErrorCode.ServiceUnavailable,
        data: { reason: 'europepmc_unreachable', retryAfter: 9 },
      });
    });

    /**
     * Each code a spent retry loop can end on carries the reason declared for it:
     * `europepmc_unreachable` for ServiceUnavailable only, `europepmc_timed_out` for
     * a Timeout, `europepmc_rate_limited` for a RateLimited. The last attempt's
     * message, the attempt count, and the call's `label` are kept, and no hint is
     * stamped here: the declaring tool fills it in. (#315)
     */
    const expectSpent = (err: McpError, code: JsonRpcErrorCode, reason: string, label: string) => {
      expect(err.code).toBe(code);
      expect(err.data?.reason).toBe(reason);
      expect(err.data?.recovery).toBeUndefined();
      expect(err.data?.label).toBe(label);
      expect(err.data?.attempts).toBe(EXHAUSTED);
      expect(err.message).toMatch(new RegExp(`\\(failed after ${EXHAUSTED} attempts\\)$`));
    };

    it('retries a 504 and ends as europepmc_timed_out, never the unreachable reason (#315)', async () => {
      mockFetchWithTimeout.mockRejectedValue(
        httpErrorRejection(504, JsonRpcErrorCode.Timeout, 'gateway timeout'),
      );
      const err = (await service()
        .search({ query: 'cancer' })
        .catch((e: unknown) => e)) as McpError;
      expect(err.message).toBe(
        'Europe PMC search request failed: Fetch failed for <upstream>. Status: 504 (failed after 4 attempts)',
      );
      expectSpent(err, JsonRpcErrorCode.Timeout, 'europepmc_timed_out', 'search');
      expect(mockFetchWithTimeout).toHaveBeenCalledTimes(EXHAUSTED);
    });

    it('ends an exhausted 429 as europepmc_rate_limited, keeping its retryAfter', async () => {
      mockFetchWithTimeout.mockRejectedValue(
        httpErrorRejection(429, JsonRpcErrorCode.RateLimited, '', 7),
      );
      const err = (await service()
        .search({ query: 'cancer' })
        .catch((e: unknown) => e)) as McpError;
      expect(err.data?.retryAfter).toBe(7);
      expectSpent(err, JsonRpcErrorCode.RateLimited, 'europepmc_rate_limited', 'search');
      expect(mockFetchWithTimeout).toHaveBeenCalledTimes(EXHAUSTED);
    });

    it.each([
      ['citations', 'citations(31295471)', (s: Svc) => s.citations('31295471', 25, 1)],
      ['references', 'references(31295471)', (s: Svc) => s.references('31295471', 25, 1)],
      ['fullTextXml', 'fullTextXml(PMC8371605)', (s: Svc) => s.fullTextXml('PMC8371605', 'PMC')],
      ['bookXml', 'bookXml(28613623)', (s: Svc) => s.bookXml('28613623', 'MED')],
    ] as const)(
      'ends an exhausted request timeout on %s as europepmc_timed_out (#315)',
      async (_endpoint, label, call) => {
        mockFetchWithTimeout.mockRejectedValue(
          new McpError(JsonRpcErrorCode.Timeout, 'Request timed out after 20000ms.', {
            errorSource: 'FetchTimeout',
          }),
        );
        const err = (await call(service()).catch((e: unknown) => e)) as McpError;
        expect(err.message).toBe('Request timed out after 20000ms. (failed after 4 attempts)');
        expectSpent(err, JsonRpcErrorCode.Timeout, 'europepmc_timed_out', label);
        expect(mockFetchWithTimeout).toHaveBeenCalledTimes(EXHAUSTED);
      },
    );

    it('ends an exhausted fullTextXML 504 as europepmc_timed_out (#315)', async () => {
      mockFetchWithTimeout.mockRejectedValue(
        httpErrorRejection(504, JsonRpcErrorCode.Timeout, 'gateway timeout'),
      );
      const err = (await service()
        .fullTextXml('PMC8371605', 'PMC')
        .catch((e: unknown) => e)) as McpError;
      expectSpent(err, JsonRpcErrorCode.Timeout, 'europepmc_timed_out', 'fullTextXml(PMC8371605)');
      expect(mockFetchWithTimeout).toHaveBeenCalledTimes(EXHAUSTED);
    });

    it('keeps another 4xx at its own code, unretried and without the unreachable reason', async () => {
      mockFetchWithTimeout.mockRejectedValue(
        httpErrorRejection(400, JsonRpcErrorCode.InvalidParams, 'bad'),
      );
      const err = await service()
        .search({ query: 'cancer' })
        .then(
          () => undefined,
          (e: unknown) => e as McpError,
        );
      expect(err?.code).toBe(JsonRpcErrorCode.InvalidParams);
      expect(err?.data?.reason).toBeUndefined();
      expect(mockFetchWithTimeout).toHaveBeenCalledTimes(1);
    });

    it('still converts a fullTextXML 404 to `not-available` without retrying (#90)', async () => {
      mockFetchWithTimeout.mockRejectedValue(
        httpErrorRejection(404, JsonRpcErrorCode.NotFound, 'nope'),
      );
      const result = await service().fullTextXml('PPR404', 'PPR');
      expect(result.kind).toBe('not-available');
      expect(mockFetchWithTimeout).toHaveBeenCalledTimes(1);
    });
  });

  describe('empty { version } envelope (#159)', () => {
    it('retries an envelope on attempt 1 and returns the results of attempt 2', async () => {
      mockFetchWithTimeout.mockResolvedValueOnce(envelope()).mockResolvedValueOnce(results());
      const result = await service().search({ query: 'CRISPR', sort: 'CITED desc' });
      expect(result.hits).toHaveLength(1);
      expect(mockFetchWithTimeout).toHaveBeenCalledTimes(2);
    });

    it('recovers from an envelope on every attempt but the last', async () => {
      mockFetchWithTimeout
        .mockResolvedValueOnce(envelope())
        .mockResolvedValueOnce(envelope())
        .mockResolvedValueOnce(envelope())
        .mockResolvedValueOnce(results());
      const result = await service().search({ query: 'CRISPR' });
      expect(result.hitCount).toBe(1);
      expect(mockFetchWithTimeout).toHaveBeenCalledTimes(EXHAUSTED);
    });

    it.each([
      ['no sort', undefined],
      ['CITED desc', 'CITED desc'],
      ['a documented field in any case and spacing', '  cited   DESC '],
      ['AUTH_FIRST asc', 'AUTH_FIRST asc'],
      ['comma-separated documented keys', 'PUB_YEAR desc, CITED desc'],
      ['comma-separated documented keys without a space', 'pub_year desc,cited DESC'],
    ])(
      'ends a persistent envelope with %s as retryable europepmc_unreachable',
      async (_label, sort) => {
        mockFetchWithTimeout.mockImplementation(() => Promise.resolve(envelope()));
        const err = (await service()
          .search({ query: 'CRISPR base editing', ...(sort && { sort }) })
          .then(
            () => undefined,
            (e: unknown) => e,
          )) as McpError;

        expect(err).toBeInstanceOf(McpError);
        expect(err.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
        expect(err.data?.reason).toBe('europepmc_unreachable');
        expect(err.data?.recovery).toBeUndefined();
        expect(err.message).toMatch(new RegExp(`\\(failed after ${EXHAUSTED} attempts\\)$`));
        // Upstream noise — never blame the caller's input.
        expect(err.message).not.toMatch(/sort|CITED|AUTH_FIRST|CRISPR|query/i);
        expect(err.data?.sort).toBeUndefined();
        expect(defaultIsTransient(err)).toBe(true);
        expect(mockFetchWithTimeout).toHaveBeenCalledTimes(EXHAUSTED);
      },
    );

    it.each([
      ['an undocumented field', 'BOGUSFIELD desc'],
      ['an honored undocumented field', 'ID asc'],
      ['a key list with one undocumented field', 'CITED desc, BOGUSFIELD asc'],
    ])('fails fast on an envelope for %s, naming the sort', async (_label, sort) => {
      mockFetchWithTimeout.mockImplementation(() => Promise.resolve(envelope()));
      const err = (await service()
        .search({ query: 'CRISPR', sort })
        .then(
          () => undefined,
          (e: unknown) => e,
        )) as McpError;

      expect(err).toBeInstanceOf(McpError);
      expect(err.code).toBe(JsonRpcErrorCode.ValidationError);
      expect(err.data?.reason).toBe('europepmc_invalid_input');
      expect(err.data?.retryable).toBe(false);
      expect(err.data?.sort).toBe(sort);
      expect(err.message).toContain(`"${sort}"`);
      const hint = (err.data?.recovery as { hint?: string } | undefined)?.hint;
      expect(hint).toContain('documented sort');
      expect(hint).not.toBe(err.message);
      expect(defaultIsTransient(err)).toBe(false);
      expect(mockFetchWithTimeout).toHaveBeenCalledTimes(1);
    });

    it('sends an undocumented sort upstream and returns its results', async () => {
      mockFetchWithTimeout.mockResolvedValue(results());
      const result = await service().search({ query: 'CRISPR', sort: 'ID asc' });
      expect(result.hits).toHaveLength(1);
      expect(String(mockFetchWithTimeout.mock.calls[0]?.[0])).toContain('sort=ID+asc');
      expect(mockFetchWithTimeout).toHaveBeenCalledTimes(1);
    });

    it('blames a pagination cursor once the envelope reaches the last attempt', async () => {
      mockFetchWithTimeout.mockImplementation(() => Promise.resolve(envelope()));
      await expect(
        service().search({ query: 'CRISPR', cursorMark: 'AoIIQDeiFSg1' }),
      ).rejects.toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        message: expect.stringContaining('"AoIIQDeiFSg1"'),
        data: {
          reason: 'europepmc_invalid_input',
          retryable: false,
          cursorMark: 'AoIIQDeiFSg1',
          recovery: { hint: expect.stringContaining('cursorMark') },
        },
      });
      expect(mockFetchWithTimeout).toHaveBeenCalledTimes(EXHAUSTED);
    });

    it('returns a cursor page whose envelope clears on retry', async () => {
      mockFetchWithTimeout.mockResolvedValueOnce(envelope()).mockResolvedValueOnce(results());
      const result = await service().search({ query: 'CRISPR', cursorMark: 'AoIIQDeiFSg1' });
      expect(result.hitCount).toBe(1);
      expect(mockFetchWithTimeout).toHaveBeenCalledTimes(2);
    });

    it('treats an HTTP-200 zero-hit answer as an empty result, not an envelope', async () => {
      mockFetchWithTimeout.mockResolvedValue(
        jsonResponse({ version: '6.9', hitCount: 0, request: { queryString: 'zzqx' } }),
      );
      const result = await service().search({ query: 'zzqx' });
      expect(result).toMatchObject({ hitCount: 0, hits: [] });
      expect(mockFetchWithTimeout).toHaveBeenCalledTimes(1);
    });

    it('fails an errMsg envelope fast as europepmc_invalid_input', async () => {
      mockFetchWithTimeout.mockResolvedValue(jsonResponse({ errCode: 400, errMsg: 'bad query' }));
      await expect(service().search({ query: 'x' })).rejects.toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        data: { reason: 'europepmc_invalid_input' },
      });
      expect(mockFetchWithTimeout).toHaveBeenCalledTimes(1);
    });

    it('fails an unparseable body fast as europepmc_invalid_response', async () => {
      mockFetchWithTimeout.mockResolvedValue(new Response('<html/>', { status: 200 }));
      await expect(service().search({ query: 'x' })).rejects.toMatchObject({
        code: JsonRpcErrorCode.SerializationError,
        data: { reason: 'europepmc_invalid_response' },
      });
      expect(mockFetchWithTimeout).toHaveBeenCalledTimes(1);
    });

    it('fetchRecords shares the envelope retry through search()', async () => {
      mockFetchWithTimeout.mockResolvedValueOnce(envelope()).mockResolvedValueOnce(results());
      const hits = await service().fetchRecords([{ source: 'MED', epmcId: '1' }]);
      expect(hits).toHaveLength(1);
      expect(mockFetchWithTimeout).toHaveBeenCalledTimes(2);
    });
  });

  /**
   * Europe PMC answers a cursor it cannot decode with the same HTTP 503 it uses
   * for an outage. The first 503 on a caller-supplied cursor triggers one
   * first-page probe of the same query and a retry of the cursor; a later 503
   * convicts the cursor only when that probe was served (#180).
   */
  describe('HTTP 503 on a caller-supplied cursor (#180)', () => {
    /** Europe PMC's actual answer to an unreadable cursor. */
    const cursor503 = () =>
      httpErrorRejection(
        503,
        JsonRpcErrorCode.ServiceUnavailable,
        '{"errMsg":"Search service is temporarily unavailable. Please retry later."}',
      );

    /** The parameters of every request sent, in order. */
    const sent = sentParams;
    const sentCursors = () => sent().map((params) => params.get('cursorMark'));

    /**
     * Answers by cursor: a first-page (`*`) request draws from `firstPage`, any
     * other from `cursorPage`; each list's last entry repeats.
     */
    function routeByCursor(
      cursorPage: Array<() => Promise<Response>>,
      firstPage: Array<() => Promise<Response>>,
    ) {
      let cursorCalls = 0;
      let firstPageCalls = 0;
      mockFetchWithTimeout.mockImplementation(
        (url: string, _timeoutMs: number, _ctx: unknown, init?: RequestInit) => {
          const isFirstPage = paramsOf(url, init).get('cursorMark') === '*';
          const replies = isFirstPage ? firstPage : cursorPage;
          const index = isFirstPage ? firstPageCalls++ : cursorCalls++;
          return (replies[Math.min(index, replies.length - 1)] as () => Promise<Response>)();
        },
      );
    }

    const reject503 = () => Promise.reject(cursor503());
    const resolveResults = () => Promise.resolve(results());
    const resolveEnvelope = () => Promise.resolve(envelope());

    const settle = (promise: Promise<unknown>) =>
      promise.then(
        () => undefined,
        (e: unknown) => e as McpError,
      );

    it('fails as a non-retryable europepmc_invalid_input when the cursor draws a second 503 after the probe serves the first page', async () => {
      routeByCursor([reject503], [resolveResults]);

      const err = await settle(
        service().search({
          query: 'malaria',
          sources: ['MED'],
          cursorMark: 'abc',
          pageSize: 10,
          sort: 'CITED desc',
        }),
      );

      expect(err).toBeInstanceOf(McpError);
      expect(err?.code).toBe(JsonRpcErrorCode.ValidationError);
      expect(err?.message).toContain('cursorMark "abc"');
      expect(err?.data).toMatchObject({
        reason: 'europepmc_invalid_input',
        cursorMark: 'abc',
        retryable: false,
      });
      const hint = (err?.data?.recovery as { hint?: string } | undefined)?.hint ?? '';
      expect(hint).toContain('`nextCursorMark`');
      expect(hint).toContain('`*`');
      expect(hint).not.toBe(err?.message);
      expect(defaultIsTransient(err)).toBe(false);

      // The cursor request, one probe, then one retry of the cursor that
      // confirms it — the rest of the retry budget goes unspent.
      expect(mockFetchWithTimeout).toHaveBeenCalledTimes(3);
      const [original, probe, retry] = sent();
      expect(original?.get('cursorMark')).toBe('abc');
      expect(probe?.get('cursorMark')).toBe('*');
      expect(probe?.get('pageSize')).toBe('1');
      // The same query: source clause and sort included.
      expect(probe?.get('query')).toBe(original?.get('query'));
      expect(probe?.get('sort')).toBe('CITED desc');
      expect(retry?.toString()).toBe(original?.toString());
    });

    it('diagnoses the cursor the same way on a search long enough to POST, probing by POST too (#321)', async () => {
      routeByCursor([reject503], [resolveResults]);

      const err = await settle(
        service().search({
          query: LONG_QUERY,
          sources: ['MED'],
          cursorMark: 'abc',
          pageSize: 10,
          sort: 'CITED desc',
        }),
      );

      expect(err?.code).toBe(JsonRpcErrorCode.ValidationError);
      expect(err?.data).toMatchObject({
        reason: 'europepmc_invalid_input',
        cursorMark: 'abc',
        retryable: false,
        status: 503,
      });
      // The cursor request, the first-page probe, and the confirming retry, all posted.
      expect(sentRoutes()).toEqual([POST_ROUTE, POST_ROUTE, POST_ROUTE]);
      const [original, probe, retry] = sent();
      expect(original?.get('query')).toBe(`(${LONG_QUERY}) AND (SRC:"MED" OR SRC:"MED")`);
      expect(probe?.get('cursorMark')).toBe('*');
      expect(probe?.get('pageSize')).toBe('1');
      expect(probe?.get('query')).toBe(original?.get('query'));
      expect(probe?.get('sort')).toBe('CITED desc');
      expect(retry?.toString()).toBe(original?.toString());
    });

    it('returns the cursor page when one 503 clears on the retry after the probe serves the first page', async () => {
      routeByCursor([reject503, resolveResults], [resolveResults]);

      const result = await service().search({ query: 'malaria', cursorMark: 'abc' });

      expect(result.hitCount).toBe(1);
      expect(result.cursorMark).toBe('abc');
      expect(sentCursors()).toEqual(['abc', '*', 'abc']);
    });

    it('convicts on the next 503 after a served probe, even with another failure between', async () => {
      routeByCursor([reject503, resolveEnvelope, reject503], [resolveResults]);

      const err = await settle(service().search({ query: 'malaria', cursorMark: 'abc' }));

      expect(err?.code).toBe(JsonRpcErrorCode.ValidationError);
      expect(err?.data?.reason).toBe('europepmc_invalid_input');
      expect(sentCursors()).toEqual(['abc', '*', 'abc', 'abc']);
    });

    it('skips the probe when the first 503 lands on the last attempt', async () => {
      routeByCursor(
        [resolveEnvelope, resolveEnvelope, resolveEnvelope, reject503],
        [resolveResults],
      );

      const err = await settle(service().search({ query: 'malaria', cursorMark: 'abc' }));

      expect(err?.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
      expect(err?.data?.reason).toBe('europepmc_unreachable');
      expect(sentCursors()).toEqual(Array(EXHAUSTED).fill('abc'));
    });

    it('skips the probe with no retries configured, ending as europepmc_unreachable', async () => {
      routeByCursor([reject503], [resolveResults]);

      const err = await settle(
        makeService({ maxRetries: 0 }).search({ query: 'malaria', cursorMark: 'abc' }),
      );

      expect(err?.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
      expect(err?.data?.reason).toBe('europepmc_unreachable');
      expect(err?.data?.attempts).toBe(1);
      expect(sentCursors()).toEqual(['abc']);
    });

    it('keeps the retry path, probing once, when the first page fails too', async () => {
      routeByCursor([reject503], [reject503]);

      const err = await settle(service().search({ query: 'malaria', cursorMark: 'abc' }));

      expect(err?.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
      expect(err?.data?.reason).toBe('europepmc_unreachable');
      expect(err?.data?.attempts).toBe(EXHAUSTED);
      expect(err?.message).toMatch(
        new RegExp(`Status: 503.*\\(failed after ${EXHAUSTED} attempts\\)$`),
      );
      // Every attempt of the cursor request plus one probe, right after the first failure.
      expect(sentCursors()).toEqual(['abc', '*', 'abc', 'abc', 'abc']);
    });

    it('blames the cursor for an envelope on the last attempt after earlier 503s, naming the last attempt only', async () => {
      routeByCursor([reject503, reject503, reject503, resolveEnvelope], [reject503]);

      const err = await settle(service().search({ query: 'malaria', cursorMark: 'abc' }));

      expect(err?.code).toBe(JsonRpcErrorCode.ValidationError);
      expect(err?.data).toMatchObject({
        reason: 'europepmc_invalid_input',
        cursorMark: 'abc',
        retryable: false,
      });
      expect(err?.message).toBe(
        'Europe PMC answered the last attempt for cursorMark "abc" with an empty response — the cursor is most likely invalid or expired.',
      );
      expect(sentCursors()).toEqual(['abc', '*', 'abc', 'abc', 'abc']);
    });

    it('returns the cursor page when a retry clears the 503 after a failed probe', async () => {
      routeByCursor([reject503, resolveResults], [reject503]);

      const result = await service().search({ query: 'malaria', cursorMark: 'abc' });

      expect(result.hitCount).toBe(1);
      expect(sentCursors()).toEqual(['abc', '*', 'abc']);
    });

    it('probes on the first 503 even when it lands on a later attempt', async () => {
      routeByCursor([resolveEnvelope, reject503], [resolveResults]);

      const err = await settle(service().search({ query: 'malaria', cursorMark: 'abc' }));

      expect(err?.code).toBe(JsonRpcErrorCode.ValidationError);
      expect(err?.data?.reason).toBe('europepmc_invalid_input');
      expect(sentCursors()).toEqual(['abc', 'abc', '*', 'abc']);
    });

    it('treats a probe answered with an empty envelope as a failed probe', async () => {
      routeByCursor([reject503], [resolveEnvelope]);

      const err = await settle(service().search({ query: 'malaria', cursorMark: 'abc' }));

      expect(err?.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
      expect(err?.data?.reason).toBe('europepmc_unreachable');
      expect(sentCursors()).toEqual(['abc', '*', 'abc', 'abc', 'abc']);
    });

    it.each([
      ['an explicit `*`', '*', '*'],
      ['an omitted cursor', undefined, '*'],
      ['an exactly-empty cursor', '', ''],
    ])(
      'never probes a first-page request: a 503 on %s keeps today’s europepmc_unreachable',
      async (_label, cursorMark, wire) => {
        mockFetchWithTimeout.mockImplementation(reject503);

        const err = await settle(
          service().search({ query: 'malaria', ...(cursorMark !== undefined && { cursorMark }) }),
        );

        expect(err?.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
        expect(err?.data?.reason).toBe('europepmc_unreachable');
        expect(err?.message).toMatch(
          new RegExp(`Status: 503.*\\(failed after ${EXHAUSTED} attempts\\)$`),
        );
        expect(sentCursors()).toEqual(Array(EXHAUSTED).fill(wire));
        expect(sent().every((params) => params.get('pageSize') === '25')).toBe(true);
      },
    );

    it('probes on a 503 only: a caller cursor drawing a 502 keeps today’s path', async () => {
      mockFetchWithTimeout.mockRejectedValue(
        httpErrorRejection(502, JsonRpcErrorCode.ServiceUnavailable, 'Bad Gateway'),
      );

      const err = await settle(service().search({ query: 'malaria', cursorMark: 'abc' }));

      expect(err?.data?.reason).toBe('europepmc_unreachable');
      expect(sentCursors()).toEqual(Array(EXHAUSTED).fill('abc'));
    });

    it('propagates a caller abort during the probe as cancellation, with no further request', async () => {
      const controller = new AbortController();
      const reason = new Error('caller went away');
      mockFetchWithTimeout.mockImplementation(
        (url: string, _timeoutMs: number, _ctx: unknown, init?: RequestInit) => {
          if (paramsOf(url, init).get('cursorMark') !== '*') return reject503();
          // The probe is in flight: the caller cancels, and the fetch honors its signal.
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), {
              once: true,
            });
            controller.abort(reason);
          });
        },
      );

      await expect(
        service().search({ query: 'malaria', cursorMark: 'abc', signal: controller.signal }),
      ).rejects.toBe(reason);
      expect(sentCursors()).toEqual(['abc', '*']);
    });
  });

  /**
   * Europe PMC answers a sort it cannot use with the same HTTP 503 it uses for an
   * outage, on every request. A sort whose shape it always refuses fails before
   * the request; `relevance` is its default order and is sent as no sort; any
   * other refused sort is caught by probing the same query without the sort on
   * the first 503 (#239).
   */
  describe('sorts Europe PMC refuses with HTTP 503 (#239)', () => {
    const refused503 = () =>
      httpErrorRejection(
        503,
        JsonRpcErrorCode.ServiceUnavailable,
        '{"errCode":503,"errMsg":"Search service is temporarily unavailable. Please retry later."}',
      );

    /** The parameters of every request sent, in order. */
    const sent = sentParams;

    type Reply = () => Promise<Response>;
    const reject503: Reply = () => Promise.reject(refused503());
    const resolveResults: Reply = () => Promise.resolve(results());

    /**
     * Answers by request kind: a request carrying `sort` draws from `sorted`,
     * one without it from `unsorted`; each list's last entry repeats.
     */
    function routeBySort(sorted: Reply[], unsorted: Reply[]) {
      let sortedCalls = 0;
      let unsortedCalls = 0;
      mockFetchWithTimeout.mockImplementation(
        (url: string, _timeoutMs: number, _ctx: unknown, init?: RequestInit) => {
          const hasSort = paramsOf(url, init).has('sort');
          const replies = hasSort ? sorted : unsorted;
          const index = hasSort ? sortedCalls++ : unsortedCalls++;
          return (replies[Math.min(index, replies.length - 1)] as Reply)();
        },
      );
    }

    const settle = (promise: Promise<unknown>) =>
      promise.then(
        () => undefined,
        (e: unknown) => e as McpError,
      );

    const hintOf = (err: McpError | undefined) =>
      (err?.data?.recovery as { hint?: string } | undefined)?.hint ?? '';

    /** The recovery hint every refused sort carries. */
    const SORT_HINT =
      'Use a documented sort (`P_PDATE_D desc`, `CITED desc`, `AUTH_FIRST asc`, `PUB_YEAR desc`, or `FIRST_IDATE_D desc`), or omit `sort` for relevance ranking.';

    it('fails a sort Europe PMC refuses as non-retryable europepmc_invalid_input once the unsorted probe is served', async () => {
      routeBySort([reject503], [resolveResults]);

      const err = await settle(
        service().search({
          query: 'sepsis',
          sources: ['MED'],
          pageSize: 10,
          sort: 'FOOBAR desc',
        }),
      );

      expect(err).toBeInstanceOf(McpError);
      expect(err?.code).toBe(JsonRpcErrorCode.ValidationError);
      expect(err?.data).toMatchObject({
        reason: 'europepmc_invalid_input',
        retryable: false,
        sort: 'FOOBAR desc',
        status: 503,
      });
      expect(err?.message).toBe(
        'Europe PMC answered sort "FOOBAR desc" with HTTP 503 twice but served the same query without it — Europe PMC most likely cannot sort by it.',
      );
      expect(hintOf(err)).toBe(SORT_HINT);
      expect(defaultIsTransient(err)).toBe(false);

      // The sorted request, one unsorted first-page probe, and one retry of the
      // sorted request that draws the 503 again — nothing else.
      expect(mockFetchWithTimeout).toHaveBeenCalledTimes(3);
      const [original, probe, retry] = sent();
      expect(original?.get('sort')).toBe('FOOBAR desc');
      expect(probe?.has('sort')).toBe(false);
      expect(probe?.get('cursorMark')).toBe('*');
      expect(probe?.get('pageSize')).toBe('1');
      expect(probe?.get('query')).toBe(original?.get('query'));
      expect(retry?.toString()).toBe(original?.toString());
    });

    it('diagnoses the sort the same way on a search long enough to POST, probing by POST too (#321)', async () => {
      routeBySort([reject503], [resolveResults]);

      const err = await settle(
        service().search({ query: LONG_QUERY, sources: ['MED'], sort: 'FOOBAR desc' }),
      );

      expect(err?.code).toBe(JsonRpcErrorCode.ValidationError);
      expect(err?.data).toMatchObject({
        reason: 'europepmc_invalid_input',
        retryable: false,
        sort: 'FOOBAR desc',
        status: 503,
      });
      expect(hintOf(err)).toBe(SORT_HINT);
      // The sorted request, the unsorted first-page probe, and the confirming retry, all posted.
      expect(sentRoutes()).toEqual([POST_ROUTE, POST_ROUTE, POST_ROUTE]);
      const [original, probe, retry] = sent();
      expect(original?.get('sort')).toBe('FOOBAR desc');
      expect(probe?.has('sort')).toBe(false);
      expect(probe?.get('cursorMark')).toBe('*');
      expect(probe?.get('pageSize')).toBe('1');
      expect(probe?.get('query')).toBe(`(${LONG_QUERY}) AND (SRC:"MED" OR SRC:"MED")`);
      expect(retry?.toString()).toBe(original?.toString());
    });

    it.each([
      ['a key with no direction', 'CITED'],
      ['a lower-case key with no direction', 'cited'],
      ['another documented field with no direction', 'PUB_YEAR'],
      ['a word that is not asc/desc', 'CITED ascending'],
      ['a direction that is not asc/desc', 'CITED down'],
      ['a trailing comma', 'CITED desc,'],
      ['a leading comma', ',CITED desc'],
      ['two keys with no comma between them', 'CITED desc PUB_YEAR asc'],
      ['keys joined by a semicolon', 'CITED desc; PUB_YEAR asc'],
      ['a bare word', 'DATE'],
    ])('fails %s before any request, naming the sort', async (_label, sort) => {
      mockFetchWithTimeout.mockImplementation(resolveResults);

      const err = await settle(service().search({ query: 'sepsis', sort }));

      expect(err).toBeInstanceOf(McpError);
      expect(err?.code).toBe(JsonRpcErrorCode.ValidationError);
      expect(err?.data).toMatchObject({
        reason: 'europepmc_invalid_input',
        retryable: false,
        sort,
      });
      expect(err?.message).toBe(
        `Europe PMC cannot use the sort "${sort}" — each comma-separated key needs one field and an \`asc\` or \`desc\` direction.`,
      );
      expect(hintOf(err)).toBe(SORT_HINT);
      expect(mockFetchWithTimeout).not.toHaveBeenCalled();
    });

    it.each([
      'relevance',
      'RELEVANCE',
      'relevance desc',
      'RELEVANCE desc',
      'Relevance DESC',
      '  relevance\tdesc ',
    ])('sends %j as no sort, since relevance is the default order', async (sort) => {
      mockFetchWithTimeout.mockImplementation(resolveResults);

      const result = await service().search({ query: 'sepsis', sort });

      expect(result.hits).toHaveLength(1);
      expect(mockFetchWithTimeout).toHaveBeenCalledTimes(1);
      expect(sent()[0]?.has('sort')).toBe(false);
    });

    it.each([' ', '\t', '   '])(
      'sends the whitespace-only sort %j as no sort, as Europe PMC serves it',
      async (sort) => {
        mockFetchWithTimeout.mockImplementation(resolveResults);

        const result = await service().search({ query: 'sepsis', sort });

        expect(result.hits).toHaveLength(1);
        expect(mockFetchWithTimeout).toHaveBeenCalledTimes(1);
        expect(sent()[0]?.has('sort')).toBe(false);
      },
    );

    it('sends `relevance asc` unchanged — only the default direction is rewritten', async () => {
      mockFetchWithTimeout.mockImplementation(resolveResults);

      await service().search({ query: 'sepsis', sort: 'relevance asc' });

      expect(sent()[0]?.get('sort')).toBe('relevance asc');
    });

    it.each([
      'CITED desc',
      'cited DESC',
      'CITED  desc',
      'CITED\tdesc',
      '  CITED desc  ',
      'p_pdate_d desc',
      'auth_first asc',
      'PUB_YEAR desc, CITED desc',
      'CITED desc,PUB_YEAR asc',
      'ID asc',
      'SCORE desc',
      'FIRST_IDATE_D desc',
      'FOOBAR desc',
    ])('sends the well-shaped sort %j unchanged in one request', async (sort) => {
      mockFetchWithTimeout.mockImplementation(resolveResults);

      const result = await service().search({ query: 'sepsis', sort });

      expect(result.hits).toHaveLength(1);
      expect(mockFetchWithTimeout).toHaveBeenCalledTimes(1);
      expect(sent()[0]?.get('sort')).toBe(sort);
    });

    it('reports an outage, not the sort, when the unsorted probe is refused too', async () => {
      routeBySort([reject503], [reject503]);

      const err = await settle(service().search({ query: 'sepsis', sort: 'FOOBAR desc' }));

      expect(err?.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
      expect(err?.data?.reason).toBe('europepmc_unreachable');
      expect(err?.data?.attempts).toBe(EXHAUSTED);
      expect(err?.data?.sort).toBeUndefined();
      expect(err?.message).toMatch(
        new RegExp(`Status: 503.*\\(failed after ${EXHAUSTED} attempts\\)$`),
      );
      expect(err?.message).not.toContain('FOOBAR');
      expect(defaultIsTransient(err)).toBe(true);
      // Every attempt of the sorted request plus one probe, right after the first failure.
      expect(sent().map((params) => params.get('sort'))).toEqual([
        'FOOBAR desc',
        null,
        'FOOBAR desc',
        'FOOBAR desc',
        'FOOBAR desc',
      ]);
    });

    it('returns the results when one 503 on a sorted search clears on the retry', async () => {
      routeBySort([reject503, resolveResults], [resolveResults]);

      const result = await service().search({ query: 'sepsis', sort: 'CITED desc' });

      expect(result.hitCount).toBe(1);
      expect(sent().map((params) => params.get('sort'))).toEqual(['CITED desc', 'CITED desc']);
    });

    /**
     * Europe PMC refuses a documented sort only intermittently, so a 503 on one
     * is an outage, never the sort's fault: the search runs the ordinary retry
     * ladder with no unsorted probe. A sort with any undocumented key keeps the
     * probe and the blame (#289).
     */
    describe('documented sorts are never the 503 suspect (#289)', () => {
      it.each([
        'P_PDATE_D desc',
        'CITED desc',
        'AUTH_FIRST asc',
        'PUB_YEAR desc',
        'FIRST_IDATE_D desc',
        'cited DESC',
        '  auth_first   ASC ',
        'PUB_YEAR desc, CITED desc',
        'pub_year desc,cited DESC',
      ])(
        'ends %j as retryable europepmc_unreachable when every sorted request is refused and the unsorted one is served',
        async (sort) => {
          routeBySort([reject503], [resolveResults]);

          const err = await settle(service().search({ query: 'status epilepticus', sort }));

          expect(err).toBeInstanceOf(McpError);
          expect(err?.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
          expect(err?.data?.reason).toBe('europepmc_unreachable');
          expect(err?.data?.attempts).toBe(EXHAUSTED);
          expect(err?.data?.sort).toBeUndefined();
          expect(err?.data?.recovery).toBeUndefined();
          expect(err?.message).toMatch(
            new RegExp(`Status: 503 \\(failed after ${EXHAUSTED} attempts\\)$`),
          );
          expect(defaultIsTransient(err)).toBe(true);
          // Every attempt carries the sort at the caller's page size; no probe ran.
          expect(sent().map((params) => params.get('sort'))).toEqual(Array(EXHAUSTED).fill(sort));
          expect(sent().map((params) => params.get('pageSize'))).toEqual(
            Array(EXHAUSTED).fill('25'),
          );
        },
      );

      it.each(['PUB_YEAR desc, FOOBAR desc', 'foobar DESC', 'FOOBAR desc, CITED desc'])(
        'keeps the unsorted probe and the blame for %j, which has an undocumented field',
        async (sort) => {
          routeBySort([reject503], [resolveResults]);

          const err = await settle(service().search({ query: 'status epilepticus', sort }));

          expect(err?.code).toBe(JsonRpcErrorCode.ValidationError);
          expect(err?.data).toMatchObject({
            reason: 'europepmc_invalid_input',
            retryable: false,
            sort,
            status: 503,
          });
          expect(err?.message).toBe(
            `Europe PMC answered sort "${sort}" with HTTP 503 twice but served the same query without it — Europe PMC most likely cannot sort by it.`,
          );
          expect(hintOf(err)).toBe(SORT_HINT);
          const requests = sent().map((params) => [params.get('sort'), params.get('pageSize')]);
          expect(requests).toEqual([
            [sort, '25'],
            [null, '1'],
            [sort, '25'],
          ]);
        },
      );

      it('runs the #180 cursor probe but no unsorted probe for a caller cursor under a documented sort', async () => {
        routeBySort([reject503], [resolveResults]);

        const err = await settle(
          service().search({ query: 'status epilepticus', cursorMark: 'abc', sort: 'CITED desc' }),
        );

        expect(err?.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
        expect(err?.data?.reason).toBe('europepmc_unreachable');
        expect(err?.data?.attempts).toBe(EXHAUSTED);
        expect(err?.data?.cursorMark).toBeUndefined();
        expect(err?.data?.sort).toBeUndefined();
        const requests = sent().map((params) => ({
          cursorMark: params.get('cursorMark'),
          sort: params.get('sort'),
          pageSize: params.get('pageSize'),
        }));
        // The cursor request, the first page with the sort (refused), then the
        // rest of the cursor's attempts — never a request without the sort.
        expect(requests).toEqual([
          { cursorMark: 'abc', sort: 'CITED desc', pageSize: '25' },
          { cursorMark: '*', sort: 'CITED desc', pageSize: '1' },
          { cursorMark: 'abc', sort: 'CITED desc', pageSize: '25' },
          { cursorMark: 'abc', sort: 'CITED desc', pageSize: '25' },
          { cursorMark: 'abc', sort: 'CITED desc', pageSize: '25' },
        ]);
      });
    });

    it('skips the probe when the first 503 of a sorted search lands on the last attempt', async () => {
      const resolveEnvelope: Reply = () => Promise.resolve(envelope());
      routeBySort([resolveEnvelope, resolveEnvelope, resolveEnvelope, reject503], [resolveResults]);

      const err = await settle(service().search({ query: 'sepsis', sort: 'CITED desc' }));

      expect(err?.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
      expect(err?.data?.reason).toBe('europepmc_unreachable');
      expect(sent().every((params) => params.get('sort') === 'CITED desc')).toBe(true);
      expect(mockFetchWithTimeout).toHaveBeenCalledTimes(EXHAUSTED);
    });

    it('skips the probe on a sorted search with no retries configured', async () => {
      routeBySort([reject503], [resolveResults]);

      const err = await settle(
        makeService({ maxRetries: 0 }).search({ query: 'sepsis', sort: 'FOOBAR desc' }),
      );

      expect(err).toMatchObject(UNREACHABLE_AFTER_ONE_503);
      expect(mockFetchWithTimeout).toHaveBeenCalledTimes(1);
    });

    it('blames the sort, not the cursor, when a cursor search with a refused sort is served unsorted', async () => {
      routeBySort([reject503], [resolveResults]);

      const err = await settle(
        service().search({ query: 'sepsis', cursorMark: 'abc', sort: 'FOOBAR desc' }),
      );

      expect(err?.code).toBe(JsonRpcErrorCode.ValidationError);
      expect(err?.data).toMatchObject({
        reason: 'europepmc_invalid_input',
        retryable: false,
        sort: 'FOOBAR desc',
      });
      expect(err?.data?.cursorMark).toBeUndefined();
      expect(err?.message).toBe(
        'Europe PMC answered sort "FOOBAR desc" with HTTP 503 twice but served the same query without it — Europe PMC most likely cannot sort by it.',
      );
      expect(hintOf(err)).toBe(SORT_HINT);

      // The cursor request, the first page with the sort (#180), the first page
      // without it — never carrying the caller's cursor — then the retry.
      const requests = sent().map((params) => ({
        cursorMark: params.get('cursorMark'),
        sort: params.get('sort'),
        pageSize: params.get('pageSize'),
      }));
      expect(requests).toEqual([
        { cursorMark: 'abc', sort: 'FOOBAR desc', pageSize: '25' },
        { cursorMark: '*', sort: 'FOOBAR desc', pageSize: '1' },
        { cursorMark: '*', sort: null, pageSize: '1' },
        { cursorMark: 'abc', sort: 'FOOBAR desc', pageSize: '25' },
      ]);
    });

    it('reports an outage when a cursor search with a sort finds neither first page served', async () => {
      routeBySort([reject503], [reject503]);

      const err = await settle(
        service().search({ query: 'sepsis', cursorMark: 'abc', sort: 'FOOBAR desc' }),
      );

      expect(err?.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
      expect(err?.data?.reason).toBe('europepmc_unreachable');
      // Both probes once, after the first failure, then the rest of the retries.
      expect(sent().map((params) => params.get('cursorMark'))).toEqual([
        'abc',
        '*',
        '*',
        'abc',
        'abc',
        'abc',
      ]);
    });

    describe('linear time on adversarial sorts', () => {
      /** CPU time of `run`, in ms — this thread's user + system time, not wall clock. */
      const cpuMs = (run: () => void): number => {
        const start = process.threadCpuUsage();
        run();
        const { user, system } = process.threadCpuUsage(start);
        return (user + system) / 1000;
      };

      /**
       * The sort check runs synchronously at the top of `search()`, before its
       * first await, so the rejection is fully computed inside `run`.
       */
      const rejectSort = (sort: string) => {
        service()
          .search({ query: 'sepsis', sort })
          .catch(() => undefined);
      };

      /** Fastest of five measurements of ten calls each — the least noisy reading of the work. */
      const fastestMs = (sort: string): number => {
        rejectSort(sort);
        return Math.min(
          ...Array.from({ length: 5 }, () =>
            cpuMs(() => {
              for (let i = 0; i < 10; i++) rejectSort(sort);
            }),
          ),
        );
      };

      /** Repeat `unit` to exactly `length` characters. */
      const fill = (unit: string, length: number) =>
        unit.repeat(Math.ceil(length / unit.length)).slice(0, length);

      it.each([
        [
          '`relevance` then spaces then a stray token',
          (n: number) => `relevance${fill(' ', n - 10)}x`,
        ],
        ['whitespace then an empty key', (n: number) => `${fill(' ', n - 1)},`],
        ['one unbroken field token', (n: number) => fill('a', n)],
        ['single-letter tokens with no direction', (n: number) => fill('a ', n)],
        ['repeated keys with no comma', (n: number) => fill('CITED desc ', n)],
        ['empty keys', (n: number) => fill(', ', n)],
        ['valid keys ending in an empty key', (n: number) => `${fill('a asc,', n - 1)},`],
      ])('scales linearly from 5k to 320k characters of %s', (_label, build) => {
        const [t5k, t80k, t320k] = [5_000, 80_000, 320_000].map((n) => fastestMs(build(n)));
        // Linear work grows 64× across the span; quadratic grows 4096×.
        expect((t320k ?? 0) / Math.max(t5k ?? 0, 0.001)).toBeLessThan(256);
        expect(t80k).toBeLessThan(400);
        expect(t320k).toBeLessThan(1_600);
        expect(mockFetchWithTimeout).not.toHaveBeenCalled();
      });
    });

    /**
     * Every search with a well-shaped sort classifies its fields before the
     * request goes out (#289), so a caller-sized sort is scanned on the path
     * that ends in a served page. Timed through `search()` with each request
     * answered at once, in this thread's CPU time.
     */
    describe('linear time on well-shaped sorts sent upstream (#289)', () => {
      /** Per-call CPU ms of `reps` sequential searches: the least of three measurements. */
      const perCallMs = async (sort: string, reps: number): Promise<number> => {
        let least = Number.POSITIVE_INFINITY;
        for (let measurement = 0; measurement < 3; measurement++) {
          const start = process.threadCpuUsage();
          for (let i = 0; i < reps; i++) await service().search({ query: 'sepsis', sort });
          const { user, system } = process.threadCpuUsage(start);
          least = Math.min(least, (user + system) / 1000 / reps);
        }
        return least;
      };

      /** Documented keys, `CITED desc,` repeated, about `n` characters, closed by `last`. */
      const keys = (n: number, unit: string, last: string) =>
        `${unit.repeat(Math.floor((n - last.length) / unit.length))}${last}`;

      /**
       * Many short keys carry the full 5k → 320k span; one long key stops at 80k,
       * below the length where Bun's regex engine changes mode on the key check.
       */
      it.each([
        ['documented keys', (n: number) => keys(n, 'CITED desc,', 'CITED desc'), 320_000],
        [
          'documented keys, the last broken across a line',
          (n: number) => keys(n, 'CITED desc,', 'CITED\ndesc'),
          320_000,
        ],
        [
          'documented keys with line breaks throughout',
          (n: number) => keys(n, 'CITED\r\ndesc,\r\n', 'CITED desc'),
          320_000,
        ],
        [
          'one key with a long whitespace run',
          (n: number) => `CITED${' '.repeat(n - 9)}desc`,
          80_000,
        ],
        [
          'one key with line breaks throughout',
          (n: number) => `CITED${'  \r\n'.repeat(Math.floor((n - 9) / 4))}desc`,
          80_000,
        ],
      ])('scales linearly on %s', async (_label, build, maxLength) => {
        mockFetchWithTimeout.mockImplementation(resolveResults);
        let largestMs = 0;
        for (let n = 10_000; n <= maxLength; n *= 2) {
          // The baseline is re-timed beside each size, and the least growth of
          // two pairs is asserted, so a core switch between them is not growth.
          let leastGrowth = Number.POSITIVE_INFINITY;
          for (let pair = 0; pair < 2; pair++) {
            const base = await perCallMs(build(5_000), 8);
            largestMs = await perCallMs(build(n), Math.max(1, Math.round(40_000 / n)));
            leastGrowth = Math.min(leastGrowth, largestMs / Math.max(base, 0.001));
          }
          // Linear work grows n / 5k; this allows 4× that, far under a quadratic's square.
          expect(leastGrowth).toBeLessThan(4 * (n / 5_000));
        }
        expect(largestMs).toBeLessThan(maxLength > 80_000 ? 1_600 : 400);
        // Each timed call reached the request, sort and all — POSTed at these lengths.
        const [url, , , init] = mockFetchWithTimeout.mock.lastCall as [
          string,
          number,
          unknown,
          RequestInit,
        ];
        expect(`${init.method} ${url}`).toBe(POST_ROUTE);
        expect(paramsOf(url, init).get('sort')).toBe(build(maxLength));
      });
    });

    it('lists FIRST_IDATE_D among the documented fields an envelope does not blame', async () => {
      mockFetchWithTimeout.mockImplementation(() => Promise.resolve(envelope()));

      const err = await settle(service().search({ query: 'sepsis', sort: 'FIRST_IDATE_D desc' }));

      expect(err?.data?.reason).toBe('europepmc_unreachable');
      expect(mockFetchWithTimeout).toHaveBeenCalledTimes(EXHAUSTED);
    });
  });
});

/**
 * Request pacing across every Europe PMC call: at most four requests in flight,
 * starts spaced by the configured gap, no queue-depth cap, and a caller whose
 * signal fires while queued or backing off is released with its own reason.
 * Also pins the retry schedule — 1 s doubling, ±25% jitter, a 30 s cap, and an
 * upstream `Retry-After` honored in place of the computed wait.
 * Drives the real service, pacing, and retry loop with a stubbed
 * `fetchWithTimeout` under fake timers; `Math.random` is pinned so the ±25%
 * backoff jitter is exact.
 */
describe('EuropePmcService request pacing', () => {
  const results = () =>
    jsonResponse({
      hitCount: 1,
      request: { queryString: 'q', cursorMark: '*' },
      resultList: { result: [{ id: '1', source: 'MED' }] },
    });
  const unavailable = () => httpErrorRejection(503, JsonRpcErrorCode.ServiceUnavailable, 'down');

  /** A fetch the test settles by hand, so a request stays in flight until released. */
  function heldFetches() {
    const pending: Array<() => void> = [];
    mockFetchWithTimeout.mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          pending.push(() => resolve(results()));
        }),
    );
    return pending;
  }

  /** The `query` each request carried, in start order. */
  const sentQueries = () =>
    mockFetchWithTimeout.mock.calls.map((call) =>
      new URL(String(call[0])).searchParams.get('query'),
    );

  let randomSpy: ReturnType<typeof vi.spyOn>;
  let t0: number;
  /** Start instants of every upstream request, relative to the test's start. */
  let starts: number[];

  beforeEach(() => {
    vi.useFakeTimers();
    mockFetchWithTimeout.mockReset();
    randomSpy = vi.spyOn(Math, 'random').mockReturnValue(0.5);
    t0 = Date.now();
    starts = [];
  });

  afterEach(() => {
    randomSpy.mockRestore();
    vi.useRealTimers();
  });

  /** Records each request's start instant, then answers with `reply`. */
  function recordStarts(reply: (query: string | null) => Promise<Response>) {
    mockFetchWithTimeout.mockImplementation(
      (url: string, _timeoutMs: number, _ctx: unknown, init?: RequestInit) => {
        starts.push(Date.now() - t0);
        return reply(paramsOf(url, init).get('query'));
      },
    );
  }

  it('holds in-flight requests to four across search, fullTextXml, and the link calls', async () => {
    const release = heldFetches();
    const service = makeService();
    const calls = [
      service.search({ query: 'a' }),
      service.fullTextXml('PMC1', 'PMC'),
      service.citations('1', 10, 1),
      service.references('2', 10, 1),
      service.search({ query: 'e' }),
      service.fullTextXml('PMC6', 'PMC'),
    ];

    await vi.advanceTimersByTimeAsync(0);
    expect(mockFetchWithTimeout).toHaveBeenCalledTimes(4);

    release.shift()?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(mockFetchWithTimeout).toHaveBeenCalledTimes(5);

    while (release.length > 0) {
      release.shift()?.();
      await vi.advanceTimersByTimeAsync(0);
    }
    await expect(Promise.all(calls)).resolves.toHaveLength(6);
    expect(mockFetchWithTimeout).toHaveBeenCalledTimes(6);
  });

  it('spaces request starts by the configured gap', async () => {
    recordStarts(() => Promise.resolve(results()));
    const service = makeService({ minStartGapMs: 200 });

    const calls = ['a', 'b', 'c'].map((query) => service.search({ query }));
    await vi.advanceTimersByTimeAsync(1_000);

    await expect(Promise.all(calls)).resolves.toHaveLength(3);
    expect(starts).toEqual([0, 200, 400]);
  });

  it('queues callers without a depth cap, so none is shed', async () => {
    mockFetchWithTimeout.mockImplementation(() => Promise.resolve(results()));
    const service = makeService();

    const calls = Array.from({ length: 150 }, (_, i) => service.search({ query: `q${i}` }));
    await vi.advanceTimersByTimeAsync(0);

    const settled = await Promise.allSettled(calls);
    expect(settled.filter((s) => s.status === 'rejected')).toEqual([]);
    expect(mockFetchWithTimeout).toHaveBeenCalledTimes(150);
  });

  it('rejects a queued caller with its own abort reason and never sends its request', async () => {
    const release = heldFetches();
    const service = makeService();
    const inFlight = ['a', 'b', 'c', 'd'].map((query) => service.search({ query }));
    await vi.advanceTimersByTimeAsync(0);

    const controller = new AbortController();
    const queued = service.search({ query: 'queued', signal: controller.signal });
    await vi.advanceTimersByTimeAsync(0);
    const reason = new Error('caller went away');
    controller.abort(reason);

    await expect(queued).rejects.toBe(reason);
    expect(sentQueries()).not.toContain('queued');

    for (const settle of release.splice(0)) settle();
    await expect(Promise.all(inFlight)).resolves.toHaveLength(4);
    expect(mockFetchWithTimeout).toHaveBeenCalledTimes(4);
  });

  it('rejects a caller that aborts mid-backoff with its own reason, without another attempt', async () => {
    recordStarts(() => Promise.reject(unavailable()));
    const service = makeService({ maxRetries: 3 });
    const controller = new AbortController();

    const call = service.search({ query: 'a', signal: controller.signal });
    const outcome = expect(call).rejects.toBe('caller went away');
    await vi.advanceTimersByTimeAsync(500);
    controller.abort('caller went away');
    await outcome;

    await vi.advanceTimersByTimeAsync(60_000);
    expect(starts).toEqual([0]);
  });

  it('backs off 1 s, doubling per attempt, capped at 30 s', async () => {
    recordStarts(() => Promise.reject(unavailable()));
    // A deadline past the 61 s ladder, so the capped 30 s wait is slept.
    const service = makeService({ maxRetries: 6, totalDeadlineMs: 120_000 });

    const outcome = expect(service.search({ query: 'a' })).rejects.toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: { reason: 'europepmc_unreachable', attempts: 7 },
    });
    await vi.advanceTimersByTimeAsync(120_000);
    await outcome;

    // Waits of 1, 2, 4, 8, 16, then 30 s (32 s capped) between the seven attempts.
    expect(starts).toEqual([0, 1_000, 3_000, 7_000, 15_000, 31_000, 61_000]);
  });

  it('draws each backoff from ±25% of the doubled base', async () => {
    randomSpy.mockReturnValue(0);
    recordStarts(() => Promise.reject(unavailable()));
    const service = makeService({ maxRetries: 2 });

    const outcome = expect(service.search({ query: 'a' })).rejects.toMatchObject({
      data: { attempts: 3 },
    });
    await vi.advanceTimersByTimeAsync(10_000);
    await outcome;

    // 0.75 × 1 s, then 0.75 × 2 s.
    expect(starts).toEqual([0, 750, 2_250]);
  });

  it('waits an upstream Retry-After in place of the exponential backoff', async () => {
    let failed = false;
    recordStarts(() => {
      if (failed) return Promise.resolve(results());
      failed = true;
      return Promise.reject(httpErrorRejection(429, JsonRpcErrorCode.RateLimited, '', 3));
    });
    const service = makeService({ maxRetries: 3 });

    const call = service.search({ query: 'a' });
    await vi.advanceTimersByTimeAsync(5_000);

    await expect(call).resolves.toMatchObject({ hitCount: 1 });
    expect(starts).toEqual([0, 3_000]);
  });

  /**
   * The wait read from the header Europe PMC sends, through the real
   * `fetchWithTimeout`: every retry starts 3 s after the last, where the backoff
   * would wait 1 s and then 2 s, and the seconds reach the caller as a number.
   */
  it.each([
    ['a count of seconds', () => '3'],
    ['an HTTP date', () => new Date(Date.now() + 3_000).toUTCString()],
  ])('waits a Retry-After header naming %s, and reports it in seconds', async (_form, header) => {
    vi.setSystemTime(new Date('2026-12-28T12:00:00Z'));
    const start = Date.now();
    const fetchStub = vi.fn(async () => {
      starts.push(Date.now() - start);
      return new Response('busy', { status: 429, headers: { 'retry-after': header() } });
    });
    vi.stubGlobal('fetch', fetchStub);
    mockFetchWithTimeout.mockImplementation(realFetchWithTimeout);

    try {
      const outcome = expect(
        makeService({ maxRetries: 2 }).search({ query: 'a' }),
      ).rejects.toMatchObject({
        code: JsonRpcErrorCode.RateLimited,
        data: { reason: 'europepmc_rate_limited', attempts: 3, retryAfter: 3 },
      });
      await vi.advanceTimersByTimeAsync(20_000);
      await outcome;
    } finally {
      vi.unstubAllGlobals();
    }

    expect(starts).toEqual([0, 3_000, 6_000]);
  });

  it('paces the first-page probe for a 503 cursor through the queue like any request (#180)', async () => {
    mockFetchWithTimeout.mockImplementation(
      (url: string, _timeoutMs: number, _ctx: unknown, init?: RequestInit) => {
        starts.push(Date.now() - t0);
        return paramsOf(url, init).get('cursorMark') === '*'
          ? Promise.resolve(results())
          : Promise.reject(unavailable());
      },
    );
    const service = makeService({ maxRetries: 3, minStartGapMs: 200 });

    const outcome = expect(service.search({ query: 'a', cursorMark: 'abc' })).rejects.toMatchObject(
      { code: JsonRpcErrorCode.ValidationError, data: { reason: 'europepmc_invalid_input' } },
    );
    await vi.advanceTimersByTimeAsync(60_000);
    await outcome;

    // The probe waits out the start gap instead of riding the failed request's
    // slot; the retry that confirms the cursor follows the 1 s backoff.
    expect(starts).toEqual([0, 200, 1_200]);
  });

  /**
   * A documented sort refused on every attempt takes the ordinary ladder (#289):
   * four attempts with the 1 s / 2 s / 4 s backoffs between them, no probe. At
   * the top of the ±25% jitter and with each 503 taking 10 s to arrive, the
   * fourth attempt is still in flight when the 45 s deadline ends the call, inside
   * the 60 s an MCP SDK client waits by default. (#305)
   */
  it('settles a documented sort refused on every attempt on the ordinary ladder, inside 60 s (#289)', async () => {
    randomSpy.mockReturnValue(1);
    const latencyMs = 10_000;
    mockFetchWithTimeout.mockImplementation(
      (url: string, _timeoutMs: number, _ctx: unknown, init?: RequestInit) => {
        starts.push(Date.now() - t0);
        if (!paramsOf(url, init).has('sort')) return Promise.resolve(results());
        return new Promise<Response>((_resolve, reject) => {
          setTimeout(() => reject(unavailable()), latencyMs);
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), {
            once: true,
          });
        });
      },
    );
    const service = makeService({ maxRetries: 3, minStartGapMs: 200 });

    let settledAt: number | undefined;
    const outcome = expect(
      service.search({ query: 'a', sort: 'CITED desc' }).finally(() => {
        settledAt = Date.now() - t0;
      }),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.Timeout,
      data: { reason: 'europepmc_deadline_exceeded', deadlineMs: DEADLINE_MS },
    });
    await vi.advanceTimersByTimeAsync(120_000);
    await outcome;

    // Waits of 1.25, 2.5, and 5 s after each 10 s refusal, and no probe between.
    expect(starts).toEqual([0, 11_250, 23_750, 38_750]);
    expect(settledAt).toBe(DEADLINE_MS);
    expect(settledAt).toBeLessThan(60_000);
  });

  /**
   * A Retry-After the loop will not wait out — past the 30 s backoff cap, or past
   * the time left of the deadline — ends the call on that 429, unretried, as
   * `europepmc_rate_limited` with the attempt's own message and `retryAfter`. (#315)
   */
  it.each([
    ['exceeds the 30 s backoff cap', 120, DEADLINE_MS],
    ['outlasts the time left of a 5 s deadline', 10, 5_000],
  ])(
    'fails fast as europepmc_rate_limited when the 429 Retry-After %s',
    async (_case, retryAfter, totalDeadlineMs) => {
      recordStarts(() =>
        Promise.reject(httpErrorRejection(429, JsonRpcErrorCode.RateLimited, '', retryAfter)),
      );
      const service = makeService({ maxRetries: 3, totalDeadlineMs });

      const outcome = expect(service.search({ query: 'a' })).rejects.toMatchObject({
        code: JsonRpcErrorCode.RateLimited,
        message: 'Fetch failed for <upstream>. Status: 429',
        data: { reason: 'europepmc_rate_limited', label: 'search', status: 429, retryAfter },
      });
      await vi.advanceTimersByTimeAsync(0);
      await outcome;
      expect(starts).toEqual([0]);
    },
  );

  /**
   * A 5xx the loop declines to retry on the same grounds ends unretried too, under
   * the reason declared for its code, with its own message, `retryAfter`, and
   * `label` — from the search endpoint, which wraps its failures, and from the
   * full-text and link endpoints, which pass them through as `fetchWithTimeout`
   * threw them. (#310)
   */
  it.each([
    [
      'a search 503 whose Retry-After exceeds the 30 s backoff cap',
      503,
      'europepmc_unreachable',
      120,
      DEADLINE_MS,
      'search',
      (s: InstanceType<typeof EuropePmcService>) => s.search({ query: 'a' }),
    ],
    [
      'a search 504 whose Retry-After outlasts the time left of a 5 s deadline',
      504,
      'europepmc_timed_out',
      10,
      5_000,
      'search',
      (s: InstanceType<typeof EuropePmcService>) => s.search({ query: 'a' }),
    ],
    [
      'a fullTextXml 503 whose Retry-After exceeds the 30 s backoff cap',
      503,
      'europepmc_unreachable',
      120,
      DEADLINE_MS,
      'fullTextXml(PMC1)',
      (s: InstanceType<typeof EuropePmcService>) => s.fullTextXml('PMC1', 'PMC'),
    ],
    [
      'a references 504 whose Retry-After exceeds the 30 s backoff cap',
      504,
      'europepmc_timed_out',
      120,
      DEADLINE_MS,
      'references(1)',
      (s: InstanceType<typeof EuropePmcService>) => s.references('1', 10, 1),
    ],
  ])(
    'fails fast with its declared reason on %s',
    async (_case, status, reason, retryAfter, totalDeadlineMs, label, call) => {
      const code = status === 504 ? JsonRpcErrorCode.Timeout : JsonRpcErrorCode.ServiceUnavailable;
      recordStarts(() => Promise.reject(httpErrorRejection(status, code, '', retryAfter)));
      const service = makeService({ maxRetries: 3, totalDeadlineMs });

      const outcome = expect(call(service)).rejects.toMatchObject({
        code,
        message: expect.stringMatching(new RegExp(`Status: ${status}$`)),
        data: { reason, label, status, retryAfter },
      });
      await vi.advanceTimersByTimeAsync(0);
      await outcome;
      expect(starts).toEqual([0]);
    },
  );

  /**
   * A retry's backoff sleep runs outside the pacer: the failed attempt gives its
   * slot back, so four callers backing off at once leave room for a fifth. (#163)
   */
  it('lets a fifth caller start while four others are mid-backoff (#163)', async () => {
    const failedOnce = new Set<string | null>();
    recordStarts((query) => {
      if (query !== 'e' && !failedOnce.has(query)) {
        failedOnce.add(query);
        return Promise.reject(unavailable());
      }
      return Promise.resolve(results());
    });
    const service = makeService({ maxRetries: 3, minStartGapMs: 200 });

    // Four first attempts start at 0/200/400/600 ms and fail; each retries 1 s later.
    const first = ['a', 'b', 'c', 'd'].map((query) => service.search({ query }));
    await vi.advanceTimersByTimeAsync(650);
    expect(starts).toEqual([0, 200, 400, 600]);

    const fifth = service.search({ query: 'e' });
    await vi.advanceTimersByTimeAsync(200);
    // All four are still sleeping (their retries are due at 1000 ms and later).
    expect(sentQueries()).toEqual(['a', 'b', 'c', 'd', 'e']);
    expect(starts).toEqual([0, 200, 400, 600, 800]);

    await vi.advanceTimersByTimeAsync(5_000);
    await expect(Promise.all([...first, fifth])).resolves.toHaveLength(5);
  });

  /**
   * Each retry re-enters the pacer, so it waits out the start gap measured from
   * the last request any caller started — not only its own previous attempt. (#163)
   */
  it('spaces a retry attempt from the last start by any caller (#163)', async () => {
    let failed = false;
    recordStarts((query) => {
      if (query === 'a' && !failed) {
        failed = true;
        return Promise.reject(unavailable());
      }
      return Promise.resolve(results());
    });
    const service = makeService({ maxRetries: 3, minStartGapMs: 200 });

    const retrying = service.search({ query: 'a' });
    await vi.advanceTimersByTimeAsync(900);
    const other = service.search({ query: 'b' });
    await vi.advanceTimersByTimeAsync(1_000);

    await expect(Promise.all([retrying, other])).resolves.toHaveLength(2);
    // The retry is due at 1000 ms, but `b` started at 900 ms, so it waits until 1100 ms.
    expect(sentQueries()).toEqual(['a', 'b', 'a']);
    expect(starts).toEqual([0, 900, 1_100]);
  });
});

/**
 * One deadline bounds each Europe PMC call: every queue wait, request, backoff
 * sleep, and first-page probe. Its expiry ends the call as the retryable Timeout
 * `europepmc_deadline_exceeded`; a loop that stops because the next backoff would
 * not fit the time left reports its last attempt instead, as when retries run out
 * (#174). Fake clock, `Math.random` pinned so each backoff is exactly its base.
 * (#305)
 */
describe('EuropePmcService total deadline (#305)', () => {
  type Service = InstanceType<typeof EuropePmcService>;
  let t0: number;

  beforeEach(() => {
    vi.useFakeTimers();
    mockFetchWithTimeout.mockReset();
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    t0 = Date.now();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  const elapsed = () => Date.now() - t0;

  /** The expiry a call ends with, for the call `label` names. */
  const deadlineExceeded = (label: string, deadlineMs = DEADLINE_MS) => ({
    code: JsonRpcErrorCode.Timeout,
    message: `Europe PMC request deadline (${deadlineMs}ms) exceeded`,
    data: { reason: 'europepmc_deadline_exceeded', label, deadlineMs },
  });

  /** When a call settled, and the error it ended with. */
  const settle = (call: Promise<unknown>) =>
    call.then(
      () => ({ settledAt: elapsed(), error: undefined as unknown }),
      (error: unknown) => ({ settledAt: elapsed(), error }),
    );

  /** A request that never answers: it rejects with its signal's reason once that aborts. */
  const hangUntilAborted = (init: RequestInit | undefined, onAbort?: () => void) =>
    new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal as AbortSignal;
      signal.addEventListener(
        'abort',
        () => {
          onAbort?.();
          reject(signal.reason);
        },
        { once: true },
      );
    });

  const hangEveryRequest = () =>
    mockFetchWithTimeout.mockImplementation(
      (_url: string, _timeoutMs: number, _ctx: unknown, init?: RequestInit) =>
        hangUntilAborted(init),
    );

  it.each([
    ['search', 'search', (s: Service) => s.search({ query: 'malaria', pageSize: 1 })],
    [
      'fetchRecords',
      'search',
      (s: Service) => s.fetchRecords([{ source: 'MED', epmcId: '9500320' }]),
    ],
    ['fullTextXml', 'fullTextXml(PMC8371605)', (s: Service) => s.fullTextXml('PMC8371605', 'PMC')],
    ['bookXml', 'bookXml(28613623)', (s: Service) => s.bookXml('28613623', 'MED')],
    ['citations', 'citations(9500320)', (s: Service) => s.citations('9500320', 25, 1)],
  ] as const)(
    'ends a %s against a Europe PMC that never answers at the deadline, aborting the request in flight then',
    async (_call, label, call) => {
      // The real `fetchWithTimeout`, so every request also runs its own 20 s timeout.
      mockFetchWithTimeout.mockImplementation(realFetchWithTimeout);
      const starts: number[] = [];
      const aborts: number[] = [];
      vi.spyOn(globalThis, 'fetch').mockImplementation((_url, init) => {
        starts.push(elapsed());
        return hangUntilAborted(init, () => aborts.push(elapsed()));
      });

      const settled = settle(call(makeService({ maxRetries: 3 })));
      await vi.advanceTimersByTimeAsync(DEADLINE_MS);

      expect(await settled).toMatchObject({
        settledAt: DEADLINE_MS,
        error: deadlineExceeded(label),
      });
      // Two requests run out their own 20 s timeout and back off 1 s, then 2 s; the
      // third is aborted by the deadline at 45 s, not by its own timeout at 63 s.
      expect(starts).toEqual([0, 21_000, 43_000]);
      expect(aborts).toEqual([20_000, 41_000, DEADLINE_MS]);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it('ends a search long enough to POST at the deadline when /searchPOST never answers, as a GET search ends (#321)', async () => {
    mockFetchWithTimeout.mockImplementation(realFetchWithTimeout);
    const starts: number[] = [];
    const aborts: number[] = [];
    const routes: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation((url, init) => {
      starts.push(elapsed());
      routes.push(`${init?.method ?? 'GET'} ${String(url)}`);
      return hangUntilAborted(init, () => aborts.push(elapsed()));
    });

    const settled = settle(makeService({ maxRetries: 3 }).search({ query: LONG_QUERY }));
    await vi.advanceTimersByTimeAsync(DEADLINE_MS);

    expect(await settled).toMatchObject({
      settledAt: DEADLINE_MS,
      error: deadlineExceeded('search'),
    });
    expect(routes).toEqual([POST_ROUTE, POST_ROUTE, POST_ROUTE]);
    expect(starts).toEqual([0, 21_000, 43_000]);
    expect(aborts).toEqual([20_000, 41_000, DEADLINE_MS]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('ends a call still waiting for a request slot at its deadline, never sending it', async () => {
    // Four calls hold every slot with requests that never settle; a fifth, started
    // 10 s later, waits in the queue until its own deadline.
    const sent: Array<string | null> = [];
    mockFetchWithTimeout.mockImplementation(
      (url: string, _timeoutMs: number, _ctx: unknown, init?: RequestInit) => {
        sent.push(paramsOf(url, init).get('query'));
        return new Promise<Response>(() => {});
      },
    );
    const service = makeService();
    for (const query of ['a', 'b', 'c', 'd']) void service.search({ query });
    await vi.advanceTimersByTimeAsync(10_000);

    const queued = settle(service.search({ query: 'queued' }));
    await vi.advanceTimersByTimeAsync(DEADLINE_MS);

    expect(await queued).toMatchObject({
      settledAt: 10_000 + DEADLINE_MS,
      error: deadlineExceeded('search'),
    });
    expect(sent).toEqual(['a', 'b', 'c', 'd']);
  });

  it('ends a call in a backoff sleep that the deadline cuts short', async () => {
    // A backoff is slept only when it fits the time left, so the deadline cuts one
    // short only when both end on the same instant: after 503s at 0, 1 and 3 s, the
    // 4 s wait ends at a 7 s deadline, whose timer was armed first and fires first.
    const starts: number[] = [];
    mockFetchWithTimeout.mockImplementation(() => {
      starts.push(elapsed());
      return Promise.reject(httpErrorRejection(503, JsonRpcErrorCode.ServiceUnavailable, 'down'));
    });

    const settled = settle(
      makeService({ maxRetries: 3, totalDeadlineMs: 7_000 }).search({ query: 'a' }),
    );
    await vi.advanceTimersByTimeAsync(20_000);

    expect(await settled).toMatchObject({
      settledAt: 7_000,
      error: deadlineExceeded('search', 7_000),
    });
    expect(starts).toEqual([0, 1_000, 3_000]);
    expect(vi.getTimerCount()).toBe(0);
  });

  /**
   * The give-up exit reports the last attempt under the reason declared for its
   * code, never the deadline's. A 429 with no Retry-After backs off like any other
   * failure, so it reaches this exit too; the search passes it through unwrapped.
   * (#174, #315)
   */
  it.each([
    [
      503,
      JsonRpcErrorCode.ServiceUnavailable,
      'europepmc_unreachable',
      'Europe PMC search request failed: Fetch failed for <upstream>. Status: 503',
    ],
    [
      504,
      JsonRpcErrorCode.Timeout,
      'europepmc_timed_out',
      'Europe PMC search request failed: Fetch failed for <upstream>. Status: 504',
    ],
    [
      429,
      JsonRpcErrorCode.RateLimited,
      'europepmc_rate_limited',
      'Fetch failed for <upstream>. Status: 429',
    ],
  ])(
    'reports the last attempt when the next backoff would not fit the time left: a %i (#174)',
    async (status, code, reason, lastMessage) => {
      // After failures at 0, 1 and 3 s, the 4 s backoff cannot fit the 2 s left of a
      // 5 s deadline: the loop stops at 3 s, before the deadline fires.
      const starts: number[] = [];
      mockFetchWithTimeout.mockImplementation(() => {
        starts.push(elapsed());
        return Promise.reject(httpErrorRejection(status, code, 'down'));
      });

      const settled = settle(
        makeService({ maxRetries: 3, totalDeadlineMs: 5_000 }).search({ query: 'a' }),
      );
      await vi.advanceTimersByTimeAsync(20_000);

      const { settledAt, error } = await settled;
      expect(settledAt).toBe(3_000);
      expect(error).toMatchObject({
        code,
        message: `${lastMessage} (failed after 3 attempts)`,
        data: { reason, label: 'search', attempts: 3 },
      });
      expect((error as McpError).data).not.toHaveProperty('deadlineMs');
      expect(starts).toEqual([0, 1_000, 3_000]);
    },
  );

  /**
   * The service as `initEuropePmcService()` builds it, through the real
   * `fetchWithTimeout`: three retries, so four attempts with the 1 s, 2 s, and 4 s
   * backoffs between them, ending well inside the 45 s deadline as
   * `europepmc_timed_out`. A 504 answers at once and settles at 7 s; a request
   * that hangs past `EUROPEPMC_TIMEOUT_MS=1000` is cut by its own timeout each
   * time and settles at 11 s. (#315)
   */
  it.each([
    [
      'answers every attempt with HTTP 504, at default config',
      {},
      () => Promise.resolve(new Response('Gateway Timeout', { status: 504 })),
      [0, 1_000, 3_000, 7_000],
      7_000,
      /Status: 504 \(failed after 4 attempts\)$/,
    ],
    [
      'hangs on every request past EUROPEPMC_TIMEOUT_MS=1000',
      { EUROPEPMC_TIMEOUT_MS: '1000' },
      (init: RequestInit | undefined) => hangUntilAborted(init),
      [0, 2_000, 5_000, 10_000],
      11_000,
      /timed out\. \(failed after 4 attempts\)$/,
    ],
  ] as const)(
    'ends a search against a Europe PMC that %s as europepmc_timed_out',
    async (_case, env, reply, expectedStarts, expectedSettledAt, message) => {
      vi.stubEnv('EUROPEPMC_ENABLED', 'true');
      for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
      vi.resetModules();
      const mod = await import('@/services/europe-pmc/europe-pmc-service.js');
      mod.initEuropePmcService();
      mockFetchWithTimeout.mockImplementation(realFetchWithTimeout);
      const starts: number[] = [];
      vi.spyOn(globalThis, 'fetch').mockImplementation((_url, init) => {
        starts.push(elapsed());
        return reply(init);
      });

      const settled = settle((mod.getEuropePmcService() as Service).search({ query: 'CRISPR' }));
      await vi.advanceTimersByTimeAsync(DEADLINE_MS);

      const { settledAt, error } = await settled;
      expect(settledAt).toBe(expectedSettledAt);
      expect(error).toMatchObject({
        code: JsonRpcErrorCode.Timeout,
        message: expect.stringMatching(message),
        data: { reason: 'europepmc_timed_out', label: 'search', attempts: 4 },
      });
      expect((error as McpError).data).not.toHaveProperty('deadlineMs');
      expect(starts).toEqual(expectedStarts);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it.each([
    ['a caller cursor (#180)', { cursorMark: 'abc' }, 'GET'],
    ['an undocumented sort (#239)', { sort: 'BOGUS desc' }, 'GET'],
    ['a caller cursor on a POSTed search (#321)', { cursorMark: 'abc', query: LONG_QUERY }, 'POST'],
    [
      'an undocumented sort on a POSTed search (#321)',
      { sort: 'BOGUS desc', query: LONG_QUERY },
      'POST',
    ],
  ])(
    'ends a search at the deadline while the first-page probe for %s hangs',
    async (_suspect, input, method) => {
      // The search draws HTTP 503, which sends a probe of the first page (`pageSize`
      // 1); the probe never answers until the deadline aborts it.
      const aborts: number[] = [];
      mockFetchWithTimeout.mockImplementation(
        (url: string, _timeoutMs: number, _ctx: unknown, init?: RequestInit) =>
          paramsOf(url, init).get('pageSize') === '1'
            ? hangUntilAborted(init, () => aborts.push(elapsed()))
            : Promise.reject(httpErrorRejection(503, JsonRpcErrorCode.ServiceUnavailable, 'down')),
      );

      const settled = settle(
        makeService({ maxRetries: 3 }).search({ query: 'malaria', pageSize: 10, ...input }),
      );
      await vi.advanceTimersByTimeAsync(DEADLINE_MS);

      expect(await settled).toMatchObject({
        settledAt: DEADLINE_MS,
        error: deadlineExceeded('search'),
      });
      expect(mockFetchWithTimeout).toHaveBeenCalledTimes(2);
      expect(sentRoutes().map((route) => route.split(' ')[0])).toEqual([method, method]);
      expect(aborts).toEqual([DEADLINE_MS]);
    },
  );

  it('rejects with the caller’s own reason when it aborts a request in flight', async () => {
    hangEveryRequest();
    const controller = new AbortController();
    const reason = new Error('caller went away');

    const call = makeService({ maxRetries: 3 }).search({ query: 'a', signal: controller.signal });
    const outcome = expect(call).rejects.toBe(reason);
    await vi.advanceTimersByTimeAsync(5_000);
    controller.abort(reason);
    await outcome;

    expect(mockFetchWithTimeout).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('takes its deadline from EUROPEPMC_TOTAL_DEADLINE_MS', async () => {
    vi.stubEnv('EUROPEPMC_ENABLED', 'true');
    vi.stubEnv('EUROPEPMC_TOTAL_DEADLINE_MS', '5000');
    vi.resetModules();
    const mod = await import('@/services/europe-pmc/europe-pmc-service.js');
    mod.initEuropePmcService();
    hangEveryRequest();

    const settled = settle((mod.getEuropePmcService() as Service).search({ query: 'a' }));
    await vi.advanceTimersByTimeAsync(5_000);

    expect(await settled).toMatchObject({
      settledAt: 5_000,
      error: deadlineExceeded('search', 5_000),
    });
  });

  /**
   * A tool call hands every Europe PMC call it makes the deadline it started, and
   * each call runs under whichever bound ends first: the time that deadline has
   * left, or Europe PMC's own. An expiry of the tool call's deadline reports that
   * deadline's full length as `deadlineMs`. Each deadline here belongs to a 50 s
   * tool call that has already run part of its time. (#310)
   */
  describe('under the tool call’s deadline (#310)', () => {
    const CALL_TOTAL_MS = 50_000;

    /** A 50 s tool call's deadline with `leftMs` still to run. */
    const callDeadline = (leftMs: number): CallDeadline => ({
      expiresAt: Date.now() + leftMs,
      totalMs: CALL_TOTAL_MS,
    });

    it.each([
      [
        'search',
        'search',
        (s: Service, deadline: CallDeadline) =>
          s.search({ query: 'malaria', pageSize: 1, deadline }),
      ],
      [
        'fetchRecords',
        'search',
        (s: Service, deadline: CallDeadline) =>
          s.fetchRecords([{ source: 'MED', epmcId: '9500320' }], undefined, deadline),
      ],
      [
        'fullTextXml',
        'fullTextXml(PMC8371605)',
        (s: Service, deadline: CallDeadline) =>
          s.fullTextXml('PMC8371605', 'PMC', undefined, deadline),
      ],
      [
        'bookXml',
        'bookXml(28613623)',
        (s: Service, deadline: CallDeadline) => s.bookXml('28613623', 'MED', undefined, deadline),
      ],
      [
        'citations',
        'citations(9500320)',
        (s: Service, deadline: CallDeadline) => s.citations('9500320', 25, 1, undefined, deadline),
      ],
      [
        'references',
        'references(9500320)',
        (s: Service, deadline: CallDeadline) => s.references('9500320', 25, 1, undefined, deadline),
      ],
    ] as const)(
      'ends a %s at the tool call’s deadline when it has less time left than Europe PMC’s, aborting the request in flight then',
      async (_call, label, call) => {
        // The real `fetchWithTimeout`, so every request also runs its own 20 s timeout.
        mockFetchWithTimeout.mockImplementation(realFetchWithTimeout);
        const starts: number[] = [];
        const aborts: number[] = [];
        vi.spyOn(globalThis, 'fetch').mockImplementation((_url, init) => {
          starts.push(elapsed());
          return hangUntilAborted(init, () => aborts.push(elapsed()));
        });

        const settled = settle(call(makeService({ maxRetries: 3 }), callDeadline(30_000)));
        await vi.advanceTimersByTimeAsync(DEADLINE_MS);

        expect(await settled).toMatchObject({
          settledAt: 30_000,
          error: deadlineExceeded(label, CALL_TOTAL_MS),
        });
        // The first request runs out its own 20 s timeout and backs off 1 s; the
        // second is aborted at 30 s, when the tool call has no time left, well
        // before Europe PMC's own 45 s deadline.
        expect(starts).toEqual([0, 21_000]);
        expect(aborts).toEqual([20_000, 30_000]);
        expect(vi.getTimerCount()).toBe(0);
      },
    );

    it('ends a call in a backoff sleep that the tool call’s deadline cuts short', async () => {
      // After 503s at 0, 1 and 3 s, the 4 s wait ends on the instant the tool call
      // runs out, 7 s in; the deadline's timer was armed first and fires first.
      const starts: number[] = [];
      mockFetchWithTimeout.mockImplementation(() => {
        starts.push(elapsed());
        return Promise.reject(httpErrorRejection(503, JsonRpcErrorCode.ServiceUnavailable, 'down'));
      });

      const settled = settle(
        makeService({ maxRetries: 3 }).search({ query: 'a', deadline: callDeadline(7_000) }),
      );
      await vi.advanceTimersByTimeAsync(20_000);

      expect(await settled).toMatchObject({
        settledAt: 7_000,
        error: deadlineExceeded('search', CALL_TOTAL_MS),
      });
      expect(starts).toEqual([0, 1_000, 3_000]);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('ends a call at Europe PMC’s own deadline when that is shorter than the time left, reporting its own length', async () => {
      hangEveryRequest();

      const settled = settle(
        makeService({ maxRetries: 3, totalDeadlineMs: 5_000 }).search({
          query: 'a',
          deadline: callDeadline(30_000),
        }),
      );
      await vi.advanceTimersByTimeAsync(30_000);

      expect(await settled).toMatchObject({
        settledAt: 5_000,
        error: deadlineExceeded('search', 5_000),
      });
    });

    it.each([0, 1])(
      'sends nothing and arms no timer when the tool call has %i ms left',
      async (leftMs) => {
        hangEveryRequest();

        const settled = settle(
          makeService({ maxRetries: 3 }).search({ query: 'a', deadline: callDeadline(leftMs) }),
        );
        await vi.advanceTimersByTimeAsync(0);

        expect(mockFetchWithTimeout).not.toHaveBeenCalled();
        expect(vi.getTimerCount()).toBe(0);
        expect(await settled).toMatchObject({
          settledAt: 0,
          error: deadlineExceeded('search', CALL_TOTAL_MS),
        });
      },
    );

    it('rethrows the caller’s own reason when its signal aborted before a call on a spent deadline', async () => {
      hangEveryRequest();
      const controller = new AbortController();
      const reason = new Error('caller went away');
      controller.abort(reason);

      const call = makeService({ maxRetries: 3 }).search({
        query: 'a',
        signal: controller.signal,
        deadline: callDeadline(0),
      });

      await expect(call).rejects.toBe(reason);
      expect(mockFetchWithTimeout).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    });

    it('rejects with the caller’s own reason when it aborts a request in flight under the tool call’s deadline', async () => {
      hangEveryRequest();
      const controller = new AbortController();
      const reason = new Error('caller went away');

      const call = makeService({ maxRetries: 3 }).search({
        query: 'a',
        signal: controller.signal,
        deadline: callDeadline(30_000),
      });
      const outcome = expect(call).rejects.toBe(reason);
      await vi.advanceTimersByTimeAsync(5_000);
      controller.abort(reason);
      await outcome;

      expect(mockFetchWithTimeout).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    });

    it.each([
      ['a caller cursor (#180)', { cursorMark: 'abc' }],
      ['an undocumented sort (#239)', { sort: 'BOGUS desc' }],
    ])(
      'cuts the first-page probe for %s at the instant the tool call runs out',
      async (_suspect, input) => {
        // The search draws HTTP 503, which sends a probe of the first page (`pageSize`
        // 1) under the same deadline; the probe never answers.
        const aborts: number[] = [];
        mockFetchWithTimeout.mockImplementation(
          (url: string, _timeoutMs: number, _ctx: unknown, init?: RequestInit) =>
            paramsOf(url, init).get('pageSize') === '1'
              ? hangUntilAborted(init, () => aborts.push(elapsed()))
              : Promise.reject(
                  httpErrorRejection(503, JsonRpcErrorCode.ServiceUnavailable, 'down'),
                ),
        );

        const settled = settle(
          makeService({ maxRetries: 3 }).search({
            query: 'malaria',
            pageSize: 10,
            ...input,
            deadline: callDeadline(30_000),
          }),
        );
        await vi.advanceTimersByTimeAsync(DEADLINE_MS);

        expect(await settled).toMatchObject({
          settledAt: 30_000,
          error: deadlineExceeded('search', CALL_TOTAL_MS),
        });
        expect(mockFetchWithTimeout).toHaveBeenCalledTimes(2);
        expect(aborts).toEqual([30_000]);
      },
    );
  });
});

describe('EuropePmcService.fetchRecords', () => {
  beforeEach(() => {
    mockFetchWithTimeout.mockReset();
  });

  /** Query as it reaches the wire, URL-decoded out of the request URL. */
  const sentQuery = () =>
    new URL(String(mockFetchWithTimeout.mock.calls[0]?.[0])).searchParams.get('query');

  it('OR-joins one unquoted EXT_ID/SRC clause per ref into a single request', async () => {
    mockFetchWithTimeout.mockResolvedValue(
      jsonResponse({
        hitCount: 2,
        resultList: {
          result: [
            { id: 'KR20120031038', source: 'PAT', abstractText: 'long patent abstract' },
            { id: 'IND609436151', source: 'AGR' },
          ],
        },
      }),
    );
    const service = makeService();
    const hits = await service.fetchRecords([
      { source: 'PAT', epmcId: 'KR20120031038' },
      { source: 'AGR', epmcId: 'IND609436151' },
    ]);

    expect(mockFetchWithTimeout).toHaveBeenCalledTimes(1);
    // Quoting the identifier or the SRC value makes Europe PMC match nothing.
    expect(sentQuery()).toBe(
      '(EXT_ID:KR20120031038 AND SRC:PAT) OR (EXT_ID:IND609436151 AND SRC:AGR)',
    );
    expect(hits.map((h) => h.id)).toEqual(['KR20120031038', 'IND609436151']);
    expect(hits[0]?.abstractText).toBe('long patent abstract');
  });

  it('requests core results sized to the batch and adds no source filter clause', async () => {
    mockFetchWithTimeout.mockResolvedValue(
      jsonResponse({ hitCount: 0, resultList: { result: [] } }),
    );
    const service = makeService();
    await service.fetchRecords([{ source: 'PPR', epmcId: 'PPR1283828' }]);

    const url = new URL(String(mockFetchWithTimeout.mock.calls[0]?.[0]));
    expect(url.searchParams.get('resultType')).toBe('core');
    expect(url.searchParams.get('pageSize')).toBe('1');
    expect(sentQuery()).toBe('(EXT_ID:PPR1283828 AND SRC:PPR)');
  });

  it('ORs a bare PMCID clause into a PMC ref so a PubMed-indexed article resolves (#94)', async () => {
    // EPMC's PMC corpus holds only articles it has no PubMed record for. Once an
    // article is indexed in PubMed its canonical record moves to MED and carries
    // the PMCID as a field, so `EXT_ID:PMC8371605 AND SRC:PMC` matches nothing.
    mockFetchWithTimeout.mockResolvedValue(
      jsonResponse({
        hitCount: 1,
        resultList: { result: [{ id: '34265844', source: 'MED', pmcid: 'PMC8371605' }] },
      }),
    );
    const service = makeService();
    const hits = await service.fetchRecords([{ source: 'PMC', epmcId: 'PMC8371605' }]);

    expect(sentQuery()).toBe('(EXT_ID:PMC8371605 AND SRC:PMC) OR (PMCID:PMC8371605)');
    expect(hits[0]?.source).toBe('MED');
    expect(hits[0]?.pmcid).toBe('PMC8371605');
  });

  it('keeps serving PMC-only records through the same OR-ed clause (#94)', async () => {
    mockFetchWithTimeout.mockResolvedValue(
      jsonResponse({
        hitCount: 1,
        resultList: { result: [{ id: 'PMC13294766', source: 'PMC' }] },
      }),
    );
    const service = makeService();
    const hits = await service.fetchRecords([{ source: 'PMC', epmcId: 'PMC13294766' }]);
    expect(hits[0]?.id).toBe('PMC13294766');
    expect(hits[0]?.source).toBe('PMC');
  });

  it('adds the PMCID clause only for PMC refs, mixing sources in one query (#94)', async () => {
    mockFetchWithTimeout.mockResolvedValue(
      jsonResponse({ hitCount: 0, resultList: { result: [] } }),
    );
    const service = makeService();
    await service.fetchRecords([
      { source: 'MED', epmcId: '36449413' },
      { source: 'PMC', epmcId: 'PMC8371605' },
      { source: 'PPR', epmcId: 'PPR1283828' },
    ]);

    expect(sentQuery()).toBe(
      '(EXT_ID:36449413 AND SRC:MED) OR (EXT_ID:PMC8371605 AND SRC:PMC) OR (PMCID:PMC8371605) OR (EXT_ID:PPR1283828 AND SRC:PPR)',
    );
  });

  it('returns only what Europe PMC resolved, leaving misses to the caller', async () => {
    mockFetchWithTimeout.mockResolvedValue(
      jsonResponse({ hitCount: 1, resultList: { result: { id: 'PPR1283828', source: 'PPR' } } }),
    );
    const service = makeService();
    const hits = await service.fetchRecords([
      { source: 'PPR', epmcId: 'PPR1283828' },
      { source: 'AGR', epmcId: 'IND000000000' },
    ]);
    expect(hits).toHaveLength(1);
    expect(hits[0]?.id).toBe('PPR1283828');
  });
});

describe('EuropePmcService.fullTextXml', () => {
  beforeEach(() => {
    mockFetchWithTimeout.mockReset();
  });

  it('returns `found` with raw XML on 200', async () => {
    mockFetchWithTimeout.mockResolvedValue(
      xmlResponse('<?xml version="1.0"?><article><body>hi</body></article>'),
    );
    const service = makeService();
    const result = await service.fullTextXml('PPR1', 'PPR');
    expect(result).toEqual({
      kind: 'found',
      xml: '<?xml version="1.0"?><article><body>hi</body></article>',
      epmcId: 'PPR1',
      source: 'PPR',
    });
  });

  it('returns `not-available` for 404', async () => {
    mockFetchWithTimeout.mockRejectedValue(
      httpErrorRejection(404, JsonRpcErrorCode.NotFound, 'nope'),
    );
    const service = makeService();
    const result = await service.fullTextXml('PPR404', 'PPR');
    expect(result.kind).toBe('not-available');
  });

  it('returns `not-available` for an empty 200 body (issue safety net)', async () => {
    mockFetchWithTimeout.mockResolvedValue(xmlResponse('   '));
    const service = makeService();
    const result = await service.fullTextXml('EMPTY1', 'PMC');
    expect(result.kind).toBe('not-available');
  });

  it('throws ServiceUnavailable on 5xx', async () => {
    mockFetchWithTimeout.mockRejectedValue(
      httpErrorRejection(503, JsonRpcErrorCode.ServiceUnavailable, 'down'),
    );
    const service = makeService();
    await expect(service.fullTextXml('X', 'PMC')).rejects.toMatchObject(UNREACHABLE_AFTER_ONE_503);
  });

  it('never gives a search 404 the fullTextXML `not-available` treatment', async () => {
    // The 404 → `not-available` conversion is scoped to fullTextXml (#90). A
    // failed search is not "no record" — it is an outage, surfaced as
    // `europepmc_unreachable` rather than a bare NotFound. (#152)
    mockFetchWithTimeout.mockRejectedValue(
      httpErrorRejection(404, JsonRpcErrorCode.NotFound, 'nope'),
    );
    const service = makeService();
    // No retries configured: one attempt, reported in the singular.
    await expect(service.search({ query: 'foo' })).rejects.toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      message: expect.stringMatching(/Status: 404.*\(failed after 1 attempt\)$/),
      data: { reason: 'europepmc_unreachable', attempts: 1 },
    });
  });

  it('uses the single-id URL pattern, not source/id', async () => {
    mockFetchWithTimeout.mockResolvedValue(xmlResponse('<article/>'));
    const service = makeService();
    await service.fullTextXml('PPR123', 'PPR');
    const url = mockFetchWithTimeout.mock.calls[0]?.[0] as string;
    expect(url).toMatch(/\/PPR123\/fullTextXML$/);
    expect(url).not.toContain('/PPR/PPR123/');
  });
});

describe('EuropePmcService.bookXml (#382)', () => {
  const CHAPTER = '<book-part-wrapper><book-part book-part-type="chapter"/></book-part-wrapper>';
  /** Europe PMC's own body for an HTTP 500 on this endpoint. */
  const HTTP_500 =
    '{"timestamp":"2026-12-28T16:13:37.537+00:00","status":500,"error":"Internal Server Error","path":"/europepmc/webservices/rest/30234940/bookXML"}';

  beforeEach(() => {
    mockFetchWithTimeout.mockReset();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('requests the record by its own id and returns the body as sent', async () => {
    mockFetchWithTimeout.mockResolvedValue(xmlResponse(CHAPTER));

    expect(await makeService().bookXml('28613623', 'MED')).toEqual({
      kind: 'found',
      xml: CHAPTER,
      epmcId: '28613623',
      source: 'MED',
    });
    expect(sentRoutes()).toEqual([`GET ${EPMC_REST}/28613623/bookXML`]);
  });

  it('returns `not-available` for a 404 alone, without retrying', async () => {
    mockFetchWithTimeout.mockRejectedValue(
      httpErrorRejection(404, JsonRpcErrorCode.NotFound, 'nope'),
    );

    expect(await makeService({ maxRetries: 3 }).bookXml('1', 'MED')).toEqual({
      kind: 'not-available',
      reason: 'EPMC has no bookXML for this record',
    });
    expect(mockFetchWithTimeout).toHaveBeenCalledTimes(1);
  });

  it('hands an empty 200 body on, so its parse fails rather than reading as no text', async () => {
    mockFetchWithTimeout.mockResolvedValue(xmlResponse(' '));
    const service = makeService();

    const result = await service.bookXml('28613623', 'MED');

    expect(result).toMatchObject({ kind: 'found', xml: ' ' });
    expect(() => service.parseBookXml(' ')).toThrowError(/invalid XML from Europe PMC/i);
  });

  it('retries an HTTP 500 and returns what the next attempt gets', async () => {
    vi.useFakeTimers();
    mockFetchWithTimeout.mockImplementation(realFetchWithTimeout);
    const fetched = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(HTTP_500, { status: 500 }))
      .mockResolvedValueOnce(xmlResponse(CHAPTER));

    const call = makeService({ maxRetries: 3 }).bookXml('30234940', 'MED');
    await vi.runAllTimersAsync();

    expect(await call).toMatchObject({ kind: 'found', xml: CHAPTER });
    expect(fetched).toHaveBeenCalledTimes(2);
  });

  it('fails an HTTP 500 that every attempt draws', async () => {
    vi.useFakeTimers();
    mockFetchWithTimeout.mockImplementation(realFetchWithTimeout);
    const fetched = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async () => new Response(HTTP_500, { status: 500 }));

    const failure = expect(
      makeService({ maxRetries: 3 }).bookXml('30234940', 'MED'),
    ).rejects.toThrowError(/Status: 500 \(failed after 4 attempts\)$/);
    await vi.runAllTimersAsync();

    await failure;
    expect(fetched).toHaveBeenCalledTimes(4);
  });
});

describe('EuropePmcService.parseBookXml (#382)', () => {
  /** Europe PMC's answer, under HTTP 200, for a record it holds no text for. */
  const REFUSAL =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><ns4:fullTextXMLBean xmlns:ns4="http://webservice.cdb.ebi.ac.uk/"><fullTextXML><message>Article is not either Open Access article or a valid NBK/PM ID</message></fullTextXML></ns4:fullTextXMLBean>';

  it.each([
    [
      'book-part-wrapper',
      '<?xml version="1.0"?><!DOCTYPE book-part-wrapper PUBLIC "-//NLM//DTD BITS Book Interchange DTD v2.0 20151225//EN" "BITS-book2.dtd"><book-part-wrapper><book-part/></book-part-wrapper>',
    ],
    ['book-part', '<?xml version="1.0"?><book-part book-part-type="chapter"><body/></book-part>'],
  ])('returns the <%s> root of a book', (root, xml) => {
    expect(makeService().parseBookXml(xml)).toHaveProperty(root);
  });

  it('returns nothing for the refusal Europe PMC sends in its place', () => {
    expect(makeService().parseBookXml(REFUSAL)).toBeUndefined();
  });

  it.each([
    ['a body cut short', '<book-part-wrapper><book-part>', /invalid XML from Europe PMC/i],
    ['an empty body', '', /invalid XML from Europe PMC/i],
    ['JSON', '{"message":"x"}', /invalid XML from Europe PMC/i],
    [
      'a web page',
      '<html><body><p>Down for maintenance</p></body></html>',
      /neither a book nor a refusal/,
    ],
    ['an article', '<article><body/></article>', /neither a book nor a refusal/],
  ])('fails on %s, which says nothing about the record', (_label, body, message) => {
    const parse = () => makeService().parseBookXml(body);

    expect(parse).toThrowError(message);
    expect(parse).toThrowError(
      expect.objectContaining({
        code: JsonRpcErrorCode.SerializationError,
        data: expect.objectContaining({ reason: 'europepmc_invalid_response' }),
      }),
    );
  });
});

describe('EuropePmcService.parseFullTextXml', () => {
  it('parses well-formed JATS into an article JatsNode', () => {
    const service = makeService();
    const xml = `<?xml version="1.0"?>
<article article-type="research-article">
  <front><article-meta><title-group><article-title>Hi</article-title></title-group></article-meta></front>
  <body><sec><title>Intro</title><p>Body</p></sec></body>
</article>`;
    const node = service.parseFullTextXml(xml);
    if (!node) throw new Error('expected an <article> node');
    expect(parsePmcArticle(node)).toMatchObject({
      title: 'Hi',
      sections: [{ title: 'Intro', text: 'Body' }],
    });
  });

  it('returns undefined when the body has no <article>', () => {
    const service = makeService();
    const xml = `<?xml version="1.0"?><wrapper><note>nothing here</note></wrapper>`;
    const node = service.parseFullTextXml(xml);
    expect(node).toBeUndefined();
  });

  it('throws SerializationError on malformed XML', () => {
    const service = makeService();
    expect(() => service.parseFullTextXml('<article><body>')).toThrowError(
      /invalid XML from Europe PMC/i,
    );
  });

  /**
   * The EPMC parser once ran with `parseTagValue: true` while the NCBI ordered
   * parser ran with it off, so the same article rendered different citation
   * strings depending on which upstream served it. These pin the configs to a
   * single shared definition. (#127)
   */
  describe('bibliographic tokens are verbatim (regression #127)', () => {
    const parse = (xml: string) => {
      const node = makeService().parseFullTextXml(xml);
      if (!node) throw new Error('expected an <article> node');
      return parsePmcArticle(node);
    };

    /** `extractJournal` needs a `<journal-meta>` before it reports any field. */
    const withJournal = (articleMetaInner: string) =>
      `<article><front>` +
      `<journal-meta><journal-title-group><journal-title>J Test</journal-title></journal-title-group></journal-meta>` +
      `<article-meta>${articleMetaInner}</article-meta>` +
      `</front></article>`;

    it('keeps a page range with a decimal-looking suffix verbatim', () => {
      const article = parse(withJournal('<fpage>4002.e26</fpage>'));
      expect(article.journal?.pages).toBe('4002.e26');
    });

    it('keeps a zero-padded inline token verbatim', () => {
      const article = parse(
        `<article><body><sec><title>Results</title><p>Agent <bold>007</bold> reporting.</p></sec></body></article>`,
      );
      expect(article.sections[0]?.text).toBe('Agent 007 reporting.');
    });

    it('still renders a genuinely numeric field as its source string', () => {
      const article = parse(withJournal('<volume>186</volume>'));
      expect(article.journal?.volume).toBe('186');
    });

    it('keeps a reference label’s trailing period', () => {
      // PMC12973387's six reference labels are `1.`–`6.`; coercion dropped the
      // period and rendered them `1`–`6`.
      const article = parse(
        `<article><back><ref-list><ref id="bib1"><label>1.</label>` +
          `<mixed-citation>Nybakken JW. Marine Biology. 2001.</mixed-citation></ref></ref-list></back></article>`,
      );
      expect(article.references?.[0]?.label).toBe('1.');
    });
  });

  /**
   * Europe PMC's `fullTextXML` feeds the same `parsePmcArticle`, so a cell or
   * footer that breaks lines in the JATS reads the same as on the PMC tier.
   * The fixture is PMC11519154's Table 1, as Europe PMC serves it. (#185)
   */
  it('keeps the line structure of table cells and footnotes (PMC11519154)', () => {
    const node = makeService().parseFullTextXml(
      `<?xml version="1.0" encoding="UTF-8"?>
<article><front><article-meta><article-id pub-id-type="pmcid">PMC11519154</article-id></article-meta></front><body><sec><title>Results</title>
<table-wrap id="Tab1" position="float" orientation="portrait"><label>Table\u00a01</label><caption><p>Participant characteristics</p></caption><table frame="hsides" rules="groups"><thead><tr><th align="left" colspan="1" rowspan="1"/><th align="left" colspan="1" rowspan="1">DR-group<break/>(<italic toggle="yes">n</italic>\u2009=\u200946)</th><th align="left" colspan="1" rowspan="1">DM-group<break/>(<italic toggle="yes">n</italic>\u2009=\u200953)</th></tr></thead>
<tbody><tr><td align="left" colspan="1" rowspan="1">\u00a0\u00a0Sex (male:female)</td><td align="left" colspan="1" rowspan="1">19:27</td><td align="left" colspan="1" rowspan="1">0.108<sup>a</sup></td></tr></tbody></table>
<table-wrap-foot><p><sup>a</sup>Fisher’s exact test</p><p><sup>b</sup>Mann–Whitney test</p></table-wrap-foot></table-wrap></sec></body></article>`,
    );
    if (!node) throw new Error('expected an <article> node');
    const table = parsePmcArticle(node).tables?.[0];
    expect(table?.rows).toEqual([
      ['', 'DR-group\n(n = 46)', 'DM-group\n(n = 53)'],
      ['Sex (male:female)', '19:27', '0.108a'],
    ]);
    // Two <p>s, two lines; each marker is an inline <sup>, so it stays attached.
    expect(table?.footnotes).toBe('aFisher’s exact test\nbMann–Whitney test');
  });

  /**
   * The Europe PMC tier feeds the same article reader as PMC EFetch, so the
   * invisible characters a deposit carries inside words go before parsing here
   * too. U+200C, U+200D and U+2060 stay. (#224)
   */
  it('drops U+FEFF, soft hyphens and zero width spaces before parsing', () => {
    const node = makeService().parseFullTextXml(
      '<?xml version="1.0" encoding="UTF-8"?>\n<article><body><sec><title>Results</title>' +
        '<p>hepatopulmonary s\uFEFFyndrome\uFEFF; employ\u00ADment at 30 kg/m\u200B\u200B<sup>2</sup>; ' +
        'bleeding \uFEFFincreased; a\u200Cb c\u200Dd e\u2060f</p></sec></body>' +
        '<back><ref-list><ref id="R10"><mixed-citation>J Hepatol. 2024;79:1180\uFEFF–1211.</mixed-citation></ref></ref-list></back></article>',
    );
    if (!node) throw new Error('expected an <article> node');
    const article = parsePmcArticle(node);
    expect(article.sections[0]?.text).toBe(
      'hepatopulmonary syndrome; employment at 30 kg/m2; bleeding increased; a\u200Cb c\u200Dd e\u2060f',
    );
    expect(article.references?.[0]?.citation).toBe('J Hepatol. 2024;79:1180–1211.');
  });
});

describe('EuropePmcService.citations', () => {
  beforeEach(() => {
    mockFetchWithTimeout.mockReset();
  });

  it('extracts PMIDs from a citations response (MED id is the PMID)', async () => {
    // Live EPMC shape: records carry `id` + `source`, NOT a `pmid` field; for a
    // MED-source record the `id` IS the PubMed ID. A PPR (preprint) is dropped.
    mockFetchWithTimeout.mockResolvedValue(
      jsonResponse({
        hitCount: 3,
        citationList: {
          citation: [
            { id: '10001', source: 'MED', citationType: 'journal article', title: 'Citing A' },
            { id: '10002', source: 'MED', title: 'Citing B' },
            { id: 'PPR123', source: 'PPR', title: 'Preprint, no PubMed PMID' },
          ],
        },
      }),
    );

    const service = makeService();
    const result = await service.citations('31295471', 10, 1);

    expect(result.pmids).toEqual(['10001', '10002']);
    // The page covered the whole result set, so the total is the PMID-addressable
    // count, not the raw hitCount that also counts the dropped PPR row (#101).
    expect(result.totalCount).toBe(2);
    expect(result.droppedNoPmid).toBe(1);
  });

  it('drops records with no PMID (non-MED sources)', async () => {
    mockFetchWithTimeout.mockResolvedValue(
      jsonResponse({
        hitCount: 2,
        citationList: {
          citation: [
            { id: 'PAT1', source: 'PAT' },
            { id: 'AGR1', source: 'AGR' },
          ],
        },
      }),
    );
    const service = makeService();
    const result = await service.citations('12345', 10, 1);
    expect(result.pmids).toEqual([]);
    // Whole set fetched, every row dropped → nothing is PMID-addressable (#101).
    expect(result.totalCount).toBe(0);
    expect(result.droppedNoPmid).toBe(2);
  });

  it('keeps Europe PMC hitCount as the total when the page is a slice of a larger set (#101)', async () => {
    mockFetchWithTimeout.mockResolvedValue(
      jsonResponse({
        hitCount: 940,
        citationList: {
          citation: [
            { id: '10001', source: 'MED' },
            { id: 'PPR9', source: 'PPR' },
          ],
        },
      }),
    );
    const service = makeService();
    const result = await service.citations('12345', 2, 1);
    expect(result.pmids).toEqual(['10001']);
    expect(result.totalCount).toBe(940);
    expect(result.droppedNoPmid).toBe(1);
  });

  it('throws a typed input error when Europe PMC rejects the request via errMsg (#101)', async () => {
    // Reachable once pageSize can reach Europe PMC's 1000-row ceiling: 1001 is
    // rejected with a structured errMsg envelope under HTTP 200.
    mockFetchWithTimeout.mockResolvedValue(
      jsonResponse({
        errCode: 20,
        errMsg: 'pageSize must be between 1 and 1000',
      }),
    );
    const service = makeService();
    await expect(service.citations('12345', 1001, 1)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: {
        reason: 'europepmc_invalid_input',
        retryable: false,
        epmcErrCode: 20,
        epmcErrMsg: 'pageSize must be between 1 and 1000',
        recovery: { hint: expect.stringContaining('pageSize must be between 1 and 1000') },
      },
    });
  });

  it('returns empty result for sparse/empty payload', async () => {
    mockFetchWithTimeout.mockResolvedValue(
      jsonResponse({ hitCount: 0, citationList: { citation: [] } }),
    );
    const service = makeService();
    const result = await service.citations('12345', 10, 1);
    expect(result.pmids).toEqual([]);
    expect(result.totalCount).toBe(0);
  });

  it('handles missing citationList gracefully', async () => {
    mockFetchWithTimeout.mockResolvedValue(jsonResponse({ hitCount: 0 }));
    const service = makeService();
    const result = await service.citations('12345', 10, 1);
    expect(result.pmids).toEqual([]);
  });

  it('throws SerializationError on non-JSON response', async () => {
    mockFetchWithTimeout.mockResolvedValue(new Response('<html>error</html>', { status: 200 }));
    const service = makeService();
    await expect(service.citations('12345', 10, 1)).rejects.toMatchObject({
      data: { reason: 'europepmc_invalid_response' },
    });
  });

  it('throws ServiceUnavailable on 5xx', async () => {
    mockFetchWithTimeout.mockRejectedValue(
      httpErrorRejection(503, JsonRpcErrorCode.ServiceUnavailable, 'down'),
    );
    const service = makeService();
    await expect(service.citations('12345', 10, 1)).rejects.toMatchObject(
      UNREACHABLE_AFTER_ONE_503,
    );
  });
});

describe('EuropePmcService.references', () => {
  beforeEach(() => {
    mockFetchWithTimeout.mockReset();
  });

  it('extracts PMIDs from a references response (MED id is the PMID)', async () => {
    // Live EPMC shape: `id` + `source`, no `pmid` field; MED `id` is the PubMed ID.
    mockFetchWithTimeout.mockResolvedValue(
      jsonResponse({
        hitCount: 2,
        referenceList: {
          reference: [
            { id: '20001', source: 'MED', citationType: 'JOURNAL ARTICLE', title: 'Ref A' },
            { id: '20002', source: 'MED', title: 'Ref B' },
          ],
        },
      }),
    );

    const service = makeService();
    const result = await service.references('31295471', 10, 1);

    expect(result.pmids).toEqual(['20001', '20002']);
    expect(result.totalCount).toBe(2);
  });

  it('drops references without a PubMed PMID (non-MED sources)', async () => {
    mockFetchWithTimeout.mockResolvedValue(
      jsonResponse({
        hitCount: 3,
        referenceList: {
          reference: [
            { id: '30001', source: 'MED' },
            { id: 'PAT1', source: 'PAT' /* no PubMed PMID */ },
            { id: '30003', source: 'MED' },
          ],
        },
      }),
    );
    const service = makeService();
    const result = await service.references('12345', 10, 1);
    expect(result.pmids).toEqual(['30001', '30003']);
    // Whole set fetched: the total counts only the PMID-addressable rows (#101).
    expect(result.totalCount).toBe(2);
    expect(result.droppedNoPmid).toBe(1);
  });

  it('surfaces an errMsg envelope from the references endpoint as an input error (#101)', async () => {
    mockFetchWithTimeout.mockResolvedValue(
      jsonResponse({ errCode: 20, errMsg: 'pageSize must be between 1 and 1000' }),
    );
    const service = makeService();
    await expect(service.references('12345', 1001, 1)).rejects.toMatchObject({
      data: { reason: 'europepmc_invalid_input' },
    });
  });

  it('handles sparse/empty payload', async () => {
    mockFetchWithTimeout.mockResolvedValue(jsonResponse({}));
    const service = makeService();
    const result = await service.references('12345', 10, 1);
    expect(result.pmids).toEqual([]);
    expect(result.totalCount).toBe(0);
  });

  it('uses the correct /MED/{pmid}/references URL', async () => {
    mockFetchWithTimeout.mockResolvedValue(jsonResponse({ hitCount: 0, referenceList: {} }));
    const service = makeService();
    await service.references('31295471', 10, 2);
    const url = new URL(String(mockFetchWithTimeout.mock.calls[0]?.[0]));
    expect(url.pathname).toMatch(/\/MED\/31295471\/references$/);
    expect(Object.fromEntries(url.searchParams)).toEqual({
      page: '2',
      pageSize: '10',
      format: 'json',
    });
  });
});

/** A recorded Europe PMC body from `fixtures/`, verbatim. */
function recordedBody(name: string): string {
  return readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');
}

/** A 200 answer carrying `text` as its body, unaltered. */
function textResponse(text: string) {
  return new Response(text, { status: 200, headers: { 'content-type': 'application/json' } });
}

/**
 * Europe PMC bodies recorded on 2026-12-05 come through the boundary schema with
 * every hit and record they carried, and the two error envelopes keep their
 * classification; a body without the fields the tools read fails as
 * `europepmc_invalid_response`, unretried, its schema failure kept on the cause.
 * (#334)
 */
describe('Europe PMC response schemas (#334)', () => {
  beforeEach(() => mockFetchWithTimeout.mockReset());

  it.each([
    ['search-core-notices.json', 5, ['42382811', '39624286', '35536057', '31844417', '9500320']],
    ['search-core-pmc-lookup.json', 1, ['31844417']],
    ['search-core-single-no-id-entry.json', 1, ['42085213']],
    ['search-core-zero.json', 0, []],
    ['search-lite.json', 35989, ['42953981', '42550576', '42085213']],
  ])('passes every hit of the recorded search body %s through', async (name, hitCount, ids) => {
    const text = recordedBody(name);
    mockFetchWithTimeout.mockResolvedValue(textResponse(text));

    const result = await makeService().search({ query: 'recorded', pageSize: 100 });

    expect(result.hitCount).toBe(hitCount);
    expect(result.hits.map((h) => h.id)).toEqual(ids);
    // Every key of every hit, nested lists included, exactly as Europe PMC sent it.
    expect(result.hits).toEqual(JSON.parse(text).resultList.result);
  });

  it('keeps the recorded errMsg envelope a europepmc_invalid_input rejection', async () => {
    mockFetchWithTimeout.mockResolvedValue(textResponse(recordedBody('search-errmsg.json')));

    await expect(makeService().search({ query: 'x' })).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'europepmc_invalid_input', epmcErrCode: 404 },
    });
  });

  it('keeps the { version }-only envelope a transient europepmc_unreachable', async () => {
    mockFetchWithTimeout.mockResolvedValue(jsonResponse({ version: '6.9' }));

    await expect(makeService().search({ query: 'x' })).rejects.toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: { reason: 'europepmc_unreachable', attempts: 1 },
    });
  });

  it('reads a null hit count, echo, and result list as that envelope, never as zero hits', async () => {
    mockFetchWithTimeout.mockResolvedValue(
      jsonResponse({ version: '6.9', hitCount: null, request: null, resultList: null }),
    );

    await expect(makeService().search({ query: 'x' })).rejects.toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: { reason: 'europepmc_unreachable', attempts: 1 },
    });
  });

  it('counts the hits of a page whose hitCount is null, and ends a walk on a null cursor', async () => {
    mockFetchWithTimeout.mockResolvedValue(
      jsonResponse({
        hitCount: null,
        nextCursorMark: null,
        request: { queryString: null },
        resultList: { result: [{ id: '1', source: 'MED' }] },
      }),
    );

    const result = await makeService().search({ query: 'x', pageSize: 1 });

    expect(result).toMatchObject({ hitCount: 1, hits: [{ id: '1', source: 'MED' }] });
    expect(result.nextCursorMark).toBeUndefined();
    // A null echo reports the query sent, as a missing one does.
    expect(result.query).toBe('x');
  });

  it.each([
    [
      'citations',
      'citations.json',
      {
        hitCount: 2114,
        totalCount: 2114,
        droppedNoPmid: 5,
        pmids: [
          '43033435',
          '43021685',
          '42970566',
          '43009323',
          '42986679',
          '42932298',
          '42885248',
          '42858882',
          '42943437',
          '42647744',
          '42816606',
          '42808159',
          '42946718',
          '42944112',
          '42882955',
          '42910022',
          '42796769',
          '42766750',
          '42763534',
          '42864363',
        ],
      },
    ],
    [
      'references',
      'references.json',
      {
        hitCount: 12,
        totalCount: 12,
        droppedNoPmid: 0,
        pmids: [
          '22009675',
          '9705509',
          '22144687',
          '22139910',
          '8401577',
          '11217851',
          '23193264',
          '9254694',
          '20972220',
          '22139929',
          '21062814',
          '18440982',
        ],
      },
    ],
    [
      'citations',
      'citations-empty.json',
      { hitCount: 0, totalCount: 0, droppedNoPmid: 0, pmids: [] },
    ],
    [
      'references',
      'references-none.json',
      { hitCount: 0, totalCount: 0, droppedNoPmid: 0, pmids: [] },
    ],
  ] as const)('reads the recorded %s body %s as before', async (kind, name, expected) => {
    mockFetchWithTimeout.mockResolvedValue(textResponse(recordedBody(name)));

    const result = await makeService()[kind]('23193287', 25, 1);

    expect(result).toEqual(expected);
  });

  it('keeps the recorded links errMsg envelope a europepmc_invalid_input rejection', async () => {
    mockFetchWithTimeout.mockResolvedValue(textResponse(recordedBody('citations-errmsg.json')));

    await expect(makeService().citations('23193287', 1001, 1)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'europepmc_invalid_input', epmcErrCode: 404 },
    });
  });

  it('reads a links record sent as a lone object, and one with no id, as before', async () => {
    mockFetchWithTimeout.mockResolvedValue(
      jsonResponse({
        hitCount: 2,
        referenceList: { reference: { id: '8401577', source: 'MED', pubYear: 1993 } },
      }),
    );
    expect(await makeService().references('23193287', 25, 1)).toEqual({
      hitCount: 2,
      totalCount: 2,
      droppedNoPmid: 0,
      pmids: ['8401577'],
    });

    mockFetchWithTimeout.mockResolvedValue(
      jsonResponse({
        hitCount: 1,
        citationList: { citation: [{ source: 'MED', title: 'no id' }] },
      }),
    );
    expect(await makeService().citations('23193287', 25, 1)).toEqual({
      hitCount: 1,
      totalCount: 0,
      droppedNoPmid: 1,
      pmids: [],
    });
  });

  it.each([
    ['a null body', 'null'],
    [
      'a hit without an id',
      JSON.stringify({ hitCount: 1, resultList: { result: [{ source: 'MED', pmid: '1' }] } }),
    ],
    [
      'a hit without a source',
      JSON.stringify({ hitCount: 1, resultList: { result: { id: '1' } } }),
    ],
    [
      'a correction entry without a type',
      JSON.stringify({
        hitCount: 1,
        resultList: {
          result: [
            {
              id: '1',
              source: 'MED',
              commentCorrectionList: { commentCorrection: [{ source: 'MED', id: '2' }] },
            },
          ],
        },
      }),
    ],
  ])(
    'fails a search body that is %s as europepmc_invalid_response, unretried',
    async (_label, text) => {
      mockFetchWithTimeout.mockResolvedValue(textResponse(text));

      const err = (await makeService({ maxRetries: 2 })
        .search({ query: 'x' })
        .catch((e: unknown) => e)) as McpError;

      expect(err).toBeInstanceOf(McpError);
      expect(err.code).toBe(JsonRpcErrorCode.SerializationError);
      expect(err.data?.reason).toBe('europepmc_invalid_response');
      expect(err.message).toBe(
        'Europe PMC returned a search response without the fields its records need.',
      );
      expect(err.cause).toBeInstanceOf(z.ZodError);
      expect(mockFetchWithTimeout).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    ['a null body', 'null'],
    [
      'a record list that is a string',
      JSON.stringify({ hitCount: 1, citationList: { citation: 'oops' } }),
    ],
  ])('fails a citations body that is %s as europepmc_invalid_response', async (_label, text) => {
    mockFetchWithTimeout.mockResolvedValue(textResponse(text));

    const err = (await makeService({ maxRetries: 2 })
      .citations('23193287', 25, 1)
      .catch((e: unknown) => e)) as McpError;

    expect(err).toBeInstanceOf(McpError);
    expect(err.code).toBe(JsonRpcErrorCode.SerializationError);
    expect(err.data?.reason).toBe('europepmc_invalid_response');
    expect(err.message).toBe(
      'Europe PMC returned a citations response without the fields its records need.',
    );
    expect(err.cause).toBeInstanceOf(z.ZodError);
    expect(mockFetchWithTimeout).toHaveBeenCalledTimes(1);
  });
});

/**
 * A body that fails mid-stream with a rejection quoting the request URL whole, as Bun
 * 1.4 writes some of them, reaches the caller naming only the host: a search URL
 * carries the caller's query and the operator's contact email.
 */
describe('a body read failure keeps the request URL out of its message', () => {
  beforeEach(() => mockFetchWithTimeout.mockReset());

  const client = () => new EuropePmcApiClient({ email: 'ops@example.org', timeoutMs: 20000 });

  it.each([
    ['search', () => client().search({ query: 'asthma' })],
    ['fullTextXml', () => client().fullTextXml('PMC1')],
    ['bookXml', () => client().bookXml('28613623')],
    ['citations', () => client().citations('31295471', 10, 1)],
  ])('%s', async (_label, call) => {
    const url =
      'https://www.ebi.ac.uk/europepmc/webservices/rest/search?query=asthma&email=ops%40example.org';
    const rejection = Object.assign(new TypeError(`InvalidHTTPResponse fetching "${url}"`), {
      code: 'InvalidHTTPResponse',
      path: url,
    });
    const body = new ReadableStream({ start: (controller) => controller.error(rejection) });
    mockFetchWithTimeout.mockResolvedValue(new Response(body, { status: 200 }));

    const err = await call().catch((e: unknown) => e);

    // The same rejection, its classification unchanged; only its text is redacted.
    expect(err).toBe(rejection);
    expect((err as Error).message).toBe('InvalidHTTPResponse fetching "https://www.ebi.ac.uk/…?…"');
  });
});

describe('initEuropePmcService / getEuropePmcService', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it('leaves the service unset when EUROPEPMC_ENABLED=false', async () => {
    vi.stubEnv('EUROPEPMC_ENABLED', 'false');

    const mod = await import('@/services/europe-pmc/europe-pmc-service.js');
    mod.initEuropePmcService();
    expect(mod.getEuropePmcService()).toBeUndefined();
  });

  it('constructs the service when EUROPEPMC_ENABLED=true (default)', async () => {
    delete process.env.EUROPEPMC_ENABLED;

    const mod = await import('@/services/europe-pmc/europe-pmc-service.js');
    mod.initEuropePmcService();
    expect(mod.getEuropePmcService()).toBeInstanceOf(mod.EuropePmcService);
  });

  it('leaves the service unset when EUROPEPMC_ENABLED=0', async () => {
    vi.stubEnv('EUROPEPMC_ENABLED', '0');

    const mod = await import('@/services/europe-pmc/europe-pmc-service.js');
    mod.initEuropePmcService();
    expect(mod.getEuropePmcService()).toBeUndefined();
  });
});
