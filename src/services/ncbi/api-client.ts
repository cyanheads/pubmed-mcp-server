/**
 * @fileoverview Core HTTP client for NCBI E-utility requests. Handles URL construction,
 * API key injection, and GET/POST selection based on payload size. Single-attempt only;
 * retry logic lives in NcbiService.performRequest to cover both HTTP and XML-level errors.
 *
 * Requests go out through the framework's `fetchWithTimeout`, which bounds the whole
 * exchange, records it on `http.client.request.duration`, and fails a compressed body
 * that was cut off. Its failures are mapped back onto this client's own by
 * {@link toClientError}: the service's retry loop, its deadline handling, and the
 * `<ERROR>` reclassifier read those.
 * @module src/services/ncbi/api-client
 */

import { McpError, serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import {
  fetchWithTimeout,
  httpErrorFromResponse,
  logger,
  type RequestContext,
  requestContextService,
} from '@cyanheads/mcp-ts-core/utils';

import { NCBI_EUTILS_BASE_URL, type NcbiRequestOptions, type NcbiRequestParams } from './types.js';

/** Maximum encoded query-string length before automatically switching to POST. */
const POST_THRESHOLD = 2000;

/**
 * Every status a refused request can carry. `fetchWithTimeout` logs a status listed as
 * expected at `debug`: the service retries most of these, answers one of them as an empty
 * result, and logs what it gives up on, so none is an `error` record here.
 */
const NON_2XX_STATUSES = Array.from({ length: 300 }, (_, index) => 300 + index);

/**
 * Bytes of a non-2xx body `fetchWithTimeout` captures. At its 16 KiB scan ceiling it
 * keeps a body whole or keeps the head, never the head and tail with the middle cut out,
 * so the 500 bytes {@link toClientError} keeps are always the first ones, where an
 * eutils body opens its `<ERROR>`.
 */
const ERROR_BODY_CAPTURE_BYTES = 16_384;

/** What `fetchWithTimeout` documents as `data.body` when a non-2xx body ended early or stalled. */
const UNREADABLE_BODY = 'Could not read response body';

/** Wraps what ended a request that got no usable answer as `ncbi_unreachable`. */
function unreachable(cause: unknown, where: Record<string, unknown>): McpError {
  const msg = cause instanceof Error ? cause.message : String(cause);
  return serviceUnavailable(
    `NCBI request failed: ${msg}`,
    { reason: 'ncbi_unreachable', ...where },
    { cause },
  );
}

/**
 * What a failed `fetchWithTimeout` exchange means to this client's callers.
 *
 * - A non-2xx is the framework's status-mapped error naming NCBI and `where`, with the
 *   first 500 bytes of the body on `data.body`, server-side only.
 * - A 400 whose body could not be read is `ncbi_unreachable`. NCBI answers some backend
 *   failures with a 400, and only the body tells one from a request it refused (#155, #314).
 * - An abort of `signal` is its reason: thrown as it is when it is an `McpError`,
 *   otherwise wrapped as `ncbi_unreachable`.
 * - The per-request timeout, a network failure, a body cut off or corrupt, and a redirect
 *   that leads nowhere are `ncbi_unreachable`, chaining the runtime's own error. The
 *   request URL carries `api_key` and the operator's `email`; `fetchWithTimeout` has
 *   already cut every URL in that error's text to its origin.
 */
function toClientError(
  error: unknown,
  where: Record<string, unknown>,
  signal: AbortSignal | undefined,
): McpError | Promise<McpError> {
  const failure = error instanceof McpError ? error.data : undefined;
  if (typeof failure?.status === 'number') {
    const { status, statusText, body, retryAfter } = failure;
    if (status === 400 && body === UNREADABLE_BODY) {
      return unreachable(new Error('HTTP 400 with a body that could not be read'), where);
    }
    const reply = new Response(status === 304 ? null : String(body), {
      status,
      statusText: String(statusText),
      ...(retryAfter !== undefined && { headers: { 'Retry-After': String(retryAfter) } }),
    });
    return httpErrorFromResponse(reply, { service: 'NCBI', data: where });
  }
  if (signal?.aborted) {
    return signal.reason instanceof McpError ? signal.reason : unreachable(signal.reason, where);
  }
  if (failure?.errorSource === 'FetchTimeout') {
    return unreachable(new DOMException('The operation timed out.', 'TimeoutError'), where);
  }
  return unreachable(error instanceof McpError ? (error.cause ?? error) : error, where);
}

export interface NcbiApiClientConfig {
  adminEmail?: string;
  apiKey?: string;
  timeoutMs: number;
  toolIdentifier: string;
}

/**
 * Low-level HTTP client for NCBI E-utilities. Constructs URLs, injects credentials,
 * and chooses GET/POST based on payload size. Single-attempt — retry logic lives
 * in {@link NcbiService.performRequest} so it covers both HTTP and XML-level errors.
 */
export class NcbiApiClient {
  constructor(private readonly config: NcbiApiClientConfig) {}

  async makeRequest(
    endpoint: string,
    params: NcbiRequestParams,
    options?: NcbiRequestOptions,
  ): Promise<string> {
    const finalParams = this.buildParams(params);
    const usePost = this.shouldPost(finalParams, options);
    const suffix = endpoint.includes('.') ? '' : '.fcgi';
    const url = `${NCBI_EUTILS_BASE_URL}/${endpoint}${suffix}`;
    const encoded = new URLSearchParams(finalParams).toString();

    const context = requestContextService.createRequestContext({
      operation: 'NcbiHttpRequest',
      additionalContext: { endpoint },
    });
    logger.debug(`NCBI HTTP request: ${usePost ? 'POST' : 'GET'} ${endpoint}`, context);

    /**
     * The framework classifies both 500 and 501 as ServiceUnavailable, so the
     * transient mesh-layer 500s the eutils proxy returns reach the retry loop in
     * NcbiService.withRetry. A 501 also carries `data.retryable: false`, which that
     * gate honors to fail a Not Implemented response on the first attempt.
     */
    return usePost
      ? await this.send(url, context, { endpoint }, options?.signal, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: encoded,
        })
      : await this.send(
          encoded ? `${url}?${encoded}` : url,
          context,
          { endpoint },
          options?.signal,
        );
  }

  /**
   * Make a GET request to a non-eutils NCBI endpoint (e.g., PMC ID Converter).
   * Injects tool and email params but not api_key (eutils-specific).
   *
   * Records and error data name the URL's host and the caller's own params,
   * never the request URL, whose query carries the operator's email. A non-2xx
   * body (first 500 bytes) is the framework's capture, so `error.data.body` reads
   * it server-side while every client envelope leaves it out.
   */
  async makeExternalRequest(
    url: string,
    params: NcbiRequestParams,
    externalSignal?: AbortSignal,
  ): Promise<string> {
    const finalParams: Record<string, string> = {
      tool: this.config.toolIdentifier,
      ...(this.config.adminEmail && { email: this.config.adminEmail }),
    };
    for (const [key, value] of Object.entries(params)) {
      if (value != null) finalParams[key] = String(value);
    }

    const qs = new URLSearchParams(finalParams).toString();
    const fullUrl = qs ? `${url}?${qs}` : url;
    const host = URL.parse(url)?.host;

    const context = requestContextService.createRequestContext({
      operation: 'NcbiExternalRequest',
      additionalContext: { host, params },
    });
    logger.debug('NCBI external request: GET', context);
    return await this.send(fullUrl, context, { host }, externalSignal);
  }

  /**
   * One exchange, body included, bounded by `timeoutMs` and `signal`, whichever ends it
   * first. Every rejection is what {@link toClientError} makes of the failure.
   */
  private async send(
    url: string,
    context: RequestContext,
    where: Record<string, unknown>,
    signal: AbortSignal | undefined,
    init?: Pick<RequestInit, 'body' | 'headers' | 'method'>,
  ): Promise<string> {
    try {
      const response = await fetchWithTimeout(url, this.config.timeoutMs, context, {
        ...init,
        ...(signal && { signal }),
        errorBodyLimit: ERROR_BODY_CAPTURE_BYTES,
        expectedStatuses: NON_2XX_STATUSES,
      });
      return await response.text();
    } catch (error: unknown) {
      throw await toClientError(error, where, signal);
    }
  }

  private buildParams(params: NcbiRequestParams): Record<string, string> {
    const raw: Record<string, string | number | undefined> = {
      tool: this.config.toolIdentifier,
      email: this.config.adminEmail,
      api_key: this.config.apiKey,
      ...params,
    };

    const result: Record<string, string> = {};
    for (const [key, value] of Object.entries(raw)) {
      if (value != null) {
        result[key] = String(value);
      }
    }
    return result;
  }

  private shouldPost(params: Record<string, string>, options?: NcbiRequestOptions): boolean {
    if (options?.usePost) return true;
    const queryString = new URLSearchParams(params).toString();
    return queryString.length > POST_THRESHOLD;
  }
}
