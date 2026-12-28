/**
 * @fileoverview The `cited_by` list `pubmed_find_related` serves: NIH iCite's and
 * NCBI ELink's citing PMIDs merged into one list, newest first, held as unsigned
 * 32-bit integers so only the page a call returns becomes PMID strings; the
 * in-process cache that keeps a merged list for later pages, beside any related list a
 * `query` filtered (`_related-filter.ts`), bounded by the bytes its entries hold; and
 * the shared load that fills it once for concurrent calls.
 * @module src/mcp-server/tools/definitions/_cited-by
 */

import { BoundedCache } from '@cyanheads/mcp-ts-core/utils';

/** Largest value a merged list holds: PMIDs are stored as unsigned 32-bit integers. */
const MAX_STORED_PMID = 0xffff_ffff;

/**
 * Merges citing-PMID lists into one: each PMID once, `exclude` (the source
 * article) left out, ordered by PMID descending — newest first, as ELink lists
 * its own. A value that is not a PMID the list can hold is left out rather than
 * wrapped into a different number.
 */
export function mergeCitingLists(
  lists: readonly (readonly number[])[],
  exclude: number,
): Uint32Array {
  let total = 0;
  for (const list of lists) total += list.length;
  const all = new Uint32Array(total);
  let kept = 0;
  for (const list of lists) {
    for (const pmid of list) {
      if (pmid !== exclude && Number.isInteger(pmid) && pmid > 0 && pmid <= MAX_STORED_PMID) {
        all[kept++] = pmid;
      }
    }
  }
  // A typed array sorts numerically, ascending; equal PMIDs end up adjacent.
  const sorted = all.subarray(0, kept).sort();
  let unique = 0;
  let previous = -1;
  for (const pmid of sorted) {
    if (pmid !== previous) unique++;
    previous = pmid;
  }
  const merged = new Uint32Array(unique);
  let at = unique;
  previous = -1;
  for (const pmid of sorted) {
    if (pmid !== previous) merged[--at] = pmid;
    previous = pmid;
  }
  return merged;
}

/** The PMIDs at `[start, end)` of a provider's list, as PMID strings. */
export function pmidWindow(
  pmids: readonly string[] | Uint32Array,
  start: number,
  end: number,
): string[] {
  return pmids instanceof Uint32Array
    ? Array.from(pmids.subarray(start, end), String)
    : pmids.slice(start, end);
}

/** What a caller's `query` did to a related list, kept so every page of it says the same. */
export interface ListFilter {
  /** The notice sentences for how PubMed ran the query. */
  readonly notices: readonly string[];
  /** Related articles before the query was applied. */
  readonly unfilteredCount: number;
}

/**
 * A related list held in memory and the provider `source` a result built from it
 * reports: a merged `cited_by` list, or any list a `query` filtered.
 */
export interface CitingList {
  /** Present on a list a `query` filtered. */
  readonly filter?: ListFilter;
  /** Every PMID in the order served: newest (largest) first for `cited_by`. */
  readonly pmids: Uint32Array;
  /** `icite` when NIH iCite's list is merged in; `ncbi` when the list is ELink's alone. */
  readonly source: 'icite' | 'ncbi';
}

/**
 * Heap a cached list holds beside its PMIDs and its text — the list object and the
 * typed array's header — on top of the 200 bytes `BoundedCache` counts for every entry.
 * An entry with an empty list measured 237 bytes on Bun and 365 on Node, and the two
 * count 512, so a list of no citers still costs room and an unbounded number of them
 * cannot pile up.
 */
const LIST_OVERHEAD_BYTES = 312;

/** Most bytes one character of a held string takes: strings are stored as UTF-16 at widest. */
const BYTES_PER_CHAR = 2;

/**
 * The bytes a list counts beside its key's, which `BoundedCache` counts itself. A
 * filtered list's notices quote the caller's query, so they have no fixed length.
 */
function listBytes(list: CitingList): number {
  let chars = 0;
  for (const notice of list.filter?.notices ?? []) chars += notice.length;
  return list.pmids.byteLength + LIST_OVERHEAD_BYTES + chars * BYTES_PER_CHAR;
}

/**
 * Bytes the cache may hold: room for about fourteen lists the size of the most
 * cited PubMed record's (289,556 citers, 1,158,224 bytes), or thousands of typical
 * ones.
 */
export const CITED_BY_CACHE_MAX_BYTES = 16 * 1024 * 1024;

/** How long a list serves later pages of the same request. ELink's links change daily. */
export const CITED_BY_CACHE_TTL_MS = 60 * 60 * 1000;

/**
 * A cache of lists by key — a merged `cited_by` list by its source PMID, a filtered
 * list by `filteredListKey` — held for `ttlMs` and bounded by the bytes they hold
 * (`maxBytes`, counted by {@link listBytes}): the least recently used lists are evicted
 * to make room, and a list larger than the whole bound is not cached at all.
 */
export function createListCache(maxBytes: number, ttlMs: number): BoundedCache<CitingList> {
  return new BoundedCache({ name: 'related-lists', maxBytes, ttlMs, sizeOf: listBytes });
}

/** One of the two `cited_by` sources that did not answer, as the provider chain records it. */
export interface CitedByAttempt {
  readonly message: string;
  readonly provider: 'icite' | 'ncbi';
  readonly reason: string;
  /** Whether a later call can clear the failure. */
  readonly retryable: boolean;
}

/** What one load of a `cited_by` list produced. */
export interface CitedByLoad {
  /** The sources that did not answer, when neither could serve a list. */
  readonly attempts: readonly CitedByAttempt[];
  /** The list served, absent when neither source could serve one. */
  readonly list: CitingList | undefined;
  /** Notice sentences for a list one of the two sources could not complete. */
  readonly notes: readonly string[];
}

/** A load in progress, with the calls waiting on it. */
interface Flight<T> {
  readonly controller: AbortController;
  readonly promise: Promise<T>;
  waiters: number;
}

/**
 * `promise`, or a rejection with `signal`'s reason as soon as `signal` aborts,
 * whichever comes first.
 */
function untilAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

/**
 * Concurrent loads of one key, run once. The load runs under an abort of its own,
 * and each call waits on it under its own signal: a call that is cancelled stops
 * waiting and rejects with its own abort reason while the load runs on for the
 * others. Only when every waiting call has been cancelled is the load aborted, and
 * the next call for the key starts a new one.
 *
 * `BoundedCache.getOrLoad` shares a load the same way and caches what it resolves to.
 * This one is for a load whose result says more than the list a later page may be
 * served: a {@link CitedByLoad} also names the source that did not answer.
 */
export class SingleFlight<T> {
  readonly #flights = new Map<string, Flight<T>>();

  async run(key: string, start: (signal: AbortSignal) => Promise<T>, signal: AbortSignal) {
    signal.throwIfAborted();
    const flight = this.#flights.get(key) ?? this.#start(key, start);
    flight.waiters += 1;
    try {
      return await untilAborted(flight.promise, signal);
    } finally {
      flight.waiters -= 1;
      if (flight.waiters === 0 && signal.aborted) {
        this.#forget(key, flight);
        flight.controller.abort(signal.reason);
      }
    }
  }

  #start(key: string, start: (signal: AbortSignal) => Promise<T>): Flight<T> {
    const controller = new AbortController();
    const flight: Flight<T> = { controller, promise: start(controller.signal), waiters: 0 };
    this.#flights.set(key, flight);
    // The waiters read the outcome from `promise` itself; this only clears the slot.
    const settled = () => this.#forget(key, flight);
    flight.promise.then(settled, settled);
    return flight;
  }

  #forget(key: string, flight: Flight<T>): void {
    if (this.#flights.get(key) === flight) this.#flights.delete(key);
  }
}

/** The merged `cited_by` lists and the filtered lists this process keeps for later pages. */
export const citedByCache = createListCache(CITED_BY_CACHE_MAX_BYTES, CITED_BY_CACHE_TTL_MS);

/** The `cited_by` loads in progress, by source PMID. */
export const citedByFlights = new SingleFlight<CitedByLoad>();
