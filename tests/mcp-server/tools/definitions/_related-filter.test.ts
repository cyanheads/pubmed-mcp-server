/**
 * @fileoverview Tests for the `query` filter of `pubmed_find_related` (#370): one ESearch
 * and an in-memory intersection up to PubMed's 9,999-record window, then the list's
 * PMIDs in chunks after the query, a few in flight; the list's own order kept; an answer
 * that cannot be a filter of the list rejected; and one failure or cancellation ending
 * every request.
 * @module tests/mcp-server/tools/definitions/_related-filter.test
 */

import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { ESearchResult } from '@/services/ncbi/types.js';

type SearchParams = { db: string; retmax: number; term: string };
type SearchOptions = { deadline: { expiresAt: number; totalMs: number }; signal: AbortSignal };

const mockESearch =
  vi.fn<(params: SearchParams, options: SearchOptions) => Promise<ESearchResult>>();
vi.mock('@/services/ncbi/ncbi-service.js', () => ({
  getNcbiService: () => ({ eSearch: mockESearch }),
}));

const { filterByQuery, filteredListKey } = await import(
  '@/mcp-server/tools/definitions/_related-filter.js'
);

/** ESearch's answer matching `ids`, with `count` when it counts more or fewer than it lists. */
const answer = (ids: readonly (number | string)[], rest: Partial<ESearchResult> = {}) =>
  ({
    count: ids.length,
    idList: ids.map(String),
    queryTranslation: '',
    retmax: 9_999,
    retstart: 0,
    ...rest,
  }) satisfies ESearchResult;

/** A query matching more of PubMed than ESearch lists: 4,152,220 records, the first 9,999 served. */
const BROAD = answer(
  Array.from({ length: 9_999 }, (_, i) => 90_000_000 + i),
  { count: 4_152_220 },
);

/** `n` PMIDs, newest first. */
const newestFirst = (n: number) => Uint32Array.from({ length: n }, (_, i) => 40_000_000 - i);

/** The PMIDs of a chunk request's `(query) AND <pmids>[uid]` term. */
const chunkOf = (term: string) =>
  (/ AND ([\d,]+)\[uid\]$/.exec(term)?.[1] ?? '').split(',').map(Number);

const deadline = { expiresAt: Date.now() + 60_000, totalMs: 60_000 };
const options = (signal = new AbortController().signal) => ({ deadline, signal });

beforeEach(() => {
  mockESearch.mockReset();
});

describe('filterByQuery with at most 9,999 matches', () => {
  it('sends the query alone, once, and keeps the list’s order rather than ESearch’s', async () => {
    // `similar` neighbors of 31634902, in ELink's order, with a repeat.
    const list = ['31634902', '34265844', '30166441', '35177820', '30166441'];
    mockESearch.mockResolvedValue(answer([35177820, 30166441, 12345]));

    const { notices, pmids } = await filterByQuery(list, 'review[pt]', options());

    expect([...pmids]).toEqual([30166441, 35177820, 30166441]);
    expect(notices).toEqual([]);
    expect(mockESearch.mock.calls.map(([params]) => params)).toEqual([
      { db: 'pubmed', term: 'review[pt]', retmax: 9_999 },
    ]);
  });

  it('filters a list of any size with that one request, at exactly 9,999 matches too', async () => {
    const list = newestFirst(25_000);
    mockESearch.mockResolvedValue(answer([...list.subarray(15_001)]));

    const { pmids } = await filterByQuery(list, 'q', options());

    expect(pmids).toEqual(list.subarray(15_001));
    expect(mockESearch).toHaveBeenCalledOnce();
  });

  it('keeps nothing of a list for a query PubMed ignores whole, which matches nothing alone', async () => {
    mockESearch.mockResolvedValue(answer([], { queryTranslation: 'AND' }));

    expect((await filterByQuery(newestFirst(615), 'AND', options())).pmids).toHaveLength(0);
    expect(mockESearch).toHaveBeenCalledOnce();
  });

  it('rejects an answer that lists fewer PMIDs than it counted', async () => {
    mockESearch.mockResolvedValue(answer([40_000_000], { count: 2 }));

    await expect(filterByQuery(newestFirst(3), 'q', options())).rejects.toMatchObject({
      code: JsonRpcErrorCode.SerializationError,
      data: { reason: 'ncbi_invalid_response' },
    });
  });
});

describe('filterByQuery past 9,999 matches', () => {
  /** Answers the query alone with {@link BROAD}, then each chunk with `respond`. */
  const broadThen = (
    respond: (
      chunk: number[],
      options: SearchOptions,
      index: number,
    ) => Promise<ESearchResult> | ESearchResult,
  ) => {
    let index = 0;
    mockESearch.mockImplementation(async (params, opts) =>
      params.term.endsWith('[uid]') ? respond(chunkOf(params.term), opts, index++) : BROAD,
    );
  };
  const evens = (chunk: number[]) => chunk.filter((pmid) => pmid % 2 === 0);

  it('asks for the query with the list’s PMIDs last, so an unbalanced query cannot escape them', async () => {
    broadThen((chunk) => answer(evens(chunk)));

    const { pmids } = await filterByQuery(
      ['42986446', '42662509', '41867878'],
      'review[pt]) OR (crispr[ti]',
      options(),
    );

    expect([...pmids]).toEqual([42986446, 41867878]);
    expect(mockESearch.mock.calls[1]?.[0]).toEqual({
      db: 'pubmed',
      term: '(review[pt]) OR (crispr[ti]) AND 42986446,42662509,41867878[uid]',
      retmax: 9_999,
    });
  });

  // A second pair of parentheses turns a field tag after the first off: `heart failure` was
  // then searched in every field.
  it.each([
    ['(heart failure)[ti]', '(heart failure)[ti] AND 42986446[uid]'],
    ['gout OR (heart failure)[ti]', 'gout OR (heart failure)[ti] AND 42986446[uid]'],
    ['(gout OR heart failure)[ti]', '((gout OR heart failure)[ti]) AND 42986446[uid]'],
    ['(gout)[ti] OR (croup)[ti]', '((gout)[ti] OR (croup)[ti]) AND 42986446[uid]'],
  ])('keeps a field tag PubMed reads after the parentheses of %s', async (query, term) => {
    broadThen((chunk) => answer(chunk));
    await filterByQuery(['42986446'], query, options());
    expect(mockESearch.mock.calls[1]?.[0]?.term).toBe(term);
  });

  it.each([
    [1, [1]],
    [9_999, [9_999]],
    [10_000, [9_999, 1]],
    [25_000, [9_999, 9_999, 5_002]],
  ])('splits a list of %i PMIDs into chunks of %j', async (size, chunks) => {
    broadThen((chunk) => answer(chunk));
    const list = newestFirst(size);

    expect((await filterByQuery(list, 'q', options())).pmids).toEqual(list);
    expect(mockESearch.mock.calls.slice(1).map(([p]) => chunkOf(p.term).length)).toEqual(chunks);
  });

  it('keeps the list’s order when later chunks answer first, with at most four in flight', async () => {
    const list = newestFirst(99_990);
    const waiting: (() => void)[] = [];
    let inFlight = 0;
    let most = 0;
    broadThen(async (chunk) => {
      most = Math.max(most, ++inFlight);
      await new Promise<void>((resolve) => waiting.push(resolve));
      inFlight--;
      return answer(evens(chunk).reverse());
    });

    const filtered = filterByQuery(list, 'q', options());
    for (let answered = 0; answered < 10; answered++) {
      await vi.waitFor(() => expect(waiting.length).toBeGreaterThan(0));
      waiting.pop()?.();
    }

    expect((await filtered).pmids).toEqual(list.filter((pmid) => pmid % 2 === 0));
    expect(most).toBe(4);
    expect(mockESearch).toHaveBeenCalledTimes(11);
  });

  it.each([
    ['a PMID outside its chunk', (chunk: number[]) => answer([chunk[0] ?? 0, 7])],
    ['more matches than its chunk holds', () => ({ ...BROAD, count: 24_320 })],
    ['fewer PMIDs than it counted', (chunk: number[]) => answer(chunk.slice(1), { count: 3 })],
  ])('rejects a chunk answer with %s, never a partial list', async (_label, respond) => {
    broadThen(respond);

    await expect(filterByQuery(newestFirst(3), 'q', options())).rejects.toMatchObject({
      code: JsonRpcErrorCode.SerializationError,
      data: { reason: 'ncbi_invalid_response' },
    });
  });

  /** A chunk request still waiting on NCBI: it settles only when its signal aborts. */
  const untilAborted = (signal: AbortSignal) =>
    new Promise<ESearchResult>((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });

  it('rejects with the first chunk failure, aborts the chunks in flight, and starts no more', async () => {
    const failure = new McpError(JsonRpcErrorCode.Timeout, 'NCBI request deadline exceeded', {
      reason: 'ncbi_deadline_exceeded',
    });
    const signals: AbortSignal[] = [];
    broadThen((_chunk, { signal }, index) => {
      signals.push(signal);
      return index === 2 ? Promise.reject(failure) : untilAborted(signal);
    });

    await expect(filterByQuery(newestFirst(99_990), 'q', options())).rejects.toBe(failure);
    expect(signals.every((signal) => signal.aborted)).toBe(true);
    // The query alone, then the four chunks in flight when one failed.
    expect(mockESearch).toHaveBeenCalledTimes(5);
  });

  it('rejects with the caller’s own reason when the call is cancelled mid-chunk', async () => {
    const controller = new AbortController();
    const reason = new DOMException('The caller cancelled the request.', 'AbortError');
    broadThen((_chunk, { signal }) => untilAborted(signal));

    const filtered = filterByQuery(newestFirst(99_990), 'q', options(controller.signal));
    await vi.waitFor(() => expect(mockESearch).toHaveBeenCalledTimes(5));
    controller.abort(reason);

    await expect(filtered).rejects.toBe(reason);
    expect(mockESearch).toHaveBeenCalledTimes(5);
  });

  it('runs every request under the one deadline, and reads the notices from the query alone', async () => {
    broadThen((chunk) =>
      answer(chunk, { errorList: { PhraseNotFound: ['only the chunk reports this'] } }),
    );
    mockESearch.mockResolvedValueOnce({ ...BROAD, warningList: { FieldNotFound: ['zz'] } });

    const { notices } = await filterByQuery(newestFirst(20_000), 'crispr[zz]', options());

    expect(mockESearch.mock.calls.map(([, opts]) => opts.deadline)).toEqual(
      Array(4).fill(deadline),
    );
    expect(notices).toEqual([
      'PubMed did not recognize the field tag(s) `zz` and searched those terms as free text, so these results are not restricted by that field. Correct the tag or drop it.',
    ]);
  });
});

describe('filterByQuery with a word PubMed does not read (issue #377)', () => {
  // ESearch searches the operator as an author here, and reports nothing amiss. 2026-12-28.
  it('names the word, which ESearch’s own report does not', async () => {
    mockESearch.mockResolvedValue(
      answer([], { queryTranslation: '"review"[Publication Type] AND AND[Author]' }),
    );

    const { notices, pmids } = await filterByQuery(
      newestFirst(3),
      'review[pt] AND 王伟[au]',
      options(),
    );

    expect(pmids).toHaveLength(0);
    // This tool returns no `queryTranslation`, so the sentence points at none.
    expect(notices).toEqual([
      'PubMed drops letters that are neither Latin nor Greek, so it did not search for `王伟`. An operator or field tag beside such a word in `query` can act on something else: write it in Latin letters.',
    ]);
  });
});

describe('filteredListKey', () => {
  it('tells apart lists that differ in relationship, source, or query alone', () => {
    const keys = [
      filteredListKey('similar', '1', '2 q'),
      filteredListKey('cited_by', '1', '2 q'),
      filteredListKey('similar', '12', 'q'),
      filteredListKey('similar', '1', '2 Q'),
    ];
    expect(new Set(keys).size).toBe(4);
  });
});
