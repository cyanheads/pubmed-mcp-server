/**
 * @fileoverview How a caller's PubMed query is read, sent, and reported on:
 * whether it carries a search term, the text ESearch receives, and the notice
 * sentences for what PubMed did with it — words it cannot read, a NOT it dropped,
 * field tags it ignored, author and language names it does not hold, phrases it matched nothing for,
 * and quoted phrases it searched as words. Shared by `pubmed_search_articles` and `pubmed_find_related`.
 * @module src/mcp-server/tools/definitions/_pubmed-query
 */

import { sanitization } from '@cyanheads/mcp-ts-core/utils';
import {
  clauseFieldGroup,
  clauseProximity,
  type FieldTagGroup,
  fieldTagKind,
  quotedPhraseText,
} from '@/services/ncbi/field-tags.js';
import { decodeHtmlEntities } from '@/services/ncbi/parsing/text-helpers.js';
import type { ESearchResult } from '@/services/ncbi/types.js';
import { type AuthorReading, nameNotices } from './_author-names.js';
import { asciiSyntax, greekWords, pubmedSpelling, readableText } from './_letters.js';
import { withoutHalfMatched } from './_micro-sign.js';
import { markdownCodeSpan } from './_text.js';
import { hasVisibleText } from './_visible-text.js';

/** Most matches of one PubMed search ESearch serves; it lists no record past them. */
export const PUBMED_WINDOW = 9_999;

/** The `blank_query` failure for a `query` {@link carriesSearchTerm} refuses. */
export const BLANK_QUERY_MESSAGE =
  'The `query` carries no search term — it is blank once markup, bracketed field tags, parentheses, and invisible characters are disregarded.';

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
 * The query with every parenthesis and every bracketed PubMed field tag removed
 * — what the blank-term check tests. PubMed searches the content of any other
 * bracket as text (`[18F]`), so only a field tag ({@link fieldTagKind}),
 * whatever its search modifier (`[mh:noexp]`), or a bracket with no visible
 * text counts as carrying no term. A bracket runs from its `[` to the next `]`.
 * One scan, linear in `query`.
 *
 * @internal exported for direct unit tests
 */
export function withoutTermlessMarkup(query: string): string {
  let kept = '';
  let end = 0;
  for (let open = query.indexOf('['); open >= 0; open = query.indexOf('[', end)) {
    const close = query.indexOf(']', open);
    if (close < 0) break;
    const content = query.slice(open + 1, close);
    const isTerm = hasVisibleText(content) && fieldTagKind(content) === undefined;
    kept += query.slice(end, isTerm ? close + 1 : open);
    end = close + 1;
  }
  return (kept + query.slice(end)).replace(/[()]/g, '');
}

/**
 * Whether `query` carries a term PubMed can search. A blank term makes NCBI
 * answer HTTP 200 with an embedded `<ERROR>` reading "Search is temporarily
 * unavailable", which classifies as a retryable outage, so a blank query is
 * rejected before the call instead (#122). The check runs on a sanitized copy
 * with parentheses and bare field tags (`[pdat]`) removed; a bracket that is
 * not a field tag (`[18F]`) is a term, and boolean operators are kept: NCBI
 * reads an operand-less `NOT[ti]` as literal text and returns real matches
 * (#145). Invisible characters carry no term, including those the sanitizer
 * decodes from an entity such as `&#8203;` (#176).
 */
export async function carriesSearchTerm(query: string): Promise<boolean> {
  return hasVisibleText(
    withoutTermlessMarkup(await sanitization.sanitizeString(query, { context: 'text' })),
  );
}

/**
 * Renders a diagnostic list as comma-separated code spans, each fenced past any
 * backtick run in its clause so it reads back whole. (#263)
 */
export function quoteClauses(clauses: readonly string[]): string {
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
    'A journal matches by its NLM title abbreviation, such as `N Engl J Med`, its ISSN, or its full title as NLM records it.',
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
 * phrase that is one of the `languages` sent, in ESearch's own spelling, is the
 * language filter's and any other is `unknown`. A clause carrying a proximity
 * modifier is advised on where proximity searching works instead of by its
 * field, and a tagged phrase in a field with proximity search gains the `:~0`
 * search for its words. An untagged phrase never does: ESearch keeps one whole
 * only when none of its words matched a term. Linear in the clauses and
 * languages.
 */
function unmatchedClauseNotices(clauses: string[], languages: readonly string[]): string[] {
  const sentLanguages = new Set(languages.map(pubmedSpelling));
  const byField = Map.groupBy(clauses, (clause) =>
    clauseProximity(clause)?.kind === 'modifier'
      ? 'proximity'
      : (clauseFieldGroup(clause) ??
        (sentLanguages.has(pubmedSpelling(clause)) ? 'language' : 'unknown')),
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
 * Whether PubMed dropped a NOT from the search it ran, which ESearch reports as an
 * `OutputMessage` holding the word as written. It applies a NOT only between two terms:
 * a leading `NOT x`, `AND NOT x`, and `OR NOT x` all search for `x`. (#370, #371)
 */
export function droppedNegation({ warningList }: Pick<ESearchResult, 'warningList'>): boolean {
  return (
    warningList?.OutputMessage?.some((message) => message.trim().toUpperCase() === 'NOT') ?? false
  );
}

/** The sentence for a search PubMed dropped a NOT from ({@link droppedNegation}). */
const DROPPED_NEGATION_NOTICE =
  'PubMed applies a NOT only between two terms, so it dropped one from this search: what follows `AND NOT`, `OR NOT`, or a NOT that opens the query was searched for, not excluded. Write an exclusion as `a NOT b`, or `all[sb] NOT b` when nothing comes before it.';

/** An operator PubMed reads, as a word of its own. */
const OPERATOR = /^(?:AND|OR|NOT)$/i;

/**
 * Whether `text` holds a NOT that PubMed drops while searching for what follows it:
 * one with a word after it and only an operator, a parenthesis, or nothing before it.
 * Read once the words PubMed cannot read are out of a query, since a NOT that lost
 * its word is reported dropped as well (`cancer NOT 癌症`). Linear in `text`.
 */
function negatesNothing(text: string): boolean {
  let opens = true;
  let negated = false;
  for (const [token] of text.replace(/\[[^[\]]*\]/g, ' ').matchAll(/[\p{L}\p{N}]+|\(/gu)) {
    if (token === '(') {
      opens = true;
    } else if (OPERATOR.test(token)) {
      negated = opens && token.toUpperCase() === 'NOT';
      opens = true;
    } else {
      if (negated) return true;
      opens = false;
    }
  }
  return false;
}

/** The sentences for the words PubMed cannot read in the caller's query and in its filters. (#377) */
function droppedWordsNotice(inQuery: readonly string[], inFilters: readonly string[]): string {
  const words = [...new Set([...inQuery, ...inFilters])];
  return [
    `PubMed drops letters that are neither Latin nor Greek, so it did not search for ${quoteClauses(words)}.`,
    ...(inFilters.length > 0
      ? ['A filter value holding such a word was searched for the rest of it.']
      : []),
    ...(inQuery.length > 0
      ? [
          'An operator or field tag beside such a word in `query` can act on something else: write it in Latin letters.',
        ]
      : []),
  ].join(' ');
}

/**
 * What each bracket right after a closing parenthesis of `query` holds, in lower case.
 * PubMed ignores a field tag there when the parentheses hold an operator or are not the
 * only pair in the search, a filter's own included, and ESearch then reports the tag in
 * `FieldNotFound`, as it does one it does not know. Linear in `query`.
 */
const tagsAfterParentheses = (query: string): string[] =>
  Array.from(asciiSyntax(query).matchAll(/\)\s*\[([^[\]]*)\]/g), ([, tag = '']) =>
    tag.trim().toLowerCase(),
  );

/** What was sent to PubMed, for {@link queryNotices} to read beside ESearch's report. */
export interface SearchedText {
  /** What PubMed made of each name in the `author` filter; none without one. (#388) */
  authors?: AuthorReading;
  /** Each filter value sent beside the query. */
  filters?: readonly string[];
  /** Each name in the `language` filter, which ESearch reports one by one. (#363) */
  languages?: readonly string[];
  /** The caller's query; none for a search on filters alone. */
  query?: string | undefined;
  /** Whether the caller gets ESearch's translation too, as `queryTranslation`. */
  showsTranslation?: boolean;
}

/**
 * The notice sentences for what PubMed did with the search it ran, in this order:
 * words it cannot read, a NOT it dropped, field tags it did not recognize or ignored after
 * parentheses, author and language names it does not hold, words in Greek letters it found
 * nothing for, clauses it matched nothing for, quoted phrases it searched as words, and
 * quoted phrases whose handling was not determined. A word dropped from a name is left to the name's own sentence,
 * since the rest of its clause was searched. (#388)
 *
 * A word PubMed cannot read leaves its field tag and operators behind, which ESearch
 * then reports as an unknown tag or a phrase it did not find. With such a word in the
 * search, a real field tag and a bare operator are left out of those sentences: the
 * first one explains them. (#377)
 *
 * `unmatched` is true when a clause matched nothing, PubMed does not hold a name, or a
 * word of the query was not searched, which explains an empty result better than general
 * advice does.
 */
export function queryNotices(
  result: Pick<ESearchResult, 'errorList' | 'queryTranslation' | 'warningList'>,
  { authors, filters = [], languages = [], query = '', showsTranslation = false }: SearchedText,
): { notices: string[]; unmatched: boolean } {
  const { errorList, queryTranslation, warningList } = result;
  const { dropped, left } = readableText(query);
  const droppedInFilters = filters.flatMap((value) => readableText(value).dropped);
  const anyDropped = dropped.length > 0 || droppedInFilters.length > 0;

  const notices: string[] = [];
  if (anyDropped) {
    const sentence = droppedWordsNotice(dropped, droppedInFilters);
    notices.push(
      showsTranslation && queryTranslation
        ? `${sentence} \`queryTranslation\` shows what ran.`
        : sentence,
    );
  }
  if (droppedNegation(result) && (dropped.length === 0 || negatesNothing(left))) {
    notices.push(DROPPED_NEGATION_NOTICE);
  }

  const ignoredFields = [
    ...(errorList?.FieldNotFound ?? []),
    ...(warningList?.FieldNotFound ?? []),
  ].filter((tag) => !(anyDropped && fieldTagKind(tag)));
  const groupTags = new Set(tagsAfterParentheses(query));
  const { group = [], unknown = [] } = Object.groupBy(ignoredFields, (tag) =>
    fieldTagKind(tag) && groupTags.has(tag.toLowerCase()) ? 'group' : 'unknown',
  );
  if (unknown.length > 0) {
    notices.push(
      `PubMed did not recognize the field tag(s) ${quoteClauses(unknown)} and searched those terms as free text, so these results are not restricted by that field. Correct the tag or drop it.`,
    );
  }
  if (group.length > 0) {
    const [tags, fields] =
      group.length === 1 ? ['field tag', 'that field'] : ['field tags', 'those fields'];
    notices.push(
      `PubMed ignored the ${tags} ${quoteClauses(group.map((tag) => `[${tag}]`))} after a closing parenthesis, so the terms inside were not limited to ${fields}. Put a tag on each term, as in \`(a[tiab] OR b[tiab])\`.`,
    );
  }

  const names = nameNotices(withoutFormattingTags(query), result, authors, languages);
  notices.push(...names.notices);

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
    // An amount searched in both spellings matched when either did. (#396)
    ...withoutHalfMatched(matchedNothing, query),
    // The `/` between two authors is reported as a word not found. (#402)
  ].filter((phrase) => /[\p{L}\p{N}]/u.test(phrase) && !(anyDropped && OPERATOR.test(phrase)));

  // ESearch reports a Greek word as the names of its letters, which the caller never
  // wrote, so it is named as written. A quoted phrase holding one keeps its own
  // sentence as well, for its field's advice.
  const reported = new Set(
    unmatchedPhrases.flatMap((phrase) => phrase.toLowerCase().split(/[^a-z]+/)),
  );
  const unmatchedGreek = greekWords([query, ...filters].join(' ')).filter((word) =>
    reported.has(pubmedSpelling(word)),
  );
  if (unmatchedGreek.length > 0) {
    notices.push(
      `PubMed spells Greek letters out by name and found nothing that way for ${quoteClauses(unmatchedGreek)}. Write a Greek word in Latin letters.`,
    );
  }
  const greekSpellings = new Set(unmatchedGreek.map(pubmedSpelling));
  notices.push(
    ...unmatchedClauseNotices(
      unmatchedPhrases.filter(
        (phrase) => !greekSpellings.has(phrase.toLowerCase()) && !names.explains(phrase),
      ),
      languages,
    ),
  );
  if (searchedAsWords.length > 0) notices.push(searchedAsWordsNotice(searchedAsWords));
  if (undetermined) notices.push(undeterminedPhrasesNotice(undetermined));

  return {
    notices,
    unmatched: unmatchedPhrases.length > 0 || names.notices.length > 0 || dropped.length > 0,
  };
}
