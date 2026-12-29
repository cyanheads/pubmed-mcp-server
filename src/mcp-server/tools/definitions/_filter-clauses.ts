/**
 * @fileoverview The PubMed clause one filter value of `pubmed_search_articles`
 * becomes. An `author` or `language` value is sent unquoted, where PubMed reads
 * its operators as query syntax, so each is applied inside one parenthesized
 * group with every name tagged. A `journal`, `meshTerms`, or `publicationTypes`
 * value is sent as one quoted phrase. Either way no character of the value acts
 * outside its own filter, a curly quote or full-width bracket that PubMed reads as
 * syntax included. (#363, #376) A name or phrase with nothing PubMed can search
 * once it drops the letters it does not read has no clause. (#377)
 * @module src/mcp-server/tools/definitions/_filter-clauses
 */

import { fieldTagKind, isAuthorNameTag } from '@/services/ncbi/field-tags.js';
import type { ESearchResult } from '@/services/ncbi/types.js';
import { inQuotes, isInitials, nameKey } from './_author-names.js';
import { asciiSyntax, readableText } from './_letters.js';

type Operator = 'AND' | 'OR' | 'NOT';

/** A field whose filter value is sent unquoted. */
export type BooleanField = 'Author' | 'Language';

/** An `author` or `language` value as a clause, or why it cannot be one. */
export type BooleanFilter =
  /**
   * `names` holds each name searched, as written and without its field tag, and
   * `clauses` the clause of each alone, in the same order.
   */
  | { kind: 'clause'; clause: string; clauses: readonly string[]; names: readonly string[] }
  /** A NOT with no name right before it, which PubMed drops instead of applying. */
  | { kind: 'negated' }
  /** `names` holds each name PubMed has nothing to search for, by {@link isUnsearchable}. */
  | { kind: 'unsearchable'; names: readonly string[] };

/**
 * How each field's value splits: `tokens` cuts it into quoted runs, field tags,
 * parentheses, operators, and words, and `operator` names the tokens PubMed
 * combines names with. PubMed looks an unquoted author up as one name before it
 * reads a mixed-case `Or`, `And`, or `Not`, a lowercase `and`, or `&` as an
 * operator (`Bar Or D`, `Centers for Disease Control and Prevention`), so those
 * stay part of an author; it always reads `OR`, `AND`, `NOT`, `or`, `not`, and
 * `|` as operators. No language is named by an operator, and a list of them is
 * written with commas, semicolons, or slashes, but for `Greek, Modern`, the one
 * name in PubMed's language index holding a comma.
 */
const BOOLEAN_FIELDS = {
  Author: {
    tokens: /"[^"]*"|\[[^[\]()"]*\]|[()|"[\]]|[^\s()|"[\]]+/gu,
    operator: /^(?:AND|OR|or|NOT|not|\|)$/,
  },
  Language: {
    tokens:
      /"[^"]*"|\[[^[\]()"]*\]|greek\s*,\s*modern(?![\p{L}\p{N}])|[()|&,;/"[\]]|[^\s()|&,;/"[\]]+/giu,
    operator: /^(?:and|or|not|[|&,;/])$/i,
  },
} as const satisfies Record<BooleanField, { tokens: RegExp; operator: RegExp }>;

/** Tokens that separate the entries of a language list. */
const LIST_SEPARATORS = new Set([',', ';', '/']);

/** The operator each symbol stands for in PubMed's query syntax. */
const SYMBOL_OPERATORS = new Map<string, Operator>([
  ['|', 'OR'],
  ['&', 'AND'],
]);

/** An operator word with text on both sides, or `&`, that a name keeps as text. */
const INNER_OPERATOR = /[\p{L}\p{N}][^\p{L}\p{N}]+(?:and|or|not)[^\p{L}\p{N}]+[\p{L}\p{N}]|&/iu;

/** An operator word that opens a name (`Or CM`). */
const LEADING_OPERATOR = /^(?:and|or|not)(?![\p{L}\p{N}])/iu;

interface Token {
  readonly kind: 'text' | 'quoted' | 'tag' | 'operator' | 'close';
  readonly start: number;
  readonly text: string;
}

/** An opening parenthesis, with what is learned about its group as it is read. */
interface OpenToken {
  close?: Token;
  readonly kind: 'open';
  readonly start: number;
  /** The field tag written after the group, `(a OR b)[1au]`, which each name in it takes. */
  tag?: string;
  readonly text: '(';
}

/** An operator between two names or groups. */
interface AppliedOperator {
  readonly kind: 'applied';
  readonly operator: Operator;
}

type Item = Token | OpenToken | AppliedOperator;

/**
 * The tokens of `value`, without what PubMed would let act outside the filter or
 * read as nothing: an unpaired double quote, which would pair with the next
 * filter's, an unmatched parenthesis, and a pair with no name in it. `dropped`
 * says whether any was left out. Linear in `value`.
 */
function readTokens(
  value: string,
  field: BooleanField,
): { tokens: (Token | OpenToken)[]; dropped: boolean } {
  const { tokens: pattern, operator } = BOOLEAN_FIELDS[field];
  const tokens: (Token | OpenToken)[] = [];
  /** Each open parenthesis, with its index in `tokens` and the name tokens read before it. */
  const open: { token: OpenToken; index: number; named: number }[] = [];
  let named = 0;
  let dropped = false;
  for (const { 0: text, index: start } of value.matchAll(pattern)) {
    if (text === '"') {
      dropped = true;
    } else if (text === '(') {
      const token: OpenToken = { kind: 'open', start, text };
      open.push({ token, index: tokens.length, named });
      tokens.push(token);
    } else if (text === ')') {
      const opener = open.pop();
      if (opener === undefined) {
        dropped = true;
      } else if (opener.named === named) {
        tokens.length = opener.index;
        dropped = true;
      } else {
        opener.token.close = { kind: 'close', start, text };
        tokens.push(opener.token.close);
      }
    } else if (operator.test(text)) {
      tokens.push({ kind: 'operator', start, text });
    } else {
      const tagged = text.startsWith('[') && fieldTagKind(text.slice(1, -1));
      const kind = tagged ? 'tag' : text.startsWith('"') ? 'quoted' : 'text';
      tokens.push({ kind, start, text });
      named += 1;
    }
  }
  if (open.length === 0) return { tokens, dropped };
  return {
    tokens: tokens.filter((token) => token.kind !== 'open' || token.close !== undefined),
    dropped: true,
  };
}

/**
 * The one operator a run of them between two names applies, or `undefined` when
 * it holds a NOT that PubMed would drop. A list separator gives way to a NOT
 * beside it and otherwise means OR, so `a, or b`, `a, and b`, and `a and/or b`
 * are each a list. In a value that is a `list`, one a separator splits, an `and`
 * or `&` ends it (`a, b and c`) and means OR as well; a capital `AND` still
 * applies. PubMed drops the NOT of `a AND NOT b`; here it applies.
 */
function runOperator(run: readonly Token[], list: boolean): Operator | undefined {
  const separated = run.some(({ text }) => LIST_SEPARATORS.has(text));
  const operators = run
    .filter(({ text }) => !LIST_SEPARATORS.has(text))
    .map(({ text }) => SYMBOL_OPERATORS.get(text) ?? (text.toUpperCase() as Operator));
  const negations = operators.filter((operator) => operator === 'NOT').length;
  const alternatives = operators.includes('OR');
  if (negations > 0) return negations === 1 && !alternatives ? 'NOT' : undefined;
  const endsList = list && !run.some(({ text }) => text === 'AND');
  return separated || alternatives || endsList ? 'OR' : 'AND';
}

/**
 * The tokens with every operator resolved, or `undefined` when a NOT has no name
 * right before it. An operator word with nothing to combine on one side is text
 * (the author `Or R`), but for an AND or OR in `language`, which no language is
 * named; that and a symbol there are dropped. A pair of parentheses with no
 * applied operator inside it is dropped too, so `Liu (David) R` stays one name.
 * `applied` counts the operators. Linear in the tokens.
 */
function resolveOperators(
  tokens: readonly (Token | OpenToken)[],
  field: BooleanField,
): { items: Item[]; applied: number; dropped: boolean } | undefined {
  const items: (Item | undefined)[] = [];
  const list = tokens.some(({ kind, text }) => kind === 'operator' && LIST_SEPARATORS.has(text));
  /** Each open group, with its index in `items` and the operators applied before it. */
  const groups: { opener: OpenToken; index: number; applied: number }[] = [];
  /** The group the token before this one closed, when an operator applies inside it. */
  let closed: OpenToken | undefined;
  let applied = 0;
  let dropped = false;
  let i = 0;
  for (let token = tokens[i]; token; token = tokens[++i]) {
    const tagTarget = closed;
    closed = undefined;
    if (token.kind === 'open') {
      groups.push({ opener: token, index: items.length, applied });
      items.push(token);
    } else if (token.kind === 'close') {
      const group = groups.pop();
      if (group?.applied === applied) {
        items[group.index] = undefined;
      } else {
        items.push(token);
        closed = group?.opener;
      }
    } else if (token.kind === 'tag' && tagTarget) {
      tagTarget.tag = token.text.slice(1, -1);
    } else if (token.kind !== 'operator') {
      items.push(token);
    } else {
      const run = [token];
      const before = tokens[i - 1];
      let after = tokens[i + 1];
      while (after?.kind === 'operator') {
        run.push(after);
        i += 1;
        after = tokens[i + 1];
      }
      const follows = before !== undefined && before.kind !== 'open';
      const precedes = after !== undefined && after.kind !== 'close';
      if (follows && precedes) {
        const operator = runOperator(run, list);
        if (operator === undefined) return;
        items.push({ kind: 'applied', operator });
        applied += 1;
        continue;
      }
      const negates = ({ text }: Token) => text.toUpperCase() === 'NOT';
      if (precedes && run.some(negates)) return;
      for (const word of run) {
        const { start, text } = word;
        const isText =
          !LIST_SEPARATORS.has(text) &&
          !SYMBOL_OPERATORS.has(text) &&
          (field === 'Author' || negates(word));
        if (isText) items.push({ kind: 'text', start, text });
        else dropped = true;
      }
    }
  }
  return { items: items.filter((item) => item !== undefined), applied, dropped };
}

/**
 * Whether PubMed has nothing to search for in one name or phrase of the filter on
 * `field`, sent under the field tag `tag`, once the words it cannot read are out:
 * no letter or digit is left or, for an author, only initials, which it would search
 * alone (`李 J` as every author indexed `J`). A word in Greek letters counts as one of
 * them where the filter searches its own index, which holds no name written that way.
 * Under another field tag it is sent, since a group or an investigator can be listed by one
 * (`ΕΥΖΗΝ Study Group[cn]`). False whenever PubMed reads every word. Linear in
 * `text`. (#377)
 */
function isUnsearchable(text: string, field: string, tag: string): boolean {
  const author = field === 'Author' && isAuthorNameTag(tag);
  const { dropped, left } = readableText(text, { noGreekWords: author || tag === field });
  if (dropped.length === 0) return false;
  return author ? isInitials(left) : !/[\p{L}\p{N}]/u.test(left);
}

/** The tokens' text, with one space wherever the value had anything between two of them. */
function joinTokens(tokens: readonly Pick<Token, 'start' | 'text'>[]): string {
  let text = '';
  let end = 0;
  for (const token of tokens) {
    text += text === '' || token.start === end ? token.text : ` ${token.text}`;
    end = token.start + token.text.length;
  }
  return text;
}

/**
 * One name with its field tag: its own when it ends in one, `tag` otherwise. A
 * name that keeps an operator word as text is parenthesized, so whichever way
 * PubMed reads the word it acts on this name alone. `undefined` for a name that
 * starts with NOT in any case but `Not`, which can be a surname: how PubMed read
 * that is {@link authorReadAsExclusion}'s. `text` is the name as sent when that is
 * not its tokens joined, and `searched` the field tag it is sent under. A name in
 * `quoted` is sent in double quotes. Linear in the tokens.
 */
function taggedName(
  tokens: readonly Token[],
  tag: string,
  quoted: ReadonlySet<string>,
  text = joinTokens(tokens),
): { clause: string; name: string; searched: string } | undefined {
  const last = tokens.at(-1);
  const tagged = tokens.length > 1 && last?.kind === 'tag';
  const words = tagged ? tokens.slice(0, -1) : tokens;
  const [first, ...rest] = words;
  if (rest.length > 0 && first?.text !== 'Not' && first?.text.toLowerCase() === 'not') return;
  const name = joinTokens(words);
  const searched = tagged ? last.text.slice(1, -1) : tag;
  if (quoted.has(name)) return { clause: `${inQuotes(name)}[${searched}]`, name, searched };
  const clause = tagged ? text : `${text}[${tag}]`;
  const unquoted = words.map((word) => (word.kind === 'quoted' ? 'x' : word.text)).join(' ');
  return { clause: INNER_OPERATOR.test(unquoted) ? `(${clause})` : clause, name, searched };
}

/**
 * The clause an `author` or `language` value becomes. A value with no operator
 * between two names is one name, sent as written with the field tag after it. Any
 * other becomes one parenthesized group with each name tagged and the operators
 * in order, which PubMed applies left to right, the value's own parentheses kept
 * where they group (`(Liu DR[Author] OR Kim JS[Author])`). Text in double quotes
 * is never split, and each name in `quoted` is put in them, every other one and the
 * operators staying as they are. (#388) Linear in the value, and iterative, so nesting
 * has no depth limit.
 */
export function booleanFilterClause(
  written: string,
  field: BooleanField,
  quoted: ReadonlySet<string> = new Set(),
): BooleanFilter {
  const value = asciiSyntax(written);
  const read = readTokens(value, field);
  const resolved = resolveOperators(read.tokens, field);
  if (!resolved) return { kind: 'negated' };
  const { items, applied } = resolved;

  if (applied === 0) {
    // With no group left, every item is a token of the one name.
    const tokens = items.filter((item) => item.kind !== 'open' && item.kind !== 'applied');
    // Nothing but operators: no name to search, so they are contained as sent.
    if (tokens.length === 0) {
      const text = value.replace(/["()]/g, ' ').trim();
      const contained = `(${text}[${field}])`;
      return { kind: 'clause', clause: contained, clauses: [contained], names: [text] };
    }
    // Parentheses around a name are left out. PubMed reads the field tag after them only
    // when the search holds no others, and one inside them only when nothing follows it.
    const unwrapped = tokens.length < read.tokens.length;
    const single = taggedName(
      tokens,
      field,
      quoted,
      read.dropped || resolved.dropped || unwrapped ? undefined : value,
    );
    if (!single) return { kind: 'negated' };
    const { clause, name, searched } = single;
    return isUnsearchable(name, field, searched)
      ? { kind: 'unsearchable', names: [name] }
      : { kind: 'clause', clause, clauses: [clause], names: [name] };
  }

  // Parentheses around the whole value are the filter's own group already.
  let first = 0;
  let last = items.length - 1;
  let tag: string = field;
  for (
    let outer = items[first];
    outer?.kind === 'open' && outer.close === items[last];
    outer = items[first]
  ) {
    tag = outer.tag ?? tag;
    first += 1;
    last -= 1;
  }

  const names: string[] = [];
  const clauses: string[] = [];
  const unsearchable: string[] = [];
  /** The field tag of each group being written, innermost last. */
  const tags = [tag];
  let clause = '';
  let name: Token[] = [];
  /** Whether what was written last is a name or a group, which PubMed ANDs with the next. */
  let operand = false;
  const write = (text: string) => {
    clause += operand ? ` AND ${text}` : text;
  };
  const endName = (): boolean => {
    if (name.length === 0) return true;
    const single = taggedName(name, tags.at(-1) ?? field, quoted);
    if (!single) return false;
    // Next to an operator, a name's first word would join it.
    const alone = LEADING_OPERATOR.test(single.name) ? `(${single.clause})` : single.clause;
    write(alone);
    clauses.push(alone);
    names.push(single.name);
    if (isUnsearchable(single.name, field, single.searched)) unsearchable.push(single.name);
    operand = true;
    name = [];
    return true;
  };
  for (const item of items.slice(first, last + 1)) {
    if (item.kind === 'text' || item.kind === 'quoted' || item.kind === 'tag') {
      name.push(item);
      continue;
    }
    if (!endName()) return { kind: 'negated' };
    if (item.kind === 'open') {
      write('(');
      operand = false;
      tags.push(item.tag ?? tags.at(-1) ?? field);
    } else if (item.kind === 'close') {
      clause += ')';
      operand = true;
      tags.pop();
    } else if (item.kind === 'applied') {
      clause += ` ${item.operator} `;
      operand = false;
    }
  }
  if (!endName()) return { kind: 'negated' };
  return unsearchable.length > 0
    ? { kind: 'unsearchable', names: unsearchable }
    : { kind: 'clause', clause: `(${clause})`, clauses, names };
}

/** A name whose first word is `Not`. */
const OPENS_WITH_NOT = /^not[^\p{L}\p{N}]/iu;

/** The word "not" searched for in a `QueryTranslation`. */
const NOT_AS_WORD = /"not"\[all fields\]/i;

/**
 * The first of an author filter's `names` whose opening `Not` PubMed did not read
 * as a surname. Its author index decides: `Not Christelle` is an author, while
 * `Not Smith` becomes a search for the word "Not" and the author Smith, which is
 * neither that author nor an exclusion. What ESearch reports shows which one ran.
 * It writes a name it kept whole as one term (`not, christelle[Author]`). It drops
 * a name whose last word it does not know, and lists that word as not found, with
 * or without the `Not` (`Qqqqx` of `Not Garcia Qqqqx`). Any other name is split,
 * however PubMed reorders, expands, or respells the rest of it, one with an
 * unknown word before its last included (`Not Qqqqx Garcia`). Linear in the names
 * and the report. (#363, #376)
 */
export function authorReadAsExclusion(
  names: readonly string[],
  { errorList, queryTranslation }: Pick<ESearchResult, 'errorList' | 'queryTranslation'>,
): string | undefined {
  if (!NOT_AS_WORD.test(queryTranslation)) return;
  const unknown = new Set((errorList?.PhraseNotFound ?? []).map(nameKey).filter(Boolean));
  const whole = new Set([
    ...queryTranslation
      .split(/[()[\]]/)
      .map((term) => nameKey(term.replace(/^\s*(?:AND|OR|NOT)\s/, ''))),
    ...[...unknown].flatMap((key) => [key, `not${key}`]),
  ]);
  const dropped = (name: string) => unknown.has(nameKey(name.trimEnd().split(/\s/).at(-1) ?? ''));
  return names.find(
    (name) => OPENS_WITH_NOT.test(name) && !whole.has(nameKey(name)) && !dropped(name),
  );
}

/** A field tag that ends a value (`"Asthma"[mh]`), with the text before it. */
const CLOSING_BRACKET = /\[([^[\]]*)\]\s*$/;

/**
 * `value` as a quoted filter sends it: with no double quote, straight or curly,
 * since one inside the clause's own quotes would end them (`Lancet" OR "BMJ`).
 */
export function withoutQuotes(value: string): string {
  return asciiSyntax(value).replaceAll('"', '');
}

/**
 * A {@link withoutQuotes} value as the phrase it searches for and the field tag that
 * searches it: `tag`, or the one the value ends in, such as the `[mh]` of a
 * `searchTerm` from `pubmed_lookup_mesh`. Linear in `value`.
 */
function taggedPhrase(value: string, tag: string): { phrase: string; searched: string } {
  const bracket = CLOSING_BRACKET.exec(value);
  const ownTag = bracket?.[1] ?? '';
  const phrase = value.slice(0, bracket?.index).trimEnd();
  return phrase !== '' && fieldTagKind(ownTag)
    ? { phrase, searched: ownTag }
    : { phrase: value, searched: tag };
}

/** The clause a {@link withoutQuotes} value becomes: one quoted phrase under its field tag. Linear in `value`. */
export function quotedFilterClause(value: string, tag: string): string {
  const { phrase, searched } = taggedPhrase(value, tag);
  return `"${phrase}"[${searched}]`;
}

/**
 * Whether PubMed has nothing to search for in a {@link withoutQuotes} value of the
 * filter that searches `tag`, by the rule for an author's name but for the initials.
 * It would leave the whole clause out. (#377) Linear in `value`.
 */
export function isUnsearchablePhrase(value: string, tag: string): boolean {
  const { phrase, searched } = taggedPhrase(value, tag);
  return isUnsearchable(phrase, tag, searched);
}
