/**
 * @fileoverview `pubmed_fetch_articles` and `pubmed_format_citations` on record fields,
 * through the contract boundary on both surfaces: a collective author's own affiliation
 * (#212) and its investigators (#216), journal fields the record does not carry (#213), an
 * issue with no volume (#366), a journal date's month range, NLM's placeholder title
 * (#365), a grant with no `GrantID` (#214), databank accessions (#257), the linking ISSN
 * (#253), text NCBI double-encodes (#255), substances, languages, and the original-language
 * title (#295), the record's indexing and publication status (#327), abstracts beside the
 * main one (#367), and the conflict-of-interest statement and supplementary concepts
 * (#368). The EFetch body
 * runs through the production response handler and article parser; only the NCBI service
 * call is replaced.
 * @module tests/mcp-server/tools/definitions/fetch-articles.record-fields.test
 */

import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { readCommonMark } from '../../../_helpers.js';
import {
  articleSetXml,
  GENEREVIEWS_ALZHEIMER_CHAPTER_XML,
  GENEREVIEWS_CHAPTER_XML,
  parseArticleSetXml,
} from '../../../services/ncbi/parsing/_book-fixtures.js';
import {
  NO_STATEMENT_XML,
  PER_AUTHOR_STATEMENT_XML,
  PROTOCOL_CONCEPT_XML,
  TWO_CONCEPTS_XML,
} from '../../../services/ncbi/parsing/_coi-suppl-mesh-fixtures.js';
import {
  APOS_TITLE_XML,
  ENCODED_TAGS_ABSTRACT_XML,
  R_AND_D_ABSTRACT_XML,
  R_AND_D_AFFILIATION_XML,
  R_AND_D_KEYWORD_XML,
} from '../../../services/ncbi/parsing/_entity-fixtures.js';
import {
  FIVE_LANGUAGES_XML,
  NEAR_DUPLICATE_ABSTRACTS_XML,
  PLAIN_LANGUAGE_SUMMARY_XML,
} from '../../../services/ncbi/parsing/_other-abstract-fixtures.js';
import { AHEAD_OF_PRINT_XML, withStatus } from '../../../services/ncbi/parsing/_status-fixtures.js';
import {
  ISSUE_WITHOUT_VOLUME_XML,
  NO_ENGLISH_TITLE_XML,
  NO_TITLE_NO_AUTHOR_XML,
  NO_TITLE_XML,
  NOT_AVAILABLE_IN_YOUR_COUNTRY_XML,
  SEASON_WITHOUT_VOLUME_XML,
  SEASON_XML,
} from '../../../services/ncbi/parsing/_title-date-fixtures.js';

const mockEFetch = vi.fn();
vi.mock('@/services/ncbi/ncbi-service.js', () => ({
  getNcbiService: () => ({ eFetch: mockEFetch }),
}));

const { fetchArticlesTool } = await import('@/mcp-server/tools/definitions/fetch-articles.tool.js');
const { formatCitationsTool } = await import(
  '@/mcp-server/tools/definitions/format-citations.tool.js'
);

/** A journal record: `journal` is the inner XML of `<Journal>`, `extra` follows the title. */
function record(pmid: string, journal: string, extra = '') {
  return `<PubmedArticle><MedlineCitation Status="MEDLINE" Owner="NLM"><PMID Version="1">${pmid}</PMID><Article PubModel="Print-Electronic"><Journal>${journal}</Journal><ArticleTitle>A Pilot Study.</ArticleTitle>${extra}<AuthorList CompleteYN="Y"><Author ValidYN="Y"><LastName>Ali</LastName><ForeName>Sharib</ForeName><Initials>S</Initials><AffiliationInfo><Affiliation>Big Data Institute, Oxford.</Affiliation></AffiliationInfo></Author><Author ValidYN="Y"><CollectiveName>TGU Investigators</CollectiveName><AffiliationInfo><Affiliation>Translational Gastroenterology Unit, Oxford.</Affiliation></AffiliationInfo></Author><Author ValidYN="Y"><CollectiveName>Steering Committee</CollectiveName></Author></AuthorList><PublicationTypeList><PublicationType UI="D016428">Journal Article</PublicationType></PublicationTypeList></Article></MedlineCitation><PubmedData><ArticleIdList><ArticleId IdType="pubmed">${pmid}</ArticleId><ArticleId IdType="doi">10.1/x.${pmid}</ArticleId></ArticleIdList></PubmedData></PubmedArticle>`;
}

const GRANTS = `<GrantList CompleteYN="Y"><Grant><Acronym>DH_</Acronym><Agency>Department of Health</Agency><Country>United Kingdom</Country></Grant><Grant><GrantID>206314/Z/17/Z</GrantID><Acronym>WT_</Acronym><Agency>Wellcome Trust</Agency><Country>United Kingdom</Country></Grant><Grant><GrantID>R01 CA1</GrantID><Agency>NCI NIH HHS</Agency><Country>United States</Country></Grant><Grant><Agency>Example Foundation</Agency></Grant></GrantList>`;

/** Volume and date, no Issue and no Pagination. */
const NO_ISSUE = record(
  '31844417',
  '<ISSN IssnType="Electronic">1689-1392</ISSN><JournalIssue CitedMedium="Internet"><Volume>24</Volume><PubDate><Year>2019</Year></PubDate></JournalIssue><Title>Cellular &amp; molecular biology letters</Title><ISOAbbreviation>Cell Mol Biol Lett</ISOAbbreviation>',
  GRANTS,
);
/** A title and a date only: no ISOAbbreviation, Volume, Issue or Pagination. */
const TITLE_ONLY = record(
  '40000001',
  '<JournalIssue CitedMedium="Internet"><PubDate><Year>2020</Year></PubDate></JournalIssue><Title>Journal of Examples</Title>',
);
/** Every journal field present. */
const FULL = record(
  '40000002',
  '<ISSN IssnType="Print">0016-5085</ISSN><JournalIssue CitedMedium="Internet"><Volume>161</Volume><Issue>3</Issue><PubDate><Year>2021</Year><Month>Sep</Month></PubDate></JournalIssue><Title>Gastroenterology</Title><ISOAbbreviation>Gastroenterology</ISOAbbreviation>',
  '<Pagination><StartPage>865</StartPage><MedlinePgn>865-878.e8</MedlinePgn></Pagination>',
);

interface ArticleOut {
  affiliations?: string[];
  authors: Record<string, unknown>[];
  grantList?: Record<string, unknown>[];
  investigators?: Record<string, unknown>[];
  journalInfo?: Record<string, unknown>;
}

function stage(...records: string[]) {
  mockEFetch.mockResolvedValue({ PubmedArticleSet: parseArticleSetXml(articleSetXml(...records)) });
}

async function fetchArticles(pmid: string, extra: Record<string, unknown> = {}) {
  const result = await runToolContract(fetchArticlesTool, {
    pmids: [pmid],
    includeGrants: true,
    ...extra,
  });
  expect(result.isError).toBeFalsy();
  const [article] = (result.structuredContent as { articles: ArticleOut[] }).articles;
  if (!article) throw new Error('no article returned');
  const text = result.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('\n');
  return { article, text };
}

async function cite(pmid: string) {
  const result = await runToolContract(formatCitationsTool, {
    pmids: [pmid],
    format: ['vancouver', 'ris'],
  });
  expect(result.isError).toBeFalsy();
  const [entry] = (
    result.structuredContent as { citations: { citations: Record<string, string> }[] }
  ).citations;
  if (!entry) throw new Error('no citation returned');
  const text = result.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('\n');
  return { citations: entry.citations, text };
}

beforeEach(() => {
  mockEFetch.mockReset();
});

describe("a collective author's own affiliation (#212)", () => {
  it('points the collective at its affiliation on both surfaces', async () => {
    stage(NO_ISSUE);
    const { article, text } = await fetchArticles('31844417');
    expect(article.affiliations).toEqual([
      'Big Data Institute, Oxford.',
      'Translational Gastroenterology Unit, Oxford.',
    ]);
    expect(article.authors[1]).toStrictEqual({
      collectiveName: 'TGU Investigators',
      affiliationIndices: [1],
    });
    expect(text).toContain('- TGU Investigators (collective) [aff 1]\n');
    expect(text).toContain('- [1] Translational Gastroenterology Unit, Oxford.');
  });

  it('leaves a collective with no affiliation, and a person, unchanged', async () => {
    stage(NO_ISSUE);
    const { article, text } = await fetchArticles('31844417');
    expect(article.authors[0]).toStrictEqual({
      lastName: 'Ali',
      firstName: 'Sharib',
      initials: 'S',
      affiliationIndices: [0],
    });
    expect(article.authors[2]).toStrictEqual({ collectiveName: 'Steering Committee' });
    expect(text).toContain('- Sharib Ali (S) [aff 0]\n');
    expect(text).toContain('- Steering Committee (collective)\n');
  });
});

describe("a collective author's investigators (#216)", () => {
  /** {@link NO_ISSUE} with one investigator who shares the collective's affiliation. */
  const WITH_INVESTIGATOR = NO_ISSUE.replace(
    '</Article>',
    '</Article><InvestigatorList><Investigator ValidYN="Y"><LastName>Allan</LastName><ForeName>Philip</ForeName><Initials>P</Initials><AffiliationInfo><Affiliation>Translational Gastroenterology Unit, Oxford.</Affiliation></AffiliationInfo></Investigator></InvestigatorList>',
  );

  it("points the investigator at the collective's affiliation without renumbering it", async () => {
    stage(WITH_INVESTIGATOR);
    const { article, text } = await fetchArticles('31844417', { includeInvestigators: true });
    expect(article.affiliations).toEqual([
      'Big Data Institute, Oxford.',
      'Translational Gastroenterology Unit, Oxford.',
    ]);
    expect(article.authors[1]).toStrictEqual({
      collectiveName: 'TGU Investigators',
      affiliationIndices: [1],
    });
    expect(article.investigators).toStrictEqual([
      { lastName: 'Allan', firstName: 'Philip', initials: 'P', affiliationIndices: [1] },
    ]);
    expect(text).toContain(
      '- Steering Committee (collective)\n\n**Investigators (1):**\n- Philip Allan (P) [aff 1]\n\n**Affiliations:**\n',
    );
  });

  it('never lists an investigator in a citation', async () => {
    stage(WITH_INVESTIGATOR);
    const { citations } = await cite('31844417');
    expect(citations.vancouver).toBe(
      'Ali S, TGU Investigators, Steering Committee. A Pilot Study. Cell Mol Biol Lett. 2019;24. doi: 10.1/x.31844417',
    );
    expect(citations.ris).not.toContain('Allan');
  });
});

describe('journal fields the record does not carry (#213)', () => {
  it('omits issue and pages when the record has neither', async () => {
    stage(NO_ISSUE);
    const { article, text } = await fetchArticles('31844417');
    expect(article.journalInfo).toStrictEqual({
      title: 'Cellular & molecular biology letters',
      isoAbbreviation: 'Cell Mol Biol Lett',
      eIssn: '1689-1392',
      volume: '24',
      publicationDate: { year: '2019' },
    });
    expect(text).toContain(
      '**Journal:** Cellular & molecular biology letters, (Cell Mol Biol Lett), 2019, **24**, eISSN 1689-1392\n',
    );
  });

  it('omits every field a title-only record lacks', async () => {
    stage(TITLE_ONLY);
    const { article, text } = await fetchArticles('40000001');
    expect(article.journalInfo).toStrictEqual({
      title: 'Journal of Examples',
      publicationDate: { year: '2020' },
    });
    expect(text).toContain('**Journal:** Journal of Examples, 2020\n');
  });

  it('keeps a record that carries every field unchanged', async () => {
    stage(FULL);
    const { article, text } = await fetchArticles('40000002');
    expect(article.journalInfo).toStrictEqual({
      title: 'Gastroenterology',
      isoAbbreviation: 'Gastroenterology',
      issn: '0016-5085',
      volume: '161',
      issue: '3',
      pages: '865-878.e8',
      publicationDate: { year: '2021', month: 'Sep' },
    });
    expect(text).toContain(
      '**Journal:** Gastroenterology, 2021 Sep, **161**(3), 865-878.e8, ISSN 0016-5085\n',
    );
  });

  it('leaves a citation with no issue unchanged', async () => {
    stage(NO_ISSUE);
    const { citations } = await cite('31844417');
    expect(citations.vancouver).toBe(
      'Ali S, TGU Investigators, Steering Committee. A Pilot Study. Cell Mol Biol Lett. 2019;24. doi: 10.1/x.31844417',
    );
    expect(citations.ris).toContain('VL  - 24\n');
    expect(citations.ris).not.toContain('IS  -');
    expect(citations.ris).not.toContain('SP  -');
  });

  it('cites the full journal title where the record has no ISO abbreviation', async () => {
    stage(TITLE_ONLY);
    const { citations, text } = await cite('40000001');
    expect(citations.vancouver).toBe(
      'Ali S, TGU Investigators, Steering Committee. A Pilot Study. Journal of Examples. 2020. doi: 10.1/x.40000001',
    );
    expect(text).toContain('Journal of Examples. 2020.');
    expect(citations.ris).toContain('JF  - Journal of Examples\n');
    expect(citations.ris).not.toContain('JO  -');
  });
});

/** The rendered `**Journal:**` line. */
const journalLine = (text: string) =>
  text.split('\n').find((line) => line.startsWith('**Journal:**'));

describe('the journal line of a record with an issue and no volume (#366)', () => {
  it('prints the issue where the volume and issue go (PMID 43171153)', async () => {
    stage(ISSUE_WITHOUT_VOLUME_XML);
    const { article, text } = await fetchArticles('43171153');
    expect(article.journalInfo).toStrictEqual({
      title: 'NCHS data brief',
      isoAbbreviation: 'NCHS Data Brief',
      eIssn: '1941-4935',
      issue: '577',
      publicationDate: { year: '2026', month: 'Dec' },
    });
    expect(journalLine(text)).toBe(
      '**Journal:** NCHS data brief, (NCHS Data Brief), 2026 Dec, (577), eISSN 1941-4935',
    );
  });

  it('prints it on an ahead-of-print record too', async () => {
    stage(
      AHEAD_OF_PRINT_XML.replace(
        '<JournalIssue CitedMedium="Internet">',
        '<JournalIssue CitedMedium="Internet"><Issue>4</Issue>',
      ),
    );
    const { article, text } = await fetchArticles('43055705');
    expect(article.journalInfo).toMatchObject({ issue: '4' });
    expect(article.journalInfo).not.toHaveProperty('volume');
    expect(journalLine(text)).toContain('**Journal:** JACC. Case reports, ');
    expect(journalLine(text)).toContain(', 2026 Nov 12, (4), ');
  });

  it('adds nothing for a record with neither (PMID 43055705)', async () => {
    stage(AHEAD_OF_PRINT_XML);
    const { text } = await fetchArticles('43055705');
    expect(journalLine(text)).toContain(', 2026 Nov 12, 111214');
  });

  it('reads back an issue that looks like Markdown', async () => {
    stage(ISSUE_WITHOUT_VOLUME_XML.replace('<Issue>577</Issue>', '<Issue>*Suppl* [3](x)</Issue>'));
    const { article, text } = await fetchArticles('43171153');
    expect(article.journalInfo).toMatchObject({ issue: '*Suppl* [3](x)' });
    expect(readCommonMark(text)).toContain('2026 Dec, (*Suppl* [3](x)), eISSN 1941-4935');
  });
});

describe('the month range or season of a journal date', () => {
  it('returns it on both surfaces, beside an issue and no volume (PMID 7900346)', async () => {
    stage(SEASON_WITHOUT_VOLUME_XML);
    const { article, text } = await fetchArticles('7900346');
    expect(article.journalInfo).toMatchObject({
      issue: '7-8',
      publicationDate: { year: '1994', season: 'Jul-Aug' },
    });
    expect(journalLine(text)).toBe(
      "**Journal:** Likars'ka sprava, (Lik Sprava), 1994 Jul-Aug, (7-8), 155-8, ISSN 1019-5297",
    );
  });

  it('prints it before a volume and issue (PMID 41777223)', async () => {
    stage(SEASON_XML);
    const { article, text } = await fetchArticles('41777223');
    expect(article.journalInfo?.publicationDate).toStrictEqual({ year: '2025', season: 'Jul-Aug' });
    expect(journalLine(text)).toBe(
      '**Journal:** Epidemiologia e prevenzione, (Epidemiol Prev), 2025 Jul-Aug, **49**(4), 247-248, ISSN 1120-9763',
    );
  });

  it('prints the same range the same way when PubMed writes it as a MedlineDate', async () => {
    stage(
      SEASON_XML.replace(
        '<Year>2025</Year><Season>Jul-Aug</Season>',
        '<MedlineDate>2025 Jul-Aug</MedlineDate>',
      ),
    );
    const { article, text } = await fetchArticles('41777223');
    expect(article.journalInfo?.publicationDate).toStrictEqual({
      year: '2025',
      medlineDate: '2025 Jul-Aug',
    });
    expect(journalLine(text)).toContain(', 2025 Jul-Aug, **49**(4), ');
  });

  it('leaves the season out of every citation style, which print the year (PMID 7900346)', async () => {
    stage(SEASON_WITHOUT_VOLUME_XML);
    const result = await runToolContract(formatCitationsTool, {
      pmids: ['7900346'],
      format: ['apa', 'mla', 'bibtex', 'ris', 'vancouver'],
    });
    const [entry] = (
      result.structuredContent as { citations: { citations: Record<string, string> }[] }
    ).citations;
    const styles = Object.entries(entry?.citations ?? {});
    expect(styles).toHaveLength(5);
    for (const [style, citation] of styles) {
      expect(citation, style).toContain('1994');
      expect(citation, style).not.toContain('Aug');
    }
  });
});

describe("a record titled with NLM's placeholder (#365)", () => {
  interface TitledOut extends ArticleOut {
    title?: string;
    vernacularTitle?: string;
  }
  const headingAndNext = (text: string) => {
    const lines = text.split('\n');
    const at = lines.findIndex((line) => line.startsWith('### '));
    return lines.slice(at, at + 2);
  };

  it('returns the original title as the title and heading, printed once (PMID 41973606)', async () => {
    stage(NO_ENGLISH_TITLE_XML);
    const { article, text } = await fetchArticles('41973606');
    const { title, vernacularTitle } = article as TitledOut;
    const german =
      'Mykotoxine – Bestimmung von Aflatoxinen, Ochratoxin A, freiem Ochratoxin α, Gliotoxin, Citrinin und Dihydrocitrinon in Urin mittels LC-MS/MS: Biomonitoring-Methode.';
    expect(title?.replaceAll('\u00a0', ' ')).toBe(german);
    expect(vernacularTitle).toBe(title);
    expect(headingAndNext(text)[0]?.replaceAll('\u00a0', ' ')).toBe(`### ${german}`);
    expect(text).not.toContain('Original Title');
    expect(text).not.toContain('Not Available');
  });

  it.each([
    ['40453171', NO_TITLE_XML],
    ['43219293', NO_TITLE_NO_AUTHOR_XML],
  ])('heads PMID %s with its PMID when it has no original title', async (pmid, xml) => {
    stage(xml);
    const { article, text } = await fetchArticles(pmid);
    expect(article).not.toHaveProperty('title');
    expect(article).not.toHaveProperty('vernacularTitle');
    expect(headingAndNext(text)[0]).toBe(`### ${pmid}`);
    expect(text).not.toContain('Original Title');
    expect(text).not.toContain('Not Available');
  });

  it('keeps an article titled Not Available in Your Country. (PMID 42867384)', async () => {
    stage(NOT_AVAILABLE_IN_YOUR_COUNTRY_XML);
    const { article, text } = await fetchArticles('42867384');
    expect((article as TitledOut).title).toBe('Not Available in Your Country.');
    expect(headingAndNext(text)[0]).toBe('### Not Available in Your Country.');
  });

  it('keeps the original title under a translated heading (PMID 7900346)', async () => {
    stage(SEASON_WITHOUT_VOLUME_XML);
    const { text } = await fetchArticles('7900346');
    expect(headingAndNext(text)).toStrictEqual([
      "### \\[Military physician and scientist Iakym Charukivs'kyĭ\\].",
      "**Original Title:** Viĭs'kovyĭ likar i vchenyĭ Iakym Charukivs'kyĭ.",
    ]);
  });
});

describe('a grant with no GrantID (#214)', () => {
  it('labels the acronym after the agency instead of in the ID slot', async () => {
    stage(NO_ISSUE);
    const { article, text } = await fetchArticles('31844417');
    expect(article.grantList?.[0]).toStrictEqual({
      acronym: 'DH_',
      agency: 'Department of Health',
      country: 'United Kingdom',
    });
    expect(text).toContain('- Department of Health (DH_) — United Kingdom\n');
    expect(text).not.toContain('- DH_ —');
  });

  it('renders grants with a GrantID, and one with neither ID nor acronym, unchanged', async () => {
    stage(NO_ISSUE);
    const { text } = await fetchArticles('31844417');
    const grants = text.slice(text.indexOf('#### Grants'));
    expect(grants).toBe(
      [
        '#### Grants',
        '- Department of Health (DH_) — United Kingdom',
        '- 206314/Z/17/Z (WT_) — Wellcome Trust — United Kingdom',
        '- R01 CA1 — NCI NIH HHS — United States',
        '- Example Foundation',
      ].join('\n'),
    );
  });
});

describe('databank accessions (#257)', () => {
  /** {@link FULL} with `banks` as its DataBankList. */
  const withBanks = (pmid: string, banks: string) =>
    record(
      pmid,
      '<ISSN IssnType="Print">0016-5085</ISSN><JournalIssue CitedMedium="Internet"><Volume>161</Volume><Issue>3</Issue><PubDate><Year>2021</Year></PubDate></JournalIssue><Title>Gastroenterology</Title>',
      `<Pagination><MedlinePgn>865-878.e8</MedlinePgn></Pagination><DataBankList CompleteYN="Y">${banks}</DataBankList>`,
    );
  const TRIAL = withBanks(
    '36857477',
    '<DataBank><DataBankName>ClinicalTrials.gov</DataBankName><AccessionNumberList><AccessionNumber>NCT03951753</AccessionNumber></AccessionNumberList></DataBank>',
  );
  const MIXED = withBanks(
    '40000003',
    '<DataBank><DataBankName>OMIM</DataBankName><AccessionNumberList><AccessionNumber>300460</AccessionNumber><AccessionNumber>0123</AccessionNumber></AccessionNumberList></DataBank><DataBank><DataBankName>figshare</DataBankName></DataBank><DataBank><DataBankName>PDB</DataBankName><AccessionNumberList><AccessionNumber>9TUW (RP.012-bound PfRIPR)</AccessionNumber></AccessionNumberList></DataBank>',
  );
  const GENBANK_ACCESSIONS = Array.from({ length: 1000 }, (_, i) => `BB${751502 + i}`);
  const LONG = withBanks(
    '15782199',
    `<DataBank><DataBankName>GENBANK</DataBankName><AccessionNumberList>${GENBANK_ACCESSIONS.map((a) => `<AccessionNumber>${a}</AccessionNumber>`).join('')}</AccessionNumberList></DataBank>`,
  );

  it('returns the trial registration on both surfaces', async () => {
    stage(TRIAL);
    const { article, text } = await fetchArticles('36857477');
    expect((article as { dataBanks?: unknown }).dataBanks).toStrictEqual([
      { name: 'ClinicalTrials.gov', accessionNumbers: ['NCT03951753'] },
    ]);
    expect(text).toContain('#### Data Banks\n');
    expect(text).toContain('- **ClinicalTrials.gov:** NCT03951753');
    expect(text).toContain('`<accession>[si]`');
  });

  it('renders every bank and accession verbatim, a bank with none included', async () => {
    stage(MIXED);
    const { article, text } = await fetchArticles('40000003');
    expect((article as { dataBanks?: unknown }).dataBanks).toStrictEqual([
      { name: 'OMIM', accessionNumbers: ['300460', '0123'] },
      { name: 'figshare' },
      { name: 'PDB', accessionNumbers: ['9TUW (RP.012-bound PfRIPR)'] },
    ]);
    const section = text.slice(text.indexOf('#### Data Banks'));
    expect(section).toContain(
      '- **OMIM:** 300460, 0123\n- **figshare**\n- **PDB:** 9TUW (RP.012-bound PfRIPR)',
    );
  });

  it('renders all 1,000 accessions of a long list', async () => {
    stage(LONG);
    const { article, text } = await fetchArticles('15782199');
    const [bank] = (article as { dataBanks?: { accessionNumbers?: string[] }[] }).dataBanks ?? [];
    expect(bank?.accessionNumbers).toHaveLength(1000);
    expect(text).toContain(`- **GENBANK:** ${GENBANK_ACCESSIONS.join(', ')}`);
  });

  it('has no dataBanks key, and no Data Banks section, for a record without a DataBankList', async () => {
    stage(FULL);
    const { article, text } = await fetchArticles('40000002');
    expect(article).not.toHaveProperty('dataBanks');
    expect(text).not.toContain('Data Banks');
  });

  it('counts dataBanks in the maxResponseCharacters size of its article', async () => {
    stage(LONG);
    const { article } = await fetchArticles('15782199');
    const result = await runToolContract(fetchArticlesTool, {
      pmids: ['15782199'],
      includeGrants: true,
      maxResponseCharacters: 1,
    });
    const { deferred } = result.structuredContent as {
      deferred: { nextDeferredCharacters: number };
    };
    expect(deferred.nextDeferredCharacters).toBe(JSON.stringify(article).length);
    expect(deferred.nextDeferredCharacters).toBeGreaterThan(GENBANK_ACCESSIONS.join('","').length);
  });
});

describe('the journal linking ISSN (#253)', () => {
  /** {@link NO_ISSUE} — electronic ISSN 1689-1392 — with ISSN-L 1425-8153. */
  const LINKED = NO_ISSUE.replace(
    '</Article>',
    '</Article><MedlineJournalInfo><Country>England</Country><MedlineTA>Cell Mol Biol Lett</MedlineTA><NlmUniqueID>9607427</NlmUniqueID><ISSNLinking>1425-8153</ISSNLinking></MedlineJournalInfo>',
  );

  it('cites ISSN-L in BibTeX and RIS', async () => {
    stage(LINKED);
    const result = await runToolContract(formatCitationsTool, {
      pmids: ['31844417'],
      format: ['bibtex', 'ris'],
    });
    const [entry] = (
      result.structuredContent as { citations: { citations: Record<string, string> }[] }
    ).citations;
    expect(entry?.citations.bibtex).toMatch(/^ {2}issn\s+= \{1425-8153\},$/m);
    expect(entry?.citations.ris).toContain('\nSN  - 1425-8153\n');
    expect(entry?.citations.ris).not.toContain('1689-1392');
  });

  it('keeps the pubmed_fetch_articles record, and its measured size, unchanged', async () => {
    stage(LINKED);
    const { article, text } = await fetchArticles('31844417');
    expect(article.journalInfo).toStrictEqual({
      title: 'Cellular & molecular biology letters',
      isoAbbreviation: 'Cell Mol Biol Lett',
      eIssn: '1689-1392',
      volume: '24',
      publicationDate: { year: '2019' },
    });
    expect(text).not.toContain('1425-8153');
    const budgeted = await runToolContract(fetchArticlesTool, {
      pmids: ['31844417'],
      includeGrants: true,
      maxResponseCharacters: 1,
    });
    const { deferred } = budgeted.structuredContent as {
      deferred: { nextDeferredCharacters: number };
    };
    expect(deferred.nextDeferredCharacters).toBe(JSON.stringify(article).length);
  });
});

describe('text NCBI double-encodes (#255)', () => {
  interface DecodedOut extends ArticleOut {
    abstractText?: string;
    keywords?: string[];
    title?: string;
  }

  it('returns R&D in the abstract on both surfaces (PMID 30893882)', async () => {
    stage(R_AND_D_ABSTRACT_XML);
    const { article, text } = await fetchArticles('30893882');
    expect((article as DecodedOut).abstractText).toContain(
      'several research and development (R&D) programs have been led',
    );
    expect(text).toContain('several research and development (R&D) programs have been led');
    expect(text).not.toContain('&amp;');
  });

  it("returns Parkinson's and P < 0.001 on both surfaces (PMID 42138044)", async () => {
    stage(APOS_TITLE_XML);
    const { article, text } = await fetchArticles('42138044');
    const out = article as DecodedOut;
    expect(out.title).toBe(
      "Cervical Vestibular-Evoked Myogenic Potentials (cVEMPs) in Parkinson's Disease Patients: Prospective, Case-Control study.",
    );
    expect(out.abstractText).toContain('difference (P < 0.001) was found');
    expect(text).toContain("in Parkinson's Disease Patients");
    expect(text).toContain('difference (P < 0.001) was found');
    expect(text).not.toMatch(/&(?:amp;)?(?:apos|lt);/);
  });

  it('strips the double-encoded tags in an abstract on both surfaces (#262)', async () => {
    stage(APOS_TITLE_XML, ENCODED_TAGS_ABSTRACT_XML);
    const result = await runToolContract(fetchArticlesTool, { pmids: ['42138044', '42515993'] });
    const [labelled, wrapped] = (result.structuredContent as { articles: DecodedOut[] }).articles;
    expect(labelled?.abstractText).toContain('remains limited. Aim: To elucidate');
    expect(wrapped?.abstractText).toContain('clinically relevant tool for diagnosis');
    expect(`${labelled?.abstractText}${wrapped?.abstractText}`).not.toMatch(
      /<\/?(?:b|p|strong)>|<br \/>/,
    );

    const text = result.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('\n');
    const read = readCommonMark(text);
    expect(read).toContain('remains limited. Aim: To elucidate');
    expect(read).toContain('clinically relevant tool for diagnosis');
    expect(read).not.toMatch(/⟨(?:html_inline|html_block)/);
  });

  it('returns R&D as a keyword and an affiliation on both surfaces', async () => {
    stage(R_AND_D_KEYWORD_XML);
    const keyword = await fetchArticles('35945103');
    expect((keyword.article as DecodedOut).keywords).toContain('R&D');
    expect(keyword.text).toMatch(/\bR&D\b.*\badvanced therapy medicinal products/);

    stage(R_AND_D_AFFILIATION_XML);
    const affiliation = await fetchArticles('35796717');
    expect(affiliation.article.affiliations?.[2]).toBe(
      'Biologics Engineering, R&D, AstraZeneca, Cambridge, UK.',
    );
    expect(affiliation.text).toContain(
      '- [2] Biologics Engineering, R&D, AstraZeneca, Cambridge, UK.',
    );
  });

  it('cites the decoded title and keyword', async () => {
    stage(APOS_TITLE_XML);
    const title = await cite('42138044');
    expect(title.citations.vancouver).toContain(
      "Myogenic Potentials (cVEMPs) in Parkinson's Disease Patients: Prospective, Case-Control study. Otolaryngol Pol.",
    );
    expect(title.citations.ris).toContain(
      "\nTI  - Cervical Vestibular-Evoked Myogenic Potentials (cVEMPs) in Parkinson's Disease Patients: Prospective, Case-Control study\n",
    );
    expect(title.text).toContain("in Parkinson's Disease Patients");

    stage(R_AND_D_KEYWORD_XML);
    const keyword = await cite('35945103');
    expect(keyword.citations.ris).toContain('\nKW  - R&D\n');
    expect(keyword.citations.ris).not.toContain('&amp;');
  });

  it('escapes the decoded ampersand for BibTeX', async () => {
    stage(R_AND_D_KEYWORD_XML);
    const result = await runToolContract(formatCitationsTool, {
      pmids: ['35945103'],
      format: ['bibtex'],
    });
    const [entry] = (
      result.structuredContent as { citations: { citations: Record<string, string> }[] }
    ).citations;
    expect(entry?.citations.bibtex).toContain('R\\&D');
    expect(entry?.citations.bibtex).not.toContain('&amp;');
  });
});

describe('substances, languages and the original-language title (#295)', () => {
  interface IndexedOut extends ArticleOut {
    chemicals?: { name: string; registryNumber?: string; ui: string }[];
    languages?: string[];
    meshTerms?: unknown[];
    vernacularTitle?: string;
  }

  const JOURNAL =
    '<JournalIssue CitedMedium="Internet"><Volume>381</Volume><PubDate><Year>2019</Year></PubDate></JournalIssue><Title>The New England journal of medicine</Title>';
  /** A journal record with `article` closing its Article and `citation` following it. */
  const indexed = (pmid: string, article: string, citation = '') =>
    record(pmid, JOURNAL).replace('</Article>', `${article}</Article>${citation}`);

  /** PMID 31535829 (DAPA-HF), verbatim: five `D` entries carrying `0`, then the drug. */
  const DAPA_HF_CHEMICALS =
    '<ChemicalList><Chemical><RegistryNumber>0</RegistryNumber><NameOfSubstance UI="D001559">Benzhydryl Compounds</NameOfSubstance></Chemical><Chemical><RegistryNumber>0</RegistryNumber><NameOfSubstance UI="D002317">Cardiovascular Agents</NameOfSubstance></Chemical><Chemical><RegistryNumber>0</RegistryNumber><NameOfSubstance UI="D005960">Glucosides</NameOfSubstance></Chemical><Chemical><RegistryNumber>0</RegistryNumber><NameOfSubstance UI="D006442">Glycated Hemoglobin</NameOfSubstance></Chemical><Chemical><RegistryNumber>0</RegistryNumber><NameOfSubstance UI="D000077203">Sodium-Glucose Transporter 2 Inhibitors</NameOfSubstance></Chemical><Chemical><RegistryNumber>1ULL0QJ8UC</RegistryNumber><NameOfSubstance UI="C529054">dapagliflozin</NameOfSubstance></Chemical></ChemicalList>';
  const DAPA_HF = indexed(
    '31535829',
    '<Language>eng</Language>',
    `${DAPA_HF_CHEMICALS}<MeshHeadingList><MeshHeading><DescriptorName UI="D005960" MajorTopicYN="N">Glucosides</DescriptorName></MeshHeading></MeshHeadingList>`,
  );
  /** A one-substance list holding PMID 39701097's Irinotecan entry, whose UNII is all digits. */
  const IRINOTECAN_ALONE = indexed(
    '39701097',
    '<Language>eng</Language>',
    '<ChemicalList><Chemical><RegistryNumber>7673326042</RegistryNumber><NameOfSubstance UI="D000077146">Irinotecan</NameOfSubstance></Chemical></ChemicalList>',
  );
  /** PMID 34463784's Language and VernacularTitle, verbatim, under its bracketed English title. */
  const GERMAN = indexed(
    '34463784',
    '<Language>ger</Language><VernacularTitle>Neues zur Diagnostik und Therapie der Herzinsuffizienz.</VernacularTitle>',
  ).replace('A Pilot Study.', '[Heart failure: news in diagnostics and therapy].');
  /** PMID 41939518's VernacularTitle, verbatim: character references and an `<i>` species name. */
  const FRENCH = indexed(
    '41939518',
    '<Language>fre</Language><VernacularTitle>Vascularite c&#xe9;r&#xe9;brale &#xe0; <i>Mycobacterium tuberculosis</i>: &#xe0; propos d&#x2019;un cas p&#xe9;diatrique.</VernacularTitle>',
  );

  /** The rendered substances block, heading included. */
  const substancesOf = (text: string) => {
    const start = text.indexOf('#### Substances');
    if (start === -1) return '';
    const end = text.indexOf('\n#### ', start + 1);
    return text.slice(start, end === -1 ? undefined : end);
  };

  it("returns the six substances of PMID 31535829 on both surfaces, in NCBI's order", async () => {
    stage(DAPA_HF);
    const { article, text } = await fetchArticles('31535829');
    const out = article as IndexedOut;
    expect(out.chemicals).toStrictEqual([
      { name: 'Benzhydryl Compounds', ui: 'D001559' },
      { name: 'Cardiovascular Agents', ui: 'D002317' },
      { name: 'Glucosides', ui: 'D005960' },
      { name: 'Glycated Hemoglobin', ui: 'D006442' },
      { name: 'Sodium-Glucose Transporter 2 Inhibitors', ui: 'D000077203' },
      { name: 'dapagliflozin', ui: 'C529054', registryNumber: '1ULL0QJ8UC' },
    ]);
    expect(out.languages).toStrictEqual(['eng']);
    expect(out).not.toHaveProperty('vernacularTitle');

    expect(substancesOf(text).split('\n')).toStrictEqual([
      '#### Substances',
      'Find other records listing a substance with `pubmed_search_articles` for `"<name>"[nm]`.',
      '- Benzhydryl Compounds [D001559]',
      '- Cardiovascular Agents [D002317]',
      '- Glucosides [D005960]',
      '- Glycated Hemoglobin [D006442]',
      '- Sodium-Glucose Transporter 2 Inhibitors [D000077203]',
      '- dapagliflozin [C529054] — Registry Number: 1ULL0QJ8UC',
    ]);
    expect(text).toContain('\n**Language:** eng\n');
    expect(text).not.toContain('Original Title');
    // After the MeSH terms, as the rest of the record's indexing.
    expect(text.indexOf('#### MeSH Terms')).toBeLessThan(text.indexOf('#### Substances'));
  });

  it('returns a lone substance with an all-digit registry number as a one-entry list of strings', async () => {
    stage(IRINOTECAN_ALONE);
    const { article, text } = await fetchArticles('39701097');
    expect((article as IndexedOut).chemicals).toStrictEqual([
      { name: 'Irinotecan', ui: 'D000077146', registryNumber: '7673326042' },
    ]);
    expect(substancesOf(text)).toContain(
      '\n- Irinotecan [D000077146] — Registry Number: 7673326042',
    );
  });

  it('returns neither meshTerms nor chemicals under includeMesh: false', async () => {
    stage(DAPA_HF);
    const declined = await fetchArticles('31535829', { includeMesh: false });
    expect(declined.article).not.toHaveProperty('meshTerms');
    expect(declined.article).not.toHaveProperty('chemicals');
    expect(declined.text).not.toContain('#### MeSH Terms');
    expect(declined.text).not.toContain('#### Substances');
    // Languages are not indexing, and stay.
    expect((declined.article as IndexedOut).languages).toStrictEqual(['eng']);

    stage(DAPA_HF);
    const kept = (await fetchArticles('31535829')).article as IndexedOut;
    expect(kept.meshTerms).toHaveLength(1);
    expect(kept.chemicals).toHaveLength(6);
  });

  it('returns the German original title under the translated heading (PMID 34463784)', async () => {
    stage(GERMAN);
    const { article, text } = await fetchArticles('34463784');
    const out = article as IndexedOut;
    expect(out.languages).toStrictEqual(['ger']);
    expect(out.vernacularTitle).toBe('Neues zur Diagnostik und Therapie der Herzinsuffizienz.');
    expect(out).not.toHaveProperty('chemicals');

    expect(text).toContain(
      '\n### \\[Heart failure: news in diagnostics and therapy\\].\n**Original Title:** Neues zur Diagnostik und Therapie der Herzinsuffizienz.\n',
    );
    expect(text).toContain('\n**Language:** ger\n');
    expect(text).not.toContain('#### Substances');
    const read = readCommonMark(text);
    expect(read).toContain(
      '⟨strong⟩Original Title:⟨/strong⟩ Neues zur Diagnostik und Therapie der Herzinsuffizienz.',
    );
  });

  it("lists both languages of PMID 43020712 in NCBI's order", async () => {
    stage(indexed('43020712', '<Language>eng</Language><Language>spa</Language>'));
    const { article, text } = await fetchArticles('43020712');
    expect((article as IndexedOut).languages).toStrictEqual(['eng', 'spa']);
    expect(text).toContain('\n**Language:** eng, spa\n');
  });

  it("returns PMID 41939518's original title with its markup flattened on both surfaces", async () => {
    stage(FRENCH);
    const { article, text } = await fetchArticles('41939518');
    const title =
      'Vascularite cérébrale à Mycobacterium tuberculosis: à propos d’un cas pédiatrique.';
    expect((article as IndexedOut).vernacularTitle).toBe(title);
    expect(text).toContain(`**Original Title:** ${title}\n`);
  });

  it('carries languages but never chemicals on a Bookshelf record', async () => {
    stage(GENEREVIEWS_CHAPTER_XML);
    const { article, text } = await fetchArticles('20301425');
    expect((article as IndexedOut).languages).toStrictEqual(['eng']);
    expect(article).not.toHaveProperty('chemicals');
    expect(article).not.toHaveProperty('vernacularTitle');
    expect(text).toContain('\n**Language:** eng\n');
  });

  it('has no languages key, and no Language line, for a record listing none', async () => {
    stage(GENEREVIEWS_CHAPTER_XML.replace('<Language>eng</Language>', ''));
    const { article, text } = await fetchArticles('20301425');
    expect(article).not.toHaveProperty('languages');
    expect(text).not.toContain('**Language:**');
  });

  it('counts the three fields in the maxResponseCharacters size of their article', async () => {
    const both = indexed(
      '31535829',
      '<Language>ger</Language><VernacularTitle>Neues zur Diagnostik und Therapie der Herzinsuffizienz.</VernacularTitle>',
      DAPA_HF_CHEMICALS,
    );
    stage(both);
    const { article } = await fetchArticles('31535829');
    const { chemicals, languages, vernacularTitle, ...without } = article as IndexedOut;
    expect([chemicals?.length, languages, vernacularTitle]).toStrictEqual([
      6,
      ['ger'],
      'Neues zur Diagnostik und Therapie der Herzinsuffizienz.',
    ]);

    stage(both);
    const result = await runToolContract(fetchArticlesTool, {
      pmids: ['31535829'],
      includeGrants: true,
      maxResponseCharacters: JSON.stringify(without).length,
    });
    const structured = result.structuredContent as {
      articles: unknown[];
      deferred: { ids: string[]; nextDeferredCharacters: number };
    };
    expect(structured.articles).toStrictEqual([]);
    expect(structured.deferred.ids).toStrictEqual(['31535829']);
    expect(structured.deferred.nextDeferredCharacters).toBe(JSON.stringify(article).length);
  });

  it('renders a substance name, registry number and original title that read as Markdown back as written', async () => {
    stage(
      indexed(
        '40000295',
        '<Language>ger</Language><VernacularTitle>Über _Aedes_ und *Culex* [x](y).</VernacularTitle>',
        '<ChemicalList><Chemical><RegistryNumber>EC 3.1.1.-</RegistryNumber><NameOfSubstance UI="C000001">*N*-acetyl [x](y)</NameOfSubstance></Chemical><Chemical><RegistryNumber>0</RegistryNumber><NameOfSubstance UI="D000002"># 2,4-D</NameOfSubstance></Chemical></ChemicalList>',
      ),
    );
    const { article, text } = await fetchArticles('40000295');
    const out = article as IndexedOut;
    expect(out.vernacularTitle).toBe('Über _Aedes_ und *Culex* [x](y).');
    expect(out.chemicals?.map((c) => c.name)).toStrictEqual(['*N*-acetyl [x](y)', '# 2,4-D']);

    const read = readCommonMark(text);
    expect(read).toContain('⟨strong⟩Original Title:⟨/strong⟩ Über _Aedes_ und *Culex* [x](y).');
    expect(read).toContain('*N*-acetyl [x](y) [C000001] — Registry Number: EC 3.1.1.-');
    expect(read).toContain('# 2,4-D [D000002]');
    // The record's own headings are h2, h3 and h4, and its only links its URLs.
    expect(read).not.toMatch(/⟨em⟩|⟨a href=y⟩|⟨heading_open h1⟩/);
  });
});

describe('abstracts beside the main one (#367)', () => {
  interface AbstractsOut extends ArticleOut {
    abstractText?: string;
    otherAbstracts?: { language?: string; text: string; type: string }[];
  }

  /** PMID 39882688 with `other` in place of its one `OtherAbstract`. */
  const withOther = (other: string) =>
    PLAIN_LANGUAGE_SUMMARY_XML.replace(/<OtherAbstract .*<\/OtherAbstract>/s, other);

  /** Every `####` section of `text` as `[heading, body]`, in order. */
  const sectionsOf = (text: string) =>
    text
      .split(/^#### /m)
      .slice(1)
      .map((section) => {
        const end = section.indexOf('\n');
        return [section.slice(0, end), section.slice(end + 1).trimEnd()];
      });

  it('returns a plain-language summary where there is no abstract, on both surfaces (PMID 39882688)', async () => {
    stage(PLAIN_LANGUAGE_SUMMARY_XML);
    const { article, text } = await fetchArticles('39882688');
    const out = article as AbstractsOut;
    expect(out).not.toHaveProperty('abstractText');
    expect(out.otherAbstracts).toHaveLength(1);
    const [summary] = out.otherAbstracts ?? [];
    expect([summary?.type, summary?.language]).toStrictEqual(['plain-language-summary', 'eng']);
    expect(summary?.text).toMatch(
      /^What is this summary about\? This is a plain language summary of a clinical research study\./,
    );
    expect(summary?.text).toMatch(/approved for use in Japanese people with NSCLC\.$/);

    expect(sectionsOf(text)).toStrictEqual([
      ['Other Abstract (plain-language-summary, eng)', summary?.text],
    ]);
  });

  it("renders each language under its own heading after the abstract, in PubMed's order (PMID 41180283)", async () => {
    stage(FIVE_LANGUAGES_XML);
    const { article, text } = await fetchArticles('41180283', { includeGrants: false });
    const out = article as AbstractsOut;
    const sections = sectionsOf(text);
    expect(sections.map(([heading]) => heading)).toStrictEqual([
      'Abstract',
      'Other Abstract (Publisher, fre)',
      'Other Abstract (Publisher, spa)',
      'Other Abstract (Publisher, ara)',
      'Other Abstract (Publisher, chi)',
      'Other Abstract (Publisher, rus)',
    ]);
    // No character of these texts needs an escape, so each body is the value itself.
    expect(sections.map(([, body]) => body)).toStrictEqual([
      out.abstractText,
      ...(out.otherAbstracts?.map((o) => o.text) ?? []),
    ]);
    expect(text).toMatch(
      /#### Other Abstract \(Publisher, fre\)\nOBJECTIF: Évaluer la qualité [^\n]+\n\nMÉTHODES: Nous avons effectué /,
    );

    // Arabic and Chinese read back whole, each labelled section its own paragraph.
    const read = readCommonMark(text);
    expect(read).toContain('الغرض تقييم جودة المبادئ التوجيهية العالمية المتعلقة بالصداع');
    expect(read).toContain('的质量。.\n\n方法: 我们搜索了 31 个电子数据库和 15 个指南资源库');
    expect(read).not.toMatch(/⟨em⟩|⟨code|⟨ul|⟨ol/);
  });

  it('returns both of two near-identical entries (PMID 39028172)', async () => {
    stage(NEAR_DUPLICATE_ABSTRACTS_XML);
    const { article, text } = await fetchArticles('39028172');
    const entries = (article as AbstractsOut).otherAbstracts ?? [];
    expect(entries.map((o) => o.text.slice(0, 14))).toStrictEqual([
      'RésuméL’enzyme',
      'L’enzyme méthy',
    ]);
    expect(
      sectionsOf(text).filter(([heading]) => heading === 'Other Abstract (Publisher, fre)'),
    ).toHaveLength(2);
  });

  it('names no language in the heading of an entry PubMed gives none', async () => {
    stage(
      withOther(
        '<OtherAbstract Type="Publisher"><AbstractText>Texte.</AbstractText></OtherAbstract>',
      ),
    );
    const { article, text } = await fetchArticles('39882688');
    expect((article as AbstractsOut).otherAbstracts).toStrictEqual([
      { type: 'Publisher', text: 'Texte.' },
    ]);
    expect(sectionsOf(text)).toStrictEqual([['Other Abstract (Publisher)', 'Texte.']]);
  });

  it('renders a type, language and text that read as Markdown back as written', async () => {
    stage(
      withOther(
        '<OtherAbstract Type="*PIP*" Language="[x](y)"><AbstractText># But&#xa;- *Aedes* et _Culex_, [x](y)</AbstractText><AbstractText Label="1.">&amp;lt;CD20&amp;gt; &amp;amp;amp; suite</AbstractText></OtherAbstract>',
      ),
    );
    const { article, text } = await fetchArticles('39882688');
    expect((article as AbstractsOut).otherAbstracts).toStrictEqual([
      {
        type: '*PIP*',
        language: '[x](y)',
        text: '# But\n- *Aedes* et _Culex_, [x](y)\n\n1.: <CD20> &amp; suite',
      },
    ]);
    const read = readCommonMark(text);
    expect(read).toContain('Other Abstract (*PIP*, [x](y))');
    expect(read).toContain('# But\n- *Aedes* et _Culex_, [x](y)');
    expect(read).toContain('1.: <CD20> &amp; suite');
    expect(read).not.toMatch(/⟨em⟩|⟨a href=y⟩|⟨heading_open h1⟩|⟨li⟩/);
  });

  it('has neither the field nor a heading for a record without one', async () => {
    for (const xml of [FULL, GENEREVIEWS_CHAPTER_XML]) {
      stage(xml);
      const { article, text } = await fetchArticles('40000002');
      expect(article).not.toHaveProperty('otherAbstracts');
      expect(text).not.toContain('Other Abstract');
    }
  });

  it('counts the entries in the maxResponseCharacters size of their article', async () => {
    stage(FIVE_LANGUAGES_XML);
    const { article } = await fetchArticles('41180283');
    const { otherAbstracts, ...without } = article as AbstractsOut;
    expect(otherAbstracts).toHaveLength(5);

    stage(FIVE_LANGUAGES_XML);
    const result = await runToolContract(fetchArticlesTool, {
      pmids: ['41180283'],
      includeGrants: true,
      maxResponseCharacters: JSON.stringify(without).length,
    });
    const structured = result.structuredContent as {
      articles: unknown[];
      deferred: { ids: string[]; nextDeferredCharacters: number };
    };
    expect(structured.articles).toStrictEqual([]);
    expect(structured.deferred.ids).toStrictEqual(['41180283']);
    expect(structured.deferred.nextDeferredCharacters).toBe(JSON.stringify(article).length);
  });

  it('leaves every citation without them, the RIS AB line included', async () => {
    stage(PLAIN_LANGUAGE_SUMMARY_XML);
    const summaryOnly = await cite('39882688');
    expect(summaryOnly.citations.ris).not.toMatch(/^(?:AB|N2) {2}- /m);
    expect(summaryOnly.text).not.toContain('What is this summary about?');

    stage(FIVE_LANGUAGES_XML);
    const { citations, text } = await cite('41180283');
    expect(citations.ris?.match(/^(?:AB|N2) {2}- [^:]+: \w+ \w+/gm)).toStrictEqual([
      'AB  - OBJECTIVE: To evaluate',
    ]);
    expect(text).not.toContain('OBJECTIF');
  });
});

describe('the conflict-of-interest statement and supplementary concepts (#368)', () => {
  interface StatedOut extends ArticleOut {
    coiStatement?: string;
    meshTerms?: unknown[];
    supplementaryConcepts?: { name: string; type: string; ui: string }[];
  }

  const HEADING = '#### Conflict of Interest Statement';

  it('returns both on both surfaces, the concept with the MeSH indexing (PMID 43176013)', async () => {
    stage(PROTOCOL_CONCEPT_XML);
    const { article, text } = await fetchArticles('43176013');
    const out = article as StatedOut;
    expect(out.coiStatement).toBe('The authors declare no conflicts of interest.');
    expect(out.supplementaryConcepts).toStrictEqual([
      { name: 'IFL protocol', type: 'Protocol', ui: 'C480833' },
    ]);
    expect(text).toContain(
      '\n#### Supplementary Concepts\nFind other records listing a concept with `pubmed_search_articles` for `"<name>"[nm]`.\n- IFL protocol [C480833] — Type: Protocol\n',
    );
    expect(text).toMatch(
      new RegExp(`\\n${HEADING}\\nThe authors declare no conflicts of interest\\.$`),
    );
    expect(text.match(/^#### .*/gm)).toStrictEqual([
      '#### MeSH Terms',
      '#### Supplementary Concepts',
      '#### Substances',
      '#### Grants',
      HEADING,
    ]);
  });

  it('returns the statement only under includeMesh: false', async () => {
    stage(PROTOCOL_CONCEPT_XML);
    const { article, text } = await fetchArticles('43176013', { includeMesh: false });
    expect(article).not.toHaveProperty('supplementaryConcepts');
    expect(text).not.toContain('Supplementary Concepts');
    expect((article as StatedOut).coiStatement).toBe(
      'The authors declare no conflicts of interest.',
    );
    expect(text).toContain(`${HEADING}\nThe authors declare no conflicts of interest.`);
  });

  it("lists two concepts in PubMed's order (PMID 43094293)", async () => {
    stage(TWO_CONCEPTS_XML);
    const { text } = await fetchArticles('43094293');
    expect(text).toContain(
      '\n- COVID-19 breakthrough infections [C000718127] — Type: Disease\n- SARS-CoV-2 variants [C000711908] — Type: Organism\n',
    );
  });

  it('keeps the blank lines between the authors of a statement (PMID 27099817)', async () => {
    stage(PER_AUTHOR_STATEMENT_XML);
    const { article, text } = await fetchArticles('27099817');
    const statement = (article as StatedOut).coiStatement ?? '';
    expect(statement.split('\n\n').map((line) => line.split(',')[0])).toStrictEqual([
      'Disclosures Bradley S. Duhon',
      'Daniel J. Cher',
      'Kathryn D. Wine',
      'Don A. Kovalsky',
      'Harry Lockstadt',
    ]);
    expect(text.endsWith(`\n${HEADING}\n${statement}`)).toBe(true);
    expect(readCommonMark(text)).toContain(
      'Daniel J. Cher, Employee: SI-BONE\n\nKathryn D. Wine, Employee: SI-BONE\n\nDon A. Kovalsky',
    );
  });

  it('has neither field, and neither heading, for a record without them (PMID 33395387)', async () => {
    stage(NO_STATEMENT_XML);
    const { article, text } = await fetchArticles('33395387');
    expect((article as StatedOut).meshTerms).toHaveLength(18);
    expect(article).not.toHaveProperty('coiStatement');
    expect(article).not.toHaveProperty('supplementaryConcepts');
    expect(text).not.toMatch(/Conflict of Interest|Supplementary Concepts/);
  });

  it('renders a statement and a concept that read as Markdown back as written', async () => {
    stage(
      PROTOCOL_CONCEPT_XML.replace('>IFL protocol<', '># *IFL* [x](y)<')
        .replace('Type="Protocol" UI="C480833"', 'Type="_Protocol_" UI="C48*0833"')
        .replace(
          '<CoiStatement>The authors declare no conflicts of interest.</CoiStatement>',
          '<CoiStatement># A.B.&#xa;- *paid* by &lt;X&gt; [x](y)&#xa;&#xa;1. C.D. &amp;amp;lt; none</CoiStatement>',
        ),
    );
    const { article, text } = await fetchArticles('43176013');
    const out = article as StatedOut;
    expect(out.supplementaryConcepts).toStrictEqual([
      { name: '# *IFL* [x](y)', type: '_Protocol_', ui: 'C48*0833' },
    ]);
    expect(out.coiStatement).toBe('# A.B.\n- *paid* by <X> [x](y)\n\n1. C.D. &lt; none');
    const read = readCommonMark(text);
    expect(read).toContain('# *IFL* [x](y) [C48*0833] — Type: _Protocol_');
    expect(read).toContain('# A.B.\n- *paid* by <X> [x](y)\n\n1. C.D. &lt; none');
    expect(read).not.toMatch(/⟨em⟩|⟨a href=y⟩|⟨heading_open h1⟩|⟨ordered/);
  });

  it('counts both in the maxResponseCharacters size of their article', async () => {
    stage(PROTOCOL_CONCEPT_XML);
    const { article } = await fetchArticles('43176013');
    const { coiStatement, supplementaryConcepts, ...without } = article as StatedOut;
    expect([coiStatement?.length, supplementaryConcepts?.length]).toStrictEqual([45, 1]);

    stage(PROTOCOL_CONCEPT_XML);
    const result = await runToolContract(fetchArticlesTool, {
      pmids: ['43176013'],
      includeGrants: true,
      maxResponseCharacters: JSON.stringify(without).length,
    });
    const structured = result.structuredContent as {
      articles: unknown[];
      deferred: { nextDeferredCharacters: number };
    };
    expect(structured.articles).toStrictEqual([]);
    expect(structured.deferred.nextDeferredCharacters).toBe(JSON.stringify(article).length);
  });

  it('leaves both out of every citation', async () => {
    stage(PROTOCOL_CONCEPT_XML);
    const { text } = await cite('43176013');
    expect(text).toContain('KW  - Colorectal Neoplasms');
    expect(text).not.toMatch(/conflicts of interest|IFL protocol/);
  });
});

describe("the record's indexing and publication status (#327)", () => {
  interface StatusOut extends ArticleOut {
    indexingMethod?: string;
    indexingStatus?: string;
    pmid?: string;
    publicationStatus?: string;
  }

  /** PMID 31535829's own status values on a journal record. */
  const DAPA_HF = withStatus(
    '31535829',
    '<MedlineCitation Status="MEDLINE" Owner="NLM" IndexingMethod="Manual">',
    'ppublish',
  );
  /** PMID 43096737's own status values: not indexed for MEDLINE, so no IndexingMethod. */
  const NOT_MEDLINE = withStatus(
    '43096737',
    '<MedlineCitation Status="PubMed-not-MEDLINE" Owner="NLM">',
    'ppublish',
  );

  const statusOf = (article: StatusOut) => ({
    indexingStatus: article.indexingStatus,
    indexingMethod: article.indexingMethod,
    publicationStatus: article.publicationStatus,
  });
  const recordTypeLines = (text: string) =>
    text.split('\n').filter((line) => line.startsWith('**Record Type:**'));

  it('returns MEDLINE, Manual and ppublish for PMID 31535829 on both surfaces', async () => {
    stage(DAPA_HF);
    const { article, text } = await fetchArticles('31535829');
    expect(statusOf(article)).toStrictEqual({
      indexingStatus: 'MEDLINE',
      indexingMethod: 'Manual',
      publicationStatus: 'ppublish',
    });
    expect(recordTypeLines(text)).toStrictEqual([
      '**Record Type:** journal-article · **Indexing Status:** MEDLINE · **Indexing Method:** Manual · **Publication Status:** ppublish',
    ]);
  });

  it('returns Publisher and aheadofprint for PMID 43055705, with no indexingMethod on either surface', async () => {
    stage(AHEAD_OF_PRINT_XML);
    const { article, text } = await fetchArticles('43055705');
    const out = article as StatusOut;
    expect(out.indexingStatus).toBe('Publisher');
    expect(out.publicationStatus).toBe('aheadofprint');
    expect(out).not.toHaveProperty('indexingMethod');
    expect(recordTypeLines(text)).toStrictEqual([
      '**Record Type:** journal-article · **Indexing Status:** Publisher · **Publication Status:** aheadofprint',
    ]);
    expect(text).not.toContain('Indexing Method');
  });

  it('returns PubMed-not-MEDLINE for PMID 43096737 with no indexingMethod, never an empty one', async () => {
    stage(NOT_MEDLINE);
    const { article, text } = await fetchArticles('43096737');
    expect(article).not.toHaveProperty('indexingMethod');
    expect(statusOf(article)).toStrictEqual({
      indexingStatus: 'PubMed-not-MEDLINE',
      indexingMethod: undefined,
      publicationStatus: 'ppublish',
    });
    expect(recordTypeLines(text)).toStrictEqual([
      '**Record Type:** journal-article · **Indexing Status:** PubMed-not-MEDLINE · **Publication Status:** ppublish',
    ]);
  });

  it('returns ppublish and neither indexing field for the Bookshelf chapter PMID 20301340', async () => {
    stage(GENEREVIEWS_ALZHEIMER_CHAPTER_XML);
    const { article, text } = await fetchArticles('20301340');
    expect((article as StatusOut).publicationStatus).toBe('ppublish');
    expect(article).not.toHaveProperty('indexingStatus');
    expect(article).not.toHaveProperty('indexingMethod');
    expect(recordTypeLines(text)).toStrictEqual([
      '**Record Type:** book-chapter · **Publication Status:** ppublish',
    ]);
    expect(text).not.toContain('Indexing');
  });

  it("renders each record's own values, and a record carrying none unchanged, in one response", async () => {
    const BARE = withStatus('40000327', '<MedlineCitation Owner="NLM">', null);
    stage(DAPA_HF, AHEAD_OF_PRINT_XML, BARE, GENEREVIEWS_ALZHEIMER_CHAPTER_XML);
    const result = await runToolContract(fetchArticlesTool, {
      pmids: ['31535829', '43055705', '40000327', '20301340'],
    });
    const { articles } = result.structuredContent as { articles: StatusOut[] };
    expect(
      articles.map((a) => [a.pmid, a.indexingStatus, a.indexingMethod, a.publicationStatus]),
    ).toStrictEqual([
      ['31535829', 'MEDLINE', 'Manual', 'ppublish'],
      ['43055705', 'Publisher', undefined, 'aheadofprint'],
      ['40000327', undefined, undefined, undefined],
      ['20301340', undefined, undefined, 'ppublish'],
    ]);
    expect(articles[2]).not.toHaveProperty('indexingStatus');
    expect(articles[2]).not.toHaveProperty('publicationStatus');

    const text = result.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('\n');
    expect(recordTypeLines(text)).toStrictEqual([
      '**Record Type:** journal-article · **Indexing Status:** MEDLINE · **Indexing Method:** Manual · **Publication Status:** ppublish',
      '**Record Type:** journal-article · **Indexing Status:** Publisher · **Publication Status:** aheadofprint',
      '**Record Type:** journal-article',
      '**Record Type:** book-chapter · **Publication Status:** ppublish',
    ]);
  });

  it('renders status values that read as Markdown back as written', async () => {
    stage(
      withStatus(
        '40000328',
        '<MedlineCitation Status="*In*-Process_" Owner="NLM" IndexingMethod="[x](y)">',
        '`aheadofprint`',
      ),
    );
    const { article, text } = await fetchArticles('40000328');
    expect(statusOf(article)).toStrictEqual({
      indexingStatus: '*In*-Process_',
      indexingMethod: '[x](y)',
      publicationStatus: '`aheadofprint`',
    });
    expect(readCommonMark(text)).toContain(
      '⟨strong⟩Record Type:⟨/strong⟩ journal-article · ⟨strong⟩Indexing Status:⟨/strong⟩ *In*-Process_ · ⟨strong⟩Indexing Method:⟨/strong⟩ [x](y) · ⟨strong⟩Publication Status:⟨/strong⟩ `aheadofprint`',
    );
  });

  it('counts the three fields in the maxResponseCharacters size of their article', async () => {
    stage(DAPA_HF);
    const { article } = await fetchArticles('31535829');
    const { indexingStatus, indexingMethod, publicationStatus, ...without } = article as StatusOut;
    expect([indexingStatus, indexingMethod, publicationStatus]).toStrictEqual([
      'MEDLINE',
      'Manual',
      'ppublish',
    ]);

    const result = await runToolContract(fetchArticlesTool, {
      pmids: ['31535829'],
      includeGrants: true,
      maxResponseCharacters: JSON.stringify(without).length,
    });
    const structured = result.structuredContent as {
      articles: unknown[];
      deferred: { ids: string[]; nextDeferredCharacters: number };
    };
    expect(structured.articles).toStrictEqual([]);
    expect(structured.deferred.ids).toStrictEqual(['31535829']);
    expect(structured.deferred.nextDeferredCharacters).toBe(JSON.stringify(article).length);
  });

  it('cites the ahead-of-print PMID 43055705 without provisional pagination across all five pubmed_format_citations styles', async () => {
    // Ahead-of-print records with no volume omit provisional pagination and pii locators
    // across all five styles, with APA's advance-online note and Vancouver's Epub note (#332, #341).
    const apa =
      'Tadesse, A. (2026). Overview of Cardiac Cirrhosis. *JACC. Case Reports*. Advance online publication. https://doi.org/10.1016/j.jaccas.2026.111214';
    const mla =
      'Tadesse, Abilo. "Overview of Cardiac Cirrhosis." *JACC. Case Reports*, 2026. https://doi.org/10.1016/j.jaccas.2026.111214.';
    const bibtex = [
      '@article{pmid43055705,',
      '  author   = {{Tadesse}, Abilo},',
      '  title    = {{Overview of Cardiac Cirrhosis}},',
      '  journal  = {JACC. Case reports},',
      '  year     = {2026},',
      '  issn     = {2666-0849},',
      '  doi      = {10.1016/j.jaccas.2026.111214},',
      '  pmid     = {43055705},',
      '  keywords = {{acute heart failure}, {atrial septal defect}, {echocardiography}, {mitral valve}, {right-sided catheterization}, {tricuspid valve}}',
      '}',
    ].join('\n');
    const ris = [
      'TY  - JOUR',
      'AU  - Tadesse, Abilo',
      'TI  - Overview of Cardiac Cirrhosis',
      'JF  - JACC. Case reports',
      'JO  - JACC Case Rep',
      'PY  - 2026',
      'SN  - 2666-0849',
      'DO  - 10.1016/j.jaccas.2026.111214',
      'AN  - 43055705',
      'UR  - https://pubmed.ncbi.nlm.nih.gov/43055705/',
      'KW  - acute heart failure',
      'KW  - atrial septal defect',
      'KW  - echocardiography',
      'KW  - mitral valve',
      'KW  - right-sided catheterization',
      'KW  - tricuspid valve',
      'ER  - ',
    ].join('\n');
    const vancouver =
      'Tadesse A. Overview of Cardiac Cirrhosis. JACC Case Rep. 2026. doi: 10.1016/j.jaccas.2026.111214. Epub ahead of print.';

    stage(AHEAD_OF_PRINT_XML);
    const result = await runToolContract(formatCitationsTool, {
      pmids: ['43055705'],
      format: ['apa', 'mla', 'bibtex', 'ris', 'vancouver'],
    });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toStrictEqual({
      citations: [
        {
          pmid: '43055705',
          title: 'Overview of Cardiac Cirrhosis.',
          citations: { apa, mla, bibtex, ris, vancouver },
        },
      ],
      totalSubmitted: 1,
      totalFormatted: 1,
    });
    expect(result.content).toStrictEqual([
      {
        type: 'text',
        text: [
          '# PubMed Citations',
          '**Formatted:** 1/1',
          '',
          '## PMID 43055705',
          '**Overview of Cardiac Cirrhosis.**',
          '',
          '### APA',
          apa,
          '',
          '### MLA',
          mla,
          '',
          '### BIBTEX',
          '```bibtex',
          bibtex,
          '```',
          '',
          '### RIS',
          '```ris',
          ris,
          '```',
          '',
          '### VANCOUVER',
          vancouver,
        ].join('\n'),
      },
    ]);
  });
});
