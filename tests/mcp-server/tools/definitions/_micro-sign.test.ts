/**
 * @fileoverview How a query holding the micro sign or the Greek letter mu is sent, and what
 * is said of it (#396, #403). Which shapes PubMed reads alike was measured on ESearch on
 * 2026-12-28: it applies a field tag after parentheses only to their last term, and only
 * when they hold no operator and are the one pair in the search.
 * @module tests/mcp-server/tools/definitions/_micro-sign.test
 */

import { serviceUnavailable, validationError } from '@cyanheads/mcp-ts-core/errors';
import { describe, expect, it, vi } from 'vitest';
import {
  runSpelled,
  spellQuery,
  withoutHalfMatched,
} from '@/mcp-server/tools/definitions/_micro-sign.js';
import { cpuMsPerCall } from '../../../_helpers.js';

const MICRO = '\u00b5';
const MU = '\u03bc';

/** `{m}` as the micro sign and `{g}` as the Greek letter, which look the same in most fonts. */
const typed = (text: string) => text.replaceAll('{m}', MICRO).replaceAll('{g}', MU);
const shown = (text: string) => text.replaceAll(MICRO, '{m}').replaceAll(MU, '{g}');

/** The query typed with the micro sign, and typed with the Greek letter. */
const bothWays = (query: string) => [typed(query), typed(query.replaceAll('{m}', '{g}'))];

describe('spellQuery: a quoted amount per mL, m3, or kg per minute goes out in both spellings', () => {
  it.each([
    ['tagged', '"10 {m}g/mL"[tiab]', '("10 {m}g/mL"[tiab] OR "10 {g}g/mL"[tiab])'],
    ['untagged', '"10 {m}g/mL"', '("10 {m}g/mL" OR "10 {g}g/mL")'],
    ['with no space', '"10{m}g/ml"[tiab]', '("10{m}g/ml"[tiab] OR "10{g}g/ml"[tiab])'],
    [
      'with a hyphen',
      '"10-{m}g/mL dose"[tiab]',
      '("10-{m}g/mL dose"[tiab] OR "10-{g}g/mL dose"[tiab])',
    ],
    ['with a decimal', '"0.5 {m}g/mL"[ti]', '("0.5 {m}g/mL"[ti] OR "0.5 {g}g/mL"[ti])'],
    ['as a range', '"10-20 {m}g/mL"', '("10-20 {m}g/mL" OR "10-20 {g}g/mL")'],
    [
      'with a no-break space',
      '"10\u00a0{m}g/mL"[tw]',
      '("10\u00a0{m}g/mL"[tw] OR "10\u00a0{g}g/mL"[tw])',
    ],
    [
      'with a zero-width space',
      '"10 \u200b{m}g/mL"[tiab]',
      '("10 \u200b{m}g/mL"[tiab] OR "10 \u200b{g}g/mL"[tiab])',
    ],
    [
      'with a wildcard on a later word',
      '"10 {m}g/mL*"[tiab]',
      '("10 {m}g/mL*"[tiab] OR "10 {g}g/mL*"[tiab])',
    ],
    [
      'in grams beside another unit',
      '"5 {m}g/mL in 10 {m}l"[tiab]',
      '("5 {m}g/mL in 10 {m}l"[tiab] OR "5 {g}g/mL in 10 {g}l"[tiab])',
    ],
    [
      'under a proximity modifier',
      '"10 {m}g/mL dose"[tiab:~2]',
      '("10 {m}g/mL dose"[tiab:~2] OR "10 {g}g/mL dose"[tiab:~2])',
    ],
    ['in an affiliation', '"10 {m}g/mL"[ad]', '("10 {m}g/mL"[ad] OR "10 {g}g/mL"[ad])'],
    [
      'with a receptor in the same phrase',
      '"10 {m}g/mL {m}-opioid"[tiab]',
      '("10 {m}g/mL {m}-opioid"[tiab] OR "10 {g}g/mL {g}-opioid"[tiab])',
    ],
    [
      'in curly quotes and full-width brackets',
      '“10 {m}g/mL”［tiab］',
      '(“10 {m}g/mL”［tiab］ OR “10 {g}g/mL”［tiab］)',
    ],
    [
      'under a tag PubMed does not know',
      '"10 {m}g/mL"[foo]',
      '("10 {m}g/mL"[foo] OR "10 {g}g/mL"[foo])',
    ],
    [
      'beside operators',
      'cancer NOT "10 {m}g/mL"[tiab] AND rat',
      'cancer NOT ("10 {m}g/mL"[tiab] OR "10 {g}g/mL"[tiab]) AND rat',
    ],
    [
      'twice',
      '"10 {m}g/mL" "5 {m}g/m3"[ti]',
      '("10 {m}g/mL" OR "10 {g}g/mL") ("5 {m}g/m3"[ti] OR "5 {g}g/m3"[ti])',
    ],
    [
      'alone in tagged parentheses',
      '("10 {m}g/mL")[ti]',
      '(("10 {m}g/mL"[ti] OR "10 {g}g/mL"[ti]))',
    ],
    ['last in them', '(rat "10 {m}g/mL")[ti]', '(rat ("10 {m}g/mL"[ti] OR "10 {g}g/mL"[ti]))'],
    [
      'in ones with an operator, whose tag PubMed ignores',
      '("10 {m}g/mL" OR rat)[ti]',
      '(("10 {m}g/mL" OR "10 {g}g/mL") OR rat)[ti]',
    ],
    ['in nested ones', '(("10 {m}g/mL"))[ti]', '((("10 {m}g/mL" OR "10 {g}g/mL")))[ti]'],
    [
      'in ones inside others',
      '(rat OR ("10 {m}g/mL")[ti])',
      '(rat OR (("10 {m}g/mL" OR "10 {g}g/mL"))[ti])',
    ],
    [
      'after a parenthesis nothing closes',
      '((rat "10 {m}g/mL")[ti]',
      '((rat ("10 {m}g/mL"[ti] OR "10 {g}g/mL"[ti]))',
    ],
    [
      'beside another pair, where PubMed ignores the tag after its own',
      '("10 {m}g/mL")[ti] AND (rat)',
      '(("10 {m}g/mL" OR "10 {g}g/mL"))[ti] AND (rat)',
    ],
    [
      'beside parentheses with an operator, whose tag PubMed ignores',
      '(rat OR mouse)[ti] AND "10 {m}g/mL"[tiab]',
      '(rat OR mouse)[ti] AND ("10 {m}g/mL"[tiab] OR "10 {g}g/mL"[tiab])',
    ],
    [
      'beside two pairs, whose tags PubMed ignores',
      '(rat)[ti] AND (liver)[ti] AND "10 {m}g/mL"[tiab]',
      '(rat)[ti] AND (liver)[ti] AND ("10 {m}g/mL"[tiab] OR "10 {g}g/mL"[tiab])',
    ],
  ])('%s', (_label, query, sent) => {
    for (const written of bothWays(query)) {
      const spelled = spellQuery(written);
      expect(shown(spelled.text)).toBe(sent);
      expect(spelled.notice).toContain('searched with both');
      // Refused as too long, it goes out as 2.13.0 sent it.
      expect(spelled.shorter?.text).toBe(written.replaceAll(MICRO, MU));
      expect(spelled.shorter?.notice).not.toContain('with both');
    }
  });

  it.each([
    '"10 {m}g/mL"',
    '"10{m}g/ml"',
    '"10 {m}G/ML"',
    '"10 {m}gm/ml"',
    '"10 {m}g / mL"',
    '"10 {m}g mL-1"',
    '"10 {m}g mL−1"',
    '"10 {m}g mL(-1)"',
    '"10 {m}g·mL⁻¹"',
    '"10 {m}g.mL-1"',
    '"10 {m}g per mL"',
    '"10 {m}g/mL/h"',
    '"10 {m}g/m3"',
    '"10 {m}g/m³"',
    '"10 {m}g/m(3)"',
    '"10 {m}g m-3"',
    '"10 {m}g m−3"',
    '"10 {m}g·m⁻³"',
    '"10 {m}g m(-3)"',
    '"10 {m}g per m3 of air"',
    '"5 {m}g/kg/min"',
    '"5 {m}g/kg per min"',
    '"5 {m}g/kg per minute"',
    '"5 {m}g kg-1 min-1"',
    '"5 {m}g·kg⁻¹·min⁻¹"',
    '"5 {m}g kg(-1) min(-1)"',
    '"5 {m}g/(kg·min)"',
    '"5 {m}g/(kg min)"',
  ])('however its unit is written: %s', (query) => {
    for (const written of bothWays(query)) {
      const letter = query.replaceAll('{m}', '{g}');
      expect(shown(spellQuery(written).text)).toBe(`(${query} OR ${letter})`);
    }
  });

  it('names what else can match and the search for the Greek letter alone', () => {
    const { notice } = spellQuery(
      typed('"10 {m}g/mL"[tiab] OR "5 {m}g/m3 dose*" OR "5 {m}g/m3 dose*"'),
    );
    expect(shown(notice ?? '')).toBe(
      '`"10 {m}g/mL"[tiab]`, `"5 {m}g/m3 dose*"` were each searched with both the micro sign `{m}`, which PubMed drops, and the Greek letter `{g}`, which it reads as `mu`, so records that print `10 g/mL`, `5 g/m3 dose` match too; for the Greek letter alone, search `"10 mug/mL"[tiab]`, `"5 mug/m3 dose*"`.',
    );
  });
});

describe('spellQuery: any other mu goes out as the Greek letter', () => {
  it.each([
    ['a receptor in quotes', '"{m}-opioid receptor"[tiab]', '`"opioid receptor"[tiab]` finds'],
    ['a receptor inside a phrase', '"selective {m}-opioid"', '`"selective opioid"` finds'],
    ['an unquoted receptor', '{m}-opioid receptor[tiab]', '`opioid receptor[tiab]` finds'],
    ['a prefix with no number', '{m}CT[tiab] AND bone', '`CT[tiab]` finds'],
    ['a letter after another', 'E{m}-myc[tiab]', '`E-myc[tiab]` finds'],
    ['a hyphen on each side', '"IFN-{m}-1"[tiab]', '`"IFN 1"[tiab]` finds'],
    ['a unit with no number', '"{m}g/mL"[tiab]', '`"g/mL"[tiab]` finds'],
    ['a number with no unit', '"10 {m} thick"[tiab]', '`"10 thick"[tiab]` finds'],
    // Quoted, `10 {m}g/mL` is searched both ways and `5 {m}M` is not.
    ['an unquoted amount', '10 {m}g/mL[tiab]', '`"10 {m}g/mL"[tiab]` finds'],
    ['an unquoted range', '10-20 {m}g/mL[tiab]', '`"20 {m}g/mL"[tiab]` finds'],
    ['an unquoted dose rate', '5 {m}g kg-1 min-1', '`"5 {m}g kg-1 min-1"` finds'],
    ['one among other words', 'rats given .5 {m}g per mL, twice', '`"5 {m}g per mL"` finds'],
    ['an unquoted amount in another unit', '5 {m}M[tiab]', '`5 M[tiab]` finds'],
    ['an unquoted dose', '2 {m}g/kg[tiab]', '`2 g/kg[tiab]` finds'],
    ['a quote nothing closes', '"10 {m}g/mL', '`"10 {m}g/mL"` finds'],
    ['two of them', '{m}CT OR E{m}-myc', '`CT`, `E-myc` find'],
    ['text in a bracket that is no field tag', '[{m}CT]', '`CT` finds'],
    ['a field tag after its parentheses', '({m}CT)[ti]', '`CT[ti]` finds'],
    [
      'an amount in parentheses whose tag is for a later term',
      '("10 {m}g/mL" rat)[ti]',
      '`"10 g/mL"` finds',
    ],
    ['beside one other symbol', '"Δ{m}H"[tiab]', '`"ΔH"[tiab]` finds'],
    // A number before these units alone is common: `20 s` is in 12,020 records, 2 in 100 of
    // which print `20 {m}s`, and the Greek letter finds 299.
    ['seconds', '"20 {m}s"[tiab]', '`"20 s"[tiab]` finds'],
    ['litres', '"5 {m}l"', '`"5 l"` finds'],
    ['volts, amperes', '"100 {m}V" OR "50 {m}A"', '`"100 V"`, `"50 A"` find'],
    ['ohms', '"10 {m}Ω"[tiab]', '`"10 Ω"[tiab]` finds'],
    // Of the records only the sign adds to these, a large part print no mu: 14 of 80 read
    // at `2 {m}g/kg` print it, 8 of 60 at `1 {m}g/L`, and 11 of 80 at `1 {m}mol/L`.
    ['grams', '"1 {m}g"', '`"1 g"` finds'],
    ['grams a day', '"100 {m}g/day"', '`"100 g/day"` finds'],
    ['grams per kg', '"2 {m}g/kg"[tiab]', '`"2 g/kg"[tiab]` finds'],
    ['grams per kg a day', '"1 {m}g/kg/day"', '`"1 g/kg/day"` finds'],
    ['grams per kg an hour', '"1 {m}g/kg/h"', '`"1 g/kg/h"` finds'],
    [
      'grams per kg of a word like minute',
      '"5 {m}g/kg mineral oil"',
      '`"5 g/kg mineral oil"` finds',
    ],
    ['grams a minute', '"5 {m}g/min"', '`"5 g/min"` finds'],
    ['grams per square metre', '"100 {m}g/m2"', '`"100 g/m2"` finds'],
    ['grams per cubic centimetre', '"10 {m}g/cm3"', '`"10 g/cm3"` finds'],
    ['grams per litre', '"10 {m}g/L"', '`"10 g/L"` finds'],
    ['grams per decilitre', '"10 {m}g/dL"', '`"10 g/dL"` finds'],
    ['grams per 100 mL', '"10 {m}g/100 mL"', '`"10 g/100 mL"` finds'],
    ['grams in a volume', '"10 {m}g in 5 mL"', '`"10 g in 5 mL"` finds'],
    ['grams per microlitre', '"1 {m}g/{m}L"', '`"1 g/L"` finds'],
    ['grams per gram', '"10 {m}g/g"', '`"10 g/g"` finds'],
    ['molar', '"10 {m}M"', '`"10 M"` finds'],
    ['moles per litre', '"10 {m}mol/L"', '`"10 mol/L"` finds'],
    ['moles per mL', '"10 {m}mol/mL"', '`"10 mol/mL"` finds'],
    ['metres', '"10-{m}m-thick"', '`"10-m-thick"` finds'],
    ['a unit a wildcard ends', '"10 {m}g*"[tiab]', '`"10 g*"[tiab]` finds'],
    // The pair's parentheses would be a second pair, and PubMed would ignore the `[ti]`.
    [
      'an amount beside parentheses whose field tag PubMed reads',
      '(lung cancer)[ti] AND "10 {m}g/mL"[tiab]',
      '`"10 g/mL"[tiab]` finds',
    ],
    [
      'an amount before them',
      '"10 {m}g/mL"[tiab] AND (lung cancer)[ti]',
      '`"10 g/mL"[tiab]` finds',
    ],
  ])('%s', (_label, query, found) => {
    for (const written of bothWays(query)) {
      const { text, notice, shorter } = spellQuery(written);
      expect(text).toBe(written.replaceAll(MICRO, MU));
      expect(shorter).toBeUndefined();
      // The search named keeps the character the caller typed, so it is sent both ways.
      const own = written.includes(MICRO) ? MICRO : MU;
      expect(notice).toContain(
        `searched with the Greek letter \`${MU}\`, which can miss records that print the micro sign \`${MICRO}\`, since PubMed indexes those without it; ${found.replaceAll('{m}', own)} them, among others.`,
      );
    }
  });

  it('names no other search when nothing but the mu was asked for', () => {
    expect(spellQuery(`"${MICRO}"[tiab]`).notice).toMatch(
      /since PubMed indexes those without it\.$/,
    );
  });

  it('says one sentence for each way a mu was sent', () => {
    const { text, notice } = spellQuery(typed('{m}-opioid[tiab] AND "5 {m}g/mL"'));
    expect(shown(text)).toBe('{g}-opioid[tiab] AND ("5 {m}g/mL" OR "5 {g}g/mL")');
    expect(shown(notice ?? '')).toMatch(
      /^`"5 \{m\}g\/mL"` was searched with both .*\. `\{m\}-opioid\[tiab\]` was searched with the Greek letter .*\.$/,
    );
  });

  it.each([
    ['MeSH', 'Receptors, Opioid, {m}[mh]'],
    ['MeSH, an amount in quotes', '"10 {m}g/mL"[MeSH Terms:noexp]'],
    ['a journal', '{m}CT[ta]'],
    ['a substance after parentheses', '("{m}-conotoxin")[nm]'],
    ['a Greek word', '"α{m}γ T cell"[tiab]'],
  ])('with nothing said, in %s', (_label, query) => {
    for (const written of bothWays(query)) {
      expect(spellQuery(written)).toEqual({ text: written.replaceAll(MICRO, MU) });
    }
  });
});

describe('spellQuery: what is sent as written', () => {
  it.each([
    '({m}CT[tiab] OR {g}CT[tiab]) AND "10 {m}g/mL"[tiab]',
    '"αβ{g}δ" OR "10 {m}g/mL"',
    '"10 mug/mL"[tiab] OR “10 g/mL” OR αβγ OR ug NOT (a',
    '"5 g"  [tiab] ',
    '',
  ])('%j', (query) => {
    expect(spellQuery(typed(query))).toEqual({ text: typed(query) });
  });

  it('reads a unit sign and a styled mu as the letters they stand for first', () => {
    expect(shown(spellQuery('"10 ㎍/mL"[tiab]').text)).toBe(
      '("10 {m}g/mL"[tiab] OR "10 {g}g/mL"[tiab])',
    );
    // Beside the character itself they are not the caller's second spelling.
    expect(shown(spellQuery(`"10 ㎍/mL" AND "5 ${MICRO}g/m3"`).text)).toBe(
      '("10 {m}g/mL" OR "10 {g}g/mL") AND ("5 {m}g/m3" OR "5 {g}g/m3")',
    );
    expect(shown(spellQuery('𝜇CT').text)).toBe('{g}CT');
  });
});

describe('runSpelled', () => {
  const query = spellQuery(typed('"10 {m}g/mL"'));
  const refused = validationError('refused', { reason: 'ncbi_query_refused' });

  it('runs the text once when PubMed takes it', async () => {
    const search = vi.fn(async (text: string) => text.length);
    expect(await runSpelled(query, search)).toEqual({ result: query.text.length, sent: query });
    expect(search).toHaveBeenCalledOnce();
  });

  it('runs the Greek letter alone when PubMed refuses both spellings', async () => {
    const search = vi.fn(async (text: string) => {
      if (text === query.text) throw refused;
      return text;
    });
    const { result, sent } = await runSpelled(query, search);
    expect(shown(result)).toBe('"10 {g}g/mL"');
    expect(sent).toBe(query.shorter);
  });

  it.each([
    ['a refusal of a query with one spelling', refused, spellQuery('cancer')],
    ['any other failure', serviceUnavailable('down', { reason: 'ncbi_unreachable' }), query],
    ['a cancellation', new DOMException('stop', 'AbortError'), query],
  ])('rejects with %s, after one run', async (_label, error, sent) => {
    const search = vi.fn(() => Promise.reject(error));
    await expect(runSpelled(sent, search)).rejects.toBe(error);
    expect(search).toHaveBeenCalledOnce();
  });
});

describe('withoutHalfMatched', () => {
  const sent = typed(
    '("10 {m}g/mL"[ti] OR "10 {g}g/mL"[ti]) OR ("5 {m}M  dose" OR "5 {g}M  dose") OR "8 {m}g"[ti]',
  );

  it.each([
    ['the Greek letter’s clause alone', ['"10 mug/mL"[ti]'], []],
    ['the micro sign’s clause alone', ['"5 M dose"'], []],
    ['both clauses', ['"10 g/mL"[ti]', '"10 mug/mL"[ti]'], ['"10 g/mL"[ti]', '"10 mug/mL"[ti]']],
    ['one of each pair', ['"10 g/mL"[ti]', '"5 muM dose"'], []],
    // Sent in one spelling, or in another field: the caller's own clause.
    ['an unpaired clause', ['"8 g"[ti]', '"10 g/mL"[tiab]'], ['"8 g"[ti]', '"10 g/mL"[tiab]']],
  ])('of %s', (_label, unmatched, left) => {
    expect(withoutHalfMatched(unmatched, sent)).toEqual(left);
  });

  it('keeps every clause of a query with no pair', () => {
    expect(withoutHalfMatched(['"10 mug"[ti]'], typed('"10 {g}g"[ti]'))).toEqual(['"10 mug"[ti]']);
  });
});

describe('the micro sign — linear time', () => {
  const fill = (text: string, n: number) => text.repeat(Math.floor(n / text.length));

  it.each<[string, (n: number) => string]>([
    ['quoted amounts', (n) => fill('"1 \u00b5g/mL"[ti] ', n)],
    ['unquoted amounts', (n) => fill('1 \u00b5g/mL ', n)],
    ['amounts in another unit', (n) => fill('1 \u00b5g ', n)],
    ['a unit and a long gap', (n) => `1 \u00b5g${fill(' /', n)}x`],
    ['a unit per many units', (n) => `1 \u00b5g ${fill('per ', n)}x`],
    ['a unit per kg and a long gap', (n) => `1 \u00b5g/kg${fill(' ', n)}x`],
    ['two long gaps', (n) => `1 \u00b5g${fill(' ', n / 2)}kg${fill(' ', n / 2)}x`],
    ['kg after kg', (n) => `1 \u00b5g/${fill('kg/', n)}`],
    ['a metre and a long gap', (n) => `1 \u00b5g/m${fill(' ', n)}x`],
    ['one long run of digits', (n) => `${fill('1', n)} \u00b5g`],
    ['digits and points with no unit', (n) => `\u00b5${fill('1.,', n)}`],
    ['a number and a long gap', (n) => `\u00b51${fill(' -', n)}x`],
    ['numbers and gaps', (n) => `\u00b5${fill('1  -  ', n)}`],
    ['a unit and long punctuation', (n) => `1 \u00b5g/mL${fill('.', n)}x ${fill('.', n)}`],
    ['a run of micro signs', (n) => fill('\u00b5', n)],
    ['a Greek run with accents', (n) => `\u00b5 ${fill('\u03b1\u0301', n)}`],
    ['hyphens', (n) => `\u00b5${fill('-', n)}`],
    ['open parentheses', (n) => `${fill('(', n)}"1 \u00b5g/mL"`],
    ['nested parentheses', (n) => `${fill('(', n / 2)}"1 \u00b5g/mL"${fill(')', n / 2)}[ti]`],
    ['open brackets', (n) => `\u00b5${fill('[a', n)}`],
    ['one open quote', (n) => `\u00b5"${fill('a ', n)}`],
    ['operators', (n) => `\u00b5 ${fill('OR ', n)}`],
    ['one long line ending in a break', (n) => `${fill('"1 \u00b5g/mL" x', n)}\ny`],
    ['line breaks throughout', (n) => fill('1 \u00b5g \r\n', n)],
  ])(
    'scales linearly from 5k to 320k characters: %s',
    (_label, build) => {
      const run = (value: string) => {
        const { text } = spellQuery(value);
        withoutHalfMatched(['"1 g/mL"[ti]'], `${text} ${MU}`);
      };
      const base = build(5_000);
      const baselines: number[] = [];
      let largest = 0;
      for (let n = 5_000; n <= 320_000; n *= 2) {
        const value = build(n);
        baselines.push(cpuMsPerCall(5_000, () => run(base)));
        largest = cpuMsPerCall(n, () => run(value));
        expect(largest).toBeLessThan(5_000);
      }
      expect(largest / Math.max(...baselines, 0.0005)).toBeLessThan(256);
    },
    0,
  );
});
