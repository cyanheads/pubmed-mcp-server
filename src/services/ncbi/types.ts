/**
 * @fileoverview Type definitions for NCBI E-utilities XML structures and parsed results.
 * Used for parsing data from EFetch, ESummary, and ESearch endpoints.
 * @module src/services/ncbi/types
 */

import { z } from '@cyanheads/mcp-ts-core';

import type { CallDeadline } from '@/services/call-deadline.js';
import type { CitationNotice } from '@/services/ncbi/formatting/citation-formatter.js';
import { nullAsAbsent } from '@/services/null-as-absent.js';

// ─── NCBI API Constants & Request Types ─────────────────────────────────────

/** Base URL for all NCBI E-utility endpoints. */
export const NCBI_EUTILS_BASE_URL = 'https://eutils.ncbi.nlm.nih.gov/entrez/eutils';

/** Base URL for the PMC ID Converter API (separate from E-utilities). */
export const NCBI_PMC_IDCONV_URL = 'https://pmc.ncbi.nlm.nih.gov/tools/idconv/api/v1/articles/';

/**
 * Common NCBI E-utility request parameters.
 * Specific endpoints extend this with their own fields via the index signature.
 */
export interface NcbiRequestParams {
  /** Target database (e.g. 'pubmed', 'pmc'). Optional for einfo when listing all databases. */
  db?: string;
  [key: string]: string | number | undefined;
}

/**
 * Options controlling how an NCBI request is made and how the response is handled.
 */
export interface NcbiRequestOptions {
  /** The tool call's deadline; omitted, the NCBI deadline applies alone. */
  deadline?: CallDeadline;
  /**
   * Name of an element removed from the response text before it is validated and
   * parsed, for one that is most of an answer nobody reads (a GEO summary's
   * `Samples`). Only the plain `<Name>…</Name>` form is removed. (#384)
   */
  omitElement?: string;
  /** Desired response format. */
  retmode?: 'xml' | 'json' | 'text';
  /** Specific return type (e.g. 'abstract', 'medline'). */
  rettype?: string;
  /** When true and retmode is 'xml', return the raw XML string after error checking. */
  returnRawXml?: boolean;
  /**
   * Combined abort signal — internal service-level deadline OR'd with the
   * caller's `ctx.signal`. Cancels the in-flight fetch and short-circuits
   * backoff sleeps.
   */
  signal?: AbortSignal;
  /**
   * Parse XML in `preserveOrder: true` mode (returns `JatsNodeList`), with tag
   * values kept as text and whitespace untrimmed. Required for JATS
   * mixed-content responses (PMC full-text), where inline element order must
   * be preserved, and for ESpell, whose `<SpelledQuery>` segments are read in
   * document order with their spacing and whose echoed `<Query>` must not be
   * coerced to a number (`007`, `1e5`). Leave false for all other E-utilities.
   * (#108, #241)
   */
  useOrderedParser?: boolean;
  /** Force HTTP POST (for large payloads). */
  usePost?: boolean;
}

/**
 * Runtime options accepted by public NCBI service methods.
 * Lets callers thread `ctx.signal` (from tool handlers) through the retry layer.
 */
export interface NcbiCallOptions {
  /** The tool call's deadline; omitted, the NCBI deadline applies alone. */
  deadline?: CallDeadline;
  /** Caller-provided abort signal; combined with the service's internal deadline. */
  signal?: AbortSignal;
}

/**
 * Options for the parseFullArticle convenience function.
 */
export interface ParseFullArticleOptions {
  includeGrants?: boolean;
  /** Read `MedlineCitation/InvestigatorList` into `investigators`. (#216) */
  includeInvestigators?: boolean;
  /**
   * Read `MedlineJournalInfo/ISSNLinking` into `journalInfo.issnLinking`, the
   * ISSN the citation formatter prints. Off for `pubmed_fetch_articles`, whose
   * record reports the indexed `Journal/ISSN` only. (#253)
   */
  includeIssnLinking?: boolean;
  /**
   * Read the record's indexing: `MeshHeadingList` into `meshTerms`, `SupplMeshList` into
   * `supplementaryConcepts`, `ChemicalList` into `chemicals`. (#295, #368)
   */
  includeMesh?: boolean;
}

// ─── XML Element Types (PubMed DTD) ─────────────────────────────────────────

// Basic type for elements that primarily contain text but might have attributes.
// Attribute keys are prefixed with '@_' by fast-xml-parser (e.g. '@_UI', '@_MajorTopicYN').
export interface XmlTextElement {
  '#text'?: string;
  [key: string]: unknown;
}

// Specific XML element types based on PubMed DTD (simplified)

export type XmlPMID = XmlTextElement; // e.g., <PMID Version="1">12345</PMID>

export interface XmlArticleDate extends XmlTextElement {
  '@_DateType'?: string;
  Day?: XmlTextElement;
  Month?: XmlTextElement;
  Year?: XmlTextElement;
}

export interface XmlIdentifier extends XmlTextElement {
  '@_Source'?: string; // e.g. 'ORCID', 'ISNI'
}

export interface XmlAuthor {
  AffiliationInfo?: {
    Affiliation?: XmlTextElement;
  }[];
  CollectiveName?: XmlTextElement; // For group authors
  ForeName?: XmlTextElement;
  Identifier?: XmlIdentifier[] | XmlIdentifier; // For ORCID etc.
  Initials?: XmlTextElement;
  LastName?: XmlTextElement;
  /** Generational suffix as NCBI writes it — `Jr`, `2nd`, `3rd`, `4th` — never normalized. */
  Suffix?: XmlTextElement;
}

/**
 * One member of a collective author, from `InvestigatorList`. The DTD gives an
 * investigator an author's person fields but no `CollectiveName`:
 * `(LastName, ForeName?, Initials?, Suffix?, Identifier*, AffiliationInfo*)`. (#216)
 */
export type XmlInvestigator = Omit<XmlAuthor, 'CollectiveName'>;

/** `MedlineCitation/InvestigatorList` — repeatable, one or more `Investigator` each. */
export interface XmlInvestigatorList {
  Investigator?: XmlInvestigator[] | XmlInvestigator;
}

export interface XmlAuthorList {
  '@_CompleteYN'?: 'Y' | 'N';
  /**
   * `authors` or `editors` — the DTD declares it `#IMPLIED`, and a `Book` can
   * carry one list of each. Never infer the role from position: read this.
   */
  '@_Type'?: 'authors' | 'editors';
  Author?: XmlAuthor[] | XmlAuthor;
}

export interface XmlPublicationType extends XmlTextElement {
  '@_UI'?: string;
}

export interface XmlPublicationTypeList {
  PublicationType: XmlPublicationType[] | XmlPublicationType;
}

export interface XmlELocationID extends XmlTextElement {
  '@_EIdType'?: string; // 'doi', 'pii'
  '@_ValidYN'?: 'Y' | 'N';
}

export interface XmlArticleId extends XmlTextElement {
  '@_IdType'?: string; // 'doi', 'pubmed', 'pmc', 'mid', etc.
}

export interface XmlArticleIdList {
  ArticleId: XmlArticleId[] | XmlArticleId;
}

export interface XmlAbstractText extends XmlTextElement {
  '@_Label'?: string;
  '@_NlmCategory'?: string; // e.g., 'BACKGROUND', 'METHODS', 'RESULTS', 'CONCLUSIONS'
}

export interface XmlAbstract {
  AbstractText: XmlAbstractText[] | XmlAbstractText;
  CopyrightInformation?: XmlTextElement;
}

/**
 * One `MedlineCitation/OtherAbstract`: an abstract PubMed keeps apart from the
 * article's `Abstract`, in the same shape. The DTD requires `Type` and defaults
 * `Language` to `eng`, a default the XML parser does not apply. (#367)
 */
export interface XmlOtherAbstract extends XmlAbstract {
  '@_Language'?: string; // NLM code, e.g. 'fre', 'chi'
  '@_Type'?: string; // e.g. 'Publisher', 'plain-language-summary', 'PIP'
}

export interface XmlPagination {
  EndPage?: XmlTextElement;
  MedlinePgn?: XmlTextElement; // e.g., '10-5' or 'e123'
  StartPage?: XmlTextElement;
}

/** The DTD's `(Year, ((Month, Day?) | Season)?) | MedlineDate`. */
export interface XmlPubDate {
  Day?: XmlTextElement;
  MedlineDate?: XmlTextElement; // e.g., '2000 Spring', '1999-2000'
  Month?: XmlTextElement;
  Season?: XmlTextElement; // e.g., 'Jul-Aug', 'Winter'
  Year?: XmlTextElement;
}

export interface XmlJournalIssue {
  '@_CitedMedium'?: string; // 'Internet' or 'Print'
  Issue?: XmlTextElement;
  PubDate?: XmlPubDate;
  Volume?: XmlTextElement;
}

export interface XmlJournal {
  ISOAbbreviation?: XmlTextElement; // Journal Abbreviation
  ISSN?: XmlTextElement & { '@_IssnType'?: string };
  JournalIssue?: XmlJournalIssue;
  Title?: XmlTextElement; // Full Journal Title
}

export interface XmlArticle {
  Abstract?: XmlAbstract;
  ArticleDate?: XmlArticleDate[] | XmlArticleDate;
  ArticleIdList?: XmlArticleIdList;
  ArticleTitle?: XmlTextElement | string; // Can be just string or object with #text
  AuthorList?: XmlAuthorList;
  DataBankList?: XmlDataBankList;
  ELocationID?: XmlELocationID[] | XmlELocationID;
  GrantList?: XmlGrantList;
  Journal?: XmlJournal;
  KeywordList?: XmlKeywordList[] | XmlKeywordList; // Can have multiple KeywordList elements
  /** NLM language codes (`eng`, `ger`), one or more in NCBI's order. */
  Language?: XmlTextElement[] | XmlTextElement | string[] | string;
  Pagination?: XmlPagination;
  PublicationTypeList?: XmlPublicationTypeList;
  /** The title in the article's own language; `ArticleTitle` is then NLM's English translation. */
  VernacularTitle?: XmlTextElement | string;
}

/**
 * One `DataBank`: a databank or registry and the record's accessions in it.
 * `AccessionNumber` arrives as the text NCBI wrote, an all-digit OMIM number
 * included: the response handler exempts it from numeric coercion. (#257)
 */
export interface XmlDataBank {
  AccessionNumberList?: { AccessionNumber: XmlTextElement[] | XmlTextElement };
  DataBankName?: XmlTextElement;
}

export interface XmlDataBankList {
  '@_CompleteYN'?: 'Y' | 'N';
  DataBank: XmlDataBank[] | XmlDataBank;
}

export interface XmlMeshQualifierName extends XmlTextElement {
  '@_MajorTopicYN'?: 'Y' | 'N';
  '@_UI'?: string;
}
export interface XmlMeshDescriptorName extends XmlTextElement {
  '@_MajorTopicYN'?: 'Y' | 'N';
  '@_UI'?: string;
}

export interface XmlMeshHeading {
  '@_MajorTopicYN'?: 'Y' | 'N';
  DescriptorName: XmlMeshDescriptorName;
  QualifierName?: XmlMeshQualifierName[] | XmlMeshQualifierName;
}

export interface XmlMeshHeadingList {
  MeshHeading: XmlMeshHeading[] | XmlMeshHeading;
}

export interface XmlKeyword extends XmlTextElement {
  '@_MajorTopicYN'?: 'Y' | 'N';
  '@_Owner'?: string; // NLM, NLM-AUTO, PIP, KIE, NOTNLM, NASA, HHS
}

export interface XmlKeywordList {
  '@_Owner'?: string;
  Keyword: XmlKeyword[] | XmlKeyword;
}

export interface XmlGrant {
  Acronym?: XmlTextElement;
  Agency?: XmlTextElement;
  Country?: XmlTextElement;
  GrantID?: XmlTextElement;
}

export interface XmlGrantList {
  '@_CompleteYN'?: 'Y' | 'N';
  Grant: XmlGrant[] | XmlGrant;
}

/**
 * One `CommentsCorrections` entry — a link from the article to a separately
 * published record: a retraction, erratum, expression of concern, comment, or
 * update. `RefType` is the DTD's link type, e.g. `RetractionIn`. `RefSource` and
 * `Note` arrive as the text NCBI wrote, even when it is purely numeric: the
 * response handler exempts both from the flat parser's numeric coercion. (#178)
 */
export interface XmlCommentsCorrections {
  '@_RefType'?: string;
  Note?: XmlTextElement | string;
  PMID?: XmlPMID;
  RefSource?: XmlTextElement | string;
}

export interface XmlCommentsCorrectionsList {
  CommentsCorrections?: XmlCommentsCorrections[] | XmlCommentsCorrections;
}

/**
 * One `ChemicalList/Chemical`: a substance the record is indexed for. The DTD
 * requires both children and the `UI` attribute. `RegistryNumber` arrives as
 * the text NCBI wrote — the placeholder `0` and an all-digit UNII included —
 * since the response handler exempts it from numeric coercion. (#295)
 */
export interface XmlChemical {
  NameOfSubstance?: XmlTextElement & { '@_UI'?: string };
  RegistryNumber?: XmlTextElement | string;
}

/** `MedlineCitation/ChemicalList` — journal articles only; a Bookshelf record has none. */
export interface XmlChemicalList {
  Chemical: XmlChemical[] | XmlChemical;
}

/**
 * One `SupplMeshList/SupplMeshName`: a supplementary MeSH concept other than a
 * chemical, which is in `ChemicalList`. The DTD requires both attributes. (#368)
 */
export interface XmlSupplMeshName extends XmlTextElement {
  '@_Type'?: string; // 'Disease', 'Protocol', 'Organism', 'Anatomy', 'Population'
  '@_UI'?: string;
}

/** `MedlineCitation/SupplMeshList` — journal articles only; a Bookshelf record has none. */
export interface XmlSupplMeshList {
  SupplMeshName: XmlSupplMeshName[] | XmlSupplMeshName;
}

export interface XmlMedlineCitation {
  /**
   * How NLM assigned the MeSH terms: `Manual`, `Curated` or `Automated`. Absent,
   * not empty, on a citation NLM has not indexed (`Publisher`, `In-Process`,
   * `In-Data-Review`, `PubMed-not-MEDLINE`). (#327)
   */
  '@_IndexingMethod'?: string;
  '@_Owner'?: string; // e.g., 'NLM', 'NASA', 'PIP', 'KIE', 'HSR', 'HMD', 'NOTNLM'
  '@_Status'?: string; // e.g., 'MEDLINE', 'PubMed-not-MEDLINE', 'In-Data-Review', 'In-Process', 'Publisher', 'Completed'
  Article?: XmlArticle;
  ChemicalList?: XmlChemicalList;
  CitationSubset?: XmlTextElement[] | XmlTextElement;
  /** The authors' conflict-of-interest statement. Its line breaks can separate paragraphs. (#368) */
  CoiStatement?: XmlTextElement | string;
  CommentsCorrectionsList?: XmlCommentsCorrectionsList;
  DateCompleted?: XmlArticleDate;
  DateCreated?: XmlArticleDate;
  DateRevised?: XmlArticleDate;
  GeneralNote?: (XmlTextElement & { '@_Owner'?: string })[];
  InvestigatorList?: XmlInvestigatorList[] | XmlInvestigatorList;
  KeywordList?: XmlKeywordList[] | XmlKeywordList;
  /** `ISSNLinking` names the journal across its print and electronic editions. (#253) */
  MedlineJournalInfo?: { ISSNLinking?: XmlTextElement };
  MeshHeadingList?: XmlMeshHeadingList;
  /** A lone one arrives as an object, several as an array. (#367) */
  OtherAbstract?: XmlOtherAbstract[] | XmlOtherAbstract;
  PMID: XmlPMID;
  SupplMeshList?: XmlSupplMeshList;
}

export interface XmlPubmedArticle {
  MedlineCitation: XmlMedlineCitation;
  PubmedData?: {
    History?: {
      PubMedPubDate: (XmlArticleDate & { '@_PubStatus'?: string })[];
    };
    PublicationStatus?: XmlTextElement;
    ArticleIdList?: XmlArticleIdList; // ArticleIdList can also be under PubmedData
    ReferenceList?: unknown; // Complex structure for references
  };
}

// ─── Bookshelf Records (PubmedBookArticle) ──────────────────────────────────
//
// NCBI Bookshelf titles indexed in PubMed (GeneReviews, StatPearls, LactMed,
// Endotext, NICE guidance, National Academies monographs, …) come back from
// EFetch as `PubmedBookArticle`, a sibling of `PubmedArticle` under the same
// `PubmedArticleSet` root:
//   <!ELEMENT PubmedArticleSet ((PubmedArticle | PubmedBookArticle)+, DeleteCitation?)>
// A single EFetch batch can return both kinds side by side. (#114)

/** `Book/Publisher` — the citation's imprint. */
export interface XmlPublisher {
  PublisherLocation?: XmlTextElement;
  PublisherName?: XmlTextElement;
}

/**
 * `BookDocument/Book` — the containing book. `AuthorList` is repeatable and
 * carries a `Type` attribute distinguishing the book's editors from its authors.
 */
export interface XmlBook {
  AuthorList?: XmlAuthorList[] | XmlAuthorList;
  BeginningDate?: XmlPubDate;
  BookTitle?: XmlTextElement | string;
  CollectionTitle?: XmlTextElement | string;
  Edition?: XmlTextElement;
  ELocationID?: XmlELocationID[] | XmlELocationID;
  EndingDate?: XmlPubDate;
  /** Repeatable — two ISBNs on one record is normal (print and electronic). */
  Isbn?: XmlTextElement[] | XmlTextElement | string | string[];
  Medium?: XmlTextElement; // 'Internet' in every observed occurrence
  PubDate?: XmlPubDate;
  Publisher?: XmlPublisher;
  ReportNumber?: XmlTextElement;
  Volume?: XmlTextElement;
  VolumeTitle?: XmlTextElement;
}

/**
 * `PubmedBookArticle/BookDocument` — one Bookshelf record. `ArticleTitle` is
 * absent on a whole-book record, which is what separates it from a chapter.
 * `PublicationType` sits directly on the document, not inside a
 * `PublicationTypeList` as it does for a journal article.
 *
 * `Sections`, `ReferenceList` and `ItemList` are deliberately not declared:
 * chapter body content is out of scope, metadata and abstract only.
 */
export interface XmlBookDocument {
  Abstract?: XmlAbstract;
  ArticleIdList?: XmlArticleIdList;
  ArticleTitle?: XmlTextElement | string;
  AuthorList?: XmlAuthorList[] | XmlAuthorList;
  Book: XmlBook;
  ContributionDate?: XmlArticleDate;
  DateRevised?: XmlArticleDate;
  KeywordList?: XmlKeywordList[] | XmlKeywordList;
  /** Zero or more, unlike a journal article's one or more. */
  Language?: XmlTextElement[] | XmlTextElement | string[] | string;
  LocationLabel?: XmlTextElement[] | XmlTextElement;
  Pagination?: XmlPagination;
  PMID: XmlPMID;
  PublicationType?: XmlPublicationType[] | XmlPublicationType;
  VernacularTitle?: XmlTextElement | string;
}

export interface XmlPubmedBookArticle {
  BookDocument: XmlBookDocument;
  PubmedBookData?: {
    ArticleIdList?: XmlArticleIdList;
    History?: {
      PubMedPubDate: (XmlArticleDate & { '@_PubStatus'?: string })[];
    };
    PublicationStatus?: XmlTextElement;
  };
}

export interface XmlPubmedArticleSet {
  DeleteCitation?: {
    PMID: XmlPMID[] | XmlPMID;
  };
  PubmedArticle?: XmlPubmedArticle[] | XmlPubmedArticle;
  PubmedBookArticle?: XmlPubmedBookArticle[] | XmlPubmedBookArticle;
  // Can also contain ErrorList or other elements if the request had issues
}

// ─── Parsed Object Types (application use, derived from XML) ────────────────

export interface ParsedArticleAuthor {
  affiliationIndices?: number[];
  collectiveName?: string;
  firstName?: string;
  initials?: string;
  lastName?: string;
  orcid?: string;
  /** Generational suffix verbatim from NCBI `Suffix` (`Jr`, `2nd`). Absent when NCBI gives none. (#226) */
  suffix?: string;
}

/**
 * A member of a collective author, from `InvestigatorList`. Not an author: kept
 * apart from {@link ParsedArticleAuthor}, and no citation style lists one. A name
 * part the record lacks is omitted, never `""`. `affiliationIndices` point into
 * the article's `affiliations`, where investigator affiliations follow the
 * authors' own. (#216)
 */
export interface ParsedInvestigator {
  affiliationIndices?: number[];
  firstName?: string;
  initials?: string;
  lastName?: string;
  orcid?: string;
  suffix?: string;
}

export interface ParsedArticleDate {
  dateType?: string;
  day?: string;
  month?: string;
  year?: string;
}

export interface ParsedJournalPublicationDate {
  day?: string;
  medlineDate?: string;
  month?: string;
  /** `Season` verbatim: a month range (`Jul-Aug`) or a season (`Winter`), in place of `month` and `day`. */
  season?: string;
  year?: string;
}

export interface ParsedJournalInfo {
  eIssn?: string;
  /**
   * Electronic article locator from `ELocationID` — the publisher-assigned
   * article number carried by journals that do not paginate. Distinct from
   * {@link pages} and never a substitute for it; DOI-typed `ELocationID`
   * entries are excluded, since the DOI has its own field.
   */
  elocationId?: string;
  /** `EIdType` of the locator (e.g. `pii`). Free-form — NCBI's DTD is open. */
  elocationIdType?: string;
  isoAbbreviation?: string;
  issn?: string;
  /**
   * The journal's linking ISSN (ISSN-L) from `MedlineJournalInfo/ISSNLinking`,
   * one value whichever edition NLM indexed. Set only under
   * `includeIssnLinking`, so never on a `pubmed_fetch_articles` record. (#253)
   */
  issnLinking?: string;
  issue?: string;
  pages?: string;
  publicationDate?: ParsedJournalPublicationDate;
  title?: string;
  volume?: string;
}

export interface ParsedMeshQualifier {
  isMajorTopic: boolean;
  qualifierName: string;
  qualifierUi?: string;
}

export interface ParsedMeshTerm {
  descriptorName?: string;
  descriptorUi?: string;
  isMajorTopic: boolean;
  qualifiers?: ParsedMeshQualifier[];
}

/**
 * One substance from `ChemicalList`: `name` is `NameOfSubstance`, `ui` its MeSH
 * UI (a `D` descriptor or a `C` supplementary concept), `registryNumber` the
 * `RegistryNumber` as written. `registryNumber` is absent where NCBI gives its
 * placeholder `0`. (#295)
 */
export interface ParsedChemical {
  name: string;
  registryNumber?: string;
  ui: string;
}

/**
 * One supplementary MeSH concept from `SupplMeshList`, such as a disease, protocol,
 * or organism. `type` is the `Type` attribute verbatim, an open set. (#368)
 */
export interface ParsedSupplementaryConcept {
  name: string;
  type: string;
  ui: string;
}

export interface ParsedGrant {
  acronym?: string;
  agency?: string;
  country?: string;
  grantId?: string;
}

/**
 * A databank or registry the record links to, from `DataBankList`: `name` is
 * `DataBankName` and `accessionNumbers` its `AccessionNumberList`, both verbatim.
 * `accessionNumbers` is absent when NCBI lists the bank without one. (#257)
 */
export interface ParsedDataBank {
  accessionNumbers?: string[];
  name: string;
}

/**
 * An abstract PubMed keeps apart from the main one, from `OtherAbstract`: in
 * another language, a plain-language summary, or from another source. `type` and
 * `language` are its attributes verbatim, both open sets. `language` is absent
 * when the entry carries none: the DTD's default, `eng`, says nothing about the
 * text. (#367)
 */
export interface ParsedOtherAbstract {
  language?: string;
  text: string;
  type: string;
}

/**
 * Which kind of record a {@link ParsedArticle} came from. PubMed's own
 * `publicationTypes` cannot carry this — a Bookshelf record's `PublicationType`
 * is `Review` or `Study Guide`, never anything book-shaped — so the distinction
 * is made here, at parse time, from the element the record arrived in. (#114)
 *
 * - `journal-article` — a `PubmedArticle`.
 * - `book-chapter` — a `BookDocument` carrying its own `ArticleTitle`.
 * - `book` — a `BookDocument` with no `ArticleTitle`: the whole book is the record.
 */
export type ParsedRecordType = 'journal-article' | 'book-chapter' | 'book';

/**
 * An editor of the containing book. Deliberately narrower than
 * {@link ParsedArticleAuthor} — name parts only, no affiliations or ORCID.
 * Editors are a citation credit, not a contributor record, and the framework's
 * `format-parity` linter stops walking at depth 8: reusing the author shape
 * would put `book.editors[].affiliationIndices[]` at exactly that limit, with no
 * headroom for any later field. Assignable to {@link ParsedArticleAuthor}, so
 * the citation formatters' author helpers take an editor unchanged.
 */
export interface ParsedBookEditor {
  /** Group editor, e.g. a committee. Kept so such an entry is not silently dropped. */
  collectiveName?: string;
  firstName?: string;
  initials?: string;
  lastName?: string;
  suffix?: string;
}

/**
 * The containing book of a `book-chapter`, or the book itself for a `book`
 * record. Present only on those two record types — never synthesized, and never
 * a stand-in for {@link ParsedJournalInfo}.
 */
export interface ParsedBookInfo {
  /** NCBI Bookshelf accession (`NBK1247`) — resolves at `ncbi.nlm.nih.gov/books/<accession>/`. */
  accession?: string;
  /** First year of a continuously-updated book (GeneReviews runs 1993 →). */
  beginningDate?: string;
  /** Series the book belongs to, e.g. "The National Academies Collection". */
  collectionTitle?: string;
  /** Book-level DOI from `Book/ELocationID`. Distinct from the record's own `doi`. */
  doi?: string;
  edition?: string;
  editors?: ParsedBookEditor[];
  /** Last year of a closed date range. Absent while a book is still being updated. */
  endingDate?: string;
  /** Every `Book/Isbn`, verbatim — leading zeros intact, print and electronic alike. */
  isbns?: string[];
  /** `Book/Medium` — `Internet` wherever NCBI supplies it. */
  medium?: string;
  /** Year from `Book/PubDate`. */
  pubDate?: string;
  publisher?: string;
  publisherLocation?: string;
  title?: string;
}

/**
 * A linked notice from `MedlineCitation/CommentsCorrectionsList`. `refType` is
 * the verbatim DTD value, kept a plain string so a type NCBI adds later still
 * parses. `pmid` and `note` are absent unless NCBI supplies them. (#178)
 */
export interface ParsedCommentsCorrection {
  note?: string;
  pmid?: string;
  refSource: string;
  refType: string;
}

export interface ParsedArticle {
  abstractText?: string;
  affiliations?: string[];
  articleDates?: ParsedArticleDate[]; // Dates like 'received', 'accepted', 'revised'
  authors?: ParsedArticleAuthor[];
  /** Set on `book-chapter` and `book` records only. */
  book?: ParsedBookInfo;
  /**
   * Every `ChemicalList/Chemical`, in upstream order. Read under `includeMesh`
   * only; journal articles only, as the DTD gives a Bookshelf record no such
   * list. (#295)
   */
  chemicals?: ParsedChemical[];
  /**
   * The whole `CoiStatement`, its line breaks kept. Journal articles only: the DTD
   * gives a Bookshelf record no such element. (#368)
   */
  coiStatement?: string;
  /**
   * Linked notices, `Cites` entries excluded, in upstream order. Journal
   * articles only: the DTD gives a Bookshelf record no such list.
   */
  commentsCorrections?: ParsedCommentsCorrection[];
  /**
   * Every `DataBankList/DataBank`, in upstream order, uncapped. Journal articles
   * only: the DTD gives a Bookshelf record no such list. (#257)
   */
  dataBanks?: ParsedDataBank[];
  doi?: string;
  grantList?: ParsedGrant[];
  /**
   * `MedlineCitation/@IndexingMethod` verbatim (`Manual`, `Curated`, `Automated`).
   * Absent on a citation NLM has not indexed, where NCBI omits the attribute, and on
   * Bookshelf records, which have no `MedlineCitation`. Never defaulted. (#327)
   */
  indexingMethod?: string;
  /**
   * `MedlineCitation/@Status` verbatim (`MEDLINE`, `PubMed-not-MEDLINE`, `Publisher`,
   * `In-Process`, `In-Data-Review`, …), an open set. Absent on Bookshelf records. (#327)
   */
  indexingStatus?: string;
  /**
   * Every `InvestigatorList` entry, lists flattened in upstream order, uncapped.
   * Set only when requested and the record carries at least one; journal
   * articles only, as a Bookshelf record's list is never read. (#216)
   */
  investigators?: ParsedInvestigator[];
  /**
   * Absent on `book-chapter` and `book` records — a Bookshelf record has no
   * journal, and the book title is never promoted into one.
   */
  journalInfo?: ParsedJournalInfo;
  keywords?: string[];
  /**
   * Every `Language`, NLM codes in upstream order (`["eng", "spa"]`). Absent
   * only on a Bookshelf record that lists none. (#295)
   */
  languages?: string[];
  meshTerms?: ParsedMeshTerm[];
  /**
   * Every `OtherAbstract` with text, in upstream order, near-duplicates included.
   * Can hold the only abstract of a record with no `abstractText`. Journal articles
   * only: the DTD gives a Bookshelf record no such element. (#367)
   */
  otherAbstracts?: ParsedOtherAbstract[];
  pmcId?: string;
  pmid: string;
  /**
   * `PubmedData/PublicationStatus` verbatim, or `PubmedBookData/PublicationStatus`
   * on a Bookshelf record (`ppublish`, `epublish`, `aheadofprint`), an open set.
   * Absent when NCBI supplies none. (#327)
   */
  publicationStatus?: string;
  publicationTypes?: string[];
  /** Discriminator — read this, never the title or `publicationTypes`. */
  recordType: ParsedRecordType;
  /**
   * Every `SupplMeshList/SupplMeshName`, in upstream order. Read under `includeMesh`
   * only; journal articles only. (#368)
   */
  supplementaryConcepts?: ParsedSupplementaryConcept[];
  /**
   * Chapter title, or the book title on a whole-book record. On an article NLM holds no
   * English title for, the `vernacularTitle`; absent when the record has neither. (#365)
   */
  title?: string;
  /** `VernacularTitle` — the title in the record's own language. Absent when NCBI gives none. (#295) */
  vernacularTitle?: string;
}

// ─── ESummary Types ─────────────────────────────────────────────────────────

/**
 * Represents a raw author entry as parsed from ESummary XML.
 * This type accounts for potential inconsistencies in property naming (e.g., Name/name)
 * and structure directly from the XML-to-JavaScript conversion.
 * It is intended for use as an intermediate type before normalization into ESummaryAuthor.
 */
export interface XmlESummaryAuthorRaw {
  '#text'?: string; // If the author is represented as a simple text node

  AuthType?: string; // Author type (e.g., 'Author')
  authtype?: string; // Alternative casing

  ClusterId?: string; // Cluster ID
  clusterid?: string; // Alternative casing
  Name?: string; // Primary name field (often 'LastName Initials')
  name?: string; // Alternative casing for name

  // Allow other properties as NCBI XML can be unpredictable
  [key: string]: unknown;
}

/**
 * Represents a normalized author entry after parsing from ESummary data.
 * This is the clean, canonical structure for application use.
 */
export interface ESummaryAuthor {
  authtype?: string; // Standardized: e.g., 'Author'
  clusterid?: string; // Standardized
  name: string; // Standardized: 'LastName Initials'
}

/**
 * NCBI returns ArticleId entries in two shapes depending on retmode:
 * - JSON (`retmode=json&version=2.0`): lowercase keys `{ idtype, idtypen, value }`
 * - XML  (`retmode=xml&version=2.0`):  capitalized child elements parsed as
 *   `{ IdType, IdTypeN, Value }` by fast-xml-parser.
 *
 * Both shapes are supported so callers don't have to care which retmode produced
 * the summary. Use the helpers in `esummary-parser.ts` to read them safely.
 */
export interface ESummaryArticleId {
  IdType?: string;
  IdTypeN?: number;
  idtype?: string; // e.g., 'pubmed', 'doi', 'pmc'
  idtypen?: number;
  Value?: string | number;
  value?: string | number;
  [key: string]: unknown;
}

export interface ESummaryHistory {
  date: string; // Date string
  pubstatus: string; // e.g., 'pubmed', 'medline', 'entrez'
}

// For the older DocSum <Item Name="..." Type="..."> structure.
// Attribute keys use '@_' prefix per fast-xml-parser config.
export interface ESummaryItem {
  '@_Name': string;
  '@_Type': 'String' | 'Integer' | 'Date' | 'List' | 'Structure' | 'Unknown' | 'ERROR';
  '#text'?: string; // Value of the item
  Item?: ESummaryItem[] | ESummaryItem; // For nested lists
  [key: string]: unknown; // Other attributes like @_idtype for ArticleIds
}

export interface ESummaryDocSumOldXml {
  Id: string; // PMID
  Item: ESummaryItem[];
}

/**
 * One `<Reference>` of a version 2.0 `DocumentSummary`: a link NCBI attaches to
 * the record, the ESummary form of EFetch's `CommentsCorrections`. (#338)
 */
export interface ESummaryReference {
  /** `""` for an empty `<Note/>`. Kept as written: the response handler exempts it from numeric coercion. */
  Note?: string;
  /** Numeric text is coerced: `<PMID>0</PMID>`, NCBI's placeholder for a notice with no PMID, is the number 0. */
  PMID?: number | string;
  /** Kept as written: the response handler exempts it from numeric coercion. */
  RefSource?: string;
  /** NCBI's label, e.g. `Retraction in`, `Erratum for`, `Comment in`. */
  RefType?: string;
}

// For the newer DocumentSummarySet structure (often from retmode=xml with version=2.0)
export interface ESummaryDocumentSummary {
  '@_uid': string; // PMID
  ArticleIds?: ESummaryArticleId[] | { ArticleId: ESummaryArticleId[] | ESummaryArticleId };
  Attributes?: string[];
  Authors?:
    | XmlESummaryAuthorRaw[] // Array of raw author entries
    | { Author: XmlESummaryAuthorRaw[] | XmlESummaryAuthorRaw } // Object containing raw author entries
    | string; // Or a simple string for authors
  /** Containing book — present on a Bookshelf record, where `Source` is empty. */
  BookTitle?: string;
  DOI?: string; // Sometimes directly available
  /** `chapter`, `book`, or `citation` (an ordinary journal article). */
  DocType?: string;
  EPubDate?: string;
  ESSN?: string;
  FullJournalName?: string;
  History?: ESummaryHistory[] | { PubMedPubDate: ESummaryHistory[] | ESummaryHistory };
  ISSN?: string;
  Issue?: string;
  /**
   * NLM language codes, one `<string>` each: the parser collapses a lone code
   * to a scalar (`{ string: 'ger' }`) and keeps several as a list (`{ string:
   * ['eng', 'spa'] }`), both within one batch. (#309)
   */
  Lang?: { string: string | string[] };
  LastAuthor?: string;
  Pages?: string;
  PubDate?: string;
  /** Publisher of the containing book. Absent for journal records. */
  PublisherName?: string;
  PubStatus?: string;
  PubType?: string[]; // Array of publication types
  RecordStatus?: string;
  /**
   * The record's linked notices and comments. `<References/>` parses as `""`,
   * one `<Reference>` as an object, and several as a list. (#338)
   */
  References?: '' | { Reference?: ESummaryReference | ESummaryReference[] };
  SO?: string; // Source Abbreviation
  SortTitle?: string;
  Source?: string;
  Title?: string;
  Volume?: string;
  [key: string]: unknown; // For other dynamic fields
}

export interface ESummaryDocumentSummarySet {
  DocumentSummary: ESummaryDocumentSummary[] | ESummaryDocumentSummary;
}

export interface ESummaryResult {
  DocSum?: ESummaryDocSumOldXml[] | ESummaryDocSumOldXml; // Older XML format
  DocumentSummarySet?: ESummaryDocumentSummarySet; // Newer XML format
  ERROR?: string; // Error message if present
  [key: string]: unknown; // For other potential top-level elements like 'dbinfo'
}

export interface ESummaryResponseContainer {
  eSummaryResult: ESummaryResult;
  // header?: unknown; // If there's a header part in the response
}

// Parsed brief summary (application-level)
export interface ParsedBriefSummary {
  /**
   * Full, untruncated author roster from ESummary — the same people `authors`
   * collapses for display, so any check that must consider every author (e.g.
   * verifying a queried author appears on the article) reads this instead.
   * Editors are not in it; they are in {@link editors}.
   */
  authorNames?: string[];
  authors?: string; // Display string — first 3 authors, then 'et al.'
  /**
   * Containing book title. ESummary leaves `Source` and `FullJournalName` empty
   * on a Bookshelf record and carries the venue here instead, so a book record
   * renders with a venue rather than none. (#114)
   */
  bookTitle?: string;
  /** ESummary `DocType` — `chapter`, `book`, or `citation` (an ordinary article). */
  docType?: string;
  doi?: string;
  /**
   * Book editors (`AuthType=Editor`). ESummary lists them ahead of the chapter's
   * own authors, so they are split out rather than allowed to displace the
   * authors in the display string.
   */
  editors?: string[];
  /**
   * ESummary `EPubDate`, the electronic publication date, read as
   * {@link pubDate} is. ESummary normally states it to the day (`YYYY-MM-DD`);
   * a partial date keeps the precision stated. Absent when `EPubDate` is empty.
   * (#293)
   */
  epubDate?: string;
  /**
   * ESummary `Lang`: NLM three-letter codes in NCBI's order and casing, the
   * codes EFetch's `Language` carries (`["eng", "spa"]`). Read from a version
   * 2.0 `DocumentSummary` only, since a version 1 DocSum names each language
   * (`English`) instead. Absent on a record ESummary did not describe; never
   * an empty list. (#309)
   */
  languages?: string[];
  /**
   * The ESummary `References` links that qualify the record — it was
   * retracted, corrected, or questioned — in NCBI's order, under the `RefType`
   * EFetch gives each (`RetractionIn`, `ErratumIn`, …). A `PMID` of `0` and an
   * empty `Note` read as absent. Read from a version 2.0 `DocumentSummary`
   * only; absent when no link qualifies, never an empty list. (#338)
   */
  notices?: CitationNotice[];
  pmcId?: string;
  pmid: string;
  /**
   * ESummary `PubDate` as ISO 8601 at the precision PubMed states it — `2026`,
   * `2026-12`, `2026-09-30` — and a stated range as an interval `start/end`
   * (`2026-09/2026-10`, `1994/1995`, `2006-12-12/2007-01-01`). A season reads
   * as its year. On a Bookshelf chapter it is the chapter's own `DocDate`, not
   * its book's. Every form opens with its year. (#199, #293)
   */
  pubDate?: string;
  /** Publisher of the containing book. Absent for journal records. */
  publisherName?: string;
  source?: string;
  title?: string;
}

// ─── ESearch Types ──────────────────────────────────────────────────────────

export interface ESearchResultIdList {
  Id: string[];
}

export interface ESearchTranslation {
  From: string;
  To: string;
}

export interface ESearchTranslationSet {
  Translation: ESearchTranslation[];
}

export interface ESearchWarningList {
  FieldNotFound?: string[];
  OutputMessage?: string[];
  PhraseNotFound?: string[];
  QuotedPhraseNotFound?: string[];
}
export interface ESearchErrorList {
  FieldNotFound?: string[];
  PhraseNotFound?: string[];
}

export interface ESearchResultContent {
  Count: string;
  ErrorList?: ESearchErrorList;
  IdList?: ESearchResultIdList;
  QueryKey?: string;
  QueryTranslation: string;
  RetMax: string;
  RetStart: string;
  TranslationSet?: ESearchTranslationSet;
  TranslationStack?: unknown; // Usually complex, define if needed
  WarningList?: ESearchWarningList;
  WebEnv?: string;
}

export interface ESearchResponseContainer {
  eSearchResult: ESearchResultContent;
  // header?: unknown;
}

// Fully parsed and typed result for ESearch
export interface ESearchResult {
  count: number;
  errorList?: ESearchErrorList;
  idList: string[];
  queryKey?: string;
  queryTranslation: string;
  retmax: number;
  retstart: number;
  warningList?: ESearchWarningList;
  webEnv?: string;
}

// ─── ESpell Types ───────────────────────────────────────────────────────────

/**
 * Most NCBI requests the record-count checks on one ESpell answer may send,
 * beyond the ESpell call itself. (#316)
 */
export const ESPELL_CHECK_MAX_REQUESTS = 12;

/** Time the record-count checks on one ESpell answer may take across all their requests, in ms. (#316) */
export const ESPELL_CHECK_TIME_LIMIT_MS = 10_000;

/**
 * Why a check did not run: an NCBI request failed, the next one would pass
 * {@link ESPELL_CHECK_MAX_REQUESTS}, or the checks ran out of time —
 * {@link ESPELL_CHECK_TIME_LIMIT_MS}, or the tool call's deadline when it had less left.
 */
export type ESpellCheckSkipReason = 'request_failed' | 'request_cap' | 'time_limit';

/** A record-count check on ESpell's answer that did not run, and what stood in its place. */
export interface ESpellSkippedCheck {
  /**
   * `count`: `replacement` was applied as ESpell wrote it, its PubMed record
   * count never compared with `word`'s. `mesh`: `word` was kept as written —
   * `replacement` has under a tenth of its records — without ESpell's MeSH
   * dictionary being asked for a more common spelling.
   */
  check: 'count' | 'mesh';
  reason: ESpellCheckSkipReason;
  /** ESpell's `db=pubmed` replacement for `word`. */
  replacement: string;
  /** The caller's text the replacement stands for, as written in `original`. */
  word: string;
}

/**
 * Normalized ESpell result. The response is read with the ordered parser (a
 * `JatsNodeList`), so no raw container type is declared for it.
 */
export interface ESpellResult {
  /** The caller's query with ESpell's accepted replacements applied; `original` when none was. */
  corrected: string;
  /** Whether at least one replacement was applied. */
  hasSuggestion: boolean;
  /** The query as ESpell echoed it. */
  original: string;
  /**
   * The checks that did not run — every `count` one in query order, then every
   * `mesh` one. Absent when each check ran. (#316)
   */
  skippedChecks?: ESpellSkippedCheck[];
}

// ─── EFetch Types ───────────────────────────────────────────────────────────

// Fully parsed and typed result for EFetch
export interface EFetchArticleSet {
  articles: ParsedArticle[];
  // Add any other top-level fields from the parsed EFetch result if necessary
}

// ─── Parsed PMC Types (application use) ─────────────────────────────────────
//
// Note: PMC EFetch responses are parsed in `preserveOrder: true` mode (see
// `pmc-xml-helpers.ts`) because JATS mixed-content elements lose document order
// otherwise. The ordered shape is exposed as `JatsNode` / `JatsNodeList`; no
// structural types live here for it.

/**
 * The JATS `related-article-type` values that link an article to a notice about
 * it or to its replacement — its retraction, correction, expression of concern,
 * or republished version. The links a notice carries back to its subject
 * (`retracted-article`, `corrected-article`, `object-of-concern`,
 * `republished-article`) are not among them. (#337)
 */
export const PMC_NOTICE_TYPES = [
  'retraction-forward',
  'correction-forward',
  'expression-of-concern',
  'republication',
] as const;

/**
 * One notice link from a JATS `<related-article>` whose `related-article-type`
 * is in {@link PMC_NOTICE_TYPES}, shared between article-level `notices` and
 * cited-reference `notices`. (#337, #343)
 */
export interface ParsedPmcNotice {
  doi?: string;
  pmcId?: string;
  pmid?: string;
  title?: string;
  type: (typeof PMC_NOTICE_TYPES)[number];
}

/** Parsed full-text article from PMC. */
export interface ParsedPmcArticle {
  abstract?: string;
  affiliations?: string[];
  articleType?: string;
  /** Figures and supplementary material, in document order. Absent when the article carries none. */
  assets?: ParsedPmcAsset[];
  authors?: ParsedPmcAuthor[];
  /**
   * Back-matter sections — every `<back>` child but `<ref-list>`, in source
   * order, then each `<notes>` a publisher places in `<front>` after
   * `<article-meta>`, read the same way (Europe PMC's `article-notes` wrapper
   * aside). Kept apart from `sections` so a record with back matter and no body
   * still reads as bodyless; the tool appends them after the body. Absent when
   * there are none. (#206, #340)
   */
  backSections?: ParsedPmcSection[];
  doi?: string;
  journal?: ParsedPmcJournal;
  keywords?: string[];
  /**
   * Reuse statements the article deposits, one per `<license>` in its
   * `<article-meta>` `<permissions>`, in document order: `text` is the
   * `<license-p>` paragraphs as plain text, `urls` the distinct `@xlink:href`
   * then `ali:license_ref` values. Absent when the article-meta carries none.
   * (#269)
   */
  licenses?: { text?: string; urls?: string[] }[];
  /**
   * The notices the article's JATS links it to: one entry per `<related-article>`
   * directly under `<article-meta>` whose type is one of
   * {@link PMC_NOTICE_TYPES}, in document order. Each id comes from the
   * `<pub-id>` of its type, else the link's own `xlink:href` by its
   * `ext-link-type`, else a nested `<ext-link>` (Europe PMC's prose form); a value
   * none carries is absent. Absent when the article-meta links none. (#337)
   */
  notices?: ParsedPmcNotice[];
  pmcId: string;
  pmcUrl: string;
  /**
   * The version of the article this XML is, `PMC11711298.2`, as its
   * `<article-id pub-id-type="pmcid-ver">` names it. Absent when the XML names
   * none, as some of Europe PMC's converted copies do not. Never returned to a
   * caller: the tool takes it off to look up the version's files. (#381)
   */
  pmcVersionId?: string;
  pmid?: string;
  publicationDate?: { year?: string; month?: string; day?: string };
  pubmedUrl?: string;
  references?: ParsedPmcReference[];
  sections: ParsedPmcSection[];
  tables?: ParsedPmcTable[];
  title?: string;
}

/** What an asset is: a figure, or a supplementary file whatever element links it. */
export type ParsedPmcAssetType = 'figure' | 'supplementary-material';

/**
 * A captioned asset lifted out of a PMC full-text article — a figure, or one
 * supplementary file. Both are a caption plus a pointer that prose
 * refers to by label, and a sixth of them sit outside `<body>` with no section
 * to hang from, so they are reported at article level the way `tables[]` is,
 * leaving a positional marker in the section text they were lifted from.
 *
 * Scalar leaves only: the tool-layer schema that renders these sits under the
 * framework's `format-parity` walker depth cap.
 *
 * There is no per-asset unextractable reason, and deliberately so. A table
 * promises cells, so a graphic-only deposit has to disclose that it has none; an
 * asset promises a caption, and an uncaptioned supplement is still fully
 * represented by its `id` and `href`, with no re-call that would produce more.
 * There is no media-type field either: PMC's XML leaves `mimetype` off nine
 * supplementary files in ten, and the file name carries its extension. (#130)
 */
export interface ParsedPmcAsset {
  /**
   * A figure's `<alt-text>`, publisher stubs included. Absent when it only repeats
   * `label` or the caption, and always on supplementary material, whose alt texts
   * are all stubs or repeats. (#372)
   */
  altText?: string;
  /** Whether this is a figure or a supplementary file. */
  assetType: ParsedPmcAssetType;
  /**
   * Caption text, without the label. A figure's ends with the notes deposited
   * beside its `<caption>`, or is those notes alone; an uncaptioned supplementary
   * item's is its `<p>` text. Of several files in one item, each has what the item
   * says of them all and what it says of that one. (#372, #387)
   */
  caption?: string;
  /**
   * True when the deposit marks the `altText` or `longDescription` returned here
   * `content-type="machine-generated"`, absent otherwise. Absence proves nothing:
   * Europe PMC's converted copies drop the attribute (PMC13634966). (#372)
   */
  descriptionMachineGenerated?: true;
  /**
   * The sections around the asset, outermost first, then those around every other
   * link to its file: the objects `sections` and `backSections` hold, for the
   * `sections` filter to tell two of one title apart. Never returned to a caller.
   * (#374, #387)
   */
  enclosing?: ParsedPmcSection[];
  /**
   * The `@xlink:href` of the element that names the file, verbatim: a filename
   * (`MOL2-20-1253-g001.jpg`), or a web address where the deposit gives only that.
   * PMC's open-data bucket serves the file under this exact name when it lists one for
   * the article's version, which `PmcFilesService.lookup` answers. (#381)
   */
  href?: string;
  /** The `id` attribute, when the deposit carries one. */
  id?: string;
  /**
   * Display label, e.g. `Fig. 1`, without the one trailing ` |`, `.` or `:` some
   * deposits print after it (`Figure 1.` reads `Figure 1`).
   */
  label?: string;
  /** A figure's `<long-desc>`: what the image shows, in prose. Never set on supplementary material. (#372) */
  longDescription?: string;
  /**
   * Markers in the section text that stand for this asset beside the one its `label`
   * makes: those of the other items and links that name its file. Never returned to a
   * caller. (#387)
   */
  otherMarkers?: string[];
  /**
   * Title of the innermost enclosing section wherever it sits — body, back
   * matter, or appendix. Absent for a `<floats-group>` deposit, which sits in no
   * section at all.
   */
  sectionTitle?: string;
}

/** Parsed PMC author. */
export interface ParsedPmcAuthor {
  collectiveName?: string;
  givenNames?: string;
  lastName?: string;
  /** JATS `<name>/<suffix>` verbatim (`IV`, `Jr`). Absent when the deposit gives none. (#226) */
  suffix?: string;
}

/** Parsed PMC journal info. */
export interface ParsedPmcJournal {
  /**
   * Electronic article locator from JATS `<elocation-id>`. JATS carries no type
   * attribute, so there is no counterpart to `ParsedJournalInfo.elocationIdType`.
   */
  elocationId?: string;
  issn?: string;
  issue?: string;
  pages?: string;
  title?: string;
  volume?: string;
}

/** Parsed PMC article section. */
export interface ParsedPmcSection {
  label?: string;
  /**
   * What the section is about, as the names of `sectionSubjects`: what its
   * deposited title names, else what its type attributes, or those of a footnote
   * directly in it, declare, or being an `<ack>` does; and funding, for
   * acknowledgments whose text states it. Absent when none names a subject. For the
   * `sections` filter to read, and never returned to a caller. (#374, #379, #399)
   */
  subjects?: string[];
  subsections?: ParsedPmcSection[];
  /**
   * Set on a statement read from the article's metadata that prints no heading: its
   * `title` is the usual name of its subject, or joins those of several. The
   * `sections` filter reads such a title only after the subjects, so it hides no
   * section the article heads another way; it is never returned to a caller. (#380)
   */
  suppliedTitle?: boolean;
  text: string;
  title?: string;
}

/** Parsed PMC reference. */
export interface ParsedPmcReference {
  citation: string;
  id?: string;
  label?: string;
  /**
   * Notice links (`retraction-forward`, `expression-of-concern`,
   * `correction-forward`, `republication`) attached to this `<ref>` in the JATS
   * deposit, deduplicated in first-seen document order. Absent when none
   * qualify. (#343)
   */
  notices?: ParsedPmcNotice[];
}

/**
 * Why a `<table-wrap>` yielded no rows. Not an error — the table is still
 * returned with its label and caption so a reader is never shown a response
 * that silently omits it.
 * - `graphic-only` — the deposit is a scanned image, with no markup to read.
 * - `cals-tgroup` — a CALS `<tgroup>` body, deliberately not extracted.
 * - `no-rows` — an XHTML `<table>` with no `<tr>` carrying cells.
 */
export type ParsedPmcTableUnextractableReason = 'cals-tgroup' | 'graphic-only' | 'no-rows';

/**
 * Parsed `<table-wrap>` from a PMC full-text article, or one `<table>` of a wrap
 * that holds several: those are consecutive entries repeating the wrap's `id`,
 * `label`, `caption` and `sectionTitle`, each with its own rows. (#362)
 *
 * Rows are a plain `string[][]` of cell text, one entry per grid column:
 * `colspan` and `rowspan` are expanded, so a cell covering several columns or
 * rows repeats its text across the cells it covers and a well-formed table comes
 * back rectangular.
 * Nothing deeper than a string hangs off a row — the tool-layer schema that
 * renders these sits at the framework's parity-walker depth cap.
 */
export interface ParsedPmcTable {
  /** Caption text, without the label. */
  caption?: string;
  /**
   * The sections around the table, outermost first: the objects `sections` and
   * `backSections` hold, for the `sections` filter to tell two of one title
   * apart. Never returned to a caller. (#374)
   */
  enclosing?: ParsedPmcSection[];
  /** The wrap's `<table-wrap-foot>` text, one line per note, on its last entry only. */
  footnotes?: string;
  /** Leading rows of {@link rows} that came from `<thead>` or are all `<th>`. */
  headerRowCount: number;
  /** The wrap's `id` attribute, when the deposit carries one. */
  id?: string;
  /**
   * Display label, e.g. `TABLE 1`, without the one trailing ` |`, `.` or `:`
   * some deposits print after it (`Table 1.` reads `Table 1`).
   */
  label?: string;
  /** Cell text by grid column, spans expanded. Empty when unextractable. */
  rows: string[][];
  /**
   * Title of the innermost enclosing section wherever it sits — body, back
   * matter, or appendix. Absent only for a table inside no section at all.
   */
  sectionTitle?: string;
  /** Set only when {@link rows} is empty. */
  unextractableReason?: ParsedPmcTableUnextractableReason;
}

// ─── ECitMatch Types ──────────────────────────────────────────────────────────

/** Single citation for ECitMatch lookup. */
export interface ECitMatchCitation {
  /** Author name (e.g., "mann bj") */
  authorName?: string | undefined;
  /** First page number */
  firstPage?: string | undefined;
  /** Journal title or ISO abbreviation */
  journal?: string | undefined;
  /**
   * Arbitrary label echoed onto this citation's result. Not a correlation key:
   * it may repeat across citations, so `eCitMatch` submits the citation's
   * position in the call as its token and matches upstream rows on that instead.
   */
  key: string;
  /** Volume number */
  volume?: string | undefined;
  /** Publication year */
  year?: string | undefined;
}

/** Single result from ECitMatch lookup. */
export interface ECitMatchResult {
  /**
   * Candidate PMIDs for AMBIGUOUS results, parsed from the `AMBIGUOUS <csv>`
   * detail string. Only present when status is `ambiguous`.
   */
  candidatePmids?: string[];
  /** Raw non-match detail returned by ECitMatch when present */
  detail?: string;
  /** The label from the input citation this result describes, echoed verbatim */
  key: string;
  /** Whether a PMID was found */
  matched: boolean;
  /** Matched PubMed ID, or null if no match */
  pmid: string | null;
  /** Lookup outcome classification for recovery guidance */
  status: 'matched' | 'not_found' | 'ambiguous';
}

// ─── PMC ID Converter Types ──────────────────────────────────────────────────

/** Options of `NcbiService.idConvert`. */
export interface IdConvertOptions extends NcbiCallOptions {
  /** Ask for each article's {@link IdConvertRecord.versions}. */
  versions?: boolean;
}

/**
 * One record of a PMC ID Converter answer. Every record carries the
 * `requested-id` it answers, matched or not; an unmatched one adds `status:
 * "error"` and an `errmsg`. Other keys pass through unread.
 */
const IdConvertRecordSchema = z.looseObject({
  /** The ID that was originally requested, echoed in the form it was sent */
  'requested-id': z.string(),
  /**
   * PubMed ID as its exact digits. The converter sends it as a JSON number;
   * `NcbiService.idConvert` parses the body keeping the number's source text,
   * so a PMID past 2^53 reaches this schema as a string and is never rounded.
   */
  pmid: nullAsAbsent(z.string()),
  /** PubMed Central ID (e.g., "PMC1234567") */
  pmcid: nullAsAbsent(z.string()),
  /** Digital Object Identifier */
  doi: nullAsAbsent(z.string()),
  /** Error message if conversion failed for this ID */
  errmsg: nullAsAbsent(z.string()),
  /** Record-level status: present only on error records */
  status: nullAsAbsent(z.string()),
  /** `false` on an article PMC has accepted but not released; absent, never `true`, on the rest */
  live: nullAsAbsent(z.boolean()),
  /** The day PMC releases an article that is not {@link live} yet, `YYYY-MM-DD` */
  'release-date': nullAsAbsent(z.string()),
  /**
   * Every version PMC holds, sent only when `versions` was asked for. The highest number
   * is not always the current one: an ahead-of-print copy can be numbered after the
   * version of record.
   */
  versions: nullAsAbsent(
    z.array(z.looseObject({ pmcid: z.string(), current: nullAsAbsent(z.boolean()) })),
  ),
});

/** Single record from the PMC ID Converter API response. */
export type IdConvertRecord = z.infer<typeof IdConvertRecordSchema>;

/** The `errmsg` of a record whose ID names no article in PMC, one PubMed knows included. */
export const NOT_IN_PMC_ERRMSG = /^identifier not found in pmc$/i;

/**
 * A PMC ID Converter JSON answer, parsed once at the service boundary: a
 * `records` list is required, so a `null` body or one without it fails instead
 * of reading as "no record" for every requested id. `status`, `request`, and
 * `response-date` are not read.
 */
export const IdConvertResponseSchema = z.looseObject({
  records: z.array(IdConvertRecordSchema),
});
