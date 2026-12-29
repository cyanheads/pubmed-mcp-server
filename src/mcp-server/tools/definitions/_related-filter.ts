/**
 * @fileoverview The `query` filter of `pubmed_find_related`: which articles of a related
 * list a PubMed query also matches, in the list's own order (#370). ESearch answers it
 * in two steps, neither using the history server:
 *
 * 1. The query alone. With at most {@link PUBMED_WINDOW} matches, ESearch lists every
 *    one and the list is intersected here, so one request filters a list of any size.
 *    It also settles what PubMed made of the query: one it ignores whole (`AND`, `*`)
 *    matches nothing here, where it would match every PMID in step 2.
 * 2. Past that, `(query) AND <pmids>[uid]` for each chunk of the list. The PMIDs come
 *    last because PubMed drops unmatched parentheses and reads operators left to right:
 *    in front, `review[pt]) OR (crispr[ti]` would close the group and escape the list.
 *    A query with a field tag after its own parentheses goes without the outer ones,
 *    which would turn the tag off; reading left to right, PubMed still applies the AND
 *    to all of it.
 * @module src/mcp-server/tools/definitions/_related-filter
 */

import { serializationError } from '@cyanheads/mcp-ts-core/errors';
import type { CallDeadline } from '@/services/call-deadline.js';
import { getNcbiService } from '@/services/ncbi/ncbi-service.js';
import type { ESearchResult } from '@/services/ncbi/types.js';
import { PUBMED_WINDOW, queryNotices } from './_pubmed-query.js';
import { tagsParentheses } from './_query-terms.js';

/**
 * Chunk requests one filter keeps in flight. Every NCBI call shares one paced queue, so
 * a list of many chunks takes its turns there a few at a time instead of all at once.
 */
const CHUNKS_IN_FLIGHT = 4;

/** The signal and deadline a filter's requests run under. */
interface FilterOptions {
  readonly deadline: CallDeadline;
  readonly signal: AbortSignal;
}

/** The key a filtered list is cached and shared under; `query` as it is sent to PubMed. */
export function filteredListKey(relationship: string, pmid: string, query: string): string {
  return `${relationship} ${pmid} ${query}`;
}

/** Every PMID `result` matched. An answer listing fewer than it counted is rejected. */
function allMatches(result: ESearchResult): ReadonlySet<number> {
  if (result.idList.length !== result.count) {
    throw serializationError(
      `NCBI ESearch counted ${result.count} matches but listed ${result.idList.length}.`,
      { reason: 'ncbi_invalid_response', endpoint: 'esearch' },
    );
  }
  return new Set(result.idList.map(Number));
}

/** The PMIDs of `chunk` that `query` matches, in its order. */
async function filterChunk(
  chunk: Uint32Array,
  query: string,
  options: FilterOptions,
): Promise<Uint32Array> {
  const grouped = tagsParentheses(query) ? query : `(${query})`;
  const matches = allMatches(
    await getNcbiService().eSearch(
      { db: 'pubmed', term: `${grouped} AND ${chunk.join(',')}[uid]`, retmax: PUBMED_WINDOW },
      options,
    ),
  );
  const listed = new Set(chunk);
  for (const pmid of matches) {
    if (!listed.has(pmid)) {
      throw serializationError(
        `NCBI ESearch matched PMID ${pmid}, which is not among the ${chunk.length} PMIDs it was asked to filter.`,
        { reason: 'ncbi_invalid_response', endpoint: 'esearch' },
      );
    }
  }
  return chunk.filter((pmid) => matches.has(pmid));
}

/**
 * The PMIDs of `list` that `query` matches, in its order, a chunk at a time with
 * {@link CHUNKS_IN_FLIGHT} in flight. The first failure aborts the rest and is what
 * rejects, so a partial list is never returned.
 */
async function filterInChunks(
  list: Uint32Array,
  query: string,
  { deadline, signal }: FilterOptions,
): Promise<Uint32Array> {
  const chunks = Array.from({ length: Math.ceil(list.length / PUBMED_WINDOW) }, (_, i) =>
    list.subarray(i * PUBMED_WINDOW, (i + 1) * PUBMED_WINDOW),
  );
  const kept: Uint32Array[] = [];
  const failed = new AbortController();
  const options = { deadline, signal: AbortSignal.any([signal, failed.signal]) };
  // One iterator for every worker, so each chunk is taken once.
  const pending = chunks.entries();
  const work = async () => {
    try {
      for (const [index, chunk] of pending) kept[index] = await filterChunk(chunk, query, options);
    } catch (error: unknown) {
      failed.abort(error);
      throw error;
    }
  };
  await Promise.all(Array.from({ length: CHUNKS_IN_FLIGHT }, work));
  return Uint32Array.from(kept.flatMap((chunk) => [...chunk]));
}

/**
 * The PMIDs of a non-empty related list that `query` also matches, in the list's order,
 * with the notice sentences for how PubMed ran the query. `query` is sent as given: it
 * carries a search term and no formatting tags. Rejects with the NCBI service's own
 * failure when a request fails, is refused, or outlasts `deadline`, and as
 * `ncbi_invalid_response` for an answer that cannot be a filter of the list.
 */
export async function filterByQuery(
  pmids: readonly string[] | Uint32Array,
  query: string,
  options: FilterOptions,
): Promise<{ notices: string[]; pmids: Uint32Array }> {
  const list = pmids instanceof Uint32Array ? pmids : Uint32Array.from(pmids, Number);
  const alone = await getNcbiService().eSearch(
    { db: 'pubmed', term: query, retmax: PUBMED_WINDOW },
    options,
  );
  const { notices } = queryNotices(alone, { query });
  if (alone.count > PUBMED_WINDOW) {
    return { notices, pmids: await filterInChunks(list, query, options) };
  }
  const matches = allMatches(alone);
  return { notices, pmids: list.filter((pmid) => matches.has(pmid)) };
}
