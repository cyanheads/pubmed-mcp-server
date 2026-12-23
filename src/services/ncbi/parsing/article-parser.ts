/**
 * @fileoverview Helper functions for parsing detailed PubMed Article XML structures,
 * typically from EFetch results.
 * @module src/services/ncbi/parsing/article-parser
 */

import type {
  ParsedArticle,
  ParsedArticleAuthor,
  ParsedArticleDate,
  ParsedBookEditor,
  ParsedBookInfo,
  ParsedChemical,
  ParsedCommentsCorrection,
  ParsedDataBank,
  ParsedGrant,
  ParsedInvestigator,
  ParsedJournalInfo,
  ParsedMeshQualifier,
  ParsedMeshTerm,
  ParsedOtherAbstract,
  ParsedSupplementaryConcept,
  ParseFullArticleOptions,
  XmlAbstractText,
  XmlArticle,
  XmlArticleDate,
  XmlArticleIdList,
  XmlAuthor,
  XmlAuthorList,
  XmlBookDocument,
  XmlChemicalList,
  XmlCommentsCorrectionsList,
  XmlDataBankList,
  XmlGrant,
  XmlGrantList,
  XmlJournal,
  XmlKeyword,
  XmlKeywordList,
  XmlMedlineCitation,
  XmlMeshHeading,
  XmlMeshHeadingList,
  XmlPubDate,
  XmlPublicationType,
  XmlPublicationTypeList,
  XmlPubmedArticle,
  XmlPubmedArticleSet,
  XmlPubmedBookArticle,
  XmlSupplMeshList,
} from '../types.js';
import { decodeHtmlEntities, stripEncodedMarkupTags } from './text-helpers.js';
import {
  ensureArray,
  getAttribute,
  getOptionalAttribute,
  getOptionalText,
  getText,
} from './xml-helpers.js';

/**
 * Text of a free-text element with one residual entity layer decoded. NCBI
 * double-encodes some deposits (`R&amp;amp;D`, `Parkinson&amp;apos;s`,
 * `P &amp;lt; 0.001`), so the XML parser's single decode leaves a literal
 * `&amp;D` in the text. The decode is one pass — `&amp;amp;lt;` becomes `&lt;`,
 * never `<` — and a bare `&` (`AT&T`) stays put. Titles, abstracts,
 * affiliations, keywords, and grant fields read through this: the free text in
 * which EFetch records were seen double-encoded. Names and NLM-controlled
 * values (MeSH, publication types, journal titles) read as parsed. (#74, #255)
 */
function getDecodedText(element: unknown): string {
  return decodeHtmlEntities(getText(element));
}

/**
 * Result of extracting authors with deduplicated affiliations.
 */
export interface ExtractedAuthors {
  affiliations: string[];
  authors: ParsedArticleAuthor[];
}

/**
 * An article's deduplicated affiliation list: one index per distinct text, a new
 * text appended at the end. Seeded with an existing list, it continues that
 * list's numbering, so the seed's indices never move.
 */
function affiliationIndex(seed: readonly string[] = []) {
  const list = [...seed];
  const indexOf = new Map(list.map((text, index) => [text, index]));
  return {
    list,
    /** Indices of one contributor's `AffiliationInfo` texts, in order. */
    of(infos: XmlAuthor['AffiliationInfo']): number[] {
      const indices: number[] = [];
      for (const info of ensureArray(infos)) {
        const text = getDecodedText(info?.Affiliation);
        if (!text) continue;
        let index = indexOf.get(text);
        if (index === undefined) {
          index = list.length;
          list.push(text);
          indexOf.set(text, index);
        }
        indices.push(index);
      }
      return indices;
    },
  };
}

/** The first ORCID among a contributor's `Identifier` elements (`Source="ORCID"`). */
function extractOrcid(identifiers: XmlAuthor['Identifier']): string | undefined {
  for (const id of ensureArray(identifiers)) {
    if (getAttribute(id, 'Source') === 'ORCID') {
      const value = getText(id);
      if (value) return value;
    }
  }
  return;
}

/**
 * Extracts and formats author information from XML, deduplicating affiliations.
 * Affiliations are collected into a single array; each author references them by index.
 * This avoids repeating identical institutional strings per-author (common in multi-center papers).
 * @param authorListXml - The XML AuthorList element.
 * @returns Authors and a deduplicated affiliations list.
 */
export function extractAuthors(authorListXml?: XmlAuthorList): ExtractedAuthors {
  if (!authorListXml) return { authors: [], affiliations: [] };

  const affiliations = affiliationIndex();
  const xmlAuthors = ensureArray(authorListXml.Author);
  const authors = xmlAuthors.map((auth: XmlAuthor): ParsedArticleAuthor => {
    // A collective author carries its own `AffiliationInfo` too. (#212)
    const indices = affiliations.of(auth.AffiliationInfo);
    const orcid = extractOrcid(auth.Identifier);
    const collectiveName = getText(auth.CollectiveName);
    const suffix = getOptionalText(auth.Suffix);
    return {
      ...(collectiveName
        ? { collectiveName }
        : {
            lastName: getText(auth.LastName),
            firstName: getText(auth.ForeName), // XML uses ForeName
            initials: getText(auth.Initials),
            ...(suffix && { suffix }),
          }),
      ...(indices.length > 0 && { affiliationIndices: indices }),
      ...(orcid && { orcid }),
    };
  });

  return { authors, affiliations: affiliations.list };
}

/**
 * Extracts the members of a collective author from every `InvestigatorList`,
 * flattened in upstream order and uncapped. Investigator affiliations join the
 * article's deduplicated list after the authors' entries, so an author's indices
 * never shift. A name part the record lacks is omitted, `Suffix` included.
 * (#216, #226)
 * @param investigatorListsXml - The record's `InvestigatorList` elements.
 * @param authorAffiliations - The authors' affiliations, from {@link extractAuthors}.
 * @returns The investigators, and the affiliation list extended with theirs.
 */
function extractInvestigators(
  investigatorListsXml: XmlMedlineCitation['InvestigatorList'],
  authorAffiliations: readonly string[],
): { affiliations: string[]; investigators: ParsedInvestigator[] } {
  const affiliations = affiliationIndex(authorAffiliations);
  const investigators = ensureArray(investigatorListsXml)
    .flatMap((list) => ensureArray(list.Investigator))
    .map((inv): ParsedInvestigator => {
      const lastName = getOptionalText(inv.LastName);
      const firstName = getOptionalText(inv.ForeName);
      const initials = getOptionalText(inv.Initials);
      const suffix = getOptionalText(inv.Suffix);
      const indices = affiliations.of(inv.AffiliationInfo);
      const orcid = extractOrcid(inv.Identifier);
      return {
        ...(lastName && { lastName }),
        ...(firstName && { firstName }),
        ...(initials && { initials }),
        ...(suffix && { suffix }),
        ...(indices.length > 0 && { affiliationIndices: indices }),
        ...(orcid && { orcid }),
      };
    });
  return { investigators, affiliations: affiliations.list };
}

/**
 * Picks the electronic article locator from an Article's `ELocationID` list —
 * the publisher-assigned article number carried by journals that do not
 * paginate (`<ELocationID EIdType="pii" ValidYN="Y">2400512</ELocationID>`).
 *
 * DOI-typed entries are skipped: the DOI has its own field and its own
 * selection rules in {@link extractDoi}, and a DOI is not pagination. A locator
 * explicitly marked `ValidYN="N"` is never surfaced, and a valid one wins over
 * an entry with no `ValidYN` attribute at all.
 * @param articleXml - The XML Article element.
 * @returns The locator value and its `EIdType`, or undefined when none applies.
 */
function extractELocationId(articleXml?: XmlArticle): { value: string; type?: string } | undefined {
  const candidates = ensureArray(articleXml?.ELocationID).filter(
    (eloc) =>
      getAttribute(eloc, 'EIdType') !== 'doi' &&
      getAttribute(eloc, 'ValidYN') !== 'N' &&
      getOptionalText(eloc),
  );
  const locator = candidates.find((eloc) => getAttribute(eloc, 'ValidYN') === 'Y') ?? candidates[0];
  if (!locator) return;
  const type = getOptionalAttribute(locator, 'EIdType');
  return { value: getText(locator), ...(type && { type }) };
}

/**
 * Extracts and formats journal information from XML.
 * @param journalXml - The XML Journal element from an Article.
 * @param articleXml - The XML Article element (for Pagination and ELocationID).
 * @param medlineJournalXml - `MedlineJournalInfo`, passed only to read its `ISSNLinking`. (#253)
 * @returns Formatted journal information.
 */
export function extractJournalInfo(
  journalXml?: XmlJournal,
  articleXml?: XmlArticle,
  medlineJournalXml?: XmlMedlineCitation['MedlineJournalInfo'],
): ParsedJournalInfo | undefined {
  if (!journalXml) return;

  const pubDate = journalXml.JournalIssue?.PubDate;
  const year = getText(pubDate?.Year, getText(pubDate?.MedlineDate, '').match(/\d{4}/)?.[0]);

  // Extract ISSN, separating print and electronic
  const issnElement = journalXml.ISSN;
  const issnValue = getText(issnElement);
  const issnType = getAttribute(issnElement, 'IssnType');
  const issn = issnType === 'Electronic' ? undefined : issnValue || undefined;
  const eIssn = issnType === 'Electronic' ? issnValue || undefined : undefined;
  const issnLinking = getOptionalText(medlineJournalXml?.ISSNLinking);

  const month = getText(pubDate?.Month);
  const day = getText(pubDate?.Day);
  const season = getText(pubDate?.Season);
  const medlineDate = getText(pubDate?.MedlineDate);
  const locator = extractELocationId(articleXml);
  // A field the record does not carry is omitted, never written as "". (#137, #213)
  const title = getOptionalText(journalXml.Title);
  const isoAbbreviation = getOptionalText(journalXml.ISOAbbreviation);
  const volume = getOptionalText(journalXml.JournalIssue?.Volume);
  const issue = getOptionalText(journalXml.JournalIssue?.Issue);
  const medlinePgn = getOptionalText(articleXml?.Pagination?.MedlinePgn);
  // NCBI writes the literal `None` where a record has no pagination. (#248)
  const pages = medlinePgn === 'None' ? undefined : medlinePgn;
  const publicationDate = {
    ...(year && { year }),
    ...(month && { month }),
    ...(day && { day }),
    ...(season && { season }),
    ...(medlineDate && { medlineDate }),
  };

  return {
    ...(title && { title }),
    ...(isoAbbreviation && { isoAbbreviation }),
    ...(issn && { issn }),
    ...(eIssn && { eIssn }),
    ...(issnLinking && { issnLinking }),
    ...(volume && { volume }),
    ...(issue && { issue }),
    ...(pages && { pages }),
    ...(locator && { elocationId: locator.value }),
    ...(locator?.type && { elocationIdType: locator.type }),
    ...(Object.keys(publicationDate).length > 0 && { publicationDate }),
  };
}

/**
 * Extracts and formats MeSH terms from XML.
 * @param meshHeadingListXml - The XML MeshHeadingList element.
 * @returns An array of formatted MeSH term objects.
 */
export function extractMeshTerms(meshHeadingListXml?: XmlMeshHeadingList): ParsedMeshTerm[] {
  if (!meshHeadingListXml) return [];
  const meshHeadings = ensureArray(meshHeadingListXml.MeshHeading);
  return meshHeadings.map((mh: XmlMeshHeading) => {
    const isMajorDescriptor = getAttribute(mh.DescriptorName, 'MajorTopicYN') === 'Y';
    const isMajorRoot = getAttribute(mh, 'MajorTopicYN') === 'Y';
    const descriptorUi = getAttribute(mh.DescriptorName, 'UI');

    // Parse all qualifiers, not just the first
    const rawQualifiers = ensureArray(mh.QualifierName);
    const qualifiers: ParsedMeshQualifier[] = rawQualifiers.flatMap((q) => {
      const name = getText(q);
      if (!name) return [];
      const ui = getAttribute(q, 'UI');
      return {
        qualifierName: name,
        ...(ui && { qualifierUi: ui }),
        isMajorTopic: getAttribute(q, 'MajorTopicYN') === 'Y',
      } satisfies ParsedMeshQualifier;
    });

    const isMajorAnyQualifier = qualifiers.some((q) => q.isMajorTopic);

    return {
      descriptorName: getText(mh.DescriptorName),
      ...(descriptorUi && { descriptorUi }),
      ...(qualifiers.length > 0 && { qualifiers }),
      isMajorTopic: isMajorRoot || isMajorDescriptor || isMajorAnyQualifier,
    };
  });
}

/**
 * Extracts the substances a record is indexed for, in upstream order. A
 * substance name is NLM-controlled, so it reads as parsed, like a MeSH
 * descriptor. `registryNumber` is omitted where NCBI gives its placeholder `0`
 * and kept as written otherwise, all-digit values included — the response
 * handler leaves the element uncoerced. (#295)
 * @param chemicalListXml - The XML ChemicalList element.
 */
function extractChemicals(chemicalListXml?: XmlChemicalList): ParsedChemical[] {
  return ensureArray(chemicalListXml?.Chemical).map((chemical): ParsedChemical => {
    const registryNumber = getText(chemical.RegistryNumber);
    return {
      name: getText(chemical.NameOfSubstance),
      ui: getAttribute(chemical.NameOfSubstance, 'UI'),
      ...(registryNumber && registryNumber !== '0' && { registryNumber }),
    };
  });
}

/**
 * Extracts the record's supplementary MeSH concepts, in upstream order. The names
 * are NLM-controlled, so they read as parsed, like a MeSH descriptor. (#368)
 * @param supplMeshListXml - The XML SupplMeshList element.
 */
function extractSupplementaryConcepts(
  supplMeshListXml?: XmlSupplMeshList,
): ParsedSupplementaryConcept[] {
  return ensureArray(supplMeshListXml?.SupplMeshName).map((concept) => ({
    name: getText(concept),
    type: getAttribute(concept, 'Type'),
    ui: getAttribute(concept, 'UI'),
  }));
}

/**
 * Every `Language` of a journal article or Bookshelf record — NLM codes, in
 * upstream order. A lone code arrives as a list too: the response handler
 * declares both paths arrays. (#295)
 */
function extractLanguages(languageXml: XmlArticle['Language']): string[] {
  return ensureArray<unknown>(languageXml)
    .map((language) => getText(language))
    .filter(Boolean);
}

/**
 * Extracts and formats grant information from XML.
 * @param grantListXml - The XML GrantList element.
 * @returns An array of formatted grant objects.
 */
export function extractGrants(grantListXml?: XmlGrantList): ParsedGrant[] {
  if (!grantListXml) return [];
  const grants = ensureArray(grantListXml.Grant);
  return grants.map((g: XmlGrant): ParsedGrant => {
    // NCBI double-encodes ampersands in grant identifiers and agencies (`CSR&amp;amp;D`). (#74)
    const grantId = getDecodedText(g.GrantID);
    const acronym = getDecodedText(g.Acronym);
    const agency = getDecodedText(g.Agency);
    const country = getDecodedText(g.Country);
    return {
      ...(grantId && { grantId }),
      ...(acronym && { acronym }),
      ...(agency && { agency }),
      ...(country && { country }),
    };
  });
}

/**
 * Extracts the databanks and registries a record links to, in upstream order
 * and uncapped, each with its accessions verbatim (`NCT03951753`, an all-digit
 * OMIM `300460`, a Dryad DOI). A bank listed without accessions keeps its name. (#257)
 * @param dataBankListXml - The XML DataBankList element.
 */
function extractDataBanks(dataBankListXml?: XmlDataBankList): ParsedDataBank[] {
  return ensureArray(dataBankListXml?.DataBank).map((bank): ParsedDataBank => {
    const accessionNumbers = ensureArray(bank.AccessionNumberList?.AccessionNumber)
      .map((accession) => getText(accession))
      .filter(Boolean);
    return {
      name: getText(bank.DataBankName),
      ...(accessionNumbers.length > 0 && { accessionNumbers }),
    };
  });
}

/**
 * Extracts DOI from various possible locations in the XML.
 * Prioritizes ELocationID with ValidYN='Y', then any ELocationID, then ArticleIdList,
 * then PubmedData.ArticleIdList.
 * @param articleXml - The XML Article element.
 * @param pubmedDataArticleIdList - Optional ArticleIdList from PubmedData (sibling of MedlineCitation).
 * @returns The DOI string or undefined.
 */
export function extractDoi(
  articleXml?: XmlArticle,
  pubmedDataArticleIdList?: XmlArticleIdList,
): string | undefined {
  if (!articleXml) return;

  // Check ELocationID first
  const eLocationIDs = ensureArray(articleXml.ELocationID);
  // Prioritize valid DOI
  for (const eloc of eLocationIDs) {
    if (getAttribute(eloc, 'EIdType') === 'doi' && getAttribute(eloc, 'ValidYN') === 'Y') {
      const doi = getText(eloc);
      if (doi) return doi;
    }
  }
  // Fallback to any DOI in ELocationID
  for (const eloc of eLocationIDs) {
    if (getAttribute(eloc, 'EIdType') === 'doi') {
      const doi = getText(eloc);
      if (doi) return doi;
    }
  }

  // Check Article.ArticleIdList
  const articleIds = ensureArray(articleXml.ArticleIdList?.ArticleId);
  for (const aid of articleIds) {
    if (getAttribute(aid, 'IdType') === 'doi') {
      const doi = getText(aid);
      if (doi) return doi;
    }
  }

  // Fallback to PubmedData.ArticleIdList (common canonical DOI location)
  if (pubmedDataArticleIdList) {
    const pubmedDataIds = ensureArray(pubmedDataArticleIdList.ArticleId);
    for (const aid of pubmedDataIds) {
      if (getAttribute(aid, 'IdType') === 'doi') {
        const doi = getText(aid);
        if (doi) return doi;
      }
    }
  }

  return;
}

/**
 * Extracts PMC ID from ArticleIdList locations in the XML.
 * Searches Article.ArticleIdList and PubmedData.ArticleIdList for IdType='pmc'.
 * @param articleXml - The XML Article element.
 * @param pubmedDataArticleIdList - Optional ArticleIdList from PubmedData.
 * @returns The PMC ID string (e.g. 'PMC1234567') or undefined.
 */
export function extractPmcId(
  articleXml?: XmlArticle,
  pubmedDataArticleIdList?: XmlArticleIdList,
): string | undefined {
  // Check Article.ArticleIdList
  const articleIds = ensureArray(articleXml?.ArticleIdList?.ArticleId);
  for (const aid of articleIds) {
    if (getAttribute(aid, 'IdType') === 'pmc') {
      const val = getText(aid);
      if (val) return val;
    }
  }

  // Fallback to PubmedData.ArticleIdList
  if (pubmedDataArticleIdList) {
    const pubmedDataIds = ensureArray(pubmedDataArticleIdList.ArticleId);
    for (const aid of pubmedDataIds) {
      if (getAttribute(aid, 'IdType') === 'pmc') {
        const val = getText(aid);
        if (val) return val;
      }
    }
  }

  return;
}

/**
 * Extracts publication types from XML.
 * @param publicationTypeListXml - The XML PublicationTypeList element.
 * @returns An array of publication type strings.
 */
export function extractPublicationTypes(publicationTypeListXml?: XmlPublicationTypeList): string[] {
  if (!publicationTypeListXml) return [];
  const pubTypes = ensureArray(publicationTypeListXml.PublicationType);
  return pubTypes.map((pt: XmlPublicationType) => getText(pt)).filter(Boolean);
}

/**
 * Extracts the linked notices from `MedlineCitation/CommentsCorrectionsList` —
 * retractions, errata, expressions of concern, comments, updates — in upstream
 * order. `Cites` entries are dropped: they list a bibliography rather than a
 * linked record, which NLM now carries in `PubmedData/ReferenceList`. (#178)
 *
 * `RefSource` and `Note` reach this function as the text NCBI wrote: the response
 * handler exempts both from numeric coercion, which would otherwise reduce `007` to
 * `7`. A `PMID` is still coerced, and `getText` turns it back into a string — PMIDs
 * carry no leading zeros, so none is lost.
 * @param commentsCorrectionsListXml - The XML CommentsCorrectionsList element.
 * @returns The linked notices; empty when the record carries none.
 */
export function extractCommentsCorrections(
  commentsCorrectionsListXml?: XmlCommentsCorrectionsList,
): ParsedCommentsCorrection[] {
  return ensureArray(commentsCorrectionsListXml?.CommentsCorrections)
    .filter((entry) => getAttribute(entry, 'RefType') !== 'Cites')
    .map((entry) => {
      const pmid = getOptionalText(entry.PMID);
      const note = getOptionalText(entry.Note);
      return {
        refType: getAttribute(entry, 'RefType'),
        refSource: getText(entry.RefSource),
        ...(pmid && { pmid }),
        ...(note && { note }),
      };
    });
}

/**
 * Extracts keywords from XML. Handles single or multiple KeywordList elements.
 * @param keywordListsXml - The XML KeywordList element or an array of them.
 * @returns An array of keyword strings.
 */
export function extractKeywords(keywordListsXml?: XmlKeywordList[] | XmlKeywordList): string[] {
  if (!keywordListsXml) return [];
  const lists = ensureArray(keywordListsXml);
  const allKeywords: string[] = [];
  for (const list of lists) {
    for (const kw of ensureArray(list.Keyword) as XmlKeyword[]) {
      const keywordText = getDecodedText(kw);
      if (keywordText) {
        allKeywords.push(keywordText);
      }
    }
  }
  return allKeywords;
}

/**
 * Extracts abstract text from XML. Handles structured abstracts by concatenating sections.
 * If AbstractText is an array, joins them. If it's a single object/string, uses it directly.
 * Prefixes with Label if present.
 * @param abstractXml - The XML Abstract element from an Article, or one OtherAbstract.
 * @returns The abstract text string, or undefined if not found or empty.
 */
export function extractAbstractText(abstractXml?: XmlArticle['Abstract']): string | undefined {
  if (!abstractXml?.AbstractText) return;

  const abstractTexts = ensureArray(abstractXml.AbstractText);
  if (abstractTexts.length === 0) return;

  const processedTexts = abstractTexts
    .map((at: XmlAbstractText | string) => {
      // AbstractText can be string directly or object. A tag NCBI double-encoded
      // (`&amp;lt;b&amp;gt;Aim:`) reaches here as `&lt;b&gt;`: it is markup, and
      // is stripped before the decode below would turn it into `<b>` text. (#262)
      if (typeof at === 'string') {
        return stripEncodedMarkupTags(at);
      }
      // If it's an object, it should have #text or Label
      const sectionText = stripEncodedMarkupTags(getText(at)); // Handles at['#text']
      const label = getAttribute(at, 'Label');
      if (label && sectionText) {
        return `${label.trim()}: ${sectionText.trim()}`;
      }
      return sectionText.trim();
    })
    .filter(Boolean); // Remove any empty strings resulting from empty sections

  if (processedTexts.length === 0) return;

  // Join sections with a blank line; no entity can span the join, so one decode covers every section.
  return decodeHtmlEntities(processedTexts.join('\n\n').trim()) || undefined;
}

/**
 * Extracts the abstracts PubMed keeps apart from the main one, in upstream order,
 * each read as {@link extractAbstractText} reads `Abstract`. An entry with no text
 * is left out, as an empty `Abstract` is. (#367)
 * @param otherAbstractXml - The record's `OtherAbstract` elements.
 */
function extractOtherAbstracts(
  otherAbstractXml: XmlMedlineCitation['OtherAbstract'],
): ParsedOtherAbstract[] {
  return ensureArray(otherAbstractXml).flatMap((other): ParsedOtherAbstract[] => {
    const text = extractAbstractText(other);
    if (text === undefined) return [];
    const language = getOptionalAttribute(other, 'Language');
    return [{ type: getAttribute(other, 'Type'), ...(language && { language }), text }];
  });
}

/**
 * Extracts the authors' conflict-of-interest statement, its line breaks kept.
 * NCBI double-encodes some (`Affairs&amp;apos;`, `&amp;lt;i&amp;gt;eLife`), so an
 * encoded tag is stripped before the one residual decode, as in an abstract. (#368)
 * @param coiStatementXml - The XML CoiStatement element.
 */
function extractCoiStatement(
  coiStatementXml: XmlMedlineCitation['CoiStatement'],
): string | undefined {
  return decodeHtmlEntities(stripEncodedMarkupTags(getText(coiStatementXml)).trim()) || undefined;
}

/**
 * Extracts PMID from MedlineCitation.
 * @param medlineCitationXml - The XML MedlineCitation element.
 * @returns The PMID string or undefined.
 */
export function extractPmid(medlineCitationXml?: XmlMedlineCitation): string | undefined {
  if (!medlineCitationXml?.PMID) return;
  return getText(medlineCitationXml.PMID);
}

/**
 * Extracts article dates from XML.
 * @param articleXml - The XML Article element.
 * @returns An array of parsed article dates.
 */
export function extractArticleDates(articleXml?: XmlArticle): ParsedArticleDate[] {
  if (!articleXml?.ArticleDate) return [];
  const articleDatesXml = ensureArray(articleXml.ArticleDate);
  return articleDatesXml.map((ad: XmlArticleDate) => ({
    dateType: getAttribute(ad, 'DateType'),
    year: getText(ad.Year),
    month: getText(ad.Month),
    day: getText(ad.Day),
  }));
}

/**
 * What NLM writes as `ArticleTitle` when it holds no English title. Compared
 * whole: a real title can contain the words. (#365)
 */
const NO_ENGLISH_TITLE = '[Not Available].';

/**
 * Parses a full PubMed article XML structure into a ParsedArticle object,
 * combining all individual extractors.
 * @param xmlArticle - The raw XML PubmedArticle element.
 * @param options - Options controlling which optional sections to include.
 * @returns A fully parsed article object.
 */
export function parseFullArticle(
  xmlArticle: XmlPubmedArticle,
  options: ParseFullArticleOptions = {},
): ParsedArticle {
  const medlineCitation = xmlArticle.MedlineCitation;
  const article = medlineCitation?.Article;
  const {
    includeMesh = true,
    includeGrants = false,
    includeInvestigators = false,
    includeIssnLinking = false,
  } = options;

  const abstractText = extractAbstractText(article?.Abstract);
  const otherAbstracts = extractOtherAbstracts(medlineCitation?.OtherAbstract);
  const journalInfo = extractJournalInfo(
    article?.Journal,
    article,
    includeIssnLinking ? medlineCitation?.MedlineJournalInfo : undefined,
  );
  const pubmedDataArticleIdList = xmlArticle.PubmedData?.ArticleIdList;
  const doi = extractDoi(article, pubmedDataArticleIdList);
  const pmcId = extractPmcId(article, pubmedDataArticleIdList);
  const { authors, affiliations: authorAffiliations } = extractAuthors(article?.AuthorList);
  const { investigators, affiliations } = includeInvestigators
    ? extractInvestigators(medlineCitation?.InvestigatorList, authorAffiliations)
    : { investigators: [], affiliations: authorAffiliations };

  const publicationTypes = extractPublicationTypes(article?.PublicationTypeList);
  const commentsCorrections = extractCommentsCorrections(medlineCitation?.CommentsCorrectionsList);
  const keywords = extractKeywords(medlineCitation?.KeywordList ?? article?.KeywordList);
  const articleDates = extractArticleDates(article);
  const meshTerms = includeMesh ? extractMeshTerms(medlineCitation?.MeshHeadingList) : undefined;
  const supplementaryConcepts = includeMesh
    ? extractSupplementaryConcepts(medlineCitation?.SupplMeshList)
    : [];
  const chemicals = includeMesh ? extractChemicals(medlineCitation?.ChemicalList) : undefined;
  const coiStatement = extractCoiStatement(medlineCitation?.CoiStatement);
  const grantList = includeGrants ? extractGrants(article?.GrantList) : undefined;
  const dataBanks = extractDataBanks(article?.DataBankList);
  const languages = extractLanguages(article?.Language);
  const vernacularTitle = getDecodedText(article?.VernacularTitle) || undefined;
  const nlmTitle = getDecodedText(article?.ArticleTitle);
  const title = nlmTitle === NO_ENGLISH_TITLE ? vernacularTitle : nlmTitle || undefined;
  // Verbatim, and absent when NCBI omits them: `IndexingMethod` is missing
  // altogether on a citation NLM has not indexed, never empty. (#327)
  const indexingStatus = getOptionalAttribute(medlineCitation, 'Status');
  const indexingMethod = getOptionalAttribute(medlineCitation, 'IndexingMethod');
  const publicationStatus = getOptionalText(xmlArticle.PubmedData?.PublicationStatus);

  return {
    recordType: 'journal-article',
    pmid: extractPmid(medlineCitation) ?? '',
    ...(indexingStatus !== undefined && { indexingStatus }),
    ...(indexingMethod !== undefined && { indexingMethod }),
    ...(publicationStatus !== undefined && { publicationStatus }),
    ...(title !== undefined && { title }),
    ...(vernacularTitle !== undefined && { vernacularTitle }),
    ...(languages.length > 0 && { languages }),
    ...(abstractText !== undefined && { abstractText }),
    ...(otherAbstracts.length > 0 && { otherAbstracts }),
    ...(affiliations.length > 0 && { affiliations }),
    authors,
    ...(investigators.length > 0 && { investigators }),
    ...(journalInfo !== undefined && { journalInfo }),
    ...(publicationTypes.length > 0 && { publicationTypes }),
    ...(commentsCorrections.length > 0 && { commentsCorrections }),
    ...(keywords.length > 0 && { keywords }),
    ...(meshTerms !== undefined && meshTerms.length > 0 && { meshTerms }),
    ...(supplementaryConcepts.length > 0 && { supplementaryConcepts }),
    ...(chemicals !== undefined && chemicals.length > 0 && { chemicals }),
    ...(grantList !== undefined && grantList.length > 0 && { grantList }),
    ...(dataBanks.length > 0 && { dataBanks }),
    ...(coiStatement !== undefined && { coiStatement }),
    ...(doi !== undefined && { doi }),
    ...(pmcId !== undefined && { pmcId }),
    ...(articleDates.length > 0 && { articleDates }),
  };
}

// ─── Bookshelf records (PubmedBookArticle) ──────────────────────────────────

/** Year text from a `PubDate`-shaped element, falling back to a `MedlineDate` span. */
function extractYear(dateXml?: XmlPubDate): string | undefined {
  if (!dateXml) return;
  return getOptionalText(dateXml.Year) ?? getText(dateXml.MedlineDate).match(/\d{4}/)?.[0];
}

/** First `ArticleId` of the given `IdType`, or undefined. */
function findArticleId(
  idListXml: XmlArticleIdList | undefined,
  idType: string,
): string | undefined {
  for (const articleId of ensureArray(idListXml?.ArticleId)) {
    if (getAttribute(articleId, 'IdType') === idType) {
      const value = getOptionalText(articleId);
      if (value) return value;
    }
  }
  return;
}

/**
 * Flatten repeatable `AuthorList` elements into the single list
 * {@link extractAuthors} expects, so affiliation indices stay consistent across
 * them instead of each list restarting its own numbering.
 */
function mergeAuthorLists(lists: XmlAuthorList[]): XmlAuthorList | undefined {
  const authors = lists.flatMap((list) => ensureArray(list.Author));
  return authors.length > 0 ? { Author: authors } : undefined;
}

/**
 * Extract the containing book from a `BookDocument`.
 *
 * `Book/AuthorList` is split on its `Type` attribute: `editors` is the only
 * value that makes a list editors, so an untyped list is read as authors —
 * mislabelling real authors as editors would put them in the wrong slot of every
 * citation style.
 * @param bookDocumentXml - The XML BookDocument element.
 * @returns The parsed book, with absent elements omitted rather than emptied.
 */
export function extractBookInfo(bookDocumentXml: XmlBookDocument): ParsedBookInfo {
  const book = bookDocumentXml.Book;
  const editorLists = ensureArray(book?.AuthorList).filter(
    (list) => getAttribute(list, 'Type') === 'editors',
  );
  const editors: ParsedBookEditor[] = extractAuthors(mergeAuthorLists(editorLists)).authors.map(
    ({ lastName, firstName, initials, suffix, collectiveName }) => ({
      ...(lastName && { lastName }),
      ...(firstName && { firstName }),
      ...(initials && { initials }),
      ...(suffix && { suffix }),
      ...(collectiveName && { collectiveName }),
    }),
  );

  const isbns = ensureArray(book?.Isbn)
    .map(getOptionalText)
    .filter((isbn): isbn is string => isbn !== undefined);
  const bookDoi = ensureArray(book?.ELocationID)
    .filter((eloc) => getAttribute(eloc, 'EIdType') === 'doi')
    .map(getOptionalText)
    .find(Boolean);

  const title = getDecodedText(book?.BookTitle) || undefined;
  const publisher = getOptionalText(book?.Publisher?.PublisherName);
  const publisherLocation = getOptionalText(book?.Publisher?.PublisherLocation);
  const pubDate = extractYear(book?.PubDate);
  const beginningDate = extractYear(book?.BeginningDate);
  const endingDate = extractYear(book?.EndingDate);
  const medium = getOptionalText(book?.Medium);
  const edition = getOptionalText(book?.Edition);
  const collectionTitle = getOptionalText(book?.CollectionTitle);
  const accession = findArticleId(bookDocumentXml.ArticleIdList, 'bookaccession');

  return {
    ...(title && { title }),
    ...(publisher && { publisher }),
    ...(publisherLocation && { publisherLocation }),
    ...(pubDate && { pubDate }),
    ...(beginningDate && { beginningDate }),
    ...(endingDate && { endingDate }),
    ...(medium && { medium }),
    ...(edition && { edition }),
    ...(collectionTitle && { collectionTitle }),
    ...(isbns.length > 0 && { isbns }),
    ...(bookDoi && { doi: bookDoi }),
    ...(editors.length > 0 && { editors }),
    ...(accession && { accession }),
  };
}

/**
 * Parse a `PubmedBookArticle` — an NCBI Bookshelf record — into the same
 * {@link ParsedArticle} shape a journal article produces.
 *
 * `ArticleTitle` is the discriminator: a record carrying one is a chapter, and
 * one without it is the whole book, whose `title` then comes from `BookTitle`.
 * `journalInfo` is never populated — a Bookshelf record has no journal, and
 * promoting the book title into one would invent a venue that does not exist.
 *
 * Chapter authors come from `BookDocument/AuthorList`; a book-level author list
 * stands in only when the chapter carries none of its own. `Sections`,
 * `ReferenceList` and `ItemList` are not read — metadata and abstract only. (#114)
 * @param xmlBookArticle - The raw XML PubmedBookArticle element.
 * @returns A parsed record with `recordType` set to `book-chapter` or `book`.
 */
export function parseFullBookArticle(xmlBookArticle: XmlPubmedBookArticle): ParsedArticle {
  const bookDocument = xmlBookArticle.BookDocument;
  const book = extractBookInfo(bookDocument);

  const chapterTitle = getDecodedText(bookDocument?.ArticleTitle) || undefined;
  const bookAuthorLists = ensureArray(bookDocument?.Book?.AuthorList).filter(
    (list) => getAttribute(list, 'Type') !== 'editors',
  );
  const chapterAuthors = extractAuthors(mergeAuthorLists(ensureArray(bookDocument?.AuthorList)));
  const { authors, affiliations } = chapterAuthors.authors.length
    ? chapterAuthors
    : extractAuthors(mergeAuthorLists(bookAuthorLists));

  const abstractText = extractAbstractText(bookDocument?.Abstract);
  const keywords = extractKeywords(bookDocument?.KeywordList);
  const languages = extractLanguages(bookDocument?.Language);
  const vernacularTitle = getDecodedText(bookDocument?.VernacularTitle) || undefined;
  const publicationTypes = ensureArray(bookDocument?.PublicationType)
    .map((pubType) => getText(pubType))
    .filter(Boolean);
  const articleDates = (
    [
      ['ContributionDate', bookDocument?.ContributionDate],
      ['DateRevised', bookDocument?.DateRevised],
    ] as const
  ).flatMap(([dateType, dateXml]): ParsedArticleDate[] => {
    if (!dateXml) return [];
    // A `ContributionDate` may carry no `Month` or `Day` (or a `Season` instead),
    // unlike a journal `ArticleDate`; an absent part is omitted, never "". (#213)
    const year = getOptionalText(dateXml.Year);
    const month = getOptionalText(dateXml.Month);
    const day = getOptionalText(dateXml.Day);
    return [{ dateType, ...(year && { year }), ...(month && { month }), ...(day && { day }) }];
  });
  const doi =
    findArticleId(bookDocument?.ArticleIdList, 'doi') ??
    findArticleId(xmlBookArticle.PubmedBookData?.ArticleIdList, 'doi');
  // A Bookshelf record has no `MedlineCitation`, so no indexing status or method. (#327)
  const publicationStatus = getOptionalText(xmlBookArticle.PubmedBookData?.PublicationStatus);

  const title = chapterTitle ?? book.title;

  return {
    recordType: chapterTitle ? 'book-chapter' : 'book',
    pmid: getText(bookDocument?.PMID),
    ...(publicationStatus !== undefined && { publicationStatus }),
    ...(title !== undefined && { title }),
    ...(vernacularTitle !== undefined && { vernacularTitle }),
    ...(languages.length > 0 && { languages }),
    ...(abstractText !== undefined && { abstractText }),
    ...(affiliations.length > 0 && { affiliations }),
    authors,
    book,
    ...(publicationTypes.length > 0 && { publicationTypes }),
    ...(keywords.length > 0 && { keywords }),
    ...(doi !== undefined && { doi }),
    ...(articleDates.length > 0 && { articleDates }),
  };
}

/**
 * Parse a whole `PubmedArticleSet` — every `PubmedArticle` and every
 * `PubmedBookArticle` — into one flat record list. This is the entry point every
 * EFetch consumer should use: reading `PubmedArticleSet.PubmedArticle` alone
 * silently discards Bookshelf records, whose PMIDs then look unavailable. (#114)
 *
 * Ordering: records of one kind keep their upstream order, and the two kinds
 * appear in the order they first occur in the response. Exact interleaving is
 * not recoverable — the flat XML parser groups siblings by element name, so a
 * response alternating the two kinds collapses to two runs. A caller that needs
 * records back in the order it asked for them should key on `pmid`.
 * @param articleSet - The parsed `PubmedArticleSet` element.
 * @param options - Options forwarded to journal-article parsing.
 * @returns Parsed records; an empty array when the set holds none.
 */
export function parseArticleSet(
  articleSet: XmlPubmedArticleSet | undefined,
  options: ParseFullArticleOptions = {},
): ParsedArticle[] {
  if (!articleSet) return [];
  const records: ParsedArticle[] = [];
  for (const member of Object.keys(articleSet)) {
    if (member === 'PubmedArticle') {
      for (const xmlArticle of ensureArray(articleSet.PubmedArticle)) {
        if (xmlArticle?.MedlineCitation) records.push(parseFullArticle(xmlArticle, options));
      }
    } else if (member === 'PubmedBookArticle') {
      for (const xmlBookArticle of ensureArray(articleSet.PubmedBookArticle)) {
        if (xmlBookArticle?.BookDocument) records.push(parseFullBookArticle(xmlBookArticle));
      }
    }
  }
  return records;
}
