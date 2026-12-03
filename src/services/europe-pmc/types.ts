/**
 * @fileoverview Types for the Europe PMC REST API. Covers the search response
 * shape and the fullTextXML endpoint contract, including which search hits it
 * publishes full text for (`epmcFullTextId`), where each result type keeps
 * the journal name (`epmcJournal`), a preprint's server (`epmcPreprintServer`),
 * and the links between a preprint and its published version
 * (`epmcVersionLinks`, over the type-filtered `epmcCommentCorrections`).
 *
 * See https://europepmc.org/RestfulWebService for the full API. We use the
 * search endpoint (`/webservices/rest/search`, or `/webservices/rest/searchPOST`
 * for a search whose parameters pass 2,000 characters), the fullText endpoint
 * (`/webservices/rest/{id}/fullTextXML`), and the citations and references
 * endpoints (`/webservices/rest/MED/{pmid}/citations|references`).
 *
 * @module src/services/europe-pmc/types
 */

import type { CallDeadline } from '@/services/call-deadline.js';
import { toDisplayText } from '@/services/ncbi/parsing/text-helpers.js';
import { ensureArray } from '@/services/ncbi/parsing/xml-helpers.js';

/** Base URL for Europe PMC's RESTful web service. */
export const EUROPEPMC_API_BASE = 'https://www.ebi.ac.uk/europepmc/webservices/rest';

/**
 * Europe PMC source taxonomy. Determines which corpus a record belongs to and
 * what identifier scheme applies. PubMed-derived records carry a `pmid`; PMC
 * preprints carry an EPMC id (`source: PPR`) but no PMID; patents and Agricola
 * records may carry neither.
 */
export type EuropePmcSource = 'MED' | 'PMC' | 'PPR' | 'PAT' | 'AGR' | 'CTX' | 'CBA' | 'ETH' | 'HIR';

/** Allowed sources for `pubmed_europepmc_search` input. */
export const EUROPEPMC_DEFAULT_SOURCES = ['MED', 'PMC', 'PPR'] as const;
export const EUROPEPMC_ALL_SOURCES = ['MED', 'PMC', 'PPR', 'PAT', 'AGR'] as const;

/**
 * Single record from a Europe PMC search response. Only fields the server
 * actually consumes are typed; the upstream payload carries many more under
 * `resultType=core`. Field optionality reflects EPMC's real-world sparsity —
 * preprints carry no journal; patents lack `authorString`.
 */
export interface EuropePmcSearchHit {
  abstractText?: string;
  authorString?: string;
  /**
   * On a `PPR` record, `publisher` names the preprint server, on both result
   * types; a `MED` Bookshelf record carries the block too, naming the book's
   * publisher. Read through {@link epmcPreprintServer}.
   */
  bookOrReportDetails?: { publisher?: string; [extra: string]: unknown };
  citedByCount?: number;
  /**
   * The record's links to related records — preprint and published versions,
   * errata, retractions, comments. `core` results only. Read through
   * {@link epmcCommentCorrections}.
   */
  commentCorrectionList?: {
    commentCorrection?: EuropePmcCommentCorrection[] | EuropePmcCommentCorrection;
  };
  doi?: string;
  /** ISO date (YYYY-MM-DD) of first index in EPMC. */
  firstIndexDate?: string;
  /** ISO date (YYYY-MM-DD) of publication where known. */
  firstPublicationDate?: string;
  /**
   * The ids Europe PMC serves full text under: the PMCID for a `MED` or `PMC`
   * record, the record's own accession for a `PPR` preprint. Present on every
   * open-access record and on some outside the open-access subset, so it is
   * not an availability signal on its own — see {@link epmcFullTextId}.
   */
  fullTextIdList?: { fullTextId?: string[] };
  hasBook?: 'Y' | 'N';
  hasPDF?: 'Y' | 'N';
  /** "Y"/"N" — whether Europe PMC holds text-mined terms for this record. Not a full-text signal. */
  hasTextMinedTerms?: 'Y' | 'N';
  /** EPMC's own record identifier — unique within `source`. Always present. */
  id: string;
  inEPMC?: 'Y' | 'N';
  inPMC?: 'Y' | 'N';
  isOpenAccess?: 'Y' | 'N';
  issue?: string;
  /** The journal block of a `core` result, which carries no `journalTitle`. Read through {@link epmcJournal}. */
  journalInfo?: { journal?: { medlineAbbreviation?: string; title?: string } };
  /** The journal name of a `lite` result; `core` results carry `journalInfo` instead. Read through {@link epmcJournal}. */
  journalTitle?: string;
  journalVolume?: string;
  /** Europe PMC's license string for the record (`cc by`, `cc0`, …). `core` results only; independent of `isOpenAccess`. */
  license?: string;
  pageInfo?: string;
  pmcid?: string;
  pmid?: string;
  pubYear?: string;
  source: EuropePmcSource;
  title?: string;
  [extra: string]: unknown;
}

/**
 * The id to request a hit's `fullTextXML` under, or `undefined` when Europe
 * PMC publishes none for it. Europe PMC serves that XML for its open-access
 * subset only: the hit must carry `isOpenAccess: "Y"` and a `fullTextIdList`
 * id, the PMCID or a preprint's own accession. `inPMC` and `inEPMC` do not
 * decide it, and a request for any other record draws an HTTP 500 that cannot
 * be told apart from an unknown id or an outage — so a hit failing this test is
 * never requested. (#267)
 */
export function epmcFullTextId(hit: EuropePmcSearchHit): string | undefined {
  return hit.isOpenAccess === 'Y' ? hit.fullTextIdList?.fullTextId?.[0] : undefined;
}

/**
 * A hit's journal name, the same for both result types: a `lite` result's
 * `journalTitle`, else a `core` result's `journalInfo.journal`
 * `medlineAbbreviation`, else its full `title`. That fallback reproduces
 * `journalTitle` on every captured record — the full `title` alone matches it
 * only where Europe PMC records no abbreviation, and `isoabbreviation` is absent
 * on Agricola records. `undefined` when the hit carries no journal. (#274)
 */
export function epmcJournal(hit: EuropePmcSearchHit): string | undefined {
  const journal = hit.journalInfo?.journal;
  return hit.journalTitle || journal?.medlineAbbreviation || journal?.title || undefined;
}

/**
 * The server a preprint was posted to (`bioRxiv`, `Research Square`,
 * `F1000Res`) as display text: `bookOrReportDetails.publisher` on a `PPR`
 * record, which both result types carry. `undefined` on every other source —
 * a `MED` Bookshelf record carries the same field naming its book's publisher.
 * (#328)
 */
export function epmcPreprintServer(hit: EuropePmcSearchHit): string | undefined {
  const publisher = hit.source === 'PPR' ? hit.bookOrReportDetails?.publisher : undefined;
  return (publisher && toDisplayText(publisher)) || undefined;
}

/**
 * One entry of a `core` record's `commentCorrectionList`: a link from the
 * record to another Europe PMC record. `reference` (a citation of the linked
 * record) and `note` (how Europe PMC made the link) depend on the type.
 */
export interface EuropePmcCommentCorrection {
  id: string;
  note?: string;
  /** Europe PMC's ordering key (10001 on `Preprint of`, 10002 on `Preprint in`). Not relayed. */
  orderIn?: number;
  reference?: string;
  source: string;
  /** `Preprint of`, `Preprint in`, `Erratum for`, `Retraction in`, `Retraction of`, `Comment in`, `Update of`, … */
  type: string;
}

/** A `commentCorrectionList` entry as the tools return it. */
export interface EuropePmcRecordLink<T extends string = string> {
  /** The linked record's Europe PMC id — with `source`, a `pubmed_europepmc_fetch` address. */
  epmcId: string;
  note?: string;
  reference?: string;
  source: string;
  type: T;
}

/** The `commentCorrectionList` entry types that link a preprint and its published version. */
export const EPMC_VERSION_LINK_TYPES = ['Preprint of', 'Preprint in'] as const;

/**
 * A hit's `commentCorrectionList` entries of the named types, in Europe PMC's
 * order, as {@link EuropePmcRecordLink}s with `reference` and `note` as display
 * text: Europe PMC breaks and indents a long `reference`
 * (`"…communications. \n    2026 Nov;844:154897"`), and the break collapses to
 * one space. Every captured list was an array, one-entry lists included; a bare
 * entry object would read as one entry, the way `resultList.result` is read.
 * Empty for a `lite` result, which carries no list.
 */
export function epmcCommentCorrections<const T extends string>(
  hit: EuropePmcSearchHit,
  types: readonly T[],
): EuropePmcRecordLink<T>[] {
  const wanted: ReadonlySet<string> = new Set(types);
  return ensureArray(hit.commentCorrectionList?.commentCorrection)
    .filter((entry): entry is EuropePmcCommentCorrection & { type: T } => wanted.has(entry.type))
    .map((entry) => {
      const reference = entry.reference ? toDisplayText(entry.reference) : '';
      const note = entry.note ? toDisplayText(entry.note) : '';
      return {
        type: entry.type,
        source: entry.source,
        epmcId: entry.id,
        ...(reference && { reference }),
        ...(note && { note }),
      };
    });
}

/**
 * The links between a preprint and its published version: `Preprint of` on a
 * preprint, naming its published record; `Preprint in` on a published record,
 * naming a preprint of it. Not symmetric — a published record's `Preprint in`
 * names one preprint record even when several preprint versions link to it.
 * (#328)
 */
export function epmcVersionLinks(
  hit: EuropePmcSearchHit,
): EuropePmcRecordLink<(typeof EPMC_VERSION_LINK_TYPES)[number]>[] {
  return epmcCommentCorrections(hit, EPMC_VERSION_LINK_TYPES);
}

/** Wrapper for the `resultList` block in a search response. */
export interface EuropePmcResultList {
  result?: EuropePmcSearchHit[] | EuropePmcSearchHit;
}

/**
 * Top-level shape of a Europe PMC JSON search response. EPMC returns scalar
 * `result` when there's exactly one hit; `request.queryString` echoes the
 * effective query so callers can preview what EPMC actually searched.
 */
export interface EuropePmcSearchResponse {
  /** Structured error code on input rejection (e.g. empty query). */
  errCode?: number | string;
  /** Structured error message on input rejection (e.g. empty query). */
  errMsg?: string;
  /** Total matching records across all pages. */
  hitCount?: number;
  /**
   * Cursor token for the next page. Absent when the first page holds every
   * hit, but present on the short last page of a cursor walk, where it leads
   * to an empty page.
   */
  nextCursorMark?: string;
  /** Cursor used for this response, echoed back from the request. */
  request?: {
    queryString?: string;
    resultType?: string;
    cursorMark?: string;
    pageSize?: number;
    sort?: string;
    [extra: string]: unknown;
  };
  resultList?: EuropePmcResultList;
  version?: string;
  [extra: string]: unknown;
}

/** Normalized search result returned by the service layer. */
export interface EuropePmcSearchResult {
  /** Cursor used for this response. Returned as-is so callers can echo it. */
  cursorMark?: string;
  hitCount: number;
  hits: EuropePmcSearchHit[];
  /** Cursor for the next page. `undefined` when no more pages remain. */
  nextCursorMark?: string;
  query: string;
}

/** Hits per search page when a request names no `pageSize`. */
export const EUROPEPMC_DEFAULT_PAGE_SIZE = 25;

/** Parameters accepted by the EPMC search endpoint. */
export interface EuropePmcSearchParams {
  /** EPMC's cursor pagination token; start with `*` for the first page. */
  cursorMark?: string;
  /**
   * The tool call's deadline. The search ends when it runs out, if that comes
   * before `EUROPEPMC_TOTAL_DEADLINE_MS` does; omitted, that deadline alone applies.
   */
  deadline?: CallDeadline;
  /**
   * Europe PMC serves 1–1,000; `pubmed_europepmc_search` caps it at 100 per
   * call. Default {@link EUROPEPMC_DEFAULT_PAGE_SIZE}.
   */
  pageSize?: number;
  query: string;
  /** Default `core` — richest payload with abstract, IDs, dates, license. */
  resultType?: 'core' | 'lite' | 'idlist';
  signal?: AbortSignal;
  /**
   * Optional sort spec: comma-separated `<field> asc|desc` keys, e.g.
   * `CITED desc` or `PUB_YEAR desc, CITED desc`. `relevance` (Europe PMC's
   * default order) is sent as no sort.
   */
  sort?: string;
  /**
   * Allowed sources, OR-joined into a `(SRC:"MED" OR ...)` clause ANDed with the
   * query. A single source is repeated (`SRC:"MED" OR SRC:"MED"`), since Europe
   * PMC matches nothing for a lone quoted `EXT_ID` clause ANDed with a lone `SRC`
   * clause. (#175)
   */
  sources?: readonly EuropePmcSource[];
}

/**
 * Address of one Europe PMC record: the corpus it lives in plus EPMC's own
 * identifier within that corpus. The pair is the only identifier many PPR,
 * PAT, and AGR records carry — they frequently have no PMID and no DOI.
 */
export interface EuropePmcRecordRef {
  epmcId: string;
  source: EuropePmcSource;
}

/** Outcome of a fullTextXML lookup. */
export type EuropePmcFullTextResult =
  | { kind: 'found'; xml: string; epmcId: string; source: EuropePmcSource }
  | { kind: 'not-available'; reason: string };

/**
 * Single record from the citations or references endpoint.
 * Only fields the server uses are typed; `pmid` is the key field.
 */
export interface EuropePmcRelatedRecord {
  authorString?: string;
  doi?: string;
  id: string;
  journalTitle?: string;
  pmid?: string;
  pubYear?: string;
  source?: string;
  title?: string;
  [key: string]: unknown;
}

/** Top-level shape of a Europe PMC citations/references JSON response. */
export interface EuropePmcLinksResponse {
  citationList?: { citation?: EuropePmcRelatedRecord[] | EuropePmcRelatedRecord };
  /** Structured error code on input rejection (e.g. `pageSize` above 1000). */
  errCode?: number | string;
  /** Structured error message on input rejection, returned under HTTP 200. */
  errMsg?: string;
  hitCount?: number;
  nextPageUrl?: string;
  referenceList?: { reference?: EuropePmcRelatedRecord[] | EuropePmcRelatedRecord };
}

/** Normalized result from citations() or references(). */
export interface EuropePmcRelatedResult {
  /** Rows in the fetched page dropped because they carry no PubMed PMID. */
  droppedNoPmid: number;
  /** Europe PMC's own total across the whole result set, every upstream record counted. */
  hitCount: number;
  /** PubMed PMIDs from the fetched page, in the order Europe PMC returned them. */
  pmids: string[];
  /**
   * Total before windowing. When the fetched page covered the whole upstream
   * result set this is the PMID-addressable count (`pmids.length`); otherwise
   * it is Europe PMC's `hitCount`, which counts every upstream record —
   * including the non-`MED` rows that carry no PubMed PMID.
   */
  totalCount: number;
}
