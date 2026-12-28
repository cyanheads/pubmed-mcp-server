/**
 * @fileoverview Tests for the statements read from `<article-meta>` alone, through the
 * article parser that reads the rest of the article first. The markup is what PMC
 * deposits for the articles named, trimmed. (#380)
 * @module tests/services/ncbi/parsing/pmc-front-statements.test
 */

import { XMLParser } from 'fast-xml-parser';
import { describe, expect, it } from 'vitest';
import { ORDERED_XML_PARSER_OPTIONS } from '@/services/ncbi/parsing/ordered-xml-parser-options.js';
import { parsePmcArticle } from '@/services/ncbi/parsing/pmc-article-parser.js';
import { extractFrontStatements } from '@/services/ncbi/parsing/pmc-front-statements.js';
import type { JatsNode } from '@/services/ncbi/parsing/pmc-xml-helpers.js';
import { matchedSubjects, subjectKey } from '@/services/ncbi/parsing/section-subjects.js';
import type { ParsedPmcSection } from '@/services/ncbi/types.js';
import { cpuMsPerCall } from '../../../_helpers.js';

interface Deposit {
  back?: string;
  body?: string;
  /** Children of `<front>` after `<article-meta>`. */
  front?: string;
  /** Children of `<article-meta>` after its id. */
  meta?: string;
}

const BODY = '<sec><title>Results</title><p>Six genes separated the groups.</p></sec>';

function parse({ back = '', body = BODY, front = '', meta = '' }: Deposit) {
  const xml = `<article><front><article-meta><article-id pub-id-type="pmcid">PMC1</article-id>${meta}</article-meta>${front}</front><body>${body}</body><back>${back}</back></article>`;
  const nodes = new XMLParser(ORDERED_XML_PARSER_OPTIONS).parse(xml) as JatsNode[];
  const node = nodes.find((candidate) => 'article' in candidate);
  if (!node) throw new Error('fixture has no <article>');
  return parsePmcArticle(node);
}

/** The sections after the body, as title and text. */
const backOf = (deposit: Deposit) =>
  (parse(deposit).backSections ?? []).map(({ text, title }) => [title, text]);

const notes = (...footnotes: string[]) => `<author-notes>${footnotes.join('')}</author-notes>`;
const fn = (type: string, ...paragraphs: string[]) =>
  `<fn${type && ` fn-type="${type}"`}>${paragraphs.map((text) => `<p>${text}</p>`).join('')}</fn>`;
const funding = (...statements: string[]) =>
  `<funding-group>${statements.map((text) => `<funding-statement>${text}</funding-statement>`).join('')}</funding-group>`;

/** True when `term` finds the section by its subject. */
const isFoundBy = (section: ParsedPmcSection | undefined, term: string) =>
  matchedSubjects(section?.subjects, [subjectKey(term)]).length > 0;

const NONE_EXIST = 'The authors have declared that no competing interests exist.';
const GRANT = 'This work was supported by JSPS KAKENHI (Grant Number JP23K21528).';

describe('statements deposited in article metadata (#380)', () => {
  it('reads a typed footnote and a funding statement, after everything else (PMC12962825)', () => {
    const { backSections } = parse({
      meta:
        notes(
          `<fn fn-type="COI-statement" id="coi001"><p><bold>Competing Interests: </bold>${NONE_EXIST}</p></fn>`,
          '<corresp id="cor001">* E-mail: someone</corresp>',
        ) + funding(GRANT),
      front: '<notes><title>Data Availability</title><p>Within the paper.</p></notes>',
      back: '<ack><p>We thank Enago.</p></ack>',
    });
    expect(backSections?.map(({ text, title }) => [title, text])).toEqual([
      ['Acknowledgments', 'We thank Enago.'],
      ['Data Availability', 'Within the paper.'],
      ['Competing Interests', NONE_EXIST],
      ['Funding Statement', GRANT],
    ]);
    expect(isFoundBy(backSections?.[2], 'conflict of interest')).toBe(true);
    expect(isFoundBy(backSections?.[3], 'sources of funding')).toBe(true);
    expect(isFoundBy(backSections?.[3], 'competing interests')).toBe(false);
  });

  it.each([
    ['COI-statement', 'Competing Interests'],
    ['conflict', 'Competing Interests'],
    ['con', 'Author Contributions'],
    ['financial-disclosure', 'Funding Statement'],
    ['supported-by', 'Funding Statement'],
    ['data-availability', 'Data Availability'],
    ['ethics-statement', 'Ethics Statement'],
  ])('titles a %s footnote with no heading %j', (type, title) => {
    expect(backOf({ meta: notes(fn(type, 'None declared.')) })).toEqual([
      [title, 'None declared.'],
    ]);
  });

  it.each([
    ['Conflict of interest: None.', 'Conflict of interest', 'None.'],
    ['<bold>Conflict of interest</bold> : None.', 'Conflict of interest', 'None.'],
    ['Conflicts of interest：None.', 'Conflicts of interest', 'None.'],
    [
      'Potential conflicts of interest. All authors: none.',
      'Potential conflicts of interest',
      'All authors: none.',
    ],
    ['Funding – Grant 1.', 'Funding', 'Grant 1.'],
    ['Financial support: Grant 1.', 'Financial support', 'Grant 1.'],
    ['Authors’ Contributions: All wrote.', 'Authors’ Contributions', 'All wrote.'],
    ['Contributions: (I) Conception: Y Li.', 'Contributions', '(I) Conception: Y Li.'],
    ['Data sharing statement: On request.', 'Data sharing statement', 'On request.'],
    ['Ethics approval: Approved.', 'Ethics approval', 'Approved.'],
  ])('takes the heading %j opens with as the title', (text, title, rest) => {
    // Under no type, a type that agrees, and one that does not: the heading decides.
    for (const type of ['', 'other', 'COI-statement'])
      expect(backOf({ meta: notes(fn(type, text)) }), type).toEqual([[title, rest]]);
  });

  it('takes a heading in a paragraph of its own, and drops one with nothing after it', () => {
    // PMC13603313, then PMC10311574, whose lettered key says nothing without its marks.
    expect(
      backOf({
        meta: notes(
          fn('con', '<bold>AUTHOR CONTRIBUTIONS</bold>', 'Investigation, P.D.', 'Writing, L.L.'),
          fn('', 'Competing interests.'),
        ),
      }),
    ).toEqual([['AUTHOR CONTRIBUTIONS', 'Investigation, P.D.\n\nWriting, L.L.']]);
    // PMC13741372
    expect(
      backOf({ meta: notes(fn('con', 'Author Contributions.', 'X.W. and Y.Zu. wrote it.')) }),
    ).toEqual([['Author Contributions', 'X.W. and Y.Zu. wrote it.']]);
    const key = ['Study Design', 'Data Collection', 'Funds Collection'].map(
      (text, i) => `<fn><label>${'ABG'[i]}</label><p>${text}</p></fn>`,
    );
    expect(backOf({ meta: notes(fn('', 'Authors’ Contribution:'), ...key) })).toEqual([]);
  });

  it('splits one footnote by its paragraphs, its correspondence left out (PMC11962841)', () => {
    const supported =
      'Supported by the National Natural Science Foundation of China, No. 32271278.';
    expect(
      backOf({
        meta: notes(
          fn(
            '',
            'Co-first authors: Di Wu and Qi-Ying Song.',
            'Author contributions: Cui ZJ conceived the idea of this review.',
            'All authors approved the final version.',
            supported,
            'Corresponding author: Zong-Jie Cui, PhD, Professor.',
            'Beijing Normal University.',
          ),
        ),
      }),
    ).toEqual([
      [
        'Author contributions',
        'Cui ZJ conceived the idea of this review.\n\nAll authors approved the final version.',
      ],
      ['Funding Statement', supported],
    ]);
  });

  it.each([
    'Correspondence to: Professor Zong-Jie Cui, Beijing Normal University.',
    'Address correspondence to Dr. Cui.',
    'Address all reprint requests to Dr. Cui.',
    'Reprints: Dr. Cui, Beijing Normal University.',
    'Reviewer: L.F.B., Northeastern University.',
  ])('ends a statement at %j', (text) => {
    const statement = fn('COI-statement', NONE_EXIST, text);
    expect(backOf({ meta: notes(statement) })).toEqual([['Competing Interests', NONE_EXIST]]);
  });

  it('goes on under an open heading, whatever the type of the footnote', () => {
    expect(
      backOf({ meta: notes(fn('COI-statement', 'Funding: Grant 1.', 'Grant 2 paid for mice.')) }),
    ).toEqual([['Funding', 'Grant 1.\n\nGrant 2 paid for mice.']]);
  });

  it.each([
    'This work was supported by the National Eye Institute.',
    'This work was supported in part by R01 EY1.',
    'This study was financially supported by a grant.',
    'The project described was supported by Award K12.',
    'Our research has been partly funded by the BHF.',
    'Research reported in this publication was supported by the NIH.',
    'Supported by the NSFC, No. 1.',
    'Funded by the Wellcome Trust.',
    'Funding was provided by NINDS (Grant R01NS1).',
    'Funding for this research was provided by: the Ministry.',
    'Financial support was provided by the DFG.',
  ])('reads an untyped note as funding: %j', (text) => {
    expect(backOf({ meta: notes(fn('other', text)) })).toEqual([['Funding Statement', text]]);
  });

  it.each([
    ['', 'We thank Dr. Park for support by phone.'],
    ['', 'The hypothesis is supported in most models.'],
    ['', 'Dr. Doe left in May and was supported by a fellowship until then.'],
    // A sentence that runs past the length of a heading, not one on support.
    ['', 'We are grateful to all who read this paper in an early version, support: none.'],
    ['', 'This paper contains supplemental material available at: doi.'],
    ['', 'Supplemental material This content has been supplied by the author(s).'],
    ['', 'Abbreviations: BW, body weight.'],
    ['', 'Go to Neurology.org/N for full disclosures.'],
    ['financial-disclosure', 'Go to Neurology.org/N for full disclosures.'],
    ['edited-by', 'Edited by: Jane Doe, University of Somewhere.'],
    ['edited-by', 'Contributed by Peter Bearman, March 15, 2018.'],
    ['equal', 'These authors contributed equally.'],
    ['present-address', 'Present address: Department of Physics.'],
    ['corresp', 'Correspondence to: Professor Guo.'],
    ['con', 'These authors contributed equally to this work.'],
    ['con', '<sup>#</sup>Equate contributions'],
    ['con', 'A.B. and Dr. C. Doe contributed equally'],
    ['con', 'Equal contribution.'],
    ['con', 'Reviewers: L.F.B., Northeastern University; and J.W.M., Duke University.'],
  ])('reads no statement from a note typed %j: %j', (type, text) => {
    expect(parse({ meta: notes(fn(type, text)) })).not.toHaveProperty('backSections');
  });

  it('skips a labelled `con` footnote and reads one that says who did what (PMC12342813)', () => {
    const labelled =
      '<fn fn-type="con"><label>†</label><p>Data were obtained from the ADNI database.</p></fn>';
    const both = 'C.D. and E.F. contributed equally. C.D. designed the study.';
    expect(backOf({ meta: notes(labelled, fn('con', both)) })).toEqual([
      ['Author Contributions', both],
    ]);
  });

  it('leaves the author mark out of a labelled statement', () => {
    const marked = `<fn fn-type="COI-statement"><label>*</label><p>${NONE_EXIST}</p></fn>`;
    expect(backOf({ meta: notes(marked) })).toEqual([['Competing Interests', NONE_EXIST]]);
  });

  it('reads the statement a type mislabels by its heading, each one apart (PMC12702615)', () => {
    expect(
      backOf({
        meta: notes(
          fn(
            'COI-statement',
            'Potential conflicts of interest. All authors: No reported conflicts.',
            'Patient consent statement. This study was exempt from patient consent.',
          ),
        ),
      }),
    ).toEqual([
      ['Potential conflicts of interest', 'All authors: No reported conflicts.'],
      ['Patient consent statement', 'This study was exempt from patient consent.'],
    ]);
  });

  it('joins the statements on one subject, a repeated paragraph once (PMC11530743)', () => {
    const role = 'The funders had no role in study design.';
    expect(
      backOf({
        meta:
          notes(
            fn('con', 'Author contributions: N.Z. designed research.'),
            fn('con', 'P.B. wrote.'),
          ) + funding(GRANT, `<italic>${role}</italic>`, GRANT),
      }),
    ).toEqual([
      ['Author contributions', 'N.Z. designed research.\n\nP.B. wrote.'],
      ['Funding Statement', `${GRANT}\n\n${role}`],
    ]);
  });

  it('keeps a heading on two subjects apart from a statement on one of them', () => {
    const { backSections = [] } = parse({
      meta: notes(fn('', 'Conflict of interest and funding: None.')) + funding(GRANT),
    });
    expect(backSections.map((s) => [s.title, s.text])).toEqual([
      ['Conflict of interest and funding', 'None.'],
      ['Funding Statement', GRANT],
    ]);
    expect(backSections.map((s) => isFoundBy(s, 'competing interests'))).toEqual([true, false]);
    expect(backSections.map((s) => isFoundBy(s, 'funding sources'))).toEqual([true, true]);
  });

  it('reads a funding statement at any depth, and its run-in heading (PMC10950263)', () => {
    expect(
      backOf({ meta: `<support-group>${funding(`Funding: ${GRANT}`)}</support-group>` }),
    ).toEqual([['Funding', GRANT]]);
    expect(backOf({ meta: funding('', ' ') })).toEqual([]);
    // Structured grants without a sentence are data, not a statement.
    expect(
      backOf({
        meta: '<funding-group><award-group><award-id>1</award-id></award-group></funding-group>',
      }),
    ).toEqual([]);
  });
});

describe('an <author-notes> with a title of its own (#380)', () => {
  const JAMA =
    '<title>Article Information</title><p><bold>Accepted for Publication:</bold> December 19, 2025.</p>' +
    '<corresp><bold>Corresponding Author:</bold> Michael Bauer, MD.</corresp>' +
    '<p content-type="author-contributions"><bold>Author Contributions:</bold> Dr Sakr had full access to all of the data.</p>' +
    '<p><italic>Concept and design:</italic> Sakr, Bauer.</p>' +
    '<p content-type="COI-statement"><bold>Conflict of Interest Disclosures:</bold> None reported.</p>' +
    '<p><bold>Funding/Support:</bold> This study was funded by DFG.</p>';

  it('is one section, without the correspondence, on every subject in it (PMC12921518)', () => {
    const { backSections = [] } = parse({
      meta: `<author-notes>${JAMA}</author-notes>${funding('This study was funded by DFG.')}`,
    });
    expect(backSections.map((s) => [s.title, s.text])).toEqual([
      [
        'Article Information',
        'Accepted for Publication: December 19, 2025.\n\n' +
          'Author Contributions: Dr Sakr had full access to all of the data.\n\n' +
          'Concept and design: Sakr, Bauer.\n\n' +
          'Conflict of Interest Disclosures: None reported.\n\n' +
          'Funding/Support: This study was funded by DFG.',
      ],
    ]);
    for (const term of ['funding', 'competing interests', 'author contributions'])
      expect(isFoundBy(backSections[0], term), term).toBe(true);
    expect(isFoundBy(backSections[0], 'data availability')).toBe(false);
  });

  it('is found by the headings and by the types of its paragraphs, the correspondence out', () => {
    // PMC12784226 prints the funder's role under no type.
    const { backSections = [] } = parse({
      meta:
        '<author-notes><title>Article Information</title><p>Corresponding Author: Jane Doe, MD.</p>' +
        '<p>Role of the Funder/Sponsor: The funder had no role.</p>' +
        '<p content-type="COI-statement">None reported.</p></author-notes>',
    });
    expect(backSections.map((s) => s.text)).toEqual([
      'Role of the Funder/Sponsor: The funder had no role.\n\nNone reported.',
    ]);
    expect(isFoundBy(backSections[0], 'funding')).toBe(true);
    expect(isFoundBy(backSections[0], 'competing interests')).toBe(true);
    expect(isFoundBy(backSections[0], 'author contributions')).toBe(false);
  });

  it('is read footnote by footnote when it holds only those, and not at all without a statement', () => {
    const titled = (inner: string) => `<author-notes><title>Notes</title>${inner}</author-notes>`;
    expect(
      backOf({ meta: titled(fn('equal', 'Equal contribution.') + fn('COI-statement', 'None.')) }),
    ).toEqual([['Competing Interests', 'None.']]);
    expect(backOf({ meta: titled('<p>Accepted for Publication: May 1.</p>') })).toEqual([]);
  });

  it('reads the paragraphs of an untitled one by their own type or heading', () => {
    expect(
      backOf({
        meta: '<author-notes><p>Accepted May 1.</p><p content-type="COI-statement">None.</p><p>Funding: Grant 1.</p></author-notes>',
      }),
    ).toEqual([
      ['Competing Interests', 'None.'],
      ['Funding', 'Grant 1.'],
    ]);
  });
});

describe('a statement the article also prints (#380)', () => {
  const COI = 'The authors declare no conflict of interest.';
  const sec = (title: string, text: string, inner = '') =>
    `<sec><title>${title}</title><p>${text}</p>${inner}</sec>`;

  it('stays where it is printed, and is found there under another subject (PMC12607642)', () => {
    const { backSections = [] } = parse({
      meta: notes(fn('COI-statement', COI)),
      back: `<ack><title>ACKNOWLEDGMENTS</title><p>We thank the staff.</p><p>The Authors declare no “conflict of interest”.</p></ack>`,
    });
    expect(backSections.map((s) => s.title)).toEqual(['ACKNOWLEDGMENTS']);
    expect(isFoundBy(backSections[0], 'competing interests')).toBe(true);
  });

  it('marks no other section when one on the subject prints it (PMC8581474)', () => {
    const { backSections = [], sections } = parse({
      meta: funding(GRANT),
      body: BODY + sec('Notes on the text', GRANT),
      back: sec('Declarations', 'As follows.', sec('Funding', `${GRANT} No other funds.`)),
    });
    expect(backSections.map((s) => s.title)).toEqual(['Declarations']);
    expect(isFoundBy(backSections[0]?.subsections?.[0], 'funding sources')).toBe(true);
    expect(sections.map((s) => isFoundBy(s, 'funding'))).toEqual([false, false]);
  });

  it('is returned once when the metadata holds it twice, and found by both subjects', () => {
    const { backSections = [] } = parse({
      meta: notes(fn('COI-statement', GRANT)) + funding(GRANT),
    });
    expect(backSections.map((s) => [s.title, s.text])).toEqual([['Competing Interests', GRANT]]);
    expect(isFoundBy(backSections[0], 'competing interests')).toBe(true);
    expect(isFoundBy(backSections[0], 'funding sources')).toBe(true);
  });

  it('counts a short answer as printed only in a section on the same subject', () => {
    const back = sec('Funding', 'None declared.');
    expect(backOf({ meta: notes(fn('COI-statement', 'None declared.')), back })).toEqual([
      ['Funding', 'None declared.'],
      ['Competing Interests', 'None declared.'],
    ]);
    expect(backOf({ meta: funding('None declared'), back })).toEqual([
      ['Funding', 'None declared.'],
    ]);
    // Every statement goes by `Declarations`, and a financial disclosure can be either.
    for (const title of ['Author contributions', 'Ethics statement', 'Data availability'])
      expect(
        backOf({ meta: funding('None declared.'), back: sec(title, 'None declared.') }),
        title,
      ).toHaveLength(2);
  });

  it('tells a statement of five words by its words, and not one of four', () => {
    const titlesWith = (text: string) =>
      backOf({
        meta: funding(text),
        back: sec('Acknowledgments', `We thank the staff. ${text}`),
      }).map(([title]) => title);
    expect(titlesWith('No funding was received.')).toEqual([
      'Acknowledgments',
      'Funding Statement',
    ]);
    expect(titlesWith('There was no external funding.')).toEqual(['Acknowledgments']);
  });

  it('compares whole words, in one section’s own text', () => {
    const kept = ['Funding Statement', 'Nil.'];
    // `Nil.` is inside `juvenile`, and its own section says nothing of the subject.
    expect(backOf({ meta: funding('Nil.'), back: sec('Funding', 'Juvenile mice.') })).toEqual([
      ['Funding', 'Juvenile mice.'],
      kept,
    ]);
    // Half of it in one section and half in the next is not the statement.
    const [first, second] = [GRANT.slice(0, 26), GRANT.slice(26)];
    expect(backOf({ meta: funding(GRANT), back: sec('A', first) + sec('B', second) })).toHaveLength(
      3,
    );
  });

  it('finds a statement whose opening words come twice in a row before it', () => {
    const text = 'The authors declare that the authors declare no interests.';
    const sectionsBeside = (printed: string) =>
      backOf({ meta: funding(text), back: sec('Notes', printed) }).length;
    expect(sectionsBeside(`The authors declare that ${text}`)).toBe(1);
    expect(sectionsBeside('The authors declare that the authors declare that no interests.')).toBe(
      2,
    );
  });

  it('keeps a statement of no words apart from a section of none', () => {
    expect(backOf({ meta: funding('—'), back: sec('Funding', '…') })).toEqual([
      ['Funding', '…'],
      ['Funding Statement', '—'],
    ]);
  });

  it('keeps a statement that only resembles what is printed (PMC10128043, PMC5891004)', () => {
    expect(
      backOf({
        meta:
          notes(fn('COI-statement', COI)) +
          funding('The study was supported by the OHTN and ICES.'),
        back: sec(
          'Acknowledgments',
          'We declare no conflict of interest. This study was supported by the OHTN and ICES.',
        ),
      }).map(([title]) => title),
    ).toEqual(['Acknowledgments', 'Competing Interests', 'Funding Statement']);
  });

  it('keeps the paragraphs that are printed nowhere, and only those', () => {
    const role = 'The funders had no role in study design.';
    expect(backOf({ meta: funding(GRANT, role), back: sec('Funding', GRANT) })).toEqual([
      ['Funding', GRANT],
      ['Funding Statement', role],
    ]);
  });
});

describe('an article with no such statement (#380)', () => {
  it('reads as it did', () => {
    const meta =
      notes(fn('equal', 'These authors contributed equally.'), '<corresp>Someone</corresp>') +
      '<permissions><license><license-p>CC BY.</license-p></license></permissions>';
    const back = '<fn-group><fn fn-type="COI-statement"><p>None.</p></fn></fn-group>';
    expect(parse({ meta, back }).backSections).toEqual(parse({ back }).backSections);
    expect(parse({ meta })).not.toHaveProperty('backSections');
  });

  it('gives a record with no <body> no body section', () => {
    const { backSections, sections } = parse({ body: '', meta: funding(GRANT) });
    expect(sections).toEqual([]);
    expect(backSections?.map((s) => s.title)).toEqual(['Funding Statement']);
  });
});

describe('extractFrontStatements — linear time', () => {
  const fill = (text: string, n: number) => text.repeat(Math.floor(n / text.length));
  const printed: ParsedPmcSection[] = [{ title: 'Results', text: 'Six genes separated them.' }];
  /** Read one footnote whose only paragraph is `text`, as the article parser would hand it over. */
  const read = (type: string, text: string, sections = printed) =>
    extractFrontStatements(
      { 'article-meta': [{ 'author-notes': [{ fn: [], ':@': { '@_fn-type': type } }] }] },
      sections,
      () => [text],
    );

  it.each<[string, string, (n: number) => string]>([
    ['one long word', 'other', (n) => fill('s', n)],
    ['a funding sentence that never ends', 'other', (n) => `This ${fill('w', n)}`],
    ['a funding sentence with a long adverb', 'other', (n) => `This work was ${fill('ly', n)}`],
    ['a funding sentence repeated', 'other', (n) => fill('This work was supported ', n)],
    ['funding for one long name', 'other', (n) => `Funding for ${fill('a-', n)}`],
    ['colons throughout', 'COI-statement', (n) => fill('ab: ', n)],
    ['a heading and a run of spaces', 'COI-statement', (n) => `Funding:${fill(' ', n)}x`],
    ['equal contribution repeated', 'con', (n) => `${fill('contributed equally ', n)}; x`],
    ['the word contribut repeated', 'con', (n) => fill('contribut', n)],
    ['initials throughout', 'con', (n) => `${fill('A.B. ', n)}contributed equally`],
    ['stops throughout', 'con', (n) => `equal contribution ${fill('. ', n)}`],
    ['one long line ending in a break', 'COI-statement', (n) => `${fill('§1 x', n)}\ny`],
    ['line breaks throughout', 'COI-statement', (n) => fill('  \r\n', n)],
  ])(
    'scales linearly from 5k to 320k characters: %s',
    (_label, type, build) => {
      const base = build(5_000);
      const baselines: number[] = [];
      let largest = 0;
      for (let n = 5_000; n <= 320_000; n *= 2) {
        const value = build(n);
        baselines.push(cpuMsPerCall(5_000, () => read(type, base)));
        largest = cpuMsPerCall(n, () => read(type, value));
        expect(largest).toBeLessThan(1_000);
      }
      expect(largest / Math.max(...baselines, 0.0005)).toBeLessThan(256);
    },
    0,
  );

  it('compares a statement with a printed section in linear time', () => {
    const build = (n: number) => ({
      section: [{ title: 'Notes', text: fill('a ', n) }],
      statement: `${fill('a ', n / 4)}b ${fill('a ', n / 4)}`,
    });
    const base = build(5_000);
    const baselines: number[] = [];
    let largest = 0;
    for (let n = 5_000; n <= 320_000; n *= 2) {
      const value = build(n);
      baselines.push(
        cpuMsPerCall(5_000, () => read('COI-statement', base.statement, base.section)),
      );
      largest = cpuMsPerCall(n, () => read('COI-statement', value.statement, value.section));
      expect(largest).toBeLessThan(1_000);
    }
    expect(largest / Math.max(...baselines, 0.0005)).toBeLessThan(256);
  }, 0);
});
