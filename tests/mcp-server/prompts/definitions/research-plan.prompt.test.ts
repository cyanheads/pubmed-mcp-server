/**
 * @fileoverview Tests for the research-plan prompt.
 * @module tests/mcp-server/prompts/definitions/research-plan.prompt.test
 */

import MarkdownIt from 'markdown-it';
import { describe, expect, it } from 'vitest';
import { researchPlanPrompt } from '@/mcp-server/prompts/definitions/research-plan.prompt.js';
import { textMessages } from '../../../_helpers.js';

describe('researchPlanPrompt', () => {
  it('validates args schema', () => {
    const args = researchPlanPrompt.args!.parse({
      title: 'Gene Therapy Study',
      goal: 'Evaluate CRISPR efficacy',
      keywords: 'CRISPR, gene therapy, oncology',
    });
    expect(args.title).toBe('Gene Therapy Study');
    expect(args.includeAgentPrompts).toBeUndefined();
  });

  it('advertises includeAgentPrompts as optional', () => {
    expect(researchPlanPrompt.args!.shape.includeAgentPrompts.def.type).toBe('optional');
    expect(
      researchPlanPrompt.args!.safeParse({ title: 't', goal: 'g', keywords: 'k' }).success,
    ).toBe(true);
  });

  it('generates a multi-message prompt', async () => {
    const messages = textMessages(
      await researchPlanPrompt.generate({
        title: 'My Study',
        goal: 'Test hypothesis X',
        keywords: 'alpha, beta',
      }),
    );

    expect(messages).toHaveLength(2);
    expect(messages[0]?.role).toBe('assistant');
    expect(messages[1]?.role).toBe('user');
  });

  it('includes all 4 research phases in the plan', async () => {
    const messages = textMessages(
      await researchPlanPrompt.generate({
        title: 'Study',
        goal: 'Goal',
        keywords: 'kw1, kw2',
      }),
    );

    const planText = messages[1]?.content.text ?? '';
    expect(planText).toContain('Phase 1');
    expect(planText).toContain('Phase 2');
    expect(planText).toContain('Phase 3');
    expect(planText).toContain('Phase 4');
    expect(planText).toContain('Literature Review');
    expect(planText).toContain('Data Collection');
    expect(planText).toContain('Analysis');
    expect(planText).toContain('Dissemination');
  });

  it('includes agent prompts when requested', async () => {
    const messages = textMessages(
      await researchPlanPrompt.generate({
        title: 'Study',
        goal: 'Goal',
        keywords: 'kw',
        includeAgentPrompts: 'true',
      }),
    );

    const planText = messages[1]?.content.text ?? '';
    expect(planText).toContain('Agent guidance');
  });

  it('excludes agent prompts by default', async () => {
    const messages = textMessages(
      await researchPlanPrompt.generate({
        title: 'Study',
        goal: 'Goal',
        keywords: 'kw',
      }),
    );

    const planText = messages[1]?.content.text ?? '';
    expect(planText).not.toContain('Agent guidance');
  });

  it('includes organism when provided', async () => {
    const messages = textMessages(
      await researchPlanPrompt.generate({
        title: 'Study',
        goal: 'Goal',
        keywords: 'kw',
        organism: 'Homo sapiens',
      }),
    );

    const planText = messages[1]?.content.text ?? '';
    expect(planText).toContain('Homo sapiens');
  });

  it('shows "Not specified" when organism is omitted', async () => {
    const messages = textMessages(
      await researchPlanPrompt.generate({
        title: 'Study',
        goal: 'Goal',
        keywords: 'kw',
      }),
    );

    const planText = messages[1]?.content.text ?? '';
    expect(planText).toContain('Not specified');
  });
});

/** Every line of the guided plan for {@link STUDY} that holds text, in order. */
const GUIDED_LINES = `# Research Plan: Test Study
**Goal:** Evaluate GLP-1 efficacy
**Keywords:** semaglutide, obesity
**Organism:** Homo sapiens
---
## Phase 1: Conception & Planning
### 1.1 Hypothesis & Research Question
- Formulate a clear, testable hypothesis addressing: *Evaluate GLP-1 efficacy*
- Identify the specific knowledge gap this research fills
- Define primary and secondary research questions
> **Agent guidance:** Evaluate the hypothesis for testability and falsifiability. Consider alternative hypotheses.
### 1.2 Literature Review
- Conduct a systematic search using keywords: semaglutide, obesity
- Databases: PubMed, EMBASE, Scopus
- Identify seminal papers, recent reviews, and conflicting findings
- Use MeSH terms for PubMed; document search strategy for reproducibility
> **Agent guidance:** Use pubmed_search_articles and pubmed_lookup_mesh tools to build and execute the literature search.
### 1.3 Experimental Design
- Define experimental paradigm and study type
- Plan data acquisition: existing datasets, new data generation
- Specify controls (positive, negative, internal) and blinding strategy
- Anticipate methodological challenges and mitigation strategies
- Calculate required sample sizes for adequate statistical power
> **Agent guidance:** Ensure the design addresses potential confounders and meets SMART criteria.
---
## Phase 2: Data Collection & Processing
### 2.1 Data Collection
- Wet-lab: standardize protocols, document deviations
- Dry-lab: record exact queries, API parameters, tool versions
- Maintain provenance tracking for all data sources
> **Agent guidance:** Implement robust labeling and organization from the outset.
### 2.2 Quality Control & Preprocessing
- Define QC metrics and acceptance thresholds
- Data cleaning: outlier detection, missing value handling
- Normalization and transformation appropriate for downstream analysis
- Validate data quality before and after preprocessing
> **Agent guidance:** Document every preprocessing step to ensure reproducibility.
---
## Phase 3: Analysis & Interpretation
### 3.1 Statistical & Computational Analysis
- Select statistical tests justified by data distribution and assumptions
- Apply multiple testing corrections where applicable
- Bioinformatics pipeline: specify tools, parameters, and workflow
- Conduct sensitivity analyses to assess robustness
> **Agent guidance:** Clearly distinguish correlation from causation. Report effect sizes alongside p-values.
### 3.2 Interpretation & Contextualization
- Evaluate results against the original hypothesis
- Contextualize with existing literature — consistencies and discrepancies
- Acknowledge limitations and their impact on conclusions
- Discuss clinical or translational implications if relevant
> **Agent guidance:** Use pubmed_search_articles to find recent papers that support or contradict findings.
---
## Phase 4: Dissemination
### 4.1 Manuscript & Data Deposition
- Draft manuscript: core message, target journal, key figures/tables
- Deposit data in public repositories (GEO, SRA, Zenodo) following FAIR principles
- Obtain DOIs or accession numbers for all deposited data
> **Agent guidance:** Follow journal-specific author guidelines. Ensure data is de-identified if needed.
### 4.2 Peer Review & Future Directions
- Prepare cover letter highlighting significance and novelty
- Address reviewer comments constructively, point by point
- Consider preprint servers for early dissemination
- Identify next steps and new questions arising from the work
> **Agent guidance:** Suggest concrete follow-up experiments based on the study's outcomes and limitations.`.split(
  '\n',
);

const STUDY = {
  title: 'Test Study',
  goal: 'Evaluate GLP-1 efficacy',
  keywords: 'semaglutide, obesity',
};

/** The plan a client receives for these arguments, through the args schema. */
async function planFor(args: Record<string, string>): Promise<string> {
  const parsed = researchPlanPrompt.args!.parse(args);
  return textMessages(await researchPlanPrompt.generate(parsed))[1]?.content.text ?? '';
}

describe('the plan text', () => {
  const guided = { ...STUDY, organism: 'Homo sapiens', includeAgentPrompts: 'true' };
  const withoutGuidance = GUIDED_LINES.filter((line) => !line.startsWith('> '));

  it.each([
    ['with guidance', guided, GUIDED_LINES],
    ['with guidance off', { ...guided, includeAgentPrompts: 'false' }, withoutGuidance],
    ['with guidance omitted', { ...STUDY, organism: 'Homo sapiens' }, withoutGuidance],
  ])('holds these lines %s', async (_label, args, expected) => {
    const lines = (await planFor(args)).split('\n');
    expect(lines.filter((line) => line !== '')).toEqual(expected);
  });

  it.each([
    ['with guidance', 'true', 9],
    ['without guidance', 'false', 0],
  ])('parses as CommonMark %s (#357)', async (_label, includeAgentPrompts, guidanceBlocks) => {
    const plan = await planFor({ ...STUDY, includeAgentPrompts });
    const tokens = new MarkdownIt('commonmark').parse(plan, {});
    const count = (type: string) => tokens.filter((token) => token.type === type).length;
    const headings = tokens.filter((token) => token.type === 'heading_open');

    expect(count('hr')).toBe(4);
    expect(headings).toHaveLength(14);
    // An ATX heading's markup is its #s; a Setext heading's is the - or = under it.
    expect(headings.map((token) => token.markup).filter((markup) => !/^#+$/.test(markup))).toEqual(
      [],
    );
    expect(count('blockquote_open')).toBe(guidanceBlocks);
    expect(count('bullet_list_open')).toBe(9);
    expect(count('list_item_open')).toBe(34);
  });

  it.each(['true', 'false'])(
    'sets each heading and rule off by one blank line, guidance %s (#357)',
    async (includeAgentPrompts) => {
      const plan = await planFor({ ...STUDY, includeAgentPrompts });
      const lines = plan.split('\n');

      for (const [index, line] of lines.entries()) {
        if (!/^(?:#+ |---$)/.test(line)) continue;
        if (index > 0) expect(lines[index - 1], `before "${line}"`).toBe('');
        expect(lines[index + 1], `after "${line}"`).toBe('');
      }
      expect(plan).not.toMatch(/\n{3}/);
      expect(plan).toBe(plan.trim());
    },
  );
});

describe('blank optional arguments (#357)', () => {
  it('reads "" for both as omitted: no organism, no guidance', async () => {
    const plan = await planFor({ ...STUDY, organism: '', includeAgentPrompts: '' });

    expect(plan).toContain('**Organism:** Not specified\n');
    expect(plan).not.toContain('Agent guidance');
    expect(plan).toBe(await planFor(STUDY));
  });

  it.each([
    ['   ', 'Not specified'],
    [' Homo sapiens ', 'Homo sapiens'],
  ])('renders organism %j as %s', async (organism, shown) => {
    expect((await planFor({ ...STUDY, organism })).split('\n')).toContain(`**Organism:** ${shown}`);
  });

  it.each(['yes', 'TRUE', ' '])('still rejects includeAgentPrompts %j', (includeAgentPrompts) => {
    const result = researchPlanPrompt.args!.safeParse({ ...STUDY, includeAgentPrompts });
    expect(result.error?.issues.map(({ path }) => path)).toEqual([['includeAgentPrompts']]);
  });
});
