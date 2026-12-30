/**
 * @fileoverview Full-text fetch tool. Resolves full-text articles through a
 * three-stage chain: NCBI PMC EFetch → Europe PMC `fullTextXML`, or `bookXML`
 * for an NCBI Bookshelf chapter → Unpaywall.
 * Accepts three input fields, alone or together, naming at most 50 distinct
 * identifiers between them. The first 10 in routing order are fetched; the rest
 * are returned unfetched in `overLimit`, before any upstream request:
 *
 *   - `pmcids` — fetch directly by PMC ID, once per record however it is
 *     spelled (`PMC123`, `pmc123`, `123`, zero-padded `PMC0123`), and reported
 *     in `PMC<digits>` form. Articles not in PMC fall through to EPMC by PMC ID,
 *     then to Unpaywall when the DOI is available.
 *   - `pmids` — resolve PMID → PMCID via PMC ID Converter, then run the chain.
 *     A zero-padded PMID runs as the PMID it spells; `unavailable[]` and
 *     `deferred.ids` report it as the caller wrote it.
 *   - `dois` — resolve DOI → PMCID via the PMC ID Converter (mirroring `pmids`),
 *     then run the chain. DOIs with no PMC counterpart fall through to EPMC
 *     search-by-DOI → fullTextXML, then Unpaywall (EPMC-only OA, preprints).
 *     DOIs are case-insensitive: every casing of one DOI runs the chain once,
 *     and `unavailable[]` reports each casing as the caller wrote it. A DOI link
 *     or `doi:` form is read as its bare DOI before any of this, so the bare DOI
 *     is the spelling reported. (#299)
 *
 * The singular `pmcid`, `pmcId`, `pmid`, and `doi` are unadvertised aliases of
 * these fields, and a lone string under any of them reads as a one-element
 * array. (#221)
 *
 * Routing runs `pmcids`, then `pmids`, then `dois`. Every tier keys its work on
 * the record — PMC on the PMCID, Europe PMC on the search hit's `source` + `id`,
 * Unpaywall on the lowercased DOI — and the first id to reach a record owns it:
 * a later id naming the same article joins the owner's chain as another caller
 * id, so the article is fetched and returned once. Each `unavailable[]` entry,
 * deferred id, and over-limit id carries the field its id was sent in.
 *
 * Output uses a discriminated union on `source` (`pmc` | `unpaywall`) with an
 * extra `viaSource` discriminator that records which layer produced the
 * content. EPMC's JATS reuses the `pmc` schema shape because it's the same
 * DTD, and so does a Bookshelf chapter, read as an article with its `book`;
 * `viaSource: 'europepmc'` distinguishes it from PMC EFetch output. An
 * Unpaywall article takes its title from Unpaywall's record, else the Europe
 * PMC record the chain searched, else (HTML only) the page itself.
 *
 * A Bookshelf report Europe PMC holds only the executive summary of goes on to
 * Unpaywall, which can have the whole report. With no copy there, the summary is
 * returned as a chapter is, and `notice` says that it is one. (#397)
 *
 * An Unpaywall article returned because PMC or Europe PMC failed, or because Europe
 * PMC had no text for a record it marks open access, carries its chain in
 * `triedTiers`, and `notice` names it: the article may have structured text.
 *
 * Every upstream failure is folded into each id's `triedTiers` rather than
 * thrown. A failed PMC ID Converter lookup is the `pmc` tier's `service-error`
 * for each `pmids` or `dois` entry it was resolving, and those ids go on to
 * Europe PMC and Unpaywall as ids with no PMC counterpart do. The call fails
 * only on its input or the caller's cancellation, so the declared `errors[]`
 * covers the handler's own input check alone. (#168, #319)
 *
 * The whole chain runs under one deadline, started as the handler starts. Each
 * step that a later tier could still back up, the ID routing included, runs
 * under half the time left as it starts, and the last under the rest. A tier
 * the deadline left no time to start sends nothing and is recorded
 * `not-attempted`; one whose upstream request it cut records its usual failure
 * with the provider's `*_deadline_exceeded` reason, and an Unpaywall copy whose
 * text extraction it stopped, or left no time to start, records `parse-failed`.
 * (#310, #319)
 *
 * Once every tier has finished, the articles PMC holds are looked up in its
 * open-data bucket for links to their PDF and files. That step can add up to 5
 * seconds and never costs an article: one it could not check is returned without
 * links and named in `notice`. (#381)
 *
 * @module src/mcp-server/tools/definitions/fetch-fulltext.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, serializationError } from '@cyanheads/mcp-ts-core/errors';
import { getServerConfig } from '@/config/server-config.js';
import { type CallDeadline, shareDeadline, startCallDeadline } from '@/services/call-deadline.js';
import { getEuropePmcService } from '@/services/europe-pmc/europe-pmc-service.js';
import { getNcbiService } from '@/services/ncbi/ncbi-service.js';
import { parsePmcArticle } from '@/services/ncbi/parsing/pmc-article-parser.js';
import { findAll, findOne, type JatsNodeList } from '@/services/ncbi/parsing/pmc-xml-helpers.js';
import type { IdConvertRecord } from '@/services/ncbi/types.js';
import { getUnpaywallService } from '@/services/unpaywall/unpaywall-service.js';
import { buildDeferralNotice, fitWholeItems } from './_budget.js';
import { conceptMeta, EDAM_DATA_RETRIEVAL, SCHEMA_SCHOLARLY_ARTICLE } from './_concepts.js';
import { applyPmcBudget, type BudgetOptions, countDroppedSections } from './_fulltext-budget.js';
import { linkPmcFiles } from './_fulltext-file-links.js';
import {
  type ArticleSectionFilterMiss,
  applyPmcFilters,
  isBodylessArticle,
  type PmcFilterOptions,
  splitSectionFilter,
} from './_fulltext-filter.js';
import {
  formatPmcArticle,
  formatSectionCap,
  formatTierChain,
  formatTruncation,
  formatUnpaywallArticle,
  formatUnqueriedTiers,
} from './_fulltext-format.js';
import {
  type CallerId,
  FETCH_LIMIT,
  groupIdsByField,
  type IdType,
  idFieldLists,
  requestedIds,
  requestKey,
  resendLines,
  splitAtFetchLimit,
} from './_fulltext-identifiers.js';
import { articleDisplayId } from './_fulltext-names.js';
import {
  buildBodylessNotice,
  buildMissedStructuredTextNotice,
  buildOlderChapterTextNotice,
  buildOverLimitNotice,
  buildReportSummaryNotice,
  buildSectionCapNotice,
  buildSectionFilterMissNotice,
  buildTruncationNotice,
  buildUncheckedLinksNotice,
  buildUnextractableTablesNotice,
  buildUnmatchedTermsNotice,
  collectUnextractableTables,
  type OlderChapterText,
  type ReportSummary,
  type WholeBook,
} from './_fulltext-notices.js';
import {
  ArticleSchema,
  DeferredSchema,
  type FulltextArticle,
  OverLimitSchema,
  type PmcArticleSchema,
  type SectionCapArticleSchema,
  SectionCapSchema,
  type TriedTierSchema,
  type TruncatedArticleSchema,
  TruncationSchema,
  UnavailableSchema,
  type UnpaywallArticleSchema,
  type UnqueriedTierSchema,
} from './_fulltext-schemas.js';
import {
  type EpmcServedArticle,
  epmcTierFromMiss,
  type FallbackCandidate,
  fetchPubmedDois,
  hasTimeLeft,
  missedStructuredText,
  outOfTime,
  reasonFromChain,
  resolveUnpaywall,
  runEpmcStage,
  tierFailureDetail,
  unpaywallReasonToTierOutcome,
} from './_fulltext-tiers.js';
import {
  doiInputSchema,
  normalizePmcid,
  normalizePmid,
  pmcidStringSchema,
  pmidInputSchema,
} from './_schemas.js';
import { escapeMarkdownInParagraph } from './_text.js';

/** Distinct identifiers one call may name across the three fields. (#222) */
const MAX_IDENTIFIERS = 50;

/**
 * Compose the tool description for the fallback tiers enabled in this
 * deployment. PMC EFetch is always present; Europe PMC (`EUROPEPMC_ENABLED`)
 * and Unpaywall (`UNPAYWALL_EMAIL`) are optional, so the advertised chain must
 * match what the server can actually deliver — otherwise the model requests
 * recoveries that silently can't happen.
 */
export function buildFulltextDescription(tiers: {
  europePmc: boolean;
  unpaywall: boolean;
}): string {
  const base =
    'Fetch full-text articles from PubMed Central as structured sections — the body, then back matter such as acknowledgments, funding, competing-interest, and data availability statements, and appendices — with tables and references.';
  const epmcClause =
    'Europe PMC (structured text of its open-access subset: articles, preprints, and NCBI Bookshelf chapters such as StatPearls and GeneReviews)';
  const unpaywallClause =
    'Unpaywall — publisher-hosted or institutional open-access copies as HTML-as-Markdown or PDF-as-text';

  let fallback: string;
  if (tiers.europePmc && tiers.unpaywall) {
    fallback = `When PMC misses, transparently falls back to ${epmcClause}, then to ${unpaywallClause}.`;
  } else if (tiers.europePmc) {
    fallback = `When PMC misses, transparently falls back to ${epmcClause}.`;
  } else if (tiers.unpaywall) {
    fallback = `When PMC misses, falls back to ${unpaywallClause}.`;
  } else {
    fallback =
      'Full text is sourced from PubMed Central only; articles not in PMC return no full text in this configuration.';
  }

  const doiTail =
    tiers.europePmc && tiers.unpaywall
      ? '; preprints and EPMC-only OA fall through to the Europe PMC and Unpaywall layers'
      : tiers.europePmc
        ? '; open-access preprints recover via Europe PMC'
        : tiers.unpaywall
          ? '; DOIs with no PMC copy recover via Unpaywall open access'
          : '';
  const input = `Name articles by \`pmcids\` (PMC IDs directly), \`pmids\` (PubMed IDs, auto-resolved), \`dois\` (DOIs, auto-resolved to PMC via the ID Converter${doiTail}), or any mix of the three — up to ${MAX_IDENTIFIERS} distinct identifiers; the first ${FETCH_LIMIT} are fetched per call, the rest returned in \`overLimit\`; an article several of them name is fetched and returned once.`;
  const budget =
    'Two independent character controls: `maxCharacters` caps body text per article, `maxResponseCharacters` caps the whole response and defers articles past the ceiling whole, listing them in `deferred.ids` for a follow-up call.';

  return `${base} ${fallback} ${input} ${budget}`;
}

const serverConfig = getServerConfig();

export const fetchFulltextTool = tool('pubmed_fetch_fulltext', {
  description: buildFulltextDescription({
    europePmc: serverConfig.europepmcEnabled,
    unpaywall: Boolean(serverConfig.unpaywallEmail),
  }),
  annotations: { readOnlyHint: true, openWorldHint: true },
  _meta: conceptMeta([SCHEMA_SCHOLARLY_ARTICLE, EDAM_DATA_RETRIEVAL]),
  sourceUrl:
    'https://github.com/cyanheads/pubmed-mcp-server/blob/main/src/mcp-server/tools/definitions/fetch-fulltext.tool.ts',

  // Every upstream call sits behind a catch that folds the failure into
  // `unavailable[].triedTiers` — the ID routing's `idConvert` lookups as the
  // `pmc` tier's outcome — so no service reason reaches a caller, and none is
  // declared here. (#168, #319) `blank_filter` is the handler's own input
  // check, raised before any upstream request. (#186)
  errors: [
    {
      reason: 'blank_filter',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A `sections` element holds no visible character — only whitespace, or invisible characters such as a zero-width space — so it names no heading. An exactly-empty element is not blank here; it is skipped.',
      recovery:
        'Give each named `sections` element a heading term such as Methods, or make it an empty string, which is skipped; omit `sections` for no filter. The same blank element will be rejected again.',
      retryable: false,
    },
  ] as const,

  // Never advertised; rewritten to the canonical key before the schema parses.
  // Singular spellings sibling tools and this tool's own output use; a lone
  // string under one becomes a one-element array. (#221) `maxCharsPerArticle`
  // names what `maxCharacters` is, the per-article body budget. (#258)
  inputAliases: {
    pmcid: 'pmcids',
    pmcId: 'pmcids',
    pmid: 'pmids',
    doi: 'dois',
    maxCharsPerArticle: 'maxCharacters',
  },

  input: z
    .object({
      pmcids: z
        .array(pmcidStringSchema)
        .min(1)
        .max(MAX_IDENTIFIERS)
        .optional()
        .describe(
          `PMC IDs to fetch (e.g. ["PMC9575052"]). Combinable with \`pmids\` and \`dois\` — up to ${MAX_IDENTIFIERS} distinct identifiers across the three; the first ${FETCH_LIMIT} are fetched per call, the rest returned in \`overLimit\`. PMC IDs with no retrievable full text fall through to Europe PMC, then to Unpaywall on the DOI the chain resolves for them.`,
        ),
      pmids: z
        .array(pmidInputSchema('Pass PMC IDs as pmcids and DOIs as dois.'))
        .min(1)
        .max(MAX_IDENTIFIERS)
        .optional()
        .describe(
          `PubMed IDs. Combinable with \`pmcids\` and \`dois\` — up to ${MAX_IDENTIFIERS} distinct identifiers across the three; the first ${FETCH_LIMIT} are fetched per call, the rest returned in \`overLimit\`. Articles in PMC are returned as structured JATS; articles not in PMC, and NCBI Bookshelf chapters, fall through to Europe PMC (when EPMC has their open-access XML), then to Unpaywall when \`UNPAYWALL_EMAIL\` is set and a DOI is available.`,
        ),
      // A link or `doi:` form reaches the handler as its bare DOI, so every id
      // the chain keys, counts, and echoes is the bare DOI. (#299)
      dois: z
        .array(doiInputSchema)
        .min(1)
        .max(MAX_IDENTIFIERS)
        .optional()
        .describe(
          `DOIs to resolve (e.g. ["10.21203/rs.3.rs-9010375/v1"]), one per element. Combinable with \`pmcids\` and \`pmids\` — up to ${MAX_IDENTIFIERS} distinct identifiers across the three; the first ${FETCH_LIMIT} are fetched per call, the rest returned in \`overLimit\`. Resolved to a PMCID via the PMC ID Converter and returned as structured JATS when the article is in PMC; DOIs with no PMC counterpart (preprints, EPMC-only OA) fall through to Europe PMC, then Unpaywall, when those layers are enabled.`,
        ),
      includeReferences: z
        .boolean()
        .default(false)
        .describe('Include reference list. Applies to `source=pmc` results only.'),
      includeTables: z
        .boolean()
        .default(true)
        .describe(
          "Include the article's tables — cells, captions, labels and footnotes. On by default because a dropped table takes its numbers with it. Table-dense articles pay for it: rendered tables typically add 12–17% to an article record and can more than double it. Set false to omit them, or cap the cost with `maxCharacters`, which drops tables it cannot fit whole. Applies to `source=pmc` results only.",
        ),
      includeAssets: z
        .boolean()
        .default(true)
        .describe(
          "Include the article's figures and supplementary material — `assets[]`, each with its label, caption, enclosing section and deposit pointer, and a figure's alt text and long description where the publisher deposits them. On by default because it is cheaper than tables: a median asset-bearing article grows about 10%, and the body prose already refers to these by label. Alt text, long descriptions and figure notes add a median of about 1,700 characters to an article that has them, and up to about 35,000. Set false to omit them, which also removes the `[Figure: …]` / `[Supplementary: …]` markers from the section text, since without the array they point at nothing. Prose-shaped blocks — lists, definition lists, block quotes, boxed text, preformatted blocks, displayed formulae — are section text rather than assets and this switch never affects them. Applies to `source=pmc` results only.",
        ),
      maxSections: z
        .number()
        .int()
        .min(1)
        .optional()
        .describe(
          'Maximum top-level sections, counted after `sections`. Back-matter sections count and follow the body, so a cap drops them first. The sections it drops are named per article in `sectionCap`. Applies to `source=pmc` results only.',
        ),
      sections: z
        .array(z.string())
        .optional()
        .describe(
          'Filter to specific sections by title (e.g. ["Introduction", "Methods", "Results", "Discussion"]). A term matches a section or subsection title at any nesting depth, case-insensitively, as a substring — "resul" matches "Results". Back-matter sections match the same way: by their own titles, or by their kind when they carry neither a title nor a label — "appendix" matches a section titled "Appendix A", "footnotes" an untitled footnote group. A label is never matched, so an appendix labelled "Appendix A" under a title of its own matches only on that title. A term that matches no title in an article finds sections by subject instead, when it begins a usual name for that subject: "competing interests" finds "Conflicts of Interest", "materials and methods" finds "Methods", and "funding" finds acknowledgments that say who funded the work, or a statement deposited with no heading, which comes back titled "Notes", "Footnotes", or its subject, or with no title. The subjects are introduction, methods, results, discussion, conclusions, acknowledgments, funding, competing interests, author contributions, data availability, ethics, supporting information, and abbreviations. A section that matches is returned whole; one kept only because a nested subsection matched keeps its heading as a breadcrumb, with its own text cleared and only the matching branch beneath it. Tables and assets narrow with the filter: one that no surviving section holds or links is dropped. Empty strings are skipped, so `[""]` applies no filter; an element of only whitespace or invisible characters, such as a zero-width space, is rejected. Applies to `source=pmc` results only.',
        ),
      maxCharacters: z
        .number()
        .int()
        .min(1)
        .optional()
        .describe(
          'Per-article budget for body text, in characters. Counts `source=pmc` section and subsection text — which carries the inline blocks the parser renders in place, such as lists, definition lists, block quotes, boxed text, preformatted blocks and displayed formulae — plus table label, caption, cell and footnote text and asset label, caption and `href` text, including the alt text and long description of a figure; or the `source=unpaywall` `content` body. Titles, abstracts, identifiers, file links, licenses, notices, and references are never counted or shortened. Shortened text ends at the last word boundary inside its allowance, so it can come back a few characters under it; a section or subsection whose allowance cannot hold its first word returns no text rather than part of that word, so it is dropped in `truncate` mode and heading-only in `outline` mode, while text that is one unbroken token, such as a sequence or URL, is cut at the allowance. The counted unit is that text alone — the Markdown grid `content[]` renders around the cells (pipes, padding, the divider row, headings) is scaffolding this budget does not measure, so a table renders longer than it costs here. Body sections are served first, then tables, then assets, then back-matter sections, each spending what is left, in document order. For tables and assets, admission stops at the first one that does not fit, a table in several parts counting as one, and every one from there on is dropped whole rather than cut mid-row or returned with a shortened caption or description, counted in `truncation.omittedTables` / `truncation.omittedAssets` and named in `truncation.articles[].omittedTableNames` / `omittedAssetNames`. Back matter takes only what remains and is shortened or dropped as body sections are; `sections` still returns it after the body. Applied after `sections`, `maxSections`, `includeReferences`, `includeTables`, and `includeAssets`, so semantic filtering is unaffected. This knob alone bounds only bodies: the response-wide ceiling it implies is this value times the number of articles returned, plus every uncounted field. Use `maxResponseCharacters` for a true whole-response ceiling. Omit for the full body.',
        ),
      maxCharactersPerSection: z
        .number()
        .int()
        .min(1)
        .optional()
        .describe(
          'Budget for a single top-level section, in characters, counting the section text plus its subsections. Combine with `maxCharacters` to cap both one section and the article; the tighter of the two wins. Applies to `source=pmc` results only.',
        ),
      maxResponseCharacters: z
        .number()
        .int()
        .min(1)
        .optional()
        .describe(
          'Opt-in ceiling for the whole response, in characters — the true response-wide counterpart to the per-article `maxCharacters`. Each article is measured as the JSON record it is returned as, after every filter and the per-article body budget: title, abstract, sections, references, identifiers, license and source metadata — every field it carries. One ledger covers all tiers, so PMC-, Europe PMC-, and Unpaywall-served articles spend the same budget. Articles are kept in the order `articles` lists them until the next one would cross the ceiling; that article and the rest are deferred whole (never partially populated) and listed in `deferred.ids`. Response envelope fields — counts, `unavailable`, `truncation`, `sectionCap`, `deferred` itself — are not counted. Omit to return every resolved article.',
        ),
      overflowMode: z
        .enum(['truncate', 'outline'])
        .default('truncate')
        .describe(
          'How to spend `maxCharacters` across an article that exceeds it. truncate: fill sections in document order, so early sections stay whole, the section the budget runs out in is cut, and every section or subsection past that point is dropped (counted in `truncation.omittedSections`). outline: every section and subsection keeps its heading, and the budget is split evenly at every level — across the top-level sections, then inside each one across its own text and each subsection — with what a short part does not need going to the rest. A part whose share would cut it to under 100 characters (or under `maxCharactersPerSection`, when that is lower) returns heading-only instead, its share going to the others, emptying the last such part first; a part that fits its share keeps all its text however short, and a cut excerpt ends at the last word boundary inside its share, so it can run somewhat under that floor. A heading the budget left empty is marked as such in the rendered text. In both modes the body sections spend the budget first and back-matter sections share what the body, tables, and assets leave. Use it to survey what an article contains before requesting specific `sections`. Ignored when no budget is set, and identical for `source=unpaywall` bodies, which have no headings to preserve.',
        ),
    })
    // Counted in each field's canonical form, the one its chain keys on, so the
    // ceiling is settled before any upstream request; the handler then fetches
    // the first FETCH_LIMIT the same way. (#192, #222)
    .superRefine((v, refinement) => {
      const distinct = new Set(requestedIds(v).map((r) => r.key));
      if (distinct.size === 0) {
        refinement.addIssue({
          code: 'custom',
          message: 'Provide at least one of `pmcids`, `pmids`, or `dois`.',
        });
      } else if (distinct.size > MAX_IDENTIFIERS) {
        refinement.addIssue({
          code: 'custom',
          message: `\`pmcids\`, \`pmids\`, and \`dois\` together name ${distinct.size} distinct identifiers; a call accepts at most ${MAX_IDENTIFIERS} and fetches the first ${FETCH_LIMIT} — split them across calls.`,
        });
      }
    }),

  output: z.object({
    articles: z
      .array(ArticleSchema)
      .describe(
        'Full-text articles in routing order — `pmcids`, then `pmids`, then `dois`, request order within each — each at the position of the id it would be deferred under, whichever tier served it. An article several ids name appears once.',
      ),
    totalReturned: z
      .number()
      .describe(
        'Number of articles in this response. Under a `maxResponseCharacters` budget this counts the kept articles only; `deferred.deferredCount` covers the rest.',
      ),
    unavailable: z
      .array(UnavailableSchema)
      .optional()
      .describe(
        'Per-identifier explanations for any requested PMIDs, PMCIDs, or DOIs with no returnable full text. `idType` names the field each id was sent in. Distinct from `deferred`: re-calling helps here only after an upstream failure, such as `service-error`, and an id never appears in both. Ids past the per-call limit are listed in `overLimit`, never here.',
      ),
    truncation: TruncationSchema.optional(),
    sectionCap: SectionCapSchema.optional(),
    deferred: DeferredSchema.optional(),
    overLimit: OverLimitSchema.optional(),
  }),

  // Recovery guidance for twelve cases — a `sections` filter that removed every
  // section (#80), `sections` terms that matched nothing in an article other
  // terms matched (#298), a record the chain could only retrieve as front
  // matter (#86) or, from Bookshelf, as a whole book's contents list (#382), a
  // report returned as its executive summary (#397), a Bookshelf chapter whose text
  // is over a year older than its record (#382), an Unpaywall copy standing in for
  // structured text a tier failed to return, a table returned with no cell values
  // (#111), a body the per-article character budget shortened (#81), top-level sections
  // `maxSections` cut (#268), articles the whole-response budget withheld (#100),
  // identifiers past the per-call fetch limit (#222), and articles whose PDF and file
  // links could not be checked (#381).
  // Agent-facing context surfaced via ctx.enrich.notice() to structuredContent
  // and content[]; absent when none applies.
  enrichment: {
    notice: z
      .string()
      .optional()
      .describe(
        'Optional guidance for a partial or empty body. A `sections`-filter miss names the requested terms and affected article id(s) and suggests retrying without `sections`. A `sections` filter that matched in an article only in part names, per article, the terms that matched nothing there. Both point at `overflowMode: "outline"` for the section and subsection headings and name returned articles only. A metadata-only record names the id(s) the chain could retrieve as front matter only, or a whole NCBI Bookshelf book with the page to read it at, and points at `pubmed_fetch_articles` for the abstract. A returned article that is only the executive summary of an NCBI Bookshelf report is named as one, with why Unpaywall returned no copy of the full report. A Bookshelf chapter whose text is dated over a year before its Europe PMC record names both dates and the Bookshelf page that has the current version. An Unpaywall copy returned because PMC or Europe PMC failed, or because Europe PMC had no text for a record it marks open access, is named with what that tier reported, and with a call to repeat after a failure. A table returned with no cell values names the affected table(s), the article each came from, and why the cells cannot be recovered. A budgeted response names the characters returned versus carried and points at `truncation`. A `maxSections` cap that dropped sections names, per article, how many it kept of how many and the titles it left out, and points at `sections` or a larger cap. A response-wide budget that deferred articles names the ids to re-request. Identifiers past the per-call limit are named with the field to resend each under. Articles whose PDF and file links were not checked are named with the reason; their text is not affected. Absent when none of those applies.',
      ),
    truncated: z
      .boolean()
      .optional()
      .describe(
        'True when a character budget shortened at least one returned body or withheld a whole article, when `maxSections` dropped top-level sections from a returned article, or when the call named more distinct identifiers than one call fetches. Absent when every requested identifier was fetched and every resolved article is present with its full post-filter body. The per-article body accounting is in `truncation`; the sections the cap dropped are in `sectionCap`; the withheld ids are in `deferred`; the unfetched ids are in `overLimit`.',
      ),
  },

  async handler(input, ctx) {
    // Every upstream call below runs under this one deadline, or a share of it. (#310)
    const deadline = startCallDeadline();
    const idCount =
      (input.pmcids?.length ?? 0) + (input.pmids?.length ?? 0) + (input.dois?.length ?? 0);
    ctx.log.info('Executing pubmed_fetch_fulltext', {
      hasPmcids: !!input.pmcids,
      hasPmids: !!input.pmids,
      hasDois: !!input.dois,
      idCount,
    });

    // A blank `sections` element fails the call before any upstream request;
    // every stage filters on the nonblank terms alone. (#186)
    const sectionFilter = splitSectionFilter(input.sections);
    if (sectionFilter.blank.length > 0) {
      const one = sectionFilter.blank.length === 1;
      throw ctx.fail(
        'blank_filter',
        `${sectionFilter.blank.map((path) => `\`${path}\``).join(', ')} ${one ? 'holds' : 'hold'} only whitespace or invisible characters, so ${one ? 'it names' : 'they name'} no section heading.`,
        { fields: sectionFilter.blank },
      );
    }
    const filters: PmcFilterOptions = { ...input, sections: sectionFilter.terms };

    // Settled before any upstream request: every tier below works the fetched
    // ids alone, and the rest are handed back in `overLimit`. (#222)
    const { fetched, overLimit: overLimitIds } = splitAtFetchLimit(input);

    // ── Chain tracking ──────────────────────────────────────────────────────
    // Per-input-id tier history (the `triedTiers` array on unavailable entries).
    // Keys: canonical PMID for a `pmids` entry, prefixed PMCID for a `pmcids`
    // entry, first-submitted casing for a `dois` entry — disjoint shapes, so
    // one map holds all three. `recoveredIds` collects ids the chain produced an
    // article for, so we can skip them when building `unavailable[]`.
    const chainByInput = new Map<string, z.infer<typeof TriedTierSchema>[]>();
    const recoveredIds = new Set<string>();
    // Per-input-id set of tiers this deployment has not configured AND that
    // could have served that id — the `unqueriedTiers` array on unavailable
    // entries. Insertion order is chain order, so the array reads in the order
    // the tiers would have run. A tier skipped as inapplicable is never marked;
    // that is a settled answer, not an incomplete search. (#110)
    const unqueriedByInput = new Map<string, Set<z.infer<typeof UnqueriedTierSchema>>>();
    const markUnqueried = (inputId: string, tier: z.infer<typeof UnqueriedTierSchema>) => {
      const tiers = unqueriedByInput.get(inputId) ?? new Set<z.infer<typeof UnqueriedTierSchema>>();
      tiers.add(tier);
      unqueriedByInput.set(inputId, tiers);
    };
    // Back-map from a prefixed PMCID to the input id that owns its record — the
    // PMC ID itself, or the PMID or DOI the converter placed on it — so the PMC
    // stage attributes recoveries and misses to the original input id.
    const pmcidToInputId = new Map<string, string>();
    // A DOI the routing learned for a PMC record — from the converter, or from a
    // `dois` entry that named it — so a PMC miss can still reach Unpaywall
    // without another lookup, whichever field owns the record.
    const doiByPmcRecord = new Map<string, string>();
    // Articles whose `sections` filter removed every section, or matched only some
    // of its terms — collected across the PMC and EPMC stages to drive their
    // recovery notices via ctx.enrich.notice (#80, #298).
    const sectionFilterMisses: ArticleSectionFilterMiss[] = [];
    // Input ids whose PMC or EPMC record carried no body sections at all, each
    // with the book when it is a whole Bookshelf one (#382). Those records are
    // not full-text hits, so the chain continues past them; ids still
    // unrecovered at the end drive the metadata-only recovery notice (#86).
    const bodylessInputIds = new Map<string, WholeBook | undefined>();
    // Reports Europe PMC holds only the executive summary of, by input id, held
    // back while Unpaywall can still have the whole report. (#397)
    const heldSummaries = new Map<string, EpmcServedArticle>();
    // Returned Bookshelf chapters whose text is over a year older than their record. (#382)
    const olderTexts: OlderChapterText[] = [];
    // Per-article character accounting collected across all three stages, plus
    // the running count of sections the budget dropped. Empty when no budget was
    // requested or nothing exceeded it (#81).
    const truncatedArticles: z.infer<typeof TruncatedArticleSchema>[] = [];
    let omittedSections = 0;
    // Per-article lists of the top-level sections `maxSections` cut, from the
    // PMC and EPMC stages. Empty when no cap was set or none cut a section. (#268)
    const sectionCapArticles: z.infer<typeof SectionCapArticleSchema>[] = [];
    // The input id each returned article was requested under, so the
    // whole-response budget can hand deferred articles back as identifiers the
    // caller can re-submit rather than whatever id the article happens to
    // carry — a `pmids` request recovers articles keyed by PMCID. (#100)
    const inputIdByArticle = new Map<FulltextArticle, string>();
    // The article version each PMC-shaped article's XML names, kept off the article
    // itself so the whole-response budget never measures it. (#381)
    const versionIds = new Map<z.infer<typeof PmcArticleSchema>, string>();
    // The caller's own spellings of each chain key, each with the field it was
    // sent in, so `unavailable[]` and `deferred` report what was submitted and
    // where. A PMID's chain runs on its canonical form and a DOI's once however
    // many casings name it, so those keys gather several spellings; a PMC ID is
    // reported in its `PMC<digits>` key form. The first entry is the key's own,
    // the id that opened the chain; an id that reaches a record another one
    // already owns is folded in after it (see `joinChain`). (#161, #166, #192)
    const callerIds = new Map<string, CallerId[]>();
    const addCallerId = (key: string, callerId: CallerId) => {
      const spellings = callerIds.get(key) ?? [];
      if (!spellings.some((s) => s.id === callerId.id && s.idType === callerId.idType)) {
        spellings.push(callerId);
      }
      callerIds.set(key, spellings);
    };
    // A joined spelling's own tiers from before its join, and the length of the
    // owner's chain at that point: it reports those tiers, then only what the
    // owner's chain gained afterwards, never a step another id took. (#192)
    const ownChainOf = new Map<
      CallerId,
      { tried: z.infer<typeof TriedTierSchema>[]; from: number }
    >();
    /**
     * Fold `joiner` into `owner` once both are known to name one record: the
     * joiner's spellings become caller ids of the owner's chain, so the record is
     * worked once and every spelling is recovered with it, or reported
     * unavailable with its own tiers up to the join and the owner's after. (#192)
     */
    const joinChain = (joiner: string, owner: string) => {
      const joinerChain = chainByInput.get(joiner) ?? [];
      const from = chainByInput.get(owner)?.length ?? 0;
      for (const callerId of callerIds.get(joiner) ?? []) {
        const own = ownChainOf.get(callerId);
        const tried = [...(own?.tried ?? []), ...joinerChain.slice(own?.from ?? 0)];
        ownChainOf.set(callerId, { tried, from });
        addCallerId(owner, callerId);
      }
      callerIds.delete(joiner);
      chainByInput.delete(joiner);
      unqueriedByInput.delete(joiner);
      if (bodylessInputIds.has(joiner)) {
        bodylessInputIds.set(owner, bodylessInputIds.get(owner) ?? bodylessInputIds.get(joiner));
        bodylessInputIds.delete(joiner);
      }
      const summary = heldSummaries.get(joiner);
      if (summary) {
        if (!heldSummaries.has(owner)) heldSummaries.set(owner, summary);
        heldSummaries.delete(joiner);
      }
    };

    const budget: BudgetOptions = {
      overflowMode: input.overflowMode,
      ...(input.maxCharacters !== undefined && { maxCharacters: input.maxCharacters }),
      ...(input.maxCharactersPerSection !== undefined && {
        maxCharactersPerSection: input.maxCharactersPerSection,
      }),
    };

    // ── Routing → produce the buckets the staged chain consumes ─────────────
    // `pmcids`, then `pmids`, then `dois`: the first id to reach a record owns
    // it, so the PMC IDs claim their records before any converter answer is
    // placed. Fallback candidates are bucketed by the field that owns them and
    // run in that order, which is how a later tier picks a record's owner too.
    const pmcIds: string[] = [];
    const pending: Record<IdType, FallbackCandidate[]> = { pmcid: [], pmid: [], doi: [] };

    // Send a PMCID to PMC EFetch under the input id that named it. A second
    // input id that reaches the same PMC record — two DOIs for one article, or
    // a PMID for a PMC ID already given — joins the first one's chain as
    // another spelling of it: the record is fetched once, and both ids are
    // recovered, or reported unavailable with that chain, rather than the later
    // id taking the PMCID over and leaving the earlier one with an empty chain.
    const routeToPmc = (inputId: string, pmcid: string) => {
      const prefixed = normalizePmcid(pmcid);
      const owner = pmcidToInputId.get(prefixed);
      if (owner === undefined) {
        pmcIds.push(prefixed);
        pmcidToInputId.set(prefixed, inputId);
        return;
      }
      if (owner !== inputId) joinChain(inputId, owner);
    };
    const noteRecordDoi = (pmcid: string, doi: string | undefined) => {
      const prefixed = normalizePmcid(pmcid);
      if (doi && !doiByPmcRecord.has(prefixed)) doiByPmcRecord.set(prefixed, doi);
    };

    // `PMC123`, `pmc123`, `123` and `PMC0123` name one record; it runs the
    // chain once, keyed and reported in `PMC<digits>` form. (#170)
    for (const id of fetched.pmcids) {
      const key = normalizePmcid(id);
      if (!chainByInput.has(key)) chainByInput.set(key, []);
      addCallerId(key, { id: key, idType: 'pmcid' });
      routeToPmc(key, key);
    }

    // The ID Converter parses `00000001` as PMID 1 yet reports it "not found
    // in PMC", and every later stage answers with NCBI's own PMID, so the chain
    // runs once per distinct PMID in its canonical form. (#161)
    for (const id of fetched.pmids) addCallerId(normalizePmid(id), { id, idType: 'pmid' });
    const pmids = [...new Set(fetched.pmids.map(normalizePmid))];
    // DOIs resolve through the converter too, so PMC-indexed DOIs reach PMC
    // EFetch instead of going straight to the EPMC/Unpaywall fallback (which
    // misses articles whose only OA copy is the PMC JATS).
    //
    // DOIs are case-insensitive, and the converter echoes one casing in
    // `requested-id` for DOIs that differ only in case, so every casing of a
    // DOI shares one chain, keyed by the first spelling submitted, and
    // converter records are matched to it case-insensitively. (#166) A link or
    // `doi:` form is already its bare DOI here, so it shares that chain. (#299)
    const chainKeyByDoi = new Map<string, string>();
    for (const doi of fetched.dois) {
      const key = chainKeyByDoi.get(doi.toLowerCase()) ?? doi;
      chainKeyByDoi.set(doi.toLowerCase(), key);
      addCallerId(key, { id: doi, idType: 'doi' });
    }
    const dois = [...new Set(chainKeyByDoi.values())];
    for (const key of [...pmids, ...dois]) chainByInput.set(key, []);

    // The fallback tiers this deployment runs, read up front: whether a later
    // tier could still serve what a step misses decides that step's deadline.
    const epmc = getEuropePmcService();
    const unpaywall = getUnpaywallService();
    /**
     * The deadline a tier runs under, taken as it starts: half the time left
     * while a later tier could still serve what this one misses, so a tier that
     * hangs leaves the rest time to answer; the rest of the deadline otherwise.
     */
    const tierDeadline = (laterTier: boolean): CallDeadline =>
      laterTier ? shareDeadline(deadline) : deadline;

    // The two lookups are independent, and their answers are placed in field
    // order. A lookup that fails is the `pmc` tier's outcome for every id it was
    // resolving, and those ids go on to Europe PMC and Unpaywall the way an id
    // the converter has no record for does; the other lookup's answer is placed
    // as usual. Both run under one share of the deadline while a later tier can
    // still serve an id (PMC EFetch for a PMC ID in the call, or a fallback
    // tier), so a hung lookup leaves that tier time, and under the whole
    // deadline otherwise. (#319)
    const lookupOptions = {
      signal: ctx.signal,
      deadline: tierDeadline(pmcIds.length > 0 || epmc !== undefined || unpaywall !== undefined),
    };
    /**
     * One routing lookup's records, and on any failure but the caller's
     * cancellation, the `pmc` entry every id it was resolving takes in place of
     * the converter's "no record" note.
     */
    const routingLookup = async (
      ids: string[],
      idType: 'pmid' | 'doi',
    ): Promise<{ records: IdConvertRecord[]; failure?: z.infer<typeof TriedTierSchema> }> => {
      if (ids.length === 0) return { records: [] };
      try {
        return { records: await getNcbiService().idConvert(ids, idType, lookupOptions) };
      } catch (error: unknown) {
        if (ctx.signal.aborted) throw error;
        const detail = tierFailureDetail(error, 'ID Converter lookup failed');
        ctx.log.warning('ID Converter routing lookup failed; its ids go on to the fallback tiers', {
          idType,
          idCount: ids.length,
          error: detail,
        });
        return { records: [], failure: { tier: 'pmc', outcome: 'service-error', detail } };
      }
    };
    const [pmidLookup, doiLookup] = await Promise.all([
      routingLookup(pmids, 'pmid'),
      routingLookup(dois, 'doi'),
    ]);
    /**
     * The `pmc` entry for an id its lookup left unresolved: that lookup's
     * failure, else the converter's "no record" note.
     */
    const unresolvedEntry = (
      failure: z.infer<typeof TriedTierSchema> | undefined,
      kind: 'PMID' | 'DOI',
    ): z.infer<typeof TriedTierSchema> =>
      failure
        ? { ...failure }
        : {
            tier: 'pmc',
            outcome: 'not-attempted',
            detail: `ID Converter returned no record for this ${kind}`,
          };

    const seenPmids = new Set<string>();
    for (const r of pmidLookup.records) {
      const { pmid } = r;
      if (pmid === undefined) continue;
      seenPmids.add(pmid);
      if (r.pmcid) {
        noteRecordDoi(r.pmcid, r.doi);
        routeToPmc(pmid, r.pmcid);
      } else {
        chainByInput.get(pmid)?.push({
          tier: 'pmc',
          outcome: 'not-attempted',
          detail: 'PMID has no PMC counterpart',
        });
        pending.pmid.push({ idType: 'pmid', id: pmid, ...(r.doi && { doi: r.doi }) });
      }
    }
    for (const requested of pmids) {
      if (!seenPmids.has(requested)) {
        chainByInput.get(requested)?.push(unresolvedEntry(pmidLookup.failure, 'PMID'));
        pending.pmid.push({ idType: 'pmid', id: requested });
      }
    }

    const seenDois = new Set<string>();
    for (const r of doiLookup.records) {
      // Match on the echoed `requested-id`, not `r.doi`: the record's own DOI
      // can be cased differently from anything the caller sent.
      const doi = chainKeyByDoi.get(r['requested-id'].toLowerCase());
      if (doi === undefined) continue;
      seenDois.add(doi);
      if (r.pmcid) {
        noteRecordDoi(r.pmcid, doi);
        routeToPmc(doi, r.pmcid);
      } else {
        chainByInput.get(doi)?.push({
          tier: 'pmc',
          outcome: 'not-attempted',
          detail: 'DOI has no PMC counterpart',
        });
        pending.doi.push({ idType: 'doi', id: doi, doi });
      }
    }
    for (const requested of dois) {
      if (!seenDois.has(requested)) {
        chainByInput.get(requested)?.push(unresolvedEntry(doiLookup.failure, 'DOI'));
        pending.doi.push({ idType: 'doi', id: requested, doi: requested });
      }
    }

    // Route PMC-missed prefixed PMCIDs on to the remaining tiers, each as a
    // candidate of the field that owns its record — which decides how Europe
    // PMC searches for it and which id an Unpaywall article is stamped with. A
    // DOI the routing learned for the record rides along, sparing Unpaywall a
    // lookup; a DOI owner carries its own.
    const routePmcMissesToFallback = (missingPrefixed: string[]) => {
      for (const prefixed of missingPrefixed) {
        const owner = pmcidToInputId.get(prefixed) ?? prefixed;
        const idType = callerIds.get(owner)?.[0]?.idType;
        if (idType === undefined) continue;
        const doi = idType === 'doi' ? owner : doiByPmcRecord.get(prefixed);
        pending[idType].push({ idType, id: owner, ...(doi && { doi }) });
      }
    };

    // ── Stage 1: PMC EFetch ─────────────────────────────────────────────────
    // Wrapped so transient NCBI failures fall through to EPMC/Unpaywall rather
    // than sinking the whole batch — the chain's contract is graceful fallback.
    let pmcArticles: z.infer<typeof PmcArticleSchema>[] = [];

    /** Record `entry` on every id sent to PMC EFetch and route them all on. */
    const passOverPmc = (entry: z.infer<typeof TriedTierSchema>) => {
      for (const prefixed of pmcIds) {
        const inputId = pmcidToInputId.get(prefixed) ?? prefixed;
        chainByInput.get(inputId)?.push({ ...entry });
      }
      routePmcMissesToFallback(pmcIds);
    };

    if (pmcIds.length > 0 && !hasTimeLeft(deadline, ctx.signal)) {
      passOverPmc(outOfTime('pmc'));
    } else if (pmcIds.length > 0) {
      try {
        // PMC EFetch is sent each PMC ID's digits; an all-zero ID's `0` gets
        // its empty-list envelope back. (#170)
        const xmlData = await getNcbiService().eFetch<JatsNodeList>(
          { db: 'pmc', id: pmcIds.map((id) => id.slice('PMC'.length)).join(','), retmode: 'xml' },
          {
            retmode: 'xml',
            useOrderedParser: true,
            usePost: pmcIds.length > 5,
            signal: ctx.signal,
            deadline: tierDeadline(epmc !== undefined || unpaywall !== undefined),
          },
        );

        const articleSet = findOne(xmlData, 'pmc-articleset');
        if (!articleSet) {
          throw serializationError('PMC EFetch response missing pmc-articleset wrapper');
        }

        // A parsed article with no body sections is front matter only — PMC
        // returns one whenever the publisher blocks full-text XML download. It
        // is not a hit: it never enters `articles[]`, and its id is routed to
        // the remaining tiers like any other PMC miss. (#86)
        const bodylessPmcIds = new Set<string>();
        const parsed: z.infer<typeof PmcArticleSchema>[] = [];
        for (const node of findAll(articleSet, 'article')) {
          const { pmcVersionId, ...parsedArticle } = parsePmcArticle(node);
          if (isBodylessArticle(parsedArticle)) {
            if (parsedArticle.pmcId) bodylessPmcIds.add(parsedArticle.pmcId);
            continue;
          }
          const {
            article: after,
            bodySectionCount,
            filterMiss,
            pastCap,
          } = applyPmcFilters(parsedArticle, filters);
          if (filterMiss) sectionFilterMisses.push({ id: articleDisplayId(after), ...filterMiss });
          if (pastCap.length > 0) {
            sectionCapArticles.push({ id: articleDisplayId(after), omittedSections: pastCap });
          }
          const budgeted = applyPmcBudget(after, budget, bodySectionCount);
          omittedSections += budgeted.omittedSections;
          if (budgeted.truncation) {
            truncatedArticles.push({
              id: articleDisplayId(after),
              source: 'pmc',
              ...budgeted.truncation,
            });
          }
          const article = {
            source: 'pmc' as const,
            viaSource: 'pmc' as const,
            ...budgeted.article,
          };
          parsed.push(article);
          if (pmcVersionId) versionIds.set(article, pmcVersionId);
          if (article.pmcId) {
            inputIdByArticle.set(article, pmcidToInputId.get(article.pmcId) ?? article.pmcId);
          }
        }
        pmcArticles = parsed;

        const returnedPmcIds = new Set(
          pmcArticles.map((a) => a.pmcId).filter((id): id is string => !!id),
        );
        for (const prefixed of returnedPmcIds) {
          recoveredIds.add(pmcidToInputId.get(prefixed) ?? prefixed);
        }
        const missing = pmcIds.filter((id) => !returnedPmcIds.has(id));
        for (const prefixed of missing) {
          const inputId = pmcidToInputId.get(prefixed) ?? prefixed;
          if (bodylessPmcIds.has(prefixed)) {
            bodylessInputIds.set(inputId, undefined);
            chainByInput.get(inputId)?.push({
              tier: 'pmc',
              outcome: 'no-body',
              detail: 'PMC returned front matter and abstract only, with no body sections',
            });
          } else {
            chainByInput.get(inputId)?.push({ tier: 'pmc', outcome: 'miss' });
          }
        }
        routePmcMissesToFallback(missing);
      } catch (error: unknown) {
        if (ctx.signal.aborted) throw error;
        const detail = tierFailureDetail(error);
        ctx.log.warning('PMC EFetch failed; chain continues with next layer', {
          pmcIdCount: pmcIds.length,
          error: detail,
        });
        passOverPmc({ tier: 'pmc', outcome: 'service-error', detail });
      }
    }
    // The records PMC EFetch served, by PMCID, under the id that owns each: the
    // ID Converter can miss a PMC record a Europe PMC hit links, and that hit
    // joins the owner rather than fetching the article again. (#192)
    const servedByPmc = new Map<string, string>();
    for (const a of pmcArticles) {
      if (a.pmcId) servedByPmc.set(a.pmcId, inputIdByArticle.get(a) ?? a.pmcId);
    }

    // ── Stage 2: Europe PMC fullTextXML and bookXML ─────────────────────────
    // Each candidate's `id` is its own chain key from here on: a PMC miss is
    // routed under the id that owns the record.
    let candidates = [...pending.pmcid, ...pending.pmid, ...pending.doi];
    const epmcHasTime = hasTimeLeft(deadline, ctx.signal);
    /** Return an article Europe PMC served, under the id that owns it, with its accounting. */
    const returnEpmcArticle = (inputId: string, served: EpmcServedArticle) => {
      pmcArticles.push(served.article);
      inputIdByArticle.set(served.article, inputId);
      recoveredIds.add(inputId);
      omittedSections += served.omittedSections;
      if (served.olderText) olderTexts.push(served.olderText);
      if (served.sectionCap) sectionCapArticles.push(served.sectionCap);
      if (served.sectionFilterMiss) sectionFilterMisses.push(served.sectionFilterMiss);
      if (served.truncation) truncatedArticles.push(served.truncation);
    };

    // Fold what EPMC reported into each id's chain, and return what it served.
    if (!epmc) {
      // EPMC searches by PMID, PMCID, and DOI alike, so it could have served
      // every candidate that reached this stage — no applicability test.
      for (const c of candidates) {
        chainByInput.get(c.id)?.push({
          tier: 'europepmc',
          outcome: 'not-attempted',
          detail: 'EUROPEPMC_ENABLED=false',
        });
        markUnqueried(c.id, 'europepmc');
      }
    } else if (!epmcHasTime) {
      for (const c of candidates) chainByInput.get(c.id)?.push(outOfTime('europepmc'));
    } else {
      const stage = await runEpmcStage(epmc, {
        candidates,
        servedByPmc,
        input: filters,
        budget,
        ctx,
        deadline: tierDeadline(unpaywall !== undefined),
        versionIds,
      });
      // A candidate whose search reached a record an earlier one already owns
      // joins that chain before the owner's outcome lands on it. (#192)
      for (const { id, owner } of stage.joins) joinChain(id, owner);
      for (const [inputId, served] of stage.served) returnEpmcArticle(inputId, served);
      for (const [inputId, summary] of stage.summaries) heldSummaries.set(inputId, summary);
      for (const [inputId, miss] of stage.misses) {
        if (miss.kind === 'no-body') bodylessInputIds.set(inputId, miss.book);
        chainByInput.get(inputId)?.push(epmcTierFromMiss(miss));
      }
      candidates = stage.remaining;
    }

    // ── Stage 3: Unpaywall fallback ─────────────────────────────────────────
    const fallbackArticles: z.infer<typeof UnpaywallArticleSchema>[] = [];

    // Detail of a DOI-backfill lookup that threw, per field. A candidate still
    // DOI-less after one of these is an unknown, not a settled absence: it
    // reports `doi-lookup-failed` rather than `no-doi`. (#119)
    let pmcidDoiLookupFailure: string | undefined;
    let pmidDoiLookupFailure: string | undefined;

    /** The Unpaywall tier entry for a candidate that reached the stage with no DOI. */
    const doilessTierEntry = (failure: string | undefined): z.infer<typeof TriedTierSchema> => ({
      tier: 'unpaywall',
      outcome: failure ? 'doi-lookup-failed' : 'no-doi',
      ...(failure && { detail: failure }),
    });

    // Candidates reach Unpaywall on the DOI the chain already holds — a `dois`
    // entry's own, one the routing learned for a PMC record, or one a Europe
    // PMC hit carried, captured on non-hit outcomes too (#88). The rest are
    // backfilled: a PMC ID through the PMC ID Converter, which returns DOIs for
    // PMC-indexed records, and only when Unpaywall is configured; a PMID from
    // PubMed metadata (db=pubmed), since the converter returns DOIs only for
    // articles it has in PMC. The two lookups are independent, and share one
    // deadline: a share of the time left when Unpaywall runs after them, so a
    // hung lookup still leaves the candidates that hold a DOI time to resolve.
    const backfillPmcidDois = async (
      pmcids: string[],
      lookupDeadline: CallDeadline,
    ): Promise<Map<string, string>> => {
      const found = new Map<string, string>();
      if (pmcids.length === 0) return found;
      try {
        const records = await getNcbiService().idConvert(pmcids, 'pmcid', {
          signal: ctx.signal,
          deadline: lookupDeadline,
        });
        for (const r of records) {
          if (r.pmcid && r.doi) {
            found.set(normalizePmcid(r.pmcid), r.doi);
          }
        }
      } catch (error: unknown) {
        if (ctx.signal.aborted) throw error;
        pmcidDoiLookupFailure = tierFailureDetail(error);
        ctx.log.warning('Failed to resolve PMCID → DOI for the Unpaywall fallback', {
          error: pmcidDoiLookupFailure,
          pmcidCount: pmcids.length,
        });
      }
      return found;
    };
    const backfillPmidDois = async (
      pmidsNeedingDoi: string[],
      lookupDeadline: CallDeadline,
    ): Promise<Map<string, string>> => {
      if (pmidsNeedingDoi.length === 0) return new Map();
      try {
        return await fetchPubmedDois(pmidsNeedingDoi, ctx.signal, lookupDeadline);
      } catch (error: unknown) {
        if (ctx.signal.aborted) throw error;
        pmidDoiLookupFailure = tierFailureDetail(error);
        ctx.log.warning('Failed to batch-fetch DOIs from PubMed for Unpaywall fallback', {
          error: pmidDoiLookupFailure,
          pmidCount: pmidsNeedingDoi.length,
        });
        return new Map();
      }
    };
    const needingDoi = (idType: IdType) =>
      candidates.filter((c) => c.idType === idType && !c.doi).map((c) => c.id);
    // With the deadline spent, neither lookup runs: a candidate left without a
    // DOI is then unlooked-up, never a settled `no-doi`.
    const doiLookupsRan = hasTimeLeft(deadline, ctx.signal);
    let [pmcidDois, pmidDois] = [new Map<string, string>(), new Map<string, string>()];
    if (doiLookupsRan) {
      const lookupDeadline = tierDeadline(unpaywall !== undefined);
      [pmcidDois, pmidDois] = await Promise.all([
        unpaywall ? backfillPmcidDois(needingDoi('pmcid'), lookupDeadline) : pmcidDois,
        backfillPmidDois(needingDoi('pmid'), lookupDeadline),
      ]);
    }
    const backfilled = { pmcid: pmcidDois, pmid: pmidDois, doi: new Map<string, string>() };
    candidates = candidates.map((c) => {
      const doi = c.doi ?? backfilled[c.idType].get(c.id);
      return doi ? { ...c, doi } : c;
    });

    if (!unpaywall) {
      for (const c of candidates) {
        // `fetchPubmedDois` has already run, so a PMID with no DOI could not
        // have reached Unpaywall configured or not — that is `no-doi`, a real
        // answer, not an incomplete search, unless the lookup itself threw. A
        // PMC ID's DOI is looked up only for Unpaywall, so its absence means
        // "never looked up", and the tier stays a genuine unknown and is marked
        // — as is a PMID's whose lookup the spent deadline skipped.
        if (!c.doi && c.idType === 'pmid' && doiLookupsRan) {
          chainByInput.get(c.id)?.push(doilessTierEntry(pmidDoiLookupFailure));
          continue;
        }
        chainByInput.get(c.id)?.push({
          tier: 'unpaywall',
          outcome: 'not-attempted',
          detail: 'UNPAYWALL_EMAIL is not set',
        });
        markUnqueried(c.id, 'unpaywall');
      }
    } else {
      // The last tier: every DOI resolves under the deadline itself, one object
      // for all of them and for each one's download.
      const unpaywallHasTime = hasTimeLeft(deadline, ctx.signal);
      // One resolve per DOI, case-insensitively: a later candidate carrying a
      // DOI an earlier one holds joins that chain, and the article is stamped
      // with the owner's identifier. (#192)
      const ownerByDoi = new Map<string, FallbackCandidate & { doi: string }>();
      for (const c of candidates) {
        if (!c.doi) {
          const failure = c.idType === 'pmcid' ? pmcidDoiLookupFailure : pmidDoiLookupFailure;
          chainByInput
            .get(c.id)
            ?.push(doiLookupsRan ? doilessTierEntry(failure) : outOfTime('unpaywall'));
          continue;
        }
        if (!unpaywallHasTime) {
          chainByInput.get(c.id)?.push(outOfTime('unpaywall'));
          continue;
        }
        const owner = ownerByDoi.get(c.doi.toLowerCase());
        if (owner) joinChain(c.id, owner.id);
        else ownerByDoi.set(c.doi.toLowerCase(), { ...c, doi: c.doi });
      }
      // `resolveUnpaywall` catches its own failures so this Promise.all
      // doesn't reject under normal operation.
      const outcomes = await Promise.all(
        [...ownerByDoi.values()].map(async (c) => ({
          inputId: c.id,
          // A whole Bookshelf book is marked open access, but Europe PMC never has its text.
          triedTiers: missedStructuredText(
            chainByInput.get(c.id) ?? [],
            c.openAccess === true && !bodylessInputIds.get(c.id),
          ),
          // A PMC ID or PMID is stamped on the article so a partially-recovered
          // batch reports its successes and its failures under the same
          // identifier; Unpaywall itself only knows the DOI. (#92)
          result: await resolveUnpaywall(
            {
              ...(c.idType === 'pmcid' && { pmcId: c.id }),
              ...(c.idType === 'pmid' && { pmid: c.id }),
              doi: c.doi,
              epmcTitle: c.title,
              budget,
            },
            unpaywall,
            ctx,
            deadline,
          ),
        })),
      );
      for (const { inputId, result, triedTiers } of outcomes) {
        if ('article' in result) {
          const article = { ...result.article, ...(triedTiers && { triedTiers }) };
          fallbackArticles.push(article);
          inputIdByArticle.set(article, inputId);
          if (result.truncation) truncatedArticles.push(result.truncation);
          recoveredIds.add(inputId);
        } else {
          const u = result.unavailable;
          chainByInput.get(inputId)?.push({
            tier: 'unpaywall',
            outcome: unpaywallReasonToTierOutcome(u.reason),
            ...(u.detail && { detail: u.detail }),
          });
        }
      }
    }

    // No tier is left that could have the whole report, so its summary is what
    // there is to return. (#397)
    const returnedSummaries: ReportSummary[] = [];
    for (const [inputId, summary] of heldSummaries) {
      if (recoveredIds.has(inputId)) continue;
      returnEpmcArticle(inputId, summary);
      const report = chainByInput.get(inputId)?.findLast((entry) => entry.tier === 'unpaywall');
      returnedSummaries.push({
        id: articleDisplayId(summary.article),
        // In parentheses inside a sentence of the notice, whose period closes both.
        unpaywall: [report?.outcome, report?.detail?.replace(/\.$/, '')].filter(Boolean).join(', '),
      });
    }

    // ── Assemble unavailable[] from chains ──────────────────────────────────
    const unavailable: z.infer<typeof UnavailableSchema>[] = [];
    for (const [id, chain] of chainByInput) {
      if (recoveredIds.has(id)) continue;
      const unqueried = unqueriedByInput.get(id);
      for (const callerId of callerIds.get(id) ?? []) {
        const own = ownChainOf.get(callerId);
        const triedTiers = own ? [...own.tried, ...chain.slice(own.from)] : chain;
        unavailable.push({
          id: callerId.id,
          idType: callerId.idType,
          reason: reasonFromChain(triedTiers),
          triedTiers,
          ...(unqueried?.size && { unqueriedTiers: [...unqueried] }),
        });
      }
    }

    // Each article is handed back under the first spelling of the id that owns
    // it, in the field that id was sent in. Every recovery site records the
    // owner; a PMC record that came back without a PMC ID has none, and is
    // reported under the id it carries — the total-function fallback, not an
    // expected path.
    const handBackId = (a: FulltextArticle): CallerId => {
      const key = inputIdByArticle.get(a);
      const owner = key === undefined ? undefined : callerIds.get(key)?.[0];
      return (
        owner ?? { id: articleDisplayId(a), idType: a.pmcId ? 'pmcid' : a.pmid ? 'pmid' : 'doi' }
      );
    };
    // Articles run in routing order, each at the position of the id it is
    // handed back under: PMC EFetch answers in an order that is neither the
    // request's nor stable between calls, and the tiers finish in tier order,
    // so neither can decide what a budget keeps. An article with no owner sorts
    // last; the sort is stable. (#235)
    const routingPosition = new Map<string, number>();
    for (const [index, { key }] of requestedIds(fetched).entries()) {
      if (!routingPosition.has(key)) routingPosition.set(key, index);
    }
    const positionOf = (a: FulltextArticle) => {
      const { idType, id } = handBackId(a);
      return routingPosition.get(requestKey(idType, id)) ?? routingPosition.size;
    };
    const resolved: FulltextArticle[] = [...pmcArticles, ...fallbackArticles]
      .map((article) => ({ article, position: positionOf(article) }))
      .sort((a, b) => a.position - b.position)
      .map(({ article }) => article);

    // Ahead of the whole-response budget, which counts the links it adds. (#381)
    const uncheckedLinks = await linkPmcFiles(pmcArticles, versionIds, ctx, deadline);

    // Whole-response budget: fill with complete records in routing order and
    // hand the rest back as identifiers the caller can re-submit. One ledger for
    // every tier — a PMC-served article and an Unpaywall-served one spend the
    // same characters. Without `maxResponseCharacters` nothing is measured.
    // (#100)
    const ceiling = input.maxResponseCharacters;
    const fit = ceiling === undefined ? undefined : fitWholeItems(resolved, ceiling);
    const articles = fit?.kept ?? resolved;
    const nextDeferredCharacters = fit?.nextDeferredCharacters;
    const deferredIds = (fit?.deferred ?? []).map(handBackId);
    const deferred: z.infer<typeof DeferredSchema> | undefined =
      ceiling !== undefined && nextDeferredCharacters !== undefined && fit
        ? {
            maxResponseCharacters: ceiling,
            returnedCharacters: fit.keptCharacters,
            deferredCount: fit.deferred.length,
            ...groupIdsByField(deferredIds),
            nextDeferredCharacters,
          }
        : undefined;
    const overLimit: z.infer<typeof OverLimitSchema> | undefined =
      overLimitIds.length > 0
        ? { limit: FETCH_LIMIT, ...groupIdsByField(overLimitIds) }
        : undefined;

    // A deferred article takes its body accounting out of the response with it —
    // those counts describe text the caller never received.
    if (fit) {
      for (const article of fit.deferred) {
        const id = articleDisplayId(article);
        const index = truncatedArticles.findIndex((t) => t.id === id);
        if (index === -1) continue;
        const [dropped] = truncatedArticles.splice(index, 1);
        if (dropped) {
          omittedSections -= countDroppedSections(dropped.sections ?? [], input.overflowMode);
        }
      }
    }

    // The per-article ledgers fill as the tiers finish; listed in the returned
    // articles' routing order so identical calls report them identically. (#235)
    const articleRank = new Map(articles.map((a, i) => [articleDisplayId(a), i]));
    const rankOf = (id: string) => articleRank.get(id) ?? articleRank.size;
    truncatedArticles.sort((a, b) => rankOf(a.id) - rankOf(b.id));
    // Listed for the returned articles alone: a deferred article's entry leaves
    // the response with it, as its body accounting does — the deferral notice
    // names it instead. (#268, #298)
    const inReturnedOrder = <T extends { id: string }>(entries: T[]): T[] =>
      entries.filter(({ id }) => articleRank.has(id)).sort((a, b) => rankOf(a.id) - rankOf(b.id));
    const filterMisses = inReturnedOrder(sectionFilterMisses);
    const cappedArticles = inReturnedOrder(sectionCapArticles);
    const sectionCap: z.infer<typeof SectionCapSchema> | undefined =
      input.maxSections !== undefined && cappedArticles.length > 0
        ? { maxSections: input.maxSections, articles: cappedArticles }
        : undefined;

    ctx.log.info('pubmed_fetch_fulltext completed', {
      requested: idCount,
      returned: articles.length,
      pmcHits: pmcArticles.filter((a) => a.viaSource === 'pmc').length,
      epmcHits: pmcArticles.filter((a) => a.viaSource === 'europepmc').length,
      unpaywallHits: fallbackArticles.length,
      unavailable: unavailable.length,
      ...(deferred && { deferred: deferred.deferredCount }),
      ...(overLimit && { overLimit: overLimit.ids.length }),
    });

    // Summed off the per-article entries rather than carried through every
    // stage, so a deferred article's dropped tables leave the roll-up together
    // with its entry when the splice above removes it. (#111)
    const omittedTables = truncatedArticles.reduce((n, a) => n + (a.omittedTables ?? 0), 0);
    const omittedAssets = truncatedArticles.reduce((n, a) => n + (a.omittedAssets ?? 0), 0);

    // Rolled up only when the budget actually removed characters, so an
    // under-budget request returns exactly what it did before the budget
    // controls existed. (#81)
    const truncation: z.infer<typeof TruncationSchema> | undefined =
      truncatedArticles.length > 0
        ? {
            mode: input.overflowMode,
            ...(input.maxCharacters !== undefined && { maxCharacters: input.maxCharacters }),
            ...(input.maxCharactersPerSection !== undefined && {
              maxCharactersPerSection: input.maxCharactersPerSection,
            }),
            originalCharacters: truncatedArticles.reduce((n, a) => n + a.originalCharacters, 0),
            returnedCharacters: truncatedArticles.reduce((n, a) => n + a.returnedCharacters, 0),
            omittedSections,
            ...(omittedTables > 0 && { omittedTables }),
            ...(omittedAssets > 0 && { omittedAssets }),
            articles: truncatedArticles,
          }
        : undefined;

    // Only the last ctx.enrich.notice survives, so the applicable fragments are
    // collected and emitted once.
    const notices: string[] = [];
    const emptiedIds = filterMisses.filter((m) => m.kind === 'all').map((m) => m.id);
    if (emptiedIds.length > 0) {
      notices.push(buildSectionFilterMissNotice(emptiedIds, sectionFilter.terms));
    }
    const partialMisses = filterMisses.filter((m) => m.kind === 'some');
    if (partialMisses.length > 0) {
      notices.push(buildUnmatchedTermsNotice(partialMisses, sectionFilter.terms.length));
    }
    const unrecoveredBodyless = [...bodylessInputIds]
      .filter(([id]) => !recoveredIds.has(id))
      .map(([id, book]) => ({ id, book }));
    if (unrecoveredBodyless.length > 0) notices.push(buildBodylessNotice(unrecoveredBodyless));
    const summaries = inReturnedOrder(returnedSummaries);
    if (summaries.length > 0) notices.push(buildReportSummaryNotice(summaries));
    const datedChapters = inReturnedOrder(olderTexts);
    if (datedChapters.length > 0) notices.push(buildOlderChapterTextNotice(datedChapters));
    const missedTextNotice = buildMissedStructuredTextNotice(articles);
    if (missedTextNotice) notices.push(missedTextNotice);
    const unextractableTables = collectUnextractableTables(articles);
    if (unextractableTables.length > 0) {
      notices.push(buildUnextractableTablesNotice(unextractableTables));
    }
    if (truncation) {
      notices.push(buildTruncationNotice(truncation));
      ctx.enrich({ truncated: true });
    }
    if (sectionCap) {
      notices.push(buildSectionCapNotice(sectionCap));
      ctx.enrich({ truncated: true });
    }
    if (deferred) {
      notices.push(
        buildDeferralNotice(deferred, {
          noun: 'article',
          ids: deferred.ids.join(', '),
          recall: deferred.idType
            ? `pubmed_fetch_fulltext with those ids under \`${deferred.idType}s\``
            : `pubmed_fetch_fulltext with each id under its own field (${idFieldLists(deferred)})`,
        }),
      );
      ctx.enrich({ truncated: true });
    }
    if (overLimit) {
      notices.push(buildOverLimitNotice(overLimit));
      ctx.enrich({ truncated: true });
    }
    const linksNotice = buildUncheckedLinksNotice(articles, uncheckedLinks);
    if (linksNotice) notices.push(linksNotice);
    if (notices.length > 0) ctx.enrich.notice(notices.join(' '));

    return {
      articles,
      totalReturned: articles.length,
      ...(unavailable.length > 0 && { unavailable }),
      ...(truncation && { truncation }),
      ...(sectionCap && { sectionCap }),
      ...(deferred && { deferred }),
      ...(overLimit && { overLimit }),
    };
  },

  format: (result) => {
    const lines = [`## Full-Text Articles`, `**Articles Returned:** ${result.totalReturned}`];

    if (result.unavailable?.length) {
      lines.push(`\n**Unavailable (${result.unavailable.length}):**`);
      let anyUnqueried = false;
      for (const u of result.unavailable) {
        // The id shares its item's paragraph with the chain details below it. (#261)
        lines.push(`- [${u.idType}] ${escapeMarkdownInParagraph(u.id)} — ${u.reason}`);
        if (u.unqueriedTiers?.length) {
          anyUnqueried = true;
          lines.push(`  Not queried: ${formatUnqueriedTiers(u.unqueriedTiers, u.triedTiers)}`);
        }
        // Each detail reads as `structuredContent` carries it: its producer has
        // already cut any request URL to its origin. The escape keeps its delimiters
        // from pairing with the id and the other details in the item's paragraph.
        // (#255, #261, #318)
        const chain = formatTierChain(u.triedTiers);
        if (chain) lines.push(`  chain: ${chain}`);
      }
      // One explanation for the whole list — repeating it per entry buries the
      // ids it qualifies.
      if (anyUnqueried) {
        lines.push(
          `\n> Tiers marked "Not queried" were skipped because this deployment has not configured them, so those searches are incomplete — a deployment with those tiers configured may still resolve the affected ids.`,
        );
      }
    }

    if (result.deferred) {
      const d = result.deferred;
      lines.push(
        `\n**Deferred by the response budget:** ${d.deferredCount} article(s) — ${d.returnedCharacters} of ${d.maxResponseCharacters} budgeted characters returned; next deferred article ${d.nextDeferredCharacters} characters`,
        ...resendLines(d),
      );
    }

    if (result.overLimit) {
      const o = result.overLimit;
      lines.push(
        `\n**Over the per-call limit:** ${o.ids.length} identifier(s) not fetched — a call fetches the first ${o.limit} distinct identifiers`,
        ...resendLines(o),
      );
    }

    // An empty response under a budget is a deferral, not an absence — the
    // articles resolved and the ids above retrieve them.
    if (result.totalReturned === 0 && !result.deferred) {
      lines.push(
        `\n> No full-text articles returned. Articles must be open-access and indexed in PMC, Europe PMC, or recoverable via Unpaywall to retrieve full text. For metadata and abstracts only, use \`pubmed_fetch_articles\`.`,
      );
    }

    if (result.truncation) formatTruncation(result.truncation, lines);
    if (result.sectionCap) formatSectionCap(result.sectionCap, lines);

    const truncationById = new Map(result.truncation?.articles.map((t) => [t.id, t]) ?? []);
    for (const a of result.articles) {
      lines.push('');
      const t = truncationById.get(articleDisplayId(a));
      if (a.source === 'pmc') formatPmcArticle(a, lines, t, result.truncation?.mode);
      else formatUnpaywallArticle(a, lines, t);
    }

    return [{ type: 'text', text: lines.join('\n') }];
  },
});
