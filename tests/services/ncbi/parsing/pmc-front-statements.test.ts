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
    'These studies were supported by the NIH.',
    'This work was supported and funded by a SFARI Consortium Grant.',
    'This work was supported, in part, by the NIH.',
    'Research in this publication was supported by the NIH.',
    'K.M. was supported by Grants-in-Aid for Scientific Research.',
    'MRI data were acquired at York. This work was supported by the York–Maastricht Partnership.',
    'This research received no external funding.',
    'No funding was received for this study.',
  ])('reads an untyped note as funding: %j', (text) => {
    expect(backOf({ meta: notes(fn('other', text)) })).toEqual([['Funding Statement', text]]);
  });

  it.each([
    // PMC9121914, PMC6825958, PMC9536853, PMC13287982, PMC13872231 and PMC12805582.
    'The authors declare no competing financial interests.',
    'The author reports no competing financial interests.',
    'The authors declare no competing finanlcial interests.',
    'No competing interests were disclosed.',
    'FE and MP are affiliated with Shiraz University, which funded it. No other competing interests were declared.',
    'The authors report no relevant disclosures. Go to Neurology.org/N for full disclosures.',
    'The authors declare that they have no conflict of interests.',
    'The author(s) declared no potential conflicts of interest with respect to the research.',
    'There are no conflicts of interest.',
    'None of the authors has a proprietary or financial interest in any product mentioned.',
    'The authors have nothing to disclose.',
    'The other authors report no conflicts.',
    'No benefits in any form have been received from a commercial party related to this article.',
    'All authors declare that this research was conducted in the absence of any commercial or financial relationships that could be constructed as a potential conflict of interest.',
    'Statement on conflicting interests: none.',
    // The rest of a disclosure can come before the denial or after it (PMC7598908, PMC7643771).
    'R.F.T. has consulted for Quinn Emanuel on unrelated topics. All other authors declare no competing financial interests.',
    'The authors declare no competing financial interests. N.J.I. and S.M.C. are employees of Cognition Therapeutics, Inc.',
    // Disclosures with no denial: PMC13803462, PMC13629154, PMC4606159 and PMC9536854.
    'S.C.C. serves as a consultant for Alevian, BrainQ, Helius, and Simcere.',
    'L.M.M. is an inventor on intellectual property related to chirped speech.',
    'M.W., T.W., and K.S.-L. were full-time employees of Genentech at the time the research was conducted.',
    'T.Z. and R.E. are employees of Boston Scientific Corporation. J.E.G. received royalty payments.',
    'Dr. Jane Smith and Dr. Li Wu have received consulting fees from Pfizer.',
    'DAT is a shareholder and scientific cofounder of Mestag Therapeutics.',
    'A.B. holds equity in Illumina.',
    // PMC4370004, PMC8920124, PMC13895951 and PMC13178997.
    'C.C. has received travel grant from Servier and speaking honoraria from AstraZeneca.',
    'RGP has participated in advisory boards from Sanofi.',
    'All authors have declared that they have no financial relationships with any organization.',
    'Los autores han enviado la declaración de conflictos potenciales de interés, y no fue reportado alguno.',
    'All authors are employees of Hugel, Inc., the manufacturer of the toxin.',
    // PMC13833438, PMC13541277, PMC13160389, PMC13477194, PMC11892386 and PMC13538219.
    'Los autores declaran no tener conflicto de intereses.',
    'Conflicto de intereses: Ninguno.',
    'Os autores não têm nenhum conflito de interesse a declarar.',
    'Les auteurs ne déclarent aucun conflit d’intérêts.',
    "Les auteurs déclarent ne pas avoir de liens d'intérêts.",
    'Der Autor gibt an, dass kein Interessenkonflikt besteht.',
  ])('reads an untyped note as a competing-interest statement: %j (#395)', (text) => {
    // As `other` in PMC's deposit, and with no type in Europe PMC's copy.
    for (const type of ['other', '']) {
      const { backSections = [] } = parse({ meta: notes(fn(type, text)) });
      expect(backSections.map((s) => [s.title, s.text])).toEqual([['Competing Interests', text]]);
      expect(isFoundBy(backSections[0], 'conflict of interest')).toBe(true);
      expect(isFoundBy(backSections[0], 'funding')).toBe(false);
    }
  });

  it.each([
    // PMC13718379, PMC13592802 and PMC13737997.
    'We thank Mr. Yoshikuni Itoh for his invaluable assistance in conducting this experiment.',
    'We acknowledge support from the Department of Anesthesia.',
    'I thank Zhiyong Dong for the insightful discussions.',
    'The authors would like to thank Dr. Park for support by phone.',
    'The authors gratefully acknowledge the commitment of participants.',
    'We are grateful to all who read this paper in an early version, support: none.',
  ])('reads an untyped note as acknowledgments: %j (#399)', (text) => {
    const { backSections = [] } = parse({ meta: notes(fn('other', text)) });
    expect(backSections.map((s) => [s.title, s.text])).toEqual([['Acknowledgments', text]]);
    expect(isFoundBy(backSections[0], 'acknowledgements')).toBe(true);
    expect(isFoundBy(backSections[0], 'funding')).toBe(false);
  });

  it.each([
    ['', 'The hypothesis is supported in most models.'],
    ['', 'Dr. Doe left in May and was supported by a fellowship until then.'],
    ['', 'This paper contains supplemental material available at: doi.'],
    // Short answers that do not say to which question.
    ['', 'None declared.'],
    ['', 'None.'],
    ['', 'Not applicable.'],
    // Where to find the statement, not the statement (PMC13754286 prints the first).
    [
      '',
      'Sponsorships or competing interests that may be relevant to content are disclosed at the end of this article.',
    ],
    ['', 'Disclosure forms provided by the authors are available with the online version.'],
    ['', 'Funding information and disclosures are provided at the end of the article.'],
    ['', 'The journal has a conflict of interest policy, printed on its site.'],
    // Data, addresses, authorship and journal notes that use its words.
    [
      '',
      'Data are shared with qualified researchers upon request, ensuring there is no conflict of interest.',
    ],
    ['', 'J.H.B.’s present address: Sanofi, Cambridge, Massachusetts 01241.'],
    ['', 'P.J.K. is now an employee of Sanofi, Cambridge, Massachusetts.'],
    ['', 'J.D. is an employee of the U.S. Government and prepared this work in that role.'],
    ['', 'R.N.T. and D.P. contributed equally to this work and share first authorship.'],
    ['', 'Dr. Lee is a consultant in neurology at St. James’s Hospital.'],
    ['', 'This article is part of the Special Issue on Conflict of Interest in Medicine.'],
    ['', 'The author responsible for distribution of materials is A. Sage.'],
    ['', 'Patients were involved in patient advisory boards.'],
    ['', 'We acknowledge that A.B. and C.D. contributed equally.'],
    ['equal', 'The authors acknowledge equal contribution of A.B. and C.D.'],
    ['', 'Group members are listed in the Acknowledgments.'],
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

  it.each([
    // PMC13022518, PMC13628638 and PMC13192391: thanks, then the only word on funding.
    [
      'Acknowledgments and Funding',
      'We thank Frances Crabbe for supporting with data collection. This work was supported by the Wellcome Trust.',
      ['acknowledgements', 'funding'],
    ],
    [
      'Acknowledgments and Funding',
      'This study was funded by NIH-R01-DC010813. We thank Paul W. Mitchell for assistance.',
      ['acknowledgements', 'funding'],
    ],
    [
      'Acknowledgments and Funding',
      'We thank Dr. Lacaille for comments. S.C. was supported by an NIMH award.',
      ['acknowledgements', 'funding'],
    ],
    // Thanks to the funder: PMC13326863 and PMC13628638.
    [
      'Acknowledgments and Funding',
      'We are grateful for the financial assistance provided by a Wellcome PhD Studentship.',
      ['acknowledgements', 'funding'],
    ],
    [
      'Acknowledgments and Funding',
      'We thank the following funding sources. The NIH paid for the mice.',
      ['acknowledgements', 'funding'],
    ],
    // PMC13868980 prints the first; PMC13277505 opens with the interest.
    [
      'Funding and Competing Interests',
      'The authors have no funding and conflicts of interest to declare.',
      ['funding', 'competing interests'],
    ],
    [
      'Funding and Competing Interests',
      'This work was supported by the NIH. The authors declare no competing interests.',
      ['funding', 'competing interests'],
    ],
    [
      'Funding and Competing Interests',
      'N.W.O. has an equity interest in Nanovision. These studies were supported by a grant from NIH.',
      ['funding', 'competing interests'],
    ],
    [
      'Acknowledgments and Competing Interests',
      'We thank the participants. The authors declare no competing financial interests.',
      ['acknowledgements', 'competing interests'],
    ],
    [
      'Acknowledgments, Funding, and Competing Interests',
      'We thank A. Lee. Supported by the NIH. The authors have nothing to disclose.',
      ['acknowledgements', 'funding', 'competing interests'],
    ],
  ])('returns a paragraph on several subjects once, as %j: %j', (title, text, terms) => {
    const { backSections = [] } = parse({ meta: notes(fn('other', text)) });
    expect(backSections.map((s) => [s.title, s.text])).toEqual([[title, text]]);
    const all = ['acknowledgements', 'funding', 'competing interests', 'author contributions'];
    expect(all.filter((term) => isFoundBy(backSections[0], term))).toEqual(terms);
  });

  it('lets a type or a heading decide before the words do', () => {
    const both = 'This work was supported by the NIH. We thank A. Lee.';
    expect(backOf({ meta: notes(fn('supported-by', both)) })).toEqual([
      ['Funding Statement', both],
    ]);
    const consent = 'The patient consented. No conflict of interest was disclosed.';
    expect(backOf({ meta: notes(fn('competing-interests', `Ethics: ${consent}`)) })).toEqual([
      ['Ethics', consent],
    ]);
  });

  it('opens a statement at each paragraph of an untyped note that is on something else', () => {
    const [grant, none, thanks] = [
      'Supported by the NIH.',
      'The authors have nothing to disclose.',
      'We thank A. Lee.',
    ];
    expect(
      backOf({ meta: notes(fn('', 'Author contributions: A.B. wrote.', none, grant, thanks)) }),
    ).toEqual([
      ['Author contributions', 'A.B. wrote.'],
      ['Competing Interests', none],
      ['Funding Statement', grant],
      ['Acknowledgments', thanks],
    ]);
  });

  it('keeps a paragraph under a heading that names its subject (PMC13725277)', () => {
    const none =
      'MB has filed patents. All other authors have no conflicts of interest to disclose.';
    expect(backOf({ meta: notes(fn('', 'Disclosures', none)) })).toEqual([['Disclosures', none]]);
    // One that names more than the paragraph is on still holds it.
    expect(
      backOf({ meta: notes(fn('', 'Conflict of interest and funding', none, 'Supported by X.')) }),
    ).toEqual([['Conflict of interest and funding', `${none}\n\nSupported by X.`]]);
  });

  it.each(['COI-statement', 'conflict', 'other', ''])(
    'takes the subject from the type or the words under a heading that names none: %j (#395)',
    (type) => {
      const text = 'The authors declare no conflict of interest.';
      for (const heading of ['Declaration', 'Declarations', 'Statements and Declarations']) {
        const { backSections = [] } = parse({ meta: notes(fn(type, `${heading}: ${text}`)) });
        expect(backSections.map((s) => [s.title, s.text])).toEqual([[heading, text]]);
        expect(isFoundBy(backSections[0], 'competing interests')).toBe(true);
        expect(isFoundBy(backSections[0], 'funding')).toBe(false);
      }
    },
  );

  it('takes a heading that names no subject in a paragraph of its own', () => {
    const text = 'All authors approved the text.';
    expect(backOf({ meta: notes(fn('COI-statement', 'Declaration', text)) })).toEqual([
      ['Declaration', text],
    ]);
    // With neither a type nor words that say it, what the note is on is unknown.
    expect(backOf({ meta: notes(fn('', `Declaration: ${text}`)) })).toEqual([]);
    // A heading on something else still closes the statement, whatever the type.
    expect(
      backOf({ meta: notes(fn('COI-statement', 'Abbreviations: BW, body weight.', text)) }),
    ).toEqual([['Competing Interests', text]]);
  });

  it('reads acknowledgments by their heading, apart from the statement before them', () => {
    expect(
      backOf({ meta: notes(fn('COI-statement', NONE_EXIST, 'Acknowledgements: We thank Li.')) }),
    ).toEqual([
      ['Competing Interests', NONE_EXIST],
      ['Acknowledgements', 'We thank Li.'],
    ]);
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

  it('is found by what its paragraphs say under no type or listed heading (#395, #399)', () => {
    // PMC13839396 prints its acknowledgments so.
    const { backSections = [] } = parse({
      meta:
        '<author-notes><title>Article Information</title>' +
        '<p>Additional Contributions: We thank the American College of Surgeons.</p>' +
        '<p>The authors have nothing to disclose.</p></author-notes>',
    });
    expect(backSections.map((s) => s.title)).toEqual(['Article Information']);
    expect(isFoundBy(backSections[0], 'acknowledgements')).toBe(true);
    expect(isFoundBy(backSections[0], 'competing interests')).toBe(true);
    expect(isFoundBy(backSections[0], 'funding')).toBe(false);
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

  it('is returned once when nothing but its words says what it is (#395)', () => {
    const { backSections = [] } = parse({
      meta: notes(fn('other', COI)),
      back: `<fn-group><fn><p>${COI}</p></fn></fn-group>`,
    });
    expect(backSections.map((s) => s.title)).toEqual(['Footnotes']);
    expect(isFoundBy(backSections[0], 'competing interests')).toBe(true);
  });

  it('is found by each of its subjects in the section that prints it, whichever that is on', () => {
    const text = 'We thank the staff. This work was supported by the Wellcome Trust, grant 1.';
    const { backSections = [] } = parse({
      meta: notes(fn('other', text)),
      back: `<ack><p>${text}</p></ack>`,
    });
    expect(backSections.map((s) => s.title)).toEqual(['Acknowledgments']);
    for (const term of ['acknowledgements', 'funding'])
      expect(isFoundBy(backSections[0], term), term).toBe(true);
    expect(isFoundBy(backSections[0], 'competing interests')).toBe(false);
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
        back: sec('Notes', `Accepted May 1. ${text}`),
      }).map(([title]) => title);
    expect(titlesWith('No funding was received.')).toEqual(['Notes', 'Funding Statement']);
    expect(titlesWith('There was no external funding.')).toEqual(['Notes']);
  });

  it('counts a short one as printed in acknowledgments that say who funded the work', () => {
    const text = 'No funding was received.';
    const { backSections = [] } = parse({
      meta: funding(text),
      back: sec('Acknowledgments', `We thank the staff. ${text}`),
    });
    expect(backSections.map((s) => s.title)).toEqual(['Acknowledgments']);
    expect(isFoundBy(backSections[0], 'funding')).toBe(true);
    expect(isFoundBy(backSections[0], 'acknowledgments')).toBe(true);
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
    ['no funding for one long name', 'other', (n) => `No ${fill('w', n)}`],
    ['no funding repeated', 'other', (n) => fill('. No ', n)],
    ['thanks after a long run of words', 'other', (n) => `We ${fill('very ', n)}thank`],
    ['the word we repeated', 'other', (n) => fill('. We ', n)],
    ['thanks for a long list of words', 'other', (n) => `We thank ${fill('the ', n)}funders`],
    ['titled names joined by commas', 'other', (n) => `${fill('Dr. LEE, ', n)}x`],
    ['the word competing repeated', 'other', (n) => fill('competing ', n)],
    ['competing before one long word', 'other', (n) => `competing ${fill('w', n)}`],
    ['conflict joined by hyphens', 'other', (n) => fill('conflict-', n)],
    ['conflict and slashes', 'other', (n) => `conflict ${fill('a/', n)}`],
    ['conflicto repeated', 'other', (n) => fill('conflicto de ', n)],
    ['the word no repeated', 'other', (n) => fill('no ', n)],
    ['nothing repeated', 'other', (n) => fill('nothing to ', n)],
    ['interests in every sentence', 'other', (n) => fill('Conflict of interest. ', n)],
    ['initials joined by commas', 'other', (n) => `${fill('A.B., ', n)}x`],
    ['initials with no stop', 'other', (n) => fill('AB', n)],
    ['names joined by spaces', 'other', (n) => fill('Li Wu ', n)],
    ['an employee of many adjectives', 'other', (n) => `A.B. is ${fill('a ', n)}employee of X`],
    ['a sentence stop repeated', 'other', (n) => fill('. ', n)],
    ['colons throughout', 'COI-statement', (n) => fill('ab: ', n)],
    ['colons throughout, untyped', 'other', (n) => fill('ab: ', n)],
    ['one long line ending in a break, untyped', 'other', (n) => `${fill('§1 x', n)}\ny`],
    ['line breaks throughout, untyped', 'other', (n) => fill('  \r\n', n)],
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
