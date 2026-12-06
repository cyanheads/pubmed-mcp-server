/**
 * @fileoverview Types for the OpenAlex API, and the schemas its bodies are parsed
 * with. Covers the work lookup (PMID resolve), related/referenced works
 * resolution, and cited-by filter endpoints.
 *
 * See https://docs.openalex.org/api-entities/works for the full API.
 * We use three endpoints:
 *   - GET /works/pmid:{pmid}?select=id,related_works,referenced_works
 *   - GET /works?filter=openalex:{id}|{id}&select=id,ids  (batch PMID resolve)
 *   - GET /works?filter=cites:{id}&select=id,ids  (cited_by)
 *
 * @module src/services/openalex/types
 */

import { z } from '@cyanheads/mcp-ts-core';

import { nullAsAbsent } from '@/services/null-as-absent.js';

/** Base URL for the OpenAlex public API. */
export const OPENALEX_API_BASE = 'https://api.openalex.org';

/**
 * Rows OpenAlex serves per request. The documented `per_page` range is 1-100,
 * and basic paging is additionally bounded by `page × per_page ≤ 10,000` —
 * beyond that the API returns HTTP 400 and demands cursor paging.
 */
export const OPENALEX_MAX_PAGE_SIZE = 100;

/**
 * Values one `filter=openalex:W1|W2|…` OR-clause accepts. A 101st value is
 * rejected with HTTP 400 ("Maximum number of values exceeded"), so a caller
 * resolving a long ID list must split it into batches of this size.
 */
export const OPENALEX_MAX_FILTER_VALUES = 100;

/**
 * Upstream requests one service call may spend reaching the window — pages of
 * the `cites:` filter, or ID-resolution batches. Ten pages of 100 reach 1,000
 * upstream rows: past the 50-row `maxResults` ceiling at any realistic offset,
 * inside the `page × per_page ≤ 10,000` basic-paging limit, and ~3s of
 * sequential requests at the ~0.3s a page costs (~0.7s for a 100-ID batch).
 */
export const OPENALEX_MAX_UPSTREAM_REQUESTS = 10;

/**
 * The work a PMID resolves to (`select=id,related_works,referenced_works`),
 * parsed once at the service boundary. Declares only what the service reads;
 * every other key passes through. A sparse work carries empty lists in the
 * recorded bodies; a `null` list reads as absent, like an empty one.
 */
export const OpenAlexWorkSchema = z.looseObject({
  /** OpenAlex canonical ID, e.g. "https://openalex.org/W2960163646". */
  id: z.string(),
  /** IDs of related works (content-based similarity). */
  related_works: nullAsAbsent(z.array(z.string())),
  /** IDs of referenced works (this work's reference list). */
  referenced_works: nullAsAbsent(z.array(z.string())),
});

/** The work a PMID resolves to. */
export type OpenAlexWork = z.infer<typeof OpenAlexWorkSchema>;

/**
 * One row of a /works list (`select=id,ids`). `ids.pmid` is a PubMed URL,
 * absent for a record PubMed does not index (11 of 100 sampled cited-by rows) —
 * such a row is dropped and counted.
 */
const OpenAlexListedWorkSchema = z.looseObject({
  id: z.string(),
  ids: nullAsAbsent(z.looseObject({ pmid: nullAsAbsent(z.string()) })),
});

/** One row of a /works list. */
export type OpenAlexListedWork = z.infer<typeof OpenAlexListedWorkSchema>;

/**
 * A /works collection body, parsed once at the service boundary: optional
 * `results` rows and OpenAlex's own total in `meta.count`, the only `meta`
 * field read.
 */
export const OpenAlexWorksResponseSchema = z.looseObject({
  results: nullAsAbsent(z.array(OpenAlexListedWorkSchema)),
  meta: nullAsAbsent(z.looseObject({ count: nullAsAbsent(z.number()) })),
});

/**
 * Resolved PMID list returned by service methods. `pmids` is indexed in
 * PubMed-addressable rows only — upstream records with no PMID are dropped and
 * counted in `droppedNoPmid`, so a caller can disclose the gap between
 * OpenAlex's own totals and what it can actually return.
 */
export interface OpenAlexRelatedResult {
  /** Candidate rows fetched for this request that carry no PubMed PMID. */
  droppedNoPmid: number;
  pmids: string[];
  /** Paging/batching stopped at its cap before the requested window was covered. */
  reachCapped: boolean;
  /**
   * Exact PubMed-addressable count once the fetchable set is exhausted;
   * OpenAlex's own upstream count while rows remain unfetched.
   */
  totalCount: number;
}
