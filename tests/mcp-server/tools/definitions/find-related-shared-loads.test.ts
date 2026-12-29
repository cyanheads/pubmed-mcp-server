/**
 * @fileoverview Concurrent `pubmed_find_related` calls that share one load, each ending
 * on its own deadline (#389). Runs the real NCBI and NIH iCite services at the server's
 * default retries and timeouts, over a faked `fetch` and clock, so every deadline and
 * failure is the one a caller gets.
 * @module tests/mcp-server/tools/definitions/find-related-shared-loads.test
 */

import type { McpError } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { createPacer } from '@cyanheads/mcp-ts-core/utils';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const harness = vi.hoisted(() => ({ ncbi: undefined as unknown, icite: undefined as unknown }));

vi.mock('@/services/ncbi/ncbi-service.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/ncbi/ncbi-service.js')>()),
  getNcbiService: () => harness.ncbi,
}));
vi.mock('@/services/icite/icite-service.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/icite/icite-service.js')>()),
  getIciteService: () => harness.icite,
}));
// No fallback provider, so what NCBI and iCite did is the whole answer.
vi.mock('@/services/europe-pmc/europe-pmc-service.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/europe-pmc/europe-pmc-service.js')>()),
  getEuropePmcService: () => undefined,
}));
vi.mock('@/services/openalex/openalex-service.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/openalex/openalex-service.js')>()),
  getOpenAlexServiceOptional: () => undefined,
}));

const { NcbiService } = await import('@/services/ncbi/ncbi-service.js');
const { NcbiApiClient } = await import('@/services/ncbi/api-client.js');
const { NcbiResponseHandler } = await import('@/services/ncbi/response-handler.js');
const { IciteService } = await import('@/services/icite/icite-service.js');
const { IciteApiClient } = await import('@/services/icite/api-client.js');
const { findRelatedTool } = await import('@/mcp-server/tools/definitions/find-related.tool.js');
const { carriesSearchTerm } = await import('@/mcp-server/tools/definitions/_pubmed-query.js');

type Endpoint = 'elink' | 'esearch' | 'esummary' | 'icite';
/** How one request answers: with its body, never, or after `afterMs`, with `status` when that is set. */
type Reply = 'answers' | 'hangs' | { afterMs: number; status?: number };

const LINKED = [201, 202, 203];
const ids = (pmids: readonly number[]) => pmids.map((pmid) => `<Id>${pmid}</Id>`).join('');

const BODIES: Record<Endpoint, (url: URL) => string> = {
  elink: (url) =>
    `<?xml version="1.0"?><eLinkResult><LinkSet><DbFrom>pubmed</DbFrom><LinkSetDb><DbTo>pubmed</DbTo><LinkName>${url.searchParams.get('linkname')}</LinkName>${LINKED.map((pmid) => `<Link><Id>${pmid}</Id></Link>`).join('')}</LinkSetDb></LinkSet></eLinkResult>`,
  esearch: () =>
    `<?xml version="1.0"?><eSearchResult><Count>2</Count><RetMax>2</RetMax><RetStart>0</RetStart><IdList>${ids([202, 203])}</IdList><QueryTranslation>asthma</QueryTranslation></eSearchResult>`,
  esummary: () =>
    '<?xml version="1.0"?><eSummaryResult><DocumentSummarySet status="OK"></DocumentSummarySet></eSummaryResult>',
  icite: (url) =>
    JSON.stringify({
      data: [{ pmid: Number(url.searchParams.get('pmids')), cited_by: LINKED }],
    }),
};

const endpointOf = (url: URL): Endpoint => {
  if (url.hostname === 'icite.od.nih.gov') return 'icite';
  const name = url.pathname.match(/(elink|esearch|esummary)\.fcgi$/)?.[1];
  if (!name) throw new Error(`unexpected request ${url.href}`);
  return name as Endpoint;
};

let requests: Record<Endpoint, number>;

/** Answers each endpoint's requests as `plan` says by their order, the ones past its end at once. */
function stubUpstreams(plan: Partial<Record<Endpoint, readonly Reply[]>>) {
  requests = { elink: 0, esearch: 0, esummary: 0, icite: 0 };
  vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (init?.body) {
      for (const [key, value] of new URLSearchParams(String(init.body))) {
        url.searchParams.set(key, value);
      }
    }
    const endpoint = endpointOf(url);
    const reply = plan[endpoint]?.[requests[endpoint]] ?? 'answers';
    requests[endpoint] += 1;
    const signal = init?.signal;
    return new Promise<Response>((resolve, reject) => {
      signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
      if (reply === 'hangs') return;
      const { afterMs, status = 200 } = reply === 'answers' ? { afterMs: 0 } : reply;
      const answer = () => resolve(new Response(BODIES[endpoint](url), { status }));
      if (afterMs === 0) answer();
      else setTimeout(answer, afterMs);
    });
  });
}

interface Call {
  /** How long after its start the call settled, in ms. */
  ms: number;
  outcome: { pmids: string[] } | { error: McpError };
}

/** Starts a call now and records how and when it settles, without awaiting it. */
function start(
  input: { pmid: string; query?: string; relationship: 'similar' | 'cited_by' },
  controller = new AbortController(),
): { settled: Call | undefined } {
  const startedAt = Date.now();
  const handle: { settled: Call | undefined } = { settled: undefined };
  const settle = (outcome: Call['outcome']) => {
    handle.settled = { ms: Date.now() - startedAt, outcome };
  };
  const ctx = createMockContext({ errors: findRelatedTool.errors, signal: controller.signal });
  Promise.resolve(findRelatedTool.handler(findRelatedTool.input.parse(input), ctx)).then(
    ({ articles }) => settle({ pmids: articles.map(({ pmid }) => pmid) }),
    (error: McpError) => settle({ error }),
  );
  return handle;
}

/** The settled call, which must have settled. */
function settled(handle: { settled: Call | undefined }): Call {
  if (!handle.settled) throw new Error('the call is still pending');
  return handle.settled;
}

const reasonOf = ({ outcome }: Call) =>
  'error' in outcome ? outcome.error.data?.reason : 'answered';

/** Every call needs its own source PMID: the process keeps finished lists by it. */
let nextPmid = 900_001;
const freshPmid = () => String(nextPmid++);

// The first query loads the sanitizer from disk, which the fake clock does not wait for.
beforeAll(async () => {
  await carriesSearchTerm('asthma');
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  harness.ncbi = new NcbiService(
    new NcbiApiClient({ toolIdentifier: 'test', timeoutMs: 30_000 }),
    createPacer({ name: 'ncbi-test' }),
    new NcbiResponseHandler(),
    6,
    50_000,
  );
  harness.icite = new IciteService(new IciteApiClient(), 30_000, 1);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('a filtered list', () => {
  const filtered = (pmid: string) => ({ pmid, relationship: 'similar', query: 'asthma' }) as const;

  it('is asked for again by a call that joined it, once the first call’s time runs out', async () => {
    stubUpstreams({ elink: [{ afterMs: 20_000 }], esearch: ['hangs'] });
    const pmid = freshPmid();
    const first = start(filtered(pmid));
    await vi.advanceTimersByTimeAsync(21_500);
    const second = start(filtered(pmid));
    await vi.advanceTimersByTimeAsync(60_000);

    expect(settled(first).ms).toBe(35_000);
    expect(reasonOf(settled(first))).toBe('ncbi_deadline_exceeded');
    expect(settled(second).outcome).toEqual({ pmids: ['202', '203'] });
    expect(settled(second).ms).toBeLessThan(15_000);
    expect(requests.esearch).toBe(2);
  });

  it('is loaded once for two calls that start together', async () => {
    stubUpstreams({ esearch: [{ afterMs: 1_000 }] });
    const pmid = freshPmid();
    const calls = [start(filtered(pmid)), start(filtered(pmid))];
    await vi.advanceTimersByTimeAsync(10_000);
    for (const call of calls) expect(settled(call).outcome).toEqual({ pmids: ['202', '203'] });
    expect(requests.esearch).toBe(1);
  });

  it('is loaded once more, not once each, for ten calls that joined it', async () => {
    stubUpstreams({ elink: [{ afterMs: 20_000 }], esearch: ['hangs'] });
    const pmid = freshPmid();
    const first = start(filtered(pmid));
    await vi.advanceTimersByTimeAsync(20_500);
    const joined: ReturnType<typeof start>[] = [];
    for (let i = 0; i < 10; i++) {
      joined.push(start(filtered(pmid)));
      await vi.advanceTimersByTimeAsync(1_000);
    }
    await vi.advanceTimersByTimeAsync(60_000);
    expect(reasonOf(settled(first))).toBe('ncbi_deadline_exceeded');
    for (const call of joined) expect(settled(call).outcome).toEqual({ pmids: ['202', '203'] });
    expect(requests.esearch).toBe(2);
  });

  it('ends for a call with less time left on that call’s own deadline', async () => {
    // The first call's ELink answers 24 s in, which leaves its filter 13 s of the 26 left.
    // The load it then joins was started 4 s before with 25.
    stubUpstreams({ elink: [{ afterMs: 24_000 }, 'answers'], esearch: ['hangs', 'hangs'] });
    const pmid = freshPmid();
    const slow = start(filtered(pmid));
    await vi.advanceTimersByTimeAsync(20_000);
    const quick = start(filtered(pmid));
    await vi.advanceTimersByTimeAsync(80_000);
    for (const call of [slow, quick]) {
      expect(reasonOf(settled(call))).toBe('ncbi_deadline_exceeded');
    }
    expect(settled(quick).ms).toBe(25_000);
    expect(settled(slow).ms).toBe(37_000);
    expect(settled(slow).outcome).toMatchObject({ error: { data: { deadlineMs: 13_000 } } });
    expect(requests.esearch).toBe(1);
  });

  it('is not asked for again after an outage, which is every call’s answer', async () => {
    stubUpstreams({ esearch: [{ afterMs: 1_000, status: 400 }] });
    const pmid = freshPmid();
    const calls = [start(filtered(pmid)), start(filtered(pmid))];
    await vi.advanceTimersByTimeAsync(60_000);
    for (const call of calls) expect(settled(call).outcome).toHaveProperty('error');
    expect(requests.esearch).toBe(1);
  });

  it('rejects a joined call that is cancelled with its own reason, and no other', async () => {
    stubUpstreams({ esearch: [{ afterMs: 10_000 }] });
    const pmid = freshPmid();
    const first = start(filtered(pmid));
    await vi.advanceTimersByTimeAsync(2_000);
    const caller = new AbortController();
    const second = start(filtered(pmid), caller);
    await vi.advanceTimersByTimeAsync(2_000);
    const reason = new DOMException('The user cancelled.', 'AbortError');
    caller.abort(reason);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(settled(second)).toEqual({ ms: 2_000, outcome: { error: reason } });
    expect(settled(first).outcome).toEqual({ pmids: ['202', '203'] });
    expect(requests.esearch).toBe(1);
  });
});

describe('a cited_by list', () => {
  const citedBy = (pmid: string) => ({ pmid, relationship: 'cited_by' }) as const;

  it('is asked for again by a call that joined it, once the first call’s time runs out', async () => {
    stubUpstreams({ elink: ['hangs'], icite: ['hangs'] });
    const pmid = freshPmid();
    const first = start(citedBy(pmid));
    await vi.advanceTimersByTimeAsync(10_000);
    const second = start(citedBy(pmid));
    await vi.advanceTimersByTimeAsync(60_000);

    expect(settled(first).ms).toBe(25_000);
    expect(reasonOf(settled(first))).toBe('all_providers_failed');
    expect(settled(second).outcome).toEqual({ pmids: ['203', '202', '201'] });
    expect(settled(second).ms).toBeLessThan(20_000);
    expect(requests).toMatchObject({ elink: 2, icite: 2 });
  });

  it('is loaded once for two calls that start together', async () => {
    stubUpstreams({ elink: [{ afterMs: 1_000 }] });
    const pmid = freshPmid();
    const calls = [start(citedBy(pmid)), start(citedBy(pmid))];
    await vi.advanceTimersByTimeAsync(10_000);
    for (const call of calls) {
      expect(settled(call).outcome).toEqual({ pmids: ['203', '202', '201'] });
    }
    expect(requests).toMatchObject({ elink: 1, icite: 1 });
  });

  it('is not asked for again when one source gave it alone', async () => {
    stubUpstreams({ elink: ['hangs'] });
    const pmid = freshPmid();
    const first = start(citedBy(pmid));
    await vi.advanceTimersByTimeAsync(5_000);
    const second = start(citedBy(pmid));
    await vi.advanceTimersByTimeAsync(60_000);
    for (const call of [first, second]) {
      expect(settled(call).outcome).toEqual({ pmids: ['203', '202', '201'] });
    }
    expect(requests.elink).toBe(1);
  });
});
