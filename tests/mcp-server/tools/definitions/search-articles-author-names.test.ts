/**
 * @fileoverview `pubmed_search_articles` and `pubmed_find_related` with an author name
 * PubMed does not hold (#388): the second search with that name in quotes, what the
 * call returns when that search fails, and what `notice` says on both surfaces. How a
 * name is read from ESearch's report is tabled at `_author-names.test.ts`; the counts
 * and translations here are ESearch's own, 2026-12-28, with the translation of an
 * untagged word cut to one term.
 * @module tests/mcp-server/tools/definitions/search-articles-author-names.test
 */

import type { ContentBlock } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { ESearchResult } from '@/services/ncbi/types.js';
import { textBlocks } from '../../../_helpers.js';

type SearchParams = Record<string, unknown> & { term: string };
type SearchOptions = { deadline: { totalMs: number } };

const mockESearch =
  vi.fn<(params: SearchParams, options: SearchOptions) => Promise<ESearchResult>>();
const mockESummary = vi.fn();
const mockELink = vi.fn();
vi.mock('@/services/ncbi/ncbi-service.js', () => ({
  getNcbiService: () => ({ eLink: mockELink, eSearch: mockESearch, eSummary: mockESummary }),
}));
vi.mock('@/services/ncbi/parsing/esummary-parser.js', () => ({
  extractBriefSummaries: async () => [],
}));

const { searchArticlesTool } = await import(
  '@/mcp-server/tools/definitions/search-articles.tool.js'
);
const { findRelatedTool } = await import('@/mcp-server/tools/definitions/find-related.tool.js');

/** What ESearch answers: its count, its translation, and what it did not find. */
const answer = (
  count: number,
  queryTranslation: string,
  { unknown = [], quoted = [], ...rest }: Partial<ESearchResult> & Record<string, unknown> = {},
): ESearchResult => ({
  count,
  idList: count > 0 ? ['31000001', '31000002'] : [],
  queryTranslation,
  retmax: 2,
  retstart: 0,
  ...((unknown as string[]).length > 0 && {
    errorList: { PhraseNotFound: unknown as string[] },
  }),
  ...((quoted as string[]).length > 0 && {
    warningList: { QuotedPhraseNotFound: quoted as string[] },
  }),
  ...rest,
});

/** Answers ESearch by term; a term with no answer fails the test by its name. */
const answers = (byTerm: Record<string, ESearchResult | Error>) => {
  const table = new Map(Object.entries(byTerm));
  mockESearch.mockImplementation(async ({ term }) => {
    const value = table.get(term);
    if (value === undefined) throw new Error(`unexpected term: ${term}`);
    if (value instanceof Error) throw value;
    return value;
  });
};

const terms = () => mockESearch.mock.calls.map(([params]) => params.term);

const run = async (tool: typeof searchArticlesTool | typeof findRelatedTool, args: object) => {
  const result = await runToolContract(tool as typeof searchArticlesTool, args as never);
  return {
    isError: result.isError === true,
    structured: result.structuredContent as Record<string, unknown> & {
      error?: { data: { reason: string } };
      notice?: string;
      pmids: string[];
      totalCount: number;
    },
    text: textBlocks(result.content as ContentBlock[])
      .map((block) => block.text)
      .join('\n'),
  };
};
const search = (args: object) => run(searchArticlesTool, args);

const down = () =>
  new McpError(JsonRpcErrorCode.ServiceUnavailable, 'down', { reason: 'ncbi_unreachable' });

const METHYLATION = '"methylation"[MeSH Terms]';
const NOT_LISTED = (names: string) =>
  `PubMed's author index has no entry for ${names}. Left unquoted, the name would match other authors by initials alone, so it was searched in double quotes and matched nothing. Check the spelling, the initials, and that the surname comes first, as in \`Smith J\`, or search the surname alone. Search an organization in \`query\`, as \`"name"[cn]\`, without a country or abbreviation after the name.`;

beforeEach(() => {
  mockESearch.mockReset();
  mockESummary.mockReset();
  mockESummary.mockResolvedValue({});
  mockELink.mockReset();
});

describe('an author name with only its initials left to search', () => {
  const FIRST = 'methylation AND Buckbery S[Author]';
  const RERUN = 'methylation AND "Buckbery S"[Author]';
  const INITIALS_ALONE = answer(46, `${METHYLATION} AND (S[Author])`, { unknown: ['Buckbery'] });
  const NO_MATCH = answer(0, `${METHYLATION} AND "Buckbery S"[Author]`);

  it('is searched again in quotes, and no article by another author is returned', async () => {
    answers({ [FIRST]: INITIALS_ALONE, [RERUN]: NO_MATCH });
    const { structured, text } = await search({ query: 'methylation', author: 'Buckbery S' });

    expect(terms()).toEqual([FIRST, RERUN]);
    expect(structured).toMatchObject({
      totalCount: 0,
      pmids: [],
      effectiveQuery: RERUN,
      queryTranslation: `${METHYLATION} AND "Buckbery S"[Author]`,
      appliedFilters: { author: 'Buckbery S' },
      notice: NOT_LISTED('`Buckbery S`'),
      searchUrl: `https://pubmed.ncbi.nlm.nih.gov/?term=${encodeURIComponent(RERUN)}`,
    });
    expect(text).toContain(NOT_LISTED('`Buckbery S`'));
    expect(text).not.toContain('31000001');
    expect(text).not.toContain('contributed no results');
  });

  it('is searched once, as written, when PubMed holds it', async () => {
    const term = 'methylation AND Buckberry S[Author]';
    answers({ [term]: answer(16, `${METHYLATION} AND buckberry s[Author]`) });
    const { structured } = await search({ query: 'methylation', author: 'Buckberry S' });

    expect(terms()).toEqual([term]);
    expect(structured).toMatchObject({ totalCount: 16, effectiveQuery: term });
    expect(structured.notice).toBeUndefined();
  });

  // ESearch reports nothing here: it knows the surname as a word of other fields.
  it('is searched again when PubMed splits it without reporting a word', async () => {
    answers({
      'Buckberry M[Author]': answer(3, '"Buckberry"[All Fields] AND M[Author]'),
      '"Buckberry M"[Author]': answer(0, '"Buckberry M"[Author]'),
    });
    const { structured } = await search({ author: 'Buckberry M' });

    expect(structured).toMatchObject({ totalCount: 0, notice: NOT_LISTED('`Buckberry M`') });
  });

  it.each([
    [
      'Buckbery S OR Smith JQ',
      '(Buckbery S[Author] OR Smith JQ[Author])',
      '(S[Author]) OR (smith, jq[Author] OR smith jq[Author])',
      '("Buckbery S"[Author] OR Smith JQ[Author])',
    ],
    [
      'Smith JQ NOT Buckbery S',
      '(Smith JQ[Author] NOT Buckbery S[Author])',
      '(smith, jq[Author] OR smith jq[Author]) NOT (S[Author])',
      '(Smith JQ[Author] NOT "Buckbery S"[Author])',
    ],
    [
      '(Smith JQ AND O’Buckbery S.[1au])',
      '(Smith JQ[Author] AND O’Buckbery S.[1au])',
      '(smith, jq[Author] OR smith jq[Author]) AND (s[Author - First])',
      '(Smith JQ[Author] AND "O’Buckbery S."[1au])',
    ],
    [
      '(Buckbery S OR Smith JQ)[1au]',
      '(Buckbery S[1au] OR Smith JQ[1au])',
      '(S[Author - First]) OR (smith jq[Author - First])',
      '("Buckbery S"[1au] OR Smith JQ[1au])',
    ],
  ])('leaves the other names of %j as they were', async (author, first, translation, second) => {
    const unknown = author.includes('O’') ? "O'Buckbery" : 'Buckbery';
    answers({
      [first]: answer(9_000, translation, { unknown: [unknown] }),
      [second]: answer(13, 'smith, jq[Author] OR smith jq[Author]'),
    });
    const { structured } = await search({ author });

    expect(terms()).toEqual([first, second]);
    expect(structured).toMatchObject({ totalCount: 13, pmids: ['31000001', '31000002'] });
    expect(structured.notice).toContain('author index has no entry for `');
    expect(structured.notice).not.toContain('Smith JQ');
  });

  it('names two of them in one sentence', async () => {
    answers({
      '(Buckbery S[Author] OR Qqqqx AB[Author] OR Smith JQ[Author])': answer(
        9_000,
        'S[Author] OR AB[Author] OR smith jq[Author]',
        { unknown: ['Buckbery', 'Qqqqx'] },
      ),
      '("Buckbery S"[Author] OR "Qqqqx AB"[Author] OR Smith JQ[Author])': answer(
        13,
        '"Buckbery S"[Author] OR "Qqqqx AB"[Author] OR smith jq[Author]',
      ),
    });
    const { structured } = await search({ author: 'Buckbery S OR Qqqqx AB OR Smith JQ' });

    expect(structured.notice).toBe(
      'PubMed\'s author index has no entry for `Buckbery S`, `Qqqqx AB`. Left unquoted, these names would match other authors by initials alone, so each was searched in double quotes and matched nothing. Check the spelling, the initials, and that the surname comes first, as in `Smith J`, or search the surname alone. Search an organization in `query`, as `"name"[cn]`, without a country or abbreviation after the name.',
    );
  });

  it('is searched in quotes at every offset, and reads summaries from that search', async () => {
    answers({
      [`${FIRST.replace('Buckbery S[Author]', '(Buckbery S[Author] OR Smith JQ[Author])')}`]:
        answer(46, `${METHYLATION} AND (S[Author] OR smith jq[Author])`, {
          unknown: ['Buckbery'],
          idList: [],
          webEnv: 'FIRST',
          queryKey: '1',
        }),
      [`${FIRST.replace('Buckbery S[Author]', '("Buckbery S"[Author] OR Smith JQ[Author])')}`]:
        answer(42, `${METHYLATION} AND ("Buckbery S"[Author] OR smith jq[Author])`, {
          webEnv: 'RERUN',
          queryKey: '7',
        }),
    });
    const { structured } = await search({
      query: 'methylation',
      author: 'Buckbery S OR Smith JQ',
      offset: 40,
      maxResults: 2,
      summaryCount: 2,
      sort: 'pub_date',
    });

    expect(mockESearch.mock.calls[1]?.[0]).toMatchObject({
      retstart: 40,
      retmax: 2,
      sort: 'pub_date',
      usehistory: 'y',
    });
    expect(mockESummary.mock.calls[0]?.[0]).toMatchObject({ WebEnv: 'RERUN', query_key: '7' });
    expect(structured.pmids).toEqual(['31000001', '31000002']);
  });

  it('is searched in quotes on a count-only call', async () => {
    answers({
      [FIRST]: { ...INITIALS_ALONE, idList: [], retmax: 0 },
      [RERUN]: NO_MATCH,
    });
    const { structured } = await search({
      query: 'methylation',
      author: 'Buckbery S',
      maxResults: 0,
    });

    expect(mockESearch.mock.calls[1]?.[0]).toMatchObject({ term: RERUN, retmax: 0 });
    expect(structured.totalCount).toBe(0);
  });

  it('fails the call with the second search’s failure, never returning the first one’s articles', async () => {
    answers({ [FIRST]: INITIALS_ALONE, [RERUN]: down() });
    const { isError, structured, text } = await search({
      query: 'methylation',
      author: 'Buckbery S',
    });

    expect(isError).toBe(true);
    expect(structured.error?.data.reason).toBe('ncbi_unreachable');
    expect(text).not.toContain('31000001');
  });
});

describe('an author name beside a journal PubMed maps to its own', () => {
  const NEJM = '"NEJM"[Journal]';
  const MAPPED = '"n engl j med"[Journal]';
  const FIRST = `cancer AND Buckbery S[Author] AND ${NEJM}`;
  const LOOKUP = '(NEJM[Journal])';
  const NAMES = 'Buckbery S[Author]';
  const RERUN = `cancer AND "Buckbery S"[Author] AND ${MAPPED}`;
  /** ESearch sends the whole term back unmapped when an ANDed clause matches nothing. */
  const AS_SENT = answer(0, FIRST, { unknown: ['Buckbery'], quoted: [NEJM] });

  it('is corrected in the one rerun that maps the journal', async () => {
    answers({
      [FIRST]: AS_SENT,
      [LOOKUP]: answer(88_686, MAPPED),
      [NAMES]: answer(4_118, 'S[Author]', { unknown: ['Buckbery'] }),
      [RERUN]: answer(0, `"cancer"[All Fields] AND "Buckbery S"[Author] AND ${MAPPED}`),
    });
    const { structured } = await search({ query: 'cancer', author: 'Buckbery S', journal: 'NEJM' });

    expect(terms()).toEqual([FIRST, LOOKUP, NAMES, RERUN]);
    expect(structured).toMatchObject({ totalCount: 0, effectiveQuery: RERUN });
    expect(structured.notice).toContain(`\`NEJM\` was searched as \`${MAPPED}\``);
    expect(structured.notice).toContain(NOT_LISTED('`Buckbery S`'));
  });

  it('fails the call when that rerun fails', async () => {
    answers({
      [FIRST]: AS_SENT,
      [LOOKUP]: answer(88_686, MAPPED),
      [NAMES]: answer(4_118, 'S[Author]', { unknown: ['Buckbery'] }),
      [RERUN]: down(),
    });
    const { structured } = await search({ query: 'cancer', author: 'Buckbery S', journal: 'NEJM' });

    expect(structured.error?.data.reason).toBe('ncbi_unreachable');
  });

  it('keeps the empty first search when how the name is read cannot be checked', async () => {
    answers({ [FIRST]: AS_SENT, [LOOKUP]: answer(88_686, MAPPED), [NAMES]: down() });
    const { isError, structured } = await search({
      query: 'cancer',
      author: 'Buckbery S',
      journal: 'NEJM',
    });

    expect(isError).toBe(false);
    expect(structured).toMatchObject({ totalCount: 0, effectiveQuery: FIRST });
    expect(structured.notice).toContain(`PubMed matched nothing for \`${NEJM}\``);
  });

  it('is told apart from a journal with no name to map to, with no search to spare', async () => {
    const first = 'cancer AND Buckbery Smith[Author] AND "zzqxj"[Journal]';
    answers({
      [first]: answer(0, first, { unknown: ['Buckbery'], quoted: ['"zzqxj"[Journal]'] }),
      '(zzqxj[Journal])': answer(0, 'zzqxj[Journal]', { unknown: ['zzqxj'] }),
    });
    const { structured } = await search({
      query: 'cancer',
      author: 'Buckbery Smith',
      journal: 'zzqxj',
    });

    expect(terms()).toHaveLength(2);
    expect(structured.notice).toContain('PubMed matched nothing for `"zzqxj"[Journal]`');
    expect(structured.notice).toContain('it dropped `Buckbery` and searched for the name `Smith`');
    expect(structured.notice).not.toContain('PubMed matched nothing for `Buckbery`');
  });
});

/** ESearch keeps the matches of a NOT whose second term it does not find, and maps nothing. */
describe('an author name in a term ESearch sends back unmapped with its matches', () => {
  const QUERY = 'methylation NOT zzqxwq[ti]';

  it('is checked in a search of the names alone, then searched in quotes', async () => {
    const first = `${QUERY} AND Buckbery S[Author]`;
    const second = `${QUERY} AND "Buckbery S"[Author]`;
    answers({
      [first]: answer(46, first, { unknown: ['zzqxwq', 'Buckbery'] }),
      'Buckbery S[Author]': answer(4_118, 'S[Author]', { unknown: ['Buckbery'] }),
      [second]: answer(0, second, { unknown: ['zzqxwq'] }),
    });
    const { structured } = await search({ query: QUERY, author: 'Buckbery S' });

    expect(terms()).toEqual([first, 'Buckbery S[Author]', second]);
    expect(structured).toMatchObject({ totalCount: 0, pmids: [] });
    expect(structured.notice).toContain(NOT_LISTED('`Buckbery S`'));
    expect(structured.notice).toContain('PubMed matched nothing for `zzqxwq`');
  });

  it('is left as written when PubMed holds it, whatever the query lacks', async () => {
    const query = 'methylation NOT Buckberry[ti]';
    const first = `${query} AND Buckberry S[Author]`;
    answers({
      [first]: answer(16, first, { unknown: ['Buckberry'] }),
      'Buckberry S[Author]': answer(35, 'buckberry s[Author]'),
    });
    const { structured } = await search({ query, author: 'Buckberry S' });

    expect(structured).toMatchObject({ totalCount: 16, effectiveQuery: first });
    expect(structured.notice).not.toContain('no entry');
    expect(structured.notice).toContain('PubMed matched nothing for `Buckberry`');
  });

  it('keeps its articles, and says the names went unchecked, when NCBI fails the check', async () => {
    const first = `${QUERY} AND Smith J[Author]`;
    answers({ [first]: answer(529, first, { unknown: ['zzqxwq'] }), 'Smith J[Author]': down() });
    const { isError, structured, text } = await search({ query: QUERY, author: 'Smith J' });

    const notice =
      "Whether PubMed's author index holds `Smith J` could not be checked, because the request to NCBI failed, so these results can hold articles by other authors. Search with the author alone to see what PubMed makes of the name.";
    expect(isError).toBe(false);
    expect(structured).toMatchObject({ totalCount: 529, effectiveQuery: first });
    expect(structured.notice).toContain(notice);
    expect(text).toContain(notice);
  });

  it('is refused when it opens with a Not PubMed reads as a word', async () => {
    const first = `${QUERY} AND Not Smith[Author]`;
    answers({
      [first]: answer(9, first, { unknown: ['zzqxwq'] }),
      'Not Smith[Author]': answer(92_031, '"Not"[All Fields] AND Smith[Author]'),
    });
    const { structured } = await search({ query: QUERY, author: 'Not Smith' });

    expect(structured.error?.data.reason).toBe('negated_filter');
  });
});

describe('an author name PubMed searches another name for', () => {
  const ADVICE =
    'Check the spelling, and write a person\'s surname first, as in `Smith J`. Search an organization in `query`, as `"name"[cn]`, without a country or abbreviation after the name.';

  it.each([
    [
      'drops a word of it',
      'Buckbery Smith',
      '(Smith[Author])',
      ['Buckbery'],
      'it dropped `Buckbery` and searched for the name `Smith` instead.',
    ],
    [
      'moves its initials to other fields',
      'S Buckberry',
      '("S"[All Fields] AND Buckberry[Author])',
      [],
      'it searched for the name `Buckberry` and for `S` in other fields instead.',
    ],
    // Its own name in the author index, given name first, is `"Olivé, Renata"`.
    [
      'moves its given name to other fields',
      'Renata Olivé',
      '("Renata"[All Fields] AND Olive[Author])',
      [],
      'it searched for the name `Olivé` and for `Renata` in other fields instead.',
    ],
    // PubMed holds it as a corporate author, which this filter does not search.
    [
      'moves words of an organization to other fields',
      'KBASE Research Group',
      '("KBASE"[All Fields] AND research group[Author])',
      [],
      'it searched for the name `Research Group` and for `KBASE` in other fields instead.',
    ],
  ])('keeps the results when it %s, and says so', async (_, author, translation, unknown, did) => {
    const term = `cancer AND ${author}[Author]`;
    answers({ [term]: answer(44_062, `"cancer"[All Fields] AND ${translation}`, { unknown }) });
    const { structured, text } = await search({ query: 'cancer', author });

    const notice = `PubMed's author index has no entry for \`${author}\`: ${did} ${ADVICE}`;
    expect(structured).toMatchObject({ totalCount: 44_062, effectiveQuery: term, notice });
    expect(text).toContain(notice);
  });

  it('keeps today’s answer for a name dropped whole', async () => {
    answers({ 'S Buckbery[Author]': answer(0, 'S Buckbery[Author]', { unknown: ['Buckbery'] }) });
    const { structured } = await search({ author: 'S Buckbery' });

    expect(structured.notice).toContain(
      'PubMed matched nothing for `Buckbery`, so that clause contributed no results.',
    );
    expect(terms()).toHaveLength(1);
  });
});

describe('an author field tag in `query`', () => {
  const QUERY = 'cancer AND Buckbery S[au]';
  const REPORT = answer(588, '"cancer"[All Fields] AND (S[Author])', { unknown: ['Buckbery'] });
  const NOTICE =
    'PubMed has no entry for the name `Buckbery S`: it dropped `Buckbery` and searched for the name `S` instead. Check the spelling, or put the name in double quotes, as in `"Buckbery S"[au]`, to match all of it or nothing.';

  it('is sent as written, and the notice says what was searched', async () => {
    answers({ [QUERY]: REPORT });
    const { structured, text } = await search({ query: QUERY });

    expect(terms()).toEqual([QUERY]);
    expect(structured).toMatchObject({ totalCount: 588, effectiveQuery: QUERY, notice: NOTICE });
    expect(text).toContain(NOTICE);
  });

  it('is read the same way by pubmed_find_related', async () => {
    mockELink.mockResolvedValue({
      eLinkResult: [
        {
          LinkSet: {
            LinkSetDb: {
              LinkName: 'pubmed_pubmed',
              Link: [{ Id: '31000001' }, { Id: '31000009' }],
            },
          },
        },
      ],
    });
    answers({ [QUERY]: { ...REPORT, count: 2 } });
    const { structured, text } = await run(findRelatedTool, {
      pmid: '101',
      relationship: 'similar',
      query: QUERY,
    });

    expect(structured).toMatchObject({ totalCount: 1, unfilteredCount: 2, notice: NOTICE });
    expect(text).toContain(NOTICE);
  });
});

describe('what the descriptions say of a name PubMed does not hold', () => {
  it('names the quotes in `author` and `effectiveQuery`, and the notice in both tools', () => {
    const { input, enrichment } = searchArticlesTool;
    expect(input.shape.author.description).toContain('in double quotes');
    expect(enrichment?.effectiveQuery.description).toContain('in double quotes');
    expect(enrichment?.notice.description).toContain('an author name PubMed has no entry for');
    expect(findRelatedTool.enrichment?.notice.description).toContain(
      'has no entry for an author name',
    );
  });
});

describe('a mark that ends an author name copied from a byline', () => {
  it.each([
    ['a superscript letter', 'Smith Jᵃ', 'Smith J', 'Smith J[Author]'],
    ['several, with commas', 'Smith Jᵃ,ᵇ', 'Smith J', 'Smith J[Author]'],
    ['a superscript number', 'Smith J¹', 'Smith J', 'Smith J[Author]'],
    [
      'one on each name of a list',
      'Smith Jᵃ OR Jones K²',
      'Smith J OR Jones K',
      '(Smith J[Author] OR Jones K[Author])',
    ],
    ['one before a field tag', 'Smith Jᵃ[1au]', 'Smith J[1au]', 'Smith J[1au]'],
    ['et al', 'Smith J, et al.', 'Smith J', 'Smith J[Author]'],
  ])('is left out of the search: %s', async (_name, author, applied, term) => {
    answers({ [term]: answer(35319, 'smith j[Author] OR jones k[Author]') });
    const { structured, text } = await search({ author });

    expect(terms()).toEqual([term]);
    expect(structured).toMatchObject({
      totalCount: 35319,
      effectiveQuery: term,
      appliedFilters: { author: applied },
    });
    expect(text).toContain(term);
  });

  it('is part of the name with more of the name after it', async () => {
    answers({ 'Mc Donald J[Author]': answer(900, 'mc donald j[Author]') });
    const { structured } = await search({ author: 'Mᶜ Donald J' });
    expect(structured.effectiveQuery).toBe('Mc Donald J[Author]');
  });
});

/** ESearch's own answers, 2026-12-29. (#402) */
describe('a list of authors, an organization, and a degree', () => {
  const PAIR =
    '(j, smith[Investigator] OR smith j[Author] OR smith j[Investigator]) AND jones k[Author]';

  it('says nothing of a list whose names PubMed searched, and sends it as written', async () => {
    answers({ 'Smith J / Jones K[Author]': answer(60, PAIR) });
    const { structured } = await search({ author: 'Smith J / Jones K' });

    expect(structured).toMatchObject({
      totalCount: 60,
      effectiveQuery: 'Smith J / Jones K[Author]',
    });
    expect(structured.notice).toBeUndefined();
  });

  it('names no `/` as a term PubMed matched nothing for', async () => {
    answers({
      'Jones K / Buckbery S[Author]': answer(0, 'jones k[Author] AND S[Author]', {
        unknown: ['/', 'Buckbery'],
      }),
    });
    const { structured, text } = await search({ author: 'Jones K / Buckbery S' });

    expect(structured.notice).toContain('it dropped `Buckbery` and searched for the names');
    expect(structured.notice).toContain('Join the names of several authors with AND or OR');
    expect(structured.notice).not.toContain('matched nothing');
    expect(text).not.toContain('`/`');
  });

  it('points an organization with a country after it at the corporate author field', async () => {
    const name = 'National Institutes of Health US';
    answers({
      [`${name}[Author]`]: answer(0, '"national institutes of health"[All Fields] AND US[Author]'),
      [`"${name}"[Author]`]: answer(0, `"${name}"[Author]`),
    });
    const { structured, text } = await search({ author: 'National Institutes of Health (US)' });

    expect(structured.notice).toBe(NOT_LISTED(`\`${name}\``));
    expect(text).toContain('without a country or abbreviation after the name');
  });

  it('searches a name without the degree after its initials, and shows what it searched', async () => {
    answers({ 'Smith J[Author]': answer(35_319, 'smith j[Author]') });
    const { structured, text } = await search({ author: 'Smith J, MD, PhD' });

    expect(structured).toMatchObject({
      totalCount: 35_319,
      effectiveQuery: 'Smith J[Author]',
      appliedFilters: { author: 'Smith J' },
    });
    expect(structured.notice).toBeUndefined();
    expect(text).toContain('**Effective Query:** `Smith J[Author]`');
  });

  it('still searches a name PubMed does not hold in quotes once its degree is out', async () => {
    answers({
      'Buckbery J[Author]': answer(4_000, 'J[Author]', { unknown: ['Buckbery'] }),
      '"Buckbery J"[Author]': answer(0, '"Buckbery J"[Author]'),
    });
    const { structured } = await search({ author: 'Buckbery J, PhD' });

    expect(structured).toMatchObject({ totalCount: 0, notice: NOT_LISTED('`Buckbery J`') });
  });

  it('sends a degree after a full name as written, and says to leave it out', async () => {
    const term = 'John Smith, MD, PhD[Author]';
    answers({
      [term]: answer(0, '(smith, john[Author] OR john smith[Author]) AND md phd[Author]'),
    });
    const { structured, text } = await search({ author: 'John Smith, MD, PhD' });

    expect(structured.effectiveQuery).toBe(term);
    expect(structured.notice).toContain('Leave out `MD`, `PhD` if they are degrees.');
    expect(text).toContain('Leave out `MD`, `PhD` if they are degrees.');
  });
});

describe('a language name PubMed splits', () => {
  const SPLIT =
    'PubMed has no entry for the language `Mandarin Chinese`: it searched for the language `Chinese` and for `Mandarin` in other fields instead. Give each language by its English name or three-letter NLM code, such as `english` or `eng`, and join several with OR.';

  it.each([
    [
      'a word of it searched elsewhere',
      'Mandarin Chinese',
      answer(136, '"asthma"[All Fields] AND ("mandarin"[All Fields] AND "Chinese"[Language])'),
      SPLIT,
    ],
    [
      'a word of it unknown',
      'Qqqqx french',
      answer(4000, '"asthma"[All Fields] AND "french"[Language]', { unknown: ['Qqqqx'] }),
      'PubMed has no entry for the language `Qqqqx french`: it dropped `Qqqqx` and searched for the language `french` instead. Give each language by its English name or three-letter NLM code, such as `english` or `eng`, and join several with OR.',
    ],
  ])('says so on both surfaces: %s', async (_name, language, result, notice) => {
    answers({ [`asthma AND ${language}[Language]`]: result });
    const { structured, text } = await search({ query: 'asthma', language });
    expect(structured).toMatchObject({ totalCount: result.count, notice });
    expect(text).toContain(notice);
  });

  it.each([
    ['Scottish Gaelic', '"asthma"[All Fields] AND "scottish gaelic"[Language]'],
    ['english', '"asthma"[All Fields] AND "english"[Language]'],
  ])('says nothing of one it holds: %s', async (language, translation) => {
    answers({ [`asthma AND ${language}[Language]`]: answer(3, translation) });
    const { structured } = await search({ query: 'asthma', language });
    expect(structured.notice).toBeUndefined();
  });
});
