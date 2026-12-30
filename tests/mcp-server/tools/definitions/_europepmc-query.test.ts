/**
 * @fileoverview How a query holding the micro sign or the Greek letter mu is sent to Europe
 * PMC (#400). It indexes the two apart, so each phrase or word that holds one is searched
 * with both. Which shapes Europe PMC reads alike was measured on its search on 2026-12-29:
 * straight, curly, and low quotes open and close a phrase, any one with any other; a field
 * before a phrase counts only with no space after its colon; a sign before a group excludes
 * or requires all of it.
 * @module tests/mcp-server/tools/definitions/_europepmc-query.test
 */

import { describe, expect, it } from 'vitest';
import { europePmcQuery } from '@/mcp-server/tools/definitions/_europepmc-query.js';
import { cpuMsPerCall } from '../../../_helpers.js';

const MICRO = '\u00b5';
const MU = '\u03bc';

/** `{m}` as the micro sign and `{g}` as the Greek letter, which look the same in most fonts. */
const typed = (text: string) => text.replaceAll('{m}', MICRO).replaceAll('{g}', MU);
const shown = (text: string) => text.replaceAll(MICRO, '{m}').replaceAll(MU, '{g}');

describe('europePmcQuery: each term with a mu is searched with both characters', () => {
  it.each([
    ['a phrase', '"10 {m}g/mL"', '("10 {m}g/mL" OR "10 {g}g/mL")'],
    [
      'a phrase in a field',
      'ABSTRACT:"10 {m}g/mL"',
      '(ABSTRACT:"10 {m}g/mL" OR ABSTRACT:"10 {g}g/mL")',
    ],
    ['a word', '{m}-opioid receptor', '({m}-opioid OR {g}-opioid) receptor'],
    ['a word in a field', 'TITLE:{m}CT', '(TITLE:{m}CT OR TITLE:{g}CT)'],
    [
      'a word in parentheses after a field',
      'TITLE:({m}-opioid receptor)',
      'TITLE:(({m}-opioid OR {g}-opioid) receptor)',
    ],
    [
      'a phrase after a field and a space',
      'TITLE: "{m}CT scan"',
      'TITLE: ("{m}CT scan" OR "{g}CT scan")',
    ],
    ['an unquoted amount', '10 {m}g/mL', '10 ({m}g/mL OR {g}g/mL)'],
    // PubMed gets these with the Greek letter alone (#403); Europe PMC keeps the sign.
    ['a dose per kg', '"2 {m}g/kg"', '("2 {m}g/kg" OR "2 {g}g/kg")'],
    ['a molar amount', '"10 {m}M"', '("10 {m}M" OR "10 {g}M")'],
    ['seconds', '"20 {m}s"', '("20 {m}s" OR "20 {g}s")'],
    ['a proximity suffix', '"{m} opioid"~3', '("{m} opioid"~3 OR "{g} opioid"~3)'],
    ['a boost', 'TITLE:"{m}CT"^2', '(TITLE:"{m}CT"^2 OR TITLE:"{g}CT"^2)'],
    ['a wildcard', 'ABSTRACT:{m}mol*', '(ABSTRACT:{m}mol* OR ABSTRACT:{g}mol*)'],
    ['curly quotes', 'ABSTRACT:“10 {m}M”', '(ABSTRACT:“10 {m}M” OR ABSTRACT:“10 {g}M”)'],
    ['low quotes', '„10 {m}M“', '(„10 {m}M“ OR „10 {g}M“)'],
    ['unlike quotes', '“10 {m}M"', '(“10 {m}M" OR “10 {g}M")'],
    ['an escaped quote in a phrase', '"a \\" {m}g b" c', '("a \\" {m}g b" OR "a \\" {g}g b") c'],
    ['an escaped parenthesis', '{m}CT\\(2\\)', '({m}CT\\(2\\) OR {g}CT\\(2\\))'],
    ['parentheses in a phrase', '"({m}CT) scan"', '("({m}CT) scan" OR "({g}CT) scan")'],
    ['a range', 'TITLE:[{m}CT TO {m}CZ]', '(TITLE:[{m}CT TO {m}CZ] OR TITLE:[{g}CT TO {g}CZ])'],
    ['punctuation after a word', '{m}CT, bone', '({m}CT, OR {g}CT,) bone'],
    // A group of both together would read as each one's first half, required, and lose records.
    ['a word against a phrase', '"bone"{m}CT', '"bone"({m}CT OR {g}CT)'],
    ['a phrase against a word', '"10 {m}M",bone', '("10 {m}M" OR "10 {g}M"),bone'],
    ['a word before a phrase', '{m}"opioid receptor"', '({m} OR {g})"opioid receptor"'],
    [
      'operators against phrases',
      'bone AND"{m}CT scan"OR"{m}CT"NOT TITLE:"{m}m"AND x',
      'bone AND("{m}CT scan" OR "{g}CT scan")OR("{m}CT" OR "{g}CT")NOT (TITLE:"{m}m" OR TITLE:"{g}m")AND x',
    ],
    ['an escaped colon', 'a{m}\\:"b c"', '(a{m}\\: OR a{g}\\:)"b c"'],
    ['two in one phrase', '"5 {m}g in 10 {m}L"', '("5 {m}g in 10 {m}L" OR "5 {g}g in 10 {g}L")'],
    [
      'two terms, each its own group',
      '"10 {m}M" AND TITLE:{m}CT',
      '("10 {m}M" OR "10 {g}M") AND (TITLE:{m}CT OR TITLE:{g}CT)',
    ],
    [
      'a term after NOT',
      'TITLE:morphine NOT ABSTRACT:"{m}-opioid receptor"',
      'TITLE:morphine NOT (ABSTRACT:"{m}-opioid receptor" OR ABSTRACT:"{g}-opioid receptor")',
    ],
    [
      'a term after a minus sign',
      'TITLE:morphine -TITLE:{m}-opioid',
      'TITLE:morphine -(TITLE:{m}-opioid OR TITLE:{g}-opioid)',
    ],
    ['a phrase after a plus sign', 'bone +"{m}CT"', 'bone +("{m}CT" OR "{g}CT")'],
    [
      'beside terms with none',
      '(AUTH:"Smith J" OR AUTH:"Li J") AND {m}CT AND PUB_YEAR:[2020 TO 2024]',
      '(AUTH:"Smith J" OR AUTH:"Li J") AND ({m}CT OR {g}CT) AND PUB_YEAR:[2020 TO 2024]',
    ],
    ['spaces and line breaks around it', '  {m}CT\n bone ', '  ({m}CT OR {g}CT)\n bone '],
  ])('%s', (_label, query, sent) => {
    expect(shown(europePmcQuery(typed(query)))).toBe(sent);
    expect(shown(europePmcQuery(typed(query.replaceAll('{m}', '{g}'))))).toBe(sent);
  });

  it.each([
    ['neither character', 'ABSTRACT:"10 ug/mL" OR “10 mug/mL” NOT (α-synuclein'],
    ['both characters', '(TITLE:{m}CT OR TITLE:{g}CT) AND "10 {m}M"'],
    // Europe PMC matches nothing for either of these, whatever follows the quote.
    ['a quote nothing closes', 'TITLE:"{m}-opioid receptor AND bone'],
    ['one after a phrase', '"bone" “10 {m}M (a b)'],
    ['no term', ''],
  ])('%s: sent as written', (_label, query) => {
    expect(europePmcQuery(typed(query))).toBe(typed(query));
  });
});

describe('europePmcQuery — linear time', () => {
  const fill = (text: string, n: number) => text.repeat(Math.floor(n / text.length));

  it.each<[string, (n: number) => string]>([
    ['words', (n) => fill(`${MICRO}CT `, n)],
    ['phrases', (n) => fill(`TITLE:"1 ${MICRO}g" `, n)],
    ['one long word', (n) => fill(MICRO, n)],
    ['one long phrase', (n) => `"${fill(`${MICRO} `, n)}"`],
    ['a quote nothing closes', (n) => `"${fill(`${MICRO} `, n)}`],
    ['quotes', (n) => `${MICRO}${fill('"', n)}`],
    ['an odd quote after many phrases', (n) => `${MICRO} ${fill('"a" ', n)}"`],
    ['backslashes', (n) => `${MICRO}${fill('\\', n)}`],
    ['escaped quotes in an open phrase', (n) => `${MICRO}"${fill('\\"', n)}`],
    ['open brackets', (n) => `${MICRO}${fill('[a', n)}`],
    ['an open bracket and a long text', (n) => `${MICRO}[${fill('a ', n)}`],
    ['open and closed brackets', (n) => `${MICRO}${fill('[]{', n)}`],
    ['ranges', (n) => `${MICRO}${fill('[a]', n)}`],
    ['fields before an open phrase', (n) => `${MICRO} ${fill('a:', n)}"`],
    ['signs', (n) => `${MICRO} ${fill('-+', n)}`],
    ['signs and spaces', (n) => `${MICRO}${fill(' -', n)}`],
    ['parentheses', (n) => `${fill('(', n / 2)}${MICRO}${fill(')', n / 2)}`],
    ['spaces', (n) => `${MICRO}${fill(' ', n)}x`],
  ])(
    'scales linearly from 5k to 320k characters: %s',
    (_label, build) => {
      const base = build(5_000);
      const baselines: number[] = [];
      let largest = 0;
      for (let n = 5_000; n <= 320_000; n *= 2) {
        const value = build(n);
        baselines.push(cpuMsPerCall(5_000, () => europePmcQuery(base)));
        largest = cpuMsPerCall(n, () => europePmcQuery(value));
        expect(largest).toBeLessThan(5_000);
      }
      expect(largest / Math.max(...baselines, 0.0005)).toBeLessThan(256);
    },
    0,
  );
});
