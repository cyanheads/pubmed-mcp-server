/**
 * @fileoverview How a caller's `query` is sent when it holds the micro sign `µ`
 * (U+00B5) or the Greek letter `μ` (U+03BC), which look the same. Records print either,
 * and PubMed indexes them apart: it drops the sign, so `10 µg/mL` is indexed and searched
 * as `10 g/mL`, and writes the letter as `mu`, so `10 μg/mL` is `10 mug/mL`. A search typed
 * with one misses the records that print the other. {@link spellQuery} sends an amount in
 * quotes, in grams, metres, moles, or molar, both ways and any other mu as the letter, and
 * says what that finds or misses. (#396)
 * @module src/mcp-server/tools/definitions/_micro-sign
 */

import { McpError } from '@cyanheads/mcp-ts-core/errors';
import { fieldTagKind, holdsRecordText } from '@/services/ncbi/field-tags.js';
import { clauseKey, greekMu, ordinaryLetters } from './_letters.js';
import { readTerms, type Span } from './_query-terms.js';
import { markdownCodeSpan } from './_text.js';

const MICRO_SIGN = '\u00b5';
const GREEK_MU = '\u03bc';
const EITHER = /[\u00b5\u03bc]/g;

/** A run of Greek letters with their accents, the micro sign read as one of them. */
const GREEK_RUN = /[\p{Script=Greek}\p{M}\u00b5]+/gu;

/**
 * Whether a {@link GREEK_RUN} is a mu that is a symbol, alone (`μg`, `μ-opioid`) or beside
 * one other (`μΩ`, `Δμ`), and not a letter of a Greek word (`αμγ`).
 */
const isSymbol = (run: string) =>
  run.search(EITHER) >= 0 && (run.match(/\p{L}/gu)?.length ?? 0) < 3;

const holdsMu = (text: string) => (text.match(GREEK_RUN) ?? []).some(isSymbol);

/** `text` with each mu that is a symbol written as `mu`, and one in a Greek word as the letter. */
const respelled = (text: string, mu: string) =>
  text.replace(GREEK_RUN, (run) => (isSymbol(run) ? run.replace(EITHER, mu) : greekMu(run)));

/**
 * An amount in grams, metres, moles, or molar: a number, spaces or hyphens, and the unit.
 * Publishers' pages put a zero-width space in that gap. A number before any other unit is
 * common without the mu, so the micro sign there finds little else: of 12,020 records with
 * `20 s`, 2 in 100 print `20 µs`, and the Greek letter finds 299. So is one before a unit
 * that a wildcard ends: `10 µM*` runs as `10 m*`, which `10 months` and `10 mg` match, and
 * both spellings find 654,153 records where the Greek letter finds 30,378.
 */
const AMOUNT =
  /\p{N}[\s\p{Pd}\p{Cf}\u2212]*[\u00b5\u03bc](?:[gG]m?|[mM](?:ol(?:es?|ar)?)?)(?![\p{L}*])/u;

/** Each {@link AMOUNT} among unquoted words, from the start of its number to the end of its unit. */
const WHOLE_AMOUNT = new RegExp(`(?<![\\p{N}.,])[\\p{N}.,]*${AMOUNT.source}\\S*`, 'gu');

/** The punctuation after an unquoted unit, and before its number. */
const AROUND_AMOUNT = /^[.,]+|(?<=[\p{L}\p{N}*])[^\p{L}\p{N}*]+$/gu;

/** A hyphen that joins nothing once the mu beside it is gone (`-opioid`). */
const LOOSE_HYPHEN = /(?<![\p{L}\p{N}])\p{Pd}|\p{Pd}(?![\p{L}\p{N}])/gu;

/** `text` with no mu, as PubMed indexes it where a record prints the micro sign. */
const withoutMu = (text: string) =>
  respelled(text, '').replace(LOOSE_HYPHEN, ' ').replace(/\s+/g, ' ').trim();

/** `query` as it is sent to PubMed. */
export interface SpelledQuery {
  /** What the search finds or misses for how its mu was sent; none when nothing needs saying. */
  notice?: string;
  /** The same with the Greek letter alone, for a `text` in both spellings that PubMed refuses. */
  shorter?: SpelledQuery;
  text: string;
}

/** A term that holds a mu, as the notice names it. */
interface MuTerm {
  /** As the caller wrote it, with its field tag. */
  clause: string;
  /** With `mu` for its mu, which finds the Greek letter alone. */
  greekOnly: string;
  /** What a record that prints no mu prints. */
  plain: string;
  /** The searches that find it where a record prints the micro sign. */
  signSearches: string[];
}

/** The term `words` as the notice names it, `tag` being its field tag in brackets, if any. */
function muTerm(words: string, quoted: boolean, tag: string): MuTerm {
  const inner = quoted ? words.slice(1, -1) : words;
  const plain = withoutMu(inner);
  // An unquoted amount finds the sign once it is in quotes, where it is sent both ways.
  const amounts = quoted ? [] : (inner.match(WHOLE_AMOUNT) ?? []);
  const phrases = amounts.map((amount) => `"${amount.replace(AROUND_AMOUNT, '')}"`);
  const rest = quoted ? `"${plain}"` : plain;
  const searches = phrases.length > 0 ? phrases : /[\p{L}\p{N}]/u.test(plain) ? [rest] : [];
  return {
    clause: `${words}${tag}`,
    greekOnly: `${respelled(words, 'mu')}${tag}`,
    plain: plain.replaceAll('*', ''),
    signSearches: searches.map((search) => `${search}${tag}`),
  };
}

/** Each of `values` once, as code spans, with the verb form for how many there are. */
function listed(values: readonly string[], one = '', many = ''): string {
  const unique = [...new Set(values)];
  return `${unique.map(markdownCodeSpan).join(', ')}${unique.length === 1 ? one : many}`;
}

/** The sentence for the amounts searched in both spellings. */
function bothSentence(terms: readonly MuTerm[]): string {
  const subject = listed(
    terms.map(({ clause }) => clause),
    ' was',
    ' were each',
  );
  return `${subject} searched with both the micro sign \`${MICRO_SIGN}\`, which PubMed drops, and the Greek letter \`${GREEK_MU}\`, which it reads as \`mu\`, so records that print ${listed(terms.map(({ plain }) => plain))} match too; for the Greek letter alone, search ${listed(terms.map(({ greekOnly }) => greekOnly))}.`;
}

/** The sentence for the terms searched with the Greek letter alone. */
function greekSentence(terms: readonly MuTerm[]): string {
  const subject = listed(
    terms.map(({ clause }) => clause),
    ' was',
    ' were',
  );
  const searches = terms.flatMap(({ signSearches }) => signSearches);
  const finds =
    searches.length > 0 ? `; ${listed(searches, ' finds', ' find')} them, among others` : '';
  return `${subject} searched with the Greek letter \`${GREEK_MU}\`, which can miss records that print the micro sign \`${MICRO_SIGN}\`, since PubMed indexes those without it${finds}.`;
}

/**
 * `written` as it is sent to PubMed, its letters in another style made ordinary
 * ({@link ordinaryLetters}), with what to say about its mu:
 *
 * - An amount in quotes (`"10 µg/mL"[tiab]`), in a unit {@link AMOUNT} names, goes out in both
 *   spellings, as one group with the phrase's field tag on each:
 *   `("10 µg/mL"[tiab] OR "10 μg/mL"[tiab])`. Where that group would turn off a field tag
 *   after other parentheses, it goes out as the next one does.
 * - Any other mu goes out as the Greek letter. The sign there would be too broad: PubMed
 *   reads `µ-opioid receptor` as `opioid receptor`, `µCT` as `CT`, and `20 µs` as `20 s`.
 * - In an indexed field, such as MeSH, it goes out as the letter with nothing said, since
 *   the index spells the letter out.
 * - A query that already holds both characters is sent as written.
 *
 * Text with no mu is sent as {@link ordinaryLetters} gives it. Linear in `written`.
 */
export function spellQuery(written: string): SpelledQuery {
  const text = ordinaryLetters(written);
  if (text.search(EITHER) < 0) return { text };
  if (written.includes(MICRO_SIGN) && written.includes(GREEK_MU)) return { text };

  const both: MuTerm[] = [];
  const greek: MuTerm[] = [];
  let spelled = '';
  let sent = 0;
  const send = ({ start, end }: Span, replacement: string) => {
    spelled += greekMu(text.slice(sent, start)) + replacement;
    sent = end;
  };
  for (const { start, end, doubles, quoted, tag: bracket } of readTerms(text)) {
    const words = text.slice(start, end);
    if (!holdsMu(words)) continue;
    const tag = bracket ? text.slice(bracket.start, bracket.end) : '';
    const field = tag.slice(1, -1);
    if (fieldTagKind(field) && !holdsRecordText(field)) continue;
    const term = muTerm(words, quoted, tag);
    if (!doubles || !AMOUNT.test(words)) {
      greek.push(term);
      continue;
    }
    both.push(term);
    send({ start, end }, `(${respelled(words, MICRO_SIGN)}${tag} OR ${greekMu(words)}${tag})`);
    if (bracket) send(bracket, '');
  }

  const all = [...both, ...greek];
  const greekOnly: SpelledQuery = {
    text: greekMu(text),
    ...(all.length > 0 && { notice: greekSentence(all) }),
  };
  if (both.length === 0) return greekOnly;
  const sentences = [bothSentence(both), ...(greek.length > 0 ? [greekSentence(greek)] : [])];
  return {
    text: spelled + greekMu(text.slice(sent)),
    notice: sentences.join(' '),
    shorter: greekOnly,
  };
}

/**
 * Runs a search of `query`, once more with the Greek letter alone when PubMed refuses the
 * text in both spellings: each amount in it adds an operator, and its length again. `sent`
 * is the one that ran. Any other failure is the search's own.
 */
export async function runSpelled<T>(
  query: SpelledQuery,
  search: (text: string) => Promise<T>,
): Promise<{ result: T; sent: SpelledQuery }> {
  try {
    return { result: await search(query.text), sent: query };
  } catch (error: unknown) {
    const refused = error instanceof McpError && error.data?.reason === 'ncbi_query_refused';
    if (!refused || !query.shorter) throw error;
    return { result: await search(query.shorter.text), sent: query.shorter };
  }
}

/**
 * `unmatched` without each clause whose phrase `query` holds in both spellings of its mu and
 * whose other spelling is not `unmatched` too: the pair did contribute results. `query` is
 * the text sent, and the clauses are in ESearch's spelling. Linear in both.
 */
export function withoutHalfMatched(unmatched: readonly string[], query: string): string[] {
  if (unmatched.length === 0 || !query.includes(MICRO_SIGN) || !query.includes(GREEK_MU)) {
    return [...unmatched];
  }
  const phrases = readTerms(query).flatMap(({ start, end, quoted, tag }) => {
    const words = query.slice(start, end);
    if (!quoted || words.search(EITHER) < 0) return [];
    const field = tag ? query.slice(tag.start, tag.end) : '';
    const letter = clauseKey(respelled(words, GREEK_MU) + field);
    return [{ letter, sign: words.includes(MICRO_SIGN) ? clauseKey(words + field) : undefined }];
  });
  const withLetter = new Set(phrases.flatMap(({ letter, sign }) => (sign ? [] : [letter])));
  const otherSpelling = new Map<string, string>();
  for (const { letter, sign } of phrases) {
    if (sign && withLetter.has(letter)) otherSpelling.set(sign, letter).set(letter, sign);
  }
  const reported = new Set(unmatched.map(clauseKey));
  return unmatched.filter((clause) => {
    const other = otherSpelling.get(clauseKey(clause));
    return other === undefined || reported.has(other);
  });
}
