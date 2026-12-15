/**
 * @fileoverview Generates a structured biomedical research plan outline.
 * Produces a multi-message prompt covering four research phases: conception,
 * data collection, analysis, and dissemination.
 * @module src/mcp-server/prompts/definitions/research-plan.prompt
 */

import { prompt, z } from '@cyanheads/mcp-ts-core';

const ArgsSchema = z.object({
  title: z.string().describe('Project title'),
  goal: z.string().describe('Primary research goal'),
  keywords: z.string().describe('Research keywords (comma-separated)'),
  organism: z.string().optional().describe('Target organism'),
  /**
   * `.optional()` rather than `.default('false')`: the SDK derives a prompt
   * argument's `required` flag from whether the field is optional, and a
   * `ZodDefault` is advertised as required in `prompts/list`. `''` is accepted
   * as unset, the form a client sends for an argument left blank.
   */
  includeAgentPrompts: z
    .enum(['true', 'false', ''])
    .optional()
    .describe(
      'Include inline guidance blocks under each phase with execution-time hints ("true" or "false"; omitted = "false")',
    ),
});

interface PlanSection {
  /** The text of the section's `> **Agent guidance:**` block. */
  guidance: string;
  heading: string;
  items: string[];
}

interface PlanPhase {
  heading: string;
  sections: PlanSection[];
}

function planPhases(goal: string, keywords: string): PlanPhase[] {
  return [
    {
      heading: 'Phase 1: Conception & Planning',
      sections: [
        {
          heading: '1.1 Hypothesis & Research Question',
          items: [
            `Formulate a clear, testable hypothesis addressing: *${goal}*`,
            'Identify the specific knowledge gap this research fills',
            'Define primary and secondary research questions',
          ],
          guidance:
            'Evaluate the hypothesis for testability and falsifiability. Consider alternative hypotheses.',
        },
        {
          heading: '1.2 Literature Review',
          items: [
            `Conduct a systematic search using keywords: ${keywords}`,
            'Databases: PubMed, EMBASE, Scopus',
            'Identify seminal papers, recent reviews, and conflicting findings',
            'Use MeSH terms for PubMed; document search strategy for reproducibility',
          ],
          guidance:
            'Use pubmed_search_articles and pubmed_lookup_mesh tools to build and execute the literature search.',
        },
        {
          heading: '1.3 Experimental Design',
          items: [
            'Define experimental paradigm and study type',
            'Plan data acquisition: existing datasets, new data generation',
            'Specify controls (positive, negative, internal) and blinding strategy',
            'Anticipate methodological challenges and mitigation strategies',
            'Calculate required sample sizes for adequate statistical power',
          ],
          guidance: 'Ensure the design addresses potential confounders and meets SMART criteria.',
        },
      ],
    },
    {
      heading: 'Phase 2: Data Collection & Processing',
      sections: [
        {
          heading: '2.1 Data Collection',
          items: [
            'Wet-lab: standardize protocols, document deviations',
            'Dry-lab: record exact queries, API parameters, tool versions',
            'Maintain provenance tracking for all data sources',
          ],
          guidance: 'Implement robust labeling and organization from the outset.',
        },
        {
          heading: '2.2 Quality Control & Preprocessing',
          items: [
            'Define QC metrics and acceptance thresholds',
            'Data cleaning: outlier detection, missing value handling',
            'Normalization and transformation appropriate for downstream analysis',
            'Validate data quality before and after preprocessing',
          ],
          guidance: 'Document every preprocessing step to ensure reproducibility.',
        },
      ],
    },
    {
      heading: 'Phase 3: Analysis & Interpretation',
      sections: [
        {
          heading: '3.1 Statistical & Computational Analysis',
          items: [
            'Select statistical tests justified by data distribution and assumptions',
            'Apply multiple testing corrections where applicable',
            'Bioinformatics pipeline: specify tools, parameters, and workflow',
            'Conduct sensitivity analyses to assess robustness',
          ],
          guidance:
            'Clearly distinguish correlation from causation. Report effect sizes alongside p-values.',
        },
        {
          heading: '3.2 Interpretation & Contextualization',
          items: [
            'Evaluate results against the original hypothesis',
            'Contextualize with existing literature — consistencies and discrepancies',
            'Acknowledge limitations and their impact on conclusions',
            'Discuss clinical or translational implications if relevant',
          ],
          guidance:
            'Use pubmed_search_articles to find recent papers that support or contradict findings.',
        },
      ],
    },
    {
      heading: 'Phase 4: Dissemination',
      sections: [
        {
          heading: '4.1 Manuscript & Data Deposition',
          items: [
            'Draft manuscript: core message, target journal, key figures/tables',
            'Deposit data in public repositories (GEO, SRA, Zenodo) following FAIR principles',
            'Obtain DOIs or accession numbers for all deposited data',
          ],
          guidance:
            'Follow journal-specific author guidelines. Ensure data is de-identified if needed.',
        },
        {
          heading: '4.2 Peer Review & Future Directions',
          items: [
            'Prepare cover letter highlighting significance and novelty',
            'Address reviewer comments constructively, point by point',
            'Consider preprint servers for early dissemination',
            'Identify next steps and new questions arising from the work',
          ],
          guidance:
            "Suggest concrete follow-up experiments based on the study's outcomes and limitations.",
        },
      ],
    },
  ];
}

/**
 * The plan as Markdown blocks, one blank line between them: a `---` directly
 * under a paragraph would turn it into a Setext heading. (#357)
 */
function buildPlan(args: z.infer<typeof ArgsSchema>): string {
  const keywords = args.keywords
    .split(',')
    .map((keyword) => keyword.trim())
    .filter(Boolean)
    .join(', ');
  const withGuidance = args.includeAgentPrompts === 'true';

  const blocks = [
    `# Research Plan: ${args.title}`,
    [
      `**Goal:** ${args.goal}`,
      `**Keywords:** ${keywords}`,
      `**Organism:** ${args.organism?.trim() || 'Not specified'}`,
    ].join('\n'),
    ...planPhases(args.goal, keywords).flatMap((phase) => [
      '---',
      `## ${phase.heading}`,
      ...phase.sections.flatMap((section) => [
        `### ${section.heading}`,
        section.items.map((item) => `- ${item}`).join('\n'),
        ...(withGuidance ? [`> **Agent guidance:** ${section.guidance}`] : []),
      ]),
    ]),
  ];
  return blocks.join('\n\n');
}

export const researchPlanPrompt = prompt('research_plan', {
  description: 'Generate a structured research plan outline for a biomedical research project.',
  args: ArgsSchema,

  generate: (args) => {
    const plan = buildPlan(args);

    return [
      {
        role: 'assistant' as const,
        content: {
          type: 'text' as const,
          text: [
            'You are a biomedical research planning assistant.',
            'Your role is to help researchers develop rigorous, reproducible study plans.',
            'Critically evaluate each phase for scientific soundness, feasibility, and ethical compliance.',
            'When PubMed tools are available, use them to ground recommendations in current literature.',
          ].join(' '),
        },
      },
      {
        role: 'user' as const,
        content: {
          type: 'text' as const,
          text: plan,
        },
      },
    ];
  },
});
