/**
 * @fileoverview Europe PMC search tool. Surfaces records PubMed-only search
 * can't reach: preprints (source `PPR`), Agricola (`AGR`), patents (`PAT`),
 * and EPMC-only OA articles. Uses EPMC's cursor-based pagination
 * (`cursorMark`) — unlike `pubmed_search_articles`'s offset-based paging,
 * because EPMC's search API doesn't support offset. `max_results`, `limit`, and
 * `maxResults` are accepted as aliases for `pageSize`, and a `pageSize` past the
 * per-call cap is served at the cap with a notice. A `query` with no search
 * term (`()`, `<b></b>`) or a blank `cursorMark` is rejected before Europe PMC
 * is called. A lower-case `sources` code is read as its upper-case form. A term with
 * a micro sign or a Greek mu is searched with both (`_europepmc-query.ts`).
 * The total hit count rides in `output` so `format()` can state it in the
 * header, and `searchUrl` opens the source-filtered query Europe PMC actually
 * ran.
 *
 * Only registered when `EUROPEPMC_ENABLED=true` (the default). The handler
 * fails fast with a configuration error if the service is unset, since the
 * tool wouldn't be registered in that case.
 *
 * @module src/mcp-server/tools/definitions/pubmed-europepmc-search.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { sanitization } from '@cyanheads/mcp-ts-core/utils';
import { startCallDeadline } from '@/services/call-deadline.js';
import { EUROPEPMC_SERVICE_ERRORS, QUERY_INPUT_ERRORS } from '@/services/error-contracts.js';
import { getEuropePmcService } from '@/services/europe-pmc/europe-pmc-service.js';
import {
  EPMC_VERSION_LINK_TYPES,
  EUROPEPMC_ALL_SOURCES,
  EUROPEPMC_DEFAULT_SOURCES,
  type EuropePmcSource,
} from '@/services/europe-pmc/types.js';
import { toDisplayText } from '@/services/ncbi/parsing/text-helpers.js';
import {
  conceptMeta,
  EDAM_DATABASE_SEARCH,
  EDAM_PUBMED_ID,
  SCHEMA_SEARCH_ACTION,
} from './_concepts.js';
import { europePmcQuery } from './_europepmc-query.js';
import { EpmcNoticeSchema, epmcRecordFields, epmcRecordLines } from './_europepmc-record.js';
import { pageSizeCeiling, pageSizeClampNotice } from './_page-size.js';
import { europePmcSourceInputSchema } from './_schemas.js';
import {
  escapeMarkdownBlock,
  escapeMarkdownInline,
  markdownCodeSpan,
  sliceCodeUnits,
} from './_text.js';
import { hasVisibleText } from './_visible-text.js';

const SourceEnum = z.enum(['MED', 'PMC', 'PPR', 'PAT', 'AGR']);

/**
 * Character budget for `abstractSnippet`. Keeps a search page bounded no matter
 * how many hits carry long abstracts; `pubmed_europepmc_fetch` serves the
 * complete text for the records a caller actually wants. A cut that would split
 * a surrogate pair backs off a code unit, so a snippet can come back one
 * character under the budget. (#93)
 */
const ABSTRACT_SNIPPET_LIMIT = 400;

/**
 * Hits one call returns — this server's cap; Europe PMC itself serves up to
 * 1,000 per page. A larger `pageSize` is served at this size. (#232)
 */
const PAGE_SIZE_CAP = 100;

/** The sources a search reaches only when `sources` names them. */
const NON_DEFAULT_SOURCES = EUROPEPMC_ALL_SOURCES.filter(
  (source) => !(EUROPEPMC_DEFAULT_SOURCES as readonly string[]).includes(source),
);

const VersionLinkSchema = z
  .object({
    type: z
      .enum(EPMC_VERSION_LINK_TYPES)
      .describe(
        '`Preprint of` — this hit is a preprint and the linked record is its published version. `Preprint in` — this hit is the published record and the linked record is a preprint of it.',
      ),
    source: z
      .string()
      .describe(
        'Europe PMC source of the linked record — `MED` for a published (PubMed) record, `PPR` for a preprint.',
      ),
    epmcId: z
      .string()
      .describe(
        "The linked record's Europe PMC id. Pass it with `source` to `pubmed_europepmc_fetch` as `records: [{ source, epmcId }]`; a `MED` id is the PMID, which `pubmed_fetch_articles` takes in `pmids`.",
      ),
    reference: z
      .string()
      .optional()
      .describe(
        'Citation of the linked record as Europe PMC gives it (journal, date, volume, pages), as display-ready plain text. Europe PMC supplies it on `Preprint of` links, not on `Preprint in`.',
      ),
    note: z
      .string()
      .optional()
      .describe(
        "Europe PMC's note on how it made the link, as display-ready plain text — `CrossRef Pre-print loader` (a Crossref relation), or `Link created based on a title-first author match`, which is weaker evidence.",
      ),
  })
  .describe('One link between a preprint and its published version');

// ─── Tool Definition ─────────────────────────────────────────────────────────

export const pubmedEuropepmcSearchTool = tool('pubmed_europepmc_search', {
  description:
    'Search Europe PMC, a broad open-access biomedical corpus. Surfaces preprints (`source: PPR`), patents (`source: PAT`), Agricola (`source: AGR`), plus everything in PubMed (`MED`) and PMC. Use when additional coverage is needed — preprints and EPMC-only OA records are the typical recovery. Paginate via `cursorMark`. Defaults to `MED`, `PMC`, and `PPR`; pass `sources` to include `PAT` / `AGR`. Abstracts arrive as a bounded `abstractSnippet` with `abstractTruncated` marking the cut ones — pass a hit to `pubmed_europepmc_fetch` as `records: [{ source, epmcId }]` for the complete abstract.',
  annotations: { readOnlyHint: true, openWorldHint: true },
  _meta: conceptMeta([SCHEMA_SEARCH_ACTION, EDAM_DATABASE_SEARCH, EDAM_PUBMED_ID]),
  sourceUrl:
    'https://github.com/cyanheads/pubmed-mcp-server/blob/main/src/mcp-server/tools/definitions/pubmed-europepmc-search.tool.ts',

  errors: [
    // Only the outage recoveries are this tool's own: they name the other search.
    // A rate limit keeps the shared hint, which says to wait out `retryAfter`. (#288, #305, #315)
    ...EUROPEPMC_SERVICE_ERRORS.map((entry) =>
      entry.reason === 'europepmc_unreachable' ||
      entry.reason === 'europepmc_deadline_exceeded' ||
      entry.reason === 'europepmc_timed_out'
        ? {
            ...entry,
            recovery:
              "Retry after a brief delay, or run the search through pubmed_search_articles, which covers the PubMed (`MED`) records in Europe PMC's index but not its preprints, patents, or Agricola records. Its query syntax differs: Europe PMC field tokens such as `AUTH:` do not carry over.",
          }
        : entry,
    ),
    ...QUERY_INPUT_ERRORS,
    {
      reason: 'blank_cursor',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The `cursorMark` holds only whitespace or invisible characters such as a zero-width space. Europe PMC cannot read it and answers with the HTTP 503 it also uses for an outage.',
      recovery:
        "Omit `cursorMark` or pass `*` for the first page, or pass the previous response's `nextCursorMark` verbatim for the next page.",
      retryable: false,
    },
    {
      reason: 'europepmc_disabled',
      code: JsonRpcErrorCode.ConfigurationError,
      when: 'Europe PMC service is disabled via EUROPEPMC_ENABLED=false.',
      recovery: 'Set EUROPEPMC_ENABLED=true (the default) and restart the server to use this tool.',
    },
  ] as const,

  // Never advertised; rewritten to the canonical key before the schema parses.
  // `pageSize` is this tool's only count parameter, so every sibling tool's count
  // name maps to it. (#156, #190)
  inputAliases: { max_results: 'pageSize', limit: 'pageSize', maxResults: 'pageSize' },

  input: z.object({
    query: z
      .string()
      .min(1)
      .describe(
        'Europe PMC search query. Supports field tokens like `AUTH:"<name>"`, `JOURNAL:"<title>"`, `TITLE:"<words>"`, `PUB_YEAR:[2020 TO 2024]`, `DOI:"..."`, `EXT_ID:<pmid> AND SRC:MED`, `PMCID:PMC<digits>`. Identifier tokens may be quoted or unquoted — this tool wraps every query with its `sources` filter, and Europe PMC honors a quoted identifier inside that wrapper. A PubMed-indexed article resolves under `SRC:MED`, not `SRC:PMC`, whichever identifier is used. Free text is matched broadly across abstract/title/keywords. A query with no search term — blank once HTML entities are decoded and markup, parentheses, and invisible characters are disregarded, such as `()` or `<b></b>` — is rejected; any other query is sent as written, except that each phrase or word with the micro sign `µ` or the Greek letter `μ` is searched with both, whichever is typed (`(TITLE:µCT OR TITLE:μCT)`), since records print either; a query that holds both characters keeps them as written.',
      ),
    pageSize: z
      .number()
      .int()
      .min(1)
      .max(pageSizeCeiling(PAGE_SIZE_CAP))
      .default(25)
      .describe(
        `Results per page, up to ${PAGE_SIZE_CAP} per call (this server's cap; Europe PMC itself serves up to 1,000). A larger value is served at ${PAGE_SIZE_CAP}, with a notice; continue from \`nextCursorMark\`.`,
      ),
    cursorMark: z
      .string()
      .default('*')
      .describe(
        "Pagination cursor. Use `*` (default) for the first page; pass the previous response's `nextCursorMark` verbatim for subsequent pages. Under relevance ranking (no `sort`), a record can reappear on the next page, so de-duplicate hits by `epmcId` across pages. A whitespace-only cursor, invisible characters included, is rejected before the request, and a cursor Europe PMC cannot read fails with `europepmc_invalid_input` once a retry of it fails again while the first page of the same query is served.",
      ),
    sources: z
      .array(europePmcSourceInputSchema)
      .min(1)
      .optional()
      .describe(
        `Filter to specific EPMC sources. Defaults to ${EUROPEPMC_DEFAULT_SOURCES.join(', ')} when omitted. Pass an explicit array including PAT or AGR to broaden coverage. Allowed values: ${EUROPEPMC_ALL_SOURCES.join(', ')}.`,
      ),
    resultType: z
      .enum(['core', 'lite'])
      .default('core')
      .describe(
        '`core` returns abstract, IDs, dates, license, `versionLinks`, and `notices`; `lite` is a smaller payload with the same IDs, title, authors, journal, `preprintServer`, and dates, but no abstract, license, `versionLinks`, or `notices`.',
      ),
    sort: z
      .string()
      .optional()
      .describe(
        'Optional EPMC sort: `<field> asc|desc`, or several comma-separated keys applied in order (`PUB_YEAR desc, CITED desc`). Documented sortable fields: `P_PDATE_D` (publication date), `CITED` (citation count), `AUTH_FIRST` (first author surname), `PUB_YEAR` (publication year), `FIRST_IDATE_D` (date first indexed in Europe PMC). Examples: `P_PDATE_D desc` (newest first), `CITED desc` (most cited). Omit for relevance ranking; `relevance` or `relevance desc` is sent as no sort. Field and direction match case-insensitively. Each key must be one field plus `asc` or `desc`: a key without a direction, an empty key, or an extra word fails with `europepmc_invalid_input` before the request. A field outside the documented set may be honored, silently ignored, or refused — a sort Europe PMC refuses fails with `europepmc_invalid_input` naming it, and an empty Europe PMC response to a sort with an undocumented field fails the same way, even when Europe PMC honors the field. Note: `P_PDATE_D` is ignored for preprint-only (`sources: ["PPR"]`) result sets — preprints have no populated publication date, so use `PUB_YEAR desc` to order preprints by date.',
      ),
  }),

  output: z.object({
    hits: z
      .array(
        z
          .object({
            source: SourceEnum.describe(
              'Europe PMC source — `MED` (PubMed), `PMC` (PubMed Central), `PPR` (preprint), `PAT` (patent), `AGR` (Agricola)',
            ),
            epmcId: z
              .string()
              .describe(
                "Europe PMC's internal record id. Pass it with this hit's `source` to `pubmed_europepmc_fetch` as `records: [{ source, epmcId }]` for the complete record. `pubmed_fetch_fulltext` takes this hit's `pmcId`, `pmid`, or `doi`, not this id.",
              ),
            title: z
              .string()
              .optional()
              .describe(
                'Article title as display-ready plain text — JATS/HTML markup stripped and HTML entities decoded.',
              ),
            authors: z
              .string()
              .optional()
              .describe(
                'Formatted author string as display-ready plain text — JATS/HTML markup stripped and HTML entities decoded.',
              ),
            journal: z
              .string()
              .optional()
              .describe(
                'Journal name as Europe PMC reports it — its MEDLINE abbreviation where it records one (e.g. `Otolaryngol Pol`), else the full journal title — the same for `resultType` `core` and `lite`. Display-ready plain text — JATS/HTML markup stripped and HTML entities decoded. Absent when Europe PMC carries no journal, as for preprints.',
              ),
            preprintServer: z
              .string()
              .optional()
              .describe(
                'Server or platform a preprint was posted to, as Europe PMC names it (`bioRxiv`, `medRxiv`, `Research Square`, `F1000Res`) — the same for `resultType` `core` and `lite`. Display-ready plain text. Preprints (`source: PPR`) only; absent on every other source and on a preprint Europe PMC names no server for.',
              ),
            pubYear: z.string().optional().describe('Publication year'),
            firstPublicationDate: z
              .string()
              .optional()
              .describe('First publication date (ISO YYYY-MM-DD)'),
            pmid: z.string().optional().describe('PMID when present in PubMed'),
            pmcId: z.string().optional().describe('PMC ID when present in PMC'),
            doi: z
              .string()
              .optional()
              .describe(
                'DOI when present, cased as Europe PMC reports it. DOIs are case-insensitive by spec and no case normalization is applied here, so the same DOI can arrive in a different case from `pubmed_fetch_articles` (Europe PMC `10.1056/nejmoa2212948`, NCBI `10.1056/NEJMoa2212948`) — a byte-for-byte comparison across the two reports a false mismatch.',
              ),
            versionLinks: z
              .array(VersionLinkSchema)
              .optional()
              .describe(
                "Links between a preprint and its published version, in Europe PMC's order: `Preprint of` on a preprint, naming the published record it became; `Preprint in` on a published record, naming a preprint of it. A published record's `Preprint in` names one preprint record even when several preprint versions link to it, so deduplicate preprints against published records from the preprint side. Not the preprint's own revision history. `resultType: \"core\"` only — absent on `lite` results — and absent on a record with no such link.",
              ),
            notices: z
              .array(EpmcNoticeSchema)
              .optional()
              .describe(
                'Retraction, erratum, and expression-of-concern notices Europe PMC links to this hit, in Europe PMC\'s order, each typed RetractionIn, RetractedandRepublishedIn, ExpressionOfConcernIn, ErratumIn, or CorrectedandRepublishedIn — the names `pubmed_fetch_articles` gives the same links. A link from a record that is itself a notice (`Retraction of`, `Erratum for`), comments, updates, `Republished in`, and preprint links are not notices. An entry carries no `epmcId` when Europe PMC links no record for it. `resultType: "core"` only — absent on `lite` results. Absent when Europe PMC links none: it records these links on `MED` records, so absence on a hit from any other source does not show the hit has none.',
              ),
            isOpenAccess: z
              .boolean()
              .optional()
              .describe('Whether EPMC reports the record as open access'),
            hasFullTextXml: z
              .boolean()
              .optional()
              .describe(
                'Whether Europe PMC publishes a fullTextXML for this record: true when Europe PMC marks it open access and lists a full-text id for it, open-access preprints (`PPR`) included; false otherwise. False on an NCBI Bookshelf record, such as a StatPearls or GeneReviews chapter, whose text `pubmed_fetch_fulltext` may still return. Absent when Europe PMC reports no open-access status.',
              ),
            license: z
              .string()
              .optional()
              .describe(
                'License Europe PMC records for this record, verbatim (e.g. `cc by`, `cc by-nc-nd`, `cc0`). Relayed as Europe PMC states it, never interpreted. Absent when Europe PMC supplies none, and on every `resultType: "lite"` result.',
              ),
            abstractSnippet: z
              .string()
              .optional()
              .describe(
                `First ${ABSTRACT_SNIPPET_LIMIT} characters of the abstract as display-ready plain text — JATS/HTML markup stripped and HTML entities decoded — when \`resultType: "core"\` is requested, with a trailing … appended when the abstract was cut. Check \`abstractTruncated\` before treating it as the whole abstract.`,
              ),
            abstractTruncated: z
              .boolean()
              .optional()
              .describe(
                'Whether `abstractSnippet` was cut short of the full abstract. Retrieve the complete text by passing this record to `pubmed_europepmc_fetch` as `records: [{ source, epmcId }]`. Present whenever `abstractSnippet` is; omitted when Europe PMC carries no abstract.',
              ),
            citedByCount: z.number().optional().describe('Citation count reported by Europe PMC'),
            epmcUrl: z.string().describe('Europe PMC article URL'),
          })
          .describe('Single Europe PMC record returned by the search'),
      )
      .describe('Matching Europe PMC records, in the order EPMC returned them'),
    cursorMark: z.string().describe('Cursor used for this response (echoed from the request)'),
    nextCursorMark: z
      .string()
      .optional()
      .describe(
        'Cursor to pass back as `cursorMark` for the next page. Absent on a page shorter than `pageSize`, which ends the result set. A full page that happens to end it still carries one, and the page it leads to comes back empty.',
      ),
    searchUrl: z.string().describe("Europe PMC's website search URL for this query"),
    // A domain field, not enrichment: format() sees only this payload, and the
    // header states the total beside the returned count. (#147)
    totalCount: z.number().describe('Total matching records across all pages'),
  }),

  // Result-set context the agent reasons with — the query as EPMC echoed it, the
  // sources actually queried, and recovery guidance for empty pages. Surfaced via
  // ctx.enrich(...) to structuredContent and content[]; out of the return.
  enrichment: {
    query: z.string().describe('Effective query string echoed by Europe PMC'),
    appliedSources: z
      .array(SourceEnum)
      .describe('Sources the query was filtered against (defaults applied)'),
    notice: z
      .string()
      .optional()
      .describe(
        `Optional guidance when results are empty, when a cursor is past the last result, when Europe PMC ignores a date sort on preprint-only results, or when a \`pageSize\` past the per-call cap of ${PAGE_SIZE_CAP} was served at ${PAGE_SIZE_CAP}.`,
      ),
  },

  // content[] trailer presentation for the enrichment block. structuredContent always
  // carries the full structured value; this only shapes the human-facing trailer line.
  enrichmentTrailer: {
    // A code span, so the query reads back exactly as Europe PMC ran it, raw
    // and rendered. (#263)
    query: { render: (query) => `**Effective Query:** ${markdownCodeSpan(query)}` },
    appliedSources: {
      render: (sources) => `**Sources:** ${sources.join(', ')}`,
    },
  },

  async handler(input, ctx) {
    // One deadline for the whole call, started before any upstream request. (#310)
    const deadline = startCallDeadline();
    ctx.log.info('Executing pubmed_europepmc_search', { query: input.query });
    // `min(1)` counts whitespace, and the source wrapper trims a blank query to
    // `() AND (SRC:"MED")`, which Europe PMC answers with every record of that
    // source. The check runs on the caller's query, before the wrapper, and
    // applies pubmed_search_articles' rule: markup stripped, entities decoded,
    // parentheses and invisible characters disregarded. Europe PMC would search
    // `<b></b>` as the word `b`, but that is no term the caller wrote. The
    // sanitized copy only decides blankness; the caller's own query is sent. (#176)
    const checkedQuery = await sanitization.sanitizeString(input.query, { context: 'text' });
    if (!hasVisibleText(checkedQuery.replace(/[()]/g, ''))) {
      throw ctx.fail(
        'blank_query',
        'The `query` contains no search term — it is blank once HTML entities are decoded and markup, parentheses, and invisible characters are disregarded.',
      );
    }
    // Europe PMC answers a blank cursor — whitespace or invisible characters —
    // with the HTTP 503 it uses for an outage, which would be retried as one.
    // An exactly-empty cursor reads as the first page upstream and passes
    // through. (#180)
    if (input.cursorMark !== '' && !hasVisibleText(input.cursorMark)) {
      throw ctx.fail(
        'blank_cursor',
        'The `cursorMark` holds only whitespace or invisible characters, which Europe PMC cannot read as a page position.',
      );
    }
    const epmc = getEuropePmcService();
    if (!epmc) {
      throw ctx.fail(
        'europepmc_disabled',
        'Europe PMC service is not available. Set EUROPEPMC_ENABLED=true to use this tool.',
      );
    }

    const sources = (input.sources ?? EUROPEPMC_DEFAULT_SOURCES) as readonly EuropePmcSource[];
    // A `pageSize` past the cap is served at the cap rather than rejected; Europe
    // PMC is only ever asked for the applied size. (#232)
    const pageSize = Math.min(input.pageSize, PAGE_SIZE_CAP);
    const result = await epmc.search({
      query: europePmcQuery(input.query),
      resultType: input.resultType,
      pageSize,
      cursorMark: input.cursorMark,
      sources,
      ...(input.sort && { sort: input.sort }),
      ...(ctx.signal && { signal: ctx.signal }),
      deadline,
    });

    const hits = result.hits.map((h) => {
      // EPMC returns abstractText as a raw JSON string carrying JATS/HTML markup,
      // un-decoded entities, and soft hyphens (no XML parser runs on it). Clean it
      // to display-ready plain text before truncating, so the snippet budget is
      // spent on text and soft hyphens don't corrupt downstream token matching. (#74)
      const abstract = h.abstractText ? toDisplayText(h.abstractText) : '';
      const truncated = abstract.length > ABSTRACT_SNIPPET_LIMIT;
      return epmcRecordFields(
        h,
        abstract
          ? {
              abstractSnippet: truncated
                ? `${sliceCodeUnits(abstract, ABSTRACT_SNIPPET_LIMIT)}…`
                : abstract,
              abstractTruncated: truncated,
            }
          : {},
      );
    });

    // Europe PMC accepts a `P_PDATE_D` sort but silently ignores it for
    // preprint-only (PPR) result sets — preprints have no populated publication
    // date, so results come back relevance-ranked, not date-ordered. Signal it so
    // a caller asking for "newest first" isn't misled by the silent fallback.
    // (PUB_YEAR is honored for PPR; only the day-granularity P_PDATE_D is not.)
    const sortField = input.sort?.trim().split(/\s+/)[0]?.toUpperCase();
    const isPprOnly = sources.length > 0 && sources.every((s) => s === 'PPR');
    // Only the last `ctx.enrich.notice` survives, so the sentences are collected
    // and emitted once, the page-size clamp first when it applied.
    const notices: string[] = [];
    if (pageSize < input.pageSize) {
      notices.push(
        pageSizeClampNotice(
          'pageSize',
          input.pageSize,
          PAGE_SIZE_CAP,
          result.nextCursorMark
            ? "Pass this page's `nextCursorMark` as `cursorMark` for the next page."
            : undefined,
        ),
      );
    }
    if (result.hitCount === 0) {
      // Without `sources` the default filter scoped the search, so a query
      // aimed at another source (`SRC:AGR AND wheat`) finds nothing: name the
      // defaults and the parameter that widens them, never a filter the caller
      // did not set.
      notices.push(
        input.sources
          ? 'No results matched your Europe PMC query. Try broadening the query, removing source filters, or running pubmed_spell_check on the term.'
          : `No results matched your Europe PMC query in the default sources (${EUROPEPMC_DEFAULT_SOURCES.join(', ')}). Pass \`sources\` to search ${NON_DEFAULT_SOURCES.join(' or ')} records, broaden the query, or run pubmed_spell_check on the term.`,
      );
    } else if (hits.length === 0) {
      // A full page that ends the result set still carries a cursor, and it
      // leads here; the cursor holds no position to tell that in advance.
      notices.push(
        `This cursor is past the last of the ${result.hitCount} results: the previous page ended the result set.`,
      );
    } else if (sortField === 'P_PDATE_D' && isPprOnly) {
      notices.push(
        'Europe PMC ignores `P_PDATE_D` sort for preprint-only (PPR) results — preprints have no populated publication date, so records are returned in relevance order, not by date. To order preprints by date, sort by `PUB_YEAR desc`, or re-rank the returned page by each record’s `firstPublicationDate`.',
      );
    }

    ctx.log.info('pubmed_europepmc_search completed', {
      hitCount: result.hitCount,
      returnedHits: hits.length,
      hasNextPage: !!result.nextCursorMark,
    });

    ctx.enrich({
      query: result.query,
      appliedSources: [...sources] as ('MED' | 'PMC' | 'PPR' | 'PAT' | 'AGR')[],
    });
    if (notices.length > 0) ctx.enrich.notice(notices.join(' '));

    return {
      hits,
      cursorMark: result.cursorMark ?? '*',
      ...(result.nextCursorMark && { nextCursorMark: result.nextCursorMark }),
      // The query Europe PMC ran, source wrapper included — `input.query` alone
      // opens an unfiltered search with a different hit count. (#150)
      searchUrl: `https://europepmc.org/search?query=${encodeURIComponent(result.query)}`,
      totalCount: result.hitCount,
    };
  },

  format: (result) => {
    const lines = [
      '## Europe PMC Search Results',
      `**Returned:** ${result.hits.length} of ${result.totalCount}`,
      // Opaque cursors a caller passes back verbatim: code spans, so each reads
      // exactly raw and rendered. (#255)
      `**Cursor:** ${markdownCodeSpan(result.cursorMark)}${result.nextCursorMark ? ` → ${markdownCodeSpan(result.nextCursorMark)} (next page)` : ' (final page)'}`,
      // An autolink, so no character of the encoded query is read as Markdown
      // and none is backslash-escaped. (#263)
      `**Search URL:** <${result.searchUrl}>`,
    ];

    if (result.hits.length > 0) {
      lines.push('\n### Hits');
      for (const h of result.hits) {
        // Escaping is render-time only — the structuredContent values above stay
        // plain text; only these interpolations are neutralized. (#102) The
        // heading is one inline run; the lines under it share one paragraph,
        // where a lone delimiter in one value pairs with one in another. (#261)
        lines.push(`\n#### ${escapeMarkdownInline(h.title ?? h.epmcId)}`);
        lines.push(...epmcRecordLines(h));
        if (h.abstractSnippet) {
          // Plain text that opens a line of its own: escaped as prose, line
          // start included. The truncation note takes a paragraph of its own —
          // on the next line it would share the snippet's paragraph, and a
          // delimiter the cut left lone (one backtick) would pair with the
          // note's code spans. (#255)
          lines.push(`\n${escapeMarkdownBlock(h.abstractSnippet, 'plain')}`);
          if (h.abstractTruncated) {
            lines.push(
              '',
              `_Abstract truncated at ${ABSTRACT_SNIPPET_LIMIT} characters — pass this hit to \`pubmed_europepmc_fetch\` as \`records: [{ source, epmcId }]\` for the complete text._`,
            );
          }
        }
      }
    }

    return [{ type: 'text', text: lines.join('\n') }];
  },
});
