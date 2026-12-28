/**
 * @fileoverview PubMed fetch tool. Fetches full article metadata by PubMed IDs,
 * including the abstract, other-language abstracts and plain-language summaries,
 * authors, journal info, languages and the original-language title, MeSH terms,
 * supplementary concepts and substances, MEDLINE indexing and publication status,
 * databank accessions, the conflict-of-interest statement, linked retraction and
 * correction notices, and on request the GEO series NCBI links to each article. A
 * zero-padded PMID is fetched and matched as the PMID it spells; `ids` is accepted as
 * an alias for `pmids`, and `idType` only as `"pmid"`.
 * @module src/mcp-server/tools/definitions/fetch-articles.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { startCallDeadline } from '@/services/call-deadline.js';
import { NCBI_SERVICE_ERRORS } from '@/services/error-contracts.js';
import { getNcbiService } from '@/services/ncbi/ncbi-service.js';
import { parseArticleSet } from '@/services/ncbi/parsing/article-parser.js';
import { pmcArticleUrl } from '@/services/ncbi/pmc-article-url.js';
import { buildDeferralNotice, fitWholeItems } from './_budget.js';
import {
  conceptMeta,
  EDAM_DATA_RETRIEVAL,
  EDAM_PUBMED_ID,
  SCHEMA_SCHOLARLY_ARTICLE,
} from './_concepts.js';
import {
  findGeoSeries,
  GEO_SERIES_DESCRIPTION,
  GeoSeriesSchema,
  geoSeriesLines,
  INCLUDE_GEO_SERIES_DESCRIPTION,
} from './_geo-series.js';
import { noticeLines, noticeLinks } from './_notices.js';
import { normalizePmid, pmidInputSchema } from './_schemas.js';
import {
  escapeMarkdownBlock,
  escapeMarkdownInline,
  escapeMarkdownInParagraph,
  escapeMarkdownLineStart,
  escapeMarkdownListItem,
  markdownAutolink,
} from './_text.js';

const AuthorSchema = z
  .object({
    lastName: z.string().optional().describe('Last name'),
    firstName: z.string().optional().describe('First/given name'),
    initials: z.string().optional().describe('Author initials'),
    suffix: z
      .string()
      .optional()
      .describe(
        'Generational name suffix verbatim from NCBI `Suffix` (e.g. "Jr", "2nd", "3rd"), never normalized. Absent when NCBI gives none.',
      ),
    collectiveName: z
      .string()
      .optional()
      .describe(
        'Group/collective author name. NCBI may list the members of the group separately; set `includeInvestigators` to return them as `investigators`.',
      ),
    affiliationIndices: z
      .array(z.number())
      .optional()
      .describe('Indices into the top-level affiliations array'),
    orcid: z.string().optional().describe('ORCID identifier'),
  })
  .describe('Author record');

const InvestigatorSchema = z
  .object({
    lastName: z.string().optional().describe('Last name'),
    firstName: z.string().optional().describe('First/given name'),
    initials: z.string().optional().describe('Initials'),
    suffix: z
      .string()
      .optional()
      .describe(
        'Generational name suffix verbatim from NCBI `Suffix` (e.g. "Jr", "2nd"). Absent when NCBI gives none.',
      ),
    affiliationIndices: z
      .array(z.number())
      .optional()
      .describe(
        "Indices into the top-level affiliations array, where an investigator's affiliations follow the authors'",
      ),
    orcid: z.string().optional().describe('ORCID identifier'),
  })
  .describe("One member of a collective author, from NCBI's `InvestigatorList`");

const JournalPublicationDateSchema = z
  .object({
    year: z.string().optional().describe('Publication year'),
    month: z.string().optional().describe('Publication month'),
    day: z.string().optional().describe('Publication day'),
    season: z
      .string()
      .optional()
      .describe(
        'Month range or season of the journal issue, as PubMed writes it (e.g. "Jul-Aug", "Winter"). PubMed gives it in place of a month and day. Absent when it gives none.',
      ),
    medlineDate: z.string().optional().describe('Non-standard date string (e.g. "2000 Spring")'),
  })
  .describe('Journal publication date');

const JournalInfoSchema = z
  .object({
    title: z.string().optional().describe('Full journal title'),
    isoAbbreviation: z.string().optional().describe('ISO journal abbreviation'),
    issn: z.string().optional().describe('Print ISSN'),
    eIssn: z.string().optional().describe('Electronic ISSN'),
    volume: z.string().optional().describe('Volume number'),
    issue: z.string().optional().describe('Issue number'),
    pages: z.string().optional().describe('Page range (e.g. "48-55")'),
    elocationId: z
      .string()
      .optional()
      .describe(
        'Electronic article locator from NCBI `ELocationID` — the publisher-assigned article number (e.g. "2400512"). Journals that assign article numbers instead of pages often omit pagination entirely, leaving this the only locator. Never a substitute for `pages`, and never the DOI: a DOI-typed `ELocationID` is reported in `doi` instead. Absent when the only locator NCBI supplies is marked invalid.',
      ),
    elocationIdType: z
      .string()
      .optional()
      .describe(
        'Type of `elocationId`, from NCBI\'s `EIdType` attribute — "pii" in practice. Free-form: NCBI does not close the set, so treat an unfamiliar value as opaque.',
      ),
    publicationDate: JournalPublicationDateSchema.optional(),
  })
  .describe(
    'Journal information. Present on `journal-article` records only — absent on `book-chapter` and `book` records, because a Bookshelf record has no journal and its book title is never reported as one; read `book` for those. (#114)',
  );

const BookEditorSchema = z
  .object({
    lastName: z
      .string()
      .optional()
      .describe(
        'Editor surname, from the book\'s `Book/AuthorList Type="editors"` entry. Absent on a group editor, which carries `collectiveName` instead.',
      ),
    firstName: z
      .string()
      .optional()
      .describe(
        'Editor given name as NCBI supplies it (`ForeName`, often "Margaret P"). Absent when NCBI carries initials only, or on a group editor.',
      ),
    initials: z
      .string()
      .optional()
      .describe(
        'Editor initials with no separators (e.g. "MP"). Absent when NCBI supplies none, or on a group editor.',
      ),
    suffix: z
      .string()
      .optional()
      .describe(
        'Editor generational name suffix verbatim from NCBI `Suffix` (e.g. "Jr"). Absent when NCBI supplies none, or on a group editor.',
      ),
    collectiveName: z
      .string()
      .optional()
      .describe(
        'Group or committee credited as editor, when the entry names an organization rather than a person. Mutually exclusive with the name-part fields.',
      ),
  })
  .describe(
    'One editor of the containing book. Name parts only — editors are a citation credit, not a contributor record, so no affiliations or ORCID are reported for them.',
  );

const BookInfoSchema = z
  .object({
    title: z
      .string()
      .optional()
      .describe(
        'Title of the containing book, from `Book/BookTitle` (e.g. "GeneReviews®"). On a `book` record this is the same value as the record\'s own `title`.',
      ),
    publisher: z
      .string()
      .optional()
      .describe('Publisher of the book, from `Book/Publisher/PublisherName`.'),
    publisherLocation: z
      .string()
      .optional()
      .describe(
        'Place of publication, from `Book/Publisher/PublisherLocation` (e.g. "Seattle (WA)"). Absent when NCBI supplies no place.',
      ),
    pubDate: z
      .string()
      .optional()
      .describe(
        "Publication year from `Book/PubDate`. Year only — NCBI's month and day are not reported, since no citation style uses them for a book.",
      ),
    beginningDate: z
      .string()
      .optional()
      .describe(
        'First year of a continuously-updated book, from `Book/BeginningDate` (GeneReviews runs from 1993). Absent on a book published once.',
      ),
    endingDate: z
      .string()
      .optional()
      .describe(
        'Last year of a closed date range, from `Book/EndingDate`. Absent while a book is still being updated, which leaves the range open-ended.',
      ),
    medium: z
      .string()
      .optional()
      .describe(
        'Medium the book is published in, from `Book/Medium` — "Internet" wherever NCBI supplies it. Absent when NCBI supplies none; it is never defaulted.',
      ),
    edition: z
      .string()
      .optional()
      .describe(
        'Edition statement from `Book/Edition`. Rare on Bookshelf titles — absent unless NCBI supplies one.',
      ),
    collectionTitle: z
      .string()
      .optional()
      .describe(
        'Series the book belongs to, from `Book/CollectionTitle` (e.g. "ADA Clinical Compendia Series"). Absent for a book outside a series.',
      ),
    isbns: z
      .array(z.string().describe('One ISBN, verbatim as NCBI reports it — leading zeros intact'))
      .optional()
      .describe(
        'Every `Book/Isbn` on the record. A book commonly carries a print and an electronic ISBN, so this is a list. Absent for a Bookshelf title with no ISBN, which is most of them.',
      ),
    doi: z
      .string()
      .optional()
      .describe(
        'The book\'s own DOI, from `Book/ELocationID` with `EIdType="doi"`. Distinct from the record-level `doi`, which is the chapter\'s: a chapter does not inherit this one.',
      ),
    editors: z
      .array(BookEditorSchema)
      .optional()
      .describe(
        'Editors of the containing book, from `Book/AuthorList` marked `Type="editors"`. Kept out of `authors`, which carries the chapter\'s own writers. Absent when the book credits no editors.',
      ),
    accession: z
      .string()
      .optional()
      .describe(
        'NCBI Bookshelf accession from `ArticleIdList` (`bookaccession`), e.g. "NBK1247". The record is readable at `https://www.ncbi.nlm.nih.gov/books/<accession>/`.',
      ),
  })
  .describe(
    'The containing book of a `book-chapter`, or the book itself on a `book` record. Present only on those two record types, and never a stand-in for `journalInfo`.',
  );

const OtherAbstractSchema = z
  .object({
    type: z
      .string()
      .describe(
        'Kind of abstract, verbatim from PubMed\'s `Type` attribute: "Publisher" (from the publisher, usually in another language), "plain-language-summary", or the source that supplied it, such as "PIP" or "AIDS". The set is open: treat an unfamiliar value as opaque.',
      ),
    language: z
      .string()
      .optional()
      .describe(
        'Language of the abstract as PubMed labels it, an NLM three-letter code (e.g. "fre", "chi"). The label can be wrong: an entry labelled "ger" can hold English text. Absent when PubMed gives none.',
      ),
    text: z
      .string()
      .describe('Abstract text, with labelled sections (`OBJECTIF: …`) separated by a blank line'),
  })
  .describe('One abstract PubMed keeps apart from the main one');

const MeshQualifierSchema = z
  .object({
    qualifierName: z.string().describe('Qualifier/subheading name'),
    qualifierUi: z.string().optional().describe('Qualifier unique ID'),
    isMajorTopic: z.boolean().describe('Whether this qualifier is a major topic'),
  })
  .describe('MeSH qualifier/subheading');

const MeshTermSchema = z
  .object({
    descriptorName: z.string().optional().describe('MeSH descriptor name'),
    descriptorUi: z.string().optional().describe('MeSH descriptor unique ID'),
    isMajorTopic: z.boolean().describe('Whether this is a major topic of the article'),
    qualifiers: z.array(MeshQualifierSchema).optional().describe('MeSH qualifiers/subheadings'),
  })
  .describe('MeSH descriptor term');

const ChemicalSchema = z
  .object({
    name: z
      .string()
      .describe('Substance name, verbatim from NCBI `NameOfSubstance` (e.g. "dapagliflozin").'),
    ui: z
      .string()
      .describe(
        'MeSH unique ID of the substance: a `D` descriptor or a `C` supplementary concept (e.g. "C529054").',
      ),
    registryNumber: z
      .string()
      .optional()
      .describe(
        'Registry number as NCBI writes it — a UNII, CAS, or EC number (e.g. "1ULL0QJ8UC", "7673326042", "EC 2.7.10.1"). Absent where NCBI gives its placeholder `0`.',
      ),
  })
  .describe('One substance the record is indexed for');

const SupplementaryConceptSchema = z
  .object({
    name: z.string().describe('Concept name, verbatim from PubMed (e.g. "IFL protocol")'),
    type: z
      .string()
      .describe(
        'Kind of concept, verbatim from PubMed\'s `Type` attribute: "Disease", "Protocol", "Organism", "Anatomy", or "Population". The set is open: treat an unfamiliar value as opaque.',
      ),
    ui: z.string().describe('MeSH unique ID of the concept (e.g. "C480833")'),
  })
  .describe('One supplementary MeSH concept the record is indexed with');

const GrantSchema = z
  .object({
    grantId: z.string().optional().describe('Grant identifier'),
    acronym: z
      .string()
      .optional()
      .describe(
        'Acronym of the funding institute or agency from `Grant/Acronym` (e.g. "EY" for the National Eye Institute) — it names the funder, never the grant, so it is no substitute for `grantId`.',
      ),
    agency: z.string().optional().describe('Funding agency'),
    country: z.string().optional().describe('Agency country'),
  })
  .describe('Grant record');

const DataBankSchema = z
  .object({
    name: z
      .string()
      .describe(
        'Databank or registry name, verbatim from NCBI `DataBankName` (e.g. "ClinicalTrials.gov", "GENBANK", "PDB", "Dryad", "OMIM").',
      ),
    accessionNumbers: z
      .array(
        z
          .string()
          .describe(
            'One accession as NCBI writes it — free text, an all-digit OMIM number or a DOI included (e.g. "NCT03951753", "300460", "10.5061/dryad.8gtht7726")',
          ),
      )
      .optional()
      .describe(
        "The record's accessions in this bank, from `AccessionNumberList`, in NCBI's order and uncapped. Absent when NCBI lists the bank without one.",
      ),
  })
  .describe('One databank or registry the record links to, with its accessions there');

const CommentsCorrectionSchema = z
  .object({
    refType: z
      .string()
      .describe(
        'Link type, verbatim from NCBI\'s `RefType` — e.g. "RetractionIn", "RetractionOf", "ErratumIn", "ErratumFor", "ExpressionOfConcernIn", "CommentIn", "CommentOn", "UpdateIn". The set is open: treat an unfamiliar value as opaque.',
      ),
    refSource: z
      .string()
      .describe(
        'Citation of the linked record as NCBI writes it (e.g. "Lancet. 2010 Feb 6;375(9713):445. doi: 10.1016/S0140-6736(10)60175-4.").',
      ),
    pmid: z
      .string()
      .optional()
      .describe(
        'PMID of the linked record — pass it to `pubmed_fetch_articles` to read that record. Absent when the linked record has no PMID, as with many errata.',
      ),
    note: z
      .string()
      .optional()
      .describe(
        'NCBI\'s note on the link, e.g. what an erratum corrected ("Fuβer, Fabian [corrected to Fußer, Fabian]"). Absent unless NCBI supplies one.',
      ),
  })
  .describe(
    'One record NCBI links to this article and published separately from it — for example a retraction notice, erratum, expression of concern, comment, update, or republication.',
  );

const ArticleDateSchema = z
  .object({
    dateType: z.string().optional().describe('Date type'),
    year: z.string().optional().describe('Year'),
    month: z.string().optional().describe('Month'),
    day: z.string().optional().describe('Day'),
  })
  .describe('Dated article event');

const FetchedArticleSchema = z
  .object({
    recordType: z
      .enum(['journal-article', 'book-chapter', 'book'])
      .describe(
        'Which kind of PubMed record this is, set from the XML element it arrived in: `journal-article` for an ordinary article, `book-chapter` for an NCBI Bookshelf chapter, `book` for a whole Bookshelf book. Read this to tell the three apart — `publicationTypes` cannot, because PubMed labels a Bookshelf record "Review" or "Study Guide". `journalInfo` is present only on `journal-article`; `book` only on the other two.',
      ),
    pmid: z.string().optional().describe('PubMed ID'),
    indexingStatus: z
      .string()
      .optional()
      .describe(
        "NLM's processing status of the citation, verbatim from `MedlineCitation/@Status`. `MEDLINE`: indexed with MeSH terms. `In-Process` and `In-Data-Review`: still being processed, with MeSH terms to come if the article is within MEDLINE's scope. `Publisher`: as the publisher supplied it, not yet reviewed by NLM. `PubMed-not-MEDLINE`: will not receive MEDLINE indexing. A record at any of these but `MEDLINE` has no `meshTerms` yet or never will, so a search on MeSH terms alone (`[mh]`) misses it. The set is open: treat an unfamiliar value as opaque. Absent on `book-chapter` and `book` records, which have no MEDLINE citation.",
      ),
    indexingMethod: z
      .string()
      .optional()
      .describe(
        'How NLM assigned the MeSH terms, verbatim from `MedlineCitation/@IndexingMethod`: `Manual` (by a person), `Curated` (by algorithm, then reviewed by a person), or `Automated` (by algorithm). The set is open. Absent on a record NLM has not indexed, where NCBI omits it — never empty or defaulted — and on `book-chapter` and `book` records.',
      ),
    publicationStatus: z
      .string()
      .optional()
      .describe(
        'Publication status of the article, verbatim from `PubmedData/PublicationStatus` (`PubmedBookData/PublicationStatus` on a `book-chapter` or `book` record). `aheadofprint` marks an article that appeared on the web before its final or print publication, so its volume, issue and pages may be absent or provisional; a published article reads `ppublish` or `epublish`. The set is open: treat an unfamiliar value as opaque. Absent when NCBI supplies none.',
      ),
    title: z
      .string()
      .optional()
      .describe(
        'Article title — the chapter title on a `book-chapter`, and the book title on a `book` record, where it repeats `book.title`. When NLM has no English title for an article, this is the original-language one, the same as `vernacularTitle`. Absent when PubMed has neither.',
      ),
    vernacularTitle: z
      .string()
      .optional()
      .describe(
        "The title in the article's own language, from NCBI's `VernacularTitle` (e.g. \"Neues zur Diagnostik und Therapie der Herzinsuffizienz.\"). On such a record `title` is NLM's English translation, usually in square brackets, or this same title when NLM has no translation. Absent when NCBI gives none, as on most English-language records.",
      ),
    languages: z
      .array(z.string())
      .optional()
      .describe(
        'Languages the article is published in, as NLM three-letter codes in NCBI\'s order (e.g. ["eng"], ["ger"], ["eng", "spa"]). A record in another language can still carry an English title and abstract: NLM usually translates the title, and the abstract may be the English one. Absent only on a Bookshelf record that lists none.',
      ),
    abstractText: z
      .string()
      .optional()
      .describe(
        'The main abstract, with labelled sections (`METHODS: …`) separated by a blank line. Absent when PubMed has none for the record, though `otherAbstracts` can still hold one.',
      ),
    otherAbstracts: z
      .array(OtherAbstractSchema)
      .optional()
      .describe(
        "Abstracts PubMed keeps apart from `abstractText`, from its `OtherAbstract` elements: in another language, in plain language, or from another source. Every entry is returned, in PubMed's order, near-duplicates included. They count toward `maxResponseCharacters`, and a record with several can carry 10,000 characters of them. Absent when the record has none, and never set on `book-chapter` or `book` records.",
      ),
    affiliations: z
      .array(z.string())
      .optional()
      .describe(
        "Deduplicated affiliations, referenced by `affiliationIndices`: the authors' entries first, then any that only `investigators` carry",
      ),
    authors: z
      .array(AuthorSchema)
      .optional()
      .describe(
        "Author list. On a `book-chapter` these are the chapter's own authors, never the book's editors, which are in `book.editors`. Empty on a Bookshelf record that credits neither.",
      ),
    investigators: z
      .array(InvestigatorSchema)
      .optional()
      .describe(
        "Members of the article's collective author, from NCBI's `InvestigatorList`: every list flattened in NCBI's order, uncapped. They are not authors, and no citation style lists them. Present only when `includeInvestigators` is set and the record lists any; never on `book-chapter` or `book` records.",
      ),
    journalInfo: JournalInfoSchema.optional(),
    book: BookInfoSchema.optional(),
    doi: z
      .string()
      .optional()
      .describe(
        "DOI, cased as NCBI reports it (usually the publisher's mixed case). DOIs are case-insensitive by spec and no case normalization is applied here, so the same DOI can arrive in a different case from `pubmed_europepmc_search` and `pubmed_europepmc_fetch` (NCBI `10.1056/NEJMoa2212948`, Europe PMC `10.1056/nejmoa2212948`) — a byte-for-byte comparison across the two reports a false mismatch.",
      ),
    pmcId: z.string().optional().describe('PMC ID'),
    pubmedUrl: z.string().optional().describe('PubMed article URL'),
    pmcUrl: z.string().optional().describe('PMC full text URL'),
    publicationTypes: z.array(z.string()).optional().describe('Publication types'),
    commentsCorrections: z
      .array(CommentsCorrectionSchema)
      .optional()
      .describe(
        "Records NCBI links to this article — for example retraction notices, errata, expressions of concern, comments, and updates — from `CommentsCorrectionsList`, in NCBI's order and uncapped. `Cites` entries are excluded: they list a bibliography, which `pubmed_find_related` covers with its `references` relationship. Read this alongside `publicationTypes`, not in place of it: that field describes the record itself, and a corrected or questioned article often carries no matching type. Absent when NCBI links nothing other than `Cites` entries, and never set on `book-chapter` or `book` records.",
      ),
    keywords: z.array(z.string()).optional().describe('Keywords'),
    meshTerms: z.array(MeshTermSchema).optional().describe('MeSH terms'),
    supplementaryConcepts: z
      .array(SupplementaryConceptSchema)
      .optional()
      .describe(
        'Supplementary MeSH concepts the record is indexed with, such as diseases, protocols, and organisms, in PubMed\'s order. None is a MeSH heading, so `meshTerms` does not list them; one that is a substance is in `chemicals` instead. To find the records indexed with a concept, search `pubmed_search_articles` for `"<name>"[nm]`: no `[mh]` clause matches one. Returned with `meshTerms` under `includeMesh`. Absent when the record lists none, and never set on `book-chapter` or `book` records.',
      ),
    chemicals: z
      .array(ChemicalSchema)
      .optional()
      .describe(
        'Substances the record is indexed for, from NCBI\'s `ChemicalList`, in NCBI\'s order. A drug indexed as a supplementary concept can appear here and nowhere in `meshTerms` (PMID 31535829 lists dapagliflozin, `C529054`, which none of its MeSH terms names). To find the records listing a substance, search `pubmed_search_articles` for `"<name>"[nm]`; a `C` UI is a supplementary concept, which no `[mh]` clause matches. Returned with `meshTerms` under `includeMesh`. Absent when the record lists none, and never set on `book-chapter` or `book` records.',
      ),
    grantList: z.array(GrantSchema).optional().describe('Grant information'),
    dataBanks: z
      .array(DataBankSchema)
      .optional()
      .describe(
        "Trial registrations and data deposits the record lists, from NCBI's `DataBankList`, in NCBI's order and uncapped — a ClinicalTrials.gov NCT ID, GenBank and PDB accessions, Dryad and figshare DOIs. To find other PubMed records citing an accession, search `pubmed_search_articles` for `<accession>[si]` (e.g. `NCT03951753[si]`). Most GEO deposits are not listed here; set `includeGeoSeries` to get those NCBI links. Counted with the rest of the record under `maxResponseCharacters`. Absent when the record lists none, and never set on `book-chapter` or `book` records.",
      ),
    geoSeries: z.array(GeoSeriesSchema).optional().describe(GEO_SERIES_DESCRIPTION),
    coiStatement: z
      .string()
      .optional()
      .describe(
        "The authors' conflict-of-interest statement, whole and with its line breaks, as the publisher supplied it to PubMed. It can hold other declarations too, such as ethics approval. Absent when PubMed has none, which does not mean the authors have no conflict to declare. Never set on `book-chapter` or `book` records.",
      ),
    articleDates: z
      .array(ArticleDateSchema)
      .optional()
      .describe(
        "Dates of the record itself, each named by `dateType`. On a journal article, PubMed's `ArticleDate` entries (`Electronic` — the electronic publication date). On a Bookshelf record, its own `ContributionDate` (when the chapter was contributed) and `DateRevised` (when it was last updated), distinct from the containing book's dates in `book`; `pubmed_format_citations` cites a chapter by `DateRevised` when present, otherwise `ContributionDate`. Absent when NCBI supplies none.",
      ),
  })
  .describe('Parsed PubMed article');

const DeferredSchema = z
  .object({
    maxResponseCharacters: z
      .number()
      .describe('The `maxResponseCharacters` ceiling this response was budgeted against'),
    returnedCharacters: z
      .number()
      .describe('Serialized characters the returned article records account for'),
    deferredCount: z
      .number()
      .describe('Articles that resolved but were withheld to stay under the ceiling'),
    ids: z
      .array(z.string())
      .describe(
        'PMIDs of the deferred articles, in response order. Re-call `pubmed_fetch_articles` with these as `pmids` and the same other inputs to retrieve them. Never contains a PMID from `unavailablePmids`.',
      ),
    nextDeferredCharacters: z
      .number()
      .describe(
        'Serialized size of the next deferred article — the first entry in `ids`, where the response stopped — and the continuation ceiling: re-calling with the deferred PMIDs needs `maxResponseCharacters` ≥ this to return anything, and a smaller article further down `ids` cannot be reached until this one fits. Repeating this same call needs `maxResponseCharacters` ≥ `returnedCharacters` + this to return this article as well.',
      ),
  })
  .describe(
    'Continuation state for articles the whole-response budget withheld. Present only when `maxResponseCharacters` deferred at least one article.',
  );

/** Where a PMC ID or DOI sent to this tool goes instead — the `pmids` and `idType` rejections both end with it. */
const OTHER_ID_ROUTE =
  'Convert PMC IDs and DOIs to PMIDs with pubmed_convert_ids, or pass them to pubmed_fetch_fulltext as pmcids or dois.';

/** PMIDs one `pubmed_fetch_articles` call accepts. */
export const FETCH_ARTICLES_MAX_PMIDS = 200;

export const fetchArticlesTool = tool('pubmed_fetch_articles', {
  description:
    'Fetch full article metadata by PubMed IDs. Returns detailed article information including the abstract, other-language abstracts and plain-language summaries, authors, journal, language and original-language title, MeSH terms, supplementary concepts, and indexed substances, MEDLINE indexing status and method, publication status (ahead of print or published), linked retraction, erratum, and comment notices, databank accessions such as trial registration IDs, and the conflict-of-interest statement; grants, the members of a collective author, and the GEO series NCBI links to an article are opt-in (`includeGrants`, `includeInvestigators`, `includeGeoSeries`). Set `maxResponseCharacters` to bound the whole response: articles past the ceiling are deferred whole and listed in `deferred.ids` for a follow-up call.',
  annotations: { readOnlyHint: true, openWorldHint: true },
  _meta: conceptMeta([SCHEMA_SCHOLARLY_ARTICLE, EDAM_DATA_RETRIEVAL, EDAM_PUBMED_ID]),
  sourceUrl:
    'https://github.com/cyanheads/pubmed-mcp-server/blob/main/src/mcp-server/tools/definitions/fetch-articles.tool.ts',

  errors: [
    ...NCBI_SERVICE_ERRORS,
    {
      reason: 'invalid_efetch_response',
      code: JsonRpcErrorCode.SerializationError,
      when: 'NCBI EFetch returned a payload missing the PubmedArticleSet wrapper.',
      recovery:
        'Retry once; if it persists, NCBI returned malformed data — try fewer PMIDs at once.',
    },
  ] as const,

  // Never advertised; rewritten to the canonical key before the schema parses. (#156)
  inputAliases: { ids: 'pmids' },

  input: z.object({
    pmids: z
      .array(pmidInputSchema(OTHER_ID_ROUTE))
      .min(1)
      .max(FETCH_ARTICLES_MAX_PMIDS)
      .describe('PubMed IDs to fetch'),
    // Accepted for the `pubmed_convert_ids` call shape and never read: "pmid"
    // states what `pmids` already holds. (#243)
    idType: z
      .literal('pmid', {
        error: `pubmed_fetch_articles takes PMIDs only, so idType accepts only "pmid". ${OTHER_ID_ROUTE}`,
      })
      .optional()
      .describe(
        'Optional. Only "pmid" is accepted: this tool takes PubMed IDs. Convert PMC IDs and DOIs with `pubmed_convert_ids` first, or pass them to `pubmed_fetch_fulltext`.',
      ),
    includeMesh: z
      .boolean()
      .default(true)
      .describe(
        "Include the record's indexing: `meshTerms`, `supplementaryConcepts`, and its substance list, `chemicals`",
      ),
    includeGrants: z.boolean().default(false).describe('Include grant information'),
    includeInvestigators: z
      .boolean()
      .default(false)
      .describe(
        'Include `investigators`: the members NCBI lists for a collective author such as "TGU Investigators". Off by default because the list is unbounded: consortium trials name thousands, at about 60 characters of JSON each — PMID 33933206 lists 6,349, adding about 372,000 characters to its record. Under `maxResponseCharacters` they count toward the size of their article, which is deferred whole when it no longer fits.',
      ),
    includeGeoSeries: z.boolean().default(false).describe(INCLUDE_GEO_SERIES_DESCRIPTION),
    maxResponseCharacters: z
      .number()
      .int()
      .min(1)
      .optional()
      .describe(
        'Opt-in ceiling for the whole response, in characters. Each article is measured as the JSON record it is returned as — title, abstracts, authors, journal, MeSH terms, grants, identifiers, every field it carries. Articles are kept in response order until the next one would cross the ceiling; that article and the rest are deferred whole (never partially populated) and listed in `deferred.ids`. Response envelope fields — counts, `unavailablePmids`, `deferred` itself — are not counted. Omit to return every resolved article.',
      ),
  }),

  output: z.object({
    articles: z.array(FetchedArticleSchema).describe('Parsed articles'),
    totalReturned: z
      .number()
      .describe(
        'Number of articles in this response. Under a `maxResponseCharacters` budget this counts the kept articles only; `deferred.deferredCount` covers the rest.',
      ),
    unavailablePmids: z
      .array(z.string())
      .optional()
      .describe(
        'PMIDs PubMed returned no record for. That is all this reports: PubMed omits an unknown PMID silently, with no error and no reason, so the absence says nothing about whether the PMID exists. Reported in full regardless of where a `maxResponseCharacters` cutoff lands — these are misses, not deferrals. Use `pubmed_search_articles` to find PMIDs that do resolve.',
      ),
    deferred: DeferredSchema.optional(),
  }),

  // Guidance for three cases — no articles returned at all, articles the
  // whole-response budget deferred (#99), and a GEO lookup that did not answer in
  // full (#384). Agent-facing context surfaced via ctx.enrich to both
  // structuredContent and content[]; absent on a plain success.
  enrichment: {
    notice: z
      .string()
      .optional()
      .describe(
        'Optional guidance when no articles were returned — points to discovery tools — when `maxResponseCharacters` deferred articles, naming how to retrieve them, or when `includeGeoSeries` was set and NCBI did not answer for every series, naming why. Absent when the call has none of these to report.',
      ),
    truncated: z
      .boolean()
      .optional()
      .describe(
        'True when `maxResponseCharacters` withheld at least one resolved article. Absent when the response carries every article that resolved. The continuation state is in `deferred`.',
      ),
  },

  async handler(input, ctx) {
    const deadline = startCallDeadline();
    ctx.log.info('Executing pubmed_fetch', { pmidCount: input.pmids.length });

    // NCBI reads `00000001` as PMID 1 and answers with `<PMID>1</PMID>`, so the
    // request and the unavailability diff below both use the canonical form;
    // `unavailablePmids` still reports the caller's own spelling. (#161)
    const requested = [...new Set(input.pmids.map(normalizePmid))];

    const xmlData = await getNcbiService().eFetch(
      { db: 'pubmed', id: requested.join(','), retmode: 'xml' },
      { retmode: 'xml', usePost: requested.length >= 100, signal: ctx.signal, deadline },
    );

    if (!xmlData || !('PubmedArticleSet' in xmlData)) {
      throw ctx.fail(
        'invalid_efetch_response',
        'Invalid EFetch response from NCBI: missing PubmedArticleSet',
        { requestedPmids: input.pmids.length },
      );
    }

    // Reads both members of the set. Taking `PubmedArticleSet.PubmedArticle`
    // alone discards every NCBI Bookshelf record, whose PMIDs then surface as
    // unavailable even though PubMed returned them. (#114)
    const records = parseArticleSet(xmlData.PubmedArticleSet, {
      includeMesh: input.includeMesh,
      includeGrants: input.includeGrants,
      includeInvestigators: input.includeInvestigators,
    }).map((parsed) => ({
      ...parsed,
      pubmedUrl: `https://pubmed.ncbi.nlm.nih.gov/${parsed.pmid}/`,
      ...(parsed.pmcId && {
        pmcUrl: pmcArticleUrl(parsed.pmcId),
      }),
    }));

    // Attached before the budget below measures the records, which count it. A
    // Bookshelf record is never asked about, so it never carries the field. (#384)
    const geoPmids = input.includeGeoSeries
      ? records.filter((a) => a.recordType === 'journal-article' && a.pmid).map((a) => a.pmid)
      : [];
    const geo = geoPmids.length > 0 ? await findGeoSeries(geoPmids, ctx, deadline) : undefined;
    const articles = records.map((record) => {
      const geoSeries = geo?.byPmid.get(record.pmid);
      return geoSeries ? { ...record, geoSeries } : record;
    });

    const returnedPmids = new Set(articles.map((a) => a.pmid).filter(Boolean));
    const unavailable = input.pmids.filter((id) => !returnedPmids.has(normalizePmid(id)));

    // Whole-response budget: fill with complete records in response order and
    // hand the remainder back as PMIDs the caller can re-submit. Without
    // `maxResponseCharacters` nothing is measured and the response is exactly
    // what it was before the budget existed. (#99)
    const ceiling = input.maxResponseCharacters;
    const fit = ceiling === undefined ? undefined : fitWholeItems(articles, ceiling);
    const returned = fit?.kept ?? articles;
    const nextDeferredCharacters = fit?.nextDeferredCharacters;
    // A record whose PMID never parsed is already reported in `unavailablePmids`
    // and is not something a caller can re-request, so it is not deferrable —
    // the count is the list's length so the two can never disagree.
    const deferredIds = (fit?.deferred ?? []).map((a) => a.pmid).filter((id) => id.length > 0);
    const deferred =
      ceiling !== undefined && fit && nextDeferredCharacters !== undefined
        ? {
            maxResponseCharacters: ceiling,
            returnedCharacters: fit.keptCharacters,
            deferredCount: deferredIds.length,
            ids: deferredIds,
            nextDeferredCharacters,
          }
        : undefined;

    ctx.log.info('pubmed_fetch completed', {
      requested: input.pmids.length,
      returned: returned.length,
      ...(deferred && { deferred: deferred.deferredCount }),
    });
    // `ctx.enrich.notice` keeps only its last call, so every notice goes out joined.
    const notices: string[] = [];
    // Keyed on what resolved, not on what the budget kept: a batch emptied by a
    // small ceiling is a budget outcome, not a batch of invalid PMIDs.
    if (articles.length === 0) {
      notices.push(
        'No articles were returned: PubMed matched no record to any of these PMIDs. It omits a PMID it does not recognize silently, without an error or a reason, so nothing more than that is known here. Try pubmed_search_articles to discover PMIDs that resolve.',
      );
    }
    if (deferred) {
      ctx.enrich({ truncated: true });
      notices.push(
        buildDeferralNotice(deferred, {
          noun: 'article',
          ids: deferred.ids.join(', '),
          recall: 'pubmed_fetch_articles with those PMIDs',
        }),
      );
    }
    if (geo?.notice) notices.push(geo.notice);
    if (notices.length > 0) ctx.enrich.notice(notices.join(' '));
    return {
      articles: returned,
      totalReturned: returned.length,
      ...(unavailable.length > 0 && { unavailablePmids: unavailable }),
      ...(deferred && { deferred }),
    };
  },

  format: (result) => {
    const lines = [`## PubMed Articles`, `**Articles Returned:** ${result.totalReturned}`];
    if (result.unavailablePmids?.length) {
      lines.push(`**Unavailable PMIDs:** ${result.unavailablePmids.join(', ')}`);
    }
    if (result.deferred) {
      const d = result.deferred;
      lines.push(
        `**Deferred by the response budget:** ${d.deferredCount} article(s) — ${d.returnedCharacters} of ${d.maxResponseCharacters} budgeted characters returned; next deferred article ${d.nextDeferredCharacters} characters`,
        `Re-call \`pubmed_fetch_articles\` with these PMIDs: ${d.ids.join(', ')}`,
      );
    }
    for (const a of result.articles) {
      // Render-time only — `structuredContent.articles[].title` keeps the
      // plain-text value the NCBI parser produced. (#102)
      lines.push(`\n### ${escapeMarkdownInline(a.title ?? a.pmid ?? 'Unknown')}`);
      // The heading of a record in another language is NLM's translation, and the
      // original sits directly under it (#295), unless NLM has no translation and
      // the heading is the original already. (#365)
      if (a.vernacularTitle && a.vernacularTitle !== a.title) {
        lines.push(`**Original Title:** ${escapeMarkdownInParagraph(a.vernacularTitle)}`);
      }

      // A retraction or correction qualifies everything below it, so it leads,
      // ahead of name lists that grow with the record. The full list further
      // down keeps NCBI's order and repeats these entries. (#237)
      const notices = noticeLinks(a.commentsCorrections);
      if (notices.length > 0) lines.push('', ...noticeLines(notices));

      if (a.authors?.length) {
        lines.push(`\n**Authors (${a.authors.length}):**`);
        for (const au of a.authors) {
          lines.push(`- ${formatAuthor(au)}`);
        }
      }

      if (a.investigators?.length) {
        lines.push(`\n**Investigators (${a.investigators.length}):**`);
        for (const inv of a.investigators) {
          lines.push(`- ${formatAuthor(inv)}`);
        }
      }

      if (a.affiliations?.length) {
        lines.push(`\n**Affiliations:**`);
        for (const [i, aff] of a.affiliations.entries()) {
          lines.push(`- [${i}] ${escapeMarkdownInline(aff)}`);
        }
      }

      // Every upstream value below is escaped on its own; the brackets, bold
      // and separators around them are this server's. (#255) The journal,
      // book and identifier lines run together into paragraphs, so each value
      // takes the paragraph escape. (#261)
      const ji = a.journalInfo;
      if (ji) {
        const parts: string[] = [];
        const title = ji.title ? escapeMarkdownInParagraph(ji.title) : undefined;
        if (title) parts.push(title);
        if (ji.isoAbbreviation && ji.isoAbbreviation !== ji.title) {
          const iso = escapeMarkdownInParagraph(ji.isoAbbreviation);
          parts.push(title ? `(${iso})` : iso);
        }
        const pubDateStr = formatPublicationDate(ji.publicationDate);
        if (pubDateStr) parts.push(escapeMarkdownInParagraph(pubDateStr));
        // Some journals number issues without volumes. (#366)
        const volume = ji.volume ? `**${escapeMarkdownInParagraph(ji.volume)}**` : '';
        const issue = ji.issue ? `(${escapeMarkdownInParagraph(ji.issue)})` : '';
        if (volume || issue) parts.push(`${volume}${issue}`);
        if (ji.pages) parts.push(escapeMarkdownInParagraph(ji.pages));
        if (ji.elocationId) {
          const elocationId = escapeMarkdownInParagraph(ji.elocationId);
          parts.push(
            ji.elocationIdType
              ? `${escapeMarkdownInParagraph(ji.elocationIdType)}: ${elocationId}`
              : elocationId,
          );
        }
        if (ji.issn) parts.push(`ISSN ${escapeMarkdownInParagraph(ji.issn)}`);
        if (ji.eIssn) parts.push(`eISSN ${escapeMarkdownInParagraph(ji.eIssn)}`);
        if (parts.length) lines.push(`\n**Journal:** ${parts.join(', ')}`);
      }

      // Venue block for a Bookshelf record. `journalInfo` is never set on one,
      // so a book would otherwise render as a bare title with no publisher,
      // date or permalink — the fields a citation actually needs. (#114)
      const bk = a.book;
      if (bk) {
        const bookLines: string[] = [];
        // On a whole-book record the heading above already is the book title;
        // the medium marker then stands alone rather than repeating it.
        const medium = bk.medium ? escapeMarkdownInParagraph(bk.medium) : undefined;
        if (a.recordType !== 'book' && bk.title) {
          const bookTitle = escapeMarkdownInParagraph(bk.title);
          bookLines.push(`**Book:** ${medium ? `${bookTitle} [${medium}]` : bookTitle}`);
        } else if (medium) {
          bookLines.push(`**Medium:** ${medium}`);
        }
        if (bk.editors?.length) {
          bookLines.push('', `**Editors (${bk.editors.length}):**`);
          for (const ed of bk.editors) {
            bookLines.push(`- ${formatAuthor(ed)}`);
          }
        }
        if (bk.publisher) {
          bookLines.push(`**Publisher:** ${escapeMarkdownInParagraph(bk.publisher)}`);
        }
        if (bk.publisherLocation) {
          bookLines.push(
            `**Publisher Location:** ${escapeMarkdownInParagraph(bk.publisherLocation)}`,
          );
        }
        // A book published over several years carries a closed range
        // (GeneReviews 1993–2026), one still being updated an open one
        // (Endotext 2000–); otherwise the single publication year. A publication
        // year that differs from the range's start is kept beside it. (#189)
        const range =
          bk.beginningDate && bk.beginningDate !== bk.endingDate
            ? `${bk.beginningDate}–${bk.endingDate ?? ''}`
            : undefined;
        const bookDate =
          range && bk.pubDate && bk.pubDate !== bk.beginningDate
            ? `${bk.pubDate} (${range})`
            : (range ?? bk.pubDate ?? bk.beginningDate ?? bk.endingDate);
        if (bookDate) bookLines.push(`**Published:** ${escapeMarkdownInParagraph(bookDate)}`);
        if (bk.edition) bookLines.push(`**Edition:** ${escapeMarkdownInParagraph(bk.edition)}`);
        if (bk.collectionTitle) {
          bookLines.push(`**Collection:** ${escapeMarkdownInParagraph(bk.collectionTitle)}`);
        }
        if (bk.isbns?.length)
          bookLines.push(`**ISBN:** ${escapeMarkdownInParagraph(bk.isbns.join(', '))}`);
        if (bk.doi) bookLines.push(`**Book DOI:** ${escapeMarkdownInParagraph(bk.doi)}`);
        if (bk.accession) {
          const bookshelfUrl = `https://www.ncbi.nlm.nih.gov/books/${bk.accession}/`;
          bookLines.push(`**Bookshelf:** ${markdownAutolink(bookshelfUrl)}`);
        }
        if (bookLines.length > 0) lines.push('', ...bookLines);
      }

      // The record's processing state shares its line: each upstream value is
      // its own segment, present only when NCBI supplied it. (#327)
      const recordState = [`**Record Type:** ${a.recordType}`];
      if (a.indexingStatus) {
        recordState.push(`**Indexing Status:** ${escapeMarkdownInParagraph(a.indexingStatus)}`);
      }
      if (a.indexingMethod) {
        recordState.push(`**Indexing Method:** ${escapeMarkdownInParagraph(a.indexingMethod)}`);
      }
      if (a.publicationStatus) {
        recordState.push(
          `**Publication Status:** ${escapeMarkdownInParagraph(a.publicationStatus)}`,
        );
      }
      lines.push(recordState.join(' · '));
      if (a.publicationTypes?.length) {
        lines.push(`**Type:** ${escapeMarkdownInParagraph(a.publicationTypes.join(', '))}`);
      }
      if (a.languages?.length) {
        lines.push(`**Language:** ${escapeMarkdownInParagraph(a.languages.join(', '))}`);
      }
      if (a.pmid) lines.push(`**PMID:** ${a.pmid}`);
      if (a.doi) lines.push(`**DOI:** ${escapeMarkdownInParagraph(a.doi)}`);
      if (a.pmcId) lines.push(`**PMCID:** ${a.pmcId}`);
      if (a.pubmedUrl) lines.push(`**PubMed:** ${markdownAutolink(a.pubmedUrl)}`);
      if (a.pmcUrl) lines.push(`**PMC:** ${markdownAutolink(a.pmcUrl)}`);

      if (a.articleDates?.length) {
        lines.push(
          `**Article Dates:** ${escapeMarkdownInParagraph(a.articleDates.map(formatArticleDate).join('; '))}`,
        );
      }

      // Ahead of the abstract, where PubMed itself shows "Retraction in" and
      // "Erratum in": a notice qualifies how the rest of the record is read.
      if (a.commentsCorrections?.length) {
        lines.push(`\n#### Comments and Corrections (${a.commentsCorrections.length})`);
        if (a.commentsCorrections.some((cc) => cc.pmid)) {
          lines.push('Fetch a linked record by its PMID with `pubmed_fetch_articles`.');
        }
        for (const cc of a.commentsCorrections) {
          const pmid = cc.pmid ? ` — PMID ${cc.pmid}` : '';
          const note = cc.note ? ` — Note: ${escapeMarkdownInParagraph(cc.note)}` : '';
          lines.push(
            `- **${escapeMarkdownInParagraph(cc.refType)}:** ${escapeMarkdownInParagraph(cc.refSource)}${pmid}${note}`,
          );
        }
      }

      // The abstract is NCBI's plain text — labelled sections joined by blank
      // lines, no Markdown structure of its own — so every line of it is prose
      // and a `#`, `>` or `- ` opening one is escaped with the rest. (#255)
      if (a.abstractText) {
        lines.push(`\n#### Abstract\n${escapeMarkdownBlock(a.abstractText, 'plain')}`);
      }
      for (const other of a.otherAbstracts ?? []) {
        const kind = other.language ? `${other.type}, ${other.language}` : other.type;
        lines.push(
          `\n#### Other Abstract (${escapeMarkdownInline(kind)})\n${escapeMarkdownBlock(other.text, 'plain')}`,
        );
      }
      if (a.keywords?.length) {
        lines.push(`\n**Keywords:** ${escapeMarkdownInline(a.keywords.join(', '))}`);
      }
      if (a.meshTerms?.length) {
        lines.push(`\n#### MeSH Terms`);
        for (const m of a.meshTerms) {
          // The descriptor opens the list item, so its line start is escaped too;
          // it shares the item with its qualifiers. (#261)
          const descriptorName =
            m.descriptorName &&
            escapeMarkdownLineStart(escapeMarkdownInParagraph(m.descriptorName));
          const descriptor = m.descriptorUi
            ? `${descriptorName} [${m.descriptorUi}]`
            : descriptorName;
          const major = m.isMajorTopic ? ' (major)' : '';
          const qualifiers = m.qualifiers?.length
            ? ` (${m.qualifiers
                .map((q) => {
                  const qualifierName = escapeMarkdownInParagraph(q.qualifierName);
                  const name = q.qualifierUi
                    ? `${qualifierName} [${q.qualifierUi}]`
                    : qualifierName;
                  return `${name}${q.isMajorTopic ? ' (major)' : ''}`;
                })
                .join(', ')})`
            : '';
          lines.push(`- ${descriptor}${major}${qualifiers}`);
        }
      }
      if (a.supplementaryConcepts?.length) {
        lines.push(
          `\n#### Supplementary Concepts`,
          'Find other records listing a concept with `pubmed_search_articles` for `"<name>"[nm]`.',
        );
        for (const c of a.supplementaryConcepts) {
          const name = escapeMarkdownLineStart(escapeMarkdownInParagraph(c.name));
          lines.push(
            `- ${name} [${escapeMarkdownInParagraph(c.ui)}] — Type: ${escapeMarkdownInParagraph(c.type)}`,
          );
        }
      }
      if (a.chemicals?.length) {
        lines.push(
          `\n#### Substances`,
          'Find other records listing a substance with `pubmed_search_articles` for `"<name>"[nm]`.',
        );
        for (const c of a.chemicals) {
          // The name opens the list item, so its line start is escaped too.
          const name = escapeMarkdownLineStart(escapeMarkdownInParagraph(c.name));
          const registry = c.registryNumber
            ? ` — Registry Number: ${escapeMarkdownInParagraph(c.registryNumber)}`
            : '';
          lines.push(`- ${name} [${escapeMarkdownInParagraph(c.ui)}]${registry}`);
        }
      }
      if (a.grantList?.length) {
        lines.push(`\n#### Grants`);
        for (const g of a.grantList) {
          // The acronym names the funder, never the grant: without a GrantID it
          // follows the agency instead of taking the ID's slot. (#214)
          const grantId = g.grantId && g.acronym ? `${g.grantId} (${g.acronym})` : g.grantId;
          const agency =
            !g.grantId && g.acronym
              ? [g.agency, `(${g.acronym})`].filter(Boolean).join(' ')
              : g.agency;
          const parts = [grantId, agency, g.country].filter((part): part is string => !!part);
          // The item is this one line and holds only these values and the
          // server's ` — ` and `(…)`, which carry no delimiter, so pairing is
          // judged across it whole: a lone `_` in `(WT_)` pairs with nothing. (#261)
          lines.push(`- ${escapeMarkdownLineStart(escapeMarkdownInline(parts.join(' — ')))}`);
        }
      }
      if (a.dataBanks?.length) {
        lines.push(
          `\n#### Data Banks`,
          'Find other records citing an accession with `pubmed_search_articles` for `<accession>[si]`.',
        );
        for (const bank of a.dataBanks) {
          const name = escapeMarkdownInParagraph(bank.name);
          lines.push(
            bank.accessionNumbers?.length
              ? `- **${name}:** ${bank.accessionNumbers.map(escapeMarkdownInParagraph).join(', ')}`
              : `- **${name}**`,
          );
        }
      }
      if (a.geoSeries) lines.push(...geoSeriesLines(a.geoSeries));
      if (a.coiStatement) {
        lines.push(
          `\n#### Conflict of Interest Statement\n${escapeMarkdownBlock(a.coiStatement, 'plain')}`,
        );
      }
    }
    return [{ type: 'text', text: lines.join('\n') }];
  },
});

type FormattedAuthor = {
  collectiveName?: string | undefined;
  lastName?: string | undefined;
  firstName?: string | undefined;
  initials?: string | undefined;
  suffix?: string | undefined;
  affiliationIndices?: number[] | undefined;
  orcid?: string | undefined;
};

/**
 * One author, investigator or editor line. The name — collective name, given
 * and family names, suffix, initials — is escaped as one string so a delimiter
 * in one part pairs with its partner in another the way it would on the
 * rendered line, and at its line start, since it opens the list item; the
 * `[aff …]` reference is this server's and stays raw. (#255)
 */
function formatAuthor(au: FormattedAuthor): string {
  const nameParts: string[] = [];
  if (au.collectiveName) nameParts.push(`${au.collectiveName} (collective)`);

  const name = [au.firstName, au.lastName].filter(Boolean).join(' ');
  if (name) nameParts.push(name);
  else if (au.initials) nameParts.push(au.initials);
  if (au.suffix) nameParts.push(au.suffix);
  if (au.initials && name) nameParts.push(`(${au.initials})`);

  const parts = nameParts.length > 0 ? [escapeMarkdownListItem(nameParts.join(' '))] : [];
  if (au.affiliationIndices?.length) {
    parts.push(`[aff ${au.affiliationIndices.join(',')}]`);
  }
  if (au.orcid) parts.push(`· ORCID ${escapeMarkdownInParagraph(au.orcid)}`);
  return parts.join(' ') || 'Unknown';
}

type FormattedPubDate = {
  year?: string | undefined;
  month?: string | undefined;
  day?: string | undefined;
  season?: string | undefined;
  medlineDate?: string | undefined;
};

/**
 * `2026 Dec 12`, or `1994 Jul-Aug`: `season` stands where a month and day would.
 * A `medlineDate` already holds the year read from it, so `1994 Jul-Aug` prints the
 * same from either element, and a date it does not hold follows in parentheses.
 */
function formatPublicationDate(pd: FormattedPubDate | undefined): string | undefined {
  if (!pd) return;
  const date = [pd.year, pd.season, pd.month, pd.day].filter(Boolean).join(' ');
  if (!pd.medlineDate) return date || undefined;
  return pd.medlineDate.includes(date) ? pd.medlineDate : `${pd.medlineDate} (${date})`;
}

type FormattedArticleDate = {
  dateType?: string | undefined;
  year?: string | undefined;
  month?: string | undefined;
  day?: string | undefined;
};

/**
 * `ContributionDate 2025-07-03`. A one-digit month or day is zero-padded for
 * display only — the parser reads `<Month>07</Month>` as 7, and Bookshelf writes
 * `<Month>7</Month>` outright — so structuredContent keeps the value as parsed.
 */
function formatArticleDate(ad: FormattedArticleDate): string {
  const pad = (part?: string) =>
    part?.length === 1 && part >= '0' && part <= '9' ? `0${part}` : part;
  const datePart = [ad.year, pad(ad.month), pad(ad.day)].filter(Boolean).join('-');
  return ad.dateType ? `${ad.dateType} ${datePart}` : datePart;
}
