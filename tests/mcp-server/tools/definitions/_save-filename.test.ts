/**
 * @fileoverview Tests for the rules a caller's name for a saved PDF is read by. Each
 * refusal is checked by the problem it names, since the message is all a caller gets to
 * fix the name with, and each rule is also run on the names next to it that must pass.
 * @module tests/mcp-server/tools/definitions/_save-filename.test
 */

import { describe, expect, it } from 'vitest';

import { readSaveFilename } from '@/mcp-server/tools/definitions/_save-filename.js';

const problems = (name: string) => readSaveFilename(name).problems;

describe('names that are used as they are', () => {
  it.each([
    // The three the tool's contract names.
    ['Müller 2020', 'Müller 2020.pdf'],
    ['Smith et al.', 'Smith et al..pdf'],
    ['研究.PDF', '研究.PDF'],
    // The extension, present in any case or absent.
    ['paper.pdf', 'paper.pdf'],
    ['paper.Pdf', 'paper.Pdf'],
    ['paper.pdf.txt', 'paper.pdf.txt.pdf'],
    ['pdf', 'pdf.pdf'],
    ['v1.2', 'v1.2.pdf'],
    // Surrounding whitespace goes, inner whitespace stays.
    ['  Smith 2024 oat genomics \n', 'Smith 2024 oat genomics.pdf'],
    ['paper .pdf', 'paper .pdf'],
    // Characters that look risky and are not.
    ["O'Brien & Lee (2021), [v2] #3 50% +50$ ~x", "O'Brien & Lee (2021), [v2] #3 50% +50$ ~x.pdf"],
    ['-rf', '-rf.pdf'],
    ['a_b…', 'a_b….pdf'],
    // Persian and Hindi words that need a joiner, and an emoji built from one.
    ['می\u200cخواهم', 'می\u200cخواهم.pdf'],
    ['क्\u200dष', 'क्\u200dष.pdf'],
    ['👩\u200d🔬 notes', '👩\u200d🔬 notes.pdf'],
    // Names that only contain a device name.
    ['console', 'console.pdf'],
    ['con man', 'con man.pdf'],
    ['CON-2024', 'CON-2024.pdf'],
    ['COM10', 'COM10.pdf'],
    ['lpt', 'lpt.pdf'],
    ['annul', 'annul.pdf'],
    ['report.con', 'report.con.pdf'],
  ])('reads %j as %j', (name, filename) => {
    expect(readSaveFilename(name)).toEqual({ filename, problems: [] });
  });

  it('writes a decomposed accent in its composed form', () => {
    const { filename, problems: found } = readSaveFilename('Mu\u0308ller 2020');
    expect(filename).toBe('M\u00fcller 2020.pdf');
    expect(found).toEqual([]);
  });
});

describe('names that are refused', () => {
  it.each(['/', '\\', ':', '*', '?', '"', '<', '>', '|'])('refuses %s, naming it', (character) => {
    const [first] = problems(`Smith${character}2024`);
    expect(first).toBe(
      `It holds characters some systems do not allow in a file name ( ${character} ): remove or replace them.`,
    );
  });

  it('names each reserved character once, and says a path is not a name', () => {
    expect(problems('a/b/c: d?')).toEqual([
      'It holds characters some systems do not allow in a file name ( / : ? ): remove or replace them.',
      'It is a name in the folder set up for this server, never a path.',
    ]);
    expect(problems('a: d?')).toHaveLength(1);
  });

  it.each([
    ['a parent folder', '../paper', 'two dots in a row'],
    ['two dots inside', 'paper..v2', 'two dots in a row'],
    ['three dots at the end', 'and then...', 'two dots in a row'],
    ['a leading dot', '.paper', 'starts with a dot'],
    ['only an extension', '.pdf', 'starts with a dot'],
    ['only an extension in capitals', '.PDF', 'starts with a dot'],
    ['a leading dot behind a space', ' .paper', 'starts with a dot'],
    ['an invisible name before the extension', '\u200b.pdf', 'shows nothing before .pdf'],
    ['only invisible characters', '\u200b\u2060', 'shows nothing before .pdf'],
  ])('refuses %s', (_what, name, problem) => {
    expect(problems(name).join(' ')).toContain(problem);
  });

  it.each([
    ['a line break', 'a\nb', 'U+000A'],
    ['a NUL', 'a\0b', 'U+0000'],
    ['a C1 control', 'a\u0085b', 'U+0085'],
    ['a line separator', 'a\u2028b', 'U+2028'],
    ['a right-to-left override', 'invoice\u202efdp.exe', 'U+202E'],
    ['a direction isolate', 'a\u2066b', 'U+2066'],
    ['an unpaired surrogate', 'a\ud83db', 'U+D83D'],
  ])('refuses %s by its code point, never echoing it', (_what, name, point) => {
    const text = problems(name).join(' ');
    expect(text).toContain(`(${point}): remove them.`);
    expect(text).not.toMatch(/[\p{Cc}\p{Zl}\p{Zp}\p{Cs}\p{Bidi_Control}]/u);
  });

  it('names five unsafe characters and counts the rest', () => {
    const name = `a${String.fromCharCode(1, 2, 3, 4, 5, 6, 7, 7)}b`;
    expect(problems(name)).toEqual([
      'It holds control, text-direction, or broken characters (U+0001, U+0002, U+0003, U+0004, U+0005, and 2 more): remove them.',
    ]);
  });

  it.each([
    ['CON', 'CON'],
    ['CON.pdf', 'CON'],
    ['nul.tar.gz', 'nul'],
    ['Aux .pdf', 'Aux'],
    ['prn', 'prn'],
    ['COM0', 'COM0'],
    ['com9.PDF', 'com9'],
    ['LPT¹.pdf', 'LPT¹'],
    ['COM³', 'COM³'],
  ])('refuses the Windows device name in %j', (name, device) => {
    expect(problems(name)).toEqual([`${device} is a device name on Windows: use another name.`]);
  });

  /** 255 UTF-8 bytes, `.pdf` counted, whichever way the extension got there. */
  it.each([
    ['a'.repeat(251), 255],
    [`${'a'.repeat(251)}.pdf`, 255],
    [`${'研'.repeat(83)}.PDF`, 253],
    [`${'u\u0308'.repeat(125)}x`, 255],
  ])('takes a name of up to 255 bytes', (name, size) => {
    const { filename, problems: found } = readSaveFilename(name);
    expect(Buffer.byteLength(filename)).toBe(size);
    expect(found).toEqual([]);
  });

  it.each([
    ['a'.repeat(252), 256],
    [`${'研'.repeat(84)}.PDF`, 256],
    ['研'.repeat(84), 256],
    ['x'.repeat(100_000), 100_004],
  ])('refuses a longer one with its size, not its text', (name, size) => {
    expect(problems(name)).toEqual([
      `It takes ${size} bytes in UTF-8 with .pdf, over the 255 a file name may take: shorten it.`,
    ]);
  });

  it('lists every problem of a name at once', () => {
    expect(problems(`../CON/${'研'.repeat(90)}\u202e.pdf`)).toEqual([
      expect.stringContaining('( / )'),
      expect.stringContaining('never a path'),
      expect.stringContaining('U+202E'),
      expect.stringContaining('two dots'),
      expect.stringContaining('starts with a dot'),
      expect.stringContaining('over the 255'),
    ]);
  });
});
