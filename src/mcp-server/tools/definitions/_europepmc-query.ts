/**
 * @fileoverview How a caller's `query` is sent to Europe PMC when it holds the micro sign
 * `µ` (U+00B5) or the Greek letter `μ` (U+03BC), which look the same. Records print either,
 * and Europe PMC indexes the two apart, so a search typed with one misses the records that
 * print the other. {@link europePmcQuery} searches both, in any unit or field, since neither
 * finds anything else there. PubMed drops the sign and needs limits (`_micro-sign.ts`). (#400)
 * @module src/mcp-server/tools/definitions/_europepmc-query
 */

import { GREEK_MU, greekMu, MICRO_SIGN } from './_letters.js';

/** A phrase with its suffix (`~3`, `^2`). Straight, curly, and low quotes each close any other. */
const PHRASE = String.raw`["\u201c-\u201f](?:\\.|[^"\u201c-\u201f\\])*["\u201c-\u201f](?:[~^][\d.]*|\*)*`;

/** A run that no space, parenthesis, or quote parts, but in a range (`[a TO b]`) or after a backslash. */
const WORD = String.raw`(?:\\.|[[{][^[\]{}]*[\]}]|[^\s()"\u201c-\u201f\\])+`;

/**
 * A word or phrase with the field before it (`TITLE:`), after the signs that exclude or require
 * it. Whatever else touches a phrase is another term: Europe PMC reads `"a"AND b` as `"a" AND b`.
 * A quote that nothing closes matches with the rest of the query, and holds no term: Europe PMC
 * finds nothing for it.
 */
const TERM = new RegExp(
  `([-+]*)(${WORD}(?:(?<=[^\\\\]:)${PHRASE})?|${PHRASE})|["\u201c-\u201f].*`,
  'gsu',
);

/**
 * `written` as it is sent to Europe PMC: each phrase or word that holds a micro sign or a
 * Greek mu becomes a group of both forms, `(TITLE:µCT OR TITLE:μCT)`. The group stands in
 * place of the term, since two copies of the whole query joined by OR would undo a NOT in
 * it. A query that holds neither character, or both, is sent as written. Linear in `written`.
 */
export function europePmcQuery(written: string): string {
  if (written.includes(MICRO_SIGN) === written.includes(GREEK_MU)) return written;
  return written.replace(TERM, (match, signs = '', term?: string) => {
    if (!term?.includes(MICRO_SIGN) && !term?.includes(GREEK_MU)) return match;
    return `${signs}(${term.replaceAll(GREEK_MU, MICRO_SIGN)} OR ${greekMu(term)})`;
  });
}
