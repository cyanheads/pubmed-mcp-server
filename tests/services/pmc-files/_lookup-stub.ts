/**
 * @fileoverview Keeps the suites that run `pubmed_fetch_fulltext` off the network. The
 * tool looks up every article it returns in PMC's open-data bucket and absorbs a lookup
 * that fails, so a request that slipped past a stub would not fail a test by itself.
 * @module tests/services/pmc-files/_lookup-stub
 */

import { afterEach, beforeEach, expect, vi } from 'vitest';

import type { PmcFilesService } from '@/services/pmc-files/pmc-files-service.js';

/**
 * Answers every file lookup of the calling suite with `undefined`, what the bucket's
 * 404 reads as, until a test gives the returned mock another answer. The service is
 * imported in the hook, so a suite's own module mocks are in place before it loads.
 */
export function stubPmcFileLookup() {
  const lookup = vi.fn<PmcFilesService['lookup']>();
  beforeEach(async () => {
    const { getPmcFilesService } = await import('@/services/pmc-files/pmc-files-service.js');
    lookup.mockReset().mockResolvedValue(undefined);
    vi.spyOn(getPmcFilesService(), 'lookup').mockImplementation(lookup);
  });
  return lookup;
}

/**
 * Refuses every request the calling suite sends through global `fetch`, and fails the
 * test that sent it even when the code under test absorbed the refusal.
 */
export function refuseNetwork(): void {
  const refused: string[] = [];
  beforeEach(() => {
    vi.stubGlobal('fetch', async (input: string | URL | Request) => {
      const url = input instanceof Request ? input.url : String(input);
      refused.push(url);
      throw new Error(`unmocked fetch: ${url}`);
    });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    expect(refused.splice(0), 'requests no stub answered').toEqual([]);
  });
}
