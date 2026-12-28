/**
 * @fileoverview End-to-end coverage for how `pubmed_fetch_fulltext` titles,
 * budgets, and points body content, run through the real JATS parser, the real
 * NcbiService, and the real handler behind a stubbed global fetch serving a
 * fixture shaped like PMC13546078: a `<body>` that opens with a titled
 * `<def-list>` outside any `<sec>`, a Methods section carried by five labelled
 * subsections, and a figure whose `<graphic>`s sit under `<alternatives>`.
 *
 * Nothing here mocks the parser or the budget pass, so each assertion runs the
 * code it describes: a body-level block's own `<title>` becoming its section's
 * title (#148), word-boundary cuts and dropped subsections under
 * `maxCharacters` (#143), and a figure pointer resolved under `<alternatives>`
 * (#142). The `<alternatives>` figure shape did not occur in a ~2,000-figure
 * live sample, so its markup is built from the JATS content model rather than
 * copied from a record.
 * @module tests/mcp-server/tools/definitions/fetch-fulltext-jats-sections.test
 */

import { createMockContext, getEnrichment } from '@cyanheads/mcp-ts-core/testing';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { textBlocks } from '../../../_helpers.js';
import { stubPmcFileLookup } from '../../../services/pmc-files/_lookup-stub.js';

vi.mock('@cyanheads/mcp-ts-core/utils', async () => {
  const actual = await vi.importActual<typeof import('@cyanheads/mcp-ts-core/utils')>(
    '@cyanheads/mcp-ts-core/utils',
  );
  return {
    ...actual,
    logger: { debug: vi.fn(), info: vi.fn(), notice: vi.fn(), warning: vi.fn(), error: vi.fn() },
    requestContextService: { createRequestContext: vi.fn(() => ({ requestId: 'test' })) },
  };
});

// Before the tool modules load: the fulltext tool reads the server config at import time.
vi.stubEnv('NCBI_API_KEY', '');
vi.stubEnv('NCBI_REQUEST_DELAY_MS', '50');
vi.stubEnv('EUROPEPMC_ENABLED', 'false');
vi.stubEnv('UNPAYWALL_EMAIL', '');

const { initNcbiService } = await import('@/services/ncbi/ncbi-service.js');
const { fetchFulltextTool } = await import('@/mcp-server/tools/definitions/fetch-fulltext.tool.js');

stubPmcFileLookup();

const STUDY_DESIGN =
  'The transitivity assumption (a prerequisite for valid indirect comparisons) was assessed by comparing effect modifiers across comparisons.';
const SEARCH = 'We searched PubMed, Embase, and the Cochrane Library from inception to June 2025.';
const ELIGIBILITY =
  'Randomized trials comparing bariatric surgery with GLP-1 receptor agonists were eligible.';
const SELECTION =
  'Two reviewers screened records independently and extracted outcome data in duplicate.';
const STATISTICS =
  'A frequentist network meta-analysis estimated hazard ratios with random effects.';
const INTRO = 'Obesity is a major global health issue and a driver of cardiovascular risk.';

const subsection = (label: string, title: string, text: string) =>
  `<sec><label>${label}</label><title>${title}</title><p>${text}</p></sec>`;

/** PMC13546078's body shape, trimmed. */
const ARTICLE = `<article article-type="research-article"><front><article-meta>
<article-id pub-id-type="pmcid">PMC13546078</article-id>
<title-group><article-title>Bariatric surgery versus GLP-1 receptor agonists</article-title></title-group>
<abstract><p>Background: Obesity, a major global health issue, is linked to cardiovascular events.</p></abstract>
</article-meta></front><body>
<def-list list-content="abbreviations"><title>Abbreviations</title>
<def-item><term>BS</term><def><p>bariatric surgery</p></def></def-item>
<def-item><term>CV</term><def><p>cardiovascular</p></def></def-item>
<def-item><term>NMA</term><def><p>network meta-analysis</p></def></def-item>
</def-list>
<sec><label>1</label><title>Introduction</title><p>${INTRO}</p></sec>
<sec><label>2</label><title>Methods</title>
${subsection('2.1', 'Study Design', STUDY_DESIGN)}
${subsection('2.2', 'Search Strategy', SEARCH)}
${subsection('2.3', 'Eligibility Criteria', ELIGIBILITY)}
${subsection('2.4', 'Study Selection and Data Collection and Extraction', SELECTION)}
${subsection('2.5', 'Statistical Analysis', STATISTICS)}
</sec>
<sec><label>3</label><title>Results</title><p>Twelve trials met the inclusion criteria.</p>
<fig id="Fig1"><label>Figure 1</label><caption><p>Network of treatment comparisons.</p></caption>
<alternatives>
<graphic xlink:href="edm2-70311-g001.tif" specific-use="print" mimetype="image" mime-subtype="tiff"/>
<graphic xlink:href="edm2-70311-g001.jpg" specific-use="web" mimetype="image" mime-subtype="jpeg"/>
</alternatives></fig>
</sec>
</body></article>`;

/** Characters the abbreviations list contributes once its title is lifted out. */
const ABBREVIATIONS_TEXT =
  '- BS — bariatric surgery\n- CV — cardiovascular\n- NMA — network meta-analysis';

/** A section title carrying every Markdown delimiter the inline escape handles. */
const MARKUP_TITLE = 'Assessment of *risk*, `dose` and _exposure_ [draft]';

/**
 * The four title shapes #169 names, in one body: a titled body-level box
 * holding figures — one directly, one in a `<sec>` the box flattens into its
 * text — a titled section holding a box whose caption has a title and a
 * paragraph, and an untitled `<sec>` wrapping a titled `<def-list>`
 * (PMC12696417's shape) — plus a titled `<sec>` around a titled `<def-list>`,
 * which keeps its own title.
 */
const TITLES_ARTICLE = `<article article-type="research-article"><front><article-meta>
<article-id pub-id-type="pmcid">PMC12696417</article-id>
<title-group><article-title>Safety of a feed additive</article-title></title-group>
</article-meta></front><body>
<boxed-text id="box0"><caption><title>Key points</title><p>What the panel concluded.</p></caption>
<p>The additive is safe for the target species.</p>
<fig id="BoxFig1"><label>Figure B1</label><caption><p>Exposure pathways.</p></caption><graphic xlink:href="box-fig1.jpg"/></fig>
<sec><title>Uncertainties</title><p>Data gaps remain.</p><fig id="BoxFig2"><label>Figure B2</label><graphic xlink:href="box-fig2.jpg"/></fig></sec>
</boxed-text>
<sec><label>1</label><title>${MARKUP_TITLE}</title><p>Assessment text.</p>
<boxed-text id="box1"><caption><title>Box 1</title><p>Summary.</p></caption><p>Box body.</p></boxed-text>
</sec>
<sec><def-list list-content="abbreviations"><title>ABBREVIATIONS</title>
<def-item><term>ANOVA</term><def><p>analysis of variance</p></def></def-item>
<def-item><term>BW</term><def><p>body weight</p></def></def-item>
</def-list></sec>
<sec><title>Glossary</title><def-list><title>Terms</title>
<def-item><term>CAS</term><def><p>Chemical Abstracts Service</p></def></def-item>
</def-list></sec>
</body></article>`;

/** PMC10727567's repeated frameshift variant, in prose two subsection levels deep (#255). */
const VARIANT = 'Both alleles carried p.His252Glnfs*21 and p.His252Glnfs*21 in exon 4.';
const NESTED_ARTICLE = `<article article-type="case-report"><front><article-meta>
<article-id pub-id-type="pmcid">PMC10727567</article-id>
<title-group><article-title>A frameshift in two siblings</article-title></title-group>
</article-meta></front><body>
<sec><title>Results</title><p>Sizes were 41*47 mm and 10*8*6 mm.</p>
<sec><title>Genetics</title><p>Sequencing of TP53_mutant and NM_003482.3 lines.</p>
<sec><title>Variants</title><p>${VARIANT}</p></sec></sec></sec>
</body></article>`;

/** PMC13037964's five body sections, by title and text, trimmed. */
const PLOS_BODY: [string, string][] = [
  ['Introduction', 'Medulloblastoma is the most common malignant brain tumor of childhood.'],
  ['Materials and methods', 'Expression profiles were downloaded and normalized.'],
  ['Results', 'Six hub genes separated the risk groups.'],
  ['Discussion', 'The signature stratified survival in two cohorts.'],
  ['Supporting information', 'S1 Table lists the primers.'],
];
const PLOS_ACK = 'We thank the GEO contributors.';
const PLOS_DATA =
  'The data underlying the results presented in the study are available from the Gene Expression Omnibus repository (GSE298690).';

/**
 * PMC13037964's shape: PLOS deposits its Data Availability statement as a
 * `<notes>` in `<front>`, after `<article-meta>`, and its acknowledgments in
 * `<back>` (#340).
 */
const PLOS_ARTICLE = `<article article-type="research-article"><front><article-meta>
<article-id pub-id-type="pmcid">PMC13037964</article-id>
<title-group><article-title>A six-gene signature for medulloblastoma</article-title></title-group>
</article-meta><notes><title>Data Availability</title><p>${PLOS_DATA}</p></notes></front><body>
${PLOS_BODY.map(([title, text]) => `<sec><title>${title}</title><p>${text}</p></sec>`).join('\n')}
</body><back><ack><p>${PLOS_ACK}</p></ack>
<ref-list><ref id="R1"><mixed-citation>Alpha A. A study. 2020.</mixed-citation></ref></ref-list></back></article>`;

/** PMC8963249's shape: a Cochrane record with a front status note and no `<body>` (#340). */
const BODYLESS_NOTE_ARTICLE = `<article article-type="review-article"><front><article-meta>
<article-id pub-id-type="pmcid">PMC8963249</article-id>
<title-group><article-title>Interventions for a condition</article-title></title-group>
<abstract><p>Background: an update.</p></abstract>
</article-meta><notes notes-type="status-note"><p>New search for studies and content updated (no change to conclusions)</p></notes></front></article>`;

/** PMC13810590's five back-matter statements by the type each declares, trimmed. */
const ACS_NOTES: [type: string, text: string][] = [
  ['data-availability', 'The data supporting this article are available on Zenodo.'],
  ['si', 'The Supporting Information is available free of charge.'],
  ['author-contributions', 'D.W. contributed to data curation and writing.'],
  ['funding-statement', 'The research was supported by project NU23-08-00307.'],
  ['conflict-of-interest', 'The authors declare no competing financial interest.'],
];
const [ACS_DATA, ACS_SI, ACS_AUTHORS, ACS_FUNDING, ACS_CONFLICT] = ACS_NOTES.map(
  ([, text]) => text,
);
const file = (id: string) =>
  `<supplementary-material id="${id}"><label>File ${id}</label><media xlink:href="${id}.pdf"/></supplementary-material>`;
const table = (id: string) =>
  `<table-wrap id="${id}"><label>Table ${id}</label><table><tbody><tr><td>Cell ${id}</td></tr></tbody></table></table-wrap>`;

/**
 * PMC13810590's shape: ACS heads none of its five closing statements, and names
 * each one's subject in `notes-type` alone. PMC adds the headed body section
 * that holds the supplementary file (#374).
 */
const ACS_ARTICLE = `<article article-type="research-article"><front><article-meta>
<article-id pub-id-type="pmcid">PMC13810590</article-id>
<title-group><article-title>Carbosilane dendrimers and vesicles</article-title></title-group>
</article-meta></front><body>
<sec><title>Introduction</title><p>Dendrimers carry nucleic acids.</p></sec>
<sec><title>Materials and Methods</title><p>Dendrimers were synthesized.</p></sec>
<sec sec-type="supplementary-material"><title>Supplementary Material</title>${file('sifile1')}</sec>
</body><back><ack><p>We thank the core facility.</p></ack>
${ACS_NOTES.map(([type, text]) => `<notes notes-type="${type}"><p>${text}</p></notes>`).join('\n')}
</back></article>`;

/**
 * Unheaded statements that hold tables and files, beside headed ones of the same
 * subjects: a typed note inside another, a footnote group that declares two
 * subjects, a front note, and a note headed `Support` (#374).
 */
const TYPED_ARTICLE = `<article article-type="research-article"><front><article-meta>
<article-id pub-id-type="pmcid">PMC13810591</article-id>
<title-group><article-title>Statements with files</article-title></title-group>
</article-meta><notes notes-type="data-availability"><p>Data on request.</p>${file('D1')}</notes></front><body>
<sec><title>Results</title><p>Result text.</p>${table('R1')}</sec>
</body><back>
<notes notes-type="si"><p>Two files.</p>${file('S1')}<sec><title>Movies</title><p>One movie.</p>${file('S2')}${table('S3')}</sec></notes>
<notes notes-type="funding-statement"><title>Support</title><p>Grant 1.</p>${table('F1')}</notes>
<fn-group><fn fn-type="COI-statement"><p>None declared.</p>${table('C1')}</fn><fn fn-type="supported-by"><p>Grant 2.</p></fn></fn-group>
<fn-group><fn fn-type="other"><p>A plain note.</p></fn></fn-group>
<sec><title>Declarations</title><notes notes-type="author-contributions"><p>All wrote.</p>${table('A1')}</notes>
<notes notes-type="COI-statement"><p>No conflicts.</p>${table('C2')}</notes></sec>
</back></article>`;

/**
 * Sections that share a title or a declared subject, each with a table and a file
 * of its own: a subsection under Methods and again under Results, as PMC12631470
 * heads both `Catalyst Characterization`, two appendices, and two unheaded notes.
 */
const REPEATED_ARTICLE = `<article article-type="research-article"><front><article-meta>
<article-id pub-id-type="pmcid">PMC13810592</article-id>
<title-group><article-title>One title, two sections</article-title></title-group>
</article-meta></front><body>
<sec><title>Materials and Methods</title><p>How.</p><sec><title>Characterization</title><p>Instruments.</p>${table('M1')}${file('M2')}</sec></sec>
<sec><title>Results</title><p>What.</p><sec><title>Characterization</title><p>Spectra.</p>${table('R1')}${file('R2')}</sec></sec>
</body><back>
<app-group><app><title>Protocol</title><p>One.</p>${table('A1')}${file('A2')}</app><app><title>Protocol</title><p>Two.</p>${table('B1')}${file('B2')}</app></app-group>
<notes notes-type="si"><p>First.</p>${table('S1')}${file('S2')}</notes>
<notes notes-type="si"><p>Second.</p>${table('T1')}${file('T2')}</notes>
</back></article>`;

/** PMC12771414's author note: ACS gives it the symbol of a footnote as its label, and no title. (#374) */
const LABELLED_NOTE_ARTICLE = `<article article-type="research-article"><front><article-meta>
<article-id pub-id-type="pmcid">PMC12771414</article-id>
<title-group><article-title>Circulating nucleic acids</article-title></title-group>
</article-meta></front><body><sec><title>Introduction</title><p>Nucleic acids circulate.</p></sec></body><back>
<notes notes-type="author-contributions"><label>§</label><p>Y.H. and C.J. contributed equally to this work.</p></notes>
<notes notes-type="conflict-of-interest"><p>The authors declare no competing financial interest.</p></notes>
</back></article>`;

const titledArticle = (
  id: string,
  title: string,
  body: string,
  back: string,
  { front = '', meta = '' }: { front?: string; meta?: string } = {},
) =>
  `<article article-type="research-article"><front><article-meta>
<article-id pub-id-type="pmcid">PMC${id}</article-id>
<title-group><article-title>${title}</article-title></title-group>
${meta}</article-meta>${front}</front><body>
${body}
</body><back>
${back}
</back></article>`;
const headed = (tag: string, type: string, title: string, text: string) =>
  `<${tag}${type && ` ${tag === 'sec' ? 'sec' : 'notes'}-type="${type}"`}><title>${title}</title>${text && `<p>${text}</p>`}</${tag}>`;

/**
 * PMC6332149's shape: MDPI heads its statements in its own words and types one of
 * them. Its Methods hold a table, its supplement a file, and a numbered heading and
 * a theme of the paper stand in for the ones other articles print (#379).
 */
const HEADED_ARTICLE = titledArticle(
  '6332149',
  'Antioxidant activity of chitosan',
  `<sec><title>1. Background</title><p>Chitosan is a polysaccharide.</p></sec>
<sec><title>Results</title><p>Yields rose.</p>
<sec sec-type="COI-statement"><title>Disclosure</title><p>Patients told their families.</p></sec></sec>
<sec><title>3. Experimental Section</title><p>Samples were mixed.</p>${table('E1')}</sec>
<sec><title>Conclusion</title><p>It works.</p></sec>`,
  `<app-group><app><title>Supplementary Materials</title><p>One file.</p>${file('S1')}</app></app-group>
${headed('notes', '', 'Institutional Review Board Statement', 'Approved by the board.')}
${headed('notes', '', 'Author Contributions', 'Y.C. and G.L. designed the research.')}
${headed('notes', 'COI-statement', 'Conflicts of Interest', 'The authors declare no conflict of interest.')}`,
);

/** PMC6935945's back matter: PMC types three ethics sections `competing-interests` (#379). */
const MISTYPED_ARTICLE = titledArticle(
  '6935945',
  'Asbestos bodies in lungs',
  headed('sec', 'conclusions', 'DISCUSSION', 'Bodies were found.'),
  [
    [
      'competing-interests',
      'ETHICS APPROVAL AND CONSENT TO PARTICIPATE',
      'This study was approved.',
    ],
    ['competing-interests', 'HUMAN AND ANIMAL RIGHTS', 'No animals/humans were used.'],
    ['competing-interests', 'CONSENT FOR PUBLICATION', 'The informed consent was waived.'],
    ['financial-disclosure', 'AVAILABILITY OF DATA AND MATERIALS', 'Available from the author.'],
    ['financial-disclosure', 'FUNDING', 'None.'],
    ['competing-interests', 'CONFLICT OF INTEREST', 'The authors declare no conflict of interest.'],
  ]
    .map(([type = '', title = '', text = '']) => headed('sec', type, title, text))
    .join('\n'),
);

/** PMC10827899's back matter: Springer's conflict note, typed `funding`, under `Declarations` (#379). */
const DECLARED_ARTICLE = titledArticle(
  '10827899',
  'Ocrelizumab and disability',
  headed('sec', 'introduction', 'Introduction', 'Multiple sclerosis progresses.'),
  `${headed('notes', 'funding-information', 'Funding', 'Sponsored by Roche.')}
<notes><title>Declarations</title>
${headed('notes', 'funding', 'Conflicts of interest', 'L.K. has received research support.')}
${headed('notes', '', 'Ethical approval', 'All sites approved the trials.')}</notes>`,
);

const fundingStatement = (text: string) =>
  `<funding-group><award-group><funding-source>A funder</funding-source></award-group><funding-statement>${text}</funding-statement></funding-group>`;

const COI_STATEMENT = 'The authors have declared that no competing interests exist.';
const FUNDING_STATEMENT =
  'This work was supported by JSPS KAKENHI (Grant Number JP23K21528). The funders had no role in study design.';

/** PMC12962825's sections outside its metadata, by title and text, trimmed: body, back, then front note. */
const PRINTED_SECTIONS: [title: string, text: string][] = [
  ['Introduction', 'Estrogen speeds the healing of wounds.'],
  ['Results', 'Bacterial counts fell by day seven.'],
  ['Acknowledgments', 'The authors would like to thank Enago.'],
  ['Data Availability', 'All relevant data are within the paper.'],
];
const [ESTROGEN_INTRO, ESTROGEN_RESULTS, ESTROGEN_ACK, ESTROGEN_DATA] = PRINTED_SECTIONS.map(
  ([, text]) => text,
);

/**
 * PMC12962825's shape: PLOS deposits its competing-interest statement as an author
 * note and its funding statement beside the grants, both in `<article-meta>`, and
 * prints neither anywhere else (#380).
 */
const METADATA_ARTICLE = titledArticle(
  '12962825',
  'Estrogen and wound healing',
  `<sec><title>Introduction</title><p>${ESTROGEN_INTRO}</p></sec>
<sec><title>Results</title><p>${ESTROGEN_RESULTS}</p></sec>`,
  `<ack><p>${ESTROGEN_ACK}</p></ack>`,
  {
    meta: `<author-notes><fn fn-type="COI-statement" id="coi001"><p><bold>Competing Interests: </bold>${COI_STATEMENT}</p></fn><corresp id="cor001">* E-mail: <email>author@example.org</email></corresp></author-notes>
${fundingStatement(FUNDING_STATEMENT)}`,
    front: `<notes><title>Data Availability</title><p>${ESTROGEN_DATA}</p></notes>`,
  },
);

const ELIFE_GRANTS = 'This paper was supported by the following grants: SNSF 205884.';
const ELIFE_ROLE = 'The funders had no role in study design, data collection and interpretation.';

/** PMC13090027's shape: eLife prints its grants, and deposits the funders' role in the metadata alone (#380). */
const PRINTED_GRANTS_ARTICLE = titledArticle(
  '13090027',
  'Translation in single cells',
  '<sec><title>Results</title><p>Ribosomes stalled.</p></sec>',
  headed('sec', 'funding-information', 'Funding Information', ELIFE_GRANTS),
  { meta: fundingStatement(ELIFE_ROLE) },
);

/** PMC12607642's shape: mBio prints the statement its metadata holds among its acknowledgments (#380). */
const PRINTED_COI_ARTICLE = titledArticle(
  '12607642',
  'Plasmids in biosolids',
  '<sec><title>RESULTS</title><p>Plasmids were captured.</p></sec>',
  '<ack><title>ACKNOWLEDGMENTS</title><p>We thank the staff.</p><p>The authors declare no conflict of interest.</p></ack>',
  {
    meta: '<author-notes><fn fn-type="COI-statement"><p>The authors declare no conflict of interest.</p></fn></author-notes>',
  },
);

/** A record whose publisher withholds the text, with a funding statement in its metadata (#380). */
const BODYLESS_FUNDED_ARTICLE = `<article article-type="research-article"><front><article-meta>
<article-id pub-id-type="pmcid">PMC13810593</article-id>
<title-group><article-title>A withheld article</article-title></title-group>
<abstract><p>Background: an abstract.</p></abstract>
${fundingStatement(FUNDING_STATEMENT)}</article-meta></front></article>`;

/** Saved PMC EFetch payloads by the id requested. */
const ARTICLES: Record<string, string> = {
  '13546078': ARTICLE,
  '12696417': TITLES_ARTICLE,
  '10727567': NESTED_ARTICLE,
  '13037964': PLOS_ARTICLE,
  '8963249': BODYLESS_NOTE_ARTICLE,
  '13810590': ACS_ARTICLE,
  '13810591': TYPED_ARTICLE,
  '13810592': REPEATED_ARTICLE,
  '12771414': LABELLED_NOTE_ARTICLE,
  '6332149': HEADED_ARTICLE,
  '6935945': MISTYPED_ARTICLE,
  '10827899': DECLARED_ARTICLE,
  '12962825': METADATA_ARTICLE,
  '13090027': PRINTED_GRANTS_ARTICLE,
  '12607642': PRINTED_COI_ARTICLE,
  '13810593': BODYLESS_FUNDED_ARTICLE,
};

/** `article` naming its version beside its PMC ID, as every EFetch record does. (#381) */
const withVersionId = (article: string): string =>
  article.replace(
    /<article-id pub-id-type="pmcid">(PMC\d+)<\/article-id>/,
    '$&<article-id pub-id-type="pmcid-ver">$1.1</article-id>',
  );

let fetchSpy: ReturnType<typeof vi.spyOn>;

beforeAll(() => {
  fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = new URL(String(input));
    const article = ARTICLES[url.searchParams.get('id') ?? ''];
    if (url.pathname.endsWith('/efetch.fcgi') && url.searchParams.get('db') === 'pmc' && article) {
      return new Response(
        `<?xml version="1.0"?><pmc-articleset>${withVersionId(article)}</pmc-articleset>`,
        { status: 200 },
      );
    }
    throw new Error(`unexpected request ${url.href}`);
  });
  initNcbiService();
});

afterAll(() => {
  fetchSpy.mockRestore();
  vi.unstubAllEnvs();
});

async function fetchFulltext(extra: Record<string, unknown> = {}) {
  const ctx = createMockContext({ errors: fetchFulltextTool.errors });
  const result = await fetchFulltextTool.handler(
    fetchFulltextTool.input.parse({
      pmcids: ['PMC13546078'],
      includeTables: false,
      ...extra,
    }),
    ctx,
  );
  const text = textBlocks(fetchFulltextTool.format!(result))
    .map((b) => b.text)
    .join('\n');
  const article = result.articles[0];
  if (article?.source !== 'pmc') throw new Error('expected a pmc article');
  return { result, article, ctx, text };
}

describe('pubmed_fetch_fulltext over parsed JATS', () => {
  it('titles the body-level abbreviations list and heads it in content[] (#148)', async () => {
    const { article, result, text } = await fetchFulltext();

    expect(article.sections[0]).toEqual({ title: 'Abbreviations', text: ABBREVIATIONS_TEXT });
    expect(text).toContain(
      `#### Abstract\nBackground: Obesity, a major global health issue, is linked to cardiovascular events.\n\n#### Abbreviations\n${ABBREVIATIONS_TEXT}\n\n#### 1 Introduction`,
    );
    expect(result.truncation).toBeUndefined();
  });

  it('labels the same entry Abbreviations in the ledger under an outline budget (#148)', async () => {
    const { result, text } = await fetchFulltext({ maxCharacters: 200, overflowMode: 'outline' });

    const ledger = result.truncation?.articles[0]?.sections ?? [];
    expect(ledger[0]).toMatchObject({ title: 'Abbreviations' });
    expect(ledger[0]?.originalCharacters).toBe(ABBREVIATIONS_TEXT.length);
    expect(text).toMatch(/^ {2}- Abbreviations — \d+ of 76 characters/m);
    expect(text).not.toContain('untitled section');
    expect(text).toContain('\n#### Abbreviations\n');
  });

  it('cuts at a word boundary and drops the subsections past the cut (#143)', async () => {
    // Abbreviations (76) and Introduction (75) fit whole; 70 characters remain
    // for Methods, which a character cut would end inside "comparisons".
    const budget = ABBREVIATIONS_TEXT.length + INTRO.length + 70;
    const { article, result, ctx, text } = await fetchFulltext({ maxCharacters: budget });

    const methods = article.sections[2];
    expect(methods?.title).toBe('Methods');
    expect(methods?.subsections).toEqual([
      {
        label: '2.1',
        title: 'Study Design',
        text: 'The transitivity assumption (a prerequisite for valid indirect',
      },
    ]);
    expect(article.sections.map((s) => s.title)).toEqual([
      'Abbreviations',
      'Introduction',
      'Methods',
    ]);
    // Four Methods subsections and Results are dropped.
    expect(result.truncation?.omittedSections).toBe(5);
    expect(result.truncation?.returnedCharacters).toBe(
      ABBREVIATIONS_TEXT.length + INTRO.length + 62,
    );
    expect(result.truncation?.articles[0]?.sections?.[2]?.subsections?.map((s) => s.title)).toEqual(
      [
        'Study Design',
        'Search Strategy',
        'Eligibility Criteria',
        'Study Selection and Data Collection and Extraction',
        'Statistical Analysis',
      ],
    );
    expect(getEnrichment(ctx).notice).toContain('5 section(s) were dropped');
    expect(text).not.toContain('##### 2.2 Search Strategy');
    expect(text).toContain(`    - 2.2 Search Strategy — 0 of ${SEARCH.length} characters`);
  });

  it('resolves the figure pointer under <alternatives>, preferring the web rendering (#142)', async () => {
    const { article, text } = await fetchFulltext();

    expect(article.assets).toEqual([
      {
        assetType: 'figure',
        id: 'Fig1',
        label: 'Figure 1',
        caption: 'Network of treatment comparisons.',
        sectionTitle: 'Results',
        href: 'edm2-70311-g001.jpg',
      },
    ]);
    expect(text).toContain('file: edm2-70311-g001.jpg');
    expect(text).toContain('[Figure: Figure 1]');
  });
});

describe('pubmed_fetch_fulltext section and box titles (#169)', () => {
  const titled = (extra: Record<string, unknown> = {}) =>
    fetchFulltext({ pmcids: ['PMC12696417'], ...extra });

  it('titles an untitled <sec> with its lone titled <def-list>', async () => {
    const { article, text } = await titled();

    expect(article.sections[2]).toEqual({
      title: 'ABBREVIATIONS',
      text: '- ANOVA — analysis of variance\n- BW — body weight',
    });
    expect(text).toContain('\n#### ABBREVIATIONS\n- ANOVA — analysis of variance\n');
    expect(text).not.toContain('untitled section');
    // A titled <sec> keeps its own title, and the list's stays in its text.
    expect(article.sections[3]).toEqual({
      title: 'Glossary',
      text: 'Terms\n- CAS — Chemical Abstracts Service',
    });
    expect(text).toContain('\n#### Glossary\nTerms\n- CAS — Chemical Abstracts Service');
  });

  it('renders a box caption title and paragraph as separate lines', async () => {
    const { article, text } = await titled();

    expect(article.sections[1]?.text).toBe(
      'Assessment text.\n\n[Box: Box 1]\n\nSummary.\n\nBox body.\n\n[End of box]',
    );
    expect(text).toContain(
      'Assessment text.\n\n[Box: Box 1]\n\nSummary.\n\nBox body.\n\n[End of box]',
    );
    // A lifted box loses only its title, never its caption paragraph.
    expect(article.sections[0]).toEqual({
      title: 'Key points',
      text: 'What the panel concluded.\n\nThe additive is safe for the target species.\n\n[Figure: Figure B1]\n\nUncertainties\nData gaps remain.\n\n[Figure: Figure B2]',
    });
  });

  it('names a lifted box as the section of every figure inside it', async () => {
    const { article, text } = await titled();

    // The box's own <sec> is flattened into its text, so it is not a section a
    // figure can name — the box is, however deep inside it the figure sits.
    expect(article.assets).toEqual([
      {
        assetType: 'figure',
        id: 'BoxFig1',
        label: 'Figure B1',
        caption: 'Exposure pathways.',
        sectionTitle: 'Key points',
        href: 'box-fig1.jpg',
      },
      {
        assetType: 'figure',
        id: 'BoxFig2',
        label: 'Figure B2',
        sectionTitle: 'Key points',
        href: 'box-fig2.jpg',
      },
    ]);
    expect(text).toContain('*figure · Section: Key points · id: BoxFig1 · file: box-fig1.jpg*');
    expect(text).toContain('*figure · Section: Key points · id: BoxFig2 · file: box-fig2.jpg*');

    const filtered = await titled({ sections: ['Key points'] });
    expect(filtered.article.sections.map((s) => s.title)).toEqual(['Key points']);
    expect(filtered.article.assets?.map((a) => a.id)).toEqual(['BoxFig1', 'BoxFig2']);
    expect(filtered.text).toContain('#### Assets (2)');
  });

  it('escapes Markdown in section titles in body headings and ledger lines', async () => {
    const escaped = '1 Assessment of \\*risk\\*, \\`dose\\` and \\_exposure\\_ \\[draft\\]';
    const { article, result, text } = await titled({ maxCharacters: 40, overflowMode: 'outline' });

    // structuredContent keeps the plain title; only the render is escaped.
    expect(article.sections[1]?.title).toBe(MARKUP_TITLE);
    expect(result.truncation?.articles[0]?.sections?.[1]?.title).toBe(MARKUP_TITLE);
    expect(text).toContain(`\n#### ${escaped}\n`);
    expect(text.split('\n').some((line) => line.startsWith(`  - ${escaped} — `))).toBe(true);
    expect(text).not.toContain(`#### 1 ${MARKUP_TITLE}`);
  });
});

describe('pubmed_fetch_fulltext section text escaping at every depth (#255)', () => {
  const nested = (extra: Record<string, unknown> = {}) =>
    fetchFulltext({ pmcids: ['PMC10727567'], ...extra });

  /** Genetics' text: its own prose, then its `<sec>` past the schema's depth, flattened in. */
  const GENETICS = `Sequencing of TP53_mutant and NM_003482.3 lines.\n\nVariants\n${VARIANT}`;

  it('escapes section and subsection text in content[] and keeps it plain in structuredContent', async () => {
    const { article, text } = await nested();
    const results = article.sections[0];

    expect(results?.text).toBe('Sizes were 41*47 mm and 10*8*6 mm.');
    expect(results?.subsections?.[0]?.text).toBe(GENETICS);
    expect(text).toContain('#### Results\nSizes were 41\\*47 mm and 10\\*8\\*6 mm.');
    // Intraword underscores cannot emphasize and stay raw; the flattened
    // section's block pairs its two `*` and escapes both.
    expect(text).toContain(
      '##### Genetics\nSequencing of TP53_mutant and NM_003482.3 lines.\n\nVariants\nBoth alleles carried p.His252Glnfs\\*21 and p.His252Glnfs\\*21 in exon 4.',
    );
  });

  it('cuts the plain text under an outline budget exactly where the unescaped length puts the cut', async () => {
    const { article, result, text } = await nested({ maxCharacters: 150, overflowMode: 'outline' });
    const results = article.sections[0];
    /** Genetics cut at the last word boundary inside its share: 100 plain characters. */
    const kept = GENETICS.slice(0, GENETICS.indexOf(' p.His252Glnfs*21 in exon'));

    expect(kept).toHaveLength(100);
    expect(results?.text).toBe('Sizes were 41*47 mm and 10*8*6 mm.');
    expect(results?.subsections?.[0]?.text).toBe(kept);
    // Every count is measured off structuredContent; the escape adds bytes to content[] only.
    expect(result.truncation?.articles[0]?.sections?.[0]).toMatchObject({
      originalCharacters: 162,
      returnedCharacters: 134,
      truncated: true,
      subsections: [
        { title: 'Genetics', originalCharacters: 128, returnedCharacters: 100, truncated: true },
      ],
    });
    // The escape runs on the kept text: the one `*` the cut left cannot pair and stays raw.
    expect(text).toContain(
      `#### Results\nSizes were 41\\*47 mm and 10\\*8\\*6 mm.\n\n##### Genetics\n${kept}`,
    );
  });
});

describe('pubmed_fetch_fulltext sections terms that matched nothing beside terms that did (#298)', () => {
  const recovery =
    'To list this article\'s section and subsection headings, call again with `overflowMode: "outline"` and a small `maxCharacters`, without `sections`.';

  it('counts a term matching a title past the schema depth as matched, and names the one that missed', async () => {
    const { article, ctx, text } = await fetchFulltext({
      pmcids: ['PMC10727567'],
      sections: ['Variants', 'zzz'],
    });

    expect(article.sections.map((s) => s.title)).toEqual(['Results']);
    expect(article.sections[0]?.subsections?.map((s) => s.title)).toEqual(['Genetics']);
    expect(getEnrichment(ctx).notice).toBe(
      `No section or subsection title in PMC10727567 matched the requested term (zzz); the other term matched. ${recovery}`,
    );
    // format() renders the article; the notice rides the framework's trailer.
    expect(text).toContain('##### Genetics');
  });

  it('names a term no heading carries beside one matching a labelled subsection', async () => {
    const { article, ctx } = await fetchFulltext({ sections: ['Statistical', 'Discussion'] });

    expect(article.sections.map((s) => s.title)).toEqual(['Methods']);
    expect(article.sections[0]?.subsections?.map((s) => s.title)).toEqual(['Statistical Analysis']);
    expect(getEnrichment(ctx).notice).toBe(
      `No section or subsection title in PMC13546078 matched the requested term (Discussion); the other term matched. ${recovery}`,
    );
  });
});

describe('pubmed_fetch_fulltext front-matter notes as back matter (#340)', () => {
  const plos = (extra: Record<string, unknown> = {}) =>
    fetchFulltext({ pmcids: ['PMC13037964'], ...extra });
  const BODY_TITLES = PLOS_BODY.map(([title]) => title);
  const BODY_CHARACTERS = PLOS_BODY.reduce((sum, [, text]) => sum + text.length, 0);

  it('returns the front Data Availability statement after Acknowledgments on both surfaces', async () => {
    const { article, text } = await plos();

    expect(article.sections.map((s) => s.title)).toEqual([
      ...BODY_TITLES,
      'Acknowledgments',
      'Data Availability',
    ]);
    expect(article.sections.at(-1)).toEqual({ title: 'Data Availability', text: PLOS_DATA });
    expect(article).not.toHaveProperty('backSections');
    expect(text).toContain(
      `#### Acknowledgments\n${PLOS_ACK}\n\n#### Data Availability\n${PLOS_DATA}`,
    );
  });

  it('matches a sections filter on the note, reporting no miss', async () => {
    const { article, ctx, text } = await plos({ sections: ['data availability'] });

    expect(article.sections).toEqual([{ title: 'Data Availability', text: PLOS_DATA }]);
    expect(getEnrichment(ctx).notice).toBeUndefined();
    expect(text).toContain(`#### Data Availability\n${PLOS_DATA}`);
  });

  it('lists the note last in the outline ledger', async () => {
    const { result, text } = await plos({ maxCharacters: 20, overflowMode: 'outline' });

    expect(result.truncation?.articles[0]?.sections?.map((s) => s.title)).toEqual([
      ...BODY_TITLES,
      'Acknowledgments',
      'Data Availability',
    ]);
    expect(text).toMatch(
      new RegExp(
        `^ {2}- Acknowledgments — 0 of ${PLOS_ACK.length} characters.*\\n {2}- Data Availability — 0 of ${PLOS_DATA.length} characters`,
        'm',
      ),
    );
  });

  it('drops the note before any body section under maxSections', async () => {
    const { article, result } = await plos({ maxSections: 5 });

    expect(article.sections.map((s) => s.title)).toEqual(BODY_TITLES);
    expect(result.sectionCap?.articles[0]?.omittedSections).toEqual([
      { title: 'Acknowledgments' },
      { title: 'Data Availability' },
    ]);
  });

  it('spends the truncate budget on the note last, after the body and Acknowledgments', async () => {
    const { article, result } = await plos({ maxCharacters: BODY_CHARACTERS + PLOS_ACK.length });

    expect(article.sections.map((s) => s.title)).toEqual([...BODY_TITLES, 'Acknowledgments']);
    expect(article.sections.at(-1)).toEqual({ title: 'Acknowledgments', text: PLOS_ACK });
    expect(result.truncation?.omittedSections).toBe(1);
    expect(result.truncation?.returnedCharacters).toBe(BODY_CHARACTERS + PLOS_ACK.length);
  });

  it('still routes a record with a front note and no <body> as no-body (PMC8963249)', async () => {
    const result = await fetchFulltextTool.handler(
      fetchFulltextTool.input.parse({ pmcids: ['PMC8963249'] }),
      createMockContext({ errors: fetchFulltextTool.errors }),
    );

    expect(result.articles).toEqual([]);
    expect(result.unavailable?.[0]).toMatchObject({ reason: 'no-body' });
  });
});

describe('pubmed_fetch_fulltext sections filter on a statement with no heading (#374)', () => {
  const acs = (extra: Record<string, unknown> = {}) =>
    fetchFulltext({ pmcids: ['PMC13810590'], ...extra });
  const typed = (extra: Record<string, unknown> = {}) =>
    fetchFulltext({ pmcids: ['PMC13810591'], includeTables: true, ...extra });
  type Sections = Awaited<ReturnType<typeof acs>>['article']['sections'];
  const outline = (sections: Sections) =>
    sections.map((s) => [s.title, s.text, s.subsections?.map((sub) => [sub.title, sub.text])]);

  it.each([
    ['data availability', ACS_DATA],
    ['Data Availability Statement', ACS_DATA],
    ['availability', ACS_DATA],
    ['author contributions', ACS_AUTHORS],
    ['Authors’ contributions', ACS_AUTHORS],
    ['funding', ACS_FUNDING],
    ['competing interests', ACS_CONFLICT],
    ['conflict of interest', ACS_CONFLICT],
    ['Conflicts of Interest', ACS_CONFLICT],
    ['Declaration of Competing Interest', ACS_CONFLICT],
  ])('returns the one statement %j names, on both surfaces', async (term, statement) => {
    const { article, ctx, text } = await acs({ sections: [term] });

    expect(article.sections).toEqual([{ title: 'Notes', text: statement }]);
    expect(getEnrichment(ctx).notice).toBeUndefined();
    expect(text).toContain(`#### Notes\n${statement}`);
    for (const other of ACS_NOTES.map(([, note]) => note).filter((note) => note !== statement))
      expect(text).not.toContain(other);
  });

  it('returns every declaration for `declarations`, and not the supplement note', async () => {
    const { article } = await acs({ sections: ['Declarations'] });
    expect(article.sections.map((s) => s.text)).toEqual([
      ACS_DATA,
      ACS_AUTHORS,
      ACS_FUNDING,
      ACS_CONFLICT,
    ]);
  });

  it('returns what a heading matched before, the subject left out', async () => {
    const notes = await acs({ sections: ['notes'] });
    expect(notes.article.sections.map((s) => s.text)).toEqual(ACS_NOTES.map(([, text]) => text));

    // The headed body section holds the file; the `si` note is not what the term asked for.
    const supplement = await acs({ sections: ['supplementary material'] });
    expect(supplement.article.sections.map((s) => s.title)).toEqual(['Supplementary Material']);
    expect(supplement.article.assets?.map((a) => a.id)).toEqual(['sifile1']);
  });

  it('keeps document order and the files of each when headings and subjects are mixed', async () => {
    const { article, ctx } = await acs({
      sections: ['funding', 'Introduction', 'data availability', 'supplementary'],
    });
    expect(outline(article.sections)).toEqual([
      ['Introduction', 'Dendrimers carry nucleic acids.', undefined],
      ['Supplementary Material', '[Supplementary: File sifile1]', undefined],
      ['Notes', ACS_DATA, undefined],
      ['Notes', ACS_FUNDING, undefined],
    ]);
    expect(article.assets?.map((a) => a.id)).toEqual(['sifile1']);
    expect(getEnrichment(ctx).notice).toBeUndefined();
  });

  it.each(['ethics', 'acknowledgement of support', 'financial interest', '—', '***'])(
    'finds nothing for %j, which begins no subject',
    async (term) => {
      const { article, ctx } = await acs({ sections: [term] });

      expect(article.sections).toEqual([]);
      expect(getEnrichment(ctx).notice).toContain(
        `matched the requested section filter (${term}) for article PMC13810590`,
      );
    },
  );

  it('does not read `materials` as a statement on data and materials', async () => {
    const { article, ctx } = await typed({ sections: ['materials', 'results'] });

    expect(article.sections.map((s) => s.title)).toEqual(['Results']);
    expect(getEnrichment(ctx).notice).toContain(
      'No section or subsection title in PMC13810591 matched the requested term (materials); the other term matched.',
    );
  });

  it('names only the terms that matched neither a heading nor a subject', async () => {
    const { article, ctx } = await acs({ sections: ['funding', 'ethics', 'Introduction'] });

    expect(article.sections.map((s) => s.text)).toEqual([
      'Dendrimers carry nucleic acids.',
      ACS_FUNDING,
    ]);
    expect(getEnrichment(ctx).notice).toContain(
      'No section or subsection title in PMC13810590 matched the requested term (ethics); the other terms matched.',
    );
  });

  it('caps the statements a subject matched, and names the ones cut', async () => {
    const { article, result } = await acs({
      sections: ['funding', 'competing interests', 'data availability'],
      maxSections: 2,
    });

    expect(article.sections.map((s) => s.text)).toEqual([ACS_DATA, ACS_FUNDING]);
    expect(result.sectionCap?.articles).toEqual([
      { id: 'PMC13810590', omittedSections: [{ title: 'Notes' }] },
    ]);
  });

  it('spends a budget on the body first when a subject matched the back matter', async () => {
    const intro = 'Dendrimers carry nucleic acids.';
    const { article, result } = await acs({
      sections: ['Introduction', 'funding'],
      maxCharacters: intro.length,
    });

    expect(outline(article.sections)).toEqual([['Introduction', intro, undefined]]);
    expect(result.truncation?.omittedSections).toBe(1);
  });

  it('returns a typed footnote’s whole untitled group, with its table', async () => {
    const { article, text } = await typed({ sections: ['competing interests'] });

    expect(outline(article.sections)).toEqual([
      ['Footnotes', 'None declared.\n\nGrant 2.', undefined],
      ['Declarations', '', [['Notes', 'No conflicts.']]],
    ]);
    expect(article.tables?.map((t) => t.id)).toEqual(['C1', 'C2']);
    expect(article.assets).toBeUndefined();
    expect(text).toContain('Cell C1');
    expect(text).not.toContain('Cell A1');
  });

  it('keeps the files of the statement matched, and of no other section titled Notes', async () => {
    const data = await typed({ sections: ['data availability'] });
    expect(data.article.sections.map((s) => s.text)).toEqual([
      'Data on request.\n\n[Supplementary: File D1]',
    ]);
    expect(data.article.assets?.map((a) => a.id)).toEqual(['D1']);
    expect(data.article.tables).toBeUndefined();

    // A headed subsection of an unheaded statement comes back with it, files included.
    const si = await typed({ sections: ['supporting information'] });
    expect(si.article.sections[0]?.subsections?.map((s) => s.title)).toEqual(['Movies']);
    expect(si.article.assets?.map((a) => a.id)).toEqual(['S1', 'S2']);
    expect(si.article.tables?.map((t) => t.id)).toEqual(['S3']);
  });

  it('drops the files of a statement the cap cut', async () => {
    const { article } = await typed({
      sections: ['supporting information', 'data availability'],
      maxSections: 1,
    });
    expect(article.assets?.map((a) => a.id)).toEqual(['S1', 'S2']);
  });

  it('finds a statement whose only heading is a footnote symbol', async () => {
    const { article, ctx, text } = await fetchFulltext({
      pmcids: ['PMC12771414'],
      sections: ['author contributions'],
    });
    const statement = 'Y.H. and C.J. contributed equally to this work.';
    expect(article.sections).toEqual([{ label: '§', text: statement }]);
    expect(getEnrichment(ctx).notice).toBeUndefined();
    expect(text).toContain(statement);
  });

  it('returns a headed section on the subject beside the unheaded one, with the files of each (#379)', async () => {
    const supplement = await acs({ sections: ['supporting information'] });
    expect(outline(supplement.article.sections)).toEqual([
      ['Supplementary Material', '[Supplementary: File sifile1]', undefined],
      ['Notes', ACS_SI, undefined],
    ]);
    expect(supplement.article.assets?.map((a) => a.id)).toEqual(['sifile1']);
    expect(getEnrichment(supplement.ctx).notice).toBeUndefined();

    const funding = await typed({ sections: ['funding'] });
    expect(outline(funding.article.sections)).toEqual([
      ['Support', 'Grant 1.', undefined],
      ['Footnotes', 'None declared.\n\nGrant 2.', undefined],
    ]);
    expect(funding.article.tables?.map((t) => t.id)).toEqual(['F1', 'C1']);
  });

  it('selects by the heading alone when the term matches one', async () => {
    const support = await typed({ sections: ['support'] });
    expect(support.article.sections.map((s) => s.title)).toEqual(['Support']);
    expect(support.article.tables?.map((t) => t.id)).toEqual(['F1']);
  });

  it.each([{}, { sections: ['funding'] }, { sections: ['notes'], includeAssets: false }])(
    'adds no field to the output under %j',
    async (extra) => {
      for (const { result } of [await acs(extra), await typed(extra)]) {
        const json = JSON.stringify(result);
        expect(json).not.toMatch(/"(subjects|enclosing)":/);
        expect(fetchFulltextTool.output.parse(result)).toEqual(result);
      }
    },
  );
});

describe('pubmed_fetch_fulltext sections filter on a heading with another name for the subject (#379)', () => {
  const from =
    (id: string) =>
    (sections: string[], extra: Record<string, unknown> = {}) =>
      fetchFulltext({ pmcids: [id], includeTables: true, sections, ...extra });
  const molecules = from('PMC6332149');
  const mistyped = from('PMC6935945');
  const declared = from('PMC10827899');
  type Result = Awaited<ReturnType<typeof molecules>>;
  const titles = ({ article }: Result) => article.sections.map((s) => s.title);
  const notice = ({ ctx }: Result) => getEnrichment(ctx).notice;

  it.each([
    'competing interests',
    'Competing Interest:',
    'conflict of interest',
    'Declaration of Competing Interest',
    'DISCLOSURES',
  ])('finds "Conflicts of Interest" for %j, on both surfaces', async (term) => {
    const result = await molecules([term]);
    const statement = 'The authors declare no conflict of interest.';

    expect(result.article.sections).toEqual([{ title: 'Conflicts of Interest', text: statement }]);
    expect(notice(result)).toBeUndefined();
    expect(result.text).toContain(`#### Conflicts of Interest\n${statement}`);
    expect(result.text).not.toContain('Patients told their families');
  });

  it.each([
    ['introduction', '1. Background'],
    ['methods', '3. Experimental Section'],
    ['Materials and Methods', '3. Experimental Section'],
    ['findings', 'Results'],
    ['conclusions', 'Conclusion'],
    ['ethics', 'Institutional Review Board Statement'],
    ['supporting information', 'Supplementary Materials'],
  ])('finds the section on %j headed %j', async (term, title) => {
    const result = await molecules([term]);
    expect(titles(result)).toEqual([title]);
    expect(notice(result)).toBeUndefined();
  });

  it.each(['potential', 'sources', 'additional', 'electronic', 'experimental results'])(
    'finds nothing for %j, which says nothing of a subject',
    async (term) => {
      const result = await molecules([term]);
      expect(result.article.sections).toEqual([]);
      expect(notice(result)).toContain(`section filter (${term}) for article PMC6332149`);
    },
  );

  it('returns the tables and files of a section found by its subject, and of no other', async () => {
    const methods = await molecules(['methodology']);
    expect(methods.article.tables?.map((t) => t.id)).toEqual(['E1']);
    expect(methods.article.assets).toBeUndefined();
    const supplement = await molecules(['supporting information']);
    expect(supplement.article.assets?.map((a) => a.id)).toEqual(['S1']);
    expect(supplement.article.tables).toBeUndefined();
  });

  it('reads each term of a filter its own way, and names the one that matched nothing', async () => {
    // One matches a title, one a subject, and one neither.
    const result = await molecules(['results', 'competing interests', 'funding']);
    expect(result.article.sections).toEqual([
      {
        title: 'Results',
        text: 'Yields rose.',
        subsections: [{ title: 'Disclosure', text: 'Patients told their families.' }],
      },
      { title: 'Conflicts of Interest', text: 'The authors declare no conflict of interest.' },
    ]);
    expect(notice(result)).toContain(
      'No section or subsection title in PMC6332149 matched the requested term (funding); the other terms matched.',
    );
    const capped = await molecules(['ethics', 'competing interests'], { maxSections: 1 });
    expect(titles(capped)).toEqual(['Institutional Review Board Statement']);
    expect(capped.result.sectionCap?.articles[0]?.omittedSections).toEqual([
      { title: 'Conflicts of Interest' },
    ]);
    expect(notice(capped)).toContain('left out 1: Conflicts of Interest.');
  });

  it('goes by the heading where the type says otherwise (PMC6935945)', async () => {
    expect(titles(await mistyped(['competing interests']))).toEqual(['CONFLICT OF INTEREST']);
    expect(titles(await mistyped(['funding sources']))).toEqual(['FUNDING']);
    expect(titles(await mistyped(['data availability']))).toEqual([
      'AVAILABILITY OF DATA AND MATERIALS',
    ]);
    // A title match, as it always was; by subject the term asks for a methods section.
    expect(titles(await mistyped(['materials']))).toEqual(['AVAILABILITY OF DATA AND MATERIALS']);
    expect((await mistyped(['conclusions'])).article.sections).toEqual([]);
  });

  it('returns one statement of a set, under the heading of the set (PMC10827899)', async () => {
    const conflict = await declared(['competing interests']);
    expect(conflict.article.sections).toEqual([
      {
        title: 'Declarations',
        text: '',
        subsections: [
          { title: 'Conflicts of interest', text: 'L.K. has received research support.' },
        ],
      },
    ]);
    expect(titles(await declared(['funding']))).toEqual(['Funding']);
    expect(titles(await declared(['support']))).toEqual(['Funding']);
  });

  it('adds no field to the output', async () => {
    for (const { result } of [
      await molecules(['competing interests', 'methods']),
      await fetchFulltext({ pmcids: ['PMC6935945'] }),
      await declared(['ethics'], { maxCharacters: 10, overflowMode: 'outline' }),
    ]) {
      expect(JSON.stringify(result)).not.toMatch(/"(subjects|enclosing)":/);
      expect(fetchFulltextTool.output.parse(result)).toEqual(result);
    }
  });
});

describe('pubmed_fetch_fulltext statements only the article metadata holds (#380)', () => {
  const from =
    (id: string) =>
    (extra: Record<string, unknown> = {}) =>
      fetchFulltext({ pmcids: [id], ...extra });
  const plos = from('PMC12962825');
  const elife = from('PMC13090027');
  type Result = Awaited<ReturnType<typeof plos>>;
  const titles = ({ article }: Result) => article.sections.map((s) => s.title);
  const notice = ({ ctx }: Result) => getEnrichment(ctx).notice;
  const PRINTED = PRINTED_SECTIONS.map(([title]) => title);
  const PRINTED_CHARACTERS = PRINTED_SECTIONS.reduce((sum, [, text]) => sum + text.length, 0);
  const COI = { title: 'Competing Interests', text: COI_STATEMENT };
  const FUNDING = { title: 'Funding Statement', text: FUNDING_STATEMENT };

  it('returns them after everything the article prints, on both surfaces', async () => {
    const result = await plos();

    expect(result.article.sections).toEqual([
      ...PRINTED_SECTIONS.map(([title, text]) => ({ title, text })),
      COI,
      FUNDING,
    ]);
    expect(result.article).not.toHaveProperty('backSections');
    expect(result.text).toContain(
      `#### Data Availability\n${ESTROGEN_DATA}\n\n#### Competing Interests\n${COI_STATEMENT}\n\n#### Funding Statement\n${FUNDING_STATEMENT}`,
    );
    expect(result.text).not.toContain('author@example.org');
    expect(notice(result)).toBeUndefined();
  });

  it('finds both by the filter of the report, with no miss', async () => {
    const result = await plos({ sections: ['funding', 'competing interests'] });

    expect(result.article.sections).toEqual([COI, FUNDING]);
    expect(notice(result)).toBeUndefined();
    expect(result.text).toContain(
      `#### Competing Interests\n${COI_STATEMENT}\n\n#### Funding Statement\n${FUNDING_STATEMENT}`,
    );
    expect(result.text).not.toContain(ESTROGEN_INTRO);
  });

  it('names only the term that found nothing', async () => {
    const result = await plos({ sections: ['funding', 'author contributions', 'results'] });

    expect(titles(result)).toEqual(['Results', 'Funding Statement']);
    expect(notice(result)).toContain(
      'No section or subsection title in PMC12962825 matched the requested term (author contributions); the other terms matched.',
    );
  });

  it.each([
    // By its subject.
    ['conflict of interest', 'Competing Interests'],
    ['Sources of Support', 'Funding Statement'],
    // By the heading run into its text.
    ['interests', 'Competing Interests'],
    // By the title this server gives it, which begins no name of a subject.
    ['statement', 'Funding Statement'],
  ])('finds the statement for %j', async (term, title) => {
    const result = await plos({ sections: [term] });
    expect(titles(result)).toEqual([title]);
    expect(notice(result)).toBeUndefined();
  });

  it.each([
    ['funding', ['Funding Information', 'Funding Statement']],
    // The title this server gives the second is no heading that hides the first.
    ['funding statement', ['Funding Information', 'Funding Statement']],
    ['Sources of Funding', ['Funding Information', 'Funding Statement']],
    ['Funding Information', ['Funding Information']],
  ])(
    'returns the printed grants, and the statement beside them, as %j asks (PMC13090027)',
    async (term, found) => {
      const result = await elife({ sections: [term] });

      expect(titles(result)).toEqual(found);
      expect(result.text).toContain(ELIFE_GRANTS);
      expect(result.text.includes(ELIFE_ROLE)).toBe(found.length === 2);
      expect(notice(result)).toBeUndefined();
    },
  );

  it('returns a statement once, where the article prints it (PMC12607642)', async () => {
    const mbio = from('PMC12607642');
    const printed = {
      title: 'ACKNOWLEDGMENTS',
      text: 'We thank the staff.\n\nThe authors declare no conflict of interest.',
    };
    expect(titles(await mbio())).toEqual(['RESULTS', 'ACKNOWLEDGMENTS']);

    const filtered = await mbio({ sections: ['competing interests'] });
    expect(filtered.article.sections).toEqual([printed]);
    expect(notice(filtered)).toBeUndefined();
  });

  it('cuts them first under maxSections, and names what it cut', async () => {
    const capped = await plos({ maxSections: PRINTED.length + 1 });
    expect(titles(capped)).toEqual([...PRINTED, 'Competing Interests']);
    expect(capped.result.sectionCap?.articles).toEqual([
      { id: 'PMC12962825', omittedSections: [{ title: 'Funding Statement' }] },
    ]);
    expect(notice(capped)).toContain(
      'kept the first 5 of 6 top-level sections of PMC12962825 and left out 1: Funding Statement.',
    );
    expect(capped.text).toContain('left out:\n  - Funding Statement');
    expect(capped.text).not.toContain(FUNDING_STATEMENT);

    // A term whose only match the cap cut did match.
    const filtered = await plos({ sections: ['results', 'funding'], maxSections: 1 });
    expect(titles(filtered)).toEqual(['Results']);
    expect(notice(filtered)).toContain('left out 1: Funding Statement.');
    expect(notice(filtered)).not.toContain('No section or subsection title');
  });

  it('spends a truncate budget on them last', async () => {
    const budget = PRINTED_CHARACTERS + COI_STATEMENT.length;
    const { article, result, text } = await plos({ maxCharacters: budget });

    expect(article.sections.map((s) => s.title)).toEqual([...PRINTED, 'Competing Interests']);
    expect(article.sections.at(-1)).toEqual(COI);
    expect(result.truncation).toMatchObject({
      omittedSections: 1,
      originalCharacters: budget + FUNDING_STATEMENT.length,
      returnedCharacters: budget,
    });
    expect(text).toContain(
      `  - Funding Statement — 0 of ${FUNDING_STATEMENT.length} characters (truncated: true) — dropped\n`,
    );
  });

  it('keeps their headings under an outline budget the body used up', async () => {
    const { article, result, text } = await plos({
      maxCharacters: (ESTROGEN_INTRO?.length ?? 0) + (ESTROGEN_RESULTS?.length ?? 0),
      overflowMode: 'outline',
    });

    expect(article.sections).toEqual([
      { title: 'Introduction', text: ESTROGEN_INTRO },
      { title: 'Results', text: ESTROGEN_RESULTS },
      { title: 'Acknowledgments', text: '' },
      { title: 'Data Availability', text: '' },
      { title: 'Competing Interests', text: '' },
      { title: 'Funding Statement', text: '' },
    ]);
    expect(result.truncation?.articles[0]?.sections?.slice(-2)).toEqual(
      [COI, FUNDING].map(({ title, text: whole }) => ({
        title,
        originalCharacters: whole.length,
        returnedCharacters: 0,
        truncated: true,
      })),
    );
    expect(text).toContain('#### Funding Statement\n');
  });

  it('still routes a record with a metadata statement and no <body> as no-body', async () => {
    const result = await fetchFulltextTool.handler(
      fetchFulltextTool.input.parse({ pmcids: ['PMC13810593'], sections: ['funding'] }),
      createMockContext({ errors: fetchFulltextTool.errors }),
    );

    expect(result.articles).toEqual([]);
    expect(result.unavailable?.[0]).toMatchObject({ reason: 'no-body' });
  });

  it.each([{}, { sections: ['funding'] }, { maxCharacters: 90, overflowMode: 'outline' }])(
    'adds no field to the output under %j',
    async (extra) => {
      for (const { result, text } of [await plos(extra), await elife(extra)]) {
        const json = JSON.stringify(result);
        expect(json).toContain('Funding Statement');
        for (const surface of [json, text])
          expect(surface).not.toMatch(/subjects|suppliedTitle|enclosing/);
        expect(fetchFulltextTool.output.parse(result)).toEqual(result);
      }
    },
  );
});

describe('pubmed_fetch_fulltext sections filter on tables and files under a repeated title', () => {
  const kept = async (extra: Record<string, unknown>) => {
    const { article, text } = await fetchFulltext({
      pmcids: ['PMC13810592'],
      includeTables: true,
      ...extra,
    });
    const ids = [...(article.tables ?? []), ...(article.assets ?? [])].map((item) => item.id);
    const all = ['M1', 'M2', 'R1', 'R2', 'A1', 'A2', 'B1', 'B2', 'S1', 'S2', 'T1', 'T2'];
    expect(all.filter((id) => new RegExp(`(Cell|File) ${id}\\b`).test(text)).sort()).toEqual(
      [...ids].sort(),
    );
    return ids;
  };

  it('keeps those of the section matched, not of one elsewhere with the same subsection title', async () => {
    expect(await kept({ sections: ['Materials and Methods'] })).toEqual(['M1', 'M2']);
    expect(await kept({ sections: ['results'] })).toEqual(['R1', 'R2']);
  });

  it('keeps those of every section the term matched', async () => {
    expect(await kept({ sections: ['characterization'] })).toEqual(['M1', 'R1', 'M2', 'R2']);
    expect(await kept({ sections: ['protocol'] })).toEqual(['A1', 'B1', 'A2', 'B2']);
    expect(await kept({ sections: ['supporting information'] })).toEqual(['S1', 'T1', 'S2', 'T2']);
  });

  it.each([
    ['a title', 'protocol', ['A1', 'A2']],
    ['a declared subject', 'supporting information', ['S1', 'S2']],
    ['a breadcrumb', 'characterization', ['M1', 'M2']],
  ])('drops those of a section the cap cut when a kept one shares %s', async (_what, term, ids) => {
    expect(await kept({ sections: [term], maxSections: 1 })).toEqual(ids);
  });
});
