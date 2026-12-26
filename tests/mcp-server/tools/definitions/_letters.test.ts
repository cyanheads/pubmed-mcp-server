/**
 * @fileoverview Unit tests for the letter folding shared by the author checks
 * and the PubMed filters (#376): names as plain letters, text in the spelling
 * ESearch reports it in, and the characters PubMed reads as query syntax. The
 * spellings are ESearch's own, read from its `QueryTranslation` and
 * `QuotedPhraseNotFound` on 2026-12-26.
 * @module tests/mcp-server/tools/definitions/_letters.test
 */

import { describe, expect, it } from 'vitest';
import {
  asciiSyntax,
  plainLetters,
  pubmedSpelling,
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
    ['one long line ending in a break', (n) => `${fill('é x', n)}\ny`],
    ['line breaks throughout', (n) => fill('é \r\n', n)],
  ])(
    'scales linearly from 5k to 320k characters: %s',
    (_label, build) => {
      const run = (value: string) => {
        pubmedSpelling(value);
        asciiSyntax(value);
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
