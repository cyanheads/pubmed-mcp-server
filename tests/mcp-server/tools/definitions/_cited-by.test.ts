/**
 * @fileoverview Tests for the `cited_by` list helpers behind `pubmed_find_related`
 * (#339): the merge of NIH iCite's and NCBI ELink's citing PMIDs into one list,
 * newest first; the page a call returns as PMID strings; the cache bounded by the
 * bytes its lists hold, with its expiry and least-recently-used eviction; and the
 * shared load that one caller's cancellation never fails for another.
 * @module tests/mcp-server/tools/definitions/_cited-by.test
 */

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  CITED_BY_CACHE_MAX_BYTES,
  CITED_BY_CACHE_TTL_MS,
  type CitingList,
  createListCache,
  mergeCitingLists,
  pmidWindow,
  SingleFlight,
} from '@/mcp-server/tools/definitions/_cited-by.js';

describe('mergeCitingLists', () => {
  /** Part of 32450107's live lists: ELink's in its descending order, iCite's in its own. */
  const ELINK = [42986446, 42662508, 41867879, 33283178, 33280011];
  const ICITE = [36463213, 32754147, 42662508, 35598114, 41867879];

  it('lists each PMID of both lists once, in descending PMID order', () => {
    expect([...mergeCitingLists([ICITE, ELINK], 32450107)]).toEqual([
      42986446, 42662508, 41867879, 36463213, 35598114, 33283178, 33280011, 32754147,
    ]);
  });

  it('leaves the source PMID out, from either list', () => {
    const merged = mergeCitingLists(
      [
        [32450107, ...ICITE],
        [...ELINK, 32450107],
      ],
      32450107,
    );
    expect(merged).not.toContain(32450107);
    expect(merged).toHaveLength(8);
  });

  it('collapses a PMID repeated within one list', () => {
    expect([...mergeCitingLists([[5, 9, 5, 9, 1]], 0)]).toEqual([9, 5, 1]);
  });

  it('returns a list sized to its PMIDs, four bytes each', () => {
    const merged = mergeCitingLists([ICITE, ELINK], 32450107);
    expect(merged).toBeInstanceOf(Uint32Array);
    expect(merged.byteLength).toBe(8 * 4);
  });

  it.each([
    [[], []],
    [[[], []], []],
    [[[7]], [7]],
  ] as const)('merges %j to %j', (lists, expected) => {
    expect([...mergeCitingLists(lists, 0)]).toEqual(expected);
  });

  it('leaves out a value that is not a PMID, never wrapping it into another number', () => {
    // 2^32 + 1 would wrap to 1 in an unsigned 32-bit array.
    const merged = mergeCitingLists([[3, 0, -4, 2.5, Number.NaN, 4_294_967_297, 4_294_967_295]], 0);
    expect([...merged]).toEqual([4_294_967_295, 3]);
  });
});

describe('pmidWindow', () => {
  const merged = new Uint32Array([43074026, 42986446, 4]);

  it('returns the window of a merged list as PMID strings', () => {
    expect(pmidWindow(merged, 1, 3)).toEqual(['42986446', '4']);
  });

  it('returns no PMIDs for a window past the end', () => {
    expect(pmidWindow(merged, 3, 13)).toEqual([]);
  });

  it('slices a list of strings as it is', () => {
    expect(pmidWindow(['333', '444', '555'], 1, 2)).toEqual(['444']);
  });
});

describe('createListCache', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  /** What an entry counts beside its PMIDs and its text, the cache's own share included. */
  const CACHE_ENTRY_OVERHEAD_BYTES = 512;

  /** A list of `count` PMIDs: `count * 4` bytes, plus the entry overhead. */
  const listOf = (count: number, source: CitingList['source'] = 'icite'): CitingList => ({
    pmids: new Uint32Array(Array.from({ length: count }, (_, i) => count - i)),
    source,
  });
  /** Its bytes under a one-character key, which counts two. */
  const entryBytes = (count: number) => count * 4 + CACHE_ENTRY_OVERHEAD_BYTES + 2;

  it('returns the list cached for a PMID, and nothing for one never cached', () => {
    const cache = createListCache(1_000_000, 60_000);
    const list = listOf(3, 'ncbi');
    cache.set('14907713', list);
    expect(cache.get('14907713')).toBe(list);
    expect(cache.get('32450107')).toBeUndefined();
  });

  it('serves a list until it expires, then drops it', () => {
    vi.useFakeTimers({ toFake: ['Date'], now: 0 });
    const cache = createListCache(1_000_000, 60_000);
    cache.set('1', listOf(3));
    vi.setSystemTime(59_999);
    expect(cache.get('1')).toBeDefined();
    vi.setSystemTime(60_000);
    expect(cache.get('1')).toBeUndefined();
  });

  it('frees an expired list’s bytes for the lists after it', () => {
    vi.useFakeTimers({ toFake: ['Date'], now: 0 });
    const cache = createListCache(entryBytes(100) * 2, 60_000);
    cache.set('1', listOf(100));
    vi.setSystemTime(30_000);
    cache.set('2', listOf(100));
    vi.setSystemTime(60_000);
    expect(cache.get('1')).toBeUndefined();
    cache.set('3', listOf(100));
    // '1' freed its room, so '2' was not evicted for '3'.
    expect(cache.get('2')).toBeDefined();
    expect(cache.get('3')).toBeDefined();
  });

  it('evicts the least recently used list when a new one would pass the byte bound', () => {
    const cache = createListCache(entryBytes(100) * 2, 60_000);
    cache.set('1', listOf(100));
    cache.set('2', listOf(100));
    cache.set('3', listOf(100));
    expect(cache.get('1')).toBeUndefined();
    expect(cache.get('2')).toBeDefined();
    expect(cache.get('3')).toBeDefined();
  });

  it('counts a read as a use, so the list read last outlives one read before it', () => {
    const cache = createListCache(entryBytes(100) * 2, 60_000);
    cache.set('1', listOf(100));
    cache.set('2', listOf(100));
    cache.get('1');
    cache.set('3', listOf(100));
    expect(cache.get('2')).toBeUndefined();
    expect(cache.get('1')).toBeDefined();
  });

  it('evicts as many lists as a large one needs', () => {
    const cache = createListCache(entryBytes(100) * 3, 60_000);
    for (const pmid of ['1', '2', '3']) cache.set(pmid, listOf(100));
    cache.set('4', listOf(250));
    expect(['1', '2', '3'].map((pmid) => cache.get(pmid) !== undefined)).toEqual([
      false,
      false,
      true,
    ]);
    expect(cache.get('4')).toBeDefined();
  });

  it('serves no list larger than the whole bound from the cache, and evicts nothing for it', () => {
    const cache = createListCache(entryBytes(100), 60_000);
    cache.set('1', listOf(100));
    cache.set('2', listOf(101));
    expect(cache.get('2')).toBeUndefined();
    expect(cache.get('1')).toBeDefined();
  });

  it('caches a list exactly the size of the bound', () => {
    const cache = createListCache(entryBytes(100), 60_000);
    cache.set('1', listOf(100));
    expect(cache.get('1')).toBeDefined();
  });

  it('counts the entry overhead, so lists of no citers still fill the bound', () => {
    const cache = createListCache(CACHE_ENTRY_OVERHEAD_BYTES * 2, 60_000);
    for (const pmid of ['1', '2', '3']) cache.set(pmid, listOf(0));
    expect(cache.get('1')).toBeUndefined();
    expect(cache.get('3')).toBeDefined();
  });

  it('counts a replaced list once, not beside the list it replaced', () => {
    const cache = createListCache(entryBytes(100) * 2, 60_000);
    cache.set('1', listOf(100));
    cache.set('1', listOf(100, 'ncbi'));
    cache.set('2', listOf(100));
    expect(cache.get('1')?.source).toBe('ncbi');
    expect(cache.get('2')).toBeDefined();
  });

  /**
   * A filtered list's key holds the caller's query and its notices quote it (#370), so a
   * fixed count per entry would let long queries of few matches pass the bound.
   */
  it.each([
    ['key', (n: number) => ({ key: 'q'.repeat(n), notices: [] })],
    ['notices', (n: number) => ({ key: 'q', notices: ['n'.repeat(n - 1), 'n'] })],
  ])('counts the characters of a filtered list’s %s against the bound', (_label, entry) => {
    const filtered = (n: number) => {
      const { key, notices } = entry(n);
      return { key, list: { ...listOf(0), filter: { notices, unfilteredCount: 615 } } };
    };
    const { key, list } = filtered(10_000);
    // 10,000 characters at two bytes each, whichever string holds them.
    const roomy = createListCache(CACHE_ENTRY_OVERHEAD_BYTES + 20_002, 60_000);
    roomy.set(key, list);
    expect(roomy.get(key)).toBe(list);
    const tight = createListCache(CACHE_ENTRY_OVERHEAD_BYTES + 19_999, 60_000);
    tight.set(key, list);
    expect(tight.get(key)).toBeUndefined();
  });

  it('holds the 14907713 union, the largest known citing list, in its default bound', () => {
    expect(entryBytes(289_556)).toBeLessThan(CITED_BY_CACHE_MAX_BYTES / 10);
    expect(CITED_BY_CACHE_TTL_MS).toBe(3_600_000);
  });
});

describe('SingleFlight', () => {
  /** A promise and the functions that settle it. */
  const deferred = <T>() => {
    let resolve!: (value: T) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  };

  /** A load that settles when the test says so, recording the signal it ran under. */
  const controlledLoad = () => {
    const pending = deferred<string>();
    const signals: AbortSignal[] = [];
    const start = vi.fn((signal: AbortSignal) => {
      signals.push(signal);
      return pending.promise;
    });
    return { pending, signals, start };
  };

  it('runs one load for concurrent calls with the same key, and hands each its result', async () => {
    const flights = new SingleFlight<string>();
    const { pending, start } = controlledLoad();
    const a = flights.run('1', start, new AbortController().signal);
    const b = flights.run('1', start, new AbortController().signal);
    pending.resolve('list');
    await expect(Promise.all([a, b])).resolves.toEqual(['list', 'list']);
    expect(start).toHaveBeenCalledOnce();
  });

  it('runs a load per key', async () => {
    const flights = new SingleFlight<string>();
    const start = vi.fn(async (_signal: AbortSignal) => 'list');
    await Promise.all([
      flights.run('1', start, new AbortController().signal),
      flights.run('2', start, new AbortController().signal),
    ]);
    expect(start).toHaveBeenCalledTimes(2);
  });

  it('starts a new load once the last one has settled', async () => {
    const flights = new SingleFlight<string>();
    const start = vi.fn(async (_signal: AbortSignal) => 'list');
    await flights.run('1', start, new AbortController().signal);
    await flights.run('1', start, new AbortController().signal);
    expect(start).toHaveBeenCalledTimes(2);
  });

  it('hands every waiting call the load’s failure', async () => {
    const flights = new SingleFlight<string>();
    const { pending, start } = controlledLoad();
    const failure = new Error('both sources down');
    const a = flights.run('1', start, new AbortController().signal);
    const b = flights.run('1', start, new AbortController().signal);
    pending.reject(failure);
    await expect(a).rejects.toBe(failure);
    await expect(b).rejects.toBe(failure);
  });

  it('rejects a cancelled call with its own reason while the load runs on for another call', async () => {
    const flights = new SingleFlight<string>();
    const { pending, signals, start } = controlledLoad();
    const cancelled = new AbortController();
    const reason = new DOMException('The caller cancelled the request.', 'AbortError');
    const a = flights.run('1', start, cancelled.signal);
    const b = flights.run('1', start, new AbortController().signal);

    cancelled.abort(reason);
    await expect(a).rejects.toBe(reason);
    expect(signals[0]?.aborted).toBe(false);

    pending.resolve('list');
    await expect(b).resolves.toBe('list');
    expect(start).toHaveBeenCalledOnce();
  });

  it('aborts the load when every waiting call is cancelled, and starts a new one for the next call', async () => {
    const flights = new SingleFlight<string>();
    const first = controlledLoad();
    const one = new AbortController();
    const two = new AbortController();
    const a = flights.run('1', first.start, one.signal);
    const b = flights.run('1', first.start, two.signal);

    one.abort(new Error('one'));
    await expect(a).rejects.toThrow('one');
    expect(first.signals[0]?.aborted).toBe(false);
    two.abort(new Error('two'));
    await expect(b).rejects.toThrow('two');
    expect(first.signals[0]?.aborted).toBe(true);

    const second = vi.fn(async (_signal: AbortSignal) => 'fresh');
    await expect(flights.run('1', second, new AbortController().signal)).resolves.toBe('fresh');
    expect(second).toHaveBeenCalledOnce();
  });

  it('aborts the load when its only caller is cancelled before the load got past its start', async () => {
    const flights = new SingleFlight<string>();
    const controller = new AbortController();
    const reason = new DOMException('The caller cancelled the request.', 'AbortError');
    let loadSignal: AbortSignal | undefined;
    const call = flights.run(
      '1',
      (signal) => {
        loadSignal = signal;
        controller.abort(reason);
        return new Promise<string>(() => {});
      },
      controller.signal,
    );
    await expect(call).rejects.toBe(reason);
    expect(loadSignal?.aborted).toBe(true);
  });

  it('starts no load for a call cancelled before it asked', async () => {
    const flights = new SingleFlight<string>();
    const controller = new AbortController();
    const reason = new DOMException('The caller cancelled the request.', 'AbortError');
    controller.abort(reason);
    const start = vi.fn(async (_signal: AbortSignal) => 'list');
    await expect(flights.run('1', start, controller.signal)).rejects.toBe(reason);
    expect(start).not.toHaveBeenCalled();
  });
});
