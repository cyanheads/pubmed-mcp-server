/**
 * @fileoverview Declared `inputAliases` (issues #156, #190, #254, #258, #290), driven through the framework's
 * real argument path. `runToolContract` calls `parseToolArguments` — the alias
 * rewrite and the strict Zod parse a `tools/call` goes through — so each case
 * exercises the declaration itself rather than a hand-built input. Upstream
 * services are stubbed; every case asserts the aliased value reached the service
 * call and both response surfaces carry the result.
 *
 * `pubmed_lookup_citation`'s `citation` alias is covered with its single-object
 * handling in `lookup-citation.tool.test.ts`. `pubmed_fetch_fulltext`'s singular
 * id keys (#221) and `maxCharsPerArticle` (#258) run its PMC tier through the
 * real JATS parser.
 *
 * A form client's `""` for a choice it left alone (#358) is repaired on the same path.
 * @module tests/mcp-server/tools/definitions/input-aliases.test
 */

import type { ContentBlock } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { XMLParser } from 'fast-xml-parser';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ORDERED_XML_PARSER_OPTIONS } from '@/services/ncbi/parsing/ordered-xml-parser-options.js';

import { readCommonMark, textBlocks } from '../../../_helpers.js';
import {
  articleSetXml,
  JOURNAL_ARTICLE_XML,
  parseArticleSetXml,
} from '../../../services/ncbi/parsing/_book-fixtures.js';
import { refuseNetwork, stubPmcFileLookup } from '../../../services/pmc-files/_lookup-stub.js';

const mockEFetch = vi.fn();
const mockESearch = vi.fn();
const mockESummary = vi.fn();
const mockELink = vi.fn();
const mockESpell = vi.fn();
const mockIdConvert = vi.fn();
const mockEpmcSearch = vi.fn();

vi.mock('@/services/ncbi/ncbi-service.js', () => ({
  getNcbiService: () => ({
    eFetch: mockEFetch,
    eSearch: mockESearch,
    eSummary: mockESummary,
    eLink: mockELink,
    eSpell: mockESpell,
    idConvert: mockIdConvert,
  }),
}));
vi.mock('@/services/europe-pmc/europe-pmc-service.js', () => ({
  getEuropePmcService: () => ({ search: mockEpmcSearch }),
}));
vi.mock('@/services/openalex/openalex-service.js', () => ({
  getOpenAlexServiceOptional: () => undefined,
}));
const mockIciteFetchRecords = vi.fn();
vi.mock('@/services/icite/icite-service.js', () => ({
  getIciteService: () => ({ fetchRecords: mockIciteFetchRecords }),
}));

const { fetchArticlesTool } = await import('@/mcp-server/tools/definitions/fetch-articles.tool.js');
const { fetchCitationMetricsTool } = await import(
  '@/mcp-server/tools/definitions/fetch-citation-metrics.tool.js'
);
const { formatCitationsTool } = await import(
  '@/mcp-server/tools/definitions/format-citations.tool.js'
);
const { searchArticlesTool } = await import(
  '@/mcp-server/tools/definitions/search-articles.tool.js'
);
const { findRelatedTool } = await import('@/mcp-server/tools/definitions/find-related.tool.js');
const { lookupMeshTool } = await import('@/mcp-server/tools/definitions/lookup-mesh.tool.js');
const { pubmedEuropepmcSearchTool } = await import(
  '@/mcp-server/tools/definitions/pubmed-europepmc-search.tool.js'
);
const { convertIdsTool } = await import('@/mcp-server/tools/definitions/convert-ids.tool.js');
const { spellCheckTool } = await import('@/mcp-server/tools/definitions/spell-check.tool.js');
const { fetchFulltextTool } = await import('@/mcp-server/tools/definitions/fetch-fulltext.tool.js');

refuseNetwork();
stubPmcFileLookup();

/** PMID of {@link JOURNAL_ARTICLE_XML}. */
const PMID = '42474064';

/**
 * Call a tool with raw client arguments. An alias is not part of the input type
 * by design — it never appears in the advertised schema — so the arguments are
 * passed untyped, exactly as they arrive over the wire.
 */
function callRaw(
  tool: Parameters<typeof runToolContract>[0],
  args: Record<string, unknown>,
): ReturnType<typeof runToolContract> {
  return runToolContract(tool, args as never);
}

function textOf(result: Awaited<ReturnType<typeof runToolContract>>): string {
  return textBlocks(result.content as ContentBlock[])
    .map((b) => b.text)
    .join('\n');
}

/**
 * A MeSH ESearch with 30 ranked records and no exact match, and an
 * ESummary that names each requested UID.
 */
function stubMesh(): void {
  mockESearch.mockImplementation(async (params: { term: string }) =>
    params.term.endsWith('[MH]')
      ? { count: 0, idList: [] }
      : { count: 30, idList: ['68001', '68002', '68003'] },
  );
  // The parsed `version=2.0` eSummaryResult `NcbiService.eSummary` resolves with.
  mockESummary.mockImplementation(async (params: { id: string }) => ({
    DocumentSummarySet: {
      DocumentSummary: params.id.split(',').map((id) => ({
        '@_uid': id,
        DS_MeshTerms: { string: `Descriptor ${id}` },
        DS_RecordType: 'descriptor',
        DS_MeSHUI: `D${id.padStart(6, '0')}`,
      })),
    },
  }));
}

/** The ranked (non-`[MH]`) MeSH ESearch call. */
function meshRankedCall(): Record<string, unknown> | undefined {
  return mockESearch.mock.calls.find((c) => !String(c[0].term).endsWith('[MH]'))?.[0];
}

beforeEach(() => {
  mockEFetch.mockReset();
  mockESearch.mockReset();
  mockESummary.mockReset();
  mockELink.mockReset();
  mockESpell.mockReset();
  mockIdConvert.mockReset();
  mockEpmcSearch.mockReset();
  mockIciteFetchRecords.mockReset();
  mockEFetch.mockResolvedValue({
    PubmedArticleSet: parseArticleSetXml(articleSetXml(JOURNAL_ARTICLE_XML)),
  });
});

describe('ids → pmids', () => {
  it('pubmed_fetch_articles resolves `ids` as `pmids`', async () => {
    const result = await callRaw(fetchArticlesTool, { ids: [PMID], includeMesh: false });

    expect(result.isError).toBeFalsy();
    expect(mockEFetch.mock.calls[0]?.[0]).toMatchObject({ db: 'pubmed', id: PMID });
    const structured = result.structuredContent as { articles: { pmid?: string }[] };
    expect(structured.articles.map((a) => a.pmid)).toEqual([PMID]);
    expect(textOf(result)).toContain(`**PMID:** ${PMID}`);
  });

  it('pubmed_format_citations resolves `ids` as `pmids`', async () => {
    const result = await callRaw(formatCitationsTool, { ids: [PMID], format: 'vancouver' });

    expect(result.isError).toBeFalsy();
    expect(mockEFetch.mock.calls[0]?.[0]).toMatchObject({ db: 'pubmed', id: PMID });
    expect(result.structuredContent).toMatchObject({ totalSubmitted: 1, totalFormatted: 1 });
    expect(textOf(result)).toContain(`## PMID ${PMID}`);
  });

  it('pubmed_fetch_citation_metrics resolves `ids` as `pmids`', async () => {
    mockIciteFetchRecords.mockResolvedValue([{ pmid: PMID, citationCount: 7 }]);
    const result = await callRaw(fetchCitationMetricsTool, { ids: [PMID] });

    expect(result.isError).toBeFalsy();
    expect(mockIciteFetchRecords.mock.calls[0]?.[0]).toEqual([PMID]);
    expect(result.structuredContent).toMatchObject({
      records: [{ pmid: PMID, citationCount: 7 }],
    });
    expect(textOf(result)).toContain(`### PMID ${PMID}`);
  });

  it('rejects a call carrying both the alias and the canonical key, naming the alias', async () => {
    const result = await callRaw(fetchArticlesTool, { ids: [PMID], pmids: [PMID] });

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.InvalidParams, data: { reason: 'invalid_arguments' } },
    });
    expect(textOf(result)).toContain('"ids"');
    expect(textOf(result)).toContain(
      'Recovery: ids is an alias of pmids; send one of them, not both.',
    );
    expect(mockEFetch).not.toHaveBeenCalled();
  });
});

describe('styles → format (#254)', () => {
  it.each([
    [
      ['apa', 'bibtex'],
      ['apa', 'bibtex'],
    ],
    ['vancouver', ['vancouver']],
  ] as const)('pubmed_format_citations resolves `styles`: %j as `format`', async (styles, keys) => {
    const aliased = await callRaw(formatCitationsTool, { pmids: [PMID], styles });
    const canonical = await callRaw(formatCitationsTool, { pmids: [PMID], format: styles });

    expect(aliased.isError).toBeFalsy();
    expect(mockEFetch).toHaveBeenCalledTimes(2);
    const structured = aliased.structuredContent as {
      citations: { citations: Record<string, string> }[];
    };
    expect(Object.keys(structured.citations[0]?.citations ?? {})).toEqual(keys);
    for (const key of keys) expect(textOf(aliased)).toContain(`### ${key.toUpperCase()}`);
    expect(aliased.structuredContent).toEqual(canonical.structuredContent);
    expect(aliased.content).toEqual(canonical.content);
  });

  it('gives an invalid value under `styles` the accepted-values message `format` gives it', async () => {
    const aliased = await callRaw(formatCitationsTool, { pmids: [PMID], styles: ['harvard'] });
    const canonical = await callRaw(formatCitationsTool, { pmids: [PMID], format: ['harvard'] });
    const firstLine = (result: typeof aliased) => textOf(result).split('\n')[0];

    expect(aliased.isError).toBe(true);
    expect(canonical.isError).toBe(true);
    expect(firstLine(aliased)).toBe(firstLine(canonical));
    expect(readCommonMark(firstLine(aliased) ?? '')).toContain(
      'format: Invalid option: expected one of "apa"|"mla"|"bibtex"|"ris"|"vancouver"',
    );
    expect(textOf(aliased)).toContain('Validated styles as format.');
    expect(textOf(aliased)).not.toContain('Unrecognized key: "styles"');
    expect(mockEFetch).not.toHaveBeenCalled();
  });
});

describe('style and formats → format (#324)', () => {
  it.each([
    ['style', 'vancouver', ['vancouver']],
    ['style', ['apa', 'ris'], ['apa', 'ris']],
    ['formats', ['vancouver', 'apa'], ['vancouver', 'apa']],
    ['formats', 'mla', ['mla']],
  ] as const)(
    'pubmed_format_citations resolves `%s`: %j as `format`',
    async (alias, value, keys) => {
      const aliased = await callRaw(formatCitationsTool, { pmids: [PMID], [alias]: value });
      const canonical = await callRaw(formatCitationsTool, { pmids: [PMID], format: value });

      expect(aliased.isError).toBeFalsy();
      expect(mockEFetch).toHaveBeenCalledTimes(2);
      const structured = aliased.structuredContent as {
        citations: { citations: Record<string, string> }[];
      };
      expect(Object.keys(structured.citations[0]?.citations ?? {})).toEqual(keys);
      for (const key of keys) expect(textOf(aliased)).toContain(`### ${key.toUpperCase()}`);
      expect(aliased.structuredContent).toEqual(canonical.structuredContent);
      expect(aliased.content).toEqual(canonical.content);
    },
  );

  it.each([
    ['style', 'harvard'],
    ['formats', ['harvard']],
  ] as const)(
    'gives an invalid value under `%s` the accepted-values message `format` gives it',
    async (alias, value) => {
      const aliased = await callRaw(formatCitationsTool, { pmids: [PMID], [alias]: value });
      const canonical = await callRaw(formatCitationsTool, { pmids: [PMID], format: value });
      const firstLine = (result: typeof aliased) => textOf(result).split('\n')[0];

      expect(aliased.isError).toBe(true);
      expect(canonical.isError).toBe(true);
      expect(firstLine(aliased)).toBe(firstLine(canonical));
      expect(readCommonMark(firstLine(aliased) ?? '')).toContain(
        'format: Invalid option: expected one of "apa"|"mla"|"bibtex"|"ris"|"vancouver"',
      );
      expect(textOf(aliased)).toContain(`Validated ${alias} as format.`);
      expect(textOf(aliased)).not.toContain(`Unrecognized key: "${alias}"`);
      expect(mockEFetch).not.toHaveBeenCalled();
    },
  );
});

describe('limit → maxResults', () => {
  it('pubmed_search_articles resolves `limit` as `maxResults`', async () => {
    mockESearch.mockResolvedValue({ count: 40, idList: ['1', '2', '3'], retmax: 3, retstart: 0 });
    const result = await callRaw(searchArticlesTool, { query: 'asthma', limit: 3 });

    expect(result.isError).toBeFalsy();
    expect(mockESearch.mock.calls[0]?.[0]).toMatchObject({ term: 'asthma', retmax: 3 });
    expect(result.structuredContent).toMatchObject({ pmids: ['1', '2', '3'] });
    expect(textOf(result)).toContain('**Returned:** 3');
  });

  it('pubmed_search_articles already resolves the case-style `max_results` with no declaration', async () => {
    mockESearch.mockResolvedValue({ count: 40, idList: ['1', '2'], retmax: 2, retstart: 0 });
    const result = await callRaw(searchArticlesTool, { query: 'asthma', max_results: 2 });

    expect(result.isError).toBeFalsy();
    expect(mockESearch.mock.calls[0]?.[0]).toMatchObject({ retmax: 2 });
  });

  it('pubmed_find_related resolves `limit` as `maxResults`', async () => {
    mockELink.mockResolvedValue({
      eLinkResult: [
        {
          LinkSet: {
            LinkSetDb: {
              LinkName: 'pubmed_pubmed',
              Link: ['11', '12', '13', '14', '15'].map((id) => ({ Id: id })),
            },
          },
        },
      ],
    });
    // Enrichment failing degrades to bare PMIDs — the window is still the observable.
    mockESummary.mockRejectedValue(new Error('eSummary down'));
    const result = await callRaw(findRelatedTool, { pmid: '10', limit: 2 });

    expect(result.isError).toBeFalsy();
    expect(mockESummary.mock.calls[0]?.[0]).toMatchObject({ id: '11,12' });
    const structured = result.structuredContent as { articles: { pmid: string }[] };
    expect(structured.articles.map((a) => a.pmid)).toEqual(['11', '12']);
    expect(textOf(result)).toContain('**Returned:** 2');
  });

  it('pubmed_lookup_mesh resolves `limit` as `maxResults`', async () => {
    stubMesh();
    const result = await callRaw(lookupMeshTool, {
      query: 'asthma',
      limit: 2,
      includeDetails: false,
    });

    expect(result.isError).toBeFalsy();
    expect(mockESearch.mock.calls.find((c) => c[0].term === 'asthma')?.[0]).toMatchObject({
      retmax: 2,
    });
    const structured = result.structuredContent as { results: { name: string }[] };
    expect(structured.results).toHaveLength(2);
    expect(textOf(result)).toContain('Found **2** result(s)');
  });
});

describe('each alias is load-bearing', () => {
  // Control: the same raw call against the definition with its declaration
  // removed is rejected by name, so every success above is the declaration at
  // work and not a looser schema.
  it.each([
    ['pubmed_fetch_articles', fetchArticlesTool, { ids: [PMID] }, 'ids'],
    ['pubmed_format_citations', formatCitationsTool, { ids: [PMID] }, 'ids'],
    ['pubmed_fetch_citation_metrics', fetchCitationMetricsTool, { ids: [PMID] }, 'ids'],
    ['pubmed_search_articles', searchArticlesTool, { query: 'asthma', limit: 3 }, 'limit'],
    ['pubmed_find_related', findRelatedTool, { pmid: '10', limit: 2 }, 'limit'],
    ['pubmed_lookup_mesh', lookupMeshTool, { query: 'asthma', limit: 2 }, 'limit'],
    [
      'pubmed_europepmc_search',
      pubmedEuropepmcSearchTool,
      { query: 'crispr', max_results: 7 },
      'max_results',
    ],
    ['pubmed_europepmc_search', pubmedEuropepmcSearchTool, { query: 'crispr', limit: 7 }, 'limit'],
    // #190
    ['pubmed_search_articles', searchArticlesTool, { query: 'asthma', retmax: 3 }, 'retmax'],
    [
      'pubmed_search_articles',
      searchArticlesTool,
      { query: 'asthma', num_results: 3 },
      'num_results',
    ],
    ['pubmed_search_articles', searchArticlesTool, { query: 'asthma', pageSize: 3 }, 'pageSize'],
    ['pubmed_search_articles', searchArticlesTool, { term: 'asthma' }, 'term'],
    ['pubmed_search_articles', searchArticlesTool, { queryTerm: 'asthma' }, 'queryTerm'],
    ['pubmed_search_articles', searchArticlesTool, { query: 'asthma', retstart: 5 }, 'retstart'],
    [
      'pubmed_search_articles',
      searchArticlesTool,
      { query: 'asthma', sortBy: 'pub_date' },
      'sortBy',
    ],
    [
      'pubmed_europepmc_search',
      pubmedEuropepmcSearchTool,
      { query: 'crispr', maxResults: 7 },
      'maxResults',
    ],
    ['pubmed_lookup_mesh', lookupMeshTool, { query: 'asthma', retmax: 2 }, 'retmax'],
    ['pubmed_lookup_mesh', lookupMeshTool, { query: 'asthma', pageSize: 2 }, 'pageSize'],
    ['pubmed_lookup_mesh', lookupMeshTool, { query: 'asthma', retstart: 1 }, 'retstart'],
    ['pubmed_lookup_mesh', lookupMeshTool, { term: 'asthma' }, 'term'],
    ['pubmed_find_related', findRelatedTool, { pmid: '10', pageSize: 2 }, 'pageSize'],
    ['pubmed_spell_check', spellCheckTool, { term: 'asthmaa' }, 'term'],
    // #290
    ['pubmed_find_related', findRelatedTool, { pmid: '10', relation: 'references' }, 'relation'],
    // #221
    ['pubmed_fetch_fulltext', fetchFulltextTool, { pmcid: 'PMC8875423' }, 'pmcid'],
    ['pubmed_fetch_fulltext', fetchFulltextTool, { pmcId: 'PMC12924062' }, 'pmcId'],
    ['pubmed_fetch_fulltext', fetchFulltextTool, { pmid: '38395217' }, 'pmid'],
    ['pubmed_fetch_fulltext', fetchFulltextTool, { doi: '10.1093/nar/gks1195' }, 'doi'],
    // #254
    ['pubmed_format_citations', formatCitationsTool, { pmids: [PMID], styles: ['apa'] }, 'styles'],
    // #324
    ['pubmed_format_citations', formatCitationsTool, { pmids: [PMID], style: 'apa' }, 'style'],
    [
      'pubmed_format_citations',
      formatCitationsTool,
      { pmids: [PMID], formats: ['apa'] },
      'formats',
    ],
    // #258
    [
      'pubmed_fetch_fulltext',
      fetchFulltextTool,
      { pmcids: ['PMC8875423'], maxCharsPerArticle: 40000 },
      'maxCharsPerArticle',
    ],
  ] as const)(
    '%s rejects `%s` once its inputAliases entry is removed',
    async (_name, tool, args, key) => {
      expect(tool.inputAliases).toHaveProperty(key);
      const { inputAliases: _declared, ...undeclared } = tool;
      const result = await callRaw(undeclared, { ...args });

      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain(`Unrecognized key: "${key}"`);
    },
  );
});

describe('max_results / limit / maxResults → pageSize', () => {
  it.each([['max_results'], ['limit'], ['maxResults']])(
    'pubmed_europepmc_search resolves `%s` as `pageSize`',
    async (alias) => {
      mockEpmcSearch.mockResolvedValue({ hits: [], hitCount: 0, query: 'crispr' });
      const result = await callRaw(pubmedEuropepmcSearchTool, { query: 'crispr', [alias]: 7 });

      expect(result.isError).toBeFalsy();
      expect(mockEpmcSearch.mock.calls[0]?.[0]).toMatchObject({ query: 'crispr', pageSize: 7 });
      expect(result.structuredContent).toMatchObject({ hits: [], totalCount: 0 });
      expect(textOf(result)).toContain('crispr');
    },
  );
});

describe('page-size aliases size the page like their target on find_related, lookup_mesh, and europepmc_search (#232, #369)', () => {
  /** The clamp notice off structuredContent, after asserting content[] carries it too. */
  function clampNotice(result: Awaited<ReturnType<typeof runToolContract>>): string {
    expect(result.isError).toBeFalsy();
    const notice = (result.structuredContent as { notice?: string }).notice ?? '';
    expect(textOf(result)).toContain(notice);
    return notice;
  }

  it.each([['limit'], ['pageSize']])(
    'pubmed_find_related `%s: 60` windows 60 PMIDs',
    async (key) => {
      mockELink.mockResolvedValue({
        eLinkResult: [
          {
            LinkSet: {
              LinkSetDb: {
                LinkName: 'pubmed_pubmed',
                Link: Array.from({ length: 120 }, (_, i) => ({ Id: String(1001 + i) })),
              },
            },
          },
        ],
      });
      // Enrichment failing degrades to bare PMIDs — the window is still the observable.
      mockESummary.mockRejectedValue(new Error('eSummary down'));
      const result = await callRaw(findRelatedTool, { pmid: '10', [key]: 60 });

      expect(result.isError).toBeFalsy();
      expect(String(mockESummary.mock.calls[0]?.[0].id).split(',')).toHaveLength(60);
    },
  );

  it.each([['limit'], ['retmax'], ['pageSize']])(
    'pubmed_lookup_mesh `%s: 60` asks ESearch for 50 and adds the clamp notice',
    async (key) => {
      stubMesh();
      const result = await callRaw(lookupMeshTool, {
        query: 'asthma',
        [key]: 60,
        includeDetails: false,
      });

      expect(meshRankedCall()).toMatchObject({ term: 'asthma', retmax: 50 });
      expect(clampNotice(result)).toContain('`maxResults` 60 is past the per-call cap of 50');
    },
  );

  it.each([['max_results'], ['limit'], ['maxResults']])(
    'pubmed_europepmc_search `%s: 101` asks Europe PMC for 100 and adds the clamp notice',
    async (key) => {
      mockEpmcSearch.mockResolvedValue({ hits: [], hitCount: 0, query: 'crispr' });
      const result = await callRaw(pubmedEuropepmcSearchTool, { query: 'crispr', [key]: 101 });

      expect(mockEpmcSearch.mock.calls[0]?.[0]).toMatchObject({ query: 'crispr', pageSize: 100 });
      expect(clampNotice(result)).toContain('`pageSize` 101 is past the per-call cap of 100');
    },
  );
});

describe('E-utility and sibling names on pubmed_search_articles (#190)', () => {
  beforeEach(() => {
    mockESearch.mockResolvedValue({ count: 40, idList: ['1', '2', '3'], retmax: 3, retstart: 0 });
  });

  it.each([['retmax'], ['num_results'], ['pageSize']])(
    'resolves `%s` as `maxResults`',
    async (alias) => {
      const result = await callRaw(searchArticlesTool, { query: 'asthma', [alias]: 3 });

      expect(result.isError).toBeFalsy();
      expect(mockESearch.mock.calls[0]?.[0]).toMatchObject({ term: 'asthma', retmax: 3 });
      expect(result.structuredContent).toMatchObject({ pmids: ['1', '2', '3'] });
      expect(textOf(result)).toContain('**Returned:** 3 of 40');
    },
  );

  it.each([['term'], ['queryTerm']])('resolves `%s` as `query`', async (alias) => {
    const result = await callRaw(searchArticlesTool, { [alias]: 'ferroptosis' });

    expect(result.isError).toBeFalsy();
    expect(mockESearch.mock.calls[0]?.[0]).toMatchObject({ term: 'ferroptosis' });
    expect(result.structuredContent).toMatchObject({ query: 'ferroptosis' });
    expect(textOf(result)).toContain('**Query:** `ferroptosis`');
  });

  it('resolves `retstart` as `offset`', async () => {
    const result = await callRaw(searchArticlesTool, { query: 'asthma', retstart: 5 });

    expect(result.isError).toBeFalsy();
    expect(mockESearch.mock.calls[0]?.[0]).toMatchObject({ retstart: 5 });
    expect(result.structuredContent).toMatchObject({ offset: 5 });
    expect(textOf(result)).toContain('**Offset:** 5');
  });

  it('resolves `sortBy` as `sort`', async () => {
    const result = await callRaw(searchArticlesTool, { query: 'asthma', sortBy: 'pub_date' });

    expect(result.isError).toBeFalsy();
    expect(mockESearch.mock.calls[0]?.[0]).toMatchObject({ sort: 'pub_date' });
    expect(result.structuredContent).toMatchObject({ pmids: ['1', '2', '3'] });
    expect(textOf(result)).toContain('**PMIDs:** 1, 2, 3');
  });

  it('resolves every alias of one call together', async () => {
    mockESearch.mockResolvedValue({
      count: 31104,
      idList: ['6', '7', '8'],
      retmax: 3,
      retstart: 5,
    });
    const result = await callRaw(searchArticlesTool, {
      term: 'ferroptosis',
      retstart: 5,
      sortBy: 'pub_date',
      num_results: 3,
    });

    expect(result.isError).toBeFalsy();
    expect(mockESearch).toHaveBeenCalledTimes(1);
    expect(mockESearch.mock.calls[0]?.[0]).toMatchObject({
      term: 'ferroptosis',
      retmax: 3,
      retstart: 5,
      sort: 'pub_date',
    });
    expect(result.structuredContent).toMatchObject({
      query: 'ferroptosis',
      offset: 5,
      pmids: ['6', '7', '8'],
      totalCount: 31104,
    });
    expect(textOf(result)).toContain('**Returned:** 3 of 31104 | **Offset:** 5');
  });
});

describe('page-size aliases clamp like maxResults on pubmed_search_articles (#232)', () => {
  it.each([['limit'], ['retmax'], ['pageSize'], ['num_results'], ['max_results'], ['maxResults']])(
    '`%s: 1001` sends retmax 1000 and adds the clamp notice on both surfaces',
    async (key) => {
      mockESearch.mockResolvedValue({
        count: 5000,
        idList: Array.from({ length: 1000 }, (_, i) => String(i + 1)),
        retmax: 1000,
        retstart: 0,
      });
      const result = await callRaw(searchArticlesTool, { query: 'asthma', [key]: 1001 });

      expect(result.isError).toBeFalsy();
      expect(mockESearch.mock.calls[0]?.[0]).toMatchObject({ term: 'asthma', retmax: 1000 });
      const notice = (result.structuredContent as { notice?: string }).notice ?? '';
      expect(notice).toContain('`maxResults` 1001 is past the per-call cap of 1000');
      expect(notice).toContain('`offset: 1000`');
      expect(textOf(result)).toContain(notice);
    },
  );
});

describe('E-utility and sibling names on pubmed_lookup_mesh (#190)', () => {
  beforeEach(stubMesh);

  it.each([['retmax'], ['pageSize']])('resolves `%s` as `maxResults`', async (alias) => {
    const result = await callRaw(lookupMeshTool, {
      query: 'asthma',
      [alias]: 2,
      includeDetails: false,
    });

    expect(result.isError).toBeFalsy();
    expect(meshRankedCall()).toMatchObject({ db: 'mesh', term: 'asthma', retmax: 2 });
    const structured = result.structuredContent as { results: { name: string }[] };
    expect(structured.results.map((r) => r.name)).toEqual(['Descriptor 68001', 'Descriptor 68002']);
    expect(textOf(result)).toContain('Found **2** result(s)');
  });

  it('resolves `retstart` as `offset`', async () => {
    const result = await callRaw(lookupMeshTool, {
      query: 'asthma',
      retstart: 4,
      includeDetails: false,
    });

    expect(result.isError).toBeFalsy();
    expect(meshRankedCall()).toMatchObject({ term: 'asthma', retstart: 4 });
    expect(result.structuredContent).toMatchObject({ offset: 4 });
  });

  it('resolves `term` as `query`', async () => {
    const result = await callRaw(lookupMeshTool, { term: 'asthma', includeDetails: false });

    expect(result.isError).toBeFalsy();
    expect(meshRankedCall()).toMatchObject({ term: 'asthma' });
    expect(result.structuredContent).toMatchObject({ query: 'asthma' });
    expect(textOf(result)).toContain('asthma');
  });
});

describe('sibling names on pubmed_find_related and pubmed_spell_check (#190)', () => {
  it('pubmed_find_related resolves `pageSize` as `maxResults`', async () => {
    mockELink.mockResolvedValue({
      eLinkResult: [
        {
          LinkSet: {
            LinkSetDb: {
              LinkName: 'pubmed_pubmed',
              Link: ['11', '12', '13', '14', '15'].map((id) => ({ Id: id })),
            },
          },
        },
      ],
    });
    mockESummary.mockRejectedValue(new Error('eSummary down'));
    const result = await callRaw(findRelatedTool, { pmid: '10', pageSize: 3 });

    expect(result.isError).toBeFalsy();
    expect(mockESummary.mock.calls[0]?.[0]).toMatchObject({ id: '11,12,13' });
    const structured = result.structuredContent as { articles: { pmid: string }[] };
    expect(structured.articles.map((a) => a.pmid)).toEqual(['11', '12', '13']);
    expect(textOf(result)).toContain('**Returned:** 3');
  });

  it('pubmed_find_related resolves `relation` as `relationship` (#290)', async () => {
    mockELink.mockResolvedValue({
      eLinkResult: [
        {
          LinkSet: {
            LinkSetDb: {
              LinkName: 'pubmed_pubmed_refs',
              Link: ['11', '12'].map((id) => ({ Id: id })),
            },
          },
        },
      ],
    });
    mockESummary.mockRejectedValue(new Error('eSummary down'));
    const result = await callRaw(findRelatedTool, { pmid: '10', relation: 'references' });

    expect(result.isError).toBeFalsy();
    expect(mockELink).toHaveBeenCalledTimes(1);
    expect(mockELink.mock.calls[0]?.[0]).toMatchObject({ linkname: 'pubmed_pubmed_refs' });
    expect(result.structuredContent).toMatchObject({ relationship: 'references' });
    expect(textOf(result)).toContain('**Relationship:** references');
  });

  it('pubmed_spell_check resolves `term` as `query`', async () => {
    mockESpell.mockResolvedValue({
      original: 'asthmaa',
      corrected: 'asthma',
      hasSuggestion: true,
    });
    const result = await callRaw(spellCheckTool, { term: 'asthmaa' });

    expect(result.isError).toBeFalsy();
    expect(mockESpell.mock.calls[0]?.[0]).toEqual({ db: 'pubmed', term: 'asthmaa' });
    expect(result.structuredContent).toEqual({
      original: 'asthmaa',
      corrected: 'asthma',
      hasSuggestion: true,
    });
    expect(textOf(result)).toContain('**Suggestion:** `asthma` (original: `asthmaa`)');
  });
});

describe('an alias sent with its target is still rejected (#190)', () => {
  it.each([
    [
      'pubmed_search_articles',
      searchArticlesTool,
      { query: 'asthma', term: 'copd' },
      'term',
      'query',
    ],
    [
      'pubmed_search_articles',
      searchArticlesTool,
      { query: 'asthma', maxResults: 3, retmax: 5 },
      'retmax',
      'maxResults',
    ],
    [
      'pubmed_search_articles',
      searchArticlesTool,
      { query: 'asthma', offset: 0, retstart: 5 },
      'retstart',
      'offset',
    ],
    [
      'pubmed_search_articles',
      searchArticlesTool,
      { query: 'asthma', sort: 'relevance', sortBy: 'pub_date' },
      'sortBy',
      'sort',
    ],
    [
      'pubmed_europepmc_search',
      pubmedEuropepmcSearchTool,
      { query: 'crispr', pageSize: 5, maxResults: 7 },
      'maxResults',
      'pageSize',
    ],
    [
      'pubmed_lookup_mesh',
      lookupMeshTool,
      { query: 'asthma', offset: 0, retstart: 2 },
      'retstart',
      'offset',
    ],
    ['pubmed_lookup_mesh', lookupMeshTool, { query: 'asthma', term: 'copd' }, 'term', 'query'],
    [
      'pubmed_find_related',
      findRelatedTool,
      { pmid: '10', maxResults: 2, pageSize: 3 },
      'pageSize',
      'maxResults',
    ],
    // #290
    [
      'pubmed_find_related',
      findRelatedTool,
      { pmid: '10', relationship: 'similar', relation: 'references' },
      'relation',
      'relationship',
    ],
    ['pubmed_spell_check', spellCheckTool, { query: 'asthma', term: 'copd' }, 'term', 'query'],
    // #254
    [
      'pubmed_format_citations',
      formatCitationsTool,
      { pmids: [PMID], format: 'apa', styles: ['bibtex'] },
      'styles',
      'format',
    ],
    // #324
    [
      'pubmed_format_citations',
      formatCitationsTool,
      { pmids: [PMID], format: 'apa', style: 'bibtex' },
      'style',
      'format',
    ],
    [
      'pubmed_format_citations',
      formatCitationsTool,
      { pmids: [PMID], format: 'apa', formats: ['bibtex'] },
      'formats',
      'format',
    ],
    // #258
    [
      'pubmed_fetch_fulltext',
      fetchFulltextTool,
      { pmcids: ['PMC8875423'], maxCharacters: 100, maxCharsPerArticle: 200 },
      'maxCharsPerArticle',
      'maxCharacters',
    ],
  ] as const)('%s rejects `%s` beside its target', async (_name, tool, args, key, target) => {
    const result = await callRaw(tool, { ...args });

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.InvalidParams, data: { reason: 'invalid_arguments' } },
    });
    expect(textOf(result)).toContain(`Unrecognized key: "${key}"`);
    expect(textOf(result)).toContain(
      `Recovery: ${key} is an alias of ${target}; send one of them, not both.`,
    );
    expect(mockESearch).not.toHaveBeenCalled();
    expect(mockEpmcSearch).not.toHaveBeenCalled();
    expect(mockELink).not.toHaveBeenCalled();
    expect(mockESpell).not.toHaveBeenCalled();
    expect(mockEFetch).not.toHaveBeenCalled();
    expect(mockIdConvert).not.toHaveBeenCalled();
  });
});

describe("an aliased value meets its target's bounds (#190)", () => {
  it.each([
    [
      'pubmed_europepmc_search',
      pubmedEuropepmcSearchTool,
      { query: 'crispr', maxResults: 1001 },
      'pageSize',
      'maxResults',
    ],
    [
      'pubmed_search_articles',
      searchArticlesTool,
      { query: 'asthma', retmax: 10_001 },
      'maxResults',
      'retmax',
    ],
    [
      'pubmed_search_articles',
      searchArticlesTool,
      { query: 'asthma', retstart: 9999 },
      'offset',
      'retstart',
    ],
    [
      'pubmed_lookup_mesh',
      lookupMeshTool,
      { query: 'asthma', pageSize: 501 },
      'maxResults',
      'pageSize',
    ],
    [
      'pubmed_find_related',
      findRelatedTool,
      { pmid: '10', pageSize: 501 },
      'maxResults',
      'pageSize',
    ],
    ['pubmed_spell_check', spellCheckTool, { term: 'a' }, 'query', 'term'],
    // #258
    [
      'pubmed_fetch_fulltext',
      fetchFulltextTool,
      { pmcids: ['PMC8875423'], maxCharsPerArticle: 0 },
      'maxCharacters',
      'maxCharsPerArticle',
    ],
  ] as const)(
    '%s rejects an out-of-bounds `%s` with the target message and the rewrite named',
    async (_name, tool, args, target, alias) => {
      const result = await callRaw(tool, { ...args });

      expect(result.isError).toBe(true);
      const text = textOf(result);
      expect(text).toContain(`${target}: Too`);
      expect(text).toContain(`Validated ${alias} as ${target}.`);
      expect(text).not.toContain(`Unrecognized key: "${alias}"`);
      expect(mockESearch).not.toHaveBeenCalled();
      expect(mockEpmcSearch).not.toHaveBeenCalled();
      expect(mockELink).not.toHaveBeenCalled();
      expect(mockESpell).not.toHaveBeenCalled();
      expect(mockEFetch).not.toHaveBeenCalled();
      expect(mockIdConvert).not.toHaveBeenCalled();
    },
  );

  it('pubmed_find_related rejects a `relation` outside the relationship values with the enum message (#290)', async () => {
    const result = await callRaw(findRelatedTool, { pmid: '10', relation: 'cites' });

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.InvalidParams, data: { reason: 'invalid_arguments' } },
    });
    const text = textOf(result);
    expect(text).toContain('relationship: Invalid option');
    expect(text).toContain('Validated relation as relationship.');
    expect(text).not.toContain('Unrecognized key: "relation"');
    expect(mockELink).not.toHaveBeenCalled();
  });
});

describe('singular id keys and maxCharsPerArticle on pubmed_fetch_fulltext (#221, #258)', () => {
  /**
   * Stub records keyed by PMC digits: the PMC ID Converter places the PMID and
   * DOI on its PMC record, and PMC EFetch serves its JATS. Only the DOI ↔ PMC
   * pairing of the GenBank paper is a real one.
   */
  const RECORDS = [
    { pmc: '8875423', pmid: '38395217', doi: '10.1000/stub-8875423' },
    { pmc: '12924062', pmid: '41000002', doi: '10.1000/stub-12924062' },
    { pmc: '3531190', pmid: '23193287', doi: '10.1093/nar/gks1195' },
    { pmc: '4000001', pmid: '24991140', doi: '10.1000/stub-4000001' },
  ];

  const jats = (r: (typeof RECORDS)[number]) =>
    `<article article-type="research-article"><front><article-meta><article-id pub-id-type="pmcid">PMC${r.pmc}</article-id><article-id pub-id-type="pmid">${r.pmid}</article-id><title-group><article-title>Article PMC${r.pmc}</article-title></title-group></article-meta></front><body><sec><title>Introduction</title><p>Body text of PMC${r.pmc}.</p><sec><title>Background</title><p>Nested text of PMC${r.pmc}.</p></sec></sec></body></article>`;

  beforeEach(() => {
    mockIdConvert.mockImplementation(async (ids: string[], idType: 'pmid' | 'doi' | 'pmcid') =>
      ids.flatMap((id) => {
        const r = RECORDS.find((rec) => rec[idType === 'pmcid' ? 'pmc' : idType] === id);
        return r ? [{ 'requested-id': id, pmid: r.pmid, pmcid: `PMC${r.pmc}`, doi: r.doi }] : [];
      }),
    );
    mockEFetch.mockImplementation(async (params: { db: string; id: string }) => {
      if (params.db !== 'pmc') throw new Error(`unexpected EFetch db=${params.db}`);
      const articles = params.id
        .split(',')
        .map((pmc) => RECORDS.find((r) => r.pmc === pmc))
        .map((r) => (r ? jats(r) : ''))
        .join('');
      return new XMLParser(ORDERED_XML_PARSER_OPTIONS).parse(
        `<pmc-articleset>${articles}</pmc-articleset>`,
      );
    });
  });

  /** One call's result with the upstream requests it made, then the mocks cleared. */
  async function observe(args: Record<string, unknown>) {
    const result = await callRaw(fetchFulltextTool, args);
    const upstream = {
      eFetch: mockEFetch.mock.calls.map((c) => c[0]),
      idConvert: mockIdConvert.mock.calls.map((c) => [c[0], c[1]]),
    };
    mockEFetch.mockClear();
    mockIdConvert.mockClear();
    return { result, upstream };
  }

  it.each([
    ['pmcid', 'PMC8875423', 'pmcids', { eFetch: '8875423', idConvert: [] }],
    ['pmcId', 'PMC12924062', 'pmcids', { eFetch: '12924062', idConvert: [] }],
    ['pmid', '38395217', 'pmids', { eFetch: '8875423', idConvert: [[['38395217'], 'pmid']] }],
    [
      'doi',
      '10.1093/nar/gks1195',
      'dois',
      { eFetch: '3531190', idConvert: [[['10.1093/nar/gks1195'], 'doi']] },
    ],
  ] as const)(
    'resolves `%s`: "%s" as a one-element `%s`',
    async (alias, value, target, expected) => {
      const aliased = await observe({ [alias]: value });
      const plural = await observe({ [target]: [value] });

      expect(aliased.result.isError).toBeFalsy();
      expect(aliased.upstream.idConvert).toEqual(expected.idConvert);
      expect(aliased.upstream.eFetch).toEqual([
        expect.objectContaining({ db: 'pmc', id: expected.eFetch }),
      ]);
      expect(aliased.upstream).toEqual(plural.upstream);
      expect(aliased.result.structuredContent).toEqual(plural.result.structuredContent);
      expect(aliased.result.content).toEqual(plural.result.content);
      const structured = aliased.result.structuredContent as {
        articles: { pmcId?: string; sections: { subsections?: { text: string }[] }[] }[];
      };
      expect(structured.articles.map((a) => a.pmcId)).toEqual([`PMC${expected.eFetch}`]);
      expect(structured.articles[0]?.sections[0]?.subsections?.[0]?.text).toBe(
        `Nested text of PMC${expected.eFetch}.`,
      );
      expect(textOf(aliased.result)).toContain(`**PMCID:** PMC${expected.eFetch}`);
    },
  );

  it.each([
    [10, true],
    [40000, false],
  ])(
    'resolves `maxCharsPerArticle`: %d as `maxCharacters` (truncated: %s)',
    async (budget, truncated) => {
      const aliased = await observe({ pmcids: ['PMC8875423'], maxCharsPerArticle: budget });
      const canonical = await observe({ pmcids: ['PMC8875423'], maxCharacters: budget });

      expect(aliased.result.isError).toBeFalsy();
      expect(aliased.upstream).toEqual(canonical.upstream);
      expect(aliased.result.structuredContent).toEqual(canonical.result.structuredContent);
      expect(aliased.result.content).toEqual(canonical.result.content);
      const structured = aliased.result.structuredContent as {
        truncation?: { maxCharacters?: number; returnedCharacters: number };
        articles: { sections: { text: string }[] }[];
      };
      if (truncated) {
        expect(structured.truncation).toMatchObject({ maxCharacters: 10 });
        expect(structured.truncation?.returnedCharacters).toBeLessThanOrEqual(10);
        expect(textOf(aliased.result)).toContain('maxCharacters');
      } else {
        expect(structured.truncation).toBeUndefined();
        expect(structured.articles[0]?.sections[0]?.text).toBe('Body text of PMC8875423.');
      }
    },
  );

  it('resolves an array sent under a singular key as the plural field', async () => {
    const aliased = await observe({ pmcid: ['PMC8875423', 'PMC12924062'] });
    const plural = await observe({ pmcids: ['PMC8875423', 'PMC12924062'] });

    expect(aliased.result.isError).toBeFalsy();
    expect(aliased.upstream.eFetch).toEqual([
      expect.objectContaining({ db: 'pmc', id: '8875423,12924062' }),
    ]);
    expect(aliased.result.structuredContent).toEqual(plural.result.structuredContent);
    expect(aliased.result.content).toEqual(plural.result.content);
  });

  it('accepts a singular key beside another field’s plural as a mixed call', async () => {
    const { result, upstream } = await observe({ pmcid: 'PMC8875423', pmids: ['24991140'] });

    expect(result.isError).toBeFalsy();
    expect(upstream.idConvert).toEqual([[['24991140'], 'pmid']]);
    expect(upstream.eFetch).toEqual([
      expect.objectContaining({ db: 'pmc', id: '8875423,4000001' }),
    ]);
    const structured = result.structuredContent as { articles: { pmcId?: string }[] };
    expect(structured.articles.map((a) => a.pmcId)).toEqual(['PMC8875423', 'PMC4000001']);
    expect(textOf(result)).toContain('**Articles Returned:** 2');
  });

  it.each([
    [{ pmid: '1', pmids: ['2'] }, 'pmid is an alias of pmids; send one of them, not both.'],
    [
      { pmcid: 'PMC1', pmcids: ['PMC2'] },
      'pmcid is an alias of pmcids; send one of them, not both.',
    ],
    [{ doi: '10.1/a', dois: ['10.1/b'] }, 'doi is an alias of dois; send one of them, not both.'],
    [
      { pmcid: 'PMC1', pmcId: 'PMC2' },
      'pmcid and pmcId are aliases of pmcids; send one of them, not both.',
    ],
  ])('rejects %j, naming the alias, before any upstream request', async (args, hint) => {
    const result = await callRaw(fetchFulltextTool, args);

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.InvalidParams, data: { reason: 'invalid_arguments' } },
    });
    expect(textOf(result)).toContain(`Recovery: ${hint}`);
    expect(mockIdConvert).not.toHaveBeenCalled();
    expect(mockEFetch).not.toHaveBeenCalled();
  });

  it.each([
    ['pmid', '38395217,24991140', 'pmids'],
    ['pmid', '38395217\n24991140', 'pmids'],
    ['pmcid', 'PMC8875423,PMC12924062', 'pmcids'],
    ['doi', '10.1093/nar/gks1195,10.1000/x', 'dois'],
  ])(
    'validates `%s`: %j as `%s` and rejects the delimited string before any upstream request',
    async (alias, value, target) => {
      const result = await callRaw(fetchFulltextTool, { [alias]: value });

      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: { code: JsonRpcErrorCode.InvalidParams },
      });
      const text = textOf(result);
      expect(text).not.toContain('Unrecognized key');
      expect(text).toContain(`${target}: Invalid input: expected array, received string`);
      expect(mockIdConvert).not.toHaveBeenCalled();
      expect(mockEFetch).not.toHaveBeenCalled();
    },
  );
});

/**
 * A client that renders a tool as a form sends `""` for every field the user left alone.
 * On an optional choice that reads as unset, so the call is the one without the field:
 * same requests, same answer, on both surfaces. A different choice changes at least one
 * of them, so the comparison can tell a default from any other value.
 */
describe('`""` on an optional choice reads as unset (#358)', () => {
  const PMC_ID = 'PMC8875423';

  beforeEach(() => {
    mockESearch.mockResolvedValue({
      count: 1,
      retmax: 1,
      retstart: 0,
      idList: [PMID],
      queryTranslation: 'asthma',
    });
    mockESummary.mockResolvedValue({ DocumentSummarySet: { DocumentSummary: [] } });
    mockEpmcSearch.mockResolvedValue({ hits: [], hitCount: 0, query: 'crispr' });
    mockELink.mockImplementation(async (params: { linkname?: string }) => ({
      eLinkResult: [
        {
          LinkSet: {
            LinkSetDb: {
              LinkName: params.linkname ?? 'pubmed_pubmed',
              Link: ['11', '12'].map((Id) => ({ Id })),
            },
          },
        },
      ],
    }));
    const journalRecord = {
      PubmedArticleSet: parseArticleSetXml(articleSetXml(JOURNAL_ARTICLE_XML)),
    };
    const section = (n: number) =>
      `<sec><title>Section ${n}</title><p>${`Sentence ${n}. `.repeat(40)}</p></sec>`;
    mockEFetch.mockImplementation(async (params: { db: string }) =>
      params.db === 'pmc'
        ? new XMLParser(ORDERED_XML_PARSER_OPTIONS).parse(
            `<pmc-articleset><article><front><article-meta><article-id pub-id-type="pmcid">${PMC_ID}</article-id><title-group><article-title>Long article</article-title></title-group></article-meta></front><body>${[1, 2, 3].map(section).join('')}</body></article></pmc-articleset>`,
          )
        : journalRecord,
    );
  });

  /** One call's two surfaces and the requests it made, deadlines and signals aside, then the mocks cleared. */
  async function observe(tool: Parameters<typeof callRaw>[0], args: Record<string, unknown>) {
    const mocks = [mockEFetch, mockESearch, mockESummary, mockELink, mockIdConvert, mockEpmcSearch];
    const { isError, structuredContent, content } = await callRaw(tool, args);
    const requests = mocks.map((mock) =>
      mock.mock.calls.map(([request]) =>
        request && typeof request === 'object'
          ? { ...request, deadline: undefined, signal: undefined }
          : request,
      ),
    );
    for (const mock of mocks) mock.mockClear();
    return { isError: isError === true, structuredContent, content, requests };
  }

  const DATES = { minDate: '2020/01/01', maxDate: '2020/12/31' };

  it.each<
    [
      name: string,
      tool: Parameters<typeof callRaw>[0],
      unset: Record<string, unknown>,
      withChoice: (choice: string) => Record<string, unknown>,
      other: string,
    ]
  >([
    [
      'pubmed_search_articles sort',
      searchArticlesTool,
      { query: 'asthma' },
      (sort) => ({ query: 'asthma', sort }),
      'pub_date',
    ],
    [
      'pubmed_search_articles species',
      searchArticlesTool,
      { query: 'asthma' },
      (species) => ({ query: 'asthma', species }),
      'humans',
    ],
    [
      'pubmed_search_articles dateRange.dateType',
      searchArticlesTool,
      { query: 'asthma', dateRange: DATES },
      (dateType) => ({ query: 'asthma', dateRange: { ...DATES, dateType } }),
      'edat',
    ],
    [
      'pubmed_fetch_fulltext overflowMode',
      fetchFulltextTool,
      { pmcids: [PMC_ID], maxCharacters: 200 },
      (overflowMode) => ({ pmcids: [PMC_ID], maxCharacters: 200, overflowMode }),
      'outline',
    ],
    [
      'pubmed_europepmc_search resultType',
      pubmedEuropepmcSearchTool,
      { query: 'crispr' },
      (resultType) => ({ query: 'crispr', resultType }),
      'lite',
    ],
    [
      'pubmed_find_related relationship',
      findRelatedTool,
      { pmid: '10' },
      (relationship) => ({ pmid: '10', relationship }),
      'references',
    ],
    [
      'pubmed_format_citations format',
      formatCitationsTool,
      { pmids: [PMID] },
      (format) => ({ pmids: [PMID], format }),
      'ris',
    ],
  ])('%s', async (_name, tool, unset, withChoice, other) => {
    const blank = await observe(tool, withChoice(''));
    const absent = await observe(tool, unset);
    const chosen = await observe(tool, withChoice(other));

    expect(absent.isError).toBe(false);
    expect(chosen.isError).toBe(false);
    expect(blank).toEqual(absent);
    expect(chosen).not.toEqual(absent);
  });

  it('pubmed_fetch_articles idType, whose one value is also its default', async () => {
    const blank = await observe(fetchArticlesTool, { pmids: [PMID], idType: '' });

    expect(blank.isError).toBe(false);
    expect(blank).toEqual(await observe(fetchArticlesTool, { pmids: [PMID] }));
  });

  it('every field of a form left alone at once', async () => {
    const blank = await observe(searchArticlesTool, {
      query: 'asthma',
      sort: '',
      species: '',
      author: '',
      journal: '',
      language: '',
      dateRange: { ...DATES, dateType: '' },
    });

    expect(blank.isError).toBe(false);
    expect(blank).toEqual(await observe(searchArticlesTool, { query: 'asthma', dateRange: DATES }));
  });

  it.each([
    [
      searchArticlesTool,
      { query: 'asthma', species: 'human' },
      'species: Invalid option: expected one of "humans"|"animals"',
    ],
    [
      searchArticlesTool,
      { query: 'asthma', sort: 'newest' },
      'sort: Invalid option: expected one of "relevance"|"pub_date"|"author"|"journal"',
    ],
    [
      fetchFulltextTool,
      { pmcids: [PMC_ID], overflowMode: 'cut' },
      'overflowMode: Invalid option: expected one of "truncate"|"outline"',
    ],
  ])('a value that is no option keeps its own message: %#', async (tool, args, message) => {
    const result = await callRaw(tool as Parameters<typeof callRaw>[0], args);

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: { message: expect.stringContaining(message) },
    });
  });

  it.each([
    ['pubmed_convert_ids idType', convertIdsTool, { ids: [PMID], idType: '' }, 'idType'],
    ['pubmed_find_related pmid', findRelatedTool, { pmid: '' }, 'pmid'],
  ])('a required field left blank is still refused: %s', async (_name, tool, args, field) => {
    const result = await callRaw(tool as Parameters<typeof callRaw>[0], args);

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.InvalidParams, data: { reason: 'invalid_arguments' } },
    });
    expect(textOf(result)).toContain(field);
    expect(mockIdConvert).not.toHaveBeenCalled();
    expect(mockELink).not.toHaveBeenCalled();
  });
});
