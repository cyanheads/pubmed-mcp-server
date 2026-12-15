/**
 * @fileoverview What `pubmed_find_related` tells the caller about calling again after a
 * failure (#351), over the real NCBI, NIH iCite, Europe PMC, and OpenAlex services with
 * only `fetch` faked, so every reason and code is the one the service itself gives the
 * HTTP answer. Covers the retryability each provider failure carries in
 * `data.attempted[]`, `data.retryable` and the recovery hint of a fully failed chain on
 * both surfaces, and the notice of a page whose rows' ESummary failed. The rule that
 * decides one failure is tabled in `_retryable-failure.test.ts`.
 * @module tests/mcp-server/tools/definitions/find-related-retryability.test
 */

import type { ContentBlock } from '@cyanheads/mcp-ts-core';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { createPacer } from '@cyanheads/mcp-ts-core/utils';
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from 'vitest';

import { textBlocks } from '../../../_helpers.js';

const harness = vi.hoisted(() => ({
  ncbi: undefined as unknown,
  icite: undefined as unknown,
  europepmc: undefined as unknown,
  openalex: undefined as unknown,
}));

vi.mock('@/services/ncbi/ncbi-service.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/ncbi/ncbi-service.js')>()),
  getNcbiService: () => harness.ncbi,
}));
vi.mock('@/services/icite/icite-service.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/icite/icite-service.js')>()),
  getIciteService: () => harness.icite,
}));
vi.mock('@/services/europe-pmc/europe-pmc-service.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/europe-pmc/europe-pmc-service.js')>()),
  getEuropePmcService: () => harness.europepmc,
}));
vi.mock('@/services/openalex/openalex-service.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/openalex/openalex-service.js')>()),
  getOpenAlexServiceOptional: () => harness.openalex,
}));

const { NcbiService } = await import('@/services/ncbi/ncbi-service.js');
const { NcbiApiClient } = await import('@/services/ncbi/api-client.js');
const { NcbiResponseHandler } = await import('@/services/ncbi/response-handler.js');
const { IciteService } = await import('@/services/icite/icite-service.js');
const { IciteApiClient } = await import('@/services/icite/api-client.js');
const { EuropePmcService } = await import('@/services/europe-pmc/europe-pmc-service.js');
const { EuropePmcApiClient } = await import('@/services/europe-pmc/api-client.js');
const { createEuropePmcRequestQueue } = await import('@/services/europe-pmc/request-queue.js');
const { OpenAlexService } = await import('@/services/openalex/openalex-service.js');
const { OpenAlexApiClient } = await import('@/services/openalex/api-client.js');
const { findRelatedTool } = await import('@/mcp-server/tools/definitions/find-related.tool.js');

const PMID = '23193287';
type Provider = 'ncbi' | 'icite' | 'europepmc' | 'openalex';
type Answer = () => Response;

const json = (status: number, body: unknown): Answer => {
  const text = JSON.stringify(body);
  return () => new Response(text, { status, headers: { 'content-type': 'application/json' } });
};
const status =
  (code: number): Answer =>
  () =>
    new Response('refused', { status: code });
const body =
  (text: string): Answer =>
  () =>
    new Response(text, { status: 200 });
const networkFailure: Answer = () => {
  throw new TypeError('fetch failed');
};

/** What NCBI answers a request that carries an `api_key` it does not know. */
const NCBI_BAD_KEY = json(400, { error: 'API key invalid', 'api-key': 'x', type: 'ip' });
/** One answer per provider that no later call can change. */
const PERMANENT: Record<Provider, Answer> = {
  ncbi: NCBI_BAD_KEY,
  icite: status(422),
  europepmc: status(400),
  openalex: status(401),
};

const PROVIDER_BY_HOST: Record<string, Provider> = {
  'eutils.ncbi.nlm.nih.gov': 'ncbi',
  'icite.od.nih.gov': 'icite',
  'www.ebi.ac.uk': 'europepmc',
  'api.openalex.org': 'openalex',
};

let fetchSpy: MockInstance<typeof fetch>;

/** Answers each provider's requests with `answers`, the rest with {@link PERMANENT}. */
function stubProviders(
  answers: Partial<Record<Provider, (url: URL) => Response>>,
): Record<Provider, number> {
  const requests: Record<Provider, number> = { ncbi: 0, icite: 0, europepmc: 0, openalex: 0 };
  fetchSpy.mockImplementation(async (input) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const provider = PROVIDER_BY_HOST[url.hostname];
    if (!provider) throw new Error(`unexpected host ${url.hostname}`);
    requests[provider] += 1;
    return (answers[provider] ?? PERMANENT[provider])(url);
  });
  return requests;
}

interface FailedChain {
  attempted: { provider: string; reason: string; retryable: boolean }[];
  reason: string;
  recovery: { hint: string };
  retryable: boolean;
}

const textOf = (result: Awaited<ReturnType<typeof runToolContract>>) =>
  textBlocks(result.content as ContentBlock[])
    .map((b) => b.text)
    .join('\n');

/** Runs a call every provider fails, and returns its error payload and `content[]` text. */
async function failedChain(relationship: 'similar' | 'cited_by' | 'references') {
  const result = await runToolContract(findRelatedTool, { pmid: PMID, relationship });
  expect(result.isError).toBe(true);
  const { data } = (result.structuredContent as { error: { data: FailedChain } }).error;
  expect(data.reason).toBe('all_providers_failed');
  return { data, text: textOf(result) };
}

beforeEach(() => {
  fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unmocked fetch'));
  // No retries, so each provider's outcome is its first answer's.
  harness.ncbi = new NcbiService(
    new NcbiApiClient({ toolIdentifier: 'test', timeoutMs: 20_000 }),
    createPacer({ name: 'ncbi-test' }),
    new NcbiResponseHandler(),
    0,
    60_000,
  );
  harness.icite = new IciteService(new IciteApiClient(), 20_000, 0);
  harness.europepmc = new EuropePmcService(
    new EuropePmcApiClient({ timeoutMs: 20_000 }),
    createEuropePmcRequestQueue(0),
    0,
    45_000,
  );
  harness.openalex = new OpenAlexService(new OpenAlexApiClient({ timeoutMs: 20_000 }), 0, 45_000);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('pubmed_find_related records whether a later call can clear each provider failure (#351)', () => {
  it.each([
    ['ncbi', 'an HTTP 400 for a bad key', NCBI_BAD_KEY, 'unclassified_error', false],
    ['ncbi', 'an HTTP 404', status(404), 'unclassified_error', false],
    ['ncbi', 'an HTTP 429', status(429), 'ncbi_rate_limited', true],
    ['ncbi', 'an HTTP 500', status(500), 'ncbi_unreachable', true],
    ['ncbi', 'an HTTP 501', status(501), 'unclassified_error', false],
    ['ncbi', 'an HTTP 504', status(504), 'ncbi_timed_out', true],
    ['ncbi', 'a network failure', networkFailure, 'ncbi_unreachable', true],
    ['ncbi', 'a malformed body', body('<eLinkResult><LinkSet>'), 'ncbi_invalid_response', true],
    [
      'ncbi',
      'a not-found error',
      body('<eLinkResult><ERROR>cannot get document summary</ERROR></eLinkResult>'),
      'ncbi_resource_not_found',
      false,
    ],
    ['icite', 'an HTTP 403', status(403), 'unclassified_error', false],
    ['icite', 'an HTTP 429', status(429), 'rate_limited', true],
    ['icite', 'an HTTP 500', status(500), 'icite_unreachable', true],
    ['icite', 'an HTTP 501', status(501), 'unclassified_error', false],
    ['icite', 'an HTTP 504', status(504), 'icite_timed_out', true],
    ['icite', 'a body that is not JSON', body('<html></html>'), 'icite_invalid_response', true],
    [
      'icite',
      'a record for another PMID',
      json(200, { data: [{ pmid: 1, citation_count: 0, cited_by: null }] }),
      'icite_unrequested_record',
      false,
    ],
    ['europepmc', 'an HTTP 404', status(404), 'unclassified_error', false],
    ['europepmc', 'an HTTP 429', status(429), 'europepmc_rate_limited', true],
    ['europepmc', 'an HTTP 500', status(500), 'europepmc_unreachable', true],
    ['europepmc', 'an HTTP 501', status(501), 'unclassified_error', false],
    ['europepmc', 'an HTTP 504', status(504), 'europepmc_timed_out', true],
    ['europepmc', 'a body that is not JSON', body('<html>'), 'europepmc_invalid_response', true],
    [
      'europepmc',
      'an input rejection',
      json(200, { errCode: 1, errMsg: 'pageSize is too large' }),
      'europepmc_invalid_input',
      false,
    ],
    ['openalex', 'an HTTP 400', status(400), 'unclassified_error', false],
    ['openalex', 'an HTTP 401', status(401), 'openalex_auth_failed', false],
    ['openalex', 'an HTTP 403', status(403), 'unclassified_error', false],
    [
      'openalex',
      'an HTTP 403 for an inactive key',
      json(403, { code: 'key_not_activated' }),
      'openalex_auth_failed',
      false,
    ],
    ['openalex', 'an HTTP 429', status(429), 'rate_limited', true],
    [
      'openalex',
      'an HTTP 429 for a spent daily budget',
      json(429, { reason: 'daily_budget' }),
      'openalex_budget_exceeded',
      false,
    ],
    ['openalex', 'an HTTP 500', status(500), 'openalex_unreachable', true],
    ['openalex', 'an HTTP 501', status(501), 'unclassified_error', false],
    ['openalex', 'an HTTP 504', status(504), 'timed_out', true],
    ['openalex', 'a body that is not JSON', body('<html>'), 'openalex_invalid_response', true],
  ] as const)('%s answering %s', async (provider, _label, answer, reason, retryable) => {
    const requests = stubProviders({ [provider]: answer });

    const { data, text } = await failedChain('cited_by');

    const { message: _message, ...attempt } = data.attempted.find(
      (a) => a.provider === provider,
    ) as FailedChain['attempted'][number] & { message: string };
    expect(attempt).toEqual({ provider, reason, retryable });
    // Every other provider failed for good, so the call is worth repeating only for this one.
    expect(data.attempted.filter((a) => a.provider !== provider).map((a) => a.retryable)).toEqual([
      false,
      false,
      false,
    ]);
    expect(data.retryable).toBe(retryable);
    expect(text).toContain(
      `(reason all_providers_failed · ${retryable ? 'retryable' : 'not retryable'}`,
    );
    expect(requests).toEqual({ ncbi: 1, icite: 1, europepmc: 1, openalex: 1 });
  });
});

describe('pubmed_find_related advises a fully failed chain by what its failures allow (#351)', () => {
  const NONE = 'None of these failures is transient, so calling again now will fail the same way.';
  const ALL = 'Retry the transient failures after a brief delay.';

  it.each([
    {
      label: 'a bad NCBI key and a bad OpenAlex key',
      relationship: 'similar',
      answers: {},
      hint: `Providers attempted: NCBI (unclassified_error), OpenAlex (openalex_auth_failed). ${NONE}`,
      retryable: false,
    },
    {
      label: 'four permanent failures',
      relationship: 'cited_by',
      answers: {},
      hint: `Providers attempted: NCBI (unclassified_error), NIH iCite (unclassified_error), Europe PMC (unclassified_error), OpenAlex (openalex_auth_failed). ${NONE}`,
      retryable: false,
    },
    {
      label: 'NCBI down and a bad OpenAlex key',
      relationship: 'similar',
      answers: { ncbi: status(503) },
      hint: 'Providers attempted: NCBI (ncbi_unreachable), OpenAlex (openalex_auth_failed). Retry after a brief delay to reach NCBI; OpenAlex will fail the same way.',
      retryable: true,
    },
    {
      label: 'a bad NCBI key and OpenAlex down',
      relationship: 'similar',
      answers: { openalex: status(503) },
      hint: 'Providers attempted: NCBI (unclassified_error), OpenAlex (openalex_unreachable). Retry after a brief delay to reach OpenAlex; NCBI will fail the same way.',
      retryable: true,
    },
    {
      label: 'two failures of each kind',
      relationship: 'cited_by',
      answers: { ncbi: status(503), europepmc: status(503) },
      hint: 'Providers attempted: NCBI (ncbi_unreachable), NIH iCite (unclassified_error), Europe PMC (europepmc_unreachable), OpenAlex (openalex_auth_failed). Retry after a brief delay to reach NCBI and Europe PMC; NIH iCite and OpenAlex will fail the same way.',
      retryable: true,
    },
    {
      label: 'three transient failures and a bad OpenAlex key',
      relationship: 'cited_by',
      answers: { ncbi: status(503), icite: status(503), europepmc: status(503) },
      hint: 'Providers attempted: NCBI (ncbi_unreachable), NIH iCite (icite_unreachable), Europe PMC (europepmc_unreachable), OpenAlex (openalex_auth_failed). Retry after a brief delay to reach NCBI, NIH iCite, and Europe PMC; OpenAlex will fail the same way.',
      retryable: true,
    },
    {
      label: 'two transient failures',
      relationship: 'similar',
      answers: { ncbi: status(503), openalex: status(503) },
      hint: `Providers attempted: NCBI (ncbi_unreachable), OpenAlex (openalex_unreachable). ${ALL}`,
      retryable: true,
    },
  ] as const)(
    '$label: the hint and `retryable` agree on both surfaces',
    async ({ relationship, answers, hint, retryable }) => {
      stubProviders(answers);

      const { data, text } = await failedChain(relationship);

      expect(data.recovery.hint).toBe(hint);
      expect(data.retryable).toBe(retryable);
      expect(text).toContain(`Recovery: ${hint}`);
      expect(text).toContain(
        `(reason all_providers_failed · ${retryable ? 'retryable' : 'not retryable'}`,
      );
    },
  );

  it.each([
    [
      'a bad NCBI key',
      {},
      `Providers attempted: NCBI (unclassified_error), OpenAlex (provider_disabled). ${NONE} OpenAlex is turned off by server configuration and will not recover on retry.`,
      false,
    ],
    [
      'NCBI down',
      { ncbi: status(503) },
      `Providers attempted: NCBI (ncbi_unreachable), OpenAlex (provider_disabled). ${ALL} OpenAlex is turned off by server configuration and will not recover on retry.`,
      true,
    ],
  ] as const)(
    '%s with OpenAlex turned off: leaves OpenAlex to its own clause',
    async (_label, answers, hint, retryable) => {
      harness.openalex = undefined;
      stubProviders(answers);

      const { data, text } = await failedChain('similar');

      expect(data.recovery.hint).toBe(hint);
      expect(data.retryable).toBe(retryable);
      expect(data.attempted.map(({ provider, retryable: r }) => [provider, r])).toEqual([
        ['ncbi', retryable],
        ['openalex', false],
      ]);
      expect(text).toContain(`Recovery: ${hint}`);
    },
  );
});

describe('pubmed_find_related offers a retry for missing row metadata only when one can help', () => {
  const ELINK_XML =
    '<eLinkResult><LinkSet><LinkSetDb><LinkName>pubmed_pubmed</LinkName><Link><Id>101</Id></Link><Link><Id>102</Id></Link></LinkSetDb><LinkSetDb><LinkName>pubmed_pubmed_citedin</LinkName><Link><Id>102</Id></Link><Link><Id>101</Id></Link></LinkSetDb></LinkSet></eLinkResult>';
  const TRANSIENT =
    'Article metadata is temporarily unavailable (NCBI eSummary did not respond); returning related PMIDs only. Retry for full metadata, or use pubmed_fetch_articles.';
  const PERMANENT_NOTICE =
    'Article metadata is unavailable (NCBI eSummary failed); returning related PMIDs only. Try pubmed_fetch_articles for full metadata.';

  /** ELink answers two neighbors; the rows' ESummary answers `summary`. */
  const ncbiWith = (summary: Answer) => (url: URL) =>
    url.pathname.endsWith('/elink.fcgi') ? body(ELINK_XML)() : summary();

  async function page(args: Record<string, unknown>) {
    const result = await runToolContract(findRelatedTool, { pmid: PMID, ...args });
    expect(result.isError).toBeFalsy();
    const { articles, notice } = result.structuredContent as {
      articles: { pmid: string }[];
      notice: string;
    };
    return { pmids: articles.map((a) => a.pmid), notice, text: textOf(result) };
  }

  it.each([
    ['an HTTP 400 for a bad key', NCBI_BAD_KEY, PERMANENT_NOTICE],
    ['an HTTP 501', status(501), PERMANENT_NOTICE],
    [
      'a not-found error',
      body('<eSummaryResult><ERROR>cannot get document summary</ERROR></eSummaryResult>'),
      PERMANENT_NOTICE,
    ],
    ['an HTTP 503', status(503), TRANSIENT],
    ['an HTTP 429', status(429), TRANSIENT],
    ['a malformed body', body('<eSummaryResult><DocumentSummarySet>'), TRANSIENT],
  ])('ESummary answering %s', async (_label, summary, notice) => {
    stubProviders({ ncbi: ncbiWith(summary) });

    const result = await page({});

    expect(result.pmids).toEqual(['101', '102']);
    expect(result.notice).toBe(notice);
    expect(result.text).toContain(notice);
  });

  it.each([
    [
      'both failures permanent',
      status(501),
      'unclassified_error',
      NCBI_BAD_KEY,
      '',
      PERMANENT_NOTICE,
    ],
    [
      'both failures transient',
      status(503),
      'icite_unreachable',
      status(503),
      ' Retry after a brief delay for the merged list.',
      TRANSIENT,
    ],
    [
      'only the list failure permanent',
      status(501),
      'unclassified_error',
      status(503),
      '',
      TRANSIENT,
    ],
  ] as const)(
    'keeps the page-size, one-source list, and metadata notices together on both surfaces: %s',
    async (_label, icite, reason, summary, listRetry, metadata) => {
      stubProviders({ ncbi: ncbiWith(summary), icite });

      const result = await page({ relationship: 'cited_by', maxResults: 60 });

      const notice = `\`maxResults\` 60 is past the per-call cap of 50, so it is served at 50. NIH iCite did not answer (${reason}); these citing articles are NCBI ELink's alone and can miss ones NIH iCite lists.${listRetry} ${metadata}`;
      expect(result.pmids).toEqual(['102', '101']);
      expect(result.notice).toBe(notice);
      expect(result.text).toContain(notice);
    },
  );
});
