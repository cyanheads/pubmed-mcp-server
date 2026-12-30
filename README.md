<div align="center">
  <h1>@cyanheads/pubmed-mcp-server</h1>
  <p><b>Search PubMed/Europe PMC, fetch articles and full text (PMC/EPMC/Unpaywall), citations, MeSH terms via MCP. STDIO or Streamable HTTP.</b>
  <div>13 Tools • 1 Resource • 1 Prompt</div>
  </p>
</div>

<div align="center">

[![Version](https://img.shields.io/badge/Version-2.13.1-blue.svg?style=flat-square)](./CHANGELOG.md) [![License](https://img.shields.io/badge/License-Apache%202.0-orange.svg?style=flat-square)](./LICENSE) [![Docker](https://img.shields.io/badge/Docker-ghcr.io-2496ED?style=flat-square&logo=docker&logoColor=white)](https://github.com/users/cyanheads/packages/container/package/pubmed-mcp-server) [![MCP SDK](https://img.shields.io/badge/MCP%20SDK-^2.6.0-green.svg?style=flat-square)](https://modelcontextprotocol.io/) [![npm](https://img.shields.io/npm/v/@cyanheads/pubmed-mcp-server?style=flat-square&logo=npm&logoColor=white)](https://www.npmjs.com/package/@cyanheads/pubmed-mcp-server) [![TypeScript](https://img.shields.io/badge/TypeScript-^7.1.2-3178C6.svg?style=flat-square)](https://www.typescriptlang.org/) [![Bun](https://img.shields.io/badge/Bun-v1.5.0-blueviolet.svg?style=flat-square)](https://bun.sh/)

</div>

<div align="center">

[![Install in Claude Desktop](https://img.shields.io/badge/Install_in-Claude_Desktop-D97757?style=for-the-badge&logo=anthropic&logoColor=white)](https://github.com/cyanheads/pubmed-mcp-server/releases/latest/download/pubmed-mcp-server.mcpb) [![Install in Codex](https://img.shields.io/badge/Install_in-Codex-000000?style=for-the-badge&logo=data%3Aimage%2Fsvg%2Bxml%3Bbase64%2CPHN2ZyByb2xlPSJpbWciIHZpZXdCb3g9IjAgMCAyNCAyNCIgeG1sbnM9Imh0dHA6Ly93d3cudzMub3JnLzIwMDAvc3ZnIj48dGl0bGU%2BT3BlbkFJPC90aXRsZT48cGF0aCBmaWxsPSJ3aGl0ZSIgZD0iTTIyLjI4MTkgOS44MjExYTUuOTg0NyA1Ljk4NDcgMCAwIDAtLjUxNTctNC45MTA4IDYuMDQ2MiA2LjA0NjIgMCAwIDAtNi41MDk4LTIuOUE2LjA2NTEgNi4wNjUxIDAgMCAwIDQuOTgwNyA0LjE4MThhNS45ODQ3IDUuOTg0NyAwIDAgMC0zLjk5NzcgMi45IDYuMDQ2MiA2LjA0NjIgMCAwIDAgLjc0MjcgNy4wOTY2IDUuOTggNS45OCAwIDAgMCAuNTExIDQuOTEwNyA2LjA1MSA2LjA1MSAwIDAgMCA2LjUxNDYgMi45MDAxQTUuOTg0NyA1Ljk4NDcgMCAwIDAgMTMuMjU5OSAyNGE2LjA1NTcgNi4wNTU3IDAgMCAwIDUuNzcxOC00LjIwNTggNS45ODk0IDUuOTg5NCAwIDAgMCAzLjk5NzctMi45MDAxIDYuMDU1NyA2LjA1NTcgMCAwIDAtLjc0NzUtNy4wNzI5em0tOS4wMjIgMTIuNjA4MWE0LjQ3NTUgNC40NzU1IDAgMCAxLTIuODc2NC0xLjA0MDhsLjE0MTktLjA4MDQgNC43NzgzLTIuNzU4MmEuNzk0OC43OTQ4IDAgMCAwIC4zOTI3LS42ODEzdi02LjczNjlsMi4wMiAxLjE2ODZhLjA3MS4wNzEgMCAwIDEgLjAzOC4wNTJ2NS41ODI2YTQuNTA0IDQuNTA0IDAgMCAxLTQuNDk0NSA0LjQ5NDR6bS05LjY2MDctNC4xMjU0YTQuNDcwOCA0LjQ3MDggMCAwIDEtLjUzNDYtMy4wMTM3bC4xNDIuMDg1MiA0Ljc4MyAyLjc1ODJhLjc3MTIuNzcxMiAwIDAgMCAuNzgwNiAwbDUuODQyOC0zLjM2ODV2Mi4zMzI0YS4wODA0LjA4MDQgMCAwIDEtLjAzMzIuMDYxNUw5Ljc0IDE5Ljk1MDJhNC40OTkyIDQuNDk5MiAwIDAgMS02LjE0MDgtMS42NDY0ek0yLjM0MDggNy44OTU2YTQuNDg1IDQuNDg1IDAgMCAxIDIuMzY1NS0xLjk3MjhWMTEuNmEuNzY2NC43NjY0IDAgMCAwIC4zODc5LjY3NjVsNS44MTQ0IDMuMzU0My0yLjAyMDEgMS4xNjg1YS4wNzU3LjA3NTcgMCAwIDEtLjA3MSAwbC00LjgzMDMtMi43ODY1QTQuNTA0IDQuNTA0IDAgMCAxIDIuMzQwOCA3Ljg3MnptMTYuNTk2MyAzLjg1NThMMTMuMTAzOCA4LjM2NCAxNS4xMTkyIDcuMmEuMDc1Ny4wNzU3IDAgMCAxIC4wNzEgMGw0LjgzMDMgMi43OTEzYTQuNDk0NCA0LjQ5NDQgMCAwIDEtLjY3NjUgOC4xMDQydi01LjY3NzJhLjc5Ljc5IDAgMCAwLS40MDctLjY2N3ptMi4wMTA3LTMuMDIzMWwtLjE0Mi0uMDg1Mi00Ljc3MzUtMi43ODE4YS43NzU5Ljc3NTkgMCAwIDAtLjc4NTQgMEw5LjQwOSA5LjIyOTdWNi44OTc0YS4wNjYyLjA2NjIgMCAwIDEgLjAyODQtLjA2MTVsNC44MzAzLTIuNzg2NmE0LjQ5OTIgNC40OTkyIDAgMCAxIDYuNjgwMiA0LjY2ek04LjMwNjUgMTIuODYzbC0yLjAyLTEuMTYzOGEuMDgwNC4wODA0IDAgMCAxLS4wMzgtLjA1NjdWNi4wNzQyYTQuNDk5MiA0LjQ5OTIgMCAwIDEgNy4zNzU3LTMuNDUzN2wtLjE0Mi4wODA1TDguNzA0IDUuNDU5YS43OTQ4Ljc5NDggMCAwIDAtLjM5MjcuNjgxM3ptMS4wOTc2LTIuMzY1NGwyLjYwMi0xLjQ5OTggMi42MDY5IDEuNDk5OHYyLjk5OTRsLTIuNTk3NCAxLjQ5OTctMi42MDY3LTEuNDk5N1oiLz48L3N2Zz4%3D)](https://developers.openai.com/codex/mcp) [![Install in GitHub Copilot](https://img.shields.io/badge/Install_in-GitHub_Copilot-000000?style=for-the-badge&logo=githubcopilot&logoColor=white)](https://vscode.dev/redirect?url=vscode:mcp/install?%7B%22name%22%3A%22pubmed-mcp-server%22%2C%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22%40cyanheads%2Fpubmed-mcp-server%22%5D%7D)

[![Framework](https://img.shields.io/badge/Built%20on-@cyanheads/mcp--ts--core-67E8F9?style=flat-square)](https://www.npmjs.com/package/@cyanheads/mcp-ts-core)

</div>

<div align="center">

**Public Hosted Server:** [https://pubmed.caseyjhand.com/mcp](https://pubmed.caseyjhand.com/mcp)

</div>

---

## Overview

Biomedical literature from PubMed, PubMed Central, and Europe PMC. Search it, fetch metadata and full text, resolve identifiers and partial citations, format references, and ground queries in MeSH vocabulary. Runs as a stdio process, a local Streamable HTTP server, or the public hosted endpoint above. Ships the `pubmed-guide` agent skill (`skill://pubmed-guide/SKILL.md`), which MCP clients read for PubMed query syntax, DOI-to-PMID routes outside PMC, reference-list resolution, citation counts, and full-text misses.

### Tools

| Tool | Description |
|:---|:---|
| `pubmed_search_articles` | Search PubMed with full query syntax, structured filters, date ranges, and optional summaries |
| `pubmed_fetch_articles` | Fetch article metadata by PMID: abstract, other-language abstracts and plain-language summaries, authors, journal, language and original-language title, MEDLINE indexing and publication status, MeSH terms, supplementary concepts, and indexed substances, databank accessions such as trial registration IDs, the conflict-of-interest statement, grants, a collective author's investigators and linked GEO series on request, linked retraction and correction notices |
| `pubmed_fetch_fulltext` | Fetch full text of articles and NCBI Bookshelf chapters by PMID, PMCID, or DOI, falling back from PMC to Europe PMC to Unpaywall, with PMC download links to the PDF and files |
| `pubmed_europepmc_search` | Search Europe PMC for preprints, patents, Agricola, and open-access records PubMed doesn't carry |
| `pubmed_europepmc_fetch` | Fetch complete Europe PMC records, including the untruncated abstract, as `records: [{ source, epmcId }]` |
| `pubmed_fetch_citation_metrics` | Fetch NIH iCite citation metrics by PMID: Relative Citation Ratio, NIH percentile, citation counts and rates |
| `pubmed_format_citations` | Format citations in APA 7th, MLA 9th, BibTeX, RIS, or Vancouver (ICMJE/NLM), with linked retraction and correction notices |
| `pubmed_find_related` | Find similar articles, citing articles, or references for a PMID |
| `pubmed_spell_check` | Correct a misspelled PubMed query via NCBI ESpell |
| `pubmed_lookup_mesh` | Look up MeSH records (descriptors, supplementary concepts, qualifiers, pharmacological actions) with the PubMed clause that searches each, tree numbers, scope notes, and entry terms |
| `pubmed_lookup_citation` | Resolve partial references, up to 25 at a time, to PMIDs via ECitMatch |
| `pubmed_convert_ids` | Convert between DOI, PMID, and PMCID via the PMC ID Converter |
| `pubmed_save_article` | Save one article's PDF from PMC into a folder on your machine and return its path |

`pubmed_save_article` is offered only over stdio with `PUBMED_SAVE_DIR` set; the hosted endpoint and other HTTP deployments serve the other 12 tools.

### Resources

| Resource | Description |
|:---|:---|
| `pubmed://database/info` | PubMed database metadata via EInfo (field list, record count, last update) |

### Prompts

| Prompt | Description |
|:---|:---|
| `research_plan` | Generate a structured four-phase biomedical research plan |

## Capability reference

### `pubmed_search_articles` <sub>tool</sub>

- Full PubMed query syntax plus filters (author, journal, MeSH, publication type, language, species, abstract, free full text) and publication/modification/Entrez date ranges
- `query` is optional: with an author, journal, MeSH, or publication-type filter, the filters alone make the search (a journal's output over a date range, for example)
- `author` and `language` combine names with OR, AND, or NOT inside the filter (`Liu DR OR Kim JS`; `english, french and german`); a journal or MeSH term that matches nothing is searched under PubMed's own name for it when there is exactly one, with a notice. An author PubMed has no entry for is searched in double quotes, so it matches nothing, when PubMed would otherwise match other authors by its initials alone (`Buckbery S` as `S`). A degree after a comma and initials is left out of the search (`Smith J, MD`)
- Up to 1,000 results per page and offsets up to 9,998, or `maxResults: 0` for the match count alone; `summaryCount` adds briefs for up to 500 hits. A larger `maxResults` is served at the cap with a notice naming where to continue; a page that reaches PubMed's 9,999-record window says how many matches no `offset` can reach and advises narrowing or splitting the query by `dateRange`
- Reports `totalCount`, the `effectiveQuery` sent, the `queryTranslation` (the search PubMed ran, returned whole), and the `appliedFilters`
- Each summary carries `languages` (NLM three-letter codes, e.g. `["ger"]`), so a result set can be screened by language without fetching the records; a record in another language usually has NLM's English translation as its `title`, and its original-language title when NLM has none
- Rejects blank filter values, an `author` or `language` NOT with nothing before it, impossible dates, and reversed date ranges before PubMed is called
- PubMed drops letters of any script but Latin and Greek: `notice` names the words in `query` that held them, a filter value with nothing left to search (`王伟`, `李 J`, or one in Greek letters alone) is rejected as `non_latin_filter`, and one that also holds a Latin name is searched for that name, with a notice. Latin and Greek letters in another style, Roman numeral signs, and unit signs, which it drops too, are sent as the ordinary ones (`𝐒𝐦𝐢𝐭𝐡` as `Smith`, `Ⅱ` as `II`, `㎎` as `mg`)
- PubMed drops the micro sign `µ` and reads the Greek letter `μ` as `mu`, so records that print one are indexed apart from those that print the other. An amount in micrograms per mL, per m3, or per kg per minute in double quotes in a text field of `query` (`"10 µg/mL"[tiab]`) is searched both ways whichever is typed. Any other `µ` is sent as `μ`, since the same amount without it is common (`2 g/kg`, `10 M`); for one in a text field of `query`, `notice` gives the search that finds the rest
- `notice` flags a field tag PubMed ignored, one after parentheses included (PubMed reads it only when they hold no operator and are the only pair in the search, so `(cancer OR tumor)[tiab]` searches every field), an author or language PubMed has no entry for, with what it searched instead and, for an author, how to search an organization, a list of names, or a name with a degree, a clause that matched nothing (with advice by field), and a quoted phrase PubMed searched as separate words, including one it mapped to author terms (with the `[tiab:~0]` search that finds the words together); an empty result points to `pubmed_spell_check` first
- A summary carries `notices` when NCBI links a retraction, erratum, expression of concern, or corrected or retracted-and-republished version to the article, and its text opens with a `**Retracted:**` or `**Notices:**` block under the title. Absent `notices` means NCBI links none, or that ESummary did not describe the record

---

### `pubmed_fetch_articles` <sub>tool</sub>

- Up to 200 PMIDs per call; misses are listed in `unavailablePmids`. A PMC ID or DOI in `pmids` is rejected with the route to `pubmed_convert_ids` or `pubmed_fetch_fulltext`; `idType` is accepted only as `"pmid"`
- Abstract, authors, journal (with the issue's date, a month range or season included), DOI, publication types, `languages`, linked retraction/erratum/comment notices, and links; a record in another language carries its original-language title as `vernacularTitle`, with `title` NLM's English translation, or that same title when NLM has none; MeSH terms, `supplementaryConcepts` (diseases, protocols, and organisms outside the MeSH headings), and `chemicals` (the record's indexed substances, each with its MeSH UI and, where NLM assigns one, its registry number) on by default via `includeMesh`, grants via `includeGrants`, and the members of a collective author (its `InvestigatorList`, thousands on some consortium trials) via `includeInvestigators`
- `includeGeoSeries` (off by default) adds `geoSeries`, the GEO series NCBI links to each journal article: `[]` means none is linked, while an absent field means they could not be listed, and `notice` says why (one call describes up to 1,000 series, and past that lists none)
- `otherAbstracts` holds the abstracts PubMed keeps apart from `abstractText` (another language, a plain-language summary, or another source), each with PubMed's `type` and `language`; it can be a record's only abstract. `coiStatement` is the authors' conflict-of-interest statement
- A retracted, corrected, or questioned article opens with the same notice block as `pubmed_format_citations`, directly under its title
- `dataBanks` lists the record's trial registrations and data deposits (ClinicalTrials.gov NCT IDs, GenBank and PDB accessions, Dryad DOIs) verbatim, though it misses most GEO deposits (use `includeGeoSeries`); search `pubmed_search_articles` for `<accession>[si]` to find other records citing one; search `"<name>"[nm]` to find other records listing a substance or a supplementary concept (a `C` UI is a supplementary concept, which no `[mh]` clause matches)
- `recordType` separates journal articles from Bookshelf chapters and books; `indexingStatus` is NLM's `MedlineCitation/@Status` (`MEDLINE`, `PubMed-not-MEDLINE`, `Publisher`, `In-Process`, `In-Data-Review`; an open set), `indexingMethod` is `Manual`, `Curated`, or `Automated` and absent on a record NLM has not indexed, and `publicationStatus` is `ppublish`, `epublish`, or `aheadofprint`, read from `PubmedBookData` on Bookshelf records; all three render beside **Record Type** in `content[]`; opt-in `maxResponseCharacters` defers overflow to `deferred.ids`

---

### `pubmed_fetch_fulltext` <sub>tool</sub>

- `pmcids`, `pmids`, and `dois` in any mix, up to 50 distinct identifiers per call: the first 10 are fetched and the rest returned in `overLimit` for a follow-up call. A DOI may be sent bare, as a resolver link (`https://doi.org/…`), or with the `doi:` scheme; each is read as the bare DOI, which is what the response echoes. Each is tried against PMC, then Europe PMC, then Unpaywall (needs `UNPAYWALL_EMAIL`); an article several of them name is fetched and returned once, and `viaSource` names the tier that answered
- `source: "pmc"` returns sections (the body, then back matter such as acknowledgments, declarations, and appendices, and last the notes a publisher places in the front matter, such as a data availability statement or an abbreviations list, then the acknowledgments and the funding, competing-interest, author-contribution, data availability, and ethics statements only the article metadata holds, when a heading or a declared type says what they are, or, for the first three, their own words do), tables (including data deposited as a figure's table), figures with the alt text, long descriptions, and notes the publisher deposits, and supplementary files, one entry per file wherever the article links it (its supplement list, a paragraph, a table cell, or a sentence); `source: "unpaywall"` returns a best-effort HTML or PDF text body; each read is held to 50 MiB, and an open-access copy over that is a `fetch-failed` miss (a PDF over it falls through to the publisher landing page)
- Europe PMC full text is fetched for records Europe PMC marks open access, preprints and NCBI Bookshelf chapters (StatPearls, GeneReviews, PDQ) included; articles carry the `licenses` their PMC JATS states
- A Bookshelf chapter comes back as `source: "pmc"` with a `book` object; one whose text is over a year older than its Europe PMC record is named in `notice`, and Europe PMC holds no text of a whole book. A report it holds only the executive summary of, as with many NIHR reports, is looked for in Unpaywall first; when Unpaywall returns no copy the summary is returned, and `notice` says that it is one
- `pdfUrl` on an article and `url` on each asset are direct download links from PMC's open-data bucket, present when PMC lists the file; `notice` names the articles whose files could not be checked
- An article carries `notices` for the `retraction-forward`, `correction-forward`, `expression-of-concern`, and `republication` links its own JATS deposit holds, under a banner at the top of its text, and flagged `references[]` entries carry their deposited `notices` (retractions and expressions of concern) as nested bullets under the reference. Absent `notices` on an article or cited reference does not prove it was never retracted outside PMC: `pubmed_fetch_articles` reads NCBI's links for a PMID
- The tiers share the call's one deadline: a tier with a later one behind it gets half the time left, a tier the deadline cut names the provider's `*_deadline_exceeded` reason in its `detail`, and one it left no time for is `not-attempted`. The PMC ID Converter lookup that routes `pmids` and `dois` takes the same half share while a later tier can run; when it fails, its ids carry a `pmc` `service-error` naming the ID Converter and go on to Europe PMC and Unpaywall
- An Unpaywall copy returned because PMC or Europe PMC failed, or because Europe PMC gave no text for a record it marks open access, carries `triedTiers`, and `notice` names it and what the tier reported; after a failure, repeating the call can return the structured text
- An `UNPAYWALL_EMAIL` address Unpaywall refuses ends that tier in `service-error` for every DOI, with a `detail` naming the setting
- Over HTTP, an Unpaywall download is refused when its address, or one it redirects to, is private or reserved or resolves to such an address, so an HTTP server whose network answers names with reserved addresses, as some proxies and NAT64 do, gets no Unpaywall copy. Over stdio the server runs on its caller's own network and downloads from any address
- Misses carry a typed `reason` and `triedTiers`; `sections`, `maxSections`, `maxCharacters`, `overflowMode`, and `maxResponseCharacters` bound the response, `truncation` reports what was cut, and `sectionCap` names the sections `maxSections` cut
- `sections` terms match section and subsection titles. A term that matches no title in an article finds sections by subject: `competing interests` finds "Conflicts of Interest", `materials and methods` finds "Methods", `acknowledgments` finds "Acknowledgements", and `funding` finds acknowledgments that say who funded the work, or a statement deposited without a heading, returned titled `Notes`, `Footnotes`, or its subject, or with no title. Tables, figures, and files come back with the matched section that holds them; one in no section, such as a figure deposited apart from the text, is left out
- A `sections` filter that matches an article only in part adds a notice naming, per article, the terms that matched nothing there and pointing at `overflowMode: "outline"` to list its section and subsection headings

---

### `pubmed_europepmc_search` <sub>tool</sub>

- Adds preprints (`PPR`), patents (`PAT`), and Agricola (`AGR`) to `MED` and `PMC`; defaults to `MED`, `PMC`, `PPR`
- Cursor pagination via `cursorMark` / `nextCursorMark`, up to 100 per page; a larger page size is served at the cap with a notice naming where to continue. Abstracts arrive as 400-character snippets
- Each phrase or word of `query` with the micro sign `µ` or the Greek letter `μ` is searched with both, whichever is typed, in any unit or field: Europe PMC indexes them apart, and records print either. The response's `query` shows the search that ran
- Optional `sort` of comma-separated `<field> asc|desc` keys; `relevance` is the default order, and a sort Europe PMC cannot use fails as `europepmc_invalid_input`
- Hits carry `license` and `hasFullTextXml`; a preprint hit names its `preprintServer` (both result types), and `core` hits carry `versionLinks` between a preprint and its published version (`Preprint of` / `Preprint in`, each a `source` + `epmcId` pair for `pubmed_europepmc_fetch`)
- `core` hits carry `notices`, the retraction, erratum, expression-of-concern, and corrected or retracted-and-republished links in Europe PMC's `commentCorrectionList`, under the `RefType` names `pubmed_fetch_articles` uses, each with `source`, `epmcId` (absent when Europe PMC links no record), `reference`, and `note`; comment, update, `Republished in`, and back-pointing links (`Erratum for`, `Retraction of`) are left out. The hit's text opens with a `**Retracted:**` or `**Notices:**` block, and `lite` hits never carry it
- Not registered when `EUROPEPMC_ENABLED=false`

---

### `pubmed_europepmc_fetch` <sub>tool</sub>

- Up to 25 records per call as `records: [{ source, epmcId }]`, each pair copied from a search hit, with the full abstract, `license`, `hasFullTextXml`, `preprintServer`, `versionLinks`, and `notices` (as on `pubmed_europepmc_search` `core` hits, opening the record's text); unresolved ids land in `notFound`; opt-in `maxResponseCharacters` defers overflow to `deferred.records`
- Not registered when `EUROPEPMC_ENABLED=false`

---

### `pubmed_fetch_citation_metrics` <sub>tool</sub>

- Up to 1,000 PMIDs per call; the first 200 distinct are fetched and the rest returned in `overLimit`, PMIDs NIH iCite has no record for in `unavailablePmids`
- Relative Citation Ratio (with a provisional flag), NIH percentile, citation count and rates, Approximate Potential to Translate, MeSH category shares, and clinical citation counts; `includeClinicalCitations` adds `clinicalCitationPmids`, the PMIDs of the clinical articles citing each record (uncapped, so off by default)
- iCite does not flag retractions; check `pubmed_fetch_articles` for notices (Europe PMC records carry them too)
- Source: [NIH iCite](https://icite.od.nih.gov/)

---

### `pubmed_format_citations` <sub>tool</sub>

- Up to 50 PMIDs per call, in any mix of `apa`, `mla`, `bibtex`, `ris`, and `vancouver`
- Bookshelf records cite as edited books, each chapter dated by its own last revision or contribution date; PMIDs that can't be fetched are reported as unavailable
- For an ahead-of-print article with no volume, or the volume `0` PubMed lists before one is assigned, APA cites `*Journal*. Advance online publication.`, Vancouver appends `Epub ahead of print.`, and every style omits the provisional volume, issue, pages, and non-DOI locators; an issue with no volume prints as `(395)` in APA and `2020;(395):1-8` in Vancouver; a title ending in `?` or `!` takes no added period in APA, MLA, and Vancouver; MLA writes a bare forename initial with its period (`Geoffrey D.`)
- Vancouver writes page ranges in elided Citing Medicine form (`1637-1645` → `1637-45`) and names the languages of an article in any but English alone (`German.`, `English, Spanish.`); BibTeX `issn` and RIS `SN` carry the journal's linking ISSN, and RIS `TI` drops its trailing period
- Retractions, errata, and expressions of concern NCBI links to an article come back as `notices` and are shown ahead of its citations; Vancouver adds a `Retraction in:` / `Erratum in:` note and APA a retraction parenthetical, and BibTeX `note` and RIS `N1` carry `Retraction in:`, so a retraction survives import into a reference manager; MLA carries none

---

### `pubmed_find_related` <sub>tool</sub>

- `similar`, `cited_by`, or `references`, up to 500 per page with offset pagination
- `query` keeps only the related articles a PubMed query also matches (`review[pt] AND 2024[dp]`), in the list's order, whichever provider listed them. `totalCount` counts the matches and `unfilteredCount` the list before it. A filter NCBI fails fails the call rather than returning an unfiltered or partial list
- `cited_by` merges NIH iCite's citing list with NCBI ELink's, each PMID once, newest PMID first, so its totals run past ELink's alone (32450107: 615 rather than 463; 14907713: 289,556 rather than 58,867). `source` is `icite` when iCite's citing list is part of the result. When one of the two fails, the other serves alone and `notice` names the one that did not answer: iCite counts as not answering 5 s after ELink has, and an iCite record of no citers never stands alone for a failed ELink. `similar` and `references` use ELink alone
- Rows carry the same identifiers as search summaries: `doi`, `pmcId` and `pmcUrl` when the record has them, and a `pubmedUrl` on every row, plus `languages` and, as search summaries do, `notices` for retractions, errata, and expressions of concern NCBI links to the article
- When neither source has a `cited_by` list, or ELink has none for `similar` or `references`, it falls back to Europe PMC, then OpenAlex, and names the provider that answered; fails as `all_providers_failed` if none can, with each provider's `reason` and whether a later call can clear it (`retryable`) in `data.attempted`. The chain shares the call's one deadline: each step with another behind it (a fallback provider, the `query` filter, then the rows' ESummary) gets half the time left, a provider the deadline left no time to ask is reported `not_reached`, and with none left for the ESummary the rows are `pmid` and `pubmedUrl` only, with a notice

---

### `pubmed_spell_check` <sub>tool</sub>

- Returns `original`, `corrected`, and `hasSuggestion`; corrections land in place, so field tags, operators, spacing, and gene symbols stay as written, and a single letter such as an author initial is never swapped for another
- Values of indexed field tags (`aged[mh]`, `zhang y[au]`, `free full text[sb]`) are kept as written; free-text fields (`[tiab]`, `[ti]`, `[tw]`) are still corrected
- Each correction is checked against PubMed: one with under a tenth of the PubMed records of the word it replaces is dropped and the word kept (`tirzepatide` stays, where ESpell alone returns `irzepatide`), unless ESpell's MeSH dictionary offers a spelling PubMed holds more often than the word (`tirzepatid` → `tirzepatide`). A query ESpell leaves unchanged costs one NCBI request; a corrected one sends up to 12 more, within 10 seconds or the time the tool call has left. A check that cannot run leaves ESpell's correction applied (or the dropped word as written) and a `notice` names it
- Run it after a zero-hit or thin search, then retry `pubmed_search_articles` with `corrected`

---

### `pubmed_lookup_mesh` <sub>tool</sub>

- MeSH records of every type (descriptors, supplementary concepts, qualifiers, pharmacological actions) by name, MeSH unique ID (`D006333`, `C000722731`, `Q000628`), or free-text term, with the exact match pinned first: the record the query names or whose ID it is, a descriptor before a qualifier or pharmacological-action record of the same name or ID, or the heading an entry term maps to; up to 50 per page, continued via `nextOffset`. A larger page size is served at the cap with a notice naming where to continue
- Records carry their MeSH unique ID (`meshId`, e.g. `D000072657`) beside the Entrez UID, their `recordType`, and a `searchTerm`, the PubMed clause that searches them (`"Name"[mh]`, `[nm]` for a supplementary concept, `[pa]`, `[pt]`, `[sh]`); a drug-class heading returns its descriptor and its pharmacological-action record as two records under one name and ID, told apart by `recordType`
- `includeDetails` (default on) adds tree numbers, scope notes, entry terms, `yearIntroduced`, `previousIndexing`, `pharmacologicalActions` (the drug classes, searched as `[pa]`), and, on a supplementary concept, `headingsMappedTo` (the headings NLM indexes its articles under); the exact match on a query's first page also gets its allowable `subheadings`, `broaderHeadings`, and `narrowerHeadings`. Each link is `{ name, meshId, searchTerm }`. Links to records the page doesn't already hold cost one more request; if it fails, records return without links and `notice` says so

---

### `pubmed_lookup_citation` <sub>tool</sub>

- Up to 25 partial citations per call; a journal or a four-digit year is required, and volume, first page, and author sharpen the match
- Each is matched independently and comes back `matched`, `not_found`, or `ambiguous`, with recovery detail
- The queried author is checked by surname against the matched article's full author list, in either name order and with or without diacritics; a miss comes back as an `author_mismatch` warning

---

### `pubmed_convert_ids` <sub>tool</sub>

- Up to 50 ids per call, all of one declared `idType` (`doi`, `pmid`, `pmcid`); only PMC-indexed articles resolve. A DOI may be a resolver link or carry the `doi:` scheme; `requestedId` keeps the spelling sent
- One success or error row per id, in order, so a partial batch never fails; a PMID or PMC ID may be zero-padded, and a PMC ID's prefix lower-case
- An ID Converter answer with no records list is an error, not zero records
- A row for an article PMC holds but has not released carries `releaseDate`, the day it will

---

### `pubmed_save_article` <sub>tool</sub>

- Exactly one of `pmcid`, `pmid`, or `doi`; the article must be in PMC. Saves the PDF of its current PMC version into `PUBMED_SAVE_DIR` and returns `path`, `sizeBytes`, the `license` PMC gives, and `retracted` when PMC marks it so
- Named by PMC ID and version unless `filename` is given (a name, not a path). An existing file is never replaced, the folder is never created, and the bytes are checked against PMC's checksum before the file takes its name
- `no_pdf` when PMC lists no PDF, as for author manuscripts and articles outside its open-access subset; `embargoed` until PMC releases the article
- Offered only over stdio with `PUBMED_SAVE_DIR` set

---

### `pubmed://database/info` <sub>resource</sub>

- Live EInfo call for the `pubmed` database, returned as `application/json`
- `count`, `lastUpdate`, and `fields[]`, whose names are the search tags `pubmed_search_articles` accepts

---

### `research_plan` <sub>prompt</sub>

- Arguments: `title`, `goal`, and `keywords` required; `organism` and `includeAgentPrompts` optional
- Returns a four-phase research plan; `includeAgentPrompts: "true"` adds an agent-guidance block under each of its nine sub-steps, two of which point at tools: the literature review names `pubmed_search_articles` and `pubmed_lookup_mesh`, and the interpretation step names `pubmed_search_articles`

## Features

Built on [`@cyanheads/mcp-ts-core`](https://github.com/cyanheads/mcp-ts-core): stdio and Streamable HTTP transports, pluggable auth (`none` / `jwt` / `oauth`), swappable storage (`in-memory`, `filesystem`, `Supabase`, `Cloudflare KV/R2/D1`), structured logging with optional OpenTelemetry tracing.

PubMed-specific:

- NCBI E-utilities (ESearch, EFetch, ESummary, ELink, ESpell, EInfo, ECitMatch) and the PMC ID Converter, with Europe PMC, OpenAlex, and Unpaywall filling the gaps, and PMC's open-data bucket serving article files
- Shared NCBI request queue: paced request starts, capped concurrency, a cooldown that holds every caller after an NCBI 429, one deadline covering queue wait and retries, and fail-fast for an endpoint whose retries were just spent on an outage: once a call fails on every attempt, after all its retries or at least as many attempts as half of `NCBI_TOTAL_DEADLINE_MS` always fits (5 at defaults), later calls to it make one attempt each until one succeeds
- Upstream bodies are checked where they enter: an ID Converter, Europe PMC, OpenAlex, or Unpaywall body, or a PMC file list, missing the fields a call reads fails with that service's invalid-response error instead of reading as empty, and a schema-failing body is not retried
- One deadline per tool call, 50 s: every upstream request a call makes runs under the smaller of its provider's own deadline and the time the call has left, so a tool that sends several requests or falls back between providers settles inside it, ahead of the 60 s at which MCP clients give up by default
- XML parsing built for PubMed's inconsistent records: structured abstracts, missing fields, varying date formats
- Forgiving identifiers: a zero-padded PMID resolves as the PMID it spells in every tool that takes one, and a zero-padded or lower-case PMC ID as the PMC ID it spells in `pubmed_convert_ids`, `pubmed_fetch_fulltext`, and `pubmed_save_article`; `pubmed_fetch_fulltext` also matches DOIs case-insensitively and PMC IDs with or without the `PMC` prefix; `pubmed_convert_ids`, `pubmed_fetch_fulltext`, and `pubmed_save_article` read a DOI link or `doi:` form as the bare DOI; a blank `""` sent for an optional choice reads as unset
- Hand-rolled citation formatters (APA, MLA, BibTeX, RIS, Vancouver) with no dependencies

Agent-friendly output:

- Provenance in responses: source labels, license fields on full-text and Europe PMC results, best-effort warnings on Unpaywall results, and effective-query echo on searches, so agents can judge what to trust
- Graceful partial failure: batch tools return per-item success/error rows instead of failing the request, with structured status codes and actionable next-step text
- Discriminated output contracts: `source: "pmc" | "unpaywall"`, typed `unavailable` reasons, `viaSource` and `triedTiers` fields, so callers branch on data, not string parsing

## Getting started

Connect to the hosted instance, no install:

```sh
claude mcp add --transport http pubmed-mcp-server https://pubmed.caseyjhand.com/mcp
```

Or run it locally:

```sh
claude mcp add pubmed-mcp-server -- npx -y @cyanheads/pubmed-mcp-server
```

For other clients, add this to the MCP config file:

```json
{
  "mcpServers": {
    "pubmed-mcp-server": {
      "command": "npx",
      "args": ["-y", "@cyanheads/pubmed-mcp-server"]
    }
  }
}
```

An [NCBI API key](https://www.ncbi.nlm.nih.gov/account/settings/) in `NCBI_API_KEY` raises the rate limit from 3 to 10 requests per second (`-e NCBI_API_KEY=your-key`, or an `env` entry). For Docker or a source build, see [Running the server](#running-the-server).

## Configuration

| Variable | Description | Default |
|:---|:---|:---|
| `NCBI_API_KEY` | NCBI API key; raises the rate limit from 3 to 10 req/s. NCBI counts the limit per key (per IP address without one), so processes sharing a key or an address share it. | none |
| `NCBI_ADMIN_EMAIL` | Contact email sent with NCBI requests, as NCBI recommends. | none |
| `NCBI_REQUEST_DELAY_MS` | Minimum gap between NCBI request starts, in ms. | `400` (`120` with a key) |
| `NCBI_MAX_CONCURRENT` | Max concurrent in-flight NCBI requests. | `8` |
| `NCBI_MAX_RETRIES` | Retry attempts for failed NCBI requests. An endpoint where a call failed unreachable on every attempt, after all its retries or at least as many attempts as half of `NCBI_TOTAL_DEADLINE_MS` always fits (5 at defaults), gets one attempt per call until one succeeds. | `6` |
| `NCBI_TIMEOUT_MS` | Per-request HTTP timeout, in ms. | `30000` |
| `NCBI_TOTAL_DEADLINE_MS` | Deadline for one NCBI call across queue wait, retries, and backoff, in ms. A call that can't start in time is rejected at once. A tool call as a whole runs under 50 s, or the larger of this and `EUROPEPMC_TOTAL_DEADLINE_MS` when either is set higher; a value below 50 s still ends the NCBI call at its own. | `50000` |
| `UNPAYWALL_EMAIL` | Contact email for Unpaywall. Setting it enables the Unpaywall tier of `pubmed_fetch_fulltext` for non-PMC DOIs. Use your own address: Unpaywall refuses placeholders such as `you@example.com` on every lookup. | none |
| `UNPAYWALL_TIMEOUT_MS` | Per-request timeout for Unpaywall lookups and content fetches, in ms, or the time the tool call has left when that is less. Each content read is held to 50 MiB. | `20000` |
| `EUROPEPMC_ENABLED` | Set `false` to disable every Europe PMC call: both Europe PMC tools go unregistered, `pubmed_fetch_fulltext` skips that tier, and `pubmed_find_related` skips that fallback. | `true` |
| `EUROPEPMC_EMAIL` | Optional contact email sent with Europe PMC requests. | none |
| `EUROPEPMC_REQUEST_DELAY_MS` | Minimum gap between Europe PMC request starts, in ms. | `200` |
| `EUROPEPMC_MAX_RETRIES` | Retry attempts for failed Europe PMC, OpenAlex, and iCite requests; the iCite request behind `cited_by` makes at most one. | `3` |
| `EUROPEPMC_TIMEOUT_MS` | Per-request timeout for Europe PMC, OpenAlex, and iCite calls, in ms. | `20000` |
| `EUROPEPMC_TOTAL_DEADLINE_MS` | Deadline for one Europe PMC or OpenAlex call across queue wait, retries, and backoff, in ms. iCite calls keep a fixed 50 s deadline. | `45000` |
| `OPENALEX_API_KEY` | Optional [OpenAlex](https://openalex.org/settings/api-key) API key for `pubmed_find_related`'s OpenAlex fallback; raises the daily budget from the shared $0.10/day IP pool to a dedicated $1/day budget and 30 req/s. | none |
| `PUBMED_SAVE_DIR` | Folder `pubmed_save_article` saves PDFs into: an absolute path, or one starting with `~/`, that already exists. The tool is offered only when this is set and the transport is `stdio`. | none |
| `MCP_TRANSPORT_TYPE` | Transport: `stdio` or `http`. | `stdio` |
| `MCP_HTTP_PORT` | HTTP server port. | `3010` |
| `MCP_SESSION_MODE` | HTTP session mode: `stateless`, `stateful`, or `auto`. | `stateless` |
| `MCP_AUTH_MODE` | Authentication: `none`, `jwt`, or `oauth`. | `none` |
| `MCP_LOG_LEVEL` | Log level (`debug`, `info`, `warning`, `error`, etc.). | `info` |
| `LOGS_DIR` | Directory for log files (Node.js only). A relative path resolves against the application root, which for an installed server is the server package's own directory. | `<app-root>/logs` |
| `STORAGE_PROVIDER_TYPE` | Storage backend: `in-memory`, `filesystem`, `supabase`, `cloudflare-kv/r2/d1`. | `in-memory` |
| `OTEL_ENABLED` | Enable [OpenTelemetry](https://github.com/cyanheads/mcp-ts-core/tree/main/docs/telemetry). | `false` |
| `MCP_USAGE_REPORTING` | **Off unless set to `true`.** Opt in to a daily summary of tool-call counts, failure types, and latency, sent to the server's author. Never includes argument values, results, or error messages. Respects `DO_NOT_TRACK`. See [Usage reports](#usage-reports). | unset (off) |

See [`.env.example`](./.env.example) for every server setting and the common framework overrides.

### Usage reports

Usage reports (telemetry) are **off by default**. Nothing is sent unless you set `MCP_USAGE_REPORTING=true`, and `DO_NOT_TRACK` is respected: any value other than `0`, `false`, `no`, or `off` keeps reports off.

When on, the server sends a summary to `https://telemetry.cyanheads.com/v1/reports` once a day and at shutdown: tool-call counts, failure types, latency, the server and runtime versions, OS, and CPU architecture. It identifies the install only by a keyed hash of a random ID and never includes argument values, results, error messages, environment values, or hostnames. Set `MCP_USAGE_REPORTING_ENDPOINT` to use your own receiver. [Full report format](https://github.com/cyanheads/mcp-ts-core/blob/main/framework-skills/api-telemetry/SKILL.md#usage-reports).

## Running the server

### Local development

Requires [Bun v1.5.0](https://bun.sh/) or higher (or Node.js v24+).

- **Clone and install**:

  ```sh
  git clone https://github.com/cyanheads/pubmed-mcp-server.git
  cd pubmed-mcp-server && bun install
  cp .env.example .env   # set NCBI_API_KEY, NCBI_ADMIN_EMAIL, and UNPAYWALL_EMAIL as needed
  ```

- **Build and run the production version**:

  ```sh
  # One-time build
  bun run rebuild

  # Run the built server
  bun run start:http
  # or
  bun run start:stdio
  ```

- **Run checks and tests**:
  ```sh
  bun run devcheck  # Lints, formats, type-checks, and more
  bun run test      # Runs the test suite
  ```

### Docker

```sh
docker run --rm -p 3010:3010 ghcr.io/cyanheads/pubmed-mcp-server:latest
```

The image defaults to HTTP transport, stateless session mode, and logs to `/var/log/pubmed-mcp-server`. To run it over stdio from an MCP client, use `"command": "docker"` with `"args": ["run", "-i", "--rm", "-e", "MCP_TRANSPORT_TYPE=stdio", "ghcr.io/cyanheads/pubmed-mcp-server:latest"]`. To build locally, `docker build -t pubmed-mcp-server .`; OpenTelemetry peer dependencies are installed by default — build with `--build-arg OTEL_ENABLED=false` to omit them.

To save articles from a stdio container, mount the folder at the same path inside and out and set `PUBMED_SAVE_DIR` to it, so the returned path works on the host. The image runs as the user `bun`, which must be able to write to the folder.

## Project structure

| Directory | Purpose |
|:---|:---|
| `src/mcp-server/tools` | Tool definitions (`*.tool.ts`). Thirteen tools across PubMed, PMC, Europe PMC, and NIH iCite. |
| `src/mcp-server/resources` | Resource definitions. Database info resource. |
| `src/mcp-server/prompts` | Prompt definitions. Research plan prompt. |
| `src/services/ncbi` | NCBI E-utilities service layer — API client, queue, parser, formatter. |
| `src/services/europe-pmc` | Europe PMC service — search + `fullTextXML` JATS and `bookXML` Bookshelf retrieval. Reuses the NCBI JATS parser. |
| `src/services/pmc-files` | PMC open-data bucket service — the files PMC lists for an article version, and the checked PDF download. |
| `src/services/unpaywall` | Unpaywall service — DOI → OA location resolution and content fetch (HTML/PDF). HTML extraction runs off-thread: a worker thread per extraction, a 10 s deadline or the time the tool call has left when that is less, two at a time per process. Each content read is held to 50 MiB. |
| `src/services/icite` | NIH iCite service — citation metrics for `pubmed_fetch_citation_metrics` and the citing list `pubmed_find_related` merges into `cited_by`. |
| `src/services/openalex` | OpenAlex service — last-resort provider for `pubmed_find_related`. |
| `src/config` | Server-specific environment variable parsing and validation with Zod. |
| `tests/` | Unit and integration tests, mirroring the `src/` structure. |
| `skills/` | The published `pubmed-guide` agent skill, served over MCP and shipped in the package, the `.mcpb` bundle, and the Docker image. |

## Development guide

See [`CLAUDE.md`](./CLAUDE.md) for development guidelines and architectural rules. The short version:

- Handlers throw, framework catches — no `try/catch` in tool logic
- Use `ctx.log` for logging, `ctx.state` for storage
- Register new tools and resources in the `createApp()` arrays in `src/index.ts`
- Wrap external API calls: validate raw → normalize to domain type → return output schema; never fabricate missing fields

## Contributing

Issues are welcome. Run checks and tests before submitting:

```sh
bun run devcheck
bun run test
```

## License

This project is licensed under the Apache 2.0 License. See the [LICENSE](./LICENSE) file for details.
