# pubmed-mcp-server - Directory Structure

Generated on: 2026-12-30 02:17:15

```text
pubmed-mcp-server/
├── .claude-plugin/
│   └── plugin.json
├── .codex-plugin/
│   ├── mcp.json
│   └── plugin.json
├── .github/
│   ├── ISSUE_TEMPLATE/
│   │   ├── bug_report.yml
│   │   ├── config.yml
│   │   └── feature_request.yml
│   ├── workflows/
│   │   └── codeql.yml
│   ├── CODE_OF_CONDUCT.md
│   ├── CONTRIBUTING.md
│   ├── FUNDING.yml
│   └── SECURITY.md
├── .vscode/
│   ├── extensions.json
│   └── settings.json
├── changelog/
│   ├── 2.0.x/
│   ├── 2.1.x/
│   ├── 2.10.x/
│   ├── 2.11.x/
│   ├── 2.12.x/
│   ├── 2.13.x/
│   ├── 2.2.x/
│   ├── 2.3.x/
│   ├── 2.4.x/
│   ├── 2.5.x/
│   ├── 2.6.x/
│   ├── 2.7.x/
│   ├── 2.8.x/
│   ├── 2.9.x/
│   └── template.md
├── docs/
│   ├── design.md
│   └── mcpmed-pr-draft.md
├── framework-skills/
│   ├── add-app-tool/
│   │   └── SKILL.md
│   ├── add-prompt/
│   │   └── SKILL.md
│   ├── add-resource/
│   │   └── SKILL.md
│   ├── add-service/
│   │   └── SKILL.md
│   ├── add-skill/
│   │   └── SKILL.md
│   ├── add-test/
│   │   └── SKILL.md
│   ├── add-tool/
│   │   └── SKILL.md
│   ├── api-auth/
│   │   └── SKILL.md
│   ├── api-canvas/
│   │   └── SKILL.md
│   ├── api-config/
│   │   └── SKILL.md
│   ├── api-context/
│   │   └── SKILL.md
│   ├── api-errors/
│   │   └── SKILL.md
│   ├── api-linter/
│   │   └── SKILL.md
│   ├── api-mirror/
│   │   └── SKILL.md
│   ├── api-services/
│   │   ├── references/
│   │   │   ├── graph.md
│   │   │   ├── llm.md
│   │   │   └── speech.md
│   │   └── SKILL.md
│   ├── api-telemetry/
│   │   └── SKILL.md
│   ├── api-testing/
│   │   └── SKILL.md
│   ├── api-utils/
│   │   ├── references/
│   │   │   ├── formatting.md
│   │   │   ├── parsing.md
│   │   │   └── security.md
│   │   └── SKILL.md
│   ├── api-workers/
│   │   └── SKILL.md
│   ├── code-simplifier/
│   │   └── SKILL.md
│   ├── design-mcp-server/
│   │   └── SKILL.md
│   ├── field-test/
│   │   └── SKILL.md
│   ├── git-wrapup/
│   │   └── SKILL.md
│   ├── maintenance/
│   │   └── SKILL.md
│   ├── orchestrations/
│   │   ├── workflows/
│   │   │   ├── field-test-fix.md
│   │   │   ├── fix-wrapup-release.md
│   │   │   ├── greenfield-build.md
│   │   │   └── maintenance-release.md
│   │   └── SKILL.md
│   ├── polish-docs-meta/
│   │   ├── references/
│   │   │   ├── agent-protocol.md
│   │   │   ├── package-meta.md
│   │   │   ├── readme.md
│   │   │   └── server-json.md
│   │   └── SKILL.md
│   ├── release-and-publish/
│   │   └── SKILL.md
│   ├── release-pr-review/
│   │   └── SKILL.md
│   ├── report-issue-framework/
│   │   └── SKILL.md
│   ├── report-issue-local/
│   │   └── SKILL.md
│   ├── security-pass/
│   │   └── SKILL.md
│   ├── setup/
│   │   └── SKILL.md
│   ├── techniques/
│   │   ├── references/
│   │   │   └── outline-on-overflow.md
│   │   └── SKILL.md
│   └── tool-defs-analysis/
│       └── SKILL.md
├── schemas/
│   └── ncbi-dtd/
│       ├── eInfo_020511.dtd
│       ├── eLink_020511.dtd
│       ├── ePost_020511.dtd
│       ├── eSearch_020511.dtd
│       ├── eSpell.dtd
│       ├── eSummary_041029.dtd
│       └── pubmed_250101.dtd
├── scripts/
│   ├── build-changelog.ts
│   ├── build.ts
│   ├── check-dependency-specifiers.ts
│   ├── check-docs-sync.ts
│   ├── check-framework-antipatterns.ts
│   ├── check-skill-versions.ts
│   ├── check-skills-sync.ts
│   ├── clean-mcpb.ts
│   ├── clean.ts
│   ├── corpus-add.ts
│   ├── devcheck.ts
│   ├── install-otel.ts
│   ├── lint-mcp.ts
│   ├── lint-packaging.ts
│   ├── list-skills.ts
│   ├── release-github.ts
│   └── tree.ts
├── skills/
│   └── pubmed-guide/
│       └── SKILL.md
├── src/
│   ├── config/
│   │   └── server-config.ts
│   ├── mcp-server/
│   │   ├── prompts/
│   │   │   └── definitions/
│   │   │       └── research-plan.prompt.ts
│   │   ├── resources/
│   │   │   └── definitions/
│   │   │       └── database-info.resource.ts
│   │   └── tools/
│   │       └── definitions/
│   │           ├── _author-names.ts
│   │           ├── _budget.ts
│   │           ├── _cited-by.ts
│   │           ├── _concepts.ts
│   │           ├── _europepmc-query.ts
│   │           ├── _europepmc-record.ts
│   │           ├── _filter-clauses.ts
│   │           ├── _fulltext-budget.ts
│   │           ├── _fulltext-file-links.ts
│   │           ├── _fulltext-filter.ts
│   │           ├── _fulltext-format.ts
│   │           ├── _fulltext-identifiers.ts
│   │           ├── _fulltext-names.ts
│   │           ├── _fulltext-notices.ts
│   │           ├── _fulltext-schemas.ts
│   │           ├── _fulltext-tiers.ts
│   │           ├── _geo-series.ts
│   │           ├── _letters.ts
│   │           ├── _micro-sign.ts
│   │           ├── _notices.ts
│   │           ├── _outline-shares.ts
│   │           ├── _page-size.ts
│   │           ├── _pubmed-query.ts
│   │           ├── _query-terms.ts
│   │           ├── _related-filter.ts
│   │           ├── _retryable-failure.ts
│   │           ├── _save-filename.ts
│   │           ├── _schemas.ts
│   │           ├── _shared-load.ts
│   │           ├── _summary-row.ts
│   │           ├── _term-mapping.ts
│   │           ├── _text.ts
│   │           ├── _visible-text.ts
│   │           ├── convert-ids.tool.ts
│   │           ├── fetch-articles.tool.ts
│   │           ├── fetch-citation-metrics.tool.ts
│   │           ├── fetch-fulltext.tool.ts
│   │           ├── find-related.tool.ts
│   │           ├── format-citations.tool.ts
│   │           ├── lookup-citation.tool.ts
│   │           ├── lookup-mesh.tool.ts
│   │           ├── pubmed-europepmc-fetch.tool.ts
│   │           ├── pubmed-europepmc-search.tool.ts
│   │           ├── save-article.tool.ts
│   │           ├── search-articles.tool.ts
│   │           └── spell-check.tool.ts
│   ├── services/
│   │   ├── europe-pmc/
│   │   │   ├── api-client.ts
│   │   │   ├── europe-pmc-service.ts
│   │   │   ├── request-queue.ts
│   │   │   └── types.ts
│   │   ├── icite/
│   │   │   ├── api-client.ts
│   │   │   ├── icite-service.ts
│   │   │   └── types.ts
│   │   ├── ncbi/
│   │   │   ├── formatting/
│   │   │   │   ├── citation-formatter.ts
│   │   │   │   └── language-names.ts
│   │   │   ├── parsing/
│   │   │   │   ├── article-parser.ts
│   │   │   │   ├── book-chapter-parser.ts
│   │   │   │   ├── esummary-parser.ts
│   │   │   │   ├── geo-series.ts
│   │   │   │   ├── ordered-xml-parser-options.ts
│   │   │   │   ├── pmc-article-parser.ts
│   │   │   │   ├── pmc-asset-files.ts
│   │   │   │   ├── pmc-associated-data.ts
│   │   │   │   ├── pmc-front-statements.ts
│   │   │   │   ├── pmc-xml-helpers.ts
│   │   │   │   ├── section-subjects.ts
│   │   │   │   ├── statement-wording.ts
│   │   │   │   ├── text-helpers.ts
│   │   │   │   └── xml-helpers.ts
│   │   │   ├── api-client.ts
│   │   │   ├── field-tags.ts
│   │   │   ├── ncbi-service.ts
│   │   │   ├── pmc-article-url.ts
│   │   │   ├── request-queue.ts
│   │   │   ├── response-handler.ts
│   │   │   └── types.ts
│   │   ├── openalex/
│   │   │   ├── api-client.ts
│   │   │   ├── openalex-service.ts
│   │   │   └── types.ts
│   │   ├── pmc-files/
│   │   │   └── pmc-files-service.ts
│   │   ├── unpaywall/
│   │   │   ├── html-extraction.ts
│   │   │   ├── html-extraction.worker.ts
│   │   │   ├── types.ts
│   │   │   └── unpaywall-service.ts
│   │   ├── call-deadline.ts
│   │   ├── doi.ts
│   │   ├── error-contracts.ts
│   │   ├── fetch-redaction.ts
│   │   ├── markdown-escape.ts
│   │   ├── null-as-absent.ts
│   │   └── save-file.ts
│   └── index.ts
├── tests/
│   ├── config/
│   │   └── server-config.test.ts
│   ├── corpus/
│   │   ├── fixtures/
│   │   │   ├── pmc/
│   │   │   │   ├── pmc10455816/
│   │   │   │   │   ├── expect.json
│   │   │   │   │   ├── expected.md
│   │   │   │   │   ├── meta.json
│   │   │   │   │   └── source.xml
│   │   │   │   ├── pmc10666927/
│   │   │   │   │   ├── expect.json
│   │   │   │   │   ├── expected.md
│   │   │   │   │   ├── meta.json
│   │   │   │   │   └── source.xml
│   │   │   │   ├── pmc10707391/
│   │   │   │   │   ├── expect.json
│   │   │   │   │   ├── expected.md
│   │   │   │   │   ├── meta.json
│   │   │   │   │   └── source.xml
│   │   │   │   ├── pmc10754557/
│   │   │   │   │   ├── expect.json
│   │   │   │   │   ├── expected.md
│   │   │   │   │   ├── meta.json
│   │   │   │   │   └── source.xml
│   │   │   │   ├── pmc10799778/
│   │   │   │   │   ├── expect.json
│   │   │   │   │   ├── expected.md
│   │   │   │   │   ├── meta.json
│   │   │   │   │   └── source.xml
│   │   │   │   ├── pmc11176230/
│   │   │   │   │   ├── expect.json
│   │   │   │   │   ├── expected.md
│   │   │   │   │   ├── meta.json
│   │   │   │   │   └── source.xml
│   │   │   │   ├── pmc11292240/
│   │   │   │   │   ├── expect.json
│   │   │   │   │   ├── expected.md
│   │   │   │   │   ├── meta.json
│   │   │   │   │   └── source.xml
│   │   │   │   ├── pmc11609225/
│   │   │   │   │   ├── expect.json
│   │   │   │   │   ├── expected.md
│   │   │   │   │   ├── meta.json
│   │   │   │   │   └── source.xml
│   │   │   │   └── pmc12806063/
│   │   │   │       ├── expect.json
│   │   │   │       ├── expected.md
│   │   │   │       ├── meta.json
│   │   │   │       └── source.xml
│   │   │   └── pubmed/
│   │   │       ├── pmid31844417/
│   │   │       │   ├── expect.json
│   │   │       │   ├── expected.md
│   │   │       │   ├── meta.json
│   │   │       │   └── source.xml
│   │   │       ├── pmid34026693/
│   │   │       │   ├── expect.json
│   │   │       │   ├── expected.md
│   │   │       │   ├── meta.json
│   │   │       │   └── source.xml
│   │   │       ├── pmid34116029/
│   │   │       │   ├── expect.json
│   │   │       │   ├── expected.md
│   │   │       │   ├── meta.json
│   │   │       │   └── source.xml
│   │   │       ├── pmid38206746/
│   │   │       │   ├── expect.json
│   │   │       │   ├── expected.md
│   │   │       │   ├── meta.json
│   │   │       │   └── source.xml
│   │   │       ├── pmid38869518/
│   │   │       │   ├── expect.json
│   │   │       │   ├── expected.md
│   │   │       │   ├── meta.json
│   │   │       │   └── source.xml
│   │   │       └── pmid39624286/
│   │   │           ├── expect.json
│   │   │           ├── expected.md
│   │   │           ├── meta.json
│   │   │           └── source.xml
│   │   ├── ATTRIBUTION.md
│   │   ├── attribution.ts
│   │   ├── corpus.test.ts
│   │   ├── expect.ts
│   │   ├── features.ts
│   │   ├── fixtures.ts
│   │   ├── invariants.test.ts
│   │   ├── invariants.ts
│   │   ├── meta.test.ts
│   │   ├── pubmed-checks.test.ts
│   │   ├── pubmed-corpus.test.ts
│   │   ├── pubmed-expect.ts
│   │   ├── pubmed-fixtures.ts
│   │   ├── pubmed-invariants.ts
│   │   ├── pubmed-meta.test.ts
│   │   ├── pubmed-run-tools.ts
│   │   └── run-tool.ts
│   ├── mcp-server/
│   │   ├── prompts/
│   │   │   └── definitions/
│   │   │       └── research-plan.prompt.test.ts
│   │   ├── resources/
│   │   │   └── definitions/
│   │   │       └── database-info.resource.test.ts
│   │   └── tools/
│   │       └── definitions/
│   │           ├── _author-names.test.ts
│   │           ├── _budget.test.ts
│   │           ├── _cited-by.test.ts
│   │           ├── _europepmc-query.test.ts
│   │           ├── _filter-clauses.test.ts
│   │           ├── _fuzz-helpers.ts
│   │           ├── _geo-series.test.ts
│   │           ├── _letters.test.ts
│   │           ├── _mesh-esummary-fixtures.ts
│   │           ├── _micro-sign.test.ts
│   │           ├── _outline-shares.test.ts
│   │           ├── _page-size.test.ts
│   │           ├── _pubmed-query.test.ts
│   │           ├── _related-filter.test.ts
│   │           ├── _retryable-failure.test.ts
│   │           ├── _save-filename.test.ts
│   │           ├── _schemas.test.ts
│   │           ├── _summary-row.test.ts
│   │           ├── _term-mapping.test.ts
│   │           ├── _text.test.ts
│   │           ├── _visible-text.test.ts
│   │           ├── convert-ids-per-element.test.ts
│   │           ├── convert-ids.tool.test.ts
│   │           ├── europepmc-search-failures.test.ts
│   │           ├── fetch-articles.record-fields.test.ts
│   │           ├── fetch-articles.tool.test.ts
│   │           ├── fetch-citation-metrics.tool.test.ts
│   │           ├── fetch-fulltext-book-chapters.test.ts
│   │           ├── fetch-fulltext-file-links.test.ts
│   │           ├── fetch-fulltext-jats-sections.test.ts
│   │           ├── fetch-fulltext-jats-text.test.ts
│   │           ├── fetch-fulltext-routing.test.ts
│   │           ├── fetch-fulltext-statements.test.ts
│   │           ├── fetch-fulltext-supplementary-files.test.ts
│   │           ├── fetch-fulltext.tool.test.ts
│   │           ├── find-related-openalex-reason.test.ts
│   │           ├── find-related-retryability.test.ts
│   │           ├── find-related-shared-loads.test.ts
│   │           ├── find-related.tool.test.ts
│   │           ├── format-citations.tool.test.ts
│   │           ├── input-aliases.test.ts
│   │           ├── lookup-citation-esummary.test.ts
│   │           ├── lookup-citation-truncation.test.ts
│   │           ├── lookup-citation.tool.test.ts
│   │           ├── lookup-mesh-link-failures.test.ts
│   │           ├── lookup-mesh.tool.test.ts
│   │           ├── pubmed-europepmc-fetch.tool.test.ts
│   │           ├── pubmed-europepmc-search.tool.test.ts
│   │           ├── query-micro-sign.test.ts
│   │           ├── refused-query.test.ts
│   │           ├── save-article.tool.test.ts
│   │           ├── search-articles-author-names.test.ts
│   │           ├── search-articles-count-only.test.ts
│   │           ├── search-articles.tool.test.ts
│   │           ├── security.test.ts
│   │           ├── spell-check.tool.test.ts
│   │           ├── styled-letters.test.ts
│   │           ├── tools.fuzz.test.ts
│   │           ├── unknown-pmid-envelope.test.ts
│   │           └── zero-padded-pmid.test.ts
│   ├── services/
│   │   ├── europe-pmc/
│   │   │   ├── fixtures/
│   │   │   │   ├── citations-empty.json
│   │   │   │   ├── citations-errmsg.json
│   │   │   │   ├── citations.json
│   │   │   │   ├── references-none.json
│   │   │   │   ├── references.json
│   │   │   │   ├── search-core-notices.json
│   │   │   │   ├── search-core-pmc-lookup.json
│   │   │   │   ├── search-core-single-no-id-entry.json
│   │   │   │   ├── search-core-zero.json
│   │   │   │   ├── search-errmsg.json
│   │   │   │   └── search-lite.json
│   │   │   ├── _notice-fixtures.ts
│   │   │   ├── _preprint-fixtures.ts
│   │   │   ├── europe-pmc-abstract.test.ts
│   │   │   ├── europe-pmc-service.test.ts
│   │   │   └── types.test.ts
│   │   ├── icite/
│   │   │   ├── fixtures/
│   │   │   │   └── pubs-sample.json
│   │   │   ├── _icite-fixtures.ts
│   │   │   └── icite-service.test.ts
│   │   ├── ncbi/
│   │   │   ├── formatting/
│   │   │   │   ├── citation-formatter.edge.test.ts
│   │   │   │   └── citation-formatter.test.ts
│   │   │   ├── parsing/
│   │   │   │   ├── _associated-data-fixtures.ts
│   │   │   │   ├── _book-fixtures.ts
│   │   │   │   ├── _coi-suppl-mesh-fixtures.ts
│   │   │   │   ├── _comments-corrections-fixtures.ts
│   │   │   │   ├── _entity-fixtures.ts
│   │   │   │   ├── _geo-fixtures.ts
│   │   │   │   ├── _investigator-fixtures.ts
│   │   │   │   ├── _language-fixtures.ts
│   │   │   │   ├── _notice-fixtures.ts
│   │   │   │   ├── _numbering-fixtures.ts
│   │   │   │   ├── _other-abstract-fixtures.ts
│   │   │   │   ├── _pagination-fixtures.ts
│   │   │   │   ├── _status-fixtures.ts
│   │   │   │   ├── _suffix-fixtures.ts
│   │   │   │   ├── _title-date-fixtures.ts
│   │   │   │   ├── article-parser.test.ts
│   │   │   │   ├── book-chapter-parser.test.ts
│   │   │   │   ├── esummary-parser.test.ts
│   │   │   │   ├── geo-series.test.ts
│   │   │   │   ├── pmc-article-parser.test.ts
│   │   │   │   ├── pmc-asset-files.test.ts
│   │   │   │   ├── pmc-associated-data.test.ts
│   │   │   │   ├── pmc-front-statements.test.ts
│   │   │   │   ├── pmc-xml-helpers.test.ts
│   │   │   │   ├── section-subjects.test.ts
│   │   │   │   ├── text-helpers.test.ts
│   │   │   │   └── xml-helpers.test.ts
│   │   │   ├── _espell-fixtures.ts
│   │   │   ├── _fake-clock.test.ts
│   │   │   ├── _fake-clock.ts
│   │   │   ├── api-client.test.ts
│   │   │   ├── ecitmatch-truncation.test.ts
│   │   │   ├── efetch-timeout-retry.test.ts
│   │   │   ├── endpoint-fail-fast.test.ts
│   │   │   ├── field-tags.test.ts
│   │   │   ├── idconvert-http-400.test.ts
│   │   │   ├── ncbi-service.test.ts
│   │   │   ├── rate-limit-cooldown.test.ts
│   │   │   ├── request-queue.test.ts
│   │   │   ├── response-handler.inline-markup.test.ts
│   │   │   ├── response-handler.test.ts
│   │   │   └── transient-500-retry.test.ts
│   │   ├── openalex/
│   │   │   ├── fixtures/
│   │   │   │   ├── cited-by-empty.json
│   │   │   │   ├── cited-by.json
│   │   │   │   ├── resolve.json
│   │   │   │   ├── work-sparse.json
│   │   │   │   └── work.json
│   │   │   └── openalex-service.test.ts
│   │   ├── pmc-files/
│   │   │   ├── fixtures/
│   │   │   │   ├── PMC11222129.1.json
│   │   │   │   ├── PMC11711298.2.json
│   │   │   │   ├── PMC11790012.1.json
│   │   │   │   ├── PMC4818075.1.json
│   │   │   │   └── PMC6910084.1.json
│   │   │   ├── _bucket-fixtures.ts
│   │   │   ├── _lookup-stub.ts
│   │   │   ├── pmc-files-download.test.ts
│   │   │   └── pmc-files-service.test.ts
│   │   ├── unpaywall/
│   │   │   ├── fixtures/
│   │   │   │   └── extraction-fixture.worker.ts
│   │   │   ├── _dns-stub.ts
│   │   │   ├── html-extraction.test.ts
│   │   │   └── unpaywall-service.test.ts
│   │   ├── call-deadline.test.ts
│   │   ├── error-contracts.test.ts
│   │   ├── markdown-escape.test.ts
│   │   ├── retry-gate.test.ts
│   │   └── save-file.test.ts
│   ├── tools/
│   ├── _helpers.test.ts
│   ├── _helpers.ts
│   ├── index.test.ts
│   └── landing-env-example.test.ts
├── .dockerignore
├── .env.example
├── .gitattributes
├── .gitignore
├── .mcpbignore
├── AGENTS.md
├── biome.json
├── bun.lock
├── bunfig.toml
├── CHANGELOG.md
├── CITATION.cff
├── CLAUDE.md
├── devcheck.config.json
├── Dockerfile
├── LICENSE
├── manifest.json
├── mcp.json
├── package.json
├── plugin.json
├── README.md
├── server.json
├── tsconfig.build.json
├── tsconfig.json
├── tsconfig.scripts.json
└── vitest.config.ts
```

_Note: This tree excludes files and directories matched by .gitignore and default patterns._
