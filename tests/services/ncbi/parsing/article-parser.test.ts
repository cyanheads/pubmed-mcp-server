/**
 * @fileoverview Tests for PubMed article XML parsing functions.
 * @module tests/services/ncbi/parsing/article-parser.test
 */

import { describe, expect, it } from 'vitest';
import {
  extractAbstractText,
  extractArticleDates,
  extractAuthors,
  extractDoi,
  extractGrants,
  extractJournalInfo,
  extractKeywords,
  extractMeshTerms,
  extractPmcId,
  extractPmid,
  extractPublicationTypes,
  parseArticleSet,
  parseFullArticle,
} from '@/services/ncbi/parsing/article-parser.js';
import { ensureArray } from '@/services/ncbi/parsing/xml-helpers.js';
import type {
  XmlArticle,
  XmlArticleIdList,
  XmlAuthorList,
  XmlGrantList,
  XmlKeywordList,
  XmlMedlineCitation,
  XmlMeshHeadingList,
  XmlPublicationTypeList,
  XmlPubmedArticle,
} from '@/services/ncbi/types.js';
import {
  ADA_WHOLE_BOOK_XML,
  articleSetXml,
  GENEREVIEWS_ALZHEIMER_CHAPTER_XML,
  GENEREVIEWS_CHAPTER_XML,
  JOURNAL_ARTICLE_XML,
  LACTMED_CHAPTER_XML,
  NAP_WHOLE_BOOK_XML,
  parseArticleSetXml,
  STATPEARLS_CHAPTER_XML,
} from './_book-fixtures.js';
import {
  ENCODED_APOSTROPHE_STATEMENT_XML,
  ENCODED_TAG_STATEMENT_XML,
  NO_STATEMENT_XML,
  PER_AUTHOR_STATEMENT_XML,
  PROTOCOL_CONCEPT_XML,
  TWO_CONCEPTS_XML,
} from './_coi-suppl-mesh-fixtures.js';
import {
  ERRATUM_NOTE_ARTICLE_XML,
  PUBLISHED_ERRATUM_WITH_CITES_XML,
  PUBLISHED_ERRATUM_XML,
  RETRACTED_ARTICLE_XML,
  RETRACTION_NOTICE_XML,
} from './_comments-corrections-fixtures.js';
import {
  APOS_TITLE_XML,
  ENCODED_TAGS_ABSTRACT_XML,
  R_AND_D_ABSTRACT_XML,
  R_AND_D_AFFILIATION_XML,
  R_AND_D_KEYWORD_XML,
} from './_entity-fixtures.js';
import {
  BDI,
  CONSORTIUM_INVESTIGATORS,
  CONSORTIUM_XML,
  consortiumRecordXml,
  KENNEDY,
  SINGLETON_LIST_XML,
  TGU,
} from './_investigator-fixtures.js';
import {
  FIVE_LANGUAGES_XML,
  GERMAN_LABEL_ENGLISH_TEXT_XML,
  NEAR_DUPLICATE_ABSTRACTS_XML,
  PIP_ABSTRACT_XML,
  PLAIN_LANGUAGE_SUMMARY_XML,
} from './_other-abstract-fixtures.js';
import { NO_PAGINATION_XML, NONE_PAGINATION_XML } from './_pagination-fixtures.js';
import { AHEAD_OF_PRINT_XML, withStatus } from './_status-fixtures.js';
import { AAP_INVESTIGATORS_XML, FRENCK_JR_XML, HORMUTH_2ND_XML } from './_suffix-fixtures.js';
import {
  NO_ENGLISH_TITLE_XML,
  NO_TITLE_NO_AUTHOR_XML,
  NO_TITLE_XML,
  SEASON_WITHOUT_VOLUME_XML,
  SEASON_XML,
} from './_title-date-fixtures.js';

describe('extractAuthors', () => {
  it('returns empty for undefined input', () => {
    const result = extractAuthors(undefined);
    expect(result).toEqual({ authors: [], affiliations: [] });
  });

  it('extracts individual authors with names', () => {
    const authorList: XmlAuthorList = {
      Author: [
        {
          LastName: { '#text': 'Smith' },
          ForeName: { '#text': 'John' },
          Initials: { '#text': 'J' },
        },
        {
          LastName: { '#text': 'Doe' },
          ForeName: { '#text': 'Jane' },
          Initials: { '#text': 'JA' },
        },
      ],
    };
    const result = extractAuthors(authorList);
    expect(result.authors).toHaveLength(2);
    expect(result.authors[0]).toEqual({ lastName: 'Smith', firstName: 'John', initials: 'J' });
  });

  it('handles collective names', () => {
    const authorList: XmlAuthorList = {
      Author: [{ CollectiveName: { '#text': 'WHO Study Group' } }],
    };
    const result = extractAuthors(authorList);
    expect(result.authors[0]).toEqual({ collectiveName: 'WHO Study Group' });
  });

  describe("a collective author's own affiliation (#212)", () => {
    const oxford =
      'Translational Gastroenterology Unit, University of Oxford, Oxford, United Kingdom.';
    const authorList: XmlAuthorList = {
      Author: [
        {
          CollectiveName: { '#text': 'TGU Investigators' },
          AffiliationInfo: [{ Affiliation: { '#text': oxford } }],
        },
        {
          LastName: { '#text': 'Ali' },
          ForeName: { '#text': 'Sharib' },
          Initials: { '#text': 'S' },
          AffiliationInfo: [{ Affiliation: { '#text': 'Big Data Institute, Oxford.' } }],
        },
        {
          LastName: { '#text': 'East' },
          ForeName: { '#text': 'James E' },
          Initials: { '#text': 'JE' },
          AffiliationInfo: [{ Affiliation: { '#text': oxford } }],
        },
        { CollectiveName: { '#text': 'Unaffiliated Group' } },
      ],
    };

    it('points the collective at its affiliation and lists it', () => {
      const result = extractAuthors(authorList);
      expect(result.affiliations).toEqual([oxford, 'Big Data Institute, Oxford.']);
      expect(result.authors[0]).toEqual({
        collectiveName: 'TGU Investigators',
        affiliationIndices: [0],
      });
    });

    it('shares an affiliation index between a collective and a person', () => {
      const { authors } = extractAuthors(authorList);
      expect(authors[1]?.affiliationIndices).toEqual([1]);
      expect(authors[2]).toEqual({
        lastName: 'East',
        firstName: 'James E',
        initials: 'JE',
        affiliationIndices: [0],
      });
    });

    it('leaves a collective with no affiliation as its name alone', () => {
      expect(extractAuthors(authorList).authors[3]).toEqual({
        collectiveName: 'Unaffiliated Group',
      });
    });
  });

  it('deduplicates affiliations', () => {
    const sharedAffiliation = { Affiliation: { '#text': 'MIT, Cambridge, MA' } };
    const authorList: XmlAuthorList = {
      Author: [
        {
          LastName: { '#text': 'A' },
          ForeName: { '#text': 'B' },
          Initials: { '#text': 'B' },
          AffiliationInfo: [sharedAffiliation],
        },
        {
          LastName: { '#text': 'C' },
          ForeName: { '#text': 'D' },
          Initials: { '#text': 'D' },
          AffiliationInfo: [sharedAffiliation],
        },
      ],
    };
    const result = extractAuthors(authorList);
    expect(result.affiliations).toHaveLength(1);
    expect(result.affiliations[0]).toBe('MIT, Cambridge, MA');
    expect(result.authors[0]?.affiliationIndices).toEqual([0]);
    expect(result.authors[1]?.affiliationIndices).toEqual([0]);
  });

  it('extracts ORCID from identifiers', () => {
    const authorList: XmlAuthorList = {
      Author: [
        {
          LastName: { '#text': 'Smith' },
          ForeName: { '#text': 'John' },
          Initials: { '#text': 'J' },
          Identifier: { '@_Source': 'ORCID', '#text': '0000-0001-2345-6789' },
        },
      ],
    };
    const result = extractAuthors(authorList);
    expect(result.authors[0]?.orcid).toBe('0000-0001-2345-6789');
  });

  it('handles a single author (not array)', () => {
    const authorList: XmlAuthorList = {
      Author: {
        LastName: { '#text': 'Solo' },
        ForeName: { '#text': 'Han' },
        Initials: { '#text': 'H' },
      },
    };
    const result = extractAuthors(authorList);
    expect(result.authors).toHaveLength(1);
    expect(result.authors[0]?.lastName).toBe('Solo');
  });
});

describe('extractJournalInfo', () => {
  it('returns undefined for undefined input', () => {
    expect(extractJournalInfo(undefined)).toBeUndefined();
  });

  it('extracts journal fields', () => {
    const result = extractJournalInfo(
      {
        Title: { '#text': 'Nature' },
        ISOAbbreviation: { '#text': 'Nat' },
        JournalIssue: {
          Volume: { '#text': '600' },
          Issue: { '#text': '3' },
          PubDate: { Year: { '#text': '2024' }, Month: { '#text': 'Mar' } },
        },
      },
      { Pagination: { MedlinePgn: { '#text': '100-110' } } } as XmlArticle,
    );
    expect(result?.title).toBe('Nature');
    expect(result?.volume).toBe('600');
    expect(result?.issue).toBe('3');
    expect(result?.pages).toBe('100-110');
    expect(result?.publicationDate?.year).toBe('2024');
  });

  it('omits every field the record does not carry, never writing "" (#213)', () => {
    expect(
      extractJournalInfo(
        { JournalIssue: { Volume: { '#text': '24' }, PubDate: { Year: { '#text': '2019' } } } },
        {} as XmlArticle,
      ),
    ).toStrictEqual({ volume: '24', publicationDate: { year: '2019' } });
    expect(extractJournalInfo({ Title: { '#text': 'J' } }, {} as XmlArticle)).toStrictEqual({
      title: 'J',
    });
  });

  it('omits a field present as an empty element (#213)', () => {
    expect(
      extractJournalInfo(
        {
          Title: { '#text': 'J' },
          ISOAbbreviation: { '#text': '' },
          JournalIssue: { Issue: { '#text': '' } },
        },
        { Pagination: { MedlinePgn: { '#text': '' } } } as XmlArticle,
      ),
    ).toStrictEqual({ title: 'J' });
  });

  describe("NCBI's literal None page value (#248)", () => {
    const withPages = (medlinePgn: string) =>
      extractJournalInfo({ Title: { '#text': 'J' } }, {
        Pagination: { StartPage: { '#text': medlinePgn }, MedlinePgn: { '#text': medlinePgn } },
      } as XmlArticle);

    it('omits pages when MedlinePgn is exactly "None"', () => {
      expect(withPages('None')).toStrictEqual({ title: 'J' });
    });

    it('keeps a page value that merely contains the letters None', () => {
      for (const pages of ['None-12', 'S1-None', 'none', 'NONE', 'Nonetheless 5']) {
        expect(withPages(pages), pages).toStrictEqual({ title: 'J', pages });
      }
    });

    it('omits pages for PMID 42845821 through the production parser, every other field intact', () => {
      const [none] = parseArticleSet(parseArticleSetXml(articleSetXml(NONE_PAGINATION_XML)));
      const [bare] = parseArticleSet(parseArticleSetXml(articleSetXml(NO_PAGINATION_XML)));

      expect(none?.pmid).toBe('42845821');
      expect(none?.journalInfo).toStrictEqual({
        title: 'The Lancet. Primary care',
        isoAbbreviation: 'Lancet Prim Care',
        eIssn: '3050-5143',
        volume: '2',
        issue: '9',
        publicationDate: { year: '2026', month: 'Sep' },
      });
      // The record parses exactly as it would with no Pagination element at all.
      expect(none).toStrictEqual(bare);
    });
  });

  describe('electronic article locators (ELocationID)', () => {
    // Shape of PMID 39060015 as NCBI EFetch returns it: no Pagination element,
    // a pii locator and a doi locator side by side, both ValidYN="Y".
    const eurRespirJournal = {
      ISSN: { '#text': '1399-3003', '@_IssnType': 'Electronic' },
      JournalIssue: {
        Volume: { '#text': '64' },
        Issue: { '#text': '3' },
        PubDate: { Year: { '#text': '2024' }, Month: { '#text': 'Sep' } },
      },
      Title: { '#text': 'The European respiratory journal' },
      ISOAbbreviation: { '#text': 'Eur Respir J' },
    };
    const eurRespirArticle = {
      ELocationID: [
        { '#text': '2400512', '@_EIdType': 'pii', '@_ValidYN': 'Y' },
        { '#text': '10.1183/13993003.00512-2024', '@_EIdType': 'doi', '@_ValidYN': 'Y' },
      ],
    } as XmlArticle;

    it('surfaces the locator and its type for a record with no Pagination', () => {
      const result = extractJournalInfo(eurRespirJournal, eurRespirArticle);
      expect(result?.elocationId).toBe('2400512');
      expect(result?.elocationIdType).toBe('pii');
      // Never backfilled from the locator — the record genuinely has no pages (#213)
      expect(result).not.toHaveProperty('pages');
    });

    it('leaves DOI extraction untouched — the two values live side by side', () => {
      expect(extractDoi(eurRespirArticle)).toBe('10.1183/13993003.00512-2024');
    });

    it('never surfaces a DOI-typed ELocationID as the locator', () => {
      const result = extractJournalInfo(eurRespirJournal, {
        ELocationID: {
          '#text': '10.1183/13993003.00512-2024',
          '@_EIdType': 'doi',
          '@_ValidYN': 'Y',
        },
      } as XmlArticle);
      expect(result?.elocationId).toBeUndefined();
      expect(result?.elocationIdType).toBeUndefined();
    });

    it('surfaces nothing when the only locator is marked ValidYN="N"', () => {
      const result = extractJournalInfo(eurRespirJournal, {
        ELocationID: { '#text': '2400512', '@_EIdType': 'pii', '@_ValidYN': 'N' },
      } as XmlArticle);
      expect(result?.elocationId).toBeUndefined();
      expect(result?.elocationIdType).toBeUndefined();
    });

    it('prefers a ValidYN="Y" locator over an invalidated one', () => {
      const result = extractJournalInfo(eurRespirJournal, {
        ELocationID: [
          { '#text': 'stale-locator', '@_EIdType': 'pii', '@_ValidYN': 'N' },
          { '#text': '2400512', '@_EIdType': 'pii', '@_ValidYN': 'Y' },
        ],
      } as XmlArticle);
      expect(result?.elocationId).toBe('2400512');
    });

    it('keeps both values when pagination duplicates the locator', () => {
      const result = extractJournalInfo(eurRespirJournal, {
        ELocationID: { '#text': 'e0300123', '@_EIdType': 'pii', '@_ValidYN': 'Y' },
        Pagination: { MedlinePgn: { '#text': 'e0300123' } },
      } as XmlArticle);
      expect(result?.pages).toBe('e0300123');
      expect(result?.elocationId).toBe('e0300123');
    });

    it('omits both fields for a record carrying no ELocationID', () => {
      const result = extractJournalInfo(eurRespirJournal, {
        Pagination: { MedlinePgn: { '#text': '100-110' } },
      } as XmlArticle);
      expect(result?.elocationId).toBeUndefined();
      expect(result?.elocationIdType).toBeUndefined();
    });
  });
});

describe('extractMeshTerms', () => {
  it('returns empty for undefined input', () => {
    expect(extractMeshTerms(undefined)).toEqual([]);
  });

  it('parses MeSH headings with qualifiers', () => {
    const meshList: XmlMeshHeadingList = {
      MeshHeading: [
        {
          DescriptorName: { '#text': 'Neoplasms', '@_UI': 'D009369', '@_MajorTopicYN': 'Y' },
          QualifierName: [{ '#text': 'therapy', '@_UI': 'Q000628', '@_MajorTopicYN': 'N' }],
        },
      ],
    };
    const result = extractMeshTerms(meshList);
    expect(result).toHaveLength(1);
    expect(result[0]?.descriptorName).toBe('Neoplasms');
    expect(result[0]?.descriptorUi).toBe('D009369');
    expect(result[0]?.isMajorTopic).toBe(true);
    expect(result[0]?.qualifiers).toHaveLength(1);
    expect(result[0]?.qualifiers?.[0]?.qualifierName).toBe('therapy');
  });
});

describe('extractGrants', () => {
  it('returns empty for undefined input', () => {
    expect(extractGrants(undefined)).toEqual([]);
  });

  it('extracts grant information', () => {
    const grantList: XmlGrantList = {
      Grant: [
        {
          GrantID: { '#text': 'R01-CA12345' },
          Agency: { '#text': 'NCI NIH HHS' },
          Country: { '#text': 'United States' },
          Acronym: { '#text': 'CA' },
        },
      ],
    };
    const result = extractGrants(grantList);
    expect(result).toHaveLength(1);
    expect(result[0]?.grantId).toBe('R01-CA12345');
    expect(result[0]?.agency).toBe('NCI NIH HHS');
  });

  it('decodes NCBI double-encoded entities in grant fields (#74)', () => {
    // EFetch ships `CSR&amp;amp;D`; the XML parser decodes one level to the
    // literal `CSR&amp;D`, so extractGrants must decode the residual entity.
    const grantList: XmlGrantList = {
      Grant: [
        {
          GrantID: { '#text': 'CSR&amp;D I01CX002210' },
          Agency: { '#text': 'Blood &amp; Marrow Transplant' },
          Country: { '#text': 'United States' },
        },
      ],
    };
    const result = extractGrants(grantList);
    expect(result[0]?.grantId).toBe('CSR&D I01CX002210');
    expect(result[0]?.agency).toBe('Blood & Marrow Transplant');
  });
});

describe('extractDoi', () => {
  it('returns undefined for undefined input', () => {
    expect(extractDoi(undefined)).toBeUndefined();
  });

  it('finds DOI from ELocationID with ValidYN=Y', () => {
    const article: XmlArticle = {
      ELocationID: [{ '#text': '10.1000/test', '@_EIdType': 'doi', '@_ValidYN': 'Y' }],
    };
    expect(extractDoi(article)).toBe('10.1000/test');
  });

  it('falls back to ArticleIdList', () => {
    const article: XmlArticle = {};
    const idList: XmlArticleIdList = {
      ArticleId: [{ '#text': '10.1000/fallback', '@_IdType': 'doi' }],
    };
    expect(extractDoi(article, idList)).toBe('10.1000/fallback');
  });
});

describe('extractPmcId', () => {
  it('extracts PMC ID from ArticleIdList', () => {
    const idList: XmlArticleIdList = {
      ArticleId: [{ '#text': 'PMC1234567', '@_IdType': 'pmc' }],
    };
    expect(extractPmcId({} as XmlArticle, idList)).toBe('PMC1234567');
  });
});

describe('extractPublicationTypes', () => {
  it('returns empty for undefined', () => {
    expect(extractPublicationTypes(undefined)).toEqual([]);
  });

  it('extracts publication types', () => {
    const list: XmlPublicationTypeList = {
      PublicationType: [
        { '#text': 'Journal Article', '@_UI': 'D016428' },
        { '#text': 'Review', '@_UI': 'D016454' },
      ],
    };
    expect(extractPublicationTypes(list)).toEqual(['Journal Article', 'Review']);
  });
});

describe('extractKeywords', () => {
  it('returns empty for undefined', () => {
    expect(extractKeywords(undefined)).toEqual([]);
  });

  it('extracts keywords from multiple lists', () => {
    const lists: XmlKeywordList[] = [
      { Keyword: [{ '#text': 'gene therapy' }, { '#text': 'CRISPR' }] },
      { Keyword: [{ '#text': 'genomics' }] },
    ];
    expect(extractKeywords(lists)).toEqual(['gene therapy', 'CRISPR', 'genomics']);
  });
});

describe('extractAbstractText', () => {
  it('returns undefined for missing abstract', () => {
    expect(extractAbstractText(undefined)).toBeUndefined();
  });

  it('extracts simple abstract text', () => {
    const abstract = { AbstractText: { '#text': 'This is the abstract.' } };
    expect(extractAbstractText(abstract)).toBe('This is the abstract.');
  });

  it('joins structured abstract sections', () => {
    const abstract = {
      AbstractText: [
        { '#text': 'Background text', '@_Label': 'BACKGROUND' },
        { '#text': 'Methods text', '@_Label': 'METHODS' },
      ],
    };
    const result = extractAbstractText(abstract);
    expect(result).toContain('BACKGROUND: Background text');
    expect(result).toContain('METHODS: Methods text');
  });
});

describe('extractPmid', () => {
  it('extracts PMID from MedlineCitation', () => {
    const citation: XmlMedlineCitation = {
      PMID: { '#text': '12345678' },
    } as XmlMedlineCitation;
    expect(extractPmid(citation)).toBe('12345678');
  });

  it('returns undefined for missing', () => {
    expect(extractPmid(undefined)).toBeUndefined();
  });
});

describe('extractArticleDates', () => {
  it('returns empty for undefined', () => {
    expect(extractArticleDates(undefined)).toEqual([]);
  });

  it('extracts article dates', () => {
    const article: XmlArticle = {
      ArticleDate: [
        {
          '@_DateType': 'Electronic',
          Year: { '#text': '2024' },
          Month: { '#text': '03' },
          Day: { '#text': '15' },
        },
      ],
    };
    const result = extractArticleDates(article);
    expect(result).toHaveLength(1);
    expect(result[0]?.dateType).toBe('Electronic');
    expect(result[0]?.year).toBe('2024');
  });
});

describe('parseFullArticle', () => {
  it('parses a full PubmedArticle XML structure', () => {
    const xmlArticle: XmlPubmedArticle = {
      MedlineCitation: {
        PMID: { '#text': '12345' },
        Article: {
          ArticleTitle: { '#text': 'Test Article' },
          Abstract: { AbstractText: { '#text': 'Abstract here.' } },
          AuthorList: {
            Author: [
              {
                LastName: { '#text': 'Smith' },
                ForeName: { '#text': 'J' },
                Initials: { '#text': 'J' },
              },
            ],
          },
          Journal: {
            Title: { '#text': 'Test Journal' },
            JournalIssue: {
              Volume: { '#text': '10' },
              PubDate: { Year: { '#text': '2024' } },
            },
          },
          PublicationTypeList: {
            PublicationType: { '#text': 'Journal Article' },
          },
        },
      } as unknown as XmlMedlineCitation,
      PubmedData: {
        ArticleIdList: {
          ArticleId: [{ '#text': '10.1000/test', '@_IdType': 'doi' }],
        },
      },
    };

    const result = parseFullArticle(xmlArticle);
    expect(result.pmid).toBe('12345');
    expect(result.title).toBe('Test Article');
    expect(result.abstractText).toBe('Abstract here.');
    expect(result.authors).toHaveLength(1);
    expect(result.doi).toBe('10.1000/test');
    expect(result.journalInfo?.title).toBe('Test Journal');
  });

  it('preserves decoded page ranges and diacritics from parsed XML', () => {
    const xmlArticle: XmlPubmedArticle = {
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
          PublicationTypeList: {
            PublicationType: { '#text': 'Journal Article' },
          },
        },
      } as unknown as XmlMedlineCitation,
    };

    const result = parseFullArticle(xmlArticle);

    expect(result.title).toBe('\u03b2-catenin in Garc\u00eda-L\u00f3pez cohorts');
    expect(result.authors?.[0]?.lastName).toBe('Garc\u00eda-L\u00f3pez');
    expect(result.affiliations).toEqual(['Uniwersytet Jagiello\u0144ski, Krak\u00f3w']);
    expect(result.journalInfo?.pages).toBe('45\u201352');
    expect(result.journalInfo?.title).toBe('Revista Cl\u00ednica');
  });

  it('respects includeMesh and includeGrants options', () => {
    const xmlArticle: XmlPubmedArticle = {
      MedlineCitation: {
        PMID: { '#text': '1' },
        Article: {
          GrantList: {
            Grant: [{ GrantID: { '#text': 'R01 CA1' }, Agency: { '#text': 'NCI NIH HHS' } }],
          },
        },
        MeshHeadingList: {
          MeshHeading: [{ DescriptorName: { '#text': 'Test', '@_MajorTopicYN': 'N' } }],
        },
      } as unknown as XmlMedlineCitation,
    };
    const mesh = [{ descriptorName: 'Test', isMajorTopic: false }];
    const grants = [{ grantId: 'R01 CA1', agency: 'NCI NIH HHS' }];

    // Defaults: MeSH on, grants off.
    const byDefault = parseFullArticle(xmlArticle);
    expect(byDefault.meshTerms).toEqual(mesh);
    expect(byDefault).not.toHaveProperty('grantList');

    const flipped = parseFullArticle(xmlArticle, { includeMesh: false, includeGrants: true });
    expect(flipped).not.toHaveProperty('meshTerms');
    expect(flipped.grantList).toEqual(grants);
  });

  describe('empty-array omission (issue #28)', () => {
    const bareArticle: XmlPubmedArticle = {
      MedlineCitation: {
        PMID: { '#text': '13054692' },
        Article: {
          ArticleTitle: { '#text': 'Bare article.' },
        },
      } as unknown as XmlMedlineCitation,
    };

    it('omits publicationTypes when absent from XML', () => {
      const result = parseFullArticle(bareArticle);
      expect(result.publicationTypes).toBeUndefined();
    });

    it('omits keywords when absent from XML', () => {
      const result = parseFullArticle(bareArticle);
      expect(result.keywords).toBeUndefined();
    });

    it('omits articleDates when absent from XML', () => {
      const result = parseFullArticle(bareArticle);
      expect(result.articleDates).toBeUndefined();
    });

    it('omits meshTerms when includeMesh=true but XML has none', () => {
      const result = parseFullArticle(bareArticle, { includeMesh: true });
      expect(result.meshTerms).toBeUndefined();
    });

    it('omits grantList when includeGrants=true but XML has none', () => {
      const result = parseFullArticle(bareArticle, { includeGrants: true });
      expect(result.grantList).toBeUndefined();
    });

    it('still returns non-empty arrays normally', () => {
      const populated: XmlPubmedArticle = {
        MedlineCitation: {
          PMID: { '#text': '1' },
          Article: {
            PublicationTypeList: {
              PublicationType: { '#text': 'Journal Article' },
            },
            KeywordList: {
              Keyword: [{ '#text': 'asthma' }],
            },
            ArticleDate: [
              {
                '@_DateType': 'Electronic',
                Year: { '#text': '2023' },
                Month: { '#text': '02' },
                Day: { '#text': '22' },
              },
            ],
          },
        } as unknown as XmlMedlineCitation,
      };
      const result = parseFullArticle(populated, { includeMesh: true, includeGrants: true });
      expect(result.publicationTypes).toEqual(['Journal Article']);
      expect(result.keywords).toEqual(['asthma']);
      expect(result.articleDates).toHaveLength(1);
      expect(result.meshTerms).toBeUndefined();
      expect(result.grantList).toBeUndefined();
    });
  });
});

// ─── DataBankList (#257) ─────────────────────────────────────────────────────
//
// Through the production response handler: a single `DataBank` or
// `AccessionNumber` collapses to a scalar unless its path is declared an
// array, and an all-digit accession is coerced to a number unless its path is
// declared verbatim.

describe('dataBanks from DataBankList (#257)', () => {
  /** JOURNAL_ARTICLE_XML with `banks` as its DataBankList, in DTD position. */
  const withBanks = (banks: string) =>
    JOURNAL_ARTICLE_XML.replace(
      '<Language>eng</Language>',
      `<Language>eng</Language><DataBankList CompleteYN="Y">${banks}</DataBankList>`,
    );
  const bank = (name: string, ...accessions: string[]) =>
    `<DataBank><DataBankName>${name}</DataBankName>${
      accessions.length
        ? `<AccessionNumberList>${accessions.map((a) => `<AccessionNumber>${a}</AccessionNumber>`).join('')}</AccessionNumberList>`
        : ''
    }</DataBank>`;
  const parse = (xml: string) => {
    const [article] = parseArticleSet(parseArticleSetXml(articleSetXml(xml)));
    if (!article) throw new Error('fixture did not parse');
    return article;
  };

  it('reads one bank holding one accession (PMID 36857477)', () => {
    expect(parse(withBanks(bank('ClinicalTrials.gov', 'NCT03951753'))).dataBanks).toStrictEqual([
      { name: 'ClinicalTrials.gov', accessionNumbers: ['NCT03951753'] },
    ]);
  });

  it("reads several banks, each with several accessions, in NCBI's order", () => {
    const article = parse(
      withBanks(
        bank('GENBANK', 'AJ608289', 'AJ608290', 'AJ608291') +
          bank('PDB', '9TUW (RP.012-bound PfRIPR)', '9X4O, DcPSI-6LHCI') +
          bank('Dryad', '10.5061/dryad.8gtht7726'),
      ),
    );
    expect(article.dataBanks).toStrictEqual([
      { name: 'GENBANK', accessionNumbers: ['AJ608289', 'AJ608290', 'AJ608291'] },
      { name: 'PDB', accessionNumbers: ['9TUW (RP.012-bound PfRIPR)', '9X4O, DcPSI-6LHCI'] },
      { name: 'Dryad', accessionNumbers: ['10.5061/dryad.8gtht7726'] },
    ]);
  });

  it('keeps every accession of a long list (PMID 15782199 lists 1,000)', () => {
    const accessions = Array.from({ length: 1000 }, (_, i) => `BB${751502 + i}`);
    const [only] = parse(withBanks(bank('GENBANK', ...accessions))).dataBanks ?? [];
    expect(only?.accessionNumbers).toStrictEqual(accessions);
  });

  it('keeps an all-digit accession as NCBI wrote it', () => {
    const article = parse(
      withBanks(bank('OMIM', '300460', '0123', '1.50', '23000') + bank('OMIM', '162200')),
    );
    expect(article.dataBanks).toStrictEqual([
      { name: 'OMIM', accessionNumbers: ['300460', '0123', '1.50', '23000'] },
      { name: 'OMIM', accessionNumbers: ['162200'] },
    ]);
  });

  it('omits accessionNumbers for a bank listed without any', () => {
    expect(parse(withBanks(bank('figshare'))).dataBanks).toStrictEqual([{ name: 'figshare' }]);
  });

  it('has no dataBanks key on a record without a DataBankList, or on a Bookshelf record', () => {
    expect(parse(JOURNAL_ARTICLE_XML)).not.toHaveProperty('dataBanks');
    expect(parse(STATPEARLS_CHAPTER_XML)).not.toHaveProperty('dataBanks');
  });
});

describe('ISSNLinking (#253)', () => {
  // JOURNAL_ARTICLE_XML: `<ISSN IssnType="Electronic">2046-4924</ISSN>`, ISSN-L 1366-5278
  const parse = (xml: string, includeIssnLinking?: boolean) => {
    const [article] = parseArticleSet(
      parseArticleSetXml(articleSetXml(xml)),
      includeIssnLinking === undefined ? {} : { includeIssnLinking },
    );
    if (!article) throw new Error('fixture did not parse');
    return article;
  };

  it('reads MedlineJournalInfo/ISSNLinking into journalInfo when asked', () => {
    const { journalInfo } = parse(JOURNAL_ARTICLE_XML, true);
    expect(journalInfo?.issnLinking).toBe('1366-5278');
    expect(journalInfo?.eIssn).toBe('2046-4924');
    expect(journalInfo?.issn).toBeUndefined();
  });

  it('leaves it off by default and when declined, so a record reads as it did', () => {
    const asItWas = {
      title: 'Health technology assessment (Winchester, England)',
      isoAbbreviation: 'Health Technol Assess',
      eIssn: '2046-4924',
      volume: '30',
      issue: '57',
      pages: '1-32',
      publicationDate: { year: '2026', month: 'Jul' },
    };
    expect(parse(JOURNAL_ARTICLE_XML).journalInfo).toStrictEqual(asItWas);
    expect(parse(JOURNAL_ARTICLE_XML, false).journalInfo).toStrictEqual(asItWas);
  });

  it('omits it for a record that carries none', () => {
    const noLinking = JOURNAL_ARTICLE_XML.replace('<ISSNLinking>1366-5278</ISSNLinking>', '');
    expect(parse(noLinking, true).journalInfo).not.toHaveProperty('issnLinking');
  });
});

describe('Bookshelf records (#114)', () => {
  const parseSet = (...records: string[]) =>
    parseArticleSet(parseArticleSetXml(articleSetXml(...records)));

  it('omits a chapter date part the record does not carry, never writing "" (#213)', () => {
    const contribution = (inner: string) =>
      STATPEARLS_CHAPTER_XML.replace(
        '<ContributionDate><Year>2023</Year><Month>7</Month><Day>23</Day></ContributionDate>',
        `<ContributionDate>${inner}</ContributionDate><DateRevised><Year>2024</Year><Month>1</Month><Day>2</Day></DateRevised>`,
      );
    expect(
      parseSet(contribution('<Year>2023</Year><Month>7</Month>'))[0]?.articleDates,
    ).toStrictEqual([
      { dateType: 'ContributionDate', year: '2023', month: '7' },
      { dateType: 'DateRevised', year: '2024', month: '1', day: '2' },
    ]);
    expect(
      parseSet(contribution('<Year>2023</Year><Season>Spring</Season>'))[0]?.articleDates?.[0],
    ).toStrictEqual({ dateType: 'ContributionDate', year: '2023' });
  });

  describe('the reproduction — PMIDs 20301425 and 29262038', () => {
    const bookOnlySet = () =>
      parseArticleSetXml(articleSetXml(GENEREVIEWS_CHAPTER_XML, STATPEARLS_CHAPTER_XML));

    it('reading PubmedArticleSet.PubmedArticle alone still yields nothing', () => {
      // The defect, pinned: the wrapper is present and no error is raised, so
      // both PMIDs fall through to `unavailablePmids` with nothing to explain it.
      expect(ensureArray(bookOnlySet().PubmedArticle)).toHaveLength(0);
    });

    it('parseArticleSet returns both records', () => {
      expect(parseArticleSet(bookOnlySet()).map((r) => r.pmid)).toEqual(['20301425', '29262038']);
    });
  });

  it('parses a single-book response, which upstream sends as a scalar', () => {
    const records = parseSet(GENEREVIEWS_CHAPTER_XML);
    expect(records).toHaveLength(1);
    expect(records[0]?.pmid).toBe('20301425');
  });

  describe('chapter with book editors (GeneReviews, PMID 20301425)', () => {
    const record = () => parseSet(GENEREVIEWS_CHAPTER_XML)[0];

    it('is a book-chapter titled by its ArticleTitle', () => {
      expect(record()?.recordType).toBe('book-chapter');
      expect(record()?.title).toBe(
        'BRCA1- and BRCA2-Associated Hereditary Breast and Ovarian Cancer',
      );
    });

    it('puts the chapter authors in authors and the book editors in book.editors', () => {
      expect(record()?.authors?.map((a) => a.lastName)).toEqual(['Petrucelli', 'Daly', 'Pal']);
      expect(record()?.book?.editors?.map((e) => e.lastName)).toEqual([
        'Adam',
        'Bick',
        'Mirzaa',
        'Wallace',
        'Amemiya',
      ]);
    });

    it('carries editors as name parts only, never affiliations', () => {
      expect(record()?.book?.editors?.[0]).toEqual({
        lastName: 'Adam',
        firstName: 'Margaret P',
        initials: 'MP',
      });
    });

    it('renders the BookTitle registered mark without the ASCII caret fallback', () => {
      expect(record()?.book?.title).toBe('GeneReviews®');
    });

    it('carries the imprint, the date range, the medium and the Bookshelf accession', () => {
      expect(record()?.book).toMatchObject({
        publisher: 'University of Washington, Seattle',
        publisherLocation: 'Seattle (WA)',
        pubDate: '1993',
        beginningDate: '1993',
        endingDate: '2026',
        medium: 'Internet',
        accession: 'NBK1247',
      });
    });

    it('never synthesizes a journal from the book', () => {
      expect(record()?.journalInfo).toBeUndefined();
    });

    it('keeps chapter-author affiliations, the abstract, keywords and dates', () => {
      expect(record()?.affiliations).toHaveLength(3);
      expect(record()?.abstractText).toContain('CLINICAL CHARACTERISTICS:');
      expect(record()?.keywords).toContain('BRCA1- and BRCA2-Associated HBOC');
      expect(record()?.publicationTypes).toEqual(['Review']);
      expect(record()?.articleDates).toEqual([
        { dateType: 'ContributionDate', year: '1998', month: '9', day: '4' },
        { dateType: 'DateRevised', year: '2026', month: '3', day: '25' },
      ]);
    });
  });

  describe('chapter with no authors and no editors (LactMed, PMID 29999637)', () => {
    const record = () => parseSet(LACTMED_CHAPTER_XML)[0];

    it('is still a book-chapter with a venue', () => {
      expect(record()?.recordType).toBe('book-chapter');
      expect(record()?.title).toBe('Carboplatin');
      expect(record()?.book?.title).toBe('Drugs and Lactation Database (LactMed®)');
    });

    it('reports no authors and no editors rather than inventing either', () => {
      expect(record()?.authors).toEqual([]);
      expect(record()?.book?.editors).toBeUndefined();
      expect(record()?.affiliations).toBeUndefined();
    });
  });

  describe('whole-book record with no ArticleTitle (ADA, PMID 42715368)', () => {
    const record = () => parseSet(ADA_WHOLE_BOOK_XML)[0];

    it('is a book whose title falls back to BookTitle', () => {
      expect(record()?.recordType).toBe('book');
      expect(record()?.title).toBe(
        'A Practical Guide to Hypoglycemia: New Approaches to Overcoming a Persistent Barrier to Optimal Glycemic Management',
      );
      expect(record()?.title).toBe(record()?.book?.title);
    });

    it('separates the book-level DOI from the record DOI and keeps the collection', () => {
      expect(record()?.book?.doi).toBe('10.2337/db20261');
      expect(record()?.doi).toBe('10.2337/db20261');
      expect(record()?.book?.collectionTitle).toBe('ADA Clinical Compendia Series');
      expect(record()?.book?.accession).toBe('NBK624619');
    });

    it('reports no authors, no editors and no medium rather than filling them in', () => {
      expect(record()?.authors).toEqual([]);
      expect(record()?.book?.editors).toBeUndefined();
      expect(record()?.book?.medium).toBeUndefined();
    });
  });

  describe('multi-ISBN whole-book record (National Academies, PMID 42691195)', () => {
    const record = () => parseSet(NAP_WHOLE_BOOK_XML)[0];

    it('keeps every ISBN verbatim, leading zero included', () => {
      expect(record()?.book?.isbns).toEqual(['9780309605397', '0309605393']);
    });

    it('promotes a book-level author list when the record has no chapter authors', () => {
      expect(record()?.authors?.[0]?.collectiveName).toContain('National Academies of Sciences');
      expect(record()?.book?.editors).toBeUndefined();
    });
  });

  describe('mixed PubmedArticle + PubmedBookArticle set', () => {
    it('returns every record, each tagged with its own recordType', () => {
      const records = parseSet(LACTMED_CHAPTER_XML, GENEREVIEWS_CHAPTER_XML, JOURNAL_ARTICLE_XML);
      expect(records.map((r) => [r.pmid, r.recordType])).toEqual([
        ['29999637', 'book-chapter'],
        ['20301425', 'book-chapter'],
        ['42474064', 'journal-article'],
      ]);
    });

    it('leaves the journal record exactly as it was, apart from the discriminator', () => {
      const journal = parseSet(JOURNAL_ARTICLE_XML, ADA_WHOLE_BOOK_XML)[0];
      expect(journal?.recordType).toBe('journal-article');
      expect(journal?.book).toBeUndefined();
      expect(journal?.journalInfo?.title).toBe(
        'Health technology assessment (Winchester, England)',
      );
      expect(journal?.journalInfo?.pages).toBe('1-32');
      expect(journal?.doi).toBe('10.3310/KGTO6391');
      expect(journal?.pmcId).toBe('PMC13403055');
      expect(journal?.meshTerms).toHaveLength(2);
    });
  });

  it('returns an empty list for an undefined set', () => {
    expect(parseArticleSet(undefined)).toEqual([]);
  });
});

describe('CommentsCorrectionsList (#178)', () => {
  const parseSet = (...records: string[]) =>
    parseArticleSet(parseArticleSetXml(articleSetXml(...records)));
  const record = (xml: string) => parseSet(xml)[0];

  describe('a 29-entry list (PMID 9500320)', () => {
    it('keeps every entry in upstream order, retraction and concern notices included', () => {
      const commentIn = (pmids: string[]) => pmids.map((pmid) => `CommentIn ${pmid}`);
      expect(
        record(RETRACTED_ARTICLE_XML)?.commentsCorrections?.map((e) => `${e.refType} ${e.pmid}`),
      ).toEqual([
        ...commentIn([
          '9500313',
          '9525390',
          '9525391',
          '9525392',
          '9525393',
          '9525394',
          '9525395',
          '9525396',
          '9643815',
          '9643816',
          '9643817',
          '9643818',
          '9643820',
          '9643821',
          '9643822',
          '9643823',
          '9683237',
          '10963264',
          '10963266',
          '10963267',
          '12086756',
          '15016482',
        ]),
        'RetractionIn 15016483',
        ...commentIn(['15022645', '15022648', '15022649', '15022650']),
        'RetractionIn 20137807',
        'ExpressionOfConcernIn 21971344',
      ]);
    });

    it('carries the RefSource citation verbatim and no note NCBI did not supply', () => {
      const entries = record(RETRACTED_ARTICLE_XML)?.commentsCorrections ?? [];
      expect(entries[0]).toEqual({
        refType: 'CommentIn',
        refSource: 'Lancet. 1998 Feb 28;351(9103):611-2. doi: 10.1016/S0140-6736(05)78423-3.',
        pmid: '9500313',
      });
      expect(entries.find((e) => e.pmid === '21971344')).toEqual({
        refType: 'ExpressionOfConcernIn',
        refSource:
          'Eur J Gastroenterol Hepatol. 2011 Nov;23(11):1082. doi: 10.1097/MEG.0b013e328349d184.',
        pmid: '21971344',
      });
    });

    it('leaves publicationTypes as NCBI supplied them', () => {
      expect(record(RETRACTED_ARTICLE_XML)?.publicationTypes).toEqual([
        'Journal Article',
        "Research Support, Non-U.S. Gov't",
        'Retracted Publication',
      ]);
    });
  });

  it('decodes a note given as numeric character references and adds no pmid (PMID 23300797)', () => {
    const parsed = record(ERRATUM_NOTE_ARTICLE_XML);
    expect(parsed?.commentsCorrections).toEqual([
      {
        refType: 'ErratumIn',
        refSource:
          'PLoS One. 2013;8(6). doi:10.1371/annotation/df743c15-c50e-4d00-a24d-510e15f9a73b',
        note: 'Fuβer, Fabian [corrected to Fußer, Fabian]',
      },
    ]);
    expect(parsed?.commentsCorrections?.[0]).not.toHaveProperty('pmid');
    // An erratum link is not a publication type; none is inferred from it.
    expect(parsed?.publicationTypes).toEqual([
      'Journal Article',
      "Research Support, Non-U.S. Gov't",
    ]);
  });

  it('omits the pmid key on an entry whose linked record has none (PMID 8643635)', () => {
    const entries = record(PUBLISHED_ERRATUM_XML)?.commentsCorrections;
    expect(entries).toEqual([
      { refType: 'ErratumIn', refSource: 'Proc Natl Acad Sci U S A 1996 Aug 20;93(17):9302' },
      {
        refType: 'ErratumFor',
        refSource:
          'Proc Natl Acad Sci U S A. 1995 Jul 18;92(15):7090-4. doi: 10.1073/pnas.92.15.7090.',
        pmid: '7624375',
      },
    ]);
    expect(Object.keys(entries?.[0] ?? {})).toEqual(['refType', 'refSource']);
  });

  describe('a one-entry list (PMID 20137807)', () => {
    it('reaches the parser as an array, not a collapsed scalar', () => {
      const set = parseArticleSetXml(articleSetXml(RETRACTION_NOTICE_XML));
      const list = ensureArray(set.PubmedArticle)[0]?.MedlineCitation.CommentsCorrectionsList;
      expect(Array.isArray(list?.CommentsCorrections)).toBe(true);
    });

    it('returns a one-element array', () => {
      expect(record(RETRACTION_NOTICE_XML)?.commentsCorrections).toEqual([
        {
          refType: 'RetractionOf',
          refSource: 'Lancet. 1998 Feb 28;351(9103):637-41. doi: 10.1016/s0140-6736(97)11096-0.',
          pmid: '9500320',
        },
      ]);
    });
  });

  it('returns a purely numeric RefSource, Note and PMID as strings', () => {
    // The flat parser coerces numeric-looking text (`parseTagValue`): a number would
    // fail the output schema's string fields, and one read back with `String()` loses
    // its spelling — `1.50` → `1.5`, `007` → `7`.
    const numeric = RETRACTION_NOTICE_XML.replace(
      /<RefSource>.*?<\/RefSource>/,
      '<RefSource>1.50</RefSource>',
    ).replace('</PMID></CommentsCorrections>', '</PMID><Note>007</Note></CommentsCorrections>');
    expect(record(numeric)?.commentsCorrections).toEqual([
      { refType: 'RetractionOf', refSource: '1.50', pmid: '9500320', note: '007' },
    ]);
  });

  it('keeps the numeric coercion of an element named Note outside the list', () => {
    // The verbatim exemption is scoped to CommentsCorrections by path, not by tag name.
    const elsewhere = RETRACTION_NOTICE_XML.replace(
      '<Article PubModel',
      '<Note>007</Note><Article PubModel',
    );
    const set = parseArticleSetXml(articleSetXml(elsewhere));
    const citation = ensureArray(set.PubmedArticle)[0]?.MedlineCitation as unknown as {
      Note?: unknown;
    };
    expect(citation.Note).toBe(7);
  });

  it('drops a Cites entry and keeps the entries on either side of it in order', () => {
    const entries = record(PUBLISHED_ERRATUM_WITH_CITES_XML)?.commentsCorrections;
    expect(entries?.map((e) => e.refType)).toEqual(['ErratumIn', 'ErratumFor']);
    expect(entries).toEqual(record(PUBLISHED_ERRATUM_XML)?.commentsCorrections);
  });

  it('omits the field when every entry is a Cites entry', () => {
    const citesOnly = PUBLISHED_ERRATUM_WITH_CITES_XML.replace(
      /<CommentsCorrections RefType="Erratum(?:In|For)">.*?<\/CommentsCorrections>/g,
      '',
    );
    expect(citesOnly).toContain('RefType="Cites"');
    expect(record(citesOnly)).not.toHaveProperty('commentsCorrections');
  });

  it('omits the field when the record carries no list', () => {
    expect(record(JOURNAL_ARTICLE_XML)).not.toHaveProperty('commentsCorrections');
  });

  it('never sets the field on a Bookshelf record', () => {
    for (const parsed of parseSet(GENEREVIEWS_CHAPTER_XML, ADA_WHOLE_BOOK_XML)) {
      expect(parsed).not.toHaveProperty('commentsCorrections');
    }
  });

  it('keeps each record’s own list in a mixed batch', () => {
    const records = parseSet(RETRACTED_ARTICLE_XML, RETRACTION_NOTICE_XML, JOURNAL_ARTICLE_XML);
    expect(records.map((r) => [r.pmid, r.commentsCorrections?.length])).toEqual([
      ['9500320', 29],
      ['20137807', 1],
      ['42474064', undefined],
    ]);
  });
});

describe('InvestigatorList (#216)', () => {
  const parseSet = (records: string[], options: { includeInvestigators?: boolean } = {}) =>
    parseArticleSet(parseArticleSetXml(articleSetXml(...records)), options);
  const withFlag = (xml: string) => parseSet([xml], { includeInvestigators: true })[0];
  const byDefault = (xml: string) => parseSet([xml])[0];

  it('reaches the parser as arrays at every level when each holds one element', () => {
    const set = parseArticleSetXml(articleSetXml(consortiumRecordXml(SINGLETON_LIST_XML)));
    const lists = ensureArray(set.PubmedArticle)[0]?.MedlineCitation.InvestigatorList;
    expect(Array.isArray(lists)).toBe(true);
    const investigators = ensureArray(lists)[0]?.Investigator;
    expect(Array.isArray(investigators)).toBe(true);
    expect(Array.isArray(ensureArray(investigators)[0]?.AffiliationInfo)).toBe(true);
  });

  it('flattens two lists in upstream order, with an ORCID and affiliations by index', () => {
    expect(withFlag(CONSORTIUM_XML)?.investigators).toEqual(CONSORTIUM_INVESTIGATORS);
  });

  it("appends investigator affiliations after the authors' and reuses an author's index", () => {
    const flagged = withFlag(CONSORTIUM_XML);
    const plain = byDefault(CONSORTIUM_XML);
    expect(plain?.affiliations).toEqual([BDI, TGU]);
    expect(flagged?.affiliations).toEqual([BDI, TGU, KENNEDY]);
    expect(flagged?.authors).toEqual(plain?.authors);
    expect(flagged?.authors).toEqual([
      { lastName: 'Ali', firstName: 'Sharib', initials: 'S', affiliationIndices: [0] },
      { collectiveName: 'TGU Investigators', affiliationIndices: [1] },
    ]);
  });

  it('parses a single <Investigator> as a one-element array', () => {
    const parsed = withFlag(consortiumRecordXml(SINGLETON_LIST_XML));
    expect(parsed?.investigators).toEqual([
      { lastName: 'Walsh', firstName: 'Alissa', initials: 'A', affiliationIndices: [2] },
    ]);
    expect(parsed?.affiliations).toEqual([BDI, TGU, KENNEDY]);
  });

  it('omits a name part the investigator lacks, never writing ""', () => {
    const parsed = withFlag(
      consortiumRecordXml(
        '<InvestigatorList><Investigator ValidYN="Y"><LastName>Solo</LastName></Investigator></InvestigatorList>',
      ),
    );
    expect(parsed?.investigators).toStrictEqual([{ lastName: 'Solo' }]);
  });

  it("returns no investigators by default and leaves affiliations as the authors' own", () => {
    const parsed = byDefault(CONSORTIUM_XML);
    expect(parsed).not.toHaveProperty('investigators');
    expect(parsed?.affiliations).toEqual([BDI, TGU]);
  });

  it('omits the field for a record with no list and for an empty list', () => {
    expect(withFlag(JOURNAL_ARTICLE_XML)).not.toHaveProperty('investigators');
    const empty = withFlag(consortiumRecordXml('<InvestigatorList></InvestigatorList>'));
    expect(empty).not.toHaveProperty('investigators');
    expect(empty?.affiliations).toEqual([BDI, TGU]);
  });

  it('never sets the field on a Bookshelf record, even one carrying a list', () => {
    const chapter = GENEREVIEWS_CHAPTER_XML.replace(
      '</AuthorList><PublicationType',
      `</AuthorList>${SINGLETON_LIST_XML}<PublicationType`,
    );
    expect(chapter).toContain('<InvestigatorList>');
    const [parsed] = parseSet([chapter], { includeInvestigators: true });
    expect(parsed?.recordType).toBe('book-chapter');
    expect(parsed).not.toHaveProperty('investigators');
    expect(parsed?.affiliations).not.toContain(KENNEDY);
  });

  it("keeps each record's own investigators and affiliation numbering in a mixed batch", () => {
    const records = parseSet(
      [CONSORTIUM_XML, JOURNAL_ARTICLE_XML, consortiumRecordXml(SINGLETON_LIST_XML, '40000217')],
      { includeInvestigators: true },
    );
    expect(records.map((r) => [r.pmid, r.investigators?.length])).toEqual([
      ['40000216', 3],
      ['42474064', undefined],
      ['40000217', 1],
    ]);
    expect(records[2]?.investigators?.[0]?.affiliationIndices).toEqual([2]);
    expect(records[2]?.affiliations).toEqual([BDI, TGU, KENNEDY]);
  });
});

describe('author name suffixes (#226)', () => {
  const parseOne = (xml: string, options: { includeInvestigators?: boolean } = {}) => {
    const parsed = parseArticleSet(parseArticleSetXml(articleSetXml(xml)), options)[0];
    if (!parsed) throw new Error('fixture did not parse');
    return parsed;
  };

  it('keeps an author Suffix verbatim and omits the field for authors without one (PMID 34525284)', () => {
    expect(parseOne(FRENCK_JR_XML).authors).toStrictEqual([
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
  });

  it('keeps an ordinal suffix as NCBI writes it, with no rewriting (PMID 42409342)', () => {
    const authors = parseOne(HORMUTH_2ND_XML).authors ?? [];
    expect(authors.map((a) => [a.lastName, a.suffix])).toEqual([
      ['Das', undefined],
      ['Hormuth', '2nd'],
      ['Virostko', undefined],
      ['Parker', undefined],
      ['Quarles', undefined],
      ['Yankeelov', undefined],
    ]);
    expect(authors.filter((a) => 'suffix' in a)).toHaveLength(1);
  });

  it('omits an empty Suffix element rather than writing ""', () => {
    const result = extractAuthors({
      Author: [{ LastName: { '#text': 'Solo' }, Suffix: { '#text': '' } }],
    });
    expect(result.authors[0]).not.toHaveProperty('suffix');
  });

  it('reads an investigator Suffix, retiring the name-parts-only gap (PMID 19117881)', () => {
    const { investigators, authors } = parseOne(AAP_INVESTIGATORS_XML, {
      includeInvestigators: true,
    });
    expect(authors).toEqual([
      { collectiveName: 'American Academy of Pediatrics Committee on Infectious Diseases' },
    ]);
    expect(investigators).toHaveLength(13);
    expect(investigators?.filter((inv) => inv.suffix)).toStrictEqual([
      { lastName: 'Bocchini', firstName: 'Joseph A', initials: 'JA', suffix: 'Jr' },
      { lastName: 'Frenck', firstName: 'Robert W', initials: 'RW', suffix: 'Jr' },
    ]);
    expect(investigators?.[1]).toStrictEqual({
      lastName: 'Bradley',
      firstName: 'John S',
      initials: 'JS',
    });
  });

  it('carries a suffix onto a Bookshelf editor and a chapter author', () => {
    // No sampled Bookshelf record carries a suffix; the DTD permits one in
    // either `Book/AuthorList`, so the GeneReviews chapter gains two.
    const chapter = parseOne(
      GENEREVIEWS_CHAPTER_XML.replace(
        '<LastName>Adam</LastName><ForeName>Margaret P</ForeName><Initials>MP</Initials>',
        '<LastName>Adam</LastName><ForeName>Margaret P</ForeName><Initials>MP</Initials><Suffix>3rd</Suffix>',
      ).replace(
        '<LastName>Petrucelli</LastName><ForeName>Nancie</ForeName><Initials>N</Initials>',
        '<LastName>Petrucelli</LastName><ForeName>Nancie</ForeName><Initials>N</Initials><Suffix>Jr</Suffix>',
      ),
    );
    expect(chapter.book?.editors?.[0]).toStrictEqual({
      lastName: 'Adam',
      firstName: 'Margaret P',
      initials: 'MP',
      suffix: '3rd',
    });
    expect(chapter.book?.editors?.[1]).not.toHaveProperty('suffix');
    expect(chapter.authors?.[0]).toMatchObject({ lastName: 'Petrucelli', suffix: 'Jr' });
  });
});

describe('text NCBI double-encodes, decoded one layer (#255)', () => {
  const parseOne = (xml: string) => {
    const parsed = parseArticleSet(parseArticleSetXml(articleSetXml(xml)), {
      includeInvestigators: true,
    })[0];
    if (!parsed) throw new Error('fixture did not parse');
    return parsed;
  };

  it('reads R&D in an abstract that ships R&amp;amp;D (PMID 30893882)', () => {
    expect(parseOne(R_AND_D_ABSTRACT_XML).abstractText).toBe(
      'The amyloid hypothesis, currently the prevalent theory for AD, defends the deposition of β-amyloid protein (Aβ) aggregates as the trigger of a series of events leading to neuronal dysfunction and dementia. Hence, several research and development (R&D) programs have been led by the pharmaceutical industry in an effort to discover effective and safety anti-amyloid agents as disease modifying agents for AD.',
    );
  });

  it('reads an apostrophe in a title and a less-than sign in an abstract (PMID 42138044)', () => {
    const record = parseOne(APOS_TITLE_XML);
    expect(record.title).toBe(
      "Cervical Vestibular-Evoked Myogenic Potentials (cVEMPs) in Parkinson's Disease Patients: Prospective, Case-Control study.",
    );
    expect(record.abstractText).toContain(
      'A statistically significant difference (P < 0.001) was found between the two groups',
    );
    // The section labels were double-encoded HTML, stripped before the decode
    // could turn them into tag text; the break after the sentence stays. (#262)
    expect(record.abstractText).toMatch(
      /^Introduction: Postural stability .+ remains limited\. Aim: To elucidate .+ Methods: This prospective/,
    );
    expect(record.abstractText).not.toMatch(/<\/?b>|&(?:lt|gt|apos);/);
  });

  describe('entity-encoded tags in an abstract, stripped before the decode (#262)', () => {
    /** `xml` with `from` replaced by `to`, failing when `from` is absent: a no-op edit would test the fixture unedited. */
    const edited = (xml: string, from: string, to: string) => {
      expect(xml).toContain(from);
      return xml.replace(from, to);
    };

    it('reads an abstract wrapped in encoded paragraph, label and line-wrap tags (PMID 42515993)', () => {
      // The closing tag lacks its `;`, so it is no tag: it keeps what the decode makes of it.
      expect(parseOne(ENCODED_TAGS_ABSTRACT_XML).abstractText).toBe(
        'Introduction: Pollen monitoring plays an important role in modern allergy care. Quantitatively determining airborne pollen concentrations serves as a clinically relevant tool for diagnosis, treatment, disease monitoring, and prevention. Aim: The study provides an overview of current clinical applications of pollen monitoring in allergology and otolaryngology, and its integration with new technologies that support precision medicine. Conclusions: Pollen monitoring is a clinically significant component of personalised management of allergic respiratory diseases. Integration with advanced technologies is expected to improve diagnostic accuracy, optimise allergen immunotherapy, strengthen preventive strategies, and support the ongoing development of precision medicine.</p&gt.',
      );
    });

    it('keeps a tag the XML encoded once: the parser already decoded it to text', () => {
      const { abstractText } = parseOne(
        edited(
          APOS_TITLE_XML,
          '&amp;lt;b&amp;gt;Aim:&amp;lt;/b&amp;gt;',
          '&lt;b&gt;Aim:&lt;/b&gt;',
        ),
      );
      expect(abstractText).toContain('remains limited.<b>Aim:</b> To elucidate');
      expect(abstractText).toContain('Methods: This prospective');
    });

    it('keeps the blank line between labelled sections', () => {
      const { abstractText } = parseOne(
        edited(
          edited(
            R_AND_D_KEYWORD_XML,
            'investment in R&amp;amp;D of ATMPs</AbstractText>',
            'investment in R&amp;amp;D of ATMPs&amp;lt;/p&amp;gt;</AbstractText>',
          ),
          '<AbstractText Label="CONCLUSIONS">Despite',
          '<AbstractText Label="CONCLUSIONS">&amp;lt;p&amp;gt;Despite',
        ),
      );
      expect(abstractText).toMatch(
        /\(R&D\)\. Data on investment in R&D of ATMPs\n\nCONCLUSIONS: Despite the need/,
      );
    });

    it('strips them in a Bookshelf chapter abstract too', () => {
      const { abstractText } = parseOne(
        edited(
          GENEREVIEWS_CHAPTER_XML,
          '<AbstractText Label="DIAGNOSIS/TESTING">The diagnosis',
          '<AbstractText Label="DIAGNOSIS/TESTING">The&amp;lt;br /&amp;gt;diagnosis',
        ),
      );
      expect(abstractText).toContain('\n\nDIAGNOSIS/TESTING: The diagnosis of');
    });
  });

  it('reads R&D in a keyword and across labelled abstract sections (PMID 35945103)', () => {
    const record = parseOne(R_AND_D_KEYWORD_XML);
    expect(record.keywords).toEqual([
      'ATMPs',
      'Brazil',
      'R&D',
      'advanced therapy medicinal products',
      'public funding',
    ]);
    expect(record.abstractText).toMatch(
      /^BACKGROUND AIMS: .+ \(R&D\)\. Data on investment in R&D of ATMPs\n\nCONCLUSIONS: Despite the need to implement improvements in ATMP R&D financing policy/,
    );
    expect(record.abstractText).not.toContain('&amp;');
  });

  it('reads R&D in an affiliation and deduplicates on the decoded text (PMID 35796717)', () => {
    expect(parseOne(R_AND_D_AFFILIATION_XML).affiliations).toEqual([
      'MRC Metabolic Diseases Unit, Wellcome-MRC Institute of Metabolic Science, University of Cambridge, Cambridge, UK.',
      'Department of Clinical Biochemistry, NIHR Cambridge Biomedical Research Centre, Cambridge, UK.',
      'Biologics Engineering, R&D, AstraZeneca, Cambridge, UK.',
      'Department of Biochemistry, University of Cambridge, 80 Tennis Court Road, Cambridge CB2 1GA, UK.',
    ]);

    // A co-author whose deposit encodes the same affiliation once shares its index.
    const withCoauthor = parseOne(
      R_AND_D_AFFILIATION_XML.replace(
        '</AuthorList>',
        '<Author ValidYN="Y"><LastName>Roth</LastName><ForeName>Regina</ForeName><Initials>R</Initials><AffiliationInfo><Affiliation>Biologics Engineering, R&amp;D, AstraZeneca, Cambridge, UK.</Affiliation></AffiliationInfo></Author></AuthorList>',
      ),
    );
    expect(withCoauthor.affiliations).toHaveLength(4);
    expect(withCoauthor.authors?.[1]?.affiliationIndices).toEqual([2, 3]);
    expect(withCoauthor.authors?.[3]?.affiliationIndices).toEqual([2]);
  });

  it("decodes an investigator's affiliation into the shared list", () => {
    const record = parseOne(
      R_AND_D_AFFILIATION_XML.replace(
        '</Article>',
        '</Article><InvestigatorList><Investigator ValidYN="Y"><LastName>Jermutus</LastName><ForeName>Lutz</ForeName><Initials>L</Initials><AffiliationInfo><Affiliation>Biologics Engineering, R&amp;amp;D, AstraZeneca, Cambridge, UK.</Affiliation></AffiliationInfo></Investigator><Investigator ValidYN="Y"><LastName>Backmark</LastName><ForeName>Anna</ForeName><Initials>A</Initials><AffiliationInfo><Affiliation>Discovery Sciences, R&amp;amp;D, AstraZeneca, Gothenburg, Sweden.</Affiliation></AffiliationInfo></Investigator></InvestigatorList>',
      ),
    );
    expect(record.investigators?.map((inv) => inv.affiliationIndices)).toEqual([[2], [4]]);
    expect(record.affiliations?.[4]).toBe(
      'Discovery Sciences, R&D, AstraZeneca, Gothenburg, Sweden.',
    );
  });

  it('decodes one layer only: &amp;amp;lt; reaches the record as &lt;, a bare & stays', () => {
    const record = parseOne(
      R_AND_D_ABSTRACT_XML.replace(
        "Targets for Alzheimer's Disease.",
        'Targets &amp;amp;lt;AD&amp;amp;gt; at AT&amp;T &amp;#x3b3; &amp;amp;#x3b3;.',
      ),
    );
    expect(record.title).toBe(
      'BACE-1 and γ-Secretase as Therapeutic Targets &lt;AD&gt; at AT&T γ &#x3b3;.',
    );
  });

  it('decodes a Bookshelf chapter title, a whole-book title, and a book keyword', () => {
    const chapter = parseOne(
      GENEREVIEWS_CHAPTER_XML.replace(
        'Ovarian Cancer</ArticleTitle>',
        'Ovarian Cancer: Q&amp;amp;A</ArticleTitle>',
      ),
    );
    expect(chapter.title).toBe(
      'BRCA1- and BRCA2-Associated Hereditary Breast and Ovarian Cancer: Q&A',
    );

    const book = parseOne(
      ADA_WHOLE_BOOK_XML.replace(
        'A Practical Guide to Hypoglycemia:',
        'A Practical Guide to Hypoglycemia &amp;amp; Hyperglycemia:',
      ),
    );
    expect(book.title).toMatch(/^A Practical Guide to Hypoglycemia & Hyperglycemia: New/);
    expect(book.book?.title).toBe(book.title);

    const lactmed = parseOne(
      LACTMED_CHAPTER_XML.replace(
        '<Keyword MajorTopicYN="N">carboplatin</Keyword>',
        '<Keyword MajorTopicYN="N">carboplatin &amp;amp; breastfeeding</Keyword>',
      ),
    );
    expect(lactmed.keywords?.[0]).toBe('carboplatin & breastfeeding');
  });
});

// ─── Substances, languages and the vernacular title (#295) ───────────────────
//
// Through the production response handler: a lone `Chemical` or `Language`
// collapses to a scalar unless its path is declared an array, a
// `RegistryNumber` of `0` or all digits is coerced to a number unless its path
// is declared verbatim, and inline markup in a title is flattened before parse.

describe('chemicals, languages and vernacularTitle (#295)', () => {
  const parseOne = (xml: string, options?: Parameters<typeof parseArticleSet>[1]) => {
    const [record] = parseArticleSet(parseArticleSetXml(articleSetXml(xml)), options);
    if (!record) throw new Error('no record parsed');
    return record;
  };

  /** PMID 31535829 (DAPA-HF), verbatim: five `D` entries carrying `0`, then the drug. */
  const DAPA_HF_CHEMICALS =
    '<ChemicalList><Chemical><RegistryNumber>0</RegistryNumber><NameOfSubstance UI="D001559">Benzhydryl Compounds</NameOfSubstance></Chemical><Chemical><RegistryNumber>0</RegistryNumber><NameOfSubstance UI="D002317">Cardiovascular Agents</NameOfSubstance></Chemical><Chemical><RegistryNumber>0</RegistryNumber><NameOfSubstance UI="D005960">Glucosides</NameOfSubstance></Chemical><Chemical><RegistryNumber>0</RegistryNumber><NameOfSubstance UI="D006442">Glycated Hemoglobin</NameOfSubstance></Chemical><Chemical><RegistryNumber>0</RegistryNumber><NameOfSubstance UI="D000077203">Sodium-Glucose Transporter 2 Inhibitors</NameOfSubstance></Chemical><Chemical><RegistryNumber>1ULL0QJ8UC</RegistryNumber><NameOfSubstance UI="C529054">dapagliflozin</NameOfSubstance></Chemical></ChemicalList>';
  /** PMID 30831668, verbatim: a one-substance list. */
  const ONE_CHEMICAL =
    '<ChemicalList><Chemical><RegistryNumber>0</RegistryNumber><NameOfSubstance UI="D000509">alpha-Fetoproteins</NameOfSubstance></Chemical></ChemicalList>';
  /** PMID 39701097, verbatim: Irinotecan's UNII is all digits. */
  const IRINOTECAN_CHEMICALS =
    '<ChemicalList><Chemical><RegistryNumber>7673326042</RegistryNumber><NameOfSubstance UI="D000077146">Irinotecan</NameOfSubstance></Chemical><Chemical><RegistryNumber>U3P01618RT</RegistryNumber><NameOfSubstance UI="D005472">Fluorouracil</NameOfSubstance></Chemical><Chemical><RegistryNumber>0</RegistryNumber><NameOfSubstance UI="D008081">Liposomes</NameOfSubstance></Chemical><Chemical><RegistryNumber>31YO63LBSN</RegistryNumber><NameOfSubstance UI="D000077594">Nivolumab</NameOfSubstance></Chemical><Chemical><RegistryNumber>Q573I9DVLP</RegistryNumber><NameOfSubstance UI="D002955">Leucovorin</NameOfSubstance></Chemical></ChemicalList>';

  /** {@link JOURNAL_ARTICLE_XML} with `list` as its ChemicalList, in DTD position. */
  const withChemicals = (list: string) =>
    JOURNAL_ARTICLE_XML.replace('</MedlineJournalInfo>', `</MedlineJournalInfo>${list}`);
  /** {@link JOURNAL_ARTICLE_XML} with `languages` for its Language and `vernacular` as its VernacularTitle. */
  const withLanguages = (languages: string, vernacular?: string) =>
    JOURNAL_ARTICLE_XML.replace('<Language>eng</Language>', languages).replace(
      '</PublicationTypeList>',
      `</PublicationTypeList>${vernacular === undefined ? '' : `<VernacularTitle>${vernacular}</VernacularTitle>`}`,
    );

  describe('chemicals', () => {
    it("lists the six substances of PMID 31535829 in NCBI's order, the placeholder 0 omitted", () => {
      expect(parseOne(withChemicals(DAPA_HF_CHEMICALS)).chemicals).toStrictEqual([
        { name: 'Benzhydryl Compounds', ui: 'D001559' },
        { name: 'Cardiovascular Agents', ui: 'D002317' },
        { name: 'Glucosides', ui: 'D005960' },
        { name: 'Glycated Hemoglobin', ui: 'D006442' },
        { name: 'Sodium-Glucose Transporter 2 Inhibitors', ui: 'D000077203' },
        { name: 'dapagliflozin', ui: 'C529054', registryNumber: '1ULL0QJ8UC' },
      ]);
    });

    it('returns a one-entry array for a one-substance list (PMID 30831668)', () => {
      expect(parseOne(withChemicals(ONE_CHEMICAL)).chemicals).toStrictEqual([
        { name: 'alpha-Fetoproteins', ui: 'D000509' },
      ]);
    });

    it('keeps an all-digit registry number as the string NCBI wrote (PMID 39701097)', () => {
      const chemicals = parseOne(withChemicals(IRINOTECAN_CHEMICALS)).chemicals ?? [];
      expect(chemicals[0]).toStrictEqual({
        name: 'Irinotecan',
        ui: 'D000077146',
        registryNumber: '7673326042',
      });
      expect(chemicals.map((c) => c.registryNumber)).toStrictEqual([
        '7673326042',
        'U3P01618RT',
        undefined,
        '31YO63LBSN',
        'Q573I9DVLP',
      ]);
    });

    it('reads them with the MeSH terms, under includeMesh only', () => {
      const xml = withChemicals(DAPA_HF_CHEMICALS);
      expect(parseOne(xml).chemicals).toHaveLength(6);
      expect(parseOne(xml, { includeMesh: true }).chemicals).toHaveLength(6);
      const declined = parseOne(xml, { includeMesh: false });
      expect(declined).not.toHaveProperty('chemicals');
      expect(declined).not.toHaveProperty('meshTerms');
    });

    it('has no chemicals key on a record without a ChemicalList, or on a Bookshelf record', () => {
      expect(parseOne(JOURNAL_ARTICLE_XML)).not.toHaveProperty('chemicals');
      expect(parseOne(GENEREVIEWS_CHAPTER_XML)).not.toHaveProperty('chemicals');
    });
  });

  describe('languages', () => {
    it('reads a lone Language as a one-entry list', () => {
      expect(parseOne(JOURNAL_ARTICLE_XML).languages).toStrictEqual(['eng']);
      expect(parseOne(withLanguages('<Language>ger</Language>')).languages).toStrictEqual(['ger']);
    });

    it("keeps two languages in NCBI's order (PMID 43020712)", () => {
      expect(
        parseOne(withLanguages('<Language>eng</Language><Language>spa</Language>')).languages,
      ).toStrictEqual(['eng', 'spa']);
    });

    it("reads a Bookshelf record's languages, and omits the key when it lists none", () => {
      expect(parseOne(GENEREVIEWS_CHAPTER_XML).languages).toStrictEqual(['eng']);
      const unlisted = parseOne(GENEREVIEWS_CHAPTER_XML.replace('<Language>eng</Language>', ''));
      expect(unlisted).not.toHaveProperty('languages');
    });
  });

  describe('vernacularTitle', () => {
    it('reads the German title of PMID 34463784 beside its bracketed English one', () => {
      const record = parseOne(
        withLanguages(
          '<Language>ger</Language>',
          'Neues zur Diagnostik und Therapie der Herzinsuffizienz.',
        ),
      );
      expect(record.vernacularTitle).toBe(
        'Neues zur Diagnostik und Therapie der Herzinsuffizienz.',
      );
      expect(record.languages).toStrictEqual(['ger']);
    });

    it('flattens inline markup and decodes character references (PMID 41939518)', () => {
      const record = parseOne(
        withLanguages(
          '<Language>fre</Language>',
          'Vascularite c&#xe9;r&#xe9;brale &#xe0; <i>Mycobacterium tuberculosis</i>: &#xe0; propos d&#x2019;un cas p&#xe9;diatrique.',
        ),
      );
      expect(record.vernacularTitle).toBe(
        'Vascularite cérébrale à Mycobacterium tuberculosis: à propos d’un cas pédiatrique.',
      );
    });

    it('decodes a double-encoded entity one layer, as ArticleTitle is (#74)', () => {
      expect(
        parseOne(withLanguages('<Language>ger</Language>', 'F&amp;amp;E in der Praxis.'))
          .vernacularTitle,
      ).toBe('F&E in der Praxis.');
    });

    it('has no vernacularTitle key when the record carries none or an empty one', () => {
      expect(parseOne(JOURNAL_ARTICLE_XML)).not.toHaveProperty('vernacularTitle');
      expect(parseOne(withLanguages('<Language>ger</Language>', ''))).not.toHaveProperty(
        'vernacularTitle',
      );
    });

    it("reads a Bookshelf record's VernacularTitle", () => {
      const record = parseOne(
        GENEREVIEWS_CHAPTER_XML.replace(
          '<Language>eng</Language>',
          '<VernacularTitle>Brustkrebs.</VernacularTitle><Language>ger</Language>',
        ),
      );
      expect(record.vernacularTitle).toBe('Brustkrebs.');
      expect(record.languages).toStrictEqual(['ger']);
      expect(parseOne(GENEREVIEWS_CHAPTER_XML)).not.toHaveProperty('vernacularTitle');
    });
  });
});

// ─── NLM's placeholder title (#365) and the journal date's Season ────────────

describe("NLM's placeholder title [Not Available]. (#365)", () => {
  const parseOne = (xml: string) => {
    const [record] = parseArticleSet(parseArticleSetXml(articleSetXml(xml)));
    if (!record) throw new Error('no record parsed');
    return record;
  };
  const titled = (title: string) =>
    NO_TITLE_XML.replace('<ArticleTitle>[Not Available].</ArticleTitle>', title);

  it('takes the original title in its place (PMID 41973606)', () => {
    const german =
      'Mykotoxine – Bestimmung von Aflatoxinen, Ochratoxin A, freiem Ochratoxin α, Gliotoxin, Citrinin und Dihydrocitrinon in Urin mittels LC-MS/MS: Biomonitoring-Methode.';
    const record = parseOne(NO_ENGLISH_TITLE_XML);
    expect(record.title?.replaceAll('\u00a0', ' ')).toBe(german);
    expect(record.vernacularTitle).toBe(record.title);
  });

  it.each([
    ['40453171', NO_TITLE_XML],
    ['43219293', NO_TITLE_NO_AUTHOR_XML],
  ])('has no title key when the record gives no original title either (PMID %s)', (pmid, xml) => {
    const record = parseOne(xml);
    expect(record.pmid).toBe(pmid);
    expect(record).not.toHaveProperty('title');
    expect(record).not.toHaveProperty('vernacularTitle');
  });

  it.each([
    ['an empty title', '<ArticleTitle></ArticleTitle>'],
    ['no ArticleTitle', ''],
  ])('has no title key on a record with %s', (_what, title) => {
    expect(parseOne(titled(title))).not.toHaveProperty('title');
  });

  it.each([
    'Not Available in Your Country.',
    'Not Available.',
    '[Not Available in English].',
    '[Data not available].',
  ])('keeps the title %s', (title) => {
    expect(parseOne(titled(`<ArticleTitle>${title}</ArticleTitle>`)).title).toBe(title);
  });

  it('keeps a translated title beside the original one (PMID 7900346)', () => {
    const record = parseOne(SEASON_WITHOUT_VOLUME_XML);
    expect(record.title).toBe("[Military physician and scientist Iakym Charukivs'kyĭ].");
    expect(record.vernacularTitle).toBe("Viĭs'kovyĭ likar i vchenyĭ Iakym Charukivs'kyĭ.");
  });
});

describe('the Season of a journal date', () => {
  const dateOf = (xml: string) =>
    parseArticleSet(parseArticleSetXml(articleSetXml(xml)))[0]?.journalInfo?.publicationDate;

  it.each([
    ['7900346', SEASON_WITHOUT_VOLUME_XML, '1994'],
    ['41777223', SEASON_XML, '2025'],
  ])('keeps the month range of PMID %s', (_pmid, xml, year) => {
    expect(dateOf(xml)).toStrictEqual({ year, season: 'Jul-Aug' });
  });

  it.each(['Winter', 'Fall', 'Oct-Dec'])('keeps %s as PubMed writes it', (season) => {
    expect(dateOf(SEASON_XML.replace('Jul-Aug', season))).toStrictEqual({ year: '2025', season });
  });

  it('has no season key when the date has a month, a year alone, an empty Season, or a MedlineDate', () => {
    const dated = (inner: string) =>
      dateOf(SEASON_XML.replace('<Year>2025</Year><Season>Jul-Aug</Season>', inner));
    expect(dateOf(JOURNAL_ARTICLE_XML)).toStrictEqual({ year: '2026', month: 'Jul' });
    expect(dated('<Year>2025</Year>')).toStrictEqual({ year: '2025' });
    expect(dated('<Year>2025</Year><Season></Season>')).toStrictEqual({ year: '2025' });
    expect(dated('<MedlineDate>2025 Jul-Aug</MedlineDate>')).toStrictEqual({
      year: '2025',
      medlineDate: '2025 Jul-Aug',
    });
  });
});

// ─── Abstracts beside the main one (#367) ────────────────────────────────────

describe('otherAbstracts from OtherAbstract (#367)', () => {
  const parseOne = (xml: string) => {
    const [record] = parseArticleSet(parseArticleSetXml(articleSetXml(xml)));
    if (!record) throw new Error('no record parsed');
    return record;
  };
  /** PMID 39882688 with `other` in place of its one `OtherAbstract`. */
  const withOther = (other: string) =>
    parseOne(PLAIN_LANGUAGE_SUMMARY_XML.replace(/<OtherAbstract .*<\/OtherAbstract>/s, other));

  it.each([
    [
      '39882688',
      PLAIN_LANGUAGE_SUMMARY_XML,
      [['plain-language-summary', 'eng', 1672, 'What is this summary about? This is a plain']],
    ],
    [
      '41973606',
      GERMAN_LABEL_ENGLISH_TEXT_XML,
      [['Publisher', 'ger', 1643, 'The working group “Analyses in Biological M']],
    ],
    [
      '12295847',
      PIP_ABSTRACT_XML,
      [['PIP', 'eng', 1303, 'In old age, muscle mass is lost, while fat']],
    ],
  ])('returns the only abstract of PMID %s, which has no abstractText', (pmid, xml, wanted) => {
    const record = parseOne(xml);
    expect(record.pmid).toBe(pmid);
    expect(record).not.toHaveProperty('abstractText');
    expect(
      record.otherAbstracts?.map((other, i) => [
        other.type,
        other.language,
        other.text.length,
        other.text.slice(0, String(wanted[i]?.[3]).length),
      ]),
    ).toStrictEqual(wanted);
  });

  it("returns five languages in PubMed's order, sections labelled as in abstractText (PMID 41180283)", () => {
    const { abstractText, otherAbstracts = [] } = parseOne(FIVE_LANGUAGES_XML);
    expect(abstractText).toMatch(/^OBJECTIVE: To evaluate the quality of global headache/);
    expect(
      otherAbstracts.map(({ type, language, text }) => [type, language, text.length]),
    ).toStrictEqual([
      ['Publisher', 'fre', 2560],
      ['Publisher', 'spa', 2210],
      ['Publisher', 'ara', 1756],
      ['Publisher', 'chi', 673],
      ['Publisher', 'rus', 2593],
    ]);
    const openings = otherAbstracts.map(({ text }) =>
      text.split('\n\n').map((section) => section.slice(0, 22)),
    );
    expect(openings).toStrictEqual([
      [
        'OBJECTIF: Évaluer la q',
        'MÉTHODES: Nous avons e',
        'RÉSULTATS: Sur les 25\u00a0',
        'CONCLUSION: Les lignes',
      ],
      [
        'OBJETIVO: Evaluar la c',
        'MÉTODOS: Se realizó un',
        'RESULTADOS: De las 25\u00a0',
        'CONCLUSIÓN: Las guías ',
      ],
      ['الغرض تقييم جودة المبا'],
      [
        '目的: 评估关于将针灸作为偏头痛治疗方案建议',
        '方法: 我们搜索了 31 个电子数据库和 1',
        '结果: 我们观察到 25 个被分析的指南中，',
        '结论: 当前全球性头痛治疗指南中关于将针灸作',
      ],
      [
        'ЦЕЛЬ: Оценить качество',
        'МЕТОДЫ: Авторы провели',
        'РЕЗУЛЬТАТЫ: По наблюде',
        'ВЫВОД: Современные меж',
      ],
    ]);
    // `CopyrightInformation`, on every entry here, is no part of an abstract.
    expect(JSON.stringify(otherAbstracts)).not.toContain('licensee World Health Organization');
  });

  it('keeps both of two near-identical entries, and the main abstract (PMID 39028172)', () => {
    const { abstractText, otherAbstracts } = parseOne(NEAR_DUPLICATE_ABSTRACTS_XML);
    expect(abstractText).toMatch(/^Methylenetetrahydrofolate reductase \(MTHFR\) enzyme is one/);
    expect(otherAbstracts?.map((o) => [o.type, o.language, o.text.length])).toStrictEqual([
      ['Publisher', 'fre', 707],
      ['Publisher', 'fre', 701],
    ]);
    expect(otherAbstracts?.[0]?.text).toBe(`Résumé${otherAbstracts?.[1]?.text}`);
  });

  it('flattens markup and decodes one residual entity layer, as in abstractText', () => {
    expect(parseOne(GERMAN_LABEL_ENGLISH_TEXT_XML).otherAbstracts?.[0]?.text).toContain(
      '1.0\u00a0μg/l for OTα, 1.5\u00a0μg/l for GT',
    );
    expect(
      withOther(
        '<OtherAbstract Type="Publisher" Language="fre"><AbstractText Label="BUT &amp; M&#xc9;THODE">&amp;lt;b&amp;gt;R&amp;amp;D&amp;lt;/b&amp;gt; &#xe0; 1,73 m<sup>2</sup>, p &amp;lt; 0,05</AbstractText></OtherAbstract>',
      ).otherAbstracts,
    ).toStrictEqual([
      { type: 'Publisher', language: 'fre', text: 'BUT & MÉTHODE: R&D à 1,73 m², p < 0,05' },
    ]);
  });

  it.each([
    ['an empty label', '<AbstractText Label="">Texte.</AbstractText>'],
    ['a blank label', '<AbstractText Label=" ">Texte.</AbstractText>'],
    [
      'an empty section beside it',
      '<AbstractText Label="BUT"/><AbstractText>Texte.</AbstractText>',
    ],
  ])('writes no label for %s', (_what, sections) => {
    expect(
      withOther(`<OtherAbstract Type="Publisher" Language="fre">${sections}</OtherAbstract>`)
        .otherAbstracts,
    ).toStrictEqual([{ type: 'Publisher', language: 'fre', text: 'Texte.' }]);
  });

  it('leaves out an entry with no text and keeps the others', () => {
    const empty =
      '<OtherAbstract Type="Publisher" Language="spa"><AbstractText Label="OBJETIVO"></AbstractText><CopyrightInformation>(c) 2025</CopyrightInformation></OtherAbstract>';
    const full =
      '<OtherAbstract Type="Publisher" Language="fre"><AbstractText>Texte.</AbstractText></OtherAbstract>';
    expect(withOther(`${empty}${full}`).otherAbstracts).toStrictEqual([
      { type: 'Publisher', language: 'fre', text: 'Texte.' },
    ]);
    expect(withOther(empty)).not.toHaveProperty('otherAbstracts');
  });

  it('has no language key for an entry PubMed gives none, and passes an unlisted type through', () => {
    expect(
      withOther(
        '<OtherAbstract Type="graphical-summary"><AbstractText>Texte.</AbstractText></OtherAbstract>',
      ).otherAbstracts,
    ).toStrictEqual([{ type: 'graphical-summary', text: 'Texte.' }]);
  });

  it.each([
    ['a journal article', JOURNAL_ARTICLE_XML],
    ['a Bookshelf chapter', GENEREVIEWS_CHAPTER_XML],
    ['a whole book', ADA_WHOLE_BOOK_XML],
  ])('has no otherAbstracts key on %s without the element', (_what, xml) => {
    expect(parseOne(xml)).not.toHaveProperty('otherAbstracts');
  });
});

// ─── Conflict-of-interest statement and supplementary concepts (#368) ────────

describe('coiStatement and supplementaryConcepts (#368)', () => {
  const parseOne = (xml: string, options?: Parameters<typeof parseArticleSet>[1]) => {
    const [record] = parseArticleSet(parseArticleSetXml(articleSetXml(xml)), options);
    if (!record) throw new Error('no record parsed');
    return record;
  };
  /** PMID 43176013 with `statement` as its `CoiStatement`'s inner XML. */
  const stated = (statement: string) =>
    parseOne(
      PROTOCOL_CONCEPT_XML.replace(
        '<CoiStatement>The authors declare no conflicts of interest.</CoiStatement>',
        `<CoiStatement>${statement}</CoiStatement>`,
      ),
    );

  it('returns the statement and a lone concept (PMID 43176013)', () => {
    const record = parseOne(PROTOCOL_CONCEPT_XML);
    expect(record.coiStatement).toBe('The authors declare no conflicts of interest.');
    expect(record.supplementaryConcepts).toStrictEqual([
      { name: 'IFL protocol', type: 'Protocol', ui: 'C480833' },
    ]);
    // It is in neither list the record already returned.
    expect(JSON.stringify([record.meshTerms, record.chemicals])).not.toContain('IFL protocol');
    expect([record.meshTerms?.length, record.chemicals?.length]).toStrictEqual([17, 7]);
  });

  it('reads the concepts under includeMesh only, and the statement always', () => {
    const record = parseOne(PROTOCOL_CONCEPT_XML, { includeMesh: false });
    expect(record).not.toHaveProperty('supplementaryConcepts');
    expect(record.coiStatement).toBe('The authors declare no conflicts of interest.');
  });

  it("lists two concepts in PubMed's order (PMID 43094293)", () => {
    expect(parseOne(TWO_CONCEPTS_XML).supplementaryConcepts).toStrictEqual([
      { name: 'COVID-19 breakthrough infections', type: 'Disease', ui: 'C000718127' },
      { name: 'SARS-CoV-2 variants', type: 'Organism', ui: 'C000711908' },
    ]);
  });

  it('passes a concept type the DTD does not list through', () => {
    expect(
      parseOne(PROTOCOL_CONCEPT_XML.replace('Type="Protocol"', 'Type="Device"'))
        .supplementaryConcepts,
    ).toStrictEqual([{ name: 'IFL protocol', type: 'Device', ui: 'C480833' }]);
  });

  it('keeps the paragraphs of a per-author statement (PMID 27099817)', () => {
    expect(parseOne(PER_AUTHOR_STATEMENT_XML).coiStatement).toBe(
      [
        'Disclosures Bradley S. Duhon, Paid consultant: SI-BONE; Research grant: SI-BONE',
        'Daniel J. Cher, Employee: SI-BONE',
        'Kathryn D. Wine, Employee: SI-BONE',
        'Don A. Kovalsky, Research grant: SI-BONE',
        'Harry Lockstadt, Paid consultant: SI-BONE; Research grant: SI-BONE',
      ].join('\n\n'),
    );
  });

  it('decodes one residual entity layer and strips double-encoded tags (PMIDs 43170897, 42904774)', () => {
    expect(parseOne(ENCODED_APOSTROPHE_STATEMENT_XML).coiStatement).toContain(
      "approved by the U.S. Department of Veterans Affairs' Central Institutional Review Board.",
    );
    expect(parseOne(ENCODED_TAG_STATEMENT_XML).coiStatement).toBe(
      'KJ, PD, MS, SR, AB, MS, TA No competing interests declared, TB Editor-in-Chief, eLife',
    );
  });

  it.each([
    ['a single line break', 'A.B., paid by X.\nC.D., none.', 'A.B., paid by X.\nC.D., none.'],
    ['a line separator', 'A.B., paid.&#x2028;C.D., none.', 'A.B., paid.\u2028C.D., none.'],
    ['a line break before the text', '\n<b>Conflicts</b>\n. None.', 'Conflicts\n. None.'],
    ['a one-word statement', 'None', 'None'],
  ])('reads %s as written', (_what, statement, wanted) => {
    expect(stated(statement).coiStatement).toBe(wanted);
  });

  it('has neither key on a record without the elements (PMID 33395387), nor for an empty one', () => {
    const record = parseOne(NO_STATEMENT_XML);
    expect(record.meshTerms).toHaveLength(18);
    expect(record).not.toHaveProperty('coiStatement');
    expect(record).not.toHaveProperty('supplementaryConcepts');
    expect(stated('')).not.toHaveProperty('coiStatement');
    expect(stated(' \n ')).not.toHaveProperty('coiStatement');
  });

  it('has neither key on a Bookshelf record', () => {
    for (const xml of [GENEREVIEWS_CHAPTER_XML, ADA_WHOLE_BOOK_XML]) {
      expect(parseOne(xml)).not.toHaveProperty('coiStatement');
      expect(parseOne(xml)).not.toHaveProperty('supplementaryConcepts');
    }
  });
});

// ─── Indexing and publication status (#327) ──────────────────────────────────
//
// Through the production response handler, which keeps attributes under `@_`
// and reads `PublicationStatus` as text.

describe('indexingStatus, indexingMethod and publicationStatus (#327)', () => {
  const parseRecords = (...records: string[]) =>
    parseArticleSet(parseArticleSetXml(articleSetXml(...records)));
  const parseOne = (xml: string, options?: Parameters<typeof parseArticleSet>[1]) => {
    const [record] = parseArticleSet(parseArticleSetXml(articleSetXml(xml)), options);
    if (!record) throw new Error('no record parsed');
    return record;
  };
  const statusOf = (record: ReturnType<typeof parseOne>) => ({
    indexingStatus: record.indexingStatus,
    indexingMethod: record.indexingMethod,
    publicationStatus: record.publicationStatus,
  });

  it('reads MEDLINE, its Manual indexing method and ppublish (PMID 31535829)', () => {
    const record = parseOne(
      withStatus(
        '31535829',
        '<MedlineCitation Status="MEDLINE" Owner="NLM" IndexingMethod="Manual">',
        'ppublish',
      ),
    );
    expect(record.pmid).toBe('31535829');
    expect(statusOf(record)).toStrictEqual({
      indexingStatus: 'MEDLINE',
      indexingMethod: 'Manual',
      publicationStatus: 'ppublish',
    });
  });

  it('reads the Curated and Automated methods verbatim (PMIDs 39340828, 34525284)', () => {
    const [curated, automated] = parseRecords(
      withStatus(
        '39340828',
        '<MedlineCitation Status="MEDLINE" Owner="NLM" IndexingMethod="Curated">',
        'ppublish',
      ),
      withStatus(
        '34525284',
        '<MedlineCitation Status="MEDLINE" Owner="NLM" IndexingMethod="Automated">',
        'ppublish',
      ),
    );
    expect(curated?.indexingMethod).toBe('Curated');
    expect(automated?.indexingMethod).toBe('Automated');
  });

  it('reads Publisher and aheadofprint, with no indexingMethod key (PMID 43055705)', () => {
    const record = parseOne(AHEAD_OF_PRINT_XML);
    expect(record.indexingStatus).toBe('Publisher');
    expect(record.publicationStatus).toBe('aheadofprint');
    expect(record).not.toHaveProperty('indexingMethod');
  });

  it.each([
    ['PubMed-not-MEDLINE', '43096737', 'ppublish'],
    ['In-Process', '43128237', 'ppublish'],
    ['In-Data-Review', '42591733', 'epublish'],
  ])('has no indexingMethod key at status %s (PMID %s)', (status, pmid, publicationStatus) => {
    const record = parseOne(
      withStatus(pmid, `<MedlineCitation Status="${status}" Owner="NLM">`, publicationStatus),
    );
    expect(record).not.toHaveProperty('indexingMethod');
    expect(statusOf(record)).toStrictEqual({
      indexingStatus: status,
      indexingMethod: undefined,
      publicationStatus,
    });
  });

  it('keeps a value outside the ones observed verbatim, as an open set', () => {
    const record = parseOne(
      withStatus(
        '40000327',
        '<MedlineCitation Status="OLDMEDLINE" Owner="NLM" IndexingMethod="Hybrid">',
        'ppublish-later',
      ),
    );
    expect(statusOf(record)).toStrictEqual({
      indexingStatus: 'OLDMEDLINE',
      indexingMethod: 'Hybrid',
      publicationStatus: 'ppublish-later',
    });
  });

  it('omits an empty attribute or element, and an absent one, never writing ""', () => {
    const empty = parseOne(
      withStatus('40000327', '<MedlineCitation Status="" Owner="NLM" IndexingMethod="">', ''),
    );
    expect(empty).not.toHaveProperty('indexingStatus');
    expect(empty).not.toHaveProperty('indexingMethod');
    expect(empty).not.toHaveProperty('publicationStatus');

    const absent = parseOne(withStatus('40000327', '<MedlineCitation Owner="NLM">', null));
    expect(absent).not.toHaveProperty('indexingStatus');
    expect(absent).not.toHaveProperty('indexingMethod');
    expect(absent).not.toHaveProperty('publicationStatus');
  });

  it('omits publicationStatus on a record with no PubmedData at all', () => {
    const record = parseFullArticle({
      MedlineCitation: {
        '@_Status': 'MEDLINE',
        PMID: { '#text': '1' },
      } as unknown as XmlMedlineCitation,
    });
    expect(record.indexingStatus).toBe('MEDLINE');
    expect(record).not.toHaveProperty('publicationStatus');
  });

  it('reads all three whatever includeMesh, includeGrants or includeInvestigators say', () => {
    const xml = withStatus(
      '31535829',
      '<MedlineCitation Status="MEDLINE" Owner="NLM" IndexingMethod="Manual">',
      'ppublish',
    );
    const expected = {
      indexingStatus: 'MEDLINE',
      indexingMethod: 'Manual',
      publicationStatus: 'ppublish',
    };
    expect(statusOf(parseOne(xml, { includeMesh: false }))).toStrictEqual(expected);
    expect(
      statusOf(parseOne(xml, { includeGrants: true, includeInvestigators: true })),
    ).toStrictEqual(expected);
  });

  it('reads publicationStatus from PubmedBookData on a Bookshelf record, with neither indexing field (PMID 20301340)', () => {
    const record = parseOne(GENEREVIEWS_ALZHEIMER_CHAPTER_XML);
    expect(record.recordType).toBe('book-chapter');
    expect(record.publicationStatus).toBe('ppublish');
    expect(record).not.toHaveProperty('indexingStatus');
    expect(record).not.toHaveProperty('indexingMethod');
  });

  it("reads every Bookshelf fixture's ppublish, and omits it when PubmedBookData carries none", () => {
    const books = parseRecords(
      GENEREVIEWS_CHAPTER_XML,
      STATPEARLS_CHAPTER_XML,
      LACTMED_CHAPTER_XML,
      ADA_WHOLE_BOOK_XML,
      NAP_WHOLE_BOOK_XML,
    );
    expect(books.map((b) => [b.recordType, b.publicationStatus])).toStrictEqual([
      ['book-chapter', 'ppublish'],
      ['book-chapter', 'ppublish'],
      ['book-chapter', 'ppublish'],
      ['book', 'ppublish'],
      ['book', 'ppublish'],
    ]);
    const unstated = parseOne(
      GENEREVIEWS_ALZHEIMER_CHAPTER_XML.replace(
        '<PublicationStatus>ppublish</PublicationStatus>',
        '',
      ),
    );
    expect(unstated).not.toHaveProperty('publicationStatus');
  });

  it("keeps each record's own values in a mixed batch", () => {
    const records = parseRecords(
      AHEAD_OF_PRINT_XML,
      JOURNAL_ARTICLE_XML,
      GENEREVIEWS_ALZHEIMER_CHAPTER_XML,
    );
    expect(
      records.map((r) => [r.pmid, r.indexingStatus, r.indexingMethod, r.publicationStatus]),
    ).toStrictEqual([
      ['43055705', 'Publisher', undefined, 'aheadofprint'],
      ['42474064', 'MEDLINE', 'Curated', 'ppublish'],
      ['20301340', undefined, undefined, 'ppublish'],
    ]);
  });
});
