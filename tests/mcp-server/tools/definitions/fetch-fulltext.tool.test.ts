/**
 * @fileoverview Tests for the fetch-fulltext tool.
 * @module tests/mcp-server/tools/definitions/fetch-fulltext.tool.test
 */

import { readFileSync } from 'node:fs';
import { type ContentBlock, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, serviceUnavailable, timeout } from '@cyanheads/mcp-ts-core/errors';
import {
  createMockContext,
  getEnrichment,
  type MockContextLogger,
  runToolContract,
} from '@cyanheads/mcp-ts-core/testing';
import { XMLParser } from 'fast-xml-parser';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CallDeadline } from '@/services/call-deadline.js';
import { ORDERED_XML_PARSER_OPTIONS } from '@/services/ncbi/parsing/ordered-xml-parser-options.js';

import {
  bunMarkdown,
  cpuMsPerCallAsync,
  readCommonMark,
  renderedHtml,
  renderedText,
  textBlocks,
} from '../../../_helpers.js';
import {
  ALL_KINDS_XML,
  UNTITLED_STATEMENT_XML,
} from '../../../services/ncbi/parsing/_associated-data-fixtures.js';
import { refuseNetwork, stubPmcFileLookup } from '../../../services/pmc-files/_lookup-stub.js';

/** Reader-side view of a body section at any nesting level. */
interface DeepSection {
  label?: string;
  subsections?: DeepSection[];
  text: string;
  title?: string;
}

/**
 * A staged article with each table and asset naming its enclosing sections as the
 * parser does: the staged section it is titled under, and those around that one.
 * An item the real parser placed keeps its own. An article with a PMC ID also names a
 * version, as every EFetch record does. (#381)
 */
function placeStagedItems<T>(article: T): T {
  if (typeof article !== 'object' || article === null) return article;
  type Item = { enclosing?: DeepSection[]; sectionTitle?: string };
  const staged = article as {
    assets?: Item[];
    backSections?: DeepSection[];
    pmcId?: string;
    sections?: DeepSection[];
    tables?: Item[];
  };
  const pathTo = (sections: DeepSection[], title: string): DeepSection[] | undefined => {
    for (const section of sections) {
      if (section.title === title) return [section];
      const inner = pathTo(section.subsections ?? [], title);
      if (inner) return [section, ...inner];
    }
    return;
  };
  const place = (item: Item): Item => {
    if (item.enclosing || !item.sectionTitle) return item;
    const tree = [...(staged.sections ?? []), ...(staged.backSections ?? [])];
    const enclosing = pathTo(tree, item.sectionTitle);
    return enclosing ? { ...item, enclosing } : item;
  };
  return {
    ...(staged.pmcId && { pmcVersionId: `${staged.pmcId}.1` }),
    ...article,
    ...(staged.tables && { tables: staged.tables.map(place) }),
    ...(staged.assets && { assets: staged.assets.map(place) }),
  };
}

const mockEFetch = vi.fn();
const mockIdConvert = vi.fn();
const mockParsePmcArticle = vi.fn();
const mockUnpaywallResolve = vi.fn();
const mockUnpaywallFetchContent = vi.fn();
const mockGetUnpaywallService = vi.fn();
const mockEpmcSearch = vi.fn();
const mockEpmcFullTextXml = vi.fn();
const mockEpmcParseFullTextXml = vi.fn();
const mockGetEpmcService = vi.fn();
const mockHtmlExtract = vi.fn();
const mockPdfExtractText = vi.fn();

vi.mock('@/services/ncbi/ncbi-service.js', () => ({
  getNcbiService: () => ({ eFetch: mockEFetch, idConvert: mockIdConvert }),
}));
vi.mock('@/services/ncbi/parsing/pmc-article-parser.js', () => ({
  parsePmcArticle: (node: unknown) => placeStagedItems(mockParsePmcArticle(node)),
}));
vi.mock('@/services/unpaywall/unpaywall-service.js', () => ({
  getUnpaywallService: () => mockGetUnpaywallService(),
}));
vi.mock('@/services/unpaywall/html-extraction.js', () => ({
  extractHtml: mockHtmlExtract,
}));
vi.mock('@/services/europe-pmc/europe-pmc-service.js', () => ({
  getEuropePmcService: () => mockGetEpmcService(),
}));
vi.mock('@cyanheads/mcp-ts-core/utils', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('@cyanheads/mcp-ts-core/utils');
  return {
    ...actual,
    pdfParser: { extractText: mockPdfExtractText },
  };
});

const { fetchFulltextTool, buildFulltextDescription } = await import(
  '@/mcp-server/tools/definitions/fetch-fulltext.tool.js'
);
/** The parser this suite mocks, for the cases that run real JATS through the tool. */
const { parsePmcArticle: realParsePmcArticle } = await vi.importActual<
  typeof import('@/services/ncbi/parsing/pmc-article-parser.js')
>('@/services/ncbi/parsing/pmc-article-parser.js');

refuseNetwork();
stubPmcFileLookup();

/** The `<article>` node the ordered parser makes of `xml`, wrapped in a `<pmc-articleset>` or not. */
function pmcArticleNode(xml: string): Record<string, unknown> {
  const nodes = new XMLParser(ORDERED_XML_PARSER_OPTIONS).parse(xml) as Record<string, unknown>[];
  const set = nodes.find((n) => 'pmc-articleset' in n)?.['pmc-articleset'] as
    | Record<string, unknown>[]
    | undefined;
  const node = (set ?? nodes).find((n) => 'article' in n);
  if (!node) throw new Error('fixture has no <article>');
  return node;
}

/**
 * PMC10455816 as the corpus captured it: six body sections, then nine
 * back-matter sections, the last a funding statement only its metadata holds, five
 * tables and six assets. (#268, #271, #380)
 */
const PMC10455816_NODE = pmcArticleNode(
  readFileSync(
    new URL('../../../corpus/fixtures/pmc/pmc10455816/source.xml', import.meta.url),
    'utf8',
  ),
);

/**
 * What a Europe PMC search hit carries when Europe PMC serves `fullTextXML`
 * for it: open access, with the id the XML is requested under. (#267)
 */
function openAccess(fullTextId: string) {
  return { isOpenAccess: 'Y', fullTextIdList: { fullTextId: [fullTextId] } };
}
const OA_PMC42 = openAccess('PMC42');

/** Hand the handler the mocked Europe PMC service. */
function withEpmc() {
  mockGetEpmcService.mockReturnValue({
    search: mockEpmcSearch,
    fullTextXml: mockEpmcFullTextXml,
    parseFullTextXml: mockEpmcParseFullTextXml,
  });
}

/** Hand the handler the mocked Unpaywall service. */
function withUnpaywall() {
  mockGetUnpaywallService.mockReturnValue({
    resolve: mockUnpaywallResolve,
    fetchContent: mockUnpaywallFetchContent,
  });
}

/** The deadline the chain hands each Europe PMC and Unpaywall request beside the signal. (#310) */
const ANY_DEADLINE = expect.objectContaining({
  expiresAt: expect.any(Number),
  totalMs: expect.any(Number),
});

/**
 * Configure `mockEFetch` to dispatch by `db` — mirrors production:
 *   - `db=pmc` returns the PMC JATS body.
 *   - `db=pubmed` returns a PubmedArticleSet where each entry encodes a DOI in
 *     the canonical ELocationID[ValidYN=Y] slot, reflecting how NCBI surfaces
 *     DOIs for articles the PMC ID Converter omits.
 */
function mockEFetchBy(opts: { pmc?: unknown; pubmedDois?: Record<string, string> }) {
  mockEFetch.mockImplementation(async (params: { db: string }) => {
    if (params.db === 'pmc') {
      return opts.pmc ?? [{ 'pmc-articleset': [{ article: [] }] }];
    }
    if (params.db === 'pubmed') {
      const pmidToDoi = opts.pubmedDois ?? {};
      const articles = Object.entries(pmidToDoi).map(([pmid, doi]) => ({
        MedlineCitation: {
          PMID: { '#text': pmid },
          Article: {
            ELocationID: [{ '#text': doi, '@_EIdType': 'doi', '@_ValidYN': 'Y' }],
          },
        },
      }));
      return { PubmedArticleSet: { PubmedArticle: articles } };
    }
    throw new Error(`Unexpected eFetch db=${params.db}`);
  });
}

describe('fetchFulltextTool', () => {
  beforeEach(() => {
    mockEFetch.mockReset();
    mockIdConvert.mockReset();
    mockParsePmcArticle.mockReset();
    mockUnpaywallResolve.mockReset();
    mockUnpaywallFetchContent.mockReset();
    mockGetUnpaywallService.mockReset();
    mockEpmcSearch.mockReset();
    mockEpmcFullTextXml.mockReset();
    mockEpmcParseFullTextXml.mockReset();
    mockGetEpmcService.mockReset();
    mockHtmlExtract.mockReset();
    mockPdfExtractText.mockReset();
    mockGetUnpaywallService.mockReturnValue(undefined);
    mockGetEpmcService.mockReturnValue(undefined);
  });

  describe('input validation', () => {
    it('accepts pmcids', () => {
      const input = fetchFulltextTool.input.parse({ pmcids: ['PMC1234567'] });
      expect(input.pmcids).toEqual(['PMC1234567']);
    });

    it('accepts dois (issue #52)', () => {
      const input = fetchFulltextTool.input.parse({ dois: ['10.1000/example'] });
      expect(input.dois).toEqual(['10.1000/example']);
    });

    it('rejects non-numeric PMIDs with an actionable error message (issue #27)', () => {
      const parsed = fetchFulltextTool.input.safeParse({ pmids: ['abc'] });
      expect(parsed.success).toBe(false);
      const message = parsed.error?.issues[0]?.message ?? '';
      expect(message).toMatch(/PMID/);
      expect(message).toMatch(/numeric/);
      expect(message).toContain('13054692');
    });

    it('routes a PMC ID or DOI in pmids, each element under its own path, on both surfaces (#355)', async () => {
      const result = await runToolContract(fetchFulltextTool, {
        pmids: ['PMC3531190', 'https://doi.org/10.1093/nar/gks1195', '23193287', 'PMID:123'],
      });
      const route = 'Pass PMC IDs as pmcids and DOIs as dois.';

      expect(result.isError).toBe(true);
      const { error } = result.structuredContent as { error: { code: number; message: string } };
      expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
      for (const surface of [
        error.message,
        textBlocks(result.content as ContentBlock[])[0]?.text,
      ]) {
        expect(surface).toContain(
          `pmids.0: This is a PMC ID, not a PMID: its digits are not the article's PMID. ${route}`,
        );
        expect(surface).toContain(`pmids.1: This is a DOI, not a PMID. ${route}`);
        expect(surface).not.toContain('pmids.2');
        expect(surface).toContain('pmids.3: PMID must be a numeric identifier');
      }
      expect(mockIdConvert).not.toHaveBeenCalled();
      expect(mockEFetch).not.toHaveBeenCalled();
    });

    it('rejects input naming no identifier as invalid params, before any upstream request (issues #46, #192)', async () => {
      const parsed = fetchFulltextTool.input.safeParse({});
      expect(parsed.success).toBe(false);
      expect(parsed.error?.issues.map((i) => i.message)).toEqual([
        'Provide at least one of `pmcids`, `pmids`, or `dois`.',
      ]);

      const result = await runToolContract(fetchFulltextTool, {});
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: { code: JsonRpcErrorCode.InvalidParams, data: { reason: 'invalid_arguments' } },
      });
      expect(readCommonMark(textBlocks(result.content as ContentBlock[])[0]?.text ?? '')).toContain(
        'Provide at least one of `pmcids`, `pmids`, or `dois`.',
      );
      expect(mockIdConvert).not.toHaveBeenCalled();
      expect(mockEFetch).not.toHaveBeenCalled();
    });

    it('accepts pmcids, pmids, and dois together (issue #192)', () => {
      const input = fetchFulltextTool.input.parse({
        pmcids: ['PMC1'],
        pmids: ['12345'],
        dois: ['10.1/x'],
      });
      expect([input.pmcids, input.pmids, input.dois]).toEqual([['PMC1'], ['12345'], ['10.1/x']]);
    });

    it('rejects 51 distinct identifiers across the fields, naming the count, before any upstream request (issues #192, #222)', async () => {
      const input = {
        pmcids: Array.from({ length: 26 }, (_, i) => `PMC${i + 1}`),
        pmids: Array.from({ length: 25 }, (_, i) => String(i + 101)),
      };
      const parsed = fetchFulltextTool.input.safeParse(input);
      expect(parsed.success).toBe(false);
      expect(parsed.error?.issues.map((i) => i.message)).toEqual([
        '`pmcids`, `pmids`, and `dois` together name 51 distinct identifiers; a call accepts at most 50 and fetches the first 10 — split them across calls.',
      ]);

      const result = await runToolContract(fetchFulltextTool, input);
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: { code: JsonRpcErrorCode.InvalidParams, data: { reason: 'invalid_arguments' } },
      });
      expect(textBlocks(result.content as ContentBlock[])[0]?.text).toContain(
        '51 distinct identifiers',
      );
      expect(mockIdConvert).not.toHaveBeenCalled();
      expect(mockEFetch).not.toHaveBeenCalled();
    });

    it('accepts 11 to 50 distinct identifiers across the fields (issues #192, #222)', () => {
      for (const count of [10, 11, 50]) {
        const parsed = fetchFulltextTool.input.safeParse({
          pmcids: Array.from({ length: count - 6 }, (_, i) => `PMC${i + 1}`),
          pmids: ['11', '12', '13'],
          dois: ['10.1/a', '10.1/b', '10.1/c'],
        });
        expect(parsed.success, String(count)).toBe(true);
      }
    });

    it('counts every spelling one field accepts for an identifier once (issues #192, #222)', () => {
      // 22 elements, 10 identifiers: PMC IDs in any prefix case or zero-padded,
      // zero-padded PMIDs, and DOIs differing only in case each name one.
      const spelled = {
        pmcids: ['PMC1', 'pmc1', '1', 'PMC01', 'PMC2', '2', 'PMC3', 'PMC003', 'PMC4', 'pmc04'],
        pmids: ['11', '011', '12', '0012', '13', '13'],
        dois: ['10.1/A', '10.1/a', '10.1/b', '10.1/B', '10.1/c', '10.1/C'],
      };
      // 40 more PMIDs, each sent twice: 50 identifiers in 46 `pmids` elements.
      const atCeiling = {
        ...spelled,
        pmids: [
          ...spelled.pmids,
          ...Array.from({ length: 20 }, (_, i) => [String(i + 201), `0${i + 201}`]).flat(),
        ],
        dois: [...spelled.dois, ...Array.from({ length: 20 }, (_, i) => `10.2/${i}`)],
      };
      expect(atCeiling.pmids).toHaveLength(46);
      expect(fetchFulltextTool.input.safeParse(atCeiling).success).toBe(true);

      const oneMore = fetchFulltextTool.input.safeParse({
        ...atCeiling,
        pmids: [...atCeiling.pmids, '14', '014'],
      });
      expect(oneMore.success).toBe(false);
      expect(oneMore.error?.issues[0]?.message).toContain('51 distinct identifiers');
    });

    it('counts a DOI once whether sent bare, as a link, or doi:-prefixed (issue #299)', () => {
      const bare = Array.from({ length: 10 }, (_, i) => `10.3/${i}`);
      const atCeiling = {
        pmcids: Array.from({ length: 40 }, (_, i) => `PMC${i + 1}`),
        dois: [
          ...bare,
          ...bare.map((d) => `https://doi.org/${d}`),
          ...bare.map((d) => `DOI: ${d}`),
        ],
      };
      expect(fetchFulltextTool.input.safeParse(atCeiling).success).toBe(true);

      const oneMore = fetchFulltextTool.input.safeParse({
        ...atCeiling,
        dois: [...atCeiling.dois, 'doi:10.3/x'],
      });
      expect(oneMore.success).toBe(false);
      expect(oneMore.error?.issues[0]?.message).toContain('51 distinct identifiers');
    });

    it('counts the same digits in two fields as two identifiers (issues #192, #222)', () => {
      const parsed = fetchFulltextTool.input.safeParse({
        pmcids: Array.from({ length: 26 }, (_, i) => `PMC${i + 1}`),
        pmids: Array.from({ length: 25 }, (_, i) => String(i + 1)),
      });
      expect(parsed.success).toBe(false);
      expect(parsed.error?.issues[0]?.message).toContain('51 distinct identifiers');
    });

    it('caps each field at 50 elements (issues #192, #222)', () => {
      expect(
        fetchFulltextTool.input.safeParse({ pmcids: Array.from({ length: 50 }, () => 'PMC1') })
          .success,
      ).toBe(true);
      const parsed = fetchFulltextTool.input.safeParse({
        pmcids: Array.from({ length: 51 }, () => 'PMC1'),
      });
      expect(parsed.success).toBe(false);
      expect(parsed.error?.issues.map((i) => i.message)).toEqual([
        'Too big: expected array to have <=50 items',
      ]);
    });

    it('advertises 50 as each id field’s maxItems (issue #222)', () => {
      const schema = z.toJSONSchema(fetchFulltextTool.input, { io: 'input' }) as unknown as {
        properties: Record<'pmcids' | 'pmids' | 'dois', { maxItems?: number; minItems?: number }>;
      };
      for (const field of ['pmcids', 'pmids', 'dois'] as const) {
        expect(schema.properties[field]).toMatchObject({ minItems: 1, maxItems: 50 });
      }
    });

    it('advertises the DOI constraint as a JSON-Schema pattern (issue #120)', () => {
      const schema = z.toJSONSchema(fetchFulltextTool.input, { io: 'input' }) as unknown as {
        properties: { dois: { items: { pattern?: string } } };
      };
      const pattern = schema.properties.dois.items.pattern;

      expect(pattern).toBeTypeOf('string');
      const advertised = new RegExp(pattern as string);
      expect(advertised.test('10.1093/nar/gks1195')).toBe(true);
      expect(advertised.test('10.1002/a,b')).toBe(false);
    });

    it('advertises dois items as the plain DOI pattern, though a link or doi: form also parses (issue #299)', () => {
      const schema = z.toJSONSchema(fetchFulltextTool.input, { io: 'input' }) as unknown as {
        properties: { dois: unknown };
      };
      expect(schema.properties.dois).toStrictEqual({
        type: 'array',
        items: { type: 'string', pattern: '^10\\.[^\\s,]+\\/[^\\s,]+$' },
        minItems: 1,
        maxItems: 50,
        description: expect.stringMatching(/^DOIs to resolve \(e\.g\. \["10\.21203\/rs/),
      });
      expect(
        fetchFulltextTool.input.parse({
          dois: ['doi:10.1093/nar/gks1195', 'https://doi.org/10.1093%2FNAR%2Fgks1195'],
        }).dois,
      ).toEqual(['10.1093/nar/gks1195', '10.1093/NAR/gks1195']);
    });

    it('describes each id field as combinable under the cross-field ceiling and fetch limit (issues #192, #222)', () => {
      const schema = z.toJSONSchema(fetchFulltextTool.input, { io: 'input' }) as unknown as {
        properties: Record<'pmcids' | 'pmids' | 'dois', { description?: string }>;
      };
      for (const field of ['pmcids', 'pmids', 'dois'] as const) {
        const description = schema.properties[field].description ?? '';
        expect(description).not.toContain('exactly one of');
        expect(description).toContain(
          'up to 50 distinct identifiers across the three; the first 10 are fetched per call, the rest returned in `overLimit`',
        );
      }
    });
  });

  describe('buildFulltextDescription (config-aware tiers, issue #65)', () => {
    it('advertises Europe PMC and Unpaywall when both tiers are enabled', () => {
      const d = buildFulltextDescription({ europePmc: true, unpaywall: true });
      expect(d).toContain('Europe PMC');
      expect(d).toContain('Unpaywall');
      expect(d).toContain('ID Converter');
    });

    it('advertises only Europe PMC when Unpaywall is disabled', () => {
      const d = buildFulltextDescription({ europePmc: true, unpaywall: false });
      expect(d).toContain('Europe PMC');
      expect(d).not.toContain('Unpaywall');
    });

    it('advertises only Unpaywall when Europe PMC is disabled', () => {
      const d = buildFulltextDescription({ europePmc: false, unpaywall: true });
      expect(d).toContain('Unpaywall');
      expect(d).not.toContain('Europe PMC');
    });

    it('advertises no fallback when both tiers are disabled', () => {
      const d = buildFulltextDescription({ europePmc: false, unpaywall: false });
      expect(d).not.toContain('Europe PMC');
      expect(d).not.toContain('Unpaywall');
      expect(d).toContain('PubMed Central only');
    });

    it('always names the three input shapes and the ID Converter DOI path', () => {
      for (const tiers of [
        { europePmc: true, unpaywall: true },
        { europePmc: true, unpaywall: false },
        { europePmc: false, unpaywall: true },
        { europePmc: false, unpaywall: false },
      ]) {
        const d = buildFulltextDescription(tiers);
        expect(d).toContain('`pmcids`');
        expect(d).toContain('`pmids`');
        expect(d).toContain('`dois`');
        expect(d).toContain('ID Converter');
      }
    });

    it('invites mixing the three fields under the 50-identifier ceiling and 10-per-call fetch limit (issues #192, #222)', () => {
      const d = buildFulltextDescription({ europePmc: true, unpaywall: true });
      expect(d).not.toContain('exactly one of');
      expect(d).toContain('any mix of the three');
      expect(d).toContain(
        'up to 50 distinct identifiers; the first 10 are fetched per call, the rest returned in `overLimit`',
      );
      expect(d).not.toContain('up to 10 distinct identifiers');
      expect(d).toContain('fetched and returned once');
    });
  });

  describe('declared error surface (issues #168, #319)', () => {
    it('declares the blank-section rejection alone', () => {
      // Every upstream call, the ID Converter routing lookup's included, sits
      // behind a catch that folds the failure into `unavailable[].triedTiers`, so
      // no service reason can reach the caller. `blank_filter` is raised by the
      // handler itself, before any upstream request. (#186)
      expect(fetchFulltextTool.errors?.map((entry) => entry.reason)).toEqual(['blank_filter']);
    });
  });

  describe('a failed routing lookup (issue #319)', () => {
    /** What the routing lookup throws once NCBI answered HTTP 503 on every attempt. */
    const LOOKUP_FAILURE = serviceUnavailable('NCBI returned HTTP 503. (failed after 4 attempts)', {
      reason: 'ncbi_unreachable',
      attempts: 4,
    });

    /** Every log call, at any level, reporting a failed routing lookup. */
    const lookupFailureLogs = (ctx: ReturnType<typeof createMockContext>) =>
      (ctx.log as MockContextLogger).calls.filter((entry) =>
        entry.msg.startsWith('ID Converter routing lookup failed'),
      );

    /**
     * Records whose most specific signal comes from a tier after the routing
     * lookup, each arranged with the tiers that report it, and the records the
     * lookup returns when it answers.
     */
    const SHAPES = {
      'a PMID no upstream has': {
        answer: [],
        arrange: () => {
          withEpmc();
          withUnpaywall();
          mockEpmcSearch.mockResolvedValue({ hits: [], hitCount: 0 });
          mockEFetchBy({ pubmedDois: {} });
        },
      },
      'a PMID whose record carries no DOI': {
        answer: [{ 'requested-id': '42', pmid: '42' }],
        arrange: () => {
          withUnpaywall();
          mockEFetchBy({ pubmedDois: {} });
        },
      },
      'a record with no body': {
        answer: [{ 'requested-id': '42', pmid: '42' }],
        arrange: () => {
          withEpmc();
          mockEpmcSearch.mockResolvedValue({
            hits: [
              { id: '42', source: 'MED', pmid: '42', pmcid: 'PMC42', doi: '10.1/x', ...OA_PMC42 },
            ],
            hitCount: 1,
          });
          mockEpmcFullTextXml.mockResolvedValue({
            kind: 'found',
            xml: '<article/>',
            epmcId: 'PMC42',
            source: 'MED',
          });
          mockEpmcParseFullTextXml.mockReturnValue({ article: [{ front: [] }] });
          mockParsePmcArticle.mockReturnValue({
            pmcId: 'PMC42',
            pmcUrl: 'https://pmc.ncbi.nlm.nih.gov/articles/PMC42/',
            title: 'Front matter only',
            sections: [],
          });
        },
      },
    } as const;

    it.each([
      ['a PMID no upstream has', 'not-found', 'answers'],
      ['a PMID no upstream has', 'not-found', 'fails'],
      ['a PMID whose record carries no DOI', 'no-doi', 'answers'],
      ['a PMID whose record carries no DOI', 'no-doi', 'fails'],
      ['a record with no body', 'no-body', 'answers'],
      ['a record with no body', 'no-body', 'fails'],
    ] as const)('%s reports %s when its routing lookup %s', async (shape, reason, lookup) => {
      const { answer, arrange } = SHAPES[shape];
      arrange();
      if (lookup === 'answers') mockIdConvert.mockResolvedValue(answer);
      else mockIdConvert.mockRejectedValue(LOOKUP_FAILURE);

      const ctx = createMockContext({ errors: fetchFulltextTool.errors });
      const result = await fetchFulltextTool.handler(
        fetchFulltextTool.input.parse({ pmids: ['42'] }),
        ctx,
      );
      const text = textBlocks(fetchFulltextTool.format!(result))
        .map((block) => block.text)
        .join('\n');

      const [entry] = result.unavailable ?? [];
      expect(entry?.reason).toBe(reason);
      expect(entry?.triedTiers[0]).toEqual(
        lookup === 'fails'
          ? {
              tier: 'pmc',
              outcome: 'service-error',
              detail:
                'ID Converter lookup failed: NCBI returned HTTP 503. (failed after 4 attempts)',
            }
          : expect.objectContaining({ tier: 'pmc', outcome: 'not-attempted' }),
      );
      expect(text).toContain(`- [pmid] 42 — ${reason}`);
      if (lookup === 'fails') {
        expect(text).toContain(
          'chain: pmc:service-error (ID Converter lookup failed: NCBI returned HTTP 503. (failed after 4 attempts)) → europepmc:',
        );
      }
    });

    it('logs one warning for the lookup that failed, naming its id type and id count', async () => {
      // The PMID lookup fails; the DOI lookup answers with no record.
      mockIdConvert.mockImplementation(async (_ids: string[], idType: string) => {
        if (idType === 'pmid') throw LOOKUP_FAILURE;
        return [];
      });

      const ctx = createMockContext({ errors: fetchFulltextTool.errors });
      await fetchFulltextTool.handler(
        fetchFulltextTool.input.parse({ pmids: ['42', '43'], dois: ['10.1/x'] }),
        ctx,
      );

      expect(lookupFailureLogs(ctx)).toEqual([
        {
          level: 'warning',
          msg: 'ID Converter routing lookup failed; its ids go on to the fallback tiers',
          data: {
            idType: 'pmid',
            idCount: 2,
            error: 'ID Converter lookup failed: NCBI returned HTTP 503. (failed after 4 attempts)',
          },
        },
      ]);
    });

    it.each(['pmids', 'dois'] as const)(
      'rethrows the caller’s cancellation during the %s lookup when no tier can run after it, logging no lookup failure',
      async (field) => {
        const started = Promise.withResolvers<void>();
        // The lookup answers only by rejecting with the caller's reason once it aborts.
        mockIdConvert.mockImplementation(
          (_ids: string[], _idType: string, { signal }: { signal: AbortSignal }) =>
            new Promise((_resolve, reject) => {
              signal.addEventListener('abort', () => reject(signal.reason), { once: true });
              started.resolve();
            }),
        );
        const controller = new AbortController();
        const reason = new DOMException('The client went away', 'AbortError');
        const ctx = createMockContext({
          errors: fetchFulltextTool.errors,
          signal: controller.signal,
        });

        // No PMC ID in the call and no fallback tier configured: no step after the
        // lookup checks the signal, so only the lookup's own rethrow ends the call.
        const call = fetchFulltextTool.handler(
          fetchFulltextTool.input.parse({ [field]: [field === 'pmids' ? '42' : '10.1/x'] }),
          ctx,
        );
        await started.promise;
        controller.abort(reason);

        await expect(call).rejects.toBe(reason);
        expect(lookupFailureLogs(ctx)).toEqual([]);
        expect(mockIdConvert).toHaveBeenCalledTimes(1);
        expect(mockEFetch).not.toHaveBeenCalled();
      },
    );
  });

  describe('PMC path (existing behavior)', () => {
    it('fetches by PMC IDs and tags articles with viaSource=pmc', async () => {
      mockParsePmcArticle.mockReturnValue({
        pmcId: 'PMC1234567',
        pmcUrl: 'https://pmc.ncbi.nlm.nih.gov/articles/PMC1234567/',
        title: 'Full Text Article',
        sections: [{ title: 'Introduction', text: 'Body text.' }],
      });
      mockEFetch.mockResolvedValue([{ 'pmc-articleset': [{ article: [] }] }]);

      const ctx = createMockContext({ errors: fetchFulltextTool.errors });
      const input = fetchFulltextTool.input.parse({ pmcids: ['PMC1234567'] });
      const result = await fetchFulltextTool.handler(input, ctx);

      expect(mockEFetch).toHaveBeenCalledWith(
        { db: 'pmc', id: '1234567', retmode: 'xml' },
        expect.objectContaining({
          retmode: 'xml',
          useOrderedParser: true,
          usePost: false,
          signal: expect.any(AbortSignal),
        }),
      );
      expect(result.totalReturned).toBe(1);
      const first = result.articles[0];
      expect(first?.source).toBe('pmc');
      if (first?.source === 'pmc') {
        expect(first.viaSource).toBe('pmc');
        expect(first.pmcId).toBe('PMC1234567');
        expect(first.title).toBe('Full Text Article');
      }
    });

    it('carries the JATS electronic article locator through to structuredContent (issue #121)', async () => {
      mockParsePmcArticle.mockReturnValue({
        pmcId: 'PMC11711121',
        pmcUrl: 'https://pmc.ncbi.nlm.nih.gov/articles/PMC11711121/',
        title: 'Article Number Only',
        journal: { title: 'The Plant Genome', volume: '18', issue: '1', elocationId: 'e20542' },
        sections: [{ title: 'Introduction', text: 'Body text.' }],
      });
      mockEFetch.mockResolvedValue([{ 'pmc-articleset': [{ article: [] }] }]);

      const ctx = createMockContext({ errors: fetchFulltextTool.errors });
      const input = fetchFulltextTool.input.parse({ pmcids: ['PMC11711121'] });
      const result = await fetchFulltextTool.handler(input, ctx);

      const first = result.articles[0];
      expect(first?.source).toBe('pmc');
      if (first?.source === 'pmc') {
        expect(first.journal?.elocationId).toBe('e20542');
        expect(first.journal?.pages).toBeUndefined();
      }
    });

    it('falls through to next tier when PMC EFetch returns a malformed payload', async () => {
      // The chain's contract is graceful fallback — a malformed PMC response
      // gets stamped as pmc:service-error and downstream tiers still run.
      mockEFetch.mockResolvedValue([]);

      const ctx = createMockContext({ errors: fetchFulltextTool.errors });
      const input = fetchFulltextTool.input.parse({ pmcids: ['PMC1'] });
      const result = await fetchFulltextTool.handler(input, ctx);

      expect(result.totalReturned).toBe(0);
      expect(result.unavailable).toEqual([
        {
          id: 'PMC1',
          idType: 'pmcid',
          reason: 'service-error',
          triedTiers: [
            {
              tier: 'pmc',
              outcome: 'service-error',
              detail: 'PMC EFetch response missing pmc-articleset wrapper',
            },
            { tier: 'europepmc', outcome: 'not-attempted', detail: 'EUROPEPMC_ENABLED=false' },
            { tier: 'unpaywall', outcome: 'not-attempted', detail: 'UNPAYWALL_EMAIL is not set' },
          ],
          unqueriedTiers: ['europepmc', 'unpaywall'],
        },
      ]);
    });

    it('routes pmcids batch to fallback tiers when PMC EFetch throws', async () => {
      mockEFetch.mockRejectedValue(new Error('NCBI 503'));

      const ctx = createMockContext({ errors: fetchFulltextTool.errors });
      const input = fetchFulltextTool.input.parse({ pmcids: ['PMC1', 'PMC2'] });
      const result = await fetchFulltextTool.handler(input, ctx);

      expect(result.totalReturned).toBe(0);
      expect(result.unavailable).toEqual([
        {
          id: 'PMC1',
          idType: 'pmcid',
          reason: 'service-error',
          triedTiers: [
            { tier: 'pmc', outcome: 'service-error', detail: 'NCBI 503' },
            { tier: 'europepmc', outcome: 'not-attempted', detail: 'EUROPEPMC_ENABLED=false' },
            { tier: 'unpaywall', outcome: 'not-attempted', detail: 'UNPAYWALL_EMAIL is not set' },
          ],
          unqueriedTiers: ['europepmc', 'unpaywall'],
        },
        {
          id: 'PMC2',
          idType: 'pmcid',
          reason: 'service-error',
          triedTiers: [
            { tier: 'pmc', outcome: 'service-error', detail: 'NCBI 503' },
            { tier: 'europepmc', outcome: 'not-attempted', detail: 'EUROPEPMC_ENABLED=false' },
            { tier: 'unpaywall', outcome: 'not-attempted', detail: 'UNPAYWALL_EMAIL is not set' },
          ],
          unqueriedTiers: ['europepmc', 'unpaywall'],
        },
      ]);
    });

    it('reports unavailable PMC IDs when the chain finds nothing', async () => {
      mockEFetch.mockResolvedValue([{ 'pmc-articleset': [] }]);

      const ctx = createMockContext({ errors: fetchFulltextTool.errors });
      const input = fetchFulltextTool.input.parse({ pmcids: ['PMC9999999'] });
      const result = await fetchFulltextTool.handler(input, ctx);

      expect(result.totalReturned).toBe(0);
      expect(result.articles).toEqual([]);
      // PMC's miss is the only signal any tier reported, so it is the reason;
      // `unqueriedTiers` carries the fact that the search was cut short (#110).
      expect(result.unavailable).toEqual([
        {
          id: 'PMC9999999',
          idType: 'pmcid',
          reason: 'not-found',
          triedTiers: [
            { tier: 'pmc', outcome: 'miss' },
            { tier: 'europepmc', outcome: 'not-attempted', detail: 'EUROPEPMC_ENABLED=false' },
            { tier: 'unpaywall', outcome: 'not-attempted', detail: 'UNPAYWALL_EMAIL is not set' },
          ],
          unqueriedTiers: ['europepmc', 'unpaywall'],
        },
      ]);
    });

    it('normalizes direct PMC IDs and uses POST for large batches', async () => {
      mockParsePmcArticle.mockReturnValue({
        pmcId: 'PMC111',
        pmcUrl: 'https://pmc.ncbi.nlm.nih.gov/articles/PMC111/',
        title: 'Direct PMC Article',
        sections: [{ title: 'Introduction', text: 'Body.' }],
      });
      mockEFetch.mockResolvedValue([{ 'pmc-articleset': [{ article: [] }] }]);

      const ctx = createMockContext({ errors: fetchFulltextTool.errors });
      const input = fetchFulltextTool.input.parse({
        pmcids: ['PMC111', '222', '333', '444', '555', '666'],
      });
      const result = await fetchFulltextTool.handler(input, ctx);

      expect(mockEFetch).toHaveBeenCalledWith(
        { db: 'pmc', id: '111,222,333,444,555,666', retmode: 'xml' },
        expect.objectContaining({
          retmode: 'xml',
          useOrderedParser: true,
          usePost: true,
          signal: expect.any(AbortSignal),
        }),
      );
      const expectedPmcMissChain = [
        { tier: 'pmc', outcome: 'miss' },
        { tier: 'europepmc', outcome: 'not-attempted', detail: 'EUROPEPMC_ENABLED=false' },
        { tier: 'unpaywall', outcome: 'not-attempted', detail: 'UNPAYWALL_EMAIL is not set' },
      ];
      const expectedUnqueried = ['europepmc', 'unpaywall'];
      expect(result.unavailable).toEqual(
        ['PMC222', 'PMC333', 'PMC444', 'PMC555', 'PMC666'].map((id) => ({
          id,
          idType: 'pmcid',
          reason: 'not-found',
          triedTiers: expectedPmcMissChain,
          unqueriedTiers: expectedUnqueried,
        })),
      );
    });
  });

  describe('pmids → resolution chain', () => {
    it('resolves PMIDs via idConvert and applies section/reference filtering', async () => {
      mockIdConvert.mockResolvedValue([
        { 'requested-id': '12345', pmid: '12345', pmcid: 'PMC777' },
        { 'requested-id': '99999', pmid: '99999' },
      ]);
      mockParsePmcArticle.mockReturnValue({
        pmcId: 'PMC777',
        pmcUrl: 'https://pmc.ncbi.nlm.nih.gov/articles/PMC777/',
        pmid: '12345',
        title: 'Resolved Article',
        sections: [
          { title: 'Introduction', text: 'Intro text.' },
          { title: 'Methods', text: 'Methods text.' },
        ],
        references: [{ label: '1', citation: 'Reference one' }],
      });
      mockEFetch.mockResolvedValue([{ 'pmc-articleset': [{ article: [] }] }]);

      const ctx = createMockContext({ errors: fetchFulltextTool.errors });
      const input = fetchFulltextTool.input.parse({
        pmids: ['12345', '99999'],
        sections: ['intro'],
        maxSections: 1,
      });
      const result = await fetchFulltextTool.handler(input, ctx);

      expect(result.unavailable).toEqual([
        {
          id: '99999',
          idType: 'pmid',
          // PubMed carries no DOI for this PMID, so Unpaywall could not have
          // served it either way — a settled answer, not a skipped tier. Only
          // Europe PMC was skipped for configuration.
          reason: 'no-doi',
          triedTiers: [
            { tier: 'pmc', outcome: 'not-attempted', detail: 'PMID has no PMC counterpart' },
            { tier: 'europepmc', outcome: 'not-attempted', detail: 'EUROPEPMC_ENABLED=false' },
            { tier: 'unpaywall', outcome: 'no-doi' },
          ],
          unqueriedTiers: ['europepmc'],
        },
      ]);
      const pmc = result.articles[0];
      expect(pmc?.source).toBe('pmc');
      if (pmc?.source === 'pmc') {
        expect(pmc.viaSource).toBe('pmc');
        expect(pmc.sections).toEqual([{ title: 'Introduction', text: 'Intro text.' }]);
        expect(pmc.references).toBeUndefined();
      }
    });

    it('returns empty when no PMIDs resolve and all fallbacks are disabled', async () => {
      mockIdConvert.mockResolvedValue([{ 'requested-id': '99999', pmid: '99999' }]);
      const ctx = createMockContext({ errors: fetchFulltextTool.errors });
      const input = fetchFulltextTool.input.parse({ pmids: ['99999'] });
      const result = await fetchFulltextTool.handler(input, ctx);

      expect(result.totalReturned).toBe(0);
      expect(result.unavailable).toEqual([
        {
          id: '99999',
          idType: 'pmid',
          // PubMed carries no DOI for this PMID, so Unpaywall could not have
          // served it either way — a settled answer, not a skipped tier. Only
          // Europe PMC was skipped for configuration.
          reason: 'no-doi',
          triedTiers: [
            { tier: 'pmc', outcome: 'not-attempted', detail: 'PMID has no PMC counterpart' },
            { tier: 'europepmc', outcome: 'not-attempted', detail: 'EUROPEPMC_ENABLED=false' },
            { tier: 'unpaywall', outcome: 'no-doi' },
          ],
          unqueriedTiers: ['europepmc'],
        },
      ]);
    });
  });

  describe('Europe PMC fallback (issue #52)', () => {
    function withEpmcMock() {
      mockGetEpmcService.mockReturnValue({
        search: mockEpmcSearch,
        fullTextXml: mockEpmcFullTextXml,
        parseFullTextXml: mockEpmcParseFullTextXml,
      });
    }

    it('recovers a PMID via Europe PMC fullTextXML when PMC misses it', async () => {
      // PMID had no PMC counterpart per the ID Converter, but the same article
      // surfaces in EPMC under SRC:MED as an open-access record whose
      // `fullTextIdList` names its PMC ID, so the chain requests the JATS under it.
      withEpmcMock();
      mockIdConvert.mockResolvedValue([{ 'requested-id': '42', pmid: '42' }]);
      mockEpmcSearch.mockResolvedValue({
        hits: [
          {
            id: '42',
            source: 'MED',
            pmid: '42',
            pmcid: 'PMC42',
            doi: '10.1/x',
            isOpenAccess: 'Y',
            fullTextIdList: { fullTextId: ['PMC42'] },
          },
        ],
        hitCount: 1,
        cursorMark: '*',
      });
      mockEpmcFullTextXml.mockResolvedValue({
        kind: 'found',
        xml: '<article/>',
        epmcId: 'PMC42',
        source: 'MED',
      });
      mockEpmcParseFullTextXml.mockReturnValue({ article: [{ body: [] }] });
      mockParsePmcArticle.mockReturnValue({
        pmcId: 'PMC42',
        pmcUrl: 'https://pmc.ncbi.nlm.nih.gov/articles/PMC42/',
        title: 'EPMC-served article',
        sections: [{ title: 'Background', text: 'Body' }],
      });

      const ctx = createMockContext({ errors: fetchFulltextTool.errors });
      const input = fetchFulltextTool.input.parse({ pmids: ['42'] });
      const result = await fetchFulltextTool.handler(input, ctx);

      expect(mockEpmcFullTextXml).toHaveBeenCalledWith(
        'PMC42',
        'MED',
        expect.any(AbortSignal),
        ANY_DEADLINE,
      );
      expect(result.totalReturned).toBe(1);
      const article = result.articles[0];
      expect(article?.source).toBe('pmc');
      if (article?.source === 'pmc') {
        expect(article.viaSource).toBe('europepmc');
        expect(article.epmcId).toBe('42');
        expect(article.epmcSource).toBe('MED');
        expect(article.pmid).toBe('42');
        expect(article.pmcId).toBe('PMC42');
      }
      expect(result.unavailable).toBeUndefined();
    });

    it('skips fullTextXML for a preprint hit Europe PMC does not mark open access', async () => {
      withEpmcMock();
      mockGetUnpaywallService.mockReturnValue({
        resolve: mockUnpaywallResolve,
        fetchContent: mockUnpaywallFetchContent,
      });
      mockIdConvert.mockResolvedValue([
        { 'requested-id': '10.21203/x', errmsg: 'Identifier not found in PMC' },
      ]);
      // Europe PMC lists a full-text id on some records outside its open-access
      // subset, and fullTextXML answers those with HTTP 500: the id alone is not
      // enough to request it.
      mockEpmcSearch.mockResolvedValue({
        hits: [
          {
            id: 'PPR42',
            source: 'PPR',
            doi: '10.21203/x',
            isOpenAccess: 'N',
            inEPMC: 'Y',
            fullTextIdList: { fullTextId: ['PPR42'] },
          },
        ],
        hitCount: 1,
        cursorMark: '*',
      });
      mockUnpaywallResolve.mockResolvedValue({ kind: 'no-oa', reason: 'no oa' });

      const ctx = createMockContext({ errors: fetchFulltextTool.errors });
      const input = fetchFulltextTool.input.parse({ dois: ['10.21203/x'] });
      const result = await fetchFulltextTool.handler(input, ctx);

      expect(mockEpmcFullTextXml).not.toHaveBeenCalled();
      expect(result.totalReturned).toBe(0);
      expect(result.unavailable).toEqual([
        {
          id: '10.21203/x',
          idType: 'doi',
          reason: 'no-oa',
          triedTiers: [
            { tier: 'pmc', outcome: 'not-attempted', detail: 'DOI has no PMC counterpart' },
            {
              tier: 'europepmc',
              outcome: 'no-fulltext',
              detail:
                'EPMC does not mark this record open access; fullTextXML covers its open-access subset only',
            },
            { tier: 'unpaywall', outcome: 'no-oa', detail: 'no oa' },
          ],
        },
      ]);
    });

    it('requests an open-access preprint under its full-text id and returns it with no pmcId (#267)', async () => {
      withEpmcMock();
      mockIdConvert.mockResolvedValue([
        { 'requested-id': '10.21203/rs.3.rs-11130366/v1', errmsg: 'Identifier not found in PMC' },
      ]);
      // PPR1325930 as Europe PMC's `core` search returns it: open access, not
      // in PMC, no PMCID, keyed in `fullTextIdList` by its own accession.
      mockEpmcSearch.mockResolvedValue({
        hits: [
          {
            id: 'PPR1325930',
            source: 'PPR',
            doi: '10.21203/rs.3.rs-11130366/v1',
            isOpenAccess: 'Y',
            inPMC: 'N',
            inEPMC: 'Y',
            fullTextIdList: { fullTextId: ['PPR1325930'] },
          },
        ],
        hitCount: 1,
        cursorMark: '*',
      });
      mockEpmcFullTextXml.mockResolvedValue({
        kind: 'found',
        xml: '<article/>',
        epmcId: 'PPR1325930',
        source: 'PPR',
      });
      mockEpmcParseFullTextXml.mockReturnValue({ article: [{ body: [] }] });
      // The parser reads no PMCID from a preprint's JATS and returns empty strings.
      mockParsePmcArticle.mockReturnValue({
        pmcId: '',
        pmcUrl: 'https://pmc.ncbi.nlm.nih.gov/articles//',
        title: 'A preprint Europe PMC serves',
        sections: [{ title: 'Introduction', text: 'Body.' }],
      });

      const result = await runToolContract(fetchFulltextTool, {
        dois: ['10.21203/rs.3.rs-11130366/v1'],
      });

      expect(mockEpmcFullTextXml).toHaveBeenCalledWith(
        'PPR1325930',
        'PPR',
        expect.any(AbortSignal),
        ANY_DEADLINE,
      );
      const parsed = fetchFulltextTool.output.parse(result.structuredContent);
      expect(parsed.totalReturned).toBe(1);
      expect(parsed.unavailable).toBeUndefined();
      const article = parsed.articles[0];
      expect(article).toMatchObject({
        source: 'pmc',
        viaSource: 'europepmc',
        epmcId: 'PPR1325930',
        epmcSource: 'PPR',
        doi: '10.21203/rs.3.rs-11130366/v1',
      });
      expect(article && 'pmcId' in article).toBe(false);
      expect(article && 'pmcUrl' in article).toBe(false);
      const text = textBlocks(result.content)
        .map((b) => b.text)
        .join('\n');
      // The whole identifier block: no PMCID or PMC link line between its lines.
      expect(readCommonMark(text).split('\n\n')).toContain(
        [
          '⟨strong⟩Source:⟨/strong⟩ Europe PMC (structured JATS, source: PPR)',
          '⟨strong⟩EPMC ID:⟨/strong⟩ PPR1325930 (PPR)',
          '⟨strong⟩DOI:⟨/strong⟩ 10.21203/rs.3.rs-11130366/v1',
        ].join('\n'),
      );
    });

    it('makes no fullTextXML request for a PMC-backed hit Europe PMC does not mark open access (#267)', async () => {
      withEpmcMock();
      mockIdConvert.mockResolvedValue([{ 'requested-id': '42684012', pmid: '42684012' }]);
      mockEpmcSearch.mockResolvedValue({
        hits: [
          {
            id: '42684012',
            source: 'MED',
            pmid: '42684012',
            pmcid: 'PMC13536919',
            doi: '10.1016/x',
            isOpenAccess: 'N',
            inPMC: 'Y',
            inEPMC: 'Y',
            fullTextIdList: { fullTextId: ['PMC13536919'] },
          },
        ],
        hitCount: 1,
        cursorMark: '*',
      });

      const ctx = createMockContext({ errors: fetchFulltextTool.errors });
      const input = fetchFulltextTool.input.parse({ pmids: ['42684012'] });
      const result = await fetchFulltextTool.handler(input, ctx);

      expect(mockEpmcFullTextXml).not.toHaveBeenCalled();
      expect(result.unavailable).toEqual([
        {
          id: '42684012',
          idType: 'pmid',
          reason: 'no-epmc-fulltext',
          triedTiers: [
            { tier: 'pmc', outcome: 'not-attempted', detail: 'PMID has no PMC counterpart' },
            {
              tier: 'europepmc',
              outcome: 'no-fulltext',
              detail:
                'EPMC does not mark this record open access; fullTextXML covers its open-access subset only',
            },
            { tier: 'unpaywall', outcome: 'not-attempted', detail: 'UNPAYWALL_EMAIL is not set' },
          ],
          unqueriedTiers: ['unpaywall'],
        },
      ]);
    });

    it('makes no fullTextXML request for an open-access hit that lists no full-text id', async () => {
      withEpmcMock();
      mockIdConvert.mockResolvedValue([{ 'requested-id': '42', pmid: '42' }]);
      mockEpmcSearch.mockResolvedValue({
        hits: [{ id: '42', source: 'MED', pmid: '42', pmcid: 'PMC42', isOpenAccess: 'Y' }],
        hitCount: 1,
        cursorMark: '*',
      });

      const ctx = createMockContext({ errors: fetchFulltextTool.errors });
      const input = fetchFulltextTool.input.parse({ pmids: ['42'] });
      const result = await fetchFulltextTool.handler(input, ctx);

      expect(mockEpmcFullTextXml).not.toHaveBeenCalled();
      expect(result.unavailable?.[0]?.triedTiers).toContainEqual({
        tier: 'europepmc',
        outcome: 'no-fulltext',
        detail: 'EPMC lists no full-text id for this open-access record',
      });
    });

    it('removes EPMC-recovered PMCIDs from the unavailable list', async () => {
      withEpmcMock();
      mockEpmcSearch.mockResolvedValue({
        hits: [
          {
            id: 'PMC9999',
            source: 'PMC',
            pmcid: 'PMC9999',
            doi: '10.1/x',
            ...openAccess('PMC9999'),
          },
        ],
        hitCount: 1,
        cursorMark: '*',
      });
      mockEpmcFullTextXml.mockResolvedValue({
        kind: 'found',
        xml: '<article/>',
        epmcId: 'PMC9999',
        source: 'PMC',
      });
      mockEpmcParseFullTextXml.mockReturnValue({ article: [{ body: [] }] });
      mockParsePmcArticle.mockReturnValue({
        pmcId: 'PMC9999',
        pmcUrl: 'https://pmc.ncbi.nlm.nih.gov/articles/PMC9999/',
        title: 'EPMC-served PMC article',
        sections: [{ title: 'Introduction', text: 'Body.' }],
      });
      mockEFetch.mockResolvedValue([{ 'pmc-articleset': [] }]);

      const ctx = createMockContext({ errors: fetchFulltextTool.errors });
      const input = fetchFulltextTool.input.parse({ pmcids: ['PMC9999'] });
      const result = await fetchFulltextTool.handler(input, ctx);

      expect(result.totalReturned).toBe(1);
      expect(result.articles[0]?.source).toBe('pmc');
      if (result.articles[0]?.source === 'pmc') {
        expect(result.articles[0].viaSource).toBe('europepmc');
      }
      expect(result.unavailable).toBeUndefined();
    });

    it('falls through to Unpaywall when EPMC has no full text for the record', async () => {
      withEpmcMock();
      mockGetUnpaywallService.mockReturnValue({
        resolve: mockUnpaywallResolve,
        fetchContent: mockUnpaywallFetchContent,
      });
      mockIdConvert.mockResolvedValue([{ 'requested-id': '42', pmid: '42' }]);
      mockEFetchBy({ pubmedDois: { '42': '10.1000/example' } });
      mockEpmcSearch.mockResolvedValue({
        hits: [{ id: 'PPR42', source: 'PPR', pmid: '42', doi: '10.1000/example' }],
        hitCount: 1,
        cursorMark: '*',
      });
      mockEpmcFullTextXml.mockResolvedValue({ kind: 'not-available', reason: 'no XML' });
      mockUnpaywallResolve.mockResolvedValue({
        kind: 'found',
        location: { url: 'https://repo.example.org/paper', license: 'cc-by' },
      });
      mockUnpaywallFetchContent.mockResolvedValue({
        kind: 'html',
        fetchedUrl: 'https://repo.example.org/paper',
        body: '<html><body>Body</body></html>',
      });
      mockHtmlExtract.mockResolvedValue({ title: 'A paper', content: 'Body content' });

      const ctx = createMockContext({ errors: fetchFulltextTool.errors });
      const input = fetchFulltextTool.input.parse({ pmids: ['42'] });
      const result = await fetchFulltextTool.handler(input, ctx);

      expect(result.totalReturned).toBe(1);
      const article = result.articles[0];
      expect(article?.source).toBe('unpaywall');
      if (article?.source === 'unpaywall') {
        expect(article.viaSource).toBe('unpaywall');
        expect(article.pmid).toBe('42');
        expect(article.doi).toBe('10.1000/example');
      }
    });

    it('continues chain when EPMC search throws', async () => {
      withEpmcMock();
      mockGetUnpaywallService.mockReturnValue({
        resolve: mockUnpaywallResolve,
        fetchContent: mockUnpaywallFetchContent,
      });
      mockIdConvert.mockResolvedValue([{ 'requested-id': '42', pmid: '42' }]);
      mockEFetchBy({ pubmedDois: { '42': '10.1000/example' } });
      mockEpmcSearch.mockRejectedValue(new Error('EPMC 503'));
      mockUnpaywallResolve.mockResolvedValue({
        kind: 'found',
        location: { url: 'https://repo.example.org/paper' },
      });
      mockUnpaywallFetchContent.mockResolvedValue({
        kind: 'html',
        fetchedUrl: 'https://repo.example.org/paper',
        body: '<html><body>Body</body></html>',
      });
      mockHtmlExtract.mockResolvedValue({ content: 'Body content' });

      const ctx = createMockContext({ errors: fetchFulltextTool.errors });
      const input = fetchFulltextTool.input.parse({ pmids: ['42'] });
      const result = await fetchFulltextTool.handler(input, ctx);

      expect(result.totalReturned).toBe(1);
      expect(result.articles[0]?.source).toBe('unpaywall');
    });

    it('recovers a pmid via EPMC when PMC EFetch misses the converter-resolved PMCID', async () => {
      // Regression: PMID had a PMCID per the ID Converter (so it went into the
      // PMC EFetch batch), but PMC didn't return the article. The chain must
      // route this pmid into the EPMC stage with its known doi hint preserved.
      withEpmcMock();
      mockGetUnpaywallService.mockReturnValue({
        resolve: mockUnpaywallResolve,
        fetchContent: mockUnpaywallFetchContent,
      });
      mockIdConvert.mockResolvedValue([
        { 'requested-id': '42', pmid: '42', pmcid: 'PMC42', doi: '10.1/x' },
      ]);
      // PMC EFetch returns no articles so the converter-resolved PMCID misses.
      mockEFetch.mockResolvedValue([{ 'pmc-articleset': [] }]);
      mockEpmcSearch.mockResolvedValue({
        hits: [{ id: '42', source: 'MED', pmid: '42', pmcid: 'PMC42', doi: '10.1/x', ...OA_PMC42 }],
        hitCount: 1,
        cursorMark: '*',
      });
      mockEpmcFullTextXml.mockResolvedValue({
        kind: 'found',
        xml: '<article/>',
        epmcId: 'PMC42',
        source: 'MED',
      });
      mockEpmcParseFullTextXml.mockReturnValue({ article: [{ body: [] }] });
      mockParsePmcArticle.mockReturnValue({
        pmcId: 'PMC42',
        pmcUrl: 'https://pmc.ncbi.nlm.nih.gov/articles/PMC42/',
        title: 'EPMC-recovered article',
        sections: [{ title: 'Introduction', text: 'Body.' }],
      });

      const ctx = createMockContext({ errors: fetchFulltextTool.errors });
      const input = fetchFulltextTool.input.parse({ pmids: ['42'] });
      const result = await fetchFulltextTool.handler(input, ctx);

      expect(mockEpmcSearch).toHaveBeenCalled();
      expect(result.totalReturned).toBe(1);
      const article = result.articles[0];
      expect(article?.source).toBe('pmc');
      if (article?.source === 'pmc') {
        expect(article.viaSource).toBe('europepmc');
        expect(article.pmid).toBe('42');
      }
      expect(result.unavailable).toBeUndefined();
    });

    it('falls all the way to Unpaywall when PMC misses a converter-resolved PMCID and EPMC has no fulltext', async () => {
      withEpmcMock();
      mockGetUnpaywallService.mockReturnValue({
        resolve: mockUnpaywallResolve,
        fetchContent: mockUnpaywallFetchContent,
      });
      mockIdConvert.mockResolvedValue([
        { 'requested-id': '42', pmid: '42', pmcid: 'PMC42', doi: '10.1/x' },
      ]);
      mockEFetch.mockResolvedValue([{ 'pmc-articleset': [] }]);
      mockEpmcSearch.mockResolvedValue({ hits: [], hitCount: 0, cursorMark: '*' });
      mockUnpaywallResolve.mockResolvedValue({
        kind: 'found',
        location: { url: 'https://repo.example.org/paper' },
      });
      mockUnpaywallFetchContent.mockResolvedValue({
        kind: 'html',
        fetchedUrl: 'https://repo.example.org/paper',
        body: '<html><body>Body</body></html>',
      });
      mockHtmlExtract.mockResolvedValue({ content: 'Body content' });

      const ctx = createMockContext({ errors: fetchFulltextTool.errors });
      const input = fetchFulltextTool.input.parse({ pmids: ['42'] });
      const result = await fetchFulltextTool.handler(input, ctx);

      // The DOI hint from idConvert should mean no PubMed metadata round-trip.
      expect(mockEFetch).toHaveBeenCalledTimes(1);
      expect(mockUnpaywallResolve).toHaveBeenCalledWith(
        '10.1/x',
        expect.any(AbortSignal),
        ANY_DEADLINE,
      );
      expect(result.totalReturned).toBe(1);
      const article = result.articles[0];
      expect(article?.source).toBe('unpaywall');
      if (article?.source === 'unpaywall') {
        expect(article.pmid).toBe('42');
        expect(article.doi).toBe('10.1/x');
      }
    });
  });

  describe('unqueried tiers (issue #110)', () => {
    function withEpmcMock() {
      mockGetEpmcService.mockReturnValue({
        search: mockEpmcSearch,
        fullTextXml: mockEpmcFullTextXml,
        parseFullTextXml: mockEpmcParseFullTextXml,
      });
    }

    /** PMC misses, EPMC indexes the record but publishes no JATS, Unpaywall is unconfigured. */
    async function runChainEndingUnconfigured() {
      withEpmcMock();
      mockGetUnpaywallService.mockReturnValue(undefined);
      mockIdConvert.mockResolvedValue([
        { 'requested-id': '40058719', pmid: '40058719', pmcid: 'PMC123', doi: '10.1/x' },
      ]);
      mockEFetchBy({ pmc: [{ 'pmc-articleset': [] }] });
      mockEpmcSearch.mockResolvedValue({
        hits: [
          {
            id: '40058719',
            source: 'MED',
            pmid: '40058719',
            pmcid: 'PMC123',
            doi: '10.1/x',
            ...openAccess('PMC123'),
          },
        ],
        hitCount: 1,
        cursorMark: '*',
      });
      mockEpmcFullTextXml.mockResolvedValue({ kind: 'not-available', reason: 'no XML' });

      const ctx = createMockContext({ errors: fetchFulltextTool.errors });
      const input = fetchFulltextTool.input.parse({ pmids: ['40058719'] });
      return fetchFulltextTool.handler(input, ctx);
    }

    it('keeps the specific content signal as the reason and names the skipped tier separately', async () => {
      const result = await runChainEndingUnconfigured();

      expect(result.totalReturned).toBe(0);
      const entry = result.unavailable?.[0];
      // The EPMC signal is the most specific thing any tier actually reported,
      // so it stays the reason; the incompleteness rides alongside it.
      expect(entry?.reason).toBe('no-epmc-fulltext');
      expect(entry?.unqueriedTiers).toEqual(['unpaywall']);
      expect(entry?.id).toBe('40058719');
      expect(entry?.idType).toBe('pmid');
      expect(entry?.triedTiers.map((t) => `${t.tier}:${t.outcome}`)).toEqual([
        'pmc:miss',
        'europepmc:no-fulltext',
        'unpaywall:not-attempted',
      ]);
      expect(entry?.triedTiers[2]?.detail).toBe('UNPAYWALL_EMAIL is not set');
    });

    it('omits unqueriedTiers for a tier the id could not have used anyway', async () => {
      // No DOI anywhere, so Unpaywall could not have served this id even if it
      // were configured — a configuration note would send the caller nowhere.
      // Nothing indexed the record either, so absence stays the reason.
      withEpmcMock();
      mockGetUnpaywallService.mockReturnValue(undefined);
      mockIdConvert.mockResolvedValue([{ 'requested-id': '777', pmid: '777' }]);
      mockEFetchBy({ pubmedDois: {} });
      mockEpmcSearch.mockResolvedValue({ hits: [], hitCount: 0, cursorMark: '*' });

      const ctx = createMockContext({ errors: fetchFulltextTool.errors });
      const input = fetchFulltextTool.input.parse({ pmids: ['777'] });
      const result = await fetchFulltextTool.handler(input, ctx);

      const entry = result.unavailable?.[0];
      expect(entry?.reason).toBe('not-found');
      expect(entry?.unqueriedTiers).toBeUndefined();
      expect(entry?.triedTiers.at(-1)).toEqual({ tier: 'unpaywall', outcome: 'no-doi' });
    });

    it('reports a nonexistent id as not-found while still flagging the skipped tier', async () => {
      withEpmcMock();
      mockGetUnpaywallService.mockReturnValue(undefined);
      mockIdConvert.mockResolvedValue([
        { 'requested-id': '40058719', pmid: '40058719', pmcid: 'PMC123', doi: '10.1/x' },
      ]);
      mockEFetchBy({ pmc: [{ 'pmc-articleset': [] }] });
      mockEpmcSearch.mockResolvedValue({ hits: [], hitCount: 0, cursorMark: '*' });

      const ctx = createMockContext({ errors: fetchFulltextTool.errors });
      const input = fetchFulltextTool.input.parse({ pmids: ['40058719'] });
      const result = await fetchFulltextTool.handler(input, ctx);

      const entry = result.unavailable?.[0];
      expect(entry?.reason).toBe('not-found');
      expect(entry?.unqueriedTiers).toEqual(['unpaywall']);
    });

    it('reports a PMID no tier indexes as not-found, not no-doi (issue #110)', async () => {
      // No DOI is known for the id, so Unpaywall answers no-doi — but the record
      // absence Europe PMC reported is the specific signal, and nothing could
      // have served the id, so no tier is listed as unqueried.
      withEpmcMock();
      mockGetUnpaywallService.mockReturnValue(undefined);
      mockIdConvert.mockResolvedValue([{ 'requested-id': '99999999', pmid: '99999999' }]);
      mockEFetchBy({ pmc: [{ 'pmc-articleset': [] }] });
      mockEpmcSearch.mockResolvedValue({ hits: [], hitCount: 0, cursorMark: '*' });

      const ctx = createMockContext({ errors: fetchFulltextTool.errors });
      const input = fetchFulltextTool.input.parse({ pmids: ['99999999'] });
      const result = await fetchFulltextTool.handler(input, ctx);

      const entry = result.unavailable?.[0];
      expect(entry?.triedTiers.at(-1)).toMatchObject({ tier: 'unpaywall', outcome: 'no-doi' });
      expect(entry?.triedTiers.some((t) => t.tier === 'europepmc' && t.outcome === 'miss')).toBe(
        true,
      );
      expect(entry?.reason).toBe('not-found');
      expect(entry?.unqueriedTiers).toBeUndefined();
    });

    it('lists europepmc when EUROPEPMC_ENABLED=false skipped it', async () => {
      mockGetEpmcService.mockReturnValue(undefined);
      mockGetUnpaywallService.mockReturnValue(undefined);
      mockIdConvert.mockResolvedValue([
        { 'requested-id': '40058719', pmid: '40058719', pmcid: 'PMC123', doi: '10.1/x' },
      ]);
      mockEFetchBy({ pmc: [{ 'pmc-articleset': [] }] });

      const ctx = createMockContext({ errors: fetchFulltextTool.errors });
      const input = fetchFulltextTool.input.parse({ pmids: ['40058719'] });
      const result = await fetchFulltextTool.handler(input, ctx);

      const entry = result.unavailable?.[0];
      expect(entry?.reason).toBe('not-found');
      expect(entry?.unqueriedTiers).toEqual(['europepmc', 'unpaywall']);
      expect(entry?.triedTiers.map((t) => `${t.tier}:${t.outcome}`)).toEqual([
        'pmc:miss',
        'europepmc:not-attempted',
        'unpaywall:not-attempted',
      ]);
    });

    it('renders the incomplete search on the content[] surface', async () => {
      const result = await runChainEndingUnconfigured();

      const text = textBlocks(fetchFulltextTool.format!(result))
        .map((b) => b.text)
        .join('\n');
      expect(text).toContain('[pmid] 40058719 — no-epmc-fulltext');
      expect(text).toContain('Not queried: Unpaywall (UNPAYWALL_EMAIL is not set)');
      expect(text).toContain('chain: pmc:miss → europepmc:no-fulltext');
      expect(text).toContain('unpaywall:not-attempted (UNPAYWALL_EMAIL is not set)');
      expect(text).toMatch(/searches are incomplete/i);
      expect(text).not.toContain('tier-unconfigured');
    });

    it('renders the explanation once no matter how many entries carry unqueried tiers', () => {
      const entry = (id: string) => ({
        id,
        idType: 'pmid' as const,
        reason: 'no-epmc-fulltext' as const,
        triedTiers: [
          { tier: 'europepmc' as const, outcome: 'no-fulltext' as const },
          {
            tier: 'unpaywall' as const,
            outcome: 'not-attempted' as const,
            detail: 'UNPAYWALL_EMAIL is not set',
          },
        ],
        unqueriedTiers: ['unpaywall' as const],
      });
      const text =
        textBlocks(
          fetchFulltextTool.format!({
            articles: [],
            totalReturned: 0,
            unavailable: [entry('1'), entry('2')],
          }),
        )[0]?.text ?? '';

      expect(text.match(/Not queried: Unpaywall/g)).toHaveLength(2);
      expect(text.match(/searches are incomplete/gi)).toHaveLength(1);
    });

    it('emits no unqueried-tier prose when every entry was searched completely', () => {
      const text =
        textBlocks(
          fetchFulltextTool.format!({
            articles: [],
            totalReturned: 0,
            unavailable: [
              {
                id: '1',
                idType: 'pmid',
                reason: 'no-oa',
                triedTiers: [{ tier: 'unpaywall', outcome: 'no-oa' }],
              },
            ],
          }),
        )[0]?.text ?? '';

      expect(text).not.toContain('Not queried');
      expect(text).not.toMatch(/searches are incomplete/i);
    });

    it('keeps the reason when the chain ends on an attempted tier', async () => {
      withEpmcMock();
      mockGetUnpaywallService.mockReturnValue({
        resolve: mockUnpaywallResolve,
        fetchContent: mockUnpaywallFetchContent,
      });
      mockIdConvert.mockResolvedValue([
        { 'requested-id': '40058719', pmid: '40058719', pmcid: 'PMC123', doi: '10.1/x' },
      ]);
      mockEFetchBy({ pmc: [{ 'pmc-articleset': [] }] });
      mockEpmcSearch.mockResolvedValue({
        hits: [
          {
            id: '40058719',
            source: 'MED',
            pmid: '40058719',
            pmcid: 'PMC123',
            doi: '10.1/x',
            ...openAccess('PMC123'),
          },
        ],
        hitCount: 1,
        cursorMark: '*',
      });
      mockEpmcFullTextXml.mockResolvedValue({ kind: 'not-available', reason: 'no XML' });
      mockUnpaywallResolve.mockResolvedValue({ kind: 'no-oa', reason: 'no oa' });

      const ctx = createMockContext({ errors: fetchFulltextTool.errors });
      const input = fetchFulltextTool.input.parse({ pmids: ['40058719'] });
      const result = await fetchFulltextTool.handler(input, ctx);

      expect(result.unavailable?.[0]?.reason).toBe('no-oa');
      expect(result.unavailable?.[0]?.triedTiers.at(-1)).toEqual({
        tier: 'unpaywall',
        outcome: 'no-oa',
        detail: 'no oa',
      });
    });

    it('keeps an errored tier as the reason even when the chain ends unconfigured', async () => {
      // A transient upstream failure is the actionable headline; the skipped
      // tier is reported alongside it rather than displacing it.
      withEpmcMock();
      mockGetUnpaywallService.mockReturnValue(undefined);
      mockIdConvert.mockResolvedValue([
        { 'requested-id': '40058719', pmid: '40058719', pmcid: 'PMC123', doi: '10.1/x' },
      ]);
      mockEFetchBy({ pmc: [{ 'pmc-articleset': [] }] });
      mockEpmcSearch.mockRejectedValue(new Error('EPMC 503'));

      const ctx = createMockContext({ errors: fetchFulltextTool.errors });
      const input = fetchFulltextTool.input.parse({ pmids: ['40058719'] });
      const result = await fetchFulltextTool.handler(input, ctx);

      const entry = result.unavailable?.[0];
      expect(entry?.reason).toBe('service-error');
      expect(entry?.unqueriedTiers).toEqual(['unpaywall']);
      expect(entry?.triedTiers.map((t) => `${t.tier}:${t.outcome}`)).toEqual([
        'pmc:miss',
        'europepmc:service-error',
        'unpaywall:not-attempted',
      ]);
    });

    it('advertises unqueriedTiers as optional and no longer declares tier-unconfigured', () => {
      const base = {
        id: '40058719',
        idType: 'pmid',
        reason: 'no-epmc-fulltext',
        triedTiers: [{ tier: 'unpaywall', outcome: 'not-attempted' }],
      };
      const parse = (entry: unknown) =>
        fetchFulltextTool.output.safeParse({
          articles: [],
          totalReturned: 0,
          unavailable: [entry],
        });

      expect(parse(base).success).toBe(true);
      expect(parse({ ...base, unqueriedTiers: ['europepmc', 'unpaywall'] }).success).toBe(true);
      expect(parse({ ...base, unqueriedTiers: ['pmc'] }).success).toBe(false);
      expect(parse({ ...base, reason: 'tier-unconfigured' }).success).toBe(false);
    });
  });

  describe('Unpaywall fallback for pmids (regression)', () => {
    beforeEach(() => {
      mockGetUnpaywallService.mockReturnValue({
        resolve: mockUnpaywallResolve,
        fetchContent: mockUnpaywallFetchContent,
      });
    });

    it('returns no-doi when neither the ID Converter nor PubMed metadata surfaces a DOI', async () => {
      mockIdConvert.mockResolvedValue([{ 'requested-id': '42', pmid: '42' }]);
      mockEFetchBy({ pubmedDois: {} });

      const ctx = createMockContext({ errors: fetchFulltextTool.errors });
      const input = fetchFulltextTool.input.parse({ pmids: ['42'] });
      const result = await fetchFulltextTool.handler(input, ctx);

      expect(result.totalReturned).toBe(0);
      expect(result.unavailable).toEqual([
        {
          id: '42',
          idType: 'pmid',
          reason: 'no-doi',
          triedTiers: [
            { tier: 'pmc', outcome: 'not-attempted', detail: 'PMID has no PMC counterpart' },
            { tier: 'europepmc', outcome: 'not-attempted', detail: 'EUROPEPMC_ENABLED=false' },
            { tier: 'unpaywall', outcome: 'no-doi' },
          ],
          unqueriedTiers: ['europepmc'],
        },
      ]);
      expect(mockUnpaywallResolve).not.toHaveBeenCalled();
    });

    it('sources the DOI from PubMed metadata when ID Converter omits it', async () => {
      mockIdConvert.mockResolvedValue([
        { 'requested-id': '42', pmid: '42', errmsg: 'Identifier not found in PMC' },
      ]);
      mockEFetchBy({ pubmedDois: { '42': '10.1000/example' } });
      mockUnpaywallResolve.mockResolvedValue({
        kind: 'found',
        location: { url: 'https://repo.example.org/paper', license: 'cc-by' },
      });
      mockUnpaywallFetchContent.mockResolvedValue({
        kind: 'html',
        fetchedUrl: 'https://repo.example.org/paper',
        body: '<html><body>hi</body></html>',
      });
      mockHtmlExtract.mockResolvedValue({ title: 'A Paper', content: 'hi' });

      const ctx = createMockContext({ errors: fetchFulltextTool.errors });
      const input = fetchFulltextTool.input.parse({ pmids: ['42'] });
      const result = await fetchFulltextTool.handler(input, ctx);

      expect(mockUnpaywallResolve).toHaveBeenCalledWith(
        '10.1000/example',
        expect.any(AbortSignal),
        ANY_DEADLINE,
      );
      expect(result.totalReturned).toBe(1);
      const article = result.articles[0];
      expect(article?.source).toBe('unpaywall');
      if (article?.source === 'unpaywall') {
        expect(article.viaSource).toBe('unpaywall');
        expect(article.doi).toBe('10.1000/example');
        expect(article.pmid).toBe('42');
      }
    });

    it('returns no-oa when Unpaywall has no open-access copy', async () => {
      mockIdConvert.mockResolvedValue([{ 'requested-id': '42', pmid: '42' }]);
      mockEFetchBy({ pubmedDois: { '42': '10.1000/example' } });
      mockUnpaywallResolve.mockResolvedValue({
        kind: 'no-oa',
        reason: 'No open-access copy indexed',
      });

      const ctx = createMockContext({ errors: fetchFulltextTool.errors });
      const input = fetchFulltextTool.input.parse({ pmids: ['42'] });
      const result = await fetchFulltextTool.handler(input, ctx);

      expect(result.unavailable).toEqual([
        {
          id: '42',
          idType: 'pmid',
          reason: 'no-oa',
          triedTiers: [
            { tier: 'pmc', outcome: 'not-attempted', detail: 'PMID has no PMC counterpart' },
            { tier: 'europepmc', outcome: 'not-attempted', detail: 'EUROPEPMC_ENABLED=false' },
            { tier: 'unpaywall', outcome: 'no-oa', detail: 'No open-access copy indexed' },
          ],
          unqueriedTiers: ['europepmc'],
        },
      ]);
    });

    it('returns service-error when Unpaywall lookup fails', async () => {
      mockIdConvert.mockResolvedValue([{ 'requested-id': '42', pmid: '42' }]);
      mockEFetchBy({ pubmedDois: { '42': '10.1000/example' } });
      mockUnpaywallResolve.mockRejectedValue(new Error('Unpaywall 503'));

      const ctx = createMockContext({ errors: fetchFulltextTool.errors });
      const input = fetchFulltextTool.input.parse({ pmids: ['42'] });
      const result = await fetchFulltextTool.handler(input, ctx);

      expect(mockUnpaywallFetchContent).not.toHaveBeenCalled();
      expect(result.unavailable).toEqual([
        {
          id: '42',
          idType: 'pmid',
          reason: 'service-error',
          triedTiers: [
            { tier: 'pmc', outcome: 'not-attempted', detail: 'PMID has no PMC counterpart' },
            { tier: 'europepmc', outcome: 'not-attempted', detail: 'EUROPEPMC_ENABLED=false' },
            { tier: 'unpaywall', outcome: 'service-error', detail: 'Unpaywall 503' },
          ],
          unqueriedTiers: ['europepmc'],
        },
      ]);
    });

    it('returns fetch-failed when the content download throws', async () => {
      mockIdConvert.mockResolvedValue([{ 'requested-id': '42', pmid: '42' }]);
      mockEFetchBy({ pubmedDois: { '42': '10.1000/example' } });
      mockUnpaywallResolve.mockResolvedValue({
        kind: 'found',
        location: { url: 'https://repo.example.org/paper' },
      });
      mockUnpaywallFetchContent.mockRejectedValue(new Error('HTTP 503'));

      const ctx = createMockContext({ errors: fetchFulltextTool.errors });
      const input = fetchFulltextTool.input.parse({ pmids: ['42'] });
      const result = await fetchFulltextTool.handler(input, ctx);

      expect(result.unavailable).toEqual([
        {
          id: '42',
          idType: 'pmid',
          reason: 'fetch-failed',
          triedTiers: [
            { tier: 'pmc', outcome: 'not-attempted', detail: 'PMID has no PMC counterpart' },
            { tier: 'europepmc', outcome: 'not-attempted', detail: 'EUROPEPMC_ENABLED=false' },
            { tier: 'unpaywall', outcome: 'fetch-failed', detail: 'HTTP 503' },
          ],
          unqueriedTiers: ['europepmc'],
        },
      ]);
    });

    it('returns an unpaywall article with contentFormat=html-markdown when HTML extraction succeeds', async () => {
      mockIdConvert.mockResolvedValue([{ 'requested-id': '42', pmid: '42' }]);
      mockEFetchBy({ pubmedDois: { '42': '10.1000/example' } });
      mockUnpaywallResolve.mockResolvedValue({
        kind: 'found',
        location: {
          url: 'https://repo.example.org/paper',
          host_type: 'repository',
          license: 'cc-by',
          version: 'acceptedVersion',
        },
      });
      mockUnpaywallFetchContent.mockResolvedValue({
        kind: 'html',
        fetchedUrl: 'https://repo.example.org/paper',
        body: '<html><body><article>Main body</article></body></html>',
      });
      mockHtmlExtract.mockResolvedValue({
        title: 'A Paper',
        content: '# A Paper\n\nMain body',
        wordCount: 2,
      });

      const ctx = createMockContext({ errors: fetchFulltextTool.errors });
      const input = fetchFulltextTool.input.parse({ pmids: ['42'] });
      const result = await fetchFulltextTool.handler(input, ctx);

      expect(result.totalReturned).toBe(1);
      const article = result.articles[0];
      expect(article?.source).toBe('unpaywall');
      if (article?.source === 'unpaywall') {
        expect(article.contentFormat).toBe('html-markdown');
        expect(article.pmid).toBe('42');
        expect(article.doi).toBe('10.1000/example');
        expect(article.sourceUrl).toBe('https://repo.example.org/paper');
        expect(article.title).toBe('A Paper');
        expect(article.content).toContain('Main body');
        expect(article.license).toBe('cc-by');
        expect(article.hostType).toBe('repository');
        expect(article.version).toBe('acceptedVersion');
        expect(article.wordCount).toBe(2);
        expect(article.totalPages).toBeUndefined();
      }
    });

    it('returns an unpaywall article with contentFormat=pdf-text when PDF extraction succeeds', async () => {
      mockIdConvert.mockResolvedValue([{ 'requested-id': '42', pmid: '42' }]);
      mockEFetchBy({ pubmedDois: { '42': '10.1000/example' } });
      mockUnpaywallResolve.mockResolvedValue({
        kind: 'found',
        location: {
          url: 'https://arxiv.org/abs/2401.0001',
          url_for_pdf: 'https://arxiv.org/pdf/2401.0001.pdf',
          host_type: 'repository',
          license: 'cc0',
          version: 'submittedVersion',
        },
      });
      mockUnpaywallFetchContent.mockResolvedValue({
        kind: 'pdf',
        fetchedUrl: 'https://arxiv.org/pdf/2401.0001.pdf',
        body: new Uint8Array([0x25, 0x50, 0x44, 0x46]),
      });
      mockPdfExtractText.mockResolvedValue({ totalPages: 7, text: 'Paper text' });

      const ctx = createMockContext({ errors: fetchFulltextTool.errors });
      const input = fetchFulltextTool.input.parse({ pmids: ['42'] });
      const result = await fetchFulltextTool.handler(input, ctx);

      expect(result.totalReturned).toBe(1);
      const article = result.articles[0];
      expect(article?.source).toBe('unpaywall');
      if (article?.source === 'unpaywall') {
        expect(article.contentFormat).toBe('pdf-text');
        expect(article.content).toBe('Paper text');
        expect(article.totalPages).toBe(7);
        expect(article.wordCount).toBeUndefined();
        expect(article.license).toBe('cc0');
        expect(article.sourceUrl).toBe('https://arxiv.org/pdf/2401.0001.pdf');
      }
    });

    it('flags parse-failed when HTML extraction produces empty content', async () => {
      mockIdConvert.mockResolvedValue([{ 'requested-id': '42', pmid: '42' }]);
      mockEFetchBy({ pubmedDois: { '42': '10.1000/example' } });
      mockUnpaywallResolve.mockResolvedValue({
        kind: 'found',
        location: { url: 'https://repo.example.org/paper' },
      });
      mockUnpaywallFetchContent.mockResolvedValue({
        kind: 'html',
        fetchedUrl: 'https://repo.example.org/paper',
        body: '<html></html>',
      });
      mockHtmlExtract.mockResolvedValue({ content: '   ' });

      const ctx = createMockContext({ errors: fetchFulltextTool.errors });
      const input = fetchFulltextTool.input.parse({ pmids: ['42'] });
      const result = await fetchFulltextTool.handler(input, ctx);

      expect(result.unavailable).toEqual([
        {
          id: '42',
          idType: 'pmid',
          reason: 'parse-failed',
          triedTiers: [
            { tier: 'pmc', outcome: 'not-attempted', detail: 'PMID has no PMC counterpart' },
            { tier: 'europepmc', outcome: 'not-attempted', detail: 'EUROPEPMC_ENABLED=false' },
            {
              tier: 'unpaywall',
              outcome: 'parse-failed',
              detail: expect.stringContaining('empty'),
            },
          ],
          unqueriedTiers: ['europepmc'],
        },
      ]);
    });

    it('flags parse-failed when PDF extraction produces empty text', async () => {
      mockIdConvert.mockResolvedValue([{ 'requested-id': '42', pmid: '42' }]);
      mockEFetchBy({ pubmedDois: { '42': '10.1000/example' } });
      mockUnpaywallResolve.mockResolvedValue({
        kind: 'found',
        location: { url_for_pdf: 'https://repo.example.org/paper.pdf' },
      });
      mockUnpaywallFetchContent.mockResolvedValue({
        kind: 'pdf',
        fetchedUrl: 'https://repo.example.org/paper.pdf',
        body: new Uint8Array([0x25, 0x50, 0x44, 0x46]),
      });
      mockPdfExtractText.mockResolvedValue({ totalPages: 3, text: '   ' });

      const ctx = createMockContext({ errors: fetchFulltextTool.errors });
      const input = fetchFulltextTool.input.parse({ pmids: ['42'] });
      const result = await fetchFulltextTool.handler(input, ctx);

      expect(result.unavailable).toEqual([
        {
          id: '42',
          idType: 'pmid',
          reason: 'parse-failed',
          triedTiers: [
            { tier: 'pmc', outcome: 'not-attempted', detail: 'PMID has no PMC counterpart' },
            { tier: 'europepmc', outcome: 'not-attempted', detail: 'EUROPEPMC_ENABLED=false' },
            {
              tier: 'unpaywall',
              outcome: 'parse-failed',
              detail: expect.stringContaining('PDF extraction'),
            },
          ],
          unqueriedTiers: ['europepmc'],
        },
      ]);
    });

    it('flags parse-failed when content extraction throws', async () => {
      mockIdConvert.mockResolvedValue([{ 'requested-id': '42', pmid: '42' }]);
      mockEFetchBy({ pubmedDois: { '42': '10.1000/example' } });
      mockUnpaywallResolve.mockResolvedValue({
        kind: 'found',
        location: { url: 'https://repo.example.org/paper' },
      });
      mockUnpaywallFetchContent.mockResolvedValue({
        kind: 'html',
        fetchedUrl: 'https://repo.example.org/paper',
        body: '<html><body>broken</body></html>',
      });
      mockHtmlExtract.mockRejectedValue(new Error('extractor crashed'));

      const ctx = createMockContext({ errors: fetchFulltextTool.errors });
      const input = fetchFulltextTool.input.parse({ pmids: ['42'] });
      const result = await fetchFulltextTool.handler(input, ctx);

      expect(result.unavailable).toEqual([
        {
          id: '42',
          idType: 'pmid',
          reason: 'parse-failed',
          triedTiers: [
            { tier: 'pmc', outcome: 'not-attempted', detail: 'PMID has no PMC counterpart' },
            { tier: 'europepmc', outcome: 'not-attempted', detail: 'EUROPEPMC_ENABLED=false' },
            { tier: 'unpaywall', outcome: 'parse-failed', detail: 'extractor crashed' },
          ],
          unqueriedTiers: ['europepmc'],
        },
      ]);
    });

    describe('off-thread HTML extraction (issue #302)', () => {
      const BODY = '<html><body><article>Main body</article></body></html>';
      /** What the extractor rejects with when a page runs past its deadline. */
      const DEADLINE_MESSAGE =
        'HTML extraction did not finish within its 10 s deadline and was stopped';

      /** PMIDs 42 and 43, each with its own DOI and landing page. */
      const twoLandingPages = () => {
        mockIdConvert.mockResolvedValue([
          { 'requested-id': '42', pmid: '42' },
          { 'requested-id': '43', pmid: '43' },
        ]);
        mockEFetchBy({ pubmedDois: { '42': '10.1000/slow', '43': '10.1000/fast' } });
        mockUnpaywallResolve.mockImplementation(async (doi: string) => ({
          kind: 'found',
          location: { url: `https://repo.example.org/${doi.split('/')[1]}` },
        }));
        mockUnpaywallFetchContent.mockImplementation(async (location: { url: string }) => ({
          kind: 'html',
          fetchedUrl: location.url,
          body: BODY,
        }));
      };

      it('hands the fetched HTML, its URL, and the call’s signal to the extractor', async () => {
        mockIdConvert.mockResolvedValue([{ 'requested-id': '42', pmid: '42' }]);
        mockEFetchBy({ pubmedDois: { '42': '10.1000/example' } });
        mockUnpaywallResolve.mockResolvedValue({
          kind: 'found',
          location: { url: 'https://repo.example.org/paper' },
        });
        mockUnpaywallFetchContent.mockResolvedValue({
          kind: 'html',
          fetchedUrl: 'https://repo.example.org/paper?view=full',
          body: BODY,
        });
        mockHtmlExtract.mockResolvedValue({ content: 'Main body' });

        const ctx = createMockContext({ errors: fetchFulltextTool.errors });
        const input = fetchFulltextTool.input.parse({ pmids: ['42'] });
        await fetchFulltextTool.handler(input, ctx);

        expect(mockHtmlExtract).toHaveBeenCalledExactlyOnceWith(
          BODY,
          'https://repo.example.org/paper?view=full',
          ctx.signal,
          ANY_DEADLINE,
        );
      });

      it('ends only the id whose extraction ran past its deadline, as parse-failed with the deadline in its detail', async () => {
        twoLandingPages();
        mockHtmlExtract.mockImplementation(async (_html: string, url: string) => {
          if (url.endsWith('/slow')) {
            throw timeout(DEADLINE_MESSAGE, { reason: 'html_extraction_deadline' });
          }
          return { title: 'Fast paper', content: 'Fast body' };
        });

        const ctx = createMockContext({ errors: fetchFulltextTool.errors });
        const input = fetchFulltextTool.input.parse({ pmids: ['42', '43'] });
        const result = await fetchFulltextTool.handler(input, ctx);

        expect(result.articles).toEqual([
          expect.objectContaining({ source: 'unpaywall', pmid: '43', content: 'Fast body' }),
        ]);
        expect(result.unavailable).toEqual([
          {
            id: '42',
            idType: 'pmid',
            reason: 'parse-failed',
            triedTiers: [
              { tier: 'pmc', outcome: 'not-attempted', detail: 'PMID has no PMC counterpart' },
              { tier: 'europepmc', outcome: 'not-attempted', detail: 'EUROPEPMC_ENABLED=false' },
              { tier: 'unpaywall', outcome: 'parse-failed', detail: DEADLINE_MESSAGE },
            ],
            unqueriedTiers: ['europepmc'],
          },
        ]);
        const text = textBlocks(fetchFulltextTool.format!(result))
          .map((block) => block.text)
          .join('\n');
        expect(text).toContain(`unpaywall:parse-failed (${DEADLINE_MESSAGE})`);
        expect(text).toContain('Fast body');
      });

      it('rethrows the caller’s cancellation when the signal aborts mid-extraction', async () => {
        twoLandingPages();
        const extracting = Promise.withResolvers<void>();
        mockHtmlExtract.mockImplementation(
          (_html: string, _url: string, signal: AbortSignal) =>
            new Promise((_resolve, reject) => {
              signal.addEventListener('abort', () => reject(signal.reason), { once: true });
              extracting.resolve();
            }),
        );
        const controller = new AbortController();
        const reason = new DOMException('The client went away', 'AbortError');

        const ctx = createMockContext({
          errors: fetchFulltextTool.errors,
          signal: controller.signal,
        });
        const input = fetchFulltextTool.input.parse({ pmids: ['42', '43'] });
        const call = fetchFulltextTool.handler(input, ctx);
        await extracting.promise;
        controller.abort(reason);

        await expect(call).rejects.toBe(reason);
      });
    });

    it('ends only the id whose copy is past the 50 MiB read limit, as fetch-failed with the limit in its detail (issue #311)', async () => {
      const LIMIT_BYTES = 50 * 1024 * 1024;
      const CHUNK_BYTES = 256 * 1024;
      // The real service reads the content; only the DOI lookup and global fetch are stubbed.
      const { UnpaywallService } = await vi.importActual<
        typeof import('@/services/unpaywall/unpaywall-service.js')
      >('@/services/unpaywall/unpaywall-service.js');
      const service = new UnpaywallService('oa@example.com', 20_000);
      mockGetUnpaywallService.mockReturnValue({
        resolve: mockUnpaywallResolve,
        fetchContent: service.fetchContent.bind(service),
      });
      mockIdConvert.mockResolvedValue([
        { 'requested-id': '42', pmid: '42' },
        { 'requested-id': '43', pmid: '43' },
      ]);
      mockEFetchBy({ pubmedDois: { '42': '10.1000/large', '43': '10.1000/small' } });
      mockUnpaywallResolve.mockImplementation(async (doi: string) => ({
        kind: 'found',
        location: { url: `https://repo.example.org/${doi.split('/')[1]}` },
      }));
      mockHtmlExtract.mockResolvedValue({ title: 'Small paper', content: 'Small body' });

      // `/large` streams a PDF four chunks past the limit, from one reused chunk, with no Content-Length.
      const chunk = new Uint8Array(CHUNK_BYTES);
      chunk.set([0x25, 0x50, 0x44, 0x46, 0x2d]);
      vi.stubGlobal('fetch', async (input: string | URL | Request) => {
        if (String(input).endsWith('/small')) {
          return new Response('<html><body><article>Small body</article></body></html>', {
            status: 200,
            headers: { 'content-type': 'text/html' },
          });
        }
        let sentBytes = 0;
        const body = new ReadableStream<Uint8Array>(
          {
            pull(controller) {
              if (sentBytes >= LIMIT_BYTES + 4 * CHUNK_BYTES) {
                controller.close();
                return;
              }
              sentBytes += CHUNK_BYTES;
              controller.enqueue(chunk);
            },
          },
          { highWaterMark: 0 },
        );
        return new Response(body, { status: 200, headers: { 'content-type': 'application/pdf' } });
      });

      try {
        const ctx = createMockContext({ errors: fetchFulltextTool.errors });
        const input = fetchFulltextTool.input.parse({ pmids: ['42', '43'] });
        const result = await fetchFulltextTool.handler(input, ctx);

        expect(result.articles).toEqual([
          expect.objectContaining({ source: 'unpaywall', pmid: '43', content: 'Small body' }),
        ]);
        expect(result.unavailable).toEqual([
          {
            id: '42',
            idType: 'pmid',
            reason: 'fetch-failed',
            triedTiers: [
              { tier: 'pmc', outcome: 'not-attempted', detail: 'PMID has no PMC counterpart' },
              { tier: 'europepmc', outcome: 'not-attempted', detail: 'EUROPEPMC_ENABLED=false' },
              {
                tier: 'unpaywall',
                outcome: 'fetch-failed',
                detail: expect.stringContaining('50 MiB read limit'),
              },
            ],
            unqueriedTiers: ['europepmc'],
          },
        ]);
        const text = textBlocks(fetchFulltextTool.format!(result))
          .map((block) => block.text)
          .join('\n');
        expect(text).toMatch(/unpaywall:fetch-failed \([^)]*50 MiB read limit/);
        expect(text).toContain('Small body');
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it('combines PMC hits with Unpaywall fallback in a single response', async () => {
      mockIdConvert.mockResolvedValue([
        { 'requested-id': '1', pmid: '1', pmcid: 'PMC100' },
        { 'requested-id': '2', pmid: '2' },
      ]);
      mockParsePmcArticle.mockReturnValue({
        pmcId: 'PMC100',
        pmcUrl: 'https://pmc.ncbi.nlm.nih.gov/articles/PMC100/',
        pmid: '1',
        title: 'PMC Hit',
        sections: [{ title: 'Introduction', text: 'Body.' }],
      });
      mockEFetchBy({
        pmc: [{ 'pmc-articleset': [{ article: [] }] }],
        pubmedDois: { '2': '10.1000/two' },
      });
      mockUnpaywallResolve.mockResolvedValue({
        kind: 'found',
        location: { url: 'https://repo.example.org/two' },
      });
      mockUnpaywallFetchContent.mockResolvedValue({
        kind: 'html',
        fetchedUrl: 'https://repo.example.org/two',
        body: '<html><body>Two</body></html>',
      });
      mockHtmlExtract.mockResolvedValue({ title: 'Two', content: 'Two content' });

      const ctx = createMockContext({ errors: fetchFulltextTool.errors });
      const input = fetchFulltextTool.input.parse({ pmids: ['1', '2'] });
      const result = await fetchFulltextTool.handler(input, ctx);

      expect(result.totalReturned).toBe(2);
      expect(result.articles.map((a) => a.source)).toEqual(['pmc', 'unpaywall']);
      expect(result.unavailable).toBeUndefined();
    });
  });

  describe('a PMID and a DOI sharing one DOI with Europe PMC disabled (issue #192)', () => {
    const DOI = '10.1000/example';
    const SENT_DOI = '10.1000/EXAMPLE';
    const run = async () => {
      const ctx = createMockContext({ errors: fetchFulltextTool.errors });
      const input = fetchFulltextTool.input.parse({ pmids: ['42'], dois: [SENT_DOI] });
      const result = await fetchFulltextTool.handler(input, ctx);
      return { result, text: textBlocks(fetchFulltextTool.format!(result))[0]?.text ?? '' };
    };

    beforeEach(() => {
      mockIdConvert.mockImplementation(async (_ids: string[], idtype: string) =>
        idtype === 'pmid'
          ? [{ 'requested-id': '42', pmid: '42', errmsg: 'Identifier not found in PMC' }]
          : [{ 'requested-id': SENT_DOI, errmsg: 'Identifier not found in PMC' }],
      );
      mockEFetchBy({ pubmedDois: { '42': DOI } });
      mockGetUnpaywallService.mockReturnValue({
        resolve: mockUnpaywallResolve,
        fetchContent: mockUnpaywallFetchContent,
      });
    });

    it('resolves the shared DOI once and returns one article under the PMID', async () => {
      mockUnpaywallResolve.mockResolvedValue({
        kind: 'found',
        location: { url: 'https://repo.example.org/paper', license: 'cc-by' },
      });
      mockUnpaywallFetchContent.mockResolvedValue({
        kind: 'html',
        fetchedUrl: 'https://repo.example.org/paper',
        body: '<html><body>hi</body></html>',
      });
      mockHtmlExtract.mockResolvedValue({ title: 'A Paper', content: 'Body text.' });

      const { result } = await run();

      expect(mockUnpaywallResolve).toHaveBeenCalledTimes(1);
      expect(mockUnpaywallResolve).toHaveBeenCalledWith(DOI, expect.any(AbortSignal), ANY_DEADLINE);
      expect(result.articles).toHaveLength(1);
      expect(result.articles[0]).toMatchObject({ source: 'unpaywall', pmid: '42', doi: DOI });
      expect(result.unavailable).toBeUndefined();
    });

    it('reports both ids with their own PMC step and the shared lookup, unqueried tier included, when the DOI has no OA copy', async () => {
      mockUnpaywallResolve.mockResolvedValue({ kind: 'no-oa', reason: 'No OA location' });

      const { result, text } = await run();

      expect(mockUnpaywallResolve).toHaveBeenCalledTimes(1);
      const chainAfterPmc = [
        { tier: 'europepmc', outcome: 'not-attempted', detail: 'EUROPEPMC_ENABLED=false' },
        { tier: 'unpaywall', outcome: 'no-oa', detail: 'No OA location' },
      ];
      expect(result.unavailable).toEqual([
        {
          id: '42',
          idType: 'pmid',
          reason: 'no-oa',
          triedTiers: [
            { tier: 'pmc', outcome: 'not-attempted', detail: 'PMID has no PMC counterpart' },
            ...chainAfterPmc,
          ],
          unqueriedTiers: ['europepmc'],
        },
        {
          id: SENT_DOI,
          idType: 'doi',
          reason: 'no-oa',
          triedTiers: [
            { tier: 'pmc', outcome: 'not-attempted', detail: 'DOI has no PMC counterpart' },
            ...chainAfterPmc,
          ],
          unqueriedTiers: ['europepmc'],
        },
      ]);
      expect(text).toContain('- [pmid] 42 — no-oa');
      expect(text).toContain(`- [doi] ${SENT_DOI} — no-oa`);
      expect(text).toContain('Not queried: Europe PMC');
    });

    it('keeps each id on its own chain when Unpaywall is not configured, since no lookup runs', async () => {
      mockGetUnpaywallService.mockReturnValue(undefined);

      const { result } = await run();

      const skipped = [
        { tier: 'europepmc', outcome: 'not-attempted', detail: 'EUROPEPMC_ENABLED=false' },
        { tier: 'unpaywall', outcome: 'not-attempted', detail: 'UNPAYWALL_EMAIL is not set' },
      ];
      expect(result.unavailable).toEqual([
        {
          id: '42',
          idType: 'pmid',
          reason: 'no-pmc-fallback-disabled',
          triedTiers: [
            { tier: 'pmc', outcome: 'not-attempted', detail: 'PMID has no PMC counterpart' },
            ...skipped,
          ],
          unqueriedTiers: ['europepmc', 'unpaywall'],
        },
        {
          id: SENT_DOI,
          idType: 'doi',
          reason: 'no-pmc-fallback-disabled',
          triedTiers: [
            { tier: 'pmc', outcome: 'not-attempted', detail: 'DOI has no PMC counterpart' },
            ...skipped,
          ],
          unqueriedTiers: ['europepmc', 'unpaywall'],
        },
      ]);
      expect(mockUnpaywallResolve).not.toHaveBeenCalled();
    });
  });

  describe('DOI evidence and failed DOI lookups (issue #119)', () => {
    /** A MED-source EPMC hit carrying a DOI and no PMC counterpart. */
    function medHit(pmid: string, doi: string) {
      return { hits: [{ id: pmid, source: 'MED', pmid, doi }], hitCount: 1, cursorMark: '*' };
    }

    /** Whether the handler spent a PubMed metadata round-trip on DOI backfill. */
    function pubmedDoiLookupRan(): boolean {
      return mockEFetch.mock.calls.some((call) => (call[0] as { db?: string })?.db === 'pubmed');
    }

    it.each([
      [
        'a no-fulltext outcome',
        () => mockEpmcFullTextXml.mockResolvedValue({ kind: 'not-available', reason: 'no XML' }),
      ],
      [
        'a service-error outcome',
        () => mockEpmcFullTextXml.mockRejectedValue(new Error('EPMC 503')),
      ],
    ])(
      'carries an EPMC hit DOI onto the pmid fallback candidate on %s',
      async (_label, arrange) => {
        // The pmcid branch already merges the captured DOI back into the
        // candidate; the pmid branch used to drop it, forcing a PubMed round-trip
        // for a DOI Europe PMC had already supplied.
        withEpmc();
        mockGetUnpaywallService.mockReturnValue(undefined);
        mockIdConvert.mockResolvedValue([{ 'requested-id': '39248309', pmid: '39248309' }]);
        mockEFetchBy({ pubmedDois: {} });
        mockEpmcSearch.mockResolvedValue(medHit('39248309', '10.1056/nejmoa2406673'));
        arrange();

        const ctx = createMockContext({ errors: fetchFulltextTool.errors });
        const input = fetchFulltextTool.input.parse({ pmids: ['39248309'] });
        const result = await fetchFulltextTool.handler(input, ctx);

        expect(pubmedDoiLookupRan()).toBe(false);
        const entry = result.unavailable?.[0];
        // A DOI in hand means Unpaywall could have served this id, so the skipped
        // tier is an incomplete search rather than the settled `no-doi` answer.
        expect(entry?.triedTiers.at(-1)).toEqual({
          tier: 'unpaywall',
          outcome: 'not-attempted',
          detail: 'UNPAYWALL_EMAIL is not set',
        });
        expect(entry?.unqueriedTiers).toEqual(['unpaywall']);
      },
    );

    it('hands the EPMC-sourced DOI to a configured Unpaywall', async () => {
      withEpmc();
      withUnpaywall();
      mockIdConvert.mockResolvedValue([{ 'requested-id': '39248309', pmid: '39248309' }]);
      mockEFetchBy({ pubmedDois: {} });
      mockEpmcSearch.mockResolvedValue(medHit('39248309', '10.1056/nejmoa2406673'));
      mockEpmcFullTextXml.mockResolvedValue({ kind: 'not-available', reason: 'no XML' });
      mockUnpaywallResolve.mockResolvedValue({ kind: 'no-oa', reason: 'no oa' });

      const ctx = createMockContext({ errors: fetchFulltextTool.errors });
      const input = fetchFulltextTool.input.parse({ pmids: ['39248309'] });
      const result = await fetchFulltextTool.handler(input, ctx);

      expect(mockUnpaywallResolve).toHaveBeenCalledWith(
        '10.1056/nejmoa2406673',
        expect.any(AbortSignal),
        ANY_DEADLINE,
      );
      expect(pubmedDoiLookupRan()).toBe(false);
      expect(result.unavailable?.[0]?.reason).toBe('no-oa');
    });

    it.each([
      ['Unpaywall unconfigured', false],
      ['Unpaywall configured', true],
    ])(
      'reports a thrown PubMed DOI lookup as doi-lookup-failed (%s)',
      async (_label, configured) => {
        mockGetEpmcService.mockReturnValue(undefined);
        if (configured) withUnpaywall();
        else mockGetUnpaywallService.mockReturnValue(undefined);
        mockIdConvert.mockResolvedValue([{ 'requested-id': '42', pmid: '42' }]);
        mockEFetch.mockRejectedValue(new Error('NCBI 503'));

        const ctx = createMockContext({ errors: fetchFulltextTool.errors });
        const input = fetchFulltextTool.input.parse({ pmids: ['42'] });
        const result = await fetchFulltextTool.handler(input, ctx);

        const entry = result.unavailable?.[0];
        expect(entry?.reason).toBe('doi-lookup-failed');
        expect(entry?.triedTiers.at(-1)).toMatchObject({
          tier: 'unpaywall',
          outcome: 'doi-lookup-failed',
        });
        expect(mockUnpaywallResolve).not.toHaveBeenCalled();
      },
    );

    it('reports a thrown PMCID to DOI conversion as doi-lookup-failed', async () => {
      mockGetEpmcService.mockReturnValue(undefined);
      withUnpaywall();
      mockEFetchBy({ pmc: [{ 'pmc-articleset': [] }] });
      // On the pmcids branch the only idConvert call is the Unpaywall DOI backfill.
      mockIdConvert.mockRejectedValue(new Error('ID Converter 503'));

      const ctx = createMockContext({ errors: fetchFulltextTool.errors });
      const input = fetchFulltextTool.input.parse({ pmcids: ['PMC123'] });
      const result = await fetchFulltextTool.handler(input, ctx);

      const entry = result.unavailable?.[0];
      expect(entry?.id).toBe('PMC123');
      expect(entry?.reason).toBe('doi-lookup-failed');
      expect(entry?.triedTiers.at(-1)).toMatchObject({
        tier: 'unpaywall',
        outcome: 'doi-lookup-failed',
      });
      expect(mockUnpaywallResolve).not.toHaveBeenCalled();
    });

    it('keeps no-doi when the lookup ran and legitimately found none', async () => {
      // The distinction the fix turns on: the same DOI-less end state, reached
      // by a lookup that answered rather than one that threw.
      mockGetEpmcService.mockReturnValue(undefined);
      mockGetUnpaywallService.mockReturnValue(undefined);
      mockIdConvert.mockResolvedValue([{ 'requested-id': '42', pmid: '42' }]);
      mockEFetchBy({ pubmedDois: {} });

      const ctx = createMockContext({ errors: fetchFulltextTool.errors });
      const input = fetchFulltextTool.input.parse({ pmids: ['42'] });
      const result = await fetchFulltextTool.handler(input, ctx);

      expect(pubmedDoiLookupRan()).toBe(true);
      expect(result.unavailable?.[0]?.reason).toBe('no-doi');
      expect(result.unavailable?.[0]?.triedTiers.at(-1)).toEqual({
        tier: 'unpaywall',
        outcome: 'no-doi',
      });
    });

    it('separates a DOI Europe PMC supplied from one whose lookup failed, in one batch', async () => {
      withEpmc();
      withUnpaywall();
      mockIdConvert.mockResolvedValue([
        { 'requested-id': '1', pmid: '1' },
        { 'requested-id': '2', pmid: '2' },
      ]);
      mockEpmcSearch.mockImplementation(async ({ query }: { query: string }) =>
        query.includes('EXT_ID:1')
          ? medHit('1', '10.1/one')
          : { hits: [], hitCount: 0, cursorMark: '*' },
      );
      mockEpmcFullTextXml.mockResolvedValue({ kind: 'not-available', reason: 'no XML' });
      // Only PMID 2 still needs a DOI, and that lookup is the one that fails.
      mockEFetch.mockRejectedValue(new Error('NCBI 503'));
      mockUnpaywallResolve.mockResolvedValue({ kind: 'no-oa', reason: 'no oa' });

      const ctx = createMockContext({ errors: fetchFulltextTool.errors });
      const input = fetchFulltextTool.input.parse({ pmids: ['1', '2'] });
      const result = await fetchFulltextTool.handler(input, ctx);

      const byId = new Map(result.unavailable?.map((u) => [u.id, u]));
      expect(mockUnpaywallResolve).toHaveBeenCalledTimes(1);
      expect(mockUnpaywallResolve).toHaveBeenCalledWith(
        '10.1/one',
        expect.any(AbortSignal),
        ANY_DEADLINE,
      );
      expect(byId.get('1')?.reason).toBe('no-oa');
      expect(byId.get('2')?.reason).toBe('doi-lookup-failed');
    });

    it('describes doi-lookup-failed as worth a retry only when NCBI did not refuse the request', () => {
      const entry = fetchFulltextTool.output.shape.unavailable.unwrap().element.shape;
      for (const field of [entry.reason, entry.triedTiers.element.shape.outcome]) {
        const [, sentence = ''] =
          /doi-lookup-failed: (.*?which a retry repeats)\./.exec(field.description ?? '') ?? [];
        expect(sentence).toContain('retry the request, unless');
        expect(sentence).not.toContain('transient');
      }
    });

    it('advertises doi-lookup-failed on both the reason and the tier-outcome enums', () => {
      const parse = (entry: unknown) =>
        fetchFulltextTool.output.safeParse({
          articles: [],
          totalReturned: 0,
          unavailable: [entry],
        });
      const base = { id: '42', idType: 'pmid' as const };

      expect(
        parse({
          ...base,
          reason: 'doi-lookup-failed',
          triedTiers: [{ tier: 'unpaywall', outcome: 'doi-lookup-failed' }],
        }).success,
      ).toBe(true);
      expect(
        parse({
          ...base,
          reason: 'no-doi',
          triedTiers: [{ tier: 'unpaywall', outcome: 'doi-fail' }],
        }).success,
      ).toBe(false);
    });

    it('renders the failed lookup on the content[] surface', () => {
      const text =
        textBlocks(
          fetchFulltextTool.format!({
            articles: [],
            totalReturned: 0,
            unavailable: [
              {
                id: '42',
                idType: 'pmid',
                reason: 'doi-lookup-failed',
                triedTiers: [
                  { tier: 'unpaywall', outcome: 'doi-lookup-failed', detail: 'NCBI 503' },
                ],
              },
            ],
          }),
        )[0]?.text ?? '';

      expect(text).toContain('[pmid] 42 — doi-lookup-failed');
      expect(text).toContain('chain: unpaywall:doi-lookup-failed (NCBI 503)');
    });

    describe('upstream and caller strings carrying Markdown-significant characters (issue #255)', () => {
      const output = {
        articles: [],
        totalReturned: 0,
        unavailable: [
          {
            id: 'PMC123',
            idType: 'pmcid' as const,
            reason: 'service-error' as const,
            triedTiers: [
              {
                tier: 'pmc' as const,
                outcome: 'service-error' as const,
                detail:
                  'Fetch failed for https://eutils.ncbi.nlm.nih.gov/…?…. Status: 400 *retry* later',
              },
            ],
          },
          {
            id: '10.1000/a_b_*c*',
            idType: 'doi' as const,
            reason: 'not-found' as const,
            triedTiers: [
              {
                tier: 'unpaywall' as const,
                outcome: 'not-attempted' as const,
                detail: 'UNPAYWALL_EMAIL is not set — see https://unpaywall.org/products/api',
              },
            ],
            unqueriedTiers: ['unpaywall' as const],
          },
        ],
        overLimit: { limit: 10, ids: ['PMC9', '10.1/_x_'], pmcids: ['PMC9'], dois: ['10.1/_x_'] },
      };
      const format = () => textBlocks(fetchFulltextTool.format!(output))[0]?.text ?? '';

      it('escapes the id, the chain details and the resend ids', () => {
        const text = format();

        expect(text).toContain(
          'pmc:service-error (Fetch failed for https://eutils.ncbi.nlm.nih.gov/…?…. Status: 400 \\*retry\\* later)',
        );
        // The id shares its entry's paragraph, so its non-intraword `_` is escaped too. (#261)
        expect(text).toContain('- [doi] 10.1000/a_b\\_\\*c\\* — not-found');
        expect(text).toContain(
          'Not queried: Unpaywall (UNPAYWALL_EMAIL is not set — see https://unpaywall.org/products/api)',
        );
        expect(text).toContain('each under its own field — `pmcids`: PMC9; `dois`: 10.1/\\_x\\_');
      });

      it.runIf(bunMarkdown !== undefined)('renders every character of them', () => {
        const visible = renderedText(format());

        expect(visible).toContain(
          'pmc:service-error (Fetch failed for https://eutils.ncbi.nlm.nih.gov/…?…. Status: 400 *retry* later)',
        );
        expect(visible).toContain('[doi] 10.1000/a_b_*c* — not-found');
        expect(visible).toContain(
          'Unpaywall (UNPAYWALL_EMAIL is not set — see https://unpaywall.org/products/api)',
        );
        expect(visible).toContain('pmcids: PMC9; dois: 10.1/_x_');
      });

      /**
       * The detail a producer redacts at the source, URL origin included, reaches
       * `content[]` whole: a full stop after the URL and the quotes around one stay
       * where `structuredContent` has them. (#318)
       */
      it('reads back as CommonMark exactly as structuredContent carries each detail', () => {
        const searchDetail =
          'Europe PMC search request failed: Fetch failed for https://www.ebi.ac.uk/…?…. Status: 503 (failed after 4 attempts)';
        const quotedDetail =
          'Network error during fetch GET https://www.ebi.ac.uk/…?…: Malformed_HTTP_Response fetching "https://www.ebi.ac.uk/…?…" (failed after 4 attempts)';
        const text =
          textBlocks(
            fetchFulltextTool.format!({
              ...output,
              unavailable: [
                ...output.unavailable,
                {
                  id: 'PMC7612345',
                  idType: 'pmcid',
                  reason: 'service-error',
                  triedTiers: [
                    { tier: 'europepmc', outcome: 'service-error', detail: searchDetail },
                    { tier: 'unpaywall', outcome: 'fetch-failed', detail: quotedDetail },
                  ],
                },
              ],
            }),
          )[0]?.text ?? '';

        const lines = readCommonMark(text).split('\n');
        expect(lines).toContain(
          `chain: pmc:service-error (${output.unavailable[0]?.triedTiers[0]?.detail})`,
        );
        expect(lines).toContain(
          `Not queried: Unpaywall (${output.unavailable[1]?.triedTiers[0]?.detail})`,
        );
        expect(lines).toContain(
          `chain: europepmc:service-error (${searchDetail}) → unpaywall:fetch-failed (${quotedDetail})`,
        );
      });

      const article = {
        source: 'pmc' as const,
        viaSource: 'pmc' as const,
        pmcId: 'PMC1',
        doi: '10.1000/*x*_y_',
        title: 'Article',
        sections: [{ title: 'Body', text: 'Body.' }],
        references: [
          { label: 'x', citation: 'Tagged like a checked task' },
          { citation: '[ ] Opens like an open task' },
          { label: '2', citation: 'Plain [Internet]: reference' },
        ],
      };
      const truncated = {
        articles: [article],
        totalReturned: 1,
        truncation: {
          mode: 'truncate' as const,
          maxCharacters: 5,
          originalCharacters: 50,
          returnedCharacters: 5,
          omittedSections: 0,
          omittedTables: 1,
          omittedAssets: 1,
          articles: [
            {
              id: '10.1000/*x*_y_',
              source: 'pmc' as const,
              originalCharacters: 50,
              returnedCharacters: 5,
              omittedTables: 1,
              omittedTableNames: ['Table <b>1</b>'],
              omittedAssets: 1,
              omittedAssetNames: ['_S1_'],
            },
          ],
        },
      };
      const formatTruncated = () => textBlocks(fetchFulltextTool.format!(truncated))[0]?.text ?? '';

      it('escapes the ledger id, the dropped table and asset names, and a reference opening like a task', () => {
        const text = formatTruncated();

        expect(text).toContain(
          '- 10.1000/\\*x\\*\\_y\\_ (pmc): 5 of 50 characters, 1 table(s) dropped whole: Table \\<b>1\\</b>, 1 asset(s) dropped whole: \\_S1\\_',
        );
        expect(text).toContain('\n- \\[x] Tagged like a checked task\n');
        expect(text).toContain('\n- \\[ \\] Opens like an open task\n');
        expect(text).toContain('\n- [2] Plain \\[Internet\\]: reference');
      });

      it.runIf(bunMarkdown !== undefined)(
        'renders them without a checkbox or lost character',
        () => {
          const markdown = formatTruncated();

          expect(renderedHtml(markdown)).not.toContain('<input');
          const visible = renderedText(markdown);
          expect(visible).toContain(
            '10.1000/*x*_y_ (pmc): 5 of 50 characters, 1 table(s) dropped whole: Table <b>1</b>, 1 asset(s) dropped whole: _S1_',
          );
          expect(visible).toContain('[x] Tagged like a checked task [ ] Opens like an open task');
        },
      );
    });
  });

  describe('dois input branch (issue #52)', () => {
    function withEpmcAndUnpaywall() {
      mockGetEpmcService.mockReturnValue({
        search: mockEpmcSearch,
        fullTextXml: mockEpmcFullTextXml,
        parseFullTextXml: mockEpmcParseFullTextXml,
      });
      mockGetUnpaywallService.mockReturnValue({
        resolve: mockUnpaywallResolve,
        fetchContent: mockUnpaywallFetchContent,
      });
    }

    it('resolves dois via the PMC ID Converter and skips PMC EFetch when no PMCID resolves', async () => {
      withEpmcAndUnpaywall();
      mockIdConvert.mockResolvedValue([
        { 'requested-id': '10.1000/test', errmsg: 'Identifier not found in PMC' },
      ]);
      mockEpmcSearch.mockResolvedValue({ hits: [], hitCount: 0, cursorMark: '*' });
      mockUnpaywallResolve.mockResolvedValue({ kind: 'no-oa', reason: 'no oa' });

      const ctx = createMockContext({ errors: fetchFulltextTool.errors });
      const input = fetchFulltextTool.input.parse({ dois: ['10.1000/test'] });
      await fetchFulltextTool.handler(input, ctx);

      // DOI input now resolves through the converter (idtype='doi'); a DOI with
      // no PMC counterpart still skips the PMC EFetch stage.
      expect(mockIdConvert).toHaveBeenCalledWith(
        ['10.1000/test'],
        'doi',
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      );
      const pmcCalls = mockEFetch.mock.calls.filter(
        (call) => (call[0] as { db: string }).db === 'pmc',
      );
      expect(pmcCalls).toHaveLength(0);
    });

    it('recovers a DOI via Europe PMC fullTextXML', async () => {
      // EPMC recovery for a DOI requires an open-access hit that lists a
      // full-text id — here its PMC ID; an open-access preprint's is its own
      // accession (#267).
      withEpmcAndUnpaywall();
      // The converter can't place this DOI in PMC, so it falls to EPMC-by-DOI.
      mockIdConvert.mockResolvedValue([
        { 'requested-id': '10.1/x', errmsg: 'Identifier not found in PMC' },
      ]);
      mockEpmcSearch.mockResolvedValue({
        hits: [{ id: '42', source: 'MED', pmid: '42', pmcid: 'PMC42', doi: '10.1/x', ...OA_PMC42 }],
        hitCount: 1,
        cursorMark: '*',
      });
      mockEpmcFullTextXml.mockResolvedValue({
        kind: 'found',
        xml: '<article/>',
        epmcId: 'PMC42',
        source: 'MED',
      });
      mockEpmcParseFullTextXml.mockReturnValue({ article: [{ body: [] }] });
      mockParsePmcArticle.mockReturnValue({
        pmcId: 'PMC42',
        pmcUrl: 'https://pmc.ncbi.nlm.nih.gov/articles/PMC42/',
        title: 'EPMC-served article',
        sections: [{ title: 'Methods', text: 'Methods body' }],
        doi: '10.1/x',
      });

      const ctx = createMockContext({ errors: fetchFulltextTool.errors });
      const input = fetchFulltextTool.input.parse({ dois: ['10.1/x'] });
      const result = await fetchFulltextTool.handler(input, ctx);

      expect(mockEpmcSearch).toHaveBeenCalledWith(
        expect.objectContaining({ query: 'DOI:"10.1/x"' }),
      );
      expect(mockEpmcFullTextXml).toHaveBeenCalledWith(
        'PMC42',
        'MED',
        expect.any(AbortSignal),
        ANY_DEADLINE,
      );
      expect(result.totalReturned).toBe(1);
      const article = result.articles[0];
      expect(article?.source).toBe('pmc');
      if (article?.source === 'pmc') {
        expect(article.viaSource).toBe('europepmc');
        expect(article.epmcId).toBe('42');
        expect(article.epmcSource).toBe('MED');
        expect(article.doi).toBe('10.1/x');
        expect(article.pmcId).toBe('PMC42');
      }
      expect(result.unavailable).toBeUndefined();
    });

    it('falls through to Unpaywall when EPMC has no fullTextXML for the DOI', async () => {
      withEpmcAndUnpaywall();
      mockIdConvert.mockResolvedValue([
        { 'requested-id': '10.1000/test', errmsg: 'Identifier not found in PMC' },
      ]);
      mockEpmcSearch.mockResolvedValue({ hits: [], hitCount: 0, cursorMark: '*' });
      mockUnpaywallResolve.mockResolvedValue({
        kind: 'found',
        location: { url: 'https://repo.example.org/paper', license: 'cc-by' },
      });
      mockUnpaywallFetchContent.mockResolvedValue({
        kind: 'html',
        fetchedUrl: 'https://repo.example.org/paper',
        body: '<html><body>Body</body></html>',
      });
      mockHtmlExtract.mockResolvedValue({ content: 'Body content', title: 'Paper' });

      const ctx = createMockContext({ errors: fetchFulltextTool.errors });
      const input = fetchFulltextTool.input.parse({ dois: ['10.1000/test'] });
      const result = await fetchFulltextTool.handler(input, ctx);

      expect(result.totalReturned).toBe(1);
      const article = result.articles[0];
      expect(article?.source).toBe('unpaywall');
      if (article?.source === 'unpaywall') {
        expect(article.viaSource).toBe('unpaywall');
        expect(article.doi).toBe('10.1000/test');
        // No PMID in dois branch
        expect(article.pmid).toBeUndefined();
        expect(article.pubmedUrl).toBeUndefined();
      }
      expect(result.unavailable).toBeUndefined();
    });

    it('reports unavailable when both EPMC and Unpaywall fail', async () => {
      withEpmcAndUnpaywall();
      mockIdConvert.mockResolvedValue([
        { 'requested-id': '10.1000/missing', errmsg: 'Identifier not found in PMC' },
      ]);
      mockEpmcSearch.mockResolvedValue({ hits: [], hitCount: 0, cursorMark: '*' });
      mockUnpaywallResolve.mockResolvedValue({ kind: 'no-oa', reason: 'no oa' });

      const ctx = createMockContext({ errors: fetchFulltextTool.errors });
      const input = fetchFulltextTool.input.parse({ dois: ['10.1000/missing'] });
      const result = await fetchFulltextTool.handler(input, ctx);

      expect(result.totalReturned).toBe(0);
      expect(result.unavailable).toEqual([
        {
          id: '10.1000/missing',
          idType: 'doi',
          reason: 'no-oa',
          triedTiers: [
            { tier: 'pmc', outcome: 'not-attempted', detail: 'DOI has no PMC counterpart' },
            { tier: 'europepmc', outcome: 'miss' },
            { tier: 'unpaywall', outcome: 'no-oa', detail: 'no oa' },
          ],
        },
      ]);
    });

    it('reports unavailable when EPMC is disabled and Unpaywall is unset', async () => {
      // EPMC and Unpaywall services are undefined (disabled); only the converter
      // runs, and it can't place this DOI in PMC.
      mockIdConvert.mockResolvedValue([
        { 'requested-id': '10.1000/foo', errmsg: 'Identifier not found in PMC' },
      ]);
      const ctx = createMockContext({ errors: fetchFulltextTool.errors });
      const input = fetchFulltextTool.input.parse({ dois: ['10.1000/foo'] });
      const result = await fetchFulltextTool.handler(input, ctx);
      expect(result.totalReturned).toBe(0);
      expect(result.unavailable).toEqual([
        {
          id: '10.1000/foo',
          idType: 'doi',
          reason: 'no-pmc-fallback-disabled',
          triedTiers: [
            { tier: 'pmc', outcome: 'not-attempted', detail: 'DOI has no PMC counterpart' },
            { tier: 'europepmc', outcome: 'not-attempted', detail: 'EUROPEPMC_ENABLED=false' },
            { tier: 'unpaywall', outcome: 'not-attempted', detail: 'UNPAYWALL_EMAIL is not set' },
          ],
          // Both fallbacks could have served a DOI; neither was configured.
          unqueriedTiers: ['europepmc', 'unpaywall'],
        },
      ]);
    });
  });

  describe('dois → PMC ID Converter resolution (issue #64)', () => {
    function withEpmcAndUnpaywall() {
      mockGetEpmcService.mockReturnValue({
        search: mockEpmcSearch,
        fullTextXml: mockEpmcFullTextXml,
        parseFullTextXml: mockEpmcParseFullTextXml,
      });
      mockGetUnpaywallService.mockReturnValue({
        resolve: mockUnpaywallResolve,
        fetchContent: mockUnpaywallFetchContent,
      });
    }

    it('resolves a DOI to its PMCID and returns structured JATS', async () => {
      // The reported bug: a DOI whose PMC copy is reachable only via the ID
      // Converter (EPMC search-by-DOI returns the preprint PPR, which has no PMC
      // counterpart). Converter → PMCID → PMC EFetch must return the JATS.
      mockIdConvert.mockResolvedValue([
        { 'requested-id': '10.1101/2025.09.12.675873', pmcid: 'PMC13060058', pmid: '41959413' },
      ]);
      mockParsePmcArticle.mockReturnValue({
        pmcId: 'PMC13060058',
        pmcUrl: 'https://pmc.ncbi.nlm.nih.gov/articles/PMC13060058/',
        pmid: '41959413',
        doi: '10.1101/2025.09.12.675873',
        title: 'Converter-resolved article',
        sections: [{ title: 'Results', text: 'Body.' }],
      });
      mockEFetch.mockResolvedValue([{ 'pmc-articleset': [{ article: [] }] }]);

      const ctx = createMockContext({ errors: fetchFulltextTool.errors });
      const input = fetchFulltextTool.input.parse({ dois: ['10.1101/2025.09.12.675873'] });
      const result = await fetchFulltextTool.handler(input, ctx);

      expect(mockIdConvert).toHaveBeenCalledWith(
        ['10.1101/2025.09.12.675873'],
        'doi',
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      );
      // The resolved PMCID is routed into the PMC EFetch batch (digits only).
      expect(mockEFetch).toHaveBeenCalledWith(
        { db: 'pmc', id: '13060058', retmode: 'xml' },
        expect.objectContaining({ retmode: 'xml', useOrderedParser: true }),
      );
      expect(result.totalReturned).toBe(1);
      const article = result.articles[0];
      expect(article?.source).toBe('pmc');
      if (article?.source === 'pmc') {
        expect(article.viaSource).toBe('pmc');
        expect(article.pmcId).toBe('PMC13060058');
        expect(article.doi).toBe('10.1101/2025.09.12.675873');
      }
      expect(result.unavailable).toBeUndefined();
    });

    it('handles a mixed DOI batch — some resolve to PMC, some do not', async () => {
      withEpmcAndUnpaywall();
      mockIdConvert.mockResolvedValue([
        { 'requested-id': '10.1/inpmc', pmcid: 'PMC500', pmid: '500' },
        { 'requested-id': '10.1/notinpmc', errmsg: 'Identifier not found in PMC' },
      ]);
      mockParsePmcArticle.mockReturnValue({
        pmcId: 'PMC500',
        pmcUrl: 'https://pmc.ncbi.nlm.nih.gov/articles/PMC500/',
        doi: '10.1/inpmc',
        title: 'In PMC',
        sections: [{ title: 'Introduction', text: 'Body.' }],
      });
      mockEFetch.mockResolvedValue([{ 'pmc-articleset': [{ article: [] }] }]);
      mockEpmcSearch.mockResolvedValue({ hits: [], hitCount: 0, cursorMark: '*' });
      mockUnpaywallResolve.mockResolvedValue({ kind: 'no-oa', reason: 'no oa' });

      const ctx = createMockContext({ errors: fetchFulltextTool.errors });
      const input = fetchFulltextTool.input.parse({ dois: ['10.1/inpmc', '10.1/notinpmc'] });
      const result = await fetchFulltextTool.handler(input, ctx);

      // Only the PMC-resolved DOI is fetched from PMC (digits only).
      expect(mockEFetch).toHaveBeenCalledWith(
        { db: 'pmc', id: '500', retmode: 'xml' },
        expect.objectContaining({ retmode: 'xml' }),
      );
      expect(result.totalReturned).toBe(1);
      expect(result.articles[0]?.source).toBe('pmc');
      if (result.articles[0]?.source === 'pmc') {
        expect(result.articles[0].doi).toBe('10.1/inpmc');
      }
      // Only the unresolved DOI is unavailable, keyed by its original string.
      expect(result.unavailable).toEqual([
        {
          id: '10.1/notinpmc',
          idType: 'doi',
          reason: 'no-oa',
          triedTiers: [
            { tier: 'pmc', outcome: 'not-attempted', detail: 'DOI has no PMC counterpart' },
            { tier: 'europepmc', outcome: 'miss' },
            { tier: 'unpaywall', outcome: 'no-oa', detail: 'no oa' },
          ],
        },
      ]);
    });

    it('routes a converter-resolved DOI to Unpaywall when PMC EFetch misses the PMCID', async () => {
      withEpmcAndUnpaywall();
      mockIdConvert.mockResolvedValue([{ 'requested-id': '10.1/x', pmcid: 'PMC777', pmid: '777' }]);
      // PMC returns no article for the resolved PMCID — the chain must continue,
      // keyed by the original DOI.
      mockEFetch.mockResolvedValue([{ 'pmc-articleset': [] }]);
      mockEpmcSearch.mockResolvedValue({ hits: [], hitCount: 0, cursorMark: '*' });
      mockUnpaywallResolve.mockResolvedValue({
        kind: 'found',
        location: { url: 'https://repo.example.org/paper' },
      });
      mockUnpaywallFetchContent.mockResolvedValue({
        kind: 'html',
        fetchedUrl: 'https://repo.example.org/paper',
        body: '<html><body>Body</body></html>',
      });
      mockHtmlExtract.mockResolvedValue({ content: 'Body content' });

      const ctx = createMockContext({ errors: fetchFulltextTool.errors });
      const input = fetchFulltextTool.input.parse({ dois: ['10.1/x'] });
      const result = await fetchFulltextTool.handler(input, ctx);

      // Unpaywall is queried with the original DOI.
      expect(mockUnpaywallResolve).toHaveBeenCalledWith(
        '10.1/x',
        expect.any(AbortSignal),
        ANY_DEADLINE,
      );
      expect(result.totalReturned).toBe(1);
      const article = result.articles[0];
      expect(article?.source).toBe('unpaywall');
      if (article?.source === 'unpaywall') {
        expect(article.doi).toBe('10.1/x');
      }
      expect(result.unavailable).toBeUndefined();
    });

    it('falls through when the ID Converter returns no record for a DOI', async () => {
      withEpmcAndUnpaywall();
      mockIdConvert.mockResolvedValue([]);
      mockEpmcSearch.mockResolvedValue({ hits: [], hitCount: 0, cursorMark: '*' });
      mockUnpaywallResolve.mockResolvedValue({ kind: 'no-oa', reason: 'no oa' });

      const ctx = createMockContext({ errors: fetchFulltextTool.errors });
      const input = fetchFulltextTool.input.parse({ dois: ['10.1/ghost'] });
      const result = await fetchFulltextTool.handler(input, ctx);

      expect(result.unavailable).toEqual([
        {
          id: '10.1/ghost',
          idType: 'doi',
          reason: 'no-oa',
          triedTiers: [
            {
              tier: 'pmc',
              outcome: 'not-attempted',
              detail: 'ID Converter returned no record for this DOI',
            },
            { tier: 'europepmc', outcome: 'miss' },
            { tier: 'unpaywall', outcome: 'no-oa', detail: 'no oa' },
          ],
        },
      ]);
    });
  });

  describe('section-filter miss notice (issue #80)', () => {
    it('emits a recovery notice when a sections filter matches no sections', async () => {
      // The article has real body and back-matter sections, but the requested
      // filter matches none of them — the sections come back empty because of
      // the filter, not an upstream absence. The article is still returned (not
      // an error). (#206)
      mockParsePmcArticle.mockReturnValue({
        pmcId: 'PMC3531190',
        pmcUrl: 'https://pmc.ncbi.nlm.nih.gov/articles/PMC3531190/',
        title: 'Article with real sections',
        sections: [
          { title: 'Introduction', text: 'Intro body.' },
          { title: 'Methods', text: 'Methods body.' },
        ],
        backSections: [{ title: 'Acknowledgments', text: 'We thank the lab.' }],
      });
      mockEFetch.mockResolvedValue([{ 'pmc-articleset': [{ article: [] }] }]);

      const ctx = createMockContext({ errors: fetchFulltextTool.errors });
      const input = fetchFulltextTool.input.parse({
        pmcids: ['PMC3531190'],
        sections: ['DefinitelyNotARealSectionName'],
      });
      const result = await fetchFulltextTool.handler(input, ctx);

      // Success behavior preserved: the article is returned with no sections,
      // back matter included.
      expect(result.totalReturned).toBe(1);
      const article = result.articles[0];
      expect(article?.source).toBe('pmc');
      if (article?.source === 'pmc') {
        expect(article.sections).toEqual([]);
      }

      const notice = getEnrichment(ctx).notice;
      expect(notice).toBeDefined();
      expect(notice).toContain('DefinitelyNotARealSectionName');
      expect(notice).toContain('PMC3531190');
      expect(notice).toContain('every section, back matter included, was filtered out');
      expect(notice).toMatch(/Retry without `sections`/);
      expect(notice).toContain(
        "To list this article's section and subsection headings first, call again with",
      );
    });

    it('does not emit a notice when the sections filter matches', async () => {
      mockParsePmcArticle.mockReturnValue({
        pmcId: 'PMC3531190',
        pmcUrl: 'https://pmc.ncbi.nlm.nih.gov/articles/PMC3531190/',
        title: 'Article with real sections',
        sections: [
          { title: 'Introduction', text: 'Intro body.' },
          { title: 'Methods', text: 'Methods body.' },
        ],
      });
      mockEFetch.mockResolvedValue([{ 'pmc-articleset': [{ article: [] }] }]);

      const ctx = createMockContext({ errors: fetchFulltextTool.errors });
      const input = fetchFulltextTool.input.parse({
        pmcids: ['PMC3531190'],
        sections: ['Introduction'],
      });
      const result = await fetchFulltextTool.handler(input, ctx);

      expect(result.totalReturned).toBe(1);
      const article = result.articles[0];
      if (article?.source === 'pmc') {
        expect(article.sections).toEqual([{ title: 'Introduction', text: 'Intro body.' }]);
      }
      expect(getEnrichment(ctx).notice).toBeUndefined();
    });

    it('names only the nonblank terms when an empty element rides along with a term that misses (#186)', async () => {
      // An empty element used to match every titled section, so the miss was
      // never reported at all. It is skipped now, and the notice names the term
      // that actually filtered.
      mockParsePmcArticle.mockReturnValue({
        pmcId: 'PMC3531190',
        pmcUrl: 'https://pmc.ncbi.nlm.nih.gov/articles/PMC3531190/',
        title: 'Article with real sections',
        sections: [
          { title: 'Introduction', text: 'Intro body.' },
          { title: 'Methods', text: 'Methods body.' },
        ],
      });
      mockEFetch.mockResolvedValue([{ 'pmc-articleset': [{ article: [] }] }]);

      const ctx = createMockContext({ errors: fetchFulltextTool.errors });
      const input = fetchFulltextTool.input.parse({
        pmcids: ['PMC3531190'],
        sections: ['NoSuchSection', ''],
      });
      const result = await fetchFulltextTool.handler(input, ctx);

      const article = result.articles[0];
      expect(article?.source).toBe('pmc');
      if (article?.source === 'pmc') expect(article.sections).toEqual([]);
      expect(getEnrichment(ctx).notice).toContain('requested section filter (NoSuchSection) for');
    });

    it('does not emit a notice when no sections filter is provided', async () => {
      mockParsePmcArticle.mockReturnValue({
        pmcId: 'PMC3531190',
        pmcUrl: 'https://pmc.ncbi.nlm.nih.gov/articles/PMC3531190/',
        title: 'Article',
        sections: [{ title: 'Introduction', text: 'Intro body.' }],
      });
      mockEFetch.mockResolvedValue([{ 'pmc-articleset': [{ article: [] }] }]);

      const ctx = createMockContext({ errors: fetchFulltextTool.errors });
      const input = fetchFulltextTool.input.parse({ pmcids: ['PMC3531190'] });
      await fetchFulltextTool.handler(input, ctx);

      expect(getEnrichment(ctx).notice).toBeUndefined();
    });

    it('does not report a section-filter miss when the article had no body sections upstream', async () => {
      // Empty body is an upstream absence, not a filter miss. The record is
      // demoted as metadata-only (#86), so the notice names that recovery rather
      // than the section filter.
      mockParsePmcArticle.mockReturnValue({
        pmcId: 'PMC3531190',
        pmcUrl: 'https://pmc.ncbi.nlm.nih.gov/articles/PMC3531190/',
        title: 'Metadata-only article',
        sections: [],
      });
      mockEFetch.mockResolvedValue([{ 'pmc-articleset': [{ article: [] }] }]);

      const ctx = createMockContext({ errors: fetchFulltextTool.errors });
      const input = fetchFulltextTool.input.parse({
        pmcids: ['PMC3531190'],
        sections: ['Introduction'],
      });
      await fetchFulltextTool.handler(input, ctx);

      const notice = getEnrichment(ctx).notice;
      expect(notice).not.toMatch(/section filter/i);
      expect(notice).toContain('front matter');
    });

    it('emits the notice for an EPMC-served article whose sections filter misses', async () => {
      // PMID has no PMC counterpart, recovers via Europe PMC fullTextXML, and the
      // requested sections filter empties its body — the miss must be detected on
      // the EPMC stage too, not only the PMC EFetch stage.
      mockGetEpmcService.mockReturnValue({
        search: mockEpmcSearch,
        fullTextXml: mockEpmcFullTextXml,
        parseFullTextXml: mockEpmcParseFullTextXml,
      });
      mockIdConvert.mockResolvedValue([{ 'requested-id': '42', pmid: '42' }]);
      mockEpmcSearch.mockResolvedValue({
        hits: [{ id: '42', source: 'MED', pmid: '42', pmcid: 'PMC42', doi: '10.1/x', ...OA_PMC42 }],
        hitCount: 1,
        cursorMark: '*',
      });
      mockEpmcFullTextXml.mockResolvedValue({
        kind: 'found',
        xml: '<article/>',
        epmcId: 'PMC42',
        source: 'MED',
      });
      mockEpmcParseFullTextXml.mockReturnValue({ article: [{ body: [] }] });
      mockParsePmcArticle.mockReturnValue({
        pmcId: 'PMC42',
        pmcUrl: 'https://pmc.ncbi.nlm.nih.gov/articles/PMC42/',
        title: 'EPMC-served article',
        sections: [{ title: 'Background', text: 'Body' }],
      });

      const ctx = createMockContext({ errors: fetchFulltextTool.errors });
      const input = fetchFulltextTool.input.parse({ pmids: ['42'], sections: ['NoSuchSection'] });
      const result = await fetchFulltextTool.handler(input, ctx);

      expect(result.totalReturned).toBe(1);
      const article = result.articles[0];
      expect(article?.source).toBe('pmc');
      if (article?.source === 'pmc') {
        expect(article.viaSource).toBe('europepmc');
        expect(article.sections).toEqual([]);
      }

      const notice = getEnrichment(ctx).notice;
      expect(notice).toBeDefined();
      expect(notice).toContain('NoSuchSection');
      expect(notice).toContain('PMC42');
    });

    it('detects an EPMC-stage miss when an empty element rides along with the term (#186)', async () => {
      mockGetEpmcService.mockReturnValue({
        search: mockEpmcSearch,
        fullTextXml: mockEpmcFullTextXml,
        parseFullTextXml: mockEpmcParseFullTextXml,
      });
      mockIdConvert.mockResolvedValue([{ 'requested-id': '42', pmid: '42' }]);
      mockEpmcSearch.mockResolvedValue({
        hits: [{ id: '42', source: 'MED', pmid: '42', pmcid: 'PMC42', doi: '10.1/x', ...OA_PMC42 }],
        hitCount: 1,
        cursorMark: '*',
      });
      mockEpmcFullTextXml.mockResolvedValue({
        kind: 'found',
        xml: '<article/>',
        epmcId: 'PMC42',
        source: 'MED',
      });
      mockEpmcParseFullTextXml.mockReturnValue({ article: [{ body: [] }] });
      mockParsePmcArticle.mockReturnValue({
        pmcId: 'PMC42',
        pmcUrl: 'https://pmc.ncbi.nlm.nih.gov/articles/PMC42/',
        title: 'EPMC-served article',
        sections: [{ title: 'Background', text: 'Body' }],
      });

      const ctx = createMockContext({ errors: fetchFulltextTool.errors });
      const input = fetchFulltextTool.input.parse({
        pmids: ['42'],
        sections: ['', 'NoSuchSection'],
      });
      const result = await fetchFulltextTool.handler(input, ctx);

      const article = result.articles[0];
      expect(article?.source === 'pmc' && article.viaSource).toBe('europepmc');
      if (article?.source === 'pmc') expect(article.sections).toEqual([]);
      expect(getEnrichment(ctx).notice).toContain(
        'requested section filter (NoSuchSection) for article PMC42',
      );
    });
  });

  describe('section-filter terms that matched nothing beside terms that did (#298)', () => {
    /** The recovery sentence closing the notice, for one article or several. */
    const listHeadings = (whose: string) =>
      `To list ${whose} section and subsection headings, call again with \`overflowMode: "outline"\` and a small \`maxCharacters\`, without \`sections\`.`;

    /** PMC3531190's top-level headings, which carry no conclusion. */
    const PMC3531190 = {
      pmcId: 'PMC3531190',
      pmcUrl: 'https://pmc.ncbi.nlm.nih.gov/articles/PMC3531190/',
      title: 'Article with an introduction',
      sections: [
        { title: 'INTRODUCTION', text: 'Intro body.' },
        { title: 'MATERIALS AND METHODS', text: 'Methods body.' },
        { title: 'DISCUSSION', text: 'Discussion body.' },
      ],
    };

    /** PMC13749732 titles its results "Findings". */
    const PMC13749732 = {
      pmcId: 'PMC13749732',
      pmcUrl: 'https://pmc.ncbi.nlm.nih.gov/articles/PMC13749732/',
      title: 'Qualitative study',
      sections: [
        { title: 'Background', text: 'Background body.' },
        { title: 'Methods', text: 'Methods body.' },
        { title: 'Findings', text: 'Findings body.' },
        { title: 'Conclusion', text: 'Conclusion body.' },
      ],
    };

    /** PMC EFetch answering with one `<article>` per entry in `articles`, in order. */
    function servePmc(...articles: object[]) {
      for (const article of articles) mockParsePmcArticle.mockReturnValueOnce(article);
      mockEFetch.mockResolvedValue([{ 'pmc-articleset': articles.map(() => ({ article: [] })) }]);
    }

    function noticeOf(result: Awaited<ReturnType<typeof runToolContract>>): string | undefined {
      return (result.structuredContent as { notice?: string }).notice;
    }

    function textOf(result: Awaited<ReturnType<typeof runToolContract>>): string {
      return textBlocks(result.content as ContentBlock[])
        .map((b) => b.text)
        .join('\n');
    }

    function titlesOf(
      result: Awaited<ReturnType<typeof runToolContract>>,
    ): (string | undefined)[][] {
      const { articles } = result.structuredContent as { articles: { sections: DeepSection[] }[] };
      return articles.map((a) => a.sections.map((s) => s.title));
    }

    it('names the terms that matched no title in an article that kept a section', async () => {
      servePmc(PMC3531190);

      const result = await runToolContract(fetchFulltextTool, {
        pmcids: ['PMC3531190'],
        sections: ['introduction', 'conclusion', 'zzz'],
      });

      expect(titlesOf(result)).toEqual([['INTRODUCTION']]);
      const notice = `No section or subsection title in PMC3531190 matched the requested terms (conclusion, zzz); the other term matched. ${listHeadings("this article's")}`;
      expect(noticeOf(result)).toBe(notice);
      expect(textOf(result)).toContain(notice);
    });

    it('names one unmatched term in the singular, beside the one that matched', async () => {
      servePmc(PMC13749732);

      const result = await runToolContract(fetchFulltextTool, {
        pmcids: ['PMC13749732'],
        sections: ['Methods', 'Results'],
      });

      expect(titlesOf(result)).toEqual([['Methods']]);
      const notice = `No section or subsection title in PMC13749732 matched the requested term (Results); the other term matched. ${listHeadings("this article's")}`;
      expect(noticeOf(result)).toBe(notice);
      expect(textOf(result)).toContain(notice);
    });

    it('names each article its own unmatched terms, and keeps the all-terms notice for an article every term missed', async () => {
      servePmc(PMC3531190, PMC13749732);

      const result = await runToolContract(fetchFulltextTool, {
        pmcids: ['PMC3531190', 'PMC13749732'],
        sections: ['introduction', 'results', 'zzz'],
      });

      expect(titlesOf(result)).toEqual([['INTRODUCTION'], []]);
      const notice = noticeOf(result);
      expect(notice).toBe(
        `No section or subsection title, at any nesting depth, matched the requested section filter (introduction, results, zzz) for article PMC13749732. The full text was retrieved but every section, back matter included, was filtered out. Retry without \`sections\`. To list this article's section and subsection headings first, call again with \`overflowMode: "outline"\` and a small \`maxCharacters\`, without \`sections\`. No section or subsection title in PMC3531190 matched the requested terms (results, zzz); the other term matched. ${listHeadings("this article's")}`,
      );
      expect(textOf(result)).toContain(notice);
    });

    it('lists several articles in the order articles lists them, under one closing sentence', async () => {
      // PMC EFetch answers in the reverse of the request order.
      servePmc(PMC13749732, PMC3531190);

      const result = await runToolContract(fetchFulltextTool, {
        pmcids: ['PMC3531190', 'PMC13749732'],
        sections: ['methods', 'discussion', 'findings'],
      });

      expect(titlesOf(result)).toEqual([
        ['MATERIALS AND METHODS', 'DISCUSSION'],
        ['Methods', 'Findings'],
      ]);
      const notice = `No section or subsection title in PMC3531190 matched the requested term (findings); the other terms matched. No section or subsection title in PMC13749732 matched the requested term (discussion); the other terms matched. ${listHeadings("these articles'")}`;
      expect(noticeOf(result)).toBe(notice);
      expect(textOf(result)).toContain(notice);
    });

    it('counts a term matching a nested subsection or only a back-matter title as matched', async () => {
      servePmc({
        pmcId: 'PMC9575052',
        pmcUrl: 'https://pmc.ncbi.nlm.nih.gov/articles/PMC9575052/',
        title: 'Article with nested results',
        sections: [
          { title: 'INTRODUCTION', text: 'Intro body.' },
          {
            title: 'RESULTS',
            text: 'Results body.',
            subsections: [{ title: 'Demographics', text: 'Demographics body.' }],
          },
        ],
        backSections: [{ title: 'Acknowledgments', text: 'We thank the lab.' }],
      });

      const result = await runToolContract(fetchFulltextTool, {
        pmcids: ['PMC9575052'],
        sections: ['Demographics', 'acknowledg', 'zzz'],
      });

      expect(titlesOf(result)).toEqual([['RESULTS', 'Acknowledgments']]);
      expect(noticeOf(result)).toBe(
        `No section or subsection title in PMC9575052 matched the requested term (zzz); the other terms matched. ${listHeadings("this article's")}`,
      );
    });

    it('does not name a term whose only match maxSections cut', async () => {
      servePmc(PMC3531190);

      const result = await runToolContract(fetchFulltextTool, {
        pmcids: ['PMC3531190'],
        sections: ['introduction', 'discussion'],
        maxSections: 1,
      });

      expect(titlesOf(result)).toEqual([['INTRODUCTION']]);
      const notice = noticeOf(result);
      expect(notice).toContain('`maxSections` (1) kept the first 1 of 2 top-level sections');
      expect(notice).not.toContain('matched the requested term');
    });

    it('emits no section-filter notice when every term matches', async () => {
      servePmc(PMC3531190);

      const result = await runToolContract(fetchFulltextTool, {
        pmcids: ['PMC3531190'],
        sections: ['introduction', 'discussion'],
      });

      expect(titlesOf(result)).toEqual([['INTRODUCTION', 'DISCUSSION']]);
      expect(noticeOf(result)).toBeUndefined();
    });

    it('names the unmatched terms for a Europe PMC-served article', async () => {
      mockGetEpmcService.mockReturnValue({
        search: mockEpmcSearch,
        fullTextXml: mockEpmcFullTextXml,
        parseFullTextXml: mockEpmcParseFullTextXml,
      });
      mockIdConvert.mockResolvedValue([{ 'requested-id': '42', pmid: '42' }]);
      mockEpmcSearch.mockResolvedValue({
        hits: [{ id: '42', source: 'MED', pmid: '42', pmcid: 'PMC42', doi: '10.1/x', ...OA_PMC42 }],
        hitCount: 1,
        cursorMark: '*',
      });
      mockEpmcFullTextXml.mockResolvedValue({
        kind: 'found',
        xml: '<article/>',
        epmcId: 'PMC42',
        source: 'MED',
      });
      mockEpmcParseFullTextXml.mockReturnValue({ article: [{ body: [] }] });
      mockParsePmcArticle.mockReturnValue({
        pmcId: 'PMC42',
        pmcUrl: 'https://pmc.ncbi.nlm.nih.gov/articles/PMC42/',
        title: 'EPMC-served article',
        sections: [{ title: 'Background', text: 'Body' }],
      });

      const result = await runToolContract(fetchFulltextTool, {
        pmids: ['42'],
        sections: ['background', 'zzz'],
      });

      const { articles } = result.structuredContent as { articles: { viaSource: string }[] };
      expect(articles.map((a) => a.viaSource)).toEqual(['europepmc']);
      expect(titlesOf(result)).toEqual([['Background']]);
      const notice = `No section or subsection title in PMC42 matched the requested term (zzz); the other term matched. ${listHeadings("this article's")}`;
      expect(noticeOf(result)).toBe(notice);
      expect(textOf(result)).toContain(notice);
    });

    it.each([
      [
        'every term missed',
        ['zzz'],
        'matched the requested section filter',
        'matched the requested section filter (zzz) for article PMC3531190.',
        'PMC3531190, PMC13749732',
      ],
      [
        'some terms missed',
        ['methods', 'zzz'],
        'matched the requested term',
        'No section or subsection title in PMC3531190 matched the requested term (zzz)',
        'title in PMC13749732',
      ],
    ])(
      'names no article maxResponseCharacters deferred when %s',
      async (_label, sections, sentence, keptMiss, deferredMiss) => {
        const both = () => servePmc(PMC3531190, PMC13749732);
        both();
        const probe = await runToolContract(fetchFulltextTool, {
          pmcids: ['PMC3531190', 'PMC13749732'],
          sections,
          maxResponseCharacters: 1,
        });
        // Nothing fits under a one-character ceiling, so both articles are deferred.
        const { deferred } = probe.structuredContent as {
          deferred: { ids: string[]; nextDeferredCharacters: number };
        };
        expect(deferred.ids).toEqual(['PMC3531190', 'PMC13749732']);
        expect(noticeOf(probe)).not.toContain(sentence);

        // A ceiling the first article fits returns it and defers the second.
        both();
        const result = await runToolContract(fetchFulltextTool, {
          pmcids: ['PMC3531190', 'PMC13749732'],
          sections,
          maxResponseCharacters: deferred.nextDeferredCharacters,
        });
        expect((result.structuredContent as { deferred: { ids: string[] } }).deferred.ids).toEqual([
          'PMC13749732',
        ]);
        expect(noticeOf(result)).toContain(keptMiss);
        expect(noticeOf(result)).not.toContain(deferredMiss);
        expect(textOf(result)).toContain(keptMiss);
      },
    );
  });

  describe('Europe PMC query shapes (issue #85)', () => {
    function withEpmcMock() {
      mockGetEpmcService.mockReturnValue({
        search: mockEpmcSearch,
        fullTextXml: mockEpmcFullTextXml,
        parseFullTextXml: mockEpmcParseFullTextXml,
      });
    }

    it('searches by unquoted EXT_ID on the pmids branch', async () => {
      // Europe PMC matches zero records for `EXT_ID:"<pmid>" AND SRC:MED`; the
      // quotes only survive while no `AND SRC:` clause follows.
      withEpmcMock();
      mockIdConvert.mockResolvedValue([{ 'requested-id': '23193287', pmid: '23193287' }]);
      mockEFetchBy({ pubmedDois: {} });
      mockEpmcSearch.mockResolvedValue({ hits: [], hitCount: 0, cursorMark: '*' });

      const ctx = createMockContext({ errors: fetchFulltextTool.errors });
      const input = fetchFulltextTool.input.parse({ pmids: ['23193287'] });
      await fetchFulltextTool.handler(input, ctx);

      expect(mockEpmcSearch).toHaveBeenCalledWith(
        expect.objectContaining({ query: 'EXT_ID:23193287 AND SRC:MED' }),
      );
    });

    it('searches by unquoted PMCID with no source filter on the pmcids branch', async () => {
      // `AND SRC:PMC` excludes the record it is meant to find — EPMC's canonical
      // entry for a PMC-indexed article has `source: MED` and carries the PMCID
      // as a field.
      withEpmcMock();
      mockEFetch.mockResolvedValue([{ 'pmc-articleset': [] }]);
      mockEpmcSearch.mockResolvedValue({ hits: [], hitCount: 0, cursorMark: '*' });

      const ctx = createMockContext({ errors: fetchFulltextTool.errors });
      const input = fetchFulltextTool.input.parse({ pmcids: ['PMC3531190'] });
      await fetchFulltextTool.handler(input, ctx);

      expect(mockEpmcSearch).toHaveBeenCalledWith(
        expect.objectContaining({ query: 'PMCID:PMC3531190' }),
      );
      const query = mockEpmcSearch.mock.calls[0]?.[0]?.query as string;
      expect(query).not.toContain('SRC:');
      expect(query).not.toContain('"');
    });

    it('keeps the DOI quoted on the dois branch', async () => {
      // DOIs carry slashes and dots, so `DOI:"..."` is the shape that matches.
      withEpmcMock();
      mockIdConvert.mockResolvedValue([
        { 'requested-id': '10.1523/JNEUROSCI.3043-08.2008', errmsg: 'Identifier not found in PMC' },
      ]);
      mockEpmcSearch.mockResolvedValue({ hits: [], hitCount: 0, cursorMark: '*' });

      const ctx = createMockContext({ errors: fetchFulltextTool.errors });
      const input = fetchFulltextTool.input.parse({ dois: ['10.1523/JNEUROSCI.3043-08.2008'] });
      await fetchFulltextTool.handler(input, ctx);

      expect(mockEpmcSearch).toHaveBeenCalledWith(
        expect.objectContaining({ query: 'DOI:"10.1523/JNEUROSCI.3043-08.2008"' }),
      );
    });
  });

  describe('metadata-only records (issue #86)', () => {
    function withEpmcAndUnpaywall() {
      mockGetEpmcService.mockReturnValue({
        search: mockEpmcSearch,
        fullTextXml: mockEpmcFullTextXml,
        parseFullTextXml: mockEpmcParseFullTextXml,
      });
      mockGetUnpaywallService.mockReturnValue({
        resolve: mockUnpaywallResolve,
        fetchContent: mockUnpaywallFetchContent,
      });
    }

    /** PMC EFetch shape for a publisher that blocks full-text XML: an
     *  `<article>` with populated front matter and no `<body>`. */
    function withBodylessPmcArticle(pmcId: string, doi: string) {
      mockParsePmcArticle.mockReturnValue({
        pmcId,
        pmcUrl: `https://pmc.ncbi.nlm.nih.gov/articles/${pmcId}/`,
        doi,
        title: 'Publisher blocks XML download',
        abstract: 'Abstract text.',
        sections: [],
      });
      mockEFetch.mockResolvedValue([{ 'pmc-articleset': [{ article: [] }] }]);
    }

    it('does not count a bodyless PMC article as a hit and recovers it via Unpaywall', async () => {
      withEpmcAndUnpaywall();
      withBodylessPmcArticle('PMC2600426', '10.1523/JNEUROSCI.3043-08.2008');
      mockEpmcSearch.mockResolvedValue({
        hits: [
          {
            id: '19052211',
            source: 'MED',
            pmid: '19052211',
            pmcid: 'PMC2600426',
            doi: '10.1523/jneurosci.3043-08.2008',
            ...openAccess('PMC2600426'),
          },
        ],
        hitCount: 1,
        cursorMark: '*',
      });
      mockEpmcFullTextXml.mockResolvedValue({ kind: 'not-available', reason: 'no XML' });
      mockUnpaywallResolve.mockResolvedValue({
        kind: 'found',
        location: {
          url: 'https://www.jneurosci.org/content/28/49/13202',
          url_for_pdf: 'https://www.jneurosci.org/content/jneuro/28/49/13202.full.pdf',
          host_type: 'publisher',
          version: 'publishedVersion',
        },
      });
      mockUnpaywallFetchContent.mockResolvedValue({
        kind: 'pdf',
        fetchedUrl: 'https://www.jneurosci.org/content/jneuro/28/49/13202.full.pdf',
        body: new Uint8Array([0x25, 0x50, 0x44, 0x46]),
      });
      mockPdfExtractText.mockResolvedValue({ totalPages: 12, text: 'Recovered body text' });

      const ctx = createMockContext({ errors: fetchFulltextTool.errors });
      const input = fetchFulltextTool.input.parse({ pmcids: ['PMC2600426'] });
      const result = await fetchFulltextTool.handler(input, ctx);

      expect(result.totalReturned).toBe(1);
      const article = result.articles[0];
      expect(article?.source).toBe('unpaywall');
      if (article?.source === 'unpaywall') {
        expect(article.content).toBe('Recovered body text');
        expect(article.version).toBe('publishedVersion');
      }
      expect(result.unavailable).toBeUndefined();
      // Recovered — the metadata-only notice is for records nothing recovers. The
      // notice left says Europe PMC had no text for a record it marks open access.
      const { notice } = getEnrichment(ctx);
      expect(notice).not.toContain('No body text could be retrieved');
      expect(notice).toContain('PMC2600426 (europepmc:no-fulltext, no XML)');
    });

    it('keeps the bodyless PMC record in triedTiers and the recovery notice when nothing recovers it', async () => {
      // EPMC and Unpaywall are both unconfigured, so `reason` stays the content
      // signal PMC reported, `triedTiers` keeps pmc:no-body, `unqueriedTiers`
      // records the cut-short search, and the metadata-only recovery notice is
      // unaffected (#86, #110).
      withBodylessPmcArticle('PMC2600426', '10.1523/JNEUROSCI.3043-08.2008');

      const ctx = createMockContext({ errors: fetchFulltextTool.errors });
      const input = fetchFulltextTool.input.parse({ pmcids: ['PMC2600426'] });
      const result = await fetchFulltextTool.handler(input, ctx);

      expect(result.totalReturned).toBe(0);
      expect(result.articles).toEqual([]);
      expect(result.unavailable).toEqual([
        {
          id: 'PMC2600426',
          idType: 'pmcid',
          reason: 'no-body',
          triedTiers: [
            {
              tier: 'pmc',
              outcome: 'no-body',
              detail: 'PMC returned front matter and abstract only, with no body sections',
            },
            { tier: 'europepmc', outcome: 'not-attempted', detail: 'EUROPEPMC_ENABLED=false' },
            { tier: 'unpaywall', outcome: 'not-attempted', detail: 'UNPAYWALL_EMAIL is not set' },
          ],
          unqueriedTiers: ['europepmc', 'unpaywall'],
        },
      ]);

      const notice = getEnrichment(ctx).notice;
      expect(notice).toContain('PMC2600426');
      // `pubmed_fetch_articles` rejects a PMCID, so the notice names the conversion first.
      expect(notice).toContain(
        'use `pubmed_fetch_articles` for the abstract and metadata (it takes PMIDs: convert a PMCID with `pubmed_convert_ids` first).',
      );
    });

    it('demotes a bodyless EPMC fullTextXML to no-body and continues the chain', async () => {
      withEpmcAndUnpaywall();
      mockIdConvert.mockResolvedValue([{ 'requested-id': '42', pmid: '42' }]);
      mockEFetchBy({ pubmedDois: { '42': '10.1000/example' } });
      mockEpmcSearch.mockResolvedValue({
        hits: [
          {
            id: '42',
            source: 'MED',
            pmid: '42',
            pmcid: 'PMC42',
            doi: '10.1000/example',
            ...OA_PMC42,
          },
        ],
        hitCount: 1,
        cursorMark: '*',
      });
      mockEpmcFullTextXml.mockResolvedValue({
        kind: 'found',
        xml: '<article/>',
        epmcId: 'PMC42',
        source: 'MED',
      });
      mockEpmcParseFullTextXml.mockReturnValue({ article: [{ front: [] }] });
      mockParsePmcArticle.mockReturnValue({
        pmcId: 'PMC42',
        pmcUrl: 'https://pmc.ncbi.nlm.nih.gov/articles/PMC42/',
        title: 'EPMC front matter only',
        sections: [],
      });
      mockUnpaywallResolve.mockResolvedValue({
        kind: 'no-oa',
        reason: 'No open-access copy indexed',
      });

      const ctx = createMockContext({ errors: fetchFulltextTool.errors });
      const input = fetchFulltextTool.input.parse({ pmids: ['42'] });
      const result = await fetchFulltextTool.handler(input, ctx);

      expect(result.totalReturned).toBe(0);
      expect(result.unavailable?.[0]?.triedTiers).toEqual([
        { tier: 'pmc', outcome: 'not-attempted', detail: 'PMID has no PMC counterpart' },
        {
          tier: 'europepmc',
          outcome: 'no-body',
          detail: 'EPMC fullTextXML carried front matter and abstract only, with no body sections',
        },
        { tier: 'unpaywall', outcome: 'no-oa', detail: 'No open-access copy indexed' },
      ]);
      const notice = getEnrichment(ctx).notice;
      expect(notice).toContain('No body text could be retrieved for article 42 —');
      // A PMID goes to `pubmed_fetch_articles` as it is: no conversion step is named.
      expect(notice).toContain('use `pubmed_fetch_articles` for the abstract and metadata.');
    });
  });

  describe('pmcids branch reaches Unpaywall (issue #88)', () => {
    function withEpmcAndUnpaywall() {
      mockGetEpmcService.mockReturnValue({
        search: mockEpmcSearch,
        fullTextXml: mockEpmcFullTextXml,
        parseFullTextXml: mockEpmcParseFullTextXml,
      });
      mockGetUnpaywallService.mockReturnValue({
        resolve: mockUnpaywallResolve,
        fetchContent: mockUnpaywallFetchContent,
      });
    }

    it('uses the DOI from the EPMC hit when EPMC has no fullTextXML', async () => {
      withEpmcAndUnpaywall();
      mockEFetch.mockResolvedValue([{ 'pmc-articleset': [] }]);
      mockEpmcSearch.mockResolvedValue({
        hits: [
          {
            id: '19052211',
            source: 'MED',
            pmid: '19052211',
            pmcid: 'PMC2600426',
            doi: '10.1523/jneurosci.3043-08.2008',
            ...openAccess('PMC2600426'),
          },
        ],
        hitCount: 1,
        cursorMark: '*',
      });
      mockEpmcFullTextXml.mockResolvedValue({ kind: 'not-available', reason: 'no XML' });
      mockUnpaywallResolve.mockResolvedValue({
        kind: 'found',
        location: { url: 'https://repo.example.org/paper' },
      });
      mockUnpaywallFetchContent.mockResolvedValue({
        kind: 'html',
        fetchedUrl: 'https://repo.example.org/paper',
        body: '<html><body>Body</body></html>',
      });
      mockHtmlExtract.mockResolvedValue({ content: 'Body content' });

      const ctx = createMockContext({ errors: fetchFulltextTool.errors });
      const input = fetchFulltextTool.input.parse({ pmcids: ['PMC2600426'] });
      const result = await fetchFulltextTool.handler(input, ctx);

      expect(mockUnpaywallResolve).toHaveBeenCalledWith(
        '10.1523/jneurosci.3043-08.2008',
        expect.any(AbortSignal),
        ANY_DEADLINE,
      );
      // The EPMC hit already carried the DOI — no ID Converter round-trip.
      expect(mockIdConvert).not.toHaveBeenCalled();
      expect(result.totalReturned).toBe(1);
      expect(result.articles[0]?.source).toBe('unpaywall');
      expect(result.unavailable).toBeUndefined();
    });

    it('falls back to the PMC ID Converter when EPMC never resolved the record', async () => {
      withEpmcAndUnpaywall();
      mockEFetch.mockResolvedValue([{ 'pmc-articleset': [] }]);
      mockEpmcSearch.mockResolvedValue({ hits: [], hitCount: 0, cursorMark: '*' });
      mockIdConvert.mockResolvedValue([
        {
          'requested-id': 'PMC2600426',
          pmcid: 'PMC2600426',
          pmid: '19052211',
          doi: '10.1523/JNEUROSCI.3043-08.2008',
        },
      ]);
      mockUnpaywallResolve.mockResolvedValue({
        kind: 'found',
        location: { url_for_pdf: 'https://repo.example.org/paper.pdf' },
      });
      mockUnpaywallFetchContent.mockResolvedValue({
        kind: 'pdf',
        fetchedUrl: 'https://repo.example.org/paper.pdf',
        body: new Uint8Array([0x25, 0x50, 0x44, 0x46]),
      });
      mockPdfExtractText.mockResolvedValue({ totalPages: 12, text: 'Paper text' });

      const ctx = createMockContext({ errors: fetchFulltextTool.errors });
      const input = fetchFulltextTool.input.parse({ pmcids: ['PMC2600426'] });
      const result = await fetchFulltextTool.handler(input, ctx);

      expect(mockIdConvert).toHaveBeenCalledWith(
        ['PMC2600426'],
        'pmcid',
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      );
      expect(mockUnpaywallResolve).toHaveBeenCalledWith(
        '10.1523/JNEUROSCI.3043-08.2008',
        expect.any(AbortSignal),
        ANY_DEADLINE,
      );
      expect(result.totalReturned).toBe(1);
      expect(result.articles[0]?.source).toBe('unpaywall');
    });

    it('reports a PMCID no tier indexes as not-found without calling Unpaywall for a missing DOI', async () => {
      withEpmcAndUnpaywall();
      mockEFetch.mockResolvedValue([{ 'pmc-articleset': [] }]);
      mockEpmcSearch.mockResolvedValue({ hits: [], hitCount: 0, cursorMark: '*' });
      mockIdConvert.mockResolvedValue([{ 'requested-id': 'PMC999', pmcid: 'PMC999', pmid: '999' }]);

      const ctx = createMockContext({ errors: fetchFulltextTool.errors });
      const input = fetchFulltextTool.input.parse({ pmcids: ['PMC999'] });
      const result = await fetchFulltextTool.handler(input, ctx);

      expect(mockUnpaywallResolve).not.toHaveBeenCalled();
      expect(result.unavailable).toEqual([
        {
          id: 'PMC999',
          idType: 'pmcid',
          reason: 'not-found',
          triedTiers: [
            { tier: 'pmc', outcome: 'miss' },
            { tier: 'europepmc', outcome: 'miss' },
            { tier: 'unpaywall', outcome: 'no-doi' },
          ],
        },
      ]);
    });

    it('still records not-attempted when Unpaywall is unconfigured', async () => {
      mockGetEpmcService.mockReturnValue({
        search: mockEpmcSearch,
        fullTextXml: mockEpmcFullTextXml,
        parseFullTextXml: mockEpmcParseFullTextXml,
      });
      mockEFetch.mockResolvedValue([{ 'pmc-articleset': [] }]);
      mockEpmcSearch.mockResolvedValue({ hits: [], hitCount: 0, cursorMark: '*' });

      const ctx = createMockContext({ errors: fetchFulltextTool.errors });
      const input = fetchFulltextTool.input.parse({ pmcids: ['PMC999'] });
      const result = await fetchFulltextTool.handler(input, ctx);

      expect(mockIdConvert).not.toHaveBeenCalled();
      expect(result.unavailable?.[0]?.triedTiers.at(-1)).toEqual({
        tier: 'unpaywall',
        outcome: 'not-attempted',
        detail: 'UNPAYWALL_EMAIL is not set',
      });
    });
  });

  describe('pmcids branch backlinks the requested PMC ID (issue #92)', () => {
    const RECOVERED = 'PMC3006432';
    const FAILED = 'PMC2600426';
    const RECOVERED_DOI = '10.1111/j.1530-0277.1989.tb00307.x';
    const FAILED_DOI = '10.1523/jneurosci.3043-08.2008';

    /**
     * Both PMCIDs miss PMC EFetch and are indexed by EPMC with a DOI but no
     * fullTextXML, so both reach Unpaywall. Only the first one downloads.
     */
    function mockPartiallyRecoveredBatch() {
      mockGetEpmcService.mockReturnValue({
        search: mockEpmcSearch,
        fullTextXml: mockEpmcFullTextXml,
        parseFullTextXml: mockEpmcParseFullTextXml,
      });
      mockGetUnpaywallService.mockReturnValue({
        resolve: mockUnpaywallResolve,
        fetchContent: mockUnpaywallFetchContent,
      });
      mockEFetch.mockResolvedValue([{ 'pmc-articleset': [] }]);
      mockEpmcSearch.mockImplementation(async ({ query }: { query: string }) => {
        const [id, doi] = query.includes(RECOVERED)
          ? [RECOVERED, RECOVERED_DOI]
          : [FAILED, FAILED_DOI];
        return {
          hits: [{ id, source: 'MED', pmcid: id, doi, ...openAccess(id) }],
          hitCount: 1,
          cursorMark: '*',
        };
      });
      mockEpmcFullTextXml.mockResolvedValue({ kind: 'not-available', reason: 'no XML' });
      mockUnpaywallResolve.mockImplementation(async (doi: string) => ({
        kind: 'found',
        location: { url: `https://oa.example.org/${doi}` },
      }));
      mockUnpaywallFetchContent.mockImplementation(async (location: { url: string }) => {
        if (location.url.includes(FAILED_DOI)) throw new Error('403 Forbidden');
        return { kind: 'html', fetchedUrl: location.url, body: '<html>body</html>' };
      });
      mockHtmlExtract.mockResolvedValue({ content: 'Recovered body', wordCount: 2321 });
    }

    it('keys a recovered article to the PMC ID it was requested under', async () => {
      mockPartiallyRecoveredBatch();

      const ctx = createMockContext({ errors: fetchFulltextTool.errors });
      const input = fetchFulltextTool.input.parse({ pmcids: [RECOVERED, FAILED] });
      const result = await fetchFulltextTool.handler(input, ctx);

      expect(result.totalReturned).toBe(1);
      const article = result.articles[0];
      expect(article).toMatchObject({
        source: 'unpaywall',
        pmcId: RECOVERED,
        doi: RECOVERED_DOI,
      });
      // The failure is keyed by PMCID; the success must be too, or the caller
      // cannot map either result back to what it asked for.
      expect(result.unavailable).toHaveLength(1);
      expect(result.unavailable?.[0]).toMatchObject({
        id: FAILED,
        idType: 'pmcid',
        reason: 'fetch-failed',
      });
    });

    it('renders the requested PMC ID in content[] for structuredContent parity', async () => {
      mockPartiallyRecoveredBatch();

      const ctx = createMockContext({ errors: fetchFulltextTool.errors });
      const input = fetchFulltextTool.input.parse({ pmcids: [RECOVERED, FAILED] });
      const result = await fetchFulltextTool.handler(input, ctx);
      const text = textBlocks(fetchFulltextTool.format!(result))[0]?.text ?? '';

      expect(text).toContain(`**PMCID:** ${RECOVERED}`);
      expect(text).toContain(`[pmcid] ${FAILED}`);
    });

    it('leaves pmcId absent for the pmids branch', async () => {
      mockGetUnpaywallService.mockReturnValue({
        resolve: mockUnpaywallResolve,
        fetchContent: mockUnpaywallFetchContent,
      });
      mockIdConvert.mockResolvedValue([{ pmid: '42', doi: '10.1000/example' }]);
      mockUnpaywallResolve.mockResolvedValue({
        kind: 'found',
        location: { url: 'https://oa.example.org/paper' },
      });
      mockUnpaywallFetchContent.mockResolvedValue({
        kind: 'html',
        fetchedUrl: 'https://oa.example.org/paper',
        body: '<html>body</html>',
      });
      mockHtmlExtract.mockResolvedValue({ content: 'Body' });

      const ctx = createMockContext({ errors: fetchFulltextTool.errors });
      const input = fetchFulltextTool.input.parse({ pmids: ['42'] });
      const result = await fetchFulltextTool.handler(input, ctx);

      expect(result.articles[0]).toMatchObject({ source: 'unpaywall', pmid: '42' });
      expect(result.articles[0]).not.toHaveProperty('pmcId');
    });
  });

  describe('character budget (issue #81)', () => {
    /** Stage a single PMC article with the given body sections. */
    function stagePmcArticle(sections: unknown[]) {
      mockParsePmcArticle.mockReturnValue({
        pmcId: 'PMC81',
        pmcUrl: 'https://pmc.ncbi.nlm.nih.gov/articles/PMC81/',
        pmid: '4242',
        doi: '10.1000/budget',
        title: 'Budgeted Article',
        sections,
      });
      mockEFetch.mockResolvedValue([{ 'pmc-articleset': [{ article: [] }] }]);
    }

    function pmcSections(result: Awaited<ReturnType<typeof fetchFulltextTool.handler>>) {
      const article = result.articles[0];
      if (article?.source !== 'pmc') throw new Error('expected a pmc article');
      return article.sections;
    }

    function stageUnpaywallBody(content: string) {
      mockIdConvert.mockResolvedValue([{ 'requested-id': '42', pmid: '42' }]);
      mockEFetchBy({ pubmedDois: { '42': '10.1000/example' } });
      mockGetUnpaywallService.mockReturnValue({
        resolve: mockUnpaywallResolve,
        fetchContent: mockUnpaywallFetchContent,
      });
      mockUnpaywallResolve.mockResolvedValue({
        kind: 'found',
        location: { url: 'https://repo.example.org/paper' },
      });
      mockUnpaywallFetchContent.mockResolvedValue({
        kind: 'html',
        fetchedUrl: 'https://repo.example.org/paper',
        body: '<html><body>Long</body></html>',
      });
      mockHtmlExtract.mockResolvedValue({ title: 'A Paper', content });
    }

    it('returns the full body and no truncation metadata when no budget is requested', async () => {
      stagePmcArticle([{ title: 'Introduction', text: 'A'.repeat(5000) }]);

      const ctx = createMockContext({ errors: fetchFulltextTool.errors });
      const input = fetchFulltextTool.input.parse({ pmcids: ['PMC81'] });
      const result = await fetchFulltextTool.handler(input, ctx);

      expect(result.truncation).toBeUndefined();
      expect(pmcSections(result)[0]?.text).toHaveLength(5000);
      expect(getEnrichment(ctx).notice).toBeUndefined();
      expect(getEnrichment(ctx).truncated).toBeUndefined();
    });

    it('leaves the response untouched when the body exactly meets the budget', async () => {
      stagePmcArticle([{ title: 'Introduction', text: 'A'.repeat(100) }]);

      const ctx = createMockContext({ errors: fetchFulltextTool.errors });
      const input = fetchFulltextTool.input.parse({ pmcids: ['PMC81'], maxCharacters: 100 });
      const result = await fetchFulltextTool.handler(input, ctx);

      expect(result.truncation).toBeUndefined();
      expect(pmcSections(result)[0]?.text).toHaveLength(100);
    });

    it('truncates and reports counts when the body exceeds the budget by one character', async () => {
      stagePmcArticle([{ title: 'Introduction', text: 'A'.repeat(101) }]);

      const ctx = createMockContext({ errors: fetchFulltextTool.errors });
      const input = fetchFulltextTool.input.parse({ pmcids: ['PMC81'], maxCharacters: 100 });
      const result = await fetchFulltextTool.handler(input, ctx);

      expect(pmcSections(result)[0]?.text).toHaveLength(100);
      expect(result.truncation).toEqual({
        mode: 'truncate',
        maxCharacters: 100,
        originalCharacters: 101,
        returnedCharacters: 100,
        omittedSections: 0,
        articles: [
          {
            id: 'PMC81',
            source: 'pmc',
            originalCharacters: 101,
            returnedCharacters: 100,
            sections: [
              {
                title: 'Introduction',
                originalCharacters: 101,
                returnedCharacters: 100,
                truncated: true,
              },
            ],
          },
        ],
      });

      const notice = getEnrichment(ctx).notice;
      expect(notice).toContain('100 of 101 body characters');
      expect(notice).toContain('truncate mode');
      expect(getEnrichment(ctx).truncated).toBe(true);
    });

    it('drops sections past an exhausted budget and counts them as omitted', async () => {
      stagePmcArticle([
        { title: 'Introduction', text: 'A'.repeat(500) },
        { title: 'Methods', text: 'B'.repeat(300) },
      ]);

      const ctx = createMockContext({ errors: fetchFulltextTool.errors });
      const input = fetchFulltextTool.input.parse({ pmcids: ['PMC81'], maxCharacters: 200 });
      const result = await fetchFulltextTool.handler(input, ctx);

      const sections = pmcSections(result);
      expect(sections).toHaveLength(1);
      expect(sections[0]?.title).toBe('Introduction');
      expect(sections[0]?.text).toBe('A'.repeat(200));
      expect(result.truncation?.omittedSections).toBe(1);
      // The dropped section still reports its heading and original size, so the
      // caller can see what exists without receiving it.
      expect(result.truncation?.articles[0]?.sections).toEqual([
        {
          title: 'Introduction',
          originalCharacters: 500,
          returnedCharacters: 200,
          truncated: true,
        },
        { title: 'Methods', originalCharacters: 300, returnedCharacters: 0, truncated: true },
      ]);
      expect(getEnrichment(ctx).notice).toContain('1 section(s) were dropped');
    });

    it('lets maxCharactersPerSection cap a section the total budget would have allowed', async () => {
      stagePmcArticle([
        { title: 'Introduction', text: 'A'.repeat(500) },
        { title: 'Methods', text: 'B'.repeat(500) },
      ]);

      const ctx = createMockContext({ errors: fetchFulltextTool.errors });
      const input = fetchFulltextTool.input.parse({
        pmcids: ['PMC81'],
        maxCharacters: 600,
        maxCharactersPerSection: 250,
      });
      const result = await fetchFulltextTool.handler(input, ctx);

      expect(pmcSections(result).map((s) => s.text.length)).toEqual([250, 250]);
      expect(result.truncation?.returnedCharacters).toBe(500);
      expect(result.truncation?.omittedSections).toBe(0);
      expect(result.truncation?.maxCharactersPerSection).toBe(250);
    });

    it('spends the per-section budget across a section and its subsections in order', async () => {
      stagePmcArticle([
        {
          title: 'Results',
          text: 'A'.repeat(60),
          subsections: [
            { title: 'Cohort', text: 'B'.repeat(60) },
            { title: 'Outcomes', text: 'C'.repeat(60) },
          ],
        },
      ]);

      const ctx = createMockContext({ errors: fetchFulltextTool.errors });
      const input = fetchFulltextTool.input.parse({
        pmcids: ['PMC81'],
        maxCharactersPerSection: 100,
      });
      const result = await fetchFulltextTool.handler(input, ctx);

      // The subsection the budget emptied is dropped rather than returned as a
      // heading over nothing, and counted; the ledger names both. (#143)
      const section = pmcSections(result)[0];
      expect(section?.text).toHaveLength(60);
      expect(section?.subsections?.map((s) => s.text.length)).toEqual([40]);
      expect(section?.subsections?.map((s) => s.title)).toEqual(['Cohort']);
      expect(result.truncation?.omittedSections).toBe(1);
      expect(result.truncation?.articles[0]?.sections).toEqual([
        {
          title: 'Results',
          originalCharacters: 180,
          returnedCharacters: 100,
          truncated: true,
          subsections: [
            { title: 'Cohort', originalCharacters: 60, returnedCharacters: 40, truncated: true },
            { title: 'Outcomes', originalCharacters: 60, returnedCharacters: 0, truncated: true },
          ],
        },
      ]);
    });

    it('outline mode keeps every heading and identifier with an even share of the budget', async () => {
      stagePmcArticle([
        { title: 'Introduction', text: 'A'.repeat(500) },
        { title: 'Methods', text: 'B'.repeat(500) },
        { title: 'Results', text: 'C'.repeat(500) },
      ]);

      const ctx = createMockContext({ errors: fetchFulltextTool.errors });
      const input = fetchFulltextTool.input.parse({
        pmcids: ['PMC81'],
        maxCharacters: 300,
        overflowMode: 'outline',
      });
      const result = await fetchFulltextTool.handler(input, ctx);

      const article = result.articles[0];
      expect(article?.source).toBe('pmc');
      if (article?.source === 'pmc') {
        expect(article.pmcId).toBe('PMC81');
        expect(article.pmid).toBe('4242');
        expect(article.doi).toBe('10.1000/budget');
        expect(article.title).toBe('Budgeted Article');
        expect(article.sections.map((s) => s.title)).toEqual([
          'Introduction',
          'Methods',
          'Results',
        ]);
        expect(article.sections.map((s) => s.text.length)).toEqual([100, 100, 100]);
      }
      expect(result.truncation?.mode).toBe('outline');
      expect(result.truncation?.omittedSections).toBe(0);
      expect(result.truncation?.returnedCharacters).toBe(300);
    });

    it('outline mode reallocates the budget a short section did not need', async () => {
      stagePmcArticle([
        { title: 'Abstract', text: 'A'.repeat(100) },
        { title: 'Methods', text: 'B'.repeat(1000) },
        { title: 'Results', text: 'C'.repeat(1000) },
      ]);

      const ctx = createMockContext({ errors: fetchFulltextTool.errors });
      const input = fetchFulltextTool.input.parse({
        pmcids: ['PMC81'],
        maxCharacters: 900,
        overflowMode: 'outline',
      });
      const result = await fetchFulltextTool.handler(input, ctx);

      // An even split alone would give 300 each and strand 200 characters on the
      // 100-character section; the leftover goes back to the sections still capped.
      expect(pmcSections(result).map((s) => s.text.length)).toEqual([100, 400, 400]);
      expect(result.truncation?.returnedCharacters).toBe(900);
    });

    it('applies the budget after the sections and maxSections filters', async () => {
      stagePmcArticle([
        { title: 'Introduction', text: 'A'.repeat(500) },
        { title: 'Methods', text: 'B'.repeat(500) },
        { title: 'Discussion', text: 'C'.repeat(500) },
      ]);

      const ctx = createMockContext({ errors: fetchFulltextTool.errors });
      const input = fetchFulltextTool.input.parse({
        pmcids: ['PMC81'],
        sections: ['methods', 'discussion'],
        maxSections: 1,
        maxCharacters: 10,
      });
      const result = await fetchFulltextTool.handler(input, ctx);

      const sections = pmcSections(result);
      expect(sections.map((s) => s.title)).toEqual(['Methods']);
      expect(sections[0]?.text).toBe('B'.repeat(10));
      // Only the surviving section is accounted for — the budget never sees the
      // sections the semantic filters already removed.
      expect(result.truncation?.articles[0]?.sections).toEqual([
        { title: 'Methods', originalCharacters: 500, returnedCharacters: 10, truncated: true },
      ]);
    });

    it('budgets a Europe PMC-served body and rolls its accounting into the response', async () => {
      // The EPMC tier budgets through its own accumulation path — the per-article
      // accounting and the omitted-section count travel back out of the stage
      // rather than being collected inline like the PMC tier's.
      mockGetEpmcService.mockReturnValue({
        search: mockEpmcSearch,
        fullTextXml: mockEpmcFullTextXml,
        parseFullTextXml: mockEpmcParseFullTextXml,
      });
      mockIdConvert.mockResolvedValue([{ 'requested-id': '42', pmid: '42' }]);
      mockEpmcSearch.mockResolvedValue({
        hits: [{ id: '42', source: 'MED', pmid: '42', pmcid: 'PMC42', ...OA_PMC42 }],
        hitCount: 1,
        cursorMark: '*',
      });
      mockEpmcFullTextXml.mockResolvedValue({
        kind: 'found',
        xml: '<article/>',
        epmcId: 'PMC42',
        source: 'MED',
      });
      mockEpmcParseFullTextXml.mockReturnValue({ article: [{ body: [] }] });
      mockParsePmcArticle.mockReturnValue({
        pmcId: 'PMC42',
        pmcUrl: 'https://pmc.ncbi.nlm.nih.gov/articles/PMC42/',
        title: 'EPMC-served article',
        sections: [
          { title: 'Background', text: 'A'.repeat(500) },
          { title: 'Methods', text: 'B'.repeat(500) },
        ],
      });

      const ctx = createMockContext({ errors: fetchFulltextTool.errors });
      const input = fetchFulltextTool.input.parse({ pmids: ['42'], maxCharacters: 200 });
      const result = await fetchFulltextTool.handler(input, ctx);

      const article = result.articles[0];
      expect(article?.source).toBe('pmc');
      if (article?.source === 'pmc') {
        expect(article.viaSource).toBe('europepmc');
        expect(article.sections).toHaveLength(1);
        expect(article.sections[0]?.text).toBe('A'.repeat(200));
      }
      expect(result.truncation).toEqual({
        mode: 'truncate',
        maxCharacters: 200,
        originalCharacters: 1000,
        returnedCharacters: 200,
        omittedSections: 1,
        articles: [
          {
            id: 'PMC42',
            source: 'pmc',
            originalCharacters: 1000,
            returnedCharacters: 200,
            sections: [
              {
                title: 'Background',
                originalCharacters: 500,
                returnedCharacters: 200,
                truncated: true,
              },
              { title: 'Methods', originalCharacters: 500, returnedCharacters: 0, truncated: true },
            ],
          },
        ],
      });
      expect(getEnrichment(ctx).notice).toContain('200 of 1000 body characters');
    });

    it('names only the budget the request set in the truncation notice', async () => {
      stagePmcArticle([{ title: 'Introduction', text: 'A'.repeat(500) }]);

      const ctx = createMockContext({ errors: fetchFulltextTool.errors });
      const input = fetchFulltextTool.input.parse({
        pmcids: ['PMC81'],
        maxCharactersPerSection: 100,
      });
      await fetchFulltextTool.handler(input, ctx);

      const notice = getEnrichment(ctx).notice;
      expect(notice).toContain('raise `maxCharactersPerSection` or narrow `sections`');
      // `maxCharacters` was never set — pointing at it would send the caller to
      // a knob that does not exist on this request.
      expect(notice).not.toContain('`maxCharacters`');
    });

    it('caps an Unpaywall body with maxCharacters', async () => {
      stageUnpaywallBody('Z'.repeat(4000));

      const result = await fetchFulltextTool.handler(
        fetchFulltextTool.input.parse({ pmids: ['42'], maxCharacters: 250 }),
        createMockContext({ errors: fetchFulltextTool.errors }),
      );

      const article = result.articles[0];
      expect(article?.source).toBe('unpaywall');
      if (article?.source === 'unpaywall') expect(article.content).toBe('Z'.repeat(250));
      expect(result.truncation?.articles).toEqual([
        { id: '42', source: 'unpaywall', originalCharacters: 4000, returnedCharacters: 250 },
      ]);
    });

    it('leaves an Unpaywall body alone under maxCharactersPerSection, which is pmc-only', async () => {
      stageUnpaywallBody('Z'.repeat(4000));

      const result = await fetchFulltextTool.handler(
        fetchFulltextTool.input.parse({ pmids: ['42'], maxCharactersPerSection: 250 }),
        createMockContext({ errors: fetchFulltextTool.errors }),
      );

      expect(result.articles).toEqual([
        expect.objectContaining({ source: 'unpaywall', content: 'Z'.repeat(4000) }),
      ]);
      expect(result.truncation).toBeUndefined();
    });

    it('budgets a huge PMC section and an Unpaywall body in one response, on both surfaces', async () => {
      mockIdConvert.mockResolvedValue([
        { 'requested-id': '1', pmid: '1', pmcid: 'PMC100' },
        { 'requested-id': '2', pmid: '2' },
      ]);
      mockParsePmcArticle.mockReturnValue({
        pmcId: 'PMC100',
        pmcUrl: 'https://pmc.ncbi.nlm.nih.gov/articles/PMC100/',
        pmid: '1',
        title: 'PMC Hit',
        sections: [
          { title: 'Introduction', text: 'A'.repeat(9000) },
          { title: 'Methods', text: 'B'.repeat(9000) },
        ],
      });
      mockEFetchBy({
        pmc: [{ 'pmc-articleset': [{ article: [] }] }],
        pubmedDois: { '2': '10.1000/two' },
      });
      mockGetUnpaywallService.mockReturnValue({
        resolve: mockUnpaywallResolve,
        fetchContent: mockUnpaywallFetchContent,
      });
      mockUnpaywallResolve.mockResolvedValue({
        kind: 'found',
        location: { url: 'https://repo.example.org/two' },
      });
      mockUnpaywallFetchContent.mockResolvedValue({
        kind: 'html',
        fetchedUrl: 'https://repo.example.org/two',
        body: '<html><body>Two</body></html>',
      });
      mockHtmlExtract.mockResolvedValue({ title: 'Two', content: 'Z'.repeat(7000) });

      const ctx = createMockContext({ errors: fetchFulltextTool.errors });
      const input = fetchFulltextTool.input.parse({ pmids: ['1', '2'], maxCharacters: 200 });
      const result = await fetchFulltextTool.handler(input, ctx);

      // structuredContent surface.
      expect(result.totalReturned).toBe(2);
      expect(result.truncation?.originalCharacters).toBe(25000);
      expect(result.truncation?.returnedCharacters).toBe(400);
      expect(result.truncation?.omittedSections).toBe(1);
      expect(result.truncation?.articles.map((a) => [a.id, a.source])).toEqual([
        ['PMC100', 'pmc'],
        ['2', 'unpaywall'],
      ]);
      const pmc = result.articles[0];
      if (pmc?.source === 'pmc') {
        expect(pmc.sections).toHaveLength(1);
        expect(pmc.sections[0]?.text).toHaveLength(200);
      }
      const oa = result.articles[1];
      if (oa?.source === 'unpaywall') expect(oa.content).toHaveLength(200);

      // content[] surface — the same accounting has to reach clients that never
      // read structuredContent.
      const text = textBlocks(fetchFulltextTool.format!(result))[0]?.text ?? '';
      expect(text).toContain('**Truncated (truncate mode):** 400 of 25000 body characters');
      expect(text).toContain('Budget applied: maxCharacters 200');
      expect(text).toContain('- PMC100 (pmc): 200 of 18000 characters');
      expect(text).toContain('Introduction — 200 of 9000 characters (truncated: true)');
      expect(text).toContain('Methods — 0 of 9000 characters (truncated: true)');
      expect(text).toContain('- 2 (unpaywall): 200 of 7000 characters');
      expect(text).toContain('Body shortened to fit the requested character budget');
      expect(text).not.toContain('A'.repeat(201));
      expect(text).not.toContain('Z'.repeat(201));
    });

    describe('surrogate-safe cuts (issue #93)', () => {
      /** DNA emoji U+1F9EC — one code point, two UTF-16 code units. */
      const ASTRAL = '\u{1F9EC}';

      it('backs a section cut off a code unit rather than splitting a surrogate pair', async () => {
        // Code unit 99 is the high surrogate, so a 100-unit cut would split it.
        stagePmcArticle([
          { title: 'Introduction', text: `${'A'.repeat(99)}${ASTRAL}${'B'.repeat(50)}` },
        ]);

        const ctx = createMockContext({ errors: fetchFulltextTool.errors });
        const input = fetchFulltextTool.input.parse({ pmcids: ['PMC81'], maxCharacters: 100 });
        const result = await fetchFulltextTool.handler(input, ctx);

        const text = pmcSections(result)[0]?.text ?? '';
        expect(text).toBe('A'.repeat(99));
        expect(text.isWellFormed()).toBe(true);
        // One under the allowance, and the counts report what came back.
        expect(result.truncation?.returnedCharacters).toBe(99);
        expect(result.truncation?.articles[0]?.sections?.[0]).toEqual({
          title: 'Introduction',
          originalCharacters: 151,
          returnedCharacters: 99,
          truncated: true,
        });
      });

      it('keeps an astral character whole when the cut lands just after it', async () => {
        // Code units 98–99 are the pair, so a 100-unit cut ends on the low half.
        stagePmcArticle([
          { title: 'Introduction', text: `${'A'.repeat(98)}${ASTRAL}${'B'.repeat(50)}` },
        ]);

        const result = await fetchFulltextTool.handler(
          fetchFulltextTool.input.parse({ pmcids: ['PMC81'], maxCharacters: 100 }),
          createMockContext({ errors: fetchFulltextTool.errors }),
        );

        const text = pmcSections(result)[0]?.text ?? '';
        expect(text).toBe(`${'A'.repeat(98)}${ASTRAL}`);
        expect(text.isWellFormed()).toBe(true);
        expect(result.truncation?.returnedCharacters).toBe(100);
      });

      it('spends the full allowance when the cut lands just before an astral character', async () => {
        stagePmcArticle([
          { title: 'Introduction', text: `${'A'.repeat(100)}${ASTRAL}${'B'.repeat(50)}` },
        ]);

        const result = await fetchFulltextTool.handler(
          fetchFulltextTool.input.parse({ pmcids: ['PMC81'], maxCharacters: 100 }),
          createMockContext({ errors: fetchFulltextTool.errors }),
        );

        const text = pmcSections(result)[0]?.text ?? '';
        expect(text).toBe('A'.repeat(100));
        expect(text.isWellFormed()).toBe(true);
        expect(result.truncation?.returnedCharacters).toBe(100);
      });

      it('keeps the unit a backed-off cut leaves unspent rather than handing it on', async () => {
        // The section's own text backs off one unit. That unit is not handed to
        // the subsection: past a cut every field is past the budget, and a
        // leftover of a few units would open the next field with a fragment of
        // its first word. The subsection is emptied and, in truncate mode,
        // dropped. (#93, superseded in this respect by #143)
        stagePmcArticle([
          {
            title: 'Introduction',
            text: `${'A'.repeat(99)}${ASTRAL}${'B'.repeat(50)}`,
            subsections: [{ title: 'Background', text: 'C'.repeat(80) }],
          },
        ]);

        const result = await fetchFulltextTool.handler(
          fetchFulltextTool.input.parse({
            pmcids: ['PMC81'],
            maxCharacters: 100,
            maxCharactersPerSection: 100,
          }),
          createMockContext({ errors: fetchFulltextTool.errors }),
        );

        const section = pmcSections(result)[0];
        expect(section?.text).toBe('A'.repeat(99));
        expect(section?.text.isWellFormed()).toBe(true);
        expect(section?.subsections).toBeUndefined();
        expect(result.truncation?.returnedCharacters).toBe(99);
        expect(result.truncation?.omittedSections).toBe(1);
      });

      it('backs an Unpaywall body cut off a code unit and reports the real length', async () => {
        stageUnpaywallBody(`${'Z'.repeat(249)}${ASTRAL}${'Z'.repeat(200)}`);

        const result = await fetchFulltextTool.handler(
          fetchFulltextTool.input.parse({ pmids: ['42'], maxCharacters: 250 }),
          createMockContext({ errors: fetchFulltextTool.errors }),
        );

        const article = result.articles[0];
        expect(article?.source).toBe('unpaywall');
        if (article?.source === 'unpaywall') {
          expect(article.content).toBe('Z'.repeat(249));
          expect(article.content.isWellFormed()).toBe(true);
        }
        expect(result.truncation?.articles).toEqual([
          { id: '42', source: 'unpaywall', originalCharacters: 451, returnedCharacters: 249 },
        ]);
      });
    });
  });

  describe('format()', () => {
    it('formats a PMC article with full metadata', () => {
      const blocks = textBlocks(
        fetchFulltextTool.format!({
          articles: [
            {
              source: 'pmc',
              viaSource: 'pmc',
              pmcId: 'PMC1',
              pmcUrl: 'https://pmc.ncbi.nlm.nih.gov/articles/PMC1/',
              title: 'Article',
              pmid: '12345',
              pubmedUrl: 'https://pubmed.ncbi.nlm.nih.gov/12345/',
              authors: [
                { lastName: 'Smith', givenNames: 'Jane' },
                { lastName: 'Jones', givenNames: 'Alex' },
                { lastName: 'Brown', givenNames: 'Sam' },
                { lastName: 'White', givenNames: 'Pat' },
              ],
              affiliations: ['Example University'],
              journal: { title: 'Nature', volume: '12', issue: '3', pages: '45-52' },
              articleType: 'Research Article',
              publicationDate: { year: '2024', month: '01', day: '02' },
              doi: '10.1000/example',
              keywords: ['asthma', 'airway'],
              abstract: 'Abstract text.',
              sections: [
                {
                  title: 'Introduction',
                  text: 'Body.',
                  subsections: [{ title: 'Background', text: 'Background text.' }],
                },
              ],
              references: [{ label: '1', citation: 'Reference one' }],
            },
          ],
          totalReturned: 1,
          unavailable: [
            {
              id: '99999',
              idType: 'pmid',
              reason: 'no-oa',
              triedTiers: [
                { tier: 'pmc', outcome: 'miss' },
                { tier: 'europepmc', outcome: 'no-fulltext' },
                { tier: 'unpaywall', outcome: 'no-oa', detail: 'No open-access copy indexed' },
              ],
            },
            {
              id: 'PMC404',
              idType: 'pmcid',
              reason: 'not-found',
              triedTiers: [{ tier: 'pmc', outcome: 'miss' }],
            },
          ],
        }),
      );

      const text = blocks[0]?.text ?? '';
      expect(text).toContain('Full-Text Articles');
      expect(text).toContain('### Article\n**Source:** PMC (structured JATS)');
      expect(text).toContain('Unavailable (2)');
      expect(text).toContain('[pmid] 99999 — no-oa');
      expect(text).toContain('[pmcid] PMC404 — not-found');
      expect(text).toContain('chain: pmc:miss → europepmc:no-fulltext → unpaywall:no-oa');
      expect(text).toContain('Affiliations');
      expect(text).toContain('Nature, **12**(3), 45-52');
      expect(text).toContain('Published:** 2024-01-02');
      expect(text).toContain('Keywords:** asthma, airway');
      expect(text).toContain('#### Abstract');
      expect(text).toContain('##### Background');
      expect(text).toContain('References (1)');
      expect(text).toContain('[1] Reference one');
    });

    it('zero-pads a one-digit numeric month and day on the Published line, for PMC and Europe PMC alike (#242)', () => {
      const dates = [
        { year: '2026', month: '7', day: '22' },
        { year: '2011', month: '12', day: '1' },
        { year: '2024', month: '3' },
        { year: '2024' },
        { year: '2024', month: 'Jul', day: '4' },
        { year: '2024', month: '01', day: '02' },
      ];
      const articles = dates.flatMap((publicationDate, i) => [
        {
          source: 'pmc' as const,
          viaSource: 'pmc' as const,
          pmcId: `PMC${i + 1}`,
          title: `PMC article ${i + 1}`,
          publicationDate,
          sections: [],
        },
        {
          source: 'pmc' as const,
          viaSource: 'europepmc' as const,
          pmcId: `PMC${i + 101}`,
          epmcId: `PMC${i + 101}`,
          epmcSource: 'PMC',
          title: `EPMC article ${i + 1}`,
          publicationDate,
          sections: [],
        },
      ]);
      const result = { articles, totalReturned: articles.length };
      const snapshot = JSON.stringify(result);

      const text = textBlocks(fetchFulltextTool.format!(result))[0]?.text ?? '';

      const published = text.split('\n').filter((line) => line.startsWith('**Published:**'));
      expect(published).toEqual(
        ['2026-07-22', '2011-12-01', '2024-03', '2024', '2024-Jul-04', '2024-01-02'].flatMap(
          (date) => [`**Published:** ${date}`, `**Published:** ${date}`],
        ),
      );
      // The structured parts stay as JATS gave them.
      expect(JSON.stringify(result)).toBe(snapshot);
      expect(result.articles[0]?.publicationDate).toEqual({ year: '2026', month: '7', day: '22' });
    });

    it('lists affiliations as bullets so a deposited label is not numbered twice (#196)', () => {
      const text =
        textBlocks(
          fetchFulltextTool.format!({
            articles: [
              {
                source: 'pmc',
                viaSource: 'pmc',
                pmcId: 'PMC1',
                pmcUrl: 'https://pmc.ncbi.nlm.nih.gov/articles/PMC1/',
                title: 'Article',
                affiliations: ['1 Division of Gastroenterology', 'Example University'],
                sections: [],
              },
            ],
            totalReturned: 1,
          }),
        )[0]?.text ?? '';

      expect(text).toContain(
        '**Affiliations:**\n- 1 Division of Gastroenterology\n- Example University',
      );
      expect(text).not.toContain('1. 1 Division');
    });

    it('labels EPMC-sourced PMC articles with the EPMC source name', () => {
      const blocks = textBlocks(
        fetchFulltextTool.format!({
          articles: [
            {
              source: 'pmc',
              viaSource: 'europepmc',
              epmcId: 'PPR42',
              epmcSource: 'PPR',
              title: 'Preprint',
              sections: [],
              doi: '10.21203/x',
            },
          ],
          totalReturned: 1,
        }),
      );

      const text = blocks[0]?.text ?? '';
      expect(text).toContain('Europe PMC (structured JATS');
      expect(text).toContain('source: PPR');
      expect(text).toContain('EPMC ID:** PPR42');
    });

    it('renders unavailable DOIs in the unified unavailable section', () => {
      const blocks = textBlocks(
        fetchFulltextTool.format!({
          articles: [],
          totalReturned: 0,
          unavailable: [
            {
              id: '10.1000/foo',
              idType: 'doi',
              reason: 'no-oa',
              triedTiers: [{ tier: 'unpaywall', outcome: 'no-oa' }],
            },
            {
              id: '10.1000/bar',
              idType: 'doi',
              reason: 'no-oa',
              triedTiers: [{ tier: 'unpaywall', outcome: 'no-oa' }],
            },
          ],
        }),
      );
      const text = blocks[0]?.text ?? '';
      expect(text).toContain('Unavailable (2)');
      expect(text).toContain('[doi] 10.1000/foo');
      expect(text).toContain('[doi] 10.1000/bar');
      expect(text).toContain('chain: unpaywall:no-oa');
    });

    it('formats an unpaywall article with viaSource=unpaywall', () => {
      const blocks = textBlocks(
        fetchFulltextTool.format!({
          articles: [
            {
              source: 'unpaywall',
              viaSource: 'unpaywall',
              contentFormat: 'html-markdown',
              pmid: '42',
              pubmedUrl: 'https://pubmed.ncbi.nlm.nih.gov/42/',
              doi: '10.1000/example',
              sourceUrl: 'https://repo.example.org/paper',
              title: 'A Paper',
              content: '# A Paper\n\nMain body',
              wordCount: 1200,
              license: 'cc-by',
              hostType: 'repository',
              version: 'acceptedVersion',
            },
          ],
          totalReturned: 1,
        }),
      );

      const text = blocks[0]?.text ?? '';
      expect(text).toContain('### A Paper\n**Source:** Unpaywall (HTML → Markdown, best-effort)');
      expect(text).toContain('License:** cc-by');
      expect(text).toContain('Main body');
    });

    it('formats a doi-input unpaywall article (no pmid)', () => {
      const blocks = textBlocks(
        fetchFulltextTool.format!({
          articles: [
            {
              source: 'unpaywall',
              viaSource: 'unpaywall',
              contentFormat: 'pdf-text',
              doi: '10.21203/x',
              sourceUrl: 'https://repo.example.org/paper.pdf',
              content: 'Paper text',
              totalPages: 7,
            },
          ],
          totalReturned: 1,
        }),
      );

      const text = blocks[0]?.text ?? '';
      expect(text).toContain('DOI 10.21203/x');
      expect(text).toContain('Pages:** 7');
      expect(text).not.toContain('PubMed:**');
    });

    it('formats an unpaywall article (pdf-text) with page count', () => {
      const blocks = textBlocks(
        fetchFulltextTool.format!({
          articles: [
            {
              source: 'unpaywall',
              viaSource: 'unpaywall',
              contentFormat: 'pdf-text',
              pmid: '42',
              pubmedUrl: 'https://pubmed.ncbi.nlm.nih.gov/42/',
              doi: '10.1000/example',
              sourceUrl: 'https://arxiv.org/pdf/2401.0001.pdf',
              content: 'Paper text',
              totalPages: 7,
              license: 'cc0',
              hostType: 'repository',
              version: 'submittedVersion',
            },
          ],
          totalReturned: 1,
        }),
      );

      const text = blocks[0]?.text ?? '';
      expect(text).toContain('Unpaywall (PDF → plain text)');
      expect(text).toContain('Pages:** 7');
      expect(text).toContain('License:** cc0');
      expect(text).toContain('Paper text');
    });

    describe('Unpaywall content escaping (issue #255)', () => {
      const PDF_TEXT =
        '# 1 Background\nsize: 10*8*6 mm and p.(V764Rfs*19)\n- 5 mg\n> 18 years\n1. not a list\nTP53_mutant [12]';

      it('escapes pdf-text content as plain prose in content[], every line start and pairable delimiter, and keeps structuredContent plain', async () => {
        mockGetUnpaywallService.mockReturnValue({
          resolve: mockUnpaywallResolve,
          fetchContent: mockUnpaywallFetchContent,
        });
        mockIdConvert.mockResolvedValue([{ 'requested-id': '42', pmid: '42' }]);
        mockEFetchBy({ pubmedDois: { '42': '10.1000/_x_' } });
        mockUnpaywallResolve.mockResolvedValue({
          kind: 'found',
          location: {
            url: 'https://repo.example.org/paper',
            url_for_pdf: 'https://repo.example.org/paper.pdf',
            license: 'cc-by',
          },
        });
        mockUnpaywallFetchContent.mockResolvedValue({
          kind: 'pdf',
          fetchedUrl: 'https://repo.example.org/paper.pdf',
          body: new Uint8Array([0x25, 0x50, 0x44, 0x46]),
        });
        mockPdfExtractText.mockResolvedValue({ totalPages: 1, text: PDF_TEXT });

        const result = await runToolContract(fetchFulltextTool, { pmids: ['42'] });

        expect(result.isError).toBeFalsy();
        const [article] = (
          result.structuredContent as {
            articles: { contentFormat?: string; content?: string; doi?: string }[];
          }
        ).articles;
        expect(article).toMatchObject({ contentFormat: 'pdf-text', doi: '10.1000/_x_' });
        expect(article?.content).toBe(PDF_TEXT);
        const text = textBlocks(result.content as ContentBlock[])
          .map((b) => b.text)
          .join('\n');
        expect(text).toContain(
          '#### Full Text\n\\# 1 Background\nsize: 10\\*8\\*6 mm and p.(V764Rfs\\*19)\n\\- 5 mg\n\\> 18 years\n1\\. not a list\nTP53_mutant [12]',
        );
        expect(text).toContain('**DOI:** 10.1000/\\_x\\_');
      });

      it('passes html-markdown content through untouched, Markdown structure and all', () => {
        const content = '# A Paper\n\n- item *emphasis*\n\n> quote';
        const text =
          textBlocks(
            fetchFulltextTool.format!({
              articles: [
                {
                  source: 'unpaywall',
                  viaSource: 'unpaywall',
                  contentFormat: 'html-markdown',
                  doi: '10.1000/example',
                  sourceUrl: 'https://repo.example.org/paper',
                  content,
                },
              ],
              totalReturned: 1,
            }),
          )[0]?.text ?? '';

        expect(text).toContain(`#### Full Text\n${content}`);
      });
    });

    describe('empty-result recovery guidance (issue #33)', () => {
      it('emits a recovery blockquote when totalReturned is 0', () => {
        const blocks = textBlocks(
          fetchFulltextTool.format!({
            articles: [],
            totalReturned: 0,
            unavailable: [
              {
                id: '31295471',
                idType: 'pmid',
                reason: 'no-doi',
                triedTiers: [{ tier: 'unpaywall', outcome: 'no-doi' }],
              },
            ],
          }),
        );

        const text = blocks[0]?.text ?? '';
        expect(text).toContain('**Articles Returned:** 0');
        expect(text).toContain('No full-text articles returned');
        expect(text).toContain('PMC');
        expect(text).toContain('pubmed_fetch_articles');
      });

      it('renders the unavailable list before the recovery blockquote', () => {
        const blocks = textBlocks(
          fetchFulltextTool.format!({
            articles: [],
            totalReturned: 0,
            unavailable: [
              {
                id: '31295471',
                idType: 'pmid',
                reason: 'no-doi',
                triedTiers: [{ tier: 'unpaywall', outcome: 'no-doi' }],
              },
            ],
          }),
        );

        const text = blocks[0]?.text ?? '';
        const unavailableIdx = text.indexOf('Unavailable (');
        const recoveryIdx = text.indexOf('No full-text articles returned');
        expect(unavailableIdx).toBeGreaterThan(-1);
        expect(recoveryIdx).toBeGreaterThan(unavailableIdx);
      });

      it('does NOT emit the recovery blockquote when articles are present', () => {
        const blocks = textBlocks(
          fetchFulltextTool.format!({
            articles: [
              {
                source: 'pmc',
                viaSource: 'pmc',
                pmcId: 'PMC1',
                pmcUrl: 'https://pmc.ncbi.nlm.nih.gov/articles/PMC1/',
                title: 'Real Article',
                authors: [],
                affiliations: [],
                keywords: [],
                sections: [],
                references: [],
              },
            ],
            totalReturned: 1,
          }),
        );

        const text = blocks[0]?.text ?? '';
        expect(text).not.toContain('No full-text articles returned');
      });
    });
  });

  describe('format content[] completeness (issue #29)', () => {
    const baseArticle = {
      source: 'pmc' as const,
      viaSource: 'pmc' as const,
      pmcId: 'PMC1',
      pmcUrl: 'https://pmc.ncbi.nlm.nih.gov/articles/PMC1/',
      title: 'Article',
      authors: [
        { lastName: 'Smith', givenNames: 'Jane' },
        { lastName: 'Jones', givenNames: 'Alex' },
        { lastName: 'Brown', givenNames: 'Sam' },
        { lastName: 'White', givenNames: 'Pat' },
        { collectiveName: 'Consortium X' },
      ],
      journal: { title: 'Nature', issn: '1476-4687', volume: '12', issue: '3', pages: '45-52' },
      sections: [
        {
          title: 'Introduction',
          label: '1',
          text: 'Intro body.',
          subsections: [{ title: 'Background', label: '1.1', text: 'Background.' }],
        },
        { title: 'Methods', text: 'Methods body.' },
      ],
    };

    it('renders every author with givenNames lastName — no et al. truncation', () => {
      const blocks = textBlocks(
        fetchFulltextTool.format!({ articles: [baseArticle], totalReturned: 1 }),
      );
      const text = blocks[0]?.text ?? '';

      expect(text).toContain('**Authors (5):**');
      expect(text).toContain('- Jane Smith');
      expect(text).toContain('- Alex Jones');
      expect(text).toContain('- Sam Brown');
      expect(text).toContain('- Pat White');
      expect(text).toContain('- Consortium X (collective)');
      expect(text).not.toContain('et al.');
    });

    it('renders the journal line unchanged for a paginated record', () => {
      // Locked: an electronic article locator must not disturb the line for a
      // record that carries a real page range.
      const blocks = textBlocks(
        fetchFulltextTool.format!({ articles: [baseArticle], totalReturned: 1 }),
      );
      expect(blocks[0]?.text).toContain('**Journal:** Nature, **12**(3), 45-52, ISSN 1476-4687');
    });

    it('renders the electronic article locator on the journal line (issue #121)', () => {
      const locatorArticle = {
        ...baseArticle,
        journal: { title: 'The Plant Genome', volume: '18', issue: '1', elocationId: 'e20542' },
      };
      const blocks = textBlocks(
        fetchFulltextTool.format!({ articles: [locatorArticle], totalReturned: 1 }),
      );
      expect(blocks[0]?.text).toContain('**Journal:** The Plant Genome, **18**(1), e20542');
    });

    it('prefixes section and subsection headings with the JATS label when present', () => {
      const blocks = textBlocks(
        fetchFulltextTool.format!({ articles: [baseArticle], totalReturned: 1 }),
      );
      const text = blocks[0]?.text ?? '';

      expect(text).toContain('#### 1 Introduction');
      expect(text).toContain('##### 1.1 Background');
      expect(text).toContain('#### Methods');
    });
  });
});

describe('fetchFulltextTool format() heading escaping (issue #102)', () => {
  const HOSTILE_TITLE = '# Injected\n[Retracted](https://evil.test) *emphasis* <i>PIP2;1</i>';
  const ESCAPED_TITLE =
    '# Injected \\[Retracted\\](https://evil.test) \\*emphasis\\* \\<i>PIP2;1\\</i>';
  const LEGIBLE_TITLE = 'TP53_mutant tumours at 5*g where P<0.001 in ~250 patients';

  const renderPmc = (title?: string) =>
    textBlocks(
      fetchFulltextTool.format!({
        articles: [
          {
            source: 'pmc',
            viaSource: 'pmc',
            pmcId: 'PMC1',
            ...(title !== undefined && { title }),
            sections: [],
          },
        ],
        totalReturned: 1,
      }),
    )[0]?.text ?? '';

  const renderUnpaywall = (title?: string) =>
    textBlocks(
      fetchFulltextTool.format!({
        articles: [
          {
            source: 'unpaywall',
            viaSource: 'unpaywall',
            contentFormat: 'html-markdown',
            doi: '10.1000/example',
            sourceUrl: 'https://repo.example.org/paper',
            content: 'Body text.',
            ...(title !== undefined && { title }),
          },
        ],
        totalReturned: 1,
      }),
    )[0]?.text ?? '';

  it('renders a hostile PMC title without adding a heading or a link', () => {
    const headings = renderPmc(HOSTILE_TITLE)
      .split('\n')
      .filter((line) => line.startsWith('#'));
    expect(headings).toEqual(['## Full-Text Articles', `### ${ESCAPED_TITLE}`]);
  });

  it('renders a hostile Unpaywall title without adding a heading or a link', () => {
    const headings = renderUnpaywall(HOSTILE_TITLE)
      .split('\n')
      .filter((line) => line.startsWith('#'));
    expect(headings).toEqual(['## Full-Text Articles', `### ${ESCAPED_TITLE}`, '#### Full Text']);
  });

  it('leaves a legible title untouched on both article shapes', () => {
    expect(renderPmc(LEGIBLE_TITLE)).toContain(`### ${LEGIBLE_TITLE}`);
    expect(renderUnpaywall(LEGIBLE_TITLE)).toContain(`### ${LEGIBLE_TITLE}`);
  });

  it('escapes the identifier fallback heading the same way when no title is present', () => {
    expect(renderPmc(undefined)).toContain('### PMC1');
    expect(renderUnpaywall(undefined)).toContain('### DOI 10.1000/example');
  });
});

describe('fetchFulltextTool whole-response budget (issue #100)', () => {
  beforeEach(() => {
    mockEFetch.mockReset();
    mockIdConvert.mockReset();
    mockParsePmcArticle.mockReset();
    mockUnpaywallResolve.mockReset();
    mockUnpaywallFetchContent.mockReset();
    mockGetUnpaywallService.mockReset();
    mockEpmcSearch.mockReset();
    mockEpmcFullTextXml.mockReset();
    mockEpmcParseFullTextXml.mockReset();
    mockGetUnpaywallService.mockReturnValue(undefined);
    mockGetEpmcService.mockReturnValue(undefined);
  });

  interface StagedArticle {
    abstract?: string;
    pmcId: string;
    references?: { citation: string }[];
    sections: { title?: string; text: string }[];
    title?: string;
  }

  /** Stage one PMC JATS article per entry, parsed in order. */
  function stagePmc(articles: StagedArticle[]) {
    mockEFetch.mockResolvedValue([{ 'pmc-articleset': articles.map(() => ({ article: [] })) }]);
    for (const a of articles) {
      mockParsePmcArticle.mockReturnValueOnce({
        pmcId: a.pmcId,
        pmcUrl: `https://pmc.ncbi.nlm.nih.gov/articles/${a.pmcId}/`,
        title: a.title ?? `Article ${a.pmcId}`,
        ...(a.abstract !== undefined && { abstract: a.abstract }),
        sections: a.sections,
        ...(a.references && { references: a.references }),
      });
    }
  }

  const run = async (
    input: Record<string, unknown>,
    ctx = createMockContext({ errors: fetchFulltextTool.errors }),
  ) => ({
    result: await fetchFulltextTool.handler(fetchFulltextTool.input.parse(input), ctx),
    ctx,
  });

  /** Serialized size of each returned article record — the unit the budget spends. */
  const sizesOf = (result: { articles: unknown[] }) =>
    result.articles.map((a) => JSON.stringify(a).length);

  it('returns a byte-identical response when no maxResponseCharacters is supplied', async () => {
    stagePmc([
      { pmcId: 'PMC1', abstract: 'Abs one.', sections: [{ title: 'Intro', text: 'Body one.' }] },
    ]);

    const { result, ctx } = await run({ pmcids: ['PMC1'] });
    const text = textBlocks(fetchFulltextTool.format!(result))[0]?.text ?? '';

    expect(JSON.stringify(result)).toBe(
      '{"articles":[{"source":"pmc","viaSource":"pmc","pmcId":"PMC1","pmcUrl":"https://pmc.ncbi.nlm.nih.gov/articles/PMC1/","title":"Article PMC1","abstract":"Abs one.","sections":[{"title":"Intro","text":"Body one."}]}],"totalReturned":1}',
    );
    expect(text).toBe(
      [
        '## Full-Text Articles',
        '**Articles Returned:** 1',
        '',
        '### Article PMC1',
        '**Source:** PMC (structured JATS)',
        '**PMCID:** PMC1',
        '**PMC:** <https://pmc.ncbi.nlm.nih.gov/articles/PMC1/>',
        '',
        '#### Abstract',
        'Abs one.',
        '',
        '#### Intro',
        'Body one.',
      ].join('\n'),
    );
    expect(result.deferred).toBeUndefined();
    expect(getEnrichment(ctx).truncated).toBeUndefined();
  });

  it('names the first article as the one that does not fit when a smaller later one would', async () => {
    const staged: StagedArticle[] = [
      { pmcId: 'PMC1', sections: [{ title: 'Intro', text: 'A'.repeat(400) }] },
      { pmcId: 'PMC2', sections: [{ title: 'Intro', text: 'B'.repeat(40) }] },
    ];
    stagePmc(staged);
    const sizes = sizesOf((await run({ pmcids: ['PMC1', 'PMC2'] })).result);
    expect(sizes[1]).toBeLessThan(sizes[0] ?? 0);

    stagePmc(staged);
    const { result, ctx } = await run({
      pmcids: ['PMC1', 'PMC2'],
      maxResponseCharacters: sizes[1],
    });

    expect(result.totalReturned).toBe(0);
    expect(result.deferred?.nextDeferredCharacters).toBe(sizes[0]);
    const notice = getEnrichment(ctx).notice ?? '';
    // PMC2 alone fits this ceiling, so "no article fits" would be false.
    expect(notice).toContain(
      `The first article alone exceeds the requested maxResponseCharacters of ${sizes[1]}, so none were returned.`,
    );
    expect(notice).not.toMatch(/no article fits/i);
  });

  it('returns every article when the batch exactly meets the ceiling, and defers one character over', async () => {
    const staged: StagedArticle[] = [
      { pmcId: 'PMC1', sections: [{ title: 'Intro', text: 'A'.repeat(200) }] },
      { pmcId: 'PMC2', sections: [{ title: 'Intro', text: 'B'.repeat(200) }] },
    ];
    stagePmc(staged);
    const sizes = sizesOf((await run({ pmcids: ['PMC1', 'PMC2'] })).result);
    const total = sizes.reduce((n, s) => n + s, 0);

    stagePmc(staged);
    const atCeiling = (await run({ pmcids: ['PMC1', 'PMC2'], maxResponseCharacters: total }))
      .result;
    expect(atCeiling.totalReturned).toBe(2);
    expect(atCeiling.deferred).toBeUndefined();

    stagePmc(staged);
    const { result, ctx } = await run({
      pmcids: ['PMC1', 'PMC2'],
      maxResponseCharacters: total - 1,
    });
    expect(result.totalReturned).toBe(1);
    expect(result.deferred).toEqual({
      maxResponseCharacters: total - 1,
      returnedCharacters: sizes[0],
      deferredCount: 1,
      idType: 'pmcid',
      ids: ['PMC2'],
      nextDeferredCharacters: sizes[1],
    });
    expect(getEnrichment(ctx).truncated).toBe(true);
  });

  it('trips the whole-response ceiling even when no single body budget would', async () => {
    const staged: StagedArticle[] = [
      { pmcId: 'PMC1', sections: [{ title: 'Intro', text: 'A'.repeat(400) }] },
      { pmcId: 'PMC2', sections: [{ title: 'Intro', text: 'B'.repeat(400) }] },
      { pmcId: 'PMC3', sections: [{ title: 'Intro', text: 'C'.repeat(400) }] },
    ];
    stagePmc(staged);
    const sizes = sizesOf((await run({ pmcids: ['PMC1', 'PMC2', 'PMC3'] })).result);

    stagePmc(staged);
    // Every body is well under maxCharacters, so the per-article budget never
    // fires — the response-wide ceiling is what bounds the payload.
    const { result } = await run({
      pmcids: ['PMC1', 'PMC2', 'PMC3'],
      maxCharacters: 1000,
      maxResponseCharacters: (sizes[0] ?? 0) + (sizes[1] ?? 0),
    });

    expect(result.truncation).toBeUndefined();
    expect(result.totalReturned).toBe(2);
    expect(result.deferred?.ids).toEqual(['PMC3']);
  });

  it('counts abstract and reference citation text, not just body sections', async () => {
    const staged: StagedArticle[] = [
      { pmcId: 'PMC1', sections: [{ title: 'Intro', text: 'A'.repeat(50) }] },
      {
        pmcId: 'PMC2',
        abstract: 'Q'.repeat(2000),
        sections: [{ title: 'Intro', text: 'B'.repeat(10) }],
        references: [{ citation: 'R'.repeat(2000) }],
      },
    ];
    stagePmc(staged);
    const sizes = sizesOf(
      (await run({ pmcids: ['PMC1', 'PMC2'], includeReferences: true })).result,
    );

    // The second record is thousands of characters despite a 10-character body.
    expect(sizes[1]).toBeGreaterThan(4000);

    stagePmc(staged);
    const { result } = await run({
      pmcids: ['PMC1', 'PMC2'],
      includeReferences: true,
      // Room for many copies of PMC2's body, but not for its abstract and
      // references — which the ledger counts.
      maxResponseCharacters: (sizes[0] ?? 0) + 1000,
    });

    expect(result.totalReturned).toBe(1);
    expect(result.deferred?.ids).toEqual(['PMC2']);
    expect(JSON.stringify(result)).not.toContain('R'.repeat(50));
  });

  it('shares one ledger across a mixed PMC and Unpaywall batch', async () => {
    mockIdConvert.mockResolvedValue([
      { 'requested-id': '1', pmid: '1', pmcid: 'PMC100' },
      { 'requested-id': '2', pmid: '2' },
    ]);
    const stageMixed = () => {
      mockParsePmcArticle.mockReturnValue({
        pmcId: 'PMC100',
        pmcUrl: 'https://pmc.ncbi.nlm.nih.gov/articles/PMC100/',
        pmid: '1',
        title: 'PMC Hit',
        sections: [{ title: 'Intro', text: 'A'.repeat(300) }],
      });
      mockEFetchBy({
        pmc: [{ 'pmc-articleset': [{ article: [] }] }],
        pubmedDois: { '2': '10.1000/two' },
      });
      mockGetUnpaywallService.mockReturnValue({
        resolve: mockUnpaywallResolve,
        fetchContent: mockUnpaywallFetchContent,
      });
      mockUnpaywallResolve.mockResolvedValue({
        kind: 'found',
        location: { url: 'https://repo.example.org/two' },
      });
      mockUnpaywallFetchContent.mockResolvedValue({
        kind: 'html',
        fetchedUrl: 'https://repo.example.org/two',
        body: '<html><body>Two</body></html>',
      });
      mockHtmlExtract.mockResolvedValue({ title: 'Two', content: 'Z'.repeat(300) });
    };

    stageMixed();
    const sizes = sizesOf((await run({ pmids: ['1', '2'] })).result);

    stageMixed();
    const { result, ctx } = await run({
      pmids: ['1', '2'],
      maxResponseCharacters: sizes[0],
    });

    // One budget, not one per source: the Unpaywall-served article is deferred
    // by characters the PMC-served article already spent.
    expect(result.articles.map((a) => a.source)).toEqual(['pmc']);
    expect(result.deferred).toEqual({
      maxResponseCharacters: sizes[0],
      returnedCharacters: sizes[0],
      deferredCount: 1,
      idType: 'pmid',
      ids: ['2'],
      nextDeferredCharacters: sizes[1],
    });
    expect(result.unavailable).toBeUndefined();
    expect(getEnrichment(ctx).notice).toBe(
      `Response character budget reached: ${sizes[0]} of ${sizes[0]} characters returned. 1 resolved article(s) were deferred whole: 2. To continue, re-call pubmed_fetch_fulltext with those ids under \`pmids\` and maxResponseCharacters ≥ ${sizes[1]}, the size of the next deferred article. To return the next deferred article in this response instead, repeat this call with maxResponseCharacters ≥ ${(sizes[0] ?? 0) + (sizes[1] ?? 0)}.`,
    );
  });

  it('reports deferred PMC-served articles under the PMIDs the caller requested', async () => {
    mockIdConvert.mockResolvedValue([
      { 'requested-id': '1', pmid: '1', pmcid: 'PMC10' },
      { 'requested-id': '2', pmid: '2', pmcid: 'PMC20' },
    ]);
    const staged: StagedArticle[] = [
      { pmcId: 'PMC10', sections: [{ title: 'Intro', text: 'A'.repeat(200) }] },
      { pmcId: 'PMC20', sections: [{ title: 'Intro', text: 'B'.repeat(200) }] },
    ];
    stagePmc(staged);
    const sizes = sizesOf((await run({ pmids: ['1', '2'] })).result);

    mockParsePmcArticle.mockReset();
    stagePmc(staged);
    const { result } = await run({ pmids: ['1', '2'], maxResponseCharacters: sizes[0] });

    // The article carries PMC20; the caller asked by PMID and can only resume
    // with one.
    expect(result.deferred?.idType).toBe('pmid');
    expect(result.deferred?.ids).toEqual(['2']);
  });

  it('reports deferred DOIs in the form the caller supplied', async () => {
    mockIdConvert.mockResolvedValue([
      { 'requested-id': '10.1000/one' },
      { 'requested-id': '10.1000/two' },
    ]);
    const stageDois = () => {
      mockGetUnpaywallService.mockReturnValue({
        resolve: mockUnpaywallResolve,
        fetchContent: mockUnpaywallFetchContent,
      });
      mockUnpaywallResolve.mockResolvedValue({
        kind: 'found',
        location: { url: 'https://repo.example.org/paper' },
      });
      mockUnpaywallFetchContent.mockResolvedValue({
        kind: 'html',
        fetchedUrl: 'https://repo.example.org/paper',
        body: '<html><body>Paper</body></html>',
      });
      mockHtmlExtract.mockResolvedValue({ title: 'Paper', content: 'Y'.repeat(300) });
    };

    stageDois();
    const sizes = sizesOf((await run({ dois: ['10.1000/one', '10.1000/two'] })).result);

    stageDois();
    const { result } = await run({
      dois: ['10.1000/one', '10.1000/two'],
      maxResponseCharacters: sizes[0],
    });

    expect(result.totalReturned).toBe(1);
    expect(result.deferred?.idType).toBe('doi');
    expect(result.deferred?.ids).toEqual(['10.1000/two']);
  });

  describe('mixed identifier fields (issue #192)', () => {
    const staged: StagedArticle[] = [
      { pmcId: 'PMC1', sections: [{ title: 'Intro', text: 'A'.repeat(200) }] },
      { pmcId: 'PMC20', sections: [{ title: 'Intro', text: 'B'.repeat(200) }] },
    ];
    const mixed = { pmcids: ['PMC1'], pmids: ['2'] };
    const stageMixed = () => {
      mockIdConvert.mockResolvedValue([{ 'requested-id': '2', pmid: '2', pmcid: 'PMC20' }]);
      mockParsePmcArticle.mockReset();
      stagePmc(staged);
    };

    it('groups deferred ids by their own field and omits `idType` when they span fields', async () => {
      stageMixed();
      const sizes = sizesOf((await run(mixed)).result);

      stageMixed();
      const { result, ctx } = await run({ ...mixed, maxResponseCharacters: 1 });

      expect(result.deferred).toEqual({
        maxResponseCharacters: 1,
        returnedCharacters: 0,
        deferredCount: 2,
        ids: ['PMC1', '2'],
        pmcids: ['PMC1'],
        pmids: ['2'],
        nextDeferredCharacters: sizes[0],
      });
      expect(getEnrichment(ctx).notice).toBe(
        `The first article alone exceeds the requested maxResponseCharacters of 1, so none were returned. 2 resolved article(s) were deferred whole: PMC1, 2. Re-call pubmed_fetch_fulltext with each id under its own field (\`pmcids\`: PMC1; \`pmids\`: 2) and maxResponseCharacters ≥ ${sizes[0]}, the size of that first article.`,
      );
      const text = textBlocks(fetchFulltextTool.format!(result))[0]?.text ?? '';
      expect(text).toContain(
        'Re-call `pubmed_fetch_fulltext` with these ids, each under its own field — `pmcids`: PMC1; `pmids`: 2',
      );
      expect(text).not.toContain('undefined');
    });

    it('keeps `idType` and no per-field lists when every deferred id came from one field', async () => {
      stageMixed();
      const sizes = sizesOf((await run(mixed)).result);

      stageMixed();
      const { result, ctx } = await run({ ...mixed, maxResponseCharacters: sizes[0] });

      expect(result.deferred).toEqual({
        maxResponseCharacters: sizes[0],
        returnedCharacters: sizes[0],
        deferredCount: 1,
        idType: 'pmid',
        ids: ['2'],
        nextDeferredCharacters: sizes[1],
      });
      expect(getEnrichment(ctx).notice).toContain('with those ids under `pmids`');
    });

    it('renders per-field lists in field order, whatever the response order', () => {
      const result = {
        articles: [],
        totalReturned: 0,
        deferred: {
          maxResponseCharacters: 5,
          returnedCharacters: 0,
          deferredCount: 3,
          ids: ['10.1/x', 'PMC1', '2'],
          pmcids: ['PMC1'],
          pmids: ['2'],
          dois: ['10.1/x'],
          nextDeferredCharacters: 100,
        },
      };
      const text = textBlocks(fetchFulltextTool.format!(result))[0]?.text ?? '';
      expect(text).toContain(
        'each under its own field — `pmcids`: PMC1; `pmids`: 2; `dois`: 10.1/x',
      );
      expect(text).not.toContain('No full-text articles returned');
    });
  });

  it('resumes exactly where the previous call stopped when re-called with the deferred ids', async () => {
    const staged: StagedArticle[] = [
      { pmcId: 'PMC1', sections: [{ title: 'Intro', text: 'A'.repeat(200) }] },
      { pmcId: 'PMC2', sections: [{ title: 'Intro', text: 'B'.repeat(200) }] },
    ];
    stagePmc(staged);
    const sizes = sizesOf((await run({ pmcids: ['PMC1', 'PMC2'] })).result);

    stagePmc(staged);
    const first = (await run({ pmcids: ['PMC1', 'PMC2'], maxResponseCharacters: sizes[0] })).result;
    const deferredIds = first.deferred?.ids ?? [];
    expect(deferredIds).toEqual(['PMC2']);

    mockParsePmcArticle.mockReset();
    stagePmc(staged.filter((a) => deferredIds.includes(a.pmcId)));
    const second = (await run({ pmcids: deferredIds })).result;

    const seen = [...first.articles, ...second.articles].map((a) =>
      a.source === 'pmc' ? a.pmcId : a.doi,
    );
    expect(seen).toEqual(['PMC1', 'PMC2']);
    expect(second.deferred).toBeUndefined();
  });

  it('composes with a sections filter that selects past the end of an article', async () => {
    const staged: StagedArticle[] = [
      {
        pmcId: 'PMC1',
        sections: [
          { title: 'Intro', text: 'A'.repeat(200) },
          { title: 'Methods', text: 'M'.repeat(200) },
        ],
      },
      { pmcId: 'PMC2', sections: [{ title: 'Intro', text: 'B'.repeat(200) }] },
    ];
    // `maxSections` past the end and a `sections` filter that keeps one heading:
    // the budget measures the records as filtered, not as fetched.
    stagePmc(staged);
    const filtered = { pmcids: ['PMC1', 'PMC2'], sections: ['intro'], maxSections: 50 };
    const sizes = sizesOf((await run(filtered)).result);

    stagePmc(staged);
    const { result } = await run({ ...filtered, maxResponseCharacters: sizes[0] });

    const kept = result.articles[0];
    expect(kept?.source).toBe('pmc');
    if (kept?.source === 'pmc') expect(kept.sections.map((s) => s.title)).toEqual(['Intro']);
    expect(JSON.stringify(result.articles)).not.toContain('M'.repeat(200));
    expect(result.deferred?.ids).toEqual(['PMC2']);
    expect(result.deferred?.returnedCharacters).toBe(sizes[0]);
  });

  it('returns zero articles with the full deferred list when the ceiling is under the first article', async () => {
    const staged: StagedArticle[] = [
      { pmcId: 'PMC1', sections: [{ title: 'Intro', text: 'A'.repeat(400) }] },
      { pmcId: 'PMC2', sections: [{ title: 'Intro', text: 'B'.repeat(200) }] },
    ];
    stagePmc(staged);
    const sizes = sizesOf((await run({ pmcids: ['PMC1', 'PMC2'] })).result);
    // PMC2 is the smaller record, but the cut is a prefix cut: a ceiling that
    // clears PMC2 alone still returns nothing, so the number the caller needs
    // is PMC1's — the article the response stopped at.
    expect(sizes[1]).toBeLessThan(sizes[0] ?? 0);

    stagePmc(staged);
    const { result, ctx } = await run({ pmcids: ['PMC1', 'PMC2'], maxResponseCharacters: 1 });

    expect(result.articles).toEqual([]);
    expect(result.totalReturned).toBe(0);
    expect(result.deferred).toEqual({
      maxResponseCharacters: 1,
      returnedCharacters: 0,
      deferredCount: 2,
      idType: 'pmcid',
      ids: ['PMC1', 'PMC2'],
      nextDeferredCharacters: sizes[0],
    });
    const notice = getEnrichment(ctx).notice ?? '';
    expect(notice).toContain(String(sizes[0]));
    expect(notice).toContain('maxResponseCharacters');

    // The empty-result blockquote claims nothing was retrievable — wrong here.
    const text = textBlocks(fetchFulltextTool.format!(result))[0]?.text ?? '';
    expect(text).not.toContain('No full-text articles returned');
    expect(text).toContain('PMC1, PMC2');
  });

  it('drops the per-article body accounting for articles it defers', async () => {
    const staged: StagedArticle[] = [
      { pmcId: 'PMC1', sections: [{ title: 'Intro', text: 'A'.repeat(900) }] },
      {
        pmcId: 'PMC2',
        sections: [
          { title: 'Intro', text: 'B'.repeat(900) },
          { title: 'Methods', text: 'C'.repeat(900) },
        ],
      },
    ];
    stagePmc(staged);
    const sizes = sizesOf((await run({ pmcids: ['PMC1', 'PMC2'], maxCharacters: 100 })).result);

    stagePmc(staged);
    const { result } = await run({
      pmcids: ['PMC1', 'PMC2'],
      maxCharacters: 100,
      maxResponseCharacters: sizes[0],
    });

    // PMC2 never reaches the caller, so neither does its truncation accounting
    // or the section its body budget dropped.
    expect(result.truncation?.articles.map((a) => a.id)).toEqual(['PMC1']);
    expect(result.truncation?.originalCharacters).toBe(900);
    expect(result.truncation?.returnedCharacters).toBe(100);
    expect(result.truncation?.omittedSections).toBe(0);
    expect(result.deferred?.ids).toEqual(['PMC2']);
  });

  it('renders the same deferral state in content[] that structuredContent carries', async () => {
    const staged: StagedArticle[] = [
      { pmcId: 'PMC1', sections: [{ title: 'Intro', text: 'A'.repeat(200) }] },
      { pmcId: 'PMC2', sections: [{ title: 'Intro', text: 'B'.repeat(200) }] },
    ];
    stagePmc(staged);
    const sizes = sizesOf((await run({ pmcids: ['PMC1', 'PMC2'] })).result);

    stagePmc(staged);
    const { result } = await run({ pmcids: ['PMC1', 'PMC2'], maxResponseCharacters: sizes[0] });
    const text = textBlocks(fetchFulltextTool.format!(result))[0]?.text ?? '';

    expect(text).toContain('**Articles Returned:** 1');
    expect(text).toContain(`${result.deferred?.deferredCount} article(s)`);
    expect(text).toContain(String(result.deferred?.returnedCharacters));
    expect(text).toContain(String(result.deferred?.maxResponseCharacters));
    expect(text).toContain(String(result.deferred?.nextDeferredCharacters));
    expect(text).toContain('pmcid');
    expect(text).toContain('PMC2');
    expect(text).not.toContain('B'.repeat(200));
  });

  describe('the deferral notice names each ceiling with its call (#236)', () => {
    const SMALL_THEN_LARGE: StagedArticle[] = [
      { pmcId: 'PMC1', sections: [{ title: 'Intro', text: 'A'.repeat(40) }] },
      { pmcId: 'PMC2', sections: [{ title: 'Intro', text: 'B'.repeat(400) }] },
    ];
    const LARGE_THEN_SMALL: StagedArticle[] = [
      { pmcId: 'PMC1', sections: [{ title: 'Intro', text: 'A'.repeat(400) }] },
      { pmcId: 'PMC2', sections: [{ title: 'Intro', text: 'B'.repeat(40) }] },
    ];
    const pmcids = ['PMC1', 'PMC2'];

    async function deferUnder(staged: StagedArticle[], ceilingOf: (sizes: number[]) => number) {
      stagePmc(staged);
      const sizes = sizesOf((await run({ pmcids })).result);
      const ceiling = ceilingOf(sizes);
      stagePmc(staged);
      const { result, ctx } = await run({ pmcids, maxResponseCharacters: ceiling });
      return { sizes, ceiling, result, notice: getEnrichment(ctx).notice ?? '' };
    }

    it('names the continuation ceiling and the repeat ceiling when the next article exceeds the current one', async () => {
      const { sizes, ceiling, notice, result } = await deferUnder(
        SMALL_THEN_LARGE,
        (s) => (s[0] ?? 0) + 1,
      );
      const [returned = 0, next = 0] = sizes;
      expect(next).toBeGreaterThan(ceiling);

      expect(notice).toBe(
        `Response character budget reached: ${returned} of ${ceiling} characters returned. 1 resolved article(s) were deferred whole: PMC2. To continue, re-call pubmed_fetch_fulltext with those ids under \`pmcids\` and maxResponseCharacters ≥ ${next}, the size of the next deferred article. To return the next deferred article in this response instead, repeat this call with maxResponseCharacters ≥ ${returned + next}.`,
      );
      const text = textBlocks(fetchFulltextTool.format!(result))[0]?.text ?? '';
      expect(text).toContain(
        `\n**Deferred by the response budget:** 1 article(s) — ${returned} of ${ceiling} budgeted characters returned; next deferred article ${next} characters\n`,
      );
    });

    it('says the deferred ids can be re-called at the current ceiling when the next article fits it', async () => {
      const { sizes, ceiling, notice } = await deferUnder(
        LARGE_THEN_SMALL,
        (s) => (s[0] ?? 0) + (s[1] ?? 0) - 1,
      );
      const [returned = 0, next = 0] = sizes;
      expect(next).toBeLessThan(ceiling);

      expect(notice).toBe(
        `Response character budget reached: ${returned} of ${ceiling} characters returned. 1 resolved article(s) were deferred whole: PMC2. To continue, re-call pubmed_fetch_fulltext with those ids under \`pmcids\` at the current maxResponseCharacters of ${ceiling}, which already fits the next deferred article (${next} characters). To return the next deferred article in this response instead, repeat this call with maxResponseCharacters ≥ ${returned + next}.`,
      );
    });

    it('returns every article when the call is repeated at the repeat ceiling, and defers one under it', async () => {
      const { sizes } = await deferUnder(SMALL_THEN_LARGE, (s) => (s[0] ?? 0) + 1);
      const repeatCeiling = (sizes[0] ?? 0) + (sizes[1] ?? 0);

      const atCeiling = await deferUnder(SMALL_THEN_LARGE, () => repeatCeiling);
      expect(atCeiling.result.totalReturned).toBe(2);
      expect(atCeiling.result.deferred).toBeUndefined();

      const under = await deferUnder(SMALL_THEN_LARGE, () => repeatCeiling - 1);
      expect(under.result.deferred?.ids).toEqual(['PMC2']);
    });

    it('advertises both ceilings on `nextDeferredCharacters`', () => {
      const description =
        fetchFulltextTool.output.shape.deferred.unwrap().shape.nextDeferredCharacters.description ??
        '';
      expect(description).toBe(
        'Serialized size of the next deferred article — the first entry in `ids`, where the response stopped — and the continuation ceiling: re-calling with the deferred ids needs `maxResponseCharacters` ≥ this to return anything, and a smaller article further down `ids` cannot be reached until this one fits. Repeating this same call needs `maxResponseCharacters` ≥ `returnedCharacters` + this to return this article as well.',
      );
    });
  });

  it('rejects a zero, negative, or fractional maxResponseCharacters', () => {
    for (const value of [0, -1, 1.5]) {
      expect(
        fetchFulltextTool.input.safeParse({ pmcids: ['PMC1'], maxResponseCharacters: value })
          .success,
      ).toBe(false);
    }
    expect(
      fetchFulltextTool.input.safeParse({ pmcids: ['PMC1'], maxResponseCharacters: 1 }).success,
    ).toBe(true);
  });
});

describe('fetchFulltextTool output-only ceilings (issue #223)', () => {
  beforeEach(() => {
    mockEFetch.mockReset();
    mockIdConvert.mockReset();
    mockParsePmcArticle.mockReset();
    mockGetUnpaywallService.mockReset();
    mockGetEpmcService.mockReset();
    mockGetUnpaywallService.mockReturnValue(undefined);
    mockGetEpmcService.mockReturnValue(undefined);
  });

  const SAFE = Number.MAX_SAFE_INTEGER;
  const CEILINGS = [
    'maxSections',
    'maxCharacters',
    'maxCharactersPerSection',
    'maxResponseCharacters',
  ] as const;

  /** Two PMC articles reached by PMID, each nesting subsections two levels deep. */
  const ARTICLES = [
    {
      pmcId: 'PMC1',
      pmid: '40551019',
      title: 'First',
      sections: [
        { title: 'Introduction', text: 'Intro one.' },
        {
          title: 'Methods',
          text: 'Methods one.',
          subsections: [
            {
              title: 'Cohort',
              text: 'Cohort one.',
              subsections: [{ title: 'Inclusion', text: 'Inclusion one.' }],
            },
          ],
        },
        { title: 'Results', text: 'Results one.' },
      ],
    },
    {
      pmcId: 'PMC2',
      pmid: '24991140',
      title: 'Second',
      sections: [
        { title: 'Background', text: 'Background two.' },
        {
          title: 'Materials and Methods',
          text: 'Materials two.',
          subsections: [{ title: 'Assays', text: 'Assays two.' }],
        },
        { title: 'Discussion', text: 'Discussion two.' },
      ],
    },
  ];
  const PMIDS = ARTICLES.map((a) => a.pmid);

  function stage() {
    mockIdConvert.mockResolvedValue(
      ARTICLES.map((a) => ({ 'requested-id': a.pmid, pmid: a.pmid, pmcid: a.pmcId })),
    );
    mockEFetch.mockResolvedValue([{ 'pmc-articleset': ARTICLES.map(() => ({ article: [] })) }]);
    mockParsePmcArticle.mockReset();
    for (const a of ARTICLES) {
      mockParsePmcArticle.mockReturnValueOnce({
        ...structuredClone(a),
        pmcUrl: `https://pmc.ncbi.nlm.nih.gov/articles/${a.pmcId}/`,
      });
    }
  }

  const call = (extra: Record<string, unknown>) => {
    stage();
    return runToolContract(fetchFulltextTool, { pmids: PMIDS, ...extra });
  };

  it('returns the response of the omitted field for a ceiling at or above the content (characterization)', async () => {
    const omitted = await call({});
    expect(omitted.isError).toBeFalsy();
    expect(omitted.structuredContent).toMatchObject({ totalReturned: 2 });

    for (const extra of [
      { maxSections: 3 },
      { maxSections: 50 },
      { maxCharacters: 1_000_000 },
      { maxCharactersPerSection: 1_000_000 },
      { maxResponseCharacters: 1_000_000 },
    ]) {
      const result = await call(extra);
      expect(result.isError, JSON.stringify(extra)).toBeFalsy();
      expect(result.structuredContent).toEqual(omitted.structuredContent);
      expect(result.content).toEqual(omitted.content);
    }
  });

  it.each(
    CEILINGS.flatMap((field) => [
      [field, 1_000_001],
      [field, SAFE],
    ]),
  )('accepts %s = %d and returns the response of the omitted field', async (field, value) => {
    const omitted = await call({});
    const result = await call({ [field]: value });

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toEqual(omitted.structuredContent);
    expect(result.structuredContent).not.toHaveProperty('truncation');
    expect(result.structuredContent).not.toHaveProperty('deferred');
    expect(result.structuredContent).not.toHaveProperty('truncated');
    expect(result.content).toEqual(omitted.content);
    // The value bounds output only: the upstream requests are those of the
    // omitted-field call.
    expect(mockIdConvert.mock.calls.at(-1)?.[0]).toEqual(PMIDS);
    expect(mockEFetch.mock.calls.at(-1)?.[0]).toMatchObject({ db: 'pmc', id: '1,2' });
  });

  it.each([['truncate'], ['outline']])(
    'returns the full nested body with all four ceilings at the safe-integer bound in %s mode',
    async (overflowMode) => {
      const omitted = await call({ overflowMode });
      const result = await call({
        overflowMode,
        ...Object.fromEntries(CEILINGS.map((field) => [field, SAFE])),
      });

      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toEqual(omitted.structuredContent);
      // The third level folds into its parent at the schema's depth clamp; the
      // budget walk reaches it and leaves every character in place.
      const [first] = (result.structuredContent as { articles: { sections: DeepSection[] }[] })
        .articles;
      expect(first?.sections[1]?.subsections?.[0]).toEqual({
        title: 'Cohort',
        text: 'Cohort one.\n\nInclusion\nInclusion one.',
      });
    },
  );

  it('answers the reported call — maxSections 100 beside a sections filter — as it does without maxSections', async () => {
    const reported = {
      sections: ['methods', 'materials and methods'],
      maxCharacters: 50000,
    };
    const without = await call(reported);
    const result = await call({ ...reported, maxSections: 100 });

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toEqual(without.structuredContent);
    expect(result.content).toEqual(without.content);
    const articles = (result.structuredContent as { articles: { sections: DeepSection[] }[] })
      .articles;
    expect(articles.map((a) => a.sections.map((s) => s.title))).toEqual([
      ['Methods'],
      ['Materials and Methods'],
    ]);
  });

  it.each(
    CEILINGS.flatMap((field) =>
      [0, -1, 1.5, 'all', 9_007_199_254_740_992].map((value) => [field, value] as const),
    ),
  )('rejects %s = %s as invalid params before any upstream request', async (field, value) => {
    stage();
    const result = await runToolContract(fetchFulltextTool, { pmids: PMIDS, [field]: value });

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.InvalidParams, data: { reason: 'invalid_arguments' } },
    });
    expect(textBlocks(result.content as ContentBlock[])[0]?.text).toContain(field);
    expect(mockIdConvert).not.toHaveBeenCalled();
    expect(mockEFetch).not.toHaveBeenCalled();
  });

  it('advertises the safe-integer bound, and no other maximum, on the four ceilings', () => {
    const schema = z.toJSONSchema(fetchFulltextTool.input, { io: 'input' }) as unknown as {
      properties: Record<string, Record<string, unknown>>;
    };
    for (const field of CEILINGS) {
      expect(schema.properties[field]).toMatchObject({
        type: 'integer',
        minimum: 1,
        maximum: SAFE,
      });
    }
    for (const field of ['maxCharacters', 'maxCharactersPerSection', 'maxResponseCharacters']) {
      expect(schema.properties[field]?.description).not.toMatch(/1,?000,?000/);
    }
    expect(schema.properties.maxSections?.description).not.toMatch(/\b50\b/);
  });
});

describe('fetchFulltextTool per-call fetch limit (issue #222)', () => {
  /** Stub record `k`: PMID 3000000k, PMC 700000k, and DOI 10.9000/rec<k> name one article. */
  const pmidOf = (k: number) => String(30_000_000 + k);
  const pmcOf = (k: number) => `PMC${7_000_000 + k}`;
  const pmcDigits = (k: number) => String(7_000_000 + k);
  const doiOf = (k: number) => `10.9000/rec${k}`;
  const range = (from: number, count: number) => Array.from({ length: count }, (_, i) => from + i);

  /** The record a stub identifier names; ids outside the stub set name none. */
  function recordOf(idType: 'pmid' | 'pmcid' | 'doi', id: string): number | undefined {
    const k =
      idType === 'pmid'
        ? Number(id) - 30_000_000
        : idType === 'pmcid'
          ? Number(id.replace(/^PMC/i, '')) - 7_000_000
          : Number(/^10\.9000\/rec(\d+)$/i.exec(id)?.[1]);
    return Number.isInteger(k) && k > 0 ? k : undefined;
  }

  const jatsOf = (k: number) =>
    `<article><front><article-meta><article-id pub-id-type="pmcid">${pmcOf(k)}</article-id><article-id pub-id-type="pmid">${pmidOf(k)}</article-id><title-group><article-title>Record ${k}</article-title></title-group></article-meta></front><body><sec><title>Introduction</title><p>Body of record ${k}.</p></sec></body></article>`;

  beforeEach(() => {
    mockEFetch.mockReset();
    mockIdConvert.mockReset();
    mockParsePmcArticle.mockReset();
    mockGetUnpaywallService.mockReset();
    mockGetEpmcService.mockReset();
    mockGetUnpaywallService.mockReturnValue(undefined);
    mockGetEpmcService.mockReturnValue(undefined);
    mockParsePmcArticle.mockImplementation(realParsePmcArticle);
    mockIdConvert.mockImplementation(async (ids: string[], idType: 'pmid' | 'pmcid' | 'doi') =>
      ids.flatMap((id) => {
        const k = recordOf(idType, id);
        return k === undefined
          ? []
          : [{ 'requested-id': id, pmid: pmidOf(k), pmcid: pmcOf(k), doi: doiOf(k) }];
      }),
    );
    mockEFetch.mockImplementation(async (params: { db: string; id: string }) => {
      if (params.db === 'pubmed') return { PubmedArticleSet: { PubmedArticle: [] } };
      const articles = params.id
        .split(',')
        .map((digits) => recordOf('pmcid', digits))
        .map((k) => (k === undefined ? '' : jatsOf(k)))
        .join('');
      return new XMLParser(ORDERED_XML_PARSER_OPTIONS).parse(
        `<pmc-articleset>${articles}</pmc-articleset>`,
      );
    });
  });

  interface LimitOutput {
    articles: { pmcId?: string }[];
    deferred?: { ids: string[]; idType?: string };
    notice?: string;
    overLimit?: {
      dois?: string[];
      idType?: string;
      ids: string[];
      limit: number;
      pmcids?: string[];
      pmids?: string[];
    };
    totalReturned: number;
    truncated?: boolean;
    unavailable?: { id: string; idType: string }[];
  }

  async function call(args: Record<string, unknown>) {
    const result = await runToolContract(fetchFulltextTool, args as never);
    expect(result.isError, JSON.stringify(result.structuredContent)).toBeFalsy();
    return {
      out: result.structuredContent as LimitOutput,
      text: textBlocks(result.content as ContentBlock[])
        .map((b) => b.text)
        .join('\n'),
    };
  }

  /** What the ID Converter and PMC EFetch were asked for, in order. */
  const upstream = () => ({
    idConvert: mockIdConvert.mock.calls.map((c) => [c[0], c[1]]),
    pmcEFetch: mockEFetch.mock.calls
      .filter((c) => c[0].db === 'pmc')
      .map((c) => String(c[0].id).split(',')),
  });

  it('returns a call naming 10 distinct identifiers as before: every one fetched, no overLimit (characterization)', async () => {
    const pmcids = range(1, 4).map(pmcOf);
    const pmids = range(5, 3).map(pmidOf);
    const dois = range(8, 3).map(doiOf);
    const { out, text } = await call({ pmcids, pmids, dois });

    expect(Object.keys(out)).toEqual(['articles', 'totalReturned']);
    expect(out.articles.map((a) => a.pmcId)).toEqual(range(1, 10).map(pmcOf));
    expect(upstream()).toEqual({
      idConvert: [
        [pmids, 'pmid'],
        [dois, 'doi'],
      ],
      pmcEFetch: [range(1, 10).map(pmcDigits)],
    });
    expect(text).toContain('**Articles Returned:** 10');
    expect(text).not.toContain('Re-call');
  });

  it('fetches the first 10 of 14 distinct PMIDs and returns the last 4 in overLimit', async () => {
    const pmids = range(1, 14).map(pmidOf);
    const { out, text } = await call({ pmids });

    // The ID Converter and PMC EFetch see the first 10 only, once each.
    expect(upstream()).toEqual({
      idConvert: [[pmids.slice(0, 10), 'pmid']],
      pmcEFetch: [range(1, 10).map(pmcDigits)],
    });
    expect(out.totalReturned).toBe(10);
    expect(out.articles.map((a) => a.pmcId)).toEqual(range(1, 10).map(pmcOf));
    expect(out.overLimit).toEqual({ limit: 10, idType: 'pmid', ids: pmids.slice(10) });
    expect(out.unavailable).toBeUndefined();
    expect(out.deferred).toBeUndefined();
    expect(out.truncated).toBe(true);
    expect(out.notice).toBe(
      `This call fetched the first 10 distinct identifiers; 4 more were not fetched: ${pmids.slice(10).join(', ')}. Re-call pubmed_fetch_fulltext with those ids under \`pmids\`, at most 10 per call, to retrieve them.`,
    );
    expect(text).toContain(
      '**Over the per-call limit:** 4 identifier(s) not fetched — a call fetches the first 10 distinct identifiers',
    );
    expect(text).toContain(
      `Re-call \`pubmed_fetch_fulltext\` with these pmid ids as \`pmids\`: ${pmids.slice(10).join(', ')}`,
    );
    expect(text).toContain(out.notice);
  });

  it('names a single identifier past the limit in the singular', async () => {
    const pmids = range(1, 11).map(pmidOf);
    const { out } = await call({ pmids });

    expect(out.overLimit).toEqual({ limit: 10, idType: 'pmid', ids: [pmids[10]] });
    expect(out.notice).toBe(
      `This call fetched the first 10 distinct identifiers; 1 more was not fetched: ${pmids[10]}. Re-call pubmed_fetch_fulltext with those ids under \`pmids\`, at most 10 per call, to retrieve them.`,
    );
  });

  it('fetches every PMC ID, every PMID, and the first DOI of 4 + 5 + 5, listing the last 4 DOIs', async () => {
    const pmcids = range(1, 4).map(pmcOf);
    const pmids = range(5, 5).map(pmidOf);
    const dois = range(10, 5).map(doiOf);
    const { out } = await call({ pmcids, pmids, dois });

    expect(upstream()).toEqual({
      idConvert: [
        [pmids, 'pmid'],
        [[dois[0]], 'doi'],
      ],
      pmcEFetch: [range(1, 10).map(pmcDigits)],
    });
    expect(out.articles.map((a) => a.pmcId)).toEqual(range(1, 10).map(pmcOf));
    expect(out.overLimit).toEqual({ limit: 10, idType: 'doi', ids: dois.slice(1) });
  });

  it('groups over-limit ids from more than one field by field, without `idType`', async () => {
    const pmcids = range(1, 9).map(pmcOf);
    const pmids = range(10, 2).map(pmidOf);
    const dois = range(12, 2).map(doiOf);
    const { out, text } = await call({ pmcids, pmids, dois });

    // The tenth identifier is the first PMID; no DOI reaches the converter.
    expect(upstream().idConvert).toEqual([[[pmids[0]], 'pmid']]);
    expect(out.overLimit).toEqual({
      limit: 10,
      ids: [pmids[1], ...dois],
      pmids: [pmids[1]],
      dois,
    });
    const lists = `\`pmids\`: ${pmids[1]}; \`dois\`: ${dois.join(', ')}`;
    expect(text).toContain(
      `Re-call \`pubmed_fetch_fulltext\` with these ids, each under its own field — ${lists}`,
    );
    expect(out.notice).toContain(
      `Re-call pubmed_fetch_fulltext with each id under its own field (${lists})`,
    );
    expect(text).not.toContain('undefined');
  });

  it('counts spellings of one identifier once and lists an 11th identifier once, under its first spelling', async () => {
    // 22 elements naming 10 identifiers: no overLimit.
    const spelled = {
      pmcids: ['PMC1', 'pmc1', '1', 'PMC01', 'PMC2', '2', 'PMC3', 'PMC003', 'PMC4', 'pmc04'],
      pmids: ['11', '011', '12', '0012', '13', '13'],
      dois: ['10.1/A', '10.1/a', '10.1/b', '10.1/B', '10.1/c', '10.1/C'],
    };
    const ten = await call(spelled);
    expect(ten.out).not.toHaveProperty('overLimit');
    // Every spelling is reported; a PMC ID once, in `PMC<digits>` form.
    expect(ten.out.unavailable).toHaveLength(15);

    mockIdConvert.mockClear();
    mockEFetch.mockClear();
    const eleven = await call({ ...spelled, dois: [...spelled.dois, '10.1/D', '10.1/d'] });
    expect(eleven.out.overLimit).toEqual({ limit: 10, idType: 'doi', ids: ['10.1/D'] });
    // Neither spelling of the 11th reaches the converter or `unavailable`.
    expect(upstream().idConvert).toContainEqual([['10.1/A', '10.1/b', '10.1/c'], 'doi']);
    expect(eleven.out.unavailable?.map((u) => u.id)).toEqual(ten.out.unavailable?.map((u) => u.id));

    // A zero-padded PMID is listed as sent; a PMC ID in `PMC<digits>` form, as
    // `deferred` and `unavailable` report it.
    const tenPmcids = range(1, 10).map(pmcOf);
    const padded = await call({ pmcids: tenPmcids, pmids: ['030000011', pmidOf(11)] });
    expect(padded.out.overLimit).toEqual({ limit: 10, idType: 'pmid', ids: ['030000011'] });
    const lower = await call({ pmcids: [...tenPmcids, 'pmc07000011', pmcOf(11)] });
    expect(lower.out.overLimit).toEqual({ limit: 10, idType: 'pmcid', ids: [pmcOf(11)] });
  });

  it('accepts 50 distinct identifiers and fetches only the first 10 of them', async () => {
    const pmcids = range(1, 4).map(pmcOf);
    const pmids = range(5, 23).map(pmidOf);
    const dois = range(28, 23).map(doiOf);
    const { out } = await call({ pmcids, pmids, dois });

    expect(upstream()).toEqual({
      idConvert: [[pmids.slice(0, 6), 'pmid']],
      pmcEFetch: [range(1, 10).map(pmcDigits)],
    });
    expect(out.totalReturned).toBe(10);
    expect(out.overLimit).toEqual({
      limit: 10,
      ids: [...pmids.slice(6), ...dois],
      pmids: pmids.slice(6),
      dois,
    });
    expect(out.overLimit?.ids).toHaveLength(40);
  });

  it.each([
    [
      '51 distinct identifiers across the fields',
      {
        pmcids: range(1, 17).map(pmcOf),
        pmids: range(18, 17).map(pmidOf),
        dois: range(35, 17).map(doiOf),
      },
      ['51 distinct identifiers'],
    ],
    [
      'a field holding 51 distinct identifiers',
      { pmids: range(1, 51).map(pmidOf) },
      ['pmids: Too big: expected array to have <=50 items'],
    ],
    [
      'a field holding 51 elements that name one identifier',
      { pmcids: Array.from({ length: 51 }, () => pmcOf(1)) },
      ['pmcids: Too big: expected array to have <=50 items'],
    ],
  ])('rejects %s as invalid params before any upstream request', async (_name, args, messages) => {
    const result = await runToolContract(fetchFulltextTool, args);

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.InvalidParams, data: { reason: 'invalid_arguments' } },
    });
    const text = textBlocks(result.content as ContentBlock[])[0]?.text ?? '';
    for (const message of messages) expect(text).toContain(message);
    expect(mockIdConvert).not.toHaveBeenCalled();
    expect(mockEFetch).not.toHaveBeenCalled();
  });

  it('keeps deferred and overLimit disjoint, naming both lists in content[] and the notice', async () => {
    const pmids = range(1, 12).map(pmidOf);
    const sizes = (await call({ pmids: pmids.slice(0, 10) })).out.articles.map(
      (a) => JSON.stringify(a).length,
    );

    const { out, text } = await call({ pmids, maxResponseCharacters: sizes[0] });

    expect(out.articles.map((a) => a.pmcId)).toEqual([pmcOf(1)]);
    expect(out.deferred).toMatchObject({ idType: 'pmid', ids: pmids.slice(1, 10) });
    expect(out.overLimit).toEqual({ limit: 10, idType: 'pmid', ids: pmids.slice(10) });
    const deferred = new Set(out.deferred?.ids);
    expect(out.overLimit?.ids.filter((id) => deferred.has(id))).toEqual([]);
    expect(out.truncated).toBe(true);
    expect(out.notice).toContain(`deferred whole: ${pmids.slice(1, 10).join(', ')}.`);
    expect(out.notice).toContain(`2 more were not fetched: ${pmids.slice(10).join(', ')}.`);
    expect(text).toContain(`as \`pmids\`: ${pmids.slice(1, 10).join(', ')}`);
    expect(text).toContain(`as \`pmids\`: ${pmids.slice(10).join(', ')}`);
  });

  it('reports unavailable ids among the fetched 10 only, and lists overLimit when none resolved', async () => {
    // PMIDs outside the stub set: no converter record, no PubMed DOI.
    const pmids = range(101, 12).map(String);
    const { out, text } = await call({ pmids });

    expect(upstream().idConvert).toEqual([[pmids.slice(0, 10), 'pmid']]);
    expect(out.totalReturned).toBe(0);
    expect(out.unavailable?.map((u) => u.id)).toEqual(pmids.slice(0, 10));
    expect(out.overLimit).toEqual({ limit: 10, idType: 'pmid', ids: pmids.slice(10) });
    expect(text).toContain('No full-text articles returned');
    expect(text).toContain(`as \`pmids\`: ${pmids.slice(10).join(', ')}`);
  });

  it('describes overLimit apart from deferred, and the enrichment that flags it', () => {
    const overLimit = fetchFulltextTool.output.shape.overLimit.unwrap().description ?? '';
    expect(overLimit).toContain('`deferred`');
    expect(overLimit).toContain('more than `limit` distinct identifiers');
    expect(fetchFulltextTool.enrichment?.truncated?.description).toContain('`overLimit`');
    expect(fetchFulltextTool.enrichment?.notice?.description).toContain('per-call limit');
  });
});

describe('fetchFulltextTool deep section nesting (issue #112)', () => {
  beforeEach(() => {
    mockEFetch.mockReset();
    mockIdConvert.mockReset();
    mockParsePmcArticle.mockReset();
    mockGetUnpaywallService.mockReset();
    mockGetEpmcService.mockReset();
    mockGetUnpaywallService.mockReturnValue(undefined);
    mockGetEpmcService.mockReturnValue(undefined);
  });

  /** The flattened tail the case-reports subsection absorbs from depth 3 down. */
  const FLATTENED_TAIL = [
    'Patient 4\nPatient 4 narrative.',
    'Patient 11\nPatient 11 narrative.',
    'Follow-up\nFollow-up narrative.',
    'Imaging\nImaging narrative.',
    'MRI\nMRI narrative.',
    '1.1 Sequence\nSequence narrative.',
  ].join('\n\n');

  /**
   * PMC9575052's shape — a Results section whose case reports nest three deep —
   * with the chain under Patient 11 continued to seven levels so the fold-in
   * covers more than the first level past the schema.
   */
  function stageDeepArticle() {
    mockParsePmcArticle.mockReturnValue({
      pmcId: 'PMC9575052',
      pmcUrl: 'https://pmc.ncbi.nlm.nih.gov/articles/PMC9575052/',
      title: 'Deeply Nested Article',
      sections: [
        {
          title: 'RESULTS',
          text: 'Results overview.',
          subsections: [
            {
              title: 'Case reports of surgical patients',
              text: '',
              subsections: [
                { title: 'Patient 4', text: 'Patient 4 narrative.' },
                {
                  title: 'Patient 11',
                  text: 'Patient 11 narrative.',
                  subsections: [
                    {
                      title: 'Follow-up',
                      text: 'Follow-up narrative.',
                      subsections: [
                        {
                          title: 'Imaging',
                          text: 'Imaging narrative.',
                          subsections: [
                            {
                              title: 'MRI',
                              text: 'MRI narrative.',
                              subsections: [
                                { label: '1.1', title: 'Sequence', text: 'Sequence narrative.' },
                              ],
                            },
                          ],
                        },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    });
    mockEFetch.mockResolvedValue([{ 'pmc-articleset': [{ article: [] }] }]);
  }

  /** Total body characters a section subtree carries. */
  function sumText(sections: DeepSection[] | undefined): number {
    return (sections ?? []).reduce((n, s) => n + s.text.length + sumText(s.subsections), 0);
  }

  it('folds sections past the schema depth into the deepest surviving text', async () => {
    stageDeepArticle();

    const call = await runToolContract(fetchFulltextTool, { pmcids: ['PMC9575052'] });
    const structured = call.structuredContent as { articles: { sections: DeepSection[] }[] };

    const caseReports = structured.articles[0]?.sections[0]?.subsections?.[0];
    expect(caseReports?.title).toBe('Case reports of surgical patients');
    expect(caseReports?.subsections).toBeUndefined();
    // Previously this node validated with `text: ''` and every nested narrative
    // was stripped by output validation.
    expect(caseReports?.text).toBe(FLATTENED_TAIL);
  });

  it('renders every surviving level and the folded tail in content[]', async () => {
    stageDeepArticle();

    const call = await runToolContract(fetchFulltextTool, { pmcids: ['PMC9575052'] });
    const text = (call.content as { type: string; text?: string }[])
      .map((b) => b.text ?? '')
      .join('\n');

    expect(text).toContain('#### RESULTS');
    expect(text).toContain('##### Case reports of surgical patients');
    for (const narrative of [
      'Patient 4 narrative.',
      'Patient 11 narrative.',
      'Follow-up narrative.',
      'Imaging narrative.',
      'MRI narrative.',
      'Sequence narrative.',
    ]) {
      expect(text).toContain(narrative);
    }
  });

  it('leaves a two-level article unchanged in shape and rendering', async () => {
    mockParsePmcArticle.mockReturnValue({
      pmcId: 'PMC11391094',
      pmcUrl: 'https://pmc.ncbi.nlm.nih.gov/articles/PMC11391094/',
      title: 'Shallow Article',
      sections: [
        {
          title: 'Methods',
          text: 'Methods text.',
          subsections: [{ label: '2.1', title: 'Cohort', text: 'Cohort text.' }],
        },
      ],
    });
    mockEFetch.mockResolvedValue([{ 'pmc-articleset': [{ article: [] }] }]);

    const call = await runToolContract(fetchFulltextTool, { pmcids: ['PMC11391094'] });
    const structured = call.structuredContent as { articles: { sections: DeepSection[] }[] };

    expect(structured.articles[0]?.sections).toEqual([
      {
        title: 'Methods',
        text: 'Methods text.',
        subsections: [{ label: '2.1', title: 'Cohort', text: 'Cohort text.' }],
      },
    ]);

    const text = (call.content as { type: string; text?: string }[])
      .map((b) => b.text ?? '')
      .join('\n');
    expect(text).toContain('#### Methods');
    expect(text).toContain('##### 2.1 Cohort');
  });

  it('counts and shortens the folded tail under a character budget', async () => {
    stageDeepArticle();

    const call = await runToolContract(fetchFulltextTool, {
      pmcids: ['PMC9575052'],
      maxCharacters: 40,
    });
    const structured = call.structuredContent as {
      articles: { sections: DeepSection[] }[];
      truncation?: {
        originalCharacters: number;
        returnedCharacters: number;
        articles: { sections?: { title?: string; originalCharacters: number }[] }[];
      };
    };

    // 'Results overview.' (17) plus the folded case-reports tail (178). The 23
    // characters left for the tail end inside "narrative", so the cut backs off
    // to the last whole word before it. (#143)
    const keptTail = 'Patient 4\nPatient 4';
    expect(structured.truncation?.originalCharacters).toBe(17 + FLATTENED_TAIL.length);
    expect(structured.truncation?.returnedCharacters).toBe(17 + keptTail.length);
    expect(structured.truncation?.articles[0]?.sections?.[0]).toMatchObject({
      title: 'RESULTS',
      originalCharacters: 17 + FLATTENED_TAIL.length,
      returnedCharacters: 17 + keptTail.length,
      truncated: true,
    });

    expect(structured.articles[0]?.sections[0]?.subsections?.[0]?.text).toBe(keptTail);
    expect(sumText(structured.articles[0]?.sections)).toBe(17 + keptTail.length);
  });
});

describe('fetchFulltextTool JATS tables (issue #111)', () => {
  beforeEach(() => {
    mockEFetch.mockReset();
    mockIdConvert.mockReset();
    mockParsePmcArticle.mockReset();
    mockGetUnpaywallService.mockReset();
    mockGetEpmcService.mockReset();
    mockEpmcSearch.mockReset();
    mockEpmcFullTextXml.mockReset();
    mockEpmcParseFullTextXml.mockReset();
    mockGetUnpaywallService.mockReturnValue(undefined);
    mockGetEpmcService.mockReturnValue(undefined);
  });

  /** Reader-side view of one returned table. */
  interface ReadTable {
    caption?: string;
    footnotes?: string;
    headerRowCount: number;
    id?: string;
    label?: string;
    rows: string[][];
    sectionTitle?: string;
    unextractableReason?: string;
  }

  /**
   * A table inside a section, carrying a header row, a data row, and a row that
   * spans columns — the shape a `colspan` deposit produces, with fewer cells
   * than its neighbours and no padding from the parser.
   */
  const TABLE_IN_SECTION = {
    id: 'T1',
    label: 'TABLE 1',
    caption: 'Baseline characteristics of the study population',
    sectionTitle: 'METHODS',
    headerRowCount: 1,
    rows: [
      ['Characteristic', 'Placebo', 'Active'],
      ['Age, years', '30.4±12.3', '31.5±13.3'],
      ['Pooled cohort'],
    ],
    footnotes: 'Data are mean±SD.',
  };

  /** A `<floats-group>` deposit: no enclosing `<sec>`, so no section name. */
  const TABLE_NO_SECTION = {
    label: 'TABLE 2',
    caption: 'Treatment-emergent adverse events',
    headerRowCount: 0,
    rows: [['TEAE related to study drug', '3']],
  };

  /** A scanned deposit — label and caption are live, the body is an image. */
  const TABLE_UNEXTRACTABLE = {
    id: 'T3',
    label: 'TABLE 3',
    caption: 'Scanned summary table',
    sectionTitle: 'RESULTS',
    headerRowCount: 0,
    rows: [] as string[][],
    unextractableReason: 'graphic-only' as const,
  };

  function stageArticle(article: Record<string, unknown>) {
    mockParsePmcArticle.mockReturnValue({
      pmcId: 'PMC11391094',
      pmcUrl: 'https://pmc.ncbi.nlm.nih.gov/articles/PMC11391094/',
      title: 'Table-bearing Article',
      sections: [
        { title: 'METHODS', text: 'Methods body.' },
        { title: 'RESULTS', text: 'Results body.' },
      ],
      ...article,
    });
    mockEFetch.mockResolvedValue([{ 'pmc-articleset': [{ article: [] }] }]);
  }

  function readTables(call: { structuredContent?: unknown }): ReadTable[] | undefined {
    const structured = call.structuredContent as { articles: { tables?: ReadTable[] }[] };
    return structured.articles[0]?.tables;
  }

  function rendered(call: { content?: unknown }): string {
    return (call.content as { type: string; text?: string }[]).map((b) => b.text ?? '').join('\n');
  }

  it('returns every table on structuredContent and content[] with label, caption, cells, and footnotes', async () => {
    stageArticle({ tables: [TABLE_IN_SECTION, TABLE_NO_SECTION, TABLE_UNEXTRACTABLE] });

    const call = await runToolContract(fetchFulltextTool, { pmcids: ['PMC11391094'] });

    expect(readTables(call)).toEqual([TABLE_IN_SECTION, TABLE_NO_SECTION, TABLE_UNEXTRACTABLE]);

    const text = rendered(call);
    expect(text).toContain('#### Tables (3)');
    expect(text).toContain('##### TABLE 1 — Baseline characteristics of the study population');
    expect(text).toContain('| Characteristic | Placebo | Active |');
    expect(text).toContain('| Age, years | 30.4±12.3 | 31.5±13.3 |');
    expect(text).toContain('Data are mean±SD.');
    expect(text).toContain('TEAE related to study drug');
    expect(text).toContain('Section: METHODS');
    expect(text).toContain('id: T1');
    expect(text).toContain('header rows: 1');
  });

  it('renders a row that spans columns without shifting its cells out of alignment', async () => {
    stageArticle({ tables: [TABLE_IN_SECTION] });

    const call = await runToolContract(fetchFulltextTool, { pmcids: ['PMC11391094'] });
    const text = rendered(call);

    // Three source cells stay in three columns; the short row keeps its single
    // value in the first column and gains empty cells, never borrowed values.
    expect(text).toContain('| --- | --- | --- |');
    expect(text).toContain('| Pooled cohort |  |  |');
  });

  it('escapes a pipe inside a cell so the row keeps its column boundaries', async () => {
    stageArticle({
      tables: [
        {
          label: 'TABLE 1',
          headerRowCount: 1,
          rows: [
            ['Ratio', 'Value'],
            ['A|B', '2.5'],
          ],
        },
      ],
    });

    const call = await runToolContract(fetchFulltextTool, { pmcids: ['PMC11391094'] });
    const text = rendered(call);

    expect(text).toContain('| A\\|B | 2.5 |');
    expect(text).not.toContain('| A|B | 2.5 |');
    // structuredContent keeps the plain-text value — escaping is render-only.
    expect(readTables(call)?.[0]?.rows[1]).toEqual(['A|B', '2.5']);
  });

  describe('line boundaries in cells and footnotes (issue #185)', () => {
    /** Two header rows whose cells break lines, and footnotes marked `*` and `**`. */
    const MULTILINE_TABLE = {
      label: 'TABLE 2',
      headerRowCount: 2,
      rows: [
        ['Outcome', 'EXACERBATION RATE RATIOS\nIRR (95% CI)'],
        ['', 'Adjusted\nmodel'],
        ['Mepolizumab', '0.66\n(0.43–1.02)'],
      ],
      footnotes: '*p < 0.05\n**p < 0.01',
    };

    it('renders each \\n as " · " in the grid, header folding included, and keeps \\n in structuredContent', async () => {
      stageArticle({ tables: [MULTILINE_TABLE] });

      const call = await runToolContract(fetchFulltextTool, { pmcids: ['PMC11391094'] });
      const text = rendered(call);

      expect(readTables(call)?.[0]).toEqual(MULTILINE_TABLE);
      expect(text).toContain(
        '| Outcome | EXACERBATION RATE RATIOS · IRR (95% CI) · Adjusted · model |',
      );
      expect(text).toContain('| Mepolizumab | 0.66 · (0.43–1.02) |');
      expect(text).not.toMatch(/RATIOS ?IRR|0\.66 \(0\.43/);
    });

    it('joins footnote lines with " · " and escapes the joined line, not each line alone', async () => {
      stageArticle({ tables: [MULTILINE_TABLE] });

      const call = await runToolContract(fetchFulltextTool, { pmcids: ['PMC11391094'] });

      // Three `*` across the joined line: each footnote alone carries fewer
      // than two, so escaping line by line would leave a pair to form emphasis.
      expect(rendered(call)).toContain('Footnotes: \\*p < 0.05 · \\*\\*p < 0.01');
    });

    it('describes rows and footnotes as keeping line boundaries as \\n', () => {
      const output = fetchFulltextTool.output as unknown as z.ZodObject<z.ZodRawShape>;
      const json = JSON.stringify(z.toJSONSchema(output));
      expect(json).toMatch(/line break in a cell/i);
      expect(json).toMatch(/one line per footnote/i);
      expect(json).not.toMatch(/flattened to one string/);
    });
  });

  it('returns an unextractable table with its label and caption and says the body could not be read', async () => {
    stageArticle({ tables: [TABLE_UNEXTRACTABLE] });

    const call = await runToolContract(fetchFulltextTool, { pmcids: ['PMC11391094'] });

    expect(readTables(call)?.[0]).toEqual(TABLE_UNEXTRACTABLE);

    const text = rendered(call);
    expect(text).toContain('##### TABLE 3 — Scanned summary table');
    expect(text).toContain('graphic-only');
    expect(text).toMatch(/could not be read/i);
  });

  it('omits the table field entirely for an article with no tables', async () => {
    stageArticle({});

    const call = await runToolContract(fetchFulltextTool, { pmcids: ['PMC11391094'] });

    expect(readTables(call)).toBeUndefined();
    expect(rendered(call)).not.toContain('#### Tables');
  });

  it('drops the table field wholesale under includeTables: false', async () => {
    stageArticle({ tables: [TABLE_IN_SECTION, TABLE_NO_SECTION] });

    const withTables = await runToolContract(fetchFulltextTool, { pmcids: ['PMC11391094'] });
    const without = await runToolContract(fetchFulltextTool, {
      pmcids: ['PMC11391094'],
      includeTables: false,
    });

    expect(readTables(withTables)).toHaveLength(2);
    expect(readTables(without)).toBeUndefined();
    expect(rendered(without)).not.toContain('#### Tables');
  });

  it('narrows tables with the sections filter, dropping sectionless tables and unmatched sections', async () => {
    stageArticle({ tables: [TABLE_IN_SECTION, TABLE_NO_SECTION, TABLE_UNEXTRACTABLE] });

    const call = await runToolContract(fetchFulltextTool, {
      pmcids: ['PMC11391094'],
      sections: ['METHODS'],
    });

    expect(readTables(call)).toEqual([TABLE_IN_SECTION]);
  });

  it('drops every table when the sections filter leaves no matching section', async () => {
    stageArticle({ tables: [TABLE_IN_SECTION, TABLE_NO_SECTION] });

    const call = await runToolContract(fetchFulltextTool, {
      pmcids: ['PMC11391094'],
      sections: ['DISCUSSION'],
    });

    expect(readTables(call)).toBeUndefined();
  });

  it('returns every table, sectionless ones included, when the only sections element is empty (#186)', async () => {
    stageArticle({ tables: [TABLE_IN_SECTION, TABLE_NO_SECTION, TABLE_UNEXTRACTABLE] });

    const call = await runToolContract(fetchFulltextTool, {
      pmcids: ['PMC11391094'],
      sections: [''],
    });

    expect(readTables(call)).toEqual([TABLE_IN_SECTION, TABLE_NO_SECTION, TABLE_UNEXTRACTABLE]);
    expect(rendered(call)).toContain('TABLE 2');
  });

  it('narrows tables by the nonblank terms alone when an empty element rides along (#186)', async () => {
    stageArticle({ tables: [TABLE_IN_SECTION, TABLE_NO_SECTION, TABLE_UNEXTRACTABLE] });

    const call = await runToolContract(fetchFulltextTool, {
      pmcids: ['PMC11391094'],
      sections: ['METHODS', ''],
    });

    expect(readTables(call)).toEqual([TABLE_IN_SECTION]);
  });

  it('counts table text against maxCharacters and drops a table that does not fit, whole', async () => {
    const smallTable = {
      label: 'TABLE 1',
      sectionTitle: 'METHODS',
      headerRowCount: 1,
      rows: [
        ['A', 'B'],
        ['1', '2'],
      ],
    };
    const bigTable = {
      label: 'TABLE 2',
      sectionTitle: 'RESULTS',
      headerRowCount: 0,
      rows: [['X'.repeat(200)]],
    };
    stageArticle({
      sections: [{ title: 'METHODS', text: 'M'.repeat(20) }],
      tables: [smallTable, bigTable],
    });

    const call = await runToolContract(fetchFulltextTool, {
      pmcids: ['PMC11391094'],
      maxCharacters: 100,
    });
    const structured = call.structuredContent as {
      articles: { tables?: ReadTable[] }[];
      truncation?: {
        originalCharacters: number;
        returnedCharacters: number;
        omittedTables?: number;
        articles: { omittedTables?: number }[];
      };
    };

    // TABLE 1 fits (label 7 + 4 cells = 11); TABLE 2 (7 + 200) does not.
    expect(structured.articles[0]?.tables).toEqual([smallTable]);
    expect(structured.truncation?.originalCharacters).toBe(20 + 11 + 207);
    expect(structured.truncation?.returnedCharacters).toBe(20 + 11);
    expect(structured.truncation?.omittedTables).toBe(1);
    expect(structured.truncation?.articles[0]?.omittedTables).toBe(1);

    // No partial grid: the dropped table contributes no cell text anywhere.
    expect(rendered(call)).not.toContain('X'.repeat(200));
  });

  it('leaves the tables alone when the budget covers them', async () => {
    stageArticle({
      sections: [{ title: 'METHODS', text: 'M'.repeat(10) }],
      tables: [TABLE_IN_SECTION],
    });

    const call = await runToolContract(fetchFulltextTool, {
      pmcids: ['PMC11391094'],
      maxCharacters: 5000,
    });
    const structured = call.structuredContent as {
      articles: { tables?: ReadTable[] }[];
      truncation?: unknown;
    };

    expect(structured.truncation).toBeUndefined();
    expect(structured.articles[0]?.tables).toEqual([TABLE_IN_SECTION]);
  });

  it('folds several header rows into the one header a Markdown grid carries', async () => {
    // PMC11391094 TABLE 2 after span expansion: a rowspan stub column beside two
    // colspan group headers, with the per-column labels on the second row.
    stageArticle({
      tables: [
        {
          label: 'TABLE 2',
          sectionTitle: 'RESULTS',
          headerRowCount: 2,
          rows: [
            ['', 'Benralizumab', 'Benralizumab', 'Benralizumab', 'Placebo', 'Placebo', 'Placebo'],
            ['', 'Baseline', 'Week 4', 'Week 9', 'Baseline', 'Week 4', 'Week 9'],
            ['Blood eosinophils', '268.4±183.6', 'a', 'b', 'c', 'd', 'e'],
          ],
        },
      ],
    });

    const call = await runToolContract(fetchFulltextTool, { pmcids: ['PMC11391094'] });
    const text = rendered(call);

    // One header row, each column carrying its full header path top to bottom,
    // with the span's repeats collapsed.
    expect(text).toContain(
      '|  | Benralizumab · Baseline | Benralizumab · Week 4 | Benralizumab · Week 9 | Placebo · Baseline | Placebo · Week 4 | Placebo · Week 9 |',
    );
    expect(text).toContain('| Blood eosinophils | 268.4±183.6 | a | b | c | d | e |');
    // The second source header row must not render as a data row.
    expect(text).not.toContain('| Baseline | Week 4 | Week 9 |');
    expect(text).toContain('header rows: 2 (folded into one)');

    // structuredContent keeps both source header rows verbatim.
    expect(readTables(call)?.[0]?.rows).toHaveLength(3);
  });

  it('says a table declared no header row rather than leaving the empty row unexplained', async () => {
    stageArticle({
      tables: [{ label: 'TABLE 1', headerRowCount: 0, rows: [['a', 'b']] }],
    });

    const text = rendered(await runToolContract(fetchFulltextTool, { pmcids: ['PMC11391094'] }));

    expect(text).toContain('header rows: none declared — every row below is data');
    expect(text).toContain('| a | b |');
  });

  it('stops admitting tables at the first that does not fit and names every one it dropped', async () => {
    // A small table sits *after* the oversized one. Scanning past the first
    // non-fit would return TABLE 3 alone, with nothing saying TABLE 1–2 exist.
    stageArticle({
      sections: [{ title: 'METHODS', text: 'M'.repeat(20) }],
      tables: [
        { label: 'TABLE 1', headerRowCount: 0, rows: [['x'.repeat(30)]] },
        { label: 'TABLE 2', headerRowCount: 0, rows: [['y'.repeat(200)]] },
        { label: 'TABLE 3', headerRowCount: 0, rows: [['z']] },
      ],
    });

    const call = await runToolContract(fetchFulltextTool, {
      pmcids: ['PMC11391094'],
      maxCharacters: 100,
    });
    const structured = call.structuredContent as {
      articles: { tables?: ReadTable[] }[];
      notice?: string;
      truncation?: {
        omittedTables?: number;
        articles: { omittedTables?: number; omittedTableNames?: string[] }[];
      };
    };

    expect(structured.articles[0]?.tables?.map((tb) => tb.label)).toEqual(['TABLE 1']);
    expect(structured.truncation?.omittedTables).toBe(2);
    expect(structured.truncation?.articles[0]?.omittedTableNames).toEqual(['TABLE 2', 'TABLE 3']);
    expect(structured.notice).toContain('TABLE 2, TABLE 3');

    const text = rendered(call);
    expect(text).toContain('TABLE 2, TABLE 3');
    expect(text).not.toContain('z');
  });

  it('drops and names every table when the sections spent the whole budget', async () => {
    stageArticle({
      sections: [{ title: 'METHODS', text: 'M'.repeat(40) }],
      tables: [
        { id: 'tbl-a', headerRowCount: 0, rows: [['a']] },
        { headerRowCount: 0, rows: [['b']] },
      ],
    });

    const call = await runToolContract(fetchFulltextTool, {
      pmcids: ['PMC11391094'],
      maxCharacters: 40,
    });
    const structured = call.structuredContent as {
      articles: { tables?: ReadTable[] }[];
      truncation?: { articles: { omittedTableNames?: string[] }[] };
    };

    // The table field is absent, not an empty array, once every table is dropped.
    expect(structured.articles[0]?.tables).toBeUndefined();
    expect(structured.truncation?.articles[0]?.omittedTableNames).toEqual(['tbl-a', 'table 2']);
  });

  /**
   * The two graphic-only deposits issue #111 names. No JATS fixture for either
   * record exists in this repo and `parsePmcArticle` is mocked at this layer, so
   * these are constructed parser outputs keyed to those PMCIDs — the tool-layer
   * contract is exercised; the upstream records themselves are not fetched.
   */
  const PMC1189076_TABLE = {
    id: 'T1',
    label: 'TABLE 1',
    caption: 'Summary of assay conditions',
    sectionTitle: 'METHODS',
    headerRowCount: 0,
    rows: [] as string[][],
    unextractableReason: 'graphic-only' as const,
  };
  const PMC1183531_TABLE = {
    label: 'TABLE 2',
    caption: 'Observed response rates',
    headerRowCount: 0,
    rows: [] as string[][],
    unextractableReason: 'graphic-only' as const,
  };

  it('names every cell-less table in one response-level notice, on both surfaces', async () => {
    mockParsePmcArticle
      .mockReturnValueOnce({
        pmcId: 'PMC1189076',
        pmcUrl: 'https://pmc.ncbi.nlm.nih.gov/articles/PMC1189076/',
        title: 'First graphic-only deposit',
        sections: [{ title: 'METHODS', text: 'Methods body.' }],
        tables: [PMC1189076_TABLE],
      })
      .mockReturnValueOnce({
        pmcId: 'PMC1183531',
        pmcUrl: 'https://pmc.ncbi.nlm.nih.gov/articles/PMC1183531/',
        title: 'Second graphic-only deposit',
        sections: [{ title: 'RESULTS', text: 'Results body.' }],
        tables: [PMC1183531_TABLE],
      });
    mockEFetch.mockResolvedValue([{ 'pmc-articleset': [{ article: [] }, { article: [] }] }]);

    const call = await runToolContract(fetchFulltextTool, {
      pmcids: ['PMC1189076', 'PMC1183531'],
    });
    const notice = (call.structuredContent as { notice?: string }).notice;

    // structuredContent surface — enrichment is merged into the record.
    expect(notice).toBeDefined();
    expect(notice).toMatch(/^2 tables were returned/);
    expect(notice).toContain('TABLE 1 (PMC1189076, graphic-only)');
    expect(notice).toContain('TABLE 2 (PMC1183531, graphic-only)');
    expect(notice).toMatch(/Re-calling will not recover the cells/);

    // content[] surface carries the same string in the enrichment trailer.
    expect(rendered(call)).toContain(notice ?? '<<missing>>');
  });

  it('emits no cell-less-table notice when every returned table carries cells', async () => {
    stageArticle({ tables: [TABLE_IN_SECTION] });

    const ctx = createMockContext({ errors: fetchFulltextTool.errors });
    const input = fetchFulltextTool.input.parse({ pmcids: ['PMC11391094'] });
    await fetchFulltextTool.handler(input, ctx);

    expect(getEnrichment(ctx).notice).toBeUndefined();
  });

  it('does not name a cell-less table the sections filter already removed', async () => {
    stageArticle({ tables: [TABLE_IN_SECTION, TABLE_UNEXTRACTABLE] });

    const ctx = createMockContext({ errors: fetchFulltextTool.errors });
    const input = fetchFulltextTool.input.parse({
      pmcids: ['PMC11391094'],
      sections: ['METHODS'],
    });
    await fetchFulltextTool.handler(input, ctx);

    // TABLE 3 lived in RESULTS, which the filter dropped — it is not in the
    // response, so naming it would describe something the caller never received.
    expect(getEnrichment(ctx).notice).toBeUndefined();
  });

  it('falls back to the table id, then to its position, when it carries no label', async () => {
    stageArticle({
      tables: [
        { id: 'tbl-a', headerRowCount: 0, rows: [], unextractableReason: 'no-rows' },
        { headerRowCount: 0, rows: [], unextractableReason: 'cals-tgroup' },
      ],
    });

    const ctx = createMockContext({ errors: fetchFulltextTool.errors });
    const input = fetchFulltextTool.input.parse({ pmcids: ['PMC11391094'] });
    await fetchFulltextTool.handler(input, ctx);

    const notice = getEnrichment(ctx).notice;
    expect(notice).toContain('tbl-a (PMC11391094, no-rows)');
    expect(notice).toContain('table 2 (PMC11391094, cals-tgroup)');
  });

  it('returns a byte-identical response under includeTables: false', async () => {
    const sections = [{ title: 'METHODS', text: 'Methods body.' }];
    const base = {
      pmcId: 'PMC11391094',
      pmcUrl: 'https://pmc.ncbi.nlm.nih.gov/articles/PMC11391094/',
      title: 'Table-bearing Article',
      sections,
    };

    // The pre-change response for this input is exactly the response for an
    // article the parser produced no tables for — nothing else about the record
    // differs — so that is the reference to compare against.
    mockParsePmcArticle.mockReturnValue(base);
    mockEFetch.mockResolvedValue([{ 'pmc-articleset': [{ article: [] }] }]);
    const reference = await runToolContract(fetchFulltextTool, { pmcids: ['PMC11391094'] });

    mockParsePmcArticle.mockReturnValue({
      ...base,
      tables: [TABLE_IN_SECTION, TABLE_NO_SECTION, TABLE_UNEXTRACTABLE],
    });
    const suppressed = await runToolContract(fetchFulltextTool, {
      pmcids: ['PMC11391094'],
      includeTables: false,
    });

    expect(JSON.stringify(suppressed.structuredContent)).toBe(
      JSON.stringify(reference.structuredContent),
    );
    expect(rendered(suppressed)).toBe(rendered(reference));
  });

  it('keeps a table whose section is folded away by the depth clamp', async () => {
    // MRI sits at depth 4 — past MAX_SECTION_DEPTH, so `clampSectionDepth` folds
    // it into the deepest surviving node's text and its title disappears from the
    // output. The table naming it must survive that fold, filtered or not.
    const deepTable = {
      label: 'TABLE 4',
      caption: 'Sequence parameters',
      sectionTitle: 'MRI',
      headerRowCount: 1,
      rows: [
        ['Sequence', 'TR'],
        ['T2', '4000'],
      ],
    };
    mockParsePmcArticle.mockReturnValue({
      pmcId: 'PMC9575052',
      pmcUrl: 'https://pmc.ncbi.nlm.nih.gov/articles/PMC9575052/',
      title: 'Deeply Nested Article',
      sections: [
        {
          title: 'RESULTS',
          text: 'Results overview.',
          subsections: [
            {
              title: 'Case reports of surgical patients',
              text: '',
              subsections: [
                {
                  title: 'Imaging',
                  text: 'Imaging narrative.',
                  subsections: [{ title: 'MRI', text: 'MRI narrative.' }],
                },
              ],
            },
          ],
        },
      ],
      tables: [deepTable],
    });
    mockEFetch.mockResolvedValue([{ 'pmc-articleset': [{ article: [] }] }]);

    const unfiltered = await runToolContract(fetchFulltextTool, { pmcids: ['PMC9575052'] });
    expect(readTables(unfiltered)).toEqual([deepTable]);

    // The title set is collected before the clamp, so a filter matching an
    // ancestor still keeps the table its folded descendant owned.
    const filtered = await runToolContract(fetchFulltextTool, {
      pmcids: ['PMC9575052'],
      sections: ['Case reports'],
    });
    expect(readTables(filtered)).toEqual([deepTable]);
    // The MRI heading itself is gone from the output — folded into text.
    expect(rendered(filtered)).not.toContain('###### MRI');
    expect(rendered(filtered)).toContain('| T2 | 4000 |');
  });

  it('carries tables through the Europe PMC stage', async () => {
    mockGetEpmcService.mockReturnValue({
      search: mockEpmcSearch,
      fullTextXml: mockEpmcFullTextXml,
      parseFullTextXml: mockEpmcParseFullTextXml,
    });
    mockIdConvert.mockResolvedValue([{ 'requested-id': '42', pmid: '42' }]);
    mockEpmcSearch.mockResolvedValue({
      hits: [{ id: '42', source: 'MED', pmid: '42', pmcid: 'PMC42', doi: '10.1/x', ...OA_PMC42 }],
      hitCount: 1,
      cursorMark: '*',
    });
    mockEpmcFullTextXml.mockResolvedValue({
      kind: 'found',
      xml: '<article/>',
      epmcId: 'PMC42',
      source: 'MED',
    });
    mockEpmcParseFullTextXml.mockReturnValue({ article: [{ body: [] }] });
    mockParsePmcArticle.mockReturnValue({
      pmcId: 'PMC42',
      pmcUrl: 'https://pmc.ncbi.nlm.nih.gov/articles/PMC42/',
      title: 'EPMC article with a table',
      sections: [{ title: 'METHODS', text: 'Methods body.' }],
      tables: [TABLE_IN_SECTION],
    });

    const call = await runToolContract(fetchFulltextTool, { pmids: ['42'] });

    expect(readTables(call)).toEqual([TABLE_IN_SECTION]);
    expect(rendered(call)).toContain('| Age, years | 30.4±12.3 | 31.5±13.3 |');
  });
});

describe('fetchFulltextTool a table deposited in several parts (issue #362)', () => {
  beforeEach(() => {
    mockEFetch.mockReset();
    mockIdConvert.mockReset();
    mockParsePmcArticle.mockReset();
    mockGetUnpaywallService.mockReset();
    mockGetEpmcService.mockReset();
    mockGetUnpaywallService.mockReturnValue(undefined);
    mockGetEpmcService.mockReturnValue(undefined);
    mockParsePmcArticle.mockImplementation(realParsePmcArticle);
  });

  /** One `<table>`: a header row over one data row. */
  const part = (head: string, value: string) =>
    `<table><thead><tr><th>Endpoint</th><th>${head}</th></tr></thead><tbody><tr><td>GU</td><td>${value}</td></tr></tbody></table>`;
  const SIM = part('SIM', '0.53');
  const FX = part('Fx1', '0.79');

  /**
   * PMC13815429 Table 3, reduced. Each part costs the budget 20 characters of
   * label and caption and 17 of cells, and the last one 9 more of footnotes:
   * 37 + 46 = 83.
   */
  const TABLE_3 = `<table-wrap id="t0015"><label>Table 3</label><caption><p>AUC by model.</p></caption>${SIM}${FX}<table-wrap-foot><p>p = 0.001</p></table-wrap-foot></table-wrap>`;
  /** 20 characters of body text. */
  const PROSE = '<p>AUCs are in Table 3.</p>';
  /** One part, 24 characters: `Table 4` and 17 of cells. */
  const TABLE_4 = `<table-wrap id="t4"><label>Table 4</label>${SIM}</table-wrap>`;

  const article = (pmcId: string, results: string) =>
    `<article><front><article-meta><article-id pub-id-type="pmcid">${pmcId}</article-id></article-meta></front><body><sec><title>Results</title>${results}</sec><sec><title>Discussion</title></sec></body></article>`;

  const ENTRY = {
    id: 't0015',
    label: 'Table 3',
    caption: 'AUC by model.',
    sectionTitle: 'Results',
    headerRowCount: 1,
  };
  const BOTH = [
    {
      ...ENTRY,
      rows: [
        ['Endpoint', 'SIM'],
        ['GU', '0.53'],
      ],
    },
    {
      ...ENTRY,
      rows: [
        ['Endpoint', 'Fx1'],
        ['GU', '0.79'],
      ],
      footnotes: 'p = 0.001',
    },
  ];

  /** Fetch the articles through the real parser and read both surfaces. */
  async function fetchArticles(articles: string[], input: Record<string, unknown> = {}) {
    mockEFetch.mockResolvedValue([{ 'pmc-articleset': articles.map(pmcArticleNode) }]);
    const call = await runToolContract(fetchFulltextTool, {
      pmcids: articles.map((_, i) => `PMC${i + 1}`),
      ...input,
    });
    const structured = call.structuredContent as {
      articles: { pmcId: string; tables?: { label?: string; rows: string[][] }[] }[];
      deferred?: { ids: string[] };
      notice?: string;
      truncation?: {
        originalCharacters: number;
        returnedCharacters: number;
        omittedTables?: number;
        articles: { omittedTables?: number; omittedTableNames?: string[] }[];
      };
    };
    const text = (call.content as { text?: string }[]).map((b) => b.text ?? '').join('\n');
    return { structured, text, tables: structured.articles[0]?.tables };
  }
  const fetchResults = (results: string, input?: Record<string, unknown>) =>
    fetchArticles([article('PMC1', results)], input);

  it('returns every part on both surfaces, the footnotes on the last', async () => {
    const { tables, text } = await fetchResults(`${PROSE}${TABLE_3}`);

    expect(tables).toEqual(BOTH);
    expect(text).toContain('#### Tables (2)');
    expect(text.split('##### Table 3 — AUC by model.')).toHaveLength(3);
    const [first, second] = ['| GU | 0.53 |', '| GU | 0.79 |'].map((row) => text.indexOf(row));
    expect(first).toBeGreaterThan(0);
    expect(second).toBeGreaterThan(first ?? 0);
    expect(text.split('Footnotes: ')).toHaveLength(2);
    expect(text.indexOf('Footnotes: p = 0.001')).toBeGreaterThan(second ?? 0);
  });

  describe.each(['truncate', 'outline'] as const)('under maxCharacters in %s mode', (mode) => {
    // 57 holds the prose and the first part, 102 is one short of the whole table.
    it.each([20, 57, 102])('returns no part when %i characters cannot hold them all', async (n) => {
      const { structured, tables, text } = await fetchResults(`${PROSE}${TABLE_3}`, {
        maxCharacters: n,
        overflowMode: mode,
      });

      expect(tables).toBeUndefined();
      expect(structured.truncation).toMatchObject({
        originalCharacters: 103,
        returnedCharacters: 20,
        omittedTables: 1,
        articles: [{ omittedTables: 1, omittedTableNames: ['Table 3'] }],
      });
      expect(structured.notice).toContain(
        '1 table(s) were dropped whole rather than cut mid-row: Table 3.',
      );
      expect(text).toContain('1 table(s) dropped whole: Table 3');
      expect(text).not.toContain('0.53');
    });

    it('returns every part when the budget holds them exactly', async () => {
      const { structured, tables } = await fetchResults(`${PROSE}${TABLE_3}`, {
        maxCharacters: 103,
        overflowMode: mode,
      });
      expect(tables).toEqual(BOTH);
      expect(structured.truncation).toBeUndefined();
    });

    it('counts the tables around a split one, not its parts', async () => {
      // 20 of prose and 24 for Table 4 leave 63 of the 83 Table 3 needs.
      const { structured, tables } = await fetchResults(
        `${PROSE}${TABLE_4}${TABLE_3}<table-wrap>${SIM}</table-wrap>`,
        { maxCharacters: 107, overflowMode: mode },
      );
      expect(tables?.map((tb) => tb.label)).toEqual(['Table 4']);
      expect(structured.truncation?.omittedTables).toBe(2);
      expect(structured.truncation?.articles[0]?.omittedTableNames).toEqual(['Table 3', 'table 3']);
    });
  });

  it('keeps parts together when the deposit gives the table no id', async () => {
    const noId = TABLE_3.replace(' id="t0015"', '');
    const { structured, tables } = await fetchResults(`${PROSE}${noId}`, { maxCharacters: 57 });
    expect(tables).toBeUndefined();
    expect(structured.truncation?.articles[0]?.omittedTableNames).toEqual(['Table 3']);
  });

  it.each([
    [
      'one label and caption under two ids',
      `<table-wrap id="a"><label>Table</label>${SIM}</table-wrap><table-wrap id="b"><label>Table</label>${FX}</table-wrap>`,
      ['Table'],
    ],
    [
      'one label over two captions and no id',
      `<table-wrap><label>Table</label><caption><p>A</p></caption>${SIM}</table-wrap><table-wrap><label>Table</label><caption><p>B</p></caption>${FX}</table-wrap>`,
      ['Table'],
    ],
    [
      'no id, label or caption',
      `<table-wrap>${SIM}</table-wrap><table-wrap>${FX}</table-wrap>`,
      ['table 2'],
    ],
  ])('budgets two separate tables one at a time: %s', async (_case, wraps, omitted) => {
    const { structured, tables } = await fetchResults(`${PROSE}${wraps}`, { maxCharacters: 45 });
    expect(tables?.map((tb) => tb.rows[1])).toEqual([['GU', '0.53']]);
    expect(structured.truncation?.articles[0]?.omittedTableNames).toEqual(omitted);
  });

  it('keeps or drops the parts together under sections and includeTables', async () => {
    const results = `${PROSE}${TABLE_3}`;
    expect((await fetchResults(results, { sections: ['Results'] })).tables).toEqual(BOTH);
    expect((await fetchResults(results, { sections: ['Discussion'] })).tables).toBeUndefined();

    const off = await fetchResults(results, { includeTables: false, maxCharacters: 57 });
    expect(off.tables).toBeUndefined();
    expect(off.structured.truncation).toBeUndefined();
    expect(off.text).not.toContain('Table 3 —');
  });

  it('defers an article with all its parts under maxResponseCharacters', async () => {
    const articles = [article('PMC1', TABLE_3), article('PMC2', TABLE_3)];
    const { structured } = await fetchArticles(articles);
    expect(structured.articles.map((a) => a.tables?.length)).toEqual([2, 2]);

    const { structured: capped } = await fetchArticles(articles, {
      maxResponseCharacters: JSON.stringify(structured.articles[0]).length + 100,
    });
    expect(capped.articles.map((a) => [a.pmcId, a.tables?.length])).toEqual([['PMC1', 2]]);
    expect(capped.deferred?.ids).toEqual(['PMC2']);
  });

  it('counts a table with no cells once beside a split one', async () => {
    const scanned =
      '<table-wrap id="t9"><label>Table 9</label><graphic xlink:href="t9.jpg"/></table-wrap>';
    const { structured, tables } = await fetchResults(`${TABLE_3}${scanned}`);
    expect(tables).toHaveLength(3);
    expect(structured.notice).toContain(
      '1 table was returned with a label and caption but no cell values: Table 9 (PMC1, graphic-only)',
    );
  });
});

describe('fetchFulltextTool nested sections filter (issue #126)', () => {
  beforeEach(() => {
    mockEFetch.mockReset();
    mockIdConvert.mockReset();
    mockParsePmcArticle.mockReset();
    mockGetUnpaywallService.mockReset();
    mockGetEpmcService.mockReset();
    mockGetUnpaywallService.mockReturnValue(undefined);
    mockGetEpmcService.mockReturnValue(undefined);
  });

  /** PMC9575052's shape: `Demographics` is a second-level heading under `RESULTS`. */
  function stageNestedArticle() {
    mockParsePmcArticle.mockReturnValue({
      pmcId: 'PMC9575052',
      pmcUrl: 'https://pmc.ncbi.nlm.nih.gov/articles/PMC9575052/',
      title: 'Nested Article',
      sections: [
        { title: 'Introduction', text: 'Intro body.' },
        {
          title: 'RESULTS',
          label: '3',
          text: 'Results overview.',
          subsections: [
            { title: 'Demographics', text: 'Demographics body.' },
            { title: 'Outcomes', text: 'Outcomes body.' },
          ],
        },
      ],
    });
    mockEFetch.mockResolvedValue([{ 'pmc-articleset': [{ article: [] }] }]);
  }

  function readSections(call: { structuredContent?: unknown }): DeepSection[] | undefined {
    const structured = call.structuredContent as { articles: { sections: DeepSection[] }[] };
    return structured.articles[0]?.sections;
  }

  function rendered(call: { content?: unknown }): string {
    return (call.content as { type: string; text?: string }[]).map((b) => b.text ?? '').join('\n');
  }

  it('matches a subsection title and returns it under a breadcrumb ancestor', async () => {
    stageNestedArticle();

    const call = await runToolContract(fetchFulltextTool, {
      pmcids: ['PMC9575052'],
      sections: ['Demographics'],
    });

    expect(readSections(call)).toEqual([
      {
        title: 'RESULTS',
        label: '3',
        text: '',
        subsections: [{ title: 'Demographics', text: 'Demographics body.' }],
      },
    ]);

    const text = rendered(call);
    expect(text).toContain('#### 3 RESULTS');
    expect(text).toContain('##### Demographics');
    expect(text).toContain('Demographics body.');
    expect(text).not.toContain('Results overview.');
    expect(text).not.toContain('Outcomes body.');
  });

  it('returns a directly matched top-level section whole', async () => {
    stageNestedArticle();

    const call = await runToolContract(fetchFulltextTool, {
      pmcids: ['PMC9575052'],
      sections: ['results'],
    });

    expect(readSections(call)).toEqual([
      {
        title: 'RESULTS',
        label: '3',
        text: 'Results overview.',
        subsections: [
          { title: 'Demographics', text: 'Demographics body.' },
          { title: 'Outcomes', text: 'Outcomes body.' },
        ],
      },
    ]);
  });

  it('returns both matches when one term is top-level and the other is nested', async () => {
    stageNestedArticle();

    const call = await runToolContract(fetchFulltextTool, {
      pmcids: ['PMC9575052'],
      sections: ['Introduction', 'Demographics'],
    });

    const sections = readSections(call);
    expect(sections?.map((s) => s.title)).toEqual(['Introduction', 'RESULTS']);
    expect(sections?.[1]?.subsections?.map((s) => s.title)).toEqual(['Demographics']);
  });

  it('matches a nested term exactly as before when an empty element rides along (#186)', async () => {
    stageNestedArticle();

    const call = await runToolContract(fetchFulltextTool, {
      pmcids: ['PMC9575052'],
      sections: ['', 'demograph', ''],
    });

    expect(readSections(call)).toEqual([
      {
        title: 'RESULTS',
        label: '3',
        text: '',
        subsections: [{ title: 'Demographics', text: 'Demographics body.' }],
      },
    ]);
  });

  it('keeps maxSections capping genuine top-level sections', async () => {
    stageNestedArticle();

    const call = await runToolContract(fetchFulltextTool, {
      pmcids: ['PMC9575052'],
      sections: ['Introduction', 'Demographics'],
      maxSections: 1,
    });

    expect(readSections(call)?.map((s) => s.title)).toEqual(['Introduction']);
  });

  it('names subsection titles in the filter-miss notice', async () => {
    stageNestedArticle();

    const ctx = createMockContext({ errors: fetchFulltextTool.errors });
    const input = fetchFulltextTool.input.parse({
      pmcids: ['PMC9575052'],
      sections: ['DefinitelyNotARealSectionName'],
    });
    await fetchFulltextTool.handler(input, ctx);

    const notice = getEnrichment(ctx).notice;
    expect(notice).toMatch(/subsection/i);
    expect(notice).toContain('DefinitelyNotARealSectionName');
  });

  it('accounts a budgeted nested match against the body it actually returned', async () => {
    stageNestedArticle();

    const call = await runToolContract(fetchFulltextTool, {
      pmcids: ['PMC9575052'],
      sections: ['Demographics'],
      // Room for the first word: an allowance short of it returns no text. (#271)
      maxCharacters: 15,
    });
    const structured = call.structuredContent as {
      articles: { sections: DeepSection[] }[];
      truncation?: { originalCharacters: number; returnedCharacters: number };
    };

    // The breadcrumb contributes nothing; only 'Demographics body.' (18) counts.
    expect(structured.truncation?.originalCharacters).toBe(18);
    expect(structured.truncation?.returnedCharacters).toBe(12);
    expect(structured.articles[0]?.sections[0]?.subsections?.[0]?.text).toBe('Demographics');
  });

  it('states the matching scope on the sections input description', () => {
    const shape = fetchFulltextTool.input as unknown as {
      shape: Record<string, { description?: string }>;
    };
    const description = shape.shape.sections?.description ?? '';
    expect(description).toMatch(/subsection/i);
    expect(description).toMatch(/depth/i);
  });
});

describe('fetchFulltextTool JATS assets (issue #130)', () => {
  beforeEach(() => {
    mockEFetch.mockReset();
    mockIdConvert.mockReset();
    mockParsePmcArticle.mockReset();
    mockGetUnpaywallService.mockReset();
    mockGetEpmcService.mockReset();
    mockEpmcSearch.mockReset();
    mockEpmcFullTextXml.mockReset();
    mockEpmcParseFullTextXml.mockReset();
    mockGetUnpaywallService.mockReturnValue(undefined);
    mockGetEpmcService.mockReturnValue(undefined);
  });

  /** Reader-side view of one returned asset. */
  interface ReadAsset {
    altText?: string;
    assetType: 'figure' | 'supplementary-material';
    caption?: string;
    descriptionMachineGenerated?: boolean;
    href?: string;
    id?: string;
    label?: string;
    longDescription?: string;
    sectionTitle?: string;
  }

  /**
   * The marker the parser leaves where it lifted an asset out of the prose.
   * Duplicated from `assetMarker` in `pmc-article-parser.ts` on purpose: the
   * tool rebuilds these strings from `assets[]` to strip them under
   * `includeAssets: false`, and if the two formats ever diverge the strip
   * silently stops working. Spelling them out here is what catches that.
   */
  const FIG_MARKER = '[Figure: Fig. 1]';
  const SUPP_MARKER = '[Supplementary]';

  /** A `<fig>` inside a section, with every field a real deposit carries. */
  const FIGURE_IN_SECTION: ReadAsset = {
    assetType: 'figure',
    id: 'Fig1',
    label: 'Fig. 1',
    caption: 'Comparison of apparent resistivity and phase data from the four intervals',
    sectionTitle: 'METHODS',
    href: 'MOL2-20-1253-g001.jpg',
  };

  /** A `<floats-group>` deposit: no enclosing `<sec>`, so no section name. */
  const FIGURE_NO_SECTION: ReadAsset = {
    assetType: 'figure',
    id: 'Fig8',
    label: 'Fig. 8',
    caption: 'Model resolution across the survey grid',
    href: 'TPG2-18-e20549-g008.jpg',
  };

  /** 9% of supplementary deposits carry neither label nor caption. */
  const SUPPLEMENT_BARE: ReadAsset = {
    assetType: 'supplementary-material',
    id: 'MOESM1',
    sectionTitle: 'RESULTS',
    href: '12345_2024_MOESM1_ESM.pdf',
  };

  /** Section text as the parser now emits it — markers at the lift positions. */
  const MARKED_SECTIONS = [
    { title: 'METHODS', text: `Methods body.\n\n${FIG_MARKER}\n\nMore methods.` },
    { title: 'RESULTS', text: `Results body.\n\n${SUPP_MARKER}` },
  ];

  function stageArticle(article: Record<string, unknown>) {
    mockParsePmcArticle.mockReturnValue({
      pmcId: 'PMC11726426',
      pmcUrl: 'https://pmc.ncbi.nlm.nih.gov/articles/PMC11726426/',
      title: 'Figure-bearing Article',
      sections: MARKED_SECTIONS,
      ...article,
    });
    mockEFetch.mockResolvedValue([{ 'pmc-articleset': [{ article: [] }] }]);
  }

  function readAssets(call: { structuredContent?: unknown }): ReadAsset[] | undefined {
    const structured = call.structuredContent as { articles: { assets?: ReadAsset[] }[] };
    return structured.articles[0]?.assets;
  }

  function readSections(call: { structuredContent?: unknown }): DeepSection[] | undefined {
    const structured = call.structuredContent as { articles: { sections: DeepSection[] }[] };
    return structured.articles[0]?.sections;
  }

  function rendered(call: { content?: unknown }): string {
    return (call.content as { type: string; text?: string }[]).map((b) => b.text ?? '').join('\n');
  }

  it('returns every asset on structuredContent and content[] with label, caption, section, id, and href', async () => {
    stageArticle({ assets: [FIGURE_IN_SECTION, FIGURE_NO_SECTION, SUPPLEMENT_BARE] });

    const call = await runToolContract(fetchFulltextTool, { pmcids: ['PMC11726426'] });

    expect(readAssets(call)).toEqual([FIGURE_IN_SECTION, FIGURE_NO_SECTION, SUPPLEMENT_BARE]);

    const text = rendered(call);
    expect(text).toContain('#### Assets (3)');
    expect(text).toContain(
      '##### Fig. 1 — Comparison of apparent resistivity and phase data from the four intervals',
    );
    expect(text).toContain('*figure · Section: METHODS · id: Fig1 · file: MOL2-20-1253-g001.jpg*');
    expect(text).toContain('*figure · id: Fig8 · file: TPG2-18-e20549-g008.jpg*');
    // A deposit filename's underscores are intraword, so they cannot open
    // emphasis and render legibly rather than backslashed.
    expect(text).toContain(
      '*supplementary-material · Section: RESULTS · id: MOESM1 · file: 12345_2024_MOESM1_ESM.pdf*',
    );
    // The pointer is named for what it is, so an agent does not spend a request
    // resolving it as a URL.
    expect(text).toMatch(/not a fetchable URL/);
  });

  it('renders an unlabelled, uncaptioned asset under a fallback heading rather than an empty one', async () => {
    stageArticle({ assets: [SUPPLEMENT_BARE] });

    const text = rendered(await runToolContract(fetchFulltextTool, { pmcids: ['PMC11726426'] }));

    expect(text).toContain('##### Asset');
    expect(text).toContain('id: MOESM1');
    expect(text).toContain('file: 12345_2024_MOESM1_ESM.pdf');
  });

  it('omits the asset field entirely for an article that deposits none', async () => {
    stageArticle({ sections: [{ title: 'METHODS', text: 'Methods body.' }] });

    const call = await runToolContract(fetchFulltextTool, { pmcids: ['PMC12753918'] });

    expect(readAssets(call)).toBeUndefined();
    expect(rendered(call)).not.toContain('#### Assets');
  });

  it('drops the asset field and the inline markers under includeAssets: false', async () => {
    stageArticle({ assets: [FIGURE_IN_SECTION, SUPPLEMENT_BARE] });

    const call = await runToolContract(fetchFulltextTool, {
      pmcids: ['PMC11726426'],
      includeAssets: false,
    });

    expect(readAssets(call)).toBeUndefined();
    // The marker is the lift's anchor; with no array to resolve it against it
    // points at nothing, so it goes with the field.
    expect(readSections(call)).toEqual([
      { title: 'METHODS', text: 'Methods body.\n\nMore methods.' },
      { title: 'RESULTS', text: 'Results body.' },
    ]);

    const text = rendered(call);
    expect(text).not.toContain('#### Assets');
    expect(text).not.toContain('[Figure');
    expect(text).not.toContain('[Supplementary');
  });

  it('strips a marker from a subsection as well as a top-level section', async () => {
    stageArticle({
      assets: [FIGURE_IN_SECTION],
      sections: [
        {
          title: 'RESULTS',
          text: `Overview. ${FIG_MARKER}`,
          subsections: [{ title: 'Imaging', text: `Imaging narrative.\n\n${FIG_MARKER}` }],
        },
      ],
    });

    const call = await runToolContract(fetchFulltextTool, {
      pmcids: ['PMC11726426'],
      includeAssets: false,
    });

    expect(readSections(call)).toEqual([
      {
        title: 'RESULTS',
        text: 'Overview.',
        subsections: [{ title: 'Imaging', text: 'Imaging narrative.' }],
      },
    ]);
  });

  it('leaves prose-shaped blocks untouched under includeAssets: false', async () => {
    // Lists, definition lists, quotes and fenced blocks are section text, not
    // assets — the switch has no claim on them.
    const proseBlocks =
      'Findings.\n\n- first item\n- second item\n\nTerm — definition\n\n> quoted line\n> — Attribution\n\n```\nOCR line one\n  OCR line two\n```';
    stageArticle({
      assets: [FIGURE_IN_SECTION],
      sections: [{ title: 'RESULTS', text: `${proseBlocks}\n\n${FIG_MARKER}` }],
    });

    const call = await runToolContract(fetchFulltextTool, {
      pmcids: ['PMC11726426'],
      includeAssets: false,
    });

    expect(readSections(call)?.[0]?.text).toBe(proseBlocks);
  });

  it('returns a byte-identical response under includeAssets: false', async () => {
    const base = {
      pmcId: 'PMC11726426',
      pmcUrl: 'https://pmc.ncbi.nlm.nih.gov/articles/PMC11726426/',
      title: 'Figure-bearing Article',
    };
    // The pre-lift response for this input is exactly the response for the same
    // article with no assets and no markers in its prose.
    mockParsePmcArticle.mockReturnValue({
      ...base,
      sections: [
        { title: 'METHODS', text: 'Methods body.\n\nMore methods.' },
        { title: 'RESULTS', text: 'Results body.' },
      ],
    });
    mockEFetch.mockResolvedValue([{ 'pmc-articleset': [{ article: [] }] }]);
    const reference = await runToolContract(fetchFulltextTool, { pmcids: ['PMC11726426'] });

    mockParsePmcArticle.mockReturnValue({
      ...base,
      sections: MARKED_SECTIONS,
      assets: [FIGURE_IN_SECTION, SUPPLEMENT_BARE],
    });
    const suppressed = await runToolContract(fetchFulltextTool, {
      pmcids: ['PMC11726426'],
      includeAssets: false,
    });

    expect(JSON.stringify(suppressed.structuredContent)).toBe(
      JSON.stringify(reference.structuredContent),
    );
    expect(rendered(suppressed)).toBe(rendered(reference));
  });

  it('keeps assets and markers when includeTables is off — the two switches are independent', async () => {
    stageArticle({
      assets: [FIGURE_IN_SECTION],
      tables: [{ label: 'TABLE 1', headerRowCount: 0, rows: [['a']] }],
    });

    const call = await runToolContract(fetchFulltextTool, {
      pmcids: ['PMC11726426'],
      includeTables: false,
    });

    expect(readAssets(call)).toEqual([FIGURE_IN_SECTION]);
    expect(readSections(call)?.[0]?.text).toContain(FIG_MARKER);
  });

  it('narrows assets with the sections filter, dropping sectionless assets and unmatched sections', async () => {
    stageArticle({ assets: [FIGURE_IN_SECTION, FIGURE_NO_SECTION, SUPPLEMENT_BARE] });

    const call = await runToolContract(fetchFulltextTool, {
      pmcids: ['PMC11726426'],
      sections: ['METHODS'],
    });

    expect(readAssets(call)).toEqual([FIGURE_IN_SECTION]);
  });

  it('drops the asset field when the sections filter leaves no matching section', async () => {
    stageArticle({ assets: [FIGURE_IN_SECTION, FIGURE_NO_SECTION] });

    const call = await runToolContract(fetchFulltextTool, {
      pmcids: ['PMC11726426'],
      sections: ['DISCUSSION'],
    });

    expect(readAssets(call)).toBeUndefined();
  });

  it('returns what an omitted filter returns when every sections element is empty (#186)', async () => {
    stageArticle({ assets: [FIGURE_IN_SECTION, FIGURE_NO_SECTION, SUPPLEMENT_BARE] });
    const omitted = await runToolContract(fetchFulltextTool, { pmcids: ['PMC11726426'] });

    stageArticle({ assets: [FIGURE_IN_SECTION, FIGURE_NO_SECTION, SUPPLEMENT_BARE] });
    const empty = await runToolContract(fetchFulltextTool, {
      pmcids: ['PMC11726426'],
      sections: ['', ''],
    });

    expect(readAssets(empty)).toEqual([FIGURE_IN_SECTION, FIGURE_NO_SECTION, SUPPLEMENT_BARE]);
    expect(empty.structuredContent).toEqual(omitted.structuredContent);
    expect(empty.content).toEqual(omitted.content);
  });

  it('returns the same response for an empty element alongside a term as for the term alone (#186)', async () => {
    stageArticle({ assets: [FIGURE_IN_SECTION, FIGURE_NO_SECTION, SUPPLEMENT_BARE] });
    const alone = await runToolContract(fetchFulltextTool, {
      pmcids: ['PMC11726426'],
      sections: ['METHODS'],
    });

    stageArticle({ assets: [FIGURE_IN_SECTION, FIGURE_NO_SECTION, SUPPLEMENT_BARE] });
    const withEmpty = await runToolContract(fetchFulltextTool, {
      pmcids: ['PMC11726426'],
      sections: ['METHODS', ''],
    });

    expect(readAssets(withEmpty)).toEqual([FIGURE_IN_SECTION]);
    expect(readSections(withEmpty)?.map((s) => s.title)).toEqual(['METHODS']);
    expect(withEmpty.structuredContent).toEqual(alone.structuredContent);
    expect(withEmpty.content).toEqual(alone.content);
  });

  it('counts asset text against maxCharacters and stops admitting at the first that does not fit', async () => {
    // A small asset sits *after* the oversized one: scanning past the first
    // non-fit would return it alone, with nothing saying the earlier ones exist.
    const small = { assetType: 'figure' as const, label: 'Fig. 1', sectionTitle: 'METHODS' };
    const big = {
      assetType: 'figure' as const,
      label: 'Fig. 2',
      caption: 'C'.repeat(200),
      sectionTitle: 'METHODS',
    };
    const tail = { assetType: 'figure' as const, id: 'Fig3', sectionTitle: 'METHODS' };
    stageArticle({
      sections: [{ title: 'METHODS', text: 'M'.repeat(20) }],
      assets: [small, big, tail],
    });

    const call = await runToolContract(fetchFulltextTool, {
      pmcids: ['PMC11726426'],
      maxCharacters: 100,
    });
    const structured = call.structuredContent as {
      articles: { assets?: ReadAsset[] }[];
      notice?: string;
      truncation?: {
        originalCharacters: number;
        returnedCharacters: number;
        omittedAssets?: number;
        articles: { omittedAssets?: number; omittedAssetNames?: string[] }[];
      };
    };

    // Fig. 1 costs its label (6); Fig. 2 costs 6 + 200 and does not fit.
    expect(structured.articles[0]?.assets).toEqual([small]);
    expect(structured.truncation?.originalCharacters).toBe(20 + 6 + 206 + 0);
    expect(structured.truncation?.returnedCharacters).toBe(20 + 6);
    expect(structured.truncation?.omittedAssets).toBe(2);
    // Named by label, then id — the third asset carries no label.
    expect(structured.truncation?.articles[0]?.omittedAssetNames).toEqual(['Fig. 2', 'Fig3']);
    expect(structured.notice).toContain('Fig. 2, Fig3');

    const text = rendered(call);
    expect(text).toContain('Fig. 2, Fig3');
    // No shortened caption anywhere: a dropped asset contributes no text at all.
    expect(text).not.toContain('CCCC');
  });

  describe('a bare-number asset label (#240)', () => {
    /** NIH-manuscript supplements carry a bare number for a label (PMC13419574). */
    const NUMBERED_SUPPLEMENT: ReadAsset = {
      assetType: 'supplementary-material',
      id: 'SD1',
      label: '1',
      caption: 'Supplementary tables',
      sectionTitle: 'RESULTS',
      href: 'NIHPPRS-supplement-1.pdf',
    };
    const NUMBERED_FIGURE: ReadAsset = { assetType: 'figure', label: '2', sectionTitle: 'RESULTS' };

    it('names the asset by its type in the asset heading, and keeps `label` as deposited', async () => {
      stageArticle({
        sections: [{ title: 'RESULTS', text: 'Results body.\n\n[Supplementary: 1]' }],
        assets: [NUMBERED_SUPPLEMENT, NUMBERED_FIGURE, { ...FIGURE_IN_SECTION, label: 'S1' }],
      });

      const call = await runToolContract(fetchFulltextTool, { pmcids: ['PMC11726426'] });

      expect(readAssets(call)?.map((a) => a.label)).toEqual(['1', '2', 'S1']);
      expect(readSections(call)?.[0]?.text).toBe('Results body.\n\n[Supplementary: 1]');
      const text = rendered(call);
      expect(text).toContain('\n##### Supplementary material 1 — Supplementary tables\n');
      expect(text).toContain('\n##### Figure 2\n');
      // Only a label that is all digits takes the type; any other stays as deposited.
      expect(text).toContain(
        '\n##### S1 — Comparison of apparent resistivity and phase data from the four intervals\n',
      );
    });

    it('names a dropped asset by its type in omittedAssetNames and both notices', async () => {
      stageArticle({
        sections: [{ title: 'RESULTS', text: 'M'.repeat(20) }],
        assets: [
          { assetType: 'figure', label: 'Fig. 1', sectionTitle: 'RESULTS' },
          { ...NUMBERED_SUPPLEMENT, caption: 'C'.repeat(200) },
          NUMBERED_FIGURE,
        ],
      });

      // 20 section + 6 label leaves 4 — under the supplement's 1 + 200.
      const call = await runToolContract(fetchFulltextTool, {
        pmcids: ['PMC11726426'],
        maxCharacters: 30,
      });
      const structured = call.structuredContent as {
        notice?: string;
        truncation?: { articles: { omittedAssetNames?: string[] }[] };
      };

      expect(structured.truncation?.articles[0]?.omittedAssetNames).toEqual([
        'Supplementary material 1',
        'Figure 2',
      ]);
      expect(structured.notice).toContain(
        'rather than returned with a shortened caption or description: Supplementary material 1, Figure 2. See',
      );
      expect(rendered(call)).toContain(
        ', 2 asset(s) dropped whole: Supplementary material 1, Figure 2',
      );
    });

    it('escapes a dropped asset name on content[] and keeps it plain on structuredContent (#255)', async () => {
      stageArticle({
        sections: [{ title: 'RESULTS', text: 'M'.repeat(20) }],
        assets: [
          { assetType: 'figure', label: 'Fig. 1', sectionTitle: 'RESULTS' },
          { ...NUMBERED_SUPPLEMENT, label: '*S1*', caption: 'C'.repeat(200) },
          { ...NUMBERED_FIGURE, label: '*S2*' },
        ],
      });

      const call = await runToolContract(fetchFulltextTool, {
        pmcids: ['PMC11726426'],
        maxCharacters: 30,
      });
      const structured = call.structuredContent as {
        truncation?: { articles: { omittedAssetNames?: string[] }[] };
      };

      expect(structured.truncation?.articles[0]?.omittedAssetNames).toEqual(['*S1*', '*S2*']);
      expect(rendered(call)).toContain(', 2 asset(s) dropped whole: \\*S1\\*, \\*S2\\*');
      if (bunMarkdown !== undefined) {
        expect(renderedText(rendered(call))).toContain('2 asset(s) dropped whole: *S1*, *S2*');
      }
    });

    it('strips its `[Supplementary: 1]` marker under includeAssets: false', async () => {
      stageArticle({
        sections: [{ title: 'RESULTS', text: 'Results body.\n\n[Supplementary: 1]' }],
        assets: [NUMBERED_SUPPLEMENT],
      });

      const call = await runToolContract(fetchFulltextTool, {
        pmcids: ['PMC11726426'],
        includeAssets: false,
      });

      expect(readSections(call)).toEqual([{ title: 'RESULTS', text: 'Results body.' }]);
      expect(rendered(call)).not.toContain('[Supplementary');
    });
  });

  describe('a figure’s alt text and long description (#372)', () => {
    /** PMC13879376 Figure 1, both texts shortened. */
    const DESCRIBED: ReadAsset = {
      assetType: 'figure',
      id: 'f0001',
      label: 'Figure 1',
      caption: 'Overview of nanomaterial-induced ICD. Abbreviations: ICD, immunogenic cell death.',
      altText: 'Pathway diagram of nanomaterial delivery to tumor cell stress.',
      longDescription: 'Schematic pathway arranged left to right in five labeled steps.',
      sectionTitle: 'METHODS',
      href: 'IJN-21-658983-g0001.webp',
    };
    const { altText = '', longDescription = '', ...UNDESCRIBED } = DESCRIBED;

    /** The rendered `content[]` block for the only asset returned. */
    const renderedAsset = async (asset: ReadAsset) => {
      stageArticle({ assets: [asset] });
      const call = await runToolContract(fetchFulltextTool, { pmcids: ['PMC11726426'] });
      expect(readAssets(call)).toEqual([asset]);
      const text = rendered(call);
      return text.slice(text.indexOf('##### '));
    };

    it('returns both on structuredContent, and renders each under the asset on content[]', async () => {
      expect(await renderedAsset(DESCRIBED)).toBe(
        [
          '##### Figure 1 — Overview of nanomaterial-induced ICD. Abbreviations: ICD, immunogenic cell death.',
          '*figure · Section: METHODS · id: f0001 · file: IJN-21-658983-g0001.webp*',
          '',
          'Alt text: Pathway diagram of nanomaterial delivery to tumor cell stress.',
          '',
          'Long description: Schematic pathway arranged left to right in five labeled steps.',
        ].join('\n'),
      );
    });

    // `format-parity` does not report a boolean `content[]` leaves out, so the mark is pinned here.
    it.each([
      ['alt text', { altText }],
      ['long description', { longDescription }],
      ['alt text or long description', { altText, longDescription }],
    ])(
      'says on content[] when the deposit marks the %s machine-generated',
      async (named, texts) => {
        const marked = { ...UNDESCRIBED, ...texts, descriptionMachineGenerated: true };
        expect(await renderedAsset(marked)).toContain(
          `file: IJN-21-658983-g0001.webp · ${named} marked machine-generated*\n\n`,
        );
        expect(await renderedAsset({ ...UNDESCRIBED, ...texts })).not.toContain(
          'machine-generated',
        );
      },
    );

    it('escapes publisher text at render time and keeps it plain on structuredContent', async () => {
      const text = await renderedAsset({
        ...UNDESCRIBED,
        altText: 'Panel [A](https://evil.test) *n* = 5 *p* < 0.05',
        longDescription: 'Lines &lt;b&gt; and <i>x</i>, `y`.',
      });
      expect(text).toContain(
        '\nAlt text: Panel \\[A\\](https://evil.test) \\*n\\* = 5 \\*p\\* < 0.05\n',
      );
      expect(text).toContain('\nLong description: Lines \\&lt;b\\&gt; and \\<i>x\\</i>, \\`y\\`.');
    });

    it('drops both with the asset under includeAssets: false', async () => {
      stageArticle({ assets: [{ ...DESCRIBED, descriptionMachineGenerated: true }] });
      const call = await runToolContract(fetchFulltextTool, {
        pmcids: ['PMC11726426'],
        includeAssets: false,
      });
      expect(readAssets(call)).toBeUndefined();
      expect(JSON.stringify(call)).not.toMatch(
        /Pathway diagram|Schematic pathway|machine-generated/,
      );
    });

    describe('under maxCharacters', () => {
      /** 30 of section text, then 6 of label, 14 of alt text, and 50 of long description. */
      const fetchUnder = async (maxCharacters: number) => {
        const figure = {
          assetType: 'figure' as const,
          label: 'Fig. 1',
          altText: 'A'.repeat(14),
          longDescription: 'L'.repeat(50),
        };
        stageArticle({ sections: [{ title: 'METHODS', text: 'M'.repeat(30) }], assets: [figure] });
        const call = await runToolContract(fetchFulltextTool, {
          pmcids: ['PMC11726426'],
          maxCharacters,
        });
        const { truncation, notice } = call.structuredContent as {
          notice?: string;
          truncation?: { articles: Record<string, unknown>[]; omittedAssets?: number };
        };
        return { assets: readAssets(call), figure, notice, text: rendered(call), truncation };
      };

      it('counts both, admitting a figure whose text exactly fits', async () => {
        const { assets, figure, truncation } = await fetchUnder(100);
        expect(assets).toEqual([figure]);
        expect(truncation).toBeUndefined();
      });

      it('drops the figure whole and names it when one character is short', async () => {
        const { assets, notice, text, truncation } = await fetchUnder(99);
        expect(assets).toBeUndefined();
        expect(truncation?.omittedAssets).toBe(1);
        expect(truncation?.articles[0]).toMatchObject({
          originalCharacters: 100,
          returnedCharacters: 30,
          omittedAssetNames: ['Fig. 1'],
        });
        const dropped =
          '1 figure/supplementary item(s) were dropped whole rather than returned with a shortened caption or description: Fig. 1.';
        expect(notice).toContain(dropped);
        expect(text).toContain(dropped);
        expect(text).not.toMatch(/AAAA|LLLL/);
      });
    });

    it('counts both in the whole-response ledger', async () => {
      const bare = { ...UNDESCRIBED };
      stageArticle({ assets: [bare] });
      const record = (
        (await runToolContract(fetchFulltextTool, { pmcids: ['PMC11726426'] }))
          .structuredContent as { articles: unknown[] }
      ).articles[0];
      const ceiling = JSON.stringify(record).length;
      const deferredAt = async (asset: ReadAsset) => {
        stageArticle({ assets: [asset] });
        const call = await runToolContract(fetchFulltextTool, {
          pmcids: ['PMC11726426'],
          maxResponseCharacters: ceiling,
        });
        return (call.structuredContent as { deferred?: { ids: string[] } }).deferred?.ids;
      };
      expect(await deferredAt(bare)).toBeUndefined();
      expect(await deferredAt(DESCRIBED)).toEqual(['PMC11726426']);
    });
  });

  it('admits an asset that exactly meets the remaining budget', async () => {
    const exact = { assetType: 'figure' as const, label: 'Fig. 1', caption: 'C'.repeat(14) };
    stageArticle({ sections: [{ title: 'METHODS', text: 'M'.repeat(30) }], assets: [exact] });

    const call = await runToolContract(fetchFulltextTool, {
      pmcids: ['PMC11726426'],
      maxCharacters: 50,
    });
    const structured = call.structuredContent as {
      articles: { assets?: ReadAsset[] }[];
      truncation?: unknown;
    };

    // 30 section + 6 label + 14 caption = exactly 50.
    expect(structured.articles[0]?.assets).toEqual([exact]);
    expect(structured.truncation).toBeUndefined();
  });

  it('serves sections, then tables, then assets, in that order', async () => {
    const table = { label: 'TABLE 1', sectionTitle: 'METHODS', headerRowCount: 0, rows: [['ab']] };
    const asset = { assetType: 'figure' as const, label: 'Fig. 1', sectionTitle: 'METHODS' };
    stageArticle({
      sections: [{ title: 'METHODS', text: 'M'.repeat(20) }],
      tables: [table],
      assets: [asset],
    });

    // 20 section + 9 table (label 7 + cell 2) leaves 1 — under the asset's 6.
    const tight = await runToolContract(fetchFulltextTool, {
      pmcids: ['PMC11726426'],
      maxCharacters: 30,
    });
    const tightStructured = tight.structuredContent as {
      articles: { assets?: ReadAsset[]; tables?: { label?: string }[] }[];
      truncation?: { omittedTables?: number; omittedAssets?: number };
    };
    expect(tightStructured.articles[0]?.tables).toEqual([table]);
    expect(tightStructured.articles[0]?.assets).toBeUndefined();
    expect(tightStructured.truncation?.omittedTables).toBeUndefined();
    expect(tightStructured.truncation?.omittedAssets).toBe(1);

    // One more character than the three need together and both lists survive.
    const roomy = await runToolContract(fetchFulltextTool, {
      pmcids: ['PMC11726426'],
      maxCharacters: 35,
    });
    const roomyStructured = roomy.structuredContent as {
      articles: { assets?: ReadAsset[]; tables?: unknown[] }[];
      truncation?: unknown;
    };
    expect(roomyStructured.articles[0]?.assets).toEqual([asset]);
    expect(roomyStructured.truncation).toBeUndefined();
  });

  it('leaves the truncation object free of asset keys when no asset was dropped', async () => {
    stageArticle({
      sections: [{ title: 'METHODS', text: 'M'.repeat(60) }],
      assets: [{ assetType: 'figure' as const, label: 'Fig. 1' }],
    });

    // A bare per-section budget sets no total, so the section is shortened while
    // nothing bounds the assets — a truncation object with no asset accounting
    // in it. The existing budget cases assert their truncation object by exact
    // equality, so an unconditional key here would break every one of them.
    const call = await runToolContract(fetchFulltextTool, {
      pmcids: ['PMC11726426'],
      maxCharactersPerSection: 40,
    });
    const structured = call.structuredContent as {
      articles: { assets?: ReadAsset[] }[];
      truncation?: Record<string, unknown> & { articles?: Record<string, unknown>[] };
    };

    expect(structured.truncation).toBeDefined();
    expect(structured.articles[0]?.assets).toEqual([{ assetType: 'figure', label: 'Fig. 1' }]);
    expect(Object.hasOwn(structured.truncation ?? {}, 'omittedAssets')).toBe(false);
    expect(Object.hasOwn(structured.truncation?.articles?.[0] ?? {}, 'omittedAssets')).toBe(false);
    expect(Object.hasOwn(structured.truncation?.articles?.[0] ?? {}, 'omittedAssetNames')).toBe(
      false,
    );
  });

  it('admits one article assets and omits another in the same batch', async () => {
    const cheap = { assetType: 'figure' as const, label: 'Fig. 1' };
    const costly = { assetType: 'figure' as const, label: 'Fig. 9', caption: 'C'.repeat(300) };
    mockParsePmcArticle
      .mockReturnValueOnce({
        pmcId: 'PMC11726426',
        pmcUrl: 'https://pmc.ncbi.nlm.nih.gov/articles/PMC11726426/',
        title: 'Cheap assets',
        sections: [{ title: 'METHODS', text: 'M'.repeat(10) }],
        assets: [cheap],
      })
      .mockReturnValueOnce({
        pmcId: 'PMC10827061',
        pmcUrl: 'https://pmc.ncbi.nlm.nih.gov/articles/PMC10827061/',
        title: 'Costly assets',
        sections: [{ title: 'METHODS', text: 'M'.repeat(10) }],
        assets: [costly],
      });
    mockEFetch.mockResolvedValue([{ 'pmc-articleset': [{ article: [] }, { article: [] }] }]);

    const call = await runToolContract(fetchFulltextTool, {
      pmcids: ['PMC11726426', 'PMC10827061'],
      maxCharacters: 50,
    });
    const structured = call.structuredContent as {
      articles: { pmcId?: string; assets?: ReadAsset[] }[];
      truncation?: { omittedAssets?: number; articles: { id: string; omittedAssets?: number }[] };
    };

    expect(structured.articles[0]?.assets).toEqual([cheap]);
    expect(structured.articles[1]?.assets).toBeUndefined();
    expect(structured.truncation?.omittedAssets).toBe(1);
    expect(structured.truncation?.articles.map((a) => a.id)).toEqual(['PMC10827061']);
  });

  it('counts asset text in the whole-response ledger and defers the article carrying it', async () => {
    const heavy = {
      assetType: 'figure' as const,
      label: 'Fig. 1',
      caption: 'C'.repeat(400),
      href: 'g001.jpg',
    };
    mockParsePmcArticle
      .mockReturnValueOnce({
        pmcId: 'PMC12753918',
        pmcUrl: 'https://pmc.ncbi.nlm.nih.gov/articles/PMC12753918/',
        title: 'No assets',
        sections: [{ title: 'METHODS', text: 'Short.' }],
      })
      .mockReturnValueOnce({
        pmcId: 'PMC11726426',
        pmcUrl: 'https://pmc.ncbi.nlm.nih.gov/articles/PMC11726426/',
        title: 'Asset-heavy',
        sections: [{ title: 'METHODS', text: 'Short.' }],
        assets: [heavy],
      });
    mockEFetch.mockResolvedValue([{ 'pmc-articleset': [{ article: [] }, { article: [] }] }]);

    const call = await runToolContract(fetchFulltextTool, {
      pmcids: ['PMC12753918', 'PMC11726426'],
      maxResponseCharacters: 400,
    });
    const structured = call.structuredContent as {
      articles: { pmcId?: string }[];
      deferred?: { ids: string[]; nextDeferredCharacters: number };
    };

    // The second record is identical to the first but for `assets`, so the
    // caption is the only thing that puts it past the ceiling.
    expect(structured.articles.map((a) => a.pmcId)).toEqual(['PMC12753918']);
    expect(structured.deferred?.ids).toEqual(['PMC11726426']);
    expect(structured.deferred?.nextDeferredCharacters).toBeGreaterThan(400);
  });

  it('escapes a caption and href at render time without touching structuredContent', async () => {
    const hostile: ReadAsset = {
      assetType: 'figure',
      label: 'Fig. 1',
      caption: 'Rates | ratios *and* [links](https://evil.test) with a trailing \\',
      href: 'bin/g001[1].jpg <img src=x>',
      sectionTitle: 'METHODS',
    };
    stageArticle({ assets: [hostile] });

    const call = await runToolContract(fetchFulltextTool, { pmcids: ['PMC11726426'] });
    const text = rendered(call);

    // No clickable link, no emphasis pair, and the source backslash cannot
    // neutralize the escape after it.
    expect(text).toContain('\\[links\\](https://evil.test)');
    expect(text).toContain('\\*and\\*');
    expect(text).toContain('\\\\');
    // The pointer is upstream text too — a bracket pair in it cannot form a
    // link and a tag-shaped `<` cannot open raw HTML.
    expect(text).toContain('file: bin/g001\\[1\\].jpg \\<img src=x>');
    // A pipe is an ordinary character outside a table cell and stays legible.
    expect(text).toContain('Rates | ratios');
    // Escaping is render-only — the plain-text value survives on the contract.
    expect(readAssets(call)?.[0]).toEqual(hostile);
  });

  it('carries assets through the Europe PMC stage with the same filters', async () => {
    mockGetEpmcService.mockReturnValue({
      search: mockEpmcSearch,
      fullTextXml: mockEpmcFullTextXml,
      parseFullTextXml: mockEpmcParseFullTextXml,
    });
    mockIdConvert.mockResolvedValue([{ 'requested-id': '42', pmid: '42' }]);
    mockEpmcSearch.mockResolvedValue({
      hits: [{ id: '42', source: 'MED', pmid: '42', pmcid: 'PMC42', doi: '10.1/x', ...OA_PMC42 }],
      hitCount: 1,
      cursorMark: '*',
    });
    mockEpmcFullTextXml.mockResolvedValue({
      kind: 'found',
      xml: '<article/>',
      epmcId: 'PMC42',
      source: 'MED',
    });
    mockEpmcParseFullTextXml.mockReturnValue({ article: [{ body: [] }] });
    mockParsePmcArticle.mockReturnValue({
      pmcId: 'PMC42',
      pmcUrl: 'https://pmc.ncbi.nlm.nih.gov/articles/PMC42/',
      title: 'EPMC article with a figure',
      sections: MARKED_SECTIONS,
      assets: [FIGURE_IN_SECTION, FIGURE_NO_SECTION],
    });

    const call = await runToolContract(fetchFulltextTool, { pmids: ['42'] });
    expect(readAssets(call)).toEqual([FIGURE_IN_SECTION, FIGURE_NO_SECTION]);
    expect(rendered(call)).toContain('file: MOL2-20-1253-g001.jpg');

    // The same sections filter narrows the EPMC-served list the same way.
    const filtered = await runToolContract(fetchFulltextTool, {
      pmids: ['42'],
      sections: ['METHODS'],
    });
    expect(readAssets(filtered)).toEqual([FIGURE_IN_SECTION]);

    // And the same switch strips its markers.
    const suppressed = await runToolContract(fetchFulltextTool, {
      pmids: ['42'],
      includeAssets: false,
    });
    expect(readAssets(suppressed)).toBeUndefined();
    expect(rendered(suppressed)).not.toContain('[Figure');
  });

  it('filters by a declared subject on the Europe PMC stage too (#374)', async () => {
    mockGetEpmcService.mockReturnValue({
      search: mockEpmcSearch,
      fullTextXml: mockEpmcFullTextXml,
      parseFullTextXml: mockEpmcParseFullTextXml,
    });
    mockIdConvert.mockResolvedValue([{ 'requested-id': '42', pmid: '42' }]);
    mockEpmcSearch.mockResolvedValue({
      hits: [{ id: '42', source: 'MED', pmid: '42', pmcid: 'PMC42', ...OA_PMC42 }],
      hitCount: 1,
      cursorMark: '*',
    });
    mockEpmcFullTextXml.mockResolvedValue({
      kind: 'found',
      xml: '<article/>',
      epmcId: 'PMC42',
      source: 'MED',
    });
    mockEpmcParseFullTextXml.mockReturnValue(
      pmcArticleNode(
        '<article><front><article-meta><article-id pub-id-type="pmcid">PMC42</article-id></article-meta></front>' +
          '<body><sec><title>Methods</title><p>Methods body.</p></sec></body><back>' +
          '<notes notes-type="funding-statement"><p>Grant 1.</p></notes>' +
          '<notes notes-type="COI-statement"><p>None.</p></notes></back></article>',
      ),
    );
    mockParsePmcArticle.mockImplementation(realParsePmcArticle);

    const call = await runToolContract(fetchFulltextTool, {
      pmids: ['42'],
      sections: ['Methods', 'funding', 'ethics'],
    });
    const result = fetchFulltextTool.output.parse(call.structuredContent);
    const article = result.articles[0];
    if (article?.source !== 'pmc') throw new Error('expected a pmc article');

    expect(article.viaSource).toBe('europepmc');
    expect(article.sections).toEqual([
      { title: 'Methods', text: 'Methods body.' },
      { title: 'Notes', text: 'Grant 1.' },
    ]);
    expect(call.structuredContent).toMatchObject({
      notice: expect.stringContaining('matched the requested term (ethics)'),
    });
  });

  it('skips an empty sections element on the Europe PMC stage too (#186)', async () => {
    mockGetEpmcService.mockReturnValue({
      search: mockEpmcSearch,
      fullTextXml: mockEpmcFullTextXml,
      parseFullTextXml: mockEpmcParseFullTextXml,
    });
    mockIdConvert.mockResolvedValue([{ 'requested-id': '42', pmid: '42' }]);
    mockEpmcSearch.mockResolvedValue({
      hits: [{ id: '42', source: 'MED', pmid: '42', pmcid: 'PMC42', doi: '10.1/x', ...OA_PMC42 }],
      hitCount: 1,
      cursorMark: '*',
    });
    mockEpmcFullTextXml.mockResolvedValue({
      kind: 'found',
      xml: '<article/>',
      epmcId: 'PMC42',
      source: 'MED',
    });
    mockEpmcParseFullTextXml.mockReturnValue({ article: [{ body: [] }] });
    mockParsePmcArticle.mockReturnValue({
      pmcId: 'PMC42',
      pmcUrl: 'https://pmc.ncbi.nlm.nih.gov/articles/PMC42/',
      title: 'EPMC article with a figure',
      sections: MARKED_SECTIONS,
      assets: [FIGURE_IN_SECTION, FIGURE_NO_SECTION],
    });

    const empty = await runToolContract(fetchFulltextTool, { pmids: ['42'], sections: [''] });
    expect(readAssets(empty)).toEqual([FIGURE_IN_SECTION, FIGURE_NO_SECTION]);
    expect(readSections(empty)?.map((s) => s.title)).toEqual(['METHODS', 'RESULTS']);

    const withTerm = await runToolContract(fetchFulltextTool, {
      pmids: ['42'],
      sections: ['', 'METHODS'],
    });
    expect(readAssets(withTerm)).toEqual([FIGURE_IN_SECTION]);
    expect(readSections(withTerm)?.map((s) => s.title)).toEqual(['METHODS']);
  });

  it('keeps an asset whose section is folded away by the depth clamp', async () => {
    const deepAsset: ReadAsset = {
      assetType: 'figure',
      label: 'Fig. 4',
      caption: 'Sequence parameters',
      sectionTitle: 'MRI',
      href: 'g004.jpg',
    };
    mockParsePmcArticle.mockReturnValue({
      pmcId: 'PMC9575052',
      pmcUrl: 'https://pmc.ncbi.nlm.nih.gov/articles/PMC9575052/',
      title: 'Deeply Nested Article',
      sections: [
        {
          title: 'RESULTS',
          text: 'Results overview.',
          subsections: [
            {
              title: 'Case reports of surgical patients',
              text: '',
              subsections: [
                {
                  title: 'Imaging',
                  text: 'Imaging narrative.',
                  subsections: [{ title: 'MRI', text: 'MRI narrative.' }],
                },
              ],
            },
          ],
        },
      ],
      assets: [deepAsset],
    });
    mockEFetch.mockResolvedValue([{ 'pmc-articleset': [{ article: [] }] }]);

    const unfiltered = await runToolContract(fetchFulltextTool, { pmcids: ['PMC9575052'] });
    expect(readAssets(unfiltered)).toEqual([deepAsset]);

    // The title set is collected before the clamp, so a filter matching an
    // ancestor still keeps the asset its folded descendant owned.
    const filtered = await runToolContract(fetchFulltextTool, {
      pmcids: ['PMC9575052'],
      sections: ['Case reports'],
    });
    expect(readAssets(filtered)).toEqual([deepAsset]);
  });

  /**
   * The legacy OCR deposits issue #130 names (PMC9663051, PMC9663116,
   * PMC5420876) share one shape: a `<body>` holding a single `<preformat>`.
   * `parsePmcArticle` is mocked at this layer, so this is the parser output the
   * fenced-`<preformat>` walk produces for that shape — the tool-layer contract
   * is exercised; the upstream records themselves are not fetched.
   */
  it('returns an article with the fenced OCR section for PMC9663051, with no no-body reason', async () => {
    const ocr = '```\nTHE JOURNAL OF BIOLOGICAL CHEMISTRY\n   Vol. 247, No. 12\n```';
    mockParsePmcArticle.mockReturnValue({
      pmcId: 'PMC9663051',
      pmcUrl: 'https://pmc.ncbi.nlm.nih.gov/articles/PMC9663051/',
      title: 'Legacy OCR deposit',
      sections: [{ text: ocr }],
    });
    mockEFetch.mockResolvedValue([{ 'pmc-articleset': [{ article: [] }] }]);

    const ctx = createMockContext({ errors: fetchFulltextTool.errors });
    const input = fetchFulltextTool.input.parse({ pmcids: ['PMC9663051'] });
    const result = await fetchFulltextTool.handler(input, ctx);

    // A `<preformat>`-only body is a body: the record is a hit, not a PMC miss
    // routed to the fallback tiers and reported as metadata-only.
    expect(result.totalReturned).toBe(1);
    expect(result.unavailable).toBeUndefined();
    expect(getEnrichment(ctx).notice).toBeUndefined();
    expect(result.articles[0]?.source).toBe('pmc');

    const text = textBlocks(fetchFulltextTool.format!(result))
      .map((b) => b.text ?? '')
      .join('\n');
    expect(text).toContain('THE JOURNAL OF BIOLOGICAL CHEMISTRY');
    expect(text).toContain('```');
    expect(text).not.toContain('front matter and abstract only');
  });

  it('advertises includeAssets as a boolean defaulting to true', () => {
    const parsed = fetchFulltextTool.input.parse({ pmcids: ['PMC11726426'] });
    expect(parsed.includeAssets).toBe(true);
    expect(
      fetchFulltextTool.input.safeParse({ pmcids: ['PMC11726426'], includeAssets: 'no' }).success,
    ).toBe(false);

    const shape = fetchFulltextTool.input as unknown as {
      shape: Record<string, { description?: string }>;
    };
    expect(shape.shape.includeAssets?.description).toMatch(/figures and supplementary material/i);
    // The counted-text contract has to name what it now counts.
    expect(shape.shape.maxCharacters?.description).toMatch(
      /asset label, caption and `href` text, including the alt text and long description/,
    );
    // Long descriptions can add a third to a response, so the switch states the cost. (#372)
    expect(shape.shape.includeAssets?.description).toMatch(/up to about 35,000/);
    expect(shape.shape.maxCharacters?.description).toMatch(/inline blocks/);
  });
});

describe('fetchFulltextTool an asset inside another', () => {
  beforeEach(() => {
    mockEFetch.mockReset();
    mockIdConvert.mockReset();
    mockParsePmcArticle.mockReset();
    mockGetUnpaywallService.mockReset();
    mockGetEpmcService.mockReset();
    mockGetUnpaywallService.mockReturnValue(undefined);
    mockGetEpmcService.mockReturnValue(undefined);
    mockParsePmcArticle.mockImplementation(realParsePmcArticle);
  });

  /**
   * An eLife figure with a supplement that carries source data (PMC9213002),
   * then a second figure. The two sections hold 52 + 14 = 66 characters. An asset
   * costs its label, caption and file: Figure 1 is 8 + 13 + 8 = 29, its supplement
   * 28 + 69 + 10 = 107, the source data 42 + 9 + 8 = 59, and Figure 2 8 + 8 = 16.
   */
  const ARTICLE = pmcArticleNode(
    '<article><front><article-meta><article-id pub-id-type="pmcid">PMC9213002</article-id></article-meta></front><body>' +
      '<sec><title>Results</title><p>Spikes rose.</p>' +
      '<fig id="fig1"><label>Figure 1.</label><caption><title>Odor spikes.*</title></caption><graphic xlink:href="fig1.jpg"/>' +
      '<p content-type="supplemental-figure"><fig id="fig1s1"><label>Figure 1—figure supplement 1.</label><caption><title>Protocol.</title><p><supplementary-material id="fig1s1sdata1"><label>Figure 1—figure supplement 1—source data 1.</label><caption><title>Bean data</title></caption><media xlink:href="data.zip"/></supplementary-material></p></caption><graphic xlink:href="fig1s1.jpg"/></fig></p></fig>' +
      '<fig id="fig2"><label>Figure 2.</label><graphic xlink:href="fig2.jpg"/></fig></sec>' +
      '<sec><title>Discussion</title><p>Spikes matter.</p></sec></body></article>',
  );

  async function fetchArticle(input: Record<string, unknown> = {}) {
    mockEFetch.mockResolvedValue([{ 'pmc-articleset': [ARTICLE] }]);
    const call = await runToolContract(fetchFulltextTool, { pmcids: ['PMC9213002'], ...input });
    const structured = call.structuredContent as {
      articles: {
        assets?: { id?: string; label?: string; sectionTitle?: string }[];
        sections: { text: string; title?: string }[];
      }[];
      notice?: string;
      truncation?: {
        originalCharacters: number;
        returnedCharacters: number;
        omittedAssets?: number;
        articles: { omittedAssetNames?: string[] }[];
      };
    };
    const text = (call.content as { text?: string }[]).map((b) => b.text ?? '').join('\n');
    return { article: structured.articles[0], structured, text };
  }

  it('returns every one on both surfaces, each after the item that holds it', async () => {
    const { article, text } = await fetchArticle();

    expect(article?.assets).toEqual([
      {
        assetType: 'figure',
        id: 'fig1',
        label: 'Figure 1',
        caption: 'Odor spikes.*',
        sectionTitle: 'Results',
        href: 'fig1.jpg',
      },
      {
        assetType: 'figure',
        id: 'fig1s1',
        label: 'Figure 1—figure supplement 1',
        caption: 'Protocol. [Supplementary: Figure 1—figure supplement 1—source data 1]',
        sectionTitle: 'Results',
        href: 'fig1s1.jpg',
      },
      {
        assetType: 'supplementary-material',
        id: 'fig1s1sdata1',
        label: 'Figure 1—figure supplement 1—source data 1',
        caption: 'Bean data',
        sectionTitle: 'Results',
        href: 'data.zip',
      },
      {
        assetType: 'figure',
        id: 'fig2',
        label: 'Figure 2',
        sectionTitle: 'Results',
        href: 'fig2.jpg',
      },
    ]);
    expect(text).toContain('#### Assets (4)');
    expect(text).toContain('##### Figure 1—figure supplement 1—source data 1 — Bean data');
    expect(text).toContain(
      '*supplementary-material · Section: Results · id: fig1s1sdata1 · file: data.zip*',
    );
    // The section text names the outer figures alone, as it did before.
    expect(article?.sections[0]?.text).toBe(
      'Spikes rose.\n\n[Figure: Figure 1]\n\n[Figure: Figure 2]',
    );
  });

  it('narrows with sections, and leaves no marker under includeAssets: false', async () => {
    const results = await fetchArticle({ sections: ['Results'] });
    expect(results.article?.assets).toHaveLength(4);
    const discussion = await fetchArticle({ sections: ['Discussion'] });
    expect(discussion.article?.assets).toBeUndefined();

    const off = await fetchArticle({ includeAssets: false });
    expect(off.article?.assets).toBeUndefined();
    expect(off.article?.sections[0]?.text).toBe('Spikes rose.');
    expect(off.text).not.toContain('figure supplement');
  });

  it.each(['truncate', 'outline'] as const)(
    'names the supplements and the later figures a small maxCharacters drops, in %s mode',
    async (overflowMode) => {
      // The sections and Figure 1 leave 25: Figure 2 would fit, but the supplement
      // ahead of it does not, and admission stops there.
      const { article, structured, text } = await fetchArticle({
        maxCharacters: 120,
        overflowMode,
      });

      expect(article?.assets?.map((a) => a.id)).toEqual(['fig1']);
      expect(structured.truncation).toMatchObject({
        originalCharacters: 277,
        returnedCharacters: 95,
        omittedAssets: 3,
      });
      expect(structured.truncation?.articles[0]?.omittedAssetNames).toEqual([
        'Figure 1—figure supplement 1',
        'Figure 1—figure supplement 1—source data 1',
        'Figure 2',
      ]);
      expect(structured.notice).toContain(
        '3 figure/supplementary item(s) were dropped whole rather than returned with a shortened caption or description: Figure 1—figure supplement 1, Figure 1—figure supplement 1—source data 1, Figure 2.',
      );
      expect(text).toContain('Figure 1—figure supplement 1—source data 1, Figure 2');
    },
  );
});

describe('fetchFulltextTool word-boundary cuts and subsection budgets (issue #143)', () => {
  beforeEach(() => {
    mockEFetch.mockReset();
    mockIdConvert.mockReset();
    mockParsePmcArticle.mockReset();
    mockUnpaywallResolve.mockReset();
    mockUnpaywallFetchContent.mockReset();
    mockGetUnpaywallService.mockReset();
    mockGetEpmcService.mockReset();
    mockHtmlExtract.mockReset();
    mockGetUnpaywallService.mockReturnValue(undefined);
    mockGetEpmcService.mockReturnValue(undefined);
  });

  const INTRO = 'Obesity is a major global health issue and a driver of cardiovascular risk.';
  /** 138 characters; a 70-character cut lands inside "comparisons". */
  const STUDY_DESIGN =
    'The transitivity assumption (a prerequisite for valid indirect comparisons) was assessed by comparing effect modifiers across comparisons.';
  /** What a 70-character allowance keeps of {@link STUDY_DESIGN}: its last whole word inside it. */
  const STUDY_DESIGN_70 = 'The transitivity assumption (a prerequisite for valid indirect';
  const SEARCH =
    'We searched PubMed, Embase, and the Cochrane Library from inception to June 2025.';
  const ELIGIBILITY =
    'Randomized trials comparing bariatric surgery with GLP-1 receptor agonists were eligible.';
  const SELECTION =
    'Two reviewers screened records independently and extracted outcome data in duplicate.';
  const STATISTICS =
    'A frequentist network meta-analysis estimated hazard ratios with random effects.';
  const RESULTS = 'Twelve trials enrolling 4,512 participants met the inclusion criteria.';
  const CHARACTERISTICS = 'Median follow-up was 3.1 years across the included trials.';

  /** PMC13546078's shape: a Methods section carried entirely by five labelled subsections. */
  const METHODS = {
    label: '2',
    title: 'Methods',
    text: '',
    subsections: [
      { label: '2.1', title: 'Study Design', text: STUDY_DESIGN },
      { label: '2.2', title: 'Search Strategy', text: SEARCH },
      { label: '2.3', title: 'Eligibility Criteria', text: ELIGIBILITY },
      { label: '2.4', title: 'Study Selection', text: SELECTION },
      { label: '2.5', title: 'Statistical Analysis', text: STATISTICS },
    ],
  };
  const METHODS_CHARACTERS =
    STUDY_DESIGN.length + SEARCH.length + ELIGIBILITY.length + SELECTION.length + STATISTICS.length;

  const LABELLED_ARTICLE_SECTIONS = [
    { label: '1', title: 'Introduction', text: INTRO },
    METHODS,
    {
      label: '3',
      title: 'Results',
      text: RESULTS,
      subsections: [{ label: '3.1', title: 'Study Characteristics', text: CHARACTERISTICS }],
    },
  ];

  function stageSections(sections: unknown[], pmcId = 'PMC13546078') {
    mockParsePmcArticle.mockReturnValue({
      pmcId,
      pmcUrl: `https://pmc.ncbi.nlm.nih.gov/articles/${pmcId}/`,
      title: 'Bariatric surgery versus GLP-1 receptor agonists',
      abstract: 'Background: Obesity, a major global health issue.',
      sections,
    });
    mockEFetch.mockResolvedValue([{ 'pmc-articleset': [{ article: [] }] }]);
  }

  async function run(input: Record<string, unknown>) {
    const ctx = createMockContext({ errors: fetchFulltextTool.errors });
    const result = await fetchFulltextTool.handler(fetchFulltextTool.input.parse(input), ctx);
    const text = textBlocks(fetchFulltextTool.format!(result))[0]?.text ?? '';
    return { result, ctx, text };
  }

  function sectionsOf(result: Awaited<ReturnType<typeof fetchFulltextTool.handler>>) {
    const article = result.articles[0];
    if (article?.source !== 'pmc') throw new Error('expected a pmc article');
    return article.sections as DeepSection[];
  }

  const MARKER = (original: number) =>
    `> Text omitted to fit the requested character budget — 0 of ${original} characters returned.`;

  it('returns an under-budget article byte-identical to the unbudgeted response', async () => {
    // Characterization: a budget that removes nothing is invisible on both surfaces.
    const sections = [
      { text: 'Opening paragraph before any section.' },
      ...LABELLED_ARTICLE_SECTIONS,
      { label: 'S1', text: 'Label-only narrative.' },
    ];
    stageSections(sections);
    const plain = await run({ pmcids: ['PMC13546078'] });
    stageSections(sections);
    const roomy = await run({
      pmcids: ['PMC13546078'],
      maxCharacters: 100_000,
      maxCharactersPerSection: 100_000,
      overflowMode: 'outline',
    });

    expect(roomy.result.truncation).toBeUndefined();
    expect(JSON.stringify(roomy.result)).toBe(JSON.stringify(plain.result));
    expect(roomy.text).toBe(plain.text);
  });

  it('returns a section with room to spare whole and unmarked', async () => {
    // Characterization: the section before the cut, its ledger entry, and its
    // rendering are exactly what they were before word-boundary cuts existed.
    stageSections([
      { title: 'Introduction', text: INTRO },
      { title: 'Methods', text: 'A'.repeat(300) },
    ]);
    const { result, text } = await run({
      pmcids: ['PMC13546078'],
      maxCharacters: INTRO.length + 20,
    });

    expect(sectionsOf(result)[0]).toEqual({ title: 'Introduction', text: INTRO });
    expect(result.truncation?.articles[0]?.sections?.[0]).toEqual({
      title: 'Introduction',
      originalCharacters: INTRO.length,
      returnedCharacters: INTRO.length,
      truncated: false,
    });
    expect(text).toContain(`#### Introduction\n${INTRO}\n\n#### Methods\n`);
  });

  it('ends a cut section at the last word boundary inside the allowance', async () => {
    stageSections([
      { title: 'Introduction', text: INTRO },
      { title: 'Study Design', text: STUDY_DESIGN },
    ]);
    const { result, text } = await run({
      pmcids: ['PMC13546078'],
      maxCharacters: INTRO.length + 70,
    });

    const cut = sectionsOf(result)[1]?.text ?? '';
    expect(cut).toBe(STUDY_DESIGN_70);
    // The allowance stays a ceiling and the counts measure what came back.
    expect(result.truncation?.returnedCharacters).toBe(INTRO.length + STUDY_DESIGN_70.length);
    expect(result.truncation?.articles[0]?.sections?.[1]).toEqual({
      title: 'Study Design',
      originalCharacters: STUDY_DESIGN.length,
      returnedCharacters: STUDY_DESIGN_70.length,
      truncated: true,
    });
    expect(text.endsWith(`#### Study Design\n${STUDY_DESIGN_70}`)).toBe(true);
    expect(text).not.toContain('indirect compa');
  });

  it('drops the subsections a truncate-mode cut leaves empty and counts each one it drops', async () => {
    stageSections(LABELLED_ARTICLE_SECTIONS);
    const { result, ctx, text } = await run({
      pmcids: ['PMC13546078'],
      maxCharacters: INTRO.length + 70,
    });

    // No heading-only stubs past the cut, at either level.
    expect(sectionsOf(result)).toEqual([
      { label: '1', title: 'Introduction', text: INTRO },
      {
        label: '2',
        title: 'Methods',
        text: '',
        subsections: [{ label: '2.1', title: 'Study Design', text: STUDY_DESIGN_70 }],
      },
    ]);
    // Four Methods subsections, plus Results, which goes whole with its own
    // subsection rather than being counted twice.
    expect(result.truncation?.omittedSections).toBe(5);
    expect(result.truncation?.returnedCharacters).toBe(INTRO.length + STUDY_DESIGN_70.length);
    expect(result.truncation?.articles[0]?.sections).toEqual([
      {
        label: '1',
        title: 'Introduction',
        originalCharacters: INTRO.length,
        returnedCharacters: INTRO.length,
        truncated: false,
      },
      {
        label: '2',
        title: 'Methods',
        originalCharacters: METHODS_CHARACTERS,
        returnedCharacters: STUDY_DESIGN_70.length,
        truncated: true,
        subsections: [
          {
            label: '2.1',
            title: 'Study Design',
            originalCharacters: STUDY_DESIGN.length,
            returnedCharacters: STUDY_DESIGN_70.length,
            truncated: true,
          },
          {
            label: '2.2',
            title: 'Search Strategy',
            originalCharacters: SEARCH.length,
            returnedCharacters: 0,
            truncated: true,
          },
          {
            label: '2.3',
            title: 'Eligibility Criteria',
            originalCharacters: ELIGIBILITY.length,
            returnedCharacters: 0,
            truncated: true,
          },
          {
            label: '2.4',
            title: 'Study Selection',
            originalCharacters: SELECTION.length,
            returnedCharacters: 0,
            truncated: true,
          },
          {
            label: '2.5',
            title: 'Statistical Analysis',
            originalCharacters: STATISTICS.length,
            returnedCharacters: 0,
            truncated: true,
          },
        ],
      },
      {
        label: '3',
        title: 'Results',
        originalCharacters: RESULTS.length + CHARACTERISTICS.length,
        returnedCharacters: 0,
        truncated: true,
        subsections: [
          {
            label: '3.1',
            title: 'Study Characteristics',
            originalCharacters: CHARACTERISTICS.length,
            returnedCharacters: 0,
            truncated: true,
          },
        ],
      },
    ]);
    expect(getEnrichment(ctx).notice).toContain('5 section(s) were dropped');

    // content[]: the body carries no stub headings, and the ledger names every
    // subsection with the same label the body heading would use.
    expect(text).toContain(`##### 2.1 Study Design\n${STUDY_DESIGN_70}`);
    expect(text).not.toContain('##### 2.2 Search Strategy');
    expect(text).not.toContain('#### 3 Results');
    expect(text).toContain(
      `  - 2 Methods — ${STUDY_DESIGN_70.length} of ${METHODS_CHARACTERS} characters (truncated: true)`,
    );
    expect(text).toContain(
      `    - 2.1 Study Design — ${STUDY_DESIGN_70.length} of ${STUDY_DESIGN.length} characters (truncated: true)`,
    );
    expect(text).toContain(
      `    - 2.2 Search Strategy — 0 of ${SEARCH.length} characters (truncated: true) — dropped`,
    );
    expect(text).toContain(
      `  - 3 Results — 0 of ${RESULTS.length + CHARACTERISTICS.length} characters (truncated: true) — dropped`,
    );
    expect(text).toContain(
      `    - 3.1 Study Characteristics — 0 of ${CHARACTERISTICS.length} characters (truncated: true) — dropped`,
    );
  });

  it('keeps a zero-character subsection in outline mode and marks it in content[]', async () => {
    const methodsOwn = 'We followed the PRISMA extension for network meta-analyses throughout.';
    stageSections([
      { label: '1', title: 'Introduction', text: INTRO },
      {
        label: '2',
        title: 'Methods',
        text: methodsOwn,
        subsections: [
          { label: '2.1', title: 'Study Design', text: STUDY_DESIGN },
          { label: '2.2', title: 'Search Strategy', text: SEARCH },
          // Heading-only by nature — its table was lifted — so nothing was cut.
          { label: '2.3', title: 'Data Availability', text: '' },
        ],
      },
      { label: '3', title: 'Results', text: RESULTS },
    ]);
    // Introduction (75) and Results (70) fit their shares whole, leaving Methods
    // 149. Inside Methods its own text and the two subsections share that, each
    // below the 100-character floor, so the subsections are emptied last-first
    // and the own text keeps all 70 characters. (#252)
    const { result, text } = await run({
      pmcids: ['PMC13546078'],
      maxCharacters: 295,
      overflowMode: 'outline',
    });

    const methods = sectionsOf(result)[1];
    expect(methods?.text).toBe(methodsOwn);
    expect(methods?.subsections).toEqual([
      { label: '2.1', title: 'Study Design', text: '' },
      { label: '2.2', title: 'Search Strategy', text: '' },
      { label: '2.3', title: 'Data Availability', text: '' },
    ]);
    expect(result.truncation?.omittedSections).toBe(0);
    expect(result.truncation?.articles[0]?.sections?.[1]?.subsections).toEqual([
      {
        label: '2.1',
        title: 'Study Design',
        originalCharacters: STUDY_DESIGN.length,
        returnedCharacters: 0,
        truncated: true,
      },
      {
        label: '2.2',
        title: 'Search Strategy',
        originalCharacters: SEARCH.length,
        returnedCharacters: 0,
        truncated: true,
      },
      {
        label: '2.3',
        title: 'Data Availability',
        originalCharacters: 0,
        returnedCharacters: 0,
        truncated: false,
      },
    ]);

    // A budget-emptied heading carries a visible marker; a heading that never
    // had text does not.
    expect(text).toContain(`##### 2.1 Study Design\n${MARKER(STUDY_DESIGN.length)}\n`);
    expect(text).toContain(`##### 2.2 Search Strategy\n${MARKER(SEARCH.length)}\n`);
    expect(text).toContain('##### 2.3 Data Availability\n\n#### 3 Results');
    expect(text).toContain(
      `    - 2.1 Study Design — 0 of ${STUDY_DESIGN.length} characters (truncated: true) — heading only`,
    );
    expect(text).toContain('    - 2.3 Data Availability — 0 of 0 characters (truncated: false)\n');
  });

  it('marks a top-level section the outline budget left empty, and returns heading-only rather than a first-word fragment', async () => {
    stageSections([
      { title: 'Introduction', text: 'Obesity is common.' },
      { title: 'Methods', text: 'We searched three databases.' },
    ]);
    const { result, text } = await run({
      pmcids: ['PMC13546078'],
      maxCharacters: 1,
      overflowMode: 'outline',
    });

    // One character is below the 100-character floor and below either
    // section's length, so both come back heading-only instead of 'O'. (#252)
    expect(sectionsOf(result).map((s) => s.text)).toEqual(['', '']);
    expect(result.truncation?.returnedCharacters).toBe(0);
    expect(result.truncation?.omittedSections).toBe(0);
    expect(text).toContain(`#### Introduction\n${MARKER('Obesity is common.'.length)}`);
    expect(text).toContain(`#### Methods\n${MARKER('We searched three databases.'.length)}`);
    expect(text).toContain(
      `  - Introduction — 0 of ${'Obesity is common.'.length} characters (truncated: true) — heading only`,
    );
    expect(text).toContain(
      `  - Methods — 0 of ${'We searched three databases.'.length} characters (truncated: true) — heading only`,
    );
  });

  it('takes a deferred article dropped subsections back out of omittedSections', async () => {
    const staged = [
      {
        pmcId: 'PMC1',
        sections: [
          {
            title: 'Methods',
            text: '',
            subsections: [
              { title: 'Design', text: STUDY_DESIGN },
              { title: 'Search', text: SEARCH },
            ],
          },
        ],
      },
      {
        pmcId: 'PMC2',
        sections: [
          {
            title: 'Methods',
            text: '',
            subsections: [
              { title: 'Design', text: STUDY_DESIGN },
              { title: 'Search', text: SEARCH },
              { title: 'Eligibility', text: ELIGIBILITY },
            ],
          },
        ],
      },
    ];
    const stage = () => {
      mockEFetch.mockResolvedValue([{ 'pmc-articleset': [{ article: [] }, { article: [] }] }]);
      for (const a of staged) {
        mockParsePmcArticle.mockReturnValueOnce({
          pmcId: a.pmcId,
          pmcUrl: `https://pmc.ncbi.nlm.nih.gov/articles/${a.pmcId}/`,
          title: `Article ${a.pmcId}`,
          sections: a.sections,
        });
      }
    };

    stage();
    const both = await run({ pmcids: ['PMC1', 'PMC2'], maxCharacters: 70 });
    expect(both.result.truncation?.omittedSections).toBe(3);
    const firstSize = JSON.stringify(both.result.articles[0]).length;

    stage();
    const { result } = await run({
      pmcids: ['PMC1', 'PMC2'],
      maxCharacters: 70,
      maxResponseCharacters: firstSize,
    });
    expect(result.deferred?.ids).toEqual(['PMC2']);
    expect(result.truncation?.articles.map((a) => a.id)).toEqual(['PMC1']);
    expect(result.truncation?.omittedSections).toBe(1);
  });

  it('ends an Unpaywall body cut at a word boundary too', async () => {
    mockIdConvert.mockResolvedValue([{ 'requested-id': '42', pmid: '42' }]);
    mockEFetchBy({ pubmedDois: { '42': '10.1000/example' } });
    mockGetUnpaywallService.mockReturnValue({
      resolve: mockUnpaywallResolve,
      fetchContent: mockUnpaywallFetchContent,
    });
    mockUnpaywallResolve.mockResolvedValue({
      kind: 'found',
      location: { url: 'https://repo.example.org/paper' },
    });
    mockUnpaywallFetchContent.mockResolvedValue({
      kind: 'html',
      fetchedUrl: 'https://repo.example.org/paper',
      body: '<html><body>Long</body></html>',
    });
    const sentence = 'Obesity is a major global health issue. ';
    mockHtmlExtract.mockResolvedValue({ title: 'A Paper', content: sentence.repeat(20).trim() });

    // 255 = six sentences plus "Obesity is a ma".
    const { result } = await run({ pmids: ['42'], maxCharacters: 255 });

    const expected = `${sentence.repeat(6)}Obesity is a`;
    const article = result.articles[0];
    expect(article?.source).toBe('unpaywall');
    if (article?.source === 'unpaywall') expect(article.content).toBe(expected);
    expect(result.truncation?.articles).toEqual([
      {
        id: '42',
        source: 'unpaywall',
        originalCharacters: sentence.repeat(20).trim().length,
        returnedCharacters: expected.length,
      },
    ]);
  });

  describe('an allowance too small for the first word (issue #271)', () => {
    /** Stage one article with body sections and, optionally, back matter. */
    function stageWithBack(sections: unknown[], backSections?: unknown[]) {
      mockParsePmcArticle.mockReturnValue({
        pmcId: 'PMC13546078',
        pmcUrl: 'https://pmc.ncbi.nlm.nih.gov/articles/PMC13546078/',
        title: 'Bariatric surgery versus GLP-1 receptor agonists',
        sections,
        ...(backSections && { backSections }),
      });
      mockEFetch.mockResolvedValue([{ 'pmc-articleset': [{ article: [] }] }]);
    }

    it('drops a back-matter section the body cut left a few characters for, rather than returning a letter of it', async () => {
      mockParsePmcArticle.mockImplementation(realParsePmcArticle);
      mockEFetch.mockResolvedValue([{ 'pmc-articleset': [PMC10455816_NODE] }]);
      const whole = await run({ pmcids: ['PMC10455816'] });
      const intro = sectionsOf(whole.result)[0]?.text ?? '';

      const { result, text } = await run({
        pmcids: ['PMC10455816'],
        maxCharacters: 3263,
        includeTables: false,
        includeAssets: false,
      });

      const returned = sectionsOf(result);
      expect(returned.map((s) => s.title)).toEqual(['1. Introduction']);
      const cut = returned[0]?.text ?? '';
      // The intro cut ends on a whole word, a few characters under the allowance.
      expect(cut.length).toBeLessThan(3263);
      expect(intro.startsWith(cut)).toBe(true);
      expect(intro.charAt(cut.length)).toMatch(/\s/);
      const ledger = result.truncation?.articles[0]?.sections ?? [];
      expect(ledger.find((s) => s.title === 'Acknowledgments')).toEqual({
        title: 'Acknowledgments',
        originalCharacters: 211,
        returnedCharacters: 0,
        truncated: true,
      });
      expect(ledger).toHaveLength(15);
      expect(ledger.slice(1).filter((s) => s.returnedCharacters !== 0)).toEqual([]);
      expect(result.truncation?.omittedSections).toBe(14);
      expect(result.truncation?.returnedCharacters).toBe(cut.length);
      expect(text).not.toContain('#### Acknowledgments');
      expect(text).toContain(
        '  - Acknowledgments — 0 of 211 characters (truncated: true) — dropped\n',
      );
    });

    it('drops leftover-fed back matter, a later body section, and a subsection whose allowance cannot hold their first word', async () => {
      stageWithBack(
        [{ title: 'Introduction', text: 'alpha beta gamma' }],
        [{ title: 'Acknowledgments', text: 'Thanks to all.' }],
      );
      const back = await run({ pmcids: ['PMC13546078'], maxCharacters: 14 });
      // The body cut keeps "alpha beta" and leaves 4 characters for the back matter.
      expect(sectionsOf(back.result)).toEqual([{ title: 'Introduction', text: 'alpha beta' }]);
      expect(back.result.truncation?.articles[0]?.sections?.[1]).toEqual({
        title: 'Acknowledgments',
        originalCharacters: 14,
        returnedCharacters: 0,
        truncated: true,
      });
      expect(back.result.truncation?.omittedSections).toBe(1);

      stageWithBack([
        { title: 'Introduction', text: 'Obesity' },
        { title: 'Methods', text: 'We searched three databases.' },
      ]);
      const body = await run({ pmcids: ['PMC13546078'], maxCharacters: 8 });
      expect(sectionsOf(body.result)).toEqual([{ title: 'Introduction', text: 'Obesity' }]);
      expect(body.result.truncation?.omittedSections).toBe(1);

      stageWithBack([
        {
          title: 'Methods',
          text: 'alpha beta',
          subsections: [{ title: 'Design', text: 'Randomized trial.' }],
        },
      ]);
      const nested = await run({ pmcids: ['PMC13546078'], maxCharacters: 12 });
      expect(sectionsOf(nested.result)).toEqual([{ title: 'Methods', text: 'alpha beta' }]);
      expect(nested.result.truncation?.articles[0]?.sections?.[0]?.subsections).toEqual([
        { title: 'Design', originalCharacters: 17, returnedCharacters: 0, truncated: true },
      ]);
      expect(nested.result.truncation?.omittedSections).toBe(1);
    });

    it('returns an outline excerpt heading-only rather than cut inside its first word', async () => {
      stageWithBack([
        { title: 'Introduction', text: 'Obesity is common.' },
        { title: 'Methods', text: 'We searched three databases.' },
      ]);
      const { result } = await run({
        pmcids: ['PMC13546078'],
        maxCharacters: 100,
        maxCharactersPerSection: 5,
        overflowMode: 'outline',
      });
      // Five characters hold "We" but not "Obesity".
      expect(sectionsOf(result).map((s) => s.text)).toEqual(['', 'We']);
      expect(result.truncation?.articles[0]?.sections?.[0]).toEqual({
        title: 'Introduction',
        originalCharacters: 18,
        returnedCharacters: 0,
        truncated: true,
      });
    });

    it('still hard-cuts a section that is one token longer than its allowance', async () => {
      // Characterization: a sequence or URL has no boundary to back off to.
      stageWithBack(
        [{ title: 'Introduction', text: 'alpha beta gamma' }],
        [{ title: 'Sequence', text: 'ACGT'.repeat(10) }],
      );
      const { result } = await run({ pmcids: ['PMC13546078'], maxCharacters: 14 });
      expect(sectionsOf(result)).toEqual([
        { title: 'Introduction', text: 'alpha beta' },
        { title: 'Sequence', text: 'ACGT' },
      ]);
    });

    /**
     * Each shape opens with two non-whitespace characters, so a one-character
     * allowance hard-cuts it, and none holds a later word, so the cut scans the
     * whole rest of the field and keeps the hard-cut prefix `kept` at every size.
     * A backtracking later-word pattern is quadratic on these: `.*\s\S` on the
     * first three, `\s+\S` on the two whitespace runs.
     */
    it.each<[string, (n: number) => string, string]>([
      ['one unbroken token', (n) => 'A'.repeat(n), 'A'],
      ['a whitespace run after the first word', (n) => `aa${' '.repeat(n - 2)}`, 'a'],
      ['one long line ending in a break', (n) => `${'A'.repeat(n - 1)}\n`, 'A'],
      ['line breaks throughout', (n) => `aa${'\r\n'.repeat((n - 2) / 2)}`, 'a'],
    ])(
      'decides a first-word cut in linear time from 5k to 320k characters of %s',
      async (_label, build, kept) => {
        /** CPU time of one handler call, in ms — this thread's user + system time, not wall clock. */
        const cpuMs = async (input: ReturnType<typeof fetchFulltextTool.input.parse>) => {
          const start = process.threadCpuUsage();
          await fetchFulltextTool.handler(
            input,
            createMockContext({ errors: fetchFulltextTool.errors }),
          );
          const { user, system } = process.threadCpuUsage(start);
          return (user + system) / 1000;
        };
        const input = fetchFulltextTool.input.parse({ pmcids: ['PMC13546078'], maxCharacters: 1 });
        // Doubling from 5k, each size checked against the absolute bound before the next runs.
        const times: number[] = [];
        for (let n = 5_000; n <= 320_000; n *= 2) {
          const text = build(n);
          expect(text).toHaveLength(n);
          stageWithBack([{ title: 'Introduction', text }]);
          // The outcome at this size; the call also warms the handler up for the timed runs.
          const { result } = await run({ pmcids: ['PMC13546078'], maxCharacters: 1 });
          expect(sectionsOf(result)).toEqual([{ title: 'Introduction', text: kept }]);
          expect(result.truncation?.returnedCharacters).toBe(kept.length);
          const runs = [await cpuMs(input), await cpuMs(input), await cpuMs(input)];
          const ms = Math.min(...runs);
          expect(ms).toBeLessThan(400);
          times.push(ms);
        }
        // Linear work grows 64× across the span; quadratic grows 4096×.
        expect((times.at(-1) ?? 0) / Math.max(times[0] ?? 0, 0.05)).toBeLessThan(256);
      },
    );

    it('returns a budget that lands on a word boundary exactly as before', async () => {
      // Characterization: no allowance is left over, so nothing reaches the back matter.
      stageWithBack(
        [{ title: 'Introduction', text: 'alpha beta gamma' }],
        [{ title: 'Acknowledgments', text: 'Thanks to all.' }],
      );
      const { result } = await run({ pmcids: ['PMC13546078'], maxCharacters: 10 });
      expect(sectionsOf(result)).toEqual([{ title: 'Introduction', text: 'alpha beta' }]);
      expect(result.truncation).toEqual({
        mode: 'truncate',
        maxCharacters: 10,
        originalCharacters: 30,
        returnedCharacters: 10,
        omittedSections: 1,
        articles: [
          {
            id: 'PMC13546078',
            source: 'pmc',
            originalCharacters: 30,
            returnedCharacters: 10,
            sections: [
              {
                title: 'Introduction',
                originalCharacters: 16,
                returnedCharacters: 10,
                truncated: true,
              },
              {
                title: 'Acknowledgments',
                originalCharacters: 14,
                returnedCharacters: 0,
                truncated: true,
              },
            ],
          },
        ],
      });
    });
  });

  it('rejects a zero, negative, or fractional character budget', () => {
    // Characterization: the invalid-input boundary of both body budgets.
    for (const v of [0, -1, 1.5]) {
      expect(
        fetchFulltextTool.input.safeParse({ pmcids: ['PMC1'], maxCharacters: v }).success,
      ).toBe(false);
      expect(
        fetchFulltextTool.input.safeParse({ pmcids: ['PMC1'], maxCharactersPerSection: v }).success,
      ).toBe(false);
    }
  });

  it('advertises per-subsection accounting as an optional ledger field', () => {
    const output = fetchFulltextTool.output as unknown as {
      shape: { truncation: z.ZodType };
    };
    const truncationSchema = z.toJSONSchema(output.shape.truncation) as unknown as {
      properties: {
        articles: {
          items: {
            properties: {
              sections: {
                items: {
                  properties: Record<string, unknown>;
                  required?: string[];
                };
              };
            };
          };
        };
      };
    };
    const entry = truncationSchema.properties.articles.items.properties.sections.items;
    expect(Object.keys(entry.properties)).toEqual(
      expect.arrayContaining(['label', 'title', 'subsections']),
    );
    expect(entry.required).not.toContain('subsections');
    expect(entry.required).not.toContain('label');
  });
});

describe('fetchFulltextTool outline allotment at every level (issue #252)', () => {
  beforeEach(() => {
    mockEFetch.mockReset();
    mockIdConvert.mockReset();
    mockParsePmcArticle.mockReset();
    mockGetUnpaywallService.mockReset();
    mockGetEpmcService.mockReset();
    mockGetUnpaywallService.mockReturnValue(undefined);
    mockGetEpmcService.mockReturnValue(undefined);
  });

  /** Letter runs carry no word boundary, so a cut returns exactly its allowance. */
  const FIVE = ['One', 'Two', 'Three', 'Four', 'Five'].map((title, i) => ({
    title,
    text: 'ABCDE'.charAt(i).repeat(1000),
  }));
  const FUNDING = 'This study received no funding.';
  const DATA_AVAILABILITY = 'Data available on request from the authors.';

  function stage(sections: unknown[], backSections?: unknown[]) {
    mockParsePmcArticle.mockReturnValue({
      pmcId: 'PMC9293434',
      pmcUrl: 'https://pmc.ncbi.nlm.nih.gov/articles/PMC9293434/',
      title: 'Pregabalin poisoning',
      sections,
      ...(backSections && { backSections }),
    });
    mockEFetch.mockResolvedValue([{ 'pmc-articleset': [{ article: [] }] }]);
  }

  async function run(input: Record<string, unknown>) {
    const ctx = createMockContext({ errors: fetchFulltextTool.errors });
    const result = await fetchFulltextTool.handler(
      fetchFulltextTool.input.parse({ pmcids: ['PMC9293434'], ...input }),
      ctx,
    );
    const text = textBlocks(fetchFulltextTool.format!(result))[0]?.text ?? '';
    return { result, text };
  }

  function sectionsOf(result: Awaited<ReturnType<typeof fetchFulltextTool.handler>>) {
    const article = result.articles[0];
    if (article?.source !== 'pmc') throw new Error('expected a pmc article');
    return article.sections as DeepSection[];
  }

  /** Top-level sections, or the subsections of one own-text-less section. */
  const LEVELS = [
    ['top-level sections', (parts: unknown[]) => parts, (s: DeepSection[]) => s],
    [
      'subsections of a section with no own text',
      (parts: unknown[]) => [{ title: 'Results', text: '', subsections: parts }],
      (s: DeepSection[]) => s[0]?.subsections ?? [],
    ],
  ] as const;

  const MARKER = (original: number) =>
    `> Text omitted to fit the requested character budget — 0 of ${original} characters returned.`;

  it('splits a section evenly across its own text and each subsection, a folded deeper level and an empty subsection included', async () => {
    stage([
      {
        label: '2',
        title: 'Methods',
        text: 'M'.repeat(600),
        subsections: [
          {
            label: '2.1',
            title: 'Design',
            // Two words, so the fold below makes this prose whose 167-character
            // share ends on a word boundary. (#271)
            text: `${'A'.repeat(167)} ${'A'.repeat(132)}`,
            // Past the schema's depth, so it folds into Design's text before the
            // budget sees it — one part of Methods, cut like any other.
            subsections: [{ label: '2.1.1', title: 'Sampling', text: 'B'.repeat(300) }],
          },
          { label: '2.2', title: 'Search', text: 'C'.repeat(600) },
          { label: '2.3', title: 'Data Availability', text: '' },
        ],
      },
      {
        label: '4',
        title: 'Discussion',
        text: 'D'.repeat(600),
        subsections: [{ label: '4.1', title: 'Limitations', text: 'L'.repeat(600) }],
      },
    ]);
    const { result, text } = await run({ maxCharacters: 1000, overflowMode: 'outline' });

    // 500 per top-level section. Methods' own text, Design and Search share its
    // 500 (167 / 167 / 166); the empty subsection takes no share. Discussion's
    // own text and Limitations share its 500 equally.
    const [methods, discussion] = sectionsOf(result);
    expect(methods?.text).toBe('M'.repeat(167));
    expect(methods?.subsections?.map((s) => s.text)).toEqual([
      'A'.repeat(167),
      'C'.repeat(166),
      '',
    ]);
    expect(discussion?.text).toBe('D'.repeat(250));
    expect(discussion?.subsections?.map((s) => s.text)).toEqual(['L'.repeat(250)]);
    expect(result.truncation?.returnedCharacters).toBe(1000);
    expect(result.truncation?.omittedSections).toBe(0);

    const ledger = result.truncation?.articles[0]?.sections ?? [];
    expect(ledger.map((e) => e.returnedCharacters)).toEqual([500, 500]);
    expect(
      ledger[0]?.subsections?.map((e) => [e.returnedCharacters, e.originalCharacters]),
    ).toEqual([
      [167, 300 + '\n\n2.1.1 Sampling\n'.length + 300],
      [166, 600],
      [0, 0],
    ]);
    expect(ledger[0]?.subsections?.[2]?.truncated).toBe(false);
    expect(ledger[1]?.subsections).toEqual([
      {
        label: '4.1',
        title: 'Limitations',
        originalCharacters: 600,
        returnedCharacters: 250,
        truncated: true,
      },
    ]);

    expect(text).toContain(`##### 2.2 Search\n${'C'.repeat(166)}\n`);
    expect(text).toContain(`##### 4.1 Limitations\n${'L'.repeat(250)}`);
    expect(text).toContain('    - 2.2 Search — 166 of 600 characters (truncated: true)\n');
    expect(text).toContain('    - 4.1 Limitations — 250 of 600 characters (truncated: true)');
  });

  it.each(LEVELS)(
    'gives five 1,000-character %s sharing 450 characters 113 / 113 / 112 / 112 and empties the fifth',
    async (_level, shape, read) => {
      stage(shape(FIVE));
      const { result, text } = await run({ maxCharacters: 450, overflowMode: 'outline' });

      // An even split is 90 each, all below the floor; emptying the last part
      // lifts the other four to 112.5.
      expect(read(sectionsOf(result)).map((s) => s.text.length)).toEqual([113, 113, 112, 112, 0]);
      expect(read(sectionsOf(result)).map((s) => s.title)).toEqual(FIVE.map((p) => p.title));
      expect(result.truncation?.returnedCharacters).toBe(450);
      expect(result.truncation?.omittedSections).toBe(0);
      expect(text).toContain(`Five\n${MARKER(1000)}`);
      expect(text).toMatch(/- Five — 0 of 1000 characters \(truncated: true\) — heading only/);
    },
  );

  it.each(LEVELS)(
    'returns a short part among %s whole when it fits its share, however short',
    async (_level, shape, read) => {
      stage(
        shape([
          { title: 'Design', text: 'A'.repeat(1000) },
          { title: 'Funding', text: FUNDING },
          { title: 'Analysis', text: 'B'.repeat(1000) },
        ]),
      );
      const { result, text } = await run({ maxCharacters: 400, overflowMode: 'outline' });

      // Funding needs 31 of its 133 and hands the rest to the two long parts.
      expect(read(sectionsOf(result)).map((s) => s.text)).toEqual([
        'A'.repeat(185),
        FUNDING,
        'B'.repeat(184),
      ]);
      expect(result.truncation?.returnedCharacters).toBe(400);
      expect(text).toContain(`Funding\n${FUNDING}\n`);
    },
  );

  it('returns a back-matter section heading-only instead of a fragment of the slack the body left', async () => {
    // 'Pregabalin ' runs end their cut on a word boundary 6 characters short of
    // the 225 allowance; those 6 are all that reaches the back matter.
    const intro = 'Pregabalin '.repeat(100).trim();
    stage(
      [{ title: 'Introduction', text: intro }],
      [{ title: 'Data Availability Statement', text: DATA_AVAILABILITY }],
    );
    const { result, text } = await run({ maxCharacters: 225, overflowMode: 'outline' });

    const sections = sectionsOf(result);
    expect(sections[0]?.text).toBe('Pregabalin '.repeat(20).trim());
    expect(sections[1]).toEqual({ title: 'Data Availability Statement', text: '' });
    expect(result.truncation?.articles[0]?.sections?.[1]).toEqual({
      title: 'Data Availability Statement',
      originalCharacters: DATA_AVAILABILITY.length,
      returnedCharacters: 0,
      truncated: true,
    });
    expect(result.truncation?.omittedSections).toBe(0);
    expect(text).toContain(`#### Data Availability Statement\n${MARKER(DATA_AVAILABILITY.length)}`);
    expect(text).not.toContain('Data available on');
  });

  it('lets maxCharactersPerSection cap each top-level section, then splits the cap inside it', async () => {
    stage([
      { title: 'Introduction', text: 'A'.repeat(1000) },
      {
        title: 'Methods',
        text: '',
        subsections: [
          { title: 'Design', text: 'B'.repeat(1000) },
          { title: 'Analysis', text: 'C'.repeat(1000) },
        ],
      },
    ]);
    const { result } = await run({
      maxCharacters: 2000,
      maxCharactersPerSection: 300,
      overflowMode: 'outline',
    });

    const [intro, methods] = sectionsOf(result);
    expect(intro?.text).toHaveLength(300);
    expect(methods?.subsections?.map((s) => s.text.length)).toEqual([150, 150]);
    expect(result.truncation?.returnedCharacters).toBe(600);
  });

  it('keeps an excerpt maxCharactersPerSection sets below the floor', async () => {
    // Characterization: a per-section cap under 100 is the excerpt the caller
    // asked for, so the floor never empties a section for honoring it; inside
    // the section the floor drops to that cap.
    stage([
      { title: 'Introduction', text: 'A'.repeat(1000) },
      {
        title: 'Methods',
        text: '',
        subsections: [
          { title: 'Design', text: 'B'.repeat(1000) },
          { title: 'Analysis', text: 'C'.repeat(1000) },
        ],
      },
    ]);
    const { result } = await run({
      maxCharacters: 2000,
      maxCharactersPerSection: 60,
      overflowMode: 'outline',
    });

    const [intro, methods] = sectionsOf(result);
    expect(intro?.text).toBe('A'.repeat(60));
    expect(methods?.subsections?.map((s) => s.text)).toEqual(['B'.repeat(60), '']);
  });

  it.each([
    // An even split of 150 is 75 a part, under the 100 floor: the subsection
    // empties and the own text, which fits the whole 150, keeps all 122.
    [150, 122, '', 150],
    // 125 a part: the own text needs only 122 and its 3 spare go to the subsection.
    [250, 122, 'B'.repeat(128), 250],
    // A cap under 100 is the floor: 30 a part is under 60, so the subsection
    // empties and the own text is cut to the whole 60.
    [60, 60, '', 60],
  ])(
    'splits maxCharactersPerSection %i alone, with no maxCharacters, per level under a floor of min(100, cap)',
    async (cap, ownKept, subsectionText, discussionKept) => {
      // Characterization of the bare per-section budget in outline mode.
      stage([
        {
          title: 'Methods',
          text: 'A'.repeat(122),
          subsections: [{ title: 'Design', text: 'B'.repeat(300) }],
        },
        { title: 'Discussion', text: 'D'.repeat(400) },
      ]);
      const { result, text } = await run({
        maxCharactersPerSection: cap,
        overflowMode: 'outline',
      });

      const [methods, discussion] = sectionsOf(result);
      expect(methods?.text).toBe('A'.repeat(ownKept));
      expect(methods?.subsections?.map((s) => s.text)).toEqual([subsectionText]);
      // No total: every top-level section takes its own cap.
      expect(discussion?.text).toBe('D'.repeat(discussionKept));
      expect(result.truncation?.returnedCharacters).toBe(
        ownKept + subsectionText.length + discussionKept,
      );
      expect(result.truncation?.omittedSections).toBe(0);
      expect(result.truncation?.articles[0]?.sections?.[0]?.subsections).toEqual([
        {
          title: 'Design',
          originalCharacters: 300,
          returnedCharacters: subsectionText.length,
          truncated: true,
        },
      ]);
      if (subsectionText === '') expect(text).toContain(`Design\n${MARKER(300)}`);
    },
  );

  it.each(LEVELS)(
    'leaves truncate mode filling %s in document order',
    async (_level, shape, read) => {
      // Characterization: the floor and the per-level split are outline-only.
      stage(shape(FIVE));
      const { result } = await run({ maxCharacters: 450 });

      expect(read(sectionsOf(result)).map((s) => s.text)).toEqual(['A'.repeat(450)]);
      expect(result.truncation?.returnedCharacters).toBe(450);
      expect(result.truncation?.omittedSections).toBe(4);
    },
  );
});

describe('fetchFulltextTool section headings match the truncation ledger (issue #148)', () => {
  beforeEach(() => {
    mockEFetch.mockReset();
    mockParsePmcArticle.mockReset();
    mockGetUnpaywallService.mockReturnValue(undefined);
    mockGetEpmcService.mockReturnValue(undefined);
  });

  function stageSections(sections: unknown[]) {
    mockParsePmcArticle.mockReturnValue({
      pmcId: 'PMC13546078',
      pmcUrl: 'https://pmc.ncbi.nlm.nih.gov/articles/PMC13546078/',
      title: 'Heading Article',
      abstract: 'Background: Obesity, a major global health issue.',
      sections,
    });
    mockEFetch.mockResolvedValue([{ 'pmc-articleset': [{ article: [] }] }]);
  }

  async function render(input: Record<string, unknown>) {
    const result = await fetchFulltextTool.handler(
      fetchFulltextTool.input.parse(input),
      createMockContext({ errors: fetchFulltextTool.errors }),
    );
    return { result, text: textBlocks(fetchFulltextTool.format!(result))[0]?.text ?? '' };
  }

  it('heads an untitled section with the ledger label so it never runs on from the abstract', async () => {
    stageSections([
      { text: 'Opening paragraph before any section.' },
      { title: 'Introduction', text: 'Intro text.' },
    ]);
    const { text } = await render({ pmcids: ['PMC13546078'] });

    expect(text).toContain(
      '#### Abstract\nBackground: Obesity, a major global health issue.\n\n#### untitled section\nOpening paragraph before any section.\n\n#### Introduction\nIntro text.',
    );
  });

  it('heads an untitled subsection the same way', async () => {
    stageSections([
      { title: 'Results', text: 'Overview.', subsections: [{ text: 'Untitled detail.' }] },
    ]);
    const { text } = await render({ pmcids: ['PMC13546078'] });

    expect(text).toContain('#### Results\nOverview.\n\n##### untitled section\nUntitled detail.');
  });

  it('heads a label-only section with its label rather than dropping it', async () => {
    stageSections([{ label: 'S1', text: 'Label-only narrative.' }]);
    const { text } = await render({ pmcids: ['PMC13546078'] });

    expect(text).toContain('#### S1\nLabel-only narrative.');
  });

  it('uses one label per section in the body heading and the ledger line, at every level', async () => {
    stageSections([
      { text: 'Opening paragraph before any section, long enough to be cut by the budget.' },
      {
        label: '2',
        title: 'Methods',
        text: 'Methods overview that the outline budget will shorten considerably.',
        subsections: [
          { label: '2.1', title: 'Study Design', text: 'Design narrative that gets cut short.' },
          { text: 'An untitled subsection narrative that gets cut short too.' },
        ],
      },
      { label: 'S1', text: 'Label-only narrative that is long enough to be shortened.' },
    ]);
    // Outline mode keeps every section, so body and ledger list the same nodes.
    const { result, text } = await render({
      pmcids: ['PMC13546078'],
      maxCharacters: 60,
      overflowMode: 'outline',
    });

    const bodyHeadings = [...text.matchAll(/^#{4,6} (.+)$/gm)]
      .map((m) => m[1])
      .filter((h) => h !== 'Abstract');
    const ledgerLabels = [...text.matchAll(/^ {2,4}- (.+?) — \d+ of \d+ characters/gm)].map(
      (m) => m[1],
    );
    expect(bodyHeadings).toEqual([
      'untitled section',
      '2 Methods',
      '2.1 Study Design',
      'untitled section',
      'S1',
    ]);
    expect(ledgerLabels).toEqual(bodyHeadings);
    expect(result.truncation?.articles[0]?.sections?.map((s) => [s.label, s.title])).toEqual([
      [undefined, undefined],
      ['2', 'Methods'],
      ['S1', undefined],
    ]);
  });
});

describe('fetchFulltextTool blank section selectors (issue #186)', () => {
  beforeEach(() => {
    mockEFetch.mockReset();
    mockIdConvert.mockReset();
    mockParsePmcArticle.mockReset();
    mockGetUnpaywallService.mockReset();
    mockGetEpmcService.mockReset();
    mockEpmcSearch.mockReset();
    // An upstream call a case did not stage fails loudly rather than resolving.
    mockEFetch.mockRejectedValue(new Error('unmocked eFetch'));
    mockIdConvert.mockRejectedValue(new Error('unmocked idConvert'));
    mockEpmcSearch.mockRejectedValue(new Error('unmocked Europe PMC search'));
    mockGetUnpaywallService.mockReturnValue(undefined);
    mockGetEpmcService.mockReturnValue(undefined);
  });

  /**
   * PMC10164684's shape: titled top-level sections with multi-word subsections,
   * a table and a figure that name no section, and a figure inside Methods.
   */
  function stageArticle() {
    mockParsePmcArticle.mockReturnValue({
      pmcId: 'PMC10164684',
      pmcUrl: 'https://pmc.ncbi.nlm.nih.gov/articles/PMC10164684/',
      title: 'Blank Selector Article',
      sections: [
        { title: 'INTRODUCTION', text: 'Intro body.' },
        {
          title: 'METHODS',
          text: 'Methods body.',
          subsections: [{ title: 'Study design', text: 'Design body.' }],
        },
        {
          title: 'RESULTS',
          text: 'Results body.',
          subsections: [{ title: 'Patient outcomes', text: 'Outcomes body.' }],
        },
        { title: 'Supplementary Material', text: 'Supplement body.' },
      ],
      tables: [
        { label: 'TABLE 1', caption: 'Floating table', headerRowCount: 0, rows: [['a', '1']] },
      ],
      assets: [
        {
          assetType: 'figure',
          id: 'F1',
          label: 'Figure 1',
          caption: 'Study flow',
          sectionTitle: 'METHODS',
          href: 'f1.jpg',
        },
        { assetType: 'figure', id: 'F2', label: 'Figure 2', caption: 'Floating', href: 'f2.jpg' },
      ],
    });
    mockEFetch.mockResolvedValue([{ 'pmc-articleset': [{ article: [] }] }]);
  }

  async function call(sections?: string[]) {
    stageArticle();
    return await runToolContract(fetchFulltextTool, {
      pmcids: ['PMC10164684'],
      ...(sections && { sections }),
    });
  }

  function summary(result: Awaited<ReturnType<typeof runToolContract>>) {
    const article = (
      result.structuredContent as {
        articles: { assets?: unknown[]; sections: DeepSection[]; tables?: unknown[] }[];
      }
    ).articles[0];
    return {
      sections: article?.sections.map((s) => s.title),
      tables: article?.tables?.length ?? 0,
      assets: article?.assets?.length ?? 0,
    };
  }

  function text(result: Awaited<ReturnType<typeof runToolContract>>): string {
    return (result.content as { type: string; text?: string }[])
      .map((b) => b.text ?? '')
      .join('\n');
  }

  const BLANK_FILTER = fetchFulltextTool.errors?.find((e) => e.reason === 'blank_filter');

  it('applies no filter for an empty array, as for an omitted field', async () => {
    const omitted = await call();
    const empty = await call([]);

    expect(summary(omitted)).toEqual({
      sections: ['INTRODUCTION', 'METHODS', 'RESULTS', 'Supplementary Material'],
      tables: 1,
      assets: 2,
    });
    expect(empty.structuredContent).toEqual(omitted.structuredContent);
    expect(empty.content).toEqual(omitted.content);
  });

  it('skips an exactly-empty element, so [""] returns what an omitted field returns', async () => {
    const omitted = await call();
    const empty = await call(['']);

    expect(summary(empty)).toEqual({
      sections: ['INTRODUCTION', 'METHODS', 'RESULTS', 'Supplementary Material'],
      tables: 1,
      assets: 2,
    });
    expect(empty.structuredContent).toEqual(omitted.structuredContent);
    expect(empty.content).toEqual(omitted.content);
  });

  it('skips an empty element beside a term, so ["Methods", ""] returns what ["Methods"] returns', async () => {
    const alone = await call(['Methods']);
    const withEmpty = await call(['Methods', '']);

    expect(summary(withEmpty)).toEqual({ sections: ['METHODS'], tables: 0, assets: 1 });
    expect(withEmpty.structuredContent).toEqual(alone.structuredContent);
    expect(withEmpty.content).toEqual(alone.content);
  });

  it.each([
    ['a leading space', ' Methods'],
    ['a trailing space', 'Methods '],
    ['a tab and a newline', '\tMethods\n'],
    ['no-break spaces (U+00A0)', ' Methods '],
  ])('trims %s around a term, so it matches what the bare term matches', async (_label, term) => {
    const bare = await call(['Methods']);
    const padded = await call([term]);

    expect(summary(padded)).toEqual({ sections: ['METHODS'], tables: 0, assets: 1 });
    expect(padded.structuredContent).toEqual(bare.structuredContent);
    expect(padded.content).toEqual(bare.content);
  });

  it('keeps whitespace inside a term and echoes the trimmed term in a miss notice', async () => {
    const inner = await call([' Study design ']);
    expect(inner.structuredContent).toEqual((await call(['Study design'])).structuredContent);
    expect(summary(await call(['Study  design']))).toEqual({ sections: [], tables: 0, assets: 0 });

    const miss = await call(['  Nowhere ']);
    const notice = (miss.structuredContent as { notice?: string }).notice;
    expect(notice).toContain('requested section filter (Nowhere) for article PMC10164684');
  });

  it.each([
    ['four spaces', ['    '], ['sections.0']],
    ['a single space', [' '], ['sections.0']],
    ['a tab and a newline', ['\t\n'], ['sections.0']],
    ['a no-break space (U+00A0)', [' '], ['sections.0']],
    ['a zero-width space (U+200B)', ['​'], ['sections.0']],
    ['a word joiner between spaces (U+2060)', [' ⁠ '], ['sections.0']],
    ['a byte-order mark (U+FEFF)', ['﻿'], ['sections.0']],
    ['a Hangul filler (U+3164)', ['ㅤ'], ['sections.0']],
    ['a zero-width space after a term', ['Methods', '​'], ['sections.1']],
    [
      'two blank elements around a term and an empty one',
      [' ', 'Methods', '', '​ '],
      ['sections.0', 'sections.3'],
    ],
  ])(
    'rejects a sections element of %s as blank_filter before any upstream request',
    async (_label, sections, fields) => {
      const result = await call(sections);

      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.ValidationError,
          data: {
            reason: 'blank_filter',
            retryable: false,
            fields,
            recovery: { hint: BLANK_FILTER?.recovery },
          },
        },
      });
      const rendered = readCommonMark(text(result));
      for (const field of fields) expect(rendered).toContain(`\`${field}\``);
      expect(rendered).toContain(`Recovery: ${BLANK_FILTER?.recovery}`);
      expect(mockEFetch).not.toHaveBeenCalled();
      expect(mockIdConvert).not.toHaveBeenCalled();
      expect(mockParsePmcArticle).not.toHaveBeenCalled();
    },
  );

  it('names one blank element in the singular and several in the plural', async () => {
    const one = await call(['Methods', '​']);
    expect((one.structuredContent as { error: { message: string } }).error.message).toBe(
      '`sections.1` holds only whitespace or invisible characters, so it names no section heading.',
    );

    const two = await call(['  ', 'Methods', '​']);
    expect((two.structuredContent as { error: { message: string } }).error.message).toBe(
      '`sections.0`, `sections.2` hold only whitespace or invisible characters, so they name no section heading.',
    );
  });

  it('rejects before PMID and DOI routing too', async () => {
    mockGetEpmcService.mockReturnValue({ search: mockEpmcSearch });

    const result = await runToolContract(fetchFulltextTool, {
      pmids: ['36998765'],
      dois: ['10.1000/example'],
      sections: ['Results', '​'],
    });

    expect(result.structuredContent).toMatchObject({
      error: { data: { reason: 'blank_filter', fields: ['sections.1'] } },
    });
    expect(mockIdConvert).not.toHaveBeenCalled();
    expect(mockEFetch).not.toHaveBeenCalled();
    expect(mockEpmcSearch).not.toHaveBeenCalled();
  });

  it.each([
    ['markup', '<b></b>'],
    ['query syntax', '()'],
    ['an entity spelling an invisible character', '&#8203;'],
  ])('matches %s literally rather than stripping it first', async (_label, term) => {
    const result = await call([term]);

    expect(result.isError).toBeFalsy();
    expect(summary(result)).toEqual({ sections: [], tables: 0, assets: 0 });
    const notice = (result.structuredContent as { notice?: string }).notice;
    expect(notice).toContain(`requested section filter (${term}) for article PMC10164684`);
    expect(text(result)).toContain(`requested section filter (${term})`);
  });

  describe('linear time on caller-sized blank input', () => {
    /**
     * Per-call CPU time of the handler on the `n`-element input, in ms, each call
     * awaited until it settles so the check is measured wherever in the handler it
     * runs. A first call confirms the input is the one being timed, rejected as
     * `blank_filter`; the result is checked against the bound before the next size runs.
     */
    const msPerCall = async (n: number, build: (n: number) => string[]): Promise<number> => {
      const input = fetchFulltextTool.input.parse({ pmcids: ['PMC10164684'], sections: build(n) });
      const settle = () =>
        Promise.resolve(
          fetchFulltextTool.handler(input, createMockContext({ errors: fetchFulltextTool.errors })),
        ).catch((error: unknown) => error);
      expect(await settle()).toMatchObject({ data: { reason: 'blank_filter' } });
      const ms = await cpuMsPerCallAsync(n, settle);
      expect(ms).toBeLessThan(100);
      return ms;
    };

    it.each([
      ['one element of N blank characters', (n: number) => [' ​'.repeat(n / 2)]],
      ['N single-space elements', (n: number) => Array.from({ length: n }, () => ' ')],
      ['N empty elements and one blank one', (n: number) => [...Array(n).fill(''), '​']],
    ])('rejects %s in linear CPU time', async (_label, build) => {
      const t5k = await msPerCall(5_000, build);
      const t80k = await msPerCall(80_000, build);

      // Measured at a ratio of 6–21 and under 10 ms per call for the slowest shape.
      expect(t80k / t5k).toBeLessThan(64);
    });
  });

  it('keeps case-insensitive substring matching for the kept terms', async () => {
    const result = await call(['', 'resul']);
    expect(summary(result)).toEqual({ sections: ['RESULTS'], tables: 0, assets: 0 });
  });

  it('declares blank_filter as a non-retryable ValidationError covering whitespace and invisible characters', () => {
    expect(BLANK_FILTER).toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      retryable: false,
    });
    expect(BLANK_FILTER?.when).toMatch(/`sections` element/);
    expect(BLANK_FILTER?.when).toMatch(/whitespace/i);
    expect(BLANK_FILTER?.when).toMatch(/zero-width space/i);
    expect(BLANK_FILTER?.when).toMatch(/exactly-empty element .* skipped/i);
  });

  it('states the empty-element and blank-element rules on the sections description', () => {
    const shape = fetchFulltextTool.input as unknown as {
      shape: Record<string, { description?: string }>;
    };
    const description = shape.shape.sections?.description ?? '';
    expect(description).toMatch(/Empty strings are skipped/);
    expect(description).toMatch(
      /an element of only whitespace or invisible characters, such as a zero-width space, is rejected/,
    );
  });
});

describe('fetchFulltextTool back matter (issue #206)', () => {
  beforeEach(() => {
    mockEFetch.mockReset();
    mockIdConvert.mockReset();
    mockParsePmcArticle.mockReset();
    mockGetUnpaywallService.mockReset();
    mockGetEpmcService.mockReset();
    mockEpmcSearch.mockReset();
    mockEpmcFullTextXml.mockReset();
    mockEpmcParseFullTextXml.mockReset();
    mockGetUnpaywallService.mockReturnValue(undefined);
    mockGetEpmcService.mockReturnValue(undefined);
  });

  /** Reader-side view of the one returned article. */
  interface ReadArticle {
    abstract?: string;
    assets?: { id?: string; label?: string; sectionTitle?: string }[];
    keywords?: string[];
    sections: DeepSection[];
    tables?: { label?: string; sectionTitle?: string }[];
  }

  function articleOf(call: { structuredContent?: unknown }): ReadArticle {
    const article = (call.structuredContent as { articles: ReadArticle[] }).articles[0];
    if (!article) throw new Error('no article returned');
    return article;
  }

  const titlesOf = (sections: { title?: string | undefined }[]) => sections.map((s) => s.title);

  function rendered(call: { content?: unknown }): string {
    return (call.content as { type: string; text?: string }[]).map((b) => b.text ?? '').join('\n');
  }

  describe('as the parser hands them over', () => {
    const BODY = [
      { title: '1. Introduction', text: 'Monochorionic twins share a placenta.' },
      { title: '5. Conclusions', text: 'MRI findings are common.' },
    ];
    const BACK = [
      { title: 'Acknowledgments', text: 'We have much appreciation for the department.' },
      { title: 'Footnotes', text: 'Disclaimer/Publisher’s Note: the statements are the authors’.' },
      { title: 'Appendix A', text: 'Search strategy for the different databases.' },
      { title: 'Appendix C', text: '' },
    ];
    const TABLE_A1 = {
      id: 'tab1',
      label: 'Table A1',
      caption: 'Quality assessment.',
      sectionTitle: 'Appendix C',
      headerRowCount: 1,
      rows: [
        ['Study', 'Score'],
        ['Hu et al. (2006)', '5/9'],
      ],
    };

    function stage(article: Record<string, unknown> = {}) {
      mockParsePmcArticle.mockReturnValue({
        pmcId: 'PMC10707391',
        pmcUrl: 'https://pmc.ncbi.nlm.nih.gov/articles/PMC10707391/',
        title: 'Cerebral MRI in monochorionic twins',
        sections: BODY,
        backSections: BACK,
        tables: [TABLE_A1],
        ...article,
      });
      mockEFetch.mockResolvedValue([{ 'pmc-articleset': [{ article: [] }] }]);
    }

    it('appends back-matter sections after the body on both surfaces, never as a field of their own', async () => {
      stage();
      const call = await runToolContract(fetchFulltextTool, { pmcids: ['PMC10707391'] });

      const article = articleOf(call);
      expect(article.sections).toEqual([...BODY, ...BACK]);
      expect(article).not.toHaveProperty('backSections');
      expect(article.tables?.map((tb) => tb.sectionTitle)).toEqual(['Appendix C']);

      const text = rendered(call);
      const at = (heading: string) => text.indexOf(`#### ${heading}\n`);
      const order = [
        '1. Introduction',
        '5. Conclusions',
        'Acknowledgments',
        'Footnotes',
        'Appendix A',
        'Appendix C',
      ].map(at);
      expect(order.every((position) => position >= 0)).toBe(true);
      expect(order).toEqual([...order].sort((a, b) => a - b));
      expect(text).toContain('Search strategy for the different databases.');
      expect(text).toContain('Section: Appendix C');
    });

    it('counts back-matter sections toward maxSections after the body, so a cap drops them first', async () => {
      stage();
      const call = await runToolContract(fetchFulltextTool, {
        pmcids: ['PMC10707391'],
        maxSections: 3,
      });
      expect(titlesOf(articleOf(call).sections)).toEqual([
        '1. Introduction',
        '5. Conclusions',
        'Acknowledgments',
      ]);
    });

    describe('under maxCharacters in truncate mode', () => {
      /** 100 characters of body, 30 of each of two back-matter sections, 56 of Table A1. */
      function stageBudgeted() {
        stage({
          sections: [{ title: 'Introduction', text: 'A'.repeat(100) }],
          backSections: [
            { title: 'Acknowledgments', text: 'B'.repeat(30) },
            { title: 'Appendix A', text: 'C'.repeat(30) },
          ],
        });
      }

      it('serves tables before back matter, which spends only what the body and tables leave', async () => {
        // Body (100) plus the table (56) fits in 170; body plus back matter (160)
        // plus the table does not. The table stays, and the back matter takes the
        // 14 characters left: Acknowledgments is cut, Appendix A is dropped.
        stageBudgeted();
        const call = await runToolContract(fetchFulltextTool, {
          pmcids: ['PMC10707391'],
          maxCharacters: 170,
        });

        const article = articleOf(call);
        expect(article.sections).toEqual([
          { title: 'Introduction', text: 'A'.repeat(100) },
          { title: 'Acknowledgments', text: 'B'.repeat(14) },
        ]);
        expect(article.tables?.map((tb) => tb.label)).toEqual(['Table A1']);
        const truncation = (call.structuredContent as { truncation?: Record<string, unknown> })
          .truncation;
        expect(truncation).toMatchObject({ omittedSections: 1, returnedCharacters: 170 });
        expect(truncation).not.toHaveProperty('omittedTables');
        expect(truncation?.articles).toEqual([
          expect.objectContaining({
            originalCharacters: 216,
            returnedCharacters: 170,
            sections: [
              {
                title: 'Introduction',
                originalCharacters: 100,
                returnedCharacters: 100,
                truncated: false,
              },
              {
                title: 'Acknowledgments',
                originalCharacters: 30,
                returnedCharacters: 14,
                truncated: true,
              },
              {
                title: 'Appendix A',
                originalCharacters: 30,
                returnedCharacters: 0,
                truncated: true,
              },
            ],
          }),
        ]);
        expect(truncation?.articles).toEqual([expect.not.objectContaining({ omittedTables: 1 })]);

        const text = rendered(call);
        expect(text).toContain('Hu et al. (2006)');
        expect(text).toContain('#### Acknowledgments\n');
        expect(text).toContain('B'.repeat(14));
        expect(text).not.toContain('B'.repeat(15));
        expect(text).not.toContain('#### Appendix A');
        expect(text).not.toContain('C'.repeat(5));
      });

      it('still spends back matter last once a sections filter drops body sections', async () => {
        // The filter leaves one body section and one back-matter section. Were
        // Acknowledgments budgeted as body, it would take 30 and leave the table
        // (56) no room in 170.
        stage({
          sections: [
            { title: 'Introduction', text: 'A'.repeat(100) },
            { title: 'Methods', text: 'M'.repeat(50) },
          ],
          backSections: [
            { title: 'Acknowledgments', text: 'B'.repeat(30) },
            { title: 'Appendix A', text: 'C'.repeat(30) },
          ],
          tables: [{ ...TABLE_A1, sectionTitle: 'Introduction' }],
        });
        const call = await runToolContract(fetchFulltextTool, {
          pmcids: ['PMC10707391'],
          sections: ['Introduction', 'Acknowledgments'],
          maxCharacters: 170,
        });

        const article = articleOf(call);
        expect(article.sections).toEqual([
          { title: 'Introduction', text: 'A'.repeat(100) },
          { title: 'Acknowledgments', text: 'B'.repeat(14) },
        ]);
        expect(article.tables?.map((tb) => tb.label)).toEqual(['Table A1']);
        expect(rendered(call)).toContain('Hu et al. (2006)');
        expect(
          (call.structuredContent as { truncation?: Record<string, unknown> }).truncation,
        ).toMatchObject({ omittedSections: 0, returnedCharacters: 170 });
      });

      it('cuts and drops the back matter the budget does not reach, listing it in the truncation ledger', async () => {
        stageBudgeted();
        const call = await runToolContract(fetchFulltextTool, {
          pmcids: ['PMC10707391'],
          maxCharacters: 120,
        });

        const article = articleOf(call);
        expect(article.sections).toEqual([
          { title: 'Introduction', text: 'A'.repeat(100) },
          { title: 'Acknowledgments', text: 'B'.repeat(20) },
        ]);
        const truncation = (
          call.structuredContent as {
            truncation?: { articles: { sections: unknown[] }[]; omittedSections: number };
          }
        ).truncation;
        expect(truncation?.omittedSections).toBe(1);
        expect(truncation?.articles[0]?.sections).toEqual([
          {
            title: 'Introduction',
            originalCharacters: 100,
            returnedCharacters: 100,
            truncated: false,
          },
          {
            title: 'Acknowledgments',
            originalCharacters: 30,
            returnedCharacters: 20,
            truncated: true,
          },
          { title: 'Appendix A', originalCharacters: 30, returnedCharacters: 0, truncated: true },
        ]);
      });
    });
  });

  describe('through the real JATS parser', () => {
    /** PMC10707391's shape, reduced: two body sections, then its kinds of back matter. */
    const JATS =
      '<article article-type="research-article"><front><article-meta>' +
      '<article-id pub-id-type="pmcid">PMC10707391</article-id>' +
      '<title-group><article-title>Cerebral MRI in monochorionic twins</article-title></title-group>' +
      '</article-meta></front><body>' +
      '<sec><title>1. Introduction</title><p>Twins share a placenta (<xref ref-type="app" rid="app1">Appendix A</xref>).</p></sec>' +
      '<sec><title>5. Conclusions</title><p>MRI findings are common.</p></sec></body><back>' +
      '<ack><title>Acknowledgments</title><p>We have much appreciation for the department.</p></ack>' +
      '<fn-group><fn><p><bold>Disclaimer/Publisher’s Note:</bold> the statements are the authors’.</p></fn></fn-group>' +
      '<notes notes-type="data-availability"><title>Data Availability Statement</title><p>All data are included.</p></notes>' +
      '<app-group><app id="app1"><title>Appendix A</title><p>Search strategy for the different databases.</p></app>' +
      '<app id="app3"><title>Appendix C</title><table-wrap id="tab1"><label>Table A1</label><caption><p>Quality assessment.</p></caption>' +
      '<table><tbody><tr><td>Study</td><td>Score</td></tr><tr><td>Hu et al. (2006)</td><td>5/9</td></tr></tbody></table>' +
      '</table-wrap></app></app-group>' +
      '<ref-list><ref id="B1"><mixed-citation>Alpha A. A study. 2020.</mixed-citation></ref></ref-list></back></article>';

    /** The `<article>` node the ordered parser makes of `xml`. */
    function articleNode(xml: string) {
      const nodes = new XMLParser(ORDERED_XML_PARSER_OPTIONS).parse(xml) as Record<
        string,
        unknown
      >[];
      const node = nodes.find((n) => 'article' in n);
      if (!node) throw new Error('fixture has no <article>');
      return node;
    }

    /** Answer PMC EFetch with `xml` and parse it with the real parser. */
    function servePmc(xml: string) {
      mockParsePmcArticle.mockImplementation(realParsePmcArticle);
      mockEFetch.mockResolvedValue([{ 'pmc-articleset': [articleNode(xml)] }]);
    }

    it('returns back matter after the body and names the appendix that holds a table', async () => {
      servePmc(JATS);
      const call = await runToolContract(fetchFulltextTool, { pmcids: ['PMC10707391'] });

      const article = articleOf(call);
      expect(titlesOf(article.sections)).toEqual([
        '1. Introduction',
        '5. Conclusions',
        'Acknowledgments',
        'Footnotes',
        'Data Availability Statement',
        'Appendix A',
        'Appendix C',
      ]);
      expect(article.sections.at(-1)).toEqual({ title: 'Appendix C', text: '' });
      expect(article.tables?.map((tb) => [tb.label, tb.sectionTitle])).toEqual([
        ['Table A1', 'Appendix C'],
      ]);
      expect(JSON.stringify(article.sections)).not.toContain('Hu et al.');
      expect(rendered(call)).toContain('Search strategy for the different databases.');
    });

    it('selects the appendices and their table with a sections filter, reporting no miss', async () => {
      servePmc(JATS);
      const ctx = createMockContext({ errors: fetchFulltextTool.errors });
      const result = await fetchFulltextTool.handler(
        fetchFulltextTool.input.parse({ pmcids: ['PMC10707391'], sections: ['Appendix'] }),
        ctx,
      );

      const article = result.articles[0];
      if (article?.source !== 'pmc') throw new Error('expected a pmc article');
      expect(titlesOf(article.sections)).toEqual(['Appendix A', 'Appendix C']);
      expect(article.tables?.map((tb) => tb.label)).toEqual(['Table A1']);
      expect(getEnrichment(ctx).notice).toBeUndefined();
    });

    it('keeps a back section’s supplementary file with a sections filter on that section', async () => {
      // PMC10666927's eLife `Additional files`: a back <sec> holding only its supplement.
      servePmc(
        '<article><front><article-meta><article-id pub-id-type="pmcid">PMC10666927</article-id></article-meta></front>' +
          '<body><sec><title>Introduction</title><p>Unconferences.</p></sec></body><back>' +
          '<sec sec-type="supplementary-material"><title>Additional files</title>' +
          '<supplementary-material id="mdar"><label>Supplementary file 1.</label><media xlink:href="elife-mdarchecklist1.docx"/></supplementary-material>' +
          '</sec></back></article>',
      );
      const ctx = createMockContext({ errors: fetchFulltextTool.errors });
      const result = await fetchFulltextTool.handler(
        fetchFulltextTool.input.parse({ pmcids: ['PMC10666927'], sections: ['Additional files'] }),
        ctx,
      );

      const article = result.articles[0];
      if (article?.source !== 'pmc') throw new Error('expected a pmc article');
      // The label's trailing delimiter is dropped in the marker and `label` alike (#240).
      expect(article.sections).toEqual([
        { title: 'Additional files', text: '[Supplementary: Supplementary file 1]' },
      ]);
      expect(article.assets?.map((a) => [a.label, a.sectionTitle])).toEqual([
        ['Supplementary file 1', 'Additional files'],
      ]);
      expect(getEnrichment(ctx).notice).toBeUndefined();
    });

    describe('labels printed with a trailing delimiter (#240)', () => {
      /** PMC13419574's shape, reduced: ` |` labels and a bare-number NIH supplement. */
      const PIPE_LABELS =
        '<article><front><article-meta><article-id pub-id-type="pmcid">PMC13419574</article-id></article-meta></front>' +
        '<body><sec><title>Methods</title><p>Cohort.</p>' +
        '<supplementary-material id="SD1"><label>1</label><media xlink:href="NIHPPRS-supplement-1.pdf"/></supplementary-material>' +
        '<fig id="F1"><label>Figure 1 |</label><caption><p>Study flow.</p></caption><graphic xlink:href="f1.jpg"/></fig>' +
        '<table-wrap id="T1"><label>Table 1 |</label><caption><p>Demographic and clinical characteristics</p></caption>' +
        '<table><tbody><tr><td>Age</td><td>54</td></tr></tbody></table></table-wrap></sec></body></article>';

      /** PMC3531151's shape, reduced: two `Table N.` tables after a short body. */
      const PERIOD_LABELS =
        '<article><front><article-meta><article-id pub-id-type="pmcid">PMC3531151</article-id></article-meta></front>' +
        '<body><sec><title>Introduction</title><p>Databases.</p>' +
        '<table-wrap id="T1"><label>Table 1.</label><caption><p>New online databases</p></caption><table><tbody><tr><td>a</td></tr></tbody></table></table-wrap>' +
        '<table-wrap id="T2"><label>Table 2.</label><table><tbody><tr><td>b</td></tr></tbody></table></table-wrap></sec></body></article>';

      it('names tables and assets without the delimiter on every surface', async () => {
        servePmc(PIPE_LABELS);
        const call = await runToolContract(fetchFulltextTool, { pmcids: ['PMC13419574'] });

        const article = articleOf(call);
        expect(article.tables?.map((tb) => tb.label)).toEqual(['Table 1']);
        expect(article.assets?.map((a) => a.label)).toEqual(['1', 'Figure 1']);
        expect(article.sections).toEqual([
          { title: 'Methods', text: 'Cohort.\n\n[Supplementary: 1]\n\n[Figure: Figure 1]' },
        ]);
        const text = rendered(call);
        expect(text).toContain('\n##### Table 1 — Demographic and clinical characteristics\n');
        expect(text).toContain('\n##### Supplementary material 1\n');
        expect(text).toContain('\n##### Figure 1 — Study flow.\n');
        expect(text).not.toMatch(/(Table|Figure) 1 \|/);
      });

      it('removes every marker under includeAssets: false', async () => {
        servePmc(PIPE_LABELS);
        const call = await runToolContract(fetchFulltextTool, {
          pmcids: ['PMC13419574'],
          includeAssets: false,
        });

        expect(articleOf(call).sections).toEqual([{ title: 'Methods', text: 'Cohort.' }]);
        expect(rendered(call)).not.toMatch(/\[(Figure|Supplementary)/);
      });

      it('names a dropped bare-number supplement by its type while `label` stays as deposited', async () => {
        servePmc(PIPE_LABELS);
        const call = await runToolContract(fetchFulltextTool, {
          pmcids: ['PMC13419574'],
          includeTables: false,
          maxCharacters: 10,
        });
        const structured = call.structuredContent as {
          truncation?: { articles: { omittedAssetNames?: string[] }[] };
        };

        expect(structured.truncation?.articles[0]?.omittedAssetNames).toEqual([
          'Supplementary material 1',
          'Figure 1',
        ]);
        expect(rendered(call)).toContain('dropped whole: Supplementary material 1, Figure 1');
      });

      it('names dropped tables without the delimiter, the notice closing on one period', async () => {
        servePmc(PERIOD_LABELS);
        const call = await runToolContract(fetchFulltextTool, {
          pmcids: ['PMC3531151'],
          maxCharacters: 12,
        });
        const structured = call.structuredContent as {
          notice?: string;
          truncation?: { articles: { omittedTableNames?: string[] }[] };
        };

        expect(structured.truncation?.articles[0]?.omittedTableNames).toEqual([
          'Table 1',
          'Table 2',
        ]);
        expect(structured.notice).toContain('cut mid-row: Table 1, Table 2. See');
      });
    });

    /** A record carrying front matter and back matter, with no `<body>`. */
    const BODYLESS =
      '<article><front><article-meta><article-id pub-id-type="pmcid">PMC2600426</article-id>' +
      '<title-group><article-title>Publisher blocks XML download</article-title></title-group></article-meta></front>' +
      '<back><ack><title>Acknowledgments</title><p>We thank the reviewers.</p></ack>' +
      '<notes><title>Conflicts of Interest</title><p>None.</p></notes></back></article>';

    it('routes a record with back matter and no body as no-body on the PMC tier', async () => {
      servePmc(BODYLESS);
      const call = await runToolContract(fetchFulltextTool, { pmcids: ['PMC2600426'] });

      const structured = call.structuredContent as {
        articles: unknown[];
        unavailable?: { reason: string; triedTiers: unknown[] }[];
      };
      expect(structured.articles).toEqual([]);
      expect(structured.unavailable?.[0]?.reason).toBe('no-body');
      expect(structured.unavailable?.[0]?.triedTiers[0]).toEqual({
        tier: 'pmc',
        outcome: 'no-body',
        detail: 'PMC returned front matter and abstract only, with no body sections',
      });
    });

    describe('on the Europe PMC tier', () => {
      function serveEpmc(xml: string) {
        mockGetEpmcService.mockReturnValue({
          search: mockEpmcSearch,
          fullTextXml: mockEpmcFullTextXml,
          parseFullTextXml: mockEpmcParseFullTextXml,
        });
        mockIdConvert.mockResolvedValue([{ 'requested-id': '42', pmid: '42' }]);
        mockEFetchBy({ pubmedDois: {} });
        mockEpmcSearch.mockResolvedValue({
          hits: [{ id: '42', source: 'MED', pmid: '42', pmcid: 'PMC42', ...OA_PMC42 }],
          hitCount: 1,
          cursorMark: '*',
        });
        mockEpmcFullTextXml.mockResolvedValue({
          kind: 'found',
          xml,
          epmcId: 'PMC42',
          source: 'MED',
        });
        mockEpmcParseFullTextXml.mockReturnValue(articleNode(xml));
        mockParsePmcArticle.mockImplementation(realParsePmcArticle);
      }

      it('routes a record with back matter and no body as no-body', async () => {
        serveEpmc(BODYLESS);
        const call = await runToolContract(fetchFulltextTool, { pmids: ['42'] });

        const structured = call.structuredContent as {
          articles: unknown[];
          unavailable?: { triedTiers: unknown[] }[];
        };
        expect(structured.articles).toEqual([]);
        expect(structured.unavailable?.[0]?.triedTiers).toContainEqual({
          tier: 'europepmc',
          outcome: 'no-body',
          detail: 'EPMC fullTextXML carried front matter and abstract only, with no body sections',
        });
      });

      it('appends the back matter of a deposit that keeps its <back>, as the PMC tier does', async () => {
        // Europe PMC serves some deposits (MDPI, BMC) with their <back> left in place.
        serveEpmc(
          '<article><front><article-meta><article-id pub-id-type="pmcid">PMC42</article-id></article-meta></front>' +
            '<body><sec><title>Results</title><p>Body text.</p></sec></body><back>' +
            '<ack><p>We thank the lab.</p></ack><fn-group><fn><p>Publisher’s note.</p></fn></fn-group>' +
            '<ref-list><ref id="R1"><mixed-citation>Alpha A. A study. 2020.</mixed-citation></ref></ref-list>' +
            '</back></article>',
        );
        const call = await runToolContract(fetchFulltextTool, { pmids: ['42'] });

        const article = articleOf(call);
        expect(article.sections).toEqual([
          { title: 'Results', text: 'Body text.' },
          { title: 'Acknowledgments', text: 'We thank the lab.' },
          { title: 'Footnotes', text: 'Publisher’s note.' },
        ]);
        expect(article).not.toHaveProperty('backSections');
      });

      it('leaves a deposit that already carries its back matter as <body> sections as it was', async () => {
        // Europe PMC moves PMC10707391's <back> children into <body> as <sec>s.
        serveEpmc(
          '<article><front><article-meta><article-id pub-id-type="pmcid">PMC42</article-id></article-meta></front><body>' +
            '<sec><title>5. Conclusions</title><p>MRI findings are common.</p></sec>' +
            '<sec><title>Acknowledgments</title><p>We have much appreciation.</p></sec>' +
            '<sec><title>Footnotes</title><p>Publisher’s note.</p></sec></body></article>',
        );
        const call = await runToolContract(fetchFulltextTool, { pmids: ['42'] });

        expect(articleOf(call).sections).toEqual([
          { title: '5. Conclusions', text: 'MRI findings are common.' },
          { title: 'Acknowledgments', text: 'We have much appreciation.' },
          { title: 'Footnotes', text: 'Publisher’s note.' },
        ]);
      });

      it('reads a publisher’s front <notes> and skips Europe PMC’s article-notes wrapper (#340)', async () => {
        // PMC10186863 keeps its ASM note in <front>; converted deposits gain the wrapper.
        serveEpmc(
          '<article><front><article-meta><article-id pub-id-type="pmcid">PMC42</article-id></article-meta>' +
            '<notes notes-type="article-notes"><sec sec-type="history"><p>Received 2014 Dec 10; Accepted 2015 Apr 17.</p></sec></notes>' +
            '<notes notes-type="publisher-note"><title>PUBLISHER’S NOTE</title><p>A corrected and republished version.</p></notes>' +
            '</front><body><sec><title>Results</title><p>Body text.</p></sec></body></article>',
        );
        const call = await runToolContract(fetchFulltextTool, { pmids: ['42'] });

        expect(articleOf(call).sections).toEqual([
          { title: 'Results', text: 'Body text.' },
          { title: 'PUBLISHER’S NOTE', text: 'A corrected and republished version.' },
        ]);
        expect(rendered(call)).toContain(
          '#### PUBLISHER’S NOTE\nA corrected and republished version.',
        );
        expect(rendered(call)).not.toContain('Received 2014');
      });

      it('extracts converted-copy keywords from <abstract> onto both output surfaces without leaking into abstract (#342)', async () => {
        serveEpmc(
          '<article><front><article-meta><article-id pub-id-type="pmcid">PMC42</article-id>' +
            '<title-group><article-title>Cinemeducation Study</article-title></title-group>' +
            '<abstract id="abstract1" abstract-type="toc"><title>Abstract</title>' +
            '<p>Film-based pedagogy has become more visible.</p>' +
            '<sec id="kwd-group1" sec-type="kwd-group" disp-level="2">' +
            '<p><bold>Keywords:</bold> cinema, movie, cinemeducation, medical humanities</p>' +
            '</sec></abstract></article-meta>' +
            '<notes notes-type="article-notes"><sec sec-type="history"><p>Received 2025 May 5.</p></sec></notes>' +
            '</front><body><sec><title>Introduction</title><p>Body text.</p></sec></body></article>',
        );

        const call = await runToolContract(fetchFulltextTool, { pmids: ['42'] });
        const article = articleOf(call);
        const text = rendered(call);

        expect(article.keywords).toEqual([
          'cinema',
          'movie',
          'cinemeducation',
          'medical humanities',
        ]);
        expect(article.abstract).toBe('Film-based pedagogy has become more visible.');
        expect(text).toContain('**Keywords:** cinema, movie, cinemeducation, medical humanities');
        expect(text).toContain('#### Abstract\nFilm-based pedagogy has become more visible.\n');
        expect(text).not.toContain('Received 2025');
        expect(mockEpmcSearch).toHaveBeenCalledTimes(1);
        expect(mockEpmcFullTextXml).toHaveBeenCalledTimes(1);
      });

      it('extracts converted-copy keywords from <notes notes-type="article-notes"> when no abstract exists (#342)', async () => {
        serveEpmc(
          '<article><front><article-meta><article-id pub-id-type="pmcid">PMC42</article-id>' +
            '<title-group><article-title>Leishmania Study</article-title></title-group>' +
            '</article-meta>' +
            '<notes notes-type="article-notes">' +
            '<sec sec-type="history"><p>Received 2019 Nov 5; Accepted 2019 Dec 18.</p></sec>' +
            '<sec id="kwd-group1" sec-type="kwd-group" disp-level="2"><p><bold>Keywords:</bold> macrophage, <italic>Leishmania</italic>, <sc>l</sc>-arginine</p></sec>' +
            '</notes></front><body><sec><title>Correction</title><p>Body text.</p></sec></body></article>',
        );

        const call = await runToolContract(fetchFulltextTool, { pmids: ['42'] });
        const article = articleOf(call);
        const text = rendered(call);

        expect(article.keywords).toEqual(['macrophage', 'Leishmania', 'l-arginine']);
        expect(article.abstract).toBeUndefined();
        expect(article.sections).toEqual([{ title: 'Correction', text: 'Body text.' }]);
        expect(text).toContain('**Keywords:** macrophage, Leishmania, l-arginine');
        expect(text).not.toContain('#### Abstract');
        expect(text).not.toContain('Received 2019');
      });

      it('returns a converted copy’s Associated Data content once on both surfaces (#360)', async () => {
        serveEpmc(ALL_KINDS_XML);
        const call = await runToolContract(fetchFulltextTool, {
          pmids: ['42'],
          includeReferences: true,
        });
        const article = articleOf(call);
        const text = rendered(call);

        expect(titlesOf(article.sections)).toEqual([
          'Introduction',
          'Data availability',
          'Electronic supplementary material',
        ]);
        expect(article.assets?.map((a) => a.sectionTitle)).toEqual([
          'Electronic supplementary material',
        ]);
        expect(text).not.toContain('Associated Data');
        expect(text.split('Data described in the manuscript').length - 1).toBe(1);
        expect(text.split('726_2024_3401_MOESM1_ESM.docx').length - 1).toBe(1);
        expect(text.split('Lentine KL, Smith JM').length - 1).toBe(1);
      });

      it('reaches a statement printed under no heading by the converter’s, and one printed under another by its subject (#360, #379)', async () => {
        const read = async (xml: string, term = 'data availability statement') => {
          serveEpmc(xml);
          const ctx = createMockContext({ errors: fetchFulltextTool.errors });
          const input = { pmids: ['42'], sections: [term] };
          const result = await fetchFulltextTool.handler(fetchFulltextTool.input.parse(input), ctx);
          const article = result.articles[0];
          if (article?.source !== 'pmc') throw new Error('expected a pmc article');
          return { notice: getEnrichment(ctx).notice, sections: article.sections };
        };

        // PMC13613912 deposits its statement in an untitled section.
        expect(await read(UNTITLED_STATEMENT_XML)).toEqual({
          notice: undefined,
          sections: [
            {
              title: 'Associated Data',
              text: '',
              subsections: [
                {
                  title: 'Data Availability Statement',
                  text: 'The data that has been used is confidential.',
                },
              ],
            },
          ],
        });
        // PMC11176230 prints "Data availability", so the converter's heading is gone with its copy.
        expect(await read(ALL_KINDS_XML)).toEqual({
          notice: undefined,
          sections: [
            {
              title: 'Data availability',
              text: 'Data described in the manuscript, code book, and analytic code will be made available upon request of the editor.',
            },
          ],
        });
        expect(await read(ALL_KINDS_XML, 'funding')).toEqual({
          notice:
            'No section or subsection title, at any nesting depth, matched the requested section filter (funding) for article PMC11176230. The full text was retrieved but every section, back matter included, was filtered out. Retry without `sections`. To list this article\'s section and subsection headings first, call again with `overflowMode: "outline"` and a small `maxCharacters`, without `sections`.',
          sections: [],
        });
      });
    });
  });
});

describe('fetchFulltextTool author name suffixes (issue #226)', () => {
  beforeEach(() => {
    mockEFetch.mockReset();
    mockIdConvert.mockReset();
    mockParsePmcArticle.mockReset();
    mockGetUnpaywallService.mockReset();
    mockGetEpmcService.mockReset();
    mockEpmcSearch.mockReset();
    mockEpmcFullTextXml.mockReset();
    mockEpmcParseFullTextXml.mockReset();
    mockGetUnpaywallService.mockReturnValue(undefined);
    mockGetEpmcService.mockReturnValue(undefined);
    mockParsePmcArticle.mockImplementation(realParsePmcArticle);
  });

  /** PMC13052355's front matter, reduced to two of its seven authors, and one body section. */
  const JATS =
    '<article article-type="review-article"><front><article-meta>' +
    '<article-id pub-id-type="pmcid">PMC13052355</article-id>' +
    '<title-group><article-title>Ancient DNA and Human Physiology</article-title></title-group>' +
    '<contrib-group><contrib contrib-type="author"><name name-style="western"><surname>Demers</surname>' +
    '<given-names initials="PV">Paige V.</given-names></name></contrib>' +
    '<contrib contrib-type="author"><name name-style="western"><surname>Habeck</surname>' +
    '<given-names initials="EW">Edward W.</given-names><suffix>IV</suffix></name>' +
    '<xref rid="A1" ref-type="aff">1</xref></contrib></contrib-group>' +
    '</article-meta></front><body><sec><title>Introduction</title><p>Ancient genomes.</p></sec></body></article>';

  /** The `<article>` node the ordered parser makes of `xml`. */
  function articleNode(xml: string) {
    const nodes = new XMLParser(ORDERED_XML_PARSER_OPTIONS).parse(xml) as Record<string, unknown>[];
    const node = nodes.find((n) => 'article' in n);
    if (!node) throw new Error('fixture has no <article>');
    return node;
  }

  /** Both surfaces of one call: the one article's authors, and the rendered text. */
  async function call(input: Record<string, unknown>) {
    const result = await runToolContract(fetchFulltextTool, input);
    expect(result.isError).toBeFalsy();
    const structured = result.structuredContent as {
      articles: { authors?: Record<string, unknown>[]; viaSource?: string }[];
    };
    return {
      article: structured.articles[0],
      text: textBlocks(result.content as ContentBlock[])
        .map((block) => block.text)
        .join('\n'),
    };
  }

  const AUTHORS_BLOCK = '**Authors (2):**\n- Paige V. Demers\n- Edward W. Habeck IV\n';

  it('carries a JATS <suffix> on both surfaces on the PMC tier (PMC13052355)', async () => {
    mockEFetch.mockResolvedValue([{ 'pmc-articleset': [articleNode(JATS)] }]);
    const { article, text } = await call({ pmcids: ['PMC13052355'] });

    expect(article?.authors).toStrictEqual([
      { lastName: 'Demers', givenNames: 'Paige V.' },
      { lastName: 'Habeck', givenNames: 'Edward W.', suffix: 'IV' },
    ]);
    expect(text).toContain(AUTHORS_BLOCK);
  });

  it('carries it the same way on the Europe PMC tier', async () => {
    mockGetEpmcService.mockReturnValue({
      search: mockEpmcSearch,
      fullTextXml: mockEpmcFullTextXml,
      parseFullTextXml: mockEpmcParseFullTextXml,
    });
    mockIdConvert.mockResolvedValue([{ 'requested-id': '41790057', pmid: '41790057' }]);
    mockEFetchBy({ pubmedDois: {} });
    mockEpmcSearch.mockResolvedValue({
      hits: [
        {
          id: '41790057',
          source: 'MED',
          pmid: '41790057',
          pmcid: 'PMC13052355',
          ...openAccess('PMC13052355'),
        },
      ],
      hitCount: 1,
      cursorMark: '*',
    });
    mockEpmcFullTextXml.mockResolvedValue({
      kind: 'found',
      xml: JATS,
      epmcId: 'PMC13052355',
      source: 'MED',
    });
    mockEpmcParseFullTextXml.mockReturnValue(articleNode(JATS));
    const { article, text } = await call({ pmids: ['41790057'] });

    expect(article?.viaSource).toBe('europepmc');
    expect(article?.authors?.[1]).toStrictEqual({
      lastName: 'Habeck',
      givenNames: 'Edward W.',
      suffix: 'IV',
    });
    expect(text).toContain(AUTHORS_BLOCK);
  });
});

describe('fetchFulltextTool a collective author with a nested member list (issue #251)', () => {
  beforeEach(() => {
    mockEFetch.mockReset();
    mockIdConvert.mockReset();
    mockParsePmcArticle.mockReset();
    mockGetUnpaywallService.mockReset();
    mockGetEpmcService.mockReset();
    mockEpmcSearch.mockReset();
    mockEpmcFullTextXml.mockReset();
    mockEpmcParseFullTextXml.mockReset();
    mockGetUnpaywallService.mockReturnValue(undefined);
    mockGetEpmcService.mockReturnValue(undefined);
    mockParsePmcArticle.mockImplementation(realParsePmcArticle);
  });

  /** Members nested in the `<collab>`: enough that, read into the name, the record overruns the ceiling below. */
  const MEMBERS = Array.from(
    { length: 2_000 },
    (_, i) =>
      `<contrib contrib-type="author" id="au${i}"><name name-style="western"><surname>Member${i}</surname><given-names>Given</given-names></name></contrib>`,
  ).join('');

  /** PMC8084355's front matter shape — the collab, its nested members, the footnote marker after it — and a Discussion. */
  const JATS =
    '<article article-type="research-article"><front><article-meta>' +
    '<article-id pub-id-type="pmcid">PMC8084355</article-id>' +
    '<title-group><article-title>Tocilizumab in patients admitted to hospital with COVID-19 (RECOVERY)</article-title></title-group>' +
    `<contrib-group><contrib contrib-type="author"><collab>RECOVERY Collaborative Group<contrib-group>${MEMBERS}</contrib-group></collab>` +
    '<xref rid="fn1" ref-type="fn">†</xref></contrib></contrib-group>' +
    '</article-meta></front><body><sec><title>Discussion</title><p>Tocilizumab improved survival.</p></sec></body></article>';

  /** The `<article>` node the ordered parser makes of `xml`. */
  function articleNode(xml: string) {
    const nodes = new XMLParser(ORDERED_XML_PARSER_OPTIONS).parse(xml) as Record<string, unknown>[];
    const node = nodes.find((n) => 'article' in n);
    if (!node) throw new Error('fixture has no <article>');
    return node;
  }

  const INPUT = {
    sections: ['Discussion'],
    maxCharacters: 500,
    maxResponseCharacters: 15_000,
  };

  it('returns the article under the response ceiling, the collab named once and no member listed', async () => {
    mockEFetch.mockResolvedValue([{ 'pmc-articleset': [articleNode(JATS)] }]);
    const result = await runToolContract(fetchFulltextTool, { pmcids: ['PMC8084355'], ...INPUT });

    expect(result.isError).toBeFalsy();
    const structured = result.structuredContent as {
      articles: { authors?: Record<string, unknown>[] }[];
      deferred?: unknown;
      totalReturned: number;
    };
    expect(structured.totalReturned).toBe(1);
    expect(structured.deferred).toBeUndefined();
    expect(structured.articles[0]?.authors).toStrictEqual([
      { collectiveName: 'RECOVERY Collaborative Group' },
    ]);
    expect(JSON.stringify(structured.articles[0]).length).toBeLessThan(15_000);

    const text = textBlocks(result.content as ContentBlock[])
      .map((block) => block.text)
      .join('\n');
    expect(text).toContain('**Authors (1):**\n- RECOVERY Collaborative Group (collective)\n');
    expect(text).not.toContain('Member0');
    expect(text).not.toContain('†');
  });

  it('reads the same name on the Europe PMC tier', async () => {
    mockGetEpmcService.mockReturnValue({
      search: mockEpmcSearch,
      fullTextXml: mockEpmcFullTextXml,
      parseFullTextXml: mockEpmcParseFullTextXml,
    });
    mockIdConvert.mockResolvedValue([{ 'requested-id': '33933206', pmid: '33933206' }]);
    mockEFetchBy({ pubmedDois: {} });
    mockEpmcSearch.mockResolvedValue({
      hits: [
        {
          id: '33933206',
          source: 'MED',
          pmid: '33933206',
          pmcid: 'PMC8084355',
          ...openAccess('PMC8084355'),
        },
      ],
      hitCount: 1,
      cursorMark: '*',
    });
    mockEpmcFullTextXml.mockResolvedValue({
      kind: 'found',
      xml: JATS,
      epmcId: 'PMC8084355',
      source: 'MED',
    });
    mockEpmcParseFullTextXml.mockReturnValue(articleNode(JATS));
    const result = await runToolContract(fetchFulltextTool, { pmids: ['33933206'], ...INPUT });

    expect(result.isError).toBeFalsy();
    const structured = result.structuredContent as {
      articles: { authors?: Record<string, unknown>[]; viaSource?: string }[];
      deferred?: unknown;
    };
    expect(structured.deferred).toBeUndefined();
    expect(structured.articles[0]?.viaSource).toBe('europepmc');
    expect(structured.articles[0]?.authors).toStrictEqual([
      { collectiveName: 'RECOVERY Collaborative Group' },
    ]);
  });
});

describe('fetchFulltextTool license statements (issue #269)', () => {
  beforeEach(() => {
    mockEFetch.mockReset();
    mockIdConvert.mockReset();
    mockParsePmcArticle.mockReset();
    mockGetUnpaywallService.mockReset();
    mockGetEpmcService.mockReset();
    mockEpmcSearch.mockReset();
    mockEpmcFullTextXml.mockReset();
    mockEpmcParseFullTextXml.mockReset();
    mockGetUnpaywallService.mockReturnValue(undefined);
    mockGetEpmcService.mockReturnValue(undefined);
    mockParsePmcArticle.mockImplementation(realParsePmcArticle);
  });

  const XLINK = 'xmlns:xlink="http://www.w3.org/1999/xlink"';
  const ALI = 'xmlns:ali="http://www.niso.org/schemas/ali/1.0/"';
  const CC_BY_HTTPS = 'https://creativecommons.org/licenses/by/4.0/';
  const CC_BY_HTTP = 'http://creativecommons.org/licenses/by/4.0/';
  const CC_TEXT =
    'This is an open access article distributed under the terms of the Creative Commons Attribution Licence.';
  const GOV_TEXT =
    'The author(s) is/are employees of the US Government and therefore domestic copyright protection in USA does not apply to this work.';

  /** PMC6354903's permissions: a CC BY license under two URLs, then a text-only notice. */
  const TWO_LICENSES = `<permissions><copyright-statement>Copyright: © 2018 Yakubu A et al.</copyright-statement><license ${XLINK} xlink:href="${CC_BY_HTTP}"><ali:license_ref ${ALI}>${CC_BY_HTTPS}</ali:license_ref><license-p>${CC_TEXT}</license-p></license><license><license-p>${GOV_TEXT}</license-p></license></permissions>`;

  /** An article carrying `meta` in its article-meta, with a body long enough to budget. */
  const jats = (pmcid: string, meta: string) =>
    '<article article-type="research-article"><front><article-meta>' +
    `<article-id pub-id-type="pmcid">${pmcid}</article-id>` +
    '<title-group><article-title>A licensed article</article-title></title-group>' +
    `${meta}</article-meta></front><body><sec><title>Introduction</title><p>${'Body text. '.repeat(40)}</p></sec></body></article>`;

  /** The `<article>` node the ordered parser makes of `xml`. */
  function articleNode(xml: string) {
    const nodes = new XMLParser(ORDERED_XML_PARSER_OPTIONS).parse(xml) as Record<string, unknown>[];
    const node = nodes.find((n) => 'article' in n);
    if (!node) throw new Error('fixture has no <article>');
    return node;
  }

  const servePmc = (xml: string) =>
    mockEFetch.mockResolvedValue([{ 'pmc-articleset': [articleNode(xml)] }]);

  const textOf = (call: { content: ContentBlock[] }) =>
    textBlocks(call.content)
      .map((b) => b.text)
      .join('\n');

  it('returns every article-meta license on the PMC tier, in order, on both surfaces', async () => {
    servePmc(jats('PMC6354903', TWO_LICENSES));
    const call = await runToolContract(fetchFulltextTool, { pmcids: ['PMC6354903'] });

    const article = fetchFulltextTool.output.parse(call.structuredContent).articles[0];
    if (article?.source !== 'pmc') throw new Error('expected a pmc article');
    expect(article.viaSource).toBe('pmc');
    expect(article.licenses).toStrictEqual([
      { text: CC_TEXT, urls: [CC_BY_HTTP, CC_BY_HTTPS] },
      { text: GOV_TEXT },
    ]);
    const paragraphs = readCommonMark(textOf(call)).split('\n\n');
    expect(paragraphs).toContain(
      `⟨strong⟩License 1 of 2:⟨/strong⟩ ⟨a href=${CC_BY_HTTP}⟩${CC_BY_HTTP}⟨/a⟩, ⟨a href=${CC_BY_HTTPS}⟩${CC_BY_HTTPS}⟨/a⟩\n${CC_TEXT}`,
    );
    expect(paragraphs).toContain(`⟨strong⟩License 2 of 2:⟨/strong⟩\n${GOV_TEXT}`);
  });

  it('returns the license on the Europe PMC tier for an open-access preprint (PPR1325930)', async () => {
    const doi = '10.21203/rs.3.rs-11130366/v1';
    const xml = jats(
      '',
      `<permissions><license><ali:license_ref ${ALI}>${CC_BY_HTTPS}</ali:license_ref><license-p>This work is licensed under a <ext-link ${XLINK} ext-link-type="uri" xlink:href="${CC_BY_HTTPS}">CC BY 4.0 International license</ext-link>.</license-p></license></permissions>`,
    );
    mockGetEpmcService.mockReturnValue({
      search: mockEpmcSearch,
      fullTextXml: mockEpmcFullTextXml,
      parseFullTextXml: mockEpmcParseFullTextXml,
    });
    mockIdConvert.mockResolvedValue([
      { 'requested-id': doi, errmsg: 'Identifier not found in PMC' },
    ]);
    mockEpmcSearch.mockResolvedValue({
      hits: [{ id: 'PPR1325930', source: 'PPR', doi, ...openAccess('PPR1325930') }],
      hitCount: 1,
      cursorMark: '*',
    });
    mockEpmcFullTextXml.mockResolvedValue({
      kind: 'found',
      xml,
      epmcId: 'PPR1325930',
      source: 'PPR',
    });
    mockEpmcParseFullTextXml.mockReturnValue(articleNode(xml));
    const call = await runToolContract(fetchFulltextTool, { dois: [doi] });

    const article = fetchFulltextTool.output.parse(call.structuredContent).articles[0];
    if (article?.source !== 'pmc') throw new Error('expected a pmc article');
    expect(article).toMatchObject({ viaSource: 'europepmc', epmcId: 'PPR1325930' });
    expect(article.licenses).toStrictEqual([
      {
        text: 'This work is licensed under a CC BY 4.0 International license.',
        urls: [CC_BY_HTTPS],
      },
    ]);
    expect(readCommonMark(textOf(call)).split('\n\n')).toContain(
      `⟨strong⟩License:⟨/strong⟩ ⟨a href=${CC_BY_HTTPS}⟩${CC_BY_HTTPS}⟨/a⟩\nThis work is licensed under a CC BY 4.0 International license.`,
    );
  });

  it('carries no licenses field and renders no license line for an article that deposits none', async () => {
    servePmc(
      jats('PMC7', '<permissions><copyright-statement>© 2024</copyright-statement></permissions>'),
    );
    const call = await runToolContract(fetchFulltextTool, { pmcids: ['PMC7'] });

    const article = fetchFulltextTool.output.parse(call.structuredContent).articles[0];
    expect(article && 'licenses' in article).toBe(false);
    // No license line in any spelling: bold or plain, numbered or not.
    expect(textOf(call)).not.toMatch(/License/);
  });

  it('keeps a paragraph break, escapes the text, and links only http(s) URLs in content[]', async () => {
    servePmc(
      jats(
        'PMC8',
        `<permissions><license ${XLINK} xlink:href="https://example.org/licence_(v2)"><ali:license_ref ${ALI}>see licence.txt</ali:license_ref><license-p>Reuse *with* &lt;b&gt;credit&lt;/b&gt;.</license-p><license-p>1. Second paragraph.</license-p></license></permissions>`,
      ),
    );
    const call = await runToolContract(fetchFulltextTool, { pmcids: ['PMC8'] });

    const article = fetchFulltextTool.output.parse(call.structuredContent).articles[0];
    if (article?.source !== 'pmc') throw new Error('expected a pmc article');
    expect(article.licenses).toStrictEqual([
      {
        text: 'Reuse *with* <b>credit</b>.\n\n1. Second paragraph.',
        urls: ['https://example.org/licence_(v2)', 'see licence.txt'],
      },
    ]);
    const paragraphs = readCommonMark(textOf(call)).split('\n\n');
    expect(paragraphs).toContain(
      '⟨strong⟩License:⟨/strong⟩ ⟨a href=https://example.org/licence_(v2)⟩https://example.org/licence_(v2)⟨/a⟩, see licence.txt\nReuse *with* <b>credit</b>.',
    );
    expect(paragraphs).toContain('1. Second paragraph.');
  });

  it('counts licenses toward maxResponseCharacters but never toward maxCharacters', async () => {
    servePmc(jats('PMC6354903', TWO_LICENSES));
    const full = await runToolContract(fetchFulltextTool, { pmcids: ['PMC6354903'] });
    const article = fetchFulltextTool.output.parse(full.structuredContent).articles[0];
    if (article?.source !== 'pmc') throw new Error('expected a pmc article');
    const recordCharacters = JSON.stringify(article).length;
    const { licenses: _, ...unlicensed } = article;

    const deferred = await runToolContract(fetchFulltextTool, {
      pmcids: ['PMC6354903'],
      maxResponseCharacters: JSON.stringify(unlicensed).length,
    });
    expect(fetchFulltextTool.output.parse(deferred.structuredContent).deferred).toMatchObject({
      ids: ['PMC6354903'],
      nextDeferredCharacters: recordCharacters,
    });

    const budgeted = await runToolContract(fetchFulltextTool, {
      pmcids: ['PMC6354903'],
      maxCharacters: 100,
    });
    servePmc(jats('PMC6354903', ''));
    const budgetedUnlicensed = await runToolContract(fetchFulltextTool, {
      pmcids: ['PMC6354903'],
      maxCharacters: 100,
    });
    const truncationOf = (call: { structuredContent?: unknown }) =>
      fetchFulltextTool.output.parse(call.structuredContent).truncation;
    expect(truncationOf(budgeted)).toBeDefined();
    expect(truncationOf(budgeted)).toStrictEqual(truncationOf(budgetedUnlicensed));
  });
});

describe('fetchFulltextTool deposit notices (issue #337)', () => {
  beforeEach(() => {
    mockEFetch.mockReset();
    mockIdConvert.mockReset();
    mockParsePmcArticle.mockReset();
    mockGetUnpaywallService.mockReset();
    mockGetEpmcService.mockReset();
    mockGetUnpaywallService.mockReturnValue(undefined);
    mockGetEpmcService.mockReturnValue(undefined);
    mockParsePmcArticle.mockImplementation(realParsePmcArticle);
  });

  const XLINK = 'xmlns:xlink="http://www.w3.org/1999/xlink"';
  const RETRACTION_TITLE = 'Retraction Note: MicroRNA-582–3p negatively *regulates* [AML]';
  /** PMC6894134's retraction link, its title given Markdown delimiters. */
  const RETRACTION = `<related-article ${XLINK} related-article-type="retraction-forward" ext-link-type="pmc" xlink:href="PMC12008909"><article-title>${RETRACTION_TITLE}</article-title><pub-id pub-id-type="doi">10.1186/s11658-025-00729-3</pub-id><pub-id pub-id-type="pmcid">PMC12008909</pub-id><pub-id pub-id-type="pmid">40251503</pub-id></related-article>`;
  /** Europe PMC's prose form of an expression-of-concern link (PMC4494595). */
  const EOC_PROSE = `<related-article related-article-type="expression-of-concern"><bold>An expression of concern has been published for this article.</bold> See <ext-link ${XLINK} ext-link-type="pmcid" xlink:href="PMC12339168">Int J Mol Med. 2025;56(4):159</ext-link>.</related-article>`;

  const jats = (
    meta: string,
    contrib = '<contrib-group><contrib contrib-type="author"><name><surname>Wang</surname><given-names>L</given-names></name></contrib></contrib-group>',
  ) =>
    '<article article-type="letter"><front><article-meta><article-id pub-id-type="pmcid">PMC6894134</article-id>' +
    `<title-group><article-title>MicroRNA-582-3p in AML</article-title></title-group>${contrib}${meta}</article-meta></front>` +
    '<body><sec><title>Introduction</title><p>Body text.</p></sec></body></article>';

  function articleNode(xml: string) {
    const nodes = new XMLParser(ORDERED_XML_PARSER_OPTIONS).parse(xml) as Record<string, unknown>[];
    const node = nodes.find((n) => 'article' in n);
    if (!node) throw new Error('fixture has no <article>');
    return node;
  }
  const servePmc = (xml: string) =>
    mockEFetch.mockResolvedValue([{ 'pmc-articleset': [articleNode(xml)] }]);
  const textOf = (call: { content: ContentBlock[] }) =>
    textBlocks(call.content)
      .map((b) => b.text)
      .join('\n');

  it('returns a retraction link on both surfaces, its banner ahead of the author list', async () => {
    servePmc(jats(RETRACTION));
    const call = await runToolContract(fetchFulltextTool, { pmcids: ['PMC6894134'] });

    const article = fetchFulltextTool.output.parse(call.structuredContent).articles[0];
    if (article?.source !== 'pmc') throw new Error('expected a pmc article');
    expect(article.notices).toStrictEqual([
      {
        type: 'retraction-forward',
        title: RETRACTION_TITLE,
        doi: '10.1186/s11658-025-00729-3',
        pmcId: 'PMC12008909',
        pmid: '40251503',
      },
    ]);
    const text = textOf(call);
    expect(text).toContain(
      "**Source:** PMC (structured JATS)\n\n**Retracted:** The article's own JATS deposit links a retraction notice to this article.\n" +
        '- **retraction-forward:** Retraction Note: MicroRNA-582–3p negatively \\*regulates\\* \\[AML\\] — PMCID PMC12008909 — PMID 40251503 — DOI 10.1186/s11658-025-00729-3\n\n**Authors (1):**',
    );
    expect(readCommonMark(text)).toContain(
      '⟨strong⟩retraction-forward:⟨/strong⟩ Retraction Note: MicroRNA-582–3p negatively *regulates* [AML] — PMCID PMC12008909',
    );
  });

  it('opens a list with no retraction on Notices, and separates the identifier paragraph after it', async () => {
    servePmc(jats(EOC_PROSE, ''));
    const call = await runToolContract(fetchFulltextTool, { pmcids: ['PMC6894134'] });

    const article = fetchFulltextTool.output.parse(call.structuredContent).articles[0];
    if (article?.source !== 'pmc') throw new Error('expected a pmc article');
    expect(article.notices).toStrictEqual([
      { type: 'expression-of-concern', pmcId: 'PMC12339168' },
    ]);
    const text = textOf(call);
    expect(text).toContain(
      '**Notices:**\n- **expression-of-concern:** PMCID PMC12339168\n\n**Type:** letter',
    );
    expect(text).not.toContain('**Retracted:**');
  });

  it('leaves an article with no qualifying link byte-identical to one with no link at all', async () => {
    servePmc(jats(''));
    const bare = await runToolContract(fetchFulltextTool, { pmcids: ['PMC6894134'] });
    servePmc(
      jats(
        `<related-article ${XLINK} related-article-type="corrected-article" ext-link-type="pmc" xlink:href="PMC1"><article-title>Original</article-title></related-article>`,
      ),
    );
    const backward = await runToolContract(fetchFulltextTool, { pmcids: ['PMC6894134'] });

    expect(backward.structuredContent).toStrictEqual(bare.structuredContent);
    expect(textOf(backward)).toBe(textOf(bare));
    expect(textOf(bare)).not.toMatch(/\*\*(Notices|Retracted):\*\*/);
    const article = fetchFulltextTool.output.parse(bare.structuredContent).articles[0];
    expect(article && 'notices' in article).toBe(false);
  });
});

describe('fetchFulltextTool sections past maxSections (issue #268)', () => {
  beforeEach(() => {
    mockEFetch.mockReset();
    mockIdConvert.mockReset();
    mockParsePmcArticle.mockReset();
    mockGetUnpaywallService.mockReset();
    mockGetEpmcService.mockReset();
    mockEpmcSearch.mockReset();
    mockEpmcFullTextXml.mockReset();
    mockEpmcParseFullTextXml.mockReset();
    mockGetUnpaywallService.mockReturnValue(undefined);
    mockGetEpmcService.mockReturnValue(undefined);
    mockParsePmcArticle.mockImplementation(realParsePmcArticle);
  });

  /** A three-section article, small enough to sit under a response ceiling beside it. */
  const PMC1 = pmcArticleNode(
    '<article><front><article-meta><article-id pub-id-type="pmcid">PMC1</article-id>' +
      '<title-group><article-title>Short record</article-title></title-group></article-meta></front>' +
      '<body><sec><title>Background</title><p>Why.</p></sec><sec><title>Methods</title><p>How.</p></sec>' +
      '<sec><title>Results</title><p>What.</p></sec></body></article>',
  );

  const BODY_TITLES = [
    '1. Introduction',
    '2. Methodology',
    '3. Results',
    '4. Exploring FPs, FNs, and TNs',
    '5. Discussion',
    '6. Conclusions',
  ];
  const BACK_TITLES = [
    'Acknowledgments',
    'Footnotes',
    'Author Contributions',
    'Institutional Review Board Statement',
    'Informed Consent Statement',
    'Data Availability Statement',
    'Conflicts of Interest',
    'Abbreviations',
    'Funding Statement',
  ];
  const ALL_TITLES = [...BODY_TITLES, ...BACK_TITLES];

  const servePmc = (...articles: Record<string, unknown>[]) =>
    mockEFetch.mockResolvedValue([{ 'pmc-articleset': articles }]);

  /** PMC misses PMID 37629222; Europe PMC finds it open access and serves the fixture. */
  function serveEpmc() {
    mockGetEpmcService.mockReturnValue({
      search: mockEpmcSearch,
      fullTextXml: mockEpmcFullTextXml,
      parseFullTextXml: mockEpmcParseFullTextXml,
    });
    mockIdConvert.mockResolvedValue([{ 'requested-id': '37629222', pmid: '37629222' }]);
    mockEpmcSearch.mockResolvedValue({
      hits: [
        {
          id: '37629222',
          source: 'MED',
          pmid: '37629222',
          pmcid: 'PMC10455816',
          ...openAccess('PMC10455816'),
        },
      ],
      hitCount: 1,
      cursorMark: '*',
    });
    mockEpmcFullTextXml.mockResolvedValue({
      kind: 'found',
      xml: '<article/>',
      epmcId: 'PMC10455816',
      source: 'MED',
    });
    mockEpmcParseFullTextXml.mockReturnValue(PMC10455816_NODE);
  }

  async function call(input: Record<string, unknown>) {
    const result = await runToolContract(fetchFulltextTool, input);
    expect(result.isError).toBeFalsy();
    const out = fetchFulltextTool.output
      .extend({ notice: z.string().optional(), truncated: z.boolean().optional() })
      .parse(result.structuredContent);
    const text = textBlocks(result.content as ContentBlock[])
      .map((block) => block.text)
      .join('\n');
    return { result, out, text };
  }

  const titlesOf = (out: Awaited<ReturnType<typeof call>>['out']) =>
    out.articles.map((a) => (a.source === 'pmc' ? a.sections.map((s) => s.title) : []));

  /** The rendered `sectionCap` block: its headline through the last omitted heading. */
  const capBlock = (text: string): string | undefined => {
    const start = text.indexOf('**Section cap');
    if (start === -1) return;
    const end = text.indexOf('\n\n', start);
    return end === -1 ? text.slice(start) : text.slice(start, end);
  };

  it('returns the response byte-identical without maxSections and under a cap that drops nothing', async () => {
    // Characterization: a cap at or above the article's top-level count is invisible.
    servePmc(PMC10455816_NODE);
    const uncapped = await runToolContract(fetchFulltextTool, { pmcids: ['PMC10455816'] });
    const atCount = await runToolContract(fetchFulltextTool, {
      pmcids: ['PMC10455816'],
      maxSections: ALL_TITLES.length,
    });
    const above = await runToolContract(fetchFulltextTool, {
      pmcids: ['PMC10455816'],
      maxSections: 50,
    });

    expect(atCount).toStrictEqual(uncapped);
    expect(above).toStrictEqual(uncapped);
    const structured = uncapped.structuredContent as Record<string, unknown>;
    expect(Object.keys(structured).sort()).toEqual(['articles', 'totalReturned']);
  });

  it('lists the top-level sections a cap of 1 left out, in order, on both surfaces', async () => {
    servePmc(PMC10455816_NODE);
    const { out, text } = await call({ pmcids: ['PMC10455816'], maxSections: 1 });

    expect(titlesOf(out)).toEqual([['1. Introduction']]);
    expect(out.sectionCap).toStrictEqual({
      maxSections: 1,
      articles: [
        { id: 'PMC10455816', omittedSections: ALL_TITLES.slice(1).map((title) => ({ title })) },
      ],
    });
    expect(out.truncated).toBe(true);
    expect(out.truncation).toBeUndefined();
    expect(out.notice).toBe(
      '`maxSections` (1) kept the first 1 of 15 top-level sections of PMC10455816 and left out 14: 2. Methodology, 3. Results, 4. Exploring FPs, FNs, and TNs, 5. Discussion, 6. Conclusions, Acknowledgments, Footnotes, Author Contributions, Institutional Review Board Statement, Informed Consent Statement, Data Availability Statement, Conflicts of Interest, Abbreviations, Funding Statement. Re-call with `sections` set to the titles you need, or with a larger `maxSections`, to retrieve them; `sectionCap` lists them per article.',
    );

    const block = capBlock(text);
    expect(block).toBe(
      [
        '**Section cap (maxSections 1):** 14 top-level section(s) left out across 1 article(s)',
        '- PMC10455816: first 1 of 15 top-level sections kept; left out:',
        '  - 2\\. Methodology',
        '  - 3\\. Results',
        '  - 4\\. Exploring FPs, FNs, and TNs',
        '  - 5\\. Discussion',
        '  - 6\\. Conclusions',
        ...BACK_TITLES.map((title) => `  - ${title}`),
      ].join('\n'),
    );
    // Each heading reads back as the body writes it, not as a nested ordered list
    // (which would start at its number: `⟨ordered_list_open start=2⟩`).
    const readBack = readCommonMark(block ?? '');
    expect(readBack).not.toContain('⟨ordered_list_open');
    for (const title of ALL_TITLES.slice(1)) expect(readBack).toContain(title);
    expect(readCommonMark(text).split('\n\n')).toContain('1. Introduction');
  });

  it('counts the cut after the sections filter: a filtered-out section is never listed', async () => {
    servePmc(PMC10455816_NODE);
    const { out } = await call({
      pmcids: ['PMC10455816'],
      sections: ['Statement'],
      maxSections: 1,
    });

    expect(titlesOf(out)).toEqual([['Institutional Review Board Statement']]);
    expect(out.sectionCap?.articles).toStrictEqual([
      {
        id: 'PMC10455816',
        omittedSections: [
          { title: 'Informed Consent Statement' },
          { title: 'Data Availability Statement' },
          { title: 'Funding Statement' },
        ],
      },
    ]);
  });

  it('keeps truncation over the kept sections and sectionCap over the cut ones, with no heading in both', async () => {
    servePmc(PMC10455816_NODE);
    const { out, text } = await call({
      pmcids: ['PMC10455816'],
      maxSections: 2,
      maxCharacters: 300,
    });

    const ledger = out.truncation?.articles[0]?.sections?.map((s) => s.title);
    expect(ledger).toEqual(['1. Introduction', '2. Methodology']);
    const omitted = out.sectionCap?.articles[0]?.omittedSections.map((s) => s.title);
    expect(omitted).toEqual(ALL_TITLES.slice(2));
    expect(omitted?.filter((t) => ledger?.includes(t))).toEqual([]);
    expect(out.truncated).toBe(true);
    // Both notices, the budget's first.
    expect(out.notice).toMatch(
      /^Full text was shortened .* to retrieve more\. `maxSections` \(2\) kept the first 2 of 15 top-level sections of PMC10455816 and left out 13: /,
    );
    const truncatedAt = text.indexOf('**Truncated');
    expect(truncatedAt).toBeGreaterThanOrEqual(0);
    expect(text.indexOf('**Section cap')).toBeGreaterThan(truncatedAt);
  });

  it('discloses a Europe PMC-served article the same way', async () => {
    serveEpmc();
    const { out, text } = await call({ pmids: ['37629222'], maxSections: 14 });

    const article = out.articles[0];
    expect(article?.source === 'pmc' && article.viaSource).toBe('europepmc');
    expect(out.sectionCap).toStrictEqual({
      maxSections: 14,
      articles: [{ id: 'PMC10455816', omittedSections: [{ title: 'Funding Statement' }] }],
    });
    expect(out.truncated).toBe(true);
    expect(capBlock(text)).toBe(
      [
        '**Section cap (maxSections 14):** 1 top-level section(s) left out across 1 article(s)',
        '- PMC10455816: first 14 of 15 top-level sections kept; left out:',
        '  - Funding Statement',
      ].join('\n'),
    );
  });

  it('adds no Europe PMC entry, notice, or truncated flag under a cap that drops nothing', async () => {
    serveEpmc();
    const capped = await runToolContract(fetchFulltextTool, {
      pmids: ['37629222'],
      maxSections: ALL_TITLES.length,
    });
    serveEpmc();
    const uncapped = await runToolContract(fetchFulltextTool, { pmids: ['37629222'] });
    expect(capped).toStrictEqual(uncapped);
  });

  it('lists every capped article in routing order and takes a deferred article out with it', async () => {
    servePmc(PMC10455816_NODE, PMC1);
    const both = await call({ pmcids: ['PMC1', 'PMC10455816'], maxSections: 1 });
    expect(both.out.sectionCap?.articles.map((a) => a.id)).toEqual(['PMC1', 'PMC10455816']);
    expect(both.out.sectionCap?.articles[0]?.omittedSections).toStrictEqual([
      { title: 'Methods' },
      { title: 'Results' },
    ]);
    expect(capBlock(both.text)).toMatch(
      /^\*\*Section cap \(maxSections 1\):\*\* 16 top-level section\(s\) left out across 2 article\(s\)\n- PMC1: first 1 of 3 top-level sections kept; left out:\n {2}- Methods\n {2}- Results\n- PMC10455816: first 1 of 15 /,
    );
    expect(both.out.notice).toContain(
      '`maxSections` (1) kept the first 1 of 3 top-level sections of PMC1 and left out 2: Methods, Results; the first 1 of 15 top-level sections of PMC10455816 and left out 14: 2. Methodology,',
    );

    const firstSize = JSON.stringify(both.out.articles[0]).length;
    const deferred = await call({
      pmcids: ['PMC1', 'PMC10455816'],
      maxSections: 1,
      maxResponseCharacters: firstSize,
    });
    expect(deferred.out.deferred?.ids).toEqual(['PMC10455816']);
    expect(deferred.out.sectionCap).toStrictEqual({
      maxSections: 1,
      articles: [{ id: 'PMC1', omittedSections: [{ title: 'Methods' }, { title: 'Results' }] }],
    });
    expect(deferred.out.notice).toContain(
      '`maxSections` (1) kept the first 1 of 3 top-level sections of PMC1 and left out 2: Methods, Results. Re-call',
    );
    expect(deferred.out.notice).not.toContain('PMC10455816 and left out');
    expect(capBlock(deferred.text)).toBe(
      [
        '**Section cap (maxSections 1):** 2 top-level section(s) left out across 1 article(s)',
        '- PMC1: first 1 of 3 top-level sections kept; left out:',
        '  - Methods',
        '  - Results',
      ].join('\n'),
    );
  });

  it('drops sectionCap entirely when its only capped article is deferred', async () => {
    servePmc(PMC10455816_NODE, PMC1);
    const sized = await call({ pmcids: ['PMC1', 'PMC10455816'], maxSections: 3 });
    expect(sized.out.sectionCap?.articles.map((a) => a.id)).toEqual(['PMC10455816']);

    const deferred = await call({
      pmcids: ['PMC1', 'PMC10455816'],
      maxSections: 3,
      maxResponseCharacters: JSON.stringify(sized.out.articles[0]).length,
    });
    expect(deferred.out.deferred?.ids).toEqual(['PMC10455816']);
    expect(deferred.out.sectionCap).toBeUndefined();
    expect(deferred.out.notice).not.toContain('`maxSections`');
    expect(capBlock(deferred.text)).toBeUndefined();
  });

  it('names untitled and labelled sections as the body headings do, escaped', async () => {
    mockParsePmcArticle.mockReturnValue({
      pmcId: 'PMC2',
      pmcUrl: 'https://pmc.ncbi.nlm.nih.gov/articles/PMC2/',
      title: 'Unusual headings',
      sections: [
        { title: 'Kept', text: 'Kept text.' },
        { text: 'An untitled opening block.' },
        { label: 'S1', text: 'Label-only narrative.' },
        { label: '3', title: '*Results* [raw]', text: 'Results text.' },
      ],
    });
    servePmc({ article: [] });
    const { out, text } = await call({ pmcids: ['PMC2'], maxSections: 1 });

    expect(out.sectionCap?.articles[0]?.omittedSections).toStrictEqual([
      {},
      { label: 'S1' },
      { label: '3', title: '*Results* [raw]' },
    ]);
    expect(capBlock(text)).toBe(
      [
        '**Section cap (maxSections 1):** 3 top-level section(s) left out across 1 article(s)',
        '- PMC2: first 1 of 4 top-level sections kept; left out:',
        '  - untitled section',
        '  - S1',
        '  - 3 \\*Results\\* \\[raw\\]',
      ].join('\n'),
    );
    expect(out.notice).toContain('left out 3: untitled section, S1, *Results* [raw].');
  });

  it('describes sectionCap as an envelope field the response ceiling does not count', () => {
    const schema = z.toJSONSchema(fetchFulltextTool.input) as {
      properties: Record<string, { description?: string }>;
    };
    expect(schema.properties.maxSections?.description).toContain('`sectionCap`');
    expect(schema.properties.maxResponseCharacters?.description).toContain('`sectionCap`');
  });
});

describe('fetchFulltextTool values sharing a paragraph (issue #261)', () => {
  type FulltextOutput = Parameters<NonNullable<typeof fetchFulltextTool.format>>[0];
  const render = (result: FulltextOutput) =>
    textBlocks(fetchFulltextTool.format!(result))[0]?.text ?? '';
  const paragraphs = (result: FulltextOutput) => readCommonMark(render(result)).split('\n\n');

  /** One lone delimiter in each of several values that share a paragraph. */
  const pmcArticle: FulltextOutput['articles'][number] = {
    source: 'pmc',
    viaSource: 'pmc',
    pmcId: 'PMC1',
    pmcUrl: 'https://pmc.ncbi.nlm.nih.gov/articles/PMC1/',
    pmid: '1',
    pubmedUrl: 'https://pubmed.ncbi.nlm.nih.gov/1/',
    title: 'HLA-B*57:01 carriers',
    journal: {
      title: 'J Allergy*',
      volume: '12*',
      issue: '3',
      pages: '_12',
      elocationId: 'e1`',
      issn: '1234`',
    },
    articleType: 'HLA-B*57',
    publicationDate: { year: '2024' },
    doi: '10.1/x_',
    licenses: [{ urls: ['https://x.org/a`b'], text: 'Use it ` freely.' }],
    sections: [{ title: 'Body', text: 'Body.' }],
    tables: [
      {
        label: 'Table 1',
        caption: 'Doses',
        sectionTitle: 'Results*',
        id: 'T_',
        rows: [
          ['a', 'b'],
          ['1', '2'],
        ],
        headerRowCount: 1,
      },
    ],
    assets: [
      {
        assetType: 'figure',
        label: 'Fig 1',
        caption: 'Cap',
        sectionTitle: 'Methods*',
        id: 'F1',
        href: 'f1.jpg*',
      },
    ],
    references: [{ label: '1*', citation: 'Smith J*. Title.' }],
  };

  /** No journal line: the meta lines follow the affiliation list directly. */
  const noJournalArticle: FulltextOutput['articles'][number] = {
    source: 'pmc',
    viaSource: 'europepmc',
    pmcId: 'PMC2',
    epmcId: 'PPR2',
    epmcSource: 'P*R*',
    title: 'Second',
    affiliations: ['Univ A*'],
    articleType: 'Review*',
    doi: '10.1/b*',
    sections: [],
  };

  const result: FulltextOutput = {
    articles: [pmcArticle, noJournalArticle],
    totalReturned: 2,
    unavailable: [
      {
        id: '10.1/a*b',
        idType: 'doi',
        reason: 'no-oa',
        triedTiers: [{ tier: 'unpaywall', outcome: 'no-oa', detail: 'Copy*' }],
      },
    ],
    truncation: {
      mode: 'truncate',
      maxCharacters: 5,
      originalCharacters: 50,
      returnedCharacters: 5,
      omittedSections: 0,
      omittedTables: 1,
      articles: [
        {
          id: '10.1/a*b',
          source: 'pmc',
          originalCharacters: 50,
          returnedCharacters: 5,
          omittedTables: 1,
          omittedTableNames: ['Table 1*'],
          sections: [
            {
              title: '1. Introduction',
              originalCharacters: 10,
              returnedCharacters: 0,
              truncated: true,
            },
          ],
        },
      ],
    },
  };

  it('renders every character of the journal and identifier lines, and leaves structuredContent alone', () => {
    const snapshot = JSON.stringify(result);
    expect(paragraphs(result)).toContain(
      [
        '⟨strong⟩Journal:⟨/strong⟩ J Allergy*, ⟨strong⟩12*⟨/strong⟩(3), _12, e1`, ISSN 1234`',
        '⟨strong⟩Type:⟨/strong⟩ HLA-B*57',
        '⟨strong⟩Published:⟨/strong⟩ 2024',
        '⟨strong⟩PMCID:⟨/strong⟩ PMC1',
        '⟨strong⟩PMID:⟨/strong⟩ 1',
        '⟨strong⟩DOI:⟨/strong⟩ 10.1/x_',
        '⟨strong⟩PMC:⟨/strong⟩ ⟨a href=https://pmc.ncbi.nlm.nih.gov/articles/PMC1/⟩https://pmc.ncbi.nlm.nih.gov/articles/PMC1/⟨/a⟩',
        '⟨strong⟩PubMed:⟨/strong⟩ ⟨a href=https://pubmed.ncbi.nlm.nih.gov/1/⟩https://pubmed.ncbi.nlm.nih.gov/1/⟨/a⟩',
      ].join('\n'),
    );
    expect(JSON.stringify(result)).toBe(snapshot);
  });

  it('keeps the per-value test in a heading, where a lone delimiter stays raw', () => {
    expect(render(result).split('\n')).toContain('### HLA-B*57:01 carriers');
  });

  it('opens the meta lines in a paragraph of their own when no journal line precedes them', () => {
    const text = render(result);
    expect(text).toContain('- Univ A*\n\n**Type:** Review\\*');
    const read = paragraphs(result);
    expect(read).toContain('Univ A*');
    expect(read).toContain(
      [
        '⟨strong⟩Type:⟨/strong⟩ Review*',
        '⟨strong⟩PMCID:⟨/strong⟩ PMC2',
        '⟨strong⟩EPMC ID:⟨/strong⟩ PPR2 (P*R*)',
        '⟨strong⟩DOI:⟨/strong⟩ 10.1/b*',
      ].join('\n'),
    );
    expect(read).toContain('⟨strong⟩Source:⟨/strong⟩ Europe PMC (structured JATS, source: P*R*)');
  });

  it('renders every character of the table and asset meta lines inside their italics', () => {
    const read = paragraphs(result);
    expect(read).toContain('⟨em⟩Section: Results* · id: T_ · header rows: 1⟨/em⟩');
    expect(read).toContain('⟨em⟩figure · Section: Methods* · id: F1 · file: f1.jpg*⟨/em⟩');
  });

  it('renders every character of a tagged reference and of a license URL and its text', () => {
    const read = paragraphs(result);
    expect(read).toContain('[1*] Smith J*. Title.');
    expect(read).toContain(
      '⟨strong⟩License:⟨/strong⟩ ⟨a href=https://x.org/a%60b⟩https://x.org/a`b⟨/a⟩\nUse it ` freely.',
    );
  });

  it('renders every character of an unavailable entry and its chain', () => {
    expect(paragraphs(result)).toContain('[doi] 10.1/a*b — no-oa\nchain: unpaywall:no-oa (Copy*)');
  });

  it('renders every character of the truncation ledger, and a numbered section title as text', () => {
    const read = paragraphs(result);
    expect(read).toContain(
      '10.1/a*b (pmc): 5 of 50 characters, 1 table(s) dropped whole: Table 1*',
    );
    expect(read).toContain('1. Introduction — 0 of 10 characters (truncated: true) — dropped');
    expect(read).not.toContain('⟨ordered_list_open');
    expect(render(result)).toContain(
      '  - 1\\. Introduction — 0 of 10 characters (truncated: true) — dropped',
    );
  });

  describe('an Unpaywall article', () => {
    const unpaywall = (sourceUrl: string): FulltextOutput => ({
      articles: [
        {
          source: 'unpaywall',
          viaSource: 'unpaywall',
          contentFormat: 'html-markdown',
          doi: '10.1/u_',
          sourceUrl,
          title: 'T',
          journalName: 'J Allergy*',
          license: 'cc*',
          hostType: 'repository',
          version: 'v1',
          content: 'Body',
        },
      ],
      totalReturned: 1,
    });

    it('renders every character of its meta lines, an OA URL holding a delimiter as an autolink', () => {
      expect(paragraphs(unpaywall('https://web.archive.org/web/2020*/x.pdf'))).toContain(
        [
          '⟨strong⟩Source:⟨/strong⟩ Unpaywall (HTML → Markdown, best-effort)',
          '⟨strong⟩Journal:⟨/strong⟩ J Allergy*',
          '⟨strong⟩DOI:⟨/strong⟩ 10.1/u_',
          '⟨strong⟩OA Copy:⟨/strong⟩ ⟨a href=https://web.archive.org/web/2020*/x.pdf⟩https://web.archive.org/web/2020*/x.pdf⟨/a⟩',
          '⟨strong⟩License:⟨/strong⟩ cc*',
          '⟨strong⟩Host Type:⟨/strong⟩ repository',
          '⟨strong⟩Version:⟨/strong⟩ v1',
        ].join('\n'),
      );
    });

    it('renders an OA URL with no delimiter as an autolink too, never as plain text (issue #307)', () => {
      expect(render(unpaywall('https://repo.example.org/paper_1.pdf'))).toContain(
        '**OA Copy:** <https://repo.example.org/paper_1.pdf>\n',
      );
    });
  });
});

describe('fetchFulltextTool article links (issue #307)', () => {
  beforeEach(() => {
    for (const mock of [
      mockEFetch,
      mockIdConvert,
      mockParsePmcArticle,
      mockGetUnpaywallService,
      mockUnpaywallResolve,
      mockUnpaywallFetchContent,
      mockGetEpmcService,
      mockHtmlExtract,
    ]) {
      mock.mockReset();
    }
    mockGetUnpaywallService.mockReturnValue(undefined);
    mockGetEpmcService.mockReturnValue(undefined);
  });

  type FulltextOutput = Parameters<NonNullable<typeof fetchFulltextTool.format>>[0];

  /** The CommonMark reading of `**label:** <url>`, for a URL structuredContent must carry. */
  const link = (label: string, url: string | undefined) => {
    if (url === undefined) throw new Error(`structuredContent carries no ${label} URL`);
    return `⟨strong⟩${label}:⟨/strong⟩ ⟨a href=${url}⟩${url}⟨/a⟩`;
  };

  const call = async (input: Record<string, unknown>) => {
    const result = await runToolContract(fetchFulltextTool, input);
    const { articles } = result.structuredContent as FulltextOutput;
    const text = textBlocks(result.content as ContentBlock[])
      .map((b) => b.text)
      .join('\n');
    return { articles, read: readCommonMark(text) };
  };

  /** PMC10455816 through the real JATS parser, as the corpus captured it. */
  const callPmc = () => {
    mockParsePmcArticle.mockImplementation(realParsePmcArticle);
    mockEFetch.mockResolvedValue([{ 'pmc-articleset': [PMC10455816_NODE] }]);
    return call({ pmcids: ['PMC10455816'] });
  };

  /** An OA URL with no Markdown delimiter in it, the kind once left as plain text. */
  const OA_URL = 'https://repo.example.org/paper_1.pdf';

  /** PMID 42 with no PMC copy, served from the Unpaywall OA location. */
  const callUnpaywall = () => {
    mockGetUnpaywallService.mockReturnValue({
      resolve: mockUnpaywallResolve,
      fetchContent: mockUnpaywallFetchContent,
    });
    mockIdConvert.mockResolvedValue([{ 'requested-id': '42', pmid: '42' }]);
    mockEFetchBy({ pubmedDois: { '42': '10.1000/example' } });
    mockUnpaywallResolve.mockResolvedValue({
      kind: 'found',
      location: { url: OA_URL, host_type: 'repository', license: 'cc-by', version: 'v1' },
    });
    mockUnpaywallFetchContent.mockResolvedValue({
      kind: 'html',
      fetchedUrl: OA_URL,
      body: '<html><body><article>Main body</article></body></html>',
    });
    mockHtmlExtract.mockResolvedValue({ title: 'A Paper', content: 'Main body', wordCount: 2 });
    return call({ pmids: ['42'] });
  };

  it('carries the PMC and PubMed URLs of a PMC article in structuredContent as plain URLs', async () => {
    const { articles } = await callPmc();

    expect(articles).toHaveLength(1);
    expect(articles[0]).toMatchObject({
      source: 'pmc',
      pmcUrl: 'https://pmc.ncbi.nlm.nih.gov/articles/PMC10455816/',
      pubmedUrl: 'https://pubmed.ncbi.nlm.nih.gov/37629222/',
    });
  });

  it('carries the PubMed and OA copy URLs of an Unpaywall article in structuredContent as plain URLs', async () => {
    const { articles } = await callUnpaywall();

    expect(articles).toHaveLength(1);
    expect(articles[0]).toMatchObject({
      source: 'unpaywall',
      pubmedUrl: 'https://pubmed.ncbi.nlm.nih.gov/42/',
      sourceUrl: OA_URL,
    });
  });

  it('renders the PMC and PubMed URLs of a PMC article as CommonMark links to those URLs', async () => {
    const { articles, read } = await callPmc();
    const [article] = articles;
    if (article?.source !== 'pmc') throw new Error('expected a PMC article');

    expect(read).toContain(
      [link('PMC', article.pmcUrl), link('PubMed', article.pubmedUrl)].join('\n'),
    );
    // No label is followed by a URL a reader sees as plain text.
    expect(read).not.toMatch(/⟨\/strong⟩ https?:\/\//);
  });

  it('renders the PubMed, OA copy and Unpaywall URLs of an Unpaywall article as CommonMark links', async () => {
    const { articles, read } = await callUnpaywall();
    const [article] = articles;
    if (article?.source !== 'unpaywall') throw new Error('expected an Unpaywall article');

    expect(read).toContain(link('PubMed', article.pubmedUrl));
    expect(read).toContain(link('OA Copy', article.sourceUrl));
    expect(read).toContain(
      'OA location metadata courtesy of Unpaywall (⟨a href=https://unpaywall.org⟩https://unpaywall.org⟨/a⟩).',
    );
    expect(read).not.toMatch(/⟨\/strong⟩ https?:\/\//);
  });

  it('renders a URL that cannot be an autolink as text reading back the URL, never a broken link', () => {
    const pmcUrl = 'https://pmc.ncbi.nlm.nih.gov/articles/PMC 1/';
    const pubmedUrl = 'https://pubmed.ncbi.nlm.nih.gov/<b>1</b>/';
    const sourceUrl = 'https://repo.example.org/a paper.pdf';
    const text =
      textBlocks(
        fetchFulltextTool.format!({
          articles: [
            { source: 'pmc', viaSource: 'pmc', pmcId: 'PMC1', pmcUrl, pubmedUrl, sections: [] },
            {
              source: 'unpaywall',
              viaSource: 'unpaywall',
              contentFormat: 'html-markdown',
              doi: '10.1/u',
              pubmedUrl,
              sourceUrl,
              content: 'Body',
            },
          ],
          totalReturned: 2,
        }),
      )[0]?.text ?? '';
    const read = readCommonMark(text);

    expect(read).toContain(
      `⟨strong⟩PMC:⟨/strong⟩ ${pmcUrl}\n⟨strong⟩PubMed:⟨/strong⟩ ${pubmedUrl}`,
    );
    expect(read).toContain(
      `⟨strong⟩PubMed:⟨/strong⟩ ${pubmedUrl}\n⟨strong⟩OA Copy:⟨/strong⟩ ${sourceUrl}`,
    );
    // Only the authored Unpaywall link remains a link.
    expect(read.match(/⟨a href=/g)).toEqual(['⟨a href=']);
  });
});

// ─── #310: one deadline across the tier chain ────────────────────────────────

describe('fetchFulltextTool call deadline (issue #310)', () => {
  const STARTED_AT = Date.UTC(2026, 0, 1);
  /** The deadline the handler starts at `STARTED_AT`: the default 50 s call deadline. */
  const CALL_DEADLINE = { expiresAt: STARTED_AT + 50_000, totalMs: 50_000 };
  /** The `detail` of a tier the call's deadline left no time to start. */
  const NO_TIME = "The tool call's deadline left no time for this tier";
  /** A PMC EFetch answer holding no article. */
  const EMPTY_PMC_SET = [{ 'pmc-articleset': [] }];

  /** Moves the frozen clock on by `ms`, as an upstream that took that long to answer. */
  const elapse = (ms: number) => vi.setSystemTime(Date.now() + ms);

  beforeEach(() => {
    for (const mock of [
      mockEFetch,
      mockIdConvert,
      mockParsePmcArticle,
      mockUnpaywallResolve,
      mockUnpaywallFetchContent,
      mockGetUnpaywallService,
      mockEpmcSearch,
      mockEpmcFullTextXml,
      mockEpmcParseFullTextXml,
      mockGetEpmcService,
      mockHtmlExtract,
      mockPdfExtractText,
    ]) {
      mock.mockReset();
    }
    mockGetUnpaywallService.mockReturnValue(undefined);
    mockGetEpmcService.mockReturnValue(undefined);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(STARTED_AT);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  async function run(
    input: Record<string, unknown>,
    ctx = createMockContext({ errors: fetchFulltextTool.errors }),
  ) {
    const result = await fetchFulltextTool.handler(fetchFulltextTool.input.parse(input), ctx);
    const text = textBlocks(fetchFulltextTool.format!(result))
      .map((block) => block.text)
      .join('\n');
    return { ctx, result, text };
  }

  it('hands both ID Converter routing lookups the call deadline itself when no tier can run after them, beside ctx.signal', async () => {
    mockIdConvert.mockResolvedValue([]);
    const { ctx } = await run({ pmids: ['42'], dois: ['10.1/x'] });

    const routing = mockIdConvert.mock.calls.filter(([, idType]) => idType !== 'pmcid');
    expect(routing.map(([ids, idType]) => [ids, idType])).toEqual([
      [['42'], 'pmid'],
      [['10.1/x'], 'doi'],
    ]);
    const [pmidOptions, doiOptions] = routing.map(([, , options]) => options);
    expect(pmidOptions).toEqual({ signal: ctx.signal, deadline: CALL_DEADLINE });
    expect(pmidOptions.signal).toBe(ctx.signal);
    expect(doiOptions.signal).toBe(ctx.signal);
    expect(doiOptions.deadline).toBe(pmidOptions.deadline);
  });

  it('returns the PMC article for a PMID whose routing lookup answers 30 s in when no tier can run after it, past what a share of the deadline holds (#319)', async () => {
    // The converter answers 30 s in with the PMID's PMC ID. A lookup whose
    // deadline ends sooner is cut off there, as the NCBI service cuts it.
    const answeredAt = STARTED_AT + 30_000;
    mockIdConvert.mockImplementation(
      async (_ids: string[], _idType: string, { deadline }: { deadline: CallDeadline }) => {
        if (deadline.expiresAt < answeredAt) {
          vi.setSystemTime(deadline.expiresAt);
          throw timeout(`NCBI request deadline (${deadline.totalMs}ms) exceeded`, {
            reason: 'ncbi_deadline_exceeded',
            deadlineMs: deadline.totalMs,
          });
        }
        vi.setSystemTime(answeredAt);
        return [{ 'requested-id': '42', pmid: '42', pmcid: 'PMC42' }];
      },
    );
    mockEFetchBy({ pmc: [{ 'pmc-articleset': [{ article: [] }] }] });
    mockParsePmcArticle.mockReturnValue({
      pmcId: 'PMC42',
      pmcUrl: 'https://pmc.ncbi.nlm.nih.gov/articles/PMC42/',
      pmid: '42',
      title: 'Served After A Slow Lookup',
      sections: [{ title: 'Introduction', text: 'Body text.' }],
    });

    const { result, text } = await run({ pmids: ['42'] });

    expect(result.totalReturned).toBe(1);
    expect(result.articles).toEqual([
      expect.objectContaining({
        source: 'pmc',
        viaSource: 'pmc',
        pmcId: 'PMC42',
        title: 'Served After A Slow Lookup',
      }),
    ]);
    expect(result.unavailable).toBeUndefined();
    expect(text).toContain('**Articles Returned:** 1');
    expect(text).toContain('Served After A Slow Lookup');
    expect(text).toContain('PMC42');
    expect(text).not.toContain('**Unavailable');
    expect(mockEFetch.mock.calls.map(([params]) => params)).toEqual([
      { db: 'pmc', id: '42', retmode: 'xml' },
    ]);
  });

  it.each([
    ['Europe PMC', {}, () => withEpmc()],
    ['Unpaywall', {}, () => withUnpaywall()],
    [
      'PMC EFetch, for a PMC ID in the call',
      { pmcids: ['PMC1'] },
      () => mockEFetch.mockResolvedValue(EMPTY_PMC_SET),
    ],
  ] as const)(
    'hands both ID Converter routing lookups one share of the deadline when %s can still run after them (#319)',
    async (_laterTier, pmcids, arrange) => {
      arrange();
      mockIdConvert.mockResolvedValue([]);
      mockEpmcSearch.mockResolvedValue({ hits: [], hitCount: 0 });
      mockUnpaywallResolve.mockResolvedValue({ kind: 'no-oa', reason: 'No open-access copy' });
      const { ctx } = await run({ ...pmcids, pmids: ['42'], dois: ['10.1/x'] });

      const routing = mockIdConvert.mock.calls.filter(([, idType]) => idType !== 'pmcid');
      expect(routing.map(([, idType]) => idType)).toEqual(['pmid', 'doi']);
      const [pmidOptions, doiOptions] = routing.map(([, , options]) => options);
      // Half the 50 s call deadline, so a hung lookup leaves the rest to the tiers after it.
      expect(pmidOptions).toEqual({
        signal: ctx.signal,
        deadline: { expiresAt: STARTED_AT + 25_000, totalMs: 25_000 },
      });
      expect(pmidOptions.signal).toBe(ctx.signal);
      expect(doiOptions.signal).toBe(ctx.signal);
      expect(doiOptions.deadline).toBe(pmidOptions.deadline);
    },
  );

  it('gives each tier with a later one half the time left as it starts, and the last tier the call deadline itself', async () => {
    withEpmc();
    withUnpaywall();
    // PMC EFetch answers 10 s in, holding neither record.
    mockEFetch.mockImplementation(async () => {
      elapse(10_000);
      return EMPTY_PMC_SET;
    });
    // Europe PMC finds PMC1, with a DOI, and misses PMC2; PMC1's full text
    // takes 4 s and is not available.
    mockEpmcSearch.mockImplementation(async ({ query }: { query: string }) =>
      query === 'PMCID:PMC1'
        ? {
            hits: [
              { id: 'PMC1', source: 'PMC', pmcid: 'PMC1', doi: '10.1/one', ...openAccess('PMC1') },
            ],
            hitCount: 1,
          }
        : { hits: [], hitCount: 0 },
    );
    mockEpmcFullTextXml.mockImplementation(async () => {
      elapse(4_000);
      return { kind: 'not-available' };
    });
    // The ID Converter backfills PMC2's DOI; Unpaywall locates PMC1's copy,
    // whose download fails.
    mockIdConvert.mockResolvedValue([{ 'requested-id': 'PMC2', pmcid: 'PMC2', doi: '10.1/two' }]);
    mockUnpaywallResolve.mockImplementation(async (doi: string) =>
      doi === '10.1/one'
        ? { kind: 'found', location: { url: 'https://repo.example.org/one' } }
        : { kind: 'no-oa', reason: 'No open-access copy indexed' },
    );
    mockUnpaywallFetchContent.mockRejectedValue(new Error('Unpaywall content fetch failed'));

    const { ctx } = await run({ pmcids: ['PMC1', 'PMC2'] });

    // PMC EFetch starts with 50 s left: 25 s.
    expect(mockEFetch).toHaveBeenCalledTimes(1);
    const [, pmcOptions] = mockEFetch.mock.calls[0] ?? [];
    expect(pmcOptions.signal).toBe(ctx.signal);
    expect(pmcOptions.deadline).toEqual({ expiresAt: STARTED_AT + 25_000, totalMs: 25_000 });

    // Europe PMC starts 10 s in with 40 s left: 20 s, one deadline for both
    // searches and the full-text fetch.
    const searches = mockEpmcSearch.mock.calls.map(([params]) => params);
    expect(searches.map((params) => params.query)).toEqual(['PMCID:PMC1', 'PMCID:PMC2']);
    const epmcDeadline = searches[0]?.deadline;
    expect(epmcDeadline).toEqual({ expiresAt: STARTED_AT + 30_000, totalMs: 20_000 });
    expect(searches[1]?.deadline).toBe(epmcDeadline);
    for (const params of searches) expect(params.signal).toBe(ctx.signal);
    expect(mockEpmcFullTextXml).toHaveBeenCalledTimes(1);
    const [fullTextId, source, fullTextSignal, fullTextDeadline] =
      mockEpmcFullTextXml.mock.calls[0] ?? [];
    expect([fullTextId, source]).toEqual(['PMC1', 'PMC']);
    expect(fullTextSignal).toBe(ctx.signal);
    expect(fullTextDeadline).toBe(epmcDeadline);

    // The DOI backfill starts 14 s in with 36 s left: 18 s.
    expect(mockIdConvert).toHaveBeenCalledTimes(1);
    const [backfillIds, backfillType, backfillOptions] = mockIdConvert.mock.calls[0] ?? [];
    expect([backfillIds, backfillType]).toEqual([['PMC2'], 'pmcid']);
    expect(backfillOptions.signal).toBe(ctx.signal);
    expect(backfillOptions.deadline).toEqual({ expiresAt: STARTED_AT + 32_000, totalMs: 18_000 });

    // Unpaywall, the last tier, runs under the call deadline itself: one object
    // for every DOI and for both of its requests.
    expect(mockUnpaywallResolve.mock.calls.map(([doi]) => doi)).toEqual(['10.1/one', '10.1/two']);
    const unpaywallDeadline = mockUnpaywallResolve.mock.calls[0]?.[2];
    expect(unpaywallDeadline).toEqual(CALL_DEADLINE);
    for (const [, signal, deadline] of mockUnpaywallResolve.mock.calls) {
      expect(signal).toBe(ctx.signal);
      expect(deadline).toBe(unpaywallDeadline);
    }
    expect(mockUnpaywallFetchContent).toHaveBeenCalledTimes(1);
    const [location, contentSignal, contentDeadline] =
      mockUnpaywallFetchContent.mock.calls[0] ?? [];
    expect(location).toEqual({ url: 'https://repo.example.org/one' });
    expect(contentSignal).toBe(ctx.signal);
    expect(contentDeadline).toBe(unpaywallDeadline);
  });

  it('hands the PubMed DOI lookup and the ID Converter DOI backfill one share of the time left', async () => {
    withUnpaywall();
    mockIdConvert.mockImplementation(async (_ids: string[], idType: string) =>
      idType === 'pmid' ? [{ 'requested-id': '42', pmid: '42' }] : [],
    );
    mockEFetch.mockImplementation(async (params: { db: string }) => {
      if (params.db === 'pmc') {
        elapse(10_000);
        return EMPTY_PMC_SET;
      }
      return { PubmedArticleSet: { PubmedArticle: [] } };
    });

    const { ctx } = await run({ pmcids: ['PMC2'], pmids: ['42'] });

    const pmcCall = mockEFetch.mock.calls.find(([params]) => params.db === 'pmc');
    const pubmedCall = mockEFetch.mock.calls.find(([params]) => params.db === 'pubmed');
    const backfillCall = mockIdConvert.mock.calls.find(([, idType]) => idType === 'pmcid');
    expect(pmcCall?.[1].deadline).toEqual({ expiresAt: STARTED_AT + 25_000, totalMs: 25_000 });
    // Both lookups start 10 s in with 40 s left: one 20 s share.
    const lookupDeadline = pubmedCall?.[1].deadline;
    expect(lookupDeadline).toEqual({ expiresAt: STARTED_AT + 30_000, totalMs: 20_000 });
    expect(pubmedCall?.[1].signal).toBe(ctx.signal);
    expect(backfillCall?.[0]).toEqual(['PMC2']);
    expect(backfillCall?.[2].signal).toBe(ctx.signal);
    expect(backfillCall?.[2].deadline).toBe(lookupDeadline);
    expect(mockUnpaywallResolve).not.toHaveBeenCalled();
  });

  it('runs PMC EFetch under the call deadline itself when no fallback tier is configured', async () => {
    mockEFetch.mockResolvedValue(EMPTY_PMC_SET);
    await run({ pmcids: ['PMC1'] });

    expect(mockEFetch.mock.calls[0]?.[1].deadline).toEqual(CALL_DEADLINE);
  });

  it('runs Europe PMC under the call deadline itself when Unpaywall is not configured', async () => {
    withEpmc();
    mockEFetch.mockImplementation(async () => {
      elapse(10_000);
      return EMPTY_PMC_SET;
    });
    mockEpmcSearch.mockResolvedValue({ hits: [], hitCount: 0 });
    await run({ pmcids: ['PMC1'] });

    expect(mockEFetch.mock.calls[0]?.[1].deadline).toEqual({
      expiresAt: STARTED_AT + 25_000,
      totalMs: 25_000,
    });
    expect(mockEpmcSearch.mock.calls[0]?.[0].deadline).toEqual(CALL_DEADLINE);
  });

  it('runs the PubMed DOI lookup under the call deadline itself when Unpaywall is not configured', async () => {
    // The routing lookup answers 10 s in: the PMID has no PMC copy and no DOI yet.
    mockIdConvert.mockImplementation(async () => {
      elapse(10_000);
      return [{ 'requested-id': '42', pmid: '42' }];
    });
    mockEFetchBy({ pubmedDois: {} });

    const { ctx, result } = await run({ pmids: ['42'] });

    const pubmedCall = mockEFetch.mock.calls.find(([params]) => params.db === 'pubmed');
    expect(pubmedCall?.[1].signal).toBe(ctx.signal);
    expect(pubmedCall?.[1].deadline).toEqual(CALL_DEADLINE);
    expect(pubmedCall?.[1].deadline).toBe(mockIdConvert.mock.calls[0]?.[2].deadline);
    expect(result.unavailable?.[0]?.triedTiers.at(-1)).toEqual({
      tier: 'unpaywall',
      outcome: 'no-doi',
    });
  });

  it('reports the tiers a spent deadline left no time for as not-attempted on both surfaces, never calling them', async () => {
    withEpmc();
    withUnpaywall();
    // PMC EFetch misses the record as the call deadline runs out.
    mockEFetch.mockImplementation(async () => {
      elapse(50_000);
      return EMPTY_PMC_SET;
    });

    const { result, text } = await run({ pmcids: ['PMC1'] });

    expect(mockEFetch).toHaveBeenCalledTimes(1);
    expect(mockEpmcSearch).toHaveBeenCalledTimes(0);
    expect(mockEpmcFullTextXml).toHaveBeenCalledTimes(0);
    expect(mockIdConvert).toHaveBeenCalledTimes(0);
    expect(mockUnpaywallResolve).toHaveBeenCalledTimes(0);
    expect(mockUnpaywallFetchContent).toHaveBeenCalledTimes(0);
    expect(result.unavailable).toEqual([
      {
        id: 'PMC1',
        idType: 'pmcid',
        reason: 'not-found',
        triedTiers: [
          { tier: 'pmc', outcome: 'miss' },
          { tier: 'europepmc', outcome: 'not-attempted', detail: NO_TIME },
          { tier: 'unpaywall', outcome: 'not-attempted', detail: NO_TIME },
        ],
      },
    ]);
    expect(text).toContain('- [pmcid] PMC1 — not-found');
    expect(text).toContain(
      `chain: pmc:miss → europepmc:not-attempted (${NO_TIME}) → unpaywall:not-attempted (${NO_TIME})`,
    );
    expect(text).not.toContain('Not queried');
  });

  it('skips PMC EFetch, and every tier after it, when the routing lookup answers as the deadline runs out', async () => {
    withEpmc();
    withUnpaywall();
    mockIdConvert.mockImplementation(async () => {
      elapse(50_000);
      return [{ 'requested-id': '42', pmid: '42', pmcid: 'PMC42', doi: '10.1/x' }];
    });

    const { result, text } = await run({ pmids: ['42'] });

    expect(mockIdConvert).toHaveBeenCalledTimes(1);
    expect(mockEFetch).toHaveBeenCalledTimes(0);
    expect(mockEpmcSearch).toHaveBeenCalledTimes(0);
    expect(mockUnpaywallResolve).toHaveBeenCalledTimes(0);
    expect(result.unavailable).toEqual([
      {
        id: '42',
        idType: 'pmid',
        reason: 'no-pmc-fallback-disabled',
        triedTiers: [
          { tier: 'pmc', outcome: 'not-attempted', detail: NO_TIME },
          { tier: 'europepmc', outcome: 'not-attempted', detail: NO_TIME },
          { tier: 'unpaywall', outcome: 'not-attempted', detail: NO_TIME },
        ],
      },
    ]);
    expect(text).toContain(`chain: pmc:not-attempted (${NO_TIME}) → europepmc:not-attempted`);
  });

  it('marks an unconfigured Unpaywall unqueried for a PMID whose DOI lookup the spent deadline skipped, never no-doi', async () => {
    withEpmc();
    mockIdConvert.mockResolvedValue([{ 'requested-id': '42', pmid: '42' }]);
    // Europe PMC misses the record as the call deadline runs out.
    mockEpmcSearch.mockImplementation(async () => {
      elapse(50_000);
      return { hits: [], hitCount: 0 };
    });

    const { result } = await run({ pmids: ['42'] });

    expect(mockEFetch).toHaveBeenCalledTimes(0);
    expect(result.unavailable).toEqual([
      {
        id: '42',
        idType: 'pmid',
        reason: 'not-found',
        triedTiers: [
          { tier: 'pmc', outcome: 'not-attempted', detail: 'PMID has no PMC counterpart' },
          { tier: 'europepmc', outcome: 'miss' },
          { tier: 'unpaywall', outcome: 'not-attempted', detail: 'UNPAYWALL_EMAIL is not set' },
        ],
        unqueriedTiers: ['unpaywall'],
      },
    ]);
  });

  it('reports a tier its deadline cut as that tier’s failure, naming the provider’s deadline reason, and moves on', async () => {
    withEpmc();
    withUnpaywall();
    mockEFetch.mockRejectedValue(
      timeout('NCBI request deadline (25000ms) exceeded', {
        reason: 'ncbi_deadline_exceeded',
        deadlineMs: 25_000,
      }),
    );
    mockEpmcSearch.mockRejectedValue(
      timeout('Europe PMC request deadline (12500ms) exceeded', {
        reason: 'europepmc_deadline_exceeded',
        label: 'search',
        deadlineMs: 12_500,
      }),
    );
    mockIdConvert.mockResolvedValue([{ 'requested-id': 'PMC1', pmcid: 'PMC1', doi: '10.1/one' }]);
    mockUnpaywallResolve.mockResolvedValue({
      kind: 'found',
      location: { url: 'https://repo.example.org/one' },
    });
    mockUnpaywallFetchContent.mockRejectedValue(
      timeout('Unpaywall request deadline (50000ms) exceeded', {
        reason: 'unpaywall_deadline_exceeded',
        deadlineMs: 50_000,
        host: 'repo.example.org',
      }),
    );

    const { result, text } = await run({ pmcids: ['PMC1'] });

    expect(result.unavailable).toEqual([
      {
        id: 'PMC1',
        idType: 'pmcid',
        reason: 'fetch-failed',
        triedTiers: [
          {
            tier: 'pmc',
            outcome: 'service-error',
            detail: 'ncbi_deadline_exceeded: NCBI request deadline (25000ms) exceeded',
          },
          {
            tier: 'europepmc',
            outcome: 'service-error',
            detail: 'europepmc_deadline_exceeded: Europe PMC request deadline (12500ms) exceeded',
          },
          {
            tier: 'unpaywall',
            outcome: 'fetch-failed',
            detail: 'unpaywall_deadline_exceeded: Unpaywall request deadline (50000ms) exceeded',
          },
        ],
      },
    ]);
    expect(text).toContain(
      'chain: pmc:service-error (ncbi_deadline_exceeded: NCBI request deadline (25000ms) exceeded) → europepmc:service-error (europepmc_deadline_exceeded: Europe PMC request deadline (12500ms) exceeded) → unpaywall:fetch-failed (unpaywall_deadline_exceeded: Unpaywall request deadline (50000ms) exceeded)',
    );
  });

  it('reports a tier that failed on a declared reason of its own with the bare message, never the deadline-cut prefix', async () => {
    withEpmc();
    mockEFetch.mockRejectedValue(
      timeout('NCBI request timed out after 3 attempts', { reason: 'ncbi_timed_out' }),
    );
    mockEpmcSearch.mockRejectedValue(
      serviceUnavailable('Europe PMC is unreachable', { reason: 'europepmc_unreachable' }),
    );

    const { result, text } = await run({ pmcids: ['PMC1'] });

    expect(result.unavailable?.[0]?.triedTiers.slice(0, 2)).toEqual([
      { tier: 'pmc', outcome: 'service-error', detail: 'NCBI request timed out after 3 attempts' },
      { tier: 'europepmc', outcome: 'service-error', detail: 'Europe PMC is unreachable' },
    ]);
    expect(text).toContain(
      'chain: pmc:service-error (NCBI request timed out after 3 attempts) → europepmc:service-error (Europe PMC is unreachable)',
    );
  });

  it('settles a PMID whose DOI lookup ran and found none as no-doi when the deadline runs out after the lookup, never not-attempted', async () => {
    withUnpaywall();
    mockIdConvert.mockResolvedValue([{ 'requested-id': '42', pmid: '42' }]);
    // PubMed's record carries no DOI, and answers as the call deadline runs out.
    mockEFetch.mockImplementation(async () => {
      elapse(50_000);
      return { PubmedArticleSet: { PubmedArticle: [] } };
    });

    const { result, text } = await run({ pmids: ['42'] });

    expect(mockUnpaywallResolve).not.toHaveBeenCalled();
    expect(result.unavailable).toEqual([
      {
        id: '42',
        idType: 'pmid',
        reason: 'no-doi',
        triedTiers: [
          { tier: 'pmc', outcome: 'not-attempted', detail: 'PMID has no PMC counterpart' },
          { tier: 'europepmc', outcome: 'not-attempted', detail: 'EUROPEPMC_ENABLED=false' },
          { tier: 'unpaywall', outcome: 'no-doi' },
        ],
        unqueriedTiers: ['europepmc'],
      },
    ]);
    expect(text).toContain('- [pmid] 42 — no-doi');
    expect(text).toContain('→ unpaywall:no-doi');
    expect(text).not.toContain(NO_TIME);
  });

  it.each(['PMC EFetch', 'Europe PMC', 'DOI backfill', 'Unpaywall'] as const)(
    'rethrows the caller’s cancellation when it aborts during the %s tier',
    async (tier) => {
      withEpmc();
      withUnpaywall();
      const started = Promise.withResolvers<void>();
      /** A request that answers only by rejecting with the caller's reason once it aborts. */
      const hang = (signal: AbortSignal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
          started.resolve();
        });
      mockEFetch.mockImplementation(async (_params: unknown, options: { signal: AbortSignal }) =>
        tier === 'PMC EFetch' ? hang(options.signal) : EMPTY_PMC_SET,
      );
      mockEpmcSearch.mockImplementation(async (params: { signal: AbortSignal }) =>
        tier === 'Europe PMC' ? hang(params.signal) : { hits: [], hitCount: 0 },
      );
      mockIdConvert.mockImplementation(
        async (_ids: string[], _idType: string, options: { signal: AbortSignal }) =>
          tier === 'DOI backfill'
            ? hang(options.signal)
            : [{ 'requested-id': 'PMC1', pmcid: 'PMC1', doi: '10.1/one' }],
      );
      mockUnpaywallResolve.mockImplementation(async (_doi: string, signal: AbortSignal) =>
        hang(signal),
      );
      const controller = new AbortController();
      const reason = new DOMException('The client went away', 'AbortError');
      const ctx = createMockContext({
        errors: fetchFulltextTool.errors,
        signal: controller.signal,
      });

      const call = fetchFulltextTool.handler(
        fetchFulltextTool.input.parse({ pmcids: ['PMC1'] }),
        ctx,
      );
      await started.promise;
      controller.abort(reason);

      await expect(call).rejects.toBe(reason);
    },
  );

  /**
   * A caller abort that lands as the deadline runs out, in the step before a path
   * that skips work for time: `arrange` answers the chain up to that path and names
   * the step whose answer lands with the abort, and the work the path skips.
   */
  it.each([
    [
      'the PMC EFetch skip',
      { pmids: ['42'] },
      () => {
        withEpmc();
        withUnpaywall();
        mockIdConvert.mockResolvedValue([
          { 'requested-id': '42', pmid: '42', pmcid: 'PMC42', doi: '10.1/x' },
        ]);
        return { stepBefore: mockIdConvert, skipped: mockEFetch };
      },
    ],
    [
      'the Europe PMC skip',
      { pmcids: ['PMC1'] },
      () => {
        withEpmc();
        withUnpaywall();
        mockEFetch.mockResolvedValue(EMPTY_PMC_SET);
        return { stepBefore: mockEFetch, skipped: mockEpmcSearch };
      },
    ],
    [
      'the DOI lookup skip',
      { pmids: ['42'] },
      () => {
        withEpmc();
        mockIdConvert.mockResolvedValue([{ 'requested-id': '42', pmid: '42' }]);
        mockEpmcSearch.mockResolvedValue({ hits: [], hitCount: 0 });
        return { stepBefore: mockEpmcSearch, skipped: mockEFetch };
      },
    ],
    [
      'the Unpaywall skip',
      { pmids: ['42'] },
      () => {
        withUnpaywall();
        mockIdConvert.mockResolvedValue([{ 'requested-id': '42', pmid: '42' }]);
        mockEFetchBy({ pubmedDois: { '42': '10.1/x' } });
        return { stepBefore: mockEFetch, skipped: mockUnpaywallResolve };
      },
    ],
    [
      'the PDF branch',
      { pmids: ['42'] },
      () => {
        withUnpaywall();
        mockIdConvert.mockResolvedValue([{ 'requested-id': '42', pmid: '42' }]);
        mockEFetchBy({ pubmedDois: { '42': '10.1/x' } });
        mockUnpaywallResolve.mockResolvedValue({
          kind: 'found',
          location: { url: 'https://repo.example.org/paper.pdf' },
        });
        mockUnpaywallFetchContent.mockResolvedValue({
          kind: 'pdf',
          fetchedUrl: 'https://repo.example.org/paper.pdf',
          body: new Uint8Array([0x25, 0x50, 0x44, 0x46]),
        });
        return { stepBefore: mockUnpaywallFetchContent, skipped: mockPdfExtractText };
      },
    ],
  ] as const)(
    'rethrows a caller abort, never a payload, when %s finds the deadline spent',
    async (_path, input, arrange) => {
      const { stepBefore, skipped } = arrange();
      const controller = new AbortController();
      const reason = new DOMException('The client went away', 'AbortError');
      const answer = stepBefore.getMockImplementation();
      stepBefore.mockImplementation(async (...args: unknown[]) => {
        elapse(50_000);
        controller.abort(reason);
        return answer?.(...args);
      });
      const ctx = createMockContext({
        errors: fetchFulltextTool.errors,
        signal: controller.signal,
      });

      await expect(
        fetchFulltextTool.handler(fetchFulltextTool.input.parse(input), ctx),
      ).rejects.toBe(reason);
      expect(skipped).not.toHaveBeenCalled();
    },
  );

  describe('content extraction after the Unpaywall download', () => {
    /** The chain of a PMID with no PMC copy and no Europe PMC configured, ending at Unpaywall. */
    const unpaywallChain = (unpaywall: { outcome: string; detail: string }) => [
      { tier: 'pmc', outcome: 'not-attempted', detail: 'PMID has no PMC counterpart' },
      { tier: 'europepmc', outcome: 'not-attempted', detail: 'EUROPEPMC_ENABLED=false' },
      { tier: 'unpaywall', ...unpaywall },
    ];

    beforeEach(() => {
      withUnpaywall();
    });

    it('hands the HTML extractor the deadline the Unpaywall lookup and download ran under', async () => {
      mockIdConvert.mockResolvedValue([{ 'requested-id': '42', pmid: '42' }]);
      mockEFetchBy({ pubmedDois: { '42': '10.1000/example' } });
      mockUnpaywallResolve.mockResolvedValue({
        kind: 'found',
        location: { url: 'https://repo.example.org/paper' },
      });
      mockUnpaywallFetchContent.mockResolvedValue({
        kind: 'html',
        fetchedUrl: 'https://repo.example.org/paper',
        body: '<html><body><article>Main body</article></body></html>',
      });
      mockHtmlExtract.mockResolvedValue({ content: 'Main body' });

      const { ctx } = await run({ pmids: ['42'] });

      expect(mockHtmlExtract).toHaveBeenCalledTimes(1);
      const [, , signal, extractionDeadline] = mockHtmlExtract.mock.calls[0] ?? [];
      expect(signal).toBe(ctx.signal);
      expect(extractionDeadline).toEqual(CALL_DEADLINE);
      expect(extractionDeadline).toBe(mockUnpaywallResolve.mock.calls[0]?.[2]);
      expect(extractionDeadline).toBe(mockUnpaywallFetchContent.mock.calls[0]?.[2]);
    });

    it('never starts PDF extraction once the download returns with the deadline spent, ending the id parse-failed on both surfaces', async () => {
      const detail = "PDF extraction was not started: the tool call's deadline left it no time";
      mockIdConvert.mockResolvedValue([{ 'requested-id': '42', pmid: '42' }]);
      mockEFetchBy({ pubmedDois: { '42': '10.1000/example' } });
      mockUnpaywallResolve.mockResolvedValue({
        kind: 'found',
        location: { url: 'https://repo.example.org/paper.pdf' },
      });
      // The PDF arrives as the call deadline runs out.
      mockUnpaywallFetchContent.mockImplementation(async () => {
        elapse(50_000);
        return {
          kind: 'pdf',
          fetchedUrl: 'https://repo.example.org/paper.pdf',
          body: new Uint8Array([0x25, 0x50, 0x44, 0x46]),
        };
      });
      mockPdfExtractText.mockResolvedValue({ totalPages: 1, text: 'Paper text' });

      const { result, text } = await run({ pmids: ['42'] });

      expect(mockPdfExtractText).not.toHaveBeenCalled();
      expect(result.articles).toEqual([]);
      expect(result.unavailable).toEqual([
        {
          id: '42',
          idType: 'pmid',
          reason: 'parse-failed',
          triedTiers: unpaywallChain({ outcome: 'parse-failed', detail }),
          unqueriedTiers: ['europepmc'],
        },
      ]);
      expect(text).toContain('- [pmid] 42 — parse-failed');
      expect(text).toContain(`unpaywall:parse-failed (${detail})`);
    });

    it('ends only the id whose HTML extraction the call deadline stopped, as parse-failed with the extractor’s message', async () => {
      const stopped = "HTML extraction was stopped: the tool call's deadline ran out";
      mockIdConvert.mockResolvedValue([
        { 'requested-id': '42', pmid: '42' },
        { 'requested-id': '43', pmid: '43' },
      ]);
      mockEFetchBy({ pubmedDois: { '42': '10.1000/slow', '43': '10.1000/fast' } });
      mockUnpaywallResolve.mockImplementation(async (doi: string) => ({
        kind: 'found',
        location: { url: `https://repo.example.org/${doi.split('/')[1]}` },
      }));
      mockUnpaywallFetchContent.mockImplementation(async (location: { url: string }) => ({
        kind: 'html',
        fetchedUrl: location.url,
        body: '<html><body><article>Body</article></body></html>',
      }));
      /** The slow page needs longer to extract than the call deadline leaves. */
      const SLOW_EXTRACTION_MS = 60_000;
      // Stops where the deadline it is handed runs out, as the off-thread extractor
      // does; handed none, it runs the slow page to the end.
      mockHtmlExtract.mockImplementation(
        async (_html: string, url: string, _signal: AbortSignal, deadline?: CallDeadline) => {
          if (!url.endsWith('/slow')) return { title: 'Fast paper', content: 'Fast body' };
          if (deadline && deadline.expiresAt - Date.now() < SLOW_EXTRACTION_MS) {
            throw timeout(stopped, { reason: 'html_extraction_deadline' });
          }
          return { title: 'Slow paper', content: 'Slow body' };
        },
      );

      const { result, text } = await run({ pmids: ['42', '43'] });

      expect(result.articles).toEqual([
        expect.objectContaining({ source: 'unpaywall', pmid: '43', content: 'Fast body' }),
      ]);
      expect(result.unavailable).toEqual([
        {
          id: '42',
          idType: 'pmid',
          reason: 'parse-failed',
          triedTiers: unpaywallChain({ outcome: 'parse-failed', detail: stopped }),
          unqueriedTiers: ['europepmc'],
        },
      ]);
      expect(text).toContain(`unpaywall:parse-failed (${stopped})`);
      expect(text).toContain('Fast body');
    });
  });
});

describe('fetchFulltextTool reference notices (issue #343)', () => {
  beforeEach(() => {
    mockEFetch.mockReset();
    mockIdConvert.mockReset();
    mockParsePmcArticle.mockReset();
    mockGetUnpaywallService.mockReset();
    mockGetEpmcService.mockReset();
    mockEpmcSearch.mockReset();
    mockEpmcFullTextXml.mockReset();
    mockEpmcParseFullTextXml.mockReset();
    mockGetUnpaywallService.mockReturnValue(undefined);
    mockGetEpmcService.mockReturnValue(undefined);
    mockParsePmcArticle.mockImplementation(realParsePmcArticle);
  });

  const XLINK = 'xmlns:xlink="http://www.w3.org/1999/xlink"';

  const pmcWithRefs = (refsXml: string, metaExtra = '', pmcId = 'PMC7909120') =>
    `<article article-type="research-article"><front><article-meta><article-id pub-id-type="pmcid">${pmcId}</article-id>` +
    `<title-group><article-title>Citing paper</article-title></title-group>${metaExtra}</article-meta></front>` +
    '<body><sec><title>Introduction</title><p>Body text.</p></sec></body>' +
    `<back><ref-list><title>References</title>${refsXml}</ref-list></back></article>`;

  const servePmc = (xml: string) =>
    mockEFetch.mockResolvedValue([{ 'pmc-articleset': [pmcArticleNode(xml)] }]);

  const textOf = (call: { content: ContentBlock[] }) =>
    textBlocks(call.content)
      .map((b) => b.text)
      .join('\n');

  // Characterization: unflagged references and non-qualifying links keep byte-identical output.
  it('leaves unflagged references and non-qualifying related-article links byte-identical with no notices', async () => {
    const bareXml = pmcWithRefs(
      '<ref id="R1"><label>[1]</label><mixed-citation>Alpha A. Clean ref. J Med. 2020.</mixed-citation></ref>',
    );
    const nonQualifyingXml = pmcWithRefs(
      '<ref id="R1"><label>[1]</label><mixed-citation>Alpha A. Clean ref. J Med. 2020.' +
        `<related-article ${XLINK} related-article-type="commentary" ext-link-type="pmc" xlink:href="PMC1"/>` +
        `<related-article ${XLINK} related-article-type="retracted-article" ext-link-type="pmc" xlink:href="PMC2"/>` +
        '</mixed-citation></ref>',
    );

    servePmc(bareXml);
    const bare = await runToolContract(fetchFulltextTool, {
      pmcids: ['PMC7909120'],
      includeReferences: true,
    });
    servePmc(nonQualifyingXml);
    const nonQualifying = await runToolContract(fetchFulltextTool, {
      pmcids: ['PMC7909120'],
      includeReferences: true,
    });

    expect(nonQualifying.structuredContent).toStrictEqual(bare.structuredContent);
    expect(textOf(nonQualifying)).toBe(textOf(bare));
    const article = fetchFulltextTool.output.parse(bare.structuredContent).articles[0];
    if (article?.source !== 'pmc') throw new Error('expected a pmc article');
    expect('notices' in article).toBe(false);
    expect(article.references).toHaveLength(1);
    expect('notices' in (article.references?.[0] ?? {})).toBe(false);
  });

  it('exposes PMC (ext-link-type="pmc") and Europe PMC (ext-link-type="pmcid") ref notices on both surfaces with zero extra upstream calls (PMC7909120)', async () => {
    const pmcXml = pmcWithRefs(
      '<ref id="R1"><label>[1]</label><mixed-citation publication-type="journal">' +
        'Yang L. Tranexamic acid protocol. Medicine. 2020 99:e22069.' +
        `<related-article ${XLINK} related-article-type="retraction-forward" ext-link-type="pmc" xlink:href="PMC8830871"/>` +
        '</mixed-citation></ref>',
      `<related-article ${XLINK} related-article-type="corrected-article" ext-link-type="pmc" xlink:href="PMC7489668"><article-title>Original</article-title></related-article>`,
    );
    servePmc(pmcXml);
    const pmcCall = await runToolContract(fetchFulltextTool, {
      pmcids: ['PMC7909120'],
      includeReferences: true,
    });

    expect(mockEFetch).toHaveBeenCalledTimes(1);
    const pmcArticle = fetchFulltextTool.output.parse(pmcCall.structuredContent).articles[0];
    if (pmcArticle?.source !== 'pmc') throw new Error('expected a pmc article');
    expect('notices' in pmcArticle).toBe(false);
    expect(pmcArticle.references?.[0]?.notices).toStrictEqual([
      { type: 'retraction-forward', pmcId: 'PMC8830871' },
    ]);
    const pmcText = textOf(pmcCall);
    expect(pmcText).not.toMatch(/\*\*(Notices|Retracted):\*\*/);
    expect(pmcText).toContain(
      '- [1 R1] Yang L. Tranexamic acid protocol. Medicine. 2020 99:e22069.\n  - **retraction-forward:** PMCID PMC8830871',
    );
    expect(readCommonMark(pmcText)).toContain(
      '⟨strong⟩retraction-forward:⟨/strong⟩ PMCID PMC8830871',
    );

    // Europe PMC converted form (`ext-link-type="pmcid"`).
    const epmcXml =
      '<article article-type="correction"><front><article-meta><article-id pub-id-type="pmcid">PMC7909120</article-id>' +
      '<title-group><article-title>Partial Retraction</article-title></title-group>' +
      `<related-article related-article-type="corrected-article">This corrects "<ext-link ${XLINK} ext-link-type="pmcid" xlink:href="PMC7489668">Original</ext-link>".</related-article>` +
      '</article-meta></front><body><p>Body text.</p><sec sec-type="ref-list"><ref-list>' +
      '<ref id="R1"><label>[1]</label><mixed-citation><named-content content-type="citation-string">Yang L. Tranexamic acid protocol. Medicine. 2020 99:e22069.</named-content>' +
      `<ext-link ${XLINK} ext-link-type="doi" xlink:href="10.1097/MD.0000000000022069"/>` +
      `<ext-link ${XLINK} ext-link-type="pmcid" xlink:href="PMC7489668"/>` +
      `<ext-link ${XLINK} ext-link-type="pmid" xlink:href="32925743"/>` +
      `<ext-link ${XLINK} ext-link-type="google-scholar" xlink:href="journal=Medicine&amp;pmid=32925743&amp;"/>` +
      `<related-article ${XLINK} related-article-type="retraction-forward" ext-link-type="pmcid" xlink:href="PMC8830871"/>` +
      '</mixed-citation></ref></ref-list></sec></body></article>';
    mockEFetch.mockResolvedValue([{ 'pmc-articleset': [] }]);
    mockGetEpmcService.mockReturnValue({
      search: mockEpmcSearch,
      fullTextXml: mockEpmcFullTextXml,
      parseFullTextXml: mockEpmcParseFullTextXml,
    });
    mockEpmcSearch.mockResolvedValue({
      hitCount: 1,
      hits: [
        {
          id: '33663138',
          source: 'MED',
          pmid: '33663138',
          pmcid: 'PMC7909120',
          ...openAccess('PMC7909120'),
        },
      ],
      cursorMark: '*',
    });
    mockEpmcFullTextXml.mockResolvedValue({
      kind: 'found',
      xml: epmcXml,
      epmcId: 'PMC7909120',
      source: 'MED',
    });
    mockEpmcParseFullTextXml.mockImplementation((xml: string) => pmcArticleNode(xml));

    const epmcCall = await runToolContract(fetchFulltextTool, {
      pmcids: ['PMC7909120'],
      includeReferences: true,
    });
    expect(mockEpmcFullTextXml).toHaveBeenCalledTimes(1);
    const epmcArticle = fetchFulltextTool.output.parse(epmcCall.structuredContent).articles[0];
    if (epmcArticle?.source !== 'pmc') throw new Error('expected a pmc article');
    expect(epmcArticle.viaSource).toBe('europepmc');
    expect('notices' in epmcArticle).toBe(false);
    const epmcCitation =
      'Yang L. Tranexamic acid protocol. Medicine. 2020 99:e22069. DOI 10.1097/MD.0000000000022069 PMCID PMC7489668 PMID 32925743';
    expect(epmcArticle.references).toStrictEqual([
      {
        id: 'R1',
        label: '1',
        citation: epmcCitation,
        notices: [{ type: 'retraction-forward', pmcId: 'PMC8830871' }],
      },
    ]);
    expect(textOf(epmcCall)).toContain(
      `- [1 R1] ${epmcCitation}\n  - **retraction-forward:** PMCID PMC8830871`,
    );
  });

  it('renders multiple notices in document order, deduplicates citation-alternatives, and never leaks notice text into citation', async () => {
    servePmc(
      pmcWithRefs(
        '<ref id="R36"><mixed-citation publication-type="journal">' +
          'Mehra MR (2020). Hydroxychloroquine registry analysis. The Lancet.' +
          `<related-article ${XLINK} related-article-type="expression-of-concern" ext-link-type="pmc" xlink:href="PMC7269709"><article-title>Expression of concern *flagged* [1]</article-title></related-article>` +
          `<related-article ${XLINK} related-article-type="retraction-forward" ext-link-type="pmc" xlink:href="PMC7274621"/>` +
          '</mixed-citation></ref>' +
          '<ref id="CR143"><citation-alternatives>' +
          '<element-citation><article-title>Qi study</article-title>' +
          `<related-article ${XLINK} related-article-type="retraction-forward" ext-link-type="pmc" xlink:href="PMC11667904"/>` +
          '</element-citation>' +
          '<mixed-citation>Qi D (2020) Qi study.' +
          `<related-article ${XLINK} related-article-type="retraction-forward" ext-link-type="pmc" xlink:href="PMC11667904"/>` +
          '</mixed-citation></citation-alternatives></ref>' +
          '<ref id="R37"><mixed-citation>Clean follow-up. 2021.</mixed-citation></ref>',
        '',
        'PMC13004600',
      ),
    );

    const call = await runToolContract(fetchFulltextTool, {
      pmcids: ['PMC13004600'],
      includeReferences: true,
    });
    const article = fetchFulltextTool.output.parse(call.structuredContent).articles[0];
    if (article?.source !== 'pmc') throw new Error('expected a pmc article');

    expect(article.references).toStrictEqual([
      {
        id: 'R36',
        citation: 'Mehra MR (2020). Hydroxychloroquine registry analysis. The Lancet.',
        notices: [
          {
            type: 'expression-of-concern',
            title: 'Expression of concern *flagged* [1]',
            pmcId: 'PMC7269709',
          },
          { type: 'retraction-forward', pmcId: 'PMC7274621' },
        ],
      },
      {
        id: 'CR143',
        citation: 'Qi D (2020) Qi study.',
        notices: [{ type: 'retraction-forward', pmcId: 'PMC11667904' }],
      },
      {
        id: 'R37',
        citation: 'Clean follow-up. 2021.',
      },
    ]);

    const text = textOf(call);
    expect(text).toContain(
      '- [R36] Mehra MR (2020). Hydroxychloroquine registry analysis. The Lancet.\n' +
        '  - **expression-of-concern:** Expression of concern \\*flagged\\* \\[1\\] — PMCID PMC7269709\n' +
        '  - **retraction-forward:** PMCID PMC7274621\n' +
        '- [CR143] Qi D (2020) Qi study.\n' +
        '  - **retraction-forward:** PMCID PMC11667904\n' +
        '- [R37] Clean follow-up. 2021.',
    );
    expect(readCommonMark(text)).toContain(
      '⟨strong⟩expression-of-concern:⟨/strong⟩ Expression of concern *flagged* [1] — PMCID PMC7269709',
    );
  });

  it('omits references and their notices when includeReferences is false', async () => {
    servePmc(
      pmcWithRefs(
        '<ref id="R1"><mixed-citation>Retracted ref. 2020.' +
          `<related-article ${XLINK} related-article-type="retraction-forward" ext-link-type="pmc" xlink:href="PMC8830871"/>` +
          '</mixed-citation></ref>',
      ),
    );

    const call = await runToolContract(fetchFulltextTool, {
      pmcids: ['PMC7909120'],
      includeReferences: false,
    });
    const article = fetchFulltextTool.output.parse(call.structuredContent).articles[0];
    if (article?.source !== 'pmc') throw new Error('expected a pmc article');
    expect('references' in article).toBe(false);
    expect('notices' in article).toBe(false);
    expect(textOf(call)).not.toContain('PMC8830871');
    expect(textOf(call)).not.toContain('#### References');
  });
});
