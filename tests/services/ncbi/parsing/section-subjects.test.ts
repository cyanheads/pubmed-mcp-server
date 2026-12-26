/**
 * @fileoverview Tests for the subject a JATS section declares in its type
 * attributes, and for the terms that name it. Type values are the ones 900 PMC
 * articles deposit and the ones the JATS 1.4 tag library lists; subject terms are
 * headings publishers print over the same statements. (#374)
 * @module tests/services/ncbi/parsing/section-subjects.test
 */

import { describe, expect, it } from 'vitest';
import type { JatsNode } from '@/services/ncbi/parsing/pmc-xml-helpers.js';
import {
  declaredSubjects,
  matchedSubjects,
  subjectKey,
} from '@/services/ncbi/parsing/section-subjects.js';
import { cpuMsPerCall } from '../../../_helpers.js';

/** An element with the attributes given, in the parser's ordered-tree shape. */
const element = (
  tag: string,
  attrs: Record<string, string>,
  children: JatsNode[] = [],
): JatsNode => ({
  [tag]: children,
  ':@': Object.fromEntries(Object.entries(attrs).map(([name, value]) => [`@_${name}`, value])),
});

const notes = (type: string) => element('notes', { 'notes-type': type });
const footnotes = (...types: string[]) =>
  element(
    'fn-group',
    {},
    types.map((type) => element('fn', { 'fn-type': type })),
  );

/** True when `term` names a subject the element declares. */
const names = (node: JatsNode, term: string) =>
  matchedSubjects(declaredSubjects(node), [subjectKey(term)]).length > 0;

const CONFLICT_TERMS = [
  'conflict of interest',
  'Conflicts of Interest',
  'Conflict of Interests:',
  'conflict of interest statement',
  'Conflict of Interest Disclosures',
  'competing interests',
  'Competing Interest',
  'competing financial interests',
  'Declaration of Competing Interest',
  'Declaration of Conflicting Interests',
  'declaration of interests',
  'Declarations of interest',
  'Disclosures',
  'Disclosure Statement',
  'COI',
];
const FUNDING_TERMS = [
  'funding',
  'Funding Statement',
  'Funding Information',
  'funding sources',
  'Source of Funding',
  'Sources of funding',
  'Financial Support',
  'Financial support and sponsorship',
  'Grant support',
  'Support',
];
const CONTRIBUTION_TERMS = [
  'author contributions',
  'Author Contribution',
  'Authors’ contributions',
  "Authors' Contributions",
  'Authors Contribution:',
  'Contributions',
  'Contributors',
  'CRediT authorship contribution statement',
  'CRediT author statement',
];
const SUPPLEMENT_TERMS = [
  'supporting information',
  'Supporting Information Available',
  'supplementary material',
  'Supplementary Materials',
  'supplementary information',
  'Supplementary Data',
  'supplemental material',
  'Supplemental Information',
  'supplement',
];
const DATA_TERMS = [
  'data availability',
  'data-availability',
  'Data Availability Statement:',
  'Availability of data',
  'Availability of data and materials',
  'Data and code availability',
  'Data & Materials Availability',
  'Data sharing statement',
  'Data accessibility',
  'data statement',
  'data',
];

describe('declaredSubjects and the terms that name them (#374)', () => {
  it.each([
    ['COI-statement', CONFLICT_TERMS],
    ['conflict-of-interest', CONFLICT_TERMS],
    ['conflict-interest', CONFLICT_TERMS],
    ['conflict', CONFLICT_TERMS],
    ['competing-interests', CONFLICT_TERMS],
    ['funding-statement', FUNDING_TERMS],
    ['funding-information', FUNDING_TERMS],
    ['funding', FUNDING_TERMS],
    ['supported-by', FUNDING_TERMS],
    ['financial-disclosure', [...FUNDING_TERMS, 'financial disclosure']],
    ['author-contributions', CONTRIBUTION_TERMS],
    ['author-contribution', CONTRIBUTION_TERMS],
    ['con', CONTRIBUTION_TERMS],
    ['participating-researchers', CONTRIBUTION_TERMS],
    ['presented-by', CONTRIBUTION_TERMS],
    ['si', SUPPLEMENT_TERMS],
    ['supplementary-material', SUPPLEMENT_TERMS],
    ['data-availability', DATA_TERMS],
    ['abbr', ['abbreviations', 'Abbreviation', 'list of abbreviations']],
    ['equal', ['equal contribution', 'contributed equally']],
    ['present-address', ['present address', 'Current address']],
    ['author-present-addresses', ['author present addresses', 'present addresses']],
    ['intro', ['Introduction', 'intro']],
  ])('%s is named by every heading publishers print over it', (type, terms) => {
    expect(terms.filter((term) => !names(notes(type), term))).toEqual([]);
    expect(terms.filter((term) => !names(footnotes(type), term))).toEqual([]);
  });

  it.each([
    ['COI-statement', ['funding', 'author contributions', 'data', 'supporting information']],
    ['funding-statement', ['competing interests', 'disclosures', 'author contributions', 'data']],
    ['author-contributions', ['funding', 'competing interests', 'equal contribution', 'data']],
    // A term inside a name is not one that begins it: `materials` asks for a methods section.
    [
      'data-availability',
      ['materials', 'methods', 'availability statement', 'code availability', 'sharing'],
    ],
    // `Support` heads a funding statement, so it is not the start of `Supporting Information`.
    [
      'si',
      [
        'information',
        'materials',
        'data availability',
        'appendix',
        'additional information',
        'support',
      ],
    ],
    ['presented-at', ['present', 'present address']],
    ['abbr', ['abstract', 'glossary']],
    ['equal', ['author contributions', 'contributions']],
  ])('%s is not named by a term for something else', (type, terms) => {
    expect(terms.filter((term) => names(notes(type), term))).toEqual([]);
  });

  it('reads `declarations` as every statement publishers gather under that heading', () => {
    const named = (type: string) => names(notes(type), 'Declarations');
    for (const type of ['COI-statement', 'funding-statement', 'con', 'data-availability'])
      expect(named(type)).toBe(true);
    for (const type of ['si', 'abbr', 'equal', 'special-issue']) expect(named(type)).toBe(false);
    expect(declaredSubjects(notes('declarations'))).toEqual(['declaration']);
  });

  it('reads the type in any case, joined by hyphens, underscores or spaces', () => {
    for (const type of ['Data-Availability', 'data_availability', 'DATA AVAILABILITY'])
      expect(names(notes(type), 'data availability')).toBe(true);
    expect(names(notes('coi-statement'), 'competing interests')).toBe(true);
  });

  it('takes an unlisted type at its own words', () => {
    expect(declaredSubjects(notes('special-issue'))).toEqual(['special issue']);
    expect(names(notes('frontiers-research-topic'), 'Frontiers Research Topic')).toBe(true);
    expect(names(notes('ethics-statement'), 'ethics')).toBe(true);
  });

  it('reads each part of a combined type, and the parts together', () => {
    const combined = element('sec', { 'sec-type': 'materials|methods' });
    for (const term of ['materials', 'methods', 'Materials and Methods', 'Materials & methods'])
      expect(names(combined, term)).toBe(true);
    expect(names(combined, 'results')).toBe(false);
    expect(names(element('sec', { 'sec-type': 'results | discussion' }), 'discussion')).toBe(true);
  });

  it('reads the type a custom footnote or note declares beside it', () => {
    const custom = element('fn-group', {}, [
      element('fn', { 'fn-type': 'custom', 'custom-type': 'data-availability' }),
    ]);
    expect(names(custom, 'data availability')).toBe(true);
    expect(names(custom, 'custom')).toBe(false);
  });

  it.each(['content-type', 'sec-type', 'notes-type'])('reads %s on the element itself', (name) => {
    expect(names(element('sec', { [name]: 'COI-statement' }), 'competing interests')).toBe(true);
  });

  it('joins the subjects of the element and of each footnote directly inside it', () => {
    const group = element('fn-group', { 'content-type': 'author-contributions' }, [
      element('fn', { 'fn-type': 'COI-statement' }),
      element('fn', {}),
      element('fn', { 'fn-type': 'other' }),
      element('fn', { 'fn-type': 'supported-by' }),
      element('p', {}, [element('fn', { 'fn-type': 'supplementary-material' })]),
    ]);
    for (const term of ['author contributions', 'competing interests', 'funding'])
      expect(names(group, term)).toBe(true);
    expect(names(group, 'supporting information')).toBe(false);
    const twice = declaredSubjects(footnotes('con', 'con')) ?? [];
    expect(new Set(twice).size).toBe(twice.length);
  });

  it.each(['other', 'other1', 'custom', 'article-notes', 'pub-status', '', ' ', '--'])(
    'reads no subject from the type %j',
    (type) => {
      expect(declaredSubjects(notes(type))).toBeUndefined();
    },
  );

  it('reads no subject from an element with no type', () => {
    expect(declaredSubjects(element('notes', {}, [element('p', {})]))).toBeUndefined();
  });

  it('matches nothing for a term with no letter or digit, or for no term', () => {
    const subjects = declaredSubjects(notes('data-availability'));
    for (const term of ['—', '***', ' . '])
      expect(matchedSubjects(subjects, [subjectKey(term)])).toEqual([]);
    expect(matchedSubjects(subjects, [])).toEqual([]);
    expect(matchedSubjects(undefined, ['data'])).toEqual([]);
  });

  it.each([
    ['si', 'suppl'],
    ['si', 'supporting'],
    ['author-contributions', 'contrib'],
    ['data-availability', 'data avail'],
    ['conflict-of-interest', 'conflict of int'],
    ['abbr', 'abbrev'],
  ])('%s is named by the cut-off word %j, which no heading holds whole', (type, term) => {
    expect(names(notes(type), term)).toBe(true);
  });

  it('returns only the names a term begins', () => {
    expect(
      matchedSubjects(declaredSubjects(notes('COI-statement')), [
        subjectKey('Declarations of Interests'),
        subjectKey('COI'),
      ]),
    ).toEqual(['declaration of interest statement', 'coi statement']);
  });
});

describe('subjectKey and matchedSubjects — linear time', () => {
  const subjects = declaredSubjects(footnotes('si', 'COI-statement', 'data-availability'));
  const match = (term: string) => matchedSubjects(subjects, [subjectKey(term)]);

  const fill = (text: string, n: number) => text.repeat(Math.floor(n / text.length));

  it.each<[string, (n: number) => string]>([
    ['one long word', (n) => fill('s', n)],
    ['short plural words', (n) => fill('data s ', n)],
    ['a run of separators', (n) => `a${fill('-_ ', n)}b`],
    ['a run of apostrophes', (n) => fill('’', n)],
    ['a run of ampersands', (n) => fill('&', n)],
    ['letters of another script', (n) => fill('李 ', n)],
    ['one long line ending in a break', (n) => `${fill('§1 x', n)}\ny`],
    ['line breaks throughout', (n) => fill('  \r\n', n)],
    ['a listed term repeated', (n) => fill('support ', n)],
    ['a whole name and a tail', (n) => `supporting information available ${fill('now ', n)}`],
  ])(
    'scales linearly from 5k to 320k characters: %s',
    (_label, build) => {
      const base = build(5_000);
      const baselines: number[] = [];
      let largest = 0;
      for (let n = 5_000; n <= 320_000; n *= 2) {
        const value = build(n);
        baselines.push(cpuMsPerCall(5_000, () => match(base)));
        largest = cpuMsPerCall(n, () => match(value));
        expect(largest).toBeLessThan(1_000);
      }
      expect(largest / Math.max(...baselines, 0.0005)).toBeLessThan(256);
    },
    0,
  );
});
