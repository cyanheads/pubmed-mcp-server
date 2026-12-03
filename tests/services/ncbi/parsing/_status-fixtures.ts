/**
 * @fileoverview EFetch records for a citation's indexing and publication status
 * (#327): PMID 43055705, a publisher-supplied citation published ahead of print,
 * and {@link withStatus}, which gives {@link JOURNAL_ARTICLE_XML} another record's
 * `MedlineCitation` attributes and `PublicationStatus`.
 * @module tests/services/ncbi/parsing/_status-fixtures
 */

import { JOURNAL_ARTICLE_XML } from './_book-fixtures.js';

/**
 * PMID 43055705 as EFetch returned it on 2026-12-03, apart from the author's email
 * address, dropped from the end of the affiliation. `Status="Publisher"` with no
 * `IndexingMethod` attribute, `PublicationStatus` `aheadofprint`, no MeSH headings,
 * and a journal issue with no volume or issue.
 */
export const AHEAD_OF_PRINT_XML = `<PubmedArticle><MedlineCitation Status="Publisher" Owner="NLM"><PMID Version="1">43055705</PMID><DateRevised><Year>2026</Year><Month>11</Month><Day>19</Day></DateRevised><Article PubModel="Print-Electronic"><Journal><ISSN IssnType="Electronic">2666-0849</ISSN><JournalIssue CitedMedium="Internet"><PubDate><Year>2026</Year><Month>Nov</Month><Day>12</Day></PubDate></JournalIssue><Title>JACC. Case reports</Title><ISOAbbreviation>JACC Case Rep</ISOAbbreviation></Journal><ArticleTitle>Overview of Cardiac Cirrhosis.</ArticleTitle><Pagination><StartPage>111214</StartPage><MedlinePgn>111214</MedlinePgn></Pagination><ELocationID EIdType="doi" ValidYN="Y">10.1016/j.jaccas.2026.111214</ELocationID><ELocationID EIdType="pii" ValidYN="Y">S2666-0849(26)04374-3</ELocationID><AuthorList CompleteYN="Y"><Author ValidYN="Y"><LastName>Tadesse</LastName><ForeName>Abilo</ForeName><Initials>A</Initials><AffiliationInfo><Affiliation>College of Medicine and Health Sciences, University of Gondar, Gondar, Ethiopia.</Affiliation></AffiliationInfo></Author></AuthorList><Language>eng</Language><PublicationTypeList><PublicationType UI="D016421">Editorial</PublicationType></PublicationTypeList><ArticleDate DateType="Electronic"><Year>2026</Year><Month>11</Month><Day>12</Day></ArticleDate></Article><MedlineJournalInfo><Country>Netherlands</Country><MedlineTA>JACC Case Rep</MedlineTA><NlmUniqueID>101757292</NlmUniqueID><ISSNLinking>2666-0849</ISSNLinking></MedlineJournalInfo><KeywordList Owner="NOTNLM"><Keyword MajorTopicYN="N">acute heart failure</Keyword><Keyword MajorTopicYN="N">atrial septal defect</Keyword><Keyword MajorTopicYN="N">echocardiography</Keyword><Keyword MajorTopicYN="N">mitral valve</Keyword><Keyword MajorTopicYN="N">right-sided catheterization</Keyword><Keyword MajorTopicYN="N">tricuspid valve</Keyword></KeywordList><CoiStatement>Funding Support and Author Disclosures The author has reported that he has no relationships relevant to the contents of this paper to disclose.</CoiStatement></MedlineCitation><PubmedData><History><PubMedPubDate PubStatus="received"><Year>2026</Year><Month>9</Month><Day>15</Day></PubMedPubDate><PubMedPubDate PubStatus="accepted"><Year>2026</Year><Month>10</Month><Day>2</Day></PubMedPubDate><PubMedPubDate PubStatus="medline"><Year>2026</Year><Month>11</Month><Day>23</Day><Hour>4</Hour><Minute>43</Minute></PubMedPubDate><PubMedPubDate PubStatus="pubmed"><Year>2026</Year><Month>11</Month><Day>23</Day><Hour>4</Hour><Minute>43</Minute></PubMedPubDate><PubMedPubDate PubStatus="entrez"><Year>2026</Year><Month>11</Month><Day>19</Day><Hour>10</Hour><Minute>31</Minute></PubMedPubDate></History><PublicationStatus>aheadofprint</PublicationStatus><ArticleIdList><ArticleId IdType="pubmed">43055705</ArticleId><ArticleId IdType="doi">10.1016/j.jaccas.2026.111214</ArticleId><ArticleId IdType="pii">S2666-0849(26)04374-3</ArticleId></ArticleIdList></PubmedData></PubmedArticle>`;

/**
 * {@link JOURNAL_ARTICLE_XML} renumbered to `pmid`, with `citation` as its
 * `MedlineCitation` start tag and `publicationStatus` as its `PublicationStatus`
 * text; `null` removes the element. The status values used are each record's own,
 * as EFetch returned them on 2026-12-03:
 *
 * | PMID | `MedlineCitation` | `PublicationStatus` |
 * |---|---|---|
 * | 31535829 | `Status="MEDLINE" Owner="NLM" IndexingMethod="Manual"` | `ppublish` |
 * | 39340828 | `Status="MEDLINE" Owner="NLM" IndexingMethod="Curated"` | `ppublish` |
 * | 34525284 | `Status="MEDLINE" Owner="NLM" IndexingMethod="Automated"` | `ppublish` |
 * | 43096737 | `Status="PubMed-not-MEDLINE" Owner="NLM"` | `ppublish` |
 * | 43128237 | `Status="In-Process" Owner="NLM"` | `ppublish` |
 * | 42591733 | `Status="In-Data-Review" Owner="NLM"` | `epublish` |
 */
export function withStatus(
  pmid: string,
  citation: string,
  publicationStatus: string | null,
): string {
  const status =
    publicationStatus === null ? '' : `<PublicationStatus>${publicationStatus}</PublicationStatus>`;
  return JOURNAL_ARTICLE_XML.replaceAll('42474064', pmid)
    .replace('<MedlineCitation Status="MEDLINE" Owner="NLM" IndexingMethod="Curated">', citation)
    .replace('<PublicationStatus>ppublish</PublicationStatus>', status);
}
