/**
 * @fileoverview Canonical error contracts: the failure modes the NCBI, Europe
 * PMC, OpenAlex, NIH iCite, and PMC open-data services throw and tools declare in
 * `errors[]`, plus the input rejections some tools raise before any upstream call. Unpaywall
 * has no array here: its one caller, `pubmed_fetch_fulltext`, catches every
 * Unpaywall failure and reports it as a tier outcome, so no Unpaywall reason
 * reaches a caller as an error.
 *
 * Service-layer code stamps `data: { reason }` on its throws, adding its own
 * `data.recovery` only where the hint depends on runtime detail. When a failure
 * with no hint of its own reaches a tool or resource that declares the reason,
 * the framework fills that entry's `recovery` in as `data.recovery.hint` — the
 * same hint a handler-level `ctx.fail` gets. A tool's error also renders the
 * hint as a `Recovery:` line in its `content[]` text (dropped when the message
 * already contains it); a resource's carries it only in the JSON-RPC error's
 * `data`.
 *
 * Definitions import the contract arrays directly and spread them into their
 * `errors: [...]` declarations to surface the failure modes to the LLM.
 * Every service-array entry carries `thrownBy: 'service'` so the linter's
 * `error-contract-unthrown` check skips it while still checking the handler's
 * own reasons. Spread a service array only into a tool whose handler lets that
 * service's errors propagate — a tool that catches them all never produces
 * those reasons. A definition may replace one entry's `recovery` by mapping the
 * array it spreads (`NCBI_SERVICE_ERRORS.map(...)`), where its own hint names a
 * route that fits only that tool; a second entry with the same reason fails the
 * linter's `error-contract-reason-unique` check.
 *
 * @module src/services/error-contracts
 */

import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';

/**
 * Failure modes the NCBI service layer can surface. Tools whose handler lets
 * `getNcbiService()` failures propagate spread these into their own `errors[]`
 * so the declared contract matches what actually reaches the wire.
 */
export const NCBI_SERVICE_ERRORS = [
  {
    reason: 'queue_full',
    code: JsonRpcErrorCode.RateLimited,
    when: 'The local NCBI request queue shed the call — the queue is full, or the call cannot start before its total deadline (for example behind the cooldown that follows an NCBI 429).',
    recovery:
      'Wait the number of seconds in `retryAfter`, then retry; the NCBI request queue is saturated or cooling down after a rate limit.',
    retryable: true,
    thrownBy: 'service',
  },
  {
    reason: 'ncbi_unreachable',
    code: JsonRpcErrorCode.ServiceUnavailable,
    when: 'NCBI E-utilities failed on every attempt the retry budget allowed — no connection, no answer within the per-request timeout, an HTTP 5xx other than 501 and 504, or a backend failure NCBI reported in its response — and the call stopped there: retries ran out, the next backoff would overrun the total deadline, the Retry-After NCBI named outlasts the time left or the 30-second backoff cap, or the call made one attempt without retrying because the previous call to the same E-utility had failed on every attempt.',
    recovery: 'Retry after a brief delay; NCBI failed on every attempt this call made.',
    retryable: true,
    thrownBy: 'service',
  },
  {
    reason: 'ncbi_rate_limited',
    code: JsonRpcErrorCode.RateLimited,
    when: 'NCBI answered HTTP 429 (too many requests) and the call stopped on it — retries ran out, the next backoff would overrun the total deadline, or the Retry-After NCBI named outlasts the time left or the 30-second backoff cap.',
    recovery:
      "Wait the number of seconds in `retryAfter` when present, otherwise a few seconds, then retry; NCBI is throttling this server's requests. If the server runs without NCBI_API_KEY, setting it raises the E-utilities ceiling from about 3 to about 10 requests per second and shortens the default gap between requests — an operator setting in the server's environment, not a tool input.",
    retryable: true,
    thrownBy: 'service',
  },
  {
    reason: 'ncbi_deadline_exceeded',
    code: JsonRpcErrorCode.Timeout,
    when: 'The deadline for the NCBI call expired before NCBI answered successfully — mid-request, while queued, during a retry backoff, or before the next request could be sent. That deadline is the total NCBI request deadline, or the time the tool call had left when that was shorter; `deadlineMs` names its length.',
    recovery:
      'Retry after a brief delay; NCBI may be under temporary load. For a large batch, split it into smaller calls.',
    retryable: true,
    thrownBy: 'service',
  },
  {
    reason: 'ncbi_timed_out',
    code: JsonRpcErrorCode.Timeout,
    when: 'NCBI answered HTTP 504 (gateway timeout), 408 (request timeout), or 425 (too early) and the call stopped on it — retries ran out, the next backoff would overrun the total deadline, or the Retry-After NCBI named outlasts the time left or the 30-second backoff cap.',
    recovery:
      'Retry after a brief delay; NCBI did not answer in time on the attempts this call made and may be under temporary load. For a large batch, split it into smaller calls.',
    retryable: true,
    thrownBy: 'service',
  },
  {
    reason: 'ncbi_invalid_response',
    code: JsonRpcErrorCode.SerializationError,
    when: 'NCBI returned a body that could not be parsed (invalid XML/JSON), or a well-formed document that is not the answer the request asked for (no result element, an ESearch result with no numeric count, one that lists fewer PMIDs than it counted or a PMID outside the list it was asked to filter, or a PMC ID Converter answer with no records list or a record without its `requested-id`).',
    recovery:
      'Retry the request; NCBI returned a malformed response that could not be read as an answer.',
    retryable: true,
    thrownBy: 'service',
  },
  {
    reason: 'ncbi_resource_not_found',
    code: JsonRpcErrorCode.NotFound,
    when: 'NCBI returned a structured "not found" error for the requested ID(s).',
    recovery:
      'Verify the ID exists in PubMed; the resource was not found in NCBI and retrying will not help.',
    retryable: false,
    thrownBy: 'service',
  },
] as const;

/**
 * Input failure the NCBI service throws when ESearch refuses to run a term. Separate from
 * {@link NCBI_SERVICE_ERRORS} because only a tool that sends a caller's own text to
 * ESearch, and lets its failures propagate, can produce it: `pubmed_search_articles`,
 * `pubmed_find_related`, and `pubmed_lookup_mesh`.
 * The service's own `data.recovery` names the fix for whichever refusal it was.
 */
export const NCBI_QUERY_ERRORS = [
  {
    reason: 'ncbi_query_refused',
    code: JsonRpcErrorCode.ValidationError,
    when: 'NCBI refused to run the query, so nothing was searched: it holds `#` and a number standing as a word, such as `#1` or `"patient #1"`, which NCBI reads as a reference to an earlier search, or the term sent to PubMed is over a limit: 200,000 characters or 204,800 UTF-8 bytes, 2,048 Boolean operators, 256 `*` wildcards, or the number of search terms PubMed takes.',
    recovery:
      'Rewrite the query: write a number without its `#`, or shorten a query past a limit; NCBI will refuse the same query again.',
    retryable: false,
    thrownBy: 'service',
  },
] as const;

/**
 * Input failure the free-text query tools reject before any call is made —
 * the NCBI query tools and `pubmed_europepmc_search` alike. Declared here
 * rather than inside a service array so only the tools that actually throw it
 * advertise it — a tool that takes no free-text query can never produce it,
 * and declaring it there would advertise a failure mode that cannot happen.
 *
 * Unlike the service arrays in this module, this one is thrown from a tool
 * handler via `ctx.fail('blank_query', …)`, so its entry carries no `thrownBy`.
 */
export const QUERY_INPUT_ERRORS = [
  {
    reason: 'blank_query',
    code: JsonRpcErrorCode.ValidationError,
    when: 'The query contains no search term: nothing is left once whitespace and invisible characters such as a zero-width space are disregarded. pubmed_search_articles, pubmed_find_related, and pubmed_europepmc_search first decode HTML entities and also disregard markup and parentheses, so `()`, `<b></b>`, and `&nbsp;` hold no term there; pubmed_search_articles and pubmed_find_related also disregard bracketed field tags such as `[pdat]`. On pubmed_search_articles and pubmed_find_related an exactly-empty `query` is not blank: it means no query, so the search runs on its filters and the related list comes back unfiltered.',
    recovery: 'Supply a nonblank search term; retrying the same blank input will not help.',
    retryable: false,
  },
] as const;

/**
 * Input failure the identifier-conversion path rejects before any call is made.
 * Separate from {@link QUERY_INPUT_ERRORS} for the same reason that array
 * is separate from the service contracts: only a tool that takes caller-supplied
 * identifiers can produce it.
 *
 * Thrown from a tool handler via `ctx.fail('malformed_id', …)`, so its entry
 * carries no `thrownBy`.
 */
export const NCBI_ID_INPUT_ERRORS = [
  {
    reason: 'malformed_id',
    code: JsonRpcErrorCode.ValidationError,
    when: 'An `ids` element does not match the declared `idType` — most often several identifiers packed into one element, which the comma-delimited upstream batch would split into extra records.',
    recovery:
      'Submit one identifier per `ids` element, in the declared idType format; the same packed value will be rejected again.',
    retryable: false,
  },
] as const;

/**
 * Failure modes the OpenAlex service layer can surface. Tools whose handler
 * lets `getOpenAlexService()` / `getOpenAlexServiceOptional()` failures
 * propagate spread these into their `errors[]`.
 */
export const OPENALEX_SERVICE_ERRORS = [
  {
    reason: 'openalex_unreachable',
    code: JsonRpcErrorCode.ServiceUnavailable,
    when: 'OpenAlex was unreachable on every attempt the retry budget allowed, and the call stopped there: retries ran out, the next backoff would overrun the deadline, or a Retry-After OpenAlex named outlasts the time left or the 30-second backoff cap.',
    recovery:
      'Retry after a brief delay; OpenAlex was unreachable. NCBI and Europe PMC remain available.',
    retryable: true,
    thrownBy: 'service',
  },
  {
    reason: 'openalex_deadline_exceeded',
    code: JsonRpcErrorCode.Timeout,
    when: "The deadline for the OpenAlex call expired before OpenAlex answered successfully — mid-request, during a retry backoff, or before a request was sent when no time was left. One deadline covers every request the call makes. `deadlineMs` is the length of the deadline that expired: the tool call's own, or OpenAlex's total deadline when that left less time.",
    recovery:
      'Retry after a brief delay; OpenAlex did not answer within the deadline and may be under temporary load. NCBI and Europe PMC remain available.',
    retryable: true,
    thrownBy: 'service',
  },
  {
    reason: 'openalex_invalid_response',
    code: JsonRpcErrorCode.ServiceUnavailable,
    when: 'The last of the retry attempts against OpenAlex returned a body that could not be parsed as JSON, or OpenAlex returned JSON without the fields the call reads (a work with no `id`), which is not retried.',
    recovery: 'Retry the request; OpenAlex returned a malformed response that could not be parsed.',
    retryable: true,
    thrownBy: 'service',
  },
  {
    reason: 'openalex_budget_exceeded',
    code: JsonRpcErrorCode.RateLimited,
    when: 'OpenAlex answered HTTP 429 with `reason: "daily_budget"` — today\'s daily API budget is exhausted (shared per IP without a key, or on the configured key) — and the call stopped without retrying.',
    recovery:
      "Wait until midnight UTC for the OpenAlex daily budget to reset, or set OPENALEX_API_KEY in the server's environment for a dedicated $1/day budget.",
    retryable: false,
    thrownBy: 'service',
  },
  {
    reason: 'openalex_auth_failed',
    code: JsonRpcErrorCode.Unauthorized,
    when: 'OpenAlex rejected the configured `OPENALEX_API_KEY` — HTTP 401 (invalid key) or HTTP 403 with `key_not_activated` — and the call stopped without retrying.',
    recovery:
      "Verify or activate the key at openalex.org/settings/api-key, or unset OPENALEX_API_KEY in the server's environment to use keyless access.",
    retryable: false,
    thrownBy: 'service',
  },
] as const;

/**
 * Failure modes the NIH iCite service layer can surface. Tools whose handler
 * lets `getIciteService()` failures propagate spread these into their
 * `errors[]`.
 */
export const ICITE_SERVICE_ERRORS = [
  {
    reason: 'icite_unreachable',
    code: JsonRpcErrorCode.ServiceUnavailable,
    when: 'NIH iCite failed on every attempt the retry budget allowed — a network failure or an HTTP 5xx other than 501 and 504 — and the call stopped there: retries ran out, or the next backoff would overrun the deadline.',
    recovery:
      'Retry after a brief delay; NIH iCite was unreachable. The other pubmed_* tools do not depend on it.',
    retryable: true,
    thrownBy: 'service',
  },
  {
    reason: 'icite_deadline_exceeded',
    code: JsonRpcErrorCode.Timeout,
    when: "The deadline for the NIH iCite call expired before iCite answered successfully — mid-request, during a retry backoff, or before the request was sent when the tool call had no time left. `deadlineMs` is the length of the deadline that expired: the tool call's own, or iCite's total deadline when that left less time.",
    recovery:
      'Retry after a brief delay; NIH iCite did not answer within the deadline and may be under temporary load. For a large batch, split the PMIDs across smaller calls.',
    retryable: true,
    thrownBy: 'service',
  },
  {
    reason: 'icite_timed_out',
    code: JsonRpcErrorCode.Timeout,
    when: 'NIH iCite failed on every attempt the retry budget allowed, the last one by timing out — no answer within the per-request timeout, or an HTTP 504, 408, or 425 — and the call stopped there: retries ran out, or the next backoff would overrun the deadline.',
    recovery:
      'Retry after a brief delay; NIH iCite did not answer in time on the attempts this call made and may be under temporary load.',
    retryable: true,
    thrownBy: 'service',
  },
  {
    reason: 'icite_invalid_response',
    code: JsonRpcErrorCode.ServiceUnavailable,
    when: 'NIH iCite returned a body that is not its JSON record list on the last attempt the retry budget allowed.',
    recovery: 'Retry the request after a brief delay; NIH iCite returned a malformed response.',
    retryable: true,
    thrownBy: 'service',
  },
  {
    reason: 'icite_unrequested_record',
    code: JsonRpcErrorCode.ServiceUnavailable,
    when: 'NIH iCite answered with a record for a PMID the call did not request, or one whose PMID is not a PMID — the answer it gives this PMID list every time.',
    recovery:
      'Do not resend the same PMIDs; NIH iCite answers this list the same way every time. Request them in smaller batches to isolate the PMID it misreads.',
    retryable: false,
    thrownBy: 'service',
  },
] as const;

/**
 * Failure modes the Europe PMC service layer can surface. Tools whose handler
 * lets `getEuropePmcService()` failures propagate spread these into their
 * `errors[]`.
 */
export const EUROPEPMC_SERVICE_ERRORS = [
  {
    reason: 'europepmc_unreachable',
    code: JsonRpcErrorCode.ServiceUnavailable,
    when: 'Europe PMC failed on every retry attempt — unreachable, an HTTP 404 or 5xx other than a 504 timeout from its search endpoint, or an empty response with no results; or it answered an HTTP 5xx other than a 504 whose Retry-After outlasts the time left or the 30-second backoff cap, and the call stopped on it without retrying.',
    recovery: 'Retry after a brief delay; Europe PMC failed on every attempt this call made.',
    retryable: true,
    thrownBy: 'service',
  },
  {
    reason: 'europepmc_deadline_exceeded',
    code: JsonRpcErrorCode.Timeout,
    when: "The deadline the Europe PMC call ran under expired before Europe PMC answered successfully — mid-request, while queued, or during a retry backoff — or had already run out when the call started, so no request was sent. That deadline is Europe PMC's own total request deadline, or the tool call's deadline when less of it remained; `deadlineMs` is the full length of whichever applied.",
    recovery:
      "Retry after a brief delay; Europe PMC did not answer within the call's deadline and may be under temporary load.",
    retryable: true,
    thrownBy: 'service',
  },
  {
    reason: 'europepmc_timed_out',
    code: JsonRpcErrorCode.Timeout,
    when: 'Europe PMC failed on every attempt the retry budget allowed, the last one by timing out — no answer within the per-request timeout, or an HTTP 504, 408, or 425 — and the call stopped there: retries ran out, or the next backoff would overrun the total deadline; or it answered an HTTP 504 whose Retry-After outlasts the time left or the 30-second backoff cap, and the call stopped on it without retrying.',
    recovery:
      'Retry after a brief delay; Europe PMC did not answer in time on the attempts this call made and may be under temporary load.',
    retryable: true,
    thrownBy: 'service',
  },
  {
    reason: 'europepmc_rate_limited',
    code: JsonRpcErrorCode.RateLimited,
    when: 'Europe PMC answered HTTP 429 (too many requests) and the call stopped on it — retries ran out, the next backoff would overrun the total deadline, or the Retry-After Europe PMC named outlasts the time left or the 30-second backoff cap.',
    recovery:
      "Wait the number of seconds in `retryAfter` when present, otherwise a few seconds, then retry; Europe PMC is throttling this server's requests.",
    retryable: true,
    thrownBy: 'service',
  },
  {
    reason: 'europepmc_invalid_response',
    code: JsonRpcErrorCode.SerializationError,
    when: 'Europe PMC returned a body that could not be parsed (invalid JSON or XML), or JSON without the fields the call reads (a search hit with no `id` or `source`).',
    recovery:
      'Retry the request; Europe PMC returned a malformed response that could not be parsed.',
    retryable: true,
    thrownBy: 'service',
  },
  {
    reason: 'europepmc_invalid_input',
    code: JsonRpcErrorCode.ValidationError,
    when: 'Europe PMC rejected the request input — an error message in place of results; a sort it cannot use (one whose keys are not each a field plus asc/desc, rejected before any request; an empty response to a sort with an undocumented field; or a second HTTP 503 to a search whose sort has an undocumented field when the same query without the sort is served); a pagination cursor it cannot read (an empty response on the last attempt the retry budget allows, or a second HTTP 503 when the first page of the same query is served); or a search too long for it to accept (HTTP 413 or 414).',
    recovery:
      "Fix the rejected input before retrying — the query, the sort, or the cursorMark (pass the previous response's `nextCursorMark` verbatim, or `*` to restart); the same input will most likely be rejected again.",
    retryable: false,
    thrownBy: 'service',
  },
] as const;

/**
 * Failure modes PMC's open-data bucket service can surface. Only
 * `pubmed_save_article` spreads these: `pubmed_fetch_fulltext` reads the bucket
 * beside its main answer and catches them all. A tool that does adds
 * `data.pdfUrl` or `data.pmcUrl` to the failure, which the hints below name.
 */
export const PMC_FILES_SERVICE_ERRORS = [
  {
    reason: 'pmc_files_unreachable',
    code: JsonRpcErrorCode.ServiceUnavailable,
    when: "PMC's open-data bucket did not serve the article's file list or its PDF: no connection, a connection dropped mid-download, no file list within 5 seconds, or an HTTP error. It says nothing about whether the article has a PDF, except that a `pdfUrl` in the error means PMC lists one.",
    recovery:
      'Retry after a brief delay; if it fails again, give the user `error.data.pdfUrl`, a direct download link, or `error.data.pmcUrl`, the article page, when there is no `pdfUrl`.',
    retryable: true,
    thrownBy: 'service',
  },
  {
    reason: 'pmc_files_deadline_exceeded',
    code: JsonRpcErrorCode.Timeout,
    when: "The tool call's deadline ran out before PMC's open-data bucket had sent the article's file list or the whole PDF. `deadlineMs` is the deadline's length; for a PDF that exists but was still downloading, `receivedBytes` and `totalBytes` say how far it got.",
    recovery:
      'Retry once, which starts over; if time runs out again, give the user `error.data.pdfUrl`, a direct download link, or `error.data.pmcUrl`, the article page, when there is no `pdfUrl`.',
    retryable: true,
    thrownBy: 'service',
  },
  {
    reason: 'pmc_files_invalid_response',
    code: JsonRpcErrorCode.SerializationError,
    when: "PMC's open-data bucket answered with something other than a readable file list of the article: not JSON, JSON of another shape, another article version's list, or a file address in an unknown form. It says nothing about whether the article has a PDF.",
    recovery:
      'Retry after a brief delay; if it fails again, give the user `error.data.pmcUrl`, the article page.',
    retryable: true,
    thrownBy: 'service',
  },
] as const;
