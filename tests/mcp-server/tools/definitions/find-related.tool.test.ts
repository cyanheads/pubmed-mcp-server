/**
 * @fileoverview Tests for the find-related tool — offset pagination (#36),
 * multi-source provider fallback (#63), the total match count in the header on
 * every return path (#147), Doc Type rendering (#146), the label an exhausted
 * OpenAlex Timeout or RateLimited reports — named by its code — and the reason
 * Europe PMC declares for one, in the coverage summary and the all-providers-failed
 * attempts (#160, #315), a 500-row page on every provider's window (#369), the
 * one call deadline every step shares, with a step that
 * had no time left reported not reached (#310), whether a retry can reach each
 * failed coverage fallback, in the trailer and the notice's retry guidance (#318), and
 * the `query` that filters the list before the page is cut (#370), whose ESearch steps
 * are tested at `_related-filter.test.ts`.
 * @module tests/mcp-server/tools/definitions/find-related.tool.test
 */

import { type ContentBlock, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, getEnrichment, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type {
  CitedByLoad,
  CitingList,
  CitingListCache,
  SingleFlight,
} from '@/mcp-server/tools/definitions/_cited-by.js';
import type { CallDeadline } from '@/services/call-deadline.js';
import type { IciteService } from '@/services/icite/icite-service.js';
import type { IciteCitedBy } from '@/services/icite/types.js';
import type { ESearchResult, ESummaryResult, ParsedBriefSummary } from '@/services/ncbi/types.js';

import { readCommonMark, textBlocks } from '../../../_helpers.js';
import {
  hangingUntilAborted,
  jsonResponse,
  stallingAfterHeaders,
  stubIciteFetch,
} from '../../../services/icite/_icite-fixtures.js';
import {
  BOOK_ESUMMARY_V1_XML,
  BOOK_ESUMMARY_XML,
  CHAPTER_DATES_ESUMMARY_XML,
  parseESummaryXml,
  VERSION_PAIR_ESUMMARY_V1_XML,
  VERSION_PAIR_ESUMMARY_V2_XML,
} from '../../../services/ncbi/parsing/_book-fixtures.js';
import { APOS_TITLE_ESUMMARY_XML } from '../../../services/ncbi/parsing/_entity-fixtures.js';
import {
  LANGUAGES_BY_PMID,
  LANGUAGES_ESUMMARY_XML,
} from '../../../services/ncbi/parsing/_language-fixtures.js';
import {
  NOTICES_ESUMMARY_XML,
  NOTICES_PMIDS,
} from '../../../services/ncbi/parsing/_notice-fixtures.js';

const mockELink = vi.fn();
const mockESummary = vi.fn();
const mockExtractBriefSummaries = vi.fn((): Promise<ParsedBriefSummary[]> => Promise.resolve([]));
const mockEpmcCitations = vi.fn();
const mockEpmcReferences = vi.fn();
const mockOaSimilar = vi.fn();
const mockOaCitedBy = vi.fn();
const mockOaReferences = vi.fn();
/** Asked only by a call with a `query` (#370). */
const mockESearch =
  vi.fn<(params: { term: string }, options: { signal: AbortSignal }) => Promise<ESearchResult>>();

vi.mock('@/services/ncbi/ncbi-service.js', () => ({
  getNcbiService: () => ({ eLink: mockELink, eSearch: mockESearch, eSummary: mockESummary }),
}));
vi.mock('@/services/ncbi/parsing/esummary-parser.js', () => ({
  extractBriefSummaries: mockExtractBriefSummaries,
}));
/**
 * Accessor-level mocks so a test can model an absent provider — Europe PMC
 * turned off via `EUROPEPMC_ENABLED=false`, or OpenAlex not configured — and
 * not only a provider that answers or throws.
 */
const epmcService = { citations: mockEpmcCitations, references: mockEpmcReferences };
const oaService = {
  similar: mockOaSimilar,
  citedBy: mockOaCitedBy,
  references: mockOaReferences,
};
const mockGetEpmcService = vi.fn((): unknown => epmcService);
const mockGetOaService = vi.fn((): unknown => oaService);

vi.mock('@/services/europe-pmc/europe-pmc-service.js', () => ({
  getEuropePmcService: () => mockGetEpmcService(),
}));
vi.mock('@/services/openalex/openalex-service.js', () => ({
  getOpenAlexServiceOptional: () => mockGetOaService(),
}));
/**
 * NIH iCite's citing list, the other half of the `cited_by` primary step (#339). It
 * answers `no_record` unless a test says otherwise, so a `cited_by` test that models
 * ELink alone is served ELink's list. A test that drives the real `IciteService`, with
 * only `fetch` stubbed, installs it as `mockIcite.service` (reset before every test).
 */
const mockIciteCitedBy = vi.fn(
  (..._args: [string, unknown, AbortSignal, CallDeadline]): Promise<IciteCitedBy> =>
    Promise.resolve({ kind: 'no_record' }),
);
const mockIcite: { service: Pick<IciteService, 'fetchCitedBy'> | undefined } = {
  service: undefined,
};
vi.mock('@/services/icite/icite-service.js', () => ({
  getIciteService: () => mockIcite.service ?? { fetchCitedBy: mockIciteCitedBy },
}));
/**
 * A fresh list cache and shared-load registries for every test (set in the
 * file-level `beforeEach` below), so one test's cached list never answers another's.
 */
const mockCitedBy: {
  cache?: CitingListCache;
  filterFlights?: SingleFlight<CitingList>;
  flights?: SingleFlight<CitedByLoad>;
} = {};
vi.mock('@/mcp-server/tools/definitions/_cited-by.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@/mcp-server/tools/definitions/_cited-by.js')>();
  return {
    ...actual,
    get citedByCache() {
      return mockCitedBy.cache;
    },
    get citedByFlights() {
      return mockCitedBy.flights;
    },
    get filterFlights() {
      return mockCitedBy.filterFlights;
    },
  };
});

const { findRelatedTool } = await import('@/mcp-server/tools/definitions/find-related.tool.js');
const citedBy = await import('@/mcp-server/tools/definitions/_cited-by.js');
const { IciteService: RealIciteService } = await vi.importActual<
  typeof import('@/services/icite/icite-service.js')
>('@/services/icite/icite-service.js');
const { IciteApiClient } = await import('@/services/icite/api-client.js');

beforeEach(() => {
  mockIcite.service = undefined;
  mockIciteCitedBy.mockReset();
  mockIciteCitedBy.mockResolvedValue({ kind: 'no_record' });
  mockCitedBy.cache = new citedBy.CitingListCache(
    citedBy.CITED_BY_CACHE_MAX_BYTES,
    citedBy.CITED_BY_CACHE_TTL_MS,
  );
  mockCitedBy.flights = new citedBy.SingleFlight<CitedByLoad>();
  mockCitedBy.filterFlights = new citedBy.SingleFlight<CitingList>();
  mockESearch.mockReset();
  mockESearch.mockRejectedValue(new Error('unmocked eSearch'));
});

/**
 * The real parser, reachable past the module mock above, so a test can drive an
 * upstream ESummary body end to end instead of stubbing the parsed result.
 */
const { extractBriefSummaries: realExtractBriefSummaries } = await vi.importActual<
  typeof import('@/services/ncbi/parsing/esummary-parser.js')
>('@/services/ncbi/parsing/esummary-parser.js');

/** Build a minimal NCBI eLink response with the given PMIDs. */
function eLinkResponse(pmids: string[], linkName = 'pubmed_pubmed') {
  return {
    eLinkResult: [
      {
        LinkSet: {
          LinkSetDb: {
            LinkName: linkName,
            Link: pmids.map((id) => ({ Id: id })),
          },
        },
      },
    ],
  };
}

type FindRelatedInput = Parameters<typeof findRelatedTool.handler>[0];
type FindRelatedCtx = Parameters<typeof findRelatedTool.handler>[1];

/**
 * The deadline every upstream call is handed beside its signal. The call-deadline
 * tests at the end of this file pin its values; elsewhere any deadline will do.
 */
const aDeadline = expect.objectContaining({
  expiresAt: expect.any(Number),
  totalMs: expect.any(Number),
});

/** Structured payload the `all_providers_failed` contract entry carries. */
interface AllProvidersFailedData {
  attempted: Array<{ provider: string; reason: string; retryable: boolean; message: string }>;
  reason: string;
  recovery?: { hint: string };
  relationship: string;
}

/** Narrows a thrown `all_providers_failed` payload for assertions. */
function failureData(error: McpError): AllProvidersFailedData {
  return error.data as unknown as AllProvidersFailedData;
}

/** Runs the handler expecting an `McpError`, and returns it for assertions. */
async function rejection(input: FindRelatedInput, ctx: FindRelatedCtx): Promise<McpError> {
  try {
    await findRelatedTool.handler(input, ctx);
  } catch (error) {
    if (error instanceof McpError) return error;
    throw error;
  }
  throw new Error('Expected the handler to throw an McpError.');
}

describe('findRelatedTool', () => {
  beforeEach(() => {
    mockELink.mockReset();
    mockESummary.mockReset();
    mockExtractBriefSummaries.mockReset();
    mockExtractBriefSummaries.mockResolvedValue([]);
    mockEpmcCitations.mockReset();
    mockEpmcReferences.mockReset();
    mockOaSimilar.mockReset();
    mockOaCitedBy.mockReset();
    mockOaReferences.mockReset();
    mockGetEpmcService.mockReset();
    mockGetEpmcService.mockReturnValue(epmcService);
    mockGetOaService.mockReset();
    mockGetOaService.mockReturnValue(oaService);
  });

  // ── Input schema ─────────────────────────────────────────────────────────

  it('validates input with defaults', () => {
    const input = findRelatedTool.input.parse({ pmid: '12345' });
    expect(input.pmid).toBe('12345');
    expect(input.relationship).toBe('similar');
    expect(input.maxResults).toBe(10);
    expect(input.offset).toBe(0);
  });

  it('rejects non-numeric PMIDs', () => {
    expect(() => findRelatedTool.input.parse({ pmid: 'abc' })).toThrow();
  });

  it('rejects non-numeric PMIDs with an actionable error message (issue #27)', () => {
    const parsed = findRelatedTool.input.safeParse({ pmid: 'abc' });
    expect(parsed.success).toBe(false);
    const message = parsed.error?.issues[0]?.message ?? '';
    expect(message).toMatch(/PMID/);
    expect(message).toMatch(/numeric/);
    expect(message).toContain('13054692');
  });

  it('names a PMC ID or DOI for what it is and routes it, on both surfaces (#355)', async () => {
    const rejected = async (pmid: string) => {
      const result = await runToolContract(findRelatedTool, { pmid });
      expect(result.isError).toBe(true);
      const { error } = result.structuredContent as { error: { code: number; message: string } };
      expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
      return [error.message, textBlocks(result.content as ContentBlock[])[0]?.text ?? ''];
    };
    const route =
      'Convert PMC IDs and DOIs to PMIDs with pubmed_convert_ids, or look up a DOI outside PMC with pubmed_search_articles.';

    for (const surface of await rejected('PMC3531190')) {
      expect(surface).toContain(
        `pmid: This is a PMC ID, not a PMID: its digits are not the article's PMID. ${route}`,
      );
    }
    for (const surface of await rejected('doi:10.1093/nar/gks1195')) {
      expect(surface).toContain(`pmid: This is a DOI, not a PMID. ${route}`);
    }
    for (const surface of await rejected('PMID:123')) {
      expect(surface).toContain('pmid: PMID must be a numeric identifier');
      expect(surface).not.toContain('pubmed_convert_ids');
    }
    expect(mockELink).not.toHaveBeenCalled();
  });

  // ── Offset pagination (#36) ────────────────────────────────────────────────

  it('offset=0 returns first window of PMIDs', async () => {
    const pmids = ['101', '102', '103', '104', '105'];
    mockELink.mockResolvedValue(eLinkResponse(pmids));
    mockESummary.mockResolvedValue({ eSummaryResult: {} });
    mockExtractBriefSummaries.mockResolvedValue([]);

    const ctx = createMockContext({ errors: findRelatedTool.errors });
    const input = findRelatedTool.input.parse({ pmid: '12345', maxResults: 2, offset: 0 });
    const result = await findRelatedTool.handler(input, ctx);

    expect(result.offset).toBe(0);
    expect(result.articles.map((a) => a.pmid)).toEqual(['101', '102']);
  });

  it('offset=2 returns different, non-overlapping window from offset=0', async () => {
    const pmids = ['101', '102', '103', '104', '105'];
    mockELink.mockResolvedValue(eLinkResponse(pmids));
    mockESummary.mockResolvedValue({ eSummaryResult: {} });
    mockExtractBriefSummaries.mockResolvedValue([]);

    // offset=0 run
    const ctx0 = createMockContext({ errors: findRelatedTool.errors });
    const input0 = findRelatedTool.input.parse({ pmid: '12345', maxResults: 2, offset: 0 });
    const result0 = await findRelatedTool.handler(input0, ctx0);

    // offset=2 run
    mockELink.mockResolvedValue(eLinkResponse(pmids));
    const ctx2 = createMockContext({ errors: findRelatedTool.errors });
    const input2 = findRelatedTool.input.parse({ pmid: '12345', maxResults: 2, offset: 2 });
    const result2 = await findRelatedTool.handler(input2, ctx2);

    expect(result0.articles.map((a) => a.pmid)).toEqual(['101', '102']);
    expect(result2.articles.map((a) => a.pmid)).toEqual(['103', '104']);
    // No overlap between the two windows
    const set0 = new Set(result0.articles.map((a) => a.pmid));
    for (const a of result2.articles) expect(set0.has(a.pmid)).toBe(false);
  });

  it('emits overshoot notice when offset >= totalCount on non-empty set', async () => {
    const pmids = ['101', '102', '103'];
    mockELink.mockResolvedValue(eLinkResponse(pmids));
    mockESummary.mockResolvedValue({ eSummaryResult: {} });
    mockExtractBriefSummaries.mockResolvedValue([]);

    const ctx = createMockContext({ errors: findRelatedTool.errors });
    // offset=10, totalCount=3 → overshoot
    const input = findRelatedTool.input.parse({ pmid: '12345', maxResults: 10, offset: 10 });
    await findRelatedTool.handler(input, ctx);

    expect(getEnrichment(ctx).notice).toBe(
      'Offset 10 exceeds totalCount (3). Reset offset to 0 or reduce it below 3 to page through results.',
    );
  });

  it('echoes offset in the output schema', async () => {
    mockELink.mockResolvedValue(eLinkResponse(['101', '102']));
    mockESummary.mockResolvedValue({ eSummaryResult: {} });
    mockExtractBriefSummaries.mockResolvedValue([]);

    const ctx = createMockContext({ errors: findRelatedTool.errors });
    const input = findRelatedTool.input.parse({ pmid: '12345', maxResults: 5, offset: 3 });
    const result = await findRelatedTool.handler(input, ctx);
    expect(result.offset).toBe(3);
  });

  it('format() header includes "Returned: N of T | Offset: Z"', () => {
    const blocks = textBlocks(
      findRelatedTool.format!({
        sourcePmid: '12345',
        relationship: 'similar',
        offset: 5,
        totalCount: 6,
        articles: [
          {
            pmid: '111',
            title: 'A',
            authors: 'B',
            source: 'C',
            pubDate: '2024',
            pubmedUrl: 'https://pubmed.ncbi.nlm.nih.gov/111/',
          },
        ],
      }),
    );
    const text = blocks[0]?.text ?? '';
    expect(text).toContain('**Returned:** 1 of 6 | **Offset:** 5');
    expect(text).toContain('**Relationship:** similar');
  });

  // ── Provider fallback (#63) ────────────────────────────────────────────────

  it('NCBI success: enrichment.source is "ncbi", no fallback notice', async () => {
    mockELink.mockResolvedValue(eLinkResponse(['111', '222']));
    mockESummary.mockResolvedValue({ eSummaryResult: {} });
    mockExtractBriefSummaries.mockResolvedValue([
      { pmid: '111', title: 'Art 1' },
      { pmid: '222', title: 'Art 2' },
    ]);

    const ctx = createMockContext({ errors: findRelatedTool.errors });
    const input = findRelatedTool.input.parse({ pmid: '12345', relationship: 'cited_by' });
    const result = await findRelatedTool.handler(input, ctx);

    expect(getEnrichment(ctx).source).toBe('ncbi');
    // No fallback notice (notice may still be set for other reasons, but not fallback)
    expect(getEnrichment(ctx).notice).toBeUndefined();
    expect(result.articles.length).toBe(2);
  });

  it('NCBI throws → EPMC serves cited_by: source is "europepmc", notice present', async () => {
    mockELink.mockRejectedValue(new McpError(JsonRpcErrorCode.ServiceUnavailable, 'NCBI down'));
    mockEpmcCitations.mockResolvedValue({
      pmids: ['333', '444'],
      totalCount: 50,
      hitCount: 50,
      droppedNoPmid: 0,
    });
    mockESummary.mockResolvedValue({ eSummaryResult: {} });
    mockExtractBriefSummaries.mockResolvedValue([
      { pmid: '333', title: 'EPMC Art 1' },
      { pmid: '444', title: 'EPMC Art 2' },
    ]);

    const ctx = createMockContext({ errors: findRelatedTool.errors });
    const input = findRelatedTool.input.parse({ pmid: '12345', relationship: 'cited_by' });
    const result = await findRelatedTool.handler(input, ctx);

    expect(getEnrichment(ctx).source).toBe('europepmc');
    expect(getEnrichment(ctx).notice).toBeDefined();
    expect(getEnrichment(ctx).notice).toContain('Europe PMC');
    expect(result.totalCount).toBe(2); // a page shorter than requested exhausts upstream, so the total is exact
    expect(result.articles[0]?.pmid).toBe('333');
  });

  it('NCBI throws for similar → EPMC skipped → OpenAlex serves: source is "openalex", notice present', async () => {
    mockELink.mockRejectedValue(new McpError(JsonRpcErrorCode.ServiceUnavailable, 'NCBI down'));
    // EPMC is not called for similar (epmcSupports returns false)
    mockOaSimilar.mockResolvedValue({ pmids: ['555', '666'], totalCount: 10 });
    mockESummary.mockResolvedValue({ eSummaryResult: {} });
    mockExtractBriefSummaries.mockResolvedValue([
      { pmid: '555', title: 'OA Art 1' },
      { pmid: '666', title: 'OA Art 2' },
    ]);

    const ctx = createMockContext({ errors: findRelatedTool.errors });
    const input = findRelatedTool.input.parse({ pmid: '12345', relationship: 'similar' });
    const result = await findRelatedTool.handler(input, ctx);

    expect(getEnrichment(ctx).source).toBe('openalex');
    expect(getEnrichment(ctx).notice).toBeDefined();
    expect(getEnrichment(ctx).notice).toContain('OpenAlex');
    expect(result.articles[0]?.pmid).toBe('555');
    // EPMC should NOT have been called for similar
    expect(mockEpmcCitations).not.toHaveBeenCalled();
    expect(mockEpmcReferences).not.toHaveBeenCalled();
  });

  it('NCBI throws, EPMC throws → OpenAlex serves: source is "openalex"', async () => {
    mockELink.mockRejectedValue(new McpError(JsonRpcErrorCode.ServiceUnavailable, 'NCBI down'));
    mockEpmcCitations.mockRejectedValue(
      new McpError(JsonRpcErrorCode.ServiceUnavailable, 'EPMC down'),
    );
    mockOaCitedBy.mockResolvedValue({ pmids: ['777'], totalCount: 5 });
    mockESummary.mockResolvedValue({ eSummaryResult: {} });
    mockExtractBriefSummaries.mockResolvedValue([{ pmid: '777', title: 'OA Art' }]);

    const ctx = createMockContext({ errors: findRelatedTool.errors });
    const input = findRelatedTool.input.parse({ pmid: '12345', relationship: 'cited_by' });
    const result = await findRelatedTool.handler(input, ctx);

    expect(getEnrichment(ctx).source).toBe('openalex');
    expect(result.articles[0]?.pmid).toBe('777');
  });

  it('NCBI throws, EPMC returns empty → OpenAlex serves (an empty fallback is not "served")', async () => {
    mockELink.mockRejectedValue(new McpError(JsonRpcErrorCode.ServiceUnavailable, 'NCBI down'));
    mockEpmcCitations.mockResolvedValue({
      pmids: [],
      totalCount: 0,
      hitCount: 0,
      droppedNoPmid: 0,
    });
    mockOaCitedBy.mockResolvedValue({ pmids: ['777'], totalCount: 9 });
    mockESummary.mockResolvedValue({ eSummaryResult: {} });
    mockExtractBriefSummaries.mockResolvedValue([{ pmid: '777', title: 'OA Art' }]);

    const ctx = createMockContext({ errors: findRelatedTool.errors });
    const input = findRelatedTool.input.parse({ pmid: '12345', relationship: 'cited_by' });
    const result = await findRelatedTool.handler(input, ctx);

    expect(getEnrichment(ctx).source).toBe('openalex');
    expect(result.articles[0]?.pmid).toBe('777');
  });

  it('OpenAlex serves an empty set for a PMID it does not index (issue #90)', async () => {
    // `OpenAlexApiClient.getWorkByPmid` converts an upstream 404 to `null`, so
    // `OpenAlexService.similar`'s `if (!work)` guard runs for the first time.
    // The tool degrades to an empty result set instead of reporting every
    // provider as failed.
    mockELink.mockRejectedValue(new McpError(JsonRpcErrorCode.ServiceUnavailable, 'NCBI down'));
    mockOaSimilar.mockResolvedValue({ pmids: [], totalCount: 0 });

    const ctx = createMockContext({ errors: findRelatedTool.errors });
    const input = findRelatedTool.input.parse({ pmid: '99999999', relationship: 'similar' });
    const result = await findRelatedTool.handler(input, ctx);

    expect(result.articles).toEqual([]);
    expect(getEnrichment(ctx).source).toBe('openalex');
    expect(result.totalCount).toBe(0);
    // An empty set is an answer: the caller is told OpenAlex served it.
    expect(getEnrichment(ctx).notice).toBe(
      'NCBI eLink unavailable — related articles served by OpenAlex (related_works — OpenAlex similarity, not PubMed’s neighbor algorithm).',
    );
    // No PMIDs to enrich — the eSummary round-trip is skipped entirely.
    expect(mockESummary).not.toHaveBeenCalled();
  });

  it('OpenAlex serves an empty cited_by set for a PMID it does not index (issue #90)', async () => {
    mockELink.mockRejectedValue(new McpError(JsonRpcErrorCode.ServiceUnavailable, 'NCBI down'));
    mockEpmcCitations.mockResolvedValue({
      pmids: [],
      totalCount: 0,
      hitCount: 0,
      droppedNoPmid: 0,
    });
    mockOaCitedBy.mockResolvedValue({ pmids: [], totalCount: 0 });

    const ctx = createMockContext({ errors: findRelatedTool.errors });
    const input = findRelatedTool.input.parse({ pmid: '99999999', relationship: 'cited_by' });
    const result = await findRelatedTool.handler(input, ctx);

    expect(result.articles).toEqual([]);
    expect(getEnrichment(ctx).source).toBe('openalex');
    expect(getEnrichment(ctx).notice).toBe(
      'NCBI eLink unavailable — related articles served by OpenAlex (cites: filter).',
    );
  });

  it('all eligible providers fail: throws all_providers_failed with the attempt chain (issue #103)', async () => {
    mockELink.mockRejectedValue(
      new McpError(JsonRpcErrorCode.ServiceUnavailable, 'NCBI down', {
        reason: 'ncbi_unreachable',
      }),
    );
    mockEpmcCitations.mockRejectedValue(
      new McpError(JsonRpcErrorCode.ServiceUnavailable, 'EPMC down', {
        reason: 'europepmc_unreachable',
      }),
    );
    mockOaCitedBy.mockRejectedValue(
      new McpError(JsonRpcErrorCode.ServiceUnavailable, 'OA down', {
        reason: 'openalex_unreachable',
      }),
    );

    const ctx = createMockContext({ errors: findRelatedTool.errors });
    const input = findRelatedTool.input.parse({ pmid: '12345', relationship: 'cited_by' });
    const error = await rejection(input, ctx);

    expect(error).toBeInstanceOf(McpError);
    expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    const data = failureData(error);
    expect(data.reason).toBe('all_providers_failed');
    expect(data.relationship).toBe('cited_by');
    // Every eligible provider is named with its own declared failure reason.
    expect(data.attempted).toEqual([
      { provider: 'ncbi', reason: 'ncbi_unreachable', retryable: true, message: 'NCBI down' },
      {
        provider: 'europepmc',
        reason: 'europepmc_unreachable',
        retryable: true,
        message: 'EPMC down',
      },
      { provider: 'openalex', reason: 'openalex_unreachable', retryable: true, message: 'OA down' },
    ]);
    expect(data.recovery?.hint).toContain('Retry');
    // No provider's health is asserted — only the outcomes actually observed.
    expect(data.recovery?.hint).not.toContain('remain available');
  });

  it('all_providers_failed: an NCBI network failure quoting its request URL names only the host', async () => {
    const { NcbiApiClient } = await import('@/services/ncbi/api-client.js');
    const client = new NcbiApiClient({
      toolIdentifier: 'test-tool',
      apiKey: 'sk-ncbi-secret',
      adminEmail: 'ops@example.org',
      timeoutMs: 5000,
    });
    const url =
      'https://eutils.ncbi.nlm.nih.gov/entrez/eutils/elink.fcgi?tool=test-tool&email=ops%40example.org&api_key=sk-ncbi-secret';
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(
      Object.assign(new TypeError(`Malformed_HTTP_Response fetching "${url}"`), {
        code: 'Malformed_HTTP_Response',
        path: url,
      }),
    );
    // The real client's rejection, as the service's eLink surfaces it.
    mockELink.mockImplementation(() => client.makeRequest('elink', { db: 'pubmed' }));
    mockEpmcCitations.mockRejectedValue(
      new McpError(JsonRpcErrorCode.ServiceUnavailable, 'EPMC down', {
        reason: 'europepmc_unreachable',
      }),
    );
    mockOaCitedBy.mockRejectedValue(
      new McpError(JsonRpcErrorCode.ServiceUnavailable, 'OA down', {
        reason: 'openalex_unreachable',
      }),
    );

    try {
      const ctx = createMockContext({ errors: findRelatedTool.errors });
      const input = findRelatedTool.input.parse({ pmid: '12345', relationship: 'cited_by' });
      const error = await rejection(input, ctx);

      expect(failureData(error).attempted[0]).toEqual({
        provider: 'ncbi',
        reason: 'ncbi_unreachable',
        retryable: true,
        message:
          'NCBI request failed: Malformed_HTTP_Response fetching "https://eutils.ncbi.nlm.nih.gov/…?…"',
      });
      const wire = JSON.stringify(error.data);
      for (const fragment of ['?tool=', 'sk-ncbi-secret', 'ops%40example.org']) {
        expect(wire).not.toContain(fragment);
      }
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('all_providers_failed omits a provider excluded by epmcSupports (issue #103)', async () => {
    mockELink.mockRejectedValue(
      new McpError(JsonRpcErrorCode.ServiceUnavailable, 'NCBI down', {
        reason: 'ncbi_unreachable',
      }),
    );
    mockOaSimilar.mockRejectedValue(
      new McpError(JsonRpcErrorCode.ServiceUnavailable, 'OA garbage', {
        reason: 'openalex_invalid_response',
      }),
    );

    const ctx = createMockContext({ errors: findRelatedTool.errors });
    const input = findRelatedTool.input.parse({ pmid: '12345', relationship: 'similar' });
    const error = await rejection(input, ctx);

    const data = failureData(error);
    expect(data.attempted.map((a) => a.provider)).toEqual(['ncbi', 'openalex']);
    expect(data.attempted.some((a) => a.provider === 'europepmc')).toBe(false);
    expect(data.attempted[1]?.reason).toBe('openalex_invalid_response');
    expect(mockEpmcCitations).not.toHaveBeenCalled();
    expect(mockEpmcReferences).not.toHaveBeenCalled();
  });

  it('all_providers_failed marks a config-disabled provider as unrecoverable (issue #103)', async () => {
    // EUROPEPMC_ENABLED=false — the accessor returns undefined.
    mockGetEpmcService.mockReturnValue(undefined);
    mockELink.mockRejectedValue(
      new McpError(JsonRpcErrorCode.ServiceUnavailable, 'NCBI down', {
        reason: 'ncbi_unreachable',
      }),
    );
    mockOaCitedBy.mockRejectedValue(
      new McpError(JsonRpcErrorCode.ServiceUnavailable, 'OA down', {
        reason: 'openalex_unreachable',
      }),
    );

    const ctx = createMockContext({ errors: findRelatedTool.errors });
    const input = findRelatedTool.input.parse({ pmid: '12345', relationship: 'cited_by' });
    const error = await rejection(input, ctx);

    const data = failureData(error);
    expect(data.attempted[1]).toMatchObject({
      provider: 'europepmc',
      reason: 'provider_disabled',
    });
    // A provider that is off by configuration must not be sold as retryable.
    expect(data.recovery?.hint).toContain('Europe PMC');
    expect(data.recovery?.hint).toContain('server configuration');
    expect(data.recovery?.hint).toMatch(/will not recover/i);
  });

  it('all_providers_failed reports an unconfigured OpenAlex as provider_disabled (issue #103)', async () => {
    mockGetOaService.mockReturnValue(undefined);
    mockELink.mockRejectedValue(
      new McpError(JsonRpcErrorCode.ServiceUnavailable, 'NCBI down', {
        reason: 'ncbi_unreachable',
      }),
    );
    mockEpmcCitations.mockRejectedValue(
      new McpError(JsonRpcErrorCode.ServiceUnavailable, 'EPMC down', {
        reason: 'europepmc_unreachable',
      }),
    );

    const ctx = createMockContext({ errors: findRelatedTool.errors });
    const input = findRelatedTool.input.parse({ pmid: '12345', relationship: 'cited_by' });
    const error = await rejection(input, ctx);

    const data = failureData(error);
    expect(data.attempted.map((a) => a.provider)).toEqual(['ncbi', 'europepmc', 'openalex']);
    expect(data.attempted[2]).toMatchObject({ provider: 'openalex', reason: 'provider_disabled' });
    expect(data.recovery?.hint).toContain('OpenAlex is turned off by server configuration');
  });

  it('serves a Europe PMC empty answer when OpenAlex then fails — an answer, not an outage (issue #103)', async () => {
    mockELink.mockRejectedValue(
      new McpError(JsonRpcErrorCode.ServiceUnavailable, 'NCBI down', {
        reason: 'ncbi_unreachable',
      }),
    );
    mockEpmcCitations.mockResolvedValue({
      pmids: [],
      totalCount: 0,
      hitCount: 0,
      droppedNoPmid: 0,
    });
    mockOaCitedBy.mockRejectedValue(
      new McpError(JsonRpcErrorCode.ServiceUnavailable, 'OA down', {
        reason: 'openalex_unreachable',
      }),
    );

    const ctx = createMockContext({ errors: findRelatedTool.errors });
    const input = findRelatedTool.input.parse({ pmid: '12345', relationship: 'cited_by' });
    const result = await findRelatedTool.handler(input, ctx);

    expect(result.articles).toEqual([]);
    expect(getEnrichment(ctx).source).toBe('europepmc');
    expect(result.totalCount).toBe(0);
    expect(String(getEnrichment(ctx).notice)).toContain('Europe PMC');
  });

  it('escapes upstream title and author markup in the rendered list, never in structuredContent (#102)', () => {
    const result = {
      sourcePmid: '1',
      relationship: 'similar' as const,
      offset: 0,
      articles: [
        {
          pmid: '2',
          title: '[click](https://example.test)',
          authors: 'A *B and C *D',
          pubmedUrl: 'https://pubmed.ncbi.nlm.nih.gov/2/',
        },
      ],
    };
    const blocks = findRelatedTool.format?.(result as never) as Array<{ text: string }> | undefined;
    const text = blocks?.[0]?.text ?? '';
    expect(text).toContain('\\[click\\](https://example.test)');
    expect(text).toContain('*A \\*B and C \\*D*');
    expect(result.articles[0]?.title).toBe('[click](https://example.test)');
  });

  it('carries a Europe PMC input rejection through as its own declared reason (#101, #103)', async () => {
    mockELink.mockRejectedValue(
      new McpError(JsonRpcErrorCode.ServiceUnavailable, 'NCBI down', {
        reason: 'ncbi_unreachable',
      }),
    );
    mockEpmcCitations.mockRejectedValue(
      new McpError(JsonRpcErrorCode.ValidationError, 'Europe PMC rejected the citations request', {
        reason: 'europepmc_invalid_input',
      }),
    );
    mockOaCitedBy.mockRejectedValue(
      new McpError(JsonRpcErrorCode.ServiceUnavailable, 'OA down', {
        reason: 'openalex_unreachable',
      }),
    );

    const ctx = createMockContext({ errors: findRelatedTool.errors });
    const input = findRelatedTool.input.parse({ pmid: '12345', relationship: 'cited_by' });
    const error = await rejection(input, ctx);

    const data = failureData(error);
    expect(data.attempted[1]?.reason).toBe('europepmc_invalid_input');
    expect(data.recovery?.hint).toContain('Europe PMC (europepmc_invalid_input)');
  });

  it('labels a provider failure with no declared reason as unclassified (issue #103)', async () => {
    mockELink.mockRejectedValue(new Error('socket hang up'));
    mockOaSimilar.mockRejectedValue(new Error('socket hang up'));

    const ctx = createMockContext({ errors: findRelatedTool.errors });
    const input = findRelatedTool.input.parse({ pmid: '12345', relationship: 'similar' });
    const error = await rejection(input, ctx);

    const data = failureData(error);
    expect(data.attempted).toEqual([
      {
        provider: 'ncbi',
        reason: 'unclassified_error',
        retryable: true,
        message: 'socket hang up',
      },
      {
        provider: 'openalex',
        reason: 'unclassified_error',
        retryable: true,
        message: 'socket hang up',
      },
    ]);
  });

  it('mirrors the all-providers-failed error onto both client surfaces (issue #103)', async () => {
    mockELink.mockRejectedValue(
      new McpError(JsonRpcErrorCode.ServiceUnavailable, 'NCBI down', {
        reason: 'ncbi_unreachable',
      }),
    );
    mockEpmcCitations.mockRejectedValue(
      new McpError(JsonRpcErrorCode.ServiceUnavailable, 'EPMC down', {
        reason: 'europepmc_unreachable',
      }),
    );
    mockOaCitedBy.mockRejectedValue(
      new McpError(JsonRpcErrorCode.ServiceUnavailable, 'OA down', {
        reason: 'openalex_unreachable',
      }),
    );

    const result = await runToolContract(findRelatedTool, {
      pmid: '12345',
      relationship: 'cited_by',
    });

    expect(result.isError).toBe(true);
    const structuredError = (
      result.structuredContent as { error?: { code?: number; data?: unknown } }
    )?.error;
    expect(structuredError?.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect((structuredError?.data as AllProvidersFailedData | undefined)?.reason).toBe(
      'all_providers_failed',
    );
    const text = textBlocks(result.content as ContentBlock[])
      .map((b) => b.text)
      .join('\n');
    expect(text).toContain('Error:');
    expect(text).toContain('Recovery:');
    expect(text).not.toContain('No related articles found.');
  });

  it('returns bare PMIDs + a notice when a fallback serves but eSummary enrichment fails', async () => {
    // NCBI eLink is down → EPMC serves the PMIDs, but the window-enrichment
    // eSummary (same NCBI host) also fails → degrade to bare PMIDs rather than
    // throwing, so the chain's resilience survives the enrichment step.
    mockELink.mockRejectedValue(new McpError(JsonRpcErrorCode.ServiceUnavailable, 'NCBI down'));
    mockEpmcCitations.mockResolvedValue({
      pmids: ['333', '444'],
      totalCount: 50,
      hitCount: 50,
      droppedNoPmid: 0,
    });
    mockESummary.mockRejectedValue(new McpError(JsonRpcErrorCode.ServiceUnavailable, 'NCBI down'));

    const ctx = createMockContext({ errors: findRelatedTool.errors });
    const input = findRelatedTool.input.parse({ pmid: '12345', relationship: 'cited_by' });
    const result = await findRelatedTool.handler(input, ctx);

    expect(getEnrichment(ctx).source).toBe('europepmc');
    expect(result.articles).toEqual([
      { pmid: '333', pubmedUrl: 'https://pubmed.ncbi.nlm.nih.gov/333/' },
      { pmid: '444', pubmedUrl: 'https://pubmed.ncbi.nlm.nih.gov/444/' },
    ]);
    // Both the provenance notice and the degradation notice survive (consolidated).
    expect(getEnrichment(ctx).notice).toContain('Europe PMC');
    expect(getEnrichment(ctx).notice).toContain('PMIDs only');
  });

  // ── Declared error surface ─────────────────────────────────────────────────

  describe('declared error surface', () => {
    /** A service-layer failure carrying one of the service-contract reasons. */
    const serviceFailure = (reason: string) =>
      new McpError(JsonRpcErrorCode.ServiceUnavailable, `${reason} upstream`, { reason });

    /** The top-level `data.reason` a call surfaces, or `undefined` when it succeeds. */
    async function topLevelReason(
      input: Parameters<typeof runToolContract<typeof findRelatedTool>>[1],
    ): Promise<string | undefined> {
      const result = await runToolContract(findRelatedTool, input);
      if (!result.isError) return;
      const error = (result.structuredContent as { error?: { data?: { reason?: string } } }).error;
      return error?.data?.reason;
    }

    it('absorbs every service-layer reason — none reaches the caller as the top-level reason', async () => {
      // Every provider in the chain fails.
      mockELink.mockRejectedValue(serviceFailure('queue_full'));
      mockEpmcCitations.mockRejectedValue(serviceFailure('europepmc_invalid_response'));
      mockOaCitedBy.mockRejectedValue(serviceFailure('openalex_invalid_response'));
      expect(await topLevelReason({ pmid: '12345', relationship: 'cited_by' })).toBe(
        'all_providers_failed',
      );

      // A fallback answers, then the window-enrichment ESummary fails.
      mockEpmcCitations.mockResolvedValue({
        pmids: ['333'],
        hitCount: 1,
        droppedNoPmid: 0,
      });
      mockESummary.mockRejectedValue(serviceFailure('ncbi_deadline_exceeded'));
      expect(await topLevelReason({ pmid: '12345', relationship: 'cited_by' })).toBeUndefined();

      // NCBI answers empty and the source-PMID ESummary fails.
      mockELink.mockResolvedValue({ eLinkResult: [{ LinkSet: {} }] });
      mockESummary.mockRejectedValue(serviceFailure('ncbi_invalid_response'));
      expect(await topLevelReason({ pmid: '12345', relationship: 'similar' })).toBeUndefined();

      // A confirmed source whose reference-coverage fallbacks both fail.
      mockESummary.mockResolvedValue({ eSummaryResult: {} });
      mockExtractBriefSummaries.mockResolvedValue([{ pmid: '12345', title: 'Source' }]);
      mockEpmcReferences.mockRejectedValue(serviceFailure('europepmc_unreachable'));
      mockOaReferences.mockRejectedValue(serviceFailure('openalex_unreachable'));
      expect(await topLevelReason({ pmid: '12345', relationship: 'references' })).toBeUndefined();
    });

    it('declares the reasons the `query` filter lets through beside the one the chain throws', () => {
      expect(findRelatedTool.errors?.map((entry) => entry.reason).sort()).toEqual([
        'all_providers_failed',
        'blank_query',
        'ncbi_deadline_exceeded',
        'ncbi_invalid_response',
        'ncbi_query_refused',
        'ncbi_rate_limited',
        'ncbi_resource_not_found',
        'ncbi_timed_out',
        'ncbi_unreachable',
        'queue_full',
      ]);
    });

    it.each(['ncbi_unreachable', 'ncbi_timed_out', 'ncbi_deadline_exceeded'])(
      'offers the unfiltered list on %s, which only the filter lets through',
      (reason) => {
        const entry = findRelatedTool.errors?.find((e) => e.reason === reason);
        expect(entry?.recovery).toContain('omit `query`');
        // The shared text's advice for a batch of IDs fits no input of this tool.
        expect(entry?.recovery).not.toContain('batch');
      },
    );
  });

  // ── Europe PMC paging + PMID-addressable disclosure (#101) ─────────────────

  describe('Europe PMC window paging (issue #101)', () => {
    beforeEach(() => {
      mockELink.mockRejectedValue(
        new McpError(JsonRpcErrorCode.ServiceUnavailable, 'NCBI down', {
          reason: 'ncbi_unreachable',
        }),
      );
      mockESummary.mockResolvedValue({ eSummaryResult: {} });
      mockExtractBriefSummaries.mockResolvedValue([]);
    });

    it('derives pageSize from the requested window instead of the old 100-row cap', async () => {
      mockEpmcCitations.mockResolvedValue({
        pmids: Array.from({ length: 130 }, (_, i) => String(1000 + i)),
        totalCount: 130,
        hitCount: 130,
        droppedNoPmid: 0,
      });

      const ctx = createMockContext({ errors: findRelatedTool.errors });
      const input = findRelatedTool.input.parse({
        pmid: '12345',
        relationship: 'cited_by',
        maxResults: 10,
        offset: 120,
      });
      const result = await findRelatedTool.handler(input, ctx);

      expect(mockEpmcCitations).toHaveBeenCalledWith(
        '12345',
        130,
        1,
        expect.any(AbortSignal),
        aDeadline,
      );
      expect(result.articles.map((a) => a.pmid)).toEqual(
        Array.from({ length: 10 }, (_, i) => String(1120 + i)),
      );
    });

    it('caps pageSize at the 1000-row Europe PMC ceiling and advances the page', async () => {
      const page1 = Array.from({ length: 1000 }, (_, i) => String(100000 + i));
      mockEpmcReferences
        .mockResolvedValueOnce({ pmids: page1, hitCount: 4000, totalCount: 4000, droppedNoPmid: 0 })
        .mockResolvedValueOnce({
          pmids: ['9001', '9002', '9003'],
          hitCount: 4000,
          totalCount: 4000,
          droppedNoPmid: 0,
        });

      const ctx = createMockContext({ errors: findRelatedTool.errors });
      const input = findRelatedTool.input.parse({
        pmid: '12345',
        relationship: 'references',
        maxResults: 2,
        offset: 1000,
      });
      const result = await findRelatedTool.handler(input, ctx);

      expect(mockEpmcReferences).toHaveBeenNthCalledWith(
        1,
        '12345',
        1000,
        1,
        expect.any(AbortSignal),
        aDeadline,
      );
      expect(mockEpmcReferences).toHaveBeenNthCalledWith(
        2,
        '12345',
        1000,
        2,
        expect.any(AbortSignal),
        aDeadline,
      );
      // Offsets index PMID-addressable rows across pages, never raw upstream rows.
      expect(result.articles.map((a) => a.pmid)).toEqual(['9001', '9002']);
      // A short final page means upstream is exhausted, so the total is exact.
      expect(result.totalCount).toBe(1003);
    });

    it('pulls further pages when dropped rows leave the window unfilled (issue #101)', async () => {
      // offset 80, maxResults 5 → pageSize 85. Page 1 serves 85 upstream rows,
      // 5 without a PMID, so the filtered array (80 rows) ends before the window.
      const page1 = Array.from({ length: 80 }, (_, i) => String(1000 + i));
      const page2 = Array.from({ length: 84 }, (_, i) => String(2000 + i));
      mockEpmcCitations
        .mockResolvedValueOnce({ pmids: page1, hitCount: 2055, totalCount: 2055, droppedNoPmid: 5 })
        .mockResolvedValueOnce({
          pmids: page2,
          hitCount: 2055,
          totalCount: 2055,
          droppedNoPmid: 1,
        });

      const ctx = createMockContext({ errors: findRelatedTool.errors });
      const input = findRelatedTool.input.parse({
        pmid: '12345',
        relationship: 'cited_by',
        maxResults: 5,
        offset: 80,
      });
      const result = await findRelatedTool.handler(input, ctx);

      expect(mockEpmcCitations).toHaveBeenNthCalledWith(
        1,
        '12345',
        85,
        1,
        expect.any(AbortSignal),
        aDeadline,
      );
      expect(mockEpmcCitations).toHaveBeenNthCalledWith(
        2,
        '12345',
        85,
        2,
        expect.any(AbortSignal),
        aDeadline,
      );
      expect(result.articles.map((a) => a.pmid)).toEqual(['2000', '2001', '2002', '2003', '2004']);
      expect(result.totalCount).toBe(2055);
      const notice = String(getEnrichment(ctx).notice);
      expect(notice).toContain('170 upstream rows');
      expect(notice).toContain('6 with no PubMed PMID');
    });

    it('explains an empty window when the page cap is reached before the offset (issue #101)', async () => {
      // Every page is full but carries no PMID, so ten pages never reach the window.
      mockEpmcCitations.mockResolvedValue({
        pmids: [],
        hitCount: 50000,
        totalCount: 50000,
        droppedNoPmid: 20,
      });

      const result = await runToolContract(findRelatedTool, {
        pmid: '12345',
        relationship: 'cited_by',
        maxResults: 5,
        offset: 15,
      });

      expect(mockEpmcCitations).toHaveBeenCalledTimes(10);
      const structured = result.structuredContent as {
        articles: unknown[];
        notice?: string;
        totalCount?: number;
      };
      expect(structured.articles).toEqual([]);
      expect(structured.totalCount).toBe(50000);
      // A lower offset reads a prefix of the same PMID-less rows, so none is advised.
      const sentence =
        'Europe PMC paging stopped after 10 pages without finding a row that carries a PubMed PMID.';
      expect(structured.notice).toContain(sentence);
      expect(structured.notice).not.toContain('lower the offset');
      const text = textBlocks(result.content as ContentBlock[])
        .map((b) => b.text)
        .join('\n');
      expect(text).toContain(sentence);
    });

    it('advises a lower offset when the page cap stops short of the offset', async () => {
      mockEpmcCitations
        .mockResolvedValueOnce({
          pmids: ['101', '102', '103'],
          hitCount: 50000,
          totalCount: 50000,
          droppedNoPmid: 17,
        })
        .mockResolvedValue({ pmids: [], hitCount: 50000, totalCount: 50000, droppedNoPmid: 20 });

      const result = await runToolContract(findRelatedTool, {
        pmid: '12345',
        relationship: 'cited_by',
        maxResults: 5,
        offset: 15,
      });

      expect(mockEpmcCitations).toHaveBeenCalledTimes(10);
      const structured = result.structuredContent as { articles: unknown[]; notice?: string };
      expect(structured.articles).toEqual([]);
      expect(structured.notice).toContain(
        'Europe PMC paging stopped after 10 pages, having found 3 PubMed-addressable rows, without reaching offset 15; lower the offset.',
      );
    });

    it('states the rows a page holds when the page cap stops inside the window', async () => {
      mockEpmcCitations
        .mockResolvedValueOnce({
          pmids: ['101', '102'],
          hitCount: 50000,
          totalCount: 50000,
          droppedNoPmid: 3,
        })
        .mockResolvedValue({ pmids: [], hitCount: 50000, totalCount: 50000, droppedNoPmid: 5 });

      const result = await runToolContract(findRelatedTool, {
        pmid: '12345',
        relationship: 'cited_by',
        maxResults: 5,
        offset: 0,
      });

      expect(mockEpmcCitations).toHaveBeenCalledTimes(10);
      const structured = result.structuredContent as {
        articles: Array<{ pmid: string }>;
        notice?: string;
      };
      expect(structured.articles.map((a) => a.pmid)).toEqual(['101', '102']);
      expect(structured.notice).toContain(
        'Europe PMC paging stopped after 10 pages, having found 2 PubMed-addressable rows, so this page holds rows 0–1 of the 0–4 requested.',
      );
      expect(structured.notice).not.toContain('offset 0');
    });

    it('discloses how many upstream rows in the fetched page had no PubMed PMID', async () => {
      mockEpmcCitations.mockResolvedValue({
        pmids: ['333', '444'],
        totalCount: 2,
        hitCount: 2,
        droppedNoPmid: 6,
      });
      mockExtractBriefSummaries.mockResolvedValue([
        { pmid: '333', title: 'Citing A' },
        { pmid: '444', title: 'Citing B' },
      ]);

      const ctx = createMockContext({ errors: findRelatedTool.errors });
      const input = findRelatedTool.input.parse({ pmid: '12345', relationship: 'cited_by' });
      const result = await findRelatedTool.handler(input, ctx);

      expect(getEnrichment(ctx).notice).toContain(
        'Europe PMC served 8 upstream rows for this request, 6 with no PubMed PMID',
      );
      expect(result.totalCount).toBe(2);
    });

    it('never returns an empty window on a served page without an explanatory notice', async () => {
      // Issue repro: 10 upstream rows, 1 without a PMID → 9 addressable; the
      // caller pages to offset 9 expecting the 10th item.
      mockEpmcReferences.mockResolvedValue({
        pmids: Array.from({ length: 9 }, (_, i) => String(200 + i)),
        totalCount: 9,
        hitCount: 9,
        droppedNoPmid: 1,
      });

      const ctx = createMockContext({ errors: findRelatedTool.errors });
      const input = findRelatedTool.input.parse({
        pmid: '40991282',
        relationship: 'references',
        maxResults: 10,
        offset: 9,
      });
      const result = await findRelatedTool.handler(input, ctx);

      expect(result.articles).toEqual([]);
      const notice = String(getEnrichment(ctx).notice);
      expect(notice).toContain('no PubMed PMID');
      expect(notice).toContain('Offset 9 exceeds totalCount (9)');
    });

    it('carries the excluded-row notice onto both client surfaces', async () => {
      mockEpmcCitations.mockResolvedValue({
        pmids: ['333'],
        totalCount: 1,
        hitCount: 1,
        droppedNoPmid: 2,
      });
      mockExtractBriefSummaries.mockResolvedValue([{ pmid: '333', title: 'Citing A' }]);

      const result = await runToolContract(findRelatedTool, {
        pmid: '12345',
        relationship: 'cited_by',
      });

      const structured = result.structuredContent as { notice?: string; totalCount?: number };
      expect(structured.notice).toContain('no PubMed PMID');
      expect(structured.totalCount).toBe(1);
      const text = textBlocks(result.content as ContentBlock[])
        .map((b) => b.text)
        .join('\n');
      expect(text).toContain('no PubMed PMID');
      expect(text).toContain('PMID 333');
    });
  });

  // ── OpenAlex window paging disclosure (#117) ───────────────────────────────

  describe('OpenAlex window paging disclosure (issue #117)', () => {
    beforeEach(() => {
      mockELink.mockRejectedValue(
        new McpError(JsonRpcErrorCode.ServiceUnavailable, 'NCBI down', {
          reason: 'ncbi_unreachable',
        }),
      );
      mockESummary.mockResolvedValue({ eSummaryResult: {} });
      mockExtractBriefSummaries.mockResolvedValue([]);
    });

    it('names OpenAlex when its rows were excluded for carrying no PubMed PMID', async () => {
      mockOaCitedBy.mockResolvedValue({
        pmids: ['333', '444'],
        totalCount: 2,
        droppedNoPmid: 6,
        reachCapped: false,
      });

      const result = await runToolContract(findRelatedTool, {
        pmid: '12345',
        relationship: 'cited_by',
      });

      const structured = result.structuredContent as { notice?: string };
      expect(structured.notice).toContain('OpenAlex served 8 upstream rows for this request');
      expect(structured.notice).toContain('6 with no PubMed PMID');
      // Europe PMC's own exclusion wording must not be pinned on OpenAlex.
      expect(structured.notice).not.toContain('non-MED');
      const text = textBlocks(result.content as ContentBlock[])
        .map((b) => b.text)
        .join('\n');
      expect(text).toContain('no PubMed PMID');
    });

    it('explains an empty OpenAlex window when the page cap is reached', async () => {
      mockOaCitedBy.mockResolvedValue({
        pmids: [],
        totalCount: 17394,
        droppedNoPmid: 1000,
        reachCapped: true,
      });

      const result = await runToolContract(findRelatedTool, {
        pmid: '22745249',
        relationship: 'cited_by',
        maxResults: 3,
        offset: 200,
      });

      const structured = result.structuredContent as {
        articles: unknown[];
        notice?: string;
        totalCount?: number;
      };
      expect(structured.articles).toEqual([]);
      expect(structured.totalCount).toBe(17394);
      expect(structured.notice).toContain(
        'OpenAlex paging stopped after 10 pages without finding a row that carries a PubMed PMID.',
      );
      expect(structured.notice).not.toContain('lower the offset');
      const text = textBlocks(result.content as ContentBlock[])
        .map((b) => b.text)
        .join('\n');
      expect(text).toContain('OpenAlex paging stopped after 10 pages');
    });

    it('serves a deep window OpenAlex reached, non-overlapping with the first page', async () => {
      const pmids = Array.from({ length: 291 }, (_, i) => String(9000 + i));
      mockOaCitedBy.mockResolvedValue({
        pmids,
        totalCount: 17394,
        droppedNoPmid: 9,
        reachCapped: false,
      });

      const deep = createMockContext({ errors: findRelatedTool.errors });
      const deepResult = await findRelatedTool.handler(
        findRelatedTool.input.parse({
          pmid: '22745249',
          relationship: 'cited_by',
          maxResults: 3,
          offset: 200,
        }),
        deep,
      );
      const firstPage = createMockContext({ errors: findRelatedTool.errors });
      const firstResult = await findRelatedTool.handler(
        findRelatedTool.input.parse({
          pmid: '22745249',
          relationship: 'cited_by',
          maxResults: 50,
          offset: 0,
        }),
        firstPage,
      );

      expect(deepResult.articles.map((a) => a.pmid)).toEqual(['9200', '9201', '9202']);
      const covered = new Set(firstResult.articles.map((a) => a.pmid));
      for (const a of deepResult.articles) expect(covered.has(a.pmid)).toBe(false);
    });

    it('reports the exact addressable total OpenAlex resolved for references', async () => {
      mockELink.mockResolvedValue(eLinkResponse([], 'pubmed_pubmed_refs'));
      mockESummary.mockResolvedValue({ eSummaryResult: {} });
      mockExtractBriefSummaries
        .mockResolvedValueOnce([{ pmid: '37952131', title: 'Non-PMC source' }])
        .mockResolvedValueOnce([]);
      mockEpmcReferences.mockResolvedValue({
        pmids: [],
        totalCount: 0,
        hitCount: 0,
        droppedNoPmid: 0,
      });
      mockOaReferences.mockResolvedValue({
        pmids: Array.from({ length: 150 }, (_, i) => String(4000 + i)),
        totalCount: 150,
        droppedNoPmid: 12,
        reachCapped: false,
      });

      const ctx = createMockContext({ errors: findRelatedTool.errors });
      const input = findRelatedTool.input.parse({
        pmid: '37952131',
        relationship: 'references',
        maxResults: 5,
        offset: 140,
      });
      const result = await findRelatedTool.handler(input, ctx);

      expect(mockOaReferences).toHaveBeenCalledWith(
        '37952131',
        145,
        expect.any(AbortSignal),
        aDeadline,
      );
      expect(result.articles.map((a) => a.pmid)).toEqual(['4140', '4141', '4142', '4143', '4144']);
      expect(result.totalCount).toBe(150);
      expect(String(getEnrichment(ctx).notice)).toContain('12 with no PubMed PMID');
    });
  });

  // ── Reference-coverage provider failures (#118) ────────────────────────────

  describe('reference coverage failures (issue #118)', () => {
    beforeEach(() => {
      // NCBI answers successfully with an empty reference list for a valid,
      // confirmed, non-PMC source — the only way into this branch.
      mockELink.mockResolvedValue({ eLinkResult: [{ LinkSet: {} }] });
      mockESummary.mockResolvedValue({ eSummaryResult: {} });
      mockExtractBriefSummaries.mockResolvedValue([{ pmid: '39248309', title: 'Non-PMC source' }]);
    });

    const referencesInput = { pmid: '39248309', relationship: 'references' as const };

    it('discloses that coverage could not be checked when both fallbacks throw', async () => {
      mockEpmcReferences.mockRejectedValue(
        new McpError(JsonRpcErrorCode.ServiceUnavailable, 'EPMC down', {
          reason: 'europepmc_unreachable',
        }),
      );
      mockOaReferences.mockRejectedValue(
        new McpError(JsonRpcErrorCode.ServiceUnavailable, 'OA down', {
          reason: 'openalex_unreachable',
        }),
      );

      const result = await runToolContract(findRelatedTool, { ...referencesInput, maxResults: 3 });

      const structured = result.structuredContent as {
        articles: unknown[];
        coverageFailures?: Array<{ provider: string; reason: string; retryable: boolean }>;
        notice?: string;
        source?: string;
        totalCount?: number;
      };
      // NCBI answered, so the success shape is preserved exactly.
      expect(structured.articles).toEqual([]);
      expect(structured.source).toBe('ncbi');
      expect(structured.totalCount).toBe(0);
      expect(structured.coverageFailures).toEqual([
        { provider: 'europepmc', reason: 'europepmc_unreachable', retryable: true },
        { provider: 'openalex', reason: 'openalex_unreachable', retryable: true },
      ]);
      // Neither failed provider is described as having answered.
      expect(structured.notice).toContain('via NCBI.');
      expect(structured.notice).not.toContain('via NCBI, Europe PMC, or OpenAlex');
      expect(structured.notice).toContain('Reference coverage could not be fully checked');
      expect(structured.notice).toContain('Europe PMC (europepmc_unreachable)');
      expect(structured.notice).toContain('OpenAlex (openalex_unreachable)');
      expect(structured.notice).toContain('Retry after a brief delay');
      const text = textBlocks(result.content as ContentBlock[])
        .map((b) => b.text)
        .join('\n');
      expect(text).toContain('Reference coverage could not be fully checked');
      expect(text).toContain('Coverage not checked:');
      expect(text).toContain('OpenAlex (openalex_unreachable)');
    });

    it('separates the provider that answered empty from the one that failed', async () => {
      mockEpmcReferences.mockResolvedValue({
        pmids: [],
        totalCount: 0,
        hitCount: 0,
        droppedNoPmid: 0,
      });
      mockOaReferences.mockRejectedValue(
        new McpError(JsonRpcErrorCode.ServiceUnavailable, 'OA garbage', {
          reason: 'openalex_invalid_response',
        }),
      );

      const ctx = createMockContext({ errors: findRelatedTool.errors });
      await findRelatedTool.handler(findRelatedTool.input.parse(referencesInput), ctx);

      const enrichment = getEnrichment(ctx);
      expect(enrichment.coverageFailures).toEqual([
        { provider: 'openalex', reason: 'openalex_invalid_response', retryable: true },
      ]);
      const notice = String(enrichment.notice);
      expect(notice).toContain('via NCBI or Europe PMC.');
      expect(notice).toContain('OpenAlex (openalex_invalid_response) did not answer');
    });

    it('marks a configuration-disabled fallback as unrecoverable', async () => {
      // EUROPEPMC_ENABLED=false — the accessor returns undefined.
      mockGetEpmcService.mockReturnValue(undefined);
      mockOaReferences.mockResolvedValue({
        pmids: [],
        totalCount: 0,
        droppedNoPmid: 0,
        reachCapped: false,
      });

      const ctx = createMockContext({ errors: findRelatedTool.errors });
      await findRelatedTool.handler(findRelatedTool.input.parse(referencesInput), ctx);

      const enrichment = getEnrichment(ctx);
      expect(enrichment.coverageFailures).toEqual([
        { provider: 'europepmc', reason: 'provider_disabled', retryable: false },
      ]);
      const notice = String(enrichment.notice);
      expect(notice).toContain('via NCBI or OpenAlex.');
      expect(notice).toContain('turned off by server configuration');
      expect(notice).toContain('will not recover on retry');
      // Nothing to retry, so no retry guidance is offered.
      expect(notice).not.toContain('Retry after a brief delay');
    });

    it('keeps a failure on record when the other fallback serves references', async () => {
      mockExtractBriefSummaries
        .mockReset()
        .mockResolvedValueOnce([{ pmid: '39248309', title: 'Non-PMC source' }])
        .mockResolvedValueOnce([{ pmid: '888', title: 'Ref A' }]);
      mockEpmcReferences.mockRejectedValue(
        new McpError(JsonRpcErrorCode.ServiceUnavailable, 'EPMC down', {
          reason: 'europepmc_unreachable',
        }),
      );
      mockOaReferences.mockResolvedValue({
        pmids: ['888'],
        totalCount: 1,
        droppedNoPmid: 0,
        reachCapped: false,
      });

      const ctx = createMockContext({ errors: findRelatedTool.errors });
      const result = await findRelatedTool.handler(
        findRelatedTool.input.parse(referencesInput),
        ctx,
      );

      expect(result.articles.map((a) => a.pmid)).toEqual(['888']);
      expect(getEnrichment(ctx).source).toBe('openalex');
      expect(getEnrichment(ctx).coverageFailures).toEqual([
        { provider: 'europepmc', reason: 'europepmc_unreachable', retryable: true },
      ]);
      // References were found, so nothing claims the check came up short.
      expect(String(getEnrichment(ctx).notice)).not.toContain('could not be fully checked');
    });

    it('reports an unclassified fallback failure without leaking its message', async () => {
      mockEpmcReferences.mockRejectedValue(
        new Error('connect ECONNREFUSED https://www.ebi.ac.uk/europepmc/webservices/rest?key=abc'),
      );
      mockOaReferences.mockRejectedValue(new Error('socket hang up'));

      const result = await runToolContract(findRelatedTool, referencesInput);

      const serialized = JSON.stringify(result);
      expect(serialized).not.toContain('ECONNREFUSED');
      expect(serialized).not.toContain('ebi.ac.uk');
      expect(serialized).not.toContain('socket hang up');
      const structured = result.structuredContent as {
        coverageFailures?: Array<{ reason: string; retryable: boolean }>;
      };
      expect(structured.coverageFailures).toEqual([
        { provider: 'europepmc', reason: 'unclassified_error', retryable: true },
        { provider: 'openalex', reason: 'unclassified_error', retryable: true },
      ]);
    });

    /**
     * Runs the real OpenAlex service behind a stubbed global fetch, so the reason
     * reaching the coverage summary is the one its retry loop stamps on exhaustion.
     * (#160)
     */
    it.each([
      ['429', 'rate_limited', { status: 429, headers: { 'retry-after': '5' } }],
      ['504', 'timed_out', { status: 504 }],
    ])(
      'labels an exhausted OpenAlex %s as %s, still retryable (#160)',
      async (_status, reason, init) => {
        const { OpenAlexService } = await vi.importActual<
          typeof import('@/services/openalex/openalex-service.js')
        >('@/services/openalex/openalex-service.js');
        const { OpenAlexApiClient } = await import('@/services/openalex/api-client.js');
        mockGetOaService.mockReturnValue(
          new OpenAlexService(new OpenAlexApiClient({ timeoutMs: 20_000 }), 0, 45_000),
        );
        mockEpmcReferences.mockResolvedValue({
          pmids: [],
          totalCount: 0,
          hitCount: 0,
          droppedNoPmid: 0,
        });
        const fetchSpy = vi
          .spyOn(globalThis, 'fetch')
          .mockImplementation(() => Promise.resolve(new Response('', init)));

        try {
          const result = await runToolContract(findRelatedTool, referencesInput);

          const structured = result.structuredContent as {
            coverageFailures?: Array<{ provider: string; reason: string; retryable: boolean }>;
            notice?: string;
          };
          expect(structured.coverageFailures).toEqual([
            { provider: 'openalex', reason, retryable: true },
          ]);
          expect(structured.notice).toContain(`OpenAlex (${reason}) did not answer`);
          expect(structured.notice).toContain('Retry after a brief delay');
          const text = textBlocks(result.content as ContentBlock[])
            .map((b) => b.text)
            .join('\n');
          expect(text).toContain(`OpenAlex (${reason})`);
          expect(text).not.toContain('openalex_unreachable');
          expect(text).not.toContain('unclassified_error');
          expect(fetchSpy).toHaveBeenCalledTimes(1);
        } finally {
          fetchSpy.mockRestore();
        }
      },
    );

    /** The real Europe PMC service and its pacer, with no retries, behind the stubbed fetch. */
    async function useRealEuropePmcService() {
      const { EuropePmcService } = await vi.importActual<
        typeof import('@/services/europe-pmc/europe-pmc-service.js')
      >('@/services/europe-pmc/europe-pmc-service.js');
      const { EuropePmcApiClient } = await import('@/services/europe-pmc/api-client.js');
      const { createEuropePmcRequestQueue } = await import(
        '@/services/europe-pmc/request-queue.js'
      );
      mockGetEpmcService.mockReturnValue(
        new EuropePmcService(
          new EuropePmcApiClient({ timeoutMs: 20_000 }),
          createEuropePmcRequestQueue(0),
          0,
          45_000,
        ),
      );
    }

    /**
     * Europe PMC's own declared reasons, through its real service and pacer: an
     * exhausted Timeout is `europepmc_timed_out`, and a 429 — retries spent, or
     * never retried because its Retry-After outlasts the backoff cap — is
     * `europepmc_rate_limited`. Both are declared retryable. (#315)
     */
    const EPMC_FAILURES = [
      ['exhausted 504', 'europepmc_timed_out', { status: 504 }],
      ['exhausted 429', 'europepmc_rate_limited', { status: 429, headers: { 'retry-after': '5' } }],
      [
        '429 with a Retry-After past the backoff cap',
        'europepmc_rate_limited',
        { status: 429, headers: { 'retry-after': '120' } },
      ],
    ] as const;

    it.each(EPMC_FAILURES)(
      'labels a Europe PMC %s as %s, still retryable',
      async (_label, reason, init) => {
        await useRealEuropePmcService();
        mockOaReferences.mockResolvedValue({
          pmids: [],
          totalCount: 0,
          droppedNoPmid: 0,
          reachCapped: false,
        });
        const fetchSpy = vi
          .spyOn(globalThis, 'fetch')
          .mockImplementation(() => Promise.resolve(new Response('', init)));

        try {
          const result = await runToolContract(findRelatedTool, referencesInput);

          const structured = result.structuredContent as {
            coverageFailures?: Array<{ provider: string; reason: string; retryable: boolean }>;
            notice?: string;
          };
          expect(structured.coverageFailures).toEqual([
            { provider: 'europepmc', reason, retryable: true },
          ]);
          expect(structured.notice).toContain(`Europe PMC (${reason}) did not answer`);
          expect(structured.notice).toContain('Retry after a brief delay');
          const text = textBlocks(result.content as ContentBlock[])
            .map((b) => b.text)
            .join('\n');
          expect(text).toContain(`Europe PMC (${reason}) did not answer`);
          expect(fetchSpy).toHaveBeenCalledTimes(1);
        } finally {
          fetchSpy.mockRestore();
        }
      },
    );

    it.each(EPMC_FAILURES)(
      'names a Europe PMC %s as %s in attempted[] when every provider fails',
      async (_label, reason, init) => {
        await useRealEuropePmcService();
        // What an exhausted NCBI HTTP 504 reaches the chain as.
        mockELink.mockRejectedValue(
          new McpError(JsonRpcErrorCode.Timeout, 'NCBI timed out', { reason: 'ncbi_timed_out' }),
        );
        mockOaCitedBy.mockRejectedValue(new McpError(JsonRpcErrorCode.Timeout, 'OA timed out'));
        const fetchSpy = vi
          .spyOn(globalThis, 'fetch')
          .mockImplementation(() => Promise.resolve(new Response('', init)));

        try {
          const ctx = createMockContext({ errors: findRelatedTool.errors });
          const input = findRelatedTool.input.parse({ pmid: '12345', relationship: 'cited_by' });
          const error = await rejection(input, ctx);

          expect(failureData(error).attempted).toEqual([
            {
              provider: 'ncbi',
              reason: 'ncbi_timed_out',
              retryable: true,
              message: 'NCBI timed out',
            },
            {
              provider: 'europepmc',
              reason,
              retryable: true,
              message: expect.stringContaining('Status: '),
            },
            // A reason-less Timeout is named by its code.
            {
              provider: 'openalex',
              reason: 'timed_out',
              retryable: true,
              message: 'OA timed out',
            },
          ]);
          expect(failureData(error).recovery?.hint).toContain(
            `NCBI (ncbi_timed_out), Europe PMC (${reason}), OpenAlex (timed_out)`,
          );
          expect(fetchSpy).toHaveBeenCalledTimes(1);
        } finally {
          fetchSpy.mockRestore();
        }
      },
    );

    it('reports a fallback failure the upstream marked not retryable as not retryable', async () => {
      mockEpmcReferences.mockResolvedValue({
        pmids: [],
        totalCount: 0,
        hitCount: 0,
        droppedNoPmid: 0,
      });
      mockOaReferences.mockRejectedValue(
        new McpError(JsonRpcErrorCode.ServiceUnavailable, 'Fetch failed. Status: 501', {
          status: 501,
          retryable: false,
        }),
      );

      const ctx = createMockContext({ errors: findRelatedTool.errors });
      await findRelatedTool.handler(findRelatedTool.input.parse(referencesInput), ctx);

      const enrichment = getEnrichment(ctx);
      expect(enrichment.coverageFailures).toEqual([
        { provider: 'openalex', reason: 'unclassified_error', retryable: false },
      ]);
      expect(String(enrichment.notice)).not.toContain('Retry after a brief delay');
    });

    /**
     * A reason-less failure that a later call can clear stays retryable even where the
     * framework's own retry loop would not repeat it: a pacer shed asks the caller to
     * wait and call again, and a caller-side deadline leaves a later call its own.
     */
    it.each([
      [
        'a shed request queue',
        new McpError(JsonRpcErrorCode.RateLimited, 'queue full', {
          reason: 'pacer_shed',
          retryAfter: 2,
        }),
        'pacer_shed',
      ],
      [
        'a caller-side deadline',
        new McpError(JsonRpcErrorCode.Timeout, 'caller deadline', {
          errorSource: 'FetchSignalTimeout',
        }),
        'timed_out',
      ],
    ])('keeps %s retryable', async (_label, failure, reason) => {
      mockEpmcReferences.mockResolvedValue({
        pmids: [],
        totalCount: 0,
        hitCount: 0,
        droppedNoPmid: 0,
      });
      mockOaReferences.mockRejectedValue(failure);

      const ctx = createMockContext({ errors: findRelatedTool.errors });
      await findRelatedTool.handler(findRelatedTool.input.parse(referencesInput), ctx);

      expect(getEnrichment(ctx).coverageFailures).toEqual([
        { provider: 'openalex', reason, retryable: true },
      ]);
    });

    /**
     * `fetchWithTimeout` follows redirects itself and fails a chain it refuses with a
     * code outside the transient set — a loop as `ValidationError`
     * (`too_many_redirects`), a 3xx with no `Location` as `InvalidRequest` — which a
     * retry would only repeat. Real Europe PMC service behind the stubbed fetch.
     */
    it.each([
      [
        'a redirect loop',
        (input: string | URL | Request) => Response.redirect(String(input), 302),
        'too_many_redirects',
      ],
      [
        'a redirect with no Location',
        () => new Response(null, { status: 302 }),
        'unclassified_error',
      ],
    ])('reports %s on a fallback as not retryable', async (_label, answer, reason) => {
      await useRealEuropePmcService();
      mockOaReferences.mockResolvedValue({
        pmids: [],
        totalCount: 0,
        droppedNoPmid: 0,
        reachCapped: false,
      });
      const fetchSpy = vi
        .spyOn(globalThis, 'fetch')
        .mockImplementation((input) => Promise.resolve(answer(input)));

      try {
        const result = await runToolContract(findRelatedTool, referencesInput);

        const structured = result.structuredContent as {
          coverageFailures?: Array<{ provider: string; reason: string; retryable: boolean }>;
          notice?: string;
        };
        expect(structured.coverageFailures).toEqual([
          { provider: 'europepmc', reason, retryable: false },
        ]);
        expect(structured.notice).not.toContain('Retry after a brief delay');
        const text = textBlocks(result.content as ContentBlock[])
          .map((b) => b.text)
          .join('\n');
        expect(text).toContain(`Europe PMC (${reason}, not retryable)`);
      } finally {
        fetchSpy.mockRestore();
      }
    });

    describe('whether a retry can reach each failed fallback (issue #318)', () => {
      const epmcUnreachable = new McpError(JsonRpcErrorCode.ServiceUnavailable, 'EPMC down', {
        reason: 'europepmc_unreachable',
      });
      const epmcInvalidInput = new McpError(JsonRpcErrorCode.ValidationError, 'EPMC refused', {
        reason: 'europepmc_invalid_input',
      });
      const oaUnreachable = new McpError(JsonRpcErrorCode.ServiceUnavailable, 'OA down', {
        reason: 'openalex_unreachable',
      });
      // What the OpenAlex client rethrows for an HTTP 501: no reason, not retryable.
      const oaNotImplemented = new McpError(
        JsonRpcErrorCode.ServiceUnavailable,
        'Fetch failed. Status: 501',
        { status: 501, retryable: false },
      );
      const oaBudgetExceeded = new McpError(
        JsonRpcErrorCode.RateLimited,
        'OpenAlex daily budget exceeded.',
        { reason: 'openalex_budget_exceeded', retryable: false, retryAfter: '24078' },
      );
      const oaAuthFailed = new McpError(
        JsonRpcErrorCode.Unauthorized,
        'OpenAlex rejected the API key.',
        { reason: 'openalex_auth_failed', retryable: false },
      );

      /**
       * Both fallbacks fail as given (`undefined` turns Europe PMC off by
       * configuration): the `coverageFailures` they leave, the trailer line, and the
       * coverage sentence that ends the notice.
       */
      const SETS = [
        [
          'every failed fallback is retryable',
          epmcUnreachable,
          oaUnreachable,
          [
            { provider: 'europepmc', reason: 'europepmc_unreachable', retryable: true },
            { provider: 'openalex', reason: 'openalex_unreachable', retryable: true },
          ],
          '**Coverage not checked:** Europe PMC (europepmc_unreachable, retryable), OpenAlex (openalex_unreachable, retryable)',
          'Europe PMC (europepmc_unreachable), OpenAlex (openalex_unreachable) did not answer. Retry after a brief delay to complete the coverage check.',
        ],
        [
          'no failed fallback is retryable',
          epmcInvalidInput,
          oaNotImplemented,
          [
            { provider: 'europepmc', reason: 'europepmc_invalid_input', retryable: false },
            { provider: 'openalex', reason: 'unclassified_error', retryable: false },
          ],
          '**Coverage not checked:** Europe PMC (europepmc_invalid_input, not retryable), OpenAlex (unclassified_error, not retryable)',
          'Europe PMC (europepmc_invalid_input), OpenAlex (unclassified_error) did not answer.',
        ],
        [
          'only Europe PMC is retryable',
          epmcUnreachable,
          oaNotImplemented,
          [
            { provider: 'europepmc', reason: 'europepmc_unreachable', retryable: true },
            { provider: 'openalex', reason: 'unclassified_error', retryable: false },
          ],
          '**Coverage not checked:** Europe PMC (europepmc_unreachable, retryable), OpenAlex (unclassified_error, not retryable)',
          'Europe PMC (europepmc_unreachable), OpenAlex (unclassified_error) did not answer. Retry after a brief delay to check Europe PMC.',
        ],
        [
          'only OpenAlex is retryable, Europe PMC turned off',
          undefined,
          oaUnreachable,
          [
            { provider: 'europepmc', reason: 'provider_disabled', retryable: false },
            { provider: 'openalex', reason: 'openalex_unreachable', retryable: true },
          ],
          '**Coverage not checked:** Europe PMC (provider_disabled, not retryable), OpenAlex (openalex_unreachable, retryable)',
          'Europe PMC (provider_disabled), OpenAlex (openalex_unreachable) did not answer. Retry after a brief delay to check OpenAlex. Europe PMC is turned off by server configuration and will not recover on retry.',
        ],
        [
          'OpenAlex daily budget is exhausted and Europe PMC fails non-retryably',
          epmcInvalidInput,
          oaBudgetExceeded,
          [
            { provider: 'europepmc', reason: 'europepmc_invalid_input', retryable: false },
            { provider: 'openalex', reason: 'openalex_budget_exceeded', retryable: false },
          ],
          '**Coverage not checked:** Europe PMC (europepmc_invalid_input, not retryable), OpenAlex (openalex_budget_exceeded, not retryable)',
          'Europe PMC (europepmc_invalid_input), OpenAlex (openalex_budget_exceeded) did not answer.',
        ],
        [
          'OpenAlex auth failed and Europe PMC is retryable',
          epmcUnreachable,
          oaAuthFailed,
          [
            { provider: 'europepmc', reason: 'europepmc_unreachable', retryable: true },
            { provider: 'openalex', reason: 'openalex_auth_failed', retryable: false },
          ],
          '**Coverage not checked:** Europe PMC (europepmc_unreachable, retryable), OpenAlex (openalex_auth_failed, not retryable)',
          'Europe PMC (europepmc_unreachable), OpenAlex (openalex_auth_failed) did not answer. Retry after a brief delay to check Europe PMC.',
        ],
      ] as const;

      it.each([
        ['openalex_budget_exceeded', oaBudgetExceeded],
        [
          'openalex_budget_exceeded',
          new McpError(JsonRpcErrorCode.RateLimited, 'OpenAlex daily budget exceeded.', {
            reason: 'openalex_budget_exceeded',
          }),
        ],
        ['openalex_auth_failed', oaAuthFailed],
      ] as const)(
        'surfaces %s alone in coverageFailures as retryable: false with no retry prompt',
        async (reason, oaFailure) => {
          mockEpmcReferences.mockResolvedValue({ pmids: [], hitCount: 0, droppedNoPmid: 0 });
          mockOaReferences.mockRejectedValue(oaFailure);

          const result = await runToolContract(findRelatedTool, referencesInput);
          const structured = result.structuredContent as {
            coverageFailures?: unknown[];
            notice?: string;
          };
          const text = textBlocks(result.content as ContentBlock[])
            .map((b) => b.text)
            .join('\n');

          expect(structured.coverageFailures).toEqual([
            { provider: 'openalex', reason, retryable: false },
          ]);
          expect(text.split('\n')).toContain(
            `**Coverage not checked:** OpenAlex (${reason}, not retryable)`,
          );
          expect(structured.notice).toContain(
            `Reference coverage could not be fully checked — OpenAlex (${reason}) did not answer.`,
          );
          expect(structured.notice).not.toMatch(/\bRetry\b/i);
          expect(text).not.toMatch(/\bRetry\b/i);
        },
      );

      async function checkCoverage(epmcFailure: McpError | undefined, oaFailure: McpError) {
        if (epmcFailure) mockEpmcReferences.mockRejectedValue(epmcFailure);
        else mockGetEpmcService.mockReturnValue(undefined);
        mockOaReferences.mockRejectedValue(oaFailure);
        const result = await runToolContract(findRelatedTool, referencesInput);
        const structured = result.structuredContent as {
          coverageFailures?: unknown[];
          notice?: string;
        };
        const notice = structured.notice ?? '';
        return {
          coverage: notice.slice(notice.indexOf('Reference coverage could not be fully checked')),
          coverageFailures: structured.coverageFailures,
          text: textBlocks(result.content as ContentBlock[])
            .map((b) => b.text)
            .join('\n'),
        };
      }

      it.each(SETS)(
        'marks every trailer entry retryable or not when %s',
        async (_label, epmc, oa, coverageFailures, trailer) => {
          const result = await checkCoverage(epmc, oa);

          expect(result.coverageFailures).toEqual(coverageFailures);
          expect(result.text.split('\n')).toContain(trailer);
        },
      );

      it.each(SETS)(
        'retries in the notice only what a retry can reach when %s',
        async (_label, epmc, oa, _coverageFailures, _trailer, outcomes) => {
          const result = await checkCoverage(epmc, oa);

          const sentence = `Reference coverage could not be fully checked — ${outcomes}`;
          expect(result.coverage).toBe(sentence);
          expect(result.text).toContain(sentence);
        },
      );
    });

    it('names an all-providers-failed attempt by its code when it carries no reason', async () => {
      mockELink.mockRejectedValue(
        new McpError(JsonRpcErrorCode.RateLimited, 'NCBI 429', { retryAfter: '2' }),
      );
      mockOaSimilar.mockRejectedValue(new McpError(JsonRpcErrorCode.Timeout, 'OA timed out'));

      const ctx = createMockContext({ errors: findRelatedTool.errors });
      const input = findRelatedTool.input.parse({ pmid: '12345', relationship: 'similar' });
      const error = await rejection(input, ctx);

      expect(failureData(error).attempted).toEqual([
        { provider: 'ncbi', reason: 'rate_limited', retryable: true, message: 'NCBI 429' },
        { provider: 'openalex', reason: 'timed_out', retryable: true, message: 'OA timed out' },
      ]);
      expect(failureData(error).recovery?.hint).toContain(
        'NCBI (rate_limited), OpenAlex (timed_out)',
      );
    });
  });

  // ── Existing behavior preserved ───────────────────────────────────────────

  it('returns empty without notice for valid source with no related articles', async () => {
    mockELink.mockResolvedValue({ eLinkResult: [{ LinkSet: {} }] });
    mockESummary.mockResolvedValue({ eSummaryResult: {} });
    mockExtractBriefSummaries.mockResolvedValue([
      { pmid: '12345', title: 'Existing article with no related items' },
    ]);

    const ctx = createMockContext({ errors: findRelatedTool.errors });
    const input = findRelatedTool.input.parse({ pmid: '12345' });
    const result = await findRelatedTool.handler(input, ctx);

    expect(result.articles).toEqual([]);
    expect(result.totalCount).toBe(0);
    expect(getEnrichment(ctx).notice).toBeUndefined();
  });

  describe('ELink <ERROR> payload', () => {
    it('disambiguates an invalid source PMID via ESummary and emits a not-found notice', async () => {
      mockELink.mockResolvedValue({ eLinkResult: [{ ERROR: 'Invalid PMID' }] });
      mockESummary.mockResolvedValue({ eSummaryResult: {} });
      mockExtractBriefSummaries.mockResolvedValue([]);

      const ctx = createMockContext({ errors: findRelatedTool.errors });
      const input = findRelatedTool.input.parse({ pmid: '99999999999' });
      const result = await findRelatedTool.handler(input, ctx);

      expect(result.totalCount).toBe(0);
      expect(result.articles).toEqual([]);
      expect(getEnrichment(ctx).notice).toContain('99999999999');
      expect(getEnrichment(ctx).notice).toContain('not found in PubMed');
    });

    it('returns empty without notice when ELink ERROR fires for a valid PMID with no related items', async () => {
      mockELink.mockResolvedValue({ eLinkResult: [{ ERROR: 'Empty result - nothing to do' }] });
      mockESummary.mockResolvedValue({ eSummaryResult: {} });
      mockExtractBriefSummaries.mockResolvedValue([
        { pmid: '12345', title: 'Valid source with no related items' },
      ]);

      const ctx = createMockContext({ errors: findRelatedTool.errors });
      const input = findRelatedTool.input.parse({ pmid: '12345' });
      const result = await findRelatedTool.handler(input, ctx);

      expect(result.totalCount).toBe(0);
      expect(getEnrichment(ctx).notice).toBeUndefined();
    });
  });

  it('uses neighbor + pubmed_pubmed linkname for similar and enriches results', async () => {
    mockELink.mockResolvedValue({
      eLinkResult: [
        {
          LinkSet: {
            LinkSetDb: {
              LinkName: 'pubmed_pubmed',
              Link: [
                { Id: '12345' }, // source PMID — filtered out
                { Id: '0' }, // sentinel — filtered out
                { Id: '222' },
                { Id: { '#text': '111' } }, // exercise the {'#text': ...} Id shape
              ],
            },
          },
        },
      ],
    });
    mockESummary.mockResolvedValue({ eSummaryResult: {} });
    mockExtractBriefSummaries.mockResolvedValue([
      {
        pmid: '222',
        title: 'First Related Article',
        authors: 'Jones A',
        source: 'Science',
        pubDate: '2023',
      },
      {
        pmid: '111',
        title: 'Second Related Article',
        authors: 'Smith J',
        source: 'Nature',
        pubDate: '2024',
      },
    ]);

    const ctx = createMockContext({ errors: findRelatedTool.errors });
    const input = findRelatedTool.input.parse({ pmid: '12345', maxResults: 2 });
    const result = await findRelatedTool.handler(input, ctx);

    expect(mockELink).toHaveBeenCalledWith(
      {
        dbfrom: 'pubmed',
        db: 'pubmed',
        id: '12345',
        cmd: 'neighbor',
        linkname: 'pubmed_pubmed',
        retmode: 'xml',
      },
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(mockESummary).toHaveBeenCalledWith(
      { db: 'pubmed', version: '2.0', retmode: 'xml', id: '222,111' },
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(result.totalCount).toBe(2);
    expect(result.articles).toEqual([
      {
        pmid: '222',
        title: 'First Related Article',
        authors: 'Jones A',
        source: 'Science',
        pubDate: '2023',
        pubmedUrl: 'https://pubmed.ncbi.nlm.nih.gov/222/',
      },
      {
        pmid: '111',
        title: 'Second Related Article',
        authors: 'Smith J',
        source: 'Nature',
        pubDate: '2024',
        pubmedUrl: 'https://pubmed.ncbi.nlm.nih.gov/111/',
      },
    ]);
  });

  it('uses cited_by linkname', async () => {
    mockELink.mockResolvedValue({
      eLinkResult: [
        {
          LinkSet: {
            LinkSetDb: { LinkName: 'pubmed_pubmed_citedin', Link: { Id: '222' } },
          },
        },
      ],
    });
    mockESummary.mockResolvedValue({ eSummaryResult: {} });
    mockExtractBriefSummaries.mockResolvedValue([
      { pmid: '222', title: 'Citing Article', authors: 'Taylor R' },
    ]);

    const ctx = createMockContext({ errors: findRelatedTool.errors });
    const input = findRelatedTool.input.parse({ pmid: '12345', relationship: 'cited_by' });
    const result = await findRelatedTool.handler(input, ctx);

    expect(mockELink).toHaveBeenCalledWith(
      {
        dbfrom: 'pubmed',
        db: 'pubmed',
        id: '12345',
        retmode: 'xml',
        cmd: 'neighbor',
        linkname: 'pubmed_pubmed_citedin',
      },
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(result.articles[0]).toEqual({
      pmid: '222',
      title: 'Citing Article',
      authors: 'Taylor R',
      source: undefined,
      pubDate: undefined,
      pubmedUrl: 'https://pubmed.ncbi.nlm.nih.gov/222/',
    });
  });

  it('uses the references linkname for reference lookups', async () => {
    mockELink.mockResolvedValue({ eLinkResult: [{ LinkSet: {} }] });
    mockESummary.mockResolvedValue({ eSummaryResult: {} });
    mockExtractBriefSummaries.mockResolvedValue([
      { pmid: '12345', title: 'Source', pmcId: 'PMC9999' },
    ]);
    // Valid source, empty NCBI refs → the references fallback runs; keep both empty.
    mockEpmcReferences.mockResolvedValue({
      pmids: [],
      totalCount: 0,
      hitCount: 0,
      droppedNoPmid: 0,
    });
    mockOaReferences.mockResolvedValue({ pmids: [], totalCount: 0 });

    const ctx = createMockContext({ errors: findRelatedTool.errors });
    const input = findRelatedTool.input.parse({ pmid: '12345', relationship: 'references' });
    const result = await findRelatedTool.handler(input, ctx);

    expect(mockELink).toHaveBeenCalledWith(
      {
        dbfrom: 'pubmed',
        db: 'pubmed',
        id: '12345',
        retmode: 'xml',
        cmd: 'neighbor',
        linkname: 'pubmed_pubmed_refs',
      },
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(result.totalCount).toBe(0);
  });

  describe('references coverage for non-PMC sources (issues #42, #63)', () => {
    it('serves references from EPMC when NCBI has none (non-PMC source, #63 coverage)', async () => {
      mockELink.mockResolvedValue({ eLinkResult: [{ LinkSet: {} }] });
      mockESummary.mockResolvedValue({ eSummaryResult: {} });
      // 1st extract = source disambiguation; 2nd = window enrichment.
      mockExtractBriefSummaries
        .mockResolvedValueOnce([{ pmid: '37952131', title: 'Non-PMC source' }])
        .mockResolvedValueOnce([
          { pmid: '888', title: 'Ref A' },
          { pmid: '999', title: 'Ref B' },
        ]);
      mockEpmcReferences.mockResolvedValue({
        pmids: ['888', '999'],
        totalCount: 149,
        hitCount: 149,
        droppedNoPmid: 0,
      });

      const ctx = createMockContext({ errors: findRelatedTool.errors });
      const input = findRelatedTool.input.parse({ pmid: '37952131', relationship: 'references' });
      const result = await findRelatedTool.handler(input, ctx);

      expect(getEnrichment(ctx).source).toBe('europepmc');
      expect(result.totalCount).toBe(2); // a page shorter than requested exhausts upstream, so the total is exact
      expect(getEnrichment(ctx).notice).toContain('Europe PMC');
      expect(result.articles.map((a) => a.pmid)).toEqual(['888', '999']);
      // EPMC served first — OpenAlex is not consulted.
      expect(mockOaReferences).not.toHaveBeenCalled();
    });

    it('serves references from OpenAlex when NCBI and EPMC both have none', async () => {
      mockELink.mockResolvedValue({ eLinkResult: [{ LinkSet: {} }] });
      mockESummary.mockResolvedValue({ eSummaryResult: {} });
      mockExtractBriefSummaries
        .mockResolvedValueOnce([{ pmid: '37952131', title: 'Non-PMC source' }])
        .mockResolvedValueOnce([{ pmid: '890', title: 'Ref X' }]);
      mockEpmcReferences.mockResolvedValue({
        pmids: [],
        totalCount: 0,
        hitCount: 0,
        droppedNoPmid: 0,
      });
      mockOaReferences.mockResolvedValue({ pmids: ['890'], totalCount: 150 });

      const ctx = createMockContext({ errors: findRelatedTool.errors });
      const input = findRelatedTool.input.parse({ pmid: '37952131', relationship: 'references' });
      const result = await findRelatedTool.handler(input, ctx);

      expect(getEnrichment(ctx).source).toBe('openalex');
      expect(getEnrichment(ctx).notice).toContain('OpenAlex');
      expect(result.articles[0]?.pmid).toBe('890');
    });

    it('notices when references are unavailable everywhere (non-PMC source)', async () => {
      mockELink.mockResolvedValue({ eLinkResult: [{ LinkSet: {} }] });
      mockESummary.mockResolvedValue({ eSummaryResult: {} });
      mockExtractBriefSummaries.mockResolvedValue([
        { pmid: '37952131', title: 'Non-PMC source' /* no pmcId */ },
      ]);
      mockEpmcReferences.mockResolvedValue({
        pmids: [],
        totalCount: 0,
        hitCount: 0,
        droppedNoPmid: 0,
      });
      mockOaReferences.mockResolvedValue({ pmids: [], totalCount: 0 });

      const ctx = createMockContext({ errors: findRelatedTool.errors });
      const input = findRelatedTool.input.parse({ pmid: '37952131', relationship: 'references' });
      const result = await findRelatedTool.handler(input, ctx);

      // EPMC + OpenAlex were both consulted before giving up.
      expect(mockEpmcReferences).toHaveBeenCalled();
      expect(mockOaReferences).toHaveBeenCalled();
      expect(result.totalCount).toBe(0);
      expect(getEnrichment(ctx).notice).toContain('37952131');
      expect(getEnrichment(ctx).notice).toContain('OpenAlex');
      expect(getEnrichment(ctx).notice).toContain('pubmed_fetch_articles');
    });

    it('notices with the PMCID when a PMC source has no references anywhere', async () => {
      mockELink.mockResolvedValue({ eLinkResult: [{ LinkSet: {} }] });
      mockESummary.mockResolvedValue({ eSummaryResult: {} });
      mockExtractBriefSummaries.mockResolvedValue([
        { pmid: '12345', title: 'PMC source', pmcId: 'PMC12345' },
      ]);
      mockEpmcReferences.mockResolvedValue({
        pmids: [],
        totalCount: 0,
        hitCount: 0,
        droppedNoPmid: 0,
      });
      mockOaReferences.mockResolvedValue({ pmids: [], totalCount: 0 });

      const ctx = createMockContext({ errors: findRelatedTool.errors });
      const input = findRelatedTool.input.parse({ pmid: '12345', relationship: 'references' });
      await findRelatedTool.handler(input, ctx);

      expect(getEnrichment(ctx).notice).toBeDefined();
      expect(getEnrichment(ctx).notice).toContain('PMCID PMC12345');
    });

    /**
     * Exact wording for the case where both fallbacks answer — not just throw-free
     * but genuinely empty. Pinned verbatim: this is the string a failed provider
     * must never be able to produce, so it has to stay stable while the failure
     * path grows its own wording.
     */
    it('words a genuine double-empty answer identically for both source kinds', async () => {
      mockELink.mockResolvedValue({ eLinkResult: [{ LinkSet: {} }] });
      mockESummary.mockResolvedValue({ eSummaryResult: {} });
      mockEpmcReferences.mockResolvedValue({
        pmids: [],
        totalCount: 0,
        hitCount: 0,
        droppedNoPmid: 0,
      });
      mockOaReferences.mockResolvedValue({ pmids: [], totalCount: 0 });

      mockExtractBriefSummaries.mockResolvedValue([{ pmid: '37952131', title: 'Non-PMC source' }]);
      const noPmcCtx = createMockContext({ errors: findRelatedTool.errors });
      await findRelatedTool.handler(
        findRelatedTool.input.parse({ pmid: '37952131', relationship: 'references' }),
        noPmcCtx,
      );
      expect(getEnrichment(noPmcCtx).notice).toBe(
        'No reference list available for PMID 37952131 via NCBI, Europe PMC, or OpenAlex. Use pubmed_fetch_articles to inspect the article record, or try relationship: "similar" / "cited_by".',
      );

      mockExtractBriefSummaries.mockResolvedValue([
        { pmid: '12345', title: 'PMC source', pmcId: 'PMC12345' },
      ]);
      const pmcCtx = createMockContext({ errors: findRelatedTool.errors });
      await findRelatedTool.handler(
        findRelatedTool.input.parse({ pmid: '12345', relationship: 'references' }),
        pmcCtx,
      );
      expect(getEnrichment(pmcCtx).notice).toBe(
        'No reference list found for PMID 12345 (PMCID PMC12345) via NCBI, Europe PMC, or OpenAlex.',
      );
    });

    it('omits notice for similar / cited_by empty results when source PMID is valid', async () => {
      mockELink.mockResolvedValue({ eLinkResult: [{ LinkSet: {} }] });
      mockESummary.mockResolvedValue({ eSummaryResult: {} });
      mockExtractBriefSummaries.mockResolvedValue([{ pmid: '12345', title: 'Valid source' }]);

      const ctx = createMockContext({ errors: findRelatedTool.errors });
      const input = findRelatedTool.input.parse({ pmid: '12345', relationship: 'similar' });
      await findRelatedTool.handler(input, ctx);

      expect(getEnrichment(ctx).notice).toBeUndefined();
      expect(mockESummary).toHaveBeenCalledTimes(1);
    });

    /**
     * ESummary as the endpoint answers: the requested PMIDs only, in the wire
     * format `version` selects, from the verbatim four-record capture pair.
     */
    function versionPairEsummary(params: {
      id?: string;
      version?: string;
    }): Promise<ESummaryResult> {
      const ids = new Set(String(params.id).split(','));
      const result = parseESummaryXml(
        params.version === '2.0' ? VERSION_PAIR_ESUMMARY_V2_XML : VERSION_PAIR_ESUMMARY_V1_XML,
      );
      const set = result.DocumentSummarySet;
      if (set) {
        set.DocumentSummary = [set.DocumentSummary].flat().filter((d) => ids.has(d['@_uid']));
      }
      if (result.DocSum) {
        result.DocSum = [result.DocSum].flat().filter((d) => ids.has(String(d.Id)));
      }
      return Promise.resolve(result);
    }

    it('treats a whole Bookshelf book, which ESummary gives no Title, as found', async () => {
      // PMID 40825089 has no similar records. ESummary 2.0 names it in BookTitle
      // beside an empty Title; the version 1 DocSum has an empty Title and no
      // BookTitle at all, so the record reads as unknown there.
      mockELink.mockResolvedValue({ eLinkResult: [{ LinkSet: {} }] });
      mockESummary.mockImplementation(versionPairEsummary);
      mockExtractBriefSummaries.mockImplementation(realExtractBriefSummaries);

      const ctx = createMockContext({ errors: findRelatedTool.errors });
      const input = findRelatedTool.input.parse({ pmid: '40825089', relationship: 'similar' });
      const result = await findRelatedTool.handler(input, ctx);

      expect(result.totalCount).toBe(0);
      expect(getEnrichment(ctx).notice).toBeUndefined();
    });

    it('still reports a source ESummary answers with an error entry as missing', async () => {
      // An unknown PMID's `<DocumentSummary>` carries only its uid and an error.
      mockELink.mockResolvedValue({ eLinkResult: [{ LinkSet: {} }] });
      mockESummary.mockResolvedValue({ eSummaryResult: {} });
      mockExtractBriefSummaries.mockResolvedValue([{ pmid: '99999999999', authorNames: [] }]);

      const ctx = createMockContext({ errors: findRelatedTool.errors });
      const input = findRelatedTool.input.parse({ pmid: '99999999999', relationship: 'similar' });
      await findRelatedTool.handler(input, ctx);

      expect(getEnrichment(ctx).notice).toContain('not found in PubMed');
    });

    it('falls back gracefully when the ESummary lookup fails (transport error)', async () => {
      mockELink.mockResolvedValue({ eLinkResult: [{ LinkSet: {} }] });
      mockESummary.mockRejectedValue(new Error('NCBI down'));

      const ctx = createMockContext({ errors: findRelatedTool.errors });
      const input = findRelatedTool.input.parse({ pmid: '12345', relationship: 'references' });
      const result = await findRelatedTool.handler(input, ctx);

      expect(result.totalCount).toBe(0);
      expect(getEnrichment(ctx).notice).toBeUndefined();
    });

    it('emits invalid-PMID notice when source ESummary returns nothing', async () => {
      mockELink.mockResolvedValue({ eLinkResult: [{ LinkSet: {} }] });
      mockESummary.mockResolvedValue({ eSummaryResult: {} });
      mockExtractBriefSummaries.mockResolvedValue([]);

      const ctx = createMockContext({ errors: findRelatedTool.errors });
      const input = findRelatedTool.input.parse({
        pmid: '99999999999',
        relationship: 'references',
      });
      await findRelatedTool.handler(input, ctx);

      expect(getEnrichment(ctx).notice).toContain('99999999999');
      expect(getEnrichment(ctx).notice).toContain('not found in PubMed');
      // Invalid-source notice supersedes the references-specific hint.
      expect(getEnrichment(ctx).notice).not.toContain('PMC');
    });

    it('renders the empty state; the recovery notice is enrichment, not format output', () => {
      const blocks = textBlocks(
        findRelatedTool.format!({
          sourcePmid: '37952131',
          relationship: 'references',
          offset: 0,
          totalCount: 0,
          articles: [],
        }),
      );
      const text = blocks[0]?.text ?? '';
      expect(text).toContain('No related articles found.');
      expect(text).not.toContain('Reference lists require');
    });
  });

  it('formats output with articles', () => {
    const blocks = textBlocks(
      findRelatedTool.format!({
        sourcePmid: '12345',
        relationship: 'similar',
        offset: 0,
        totalCount: 1,
        articles: [
          {
            pmid: '111',
            title: 'Related Article',
            authors: 'Smith J',
            source: 'Nature',
            pubDate: '2024',
            pubmedUrl: 'https://pubmed.ncbi.nlm.nih.gov/111/',
          },
        ],
      }),
    );
    expect(blocks[0]?.text).toBe(
      [
        '# Related Articles for PMID 12345',
        '**Relationship:** similar',
        '**Returned:** 1 of 1 | **Offset:** 0',
        '- **[PMID 111](<https://pubmed.ncbi.nlm.nih.gov/111/>)**',
        '  Related Article',
        '  *Smith J*',
        '  Nature, 2024',
      ].join('\n'),
    );
  });

  describe('invalid source PMID detection (issue #22)', () => {
    const invalidPmidNotice = (relationship: 'similar' | 'cited_by' | 'references') => async () => {
      mockELink.mockResolvedValue({ eLinkResult: [{ LinkSet: {} }] });
      mockESummary.mockResolvedValue({ eSummaryResult: {} });
      mockExtractBriefSummaries.mockResolvedValue([]);

      const ctx = createMockContext({ errors: findRelatedTool.errors });
      const input = findRelatedTool.input.parse({ pmid: '99999999999', relationship });
      const result = await findRelatedTool.handler(input, ctx);

      expect(result.totalCount).toBe(0);
      expect(result.articles).toEqual([]);
      expect(getEnrichment(ctx).notice).toContain('99999999999');
      expect(getEnrichment(ctx).notice).toContain('not found in PubMed');
      expect(getEnrichment(ctx).notice).toContain('pubmed_fetch_articles');
    };

    it(
      'emits notice for similar relationship when source PMID is unknown',
      invalidPmidNotice('similar'),
    );
    it(
      'emits notice for cited_by relationship when source PMID is unknown',
      invalidPmidNotice('cited_by'),
    );
    it(
      'emits notice for references relationship when source PMID is unknown',
      invalidPmidNotice('references'),
    );

    it('treats NCBI NotFound throw as confirmed missing PMID (via error code)', async () => {
      mockELink.mockResolvedValue({ eLinkResult: [{ LinkSet: {} }] });
      mockESummary.mockRejectedValue(
        new McpError(JsonRpcErrorCode.NotFound, 'NCBI API Error: cannot get summary', {
          reason: 'ncbi_resource_not_found',
          ncbiErrors: ['UID=99999999999: cannot get document summary'],
        }),
      );

      const ctx = createMockContext({ errors: findRelatedTool.errors });
      const input = findRelatedTool.input.parse({ pmid: '99999999999', relationship: 'similar' });
      await findRelatedTool.handler(input, ctx);

      expect(getEnrichment(ctx).notice).toContain('99999999999');
      expect(getEnrichment(ctx).notice).toContain('not found in PubMed');
    });

    it('does NOT emit invalid notice on transient transport failure', async () => {
      mockELink.mockResolvedValue({ eLinkResult: [{ LinkSet: {} }] });
      mockESummary.mockRejectedValue(new Error('connect ETIMEDOUT'));

      const ctx = createMockContext({ errors: findRelatedTool.errors });
      const input = findRelatedTool.input.parse({ pmid: '12345', relationship: 'similar' });
      const result = await findRelatedTool.handler(input, ctx);

      expect(result.totalCount).toBe(0);
      expect(getEnrichment(ctx).notice).toBeUndefined();
    });
  });
});

describe('findRelatedTool Bookshelf summaries (issue #114)', () => {
  beforeEach(() => {
    mockELink.mockReset();
    mockESummary.mockReset();
    mockExtractBriefSummaries.mockReset();
    mockGetEpmcService.mockReturnValue(epmcService);
    mockGetOaService.mockReturnValue(oaService);
  });

  /**
   * ESummary serves two wire formats, and only version 2.0 carries book
   * metadata — the version 1 DocSum shape has no `BookTitle`, `PublisherName`
   * or `DocType` element at all. Answering per `version` the way the endpoint
   * does is what makes these tests fail when the tool asks for the wrong
   * format, instead of only when the pass-through mapping breaks.
   */
  function esummaryByRequestedVersion(params: { version?: string }): Promise<ESummaryResult> {
    return Promise.resolve(
      parseESummaryXml(params.version === '2.0' ? BOOK_ESUMMARY_XML : BOOK_ESUMMARY_V1_XML),
    );
  }

  it('carries the book venue and editors onto both consumption surfaces', async () => {
    mockELink.mockResolvedValue(eLinkResponse(['20301425']));
    mockESummary.mockImplementation(esummaryByRequestedVersion);
    mockExtractBriefSummaries.mockImplementation(realExtractBriefSummaries);

    const ctx = createMockContext({ errors: findRelatedTool.errors });
    const input = findRelatedTool.input.parse({ pmid: '29262038', relationship: 'similar' });
    const result = await findRelatedTool.handler(input, ctx);

    expect(result.articles[0]).toMatchObject({
      pmid: '20301425',
      bookTitle: 'GeneReviews(®)',
      publisherName: 'University of Washington, Seattle',
      docType: 'chapter',
      editors: ['Adam MP', 'Bick S', 'Mirzaa GM', 'Wallace SE', 'Amemiya A'],
    });
    // The series editors must not displace the chapter's own authors, and an
    // empty upstream Source must be absent rather than an empty string.
    expect(result.articles[0]?.authors).toBe('Petrucelli N, Daly MB, Pal T');
    expect(result.articles[0]?.source).toBeUndefined();

    const text = textBlocks(findRelatedTool.format!(result))[0]?.text ?? '';
    expect(text).toContain('edited by Adam MP, Bick S, Mirzaa GM, Wallace SE, Amemiya A');
    // Dated by the chapter's own revision (DocDate "… [updated 2026 Mar 25]"),
    // not its book's 1993 start. (#199)
    expect(text).toContain(
      'GeneReviews(®) — University of Washington, Seattle, chapter, 2026-03-25',
    );
  });

  it('requests the ESummary version that carries book metadata', async () => {
    mockELink.mockResolvedValue(eLinkResponse(['20301425']));
    mockESummary.mockImplementation(esummaryByRequestedVersion);
    mockExtractBriefSummaries.mockImplementation(realExtractBriefSummaries);

    const ctx = createMockContext({ errors: findRelatedTool.errors });
    await findRelatedTool.handler(findRelatedTool.input.parse({ pmid: '29262038' }), ctx);

    expect(mockESummary).toHaveBeenCalledWith(
      expect.objectContaining({ db: 'pubmed', version: '2.0' }),
      expect.anything(),
    );
  });
});

describe('findRelatedTool Bookshelf chapter dates (issue #199)', () => {
  /** PMID → expected row date: chapters by their own date, the rest unchanged. */
  const EXPECTED: [string, string][] = [
    ['20301340', '2018-12-20'], // chapter, revised — book PubDate 1993
    ['25905212', '2025-07-03'], // chapter, contributed — book PubDate 2000
    ['36356174', '2021-09'], // chapter, "2021 Sep" — book PubDate 2014
    ['42330151', '2026'], // chapter, "2026" — book PubDate 2025 Dec 4
    ['40825089', '2025-07-02'], // whole book, PubDate "2025 Jul 2"
    ['42474064', '2026-07'], // journal article, PubDate "2026 Jul"
  ];

  beforeEach(() => {
    mockELink.mockReset();
    mockESummary.mockReset();
    mockExtractBriefSummaries.mockReset();
    mockGetEpmcService.mockReturnValue(epmcService);
    mockGetOaService.mockReturnValue(oaService);
    mockELink.mockResolvedValue(eLinkResponse(EXPECTED.map(([pmid]) => pmid)));
    mockESummary.mockResolvedValue(parseESummaryXml(CHAPTER_DATES_ESUMMARY_XML));
    mockExtractBriefSummaries.mockImplementation(realExtractBriefSummaries);
  });

  it('dates each related row on both surfaces, chapters by their own date', async () => {
    const result = await runToolContract(findRelatedTool, {
      pmid: '12345',
      relationship: 'similar',
    });

    const articles = (result.structuredContent as { articles: ParsedBriefSummary[] }).articles;
    expect(articles.map((a) => [a.pmid, a.pubDate])).toEqual(EXPECTED);

    // content[]: each row's indented metadata line ends on the same date
    const rows = textBlocks(result.content as ContentBlock[])
      .map((b) => b.text)
      .join('\n')
      .split('\n- **[PMID ')
      .slice(1);
    expect(rows).toHaveLength(EXPECTED.length);
    for (const [pmid, date] of EXPECTED) {
      const row = rows.find((r) => r.startsWith(`${pmid}]`)) ?? '';
      const meta = row
        .split('\n')
        .filter((line) => line.startsWith('  '))
        .at(-1);
      expect(meta, pmid).toMatch(new RegExp(`, ${date}$`));
    }
  });

  it('describes pubDate as the chapter date on a Bookshelf chapter', () => {
    const schema = z.toJSONSchema(findRelatedTool.output) as unknown as {
      properties: { articles: { items: { properties: { pubDate: { description?: string } } } } };
    };
    const description = schema.properties.articles.items.properties.pubDate.description ?? '';
    // At PubMed's own precision. (#293)
    expect(description).toContain('`2026-12`');
    expect(description).toContain('`start/end`');
    expect(description).not.toContain('first day');
    expect(description).toContain('chapter');
  });
});

/** Every content[] line of a row's item — its heading and indented lines — keyed by the row's PMID. */
const itemLines = (result: Awaited<ReturnType<typeof runToolContract>>, pmid: string) => {
  const lines = textBlocks(result.content as ContentBlock[])
    .map((b) => b.text)
    .join('\n')
    .split('\n');
  const start = lines.findIndex((line) => line.startsWith(`- **[PMID ${pmid}]`));
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => !line.startsWith('  '));
  return [lines[start], ...(end === -1 ? rest : rest.slice(0, end))];
};

describe('findRelatedTool row identifiers and dates (issues #293, #297)', () => {
  beforeEach(() => {
    mockELink.mockReset();
    mockESummary.mockReset();
    mockExtractBriefSummaries.mockReset();
    mockEpmcCitations.mockReset();
    mockOaSimilar.mockReset();
    mockGetEpmcService.mockReturnValue(epmcService);
    mockGetOaService.mockReturnValue(oaService);
  });

  /** The identifier fields of each structured row. */
  const identifiersOf = (result: Awaited<ReturnType<typeof runToolContract>>) =>
    (result.structuredContent as { articles: Record<string, unknown>[] }).articles.map(
      ({ pmid, doi, pmcId, pmcUrl, pubmedUrl }) => ({ pmid, doi, pmcId, pmcUrl, pubmedUrl }),
    );

  it('ESummary served: each row carries the DOI, PMC copy, and PubMed link ESummary states, on both surfaces', async () => {
    mockELink.mockResolvedValue(eLinkResponse(['20301340', '36356174', '42474064']));
    mockESummary.mockResolvedValue(parseESummaryXml(CHAPTER_DATES_ESUMMARY_XML));
    mockExtractBriefSummaries.mockImplementation(realExtractBriefSummaries);

    const result = await runToolContract(findRelatedTool, { pmid: '12345' });

    expect(result.isError).toBeFalsy();
    expect(identifiersOf(result)).toEqual([
      { pmid: '20301340', pubmedUrl: 'https://pubmed.ncbi.nlm.nih.gov/20301340/' },
      {
        pmid: '36356174',
        doi: '10.3768/rtipress.2021.rb.0028.2109',
        pubmedUrl: 'https://pubmed.ncbi.nlm.nih.gov/36356174/',
      },
      {
        pmid: '42474064',
        doi: '10.3310/KGTO6391',
        pmcId: 'PMC13403055',
        pmcUrl: 'https://pmc.ncbi.nlm.nih.gov/articles/PMC13403055/',
        pubmedUrl: 'https://pubmed.ncbi.nlm.nih.gov/42474064/',
      },
    ]);
    const { articles } = result.structuredContent as { articles: Record<string, unknown>[] };
    expect(articles[1]).not.toHaveProperty('pmcId');
    expect(articles[1]).not.toHaveProperty('pmcUrl');

    // The PubMed link stays the item heading; the DOI and PMC copy follow it.
    expect(itemLines(result, '42474064')[0]).toBe(
      '- **[PMID 42474064](<https://pubmed.ncbi.nlm.nih.gov/42474064/>)** · DOI 10.3310/KGTO6391 · [PMC13403055](<https://pmc.ncbi.nlm.nih.gov/articles/PMC13403055/>)',
    );
    expect(itemLines(result, '36356174')[0]).toBe(
      '- **[PMID 36356174](<https://pubmed.ncbi.nlm.nih.gov/36356174/>)** · DOI 10.3768/rtipress.2021.rb.0028.2109',
    );
    expect(itemLines(result, '20301340')[0]).toBe(
      '- **[PMID 20301340](<https://pubmed.ncbi.nlm.nih.gov/20301340/>)**',
    );
    expect(readCommonMark(itemLines(result, '42474064')[0] ?? '')).toContain(
      '⟨strong⟩⟨a href=https://pubmed.ncbi.nlm.nih.gov/42474064/⟩PMID 42474064⟨/a⟩⟨/strong⟩ · DOI 10.3310/KGTO6391 · ⟨a href=https://pmc.ncbi.nlm.nih.gov/articles/PMC13403055/⟩PMC13403055⟨/a⟩',
    );
  });

  it('renders the DOI as its own text, a tag-shaped `<` included, and keeps it as written in structuredContent', async () => {
    // A SICI-form DOI whose page segment opens with a letter: unescaped,
    // `<ii::AID-SIM1>` is a CommonMark autolink that drops both angle brackets.
    const doi = '10.1002/(SICI)1097-0258(19990115)18:1<ii::AID-SIM1>3.0.CO;2-#';
    mockELink.mockResolvedValue(eLinkResponse(['333']));
    mockESummary.mockResolvedValue({ eSummaryResult: {} });
    mockExtractBriefSummaries.mockResolvedValue([{ pmid: '333', title: 'Row.', doi }]);

    const result = await runToolContract(findRelatedTool, { pmid: '12345' });

    expect(identifiersOf(result)).toEqual([
      { pmid: '333', doi, pubmedUrl: 'https://pubmed.ncbi.nlm.nih.gov/333/' },
    ]);
    const heading = itemLines(result, '333')[0] ?? '';
    expect(heading).toBe(
      '- **[PMID 333](<https://pubmed.ncbi.nlm.nih.gov/333/>)** · DOI 10.1002/(SICI)1097-0258(19990115)18:1\\<ii::AID-SIM1>3.0.CO;2-#',
    );
    expect(readCommonMark(heading)).toContain(
      '⟨strong⟩⟨a href=https://pubmed.ncbi.nlm.nih.gov/333/⟩PMID 333⟨/a⟩⟨/strong⟩ · DOI 10.1002/(SICI)1097-0258(19990115)18:1<ii::AID-SIM1>3.0.CO;2-#',
    );
  });

  it('ESummary failed: each row is its PMID and PubMed link, with the degradation notice', async () => {
    mockELink.mockResolvedValue(eLinkResponse(['101', '102']));
    mockESummary.mockRejectedValue(new McpError(JsonRpcErrorCode.ServiceUnavailable, 'NCBI down'));

    const result = await runToolContract(findRelatedTool, { pmid: '12345' });

    expect(result.isError).toBeFalsy();
    expect((result.structuredContent as { articles: unknown[] }).articles).toEqual([
      { pmid: '101', pubmedUrl: 'https://pubmed.ncbi.nlm.nih.gov/101/' },
      { pmid: '102', pubmedUrl: 'https://pubmed.ncbi.nlm.nih.gov/102/' },
    ]);
    expect(itemLines(result, '101')[0]).toBe(
      '- **[PMID 101](<https://pubmed.ncbi.nlm.nih.gov/101/>)**',
    );
    expect((result.structuredContent as { notice?: string }).notice).toContain(
      'Article metadata is temporarily unavailable',
    );
  });

  it.each([
    {
      provider: 'europepmc',
      relationship: 'cited_by',
      serve: () =>
        mockEpmcCitations.mockResolvedValue({
          pmids: ['42926911', '42905372'],
          hitCount: 2,
          droppedNoPmid: 0,
        }),
    },
    {
      provider: 'openalex',
      relationship: 'similar',
      serve: () =>
        mockOaSimilar.mockResolvedValue({ pmids: ['42926911', '42905372'], totalCount: 2 }),
    },
  ] as const)(
    '$provider fallback: rows carry the identifiers from the same ESummary call',
    async ({ provider, relationship, serve }) => {
      mockELink.mockRejectedValue(new McpError(JsonRpcErrorCode.ServiceUnavailable, 'NCBI down'));
      serve();
      mockESummary.mockResolvedValue({ eSummaryResult: {} });
      mockExtractBriefSummaries.mockResolvedValue([
        {
          pmid: '42926911',
          title: 'Concordance Between Trial Efficacy and Real-World Effectiveness.',
          doi: '10.7759/cureus.118487',
          pmcId: 'PMC13695040',
        },
        { pmid: '42905372', title: 'Association study.', doi: '10.1007/s11739-026-04571-z' },
      ]);

      const result = await runToolContract(findRelatedTool, { pmid: '31535829', relationship });

      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toMatchObject({ source: provider });
      expect(identifiersOf(result)).toEqual([
        {
          pmid: '42926911',
          doi: '10.7759/cureus.118487',
          pmcId: 'PMC13695040',
          pmcUrl: 'https://pmc.ncbi.nlm.nih.gov/articles/PMC13695040/',
          pubmedUrl: 'https://pubmed.ncbi.nlm.nih.gov/42926911/',
        },
        {
          pmid: '42905372',
          doi: '10.1007/s11739-026-04571-z',
          pubmedUrl: 'https://pubmed.ncbi.nlm.nih.gov/42905372/',
        },
      ]);
      expect(itemLines(result, '42926911')[0]).toBe(
        '- **[PMID 42926911](<https://pubmed.ncbi.nlm.nih.gov/42926911/>)** · DOI 10.7759/cureus.118487 · [PMC13695040](<https://pmc.ncbi.nlm.nih.gov/articles/PMC13695040/>)',
      );
    },
  );

  it('carries the electronic publication date in the meta line, and none where ESummary has none', async () => {
    mockELink.mockResolvedValue(eLinkResponse(['42802242', '17212296']));
    mockESummary.mockResolvedValue({ eSummaryResult: {} });
    mockExtractBriefSummaries.mockResolvedValue([
      {
        pmid: '42802242',
        title: 'Effectiveness of Adding GLP-1 Receptor Agonists.',
        source: 'Diabetes Obes Metab',
        docType: 'citation',
        pubDate: '2026-12',
        epubDate: '2026-09-27',
      },
      {
        pmid: '17212296',
        title: "How to search for and use 'grey literature' in research.",
        source: 'Nurs Times',
        docType: 'citation',
        pubDate: '2006-12-12/2007-01-01',
      },
    ]);

    const result = await runToolContract(findRelatedTool, { pmid: '12345' });

    const { articles } = result.structuredContent as { articles: Record<string, unknown>[] };
    expect(articles[0]).toMatchObject({
      pmid: '42802242',
      pubDate: '2026-12',
      epubDate: '2026-09-27',
    });
    expect(articles[1]).toMatchObject({ pmid: '17212296', pubDate: '2006-12-12/2007-01-01' });
    expect(articles[1]).not.toHaveProperty('epubDate');
    expect(itemLines(result, '42802242').at(-1)).toBe(
      '  Diabetes Obes Metab, 2026-12, epub 2026-09-27',
    );
    expect(itemLines(result, '17212296').at(-1)).toBe('  Nurs Times, 2006-12-12/2007-01-01');
  });
});

describe('findRelatedTool row languages (issue #309)', () => {
  /** The PMIDs of the fixture, in NCBI's order: the unknown 99999999 among them. */
  const PMIDS = ['20301295', '34463784', '43020712', '99999999', '25881375', '42233801'];

  beforeEach(() => {
    mockELink.mockReset();
    mockESummary.mockReset();
    mockExtractBriefSummaries.mockReset();
    mockGetEpmcService.mockReturnValue(epmcService);
    mockGetOaService.mockReturnValue(oaService);
    mockELink.mockResolvedValue(eLinkResponse(PMIDS));
    mockESummary.mockResolvedValue(parseESummaryXml(LANGUAGES_ESUMMARY_XML));
    mockExtractBriefSummaries.mockImplementation(realExtractBriefSummaries);
  });

  const run = async () => {
    const result = await runToolContract(findRelatedTool, { pmid: '12345' });
    const { articles } = result.structuredContent as {
      articles: { pmid: string; languages?: string[] }[];
    };
    return { result, articles };
  };

  it("carries every code of each row on both surfaces, in NCBI's order, above the meta line", async () => {
    const { result, articles } = await run();

    expect(articles.map((a) => a.pmid)).toEqual(PMIDS);
    for (const [pmid, languages] of LANGUAGES_BY_PMID) {
      expect(articles.find((a) => a.pmid === pmid)?.languages, pmid).toEqual(languages);
      // The meta line stays the item's last line (#297); the language sits on its own just above it.
      expect(itemLines(result, pmid).at(-2), pmid).toBe(`  Language: ${languages.join(', ')}`);
    }
    expect(itemLines(result, '25881375').slice(-2)).toEqual([
      '  Language: ara, eng, fre, ger, por, spa',
      '  Int J Orthod Milwaukee, 2015',
    ]);
    expect(itemLines(result, '42233801')).toEqual([
      '- **[PMID 42233801](<https://pubmed.ncbi.nlm.nih.gov/42233801/>)** · DOI 10.1590/1413-81232026314.15792024',
      '  Phenomenological approaches to qualitative research in the field of Nutrition in Brazil: a literature review.',
      '  *Vasconcelos FAG*',
      '  Language: por, eng, spa',
      '  Cien Saude Colet, 2026-04, epub 2024-12-30',
    ]);
  });

  it('gives a row ESummary did not describe no languages on either surface', async () => {
    const { result, articles } = await run();

    expect(articles.find((a) => a.pmid === '99999999')).not.toHaveProperty('languages');
    expect(itemLines(result, '99999999')).toEqual([
      '- **[PMID 99999999](<https://pubmed.ncbi.nlm.nih.gov/99999999/>)**',
    ]);
  });
});

describe('findRelatedTool row notices (issue #338)', () => {
  beforeEach(() => {
    mockELink.mockReset();
    mockESummary.mockReset();
    mockExtractBriefSummaries.mockReset();
    mockGetEpmcService.mockReturnValue(epmcService);
    mockGetOaService.mockReturnValue(oaService);
    mockELink.mockResolvedValue(eLinkResponse(NOTICES_PMIDS));
    mockESummary.mockResolvedValue(parseESummaryXml(NOTICES_ESUMMARY_XML));
    mockExtractBriefSummaries.mockImplementation(realExtractBriefSummaries);
  });

  const run = async () => {
    const result = await runToolContract(findRelatedTool, {
      pmid: '12345',
      maxResults: NOTICES_PMIDS.length,
    });
    const { articles } = result.structuredContent as {
      articles: { pmid: string; notices?: { refType: string; pmid?: string }[] }[];
    };
    return { result, articles, text: contractText(result) };
  };

  /** A row's lines up to the next row or the end of the list, a blank line inside the row included. */
  const rowLines = (text: string, pmid: string) => {
    const lines = text.split('\n');
    const start = lines.findIndex((line) => line.startsWith(`- **[PMID ${pmid}]`));
    const rest = lines.slice(start + 1);
    const end = rest.findIndex(
      (line, i) => !line.startsWith('  ') && !(line === '' && rest[i + 1]?.startsWith('  ')),
    );
    return [lines[start], ...(end === -1 ? rest : rest.slice(0, end))];
  };

  it('leaves the row of a record no link qualifies as it was, on both surfaces', async () => {
    const { articles, text } = await run();

    for (const pmid of ['40251503', '42670670', '23235679', '34116029']) {
      expect(
        articles.find((a) => a.pmid === pmid),
        pmid,
      ).not.toHaveProperty('notices');
    }
    expect(rowLines(text, '40251503')).toEqual([
      '- **[PMID 40251503](<https://pubmed.ncbi.nlm.nih.gov/40251503/>)** · DOI 10.1186/s11658-025-00729-3 · [PMC12008909](<https://pmc.ncbi.nlm.nih.gov/articles/PMC12008909/>)',
      '  Retraction Note: MicroRNA-582-3p negatively regulates cell proliferation and cell cycle progression in acute myeloid leukemia by targeting cyclin B2.',
      '  *Li H, Tian X, Wang P*',
      '  Cell Mol Biol Lett, 2025-04-18, epub 2025-04-18',
    ]);
    expect(rowLines(text, '42670670')).toEqual([
      '- **[PMID 42670670](<https://pubmed.ncbi.nlm.nih.gov/42670670/>)** · DOI 10.1177/10962964261474468',
      "  WITHDRAWAL-Administrative Duplicate Publication: Surgery Wards Health Caregivers' Knowledge, Attitude, and Practices Regarding the Pre-Operative Shower: A French Multi-Center Descriptive Survey.",
      '  Surg Infect (Larchmt), 2026-11, epub 2026-08-31',
    ]);
    expect(rowLines(text, '23235679')).toEqual([
      '- **[PMID 23235679](<https://pubmed.ncbi.nlm.nih.gov/23235679/>)** · DOI 10.1002/14651858.CD009662.pub2 · [PMC6885057](<https://pmc.ncbi.nlm.nih.gov/articles/PMC6885057/>)',
      '  Guidewire-assisted cannulation of the common bile duct for the prevention of post-endoscopic retrograde cholangiopancreatography (ERCP) pancreatitis.',
      '  *Tse F, Yuan Y, Moayyedi P*',
      '  Cochrane Database Syst Rev, 2012-12-12, epub 2012-12-12',
    ]);
    expect(rowLines(text, '34116029')).toEqual([
      '- **[PMID 34116029](<https://pubmed.ncbi.nlm.nih.gov/34116029/>)** · DOI 10.1053/j.gastro.2021.05.059 · [PMC7617121](<https://pmc.ncbi.nlm.nih.gov/articles/PMC7617121/>)',
      "  A Pilot Study on Automatic Three-Dimensional Quantification of Barrett's Esophagus for Risk Stratification and Therapy Monitoring.",
      '  *Ali S, Bailey A, Ash S*',
      '  Gastroenterology, 2021-09, epub 2021-06-08',
    ]);
  });

  it("opens a retracted record's row on the retraction warning, under its identifiers", async () => {
    const { articles, text } = await run();

    expect(
      articles.find((a) => a.pmid === '9500320')?.notices?.map((n) => [n.refType, n.pmid]),
    ).toEqual([
      ['RetractionIn', '15016483'],
      ['RetractionIn', '20137807'],
      ['ExpressionOfConcernIn', '21971344'],
    ]);
    expect(rowLines(text, '9500320')).toEqual([
      '- **[PMID 9500320](<https://pubmed.ncbi.nlm.nih.gov/9500320/>)** · DOI 10.1016/s0140-6736(97)11096-0',
      '  **Retracted:** NCBI links a retraction notice to this article.',
      '  - **RetractionIn:** Lancet. 2004 Mar 6;363(9411):750. doi: 10.1016/S0140-6736(04)15715-2. — PMID 15016483',
      '  - **RetractionIn:** Lancet. 2010 Feb 6;375(9713):445. doi: 10.1016/S0140-6736(10)60175-4. — PMID 20137807',
      '  - **ExpressionOfConcernIn:** Eur J Gastroenterol Hepatol. 2011 Nov;23(11):1082. doi: 10.1097/MEG.0b013e328349d184. — PMID 21971344',
      '',
      '  Ileal-lymphoid-nodular hyperplasia, non-specific colitis, and pervasive developmental disorder in children.',
      '  *Wakefield AJ, Murch SH, Anthony A*',
      '  Lancet, 1998-02-28',
    ]);
    // The notice list closes before the title, author and meta lines, which stay
    // one paragraph of the row rather than lines of its last notice, and the next
    // row is the next item of the same list.
    expect(readCommonMark(text)).toContain(
      '— PMID 21971344\n\n⟨list_item_close⟩\n\n⟨bullet_list_close⟩\n\nIleal-lymphoid-nodular hyperplasia, non-specific colitis, and pervasive developmental disorder in children.\n⟨em⟩Wakefield AJ, Murch SH, Anthony A⟨/em⟩\nLancet, 1998-02-28\n\n⟨list_item_close⟩\n\n⟨list_item_open⟩',
    );
  });
});

/** Every text block of a contract run, joined — the header, the rows, and the trailer. */
const contractText = (result: Awaited<ReturnType<typeof runToolContract>>) =>
  textBlocks(result.content as ContentBlock[])
    .map((b) => b.text)
    .join('\n');

/** A structured payload's total match count, read off the real returned result. */
const totalOf = (result: Awaited<ReturnType<typeof runToolContract>>) =>
  (result.structuredContent as { totalCount?: number }).totalCount;

describe('findRelatedTool total match count in the header (issue #147)', () => {
  beforeEach(() => {
    mockELink.mockReset();
    mockESummary.mockReset();
    mockExtractBriefSummaries.mockReset();
    mockExtractBriefSummaries.mockResolvedValue([]);
    mockEpmcCitations.mockReset();
    mockEpmcReferences.mockReset();
    mockOaSimilar.mockReset();
    mockOaCitedBy.mockReset();
    mockOaReferences.mockReset();
    mockGetEpmcService.mockReturnValue(epmcService);
    mockGetOaService.mockReturnValue(oaService);
  });

  /** NCBI answers empty and the source-PMID ESummary resolves the source as valid. */
  function validSourceWithNoLinks() {
    mockELink.mockResolvedValue({ eLinkResult: [{ LinkSet: {} }] });
    mockESummary.mockResolvedValue({ eSummaryResult: {} });
    mockExtractBriefSummaries.mockResolvedValue([{ pmid: '12345', title: 'Source' }]);
  }

  /** The header and trailer shape every return path shares. */
  function expectHeader(
    result: Awaited<ReturnType<typeof runToolContract>>,
    header: string,
    total: number,
  ) {
    expect(result.isError).toBeFalsy();
    expect(totalOf(result)).toBe(total);
    const text = contractText(result);
    expect(text).toContain(header);
    expect(text).not.toMatch(/\*\*\d+ total\*\*/);
    expect(text).not.toContain('Total Found');
  }

  it('ESummary-enriched window: N of the full neighbor set', async () => {
    mockELink.mockResolvedValue(eLinkResponse(['101', '102', '103']));
    mockESummary.mockResolvedValue({ eSummaryResult: {} });
    mockExtractBriefSummaries.mockResolvedValue([
      { pmid: '101', title: 'A' },
      { pmid: '102', title: 'B' },
    ]);

    const result = await runToolContract(findRelatedTool, { pmid: '12345', maxResults: 2 });

    expectHeader(result, '**Returned:** 2 of 3 | **Offset:** 0', 3);
  });

  it('fallback provider: the header carries the upstream total, not the window', async () => {
    mockELink.mockRejectedValue(new McpError(JsonRpcErrorCode.ServiceUnavailable, 'NCBI down'));
    mockOaSimilar.mockResolvedValue({ pmids: ['555', '666'], totalCount: 10 });
    mockESummary.mockResolvedValue({ eSummaryResult: {} });

    const result = await runToolContract(findRelatedTool, { pmid: '12345', maxResults: 2 });

    expectHeader(result, '**Returned:** 2 of 10 | **Offset:** 0', 10);
    expect(result.structuredContent).toMatchObject({ source: 'openalex' });
    // The trailer renders an enrichment string as a code span; the parse reads
    // the whole paragraph back as the label plus the literal value.
    expect(readCommonMark(contractText(result)).split('\n\n')).toContain(
      '⟨strong⟩Source:⟨/strong⟩ ⟨code_inline:openalex⟩',
    );
  });

  it('source confirmed missing: 0 of 0 with the not-found notice', async () => {
    mockELink.mockResolvedValue({ eLinkResult: [{ LinkSet: {} }] });
    mockESummary.mockResolvedValue({ eSummaryResult: {} });

    const result = await runToolContract(findRelatedTool, { pmid: '99999999' });

    expectHeader(result, '**Returned:** 0 of 0 | **Offset:** 0', 0);
    expect(contractText(result)).toContain('Source PMID 99999999 not found in PubMed');
  });

  it('references with no fallback answer: 0 of 0 with the no-reference-list notice', async () => {
    validSourceWithNoLinks();
    mockEpmcReferences.mockResolvedValue({ pmids: [], hitCount: 0, droppedNoPmid: 0 });
    mockOaReferences.mockResolvedValue({ pmids: [], totalCount: 0 });

    const result = await runToolContract(findRelatedTool, {
      pmid: '12345',
      relationship: 'references',
    });

    expectHeader(result, '**Returned:** 0 of 0 | **Offset:** 0', 0);
    expect(contractText(result)).toContain('No reference list available for PMID 12345');
  });

  it.each(['similar', 'cited_by'] as const)(
    '%s empty for a valid source: 0 of 0 with no notice',
    async (relationship) => {
      validSourceWithNoLinks();

      const result = await runToolContract(findRelatedTool, { pmid: '12345', relationship });

      expectHeader(result, '**Returned:** 0 of 0 | **Offset:** 0', 0);
      expect((result.structuredContent as { notice?: string }).notice).toBeUndefined();
    },
  );

  it('window past the end: 0 of the total at the requested offset', async () => {
    mockELink.mockResolvedValue(eLinkResponse(['101', '102', '103']));

    const result = await runToolContract(findRelatedTool, { pmid: '12345', offset: 10 });

    expectHeader(result, '**Returned:** 0 of 3 | **Offset:** 10', 3);
    expect(contractText(result)).toContain('Offset 10 exceeds totalCount (3)');
    expect(mockESummary).not.toHaveBeenCalled();
  });

  it('ESummary degraded: bare PMIDs, N of the total', async () => {
    mockELink.mockResolvedValue(eLinkResponse(['101', '102']));
    mockESummary.mockRejectedValue(new McpError(JsonRpcErrorCode.ServiceUnavailable, 'NCBI down'));

    const result = await runToolContract(findRelatedTool, { pmid: '12345' });

    expectHeader(result, '**Returned:** 2 of 2 | **Offset:** 0', 2);
    expect(contractText(result)).toContain('Article metadata is temporarily unavailable');
  });
});

describe('findRelatedTool Doc Type rendering (issue #146)', () => {
  beforeEach(() => {
    mockELink.mockReset();
    mockESummary.mockReset();
    mockExtractBriefSummaries.mockReset();
    mockGetEpmcService.mockReturnValue(epmcService);
    mockGetOaService.mockReturnValue(oaService);
    mockELink.mockResolvedValue(eLinkResponse(['111', '20301425', '222']));
    mockESummary.mockResolvedValue({ eSummaryResult: {} });
  });

  /** Journal rows around one Bookshelf row, as a mixed ESummary page arrives. */
  const run = (bookDocType: string) => {
    mockExtractBriefSummaries.mockResolvedValue([
      { pmid: '111', title: 'Journal A', source: 'Nature', docType: 'citation', pubDate: '2021' },
      {
        pmid: '20301425',
        title: 'Book record',
        bookTitle: 'GeneReviews(®)',
        publisherName: 'University of Washington, Seattle',
        docType: bookDocType,
        pubDate: '1993',
      },
      { pmid: '222', title: 'Journal B', source: 'Science', docType: 'citation', pubDate: '2022' },
    ]);
    return runToolContract(findRelatedTool, { pmid: '34265844', relationship: 'cited_by' });
  };

  it('drops the citation segment from journal rows and keeps the Bookshelf one', async () => {
    const text = contractText(await run('chapter'));

    expect(text).toContain('  Nature, 2021\n');
    expect(text).toContain('  Science, 2022');
    expect(text).not.toContain('citation');
    expect(text).toContain('  GeneReviews(®) — University of Washington, Seattle, chapter, 1993');
  });

  it('leaves structuredContent.articles[].docType untouched, citation included', async () => {
    const result = await run('chapter');

    const { articles } = result.structuredContent as { articles: { docType?: string }[] };
    // A cited_by list is served newest PMID first: 20301425, 222, 111. (#339)
    expect(articles.map((a) => a.docType)).toEqual(['chapter', 'citation', 'citation']);
  });

  it.each(['book', 'report'])('keeps rendering any other value (%s)', async (docType) => {
    const text = contractText(await run(docType));

    expect(text).toContain(`University of Washington, Seattle, ${docType}, 1993`);
    expect(text).not.toContain('citation');
  });
});

describe('findRelatedTool content[] escaping of the row lines (issue #255)', () => {
  beforeEach(() => {
    mockELink.mockReset();
    mockESummary.mockReset();
    mockExtractBriefSummaries.mockReset();
    mockGetEpmcService.mockReturnValue(epmcService);
    mockGetOaService.mockReturnValue(oaService);
    mockELink.mockResolvedValue(eLinkResponse(['111', '222']));
    mockESummary.mockResolvedValue({ eSummaryResult: {} });
  });

  const rows = [
    {
      pmid: '111',
      title: '# Not a heading',
      source: 'J *Bold* Res',
      docType: 'citation',
      pubDate: '2021 *Jan*',
    },
    {
      pmid: '222',
      title: 'Book record',
      source: '> Lancet',
      bookTitle: 'Book [1](x)',
      publisherName: 'Pub _A_',
      docType: '`chapter`',
      pubDate: '1993',
    },
  ];

  it('escapes the meta line and a block marker opening a row line, structuredContent unchanged', async () => {
    mockExtractBriefSummaries.mockResolvedValue(rows);
    const result = await runToolContract(findRelatedTool, { pmid: '34265844' });

    const { articles } = result.structuredContent as { articles: Record<string, unknown>[] };
    expect(articles[0]).toMatchObject(rows[0] ?? {});
    expect(articles[1]).toMatchObject(rows[1] ?? {});

    const text = contractText(result);
    expect(text).toContain('\n  \\# Not a heading\n');
    expect(text).toContain('\n  J \\*Bold\\* Res, 2021 \\*Jan\\*');
    expect(text).toContain('\n  \\> Lancet, Book \\[1\\](x) — Pub \\_A\\_, \\`chapter\\`, 1993');
  });

  it('escapes the Language line, structuredContent unchanged (#309)', async () => {
    mockExtractBriefSummaries.mockResolvedValue([
      {
        pmid: '111',
        title: 'Row with languages',
        source: 'J Res',
        docType: 'citation',
        pubDate: '2021',
        languages: ['*eng*', '_fre_'],
      },
    ]);
    const result = await runToolContract(findRelatedTool, { pmid: '34265844' });

    const { articles } = result.structuredContent as { articles: { languages?: string[] }[] };
    expect(articles[0]?.languages).toEqual(['*eng*', '_fre_']);
    expect(contractText(result)).toContain('\n  Language: \\*eng\\*, \\_fre\\_\n');
  });

  it('keeps a lone delimiter in each value visible across the row, authors italics included (#261)', async () => {
    mockExtractBriefSummaries.mockResolvedValue([
      {
        pmid: '111',
        title: 'HLA-B*57:01 carriers',
        authors: 'Smith J*, Doe A',
        source: 'J Allergy*',
        docType: 'citation',
        pubDate: '2021',
      },
      {
        pmid: '222',
        title: '5` UTR of Lee _K',
        authors: 'Lee _K',
        source: 'J_ Med 3` end',
        docType: 'citation',
        pubDate: '~2020',
      },
    ]);
    const result = await runToolContract(findRelatedTool, { pmid: '34265844' });
    const { articles } = result.structuredContent as { articles: { title?: string }[] };
    expect(articles[0]?.title).toBe('HLA-B*57:01 carriers');

    const rows = readCommonMark(contractText(result));
    expect(rows).toContain(
      '⟨strong⟩⟨a href=https://pubmed.ncbi.nlm.nih.gov/111/⟩PMID 111⟨/a⟩⟨/strong⟩\nHLA-B*57:01 carriers\n⟨em⟩Smith J*, Doe A⟨/em⟩\nJ Allergy*, 2021\n\n⟨list_item_close⟩',
    );
    expect(rows).toContain(
      '⟨strong⟩⟨a href=https://pubmed.ncbi.nlm.nih.gov/222/⟩PMID 222⟨/a⟩⟨/strong⟩\n5` UTR of Lee _K\n⟨em⟩Lee _K⟨/em⟩\nJ_ Med 3` end, ~2020\n\n⟨list_item_close⟩',
    );
  });

  it('decodes the residual entity in an ESummary title, as pubmed_fetch_articles does (#262)', async () => {
    mockELink.mockResolvedValue(eLinkResponse(['42138044']));
    mockESummary.mockResolvedValue(parseESummaryXml(APOS_TITLE_ESUMMARY_XML));
    mockExtractBriefSummaries.mockImplementation(realExtractBriefSummaries);
    const result = await runToolContract(findRelatedTool, { pmid: '42138050' });

    const title =
      "Cervical Vestibular-Evoked Myogenic Potentials (cVEMPs) in Parkinson's Disease Patients: Prospective, Case-Control study.";
    const { articles } = result.structuredContent as { articles: { title?: string }[] };
    expect(articles[0]?.title).toBe(title);
    expect(readCommonMark(contractText(result))).toContain(`\n${title}\n`);
  });
});

describe('findRelatedTool page size (#232, #369)', () => {
  beforeEach(() => {
    mockELink.mockReset();
    mockESummary.mockReset();
    mockESummary.mockResolvedValue({ eSummaryResult: {} });
    mockExtractBriefSummaries.mockReset();
    mockExtractBriefSummaries.mockResolvedValue([]);
    mockEpmcCitations.mockReset();
    mockEpmcReferences.mockReset();
    mockOaSimilar.mockReset();
    mockOaCitedBy.mockReset();
    mockOaReferences.mockReset();
    mockGetEpmcService.mockReturnValue(epmcService);
    mockGetOaService.mockReturnValue(oaService);
  });

  /** `count` PMIDs from 1001 up, in rank order. */
  const ranked = (count: number, from = 1001) =>
    Array.from({ length: count }, (_, i) => String(from + i));
  const noticeOf = (result: Awaited<ReturnType<typeof runToolContract>>) =>
    (result.structuredContent as { notice?: string }).notice;
  const pmidsOf = (result: Awaited<ReturnType<typeof runToolContract>>) =>
    (result.structuredContent as { articles: { pmid: string }[] }).articles.map((a) => a.pmid);
  const ncbiDown = () =>
    mockELink.mockRejectedValue(
      new McpError(JsonRpcErrorCode.ServiceUnavailable, 'NCBI down', {
        reason: 'ncbi_unreachable',
      }),
    );

  it.each([
    [51, true],
    [500, true],
    [501, false],
    [0, false],
    [50.5, false],
  ])('parses maxResults %d: %s', (maxResults, accepted) => {
    expect(findRelatedTool.input.safeParse({ pmid: '12345', maxResults }).success).toBe(accepted);
  });

  it('rejects a maxResults past the ceiling with -32602 before any upstream call', async () => {
    const result = await runToolContract(findRelatedTool, { pmid: '12345', maxResults: 501 });

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.InvalidParams },
    });
    expect(contractText(result)).toContain('maxResults: Too big');
    expect(mockELink).not.toHaveBeenCalled();
  });

  it('advertises 500 as the maximum and states no other page size', () => {
    const schema = z.toJSONSchema(findRelatedTool.input, { io: 'input' }) as unknown as {
      properties: Record<string, Record<string, unknown>>;
    };
    expect(schema.properties.maxResults).toMatchObject({
      type: 'integer',
      minimum: 1,
      maximum: 500,
      default: 10,
    });
    for (const field of ['maxResults', 'offset']) {
      const description = String(schema.properties[field]?.description);
      expect(description).toContain('500');
      expect(description).not.toMatch(/\b50\b/);
    }
  });

  it('serves 500 rows from one ESummary request, with no notice; the next offset reads the next 500', async () => {
    mockELink.mockResolvedValue(eLinkResponse(ranked(1200)));

    const first = await runToolContract(findRelatedTool, { pmid: '12345', maxResults: 500 });

    expect(first.isError).toBeFalsy();
    expect(mockESummary).toHaveBeenCalledTimes(1);
    expect(mockESummary.mock.calls[0]?.[0]).toMatchObject({ id: ranked(500).join(',') });
    expect(pmidsOf(first)).toEqual(ranked(500));
    expect(noticeOf(first)).toBeUndefined();
    expect(contractText(first)).toContain('https://pubmed.ncbi.nlm.nih.gov/1500/');
    expect(contractText(first)).not.toContain('https://pubmed.ncbi.nlm.nih.gov/1501/');

    const second = await runToolContract(findRelatedTool, {
      pmid: '12345',
      maxResults: 500,
      offset: 500,
    });

    expect(pmidsOf(second)).toEqual(ranked(500, 1501));
    expect(noticeOf(second)).toBeUndefined();
  });

  it('returns the whole list when it is shorter than the page', async () => {
    mockELink.mockResolvedValue(eLinkResponse(ranked(30)));

    const result = await runToolContract(findRelatedTool, { pmid: '12345', maxResults: 500 });

    expect(pmidsOf(result)).toEqual(ranked(30));
    expect(noticeOf(result)).toBeUndefined();
  });

  it('sizes the Europe PMC window from maxResults', async () => {
    ncbiDown();
    mockEpmcCitations.mockResolvedValue({ pmids: ranked(500), hitCount: 900, droppedNoPmid: 0 });

    const result = await runToolContract(findRelatedTool, {
      pmid: '12345',
      relationship: 'cited_by',
      maxResults: 500,
    });

    expect(mockEpmcCitations).toHaveBeenCalledTimes(1);
    expect(mockEpmcCitations).toHaveBeenCalledWith(
      '12345',
      500,
      1,
      expect.any(AbortSignal),
      aDeadline,
    );
    expect(pmidsOf(result)).toEqual(ranked(500));
    expect(noticeOf(result)).toBe(
      'NCBI eLink unavailable — related articles served by Europe PMC (citations index).',
    );
  });

  it('sizes the OpenAlex window from offset plus maxResults', async () => {
    ncbiDown();
    mockOaSimilar.mockResolvedValue({ pmids: ranked(510), totalCount: 600 });

    const result = await runToolContract(findRelatedTool, {
      pmid: '12345',
      maxResults: 500,
      offset: 10,
    });

    expect(mockOaSimilar).toHaveBeenCalledWith('12345', 510, expect.any(AbortSignal), aDeadline);
    expect(pmidsOf(result)).toEqual(ranked(500, 1011));
  });

  it('sizes both reference-coverage windows from maxResults', async () => {
    mockELink.mockResolvedValue({ eLinkResult: [{ LinkSet: {} }] });
    mockExtractBriefSummaries.mockResolvedValue([{ pmid: '12345', title: 'Source' }]);
    mockEpmcReferences.mockResolvedValue({ pmids: [], hitCount: 0, droppedNoPmid: 0 });
    mockOaReferences.mockResolvedValue({ pmids: [], totalCount: 0 });

    await runToolContract(findRelatedTool, {
      pmid: '12345',
      relationship: 'references',
      maxResults: 500,
    });

    expect(mockEpmcReferences).toHaveBeenCalledWith(
      '12345',
      500,
      1,
      expect.any(AbortSignal),
      aDeadline,
    );
    expect(mockOaReferences).toHaveBeenCalledWith('12345', 500, expect.any(AbortSignal), aDeadline);
  });
});

/**
 * A caller abort at each upstream step rethrows the abort, never a fallback's
 * answer or a degraded row set. The handler is called directly: `runToolContract`
 * settles any result after an abort, a success included, as `RequestCancelled`,
 * so it cannot tell a rethrow from a degraded success. Every step after the
 * cancelled one is stubbed to answer, so a step that swallowed the abort would
 * return a result.
 */
describe('findRelatedTool caller cancellation', () => {
  beforeEach(() => {
    mockELink.mockReset();
    mockESummary.mockReset();
    mockESummary.mockResolvedValue({ eSummaryResult: {} });
    mockExtractBriefSummaries.mockReset();
    mockExtractBriefSummaries.mockResolvedValue([]);
    mockEpmcCitations.mockReset();
    mockEpmcCitations.mockResolvedValue({ pmids: ['201'], hitCount: 1, droppedNoPmid: 0 });
    mockEpmcReferences.mockReset();
    mockEpmcReferences.mockResolvedValue({ pmids: ['301'], hitCount: 1, droppedNoPmid: 0 });
    mockOaSimilar.mockReset();
    mockOaSimilar.mockResolvedValue({ pmids: ['401'], totalCount: 1 });
    mockOaCitedBy.mockReset();
    mockOaCitedBy.mockResolvedValue({ pmids: ['402'], totalCount: 1 });
    mockOaReferences.mockReset();
    mockOaReferences.mockResolvedValue({ pmids: ['403'], totalCount: 1 });
    mockGetEpmcService.mockReturnValue(epmcService);
    mockGetOaService.mockReturnValue(oaService);
  });

  /**
   * A caller cancellation. `cancel` stands in for the upstream call it lands
   * on: it aborts the request's signal, then rejects with the abort reason, as
   * the services do on a caller abort.
   */
  const cancellation = () => {
    const controller = new AbortController();
    const reason = new DOMException('The caller cancelled the request.', 'AbortError');
    const cancel = () => {
      controller.abort(reason);
      return Promise.reject(reason);
    };
    return { cancel, reason, signal: controller.signal };
  };

  const run = (signal: AbortSignal, args: Record<string, unknown>) =>
    findRelatedTool.handler(
      findRelatedTool.input.parse({ pmid: '12345', ...args }),
      createMockContext({ errors: findRelatedTool.errors, signal }),
    );

  const ncbiDown = () =>
    mockELink.mockRejectedValue(
      new McpError(JsonRpcErrorCode.ServiceUnavailable, 'NCBI down', {
        reason: 'ncbi_unreachable',
      }),
    );

  it('during ELink: tries no fallback', async () => {
    const { cancel, reason, signal } = cancellation();
    mockELink.mockImplementation(cancel);

    await expect(run(signal, { relationship: 'cited_by' })).rejects.toBe(reason);
    expect(mockEpmcCitations).not.toHaveBeenCalled();
    expect(mockOaCitedBy).not.toHaveBeenCalled();
    expect(mockESummary).not.toHaveBeenCalled();
  });

  it('during the Europe PMC fallback: tries no OpenAlex', async () => {
    const { cancel, reason, signal } = cancellation();
    ncbiDown();
    mockEpmcCitations.mockImplementation(cancel);

    await expect(run(signal, { relationship: 'cited_by' })).rejects.toBe(reason);
    expect(mockOaCitedBy).not.toHaveBeenCalled();
    expect(mockESummary).not.toHaveBeenCalled();
  });

  it('during the OpenAlex fallback: never serves the Europe PMC empty answer it holds', async () => {
    const { cancel, reason, signal } = cancellation();
    ncbiDown();
    mockEpmcCitations.mockResolvedValue({ pmids: [], hitCount: 0, droppedNoPmid: 0 });
    mockOaCitedBy.mockImplementation(cancel);

    await expect(run(signal, { relationship: 'cited_by' })).rejects.toBe(reason);
  });

  it('during the source ESummary of an empty ELink set: returns no empty answer', async () => {
    const { cancel, reason, signal } = cancellation();
    mockELink.mockResolvedValue(eLinkResponse([]));
    mockESummary.mockImplementation(cancel);

    await expect(run(signal, { relationship: 'similar' })).rejects.toBe(reason);
  });

  it('during a reference-coverage fallback: tries no further provider', async () => {
    const { cancel, reason, signal } = cancellation();
    mockELink.mockResolvedValue(eLinkResponse([], 'pubmed_pubmed_refs'));
    mockExtractBriefSummaries.mockResolvedValue([{ pmid: '12345', title: 'Source article.' }]);
    mockEpmcReferences.mockImplementation(cancel);

    await expect(run(signal, { relationship: 'references' })).rejects.toBe(reason);
    expect(mockOaReferences).not.toHaveBeenCalled();
  });

  it('during the row ESummary: returns no bare-PMID rows', async () => {
    const { cancel, reason, signal } = cancellation();
    mockELink.mockResolvedValue(eLinkResponse(['101', '102']));
    mockESummary.mockImplementation(cancel);

    await expect(run(signal, {})).rejects.toBe(reason);
  });
});

/**
 * One deadline for the whole call (#310). The handler starts it before any upstream
 * call; a step that another step can still follow takes half the time left as it
 * starts, and the last takes what remains. A step with no time left is never asked and
 * is reported not reached, apart from every failure label. Faked `Date` pins the
 * deadlines handed down; faked timers stand in for upstreams that never answer, each
 * rejecting with its provider's deadline reason as its deadline expires, as the
 * services do.
 */
describe('findRelatedTool call deadline (issue #310)', () => {
  const STARTED_AT = Date.UTC(2026, 0, 1);
  /** The call's own deadline at the default config. */
  const CALL = { expiresAt: STARTED_AT + 50_000, totalMs: 50_000 };
  const NOT_REACHED_ONE = "this call's deadline ran out before it was asked.";
  const NOT_REACHED_BOTH = "this call's deadline ran out before they were asked.";

  beforeEach(() => {
    mockELink.mockReset();
    mockESummary.mockReset();
    mockESummary.mockResolvedValue({ eSummaryResult: {} });
    mockExtractBriefSummaries.mockReset();
    mockExtractBriefSummaries.mockResolvedValue([]);
    mockEpmcCitations.mockReset();
    mockEpmcReferences.mockReset();
    mockOaSimilar.mockReset();
    mockOaCitedBy.mockReset();
    mockOaReferences.mockReset();
    mockGetEpmcService.mockReturnValue(epmcService);
    mockGetOaService.mockReturnValue(oaService);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  /** Moves the faked clock on, as an upstream call that took `ms` would. */
  const elapse = (ms: number) => vi.setSystemTime(Date.now() + ms);
  /** Runs the call's deadline out, as a step that overran its share would. */
  const spendCallDeadline = () => vi.setSystemTime(CALL.expiresAt);
  const failure = (code: JsonRpcErrorCode, message: string, reason: string) =>
    new McpError(code, message, { reason });
  const ncbiDown = () =>
    failure(JsonRpcErrorCode.ServiceUnavailable, 'NCBI down', 'ncbi_unreachable');

  /** An upstream that never answers: it rejects with `reason` as `deadline` expires. */
  const hangUntil = (deadline: CallDeadline, reason: string) =>
    new Promise<never>((_, reject) => {
      setTimeout(
        () =>
          reject(
            new McpError(JsonRpcErrorCode.Timeout, `deadline (${deadline.totalMs}ms) exceeded`, {
              reason,
              deadlineMs: deadline.totalMs,
            }),
          ),
        deadline.expiresAt - Date.now(),
      );
    });
  const ncbiHangs = (_params: unknown, options: { deadline: CallDeadline }) =>
    hangUntil(options.deadline, 'ncbi_deadline_exceeded');
  const epmcHangs = (...args: [string, number, number, AbortSignal, CallDeadline]) =>
    hangUntil(args[4], 'europepmc_deadline_exceeded');
  const openAlexHangs = (...args: [string, number, AbortSignal, CallDeadline]) =>
    hangUntil(args[3], 'openalex_deadline_exceeded');

  describe('the deadline each step is handed', () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(STARTED_AT);
    });

    it('hands ELink and each fallback half the time left as it starts, and the row ESummary the rest, beside ctx.signal', async () => {
      mockELink.mockImplementation(async () => {
        elapse(10_000);
        throw ncbiDown();
      });
      mockEpmcCitations.mockImplementation(async () => {
        elapse(4_000);
        throw failure(JsonRpcErrorCode.ServiceUnavailable, 'EPMC down', 'europepmc_unreachable');
      });
      mockOaCitedBy.mockImplementation(async () => {
        elapse(1_000);
        return { pmids: ['777'], totalCount: 1 };
      });

      const ctx = createMockContext({ errors: findRelatedTool.errors });
      await findRelatedTool.handler(
        findRelatedTool.input.parse({ pmid: '12345', relationship: 'cited_by' }),
        ctx,
      );

      // ELink starts with 50 s left and a later step: half. NIH iCite, asked beside it
      // for cited_by, runs under the same share, on a signal that follows the shared
      // load's own, which the caller's cancellation aborts (#339, pinned there).
      const primaryDeadline = { expiresAt: STARTED_AT + 25_000, totalMs: 25_000 };
      expect(mockELink.mock.calls[0]?.[1].deadline).toEqual(primaryDeadline);
      expect(mockIciteCitedBy.mock.calls[0]?.[3]).toEqual(primaryDeadline);
      // Europe PMC starts at 10 s with 40 s left, OpenAlex at 14 s with 36 s left:
      // the row ESummary can still follow either.
      expect(mockEpmcCitations.mock.calls[0]?.slice(3)).toEqual([
        ctx.signal,
        { expiresAt: STARTED_AT + 30_000, totalMs: 20_000 },
      ]);
      expect(mockOaCitedBy.mock.calls[0]?.slice(2)).toEqual([
        ctx.signal,
        { expiresAt: STARTED_AT + 32_000, totalMs: 18_000 },
      ]);
      // The row ESummary is the last step: the call's own deadline.
      expect(mockESummary.mock.calls[0]?.[1]).toEqual({ signal: ctx.signal, deadline: CALL });
      for (const signal of [
        mockEpmcCitations.mock.calls[0]?.[3],
        mockOaCitedBy.mock.calls[0]?.[2],
        mockESummary.mock.calls[0]?.[1].signal,
      ]) {
        expect(signal).toBe(ctx.signal);
      }
    });

    it('shares the deadline down the references coverage path', async () => {
      mockELink.mockImplementation(async () => {
        elapse(2_000);
        return eLinkResponse([], 'pubmed_pubmed_refs');
      });
      mockESummary.mockImplementation(async () => {
        elapse(2_000);
        return { eSummaryResult: {} };
      });
      mockExtractBriefSummaries
        .mockResolvedValueOnce([{ pmid: '12345', title: 'Source' }])
        .mockResolvedValue([]);
      mockEpmcReferences.mockImplementation(async () => {
        elapse(2_000);
        return { pmids: [], hitCount: 0, droppedNoPmid: 0 };
      });
      mockOaReferences.mockImplementation(async () => {
        elapse(2_000);
        return { pmids: ['888'], totalCount: 1 };
      });

      const ctx = createMockContext({ errors: findRelatedTool.errors });
      const result = await findRelatedTool.handler(
        findRelatedTool.input.parse({ pmid: '12345', relationship: 'references' }),
        ctx,
      );

      expect(result.articles.map((a) => a.pmid)).toEqual(['888']);
      expect(mockELink.mock.calls[0]?.[1].deadline).toEqual({
        expiresAt: STARTED_AT + 25_000,
        totalMs: 25_000,
      });
      // The source ESummary at 2 s, with a coverage check after it.
      expect(mockESummary.mock.calls[0]?.[1].deadline).toEqual({
        expiresAt: STARTED_AT + 26_000,
        totalMs: 24_000,
      });
      expect(mockEpmcReferences.mock.calls[0]?.[4]).toEqual({
        expiresAt: STARTED_AT + 27_000,
        totalMs: 23_000,
      });
      expect(mockOaReferences.mock.calls[0]?.[3]).toEqual({
        expiresAt: STARTED_AT + 28_000,
        totalMs: 22_000,
      });
      expect(mockESummary.mock.calls[1]?.[1].deadline).toEqual(CALL);
    });

    it.each(['similar', 'cited_by'] as const)(
      'hands the source ESummary of an empty %s set the call deadline itself: no coverage check follows that relationship, though both coverage providers are configured',
      async (relationship) => {
        mockELink.mockImplementation(async () => {
          elapse(2_000);
          return eLinkResponse([]);
        });
        mockExtractBriefSummaries.mockResolvedValue([{ pmid: '12345', title: 'Source' }]);

        const ctx = createMockContext({ errors: findRelatedTool.errors });
        await findRelatedTool.handler(
          findRelatedTool.input.parse({ pmid: '12345', relationship }),
          ctx,
        );

        expect(mockESummary).toHaveBeenCalledTimes(1);
        expect(mockESummary.mock.calls[0]?.[1]).toEqual({ signal: ctx.signal, deadline: CALL });
      },
    );

    /** The source ESummary's deadline 2 s in with a coverage check after it: half the 48 s left. */
    const SOURCE_SHARE = { expiresAt: STARTED_AT + 26_000, totalMs: 24_000 };

    it.each([
      ['the call deadline itself', 'neither coverage provider is configured', false, false, CALL],
      ['half the time left', 'only Europe PMC is configured', true, false, SOURCE_SHARE],
      ['half the time left', 'only OpenAlex is configured', false, true, SOURCE_SHARE],
    ] as const)(
      'hands the source ESummary of an empty references set %s when %s',
      async (_handed, _configured, epmcConfigured, openAlexConfigured, expected) => {
        if (!epmcConfigured) mockGetEpmcService.mockReturnValue(undefined);
        if (!openAlexConfigured) mockGetOaService.mockReturnValue(undefined);
        mockELink.mockImplementation(async () => {
          elapse(2_000);
          return eLinkResponse([], 'pubmed_pubmed_refs');
        });
        mockExtractBriefSummaries.mockResolvedValue([{ pmid: '12345', title: 'Source' }]);
        mockEpmcReferences.mockResolvedValue({ pmids: [], hitCount: 0, droppedNoPmid: 0 });
        mockOaReferences.mockResolvedValue({
          pmids: [],
          totalCount: 0,
          droppedNoPmid: 0,
          reachCapped: false,
        });

        const ctx = createMockContext({ errors: findRelatedTool.errors });
        await findRelatedTool.handler(
          findRelatedTool.input.parse({ pmid: '12345', relationship: 'references' }),
          ctx,
        );

        expect(mockESummary).toHaveBeenCalledTimes(1);
        expect(mockESummary.mock.calls[0]?.[1]).toEqual({ signal: ctx.signal, deadline: expected });
      },
    );

    it.each([
      ['cited_by', mockEpmcCitations],
      ['references', mockEpmcReferences],
    ] as const)(
      'hands every page of one Europe PMC %s step the one deadline it started with',
      async (relationship, pages) => {
        mockELink.mockRejectedValue(ncbiDown());
        pages
          .mockImplementationOnce(async () => {
            elapse(1_000);
            return {
              pmids: Array.from({ length: 80 }, (_, i) => String(1000 + i)),
              hitCount: 2055,
              droppedNoPmid: 5,
            };
          })
          .mockResolvedValueOnce({
            pmids: Array.from({ length: 84 }, (_, i) => String(2000 + i)),
            hitCount: 2055,
            droppedNoPmid: 1,
          });

        await findRelatedTool.handler(
          findRelatedTool.input.parse({ pmid: '12345', relationship, maxResults: 5, offset: 80 }),
          createMockContext({ errors: findRelatedTool.errors }),
        );

        expect(pages).toHaveBeenCalledTimes(2);
        expect(pages.mock.calls[0]?.[4]).toEqual({
          expiresAt: STARTED_AT + 25_000,
          totalMs: 25_000,
        });
        expect(pages.mock.calls[1]?.[4]).toBe(pages.mock.calls[0]?.[4]);
      },
    );
  });

  describe('every upstream hung', () => {
    beforeEach(() => {
      vi.useFakeTimers({ now: STARTED_AT });
    });

    /** Runs the handler to settlement on the faked clock, and when it settled. */
    async function settle(args: Record<string, unknown>) {
      const ctx = createMockContext({ errors: findRelatedTool.errors });
      let settledAt = Number.NaN;
      let result: Awaited<ReturnType<typeof findRelatedTool.handler>> | undefined;
      let error: unknown;
      const settled = Promise.resolve(
        findRelatedTool.handler(findRelatedTool.input.parse({ pmid: '12345', ...args }), ctx),
      )
        .then(
          (value) => {
            result = value;
          },
          (thrown: unknown) => {
            error = thrown;
          },
        )
        .finally(() => {
          settledAt = Date.now() - STARTED_AT;
        });
      await vi.runAllTimersAsync();
      await settled;
      return { ctx, error, result, settledAt };
    }

    const hangEverything = () => {
      mockELink.mockImplementation(ncbiHangs);
      mockESummary.mockImplementation(ncbiHangs);
      mockEpmcCitations.mockImplementation(epmcHangs);
      mockEpmcReferences.mockImplementation(epmcHangs);
      mockOaSimilar.mockImplementation(openAlexHangs);
      mockOaCitedBy.mockImplementation(openAlexHangs);
      mockOaReferences.mockImplementation(openAlexHangs);
    };

    const cuts = {
      similar: [
        ['ncbi', 'ncbi_deadline_exceeded', 25_000],
        ['openalex', 'openalex_deadline_exceeded', 12_500],
      ],
      chain: [
        ['ncbi', 'ncbi_deadline_exceeded', 25_000],
        ['europepmc', 'europepmc_deadline_exceeded', 12_500],
        ['openalex', 'openalex_deadline_exceeded', 6_250],
      ],
    } as const;

    it.each([
      ['similar', 37_500, cuts.similar],
      ['cited_by', 43_750, cuts.chain],
      ['references', 43_750, cuts.chain],
    ] as const)(
      'settles an all-hung %s call at %d ms with all_providers_failed, each provider cut by its share',
      async (relationship, at, expected) => {
        hangEverything();

        const { error, settledAt } = await settle({ relationship });

        expect(settledAt).toBe(at);
        expect(error).toBeInstanceOf(McpError);
        const data = failureData(error as McpError);
        expect(data.reason).toBe('all_providers_failed');
        expect(data.attempted).toEqual(
          expected.map(([provider, reason, ms]) => ({
            provider,
            reason,
            retryable: true,
            message: `deadline (${ms}ms) exceeded`,
          })),
        );
        expect(mockESummary).not.toHaveBeenCalled();
      },
    );

    it('serves Europe PMC’s rows when NCBI hangs, and degrades the hung row ESummary at the call deadline', async () => {
      hangEverything();
      mockEpmcCitations.mockResolvedValue({ pmids: ['333', '444'], hitCount: 2, droppedNoPmid: 0 });

      const { ctx, result, settledAt } = await settle({ relationship: 'cited_by' });

      expect(settledAt).toBe(50_000);
      expect(getEnrichment(ctx).source).toBe('europepmc');
      expect(result?.articles).toEqual([
        { pmid: '333', pubmedUrl: 'https://pubmed.ncbi.nlm.nih.gov/333/' },
        { pmid: '444', pubmedUrl: 'https://pubmed.ncbi.nlm.nih.gov/444/' },
      ]);
      expect(String(getEnrichment(ctx).notice)).toContain('NCBI eSummary did not respond');
      expect(mockOaCitedBy).not.toHaveBeenCalled();
    });

    it('reports both reference-coverage providers cut by their shares, still retryable', async () => {
      hangEverything();
      mockELink.mockResolvedValue(eLinkResponse([], 'pubmed_pubmed_refs'));
      mockESummary.mockResolvedValue({ eSummaryResult: {} });
      mockExtractBriefSummaries.mockResolvedValue([{ pmid: '12345', title: 'Source' }]);

      const { ctx, result, settledAt } = await settle({ relationship: 'references' });

      expect(settledAt).toBe(37_500);
      expect(result?.articles).toEqual([]);
      expect(getEnrichment(ctx).coverageFailures).toEqual([
        { provider: 'europepmc', reason: 'europepmc_deadline_exceeded', retryable: true },
        { provider: 'openalex', reason: 'openalex_deadline_exceeded', retryable: true },
      ]);
    });
  });

  describe('a step with no time left', () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(STARTED_AT);
    });

    it('reports the fallbacks the deadline never reached as not_reached on both surfaces, and never asks them', async () => {
      mockELink.mockImplementation(async () => {
        spendCallDeadline();
        throw failure(
          JsonRpcErrorCode.Timeout,
          'NCBI request deadline (25000ms) exceeded',
          'ncbi_deadline_exceeded',
        );
      });

      const result = await runToolContract(findRelatedTool, {
        pmid: '12345',
        relationship: 'cited_by',
      });

      expect(result.isError).toBe(true);
      const data = (result.structuredContent as { error: { data: AllProvidersFailedData } }).error
        .data;
      expect(data.attempted).toEqual([
        {
          provider: 'ncbi',
          reason: 'ncbi_deadline_exceeded',
          retryable: true,
          message: 'NCBI request deadline (25000ms) exceeded',
        },
        {
          provider: 'europepmc',
          reason: 'not_reached',
          retryable: true,
          message: `Europe PMC was not reached: ${NOT_REACHED_ONE}`,
        },
        {
          provider: 'openalex',
          reason: 'not_reached',
          retryable: true,
          message: `OpenAlex was not reached: ${NOT_REACHED_ONE}`,
        },
      ]);
      const hint = `Providers attempted: NCBI (ncbi_deadline_exceeded). Retry the transient failures after a brief delay. Europe PMC and OpenAlex were not reached: ${NOT_REACHED_BOTH}`;
      expect(data.recovery?.hint).toBe(hint);
      const text = contractText(result);
      expect(text).toContain(`Recovery: ${hint}`);
      expect(text).not.toContain('(not_reached)');
      expect(mockEpmcCitations).not.toHaveBeenCalled();
      expect(mockOaCitedBy).not.toHaveBeenCalled();
    });

    it('names a provider its share cut beside the one the deadline never reached', async () => {
      mockELink.mockRejectedValue(ncbiDown());
      mockEpmcCitations.mockImplementation(async () => {
        spendCallDeadline();
        throw failure(
          JsonRpcErrorCode.Timeout,
          'Europe PMC request deadline (25000ms) exceeded',
          'europepmc_deadline_exceeded',
        );
      });

      const error = await rejection(
        findRelatedTool.input.parse({ pmid: '12345', relationship: 'cited_by' }),
        createMockContext({ errors: findRelatedTool.errors }),
      );

      expect(failureData(error).attempted.map((a) => a.reason)).toEqual([
        'ncbi_unreachable',
        'europepmc_deadline_exceeded',
        'not_reached',
      ]);
      expect(failureData(error).recovery?.hint).toBe(
        `Providers attempted: NCBI (ncbi_unreachable), Europe PMC (europepmc_deadline_exceeded). Retry the transient failures after a brief delay. OpenAlex was not reached: ${NOT_REACHED_ONE}`,
      );
      expect(mockOaCitedBy).not.toHaveBeenCalled();
    });

    it('reports reference-coverage providers the deadline never reached as not_reached on both surfaces, and never asks them', async () => {
      mockELink.mockResolvedValue(eLinkResponse([], 'pubmed_pubmed_refs'));
      mockESummary.mockImplementation(async () => {
        spendCallDeadline();
        return { eSummaryResult: {} };
      });
      mockExtractBriefSummaries.mockResolvedValue([{ pmid: '12345', title: 'Source' }]);

      const result = await runToolContract(findRelatedTool, {
        pmid: '12345',
        relationship: 'references',
      });

      const structured = result.structuredContent as {
        articles: unknown[];
        coverageFailures?: unknown[];
        notice?: string;
      };
      expect(structured.articles).toEqual([]);
      expect(structured.coverageFailures).toEqual([
        { provider: 'europepmc', reason: 'not_reached', retryable: true },
        { provider: 'openalex', reason: 'not_reached', retryable: true },
      ]);
      const notice = `No reference list available for PMID 12345 via NCBI. Use pubmed_fetch_articles to inspect the article record, or try relationship: "similar" / "cited_by". Reference coverage could not be fully checked — Europe PMC and OpenAlex were not reached: ${NOT_REACHED_BOTH}`;
      expect(structured.notice).toBe(notice);
      const text = contractText(result);
      expect(text).toContain(`> ${notice}`);
      expect(text).toContain(
        '**Coverage not checked:** Europe PMC (not_reached, retryable), OpenAlex (not_reached, retryable)',
      );
      expect(mockEpmcReferences).not.toHaveBeenCalled();
      expect(mockOaReferences).not.toHaveBeenCalled();
    });

    it('separates a coverage provider its share cut from one the deadline never reached', async () => {
      mockELink.mockResolvedValue(eLinkResponse([], 'pubmed_pubmed_refs'));
      mockExtractBriefSummaries.mockResolvedValue([{ pmid: '12345', title: 'Source' }]);
      mockEpmcReferences.mockImplementation(async () => {
        spendCallDeadline();
        throw failure(
          JsonRpcErrorCode.Timeout,
          'Europe PMC request deadline (25000ms) exceeded',
          'europepmc_deadline_exceeded',
        );
      });

      const ctx = createMockContext({ errors: findRelatedTool.errors });
      await findRelatedTool.handler(
        findRelatedTool.input.parse({ pmid: '12345', relationship: 'references' }),
        ctx,
      );

      expect(getEnrichment(ctx).coverageFailures).toEqual([
        { provider: 'europepmc', reason: 'europepmc_deadline_exceeded', retryable: true },
        { provider: 'openalex', reason: 'not_reached', retryable: true },
      ]);
      expect(String(getEnrichment(ctx).notice)).toContain(
        `Reference coverage could not be fully checked — Europe PMC (europepmc_deadline_exceeded) did not answer. Retry after a brief delay to complete the coverage check. OpenAlex was not reached: ${NOT_REACHED_ONE}`,
      );
      expect(mockOaReferences).not.toHaveBeenCalled();
    });

    /** Turns one fallback off by configuration: Europe PMC disabled, or OpenAlex unset. */
    const turnOff = {
      'Europe PMC': () => mockGetEpmcService.mockReturnValue(undefined),
      OpenAlex: () => mockGetOaService.mockReturnValue(undefined),
    } as const;

    it.each([
      [
        'Europe PMC',
        [
          {
            provider: 'europepmc',
            reason: 'provider_disabled',
            retryable: false,
            message: 'Europe PMC is turned off by server configuration.',
          },
          {
            provider: 'openalex',
            reason: 'not_reached',
            retryable: true,
            message: `OpenAlex was not reached: ${NOT_REACHED_ONE}`,
          },
        ],
        `Providers attempted: NCBI (ncbi_deadline_exceeded), Europe PMC (provider_disabled). Retry the transient failures after a brief delay. Europe PMC is turned off by server configuration and will not recover on retry. OpenAlex was not reached: ${NOT_REACHED_ONE}`,
      ],
      [
        'OpenAlex',
        [
          {
            provider: 'europepmc',
            reason: 'not_reached',
            retryable: true,
            message: `Europe PMC was not reached: ${NOT_REACHED_ONE}`,
          },
          {
            provider: 'openalex',
            reason: 'provider_disabled',
            retryable: false,
            message: 'OpenAlex is not configured on this server.',
          },
        ],
        `Providers attempted: NCBI (ncbi_deadline_exceeded), OpenAlex (provider_disabled). Retry the transient failures after a brief delay. OpenAlex is turned off by server configuration and will not recover on retry. Europe PMC was not reached: ${NOT_REACHED_ONE}`,
      ],
    ] as const)(
      'reports a fallback %s that configuration turned off as provider_disabled on both surfaces, never not_reached, when the deadline ran out before it',
      async (disabled, fallbacks, hint) => {
        turnOff[disabled]();
        mockELink.mockImplementation(async () => {
          spendCallDeadline();
          throw failure(
            JsonRpcErrorCode.Timeout,
            'NCBI request deadline (25000ms) exceeded',
            'ncbi_deadline_exceeded',
          );
        });

        const result = await runToolContract(findRelatedTool, {
          pmid: '12345',
          relationship: 'cited_by',
        });

        expect(result.isError).toBe(true);
        const data = (result.structuredContent as { error: { data: AllProvidersFailedData } }).error
          .data;
        expect(data.attempted).toEqual([
          {
            provider: 'ncbi',
            reason: 'ncbi_deadline_exceeded',
            retryable: true,
            message: 'NCBI request deadline (25000ms) exceeded',
          },
          ...fallbacks,
        ]);
        expect(data.recovery?.hint).toBe(hint);
        expect(contractText(result)).toContain(`Recovery: ${hint}`);
        expect(mockEpmcCitations).not.toHaveBeenCalled();
        expect(mockOaCitedBy).not.toHaveBeenCalled();
      },
    );

    it.each([
      [
        'Europe PMC',
        [
          { provider: 'europepmc', reason: 'provider_disabled', retryable: false },
          { provider: 'openalex', reason: 'not_reached', retryable: true },
        ],
        `Europe PMC (provider_disabled) did not answer. Europe PMC is turned off by server configuration and will not recover on retry. OpenAlex was not reached: ${NOT_REACHED_ONE}`,
        '**Coverage not checked:** Europe PMC (provider_disabled, not retryable), OpenAlex (not_reached, retryable)',
      ],
      [
        'OpenAlex',
        [
          { provider: 'europepmc', reason: 'not_reached', retryable: true },
          { provider: 'openalex', reason: 'provider_disabled', retryable: false },
        ],
        `OpenAlex (provider_disabled) did not answer. OpenAlex is turned off by server configuration and will not recover on retry. Europe PMC was not reached: ${NOT_REACHED_ONE}`,
        '**Coverage not checked:** Europe PMC (not_reached, retryable), OpenAlex (provider_disabled, not retryable)',
      ],
    ] as const)(
      'reports a reference-coverage %s that configuration turned off as provider_disabled and not retryable on both surfaces, never not_reached, when the deadline ran out before it',
      async (disabled, coverageFailures, outcomes, trailer) => {
        turnOff[disabled]();
        mockELink.mockResolvedValue(eLinkResponse([], 'pubmed_pubmed_refs'));
        mockESummary.mockImplementation(async () => {
          spendCallDeadline();
          return { eSummaryResult: {} };
        });
        mockExtractBriefSummaries.mockResolvedValue([{ pmid: '12345', title: 'Source' }]);

        const result = await runToolContract(findRelatedTool, {
          pmid: '12345',
          relationship: 'references',
        });

        const structured = result.structuredContent as {
          coverageFailures?: unknown[];
          notice?: string;
        };
        expect(structured.coverageFailures).toEqual(coverageFailures);
        const notice = `No reference list available for PMID 12345 via NCBI. Use pubmed_fetch_articles to inspect the article record, or try relationship: "similar" / "cited_by". Reference coverage could not be fully checked — ${outcomes}`;
        expect(structured.notice).toBe(notice);
        const text = contractText(result);
        expect(text).toContain(`> ${notice}`);
        expect(text).toContain(trailer);
        expect(mockEpmcReferences).not.toHaveBeenCalled();
        expect(mockOaReferences).not.toHaveBeenCalled();
      },
    );

    it('returns bare rows with a notice of their own when no time is left for the row ESummary, and never asks it', async () => {
      mockELink.mockImplementation(async () => {
        spendCallDeadline();
        return eLinkResponse(['101', '102']);
      });

      const result = await runToolContract(findRelatedTool, { pmid: '12345' });

      const structured = result.structuredContent as { articles: unknown[]; notice?: string };
      expect(structured.articles).toEqual([
        { pmid: '101', pubmedUrl: 'https://pubmed.ncbi.nlm.nih.gov/101/' },
        { pmid: '102', pubmedUrl: 'https://pubmed.ncbi.nlm.nih.gov/102/' },
      ]);
      const notice =
        "Article metadata was not fetched — this call's deadline ran out before NCBI eSummary was asked; returning related PMIDs only. Use pubmed_fetch_articles for full metadata.";
      expect(structured.notice).toBe(notice);
      expect(contractText(result)).toContain(`> ${notice}`);
      expect(mockESummary).not.toHaveBeenCalled();
    });

    /** A caller abort that lands as the deadline runs out, in the step before `next`. */
    it.each([
      [
        'the OpenAlex fallback',
        () => {
          mockELink.mockRejectedValue(ncbiDown());
          return mockEpmcCitations;
        },
        { pmids: [], hitCount: 0, droppedNoPmid: 0 },
      ],
      ['the row ESummary', () => mockELink, eLinkResponse(['101'])],
    ] as const)(
      'rethrows a caller abort, never a not-reached outcome, when no time is left for %s',
      async (_next, stepBefore, answer) => {
        const controller = new AbortController();
        const reason = new DOMException('The caller cancelled the request.', 'AbortError');
        stepBefore().mockImplementation(async () => {
          spendCallDeadline();
          controller.abort(reason);
          return answer;
        });

        await expect(
          findRelatedTool.handler(
            findRelatedTool.input.parse({ pmid: '12345', relationship: 'cited_by' }),
            createMockContext({ errors: findRelatedTool.errors, signal: controller.signal }),
          ),
        ).rejects.toBe(reason);
        expect(mockOaCitedBy).not.toHaveBeenCalled();
        expect(mockESummary).not.toHaveBeenCalled();
      },
    );
  });
});

/**
 * `cited_by` from NIH iCite merged with NCBI ELink (#339): both asked at once, their
 * lists merged into one — each PMID once, the source left out, newest PMID first —
 * and paged as one order; either one serving alone with a notice when the other does
 * not answer; the chain falling back only when neither has a list; the merged list
 * cached so later pages send neither request; and a caller's cancellation never
 * served as a partial answer, nor failing another call sharing the load.
 */
describe('findRelatedTool cited_by from NIH iCite merged with NCBI ELink (issue #339)', () => {
  /** Part of 32450107's live lists: ELink's in its descending order, iCite's in its own. */
  const SOURCE = '32450107';
  const ELINK = ['42986446', '42662508', '41867879', '33283178', '33280011'];
  const ICITE = [36463213, 32754147, 42662508, 35598114, 41867879];
  const UNION = [
    '42986446',
    '42662508',
    '41867879',
    '36463213',
    '35598114',
    '33283178',
    '33280011',
    '32754147',
  ];

  const icitDown = (reason = 'icite_unreachable', retryable?: boolean) =>
    new McpError(JsonRpcErrorCode.ServiceUnavailable, 'NIH iCite request failed', {
      reason,
      ...(retryable === undefined ? {} : { retryable }),
    });
  const elinkDown = () =>
    new McpError(JsonRpcErrorCode.ServiceUnavailable, 'NCBI down', {
      reason: 'ncbi_unreachable',
    });

  beforeEach(() => {
    mockELink.mockReset();
    mockELink.mockResolvedValue(eLinkResponse(ELINK, 'pubmed_pubmed_citedin'));
    mockIciteCitedBy.mockResolvedValue({ kind: 'listed', pmids: ICITE });
    mockESummary.mockReset();
    mockESummary.mockResolvedValue({ eSummaryResult: {} });
    mockExtractBriefSummaries.mockReset();
    mockExtractBriefSummaries.mockResolvedValue([]);
    mockEpmcCitations.mockReset();
    mockEpmcCitations.mockResolvedValue({ pmids: ['201'], hitCount: 1, droppedNoPmid: 0 });
    mockOaCitedBy.mockReset();
    mockOaCitedBy.mockResolvedValue({ pmids: ['402'], totalCount: 1 });
    mockGetEpmcService.mockReturnValue(epmcService);
    mockGetOaService.mockReturnValue(oaService);
  });

  const run = (args: Record<string, unknown> = {}, signal?: AbortSignal) => {
    const ctx = createMockContext({ errors: findRelatedTool.errors, ...(signal && { signal }) });
    const result = findRelatedTool.handler(
      findRelatedTool.input.parse({ pmid: SOURCE, relationship: 'cited_by', ...args }),
      ctx,
    );
    return { ctx, result };
  };
  const pmidsOf = (result: Awaited<ReturnType<typeof findRelatedTool.handler>>) =>
    result.articles.map((a) => a.pmid);

  describe('both sources answer', () => {
    it('serves the union, each PMID once, newest first, with source icite and no notice, on both surfaces', async () => {
      const result = await runToolContract(findRelatedTool, {
        pmid: SOURCE,
        relationship: 'cited_by',
        maxResults: 50,
      });

      const structured = result.structuredContent as {
        articles: { pmid: string }[];
        notice?: string;
        source: string;
        totalCount: number;
      };
      expect(structured.articles.map((a) => a.pmid)).toEqual(UNION);
      expect(structured.totalCount).toBe(8);
      expect(structured.source).toBe('icite');
      expect(structured.notice).toBeUndefined();
      const text = contractText(result);
      expect(text).toContain('**Returned:** 8 of 8 | **Offset:** 0');
      expect(text).toContain('**Source:** `icite`');
      expect(text.indexOf('PMID 42986446')).toBeLessThan(text.indexOf('PMID 36463213'));
      expect(text.indexOf('PMID 36463213')).toBeLessThan(text.indexOf('PMID 32754147'));
    });

    it('asks both at once with the canonical source PMID and one deadline share', async () => {
      await run({ pmid: '0032450107' }).result;

      expect(mockELink.mock.calls[0]?.[0]).toMatchObject({
        id: SOURCE,
        linkname: 'pubmed_pubmed_citedin',
      });
      const [pmid, , , deadline] = mockIciteCitedBy.mock.calls[0] ?? [];
      expect(pmid).toBe(SOURCE);
      expect(deadline).toBe(mockELink.mock.calls[0]?.[1].deadline);
    });

    it('leaves the source PMID out of iCite’s list', async () => {
      mockIciteCitedBy.mockResolvedValue({ kind: 'listed', pmids: [Number(SOURCE), ...ICITE] });
      const result = await run({ maxResults: 50 }).result;

      expect(pmidsOf(result)).toEqual(UNION);
      expect(result.totalCount).toBe(8);
    });

    it('makes every offset page a slice of the one merged order', async () => {
      const pages = [];
      for (const offset of [0, 3, 6])
        pages.push(pmidsOf(await run({ maxResults: 3, offset }).result));

      expect(pages).toEqual([UNION.slice(0, 3), UNION.slice(3, 6), UNION.slice(6)]);
    });

    it('notes an offset past the end of the merged list', async () => {
      const { ctx, result } = run({ offset: 8 });

      expect(pmidsOf(await result)).toEqual([]);
      expect(getEnrichment(ctx).notice).toBe(
        'Offset 8 exceeds totalCount (8). Reset offset to 0 or reduce it below 8 to page through results.',
      );
    });

    it('serves a later page of the same PMID from the cache, sending no ELink or iCite request', async () => {
      await run({ maxResults: 3 }).result;
      const { ctx, result } = run({ maxResults: 3, offset: 3 });

      expect(pmidsOf(await result)).toEqual(UNION.slice(3, 6));
      expect(getEnrichment(ctx).source).toBe('icite');
      expect(mockELink).toHaveBeenCalledOnce();
      expect(mockIciteCitedBy).toHaveBeenCalledOnce();
      expect(mockESummary).toHaveBeenCalledTimes(2);
    });

    it('caches per PMID: another source PMID sends its own requests', async () => {
      await run().result;
      await run({ pmid: '31535829' }).result;

      expect(mockELink).toHaveBeenCalledTimes(2);
      expect(mockIciteCitedBy).toHaveBeenCalledTimes(2);
    });

    it('merges a record iCite counts no citers for as an empty list, still reporting icite', async () => {
      mockIciteCitedBy.mockResolvedValue({ kind: 'listed', pmids: [] });
      const { ctx, result } = run({ maxResults: 50 });

      expect(pmidsOf(await result)).toEqual(ELINK);
      expect(getEnrichment(ctx).source).toBe('icite');
      expect(getEnrichment(ctx).notice).toBeUndefined();
    });

    it('serves zero citers from an iCite record with none and an empty ELink set, without the source check', async () => {
      mockIciteCitedBy.mockResolvedValue({ kind: 'listed', pmids: [] });
      mockELink.mockResolvedValue(eLinkResponse([], 'pubmed_pubmed_citedin'));
      const { ctx, result } = run();

      expect(await result).toMatchObject({ articles: [], totalCount: 0 });
      expect(getEnrichment(ctx).source).toBe('icite');
      expect(getEnrichment(ctx).notice).toBeUndefined();
      expect(mockESummary).not.toHaveBeenCalled();
    });

    it('serves ELink’s list alone, as ncbi with no notice, for a PMID iCite has no record for, and caches it', async () => {
      mockIciteCitedBy.mockResolvedValue({ kind: 'no_record' });
      const { ctx, result } = run({ maxResults: 50 });

      expect(pmidsOf(await result)).toEqual(ELINK);
      expect(getEnrichment(ctx).source).toBe('ncbi');
      expect(getEnrichment(ctx).notice).toBeUndefined();
      await run({ offset: 2 }).result;
      expect(mockELink).toHaveBeenCalledOnce();
    });

    it('serves ELink’s list alone, with a notice, beside an iCite record whose list cannot be read, and does not cache it', async () => {
      mockIciteCitedBy.mockResolvedValue({ kind: 'unlisted' });
      const { ctx, result } = run({ maxResults: 50 });

      expect(pmidsOf(await result)).toEqual(ELINK);
      expect(getEnrichment(ctx).source).toBe('ncbi');
      expect(getEnrichment(ctx).notice).toBe(
        "NIH iCite holds a record for this article but no citing list this server can read; these citing articles are NCBI ELink's alone.",
      );
      await run().result;
      expect(mockELink).toHaveBeenCalledTimes(2);
    });
  });

  describe('one source does not answer', () => {
    it('serves ELink’s list when iCite fails, as ncbi, with a notice naming iCite, on both surfaces', async () => {
      mockIciteCitedBy.mockRejectedValue(icitDown());
      const result = await runToolContract(findRelatedTool, {
        pmid: SOURCE,
        relationship: 'cited_by',
        maxResults: 50,
      });

      const structured = result.structuredContent as {
        articles: { pmid: string }[];
        notice?: string;
        source: string;
      };
      const notice =
        "NIH iCite did not answer (icite_unreachable); these citing articles are NCBI ELink's alone and can miss ones NIH iCite lists. Retry after a brief delay for the merged list.";
      expect(structured.articles.map((a) => a.pmid)).toEqual(ELINK);
      expect(structured.source).toBe('ncbi');
      expect(structured.notice).toBe(notice);
      expect(contractText(result)).toContain(`> ${notice}`);
      expect(mockEpmcCitations).not.toHaveBeenCalled();
    });

    it('offers no retry when iCite’s failure is one a retry repeats', async () => {
      mockIciteCitedBy.mockRejectedValue(icitDown('icite_unrequested_record', false));
      const { ctx, result } = run();
      await result;

      expect(getEnrichment(ctx).notice).toBe(
        "NIH iCite did not answer (icite_unrequested_record); these citing articles are NCBI ELink's alone and can miss ones NIH iCite lists.",
      );
    });

    it('serves iCite’s list when ELink fails, as icite, with a notice naming ELink, never asking a fallback', async () => {
      mockELink.mockRejectedValue(elinkDown());
      const { ctx, result } = run({ maxResults: 50 });

      expect(pmidsOf(await result)).toEqual([
        '42662508',
        '41867879',
        '36463213',
        '35598114',
        '32754147',
      ]);
      expect(getEnrichment(ctx).source).toBe('icite');
      expect(getEnrichment(ctx).notice).toBe(
        "NCBI ELink did not answer (ncbi_unreachable); these citing articles are NIH iCite's alone and can miss ones NCBI ELink lists. Retry after a brief delay for the merged list.",
      );
      expect(mockEpmcCitations).not.toHaveBeenCalled();
      expect(mockOaCitedBy).not.toHaveBeenCalled();
    });

    /**
     * An iCite record with no citers says nothing of the ELink-only citers the failed
     * ELink would have listed, so it never stands in for ELink's list: the chain asks
     * Europe PMC, then OpenAlex, as it does with no iCite list at all.
     */
    it('falls back to Europe PMC when ELink fails and iCite counts no citers, never serving zero from iCite', async () => {
      mockELink.mockRejectedValue(elinkDown());
      mockIciteCitedBy.mockResolvedValue({ kind: 'listed', pmids: [] });
      const { ctx, result } = run();

      expect(await result).toMatchObject({ articles: [{ pmid: '201' }], totalCount: 1 });
      expect(getEnrichment(ctx).source).toBe('europepmc');
      expect(getEnrichment(ctx).notice).toBe(
        'NCBI eLink unavailable — related articles served by Europe PMC (citations index).',
      );
      expect(mockEpmcCitations).toHaveBeenCalledOnce();
    });

    it('fails as all_providers_failed listing no iCite attempt when ELink fails, iCite counts no citers, and both fallbacks fail', async () => {
      mockELink.mockRejectedValue(elinkDown());
      mockIciteCitedBy.mockResolvedValue({ kind: 'listed', pmids: [] });
      mockEpmcCitations.mockRejectedValue(
        new McpError(JsonRpcErrorCode.ServiceUnavailable, 'EPMC down', {
          reason: 'europepmc_unreachable',
        }),
      );
      mockOaCitedBy.mockRejectedValue(
        new McpError(JsonRpcErrorCode.ServiceUnavailable, 'OpenAlex down', {
          reason: 'openalex_unreachable',
        }),
      );

      const error = await rejection(
        findRelatedTool.input.parse({ pmid: SOURCE, relationship: 'cited_by' }),
        createMockContext({ errors: findRelatedTool.errors }),
      );

      // iCite answered — with no citers — so it is no failed attempt.
      expect(failureData(error).attempted.map((a) => a.provider)).toEqual([
        'ncbi',
        'europepmc',
        'openalex',
      ]);
    });

    it('keeps the notice on the empty-ELink path when iCite fails there', async () => {
      mockIciteCitedBy.mockRejectedValue(icitDown());
      mockELink.mockResolvedValue(eLinkResponse([], 'pubmed_pubmed_citedin'));
      mockExtractBriefSummaries.mockResolvedValue([{ pmid: SOURCE, title: 'Source' }]);
      const { ctx, result } = run();

      expect(await result).toMatchObject({ articles: [], totalCount: 0 });
      expect(getEnrichment(ctx).source).toBe('ncbi');
      expect(String(getEnrichment(ctx).notice)).toMatch(/^NIH iCite did not answer/);
    });

    it.each([
      ['iCite fails', () => mockIciteCitedBy.mockRejectedValue(icitDown())],
      ['ELink fails', () => mockELink.mockRejectedValue(elinkDown())],
    ])('does not cache the list when %s: the next page asks both again', async (_label, fail) => {
      fail();
      await run().result;
      await run({ offset: 2 }).result;

      expect(mockELink).toHaveBeenCalledTimes(2);
      expect(mockIciteCitedBy).toHaveBeenCalledTimes(2);
    });
  });

  describe('neither source has a list', () => {
    it.each([
      ['iCite fails too', () => mockIciteCitedBy.mockRejectedValue(icitDown())],
      ['iCite has no record', () => mockIciteCitedBy.mockResolvedValue({ kind: 'no_record' })],
      [
        'iCite’s list cannot be read',
        () => mockIciteCitedBy.mockResolvedValue({ kind: 'unlisted' }),
      ],
    ])('falls back to Europe PMC when ELink fails and %s', async (_label, icite) => {
      mockELink.mockRejectedValue(elinkDown());
      icite();
      const { ctx, result } = run();

      expect(pmidsOf(await result)).toEqual(['201']);
      expect(getEnrichment(ctx).source).toBe('europepmc');
      expect(getEnrichment(ctx).notice).toBe(
        'NCBI eLink unavailable — related articles served by Europe PMC (citations index).',
      );
    });

    it('fails as all_providers_failed listing ELink and iCite beside the fallbacks when every provider fails', async () => {
      mockELink.mockRejectedValue(elinkDown());
      mockIciteCitedBy.mockRejectedValue(icitDown());
      mockEpmcCitations.mockRejectedValue(
        new McpError(JsonRpcErrorCode.ServiceUnavailable, 'EPMC down', {
          reason: 'europepmc_unreachable',
        }),
      );
      mockOaCitedBy.mockRejectedValue(
        new McpError(JsonRpcErrorCode.ServiceUnavailable, 'OpenAlex down', {
          reason: 'openalex_unreachable',
        }),
      );

      const error = await rejection(
        findRelatedTool.input.parse({ pmid: SOURCE, relationship: 'cited_by' }),
        createMockContext({ errors: findRelatedTool.errors }),
      );

      expect(failureData(error).reason).toBe('all_providers_failed');
      expect(failureData(error).attempted).toEqual([
        { provider: 'ncbi', reason: 'ncbi_unreachable', retryable: true, message: 'NCBI down' },
        {
          provider: 'icite',
          reason: 'icite_unreachable',
          retryable: true,
          message: 'NIH iCite request failed',
        },
        {
          provider: 'europepmc',
          reason: 'europepmc_unreachable',
          retryable: true,
          message: 'EPMC down',
        },
        {
          provider: 'openalex',
          reason: 'openalex_unreachable',
          retryable: true,
          message: 'OpenAlex down',
        },
      ]);
      expect(failureData(error).recovery?.hint).toBe(
        'Providers attempted: NCBI (ncbi_unreachable), NIH iCite (icite_unreachable), Europe PMC (europepmc_unreachable), OpenAlex (openalex_unreachable). Retry the transient failures after a brief delay.',
      );
    });
  });

  describe('caller cancellation', () => {
    const cancellation = () => {
      const controller = new AbortController();
      const reason = new DOMException('The caller cancelled the request.', 'AbortError');
      return { controller, reason };
    };

    it('rethrows a cancellation that lands on iCite, never serving ELink’s list as a partial answer', async () => {
      const { controller, reason } = cancellation();
      mockIciteCitedBy.mockImplementation(() => {
        controller.abort(reason);
        return Promise.reject(reason);
      });

      await expect(run({}, controller.signal).result).rejects.toBe(reason);
      expect(mockESummary).not.toHaveBeenCalled();
      expect(mockEpmcCitations).not.toHaveBeenCalled();
      // Nothing was cached: the next call asks both again.
      await run().result;
      expect(mockIciteCitedBy).toHaveBeenCalledTimes(2);
    });

    it('aborts the shared load the cancelled caller was its only waiter for', async () => {
      const { controller, reason } = cancellation();
      mockELink.mockImplementation(
        (_params: unknown, options: { signal: AbortSignal }) =>
          new Promise((_resolve, reject) => {
            options.signal.addEventListener('abort', () => reject(options.signal.reason), {
              once: true,
            });
          }),
      );
      const { result } = run({}, controller.signal);
      await vi.waitFor(() => expect(mockELink).toHaveBeenCalledOnce());
      controller.abort(reason);

      await expect(result).rejects.toBe(reason);
      expect(mockELink.mock.calls[0]?.[1].signal.aborted).toBe(true);
      expect(mockIciteCitedBy.mock.calls[0]?.[2].aborted).toBe(true);
    });

    it('lets a call sharing the load finish when the other caller cancels', async () => {
      const { controller, reason } = cancellation();
      let answer: (value: unknown) => void = () => {};
      mockELink.mockImplementation(
        () =>
          new Promise((resolve) => {
            answer = resolve;
          }),
      );
      const cancelled = run({}, controller.signal);
      const kept = run({ maxResults: 50 });
      await vi.waitFor(() => expect(mockELink).toHaveBeenCalledOnce());

      controller.abort(reason);
      await expect(cancelled.result).rejects.toBe(reason);
      expect(mockELink.mock.calls[0]?.[1].signal.aborted).toBe(false);
      expect(mockIciteCitedBy.mock.calls[0]?.[2].aborted).toBe(false);

      answer(eLinkResponse(ELINK, 'pubmed_pubmed_citedin'));
      expect(pmidsOf(await kept.result)).toEqual(UNION);
      expect(getEnrichment(kept.ctx).source).toBe('icite');
      expect(mockELink).toHaveBeenCalledOnce();
      expect(mockIciteCitedBy).toHaveBeenCalledOnce();
    });
  });

  /**
   * A degraded NIH iCite beside an ELink that answers, through the real `IciteService`
   * (its status mapping, its one-retry ladder, its deadline) with only `fetch` stubbed
   * for the iCite host. Once ELink has answered, the call waits for iCite at most a 5 s
   * grace, then serves ELink's list with the partial-answer notice, the cut request
   * aborted. The fake clock pins how long each failure class holds the call; ELink
   * answers at once unless a test says otherwise, so that is the time past ELink.
   */
  describe('a degraded NIH iCite beside an answering ELink', () => {
    const GRACE_MS = 5_000;
    /** iCite's record for the source, as `/pubs` serves it under the citing-list `fl`. */
    const ICITE_RECORD = {
      data: [{ pmid: Number(SOURCE), citation_count: ICITE.length, cited_by: ICITE }],
    };
    let random: { mockRestore: () => void };
    /** The signal of each request iCite was sent, in order. */
    let signals: AbortSignal[];

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      // Jitter at its midpoint: a 1 s first backoff, exactly.
      random = vi.spyOn(Math, 'random').mockReturnValue(0.5);
      // The values `initIciteService` reads by default: a 20 s request timeout, 3 retries.
      mockIcite.service = new RealIciteService(new IciteApiClient(), 20_000, 3);
      signals = [];
    });

    afterEach(() => {
      random.mockRestore();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    });

    /** Stubs iCite's `fetch` with `respond`, recording each request's signal. */
    const icite = (
      respond: (url: URL, init: RequestInit | undefined) => Response | Promise<Response>,
    ) =>
      stubIciteFetch((url, init) => {
        if (init?.signal) signals.push(init.signal);
        return respond(url, init);
      });

    /** iCite's record for the source `ms` after the request, unless the request aborts first. */
    const answeringAfter = (ms: number) => (_url: URL, init: RequestInit | undefined) =>
      new Promise<Response>((resolve, reject) => {
        const timer = setTimeout(() => resolve(jsonResponse(ICITE_RECORD)), ms);
        init?.signal?.addEventListener(
          'abort',
          () => {
            clearTimeout(timer);
            reject(init.signal?.reason);
          },
          { once: true },
        );
      });

    const status =
      (code: number, headers: Record<string, string> = {}) =>
      () =>
        new Response('iCite refused the request', { status: code, headers });

    const partialNotice = (reason: string, retry: boolean) =>
      `NIH iCite did not answer (${reason}); these citing articles are NCBI ELink's alone and can miss ones NIH iCite lists.${retry ? ' Retry after a brief delay for the merged list.' : ''}`;

    /** Runs one `cited_by` call to settlement on the fake clock, and how long it took. */
    async function settle() {
      const ctx = createMockContext({ errors: findRelatedTool.errors });
      const startedAt = Date.now();
      let settledAfterMs = Number.NaN;
      const call = Promise.resolve(
        findRelatedTool.handler(
          findRelatedTool.input.parse({ pmid: SOURCE, relationship: 'cited_by', maxResults: 50 }),
          ctx,
        ),
      ).finally(() => {
        settledAfterMs = Date.now() - startedAt;
      });
      await vi.runAllTimersAsync();
      const result = await call;
      return { enrichment: getEnrichment(ctx), result, settledAfterMs };
    }

    it.each([
      {
        label: 'an HTTP 503 twice',
        respond: status(503),
        reason: 'icite_unreachable',
        retry: true,
        heldMs: 1_000,
        requests: 2,
      },
      {
        label: 'an HTTP 504 twice',
        respond: status(504),
        reason: 'icite_timed_out',
        retry: true,
        heldMs: 1_000,
        requests: 2,
      },
      {
        label: 'with a network failure twice',
        respond: () => Promise.reject(new TypeError('fetch failed')),
        reason: 'icite_unreachable',
        retry: true,
        heldMs: 1_000,
        requests: 2,
      },
      {
        label: 'an HTML page with status 200 twice',
        respond: () =>
          new Response('<html><body>Checking your browser</body></html>', {
            status: 200,
            headers: { 'content-type': 'text/html' },
          }),
        reason: 'icite_invalid_response',
        retry: true,
        heldMs: 1_000,
        requests: 2,
      },
      {
        label: 'an HTTP 429 asking for a 2 s wait, twice',
        respond: status(429, { 'retry-after': '2' }),
        reason: 'rate_limited',
        retry: true,
        heldMs: 2_000,
        requests: 2,
      },
      {
        label: 'an HTTP 429 asking for a wait past the grace',
        respond: status(429, { 'retry-after': '10' }),
        reason: 'icite_deadline_exceeded',
        retry: true,
        heldMs: GRACE_MS,
        requests: 1,
      },
      {
        label: 'with no headers',
        respond: hangingUntilAborted,
        reason: 'icite_deadline_exceeded',
        retry: true,
        heldMs: GRACE_MS,
        requests: 1,
      },
      {
        label: 'with a body that stalls after its 200 headers',
        respond: stallingAfterHeaders,
        reason: 'icite_deadline_exceeded',
        retry: true,
        heldMs: GRACE_MS,
        requests: 1,
      },
      {
        label: 'an HTTP 403',
        respond: status(403),
        reason: 'unclassified_error',
        retry: false,
        heldMs: 0,
        requests: 1,
      },
      {
        label: 'an HTTP 404',
        respond: status(404),
        reason: 'unclassified_error',
        retry: false,
        heldMs: 0,
        requests: 1,
      },
      {
        label: 'an HTTP 422',
        respond: status(422),
        reason: 'unclassified_error',
        retry: false,
        heldMs: 0,
        requests: 1,
      },
      {
        label: 'with a record for another PMID',
        respond: () => jsonResponse({ data: [{ pmid: 1, citation_count: 0, cited_by: null }] }),
        reason: 'icite_unrequested_record',
        retry: false,
        heldMs: 0,
        requests: 1,
      },
    ])(
      'serves ELink’s list with the partial notice when iCite answers $label: $reason, held $heldMs ms',
      async ({ respond, reason, retry, heldMs, requests }) => {
        const fetchMock = icite(respond);
        const { enrichment, result, settledAfterMs } = await settle();

        expect(result.articles.map((a) => a.pmid)).toEqual(ELINK);
        expect(result.totalCount).toBe(ELINK.length);
        expect(enrichment.source).toBe('ncbi');
        expect(enrichment.notice).toBe(partialNotice(reason, retry));
        expect(settledAfterMs).toBe(heldMs);
        expect(fetchMock).toHaveBeenCalledTimes(requests);
      },
    );

    it.each([
      ['with no headers', hangingUntilAborted],
      ['with a body that stalls after its 200 headers', stallingAfterHeaders],
    ] as const)(
      'aborts the iCite request the grace cuts, at the grace, when iCite answers %s',
      async (_label, respond) => {
        icite(respond);
        let settled = false;
        const call = Promise.resolve(
          findRelatedTool.handler(
            findRelatedTool.input.parse({ pmid: SOURCE, relationship: 'cited_by' }),
            createMockContext({ errors: findRelatedTool.errors }),
          ),
        ).finally(() => {
          settled = true;
        });

        await vi.advanceTimersByTimeAsync(GRACE_MS - 1);
        expect(settled).toBe(false);
        expect(signals[0]?.aborted).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        expect(settled).toBe(true);
        expect(signals).toHaveLength(1);
        expect(signals[0]?.aborted).toBe(true);
        await call;
      },
    );

    it('waits for a healthy iCite that answers inside the grace, serving the merged list', async () => {
      icite(answeringAfter(GRACE_MS - 1));
      const { enrichment, result, settledAfterMs } = await settle();

      expect(result.articles.map((a) => a.pmid)).toEqual(UNION);
      expect(enrichment.source).toBe('icite');
      expect(enrichment.notice).toBeUndefined();
      expect(settledAfterMs).toBe(GRACE_MS - 1);
    });

    it('cuts an iCite that would answer just past the grace, serving ELink’s list', async () => {
      icite(answeringAfter(GRACE_MS + 1));
      const { enrichment, result, settledAfterMs } = await settle();

      expect(result.articles.map((a) => a.pmid)).toEqual(ELINK);
      expect(enrichment.source).toBe('ncbi');
      expect(enrichment.notice).toBe(partialNotice('icite_deadline_exceeded', true));
      expect(settledAfterMs).toBe(GRACE_MS);
      expect(signals[0]?.aborted).toBe(true);
    });

    it('counts the grace from ELink’s answer, not from the call’s start', async () => {
      icite(hangingUntilAborted);
      mockELink.mockImplementation(
        () =>
          new Promise((resolve) =>
            setTimeout(() => resolve(eLinkResponse(ELINK, 'pubmed_pubmed_citedin')), 3_000),
          ),
      );
      const { enrichment, settledAfterMs } = await settle();

      expect(settledAfterMs).toBe(3_000 + GRACE_MS);
      expect(enrichment.notice).toBe(partialNotice('icite_deadline_exceeded', true));
    });

    it('carries the grace-cut notice in content[] as in structuredContent', async () => {
      icite(hangingUntilAborted);
      const call = runToolContract(findRelatedTool, {
        pmid: SOURCE,
        relationship: 'cited_by',
        maxResults: 50,
      });
      await vi.runAllTimersAsync();
      const result = await call;

      const notice = partialNotice('icite_deadline_exceeded', true);
      expect((result.structuredContent as { notice?: string }).notice).toBe(notice);
      expect(contractText(result)).toContain(`> ${notice}`);
    });

    it('remembers no grace cut: the next call asks iCite afresh and waits its grace again', async () => {
      const fetchMock = icite(hangingUntilAborted);
      await settle();
      const { settledAfterMs } = await settle();

      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(mockELink).toHaveBeenCalledTimes(2);
      expect(settledAfterMs).toBe(GRACE_MS);
    });

    it('falls back to Europe PMC 1 s in when ELink fails and iCite answers 503 on its one retry', async () => {
      icite(status(503));
      mockELink.mockRejectedValue(elinkDown());
      const { enrichment, result, settledAfterMs } = await settle();

      expect(result.articles.map((a) => a.pmid)).toEqual(['201']);
      expect(enrichment.source).toBe('europepmc');
      expect(settledAfterMs).toBe(1_000);
    });

    it('rethrows a cancellation that lands during the grace, never serving ELink’s list, and aborts the iCite request', async () => {
      icite(hangingUntilAborted);
      const controller = new AbortController();
      const reason = new DOMException('The caller cancelled the request.', 'AbortError');
      const call = Promise.resolve(
        findRelatedTool.handler(
          findRelatedTool.input.parse({ pmid: SOURCE, relationship: 'cited_by' }),
          createMockContext({ errors: findRelatedTool.errors, signal: controller.signal }),
        ),
      );
      const outcome = call.then(
        () => 'served',
        (error: unknown) => error,
      );

      await vi.advanceTimersByTimeAsync(2_000);
      controller.abort(reason);

      expect(await outcome).toBe(reason);
      expect(signals[0]?.aborted).toBe(true);
      expect(mockESummary).not.toHaveBeenCalled();
    });
  });

  it('leaves similar and references on ELink alone, never asking iCite', async () => {
    mockELink.mockResolvedValue(eLinkResponse(['101', '102']));
    await run({ relationship: 'similar' }).result;
    mockELink.mockResolvedValue(eLinkResponse(['301'], 'pubmed_pubmed_refs'));
    await run({ relationship: 'references' }).result;

    expect(mockIciteCitedBy).not.toHaveBeenCalled();
  });
});

/**
 * `query` (#370): the related list cut to the articles a PubMed query also matches,
 * whichever provider listed it, before the page is. These tests pin what the tool makes of
 * the filter — counts, notices, cache, failures, cancellation — on a query matching at
 * most 9,999 records, one ESearch; the chunked step is `_related-filter.test.ts`'s.
 */
describe('findRelatedTool query filter (issue #370)', () => {
  /** The first citers of 32450107, newest first, and the ones `review[pt]` matches. */
  const CITERS = ['42986446', '42662508', '41867879', '41847182', '41427632', '40748012'];
  const REVIEWS = ['42986446', '42662508', '40748012'];
  const QUERY = 'review[pt]';

  /** ESearch's answer matching `ids`, in an order of its own, beside a record no list holds. */
  const matching = (ids: readonly string[], rest: Partial<ESearchResult> = {}): ESearchResult => ({
    count: ids.length + 1,
    idList: ['12345', ...ids.toReversed()],
    queryTranslation: '"review"[Publication Type]',
    retmax: 9_999,
    retstart: 0,
    ...rest,
  });
  const NO_MATCH = matching([], { count: 0, idList: [] });
  const down = (reason: string) =>
    new McpError(JsonRpcErrorCode.ServiceUnavailable, `${reason} upstream`, { reason });

  beforeEach(() => {
    mockELink.mockReset();
    mockELink.mockResolvedValue(eLinkResponse(CITERS, 'pubmed_pubmed_citedin'));
    mockESearch.mockResolvedValue(matching(REVIEWS));
    mockESummary.mockReset();
    mockESummary.mockResolvedValue({ eSummaryResult: {} });
    mockExtractBriefSummaries.mockReset();
    mockExtractBriefSummaries.mockResolvedValue([]);
    mockEpmcCitations.mockReset();
    mockEpmcReferences.mockReset();
    mockOaSimilar.mockReset();
    mockOaCitedBy.mockReset();
    mockOaReferences.mockReset();
    mockGetEpmcService.mockReturnValue(epmcService);
    mockGetOaService.mockReturnValue(oaService);
  });

  /** Runs the whole tool; `structured` is its `structuredContent`, `text` its `content[]`. */
  const run = async (args: Record<string, unknown> = {}) => {
    const result = await runToolContract(findRelatedTool, {
      pmid: '32450107',
      relationship: 'cited_by',
      query: QUERY,
      ...args,
    });
    const structured = result.structuredContent as {
      articles: { pmid: string }[];
      error?: { code: number; data: { reason: string; recovery?: { hint: string } } };
      notice?: string;
      source: string;
      totalCount: number;
      unfilteredCount?: number;
    };
    return {
      error: structured.error,
      pmids: structured.articles?.map((a) => a.pmid),
      structured,
      text: contractText(result),
    };
  };
  const terms = () => mockESearch.mock.calls.map(([params]) => params.term);

  it('serves the matches in the list’s order, with both counts on both surfaces', async () => {
    const { pmids, structured, text } = await run();

    expect(pmids).toEqual(REVIEWS);
    expect(structured).toMatchObject({ totalCount: 3, unfilteredCount: 6, source: 'ncbi' });
    expect(structured.notice).toBeUndefined();
    expect(text).toContain('**Returned:** 3 of 3 | **Before `query`:** 6 | **Offset:** 0');
    expect(terms()).toEqual([QUERY]);
  });

  it.each([
    ['similar', 'pubmed_pubmed'],
    ['references', 'pubmed_pubmed_refs'],
  ])('filters a %s list too, keeping ELink’s order', async (relationship, linkName) => {
    mockELink.mockResolvedValue(eLinkResponse(['300', '100', '200', '400'], linkName));
    mockESearch.mockResolvedValue(matching(['100', '200', '300']));

    const { pmids, structured } = await run({ relationship });

    expect(pmids).toEqual(['300', '100', '200']);
    expect(structured).toMatchObject({ totalCount: 3, unfilteredCount: 4 });
  });

  it.each([
    ['no `query`', undefined],
    ['an empty `query`', ''],
  ])('leaves a call with %s as it was, with no ESearch', async (_label, query) => {
    const { pmids, structured, text } = await run({ query });

    expect(pmids).toEqual(CITERS);
    expect(structured).not.toHaveProperty('unfilteredCount');
    expect(text).toContain('**Returned:** 6 of 6 | **Offset:** 0');
    expect(mockESearch).not.toHaveBeenCalled();
  });

  it.each(['   ', '[ti]', '()', '<b></b>', '\u200b'])(
    'rejects %j as blank_query before any request',
    async (query) => {
      const { error } = await run({ query });

      expect(error).toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        data: { reason: 'blank_query' },
      });
      expect(mockELink).not.toHaveBeenCalled();
      expect(mockESearch).not.toHaveBeenCalled();
    },
  );

  it('accepts a query of 100,000 characters and rejects one more as input', () => {
    const parse = (length: number) =>
      findRelatedTool.input.safeParse({ pmid: '1', query: 'q'.repeat(length) }).success;
    expect([parse(100_000), parse(100_001)]).toEqual([true, false]);
  });

  it('sends the query without its formatting tags, and filters once for both spellings', async () => {
    await run({ query: '<i>review</i>[pt]' });
    await run({ query: 'review[pt]' });

    expect(terms()).toEqual(['review[pt]']);
  });

  describe('later pages', () => {
    it('cuts consecutive pages from one filtered list, asking only for their rows', async () => {
      mockESearch.mockResolvedValue(matching(REVIEWS, { warningList: { FieldNotFound: ['zz'] } }));
      const first = await run({ maxResults: 2 });
      const second = await run({ maxResults: 2, offset: 2 });

      expect([first.pmids, second.pmids]).toEqual([REVIEWS.slice(0, 2), REVIEWS.slice(2)]);
      expect(second.structured).toMatchObject({ totalCount: 3, unfilteredCount: 6 });
      expect(first.structured.notice).toContain('did not recognize the field tag(s) `zz`');
      expect(second.structured.notice).toBe(first.structured.notice);
      expect(mockELink).toHaveBeenCalledOnce();
      expect(mockIciteCitedBy).toHaveBeenCalledOnce();
      expect(mockESearch).toHaveBeenCalledOnce();
      expect(mockESummary).toHaveBeenCalledTimes(2);
    });

    it('serves a later page of a similar list from the cache, whose unfiltered list is not', async () => {
      mockELink.mockResolvedValue(eLinkResponse(['300', '100', '200']));
      mockESearch.mockResolvedValue(matching(['100', '200']));
      await run({ relationship: 'similar', maxResults: 1 });
      const { pmids } = await run({ relationship: 'similar', maxResults: 1, offset: 1 });

      expect(pmids).toEqual(['200']);
      expect(mockELink).toHaveBeenCalledOnce();
      expect(mockESearch).toHaveBeenCalledOnce();
    });

    it('filters again for another query, relationship, or source, sharing the unfiltered citers', async () => {
      await run();
      await run({ query: 'crispr[ti]' });
      await run({ pmid: '31634902' });
      await run({ relationship: 'similar' });

      expect(terms()).toEqual([QUERY, 'crispr[ti]', QUERY, QUERY]);
      // The second query's citers came from the first call's list.
      expect(mockELink).toHaveBeenCalledTimes(3);
    });

    it('names an offset past the matches, not past the unfiltered list', async () => {
      const { pmids, structured, text } = await run({ offset: 3 });

      expect(pmids).toEqual([]);
      expect(structured.notice).toBe(
        'Offset 3 exceeds totalCount (3). Reset offset to 0 or reduce it below 3 to page through results.',
      );
      expect(text).toContain('No matching articles on this page.');
      expect(text).not.toContain('No related articles found.');
    });
  });

  describe('an empty page', () => {
    it.each([0, 10])(
      'says none of the articles match at offset %i, again from the cache',
      async (offset) => {
        mockESearch.mockResolvedValue(NO_MATCH);
        for (const { pmids, structured, text } of [await run({ offset }), await run({ offset })]) {
          expect(pmids).toEqual([]);
          expect(structured).toMatchObject({ totalCount: 0, unfilteredCount: 6 });
          expect(structured.notice).toBe('None of the 6 related articles match `query`.');
          expect(text).toContain('**Returned:** 0 of 0 | **Before `query`:** 6');
          expect(text).toContain('No matching articles on this page.');
        }
        expect(mockESearch).toHaveBeenCalledOnce();
        // A source with related articles is not checked for one with none.
        expect(mockESummary).not.toHaveBeenCalled();
      },
    );

    it('says there was nothing to filter for a source with no related articles, and asks no ESearch', async () => {
      mockELink.mockResolvedValue(eLinkResponse([], 'pubmed_pubmed_citedin'));
      mockExtractBriefSummaries.mockResolvedValue([{ pmid: '32450107', title: 'Source' }]);

      const { structured, text } = await run();

      expect(structured).toMatchObject({ totalCount: 0, unfilteredCount: 0 });
      expect(structured.notice).toBe(
        'No related articles with a PubMed PMID were found for PMID 32450107, so `query` was not run.',
      );
      expect(text).toContain('No related articles found.');
      expect(mockESearch).not.toHaveBeenCalled();
    });

    it('says so too when iCite’s record and ELink both list no citers', async () => {
      mockELink.mockResolvedValue(eLinkResponse([], 'pubmed_pubmed_citedin'));
      mockIciteCitedBy.mockResolvedValue({ kind: 'listed', pmids: [] });

      const { structured } = await run({ offset: 5 });

      expect(structured).toMatchObject({ source: 'icite', totalCount: 0, unfilteredCount: 0 });
      expect(structured.notice).toContain('so `query` was not run.');
      expect(mockESearch).not.toHaveBeenCalled();
    });
  });

  describe('a list that is not complete', () => {
    it('filters a partial cited_by list with its notice, and does not cache the result', async () => {
      mockIciteCitedBy.mockRejectedValue(down('icite_unreachable'));
      const { structured } = await run();
      await run();

      expect(structured).toMatchObject({ source: 'ncbi', totalCount: 3, unfilteredCount: 6 });
      expect(structured.notice).toContain('NIH iCite did not answer (icite_unreachable)');
      expect(mockESearch).toHaveBeenCalledTimes(2);
    });

    it('reads a fallback’s whole list, filters it, and does not cache the result', async () => {
      mockELink.mockRejectedValue(down('ncbi_unreachable'));
      mockEpmcCitations.mockResolvedValue({ pmids: CITERS, hitCount: 8, droppedNoPmid: 2 });

      const { pmids, structured } = await run({ maxResults: 1, offset: 1 });
      await run();

      expect(pmids).toEqual([REVIEWS[1]]);
      expect(structured).toMatchObject({ source: 'europepmc', totalCount: 3, unfilteredCount: 6 });
      expect(structured.notice).toContain('Europe PMC served 8 upstream rows for this request, 2');
      // Europe PMC's largest page, not the two rows this page needs.
      expect(mockEpmcCitations.mock.calls[0]?.slice(1, 3)).toEqual([1_000, 1]);
      expect(mockESearch).toHaveBeenCalledTimes(2);
    });

    it('filters the references a fallback serves for a source outside PMC', async () => {
      mockELink.mockResolvedValue({ eLinkResult: [{ LinkSet: {} }] });
      mockExtractBriefSummaries.mockResolvedValueOnce([{ pmid: '37952131', title: 'Source' }]);
      mockEpmcReferences.mockResolvedValue({ pmids: CITERS, hitCount: 6, droppedNoPmid: 0 });

      const { pmids, structured } = await run({ pmid: '37952131', relationship: 'references' });

      expect(pmids).toEqual(REVIEWS);
      expect(structured).toMatchObject({ source: 'europepmc', totalCount: 3, unfilteredCount: 6 });
    });

    it.each([
      [REVIEWS, 'Europe PMC paging stopped', 3],
      [[], 'None of the 10000 related articles read match `query`.', 0],
    ])(
      'says how many rows were filtered of how many reported when the fallback stops at its cap: matches %j',
      async (matches, said, totalCount) => {
        mockELink.mockRejectedValue(down('ncbi_unreachable'));
        const page = Array.from({ length: 1_000 }, (_, i) => String(50_000_000 + i));
        mockEpmcCitations.mockImplementation((_pmid: string, _size: number, n: number) =>
          Promise.resolve({
            pmids: n === 1 ? [...REVIEWS, ...page.slice(3)] : page,
            hitCount: 12_345,
            droppedNoPmid: 0,
          }),
        );
        mockESearch.mockResolvedValue(matches.length > 0 ? matching(matches) : NO_MATCH);

        const { structured } = await run();

        expect(structured).toMatchObject({ totalCount, unfilteredCount: 12_345 });
        expect(structured.notice).toContain(said);
        expect(structured.notice).toContain(
          'paging stopped after 10 pages, so `query` filtered the 10000 PubMed-addressable rows it had read of the 12345 rows Europe PMC reports; `totalCount` counts matches among the rows read alone.',
        );
        expect(structured.notice).not.toContain('this page holds rows');
      },
    );

    it('asks OpenAlex for its whole list too', async () => {
      mockELink.mockRejectedValue(down('ncbi_unreachable'));
      mockOaSimilar.mockResolvedValue({
        pmids: CITERS,
        totalCount: 6,
        droppedNoPmid: 0,
        reachCapped: false,
      });

      const { pmids } = await run({ relationship: 'similar' });

      expect(pmids).toEqual(REVIEWS);
      expect(mockOaSimilar.mock.calls[0]?.[1]).toBe(Number.POSITIVE_INFINITY);
    });
  });

  describe('a filter that fails', () => {
    it.each([
      ['ncbi_unreachable', 'omit `query` for the unfiltered list'],
      ['ncbi_deadline_exceeded', 'narrow `query` to under 10,000 PubMed matches'],
      ['queue_full', 'narrow `query` to under 10,000 PubMed matches'],
      ['ncbi_query_refused', 'write a number without its `#`'],
    ])('fails the call with NCBI’s own %s and its recovery', async (reason, hint) => {
      mockESearch.mockRejectedValue(down(reason));

      const { error, text } = await run();

      expect(error?.data.reason).toBe(reason);
      expect(error?.data.recovery?.hint).toContain(hint);
      expect(text).toContain(`reason ${reason}`);
      expect(mockEpmcCitations).not.toHaveBeenCalled();
      expect(mockESummary).not.toHaveBeenCalled();
    });

    it('fails the call after a fallback answered, never as all_providers_failed', async () => {
      mockELink.mockRejectedValue(down('ncbi_unreachable'));
      mockEpmcCitations.mockResolvedValue({ pmids: CITERS, hitCount: 6, droppedNoPmid: 0 });
      mockESearch.mockRejectedValue(down('ncbi_unreachable'));

      expect((await run()).error?.data.reason).toBe('ncbi_unreachable');
      expect(mockESearch).toHaveBeenCalledOnce();
    });

    it('caches nothing, so the next call filters again', async () => {
      mockESearch.mockRejectedValueOnce(down('ncbi_unreachable'));
      await run();

      expect((await run()).pmids).toEqual(REVIEWS);
    });
  });

  it('gives the filter half the time left, as a step the rows’ ESummary follows', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: 0 });
    try {
      await run();
      expect(mockESearch.mock.calls[0]?.[1]).toMatchObject({
        deadline: { expiresAt: 25_000, totalMs: 25_000 },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('lets a call sharing the filter finish when the other caller cancels', async () => {
    const controller = new AbortController();
    const reason = new DOMException('The caller cancelled the request.', 'AbortError');
    let respond: (value: ESearchResult) => void = () => {};
    mockESearch.mockImplementation(
      () =>
        new Promise((resolve) => {
          respond = resolve;
        }),
    );
    const input = findRelatedTool.input.parse({
      pmid: '32450107',
      relationship: 'cited_by',
      query: QUERY,
    });
    const cancelled = findRelatedTool.handler(
      input,
      createMockContext({ errors: findRelatedTool.errors, signal: controller.signal }),
    );
    const kept = findRelatedTool.handler(
      input,
      createMockContext({ errors: findRelatedTool.errors }),
    );
    await vi.waitFor(() => expect(mockESearch).toHaveBeenCalledOnce());

    controller.abort(reason);
    await expect(cancelled).rejects.toBe(reason);
    expect(mockESearch.mock.calls[0]?.[1].signal.aborted).toBe(false);

    respond(matching(REVIEWS));
    expect((await kept).articles.map((a) => a.pmid)).toEqual(REVIEWS);
    expect(mockESearch).toHaveBeenCalledOnce();
  });
});
