---
name: pubmed-guide
description: PubMed query syntax, identifier crosswalks, and gates for the pubmed_* tools over PubMed, PubMed Central, Europe PMC, and NIH iCite. Use when building a MeSH-based or systematic search, resolving a reference list or DOIs to PMIDs, judging how cited an article is, getting full text, or finding preprints and records PubMed lacks.
license: Apache-2.0
metadata:
  author: cyanheads
  version: "1.6"
---

## Scope

Biomedical literature: PubMed records (MEDLINE, PubMed Central, NCBI Bookshelf), PMC full text, Europe PMC (adds preprints, patents, Agricola), and NIH iCite citation metrics. Keyless. `NCBI_API_KEY` raises NCBI's rate ceiling, `UNPAYWALL_EMAIL` adds an Unpaywall full-text tier, `OPENALEX_API_KEY` gives OpenAlex fallback calls a dedicated daily budget, and a deployment that sets `EUROPEPMC_ENABLED=false` registers neither Europe PMC tool.

- Full text only where an open copy exists: PMC, Europe PMC's open-access subset, or, with `UNPAYWALL_EMAIL` set, a copy Unpaywall finds. A subscription article outside all three comes back in `unavailable`.
- iCite metrics are keyed by PMID, so a work PubMed doesn't index has none here.
- Trial registrations appear only as accessions in `pubmed_fetch_articles` `dataBanks`; the registry record itself is a ClinicalTrials.gov server's job. Literature outside biomedicine belongs to an OpenAlex or Crossref server.

## Identifiers

| ID | Form | Comes from |
|:--|:--|:--|
| PMID | digits | `pubmed_search_articles`, `pubmed_lookup_citation`, a `MED` hit of `pubmed_europepmc_search` (its `epmcId` is the PMID), a `MED` entry in a Europe PMC preprint's `versionLinks` (its `epmcId` is the PMID) |
| PMCID | `PMC` + digits | `pmcId` on `pubmed_fetch_articles` records, search summaries, and `pubmed_find_related` rows; `pubmed_convert_ids` |
| DOI | `10.…/…`; `pubmed_convert_ids` and `pubmed_fetch_fulltext` also read its `https://doi.org/…` link or `doi:` form as the bare DOI | `doi` on `pubmed_fetch_articles` records, search summaries, `pubmed_find_related` rows, and Europe PMC hits |
| Europe PMC `source` + `epmcId` | `PPR1306463` | `pubmed_europepmc_search` hits, and `versionLinks` and `notices` entries on Europe PMC hits and records; preprints and patents often carry no PMID or DOI |
| MeSH record | descriptor name, the clause in `searchTerm`, or the unique ID: `D`, `C`, or `Q` + six or nine digits, which `pubmed_lookup_mesh` reads as it does a name | `name`, `searchTerm`, and `meshId` on `pubmed_lookup_mesh` results; on `pubmed_fetch_articles` records, the `descriptorUi` and `qualifierUi` in `meshTerms` and the `ui` in `chemicals` and `supplementaryConcepts` |
| ORCID | `0000-0002-5446-9969` | `orcid` on `pubmed_fetch_articles` authors, when the record carries one |

Crosswalks:

- **PMID → DOI or PMCID:** `pubmed_fetch_articles`, for any PubMed record. Every `pmid` or `pmids` input takes PMIDs only: a PMC ID or DOI there is rejected with a pointer to the tool or field that reads one. Never strip a PMC ID to its digits: PMC3531190 is PMID 23193287, and PMID 3531190 is an unrelated article.
- **DOI → PMID:** `pubmed_convert_ids` takes the bare DOI, its `https://doi.org/…` link, or the `doi:` form, and answers only for articles in PMC; `10.1056/NEJMoa1911303` (not in PMC) fails there. Search `10.1056/NEJMoa1911303[doi]` with `pubmed_search_articles` (returns 31535829), or `DOI:"10.1056/NEJMoa1911303"` with `pubmed_europepmc_search`, whose hit carries the PMID.
- **ORCID → an author's papers:** `0000-0002-5446-9969[auid]` in `pubmed_search_articles` returned 46 records. It matches only records whose author entry carries that ORCID, however the name is spelled.

## Gates

### Building a PubMed search

| Syntax | Matches |
|:--|:--|
| `term[tiab]`, `term[ti]` | title and abstract words; title only |
| `"a b"[tiab:~3]` | both words within 3 of each other |
| `"Name"[mh]`, `[mh:noexp]`, `[majr]` | MeSH heading plus every narrower heading; the heading alone; as a major topic |
| `"Name"[pa]` | records indexed with any substance that has that pharmacological action |
| `"Name"[nm]` | records indexed with that supplementary concept (a drug or chemical with no descriptor, a `chemicals` entry on `pubmed_fetch_articles` with a `C` UI; or a disease, protocol, or organism, a `supplementaryConcepts` entry); no `[mh]` clause matches one |
| `"Heading/qualifier"[mh]` | the heading restricted to one subheading, the qualifier taken from the exact match's `subheadings` |
| `"Randomized Controlled Trial"[pt]` | publication type |
| `McMurray JJ[au]`, `<orcid>[auid]` | author name; author ORCID |
| `"N Engl J Med"[ta]` | journal abbreviation |
| `2019[dp]`, `2026/10/20:2026/10/31[edat]`, `2026/11[mhda]` | publication date; date added to PubMed; date MeSH-indexed (ranges as `start:end`) |
| `<doi>[doi]` | DOI |
| `pubmed pmc[sb]` | records with a PMC copy |

- **Read `notice` before using a count.** It flags a field tag PubMed did not recognize and searched as free text (`heart failure[xyz]` returned 385,186 unrestricted records) and a clause that matched nothing, with advice by the clause's field: resolve a MeSH-vocabulary clause with `pubmed_lookup_mesh` and search its `searchTerm`, give a journal as its NLM abbreviation (`N Engl J Med`) or ISSN, and a language as its English name or three-letter code (`english`, `eng`; `en` matches nothing). It also names a journal or MeSH term searched under PubMed's own name for it: check the journal, since initials can map to another one (`EHJ` is *Egypt Heart J*). It also flags a quoted phrase PubMed searched as separate words (the count is not limited to the phrase) and a `:~N` clause outside `[ti]`, `[tiab]`, and `[ad]`; an empty result points to `pubmed_spell_check` first. Fix the query; never report that count. A page that reaches PubMed's 9,999-record window says how many matches no `offset` reaches; split the query by `dateRange`.
- **Screen by language from the results.** Search summaries and `pubmed_find_related` rows carry `languages` (NLM codes such as `ger`), so `pubmed_fetch_articles` is not needed for it. A record in another language usually has an English `title` in square brackets; one NLM has not translated shows its original-language title, so screen on `languages`, not on the title.
- **Read `pubmed_spell_check`'s `notice`.** A correction PubMed barely holds (under a tenth of the word's records) is dropped and the word kept; `notice` names any correction applied without that check because it could not run, and any word kept without its MeSH-spelling check. Verify those with a search before relying on `corrected`.
- **In `query`, a MeSH term is the descriptor `name`, never a synonym.** `"SGLT2 inhibitors"[MeSH Terms]` matched nothing although the descriptor lists it as an entry term; `Sodium-Glucose Transporter 2 Inhibitors` is the name. Look the concept up first and search the record's `searchTerm`: a supplementary concept (a specific drug or chemical) is searched as `"Name"[nm]`, because no `[mh]` clause matches it, and `meshTerms` takes headings only, so it goes in `query`. The `meshTerms` filter does map a synonym (`heart attack`) when PubMed has one heading for it.
- **Combine names inside a filter.** `author` takes `Liu DR OR Kim JS`; `language` takes `english, french`. An exclusion with nothing before it goes in `query` (`asthma NOT english[Language]`).
- **Put a term right before every NOT.** PubMed drops the NOT of `asthma AND NOT review[pt]`, or of a query that opens with one, and returns the records it should exclude; `notice` says so. Write `asthma NOT review[pt]`, or `all[sb] NOT review[pt]` in the `query` of `pubmed_find_related`.
- **Write numbers without `#`.** PubMed reads `#1`, even inside quotes, as a past search and refuses the query (`ncbi_query_refused`); search `"patient 1"`.
- **A heading introduced inside the searched dates can miss earlier literature.** A record with `yearIntroduced` inside the date range was indexed before then under the headings in its `previousIndexing`. Look each up with `pubmed_lookup_mesh` by name, without its years, and search the `searchTerm` returned. A current heading returns its own; a retired one matches nothing as `[mh]` and resolves to the heading that holds its records: `"Heart Failure, Congestive"[mh]` matched 0 with `2000:2005[dp]`, and the lookup returns `"Heart Failure"[mh]`, which matched 15,780.
- **MeSH misses the newest records.** A `pubmed_fetch_articles` record whose `indexingStatus` is `Publisher`, `In-Process`, `In-Data-Review`, or `PubMed-not-MEDLINE` has no `meshTerms` yet or never will, so a `[mh]` clause misses it; `publicationStatus` `aheadofprint` marks an online-first record. Indexing lags, so for records added 2026-10-01 to 2026-11-02 `"Heart Failure"[mh]` matched 212 and `"heart failure"[tiab]` 1,747. OR each MeSH clause with `[tiab]` synonyms from the descriptor's entry terms whenever recent work counts.
- **A drug class needs `[pa]` beside `[mh]`.** An article about one drug is indexed under that drug's headings, not its class: 38320128, "Dapagliflozin and Anemia in Patients with Chronic Kidney Disease", carries no SGLT2-inhibitor heading. `"Sodium-Glucose Transporter 2 Inhibitors"[pa] NOT "Sodium-Glucose Transporter 2 Inhibitors"[mh]` returned 2,354 such records. Look the drug up with `pubmed_lookup_mesh` and search each `pharmacologicalActions` entry's `searchTerm` rather than assuming the class. `pubmed_lookup_mesh` lists such a class twice with one name and MeSH ID, the descriptor first (`recordType` `descriptor`) and then its pharmacological-action record (`pharmacological-action`); the one name serves both tags.
- **`[mh]` explodes.** `"Heart Failure, Systolic"[mh] NOT "Heart Failure"[mh]` is 0; the same against `[mh:noexp]` is 1,429. Use `[mh:noexp]` when the narrower headings don't belong. On the exact match, `narrowerHeadings` names the headings one level down, which the explode includes, and `broaderHeadings` the ones a level up, to widen the search.
- **A quoted phrase searches PubMed's phrase index.** An untagged phrase missing from it is searched as separate words, not as the phrase (`"dapagliflozin mortality"`: 714), including when PubMed maps it to author terms (`"smith jd zzqxw"` ran as `smith, jd[Author] OR smith jd[Author] OR smith jd[Investigator]`: 1,873), and a search that then returns 0 follows the empty-result guidance after that notice; a tagged one matches nothing (`"dapagliflozin mortality"[tiab]`: 0). The notice says which and gives `"dapagliflozin mortality"[tiab:~0]`, the words next to each other in any order (2); `:~3` allows three words between them (47). Proximity works only in `[ti]`, `[tiab]`, `[ad]`, on two or more words with no `*`. Counts as of 2026-12-03.
- **Free full text is not a PMC copy.** The free-full-text filter counts articles free anywhere (141,777 for `"heart failure"[tiab]`); `AND pubmed pmc[sb]` in its place matches the 101,121 with a PMC copy, the tier `pubmed_fetch_fulltext` reads first.
- **Batch, don't loop.** Without an API key the server spaces NCBI requests 400 ms apart across all its callers, so parallel calls only queue. Pass many IDs per call; each tool's array limit is in its schema.

### Resolving references

- **One wrong field sinks an ECitMatch lookup.** 31535829 cited with year 2020 came back `not_found`, not matched with a warning; the same citation without the year matched. `The Lancet` failed where `Lancet` and `New England Journal of Medicine` matched. Retry a `not_found` with the doubtful field dropped, or the journal as its NLM abbreviation (`Lancet`), before falling back to search.
- **A title search returns the paper's correspondence too.** `"Dapagliflozin in Patients with Heart Failure and Reduced Ejection Fraction"[ti]` returned 9 records: the trial (31535829), five more under the same title (32130820 is a NEJM letter typed Letter and Comment), and three longer titles containing it. Pick by publication type, first author, and date from `pubmed_fetch_articles`.

### Citations and full text

- **`cited_by` is not a citation count.** It lists citing PubMed records, merging iCite's citing list with NCBI ELink's, each PMID once, and its total can run ahead of or behind any one source's count. For 31535829 it totals 5,649 (iCite's list of 5,646 merged with ELink's 3,475), iCite's `citationCount` is 5,646, and Europe PMC's `citedByCount` is 5,458. Report iCite's count or RCR for how cited a paper is; use `cited_by` to list citing records. When `source` is `ncbi`, or a `notice` says one of the two did not answer, the list is one source's alone and can miss citers.
- **Read `notices` before relying on an article.** Search summaries, `pubmed_find_related` rows, `pubmed_fetch_articles` records, and `pubmed_format_citations` results carry the retraction, erratum, expression-of-concern, and republication links NCBI records, and `pubmed_europepmc_search` `core` hits and `pubmed_europepmc_fetch` records carry Europe PMC's (`lite` hits none); their text opens with a `**Retracted:**` or `**Notices:**` block. Absent `notices` on a search or related row can also mean ESummary did not describe the record. `pubmed_fetch_fulltext` `notices` — on the article and on flagged `references[]` entries — come from the JATS deposit itself: a missing list does not prove an article or cited reference was never retracted outside PMC, and `pubmed_fetch_articles` reads NCBI's links for any PMID.
- **Front-matter notes come last.** On a PMC article, notes a publisher places in the front matter, such as a data availability statement, come back as sections after the back matter; find one by filtering `sections` on its title, not by position.
- **A `sections` filter that matched in part is not a missing section.** When some terms matched an article and others did not, the `notice` names the unmatched terms per article; a results section titled "Findings" misses a filter on "Results". Call again with `overflowMode` `outline`, a small `maxCharacters`, and no `sections` to read the article's headings, then filter by those.
- **An `unavailable` entry is not proof that no free full text exists.** `unqueriedTiers` names a tier this deployment skipped that could have served it (Unpaywall without `UNPAYWALL_EMAIL`), `fetch-failed` can mean an Unpaywall copy over the 50 MiB read limit (the tier `detail` says), a `not-attempted` tier whose `detail` says the tool call's deadline left it no time was never asked (call again for that id alone), and `service-error` is an upstream failure (Europe PMC answered PPR829124's full text with HTTP 500 although its search hit set `hasFullTextXml`) or, when the `detail` names `UNPAYWALL_EMAIL`, an address Unpaywall refuses for every DOI: calling again won't help, so tell the user the server's operator has to change that setting. Say which tiers answered.

## Workflows

**Systematic search.** `pubmed_spell_check` the user's terms, then `pubmed_lookup_mesh` each concept for its `searchTerm` and entry terms. Build `("Descriptor"[mh] OR synonym[tiab] OR …) AND (…)` from the `searchTerm` clauses per the gates, adding `[pa]` for a drug class. Size it with `maxResults` 0 and read `notice`, then add publication types and dates. PubMed serves only the first 9,999 records of a set, so split a larger one by date range. Fetch metadata with `pubmed_fetch_articles` in batches, then full text for the included set. Run the same concepts as free text through `pubmed_europepmc_search` with `sources` `PPR` for preprints, and drop each preprint whose `versionLinks` has a `Preprint of` record already in the set, reading the preprint side, since a journal record's `Preprint in` names only one of its preprint versions.

**Resolve a reference list.** Split each reference into journal, year, volume, first page, and first author, and send them to `pubmed_lookup_citation` 25 at a time. On `matched`, compare `matchedFirstAuthor` and read `warnings`; on `ambiguous`, fetch the `candidatePmids` and pick; on `not_found`, apply the ECitMatch gate, then a `[ti]` search, then `TITLE:"…"` in `pubmed_europepmc_search` for preprints. Format with `pubmed_format_citations`, whose `notices` carry retractions and errata.

**How cited is this paper.** Resolve it to a PMID, then `pubmed_fetch_citation_metrics` for RCR, NIH percentile, and citation count; a paper added this year may not be scored yet (42951449, October 2026). Check `pubmed_fetch_articles` for a retraction before relying on the numbers: 9500320 keeps RCR 41.0 and the 99.8th percentile though its publication types include Retracted Publication. `pubmed_find_related` `cited_by` then lists citing records to read, newest PMID first. Pass `query` (`review[pt] AND 2024[dp]`) to list only the citers that match a PubMed query. For the clinical articles citing it, set `includeClinicalCitations` on `pubmed_fetch_citation_metrics` and pass the `clinicalCitationPmids` to `pubmed_fetch_articles`; the list is uncapped, so ask for it on a few papers at a time.

**A preprint or a record PubMed lacks.** `pubmed_europepmc_search` with `sources` `PPR`; add `AND HAS_FT:Y` to keep records with full text (16 of 69 preprints on dapagliflozin and heart failure). A hit's `preprintServer` names where it was posted, and a `Preprint of` link is its published version (fetch with `pubmed_europepmc_fetch`, or pass a `MED` id to `pubmed_fetch_articles`); the link's `note` says how Europe PMC matched them, and a Crossref relation is stronger evidence than a title and first-author match. A `core` hit's `notices` flag a retraction or erratum Europe PMC links to the record. `pubmed_europepmc_fetch` returns the whole abstract; `pubmed_fetch_fulltext` with the DOI returns the body when Europe PMC holds it (`10.21203/rs.3.rs-8604461/v1` did).
