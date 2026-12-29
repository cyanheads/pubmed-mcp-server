/**
 * @fileoverview Tests for the search-articles tool.
 * @module tests/mcp-server/tools/definitions/search-articles.tool.test
 */

import type { ContentBlock } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, getEnrichment, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { toJSONSchema } from 'zod/v4/core';

import { NCBI_SERVICE_ERRORS } from '@/services/error-contracts.js';
import { NcbiResponseHandler } from '@/services/ncbi/response-handler.js';
import type { ParsedBriefSummary } from '@/services/ncbi/types.js';

import { bunMarkdown, readCommonMark, renderedText, textBlocks } from '../../../_helpers.js';
import {
  BOOK_ESUMMARY_XML,
  CHAPTER_DATES_ESUMMARY_XML,
  parseESummaryXml,
} from '../../../services/ncbi/parsing/_book-fixtures.js';
import {
  APOS_TITLE_ESUMMARY_XML,
  FIELD_AND_PHRASE_ESEARCH_XML,
  QUOTED_PHRASE_AMP_ESEARCH_XML,
} from '../../../services/ncbi/parsing/_entity-fixtures.js';
import {
  LANGUAGES_BY_PMID,
  LANGUAGES_ESUMMARY_XML,
} from '../../../services/ncbi/parsing/_language-fixtures.js';
import {
  NOTICES_ESUMMARY_XML,
  NOTICES_PMIDS,
} from '../../../services/ncbi/parsing/_notice-fixtures.js';

const mockESearch = vi.fn();
const mockESummary = vi.fn();
const mockExtractBriefSummaries = vi.fn((): Promise<ParsedBriefSummary[]> => Promise.resolve([]));
vi.mock('@/services/ncbi/ncbi-service.js', () => ({
  getNcbiService: () => ({ eSearch: mockESearch, eSummary: mockESummary }),
}));
vi.mock('@/services/ncbi/parsing/esummary-parser.js', () => ({
  extractBriefSummaries: mockExtractBriefSummaries,
}));

const { extractBriefSummaries: realExtractBriefSummaries } = await vi.importActual<
  typeof import('@/services/ncbi/parsing/esummary-parser.js')
>('@/services/ncbi/parsing/esummary-parser.js');

const { searchArticlesTool } = await import(
  '@/mcp-server/tools/definitions/search-articles.tool.js'
);

/** Every text block of a contract run, joined — the header, the rows, and the trailer. */
const contractText = (result: Awaited<ReturnType<typeof runToolContract>>) =>
  textBlocks(result.content as ContentBlock[])
    .map((b) => b.text)
    .join('\n');

/**
 * An ESearch body as the NCBI service hands it to the tool: parsed by the
 * production response handler, so its single entity decode has run, with each
 * diagnostic member a string array.
 */
function eSearchResultOf(xml: string) {
  const { eSearchResult } = new NcbiResponseHandler().parseAndHandleResponse<{
    eSearchResult: Record<string, unknown>;
  }>(xml, 'esearch', { retmode: 'xml' });
  const list = (value: unknown) =>
    value === undefined
      ? undefined
      : Object.fromEntries(
          Object.entries(value as Record<string, unknown>).map(([key, entry]) => [
            key,
            (Array.isArray(entry) ? entry : [entry]).map(String),
          ]),
        );
  const errorList = list(eSearchResult.ErrorList);
  const warningList = list(eSearchResult.WarningList);
  return {
    count: Number(eSearchResult.Count),
    retmax: Number(eSearchResult.RetMax),
    retstart: Number(eSearchResult.RetStart),
    idList: [],
    queryTranslation: eSearchResult.QueryTranslation,
    ...(errorList && { errorList }),
    ...(warningList && { warningList }),
  };
}

describe('searchArticlesTool', () => {
  beforeEach(() => {
    mockESearch.mockReset();
    mockESummary.mockReset();
    mockExtractBriefSummaries.mockReset();
    mockExtractBriefSummaries.mockResolvedValue([]);
  });

  it('validates input with defaults', () => {
    const input = searchArticlesTool.input.parse({ query: 'cancer' });
    expect(input.query).toBe('cancer');
    expect(input.maxResults).toBe(20);
    expect(input.offset).toBe(0);
    expect(input.sort).toBe('relevance');
    expect(input.summaryCount).toBe(0);
  });

  describe('offset ceiling (issue #95)', () => {
    it('accepts an offset at PubMed’s retstart ceiling', () => {
      const result = searchArticlesTool.input.safeParse({ query: 'cancer', offset: 9998 });
      expect(result.success).toBe(true);
    });

    it('rejects an offset above the ceiling before it reaches NCBI', () => {
      const result = searchArticlesTool.input.safeParse({ query: 'cancer', offset: 9999 });
      expect(result.success).toBe(false);
    });

    it('documents the ceiling in the offset description', () => {
      expect(searchArticlesTool.input.shape.offset.description).toContain('9998');
    });
  });

  describe('sort order sent to ESearch (issue #291)', () => {
    beforeEach(() => {
      mockESearch.mockResolvedValue({ count: 5, idList: ['1'], retmax: 5, retstart: 0 });
    });

    // ESearch answers a key it does not know (`journal`) with its default order;
    // each order goes out under the key ESearch honors.
    it.each([
      ['relevance', 'relevance'],
      ['pub_date', 'pub_date'],
      ['author', 'Author'],
      ['journal', 'JournalName'],
    ])('sends sort %s to ESearch as %s', async (sort, key) => {
      const result = await runToolContract(searchArticlesTool, {
        query: 'dapagliflozin heart failure[tiab]',
        sort,
      } as never);

      expect(result.isError).toBeFalsy();
      expect(mockESearch).toHaveBeenCalledTimes(1);
      expect(mockESearch.mock.calls[0]?.[0]).toMatchObject({ sort: key });
    });

    it('sends relevance when no sort is given', async () => {
      await runToolContract(searchArticlesTool, { query: 'asthma' });

      expect(mockESearch.mock.calls[0]?.[0]).toMatchObject({ sort: 'relevance' });
    });

    it('sends `sortBy: "journal"` as JournalName too', async () => {
      const result = await runToolContract(searchArticlesTool, {
        query: 'asthma',
        sortBy: 'journal',
      } as never);

      expect(result.isError).toBeFalsy();
      expect(mockESearch.mock.calls[0]?.[0]).toMatchObject({ sort: 'JournalName' });
    });

    it('advertises the same four orders, relevance by default', () => {
      const emitted = toJSONSchema(searchArticlesTool.input as never, {
        target: 'draft-7',
        io: 'input',
      }) as { properties: Record<string, Record<string, unknown>> };

      expect(emitted.properties.sort).toMatchObject({
        type: 'string',
        enum: ['relevance', 'pub_date', 'author', 'journal'],
        default: 'relevance',
      });
    });

    it('names the order each value sorts by', () => {
      const description = searchArticlesTool.input.shape.sort.description ?? '';
      expect(description).toContain('author (first author A–Z)');
      expect(description).toContain('journal (journal name A–Z)');
    });
  });

  describe('dateRange handling', () => {
    it('accepts dateRange with empty strings (MCP Inspector payload)', () => {
      const result = searchArticlesTool.input.safeParse({
        query: 'cancer',
        dateRange: { minDate: '', maxDate: '' },
      });
      expect(result.success).toBe(true);
    });

    it.each([
      ['2024', '2024'],
      ['2024/01', '2024/12'],
      ['2024/01/15', '2024/12/31'],
      ['2024-01-15', '2024-12-31'],
      ['2024.01.15', '2024.12.31'],
    ])('accepts valid date formats: %s → %s', (minDate, maxDate) => {
      const result = searchArticlesTool.input.safeParse({
        query: 'cancer',
        dateRange: { minDate, maxDate },
      });
      expect(result.success).toBe(true);
    });

    it.each([
      ['not-a-date', '2024/12/31'],
      ['2024', 'also-invalid'],
      ['24', '2024'],
      ['2024/13/45abc', '2024/12/31'],
    ])('rejects invalid date formats: %s / %s', (minDate, maxDate) => {
      const result = searchArticlesTool.input.safeParse({
        query: 'cancer',
        dateRange: { minDate, maxDate },
      });
      expect(result.success).toBe(false);
    });

    it('accepts omitted dateRange', () => {
      const result = searchArticlesTool.input.safeParse({ query: 'cancer' });
      expect(result.success).toBe(true);
      expect(result.data?.dateRange).toBeUndefined();
    });

    it('skips date clause when dateRange has empty strings', async () => {
      mockESearch.mockResolvedValue({
        count: 5580000,
        idList: ['111'],
        retmax: 20,
        retstart: 0,
        queryTranslation: 'cancer[All Fields]',
      });

      const ctx = createMockContext({ errors: searchArticlesTool.errors });
      const input = searchArticlesTool.input.parse({
        query: 'cancer',
        dateRange: { minDate: '', maxDate: '' },
      });
      await searchArticlesTool.handler(input, ctx);

      const calledTerm = mockESearch.mock.calls.at(-1)?.[0]?.term as string;
      expect(calledTerm).not.toContain('[pdat]');
    });

    it('skips date clause when only minDate is empty', async () => {
      mockESearch.mockResolvedValue({
        count: 5580000,
        idList: ['111'],
        retmax: 20,
        retstart: 0,
        queryTranslation: 'cancer[All Fields]',
      });

      const ctx = createMockContext({ errors: searchArticlesTool.errors });
      const input = searchArticlesTool.input.parse({
        query: 'cancer',
        dateRange: { minDate: '', maxDate: '2024/01/01' },
      });
      await searchArticlesTool.handler(input, ctx);

      const calledTerm = mockESearch.mock.calls.at(-1)?.[0]?.term as string;
      expect(calledTerm).not.toContain('[pdat]');
    });

    describe('partial dateRange notice (issue #97)', () => {
      beforeEach(() => {
        mockESearch.mockResolvedValue({
          count: 69489,
          idList: ['111'],
          retmax: 20,
          retstart: 0,
          queryTranslation: 'crispr[All Fields]',
        });
      });

      it('discloses the dropped filter when only minDate is supplied', async () => {
        const ctx = createMockContext({ errors: searchArticlesTool.errors });
        const input = searchArticlesTool.input.parse({
          query: 'crispr',
          dateRange: { minDate: '2024', maxDate: '' },
        });
        await searchArticlesTool.handler(input, ctx);

        const notice = getEnrichment(ctx).notice as string;
        expect(notice).toContain('No date filter was applied');
        expect(notice).toContain('`minDate` ("2024")');
        expect(notice).toContain('`maxDate: "3000"`');
        expect(getEnrichment(ctx).appliedFilters).toEqual({});
      });

      it('discloses the dropped filter when only maxDate is supplied', async () => {
        const ctx = createMockContext({ errors: searchArticlesTool.errors });
        const input = searchArticlesTool.input.parse({
          query: 'crispr',
          dateRange: { minDate: '', maxDate: '2024' },
        });
        await searchArticlesTool.handler(input, ctx);

        const notice = getEnrichment(ctx).notice as string;
        expect(notice).toContain('`maxDate` ("2024")');
        // 1000, not 1800: PubMed dates records before 1800, and a later floor drops them.
        expect(notice).toContain('`minDate: "1000"`');
      });

      it('names sentinels that pass validation and reach ESearch as a range', async () => {
        const ctx = createMockContext({ errors: searchArticlesTool.errors });
        const input = searchArticlesTool.input.parse({
          query: 'crispr',
          dateRange: { minDate: '1000', maxDate: '3000' },
        });
        await searchArticlesTool.handler(input, ctx);

        expect(mockESearch.mock.calls.at(-1)?.[0]?.term).toBe(
          'crispr AND (1000[pdat] : 3000[pdat])',
        );
        expect(getEnrichment(ctx).appliedFilters).toEqual({
          dateRange: { minDate: '1000', maxDate: '3000', dateType: 'pdat' },
        });
      });

      it('describes an empty bound as dropping the whole range, with each sentinel', () => {
        const { minDate, maxDate } = searchArticlesTool.input.shape.dateRange.unwrap().shape;

        for (const bound of [minDate, maxDate]) {
          expect(bound.description).toContain(
            'Leaving it empty drops the whole date range, not just this bound',
          );
          expect(bound.description).not.toContain('disables this bound');
        }
        expect(minDate.description).toContain('such as `1000`');
        expect(maxDate.description).toContain('such as `3000`');
      });

      it('stays silent when both bounds are empty', async () => {
        const ctx = createMockContext({ errors: searchArticlesTool.errors });
        const input = searchArticlesTool.input.parse({
          query: 'crispr',
          dateRange: { minDate: '', maxDate: '' },
        });
        await searchArticlesTool.handler(input, ctx);

        expect(getEnrichment(ctx).notice).toBeUndefined();
      });

      it('stays silent when both bounds are supplied', async () => {
        const ctx = createMockContext({ errors: searchArticlesTool.errors });
        const input = searchArticlesTool.input.parse({
          query: 'crispr',
          dateRange: { minDate: '2024', maxDate: '2026' },
        });
        await searchArticlesTool.handler(input, ctx);

        expect(getEnrichment(ctx).notice).toBeUndefined();
      });
    });

    it('skips date clause when dateRange is omitted', async () => {
      mockESearch.mockResolvedValue({
        count: 5580000,
        idList: ['111'],
        retmax: 20,
        retstart: 0,
        queryTranslation: 'cancer[All Fields]',
      });

      const ctx = createMockContext({ errors: searchArticlesTool.errors });
      const input = searchArticlesTool.input.parse({ query: 'cancer' });
      await searchArticlesTool.handler(input, ctx);

      const calledTerm = mockESearch.mock.calls.at(-1)?.[0]?.term as string;
      expect(calledTerm).not.toContain('[pdat]');
      expect(calledTerm).not.toContain('[mdat]');
      expect(calledTerm).not.toContain('[edat]');
    });

    it('appends date clause when both dates are provided', async () => {
      mockESearch.mockResolvedValue({
        count: 100,
        idList: ['111'],
        retmax: 20,
        retstart: 0,
        queryTranslation: 'cancer[All Fields]',
      });

      const ctx = createMockContext({ errors: searchArticlesTool.errors });
      const input = searchArticlesTool.input.parse({
        query: 'cancer',
        dateRange: { minDate: '2020/01/01', maxDate: '2024/12/31' },
      });
      await searchArticlesTool.handler(input, ctx);

      expect(mockESearch.mock.calls.at(-1)?.[0]?.term).toBe(
        'cancer AND (2020/01/01[pdat] : 2024/12/31[pdat])',
      );
    });

    describe('accepted ranges keep their normalized clause (issue #177)', () => {
      // The regression floor for calendar and ordering validation: every range
      // here reaches ESearch exactly as it did before, for every dateType.
      it.each(
        (['pdat', 'mdat', 'edat'] as const).flatMap((dateType) =>
          [
            ['2024', '2024', '2024', '2024'],
            ['2024/06', '2024/06', '2024/06', '2024/06'],
            ['2024/1/5', '2024/1/5', '2024/1/5', '2024/1/5'],
            ['2024-01-15', '2024-01-15', '2024/01/15', '2024/01/15'],
            ['2024.01.15', '2024.01.15', '2024/01/15', '2024/01/15'],
            ['2024/02/29', '2024/02/29', '2024/02/29', '2024/02/29'],
            ['2024/1/5', '2024/01/05', '2024/1/5', '2024/01/05'],
            ['2024/06', '2024', '2024/06', '2024'],
            ['2024/06/15', '2024/06', '2024/06/15', '2024/06'],
            ['2024/06', '2024/06/01', '2024/06', '2024/06/01'],
            ['1800', '3000', '1800', '3000'],
          ].map(([minDate, maxDate, sentMin, sentMax]) => ({
            dateType,
            minDate,
            maxDate,
            sentMin,
            sentMax,
          })),
        ),
      )(
        'sends $minDate → $maxDate ($dateType) as $sentMin : $sentMax',
        async ({ dateType, minDate, maxDate, sentMin, sentMax }) => {
          mockESearch.mockResolvedValue({ count: 1, idList: ['1'], retmax: 20, retstart: 0 });
          const ctx = createMockContext({ errors: searchArticlesTool.errors });
          await searchArticlesTool.handler(
            searchArticlesTool.input.parse({
              query: 'cancer',
              dateRange: { minDate, maxDate, dateType },
            }),
            ctx,
          );

          expect(mockESearch.mock.calls[0]?.[0]?.term).toBe(
            `cancer AND (${sentMin}[${dateType}] : ${sentMax}[${dateType}])`,
          );
          expect(getEnrichment(ctx).appliedFilters).toEqual({
            dateRange: { minDate: sentMin, maxDate: sentMax, dateType },
          });
          expect(getEnrichment(ctx).notice).toBeUndefined();
        },
      );
    });

    describe('impossible dates and reversed ranges (issue #177)', () => {
      // PubMed answers either with HTTP 200, Count 0, and a FieldNotFound for the
      // valid date tag, so the check has to land before ESearch is called.
      const MIN = 'dateRange.minDate';
      const MAX = 'dateRange.maxDate';

      it.each(
        (['pdat', 'mdat', 'edat'] as const).flatMap((dateType) =>
          (
            [
              ['month 00', '2024/00', '2024/12', [MIN], /not a real calendar date/],
              ['month 13', '2024', '2024/13', [MAX], /not a real calendar date/],
              // Day 00 names no day at all; the month's day count is not the problem.
              ['day 00', '2024/06/00', '2024/12', [MIN], /calendar date: day 00 is not a day\b/],
              ['day 0', '2024/6/0', '2024/12', [MIN], /calendar date: day 0 is not a day\b/],
              ['day 32', '2024/01', '2024/01/32', [MAX], /not a real calendar date/],
              ['2023/02/29', '2023/02/29', '2023/12', [MIN], /2023\/02 has 28 days/],
              ['2023/02/30', '2023/01', '2023/02/30', [MAX], /2023\/02 has 28 days/],
              ['2024/02/30 in a leap year', '2024/02/30', '2024/12', [MIN], /has 29 days/],
              ['1900/02/29 in a century year', '1900/02/29', '1900/12', [MIN], /has 28 days/],
              ['2024/04/31', '2024/01', '2024/04/31', [MAX], /has 30 days/],
              ['both bounds impossible', '2024/99/99', '2025/99/99', [MIN, MAX], /month 99/],
              ['mixed separators', '2023-02-29', '2023.03.01', [MIN], /has 28 days/],
              ['an impossible min with an empty max', '2024/13', '', [MIN], /month 13/],
              ['an impossible max with an empty min', '', '2023/02/29', [MAX], /has 28 days/],
              ['whole years reversed', '2025', '2020', [MIN, MAX], /falls after/],
              ['days reversed', '2024/06/15', '2024/06/01', [MIN, MAX], /falls after/],
              ['a month after a day', '2024/07', '2024/06/30', [MIN, MAX], /falls after/],
            ] as const
          ).map(([label, minDate, maxDate, fields, message]) => ({
            label,
            dateType,
            minDate,
            maxDate,
            fields,
            message,
          })),
        ),
      )(
        'rejects $label ($dateType) as invalid_date_range without calling NCBI',
        async ({ dateType, minDate, maxDate, fields, message }) => {
          const result = await runToolContract(searchArticlesTool, {
            query: 'asthma',
            dateRange: { minDate, maxDate, dateType },
          });

          expect(result.isError).toBe(true);
          expect(result.structuredContent).toMatchObject({
            error: {
              code: JsonRpcErrorCode.ValidationError,
              message: expect.stringMatching(message),
              data: { reason: 'invalid_date_range', retryable: false, fields: [...fields] },
            },
          });
          const text = readCommonMark(contractText(result));
          for (const field of fields) expect(text).toContain(`\`${field}\``);
          expect(text).toMatch(message);
          expect(text).toMatch(/Recovery:/);
          expect(mockESearch).not.toHaveBeenCalled();
        },
      );

      it('shows how PubMed expands each partial bound in a reversed range', async () => {
        const result = await runToolContract(searchArticlesTool, {
          query: 'asthma',
          dateRange: { minDate: '2025', maxDate: '2020' },
        });

        const text = contractText(result);
        expect(text).toContain('2025/01/01');
        expect(text).toContain('2020/12/31');
      });

      it('accepts 2000/02/29, a leap day in a year divisible by 400', async () => {
        mockESearch.mockResolvedValue({ count: 1, idList: ['1'], retmax: 20, retstart: 0 });
        const ctx = createMockContext({ errors: searchArticlesTool.errors });
        await searchArticlesTool.handler(
          searchArticlesTool.input.parse({
            query: 'asthma',
            dateRange: { minDate: '2000/02/29', maxDate: '2000/03' },
          }),
          ctx,
        );

        expect(mockESearch.mock.calls[0]?.[0]?.term).toBe(
          'asthma AND (2000/02/29[pdat] : 2000/03[pdat])',
        );
      });

      it('declares invalid_date_range as a non-retryable input error', () => {
        const entry = searchArticlesTool.errors?.find((e) => e.reason === 'invalid_date_range');
        expect(entry).toMatchObject({ code: JsonRpcErrorCode.ValidationError, retryable: false });
      });

      it('names every impossible date in the invalid_date_range contract, day 00 included', () => {
        const entry = searchArticlesTool.errors?.find((e) => e.reason === 'invalid_date_range');
        expect(entry?.when).toMatch(/month outside 01–12/);
        expect(entry?.when).toMatch(/day 00/);
        expect(entry?.when).toMatch(/past the end of its month/);
      });

      it('describes calendar and ordering rules on the dateRange fields', () => {
        const { dateRange } = searchArticlesTool.input.shape;
        const inner = dateRange.unwrap().shape;
        expect(inner.minDate.description).toMatch(/real calendar date/i);
        expect(inner.maxDate.description).toMatch(/real calendar date/i);
        expect(dateRange.description).toMatch(/minDate.*after.*maxDate/i);
      });
    });

    it('converts dash-delimited dates to slashes for NCBI', async () => {
      mockESearch.mockResolvedValue({
        count: 100,
        idList: ['111'],
        retmax: 20,
        retstart: 0,
        queryTranslation: 'cancer[All Fields]',
      });

      const ctx = createMockContext({ errors: searchArticlesTool.errors });
      const input = searchArticlesTool.input.parse({
        query: 'cancer',
        dateRange: { minDate: '2020-01-01', maxDate: '2024-12-31' },
      });
      await searchArticlesTool.handler(input, ctx);

      expect(mockESearch.mock.calls.at(-1)?.[0]?.term).toBe(
        'cancer AND (2020/01/01[pdat] : 2024/12/31[pdat])',
      );
    });
  });

  it('returns search results', async () => {
    mockESearch.mockResolvedValue({
      count: 100,
      idList: ['111', '222', '333'],
      retmax: 20,
      retstart: 0,
      queryTranslation: 'cancer[All Fields]',
    });

    const ctx = createMockContext({ errors: searchArticlesTool.errors });
    const input = searchArticlesTool.input.parse({ query: 'cancer' });
    const result = await searchArticlesTool.handler(input, ctx);

    const enrichment = getEnrichment(ctx);
    expect(result.totalCount).toBe(100);
    expect(result.pmids).toEqual(['111', '222', '333']);
    expect(result.query).toBe('cancer');
    expect(enrichment.effectiveQuery).toBe('cancer');
    expect(enrichment.appliedFilters).toEqual({});
    expect(result.summaries).toEqual([]);
    expect(result.searchUrl).toBe('https://pubmed.ncbi.nlm.nih.gov/?term=cancer');
  });

  it('builds filtered queries and enriches summaries through WebEnv history', async () => {
    mockESearch.mockResolvedValue({
      count: 2,
      idList: ['111', '222'],
      retmax: 20,
      retstart: 5,
      queryTranslation: 'asthma[All Fields]',
      webEnv: 'NCBI_ENV',
      queryKey: '7',
    });
    mockESummary.mockResolvedValue({ eSummaryResult: {} });
    mockExtractBriefSummaries.mockResolvedValue([
      {
        pmid: '111',
        title: 'Asthma Outcomes',
        authors: 'Smith J',
        source: 'Nature',
        pubDate: '2024-01-01',
        doi: '10.1000/example',
        pmcId: 'PMC12345',
      },
    ]);

    const ctx = createMockContext({ errors: searchArticlesTool.errors });
    const input = searchArticlesTool.input.parse({
      query: 'asthma',
      offset: 5,
      summaryCount: 1,
      dateRange: { minDate: '2020-01-01', maxDate: '2024-12-31', dateType: 'mdat' },
      publicationTypes: ['Review', 'Clinical Trial'],
      author: 'Smith J',
      journal: 'Nature',
      meshTerms: ['Asthma', 'Inflammation'],
      language: 'english',
      hasAbstract: true,
      freeFullText: true,
      species: 'humans',
    });
    const result = await searchArticlesTool.handler(input, ctx);

    expect(mockESearch).toHaveBeenCalledWith(
      expect.objectContaining({
        usehistory: 'y',
        retstart: 5,
      }),
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );

    const expectedTerm =
      'asthma AND (2020/01/01[mdat] : 2024/12/31[mdat])' +
      ' AND ("Review"[Publication Type] OR "Clinical Trial"[Publication Type])' +
      ' AND Smith J[Author] AND "Nature"[Journal]' +
      ' AND ("Asthma"[MeSH Terms] AND "Inflammation"[MeSH Terms])' +
      ' AND english[Language] AND hasabstract[text word] AND free full text[filter]' +
      ' AND humans[MeSH Terms]';
    expect(mockESearch.mock.calls[0]?.[0]?.term).toBe(expectedTerm);
    const url = new URL(result.searchUrl);
    expect(url.origin + url.pathname).toBe('https://pubmed.ncbi.nlm.nih.gov/');
    expect(url.searchParams.get('term')).toBe(expectedTerm);

    expect(mockESummary).toHaveBeenCalledWith(
      {
        db: 'pubmed',
        version: '2.0',
        retmode: 'xml',
        WebEnv: 'NCBI_ENV',
        query_key: '7',
        retmax: 1,
        retstart: 5,
      },
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(result.summaries).toEqual([
      {
        pmid: '111',
        title: 'Asthma Outcomes',
        authors: 'Smith J',
        source: 'Nature',
        pubDate: '2024-01-01',
        doi: '10.1000/example',
        pmcId: 'PMC12345',
        pmcUrl: 'https://pmc.ncbi.nlm.nih.gov/articles/PMC12345/',
        pubmedUrl: 'https://pubmed.ncbi.nlm.nih.gov/111/',
      },
    ]);
    const enrichment = getEnrichment(ctx);
    expect(enrichment.effectiveQuery).toBe(expectedTerm);
    expect(enrichment.appliedFilters).toEqual({
      dateRange: {
        minDate: '2020/01/01',
        maxDate: '2024/12/31',
        dateType: 'mdat',
      },
      publicationTypes: ['Review', 'Clinical Trial'],
      author: 'Smith J',
      journal: 'Nature',
      meshTerms: ['Asthma', 'Inflammation'],
      language: 'english',
      hasAbstract: true,
      freeFullText: true,
      species: 'humans',
    });
  });

  describe('species filter (issue #270)', () => {
    // PubMed's documented species filters: Humans is `humans[mh]`, Other Animals
    // is `"animals"[mh:noexp]`. An exploded `animals[MeSH Terms]` takes in the
    // Humans heading below it, so it would admit human-only studies.
    it.each([
      ['humans', 'cancer AND humans[MeSH Terms]'],
      ['animals', 'cancer AND "animals"[mh:noexp]'],
    ] as const)(
      'sends species %s as its PubMed filter clause on both surfaces',
      async (species, term) => {
        mockESearch.mockResolvedValue({ count: 1, idList: ['1'], retmax: 20, retstart: 0 });
        const result = await runToolContract(searchArticlesTool, { query: 'cancer', species });

        expect(mockESearch.mock.calls[0]?.[0]?.term).toBe(term);
        expect(result.structuredContent).toMatchObject({
          effectiveQuery: term,
          appliedFilters: { species },
        });
        expect(
          new URL((result.structuredContent as { searchUrl: string }).searchUrl).searchParams.get(
            'term',
          ),
        ).toBe(term);
        const text = readCommonMark(contractText(result));
        expect(text).toContain(`⟨strong⟩Effective Query:⟨/strong⟩ ⟨code_inline:${term}⟩`);
        expect(text).toContain(`⟨strong⟩Species:⟨/strong⟩ ${species}`);
      },
    );

    it('names both clauses and the MEDLINE-indexing limit in the species descriptions', () => {
      const input = searchArticlesTool.input.shape.species.description ?? '';
      expect(input).toContain('`humans[MeSH Terms]`');
      expect(input).toContain('`"animals"[mh:noexp]`');
      expect(input).toMatch(/MEDLINE species indexing/);
      expect(searchArticlesTool.enrichment?.appliedFilters.shape.species.description).toContain(
        '`"animals"[mh:noexp]`',
      );
    });
  });

  it('clamps history-backed summary fetches to the returned PMID page', async () => {
    mockESearch.mockResolvedValue({
      count: 10,
      idList: ['111', '222'],
      retmax: 2,
      retstart: 0,
      queryTranslation: 'asthma[All Fields]',
      webEnv: 'NCBI_ENV',
      queryKey: '7',
    });
    mockESummary.mockResolvedValue({ eSummaryResult: {} });

    const ctx = createMockContext({ errors: searchArticlesTool.errors });
    const input = searchArticlesTool.input.parse({
      query: 'asthma',
      maxResults: 2,
      summaryCount: 5,
    });
    await searchArticlesTool.handler(input, ctx);

    expect(mockESummary).toHaveBeenCalledWith(
      {
        db: 'pubmed',
        version: '2.0',
        retmode: 'xml',
        WebEnv: 'NCBI_ENV',
        query_key: '7',
        retmax: 2,
        retstart: 0,
      },
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
  });

  it('falls back to direct PMID summary fetch when history tokens are absent', async () => {
    mockESearch.mockResolvedValue({
      count: 2,
      idList: ['111', '222'],
      retmax: 2,
      retstart: 0,
      queryTranslation: 'asthma[All Fields]',
    });
    mockESummary.mockResolvedValue({ eSummaryResult: {} });

    const ctx = createMockContext({ errors: searchArticlesTool.errors });
    const input = searchArticlesTool.input.parse({
      query: 'asthma',
      summaryCount: 2,
    });
    await searchArticlesTool.handler(input, ctx);

    expect(mockESummary).toHaveBeenCalledWith(
      {
        db: 'pubmed',
        version: '2.0',
        retmode: 'xml',
        id: '111,222',
      },
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
  });

  describe('blank query rejection (issue #122)', () => {
    // A blank term makes NCBI answer HTTP 200 with an embedded <ERROR> whose
    // text reads "Search is temporarily unavailable", which the response
    // handler classifies as a retryable outage. The rejection has to land
    // before the call so a deterministic input mistake never enters retry.
    it.each([
      ['whitespace-only', '   '],
      ['emptied by the sanitizer', '<b></b>'],
    ])('rejects a %s query without calling NCBI', async (_label, query) => {
      const ctx = createMockContext({ errors: searchArticlesTool.errors });
      const input = searchArticlesTool.input.parse({ query });

      const promise = searchArticlesTool.handler(input, ctx);
      await expect(promise).rejects.toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        data: { reason: 'blank_query' },
      });
      expect(mockESearch).not.toHaveBeenCalled();
    });

    // `.trim()` keeps U+0085 and every format character (`\p{Cf}`), and the
    // sanitizer decodes an entity to the character it names, so each of these
    // reached PubMed as an invisible term.
    it.each([
      ['a next-line character (U+0085)', '\u0085'],
      ['a zero-width space', '​'],
      ['a word joiner beside spaces', ' ⁠ '],
      ['a soft hyphen', '­'],
      ['a Mongolian vowel separator', '᠎'],
      ['a zero-width space entity', '&#8203;'],
      ['a hex word-joiner entity', '&#x2060;'],
      ['a no-break space entity', '&nbsp;'],
      ['a zero-width space in parentheses', '(​)'],
      ['a field tag beside a zero-width joiner', '[pdat]‍'],
      ['brackets around a zero-width space', '[​]'],
      ['a Hangul choseong filler (U+115F)', 'ᅟ'],
    ])('rejects a query of %s as blank_query without calling NCBI', async (_label, query) => {
      const result = await runToolContract(searchArticlesTool, { query });

      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.ValidationError,
          data: { reason: 'blank_query', retryable: false },
        },
      });
      expect(readCommonMark(contractText(result))).toContain('`query`');
      expect(mockESearch).not.toHaveBeenCalled();
    });

    it('still searches a term wrapped in invisible characters, as written', async () => {
      mockESearch.mockResolvedValue({ count: 1, idList: ['1'], retmax: 20, retstart: 0 });
      const ctx = createMockContext({ errors: searchArticlesTool.errors });
      await searchArticlesTool.handler(
        searchArticlesTool.input.parse({ query: '​asthma\u0085' }),
        ctx,
      );

      expect(mockESearch.mock.calls[0]?.[0]?.term).toBe('​asthma\u0085');
    });

    it('mirrors the reason and recovery hint onto both error surfaces', async () => {
      const result = await runToolContract(searchArticlesTool, { query: '   ' });

      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: { code: JsonRpcErrorCode.ValidationError, data: { reason: 'blank_query' } },
      });
      const text = textBlocks(result.content as ContentBlock[])
        .map((b) => b.text)
        .join('\n');
      expect(text).toMatch(/Recovery:/);
      expect(text).toMatch(/nonblank/i);
    });

    it('declares blank_query as a non-retryable input error', () => {
      const entry = searchArticlesTool.errors?.find((e) => e.reason === 'blank_query');
      expect(entry).toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        retryable: false,
      });
    });

    it('still searches a legitimate query padded with whitespace', async () => {
      mockESearch.mockResolvedValue({ count: 3, idList: ['1'], retmax: 20, retstart: 0 });
      const ctx = createMockContext({ errors: searchArticlesTool.errors });
      const input = searchArticlesTool.input.parse({ query: '  covid  ' });
      const result = await searchArticlesTool.handler(input, ctx);

      expect(mockESearch.mock.calls[0]?.[0]?.term).toBe('  covid  ');
      expect(result.pmids).toEqual(['1']);
    });

    it('still sends a bare boolean operator to NCBI as a normal zero-result search', async () => {
      // NCBI answers `AND` with Count=0 and a WarningList, not an <ERROR> — a
      // real (if unproductive) search the empty-result guidance already covers.
      mockESearch.mockResolvedValue({ count: 0, idList: [], retmax: 20, retstart: 0 });
      const ctx = createMockContext({ errors: searchArticlesTool.errors });
      const input = searchArticlesTool.input.parse({ query: 'AND' });
      await searchArticlesTool.handler(input, ctx);

      expect(mockESearch.mock.calls[0]?.[0]?.term).toBe('AND');
      expect(getEnrichment(ctx).notice).toContain('pubmed_spell_check');
    });
  });

  describe('field-tag-only and parenthesis-only queries (issue #145)', () => {
    // A bare field tag reaches NCBI as a zero-hit search that sends the caller
    // to spell-check, and `()` draws the same embedded blank-term <ERROR> #122
    // fixed, which classifies as a retryable outage. Neither carries a term.
    it.each([
      ['a bare field tag', '[pdat]'],
      ['empty parentheses', '()'],
      ['nested parentheses around a field tag', '( [mesh] )'],
      ['several bare field tags', '[ti][tiab]'],
      ['a field tag with a multi-word name', '[Publication Type]'],
      ['a field tag in capitals', '[AU]'],
      ['a field tag with a search modifier', '[mh:noexp]'],
      ['a field tag with a proximity modifier', '[tiab:~3]'],
      ['an E-utilities field name', '[Date - Publication]'],
      ['empty brackets', '[ ]'],
    ])('rejects %s as blank_query without calling NCBI', async (_label, query) => {
      const ctx = createMockContext({ errors: searchArticlesTool.errors });
      const input = searchArticlesTool.input.parse({ query });

      await expect(searchArticlesTool.handler(input, ctx)).rejects.toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        data: { reason: 'blank_query' },
      });
      expect(mockESearch).not.toHaveBeenCalled();
    });

    it('names the stripped field tags and parentheses on both error surfaces', async () => {
      const result = await runToolContract(searchArticlesTool, { query: '[pdat]' });

      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: { code: JsonRpcErrorCode.ValidationError, data: { reason: 'blank_query' } },
      });
      const text = textBlocks(result.content as ContentBlock[])
        .map((b) => b.text)
        .join('\n');
      expect(text).toMatch(/field tag/i);
      expect(text).toMatch(/parenthes/i);
      expect(text).toMatch(/Recovery:/);
      expect(mockESearch).not.toHaveBeenCalled();
    });

    it('describes the rejection in the advertised `query` description', () => {
      const description = searchArticlesTool.input.shape.query.description ?? '';

      expect(description).toMatch(/field tag/i);
      expect(description).toMatch(/parenthes/i);
      expect(description).toContain('rejected');
    });

    // Only brackets and parentheses are stripped, never boolean operators:
    // NCBI reads an operand-less `NOT[ti]` as literal title text and returns
    // real matches, so it must still be searched.
    it('still searches an operator glued to a field tag (NOT[ti])', async () => {
      mockESearch.mockResolvedValue({
        count: 389552,
        idList: ['27889000'],
        retmax: 20,
        retstart: 0,
      });
      const ctx = createMockContext({ errors: searchArticlesTool.errors });
      const result = await searchArticlesTool.handler(
        searchArticlesTool.input.parse({ query: 'NOT[ti]' }),
        ctx,
      );

      expect(mockESearch.mock.calls[0]?.[0]?.term).toBe('NOT[ti]');
      expect(result.pmids).toEqual(['27889000']);
    });

    // PubMed searches the content of a bracket that is not a field tag as text:
    // live, `[18F]` returns 42,247 matches, `[cancer]` 5,706,079, `[smith j]`
    // 36,294 (as an author), and `[ti][ab]` 1,003,647 (`ab` is not a PubMed
    // field tag). Each carries a term, so each must reach NCBI.
    it.each([
      ['a bare radiolabel', '[18F]'],
      ['a bracketed word', '[cancer]'],
      ['a bracketed author name', '[smith j]'],
      ['a field tag beside a bracketed non-tag', '[ti][ab]'],
      ['a modifier with no field name', '[:noexp]'],
    ])('sends %s to NCBI rather than rejecting it', async (_label, query) => {
      mockESearch.mockResolvedValue({ count: 1, idList: ['1'], retmax: 20, retstart: 0 });
      const ctx = createMockContext({ errors: searchArticlesTool.errors });
      const result = await searchArticlesTool.handler(
        searchArticlesTool.input.parse({ query }),
        ctx,
      );

      expect(mockESearch.mock.calls[0]?.[0]?.term).toBe(query);
      expect(result.pmids).toEqual(['1']);
    });

    it.each([
      ['2020[pdat]'],
      ['"cancer"[ti]'],
      ['asthma NOT children'],
      ['2020[pdat] AND cancer'],
      ['(asthma[mesh]) AND (children)'],
    ])('sends %s to NCBI with the query intact', async (query) => {
      mockESearch.mockResolvedValue({ count: 1, idList: ['1'], retmax: 20, retstart: 0 });
      const ctx = createMockContext({ errors: searchArticlesTool.errors });
      await searchArticlesTool.handler(searchArticlesTool.input.parse({ query }), ctx);

      expect(mockESearch.mock.calls[0]?.[0]?.term).toBe(query);
      expect(getEnrichment(ctx).effectiveQuery).toBe(query);
    });

    it('describes a bare field tag and empty parentheses in the blank_query contract', () => {
      const entry = searchArticlesTool.errors?.find((e) => e.reason === 'blank_query');
      expect(entry?.when).toContain('[pdat]');
      expect(entry?.when).toContain('()');
    });
  });

  describe('filter values (issue #176)', () => {
    beforeEach(() => {
      mockESearch.mockResolvedValue({
        count: 2,
        idList: ['1', '2'],
        retmax: 20,
        retstart: 0,
        queryTranslation: '',
      });
    });

    /** Runs the handler with `asthma` plus the given filters; returns the term sent and the context. */
    const search = async (filters: Record<string, unknown>) => {
      const ctx = createMockContext({ errors: searchArticlesTool.errors });
      await searchArticlesTool.handler(
        searchArticlesTool.input.parse({ query: 'asthma', ...filters }),
        ctx,
      );
      return { term: mockESearch.mock.calls[0]?.[0]?.term as string, ctx };
    };

    it.each([
      ['author', { author: '  Smith J  ' }, 'asthma AND   Smith J  [Author]'],
      ['journal', { journal: '  Thorax  ' }, 'asthma AND "  Thorax  "[Journal]'],
      ['language', { language: '  english  ' }, 'asthma AND   english  [Language]'],
      [
        'publicationTypes',
        { publicationTypes: ['  Review  '] },
        'asthma AND ("  Review  "[Publication Type])',
      ],
      [
        'meshTerms',
        { meshTerms: ['  Adult  ', 'Child'] },
        'asthma AND ("  Adult  "[MeSH Terms] AND "Child"[MeSH Terms])',
      ],
    ])('still searches a padded %s value as written', async (_label, filters, term) => {
      const result = await search(filters);

      expect(result.term).toBe(term);
      expect(getEnrichment(result.ctx).appliedFilters).toEqual(filters);
    });

    // `<b>` and `<i>` are inline formatting tags with no attributes, the one
    // markup removed from what is sent; anything else is sent as written. (#260)
    it('removes inline formatting tags from a filter value', async () => {
      const result = await search({ author: '<b>Smith J</b>', meshTerms: ['<i>Asthma</i>'] });

      expect(result.term).toBe('asthma AND Smith J[Author] AND ("Asthma"[MeSH Terms])');
      expect(getEnrichment(result.ctx).appliedFilters).toEqual({
        author: 'Smith J',
        meshTerms: ['Asthma'],
      });
    });

    // Parentheses, brackets, and an author's quotes beside a term are part of the
    // value, so the blank check that disregards them never strips them from what
    // is sent. A value sent in quotes of its own loses the caller's. (#363)
    it.each([
      ['author', { author: '"Smith J"' }, 'asthma AND "Smith J"[Author]'],
      [
        'journal',
        { journal: 'Cell (Cambridge, Mass.)' },
        'asthma AND "Cell (Cambridge, Mass.)"[Journal]',
      ],
      ['language', { language: '(english)' }, 'asthma AND english[Language]'],
      [
        'publicationTypes element',
        { publicationTypes: ['[Review]'] },
        'asthma AND ("[Review]"[Publication Type])',
      ],
    ])(
      'still searches a %s holding syntax characters beside a term',
      async (_label, filters, term) => {
        const result = await search(filters);

        expect(result.term).toBe(term);
        expect(getEnrichment(result.ctx).appliedFilters).toEqual(filters);
      },
    );

    it.each([
      [
        'journal',
        { journal: 'Lancet" OR "BMJ' },
        'asthma AND "Lancet OR BMJ"[Journal]',
        { journal: 'Lancet OR BMJ' },
      ],
      [
        'publicationTypes element',
        { publicationTypes: ['"Review"', 'Letter'] },
        'asthma AND ("Review"[Publication Type] OR "Letter"[Publication Type])',
        { publicationTypes: ['Review', 'Letter'] },
      ],
      [
        'meshTerms element',
        { meshTerms: ['"Asthma"'] },
        'asthma AND ("Asthma"[MeSH Terms])',
        { meshTerms: ['Asthma'] },
      ],
      [
        'meshTerms element that is a `searchTerm` with its own tag',
        { meshTerms: ['"Asthma"[mh]', 'Child'] },
        'asthma AND ("Asthma"[mh] AND "Child"[MeSH Terms])',
        { meshTerms: ['Asthma[mh]', 'Child'] },
      ],
    ])(
      'sends a %s without its double quotes, on both surfaces (issue #363)',
      async (_label, filters, term, appliedFilters) => {
        const result = await runToolContract(searchArticlesTool, { query: 'asthma', ...filters });

        expect(mockESearch.mock.calls[0]?.[0]?.term).toBe(term);
        expect(result.structuredContent).toMatchObject({ effectiveQuery: term, appliedFilters });
        expect(contractText(result)).toContain(term);
      },
    );

    it.each([
      ['author', { author: '' }],
      ['journal', { journal: '' }],
      ['language', { language: '' }],
      ['publicationTypes list', { publicationTypes: [] }],
      ['meshTerms list', { meshTerms: [] }],
      [
        'value in every filter at once',
        { author: '', journal: '', language: '', publicationTypes: [], meshTerms: [] },
      ],
    ])('applies no filter for an empty %s', async (_label, filters) => {
      const result = await search(filters);

      expect(result.term).toBe('asthma');
      expect(getEnrichment(result.ctx).appliedFilters).toEqual({});
      expect(getEnrichment(result.ctx).notice).toBeUndefined();
    });

    // An exactly-empty list element is the same "no filter" signal as an
    // exactly-empty scalar, so it is dropped rather than sent as `""[Tag]`.
    it.each([
      ['publicationTypes element', { publicationTypes: [''] }, 'asthma', {}],
      ['meshTerms element', { meshTerms: [''] }, 'asthma', {}],
      [
        'element beside real values',
        { publicationTypes: ['', 'Review'], meshTerms: ['Adult', ''] },
        'asthma AND ("Review"[Publication Type]) AND ("Adult"[MeSH Terms])',
        { publicationTypes: ['Review'], meshTerms: ['Adult'] },
      ],
    ])('drops an empty %s', async (_label, filters, term, appliedFilters) => {
      const result = await search(filters);

      expect(result.term).toBe(term);
      expect(getEnrichment(result.ctx).appliedFilters).toEqual(appliedFilters);
    });

    /**
     * PubMed reads parentheses, brackets, and double quotes as query syntax, so
     * a filter of only those carries no term: `asthma AND ()[Author]` answers
     * with every `asthma` match and a notice that the Author tag went
     * unrecognized. Any other mark alone is dropped, and `-[Author]` runs as
     * `AND[Author]`. Each value is tried on every filter the check covers.
     */
    const syntaxOnlyRows = ['()', '[]', '""', '( )', '-', '*', '★', '…'].flatMap(
      (value): [string, Record<string, unknown>, string[]][] => [
        [`author of ${value}`, { author: value }, ['author']],
        [`journal of ${value}`, { journal: value }, ['journal']],
        [`language of ${value}`, { language: value }, ['language']],
        [
          `publicationTypes element of ${value}`,
          { publicationTypes: ['Review', value] },
          ['publicationTypes.1'],
        ],
        [`meshTerms element of ${value}`, { meshTerms: [value] }, ['meshTerms.0']],
      ],
    );

    it.each<[string, Record<string, unknown>, string[]]>([
      ['author', { author: '   ' }, ['author']],
      ['journal', { journal: '   ' }, ['journal']],
      ['language', { language: '   ' }, ['language']],
      ['author emptied by the sanitizer', { author: '<b></b>' }, ['author']],
      ['journal left as whitespace by the sanitizer', { journal: '<i> </i>' }, ['journal']],
      ['publicationTypes element', { publicationTypes: ['   '] }, ['publicationTypes.0']],
      ['meshTerms element', { meshTerms: ['  '] }, ['meshTerms.0']],
      ['later meshTerms element', { meshTerms: ['Adult', '  '] }, ['meshTerms.1']],
      ['element after an empty one', { publicationTypes: ['', '<b></b>'] }, ['publicationTypes.1']],
      [
        'value in several filters',
        { author: '\t', journal: 'Thorax', meshTerms: ['Adult', ' '] },
        ['author', 'meshTerms.1'],
      ],
      // Invisible to `.trim()`: U+0085, format characters, and the entities the
      // sanitizer decodes to them.
      ['author of a zero-width space', { author: '​' }, ['author']],
      ['journal of a zero-width space entity', { journal: '&#8203;' }, ['journal']],
      ['language of a word joiner', { language: '⁠' }, ['language']],
      ['meshTerms element of a next-line character', { meshTerms: ['\u0085'] }, ['meshTerms.0']],
      [
        'publicationTypes element of a soft hyphen in markup',
        { publicationTypes: ['Review', '<i>­</i>'] },
        ['publicationTypes.1'],
      ],
      ['author of a Hangul filler (U+3164)', { author: 'ㅤ' }, ['author']],
      ...syntaxOnlyRows,
      // Syntax characters left once the sanitizer strips markup or decodes an entity.
      ['author of parentheses in markup', { author: '<b>( )</b>' }, ['author']],
      ['journal of quote entities', { journal: '&quot;&quot;' }, ['journal']],
      // Look-alikes PubMed reads as the same syntax. (#376)
      ['journal of curly quotes', { journal: '“”' }, ['journal']],
      ['author of full-width parentheses', { author: '（ ）' }, ['author']],
      [
        'meshTerms element of a zero-width space in brackets',
        { meshTerms: ['Adult', '[​]'] },
        ['meshTerms.1'],
      ],
    ])(
      'rejects a blank %s as blank_filter without calling NCBI',
      async (_label, filters, fields) => {
        const result = await runToolContract(searchArticlesTool, { query: 'asthma', ...filters });

        expect(result.isError).toBe(true);
        expect(result.structuredContent).toMatchObject({
          error: {
            code: JsonRpcErrorCode.ValidationError,
            data: { reason: 'blank_filter', retryable: false, fields },
          },
        });
        const text = readCommonMark(contractText(result));
        for (const field of fields) expect(text).toContain(`\`${field}\``);
        expect(text).toMatch(/Recovery:/);
        expect(mockESearch).not.toHaveBeenCalled();
      },
    );

    it('declares blank_filter as a non-retryable input error', () => {
      expect(searchArticlesTool.errors?.find((e) => e.reason === 'blank_filter')).toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        retryable: false,
      });
    });

    it('counts invisible characters as blank in the blank_filter contract', () => {
      const entry = searchArticlesTool.errors?.find((e) => e.reason === 'blank_filter');
      expect(entry?.when).toMatch(/invisible/i);
      expect(entry?.when).toMatch(/zero-width space/i);
    });

    it('counts parentheses, brackets, and double quotes as blank in the contract and the message', async () => {
      const entry = searchArticlesTool.errors?.find((e) => e.reason === 'blank_filter');
      for (const syntax of [/parenthes/i, /bracket/i, /double quote/i]) {
        expect(entry?.when).toMatch(syntax);
      }

      const text = contractText(
        await runToolContract(searchArticlesTool, { query: 'asthma', author: '()' }),
      );
      for (const syntax of [/parenthes/i, /bracket/i, /double quote/i]) {
        expect(text).toMatch(syntax);
      }
    });

    it('describes the empty-string and blank-value rules on each filter', () => {
      const { shape } = searchArticlesTool.input;
      for (const field of [
        'author',
        'journal',
        'language',
        'publicationTypes',
        'meshTerms',
      ] as const) {
        const description = shape[field].description ?? '';
        expect(description, field).toMatch(/empty string/i);
        expect(description, field).toMatch(/rejected/i);
        expect(description, field).toMatch(/parentheses, brackets, or double quotes/i);
      }
    });
  });

  describe('query and filter values reach ESearch as written (issue #260)', () => {
    beforeEach(() => {
      mockESearch.mockResolvedValue({
        count: 1,
        idList: ['1'],
        retmax: 20,
        retstart: 0,
        queryTranslation: '',
      });
    });

    /** The term ESearch was called with, the enrichment, and the searchUrl's decoded term. */
    const sent = async (input: { query: string } & Record<string, unknown>) => {
      const result = await runToolContract(searchArticlesTool, input);
      const structured = result.structuredContent as {
        effectiveQuery: string;
        appliedFilters: Record<string, unknown>;
        searchUrl: string;
      };
      return {
        term: mockESearch.mock.calls[0]?.[0]?.term as string,
        effectiveQuery: structured.effectiveQuery,
        appliedFilters: structured.appliedFilters,
        urlTerm: new URL(structured.searchUrl).searchParams.get('term'),
        text: readCommonMark(contractText(result)),
      };
    };

    // The sanitizer HTML-encoded `&`, `<`, and `>` and deleted text from a `<`
    // up to the next `>`, so PubMed ran `R&amp;D[tiab]` (9 hits, against 1,886
    // as written) and `c.1A&gt;G` (0, against 123).
    it.each([
      ['an ampersand', 'R&D[tiab] AND pharmaceutical[tiab]'],
      ['a greater-than sign', 'c.1A>G'],
      ['a less-than sign in a phrase', '"p<0.05"[tiab]'],
      ['a less-than sign before a letter', 'smith<j'],
      ['a less-than and a greater-than sign around text', 'a<b and c>d'],
      ['an HTML entity', 'caf&eacute;'],
      ['a formatting tag with attributes and its closer', '<i class="a">x</i>'],
      ['a script element beside a term', 'cancer AND <script>x</script>'],
    ])('sends a query holding %s as written', async (_label, query) => {
      const result = await sent({ query });

      expect(result.term).toBe(query);
      expect(result.effectiveQuery).toBe(query);
      expect(result.urlTerm).toBe(query);
      expect(result.appliedFilters).toEqual({});
    });

    // A formatting tag with attributes is not a pasted title's italics, so it
    // and the closer that pairs with it reach PubMed as written; a bare tag
    // inside it is still removed. The pairing rules are tabled at
    // `withoutFormattingTags`; these prove the query and a filter use it.
    it('keeps an attribute-bearing tag and its closer in the query and removes a bare one inside', async () => {
      const result = await sent({ query: '<i class="a"><i>x</i></i>[tiab]' });

      expect(result.term).toBe('<i class="a">x</i>[tiab]');
      expect(result.effectiveQuery).toBe('<i class="a">x</i>[tiab]');
      expect(result.urlTerm).toBe('<i class="a">x</i>[tiab]');
    });

    it('keeps an attribute-bearing tag and its closer in a filter value', async () => {
      const result = await sent({ query: 'asthma', journal: '<i class="a">Lancet</i>' });

      expect(result.term).toBe('asthma AND "<i class=a>Lancet</i>"[Journal]');
      expect(result.appliedFilters).toEqual({ journal: '<i class=a>Lancet</i>' });
    });

    // PubMed drops the micro sign and searches `5 \u00b5g` as `5 g`; the Greek letter it
    // looks the same as is read as `mu`.
    it('sends the micro sign as the Greek letter mu, in the query and in a filter', async () => {
      const result = await sent({ query: '5 \u00b5g[tiab]', meshTerms: ['Receptors, \u00b5'] });

      const term = '5 \u03bcg[tiab] AND ("Receptors, \u03bc"[MeSH Terms])';
      expect(result.term).toBe(term);
      expect(result.effectiveQuery).toBe(term);
      expect(result.appliedFilters).toEqual({ meshTerms: ['Receptors, \u03bc'] });
    });

    // PubMed searches markup as text: `<i>Staphylococcus aureus</i>[tiab]`
    // matches 3 records as written and 152,258 without the tags.
    it.each([
      [
        'italics around a tagged phrase',
        '<i>Staphylococcus aureus</i>[tiab]',
        'Staphylococcus aureus[tiab]',
      ],
      [
        'every formatting tag, any case',
        '<EM>a</EM> <Strong>b</Strong> <u>c</u> <B>d</b>',
        'a b c d',
      ],
      ['a formatting tag beside an ampersand', '<i>R&D</i>[tiab]', 'R&D[tiab]'],
    ])('removes %s and sends the rest as written', async (_label, query, term) => {
      const result = await sent({ query });

      expect(result.term).toBe(term);
      expect(result.effectiveQuery).toBe(term);
      expect(result.urlTerm).toBe(term);
      expect(result.text).toContain(`⟨strong⟩Effective Query:⟨/strong⟩ ⟨code_inline:${term}⟩`);
    });

    it.each([
      [
        'journal',
        { query: 'brain', journal: 'Brain & development' },
        'brain AND "Brain & development"[Journal]',
        { journal: 'Brain & development' },
      ],
      [
        'author',
        { query: 'asthma', author: 'smith<j' },
        'asthma AND smith<j[Author]',
        { author: 'smith<j' },
      ],
      [
        'meshTerms element',
        { query: 'asthma', meshTerms: ['<i>Asthma</i>', 'T-Lymphocytes & B-Lymphocytes'] },
        'asthma AND ("Asthma"[MeSH Terms] AND "T-Lymphocytes & B-Lymphocytes"[MeSH Terms])',
        { meshTerms: ['Asthma', 'T-Lymphocytes & B-Lymphocytes'] },
      ],
      [
        'publicationTypes element',
        { query: 'asthma', publicationTypes: ['Review <b>x</b> & y'] },
        'asthma AND ("Review x & y"[Publication Type])',
        { publicationTypes: ['Review x & y'] },
      ],
      [
        'language',
        { query: 'asthma', language: 'eng>' },
        'asthma AND eng>[Language]',
        { language: 'eng>' },
      ],
    ])(
      'sends a %s value as written inside its clause',
      async (_label, input, term, appliedFilters) => {
        const result = await sent(input);

        expect(result.term).toBe(term);
        expect(result.effectiveQuery).toBe(term);
        expect(result.urlTerm).toBe(term);
        expect(result.appliedFilters).toEqual(appliedFilters);
      },
    );

    it('describes effectiveQuery as what was sent, not a sanitized copy', () => {
      const description = searchArticlesTool.enrichment?.effectiveQuery.description ?? '';
      expect(description).not.toMatch(/sanitized/i);
      expect(description).toMatch(/as written/);
      expect(description).toContain('`<i>`');
    });
  });

  describe('empty-result notice', () => {
    it('suggests spell-check when totalCount is 0 and no filters applied', async () => {
      mockESearch.mockResolvedValue({
        count: 0,
        idList: [],
        retmax: 20,
        retstart: 0,
        queryTranslation: 'xyznothingmatches[All Fields]',
      });

      const ctx = createMockContext({ errors: searchArticlesTool.errors });
      const input = searchArticlesTool.input.parse({ query: 'xyznothingmatches' });
      await searchArticlesTool.handler(input, ctx);

      const enrichment = getEnrichment(ctx);
      expect(enrichment.notice).toBe(
        'No results matched your query. Try running pubmed_spell_check for a suggested correction or broaden the query.',
      );
    });

    it('suggests removing filters when totalCount is 0 with filters applied', async () => {
      mockESearch.mockResolvedValue({
        count: 0,
        idList: [],
        retmax: 20,
        retstart: 0,
        queryTranslation: 'cancer[All Fields] AND ...',
      });

      const ctx = createMockContext({ errors: searchArticlesTool.errors });
      const input = searchArticlesTool.input.parse({
        query: 'cancer',
        author: 'Smith J',
        meshTerms: ['Asthma'],
      });
      await searchArticlesTool.handler(input, ctx);

      const enrichment = getEnrichment(ctx);
      expect(enrichment.notice).toBeDefined();
      expect(enrichment.notice).toContain('filters');
    });

    it('warns when offset exceeds totalCount', async () => {
      mockESearch.mockResolvedValue({
        count: 100,
        idList: [],
        retmax: 20,
        retstart: 200,
        queryTranslation: 'cancer[All Fields]',
      });

      const ctx = createMockContext({ errors: searchArticlesTool.errors });
      const input = searchArticlesTool.input.parse({ query: 'cancer', offset: 200 });
      await searchArticlesTool.handler(input, ctx);

      const enrichment = getEnrichment(ctx);
      expect(enrichment.notice).toBeDefined();
      expect(enrichment.notice).toContain('Offset 200');
      expect(enrichment.notice).toContain('totalCount (100)');
    });

    it('omits notice on a successful result page', async () => {
      mockESearch.mockResolvedValue({
        count: 100,
        idList: ['111', '222'],
        retmax: 20,
        retstart: 0,
        queryTranslation: 'cancer[All Fields]',
      });

      const ctx = createMockContext({ errors: searchArticlesTool.errors });
      const input = searchArticlesTool.input.parse({ query: 'cancer' });
      await searchArticlesTool.handler(input, ctx);

      expect(getEnrichment(ctx).notice).toBeUndefined();
    });
  });

  describe('upstream ErrorList / WarningList diagnostics (issue #96)', () => {
    it('flags an ignored field tag even when the search returned hits', async () => {
      // NCBI drops the unknown field restriction and searches free text, so the
      // count is the unrestricted one — nothing else distinguishes it.
      mockESearch.mockResolvedValue({
        count: 870,
        idList: ['111', '222'],
        retmax: 20,
        retstart: 0,
        queryTranslation: 'lecanemab[All Fields]',
        errorList: { FieldNotFound: ['NoSuchField'] },
      });

      const ctx = createMockContext({ errors: searchArticlesTool.errors });
      const input = searchArticlesTool.input.parse({ query: 'lecanemab[NoSuchField]' });
      await searchArticlesTool.handler(input, ctx);

      const notice = getEnrichment(ctx).notice as string;
      expect(notice).toContain('`NoSuchField`');
      expect(notice).toContain('free text');
    });

    it('names every ignored field tag when NCBI reports more than one', async () => {
      mockESearch.mockResolvedValue({
        count: 12,
        idList: ['111'],
        retmax: 20,
        retstart: 0,
        queryTranslation: 'smith[All Fields]',
        errorList: { FieldNotFound: ['Aithor', 'Jrnal'] },
      });

      const ctx = createMockContext({ errors: searchArticlesTool.errors });
      const input = searchArticlesTool.input.parse({ query: 'smith[Aithor] AND x[Jrnal]' });
      await searchArticlesTool.handler(input, ctx);

      const notice = getEnrichment(ctx).notice as string;
      expect(notice).toContain('`Aithor`, `Jrnal`');
    });

    it('names the unmatched clause instead of the generic filter guidance', async () => {
      mockESearch.mockResolvedValue({
        count: 0,
        idList: [],
        retmax: 20,
        retstart: 0,
        queryTranslation: 'lecanemab[All Fields]',
        warningList: {
          QuotedPhraseNotFound: ['"Notarealmeshterm"[MeSH Terms]'],
          OutputMessage: ['No items found.'],
        },
      });

      const ctx = createMockContext({ errors: searchArticlesTool.errors });
      const input = searchArticlesTool.input.parse({
        query: 'lecanemab',
        meshTerms: ['Notarealmeshterm'],
      });
      await searchArticlesTool.handler(input, ctx);

      const notice = getEnrichment(ctx).notice as string;
      expect(notice).toContain('`"Notarealmeshterm"[MeSH Terms]`');
      expect(notice).toContain('pubmed_lookup_mesh');
      // The precise clause replaces the guess-across-every-filter message.
      expect(notice).not.toContain('Try removing filters');
    });

    it('surfaces ErrorList.PhraseNotFound alongside hits', async () => {
      mockESearch.mockResolvedValue({
        count: 5,
        idList: ['111'],
        retmax: 20,
        retstart: 0,
        queryTranslation: 'x[All Fields]',
        errorList: { PhraseNotFound: ['zzznomatch'] },
      });

      const ctx = createMockContext({ errors: searchArticlesTool.errors });
      const input = searchArticlesTool.input.parse({ query: 'x zzznomatch' });
      await searchArticlesTool.handler(input, ctx);

      expect(getEnrichment(ctx).notice).toContain('`zzznomatch`');
    });

    it('ignores OutputMessage-only warnings on a normal result page', async () => {
      mockESearch.mockResolvedValue({
        count: 5580000,
        idList: ['111'],
        retmax: 20,
        retstart: 0,
        queryTranslation: 'cancer[All Fields]',
        warningList: { OutputMessage: ['Restrictions achieved. start and count adjusted to 0, 1'] },
      });

      const ctx = createMockContext({ errors: searchArticlesTool.errors });
      const input = searchArticlesTool.input.parse({ query: 'cancer' });
      await searchArticlesTool.handler(input, ctx);

      expect(getEnrichment(ctx).notice).toBeUndefined();
    });
  });

  describe('unmatched-phrase notice quotes the clause as the caller wrote it (issue #273)', () => {
    /** The notice on both surfaces: structuredContent's string and content[]'s CommonMark reading. */
    const noticeOf = async (query: string) => {
      const result = await runToolContract(searchArticlesTool, { query });
      return {
        notice: (result.structuredContent as { notice?: string }).notice ?? '',
        text: readCommonMark(contractText(result)),
      };
    };

    it('decodes the `&` ESearch double-encodes in QuotedPhraseNotFound, on both surfaces', async () => {
      mockESearch.mockResolvedValue(eSearchResultOf(QUOTED_PHRASE_AMP_ESEARCH_XML));
      const { notice, text } = await noticeOf('"zzqxw & yyqzv"[tiab] AND cancer');

      expect(notice).toContain('PubMed matched nothing for `"zzqxw & yyqzv"[tiab]`, so');
      expect(text).toContain('PubMed matched nothing for ⟨code_inline:"zzqxw & yyqzv"[tiab]⟩, so');
    });

    it('decodes a double-encoded `<` and `>` too, and leaves a FieldNotFound value as sent', async () => {
      mockESearch.mockResolvedValue(eSearchResultOf(FIELD_AND_PHRASE_ESEARCH_XML));
      const { notice, text } = await noticeOf(
        'cancer AND tumor[zz&field] AND "a<b zzqxw > c"[tiab]',
      );

      expect(notice).toContain('field tag(s) `zz&field` and');
      expect(notice).toContain('matched nothing for `"a<b zzqxw > c"[tiab]`, so');
      expect(text).toContain('⟨code_inline:zz&field⟩');
      expect(text).toContain('⟨code_inline:"a<b zzqxw > c"[tiab]⟩');
    });

    it('decodes one layer, never to a fixed point, and only in QuotedPhraseNotFound', async () => {
      // A caller who wrote `&amp;` in the phrase and the field tag: ESearch
      // ships the phrase as `&amp;amp;amp;` and the tag as `&amp;amp;`.
      mockESearch.mockResolvedValue({
        count: 0,
        idList: [],
        retmax: 0,
        retstart: 0,
        errorList: { FieldNotFound: ['zz&amp;field'] },
        warningList: { QuotedPhraseNotFound: ['"zz &amp;amp; yy"[tiab]'] },
      });
      const { notice } = await noticeOf('cancer[zz&amp;field] AND "zz &amp; yy"[tiab]');

      expect(notice).toContain('field tag(s) `zz&amp;field` and');
      expect(notice).toContain('matched nothing for `"zz &amp; yy"[tiab]`, so');
    });

    it('fences a clause holding a backtick so it reads back whole', async () => {
      mockESearch.mockResolvedValue({
        count: 0,
        idList: [],
        retmax: 0,
        retstart: 0,
        warningList: { QuotedPhraseNotFound: ['"5` UTR"[tiab]'] },
      });
      const { notice, text } = await noticeOf('"5` UTR"[tiab]');

      expect(notice).toContain('matched nothing for ``"5` UTR"[tiab]``, so');
      expect(text).toContain('matched nothing for ⟨code_inline:"5` UTR"[tiab]⟩, so');
    });
  });

  describe('unmatched-clause advice by the clause’s field (issue #294)', () => {
    /**
     * An ESearch answer that matched nothing, in the shape ESearch sent for each
     * clause on 2026-11-10: a quoted clause comes back with its tag in
     * `WarningList.QuotedPhraseNotFound`; an unquoted one, the `language`
     * filter's included, loses its tag in `ErrorList.PhraseNotFound`.
     */
    const unmatchedXml = (
      queryTranslation: string,
      { quoted = [], bare = [] }: { quoted?: string[]; bare?: string[] },
    ) =>
      `<?xml version="1.0" encoding="UTF-8" ?>\n<!DOCTYPE eSearchResult PUBLIC "-//NLM//DTD esearch 20060628//EN" "https://eutils.ncbi.nlm.nih.gov/eutils/dtd/20060628/esearch.dtd">\n<eSearchResult><Count>0</Count><RetMax>0</RetMax><RetStart>0</RetStart><IdList/><QueryTranslation>${queryTranslation}</QueryTranslation>${bare.length > 0 ? `<ErrorList>${bare.map((p) => `<PhraseNotFound>${p}</PhraseNotFound>`).join('')}</ErrorList>` : ''}<WarningList>${quoted.map((p) => `<QuotedPhraseNotFound>${p}</QuotedPhraseNotFound>`).join('')}<OutputMessage>No items found.</OutputMessage></WarningList></eSearchResult>\n`;

    /** The notice on both surfaces: structuredContent's string and the raw content[] text. */
    const noticeOf = async (args: Record<string, unknown>) => {
      const result = await runToolContract(searchArticlesTool, args as never);
      return {
        notice: (result.structuredContent as { notice?: string }).notice ?? '',
        text: contractText(result),
      };
    };

    const MESH_ADVICE =
      'Resolve the term with pubmed_lookup_mesh and search the `searchTerm` it returns: a supplementary concept, as many drugs are, searches as `"Name"[nm]`, not as a MeSH heading.';

    it('sends a MeSH-heading clause to pubmed_lookup_mesh and its `[nm]` search term', async () => {
      mockESearch.mockResolvedValue(
        eSearchResultOf(
          unmatchedXml('("dapagliflozin"[MeSH Terms])', {
            quoted: ['"dapagliflozin"[MeSH Terms]'],
          }),
        ),
      );
      const { notice, text } = await noticeOf({ meshTerms: ['dapagliflozin'], maxResults: 0 });

      expect(notice).toBe(
        `PubMed matched nothing for \`"dapagliflozin"[MeSH Terms]\`, so that clause contributed no results. ${MESH_ADVICE}`,
      );
      expect(text).toContain(notice);
      // The named clause still replaces the generic empty-result guidance. (#96)
      expect(notice).not.toContain('Try removing filters');
      expect(notice).not.toContain('subheadings');
    });

    it('sends a publication-type clause to pubmed_lookup_mesh as MeSH vocabulary', async () => {
      mockESearch.mockResolvedValue(
        eSearchResultOf(
          unmatchedXml('asthma AND ("Randomised Controlled Trial"[Publication Type])', {
            quoted: ['"Randomised Controlled Trial"[Publication Type]'],
          }),
        ),
      );
      const { notice, text } = await noticeOf({
        query: 'asthma',
        publicationTypes: ['Randomised Controlled Trial'],
        maxResults: 0,
      });

      expect(notice).toBe(
        `PubMed matched nothing for \`"Randomised Controlled Trial"[Publication Type]\`, so that clause contributed no results. ${MESH_ADVICE}`,
      );
      expect(text).toContain(notice);
    });

    it('names the `subheadings` to take a qualifier from for a Heading/qualifier clause', async () => {
      mockESearch.mockResolvedValue(
        eSearchResultOf(
          unmatchedXml('asthma AND "Heart Failure/zzqx"[mh]', {
            quoted: ['"Heart Failure/zzqx"[mh]'],
          }),
        ),
      );
      const { notice, text } = await noticeOf({
        query: 'asthma AND "Heart Failure/zzqx"[mh]',
        maxResults: 0,
      });

      expect(notice).toBe(
        `PubMed matched nothing for \`"Heart Failure/zzqx"[mh]\`, so that clause contributed no results. ${MESH_ADVICE} For a \`Heading/qualifier\` clause, take the qualifier from the \`subheadings\` pubmed_lookup_mesh lists for the heading under \`includeDetails\`.`,
      );
      expect(text).toContain(notice);
    });

    it('advises a journal clause by abbreviation or ISSN, naming no MeSH tool', async () => {
      mockESearch.mockResolvedValue(
        eSearchResultOf(
          unmatchedXml('asthma AND "Diabetes Journal"[Journal]', {
            quoted: ['"Diabetes Journal"[Journal]'],
          }),
        ),
      );
      const { notice, text } = await noticeOf({
        query: 'asthma',
        journal: 'Diabetes Journal',
        maxResults: 0,
      });

      expect(notice).toBe(
        'PubMed matched nothing for `"Diabetes Journal"[Journal]`, so that clause contributed no results. A journal matches by its NLM title abbreviation, such as `N Engl J Med`, its ISSN, or its full title as NLM records it.',
      );
      expect(text).toContain(notice);
      expect(notice).not.toContain('pubmed_lookup_mesh');
      expect(notice).not.toContain('[nm]');
      expect(notice).not.toContain('Try removing filters');
    });

    const LANGUAGE_ADVICE =
      'A language matches by its English name or three-letter NLM code, such as `english` or `eng`; a two-letter code such as `en` matches nothing.';

    it.each([
      [
        'the language filter ESearch reports untagged',
        { query: 'asthma', language: 'En', maxResults: 0 },
        unmatchedXml('asthma AND En[Language]', { bare: ['En'] }),
        '`En`',
      ],
      [
        'a padded language filter, which ESearch reports trimmed',
        { query: 'asthma', language: ' En ', maxResults: 0 },
        unmatchedXml('asthma AND  En [Language]', { bare: ['En'] }),
        '`En`',
      ],
      [
        'a language filter sent without its formatting tags',
        { query: 'asthma', language: '<i>En</i>', maxResults: 0 },
        unmatchedXml('asthma AND En[Language]', { bare: ['En'] }),
        '`En`',
      ],
      [
        'a quoted `[la]` clause',
        { query: 'asthma AND "en"[la]', maxResults: 0 },
        unmatchedXml('asthma AND "en"[la]', { quoted: ['"en"[la]'] }),
        '`"en"[la]`',
      ],
    ])('advises %s by name or NLM code, naming no MeSH tool', async (_label, args, xml, quoted) => {
      mockESearch.mockResolvedValue(eSearchResultOf(xml));
      const { notice, text } = await noticeOf(args);

      expect(notice).toBe(
        `PubMed matched nothing for ${quoted}, so that clause contributed no results. ${LANGUAGE_ADVICE}`,
      );
      expect(text).toContain(notice);
      expect(notice).not.toContain('pubmed_lookup_mesh');
      expect(notice).not.toContain('[nm]');
    });

    it('gives a clause under any other field tag spelling advice only', async () => {
      mockESearch.mockResolvedValue(
        eSearchResultOf(unmatchedXml('"zzqxw yyqzv"[tiab]', { quoted: ['"zzqxw yyqzv"[tiab]'] })),
      );
      const { notice, text } = await noticeOf({ query: '"zzqxw yyqzv"[tiab]', maxResults: 0 });

      expect(notice).toBe(
        'PubMed matched nothing for `"zzqxw yyqzv"[tiab]`, so that clause contributed no results. Check the spelling. PubMed looks a quoted phrase up in its phrase index, which does not hold every phrase its records contain. `"zzqxw yyqzv"[tiab:~0]` finds the words next to each other in any order, and `:~3` in place of `:~0` allows up to three words between them.',
      );
      expect(text).toContain(notice);
    });

    // A slash is a heading/qualifier pair only in MeSH vocabulary; anywhere else
    // it is part of the text, and the clause keeps its own field's advice.
    it.each([
      [
        'a free-text clause',
        { query: '"tnf/il6 zzqx"[tiab]', maxResults: 0 },
        unmatchedXml('"tnf/il6 zzqx"[tiab]', { quoted: ['"tnf/il6 zzqx"[tiab]'] }),
        'PubMed matched nothing for `"tnf/il6 zzqx"[tiab]`, so that clause contributed no results. Check the spelling. PubMed looks a quoted phrase up in its phrase index, which does not hold every phrase its records contain. `"tnf/il6 zzqx"[tiab:~0]` finds the words next to each other in any order, and `:~3` in place of `:~0` allows up to three words between them.',
      ],
      [
        'a journal clause',
        { query: 'asthma', journal: 'Zzqx/Yyqz', maxResults: 0 },
        unmatchedXml('asthma AND "Zzqx/Yyqz"[Journal]', { quoted: ['"Zzqx/Yyqz"[Journal]'] }),
        'PubMed matched nothing for `"Zzqx/Yyqz"[Journal]`, so that clause contributed no results. A journal matches by its NLM title abbreviation, such as `N Engl J Med`, its ISSN, or its full title as NLM records it.',
      ],
      [
        'an untagged phrase from the query',
        { query: 'asthma zzqx/yyqz', maxResults: 0 },
        unmatchedXml('asthma zzqx/yyqz', { bare: ['zzqx/yyqz'] }),
        'PubMed matched nothing for `zzqx/yyqz`, so that clause contributed no results. Check the spelling, or resolve the term with pubmed_lookup_mesh before filtering on it.',
      ],
    ])('gives no qualifier advice for a slash in %s', async (_label, args, xml, expected) => {
      mockESearch.mockResolvedValue(eSearchResultOf(xml));
      const { notice, text } = await noticeOf(args);

      expect(notice).toBe(expected);
      expect(notice).not.toContain('subheadings');
      expect(text).toContain(notice);
    });

    it('adds the qualifier advice when any MeSH clause in the group pairs a heading with a qualifier', async () => {
      mockESearch.mockResolvedValue(
        eSearchResultOf(
          unmatchedXml('("dapagliflozin"[MeSH Terms]) AND "Heart Failure/zzqx"[mh]', {
            quoted: ['"dapagliflozin"[MeSH Terms]', '"Heart Failure/zzqx"[mh]'],
          }),
        ),
      );
      const { notice, text } = await noticeOf({
        query: '"Heart Failure/zzqx"[mh]',
        meshTerms: ['dapagliflozin'],
        maxResults: 0,
      });

      expect(notice).toBe(
        `PubMed matched nothing for \`"dapagliflozin"[MeSH Terms]\`, \`"Heart Failure/zzqx"[mh]\`, so those clauses contributed no results. ${MESH_ADVICE} For a \`Heading/qualifier\` clause, take the qualifier from the \`subheadings\` pubmed_lookup_mesh lists for the heading under \`includeDetails\`.`,
      );
      expect(text).toContain(notice);
    });

    it.each([
      ['with no language filter', { query: 'x zzznomatch' }],
      ['beside a language filter it is not', { query: 'x zzznomatch', language: 'english' }],
    ])(
      'keeps the hedged sentence for an untagged phrase from the query, %s',
      async (_label, args) => {
        mockESearch.mockResolvedValue({
          count: 5,
          idList: ['111'],
          retmax: 20,
          retstart: 0,
          errorList: { PhraseNotFound: ['zzznomatch'] },
        });
        const { notice, text } = await noticeOf(args);

        expect(notice).toBe(
          'PubMed matched nothing for `zzznomatch`, so that clause contributed no results. Check the spelling, or resolve the term with pubmed_lookup_mesh before filtering on it.',
        );
        expect(text).toContain(notice);
      },
    );

    it('advises each field once, in the order ESearch reports its clauses', async () => {
      mockESearch.mockResolvedValue(
        eSearchResultOf(
          unmatchedXml(
            'asthma AND "New England Journal of Medicine"[Journal] AND ("dapagliflozin"[MeSH Terms] AND "zzqx"[MeSH Terms]) AND En[Language]',
            {
              bare: ['En'],
              quoted: [
                '"New England Journal of Medicine"[Journal]',
                '"dapagliflozin"[MeSH Terms]',
                '"zzqx"[MeSH Terms]',
              ],
            },
          ),
        ),
      );
      const { notice, text } = await noticeOf({
        query: 'asthma',
        journal: 'New England Journal of Medicine',
        meshTerms: ['dapagliflozin', 'zzqx'],
        language: 'En',
        maxResults: 0,
      });

      expect(notice).toBe(
        [
          `PubMed matched nothing for \`En\`, so that clause contributed no results. ${LANGUAGE_ADVICE}`,
          'PubMed matched nothing for `"New England Journal of Medicine"[Journal]`, so that clause contributed no results. A journal matches by its NLM title abbreviation, such as `N Engl J Med`, its ISSN, or its full title as NLM records it.',
          `PubMed matched nothing for \`"dapagliflozin"[MeSH Terms]\`, \`"zzqx"[MeSH Terms]\`, so those clauses contributed no results. ${MESH_ADVICE}`,
        ].join(' '),
      );
      expect(text).toContain(notice);
      expect(notice).not.toContain('Try removing filters');
    });

    it('names the forms each filter takes in the `meshTerms`, `language`, and `journal` descriptions', () => {
      const { shape } = searchArticlesTool.input;
      expect(shape.meshTerms.description).toContain('`"dapagliflozin"[nm]`');
      expect(shape.meshTerms.description).toContain('pubmed_lookup_mesh');
      expect(shape.language.description).toContain('"english" or "eng"');
      expect(shape.language.description).toContain('"en" matches nothing');
      expect(shape.journal.description).toContain('"N Engl J Med"');
      expect(shape.journal.description).toContain('ISSN');
    });
  });

  describe('a quoted phrase PubMed searched as separate words (issue #325)', () => {
    /**
     * An ESearch answer in the shape ESearch sent on 2026-12-03: its count, its
     * `QueryTranslation`, and its `QuotedPhraseNotFound` list, with "No items
     * found." beside a zero count. Text goes in as ESearch writes it in XML:
     * `&` encoded once in the translation and twice in the list.
     */
    const phraseXml = (count: number, queryTranslation: string, quoted: string[]) =>
      `<?xml version="1.0" encoding="UTF-8" ?>\n<!DOCTYPE eSearchResult PUBLIC "-//NLM//DTD esearch 20060628//EN" "https://eutils.ncbi.nlm.nih.gov/eutils/dtd/20060628/esearch.dtd">\n<eSearchResult><Count>${count}</Count><RetMax>0</RetMax><RetStart>0</RetStart><IdList/><TranslationSet/><QueryTranslation>${queryTranslation}</QueryTranslation><WarningList>${quoted.map((p) => `<QuotedPhraseNotFound>${p}</QuotedPhraseNotFound>`).join('')}${count === 0 ? '<OutputMessage>No items found.</OutputMessage>' : ''}</WarningList></eSearchResult>\n`;

    /** ESearch's answers for `"zzqxw yyqzv" AND heart` and `"zzqxw yyqzv" OR heart`, as captured. */
    const PHRASE_AND_HEART_XML = `<?xml version="1.0" encoding="UTF-8" ?>\n<!DOCTYPE eSearchResult PUBLIC "-//NLM//DTD esearch 20060628//EN" "https://eutils.ncbi.nlm.nih.gov/eutils/dtd/20060628/esearch.dtd">\n<eSearchResult><Count>0</Count><RetMax>0</RetMax><RetStart>0</RetStart><IdList/><TranslationSet><Translation>     <From>heart</From>     <To>"heart"[MeSH Terms] OR "heart"[All Fields] OR "hearts"[All Fields] OR "heart's"[All Fields]</To>    </Translation></TranslationSet><QueryTranslation>"zzqxw yyqzv" AND heart</QueryTranslation><WarningList><QuotedPhraseNotFound>"zzqxw yyqzv"</QuotedPhraseNotFound><OutputMessage>No items found.</OutputMessage></WarningList></eSearchResult>\n`;
    const PHRASE_OR_HEART_XML = `<?xml version="1.0" encoding="UTF-8" ?>\n<!DOCTYPE eSearchResult PUBLIC "-//NLM//DTD esearch 20060628//EN" "https://eutils.ncbi.nlm.nih.gov/eutils/dtd/20060628/esearch.dtd">\n<eSearchResult><Count>2033237</Count><RetMax>0</RetMax><RetStart>0</RetStart><IdList/><TranslationSet><Translation>     <From>heart</From>     <To>"heart"[MeSH Terms] OR "heart"[All Fields] OR "hearts"[All Fields] OR "heart's"[All Fields]</To>    </Translation></TranslationSet><QueryTranslation>"heart"[MeSH Terms] OR "heart"[All Fields] OR "hearts"[All Fields] OR "heart s"[All Fields]</QueryTranslation><WarningList><QuotedPhraseNotFound>"zzqxw yyqzv"</QuotedPhraseNotFound></WarningList></eSearchResult>\n`;

    /** The notice on both surfaces: structuredContent's string and the raw content[] text. */
    const noticeOf = async (args: Record<string, unknown>) => {
      const result = await runToolContract(searchArticlesTool, args as never);
      return {
        notice: (result.structuredContent as { notice?: string }).notice ?? '',
        text: contractText(result),
      };
    };

    const UNTAGGED_ADVICE =
      'Check the spelling, or resolve the term with pubmed_lookup_mesh before filtering on it.';

    // ESearch keeps a phrase none of whose words it could search verbatim in
    // the translation, or drops it from an OR, and either way it matched
    // nothing: the sentence #96 gave it stands, whatever the hit count.
    it.each([
      [
        'alone, kept verbatim',
        '"zzqxw yyqzv"',
        phraseXml(0, '"zzqxw yyqzv"', ['"zzqxw yyqzv"']),
        '`"zzqxw yyqzv"`',
      ],
      [
        'kept with its capitals',
        '"Zzqxw Yyqzv"',
        phraseXml(0, '"Zzqxw Yyqzv"', ['"Zzqxw Yyqzv"']),
        '`"Zzqxw Yyqzv"`',
      ],
      [
        'kept with its hyphen',
        '"zzqxw-yyqzv aaqzz"',
        phraseXml(0, '"zzqxw-yyqzv aaqzz"', ['"zzqxw-yyqzv aaqzz"']),
        '`"zzqxw-yyqzv aaqzz"`',
      ],
      [
        'kept with its `&`, which ESearch double-encodes in the list only',
        '"zzqxw & yyqzv"',
        phraseXml(0, '"zzqxw &amp; yyqzv"', ['"zzqxw &amp;amp; yyqzv"']),
        '`"zzqxw & yyqzv"`',
      ],
      [
        'ANDed with a term, kept',
        '"zzqxw yyqzv" AND heart',
        PHRASE_AND_HEART_XML,
        '`"zzqxw yyqzv"`',
      ],
      [
        'ORed with a term, dropped beside its 2,033,237 hits',
        '"zzqxw yyqzv" OR heart',
        PHRASE_OR_HEART_XML,
        '`"zzqxw yyqzv"`',
      ],
      [
        'padded inside its quotes, kept padded in the translation and reported trimmed',
        '" zzqxw yyqzv "',
        phraseXml(0, '" zzqxw yyqzv "', ['"zzqxw yyqzv"']),
        '`"zzqxw yyqzv"`',
      ],
    ])(
      'keeps "contributed no results" for an untagged phrase %s',
      async (_label, query, xml, quoted) => {
        mockESearch.mockResolvedValue(eSearchResultOf(xml));
        const { notice, text } = await noticeOf({ query, maxResults: 0 });

        expect(notice).toBe(
          `PubMed matched nothing for ${quoted}, so that clause contributed no results. ${UNTAGGED_ADVICE}`,
        );
        expect(text).toContain(notice);
        expect(notice).not.toContain('phrase index');
      },
    );

    // Proximity searching runs only in Title, Title/Abstract, and Affiliation,
    // on two or more words with no wildcard; any other clause keeps its
    // field's advice alone.
    it.each([
      ['under a field with no proximity search', '"dapagliflozin mortality"[tw]'],
      ['of one word', '"zzqxwyy"[tiab]'],
      ['holding a wildcard', '"zzqxw yyqz*"[tiab]'],
    ])('gives a tagged phrase %s spelling advice only', async (_label, clause) => {
      mockESearch.mockResolvedValue(eSearchResultOf(phraseXml(0, clause, [clause])));
      const { notice, text } = await noticeOf({ query: clause, maxResults: 0 });

      expect(notice).toBe(
        `PubMed matched nothing for \`${clause}\`, so that clause contributed no results. Check the spelling.`,
      );
      expect(text).toContain(notice);
    });

    /** How ESearch searched `"dapagliflozin mortality"` once it dropped the quotes, as captured. */
    const DAPAGLIFLOZIN_MORTALITY =
      '("dapagliflozin"[Supplementary Concept] OR "dapagliflozin"[All Fields] OR "dapagliflozin s"[All Fields]) AND ("mortality"[MeSH Terms] OR "mortality"[All Fields] OR "mortalities"[All Fields] OR "mortality"[MeSH Subheading])';
    const DAPAGLIFLOZIN = DAPAGLIFLOZIN_MORTALITY.slice(1, DAPAGLIFLOZIN_MORTALITY.indexOf(')'));

    /** The sentence for one phrase PubMed searched as words. */
    const searchedAsWords = (quoted: string) =>
      `PubMed did not find ${quoted} in its phrase index, so it dropped the quotes and searched each word it could map to a term on its own; the results are not limited to that phrase.`;
    /** The proximity search sentence for one phrase. */
    const proximity = (query: string) =>
      `${query} finds the words next to each other in any order, and \`:~3\` in place of \`:~0\` allows up to three words between them.`;

    it('says PubMed searched the words of a phrase outside its index, with the `[tiab:~0]` search, on both surfaces', async () => {
      // The captured answer for step 1: 714 hits, the phrase listed in
      // QuotedPhraseNotFound, its words searched separately.
      mockESearch.mockResolvedValue(
        eSearchResultOf(
          `<?xml version="1.0" encoding="UTF-8" ?>\n<!DOCTYPE eSearchResult PUBLIC "-//NLM//DTD esearch 20060628//EN" "https://eutils.ncbi.nlm.nih.gov/eutils/dtd/20060628/esearch.dtd">\n<eSearchResult><Count>714</Count><RetMax>0</RetMax><RetStart>0</RetStart><IdList/><TranslationSet/><QueryTranslation>("dapagliflozin"[Supplementary Concept] OR "dapagliflozin"[All Fields] OR "dapagliflozin s"[All Fields]) AND ("mortality"[MeSH Terms] OR "mortality"[All Fields] OR "mortalities"[All Fields] OR "mortality"[MeSH Subheading])</QueryTranslation><WarningList><QuotedPhraseNotFound>"dapagliflozin mortality"</QuotedPhraseNotFound></WarningList></eSearchResult>\n`,
        ),
      );
      const { notice, text } = await noticeOf({
        query: '"dapagliflozin mortality"',
        maxResults: 0,
      });

      expect(notice).toBe(
        `${searchedAsWords('`"dapagliflozin mortality"`')} ${proximity('`"dapagliflozin mortality"[tiab:~0]`')}`,
      );
      expect(text).toContain(notice);
      expect(notice).not.toContain('contributed no results');
    });

    it.each([
      [
        'a word ESearch dropped beside one it searched, at the count for that word alone',
        '"dapagliflozin zzqxw"',
        phraseXml(4887, DAPAGLIFLOZIN, ['"dapagliflozin zzqxw"']),
        '`"dapagliflozin zzqxw"`',
      ],
      [
        'ORed with a term',
        '"dapagliflozin mortality" OR heart',
        phraseXml(
          2033403,
          `(${DAPAGLIFLOZIN_MORTALITY}) OR ("heart"[MeSH Terms] OR "heart"[All Fields] OR "hearts"[All Fields] OR "heart s"[All Fields])`,
          ['"dapagliflozin mortality"'],
        ),
        '`"dapagliflozin mortality"`',
      ],
      [
        'with an apostrophe ESearch spells as a space',
        '"crohn\'s mortality benefit"',
        phraseXml(
          176,
          '("crohn disease"[MeSH Terms] OR ("crohn"[All Fields] AND "disease"[All Fields]) OR "crohn disease"[All Fields] OR "crohn s"[All Fields] OR "crohn"[All Fields] OR "crohns"[All Fields]) AND ("mortality"[MeSH Terms] OR "mortality"[All Fields] OR "mortalities"[All Fields] OR "mortality"[MeSH Subheading]) AND ("benefit"[All Fields] OR "benefited"[All Fields] OR "benefiting"[All Fields] OR "benefits"[All Fields] OR "benefitted"[All Fields] OR "benefitting"[All Fields])',
          ['"crohn\'s mortality benefit"'],
        ),
        '`"crohn\'s mortality benefit"`',
      ],
      [
        // Only the hyphenated, capitalized word survives, so only ESearch's
        // spelling of it (lowercased, the hyphen a space) can match.
        'whose one searched word ESearch lowercases and splits at its hyphen',
        '"SGLT-2 zzqxw"',
        phraseXml(1, '"sglt 2"[All Fields]', ['"SGLT-2 zzqxw"']),
        '`"SGLT-2 zzqxw"`',
      ],
      [
        'with an `&`, which ESearch double-encodes in the list',
        '"dapagliflozin & mortality"',
        phraseXml(714, DAPAGLIFLOZIN_MORTALITY, ['"dapagliflozin &amp;amp; mortality"']),
        '`"dapagliflozin & mortality"`',
      ],
      [
        // ESearch mapped "b cell" as one unit and wrote its words only inside
        // the quoted terms it mapped them to, never on their own; 278,723 hits.
        'whose words ESearch searched only inside the multiword terms it mapped them to',
        '"b cell zzqxw"',
        phraseXml(
          278723,
          '"b lymphocytes"[MeSH Terms] OR "b lymphocytes"[All Fields] OR "b cell"[All Fields]',
          ['"b cell zzqxw"'],
        ),
        '`"b cell zzqxw"`',
      ],
    ])('treats a phrase %s as searched as words', async (_label, query, xml, quoted) => {
      mockESearch.mockResolvedValue(eSearchResultOf(xml));
      const { notice, text } = await noticeOf({ query, maxResults: 0 });

      expect(notice).toBe(
        `${searchedAsWords(quoted)} ${proximity(`${quoted.slice(0, -1)}[tiab:~0]\``)}`,
      );
      expect(text).toContain(notice);
    });

    it('gives no proximity search for a phrase searched as words that holds a wildcard', async () => {
      mockESearch.mockResolvedValue(
        eSearchResultOf(
          phraseXml(709, `(${DAPAGLIFLOZIN}) AND "mortalit*"[All Fields]`, [
            '"dapagliflozin mortalit*"',
          ]),
        ),
      );
      const { notice } = await noticeOf({ query: '"dapagliflozin mortalit*"', maxResults: 0 });

      expect(notice).toBe(searchedAsWords('`"dapagliflozin mortalit*"`'));
    });

    it('names only the phrase ESearch lists beside one it holds', async () => {
      mockESearch.mockResolvedValue(
        eSearchResultOf(
          phraseXml(506, `"heart failure"[All Fields] AND (${DAPAGLIFLOZIN_MORTALITY})`, [
            '"dapagliflozin mortality"',
          ]),
        ),
      );
      const { notice } = await noticeOf({
        query: '"heart failure" AND "dapagliflozin mortality"',
        maxResults: 0,
      });

      expect(notice).toBe(
        `${searchedAsWords('`"dapagliflozin mortality"`')} ${proximity('`"dapagliflozin mortality"[tiab:~0]`')}`,
      );
    });

    it('names every phrase searched as words, and the proximity search for each that takes one', async () => {
      mockESearch.mockResolvedValue(
        eSearchResultOf(
          phraseXml(
            1,
            `(${DAPAGLIFLOZIN_MORTALITY}) AND (${DAPAGLIFLOZIN}) AND "mortalit*"[All Fields] AND ("empagliflozin"[Supplementary Concept] OR "empagliflozin"[All Fields]) AND ("benefit"[All Fields] OR "benefits"[All Fields])`,
            ['"dapagliflozin mortality"', '"dapagliflozin mortalit*"', '"empagliflozin benefit"'],
          ),
        ),
      );
      const { notice, text } = await noticeOf({
        query:
          '"dapagliflozin mortality" AND "dapagliflozin mortalit*" AND "empagliflozin benefit"',
        maxResults: 0,
      });

      expect(notice).toBe(
        'PubMed did not find `"dapagliflozin mortality"`, `"dapagliflozin mortalit*"`, `"empagliflozin benefit"` in its phrase index, so it dropped their quotes and searched each word it could map to a term on its own; the results are not limited to those phrases. `"dapagliflozin mortality"[tiab:~0]`, `"empagliflozin benefit"[tiab:~0]` find each phrase\'s words next to each other in any order, and `:~3` in place of `:~0` allows up to three words between them.',
      );
      expect(text).toContain(notice);
    });

    it('follows the phrase searched as words with the guidance for a query with filters when nothing matched (step 3)', async () => {
      mockESearch.mockResolvedValue(
        eSearchResultOf(
          phraseXml(0, `${DAPAGLIFLOZIN_MORTALITY} AND 1990/01/01:1991/12/31[Date - Publication]`, [
            '"dapagliflozin mortality"',
          ]),
        ),
      );
      const { notice, text } = await noticeOf({
        query: '"dapagliflozin mortality"',
        dateRange: { minDate: '1990', maxDate: '1991' },
        maxResults: 0,
      });

      expect(notice).toBe(
        [
          searchedAsWords('`"dapagliflozin mortality"`'),
          proximity('`"dapagliflozin mortality"[tiab:~0]`'),
          'No results matched your query with the applied filters. If a query term may be misspelled, run pubmed_spell_check; otherwise try removing filters (e.g. dateRange, publicationTypes, meshTerms), broadening dates, or verifying author/journal spelling.',
        ].join(' '),
      );
      expect(text).toContain(notice);
    });

    it('gives the guidance for a query with filters when nothing matched a phrase whose words were searched only inside multiword terms', async () => {
      // ESearch's answer for `"vitamin d zzqxw"` with dateRange 1900–1901: the
      // words searched only inside the terms "vitamin d" mapped to.
      mockESearch.mockResolvedValue(
        eSearchResultOf(
          phraseXml(
            0,
            '("vitamin d"[Supplementary Concept] OR "vitamin d"[All Fields] OR "ergocalciferols"[Supplementary Concept] OR "ergocalciferols"[All Fields] OR "vitamin d"[MeSH Terms] OR "ergocalciferols"[MeSH Terms]) AND 1900/01/01:1901/12/31[Date - Publication]',
            ['"vitamin d zzqxw"'],
          ),
        ),
      );
      const { notice, text } = await noticeOf({
        query: '"vitamin d zzqxw"',
        dateRange: { minDate: '1900', maxDate: '1901' },
        maxResults: 0,
      });

      expect(notice).toBe(
        [
          searchedAsWords('`"vitamin d zzqxw"`'),
          proximity('`"vitamin d zzqxw"[tiab:~0]`'),
          'No results matched your query with the applied filters. If a query term may be misspelled, run pubmed_spell_check; otherwise try removing filters (e.g. dateRange, publicationTypes, meshTerms), broadening dates, or verifying author/journal spelling.',
        ].join(' '),
      );
      expect(text).toContain(notice);
      expect(notice).not.toContain('contributed no results');
    });

    it('keeps a clause that matched nothing ahead of the generic guidance beside a phrase searched as words', async () => {
      mockESearch.mockResolvedValue(
        eSearchResultOf(
          phraseXml(0, `${DAPAGLIFLOZIN_MORTALITY} AND "zzqxw yyqzv"`, [
            '"dapagliflozin mortality"',
            '"zzqxw yyqzv"',
          ]),
        ),
      );
      const { notice } = await noticeOf({
        query: '"dapagliflozin mortality" AND "zzqxw yyqzv"',
        maxResults: 0,
      });

      expect(notice).toBe(
        [
          `PubMed matched nothing for \`"zzqxw yyqzv"\`, so that clause contributed no results. ${UNTAGGED_ADVICE}`,
          searchedAsWords('`"dapagliflozin mortality"`'),
          proximity('`"dapagliflozin mortality"[tiab:~0]`'),
        ].join(' '),
      );
      expect(notice).not.toContain('No results matched');
    });

    /** The sentence a tagged phrase that matched nothing gains when its field runs proximity searches. */
    const PHRASE_INDEX =
      'PubMed looks a quoted phrase up in its phrase index, which does not hold every phrase its records contain.';

    it.each([
      [
        'Title/Abstract by tag',
        '"dapagliflozin mortality"[tiab]',
        '"dapagliflozin mortality"[tiab:~0]',
      ],
      [
        'Title/Abstract by its full name',
        '"dapagliflozin mortality"[Title/Abstract]',
        '"dapagliflozin mortality"[Title/Abstract:~0]',
      ],
      ['Title', '"dapagliflozin mortality"[ti]', '"dapagliflozin mortality"[ti:~0]'],
      ['Affiliation', '"hopkins zzqxw"[Affiliation]', '"hopkins zzqxw"[Affiliation:~0]'],
    ])(
      'adds the proximity search under its own tag to a phrase in %s that matched nothing',
      async (_label, clause, query) => {
        mockESearch.mockResolvedValue(eSearchResultOf(phraseXml(0, clause, [clause])));
        const { notice, text } = await noticeOf({ query: clause, maxResults: 0 });

        expect(notice).toBe(
          `PubMed matched nothing for \`${clause}\`, so that clause contributed no results. Check the spelling. ${PHRASE_INDEX} ${proximity(`\`${query}\``)}`,
        );
        expect(text).toContain(notice);
      },
    );

    it('names the proximity search only for the clauses of a field group that take one', async () => {
      const quoted = ['"zzqxw yyqzv"[tiab]', '"zzqxwyy"[tiab]', '"dapagliflozin mortality"[tw]'];
      mockESearch.mockResolvedValue(eSearchResultOf(phraseXml(0, quoted.join(' AND '), quoted)));
      const { notice } = await noticeOf({ query: quoted.join(' AND '), maxResults: 0 });

      expect(notice).toBe(
        `PubMed matched nothing for \`"zzqxw yyqzv"[tiab]\`, \`"zzqxwyy"[tiab]\`, \`"dapagliflozin mortality"[tw]\`, so those clauses contributed no results. Check the spelling. ${PHRASE_INDEX} ${proximity('`"zzqxw yyqzv"[tiab:~0]`')}`,
      );
    });

    const PROXIMITY_LIMITS =
      'Proximity searching (`:~N`) works only in `[ti]`, `[tiab]`, and `[ad]`, on two or more words with no wildcard (`*`).';

    // ESearch keeps the modifier on a clause it lists in QuotedPhraseNotFound;
    // one it can run never lands there.
    it.each([
      ['Text Word', '"dapagliflozin mortality"[tw:~3]'],
      ['MeSH Terms, in place of the MeSH advice', '"dapagliflozin mortality"[mh:~3]'],
      ['All Fields', '"dapagliflozin mortality"[all:~3]'],
      ['Title/Abstract holding a wildcard', '"dapagliflozin mortalit*"[tiab:~3]'],
    ])(
      'says where proximity searching works for a `:~N` clause under %s, adding no search',
      async (_label, clause) => {
        mockESearch.mockResolvedValue(eSearchResultOf(phraseXml(0, clause, [clause])));
        const { notice, text } = await noticeOf({ query: clause, maxResults: 0 });

        expect(notice).toBe(
          `PubMed matched nothing for \`${clause}\`, so that clause contributed no results. ${PROXIMITY_LIMITS}`,
        );
        expect(text).toContain(notice);
        expect(notice).not.toContain('pubmed_lookup_mesh');
        expect(notice).not.toContain(':~0');
      },
    );

    it('names the phrase searched as words in the notice description', () => {
      const description = searchArticlesTool.enrichment?.notice?.description ?? '';
      expect(description).toContain('searched as separate words');
      expect(description).toContain('proximity');
    });

    describe('a phrase ESearch mapped to an author or investigator (issue #335)', () => {
      /** How ESearch ran `"smith jd zzqxw"`, as captured on 2026-12-05. */
      const SMITH_JD = 'smith, jd[Author] OR smith jd[Author] OR smith jd[Investigator]';
      const SMITH_JD_NOTICE = `${searchedAsWords('`"smith jd zzqxw"`')} ${proximity('`"smith jd zzqxw"[tiab:~0]`')}`;

      it('says PubMed searched the words of a phrase it mapped to an author, at its 1,873 hits (step 1)', async () => {
        mockESearch.mockResolvedValue(
          eSearchResultOf(phraseXml(1873, SMITH_JD, ['"smith jd zzqxw"'])),
        );
        const { notice, text } = await noticeOf({ query: '"smith jd zzqxw"', maxResults: 0 });

        expect(notice).toBe(SMITH_JD_NOTICE);
        expect(text).toContain(notice);
        expect(notice).not.toContain('contributed no results');
      });

      it('follows it with the guidance for a query with filters when nothing matched (step 2)', async () => {
        mockESearch.mockResolvedValue(
          eSearchResultOf(
            phraseXml(0, `(${SMITH_JD}) AND 1900/01/01:1901/12/31[Date - Publication]`, [
              '"smith jd zzqxw"',
            ]),
          ),
        );
        const { notice, text } = await noticeOf({
          query: '"smith jd zzqxw"',
          dateRange: { minDate: '1900', maxDate: '1901' },
          maxResults: 0,
        });

        expect(notice).toBe(
          `${SMITH_JD_NOTICE} No results matched your query with the applied filters. If a query term may be misspelled, run pubmed_spell_check; otherwise try removing filters (e.g. dateRange, publicationTypes, meshTerms), broadening dates, or verifying author/journal spelling.`,
        );
        expect(text).toContain(notice);
        expect(notice).not.toContain('contributed no results');
      });

      it('claims neither for a phrase whose terms were not all checked, and keeps the empty-result guidance', async () => {
        // Author terms of `a`, eight words of `a` and `b`, then `b`, each filed
        // under `a`: every `"a g xN"` phrase holds `a` and fits none of them
        // before it reaches `g`, while the `"g b yN"` phrases fit `g` first. The
        // checks run out partway through the `"a g xN"` phrases, so the last of
        // them are left undetermined.
        const terms = Array.from(
          { length: 64 },
          (_, i) =>
            `a ${i.toString(2).padStart(8, '0').replaceAll('0', 'a ').replaceAll('1', 'b ')}b[Author]`,
        );
        const bPhrases = Array.from({ length: 40 }, (_, i) => `"g b y${i}"`);
        const aPhrases = Array.from({ length: 40 }, (_, i) => `"a g x${i}"`);
        mockESearch.mockResolvedValue(
          eSearchResultOf(
            phraseXml(0, [...terms, 'g[Author]'].join(' OR '), [...bPhrases, ...aPhrases]),
          ),
        );
        const { notice, text } = await noticeOf({
          query: [...bPhrases, ...aPhrases].join(' OR '),
          maxResults: 0,
        });

        expect(notice.startsWith('PubMed did not find `"g b y0"`, `"g b y1"`')).toBe(true);
        expect(notice).toMatch(
          /; the results are not limited to those phrases\. .*PubMed did not find (`"a g x\d+"`, )*`"a g x39"` in its phrase index; whether it then searched a phrase's words on their own or matched nothing for it was not determined\. Search a phrase alone to see how PubMed ran it\. No results matched your query\. Try running pubmed_spell_check for a suggested correction or broaden the query\.$/,
        );
        expect(notice).not.toContain('contributed no results');
        expect(text).toContain(notice);
      });
    });
  });

  describe('notice composition across signals (issues #95, #96, #97)', () => {
    it('composes a partial dateRange with an ignored field tag on a hit-bearing page', async () => {
      mockESearch.mockResolvedValue({
        count: 870,
        idList: ['111'],
        retmax: 20,
        retstart: 0,
        queryTranslation: 'lecanemab[All Fields]',
        errorList: { FieldNotFound: ['NoSuchField'] },
      });

      const ctx = createMockContext({ errors: searchArticlesTool.errors });
      const input = searchArticlesTool.input.parse({
        query: 'lecanemab[NoSuchField]',
        dateRange: { minDate: '2024', maxDate: '' },
      });
      await searchArticlesTool.handler(input, ctx);

      const notice = getEnrichment(ctx).notice as string;
      expect(notice).toContain('No date filter was applied');
      expect(notice).toContain('`NoSuchField`');
    });

    it('composes a partial dateRange with the generic empty-result guidance', async () => {
      mockESearch.mockResolvedValue({
        count: 0,
        idList: [],
        retmax: 20,
        retstart: 0,
        queryTranslation: 'zzz[All Fields]',
      });

      const ctx = createMockContext({ errors: searchArticlesTool.errors });
      const input = searchArticlesTool.input.parse({
        query: 'zzz',
        dateRange: { minDate: '', maxDate: '2024' },
      });
      await searchArticlesTool.handler(input, ctx);

      const notice = getEnrichment(ctx).notice as string;
      expect(notice).toContain('No date filter was applied');
      expect(notice).toContain('pubmed_spell_check');
    });

    it('composes a partial dateRange with the offset-overshoot warning', async () => {
      mockESearch.mockResolvedValue({
        count: 100,
        idList: [],
        retmax: 20,
        retstart: 200,
        queryTranslation: 'cancer[All Fields]',
      });

      const ctx = createMockContext({ errors: searchArticlesTool.errors });
      const input = searchArticlesTool.input.parse({
        query: 'cancer',
        offset: 200,
        dateRange: { minDate: '2024', maxDate: '' },
      });
      await searchArticlesTool.handler(input, ctx);

      const notice = getEnrichment(ctx).notice as string;
      expect(notice).toContain('No date filter was applied');
      expect(notice).toContain('Offset 200 exceeds totalCount (100)');
    });

    it('composes an ignored field tag with the offset-overshoot warning', async () => {
      mockESearch.mockResolvedValue({
        count: 100,
        idList: [],
        retmax: 20,
        retstart: 200,
        queryTranslation: 'smith[All Fields]',
        errorList: { FieldNotFound: ['Aithor'] },
      });

      const ctx = createMockContext({ errors: searchArticlesTool.errors });
      const input = searchArticlesTool.input.parse({ query: 'smith[Aithor]', offset: 200 });
      await searchArticlesTool.handler(input, ctx);

      const notice = getEnrichment(ctx).notice as string;
      expect(notice).toContain('`Aithor`');
      expect(notice).toContain('Offset 200 exceeds totalCount (100)');
    });

    it('composes every signal that applies to an empty filtered result', async () => {
      mockESearch.mockResolvedValue({
        count: 0,
        idList: [],
        retmax: 20,
        retstart: 0,
        queryTranslation: 'smith[All Fields]',
        errorList: { FieldNotFound: ['Aithor'] },
        warningList: { QuotedPhraseNotFound: ['"Notarealmeshterm"[MeSH Terms]'] },
      });

      const ctx = createMockContext({ errors: searchArticlesTool.errors });
      const input = searchArticlesTool.input.parse({
        query: 'smith[Aithor]',
        meshTerms: ['Notarealmeshterm'],
        dateRange: { minDate: '2024', maxDate: '' },
      });
      await searchArticlesTool.handler(input, ctx);

      const notice = getEnrichment(ctx).notice as string;
      expect(notice).toContain('No date filter was applied');
      expect(notice).toContain('`Aithor`');
      expect(notice).toContain('`"Notarealmeshterm"[MeSH Terms]`');
      // Named clauses win over the generic filter guidance.
      expect(notice).not.toContain('Try removing filters');
    });
  });

  it('formats output', () => {
    const blocks = textBlocks(
      searchArticlesTool.format!({
        query: 'cancer',
        offset: 0,
        pmids: ['111', '222'],
        summaries: [],
        searchUrl: 'https://pubmed.ncbi.nlm.nih.gov/?term=cancer',
        totalCount: 2,
      }),
    );
    expect(blocks[0]?.text).toBe(
      [
        '## PubMed Search Results',
        '**Query:** `cancer`',
        '**Returned:** 2 of 2 | **Offset:** 0',
        '**Search URL:** <https://pubmed.ncbi.nlm.nih.gov/?term=cancer>',
        '',
        '**PMIDs:** 111, 222',
      ].join('\n'),
    );
  });

  describe('a query carrying Markdown-significant characters (issue #255)', () => {
    const query = 'cance* AND neuro*[tiab] AND <i>x</i> AND a_b_c_';

    it('echoes the query exactly on the raw content[] text, structuredContent unchanged', async () => {
      mockESearch.mockResolvedValue({ count: 0, retmax: 0, retstart: 0, idList: [] });
      const result = await runToolContract(searchArticlesTool, { query });

      expect((result.structuredContent as { query: string }).query).toBe(query);
      expect(contractText(result)).toContain(`**Query:** \`${query}\`\n`);
    });

    it.runIf(bunMarkdown !== undefined)('renders the query exactly', () => {
      const text = textBlocks(
        searchArticlesTool.format!({
          query,
          offset: 0,
          pmids: [],
          summaries: [],
          searchUrl: 'https://pubmed.ncbi.nlm.nih.gov/?term=x',
          totalCount: 0,
        }),
      )[0]?.text;
      expect(renderedText(text ?? '')).toContain(`Query: ${query} Returned: 0 of 0`);
    });
  });

  describe('caller echoes the server renders itself (issue #263)', () => {
    const input = {
      query: 'HLA-B*57 `x` carriers',
      maxResults: 1,
      author: 'Lee _K',
      journal: '<i class="x">J_ Med</i>',
      meshTerms: ['HLA-B*57', 'Drug*Hypersensitivity'],
      publicationTypes: ['Review`s'],
      language: 'eng~',
    };
    const effectiveQuery =
      'HLA-B*57 `x` carriers AND ("Review`s"[Publication Type]) AND Lee _K[Author] AND "<i class=x>J_ Med</i>"[Journal] AND ("HLA-B*57"[MeSH Terms] AND "Drug*Hypersensitivity"[MeSH Terms]) AND eng~[Language]';

    const run = async () => {
      mockESearch.mockResolvedValue({
        count: 1,
        idList: ['1'],
        retmax: 1,
        retstart: 0,
        queryTranslation: '',
      });
      const result = await runToolContract(searchArticlesTool, input);
      return { result, raw: contractText(result), text: readCommonMark(contractText(result)) };
    };

    it('renders the effective query as a code span that reads back exactly', async () => {
      const { result, raw, text } = await run();

      expect((result.structuredContent as { effectiveQuery: string }).effectiveQuery).toBe(
        effectiveQuery,
      );
      expect(raw).toContain(`**Effective Query:** \`\`${effectiveQuery}\`\`\n`);
      expect(text).toContain(`⟨strong⟩Effective Query:⟨/strong⟩ ⟨code_inline:${effectiveQuery}⟩`);
    });

    it('renders each applied-filter value as its own code span', async () => {
      const { text } = await run();

      expect(text).toContain('⟨strong⟩Publication types:⟨/strong⟩ ⟨code_inline:Review`s⟩');
      expect(text).toContain('⟨strong⟩Author:⟨/strong⟩ ⟨code_inline:Lee _K⟩');
      expect(text).toContain('⟨strong⟩Journal:⟨/strong⟩ ⟨code_inline:<i class=x>J_ Med</i>⟩');
      expect(text).toContain(
        '⟨strong⟩MeSH terms:⟨/strong⟩ ⟨code_inline:HLA-B*57⟩, ⟨code_inline:Drug*Hypersensitivity⟩',
      );
      expect(text).toContain('⟨strong⟩Language:⟨/strong⟩ ⟨code_inline:eng~⟩');
    });

    it('renders the Search URL as an autolink, never backslash-escaped', async () => {
      const { result, raw, text } = await run();
      const { searchUrl } = result.structuredContent as { searchUrl: string };

      expect(searchUrl).toContain('HLA-B*57');
      expect(raw).toContain(`**Search URL:** <${searchUrl}>\n`);
      const urlLine = text.split('\n').find((line) => line.startsWith('⟨strong⟩Search URL:'));
      const [, href] =
        urlLine?.match(/^⟨strong⟩Search URL:⟨\/strong⟩ ⟨a href=([^⟩]+)⟩[^⟨]+⟨\/a⟩$/) ?? [];
      expect(href).toBe(searchUrl);
    });
  });

  it('returns the title NCBI double-encodes in ESummary decoded on both surfaces (issue #262)', async () => {
    mockExtractBriefSummaries.mockImplementation(realExtractBriefSummaries);
    mockESearch.mockResolvedValue({ count: 1, idList: ['42138044'], retmax: 20, retstart: 0 });
    mockESummary.mockResolvedValue(parseESummaryXml(APOS_TITLE_ESUMMARY_XML));

    const result = await runToolContract(searchArticlesTool, {
      query: '42138044[pmid]',
      summaryCount: 1,
    });

    const title =
      "Cervical Vestibular-Evoked Myogenic Potentials (cVEMPs) in Parkinson's Disease Patients: Prospective, Case-Control study.";
    expect(
      (result.structuredContent as { summaries: ParsedBriefSummary[] }).summaries[0]?.title,
    ).toBe(title);
    expect(contractText(result)).toContain(`\n#### ${title}\n`);
  });

  describe('count-split note (issue #44)', () => {
    it('explains the asymmetry when summaries.length < pmids.length', () => {
      const blocks = textBlocks(
        searchArticlesTool.format!({
          query: 'glp-1',
          offset: 0,
          pmids: ['1', '2', '3', '4', '5', '6', '7', '8', '9', '10'],
          summaries: [
            { pmid: '1', title: 'A', pubmedUrl: 'https://pubmed.ncbi.nlm.nih.gov/1/' },
            { pmid: '2', title: 'B', pubmedUrl: 'https://pubmed.ncbi.nlm.nih.gov/2/' },
            { pmid: '3', title: 'C', pubmedUrl: 'https://pubmed.ncbi.nlm.nih.gov/3/' },
            { pmid: '4', title: 'D', pubmedUrl: 'https://pubmed.ncbi.nlm.nih.gov/4/' },
            { pmid: '5', title: 'E', pubmedUrl: 'https://pubmed.ncbi.nlm.nih.gov/5/' },
          ],
          searchUrl: 'https://pubmed.ncbi.nlm.nih.gov/?term=glp-1',
          totalCount: 10,
        }),
      );
      const text = blocks[0]?.text ?? '';
      expect(text).toContain('Summaries shown for top 5 of 10 PMIDs');
      expect(text).toContain('summaryCount');
    });

    it('omits the note when summaries.length === pmids.length', () => {
      const blocks = textBlocks(
        searchArticlesTool.format!({
          query: 'glp-1',
          offset: 0,
          pmids: ['1', '2'],
          summaries: [
            { pmid: '1', title: 'A', pubmedUrl: 'https://pubmed.ncbi.nlm.nih.gov/1/' },
            { pmid: '2', title: 'B', pubmedUrl: 'https://pubmed.ncbi.nlm.nih.gov/2/' },
          ],
          searchUrl: 'https://pubmed.ncbi.nlm.nih.gov/?term=glp-1',
          totalCount: 2,
        }),
      );
      expect(blocks[0]?.text).not.toContain('Summaries shown for top');
    });

    it('omits the note when summaries are empty', () => {
      const blocks = textBlocks(
        searchArticlesTool.format!({
          query: 'glp-1',
          offset: 0,
          pmids: ['1', '2'],
          summaries: [],
          searchUrl: 'https://pubmed.ncbi.nlm.nih.gov/?term=glp-1',
          totalCount: 2,
        }),
      );
      expect(blocks[0]?.text).not.toContain('Summaries shown for top');
    });

    describe('at the summaryCount cap (issue #97)', () => {
      /** `format()` sees only the result, so "at the cap" is read off the rendered summary count. */
      const pmids = (n: number) => Array.from({ length: n }, (_, i) => String(i + 1));
      const summaries = (n: number) =>
        pmids(n).map((pmid) => ({
          pmid,
          title: `Article ${pmid}`,
          pubmedUrl: `https://pubmed.ncbi.nlm.nih.gov/${pmid}/`,
        }));

      it('points at pubmed_fetch_articles when the cap is reached', () => {
        const blocks = textBlocks(
          searchArticlesTool.format!({
            query: 'glp-1',
            offset: 0,
            pmids: pmids(510),
            summaries: summaries(500),
            searchUrl: 'https://pubmed.ncbi.nlm.nih.gov/?term=glp-1',
            totalCount: 510,
          }),
        );
        const text = blocks[0]?.text ?? '';
        expect(text).toContain('Summaries shown for top 500 of 510 PMIDs');
        expect(text).toContain('`summaryCount` is at its maximum (500)');
        expect(text).toContain(
          'Fetch the remaining 10 with `pubmed_fetch_articles` (up to 200 PMIDs per call)',
        );
        expect(text).not.toContain('Increase `summaryCount`');
      });

      it('still advises raising summaryCount below the cap', () => {
        const blocks = textBlocks(
          searchArticlesTool.format!({
            query: 'glp-1',
            offset: 0,
            pmids: pmids(510),
            summaries: summaries(499),
            searchUrl: 'https://pubmed.ncbi.nlm.nih.gov/?term=glp-1',
            totalCount: 510,
          }),
        );
        const text = blocks[0]?.text ?? '';
        expect(text).toContain('Increase `summaryCount` (max 500)');
        expect(text).not.toContain('pubmed_fetch_articles');
      });
    });
  });

  it('formats summaries with article metadata and links', () => {
    const blocks = textBlocks(
      searchArticlesTool.format!({
        query: 'asthma',
        offset: 0,
        pmids: ['111'],
        summaries: [
          {
            pmid: '111',
            title: 'Asthma Outcomes',
            authors: 'Smith J',
            source: 'Nature',
            pubDate: '2024-01-01',
            doi: '10.1000/example',
            pmcId: 'PMC12345',
            pubmedUrl: 'https://pubmed.ncbi.nlm.nih.gov/111/',
            pmcUrl: 'https://pmc.ncbi.nlm.nih.gov/articles/PMC12345/',
          },
        ],
        searchUrl: 'https://pubmed.ncbi.nlm.nih.gov/?term=asthma',
        totalCount: 1,
      }),
    );

    expect(blocks[0]?.text).toContain('### Summaries');
    expect(blocks[0]?.text).toContain('Asthma Outcomes');
    expect(blocks[0]?.text).toContain('**Authors:** Smith J');
    expect(blocks[0]?.text).toContain('**Source:** Nature');
    expect(blocks[0]?.text).toContain('**Published:** 2024-01-01');
    expect(blocks[0]?.text).toContain('**DOI:** 10.1000/example');
    expect(blocks[0]?.text).toContain('**PMCID:** PMC12345');
    expect(blocks[0]?.text).toContain('**PubMed:** <https://pubmed.ncbi.nlm.nih.gov/111/>');
    expect(blocks[0]?.text).toContain('**PMC:** <https://pmc.ncbi.nlm.nih.gov/articles/PMC12345/>');
  });
});

describe('searchArticlesTool format() heading escaping (issue #102)', () => {
  const render = (title?: string) =>
    textBlocks(
      searchArticlesTool.format!({
        query: 'cancer',
        offset: 0,
        pmids: ['42'],
        summaries: [
          {
            pmid: '42',
            ...(title !== undefined && { title }),
            pubmedUrl: 'https://pubmed.ncbi.nlm.nih.gov/42/',
          },
        ],
        searchUrl: 'https://pubmed.ncbi.nlm.nih.gov/?term=cancer',
        totalCount: 1,
      }),
    )[0]?.text ?? '';

  it('renders a hostile title without adding a heading or a link', () => {
    const text = render('# Injected\n[Retracted](https://evil.test) *emphasis* <i>PIP2;1</i>');
    const headings = text.split('\n').filter((line) => line.startsWith('#'));
    expect(headings).toEqual([
      '## PubMed Search Results',
      '### Summaries',
      '#### # Injected \\[Retracted\\](https://evil.test) \\*emphasis\\* \\<i>PIP2;1\\</i>',
    ]);
  });

  it('leaves a legible title untouched', () => {
    const title = 'TP53_mutant tumours at 5*g where P<0.001 in ~250 patients';
    expect(render(title)).toContain(`#### ${title}`);
  });

  it('escapes the PMID fallback heading the same way when no title is present', () => {
    expect(render(undefined)).toContain('#### 42');
  });
});

describe('searchArticlesTool format() escaping of the other summary fields (issue #255)', () => {
  it('escapes authors, editors, source, book, doc type, date and DOI', () => {
    const text =
      textBlocks(
        searchArticlesTool.format!({
          query: 'cancer',
          offset: 0,
          pmids: ['42'],
          summaries: [
            {
              pmid: '42',
              title: 'Plain title',
              authors: 'Smith *A*, Lee <b>B</b>',
              editors: ['Adam _MP_', '[Bick](x)'],
              source: 'J *Bold* Res',
              bookTitle: 'GeneReviews(®) *2*',
              publisherName: 'Univ ~WA~',
              docType: '`chapter`',
              pubDate: '2026 *Mar*',
              doi: '10.1000/[abc](def)',
              pubmedUrl: 'https://pubmed.ncbi.nlm.nih.gov/42/',
            },
          ],
          searchUrl: 'https://pubmed.ncbi.nlm.nih.gov/?term=cancer',
          totalCount: 1,
        }),
      )[0]?.text ?? '';

    expect(text).toContain('**Authors:** Smith \\*A\\*, Lee \\<b>B\\</b>');
    expect(text).toContain('**Editors:** Adam \\_MP\\_, \\[Bick\\](x)');
    expect(text).toContain('**Source:** J \\*Bold\\* Res');
    expect(text).toContain('**Book:** GeneReviews(®) \\*2\\* — Univ \\~WA\\~');
    expect(text).toContain('**Doc Type:** \\`chapter\\`');
    expect(text).toContain('**Published:** 2026 \\*Mar\\*');
    expect(text).toContain('**DOI:** 10.1000/\\[abc\\](def)');
  });

  it('escapes the language codes (issue #309)', () => {
    const text =
      textBlocks(
        searchArticlesTool.format!({
          query: 'cancer',
          offset: 0,
          pmids: ['42'],
          summaries: [
            {
              pmid: '42',
              title: 'Plain title',
              languages: ['*eng*', '[spa](x)'],
              pubmedUrl: 'https://pubmed.ncbi.nlm.nih.gov/42/',
            },
          ],
          searchUrl: 'https://pubmed.ncbi.nlm.nih.gov/?term=cancer',
          totalCount: 1,
        }),
      )[0]?.text ?? '';

    expect(text).toContain('\n**Language:** \\*eng\\*, \\[spa\\](x)\n');
  });

  it('keeps every lone delimiter visible across the lines of one summary (issue #261)', () => {
    const text =
      textBlocks(
        searchArticlesTool.format!({
          query: 'cancer',
          offset: 0,
          pmids: ['42'],
          summaries: [
            {
              pmid: '42',
              title: 'HLA-B*57:01 carriers',
              authors: 'Smith J*, Lee _K',
              editors: ['Doe A~'],
              source: 'J_ Med*',
              bookTitle: '5` UTR',
              publisherName: '3` end',
              docType: 'chapter~',
              pubDate: '2026 Mar',
              doi: '10.1/x_',
              pubmedUrl: 'https://pubmed.ncbi.nlm.nih.gov/42/',
            },
          ],
          searchUrl: 'https://pubmed.ncbi.nlm.nih.gov/?term=cancer',
          totalCount: 1,
        }),
      )[0]?.text ?? '';

    // The heading is one inline run: its lone `*` stays raw.
    expect(text).toContain('\n#### HLA-B*57:01 carriers\n');
    expect(readCommonMark(text.slice(text.indexOf('**PMID:**')))).toBe(
      [
        '⟨strong⟩PMID:⟨/strong⟩ 42',
        '⟨strong⟩Authors:⟨/strong⟩ Smith J*, Lee _K',
        '⟨strong⟩Editors:⟨/strong⟩ Doe A~',
        '⟨strong⟩Source:⟨/strong⟩ J_ Med*',
        '⟨strong⟩Book:⟨/strong⟩ 5` UTR — 3` end',
        '⟨strong⟩Doc Type:⟨/strong⟩ chapter~',
        '⟨strong⟩Published:⟨/strong⟩ 2026 Mar',
        '⟨strong⟩DOI:⟨/strong⟩ 10.1/x_',
        '⟨strong⟩PubMed:⟨/strong⟩ ⟨a href=https://pubmed.ncbi.nlm.nih.gov/42/⟩https://pubmed.ncbi.nlm.nih.gov/42/⟨/a⟩',
      ].join('\n'),
    );
  });
});

describe('searchArticlesTool Bookshelf summaries (issue #114)', () => {
  beforeEach(() => {
    mockESearch.mockReset();
    mockESummary.mockReset();
    mockExtractBriefSummaries.mockReset();
    // The real parser, so the book fields are read from an upstream ESummary
    // body rather than hand-built here.
    mockExtractBriefSummaries.mockImplementation(realExtractBriefSummaries);
    mockESearch.mockResolvedValue({
      count: 2,
      idList: ['20301425', '29262038'],
      retmax: 20,
      retstart: 0,
      queryTranslation: 'BRCA1 AND booksdocs[filter]',
    });
    mockESummary.mockResolvedValue(parseESummaryXml(BOOK_ESUMMARY_XML));
  });

  const search = async () => {
    const ctx = createMockContext({ errors: searchArticlesTool.errors });
    const input = searchArticlesTool.input.parse({
      query: 'BRCA1 AND booksdocs[filter]',
      summaryCount: 2,
    });
    return { result: await searchArticlesTool.handler(input, ctx), ctx };
  };

  it('surfaces the book venue and the editor/author split a Bookshelf record carries', async () => {
    const { result } = await search();

    expect(result.summaries[0]).toMatchObject({
      pmid: '20301425',
      // ESummary leaves Source empty on a book record — the venue is the book.
      bookTitle: 'GeneReviews(®)',
      publisherName: 'University of Washington, Seattle',
      docType: 'chapter',
      authors: 'Petrucelli N, Daly MB, Pal T',
      editors: ['Adam MP', 'Bick S', 'Mirzaa GM', 'Wallace SE', 'Amemiya A'],
    });
    expect(result.summaries[0]?.source).toBeUndefined();
    expect(result.summaries[1]).toMatchObject({
      pmid: '29262038',
      bookTitle: 'StatPearls',
      publisherName: 'StatPearls Publishing',
      docType: 'chapter',
    });
    expect(result.summaries[1]?.editors).toBeUndefined();
  });

  it('renders a Book line in place of Source, with the editors and doc type', async () => {
    const { result } = await search();
    const text = textBlocks(searchArticlesTool.format!(result))[0]?.text ?? '';

    expect(text).toContain('**Book:** GeneReviews(®) — University of Washington, Seattle');
    expect(text).toContain('**Editors:** Adam MP, Bick S, Mirzaa GM, Wallace SE, Amemiya A');
    expect(text).toContain('**Doc Type:** chapter');
    expect(text).toContain('**Authors:** Petrucelli N, Daly MB, Pal T');
    expect(text).not.toContain('**Source:**');
  });
});

describe('searchArticlesTool Bookshelf chapter dates (issue #199)', () => {
  /** PMID → expected summary date: chapters by their own date, the rest unchanged. */
  const EXPECTED: [string, string][] = [
    ['20301340', '2018-12-20'], // chapter, revised — book PubDate 1993
    ['25905212', '2025-07-03'], // chapter, contributed — book PubDate 2000
    ['36356174', '2021-09'], // chapter, "2021 Sep" — book PubDate 2014
    ['42330151', '2026'], // chapter, "2026" — book PubDate 2025 Dec 4
    ['40825089', '2025-07-02'], // whole book, PubDate "2025 Jul 2"
    ['42474064', '2026-07'], // journal article, PubDate "2026 Jul"
  ];

  beforeEach(() => {
    mockESearch.mockReset();
    mockESummary.mockReset();
    mockExtractBriefSummaries.mockReset();
    mockExtractBriefSummaries.mockImplementation(realExtractBriefSummaries);
    mockESearch.mockResolvedValue({
      count: EXPECTED.length,
      idList: EXPECTED.map(([pmid]) => pmid),
      retmax: 20,
      retstart: 0,
      queryTranslation: 'x',
    });
    mockESummary.mockResolvedValue(parseESummaryXml(CHAPTER_DATES_ESUMMARY_XML));
  });

  it('dates each summary on both surfaces, chapters by their own date', async () => {
    const result = await runToolContract(searchArticlesTool, {
      query: 'x',
      summaryCount: EXPECTED.length,
    });

    const summaries = (result.structuredContent as { summaries: ParsedBriefSummary[] }).summaries;
    expect(summaries.map((s) => [s.pmid, s.pubDate])).toEqual(EXPECTED);

    // content[]: each summary block carries the same date as its structured row
    const blocks = contractText(result).split('\n#### ').slice(1);
    expect(blocks).toHaveLength(EXPECTED.length);
    for (const [pmid, date] of EXPECTED) {
      const block = blocks.find((b) => b.includes(`**PMID:** ${pmid}\n`));
      expect(block, pmid).toContain(`**Published:** ${date}\n`);
    }
  });

  it('describes pubDate as the chapter date on a Bookshelf chapter', () => {
    const schema = toJSONSchema(searchArticlesTool.output as never) as unknown as {
      properties: { summaries: { items: { properties: { pubDate: { description?: string } } } } };
    };
    const description = schema.properties.summaries.items.properties.pubDate.description ?? '';
    // At PubMed's own precision. (#293)
    expect(description).toContain('`2026-12`');
    expect(description).toContain('`start/end`');
    expect(description).not.toContain('first day');
    expect(description).toContain('chapter');
  });
});

describe('searchArticlesTool summary identifiers (issue #297)', () => {
  beforeEach(() => {
    mockESearch.mockReset();
    mockESummary.mockReset();
    mockExtractBriefSummaries.mockReset();
    mockExtractBriefSummaries.mockImplementation(realExtractBriefSummaries);
    mockESearch.mockResolvedValue({
      count: 6,
      idList: ['20301340', '25905212', '36356174', '42330151', '40825089', '42474064'],
      retmax: 20,
      retstart: 0,
      queryTranslation: 'x',
    });
    mockESummary.mockResolvedValue(parseESummaryXml(CHAPTER_DATES_ESUMMARY_XML));
  });

  it('carries each record identifier and link on both surfaces, absent where ESummary has none', async () => {
    const result = await runToolContract(searchArticlesTool, { query: 'x', summaryCount: 6 });

    const { summaries } = result.structuredContent as { summaries: Record<string, unknown>[] };
    expect(
      summaries.map(({ pmid, doi, pmcId, pmcUrl, pubmedUrl }) => ({
        pmid,
        doi,
        pmcId,
        pmcUrl,
        pubmedUrl,
      })),
    ).toEqual([
      { pmid: '20301340', pubmedUrl: 'https://pubmed.ncbi.nlm.nih.gov/20301340/' },
      { pmid: '25905212', pubmedUrl: 'https://pubmed.ncbi.nlm.nih.gov/25905212/' },
      {
        pmid: '36356174',
        doi: '10.3768/rtipress.2021.rb.0028.2109',
        pubmedUrl: 'https://pubmed.ncbi.nlm.nih.gov/36356174/',
      },
      { pmid: '42330151', pubmedUrl: 'https://pubmed.ncbi.nlm.nih.gov/42330151/' },
      { pmid: '40825089', pubmedUrl: 'https://pubmed.ncbi.nlm.nih.gov/40825089/' },
      {
        pmid: '42474064',
        doi: '10.3310/KGTO6391',
        pmcId: 'PMC13403055',
        pmcUrl: 'https://pmc.ncbi.nlm.nih.gov/articles/PMC13403055/',
        pubmedUrl: 'https://pubmed.ncbi.nlm.nih.gov/42474064/',
      },
    ]);
    for (const summary of summaries) {
      if (summary.pmcId === undefined)
        expect(summary, String(summary.pmid)).not.toHaveProperty('pmcUrl');
    }

    const blocks = contractText(result).split('\n#### ').slice(1);
    const blockOf = (pmid: string) => blocks.find((b) => b.includes(`**PMID:** ${pmid}\n`)) ?? '';
    expect(blockOf('42474064')).toContain(
      [
        '**DOI:** 10.3310/KGTO6391',
        '**PMCID:** PMC13403055',
        '**PubMed:** <https://pubmed.ncbi.nlm.nih.gov/42474064/>',
        '**PMC:** <https://pmc.ncbi.nlm.nih.gov/articles/PMC13403055/>',
      ].join('\n'),
    );
    expect(blockOf('36356174')).toContain(
      '**DOI:** 10.3768/rtipress.2021.rb.0028.2109\n**PubMed:** <https://pubmed.ncbi.nlm.nih.gov/36356174/>',
    );
    expect(blockOf('36356174')).not.toContain('**PMC');
    expect(blockOf('20301340')).toContain(
      '**PubMed:** <https://pubmed.ncbi.nlm.nih.gov/20301340/>',
    );
    expect(blockOf('20301340')).not.toMatch(/\*\*(DOI|PMCID|PMC):\*\*/);
  });
});

describe('searchArticlesTool electronic publication date (issue #293)', () => {
  beforeEach(() => {
    mockESearch.mockReset();
    mockESummary.mockReset();
    mockExtractBriefSummaries.mockReset();
    mockESearch.mockResolvedValue({
      count: 2,
      idList: ['42802242', '17212296'],
      retmax: 20,
      retstart: 0,
      queryTranslation: 'x',
    });
    mockESummary.mockResolvedValue({ eSummaryResult: {} });
    mockExtractBriefSummaries.mockResolvedValue([
      {
        pmid: '42802242',
        title: 'Effectiveness of Adding GLP-1 Receptor Agonists.',
        source: 'Diabetes Obes Metab',
        pubDate: '2026-12',
        epubDate: '2026-09-27',
      },
      {
        pmid: '17212296',
        title: "How to search for and use 'grey literature' in research.",
        source: 'Nurs Times',
        pubDate: '2006-12-12/2007-01-01',
      },
    ]);
  });

  it('reports the epub date beside the issue date on both surfaces, and none where ESummary has none', async () => {
    const result = await runToolContract(searchArticlesTool, { query: 'x', summaryCount: 2 });

    const { summaries } = result.structuredContent as { summaries: Record<string, unknown>[] };
    expect(summaries[0]).toMatchObject({
      pmid: '42802242',
      pubDate: '2026-12',
      epubDate: '2026-09-27',
    });
    expect(summaries[1]).toMatchObject({ pmid: '17212296', pubDate: '2006-12-12/2007-01-01' });
    expect(summaries[1]).not.toHaveProperty('epubDate');

    const blocks = contractText(result).split('\n#### ').slice(1);
    expect(blocks[0]).toContain('**Published:** 2026-12\n**Epub:** 2026-09-27\n');
    expect(blocks[1]).toContain('**Published:** 2006-12-12/2007-01-01\n');
    expect(blocks[1]).not.toContain('**Epub:**');
  });
});

describe('searchArticlesTool total match count in the header (issue #147)', () => {
  beforeEach(() => {
    mockESearch.mockReset();
    mockESummary.mockReset();
    mockExtractBriefSummaries.mockReset();
    mockExtractBriefSummaries.mockResolvedValue([]);
  });

  const search = (count: number, idList: string[], input: Record<string, unknown> = {}) => {
    mockESearch.mockResolvedValue({
      count,
      idList,
      retmax: 20,
      retstart: 0,
      queryTranslation: '',
    });
    return runToolContract(searchArticlesTool, { query: 'alphafold protein structure', ...input });
  };

  it('puts the total beside Returned on a page capped below it', async () => {
    const result = await search(2924, ['111', '222', '333'], { maxResults: 3 });

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      pmids: ['111', '222', '333'],
      totalCount: 2924,
    });
    const text = contractText(result);
    expect(text).toContain('**Returned:** 3 of 2924 | **Offset:** 0');
    // Stated once, in the header — never again as a trailer line.
    expect(text).not.toContain('2924 total');
    expect(text.match(/2924/g)).toHaveLength(1);
  });

  it('reads 0 of 0 on an empty result, with the empty-result notice intact', async () => {
    const result = await search(0, []);

    expect(result.structuredContent).toMatchObject({ pmids: [], totalCount: 0 });
    const text = contractText(result);
    expect(text).toContain('**Returned:** 0 of 0 | **Offset:** 0');
    expect(text).toContain('No results matched your query');
    expect(text).not.toContain('0 total');
  });

  it('reads 0 of the total when the offset is past the end', async () => {
    const result = await search(100, [], { offset: 200 });

    expect(result.structuredContent).toMatchObject({ pmids: [], offset: 200, totalCount: 100 });
    const text = contractText(result);
    expect(text).toContain('**Returned:** 0 of 100 | **Offset:** 200');
    expect(text).toContain('Offset 200 exceeds totalCount (100)');
  });

  it('keeps the rest of the trailer — effective query and applied filters', async () => {
    const result = await search(5, ['111'], { author: 'Smith J' });

    const text = contractText(result);
    expect(text).toContain('**Returned:** 1 of 5 | **Offset:** 0');
    expect(readCommonMark(text)).toContain(
      '⟨strong⟩Effective Query:⟨/strong⟩ ⟨code_inline:alphafold protein structure AND Smith J[Author]⟩',
    );
    expect(text).toContain('- **Author:** `Smith J`');
  });
});

describe('searchArticlesTool Doc Type rendering (issue #146)', () => {
  beforeEach(() => {
    mockESearch.mockReset();
    mockESummary.mockReset();
    mockExtractBriefSummaries.mockReset();
    mockESummary.mockResolvedValue({ eSummaryResult: {} });
  });

  /** Journal rows around one Bookshelf row, as a mixed ESummary page arrives. */
  const run = (bookDocType: string) => {
    mockESearch.mockResolvedValue({
      count: 3,
      idList: ['111', '20301425', '222'],
      retmax: 20,
      retstart: 0,
    });
    mockExtractBriefSummaries.mockResolvedValue([
      { pmid: '111', title: 'Journal A', source: 'Nature', docType: 'citation' },
      {
        pmid: '20301425',
        title: 'Book record',
        bookTitle: 'GeneReviews(®)',
        publisherName: 'University of Washington, Seattle',
        docType: bookDocType,
      },
      { pmid: '222', title: 'Journal B', source: 'Science', docType: 'citation' },
    ]);
    return runToolContract(searchArticlesTool, { query: 'brca1', summaryCount: 3 });
  };

  it('drops the line for an ordinary journal row and keeps it for the Bookshelf row', async () => {
    const result = await run('chapter');

    const text = contractText(result);
    expect(text).not.toContain('**Doc Type:** citation');
    expect(text.match(/\*\*Doc Type:\*\*/g)).toHaveLength(1);
    expect(text).toContain('**Doc Type:** chapter');
    expect(text).toContain('**Source:** Nature');
    expect(text).toContain('**Source:** Science');
  });

  it('leaves structuredContent.summaries[].docType untouched, citation included', async () => {
    const result = await run('chapter');

    const { summaries } = result.structuredContent as { summaries: { docType?: string }[] };
    expect(summaries.map((s) => s.docType)).toEqual(['citation', 'chapter', 'citation']);
  });

  it.each(['book', 'report'])('keeps rendering any other value (%s)', async (docType) => {
    const text = contractText(await run(docType));

    expect(text).toContain(`**Doc Type:** ${docType}`);
    expect(text).not.toContain('**Doc Type:** citation');
  });
});

/**
 * NCBI failing every ESearch attempt, through the real NCBI service — client, response
 * handler, request queue, and retry loop — on a fake clock. Whether the loop stops after
 * its last retry or because the next backoff would overrun the total deadline, the caller
 * gets NCBI's own message as `ncbi_unreachable`; only a deadline that actually fires is
 * `ncbi_deadline_exceeded`. (#174)
 */
describe('searchArticlesTool count-only search, maxResults: 0 (issue #191)', () => {
  beforeEach(() => {
    mockESearch.mockReset();
    mockESummary.mockReset();
    mockESummary.mockRejectedValue(new Error('unmocked eSummary'));
    mockExtractBriefSummaries.mockReset();
    mockExtractBriefSummaries.mockResolvedValue([]);
  });

  /** ESearch's answer to `retmax=0`: the full Count and an empty IdList. */
  const countOnly = (count: number, retstart = 0) =>
    mockESearch.mockResolvedValue({ count, idList: [], retmax: 0, retstart });

  it('the handler already sends retmax 0, skips ESummary, and renders 0 of the total', async () => {
    countOnly(31104);
    const ctx = createMockContext({ errors: searchArticlesTool.errors });
    const input = {
      ...searchArticlesTool.input.parse({ query: 'ferroptosis', summaryCount: 5 }),
      maxResults: 0,
    };

    const output = await searchArticlesTool.handler(input, ctx);

    expect(mockESearch).toHaveBeenCalledTimes(1);
    expect(mockESearch.mock.calls[0]?.[0]).toMatchObject({ term: 'ferroptosis', retmax: 0 });
    expect(mockESummary).not.toHaveBeenCalled();
    expect(output).toMatchObject({ pmids: [], summaries: [], totalCount: 31104 });
    expect(getEnrichment(ctx).notice).toBeUndefined();
    const text = (searchArticlesTool.format!(output)[0] as { text: string }).text;
    expect(text).toContain('**Returned:** 0 of 31104 | **Offset:** 0');
    expect(text).not.toContain('**PMIDs:**');
  });

  it.each([
    ['without summaryCount', {}],
    ['with summaryCount: 5', { summaryCount: 5 }],
  ])('returns only totalCount from one ESearch, %s', async (_label, extra) => {
    countOnly(31104);
    const result = await runToolContract(searchArticlesTool, {
      query: 'ferroptosis',
      maxResults: 0,
      ...extra,
    });

    expect(result.isError).toBeFalsy();
    expect(mockESearch).toHaveBeenCalledTimes(1);
    expect(mockESearch.mock.calls[0]?.[0]).toMatchObject({
      term: 'ferroptosis',
      retmax: 0,
      retstart: 0,
    });
    expect(mockESummary).not.toHaveBeenCalled();
    const structured = result.structuredContent as Record<string, unknown>;
    expect(structured).toMatchObject({ pmids: [], summaries: [], totalCount: 31104, offset: 0 });
    expect(structured.notice).toBeUndefined();
    const text = contractText(result);
    expect(text).toContain('**Returned:** 0 of 31104 | **Offset:** 0');
    expect(text).not.toContain('**PMIDs:**');
    expect(text).not.toContain('Summaries shown');
    expect(text).not.toContain('No results matched');
  });

  it('reports the same totalCount a maxResults: 1 call does', async () => {
    mockESearch.mockResolvedValueOnce({ count: 31104, idList: [], retmax: 0, retstart: 0 });
    mockESearch.mockResolvedValueOnce({ count: 31104, idList: ['42600474'], retmax: 1 });
    const countOnlyResult = await runToolContract(searchArticlesTool, {
      query: 'ferroptosis',
      maxResults: 0,
    });
    const oneResult = await runToolContract(searchArticlesTool, {
      query: 'ferroptosis',
      maxResults: 1,
    });

    expect(countOnlyResult.structuredContent).toMatchObject({ totalCount: 31104, pmids: [] });
    expect(oneResult.structuredContent).toMatchObject({ totalCount: 31104, pmids: ['42600474'] });
  });

  it('gives a zero-hit query the notice it gets with maxResults: 1', async () => {
    countOnly(0);
    const zero = await runToolContract(searchArticlesTool, { query: 'qqzzxx', maxResults: 0 });
    const one = await runToolContract(searchArticlesTool, { query: 'qqzzxx', maxResults: 1 });

    const zeroNotice = (zero.structuredContent as { notice?: string }).notice;
    expect(zeroNotice).toContain('No results matched your query');
    expect(zeroNotice).toBe((one.structuredContent as { notice?: string }).notice);
    expect(contractText(zero)).toContain('**Returned:** 0 of 0 | **Offset:** 0');
  });

  it('keeps the overshoot notice for an offset at or past totalCount', async () => {
    countOnly(100, 100);
    const result = await runToolContract(searchArticlesTool, {
      query: 'ferroptosis',
      maxResults: 0,
      offset: 100,
    });

    expect(mockESearch.mock.calls[0]?.[0]).toMatchObject({ retmax: 0, retstart: 100 });
    expect((result.structuredContent as { notice?: string }).notice).toBe(
      'Offset 100 exceeds totalCount (100). Reset offset to 0 or reduce it below 100 to page through results.',
    );
    expect(contractText(result)).toContain('Offset 100 exceeds totalCount (100)');
  });

  it('adds no notice for a count-only call at an offset inside the result set', async () => {
    countOnly(100, 5);
    const result = await runToolContract(searchArticlesTool, {
      query: 'ferroptosis',
      maxResults: 0,
      offset: 5,
    });

    expect(result.structuredContent).toMatchObject({ pmids: [], offset: 5, totalCount: 100 });
    expect((result.structuredContent as { notice?: string }).notice).toBeUndefined();
    expect(contractText(result)).toContain('**Returned:** 0 of 100 | **Offset:** 5');
  });

  it('gives `retmax: 0` (#190) the same result as `maxResults: 0`', async () => {
    countOnly(31104);
    const viaTarget = await runToolContract(searchArticlesTool, {
      query: 'ferroptosis',
      maxResults: 0,
    });
    const viaAlias = await runToolContract(searchArticlesTool, {
      query: 'ferroptosis',
      retmax: 0,
    } as never);

    expect(viaAlias.isError).toBeFalsy();
    expect(mockESearch.mock.calls[1]?.[0]).toEqual(mockESearch.mock.calls[0]?.[0]);
    expect(viaAlias.structuredContent).toEqual(viaTarget.structuredContent);
    expect(viaAlias.content).toEqual(viaTarget.content);
    expect(mockESummary).not.toHaveBeenCalled();
  });

  it.each([[-1], [10_001]])('still rejects maxResults: %d', async (maxResults) => {
    const result = await runToolContract(searchArticlesTool, { query: 'ferroptosis', maxResults });

    expect(result.isError).toBe(true);
    expect(contractText(result)).toContain('maxResults: Too');
    expect(mockESearch).not.toHaveBeenCalled();
  });

  it('advertises maxResults with minimum 0 and says what 0 returns', () => {
    const emitted = toJSONSchema(searchArticlesTool.input as never, {
      target: 'draft-7',
      io: 'input',
    }) as { properties: Record<string, Record<string, unknown>> };

    expect(emitted.properties.maxResults).toMatchObject({
      type: 'integer',
      minimum: 0,
      maximum: 10_000,
      default: 20,
    });
    expect(emitted.properties.maxResults?.description).toContain('0 returns only `totalCount`');
  });
});

describe('searchArticlesTool filter-only search with no query (issue #245)', () => {
  beforeEach(() => {
    mockESearch.mockReset();
    mockESearch.mockResolvedValue({
      count: 352,
      idList: [],
      retmax: 0,
      retstart: 0,
      queryTranslation: '',
    });
    mockESummary.mockReset();
    mockESummary.mockRejectedValue(new Error('unmocked eSummary'));
    mockExtractBriefSummaries.mockReset();
    mockExtractBriefSummaries.mockResolvedValue([]);
  });

  /** The term PubMed answers with 352 records (ESearch, 2026-11-02). */
  const REPRO_TERM = '(2024/01[pdat] : 2026/12[pdat]) AND "OncoTargets and therapy"[Journal]';
  const repro = {
    journal: 'OncoTargets and therapy',
    dateRange: { minDate: '2024/01', maxDate: '2026/12' },
    maxResults: 0,
  };

  it.each([
    ['an empty query', { query: '', ...repro }],
    ['the query omitted', repro],
  ])('searches the filter clauses alone for %s', async (_label, args) => {
    const result = await runToolContract(searchArticlesTool, args);

    expect(result.isError).toBeFalsy();
    expect(mockESearch).toHaveBeenCalledTimes(1);
    expect(mockESearch.mock.calls[0]?.[0]).toMatchObject({ term: REPRO_TERM, retmax: 0 });
    expect(result.structuredContent).toMatchObject({
      query: '',
      effectiveQuery: REPRO_TERM,
      searchUrl: `https://pubmed.ncbi.nlm.nih.gov/?term=${encodeURIComponent(REPRO_TERM)}`,
      totalCount: 352,
      pmids: [],
    });
    const text = contractText(result);
    expect(text).toContain('**Query:** none — the search ran on the filters alone');
    expect(text).toContain(`**Effective Query:** \`${REPRO_TERM}\``);
    expect(text).toContain('**Returned:** 0 of 352 | **Offset:** 0');
  });

  it.each<[string, Record<string, unknown>, string]>([
    ['author', { author: 'Smith J' }, 'Smith J[Author]'],
    ['journal', { journal: 'Thorax' }, '"Thorax"[Journal]'],
    [
      'meshTerms',
      { meshTerms: ['Asthma', 'Child'] },
      '("Asthma"[MeSH Terms] AND "Child"[MeSH Terms])',
    ],
    [
      'publicationTypes',
      { publicationTypes: ['Review', 'Meta-Analysis'] },
      '("Review"[Publication Type] OR "Meta-Analysis"[Publication Type])',
    ],
  ])('searches on %s alone with no query', async (_label, filters, term) => {
    const result = await runToolContract(searchArticlesTool, filters as never);

    expect(result.isError).toBeFalsy();
    expect(mockESearch.mock.calls[0]?.[0]?.term).toBe(term);
    expect(result.structuredContent).toMatchObject({
      query: '',
      effectiveQuery: term,
      appliedFilters: filters,
    });
    expect(contractText(result)).toContain('the search ran on the filters alone');
  });

  // A query term can be misspelled as easily as a filter; a filter-only search
  // has no query to spell-check. (#330)
  it.each([
    [
      'a filter-only search',
      { journal: 'Thorax' },
      'No results matched the applied filters. Try removing filters (e.g. dateRange, publicationTypes, meshTerms), broadening dates, or verifying author/journal spelling.',
    ],
    [
      'a query with filters',
      { query: 'asthma', journal: 'Thorax' },
      'No results matched your query with the applied filters. If a query term may be misspelled, run pubmed_spell_check; otherwise try removing filters (e.g. dateRange, publicationTypes, meshTerms), broadening dates, or verifying author/journal spelling.',
    ],
  ])('words the empty-result notice for %s', async (_label, args, expected) => {
    mockESearch.mockResolvedValue({ count: 0, idList: [], retmax: 0, retstart: 0 });

    const result = await runToolContract(searchArticlesTool, args);

    const notice = (result.structuredContent as { notice?: string }).notice;
    expect(notice).toBe(expected);
    expect(contractText(result)).toContain(expected);
  });

  it('points a misspelled query with filters to pubmed_spell_check without calling it (issue #330)', async () => {
    // ESearch's answer: the misspelling searched in All Fields, nothing listed
    // as unmatched, so the generic guidance is the notice.
    mockESearch.mockResolvedValue(
      eSearchResultOf(
        '<?xml version="1.0" encoding="UTF-8" ?>\n<!DOCTYPE eSearchResult PUBLIC "-//NLM//DTD esearch 20060628//EN" "https://eutils.ncbi.nlm.nih.gov/eutils/dtd/20060628/esearch.dtd">\n<eSearchResult><Count>0</Count><RetMax>0</RetMax><RetStart>0</RetStart><IdList/><TranslationSet/><QueryTranslation>("semaglutide"[Supplementary Concept] OR "semaglutide"[All Fields] OR "semaglutide"[MeSH Terms]) AND "alzhiemers"[All Fields] AND 2023/01/01:2024/12/31[Date - Publication]</QueryTranslation><WarningList><OutputMessage>No items found.</OutputMessage></WarningList></eSearchResult>\n',
      ),
    );

    const result = await runToolContract(searchArticlesTool, {
      query: 'semaglutide alzhiemers',
      dateRange: { minDate: '2023', maxDate: '2024' },
      maxResults: 10,
    });

    expect(result.isError).toBeFalsy();
    expect((result.structuredContent as { notice?: string }).notice).toBe(
      'No results matched your query with the applied filters. If a query term may be misspelled, run pubmed_spell_check; otherwise try removing filters (e.g. dateRange, publicationTypes, meshTerms), broadening dates, or verifying author/journal spelling.',
    );
    expect(mockESearch).toHaveBeenCalledTimes(1);
    expect(mockESummary).not.toHaveBeenCalled();
  });

  it('joins the narrowing filters to a subject filter with no leading operator', async () => {
    await runToolContract(searchArticlesTool, {
      query: '',
      author: 'Smith J',
      language: 'english',
      hasAbstract: true,
      freeFullText: true,
      species: 'humans',
    });

    expect(mockESearch.mock.calls[0]?.[0]?.term).toBe(
      'Smith J[Author] AND english[Language] AND hasabstract[text word] AND free full text[filter] AND humans[MeSH Terms]',
    );
  });

  it.each<[string, Record<string, unknown>]>([
    ['no arguments', {}],
    ['an empty query', { query: '' }],
    ['empty subject filters', { query: '', journal: '', meshTerms: [''] }],
    ['only a dateRange', { dateRange: { minDate: '2024', maxDate: '2025' } }],
    ['only a language', { language: 'english' }],
    ['only a species', { species: 'humans' }],
    ['only hasAbstract', { hasAbstract: true }],
    ['only freeFullText', { freeFullText: true }],
  ])('rejects %s as no_search_term without calling NCBI', async (_label, args) => {
    const result = await runToolContract(searchArticlesTool, args as never);

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.ValidationError,
        data: {
          reason: 'no_search_term',
          retryable: false,
          recovery: { hint: expect.stringContaining('all[sb]') },
        },
      },
    });
    const text = contractText(result);
    expect(text).toContain('reason no_search_term');
    expect(text).toMatch(/Recovery:/);
    expect(readCommonMark(text)).toContain('all[sb]');
    expect(mockESearch).not.toHaveBeenCalled();
  });

  it('declares no_search_term as a non-retryable input error naming every way to supply a term', () => {
    const entry = searchArticlesTool.errors?.find((e) => e.reason === 'no_search_term');

    expect(entry).toMatchObject({ code: JsonRpcErrorCode.ValidationError, retryable: false });
    for (const name of [
      '`query`',
      '`author`',
      '`journal`',
      '`meshTerms`',
      '`publicationTypes`',
      'all[sb]',
    ]) {
      expect(entry?.recovery).toContain(name);
    }
  });

  it('rejects a blank subject filter with no query as blank_filter, not no_search_term', async () => {
    const result = await runToolContract(searchArticlesTool, { author: '   ' });

    expect(result.structuredContent).toMatchObject({
      error: { data: { reason: 'blank_filter', fields: ['author'] } },
    });
    expect(mockESearch).not.toHaveBeenCalled();
  });

  it.each(
    ['   ', '<b></b>', '[pdat]', '()'].flatMap((query): [string, Record<string, unknown>][] => [
      [query, {}],
      [query, { journal: 'Thorax' }],
    ]),
  )('still rejects query %j with filters %j as blank_query', async (query, filters) => {
    const result = await runToolContract(searchArticlesTool, { query, ...filters });

    expect(result.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.ValidationError, data: { reason: 'blank_query' } },
    });
    expect(mockESearch).not.toHaveBeenCalled();
  });

  it('sends a query with every filter as before, on both surfaces', async () => {
    mockESearch.mockResolvedValue({
      count: 2,
      idList: ['11', '22'],
      retmax: 20,
      retstart: 0,
      queryTranslation: '',
    });
    const filters = {
      publicationTypes: ['Review'],
      author: 'Smith J',
      journal: 'Thorax',
      meshTerms: ['Adult'],
      language: 'english',
      hasAbstract: true,
      freeFullText: true,
      species: 'humans' as const,
    };
    const result = await runToolContract(searchArticlesTool, {
      query: 'asthma',
      dateRange: { minDate: '2024/01', maxDate: '2026/12' },
      ...filters,
    });

    const term =
      'asthma AND (2024/01[pdat] : 2026/12[pdat]) AND ("Review"[Publication Type]) AND Smith J[Author] AND "Thorax"[Journal] AND ("Adult"[MeSH Terms]) AND english[Language] AND hasabstract[text word] AND free full text[filter] AND humans[MeSH Terms]';
    expect(mockESearch.mock.calls[0]?.[0]?.term).toBe(term);
    expect(result.structuredContent).toEqual({
      query: 'asthma',
      offset: 0,
      pmids: ['11', '22'],
      summaries: [],
      searchUrl: `https://pubmed.ncbi.nlm.nih.gov/?term=${encodeURIComponent(term)}`,
      totalCount: 2,
      effectiveQuery: term,
      appliedFilters: {
        dateRange: { minDate: '2024/01', maxDate: '2026/12', dateType: 'pdat' },
        ...filters,
      },
    });
    const text = contractText(result);
    expect(text).toContain('**Query:** `asthma`\n**Returned:** 2 of 2 | **Offset:** 0');
    expect(text).not.toContain('filters alone');
  });

  it('advertises `query` as optional with no minimum length', () => {
    const emitted = toJSONSchema(searchArticlesTool.input as never, {
      target: 'draft-7',
      io: 'input',
    }) as { required?: string[]; properties: Record<string, Record<string, unknown>> };

    expect(emitted.required ?? []).not.toContain('query');
    expect(emitted.properties.query).toMatchObject({ type: 'string' });
    expect(emitted.properties.query).not.toHaveProperty('minLength');
  });

  it('says an omitted or empty query searches on the filters, in the description and the blank_query contract', () => {
    const description = searchArticlesTool.input.shape.query.description ?? '';
    expect(description).toMatch(/omit/i);
    for (const filter of ['`author`', '`journal`', '`meshTerms`', '`publicationTypes`']) {
      expect(description).toContain(filter);
    }

    const entry = searchArticlesTool.errors?.find((e) => e.reason === 'blank_query');
    expect(entry?.when).toContain('an exactly-empty `query` is not blank');
  });
});

describe('searchArticlesTool page sizes (issues #232, #369)', () => {
  beforeEach(() => {
    mockESearch.mockReset();
    mockESummary.mockReset();
    mockESummary.mockRejectedValue(new Error('unmocked eSummary'));
    mockExtractBriefSummaries.mockReset();
    mockExtractBriefSummaries.mockResolvedValue([]);
  });

  /** `n` consecutive PMIDs from `first`. */
  const ids = (n: number, first = 1) => Array.from({ length: n }, (_, i) => String(first + i));

  /** ESearch's page: `count` matches and the IDs served, with history tokens when `history`. */
  const page = (count: number, idList: string[], retstart = 0, history = false) =>
    mockESearch.mockResolvedValue({
      count,
      idList,
      retmax: idList.length,
      retstart,
      ...(history && { webEnv: 'NCBI_ENV', queryKey: '1' }),
    });

  /** One brief summary per requested PMID, as ESummary would answer. */
  const summarize = (n: number) =>
    mockExtractBriefSummaries.mockResolvedValue(
      ids(n).map((pmid) => ({ pmid, title: `Article ${pmid}` })),
    );

  const noticeOf = (result: Awaited<ReturnType<typeof runToolContract>>) =>
    (result.structuredContent as { notice?: string }).notice;

  it('serves maxResults: 1001 as a 1000-record page and names the next offset on both surfaces', async () => {
    page(5000, ids(1000));
    const result = await runToolContract(searchArticlesTool, { query: 'asthma', maxResults: 1001 });

    expect(result.isError).toBeFalsy();
    expect(mockESearch).toHaveBeenCalledTimes(1);
    expect(mockESearch.mock.calls[0]?.[0]).toMatchObject({ retmax: 1000, retstart: 0 });
    expect((result.structuredContent as { pmids: string[] }).pmids).toHaveLength(1000);
    const notice = noticeOf(result) ?? '';
    expect(notice).toBe(
      '`maxResults` 1001 is past the per-call cap of 1000, so it is served at 1000. Pass `offset: 1000` for the next page.',
    );
    expect(contractText(result)).toContain(notice);
  });

  it('accepts maxResults at its ceiling of 10000 and sends 1000', async () => {
    page(50_000, ids(1000));
    const result = await runToolContract(searchArticlesTool, {
      query: 'asthma',
      maxResults: 10_000,
    });

    expect(result.isError).toBeFalsy();
    expect(mockESearch.mock.calls[0]?.[0]).toMatchObject({ retmax: 1000 });
    expect(noticeOf(result)).toContain('`maxResults` 10000 is past the per-call cap of 1000');
  });

  it('names no continuation when every match fits the clamped page', async () => {
    page(300, ids(300));
    const result = await runToolContract(searchArticlesTool, { query: 'asthma', maxResults: 5000 });

    expect(mockESearch.mock.calls[0]?.[0]).toMatchObject({ retmax: 1000 });
    expect(noticeOf(result)).toBe(
      '`maxResults` 5000 is past the per-call cap of 1000, so it is served at 1000.',
    );
  });

  it('names the next offset when it is 9998, the last PubMed serves', async () => {
    page(50_000, ids(1000, 8999), 8998);
    const result = await runToolContract(searchArticlesTool, {
      query: 'asthma',
      maxResults: 2000,
      offset: 8998,
    });

    expect(mockESearch.mock.calls[0]?.[0]).toMatchObject({ retmax: 1000, retstart: 8998 });
    expect(noticeOf(result)).toContain('Pass `offset: 9998` for the next page.');
  });

  it('names no offset past 9998 when matches remain beyond it', async () => {
    page(50_000, ids(1000, 9000), 8999);
    const result = await runToolContract(searchArticlesTool, {
      query: 'asthma',
      maxResults: 2000,
      offset: 8999,
    });

    const notice = noticeOf(result) ?? '';
    expect(notice).toContain('`maxResults` 2000 is past the per-call cap of 1000');
    expect(notice).not.toMatch(/offset: \d/);
    expect(notice).toContain('narrow the query or add filters');
  });

  it('joins the offset-overshoot notice instead of replacing it', async () => {
    page(100, [], 9000);
    const result = await runToolContract(searchArticlesTool, {
      query: 'asthma',
      maxResults: 2000,
      offset: 9000,
    });

    expect(noticeOf(result)).toBe(
      'Offset 9000 exceeds totalCount (100). Reset offset to 0 or reduce it below 100 to page through results. `maxResults` 2000 is past the per-call cap of 1000, so it is served at 1000.',
    );
  });

  it('joins the empty-result notice instead of replacing it', async () => {
    page(0, []);
    const result = await runToolContract(searchArticlesTool, { query: 'qqzzxx', maxResults: 1001 });

    const notice = noticeOf(result) ?? '';
    expect(notice).toContain('No results matched your query');
    expect(notice).toContain('`maxResults` 1001 is past the per-call cap of 1000');
    expect(contractText(result)).toContain(notice);
  });

  it.each([
    ['with history tokens', true, { WebEnv: 'NCBI_ENV', query_key: '1', retmax: 500, retstart: 0 }],
    ['without history tokens', false, { id: ids(500).join(',') }],
  ])(
    'fetches 500 summaries in one request and routes the other PMIDs to pubmed_fetch_articles, %s',
    async (_label, history, eSummaryParams) => {
      page(5000, ids(1000), 0, history);
      mockESummary.mockReset();
      mockESummary.mockResolvedValue({ eSummaryResult: {} });
      summarize(500);
      const result = await runToolContract(searchArticlesTool, {
        query: 'asthma',
        maxResults: 1000,
        summaryCount: 500,
      });

      expect(mockESummary).toHaveBeenCalledTimes(1);
      expect(mockESummary.mock.calls[0]?.[0]).toEqual({
        db: 'pubmed',
        version: '2.0',
        retmode: 'xml',
        ...eSummaryParams,
      });
      expect((result.structuredContent as { summaries: unknown[] }).summaries).toHaveLength(500);
      expect(noticeOf(result)).toBeUndefined();
      expect(contractText(result)).toContain('#### Article 500\n');
      expect(contractText(result)).toContain(
        'Fetch the remaining 500 with `pubmed_fetch_articles` (up to 200 PMIDs per call)',
      );
    },
  );

  it('asks for no more summaries than the page holds', async () => {
    page(20, ids(20), 0, true);
    mockESummary.mockReset();
    mockESummary.mockResolvedValue({ eSummaryResult: {} });
    summarize(20);
    const result = await runToolContract(searchArticlesTool, {
      query: 'asthma',
      summaryCount: 500,
    });

    expect(mockESummary.mock.calls[0]?.[0]).toMatchObject({ retmax: 20 });
    expect(noticeOf(result)).toBeUndefined();
  });

  it('clamps maxResults alone when both are past the default', async () => {
    page(5000, ids(1000), 0, true);
    mockESummary.mockReset();
    mockESummary.mockResolvedValue({ eSummaryResult: {} });
    summarize(80);
    const result = await runToolContract(searchArticlesTool, {
      query: 'asthma',
      maxResults: 1500,
      summaryCount: 80,
    });

    expect(mockESearch.mock.calls[0]?.[0]).toMatchObject({ retmax: 1000, usehistory: 'y' });
    expect(mockESummary.mock.calls[0]?.[0]).toMatchObject({ retmax: 80 });
    expect(noticeOf(result)).toBe(
      '`maxResults` 1500 is past the per-call cap of 1000, so it is served at 1000. Pass `offset: 1000` for the next page.',
    );
  });

  it('sends in-cap values as before, with no notice', async () => {
    page(5000, ids(1000), 0, true);
    mockESummary.mockReset();
    mockESummary.mockResolvedValue({ eSummaryResult: {} });
    summarize(50);
    const result = await runToolContract(searchArticlesTool, {
      query: 'asthma',
      maxResults: 1000,
      summaryCount: 50,
    });

    expect(mockESearch.mock.calls[0]?.[0]).toMatchObject({ retmax: 1000, usehistory: 'y' });
    expect(mockESummary.mock.calls[0]?.[0]).toMatchObject({ retmax: 50 });
    expect(noticeOf(result)).toBeUndefined();
  });

  it.each<[string, Record<string, unknown>, string]>([
    ['maxResults past its ceiling', { maxResults: 10_001 }, 'maxResults: Too big'],
    ['a non-integer maxResults', { maxResults: 1.5 }, 'maxResults:'],
    ['summaryCount past its ceiling', { summaryCount: 501 }, 'summaryCount: Too big'],
    ['a negative summaryCount', { summaryCount: -1 }, 'summaryCount: Too small'],
    ['a non-integer summaryCount', { summaryCount: 2.5 }, 'summaryCount:'],
  ])('still rejects %s as invalid arguments', async (_label, args, message) => {
    const result = await runToolContract(searchArticlesTool, {
      query: 'asthma',
      ...args,
    } as never);

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.InvalidParams, data: { reason: 'invalid_arguments' } },
    });
    expect(contractText(result)).toContain(message);
    expect(mockESearch).not.toHaveBeenCalled();
  });

  it('advertises each maximum and states the per-call cap', () => {
    const emitted = toJSONSchema(searchArticlesTool.input as never, {
      target: 'draft-7',
      io: 'input',
    }) as { properties: Record<string, Record<string, unknown>> };

    expect(emitted.properties.summaryCount).toMatchObject({
      type: 'integer',
      minimum: 0,
      maximum: 500,
      default: 0,
    });
    expect(emitted.properties.maxResults?.description).toContain('1000 per call');
    expect(emitted.properties.summaryCount?.description).toContain('500 per call');
    expect(emitted.properties.summaryCount?.description).not.toMatch(/\b50\b/);
  });

  describe('a page reaching PubMed’s 9,999-record window (issue #292)', () => {
    /** The window sentence for `n` matches past the window. */
    const windowSentence = (n: number) =>
      `PubMed serves no record past offset 9998, so this page ends at its 9,999-record window and ${n} more matches cannot be reached by \`offset\`; narrow the query or add filters, such as splitting it by \`dateRange\`, to reach them.`;

    it.each([
      ['a page cut short at the edge', 100, 9950, 49],
      ['the one record left at offset 9998', 20, 9998, 1],
      ['a full page that ends at the edge', 20, 9979, 20],
    ])('says so on both surfaces for %s', async (_label, maxResults, offset, served) => {
      page(385_734, ids(served, offset + 1), offset);
      const result = await runToolContract(searchArticlesTool, {
        query: 'heart failure',
        maxResults,
        offset,
      });

      expect(result.isError).toBeFalsy();
      const notice = noticeOf(result) ?? '';
      // 385734 matches − 9999 the window serves.
      expect(notice).toBe(windowSentence(375_735));
      expect(contractText(result)).toContain(notice);
    });

    it.each([
      ['a 9,999-record set read to its end', 9999, 20, 9979, 20],
      ['a page well inside the window', 385_734, 20, 9000, 20],
      ['a count-only call at the last offset', 385_734, 0, 9998, 0],
    ])('adds no window sentence for %s', async (_label, count, maxResults, offset, served) => {
      page(count, ids(served, offset + 1), offset);
      const result = await runToolContract(searchArticlesTool, {
        query: 'heart failure',
        maxResults,
        offset,
      });

      expect(result.isError).toBeFalsy();
      expect(noticeOf(result)).toBeUndefined();
    });

    it('follows the clamp sentence with the window sentence, once', async () => {
      page(50_000, ids(1000, 9000), 8999);
      const result = await runToolContract(searchArticlesTool, {
        query: 'asthma',
        maxResults: 2000,
        offset: 8999,
      });

      const notice = noticeOf(result) ?? '';
      expect(notice).toBe(
        `\`maxResults\` 2000 is past the per-call cap of 1000, so it is served at 1000. ${windowSentence(40_001)}`,
      );
      expect(notice.split('9,999-record window')).toHaveLength(2);
      expect(contractText(result)).toContain(notice);
    });

    it('names the window case in the notice description', () => {
      const description = searchArticlesTool.enrichment?.notice?.description ?? '';
      expect(description).toContain('9,999-record window');
    });
  });
});

/** The recovery this tool gives for an NCBI outage, naming the other search. (#288) */
const SEARCH_OUTAGE_RECOVERY =
  'Retry after a brief delay, or run the search through pubmed_europepmc_search with `sources: ["MED"]` to keep it to PubMed records. Its MED hits carry PMIDs, but its query syntax differs: PubMed field tags such as `[mh]` do not carry over.';

describe('searchArticlesTool NCBI outage recovery (issue #288)', () => {
  const errors = searchArticlesTool.errors ?? [];
  const declared = (reason: string) => errors.find((entry) => entry.reason === reason);
  /** The NCBI reasons that mean the search could not be answered, whatever its query. */
  const OUTAGE_REASONS = ['ncbi_unreachable', 'ncbi_timed_out', 'ncbi_deadline_exceeded'];

  it.each(OUTAGE_REASONS)('replaces only the recovery of the shared %s entry', (reason) => {
    const shared = NCBI_SERVICE_ERRORS.find((entry) => entry.reason === reason);
    expect(shared).toBeDefined();
    expect(declared(reason)).toEqual({ ...shared, recovery: SEARCH_OUTAGE_RECOVERY });
  });

  it('keeps every other NCBI entry shared and declares each reason once', () => {
    for (const shared of NCBI_SERVICE_ERRORS) {
      if (OUTAGE_REASONS.includes(shared.reason)) continue;
      expect(declared(shared.reason), shared.reason).toEqual(shared);
    }
    const reasons = errors.map((entry) => entry.reason);
    expect(reasons.length).toBeGreaterThan(NCBI_SERVICE_ERRORS.length);
    expect(new Set(reasons).size).toBe(reasons.length);
  });
});

describe('searchArticlesTool against a failing NCBI backend (issue #174)', () => {
  const BACKEND_FAILURE =
    'Search Backend failed: An error occurred while processing request. Status: 500. Source: /api/search/?r= Details: Search is temporarily unavailable. Please try again later. Details: Cannot connect to SOLR';
  /** NCBI's search-backend-failure envelope, answered with HTTP 200. */
  const ENVELOPE = `<?xml version="1.0" encoding="UTF-8" ?>\n<!DOCTYPE eSearchResult PUBLIC "-//NLM//DTD esearch 20060628//EN" "https://eutils.ncbi.nlm.nih.gov/eutils/dtd/20060628/esearch.dtd">\n<eSearchResult>\n\t<ERROR>${BACKEND_FAILURE}</ERROR>\n</eSearchResult>\n`;

  /**
   * The tool bound to the real NCBI service. Every NCBI setting the case does not name is
   * blanked, which the config reads as unset, so it takes its default.
   */
  async function loadTool(env: Record<string, string>) {
    vi.resetModules();
    vi.doUnmock('@/services/ncbi/ncbi-service.js');
    vi.doUnmock('@/services/ncbi/parsing/esummary-parser.js');
    const settings = {
      NCBI_API_KEY: '',
      NCBI_REQUEST_DELAY_MS: '',
      NCBI_MAX_CONCURRENT: '',
      NCBI_MAX_RETRIES: '',
      NCBI_TIMEOUT_MS: '',
      NCBI_TOTAL_DEADLINE_MS: '',
      ...env,
    };
    for (const [name, value] of Object.entries(settings)) vi.stubEnv(name, value);
    const { initNcbiService } = await import('@/services/ncbi/ncbi-service.js');
    initNcbiService();
    const module = await import('@/mcp-server/tools/definitions/search-articles.tool.js');
    return module.searchArticlesTool;
  }

  /**
   * The handler's first await, `sanitizeString`, loads `sanitize-html` on its first call
   * in a worker, and `vi.resetModules()` keeps that load: the framework is external. Under
   * Bun a cold load can settle after a fake-clock advance has returned, leaving the call's
   * first timer on a clock nothing moves again. Loading it here, on the real clock, means
   * every advance below covers timers the call has already armed. (#306)
   */
  beforeEach(async () => {
    const { sanitization } = await import('@cyanheads/mcp-ts-core/utils');
    await sanitization.sanitizeString('asthma', { context: 'text' });
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it.each([
    { settings: 'default settings', env: {}, jitter: 'low', random: 0, attempts: 7 },
    { settings: 'default settings', env: {}, jitter: 'high', random: 0.999, attempts: 6 },
    {
      settings: 'NCBI_TOTAL_DEADLINE_MS=20000',
      env: { NCBI_TOTAL_DEADLINE_MS: '20000' },
      jitter: 'low',
      random: 0,
      attempts: 5,
    },
    {
      settings: 'NCBI_TOTAL_DEADLINE_MS=20000',
      env: { NCBI_TOTAL_DEADLINE_MS: '20000' },
      jitter: 'high',
      random: 0.999,
      attempts: 5,
    },
  ])(
    'returns NCBI’s message as ncbi_unreachable at $settings with $jitter backoff jitter',
    async ({ env, random, attempts }) => {
      vi.spyOn(Math, 'random').mockReturnValue(random);
      const fetchSpy = vi
        .spyOn(globalThis, 'fetch')
        .mockImplementation(() => Promise.resolve(new Response(ENVELOPE, { status: 200 })));
      const tool = await loadTool(env);

      const pending = runToolContract(tool, { query: 'asthma', maxResults: 1 });
      await vi.advanceTimersByTimeAsync(61_000);
      const result = await pending;

      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.ServiceUnavailable,
          message: `NCBI API Error: ${BACKEND_FAILURE} (failed after ${attempts} attempts)`,
          data: {
            reason: 'ncbi_unreachable',
            endpoint: 'esearch',
            attempts,
            ncbiErrors: [BACKEND_FAILURE],
            recovery: { hint: SEARCH_OUTAGE_RECOVERY },
          },
        },
      });
      const text = contractText(result);
      expect(text).toContain(BACKEND_FAILURE);
      expect(readCommonMark(text)).toContain(`Recovery: ${SEARCH_OUTAGE_RECOVERY}`);
      expect(text).not.toMatch(/deadline/i);
      expect(fetchSpy).toHaveBeenCalledTimes(attempts);
    },
  );

  it('fails the next search fast once ESearch failed every attempt, naming the other search (issues #287, #288)', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(() =>
      Promise.resolve(
        new Response('<html><body>500</body></html>', {
          status: 500,
          statusText: 'Internal Server Error',
        }),
      ),
    );
    const tool = await loadTool({});

    // Call 1 spends the whole ladder: requests at 0, 1, 3, 7, 15 and 31 s.
    const first = runToolContract(tool, { query: 'aspirin cardiovascular prevention' });
    await vi.advanceTimersByTimeAsync(61_000);
    expect(await first).toMatchObject({
      isError: true,
      structuredContent: {
        error: {
          message: 'NCBI returned HTTP 500 Internal Server Error. (failed after 6 attempts)',
          data: { reason: 'ncbi_unreachable', endpoint: 'esearch', attempts: 6 },
        },
      },
    });
    expect(fetchSpy).toHaveBeenCalledTimes(6);

    // Call 2 makes one request and fails without retrying.
    const second = runToolContract(tool, { query: 'status epilepticus' });
    await vi.advanceTimersByTimeAsync(1_000);
    const result = await second;

    expect(fetchSpy).toHaveBeenCalledTimes(7);
    const failFast =
      'NCBI returned HTTP 500 Internal Server Error. (failed after 1 attempt, without retrying: the previous esearch call failed on every attempt)';
    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.ServiceUnavailable,
        message: failFast,
        data: {
          reason: 'ncbi_unreachable',
          endpoint: 'esearch',
          attempts: 1,
          recovery: { hint: SEARCH_OUTAGE_RECOVERY },
          retryable: true,
        },
      },
    });
    expect(readCommonMark(contractText(result))).toBe(
      [
        `Error: ${failFast}`,
        `Recovery: ${SEARCH_OUTAGE_RECOVERY}`,
        '(reason ncbi_unreachable · retryable)',
      ].join('\n\n'),
    );
  });

  it('reports a request the deadline aborts in flight as ncbi_deadline_exceeded, leading its hint with a retry', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(
      (_url, init) =>
        new Promise<Response>((_, reject) => {
          const signal = init?.signal as AbortSignal;
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        }),
    );
    const tool = await loadTool({ NCBI_TOTAL_DEADLINE_MS: '5000' });

    const pending = runToolContract(tool, { query: 'asthma', maxResults: 1 });
    await vi.advanceTimersByTimeAsync(5000);
    const result = await pending;

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.Timeout,
        message: 'NCBI request deadline (5000ms) exceeded',
        data: {
          reason: 'ncbi_deadline_exceeded',
          deadlineMs: 5000,
          recovery: { hint: expect.stringMatching(/^Retry\b/) },
        },
      },
    });
    const { hint } = (
      result.structuredContent as { error: { data: { recovery: { hint: string } } } }
    ).error.data.recovery;
    // A single search has no batch to reduce, so its hint names none.
    expect(hint).toBe(SEARCH_OUTAGE_RECOVERY);
    expect(hint).not.toMatch(/batch/i);
    expect(hint).not.toMatch(/^Reduce batch size/);
    expect(readCommonMark(contractText(result))).toContain(`Recovery: ${hint}`);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  /** A request that never answers: it rejects with the signal's reason once that aborts. */
  const hangUntilAborted = (init?: RequestInit) =>
    new Promise<Response>((_, reject) => {
      const signal = init?.signal as AbortSignal;
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });

  const deadlineWithNcbiErrors = {
    error: {
      code: JsonRpcErrorCode.Timeout,
      message: 'NCBI request deadline (5000ms) exceeded',
      data: {
        reason: 'ncbi_deadline_exceeded',
        deadlineMs: 5000,
        ncbiErrors: [BACKEND_FAILURE],
      },
    },
  };

  it('keeps NCBI’s diagnostics when the deadline aborts a later attempt in flight', async () => {
    // Attempt 1 answers the envelope at once. After its 1s backoff, attempt 2 hangs until
    // the 5s deadline aborts it, and that abort carries no NCBI diagnostics of its own.
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    let calls = 0;
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation((_url, init) =>
        calls++ === 0
          ? Promise.resolve(new Response(ENVELOPE, { status: 200 }))
          : hangUntilAborted(init),
      );
    const tool = await loadTool({ NCBI_TOTAL_DEADLINE_MS: '5000' });

    const pending = runToolContract(tool, { query: 'asthma', maxResults: 1 });
    await vi.advanceTimersByTimeAsync(5000);
    const result = await pending;

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject(deadlineWithNcbiErrors);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it('keeps NCBI’s diagnostics when the deadline expires while a later attempt is queued', async () => {
    // One request slot. Attempt 1 answers the envelope at once; during its 1s backoff a
    // second call takes the slot with a request that never settles, so attempt 2 waits in
    // the queue until the 5s deadline expires there.
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation((url) =>
        String(url).includes('term=blocker')
          ? new Promise<Response>(() => {})
          : Promise.resolve(new Response(ENVELOPE, { status: 200 })),
      );
    const tool = await loadTool({ NCBI_TOTAL_DEADLINE_MS: '5000', NCBI_MAX_CONCURRENT: '1' });

    const pending = runToolContract(tool, { query: 'asthma', maxResults: 1 });
    await vi.advanceTimersByTimeAsync(100);
    void runToolContract(tool, { query: 'blocker' });
    await vi.advanceTimersByTimeAsync(4900);
    const result = await pending;

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject(deadlineWithNcbiErrors);
    // Attempt 2 never left the queue: the call under test reached NCBI once.
    const own = fetchSpy.mock.calls.filter(([url]) => !String(url).includes('term=blocker'));
    expect(own).toHaveLength(1);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  /**
   * NCBI throttling every attempt with HTTP 429. However the loop stops on the 429 —
   * retries spent, or a Retry-After longer than the backoff cap — the caller gets
   * `ncbi_rate_limited`, NCBI's Retry-After, and a recovery naming the server's API-key
   * setting, on both surfaces.
   */
  const RATE_LIMIT_BODY = '{"error":"API rate limit exceeded","count":"4","limit":"3"}';

  it.each([
    {
      path: 'retries are spent',
      env: { NCBI_MAX_RETRIES: '1' },
      header: '1',
      retryAfter: 1,
      message: 'NCBI returned HTTP 429. (failed after 2 attempts)',
      fetches: 2,
    },
    {
      path: 'its Retry-After outlasts the backoff cap',
      env: {},
      header: '40',
      retryAfter: 40,
      message: 'NCBI returned HTTP 429.',
      fetches: 1,
    },
  ])(
    'reports a throttled NCBI as ncbi_rate_limited with its hint when $path',
    async ({ env, header, retryAfter, message, fetches }) => {
      vi.spyOn(Math, 'random').mockReturnValue(0.5);
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(() =>
        Promise.resolve(
          new Response(RATE_LIMIT_BODY, {
            status: 429,
            headers: { 'content-type': 'application/json', 'retry-after': header },
          }),
        ),
      );
      const tool = await loadTool(env);

      const pending = runToolContract(tool, { query: 'asthma', maxResults: 1 });
      await vi.advanceTimersByTimeAsync(5000);
      const result = await pending;

      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.RateLimited,
          message,
          data: {
            reason: 'ncbi_rate_limited',
            endpoint: 'esearch',
            retryAfter,
            recovery: { hint: expect.stringContaining('NCBI_API_KEY') },
          },
        },
      });
      const { hint } = (
        result.structuredContent as { error: { data: { recovery: { hint: string } } } }
      ).error.data.recovery;
      const text = readCommonMark(contractText(result));
      expect(text).toContain(message);
      expect(text).toContain(hint);
      expect(text).toContain('reason ncbi_rate_limited');
      expect(text).toContain(`retry after ${header} s`);
      expect(fetchSpy).toHaveBeenCalledTimes(fetches);
    },
  );

  it('reports an HTTP 504 on every attempt as ncbi_timed_out, naming the other search on both surfaces', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(() =>
        Promise.resolve(new Response('', { status: 504, statusText: 'Gateway Timeout' })),
      );
    const tool = await loadTool({ NCBI_MAX_RETRIES: '1' });

    const pending = runToolContract(tool, { query: 'asthma', maxResults: 1 });
    await vi.advanceTimersByTimeAsync(5000);
    const result = await pending;

    const message = 'NCBI returned HTTP 504 Gateway Timeout. (failed after 2 attempts)';
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.Timeout,
        message,
        data: {
          reason: 'ncbi_timed_out',
          endpoint: 'esearch',
          attempts: 2,
          recovery: { hint: SEARCH_OUTAGE_RECOVERY },
          retryable: true,
        },
      },
    });
    expect(readCommonMark(contractText(result))).toBe(
      [
        `Error: ${message}`,
        `Recovery: ${SEARCH_OUTAGE_RECOVERY}`,
        '(reason ncbi_timed_out · retryable)',
      ].join('\n\n'),
    );
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });
});

describe('searchArticlesTool summary links (issue #307)', () => {
  beforeEach(() => {
    mockESearch.mockReset();
    mockESummary.mockReset();
    mockExtractBriefSummaries.mockReset();
    mockExtractBriefSummaries.mockImplementation(realExtractBriefSummaries);
    mockESearch.mockResolvedValue({
      count: 6,
      idList: ['20301340', '25905212', '36356174', '42330151', '40825089', '42474064'],
      retmax: 20,
      retstart: 0,
      queryTranslation: 'x',
    });
    mockESummary.mockResolvedValue(parseESummaryXml(CHAPTER_DATES_ESUMMARY_XML));
  });

  const link = (label: string, url: string) =>
    `⟨strong⟩${label}:⟨/strong⟩ ⟨a href=${url}⟩${url}⟨/a⟩`;

  it('renders every summary PubMed and PMC URL as a CommonMark link to its structuredContent URL', async () => {
    const result = await runToolContract(searchArticlesTool, { query: 'x', summaryCount: 6 });
    const { summaries } = result.structuredContent as {
      summaries: { pubmedUrl: string; pmcUrl?: string }[];
    };
    const read = readCommonMark(contractText(result));

    expect(summaries).toHaveLength(6);
    expect(summaries.filter((s) => s.pmcUrl)).toHaveLength(1);
    for (const s of summaries) {
      expect(read).toContain(link('PubMed', s.pubmedUrl));
      if (s.pmcUrl) expect(read).toContain(link('PMC', s.pmcUrl));
    }
    // No label is followed by a URL a reader sees as plain text.
    expect(read).not.toMatch(/⟨\/strong⟩ https?:\/\//);
  });

  it('renders a summary URL that cannot be an autolink as text reading back the URL, never a broken link', () => {
    const pubmedUrl = 'https://pubmed.ncbi.nlm.nih.gov/<b>1</b>/';
    const pmcUrl = 'https://pmc.ncbi.nlm.nih.gov/articles/PMC 1/';
    const text =
      textBlocks(
        searchArticlesTool.format!({
          query: 'x',
          offset: 0,
          pmids: ['1'],
          summaries: [{ pmid: '1', pmcId: 'PMC1', pmcUrl, pubmedUrl }],
          searchUrl: 'https://pubmed.ncbi.nlm.nih.gov/?term=x',
          totalCount: 1,
        }),
      )[0]?.text ?? '';
    const read = readCommonMark(text.slice(text.indexOf('**PMID:**')));

    expect(read).toBe(
      [
        '⟨strong⟩PMID:⟨/strong⟩ 1',
        '⟨strong⟩PMCID:⟨/strong⟩ PMC1',
        `⟨strong⟩PubMed:⟨/strong⟩ ${pubmedUrl}`,
        `⟨strong⟩PMC:⟨/strong⟩ ${pmcUrl}`,
      ].join('\n'),
    );
  });
});

describe('searchArticlesTool summary languages (issue #309)', () => {
  /** The PMIDs of the fixture, in NCBI's order: the unknown 99999999 among them. */
  const PMIDS = ['20301295', '34463784', '43020712', '99999999', '25881375', '42233801'];

  beforeEach(() => {
    mockESearch.mockReset();
    mockESummary.mockReset();
    mockExtractBriefSummaries.mockReset();
    mockExtractBriefSummaries.mockImplementation(realExtractBriefSummaries);
    mockESearch.mockResolvedValue({
      count: PMIDS.length,
      idList: PMIDS,
      retmax: 20,
      retstart: 0,
      queryTranslation: 'x',
    });
    mockESummary.mockResolvedValue(parseESummaryXml(LANGUAGES_ESUMMARY_XML));
  });

  const search = async () => {
    const result = await runToolContract(searchArticlesTool, {
      query: 'x',
      summaryCount: PMIDS.length,
    });
    const { summaries } = result.structuredContent as {
      summaries: { pmid: string; languages?: string[] }[];
    };
    const blocks = contractText(result).split('\n#### ').slice(1);
    const blockOf = (pmid: string) => blocks.find((b) => b.includes(`**PMID:** ${pmid}\n`)) ?? '';
    return { summaries, blocks, blockOf };
  };

  it("carries every code of each summary on both surfaces, in NCBI's order", async () => {
    const { summaries, blocks, blockOf } = await search();

    expect(summaries.map((s) => s.pmid)).toEqual(PMIDS);
    expect(blocks).toHaveLength(PMIDS.length);
    for (const [pmid, languages] of LANGUAGES_BY_PMID) {
      expect(summaries.find((s) => s.pmid === pmid)?.languages, pmid).toEqual(languages);
      expect(blockOf(pmid), pmid).toContain(`\n**Language:** ${languages.join(', ')}\n`);
    }
    expect(blockOf('25881375')).toContain('**Language:** ara, eng, fre, ger, por, spa\n');
    // Beside the record's venue and type, ahead of its dates.
    expect(blockOf('42233801')).toContain(
      '**Source:** Cien Saude Colet\n**Language:** por, eng, spa\n**Published:** 2026-04\n',
    );
  });

  it('gives a summary ESummary did not describe no languages on either surface', async () => {
    const { summaries, blockOf } = await search();

    expect(summaries.find((s) => s.pmid === '99999999')).not.toHaveProperty('languages');
    expect(blockOf('99999999')).not.toBe('');
    expect(blockOf('99999999')).not.toContain('**Language:**');
  });
});

describe('searchArticlesTool summary notices (issue #338)', () => {
  beforeEach(() => {
    mockESearch.mockReset();
    mockESummary.mockReset();
    mockExtractBriefSummaries.mockReset();
    mockExtractBriefSummaries.mockImplementation(realExtractBriefSummaries);
    mockESearch.mockResolvedValue({
      count: NOTICES_PMIDS.length,
      idList: NOTICES_PMIDS,
      retmax: 20,
      retstart: 0,
      queryTranslation: 'x',
    });
    mockESummary.mockResolvedValue(parseESummaryXml(NOTICES_ESUMMARY_XML));
  });

  const search = async () => {
    const result = await runToolContract(searchArticlesTool, {
      query: 'x',
      summaryCount: NOTICES_PMIDS.length,
    });
    const { summaries } = result.structuredContent as {
      summaries: { pmid: string; notices?: unknown[] }[];
    };
    const blocks = contractText(result).split('\n#### ').slice(1);
    const blockOf = (pmid: string) => blocks.find((b) => b.includes(`**PMID:** ${pmid}\n`)) ?? '';
    return { summaries, blockOf };
  };

  it('leaves the row of a record no link qualifies as it was, on both surfaces', async () => {
    const { summaries, blockOf } = await search();

    for (const pmid of ['40251503', '42670670', '23235679', '34116029']) {
      expect(
        summaries.find((s) => s.pmid === pmid),
        pmid,
      ).not.toHaveProperty('notices');
    }
    expect(blockOf('40251503')).toBe(
      [
        'Retraction Note: MicroRNA-582-3p negatively regulates cell proliferation and cell cycle progression in acute myeloid leukemia by targeting cyclin B2.',
        '**PMID:** 40251503',
        '**Authors:** Li H, Tian X, Wang P',
        '**Source:** Cell Mol Biol Lett',
        '**Published:** 2025-04-18',
        '**Epub:** 2025-04-18',
        '**DOI:** 10.1186/s11658-025-00729-3',
        '**PMCID:** PMC12008909',
        '**PubMed:** <https://pubmed.ncbi.nlm.nih.gov/40251503/>',
        '**PMC:** <https://pmc.ncbi.nlm.nih.gov/articles/PMC12008909/>',
        '',
      ].join('\n'),
    );
    expect(blockOf('42670670')).toBe(
      [
        "WITHDRAWAL-Administrative Duplicate Publication: Surgery Wards Health Caregivers' Knowledge, Attitude, and Practices Regarding the Pre-Operative Shower: A French Multi-Center Descriptive Survey.",
        '**PMID:** 42670670',
        '**Source:** Surg Infect (Larchmt)',
        '**Published:** 2026-11',
        '**Epub:** 2026-08-31',
        '**DOI:** 10.1177/10962964261474468',
        '**PubMed:** <https://pubmed.ncbi.nlm.nih.gov/42670670/>',
        '',
      ].join('\n'),
    );
    expect(blockOf('23235679')).toBe(
      [
        'Guidewire-assisted cannulation of the common bile duct for the prevention of post-endoscopic retrograde cholangiopancreatography (ERCP) pancreatitis.',
        '**PMID:** 23235679',
        '**Authors:** Tse F, Yuan Y, Moayyedi P',
        '**Source:** Cochrane Database Syst Rev',
        '**Published:** 2012-12-12',
        '**Epub:** 2012-12-12',
        '**DOI:** 10.1002/14651858.CD009662.pub2',
        '**PMCID:** PMC6885057',
        '**PubMed:** <https://pubmed.ncbi.nlm.nih.gov/23235679/>',
        '**PMC:** <https://pmc.ncbi.nlm.nih.gov/articles/PMC6885057/>',
        '',
      ].join('\n'),
    );
    expect(blockOf('34116029')).toBe(
      [
        "A Pilot Study on Automatic Three-Dimensional Quantification of Barrett's Esophagus for Risk Stratification and Therapy Monitoring.",
        '**PMID:** 34116029',
        '**Authors:** Ali S, Bailey A, Ash S',
        '**Source:** Gastroenterology',
        '**Published:** 2021-09',
        '**Epub:** 2021-06-08',
        '**DOI:** 10.1053/j.gastro.2021.05.059',
        '**PMCID:** PMC7617121',
        '**PubMed:** <https://pubmed.ncbi.nlm.nih.gov/34116029/>',
        '**PMC:** <https://pmc.ncbi.nlm.nih.gov/articles/PMC7617121/>',
        '',
      ].join('\n'),
    );
  });

  it("opens a retracted record's row on the retraction warning, ahead of its fields", async () => {
    const { summaries, blockOf } = await search();

    expect(summaries.find((s) => s.pmid === '9500320')?.notices).toStrictEqual([
      {
        refType: 'RetractionIn',
        refSource: 'Lancet. 2004 Mar 6;363(9411):750. doi: 10.1016/S0140-6736(04)15715-2.',
        pmid: '15016483',
      },
      {
        refType: 'RetractionIn',
        refSource: 'Lancet. 2010 Feb 6;375(9713):445. doi: 10.1016/S0140-6736(10)60175-4.',
        pmid: '20137807',
      },
      {
        refType: 'ExpressionOfConcernIn',
        refSource:
          'Eur J Gastroenterol Hepatol. 2011 Nov;23(11):1082. doi: 10.1097/MEG.0b013e328349d184.',
        pmid: '21971344',
      },
    ]);
    expect(blockOf('9500320')).toBe(
      [
        'Ileal-lymphoid-nodular hyperplasia, non-specific colitis, and pervasive developmental disorder in children.',
        '',
        '**Retracted:** NCBI links a retraction notice to this article.',
        '- **RetractionIn:** Lancet. 2004 Mar 6;363(9411):750. doi: 10.1016/S0140-6736(04)15715-2. — PMID 15016483',
        '- **RetractionIn:** Lancet. 2010 Feb 6;375(9713):445. doi: 10.1016/S0140-6736(10)60175-4. — PMID 20137807',
        '- **ExpressionOfConcernIn:** Eur J Gastroenterol Hepatol. 2011 Nov;23(11):1082. doi: 10.1097/MEG.0b013e328349d184. — PMID 21971344',
        '',
        '**PMID:** 9500320',
        '**Authors:** Wakefield AJ, Murch SH, Anthony A',
        '**Source:** Lancet',
        '**Published:** 1998-02-28',
        '**DOI:** 10.1016/s0140-6736(97)11096-0',
        '**PubMed:** <https://pubmed.ncbi.nlm.nih.gov/9500320/>',
        '',
      ].join('\n'),
    );
    // The notice list closes before the fields, which stay a paragraph of their
    // own rather than lines of the last notice.
    expect(readCommonMark(`#### ${blockOf('9500320')}`)).toContain(
      '⟨bullet_list_close⟩\n\n⟨strong⟩PMID:⟨/strong⟩ 9500320\n',
    );
  });

  it('opens an erratum-only row on the notice heading, with no retraction warning', async () => {
    const { blockOf } = await search();

    expect(blockOf('39624286')).toContain(
      'Byzantine attacks.\n\n**Notices:**\n- **ErratumIn:** Heliyon. 2025 Jun 30;11(12):e43572. doi: 10.1016/j.heliyon.2025.e43572. — PMID 41216527\n\n**PMID:** 39624286\n',
    );
    expect(blockOf('39624286')).not.toContain('**Retracted:**');
  });
});

describe('searchArticlesTool call deadline (issue #310)', () => {
  const STARTED_AT = Date.UTC(2026, 0, 1);

  beforeEach(() => {
    mockESearch.mockReset();
    mockESummary.mockReset();
    mockExtractBriefSummaries.mockReset();
    mockExtractBriefSummaries.mockResolvedValue([]);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(STARTED_AT);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('passes ESearch and the ESummary after it one deadline, started with the call, beside ctx.signal', async () => {
    mockESearch.mockResolvedValue({
      count: 1,
      idList: ['111'],
      retmax: 20,
      retstart: 0,
      queryTranslation: 'asthma',
      webEnv: 'NCBI_ENV',
      queryKey: '1',
    });
    mockESummary.mockResolvedValue({});
    const ctx = createMockContext({ errors: searchArticlesTool.errors });
    const input = searchArticlesTool.input.parse({ query: 'asthma', summaryCount: 1 });
    await searchArticlesTool.handler(input, ctx);

    expect(mockESearch).toHaveBeenCalledTimes(1);
    expect(mockESummary).toHaveBeenCalledTimes(1);
    const searchOptions = mockESearch.mock.lastCall?.[1];
    const summaryOptions = mockESummary.mock.lastCall?.[1];
    expect(searchOptions).toEqual({
      signal: ctx.signal,
      deadline: { expiresAt: STARTED_AT + 50_000, totalMs: 50_000 },
    });
    expect(searchOptions.signal).toBe(ctx.signal);
    expect(summaryOptions.signal).toBe(ctx.signal);
    expect(summaryOptions.deadline).toBe(searchOptions.deadline);
  });
});

/** An ESearch body as NCBI writes one, with the members a case names. */
const eSearchXml = (count: number, queryTranslation: string, rest = '') =>
  `<?xml version="1.0" encoding="UTF-8" ?>\n<eSearchResult><Count>${count}</Count><RetMax>0</RetMax><RetStart>0</RetStart><IdList/><TranslationSet/><QueryTranslation>${queryTranslation}</QueryTranslation>${rest}</eSearchResult>\n`;

const quotedMiss = (...clauses: string[]) =>
  `<WarningList>${clauses.map((c) => `<QuotedPhraseNotFound>${c}</QuotedPhraseNotFound>`).join('')}<OutputMessage>No items found.</OutputMessage></WarningList>`;

describe('searchArticlesTool author and language operators (issue #363)', () => {
  beforeEach(() => {
    mockESearch.mockReset();
  });

  // Every form is tabled at `booleanFilterClause`; this proves the wiring.
  it('applies each filter’s operators inside its own group, on both surfaces', async () => {
    mockESearch.mockResolvedValue(eSearchResultOf(eSearchXml(41, 'x')));
    const result = await runToolContract(searchArticlesTool, {
      query: 'crispr base editing',
      author: 'Liu DR OR Kim JS',
      journal: 'Nature',
      language: 'english, french',
      maxResults: 0,
    });

    const term =
      'crispr base editing AND (Liu DR[Author] OR Kim JS[Author]) AND "Nature"[Journal] AND (english[Language] OR french[Language])';
    expect(mockESearch).toHaveBeenCalledTimes(1);
    expect(mockESearch.mock.calls[0]?.[0]?.term).toBe(term);
    expect(result.structuredContent).toMatchObject({
      effectiveQuery: term,
      appliedFilters: { author: 'Liu DR OR Kim JS', language: 'english, french' },
    });
    expect(contractText(result)).toContain(term);
  });

  it.each([
    [{ author: 'NOT Liu DR' }, ['author'], '`author` has a NOT'],
    [{ language: 'NOT english' }, ['language'], '`language` has a NOT'],
    [
      { author: 'Smith J OR NOT Lee K', language: 'not english' },
      ['author', 'language'],
      '`author`, `language` each have a NOT',
    ],
  ])('rejects %j as negated_filter without calling NCBI', async (filters, fields, opening) => {
    const result = await runToolContract(searchArticlesTool, { query: 'asthma', ...filters });

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.ValidationError,
        data: { reason: 'negated_filter', retryable: false, fields },
      },
    });
    const text = readCommonMark(contractText(result));
    expect(text).toContain(opening);
    expect(text).toContain('Put the exclusion in `query` instead.');
    expect(text).toContain('Recovery: Move the exclusion to `query`');
    expect(mockESearch).not.toHaveBeenCalled();
  });

  // ESearch's answers to `Not Christelle[Author]` and `Not Smith[Author]`, 2026-12-22.
  it('searches the surname Not with a forename when PubMed holds that author', async () => {
    mockESearch.mockResolvedValue(
      eSearchResultOf(eSearchXml(25, 'not, christelle[Author] OR not christelle[Author]')),
    );
    const result = await runToolContract(searchArticlesTool, {
      author: 'Not Christelle',
      maxResults: 0,
    });

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      totalCount: 25,
      effectiveQuery: 'Not Christelle[Author]',
    });
    expect(mockESearch).toHaveBeenCalledTimes(1);
  });

  it('rejects an author whose Not PubMed searched for as a word', async () => {
    mockESearch.mockResolvedValue(
      eSearchResultOf(eSearchXml(92031, '"Not"[All Fields] AND Smith[Author]')),
    );
    const result = await runToolContract(searchArticlesTool, { author: 'Not Smith' });

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.ValidationError,
        data: { reason: 'negated_filter', retryable: false, fields: ['author'] },
      },
    });
    const text = readCommonMark(contractText(result));
    expect(text).toContain(
      'PubMed did not read `Not Smith` as one name: it searched for the word "Not" and the rest of the name apart',
    );
    expect(text).toContain('For the surname Not, give initials, such as `Not R`');
    // PubMed does hold organizations named so, in its other author field (`Not Without Hope`).
    expect(text).toContain('for an organization, search `query` for `"name"[cn]`');
    expect(text).toContain('Recovery: Move the exclusion to `query`');
    expect(mockESearch).toHaveBeenCalledTimes(1);
  });

  // Every form is tabled at `authorReadAsExclusion`; these prove the wiring, with
  // ESearch's answers of 2026-12-26. (#376)
  it('rejects a split name PubMed writes back without its accent, naming the one split', async () => {
    mockESearch.mockResolvedValue(
      eSearchResultOf(
        eSearchXml(
          29_974,
          'not, christelle[Author] OR not christelle[Author] OR ("Not"[All Fields] AND Muller[Author])',
        ),
      ),
    );
    const result = await runToolContract(searchArticlesTool, {
      author: 'Not Christelle OR Not Müller',
    });

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: { data: { reason: 'negated_filter', retryable: false, fields: ['author'] } },
    });
    expect(readCommonMark(contractText(result))).toContain(
      'PubMed did not read `Not Müller` as one name',
    );
    expect(mockESearch).toHaveBeenCalledTimes(1);
  });

  it('searches on when PubMed dropped a name whole instead of splitting it', async () => {
    mockESearch.mockResolvedValue(
      eSearchResultOf(
        eSearchXml(
          10_002,
          '"Not"[All Fields] AND smith j[Author]',
          '<ErrorList><PhraseNotFound>Muller-Schmidt</PhraseNotFound></ErrorList>',
        ),
      ),
    );
    const result = await runToolContract(searchArticlesTool, {
      query: '"not"',
      author: 'Not Müller-Schmidt OR Smith J',
      maxResults: 0,
    });

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      totalCount: 10_002,
      notice: expect.stringContaining('PubMed matched nothing for `Muller-Schmidt`'),
    });
  });

  it('keeps curly quotes and full-width brackets inside their own filter', async () => {
    mockESearch.mockResolvedValue(eSearchResultOf(eSearchXml(0, 'x')));
    const result = await runToolContract(searchArticlesTool, {
      query: 'cancer “x”',
      author: 'Liu DR） OR （Kim JS',
      journal: 'Lancet” OR “BMJ',
      language: 'english，french',
      maxResults: 0,
    });

    const term =
      'cancer “x” AND (Liu DR[Author] OR Kim JS[Author]) AND "Lancet OR BMJ"[Journal] AND (english[Language] OR french[Language])';
    expect(mockESearch.mock.calls[0]?.[0]?.term).toBe(term);
    expect(result.structuredContent).toMatchObject({ effectiveQuery: term });
  });

  it('gives an unmatched side of a language group the language advice, beside its hits', async () => {
    // ESearch's answer to `asthma AND (en[Language] OR french[Language])`.
    mockESearch.mockResolvedValue(
      eSearchResultOf(
        eSearchXml(
          5038,
          '"asthma"[MeSH Terms] AND "french"[Language]',
          '<ErrorList><PhraseNotFound>en</PhraseNotFound></ErrorList>',
        ),
      ),
    );
    const result = await runToolContract(searchArticlesTool, {
      query: 'asthma',
      language: 'en OR french',
      maxResults: 0,
    });

    const { notice } = result.structuredContent as { notice?: string };
    expect(notice).toBe(
      'PubMed matched nothing for `en`, so that clause contributed no results. A language matches by its English name or three-letter NLM code, such as `english` or `eng`; a two-letter code such as `en` matches nothing.',
    );
    expect(contractText(result)).toContain(notice);
  });
});

describe('searchArticlesTool names PubMed maps to its own (issue #371)', () => {
  const FIRST = 'cancer AND "NEJM"[Journal]';
  const LOOKUP = '(NEJM[Journal])';
  const RERUN = 'cancer AND "n engl j med"[Journal]';
  const NEJM_MISS = eSearchXml(0, FIRST, quotedMiss('"NEJM"[Journal]'));
  const NEJM_MAPPED = eSearchXml(88_686, '"n engl j med"[Journal]');
  const NEJM_NOTICE =
    '`NEJM` was searched as `"n engl j med"[Journal]`, the one journal PubMed maps that name to. Check that it is the journal you meant.';
  const MISS_NOTICE =
    'PubMed matched nothing for `"NEJM"[Journal]`, so that clause contributed no results. A journal matches by its NLM title abbreviation, such as `N Engl J Med`, its ISSN, or its full title as NLM records it.';

  const unavailable = () =>
    new McpError(JsonRpcErrorCode.ServiceUnavailable, 'down', { reason: 'ncbi_unreachable' });

  beforeEach(() => {
    mockESearch.mockReset();
    mockESummary.mockReset();
    mockExtractBriefSummaries.mockReset();
    mockExtractBriefSummaries.mockResolvedValue([]);
  });

  /** Answers ESearch by term; a term with no answer fails the test by its name. */
  const answers = (byTerm: Record<string, object | Error>) => {
    const table = new Map(Object.entries(byTerm));
    mockESearch.mockImplementation(async ({ term }: { term: string }) => {
      const value = table.get(term);
      if (value === undefined) throw new Error(`unexpected term: ${term}`);
      if (value instanceof Error) throw value;
      return value;
    });
  };

  it('searches a journal again under PubMed’s name for it, on both surfaces', async () => {
    answers({
      [FIRST]: eSearchResultOf(NEJM_MISS),
      [LOOKUP]: eSearchResultOf(NEJM_MAPPED),
      [RERUN]: {
        ...eSearchResultOf(eSearchXml(14_238, 'x')),
        idList: ['32343890', '39660834'],
        webEnv: 'RERUN',
        queryKey: '7',
      },
    });
    mockESummary.mockResolvedValue({});
    // A later page: the same three terms, with the caller's page and sort.
    const result = await runToolContract(searchArticlesTool, {
      query: 'cancer',
      journal: '"NEJM"',
      offset: 2,
      maxResults: 2,
      summaryCount: 2,
      sort: 'pub_date',
    });

    expect(mockESearch.mock.calls.map(([params]) => params.term)).toEqual([FIRST, LOOKUP, RERUN]);
    expect(mockESearch.mock.calls[1]?.[0]).toEqual({ db: 'pubmed', term: LOOKUP, retmax: 0 });
    expect(mockESearch.mock.calls[2]?.[0]).toMatchObject({
      retstart: 2,
      retmax: 2,
      sort: 'pub_date',
      usehistory: 'y',
    });
    expect(mockESummary.mock.calls[0]?.[0]).toMatchObject({ WebEnv: 'RERUN', query_key: '7' });
    expect(result.structuredContent).toMatchObject({
      totalCount: 14_238,
      pmids: ['32343890', '39660834'],
      effectiveQuery: RERUN,
      appliedFilters: { journal: 'n engl j med' },
      notice: NEJM_NOTICE,
      searchUrl: `https://pubmed.ncbi.nlm.nih.gov/?term=${encodeURIComponent(RERUN)}`,
    });
    const text = contractText(result);
    expect(text).toContain(NEJM_NOTICE);
    expect(text).toContain('- **Journal:** `n engl j med`');
    expect(text).not.toContain('"NEJM"[Journal]');
  });

  it('looks every unmatched name up at once and leaves the matched ones as sent', async () => {
    answers({
      '"NEJM"[Journal] AND ("Humans"[MeSH Terms] AND "heart attack"[MeSH Terms]) AND english[Language]':
        eSearchResultOf(
          eSearchXml(0, 'x', quotedMiss('"NEJM"[Journal]', '"heart attack"[MeSH Terms]')),
        ),
      '(NEJM[Journal]) AND (heart attack[MeSH Terms])': eSearchResultOf(
        eSearchXml(2052, '"n engl j med"[Journal] AND "myocardial infarction"[MeSH Terms]'),
      ),
      '"n engl j med"[Journal] AND ("Humans"[MeSH Terms] AND "myocardial infarction"[MeSH Terms]) AND english[Language]':
        eSearchResultOf(eSearchXml(1900, 'x')),
    });
    const result = await runToolContract(searchArticlesTool, {
      journal: 'NEJM',
      meshTerms: ['Humans', 'heart attack'],
      language: 'english',
      maxResults: 0,
    });

    expect(mockESearch).toHaveBeenCalledTimes(3);
    expect(result.structuredContent).toMatchObject({
      totalCount: 1900,
      appliedFilters: { journal: 'n engl j med', meshTerms: ['Humans', 'myocardial infarction'] },
      notice: `${NEJM_NOTICE} \`heart attack\` was searched as \`"myocardial infarction"[MeSH Terms]\`, the one MeSH term PubMed maps that name to.`,
    });
  });

  // ESearch reports the value in its own spelling. Captured 2026-12-26. (#376)
  it('maps a value PubMed reports with its accent and apostrophe respelled', async () => {
    answers({
      '("Behçet’s Disease"[MeSH Terms])': eSearchResultOf(
        eSearchXml(
          0,
          '"Behcet\'s Disease"[MeSH Terms]',
          quotedMiss('"Behcet\'s Disease"[MeSH Terms]'),
        ),
      ),
      '(Behçet’s Disease[MeSH Terms])': eSearchResultOf(
        eSearchXml(10_920, '"behcet syndrome"[MeSH Terms]'),
      ),
      '("behcet syndrome"[MeSH Terms])': eSearchResultOf(eSearchXml(10_920, 'x')),
    });
    const result = await runToolContract(searchArticlesTool, {
      meshTerms: ['Behçet’s Disease'],
      maxResults: 0,
    });

    const notice =
      '`Behçet’s Disease` was searched as `"behcet syndrome"[MeSH Terms]`, the one MeSH term PubMed maps that name to.';
    expect(result.structuredContent).toMatchObject({
      totalCount: 10_920,
      appliedFilters: { meshTerms: ['behcet syndrome'] },
      notice,
    });
    expect(contractText(result)).toContain(notice);
  });

  it('gives the empty-result guidance after a substitution that still matches nothing', async () => {
    answers({
      [FIRST]: eSearchResultOf(NEJM_MISS),
      [LOOKUP]: eSearchResultOf(NEJM_MAPPED),
      [RERUN]: eSearchResultOf(eSearchXml(0, 'x')),
    });
    const result = await runToolContract(searchArticlesTool, { query: 'cancer', journal: 'NEJM' });

    const { notice } = result.structuredContent as { notice: string };
    expect(notice).toMatch(/^`NEJM` was searched as .* No results matched your query/);
    expect(notice).not.toContain('matched nothing for');
  });

  it('is not rerun when one of the names has no mapping, and names both as before', async () => {
    const term = 'cancer AND ("heart attack"[MeSH Terms] AND "zzqx"[MeSH Terms])';
    answers({
      [term]: eSearchResultOf(
        eSearchXml(0, 'x', quotedMiss('"heart attack"[MeSH Terms]', '"zzqx"[MeSH Terms]')),
      ),
      '(heart attack[MeSH Terms]) AND (zzqx[MeSH Terms])': eSearchResultOf(
        eSearchXml(
          0,
          '"myocardial infarction"[MeSH Terms]',
          '<ErrorList><PhraseNotFound>zzqx</PhraseNotFound></ErrorList>',
        ),
      ),
    });
    const result = await runToolContract(searchArticlesTool, {
      query: 'cancer',
      meshTerms: ['heart attack', 'zzqx'],
    });

    expect(mockESearch).toHaveBeenCalledTimes(2);
    expect(result.structuredContent).toMatchObject({
      effectiveQuery: term,
      appliedFilters: { meshTerms: ['heart attack', 'zzqx'] },
      notice: expect.stringContaining(
        'PubMed matched nothing for `"heart attack"[MeSH Terms]`, `"zzqx"[MeSH Terms]`, so those clauses contributed no results.',
      ),
    });
  });

  it.each<[string, Record<string, unknown>, string]>([
    ['every filter matches', { journal: 'Lancet', meshTerms: ['Asthma'] }, ''],
    [
      'only a publication type is unmatched',
      { publicationTypes: ['RCT'], journal: 'Lancet' },
      quotedMiss('"RCT"[Publication Type]'),
    ],
    [
      'only a clause in the query is unmatched',
      { query: '"NEJM"[Journal]', journal: 'Lancet' },
      quotedMiss('"NEJM"[Journal]'),
    ],
  ])('sends no other request when %s', async (_label, args, rest) => {
    mockESearch.mockResolvedValue(eSearchResultOf(eSearchXml(0, 'x', rest)));
    await runToolContract(searchArticlesTool, args as never);
    expect(mockESearch).toHaveBeenCalledTimes(1);
  });

  it.each<[string, number, Record<string, object | Error>]>([
    ['lookup', 2, { [LOOKUP]: unavailable() }],
    ['rerun', 3, { [LOOKUP]: eSearchResultOf(NEJM_MAPPED), [RERUN]: unavailable() }],
  ])('keeps the first result and its notice when the %s fails', async (_step, requests, later) => {
    answers({ [FIRST]: eSearchResultOf(NEJM_MISS), ...later });
    const result = await runToolContract(searchArticlesTool, { query: 'cancer', journal: 'NEJM' });

    expect(result.isError).toBeFalsy();
    expect(mockESearch).toHaveBeenCalledTimes(requests);
    expect(result.structuredContent).toMatchObject({
      totalCount: 0,
      effectiveQuery: FIRST,
      appliedFilters: { journal: 'NEJM' },
      notice: MISS_NOTICE,
    });
  });

  it('rejects with the caller’s reason when the caller cancels during the lookup', async () => {
    const controller = new AbortController();
    const reason = new DOMException('caller left', 'AbortError');
    mockESearch.mockImplementation(async ({ term }: { term: string }) => {
      if (term !== LOOKUP) return eSearchResultOf(NEJM_MISS);
      controller.abort(reason);
      throw reason;
    });
    const ctx = createMockContext({ errors: searchArticlesTool.errors, signal: controller.signal });
    const input = searchArticlesTool.input.parse({ query: 'cancer', journal: 'NEJM' });

    await expect(searchArticlesTool.handler(input, ctx)).rejects.toBe(reason);
    expect(mockESearch).toHaveBeenCalledTimes(2);
  });

  it('rejects on a failure that is no upstream one', async () => {
    answers({ [FIRST]: eSearchResultOf(NEJM_MISS), [LOOKUP]: new TypeError('defect') });
    const ctx = createMockContext({ errors: searchArticlesTool.errors });
    const input = searchArticlesTool.input.parse({ query: 'cancer', journal: 'NEJM' });
    await expect(searchArticlesTool.handler(input, ctx)).rejects.toThrow('defect');
  });

  it('gives the lookup and the rerun each half the time the call has left', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(Date.UTC(2026, 0, 1));
      answers({
        [FIRST]: eSearchResultOf(NEJM_MISS),
        [LOOKUP]: eSearchResultOf(NEJM_MAPPED),
        [RERUN]: eSearchResultOf(eSearchXml(1, 'x')),
      });
      await runToolContract(searchArticlesTool, { query: 'cancer', journal: 'NEJM' });
      expect(mockESearch.mock.calls.map(([, options]) => options.deadline.totalMs)).toEqual([
        50_000, 25_000, 25_000,
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('describes the substitution in the filters, the enrichment, and the notice', () => {
    const { input, enrichment } = searchArticlesTool;
    expect(input.shape.journal.description).toContain('PubMed maps it to');
    expect(input.shape.meshTerms.description).toContain('PubMed maps it to');
    for (const field of ['effectiveQuery', 'appliedFilters', 'notice'] as const) {
      expect(enrichment?.[field].description, field).toContain('PubMed maps it to');
    }
  });
});

describe('searchArticlesTool text in letters PubMed does not read (issue #377)', () => {
  beforeEach(() => {
    mockESearch.mockReset();
  });

  const run = async (args: Record<string, unknown>) => {
    const result = await runToolContract(searchArticlesTool, { maxResults: 0, ...args } as never);
    return {
      result,
      structured: result.structuredContent as Record<string, unknown> & { notice?: string },
      text: readCommonMark(contractText(result)),
    };
  };

  // Every form of a name is tabled at `booleanFilterClause` and `isUnsearchablePhrase`.
  it.each<[Record<string, unknown>, string[], string]>([
    [{ author: '李 J' }, ['author'], '`李 J` in `author`'],
    [{ author: 'Kim JS OR 王伟' }, ['author'], '`王伟` in `author`'],
    [{ author: 'Νίκος A' }, ['author'], '`Νίκος A` in `author`'],
    [{ journal: '"中华医学杂志"' }, ['journal'], '`中华医学杂志` in `journal`'],
    [{ meshTerms: ['', 'Neoplasms', ' 肿瘤 '] }, ['meshTerms.2'], '`肿瘤` in `meshTerms.2`'],
    [
      { publicationTypes: ['综述', 'Review'] },
      ['publicationTypes.0'],
      '`综述` in `publicationTypes.0`',
    ],
    [{ language: '中文' }, ['language'], '`中文` in `language`'],
    [
      {
        author: '王伟 OR Wang W OR 李 J',
        journal: '柳叶刀',
        meshTerms: ['肿瘤', '心脏病'],
        publicationTypes: ['Review', '综述'],
        language: 'русский',
      },
      ['author', 'journal', 'meshTerms.0', 'meshTerms.1', 'publicationTypes.1', 'language'],
      '`王伟`, `李 J` in `author`, `柳叶刀` in `journal`, `肿瘤` in `meshTerms.0`, `心脏病` in `meshTerms.1`, `综述` in `publicationTypes.1`, `русский` in `language`',
    ],
  ])('rejects %j without calling NCBI, naming each value', async (filters, fields, named) => {
    const { result, structured, text } = await run({ query: 'cancer', ...filters });

    expect(result.isError).toBe(true);
    expect(structured).toMatchObject({
      error: {
        code: JsonRpcErrorCode.ValidationError,
        data: { reason: 'non_latin_filter', retryable: false, fields },
      },
    });
    expect(text).toContain(
      `PubMed cannot search for ${named}. It reads these filters in Latin letters only`,
    );
    expect(text).toContain('Recovery: Write each named value in Latin letters');
    expect(mockESearch).not.toHaveBeenCalled();
  });

  it.each([
    ['blank_filter', { author: '王伟', journal: '   ' }],
    ['negated_filter', { author: 'NOT 王伟', journal: '柳叶刀' }],
  ])('reports %s first', async (reason, filters) => {
    const { structured } = await run({ query: 'cancer', ...filters });
    expect(structured).toMatchObject({ error: { data: { reason } } });
    expect(mockESearch).not.toHaveBeenCalled();
  });

  it('promises no match for the Latin spelling', () => {
    const entry = searchArticlesTool.errors?.find(({ reason }) => reason === 'non_latin_filter');
    expect(entry?.retryable).toBe(false);
    expect(`${entry?.when} ${entry?.recovery}`).not.toMatch(/\bfinds?\b|\bmatch(?:es)?\b/);
  });

  // ESearch's own counts and translations, 2026-12-28.
  it.each<[Record<string, unknown>, number, string, string, string]>([
    [{ author: 'Wang W 王伟' }, 112_069, 'wang w[Author]', 'Wang W 王伟[Author]', '王伟'],
    [
      { query: 'cancer', journal: 'Lancet 柳叶刀' },
      15_790,
      '"cancer"[All Fields] AND "Lancet"[Journal]',
      'cancer AND "Lancet 柳叶刀"[Journal]',
      '柳叶刀',
    ],
  ])('searches %j as before, naming what was dropped', async (args, count, ran, sent, word) => {
    mockESearch.mockResolvedValue(eSearchResultOf(eSearchXml(count, ran)));
    const { structured, text } = await run(args);

    expect(mockESearch).toHaveBeenCalledTimes(1);
    expect(mockESearch.mock.calls[0]?.[0]?.term).toBe(sent);
    expect(structured).toMatchObject({ totalCount: count, effectiveQuery: sent });
    expect(structured.notice).toMatch(
      new RegExp(
        `^PubMed drops letters that are neither Latin nor Greek, so it did not search for \`${word}\`\\. A filter value holding such a word was searched for the rest of it\\.`,
      ),
    );
    expect(text).toContain(`so it did not search for ⟨code_inline:${word}⟩.`);
  });

  it.each([
    ['cancer AND 癌症[tiab]', eSearchXml(301_094, '"cancer and"[Title/Abstract]'), '癌症'],
    [
      '王伟[au] AND cancer',
      eSearchXml(
        5_773_394,
        '"cancer"[All Fields]',
        '<ErrorList><FieldNotFound>au</FieldNotFound></ErrorList>',
      ),
      '王伟',
    ],
    [
      '癌症',
      eSearchXml(
        0,
        '      ',
        '<WarningList><OutputMessage>No items found.</OutputMessage></WarningList>',
      ),
      '癌症',
    ],
  ])('sends the query %j as written and says only what was dropped', async (query, xml, word) => {
    mockESearch.mockResolvedValue(eSearchResultOf(xml));
    const { structured, text } = await run({ query });

    expect(mockESearch.mock.calls[0]?.[0]?.term).toBe(query);
    expect(structured.notice).toContain(`it did not search for \`${word}\`.`);
    expect(structured.notice).toContain('write it in Latin letters.');
    expect(structured.notice).not.toMatch(/field tag\(s\)|matched nothing for|spell_check/);
    expect(text).toContain(`it did not search for ⟨code_inline:${word}⟩.`);
  });

  it('keeps the empty-result advice when only a filter lost a word', async () => {
    mockESearch.mockResolvedValue(eSearchResultOf(eSearchXml(0, 'x')));
    const { structured } = await run({ query: 'asthmma', author: 'Wang W 王伟' });
    expect(structured.notice).toMatch(/it did not search for `王伟`\..* pubmed_spell_check/);
  });

  it.each([
    'Müller J',
    'Mu\u0308ller J',
    'Øster K',
    'Łukasz M',
    'Şahin E',
    'Đorđević A',
    'Nguyễn VA',
    'Weiß A',
    'Işık M',
    'Ｓｍｉｔｈ Ｊ',
    'Oʼbrien C',
    'TNF-α Study Group',
  ])('searches the author %j with no notice', async (author) => {
    mockESearch.mockResolvedValue(eSearchResultOf(eSearchXml(1, 'x')));
    const { structured } = await run({ author, query: 'αβγ T cell' });
    expect(structured).toMatchObject({ totalCount: 1, appliedFilters: { author } });
    expect(structured).not.toHaveProperty('notice');
  });
});

describe('searchArticlesTool queryTranslation, the search PubMed ran (issue #383)', () => {
  beforeEach(() => {
    mockESearch.mockReset();
  });

  /** The field on each surface; `rendered` is what the trailer's code span reads back as. */
  const run = async (args: Record<string, unknown>) => {
    const result = await runToolContract(searchArticlesTool, { maxResults: 0, ...args } as never);
    const [, rendered] =
      /⟨strong⟩PubMed Searched:⟨\/strong⟩ ⟨code_inline:([^\n]*)⟩(?:\n|$)/.exec(
        readCommonMark(contractText(result)),
      ) ?? [];
    return {
      structured: result.structuredContent as Record<string, unknown>,
      raw: contractText(result),
      rendered,
    };
  };

  // ESearch's answers, 2026-12-28.
  it('returns how PubMed mapped untagged words, the same text on both surfaces', async () => {
    const translation =
      '("semaglutide"[Supplementary Concept] OR "semaglutide"[All Fields] OR "semaglutide"[MeSH Terms]) AND ("aged"[MeSH Terms] OR "aged"[All Fields] OR "elderly"[All Fields] OR "elderlies"[All Fields] OR "elderly s"[All Fields] OR "elderlys"[All Fields])';
    mockESearch.mockResolvedValue(eSearchResultOf(eSearchXml(1463, translation)));
    const { structured, raw, rendered } = await run({ query: 'semaglutide elderly' });

    expect(structured).toMatchObject({
      totalCount: 1463,
      effectiveQuery: 'semaglutide elderly',
      queryTranslation: translation,
    });
    expect(raw).toContain(
      `**Effective Query:** \`semaglutide elderly\`\n**PubMed Searched:** \`${translation}\`\n`,
    );
    expect(rendered).toBe(translation);
    expect(structured).not.toHaveProperty('notice');
  });

  it.each([
    ['wildcards and brackets', '"neoplas*"[All Fields] AND "metasta*"[Title/Abstract]'],
    ['a backtick', '"5` utr"[All Fields]'],
    ['backticks at each end', '``x`` OR y`'],
    ['underscores and an HTML tag', '_a_ "<i>x</i>"[All Fields] &amp;'],
    ['a field tag alone', '[au]'],
  ])('renders %s exactly as PubMed wrote it', async (_label, translation) => {
    mockESearch.mockResolvedValue({
      ...eSearchResultOf(eSearchXml(1, 'x')),
      queryTranslation: translation,
    });
    const { structured, rendered } = await run({ query: 'x' });
    expect(structured.queryTranslation).toBe(translation);
    expect(rendered).toBe(translation);
  });

  // 45 untagged words run to 11,274 characters; PubMed takes a query of up to 200,000.
  it.each([11_274, 200_000, 1_000_000])('returns %i characters whole', async (length) => {
    const clause = '"b`lymphocyte*"[MeSH Terms] OR ';
    const translation = clause.repeat(Math.ceil(length / clause.length)).slice(0, length);
    mockESearch.mockResolvedValue({
      ...eSearchResultOf(eSearchXml(1, 'x')),
      queryTranslation: translation,
    });
    const { structured, raw } = await run({ query: 'x' });
    expect(structured.queryTranslation).toBe(translation);
    expect(raw).toContain(`**PubMed Searched:** \`\`${translation}\`\`\n`);
  });

  it('has no key when PubMed reports a blank translation', async () => {
    // ESearch answers `癌症` with a translation of spaces alone.
    mockESearch.mockResolvedValue(eSearchResultOf(eSearchXml(0, '      ')));
    const { structured, raw } = await run({ query: '癌症' });
    expect(structured).not.toHaveProperty('queryTranslation');
    expect(structured.notice).not.toContain('queryTranslation');
    expect(raw).not.toContain('PubMed Searched');
  });

  it('is what the notice points at beside a word PubMed did not search', async () => {
    mockESearch.mockResolvedValue(
      eSearchResultOf(eSearchXml(301_094, '"cancer and"[Title/Abstract]')),
    );
    const { structured, rendered } = await run({ query: 'cancer AND 癌症[tiab]' });
    expect(structured.notice).toMatch(/`queryTranslation` shows what ran\.$/);
    expect(rendered).toBe('"cancer and"[Title/Abstract]');
  });

  describe('when a name is searched again under PubMed’s own', () => {
    const FIRST = 'cancer AND "NEJM"[Journal]';
    const LOOKUP = '(NEJM[Journal])';
    const RERUN = 'cancer AND "n engl j med"[Journal]';
    const down = () =>
      new McpError(JsonRpcErrorCode.ServiceUnavailable, 'down', { reason: 'ncbi_unreachable' });
    const answers = (byTerm: ReadonlyMap<string, object | Error>) =>
      mockESearch.mockImplementation(async ({ term }: { term: string }) => {
        const value = byTerm.get(term);
        if (value instanceof Error) throw value;
        return value;
      });
    const FIRST_ANSWER = [
      FIRST,
      eSearchResultOf(eSearchXml(0, FIRST, quotedMiss('"NEJM"[Journal]'))),
    ] as const;
    const LOOKUP_ANSWER = [
      LOOKUP,
      eSearchResultOf(eSearchXml(88_686, '"n engl j med"[Journal]')),
    ] as const;

    it('is the second search’s, never the first’s or the lookup’s', async () => {
      const ran = '("neoplasms"[MeSH Terms] OR "cancer"[All Fields]) AND "n engl j med"[Journal]';
      answers(
        new Map<string, object>([
          FIRST_ANSWER,
          LOOKUP_ANSWER,
          [RERUN, eSearchResultOf(eSearchXml(14_239, ran))],
        ]),
      );
      const { structured, rendered } = await run({ query: 'cancer', journal: 'NEJM' });
      expect(structured).toMatchObject({ effectiveQuery: RERUN, queryTranslation: ran });
      expect(rendered).toBe(ran);
    });

    it.each<[string, (readonly [string, object | Error])[]]>([
      ['lookup', [[LOOKUP, down()]]],
      ['second search', [LOOKUP_ANSWER, [RERUN, down()]]],
    ])('is the first search’s when the %s fails', async (_step, later) => {
      answers(new Map<string, object | Error>([FIRST_ANSWER, ...later]));
      const { structured, rendered } = await run({ query: 'cancer', journal: 'NEJM' });
      expect(structured).toMatchObject({ effectiveQuery: FIRST, queryTranslation: FIRST });
      expect(rendered).toBe(FIRST);
    });
  });
});

describe('searchArticlesTool digits-only and leading-zero ESearch XML (#349)', () => {
  beforeEach(() => {
    mockESearch.mockReset();
    mockESummary.mockReset();
    mockExtractBriefSummaries.mockReset();
    mockExtractBriefSummaries.mockResolvedValue([]);
  });

  it('returns a zero-result page with unmatched-phrase notice for unmatched digits-only query 9876543210', async () => {
    // Captured live ESearch XML for {"query": "9876543210", "maxResults": 3}.
    const xml =
      '<?xml version="1.0" encoding="UTF-8" ?>' +
      '<eSearchResult><Count>0</Count><RetMax>0</RetMax><RetStart>0</RetStart>' +
      '<IdList/><TranslationSet/><QueryTranslation>9876543210</QueryTranslation>' +
      '<WarningList><QuotedPhraseNotFound>"9876543210"</QuotedPhraseNotFound>' +
      '<OutputMessage>No items found.</OutputMessage></WarningList></eSearchResult>';
    mockESearch.mockResolvedValueOnce(eSearchResultOf(xml));

    const result = await runToolContract(searchArticlesTool, {
      query: '9876543210',
      maxResults: 3,
    });

    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toMatchObject({
      totalCount: 0,
      pmids: [],
      notice: expect.stringContaining('"9876543210"'),
    });
    expect(contractText(result)).toContain('"9876543210"');
    expect(mockESearch).toHaveBeenCalledTimes(1);
  });

  it('preserves leading zeros in ErrorList.PhraseNotFound for 009876543210[mh]', async () => {
    // Captured live ESearch XML for {"query": "009876543210[mh]", "maxResults": 3}.
    const xml =
      '<?xml version="1.0" encoding="UTF-8" ?>' +
      '<eSearchResult><Count>0</Count><RetMax>0</RetMax><RetStart>0</RetStart>' +
      '<IdList/><TranslationSet/><QueryTranslation>009876543210[mh]</QueryTranslation>' +
      '<ErrorList><PhraseNotFound>009876543210</PhraseNotFound></ErrorList>' +
      '<WarningList><OutputMessage>No items found.</OutputMessage></WarningList></eSearchResult>';
    mockESearch.mockResolvedValueOnce(eSearchResultOf(xml));

    const result = await runToolContract(searchArticlesTool, {
      query: '009876543210[mh]',
      maxResults: 3,
    });

    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toMatchObject({
      totalCount: 0,
      pmids: [],
      notice: expect.stringContaining('009876543210'),
    });
    expect(contractText(result)).toContain('009876543210');
  });
});
