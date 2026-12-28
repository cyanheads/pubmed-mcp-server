# pubmed-mcp-server — Design

> Original Implementation. This design document is likely outdated. Please refer to the codebase for the current implementation details.

## MCP Surface

### Tools

| Name | Old Name | Description | Key Inputs | Annotations |
|:-----|:---------|:------------|:-----------|:------------|
| `pubmed_search_articles` | `pubmed_search` | Search PubMed with full query syntax, field-specific filters, date ranges, pagination, and optional brief summaries (each with the article's `languages`). | `query?` (a filter-only search needs `author`, `journal`, `meshTerms`, or `publicationTypes`), `author?`, `journal?`, `meshTerms?`, `dateRange?`, `publicationTypes?`, `sort?`, `maxResults?`, `offset?`, `summaryCount?` | `readOnlyHint: true` |
| `pubmed_fetch_articles` | `pubmed_fetch` | Fetch full article metadata by PubMed IDs — abstract, other abstracts (`otherAbstracts`: other languages, plain-language summaries), authors, journal, language and original-language title, MEDLINE indexing status and method, publication status, MeSH terms, supplementary concepts (`supplementaryConcepts`), indexed substances (`chemicals`), databank accessions (`dataBanks`: trial registrations, sequence and data deposits), conflict-of-interest statement (`coiStatement`), grants, a collective author's investigators, and on request the GEO series NCBI links to each article (`geoSeries`; `dataBanks` misses most GEO deposits). Batch up to 200. | `pmids`, `idType?` (only `"pmid"`), `includeMesh?`, `includeGrants?`, `includeInvestigators?`, `includeGeoSeries?`, `maxResponseCharacters?` | `readOnlyHint: true` |
| `pubmed_fetch_fulltext` | `pubmed_pmc_fetch` | Fetch full-text articles from PubMed Central, falling back to Europe PMC (NCBI Bookshelf chapters included) and Unpaywall, with download links to the PDF and files PMC's open-data bucket lists. Accepts PMC IDs, PMIDs, and DOIs in any mix (PMIDs and DOIs auto-resolved; a DOI may be a bare DOI, a resolver link, or a `doi:` form). Section filtering by title, or for a term no title matches, by the section's subject, from its heading or its markup; optional references. Up to 50 distinct identifiers per request; the first 10 are fetched, the rest returned in `overLimit`. An Unpaywall copy over the 50 MiB read limit is a `fetch-failed` miss. | `pmcids?`, `pmids?`, `dois?`, `sections?`, `includeReferences?`, `maxSections?` | `readOnlyHint: true` |
| `pubmed_fetch_citation_metrics` | — | Fetch NIH iCite citation metrics for PubMed articles — Relative Citation Ratio, NIH percentile, citation counts and rates, and optionally the PMIDs of the clinical articles citing each. Up to 1,000 PMIDs per request; the first 200 distinct are fetched, the rest returned in `overLimit`. | `pmids`, `includeClinicalCitations?` | `readOnlyHint: true` |
| `pubmed_format_citations` | `pubmed_cite` | Generate formatted citations in APA 7th, MLA 9th, BibTeX, RIS, or Vancouver, which names the languages of a non-English article. Multiple styles per article. Up to 50 per request. | `pmids`, `format?` | `readOnlyHint: true` |
| `pubmed_find_related` | `pubmed_related` | Find similar articles, citing articles (NIH iCite's list merged with NCBI ELink's, each PMID once, newest first), or references for a given PMID. An optional PubMed `query` keeps only the ones that match it. Results enriched with title, authors, date, languages, and the DOI, PMCID, and PubMed and PMC links. | `pmid`, `relationship` (`similar`, `cited_by`, `references`), `query?`, `maxResults?`, `offset?` | `readOnlyHint: true` |
| `pubmed_spell_check` | `pubmed_spell` | Spell-check a biomedical query using NCBI's ESpell service. Returns original, corrected, and whether a suggestion was found. Each correction is checked against PubMed record counts: one with under a tenth of the replaced word's records is dropped. | `query` | `readOnlyHint: true` |
| `pubmed_lookup_mesh` | `pubmed_mesh_lookup` | Search and explore MeSH vocabulary — descriptors, supplementary concepts, qualifiers, and pharmacological actions, each with its record type and the PubMed clause that searches it, plus tree numbers, scope notes, entry terms, and links to pharmacological actions, mapped headings, and broader and narrower headings. Useful for building precise PubMed queries. | `query`, `maxResults?`, `offset?`, `includeDetails?` | `readOnlyHint: true` |
| `pubmed_save_article` | — | Save one article's PDF from PMC into `PUBMED_SAVE_DIR` and return its path; an existing file is never replaced. Offered only over stdio with that folder set. | one of `pmcid`, `pmid`, `doi`; `filename?` | `readOnlyHint: false`, `destructiveHint: false` |

### Resources

| URI Template | Description | Pagination |
|:-------------|:------------|:-----------|
| `pubmed://database/info` | PubMed database metadata via EInfo (field list, record count, last update). | No |

### Prompts

| Name | Description | Args |
|:-----|:------------|:-----|
| `research_plan` | Generate a structured 4-phase biomedical research plan outline. | `title`, `goal`, `keywords`, `organism?`, `includeAgentPrompts?` |

## Rename Summary

All tools now follow `{domain}_{verb}_{noun}` (3 words):

| Before | After | Rationale |
|:-------|:------|:----------|
| `pubmed_search` | `pubmed_search_articles` | Added noun |
| `pubmed_fetch` | `pubmed_fetch_articles` | Added noun |
| `pubmed_pmc_fetch` | `pubmed_fetch_fulltext` | "PMC" is implementation detail; capability is fulltext |
| `pubmed_cite` | `pubmed_format_citations` | Verb + noun |
| `pubmed_related` | `pubmed_find_related` | "related" isn't a verb |
| `pubmed_spell` | `pubmed_spell_check` | Completes the phrase |
| `pubmed_mesh_lookup` | `pubmed_lookup_mesh` | Verb before noun |

## Implementation Notes

- Every tool but `pubmed_save_article`, which writes a new file, is read-only (`readOnlyHint: true`); none is destructive
- No auth scopes needed (public NCBI API, optional API key for rate limits)
- One service per upstream under `src/services/`: `NcbiService` wraps E-utilities behind a shared, paced request queue; Europe PMC, iCite, OpenAlex, Unpaywall, and PMC's open-data files each have their own
- Rename is tool name only — file names should update to match (e.g., `search-articles.tool.ts`)
- No changes to input/output schemas, handler logic, or service layer
