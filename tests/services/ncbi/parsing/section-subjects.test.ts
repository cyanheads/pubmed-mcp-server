/**
 * @fileoverview Tests for the subject of a JATS section, by its heading or the type
 * it declares, and for the terms that name it. Type values are the ones 900 PMC
 * articles deposit and the ones the JATS 1.4 tag library lists; subject terms are
 * headings publishers print over the same statements, and headings the ones 792 PMC
 * articles print. (#374, #379)
 * @module tests/services/ncbi/parsing/section-subjects.test
 */

import { describe, expect, it } from 'vitest';
import type { JatsNode } from '@/services/ncbi/parsing/pmc-xml-helpers.js';
import {
  declaredSubjects,
  headingSubjects,
  headsEndMatter,
  matchedSubjects,
  sectionSubjects,
  subjectKey,
  subjectsAround,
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

/** Headings of acknowledgments sections PMC articles print, in the languages and spellings it holds. (#399) */
const ACKNOWLEDGMENT_HEADINGS = [
  'Acknowledgments',
  'Acknowledgements',
  'ACKNOWLEDGMENT',
  'Acknowledgement',
  '5. Acknowledgments',
  'Acknowledgements:',
  'Acknowledgement statement',
  'Acknowlegements',
  'AKNOWLEDGEMENTS',
  'Authors’ Acknowledgements',
  'Personal thanks',
  'Danksagung',
  'DANKSAGUNGEN',
  'Agradecimientos',
  'Agradecimiento',
  'AGRADECIMENTOS',
  'Remerciements',
  'Ringraziamenti',
  'Podziękowania',
  'Acknowledgments and disclosures',
  'Acknowledgements and funding',
  'Funding and acknowledgements',
  'Acknowledgements / Funding declaration',
  'Acknowledgements, Funding, Authorship Contributions',
  'Acknowledgement of funding',
  'Funding acknowledgement',
  'Acknowledgement of grant support',
  'Grant Acknowledgment',
];

/** True when `term` names a subject of a section under the heading given. */
const headed = (heading: string, term: string, inBodySection = false) =>
  matchedSubjects(headingSubjects(heading, inBodySection), [subjectKey(term)]).length > 0;

describe('the subject a printed heading names (#379)', () => {
  it.each([
    [
      'competing interests',
      [
        'Conflicts of Interest',
        'CONFLICT OF INTEREST STATEMENT',
        'Conflict of interest declaration',
        'Conflict of Interest Disclosures',
        'Declaration of Competing Interest',
        'Declaration of interests',
        'Disclosure',
        'Disclosures',
        'Disclosure statement',
        'Author Disclosure Statement',
        'Disclosure of potential conflicts of interest',
        'Duality of Interest',
        'Conflicts of interest/Competing interests',
      ],
    ],
    [
      'funding',
      [
        'Sources of Funding',
        'Funding Information',
        'Funding.',
        'Financial support and sponsorship',
        'Support',
        'Role of the Funder/Sponsor',
        'Funding/Support',
        'Funding and additional information',
      ],
    ],
    [
      'author contributions',
      [
        'Authors’ contributions',
        "Authors' Contribution",
        'CRediT authorship contribution statement',
        'CRediT Author Statement',
        'Authorship Contributions',
        'Contributors',
        'Contributorship statement',
        'Authorship',
      ],
    ],
    [
      'data availability',
      [
        'Availability of data and materials',
        'Availability of supporting data',
        'Data Sharing Statement',
        'Data accessibility',
        'Data access',
        'Data, Materials, and Software Availability',
        'Data and Code Availability Statement',
        'Code availability',
      ],
    ],
    [
      'supporting information',
      [
        'Supplementary Material',
        'Supplemental information',
        'Supplementary',
        'Electronic supplementary material',
        'Additional files:',
        'Source data',
        'SUPPLEMENTARY MATERIAL, FIGURES AND TABLES',
      ],
    ],
    [
      'ethics',
      [
        'Institutional Review Board Statement',
        'Informed Consent Statement',
        'Ethical approval',
        'Statement of Ethics',
        'Ethics Committee Approval',
        'Study approval.',
        'Consent for publication',
        'Declaration of patient consent',
        'Compliance with Ethical Standards',
        'Ethics approval statement and patient consent statement',
        'Human and Animal Rights',
      ],
    ],
    ['introduction', ['Background', 'BACKGROUND', 'Introduction and background']],
    [
      'methods',
      [
        'Method',
        'Experimental Section',
        'Experimental',
        'Experimental procedures',
        'Methodology',
        'STAR★Methods',
        'Materials & Methods',
        'Patients and methods',
        'Experimental design, materials and methods',
      ],
    ],
    ['results', ['Result', 'Findings', 'Results and Discussion', 'Structural commentary']],
    ['conclusions', ['Conclusion', 'Concluding remarks', 'Discussion and conclusion']],
    ['discussion', ['Discussion', 'Technique Description/Results/Discussion']],
    ['abbreviations', ['ABBREVIATION', 'List of abbreviations']],
    ...['acknowledgments', 'acknowledgements', 'acknowledgment', 'acknowledgement'].map(
      (term): [string, string[]] => [term, ACKNOWLEDGMENT_HEADINGS],
    ),
  ])('is %j under every heading publishers print over it', (term, headings) => {
    expect(headings.filter((heading) => !headed(heading, term))).toEqual([]);
    const typed = [term.toUpperCase(), `${term}:`, ` ${term.replaceAll(' ', '-')} `];
    expect(typed.filter((form) => !headings.every((heading) => headed(heading, form)))).toEqual([]);
  });

  it('is named by the usual headings of the same subject, whichever one the article prints', () => {
    expect(headed('Methods', 'Materials and Methods')).toBe(true);
    expect(headed('Methods', 'methodology')).toBe(true);
    expect(headed('Methods', 'Patients and Methods')).toBe(true);
    expect(headed('Materials and Methods', 'experimental procedures')).toBe(true);
    expect(headed('Introduction', 'background')).toBe(true);
    expect(headed('Results', 'findings')).toBe(true);
    expect(headed('Conclusion', 'concluding remarks')).toBe(true);
  });

  it.each([
    ['1. Introduction', 'background'],
    ['2.4. Ethical Approval', 'ethics'],
    ['IV. Results', 'findings'],
    ['2 Method', 'methods'],
    ['3. Results and 4. Discussion', 'discussion'],
  ])('reads past the number of %j', (heading, term) => {
    expect(headed(heading, term)).toBe(true);
  });

  it('reads a heading that names two subjects as both', () => {
    for (const heading of [
      'Conflict of interest and funding',
      'Funding Support and Author Disclosures',
      'Disclosures; Funding',
    ]) {
      expect(headed(heading, 'competing interests'), heading).toBe(true);
      expect(headed(heading, 'funding'), heading).toBe(true);
      expect(headed(heading, 'author contributions'), heading).toBe(false);
    }
    // JATS's own shared name: a financial disclosure is read as either.
    expect(headed('Financial disclosures', 'funding')).toBe(true);
    expect(headed('Financial disclosures', 'competing interests')).toBe(true);
  });

  it('finds the acknowledgments under a word cut short, and by no longer phrase (#399)', () => {
    for (const heading of ['Acknowledgments', 'Acknowledgements', 'Danksagung'])
      for (const term of ['ack', 'acknowledg', 'Acknowledge'])
        expect(headed(heading, term), `${heading}: ${term}`).toBe(true);
    for (const term of ['acknowledging', 'acknowledgement of support', 'thanks', 'knowledge'])
      expect(headed('Acknowledgements', term), term).toBe(false);
  });

  it('keeps acknowledgments and funding apart unless a heading names both (#399)', () => {
    for (const heading of [
      'Acknowledgements',
      'Personal thanks',
      'Acknowledgments and disclosures',
    ])
      expect(headed(heading, 'funding'), heading).toBe(false);
    for (const heading of ['Funding', 'Funding Statement', 'Statement of Financial Support'])
      expect(headed(heading, 'acknowledgments'), heading).toBe(false);
    for (const heading of [
      'Acknowledgements and funding',
      'Acknowledgment of Funding',
      'Funding acknowledgements',
      'Acknowledgement of financial support',
      'Financial support and Acknowledgements',
    ])
      expect(headed(heading, 'funding'), heading).toBe(true);
    // Pediatric Research prints this one over the funding of every article.
    expect(headed('Statement of Financial Support', 'funding')).toBe(true);
    expect(headed('Acknowledgements', 'declarations')).toBe(false);
  });

  it.each([
    'Acknowledging the Baby and Parenthood',
    'Funding-Acknowledgement Patterns and Country-Level Correlates',
    'Data acknowledgement statement',
    'AI acknowledgment statement',
    'Land-grant acknowledgement',
    'Dedication',
    'Thanks for the reminder but don’t rush me',
  ])('is no acknowledgments heading: %j (#399)', (heading) => {
    expect(headed(heading, 'acknowledgments')).toBe(false);
  });

  it.each([
    'B cell germinal center lifespan is likely supported by innate immunity',
    'Innovation and Contribution',
    'Contributions',
    'Conflict',
    'Experimental and computational workflow of isoCirc',
    'Data',
    'Data analysis',
    'Materials',
    'Author information',
    'Statistical results',
    'General discussion',
    'Case presentation',
    '',
    '—',
    '2.1',
    '基金资助',
  ])('is not named by %j', (heading) => {
    expect(headingSubjects(heading)).toBeUndefined();
  });

  it.each([
    ['Ethics approval and consent to participate', 'competing interests'],
    ['Data availability', 'materials'],
    ['Availability of data and materials', 'methods'],
    ['Supporting Information', 'support'],
    ['Discussion', 'conclusions'],
    ['Results', 'conclusions'],
    ['Methods', 'data availability'],
  ])('is not one %j leaves to %j', (heading, term) => {
    expect(headingSubjects(heading)).toBeDefined();
    expect(headed(heading, term)).toBe(false);
  });

  it('lets `Declarations` name itself alone, and find each statement it heads', () => {
    for (const heading of ['Declarations', 'Statements and Declarations'])
      expect(headingSubjects(heading)).toEqual(['declaration']);
    for (const heading of ['Funding', 'Conflict of interest and funding', 'Ethics statement'])
      expect(headed(heading, 'declarations'), heading).toBe(true);
    for (const heading of ['Supporting Information', 'Methods'])
      expect(headed(heading, 'declarations'), heading).toBe(false);
  });

  it.each(['potential', 'sources', 'additional', 'electronic', 'list', 'current', 'present'])(
    'is not named by %j, which opens a listed name and says nothing of its subject',
    (term) => {
      const all = declaredSubjects(
        footnotes('COI-statement', 'funding', 'si', 'abbr', 'present-address', 'ethics'),
      );
      expect(matchedSubjects(all, [subjectKey(term)])).toEqual([]);
      expect(headed('Conflicts of Interest', term)).toBe(false);
      expect(headed('Funding', term)).toBe(false);
    },
  );

  it('is not named by a word that only begins one of those, and is by the whole name', () => {
    for (const [heading, term] of [
      ['Electronic supplementary material', 'electron'],
      ['Methods', 'experiments'],
      ['Methods', 'experimental'],
      ['Methods', 'patients'],
      ['Methods', 'subjects'],
      ['Institutional Review Board Statement', 'institutions'],
    ] as const)
      expect(headed(heading, term), term).toBe(false);
    for (const [heading, term] of [
      ['Conflicts of Interest', 'potential conflicts of interest'],
      ['Funding', 'sources of funding'],
      ['Supplementary data', 'additional files'],
      ['Ethics statement', 'institutional review board'],
    ] as const)
      expect(headed(heading, term), term).toBe(true);
    // A type of the publisher's own is still found by itself.
    expect(names(notes('current'), 'current')).toBe(true);
  });
});

describe('a heading beside the type of its section (#379)', () => {
  const typed = (type: string) => element('sec', { 'sec-type': type });
  const about = (node: JatsNode, title: string | undefined, term: string, inBodySection = false) =>
    matchedSubjects(sectionSubjects(node, title, inBodySection), [subjectKey(term)]).length > 0;

  it('reads the heading, and not a type that says otherwise', () => {
    // PMC6935945, PMC10827899 and PMC4319725.
    const ethics = typed('competing-interests');
    expect(about(ethics, 'CONSENT FOR PUBLICATION', 'competing interests')).toBe(false);
    expect(about(ethics, 'CONSENT FOR PUBLICATION', 'ethics')).toBe(true);
    expect(about(typed('funding'), 'Conflicts of interest', 'funding')).toBe(false);
    expect(about(typed('conclusions'), 'Discussion', 'conclusions')).toBe(false);
    // Acta Crystallographica E types its account of the structure so (PMC11974333).
    expect(about(typed('conclusions'), 'Structural commentary', 'conclusions')).toBe(false);
  });

  it('reads the type under a heading that names nothing listed, and under none', () => {
    expect(about(typed('funding-statement'), '基金资助', 'funding')).toBe(true);
    expect(about(typed('COI-statement'), 'Competing of interests', 'competing interests')).toBe(
      true,
    );
    expect(about(typed('COI-statement'), undefined, 'competing interests')).toBe(true);
    expect(about(typed('COI-statement'), '', 'competing interests')).toBe(true);
    expect(sectionSubjects(typed('other'), 'Case presentation')).toBeUndefined();
    expect(sectionSubjects(element('sec', {}), 'Case presentation')).toBeUndefined();
  });

  it('reads a topic of the paper as no statement, whatever PMC types it', () => {
    // PMC13836142 and PMC13884491, studies of living with HIV.
    const node = typed('COI-statement');
    for (const title of ['Disclosure', 'Relational contexts of HIV status disclosure']) {
      expect(about(node, title, 'competing interests', true), title).toBe(false);
      expect(about(node, title, 'competing interests'), title).toBe(true);
    }
    for (const title of ['Support', 'Authorship', 'Contributors', 'Stigma and disclosure'])
      expect(sectionSubjects(element('sec', {}), title, true), title).toBeUndefined();
    // The short types too, which no listed heading spells the same.
    for (const [type, term] of [
      ['data-availability', 'data availability'],
      ['author-contributions', 'author contributions'],
      ['funding', 'funding'],
    ] as const) {
      expect(about(typed(type), 'Care in rural clinics', term, true), type).toBe(false);
      expect(about(typed(type), 'Care in rural clinics', term), type).toBe(true);
    }
    // A heading with one reading, a type this file does not list, and no heading.
    expect(about(node, 'Conflicts of interest', 'competing interests', true)).toBe(true);
    expect(about(node, 'Disclosure Statement', 'competing interests', true)).toBe(true);
    expect(about(typed('subjects'), 'Participants', 'subjects', true)).toBe(true);
    expect(about(node, undefined, 'competing interests', true)).toBe(true);
  });

  it('takes a section inside a part of the paper for no other part, whatever its type', () => {
    // Under Results in PMC6225908 and PMC6225919, under Methods in PMC5924481.
    for (const [type, title, term] of [
      ['methods', 'Study population', 'materials and methods'],
      ['intro', 'Characteristics of the eligible trials', 'background'],
      ['results', 'Calculations', 'findings'],
    ] as const) {
      expect(about(typed(type), title, term, true), title).toBe(false);
      expect(about(typed(type), title, term), title).toBe(true);
    }
    expect(about(typed('results'), 'Methods', 'methodology', true)).toBe(true);
    expect(about(typed('methods'), undefined, 'methodology', true)).toBe(true);
  });

  it('reads a theme of the paper as no acknowledgments section (#399)', () => {
    // In the Results of PMC8920154.
    const theme = 'Vaccination factors, willingness, payment, and acknowledgment';
    expect(about(element('sec', {}), theme, 'acknowledgments', true)).toBe(false);
    // The section itself is found there: under the Conclusion of PMC13160389 and PMC11906242.
    for (const title of ['Acknowledgments', 'AGRADECIMENTOS', 'Remerciements'])
      expect(about(element('sec', {}), title, 'acknowledgements', true), title).toBe(true);
  });

  it.each([
    'ARTICLE INFORMATION',
    'Acknowledgements',
    'Acknowledgments and disclosures',
    'Agradecimientos',
    'Declarations',
    'Author Contributions',
  ])('takes %j as heading the end matter', (title) => expect(headsEndMatter(title)).toBe(true));

  it.each(['Results', 'Discussion', '4. Conclusions', 'Living with HIV', 'Supporting Information'])(
    'takes %j as a section of the paper',
    (title) => expect(headsEndMatter(title)).toBe(false),
  );
});

describe('an <ack> (#399)', () => {
  const p = (text: string): JatsNode => ({ p: [{ '#text': text }] });
  const ack = (...children: JatsNode[]) => element('ack', {}, children);
  const about = (node: JatsNode, title: string | undefined, term: string) =>
    matchedSubjects(sectionSubjects(node, title), [subjectKey(term)]).length > 0;
  const THANKS = p('We thank the patients.');

  it('is acknowledgments with no heading, or one this file does not list', () => {
    for (const title of [undefined, '', 'Dankwoord', '謝辞'])
      for (const term of ['acknowledgments', 'acknowledgements'])
        expect(about(ack(THANKS), title, term), `${title}: ${term}`).toBe(true);
    expect(sectionSubjects(element('notes', {}, [THANKS]), undefined)).toBeUndefined();
  });

  it('is what its heading says when that names another statement', () => {
    // PMC11972891, PMC11902603, and PMC13036824.
    for (const [title, term] of [
      ['Funding', 'funding'],
      ['DATA AVAILABILITY STATEMENT', 'data availability'],
      ['Conflict of Interest Disclosures:', 'competing interests'],
    ] as const) {
      expect(about(ack(THANKS), title, term), title).toBe(true);
      expect(about(ack(THANKS), title, 'acknowledgments'), title).toBe(false);
    }
  });

  it('under a heading over several statements, is acknowledgments when one of them is', () => {
    // PMC13393110 and PMC13493352, then PMC13393115 and PMC13493338.
    const thanks = p('Acknowledgments. This material is the result of work at the VA.');
    const support = p('Financial support. This study was funded by a small grant.');
    const duality = p('Duality of Interest. No conflicts of interest were acknowledged.');
    for (const title of ['Notes', 'Article Information']) {
      expect(about(ack(support, thanks), title, 'acknowledgements'), title).toBe(true);
      expect(sectionSubjects(ack(support, duality), title), title).toBeUndefined();
      expect(sectionSubjects(element('notes', {}, [thanks]), title), title).toBeUndefined();
    }
  });

  it('keeps the subjects its footnotes declare', () => {
    const node = ack(THANKS, element('fn', { 'fn-type': 'supported-by' }));
    expect(about(node, undefined, 'funding')).toBe(true);
    expect(about(node, undefined, 'acknowledgements')).toBe(true);
  });

  it('is declared by a type too, as Europe PMC types the section it moves into the body', () => {
    const moved = element('sec', { 'sec-type': 'ack' });
    for (const term of ['ack', 'acknowledgments', 'acknowledgements'])
      expect(about(moved, undefined, term), term).toBe(true);
  });

  it('is on funding too when one of its paragraphs says who funded the work', () => {
    // PMC12949228 opens its acknowledgments with the first of these.
    for (const text of [
      'This work was supported and funded by GSK. We thank the study participants.',
      'We thank the staff. A.B. was supported by the Wellcome Trust.',
      'We gratefully acknowledge the financial support of the Smith Foundation.',
      'This research received no external funding.',
    ])
      for (const [node, title] of [
        [ack(THANKS, p(text)), 'Acknowledgements'],
        [ack(p(text)), undefined],
        [element('sec', { 'sec-type': 'ack' }, [p(text)]), undefined],
        [element('sec', {}, [p(text)]), 'Acknowledgments'],
        [element('sec', {}, [p(text)]), 'Danksagung'],
      ] as const)
        for (const term of ['funding', 'sources of funding', 'acknowledg', 'acknowledgements'])
          expect(about(node, title, term), `${title}, ${term}: ${text}`).toBe(true);
  });

  it('is not on funding when it names no funder', () => {
    for (const text of [
      'We thank the patients and their families for their support.',
      'We thank J. Smith for technical assistance and helpful discussions.',
      'We thank the members of the trial steering committee, who supported this work throughout.',
      'None.',
    ])
      for (const title of ['Acknowledgements', undefined]) {
        expect(about(ack(p(text)), title, 'funding'), text).toBe(false);
        expect(about(ack(p(text)), title, 'acknowledgments'), text).toBe(true);
      }
  });

  it('leaves funding to the section inside it that states it', () => {
    const grant = p('This work was supported by the Swiss National Science Foundation.');
    const inside = [
      element('sec', {}, [{ title: [{ '#text': 'Funding' }] }, grant]),
      element('sec', {}, [{ title: [{ '#text': 'Conflict of interest' }] }, p('None.')]),
    ];
    const subjects = sectionSubjects(ack(...inside), 'Acknowledgements') ?? [];
    expect(matchedSubjects(subjects, ['funding'])).toEqual([]);
    // With no text of its own it is still acknowledgments, not a set of statements.
    const nested = ['Funding', 'Conflict of interest'].map((title) => headingSubjects(title));
    expect(subjectsAround(subjects, nested, true)).toBe(subjects);
  });

  it('gives funding to no other section whose text states it', () => {
    const grant = p('This work was supported by the Swiss National Science Foundation.');
    expect(about(element('sec', {}, [grant]), 'Methods', 'funding')).toBe(false);
    expect(about(ack(grant), 'Author contributions', 'funding')).toBe(false);
    expect(sectionSubjects(element('notes', {}, [grant]), 'Notes')).toBeUndefined();
  });
});

describe('a section that only gathers statements (#379)', () => {
  const of = (...headings: string[]) => headings.map((heading) => headingSubjects(heading));
  const ETHICS = headingSubjects('Compliance with Ethical Standards') ?? [];
  const CONFLICT = declaredSubjects(notes('COI-statement')) ?? [];

  it('goes by `Declarations` when a statement inside is on something else', () => {
    // PMC5318321 and PMC8732870.
    expect(subjectsAround(ETHICS, of('Funding', 'Conflict of interest'), true)).toEqual([
      'declaration',
    ]);
    expect(subjectsAround(ETHICS, of('Conflict of interest', 'Ethical Approval'), true)).toEqual([
      'declaration',
    ]);
    // PMC5580284, an unheaded note typed for the last of the three.
    const inside = of('Ethics approval', 'Consent for publication', 'Competing interests');
    expect(subjectsAround(CONFLICT, inside, false)).toEqual(['declaration']);
  });

  it('keeps its own subject when what is inside is on it, or on nothing listed', () => {
    for (const inside of [
      of('Patient consent for publication'),
      of('Informed consent', 'Studies in humans'),
      of('Human brain samples'),
      of('Supplementary data'),
      [],
    ])
      expect(subjectsAround(ETHICS, inside, true)).toBe(ETHICS);
    // Its type is all that says what an unheaded section holds, so it is not given up.
    expect(subjectsAround(CONFLICT, of('Ethics approval', 'Interessenkonflikt'), false)).toBe(
      CONFLICT,
    );
    const methods = headingSubjects('Methods') ?? [];
    expect(subjectsAround(methods, of('Ethics statement'), true)).toBe(methods);
  });
});

describe('subjectKey and matchedSubjects — linear time', () => {
  const subjects = declaredSubjects(footnotes('si', 'COI-statement', 'data-availability'));
  const match = (term: string) => matchedSubjects(subjects, [subjectKey(term)]);

  const fill = (text: string, n: number) => text.repeat(Math.floor(n / text.length));

  const INPUTS: [string, (n: number) => string][] = [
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
  ];

  const HEADINGS: [string, (n: number) => string][] = [
    ...INPUTS,
    ['a run of section numbers', (n) => `${fill('1.2.', n)} x`],
    ['one long number', (n) => `${fill('1', n)} x`],
    ['a run of roman numerals', (n) => `${fill('iv ', n)}x`],
    ['one long roman numeral', (n) => `${fill('ivx', n)} y`],
    ['listed headings joined by `and`', (n) => fill('funding and ', n)],
    ['listed headings joined by commas', (n) => fill('Disclosures,', n)],
    ['the word `statement` repeated', (n) => fill('statement ', n)],
  ];

  const scalesLinearly = (build: (n: number) => string, run: (value: string) => unknown) => {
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
  };

  it.each(INPUTS)(
    'scales linearly from 5k to 320k characters: %s',
    (_label, build) => scalesLinearly(build, match),
    0,
  );

  it.each(HEADINGS)(
    'reads a heading in linear time from 5k to 320k characters: %s',
    (_label, build) => scalesLinearly(build, (title) => headingSubjects(title)),
    0,
  );

  it.each<[string, (n: number) => string]>([
    ...INPUTS,
    ['marks before a word', (n) => `${fill('* ', n)}x`],
    ['the word acknowledgment repeated', (n) => fill('acknowledgment', n)],
  ])(
    'reads an <ack> under `Notes` in linear time from 5k to 320k characters: %s',
    (_label, build) =>
      scalesLinearly(build, (text) =>
        sectionSubjects(element('ack', {}, [{ p: [{ '#text': text }] }]), 'Notes'),
      ),
    0,
  );

  it.each<[string, (n: number) => string]>([
    ...INPUTS,
    ['the words before a funder repeated', (n) => fill('. This work was supported ', n)],
    ['a denial of funding repeated', (n) => fill('. We received no external ', n)],
    ['thanks repeated', (n) => fill('. We gratefully thank all the staff ', n)],
  ])(
    'reads acknowledgments for a funder in linear time from 5k to 320k characters: %s',
    (_label, build) =>
      scalesLinearly(build, (text) =>
        sectionSubjects(element('ack', {}, [{ p: [{ '#text': text }] }]), undefined),
      ),
    0,
  );
});
