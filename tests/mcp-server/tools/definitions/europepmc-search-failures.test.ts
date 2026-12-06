/**
 * @fileoverview Regression for issues #152, #159, #175, #180, #239, #288, and
 * #289 at the tool surface. Runs `pubmed_europepmc_search` and
 * `pubmed_europepmc_fetch` through their contract boundary against the real
 * EuropePmcService, EuropePmcApiClient, and framework `fetchWithTimeout`, behind
 * a stubbed global `fetch`, and asserts both consumption paths —
 * `structuredContent` and `content[]` — for a `/search` HTTP failure and each
 * tool's outage recovery, Europe PMC's empty `{ version }` envelope, a sort it
 * refuses, the single-source query the search sends, and a 503 on a
 * caller-supplied `cursorMark` — and, on a served page, the preprint server and
 * version links Europe PMC sends (#328) and the retraction, erratum, and
 * expression-of-concern notices of the recorded bodies (#333).
 * @module tests/mcp-server/tools/definitions/europepmc-search-failures.test
 */

import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { sanitization } from '@cyanheads/mcp-ts-core/utils';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { EUROPEPMC_SERVICE_ERRORS } from '@/services/error-contracts.js';
import { readCommonMark, textBlocks } from '../../../_helpers.js';
import {
  LITE_BODY,
  MED9500320_NOTICES,
  MED31844417_NOTICES,
  MED35536057_NOTICES,
  MED39624286_NOTICES,
  MED42085213_NOTICES,
  MED42382811_NOTICES,
  NO_ID_BODY,
  NOTICES_BODY,
  PMC_LOOKUP_BODY,
  recordedSearchBody,
} from '../../../services/europe-pmc/_notice-fixtures.js';
import {
  MED43044327_CORE,
  MED43044327_LINK,
  MED43044327_LITE,
  PPR1367458_CORE,
  PPR1367458_LINK,
  PPR1367458_LITE,
} from '../../../services/europe-pmc/_preprint-fixtures.js';

vi.mock('@cyanheads/mcp-ts-core/utils', async () => {
  const actual = await vi.importActual<typeof import('@cyanheads/mcp-ts-core/utils')>(
    '@cyanheads/mcp-ts-core/utils',
  );
  return {
    ...actual,
    logger: { debug: vi.fn(), info: vi.fn(), notice: vi.fn(), warning: vi.fn(), error: vi.fn() },
  };
});

const MAX_RETRIES = 2;
const EXHAUSTED = MAX_RETRIES + 1;

/** Real service stack, zero start gap. Built lazily so the accessor mock can return it. */
let service: unknown;
vi.mock('@/services/europe-pmc/europe-pmc-service.js', async () => {
  const actual = await vi.importActual<
    typeof import('@/services/europe-pmc/europe-pmc-service.js')
  >('@/services/europe-pmc/europe-pmc-service.js');
  return { ...actual, getEuropePmcService: () => service };
});

const { EuropePmcApiClient } = await import('@/services/europe-pmc/api-client.js');
const { createEuropePmcRequestQueue } = await import('@/services/europe-pmc/request-queue.js');
const { EuropePmcService } = await import('@/services/europe-pmc/europe-pmc-service.js');
const { pubmedEuropepmcSearchTool } = await import(
  '@/mcp-server/tools/definitions/pubmed-europepmc-search.tool.js'
);
const { pubmedEuropepmcFetchTool } = await import(
  '@/mcp-server/tools/definitions/pubmed-europepmc-fetch.tool.js'
);

/** `pubmed_europepmc_search`'s outage recovery: it names the other search tool (#288). */
const SEARCH_UNREACHABLE_HINT =
  "Retry after a brief delay, or run the search through pubmed_search_articles, which covers the PubMed (`MED`) records in Europe PMC's index but not its preprints, patents, or Agricola records. Its query syntax differs: Europe PMC field tokens such as `AUTH:` do not carry over.";
/** `pubmed_europepmc_fetch`'s outage recovery: it names the tool that reads a `MED` record. */
const FETCH_UNREACHABLE_HINT =
  "Retry after a brief delay, or pass a `MED` record's `epmcId`, which is its PMID, to pubmed_fetch_articles in `pmids`. That tool reads PubMed only, so it does not reach `PMC`, `PPR`, `PAT`, or `AGR` records.";

/**
 * 300 OR-joined `TITLE_ABS` clauses, about 9 KB: a search past the 2,000-character
 * composed length at which it is POSTed, and past the URL length Europe PMC
 * accepts. (#321)
 */
const LONG_QUERY = Array.from({ length: 300 }, (_, i) => `TITLE_ABS:"term${i + 1} therapy"`).join(
  ' OR ',
);
const SEARCH_POST_URL = 'https://www.ebi.ac.uk/europepmc/webservices/rest/searchPOST';

type Reply = { status: number; body?: unknown; headers?: Record<string, string> };

const ENVELOPE: Reply = { status: 200, body: { version: '6.9' } };
const RESULTS: Reply = {
  status: 200,
  body: {
    version: '6.9',
    hitCount: 1,
    request: { queryString: 'CRISPR', cursorMark: '*' },
    resultList: { result: [{ id: '31295471', source: 'MED', pmid: '31295471', title: 'A' }] },
  },
};

let fetchSpy: ReturnType<typeof vi.spyOn>;
let setTimeoutSpy: ReturnType<typeof vi.spyOn>;

/** Stub global fetch with one reply per call; the last reply repeats. */
function stubFetch(replies: Reply[]) {
  let call = 0;
  fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(() => {
    const reply = replies[Math.min(call++, replies.length - 1)] as Reply;
    const body = reply.body === undefined ? '' : JSON.stringify(reply.body);
    return Promise.resolve(
      new Response(body, {
        status: reply.status,
        headers: { 'content-type': 'application/json', ...reply.headers },
      }),
    );
  });
}

type ErrorEnvelope = {
  code: number;
  message: string;
  data?: { reason?: string; retryAfter?: string; retryable?: boolean; recovery?: { hint: string } };
};

/**
 * The search parameters a request carried, whichever method sent them: the URL's
 * query on a GET, the form body on a POST. (#321)
 */
function paramsOf(input: unknown, init?: RequestInit): URLSearchParams {
  return init?.method === 'POST'
    ? new URLSearchParams(String(init.body))
    : new URL(String(input)).searchParams;
}

/** The parameters of each request the stubbed `fetch` received, in order. */
const sentParams = (): URLSearchParams[] =>
  fetchSpy.mock.calls.map((call: unknown[]) =>
    paramsOf(call[0], call[1] as RequestInit | undefined),
  );

/** The error envelope, and the `content[]` text as a CommonMark parse reads it back. */
function errorOf(result: Awaited<ReturnType<typeof runToolContract>>) {
  expect(result.isError).toBe(true);
  const error = (result.structuredContent as { error: ErrorEnvelope }).error;
  const [block] = textBlocks(result.content);
  return { error, text: readCommonMark(block?.text ?? '') };
}

/**
 * Each tool replaces only the `recovery` of the shared outage entries,
 * `europepmc_unreachable`, `europepmc_deadline_exceeded`, and
 * `europepmc_timed_out`, by mapping the array it spreads: code, `when`,
 * `retryable`, and `thrownBy` stay shared, and every other Europe PMC entry —
 * `europepmc_rate_limited` among them — is the shared one itself (#288, #305,
 * #315).
 */
type DeclaredErrors = readonly { reason: string; recovery: string }[];
const errorsOf = (definition: { errors?: DeclaredErrors }): DeclaredErrors =>
  definition.errors ?? [];
const OUTAGE_REASONS: readonly string[] = [
  'europepmc_unreachable',
  'europepmc_deadline_exceeded',
  'europepmc_timed_out',
];

/** The shared recovery of `europepmc_rate_limited`, which neither tool replaces. */
const RATE_LIMITED_HINT = EUROPEPMC_SERVICE_ERRORS.find(
  (e) => e.reason === 'europepmc_rate_limited',
)?.recovery;

describe.each([
  ['pubmed_europepmc_search', errorsOf(pubmedEuropepmcSearchTool), SEARCH_UNREACHABLE_HINT],
  ['pubmed_europepmc_fetch', errorsOf(pubmedEuropepmcFetchTool), FETCH_UNREACHABLE_HINT],
])('%s outage contract (#288)', (_name, errors, unreachableHint) => {
  it.each(OUTAGE_REASONS)('replaces only the recovery of %s', (reason) => {
    const shared = EUROPEPMC_SERVICE_ERRORS.find((e) => e.reason === reason);
    expect(shared).toBeDefined();
    const entries = errors.filter((e) => e.reason === reason);
    expect(entries).toHaveLength(1);
    const { recovery, ...rest } = entries[0] ?? { recovery: undefined };
    const { recovery: sharedRecovery, ...sharedRest } = shared ?? { recovery: undefined };
    expect(recovery).toBe(unreachableHint);
    expect(recovery).not.toBe(sharedRecovery);
    expect(rest).toEqual(sharedRest);
  });

  it('keeps every other shared Europe PMC entry as is', () => {
    for (const entry of EUROPEPMC_SERVICE_ERRORS.filter(
      (e) => !OUTAGE_REASONS.includes(e.reason),
    )) {
      expect(errors.filter((e) => e.reason === entry.reason)).toEqual([entry]);
      expect(errors).toContain(entry);
    }
  });
});

const search = (input: Record<string, unknown>) =>
  runToolContract(pubmedEuropepmcSearchTool, { query: 'CRISPR', ...input });
const fetchRecords = () =>
  runToolContract(pubmedEuropepmcFetchTool, {
    records: [{ source: 'MED', epmcId: '31295471' }],
  });

beforeEach(() => {
  service = new EuropePmcService(
    // Both above the setTimeout stub's pass-through ceiling, so the request timer and
    // Europe PMC's total deadline never fire.
    new EuropePmcApiClient({ timeoutMs: 60_000 }),
    createEuropePmcRequestQueue(0),
    MAX_RETRIES,
    60_000,
  );
  /**
   * Fire retry backoff at once; leave long timers unarmed: the request timeout,
   * Europe PMC's deadline, and the tool call's 50 s deadline, whose timer is armed
   * for what is left of it once the handler reaches Europe PMC — a few ms under 50 s.
   */
  setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
    fn: () => void,
    ms?: number,
  ) => {
    if (typeof ms !== 'number' || ms < 40_000) fn();
    return 0 as unknown as ReturnType<typeof setTimeout>;
  }) as unknown as typeof setTimeout);
});

afterEach(() => {
  fetchSpy?.mockRestore();
  setTimeoutSpy.mockRestore();
});

describe.each([
  ['pubmed_europepmc_search', () => search({}), SEARCH_UNREACHABLE_HINT],
  ['pubmed_europepmc_fetch', fetchRecords, FETCH_UNREACHABLE_HINT],
])('%s on a failing /search', (_name, run, unreachableHint) => {
  it('surfaces a persistent 404 as europepmc_unreachable on both paths (#152)', async () => {
    stubFetch([{ status: 404, body: 'Not Found' }]);
    const { error, text } = errorOf(await run());

    expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(error.data?.reason).toBe('europepmc_unreachable');
    expect(error.data?.recovery?.hint).toBe(unreachableHint);
    expect(error.message).toMatch(
      new RegExp(`Status: 404.*\\(failed after ${EXHAUSTED} attempts\\)$`),
    );
    expect(text).toContain(`Recovery: ${unreachableHint}`);
    expect(text).toContain('(reason europepmc_unreachable');
    expect(fetchSpy).toHaveBeenCalledTimes(EXHAUSTED);
  });

  it('surfaces a persistent 502 the same way (#152)', async () => {
    stubFetch([{ status: 502, body: 'Bad Gateway' }]);
    const { error, text } = errorOf(await run());

    expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(error.data?.reason).toBe('europepmc_unreachable');
    expect(text).toContain(`Recovery: ${unreachableHint}`);
    expect(fetchSpy).toHaveBeenCalledTimes(EXHAUSTED);
  });

  it('carries its own outage recovery on a persistent 503 (#288)', async () => {
    stubFetch([{ status: 503, body: { errCode: 503, errMsg: 'Search service is down.' } }]);
    const { error, text } = errorOf(await run());

    expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(error.data?.reason).toBe('europepmc_unreachable');
    expect(error.data?.recovery?.hint).toBe(unreachableHint);
    expect(error.data?.retryable).toBe(true);
    expect(error.message).toMatch(
      new RegExp(`Status: 503.*\\(failed after ${EXHAUSTED} attempts\\)$`),
    );
    expect(text).toBe(
      `Error: ${error.message}\n\nRecovery: ${unreachableHint}\n\n(reason europepmc_unreachable · retryable)`,
    );
    expect(fetchSpy).toHaveBeenCalledTimes(EXHAUSTED);
  });

  /**
   * A 429 keeps RateLimited and the `retryAfter` it named, and carries the shared
   * recovery — wait as long as `retryAfter` says — rather than this tool's outage
   * route, which says to retry after a brief delay. (#152, #315)
   */
  it('ends a persistent 429 as europepmc_rate_limited with its retryAfter on both paths', async () => {
    stubFetch([{ status: 429, headers: { 'retry-after': '5' } }]);
    const { error, text } = errorOf(await run());

    expect(error.code).toBe(JsonRpcErrorCode.RateLimited);
    expect(error.data?.retryAfter).toBe('5');
    expect(error.data?.reason).toBe('europepmc_rate_limited');
    expect(error.data?.recovery?.hint).toBe(RATE_LIMITED_HINT);
    expect(error.data?.retryable).toBe(true);
    expect(error.message).toMatch(
      new RegExp(`Status: 429.*\\(failed after ${EXHAUSTED} attempts\\)$`),
    );
    // The framework's closing line carries the wait too, as a code span.
    expect(text).toBe(
      `Error: ${error.message}\n\nRecovery: ${RATE_LIMITED_HINT}\n\n(reason europepmc_rate_limited · retryable · retry after ⟨code_inline:5⟩)`,
    );
    expect(text).not.toContain(unreachableHint);
    expect(fetchSpy).toHaveBeenCalledTimes(EXHAUSTED);
  });

  it('ends a persistent 504 as europepmc_timed_out with its outage recovery on both paths (#152, #315)', async () => {
    stubFetch([{ status: 504, body: 'Gateway Timeout' }]);
    const { error, text } = errorOf(await run());

    expect(error.code).toBe(JsonRpcErrorCode.Timeout);
    expect(error.message).toMatch(
      new RegExp(`Status: 504.*\\(failed after ${EXHAUSTED} attempts\\)$`),
    );
    expect(error.data?.reason).toBe('europepmc_timed_out');
    expect(error.data?.recovery?.hint).toBe(unreachableHint);
    expect(error.data?.retryable).toBe(true);
    expect(text).toBe(
      `Error: ${error.message}\n\nRecovery: ${unreachableHint}\n\n(reason europepmc_timed_out · retryable)`,
    );
    expect(text).not.toContain('europepmc_unreachable');
    expect(fetchSpy).toHaveBeenCalledTimes(EXHAUSTED);
  });

  it('ends a persistent empty envelope as europepmc_unreachable, naming no input (#159)', async () => {
    stubFetch([ENVELOPE]);
    const { error, text } = errorOf(await run());

    expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(error.data?.reason).toBe('europepmc_unreachable');
    expect(error.message).toMatch(new RegExp(`\\(failed after ${EXHAUSTED} attempts\\)$`));
    expect(error.message).not.toMatch(/sort|query|CRISPR|EXT_ID/i);
    expect(text).toContain(`Recovery: ${unreachableHint}`);
    expect(fetchSpy).toHaveBeenCalledTimes(EXHAUSTED);
  });

  it('returns records when an envelope clears on the next attempt (#159)', async () => {
    stubFetch([ENVELOPE, RESULTS]);
    const result = await run();

    expect(result.isError).toBeFalsy();
    const structured = result.structuredContent as Record<string, unknown[]>;
    expect((structured.hits ?? structured.records)?.length).toBe(1);
    expect(textBlocks(result.content)[0]?.text).toContain('31295471');
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });
});

/**
 * A Europe PMC that accepts each request and never answers. At the default
 * settings the call ends at its 45 s deadline as the retryable Timeout
 * `europepmc_deadline_exceeded`, with each tool's own outage recovery on both
 * paths, before the 60 s an MCP SDK client waits. Fake clock, so the real 20 s
 * request timeout and the backoff run.
 *
 * The handler's first await loads the sanitizer on its first call in a worker.
 * Loading it here, on the real clock, keeps the fake-clock advance from returning
 * before the call arms its first timer. (#305, #306)
 */
describe.each([
  ['pubmed_europepmc_search', () => search({}), SEARCH_UNREACHABLE_HINT, 'GET'],
  [
    'pubmed_europepmc_search, its query long enough to POST (#321),',
    () => search({ query: LONG_QUERY }),
    SEARCH_UNREACHABLE_HINT,
    'POST',
  ],
  ['pubmed_europepmc_fetch', fetchRecords, FETCH_UNREACHABLE_HINT, 'GET'],
])('%s against a Europe PMC that never answers (#305)', (_name, run, outageHint, method) => {
  beforeAll(async () => {
    await sanitization.sanitizeString('CRISPR', { context: 'text' });
  });

  beforeEach(() => {
    setTimeoutSpy.mockRestore();
    vi.useFakeTimers();
    service = new EuropePmcService(
      new EuropePmcApiClient({ timeoutMs: 20_000 }),
      createEuropePmcRequestQueue(200),
      3,
      45_000,
    );
    fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(
      (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal as AbortSignal;
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        }),
    );
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('ends the call at the deadline as europepmc_deadline_exceeded, with its outage recovery on both paths', async () => {
    const t0 = Date.now();
    let settledAt: number | undefined;
    const pending = run().finally(() => {
      settledAt = Date.now() - t0;
    });
    await vi.advanceTimersByTimeAsync(45_000);
    const { error, text } = errorOf(await pending);

    expect(settledAt).toBe(45_000);
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.Timeout,
      message: 'Europe PMC request deadline (45000ms) exceeded',
      data: {
        reason: 'europepmc_deadline_exceeded',
        deadlineMs: 45_000,
        recovery: { hint: outageHint },
        retryable: true,
      },
    });
    expect(text).toBe(
      `Error: ${error.message}\n\nRecovery: ${outageHint}\n\n(reason europepmc_deadline_exceeded · retryable)`,
    );
    // Two requests run out their own 20 s timeout; the deadline cuts the third.
    expect(fetchSpy).toHaveBeenCalledTimes(3);
    expect(
      fetchSpy.mock.calls.map((call: unknown[]) => (call[1] as RequestInit).method ?? 'GET'),
    ).toEqual([method, method, method]);
  });
});

describe('pubmed_europepmc_search sort handling (#159)', () => {
  it('ends a persistent envelope on a documented sort as europepmc_unreachable', async () => {
    stubFetch([ENVELOPE]);
    const { error, text } = errorOf(await search({ sort: 'CITED desc' }));

    expect(error.data?.reason).toBe('europepmc_unreachable');
    expect(error.message).not.toContain('CITED');
    expect(text).not.toContain('CITED');
    expect(fetchSpy).toHaveBeenCalledTimes(EXHAUSTED);
  });

  it.each(['BOGUSFIELD desc'])(
    'fails %s fast as europepmc_invalid_input naming the sort',
    async (sort) => {
      stubFetch([ENVELOPE]);
      const { error, text } = errorOf(await search({ sort }));

      expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
      expect(error.data?.reason).toBe('europepmc_invalid_input');
      expect(error.message).toContain(`"${sort}"`);
      expect(error.data?.recovery?.hint).not.toBe(error.message);
      expect(text).toContain(`"${sort}"`);
      expect(text).toContain('Recovery: Use a documented sort');
      expect(text).toContain('(reason europepmc_invalid_input · not retryable');
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    },
  );

  it('sends an undocumented sort upstream and returns its results', async () => {
    stubFetch([RESULTS]);
    const result = await search({ sort: 'ID asc' });

    expect(result.isError).toBeFalsy();
    expect(sentParams()[0]?.get('sort')).toBe('ID asc');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('reports an HTTP-200 zero-hit search as an empty page, not an error', async () => {
    stubFetch([{ status: 200, body: { version: '6.9', hitCount: 0, request: {} } }]);
    const result = await search({});

    expect(result.isError).toBeFalsy();
    expect((result.structuredContent as { hits: unknown[] }).hits).toEqual([]);
    expect(textBlocks(result.content)[0]?.text).toContain('**Returned:** 0');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});

describe('pubmed_europepmc_search sorts Europe PMC refuses (#239)', () => {
  /** Europe PMC's answer to a sort it cannot use — byte-identical to its outage answer. */
  const SORT_503: Reply = {
    status: 503,
    body: {
      errCode: 503,
      errMsg: 'Search service is temporarily unavailable. Please retry later.',
    },
  };

  /**
   * Stubs global fetch by request kind: a request carrying `sort` draws from
   * `sorted`, one without it from `unsorted`; each list's last reply repeats.
   */
  function stubFetchBySort(sorted: Reply[], unsorted: Reply[]) {
    let sortedCalls = 0;
    let unsortedCalls = 0;
    fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      const hasSort = paramsOf(input, init).has('sort');
      const replies = hasSort ? sorted : unsorted;
      const index = hasSort ? sortedCalls++ : unsortedCalls++;
      const reply = replies[Math.min(index, replies.length - 1)] as Reply;
      return Promise.resolve(
        new Response(JSON.stringify(reply.body ?? {}), {
          status: reply.status,
          headers: { 'content-type': 'application/json' },
        }),
      );
    });
  }

  /** The recovery a sort Europe PMC cannot use carries, whichever way it was caught. */
  const SORT_HINT =
    'Use a documented sort (`P_PDATE_D desc`, `CITED desc`, `AUTH_FIRST asc`, `PUB_YEAR desc`, or `FIRST_IDATE_D desc`), or omit `sort` for relevance ranking.';
  /** The message a sort Europe PMC answered with a 503 twice fails with. */
  const refusedSortMessage = (sort: string) =>
    `Europe PMC answered sort "${sort}" with HTTP 503 twice but served the same query without it — Europe PMC most likely cannot sort by it.`;
  /** The `content[]` text of a non-retryable sort failure carrying `message`. */
  const sortFailureText = (message: string) =>
    `Error: ${message}\n\nRecovery: ${SORT_HINT}\n\n(reason europepmc_invalid_input · not retryable)`;

  it('fails a refused sort as a non-retryable europepmc_invalid_input on both paths', async () => {
    stubFetchBySort([SORT_503], [RESULTS]);
    const { error, text } = errorOf(await search({ query: 'sepsis', sort: 'FOOBAR desc' }));

    expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(error.message).toBe(refusedSortMessage('FOOBAR desc'));
    expect(error.data).toMatchObject({
      reason: 'europepmc_invalid_input',
      retryable: false,
      sort: 'FOOBAR desc',
    });
    expect(error.data?.recovery?.hint).toBe(SORT_HINT);
    expect(text).toBe(sortFailureText(refusedSortMessage('FOOBAR desc')));

    // The sorted request, one unsorted first-page probe, and one retry.
    expect(fetchSpy).toHaveBeenCalledTimes(3);
    expect(sentParams().map((p) => p.get('sort'))).toEqual(['FOOBAR desc', null, 'FOOBAR desc']);
  });

  it.each(['CITED', 'CITED desc,', 'CITED desc; PUB_YEAR asc'])(
    'fails %j before any request on both paths',
    async (sort) => {
      stubFetch([RESULTS]);
      const { error, text } = errorOf(await search({ query: 'sepsis', sort }));

      expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
      expect(error.data).toMatchObject({
        reason: 'europepmc_invalid_input',
        retryable: false,
        sort,
      });
      const message = `Europe PMC cannot use the sort "${sort}" — each comma-separated key needs one field and an \`asc\` or \`desc\` direction.`;
      expect(error.message).toBe(message);
      expect(error.data?.recovery?.hint).toBe(SORT_HINT);
      expect(text).toBe(sortFailureText(message));
      expect(fetchSpy).not.toHaveBeenCalled();
    },
  );

  it.each(['relevance', 'RELEVANCE desc'])(
    'sends %j as no sort and returns the results on both paths',
    async (sort) => {
      stubFetch([RESULTS]);
      const result = await search({ query: 'sepsis', sort });

      expect(result.isError).toBeFalsy();
      expect((result.structuredContent as { hits: unknown[] }).hits).toHaveLength(1);
      expect(allText(result)).toContain('31295471');
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(sentParams()[0]?.has('sort')).toBe(false);
    },
  );

  it('reports an outage, naming no sort, when the unsorted probe is refused too', async () => {
    stubFetchBySort([SORT_503], [SORT_503]);
    const { error, text } = errorOf(await search({ query: 'sepsis', sort: 'FOOBAR desc' }));

    expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(error.data?.reason).toBe('europepmc_unreachable');
    expect(error.message).toMatch(
      new RegExp(`Status: 503.*\\(failed after ${EXHAUSTED} attempts\\)$`),
    );
    expect(error.message).not.toContain('FOOBAR');
    expect(text).not.toContain('FOOBAR');
    expect(text).toContain(`Recovery: ${SEARCH_UNREACHABLE_HINT}`);
    // Every attempt plus one probe.
    expect(fetchSpy).toHaveBeenCalledTimes(EXHAUSTED + 1);
  });

  it('returns the results when one 503 on a sorted search clears on the retry', async () => {
    stubFetchBySort([SORT_503, RESULTS], [RESULTS]);
    const result = await search({ query: 'sepsis', sort: 'CITED desc' });

    expect(result.isError).toBeFalsy();
    expect(allText(result)).toContain('31295471');
    expect(sentParams().map((p) => p.get('sort'))).toEqual(['CITED desc', 'CITED desc']);
  });

  it.each(['CITED desc', 'PUB_YEAR desc, CITED desc'])(
    'reports an outage, not the documented sort %j, when every sorted request is refused and the unsorted one is served (#289)',
    async (sort) => {
      stubFetchBySort([SORT_503], [RESULTS]);
      const { error, text } = errorOf(await search({ query: 'status epilepticus', sort }));

      expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
      expect(error.data?.reason).toBe('europepmc_unreachable');
      expect(error.data).not.toHaveProperty('sort');
      expect(error.data?.recovery?.hint).toBe(SEARCH_UNREACHABLE_HINT);
      expect(error.data?.retryable).toBe(true);
      expect(error.message).toMatch(
        new RegExp(`Status: 503 \\(failed after ${EXHAUSTED} attempts\\)$`),
      );
      expect(error.message).not.toContain('CITED');
      expect(text).toBe(
        `Error: ${error.message}\n\nRecovery: ${SEARCH_UNREACHABLE_HINT}\n\n(reason europepmc_unreachable · retryable)`,
      );
      // Every attempt with the sort at the caller's page size; no probe.
      expect(sentParams().map((p) => [p.get('sort'), p.get('pageSize')])).toEqual(
        Array(EXHAUSTED).fill([sort, '25']),
      );
    },
  );

  it('blames the sort, not the cursor, for a cursor search with a refused sort', async () => {
    stubFetchBySort([SORT_503], [RESULTS]);
    const { error, text } = errorOf(
      await search({ query: 'sepsis', cursorMark: 'abc', sort: 'FOOBAR desc' }),
    );

    expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(error.data).toMatchObject({ reason: 'europepmc_invalid_input', sort: 'FOOBAR desc' });
    expect(text).toBe(sortFailureText(refusedSortMessage('FOOBAR desc')));
    expect(sentParams().map((p) => [p.get('cursorMark'), p.get('sort')])).toEqual([
      ['abc', 'FOOBAR desc'],
      ['*', 'FOOBAR desc'],
      ['*', null],
      ['abc', 'FOOBAR desc'],
    ]);
  });
});

/** Every text block of a contract run, joined. */
const allText = (result: Awaited<ReturnType<typeof runToolContract>>) =>
  textBlocks(result.content)
    .map((block) => block.text)
    .join('\n');

describe('pubmed_europepmc_search single-source query (#175)', () => {
  /** Answers like Europe PMC: one hit, and a `request.queryString` echo of the query sent. */
  function stubEchoingFetch() {
    fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      const queryString = paramsOf(input, init).get('query');
      const body = {
        version: '6.9',
        hitCount: 1,
        request: { queryString, cursorMark: '*' },
        resultList: { result: [{ id: '32669217', source: 'MED', pmid: '32669217' }] },
      };
      return Promise.resolve(
        new Response(JSON.stringify(body), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      );
    });
  }

  it.each([
    ['unquoted', 'EXT_ID:32669217'],
    ['quoted', 'EXT_ID:"32669217"'],
  ])(
    'sends a %s EXT_ID with the repeated source clause and echoes it on both paths',
    async (_label, query) => {
      stubEchoingFetch();
      const result = await search({ query, sources: ['MED'], pageSize: 1 });

      const expected = `(${query}) AND (SRC:"MED" OR SRC:"MED")`;
      expect(sentParams()[0]?.get('query')).toBe(expected);

      const structured = result.structuredContent as {
        query: string;
        searchUrl: string;
        hits: Array<{ epmcId: string }>;
      };
      expect(structured.query).toBe(expected);
      expect(new URL(structured.searchUrl).searchParams.get('query')).toBe(expected);
      expect(structured.hits.map((h) => h.epmcId)).toEqual(['32669217']);

      const lines = allText(result).split('\n');
      expect(lines).toContain(`**Effective Query:** \`${expected}\``);
      expect(lines).toContain(`**Search URL:** <${structured.searchUrl}>`);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    },
  );
});

describe('pubmed_europepmc_search cursorMark (#180)', () => {
  /** Europe PMC's actual answer to a cursor it cannot decode. */
  const CURSOR_503: Reply = {
    status: 503,
    body: { errMsg: 'Search service is temporarily unavailable. Please retry later.' },
  };

  /**
   * Stubs global fetch by cursor: a first-page (`*`) request draws from
   * `firstPage`, any other from `cursorPage`; each list's last reply repeats.
   */
  function stubFetchByCursor(cursorPage: Reply[], firstPage: Reply[]) {
    let cursorCalls = 0;
    let firstPageCalls = 0;
    fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      const isFirstPage = paramsOf(input, init).get('cursorMark') === '*';
      const replies = isFirstPage ? firstPage : cursorPage;
      const index = isFirstPage ? firstPageCalls++ : cursorCalls++;
      const reply = replies[Math.min(index, replies.length - 1)] as Reply;
      return Promise.resolve(
        new Response(JSON.stringify(reply.body ?? {}), {
          status: reply.status,
          headers: { 'content-type': 'application/json' },
        }),
      );
    });
  }

  it('fails an unreadable cursor as a non-retryable europepmc_invalid_input on both paths', async () => {
    stubFetchByCursor([CURSOR_503], [RESULTS]);
    const { error, text } = errorOf(await search({ query: 'malaria', cursorMark: 'abc' }));

    expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(error.message).toContain('cursorMark "abc"');
    expect(error.data).toMatchObject({
      reason: 'europepmc_invalid_input',
      cursorMark: 'abc',
      retryable: false,
    });
    const hint = error.data?.recovery?.hint ?? '';
    expect(hint).toContain('`nextCursorMark`');
    expect(hint).toContain('`*`');

    expect(text).toContain('cursorMark "abc"');
    expect(text).toContain(`Recovery: ${hint}`);
    expect(text).toContain('(reason europepmc_invalid_input · not retryable');
    expect(text).not.toContain(SEARCH_UNREACHABLE_HINT);

    // The cursor request, one first-page probe of the same query, and one retry
    // of the cursor that draws the 503 again — nothing else.
    expect(fetchSpy).toHaveBeenCalledTimes(3);
    const [original, probe, retry] = sentParams();
    expect(original?.get('cursorMark')).toBe('abc');
    expect(probe?.get('cursorMark')).toBe('*');
    expect(probe?.get('pageSize')).toBe('1');
    expect(probe?.get('query')).toBe(original?.get('query'));
    expect(retry?.toString()).toBe(original?.toString());
  });

  it('returns the cursor page when one 503 clears on the retry after the first page is served', async () => {
    stubFetchByCursor([CURSOR_503, RESULTS], [RESULTS]);
    const result = await search({ query: 'malaria', cursorMark: 'abc' });

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      cursorMark: 'abc',
      hits: [expect.objectContaining({ epmcId: '31295471' })],
    });
    expect(allText(result)).toContain('31295471');
    expect(sentParams().map((p) => p.get('cursorMark'))).toEqual(['abc', '*', 'abc']);
  });

  it('reports an outage, not a bad cursor, when the first page fails too', async () => {
    stubFetchByCursor([CURSOR_503], [CURSOR_503]);
    const { error, text } = errorOf(await search({ query: 'malaria', cursorMark: 'abc' }));

    expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(error.data?.reason).toBe('europepmc_unreachable');
    expect(error.message).toMatch(
      new RegExp(`Status: 503.*\\(failed after ${EXHAUSTED} attempts\\)$`),
    );
    expect(text).toContain(`Recovery: ${SEARCH_UNREACHABLE_HINT}`);
    expect(sentParams().map((p) => p.get('cursorMark'))).toEqual(['abc', '*', 'abc', 'abc']);
  });

  it('keeps a 503 on the first page (`*`) as europepmc_unreachable with today’s attempt count', async () => {
    stubFetch([CURSOR_503]);
    const { error, text } = errorOf(await search({ query: 'malaria', cursorMark: '*' }));

    expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(error.data?.reason).toBe('europepmc_unreachable');
    expect(error.data?.recovery?.hint).toBe(SEARCH_UNREACHABLE_HINT);
    expect(error.message).toMatch(
      new RegExp(`Status: 503.*\\(failed after ${EXHAUSTED} attempts\\)$`),
    );
    expect(text).toContain(`Recovery: ${SEARCH_UNREACHABLE_HINT}`);
    expect(text).toContain('(reason europepmc_unreachable');
    expect(fetchSpy).toHaveBeenCalledTimes(EXHAUSTED);
    expect(sentParams().every((p) => p.get('cursorMark') === '*')).toBe(true);
  });

  it('pages with a nextCursorMark Europe PMC issued', async () => {
    const issued = 'AoIIQGBcPSg1NjExNjU0Mg==';
    stubFetch([
      {
        status: 200,
        body: {
          version: '6.9',
          hitCount: 2,
          nextCursorMark: 'AoIIQE0YSCg1NjExNjUxNg==',
          request: { queryString: 'malaria', cursorMark: encodeURIComponent(issued) },
          resultList: { result: [{ id: '42575114', source: 'MED', pmid: '42575114' }] },
        },
      },
    ]);
    const result = await search({ query: 'malaria', cursorMark: issued, pageSize: 1 });

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      cursorMark: issued,
      nextCursorMark: 'AoIIQE0YSCg1NjExNjUxNg==',
    });
    expect(allText(result)).toContain('42575114');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(sentParams()[0]?.get('cursorMark')).toBe(issued);
  });
});

/**
 * A search too long for a URL goes to `/searchPOST` as a form body and is served
 * like any other; a 413 or 414 that still arrives is the caller's input, reported
 * with a hint to split the query. The method choice and its edges are tabled at
 * the service seam; these prove the wiring through the tool. (#321)
 */
describe('pubmed_europepmc_search query too long for a URL (#321)', () => {
  const TOO_LONG_HINT =
    'Shorten the query: split its OR-joined clauses across several searches and merge the hits by `epmcId`.';

  it('declares the too-long case under the shared europepmc_invalid_input', () => {
    const entry = EUROPEPMC_SERVICE_ERRORS.find((e) => e.reason === 'europepmc_invalid_input');
    expect(entry?.when).toMatch(/; or a search too long for it to accept \(HTTP 413 or 414\)\.$/);
  });

  it('POSTs a 300-clause query to /searchPOST and returns its hits on both paths', async () => {
    fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      const params = paramsOf(input, init);
      const body = {
        version: '6.9',
        hitCount: 4575,
        nextCursorMark: 'AoIIQGHhvig1NjkyMjI1MQ==',
        request: { queryString: params.get('query'), cursorMark: params.get('cursorMark') },
        resultList: {
          result: [{ id: 'PMC13690717', source: 'PMC', pmcid: 'PMC13690717', title: 'A' }],
        },
      };
      return Promise.resolve(
        new Response(JSON.stringify(body), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      );
    });

    const result = await search({ query: LONG_QUERY, pageSize: 1 });

    expect(result.isError).toBeFalsy();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [input, init] = fetchSpy.mock.calls[0] as [unknown, RequestInit];
    expect(String(input)).toBe(SEARCH_POST_URL);
    expect(init.method).toBe('POST');
    expect(new Headers(init.headers).get('content-type')).toBe('application/x-www-form-urlencoded');
    const sentQuery = `(${LONG_QUERY}) AND (SRC:"MED" OR SRC:"PMC" OR SRC:"PPR")`;
    expect(sentParams()[0]?.get('query')).toBe(sentQuery);

    expect(result.structuredContent).toMatchObject({
      query: sentQuery,
      totalCount: 4575,
      nextCursorMark: 'AoIIQGHhvig1NjkyMjI1MQ==',
      hits: [expect.objectContaining({ epmcId: 'PMC13690717', source: 'PMC' })],
    });
    const text = allText(result);
    expect(text).toContain('PMC13690717');
    expect(text).toContain('**Returned:** 1 of 4575');
  });

  it.each([
    ['a 414 on a short query', 414, 'TITLE_ABS:"music therapy"', 'GET'],
    ['a 413 on a POSTed query', 413, LONG_QUERY, 'POST'],
  ])(
    'ends %s as non-retryable europepmc_invalid_input with the split hint on both paths',
    async (_label, status, query, method) => {
      stubFetch([{ status, body: 'Request Entity Too Large' }]);
      const { error, text } = errorOf(await search({ query }));

      const message = `Europe PMC refused the search as too long to accept (HTTP ${status}).`;
      expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
      expect(error.message).toBe(message);
      expect(error.data).toMatchObject({
        reason: 'europepmc_invalid_input',
        retryable: false,
        recovery: { hint: TOO_LONG_HINT },
      });
      expect(text).toBe(
        `Error: ${message}\n\nRecovery: ${TOO_LONG_HINT}\n\n(reason europepmc_invalid_input · not retryable)`,
      );
      expect(text).not.toContain(SEARCH_UNREACHABLE_HINT);
      // Not retried: one request, sent by the method its length picks.
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      const [, sentInit] = fetchSpy.mock.calls[0] as [unknown, RequestInit | undefined];
      expect(sentInit?.method ?? 'GET').toBe(method);
    },
  );
});

/**
 * PPR1367458 and MED/43044327 as Europe PMC's `/search` served them, through the
 * real service, its JSON parse included: the `reference` line break crosses the
 * wire as a JSON `\n` escape. The readers are tabled at their own seam. (#328)
 */
describe('preprint server and version links on a served page (#328)', () => {
  const PAGE_QUERY = '(EXT_ID:PPR1367458 AND SRC:PPR) OR (EXT_ID:43044327 AND SRC:MED)';
  const served = (resultType: 'core' | 'lite', result: unknown[]): Reply => ({
    status: 200,
    body: {
      version: '6.9',
      hitCount: result.length,
      request: { queryString: PAGE_QUERY, resultType, cursorMark: '*', pageSize: result.length },
      resultList: { result },
    },
  });

  it('pubmed_europepmc_fetch returns both fields of a core page on both paths', async () => {
    stubFetch([served('core', [PPR1367458_CORE, MED43044327_CORE])]);
    const result = await runToolContract(pubmedEuropepmcFetchTool, {
      records: [
        { source: 'PPR', epmcId: 'PPR1367458' },
        { source: 'MED', epmcId: '43044327' },
      ],
    });

    expect(result.isError).toBeFalsy();
    expect(sentParams()[0]?.get('resultType')).toBe('core');
    const { records } = result.structuredContent as {
      records: Array<{ preprintServer?: string; versionLinks?: unknown[] }>;
    };
    expect(records.map((r) => r.preprintServer)).toEqual(['bioRxiv', undefined]);
    expect(records.map((r) => r.versionLinks)).toEqual([[PPR1367458_LINK], [MED43044327_LINK]]);
    const text = allText(result);
    expect(text).toContain('\n**Preprint server:** bioRxiv\n');
    expect(text).toContain(
      '\n**Preprint of:** `MED/43044327` — Biochemical and biophysical research communications. 2026 Nov;844:154897 — Note: Link created based on a title-first author match\n',
    );
    expect(text).toContain(
      '\n**Preprint in:** `PPR/PPR1367458` — Note: Link created based on a title-first author match\n',
    );
  });

  it('pubmed_europepmc_search returns the server and no links from a lite page', async () => {
    stubFetch([served('lite', [PPR1367458_LITE, MED43044327_LITE])]);
    const result = await search({ query: 'PANK1 SGLT2', resultType: 'lite' });

    expect(result.isError).toBeFalsy();
    expect(sentParams()[0]?.get('resultType')).toBe('lite');
    const { hits } = result.structuredContent as {
      hits: Array<{ preprintServer?: string; versionLinks?: unknown[] }>;
    };
    expect(hits.map((h) => h.preprintServer)).toEqual(['bioRxiv', undefined]);
    expect(hits.filter((h) => 'versionLinks' in h)).toEqual([]);
    const text = allText(result);
    expect(text).toContain('\n**Preprint server:** bioRxiv\n');
    expect(text).not.toMatch(/Preprint (of|in)/);
  });
});

/**
 * The recorded Europe PMC bodies through the real service, its schema parse
 * included, to both output surfaces: a five-record `core` page, the lookup of a
 * record whose only entry has no `id`, and a `PMC` lookup answered by the `MED`
 * record. The reader and the notice block are tabled at their own seams. (#333)
 */
describe('notices on a served page (#333)', () => {
  const served = (name: string): Reply => ({
    status: 200,
    body: JSON.parse(recordedSearchBody(name)),
  });
  const RETRACTED = '**Retracted:** Europe PMC links a retraction notice to this article.';

  it('pubmed_europepmc_search returns every record’s notices from a core page on both paths', async () => {
    stubFetch([served(NOTICES_BODY)]);
    const result = await search({
      query:
        '(EXT_ID:35536057 OR EXT_ID:39624286 OR EXT_ID:9500320 OR EXT_ID:42382811 OR EXT_ID:31844417) AND SRC:MED',
    });

    expect(result.isError).toBeFalsy();
    expect(sentParams()[0]?.get('resultType')).toBe('core');
    const { hits } = result.structuredContent as {
      hits: Array<{ epmcId: string; notices?: unknown[]; versionLinks?: unknown[] }>;
    };
    expect(hits.map((h) => [h.epmcId, h.notices])).toEqual([
      ['42382811', MED42382811_NOTICES],
      ['39624286', MED39624286_NOTICES],
      ['35536057', MED35536057_NOTICES],
      ['31844417', MED31844417_NOTICES],
      ['9500320', MED9500320_NOTICES],
    ]);
    expect(hits.filter((h) => 'versionLinks' in h)).toEqual([]);

    const text = allText(result);
    // One opening line per record: a warning on the three retracted records.
    expect(text.match(/^\*\*(Retracted|Notices):\*\*.*$/gm)).toEqual([
      '**Notices:**',
      '**Notices:**',
      RETRACTED,
      RETRACTED,
      RETRACTED,
    ]);
    expect(text.match(/^- \*\*[A-Za-z]+:\*\* `MED\/\d+`/gm)).toEqual([
      '- **ErratumIn:** `MED/42577679`',
      '- **ErratumIn:** `MED/41216527`',
      '- **RetractionIn:** `MED/36511727`',
      '- **RetractedandRepublishedIn:** `MED/36942972`',
      '- **RetractionIn:** `MED/40251503`',
      '- **RetractionIn:** `MED/15016483`',
      '- **RetractionIn:** `MED/20137807`',
      '- **ExpressionOfConcernIn:** `MED/21971344`',
    ]);
    expect(text).not.toMatch(/Republished in|Comment in|42577755/);
  });

  it('pubmed_europepmc_fetch returns MED/42085213’s notice with no epmcId on both paths', async () => {
    stubFetch([served(NO_ID_BODY)]);
    const result = await runToolContract(pubmedEuropepmcFetchTool, {
      records: [{ source: 'MED', epmcId: '42085213' }],
    });

    expect(result.isError).toBeFalsy();
    const { records } = result.structuredContent as { records: Array<{ notices?: unknown[] }> };
    expect(records.map((r) => r.notices)).toEqual([MED42085213_NOTICES]);
    expect(allText(result)).toContain(
      `\n${RETRACTED}\n- **RetractionIn:** MED (no linked record) — 10.1093/ajrccm/aamag106\n\n**Source:** MED | **EPMC ID:** 42085213\n`,
    );
  });

  it('pubmed_europepmc_fetch answers PMC/PMC6894134 with MED 31844417 and its retraction', async () => {
    stubFetch([served(PMC_LOOKUP_BODY)]);
    const result = await runToolContract(pubmedEuropepmcFetchTool, {
      records: [{ source: 'PMC', epmcId: 'PMC6894134' }],
    });

    expect(result.isError).toBeFalsy();
    const structured = result.structuredContent as {
      records: Array<{ source: string; epmcId: string; notices?: unknown[] }>;
      notFound?: unknown[];
    };
    expect(structured.notFound).toBeUndefined();
    expect(structured.records.map((r) => [r.source, r.epmcId, r.notices])).toEqual([
      ['MED', '31844417', MED31844417_NOTICES],
    ]);
    expect(allText(result)).toContain(
      `\n${RETRACTED}\n- **RetractionIn:** \`MED/40251503\` — Cell Mol Biol Lett. 2025 Apr 18;30(1):51. doi: 10.1186/s11658-025-00729-3.\n\n**Source:** MED | **EPMC ID:** 31844417\n`,
    );
  });

  it('pubmed_europepmc_search returns no notices from the recorded lite page', async () => {
    stubFetch([served(LITE_BODY)]);
    const result = await search({ query: 'PUB_TYPE:"Retracted Publication"', resultType: 'lite' });

    expect(result.isError).toBeFalsy();
    const { hits } = result.structuredContent as { hits: object[] };
    expect(hits).toHaveLength(3);
    expect(hits.filter((h) => 'notices' in h)).toEqual([]);
    expect(allText(result)).not.toMatch(/\*\*(Retracted|Notices):\*\*/);
  });
});
