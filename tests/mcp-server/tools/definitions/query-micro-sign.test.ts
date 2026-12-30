/**
 * @fileoverview The micro sign and the Greek letter mu in a `query` (#396). PubMed drops
 * the sign from its index and from a search and reads the letter as `mu`, so a record
 * that prints one is missed by a search typed with the other. How each shape of query is
 * sent is tabled at `_micro-sign.test.ts`; these prove what `pubmed_search_articles` and
 * `pubmed_find_related` send, show, and say of it.
 * @module tests/mcp-server/tools/definitions/query-micro-sign.test
 */

import type { ContentBlock } from '@cyanheads/mcp-ts-core';
import { serviceUnavailable, validationError } from '@cyanheads/mcp-ts-core/errors';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { ESearchResult } from '@/services/ncbi/types.js';

import { textBlocks } from '../../../_helpers.js';

const eSearch = vi.fn<(params: { term: string }) => Promise<ESearchResult>>();
const eLink = vi.fn();
vi.mock('@/services/ncbi/ncbi-service.js', () => ({
  getNcbiService: () => ({
    eSearch,
    eLink,
    eSummary: () => Promise.resolve({ eSummaryResult: {} }),
  }),
}));

const { searchArticlesTool } = await import(
  '@/mcp-server/tools/definitions/search-articles.tool.js'
);
const { findRelatedTool } = await import('@/mcp-server/tools/definitions/find-related.tool.js');

/** The micro sign, U+00B5, and the Greek letter mu, U+03BC, which look the same. */
const MICRO = '\u00b5';
const MU = '\u03bc';
const spelledBoth = (tag = '') => `("10 ${MICRO}g/mL"${tag} OR "10 ${MU}g/mL"${tag})`;

interface Structured {
  appliedFilters?: Record<string, unknown>;
  effectiveQuery?: string;
  error?: { data: { reason: string } };
  notice?: string;
  query?: string;
  searchUrl?: string;
  totalCount?: number;
}

const surfaces = (result: Awaited<ReturnType<typeof runToolContract>>) => ({
  structured: result.structuredContent as unknown as Structured,
  text: textBlocks(result.content as ContentBlock[])
    .map((block) => block.text)
    .join('\n'),
});
const search = async (args: Record<string, unknown>) =>
  surfaces(await runToolContract(searchArticlesTool, { maxResults: 0, ...args } as never));
const terms = () => eSearch.mock.calls.map(([params]) => params.term);

const answer = (rest: Partial<ESearchResult> = {}): ESearchResult => ({
  count: 3,
  idList: ['1', '2', '3'],
  queryTranslation: '',
  retmax: 3,
  retstart: 0,
  ...rest,
});
const refused = () =>
  validationError('NCBI refused the query: the number of Boolean operators exceeds 2048.', {
    reason: 'ncbi_query_refused',
  });

/** The notice for `"10 µg/mL"[tiab]`, typed with `typed`. */
const bothNotice = (typed: string) =>
  `\`"10 ${typed}g/mL"[tiab]\` was searched with both the micro sign \`${MICRO}\`, which PubMed drops, and the Greek letter \`${MU}\`, which it reads as \`mu\`, so records that print \`10 g/mL\` match too; for the Greek letter alone, search \`"10 mug/mL"[tiab]\`.`;

beforeEach(() => {
  vi.clearAllMocks();
  eSearch.mockReset();
  eSearch.mockResolvedValue(answer());
});

describe('pubmed_search_articles: an amount in quotes is searched in both spellings (#396)', () => {
  it.each([
    ['the micro sign', MICRO],
    ['the Greek letter', MU],
  ])('typed with %s', async (_label, typed) => {
    const query = `"10 ${typed}g/mL"[tiab] AND 43243229[pmid]`;
    const { structured, text } = await search({ query });

    const term = `${spelledBoth('[tiab]')} AND 43243229[pmid]`;
    expect(terms()).toEqual([term]);
    expect(structured.effectiveQuery).toBe(term);
    expect(new URL(structured.searchUrl ?? '').searchParams.get('term')).toBe(term);
    expect(structured.query).toBe(query);
    expect(structured.notice).toBe(bothNotice(typed));
    expect(text).toContain(bothNotice(typed));
  });

  it('says nothing of a clause that matched nothing when its other spelling matched', async () => {
    // ESearch's answer to the pair, 2026-12-28: the Greek letter's phrase is in no title.
    eSearch.mockResolvedValue(
      answer({
        count: 2,
        queryTranslation: '"10 g/mL"[Title]',
        warningList: { QuotedPhraseNotFound: ['"10 mug/mL"[ti]'] },
      }),
    );
    const { structured } = await search({ query: `"10 ${MU}g/mL"[ti]` });

    expect(structured.totalCount).toBe(2);
    expect(structured.notice).toContain('was searched with both');
    expect(structured.notice).not.toContain('matched nothing');
  });

  it('names both clauses when neither spelling matched', async () => {
    eSearch.mockResolvedValue(
      answer({
        count: 0,
        idList: [],
        warningList: { QuotedPhraseNotFound: ['"77 g/mL zzq"[tiab]', '"77 mug/mL zzq"[tiab]'] },
      }),
    );
    const { structured } = await search({ query: `"77 ${MICRO}g/mL zzq"[tiab]` });

    expect(structured.notice).toContain(
      'PubMed matched nothing for `"77 g/mL zzq"[tiab]`, `"77 mug/mL zzq"[tiab]`, so those clauses contributed no results.',
    );
  });

  it('still reports the caller’s own clause that matched nothing beside such a pair', async () => {
    eSearch.mockResolvedValue(
      answer({
        warningList: { QuotedPhraseNotFound: ['"10 mug/mL"[ti]', '"zzqxw yyqzv"[ti]'] },
      }),
    );
    const { structured } = await search({
      query: `"10 ${MICRO}g/mL"[ti] OR "zzqxw yyqzv"[ti]`,
    });

    expect(structured.notice).toContain('PubMed matched nothing for `"zzqxw yyqzv"[ti]`, so');
    expect(structured.notice).not.toContain('`"10 mug/mL"[ti]`, `');
  });

  it('sends the Greek letter alone when PubMed refuses the longer query', async () => {
    eSearch.mockRejectedValueOnce(refused());
    const { structured } = await search({ query: `"10 ${MICRO}g/mL"[tiab]`, author: 'Smith J' });

    const greek = `"10 ${MU}g/mL"[tiab] AND Smith J[Author]`;
    expect(terms()).toEqual([`${spelledBoth('[tiab]')} AND Smith J[Author]`, greek]);
    expect(structured.effectiveQuery).toBe(greek);
    expect(structured.notice).toContain('was searched with the Greek letter');
    expect(structured.notice).not.toContain('with both');
  });

  it('fails as PubMed does when it refuses that too, and asks once about any other failure', async () => {
    eSearch.mockRejectedValue(refused());
    const twice = await search({ query: `"10 ${MICRO}g/mL"[tiab]` });
    expect(twice.structured.error?.data.reason).toBe('ncbi_query_refused');
    expect(eSearch).toHaveBeenCalledTimes(2);

    eSearch.mockReset();
    eSearch.mockRejectedValue(serviceUnavailable('down', { reason: 'ncbi_unreachable' }));
    const once = await search({ query: `"10 ${MICRO}g/mL"[tiab]` });
    expect(once.structured.error?.data.reason).toBe('ncbi_unreachable');
    expect(eSearch).toHaveBeenCalledOnce();
  });
});

describe('pubmed_search_articles: any other mu is searched as the Greek letter (#396)', () => {
  it.each([
    ['the micro sign', MICRO],
    ['the Greek letter', MU],
  ])('typed with %s, naming the search that finds the rest', async (_label, typed) => {
    const { structured, text } = await search({ query: `${typed}CT[tiab] AND bone` });

    expect(terms()).toEqual([`${MU}CT[tiab] AND bone`]);
    expect(structured.effectiveQuery).toBe(`${MU}CT[tiab] AND bone`);
    const notice = `\`${typed}CT[tiab]\` was searched with the Greek letter \`${MU}\`, which can miss records that print the micro sign \`${MICRO}\`, since PubMed indexes those without it; \`CT[tiab]\` finds them, among others.`;
    expect(structured.notice).toBe(notice);
    expect(text).toContain(notice);
  });

  // `2 g/kg` is a common dose of its own, so the micro sign would find mostly those (#403).
  it.each([
    ['the micro sign', MICRO],
    ['the Greek letter', MU],
  ])('a quoted dose per kg typed with %s included', async (_label, typed) => {
    const { structured, text } = await search({
      query: `"2 ${typed}g/kg"[tiab] AND mice[tiab]`,
    });

    const term = `"2 ${MU}g/kg"[tiab] AND mice[tiab]`;
    expect(terms()).toEqual([term]);
    expect(structured.effectiveQuery).toBe(term);
    const notice = `\`"2 ${typed}g/kg"[tiab]\` was searched with the Greek letter \`${MU}\`, which can miss records that print the micro sign \`${MICRO}\`, since PubMed indexes those without it; \`"2 g/kg"[tiab]\` finds them, among others.`;
    expect(structured.notice).toBe(notice);
    expect(text).toContain(notice);
  });

  it('sends a query that holds both characters as written, with no notice', async () => {
    const query = `(${MICRO}CT[tiab] OR ${MU}CT[tiab]) AND "10 ${MICRO}g/mL"`;
    const { structured } = await search({ query });

    expect(terms()).toEqual([query]);
    expect(structured.notice).toBeUndefined();
  });

  it('sends a filter with the Greek letter alone and no notice', async () => {
    const { structured } = await search({
      query: 'pain[tiab]',
      meshTerms: [`Receptors, Opioid, ${MICRO}`],
      journal: `10 ${MICRO}g/mL`,
    });

    expect(terms()).toEqual([
      `pain[tiab] AND "10 ${MU}g/mL"[Journal] AND ("Receptors, Opioid, ${MU}"[MeSH Terms])`,
    ]);
    expect(structured.notice).toBeUndefined();
  });

  it('sends a query with neither character as written, with no notice', async () => {
    const query = '"10 mug/mL"[tiab] OR “10 g/mL”[tiab] OR αβγ OR ug';
    const { structured } = await search({ query });

    expect(terms()).toEqual([query]);
    expect(structured.notice).toBeUndefined();
  });
});

describe('pubmed_find_related: the filter reads a mu the same way (#396)', () => {
  /** Runs the filter over a two-article list; each test takes its own source PMID, since lists are cached. */
  const related = async (args: Record<string, unknown>) => {
    eLink.mockResolvedValue({
      eLinkResult: [
        {
          LinkSet: {
            LinkSetDb: [{ LinkName: 'pubmed_pubmed', Link: [{ Id: '2' }, { Id: '3' }] }],
          },
        },
      ],
    });
    return surfaces(await runToolContract(findRelatedTool, args as never));
  };

  it('searches an amount in both spellings and says so on every page', async () => {
    const query = `"10 ${MICRO}g/mL"[tiab]`;
    const first = await related({ pmid: '32450201', query, maxResults: 1 });
    const second = await related({ pmid: '32450201', query, maxResults: 1, offset: 1 });

    expect(terms()).toEqual([spelledBoth('[tiab]')]);
    expect(first.structured).toMatchObject({ totalCount: 2, unfilteredCount: 2 });
    for (const { structured, text } of [first, second]) {
      expect(structured.notice).toContain(bothNotice(MICRO));
      expect(text).toContain(bothNotice(MICRO));
    }
  });

  it('searches a dose per kg as the Greek letter alone (#403)', async () => {
    const { structured } = await related({ pmid: '32450205', query: `"2 ${MICRO}g/kg"[tiab]` });

    expect(terms()).toEqual([`"2 ${MU}g/kg"[tiab]`]);
    expect(structured.notice).toContain('`"2 g/kg"[tiab]` finds them, among others.');
  });

  it('says nothing to a caller who typed both, whose search is the same one', async () => {
    await related({ pmid: '32450202', query: `"10 ${MU}g/mL"[tiab]` });
    const { structured } = await related({ pmid: '32450202', query: spelledBoth('[tiab]') });

    expect(eSearch).toHaveBeenCalledOnce();
    expect(structured.notice ?? '').not.toContain('was searched with');
  });

  it('sends the Greek letter alone when PubMed refuses the longer query', async () => {
    eSearch.mockRejectedValueOnce(refused());
    const { structured } = await related({
      pmid: '32450203',
      query: `"10 ${MICRO}g/mL"[tiab]`,
    });

    expect(terms()).toEqual([spelledBoth('[tiab]'), `"10 ${MU}g/mL"[tiab]`]);
    expect(structured.totalCount).toBe(2);
    expect(structured.notice).toContain('was searched with the Greek letter');
  });

  it('says nothing of a query it never ran', async () => {
    eLink.mockResolvedValue({ eLinkResult: [{ LinkSet: {} }] });
    const { structured } = surfaces(
      await runToolContract(findRelatedTool, {
        pmid: '32450204',
        query: `"10 ${MICRO}g/mL"[tiab]`,
      } as never),
    );

    expect(eSearch).not.toHaveBeenCalled();
    expect(structured.notice ?? '').not.toContain('was searched');
  });
});
