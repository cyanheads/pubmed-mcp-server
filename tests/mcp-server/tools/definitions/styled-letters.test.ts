/**
 * @fileoverview Letters in another style (`𝐒𝐦𝐢𝐭𝐡`, `Ⅱ`, `㎎`), which PubMed drops, reach
 * it as the ordinary letters from every tool that sends a caller's query or filter
 * (#393). Which characters count is tabled at `_letters.test.ts`; these prove each tool
 * and each named filter uses it, on both surfaces, and that a word in letters PubMed
 * cannot read is still refused or named beside them.
 * @module tests/mcp-server/tools/definitions/styled-letters.test
 */

import type { ContentBlock } from '@cyanheads/mcp-ts-core';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { ESearchResult } from '@/services/ncbi/types.js';

import { textBlocks } from '../../../_helpers.js';

const eSearch = vi.fn<(params: { term: string }) => Promise<ESearchResult>>();
const eSpell = vi.fn();
const eLink = vi.fn();
const eCitMatch = vi.fn();
const eSummary = vi.fn();
vi.mock('@/services/ncbi/ncbi-service.js', () => ({
  getNcbiService: () => ({ eSearch, eSpell, eLink, eCitMatch, eSummary }),
}));

const { searchArticlesTool } = await import(
  '@/mcp-server/tools/definitions/search-articles.tool.js'
);
const { findRelatedTool } = await import('@/mcp-server/tools/definitions/find-related.tool.js');
const { lookupMeshTool } = await import('@/mcp-server/tools/definitions/lookup-mesh.tool.js');
const { spellCheckTool } = await import('@/mcp-server/tools/definitions/spell-check.tool.js');
const { lookupCitationTool } = await import(
  '@/mcp-server/tools/definitions/lookup-citation.tool.js'
);

interface Structured {
  appliedFilters?: Record<string, unknown>;
  effectiveQuery?: string;
  error?: { data: { fields?: string[]; reason: string }; message: string };
  notice?: string;
  query?: string;
  results?: unknown[];
}

/** What a run returned: its `structuredContent`, and its `content[]` as one text. */
const surfaces = (result: Awaited<ReturnType<typeof runToolContract>>) => ({
  structured: result.structuredContent as unknown as Structured,
  text: textBlocks(result.content as ContentBlock[])
    .map((block) => block.text)
    .join('\n'),
});
const search = async (args: Record<string, unknown>) =>
  surfaces(await runToolContract(searchArticlesTool, { maxResults: 0, ...args } as never));
const terms = () => eSearch.mock.calls.map(([params]) => params.term);

beforeEach(() => {
  vi.clearAllMocks();
  eSummary.mockResolvedValue({ eSummaryResult: {} });
  eSearch.mockResolvedValue({
    count: 3,
    idList: ['1', '2', '3'],
    queryTranslation: '',
    retmax: 3,
    retstart: 0,
  });
});

describe('pubmed_search_articles reads letters in another style as the ordinary letters (#393)', () => {
  it('in every named filter, shown as sent on both surfaces', async () => {
    const { structured, text } = await search({
      author: '𝐒𝐦𝐢𝐭𝐡 𝐉',
      journal: '𝑁 𝐸𝑛𝑔𝑙 𝐽 𝑀𝑒𝑑',
      meshTerms: ['Collagen Type Ⅱ', '𝛽 𝐶𝑎𝑡𝑒𝑛𝑖𝑛'],
      publicationTypes: ['𝓡𝓮𝓿𝓲𝓮𝔀'],
      language: '🄴🄽🄶🄻🄸🅂🄷',
    });

    const term =
      '("Review"[Publication Type]) AND Smith J[Author] AND "N Engl J Med"[Journal] AND ("Collagen Type II"[MeSH Terms] AND "β Catenin"[MeSH Terms]) AND ENGLISH[Language]';
    expect(terms()).toEqual([term]);
    expect(structured.effectiveQuery).toBe(term);
    expect(structured.appliedFilters).toEqual({
      author: 'Smith J',
      journal: 'N Engl J Med',
      meshTerms: ['Collagen Type II', 'β Catenin'],
      publicationTypes: ['Review'],
      language: 'ENGLISH',
    });
    expect(text).toContain(`**Effective Query:** \`${term}\``);
    expect(text).toContain('- **Author:** `Smith J`');
    expect(structured.notice).toBeUndefined();
  });

  it.each([
    ['a word', '𝐡𝐞𝐚𝐫𝐭 failure', 'heart failure'],
    ['a quoted phrase', '"𝐡𝐞𝐚𝐫𝐭 failure"[tiab]', '"heart failure"[tiab]'],
    ['a field tag', 'heart[𝐭𝐢𝐚𝐛]', 'heart[tiab]'],
    ['an operator', '𝐜𝐚𝐧𝐜𝐞𝐫 𝐍𝐎𝐓 𝐡𝐞𝐚𝐫𝐭', 'cancer NOT heart'],
    ['a formatted title', '<i>𝑆. 𝑎𝑢𝑟𝑒𝑢𝑠</i>[ti]', 'S. aureus[ti]'],
  ])('in %s of `query`', async (_label, query, sent) => {
    const { structured } = await search({ query });

    expect(terms()).toEqual([sent]);
    expect(structured.effectiveQuery).toBe(sent);
    // The caller's own text is echoed as written.
    expect(structured.query).toBe(query);
  });

  it('combines the names of an author filter whose operator is styled too', async () => {
    await search({ author: '𝐒𝐦𝐢𝐭𝐡 𝐉 𝐎𝐑 𝐉𝐨𝐧𝐞𝐬 𝐊' });
    expect(terms()).toEqual(['(Smith J[Author] OR Jones K[Author])']);
  });

  it('refuses a filter left with initials once the letters PubMed drops are out', async () => {
    const { structured } = await search({ author: '李 𝐉' });

    expect(structured.error?.data).toMatchObject({
      reason: 'non_latin_filter',
      fields: ['author'],
    });
    expect(structured.error?.message).toContain('`李 J` in `author`');
    expect(eSearch).not.toHaveBeenCalled();
  });

  it('names a word PubMed cannot read beside styled ones', async () => {
    const { structured, text } = await search({ query: '𝐜𝐚𝐧𝐜𝐞𝐫 癌症' });

    expect(terms()).toEqual(['cancer 癌症']);
    expect(structured.notice).toContain('it did not search for `癌症`.');
    expect(text).toContain('it did not search for `癌症`.');
  });

  it('refuses a query that is a styled field tag and nothing else', async () => {
    const { structured } = await search({ query: '[𝐭𝐢𝐚𝐛]' });

    expect(structured.error?.data.reason).toBe('blank_query');
    expect(eSearch).not.toHaveBeenCalled();
  });
});

describe('the other query tools read letters in another style (#393)', () => {
  it('pubmed_find_related, in `query`', async () => {
    eLink.mockResolvedValue({
      eLinkResult: [
        {
          LinkSet: {
            LinkSetDb: [{ LinkName: 'pubmed_pubmed', Link: [{ Id: '2' }, { Id: '9' }] }],
          },
        },
      ],
    });
    const { structured } = surfaces(
      await runToolContract(findRelatedTool, { pmid: '32450107', query: 'Type Ⅱ[𝐭𝐢]' }),
    );

    expect(terms()).toEqual(['Type II[ti]']);
    expect(structured).toMatchObject({ totalCount: 1, unfilteredCount: 2 });
  });

  it('pubmed_lookup_mesh', async () => {
    eSearch.mockResolvedValue({
      count: 0,
      idList: [],
      queryTranslation: '',
      retmax: 0,
      retstart: 0,
    });
    const { structured, text } = surfaces(
      await runToolContract(lookupMeshTool, { query: '𝐃𝐢𝐚𝐛𝐞𝐭𝐞𝐬 Type Ⅱ' }),
    );

    expect(terms()[0]).toBe('Diabetes Type II');
    expect(terms()[1]).toContain('Diabetes Type II');
    expect(structured.query).toBe('Diabetes Type II');
    expect(text).toContain('# MeSH Lookup: `Diabetes Type II`');
  });

  it('pubmed_spell_check', async () => {
    eSpell.mockImplementation(async ({ term }: { term: string }) => ({
      original: term,
      corrected: 'diabetes type II',
      hasSuggestion: true,
    }));
    const { structured, text } = surfaces(
      await runToolContract(spellCheckTool, { query: '𝐝𝐢𝐚𝐛𝐞𝐭𝐬 type Ⅱ' }),
    );

    expect(eSpell.mock.calls[0]?.[0]).toMatchObject({ term: 'diabets type II' });
    expect(structured).toMatchObject({
      original: 'diabets type II',
      corrected: 'diabetes type II',
    });
    expect(text).toContain('`diabetes type II` (original: `diabets type II`)');
  });

  // ECitMatch leaves such an author out of the match, so the check against the article's
  // own authors is what reads it.
  it('pubmed_lookup_citation, in the author it checks', async () => {
    eCitMatch.mockResolvedValue([{ key: '1', matched: true, pmid: '31978945', status: 'matched' }]);
    eSummary.mockResolvedValue({
      DocumentSummarySet: {
        DocumentSummary: [
          { '@_uid': '31978945', Authors: { Author: [{ Name: 'Zhu N' }, { Name: 'Zhang D' }] } },
        ],
      },
    });
    const { structured, text } = surfaces(
      await runToolContract(lookupCitationTool, {
        citations: [{ journal: 'N Engl J Med', volume: '382', authorName: '𝐙𝐡𝐮 𝐍' }],
      }),
    );

    expect(structured).toMatchObject({ results: [{ matchedFirstAuthor: 'Zhu N' }] });
    expect(text).not.toContain('author_mismatch');
  });
});
