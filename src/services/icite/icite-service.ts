/**
 * @fileoverview NIH iCite service behind `pubmed_fetch_citation_metrics` (a batch
 * of metrics records) and `pubmed_find_related` (one record's citing PMIDs): one
 * `/pubs` request per call, retried on transient failures within a total
 * deadline — the citing-list request at most once — its records checked against
 * the PMIDs sent — a record for a PMID not sent fails as
 * `icite_unrequested_record`, unretried.
 *
 * The total deadline is iCite's own, or the time the tool call has left when
 * that is less. Its expiry ends the call as `icite_deadline_exceeded`. Once the
 * attempts stop without it — retries ran out, or the next backoff would not fit
 * the time left — the last attempt's `data.reason` is kept
 * (`icite_invalid_response` for a body that is not the JSON envelope), a
 * `ServiceUnavailable` with no reason — a network failure or an HTTP 5xx other
 * than 501 and 504 — is reported as `icite_unreachable`, and a `Timeout` as
 * `icite_timed_out`. A 501, which a retry repeats, carries no reason, and a
 * `RateLimited` keeps its own code and any upstream `retryAfter`.
 *
 * Reuses the Europe PMC per-request timeout and retry count (the same settings
 * the OpenAlex service runs on); iCite takes no key or contact email.
 *
 * @module src/services/icite/icite-service
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import {
  JsonRpcErrorCode,
  McpError,
  serviceUnavailable,
  timeout,
} from '@cyanheads/mcp-ts-core/errors';
import { logger, requestContextService, withRetry } from '@cyanheads/mcp-ts-core/utils';

import { getServerConfig } from '@/config/server-config.js';
import { type CallDeadline, upstreamBound } from '@/services/call-deadline.js';
import { IciteApiClient, type PubsRecord } from './api-client.js';
import {
  ICITE_CITED_BY_FIELDS,
  ICITE_CITED_BY_MAX_RETRIES,
  ICITE_DEADLINE_MS,
  ICITE_FIELDS,
  ICITE_MAX_PMID,
  type IciteCitedBy,
  type IciteCitedByRawRecord,
  type IciteRawRecord,
  type IciteRecord,
} from './types.js';

const CANONICAL_PMID_RE = /^[1-9]\d*$/;

const finite = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined;
const flag = (value: unknown): boolean | undefined =>
  typeof value === 'boolean' ? value : undefined;
const text = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() !== '' ? value : undefined;

/** `{ [key]: value }` when `value` is defined, `{}` otherwise — an absent value stays absent. */
const present = <K extends string, V>(key: K, value: V | undefined) =>
  (value === undefined ? {} : { [key]: value }) as Partial<Record<K, V>>;

/**
 * `cited_by_clin` counted. iCite leaves it null rather than `[]` when no
 * clinical article cites the record, so null beside `citedByClinicalArticle:
 * false` is a count of 0; any other null is unknown, as is the count of a
 * record that carries no flag at all.
 */
function clinicalCitationCount(raw: IciteRawRecord): number | undefined {
  const cited = flag(raw.citedByClinicalArticle);
  if (cited === undefined) return;
  if (Array.isArray(raw.cited_by_clin)) return raw.cited_by_clin.length;
  return cited === false && raw.cited_by_clin == null ? 0 : undefined;
}

/**
 * `cited_by_clin` as PMID strings, in iCite's order (iCite sends integers).
 * Absent unless it is a non-empty list of PMIDs: a list holding anything else
 * is dropped whole, like any mistyped value, and its count stays as counted.
 */
function clinicalCitationPmids(raw: IciteRawRecord): string[] | undefined {
  if (!Array.isArray(raw.cited_by_clin) || raw.cited_by_clin.length === 0) return;
  const pmids: string[] = [];
  for (const entry of raw.cited_by_clin) {
    const pmid = typeof entry === 'number' ? String(entry) : entry;
    if (typeof pmid !== 'string' || !CANONICAL_PMID_RE.test(pmid)) return;
    pmids.push(pmid);
  }
  return pmids;
}

/**
 * Map one raw record to an {@link IciteRecord}, dropping every null or
 * mistyped value. `provisional` is kept only beside an RCR: iCite reports
 * `false` for a record with no RCR at all, which would read as a final RCR that
 * does not exist. Returns `undefined` for a record whose PMID is not a PMID.
 */
function normalizeRecord(raw: IciteRawRecord): IciteRecord | undefined {
  const pmid = String(raw.pmid);
  if (!CANONICAL_PMID_RE.test(pmid)) return;
  const relativeCitationRatio = finite(raw.relative_citation_ratio);
  return {
    pmid,
    ...present('title', text(raw.title)),
    ...present('year', finite(raw.year)),
    ...present('journal', text(raw.journal)),
    ...present('doi', text(raw.doi)),
    ...present('isResearchArticle', flag(raw.is_research_article)),
    ...present('isClinical', flag(raw.is_clinical)),
    ...present('relativeCitationRatio', relativeCitationRatio),
    ...present(
      'rcrProvisional',
      relativeCitationRatio === undefined ? undefined : flag(raw.provisional),
    ),
    ...present('nihPercentile', finite(raw.nih_percentile)),
    ...present('citationCount', finite(raw.citation_count)),
    ...present('citationsPerYear', finite(raw.citations_per_year)),
    ...present('expectedCitationsPerYear', finite(raw.expected_citations_per_year)),
    ...present('fieldCitationRate', finite(raw.field_citation_rate)),
    ...present('apt', finite(raw.apt)),
    ...present('human', finite(raw.human)),
    ...present('animal', finite(raw.animal)),
    ...present('molecularCellular', finite(raw.molecular_cellular)),
    ...present('citedByClinicalArticle', flag(raw.citedByClinicalArticle)),
    ...present('clinicalCitationCount', clinicalCitationCount(raw)),
    ...present('clinicalCitationPmids', clinicalCitationPmids(raw)),
  };
}

/**
 * A citing-list entry as the PMID it names: a positive integer no larger than
 * {@link ICITE_MAX_PMID}, or the canonical digit string of one (iCite sends
 * integers). `undefined` for anything else.
 */
function citingPmid(entry: unknown): number | undefined {
  const pmid =
    typeof entry === 'number'
      ? entry
      : typeof entry === 'string' && CANONICAL_PMID_RE.test(entry)
        ? Number(entry)
        : undefined;
  return pmid !== undefined && Number.isSafeInteger(pmid) && pmid > 0 && pmid <= ICITE_MAX_PMID
    ? pmid
    : undefined;
}

/**
 * A record's citing list. iCite leaves `cited_by` null rather than `[]` when it
 * counts no citations, so null beside `citation_count: 0` is an empty list; null
 * beside any other count, or a list holding anything that is not a PMID, leaves
 * the citers unknown — never an empty list, and never a partial one.
 */
function citedByOf(raw: IciteCitedByRawRecord): IciteCitedBy {
  const list = raw.cited_by;
  if (list == null) {
    return raw.citation_count === 0 ? { kind: 'listed', pmids: [] } : { kind: 'unlisted' };
  }
  if (!Array.isArray(list)) return { kind: 'unlisted' };
  const pmids: number[] = [];
  for (const entry of list) {
    const pmid = citingPmid(entry);
    if (pmid === undefined) return { kind: 'unlisted' };
    pmids.push(pmid);
  }
  return { kind: 'listed', pmids };
}

/**
 * The failure for a record whose PMID this call did not send. The same PMID list
 * draws the same answer, so the error carries `retryable: false` itself — the
 * framework fills in only the contract's recovery hint on a service throw, not
 * its `retryable`.
 */
function unrequestedRecord(pmid: unknown): McpError {
  return serviceUnavailable(
    `NIH iCite answered with a record for PMID ${String(pmid)}, which this call did not request.`,
    { reason: 'icite_unrequested_record', retryable: false, unrequestedPmid: String(pmid) },
  );
}

const OPERATION = 'NIH iCite /pubs';

/**
 * The reason a failure the attempts stopped on is reported under, by its code, when it
 * carries none. Each one's contract offers a retry, so a failure marked `retryable: false`
 * (an HTTP 501) is never given one.
 */
const REASON_BY_CODE = new Map<JsonRpcErrorCode, string>([
  [JsonRpcErrorCode.ServiceUnavailable, 'icite_unreachable'],
  [JsonRpcErrorCode.Timeout, 'icite_timed_out'],
]);

/** The expiry of the deadline a call ran under, `deadlineMs` long. */
function deadlineExceeded(deadlineMs: number, cause?: unknown): McpError {
  return timeout(
    `NIH iCite request deadline (${deadlineMs}ms) exceeded`,
    { reason: 'icite_deadline_exceeded', deadlineMs },
    cause === undefined ? undefined : { cause },
  );
}

/**
 * Maps what the retry loop throws onto this service's failure reasons. A caller's
 * abort never reaches here.
 *
 * - The deadline fired — mid-request or mid-backoff → `icite_deadline_exceeded`,
 *   with `deadlineMs`.
 * - The loop stopped because the next backoff would not fit the time left → the
 *   last attempt's error as when retries run out, below. It arrives as the same
 *   `retry_deadline_exceeded` an expiry does, and its timing cannot tell the two
 *   apart (timers can fire early), so the loop's own signal does.
 * - Every other failure keeps its `data.reason`; one with none is stamped the
 *   reason {@link REASON_BY_CODE} names for its code, and any other code, or a
 *   failure marked `retryable: false`, passes through unchanged.
 */
function toServiceError(error: unknown, deadlineFired: boolean, deadlineMs: number): unknown {
  if (!(error instanceof McpError)) return error;
  let failure = error;
  if (error.data?.reason === 'retry_deadline_exceeded') {
    if (deadlineFired) return deadlineExceeded(deadlineMs, error);
    failure = asExhausted(error.cause, Number(error.data.retryAttempts));
  }
  const unnamed = failure.data?.reason === undefined && failure.data?.retryable !== false;
  const reason = unnamed ? REASON_BY_CODE.get(failure.code) : undefined;
  if (reason === undefined) return failure;
  return new McpError(
    failure.code,
    failure.message,
    { ...failure.data, reason },
    { cause: failure },
  );
}

/**
 * The last attempt's error in the shape `withRetry` gives one whose retries ran out:
 * the attempt count in the message and as `retryAttempts`. A failure that is not an
 * `McpError` — a body that failed mid-stream — reads as unreachable.
 */
function asExhausted(last: unknown, attempts: number): McpError {
  const lastError =
    last instanceof McpError
      ? last
      : serviceUnavailable(
          `NIH iCite request failed: ${last instanceof Error ? last.message : String(last)}`,
          undefined,
          { cause: last },
        );
  return new McpError(
    lastError.code,
    `${lastError.message} (failed after ${attempts} attempt${attempts === 1 ? '' : 's'})`,
    { ...lastError.data, retryAttempts: attempts, operation: OPERATION },
    { cause: lastError },
  );
}

/** Service facade over the iCite `/pubs` endpoint. */
export class IciteService {
  constructor(
    private readonly client: IciteApiClient,
    private readonly timeoutMs: number,
    private readonly maxRetries: number,
  ) {}

  /**
   * Fetch the iCite metrics records for `pmids` in one request. `pmids` must be
   * distinct canonical PMIDs no larger than `ICITE_MAX_PMID` — iCite answers a
   * list with no PMID it accepts with its first 1,000 records instead.
   *
   * Records come back in iCite's order, one per PMID it knows; a PMID it does
   * not know is absent, with no error. A record for a PMID the call did not
   * send fails the call as `icite_unrequested_record`, unretried and marked
   * `retryable: false` — repeating the request repeats the answer.
   *
   * The call runs under {@link ICITE_DEADLINE_MS}, or under the time `deadline` has
   * left when that is less; a `deadline` already spent sends nothing and fails as
   * `icite_deadline_exceeded`. A caller's abort passes through unchanged.
   */
  async fetchRecords(
    pmids: readonly string[],
    ctx: Context,
    deadline?: CallDeadline,
  ): Promise<IciteRecord[]> {
    const raw: IciteRawRecord[] = await this.requestPubs(
      pmids,
      ICITE_FIELDS,
      this.maxRetries,
      ctx,
      ctx.signal,
      deadline,
    );
    const requested = new Set(pmids);
    return raw.map((entry) => {
      const record = normalizeRecord(entry);
      if (!record || !requested.has(record.pmid)) throw unrequestedRecord(entry.pmid);
      return record;
    });
  }

  /**
   * Fetch the PMIDs of the articles iCite lists as citing `pmid`, a canonical PMID,
   * in one request with its own `fl` list ({@link ICITE_CITED_BY_FIELDS}). A PMID
   * iCite cannot be sent — `0`, or past `ICITE_MAX_PMID` — is answered `no_record`
   * without a request; so is one iCite has no record for. The list keeps iCite's
   * order, which is no PMID order.
   *
   * Runs under the same deadline and failure reasons as {@link fetchRecords}, a
   * record for another PMID failing as `icite_unrequested_record`, but makes at
   * most {@link ICITE_CITED_BY_MAX_RETRIES} retry. `signal` stands in for
   * `ctx.signal`, which supplies only the log context: an abort of `signal` passes
   * through unchanged, so a load shared by several tool calls can run under an
   * abort of its own.
   */
  async fetchCitedBy(
    pmid: string,
    ctx: Context,
    signal: AbortSignal,
    deadline?: CallDeadline,
  ): Promise<IciteCitedBy> {
    if (!CANONICAL_PMID_RE.test(pmid) || Number(pmid) > ICITE_MAX_PMID)
      return { kind: 'no_record' };
    const raw: IciteCitedByRawRecord[] = await this.requestPubs(
      [pmid],
      ICITE_CITED_BY_FIELDS,
      Math.min(this.maxRetries, ICITE_CITED_BY_MAX_RETRIES),
      ctx,
      signal,
      deadline,
    );
    let record: IciteCitedByRawRecord | undefined;
    for (const entry of raw) {
      if (String(entry.pmid) !== pmid) throw unrequestedRecord(entry.pmid);
      record = entry;
    }
    return record ? citedByOf(record) : { kind: 'no_record' };
  }

  /**
   * One `/pubs` request for `pmids` and `fields`, retried up to `maxRetries` times on
   * transient failures under {@link ICITE_DEADLINE_MS} or the time `deadline` has
   * left, whichever is less. A spent `deadline` sends nothing and fails as
   * `icite_deadline_exceeded`; an abort of `signal` passes through unchanged; every
   * other failure is mapped by {@link toServiceError}.
   */
  private async requestPubs(
    pmids: readonly string[],
    fields: readonly string[],
    maxRetries: number,
    ctx: Context,
    signal: AbortSignal,
    deadline: CallDeadline | undefined,
  ): Promise<PubsRecord[]> {
    const bound = upstreamBound(ICITE_DEADLINE_MS, deadline);
    if (bound.spent && !signal.aborted) throw deadlineExceeded(bound.deadlineMs);

    let loopSignal: AbortSignal | undefined;
    try {
      return await withRetry(
        ({ signal: attemptSignal }) => {
          loopSignal = attemptSignal;
          /**
           * The deadline's expiry reaches the request through `attemptSignal`. The
           * per-request timeout stays uncapped: a timer shortened to the time left would
           * fire at the deadline's own instant and could be read as an ordinary timeout.
           */
          return this.client.fetchPubs(pmids, fields, this.timeoutMs, ctx, attemptSignal);
        },
        {
          maxRetries,
          deadlineMs: bound.remainingMs,
          operation: OPERATION,
          context: ctx,
          signal,
        },
      );
    } catch (error: unknown) {
      if (signal.aborted) throw error;
      // The caller is ruled out, so the loop's signal has aborted only if the deadline fired.
      throw toServiceError(error, loopSignal?.aborted === true, bound.deadlineMs);
    }
  }
}

// ─── Init / Accessor ────────────────────────────────────────────────────────

let _service: IciteService | undefined;

/** Initialize the iCite service. Call from `setup()` in createApp. */
export function initIciteService(): void {
  const config = getServerConfig();
  _service = new IciteService(
    new IciteApiClient(),
    config.europepmcTimeoutMs,
    config.europepmcMaxRetries,
  );
  logger.info(
    'NIH iCite service initialized.',
    requestContextService.createRequestContext({
      operation: 'IciteInit',
      additionalContext: {
        maxRetries: config.europepmcMaxRetries,
        timeoutMs: config.europepmcTimeoutMs,
        deadlineMs: ICITE_DEADLINE_MS,
      },
    }),
  );
}

/** Get the initialized iCite service. Throws if not initialized. */
export function getIciteService(): IciteService {
  if (!_service) throw new Error('iCite service not initialized. Call initIciteService() first.');
  return _service;
}
