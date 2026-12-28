/**
 * @fileoverview Types for the Europe PMC REST API. Covers the schemas the search
 * and citations/references bodies are parsed with, and the fullTextXML endpoint
 * contract, including which search hits it publishes full text for
 * (`epmcFullTextId`), where each result type keeps the journal name
 * (`epmcJournal`), a preprint's server (`epmcPreprintServer`), the links
 * between a preprint and its published version (`epmcVersionLinks`), and the
 * retraction, erratum, and expression-of-concern notices linked to a record
 * (`epmcNotices`).
 *
 * See https://europepmc.org/RestfulWebService for the full API. We use the
 * search endpoint (`/webservices/rest/search`, or `/webservices/rest/searchPOST`
 * for a search whose parameters pass 2,000 characters), the fullText endpoint
 * (`/webservices/rest/{id}/fullTextXML`), and the citations and references
 * endpoints (`/webservices/rest/MED/{pmid}/citations|references`).
 *
 * @module src/services/europe-pmc/types
 */

import { z } from '@cyanheads/mcp-ts-core';

import type { CallDeadline } from '@/services/call-deadline.js';
import {
  CITATION_NOTICE_TYPES,
  type CitationNoticeType,
} from '@/services/ncbi/formatting/citation-formatter.js';
import { toDisplayText } from '@/services/ncbi/parsing/text-helpers.js';
import { ensureArray } from '@/services/ncbi/parsing/xml-helpers.js';
import { nullAsAbsent } from '@/services/null-as-absent.js';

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
 * One entry of a `core` record's `commentCorrectionList`: a link from the
 * record to another Europe PMC record. `reference` (a citation of the linked
 * record) and `note` (how Europe PMC made the link) depend on the type. `id` is
 * absent when Europe PMC links no record — `reference` then cites the linked
 * work, sometimes only by DOI (209 of 4,009 entries sampled on 2026-12-05, all
 * `Retraction in`, `Erratum in`, or `Retraction of`). Europe PMC's `orderIn`
 * sort key is not read.
 */
const EuropePmcCommentCorrectionSchema = z.looseObject({
  /** `Preprint of`, `Preprint in`, `Erratum for`, `Retraction in`, `Retraction of`, `Comment in`, `Update of`, … */
  type: z.string(),
  source: z.string(),
  id: nullAsAbsent(z.string()),
  reference: nullAsAbsent(z.string()),
  note: nullAsAbsent(z.string()),
});

/**
 * One record of a Europe PMC search response, parsed by
 * {@link EuropePmcSearchResponseSchema}. Declares only the fields the tools
 * read, each with the tolerance Europe PMC's bodies need; every other key
 * passes through. Field optionality reflects EPMC's real-world sparsity —
 * preprints carry no journal, patents lack `authorString`, and `PMC` records
 * rarely carry `pubYear`. `source` stays an open string: a tool closes it where
 * it branches.
 */
const EuropePmcSearchHitSchema = z.looseObject({
  /** EPMC's own record identifier — unique within `source`. Always present. */
  id: z.string(),
  /** The record's corpus — `MED`, `PMC`, `PPR`, `PAT`, `AGR`, or a rarer code (see {@link EuropePmcSource}). */
  source: z.string(),
  abstractText: nullAsAbsent(z.string()),
  authorString: nullAsAbsent(z.string()),
  /**
   * On a `PPR` record, `publisher` names the preprint server, on both result
   * types; a `MED` Bookshelf record carries the block too, naming the book's
   * publisher. Read through {@link epmcPreprintServer}.
   */
  bookOrReportDetails: nullAsAbsent(z.looseObject({ publisher: nullAsAbsent(z.string()) })),
  /** The NCBI Bookshelf accession (`NBK430873`) of a `hasBook` record. Read through {@link epmcBookshelfUrl}. */
  bookid: nullAsAbsent(z.string()),
  /** Read through a `typeof` check, so any value passes. */
  citedByCount: nullAsAbsent(z.unknown()),
  /**
   * The record's links to related records — preprint and published versions,
   * errata, retractions, comments. `core` results only. The preprint links are
   * read through {@link epmcVersionLinks}, the notices that qualify the record
   * through {@link epmcNotices}. Every recorded list was an array,
   * one-entry lists included; a bare entry object is accepted as one entry, the
   * way `resultList.result` is.
   */
  commentCorrectionList: nullAsAbsent(
    z.looseObject({
      commentCorrection: nullAsAbsent(
        z.union([z.array(EuropePmcCommentCorrectionSchema), EuropePmcCommentCorrectionSchema]),
      ),
    }),
  ),
  doi: nullAsAbsent(z.string()),
  /** ISO date (YYYY-MM-DD) of publication where known. */
  firstPublicationDate: nullAsAbsent(z.string()),
  /**
   * The ids Europe PMC serves full text under: the PMCID for a `MED` or `PMC`
   * record, the record's own accession for a `PPR` preprint. Present on every
   * open-access record and on some outside the open-access subset, so it is
   * not an availability signal on its own — see {@link epmcFullTextId}.
   */
  fullTextIdList: nullAsAbsent(z.looseObject({ fullTextId: nullAsAbsent(z.array(z.string())) })),
  /** `Y` on an NCBI Bookshelf record, a chapter or a whole book, on both result types; else `N`. */
  hasBook: nullAsAbsent(z.string()),
  /** `Y` or `N`. */
  isOpenAccess: nullAsAbsent(z.string()),
  /** The journal block of a `core` result, which carries no `journalTitle`. Read through {@link epmcJournal}. */
  journalInfo: nullAsAbsent(
    z.looseObject({
      journal: nullAsAbsent(
        z.looseObject({
          medlineAbbreviation: nullAsAbsent(z.string()),
          title: nullAsAbsent(z.string()),
        }),
      ),
    }),
  ),
  /** The journal name of a `lite` result; `core` results carry `journalInfo` instead. Read through {@link epmcJournal}. */
  journalTitle: nullAsAbsent(z.string()),
  /** Europe PMC's license string for the record (`cc by`, `cc0`, …). `core` results only; independent of `isOpenAccess`. */
  license: nullAsAbsent(z.string()),
  pmcid: nullAsAbsent(z.string()),
  pmid: nullAsAbsent(z.string()),
  pubYear: nullAsAbsent(z.string()),
  title: nullAsAbsent(z.string()),
});

/** Single record from a Europe PMC search response. */
export type EuropePmcSearchHit = z.infer<typeof EuropePmcSearchHitSchema>;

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
 * The id to request a hit's `bookXML` under, or `undefined` when the hit is not
 * an NCBI Bookshelf record Europe PMC marks open access. The id is the record's
 * own: a PMID, or the `NBK` accession of a record with none. A record that
 * lists a `fullTextIdList` id keeps to its `fullTextXML`. Outside the
 * open-access subset the endpoint answers HTTP 500, the same body an outage
 * draws, so such a record is never requested. (#382)
 */
export function epmcBookId(hit: EuropePmcSearchHit): string | undefined {
  return hit.hasBook === 'Y' && hit.isOpenAccess === 'Y' && !epmcFullTextId(hit)
    ? hit.id
    : undefined;
}

/** The NCBI Bookshelf page of a `hasBook` hit; `undefined` on any other record. (#382) */
export function epmcBookshelfUrl(hit: EuropePmcSearchHit): string | undefined {
  return hit.hasBook === 'Y' && hit.bookid
    ? `https://www.ncbi.nlm.nih.gov/books/${encodeURIComponent(hit.bookid)}/`
    : undefined;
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

/** One entry of a `core` record's `commentCorrectionList`. */
export type EuropePmcCommentCorrection = z.infer<typeof EuropePmcCommentCorrectionSchema>;

/** The `commentCorrectionList` entry types that link a preprint and its published version. */
export const EPMC_VERSION_LINK_TYPES = ['Preprint of', 'Preprint in'] as const;

/** A `versionLinks` entry as the tools return it. */
export interface EuropePmcVersionLink {
  /** The linked record's Europe PMC id — with `source`, a `pubmed_europepmc_fetch` address. */
  epmcId: string;
  note?: string;
  reference?: string;
  source: string;
  type: (typeof EPMC_VERSION_LINK_TYPES)[number];
}

const VERSION_LINK_TYPES: ReadonlySet<string> = new Set(EPMC_VERSION_LINK_TYPES);

/**
 * An entry's `reference` and `note` as display text, each only when it holds
 * any: Europe PMC breaks and indents a long `reference` (`"…communications.
 * \n    2026 Nov;844:154897"`), and the break collapses to one space.
 */
function entryText(entry: EuropePmcCommentCorrection): { note?: string; reference?: string } {
  const reference = entry.reference ? toDisplayText(entry.reference) : '';
  const note = entry.note ? toDisplayText(entry.note) : '';
  return { ...(reference && { reference }), ...(note && { note }) };
}

/**
 * The links between a preprint and its published version — the `Preprint of`
 * and `Preprint in` entries of a hit's `commentCorrectionList`, in Europe PMC's
 * order: `Preprint of` on a preprint, naming its published record; `Preprint in`
 * on a published record, naming a preprint of it. Not symmetric — a published
 * record's `Preprint in` names one preprint record even when several preprint
 * versions link to it. `reference` and `note` are display text. Every captured
 * list was an array, one-entry lists included; a bare entry object would read
 * as one entry, the way `resultList.result` is read. Empty for a `lite` result,
 * which carries no list. An entry with no `id` names no record to link to and
 * is left out; none of the 720 preprint links sampled on 2026-12-05 lacked one.
 * (#328)
 */
export function epmcVersionLinks(hit: EuropePmcSearchHit): EuropePmcVersionLink[] {
  return ensureArray(hit.commentCorrectionList?.commentCorrection)
    .filter(
      (
        entry,
      ): entry is EuropePmcCommentCorrection & { id: string } & Pick<
          EuropePmcVersionLink,
          'type'
        > => VERSION_LINK_TYPES.has(entry.type) && entry.id !== undefined,
    )
    .map((entry) => ({
      type: entry.type,
      source: entry.source,
      epmcId: entry.id,
      ...entryText(entry),
    }));
}

/** A `notices` entry as the tools return it: the `versionLinks` entry shape, `epmcId` optional. */
export interface EuropePmcNotice {
  /** The notice's Europe PMC id. Absent when Europe PMC links no record — `reference` then cites it. */
  epmcId?: string;
  note?: string;
  reference?: string;
  source: string;
  type: CitationNoticeType;
}

/**
 * The NCBI `RefType` each qualifying Europe PMC `type` names, keyed by the
 * spelling with whitespace removed and lower-cased. Europe PMC writes NCBI's
 * names split at their capitals (`Retraction in`, `Expression of concern in`,
 * and `Retractedand republished in`, its space missing), and the unsplit name
 * on records first indexed the same day; the key matches both, and any other
 * spacing or case of the five.
 */
const NOTICE_TYPE_BY_KEY: ReadonlyMap<string, CitationNoticeType> = new Map(
  CITATION_NOTICE_TYPES.map((type) => [type.toLowerCase(), type] as const),
);

/**
 * The retraction, erratum, and expression-of-concern notices that qualify a
 * hit — the `commentCorrectionList` entries whose type is one of the five
 * {@link CITATION_NOTICE_TYPES} the NCBI tools return as notices, in Europe
 * PMC's order, each under its NCBI name. A link pointing the other way
 * (`Retraction of`, `Erratum for`: this record is the notice), `Republished in`
 * (NCBI's `RepublishedIn`, outside the five), comments, updates, reprints, and
 * preprint links are not notices. An entry with no `id` still qualifies the
 * record and comes back without `epmcId`; its `reference` may be only a DOI.
 * `reference` and `note` are display text. Empty for a `lite` result, which
 * carries no list. (#333)
 */
export function epmcNotices(hit: EuropePmcSearchHit): EuropePmcNotice[] {
  return ensureArray(hit.commentCorrectionList?.commentCorrection).flatMap((entry) => {
    const type = NOTICE_TYPE_BY_KEY.get(entry.type.replace(/\s+/g, '').toLowerCase());
    if (!type) return [];
    return [
      {
        type,
        source: entry.source,
        ...(entry.id && { epmcId: entry.id }),
        ...entryText(entry),
      },
    ];
  });
}

/**
 * A Europe PMC JSON search body, parsed once at the service boundary. Every
 * top-level field is optional, so the two envelopes Europe PMC sends in place
 * of results reach the service's own classification intact: the `errMsg`
 * rejection (its `errCode` a number) and the intermittent `{ version }`-only
 * body. `errMsg` and `errCode` are read through a `typeof` check and relayed
 * as-is, so any value passes. `resultList.result` is an array on every recorded
 * body, a one-hit page included; a bare hit object is accepted as one hit.
 * `request.queryString` echoes the effective query, so callers can preview
 * what EPMC actually searched.
 */
export const EuropePmcSearchResponseSchema = z.looseObject({
  /** Structured error code on input rejection (e.g. empty query). */
  errCode: nullAsAbsent(z.unknown()),
  /** Structured error message on input rejection (e.g. empty query). */
  errMsg: nullAsAbsent(z.unknown()),
  /** Total matching records across all pages. */
  hitCount: nullAsAbsent(z.number()),
  /**
   * Cursor token for the next page. Absent when the first page holds every
   * hit, but present on the short last page of a cursor walk, where it leads
   * to an empty page.
   */
  nextCursorMark: nullAsAbsent(z.string()),
  /** The request as Europe PMC echoes it back. */
  request: nullAsAbsent(z.looseObject({ queryString: nullAsAbsent(z.string()) })),
  resultList: nullAsAbsent(
    z.looseObject({
      result: nullAsAbsent(z.union([z.array(EuropePmcSearchHitSchema), EuropePmcSearchHitSchema])),
    }),
  ),
});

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

/** Outcome of a fullTextXML or bookXML lookup. */
export type EuropePmcFullTextResult =
  | { kind: 'found'; xml: string; epmcId: string; source: string }
  | { kind: 'not-available'; reason: string };

/**
 * One record of the citations or references endpoint. Every field is optional:
 * a record without an `id` or a `source` is dropped by the reader and counted.
 * Europe PMC sends no `pmid` on these records — a `MED` record's `id` is the
 * PMID — and sends `pubYear` as a number, which is not read.
 */
const EuropePmcRelatedRecordSchema = z.looseObject({
  id: nullAsAbsent(z.string()),
  source: nullAsAbsent(z.string()),
  pmid: nullAsAbsent(z.string()),
});

/** Single record from the citations or references endpoint. */
export type EuropePmcRelatedRecord = z.infer<typeof EuropePmcRelatedRecordSchema>;

/**
 * A Europe PMC citations/references JSON body, parsed once at the service
 * boundary. An empty citations page carries `citationList: { citation: [] }`;
 * an empty references page carries no `referenceList`. `errMsg` (a `pageSize`
 * above 1000, under HTTP 200) and `errCode` are read through a `typeof` check
 * and relayed as-is, so any value passes.
 */
export const EuropePmcLinksResponseSchema = z.looseObject({
  citationList: nullAsAbsent(
    z.looseObject({
      citation: nullAsAbsent(
        z.union([z.array(EuropePmcRelatedRecordSchema), EuropePmcRelatedRecordSchema]),
      ),
    }),
  ),
  referenceList: nullAsAbsent(
    z.looseObject({
      reference: nullAsAbsent(
        z.union([z.array(EuropePmcRelatedRecordSchema), EuropePmcRelatedRecordSchema]),
      ),
    }),
  ),
  /** Structured error code on input rejection (e.g. `pageSize` above 1000). */
  errCode: nullAsAbsent(z.unknown()),
  /** Structured error message on input rejection, returned under HTTP 200. */
  errMsg: nullAsAbsent(z.unknown()),
  hitCount: nullAsAbsent(z.number()),
});

/** A parsed Europe PMC citations/references body. */
export type EuropePmcLinksResponse = z.infer<typeof EuropePmcLinksResponseSchema>;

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
