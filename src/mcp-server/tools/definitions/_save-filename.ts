/**
 * @fileoverview The file name a caller may give a saved PDF. A name is accepted as it is
 * or refused with every reason at once, never rewritten, so the file on disk has the name
 * that was asked for. The rules are the strictest of macOS, Linux, and Windows on every
 * one of them, so a folder synced between them stays readable.
 * @module src/mcp-server/tools/definitions/_save-filename
 */

import { hasVisibleText } from './_visible-text.js';

const PDF_EXTENSION = /\.pdf$/i;

/** Separators, and the characters Windows refuses in a name. */
const RESERVED_CHARACTERS = /[/\\:*?"<>|]/g;

/**
 * Characters that break a listing or make a name read as another one: control characters,
 * line and paragraph separators, unpaired surrogates, and those that reorder text. Other
 * format characters stay: Persian and Indic names need the zero-width non-joiner.
 */
const UNSAFE_CHARACTERS = /[\p{Cc}\p{Zl}\p{Zp}\p{Cs}\p{Bidi_Control}]/gu;

/** A Windows device name, which Windows opens as the device whatever extension follows it. */
const DEVICE_NAME = /^(?:CON|PRN|AUX|NUL|(?:COM|LPT)[0-9¹²³])(?=\s*(?:\.|$))/i;

/** The longest file name Linux takes, counted in UTF-8 bytes; macOS and Windows allow no less. */
const MAX_NAME_BYTES = 255;

/** Unsafe characters named in one message; the rest are counted. */
const MAX_NAMED_CHARACTERS = 5;

/** The distinct matches of `pattern` in `name`, in order. */
const distinct = (name: string, pattern: RegExp): string[] => [...new Set(name.match(pattern))];

/** An unprintable character by its code point, `U+202E`: the character itself is never echoed. */
const codePoint = (character: string): string =>
  `U+${(character.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, '0')}`;

/**
 * Reads a caller's `filename`, which must hold visible text. Surrounding whitespace is
 * dropped, the name is put in Unicode NFC, and `.pdf` is added unless the name already
 * ends so in any case. `problems` holds one sentence per rule the name breaks, each with
 * its fix; empty when `filename` can be used.
 */
export function readSaveFilename(value: string): { filename: string; problems: string[] } {
  const name = value.trim().normalize('NFC');
  const filename = PDF_EXTENSION.test(name) ? name : `${name}.pdf`;
  const problems: string[] = [];

  const reserved = distinct(name, RESERVED_CHARACTERS);
  if (reserved.length > 0) {
    problems.push(
      `It holds characters some systems do not allow in a file name ( ${reserved.join(' ')} ): remove or replace them.`,
    );
  }
  if (reserved.some((character) => character === '/' || character === '\\')) {
    problems.push('It is a name in the folder set up for this server, never a path.');
  }
  const unsafe = distinct(name, UNSAFE_CHARACTERS);
  if (unsafe.length > 0) {
    const named = unsafe.slice(0, MAX_NAMED_CHARACTERS).map(codePoint).join(', ');
    const more = unsafe.length - MAX_NAMED_CHARACTERS;
    problems.push(
      `It holds control, text-direction, or broken characters (${named}${more > 0 ? `, and ${more} more` : ''}): remove them.`,
    );
  }
  if (name.includes('..')) problems.push('It holds two dots in a row: use one.');
  if (name.startsWith('.')) {
    problems.push('It starts with a dot, which hides the file: start it with another character.');
  } else if (!hasVisibleText(name.replace(PDF_EXTENSION, ''))) {
    problems.push('It shows nothing before .pdf: add letters or digits.');
  }
  const device = DEVICE_NAME.exec(name)?.[0];
  if (device) problems.push(`${device} is a device name on Windows: use another name.`);
  const size = Buffer.byteLength(filename, 'utf8');
  if (size > MAX_NAME_BYTES) {
    problems.push(
      `It takes ${size} bytes in UTF-8 with .pdf, over the ${MAX_NAME_BYTES} a file name may take: shorten it.`,
    );
  }
  return { filename, problems };
}
