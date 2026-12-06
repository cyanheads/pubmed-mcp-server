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

/** Saved PMC EFetch payloads by the id requested. */
const ARTICLES: Record<string, string> = {
  '13546078': ARTICLE,
  '12696417': TITLES_ARTICLE,
  '10727567': NESTED_ARTICLE,
  '13037964': PLOS_ARTICLE,
  '8963249': BODYLESS_NOTE_ARTICLE,
};

let fetchSpy: ReturnType<typeof vi.spyOn>;

beforeAll(() => {
  fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = new URL(String(input));
    const article = ARTICLES[url.searchParams.get('id') ?? ''];
    if (url.pathname.endsWith('/efetch.fcgi') && url.searchParams.get('db') === 'pmc' && article) {
      return new Response(`<?xml version="1.0"?><pmc-articleset>${article}</pmc-articleset>`, {
        status: 200,
      });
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
    'To list this article\'s headings, call again with `overflowMode: "outline"` and a small `maxCharacters`, without `sections`.';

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
