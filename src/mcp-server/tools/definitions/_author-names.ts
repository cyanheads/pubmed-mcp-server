/**
 * @fileoverview What PubMed made of an unquoted name under an author, investigator, or
 * other name field tag. It looks the whole name up first. One it does not hold it
 * splits: a word it does not know is dropped, the words after the last such word are
 * searched as the name, and any words before it in other fields, so `Buckbery S[Author]`
 * runs as `S[Author]` and `Buckberry M[Author]` as
 * `"Buckberry"[All Fields] AND M[Author]`. A name whose last word it does not know is
 * dropped whole. ESearch reports a dropped word as not found and says nothing of a name
 * split without one, so a name is read from the translation, and from the words not
 * found only where the translation cannot say. (#388) It splits a language the same way:
 * `Mandarin Chinese[Language]` runs as the word `mandarin` and `"Chinese"[Language]`.
 * @module src/mcp-server/tools/definitions/_author-names
 */

import { isNameTag } from '@/services/ncbi/field-tags.js';
import type { ESearchResult } from '@/services/ncbi/types.js';
import { clauseKey, pubmedSpelling } from './_letters.js';
import { markdownCodeSpan } from './_text.js';

/** The letters and digits of `text` as PubMed writes them, which survive its reformatting of a name. */
export const nameKey = (text: string) => pubmedSpelling(text).replace(/[^a-z0-9]+/g, '');

/** A superscript letter. Unicode files letters of other scripts with them (`佐々`, `ミラー`). */
const RAISED_LETTER = String.raw`[\p{Lm}&&[\p{Script=Latin}\p{Script=Greek}]]`;
const NAME_MARK = String.raw`[${RAISED_LETTER}\u00b2\u00b3\u00b9\u2070\u2074-\u2079]`;

/**
 * The superscript letters and digits that end a name copied from a byline, where they mark
 * an affiliation or a footnote (`Smith Jᵃ,ᵇ`). One with more of the name after it is part of
 * the name (`Mᶜ Donald`).
 */
const NAME_MARKS = new RegExp(
  String.raw`(?<=[[\p{L}.]--${RAISED_LETTER}])${NAME_MARK}(?:[\s,]*${NAME_MARK})*(?=\s*(?:$|[,;\(\)\[]|(?:AND|OR|NOT)(?![\p{L}\p{N}])))`,
  'gv',
);

/** The `et al.` that ends a pasted author list, with what sets it off from the name before it. */
const CLOSING_ET_AL = /(?<=[^\s,;])[\s,;]+et[\s.]+al(?!\p{L})\.?/giu;

/** Degrees a byline puts after a name. */
const DEGREES =
  'MD PhD PHD MPH MSc BSc MS BS MBA MBBS MBChB PharmD DrPH ScD DPhil RN DVM DDS JD FRCP FRCS'.split(
    ' ',
  );

/** Degrees that are also common surnames (`Ma Y`), so none is ever left out of a name. */
const DEGREES_OR_SURNAMES = ['MA', 'BA', 'DO'];

/** Every degree, and every surname that reads as one. */
const DEGREE_LIKE = [...DEGREES, ...DEGREES_OR_SURNAMES];

/**
 * Any of `degrees` as written, with a period after it (`MD.`) or after each part (`M.D.`,
 * `Ph.D.`), and with the `(C)` of a Canadian fellowship (`FRCP(C)`).
 */
const degreePattern = (degrees: readonly string[]) =>
  `(?:${degrees.map((degree) => `${degree}|${degree.replace(/[A-Z][a-z]*(?=[A-Z])/g, String.raw`$&\.\s?`)}`).join('|')})\\.?(?:\\s?\\(C\\))?`;

/**
 * What a name in an `author` value ends at. An opening parenthesis is no end: without the
 * degree, what it holds would run into the initials, `Smith J, MD (B)` into `Smith J B`.
 */
const NAME_END = String.raw`(?=\s*(?:$|[,;\/&+\)\[]|(?:AND|OR|NOT|and)(?![\p{L}\p{N}])))`;

/** The degrees after a comma that end a name. */
const CLOSING_DEGREES = new RegExp(
  String.raw`,\s*${degreePattern(DEGREES)}(?:[\s,\/]+${degreePattern(DEGREES)})*${NAME_END}`,
  'gu',
);

/**
 * A surname and its initials, at the end of a text: one to three capitals after a word that
 * holds a lower-case letter. In a name all in capitals a short surname reads as initials.
 */
const SURNAME_AND_INITIALS =
  /\p{Ll}[\p{L}'’-]*[\s,]+(?<initials>\p{Lu}(?:[.\s-]{0,2}\p{Lu}){0,2}\.?)\s*$/u;

/**
 * What a byline prints after a comma for a qualification {@link DEGREES} leaves out
 * (`Jane Smith, MSN, RN`), and seldom for initials: any three capitals, or one of these pairs.
 */
const CREDENTIAL = /,\s*(?:\p{Lu}{3}|DC|NP|OD|OT|PA|PT|RD)\s*$/u;

/** Most characters read before a degree, for the surname and initials it follows. */
const MAX_HEAD_CHARS = 64;

/**
 * `names` without the degrees that follow a comma after a person's initials
 * (`Smith J, MD, PhD`). Anywhere else a degree can be the person's own initials, forename, or
 * surname (`Garcia Lopez, MD`, `Islam, Md`), as can initials that read as one (`Smith MD, PhD`,
 * `Smith, PT, PhD`), so it stays, and {@link degreesIn} names it for the notice. Of 28,421
 * authors in PubMed records, in 14 spellings each, none loses part of the name. (#402)
 */
const withoutDegrees = (names: string) =>
  names.replace(CLOSING_DEGREES, (degrees, at: number) => {
    const head = names.slice(Math.max(0, at - MAX_HEAD_CHARS), at);
    const initials = SURNAME_AND_INITIALS.exec(head)?.groups?.initials?.replace(/\P{L}/gu, '');
    const follows = initials && !DEGREE_LIKE.includes(initials) && !CREDENTIAL.test(head);
    return follows ? '' : degrees;
  });

/**
 * An `author` filter value without what a byline puts after a name: its marks, `et al.`, and
 * a degree after initials. PubMed would look each up as part of the name. Linear in `names`.
 */
export const withoutNameMarks = (names: string) =>
  withoutDegrees(names.replace(CLOSING_ET_AL, '').replace(NAME_MARKS, ''));

/** A {@link nameKey} whatever the order of its words: PubMed writes `JQ Smith` as `smith, jq`. */
const anyOrder = (key: string) => [...key].sort().join('');

/** The `et al.` that ends a pasted author list, which is no part of a name. */
const ET_AL = /(?<!\p{L})et[\s.]+al(?!\p{L})/giu;

/**
 * Initials, each word followed by a space: single letters, or one pair that is two
 * capitals or holds no vowel (`sj`), but for the surname Ng; then any generation or
 * degree, or a `Jr` before them. A pair before more initials can be a surname (`WU Y`).
 */
const INITIALS =
  /^(?:[JSjs][Rr] )?(?:(?:\p{L} )+|(?:\p{Lu}{2}|(?![Nn]g )[b-df-hj-np-tv-xzB-DF-HJ-NP-TV-XZ]{2}) )?(?:(?:[JSjs][Rr]|I{2,3}|IV|\d(?:st|nd|rd|th)|[Mm][Dd]|[Pp][Hh][Dd]|MPH) )*$/u;

/** Whether `text` holds no word that can be a name: only initials, or nothing. Linear in `text`. */
export function isInitials(text: string): boolean {
  const name = text.replace(ET_AL, '').normalize('NFC');
  const words = (name.match(/[\p{L}\p{N}]+/gu) ?? []).filter((word) => /\p{L}/u.test(word));
  return INITIALS.test(words.map((word) => `${word} `).join(''));
}

/** A word of a name, with its place in the name. */
interface Word {
  readonly end: number;
  readonly key: string;
  readonly start: number;
}

/** The words of `name` PubMed can read, in order. */
function wordsOf(name: string): Word[] {
  return Array.from(name.matchAll(/[\p{L}\p{N}\p{M}]+/gu), ({ 0: text, index: start }) => ({
    end: start + text.length,
    key: nameKey(text),
    start,
  })).filter(({ key }) => key !== '');
}

/** Most characters of a name that is read. None is as long, and it bounds the work for each. */
const MAX_NAME_CHARS = 256;

/** Most words read of a name, from its end, where the ones PubMed searches as the name are. */
const MAX_NAME_WORDS = 12;

/** Whether PubMed can split `name`: more than one word, and no text in double quotes. */
export function canSplit(name: string): boolean {
  return name.length <= MAX_NAME_CHARS && !name.includes('"') && wordsOf(name).length > 1;
}

/** What ESearch reported of the names in a search. */
interface NameReport {
  /** Each name searched, by {@link anyOrder}. */
  readonly names: ReadonlySet<string>;
  /**
   * Whether ESearch gave the term back as it was sent. It does when a term beside an
   * AND or a NOT matches nothing, and its translation then says nothing of how it ran.
   */
  readonly sentBack: boolean;
  /** The words it did not know, by {@link nameKey}. */
  readonly unknown: ReadonlySet<string>;
}

/** The key of each word in `text`, a word being what ESearch reports as one: `Smith-Jones`. */
const wordKeys = (text: string) => new Set(text.split(/[\s,;/()[\]"|&]+/).map(nameKey));

/**
 * What `result` says of the names in `term`, the text sent or a part of it. `otherText`
 * is what else was searched: in a term sent back, a word not found there may be the one
 * ESearch reported, so it settles nothing of a name. `isTag` picks the field tags whose
 * values are names. Linear in the three.
 */
export function nameReport(
  { errorList, queryTranslation, warningList }: SearchReport,
  term: string,
  otherText = '',
  isTag: (tag: string) => boolean = isNameTag,
): NameReport {
  const notFound = [...(errorList?.PhraseNotFound ?? []), ...(warningList?.PhraseNotFound ?? [])];
  const unknown = new Set(notFound.map(nameKey).filter(Boolean));
  const names = new Set<string>();
  let end = 0;
  for (const { 0: bracket, 1: tag = '', index } of queryTranslation.matchAll(/\[([^[\]]*)\]/g)) {
    if (isTag(tag)) {
      const text = queryTranslation.slice(Math.max(end, index - MAX_NAME_CHARS), index);
      names.add(anyOrder(nameKey(text.split(/[()]|\b(?:AND|OR|NOT)\b/).at(-1) ?? '')));
    }
    end = index + bracket.length;
  }
  const missed = notFound.length > 0 || (warningList?.QuotedPhraseNotFound?.length ?? 0) > 0;
  const sentBack = missed && clauseKey(queryTranslation).includes(clauseKey(term));
  if (sentBack && unknown.size > 0) for (const key of wordKeys(otherText)) unknown.delete(key);
  return { names, sentBack, unknown };
}

type SearchReport = Pick<ESearchResult, 'errorList' | 'queryTranslation' | 'warningList'>;

/** What PubMed reads between two names of a list, and in `Smith, J.` between the parts of one. */
const LIST_MARK = /[,;/&+]|(?<![\p{L}\p{N}])and(?![\p{L}\p{N}])/giu;

/** Most parts a {@link LIST_MARK} cuts one name into: `Smith, J., Jr`. */
const MAX_NAME_PARTS = 3;

/** The stretches of `name` between its {@link LIST_MARK}s that hold a letter or digit. */
function betweenMarks(name: string): { end: number; start: number }[] {
  const stretches: { end: number; start: number }[] = [];
  let start = 0;
  for (const { 0: mark, index } of name.matchAll(LIST_MARK)) {
    stretches.push({ start, end: index });
    start = index + mark.length;
  }
  stretches.push({ start, end: name.length });
  return stretches.filter(({ start, end }) => nameKey(name.slice(start, end)) !== '');
}

/** Whether `text` is a surname with initials after it, so that what follows a mark is another name. */
const endsInInitials = (text: string) => {
  const words = wordsOf(text);
  const last = words.at(-1);
  return words.length > 1 && last !== undefined && isInitials(text.slice(last.start, last.end));
};

/** A part of a name that is a degree alone. */
const LONE_DEGREE = new RegExp(String.raw`^\s*${degreePattern(DEGREE_LIKE)}\s*$`, 'u');

/**
 * Whether `name` is a list of names PubMed searched each of, one it cut in another place
 * (`Smith J, Jones` as one person) being none. A single word is no name of a list: PubMed
 * searches a surname before another name in other fields (`Johnson & Johnson`), and a degree
 * as the surname of someone else (`Jane Smith, MBA`). Nor is a degree after a comma with what
 * follows it, which its index can hold as a person (`md, ms` in `Jane Smith, MD, MS`).
 * Linear in `name`. (#402)
 */
function isSearchedList(name: string, names: ReadonlySet<string>): boolean {
  const parts = betweenMarks(name);
  let found = 0;
  for (let first = 0; first < parts.length; found += 1) {
    const { start = 0, end } = parts[first] ?? {};
    const sinceLast = name.slice(parts[first - 1]?.end ?? start, start);
    if (/^[\s,]+$/.test(sinceLast) && LONE_DEGREE.test(name.slice(start, end))) return false;
    let next = first;
    for (let last = first; last < Math.min(parts.length, first + MAX_NAME_PARTS); last += 1) {
      const text = name.slice(start, parts[last]?.end);
      if (wordsOf(text).length > 1 && !isInitials(text) && names.has(anyOrder(nameKey(text)))) {
        next = last + 1;
        break;
      }
      const following = parts[last + 1];
      const more = following && name.slice(following.start, following.end);
      if (!more || (endsInInitials(text) && !isInitials(more))) break;
    }
    if (next === first) return false;
    first = next;
  }
  return found > 1;
}

/** A name PubMed did not search whole, by what it did with each part, as written. */
interface SplitName {
  /** Words it does not know. */
  readonly dropped: readonly string[];
  readonly name: string;
  /** Parts it searched as names. */
  readonly names: readonly string[];
  /** Parts it searched in other fields. */
  readonly others: readonly string[];
}

/** A run of a name's words that PubMed handled one way. */
interface Part {
  readonly end: number;
  readonly kind: 'dropped' | 'name' | 'other';
  readonly start: number;
}

/**
 * The parts PubMed split `name` into, in order, or `undefined` when it searched the name
 * whole, dropped it whole, or left no sign of either. A list of names (`Smith J, Jones
 * K`), which PubMed searches as each of them, is whole when each is ({@link isSearchedList}).
 * Linear in `name`.
 */
function partsOf(name: string, report: NameReport): Part[] | undefined {
  if (!canSplit(name)) return;
  const { names, sentBack, unknown } = report;
  if (!sentBack && (names.has(anyOrder(nameKey(name))) || isSearchedList(name, names))) return;

  const words = wordsOf(name).slice(-MAX_NAME_WORDS);
  const kindOf = (run: readonly Word[]): Part['kind'] | undefined => {
    const key = run.map((word) => word.key).join('');
    if (unknown.has(key)) return 'dropped';
    return !sentBack && names.has(anyOrder(key)) ? 'name' : undefined;
  };
  const parts: Part[] = [];
  for (let end = words.length; end > 0; ) {
    let start = 0;
    let kind = kindOf(words.slice(start, end));
    while (kind === undefined && start < end - 1) kind = kindOf(words.slice(++start, end));
    const [first, last] = [words[start], words[end - 1]];
    if (first && last) parts.unshift({ start: first.start, end: last.end, kind: kind ?? 'other' });
    end = start;
  }

  // PubMed drops a name whose last word it does not know, whatever comes before it.
  if (parts.at(-1)?.kind === 'dropped') return;
  if (sentBack) {
    const after = parts.findLastIndex(({ kind }) => kind === 'dropped') + 1;
    const [first, last] = [parts[after], parts.at(-1)];
    if (after === 0 || !first || !last) return;
    return [...parts.slice(0, after), { start: first.start, end: last.end, kind: 'name' }];
  }
  return parts.some(({ kind }) => kind !== 'other') ? parts : undefined;
}

/** `name` from `start` on, with the text of its `parts` there, neighbours of one kind joined. */
function splitFrom(name: string, parts: readonly Part[], start: number): SplitName {
  const texts: Record<Part['kind'], string[]> = { dropped: [], name: [], other: [] };
  let before: Part | undefined;
  for (const part of parts) {
    if (part.end <= start) continue;
    const joins = part.kind === 'other' && before?.kind === 'other';
    const from: number = joins && before ? before.start : Math.max(part.start, start);
    if (joins) texts.other.pop();
    texts[part.kind].push(name.slice(from, part.end));
    before = { ...part, start: from };
  }
  return {
    name: name.slice(start).trim(),
    dropped: texts.dropped,
    names: texts.name,
    others: texts.other,
  };
}

/** Whether PubMed searched nothing of the name but initials as a name, so that any author can match. */
const onlyInitials = ({ names }: SplitName) => names.length > 0 && names.every(isInitials);

/** What PubMed made of the names in an `author` filter. */
export interface AuthorReading {
  /** Names it would search the initials alone of, to be sent in double quotes. */
  readonly missing: readonly string[];
  /** Names it searched another name for. */
  readonly split: readonly SplitName[];
  /** Names it was not established how PubMed ran. */
  readonly unread?: readonly string[];
  /** Every other name. */
  readonly whole: readonly string[];
}

/**
 * How PubMed ran each of the `names` of an `author` filter. In a term it sent back there
 * is no telling a name's initials from the rest of a search that matched nothing, so
 * none is `missing`. Linear in the names.
 */
export function readAuthorNames(names: readonly string[], report: NameReport): AuthorReading {
  const missing: string[] = [];
  const split: SplitName[] = [];
  const whole: string[] = [];
  for (const name of new Set(names)) {
    const parts = partsOf(name, report);
    const read = parts && splitFrom(name, parts, 0);
    if (!read) whole.push(name);
    else if (!report.sentBack && onlyInitials(read)) missing.push(name);
    else split.push(read);
  }
  return { missing, split, whole };
}

/** What ends the name before a field tag in a query. */
const NAME_BOUNDARY = /[()"|&]|(?<![\p{L}\p{N}])(?:and|or|not)(?![\p{L}\p{N}])/giu;

/** A split name in a query, with its field tag as written, brackets included. */
interface TaggedSplit extends SplitName {
  readonly tag: string;
}

/**
 * The names in `query` that PubMed split, each under a name's field tag, and the text of
 * the query without them. Nothing marks where a name begins there, since the words of a
 * topic can stand right before it (`cancer Smith J[au]`), so one is read from the last
 * words PubMed did not know, from the word before initials it searched alone, or from the
 * initials before a surname (`T. Jung[au]`). Any other name it moved words from is left
 * unsaid. Linear in `query`.
 */
export function splitQueryNames(
  query: string,
  result: SearchReport,
): { rest: string; split: TaggedSplit[] } {
  const tagged: { at: number; name: string; tag: string }[] = [];
  let end = 0;
  for (const { 0: tag, index } of query.matchAll(/\[[^[\]]*\]/g)) {
    if (isNameTag(tag.slice(1, -1))) {
      // A tag after `)` is read with the last name in the group.
      let close = index;
      while (close > end && /[\s)]/.test(query.charAt(close - 1))) close -= 1;
      let at = Math.max(end, close - MAX_NAME_CHARS);
      // A longer text is cut to the words that fit, its first one left out as cut short.
      if (at > end) while (at < close && /\S/.test(query.charAt(at))) at += 1;
      const boundary = [...query.slice(at, close).matchAll(NAME_BOUNDARY)].at(-1);
      if (boundary) at += boundary.index + boundary[0].length;
      const name = query.slice(at, close);
      if (canSplit(name)) tagged.push({ at, name, tag });
    }
    end = index + tag.length;
  }
  if (tagged.length === 0) return { rest: query, split: [] };

  /** The query without the names at these places. */
  const without = (names: readonly { at: number; name: string }[]) => {
    let rest = '';
    let from = 0;
    for (const { at, name } of names) {
      rest += `${query.slice(from, at)} `;
      from = at + name.length;
    }
    return rest + query.slice(from);
  };
  const report = nameReport(result, query, without(tagged));
  const cut: { at: number; name: string }[] = [];
  const split: TaggedSplit[] = [];
  for (const { at, name, tag } of tagged) {
    const parts = partsOf(name, report);
    if (!parts) continue;
    let first = parts.findLastIndex(({ kind }) => kind === 'dropped');
    const isInitial = ({ start, end }: Part) => isInitials(name.slice(start, end));
    if (first >= 0) while (parts[first - 1]?.kind === 'dropped') first -= 1;
    else if (onlyInitials(splitFrom(name, parts, 0))) {
      first = parts.findIndex(({ kind }) => kind === 'name') - 1;
    } else if (parts.length > 1 && parts.slice(0, -1).every(isInitial)) first = 0;
    const part = parts[first];
    if (!part) continue;
    // From the start of the word as typed: the `O'` of `O'Buckbery` too.
    let from = part.start;
    while (from > 0 && /\S/.test(name.charAt(from - 1))) from -= 1;
    const read = splitFrom(name, parts, from);
    split.push({ ...read, tag });
    cut.push({ at: at + from, name: name.slice(from) });
  }
  return { rest: without(cut), split };
}

/** `name` as PubMed never splits it: in double quotes, where a `*` would make it a phrase of its own. */
export const inQuotes = (name: string) => `"${name.replace(/["*]/g, '')}"`;

/** Each text as a code span, comma-separated. */
const spans = (texts: readonly string[]) => texts.map(markdownCodeSpan).join(', ');

/**
 * The `languages` of a `language` filter that PubMed split. In a term it sent back only a
 * word it did not know tells.
 */
function splitLanguages(
  languages: readonly string[],
  result: SearchReport,
  query: string,
): SplitName[] {
  if (!languages.some(canSplit)) return [];
  const isLanguageTag = (tag: string) => tag.toLowerCase() === 'language';
  const report = nameReport(result, `${languages[0]}[`, query, isLanguageTag);
  return [...new Set(languages)].flatMap((name) => {
    const parts = partsOf(name, report);
    return parts ? [splitFrom(name, parts, 0)] : [];
  });
}

/** What PubMed did with one name it split, which `opening` says it does not hold as a `noun`. */
function splitSentence(
  { dropped, name, names, others }: SplitName,
  noun = 'name',
  opening = `PubMed has no entry for the ${noun}`,
): string {
  const searched = [
    ...(names.length > 0 ? [`for the ${noun}${names.length > 1 ? 's' : ''} ${spans(names)}`] : []),
    ...(others.length > 0 ? [`for ${spans(others)} in other fields`] : []),
  ].join(' and ');
  const left = dropped.length > 0 ? `dropped ${spans(dropped)} and ` : '';
  return `${opening} ${markdownCodeSpan(name)}: it ${left}searched ${searched} instead.`;
}

/** How the notices say an author is not in the index the `author` filter searches. */
const NOT_INDEXED = "PubMed's author index has no entry for";

/** A degree, or what can be one, that ends a name, with what sets it off from the name. */
const LAST_DEGREE = new RegExp(
  String.raw`(?<=[\s,\/])${degreePattern(DEGREE_LIKE)}${NAME_END}`,
  'gu',
);

/** The degrees in `name`, as written, each after more than a surname, which could be initials. */
const degreesIn = (name: string) =>
  Array.from(name.matchAll(LAST_DEGREE)).flatMap(({ 0: degree, index }) =>
    wordsOf(name.slice(0, index)).length > 1 ? [degree] : [],
  );

/** Whether `name`, its degrees aside, reads as several names: `Cao H, Guo S`, not `Olivé, Renata`. */
function readsAsList(name: string): boolean {
  const text = name.replace(LAST_DEGREE, '');
  const parts = betweenMarks(text);
  return parts.some(({ end }, index) => {
    const next = parts[index + 1];
    if (!next) return false;
    return (
      /[^\s,.]/.test(text.slice(end, next.start)) ||
      (wordsOf(text.slice(0, end)).length > 1 && !isInitials(text.slice(next.start, next.end)))
    );
  });
}

/**
 * The advice for names of the `author` filter that PubMed does not hold, beside the one for a
 * misspelled person. Nothing in a value tells an organization, which PubMed holds as a
 * corporate author, so that is said of every one. A country or abbreviation after its name
 * is no part of it there: `"National Institutes of Health (US)"[cn]` matches nothing, and
 * the name alone 293 articles. (#402)
 */
function otherAdvice(names: readonly string[]): string {
  const degrees = [...new Set(names.flatMap(degreesIn))];
  return [
    'Search an organization in `query`, as `"name"[cn]`, without a country or abbreviation after the name.',
    ...(names.some(readsAsList)
      ? ['Join the names of several authors with AND or OR, as in `Smith J AND Jones K`.']
      : []),
    ...(degrees.length > 0
      ? [
          `Leave out ${spans(degrees)} if ${degrees.length === 1 ? 'it is a degree' : 'they are degrees'}.`,
        ]
      : []),
  ].join(' ');
}

/**
 * The sentences for names of the `author` filter that PubMed split. A real author typed
 * given name first (`Renata Olivé`) is split like a misspelled name, so the advice covers
 * both.
 */
function splitAuthorNotice(split: readonly SplitName[]): string {
  const sentences = split.map((read) => splitSentence(read, 'name', NOT_INDEXED));
  return `${sentences.join(' ')} Check the spelling, and write a person's surname first, as in \`Smith J\`. ${otherAdvice(split.map(({ name }) => name))}`;
}

/** The sentences for names of a query that PubMed split, the first shown in the form it never splits. */
function splitTaggedNotice([first, ...rest]: readonly [TaggedSplit, ...TaggedSplit[]]): string {
  const split = [first, ...rest];
  // PubMed's index lists a name surname first, and holds few the other way round.
  const reversed = split.some(({ name }) => isInitials(name.split(/[\s.]/, 1).join('')));
  const order = reversed ? ' and write the surname first, as in `Smith J`' : '';
  const sentences = new Set(split.map((read) => splitSentence(read)));
  return `${[...sentences].join(' ')} Check the spelling${order}, or put the name in double quotes, as in ${markdownCodeSpan(`${inQuotes(first.name)}${first.tag}`)}, to match all of it or nothing.`;
}

/** What {@link nameNotices} says, and the not-found words its sentences leave to others. */
interface NameNotices {
  /** Whether a word ESearch did not find is one of a split name alone, which a sentence here names. */
  readonly explains: (notFound: string) => boolean;
  readonly notices: string[];
}

/**
 * The sentences for the names PubMed does not hold: those of the `author` filter that
 * were searched in quotes, those of it that PubMed split, those of the query, then the
 * `languages` of the `language` filter. Linear in the names and the query.
 */
export function nameNotices(
  query: string,
  result: SearchReport,
  { missing, split, unread = [], whole }: AuthorReading = { missing: [], split: [], whole: [] },
  languages: readonly string[] = [],
): NameNotices {
  const inQuery = splitQueryNames(query, result);
  const inLanguage = splitLanguages(languages, result, query);
  const notices: string[] = [];
  if (missing.length > 0) {
    const [left, sent] =
      missing.length === 1 ? ['the name', 'it was'] : ['these names', 'each was'];
    notices.push(
      `${NOT_INDEXED} ${spans(missing)}. Left unquoted, ${left} would match other authors by initials alone, so ${sent} searched in double quotes and matched nothing. Check the spelling, the initials, and that the surname comes first, as in \`Smith J\`, or search the surname alone. ${otherAdvice(missing)}`,
    );
  }
  if (unread.length > 0) {
    notices.push(
      `Whether PubMed's author index holds ${spans(unread)} could not be checked, because the request to NCBI failed, so these results can hold articles by other authors. Search with the author alone to see what PubMed makes of the name.`,
    );
  }
  if (split.length > 0) notices.push(splitAuthorNotice(split));
  const [tagged, ...others] = inQuery.split;
  if (tagged) notices.push(splitTaggedNotice([tagged, ...others]));

  if (inLanguage.length > 0) {
    notices.push(
      ...inLanguage.map((read) => splitSentence(read, 'language')),
      'Give each language by its English name or three-letter NLM code, such as `english` or `eng`, and join several with OR.',
    );
  }

  const named = new Set(
    [...split, ...inQuery.split, ...inLanguage].flatMap(({ dropped }) => dropped.map(nameKey)),
  );
  const elsewhere = named.size > 0 ? wordKeys([inQuery.rest, ...whole].join(' ')) : named;
  return {
    notices,
    explains: (notFound) => {
      const key = nameKey(notFound);
      return named.has(key) && !elsewhere.has(key);
    },
  };
}
