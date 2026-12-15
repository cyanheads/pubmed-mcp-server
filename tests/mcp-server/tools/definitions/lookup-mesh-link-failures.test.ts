/**
 * @fileoverview How `pubmed_lookup_mesh` answers when the request that resolves a
 * page's linked records fails (#326): every upstream outcome of that request — an HTTP
 * 404, another 4xx, a 429, a 5xx, a malformed body, a per-request timeout, the call's
 * deadline running out mid-request or before it starts — returns the page's records
 * without link fields and a notice, while a caller cancellation still rejects. Runs the
 * real NcbiService, NcbiApiClient, and NcbiResponseHandler behind a stubbed global
 * fetch, so each status reaches the tool through the service's own classification.
 * @module tests/mcp-server/tools/definitions/lookup-mesh-link-failures.test
 */

import type { ContentBlock } from '@cyanheads/mcp-ts-core';
import { createMockContext, getEnrichment, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { createPacer } from '@cyanheads/mcp-ts-core/utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { textBlocks } from '../../../_helpers.js';
import { driveUntilSettled, track } from '../../../services/ncbi/_fake-clock.js';
import { MESH_V2_RECORDS, meshSummaryXml } from './_mesh-esummary-fixtures.js';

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

const harness = vi.hoisted(() => ({ service: undefined as unknown }));

vi.mock('@/services/ncbi/ncbi-service.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/ncbi/ncbi-service.js')>();
  return { ...actual, getNcbiService: () => harness.service };
});

const { NcbiService } = await import('@/services/ncbi/ncbi-service.js');
const { NcbiApiClient } = await import('@/services/ncbi/api-client.js');
const { NcbiResponseHandler } = await import('@/services/ncbi/response-handler.js');
const { lookupMeshTool } = await import('@/mcp-server/tools/definitions/lookup-mesh.tool.js');

/** Myocardial Infarction, the exact match pinned to the page. */
const PAGE_UID = '68009203';
/** Its two parents and six children, the UIDs the link request asks for. */
const LINK_UIDS = '68017202,68007238,68056988,68056989,2101083,2016755,68012770,2016754';
const SEARCH_XML = `<?xml version="1.0" encoding="UTF-8" ?>\n<eSearchResult><Count>1</Count><RetMax>1</RetMax><RetStart>0</RetStart><IdList><Id>${PAGE_UID}</Id></IdList></eSearchResult>\n`;
/** The notice a failure leaves: its reason when it carries one, a retry only when one can help. */
const NOT_RESOLVED =
  /^NCBI did not resolve this page's linked MeSH records(?: \(`([a-z_]+)`\))?, so its records are returned without pharmacological actions, mapped headings, or broader and narrower headings\.( Retry the call to get them\.)?$/;
const LINK_FIELDS = [
  'pharmacologicalActions',
  'headingsMappedTo',
  'broaderHeadings',
  'narrowerHeadings',
];

type LinkReply = (init: RequestInit | undefined) => Promise<Response>;

let fetchSpy: ReturnType<typeof vi.spyOn>;

/** The `id` of each eSummary request fetch was asked for, in order. */
const summaryRequests = () =>
  fetchSpy.mock.calls
    .map((args: unknown[]) => new URL(String(args[0])))
    .filter((url: URL) => url.pathname.endsWith('/esummary.fcgi'))
    .map((url: URL) => url.searchParams.get('id'));

/**
 * NCBI as the page sees it: both ESearches name Myocardial Infarction and its summary
 * answers; `linkReply` answers the request for its linked records. `onPage` runs as
 * the page's summary is served.
 */
function stubNcbi(linkReply: LinkReply, onPage: () => void = () => {}) {
  fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith('/esearch.fcgi')) {
      return Promise.resolve(new Response(SEARCH_XML, { status: 200 }));
    }
    if (url.pathname.endsWith('/esummary.fcgi') && url.searchParams.get('id') === PAGE_UID) {
      onPage();
      return Promise.resolve(
        new Response(meshSummaryXml([MESH_V2_RECORDS[PAGE_UID] as string]), { status: 200 }),
      );
    }
    if (url.pathname.endsWith('/esummary.fcgi')) return linkReply(init);
    throw new Error(`unexpected request ${url.pathname}`);
  });
}

/** A fetch that never answers on its own: it rejects with its signal's reason once that aborts. */
const hangUntilAborted: LinkReply = (init) =>
  new Promise((_resolve, reject) => {
    const signal = init?.signal as AbortSignal;
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });

beforeEach(() => {
  // No retries and a provider deadline past the tool call's 50 s, so each outcome is
  // the first attempt's and the call's own deadline is the one that binds.
  harness.service = new NcbiService(
    new NcbiApiClient({ toolIdentifier: 'test', timeoutMs: 120_000 }),
    createPacer({ name: 'ncbi-test' }),
    new NcbiResponseHandler(),
    0,
    60_000,
  );
});

afterEach(() => {
  fetchSpy.mockRestore();
  vi.useRealTimers();
});

describe('pubmed_lookup_mesh when the linked-record request fails (#326)', () => {
  it.each([
    ['HTTP 404', () => new Response('Not Found', { status: 404 }), undefined, false],
    [
      'HTTP 400',
      () =>
        new Response('<eSummaryResult><ERROR>Invalid uid</ERROR></eSummaryResult>', {
          status: 400,
        }),
      undefined,
      false,
    ],
    ['HTTP 501', () => new Response('Not Implemented', { status: 501 }), undefined, false],
    [
      'a not-found error',
      () =>
        new Response(
          '<eSummaryResult><ERROR>UID=1: cannot get document summary</ERROR></eSummaryResult>',
          { status: 200 },
        ),
      'ncbi_resource_not_found',
      false,
    ],
    [
      'HTTP 429',
      () => new Response('', { status: 429, headers: { 'Retry-After': '1' } }),
      'ncbi_rate_limited',
      true,
    ],
    [
      'HTTP 500',
      () => new Response('Internal Server Error', { status: 500 }),
      'ncbi_unreachable',
      true,
    ],
    [
      'a malformed body',
      () => new Response('<eSummaryResult><DocumentSummarySet>', { status: 200 }),
      'ncbi_invalid_response',
      true,
    ],
    [
      'a per-request timeout',
      () => {
        throw new DOMException('The operation timed out.', 'TimeoutError');
      },
      'ncbi_unreachable',
      true,
    ],
  ])(
    '%s: returns the record without links, with a notice on both surfaces',
    async (_label, reply, reason, retryable) => {
      stubNcbi(async () => reply());

      const result = await runToolContract(lookupMeshTool, { query: 'Myocardial Infarction' });

      expect(result.isError).toBeFalsy();
      const { results, notice } = result.structuredContent as {
        results: Record<string, unknown>[];
        notice?: string;
      };
      expect(results.map((r) => [r.entrezUid, r.name])).toEqual([
        [PAGE_UID, 'Myocardial Infarction'],
      ]);
      for (const field of LINK_FIELDS) expect(results[0]).not.toHaveProperty(field);
      const match = notice?.match(NOT_RESOLVED);
      expect(match).not.toBeNull();
      expect(match?.[1]).toBe(reason);
      expect(match?.[2]).toBe(retryable ? ' Retry the call to get them.' : undefined);
      const text = textBlocks(result.content as ContentBlock[])
        .map((b) => b.text)
        .join('\n');
      expect(text).toContain("NCBI did not resolve this page's linked MeSH records");
      expect(text.includes('Retry the call')).toBe(retryable);
      expect(text).not.toMatch(/Broader Headings|Narrower Headings/);
      // One attempt at the link request, after the page's.
      expect(summaryRequests()).toEqual([PAGE_UID, LINK_UIDS]);
    },
  );

  it('the call deadline expiring mid-request: degrades at the call’s 50 s, not NCBI’s 60 s', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const startedAt = Date.now();
    stubNcbi(hangUntilAborted);
    const ctx = createMockContext({ errors: lookupMeshTool.errors });

    const handle = track(
      Promise.resolve(
        lookupMeshTool.handler(lookupMeshTool.input.parse({ query: 'Myocardial Infarction' }), ctx),
      ),
    );
    const outcome = await driveUntilSettled(handle, 70_000);

    expect(outcome).toEqual({ ok: true });
    expect(Date.now() - startedAt).toBe(50_000);
    expect(getEnrichment(ctx).notice).toMatch(NOT_RESOLVED);
    expect(getEnrichment(ctx).notice).toContain('(`ncbi_deadline_exceeded`)');
    expect(summaryRequests()).toEqual([PAGE_UID, LINK_UIDS]);
  });

  it('the call deadline spent before the request starts: sends nothing and degrades', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const startedAt = Date.now();
    // The page's summary answers as the call's 50 s run out.
    stubNcbi(
      () => Promise.reject(new Error('the link request must not be sent')),
      () => vi.setSystemTime(startedAt + 50_000),
    );

    const result = await runToolContract(lookupMeshTool, { query: 'Myocardial Infarction' });

    expect(result.isError).toBeFalsy();
    const { results, notice } = result.structuredContent as {
      results: Record<string, unknown>[];
      notice?: string;
    };
    expect(results[0]).not.toHaveProperty('broaderHeadings');
    expect(notice).toMatch(NOT_RESOLVED);
    expect(notice).toContain('(`ncbi_deadline_exceeded`)');
    expect(summaryRequests()).toEqual([PAGE_UID]);
  });

  it('a caller cancellation mid-request: rejects with the caller’s reason, no page', async () => {
    const controller = new AbortController();
    const reason = new DOMException('The caller cancelled the request.', 'AbortError');
    stubNcbi((init) => {
      const pending = hangUntilAborted(init);
      controller.abort(reason);
      return pending;
    });

    await expect(
      lookupMeshTool.handler(
        lookupMeshTool.input.parse({ query: 'Myocardial Infarction' }),
        createMockContext({ errors: lookupMeshTool.errors, signal: controller.signal }),
      ),
    ).rejects.toBe(reason);
    expect(summaryRequests()).toEqual([PAGE_UID, LINK_UIDS]);
  });
});
