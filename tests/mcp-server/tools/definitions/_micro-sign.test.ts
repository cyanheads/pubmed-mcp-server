/**
 * @fileoverview How a query holding the micro sign or the Greek letter mu is sent, and what
 * is said of it (#396). Which shapes PubMed reads alike was measured on ESearch on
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

describe('spellQuery: an amount in quotes goes out in both spellings', () => {
  it.each([
    ['tagged', '"10 {m}g/mL"[tiab]', '("10 {m}g/mL"[tiab] OR "10 {g}g/mL"[tiab])'],
    ['untagged', '"10 {m}g/mL"', '("10 {m}g/mL" OR "10 {g}g/mL")'],
    ['with no space', '"10{m}g"[tiab]', '("10{m}g"[tiab] OR "10{g}g"[tiab])'],
    ['with hyphens', '"10-{m}m-thick"[tiab]', '("10-{m}m-thick"[tiab] OR "10-{g}m-thick"[tiab])'],
    ['with a decimal', '"0.5 {m}M"[ti]', '("0.5 {m}M"[ti] OR "0.5 {g}M"[ti])'],
    ['with a no-break space', '"10\u00a0{m}g"[tw]', '("10\u00a0{m}g"[tw] OR "10\u00a0{g}g"[tw])'],
    [
      'with a zero-width space',
      '"10 \u200b{m}g"[tiab]',
      '("10 \u200b{m}g"[tiab] OR "10 \u200b{g}g"[tiab])',
    ],
    [
      'with a wildcard on a later word',
      '"10 {m}g/mL*"[tiab]',
      '("10 {m}g/mL*"[tiab] OR "10 {g}g/mL*"[tiab])',
    ],
    ['in moles', '"10 {m}mol/L"[tiab]', '("10 {m}mol/L"[tiab] OR "10 {g}mol/L"[tiab])'],
    ['in square metres', '"10 {m}m2"[tiab]', '("10 {m}m2"[tiab] OR "10 {g}m2"[tiab])'],
    [
      'in grams beside another unit',
      '"5 {m}g in 10 {m}l"[tiab]',
      '("5 {m}g in 10 {m}l"[tiab] OR "5 {g}g in 10 {g}l"[tiab])',
    ],
    [
      'under a proximity modifier',
      '"10 {m}g dose"[tiab:~2]',
      '("10 {m}g dose"[tiab:~2] OR "10 {g}g dose"[tiab:~2])',
    ],
    ['in an affiliation', '"10 {m}m"[ad]', '("10 {m}m"[ad] OR "10 {g}m"[ad])'],
    [
      'with a receptor in the same phrase',
      '"10 {m}M {m}-opioid"[tiab]',
      '("10 {m}M {m}-opioid"[tiab] OR "10 {g}M {g}-opioid"[tiab])',
    ],
    [
      'in curly quotes and full-width brackets',
      '“10 {m}g”［tiab］',
      '(“10 {m}g”［tiab］ OR “10 {g}g”［tiab］)',
    ],
    ['under a tag PubMed does not know', '"10 {m}g"[foo]', '("10 {m}g"[foo] OR "10 {g}g"[foo])'],
    [
      'beside operators',
      'cancer NOT "10 {m}g"[tiab] AND rat',
      'cancer NOT ("10 {m}g"[tiab] OR "10 {g}g"[tiab]) AND rat',
    ],
    ['twice', '"10 {m}g" "5 {m}M"[ti]', '("10 {m}g" OR "10 {g}g") ("5 {m}M"[ti] OR "5 {g}M"[ti])'],
    ['alone in tagged parentheses', '("10 {m}g")[ti]', '(("10 {m}g"[ti] OR "10 {g}g"[ti]))'],
    ['last in them', '(rat "10 {m}g")[ti]', '(rat ("10 {m}g"[ti] OR "10 {g}g"[ti]))'],
    [
      'in ones with an operator, whose tag PubMed ignores',
      '("10 {m}g" OR rat)[ti]',
      '(("10 {m}g" OR "10 {g}g") OR rat)[ti]',
    ],
    ['in nested ones', '(("10 {m}g"))[ti]', '((("10 {m}g" OR "10 {g}g")))[ti]'],
    [
      'in ones inside others',
      '(rat OR ("10 {m}g")[ti])',
      '(rat OR (("10 {m}g" OR "10 {g}g"))[ti])',
    ],
    [
      'after a parenthesis nothing closes',
      '((rat "10 {m}g")[ti]',
      '((rat ("10 {m}g"[ti] OR "10 {g}g"[ti]))',
    ],
    [
      'beside another pair, where PubMed ignores the tag after its own',
      '("10 {m}g")[ti] AND (rat)',
      '(("10 {m}g" OR "10 {g}g"))[ti] AND (rat)',
    ],
    [
      'beside parentheses with an operator, whose tag PubMed ignores',
      '(rat OR mouse)[ti] AND "10 {m}g"[tiab]',
      '(rat OR mouse)[ti] AND ("10 {m}g"[tiab] OR "10 {g}g"[tiab])',
    ],
    [
      'beside two pairs, whose tags PubMed ignores',
      '(rat)[ti] AND (liver)[ti] AND "10 {m}g"[tiab]',
      '(rat)[ti] AND (liver)[ti] AND ("10 {m}g"[tiab] OR "10 {g}g"[tiab])',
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

  it('names what else can match and the search for the Greek letter alone', () => {
    const { notice } = spellQuery(typed('"10 {m}g/mL"[tiab] OR "5 {m}M dose*" OR "5 {m}M dose*"'));
    expect(shown(notice ?? '')).toBe(
      '`"10 {m}g/mL"[tiab]`, `"5 {m}M dose*"` were each searched with both the micro sign `{m}`, which PubMed drops, and the Greek letter `{g}`, which it reads as `mu`, so records that print `10 g/mL`, `5 M dose` match too; for the Greek letter alone, search `"10 mug/mL"[tiab]`, `"5 muM dose*"`.',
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
    ['an unquoted amount', '5 {m}M[tiab]', '`"5 {m}M"[tiab]` finds'],
    ['one among other words', 'rats given .5 {m}M, twice', '`"5 {m}M"` finds'],
    ['a quote nothing closes', '"10 {m}g/mL', '`"10 {m}g/mL"` finds'],
    ['two of them', '{m}CT OR E{m}-myc', '`CT`, `E-myc` find'],
    ['text in a bracket that is no field tag', '[{m}CT]', '`CT` finds'],
    ['a field tag after its parentheses', '({m}CT)[ti]', '`CT[ti]` finds'],
    [
      'an amount in parentheses whose tag is for a later term',
      '("10 {m}g" rat)[ti]',
      '`"10 g"` finds',
    ],
    ['beside one other symbol', '"Δ{m}H"[tiab]', '`"ΔH"[tiab]` finds'],
    // A number before these units alone is common: `20 s` is in 12,020 records, 2 in 100 of
    // which print `20 {m}s`, and the Greek letter finds 299.
    ['seconds', '"20 {m}s"[tiab]', '`"20 s"[tiab]` finds'],
    ['litres', '"5 {m}l"', '`"5 l"` finds'],
    ['volts, amperes', '"100 {m}V" OR "50 {m}A"', '`"100 V"`, `"50 A"` find'],
    ['ohms', '"10 {m}Ω"[tiab]', '`"10 Ω"[tiab]` finds'],
    ['a unit that starts with the letter of another', '"10 {m}mho"', '`"10 mho"` finds'],
    // `10 m*` is `10 months` and `10 mg` too: with it `"10 {m}M*"[tiab]` matched 654,153
    // records, and the Greek letter finds 30,378.
    ['a unit a wildcard ends', '"10 {m}M*"[tiab]', '`"10 M*"[tiab]` finds'],
    ['a longer one', '"10 {m}mol*"', '`"10 mol*"` finds'],
    ['an unquoted one', '10 {m}M*[tiab]', '`10 M*[tiab]` finds'],
    // The pair's parentheses would be a second pair, and PubMed would ignore the `[ti]`.
    [
      'an amount beside parentheses whose field tag PubMed reads',
      '(lung cancer)[ti] AND "10 {m}M"[tiab]',
      '`"10 M"[tiab]` finds',
    ],
    ['an amount before them', '"10 {m}M"[tiab] AND (lung cancer)[ti]', '`"10 M"[tiab]` finds'],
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
    const { text, notice } = spellQuery(typed('{m}-opioid[tiab] AND "5 {m}M"'));
    expect(shown(text)).toBe('{g}-opioid[tiab] AND ("5 {m}M" OR "5 {g}M")');
    expect(shown(notice ?? '')).toMatch(
      /^`"5 \{m\}M"` was searched with both .*\. `\{m\}-opioid\[tiab\]` was searched with the Greek letter .*\.$/,
    );
  });

  it.each([
    ['MeSH', 'Receptors, Opioid, {m}[mh]'],
    ['MeSH, an amount in quotes', '"10 {m}g"[MeSH Terms:noexp]'],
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
    '"αβ{g}δ" OR "10 {m}g"',
    '"10 mug/mL"[tiab] OR “10 g/mL” OR αβγ OR ug NOT (a',
    '"5 g"  [tiab] ',
    '',
  ])('%j', (query) => {
    expect(spellQuery(typed(query))).toEqual({ text: typed(query) });
  });

  it('reads a unit sign and a styled mu as the letters they stand for first', () => {
    expect(shown(spellQuery('"10 ㎍"[tiab]').text)).toBe('("10 {m}g"[tiab] OR "10 {g}g"[tiab])');
    // Beside the character itself they are not the caller's second spelling.
    expect(shown(spellQuery(`"10 ㎍" AND "5 ${MICRO}M"`).text)).toBe(
      '("10 {m}g" OR "10 {g}g") AND ("5 {m}M" OR "5 {g}M")',
    );
    expect(shown(spellQuery('𝜇CT').text)).toBe('{g}CT');
  });
});

describe('runSpelled', () => {
  const query = spellQuery(typed('"10 {m}g"'));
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
    expect(shown(result)).toBe('"10 {g}g"');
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
    ['quoted amounts', (n) => fill('"1 \u00b5g"[ti] ', n)],
    ['unquoted amounts', (n) => fill('1 \u00b5g ', n)],
    ['one long run of digits', (n) => `${fill('1', n)} \u00b5g`],
    ['digits and points with no unit', (n) => `\u00b5${fill('1.,', n)}`],
    ['a number and a long gap', (n) => `\u00b51${fill(' -', n)}x`],
    ['numbers and gaps', (n) => `\u00b5${fill('1  -  ', n)}`],
    ['a unit and long punctuation', (n) => `1 \u00b5g${fill('.', n)}x ${fill('.', n)}`],
    ['a run of micro signs', (n) => fill('\u00b5', n)],
    ['a Greek run with accents', (n) => `\u00b5 ${fill('\u03b1\u0301', n)}`],
    ['hyphens', (n) => `\u00b5${fill('-', n)}`],
    ['open parentheses', (n) => `${fill('(', n)}"1 \u00b5g"`],
    ['nested parentheses', (n) => `${fill('(', n / 2)}"1 \u00b5g"${fill(')', n / 2)}[ti]`],
    ['open brackets', (n) => `\u00b5${fill('[a', n)}`],
    ['one open quote', (n) => `\u00b5"${fill('a ', n)}`],
    ['operators', (n) => `\u00b5 ${fill('OR ', n)}`],
    ['one long line ending in a break', (n) => `${fill('"1 \u00b5g" x', n)}\ny`],
    ['line breaks throughout', (n) => fill('1 \u00b5g \r\n', n)],
  ])(
    'scales linearly from 5k to 320k characters: %s',
    (_label, build) => {
      const run = (value: string) => {
        const { text } = spellQuery(value);
        withoutHalfMatched(['"1 g"[ti]'], `${text} ${MU}`);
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
