/**
 * @fileoverview Unit tests for the letter folding shared by the author checks
 * and the PubMed filters (#376): names as plain letters, text in the spelling
 * ESearch reports it in, and the characters PubMed reads as query syntax. The
 * spellings are ESearch's own, read from its `QueryTranslation` and
 * `QuotedPhraseNotFound` on 2026-12-26. Also which words PubMed drops letters from
 * before it searches, and what is left of them (#377), read from its translation of
 * each on 2026-12-28.
 * @module tests/mcp-server/tools/definitions/_letters.test
 */

import { describe, expect, it } from 'vitest';
import {
  asciiSyntax,
  greekWords,
  holdsTerm,
  plainLetters,
  pubmedSpelling,
  readableText,
} from '@/mcp-server/tools/definitions/_letters.js';
import { cpuMsPerCall } from '../../../_helpers.js';

describe('plainLetters', () => {
  it.each([
    ['Müller', 'muller'],
    ['Mu\u0308ller', 'muller'],
    ['Sørensen', 'sorensen'],
    ['Straßer', 'strasser'],
    ['Þórsson', 'thorsson'],
    ['Łukasz', 'lukasz'],
    ['İnan', 'inan'],
    ['Işık', 'isik'],
    ['Əliyev', 'aliyev'],
    ['Ŋuyen', 'nuyen'],
    ['Ħal', 'hal'],
    ['Ŧahkáš', 'tahkas'],
    ['Ɓala Ɗan Ƙano Ƴar', 'bala dan kano yar'],
    ['Kɔfi Ɛwe Ɲa', 'kofi ewe na'],
    // Letters of another script, digits, and punctuation are left as they are.
    ['李 J', '李 j'],
    ["O'Brien-Smith 3", "o'brien-smith 3"],
  ])('writes %j as %j', (text, plain) => {
    expect(plainLetters(text)).toBe(plain);
  });
});

describe('pubmedSpelling', () => {
  it.each([
    ['Alzheimer’s Disease', "alzheimer's disease"],
    ['Crohn‘s ‛s ＇s ′s', "crohn's 's 's 's"],
    ['Behçet’s Disease', "behcet's disease"],
    ['TNF-α', 'tnf-alpha'],
    ['17β-Estradiol', '17beta-estradiol'],
    ['ΣΟΦΟΣ Ω ς', 'sigmaomicronphiomicronsigma omega sigma'],
    // A letter that carries its accent and a variant form are dropped; one followed
    // by a combining accent is named. (#377)
    ['Νίκος', 'nukappaomicronsigma'],
    ['Νι\u0301κος', 'nuiotakappaomicronsigma'],
    ['Παπαδόπουλος', 'pialphapialphadeltapiomicronupsilonlambdaomicronsigma'],
    ['ξϑψ ξϕψ ξ\u00b5ψ ξ\u2126ψ', 'xipsi xipsi xipsi xipsi'],
    ['non–small cell — lung ‐ ‑ ‒', 'non-small cell - lung - - -'],
    ['“NEJM” «x» ″', '"nejm" "x" "'],
    // Dropped: letters of another script and marks PubMed has no ASCII form for.
    ['李 J', ' j'],
    ['Oʻahu Oʼahu − ⁃', 'oahu oahu  '],
    ['Obstetrics & Gynecology', 'obstetrics & gynecology'],
  ])('spells %j as %j', (text, spelled) => {
    expect(pubmedSpelling(text)).toBe(spelled);
  });
});

describe('asciiSyntax', () => {
  it.each([
    ['“a” „b‟ «c» ″d‶ ❝e❞ ❮f❯ ＂g＂', '"a" "b‟ "c" "d" "e" "f" "g"'],
    ['（a） ［mh］ b＆c， d； e／f', '(a) [mh] b&c, d; e/f'],
    // Read as text or dropped, so left as written.
    ['Alzheimer’s ‹x› a｜b、c 李 é', 'Alzheimer’s ‹x› a｜b、c 李 é'],
    ['plain "text" (a) [b]', 'plain "text" (a) [b]'],
  ])('writes %j as %j', (text, ascii) => {
    expect(asciiSyntax(text)).toBe(ascii);
  });
});

/** What is left of `text`, its spaces collapsed, for a reader of the table. */
const leftOf = (text: string) => readableText(text).left.replace(/\s+/g, ' ').trim();

describe('readableText — the words PubMed drops letters from (issue #377)', () => {
  it.each([
    ['Han', '王伟 W', ['王伟']],
    ['Hiragana', 'さとう W', ['さとう']],
    ['Katakana with a long mark', 'タロー W', ['タロー']],
    ['half-width Katakana', 'ﾀﾅｶ W', ['ﾀﾅｶ']],
    ['Hangul', '김민수 W', ['김민수']],
    ['decomposed Hangul', '김민수 W'.normalize('NFD'), ['김민수'.normalize('NFD')]],
    ['Cyrillic', 'Иванов W', ['Иванов']],
    ['Arabic', 'محمد W', ['محمد']],
    ['Hebrew', 'כהן W', ['כהן']],
    ['Thai', 'สมชาย W', ['สมชาย']],
    ['Devanagari with vowel signs', 'शर्मा W', ['शर्मा']],
    ['Georgian', 'ბერიძე W', ['ბერიძე']],
    ['Armenian', 'Պետրոսյան W', ['Պետրոսյան']],
    ['Bengali', 'রহমান W', ['রহমান']],
    ['Tamil', 'குமார் W', ['குமார்']],
    ['Ethiopic', 'አበበ W', ['አበበ']],
    ['Telugu', 'రెడ్డి W', ['రెడ్డి']],
    ['Khmer', 'សុខ W', ['សុខ']],
    ['Cherokee', 'ᏣᎳᎩ W', ['ᏣᎳᎩ']],
    ['digits of another script', '१२३ ۱۲۳ ١٢٣ 〇 W', ['१२३', '۱۲۳', '١٢٣', '〇']],
  ])('drops %s', (_script, text, dropped) => {
    expect(readableText(text).dropped).toEqual(dropped);
    expect(leftOf(text)).toBe('W');
  });

  it.each([
    ['a letter in the same word', '李J', ['李J'], 'J'],
    ['a journal run together', 'Lancet柳叶刀', ['Lancet柳叶刀'], 'Lancet'],
    ['digits in the same word', '2型糖尿病 第２０巻', ['2型糖尿病', '第２０巻'], '2 ２０'],
    ['one Cyrillic letter that looks Latin', 'Сavalli A', ['Сavalli'], 'avalli A'],
    ['a word given twice, named once', '王伟 OR 王伟[au]', ['王伟'], 'OR [au]'],
    ['Greek beside it', 'α受体 β', ['α受体'], 'α β'],
  ])('keeps %s', (_label, text, dropped, left) => {
    expect(readableText(text).dropped).toEqual(dropped);
    expect(leftOf(text)).toBe(left);
  });

  it.each([
    'Müller J',
    'Mu\u0308ller J',
    'Øster K',
    'Đorđević A',
    'Nguyễn VA',
    'Işık M',
    'Ｓｍｉｔｈ Ｊ ２０',
    'ﬁsher J',
    'Kamaʻāinana',
    'Oʼbrien C',
    'O’Brien-Smith 3rd',
    'Ɓala A',
    'TNF-α Study Group',
    'αβγ T cell',
    'Παπαδόπουλος Κ',
    '5 µg Ⅱ ② « ー » 、 🧬',
  ])('leaves %j as written', (text) => {
    expect(readableText(text)).toEqual({ dropped: [], left: text });
  });

  it('drops a word in Greek letters too where the index holds none, never a symbol', () => {
    const { dropped, left } = readableText('Νι\u0301κος αβ TNF-α ΕΥΖΗΝ Τsompos 王', {
      noGreekWords: true,
    });
    expect(dropped).toEqual(['Νι\u0301κος', 'ΕΥΖΗΝ', '王']);
    expect(left.replace(/\s+/g, ' ').trim()).toBe('αβ TNF-α Τsompos');
  });
});

describe('greekWords', () => {
  it.each([
    ['Παπαδόπουλος Κ[au] AND Παπαδόπουλος', ['Παπαδόπουλος']],
    ['αβγ T cell', ['αβγ']],
    ['TNF-α αβ Τsompos α-β-γ 5\u00b5\u00b5\u00b5', []],
  ])('finds in %j %j', (text, words) => {
    expect(greekWords(text)).toEqual(words);
  });
});

describe('holdsTerm — what is left of a MeSH lookup (issue #377)', () => {
  it.each([
    ['肿瘤', false],
    ['肿瘤[MH] or 癌症 NOT 囊肿[tiab]', false],
    ['B型肝炎', false],
    ['2型糖尿病', false],
    ['HIV感染', true],
    ['肿瘤 (tumor)', true],
    ['肿瘤 AND Oral', true],
    ['12型', true],
  ])('of %j: %s', (query, expected) => {
    expect(holdsTerm(readableText(query).left)).toBe(expected);
  });
});

describe('letter folding — linear time', () => {
  const fill = (text: string, n: number) => text.repeat(Math.floor(n / text.length));

  it.each<[string, (n: number) => string]>([
    ['a run of combining marks', (n) => `a${fill('\u0301', n)}`],
    ['marks of mixed combining classes', (n) => `a${fill('\u0301\u0323', n)}`],
    ['letters that carry marks', (n) => fill('é', n)],
    ['letters with no decomposition', (n) => fill('ø', n)],
    ['Greek letters', (n) => fill('α', n)],
    ['curly quotes and full-width brackets', (n) => fill('“（', n)],
    ['letters of another script', (n) => fill('李', n)],
    [
      'words of another script, each new',
      (n) => fill('李', n).replace(/.{4}/g, (run, i) => `${run}${i} `),
    ],
    ['marks after a letter of another script', (n) => `श${fill('\u094d', n)}`],
    ['Greek words that end in Latin', (n) => fill('αβγδεζx ', n)],
    ['a Greek run that ends in Latin', (n) => `${fill('α\u0301', n)}x`],
    ['opened brackets', (n) => fill('[a', n)],
    ['one opened bracket', (n) => `[${fill('a ', n)}`],
    ['operators', (n) => fill('AND ', n)],
    ['a long digit run', (n) => fill('1', n)],
    ['one long line ending in a break', (n) => `${fill('é x', n)}\ny`],
    ['line breaks throughout', (n) => fill('é \r\n', n)],
  ])(
    'scales linearly from 5k to 320k characters: %s',
    (_label, build) => {
      const run = (value: string) => {
        pubmedSpelling(value);
        asciiSyntax(value);
        holdsTerm(readableText(value, { noGreekWords: true }).left);
        greekWords(value);
      };
      const base = build(5_000);
      const baselines: number[] = [];
      let largest = 0;
      for (let n = 5_000; n <= 320_000; n *= 2) {
        const value = build(n);
        baselines.push(cpuMsPerCall(5_000, () => run(base)));
        largest = cpuMsPerCall(n, () => run(value));
        expect(largest).toBeLessThan(1_000);
      }
      expect(largest / Math.max(...baselines, 0.0005)).toBeLessThan(256);
    },
    0,
  );
});
