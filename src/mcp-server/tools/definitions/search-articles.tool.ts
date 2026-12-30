/**
 * @fileoverview PubMed search tool. Searches PubMed with full query syntax,
 * field-specific filters, date ranges, pagination, and optional brief summaries.
 * The query and each filter value are sent as written, except that attribute-less
 * inline formatting tags (`<i>`, `<b>`) and their closers are removed, letters in
 * another style (`𝐀`, `Ⅱ`) become ordinary ones (`_letters.ts`), and a micro sign
 * becomes the Greek letter it looks like, or both for an amount in quotes in the query
 * (`_micro-sign.ts`); a sanitized copy only
 * decides whether a value carries a term. Each filter value acts inside its
 * own clause (`_filter-clauses.ts`): operators in `author` and `language` apply
 * within one group, and `journal`, `meshTerms`, and `publicationTypes` lose
 * their double quotes. A `journal` or `meshTerms` value that matches nothing
 * quoted is looked up once through PubMed's own mapping (`_term-mapping.ts`),
 * and the search is rerun when every such value maps to one name. An `author`
 * PubMed would search the initials alone of is rerun in double quotes, in the same
 * second search (`_author-names.ts`). A query with
 * no search term (`_pubmed-query.ts`) is rejected before NCBI is called, as is a
 * filter value with no term once sanitized (`"   "`, `"()"`), an `author` or
 * `language` NOT with nothing before it, a filter value with nothing left to search
 * once PubMed drops the letters it does not read (`李 J`), a `dateRange` bound that is no
 * real calendar date, and a range whose `minDate` falls after its `maxDate`. An omitted or exactly-empty `query` is no query:
 * the search runs on its filter clauses alone, and is rejected unless
 * `author`, `journal`, `meshTerms`, or `publicationTypes` carries a term.
 * `maxResults` past its per-call cap is served at the cap with a notice.
 * `limit`, `retmax`, `num_results`, and `pageSize` are accepted as aliases for
 * `maxResults`, `term` and `queryTerm` for `query`, `retstart` for `offset`,
 * and `sortBy` for `sort`. The total match count rides
 * in `output` so `format()` can state it in the header beside the returned
 * count. A summary is the brief-summary row `pubmed_find_related` returns too
 * (`_summary-row.ts`), and its `docType` is rendered only when it marks
 * something other than an ordinary journal article (`citation`). A summary
 * carrying linked retraction or correction notices opens on them, under its
 * heading.
 * @module src/mcp-server/tools/definitions/search-articles.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { sanitization } from '@cyanheads/mcp-ts-core/utils';
import { type CallDeadline, shareDeadline, startCallDeadline } from '@/services/call-deadline.js';
import {
  NCBI_QUERY_ERRORS,
  NCBI_SERVICE_ERRORS,
  QUERY_INPUT_ERRORS,
} from '@/services/error-contracts.js';
import { getNcbiService } from '@/services/ncbi/ncbi-service.js';
import { extractBriefSummaries } from '@/services/ncbi/parsing/esummary-parser.js';
import type { ESearchResult } from '@/services/ncbi/types.js';
import {
  type AuthorReading,
  canSplit,
  nameReport,
  readAuthorNames,
  withoutNameMarks,
} from './_author-names.js';
import {
  conceptMeta,
  EDAM_DATABASE_SEARCH,
  EDAM_PUBMED_ID,
  SCHEMA_SEARCH_ACTION,
} from './_concepts.js';
import {
  authorReadAsExclusion,
  type BooleanFilter,
  booleanFilterClause,
  isUnsearchablePhrase,
  quotedFilterClause,
  withoutQuotes,
} from './_filter-clauses.js';
import { greekMu, ordinaryLetters } from './_letters.js';
import { runSpelled, spellQuery } from './_micro-sign.js';
import { noticeLines } from './_notices.js';
import { pageSizeCeiling, pageSizeClampNotice } from './_page-size.js';
import {
  BLANK_QUERY_MESSAGE,
  carriesSearchTerm,
  PUBMED_WINDOW,
  queryNotices,
  quoteClauses,
  type SearchedText,
  withoutFormattingTags,
} from './_pubmed-query.js';
import { type SummaryRow, summaryRow, summaryRowSchema } from './_summary-row.js';
import {
  type MappedTerm,
  mappedName,
  mappedTermNotices,
  mappedTerms,
  mappingQuery,
  unmatchedTerms,
} from './_term-mapping.js';
import {
  escapeMarkdownInline,
  escapeMarkdownInParagraph,
  markdownAutolink,
  markdownCodeSpan,
} from './_text.js';
import { FETCH_ARTICLES_MAX_PMIDS } from './fetch-articles.tool.js';

/**
 * Accepts empty strings (treated as "no filter" by the handler) or dates in
 * YYYY, YYYY/MM, or YYYY/MM/DD form with `/`, `-`, or `.` separators.
 * Catches obvious typos at the edge so they don't degrade silently to 0 results.
 * Calendar validity and bound order are checked in the handler
 * ({@link dateRangeProblem}).
 */
const DATE_RE = /^$|^\d{4}([/\-.]\d{1,2}([/\-.]\d{1,2})?)?$/;

/**
 * Days in `month` (1–12) of `year`, leap years included. `setUTCFullYear` reads
 * the year literally, where `Date.UTC` would map 0–99 onto 1900–1999.
 */
function daysInMonth(year: number, month: number): number {
  const date = new Date(0);
  date.setUTCFullYear(year, month, 0);
  return date.getUTCDate();
}

/**
 * The first and last day a `dateRange` bound covers, as zero-padded
 * `YYYY/MM/DD` strings that sort in calendar order — PubMed reads a partial
 * date as its whole year or month — or why the bound names no real date. The
 * value has already matched {@link DATE_RE}, so it splits into one to three
 * numbers with a four-digit year.
 */
function dateBoundSpan(value: string): { first: string; last: string } | { problem: string } {
  const [yearText = '', monthText, dayText] = value.split(/[/\-.]/);
  const year = Number(yearText);
  const month = monthText === undefined ? undefined : Number(monthText);
  const day = dayText === undefined ? undefined : Number(dayText);
  const ymd = (m: number, d: number) =>
    `${yearText}/${String(m).padStart(2, '0')}/${String(d).padStart(2, '0')}`;

  if (month !== undefined && (month < 1 || month > 12)) {
    return { problem: `month ${monthText} is outside 01–12` };
  }
  if (month !== undefined && day !== undefined) {
    if (day < 1) return { problem: `day ${dayText} is not a day; days start at 01` };
    const monthDays = daysInMonth(year, month);
    if (day > monthDays) {
      return { problem: `${ymd(month, 1).slice(0, 7)} has ${monthDays} days` };
    }
  }
  return {
    first: ymd(month ?? 1, day ?? 1),
    last: ymd(month ?? 12, day ?? daysInMonth(year, month ?? 12)),
  };
}

/**
 * Why a `dateRange` names no real span, or `undefined` when it does. Every
 * non-empty bound must be a real calendar date, even beside an empty bound that
 * drops the filter, and `minDate` must not fall after `maxDate` once each is
 * expanded the way PubMed reads a partial date: `minDate` from the start of its
 * year or month, `maxDate` to the end. `2024/06 : 2024` is a range;
 * `2024/07 : 2024/06/30` is reversed. PubMed answers either mistake with zero
 * hits and reports the valid date tag as unrecognized. (#177)
 */
function dateRangeProblem(
  minDate: string,
  maxDate: string,
): { fields: string[]; message: string } | undefined {
  const min = minDate ? dateBoundSpan(minDate) : undefined;
  const max = maxDate ? dateBoundSpan(maxDate) : undefined;

  const fields: string[] = [];
  const problems: string[] = [];
  for (const [field, value, span] of [
    ['dateRange.minDate', minDate, min],
    ['dateRange.maxDate', maxDate, max],
  ] as const) {
    if (span && 'problem' in span) {
      fields.push(field);
      problems.push(`\`${field}\` "${value}" is not a real calendar date: ${span.problem}.`);
    }
  }
  if (fields.length > 0) return { fields, message: problems.join(' ') };

  if (min && max && 'first' in min && 'last' in max && min.first > max.last) {
    return {
      fields: ['dateRange.minDate', 'dateRange.maxDate'],
      message: `\`dateRange.minDate\` "${minDate}" (from ${min.first}) falls after \`dateRange.maxDate\` "${maxDate}" (through ${max.last}), so the range covers no dates.`,
    };
  }
  return;
}

/** What a filter value needs to hold a term: a letter or digit that shows, as the Hangul filler does not. */
const FILTER_TERM = /(?!\p{Default_Ignorable_Code_Point})[\p{L}\p{N}]/u;

/**
 * One filter value as it is sent, recording `path` in `blank` instead when its
 * sanitized copy holds no {@link FILTER_TERM} (`"   "`, `"<b></b>"`, `"&#8203;"`,
 * `"()"`, `"-"`): sent as written, it would put a field clause with no term in the
 * query PubMed runs, and PubMed answers `asthma AND ()[Author]` with every `asthma`
 * match (#176) and `-[Author]` as `AND[Author]`. A value that passes is returned as written, syntax characters
 * included, but for its formatting tags ({@link withoutFormattingTags}), its letters
 * in another style ({@link ordinaryLetters}), and the micro sign ({@link greekMu}); the
 * sanitized copy decides blankness and nothing else (#260). An exactly-empty string sets
 * no filter — form clients send one for a field left untouched (#14) — so it returns
 * `undefined`, like an omitted field.
 */
async function filterValue(
  value: string | undefined,
  path: string,
  blank: string[],
): Promise<string | undefined> {
  if (!value) return;
  const text = ordinaryLetters(value);
  const sanitized = await sanitization.sanitizeString(text, { context: 'text' });
  if (FILTER_TERM.test(sanitized)) return greekMu(withoutFormattingTags(text));
  blank.push(path);
  return;
}

/** A filter value sent as one quoted phrase, with the path an error names it by. */
interface QuotedValue {
  path: string;
  /** Without double quotes, as it is sent. */
  value: string;
}

/** {@link filterValue} for a filter sent as one quoted phrase. */
async function quotedValue(
  value: string | undefined,
  path: string,
  blank: string[],
): Promise<QuotedValue | undefined> {
  const sent = await filterValue(value, path, blank);
  return sent === undefined ? undefined : { path, value: withoutQuotes(sent) };
}

/**
 * {@link quotedValue} for each list element, named by its index in the
 * framework's dotted path style (`meshTerms.1`), an empty one dropped. Empty when no
 * element is left to filter on.
 */
async function quotedValues(
  values: string[] | undefined,
  path: string,
  blank: string[],
): Promise<QuotedValue[]> {
  const kept: QuotedValue[] = [];
  for (const [index, value] of (values ?? []).entries()) {
    const sent = await quotedValue(value, `${path}.${index}`, blank);
    if (sent !== undefined) kept.push(sent);
  }
  return kept;
}

/** The values of a list filter, or `undefined` when it holds none and sets no filter. */
const sentValues = (list: readonly QuotedValue[]) =>
  list.length > 0 ? list.map(({ value }) => value) : undefined;

/**
 * NCBI's eSearch serves `retstart` up to 9998 for PubMed and fails the whole
 * request above it, so the ceiling is enforced at the edge where the caller can
 * still act on it. The limit is db-specific — it does not apply to db=mesh.
 */
const OFFSET_MAX = PUBMED_WINDOW - 1;

/** The `sort` orders the tool advertises. */
const SORT_ORDERS = ['relevance', 'pub_date', 'author', 'journal'] as const;

/**
 * ESearch's key for each {@link SORT_ORDERS} value. ESearch reads keys
 * case-insensitively and has no `journal` key — journal order is
 * `JournalName` — and it answers a key it does not know with its default
 * order, most recently added first, with no error. (#291)
 */
const ESEARCH_SORT_KEYS = {
  relevance: 'relevance',
  pub_date: 'pub_date',
  author: 'Author',
  journal: 'JournalName',
} as const satisfies Record<(typeof SORT_ORDERS)[number], string>;

/** Per-call cap on PMIDs returned; a larger `maxResults` is served at it. (#232) */
const MAX_RESULTS_CAP = 1000;

/** Most brief summaries one call fetches: the records ESummary describes in one request. (#369) */
const SUMMARY_COUNT_MAX = 500;

/**
 * The notice for a page that ends at PubMed's 9,999-record window — its next
 * `offset` would be past {@link OFFSET_MAX} — while `unreachable` matches
 * remain past it, which no `offset` can page to. (#292)
 */
function windowNotice(unreachable: number): string {
  return `PubMed serves no record past offset ${OFFSET_MAX}, so this page ends at its ${(OFFSET_MAX + 1).toLocaleString('en-US')}-record window and ${unreachable} more matches cannot be reached by \`offset\`; narrow the query or add filters, such as splitting it by \`dateRange\`, to reach them.`;
}

/**
 * Produces an optional human- and agent-readable hint for the cases where the
 * returned PMIDs alone leave the caller without enough signal to recover.
 *
 * The signals are independent and can co-occur, so every applicable one is
 * collected and joined rather than the first match being returned:
 * - A `dateRange` with one bound filled, which drops the date filter entirely
 * - A journal or MeSH term searched under the name PubMed maps it to (#371)
 * - Words in letters PubMed does not read, in the query or a filter (#377)
 * - A NOT PubMed dropped, so what it should exclude was searched for (#370)
 * - Field tags PubMed did not recognize (results silently unrestricted)
 * - Author names PubMed does not hold, searched in quotes or as another name (#388)
 * - Phrases PubMed matched nothing for, advised by each clause's field (#294),
 *   with a proximity search for a tagged phrase that takes one (#325)
 * - Quoted phrases PubMed searched as separate words, so the results are not
 *   limited to them, with the proximity search to use instead (#325), among
 *   them a phrase it mapped to an author or investigator (#335)
 * - Quoted phrases outside the phrase index whose handling was not determined,
 *   with neither of those claimed (#335)
 * - A mu in the query, searched as the micro sign too or as the Greek letter alone (#396)
 * - No matches at all (suggest spell-check / removing filters, #330)
 * - Pagination overshoot (offset ≥ totalCount)
 * - A page reaching PubMed's 9,999-record window with matches left past it,
 *   which no `offset` can page to (#292)
 * - `maxResults` past its per-call cap, served at the cap, with where the rest
 *   continues when the page left some out (#232); past the window, that
 *   continuation is the window sentence, stated once
 *
 * The one precedence rule: an unmatched phrase names the exact clause that
 * returned nothing, so it replaces the generic empty-result guidance, which
 * would only guess across every filter the request might have set. A phrase
 * searched as separate words did return its words' matches, so it is not one,
 * and neither is one whose handling was not determined. A query word PubMed does
 * not read replaces that guidance too.
 */
function buildNotice(args: {
  totalCount: number;
  pmidCount: number;
  offset: number;
  hasFilters: boolean;
  /** As requested, before the clamp to {@link MAX_RESULTS_CAP}. */
  maxResults: number;
  /** The journal and MeSH terms this search ran under PubMed's name for them. */
  mapped: MappedTerm[];
  partialDateBound?: { name: 'minDate' | 'maxDate'; value: string };
  /** What ESearch reported of the search it ran. */
  result: ESearchResult;
  /** The query and filter values as sent; no `query` for a search on the filters alone. */
  searched: SearchedText;
  /** What the search finds or misses for how a mu in the query was sent. (#396) */
  spelling?: string;
}): string | undefined {
  const {
    totalCount,
    pmidCount,
    offset,
    hasFilters,
    maxResults,
    mapped,
    partialDateBound,
    result,
    searched,
    spelling,
  } = args;
  const notices: string[] = [];

  if (partialDateBound) {
    const missing = partialDateBound.name === 'minDate' ? 'maxDate' : 'minDate';
    const sentinel = missing === 'maxDate' ? '3000' : '1000';
    notices.push(
      `No date filter was applied: dateRange needs both bounds and only \`${partialDateBound.name}\` ("${partialDateBound.value}") was supplied. Set \`${missing}\` as well — for an open-ended range pass a wide sentinel (e.g. \`${missing}: "${sentinel}"\`).`,
    );
  }

  notices.push(...mappedTermNotices(mapped));

  const { notices: ranNotices, unmatched } = queryNotices(result, searched);
  notices.push(...ranNotices);
  if (spelling) notices.push(spelling);

  if (totalCount === 0) {
    if (!unmatched) {
      const filterAdvice =
        'removing filters (e.g. dateRange, publicationTypes, meshTerms), broadening dates, or verifying author/journal spelling.';
      notices.push(
        !hasFilters
          ? 'No results matched your query. Try running pubmed_spell_check for a suggested correction or broaden the query.'
          : searched.query !== undefined
            ? `No results matched your query with the applied filters. If a query term may be misspelled, run pubmed_spell_check; otherwise try ${filterAdvice}`
            : `No results matched the applied filters. Try ${filterAdvice}`,
      );
    }
  } else if (pmidCount === 0 && offset > 0 && offset >= totalCount) {
    notices.push(
      `Offset ${offset} exceeds totalCount (${totalCount}). Reset offset to 0 or reduce it below ${totalCount} to page through results.`,
    );
  }

  // Keyed on the tool's own counts, never on ESearch's "start and count
  // adjusted" message. A page whose next offset is past the window ends it,
  // short or full, and the schema would reject that offset. (#292)
  const nextOffset = offset + pmidCount;
  const pastWindow =
    nextOffset > OFFSET_MAX && nextOffset < totalCount
      ? windowNotice(totalCount - nextOffset)
      : undefined;
  if (maxResults > MAX_RESULTS_CAP) {
    notices.push(
      pageSizeClampNotice(
        'maxResults',
        maxResults,
        MAX_RESULTS_CAP,
        nextOffset >= totalCount
          ? undefined
          : (pastWindow ?? `Pass \`offset: ${nextOffset}\` for the next page.`),
      ),
    );
  } else if (pastWindow) {
    notices.push(pastWindow);
  }

  return notices.length > 0 ? notices.join(' ') : undefined;
}

/** What a second search can word differently, as it goes into a term. */
interface NamedFilters {
  authorClause: string | undefined;
  journal: string | undefined;
  meshTerms: string[] | undefined;
  /** The query as sent; none for a search on the filters alone. */
  query: string | undefined;
}

/** One ESearch run of the call's term, with the names it held. */
interface SearchRun {
  /** What PubMed made of the author names, once they are read. */
  authors: AuthorReading | undefined;
  /** The terms searched under PubMed's name in this run; empty for the search as asked. */
  mapped: MappedTerm[];
  names: NamedFilters;
  result: ESearchResult;
  term: string;
}

const AppliedFiltersSchema = z.object({
  dateRange: z
    .object({
      minDate: z.string().describe('Applied minimum date'),
      maxDate: z.string().describe('Applied maximum date'),
      dateType: z
        .enum(['pdat', 'mdat', 'edat'])
        .describe('Applied date field used for the range filter'),
    })
    .optional()
    .describe('Date range filter applied to the search'),
  publicationTypes: z
    .array(z.string())
    .optional()
    .describe('Publication type filters applied to the search'),
  author: z.string().optional().describe('Author filter applied to the search'),
  journal: z.string().optional().describe('Journal filter applied to the search'),
  meshTerms: z.array(z.string()).optional().describe('MeSH term filters applied to the search'),
  language: z.string().optional().describe('Language filter applied to the search'),
  hasAbstract: z
    .boolean()
    .optional()
    .describe('Whether results were restricted to articles with abstracts'),
  freeFullText: z
    .boolean()
    .optional()
    .describe('Whether results were restricted to free full-text articles'),
  species: z
    .enum(['humans', 'animals'])
    .optional()
    .describe(
      'Species filter applied to the search: `humans` as `humans[MeSH Terms]`, `animals` as `"animals"[mh:noexp]`',
    ),
});

/**
 * PubMed's own species filter clauses (PubMed Help, Filters: Species). Other
 * Animals is the heading unexploded: an exploded `animals[MeSH Terms]` takes in
 * Humans, a heading below it, and so admits human-only studies. (#270)
 */
const SPECIES_CLAUSES = {
  humans: 'humans[MeSH Terms]',
  animals: '"animals"[mh:noexp]',
} as const;

export const searchArticlesTool = tool('pubmed_search_articles', {
  description:
    'Search PubMed with full query syntax, filters, and date ranges. Returns PMIDs and optional brief summaries. Supports field-specific filters (author, journal, MeSH terms), common filters (language, species, free full text), and pagination via offset for paging through large result sets.',
  annotations: { readOnlyHint: true, openWorldHint: true },
  _meta: conceptMeta([SCHEMA_SEARCH_ACTION, EDAM_DATABASE_SEARCH, EDAM_PUBMED_ID]),
  sourceUrl:
    'https://github.com/cyanheads/pubmed-mcp-server/blob/main/src/mcp-server/tools/definitions/search-articles.tool.ts',

  errors: [
    // A search NCBI fails names the other search over PubMed records. Only the
    // recovery is replaced: one entry per reason, and a definition that does not
    // map these keeps the shared text. (#288)
    ...NCBI_SERVICE_ERRORS.map((entry) =>
      entry.reason === 'ncbi_unreachable' ||
      entry.reason === 'ncbi_timed_out' ||
      entry.reason === 'ncbi_deadline_exceeded'
        ? {
            ...entry,
            recovery:
              'Retry after a brief delay, or run the search through pubmed_europepmc_search with `sources: ["MED"]` to keep it to PubMed records. Its MED hits carry PMIDs, but its query syntax differs: PubMed field tags such as `[mh]` do not carry over.',
          }
        : entry,
    ),
    ...NCBI_QUERY_ERRORS,
    ...QUERY_INPUT_ERRORS,
    {
      reason: 'invalid_date_range',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A `dateRange` bound is not a real calendar date — a month outside 01–12, day 00, or a day past the end of its month such as `2023/02/29` — or `minDate` falls after `maxDate` once PubMed expands each partial date: `minDate` from the start of its year or month, `maxDate` to the end.',
      recovery:
        'Correct the named bound to a real calendar date, or swap the bounds so minDate does not fall after maxDate; the same range will be rejected again.',
      retryable: false,
    },
    {
      reason: 'blank_filter',
      code: JsonRpcErrorCode.ValidationError,
      when: 'An `author`, `journal`, or `language` value, or a `publicationTypes` or `meshTerms` element, holds no letter or digit once markup is removed and HTML entities are decoded — only whitespace, invisible characters such as a zero-width space, or marks such as parentheses, brackets, double quotes, `-`, or `*` are left — so its field clause would carry no term. An exactly-empty string is not blank here; it sets no filter.',
      recovery:
        'Give each named filter a value, or pass an empty string or omit it for no filter; the same blank value will be rejected again.',
      retryable: false,
    },
    {
      reason: 'negated_filter',
      code: JsonRpcErrorCode.ValidationError,
      when: 'An `author` or `language` value has a NOT with no name right before it, as in `NOT Smith J` or `Smith J OR NOT Jones K`, where PubMed does not apply it. A NOT between two names is applied (`Smith J NOT Jones K`). A name that opens with `Not` is searched as an author with that surname (`Not R`), and rejected when PubMed does not read it as one name and searches for the word instead (`Not Smith`).',
      recovery:
        'Move the exclusion to `query`, such as `asthma NOT Smith J[Author]` or `asthma NOT english[Language]`, and drop it from the named filter; the same value will be rejected again.',
      retryable: false,
    },
    {
      reason: 'non_latin_filter',
      code: JsonRpcErrorCode.ValidationError,
      when: 'An `author` or `language` name, `journal`, or a `meshTerms` or `publicationTypes` element is written in letters PubMed drops before it searches, those of any script but Latin and Greek, or in Greek letters alone, and what is left holds no term or, in `author`, only initials (`王伟`, `李 J`, `中华医学杂志`). A value that also holds a Latin name is searched for that name, with a notice (`Wang W 王伟`).',
      recovery:
        'Write each named value in Latin letters, such as `Li J` for an author or `Zhonghua Yi Xue Za Zhi` for a journal, or drop it and search by topic in `query`; the same value will be rejected again.',
      retryable: false,
    },
    {
      reason: 'no_search_term',
      code: JsonRpcErrorCode.ValidationError,
      when: 'No `query` is given — it is omitted or an empty string — and no subject filter (`author`, `journal`, `meshTerms`, or `publicationTypes`) carries a term. `dateRange`, `language`, `species`, `hasAbstract`, and `freeFullText` narrow a search without saying what it is for, so they cannot run one alone.',
      recovery:
        'Give a `query`, or set `author`, `journal`, `meshTerms`, or `publicationTypes`; for a deliberate slice of the whole database by the other filters, pass `query: "all[sb]"`.',
      retryable: false,
    },
  ] as const,

  // Never advertised; rewritten to the canonical key before the schema parses.
  // ESearch's own names (`retmax`, `term`, `retstart`), sibling tools' names, and
  // common caller spellings. `max_results` needs no entry — the framework's
  // case-style repair maps it. (#156, #190)
  inputAliases: {
    limit: 'maxResults',
    retmax: 'maxResults',
    num_results: 'maxResults',
    pageSize: 'maxResults',
    term: 'query',
    queryTerm: 'query',
    retstart: 'offset',
    sortBy: 'sort',
  },

  input: z.object({
    query: z
      .string()
      .optional()
      .describe(
        'PubMed search query (supports full NCBI syntax), sent as written, except that inline formatting tags such as `<i>` are removed, letters and units in another style (`𝐀`, `Ⅱ`, `㎎`) are sent as the ordinary ones, and the micro sign `µ`, which PubMed drops, is sent as the Greek letter `μ`. An amount in micrograms per mL, per m3, or per kg per minute, in double quotes in a text field (`"10 µg/mL"[tiab]`), is searched with both characters whichever is typed, since records print either; for any other amount (`"2 µg/kg"`, `"10 µM"`), `notice` gives the search that finds the rest. A query that holds both characters keeps them as written. Omit it or pass an empty string to search on the filters alone, which needs `author`, `journal`, `meshTerms`, or `publicationTypes`; `all[sb]` selects the whole database for a slice by the other filters. A query given must carry a search term: a value that is blank once markup, bracketed field tags (`[pdat]`), parentheses, and invisible characters such as a zero-width space are disregarded is rejected rather than sent to PubMed. PubMed drops letters of any script but Latin and Greek; `notice` names the words that held them.',
      ),
    maxResults: z
      .number()
      .int()
      .min(0)
      .max(pageSizeCeiling(MAX_RESULTS_CAP))
      .default(20)
      .describe(
        `Maximum results to return, up to ${MAX_RESULTS_CAP} per call; a larger value returns ${MAX_RESULTS_CAP} with a notice naming the next \`offset\`. 0 returns only \`totalCount\`.`,
      ),
    offset: z
      .number()
      .int()
      .min(0)
      .max(OFFSET_MAX)
      .default(0)
      .describe(
        `Result offset for pagination (0-based). PubMed serves at most the first ${OFFSET_MAX + 1} records of a result set, so this caps at ${OFFSET_MAX}; narrow the query or add filters to reach anything beyond it.`,
      ),
    sort: z
      .enum(SORT_ORDERS)
      .default('relevance')
      .describe(
        'Sort order: relevance (default), pub_date (publication date, newest first), author (first author A–Z), or journal (journal name A–Z)',
      ),
    dateRange: z
      .object({
        minDate: z
          .string()
          .regex(DATE_RE, 'Date must be YYYY, YYYY/MM, or YYYY/MM/DD (/, -, or . separators)')
          .describe(
            'Start date (YYYY/MM/DD, YYYY/MM, or YYYY). Must be a real calendar date — `2023/02/29` is rejected. Leaving it empty drops the whole date range, not just this bound; for no lower bound pass a wide sentinel such as `1000`.',
          ),
        maxDate: z
          .string()
          .regex(DATE_RE, 'Date must be YYYY, YYYY/MM, or YYYY/MM/DD (/, -, or . separators)')
          .describe(
            'End date (YYYY/MM/DD, YYYY/MM, or YYYY). Must be a real calendar date — `2023/02/29` is rejected. Leaving it empty drops the whole date range, not just this bound; for no upper bound pass a wide sentinel such as `3000`.',
          ),
        dateType: z
          .enum(['pdat', 'mdat', 'edat'])
          .default('pdat')
          .describe('Date type: pdat (publication), mdat (modification), edat (entrez)'),
      })
      .optional()
      .describe(
        'Filter by date range. The filter is applied only when both `minDate` and `maxDate` are non-empty; either one empty disables the entire date range. A partial date covers its whole year or month, and a range whose `minDate` falls after its `maxDate` is rejected: `2024/06` to `2024` is valid, `2024/07` to `2024/06/30` is not.',
      ),
    publicationTypes: z
      .array(z.string())
      .optional()
      .describe(
        'Filter by publication type (e.g. "Review", "Clinical Trial", "Meta-Analysis"). Multiple values are OR\'d — any match qualifies. Empty strings are skipped; an element of only whitespace, invisible characters, markup, parentheses, brackets, or double quotes is rejected, as is one not in Latin letters.',
      ),
    author: z
      .string()
      .optional()
      .describe(
        'Filter by author name (e.g. "Smith J"). Combine names with OR, AND, or NOT in capitals, applied left to right within this filter (e.g. "Liu DR OR Kim JS"); a comma is part of a name, and a value that starts with NOT is rejected, since an exclusion goes in `query` (`asthma NOT Smith J[Author]`). Write the surname first. A name PubMed has no entry for is searched in double quotes, so it matches nothing, when PubMed would otherwise match other authors by its initials alone; when PubMed searches part of it as another name, the results are kept and `notice` says what was searched. A degree after a comma and a person\'s initials (`Smith J, MD`) is left out of the search; anywhere else it can be the person\'s own initials or surname (`Smith, MD`), so it is sent as written. Many organizations are only in PubMed\'s corporate author field: search one in `query` as `"name"[cn]`, without a country or abbreviation after the name. PubMed searches names in Latin letters only, so one in another script is rejected (`王伟`, `李 J`), and an article whose authors are listed only that way cannot be found by them. An empty string applies no filter; a value of only whitespace, invisible characters, markup, parentheses, brackets, or double quotes is rejected.',
      ),
    journal: z
      .string()
      .optional()
      .describe(
        'Filter by journal: its NLM title abbreviation (e.g. "N Engl J Med"), ISSN, or full title as NLM records it. Another name, such as "NEJM", is searched as the journal PubMed maps it to when that is a single one, and `notice` names that journal to check. An empty string applies no filter; a value of only whitespace, invisible characters, markup, parentheses, brackets, or double quotes is rejected, as is one not in Latin letters (`中华医学杂志` is `Zhonghua Yi Xue Za Zhi`).',
      ),
    meshTerms: z
      .array(z.string())
      .optional()
      .describe(
        'Filter by MeSH headings, each searched as `"term"[MeSH Terms]`, or under the field tag it ends in. Multiple terms are AND\'d — all must match. A synonym, such as "heart attack", is searched as the heading PubMed maps it to when that is a single one and every other unmatched term or journal maps too, and `notice` names the heading. A supplementary concept, as many drugs are, is not a heading and matches nothing here: search it in `query` as the `searchTerm` pubmed_lookup_mesh returns, such as `"dapagliflozin"[nm]`. Empty strings are skipped; an element of only whitespace, invisible characters, markup, parentheses, brackets, or double quotes is rejected, as is one not in Latin letters.',
      ),
    language: z
      .string()
      .optional()
      .describe(
        'Filter by language: its English name or three-letter NLM code (e.g. "english" or "eng"); a two-letter code such as "en" matches nothing. For any of several, separate them with commas or OR (e.g. "english, french and german"); AND and NOT between two are applied as well, left to right within this filter, and a value that starts with NOT is rejected, since an exclusion goes in `query` (`asthma NOT english[Language]`). An empty string applies no filter; a value of only whitespace, invisible characters, markup, parentheses, brackets, or double quotes is rejected, as is a name not in Latin letters.',
      ),
    hasAbstract: z
      .boolean()
      .optional()
      .describe(
        'Only include articles PubMed counts as having an abstract. That leaves out some whose only abstract is in `otherAbstracts` on pubmed_fetch_articles.',
      ),
    freeFullText: z.boolean().optional().describe('Only include free full text articles'),
    species: z
      .enum(['humans', 'animals'])
      .optional()
      .describe(
        'Filter by species: `humans` adds `humans[MeSH Terms]`, `animals` adds `"animals"[mh:noexp]` (animals other than humans; a record indexed for both stays in). Both match only records with MEDLINE species indexing, which preprints and ahead-of-print citations lack.',
      ),
    summaryCount: z
      .number()
      .int()
      .min(0)
      .max(SUMMARY_COUNT_MAX)
      .default(0)
      .describe(
        `Fetch brief summaries for the top N results (0 = PMIDs only), up to ${SUMMARY_COUNT_MAX} per call. Pass the PMIDs past the first ${SUMMARY_COUNT_MAX} to pubmed_fetch_articles.`,
      ),
  }),

  output: z.object({
    query: z.string().describe('Original query; empty when the search ran on the filters alone'),
    offset: z.number().describe('Result offset used'),
    pmids: z.array(z.string()).describe('PubMed IDs'),
    summaries: z
      .array(summaryRowSchema.describe('Brief article summary'))
      .describe('Brief summaries (empty array when summaryCount is 0)'),
    searchUrl: z.string().describe('PubMed search URL'),
    // A domain field, not enrichment: format() sees only this payload, and the
    // header states the total beside the returned count. (#147)
    totalCount: z.number().describe('Total matching articles'),
  }),

  // Result-set context the agent reasons with — the query as PubMed parsed it, the
  // normalized filters, and recovery guidance for empty or overshot pages.
  // Populated via ctx.enrich(...) so it reaches structuredContent and content[]
  // alike; kept out of the domain return.
  enrichment: {
    effectiveQuery: z
      .string()
      .describe(
        "The term sent to PubMed: the query as written, with a clause appended for each active filter, or the filter clauses alone, joined by AND, when no query was given. Only inline formatting tags with no attributes (`<i>`, `<b>`, `<em>`, `<strong>`, `<u>` and their closers) are removed from the query, letters and units in another style (`𝐀`, `Ⅱ`, `㎎`) become the ordinary ones, and the micro sign `µ` becomes the Greek letter `μ`, or, in an amount in double quotes in micrograms per mL, per m3, or per kg per minute, both forms joined by OR; a query that holds both characters keeps them, and `&`, `<`, and `>` are sent as written. An `author` or `language` filter that combines names is one group in parentheses, each name with its field tag; the affiliation marks, `et al.`, and degrees a byline puts after an author's initials are left out. An author name PubMed has no entry for is in double quotes when PubMed would otherwise search its initials alone. When a journal or MeSH term was searched under the name PubMed maps it to, this is the search with that name. `queryTranslation` is what PubMed made of it.",
      ),
    queryTranslation: z
      .string()
      .optional()
      .describe(
        'The search PubMed ran, as it reports it: `effectiveQuery` with each untagged word mapped to MeSH terms, journals, and variants, and each field tag written out. Read it when a count looks wrong, and tag a word it mapped badly (`elderly[tiab]`). Returned whole: a tagged query comes back at about its own length, one of many untagged words at ten times it or more. A term PubMed matched nothing for, which `notice` names unless its other spelling matched, is left out; beside an AND or NOT it can instead bring the whole query back as sent, with nothing mapped, so words left as written there were not necessarily unmatched. Absent when PubMed reports none.',
      ),
    appliedFilters: AppliedFiltersSchema.describe(
      "Filter values applied to the PubMed query: `author` and `language` as written, but for the affiliation marks, `et al.`, and degrees a byline puts after an author's initials, `journal`, `meshTerms`, and `publicationTypes` without double quotes, formatting tags removed from each, letters in another style (`𝐀`, `Ⅱ`) given as the ordinary ones, and the micro sign `µ` as the Greek letter `μ`, and dates in YYYY/MM/DD form. A journal or MeSH term searched under the name PubMed maps it to is given as that name.",
    ),
    notice: z
      .string()
      .optional()
      .describe(
        "Optional guidance when the result set does not reflect what was asked for — a journal or MeSH term searched under the name PubMed maps it to, an author name PubMed has no entry for (with what was searched for it), a language it searched part of in other fields, words PubMed did not search because they are in letters it drops (any script but Latin and Greek), a NOT PubMed dropped, a field tag it ignored (one it does not know, or one after parentheses that hold an operator or are not the only pair), a phrase it matched nothing for (with advice by the clause's field), a quoted phrase outside PubMed's phrase index that it searched as separate words (with the proximity search to run instead), a `µ` or `μ` searched as both characters or as the Greek letter alone (with the search that finds the rest), a dateRange dropped for having one bound, no matches at all, paging past the end, a page that ends at PubMed's 9,999-record window with matches past it that no `offset` reaches, or a `maxResults` past its per-call cap, served at the cap. Absent when nothing applies.",
      ),
  },

  // content[] trailer presentation for the enrichment block. structuredContent always
  // carries the full structured value; this only shapes the human-facing trailer line.
  enrichmentTrailer: {
    // The term, PubMed's translation of it, and each caller-written filter value
    // render as code spans, so they read back exactly as sent, raw and rendered.
    // Dates are validated digits and the species and date type are enum values; they
    // render as is. (#263, #383)
    effectiveQuery: { render: (query) => `**Effective Query:** ${markdownCodeSpan(query)}` },
    queryTranslation: {
      render: (translation = '') => `**PubMed Searched:** ${markdownCodeSpan(translation)}`,
    },
    appliedFilters: {
      render: (filters) => {
        const lines: string[] = [];
        if (filters.dateRange) {
          lines.push(
            `- **Date range:** ${filters.dateRange.minDate} – ${filters.dateRange.maxDate} (${filters.dateRange.dateType})`,
          );
        }
        if (filters.publicationTypes?.length) {
          lines.push(
            `- **Publication types:** ${filters.publicationTypes.map(markdownCodeSpan).join(', ')}`,
          );
        }
        if (filters.author) lines.push(`- **Author:** ${markdownCodeSpan(filters.author)}`);
        if (filters.journal) lines.push(`- **Journal:** ${markdownCodeSpan(filters.journal)}`);
        if (filters.meshTerms?.length) {
          lines.push(`- **MeSH terms:** ${filters.meshTerms.map(markdownCodeSpan).join(', ')}`);
        }
        if (filters.language) lines.push(`- **Language:** ${markdownCodeSpan(filters.language)}`);
        if (filters.hasAbstract) lines.push('- **Has abstract:** yes');
        if (filters.freeFullText) lines.push('- **Free full text:** yes');
        if (filters.species) lines.push(`- **Species:** ${filters.species}`);
        return lines.length > 0
          ? `**Applied Filters:**\n${lines.join('\n')}`
          : '**Applied Filters:** none';
      },
    },
  },

  async handler(input, ctx) {
    const deadline = startCallDeadline();
    ctx.log.info('Executing pubmed_search', { query: input.query });
    const ncbi = getNcbiService();

    // An omitted or exactly-empty `query` is no query — a form client sends an
    // empty string for a field left untouched — and the search runs on its
    // filter clauses alone, once a subject filter is known to carry a term
    // (below). (#245)
    const query = input.query || undefined;

    if (query !== undefined && !(await carriesSearchTerm(ordinaryLetters(query)))) {
      throw ctx.fail('blank_query', BLANK_QUERY_MESSAGE);
    }

    const { dateRange } = input;
    const minDate = dateRange?.minDate.trim() ?? '';
    const maxDate = dateRange?.maxDate.trim() ?? '';
    const dateProblem = dateRangeProblem(minDate, maxDate);
    if (dateProblem) {
      throw ctx.fail('invalid_date_range', dateProblem.message, { fields: dateProblem.fields });
    }

    // Every filter is checked before any clause is built, so a blank one fails
    // the call instead of reaching PubMed as an empty field clause
    // (`asthma AND    [Author]`). (#176)
    const blankFilters: string[] = [];
    const typeValues = await quotedValues(input.publicationTypes, 'publicationTypes', blankFilters);
    const author = await filterValue(
      input.author && withoutNameMarks(input.author),
      'author',
      blankFilters,
    );
    const journalValue = await quotedValue(input.journal, 'journal', blankFilters);
    const meshValues = await quotedValues(input.meshTerms, 'meshTerms', blankFilters);
    const language = await filterValue(input.language, 'language', blankFilters);
    const publicationTypes = sentValues(typeValues);
    const journal = journalValue?.value;
    const meshTerms = sentValues(meshValues);
    if (blankFilters.length > 0) {
      throw ctx.fail(
        'blank_filter',
        `${quoteClauses(blankFilters)} ${blankFilters.length === 1 ? 'holds' : 'hold'} no letter or digit: only markup, whitespace, invisible characters, or marks such as parentheses, brackets, and double quotes. The field clause would carry no term.`,
        { fields: blankFilters },
      );
    }

    // `dateRange`, `language`, `species`, `hasAbstract`, and `freeFullText`
    // narrow a search without saying what it is for, so with no query one of
    // the subject filters has to. A deliberate whole-database slice says so
    // with `all[sb]`. (#245)
    if (query === undefined && !author && !journal && !meshTerms && !publicationTypes) {
      throw ctx.fail(
        'no_search_term',
        'No search term: no `query` was given and no subject filter (`author`, `journal`, `meshTerms`, or `publicationTypes`) carries a term. `dateRange`, `language`, `species`, `hasAbstract`, and `freeFullText` narrow a search but do not say what it is for.',
      );
    }

    // PubMed drops a NOT with nothing before it and returns the records it
    // should exclude, so such a filter fails instead of reversing. (#363)
    const authorFilter = author ? booleanFilterClause(author, 'Author') : undefined;
    const languageFilter = language ? booleanFilterClause(language, 'Language') : undefined;
    if (authorFilter?.kind === 'negated' || languageFilter?.kind === 'negated') {
      const fields = [
        ...(authorFilter?.kind === 'negated' ? ['author'] : []),
        ...(languageFilter?.kind === 'negated' ? ['language'] : []),
      ];
      throw ctx.fail(
        'negated_filter',
        `${quoteClauses(fields)} ${fields.length === 1 ? 'has' : 'each have'} a NOT with no name right before it, where PubMed does not apply it. Put the exclusion in \`query\` instead.`,
        { fields },
      );
    }

    const { names: authorNames, clauses: authorClauses } =
      authorFilter?.kind === 'clause' ? authorFilter : { names: [], clauses: [] };
    /** The author filter's clause with each of `unlisted` in double quotes. (#388) */
    const authorClauseWith = (unlisted: readonly string[]) => {
      const filter = author && booleanFilterClause(author, 'Author', new Set(unlisted));
      return filter && filter.kind === 'clause' ? filter.clause : undefined;
    };

    // PubMed drops letters it does not read and runs what the clause still holds: the
    // field tag with the operator before it (`cancer AND 王[Author]` runs as
    // `cancer AND AND[Author]`), an initial, or no clause at all. A value left with
    // nothing to search fails the call, each one named. (#377)
    const refusedNames = (path: string, filter: BooleanFilter | undefined) =>
      filter?.kind === 'unsearchable' ? [{ path, values: filter.names }] : [];
    const refusedPhrases = (tag: string, list: readonly QuotedValue[]) =>
      list
        .filter(({ value }) => isUnsearchablePhrase(value, tag))
        .map(({ path, value }) => ({ path, values: [value.trim()] }));
    const unsearchable = [
      ...refusedNames('author', authorFilter),
      ...refusedPhrases('Journal', journalValue ? [journalValue] : []),
      ...refusedPhrases('MeSH Terms', meshValues),
      ...refusedPhrases('Publication Type', typeValues),
      ...refusedNames('language', languageFilter),
    ];
    if (unsearchable.length > 0) {
      const named = unsearchable.map(
        ({ path, values }) => `${quoteClauses(values)} in \`${path}\``,
      );
      throw ctx.fail(
        'non_latin_filter',
        `PubMed cannot search for ${named.join(', ')}. It reads these filters in Latin letters only, and dropping the other letters leaves nothing to search for, or only initials.`,
        { fields: unsearchable.map(({ path }) => path) },
      );
    }

    // The term's clauses, joined by AND: the query, then one per active filter.
    // ESearch receives the query as written, but for its formatting tags, letters in another
    // style, and how a mu is spelled (`_micro-sign.ts`); the
    // sanitized copy above only decided whether it carries a term. Sending the
    // sanitizer's output HTML-encoded `&`, `<`, and `>` and deleted text after a
    // `<` (`R&D` → `R&amp;D`, `smith<j` → `smith`), so PubMed ran a different
    // query than the caller wrote. (#260) The author, journal, and MeSH clauses sit
    // between these two lists, since a search can run again with other names in them.
    const spelled = query === undefined ? undefined : spellQuery(withoutFormattingTags(query));
    const clausesBefore: string[] = [];
    const clausesAfter: string[] = [];

    // Build filters — capture normalized values for both query construction and appliedFilters
    let normalizedDateRange:
      | { minDate: string; maxDate: string; dateType: 'pdat' | 'mdat' | 'edat' }
      | undefined;
    if (dateRange && minDate && maxDate) {
      normalizedDateRange = {
        minDate: minDate.replace(/[-.]/g, '/'),
        maxDate: maxDate.replace(/[-.]/g, '/'),
        dateType: dateRange.dateType,
      };
      clausesBefore.push(
        `(${normalizedDateRange.minDate}[${normalizedDateRange.dateType}] : ${normalizedDateRange.maxDate}[${normalizedDateRange.dateType}])`,
      );
    }
    // Both bounds are required for the filter to apply, so one filled bound is a
    // dropped date range the caller gets no other signal about.
    const partialDateBound =
      minDate && !maxDate
        ? ({ name: 'minDate', value: minDate } as const)
        : maxDate && !minDate
          ? ({ name: 'maxDate', value: maxDate } as const)
          : undefined;

    if (publicationTypes) {
      clausesBefore.push(
        `(${publicationTypes.map((pt) => quotedFilterClause(pt, 'Publication Type')).join(' OR ')})`,
      );
    }
    if (languageFilter?.kind === 'clause') clausesAfter.push(languageFilter.clause);
    if (input.hasAbstract) clausesAfter.push('hasabstract[text word]');
    if (input.freeFullText) clausesAfter.push('free full text[filter]');
    if (input.species) clausesAfter.push(SPECIES_CLAUSES[input.species]);

    /** The whole term with these author, journal, and MeSH clauses in it. */
    const termWith = (names: NamedFilters) =>
      [
        ...(names.query ? [names.query] : []),
        ...clausesBefore,
        ...(names.authorClause ? [names.authorClause] : []),
        ...(names.journal ? [quotedFilterClause(names.journal, 'Journal')] : []),
        ...(names.meshTerms
          ? [`(${names.meshTerms.map((t) => quotedFilterClause(t, 'MeSH Terms')).join(' AND ')})`]
          : []),
        ...clausesAfter,
      ].join(' AND ');

    // Past its per-call cap `maxResults` is served at the cap, with a notice,
    // rather than rejected. The framework's argument repair never changes a
    // too-large value, so the clamp lives here, ahead of every upstream
    // request. (#232)
    const maxResults = Math.min(input.maxResults, MAX_RESULTS_CAP);
    const { summaryCount } = input;

    const search = async (names: NamedFilters, within: CallDeadline): Promise<SearchRun> => {
      const term = termWith(names);
      const result = await ncbi.eSearch(
        {
          db: 'pubmed',
          term,
          retmax: maxResults,
          retstart: input.offset,
          sort: ESEARCH_SORT_KEYS[input.sort],
          usehistory: summaryCount > 0 ? 'y' : undefined,
        },
        { signal: ctx.signal, deadline: within },
      );
      return { names, term, result, mapped: [], authors: undefined };
    };

    /** One search that only says how PubMed reads `term`, under a share of the time left. */
    const lookUp = (term: string) =>
      ncbi.eSearch(
        { db: 'pubmed', term, retmax: 0 },
        { signal: ctx.signal, deadline: shareDeadline(deadline) },
      );

    /**
     * What `request` gives, or nothing when NCBI fails it, which costs only the change of
     * names it was for. A caller cancellation, or a failure that is no upstream one,
     * still ends the call.
     */
    const orNothing = async <T>(request: Promise<T>): Promise<T | undefined> => {
      try {
        return await request;
      } catch (error: unknown) {
        if (ctx.signal.aborted || !(error instanceof McpError)) throw error;
        ctx.log.warning('Name mapping failed; returning the search as first run', {
          code: error.code,
          reason: error.data?.reason,
        });
        return;
      }
    };

    /** Fails the call when PubMed read the `Not` that opens an author's name as a word. (#363) */
    const refuseMisread = (result: ESearchResult) => {
      const misread = authorReadAsExclusion(authorNames, result);
      if (misread === undefined) return;
      throw ctx.fail(
        'negated_filter',
        `PubMed did not read ${markdownCodeSpan(misread)} as one name: it searched for the word "Not" and the rest of the name apart. To exclude an author, put the NOT in \`query\`. For the surname Not, give initials, such as \`Not R\`; for an organization, search \`query\` for \`"name"[cn]\`.`,
        { fields: ['author'] },
      );
    };

    /**
     * `first`, run once more when a name in it has to change:
     * - A journal or MeSH term it reported unmatched, to PubMed's own name for it, when
     *   every such one has a single name. The search as first run stands when NCBI fails
     *   a request for that. (#371)
     * - An author whose initials alone PubMed searched, to the name in double quotes,
     *   which it never splits. The first search holds other authors' articles then, so a
     *   failure of the second is the call's. (#388)
     *
     * The trigger is ESearch's report, never an empty page, so every `offset` of a call
     * searches the same term. A term ESearch sent back unread says nothing of its
     * authors, so before anything is returned on it they are looked up alone, joined by
     * OR, where each name is read whatever becomes of the others. When NCBI fails that,
     * the search as first run stands, its author names reported as unread.
     */
    const searchKnownNames = async (first: SearchRun): Promise<SearchRun> => {
      const unmatched = unmatchedTerms(
        [
          ...(journal ? [{ field: 'Journal' as const, value: journal }] : []),
          ...(meshTerms ?? []).map((value) => ({ field: 'MeSH Terms' as const, value })),
        ],
        first.result,
      );
      const lookup =
        unmatched.length > 0 ? await orNothing(lookUp(mappingQuery(unmatched))) : undefined;
      let mapped = lookup && mappedTerms(unmatched, lookup);

      let report = authorNames.some(canSplit)
        ? nameReport(first.result, first.term, query)
        : undefined;
      const holdsArticles = first.result.count > 0;
      if (report?.sentBack && (holdsArticles || mapped)) {
        const alone = authorClauses.join(' OR ');
        const answer = await orNothing(lookUp(alone));
        if (answer) {
          refuseMisread(answer);
          report = nameReport(answer, alone);
        } else if (holdsArticles) {
          const unread = authorNames.filter(canSplit);
          return { ...first, authors: { missing: [], split: [], unread, whole: authorNames } };
        } else {
          mapped = undefined;
        }
      }
      const authors = report && readAuthorNames(authorNames, report);
      const missing = authors?.missing ?? [];
      const unlisted = missing.length > 0;
      if (!mapped && !unlisted) return { ...first, authors };

      const rerun = search(
        {
          authorClause: authorClauseWith(missing),
          journal: mapped && journal ? mappedName(mapped, 'Journal')(journal) : journal,
          meshTerms: mapped ? meshTerms?.map(mappedName(mapped, 'MeSH Terms')) : meshTerms,
          query: first.names.query,
        },
        unlisted ? deadline : shareDeadline(deadline),
      );
      const ran = await (unlisted ? rerun : orNothing(rerun));
      return { ...(ran ?? first), authors, mapped: (ran && mapped) ?? [] };
    };

    const { result: first, sent } = await runSpelled(spelled ?? { text: '' }, (text) =>
      search(
        { authorClause: authorClauseWith([]), journal, meshTerms, query: text || undefined },
        deadline,
      ),
    );
    refuseMisread(first.result);
    const {
      authors,
      names,
      term: effectiveQuery,
      result: esResult,
      mapped,
    } = await searchKnownNames(first);

    const pmids = esResult.idList;
    let summaries: SummaryRow[] = [];

    if (summaryCount > 0 && pmids.length > 0) {
      const eSummaryParams: Record<string, string | number | undefined> = {
        db: 'pubmed',
        version: '2.0',
        retmode: 'xml',
      };
      if (esResult.webEnv && esResult.queryKey) {
        eSummaryParams.WebEnv = esResult.webEnv;
        eSummaryParams.query_key = esResult.queryKey;
        eSummaryParams.retmax = Math.min(summaryCount, pmids.length);
        eSummaryParams.retstart = input.offset;
      } else {
        eSummaryParams.id = pmids.slice(0, summaryCount).join(',');
      }

      const eSummaryResult = await ncbi.eSummary(eSummaryParams, {
        signal: ctx.signal,
        deadline,
      });
      if (eSummaryResult) {
        summaries = (await extractBriefSummaries(eSummaryResult)).map(summaryRow);
      }
    }

    const searchUrl = `https://pubmed.ncbi.nlm.nih.gov/?term=${encodeURIComponent(effectiveQuery)}`;
    const appliedFilters = {
      ...(normalizedDateRange && { dateRange: normalizedDateRange }),
      ...(publicationTypes && { publicationTypes }),
      ...(author && { author }),
      ...(names.journal && { journal: names.journal }),
      ...(names.meshTerms && { meshTerms: names.meshTerms }),
      ...(language && { language }),
      ...(input.hasAbstract && { hasAbstract: true }),
      ...(input.freeFullText && { freeFullText: true }),
      ...(input.species && { species: input.species }),
    };
    ctx.log.info('pubmed_search completed', {
      totalCount: esResult.count,
      pmidCount: pmids.length,
    });

    const notice = buildNotice({
      totalCount: esResult.count,
      pmidCount: pmids.length,
      offset: input.offset,
      hasFilters: Object.keys(appliedFilters).length > 0,
      maxResults: input.maxResults,
      mapped,
      ...(partialDateBound && { partialDateBound }),
      result: esResult,
      ...(sent.notice && { spelling: sent.notice }),
      searched: {
        query: names.query,
        filters: [
          author,
          journal,
          language,
          ...(meshTerms ?? []),
          ...(publicationTypes ?? []),
        ].filter((value) => value !== undefined),
        languages: languageFilter?.names ?? [],
        ...(authors && { authors }),
        showsTranslation: true,
      },
    });

    // The translation of the search whose results these are: the rerun's when a name
    // was mapped, never the lookup's. Blank when PubMed dropped the whole query. (#383)
    const { queryTranslation } = esResult;
    // The trailer keeps this order.
    ctx.enrich({ effectiveQuery, ...(queryTranslation && { queryTranslation }), appliedFilters });
    if (notice) ctx.enrich.notice(notice);

    return {
      query: query ?? '',
      offset: input.offset,
      pmids,
      summaries,
      searchUrl,
      totalCount: esResult.count,
    };
  },

  format: (result) => {
    const lines = [
      `## PubMed Search Results`,
      // A code span, so the caller's query reads exactly as sent — wildcards,
      // field tags and all — raw and rendered. (#255) A filter-only search
      // says so rather than printing an empty Query line. (#245)
      result.query
        ? `**Query:** ${markdownCodeSpan(result.query)}`
        : '**Query:** none — the search ran on the filters alone',
      `**Returned:** ${result.pmids.length} of ${result.totalCount} | **Offset:** ${result.offset}`,
      // An autolink, so no character of the encoded query is read as Markdown
      // and none is backslash-escaped. (#263)
      `**Search URL:** <${result.searchUrl}>`,
    ];
    if (result.pmids.length > 0) lines.push(`\n**PMIDs:** ${result.pmids.join(', ')}`);
    if (result.summaries?.length) {
      if (result.summaries.length < result.pmids.length) {
        const shown = `Summaries shown for top ${result.summaries.length} of ${result.pmids.length} PMIDs`;
        lines.push(
          // At the cap there is no knob left to raise, so point at the tool that
          // can read the rest instead of at `summaryCount`.
          result.summaries.length >= SUMMARY_COUNT_MAX
            ? `\n> ${shown} — \`summaryCount\` is at its maximum (${SUMMARY_COUNT_MAX}). Fetch the remaining ${result.pmids.length - result.summaries.length} with \`pubmed_fetch_articles\` (up to ${FETCH_ARTICLES_MAX_PMIDS} PMIDs per call) using the PMIDs above.`
            : `\n> ${shown}. Increase \`summaryCount\` (max ${SUMMARY_COUNT_MAX}) to fetch more.`,
        );
      }
      lines.push('\n### Summaries');
      for (const s of result.summaries) {
        // Render-time only — `structuredContent.summaries[].title` keeps the
        // plain-text value the eSummary parser produced. (#102)
        lines.push(`\n#### ${escapeMarkdownInline(s.title ?? s.pmid)}`);
        // A retraction or correction qualifies everything below it, so it
        // leads; the blank line after the list keeps the fields from reading as
        // lines of its last entry. (#338)
        if (s.notices?.length) lines.push('', ...noticeLines(s.notices), '');
        lines.push(`**PMID:** ${s.pmid}`);
        // Every eSummary string below is escaped the same way (#255), with the
        // paragraph escape: these lines form one paragraph, where a lone
        // delimiter in one value pairs with one in another. (#261)
        if (s.authors) lines.push(`**Authors:** ${escapeMarkdownInParagraph(s.authors)}`);
        if (s.editors?.length) {
          lines.push(`**Editors:** ${escapeMarkdownInParagraph(s.editors.join(', '))}`);
        }
        if (s.source) lines.push(`**Source:** ${escapeMarkdownInParagraph(s.source)}`);
        // A Bookshelf record has no journal, so its venue takes the Source
        // slot rather than leaving the summary without one. (#114)
        if (s.bookTitle || s.publisherName) {
          const book = [s.bookTitle, s.publisherName]
            .filter((part): part is string => !!part)
            .map(escapeMarkdownInParagraph)
            .join(' — ');
          lines.push(`**Book:** ${book}`);
        }
        // `citation` is every ordinary journal article; the line earns its
        // place only when it flags a Bookshelf chapter or book. (#146)
        if (s.docType && s.docType !== 'citation') {
          lines.push(`**Doc Type:** ${escapeMarkdownInParagraph(s.docType)}`);
        }
        // Every code, in the line form `pubmed_fetch_articles` uses. (#309)
        if (s.languages?.length) {
          lines.push(`**Language:** ${escapeMarkdownInParagraph(s.languages.join(', '))}`);
        }
        if (s.pubDate) lines.push(`**Published:** ${escapeMarkdownInParagraph(s.pubDate)}`);
        if (s.epubDate) lines.push(`**Epub:** ${escapeMarkdownInParagraph(s.epubDate)}`);
        if (s.doi) lines.push(`**DOI:** ${escapeMarkdownInParagraph(s.doi)}`);
        if (s.pmcId) lines.push(`**PMCID:** ${s.pmcId}`);
        lines.push(`**PubMed:** ${markdownAutolink(s.pubmedUrl)}`);
        if (s.pmcUrl) lines.push(`**PMC:** ${markdownAutolink(s.pmcUrl)}`);
      }
    }
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
