/**
 * @fileoverview Unit tests for reading PubMed's own name for a journal or MeSH
 * term (#371): which values are looked up, the one lookup, and which answers are
 * used. Translations and diagnostics are ESearch's own, captured 2026-12-22.
 * @module tests/mcp-server/tools/definitions/_term-mapping.test
 */

import { describe, expect, it } from 'vitest';
import {
  type FilterTerm,
  mappedTermNotices,
  mappedTerms,
  mappingQuery,
  unmatchedTerms,
} from '@/mcp-server/tools/definitions/_term-mapping.js';
import type { ESearchResult } from '@/services/ncbi/types.js';
import { cpuMsPerCall } from '../../../_helpers.js';

const journal = (value: string): FilterTerm => ({ field: 'Journal', value });
const mesh = (value: string): FilterTerm => ({ field: 'MeSH Terms', value });

const answer = (queryTranslation: string, lists: Partial<ESearchResult> = {}): ESearchResult => ({
  count: 0,
  retmax: 0,
  retstart: 0,
  idList: [],
  queryTranslation,
  ...lists,
});

describe('unmatchedTerms', () => {
  it('picks the values whose quoted clause is reported, each once, in filter order', () => {
    const result = answer('', {
      warningList: {
        QuotedPhraseNotFound: [
          '"NEJM"[Journal]',
          '"heart attack"[MeSH Terms]',
          '"zzqx"[Journal]',
          '"Asthma"[mh]',
        ],
      },
    });
    const terms = [mesh('heart attack'), mesh('Asthma'), mesh('heart attack'), mesh('zzqx')];
    expect(unmatchedTerms([journal('NEJM'), ...terms], result)).toEqual([
      journal('NEJM'),
      mesh('heart attack'),
    ]);
  });

  // ESearch reports `"  NEJM "[Journal]` trimmed, and encodes `&` twice, one
  // layer of which the XML parser has already decoded.
  it('matches a padded value and one holding an ampersand', () => {
    const result = answer('', {
      warningList: {
        QuotedPhraseNotFound: ['"NEJM"[Journal]', '"Obstetrics &amp; Gynecology"[Journal]'],
      },
    });
    const terms = [journal('  NEJM '), journal('Obstetrics & Gynecology')];
    expect(unmatchedTerms(terms, result)).toEqual(terms);
  });

  // ESearch reports each clause in its own spelling; captured 2026-12-26. (#376)
  it.each([
    ['a curly apostrophe', mesh('Alzheimer’s Disease'), '"Alzheimer\'s Disease"[MeSH Terms]'],
    ['an accent', mesh('Behçet’s Disease'), '"Behcet\'s Disease"[MeSH Terms]'],
    [
      'an accent typed apart',
      journal('Anne\u0301e Psychologique'),
      '"Annee Psychologique"[Journal]',
    ],
    ['a Greek letter', mesh('TNF-α'), '"TNF-alpha"[MeSH Terms]'],
    ['an en dash', mesh('non–small cell lung cancer'), '"non-small cell lung cancer"[MeSH Terms]'],
  ])('matches a value with %s', (_, term, reported) => {
    const result = answer('', { warningList: { QuotedPhraseNotFound: [reported] } });
    expect(unmatchedTerms([term], result)).toEqual([term]);
  });

  it('keeps apart values that differ by a letter, an apostrophe, or their field', () => {
    const result = answer('', {
      warningList: { QuotedPhraseNotFound: ['"Graves\' Disease"[MeSH Terms]'] },
    });
    const others = [mesh('Graves Disease'), mesh('Grave’s Disease'), journal('Graves’ Disease')];
    expect(unmatchedTerms([...others, mesh('Graves’ Disease')], result)).toEqual([
      mesh('Graves’ Disease'),
    ]);
  });

  it('finds none when ESearch reports no quoted phrase', () => {
    expect(unmatchedTerms([journal('Lancet')], answer('"Lancet"[Journal]'))).toEqual([]);
  });
});

describe('mappingQuery', () => {
  it('sends each value unquoted in its own parentheses, without syntax of its own', () => {
    expect(
      mappingQuery([journal('Bioinformatics (Oxford, England)'), mesh(' heart  attack[x] ')]),
    ).toBe('(Bioinformatics Oxford, England[Journal]) AND (heart attack x[MeSH Terms])');
  });
});

describe('mappedTerms', () => {
  it('reads one name per term, in order', () => {
    expect(
      mappedTerms(
        [journal('NEJM'), mesh('heart attack'), mesh('Asthma/treatment')],
        answer(
          '"n engl j med"[Journal] AND "myocardial infarction"[MeSH Terms] AND "asthma/therapy"[MeSH Terms]',
          { warningList: { OutputMessage: ['No items found.'] } },
        ),
      )?.map(({ mapped }) => mapped),
    ).toEqual(['n engl j med', 'myocardial infarction', 'asthma/therapy']);
  });

  it.each<[string, FilterTerm[], ESearchResult]>([
    [
      'a word searched outside the field',
      [mesh('childhood heart attack')],
      answer(
        '("child"[MeSH Terms] OR "childhood"[All Fields]) AND "myocardial infarction"[MeSH Terms]',
      ),
    ],
    [
      'a word not found beside a clean clause',
      [journal('zzqqx Lancet Oncology')],
      answer('"lancet oncol"[Journal]', { errorList: { PhraseNotFound: ['zzqqx'] } }),
    ],
    [
      'a dropped NOT',
      [journal('NOT NEJM')],
      answer('"n engl j med"[Journal]', { warningList: { OutputMessage: ['NOT'] } }),
    ],
    [
      'a dropped NOT after another operator',
      [journal('and not NEJM')],
      answer('"n engl j med"[Journal]', { warningList: { OutputMessage: ['and', 'not'] } }),
    ],
    [
      'a title opening with `open`',
      [journal('Diabetes Journal')],
      answer('"open diabetes j"[Journal]'),
    ],
    [
      'the heading about a publication type',
      [mesh('Randomized Controlled Trial')],
      answer('"randomized controlled trials as topic"[MeSH Terms]'),
    ],
    [
      'the heading about a publication type, with a qualifier',
      [mesh('clinical trial/methods')],
      answer('"clinical trials as topic/methods"[MeSH Terms]'),
    ],
    [
      'several names',
      [mesh('diabetes')],
      answer('"diabetes mellitus"[MeSH Terms] OR "diabetes insipidus"[MeSH Terms]'),
    ],
    [
      'fewer names than terms',
      [mesh('heart attack'), mesh('zzqx')],
      answer('"myocardial infarction"[MeSH Terms]'),
    ],
    ['more names than terms', [mesh('a')], answer('"x"[MeSH Terms] AND "y"[MeSH Terms]')],
    ['a name in another field', [journal('a')], answer('"x"[MeSH Terms]')],
    ['a query echoed untranslated', [journal('NEJM')], answer('(NEJM[Journal])')],
  ])('uses none for %s', (_label, terms, result) => {
    expect(mappedTerms(terms, result)).toBeUndefined();
  });

  it.each([
    [journal('The Open Diabetes Journal'), '"open diabetes j"[Journal]', 'open diabetes j'],
    [
      mesh('Randomised Controlled Trials as Topic'),
      '"randomized controlled trials as topic"[MeSH Terms]',
      'randomized controlled trials as topic',
    ],
  ])('uses a guarded name for a value that has it too: %j', (term, translation, mapped) => {
    expect(mappedTerms([term], answer(translation))).toEqual([{ ...term, mapped }]);
  });

  it('scales linearly from 5k to 320k characters of translation, report, and value', () => {
    const run = (n: number) => {
      const count = Math.floor(n / 28);
      const terms = Array.from({ length: count }, () => mesh('a as  '));
      const translation = Array.from({ length: count }, () => '"asthma x"[MeSH Terms]');
      const result = answer(translation.join(' AND '));
      const wide = [journal('. ( '.repeat(n / 4))];
      return () => {
        expect(mappedTerms(terms, result)).toHaveLength(count);
        mappingQuery(wide);
        mappedTerms(wide, answer('"open x"[Journal]'));
        mappedTerms([journal('a')], answer(`"${'1'.repeat(n)}`));
        unmatchedTerms([journal('é’α'.repeat(n / 3))], {
          ...result,
          warningList: { QuotedPhraseNotFound: ['x\u0301'.repeat(n / 2)] },
        });
      };
    };
    const base = run(5_000);
    const baselines: number[] = [];
    let largest = 0;
    for (let n = 5_000; n <= 320_000; n *= 2) {
      const sized = run(n);
      baselines.push(cpuMsPerCall(5_000, base));
      largest = cpuMsPerCall(n, sized);
      expect(largest).toBeLessThan(1_000);
    }
    expect(largest / Math.max(...baselines, 0.0005)).toBeLessThan(256);
  }, 0);
});

describe('mappedTermNotices', () => {
  it('names what was searched, asking for a check of a journal only', () => {
    expect(
      mappedTermNotices([
        { ...journal(' EHJ '), mapped: 'egypt heart j' },
        { ...mesh('heart attack'), mapped: 'myocardial infarction' },
      ]),
    ).toEqual([
      '`EHJ` was searched as `"egypt heart j"[Journal]`, the one journal PubMed maps that name to. Check that it is the journal you meant.',
      '`heart attack` was searched as `"myocardial infarction"[MeSH Terms]`, the one MeSH term PubMed maps that name to.',
    ]);
  });
});
