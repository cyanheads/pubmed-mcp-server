/**
 * @fileoverview Unit tests for how a caller's PubMed query is read and reported
 * on: what the blank-term check reads (#145), which formatting tags leave it
 * before it is sent (#260), which advice a language that matched nothing gets
 * (#363), what is said of words in letters PubMed does not read (#377), and how the
 * quoted phrases ESearch lists as not found are sorted (#325, #335), with the
 * linear-time cases.
 * @module tests/mcp-server/tools/definitions/_pubmed-query.test
 */

import { describe, expect, it } from 'vitest';
import {
  partitionQuotedPhrases,
  queryNotices,
  withoutFormattingTags,
  withoutTermlessMarkup,
} from '@/mcp-server/tools/definitions/_pubmed-query.js';
import { cpuMsPerCall } from '../../../_helpers.js';

describe('withoutTermlessMarkup — what the blank-term check tests (issue #145)', () => {
  it.each([
    ['asthma[ti]', 'asthma'],
    ['(asthma) AND [mh:noexp]', 'asthma AND '],
    ['[18F] uptake[tiab]', '[18F] uptake'],
    ['[ \r\n]a[\u200b]', 'a'],
    ['[(18F)]', '[18F]'],
    // A bracket runs from its `[` to the next `]`, whatever it holds between.
    ['[x [ti]] y', '[x [ti]] y'],
    ['a] b [ti', 'a] b [ti'],
    ['[ti] a [mh [ti', ' a [mh [ti'],
  ])('reads %j as %j', (query, expected) => {
    expect(withoutTermlessMarkup(query)).toBe(expected);
  });

  it('scales linearly with the length of the query, from 5k to 320k characters', () => {
    const shapes = ['[', '[a ', '[ti] ', '[18F]', '1', '  \r\n'].map(
      (text) => (n: number) => `${text.repeat(Math.floor(n / text.length))}\ny`,
    );
    for (const build of shapes) {
      const base = build(5_000);
      const baselines: number[] = [];
      let largest = 0;
      for (let n = 5_000; n <= 320_000; n *= 2) {
        const query = build(n);
        baselines.push(cpuMsPerCall(5_000, () => withoutTermlessMarkup(base)));
        largest = cpuMsPerCall(n, () => withoutTermlessMarkup(query));
        expect(largest).toBeLessThan(200);
      }
      // Linear work grows 64× across the span; quadratic grows 4096×.
      expect(largest / Math.max(...baselines, 0.0005)).toBeLessThan(256);
    }
  }, 0);
});

describe('queryNotices — a bare phrase that is a language sent (issues #294, #363)', () => {
  const LANGUAGE_ADVICE = 'A language matches by its English name';

  it.each<[string, readonly string[] | undefined, boolean]>([
    ['the filter’s one name', ['en'], true],
    ['one of the filter’s names', ['french', 'en'], true],
    ['none of the filter’s names', ['french', 'english'], false],
    ['no language filter', undefined, false],
  ])('advises on %s', (_label, languages, advised) => {
    const { notices, unmatched } = queryNotices(
      { queryTranslation: '"french"[Language]', errorList: { PhraseNotFound: ['en'] } },
      { ...(languages && { languages }) },
    );
    expect(unmatched).toBe(true);
    expect(notices).toHaveLength(1);
    expect(notices[0]?.includes(LANGUAGE_ADVICE)).toBe(advised);
  });

  // ESearch reports the name without its accents (`español[Language]`, 2026-12-26). (#376)
  it('advises on an accented name, quoting it as PubMed reports it', () => {
    const { notices } = queryNotices(
      { queryTranslation: '"french"[Language]', errorList: { PhraseNotFound: ['espanol'] } },
      { languages: ['español', 'french'] },
    );
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain('PubMed matched nothing for `espanol`');
    expect(notices[0]).toContain(LANGUAGE_ADVICE);
  });
});

describe('queryNotices — a NOT PubMed dropped (issue #370)', () => {
  const ran = (OutputMessage: string[]) =>
    queryNotices(
      { queryTranslation: '"review"[Publication Type]', warningList: { OutputMessage } },
      {},
    );

  it.each([
    ['a NOT that opens the query', ['NOT']],
    ['a lowercase one', ['not']],
    ['one among other messages', ['(', 'NOT', 'No items found.']],
  ])('says %s excluded nothing', (_, messages) => {
    const { notices, unmatched } = ran(messages);
    expect(notices).toEqual([
      'PubMed applies a NOT only between two terms, so it dropped one from this search: what follows `AND NOT`, `OR NOT`, or a NOT that opens the query was searched for, not excluded. Write an exclusion as `a NOT b`, or `all[sb] NOT b` when nothing comes before it.',
    ]);
    expect(unmatched).toBe(false);
  });

  it.each([
    ['no message', []],
    ['another dropped operator', ['OR', 'AND', '(', ':']],
    ['a message that only holds the word', ['No items found.', 'Notes']],
  ])('says nothing for %s', (_, messages) => {
    expect(ran(messages)).toEqual({ notices: [], unmatched: false });
  });
});

/** The first table's reports are what ESearch answers to such a query, translations cut short. 2026-12-28. */
describe('queryNotices — words in letters PubMed drops (issue #377)', () => {
  type Report = Parameters<typeof queryNotices>[0];
  const dropped = (words: string, rest: string) =>
    `PubMed drops letters that are neither Latin nor Greek, so it did not search for ${words}. ${rest}`;
  const IN_QUERY =
    'An operator or field tag beside such a word in `query` can act on something else: write it in Latin letters.';
  const IN_FILTER = 'A filter value holding such a word was searched for the rest of it.';
  const CANCER = '"neoplasms"[MeSH Terms] OR "cancer"[All Fields]';

  it.each<[string, string, Report]>([
    [
      'a field tag left with nothing',
      '王伟[au] AND cancer',
      { queryTranslation: CANCER, errorList: { FieldNotFound: ['au'] } },
    ],
    [
      'a long field tag name',
      'cancer AND "王伟"[Author - Full]',
      {
        queryTranslation: CANCER,
        errorList: { FieldNotFound: ['Author - Full'] },
        warningList: { OutputMessage: ['""'] },
      },
    ],
    [
      'an operator read as a phrase',
      'cancer AND 王伟[la]',
      {
        queryTranslation: 'cancer AND [Language]',
        errorList: { PhraseNotFound: ['AND'] },
        warningList: { OutputMessage: ['No items found.'] },
      },
    ],
    [
      'an operator taken into the next field, which ESearch says nothing about',
      'cancer AND 王伟[tiab]',
      { queryTranslation: '"cancer and"[Title/Abstract]' },
    ],
    [
      'a NOT left with nothing after it',
      'cancer NOT 王伟',
      { queryTranslation: CANCER, warningList: { OutputMessage: ['NOT'] } },
    ],
    [
      'the whole query',
      '王伟',
      { queryTranslation: '', warningList: { OutputMessage: ['No items found.'] } },
    ],
  ])('names the word alone for %s', (_label, query, report) => {
    expect(queryNotices(report, { query })).toEqual({
      notices: [dropped('`王伟`', IN_QUERY)],
      unmatched: true,
    });
  });

  it('keeps the sentences for a tag PubMed does not know, a missing phrase, and a NOT that excluded nothing', () => {
    const { notices } = queryNotices(
      {
        queryTranslation: 'x',
        errorList: { FieldNotFound: ['au', 'Aithor'], PhraseNotFound: ['OR', 'zzqxw'] },
        warningList: { OutputMessage: ['AND', 'NOT'] },
      },
      { query: '王伟[au] OR smith[Aithor] OR zzqxw[ti] OR (asthma AND NOT "copd"[mh])' },
    );
    expect(notices).toEqual([
      dropped('`王伟`', IN_QUERY),
      expect.stringMatching(/^PubMed applies a NOT only between two terms/),
      expect.stringMatching(/^PubMed did not recognize the field tag\(s\) `Aithor` and/),
      expect.stringMatching(/^PubMed matched nothing for `zzqxw`, so that clause/),
    ]);
  });

  it.each([
    ['opens the query', 'NOT 王伟 cancer', true],
    ['follows AND', '王伟 AND NOT cancer', true],
    ['opens a group', '王伟 OR (NOT cancer)', true],
    ['lost the word after it', 'cancer NOT 王伟[tiab]', false],
    ['lost a group', 'cancer AND NOT (王伟 OR 李娜)', false],
    ['stands before another operator', 'cancer NOT 王伟 AND asthma', false],
  ])('says a NOT that %s excluded nothing: %#', (_label, query, stated) => {
    const { notices } = queryNotices(
      { queryTranslation: CANCER, warningList: { OutputMessage: ['NOT'] } },
      { query },
    );
    expect(notices.some((notice) => notice.includes('applies a NOT only'))).toBe(stated);
  });

  it('says a filter value was searched for the rest of it, and leaves the empty-result advice', () => {
    const report = { queryTranslation: 'wang w[Author]' };
    expect(queryNotices(report, { filters: ['Wang W 王伟', 'Lancet柳叶刀', 'Review'] })).toEqual({
      notices: [dropped('`王伟`, `Lancet柳叶刀`', IN_FILTER)],
      unmatched: false,
    });
    expect(queryNotices(report, { query: '癌症 王伟', filters: ['Wang W 王伟'] }).notices).toEqual([
      dropped('`癌症`, `王伟`', `${IN_FILTER} ${IN_QUERY}`),
    ]);
  });

  it('points at the translation where the caller gets one and PubMed sent one', () => {
    const seen = (queryTranslation: string, showsTranslation: boolean) =>
      queryNotices({ queryTranslation }, { query: '癌症', showsTranslation }).notices.join();
    expect(seen('[au]', true)).toMatch(/Latin letters\. `queryTranslation` shows what ran\.$/);
    expect(seen('', true)).toBe(dropped('`癌症`', IN_QUERY));
    expect(seen('[au]', false)).toBe(dropped('`癌症`', IN_QUERY));
  });

  it('fences a word holding no backtick of its own beside one that does', () => {
    const { notices } = queryNotices({ queryTranslation: 'x' }, { query: '`癌症` `x`' });
    expect(notices).toEqual([dropped('`癌症`', IN_QUERY)]);
  });

  it.each([
    'Müller J[au]',
    'Mu\u0308ller J[au]',
    'Ｓｍｉｔｈ Ｊ[au]',
    'Oʼbrien C[au]',
    'TNF-α',
    'αβγ T cell',
  ])('says nothing for %j', (query) => {
    expect(queryNotices({ queryTranslation: 'x' }, { query, filters: [query] })).toEqual({
      notices: [],
      unmatched: false,
    });
  });
});

/** ESearch spells Greek letters out by name and reports a word it did not find that way. */
describe('queryNotices — words in Greek letters (issue #377)', () => {
  const NOT_FOUND = (words: string) =>
    `PubMed spells Greek letters out by name and found nothing that way for ${words}. Write a Greek word in Latin letters.`;

  it('names the word as written, in a query or a filter, instead of its spelled-out letters', () => {
    const report = {
      queryTranslation: 'kappa[Author]',
      errorList: { PhraseNotFound: ['pialphapialphadeltapiomicronupsilonlambdaomicronsigma'] },
    };
    const expected = { notices: [NOT_FOUND('`Παπαδόπουλος`')], unmatched: true };
    expect(queryNotices(report, { query: 'Παπαδόπουλος Κ[ti]' })).toEqual(expected);
    expect(queryNotices(report, { filters: ['Παπαδόπουλος Smith'] })).toEqual(expected);
    // As a name, its 44 records are those of every author with that initial. (#388)
    expect(queryNotices(report, { query: 'Παπαδόπουλος Κ[au]' }).notices).toEqual([
      expect.stringContaining('it dropped `Παπαδόπουλος` and searched for the name `Κ` instead'),
      NOT_FOUND('`Παπαδόπουλος`'),
    ]);
  });

  it('keeps the advice for the field of a quoted phrase that holds one', () => {
    const { notices } = queryNotices(
      {
        queryTranslation: '"Lancet iotaalphataurhoiotakappa"[Journal]',
        warningList: {
          QuotedPhraseNotFound: ['"Lancet iotaalphataurhoiotakappa"[Journal]'],
          OutputMessage: ['No items found.'],
        },
      },
      { filters: ['Lancet Ιατρική'] },
    );
    expect(notices).toEqual([
      NOT_FOUND('`Ιατρική`'),
      expect.stringContaining('A journal matches by its NLM title abbreviation'),
    ]);
  });

  it('says nothing of a word PubMed found, beside another it did not', () => {
    const { notices } = queryNotices(
      { queryTranslation: 'x', errorList: { PhraseNotFound: ['xixixi', 'zzqxw'] } },
      { query: 'αβγ ξξξ zzqxw alphabetagamma' },
    );
    expect(notices).toEqual([
      NOT_FOUND('`ξξξ`'),
      expect.stringMatching(/^PubMed matched nothing for `zzqxw`, so that clause/),
    ]);
  });
});

describe('queryNotices — linear time in the query (issue #377)', () => {
  const fill = (text: string, n: number) => text.repeat(Math.floor(n / text.length));

  it.each<[string, (n: number) => string]>([
    ['words PubMed drops', (n) => fill('王伟 ', n)],
    ['Greek words', (n) => fill('αβγ ', n)],
    ['NOTs with nothing after them', (n) => fill('NOT ', n)],
    ['openers', (n) => `王 NOT ${fill('(', n)}`],
    ['brackets', (n) => `王 ${fill('[a', n)}`],
    ['one opened bracket', (n) => `王 [${fill('a ', n)}`],
    ['a long digit run', (n) => `王 ${fill('1', n)}`],
    ['one long line ending in a break', (n) => `王 ${fill('§1 x', n)}\ny`],
    ['line breaks throughout', (n) => `王${fill('  \r\n', n)}`],
  ])(
    'scales linearly from 5k to 320k characters: %s',
    (_label, build) => {
      const run = (query: string) =>
        queryNotices(
          {
            queryTranslation: 'x',
            errorList: { PhraseNotFound: ['alphabetagamma'] },
            warningList: { OutputMessage: ['NOT'] },
          },
          { query, filters: [query] },
        );
      const base = build(5_000);
      const baselines: number[] = [];
      let largest = 0;
      for (let n = 5_000; n <= 320_000; n *= 2) {
        const query = build(n);
        baselines.push(cpuMsPerCall(5_000, () => run(base)));
        largest = cpuMsPerCall(n, () => run(query));
        expect(largest).toBeLessThan(1_000);
      }
      expect(largest / Math.max(...baselines, 0.0005)).toBeLessThan(256);
    },
    0,
  );
});

describe('withoutFormattingTags — which tags are removed (issue #260)', () => {
  // A bare opener (`<i>`) is removed and so is the closer that pairs with it; an
  // opener with attributes and its closer are kept; a closer with nothing of its
  // name open is removed. Pairing runs per tag name, innermost first.
  it.each([
    ['a bare pair', '<i>x</i>', 'x'],
    ['an attribute-bearing pair', '<i class="a">x</i>', '<i class="a">x</i>'],
    ['an attribute-bearing pair, any case', '<I CLASS="a">x</i>', '<I CLASS="a">x</i>'],
    [
      'a bare pair inside an attribute-bearing one',
      '<i class="a"><i>x</i></i>',
      '<i class="a">x</i>',
    ],
    [
      'an attribute-bearing pair inside a bare one',
      '<i><i class="a">x</i></i>',
      '<i class="a">x</i>',
    ],
    ['a bare tag of another name inside', '<i class="a"><b>x</i></b>', '<i class="a">x</i>'],
    [
      'a stray closer after an attribute-bearing pair',
      '<b id="1">x</b> y</b>',
      '<b id="1">x</b> y',
    ],
    ['a closer of another name only', '<i class="a">x</b>', '<i class="a">x'],
    ['a closer before its opener', '</u>x<u title="t">', 'x<u title="t">'],
    ['an unclosed attribute-bearing opener', '<em lang="la">x', '<em lang="la">x'],
    ['bare closers with nothing open', 'x</strong></i>', 'x'],
  ])('%s', (_label, text, expected) => {
    expect(withoutFormattingTags(text)).toBe(expected);
  });
});

describe('withoutFormattingTags — linear time on adversarial input (issue #260)', () => {
  /** CPU time of `run`, in ms — this thread's user + system time, not wall clock. */
  const cpuMs = (run: () => void): number => {
    const start = process.threadCpuUsage();
    run();
    const { user, system } = process.threadCpuUsage(start);
    return (user + system) / 1000;
  };

  /** Fastest of three single-call measurements after one warm-up call. */
  const fastestMs = (text: string): number => {
    withoutFormattingTags(text);
    return Math.min(...Array.from({ length: 3 }, () => cpuMs(() => withoutFormattingTags(text))));
  };

  /** The text is sent unchanged: it holds no complete formatting tag, or only kept ones. */
  const unchanged = (text: string) => text;
  const removed = () => '';

  it.each<[string, (n: number) => string, (text: string, n: number) => string]>([
    ['an opener with no closing bracket, repeated', (n) => '<i'.repeat(n / 2), unchanged],
    [
      'a closer prefix that never completes, repeated',
      (n) => '</stron'.repeat(Math.floor(n / 7)),
      unchanged,
    ],
    ['nested openers', (n) => `${'<a'.repeat(n / 4)}${'>'.repeat(n / 2)}`, unchanged],
    ['a formatting tag at every position', (n) => '<i>'.repeat(Math.floor(n / 3)), removed],
    [
      'an attribute-bearing opener, repeated',
      (n) => '<i class="a">'.repeat(Math.floor(n / 13)),
      unchanged,
    ],
    ['a closer with nothing open, repeated', (n) => '</i>'.repeat(n / 4), removed],
    [
      'attribute-bearing and bare openers, then their closers',
      (n) =>
        `${'<i class="a"><i>'.repeat(Math.floor(n / 32))}${'</i></i>'.repeat(Math.floor(n / 16))}`,
      // Each kept opener keeps one closer; the bare openers' closers and the
      // closers left over once nothing is open are removed.
      (_text, n) =>
        `${'<i class="a">'.repeat(Math.floor(n / 32))}${'</i>'.repeat(Math.floor(n / 32))}`,
    ],
    ['an attribute-bearing opener that never closes', (n) => '<i a'.repeat(n / 4), unchanged],
    ['one long line ending in a break', (n) => `${'§1 x'.repeat(n / 4)}\ny`, unchanged],
    ['line breaks throughout', (n) => '  \r\n'.repeat(n / 4), unchanged],
  ])('scales linearly from 5k to 320k characters: %s', (_label, build, sent) => {
    // Doubling from 5k, each size checked against the outcome and the absolute
    // bound before the next runs.
    const times: number[] = [];
    for (let n = 5_000; n <= 320_000; n *= 2) {
      const text = build(n);
      expect(withoutFormattingTags(text)).toBe(sent(text, n));
      const ms = fastestMs(text);
      expect(ms).toBeLessThan(200);
      times.push(ms);
    }
    // Linear work grows 64× across the span; quadratic grows 4096×.
    expect((times.at(-1) ?? 0) / Math.max(times[0] ?? 0, 0.05)).toBeLessThan(256);
  });
});

describe('partitionQuotedPhrases — which phrases ESearch searched as words (issue #325)', () => {
  it.each([
    [
      'a phrase absent from the translation with a word quoted there',
      ['"dapagliflozin mortality"'],
      '"dapagliflozin"[All Fields] AND "mortality"[MeSH Terms]',
      { searchedAsWords: ['"dapagliflozin mortality"'], matchedNothing: [] },
    ],
    [
      'a phrase kept whole, in any case',
      ['"Zzqxw Yyqzv"'],
      '"zzqxw yyqzv" AND heart',
      { searchedAsWords: [], matchedNothing: ['"Zzqxw Yyqzv"'] },
    ],
    [
      // ESearch keeps `" zzqxw yyqzv"` padded in the translation and lists it
      // trimmed in QuotedPhraseNotFound, as captured.
      'a phrase kept whole inside padding its report trims',
      ['"zzqxw yyqzv"'],
      '" zzqxw yyqzv" AND heart',
      { searchedAsWords: [], matchedNothing: ['"zzqxw yyqzv"'] },
    ],
    [
      'a phrase dropped with none of its words in the translation',
      ['"zzqxw yyqzv"'],
      '"heart"[MeSH Terms] OR "heart"[All Fields]',
      { searchedAsWords: [], matchedNothing: ['"zzqxw yyqzv"'] },
    ],
    [
      'a word present only unquoted',
      ['"heart zzqxw"'],
      'heart[All Fields]',
      { searchedAsWords: [], matchedNothing: ['"heart zzqxw"'] },
    ],
    [
      // ESearch writes a word it mapped as part of a longer unit only inside
      // that unit's terms: `"b cell zzqxw"` (278,723), `"vitamin d zzqxw"`
      // (117,443), and `"x ray zzqxw"` (2,584,319) all searched as words.
      'a word present only inside a longer quoted term',
      ['"heart zzqxw"'],
      '"heart failure"[MeSH Terms]',
      { searchedAsWords: ['"heart zzqxw"'], matchedNothing: [] },
    ],
    [
      'a two-word unit ESearch mapped whole, as captured for `"t cell zzqxw"` (610,735)',
      ['"t cell zzqxw"'],
      '"t lymphocytes"[MeSH Terms] OR "t lymphocytes"[All Fields] OR "t cell"[All Fields]',
      { searchedAsWords: ['"t cell zzqxw"'], matchedNothing: [] },
    ],
    [
      'a unit whose words share no term on their own, as captured for `"x ray zzqxw"`',
      ['"x ray zzqxw"'],
      '"diagnostic imaging"[MeSH Subheading] OR ("diagnostic"[All Fields] AND "imaging"[All Fields]) OR "diagnostic imaging"[All Fields] OR "x ray"[All Fields] OR "x rays"[MeSH Terms] OR "x rays"[All Fields]',
      { searchedAsWords: ['"x ray zzqxw"'], matchedNothing: [] },
    ],
    [
      'a word ESearch spells as two, only one of which a term holds',
      ['"zzqxw\'s yyqzv"'],
      '"heart"[MeSH Terms] OR "heart s"[All Fields]',
      { searchedAsWords: [], matchedNothing: ['"zzqxw\'s yyqzv"'] },
    ],
    [
      'a tagged phrase, never searched as words',
      ['"dapagliflozin mortality"[tiab]'],
      '"dapagliflozin"[All Fields]',
      { searchedAsWords: [], matchedNothing: ['"dapagliflozin mortality"[tiab]'] },
    ],
    [
      'a word of punctuation alone, which spells no term, beside an empty quoted term',
      ['"zzqxw & yyqzv"'],
      '"" AND heart',
      { searchedAsWords: [], matchedNothing: ['"zzqxw & yyqzv"'] },
    ],
    [
      'each phrase on its own, in ESearch’s order',
      ['"zzqxw yyqzv"', '"sglt-2 zzqxw"', '"dapagliflozin mortality"[tiab]', '"crohn\'s zzqxw"'],
      '"zzqxw yyqzv" AND "sglt 2"[All Fields] AND "crohn s"[All Fields]',
      {
        searchedAsWords: ['"sglt-2 zzqxw"', '"crohn\'s zzqxw"'],
        matchedNothing: ['"zzqxw yyqzv"', '"dapagliflozin mortality"[tiab]'],
      },
    ],
  ])('sorts %s', (_label, phrases, queryTranslation, expected) => {
    expect(partitionQuotedPhrases(phrases, queryTranslation)).toEqual(expected);
  });

  describe('linear time on adversarial input', () => {
    /** The 64× span a shape is timed over, doubling from its first size. */
    const FULL = { from: 5_000, to: 320_000 };
    /**
     * A shape that runs a regex over a long run stays below the ~80k characters
     * past which Bun's regex engine can switch to a slower mode, so the step
     * would read as growth; it still spans 64×.
     */
    const BELOW_REGEX_SWITCH = { from: 1_250, to: 80_000 };

    /** `n` characters of translation holding `count` distinct quoted terms of one length, sharing all but their end. */
    const longTerms = (n: number, count: number) =>
      Array.from(
        { length: count },
        (_, i) => `"${'a'.repeat(n / count - 12)}${String(i).padStart(4, '0')}"[tiab] `,
      ).join('');

    /**
     * Times `partitionQuotedPhrases` over `span`, doubling, each size checked by
     * `verify` and against the absolute bound before the next runs, with the
     * first size timed again beside it so a core switch between readings cannot
     * skew the ratio.
     */
    const expectLinear = (
      span: typeof FULL,
      build: (n: number) => [string[], string],
      verify: (phrases: string[], sorted: ReturnType<typeof partitionQuotedPhrases>) => void,
    ) => {
      const [basePhrases, baseTranslation] = build(span.from);
      const baselines: number[] = [];
      let largest = 0;
      for (let n = span.from; n <= span.to; n *= 2) {
        const [phrases, translation] = build(n);
        verify(phrases, partitionQuotedPhrases(phrases, translation));
        baselines.push(
          cpuMsPerCall(span.from, () => partitionQuotedPhrases(basePhrases, baseTranslation)),
        );
        largest = cpuMsPerCall(n, () => partitionQuotedPhrases(phrases, translation));
        expect(largest).toBeLessThan(200);
      }
      // Linear work grows 64× across the span; quadratic grows 4096×. The least
      // growth over the baselines read beside each size is the one asserted.
      expect(largest / Math.max(...baselines, 0.0005)).toBeLessThan(256);
    };

    /**
     * Worst cases for the translation's term split and set, the phrase check,
     * the word split, and the punctuation pattern — many words against few
     * terms, many distinct terms, long terms sharing a prefix, quotes
     * throughout, a punctuation run inside a word, many phrases — then the two
     * line-break shapes, and the same for the author-term scan (#335): an
     * unclosed tag, empty author tags, many distinct author terms, runs of
     * operators and commas, one long author term, and the two line-break shapes
     * inside one. Half of each size is phrase text, half translation, except
     * the author-term shapes, which put it in the translation; the digit run
     * and the term-heavy shapes carry the full 5k–320k span.
     */
    it.each<
      [
        string,
        typeof FULL,
        (n: number) => [string[], string],
        (phrases: string[]) => ReturnType<typeof partitionQuotedPhrases>,
      ]
    >([
      [
        'a phrase of many words, none quoted in the translation',
        BELOW_REGEX_SWITCH,
        (n) => [[`"${'ab '.repeat(n / 6)}"`], `"${'xy'.repeat(n / 4)}"`],
        (phrases) => ({ searchedAsWords: [], matchedNothing: phrases }),
      ],
      [
        'many distinct quoted terms',
        FULL,
        (n) => [
          ['"zzqxw 7"'],
          Array.from({ length: n / 16 }, (_, i) => `"${i + 10_000}"[pmid] `).join(''),
        ],
        (phrases) => ({ searchedAsWords: [], matchedNothing: phrases }),
      ],
      [
        'long terms sharing all but their end, matched by none',
        FULL,
        (n) => [
          [
            `"${longTerms(n / 2, 8)
              .replaceAll('"', '')
              .replaceAll('[tiab]', 'x')}"`,
          ],
          longTerms(n / 2, 8),
        ],
        (phrases) => ({ searchedAsWords: [], matchedNothing: phrases }),
      ],
      [
        'quotes throughout the translation',
        FULL,
        (n) => [['"zzqxw yyqzv"'], '"'.repeat(n)],
        (phrases) => ({ searchedAsWords: [], matchedNothing: phrases }),
      ],
      [
        'a punctuation run inside a word',
        BELOW_REGEX_SWITCH,
        (n) => [[`"zz${'-'.repeat(n / 2)}yy qq"`], `"zz yy"[All Fields]${' '.repeat(n / 2)}`],
        (phrases) => ({ searchedAsWords: phrases, matchedNothing: [] }),
      ],
      [
        'a long digit run',
        FULL,
        (n) => [[`"${'1'.repeat(n / 2)} 2"`], `"${'1'.repeat(n / 2)}"[All Fields]`],
        (phrases) => ({ searchedAsWords: phrases, matchedNothing: [] }),
      ],
      [
        'many short phrases',
        FULL,
        (n) => [
          Array.from({ length: n / 20 }, (_, i) => `"w${i} vv"`),
          `"vv"[All Fields]${' '.repeat(n / 2)}`,
        ],
        (phrases) => ({ searchedAsWords: phrases, matchedNothing: [] }),
      ],
      [
        'one long line ending in a break',
        BELOW_REGEX_SWITCH,
        (n) => [[`"${'x'.repeat(n / 2)}\ny"`], `"${'x'.repeat(n / 2)}\ny"`],
        (phrases) => ({ searchedAsWords: [], matchedNothing: phrases }),
      ],
      [
        'line breaks throughout',
        BELOW_REGEX_SWITCH,
        (n) => [[`"${'  \r\n'.repeat(n / 8)}a"`], `"${'  \r\n'.repeat(n / 8)}"`],
        (phrases) => ({ searchedAsWords: [], matchedNothing: phrases }),
      ],
      [
        'an unclosed tag',
        FULL,
        (n) => [['"zzqxw yyqzv"'], '['.repeat(n)],
        (phrases) => ({ searchedAsWords: [], matchedNothing: phrases }),
      ],
      [
        'a word and an unclosed tag, repeated',
        FULL,
        (n) => [['"zzqxw yyqzv"'], 'a['.repeat(n / 2)],
        (phrases) => ({ searchedAsWords: [], matchedNothing: phrases }),
      ],
      [
        'an author tag holding no term, repeated',
        FULL,
        (n) => [['"zzqxw yyqzv"'], '[Author]'.repeat(n / 8)],
        (phrases) => ({ searchedAsWords: [], matchedNothing: phrases }),
      ],
      [
        'many distinct author terms, one of them inside the phrase',
        FULL,
        (n) => [
          ['"w7 zzqxw"'],
          Array.from({ length: n / 25 }, (_, i) => `w${i}, zzqxw[Author] OR `).join(''),
        ],
        (phrases) => ({ searchedAsWords: phrases, matchedNothing: [] }),
      ],
      [
        'an operator run before an author term',
        FULL,
        (n) => [['"zzqxw yyqzv"'], `${'AND '.repeat(n / 4)}zzqxw[Author]`],
        (phrases) => ({ searchedAsWords: phrases, matchedNothing: [] }),
      ],
      [
        'a comma run before an author term',
        FULL,
        (n) => [['"zzqxw yyqzv"'], `${','.repeat(n)}zzqxw[Author]`],
        (phrases) => ({ searchedAsWords: phrases, matchedNothing: [] }),
      ],
      [
        'one long author term',
        FULL,
        (n) => [['"zzqxw yyqzv"'], `${'zzqxw '.repeat(n / 6)}yyqzv[Author]`],
        (phrases) => ({ searchedAsWords: phrases, matchedNothing: [] }),
      ],
      [
        'one long line ending in a break, in an author term',
        FULL,
        (n) => [['"y zzqxw"'], `${'§1 x'.repeat(n / 4)}\ny[Author]`],
        (phrases) => ({ searchedAsWords: [], matchedNothing: phrases }),
      ],
      [
        'line breaks throughout an author term',
        FULL,
        (n) => [['"y zzqxw"'], `${'  \r\n'.repeat(n / 4)}y[Author]`],
        (phrases) => ({ searchedAsWords: [], matchedNothing: phrases }),
      ],
    ])(
      'scales linearly over 64×: %s',
      (_label, span, build, outcome) => {
        expectLinear(span, build, (phrases, sorted) => expect(sorted).toEqual(outcome(phrases)));
      },
      0,
    );

    it('scales linearly over 64× with author terms no phrase holds whole, filed under a word many phrases hold', () => {
      // Each term is `a`, sixteen words of `a` and `b`, then `b`: distinct,
      // filed under `a`, which every `"a xN"` phrase holds without `b`. The
      // `"b yN"` phrases hold `b` and no term is filed under their words, so
      // they settle first; then the checks run out partway through the `"a
      // xN"` phrases, which are left undetermined, never matching nothing.
      expectLinear(
        FULL,
        (n) => {
          const terms = Array.from(
            { length: Math.floor(n / 2 / 47) },
            (_, i) =>
              `a ${i.toString(2).padStart(16, '0').replaceAll('0', 'a ').replaceAll('1', 'b ')}b[Author]`,
          );
          const each = Math.floor(n / 40);
          return [
            [
              ...Array.from({ length: each }, (_, i) => `"b y${i}"`),
              ...Array.from({ length: each }, (_, i) => `"a x${i}"`),
            ],
            terms.join(' OR '),
          ];
        },
        (phrases, { searchedAsWords, matchedNothing, undetermined = [] }) => {
          expect(searchedAsWords).toEqual([]);
          expect([...matchedNothing, ...undetermined]).toEqual(phrases);
          expect(matchedNothing.at(-1)).toMatch(/^"a x\d+"$/);
          expect(undetermined.at(-1)).toBe(phrases.at(-1));
        },
      );
    }, 0);
  });
});

describe('partitionQuotedPhrases — a phrase ESearch mapped to an author or investigator (issue #335)', () => {
  /** How ESearch ran `"smith jd zzqxw"`, as captured. */
  const SMITH_JD = 'smith, jd[Author] OR smith jd[Author] OR smith jd[Investigator]';
  const HEART =
    '"heart"[MeSH Terms] OR "heart"[All Fields] OR "hearts"[All Fields] OR "heart s"[All Fields]';
  const searched = (phrases: string[]) => ({ searchedAsWords: phrases, matchedNothing: [] });
  const nothing = (phrases: string[]) => ({ searchedAsWords: [], matchedNothing: phrases });

  // Each translation as ESearch wrote it on 2026-12-05: a phrase it loosened
  // into author or investigator terms, which it writes unquoted, lowercased,
  // punctuation as spaces, and in any word order.
  it.each([
    ['initials after the surname', ['"smith jd zzqxw"'], SMITH_JD],
    ['in capitals, as ESearch lowercases it', ['"Smith JD Zzqxw"'], SMITH_JD],
    [
      'a surname and one initial, inverted in one term',
      ['"smith j zzqxw"'],
      'j, smith[Investigator] OR smith j[Author] OR smith j[Investigator]',
    ],
    ['initials before the surname, reordered', ['"jd smith zzqxw"'], 'smith, jd[Author]'],
    [
      'an apostrophe, written as a space',
      ['"o\'brien jd zzqxw"'],
      'o brien, jd[Author] OR o brien jd[Author]',
    ],
    [
      'a three-word name',
      ['"smith john d zzqxw"'],
      'smith, john d[Author] OR smith john d[Author]',
    ],
    [
      // ESearch folds diacritics in the phrase it lists too: `"garcía-lópez jd
      // zzqxw"` comes back as `"garcia-lopez jd zzqxw"`, `"dvořák jd zzqxw"` as
      // `"dvorak jd zzqxw"`.
      'diacritics, folded in the list and the terms alike',
      ['"garcia-lopez jd zzqxw"', '"dvorak jd zzqxw"'],
      'garcia lopez, jd[Author] OR garcia lopez jd[Author] OR dvorak, jd[Author] OR dvorak jd[Author] OR dvorak jd[Investigator]',
    ],
    [
      'a comma inside the phrase',
      ['"smith, jd zzqxw"'],
      'smith, jd[Author] OR smith, jd[Author] OR smith, jd[Investigator]',
    ],
    [
      'ANDed with a term, its terms in parentheses',
      ['"smith jd zzqxw"'],
      `(${SMITH_JD}) AND (${HEART})`,
    ],
    [
      'ORed with another phrase mapped the same way, each after an operator',
      ['"smith jd zzqxw"', '"jones ab zzqxw"'],
      `${SMITH_JD} OR jones, ab[Author] OR jones ab[Author] OR jones ab[Investigator]`,
    ],
    [
      'beside a date range',
      ['"smith jd zzqxw"'],
      `(${SMITH_JD}) AND 2020/01/01:2021/12/31[Date - Publication]`,
    ],
    [
      'beside the dateRange filter, at 0 hits',
      ['"smith jd zzqxw"'],
      `(${SMITH_JD}) AND 1900/01/01:1901/12/31[Date - Publication]`,
    ],
  ])(
    'counts a phrase mapped to an author as searched as words: %s',
    (_label, phrases, queryTranslation) => {
      expect(partitionQuotedPhrases(phrases, queryTranslation)).toEqual(searched(phrases));
    },
  );

  it.each([
    ['kept whole', ['"zzqxw yyqzv"'], '"zzqxw yyqzv"'],
    [
      'kept whole beside a caller’s author clause holding none of its words',
      ['"zzqxw yyqzv"'],
      '"zzqxw yyqzv" AND smith jd[au]',
    ],
    [
      'dropped beside a caller’s author clause that matched, holding none of its words',
      ['"zzqxw yyqzv"'],
      `${HEART} OR smith, jd[Author] OR smith jd[Author]`,
    ],
    [
      'whose words an author term holds only some of',
      ['"smith zzqxw yyqzv"'],
      'smith, jd[Author] OR smith jd[Author]',
    ],
    ['holding an operator word, which no term holds', ['"zzqxw or yyqzv"'], HEART],
    ['tagged Title/Abstract', ['"smith jd zzqxw"[tiab]'], '"smith jd zzqxw"[tiab]'],
    ['tagged All Fields', ['"smith jd zzqxw"[all]'], '"smith jd zzqxw"[all]'],
    ['beside a first-author term', ['"smith jd zzqxw"'], 'smith jd[Author - First]'],
    ['beside a date term', ['"2020 zzqxw"'], '2020[Date - Publication]'],
    ['beside the text of another tag', ['"smith jd zzqxw"'], 'smith[jd][Author]'],
    [
      'beside an author term holding a quoted run',
      ['"smith jd zzqxw"'],
      '"heart" smith jd[Author]',
    ],
  ])('keeps a phrase %s as matching nothing', (_label, phrases, queryTranslation) => {
    expect(partitionQuotedPhrases(phrases, queryTranslation)).toEqual(nothing(phrases));
  });

  it('sorts a phrase mapped to an author apart from one ESearch dropped from the OR', () => {
    expect(partitionQuotedPhrases(['"smith jd zzqxw"', '"zzqxw yyqzv"'], SMITH_JD)).toEqual({
      searchedAsWords: ['"smith jd zzqxw"'],
      matchedNothing: ['"zzqxw yyqzv"'],
    });
  });
});

describe('queryNotices — a field tag PubMed reports as not found', () => {
  const NONE = { queryTranslation: '"x"[All Fields]' };
  const ignored = (tags: string, fields: string) =>
    `PubMed ignored the ${tags} after a closing parenthesis, so the terms inside were not limited to ${fields}. Put a tag on each term, as in \`(a[tiab] OR b[tiab])\`.`;
  const unknown = (tags: string) =>
    `PubMed did not recognize the field tag(s) ${tags} and searched those terms as free text, so these results are not restricted by that field. Correct the tag or drop it.`;

  // Each query with the tags ESearch reported for it, 2026-12-28.
  it.each([
    ['(cancer AND tumor)[ti]', ['ti'], [ignored('field tag `[ti]`', 'that field')]],
    ['(cancer OR tumor) [Title]', ['Title'], [ignored('field tag `[Title]`', 'that field')]],
    ['((heart failure))[ti]', ['ti'], [ignored('field tag `[ti]`', 'that field')]],
    [
      '(cancer OR tumor)[tiab] AND (english OR french)[la]',
      ['tiab', 'la'],
      [ignored('field tags `[tiab]`, `[la]`', 'those fields')],
    ],
    ['aspirin[foo]', ['foo'], [unknown('`foo`')]],
    ['(aspirin)[foo]', ['foo'], [unknown('`foo`')]],
    [
      'aspirin[foo] AND (cancer OR tumor)[ti]',
      ['foo', 'ti'],
      [unknown('`foo`'), ignored('field tag `[ti]`', 'that field')],
    ],
  ])('says why %s was not limited to a field', (query, FieldNotFound, expected) => {
    const { notices, unmatched } = queryNotices(
      { ...NONE, errorList: { FieldNotFound } },
      { query },
    );
    expect(notices).toEqual(expected);
    // An empty result still gets the general advice: no word of the query went unsearched.
    expect(unmatched).toBe(false);
  });

  it('says nothing of a tag after one term in parentheses, which PubMed applies', () => {
    expect(queryNotices(NONE, { query: '(heart failure)[ti] AND asthma' }).notices).toEqual([]);
  });

  it('scales linearly with the length of the query, from 5k to 320k characters', () => {
    const report = { ...NONE, errorList: { FieldNotFound: ['ti'] } };
    for (const text of [')', ')[', '(a OR b)[ti] ', ')  \r\n']) {
      const build = (n: number) => `${text.repeat(Math.floor(n / text.length))}\ny`;
      const base = build(5_000);
      const baselines: number[] = [];
      let largest = 0;
      for (let n = 5_000; n <= 320_000; n *= 2) {
        const query = build(n);
        baselines.push(cpuMsPerCall(5_000, () => queryNotices(report, { query: base })));
        largest = cpuMsPerCall(n, () => queryNotices(report, { query }));
        expect(largest).toBeLessThan(1_000);
      }
      // Linear work grows 64× across the span; quadratic grows 4096×.
      expect(largest / Math.max(...baselines, 0.0005)).toBeLessThan(256);
    }
  }, 0);
});
