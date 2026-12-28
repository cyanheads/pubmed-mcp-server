/**
 * @fileoverview Tests for the fetch-articles tool.
 * @module tests/mcp-server/tools/definitions/fetch-articles.tool.test
 */

import { readFileSync } from 'node:fs';
import { z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, getEnrichment, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { pmidStringSchema } from '@/mcp-server/tools/definitions/_schemas.js';

import {
  bunMarkdown,
  cpuMsPerCall,
  readCommonMark,
  renderedHtml,
  renderedText,
  textBlocks,
} from '../../../_helpers.js';
import {
  ADA_WHOLE_BOOK_XML,
  articleSetXml,
  ENDOTEXT_CHAPTER_XML,
  GENEREVIEWS_ALZHEIMER_CHAPTER_XML,
  GENEREVIEWS_CHAPTER_XML,
  JOURNAL_ARTICLE_XML,
  LACTMED_CHAPTER_XML,
  NAP_WHOLE_BOOK_XML,
  NICE_WHOLE_BOOK_XML,
  parseArticleSetXml,
  STATPEARLS_CHAPTER_XML,
} from '../../../services/ncbi/parsing/_book-fixtures.js';
import {
  ERRATUM_NOTE_ARTICLE_XML,
  PUBLISHED_ERRATUM_WITH_CITES_XML,
  PUBLISHED_ERRATUM_XML,
  RETRACTED_ARTICLE_XML,
  RETRACTION_NOTICE_XML,
} from '../../../services/ncbi/parsing/_comments-corrections-fixtures.js';
import {
  BDI,
  CONSORTIUM_INVESTIGATORS,
  CONSORTIUM_XML,
  KENNEDY,
  SINGLETON_LIST_XML,
  TGU,
} from '../../../services/ncbi/parsing/_investigator-fixtures.js';
import {
  NO_PAGINATION_XML,
  NONE_PAGINATION_XML,
} from '../../../services/ncbi/parsing/_pagination-fixtures.js';
import {
  AAP_INVESTIGATORS_XML,
  FRENCK_JR_XML,
} from '../../../services/ncbi/parsing/_suffix-fixtures.js';

const mockEFetch = vi.fn();
vi.mock('@/services/ncbi/ncbi-service.js', () => ({
  getNcbiService: () => ({ eFetch: mockEFetch }),
}));

const { fetchArticlesTool } = await import('@/mcp-server/tools/definitions/fetch-articles.tool.js');

describe('fetchArticlesTool', () => {
  beforeEach(() => {
    mockEFetch.mockReset();
  });

  it('validates input schema', () => {
    const input = fetchArticlesTool.input.parse({ pmids: ['12345', '67890'] });
    expect(input.pmids).toEqual(['12345', '67890']);
    expect(input.includeMesh).toBe(true);
    expect(input.includeGrants).toBe(false);
  });

  it('rejects non-numeric PMIDs', () => {
    expect(() => fetchArticlesTool.input.parse({ pmids: ['abc'] })).toThrow();
  });

  describe('PMID validation error message (issue #27)', () => {
    it('produces an actionable message naming the PMID domain for non-numeric input', () => {
      const parsed = fetchArticlesTool.input.safeParse({ pmids: ['abc'] });
      expect(parsed.success).toBe(false);
      const message = parsed.error?.issues[0]?.message ?? '';
      expect(message).toMatch(/PMID/);
      expect(message).toMatch(/numeric/);
      expect(message).toContain('13054692');
    });

    it('produces the same actionable message when whitespace is included', () => {
      const parsed = fetchArticlesTool.input.safeParse({ pmids: ['13054692 '] });
      expect(parsed.success).toBe(false);
      expect(parsed.error?.issues[0]?.message).toMatch(/whitespace/);
    });

    it('produces the same actionable message for comma-joined PMIDs', () => {
      const parsed = fetchArticlesTool.input.safeParse({ pmids: ['13054692,20502474'] });
      expect(parsed.success).toBe(false);
      expect(parsed.error?.issues[0]?.message).toMatch(/commas/);
    });
  });

  it('reports all PMIDs as unavailable when no articles are returned (issue #20)', async () => {
    mockEFetch.mockResolvedValue({ PubmedArticleSet: null });
    const ctx = createMockContext({ errors: fetchArticlesTool.errors });
    const input = fetchArticlesTool.input.parse({ pmids: ['99999'] });
    const result = await fetchArticlesTool.handler(input, ctx);

    expect(result.articles).toEqual([]);
    expect(result.totalReturned).toBe(0);
    expect(result.unavailablePmids).toEqual(['99999']);
    // Empty-result recovery hint surfaced via ctx.enrich.notice → structuredContent + content[] (issue #58)
    const enrichment = getEnrichment(ctx);
    expect(enrichment.notice).toMatch(/no articles were returned/i);
    expect(enrichment.notice).toContain('pubmed_search_articles');
  });

  it('throws when response is missing PubmedArticleSet with reason "invalid_efetch_response"', async () => {
    mockEFetch.mockResolvedValue({});
    const ctx = createMockContext({ errors: fetchArticlesTool.errors });
    const input = fetchArticlesTool.input.parse({ pmids: ['12345'] });

    const promise = fetchArticlesTool.handler(input, ctx);
    await expect(promise).rejects.toThrow(/missing PubmedArticleSet/);
    await expect(promise).rejects.toMatchObject({ data: { reason: 'invalid_efetch_response' } });
  });

  it('invalid_efetch_response carries the contract recovery hint on the wire', async () => {
    mockEFetch.mockResolvedValue({});
    const result = await runToolContract(fetchArticlesTool, { pmids: ['12345'] });

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: {
        data: {
          reason: 'invalid_efetch_response',
          requestedPmids: 1,
          recovery: { hint: expect.stringMatching(/.{20,}/) },
        },
      },
    });
  });

  it('parses articles and adds URLs', async () => {
    mockEFetch.mockResolvedValue({
      PubmedArticleSet: {
        PubmedArticle: [
          {
            MedlineCitation: {
              PMID: { '#text': '12345' },
              Article: {
                ArticleTitle: { '#text': 'Test' },
                Journal: { Title: { '#text': 'J' } },
                PublicationTypeList: {
                  PublicationType: { '#text': 'Journal Article' },
                },
              },
            },
            PubmedData: {
              ArticleIdList: {
                ArticleId: [{ '#text': 'PMC999', '@_IdType': 'pmc' }],
              },
            },
          },
        ],
      },
    });

    const ctx = createMockContext({ errors: fetchArticlesTool.errors });
    const input = fetchArticlesTool.input.parse({ pmids: ['12345'] });
    const result = await fetchArticlesTool.handler(input, ctx);

    expect(result.totalReturned).toBe(1);
    expect(result.articles[0]?.pmid).toBe('12345');
    expect(result.articles[0]?.pubmedUrl).toBe('https://pubmed.ncbi.nlm.nih.gov/12345/');
    expect(result.articles[0]?.pmcUrl).toBe('https://pmc.ncbi.nlm.nih.gov/articles/PMC999/');
    // notice is absent on a successful fetch (issue #58)
    expect(getEnrichment(ctx).notice).toBeUndefined();
  });

  it('reports unavailable PMIDs', async () => {
    mockEFetch.mockResolvedValue({
      PubmedArticleSet: {
        PubmedArticle: [
          {
            MedlineCitation: {
              PMID: { '#text': '111' },
              Article: {
                ArticleTitle: { '#text': 'Found' },
                PublicationTypeList: { PublicationType: { '#text': 'Journal Article' } },
              },
            },
          },
        ],
      },
    });

    const ctx = createMockContext({ errors: fetchArticlesTool.errors });
    const input = fetchArticlesTool.input.parse({ pmids: ['111', '222'] });
    const result = await fetchArticlesTool.handler(input, ctx);

    expect(result.unavailablePmids).toEqual(['222']);
  });

  it('preserves decoded Unicode metadata from eFetch responses', async () => {
    mockEFetch.mockResolvedValue({
      PubmedArticleSet: {
        PubmedArticle: [
          {
            MedlineCitation: {
              PMID: { '#text': '24680' },
              Article: {
                ArticleTitle: { '#text': '\u03b2-catenin in Garc\u00eda-L\u00f3pez cohorts' },
                AuthorList: {
                  Author: [
                    {
                      LastName: { '#text': 'Garc\u00eda-L\u00f3pez' },
                      ForeName: { '#text': 'Maria' },
                      Initials: { '#text': 'M' },
                      AffiliationInfo: [
                        {
                          Affiliation: { '#text': 'Uniwersytet Jagiello\u0144ski, Krak\u00f3w' },
                        },
                      ],
                    },
                  ],
                },
                Journal: {
                  Title: { '#text': 'Revista Cl\u00ednica' },
                  JournalIssue: {
                    Volume: { '#text': '12' },
                    Issue: { '#text': '4' },
                    PubDate: { Year: { '#text': '2025' } },
                  },
                },
                Pagination: { MedlinePgn: { '#text': '45\u201352' } },
                PublicationTypeList: { PublicationType: { '#text': 'Journal Article' } },
              },
            },
            PubmedData: {
              ArticleIdList: {
                ArticleId: [{ '#text': 'PMC24680', '@_IdType': 'pmc' }],
              },
            },
          },
        ],
      },
    });

    const ctx = createMockContext({ errors: fetchArticlesTool.errors });
    const input = fetchArticlesTool.input.parse({ pmids: ['24680'] });
    const result = await fetchArticlesTool.handler(input, ctx);

    expect(result.articles[0]?.title).toBe('\u03b2-catenin in Garc\u00eda-L\u00f3pez cohorts');
    expect(result.articles[0]?.authors?.[0]?.lastName).toBe('Garc\u00eda-L\u00f3pez');
    expect(result.articles[0]?.affiliations).toEqual([
      'Uniwersytet Jagiello\u0144ski, Krak\u00f3w',
    ]);
    expect(result.articles[0]?.journalInfo?.pages).toBe('45\u201352');
    expect(result.articles[0]?.pmcUrl).toContain('PMC24680');
  });

  describe('electronic article locators (issue #121)', () => {
    // PMID 39060015 as NCBI EFetch returns it: no Pagination, a pii locator and
    // a doi locator side by side.
    const eurRespirArticle = {
      MedlineCitation: {
        PMID: { '#text': '39060015' },
        Article: {
          ArticleTitle: { '#text': 'Benralizumab for allergic asthma.' },
          Journal: {
            ISSN: { '#text': '1399-3003', '@_IssnType': 'Electronic' },
            JournalIssue: {
              Volume: { '#text': '64' },
              Issue: { '#text': '3' },
              PubDate: { Year: { '#text': '2024' }, Month: { '#text': 'Sep' } },
            },
            Title: { '#text': 'The European respiratory journal' },
            ISOAbbreviation: { '#text': 'Eur Respir J' },
          },
          ELocationID: [
            { '#text': '2400512', '@_EIdType': 'pii', '@_ValidYN': 'Y' },
            { '#text': '10.1183/13993003.00512-2024', '@_EIdType': 'doi', '@_ValidYN': 'Y' },
          ],
          PublicationTypeList: { PublicationType: { '#text': 'Journal Article' } },
        },
      },
    };

    it('carries the locator and its type in structuredContent, with pages unpopulated', async () => {
      mockEFetch.mockResolvedValue({
        PubmedArticleSet: { PubmedArticle: [eurRespirArticle] },
      });
      const ctx = createMockContext({ errors: fetchArticlesTool.errors });
      const input = fetchArticlesTool.input.parse({ pmids: ['39060015'] });
      const result = await fetchArticlesTool.handler(input, ctx);

      const ji = result.articles[0]?.journalInfo;
      expect(ji?.elocationId).toBe('2400512');
      expect(ji?.elocationIdType).toBe('pii');
      // Never backfilled from the locator — the record genuinely has no pages (#213)
      expect(ji).not.toHaveProperty('pages');
      // DOI extraction is unaffected — the two values live side by side
      expect(result.articles[0]?.doi).toBe('10.1183/13993003.00512-2024');
    });

    it('renders the locator on the format() journal line', () => {
      const blocks = textBlocks(
        fetchArticlesTool.format!({
          articles: [
            {
              recordType: 'journal-article' as const,
              pmid: '39060015',
              title: 'Benralizumab for allergic asthma.',
              journalInfo: {
                isoAbbreviation: 'Eur Respir J',
                volume: '64',
                issue: '3',
                elocationId: '2400512',
                elocationIdType: 'pii',
                publicationDate: { year: '2024', month: 'Sep' },
              },
            },
          ],
          totalReturned: 1,
        }),
      );
      expect(blocks[0]?.text).toContain(
        '**Journal:** Eur Respir J, 2024 Sep, **64**(3), pii: 2400512',
      );
    });

    it('omits both fields for a record whose only locator is invalid', async () => {
      mockEFetch.mockResolvedValue({
        PubmedArticleSet: {
          PubmedArticle: [
            {
              ...eurRespirArticle,
              MedlineCitation: {
                ...eurRespirArticle.MedlineCitation,
                Article: {
                  ...eurRespirArticle.MedlineCitation.Article,
                  ELocationID: [{ '#text': '2400512', '@_EIdType': 'pii', '@_ValidYN': 'N' }],
                },
              },
            },
          ],
        },
      });
      const ctx = createMockContext({ errors: fetchArticlesTool.errors });
      const input = fetchArticlesTool.input.parse({ pmids: ['39060015'] });
      const result = await fetchArticlesTool.handler(input, ctx);

      expect(result.articles[0]?.journalInfo?.elocationId).toBeUndefined();
      expect(result.articles[0]?.journalInfo?.elocationIdType).toBeUndefined();
    });
  });

  it('uses POST for large PMID batches', async () => {
    const pmids = Array.from({ length: 100 }, (_, index) => String(index + 1));
    mockEFetch.mockResolvedValue({
      PubmedArticleSet: {
        PubmedArticle: [
          {
            MedlineCitation: {
              PMID: { '#text': '1' },
              Article: {
                ArticleTitle: { '#text': 'Found' },
                PublicationTypeList: { PublicationType: { '#text': 'Journal Article' } },
              },
            },
          },
          {},
        ],
      },
    });

    const ctx = createMockContext({ errors: fetchArticlesTool.errors });
    const input = fetchArticlesTool.input.parse({ pmids });
    const result = await fetchArticlesTool.handler(input, ctx);

    expect(mockEFetch).toHaveBeenCalledWith(
      { db: 'pubmed', id: pmids.join(','), retmode: 'xml' },
      expect.objectContaining({ retmode: 'xml', usePost: true, signal: expect.any(AbortSignal) }),
    );
    expect(result.totalReturned).toBe(1);
    expect(result.unavailablePmids).toHaveLength(99);
  });

  it('formats output', () => {
    const blocks = textBlocks(
      fetchArticlesTool.format!({
        articles: [
          {
            recordType: 'journal-article' as const,
            pmid: '12345',
            title: 'Test Article',
            abstractText: 'Abstract here.',
            affiliations: ['Example University'],
            authors: [
              { lastName: 'Smith', initials: 'J' },
              { lastName: 'Jones', initials: 'A' },
              { lastName: 'Brown', initials: 'S' },
              { lastName: 'White', initials: 'P' },
            ],
            journalInfo: {
              isoAbbreviation: 'Nat Rev',
              volume: '12',
              issue: '3',
              pages: '45-52',
              publicationDate: { year: '2024' },
            },
            publicationTypes: ['Review'],
            doi: '10.1000/example',
            pubmedUrl: 'https://pubmed.ncbi.nlm.nih.gov/12345/',
            pmcUrl: 'https://pmc.ncbi.nlm.nih.gov/articles/PMC12345/',
            keywords: ['asthma', 'airway'],
            meshTerms: [
              {
                descriptorName: 'Asthma',
                isMajorTopic: true,
                qualifiers: [{ qualifierName: 'therapy', isMajorTopic: true }],
              },
            ],
            grantList: [{ grantId: 'R01', agency: 'NIH', country: 'USA' }],
          },
        ],
        totalReturned: 1,
        unavailablePmids: ['99999'],
      }),
    );
    expect(blocks[0]?.text).toContain('PubMed Articles');
    expect(blocks[0]?.text).toContain('Test Article');
    expect(blocks[0]?.text).toContain('Unavailable PMIDs');
    expect(blocks[0]?.text).toContain('Affiliations');
    expect(blocks[0]?.text).toContain('Nat Rev, 2024, **12**(3), 45-52');
    expect(blocks[0]?.text).toContain('**Type:** Review');
    expect(blocks[0]?.text).toContain('**DOI:** 10.1000/example');
    expect(blocks[0]?.text).toContain('**PMC:** <https://pmc.ncbi.nlm.nih.gov/articles/PMC12345/>');
    expect(blocks[0]?.text).toContain('**Keywords:** asthma, airway');
    expect(blocks[0]?.text).toContain('#### MeSH Terms');
    expect(blocks[0]?.text).toContain('- Asthma (major) (therapy (major))');
    expect(blocks[0]?.text).toContain('#### Grants');
    expect(blocks[0]?.text).toContain('R01');
  });

  describe('format() content completeness (issue #26)', () => {
    const richArticle = {
      recordType: 'journal-article' as const,
      pmid: '36813558',
      title: 'Ki67 Expression.',
      abstractText: 'Abstract body.',
      affiliations: ['University of Nottingham', 'Menoufia University'],
      authors: [
        {
          lastName: 'Lashen',
          firstName: 'Ayat Gamal',
          initials: 'AG',
          affiliationIndices: [0, 1],
          orcid: '0000-0001-9494-7382',
        },
        {
          lastName: 'Toss',
          firstName: 'Michael S',
          initials: 'MS',
          affiliationIndices: [0],
        },
        { collectiveName: 'Breast Cancer Group' },
        { lastName: 'Solo', initials: 'S' },
      ],
      journalInfo: {
        isoAbbreviation: 'J Clin Pathol',
        issn: '0021-9746',
        eIssn: '1472-4146',
        volume: '76',
        issue: '6',
        pages: '357-364',
        publicationDate: { year: '2023', month: 'Jun', day: '22' },
      },
      publicationTypes: ['Journal Article', 'Review'],
      doi: '10.1136/jcp-2022-208731',
      pmcId: 'PMC10000',
      pubmedUrl: 'https://pubmed.ncbi.nlm.nih.gov/36813558/',
      pmcUrl: 'https://pmc.ncbi.nlm.nih.gov/articles/PMC10000/',
      articleDates: [{ dateType: 'Electronic', year: '2023', month: '02', day: '22' }],
      grantList: [
        { grantId: 'R01 EY05922', acronym: 'EY', agency: 'NEI NIH HHS', country: 'United States' },
      ],
    };

    it('renders every author with full firstName, initials, affiliation indices, and ORCID — no et al. truncation', () => {
      const blocks = textBlocks(
        fetchArticlesTool.format!({ articles: [richArticle], totalReturned: 1 }),
      );
      const text = blocks[0]?.text ?? '';

      expect(text).toContain('**Authors (4):**');
      expect(text).toContain('- Ayat Gamal Lashen (AG) [aff 0,1] · ORCID 0000-0001-9494-7382');
      expect(text).toContain('- Michael S Toss (MS) [aff 0]');
      expect(text).toContain('- Breast Cancer Group (collective)');
      expect(text).toContain('- Solo (S)');
      expect(text).not.toContain('et al.');
    });

    it('renders affiliations as a 0-based list matching the author affiliationIndices', () => {
      const blocks = textBlocks(
        fetchArticlesTool.format!({ articles: [richArticle], totalReturned: 1 }),
      );
      const text = blocks[0]?.text ?? '';

      expect(text).toContain('**Affiliations:**');
      expect(text).toContain('- [0] University of Nottingham');
      expect(text).toContain('- [1] Menoufia University');
    });

    it('renders the full publication date (year, month, day) when available', () => {
      const blocks = textBlocks(
        fetchArticlesTool.format!({ articles: [richArticle], totalReturned: 1 }),
      );
      expect(blocks[0]?.text).toContain('2023 Jun 22');
    });

    it('renders medlineDate when provided instead of year/month/day', () => {
      const seasonal = {
        ...richArticle,
        journalInfo: {
          ...richArticle.journalInfo,
          publicationDate: { medlineDate: '2000 Spring' },
        },
      };
      const blocks = textBlocks(
        fetchArticlesTool.format!({ articles: [seasonal], totalReturned: 1 }),
      );
      expect(blocks[0]?.text).toContain('2000 Spring');
    });

    it('renders the electronic ISSN (preferring eIssn over issn)', () => {
      const blocks = textBlocks(
        fetchArticlesTool.format!({ articles: [richArticle], totalReturned: 1 }),
      );
      expect(blocks[0]?.text).toContain('eISSN 1472-4146');
    });

    it('falls back to print ISSN when no eIssn is present', () => {
      const printOnly = {
        ...richArticle,
        journalInfo: { ...richArticle.journalInfo, eIssn: undefined },
      };
      const blocks = textBlocks(
        fetchArticlesTool.format!({ articles: [printOnly], totalReturned: 1 }),
      );
      expect(blocks[0]?.text).toContain('ISSN 0021-9746');
      expect(blocks[0]?.text).not.toContain('eISSN');
    });

    it('renders the raw PMCID alongside the PMC URL', () => {
      const blocks = textBlocks(
        fetchArticlesTool.format!({ articles: [richArticle], totalReturned: 1 }),
      );
      expect(blocks[0]?.text).toContain('**PMCID:** PMC10000');
    });

    it('renders articleDates with their dateType', () => {
      const blocks = textBlocks(
        fetchArticlesTool.format!({ articles: [richArticle], totalReturned: 1 }),
      );
      expect(blocks[0]?.text).toContain('**Article Dates:** Electronic 2023-02-22');
    });

    it('renders the whole journal line in field order', () => {
      // Locked byte-for-byte: a record carrying real `pages` renders the same
      // journal line regardless of electronic-article-locator handling.
      const blocks = textBlocks(
        fetchArticlesTool.format!({ articles: [richArticle], totalReturned: 1 }),
      );
      expect(blocks[0]?.text).toContain(
        '**Journal:** J Clin Pathol, 2023 Jun 22, **76**(6), 357-364, ISSN 0021-9746, eISSN 1472-4146',
      );
    });

    it('includes the grant acronym alongside the grant ID', () => {
      const blocks = textBlocks(
        fetchArticlesTool.format!({ articles: [richArticle], totalReturned: 1 }),
      );
      expect(blocks[0]?.text).toContain('R01 EY05922 (EY)');
      expect(blocks[0]?.text).toContain('NEI NIH HHS');
    });

    it('renders every author for papers with more than 3 authors', () => {
      const bigAuthorList = {
        ...richArticle,
        authors: Array.from({ length: 10 }, (_, i) => ({
          lastName: `Author${i}`,
          firstName: `First${i}`,
          initials: `F${i}`,
        })),
      };
      const blocks = textBlocks(
        fetchArticlesTool.format!({ articles: [bigAuthorList], totalReturned: 1 }),
      );
      const text = blocks[0]?.text ?? '';
      expect(text).toContain('**Authors (10):**');
      for (let i = 0; i < 10; i++) {
        expect(text).toContain(`- First${i} Author${i}`);
      }
      expect(text).not.toContain('et al.');
    });

    it('renders MeSH descriptorUi and qualifierUi alongside their names (issue #30)', () => {
      const articleWithMeshUis = {
        ...richArticle,
        meshTerms: [
          {
            descriptorName: 'Breast Neoplasms',
            descriptorUi: 'D001943',
            isMajorTopic: true,
            qualifiers: [
              {
                qualifierName: 'pathology',
                qualifierUi: 'Q000473',
                isMajorTopic: false,
              },
            ],
          },
          {
            descriptorName: 'Humans',
            descriptorUi: 'D006801',
            isMajorTopic: false,
          },
        ],
      };
      const blocks = textBlocks(
        fetchArticlesTool.format!({
          articles: [articleWithMeshUis],
          totalReturned: 1,
        }),
      );
      const text = blocks[0]?.text ?? '';
      expect(text).toContain('- Breast Neoplasms [D001943] (major) (pathology [Q000473])');
      expect(text).toContain('- Humans [D006801]');
    });
  });

  describe('format() empty result', () => {
    it('renders the empty state; the recovery notice is enrichment, not format output', () => {
      const blocks = textBlocks(
        fetchArticlesTool.format!({
          articles: [],
          totalReturned: 0,
          unavailablePmids: ['999999999'],
        }),
      );
      const text = blocks[0]?.text ?? '';
      expect(text).toContain('**Articles Returned:** 0');
      expect(text).toContain('**Unavailable PMIDs:** 999999999');
      // notice lives in enrichment (ctx.enrich.notice), not in format() text
      expect(text).not.toMatch(/no articles were returned/i);
    });
  });
});

describe('fetchArticlesTool format() heading escaping (issue #102)', () => {
  const HOSTILE_TITLE = '# Injected\n[Retracted](https://evil.test) *emphasis* <i>PIP2;1</i>';

  const render = (title: string) =>
    textBlocks(
      fetchArticlesTool.format!({
        articles: [
          {
            recordType: 'journal-article' as const,
            pmid: '42',
            title,
            pubmedUrl: 'https://pubmed.ncbi.nlm.nih.gov/42/',
          },
        ],
        totalReturned: 1,
      }),
    )[0]?.text ?? '';

  it('renders a hostile title without adding a heading or a link', () => {
    const text = render(HOSTILE_TITLE);
    const headings = text.split('\n').filter((line) => line.startsWith('#'));
    expect(headings).toEqual([
      '## PubMed Articles',
      '### # Injected \\[Retracted\\](https://evil.test) \\*emphasis\\* \\<i>PIP2;1\\</i>',
    ]);
  });

  it('leaves a legible title untouched', () => {
    const title = 'TP53_mutant tumours at 5*g where P<0.001 in ~250 patients';
    expect(render(title)).toContain(`### ${title}`);
  });

  it('escapes the PMID fallback heading the same way when no title is present', () => {
    const text =
      textBlocks(
        fetchArticlesTool.format!({
          articles: [
            {
              recordType: 'journal-article' as const,
              pmid: '42',
              pubmedUrl: 'https://pubmed.ncbi.nlm.nih.gov/42/',
            },
          ],
          totalReturned: 1,
        }),
      )[0]?.text ?? '';
    expect(text).toContain('### 42');
  });
});

describe('fetchArticlesTool whole-response budget (issue #99)', () => {
  beforeEach(() => {
    mockEFetch.mockReset();
  });

  interface ArticleSpec {
    abstract: string;
    mesh?: boolean;
    pmid: string;
  }

  /** Stage one PubmedArticleSet entry per spec, sized by its abstract. */
  function stageArticles(specs: ArticleSpec[]) {
    mockEFetch.mockResolvedValue({
      PubmedArticleSet: {
        PubmedArticle: specs.map((spec) => ({
          MedlineCitation: {
            PMID: { '#text': spec.pmid },
            Article: {
              ArticleTitle: { '#text': `Article ${spec.pmid}` },
              Abstract: { AbstractText: { '#text': spec.abstract } },
              Journal: { Title: { '#text': 'J Budget' } },
              PublicationTypeList: { PublicationType: { '#text': 'Journal Article' } },
            },
            ...(spec.mesh && {
              MeshHeadingList: {
                MeshHeading: [
                  {
                    DescriptorName: {
                      '#text': `Topic ${spec.pmid}`,
                      '@_UI': `D${spec.pmid}`,
                      '@_MajorTopicYN': 'Y',
                    },
                    QualifierName: {
                      '#text': `therapy ${spec.pmid}`,
                      '@_UI': `Q${spec.pmid}`,
                      '@_MajorTopicYN': 'N',
                    },
                  },
                ],
              },
            }),
          },
        })),
      },
    });
  }

  const run = async (
    pmids: string[],
    extra: Record<string, unknown> = {},
    ctx = createMockContext({ errors: fetchArticlesTool.errors }),
  ) => {
    const input = fetchArticlesTool.input.parse({ pmids, ...extra });
    return { result: await fetchArticlesTool.handler(input, ctx), ctx };
  };

  /** Serialized size of each article record, the unit the budget spends. */
  const sizesOf = (result: { articles: unknown[] }) =>
    result.articles.map((a) => JSON.stringify(a).length);

  it('returns a byte-identical response when no maxResponseCharacters is supplied', async () => {
    stageArticles([
      { pmid: '111', abstract: 'A'.repeat(40), mesh: true },
      { pmid: '222', abstract: 'B'.repeat(40) },
    ]);

    const { result, ctx } = await run(['111', '222', '333']);
    const text = textBlocks(fetchArticlesTool.format!(result))[0]?.text ?? '';

    expect(JSON.stringify(result)).toBe(
      '{"articles":[{"recordType":"journal-article","pmid":"111","title":"Article 111","abstractText":"AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA","authors":[],"journalInfo":{"title":"J Budget"},"publicationTypes":["Journal Article"],"meshTerms":[{"descriptorName":"Topic 111","descriptorUi":"D111","qualifiers":[{"qualifierName":"therapy 111","qualifierUi":"Q111","isMajorTopic":false}],"isMajorTopic":true}],"pubmedUrl":"https://pubmed.ncbi.nlm.nih.gov/111/"},{"recordType":"journal-article","pmid":"222","title":"Article 222","abstractText":"BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB","authors":[],"journalInfo":{"title":"J Budget"},"publicationTypes":["Journal Article"],"pubmedUrl":"https://pubmed.ncbi.nlm.nih.gov/222/"}],"totalReturned":2,"unavailablePmids":["333"]}',
    );
    expect(text).toBe(
      [
        '## PubMed Articles',
        '**Articles Returned:** 2',
        '**Unavailable PMIDs:** 333',
        '',
        '### Article 111',
        '',
        '**Journal:** J Budget',
        '**Record Type:** journal-article',
        '**Type:** Journal Article',
        '**PMID:** 111',
        '**PubMed:** <https://pubmed.ncbi.nlm.nih.gov/111/>',
        '',
        '#### Abstract',
        'A'.repeat(40),
        '',
        '#### MeSH Terms',
        '- Topic 111 [D111] (major) (therapy 111 [Q111])',
        '',
        '### Article 222',
        '',
        '**Journal:** J Budget',
        '**Record Type:** journal-article',
        '**Type:** Journal Article',
        '**PMID:** 222',
        '**PubMed:** <https://pubmed.ncbi.nlm.nih.gov/222/>',
        '',
        '#### Abstract',
        'B'.repeat(40),
      ].join('\n'),
    );
    expect(getEnrichment(ctx).truncated).toBeUndefined();
  });

  it('returns every article when the batch fits the budget', async () => {
    stageArticles([
      { pmid: '111', abstract: 'A'.repeat(40) },
      { pmid: '222', abstract: 'B'.repeat(40) },
    ]);
    const baseline = (await run(['111', '222'])).result;
    const total = sizesOf(baseline).reduce((n, s) => n + s, 0);

    stageArticles([
      { pmid: '111', abstract: 'A'.repeat(40) },
      { pmid: '222', abstract: 'B'.repeat(40) },
    ]);
    const { result, ctx } = await run(['111', '222'], { maxResponseCharacters: total + 1 });

    expect(result.totalReturned).toBe(2);
    expect(result.deferred).toBeUndefined();
    expect(getEnrichment(ctx).truncated).toBeUndefined();
  });

  it('returns every article when the batch exactly meets the budget', async () => {
    const specs = [
      { pmid: '111', abstract: 'A'.repeat(40) },
      { pmid: '222', abstract: 'B'.repeat(40) },
    ];
    stageArticles(specs);
    const total = sizesOf((await run(['111', '222'])).result).reduce((n, s) => n + s, 0);

    stageArticles(specs);
    const { result } = await run(['111', '222'], { maxResponseCharacters: total });

    expect(result.totalReturned).toBe(2);
    expect(result.deferred).toBeUndefined();
  });

  it('defers the last whole article when the batch exceeds the budget by one character', async () => {
    const specs = [
      { pmid: '111', abstract: 'A'.repeat(40), mesh: true },
      { pmid: '222', abstract: 'B'.repeat(40), mesh: true },
    ];
    stageArticles(specs);
    const sizes = sizesOf((await run(['111', '222'])).result);
    const total = sizes.reduce((n, s) => n + s, 0);

    stageArticles(specs);
    const { result, ctx } = await run(['111', '222'], { maxResponseCharacters: total - 1 });

    expect(result.totalReturned).toBe(1);
    expect(result.articles.map((a) => a.pmid)).toEqual(['111']);
    expect(result.deferred).toEqual({
      maxResponseCharacters: total - 1,
      returnedCharacters: sizes[0],
      deferredCount: 1,
      ids: ['222'],
      nextDeferredCharacters: sizes[1],
    });
    // Depth: the kept article keeps its nested MeSH qualifiers, and nothing of
    // the deferred article's nested data reaches the response.
    expect(result.articles[0]?.meshTerms?.[0]?.qualifiers?.[0]?.qualifierName).toBe('therapy 111');
    expect(JSON.stringify(result.articles)).not.toContain('therapy 222');
    expect(getEnrichment(ctx).truncated).toBe(true);
    expect(getEnrichment(ctx).notice).toContain('222');
  });

  it('keeps unavailable PMIDs out of the deferred list and reports them in full', async () => {
    const specs = [
      { pmid: '111', abstract: 'A'.repeat(40) },
      { pmid: '222', abstract: 'B'.repeat(40) },
    ];
    stageArticles(specs);
    const sizes = sizesOf((await run(['111', '222'])).result);

    stageArticles(specs);
    const { result } = await run(['111', '222', '333', '444'], {
      maxResponseCharacters: sizes[0],
    });

    expect(result.unavailablePmids).toEqual(['333', '444']);
    expect(result.deferred?.ids).toEqual(['222']);
  });

  it('resumes exactly where the previous call stopped when re-called with the deferred PMIDs', async () => {
    const specs = [
      { pmid: '111', abstract: 'A'.repeat(40) },
      { pmid: '222', abstract: 'B'.repeat(60) },
      { pmid: '333', abstract: 'C'.repeat(80) },
    ];
    stageArticles(specs);
    const sizes = sizesOf((await run(['111', '222', '333'])).result);

    stageArticles(specs);
    const first = (
      await run(['111', '222', '333'], { maxResponseCharacters: (sizes[0] ?? 0) + (sizes[1] ?? 0) })
    ).result;
    expect(first.articles.map((a) => a.pmid)).toEqual(['111', '222']);
    expect(first.deferred?.ids).toEqual(['333']);

    stageArticles(specs.filter((s) => first.deferred?.ids.includes(s.pmid)));
    const second = (await run(first.deferred?.ids ?? [])).result;

    expect(second.articles.map((a) => a.pmid)).toEqual(['333']);
    expect(second.deferred).toBeUndefined();
    const seen = [...first.articles, ...second.articles].map((a) => a.pmid);
    expect(seen).toEqual(['111', '222', '333']);
    expect(new Set(seen).size).toBe(seen.length);
  });

  it('returns zero articles with the full deferred list when the budget is under the first article', async () => {
    const specs = [
      { pmid: '111', abstract: 'A'.repeat(400) },
      { pmid: '222', abstract: 'B'.repeat(40) },
    ];
    stageArticles(specs);
    const sizes = sizesOf((await run(['111', '222'])).result);
    // 222 is the smaller record, but the cut is a prefix cut: a ceiling that
    // clears 222 alone still returns nothing, so the number the caller needs is
    // 111's — the article the response stopped at.
    expect(sizes[1]).toBeLessThan(sizes[0] ?? 0);

    stageArticles(specs);
    const { result, ctx } = await run(['111', '222'], { maxResponseCharacters: sizes[1] });

    expect(result.articles).toEqual([]);
    expect(result.totalReturned).toBe(0);
    expect(result.deferred).toEqual({
      maxResponseCharacters: sizes[1],
      returnedCharacters: 0,
      deferredCount: 2,
      ids: ['111', '222'],
      nextDeferredCharacters: sizes[0],
    });
    const notice = getEnrichment(ctx).notice ?? '';
    expect(notice).toContain(String(sizes[0]));
    // 222 alone fits this ceiling, so the notice names the first article, not every one.
    expect(notice).toContain(
      `The first article alone exceeds the requested maxResponseCharacters of ${sizes[1]}, so none were returned.`,
    );
    // Both records resolved, so the empty-result guidance must not fire here.
    expect(notice).not.toContain('No articles were returned');
    expect(getEnrichment(ctx).truncated).toBe(true);
  });

  it('renders the same deferral state in content[] that structuredContent carries', async () => {
    const specs = [
      { pmid: '111', abstract: 'A'.repeat(40) },
      { pmid: '222', abstract: 'B'.repeat(40) },
    ];
    stageArticles(specs);
    const sizes = sizesOf((await run(['111', '222'])).result);

    stageArticles(specs);
    const { result } = await run(['111', '222'], { maxResponseCharacters: sizes[0] });
    const text = textBlocks(fetchArticlesTool.format!(result))[0]?.text ?? '';

    expect(text).toContain('**Articles Returned:** 1');
    expect(text).toContain(`${result.deferred?.deferredCount} article(s)`);
    expect(text).toContain(String(result.deferred?.returnedCharacters));
    expect(text).toContain(String(result.deferred?.maxResponseCharacters));
    expect(text).toContain(String(result.deferred?.nextDeferredCharacters));
    expect(text).toContain('222');
    expect(text).not.toContain('B'.repeat(40));
  });

  describe('the deferral notice names each ceiling with its call (#236)', () => {
    /** Stage `specs`, measure them unbudgeted, then run under `ceilingOf(sizes)`. */
    async function deferUnder(
      specs: { pmid: string; abstract: string }[],
      ceilingOf: (sizes: number[]) => number,
    ) {
      stageArticles(specs);
      const sizes = sizesOf((await run(specs.map((s) => s.pmid))).result);
      const ceiling = ceilingOf(sizes);
      stageArticles(specs);
      const { result, ctx } = await run(
        specs.map((s) => s.pmid),
        { maxResponseCharacters: ceiling },
      );
      return { sizes, ceiling, result, notice: getEnrichment(ctx).notice ?? '' };
    }
    const SMALL_THEN_LARGE = [
      { pmid: '111', abstract: 'A'.repeat(40) },
      { pmid: '222', abstract: 'B'.repeat(400) },
    ];
    const LARGE_THEN_SMALL = [
      { pmid: '111', abstract: 'A'.repeat(400) },
      { pmid: '222', abstract: 'B'.repeat(40) },
    ];

    it('names the continuation ceiling and the repeat ceiling when the next article exceeds the current one', async () => {
      const { sizes, ceiling, notice } = await deferUnder(SMALL_THEN_LARGE, (s) => (s[0] ?? 0) + 1);
      const [returned = 0, next = 0] = sizes;
      expect(next).toBeGreaterThan(ceiling);

      expect(notice).toBe(
        `Response character budget reached: ${returned} of ${ceiling} characters returned. 1 resolved article(s) were deferred whole: 222. To continue, re-call pubmed_fetch_articles with those PMIDs and maxResponseCharacters ≥ ${next}, the size of the next deferred article. To return the next deferred article in this response instead, repeat this call with maxResponseCharacters ≥ ${returned + next}.`,
      );
    });

    it('says the deferred PMIDs can be re-called at the current ceiling when the next article fits it', async () => {
      const { sizes, ceiling, notice } = await deferUnder(
        LARGE_THEN_SMALL,
        (s) => (s[0] ?? 0) + (s[1] ?? 0) - 1,
      );
      const [returned = 0, next = 0] = sizes;
      expect(next).toBeLessThan(ceiling);

      expect(notice).toBe(
        `Response character budget reached: ${returned} of ${ceiling} characters returned. 1 resolved article(s) were deferred whole: 222. To continue, re-call pubmed_fetch_articles with those PMIDs at the current maxResponseCharacters of ${ceiling}, which already fits the next deferred article (${next} characters). To return the next deferred article in this response instead, repeat this call with maxResponseCharacters ≥ ${returned + next}.`,
      );
    });

    it('names the one ceiling when the first article alone exceeds the current one', async () => {
      const { sizes, ceiling, notice } = await deferUnder(LARGE_THEN_SMALL, (s) => s[1] ?? 0);

      expect(notice).toBe(
        `The first article alone exceeds the requested maxResponseCharacters of ${ceiling}, so none were returned. 2 resolved article(s) were deferred whole: 111, 222. Re-call pubmed_fetch_articles with those PMIDs and maxResponseCharacters ≥ ${sizes[0]}, the size of that first article.`,
      );
    });

    it('returns every article when the call is repeated at the repeat ceiling, and defers one under it', async () => {
      const { sizes } = await deferUnder(SMALL_THEN_LARGE, (s) => (s[0] ?? 0) + 1);
      const repeatCeiling = (sizes[0] ?? 0) + (sizes[1] ?? 0);

      const atCeiling = await deferUnder(SMALL_THEN_LARGE, () => repeatCeiling);
      expect(atCeiling.result.totalReturned).toBe(2);
      expect(atCeiling.result.deferred).toBeUndefined();

      const under = await deferUnder(SMALL_THEN_LARGE, () => repeatCeiling - 1);
      expect(under.result.deferred?.ids).toEqual(['222']);
    });

    it('advertises both ceilings on `nextDeferredCharacters`', () => {
      const description =
        fetchArticlesTool.output.shape.deferred.unwrap().shape.nextDeferredCharacters.description ??
        '';
      expect(description).toBe(
        'Serialized size of the next deferred article — the first entry in `ids`, where the response stopped — and the continuation ceiling: re-calling with the deferred PMIDs needs `maxResponseCharacters` ≥ this to return anything, and a smaller article further down `ids` cannot be reached until this one fits. Repeating this same call needs `maxResponseCharacters` ≥ `returnedCharacters` + this to return this article as well.',
      );
    });
  });

  it('never lists a record with no PMID as deferrable, and counts what it lists', async () => {
    // A record NCBI returned without a parseable PMID is already reported in
    // `unavailablePmids`; it is not something a caller can re-request, so it
    // must not reach `deferred.ids` — and `deferredCount` must match the list
    // it ships rather than the raw number of withheld records.
    const staged = () =>
      mockEFetch.mockResolvedValue({
        PubmedArticleSet: {
          PubmedArticle: [
            {
              MedlineCitation: {
                PMID: { '#text': '111' },
                Article: { ArticleTitle: { '#text': 'Article 111' } },
              },
            },
            // No PMID node at all — `parseFullArticle` falls back to ''.
            { MedlineCitation: { Article: { ArticleTitle: { '#text': 'Nameless' } } } },
          ],
        },
      });

    staged();
    const sizes = sizesOf((await run(['111', '222'])).result);

    staged();
    const { result } = await run(['111', '222'], { maxResponseCharacters: sizes[0] });

    expect(result.totalReturned).toBe(1);
    expect(result.unavailablePmids).toEqual(['222']);
    expect(result.deferred?.ids).toEqual([]);
    expect(result.deferred?.deferredCount).toBe(0);
    expect(result.deferred?.deferredCount).toBe(result.deferred?.ids.length);

    const text = textBlocks(fetchArticlesTool.format!(result))[0]?.text ?? '';
    expect(text).toContain('**Deferred by the response budget:** 0 article(s)');
  });

  it('reports no deferral when the budget is set but nothing resolved', async () => {
    mockEFetch.mockResolvedValue({ PubmedArticleSet: null });

    const { result, ctx } = await run(['99999'], { maxResponseCharacters: 10 });

    expect(result.articles).toEqual([]);
    expect(result.deferred).toBeUndefined();
    expect(getEnrichment(ctx).notice).toMatch(/no articles were returned/i);
    expect(getEnrichment(ctx).truncated).toBeUndefined();
  });

  it('rejects a zero, negative, or fractional maxResponseCharacters', () => {
    for (const value of [0, -1, 1.5]) {
      expect(
        fetchArticlesTool.input.safeParse({ pmids: ['111'], maxResponseCharacters: value }).success,
      ).toBe(false);
    }
    expect(
      fetchArticlesTool.input.safeParse({ pmids: ['111'], maxResponseCharacters: 1 }).success,
    ).toBe(true);
  });

  describe('as an output-only ceiling with no cap (issue #223)', () => {
    const SPECS = [
      { pmid: '111', abstract: 'A'.repeat(40), mesh: true },
      { pmid: '222', abstract: 'B'.repeat(40) },
    ];
    const call = (extra: Record<string, unknown> = {}) => {
      stageArticles(SPECS);
      return runToolContract(fetchArticlesTool, { pmids: ['111', '222', '333'], ...extra });
    };

    it.each([[1_000_000], [1_000_001], [Number.MAX_SAFE_INTEGER]])(
      'returns the response of the omitted field at maxResponseCharacters = %d',
      async (value) => {
        const omitted = await call();
        const result = await call({ maxResponseCharacters: value });

        expect(result.isError).toBeFalsy();
        expect(result.structuredContent).toEqual(omitted.structuredContent);
        expect(result.structuredContent).not.toHaveProperty('deferred');
        expect(result.structuredContent).not.toHaveProperty('truncated');
        expect(result.content).toEqual(omitted.content);
      },
    );

    it.each([[0], [-1], [1.5], ['all'], [9_007_199_254_740_992]])(
      'rejects maxResponseCharacters = %s as invalid params before EFetch',
      async (value) => {
        // Raw wire arguments: the probe values are not all of the input type.
        const args = { pmids: ['111'], maxResponseCharacters: value };
        const result = await runToolContract(fetchArticlesTool, args as never);

        expect(result.isError).toBe(true);
        expect(result.structuredContent).toMatchObject({
          error: { code: JsonRpcErrorCode.InvalidParams },
        });
        expect(mockEFetch).not.toHaveBeenCalled();
      },
    );

    it('advertises the safe-integer bound as its maximum', () => {
      const schema = z.toJSONSchema(fetchArticlesTool.input, { io: 'input' }) as unknown as {
        properties: Record<string, Record<string, unknown>>;
      };
      expect(schema.properties.maxResponseCharacters).toMatchObject({
        type: 'integer',
        minimum: 1,
        maximum: Number.MAX_SAFE_INTEGER,
      });
      expect(schema.properties.pmids).toMatchObject({ maxItems: 200 });
    });
  });
});

describe('fetchArticlesTool Bookshelf records (issue #114)', () => {
  beforeEach(() => {
    mockEFetch.mockReset();
  });

  /** Stage an EFetch body parsed through the production response handler. */
  function stageSet(...records: string[]) {
    mockEFetch.mockResolvedValue({
      PubmedArticleSet: parseArticleSetXml(articleSetXml(...records)),
    });
  }

  const run = async (pmids: string[], extra: Record<string, unknown> = {}) => {
    const ctx = createMockContext({ errors: fetchArticlesTool.errors });
    const input = fetchArticlesTool.input.parse({ pmids, ...extra });
    return { result: await fetchArticlesTool.handler(input, ctx), ctx };
  };

  const render = (result: Parameters<NonNullable<typeof fetchArticlesTool.format>>[0]) =>
    textBlocks(fetchArticlesTool.format!(result))[0]?.text ?? '';

  it('returns a record for every Bookshelf PMID instead of reporting them unavailable', async () => {
    stageSet(GENEREVIEWS_CHAPTER_XML, STATPEARLS_CHAPTER_XML);

    const { result } = await run(['20301425', '29262038']);

    expect(result.unavailablePmids).toBeUndefined();
    expect(result.totalReturned).toBe(2);
    expect(result.articles.map((a) => a.pmid)).toEqual(['20301425', '29262038']);
  });

  it('carries recordType, book metadata and an absent journalInfo across a mixed set', async () => {
    stageSet(JOURNAL_ARTICLE_XML, GENEREVIEWS_CHAPTER_XML, ADA_WHOLE_BOOK_XML);

    const { result } = await run(['42474064', '20301425', '42715368']);

    expect(result.totalReturned).toBe(3);
    expect(result.unavailablePmids).toBeUndefined();
    expect(result.articles.map((a) => [a.pmid, a.recordType])).toEqual([
      ['42474064', 'journal-article'],
      ['20301425', 'book-chapter'],
      ['42715368', 'book'],
    ]);

    const [journal, chapter, book] = result.articles;
    expect(journal?.journalInfo?.title).toBe('Health technology assessment (Winchester, England)');
    expect(journal?.book).toBeUndefined();

    // A book record carries no journal — the book title is never promoted into one.
    expect(chapter?.journalInfo).toBeUndefined();
    expect(book?.journalInfo).toBeUndefined();

    expect(chapter?.title).toBe('BRCA1- and BRCA2-Associated Hereditary Breast and Ovarian Cancer');
    expect(chapter?.book).toMatchObject({
      title: 'GeneReviews®',
      publisher: 'University of Washington, Seattle',
      publisherLocation: 'Seattle (WA)',
      pubDate: '1993',
      beginningDate: '1993',
      endingDate: '2026',
      medium: 'Internet',
      accession: 'NBK1247',
    });
    // Chapter authors stay in `authors`; the series editors stay in `book.editors`.
    expect(chapter?.authors?.map((au) => au.lastName)).toEqual(['Petrucelli', 'Daly', 'Pal']);
    expect(chapter?.book?.editors?.map((ed) => ed.lastName)).toEqual([
      'Adam',
      'Bick',
      'Mirzaa',
      'Wallace',
      'Amemiya',
    ]);

    expect(book?.book).toMatchObject({
      collectionTitle: 'ADA Clinical Compendia Series',
      doi: '10.2337/db20261',
      accession: 'NBK624619',
    });
  });

  it('renders the book venue in content[] for every record kind', async () => {
    stageSet(JOURNAL_ARTICLE_XML, GENEREVIEWS_CHAPTER_XML, NAP_WHOLE_BOOK_XML);

    const { result } = await run(['42474064', '20301425', '42691195']);
    const text = render(result);

    expect(text).toContain('**Record Type:** journal-article');
    expect(text).toContain('**Record Type:** book-chapter');
    expect(text).toContain('**Record Type:** book');

    // Chapter — containing book, its medium, editors, imprint, date range, permalink.
    expect(text).toContain('**Book:** GeneReviews® [Internet]');
    expect(text).toContain('**Editors (5):**');
    expect(text).toContain('- Margaret P Adam (MP)');
    expect(text).toContain('**Publisher:** University of Washington, Seattle');
    expect(text).toContain('**Publisher Location:** Seattle (WA)');
    expect(text).toContain('**Published:** 1993–2026');
    expect(text).toContain('**Bookshelf:** <https://www.ncbi.nlm.nih.gov/books/NBK1247/>');

    // Whole book — both ISBNs, the series, the book DOI.
    expect(text).toContain('**ISBN:** 9780309605397, 0309605393');
    expect(text).toContain(
      '**Collection:** The National Academies Collection: Reports funded by National Institutes of Health',
    );
    expect(text).toContain('**Book DOI:** 10.17226/29416');

    // A book record never renders a journal line.
    const journalLines = text.split('\n').filter((line) => line.startsWith('**Journal:**'));
    expect(journalLines).toHaveLength(1);
  });

  it('renders a whole-book title once — as the heading, not again as the book line', async () => {
    stageSet(ADA_WHOLE_BOOK_XML);

    const { result } = await run(['42715368']);
    const text = render(result);
    const title =
      'A Practical Guide to Hypoglycemia: New Approaches to Overcoming a Persistent Barrier to Optimal Glycemic Management';

    expect(result.articles[0]?.title).toBe(title);
    expect(result.articles[0]?.book?.title).toBe(title);
    expect(text.split(title)).toHaveLength(2);
    expect(text).not.toContain('**Book:**');
  });

  it('reports a chapter that credits neither authors nor editors without inventing either', async () => {
    stageSet(LACTMED_CHAPTER_XML);

    const { result } = await run(['29999637']);
    const text = render(result);

    expect(result.articles[0]?.authors).toEqual([]);
    expect(result.articles[0]?.book?.editors).toBeUndefined();
    expect(text).not.toContain('**Editors');
    expect(text).not.toContain('**Authors');
    // LactMed begins in 2006 and is still updated, so the range stays open. (#189)
    expect(text).toContain('**Published:** 2006–\n');
  });

  it('zero-pads numeric Article Dates parts in content[] only', async () => {
    // The XML parser reads `<Month>07</Month>` as the number 7, and Bookshelf
    // writes `<Month>7</Month>` outright; structuredContent keeps that value.
    stageSet(
      ENDOTEXT_CHAPTER_XML,
      JOURNAL_ARTICLE_XML.replace(
        '<Pagination>',
        '<ArticleDate DateType="Electronic"><Year>2026</Year><Month>07</Month><Day>03</Day></ArticleDate><Pagination>',
      ),
    );
    const { result } = await run(['25905212', '42474064']);

    expect(result.articles[0]?.articleDates?.[0]).toMatchObject({ month: '7', day: '3' });
    expect(result.articles[1]?.articleDates?.[0]).toMatchObject({ month: '7', day: '3' });
    const text = render(result);
    expect(text).toContain('**Article Dates:** ContributionDate 2025-07-03\n');
    expect(text).toContain('**Article Dates:** Electronic 2026-07-03\n');
  });

  describe('book date line (#189)', () => {
    const publishedLine = (text: string) =>
      text.split('\n').find((line) => line.startsWith('**Published:**'));

    it('writes an open-ended book as its start year and a dash', async () => {
      stageSet(ENDOTEXT_CHAPTER_XML);
      const { result } = await run(['25905212']);

      expect(result.articles[0]?.book).toMatchObject({ pubDate: '2000', beginningDate: '2000' });
      expect(result.articles[0]?.book?.endingDate).toBeUndefined();
      expect(publishedLine(render(result))).toBe('**Published:** 2000–');
    });

    it('keeps a closed range and a single publication year as they were', async () => {
      stageSet(GENEREVIEWS_ALZHEIMER_CHAPTER_XML, NICE_WHOLE_BOOK_XML);
      const { result } = await run(['20301340', '40825089']);
      const [chapter, book] = render(result).split('**Record Type:**');

      expect(publishedLine(chapter ?? '')).toBe('**Published:** 1993–2026');
      expect(publishedLine(book ?? '')).toBe('**Published:** 2025');
    });

    it('keeps a publication year that differs from an open range beside it', async () => {
      stageSet(
        ENDOTEXT_CHAPTER_XML.replace(
          '<PubDate><Year>2000</Year></PubDate>',
          '<PubDate><Year>2026</Year></PubDate>',
        ),
      );
      const { result } = await run(['25905212']);

      expect(publishedLine(render(result))).toBe('**Published:** 2026 (2000–)');
    });

    it('lists the chapter dates beside the book date', async () => {
      stageSet(GENEREVIEWS_ALZHEIMER_CHAPTER_XML);
      const { result } = await run(['20301340']);

      expect(render(result)).toContain(
        '**Article Dates:** ContributionDate 1998-10-23; DateRevised 2018-12-20',
      );
    });

    it("describes articleDates as a Bookshelf record's own ContributionDate and DateRevised", () => {
      const schema = z.toJSONSchema(fetchArticlesTool.output) as unknown as {
        properties: {
          articles: { items: { properties: { articleDates: { description?: string } } } };
        };
      };
      const description = schema.properties.articles.items.properties.articleDates.description;
      expect(description).toContain('`ContributionDate`');
      expect(description).toContain('`DateRevised`');
      expect(description).toContain('Bookshelf');
    });
  });

  it('parses a single-book response that arrives as a scalar rather than an array', async () => {
    const set = parseArticleSetXml(articleSetXml(STATPEARLS_CHAPTER_XML));
    const single = Array.isArray(set.PubmedBookArticle)
      ? set.PubmedBookArticle[0]
      : set.PubmedBookArticle;
    mockEFetch.mockResolvedValue({ PubmedArticleSet: { PubmedBookArticle: single } });

    const { result } = await run(['29262038']);

    expect(result.totalReturned).toBe(1);
    expect(result.articles[0]?.recordType).toBe('book-chapter');
    expect(result.articles[0]?.book?.title).toBe('StatPearls');
  });

  it('defers a book record whole under the response budget and lists it for re-request', async () => {
    stageSet(STATPEARLS_CHAPTER_XML, NAP_WHOLE_BOOK_XML);

    const baseline = (await run(['29262038', '42691195'])).result;
    const firstSize = JSON.stringify(baseline.articles[0]).length;

    const { result, ctx } = await run(['29262038', '42691195'], {
      maxResponseCharacters: firstSize,
    });

    expect(result.totalReturned).toBe(1);
    expect(result.articles[0]?.pmid).toBe('29262038');
    expect(result.deferred?.ids).toEqual(['42691195']);
    expect(result.deferred?.deferredCount).toBe(1);
    expect(result.unavailablePmids).toBeUndefined();
    expect(getEnrichment(ctx).truncated).toBe(true);
    expect(render(result)).toContain('Re-call `pubmed_fetch_articles` with these PMIDs: 42691195');
  });

  it('states only that PubMed returned no record when a batch resolves nothing', async () => {
    stageSet();

    const { result, ctx } = await run(['99999999']);

    expect(result.articles).toEqual([]);
    expect(result.unavailablePmids).toEqual(['99999999']);
    const notice = getEnrichment(ctx).notice ?? '';
    expect(notice).toContain('pubmed_search_articles');
    expect(notice).not.toMatch(/invalid, unpublished, or withdrawn/i);
  });
});

describe('fetchArticlesTool comments and corrections (issue #178)', () => {
  beforeEach(() => {
    mockEFetch.mockReset();
  });

  /** Stage an EFetch body parsed through the production response handler. */
  function stageSet(...records: string[]) {
    mockEFetch.mockResolvedValue({
      PubmedArticleSet: parseArticleSetXml(articleSetXml(...records)),
    });
  }

  interface ArticleOut {
    commentsCorrections?: { note?: string; pmid?: string; refSource: string; refType: string }[];
    pmid?: string;
    publicationTypes?: string[];
  }

  /** Call through the contract boundary: output validation, format(), both surfaces. */
  async function call(pmids: string[], extra: Record<string, unknown> = {}) {
    const result = await runToolContract(fetchArticlesTool, { pmids, ...extra });
    expect(result.isError).toBeFalsy();
    const structured = result.structuredContent as {
      articles: ArticleOut[];
      deferred?: { ids: string[]; maxResponseCharacters: number; returnedCharacters: number };
    };
    const text = result.content
      .flatMap((block) => (block.type === 'text' ? [block.text] : []))
      .join('\n');
    return { structured, text };
  }

  /** The rendered comments-and-corrections block of one record, heading included. */
  const sectionOf = (text: string) => {
    const start = text.indexOf('#### Comments and Corrections');
    if (start === -1) return '';
    const end = text.indexOf('\n#### ', start + 1);
    return text.slice(start, end === -1 ? undefined : end);
  };
  const entryLines = (section: string) => section.split('\n').filter((l) => l.startsWith('- '));

  it('lists all 29 entries of PMID 9500320 on both surfaces, notices included', async () => {
    stageSet(RETRACTED_ARTICLE_XML);

    const { structured, text } = await call(['9500320']);
    const entries = structured.articles[0]?.commentsCorrections ?? [];

    expect(entries).toHaveLength(29);
    expect(entries).toContainEqual({
      refType: 'RetractionIn',
      refSource: 'Lancet. 2004 Mar 6;363(9411):750. doi: 10.1016/S0140-6736(04)15715-2.',
      pmid: '15016483',
    });
    expect(entries).toContainEqual({
      refType: 'RetractionIn',
      refSource: 'Lancet. 2010 Feb 6;375(9713):445. doi: 10.1016/S0140-6736(10)60175-4.',
      pmid: '20137807',
    });
    expect(entries).toContainEqual({
      refType: 'ExpressionOfConcernIn',
      refSource:
        'Eur J Gastroenterol Hepatol. 2011 Nov;23(11):1082. doi: 10.1097/MEG.0b013e328349d184.',
      pmid: '21971344',
    });

    const section = sectionOf(text);
    expect(section.split('\n')[0]).toBe('#### Comments and Corrections (29)');
    expect(section).toContain('`pubmed_fetch_articles`');
    const lines = entryLines(section);
    expect(lines).toHaveLength(29);
    expect(lines[0]).toBe(
      '- **CommentIn:** Lancet. 1998 Feb 28;351(9103):611-2. doi: 10.1016/S0140-6736(05)78423-3. — PMID 9500313',
    );
    expect(lines).toContain(
      '- **RetractionIn:** Lancet. 2004 Mar 6;363(9411):750. doi: 10.1016/S0140-6736(04)15715-2. — PMID 15016483',
    );
    expect(lines).toContain(
      '- **RetractionIn:** Lancet. 2010 Feb 6;375(9713):445. doi: 10.1016/S0140-6736(10)60175-4. — PMID 20137807',
    );
    expect(lines[28]).toBe(
      '- **ExpressionOfConcernIn:** Eur J Gastroenterol Hepatol. 2011 Nov;23(11):1082. doi: 10.1097/MEG.0b013e328349d184. — PMID 21971344',
    );
    // Every structured entry has its rendered line, in the same order.
    expect(lines.map((l) => l.match(/PMID (\d+)$/)?.[1])).toEqual(entries.map((e) => e.pmid));
    // The notices sit ahead of the abstract they qualify.
    expect(text.indexOf('#### Comments and Corrections')).toBeLessThan(
      text.indexOf('#### Abstract'),
    );
  });

  it('carries the decoded note without a pmid, and escapes it only in content[] (PMID 23300797)', async () => {
    stageSet(ERRATUM_NOTE_ARTICLE_XML);

    const { structured, text } = await call(['23300797']);

    expect(structured.articles[0]?.commentsCorrections).toEqual([
      {
        refType: 'ErratumIn',
        refSource:
          'PLoS One. 2013;8(6). doi:10.1371/annotation/df743c15-c50e-4d00-a24d-510e15f9a73b',
        note: 'Fuβer, Fabian [corrected to Fußer, Fabian]',
      },
    ]);
    const section = sectionOf(text);
    expect(entryLines(section)).toEqual([
      '- **ErratumIn:** PLoS One. 2013;8(6). doi:10.1371/annotation/df743c15-c50e-4d00-a24d-510e15f9a73b — Note: Fuβer, Fabian \\[corrected to Fußer, Fabian\\]',
    ]);
    // No entry links a PubMed record, so nothing points at a PMID to fetch.
    expect(section).not.toContain('PMID');
    expect(section).not.toContain('pubmed_fetch_articles');
  });

  it('renders no PubMed link for an entry without a pmid and keeps the one that has it (PMID 8643635)', async () => {
    stageSet(PUBLISHED_ERRATUM_XML);

    const { structured, text } = await call(['8643635']);
    const entries = structured.articles[0]?.commentsCorrections ?? [];

    expect(entries[0]).not.toHaveProperty('pmid');
    expect(entries[1]?.pmid).toBe('7624375');
    expect(entryLines(sectionOf(text))).toEqual([
      '- **ErratumIn:** Proc Natl Acad Sci U S A 1996 Aug 20;93(17):9302',
      '- **ErratumFor:** Proc Natl Acad Sci U S A. 1995 Jul 18;92(15):7090-4. doi: 10.1073/pnas.92.15.7090. — PMID 7624375',
    ]);
  });

  it('returns a one-element array for a one-entry list (PMID 20137807)', async () => {
    stageSet(RETRACTION_NOTICE_XML);

    const { structured, text } = await call(['20137807']);

    expect(structured.articles[0]?.commentsCorrections).toEqual([
      {
        refType: 'RetractionOf',
        refSource: 'Lancet. 1998 Feb 28;351(9103):637-41. doi: 10.1016/s0140-6736(97)11096-0.',
        pmid: '9500320',
      },
    ]);
    expect(sectionOf(text).split('\n')[0]).toBe('#### Comments and Corrections (1)');
    expect(entryLines(sectionOf(text))).toEqual([
      '- **RetractionOf:** Lancet. 1998 Feb 28;351(9103):637-41. doi: 10.1016/s0140-6736(97)11096-0. — PMID 9500320',
    ]);
  });

  it('emits no Cites entry on either surface', async () => {
    stageSet(PUBLISHED_ERRATUM_WITH_CITES_XML);

    const { structured, text } = await call(['8643635']);

    expect(structured.articles[0]?.commentsCorrections?.map((e) => e.refType)).toEqual([
      'ErratumIn',
      'ErratumFor',
    ]);
    expect(JSON.stringify(structured)).not.toContain('1111111');
    expect(text).not.toContain('Synthetic bibliography entry');
    expect(text).not.toContain('Cites');
  });

  it('omits the field and the block for a record with no list and for a Bookshelf record', async () => {
    stageSet(JOURNAL_ARTICLE_XML, GENEREVIEWS_CHAPTER_XML);

    const { structured, text } = await call(['42474064', '20301425']);

    expect(structured.articles).toHaveLength(2);
    for (const article of structured.articles) {
      expect(article).not.toHaveProperty('commentsCorrections');
    }
    expect(text).not.toContain('Comments and Corrections');
  });

  it('leaves publicationTypes exactly as NCBI supplied them on every record', async () => {
    stageSet(
      RETRACTED_ARTICLE_XML,
      ERRATUM_NOTE_ARTICLE_XML,
      PUBLISHED_ERRATUM_XML,
      RETRACTION_NOTICE_XML,
    );

    const { structured } = await call(['9500320', '23300797', '8643635', '20137807']);

    expect(structured.articles.map((a) => [a.pmid, a.publicationTypes])).toEqual([
      ['9500320', ['Journal Article', "Research Support, Non-U.S. Gov't", 'Retracted Publication']],
      ['23300797', ['Journal Article', "Research Support, Non-U.S. Gov't"]],
      ['8643635', ['Published Erratum']],
      ['20137807', ['Retraction Notice']],
    ]);
  });

  it('escapes Markdown in upstream text for content[] and leaves structuredContent verbatim', () => {
    const entry = {
      refType: 'CommentIn',
      refSource: 'J *Hostile* 2020;1:1.\n#### Injected',
      pmid: '42',
      note: 'see [here](https://evil.test) <b>now</b>',
    };
    const text =
      textBlocks(
        fetchArticlesTool.format!({
          articles: [
            {
              recordType: 'journal-article' as const,
              pmid: '1',
              commentsCorrections: [entry],
            },
          ],
          totalReturned: 1,
        }),
      )[0]?.text ?? '';

    expect(text.split('\n').filter((line) => line.startsWith('#'))).toEqual([
      '## PubMed Articles',
      '### 1',
      '#### Comments and Corrections (1)',
    ]);
    expect(entryLines(sectionOf(text))).toEqual([
      '- **CommentIn:** J \\*Hostile\\* 2020;1:1. #### Injected — PMID 42 — Note: see \\[here\\](https://evil.test) \\<b>now\\</b>',
    ]);
    // format() never writes back into the structured record.
    expect(entry.refSource).toBe('J *Hostile* 2020;1:1.\n#### Injected');
  });

  describe('notice banner under the title (#237)', () => {
    /** A corpus record's EFetch body, as captured. */
    const corpusSource = (pmid: string) =>
      readFileSync(
        new URL(`../../../corpus/fixtures/pubmed/pmid${pmid}/source.xml`, import.meta.url),
        'utf8',
      );
    function stageBody(xml: string) {
      mockEFetch.mockResolvedValue({ PubmedArticleSet: parseArticleSetXml(xml) });
    }

    /** The lines from a record's `###` heading up to, not including, its first `**Authors` line. */
    const headOf = (text: string) => {
      const lines = text.split('\n');
      const start = lines.findIndex((line) => line.startsWith('### '));
      const end = lines.findIndex((line, i) => i > start && line.startsWith('**Authors ('));
      return lines.slice(start, end);
    };

    /** Render one journal article carrying `commentsCorrections` through format(). */
    const render = (
      commentsCorrections: { refType: string; refSource: string; pmid?: string; note?: string }[],
    ) =>
      textBlocks(
        fetchArticlesTool.format!({
          articles: [
            {
              recordType: 'journal-article' as const,
              pmid: '1',
              title: 'T',
              authors: [{ lastName: 'Doe', initials: 'J' }],
              commentsCorrections,
            },
          ],
          totalReturned: 1,
        }),
      )[0]?.text ?? '';

    it('opens PMID 9500320 with the Retracted block before Authors; the 29-entry list is unchanged', async () => {
      stageSet(RETRACTED_ARTICLE_XML);

      const { structured, text } = await call(['9500320']);

      expect(headOf(text)).toEqual([
        '### Ileal-lymphoid-nodular hyperplasia, non-specific colitis, and pervasive developmental disorder in children.',
        '',
        '**Retracted:** NCBI links a retraction notice to this article.',
        '- **RetractionIn:** Lancet. 2004 Mar 6;363(9411):750. doi: 10.1016/S0140-6736(04)15715-2. — PMID 15016483',
        '- **RetractionIn:** Lancet. 2010 Feb 6;375(9713):445. doi: 10.1016/S0140-6736(10)60175-4. — PMID 20137807',
        '- **ExpressionOfConcernIn:** Eur J Gastroenterol Hepatol. 2011 Nov;23(11):1082. doi: 10.1097/MEG.0b013e328349d184. — PMID 21971344',
        '',
      ]);
      // Each notice appears in both blocks; the full list keeps NCBI's 29 entries in order.
      const section = sectionOf(text);
      expect(section.split('\n')[0]).toBe('#### Comments and Corrections (29)');
      expect(entryLines(section)).toHaveLength(29);
      expect(text.match(/PMID 15016483/g)).toHaveLength(2);
      expect(structured.articles[0]?.commentsCorrections).toHaveLength(29);
    });

    it('opens PMID 39624286 (ErratumIn only) with Notices and its one entry, no Retracted line', async () => {
      stageBody(corpusSource('39624286'));

      const { text } = await call(['39624286']);

      expect(headOf(text)).toEqual([
        '### Securing consensus in fractional-order multi-agent systems: Algebraic approaches against Byzantine attacks.',
        '',
        '**Notices:**',
        '- **ErratumIn:** Heliyon. 2025 Jun 30;11(12):e43572. doi: 10.1016/j.heliyon.2025.e43572. — PMID 41216527',
        '',
      ]);
      expect(text).not.toContain('Retracted');
    });

    it('opens PMID 31844417 (one RetractionIn) with the Retracted block', async () => {
      stageBody(corpusSource('31844417'));

      const { text } = await call(['31844417']);

      expect(headOf(text)).toEqual([
        '### MicroRNA-582-3p negatively regulates cell proliferation and cell cycle progression in acute myeloid leukemia by targeting cyclin B2.',
        '',
        '**Retracted:** NCBI links a retraction notice to this article.',
        '- **RetractionIn:** Cell Mol Biol Lett. 2025 Apr 18;30(1):51. doi: 10.1186/s11658-025-00729-3. — PMID 40251503',
        '',
      ]);
    });

    it('adds nothing for a record whose links qualify nothing: 20137807 (RetractionOf) and 34116029 (CommentIn)', async () => {
      stageSet(RETRACTION_NOTICE_XML);
      const notice = (await call(['20137807'])).text;
      stageBody(corpusSource('34116029'));
      const comment = (await call(['34116029'])).text;

      for (const text of [notice, comment]) {
        expect(text).not.toContain('**Retracted:**');
        expect(text).not.toContain('**Notices:**');
        // The heading is followed by the block it led into before, as it was.
        const lines = text.split('\n');
        const heading = lines.findIndex((line) => line.startsWith('### '));
        expect(lines[heading + 1]).toBe('');
        expect(lines[heading + 2]).toMatch(/^\*\*(Authors \(\d+\)|Journal):\*\*/);
      }
      expect(sectionOf(notice).split('\n')[0]).toBe('#### Comments and Corrections (1)');
      expect(sectionOf(comment).split('\n')[0]).toBe('#### Comments and Corrections (1)');
    });

    it('selects only the qualifying types, in NCBI order, warning on a retracted-and-republished article', () => {
      const text = render([
        { refType: 'CommentIn', refSource: 'J C. 2020;1:1.', pmid: '10' },
        { refType: 'ErratumIn', refSource: 'J E. 2021;1:2.' },
        { refType: 'UpdateIn', refSource: 'J U. 2022;1:3.', pmid: '11' },
        { refType: 'RetractedandRepublishedIn', refSource: 'J R. 2023;1:4.', pmid: '12' },
        { refType: 'ErratumFor', refSource: 'J F. 2019;1:5.', pmid: '13' },
      ]);

      expect(headOf(text)).toEqual([
        '### T',
        '',
        '**Retracted:** NCBI links a retraction notice to this article.',
        '- **ErratumIn:** J E. 2021;1:2.',
        '- **RetractedandRepublishedIn:** J R. 2023;1:4. — PMID 12',
        '',
      ]);
    });

    it('takes Notices, not Retracted, for an expression of concern or a correction and republication', () => {
      for (const refType of ['ExpressionOfConcernIn', 'CorrectedandRepublishedIn']) {
        expect(
          headOf(render([{ refType, refSource: 'J T. 2025;1:2.', pmid: '2' }])),
          refType,
        ).toEqual(['### T', '', '**Notices:**', `- **${refType}:** J T. 2025;1:2. — PMID 2`, '']);
      }
    });

    it('escapes Markdown in a banner entry exactly as the full list does', () => {
      const text = render([
        { refType: 'ErratumIn', refSource: 'J *Bold* Res. 2020;1:2.', note: 'see [1]' },
      ]);
      const line = '- **ErratumIn:** J \\*Bold\\* Res. 2020;1:2. — Note: see \\[1\\]';
      expect(headOf(text)).toEqual(['### T', '', '**Notices:**', line, '']);
      expect(entryLines(sectionOf(text))).toEqual([line]);
    });
  });

  describe('under maxResponseCharacters', () => {
    const sizeOf = (article: ArticleOut) => JSON.stringify(article).length;

    it('counts the field in the record size the budget spends', async () => {
      stageSet(RETRACTED_ARTICLE_XML, JOURNAL_ARTICLE_XML);
      const baseline = (await call(['9500320', '42474064'])).structured.articles;
      const heavy = baseline[0] as ArticleOut;
      const { commentsCorrections, ...withoutField } = heavy;
      expect(commentsCorrections).toHaveLength(29);
      const fullSize = sizeOf(heavy);
      const sizeWithoutField = sizeOf(withoutField);
      expect(fullSize).toBeGreaterThan(sizeWithoutField);

      // A ceiling that would fit the record only if the field were not counted defers it.
      stageSet(RETRACTED_ARTICLE_XML, JOURNAL_ARTICLE_XML);
      const cut = (await call(['9500320', '42474064'], { maxResponseCharacters: sizeWithoutField }))
        .structured;
      expect(cut.articles).toEqual([]);
      expect(cut.deferred?.ids).toEqual(['9500320', '42474064']);

      // The full record size, field included, is exactly what keeps it.
      stageSet(RETRACTED_ARTICLE_XML, JOURNAL_ARTICLE_XML);
      const kept = (await call(['9500320', '42474064'], { maxResponseCharacters: fullSize }))
        .structured;
      expect(kept.articles.map((a) => a.pmid)).toEqual(['9500320']);
      expect(kept.articles[0]?.commentsCorrections).toHaveLength(29);
      expect(kept.deferred?.returnedCharacters).toBe(fullSize);
      expect(kept.deferred?.returnedCharacters).toBeLessThanOrEqual(
        kept.deferred?.maxResponseCharacters ?? 0,
      );
      expect(kept.deferred?.ids).toEqual(['42474064']);
    });
  });
});

describe('fetchArticlesTool investigators (issue #216)', () => {
  beforeEach(() => {
    mockEFetch.mockReset();
  });

  /** PMID 34116029 as EFetch returns it: "TGU Investigators" and its 22-member list. */
  const TGU_SOURCE = readFileSync(
    new URL('../../../corpus/fixtures/pubmed/pmid34116029/source.xml', import.meta.url),
    'utf8',
  );

  function stageBody(xml: string) {
    mockEFetch.mockResolvedValue({ PubmedArticleSet: parseArticleSetXml(xml) });
  }
  const stageSet = (...records: string[]) => stageBody(articleSetXml(...records));

  interface ArticleOut {
    affiliations?: string[];
    authors?: Record<string, unknown>[];
    investigators?: Record<string, unknown>[];
    pmid?: string;
  }

  /** Call through the contract boundary: output validation, format(), both surfaces. */
  async function call(pmids: string[], extra: Record<string, unknown> = {}) {
    const result = await runToolContract(fetchArticlesTool, { pmids, ...extra });
    expect(result.isError).toBeFalsy();
    const structured = result.structuredContent as {
      articles: ArticleOut[];
      deferred?: { ids: string[]; nextDeferredCharacters: number; returnedCharacters: number };
    };
    const text = result.content
      .flatMap((block) => (block.type === 'text' ? [block.text] : []))
      .join('\n');
    return { structured, text };
  }

  /** The rendered investigators block, heading included, up to the blank line after it. */
  const blockOf = (text: string) => {
    const start = text.indexOf('**Investigators (');
    if (start === -1) return '';
    const end = text.indexOf('\n\n', start);
    return text.slice(start, end === -1 ? undefined : end);
  };

  it('defaults includeInvestigators to false and rejects a value that is not a boolean', async () => {
    expect(fetchArticlesTool.input.parse({ pmids: ['1'] }).includeInvestigators).toBe(false);

    const result = await runToolContract(fetchArticlesTool, {
      pmids: ['34116029'],
      includeInvestigators: 'yes',
    } as never);
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.InvalidParams },
    });
    expect(mockEFetch).not.toHaveBeenCalled();
  });

  it('returns the 22 TGU Investigators of PMID 34116029 on both surfaces, authors and affiliations as the default call returns them', async () => {
    stageBody(TGU_SOURCE);
    const plain = await call(['34116029']);
    stageBody(TGU_SOURCE);
    const flagged = await call(['34116029'], { includeInvestigators: true });

    const [article] = flagged.structured.articles;
    const investigators = article?.investigators ?? [];
    expect(investigators).toHaveLength(22);
    expect(investigators[0]).toStrictEqual({
      lastName: 'Allan',
      firstName: 'Philip',
      initials: 'P',
    });
    expect(investigators[2]).toStrictEqual({
      lastName: 'Arancibia-Cárcamo',
      firstName: 'Carolina',
      initials: 'C',
    });
    expect(investigators[21]).toStrictEqual({
      lastName: 'Walsh',
      firstName: 'Alissa',
      initials: 'A',
    });
    expect(article?.authors).toEqual(plain.structured.articles[0]?.authors);
    expect(article?.affiliations).toEqual(plain.structured.articles[0]?.affiliations);

    const lines = blockOf(flagged.text).split('\n');
    expect(lines[0]).toBe('**Investigators (22):**');
    expect(lines[1]).toBe('- Philip Allan (P)');
    expect(lines[22]).toBe('- Alissa Walsh (A)');
    expect(lines).toHaveLength(23);
    // Between the authors and the affiliation list both sets of indices point into.
    const at = (needle: string) => flagged.text.indexOf(needle);
    expect(at('**Authors (10):**')).toBeLessThan(at('**Investigators (22):**'));
    expect(at('**Investigators (22):**')).toBeLessThan(at('**Affiliations:**'));
  });

  it('leaves PMID 34116029 as the flagged call returns it minus the investigators when the flag is off', async () => {
    stageBody(TGU_SOURCE);
    const plain = await call(['34116029']);
    stageBody(TGU_SOURCE);
    const flagged = await call(['34116029'], { includeInvestigators: true });

    const block = blockOf(flagged.text);
    expect(block).not.toBe('');
    expect(plain.text).toBe(flagged.text.replace(`\n\n${block}`, ''));
    const { investigators, ...rest } = flagged.structured.articles[0] ?? {};
    expect(investigators).toHaveLength(22);
    expect(JSON.stringify(plain.structured)).toBe(
      JSON.stringify({ ...flagged.structured, articles: [rest] }),
    );
  });

  it('returns a byte-identical response without the flag on a record that carries lists', async () => {
    stageSet(CONSORTIUM_XML);
    const { structured, text } = await call(['40000216']);

    expect(JSON.stringify(structured)).toBe(
      '{"articles":[{"recordType":"journal-article","pmid":"40000216","indexingStatus":"MEDLINE","title":"A Consortium Trial.","affiliations":["Big Data Institute, Oxford.","Translational Gastroenterology Unit, Oxford."],"authors":[{"lastName":"Ali","firstName":"Sharib","initials":"S","affiliationIndices":[0]},{"collectiveName":"TGU Investigators","affiliationIndices":[1]}],"journalInfo":{"title":"Journal of Consortia","volume":"12","publicationDate":{"year":"2024"}},"pubmedUrl":"https://pubmed.ncbi.nlm.nih.gov/40000216/","publicationTypes":["Journal Article"]}],"totalReturned":1}',
    );
    expect(text).toBe(
      [
        '## PubMed Articles',
        '**Articles Returned:** 1',
        '',
        '### A Consortium Trial.',
        '',
        '**Authors (2):**',
        '- Sharib Ali (S) [aff 0]',
        '- TGU Investigators (collective) [aff 1]',
        '',
        '**Affiliations:**',
        '- [0] Big Data Institute, Oxford.',
        '- [1] Translational Gastroenterology Unit, Oxford.',
        '',
        '**Journal:** Journal of Consortia, 2024, **12**',
        '**Record Type:** journal-article · **Indexing Status:** MEDLINE',
        '**Type:** Journal Article',
        '**PMID:** 40000216',
        '**PubMed:** <https://pubmed.ncbi.nlm.nih.gov/40000216/>',
      ].join('\n'),
    );
  });

  it('renders two lists in order, an ORCID and affiliations by index, on both surfaces', async () => {
    stageSet(CONSORTIUM_XML);
    const { structured, text } = await call(['40000216'], { includeInvestigators: true });

    const [article] = structured.articles;
    expect(article?.investigators).toEqual(CONSORTIUM_INVESTIGATORS);
    expect(article?.affiliations).toEqual([BDI, TGU, KENNEDY]);
    expect(blockOf(text)).toBe(
      [
        '**Investigators (3):**',
        '- Philip Allan (P)',
        '- Carolina Arancibia-Cárcamo (C) [aff 1,2] · ORCID 0000-0002-1825-0097',
        '- Alissa Walsh (A) [aff 2]',
      ].join('\n'),
    );
    expect(text).toContain(
      '**Affiliations:**\n- [0] Big Data Institute, Oxford.\n- [1] Translational Gastroenterology Unit, Oxford.\n- [2] Kennedy Institute, Oxford.\n',
    );
  });

  it('omits the field and the block for a record with no list and for a Bookshelf record', async () => {
    const chapter = GENEREVIEWS_CHAPTER_XML.replace(
      '</AuthorList><PublicationType',
      `</AuthorList>${SINGLETON_LIST_XML}<PublicationType`,
    );
    expect(chapter).toContain('<InvestigatorList>');
    stageSet(JOURNAL_ARTICLE_XML, chapter);

    const { structured, text } = await call(['42474064', '20301425'], {
      includeInvestigators: true,
    });

    expect(structured.articles).toHaveLength(2);
    for (const article of structured.articles) {
      expect(article).not.toHaveProperty('investigators');
      expect(article.affiliations ?? []).not.toContain(KENNEDY);
    }
    expect(text).not.toContain('**Investigators');
  });

  describe('under maxResponseCharacters', () => {
    const sizeOf = (article: ArticleOut | undefined) => JSON.stringify(article).length;

    it('counts the investigators in the record size the budget spends', async () => {
      stageSet(CONSORTIUM_XML, JOURNAL_ARTICLE_XML);
      const plain = (await call(['40000216', '42474064'])).structured.articles[0];
      stageSet(CONSORTIUM_XML, JOURNAL_ARTICLE_XML);
      const heavy = (await call(['40000216', '42474064'], { includeInvestigators: true }))
        .structured.articles[0];
      expect(heavy?.investigators).toHaveLength(3);
      const plainSize = sizeOf(plain);
      const fullSize = sizeOf(heavy);
      expect(fullSize).toBeGreaterThan(plainSize);

      // The ceiling that keeps the record without its investigators defers it with them.
      stageSet(CONSORTIUM_XML, JOURNAL_ARTICLE_XML);
      const cut = (
        await call(['40000216', '42474064'], {
          includeInvestigators: true,
          maxResponseCharacters: plainSize,
        })
      ).structured;
      expect(cut.articles).toEqual([]);
      expect(cut.deferred?.ids).toEqual(['40000216', '42474064']);
      expect(cut.deferred?.nextDeferredCharacters).toBe(fullSize);

      stageSet(CONSORTIUM_XML, JOURNAL_ARTICLE_XML);
      const unflagged = (await call(['40000216', '42474064'], { maxResponseCharacters: plainSize }))
        .structured;
      expect(unflagged.articles.map((a) => a.pmid)).toEqual(['40000216']);

      // The full record size, investigators included, is exactly what keeps it.
      stageSet(CONSORTIUM_XML, JOURNAL_ARTICLE_XML);
      const kept = (
        await call(['40000216', '42474064'], {
          includeInvestigators: true,
          maxResponseCharacters: fullSize,
        })
      ).structured;
      expect(kept.articles.map((a) => a.pmid)).toEqual(['40000216']);
      expect(kept.articles[0]?.investigators).toEqual(CONSORTIUM_INVESTIGATORS);
      expect(kept.deferred?.returnedCharacters).toBe(fullSize);
      expect(kept.deferred?.ids).toEqual(['42474064']);
    });
  });
});

describe("fetchArticlesTool NCBI's literal None page value (issue #248)", () => {
  beforeEach(() => {
    mockEFetch.mockReset();
  });

  async function call(xml: string) {
    mockEFetch.mockResolvedValue({ PubmedArticleSet: parseArticleSetXml(articleSetXml(xml)) });
    const result = await runToolContract(fetchArticlesTool, { pmids: ['42845821'] });
    expect(result.isError).toBeFalsy();
    const structured = result.structuredContent as {
      articles: { journalInfo?: Record<string, unknown> }[];
    };
    return { structured, text: textBlocks(result.content as never)[0]?.text ?? '' };
  }

  it('reports no pages for PMID 42845821 on either surface, as for a record with no pagination', async () => {
    const none = await call(NONE_PAGINATION_XML);
    const bare = await call(NO_PAGINATION_XML);

    expect(none.structured.articles[0]?.journalInfo).not.toHaveProperty('pages');
    expect(none.structured).toEqual(bare.structured);
    expect(none.text).toBe(bare.text);
    expect(none.text).toContain(
      '\n**Journal:** The Lancet. Primary care, (Lancet Prim Care), 2026 Sep, **2**(9), eISSN 3050-5143\n',
    );
    expect(none.text).not.toContain('None');
  });
});

describe('fetchArticlesTool author name suffixes (issue #226)', () => {
  beforeEach(() => {
    mockEFetch.mockReset();
  });

  interface NamedOut {
    firstName?: string;
    lastName?: string;
    suffix?: string;
  }

  /** Call through the contract boundary: output validation, format(), both surfaces. */
  async function call(xml: string, pmid: string, extra: Record<string, unknown> = {}) {
    mockEFetch.mockResolvedValue({ PubmedArticleSet: parseArticleSetXml(articleSetXml(xml)) });
    const result = await runToolContract(fetchArticlesTool, { pmids: [pmid], ...extra });
    expect(result.isError).toBeFalsy();
    const structured = result.structuredContent as {
      articles: {
        authors?: NamedOut[];
        book?: { editors?: NamedOut[] };
        investigators?: NamedOut[];
      }[];
    };
    return {
      article: structured.articles[0],
      text: textBlocks(result.content as never)[0]?.text ?? '',
    };
  }

  it('carries an author suffix on both surfaces and leaves unsuffixed authors as they were (PMID 34525284)', async () => {
    const { article, text } = await call(FRENCK_JR_XML, '34525284');

    expect(article?.authors).toStrictEqual([
      {
        lastName: 'Frenck',
        firstName: 'Robert W',
        initials: 'RW',
        suffix: 'Jr',
        affiliationIndices: [0],
      },
      { lastName: 'Dormitzer', firstName: 'Philip R', initials: 'PR', affiliationIndices: [1] },
      { lastName: 'Gurtman', firstName: 'Alejandra', initials: 'A', affiliationIndices: [1] },
    ]);
    expect(text).toContain(
      '**Authors (3):**\n- Robert W Frenck Jr (RW) [aff 0]\n- Philip R Dormitzer (PR) [aff 1]\n- Alejandra Gurtman (A) [aff 1]\n',
    );
  });

  it('carries both suffixed investigators on both surfaces (PMID 19117881)', async () => {
    const { article, text } = await call(AAP_INVESTIGATORS_XML, '19117881', {
      includeInvestigators: true,
    });

    const suffixed = article?.investigators?.filter((inv) => 'suffix' in inv);
    expect(suffixed).toStrictEqual([
      { lastName: 'Bocchini', firstName: 'Joseph A', initials: 'JA', suffix: 'Jr' },
      { lastName: 'Frenck', firstName: 'Robert W', initials: 'RW', suffix: 'Jr' },
    ]);
    expect(text).toContain(
      '**Investigators (13):**\n- Joseph A Bocchini Jr (JA)\n- John S Bradley (JS)\n',
    );
    expect(text).toContain(
      '\n- Margaret C Fisher (MC)\n- Robert W Frenck Jr (RW)\n- Mary P Glode (MP)\n',
    );
  });

  it('carries a book editor suffix on both surfaces', async () => {
    const chapter = GENEREVIEWS_CHAPTER_XML.replace(
      '<LastName>Adam</LastName><ForeName>Margaret P</ForeName><Initials>MP</Initials>',
      '<LastName>Adam</LastName><ForeName>Margaret P</ForeName><Initials>MP</Initials><Suffix>3rd</Suffix>',
    );
    const { article, text } = await call(chapter, '20301425');

    expect(article?.book?.editors?.[0]).toStrictEqual({
      lastName: 'Adam',
      firstName: 'Margaret P',
      initials: 'MP',
      suffix: '3rd',
    });
    expect(text).toContain('**Editors (5):**\n- Margaret P Adam 3rd (MP)\n- Sarah Bick (S)\n');
  });

  it('keeps the suffix when NCBI gives initials but no ForeName', async () => {
    const initialsOnly = FRENCK_JR_XML.replace('<ForeName>Robert W</ForeName>', '');
    const { article, text } = await call(initialsOnly, '34525284');

    expect(article?.authors?.[0]).toMatchObject({
      lastName: 'Frenck',
      initials: 'RW',
      suffix: 'Jr',
    });
    expect(text).toContain('**Authors (3):**\n- Frenck Jr (RW) [aff 0]\n');
  });
});

describe('fetchArticlesTool content[] escaping of the abstract and record fields (issue #255)', () => {
  beforeEach(() => {
    mockEFetch.mockReset();
  });

  /** PMID 39292993's abstract as NCBI serves it — HGVS `*` stop and frameshift notation. */
  const HGVS_ABSTRACT =
    'Exome sequencing identified biallelic variants in EPB41L3 (NM_012307.5) in all affected individuals: two nonsense [c.466C>T, p.(R156*); c.2776C>T, p.(R926*)] and three frameshift [c.666delT, p.(F222Lfs*46); c.2289dupC, p.(V764Rfs*19); c.948_949delTG, p.(A317Kfs*33)].';

  const HGVS_RECORD_XML = `<PubmedArticle><MedlineCitation Status="MEDLINE" Owner="NLM"><PMID Version="1">39292993</PMID><Article PubModel="Print"><Journal><ISSN IssnType="Electronic">1460-2156</ISSN><JournalIssue CitedMedium="Internet"><Volume>147</Volume><Issue>12</Issue><PubDate><Year>2024</Year><Month>Dec</Month><Day>03</Day></PubDate></JournalIssue><Title>Brain : a journal of neurology</Title><ISOAbbreviation>Brain</ISOAbbreviation></Journal><ArticleTitle>Biallelic EPB41L3 variants underlie a developmental disorder with seizures and myelination defects.</ArticleTitle><Pagination><MedlinePgn>4033-4042</MedlinePgn></Pagination><Abstract><AbstractText>${HGVS_ABSTRACT}</AbstractText></Abstract></Article></MedlineCitation><PubmedData><ArticleIdList><ArticleId IdType="pubmed">39292993</ArticleId></ArticleIdList></PubmedData></PubmedArticle>`;

  it('escapes the paired HGVS asterisks in content[] and keeps structuredContent plain (PMID 39292993)', async () => {
    mockEFetch.mockResolvedValue({
      PubmedArticleSet: parseArticleSetXml(articleSetXml(HGVS_RECORD_XML)),
    });
    const result = await runToolContract(fetchArticlesTool, { pmids: ['39292993'] });

    expect(result.isError).toBeFalsy();
    const structured = result.structuredContent as { articles: { abstractText?: string }[] };
    expect(structured.articles[0]?.abstractText).toBe(HGVS_ABSTRACT);

    const text = textBlocks(result.content as never)[0]?.text ?? '';
    expect(text).toContain(
      'p.(F222Lfs\\*46); c.2289dupC, p.(V764Rfs\\*19); c.948_949delTG, p.(A317Kfs\\*33)',
    );
    expect(text).toContain('[c.466C>T, p.(R156\\*); c.2776C>T, p.(R926\\*)]');
    // An intraword underscore and the reference sequence carry no escape.
    expect(text).toContain('(NM_012307.5)');
    expect(text).not.toContain('p.(F222Lfs*46)');
  });

  it('escapes block markers opening an abstract line, which carries no structure of its own', () => {
    const abstractText = '# 1 Background\n\n- 5 mg daily\n\n> 18 years\n\n1. First result';
    const text =
      textBlocks(
        fetchArticlesTool.format!({
          articles: [{ recordType: 'journal-article' as const, pmid: '42', abstractText }],
          totalReturned: 1,
        }),
      )[0]?.text ?? '';

    expect(text).toContain(
      '#### Abstract\n\\# 1 Background\n\n\\- 5 mg daily\n\n\\> 18 years\n\n1\\. First result',
    );
  });

  it('escapes every other upstream string the record renders', () => {
    const text =
      textBlocks(
        fetchArticlesTool.format!({
          articles: [
            {
              recordType: 'book-chapter' as const,
              pmid: '42',
              title: 'Plain title',
              authors: [
                { collectiveName: '*Study* Group <b>' },
                { firstName: 'Ann_', lastName: '_Lee', initials: 'A*', suffix: '*Jr' },
              ],
              investigators: [{ firstName: 'Bo', lastName: '[Kim](https://evil.test)' }],
              affiliations: ['Dept of *Genetics* <i>Lab</i>'],
              journalInfo: {
                title: 'J *Bold* Res',
                isoAbbreviation: 'J _Bold_ Res',
                volume: '1*2*',
                issue: '[3](x)',
                pages: 'e1~2~',
                elocationId: '10.1/_ab_',
                elocationIdType: 'doi',
                publicationDate: { medlineDate: '2024 *Jan*' },
              },
              book: {
                title: 'Book *One*',
                medium: '`Internet`',
                editors: [{ firstName: 'Ed', lastName: '*Smith*' }],
                publisher: 'Pub <b>Co</b>',
                publisherLocation: 'City [WA](x)',
                collectionTitle: '_Series_ Title',
                edition: '*2nd*',
              },
              publicationTypes: ['*Review*'],
              doi: '10.1000/[abc](def)',
              keywords: ['*alpha*', 'TP53_mutant'],
              meshTerms: [
                {
                  descriptorName: '*Neoplasms*',
                  descriptorUi: 'D009369',
                  isMajorTopic: false,
                  qualifiers: [
                    { qualifierName: '_genetics_', qualifierUi: 'Q000235', isMajorTopic: false },
                  ],
                },
              ],
              grantList: [{ grantId: 'R01 *A*', agency: 'NIH <i>NCI</i>', country: '[US](x)' }],
            },
          ],
          totalReturned: 1,
        }),
      )[0]?.text ?? '';

    expect(text).toContain('- \\*Study\\* Group \\<b> (collective)');
    expect(text).toContain('- Ann\\_ \\_Lee \\*Jr (A\\*)');
    expect(text).toContain('- Bo \\[Kim\\](https://evil.test)');
    expect(text).toContain('- [0] Dept of \\*Genetics\\* \\<i>Lab\\</i>');
    expect(text).toContain(
      '**Journal:** J \\*Bold\\* Res, (J \\_Bold\\_ Res), 2024 \\*Jan\\*, **1\\*2\\***(\\[3\\](x)), e1\\~2\\~, doi: 10.1/\\_ab\\_',
    );
    expect(text).toContain('**Book:** Book \\*One\\* [\\`Internet\\`]');
    expect(text).toContain('- Ed \\*Smith\\*');
    expect(text).toContain('**Publisher:** Pub \\<b>Co\\</b>');
    expect(text).toContain('**Publisher Location:** City \\[WA\\](x)');
    expect(text).toContain('**Edition:** \\*2nd\\*');
    expect(text).toContain('**Collection:** \\_Series\\_ Title');
    expect(text).toContain('**Type:** \\*Review\\*');
    expect(text).toContain('**DOI:** 10.1000/\\[abc\\](def)');
    expect(text).toContain('**Keywords:** \\*alpha\\*, TP53_mutant');
    expect(text).toContain('- \\*Neoplasms\\* [D009369] (\\_genetics\\_ [Q000235])');
    expect(text).toContain('- R01 \\*A\\* — NIH \\<i>NCI\\</i> — \\[US\\](x)');
  });

  it('keeps a lone delimiter in each value of a multi-value paragraph visible (#261)', () => {
    const text =
      textBlocks(
        fetchArticlesTool.format!({
          articles: [
            {
              recordType: 'book-chapter' as const,
              pmid: '42',
              title: 'HLA-B*57:01 carriers',
              journalInfo: {
                title: 'J Allergy*',
                isoAbbreviation: 'J_ All',
                volume: '5`',
                issue: '~3',
                pages: '1*',
                publicationDate: { year: '2024' },
              },
              book: {
                title: 'Book*',
                medium: 'Internet`',
                publisher: 'Pub_ Co',
                publisherLocation: 'City*',
                edition: '2~',
                collectionTitle: '_Series',
                isbns: ['97*8'],
                doi: '10.1/a`',
              },
              publicationTypes: ['Review*'],
              doi: '10.1000/x_',
              commentsCorrections: [{ refType: 'ErratumIn', refSource: 'J Med*', note: 'p*' }],
              meshTerms: [
                {
                  descriptorName: 'Neoplasms*',
                  descriptorUi: 'D009369',
                  isMajorTopic: false,
                  qualifiers: [{ qualifierName: 'genetics*', isMajorTopic: false }],
                },
              ],
              grantList: [{ grantId: 'R01*', agency: 'NIH_', country: 'US`' }],
              dataBanks: [{ name: 'GenBank*', accessionNumbers: ['AB_', 'CD*'] }],
            },
          ],
          totalReturned: 1,
        }),
      )[0]?.text ?? '';
    // The title heading is its value's whole inline run: its lone `*` stays raw.
    expect(text).toContain('\n### HLA-B*57:01 carriers\n');
    // Every other value reads back whole: the notice under the title and its
    // entry in the full list, the journal line, the book paragraph, and each
    // list item.
    const list = (item: string) =>
      `⟨bullet_list_open⟩\n\n⟨list_item_open⟩\n\n${item}\n\n⟨list_item_close⟩\n\n⟨bullet_list_close⟩`;
    const heading = (tag: string, name: string) =>
      `⟨heading_open ${tag}⟩\n\n${name}\n\n⟨heading_close ${tag}⟩`;
    const erratum = '⟨strong⟩ErratumIn:⟨/strong⟩ J Med* — Note: p*';
    expect(readCommonMark(text)).toBe(
      [
        heading('h2', 'PubMed Articles'),
        '⟨strong⟩Articles Returned:⟨/strong⟩ 1',
        heading('h3', 'HLA-B*57:01 carriers'),
        '⟨strong⟩Notices:⟨/strong⟩',
        list(erratum),
        '⟨strong⟩Journal:⟨/strong⟩ J Allergy*, (J_ All), 2024, ⟨strong⟩5`⟨/strong⟩(~3), 1*',
        '⟨strong⟩Book:⟨/strong⟩ Book* [Internet`]\n⟨strong⟩Publisher:⟨/strong⟩ Pub_ Co\n⟨strong⟩Publisher Location:⟨/strong⟩ City*\n⟨strong⟩Edition:⟨/strong⟩ 2~\n⟨strong⟩Collection:⟨/strong⟩ _Series\n⟨strong⟩ISBN:⟨/strong⟩ 97*8\n⟨strong⟩Book DOI:⟨/strong⟩ 10.1/a`\n⟨strong⟩Record Type:⟨/strong⟩ book-chapter\n⟨strong⟩Type:⟨/strong⟩ Review*\n⟨strong⟩PMID:⟨/strong⟩ 42\n⟨strong⟩DOI:⟨/strong⟩ 10.1000/x_',
        heading('h4', 'Comments and Corrections (1)'),
        list(erratum),
        heading('h4', 'MeSH Terms'),
        list('Neoplasms* [D009369] (genetics*)'),
        heading('h4', 'Grants'),
        list('R01* — NIH_ — US`'),
        heading('h4', 'Data Banks'),
        'Find other records citing an accession with ⟨code_inline:pubmed_search_articles⟩ for ⟨code_inline:<accession>[si]⟩.',
        list('⟨strong⟩GenBank*:⟨/strong⟩ AB_, CD*'),
      ].join('\n\n'),
    );
  });

  describe('a list item value opening like a block construct', () => {
    const article = {
      recordType: 'book-chapter' as const,
      pmid: '42',
      title: 'Plain title',
      authors: [{ collectiveName: '# Writing Group' }, { lastName: '> Quoted' }],
      investigators: [{ firstName: '1.', lastName: 'Numbered' }],
      book: { title: 'Book', editors: [{ lastName: '- Dash' }] },
      meshTerms: [{ descriptorName: '+ Plus', descriptorUi: 'D000001', isMajorTopic: false }],
      grantList: [{ grantId: '1) R01', agency: 'NIH' }],
    };
    const format = () =>
      textBlocks(fetchArticlesTool.format!({ articles: [article], totalReturned: 1 }))[0]?.text ??
      '';

    it('escapes the marker opening each author, investigator, editor, MeSH and grant item', () => {
      const text = format();

      expect(text).toContain('\n- \\# Writing Group (collective)\n');
      expect(text).toContain('\n- \\> Quoted\n');
      expect(text).toContain('\n- 1\\. Numbered\n');
      expect(text).toContain('\n- \\- Dash\n');
      expect(text).toContain('\n- \\+ Plus [D000001]\n');
      expect(text).toContain('\n- 1\\) R01 — NIH');
    });

    it.runIf(bunMarkdown !== undefined)('renders each item as one plain list item', () => {
      const html = renderedHtml(format());

      expect(html).not.toMatch(/<(?:h1|blockquote|ol)[\s>]/);
      expect(html.split('<ul').length - 1).toBe(5);
      const visible = renderedText(format());
      for (const value of [
        '# Writing Group (collective)',
        '> Quoted',
        '1. Numbered',
        '- Dash',
        '+ Plus [D000001]',
        '1) R01 — NIH',
      ]) {
        expect(visible).toContain(value);
      }
    });
  });
});

describe('fetchArticlesTool record links (issue #307)', () => {
  beforeEach(() => {
    mockEFetch.mockReset();
    mockEFetch.mockResolvedValue({
      PubmedArticleSet: parseArticleSetXml(
        articleSetXml(JOURNAL_ARTICLE_XML, GENEREVIEWS_CHAPTER_XML),
      ),
    });
  });

  type LinkedRecord = {
    pmid: string;
    pubmedUrl?: string;
    pmcUrl?: string;
    book?: { accession?: string };
  };
  const call = async () => {
    const result = await runToolContract(fetchArticlesTool, { pmids: ['42474064', '20301425'] });
    const { articles } = result.structuredContent as { articles: LinkedRecord[] };
    const text = textBlocks(result.content as Parameters<typeof textBlocks>[0])
      .map((b) => b.text)
      .join('\n');
    return { articles, read: readCommonMark(text) };
  };

  it('carries each record URL in structuredContent as the plain URL', async () => {
    const { articles } = await call();

    expect(
      articles.map(({ pmid, pubmedUrl, pmcUrl, book }) => ({
        pmid,
        pubmedUrl,
        pmcUrl,
        accession: book?.accession,
      })),
    ).toEqual([
      {
        pmid: '42474064',
        pubmedUrl: 'https://pubmed.ncbi.nlm.nih.gov/42474064/',
        pmcUrl: 'https://pmc.ncbi.nlm.nih.gov/articles/PMC13403055/',
        accession: undefined,
      },
      {
        pmid: '20301425',
        pubmedUrl: 'https://pubmed.ncbi.nlm.nih.gov/20301425/',
        pmcUrl: undefined,
        accession: 'NBK1247',
      },
    ]);
  });

  it('renders the PubMed, PMC and Bookshelf URLs as CommonMark links to those URLs', async () => {
    const { articles, read } = await call();
    const [journal, chapter] = articles;

    /** The CommonMark reading of `**label:** <url>`, for a URL structuredContent must carry. */
    const link = (label: string, url: string | undefined) => {
      if (url === undefined) throw new Error(`structuredContent carries no ${label} URL`);
      return `⟨strong⟩${label}:⟨/strong⟩ ⟨a href=${url}⟩${url}⟨/a⟩`;
    };
    expect(read).toContain(
      [link('PubMed', journal?.pubmedUrl), link('PMC', journal?.pmcUrl)].join('\n'),
    );
    expect(read).toContain(link('PubMed', chapter?.pubmedUrl));
    // The Bookshelf permalink is the accession structuredContent carries, as a URL.
    expect(read).toContain(
      link('Bookshelf', `https://www.ncbi.nlm.nih.gov/books/${chapter?.book?.accession}/`),
    );
    // No label is followed by a URL a reader sees as plain text.
    expect(read).not.toMatch(/⟨\/strong⟩ https?:\/\//);
  });

  it('renders a URL that cannot be an autolink as text reading back the URL, never a broken link', () => {
    const pmcUrl = 'https://pmc.ncbi.nlm.nih.gov/articles/PMC 1/';
    const pubmedUrl = 'https://pubmed.ncbi.nlm.nih.gov/<b>1</b>/';
    const text =
      textBlocks(
        fetchArticlesTool.format!({
          articles: [
            {
              recordType: 'journal-article',
              pmid: '1',
              title: 'T',
              authors: [],
              pubmedUrl,
              pmcUrl,
            },
          ],
          totalReturned: 1,
        }),
      )[0]?.text ?? '';
    const read = readCommonMark(text);

    expect(read).toContain(
      `⟨strong⟩PubMed:⟨/strong⟩ ${pubmedUrl}\n⟨strong⟩PMC:⟨/strong⟩ ${pmcUrl}`,
    );
    expect(read).not.toContain('⟨a href');
  });
});

/** A rejected call as a client receives it: the error envelope and the content[] text. */
async function rejectedCall(args: Record<string, unknown>) {
  const result = await runToolContract(fetchArticlesTool, args as never);
  expect(result.isError).toBe(true);
  const { error } = result.structuredContent as {
    error: {
      code: number;
      message: string;
      data: { reason: string; recovery?: { hint?: string } };
    };
  };
  const text = result.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('\n');
  return { error, text };
}

describe('fetchArticlesTool idType (issue #243)', () => {
  beforeEach(() => {
    mockEFetch.mockReset();
    mockEFetch.mockResolvedValue({
      PubmedArticleSet: parseArticleSetXml(articleSetXml(JOURNAL_ARTICLE_XML)),
    });
  });

  it('answers the pubmed_convert_ids call shape with idType "pmid" as it answers pmids alone', async () => {
    const shaped = await runToolContract(fetchArticlesTool, {
      idType: 'pmid',
      ids: ['42474064'],
    } as never);
    const plain = await runToolContract(fetchArticlesTool, { pmids: ['42474064'] });

    expect(shaped.isError).toBeFalsy();
    const { articles } = shaped.structuredContent as { articles: { pmid: string }[] };
    expect(articles.map((a) => a.pmid)).toStrictEqual(['42474064']);
    expect(shaped.structuredContent).toStrictEqual(plain.structuredContent);
    expect(shaped.content).toStrictEqual(plain.content);
    expect(mockEFetch).toHaveBeenCalledTimes(2);
    // Each call starts its own deadline, so the two requests match in all else. (#310)
    const [shapedCall, plainCall] = mockEFetch.mock.calls;
    expect(shapedCall).toStrictEqual([
      plainCall?.[0],
      { ...plainCall?.[1], deadline: { expiresAt: expect.any(Number), totalMs: 50_000 } },
    ]);
  });

  it.each([
    ['doi', '10.1056/NEJMoa1911303'],
    ['pmcid', 'PMC3531190'],
  ])(
    'rejects idType "%s" before any request, routing to the tools that take one',
    async (idType, id) => {
      const { error, text } = await rejectedCall({ idType, ids: [id] });

      expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
      expect(error.data.reason).toBe('invalid_arguments');
      for (const surface of [error.message, error.data.recovery?.hint ?? '', text]) {
        expect(surface).toContain('pubmed_convert_ids');
        expect(surface).toContain('pubmed_fetch_fulltext');
        expect(surface).not.toContain('Unrecognized key');
      }
      expect(mockEFetch).not.toHaveBeenCalled();
    },
  );

  it('rejects idType "pmcid" over a bare-digit PMC ID, which reads as an unrelated PMID', async () => {
    // PMC3531190 is PMID 23193287; PMID 3531190 is a different, 1986 article.
    const { error } = await rejectedCall({ idType: 'pmcid', ids: ['3531190'] });

    expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
    expect(error.message).toContain(
      'idType: pubmed_fetch_articles takes PMIDs only, so idType accepts only "pmid". Convert PMC IDs and DOIs to PMIDs with pubmed_convert_ids, or pass them to pubmed_fetch_fulltext as pmcids or dois.',
    );
    // The ids are well-formed PMIDs; idType alone is refused.
    expect(error.message).not.toContain('pmids.0');
    expect(mockEFetch).not.toHaveBeenCalled();
  });

  it('reads "PMID" as "pmid", the one option it respells', async () => {
    const respelled = await runToolContract(fetchArticlesTool, {
      idType: 'PMID',
      pmids: ['42474064'],
    } as never);
    const plain = await runToolContract(fetchArticlesTool, { pmids: ['42474064'] });

    expect(respelled.isError).toBeFalsy();
    expect(respelled.structuredContent).toStrictEqual(plain.structuredContent);
    expect(mockEFetch.mock.calls[0]?.[0]).toStrictEqual(mockEFetch.mock.calls[1]?.[0]);
  });

  it('rejects "PMCID" and "DOI", which respell no option, with the same recovery', async () => {
    for (const idType of ['PMCID', 'DOI']) {
      const { error } = await rejectedCall({ idType, pmids: ['42474064'] });
      expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
      expect(error.data.recovery?.hint).toContain('idType accepts only "pmid"');
      expect(error.data.recovery?.hint).toContain('pubmed_convert_ids');
    }
    expect(mockEFetch).not.toHaveBeenCalled();
  });

  it('advertises idType as one optional const, leaving pmids the only required key', () => {
    const schema = z.toJSONSchema(fetchArticlesTool.input, { io: 'input' }) as unknown as {
      properties: Record<string, unknown>;
      required: string[];
    };
    expect(schema.properties.idType).toStrictEqual({
      type: 'string',
      const: 'pmid',
      description: expect.stringContaining('Only "pmid" is accepted'),
    });
    expect(schema.required).toStrictEqual(['pmids']);
  });
});

describe('fetchArticlesTool pmids rejection for a PMC ID or DOI', () => {
  beforeEach(() => {
    mockEFetch.mockReset();
  });

  const messageFor = (value: string) =>
    fetchArticlesTool.input.safeParse({ pmids: [value] }).error?.issues[0]?.message ?? '';
  const sharedMessageFor = (value: string) =>
    pmidStringSchema.safeParse(value).error?.issues[0]?.message;

  it.each(['PMC3531190', 'pmc3531190'])(
    'names %s a PMC ID and routes it, never advising to strip the prefix',
    (value) => {
      const message = messageFor(value);
      expect(message).toBe(
        "This is a PMC ID, not a PMID: its digits are not the article's PMID. Convert PMC IDs and DOIs to PMIDs with pubmed_convert_ids, or pass them to pubmed_fetch_fulltext as pmcids or dois.",
      );
      expect(message).not.toContain('non-digit');
    },
  );

  it.each([
    '10.1056/NEJMoa1911303',
    'https://doi.org/10.1056/NEJMoa1911303',
    'doi:10.1056/NEJMoa1911303',
  ])('names %s a DOI and routes it', (value) => {
    expect(messageFor(value)).toBe(
      'This is a DOI, not a PMID. Convert PMC IDs and DOIs to PMIDs with pubmed_convert_ids, or pass them to pubmed_fetch_fulltext as pmcids or dois.',
    );
  });

  it.each([
    'abc',
    '13054692 ',
    '13054692,20502474',
    'PMID:13054692',
    'PMC',
    'PMC 3531190',
    'PMC3531190x',
    '10.1056',
  ])('keeps the shared PMID message for %j', (value) => {
    expect(messageFor(value)).toBe(sharedMessageFor(value));
    expect(messageFor(value)).toMatch(/^PMID must be a numeric identifier/);
  });

  it('routes each element of a batch by its own shape through the real argument parse', async () => {
    const { error, text } = await rejectedCall({
      ids: ['PMC3531190', '10.1056/NEJMoa1911303', 'abc', '42474064'],
    });

    expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
    expect(error.data.reason).toBe('invalid_arguments');
    for (const surface of [error.message, text]) {
      expect(surface).toContain('pmids.0: This is a PMC ID, not a PMID');
      expect(surface).toContain('pmids.1: This is a DOI, not a PMID');
      expect(surface).toContain('pmids.2: PMID must be a numeric identifier');
      expect(surface).not.toContain('pmids.3');
    }
    expect(mockEFetch).not.toHaveBeenCalled();
  });

  it('advertises pmids exactly as before: only the rejection text differs', () => {
    const schema = z.toJSONSchema(fetchArticlesTool.input, { io: 'input' }) as unknown as {
      properties: Record<string, unknown>;
    };
    expect(schema.properties.pmids).toStrictEqual({
      minItems: 1,
      maxItems: 200,
      type: 'array',
      items: { type: 'string', pattern: '^\\d+$' },
      description: 'PubMed IDs to fetch',
    });
  });

  describe('linear time on adversarial input', () => {
    /**
     * Each row names the message the value must get: the PMC ID route, the DOI
     * route, the shared one, or none.
     */
    it.each<[string, (n: number) => string, 'pmc' | 'doi' | 'shared' | 'none']>([
      ['PMC then a digit run', (n) => `PMC${'1'.repeat(n)}`, 'pmc'],
      ['PMC then a digit run ending in a letter', (n) => `PMC${'1'.repeat(n)}x`, 'shared'],
      ['a DOI-shaped value with the shared message', (n) => `10.${'a'.repeat(n)}`, 'shared'],
      ['a DOI-shaped value with the DOI route', (n) => `10.${'/'.repeat(n)}`, 'doi'],
      ['a long digit run', (n) => '1'.repeat(n), 'none'],
      ['a digit run ending in a letter', (n) => `${'1'.repeat(n)}x`, 'shared'],
      ['one long line ending in a break', (n) => `${'§1 x'.repeat(n / 4)}\ny`, 'shared'],
      ['line breaks throughout', (n) => '  \r\n'.repeat(n / 4), 'shared'],
    ])(
      'scales linearly from 5k to 320k characters: %s',
      (_label, build, kind) => {
        // Zod builds an issue's message when it is first read, so the timed call
        // reads it: a bare safeParse would never run the shape checks.
        const messageOf = (value: string) =>
          fetchArticlesTool.input.safeParse({ pmids: [value] }).error?.issues[0]?.message;
        const kindOf = (value: string) => {
          const message = messageOf(value);
          if (message === undefined) return 'none';
          if (message.startsWith('This is a PMC ID')) return 'pmc';
          if (message.startsWith('This is a DOI')) return 'doi';
          return message.startsWith('PMID must be a numeric identifier') ? 'shared' : message;
        };
        const run = (value: string) => () => messageOf(value);
        // Doubling from 5k, each size checked against its message and the absolute
        // bound before the next runs, with the 5k baseline timed again beside it.
        const base = build(5_000);
        const baselines: number[] = [];
        let largest = 0;
        for (let n = 5_000; n <= 320_000; n *= 2) {
          const value = build(n);
          expect(kindOf(value)).toBe(kind);
          baselines.push(cpuMsPerCall(5_000, run(base)));
          largest = cpuMsPerCall(n, run(value));
          expect(largest).toBeLessThan(200);
        }
        // Linear work grows 64× across the span; quadratic grows 4096×. The least
        // growth over the baselines read beside each size is the one asserted.
        expect(largest / Math.max(...baselines, 0.0005)).toBeLessThan(256);
      },
      0,
    );
  });
});

/**
 * EFetch answering a valid request with HTTP 400 and a body that opens the
 * `PubmedArticleSet` result document, then runs into a stylesheet fragment, with
 * no `<ERROR>`. Drives the real NcbiService, NcbiApiClient, and
 * NcbiResponseHandler behind a stubbed global fetch, with zero-delay backoff.
 * (#314)
 */
describe('fetchArticlesTool on an EFetch 400 carrying a truncated result document (issue #314)', () => {
  const TRUNCATED_SET =
    '<?xml version="1.0" ?>\n<!DOCTYPE PubmedArticleSet PUBLIC "-//NLM//DTD PubMedArticle, 1st January 2025//EN" "https://dtd.nlm.nih.gov/ncbi/pubmed/out/pubmed_250101.dtd">\n<PubmedArticleSet>in-top:1em;\n      line-height:1.5;\n      padding-left:3ch;\n    }\n    .usa-list:last-child{\n      margin-bottom:0;\n    }\n';
  const UNREACHABLE_HINT =
    'Retry after a brief delay; NCBI failed on every attempt this call made.';

  let fetchSpy: ReturnType<typeof vi.spyOn> | undefined;
  let setTimeoutSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(async () => {
    const { NcbiService } = await vi.importActual<typeof import('@/services/ncbi/ncbi-service.js')>(
      '@/services/ncbi/ncbi-service.js',
    );
    const { NcbiApiClient } = await import('@/services/ncbi/api-client.js');
    const { NcbiResponseHandler } = await import('@/services/ncbi/response-handler.js');
    const { createPacer } = await import('@cyanheads/mcp-ts-core/utils');
    const service = new NcbiService(
      new NcbiApiClient({ toolIdentifier: 'test', timeoutMs: 5000 }),
      createPacer({ name: 'ncbi-test' }),
      new NcbiResponseHandler(),
      2,
      60_000,
    );
    mockEFetch.mockReset();
    mockEFetch.mockImplementation((...args: Parameters<typeof service.eFetch>) =>
      service.eFetch(...args),
    );
    /**
     * Fire backoff sleeps (30 s at most) at once; leave the deadline timers unarmed: the
     * tool call's 50 s, armed at what is left of it, and the service's 60 s. (#310)
     */
    setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
      fn: () => void,
      ms?: number,
    ) => {
      if (typeof ms !== 'number' || ms < 40_000) fn();
      return 0 as unknown as ReturnType<typeof setTimeout>;
    }) as unknown as typeof setTimeout);
  });

  afterEach(() => {
    fetchSpy?.mockRestore();
    fetchSpy = undefined;
    setTimeoutSpy.mockRestore();
  });

  function stubFetch(...replies: Array<{ body: string; status: number }>) {
    let call = 0;
    fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(() => {
      const reply = replies[Math.min(call++, replies.length - 1)] as (typeof replies)[number];
      return Promise.resolve(new Response(reply.body, { status: reply.status }));
    });
  }

  it('ends a persistent one as ncbi_unreachable with its recovery on both surfaces, no markup', async () => {
    stubFetch({ body: TRUNCATED_SET, status: 400 });

    const { error, text } = await rejectedCall({ pmids: ['33301246'] });

    expect(error).toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      message: expect.stringMatching(/\(failed after 3 attempts\)$/),
      data: {
        reason: 'ncbi_unreachable',
        endpoint: 'efetch',
        attempts: 3,
        recovery: { hint: UNREACHABLE_HINT },
      },
    });
    expect(text).toContain(`Recovery: ${UNREACHABLE_HINT}`);
    expect(text).toContain('(reason ncbi_unreachable');
    for (const surface of [error.message, JSON.stringify(error.data), text]) {
      expect(surface).not.toMatch(/<|line-height|PubmedArticleSet/);
    }
    expect(error.data).not.toHaveProperty('ncbiErrors');
    expect(fetchSpy).toHaveBeenCalledTimes(3);
  });

  it('returns the article when the retry is served, after exactly 2 requests', async () => {
    stubFetch(
      { body: TRUNCATED_SET, status: 400 },
      { body: articleSetXml(JOURNAL_ARTICLE_XML), status: 200 },
    );

    const result = await runToolContract(fetchArticlesTool, { pmids: ['42474064'] });

    expect(result.isError).toBeFalsy();
    const structured = result.structuredContent as { articles: Array<{ pmid: string }> };
    expect(structured.articles.map((a) => a.pmid)).toEqual(['42474064']);
    expect(textBlocks(result.content)[0]?.text).toContain('42474064');
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });
});

describe('fetchArticlesTool call deadline (issue #310)', () => {
  const STARTED_AT = Date.UTC(2026, 0, 1);

  beforeEach(() => {
    mockEFetch.mockReset();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(STARTED_AT);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('passes EFetch the deadline the call starts, beside ctx.signal', async () => {
    mockEFetch.mockResolvedValue({
      PubmedArticleSet: parseArticleSetXml(articleSetXml(JOURNAL_ARTICLE_XML)),
    });
    const ctx = createMockContext({ errors: fetchArticlesTool.errors });
    const input = fetchArticlesTool.input.parse({ pmids: ['42474064'] });
    await fetchArticlesTool.handler(input, ctx);

    expect(mockEFetch).toHaveBeenCalledTimes(1);
    const options = mockEFetch.mock.lastCall?.[1];
    expect(options).toEqual({
      retmode: 'xml',
      usePost: false,
      signal: ctx.signal,
      deadline: { expiresAt: STARTED_AT + 50_000, totalMs: 50_000 },
    });
    expect(options.signal).toBe(ctx.signal);
  });
});
