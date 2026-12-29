/**
 * @fileoverview Unit tests for how an unquoted author name is read from ESearch's report
 * (#388): what counts as initials, which names of an `author` filter are to be quoted,
 * which are only noted, which are left alone, and the names a query holds under a field
 * tag, with the linear-time cases. The translations are ESearch's own, 2026-12-28.
 * @module tests/mcp-server/tools/definitions/_author-names.test
 */

import { describe, expect, it } from 'vitest';
import {
  isInitials,
  nameNotices,
  nameReport,
  readAuthorNames,
  splitQueryNames,
  withoutNameMarks,
} from '@/mcp-server/tools/definitions/_author-names.js';
import { cpuMsPerCall } from '../../../_helpers.js';

/** An ESearch report of one search. */
const report = (queryTranslation: string, ...PhraseNotFound: string[]) => ({
  queryTranslation,
  ...(PhraseNotFound.length > 0 && { errorList: { PhraseNotFound } }),
});

/** How the one author `name` was read, sent as the whole term. */
const read = (name: string, translation: string, ...unknown: string[]) =>
  readAuthorNames([name], nameReport(report(translation, ...unknown), `${name}[Author]`));

describe('isInitials', () => {
  it.each(
    'S|s|SJ|sj|S.|S.J.|S. J.|S J T|J.-K.|É|LI|MD|S Jr|SJ Jr.|S 3rd|S III|S MD|SJ PhD|MD, PhD|MPH|Jr J|et al|S et al.|'.split(
      '|',
    ),
  )('takes %j for initials', (text) => {
    expect(isInitials(text)).toBe(true);
  });

  it.each('Smith|Sam|Yu|yu|Ng|ng|Li J|WU Y|LEE|Collins S|Study Group|S Lee'.split('|'))(
    'takes %j for a name',
    (text) => {
      expect(isInitials(text)).toBe(false);
    },
  );
});

describe('readAuthorNames', () => {
  it.each([
    ['initials alone', 'Buckbery S', 'S[Author]', ['Buckbery']],
    ['two run together', 'Buckbery SJ', 'SJ[Author]', ['Buckbery']],
    ['two apart', 'Buckbery S. J.', 's j[Author]', ['Buckbery']],
    ['a comma', 'Buckbery,S', 'S[Author]', ['Buckbery']],
    ['lower case', 'buckbery sj', 'sj[Author]', ['buckbery']],
    ['a generation', 'Buckbery S Jr', 's jr[Author]', ['Buckbery']],
    ['a degree', 'Buckbery S PhD', '"S"[All Fields] AND PhD[Author]', ['Buckbery']],
    ['an apostrophe', "O'Buckbery S", 'S[Author]', ["O'Buckbery"]],
    ['a curly one', 'O’Buckbery S', 'S[Author]', ["O'Buckbery"]],
    ['a hyphen', 'Buckbery-Jones S', 'S[Author]', ['Buckbery-Jones']],
    ['an accent', 'Bückbery S', 'S[Author]', ['Buckbery']],
    ['two unknown words', 'Wwwwz Qqqqx S', 'S[Author]', ['Wwwwz', 'Qqqqx']],
    ['another field’s tag', 'Buckbery S', 'S[Investigator]', ['Buckbery']],
    [
      'a pasted list',
      'Buckbery S et al',
      '"S"[All Fields] AND (al, et[Author] OR et al[Author])',
      ['Buckbery'],
    ],
    [
      'a word before it in other fields',
      'Smith Buckbery J',
      '("smith"[All Fields] OR "smiths"[All Fields]) AND J[Author]',
      ['Buckbery'],
    ],
    [
      'a particle',
      'De Buckbery M',
      '("drug effects"[MeSH Subheading] OR "de"[All Fields]) AND M[Author]',
      ['Buckbery'],
    ],
    // ESearch reports nothing of these: it knows the surname as a word of other fields.
    ['no reported word', 'Buckberry M', '"Buckberry"[All Fields] AND M[Author]', []],
    [
      'variants of the surname',
      'Einstein Q',
      '("einstein"[All Fields] OR "einsteins"[All Fields]) AND Q[Author]',
      [],
    ],
  ])('finds only initials searched with %s', (_, name, translation, unknown) => {
    expect(read(name, translation, ...unknown)).toEqual({ missing: [name], split: [], whole: [] });
  });

  it.each([
    ['Buckbery Smith', 'Smith[Author]', ['Buckbery'], [['Buckbery'], ['Smith'], []]],
    ['Buckbery Yu', 'Yu[Author]', ['Buckbery'], [['Buckbery'], ['Yu'], []]],
    [
      'Buckbery Collins S',
      's, collins[Author] OR collins s[Author]',
      ['Buckbery'],
      [['Buckbery'], ['Collins S'], []],
    ],
    ['Buckbery WU Y', 'y, wu[Author] OR wu y[Author]', ['Buckbery'], [['Buckbery'], ['WU Y'], []]],
    [
      'Buckbery S, Jones K',
      '"S"[All Fields] AND jones k[Author]',
      ['Buckbery'],
      [['Buckbery'], ['Jones K'], ['S']],
    ],
    [
      'Smith Jones Qqqqx S',
      'smith jones[Author] AND S[Author]',
      ['Qqqqx'],
      [['Qqqqx'], ['Smith Jones', 'S'], []],
    ],
    ['S Buckberry', '"S"[All Fields] AND Buckberry[Author]', [], [[], ['Buckberry'], ['S']]],
    ['M. K. Nguyen', '"M"[All Fields] AND k nguyen[Author]', [], [[], ['K. Nguyen'], ['M']]],
    [
      'Dr Smith JQ',
      '("dev rev"[Journal] OR "dr"[All Fields]) AND smith jq[Author]',
      [],
      [[], ['Smith JQ'], ['Dr']],
    ],
    [
      'Qqqqx Study Group',
      '"study group"[Author - Corporate]',
      ['Qqqqx'],
      [['Qqqqx'], ['Study Group'], []],
    ],
  ])('says what PubMed searched for %j', (name, translation, unknown, parts) => {
    const [dropped, names, others] = parts;
    expect(read(name, translation, ...unknown)).toEqual({
      missing: [],
      split: [{ name, dropped, names, others }],
      whole: [],
    });
  });

  it.each([
    ['initials', 'Buckberry S', 'buckberry s[Author]', []],
    ['initials PubMed parts', 'Smith J.Q.', 'smith j q[Author]', []],
    ['a forename', 'Smith, John', 'smith, john[Author]', []],
    ['the initials first', 'JQ Smith', 'smith, jq[Author]', []],
    ['a letter that has no plain form', 'Østergaard LJ', 'ostergaard lj[Author]', []],
    ['a hyphen', 'Garcia-Lopez M', 'garcia lopez m[Author]', []],
    ['a wildcard', 'Smith J*', '"smith j*"[Author]', []],
    ['a surname of one letter', 'O J', 'o j[Author]', []],
    ['another alphabet beside it', 'Wang W 王伟', 'wang w[Author]', []],
    [
      'a second name after a comma',
      'Smith J, Jones K',
      '(j, smith[Investigator] OR smith j[Author]) AND jones k[Author]',
      [],
    ],
    [
      'names with commas in them after semicolons',
      'Smith, J.; Busse, W.W.',
      '(j, smith[Investigator] OR smith, j[Author]) AND busse, w w[Author]',
      [],
    ],
    [
      'an "and" in it',
      'Centers for Disease Control and Prevention',
      'centers for disease control and prevention[Author]',
      [],
    ],
    ['double quotes', '"Buckbery" S', 'S[Author]', ['Buckbery']],
    ['one word', 'Buckbery', 'Buckbery[Author]', ['Buckbery']],
    // PubMed drops these whole, since the last word is the one it does not know.
    ['an unknown last word', 'S Buckbery', 'S Buckbery[Author]', ['Buckbery']],
    ['initials no author has', 'Smith QZX', 'smith[Author]', ['QZX']],
    ['nothing that shows how it ran', 'Buckbery S', '"cancer"[All Fields]', []],
  ])('leaves a name with %s', (_, name, translation, unknown) => {
    expect(read(name, translation, ...unknown)).toEqual({ missing: [], split: [], whole: [name] });
  });

  it('reads each name of a group by itself', () => {
    const names = ['Buckbery S', 'Smith JQ', 'Buckbery Smith', 'S Buckbery', 'Buckbery S'];
    const ran = report(
      'S[Author] OR smith, jq[Author] OR smith jq[Author] OR Smith[Author]',
      'Buckbery',
    );
    expect(readAuthorNames(names, nameReport(ran, names.join(' OR ')))).toEqual({
      missing: ['Buckbery S'],
      split: [{ name: 'Buckbery Smith', dropped: ['Buckbery'], names: ['Smith'], others: [] }],
      whole: ['Smith JQ', 'S Buckbery'],
    });
  });
});

/** ESearch gives a term back as sent, unmapped, when one beside an AND or a NOT matches nothing. */
describe('nameReport — a term sent back', () => {
  const TERM = 'methylation NOT zzqxwq[ti] AND Buckbery S[Author]';

  it.each([
    ['one that names what it missed', report(TERM, 'zzqxwq', 'Buckbery'), true],
    [
      'one that missed a quoted phrase',
      { queryTranslation: TERM, warningList: { QuotedPhraseNotFound: ['"x"[Journal]'] } },
      true,
    ],
    ['a mapped one', report('"methylation"[MeSH Terms] AND S[Author]', 'Buckbery'), false],
    ['one that missed nothing', report(TERM), false],
  ])('reads %s', (_, result, sentBack) => {
    expect(nameReport(result, TERM).sentBack).toBe(sentBack);
  });

  it('settles no name’s initials, and says which word was dropped', () => {
    const { missing, split } = readAuthorNames(
      ['Buckbery S'],
      nameReport(report(TERM, 'zzqxwq', 'Buckbery'), TERM, 'methylation NOT zzqxwq[ti]'),
    );
    expect(missing).toEqual([]);
    expect(split).toEqual([
      { name: 'Buckbery S', dropped: ['Buckbery'], names: ['S'], others: [] },
    ]);
  });

  it('leaves a name whose word the rest of the search holds too', () => {
    const term = 'methylation NOT Buckberry[ti] AND Buckberry S[Author]';
    const ran = nameReport(report(term, 'Buckberry'), term, 'methylation NOT Buckberry[ti]');
    expect(readAuthorNames(['Buckberry S'], ran).whole).toEqual(['Buckberry S']);
  });
});

describe('splitQueryNames', () => {
  it.each([
    ['Buckbery S[au]', 'S[Author]', ['Buckbery'], 'Buckbery S', '[au]'],
    [
      'cancer AND Buckbery S [1au]',
      '"cancer"[All Fields] AND S[Author - First]',
      ['Buckbery'],
      'Buckbery S',
      '[1au]',
    ],
    ['(Buckbery S)[au]', 'S[Author]', ['Buckbery'], 'Buckbery S', '[au]'],
    ['Buckbery S[ir]', 'S[Investigator]', ['Buckbery'], 'Buckbery S', '[ir]'],
    ['Buckbery S[Full Author Name]', 'S[Author]', ['Buckbery'], 'Buckbery S', '[Full Author Name]'],
    // Nothing marks where the name begins: it is read from the word PubMed dropped.
    [
      'cancer Buckbery S[au]',
      '"cancer"[All Fields] AND S[Author]',
      ['Buckbery'],
      'Buckbery S',
      '[au]',
    ],
    [
      'van der Buckbery S[au]',
      '(van der[Author]) AND S[Author]',
      ['Buckbery'],
      'Buckbery S',
      '[au]',
    ],
    // Or from the word before the initials, or from the initials before a surname.
    [
      'cancer O’Buckberry M[au]',
      '("cancer"[All Fields] AND "O\'Buckberry"[All Fields]) AND M[Author]',
      [],
      'O’Buckberry M',
      '[au]',
    ],
    ['(T. Jung[au])', '"T"[All Fields] AND Jung[Author]', [], 'T. Jung', '[au]'],
    [
      'cancer AND M. S. Ortin[au]',
      '"cancer"[All Fields] AND (m s[Author] AND Ortin[Author])',
      [],
      'M. S. Ortin',
      '[au]',
    ],
  ])('finds the split name in %j', (query, translation, unknown, name, tag) => {
    const { split } = splitQueryNames(query, report(translation, ...unknown));
    expect(split.map((each) => [each.name, each.tag])).toEqual([[name, tag]]);
  });

  it.each([
    [
      'a name PubMed holds',
      'cancer AND Smith J[au]',
      '"cancer"[All Fields] AND smith j[Author]',
      [],
    ],
    [
      'a topic right before one',
      'vitamin D Smith J[au]',
      '"vitamin d"[MeSH Terms] AND smith j[Author]',
      [],
    ],
    ['a quoted name', '"Buckbery S"[au]', '"Buckbery S"[Author]', []],
    ['another field', 'Buckbery S[ti]', '"S"[Title]', ['Buckbery']],
    ['no field tag', 'Buckbery S', '"S"[All Fields]', ['Buckbery']],
    ['a name dropped whole', 'S Buckbery[au] OR heart', '"heart"[MeSH Terms]', ['Buckbery']],
    [
      'a word missed elsewhere in a term sent back',
      'Buckberry[ti] AND Buckberry S[au]',
      'Buckberry[ti] AND Buckberry S[au]',
      ['Buckberry'],
    ],
  ])('finds none in %s', (_, query, translation, unknown) => {
    expect(splitQueryNames(query, report(translation, ...unknown))).toEqual({
      rest: query,
      split: [],
    });
  });

  // PubMed applies no field tag written after a group that holds an operator.
  it('says a word went to other fields when the tag after its group did nothing', () => {
    const { split } = splitQueryNames(
      '(Smith JQ OR Buckbery S)[au]',
      report('smith jq[Author] OR "S"[All Fields]', 'Buckbery'),
    );
    expect(split).toMatchObject([{ name: 'Buckbery S', names: [], others: ['S'] }]);
  });
});

describe('nameNotices', () => {
  const none = { missing: [], split: [], whole: [] };

  it('gives the advice once for several names, and names each once', () => {
    const { notices } = nameNotices(
      'Buckbery S[au] OR Buckbery S[1au] OR Buckbery Smith[au]',
      report('S[Author] OR S[Author - First] OR Smith[Author]', 'Buckbery'),
    );
    expect(notices).toEqual([
      'PubMed has no entry for the name `Buckbery S`: it dropped `Buckbery` and searched for the name `S` instead. PubMed has no entry for the name `Buckbery Smith`: it dropped `Buckbery` and searched for the name `Smith` instead. Check the spelling, or put the name in double quotes, as in `"Buckbery S"[au]`, to match all of it or nothing.',
    ]);
  });

  it('says to write the surname first for a name that opens with initials', () => {
    const { notices } = nameNotices('T. Jung[au]', report('"T"[All Fields] AND Jung[Author]'));
    expect(notices).toEqual([
      'PubMed has no entry for the name `T. Jung`: it searched for the name `Jung` and for `T` in other fields instead. Check the spelling and write the surname first, as in `Smith J`, or put the name in double quotes, as in `"T. Jung"[au]`, to match all of it or nothing.',
    ]);
  });

  it.each([
    ['the name alone', 'cancer AND Buckbery Smith[au]', none, true],
    ['another clause too', 'Buckbery[ti] OR Buckbery Smith[au]', none, false],
    [
      'a filter name dropped whole too',
      'Buckbery Smith[au]',
      { ...none, whole: ['S Buckbery'] },
      false,
    ],
  ])('leaves a word to other sentences by whether it is in %s', (_, query, authors, explained) => {
    const { explains } = nameNotices(query, report('Smith[Author]', 'Buckbery'), authors);
    expect(explains('Buckbery')).toBe(explained);
    expect(explains('zzqxwq')).toBe(false);
  });
});

describe('withoutNameMarks', () => {
  it.each([
    ['Smith Jᵃ', 'Smith J'],
    ['Smith J.ᵃ', 'Smith J.'],
    ['Smith J¹, ²', 'Smith J'],
    ['Smith Jᵃ, ᵇ, Jones Kᶜ', 'Smith J, Jones K'],
    ['(Smith Jᵃ) NOT Jones Kᵇ[au]', '(Smith J) NOT Jones K[au]'],
    ['Smith Jᵃ et al.', 'Smith J'],
    ['Smith J ET AL OR Jones K, et al.', 'Smith J OR Jones K'],
    ['et al', 'et al'],
    ['Smith J et alii', 'Smith J et alii'],
    ['Pet Albert', 'Pet Albert'],
    // Part of the name: more of it follows, or nothing stands before it.
    ['Mᶜ Donald J', 'Mᶜ Donald J'],
    ['Jᵃmes', 'Jᵃmes'],
    ['ᵃ', 'ᵃ'],
    ['Smith Jᵃ Orr K', 'Smith Jᵃ Orr K'],
    ['Smith J', 'Smith J'],
    // Letters of the name in Japanese, which Unicode files with the marks.
    ['ミラー', 'ミラー'],
    ['Sasaki 佐々', 'Sasaki 佐々'],
    ['ミラーᵃ', 'ミラー'],
  ])('reads %s as %s', (names, left) => {
    expect(withoutNameMarks(names)).toBe(left);
  });
});

describe('author names — linear time', () => {
  const SHAPES: [string, (n: number) => string][] = [
    ['names', (n) => 'Buckbery S OR '.repeat(n / 14)],
    ['tagged names', (n) => 'Buckbery S[au] OR '.repeat(n / 18)],
    ['words', (n) => 'S '.repeat(n / 2)],
    ['one long word', (n) => `Buckbery ${'S'.repeat(n)}[au]`],
    ['line breaks', (n) => `x[au]${'  \r\n'.repeat(n / 4)}[au]`],
    ['closing parentheses', (n) => `x${') '.repeat(n / 2)}y[au]`],
    ['one long line ending in a break', (n) => `${'S. '.repeat(n / 3)}\ny[au]`],
    ['open brackets', (n) => '[au '.repeat(n / 4)],
    ['commas', (n) => `${'S,'.repeat(n / 2)}[au]`],
    ['marks', (n) => `Jᵃ, ${'ᵃ, '.repeat(n / 3)}x`],
    ['marks run together', (n) => `J${'ᵃ'.repeat(n)}x`],
    ['separators before no et al', (n) => `J${' ,'.repeat(n / 2)}x`],
    ['an et al that never ends', (n) => `J et${' .'.repeat(n / 2)}x`],
    ['the start of an et al', (n) => `${'et . '.repeat(n / 5)}[au]`],
  ];

  it.each(SHAPES)(
    'reads %s from 5k to 320k characters',
    (_, build) => {
      const reading = (text: string) => () => {
        const ran = report(text, 'Buckbery', text.slice(0, 64));
        nameNotices(text, ran, readAuthorNames(text.split(' OR '), nameReport(ran, text, text)));
        isInitials(text);
        withoutNameMarks(text);
      };
      const base = reading(build(5_000));
      const baselines: number[] = [];
      let largest = 0;
      for (let n = 5_000; n <= 320_000; n *= 2) {
        const large = reading(build(n));
        baselines.push(cpuMsPerCall(5_000, base));
        largest = cpuMsPerCall(n, large);
        expect(largest).toBeLessThan(1_500);
      }
      // Linear work grows 64× across the span; quadratic grows 4096×.
      expect(largest / Math.max(...baselines, 0.0005)).toBeLessThan(256);
    },
    0,
  );
});
