/**
 * @fileoverview How PubMed writes text back in ASCII. ESearch reports a search
 * in its own spelling (`Müller` as `Muller`, `Alzheimer’s` as `Alzheimer's`,
 * `TNF-α` as `TNF-alpha`), so whatever compares that report with the caller's
 * text folds both here first. It also reads curly quotes and full-width brackets
 * as query syntax, which {@link asciiSyntax} makes plain before a filter value is
 * parsed. (#376) Letters of any script but Latin and Greek it drops before it
 * searches; {@link readableText} says which words lose them and what is left.
 * (#377) It also drops Latin and Greek letters in another style (`𝐀`, `Ⅱ`, `㎎`),
 * which {@link ordinaryLetters} makes ordinary before they are sent. (#393)
 * @module src/mcp-server/tools/definitions/_letters
 */

/** Latin letters Unicode gives no decomposition, as PubMed writes them. */
const PLAIN_LETTERS: ReadonlyMap<string, string> = new Map([
  ['ø', 'o'],
  ['ł', 'l'],
  ['đ', 'd'],
  ['ð', 'd'],
  ['ı', 'i'],
  ['ß', 'ss'],
  ['æ', 'ae'],
  ['œ', 'oe'],
  ['þ', 'th'],
  ['ŋ', 'n'],
  ['ħ', 'h'],
  ['ŧ', 't'],
  ['ĸ', 'q'],
  ['ə', 'a'],
  ['ǝ', 'e'],
  ['ɛ', 'e'],
  ['ɔ', 'o'],
  ['ɓ', 'b'],
  ['ɗ', 'd'],
  ['ɖ', 'd'],
  ['ƒ', 'f'],
  ['ƙ', 'k'],
  ['ɲ', 'n'],
  ['ʋ', 'v'],
  ['ƴ', 'y'],
  ['ɨ', 'i'],
  ['ɪ', 'i'],
  ['ʉ', 'u'],
]);

/** Greek letters, which PubMed writes as their names. */
const GREEK_LETTERS: ReadonlyMap<string, string> = new Map([
  ['α', 'alpha'],
  ['β', 'beta'],
  ['γ', 'gamma'],
  ['δ', 'delta'],
  ['ε', 'epsilon'],
  ['ζ', 'zeta'],
  ['η', 'eta'],
  ['θ', 'theta'],
  ['ι', 'iota'],
  ['κ', 'kappa'],
  ['λ', 'lambda'],
  ['μ', 'mu'],
  ['ν', 'nu'],
  ['ξ', 'xi'],
  ['ο', 'omicron'],
  ['π', 'pi'],
  ['ρ', 'rho'],
  ['σ', 'sigma'],
  ['ς', 'sigma'],
  ['τ', 'tau'],
  ['υ', 'upsilon'],
  ['φ', 'phi'],
  ['χ', 'chi'],
  ['ψ', 'psi'],
  ['ω', 'omega'],
]);

const LATIN_LETTER = new RegExp(`[${[...PLAIN_LETTERS.keys()].join('')}]`, 'g');
const GREEK_LETTER = new RegExp(`[${[...GREEK_LETTERS.keys()].join('')}]`, 'g');

/** Characters PubMed reads as the query syntax each one resembles. */
const SYNTAX_LOOKALIKES: ReadonlyMap<string, string> = new Map([
  ...Array.from('«»“”„″‶❝❞❮❯＂', (quote) => [quote, '"'] as const),
  ['（', '('],
  ['）', ')'],
  ['［', '['],
  ['］', ']'],
  ['＆', '&'],
  ['，', ','],
  ['；', ';'],
  ['／', '/'],
]);
const SYNTAX_LOOKALIKE = new RegExp(`[${[...SYNTAX_LOOKALIKES.keys()].join('')}]`, 'g');

/**
 * `text` in lower case with every Latin letter plain: accents dropped, and the
 * letters that carry none split or replaced as PubMed does (`ß` as `ss`). Marks
 * are stripped before normalization as well as after it, which keeps the fold
 * linear in the length of the text. Lower case comes last, since a letter in
 * another style (`𝐒`) has none until normalization makes it an ordinary one.
 */
export function plainLetters(text: string): string {
  return text
    .replace(/\p{M}/gu, '')
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(LATIN_LETTER, (letter) => PLAIN_LETTERS.get(letter) ?? letter);
}

/**
 * `value` with each look-alike of PubMed's query syntax written in ASCII, so
 * that what parses the value sees the quotes, brackets, and separators PubMed
 * will. Every other character is kept. Linear in `value`.
 */
export function asciiSyntax(value: string): string {
  return value.replace(
    SYNTAX_LOOKALIKE,
    (character) => SYNTAX_LOOKALIKES.get(character) ?? character,
  );
}

/**
 * Every range of Unicode holding Latin or Greek letters, digits, or units in another
 * style that PubMed drops, in this order: modifier letters (`ʰ`), letterlike symbols
 * (`ℒ`, `Å`), Roman numerals, `ﬅ`, the mathematical alphabets, squared letters, white
 * letters on a black circle and a black square, circled numbers from 21, outlined and
 * segmented letters and digits, and the signs for a unit (`℃`, `㋎`, `㎎`).
 */
const STYLED =
  /[[\p{Lm}&&[\p{Script=Latin}\p{Script=Greek}]][[\u2100-\u214f]&&\p{L}]\u2160-\u217f\ufb05\u{1d400}-\u{1d7ff}\u{1f130}-\u{1f14f}\u{1f150}-\u{1f169}\u{1f170}-\u{1f189}\u3251-\u325f\u32b1-\u32bf\u{1ccd6}-\u{1ccf9}\u{1fbf0}-\u{1fbf9}\u2103\u2109\u32cc-\u32ce\u3371-\u33ff]/gv;

/**
 * The characters in those ranges that are kept: the modifier letters `ⁱ`, `ⁿ`, `ₐ` to
 * `ₓ`, `ᵢ` to `ᵥ`, and `ⱼ` and the symbol `ℝ`, which PubMed reads itself, and `ℹ`, a mark
 * rather than a letter.
 */
const KEPT = /[\u2071\u207f\u2090-\u2093\u1d62-\u1d65\u2c7c\u211d\u2139]/;

/** An ordinary form: letters and digits alone, or a unit (`m/s2`, `°C`). */
const ORDINARY = /^°?[\p{Script=Latin}\p{Script=Greek}0-9/]+$/u;

/** `🅐`, the first white letter on a black circle. The ones on a black square start 32 later. */
const FIRST_WHITE_LETTER = 0x1f150;

/**
 * `text` with each {@link STYLED} character as the ordinary letters it stands for, by its
 * compatibility form in Unicode: `𝐒𝐦𝐢𝐭𝐡` as `Smith`, `Type Ⅱ` as `Type II`, `10 ㎎` as
 * `10 mg`. PubMed drops such a character, in a field tag or an operator too, and searches
 * for what is left. Every other character is kept as written: one PubMed reads (`②`, `²`,
 * a full-width letter), and one that stands for no letter or for a mark (`™`, `㏂`). Linear
 * in `text`. (#393)
 */
export function ordinaryLetters(text: string): string {
  return text.replace(STYLED, (character) => {
    if (KEPT.test(character)) return character;
    const whiteLetter = (character.codePointAt(0) ?? 0) - FIRST_WHITE_LETTER;
    // Unicode gives these no compatibility form.
    if (whiteLetter >= 0 && whiteLetter < 64) {
      return String.fromCharCode('A'.charCodeAt(0) + (whiteLetter % 32));
    }
    const form = character.normalize('NFKC').replace('\u2215', '/');
    return ORDINARY.test(form) ? form : character;
  });
}

/** The micro sign `µ`, which looks the same as {@link GREEK_MU}. */
export const MICRO_SIGN = '\u00b5';

/** The Greek letter mu `μ`. */
export const GREEK_MU = '\u03bc';

/**
 * `text` with the micro sign (U+00B5) as the Greek letter mu it looks the same as.
 * PubMed and MeSH drop the sign, so `5 µg` would be searched as `5 g`, and read the
 * letter as `mu`. Linear in `text`.
 */
export function greekMu(text: string): string {
  return text.replaceAll(MICRO_SIGN, GREEK_MU);
}

/**
 * A Greek character PubMed spells as nothing: one that carries its accent (`ί`) or
 * is a variant form (`ϑ`, the micro sign). It names only the plain letters, `Α` to
 * `ω`, one followed by a combining accent included.
 */
const UNNAMED_GREEK = /(?![\u0391-\u03a9\u03b1-\u03c9])\p{Script=Greek}|\u00b5/gu;

/**
 * `text` as ESearch spells it when it reports a search, in lower case. A
 * character PubMed has no ASCII form for, such as a letter of another script, is
 * dropped, as it is there. Linear in `text`.
 */
export function pubmedSpelling(text: string): string {
  return plainLetters(asciiSyntax(text).replace(UNNAMED_GREEK, ''))
    .replace(GREEK_LETTER, (letter) => GREEK_LETTERS.get(letter) ?? letter)
    .replace(/[‘’‚‛‹›❛❜′]/g, "'")
    .replace(/[‐‒–—]/g, '-')
    .replace(/\P{ASCII}/gu, '');
}

/**
 * A clause in the spelling ESearch reports it in (`"TNF-α"` as `"TNF-alpha"`),
 * without its whitespace, which ESearch trims inside the quotes. (#376)
 */
export function clauseKey(clause: string): string {
  return pubmedSpelling(clause).replace(/\s+/g, '');
}

/** A word: a run of letters and digits, with the marks and joiners inside it. */
const WORD = /[\p{L}\p{N}\p{M}\u200c\u200d]+/gu;

/**
 * A letter or digit PubMed drops, read as a space: one of any script but Latin and
 * Greek. The letters Unicode shares between scripts, such as the `ʻ` of
 * `Kamaʻāinana`, are none of them; the Arabic-Indic digits it also shares are.
 */
const DROPPED =
  /(?!\p{Script=Latin}|\p{Script=Greek}|\p{Script=Common}|\p{Script=Inherited})[\p{L}\p{N}]|[\u0660-\u0669]/u;

/** What a word holding a {@link DROPPED} letter loses: all but Latin, Greek, and plain or full-width digits. */
const LOST = /[^\p{Script=Latin}\p{Script=Greek}0-9\uff10-\uff19]/gu;

/** Whether a {@link WORD} is three or more Greek letters and nothing else: a word, not the symbol of `TNF-α`. */
const isGreekWord = (word: string) =>
  /^[\p{Script=Greek}\p{M}]+$/u.test(word) && (word.match(/\p{L}/gu)?.length ?? 0) >= 3;

/** `text` as PubMed reads it. */
export interface ReadableText {
  /** Each word that loses a letter, whole (`李J`), once, in order. */
  dropped: string[];
  /** The text with those letters as spaces. */
  left: string;
}

/**
 * What PubMed reads of `text`: it drops every letter of a script other than Latin
 * and Greek before it searches, and searches for what is left. With `noGreekWords`, a
 * word in Greek letters is dropped too, for text looked up in an index that holds
 * none. (#377) Linear in `text`.
 */
export function readableText(text: string, { noGreekWords = false } = {}): ReadableText {
  const dropped = new Set<string>();
  const left = text.replace(WORD, (word) => {
    const loses = DROPPED.test(word);
    if (!loses && !(noGreekWords && isGreekWord(word))) return word;
    dropped.add(word);
    return loses ? word.replace(LOST, ' ') : ' ';
  });
  return { dropped: [...dropped], left };
}

/** Query syntax that holds no term of its own: a field tag or an operator. */
const QUERY_SYNTAX = /\[[^[\]]*\]|\b(?:AND|OR|NOT)\b/gi;

/**
 * Whether what is `left` of a MeSH lookup ({@link readableText}) still holds a term:
 * more than one letter or digit past its field tags and operators. MeSH searches one
 * alone in every field, so `B型肝炎` would match 11,701 records as `B`. Linear in
 * `left`. (#377)
 */
export function holdsTerm(left: string): boolean {
  return (left.replace(QUERY_SYNTAX, ' ').match(/[\p{L}\p{N}]/gu)?.length ?? 0) > 1;
}

/**
 * The words of `text` written in Greek letters alone, once each, in order. PubMed
 * spells one out by the names of its letters ({@link pubmedSpelling}) and finds it
 * only where a record holds the same letters, as for `αβγ T cell`. Linear in `text`.
 */
export function greekWords(text: string): string[] {
  return [...new Set((text.match(WORD) ?? []).filter(isGreekWord))];
}
