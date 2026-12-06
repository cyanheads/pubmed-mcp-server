/**
 * @fileoverview PubMed search tool. Searches PubMed with full query syntax,
 * field-specific filters, date ranges, pagination, and optional brief summaries.
 * The query and each filter value are sent as written, attribute-less inline
 * formatting tags (`<i>`, `<b>`) and their closers aside; a sanitized copy
 * only decides whether a value carries a term. A query with no search term — blank, invisible characters only, markup
 * only, a bare field tag, or empty parentheses — is rejected before NCBI is
 * called, as is a filter value with no term once sanitized (`"   "`, `"()"`), a
 * `dateRange` bound that is no real calendar date, and a range whose `minDate`
 * falls after its `maxDate`. An omitted or exactly-empty `query` is no query:
 * the search runs on its filter clauses alone, and is rejected unless
 * `author`, `journal`, `meshTerms`, or `publicationTypes` carries a term.
 * `maxResults` and `summaryCount` past their per-call cap are served at the
 * cap with a notice. `limit`, `retmax`, `num_results`, and `pageSize`
 * are accepted as aliases for `maxResults`, `term` and `queryTerm` for `query`,
 * `retstart` for `offset`, and `sortBy` for `sort`. The total match count rides
 * in `output` so `format()` can state it in the header beside the returned
 * count. A summary is the brief-summary row `pubmed_find_related` returns too
 * (`_summary-row.ts`), and its `docType` is rendered only when it marks
 * something other than an ordinary journal article (`citation`). A summary
 * carrying linked retraction or correction notices opens on them, under its
 * heading.
 * @module src/mcp-server/tools/definitions/search-articles.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { sanitization } from '@cyanheads/mcp-ts-core/utils';
import { startCallDeadline } from '@/services/call-deadline.js';
import { NCBI_SERVICE_ERRORS, QUERY_INPUT_ERRORS } from '@/services/error-contracts.js';
import {
  clauseFieldGroup,
  clauseProximity,
  type FieldTagGroup,
  fieldTagKind,
  quotedPhraseText,
} from '@/services/ncbi/field-tags.js';
import { getNcbiService } from '@/services/ncbi/ncbi-service.js';
import { extractBriefSummaries } from '@/services/ncbi/parsing/esummary-parser.js';
import { decodeHtmlEntities } from '@/services/ncbi/parsing/text-helpers.js';
import type { ESearchErrorList, ESearchWarningList } from '@/services/ncbi/types.js';
import {
  conceptMeta,
  EDAM_DATABASE_SEARCH,
  EDAM_PUBMED_ID,
  SCHEMA_SEARCH_ACTION,
} from './_concepts.js';
import { noticeLines } from './_notices.js';
import { pageSizeCeiling, pageSizeClampNotice } from './_page-size.js';
import { type SummaryRow, summaryRow, summaryRowSchema } from './_summary-row.js';
import {
  escapeMarkdownInline,
  escapeMarkdownInParagraph,
  markdownAutolink,
  markdownCodeSpan,
} from './_text.js';
import { hasVisibleText } from './_visible-text.js';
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

/**
 * PubMed query syntax a filter value can hold without holding a term:
 * grouping parentheses, field-tag brackets, and phrase quotes.
 */
const FILTER_SYNTAX = /[()[\]"]/g;

/**
 * An inline formatting tag — `<i>`, `<b>`, `<em>`, `<strong>`, or `<u>` — in
 * any case: a closer with no attributes (group 1 holds its `/`), or an opener
 * with or without attributes (group 3 holds them); group 2 is the name. A
 * title pasted with its italics carries the attribute-less form, and PubMed
 * searches it as text: `<i>Staphylococcus aureus</i>[tiab]` matches 3 records
 * as written and 152,258 without the tags. (#260)
 */
const FORMATTING_TAG = /<(\/(?=(?:b|em|i|strong|u)>))?(b|em|i|strong|u)(\s[^<>]*)?>/gi;

/**
 * `text` as it is sent to ESearch: each {@link FORMATTING_TAG} opener with no
 * attributes is removed along with the closer that pairs with it, an opener
 * with attributes and its closer are kept, and a closer with no open tag of its
 * name is removed. Pairing runs per tag name, innermost first, so
 * `<i class="a"><i>x</i></i>` is sent as `<i class="a">x</i>`. Every other
 * character — `<`, `>`, and `&` included — is kept as written, so `R&D`,
 * `c.1A>G`, and `"p<0.05"` reach PubMed as the caller typed them.
 * `URLSearchParams` encodes the term once as a single parameter, so nothing in
 * it can add or override another. One pass, linear in `text`. (#260)
 *
 * @internal exported for direct unit tests
 */
export function withoutFormattingTags(text: string): string {
  /** Per lower-cased tag name, whether each still-open opener is kept. */
  const open = new Map<string, boolean[]>();
  return text.replace(
    FORMATTING_TAG,
    (tag, slash: string | undefined, tagName: string, attributes: string | undefined) => {
      const name = tagName.toLowerCase();
      if (slash) return open.get(name)?.pop() ? tag : '';
      const kept = attributes !== undefined;
      const stack = open.get(name);
      if (stack) stack.push(kept);
      else open.set(name, [kept]);
      return kept ? tag : '';
    },
  );
}

/**
 * One filter value as it is sent, recording `path` in `blank` instead when its
 * sanitized copy holds no term once {@link FILTER_SYNTAX} is disregarded
 * (`"   "`, `"<b></b>"`, `"&#8203;"`, `"()"`): sent as written, it would put a
 * field clause with no term in the query PubMed runs, and PubMed answers
 * `asthma AND ()[Author]` with every `asthma` match (#176). A value that passes
 * is returned as written, syntax characters included, with only its formatting
 * tags removed ({@link withoutFormattingTags}); the sanitized copy decides
 * blankness and nothing else (#260). An exactly-empty string sets no filter —
 * form clients send one for a field left untouched (#14) — so it returns
 * `undefined`, like an omitted field.
 */
async function filterValue(
  value: string | undefined,
  path: string,
  blank: string[],
): Promise<string | undefined> {
  if (!value) return;
  const sanitized = await sanitization.sanitizeString(value, { context: 'text' });
  if (hasVisibleText(sanitized.replace(FILTER_SYNTAX, ''))) return withoutFormattingTags(value);
  blank.push(path);
  return;
}

/**
 * {@link filterValue} for each list element, naming a blank one by its
 * index in the framework's dotted path style (`meshTerms.1`) and dropping an
 * empty one. `undefined` when no element is left to filter on.
 */
async function filterValues(
  values: string[] | undefined,
  path: string,
  blank: string[],
): Promise<string[] | undefined> {
  const kept: string[] = [];
  for (const [index, value] of (values ?? []).entries()) {
    const sent = await filterValue(value, `${path}.${index}`, blank);
    if (sent !== undefined) kept.push(sent);
  }
  return kept.length > 0 ? kept : undefined;
}

/**
 * NCBI's eSearch serves `retstart` up to 9998 for PubMed and fails the whole
 * request above it, so the ceiling is enforced at the edge where the caller can
 * still act on it. The limit is db-specific — it does not apply to db=mesh.
 */
const OFFSET_MAX = 9998;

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

/**
 * The query with every parenthesis and every bracketed PubMed field tag removed
 * — what the blank-term check tests. PubMed searches the content of any other
 * bracket as text (`[18F]`), so only a field tag ({@link fieldTagKind}),
 * whatever its search modifier (`[mh:noexp]`), or a bracket with no visible
 * text counts as carrying no term.
 */
function withoutTermlessMarkup(query: string): string {
  return query
    .replace(/\[([^\]]*)\]/g, (bracket, content: string) =>
      !hasVisibleText(content) || fieldTagKind(content) !== undefined ? '' : bracket,
    )
    .replace(/[()]/g, '');
}

/** Per-call cap on PMIDs returned; a larger `maxResults` is served at it. (#232) */
const MAX_RESULTS_CAP = 1000;

/** Per-call cap on brief summaries fetched; shared by the schema, the clamp, and the format() cap message. */
const SUMMARY_COUNT_MAX = 50;

/**
 * Renders a diagnostic list as comma-separated code spans, each fenced past any
 * backtick run in its clause so it reads back whole. (#263)
 */
function quoteClauses(clauses: string[]): string {
  return clauses.map(markdownCodeSpan).join(', ');
}

/**
 * The advice for a clause PubMed matched nothing for, by the
 * {@link FieldTagGroup} of its field, `unknown` for an untagged phrase, whose
 * field cannot be told, or `proximity` for a clause carrying a proximity
 * modifier (`:~N`), whatever its field. MeSH vocabulary resolves through
 * `pubmed_lookup_mesh`; a journal or a language does not. (#294, #325)
 */
const UNMATCHED_CLAUSE_ADVICE = {
  mesh: 'Resolve the term with pubmed_lookup_mesh and search the `searchTerm` it returns: a supplementary concept, as many drugs are, searches as `"Name"[nm]`, not as a MeSH heading.',
  journal:
    'A journal matches by its NLM title abbreviation, such as `N Engl J Med`, or its ISSN; a full title matches only as NLM records it.',
  language:
    'A language matches by its English name or three-letter NLM code, such as `english` or `eng`; a two-letter code such as `en` matches nothing.',
  other: 'Check the spelling.',
  unknown:
    'Check the spelling, or resolve the term with pubmed_lookup_mesh before filtering on it.',
  proximity:
    'Proximity searching (`:~N`) works only in `[ti]`, `[tiab]`, and `[ad]`, on two or more words with no wildcard (`*`).',
} as const satisfies Record<FieldTagGroup | 'unknown' | 'proximity', string>;

/** Added to the MeSH advice when an unmatched clause pairs a heading with a qualifier. */
const QUALIFIER_ADVICE =
  'For a `Heading/qualifier` clause, take the qualifier from the `subheadings` pubmed_lookup_mesh lists for the heading under `includeDetails`.';

/**
 * Added to the advice for a tagged phrase that matched nothing in a field with
 * proximity search, before the search itself: `QuotedPhraseNotFound` means the
 * phrase is not in PubMed's phrase index, though its words may stand next to
 * each other in a record. (#325)
 */
const PHRASE_INDEX_ADVICE =
  'PubMed looks a quoted phrase up in its phrase index, which does not hold every phrase its records contain.';

/**
 * The sentence offering the `:~0` proximity search for each phrase that takes
 * one ({@link clauseProximity}), with `:~3` as the wider form: the words next
 * to each other in any order, NLM's substitute for a phrase outside its phrase
 * index. (#325)
 */
function proximitySearchAdvice(queries: string[]): string {
  const finds = queries.length === 1 ? 'finds the words' : "find each phrase's words";
  return `${quoteClauses(queries)} ${finds} next to each other in any order, and \`:~3\` in place of \`:~0\` allows up to three words between them.`;
}

/** The `:~0` proximity searches the clauses take, in their order. */
function proximitySearches(clauses: string[]): string[] {
  return clauses.flatMap((clause) => {
    const proximity = clauseProximity(clause);
    return proximity?.kind === 'search' ? [proximity.query] : [];
  });
}

/**
 * One sentence per field among the clauses PubMed matched nothing for, in the
 * order ESearch reports them, naming the clauses and giving that field's
 * advice. The field is read from ESearch's own report of each clause
 * ({@link clauseFieldGroup}), never from the caller's text: a quoted clause
 * keeps its tag, while an unquoted one comes back bare and trimmed, so a bare
 * phrase that is the `language` sent is the language filter's and any other is
 * `unknown`. A clause carrying a proximity modifier is advised on where
 * proximity searching works instead of by its field, and a tagged phrase in a
 * field with proximity search gains the `:~0` search for its words. An
 * untagged phrase never does: ESearch keeps one whole only when none of its
 * words matched a term. Linear in the clauses.
 */
function unmatchedClauseNotices(clauses: string[], language: string | undefined): string[] {
  const sentLanguage = language?.trim();
  const byField = Map.groupBy(clauses, (clause) =>
    clauseProximity(clause)?.kind === 'modifier'
      ? 'proximity'
      : (clauseFieldGroup(clause) ?? (clause === sentLanguage ? 'language' : 'unknown')),
  );
  return [...byField].map(([field, fieldClauses]) => {
    const advice =
      field === 'mesh' && fieldClauses.some((clause) => clause.includes('/'))
        ? `${UNMATCHED_CLAUSE_ADVICE.mesh} ${QUALIFIER_ADVICE}`
        : UNMATCHED_CLAUSE_ADVICE[field];
    const subject = fieldClauses.length === 1 ? 'that clause' : 'those clauses';
    const sentence = `PubMed matched nothing for ${quoteClauses(fieldClauses)}, so ${subject} contributed no results. ${advice}`;
    const searches = field === 'other' ? proximitySearches(fieldClauses) : [];
    return searches.length > 0
      ? `${sentence} ${PHRASE_INDEX_ADVICE} ${proximitySearchAdvice(searches)}`
      : sentence;
  });
}

/**
 * The terms an ESearch `QueryTranslation` quotes, lowercased and trimmed — each
 * run of text between a double quote and the one that closes it, so
 * `terms.has(term)` answers whether `"term"` appears in it — and the words those
 * terms hold. ESearch keeps a phrase it could not search padded as typed
 * (`" zzqxw yyqzv"`) but lists it trimmed in `QuotedPhraseNotFound`, so the
 * terms are trimmed to match. ESearch writes a word it mapped alone as a term of
 * its own (`"dapagliflozin"[All Fields]`), but a word it mapped as part of a
 * longer unit only inside that unit's terms (`"b cell"[All Fields]`, `"vitamin
 * d"[MeSH Terms]`). One pass, linear in `queryTranslation`.
 */
function quotedTerms(queryTranslation: string): {
  terms: ReadonlySet<string>;
  words: ReadonlySet<string>;
} {
  const terms = new Set<string>();
  const words = new Set<string>();
  queryTranslation
    .toLowerCase()
    .split('"')
    .forEach((run, index) => {
      if (index % 2 === 0) return;
      terms.add(run.trim());
      for (const word of run.split(' ')) if (word !== '') words.add(word);
    });
  return { terms, words };
}

/** A run of characters ESearch writes as a space in a term: anything but a letter, a digit, or `*`. */
const TERM_PUNCTUATION = /[^\p{L}\p{N}*]+/gu;

/**
 * A word of a quoted phrase as ESearch writes it in a `QueryTranslation` term:
 * lowercased, each run of punctuation a space (`crohn's` as `crohn s`,
 * `sglt-2` as `sglt 2`), a wildcard kept (`mortalit*`). Linear in `word`.
 */
function eSearchSpelling(word: string): string {
  return word.toLowerCase().replace(TERM_PUNCTUATION, ' ').trim();
}

/** A character that ends a word of an unquoted term in a `QueryTranslation`. */
const TERM_DELIMITERS = new Set(' ,()[]"');

/**
 * The author and investigator terms an ESearch `QueryTranslation` holds
 * unquoted (`smith, jd[Author]`), each as its words: split at spaces and
 * commas, lowercased, and kept once per word order. ESearch writes a quoted
 * phrase it mapped to an author or investigator this way, never quoted, and
 * uppercases its operators. A term's text runs to its tag from the start, a
 * parenthesis, an operator (`AND`, `OR`, `NOT`), or the previous tag, and a
 * term holding a quoted run is not unquoted. Only the tags ESearch writes,
 * `[Author]` and `[Investigator]`, count; any other (`[Author - First]`, `[Date
 * - Publication]`, `[All Fields]`, a caller's `[au]` in a translation ESearch
 * kept as sent) and the text inside a tag's brackets never supply a term. One
 * pass, linear in `queryTranslation`: an unclosed `[` or `"` runs to its end.
 * (#335)
 */
function authorTerms(queryTranslation: string): string[][] {
  const terms = new Map<string, string[]>();
  /** The current term's words so far, or `undefined` once it holds a quoted run. */
  let words: string[] | undefined = [];
  let wordStart = -1;
  let tagStart = -1;
  let quoted = false;
  for (let i = 0; i < queryTranslation.length; i++) {
    const char = queryTranslation.charAt(i);
    if (quoted) {
      if (char === '"') quoted = false;
      continue;
    }
    if (tagStart >= 0) {
      if (char === ']') {
        const tag = queryTranslation.slice(tagStart, i);
        if ((tag === 'Author' || tag === 'Investigator') && words?.length) {
          terms.set(words.join(' '), words);
        }
        words = [];
        tagStart = -1;
      }
      continue;
    }
    if (!TERM_DELIMITERS.has(char)) {
      if (wordStart < 0) wordStart = i;
      continue;
    }
    if (wordStart >= 0) {
      const word = queryTranslation.slice(wordStart, i);
      wordStart = -1;
      if (word === 'AND' || word === 'OR' || word === 'NOT') words = [];
      else words?.push(word.toLowerCase());
    }
    if (char === '"') {
      quoted = true;
      words = undefined;
    } else if (char === '[') {
      tagStart = i + 1;
    } else if (char !== ' ' && char !== ',') {
      words = [];
    }
  }
  return [...terms.values()];
}

/** Where {@link partitionQuotedPhrases} sorts a phrase. */
type PhraseVerdict = 'searchedAsWords' | 'matchedNothing' | 'undetermined';

/**
 * A check of whether an author or investigator term ({@link authorTerms})
 * holds only words of a phrase, given as its parts in ESearch's spelling:
 * `searchedAsWords` when one does, `matchedNothing` when none does. A term
 * holding a word none of `partsList` holds is dropped; any other is filed under
 * its word the fewest of them hold, so a phrase reads only the terms filed under
 * its own parts and stops at the first that fits. A worst-case input still has
 * no linear index, so the word checks, made in call order, stop at `budget`,
 * proportional to the input: a phrase they leave unsettled while terms remain
 * filed under its parts is `undetermined`, never reported as matching nothing.
 * (#335)
 */
function authorTermCheck(
  partsList: readonly ReadonlySet<string>[],
  queryTranslation: string,
  budget: number,
): (parts: ReadonlySet<string>) => PhraseVerdict {
  const phrasesHolding = new Map<string, number>();
  for (const parts of partsList) {
    for (const part of parts) phrasesHolding.set(part, (phrasesHolding.get(part) ?? 0) + 1);
  }
  const termsByWord = new Map<string, string[][]>();
  for (const term of authorTerms(queryTranslation)) {
    let key = '';
    let fewest = Number.POSITIVE_INFINITY;
    for (const word of term) {
      const holding = phrasesHolding.get(word) ?? 0;
      if (holding < fewest) [key, fewest] = [word, holding];
    }
    if (fewest === 0) continue;
    const filed = termsByWord.get(key);
    if (filed) filed.push(term);
    else termsByWord.set(key, [term]);
  }
  let checks = budget;
  return (parts) => {
    for (const part of parts) {
      for (const term of termsByWord.get(part) ?? []) {
        checks -= term.length;
        if (checks < 0) return 'undetermined';
        if (term.every((word) => parts.has(word))) return 'searchedAsWords';
      }
    }
    return 'matchedNothing';
  };
}

/**
 * The phrases ESearch lists in `QuotedPhraseNotFound` (decoded, as quoted),
 * sorted by what it did with each. PubMed searches an untagged phrase outside
 * its phrase index as separate words, dropping any it cannot map to a term; a
 * phrase none of whose words it could search is kept whole in the
 * `QueryTranslation` and matches nothing, or is dropped from an OR. So an
 * untagged phrase was searched as words when it is absent from the translation
 * while at least one of its words, in ESearch's spelling
 * ({@link eSearchSpelling}), appears in a term quoted there: on its own, or
 * inside a longer unit ESearch mapped it with (`"b cell zzqxw"` runs as `"b
 * lymphocytes"[MeSH Terms] OR … OR "b cell"[All Fields]`). It was also searched
 * as words when an author or investigator term, which ESearch writes unquoted,
 * holds only words of it (`"smith jd zzqxw"` runs as `smith, jd[Author] OR …`):
 * a caller's author clause holding any word outside the phrase never counts.
 * Absence alone is not the test: `"zzqxw yyqzv" OR heart` runs `heart` alone.
 * ESearch never searches a tagged phrase as words, so one listed matched
 * nothing. A phrase whose author terms were not all checked
 * ({@link authorTermCheck}) is `undetermined`, a list present only when it holds
 * one. Each list keeps ESearch's order. Linear in the phrases and the
 * translation: one pass builds its quoted terms and their words, read only once
 * an untagged phrase needs them, each word is one lookup per part, and the
 * author terms are read only for a phrase neither rule above settles. (#325,
 * #335)
 *
 * @internal exported for direct unit tests
 */
export function partitionQuotedPhrases(
  phrases: string[],
  queryTranslation: string,
): { searchedAsWords: string[]; matchedNothing: string[]; undetermined?: string[] } {
  let quoted: ReturnType<typeof quotedTerms> | undefined;
  const sorted: { phrase: string; verdict: PhraseVerdict }[] = phrases.map((phrase) => ({
    phrase,
    verdict: 'matchedNothing',
  }));
  /** Untagged phrases absent from the translation with no word in a quoted term, as parts. */
  const pending: { entry: (typeof sorted)[number]; parts: ReadonlySet<string> }[] = [];
  let pendingLength = 0;
  for (const entry of sorted) {
    const words = quotedPhraseText(entry.phrase);
    if (words === undefined) continue;
    quoted ??= quotedTerms(queryTranslation);
    const { terms, words: termWords } = quoted;
    if (terms.has(words.toLowerCase())) continue;
    const spelled = words
      .split(/\s+/)
      .map(eSearchSpelling)
      .filter((word) => word !== '');
    if (spelled.some((word) => word.split(' ').every((part) => termWords.has(part)))) {
      entry.verdict = 'searchedAsWords';
    } else {
      pending.push({ entry, parts: new Set(spelled.flatMap((word) => word.split(' '))) });
      pendingLength += entry.phrase.length;
    }
  }
  if (pending.length > 0) {
    const check = authorTermCheck(
      pending.map(({ parts }) => parts),
      queryTranslation,
      queryTranslation.length + pendingLength,
    );
    for (const { entry, parts } of pending) entry.verdict = check(parts);
  }
  const lists: Record<PhraseVerdict, string[]> = {
    searchedAsWords: [],
    matchedNothing: [],
    undetermined: [],
  };
  for (const { phrase, verdict } of sorted) lists[verdict].push(phrase);
  const { searchedAsWords, matchedNothing, undetermined } = lists;
  return { searchedAsWords, matchedNothing, ...(undetermined.length > 0 && { undetermined }) };
}

/**
 * The sentence for the quoted phrases PubMed searched as separate words
 * ({@link partitionQuotedPhrases}): its results are not limited to them, with
 * the proximity search for each that takes one. Not a clause that matched
 * nothing, so it leaves the empty-result guidance in place. (#325)
 */
function searchedAsWordsNotice(phrases: string[]): string {
  const one = phrases.length === 1;
  const sentence = `PubMed did not find ${quoteClauses(phrases)} in its phrase index, so it dropped ${one ? 'the' : 'their'} quotes and searched each word it could map to a term on its own; the results are not limited to ${one ? 'that phrase' : 'those phrases'}.`;
  const searches = proximitySearches(phrases);
  return searches.length > 0 ? `${sentence} ${proximitySearchAdvice(searches)}` : sentence;
}

/**
 * The sentence for the quoted phrases left `undetermined`
 * ({@link partitionQuotedPhrases}): outside PubMed's phrase index, as ESearch
 * reports, with neither of the other two claimed. Not a clause that matched
 * nothing, so it leaves the empty-result guidance in place. (#335)
 */
function undeterminedPhrasesNotice(phrases: string[]): string {
  return `PubMed did not find ${quoteClauses(phrases)} in its phrase index; whether it then searched a phrase's words on their own or matched nothing for it was not determined. Search a phrase alone to see how PubMed ran it.`;
}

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
 * - Field tags PubMed did not recognize (results silently unrestricted)
 * - Phrases PubMed matched nothing for, advised by each clause's field (#294),
 *   with a proximity search for a tagged phrase that takes one (#325)
 * - Quoted phrases PubMed searched as separate words, so the results are not
 *   limited to them, with the proximity search to use instead (#325), among
 *   them a phrase it mapped to an author or investigator (#335)
 * - Quoted phrases outside the phrase index whose handling was not determined,
 *   with neither of those claimed (#335)
 * - No matches at all (suggest spell-check / removing filters, #330)
 * - Pagination overshoot (offset ≥ totalCount)
 * - A page reaching PubMed's 9,999-record window with matches left past it,
 *   which no `offset` can page to (#292)
 * - `maxResults` or `summaryCount` past its per-call cap, served at the cap,
 *   with where the rest continues when the page left some out (#232); past
 *   the window, that continuation is the window sentence, stated once
 *
 * The one precedence rule: an unmatched phrase names the exact clause that
 * returned nothing, so it replaces the generic empty-result guidance, which
 * would only guess across every filter the request might have set. A phrase
 * searched as separate words did return its words' matches, so it is not one,
 * and neither is one whose handling was not determined.
 */
function buildNotice(args: {
  totalCount: number;
  pmidCount: number;
  offset: number;
  /** False for a search on the filters alone. */
  hasQuery: boolean;
  hasFilters: boolean;
  /** As requested, before the clamp to {@link MAX_RESULTS_CAP}. */
  maxResults: number;
  /** As requested, before the clamp to {@link SUMMARY_COUNT_MAX}. */
  summaryCount: number;
  /** The `language` filter as sent, which ESearch reports untagged when it matches nothing. */
  language?: string;
  partialDateBound?: { name: 'minDate' | 'maxDate'; value: string };
  /** The query as ESearch ran it, read to tell a phrase it searched as words. */
  queryTranslation: string;
  errorList?: ESearchErrorList;
  warningList?: ESearchWarningList;
}): string | undefined {
  const {
    totalCount,
    pmidCount,
    offset,
    hasQuery,
    hasFilters,
    maxResults,
    summaryCount,
    language,
    partialDateBound,
    queryTranslation,
    errorList,
    warningList,
  } = args;
  const notices: string[] = [];

  if (partialDateBound) {
    const missing = partialDateBound.name === 'minDate' ? 'maxDate' : 'minDate';
    const sentinel = missing === 'maxDate' ? '3000' : '1000';
    notices.push(
      `No date filter was applied: dateRange needs both bounds and only \`${partialDateBound.name}\` ("${partialDateBound.value}") was supplied. Set \`${missing}\` as well — for an open-ended range pass a wide sentinel (e.g. \`${missing}: "${sentinel}"\`).`,
    );
  }

  const ignoredFields = [
    ...(errorList?.FieldNotFound ?? []),
    ...(warningList?.FieldNotFound ?? []),
  ];
  if (ignoredFields.length > 0) {
    notices.push(
      `PubMed did not recognize the field tag(s) ${quoteClauses(ignoredFields)} and searched those terms as free text, so these results are not restricted by that field. Correct the tag or drop it.`,
    );
  }

  // ESearch encodes `&`, `<` and `>` in a QuotedPhraseNotFound phrase twice,
  // where QueryTranslation and FieldNotFound carry them once, so the parser's
  // decode leaves `&amp;` behind. One more single pass quotes the clause as the
  // caller wrote it, and spells it as the translation does; unquoted phrases
  // are split at those characters and never carry one. (#273)
  const { searchedAsWords, matchedNothing, undetermined } = partitionQuotedPhrases(
    (warningList?.QuotedPhraseNotFound ?? []).map(decodeHtmlEntities),
    queryTranslation,
  );
  const unmatchedPhrases = [
    ...(errorList?.PhraseNotFound ?? []),
    ...(warningList?.PhraseNotFound ?? []),
    ...matchedNothing,
  ];
  notices.push(...unmatchedClauseNotices(unmatchedPhrases, language));
  if (searchedAsWords.length > 0) notices.push(searchedAsWordsNotice(searchedAsWords));
  if (undetermined) notices.push(undeterminedPhrasesNotice(undetermined));

  if (totalCount === 0) {
    if (unmatchedPhrases.length === 0) {
      const filterAdvice =
        'removing filters (e.g. dateRange, publicationTypes, meshTerms), broadening dates, or verifying author/journal spelling.';
      notices.push(
        !hasFilters
          ? 'No results matched your query. Try running pubmed_spell_check for a suggested correction or broaden the query.'
          : hasQuery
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
  if (summaryCount > SUMMARY_COUNT_MAX) {
    const unsummarized = pmidCount - SUMMARY_COUNT_MAX;
    notices.push(
      pageSizeClampNotice(
        'summaryCount',
        summaryCount,
        SUMMARY_COUNT_MAX,
        unsummarized > 0
          ? `Summaries cover the first ${SUMMARY_COUNT_MAX} of this page's ${pmidCount} PMIDs; pass the other ${unsummarized} to \`pubmed_fetch_articles\` (up to ${FETCH_ARTICLES_MAX_PMIDS} per call) for theirs.`
          : undefined,
      ),
    );
  }

  return notices.length > 0 ? notices.join(' ') : undefined;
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
    // recovery is replaced: one entry per reason, and every other definition
    // spreading these keeps the shared text. (#288)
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
      when: 'An `author`, `journal`, or `language` value, or a `publicationTypes` or `meshTerms` element, holds no term once markup is removed and HTML entities are decoded — only whitespace, invisible characters such as a zero-width space, parentheses, brackets, or double quotes are left, as in `()` or `""` — so its field clause would carry no term. An exactly-empty string is not blank here; it sets no filter.',
      recovery:
        'Give each named filter a value, or pass an empty string or omit it for no filter; the same blank value will be rejected again.',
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
        'PubMed search query (supports full NCBI syntax), sent as written apart from inline formatting tags such as `<i>`, which are removed. Omit it or pass an empty string to search on the filters alone, which needs `author`, `journal`, `meshTerms`, or `publicationTypes`; `all[sb]` selects the whole database for a slice by the other filters. A query given must carry a search term: a value that is blank once markup, bracketed field tags (`[pdat]`), parentheses, and invisible characters such as a zero-width space are disregarded is rejected rather than sent to PubMed.',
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
        'Filter by publication type (e.g. "Review", "Clinical Trial", "Meta-Analysis"). Multiple values are OR\'d — any match qualifies. Empty strings are skipped; an element of only whitespace, invisible characters, markup, parentheses, brackets, or double quotes is rejected.',
      ),
    author: z
      .string()
      .optional()
      .describe(
        'Filter by author name (e.g. "Smith J"). An empty string applies no filter; a value of only whitespace, invisible characters, markup, parentheses, brackets, or double quotes is rejected.',
      ),
    journal: z
      .string()
      .optional()
      .describe(
        'Filter by journal: its NLM title abbreviation (e.g. "N Engl J Med") or ISSN; a full title matches only as NLM records it. An empty string applies no filter; a value of only whitespace, invisible characters, markup, parentheses, brackets, or double quotes is rejected.',
      ),
    meshTerms: z
      .array(z.string())
      .optional()
      .describe(
        'Filter by MeSH headings, each searched as `"term"[MeSH Terms]`. Multiple terms are AND\'d — all must match. A supplementary concept, as many drugs are, is not a heading and matches nothing here: search it in `query` as the `searchTerm` pubmed_lookup_mesh returns, such as `"dapagliflozin"[nm]`. Empty strings are skipped; an element of only whitespace, invisible characters, markup, parentheses, brackets, or double quotes is rejected.',
      ),
    language: z
      .string()
      .optional()
      .describe(
        'Filter by language: its English name or three-letter NLM code (e.g. "english" or "eng"); a two-letter code such as "en" matches nothing. An empty string applies no filter; a value of only whitespace, invisible characters, markup, parentheses, brackets, or double quotes is rejected.',
      ),
    hasAbstract: z.boolean().optional().describe('Only include articles with abstracts'),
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
      .max(pageSizeCeiling(SUMMARY_COUNT_MAX))
      .default(0)
      .describe(
        `Fetch brief summaries for the top N results (0 = PMIDs only), up to ${SUMMARY_COUNT_MAX} per call; a larger value fetches ${SUMMARY_COUNT_MAX} with a notice. Pass the PMIDs past the cap to pubmed_fetch_articles.`,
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
        'The term sent to PubMed: the query as written, with a clause appended for each active filter, or the filter clauses alone, joined by AND, when no query was given. Only inline formatting tags with no attributes (`<i>`, `<b>`, `<em>`, `<strong>`, `<u>` and their closers) are removed; `&`, `<`, and `>` are sent as written.',
      ),
    appliedFilters: AppliedFiltersSchema.describe(
      'Filter values applied to the PubMed query, as sent: each text value as written, formatting tags removed, and dates in YYYY/MM/DD form',
    ),
    notice: z
      .string()
      .optional()
      .describe(
        "Optional guidance when the result set does not reflect what was asked for — a field tag PubMed ignored, a phrase it matched nothing for (with advice by the clause's field), a quoted phrase outside PubMed's phrase index that it searched as separate words (with the proximity search to run instead), a dateRange dropped for having one bound, no matches at all, paging past the end, a page that ends at PubMed's 9,999-record window with matches past it that no `offset` reaches, or a `maxResults` or `summaryCount` past its per-call cap, served at the cap. Absent when nothing applies.",
      ),
  },

  // content[] trailer presentation for the enrichment block. structuredContent always
  // carries the full structured value; this only shapes the human-facing trailer line.
  enrichmentTrailer: {
    // The term and each caller-written filter value render as code spans, so
    // they read back exactly as sent, raw and rendered. Dates are validated
    // digits and the species and date type are enum values; they render as is.
    // (#263)
    effectiveQuery: { render: (query) => `**Effective Query:** ${markdownCodeSpan(query)}` },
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

    // A blank term makes NCBI answer HTTP 200 with an embedded <ERROR> reading
    // "Search is temporarily unavailable", which classifies as a retryable
    // outage — the caller would spend the whole retry deadline on a
    // deterministic input mistake. Whitespace, and markup the sanitizer reduces
    // to an empty string, are rejected before the call instead. (#122)
    //
    // A bare field tag (`[pdat]`) or empty parentheses carry no term either, so
    // the check runs on a copy with those removed; the query itself is sent as
    // written. A bracket that is not a field tag (`[18F]`) is a term, and
    // boolean operators are kept: NCBI reads an operand-less `NOT[ti]` as
    // literal text and returns real matches. (#145)
    //
    // Invisible characters carry no term either, including those the sanitizer
    // decodes from an entity (`&#8203;`). (#176)
    if (
      query !== undefined &&
      !hasVisibleText(
        withoutTermlessMarkup(await sanitization.sanitizeString(query, { context: 'text' })),
      )
    ) {
      throw ctx.fail(
        'blank_query',
        'The `query` carries no search term — it is blank once markup, bracketed field tags, parentheses, and invisible characters are disregarded.',
      );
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
    const publicationTypes = await filterValues(
      input.publicationTypes,
      'publicationTypes',
      blankFilters,
    );
    const author = await filterValue(input.author, 'author', blankFilters);
    const journal = await filterValue(input.journal, 'journal', blankFilters);
    const meshTerms = await filterValues(input.meshTerms, 'meshTerms', blankFilters);
    const language = await filterValue(input.language, 'language', blankFilters);
    if (blankFilters.length > 0) {
      throw ctx.fail(
        'blank_filter',
        `${quoteClauses(blankFilters)} ${blankFilters.length === 1 ? 'holds' : 'hold'} no term once markup, whitespace, invisible characters, parentheses, brackets, and double quotes are disregarded, so the field clause would carry no term.`,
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

    // The term's clauses, joined by AND: the query, then one per active filter.
    // ESearch receives the query as written, formatting tags aside; the
    // sanitized copy above only decided whether it carries a term. Sending the
    // sanitizer's output HTML-encoded `&`, `<`, and `>` and deleted text after a
    // `<` (`R&D` → `R&amp;D`, `smith<j` → `smith`), so PubMed ran a different
    // query than the caller wrote. (#260)
    const clauses: string[] = query === undefined ? [] : [withoutFormattingTags(query)];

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
      clauses.push(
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
      clauses.push(`(${publicationTypes.map((pt) => `"${pt}"[Publication Type]`).join(' OR ')})`);
    }
    if (author) clauses.push(`${author}[Author]`);
    if (journal) clauses.push(`"${journal}"[Journal]`);
    if (meshTerms) {
      clauses.push(`(${meshTerms.map((term) => `"${term}"[MeSH Terms]`).join(' AND ')})`);
    }
    if (language) clauses.push(`${language}[Language]`);

    if (input.hasAbstract) clauses.push('hasabstract[text word]');
    if (input.freeFullText) clauses.push('free full text[filter]');
    if (input.species) clauses.push(SPECIES_CLAUSES[input.species]);
    const effectiveQuery = clauses.join(' AND ');

    // Past its per-call cap a page size is served at the cap, with a notice,
    // rather than rejected. The framework's argument repair never changes a
    // too-large value, so the clamp lives here, ahead of every upstream
    // request. (#232)
    const maxResults = Math.min(input.maxResults, MAX_RESULTS_CAP);
    const summaryCount = Math.min(input.summaryCount, SUMMARY_COUNT_MAX);

    const esResult = await ncbi.eSearch(
      {
        db: 'pubmed',
        term: effectiveQuery,
        retmax: maxResults,
        retstart: input.offset,
        sort: ESEARCH_SORT_KEYS[input.sort],
        usehistory: summaryCount > 0 ? 'y' : undefined,
      },
      { signal: ctx.signal, deadline },
    );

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
      ...(journal && { journal }),
      ...(meshTerms && { meshTerms }),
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
      hasQuery: query !== undefined,
      hasFilters: Object.keys(appliedFilters).length > 0,
      maxResults: input.maxResults,
      summaryCount: input.summaryCount,
      ...(language && { language }),
      ...(partialDateBound && { partialDateBound }),
      queryTranslation: esResult.queryTranslation,
      ...(esResult.errorList && { errorList: esResult.errorList }),
      ...(esResult.warningList && { warningList: esResult.warningList }),
    });

    ctx.enrich({ effectiveQuery, appliedFilters });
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
