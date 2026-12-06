/**
 * @fileoverview Low-level HTTP client for the OpenAlex API. Builds URLs,
 * injects the optional polite-pool email, and exposes single-attempt fetch
 * calls. Retry logic lives in `OpenAlexService`.
 * @module src/services/openalex/api-client
 */

import type { z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError, serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import { fetchWithTimeout, logger, requestContextService } from '@cyanheads/mcp-ts-core/utils';

import { readBody } from '@/services/fetch-redaction.js';

import {
  OPENALEX_API_BASE,
  OPENALEX_MAX_PAGE_SIZE,
  type OpenAlexListedWork,
  type OpenAlexWork,
  OpenAlexWorkSchema,
  OpenAlexWorksResponseSchema,
} from './types.js';

const USER_AGENT = 'pubmed-mcp-server (+https://github.com/cyanheads/pubmed-mcp-server)';

/**
 * A response body read through its boundary `schema`. A body that is not JSON
 * and one that is JSON without the fields the service reads — a work with no
 * `id`, a `null` body — both fail as `openalex_invalid_response`; the second
 * carries its schema failure as the cause, which the service's retry gate
 * reads to leave it unretried. Neither quotes the body or the schema failure
 * to the caller. (#334)
 */
function parseBody<S extends z.ZodType>(schema: S, text: string): z.infer<S> {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch (error: unknown) {
    throw serviceUnavailable(
      'OpenAlex returned a non-JSON body.',
      { reason: 'openalex_invalid_response' },
      { cause: error },
    );
  }
  const parsed = schema.safeParse(body);
  if (parsed.success) return parsed.data;
  throw serviceUnavailable(
    'OpenAlex returned JSON without the fields its works need.',
    { reason: 'openalex_invalid_response' },
    { cause: parsed.error },
  );
}

export interface OpenAlexApiClientConfig {
  /** Admin email for OpenAlex polite pool (mailto= param). Optional. */
  email?: string;
  timeoutMs: number;
}

/**
 * Low-level HTTP client for OpenAlex. Single-attempt — retries upstream.
 *
 * Every method here resolves only on HTTP 2xx: `fetchWithTimeout` throws a
 * status-mapped `McpError` for any non-2xx rather than returning the failing
 * `Response`, so a `!response.ok` check after the call can never run. A status
 * that needs graceful handling is converted in the catch block by inspecting
 * `error.code` — see `getWorkByPmid`'s 404 → `null`. (#90)
 */
export class OpenAlexApiClient {
  constructor(private readonly config: OpenAlexApiClientConfig) {}

  /**
   * Fetch a single work by PMID. Returns the work record (with related_works
   * and referenced_works populated) or null when the PMID is unknown.
   *
   * `fetchWithTimeout` throws a status-mapped `McpError` on any non-2xx rather
   * than resolving with the `Response` (`expectedStatuses` only lowers the log
   * severity), so a PMID OpenAlex doesn't index arrives here as
   * `McpError(NotFound)` and must be converted in the catch block. Every other
   * failure keeps throwing. (#90)
   */
  async getWorkByPmid(pmid: string, signal?: AbortSignal): Promise<OpenAlexWork | null> {
    const params = new URLSearchParams({
      select: 'id,related_works,referenced_works',
    });
    if (this.config.email) params.set('mailto', this.config.email);

    const url = `${OPENALEX_API_BASE}/works/pmid:${encodeURIComponent(pmid)}?${params.toString()}`;
    const ctx = requestContextService.createRequestContext({
      operation: 'OpenAlexGetWorkByPmid',
      additionalContext: { pmid },
    });

    let response: Response;
    try {
      response = await fetchWithTimeout(url, this.config.timeoutMs, ctx, {
        headers: { Accept: 'application/json', 'User-Agent': USER_AGENT },
        expectedStatuses: [404],
        ...(signal && { signal }),
      });
    } catch (error: unknown) {
      if (error instanceof McpError) {
        if (error.code === JsonRpcErrorCode.NotFound) return null;
        throw error;
      }
      const msg = error instanceof Error ? error.message : String(error);
      throw serviceUnavailable(
        `OpenAlex request failed: ${msg}`,
        { reason: 'openalex_unreachable' },
        { cause: error },
      );
    }

    return parseBody(OpenAlexWorkSchema, await readBody(response.text()));
  }

  /**
   * Batch-resolve a list of OpenAlex work IDs to their PMIDs.
   * Uses the filter=openalex:W1|W2|... endpoint with select=id,ids.
   *
   * One call resolves one batch: the OR-filter accepts at most
   * `OPENALEX_MAX_FILTER_VALUES` values and the endpoint serves at most
   * `OPENALEX_MAX_PAGE_SIZE` rows, so splitting a longer list is the caller's
   * job (`OpenAlexService`). Results arrive in OpenAlex's order, not the
   * requested one.
   */
  resolveOaIdsToPmids(oaIds: string[], signal?: AbortSignal): Promise<OpenAlexListedWork[]> {
    if (oaIds.length === 0) return Promise.resolve([]);

    // Strip https://openalex.org/ prefix if present — filter expects bare IDs
    const bareIds = oaIds.map((id) =>
      id.startsWith('https://openalex.org/') ? id.slice('https://openalex.org/'.length) : id,
    );

    const params = new URLSearchParams({
      filter: `openalex:${bareIds.join('|')}`,
      select: 'id,ids',
      per_page: String(Math.min(oaIds.length, OPENALEX_MAX_PAGE_SIZE)),
    });
    if (this.config.email) params.set('mailto', this.config.email);

    const url = `${OPENALEX_API_BASE}/works?${params.toString()}`;
    return this.fetchWorksList(url, 'OpenAlexResolveOaIds', signal);
  }

  /**
   * Fetch one page of works that cite a given OpenAlex work ID (the cited_by
   * relationship). Returns up to `perPage` records plus OpenAlex's own total.
   *
   * `page` is 1-based. Basic paging is bounded by `page × per_page ≤ 10,000`;
   * past that OpenAlex rejects the request and requires cursor paging, so the
   * caller's page cap must keep the walk inside that ceiling.
   */
  async getCitedBy(
    oaId: string,
    perPage: number,
    page: number,
    signal?: AbortSignal,
  ): Promise<{ works: OpenAlexListedWork[]; totalCount: number }> {
    // Strip full URL prefix if needed
    const bareId = oaId.startsWith('https://openalex.org/')
      ? oaId.slice('https://openalex.org/'.length)
      : oaId;

    const params = new URLSearchParams({
      filter: `cites:${bareId}`,
      select: 'id,ids',
      per_page: String(Math.min(perPage, OPENALEX_MAX_PAGE_SIZE)),
      page: String(page),
    });
    if (this.config.email) params.set('mailto', this.config.email);

    const url = `${OPENALEX_API_BASE}/works?${params.toString()}`;
    const ctx = requestContextService.createRequestContext({
      operation: 'OpenAlexGetCitedBy',
      additionalContext: { oaId: bareId, page },
    });

    let response: Response;
    try {
      response = await fetchWithTimeout(url, this.config.timeoutMs, ctx, {
        headers: { Accept: 'application/json', 'User-Agent': USER_AGENT },
        ...(signal && { signal }),
      });
    } catch (error: unknown) {
      if (error instanceof McpError) throw error;
      const msg = error instanceof Error ? error.message : String(error);
      throw serviceUnavailable(
        `OpenAlex request failed: ${msg}`,
        { reason: 'openalex_unreachable' },
        { cause: error },
      );
    }

    const parsed = parseBody(OpenAlexWorksResponseSchema, await readBody(response.text()));

    logger.debug(
      'OpenAlex cited_by response',
      requestContextService.createRequestContext({
        operation: 'OpenAlexGetCitedByDone',
        additionalContext: {
          oaId: bareId,
          page,
          totalCount: parsed.meta?.count,
          resultCount: parsed.results?.length,
        },
      }),
    );

    return {
      works: parsed.results ?? [],
      totalCount: parsed.meta?.count ?? 0,
    };
  }

  /** Helper: fetch a /works?... URL and return parsed results. */
  private async fetchWorksList(
    url: string,
    operation: string,
    signal?: AbortSignal,
  ): Promise<OpenAlexListedWork[]> {
    const ctx = requestContextService.createRequestContext({ operation });

    let response: Response;
    try {
      response = await fetchWithTimeout(url, this.config.timeoutMs, ctx, {
        headers: { Accept: 'application/json', 'User-Agent': USER_AGENT },
        ...(signal && { signal }),
      });
    } catch (error: unknown) {
      if (error instanceof McpError) throw error;
      const msg = error instanceof Error ? error.message : String(error);
      throw serviceUnavailable(
        `OpenAlex request failed: ${msg}`,
        { reason: 'openalex_unreachable' },
        { cause: error },
      );
    }

    return parseBody(OpenAlexWorksResponseSchema, await readBody(response.text())).results ?? [];
  }
}
