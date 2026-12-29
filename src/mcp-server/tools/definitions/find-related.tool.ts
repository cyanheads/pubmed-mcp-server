/**
 * @fileoverview PubMed related articles tool — finds articles related to a
 * source article via a provider chain: the primary step → Europe PMC →
 * OpenAlex. The primary step is NCBI ELink for `similar` and `references`; for
 * `cited_by` it is NCBI ELink and NIH iCite asked at once, their citing lists
 * merged into one, each PMID once and newest (largest PMID) first, and kept in
 * a cache bounded by the bytes its lists hold so later pages of the same PMID
 * send neither request (`_cited-by.ts`). Once ELink has answered, iCite gets a
 * short grace more. When one of the two does not answer, the other serves with a
 * notice naming it; the chain falls back only when neither has a list, or when
 * ELink fails beside an iCite record of no citers, which cannot stand in for the
 * citers only ELink lists. Past the primary step, first success wins and results
 * are never merged across sources (#339).
 * Supports offset pagination on the returned window, sized by `maxResults`
 * (`limit` and `pageSize` accepted as aliases, and `relation` for
 * `relationship`). Whichever provider answered, the window's rows come from one
 * ESummary call, built as `pubmed_search_articles` builds its summaries
 * (`_summary-row.ts`); when that call fails, each row is its PMID and PubMed
 * link. A served empty answer is a success; only a chain where every eligible
 * provider failed is an error. Every return path carries the total match count
 * in `output`, which `format()` states in the header. A zero-padded source PMID
 * runs as the PMID it spells, so the source never appears among its own related
 * articles.
 *
 * An optional `query` keeps the related articles a PubMed query also matches
 * (`_related-filter.ts`), whichever provider listed them and in that list's order,
 * before the page is cut. A complete NCBI or merged list is cached once filtered, so
 * its later pages send only the rows' ESummary; a partial `cited_by` list or a
 * fallback's is filtered on every call, a fallback read as far as its request cap
 * allows. A filter that fails fails the call with NCBI's own reason, outside the
 * provider chain: no fallback can run a PubMed query. (#370)
 *
 * The whole chain runs under one deadline, started as the handler starts (#310). A
 * step that another step can still follow — a fallback provider, a reference-coverage
 * check, the filter, the rows' ESummary — takes half the time left as it starts; the last step
 * takes what remains. A provider whose step has no time left is never asked and is
 * reported `not_reached`, apart from every failure label; the rows' ESummary in that
 * case is skipped like a failed one, with a notice of its own.
 * @module src/mcp-server/tools/definitions/find-related.tool
 */

import { type Context, tool, z } from '@cyanheads/mcp-ts-core';
import {
  configurationError,
  JsonRpcErrorCode,
  McpError,
  timeout,
} from '@cyanheads/mcp-ts-core/errors';
import { markdownLink } from '@cyanheads/mcp-ts-core/utils';
import {
  type CallDeadline,
  isSpent,
  shareDeadline,
  startCallDeadline,
} from '@/services/call-deadline.js';
import {
  NCBI_QUERY_ERRORS,
  NCBI_SERVICE_ERRORS,
  QUERY_INPUT_ERRORS,
} from '@/services/error-contracts.js';
import { getEuropePmcService } from '@/services/europe-pmc/europe-pmc-service.js';
import { getIciteService } from '@/services/icite/icite-service.js';
import type { IciteCitedBy } from '@/services/icite/types.js';
import { getNcbiService } from '@/services/ncbi/ncbi-service.js';
import { extractBriefSummaries } from '@/services/ncbi/parsing/esummary-parser.js';
import { ensureArray } from '@/services/ncbi/parsing/xml-helpers.js';
import type { ParsedBriefSummary } from '@/services/ncbi/types.js';
import { getOpenAlexServiceOptional } from '@/services/openalex/openalex-service.js';
import {
  OPENALEX_MAX_UPSTREAM_REQUESTS,
  type OpenAlexRelatedResult,
} from '@/services/openalex/types.js';
import {
  type CitedByLoad,
  type CitingList,
  citedByCache,
  citedByFlights,
  type ListFilter,
  mergeCitingLists,
  pmidWindow,
} from './_cited-by.js';
import { conceptMeta, EDAM_DATA_RETRIEVAL, SCHEMA_SCHOLARLY_ARTICLE } from './_concepts.js';
import { ordinaryLetters } from './_letters.js';
import { runSpelled, spellQuery } from './_micro-sign.js';
import { noticeLines } from './_notices.js';
import { BLANK_QUERY_MESSAGE, carriesSearchTerm, withoutFormattingTags } from './_pubmed-query.js';
import { filterByQuery, filteredListKey } from './_related-filter.js';
import { retryableFailure } from './_retryable-failure.js';
import { CONVERT_TO_PMID_ROUTE, normalizePmid, pmidInputSchema } from './_schemas.js';
import { joinLoad } from './_shared-load.js';
import { type SummaryRow, summaryRow, summaryRowSchema } from './_summary-row.js';
import { escapeMarkdownInParagraph, escapeMarkdownLineStart } from './_text.js';

// ─── ELink XML types ─────────────────────────────────────────────────────────

interface XmlELinkItem {
  Id: string | number | { '#text'?: string | number };
}

interface ELinkLinkSetDb {
  Link?: XmlELinkItem | XmlELinkItem[];
  LinkName?: string;
}

interface ELinkResultItem {
  LinkSet?: { LinkSetDb?: ELinkLinkSetDb | ELinkLinkSetDb[] };
}

interface ELinkResponse {
  eLinkResult?: ELinkResultItem | ELinkResultItem[];
}

function extractValue(field: string | number | { '#text'?: string | number } | undefined): string {
  if (field === undefined || field === null) return '';
  if (typeof field === 'object') return field['#text'] !== undefined ? String(field['#text']) : '';
  return String(field);
}

// ─── Provider result type ─────────────────────────────────────────────────────

type ProviderName = 'ncbi' | 'icite' | 'europepmc' | 'openalex';

/** Human-facing provider names for notices and recovery hints. */
const PROVIDER_LABELS: Record<ProviderName, string> = {
  ncbi: 'NCBI',
  icite: 'NIH iCite',
  europepmc: 'Europe PMC',
  openalex: 'OpenAlex',
};

/** A provider the server never reached because configuration turned it off. */
const PROVIDER_DISABLED = 'provider_disabled';
/** A provider the chain never asked because its step had no time left on the call's deadline. */
const NOT_REACHED = 'not_reached';
/** A provider failure that carried no declared reason and whose code names none below. */
const UNCLASSIFIED_ERROR = 'unclassified_error';

/**
 * Label for a provider failure that carries no declared reason, named by its code.
 * A declared reason wins: NCBI stamps `ncbi_unreachable`, `ncbi_timed_out`, and
 * `ncbi_rate_limited` on a `ServiceUnavailable`, `Timeout`, and `RateLimited`; Europe
 * PMC stamps `europepmc_unreachable`, `europepmc_timed_out`, and
 * `europepmc_rate_limited` on those three codes; OpenAlex stamps `openalex_unreachable`
 * on a `ServiceUnavailable` and `openalex_invalid_response` on a body it cannot parse.
 * Each stamps its `*_deadline_exceeded` on a call its deadline cut: the provider's own
 * total deadline, or the share of this call's deadline its step ran under. So an
 * exhausted OpenAlex timeout or rate limit reaches the chain with its code and no
 * reason.
 */
const REASON_BY_CODE = new Map<JsonRpcErrorCode, string>([
  [JsonRpcErrorCode.RateLimited, 'rate_limited'],
  [JsonRpcErrorCode.Timeout, 'timed_out'],
]);

/**
 * Common result shape returned by each provider.
 * `allPmids` is indexed from 0 in PMID-addressable rows, so `offset` slices it
 * directly whichever provider served it. A merged `cited_by` list stays numeric
 * until `pmidWindow` turns the returned page into strings.
 */
interface ProviderResult {
  allPmids: readonly string[] | Uint32Array;
  /** Rows fetched for this request that carry no PubMed PMID (Europe PMC, OpenAlex). */
  droppedNoPmid?: number;
  /** What the caller's `query` did, once `allPmids` and `totalCount` hold its matches alone. */
  filter?: ListFilter;
  /** The provider's paging stopped at its cap before the window was covered. */
  reachCapped?: boolean;
  source: ProviderName;
  totalCount: number;
}

/** One provider's outcome in the chain, reported when no provider answered. */
interface ProviderAttempt {
  message: string;
  provider: ProviderName;
  reason: string;
  /** Whether a later call can clear the failure, or reach a provider the deadline never did. */
  retryable: boolean;
}

/**
 * A reference-coverage fallback that failed or was not reached instead of
 * answering. Carries the declared reason and whether a retry can reach it —
 * never the upstream message, which can hold URLs and request detail this
 * success payload has no business publishing.
 */
interface CoverageFailure {
  provider: 'europepmc' | 'openalex';
  reason: string;
  retryable: boolean;
}

/**
 * Throws when a fallback's step has no time left on the call's deadline, before its
 * service is asked: the caller's own reason when the caller has cancelled, otherwise
 * a `not_reached` outcome, which the chain records beside the failures but never
 * words as one.
 */
function ensureTimeLeft(
  provider: 'europepmc' | 'openalex',
  deadline: CallDeadline,
  signal: AbortSignal,
): void {
  if (!isSpent(deadline)) return;
  signal.throwIfAborted();
  throw timeout(`${PROVIDER_LABELS[provider]} was not reached: ${notReachedReason(1)}`, {
    reason: NOT_REACHED,
    provider,
  });
}

/** Why a provider was not reached, for `count` of them. */
function notReachedReason(count: number): string {
  return `this call's deadline ran out before ${count === 1 ? 'it was' : 'they were'} asked.`;
}

// ─── NCBI provider ────────────────────────────────────────────────────────────

/** An NCBI ELink answer: its neighbors as PMID strings, the source left out. */
interface NcbiResult extends ProviderResult {
  allPmids: string[];
}

async function ncbiProvider(
  pmid: string,
  relationship: 'similar' | 'cited_by' | 'references',
  signal: AbortSignal,
  deadline: CallDeadline,
): Promise<NcbiResult> {
  const ncbi = getNcbiService();
  const linkName =
    relationship === 'cited_by'
      ? 'pubmed_pubmed_citedin'
      : relationship === 'references'
        ? 'pubmed_pubmed_refs'
        : 'pubmed_pubmed';

  const eLinkResult = (await ncbi.eLink(
    {
      dbfrom: 'pubmed',
      db: 'pubmed',
      id: pmid,
      cmd: 'neighbor',
      linkname: linkName,
      retmode: 'xml',
    },
    { signal, deadline },
  )) as ELinkResponse;

  const eLinkResultsArray = ensureArray(eLinkResult?.eLinkResult);
  const firstResult = eLinkResultsArray[0] as ELinkResultItem | undefined;
  const linkSet = firstResult?.LinkSet;
  let foundPmids: string[] = [];

  if (linkSet?.LinkSetDb) {
    const linkSetDbArray = ensureArray(linkSet.LinkSetDb);
    const targetDb = linkSetDbArray.find((db) => db.LinkName === linkName) ?? linkSetDbArray[0];

    if (targetDb?.Link) {
      foundPmids = ensureArray(targetDb.Link)
        .map((link: XmlELinkItem) => extractValue(link.Id))
        .filter((p) => p && p !== pmid && p !== '0');
    }
  }

  return { allPmids: foundPmids, totalCount: foundPmids.length, source: 'ncbi' };
}

// ─── cited_by: NCBI ELink merged with NIH iCite ───────────────────────────────

/**
 * NIH iCite's citing list for `pmid`. Asked inside this call, so a service that
 * was never initialized fails like any other iCite failure.
 */
async function iciteCitedBy(
  pmid: string,
  ctx: Context,
  signal: AbortSignal,
  deadline: CallDeadline,
): Promise<IciteCitedBy> {
  return await getIciteService().fetchCitedBy(pmid, ctx, signal, deadline);
}

/**
 * The notice sentence for a citing list one of its two sources did not complete:
 * the source that did not answer, its reason, what the list may miss, and a retry
 * offer when a later call can reach it.
 */
function partialListNote(failed: ProviderName, served: ProviderName, err: unknown): string {
  const { reason, retryable } = attemptFrom(failed, err);
  const label = (provider: ProviderName) =>
    provider === 'ncbi' ? 'NCBI ELink' : PROVIDER_LABELS[provider];
  const retry = retryable ? ' Retry after a brief delay for the merged list.' : '';
  return `${label(failed)} did not answer (${reason}); these citing articles are ${label(served)}'s alone and can miss ones ${label(failed)} lists.${retry}`;
}

/** The notice sentence for an iCite record whose citing list cannot be read. */
const UNLISTED_NOTE =
  "NIH iCite holds a record for this article but no citing list this server can read; these citing articles are NCBI ELink's alone.";

/**
 * How long a `cited_by` load waits for NIH iCite once NCBI ELink has answered,
 * before serving ELink's list alone with the partial-answer notice. Measured live
 * in December 2026, a healthy iCite answered the largest citing list found
 * (14907713: 289,509 citers, 2.3 MB) in 0.9–1.0 s from the request's start and a
 * typical record's in 0.2–0.4 s, while ELink took 1.3–1.6 s and 0.4 s for the same
 * records, so iCite has usually answered by the time ELink does. Five seconds is
 * over four times the slowest healthy answer measured even if ELink answered at
 * once, and leaves room for the request's one retry to land the largest list (a
 * fast failure, a backoff of at most 1.25 s, then the answer). A degraded iCite
 * holds the call at most this long past ELink's answer.
 */
const ICITE_GRACE_MS = 5_000;

/** `promise`'s outcome, as `Promise.allSettled` reports it. */
function settled<T>(promise: Promise<T>): Promise<PromiseSettledResult<T>> {
  return promise.then(
    (value) => ({ status: 'fulfilled', value }),
    (reason: unknown) => ({ status: 'rejected', reason }),
  );
}

/**
 * NIH iCite's outcome for a load whose ELink list has arrived: what `icite` settles to
 * within {@link ICITE_GRACE_MS}. Once the grace runs out, `cut` aborts the request and,
 * after the request has ended, it is recorded as `icite_deadline_exceeded` — unless it
 * delivered its list in that same instant, which is then served.
 */
async function iciteWithinGrace(
  icite: Promise<PromiseSettledResult<IciteCitedBy>>,
  cut: AbortController,
): Promise<PromiseSettledResult<IciteCitedBy>> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const graceOver = new Promise<'grace_over'>((resolve) => {
    timer = setTimeout(() => resolve('grace_over'), ICITE_GRACE_MS);
  });
  const first = await Promise.race([icite, graceOver]);
  clearTimeout(timer);
  if (first !== 'grace_over') return first;
  cut.abort();
  const late = await icite;
  if (late.status === 'fulfilled') return late;
  return {
    status: 'rejected',
    reason: timeout(`NIH iCite did not answer within ${ICITE_GRACE_MS}ms of NCBI ELink.`, {
      reason: 'icite_deadline_exceeded',
      deadlineMs: ICITE_GRACE_MS,
    }),
  };
}

/**
 * Asks NCBI ELink and NIH iCite for `pmid`'s citing articles at once, under one
 * `deadline` and `signal`, and merges what they answer (`mergeCitingLists`). Once
 * ELink's list has arrived, iCite gets {@link ICITE_GRACE_MS} more to answer, then is
 * cut — its request aborted — and counted as not answering. When ELink fails,
 * iCite's list is all that is left before the fallbacks, so it gets the step's
 * whole `deadline`.
 *
 * - Both answer → the merged list, `source` `icite` when iCite holds a record and
 *   `ncbi` when it holds none; cached for later pages.
 * - One fails → the other's list alone, with a notice naming the one that did not
 *   answer; not cached. So is ELink's list beside an iCite record whose list
 *   cannot be read.
 * - ELink fails and iCite has no list, or lists no citers → no list: the chain falls
 *   back, recording iCite beside ELink when it failed too.
 *
 * An abort of `signal` is never served as a partial answer.
 */
async function loadCitedBy(
  pmid: string,
  ctx: Context,
  signal: AbortSignal,
  deadline: CallDeadline,
): Promise<CitedByLoad> {
  // iCite runs under an abort of its own beside the load's, so the grace can end its
  // request without ending the load.
  const cut = new AbortController();
  const elinkPending = settled(ncbiProvider(pmid, 'cited_by', signal, deadline));
  const icitePending = settled(
    iciteCitedBy(pmid, ctx, AbortSignal.any([signal, cut.signal]), deadline),
  );
  const elink = await elinkPending;
  const icite =
    elink.status === 'fulfilled' ? await iciteWithinGrace(icitePending, cut) : await icitePending;
  signal.throwIfAborted();
  const sourcePmid = Number(pmid);
  const iciteList =
    icite.status === 'fulfilled' && icite.value.kind === 'listed' ? icite.value.pmids : undefined;

  if (elink.status === 'fulfilled') {
    const elinkPmids = elink.value.allPmids.map(Number);
    const list: CitingList = {
      pmids: mergeCitingLists(iciteList ? [iciteList, elinkPmids] : [elinkPmids], sourcePmid),
      source: iciteList ? 'icite' : 'ncbi',
    };
    if (icite.status === 'rejected') {
      ctx.log.warning('NIH iCite did not answer; serving NCBI ELink citing articles alone', {
        pmid,
        err: describeError(icite.reason),
      });
      return { list, attempts: [], notes: [partialListNote('icite', 'ncbi', icite.reason)] };
    }
    if (icite.value.kind === 'unlisted') return { list, attempts: [], notes: [UNLISTED_NOTE] };
    citedByCache.set(pmid, list);
    return { list, attempts: [], notes: [] };
  }

  // An iCite record with no citers says nothing of the ones only ELink lists, so it
  // never stands in for ELink's list: the chain falls back as with no list at all.
  if (iciteList && iciteList.length > 0) {
    ctx.log.warning('NCBI eLink failed; serving NIH iCite citing articles alone', {
      pmid,
      err: describeError(elink.reason),
    });
    return {
      list: { pmids: mergeCitingLists([iciteList], sourcePmid), source: 'icite' },
      attempts: [],
      notes: [partialListNote('ncbi', 'icite', elink.reason)],
    };
  }
  const elinkFailed = attemptFrom('ncbi', elink.reason);
  return {
    list: undefined,
    notes: [],
    attempts:
      icite.status === 'rejected'
        ? [elinkFailed, attemptFrom('icite', icite.reason)]
        : [elinkFailed],
  };
}

/**
 * The `cited_by` primary step: the merged list cached for `pmid` while it is fresh,
 * otherwise one load shared with every concurrent call for the same PMID. This
 * call waits under its own signal and `deadline` ({@link joinLoad}) — its
 * cancellation rejects it alone, never a call still waiting, and never reads as a
 * partial answer. A list one source gave alone is an answer, whatever cut the other.
 */
async function citedByPrimary(
  pmid: string,
  ctx: Context,
  deadline: CallDeadline,
): Promise<CitedByLoad> {
  const cached = citedByCache.get(pmid);
  if (cached) return { list: cached, attempts: [], notes: [] };
  return await joinLoad({
    cutShort: (outcome) =>
      outcome.status === 'fulfilled' &&
      outcome.value.list === undefined &&
      outcome.value.attempts.some(({ reason }) => reason.endsWith('_deadline_exceeded')),
    deadline,
    load: (signal) => loadCitedBy(pmid, ctx, signal, deadline),
    share: (start, signal) => citedByFlights.run(pmid, start, signal),
    signal: ctx.signal,
  });
}

// ─── Europe PMC provider ──────────────────────────────────────────────────────

/**
 * Europe PMC supports citations and references for MED-source records.
 * It has no `similar` equivalent, so we skip it for that relationship.
 */
function epmcSupports(relationship: 'similar' | 'cited_by' | 'references'): boolean {
  return relationship === 'cited_by' || relationship === 'references';
}

/** Europe PMC's per-request row ceiling — 1001 is rejected with an `errMsg`. */
const EPMC_MAX_PAGE_SIZE = 1000;
/** Upper bound on Europe PMC pages pulled for one request. */
const EPMC_MAX_PAGES = 10;

/**
 * Fetch enough Europe PMC pages to hold `needed` PMID-addressable rows, or the whole
 * list when `needed` is `Infinity`. Europe PMC pages count every upstream record, but
 * non-MED rows carry no PubMed PMID and are dropped, so a single page sized on
 * the raw window can under-fill it. Pages share one size (the endpoint pages by
 * number, so the size must stay constant) and are pulled until the filtered
 * array reaches the window, upstream runs out, or `EPMC_MAX_PAGES` is hit. Every
 * page runs under the one `deadline` this step started with.
 */
async function epmcProvider(
  pmid: string,
  relationship: 'cited_by' | 'references',
  needed: number,
  signal: AbortSignal,
  deadline: CallDeadline,
): Promise<ProviderResult> {
  const epmc = getEuropePmcService();
  if (!epmc) {
    throw configurationError('Europe PMC is turned off by server configuration.', {
      reason: PROVIDER_DISABLED,
      provider: 'europepmc',
    });
  }
  ensureTimeLeft('europepmc', deadline, signal);

  const pageSize = Math.min(needed, EPMC_MAX_PAGE_SIZE);
  const allPmids: string[] = [];
  let droppedNoPmid = 0;
  let hitCount = 0;
  let exhausted = false;
  for (let page = 1; page <= EPMC_MAX_PAGES && allPmids.length < needed; page++) {
    const result =
      relationship === 'cited_by'
        ? await epmc.citations(pmid, pageSize, page, signal, deadline)
        : await epmc.references(pmid, pageSize, page, signal, deadline);
    allPmids.push(...result.pmids);
    droppedNoPmid += result.droppedNoPmid;
    hitCount = result.hitCount;
    const served = result.pmids.length + result.droppedNoPmid;
    if (served < pageSize || page * pageSize >= hitCount) {
      exhausted = true;
      break;
    }
  }

  return {
    allPmids,
    // Exhausting upstream makes the addressable count exact; otherwise only
    // Europe PMC's own total is known.
    totalCount: exhausted ? allPmids.length : hitCount,
    source: 'europepmc',
    droppedNoPmid,
    reachCapped: !exhausted && allPmids.length < needed,
  };
}

// ─── OpenAlex provider ────────────────────────────────────────────────────────

async function openAlexProvider(
  pmid: string,
  relationship: 'similar' | 'cited_by' | 'references',
  maxNeeded: number,
  signal: AbortSignal,
  deadline: CallDeadline,
): Promise<ProviderResult> {
  const oa = getOpenAlexServiceOptional();
  if (!oa) {
    throw configurationError('OpenAlex is not configured on this server.', {
      reason: PROVIDER_DISABLED,
      provider: 'openalex',
    });
  }
  ensureTimeLeft('openalex', deadline, signal);

  let result: OpenAlexRelatedResult;
  switch (relationship) {
    case 'similar':
      result = await oa.similar(pmid, maxNeeded, signal, deadline);
      break;
    case 'cited_by':
      result = await oa.citedBy(pmid, maxNeeded, signal, deadline);
      break;
    case 'references':
      result = await oa.references(pmid, maxNeeded, signal, deadline);
      break;
  }

  return {
    allPmids: result.pmids,
    totalCount: result.totalCount,
    source: 'openalex',
    droppedNoPmid: result.droppedNoPmid,
    reachCapped: result.reachCapped,
  };
}

// ─── `query` filter ───────────────────────────────────────────────────────────

/** A list held in memory, as the result a page is cut from. */
function resultFrom(list: CitingList): ProviderResult {
  return {
    allPmids: list.pmids,
    totalCount: list.pmids.length,
    source: list.source,
    ...(list.filter && { filter: list.filter }),
  };
}

/** How {@link filterRelated} filters one list. */
interface RelatedFilter {
  /** The key the filtered list is shared and cached under when the list is `complete`. */
  cacheKey: string;
  /** Whether every source of a `cited_by` list answered; one that did not leaves it partial. */
  complete: boolean;
  deadline: CallDeadline;
  query: string;
  signal: AbortSignal;
}

/**
 * `listed` cut to the articles `query` also matches: `allPmids` and `totalCount` hold the
 * matches, and `filter` what `unfilteredCount` and the notices report. An empty list is
 * returned with no request sent.
 *
 * A complete NCBI or merged list is the same for every caller, so concurrent calls share
 * one filter of it, each on its own `deadline` ({@link joinLoad}), and the result is cached
 * for later pages. A partial list or a fallback's is filtered for this call alone, since
 * another call may hold a fuller one.
 */
async function filterRelated(
  listed: ProviderResult,
  { cacheKey, complete, deadline, query, signal }: RelatedFilter,
): Promise<ProviderResult> {
  const { allPmids, source, totalCount: unfilteredCount } = listed;
  if (allPmids.length === 0) {
    return { ...listed, totalCount: 0, filter: { notices: [], unfilteredCount } };
  }
  const run = async (filterSignal: AbortSignal) => {
    const { notices, pmids } = await filterByQuery(allPmids, query, {
      deadline,
      signal: filterSignal,
    });
    return { pmids, filter: { notices, unfilteredCount } };
  };
  if (complete && (source === 'ncbi' || source === 'icite')) {
    const list = await joinLoad<CitingList>({
      cutShort: (outcome) =>
        outcome.status === 'rejected' &&
        outcome.reason instanceof McpError &&
        outcome.reason.data?.reason === 'ncbi_deadline_exceeded',
      deadline,
      load: async (loadSignal) => ({ source, ...(await run(loadSignal)) }),
      share: (start, waitSignal) => citedByCache.getOrLoad(cacheKey, start, { signal: waitSignal }),
      signal,
    });
    return resultFrom(list);
  }
  const { filter, pmids } = await run(signal);
  return { ...listed, allPmids: pmids, totalCount: pmids.length, filter };
}

/** Record a coverage-fallback failure as {@link attemptFrom} finds it, its message left out. */
function coverageFailureFrom(provider: 'europepmc' | 'openalex', err: unknown): CoverageFailure {
  const { reason, retryable } = attemptFrom(provider, err);
  return { provider, reason, retryable };
}

/** "A", "A or B", "A, B, or C", the last two joined by `conjunction`. */
function joinLabels(labels: readonly string[], conjunction: 'and' | 'or'): string {
  if (labels.length <= 1) return labels[0] ?? '';
  if (labels.length === 2) return `${labels[0]} ${conjunction} ${labels[1]}`;
  return `${labels.slice(0, -1).join(', ')}, ${conjunction} ${labels[labels.length - 1]}`;
}

/** The entries' providers as a notice or hint lists them: `NCBI, NIH iCite, and OpenAlex`. */
function listProviders(entries: readonly { provider: ProviderName }[]): string {
  return joinLabels(
    entries.map((e) => PROVIDER_LABELS[e.provider]),
    'and',
  );
}

/** One provider outcome per entry: `Europe PMC (provider_disabled), OpenAlex (openalex_unreachable)`. */
function summarizeOutcomes(entries: readonly { provider: ProviderName; reason: string }[]): string {
  return entries.map((e) => `${PROVIDER_LABELS[e.provider]} (${e.reason})`).join(', ');
}

/**
 * Every coverage failure with its reason and whether a retry can reach it, as the
 * `content[]` trailer prints `coverageFailures`: `Europe PMC (europepmc_unreachable,
 * retryable), OpenAlex (unclassified_error, not retryable)`.
 */
function summarizeCoverageFailures(failures: readonly CoverageFailure[]): string {
  return failures
    .map(
      (f) =>
        `${PROVIDER_LABELS[f.provider]} (${f.reason}, ${f.retryable ? 'retryable' : 'not retryable'})`,
    )
    .join(', ');
}

/**
 * Trailing clause naming the providers configuration turned off, which no retry
 * brings back. Empty when every entry is a transient failure.
 */
function disabledClause(entries: readonly { provider: ProviderName; reason: string }[]): string {
  const disabled = entries.filter((e) => e.reason === PROVIDER_DISABLED);
  if (disabled.length === 0) return '';
  return ` ${listProviders(disabled)} ${disabled.length > 1 ? 'are' : 'is'} turned off by server configuration and will not recover on retry.`;
}

/** Whether an outcome is a provider the deadline never reached, as opposed to one that ran. */
function wasNotReached(entry: { reason: string }): boolean {
  return entry.reason === NOT_REACHED;
}

/**
 * Sentence naming the providers the call's deadline never reached, which were never
 * asked and so never failed. Empty when every entry ran.
 */
function notReachedSentence(
  entries: readonly { provider: ProviderName; reason: string }[],
): string {
  const skipped = entries.filter(wasNotReached);
  if (skipped.length === 0) return '';
  return `${listProviders(skipped)} ${skipped.length > 1 ? 'were' : 'was'} not reached: ${notReachedReason(skipped.length)}`;
}

/**
 * Retry guidance for the coverage providers that failed: a retry completes the
 * check when every one of them is retryable, and reaches only the ones it names
 * when just some are. Empty when none is.
 */
function retryClause(failed: readonly CoverageFailure[]): string {
  const retryable = failed.filter((f) => f.retryable);
  if (retryable.length === 0) return '';
  if (retryable.length === failed.length) {
    return ' Retry after a brief delay to complete the coverage check.';
  }
  return ` Retry after a brief delay to check ${listProviders(retryable)}.`;
}

/**
 * Disclosure for a `references` answer whose coverage check came back short.
 * Names each provider that failed and its reason, offers a retry only for the
 * failures a retry can reach, separates a configuration-disabled provider from
 * the transient failures, names a provider the deadline never reached apart from
 * both, and never describes a failed provider as having answered.
 */
function coverageIncompleteNotice(failures: readonly CoverageFailure[]): string {
  const failed = failures.filter((f) => !wasNotReached(f));
  const answered =
    failed.length > 0
      ? `${summarizeOutcomes(failed)} did not answer.${retryClause(failed)}${disabledClause(failed)}`
      : '';
  const outcomes = [answered, notReachedSentence(failures)].filter(Boolean).join(' ');
  return `Reference coverage could not be fully checked — ${outcomes}`;
}

/** Compact, log-safe description of an unknown thrown value. */
function describeError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Record a provider failure with the declared service-contract reason it
 * carries — or, without one, a label for its code — and whether a later call can
 * clear it, so the aggregate error names each origin's own failure mode instead of
 * collapsing the chain into one opaque message. A provider off by configuration
 * never recovers on retry; one the deadline never reached is reached by a new call,
 * which starts a deadline of its own.
 */
function attemptFrom<P extends ProviderName>(
  provider: P,
  err: unknown,
): ProviderAttempt & { provider: P } {
  const reason =
    err instanceof McpError
      ? ((err.data as { reason?: string } | undefined)?.reason ??
        REASON_BY_CODE.get(err.code) ??
        UNCLASSIFIED_ERROR)
      : UNCLASSIFIED_ERROR;
  return { provider, reason, retryable: retryableFailure(err), message: describeError(err) };
}

/**
 * Recovery hint for a fully failed chain. Names only the providers actually
 * attempted and their observed outcomes — never another origin's health —
 * separates a configuration-disabled provider, which no retry brings back, from
 * the failures {@link retryAdvice} speaks to, and names a provider the deadline
 * never reached in a sentence of its own rather than among the failures. NCBI
 * always runs, so the attempted list is never empty.
 */
function allProvidersFailedHint(attempts: readonly ProviderAttempt[]): string {
  const ran = attempts.filter((a) => !wasNotReached(a));
  const skipped = notReachedSentence(attempts);
  return `Providers attempted: ${summarizeOutcomes(ran)}. ${retryAdvice(attempts)}${disabledClause(ran)}${skipped && ` ${skipped}`}`;
}

/**
 * What calling again can do for a fully failed chain: nothing, reach only the
 * providers it names, or reach every one. A provider turned off by configuration
 * has {@link disabledClause} to itself, so it is never named here. (#351)
 */
function retryAdvice(attempts: readonly ProviderAttempt[]): string {
  const reachable = attempts.filter((a) => a.retryable);
  if (reachable.length === 0) {
    return 'None of these failures is transient, so calling again now will fail the same way.';
  }
  const permanent = attempts.filter((a) => !a.retryable && a.reason !== PROVIDER_DISABLED);
  if (permanent.length === 0) return 'Retry the transient failures after a brief delay.';
  return `Retry after a brief delay to reach ${listProviders(reachable)}; ${listProviders(permanent)} will fail the same way.`;
}

// ─── Tool Definition ─────────────────────────────────────────────────────────

/** Most related articles one call returns: the records ESummary describes in one request. (#369) */
const MAX_RESULTS_CAP = 500;

/**
 * Longest `query` accepted. ESearch refuses a term over 200,000 characters, and the
 * largest chunk of PMIDs a filter adds to the query takes about 90,000 of them. (#370)
 */
const FILTER_QUERY_MAX_CHARS = 100_000;

/**
 * The recoveries of the `query` filter that differ from the text the NCBI tools share;
 * every other NCBI reason keeps the shared one. A long list's own requests can use up
 * the time or the queue, and then a retry fails the same way, so those two name a
 * narrower `query` as well. (#370)
 */
const FILTER_RECOVERIES: ReadonlyMap<string, string> = new Map([
  [
    'ncbi_unreachable',
    'Retry after a brief delay, or omit `query` for the unfiltered list; NCBI did not answer the PubMed search that applies `query`.',
  ],
  [
    'ncbi_timed_out',
    'Retry after a brief delay, or omit `query` for the unfiltered list; NCBI did not answer the PubMed search that applies `query`.',
  ],
  [
    'ncbi_deadline_exceeded',
    'Retry after a brief delay, or omit `query` for the unfiltered list. For a long list, narrow `query` to under 10,000 PubMed matches, which filters it in one request.',
  ],
  [
    'queue_full',
    'Wait the number of seconds in `retryAfter`, then retry, or omit `query` for the unfiltered list. For a long list, narrow `query` to under 10,000 PubMed matches, which filters it in one request.',
  ],
]);

export const findRelatedTool = tool('pubmed_find_related', {
  description:
    "Find articles related to a source article — similar content (similar), articles citing this one (cited_by), or articles this one cites (references). Uses NCBI ELink as the primary source; for cited_by, merges NIH iCite's citing list with ELink's, each PMID once, newest PMID first. Falls back to Europe PMC then OpenAlex when the primary source has no answer. `query` keeps only the related articles that also match a PubMed query.",
  annotations: { readOnlyHint: true, openWorldHint: true },
  _meta: conceptMeta([SCHEMA_SCHOLARLY_ARTICLE, EDAM_DATA_RETRIEVAL]),
  sourceUrl:
    'https://github.com/cyanheads/pubmed-mcp-server/blob/main/src/mcp-server/tools/definitions/find-related.tool.ts',

  // The handler catches every provider and ESummary failure, so those surface nested
  // in `data.attempted` or the `coverageFailures` enrichment. The filter's failures
  // propagate, so an NCBI reason at the top level is always the filter's. (#370)
  errors: [
    ...NCBI_SERVICE_ERRORS.map((entry) => ({
      ...entry,
      recovery: FILTER_RECOVERIES.get(entry.reason) ?? entry.recovery,
    })),
    ...NCBI_QUERY_ERRORS,
    ...QUERY_INPUT_ERRORS,
    {
      reason: 'all_providers_failed',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: "Every provider eligible for the requested relationship failed, or was not asked because the call's deadline ran out first; none answered.",
      recovery:
        "Read data.attempted for each provider outcome, and retry after a brief delay only when an entry's `retryable` is true; an entry marked provider_disabled is turned off by server configuration and will not recover, and one marked not_reached was never asked because the call's deadline ran out before it.",
      retryable: true,
    },
  ] as const,

  // Never advertised; rewritten to the canonical key before the schema parses.
  // Sibling tools' count names, and `relation`, which on this tool can only mean
  // the relationship selector. (#156, #190, #290)
  inputAliases: { limit: 'maxResults', pageSize: 'maxResults', relation: 'relationship' },

  input: z.object({
    pmid: pmidInputSchema(CONVERT_TO_PMID_ROUTE).describe('Source PubMed ID'),
    relationship: z
      .enum(['similar', 'cited_by', 'references'])
      .default('similar')
      .describe(
        'Relationship type: similar (content-based), cited_by (articles citing this one), references (articles this one cites)',
      ),
    query: z
      .string()
      .max(FILTER_QUERY_MAX_CHARS)
      .optional()
      .describe(
        'PubMed query the related articles must also match, such as `review[pt] AND 2024[dp]`, in the syntax `pubmed_search_articles` takes and sent the same way, a `µ` or `μ` and letters in another style included. The list keeps its order. Omit it or pass an empty string for no filter.',
      ),
    maxResults: z
      .number()
      .int()
      .min(1)
      .max(MAX_RESULTS_CAP)
      .default(10)
      .describe(`Maximum related articles per page, up to ${MAX_RESULTS_CAP} per call.`),
    offset: z
      .number()
      .int()
      .min(0)
      .default(0)
      .describe(
        `Result offset for pagination (0-based). For the next page, add the number of articles returned (at most ${MAX_RESULTS_CAP}) to this offset.`,
      ),
  }),

  output: z.object({
    sourcePmid: z.string().describe('Source PubMed ID'),
    relationship: z.enum(['similar', 'cited_by', 'references']).describe('Relationship type used'),
    offset: z.number().describe('Result offset used'),
    articles: z
      .array(summaryRowSchema.describe('Related article with enriched summary'))
      .describe(
        "Related articles, each summarized as `pubmed_search_articles` summarizes a search result. When NCBI eSummary does not answer, or the call's deadline runs out before it is asked, each is its `pmid` and `pubmedUrl` alone, with a notice.",
      ),
    // A domain field, not enrichment: format() sees only this payload, and the
    // header states the total beside the returned count. (#147)
    totalCount: z
      .number()
      .describe(
        'Total related articles found before windowing; with a `query`, the ones that match it. A Europe PMC or OpenAlex total may shrink to the PubMed-addressable count once a request window covers the whole upstream set, since rows without a PubMed PMID cannot be returned.',
      ),
    unfilteredCount: z
      .number()
      .optional()
      .describe(
        'Total related articles before `query` was applied. Present only when `query` was given. When a fallback provider could not read its whole list, this is the total that provider reports, and `notice` says how many rows were filtered.',
      ),
  }),

  // Result-set context the agent reasons with — the answering provider and
  // recovery guidance. Surfaced via ctx.enrich(...) to structuredContent and
  // content[]; kept out of the domain return.
  enrichment: {
    source: z
      .enum(['ncbi', 'icite', 'europepmc', 'openalex'])
      .describe(
        "Provider that answered this request. icite: a cited_by list holding NIH iCite's citing articles, merged with NCBI ELink's whenever ELink answered. ncbi: NCBI ELink's list alone.",
      ),
    notice: z
      .string()
      .optional()
      .describe(
        "Guidance when results are empty, PubMed did not search words of `query` in letters it drops (any script but Latin and Greek), dropped a NOT from it, ignored a field tag in it, has no entry for an author name in it, or did not find a phrase in it, a `µ` or `μ` in it was searched as both characters or as the Greek letter alone, a fallback provider answered, one of the two cited_by sources (NCBI ELink, NIH iCite) did not answer so the list is the other's alone, offset overshot, a fallback provider could not be reached or was not asked before the call's deadline ran out, upstream rows were excluded for carrying no PubMed PMID, or article metadata could not be fetched. Absent on an NCBI or iCite result page that needs none of these.",
      ),
    coverageFailures: z
      .array(
        z
          .object({
            provider: z
              .enum(['europepmc', 'openalex'])
              .describe('Reference-coverage provider that did not answer'),
            reason: z
              .string()
              .describe(
                "Declared failure reason, e.g. europepmc_unreachable; provider_disabled when configuration turned the provider off, not_reached when the call's deadline ran out before it was asked",
              ),
            retryable: z.boolean().describe('Whether a retry can reach this provider'),
          })
          .describe('One coverage provider that could not be checked'),
      )
      .optional()
      .describe(
        "Reference-coverage fallbacks that failed, or were not asked before the call's deadline ran out, instead of answering, so the reference set is unverified rather than confirmed absent. Absent when every provider consulted answered.",
      ),
  },

  enrichmentTrailer: {
    source: { label: 'Source' },
    coverageFailures: {
      render: (value = []) => `**Coverage not checked:** ${summarizeCoverageFailures(value)}`,
    },
  },

  async handler(input, ctx) {
    // Every upstream call below runs under this one deadline. A step that a later
    // step can still follow — a fallback, a coverage check, the filter, the rows'
    // ESummary — takes `shareDeadline(deadline)` as it starts, half the time left; the last step
    // takes `deadline` itself. (#310)
    const deadline = startCallDeadline();
    const ncbi = getNcbiService();
    ctx.log.debug('Finding related articles', {
      pmid: input.pmid,
      relationship: input.relationship,
      offset: input.offset,
    });
    // ELink answers `0034265844` as PMID 34265844 and lists that PMID first among
    // its own `similar` neighbors, so the self-filter — and every upstream call —
    // uses the canonical form. `sourcePmid` and the notices keep the caller's
    // spelling. (#161)
    const canonicalPmid = normalizePmid(input.pmid);
    const { maxResults } = input;
    if (input.query && !(await carriesSearchTerm(ordinaryLetters(input.query)))) {
      throw ctx.fail('blank_query', BLANK_QUERY_MESSAGE);
    }
    // The query as sent to PubMed; an empty string applies no filter. (#370)
    const spelled = input.query ? spellQuery(withoutFormattingTags(input.query)) : undefined;
    const query = spelled?.text;
    const keyOf = (sent: string) => filteredListKey(input.relationship, canonicalPmid, sent);
    // A filter reads the whole list before the page is cut, so a fallback is asked for
    // all of it rather than for the rows up to the page's end.
    const rowsNeeded = query === undefined ? input.offset + maxResults : Number.POSITIVE_INFINITY;
    /** The payload; the count before `query` is part of it only when there is a `query`. */
    const answer = (articles: SummaryRow[], totalCount: number, unfilteredCount: number) => ({
      sourcePmid: input.pmid,
      relationship: input.relationship,
      offset: input.offset,
      articles,
      totalCount,
      ...(query !== undefined && { unfilteredCount }),
    });
    const nothingToFilter = `No related articles with a PubMed PMID were found for PMID ${input.pmid}, so \`query\` was not run.`;
    // A `cited_by` list one of its two sources did not complete says so on every
    // return path that serves it. (#339)
    const primaryNotes: string[] = [];
    /**
     * Emits the call's one notice — only the last `ctx.enrich.notice` survives —
     * `primaryNotes` first, then `sentences`.
     */
    const emitNotice = (sentences: string[]) => {
      const notes = [...primaryNotes, ...sentences];
      if (notes.length > 0) ctx.enrich.notice(notes.join(' '));
    };

    // ── Provider chain ──────────────────────────────────────────────────────
    // Try the primary step first — NCBI ELink, merged with NIH iCite for
    // `cited_by`; when it has no answer fall back to Europe PMC then OpenAlex
    // (first success wins, never merged). A non-PMC `references` source returns an
    // empty NCBI set rather than throwing — that structural fallback is handled below.

    let providerResult: ProviderResult | null = null;
    // Europe PMC's served-but-empty answer, held so a later OpenAlex failure
    // falls back to it: an answer of zero is still an answer, not an outage.
    let epmcEmpty: ProviderResult | null = null;
    // Every provider the chain tried, with its outcome. A structurally ineligible
    // provider (Europe PMC for `similar`) is never tried and never appears here;
    // an unconfigured one is tried, fails as `provider_disabled` without reaching
    // its upstream, and is recorded like any other failure; one whose step had no
    // time left is recorded as `not_reached`, never asked.
    const attempts: ProviderAttempt[] = [];
    // Records WHY a non-primary provider answered, so the provenance notice can
    // distinguish an NCBI outage from references coverage for a non-PMC source.
    let fallbackKind: 'outage' | 'references_coverage' | undefined;
    // Reference-coverage fallbacks that threw. NCBI answering successfully with
    // an empty set is not the same fact as a provider never being reached, so a
    // failure here is carried to the caller instead of logged and dropped.
    const coverageFailures: CoverageFailure[] = [];

    // 1. The primary step. An ESummary always follows an answer, and a fallback a
    //    failure, so it takes a share. `cited_by` asks ELink and iCite at once
    //    under that one share, or answers from the cache with no request. A list this
    //    `query` already filtered is cached whole, so its later pages ask nothing.
    const filteredList = query === undefined ? undefined : citedByCache.get(keyOf(query));
    if (filteredList) {
      providerResult = resultFrom(filteredList);
    } else if (input.relationship === 'cited_by') {
      const primary = await citedByPrimary(canonicalPmid, ctx, shareDeadline(deadline));
      primaryNotes.push(...primary.notes);
      attempts.push(...primary.attempts);
      if (primary.list) {
        providerResult = resultFrom(primary.list);
      } else {
        ctx.log.warning('NCBI eLink and NIH iCite gave no citing list, trying fallback providers', {
          pmid: input.pmid,
          attempted: summarizeOutcomes(primary.attempts),
        });
      }
    } else {
      try {
        providerResult = await ncbiProvider(
          canonicalPmid,
          input.relationship,
          ctx.signal,
          shareDeadline(deadline),
        );
      } catch (err) {
        if (ctx.signal.aborted) throw err;
        ctx.log.warning('NCBI eLink failed, trying fallback providers', {
          pmid: input.pmid,
          err: describeError(err),
        });
        attempts.push(attemptFrom('ncbi', err));
      }
    }

    // 2. Europe PMC (fallback for cited_by / references only). An empty EPMC
    //    result is not "served" — fall through to OpenAlex rather than return 0.
    //    OpenAlex or the rows' ESummary follows, so it takes a share.
    if (providerResult === null && epmcSupports(input.relationship)) {
      try {
        const epmcResult = await epmcProvider(
          canonicalPmid,
          input.relationship as 'cited_by' | 'references',
          rowsNeeded,
          ctx.signal,
          shareDeadline(deadline),
        );
        if (epmcResult.allPmids.length > 0) {
          providerResult = epmcResult;
          fallbackKind = 'outage';
        } else {
          epmcEmpty = epmcResult;
        }
      } catch (err) {
        if (ctx.signal.aborted) throw err;
        ctx.log.warning('Europe PMC fallback did not answer, trying OpenAlex', {
          pmid: input.pmid,
          err: describeError(err),
        });
        attempts.push(attemptFrom('europepmc', err));
      }
    }

    // 3. OpenAlex (last resort for all relationships). The rows' ESummary follows
    //    an answer, so it takes a share too.
    if (providerResult === null) {
      try {
        providerResult = await openAlexProvider(
          canonicalPmid,
          input.relationship,
          rowsNeeded,
          ctx.signal,
          shareDeadline(deadline),
        );
        fallbackKind = 'outage';
      } catch (err) {
        if (ctx.signal.aborted) throw err;
        ctx.log.warning('OpenAlex fallback did not answer', {
          pmid: input.pmid,
          err: describeError(err),
        });
        attempts.push(attemptFrom('openalex', err));
      }
    }
    if (providerResult === null && epmcEmpty) {
      providerResult = epmcEmpty;
      fallbackKind = 'outage';
    }

    // ── Every eligible provider failed ────────────────────────────────────────
    // A request no source answered is a failure, not an empty result set: a
    // success-shaped payload here would invent a provenance and a count for an
    // answer nobody gave. A provider that genuinely answered with zero records
    // set `providerResult` above and never reaches this branch.
    if (providerResult === null) {
      throw ctx.fail(
        'all_providers_failed',
        `No provider could return ${input.relationship} for PMID ${input.pmid}.`,
        {
          sourcePmid: input.pmid,
          relationship: input.relationship,
          attempted: attempts,
          retryable: attempts.some((a) => a.retryable),
          recovery: { hint: allProvidersFailedHint(attempts) },
        },
      );
    }

    // ── NCBI returned an empty set ──────────────────────────────────────────────
    // ELink returns an empty LinkSet for both invalid source PMIDs and valid PMIDs
    // with no neighbors; a single ESummary disambiguates and yields the PMCID. For
    // `references`, a valid non-PMC source has no NCBI reference list — Europe PMC
    // and OpenAlex serve references for any source, so try them before giving up. A
    // cached list `query` left empty had related articles, so it is not one of these.
    if (
      providerResult.source === 'ncbi' &&
      providerResult.allPmids.length === 0 &&
      !providerResult.filter
    ) {
      let sourceSummary: ParsedBriefSummary | undefined;
      let sourceConfirmedMissing = false;
      // The last step, unless a references coverage check can run after it: one
      // turned off by configuration asks no upstream, so it needs no time. A source
      // ESummary with no time left sends nothing and fails, which leaves the source
      // unconfirmed exactly as any other failure of it does.
      const coverageCanFollow =
        input.relationship === 'references' &&
        (getEuropePmcService() !== undefined || getOpenAlexServiceOptional() !== undefined);
      try {
        // Version 2.0, as for the rows: the version 1 DocSum has no BookTitle, so a
        // whole Bookshelf book, whose Title is empty, would read as unknown there.
        const summaryResult = await ncbi.eSummary(
          { db: 'pubmed', version: '2.0', retmode: 'xml', id: canonicalPmid },
          { signal: ctx.signal, deadline: coverageCanFollow ? shareDeadline(deadline) : deadline },
        );
        const [summary] = await extractBriefSummaries(summaryResult);
        // An unknown PMID comes back as an error entry holding its uid alone. A
        // Bookshelf book has no Title and is named by its BookTitle (40825089).
        if (summary?.title || summary?.bookTitle) sourceSummary = summary;
        else sourceConfirmedMissing = true;
      } catch (err) {
        if (ctx.signal.aborted) throw err;
        ctx.log.debug('Source PMID ESummary failed', { err });
        const reason =
          err instanceof McpError
            ? (err.data as { reason?: string } | undefined)?.reason
            : undefined;
        if (reason === 'ncbi_resource_not_found') sourceConfirmedMissing = true;
      }

      if (sourceConfirmedMissing) {
        ctx.enrich({ source: 'ncbi' });
        emitNotice([
          `Source PMID ${input.pmid} not found in PubMed. Verify the ID with \`pubmed_fetch_articles\` or \`pubmed_search_articles\`.`,
        ]);
        return answer([], 0, 0);
      }

      // References coverage fallback — only for a confirmed-valid source. NCBI
      // resolves references only for PMC-indexed sources, so a valid non-PMC
      // source returns empty; Europe PMC then OpenAlex serve them. An unconfirmed
      // source (ESummary itself failed) stays silent — the empty set is most
      // likely a transient NCBI issue, not a real "no references".
      if (input.relationship === 'references' && sourceSummary) {
        let refFallback: ProviderResult | null = null;
        // Providers that actually answered — the only ones a "no references"
        // notice may claim to have checked.
        const coverageChecked: ProviderName[] = ['ncbi'];
        // Each runs under a share: OpenAlex can follow Europe PMC, and the rows'
        // ESummary follows an answer from either.
        const refAttempts: Array<{
          provider: 'europepmc' | 'openalex';
          run: (stepDeadline: CallDeadline) => Promise<ProviderResult>;
        }> = [
          {
            provider: 'europepmc',
            run: (stepDeadline) =>
              epmcProvider(canonicalPmid, 'references', rowsNeeded, ctx.signal, stepDeadline),
          },
          {
            provider: 'openalex',
            run: (stepDeadline) =>
              openAlexProvider(canonicalPmid, 'references', rowsNeeded, ctx.signal, stepDeadline),
          },
        ];
        for (const attempt of refAttempts) {
          try {
            const result = await attempt.run(shareDeadline(deadline));
            coverageChecked.push(attempt.provider);
            if (result.allPmids.length > 0) {
              refFallback = result;
              break;
            }
          } catch (err) {
            if (ctx.signal.aborted) throw err;
            ctx.log.warning('References fallback provider did not answer', {
              provider: attempt.provider,
              err: describeError(err),
            });
            coverageFailures.push(coverageFailureFrom(attempt.provider, err));
          }
        }

        if (refFallback) {
          providerResult = refFallback;
          fallbackKind = 'references_coverage';
        } else {
          ctx.enrich({ source: 'ncbi' });
          if (coverageFailures.length > 0) ctx.enrich({ coverageFailures });
          const sourcePmcId = sourceSummary.pmcId;
          const checked = joinLabels(
            coverageChecked.map((p) => PROVIDER_LABELS[p]),
            'or',
          );
          const noReferences = sourcePmcId
            ? `No reference list found for PMID ${input.pmid} (PMCID ${sourcePmcId}) via ${checked}.`
            : `No reference list available for PMID ${input.pmid} via ${checked}. Use pubmed_fetch_articles to inspect the article record, or try relationship: "similar" / "cited_by".`;
          emitNotice([
            coverageFailures.length > 0
              ? `${noReferences} ${coverageIncompleteNotice(coverageFailures)}`
              : noReferences,
          ]);
          return answer([], 0, 0);
        }
      } else {
        // similar / cited_by empty for a valid source, or references with an
        // unconfirmed source — return the honest empty, with a sentence only when a
        // `query` had nothing to filter.
        ctx.enrich({ source: 'ncbi' });
        emitNotice(query === undefined ? [] : [nothingToFilter]);
        return answer([], 0, 0);
      }
    }

    // ── Filter the list by `query` ──────────────────────────────────────────────
    // The rows' ESummary follows, so it takes a share. Its failure is the call's: a
    // fallback cannot run a PubMed query, and a partial or unfiltered list would read
    // as the answer. (#370)
    const listed = providerResult;
    let spelling = spelled?.notice;
    if (spelled && !listed.filter) {
      const { result, sent } = await runSpelled(spelled, (text) =>
        filterRelated(listed, {
          cacheKey: keyOf(text),
          complete: primaryNotes.length === 0,
          deadline: shareDeadline(deadline),
          query: text,
          signal: ctx.signal,
        }),
      );
      providerResult = result;
      spelling = sent.notice;
    }

    // ── Window the result set + enrich ──────────────────────────────────────────
    const { allPmids, totalCount, source, filter } = providerResult;
    const { droppedNoPmid = 0, reachCapped = false } = listed;
    // The PubMed-addressable rows in hand before any filter; a cached list holds its
    // matches alone and counts what they were filtered from.
    const rowsListed = listed.filter?.unfilteredCount ?? listed.allPmids.length;
    ctx.enrich({ source });
    // A provider that failed before another one answered still shapes how far
    // this reference set was actually checked.
    if (coverageFailures.length > 0) ctx.enrich({ coverageFailures });

    // For NCBI, a merged `cited_by` list, and any filtered list the full set is in
    // memory; for EPMC/OpenAlex the provider pre-fetched enough PMID-addressable rows
    // to cover the window. Only the window becomes PMID strings.
    const window = pmidWindow(allPmids, input.offset, input.offset + maxResults);

    // Only the LAST ctx.enrich.notice survives, so collect the applicable
    // fragments (no match, overshoot, how PubMed ran the query, provenance,
    // enrichment-degraded) and emit them once. A list `query` left empty has no offset
    // to reduce to, so its sentence takes the overshoot's place.
    const notices: string[] = [];
    if (filter && totalCount === 0) {
      notices.push(
        rowsListed === 0
          ? nothingToFilter
          : `None of the ${rowsListed} related articles${reachCapped ? ' read' : ''} match \`query\`.`,
      );
    } else if (input.offset > 0 && input.offset >= totalCount) {
      notices.push(
        `Offset ${input.offset} exceeds totalCount (${totalCount}). Reset offset to 0 or reduce it below ${totalCount} to page through results.`,
      );
    }
    if (filter) notices.push(...filter.notices);
    // Beside the list's notices rather than among them: a caller who typed both spellings
    // of a mu shares the list with one whose single spelling was searched both ways. (#396)
    if (spelling && rowsListed > 0) notices.push(spelling);
    if (source === 'europepmc' || source === 'openalex') {
      const providerName = PROVIDER_LABELS[source];
      const detail =
        source === 'openalex'
          ? input.relationship === 'similar'
            ? 'related_works — OpenAlex similarity, not PubMed’s neighbor algorithm'
            : input.relationship === 'cited_by'
              ? 'cites: filter'
              : 'referenced_works'
          : `${input.relationship === 'cited_by' ? 'citations' : 'references'} index`;
      notices.push(
        fallbackKind === 'references_coverage'
          ? `NCBI has no PMC-indexed reference list for PMID ${input.pmid} — references served by ${providerName} (${detail}).`
          : `NCBI eLink unavailable — related articles served by ${providerName} (${detail}).`,
      );
    }
    // Both fallbacks count every upstream record, but only some rows carry a
    // PubMed PMID — Europe PMC's non-MED sources, OpenAlex works with no PubMed
    // record. Disclose the gap so an empty or short window reads as an
    // excluded-rows effect rather than an exhausted result set.
    if (droppedNoPmid > 0) {
      const excluded =
        source === 'europepmc'
          ? 'non-MED sources such as preprints'
          : 'works OpenAlex indexes with no PubMed record';
      notices.push(
        `${PROVIDER_LABELS[source]} served ${rowsListed + droppedNoPmid} upstream rows for this request, ${droppedNoPmid} with no PubMed PMID (${excluded}); those rows cannot be returned here.`,
      );
    }

    // The request cap bounds how far into a fallback's set one request can
    // reach. It counts pages for Europe PMC and for OpenAlex's `cites:` filter,
    // but OpenAlex serves `similar` and `references` from the source work's own
    // ID list, which it resolves in batches — so the same cap names a different
    // unit of work there. A walk that found no PMID gets no advice: a lower
    // offset reads a prefix of the same rows, or the same batches. A filter ran on
    // the rows read alone, so its counts say nothing of the rest.
    if (reachCapped) {
      const cap = source === 'europepmc' ? EPMC_MAX_PAGES : OPENALEX_MAX_UPSTREAM_REQUESTS;
      const walk =
        source === 'europepmc' || input.relationship === 'cited_by'
          ? `paging stopped after ${cap} pages`
          : `ID resolution stopped after ${cap} batches`;
      const outcome =
        rowsListed === 0
          ? ' without finding a row that carries a PubMed PMID.'
          : filter
            ? `, so \`query\` filtered the ${rowsListed} PubMed-addressable rows it had read of the ${filter.unfilteredCount} rows ${PROVIDER_LABELS[source]} reports; \`totalCount\` counts matches among the rows read alone.`
            : rowsListed <= input.offset
              ? `, having found ${rowsListed} PubMed-addressable rows, without reaching offset ${input.offset}; lower the offset.`
              : `, having found ${rowsListed} PubMed-addressable rows, so this page holds rows ${input.offset}–${rowsListed - 1} of the ${input.offset}–${input.offset + maxResults - 1} requested.`;
      notices.push(`${PROVIDER_LABELS[source]} ${walk}${outcome}`);
    }

    const unfilteredCount = filter?.unfilteredCount ?? totalCount;
    if (window.length === 0) {
      emitNotice(notices);
      return answer([], totalCount, unfilteredCount);
    }

    // Enrich the window with ESummary, the chain's last step, under the call's own
    // deadline. When a fallback answered because NCBI is down, eSummary hits the
    // same host and may also fail — degrade to bare PMIDs (the article metadata
    // fields are all optional) rather than failing the whole request, so the
    // chain's resilience survives the enrichment step. With no time left it is
    // never asked, and its notice says so rather than reporting it failed.
    let summaryMap: Map<string, ParsedBriefSummary> | undefined;
    if (isSpent(deadline)) {
      ctx.signal.throwIfAborted();
      notices.push(
        "Article metadata was not fetched — this call's deadline ran out before NCBI eSummary was asked; returning related PMIDs only. Use pubmed_fetch_articles for full metadata.",
      );
    } else {
      try {
        // Version 2.0 is what carries a Bookshelf record's venue: the version 1
        // DocSum format has no BookTitle, PublisherName or DocType element, and
        // names editors without the AuthType that separates them from the
        // record's own authors. On that older format a book row reports an empty
        // Source and no book fields at all. (#114)
        const summaryResult = await ncbi.eSummary(
          { db: 'pubmed', version: '2.0', retmode: 'xml', id: window.join(',') },
          { signal: ctx.signal, deadline },
        );
        const briefSummaries = await extractBriefSummaries(summaryResult);
        summaryMap = new Map(briefSummaries.map((bs) => [bs.pmid, bs]));
      } catch (err) {
        if (ctx.signal.aborted) throw err;
        ctx.log.warning('ESummary enrichment failed; returning related PMIDs without metadata', {
          err: describeError(err),
        });
        notices.push(
          retryableFailure(err)
            ? 'Article metadata is temporarily unavailable (NCBI eSummary did not respond); returning related PMIDs only. Retry for full metadata, or use pubmed_fetch_articles.'
            : 'Article metadata is unavailable (NCBI eSummary failed); returning related PMIDs only. Try pubmed_fetch_articles for full metadata.',
        );
      }
    }
    emitNotice(notices);
    const articles = window.map((pmid) => summaryRow(summaryMap?.get(pmid) ?? { pmid }));
    return answer(articles, totalCount, unfilteredCount);
  },

  format: (result) => {
    const unfiltered =
      result.unfilteredCount === undefined
        ? ''
        : ` | **Before \`query\`:** ${result.unfilteredCount}`;
    const lines = [
      `# Related Articles for PMID ${result.sourcePmid}`,
      `**Relationship:** ${result.relationship}`,
      `**Returned:** ${result.articles.length} of ${result.totalCount}${unfiltered} | **Offset:** ${result.offset}`,
    ];
    if (result.articles.length === 0) {
      // An empty page of a filtered list is not a source with no related articles. (#370)
      lines.push(
        result.unfilteredCount
          ? 'No matching articles on this page.'
          : 'No related articles found.',
      );
    } else {
      // The title, author, editor, language and meta lines of an item are one
      // paragraph, and the authors sit inside this server's own `*…*`, so every
      // value takes the paragraph escape: a lone `*` in two of them would pair.
      // (#261)
      const escaped = (part: string | undefined) => (part ? escapeMarkdownInParagraph(part) : '');
      for (const a of result.articles) {
        // The item opens on its identifiers: the PubMed link, then the DOI as
        // text and the PMC copy as a link, so the meta line stays the item's
        // last. (#297)
        const identifiers = [`**${markdownLink(`PMID ${a.pmid}`, a.pubmedUrl)}**`];
        if (a.doi) identifiers.push(`DOI ${escaped(a.doi)}`);
        if (a.pmcId)
          identifiers.push(a.pmcUrl ? markdownLink(a.pmcId, a.pmcUrl) : escaped(a.pmcId));
        lines.push(`- ${identifiers.join(' · ')}`);
        const body: string[] = [];
        // The title and meta lines open a line of the list item, where a
        // leading `#`, `>` or `- ` would start a heading, quote or nested list,
        // so the line start is escaped as well. (#255)
        if (a.title) body.push(`  ${escapeMarkdownLineStart(escaped(a.title))}`);
        if (a.authors) body.push(`  *${escaped(a.authors)}*`);
        if (a.editors?.length) body.push(`  edited by ${escaped(a.editors.join(', '))}`);
        // Its own line above the meta line, which stays the item's last (#297):
        // a comma-joined list would read as more meta segments. (#309)
        if (a.languages?.length) body.push(`  Language: ${escaped(a.languages.join(', '))}`);
        // A Bookshelf record has no journal: its book and publisher stand in
        // for the source so the row still names a venue. (#114)
        const book = [escaped(a.bookTitle), escaped(a.publisherName)].filter(Boolean).join(' — ');
        // `citation` is every ordinary journal article; the segment earns its
        // place only when it flags a Bookshelf chapter or book. (#146)
        const docType = a.docType === 'citation' ? undefined : a.docType;
        const epub = a.epubDate && `epub ${escaped(a.epubDate)}`;
        const meta = [escaped(a.source), book, escaped(docType), escaped(a.pubDate), epub]
          .filter(Boolean)
          .join(', ');
        if (meta) body.push(`  ${escapeMarkdownLineStart(meta)}`);
        // A retraction or correction qualifies everything below it, so it leads,
        // under the identifiers; the blank line after its list keeps the title
        // and meta lines from reading as lines of its last entry. (#338)
        if (a.notices?.length) {
          lines.push(...noticeLines(a.notices).map((line) => `  ${line}`));
          if (body.length > 0) lines.push('');
        }
        lines.push(...body);
      }
    }
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
