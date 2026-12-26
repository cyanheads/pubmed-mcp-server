/**
 * @fileoverview How PubMed writes text back in ASCII. ESearch reports a search
 * in its own spelling (`Müller` as `Muller`, `Alzheimer’s` as `Alzheimer's`,
 * `TNF-α` as `TNF-alpha`), so whatever compares that report with the caller's
 * text folds both here first. It also reads curly quotes and full-width brackets
 * as query syntax, which {@link asciiSyntax} makes plain before a filter value is
 * parsed. (#376)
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
 * linear in the length of the text.
 */
export function plainLetters(text: string): string {
  return text
    .toLowerCase()
    .replace(/\p{M}/gu, '')
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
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
 * `text` as ESearch spells it when it reports a search, in lower case. A
 * character PubMed has no ASCII form for, such as a letter of another script, is
 * dropped, as it is there. Linear in `text`.
 */
export function pubmedSpelling(text: string): string {
  return plainLetters(asciiSyntax(text))
    .replace(GREEK_LETTER, (letter) => GREEK_LETTERS.get(letter) ?? letter)
    .replace(/[‘’‚‛‹›❛❜′]/g, "'")
    .replace(/[‐‒–—]/g, '-')
    .replace(/\P{ASCII}/gu, '');
}
