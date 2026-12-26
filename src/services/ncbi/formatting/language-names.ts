/**
 * @fileoverview The name PubMed prints for each language code in a record's
 * `Language` elements. The codes are NLM's, which are MARC 21's (`ger`, `fre`,
 * `gre`), and so are several of the names (`Greek, Modern`, `Pushto`), so neither
 * `Intl.DisplayNames` nor an ISO 639 table gives them. (#373)
 * @module src/services/ncbi/formatting/language-names
 */

/** Every code with a record in PubMed as of 2026-12-26, and NLM's other listed ones. */
const LANGUAGE_NAMES: ReadonlyMap<string, string> = new Map([
  ['afr', 'Afrikaans'],
  ['alb', 'Albanian'],
  ['amh', 'Amharic'],
  ['ara', 'Arabic'],
  ['arm', 'Armenian'],
  ['aze', 'Azerbaijani'],
  ['ben', 'Bengali'],
  ['bos', 'Bosnian'],
  ['bul', 'Bulgarian'],
  ['cat', 'Catalan'],
  ['chi', 'Chinese'],
  ['cze', 'Czech'],
  ['dan', 'Danish'],
  ['dut', 'Dutch'],
  ['eng', 'English'],
  ['epo', 'Esperanto'],
  ['est', 'Estonian'],
  ['fin', 'Finnish'],
  ['fre', 'French'],
  ['geo', 'Georgian'],
  ['ger', 'German'],
  ['gla', 'Scottish Gaelic'],
  ['gre', 'Greek, Modern'],
  ['heb', 'Hebrew'],
  ['hin', 'Hindi'],
  ['hrv', 'Croatian'],
  ['hun', 'Hungarian'],
  ['ice', 'Icelandic'],
  ['ind', 'Indonesian'],
  ['ita', 'Italian'],
  ['jpn', 'Japanese'],
  ['kin', 'Kinyarwanda'],
  ['kor', 'Korean'],
  ['lat', 'Latin'],
  ['lav', 'Latvian'],
  ['lit', 'Lithuanian'],
  ['mac', 'Macedonian'],
  ['mal', 'Malayalam'],
  ['mao', 'Maori'],
  ['may', 'Malay'],
  ['mul', 'Multiple languages'],
  ['nor', 'Norwegian'],
  ['per', 'Persian'],
  ['pol', 'Polish'],
  ['por', 'Portuguese'],
  ['pus', 'Pushto'],
  ['rum', 'Romanian'],
  ['rus', 'Russian'],
  ['san', 'Sanskrit'],
  ['slo', 'Slovak'],
  ['slv', 'Slovenian'],
  ['spa', 'Spanish'],
  ['srp', 'Serbian'],
  ['swe', 'Swedish'],
  ['tha', 'Thai'],
  ['tur', 'Turkish'],
  ['ukr', 'Ukrainian'],
  ['und', 'Undetermined Language'],
  ['urd', 'Urdu'],
  ['vie', 'Vietnamese'],
  ['wel', 'Welsh'],
]);

/** PubMed's name for an NLM language code, or the code itself when it is not a known one. */
export function languageName(code: string): string {
  return LANGUAGE_NAMES.get(code) ?? code;
}
