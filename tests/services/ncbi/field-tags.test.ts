/**
 * @fileoverview Tests for the shared PubMed field-tag classification.
 * @module tests/services/ncbi/field-tags.test
 */

import { describe, expect, it } from 'vitest';

import {
  clauseFieldGroup,
  clauseProximity,
  fieldTagGroup,
  fieldTagKind,
  holdsRecordText,
  isAuthorNameTag,
  isNameTag,
  quotedPhraseText,
} from '@/services/ncbi/field-tags.js';

import { cpuMsPerCall } from '../../_helpers.js';

describe('fieldTagKind (#259)', () => {
  it.each([
    // Free text: the value is words of the record's own text.
    ['tiab', 'free-text'],
    ['Title/Abstract', 'free-text'],
    ['ti', 'free-text'],
    ['Title', 'free-text'],
    ['tw', 'free-text'],
    ['Text Word', 'free-text'],
    ['ot', 'free-text'],
    ['Other Term', 'free-text'],
    ['tt', 'free-text'],
    ['Transliterated Title', 'free-text'],
    ['all', 'free-text'],
    ['All Fields', 'free-text'],
    ['cois', 'free-text'],
    ['Conflict of Interest Statements', 'free-text'],
    ['tiab:~3', 'free-text'],
    // Indexed: the value matches an index ESpell's dictionary does not hold.
    ['mh', 'indexed'],
    ['MeSH Terms', 'indexed'],
    ['mh:noexp', 'indexed'],
    ['majr', 'indexed'],
    ['pt', 'indexed'],
    ['Publication Type', 'indexed'],
    ['ta', 'indexed'],
    ['Journal', 'indexed'],
    ['au', 'indexed'],
    ['Author', 'indexed'],
    ['la', 'indexed'],
    ['Language', 'indexed'],
    ['sb', 'indexed'],
    ['filter', 'indexed'],
    ['ad', 'indexed'],
    ['dp', 'indexed'],
    ['Date - Publication', 'indexed'],
    // Other names ESearch reads for the same fields, 2026-12-28. (#377)
    ['text', 'free-text'],
    ['Title Word', 'free-text'],
    ['Title/Abstract Word', 'free-text'],
    ...'Affil|Author - Full|Author Name|Collective Name|Country|cy|Date|Date - Entrez|Date Completed|Date Revised|ec|Entrez Date|fauth|First Author|Full Investigator|Grant|Grant Number|Investigator - Full|is|Journal Name|Last Author|lauth|mj|nlmid|Page Number|Personal Name|Pharm Action|pii|Substance|Substance Name|uid'
      .split('|')
      .map((tag) => [tag, 'indexed'] as const),
    // Named in PubMed's help, but no field tag to ESearch.
    ['Text Words', undefined],
    ['NLM Unique ID', undefined],
    ['Author Full Name', undefined],
    // Not a PubMed field tag: PubMed searches the bracket's content as text.
    ['ab', undefined],
    ['18F', undefined],
    ['cancer', undefined],
    ['smith j', undefined],
    [':noexp', undefined],
    ['', undefined],
  ] as const)('reads [%s] as %s', (content, kind) => {
    expect(fieldTagKind(content)).toBe(kind);
  });

  it.each([
    ['surrounding whitespace', '  MH  ', 'indexed'],
    ['capitals', 'TIAB', 'free-text'],
    ['whitespace before the modifier', 'mh :noexp', 'indexed'],
  ] as const)('ignores %s', (_label, content, kind) => {
    expect(fieldTagKind(content)).toBe(kind);
  });

  describe('linear time on adversarial input', () => {
    /** CPU time of `run`, in ms — this thread's user + system time, not wall clock. */
    const cpuMs = (run: () => void): number => {
      const start = process.threadCpuUsage();
      run();
      const { user, system } = process.threadCpuUsage(start);
      return (user + system) / 1000;
    };

    /** Fastest of three single-call measurements after one warm-up call. */
    const fastestMs = (content: string): number => {
      fieldTagKind(content);
      return Math.min(...Array.from({ length: 3 }, () => cpuMs(() => fieldTagKind(content))));
    };

    it.each<[string, (n: number) => string, ReturnType<typeof fieldTagKind>]>([
      [
        'a whitespace run between a word and a modifier',
        (n) => `mh${' '.repeat(n)}:noexp`,
        'indexed',
      ],
      ['a whitespace run with no modifier', (n) => `a${' '.repeat(n)}b`, undefined],
      ['colons throughout', (n) => `mh${':'.repeat(n)}`, 'indexed'],
      ['one long line ending in a break', (n) => `${'§1 x'.repeat(n / 4)}\ny`, undefined],
      ['line breaks throughout', (n) => `${'  \r\n'.repeat(n / 4)}mh`, 'indexed'],
    ])('scales linearly from 5k to 320k characters: %s', (_label, build, kind) => {
      // Doubling from 5k, each size checked against the outcome and the absolute
      // bound before the next runs.
      const times: number[] = [];
      for (let n = 5_000; n <= 320_000; n *= 2) {
        const content = build(n);
        expect(fieldTagKind(content)).toBe(kind);
        const ms = fastestMs(content);
        expect(ms).toBeLessThan(200);
        times.push(ms);
      }
      // Linear work grows 64× across the span; quadratic grows 4096×.
      expect((times.at(-1) ?? 0) / Math.max(times[0] ?? 0, 0.05)).toBeLessThan(256);
    });
  });
});

describe('fieldTagGroup (#294)', () => {
  it.each([
    // MeSH vocabulary: every record type pubmed_lookup_mesh resolves.
    ['mh', 'mesh'],
    ['MeSH Terms', 'mesh'],
    ['mesh', 'mesh'],
    ['mh:noexp', 'mesh'],
    ['majr', 'mesh'],
    ['MeSH Major Topic', 'mesh'],
    ['majr:noexp', 'mesh'],
    ['nm', 'mesh'],
    ['subs', 'mesh'],
    ['Supplementary Concept', 'mesh'],
    ['pa', 'mesh'],
    ['papx', 'mesh'],
    ['Pharmacological Action', 'mesh'],
    ['sh', 'mesh'],
    ['subh', 'mesh'],
    ['Subheading', 'mesh'],
    ['MeSH Subheading', 'mesh'],
    ['pt', 'mesh'],
    ['ptyp', 'mesh'],
    ['Publication Type', 'mesh'],
    // Journals.
    ['ta', 'journal'],
    ['jour', 'journal'],
    ['Journal', 'journal'],
    // Languages.
    ['la', 'language'],
    ['lang', 'language'],
    ['Language', 'language'],
    // Any other PubMed field tag.
    ['tiab', 'other'],
    ['Title/Abstract', 'other'],
    ['au', 'other'],
    ['Author', 'other'],
    ['jid', 'other'],
    ['dp', 'other'],
    ['sb', 'other'],
    ['mhda', 'other'],
    // Not a PubMed field tag.
    ['ab', undefined],
    ['18F', undefined],
    ['NoSuchField', undefined],
    [':noexp', undefined],
    ['', undefined],
  ] as const)('groups [%s] as %s', (content, group) => {
    expect(fieldTagGroup(content)).toBe(group);
  });

  it('ignores case, surrounding whitespace, and a search modifier', () => {
    expect(fieldTagGroup('  MH :noexp ')).toBe('mesh');
    expect(fieldTagGroup('JOURNAL')).toBe('journal');
  });
});

describe('fieldTagGroup and isAuthorNameTag — the other names ESearch reads (#377)', () => {
  it.each([
    ['mj', 'mesh'],
    ['Substance', 'mesh'],
    ['Substance Name', 'mesh'],
    ['Pharm Action', 'mesh'],
    ['is', 'journal'],
    ['Journal Name', 'journal'],
    ['nlmid', 'journal'],
    ['Author - Full', 'other'],
  ] as const)('groups [%s] as %s', (content, group) => {
    expect(fieldTagGroup(content)).toBe(group);
  });

  it.each([
    ...'au|Author|auth|full|Author Name|1au|First Author|Author - First|lastau|Author - Last|fau|Full Author Name|Author - Full'
      .split('|')
      .map((tag) => [tag, true] as const),
    // Groups, investigators, subjects, identifiers, and other fields.
    ...'cn|Author - Corporate|ir|Investigator|fir|ps|auid|ed|ad|tiab|Aithor|'
      .split('|')
      .map((tag) => [tag, false] as const),
  ])('takes [%s] as an author name’s field: %s', (content, expected) => {
    expect(isAuthorNameTag(content)).toBe(expected);
  });

  // Every tag ESearch translated to a person's or a group's field, 2026-12-28. (#388)
  it.each([
    ...'au|fauth|Author - Last|Author:noexp|ir|fir|finv|Full Investigator|Investigator|ed|Editor|ps|Personal Name|Subject - Personal Name|cn|coln|Collective Name|Author - Corporate'
      .split('|')
      .map((tag) => [tag, true] as const),
    ...'auid|Author Cluster ID|aucl|vi|ad|ti|la|jour|Aithor|'
      .split('|')
      .map((tag) => [tag, false] as const),
  ])('takes [%s] as a name’s field: %s', (content, expected) => {
    expect(isNameTag(content)).toBe(expected);
  });
});

describe('holdsRecordText (#396)', () => {
  it.each([
    ...'tiab|Title:~2|tw|ot|all|cois|ad|Affiliation|affl|affil'
      .split('|')
      .map((tag) => [tag, true] as const),
    // Values NLM writes one way, and a bracket that is no field tag.
    ...'mh|nm|pt|ta|au|cn|la|pmid|18F|'.split('|').map((tag) => [tag, false] as const),
  ])('says of [%s]: %s', (content, expected) => {
    expect(holdsRecordText(content)).toBe(expected);
  });
});

describe('clauseFieldGroup — the field of a clause ESearch reports unmatched (#294)', () => {
  it.each([
    // QuotedPhraseNotFound keeps the clause's tag as the caller wrote it.
    ['"dapagliflozin"[MeSH Terms]', 'mesh'],
    ['"dapagliflozin"[mh:noexp]', 'mesh'],
    ['"Heart Failure/zzqx"[mh]', 'mesh'],
    ['"Randomised Controlled Trial"[Publication Type]', 'mesh'],
    ['"New England Journal of Medicine"[Journal]', 'journal'],
    ['"N Engl J Mde"[ta]', 'journal'],
    ['"en"[la]', 'language'],
    ['"zzqxw yyqzv"[tiab]', 'other'],
    ['"a[b]c"[tiab]', 'other'],
    ['"dapagliflozin"[mh] ', 'mesh'],
    // PhraseNotFound drops the tag of an unquoted clause: `dapagliflozin[mh]`
    // and `En[Language]` come back bare, so their field is unknown.
    ['dapagliflozin', undefined],
    ['En', undefined],
    ['"zzqxw yyqzv"', undefined],
    // A bracket that is no PubMed field tag names no field.
    ['"zzq"[NoSuchField]', undefined],
    ['"fdg"[18F]', undefined],
    ['"x"[mh]]', undefined],
    ['mh]', undefined],
    ['', undefined],
  ] as const)('reads %s as %s', (clause, group) => {
    expect(clauseFieldGroup(clause)).toBe(group);
  });

  describe('linear time on adversarial input', () => {
    /**
     * Worst cases for its scan — a closer with no opener, openers with no
     * closer, whitespace and colons inside the bracket — then a digit run and
     * the two line-break shapes. No regex runs, so every shape carries the
     * full 64× span.
     */
    it.each<[string, (n: number) => string, ReturnType<typeof clauseFieldGroup>]>([
      ['a closing bracket after a long run with no opener', (n) => `${'x'.repeat(n)}]`, undefined],
      ['openers with no closer, then one closer', (n) => `${'['.repeat(n)}]`, undefined],
      ['a whitespace run inside the tag', (n) => `"a"[${' '.repeat(n)}mh${' '.repeat(n)}]`, 'mesh'],
      ['colons after the tag', (n) => `"a"[mh${':'.repeat(n)}]`, 'mesh'],
      ['a trailing whitespace run', (n) => `"a"[ta]${' '.repeat(n)}`, 'journal'],
      ['a long digit run', (n) => `"${'1'.repeat(n)}"[tiab]`, 'other'],
      ['one long line ending in a break', (n) => `${'§1 x'.repeat(n / 4)}\ny`, undefined],
      ['line breaks throughout the tag', (n) => `"a"[la${'  \r\n'.repeat(n / 4)}]`, 'language'],
    ])('scales linearly from 5k to 320k characters: %s', (_label, build, group) => {
      // Doubling from 5k, each size checked against the outcome and the
      // absolute bound before the next runs, with the 5k baseline timed again
      // beside it so a core switch between readings cannot skew the ratio.
      const base = build(5_000);
      const baselines: number[] = [];
      let largest = 0;
      for (let n = 5_000; n <= 320_000; n *= 2) {
        const clause = build(n);
        expect(clauseFieldGroup(clause)).toBe(group);
        baselines.push(cpuMsPerCall(5_000, () => clauseFieldGroup(base)));
        largest = cpuMsPerCall(n, () => clauseFieldGroup(clause));
        expect(largest).toBeLessThan(200);
      }
      // Linear work grows 64× across the span; quadratic grows 4096×. The least
      // growth over the baselines read beside each size is the one asserted.
      expect(largest / Math.max(...baselines, 0.0005)).toBeLessThan(256);
    });
  });
});

describe('quotedPhraseText — the words inside a quoted phrase (#325)', () => {
  it.each([
    ['"dapagliflozin mortality"', 'dapagliflozin mortality'],
    ['  "dapagliflozin mortality" ', 'dapagliflozin mortality'],
    ['"crohn\'s disease"', "crohn's disease"],
    ['""', ''],
    // A tagged clause, an unquoted one, and stray or extra quotes are no phrase.
    ['"dapagliflozin mortality"[tiab]', undefined],
    ['dapagliflozin mortality', undefined],
    ['"dapagliflozin', undefined],
    ['"', undefined],
    ['"a" "b"', undefined],
    ['', undefined],
  ] as const)('reads %s as %s', (text, words) => {
    expect(quotedPhraseText(text)).toBe(words);
  });
});

describe('clauseProximity — what proximity searching offers a quoted clause (#325)', () => {
  const search = (query: string) => ({ kind: 'search', query });
  const modifier = { kind: 'modifier' };

  it.each([
    // An untagged phrase of two or more words: Title/Abstract at distance 0.
    ['"dapagliflozin mortality"', search('"dapagliflozin mortality"[tiab:~0]')],
    ['"crohn\'s mortality benefit"', search('"crohn\'s mortality benefit"[tiab:~0]')],
    [' "dapagliflozin  mortality" ', search('"dapagliflozin  mortality"[tiab:~0]')],
    // Tagged with a proximity field, by tag or full name: under its own tag.
    ['"dapagliflozin mortality"[tiab]', search('"dapagliflozin mortality"[tiab:~0]')],
    ['"dapagliflozin mortality"[TIAB]', search('"dapagliflozin mortality"[TIAB:~0]')],
    ['"dapagliflozin mortality"[ tiab ]', search('"dapagliflozin mortality"[tiab:~0]')],
    [
      '"dapagliflozin mortality"[Title/Abstract]',
      search('"dapagliflozin mortality"[Title/Abstract:~0]'),
    ],
    ['"dapagliflozin mortality"[ti]', search('"dapagliflozin mortality"[ti:~0]')],
    ['"dapagliflozin mortality"[Title]', search('"dapagliflozin mortality"[Title:~0]')],
    ['"hopkins bloomberg"[ad]', search('"hopkins bloomberg"[ad:~0]')],
    ['"hopkins bloomberg"[Affiliation]', search('"hopkins bloomberg"[Affiliation:~0]')],
    // A proximity modifier, whatever the field and words: ESearch lists one in
    // QuotedPhraseNotFound only when it could not run it.
    ['"dapagliflozin mortality"[tw:~3]', modifier],
    ['"dapagliflozin mortality"[mh:~3]', modifier],
    ['"dapagliflozin mortality"[all:~3]', modifier],
    ['"dapagliflozin mortalit*"[tiab:~3]', modifier],
    ['"dapagliflozin mortality"[Title/Abstract:~10]', modifier],
    ['"dapagliflozin mortality"[tw : ~3 ]', modifier],
    // Neither: a field with no proximity search, one word, a wildcard, another
    // modifier, no field tag, or no quoted phrase.
    ['"dapagliflozin mortality"[tw]', undefined],
    ['"dapagliflozin mortality"[mh]', undefined],
    ['"dapagliflozin mortality"[titl]', undefined],
    ['"dapagliflozin"[tiab]', undefined],
    ['"dapagliflozin"', undefined],
    ['"dapagliflozin &"', undefined],
    ['"dapagliflozin mortalit*"[tiab]', undefined],
    ['"dapagliflozin mortalit*"', undefined],
    ['"dapagliflozin mortality"[tiab:noexp]', undefined],
    ['"dapagliflozin mortality"[tiab:~]', undefined],
    ['"dapagliflozin mortality"[NoSuchField:~3]', undefined],
    ['"dapagliflozin mortality"[18F]', undefined],
    ['dapagliflozin mortality', undefined],
    ['dapagliflozin mortality[tiab]', undefined],
    ['En', undefined],
    ['', undefined],
  ] as const)('reads %s as %o', (clause, proximity) => {
    expect(clauseProximity(clause)).toEqual(proximity);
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

    /**
     * Worst cases for the bracket scan, the phrase check, the word count, and
     * the modifier pattern — a closer with no opener, openers with no closer,
     * quotes throughout, long whitespace, punctuation, and digit runs, a run of
     * colons — then the two line-break shapes. The digit run in the modifier
     * carries the full 5k–320k span.
     */
    it.each<[string, typeof FULL, (n: number) => string, ReturnType<typeof clauseProximity>]>([
      [
        'a closing bracket after a long run with no opener',
        FULL,
        (n) => `${'x'.repeat(n)}]`,
        undefined,
      ],
      ['openers with no closer, then one closer', FULL, (n) => `${'['.repeat(n)}]`, undefined],
      ['quotes throughout', FULL, (n) => '"'.repeat(n), undefined],
      [
        'a whitespace run between two words',
        BELOW_REGEX_SWITCH,
        (n) => `"a${' '.repeat(n)}b"[tiab]`,
        { kind: 'search', query: '' },
      ],
      [
        'a phrase of many words',
        BELOW_REGEX_SWITCH,
        (n) => `"${'ab '.repeat(n / 5)}"`,
        { kind: 'search', query: '' },
      ],
      [
        'a run with no letter or digit, then one word',
        BELOW_REGEX_SWITCH,
        (n) => `"${'-'.repeat(n)} a"`,
        undefined,
      ],
      [
        'a long digit run in the modifier',
        FULL,
        (n) => `"a b"[tw:~${'1'.repeat(n)}]`,
        { kind: 'modifier' },
      ],
      [
        'a digit run in the modifier that ends in a letter',
        BELOW_REGEX_SWITCH,
        (n) => `"a b"[tw:~${'1'.repeat(n)}x]`,
        undefined,
      ],
      ['colons after the tag', FULL, (n) => `"a b"[tiab${':'.repeat(n)}]`, undefined],
      [
        'one long line ending in a break',
        BELOW_REGEX_SWITCH,
        (n) => `"${'x'.repeat(n)}\ny"`,
        { kind: 'search', query: '' },
      ],
      [
        'line breaks throughout',
        BELOW_REGEX_SWITCH,
        (n) => `"${'  \r\n'.repeat(n / 4)}"`,
        undefined,
      ],
    ])(
      'scales linearly over 64×: %s',
      (_label, span, build, outcome) => {
        // Doubling over the span, each size checked against the outcome and the
        // absolute bound before the next runs, with the first size timed again
        // beside it so a core switch between readings cannot skew the ratio.
        const base = build(span.from);
        const baselines: number[] = [];
        let largest = 0;
        for (let n = span.from; n <= span.to; n *= 2) {
          const clause = build(n);
          const proximity = clauseProximity(clause);
          // A search's query is the clause's own words, so only its kind is checked.
          expect(proximity?.kind).toBe(outcome?.kind);
          baselines.push(cpuMsPerCall(span.from, () => clauseProximity(base)));
          largest = cpuMsPerCall(n, () => clauseProximity(clause));
          expect(largest).toBeLessThan(200);
        }
        // Linear work grows 64× across the span; quadratic grows 4096×. The least
        // growth over the baselines read beside each size is the one asserted.
        expect(largest / Math.max(...baselines, 0.0005)).toBeLessThan(256);
      },
      0,
    );
  });
});
