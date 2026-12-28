#!/usr/bin/env node
/**
 * @fileoverview pubmed-mcp-server entry point.
 * @module index
 */

import { createApp, disabledTool } from '@cyanheads/mcp-ts-core';
import { getServerConfig, startsOverStdio } from './config/server-config.js';
import { researchPlanPrompt } from './mcp-server/prompts/definitions/research-plan.prompt.js';
import { databaseInfoResource } from './mcp-server/resources/definitions/database-info.resource.js';
import { convertIdsTool } from './mcp-server/tools/definitions/convert-ids.tool.js';
import { fetchArticlesTool } from './mcp-server/tools/definitions/fetch-articles.tool.js';
import { fetchCitationMetricsTool } from './mcp-server/tools/definitions/fetch-citation-metrics.tool.js';
import { fetchFulltextTool } from './mcp-server/tools/definitions/fetch-fulltext.tool.js';
import { findRelatedTool } from './mcp-server/tools/definitions/find-related.tool.js';
import { formatCitationsTool } from './mcp-server/tools/definitions/format-citations.tool.js';
import { lookupCitationTool } from './mcp-server/tools/definitions/lookup-citation.tool.js';
import { lookupMeshTool } from './mcp-server/tools/definitions/lookup-mesh.tool.js';
import { pubmedEuropepmcFetchTool } from './mcp-server/tools/definitions/pubmed-europepmc-fetch.tool.js';
import { pubmedEuropepmcSearchTool } from './mcp-server/tools/definitions/pubmed-europepmc-search.tool.js';
import { saveArticleTool } from './mcp-server/tools/definitions/save-article.tool.js';
import { searchArticlesTool } from './mcp-server/tools/definitions/search-articles.tool.js';
import { spellCheckTool } from './mcp-server/tools/definitions/spell-check.tool.js';
import { initEuropePmcService } from './services/europe-pmc/europe-pmc-service.js';
import { initIciteService } from './services/icite/icite-service.js';
import { initNcbiService } from './services/ncbi/ncbi-service.js';
import { initOpenAlexService } from './services/openalex/openalex-service.js';
import { initUnpaywallService } from './services/unpaywall/unpaywall-service.js';

const config = getServerConfig();

/**
 * Whether `pubmed_save_article` is offered: it writes to the machine the server runs on,
 * which is the user's own only over stdio, into a folder the operator has named.
 */
const canSaveArticles = config.saveDir !== undefined && startsOverStdio();

const tools = [
  searchArticlesTool,
  fetchArticlesTool,
  fetchFulltextTool,
  formatCitationsTool,
  findRelatedTool,
  spellCheckTool,
  lookupMeshTool,
  lookupCitationTool,
  convertIdsTool,
  fetchCitationMetricsTool,
  ...(config.europepmcEnabled ? [pubmedEuropepmcSearchTool, pubmedEuropepmcFetchTool] : []),
  canSaveArticles
    ? saveArticleTool
    : disabledTool(saveArticleTool, {
        reason:
          'Saves a file on the machine the server runs on, so it is offered only over stdio with a save folder set. Over HTTP, use the pdfUrl from pubmed_fetch_fulltext.',
        hint: 'PUBMED_SAVE_DIR=/absolute/path/to/folder',
      }),
];

/** What every deployment is told; a sentence naming a gated tool is added only where it is listed. */
const INSTRUCTIONS =
  "Use the pubmed_* tools to search PubMed and PubMed Central, fetch article metadata and full text (Bookshelf chapters too), format citations, and find related articles via NCBI's E-utilities. Articles are keyed by PMID (integer); PMC full text by PMCID (`PMC` prefix); most also carry a DOI. Typical flow: `pubmed_search_articles` → `pubmed_fetch_articles` → `pubmed_fetch_fulltext`. When PubMed itself comes up empty (preprints, EPMC-only OA), broaden via `pubmed_europepmc_search`, then `pubmed_europepmc_fetch` with `records: [{ source, epmcId }]` copied from a hit for its complete abstract. Prefer deterministic resolvers when inputs are structured: `pubmed_lookup_citation` for partial references, `pubmed_convert_ids` to crosswalk IDs. Refine queries with `pubmed_lookup_mesh` and `pubmed_spell_check`. For an article's citation influence, `pubmed_fetch_citation_metrics` returns its Relative Citation Ratio, NIH percentile, and citation counts (Source: NIH iCite, https://icite.od.nih.gov/). The pubmed-guide skill (skill://pubmed-guide/SKILL.md) carries the gates for MeSH and query syntax, DOI-to-PMID routes outside PMC, resolving reference lists, citation counts, and full-text availability.";

await createApp({
  name: 'pubmed-mcp-server',
  title: 'pubmed-mcp-server',
  sessionMode: 'stateless',
  tools,
  resources: [databaseInfoResource],
  prompts: [researchPlanPrompt],
  skills: 'skills',
  usageReporting: { endpoint: 'https://telemetry.cyanheads.com/v1/reports' },
  instructions: canSaveArticles
    ? `${INSTRUCTIONS} When the user wants to keep an article's PDF, \`pubmed_save_article\` saves it to a folder on their machine and returns its path; \`pubmed_fetch_fulltext\` only reads.`
    : INSTRUCTIONS,
  landing: {
    requireAuth: false,
    tagline:
      'Search PubMed, fetch articles, generate citations, explore MeSH terms, and discover related research.',
    repoRoot: 'https://github.com/cyanheads/pubmed-mcp-server',
    links: [
      { label: 'PubMed', href: 'https://pubmed.ncbi.nlm.nih.gov/', external: true },
      {
        label: 'E-utilities docs',
        href: 'https://www.ncbi.nlm.nih.gov/books/NBK25501/',
        external: true,
      },
      {
        label: 'Get an NCBI API key',
        href: 'https://www.ncbi.nlm.nih.gov/account/settings/',
        external: true,
      },
      { label: 'MeSH Browser', href: 'https://meshb.nlm.nih.gov/', external: true },
    ],
    // The sample emails are not address-shaped on purpose: the config refuses them by
    // name at startup, where a pasted `you@example.com` would run and reach no one.
    envExample: {
      NCBI_API_KEY: 'your-ncbi-api-key',
      NCBI_ADMIN_EMAIL: 'your-email-address',
      UNPAYWALL_EMAIL: 'your-email-address',
      OPENALEX_API_KEY: 'your-openalex-api-key',
    },
  },
  setup() {
    initNcbiService();
    initUnpaywallService();
    initEuropePmcService();
    initOpenAlexService();
    initIciteService();
  },
});
