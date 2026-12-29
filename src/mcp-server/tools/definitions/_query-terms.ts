/**
 * @fileoverview Which terms a PubMed query holds and which field tag PubMed reads for each.
 * A tag acts on the one term before it. After parentheses it reaches the last term in them,
 * and only when they hold no operator and are the one pair in the whole search, as ESearch
 * answered on 2026-12-28: `(lung cancer)[ti] AND smoking[ti]` searches titles, while
 * `(cancer AND tumor)[ti]` and `(lung cancer)[ti] AND (smoking)[ti]` search every field.
 * ESearch then names the tag in `FieldNotFound`, in its XML alone.
 * @module src/mcp-server/tools/definitions/_query-terms
 */

import { fieldTagKind } from '@/services/ncbi/field-tags.js';
import { asciiSyntax } from './_letters.js';

/** The parts of a query: a quoted phrase, a bracket, a parenthesis, and the text between them. */
const TOKENS = /"[^"]*"|\[[^[\]]*\]|[()]|[^"[\]()]+|["[\]]/g;

/** An operator between two terms. */
const OPERATORS = /(?<![\p{L}\p{N}])(?:AND|OR|NOT)(?![\p{L}\p{N}])|[|&]/giu;

/** A stretch of the query, by its offsets. */
export interface Span {
  end: number;
  start: number;
}

/** A pair of parentheses. */
interface Group {
  /** Whether it holds an operator, so that PubMed ignores a field tag after it. */
  compound: boolean;
  outer: Group | undefined;
}

interface Token extends Span {
  /** The parentheses it is directly in. */
  group: Group | undefined;
  kind: 'phrase' | 'bracket' | 'open' | 'close' | 'text';
}

/** What a token is, by its text. A quote or bracket nothing pairs with is text. */
function tokenKind(text: string): Token['kind'] {
  if (text === '(') return 'open';
  if (text === ')') return 'close';
  if (text.length > 1 && text.startsWith('"')) return 'phrase';
  return text.length > 1 && text.startsWith('[') ? 'bracket' : 'text';
}

/**
 * The tokens of `query` as PubMed reads them, without blank text or a `)` that closes
 * nothing. Linear in `query`.
 */
function readTokens(query: string): Token[] {
  const tokens: Token[] = [];
  let group: Group | undefined;
  // A look-alike and what it stands for are one character each, so the offsets hold.
  for (const { 0: text, index: start } of asciiSyntax(query).matchAll(TOKENS)) {
    const kind = tokenKind(text);
    if (text.trim() === '' || (kind === 'close' && !group)) continue;
    if (group && kind === 'text' && text.search(OPERATORS) >= 0) group.compound = true;
    tokens.push({ kind, start, end: start + text.length, group });
    if (kind === 'open') group = { compound: false, outer: group };
    else if (kind === 'close') group = group?.outer;
  }
  return tokens;
}

/** Whether a token of `query` is a bracket PubMed knows as a field tag. */
const fieldTagTest =
  (query: string) =>
  (token: Token | undefined): token is Token =>
    token?.kind === 'bracket' &&
    fieldTagKind(query.slice(token.start + 1, token.end - 1)) !== undefined;

/** The field tag PubMed reads after the only parentheses in `query`, whose tokens are `tokens`. */
function pairTagIn(query: string, tokens: readonly Token[]): Token | undefined {
  const closes = tokens.flatMap(({ kind }, index) => (kind === 'close' ? [index] : []));
  const [close = -1] = closes;
  if (closes.length !== 1 || tokens[close]?.group?.compound) return;
  const after = tokens[close + 1];
  return fieldTagTest(query)(after) ? after : undefined;
}

/**
 * Whether PubMed reads a field tag after parentheses in `query`, as `(heart failure)[ti]`,
 * which any other pair in the search would turn off. Linear in `query`.
 */
export const tagsParentheses = (query: string): boolean =>
  pairTagIn(query, readTokens(query)) !== undefined;

/** A quoted phrase, or the words between two operators. */
interface Term extends Span {
  /**
   * Whether it is a phrase that a pair joined by OR, in parentheses, can replace. None is
   * where the query's one other pair takes a field tag, which that would turn off, but for
   * the term the tag is on: it moves to that one.
   */
  doubles: boolean;
  quoted: boolean;
  /** The bracket PubMed reads as its field tag. */
  tag: Span | undefined;
}

/**
 * The terms of `query`. A field tag is the bracket right after a term or, for the last term
 * in the only parentheses, right after those (`("a b")[ti]`). PubMed takes any
 * bracket after a phrase for its tag, one it does not know included, and searches the text
 * of any other that is no field tag (`[μCT]`). Linear in `query`.
 */
export function readTerms(query: string): Term[] {
  const tokens = readTokens(query);
  const isFieldTag = fieldTagTest(query);
  const pairTag = pairTagIn(query, tokens);

  const terms: Term[] = [];
  for (const [index, token] of tokens.entries()) {
    const { kind, start, end } = token;
    const next = tokens[index + 1];
    const isLast = next?.kind === 'close';
    const tagOf = (own: boolean) => (own ? next : isLast ? pairTag : undefined);
    if (kind === 'phrase') {
      const doubles = pairTag === undefined || isLast;
      terms.push({ start, end, doubles, quoted: true, tag: tagOf(next?.kind === 'bracket') });
    } else if (kind === 'text') {
      const text = query.slice(start, end);
      let from = 0;
      const cut = (to: number, tag?: Span) => {
        const words = text.slice(from, to);
        if (words.trim() === '') return;
        const at = start + from + words.length - words.trimStart().length;
        const end = at + words.trim().length;
        terms.push({ start: at, end, doubles: false, quoted: false, tag });
      };
      for (const { 0: operator, index: at } of text.matchAll(OPERATORS)) {
        cut(at);
        from = at + operator.length;
      }
      cut(text.length, tagOf(isFieldTag(next)));
    } else if (kind === 'bracket' && !isFieldTag(token)) {
      terms.push({ start: start + 1, end: end - 1, doubles: false, quoted: false, tag: undefined });
    }
  }
  return terms;
}
