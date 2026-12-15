/**
 * @fileoverview The `cited_by` list `pubmed_find_related` serves: NIH iCite's and
 * NCBI ELink's citing PMIDs merged into one list, newest first, held as unsigned
 * 32-bit integers so only the page a call returns becomes PMID strings; the
 * in-process cache that keeps a merged list for later pages, bounded by the bytes
 * its lists hold; and the shared load that fills it once for concurrent calls.
 * @module src/mcp-server/tools/definitions/_cited-by
 */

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

/** A merged `cited_by` list and the provider `source` a result built from it reports. */
export interface CitingList {
  /** Every citing PMID once, newest (largest) first. */
  readonly pmids: Uint32Array;
  /** `icite` when NIH iCite's list is merged in; `ncbi` when the list is ELink's alone. */
  readonly source: 'icite' | 'ncbi';
}

/** One cached list with the bytes it counts against the bound and its expiry (`Date.now()`). */
interface CachedList {
  readonly expiresAt: number;
  readonly list: CitingList;
  readonly sizeBytes: number;
}

/**
 * Heap one cache entry holds beside its list's own bytes — the map slot, its key,
 * the entry and list objects, and the typed array's header — measured at 237 bytes
 * on Bun and 365 on Node for an empty list, and counted with margin, so a list of no
 * citers still costs room and an unbounded number of them cannot pile up.
 */
export const CACHE_ENTRY_OVERHEAD_BYTES = 512;

/**
 * Bytes the cache may hold: room for about fourteen lists the size of the most
 * cited PubMed record's (289,556 citers, 1,158,224 bytes), or thousands of typical
 * ones.
 */
export const CITED_BY_CACHE_MAX_BYTES = 16 * 1024 * 1024;

/** How long a merged list serves later pages of the same PMID. ELink's links change daily. */
export const CITED_BY_CACHE_TTL_MS = 60 * 60 * 1000;

/**
 * Merged lists by source PMID, held for `ttlMs` and bounded by the bytes they hold
 * (`maxBytes`, each list's bytes plus {@link CACHE_ENTRY_OVERHEAD_BYTES}): the
 * least recently used lists are evicted to make room, and a list larger than the
 * whole bound is not cached at all.
 */
export class CitingListCache {
  readonly #entries = new Map<string, CachedList>();
  readonly #maxBytes: number;
  #sizeBytes = 0;
  readonly #ttlMs: number;

  constructor(maxBytes: number, ttlMs: number) {
    this.#maxBytes = maxBytes;
    this.#ttlMs = ttlMs;
  }

  /** The list cached for `pmid` while it is fresh, now the most recently used. */
  get(pmid: string): CitingList | undefined {
    const entry = this.#entries.get(pmid);
    if (!entry) return;
    this.#remove(pmid, entry);
    if (entry.expiresAt <= Date.now()) return;
    this.#entries.set(pmid, entry);
    this.#sizeBytes += entry.sizeBytes;
    return entry.list;
  }

  /** Caches `list` for `pmid`, replacing any list cached for it. */
  set(pmid: string, list: CitingList): void {
    const held = this.#entries.get(pmid);
    if (held) this.#remove(pmid, held);
    const sizeBytes = list.pmids.byteLength + CACHE_ENTRY_OVERHEAD_BYTES;
    if (sizeBytes > this.#maxBytes) return;
    for (const [key, entry] of this.#entries) {
      if (this.#sizeBytes + sizeBytes <= this.#maxBytes) break;
      this.#remove(key, entry);
    }
    this.#entries.set(pmid, { list, sizeBytes, expiresAt: Date.now() + this.#ttlMs });
    this.#sizeBytes += sizeBytes;
  }

  #remove(pmid: string, entry: CachedList): void {
    this.#entries.delete(pmid);
    this.#sizeBytes -= entry.sizeBytes;
  }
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

/** The merged `cited_by` lists this process keeps for later pages. */
export const citedByCache = new CitingListCache(CITED_BY_CACHE_MAX_BYTES, CITED_BY_CACHE_TTL_MS);

/** The `cited_by` loads in progress, by source PMID. */
export const citedByFlights = new SingleFlight<CitedByLoad>();
