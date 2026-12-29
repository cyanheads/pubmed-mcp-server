/**
 * @fileoverview Tests for PMC JATS XML article parser. Fixtures reflect the
 * shape produced by fast-xml-parser in `preserveOrder: true` mode (see
 * `pmc-xml-helpers.ts`).
 * @module tests/services/ncbi/parsing/pmc-article-parser.test
 */

import { XMLParser } from 'fast-xml-parser';
import { describe, expect, it } from 'vitest';
import { ORDERED_XML_PARSER_OPTIONS } from '@/services/ncbi/parsing/ordered-xml-parser-options.js';
import {
  extractJatsAuthors,
  extractPmcAssets,
  extractPmcTables,
  extractReferences,
  MAX_TABLE_COLUMNS,
  extractBodySections as readBodySections,
  parsePmcArticle as readPmcArticle,
} from '@/services/ncbi/parsing/pmc-article-parser.js';
import type { JatsNode } from '@/services/ncbi/parsing/pmc-xml-helpers.js';
import { subjectKey } from '@/services/ncbi/parsing/section-subjects.js';
import type { ParsedPmcSection } from '@/services/ncbi/types.js';

/**
 * The titles a back-matter element goes by when it carries none of its own, beside
 * `Acknowledgments`, which says what the section is about as a heading does.
 */
const ELEMENT_TITLES = ['Appendix', 'Biography', 'Footnotes', 'Glossary', 'Notes'];

/**
 * Leave out what a section is about where a heading is there to say it,
 * in place, so a section stays the object a table or asset names. The tests below
 * read a headed section by its title, label and text; `the subject a heading names
 * (#379)` covers the rest on the parser's own output.
 */
function withoutHeadingSubjects(sections: ParsedPmcSection[] = []): ParsedPmcSection[] {
  for (const section of sections) {
    if (section.title && !ELEMENT_TITLES.includes(section.title)) delete section.subjects;
    withoutHeadingSubjects(section.subsections);
  }
  return sections;
}

const extractBodySections = (...args: Parameters<typeof readBodySections>) =>
  withoutHeadingSubjects(readBodySections(...args));

const parsePmcArticle = (node: JatsNode) => {
  const article = readPmcArticle(node);
  withoutHeadingSubjects(article.sections);
  withoutHeadingSubjects(article.backSections);
  return article;
};

/** Build a text node. */
const t = (text: string): JatsNode => ({ '#text': text });
/** Build an element node with the given tag and children. */
const el = (tag: string, children: JatsNode[], attrs?: Record<string, string>): JatsNode =>
  attrs ? { [tag]: children, ':@': attrs } : { [tag]: children };

/**
 * The LaTeX document publishers deposit as a `<tex-math>` body, reproducing the
 * preamble, the tab indentation and the `\begin{document}` wrapper of a real
 * Springer/Nature deposit. Every `<tex-math>` in PMC12855809 carries this shape.
 */
const texDocument = (expression: string): string =>
  '\\documentclass[12pt]{minimal}\n\t\t\t\t\\usepackage{amsmath}\n\t\t\t\t' +
  '\\usepackage{upgreek}\n\t\t\t\t\\setlength{\\oddsidemargin}{-69pt}\n\t\t\t\t' +
  `\\begin{document}${expression}\\end{document}`;

/** `<tex-math>` carrying the full LaTeX document wrapper around `expression`. */
const texMath = (expression: string): JatsNode => el('tex-math', [t(texDocument(expression))]);

describe('extractJatsAuthors', () => {
  it('returns empty for undefined', () => {
    expect(extractJatsAuthors(undefined)).toEqual([]);
  });

  it('extracts named authors', () => {
    const group = el('contrib-group', [
      el('contrib', [el('name', [el('surname', [t('Smith')]), el('given-names', [t('John')])])], {
        '@_contrib-type': 'author',
      }),
      el('contrib', [el('name', [el('surname', [t('Doe')]), el('given-names', [t('Jane')])])], {
        '@_contrib-type': 'author',
      }),
    ]);
    const authors = extractJatsAuthors(group);
    expect(authors).toHaveLength(2);
    expect(authors[0]).toEqual({ lastName: 'Smith', givenNames: 'John' });
  });

  it('extracts collective/group authors', () => {
    const group = el('contrib-group', [
      el('contrib', [el('collab', [t('COVID-19 Study Group')])], { '@_contrib-type': 'author' }),
    ]);
    const authors = extractJatsAuthors(group);
    expect(authors).toHaveLength(1);
    expect(authors[0]?.collectiveName).toBe('COVID-19 Study Group');
  });

  it('skips non-author contributors', () => {
    const group = el('contrib-group', [
      el('contrib', [el('name', [el('surname', [t('Editor')]), el('given-names', [t('A')])])], {
        '@_contrib-type': 'editor',
      }),
      el('contrib', [el('name', [el('surname', [t('Author')]), el('given-names', [t('B')])])], {
        '@_contrib-type': 'author',
      }),
    ]);
    const authors = extractJatsAuthors(group);
    expect(authors).toHaveLength(1);
    expect(authors[0]?.lastName).toBe('Author');
  });

  it('accepts author contributors without contrib-type and skips empty collab names', () => {
    const group = el('contrib-group', [
      el('contrib', [el('collab', [t('   ')])], { '@_contrib-type': 'author' }),
      el('contrib', [el('name', [el('surname', [t('Untyped')])])]),
    ]);

    expect(extractJatsAuthors(group)).toEqual([{ lastName: 'Untyped' }]);
  });
});

describe('extractBodySections', () => {
  it('returns empty for undefined', () => {
    expect(extractBodySections(undefined)).toEqual([]);
  });

  it('extracts paragraphs from body without sections', () => {
    const body = el('body', [el('p', [t('Direct paragraph text.')])]);
    const sections = extractBodySections(body);
    expect(sections).toHaveLength(1);
    expect(sections[0]?.text).toBe('Direct paragraph text.');
  });

  it('extracts titled sections', () => {
    const body = el('body', [
      el('sec', [el('title', [t('Introduction')]), el('p', [t('Intro text.')])]),
      el('sec', [el('title', [t('Methods')]), el('p', [t('Methods text.')])]),
    ]);
    const sections = extractBodySections(body);
    expect(sections).toHaveLength(2);
    expect(sections[0]?.title).toBe('Introduction');
    expect(sections[0]?.text).toBe('Intro text.');
  });

  it('handles nested subsections', () => {
    const body = el('body', [
      el('sec', [
        el('title', [t('Results')]),
        el('p', [t('Overview.')]),
        el('sec', [el('title', [t('Subresult')]), el('p', [t('Detail.')])]),
      ]),
    ]);
    const sections = extractBodySections(body);
    expect(sections[0]?.subsections).toHaveLength(1);
    expect(sections[0]?.subsections?.[0]?.title).toBe('Subresult');
  });

  it('recurses through three or more levels of nested sections (issue #112)', () => {
    // PMC9575052's shape: body/sec[RESULTS]/sec[Case reports]/sec[Patient N],
    // extended one level further to pin that the parser has no depth cap.
    const body = el('body', [
      el('sec', [
        el('title', [t('RESULTS')]),
        el('p', [t('Results overview.')]),
        el('sec', [
          el('title', [t('Case reports of surgical patients')]),
          el('sec', [el('title', [t('Patient 4')]), el('p', [t('Patient 4 narrative.')])]),
          el('sec', [
            el('title', [t('Patient 11')]),
            el('p', [t('Patient 11 narrative.')]),
            el('sec', [el('title', [t('Follow-up')]), el('p', [t('Follow-up narrative.')])]),
          ]),
        ]),
      ]),
    ]);

    const sections = extractBodySections(body);
    const caseReports = sections[0]?.subsections?.[0];
    expect(caseReports?.title).toBe('Case reports of surgical patients');
    expect(caseReports?.text).toBe('');
    expect(caseReports?.subsections?.map((s) => s.title)).toEqual(['Patient 4', 'Patient 11']);
    expect(caseReports?.subsections?.[1]?.subsections?.[0]).toEqual({
      title: 'Follow-up',
      text: 'Follow-up narrative.',
    });
  });

  it('flushes direct paragraphs before and after structured sections', () => {
    const body = el('body', [
      el('p', [t('Opening paragraph.')]),
      el('p', [t('Second opening paragraph.')]),
      el('sec', [el('title', [t('Methods')]), el('p', [t('Methods text.')])]),
      el('p', [t('Trailing paragraph.')]),
    ]);

    const sections = extractBodySections(body);
    expect(sections).toEqual([
      { text: 'Opening paragraph.\n\nSecond opening paragraph.' },
      { title: 'Methods', text: 'Methods text.' },
      { text: 'Trailing paragraph.' },
    ]);
  });

  it('omits empty sections', () => {
    const body = el('body', [
      el('sec', [el('title', [t('Empty')])]),
      el('sec', [el('title', [t('Populated')]), el('p', [t('Text.')])]),
    ]);

    expect(extractBodySections(body)).toEqual([{ title: 'Populated', text: 'Text.' }]);
  });

  it('lifts a table-wrap nested inside a <p> out of the paragraph text (regression #111)', () => {
    // PMC6913007's shape: the whole table — label, caption, every cell — sits
    // inside the paragraph, so textContent() concatenated the grid into the
    // prose and merged adjacent numbers into values that never existed.
    const body = el('body', [
      el('sec', [
        el('title', [t('Benchmarking')]),
        el('p', [
          t('…used as the ground-truth annotation for benchmarking. '),
          el('table-wrap', [
            el('label', [t('Table 1')]),
            el('caption', [el('p', [t('TE content in the rice genome')])]),
            el('table', [
              el('tbody', [
                el('tr', [
                  el('td', [t('LTR')]),
                  el('td', [t('14.44')]),
                  el('td', [t('9.11')]),
                  el('td', [t('23.54')]),
                ]),
              ]),
            ]),
          ]),
        ]),
      ]),
    ]);

    const text = extractBodySections(body)[0]?.text ?? '';
    expect(text).toBe('…used as the ground-truth annotation for benchmarking.');
    expect(text).not.toContain('14.449.1123.54');
    expect(text).not.toContain('Table 1');
  });

  it('keeps a section whose only paragraph wrapped a table as a heading-only entry (regression #111)', () => {
    // PMC13088883 "Appendix A – Good Agricultural Practice": the section's one
    // <p> holds nothing but the <table-wrap>, so lifting the table emptied the
    // paragraph and the empty-section rule then discarded the heading with it.
    const body = el('body', [
      el('sec', [
        el('title', [t('Appendix A – Good Agricultural Practice')]),
        el('p', [
          el('table-wrap', [
            el('label', [t('Table A.1')]),
            el('table', [el('tbody', [el('tr', [el('td', [t('Coffee beans')])])])]),
          ]),
        ]),
      ]),
      el('sec', [el('title', [t('Populated')]), el('p', [t('Text.')])]),
    ]);

    expect(extractBodySections(body)).toEqual([
      { title: 'Appendix A – Good Agricultural Practice', text: '' },
      { title: 'Populated', text: 'Text.' },
    ]);
  });

  it('keeps a section whose only child is a table-wrap as a heading-only entry (regression #111)', () => {
    const body = el('body', [
      el('sec', [
        el('title', [t('Appendix B – Used compound codes')]),
        el('table-wrap', [el('table', [el('tbody', [el('tr', [el('td', [t('code')])])])])]),
      ]),
    ]);

    expect(extractBodySections(body)).toEqual([
      { title: 'Appendix B – Used compound codes', text: '' },
    ]);
  });

  it('still drops a section that only wraps a ref-list (regression #116)', () => {
    // The counterpart to the two cases above: nothing was lifted out of this
    // section, so it never had readable prose and must not survive as an empty
    // "References" heading.
    const body = el('body', [
      el('sec', [
        el('title', [t('References')]),
        el('sec', [el('ref-list', [el('ref', [el('mixed-citation', [t('Alpha 2020.')])])])]),
      ]),
      el('sec', [el('title', [t('Introduction')]), el('p', [t('Intro text.')])]),
    ]);

    expect(extractBodySections(body)).toEqual([{ title: 'Introduction', text: 'Intro text.' }]);
  });

  it('renders a def-list as one entry per def-item, its title lifted onto an untitled <sec> (#130, #169)', () => {
    // PMC12696417's ABBREVIATIONS: a <def-list> is the untitled <sec>'s only
    // child, so reading <p> and <sec> alone dropped the section outright. The
    // list's title is the section's title, the way a body-level list's is.
    const defList = el('def-list', [
      el('title', [t('ABBREVIATIONS')]),
      el('def-item', [el('term', [t('ANOVA')]), el('def', [el('p', [t('analysis of variance')])])]),
      el('def-item', [el('term', [t('SNP')]), el('def', [el('p', [t('single nucleotide')])])]),
    ]);

    expect(extractBodySections(el('body', [el('sec', [defList])]))).toEqual([
      {
        title: 'ABBREVIATIONS',
        text: '- ANOVA — analysis of variance\n- SNP — single nucleotide',
      },
    ]);
    // Under a titled <sec> the list keeps its title as a line of its own.
    expect(
      extractBodySections(el('body', [el('sec', [el('title', [t('Glossary')]), defList])])),
    ).toEqual([
      {
        title: 'Glossary',
        text: 'ABBREVIATIONS\n- ANOVA — analysis of variance\n- SNP — single nucleotide',
      },
    ]);
  });

  it('renders each list type with its own item marker (#130)', () => {
    const body = el('body', [
      el('sec', [
        el('title', [t('Findings')]),
        el('list', [el('list-item', [el('p', [t('Bulleted.')])])], { '@_list-type': 'bullet' }),
        el(
          'list',
          [el('list-item', [el('p', [t('First.')])]), el('list-item', [el('p', [t('Second.')])])],
          { '@_list-type': 'order' },
        ),
        el('list', [el('list-item', [el('p', [t('Bare.')])])], { '@_list-type': 'simple' }),
        el('list', [el('list-item', [el('p', [t('Untyped.')])])]),
      ]),
    ]);

    expect(extractBodySections(body)[0]?.text).toBe(
      '- Bulleted.\n\n1. First.\n2. Second.\n\nBare.\n\n- Untyped.',
    );
  });

  it('renders a list title above its items and drops an empty list (#130)', () => {
    const body = el('body', [
      el('sec', [
        el('title', [t('Findings')]),
        el('p', [t('Prose.')]),
        el('list', [el('title', [t('Key points')]), el('list-item', [el('p', [t('Point.')])])], {
          '@_list-type': 'bullet',
        }),
        el('list', [], { '@_list-type': 'bullet' }),
      ]),
    ]);

    expect(extractBodySections(body)[0]?.text).toBe('Prose.\n\nKey points\n- Point.');
  });

  it('indents a list or def-list nested inside a list-item two spaces per level (#130)', () => {
    // list-item's JATS content model is (label?, title?, (p | def-list | list)+).
    const body = el('body', [
      el('sec', [
        el('title', [t('Protocol')]),
        el(
          'list',
          [
            el('list-item', [
              el('p', [t('Outer step.')]),
              el(
                'list',
                [
                  el('list-item', [
                    el('p', [t('Inner step.')]),
                    el('list', [el('list-item', [el('p', [t('Deepest step.')])])], {
                      '@_list-type': 'bullet',
                    }),
                  ]),
                ],
                { '@_list-type': 'bullet' },
              ),
              el('def-list', [
                el('def-item', [el('term', [t('CV')]), el('def', [el('p', [t('coefficient')])])]),
              ]),
            ]),
          ],
          { '@_list-type': 'bullet' },
        ),
      ]),
    ]);

    expect(extractBodySections(body)[0]?.text).toBe(
      '- Outer step.\n  - Inner step.\n    - Deepest step.\n  - CV — coefficient',
    );
  });

  it('quotes every disp-quote line and trails its attribution (#130)', () => {
    // No record in the 68-record validation draw carried a <disp-quote>, so this
    // is pinned against a fixture built from the JATS content model.
    const body = el('body', [
      el('sec', [
        el('title', [t('Discussion')]),
        el('disp-quote', [
          el('p', [t('First quoted paragraph.')]),
          el('p', [t('Second quoted paragraph.')]),
          el('attrib', [t('Carson, 1962')]),
        ]),
      ]),
    ]);

    expect(extractBodySections(body)[0]?.text).toBe(
      '> First quoted paragraph.\n> Second quoted paragraph.\n> — Carson, 1962',
    );
  });

  it('flattens a boxed-text sec subtree with each heading on its own line (#130)', () => {
    // PMC11726426's shape — the <boxed-text>'s only children are <sec>s, so
    // rendering it as a caption plus paragraphs would drop the nested headings.
    // PMC13528390 nests a bullet <list> in the same position.
    const body = el('body', [
      el('sec', [
        el('title', [t('Introduction')]),
        el('p', [t('Opening prose.')]),
        el('boxed-text', [
          el('sec', [el('title', [t('Core Ideas')]), el('p', [t('Boxed prose.')])]),
          el('sec', [
            el('title', [t('Implications')]),
            el('list', [el('list-item', [el('p', [t('Testing can guide dosing.')])])], {
              '@_list-type': 'bullet',
            }),
          ]),
        ]),
      ]),
    ]);

    // Delimited from the prose around it, with no label or title to name it by (#210).
    expect(extractBodySections(body)[0]?.text).toBe(
      'Opening prose.\n\n[Box]\n\nCore Ideas\nBoxed prose.\n\nImplications\n- Testing can guide dosing.\n\n[End of box]',
    );
  });

  it('returns a preformat-only body as one section, line breaks intact (#130)', () => {
    // PMC9663051 / PMC9663116 / PMC5420876: the whole <body> is one
    // <preformat preformat-type="pmc-ocr-text"> carrying the entire article, so
    // the walk returned sections: [] and the tool layer reported no body at all.
    const body = el('body', [
      el('preformat', [t('\n\t\t\tCME  Infectious diseases - 1\nMalaria: treatment\n\t\t')], {
        '@_preformat-type': 'pmc-ocr-text',
      }),
    ]);

    const sections = extractBodySections(body);
    expect(sections).toHaveLength(1);
    expect(sections[0]?.text).toBe('```\nCME  Infectious diseases - 1\nMalaria: treatment\n```');
    // The double space between "CME" and "Infectious" is OCR column spacing that
    // textContent()'s whitespace collapse would have destroyed.
    expect(sections[0]?.text).toContain('CME  Infectious');
  });

  it('fences a preformat one backtick past its longest backtick run, so no content line closes it (#255)', () => {
    const fenced = (content: string) =>
      extractBodySections(el('body', [el('preformat', [t(content)])]))[0]?.text;

    expect(fenced('x = `a`; y = ``b``')).toBe('```\nx = `a`; y = ``b``\n```');
    expect(fenced('before\n```\nafter')).toBe('````\nbefore\n```\nafter\n````');
    expect(fenced('a ````` b ``` c')).toBe('``````\na ````` b ``` c\n``````');
  });

  it('titles a body-level def-list section with the def-list own title (#148)', () => {
    // PMC13546078's <body> opens with its abbreviations <def-list>, before any
    // <sec>. The title used to be rendered as the first line of an untitled
    // section's text, so content[] printed no heading and the list ran on from
    // the abstract above it.
    const body = el('body', [
      el('def-list', [
        el('title', [t('Abbreviations')]),
        el('def-item', [el('term', [t('BS')]), el('def', [el('p', [t('bariatric surgery')])])]),
        el('def-item', [el('term', [t('CV')]), el('def', [el('p', [t('cardiovascular')])])]),
      ]),
      el('sec', [el('title', [t('Introduction')]), el('p', [t('Intro text.')])]),
    ]);

    expect(extractBodySections(body)).toEqual([
      { title: 'Abbreviations', text: '- BS — bariatric surgery\n- CV — cardiovascular' },
      { title: 'Introduction', text: 'Intro text.' },
    ]);
  });

  it('titles body-level list and boxed-text sections the same way (#148)', () => {
    // A <list> carries its title as a direct <title>; a <boxed-text> carries it
    // in <caption><title>, the only place its JATS content model puts one.
    const body = el('body', [
      el('list', [el('title', [t('Key points')]), el('list-item', [el('p', [t('Point one.')])])], {
        '@_list-type': 'bullet',
      }),
      el('boxed-text', [
        el('caption', [el('title', [t('Box 1. Study at a glance')])]),
        el('sec', [el('title', [t('Design')]), el('p', [t('Randomized.')])]),
      ]),
    ]);

    expect(extractBodySections(body)).toEqual([
      { title: 'Key points', text: '- Point one.' },
      { title: 'Box 1. Study at a glance', text: 'Design\nRandomized.' },
    ]);
  });

  it('gives a titled body-level block its own section inside a run of untitled blocks (#148)', () => {
    // Prose on either side of the titled list is not the list's content, so it
    // stays in untitled sections of its own rather than under the list heading.
    const body = el('body', [
      el('p', [t('Opening paragraph.')]),
      el('list', [el('title', [t('Key points')]), el('list-item', [el('p', [t('Point.')])])], {
        '@_list-type': 'bullet',
      }),
      el('p', [t('Closing paragraph.')]),
      el('sec', [el('title', [t('Methods')]), el('p', [t('Methods text.')])]),
    ]);

    expect(extractBodySections(body)).toEqual([
      { text: 'Opening paragraph.' },
      { title: 'Key points', text: '- Point.' },
      { text: 'Closing paragraph.' },
      { title: 'Methods', text: 'Methods text.' },
    ]);
  });

  it('keeps a run of untitled body-level blocks in one untitled section (#148)', () => {
    // Characterization: a block with no title of its own gives the section no
    // title — the tool layer labels it — and a run of them stays together.
    const body = el('body', [
      el('p', [t('Opening paragraph.')]),
      el('list', [el('list-item', [el('p', [t('Untitled point.')])])], {
        '@_list-type': 'bullet',
      }),
      el('boxed-text', [el('sec', [el('title', [t('Core Ideas')]), el('p', [t('Boxed.')])])]),
      el('sec', [el('title', [t('Methods')]), el('p', [t('Methods text.')])]),
    ]);

    // The untitled box stays in the run, delimited from the blocks before it (#210).
    expect(extractBodySections(body)).toEqual([
      {
        text: 'Opening paragraph.\n\n- Untitled point.\n\n[Box]\n\nCore Ideas\nBoxed.\n\n[End of box]',
      },
      { title: 'Methods', text: 'Methods text.' },
    ]);
  });

  it('renders a p-nested disp-formula at block position with its label (#130)', () => {
    // PMC11711298: <disp-formula> sits inside a <p>, so its content ran straight
    // into the sentence around it.
    const body = el('body', [
      el('sec', [
        el('title', [t('Methods')]),
        el('p', [
          t('The model is '),
          el('disp-formula', [
            el('label', [t('(1)')]),
            el('tex-math', [t('y = X\\beta + Zu + e')]),
          ]),
          t(' where u is random.'),
        ]),
      ]),
    ]);

    expect(extractBodySections(body)[0]?.text).toBe(
      'The model is\n\n(1) y = X\\beta + Zu + e\n\nwhere u is random.',
    );
  });

  it('prefers tex-math under alternatives and drops a graphic-only formula (#130)', () => {
    const body = el('body', [
      el('sec', [
        el('title', [t('Methods')]),
        el('disp-formula', [
          el('label', [t('(1)')]),
          el('alternatives', [
            el('graphic', [], { '@_xlink:href': 'eq1.gif' }),
            el('tex-math', [t('E = mc^2')]),
          ]),
        ]),
        el('disp-formula', [
          el('label', [t('(2)')]),
          el('graphic', [], { '@_xlink:href': 'e2.gif' }),
        ]),
        el('p', [t('Trailing prose.')]),
      ]),
    ]);

    // The graphic-only formula contributes nothing at all — not a bare label on
    // an otherwise empty line.
    expect(extractBodySections(body)[0]?.text).toBe('(1) E = mc^2\n\nTrailing prose.');
  });

  it('lifts a p-nested fig out of the sentence and leaves a marker (#130)', () => {
    // PMC12715233: `warranted.Fig. 1Comparison` — a sentence terminator, a figure
    // label and a caption's first word with nothing between them.
    const body = el('body', [
      el('p', [
        t('…suggests that further scrutiny is warranted.'),
        el(
          'fig',
          [
            el('label', [t('Fig. 1')]),
            el('caption', [el('p', [t('Comparison of apparent resistivity and phase data.')])]),
            el('graphic', [], { '@_xlink:href': 'f0001.jpg' }),
          ],
          { '@_id': 'F1' },
        ),
      ]),
    ]);

    const text = extractBodySections(body)[0]?.text ?? '';
    expect(text).toBe('…suggests that further scrutiny is warranted.\n\n[Figure: Fig. 1]');
    expect(text).not.toContain('warranted.Fig. 1Comparison');
    expect(text).not.toContain('Comparison of apparent resistivity');
  });

  it('emits a p-nested list and media at block position, never inside a sentence (#130)', () => {
    const body = el('body', [
      el('sec', [
        el('title', [t('Methods')]),
        el('p', [
          t('Samples were prepared as follows.'),
          el('list', [el('list-item', [el('p', [t('Rinse twice.')])])], {
            '@_list-type': 'bullet',
          }),
          t('Then measured.'),
          el('media', [], { '@_xlink:href': 'movie.mp4' }),
        ]),
      ]),
    ]);

    // The <media> links a file of its own, so it leaves the marker of one (#387).
    expect(extractBodySections(body)[0]?.text).toBe(
      'Samples were prepared as follows.\n\n- Rinse twice.\n\nThen measured.\n\n[Supplementary]',
    );
  });

  it('keeps a section whose only child is a fig as a heading-only entry (#130)', () => {
    // 16 such sections in the 68-record validation draw. The heading is what
    // places the figure that names it, and a `sections` filter needs it to match.
    const body = el('body', [
      el('sec', [
        el('title', [t('Figure 3 legend')]),
        el('fig', [el('caption', [el('p', [t('Uncaptioned deposit.')])])], { '@_id': 'F3' }),
      ]),
      el('sec', [
        el('title', [t('Supplement')]),
        el('supplementary-material', [el('media', [], { '@_xlink:href': 's1.pdf' })], {
          '@_id': 'S1',
        }),
      ]),
    ]);

    expect(extractBodySections(body)).toEqual([
      { title: 'Figure 3 legend', text: '[Figure]' },
      { title: 'Supplement', text: '[Supplementary]' },
    ]);
  });

  it('interleaves paragraphs, blocks and subsections in document order (#130)', () => {
    const body = el('body', [
      el('sec', [
        el('title', [t('Results')]),
        el('p', [t('Before.')]),
        el('list', [el('list-item', [el('p', [t('Item.')])])], { '@_list-type': 'bullet' }),
        el('p', [t('After.')]),
        el('sec', [el('title', [t('Detail')]), el('p', [t('Nested.')])]),
        el('p', [t('Trailing.')]),
      ]),
    ]);

    expect(extractBodySections(body)).toEqual([
      {
        title: 'Results',
        text: 'Before.\n\n- Item.\n\nAfter.\n\nTrailing.',
        subsections: [{ title: 'Detail', text: 'Nested.' }],
      },
    ]);
  });

  it('reads an <alternatives>-wrapped inline formula inside the sentence holding it (#130)', () => {
    // PMC12816603's shape — <inline-formula><alternatives><tex-math/><mml:math/>
    // </alternatives></inline-formula>, the standard Springer/Nature deposit,
    // here inside a <p>. <alternatives> is a container for equivalent renderings
    // of one object, so it takes the placement of whatever holds it; at this
    // position that is the sentence, not a block of its own. One rendering
    // reaches that sentence — the <tex-math> — rather than every rendering the
    // container carries. (#135)
    const body = el('body', [
      el('sec', [
        el('title', [t('Methods')]),
        el('p', [
          t('Transport stalls once '),
          el(
            'inline-formula',
            [
              el('alternatives', [
                el('tex-math', [t('\\eta_{crit}')]),
                el('mml:math', [t('ηcrit')]),
              ]),
            ],
            { '@_id': 'IEq1' },
          ),
          t(' is exceeded.'),
        ]),
      ]),
    ]);

    const text = extractBodySections(body)[0]?.text ?? '';
    expect(text).toBe('Transport stalls once \\eta_{crit} is exceeded.');
    expect(text).not.toContain('\n\n');
  });

  it('preserves document order across mixed inline content (regression for issue #19)', () => {
    // <p>Our candidates include <italic>NF1</italic> and <italic>MED12</italic>, as well as <italic>NF2</italic>.</p>
    const body = el('body', [
      el('sec', [
        el('title', [t('Results')]),
        el('p', [
          t('Our candidates include '),
          el('italic', [t('NF1')]),
          t(' and '),
          el('italic', [t('MED12')]),
          t(', as well as '),
          el('italic', [t('NF2')]),
          t('.'),
        ]),
      ]),
    ]);
    const sections = extractBodySections(body);
    expect(sections[0]?.text).toBe('Our candidates include NF1 and MED12, as well as NF2.');
  });
});

describe('extractPmcTables', () => {
  /** `<table-wrap>` carrying an XHTML body, matching the PMC11391094 shape. */
  const tableWrap = (id: string, label: string, caption: string, table: JatsNode) =>
    el(
      'table-wrap',
      [
        el('label', [t(label)]),
        el('caption', [el('p', [t(caption)])]),
        table,
        el('table-wrap-foot', [el('fn', [el('p', [t('Data are mean±sd.')])])]),
      ],
      { '@_id': id },
    );

  const xhtmlTable = () =>
    el('table', [
      el('colgroup', [el('col', [])]),
      el('thead', [
        el('tr', [
          el('th', [t('')]),
          el('th', [t('Benralizumab (n=23)')]),
          el('th', [t('Placebo (n=23)')]),
        ]),
      ]),
      el('tbody', [
        el('tr', [
          el('td', [t('Age, years')]),
          el('td', [t('30.4±12.3')]),
          el('td', [t('31.5±13.3')]),
        ]),
        // PMC11391094's group-label row: one <td colspan="3">, which occupies
        // all three grid columns rather than only the first.
        el('tr', [el('td', [t('Race')], { '@_colspan': '3' })]),
      ]),
    ]);

  it('returns empty for undefined', () => {
    expect(extractPmcTables(undefined)).toEqual([]);
  });

  it('extracts a table-wrap sitting beside <p> inside a <sec> (regression #111)', () => {
    const article = el('article', [
      el('body', [
        el('sec', [
          el('title', [t('Results')]),
          el('p', [t('Baseline characteristics are shown.')]),
          tableWrap('TB1', 'TABLE 1', 'Demographic and baseline characteristics', xhtmlTable()),
        ]),
      ]),
    ]);

    expect(extractPmcTables(article)).toEqual([
      {
        id: 'TB1',
        label: 'TABLE 1',
        caption: 'Demographic and baseline characteristics',
        sectionTitle: 'Results',
        headerRowCount: 1,
        rows: [
          ['', 'Benralizumab (n=23)', 'Placebo (n=23)'],
          ['Age, years', '30.4±12.3', '31.5±13.3'],
          ['Race', 'Race', 'Race'],
        ],
        footnotes: 'Data are mean±sd.',
      },
    ]);
  });

  it('names the innermost enclosing <sec> at any depth (regression #111)', () => {
    const article = el('article', [
      el('body', [
        el('sec', [
          el('title', [t('Results')]),
          el('sec', [
            el('title', [t('Biomarkers')]),
            el('sec', [
              el('title', [t('Sputum')]),
              tableWrap('TB3', 'TABLE 3', 'Allergen-induced biomarkers', xhtmlTable()),
            ]),
          ]),
        ]),
      ]),
    ]);

    expect(extractPmcTables(article)[0]?.sectionTitle).toBe('Sputum');
  });

  it('walks the whole <article>, not just <body>, in document order (regression #111, #206)', () => {
    // The untitled <app> holding TB4 is a back-matter section titled by its
    // element, so the table names it. (#206)
    const article = el('article', [
      el('body', [
        el('sec', [
          el('title', [t('Results')]),
          tableWrap('TB1', 'TABLE 1', 'In body', xhtmlTable()),
        ]),
      ]),
      el('floats-group', [tableWrap('TB2', 'TABLE 2', 'In floats-group', xhtmlTable())]),
      el('back', [
        el('sec', [
          el('title', [t('Appendix A')]),
          el('table-wrap-group', [
            tableWrap('TB3', 'TABLE 3', 'In table-wrap-group', xhtmlTable()),
          ]),
        ]),
        el('app-group', [el('app', [tableWrap('TB4', 'TABLE 4', 'In app-group', xhtmlTable())])]),
      ]),
    ]);

    const tables = extractPmcTables(article);
    expect(tables.map((tb) => tb.id)).toEqual(['TB1', 'TB2', 'TB3', 'TB4']);
    expect(tables.map((tb) => tb.sectionTitle)).toEqual([
      'Results',
      undefined,
      'Appendix A',
      'Appendix',
    ]);
    for (const tb of tables) expect(tb.rows).toHaveLength(3);
  });

  it('reads an XHTML table wrapped in <alternatives> beside a graphic (regression #111)', () => {
    const article = el('article', [
      el('body', [
        el('sec', [
          el(
            'table-wrap',
            [
              el('label', [t('Table 1')]),
              el('alternatives', [el('graphic', [], { '@_href': 't1.jpg' }), xhtmlTable()]),
            ],
            { '@_id': 'T1' },
          ),
        ]),
      ]),
    ]);

    const table = extractPmcTables(article)[0];
    expect(table?.rows).toHaveLength(3);
    expect(table?.unextractableReason).toBeUndefined();
  });

  it('marks a graphic-only deposit unextractable but keeps its label and caption (regression #111)', () => {
    const article = el('article', [
      el('body', [
        el('sec', [
          el('title', [t('Results')]),
          el(
            'table-wrap',
            [
              el('label', [t('Table 1')]),
              el('caption', [el('p', [t('Scanned table')])]),
              el('graphic', [], { '@_href': 'tbl1.jpg' }),
              el('table-wrap-foot', [el('p', [t('Source: authors.')])]),
            ],
            { '@_id': 'T1' },
          ),
        ]),
      ]),
    ]);

    expect(extractPmcTables(article)).toEqual([
      {
        id: 'T1',
        label: 'Table 1',
        caption: 'Scanned table',
        sectionTitle: 'Results',
        headerRowCount: 0,
        rows: [],
        footnotes: 'Source: authors.',
        unextractableReason: 'graphic-only',
      },
    ]);
  });

  it('takes the unextractable path for a CALS tgroup body (regression #111)', () => {
    // Deliberate: 0 of 283 surveyed tables used the CALS model, so the XHTML
    // extractor covers the corpus and CALS is disclosed rather than parsed.
    const article = el('article', [
      el('body', [
        el('sec', [
          el(
            'table-wrap',
            [
              el('label', [t('Table 1')]),
              el('tgroup', [el('tbody', [el('row', [el('entry', [t('cell')])])])], {
                '@_cols': '1',
              }),
            ],
            { '@_id': 'T1' },
          ),
        ]),
      ]),
    ]);

    const table = extractPmcTables(article)[0];
    expect(table?.rows).toEqual([]);
    expect(table?.unextractableReason).toBe('cals-tgroup');
  });

  it('counts a leading all-<th> row as a header when there is no <thead> (regression #111)', () => {
    const article = el('article', [
      el('body', [
        el('sec', [
          el(
            'table-wrap',
            [
              el('table', [
                el('tr', [el('th', [t('Gene')]), el('th', [t('Count')])]),
                el('tr', [el('td', [t('NF1')]), el('td', [t('12')])]),
              ]),
            ],
            { '@_id': 'T1' },
          ),
        ]),
      ]),
    ]);

    const table = extractPmcTables(article)[0];
    expect(table?.headerRowCount).toBe(1);
    expect(table?.rows).toEqual([
      ['Gene', 'Count'],
      ['NF1', '12'],
    ]);
  });

  /** Wrap a bare `<table>` in the minimum `<article>` the walker needs. */
  const articleWithTable = (table: JatsNode): JatsNode =>
    el('article', [el('body', [el('sec', [el('table-wrap', [table], { '@_id': 'T1' })])])]);

  it('expands a colspan cell across every column it covers (regression #111)', () => {
    const table = extractPmcTables(
      articleWithTable(
        el('table', [
          el('thead', [
            el('tr', [
              el('th', [t('')]),
              el('th', [t('Benralizumab')], { '@_colspan': '3' }),
              el('th', [t('Placebo')], { '@_colspan': '3' }),
            ]),
          ]),
          el('tbody', [
            el('tr', [
              el('td', [t('Blood eosinophils')]),
              el('td', [t('268.4±183.6')]),
              el('td', [t('10.0±23.7')]),
              el('td', [t('7.8±16.5')]),
              el('td', [t('241.7±141.8')]),
              el('td', [t('232.6±147.9')]),
              el('td', [t('251.3±152.2')]),
            ]),
          ]),
        ]),
      ),
    )[0];

    // Every row is one entry per grid column, so `Placebo` sits over the three
    // columns it heads instead of over column 3 alone.
    expect(table?.rows).toEqual([
      ['', 'Benralizumab', 'Benralizumab', 'Benralizumab', 'Placebo', 'Placebo', 'Placebo'],
      [
        'Blood eosinophils',
        '268.4±183.6',
        '10.0±23.7',
        '7.8±16.5',
        '241.7±141.8',
        '232.6±147.9',
        '251.3±152.2',
      ],
    ]);
  });

  it('carries a rowspan cell down the rows it covers (regression #111)', () => {
    const table = extractPmcTables(
      articleWithTable(
        el('table', [
          el('tbody', [
            el('tr', [
              el('td', [t('Cohort A')], { '@_rowspan': '3' }),
              el('td', [t('Week 0')]),
              el('td', [t('1.1')]),
            ]),
            el('tr', [el('td', [t('Week 4')]), el('td', [t('2.2')])]),
            el('tr', [el('td', [t('Week 9')]), el('td', [t('3.3')])]),
            el('tr', [el('td', [t('Cohort B')]), el('td', [t('Week 0')]), el('td', [t('4.4')])]),
          ]),
        ]),
      ),
    )[0];

    expect(table?.rows).toEqual([
      ['Cohort A', 'Week 0', '1.1'],
      ['Cohort A', 'Week 4', '2.2'],
      ['Cohort A', 'Week 9', '3.3'],
      ['Cohort B', 'Week 0', '4.4'],
    ]);
  });

  it('aligns two header rows against each other when the first spans (regression #111)', () => {
    // PMC11391094 TABLE 2: a rowspan="2" stub column beside two colspan="3"
    // group headers, with the per-column labels on the second header row.
    const table = extractPmcTables(
      articleWithTable(
        el('table', [
          el('thead', [
            el('tr', [
              el('th', [t('')], { '@_rowspan': '2' }),
              el('th', [t('Benralizumab')], { '@_colspan': '3' }),
              el('th', [t('Placebo')], { '@_colspan': '3' }),
            ]),
            el('tr', [
              el('th', [t('Baseline')]),
              el('th', [t('Week 4')]),
              el('th', [t('Week 9')]),
              el('th', [t('Baseline')]),
              el('th', [t('Week 4')]),
              el('th', [t('Week 9')]),
            ]),
          ]),
          el('tbody', [
            el('tr', [
              el('td', [t('Blood eosinophils')]),
              el('td', [t('268.4±183.6')]),
              el('td', [t('a')]),
              el('td', [t('b')]),
              el('td', [t('c')]),
              el('td', [t('d')]),
              el('td', [t('e')]),
            ]),
          ]),
        ]),
      ),
    )[0];

    expect(table?.headerRowCount).toBe(2);
    expect(table?.rows.map((r) => r.length)).toEqual([7, 7, 7]);
    // The second header row is offset by the first row's rowspan stub, so
    // `Baseline` lands under `Benralizumab` rather than in the label column.
    expect(table?.rows[1]).toEqual([
      '',
      'Baseline',
      'Week 4',
      'Week 9',
      'Baseline',
      'Week 4',
      'Week 9',
    ]);
  });

  it('caps an absurd declared span instead of allocating for it (regression #111)', () => {
    const table = extractPmcTables(
      articleWithTable(
        el('table', [
          el('tbody', [
            el('tr', [el('td', [t('boom')], { '@_colspan': '99999999' })]),
            el('tr', [el('td', [t('after')])]),
          ]),
        ]),
      ),
    )[0];

    expect(table?.rows[0]).toHaveLength(MAX_TABLE_COLUMNS);
    expect(table?.rows[0]?.every((cell) => cell === 'boom')).toBe(true);
    expect(table?.rows[1]).toEqual(['after']);
  });

  it('ignores a non-numeric or zero span rather than dropping the cell (regression #111)', () => {
    const table = extractPmcTables(
      articleWithTable(
        el('table', [
          el('tbody', [
            el('tr', [
              el('td', [t('a')], { '@_colspan': '0' }),
              el('td', [t('b')], { '@_colspan': 'wide' }),
              el('td', [t('c')], { '@_rowspan': '-4' }),
            ]),
          ]),
        ]),
      ),
    )[0];

    expect(table?.rows).toEqual([['a', 'b', 'c']]);
  });

  it('names the enclosing back-matter section of a table outside the body (regression #111)', () => {
    // 64 of 283 surveyed tables sit at `back/sec`. The section name is the
    // reader's only positional cue there, so it is reported, not withheld.
    const article = el('article', [
      el('back', [
        el('sec', [
          el('title', [t('Appendix A – Good Agricultural Practice')]),
          tableWrap('TB9', 'TABLE A.1', 'Authorised uses', xhtmlTable()),
        ]),
      ]),
    ]);

    expect(extractPmcTables(article)[0]?.sectionTitle).toBe(
      'Appendix A – Good Agricultural Practice',
    );
  });

  it('extracts a <p>-nested table exactly once, with its cells out of the prose (regression #111)', () => {
    const article = el('article', [
      el('body', [
        el('sec', [
          el('title', [t('Benchmarking')]),
          el('p', [
            t('Annotation results follow. '),
            el(
              'table-wrap',
              [
                el('label', [t('Table 1')]),
                el('table', [
                  el('tbody', [
                    el('tr', [el('td', [t('LTR')]), el('td', [t('14.44')]), el('td', [t('9.11')])]),
                  ]),
                ]),
              ],
              { '@_id': 'T1' },
            ),
          ]),
        ]),
      ]),
    ]);

    const tables = extractPmcTables(article);
    expect(tables).toHaveLength(1);
    expect(tables[0]?.rows).toEqual([['LTR', '14.44', '9.11']]);

    const article2 = parsePmcArticle(article);
    expect(article2.sections[0]?.text).toBe('Annotation results follow.');
    expect(JSON.stringify(article2.sections)).not.toContain('14.44');
  });

  it('separates a table caption title from the paragraphs under it (regression #111)', () => {
    // <caption> children carry no punctuation between them, so the concatenating
    // read ran the title's last word into the first paragraph's first word.
    const article = el('article', [
      el('body', [
        el('sec', [
          el('title', [t('Results')]),
          el(
            'table-wrap',
            [
              el('label', [t('Table 1')]),
              el('caption', [
                el('title', [t('Baseline characteristics')]),
                el('p', [t('Values are mean (SD).')]),
                el('p', [t('Missing entries are left blank.')]),
              ]),
              el('table', [el('tbody', [el('tr', [el('td', [t('Age, years')])])])]),
            ],
            { '@_id': 'T1' },
          ),
        ]),
      ]),
    ]);

    expect(extractPmcTables(article)[0]?.caption).toBe(
      'Baseline characteristics Values are mean (SD). Missing entries are left blank.',
    );
  });

  it('omits tables entirely from an article that has none (regression #111)', () => {
    const article = el('article', [
      el('body', [el('sec', [el('title', [t('Results')]), el('p', [t('No tables here.')])])]),
    ]);

    expect(extractPmcTables(article)).toEqual([]);
    expect('tables' in parsePmcArticle(article)).toBe(false);
  });
});

describe('a table deposited in several parts (#362)', () => {
  /** An article whose Results section holds `body`. */
  const inResults = (body: string) =>
    jatsArticle(articleXml('', `<sec><title>Results</title>${body}</sec>`));
  /** A `<table>` with one header row over the given body rows; a cell is a column. */
  const grid = (head: string[], ...rows: string[][]) =>
    `<table frame="hsides" rules="groups"><thead><tr>${head.map((c) => `<th>${c}</th>`).join('')}</tr></thead><tbody>${rows.map((row) => `<tr>${row.map((c) => `<td>${c}</td>`).join('')}</tr>`).join('')}</tbody></table>`;
  const CAPTION = '<label>Table 1.</label><caption><p>Outcomes.</p></caption>';
  const wrap = (content: string) => `<table-wrap id="t1">${CAPTION}${content}</table-wrap>`;
  /** What every entry read from {@link wrap} carries. */
  const SHARED = {
    id: 't1',
    label: 'Table 1',
    caption: 'Outcomes.',
    sectionTitle: 'Results',
  };
  const GRAPHIC = '<graphic xlink:href="t1.webp"/>';
  const A = grid(['Arm', 'n'], ['Active', '149']);
  const B = grid(['Outcome', 'n', 'p'], ['Response', '136', '0.01']);
  const ROWS_A = [
    ['Arm', 'n'],
    ['Active', '149'],
  ];
  const ROWS_B = [
    ['Outcome', 'n', 'p'],
    ['Response', '136', '0.01'],
  ];

  it('returns the data table a figure offers beside its image, under the figure’s name (PMID 29281227)', () => {
    const figure = (content: string) =>
      inResults(
        `<fig id="f1"><label>Figure 1</label><caption><p>Response by arm.</p></caption>${content}</fig>`,
      );
    const named = {
      id: 'f1',
      label: 'Figure 1',
      caption: 'Response by arm.',
      sectionTitle: 'Results',
    };
    const beside = figure(`<alternatives>${GRAPHIC}${A}${B}</alternatives>`);
    expect(extractPmcTables(beside)).toEqual([
      { ...named, headerRowCount: 1, rows: ROWS_A },
      { ...named, headerRowCount: 1, rows: ROWS_B },
    ]);
    expect(extractPmcAssets(beside)).toEqual([{ ...named, assetType: 'figure', href: 't1.webp' }]);
    // An image alone, or beside a table with no rows, is a figure and no table.
    expect(extractPmcTables(figure(GRAPHIC))).toEqual([]);
    expect(
      extractPmcTables(figure(`<alternatives>${GRAPHIC}<table><tbody/></table></alternatives>`)),
    ).toEqual([]);
  });

  it('returns one entry per <table>, each with its own header rows (PMC13815429 Table 3)', () => {
    const article = inResults(
      `<table-wrap position="float" id="t0015"><label>Table 3</label><caption><p>Pooled out-of-fold AUCs.</p></caption>${grid(
        ['Endpoint', 'SIM Only', 'SIM + Fx1–5'],
        ['GU1', '0.53', '0.59 (<italic>p</italic> = 0.11)'],
      )}${grid(
        ['Endpoint', 'SIM Only', 'Fx1 + Fx2 + Fx3'],
        ['GU1', '0.53', '<bold>0.79</bold> (<italic>p</italic> = 0.001)'],
      )}</table-wrap>`,
    );

    const shared = {
      id: 't0015',
      label: 'Table 3',
      caption: 'Pooled out-of-fold AUCs.',
      sectionTitle: 'Results',
      headerRowCount: 1,
    };
    expect(extractPmcTables(article)).toEqual([
      {
        ...shared,
        rows: [
          ['Endpoint', 'SIM Only', 'SIM + Fx1–5'],
          ['GU1', '0.53', '0.59 (p = 0.11)'],
        ],
      },
      {
        ...shared,
        rows: [
          ['Endpoint', 'SIM Only', 'Fx1 + Fx2 + Fx3'],
          ['GU1', '0.53', '0.79 (p = 0.001)'],
        ],
      },
    ]);
  });

  it('reads the <table>s one <alternatives> holds as parts, in source order (PMC13815466, PMC13677984)', () => {
    const parts = Array.from({ length: 8 }, (_, i) => grid([`Part ${i + 1}`], [`value ${i + 1}`]));
    const tables = extractPmcTables(
      inResults(wrap(`<alternatives>${GRAPHIC}${parts.join('')}</alternatives>`)),
    );

    expect(tables.map((table) => table.rows)).toEqual([
      [['Part 1'], ['value 1']],
      [['Part 2'], ['value 2']],
      [['Part 3'], ['value 3']],
      [['Part 4'], ['value 4']],
      [['Part 5'], ['value 5']],
      [['Part 6'], ['value 6']],
      [['Part 7'], ['value 7']],
      [['Part 8'], ['value 8']],
    ]);
    for (const table of tables) expect(table).toMatchObject({ ...SHARED, headerRowCount: 1 });
  });

  it('keeps source order across direct and <alternatives> parts', () => {
    const C = grid(['C'], ['3']);
    const tables = extractPmcTables(
      inResults(wrap(`${A}<alternatives>${GRAPHIC}${B}</alternatives>${C}`)),
    );
    expect(tables.map((table) => table.rows)).toEqual([ROWS_A, ROWS_B, [['C'], ['3']]]);
  });

  it('joins every <table-wrap-foot> line by line (PMC13815721 Table 2)', () => {
    const article = inResults(
      wrap(
        `${A}<table-wrap-foot><fn><p>CEF – Cephalosporins.</p></fn><fn><p>SD – Standard Deviation.</p></fn></table-wrap-foot><table-wrap-foot><fn><label>⁎</label><p>Group A: substances prohibited in food-producing animals.</p></fn></table-wrap-foot>`,
      ),
    );

    expect(extractPmcTables(article)).toEqual([
      {
        ...SHARED,
        headerRowCount: 1,
        rows: ROWS_A,
        footnotes:
          'CEF – Cephalosporins.\nSD – Standard Deviation.\n⁎ Group A: substances prohibited in food-producing animals.',
      },
    ]);
  });

  it('puts the footnotes on the last part alone (PMC7185697 Table 1)', () => {
    const foot = '<table-wrap-foot><p>First note.</p></table-wrap-foot>';
    const empty = '<table-wrap-foot><p> </p></table-wrap-foot>';
    const tables = extractPmcTables(
      inResults(
        wrap(`${A}${B}${foot}${empty}<table-wrap-foot><p>Second note.</p></table-wrap-foot>`),
      ),
    );

    expect(tables).toEqual([
      { ...SHARED, headerRowCount: 1, rows: ROWS_A },
      { ...SHARED, headerRowCount: 1, rows: ROWS_B, footnotes: 'First note.\nSecond note.' },
    ]);
    expect(tables[0]).not.toHaveProperty('footnotes');
  });

  const EMPTY = '<table><tbody/></table>';
  const FOOT = '<table-wrap-foot><p>Note.</p></table-wrap-foot>';

  it.each([
    ['before', `${EMPTY}${A}${B}${FOOT}`],
    ['between', `${A}${EMPTY}${B}${FOOT}`],
    ['after', `${A}${B}${EMPTY}${FOOT}`],
  ])('leaves out a <table> with no rows %s the parts that have some', (_where, content) => {
    expect(extractPmcTables(inResults(wrap(content)))).toEqual([
      { ...SHARED, headerRowCount: 1, rows: ROWS_A },
      { ...SHARED, headerRowCount: 1, rows: ROWS_B, footnotes: 'Note.' },
    ]);
  });

  // One entry per wrap, as before: what sits beside the `<table>` is no part of it.
  it.each([
    ['a lone <table>', A],
    ['a <table> beside a <graphic> (PMC13798175)', `${GRAPHIC}${A}`],
    [
      'an <alternatives> with one <table>',
      `<alternatives>${GRAPHIC}<textual-form>Arm</textual-form>${A}</alternatives>`,
    ],
  ])('returns one entry for %s', (_shape, content) => {
    expect(extractPmcTables(inResults(wrap(`${content}${FOOT}`)))).toEqual([
      { ...SHARED, headerRowCount: 1, rows: ROWS_A, footnotes: 'Note.' },
    ]);
  });

  it.each([
    ['graphic-only', 'two graphics', `${GRAPHIC}${GRAPHIC}`],
    ['graphic-only', 'a graphic in <alternatives>', `<alternatives>${GRAPHIC}</alternatives>`],
    ['graphic-only', 'empty parts beside a graphic', `${GRAPHIC}${EMPTY}${EMPTY}`],
    ['cals-tgroup', 'a CALS body', '<tgroup><tbody/></tgroup>'],
    [
      'cals-tgroup',
      'a CALS body in the second part',
      `${EMPTY}<table><tgroup><tbody/></tgroup></table>`,
    ],
    ['no-rows', 'parts with no rows', `${EMPTY}${EMPTY}`],
  ])(
    'returns one entry with unextractableReason %s for %s',
    (unextractableReason, _shape, content) => {
      expect(extractPmcTables(inResults(wrap(`${content}${FOOT}`)))).toEqual([
        { ...SHARED, headerRowCount: 0, rows: [], footnotes: 'Note.', unextractableReason },
      ]);
    },
  );

  it('gives the parts of a nested wrap one section, and keeps neighbouring wraps apart', () => {
    const parts = (id: string, label: string) =>
      `<table-wrap id="${id}"><label>${label}</label>${A}${B}</table-wrap>`;
    const article = jatsArticle(
      `<article><front><article-meta/></front><body><sec><title>Results</title><sec><title>Safety</title><p>See below. ${parts('t1', 'Table 1')}</p></sec></sec></body>` +
        `<back><app-group><app><title>Appendix A</title><sec><title>Models</title><table-wrap-group>${parts('a1', 'Table A1')}${parts('a2', 'Table A2')}</table-wrap-group></sec></app></app-group></back>` +
        `<floats-group>${parts('f1', 'Table 2')}</floats-group></article>`,
    );

    expect(
      extractPmcTables(article).map((table) => [table.id, table.sectionTitle, table.rows.length]),
    ).toEqual([
      ['t1', 'Safety', 2],
      ['t1', 'Safety', 2],
      ['a1', 'Models', 2],
      ['a1', 'Models', 2],
      ['a2', 'Models', 2],
      ['a2', 'Models', 2],
      ['f1', undefined, 2],
      ['f1', undefined, 2],
    ]);
    // The cells stay out of the prose, whichever part they sit in.
    expect(parsePmcArticle(article).sections[0]?.subsections?.[0]?.text).toBe('See below.');
  });

  it('returns a table deposited inside another as an entry of its own, after the outer one', () => {
    const inner = `<table-wrap id="t2"><label>Table 2</label>${B}</table-wrap>`;
    const article = inResults(
      `<table-wrap id="t1"><label>Table 1</label><caption><p>Outcomes.</p><p>${inner}</p></caption>${A}</table-wrap>`,
    );

    expect(extractPmcTables(article)).toEqual([
      { ...SHARED, headerRowCount: 1, rows: ROWS_A },
      { id: 't2', label: 'Table 2', sectionTitle: 'Results', headerRowCount: 1, rows: ROWS_B },
    ]);
  });
});

describe('extractPmcAssets', () => {
  /** `<fig>` in the shape every one of 258 in the validation draw carries. */
  const fig = (id: string, label: string, caption: string, href: string) =>
    el(
      'fig',
      [
        el('label', [t(label)]),
        el('caption', [el('p', [t(caption)])]),
        el('graphic', [], { '@_xlink:href': href }),
      ],
      { '@_id': id },
    );

  it('returns empty for undefined', () => {
    expect(extractPmcAssets(undefined)).toEqual([]);
  });

  it('returns a sec-hung figure with every field it deposits (#130)', () => {
    const article = el('article', [
      el('body', [
        el('sec', [
          el('title', [t('Results')]),
          el('p', [t('Resistivity rose.')]),
          fig('F1', 'Figure 1.', 'Apparent resistivity by interval.', 'g001.jpg'),
        ]),
      ]),
    ]);

    expect(extractPmcAssets(article)).toEqual([
      {
        assetType: 'figure',
        id: 'F1',
        // The delimiter the deposit prints after the label is dropped (#240).
        label: 'Figure 1',
        caption: 'Apparent resistivity by interval.',
        sectionTitle: 'Results',
        href: 'g001.jpg',
      },
    ]);
  });

  it('reads a one-paragraph caption with its inline markup in place (#111)', () => {
    // Characterization. Inline markup inside a caption paragraph is transparent
    // and must stay so: splitting at every child boundary would read
    // `Expression of NF1 across 12 tissues.` back as three spaced fragments.
    const article = el('article', [
      el('body', [
        el('sec', [
          el('title', [t('Results')]),
          el(
            'fig',
            [
              el('label', [t('Fig. 1')]),
              el('caption', [
                el('p', [t('Expression of '), el('italic', [t('NF1')]), t(' across 12 tissues.')]),
              ]),
            ],
            { '@_id': 'F1' },
          ),
        ]),
      ]),
    ]);

    expect(extractPmcAssets(article)[0]?.caption).toBe('Expression of NF1 across 12 tissues.');
  });

  it('walks the whole article in document order and inherits section titles (#130)', () => {
    // 17% of figures and 23% of supplementary material sit outside <body>: a
    // <floats-group> deposit (PMC10827061's eight figures), back matter, and the
    // abstract in <front>. An untitled <sec> keeps its parent's title.
    const article = el('article', [
      el('front', [
        el('article-meta', [
          el('abstract', [fig('FA', 'Graphical abstract', 'Overview.', 'ga.jpg')]),
        ]),
      ]),
      el('body', [
        el('sec', [
          el('title', [t('Results')]),
          el('sec', [fig('F1', 'Figure 1.', 'In an untitled subsection.', 'g001.jpg')]),
        ]),
      ]),
      el('floats-group', [fig('F2', 'Figure 2.', 'In floats-group.', 'g002.jpg')]),
      el('back', [
        el('sec', [
          el('title', [t('Appendix A')]),
          el('p', [
            el(
              'supplementary-material',
              [
                el('label', [t('Table S3')]),
                el('caption', [el('p', [t('Raw measurements.')])]),
                el('media', [], { '@_xlink:href': 's003.xlsx' }),
              ],
              { '@_id': 'S3' },
            ),
          ]),
        ]),
      ]),
    ]);

    expect(extractPmcAssets(article)).toEqual([
      {
        assetType: 'figure',
        id: 'FA',
        label: 'Graphical abstract',
        caption: 'Overview.',
        href: 'ga.jpg',
      },
      {
        assetType: 'figure',
        id: 'F1',
        label: 'Figure 1',
        caption: 'In an untitled subsection.',
        sectionTitle: 'Results',
        href: 'g001.jpg',
      },
      {
        assetType: 'figure',
        id: 'F2',
        label: 'Figure 2',
        caption: 'In floats-group.',
        href: 'g002.jpg',
      },
      {
        assetType: 'supplementary-material',
        id: 'S3',
        label: 'Table S3',
        caption: 'Raw measurements.',
        sectionTitle: 'Appendix A',
        href: 's003.xlsx',
      },
    ]);
  });

  it('returns an unlabelled or pointerless asset rather than dropping it (#130)', () => {
    // PMC13155148's two supplements carry a caption and a <media> but no <label>;
    // 14 of 84 in the draw carry no pointer at all.
    const article = el('article', [
      el('body', [
        el('sec', [
          el('title', [t('Data availability')]),
          el(
            'supplementary-material',
            [
              el('caption', [el('p', [t('Fig. S1. Vector map.')])]),
              el('media', [], { '@_xlink:href': 'MOL2-20-1253-s002.pdf' }),
            ],
            { '@_id': 'mol270153-supitem-0001' },
          ),
          el('supplementary-material', [], { '@_id': 'bare' }),
          el('fig', [el('caption', [el('p', [t('Caption but no label.')])])]),
        ]),
      ]),
    ]);

    expect(extractPmcAssets(article)).toEqual([
      {
        assetType: 'supplementary-material',
        id: 'mol270153-supitem-0001',
        caption: 'Fig. S1. Vector map.',
        sectionTitle: 'Data availability',
        href: 'MOL2-20-1253-s002.pdf',
      },
      { assetType: 'supplementary-material', id: 'bare', sectionTitle: 'Data availability' },
      {
        assetType: 'figure',
        caption: 'Caption but no label.',
        sectionTitle: 'Data availability',
      },
    ]);
  });

  it('reads a label and caption the deposit hangs on the pointer element (#130)', () => {
    // JATS puts `label?, caption?` in the content model of <media> and <graphic>
    // as well as of <supplementary-material>, and a common deposit style uses it:
    // 19 of the 68-record draw's supplementary items carry their caption there and
    // nothing on the element itself. Reading only direct children returns an asset
    // with an id and an href and no text at all.
    const article = el('article', [
      el('body', [
        el('sec', [
          el('title', [t('Supplementary information')]),
          el(
            'supplementary-material',
            [
              el(
                'media',
                [
                  el('label', [t('Supplementary Information')]),
                  el('caption', [el('p', [t('Supplementary Note, Figs. 1–24 and Tables 1–3.')])]),
                ],
                { '@_xlink:href': '41551_2025_1498_MOESM1_ESM.pdf' },
              ),
            ],
            { '@_id': 'MOESM1' },
          ),
        ]),
      ]),
    ]);

    expect(extractPmcAssets(article)).toEqual([
      {
        assetType: 'supplementary-material',
        id: 'MOESM1',
        label: 'Supplementary Information',
        caption: 'Supplementary Note, Figs. 1–24 and Tables 1–3.',
        sectionTitle: 'Supplementary information',
        href: '41551_2025_1498_MOESM1_ESM.pdf',
      },
    ]);
  });

  it('names the in-text marker with the label the pointer carries (#130)', () => {
    // The tool layer removes a marker by rebuilding it from `assets[].label`, so
    // the marker the parser leaves has to resolve the label the same way the
    // asset record does. A deposit that hangs its label on the <media> used to
    // yield a bare `[Supplementary]` beside an asset labelled `Data S1`, and the
    // marker survived `includeAssets: false` in the section text.
    const body = el('body', [
      el('sec', [
        el('title', [t('Supplementary information')]),
        el(
          'supplementary-material',
          [
            el(
              'media',
              [el('label', [t('Data S1')]), el('caption', [el('p', [t('Raw measurements.')])])],
              { '@_xlink:href': 's001.xlsx' },
            ),
          ],
          { '@_id': 'sup1' },
        ),
      ]),
    ]);

    const asset = extractPmcAssets(el('article', [body]))[0];
    expect(asset?.label).toBe('Data S1');
    expect(extractBodySections(body)[0]?.text).toBe(`[Supplementary: ${asset?.label}]`);
  });

  it('prefers the asset element own label and caption over the pointer own (#130)', () => {
    const article = el('article', [
      el('body', [
        el('sec', [
          el('title', [t('Results')]),
          el(
            'fig',
            [
              el('label', [t('Fig. 1')]),
              el('caption', [el('p', [t('The figure caption.')])]),
              el('graphic', [el('caption', [el('p', [t('The graphic caption.')])])], {
                '@_xlink:href': 'g001.jpg',
              }),
            ],
            { '@_id': 'F1' },
          ),
        ]),
      ]),
    ]);

    expect(extractPmcAssets(article)[0]).toEqual({
      assetType: 'figure',
      id: 'F1',
      label: 'Fig. 1',
      caption: 'The figure caption.',
      sectionTitle: 'Results',
      href: 'g001.jpg',
    });
  });

  it('separates an asset caption title from the paragraphs under it (#111, #130)', () => {
    // PMC12816603 Fig. 1 reads `…observational constraints6.Cloud susceptibilities…`
    // today — a caption title's trailing citation superscript, then its first
    // paragraph's first word, with nothing between them. 60 of 342 asset
    // captions in a 68-record draw carry the defect.
    const article = el('article', [
      el('body', [
        el('sec', [
          el('title', [t('Results')]),
          el(
            'fig',
            [
              el('label', [t('Fig. 1')]),
              el('caption', [
                el('title', [t('Cloud susceptibilities from observational constraints')]),
                el('p', [t('Susceptibilities are shown for each regime.')]),
                el('p', [t('Shading marks the interquartile range.')]),
              ]),
              el('graphic', [], { '@_xlink:href': 'g001.jpg' }),
            ],
            { '@_id': 'F1' },
          ),
        ]),
      ]),
    ]);

    expect(extractPmcAssets(article)[0]?.caption).toBe(
      'Cloud susceptibilities from observational constraints Susceptibilities are shown for each regime. Shading marks the interquartile range.',
    );
  });

  it('omits assets entirely from an article that has none (#130)', () => {
    // PMC12753918 and PMC12696417 carry no <fig> and no <supplementary-material>.
    // An empty array would read as "this article has no assets", which the absent
    // field already says.
    const article = el('article', [
      el('body', [el('sec', [el('title', [t('Results')]), el('p', [t('No figures here.')])])]),
    ]);

    expect(extractPmcAssets(article)).toEqual([]);
    expect('assets' in parsePmcArticle(article)).toBe(false);
  });

  it('lifts a p-nested figure exactly once, out of the prose and into assets[] (#130)', () => {
    const article = el('article', [
      el('body', [
        el('p', [
          t('…suggests that further scrutiny is warranted.'),
          fig('F1', 'Fig. 1', 'Comparison of apparent resistivity and phase data.', 'f0001.jpg'),
        ]),
      ]),
    ]);

    const parsed = parsePmcArticle(article);
    expect(parsed.assets).toHaveLength(1);
    expect(parsed.assets?.[0]?.caption).toBe('Comparison of apparent resistivity and phase data.');
    // A <p>-nested figure has no enclosing <sec>, so it names no section.
    expect(parsed.assets?.[0]?.sectionTitle).toBeUndefined();
    const sections = JSON.stringify(parsed.sections);
    expect(sections).not.toContain('warranted.Fig. 1Comparison');
    expect(sections).not.toContain('Comparison of apparent resistivity');
    expect(sections).toContain('[Figure: Fig. 1]');
  });

  describe('a pointer wrapped in <alternatives> (#142)', () => {
    /**
     * No figure of this shape turned up in a ~2,000-figure live sample, so these
     * cases are pinned against fixtures built from the JATS content model and
     * JATS4R's display-object recommendation, not against a live PMCID.
     */
    const graphic = (href: string, attrs: Record<string, string> = {}, children: JatsNode[] = []) =>
      el('graphic', children, { '@_xlink:href': href, ...attrs });

    /** An article whose one section holds a single `<fig id="Fig1">` with these children. */
    const articleWithFig = (...children: JatsNode[]) =>
      el('article', [
        el('body', [
          el('sec', [el('title', [t('Results')]), el('fig', children, { '@_id': 'Fig1' })]),
        ]),
      ]);

    it('takes the first pointer in document order when none is marked for the web', () => {
      const article = articleWithFig(
        el('label', [t('Figure 1')]),
        el('caption', [el('p', [t('Study design.')])]),
        el('alternatives', [
          graphic('fig1.tif', { '@_mimetype': 'image', '@_mime-subtype': 'tiff' }),
          graphic('fig1.jpg', { '@_mimetype': 'image', '@_mime-subtype': 'jpeg' }),
        ]),
      );

      expect(extractPmcAssets(article)).toEqual([
        {
          assetType: 'figure',
          id: 'Fig1',
          label: 'Figure 1',
          caption: 'Study design.',
          sectionTitle: 'Results',
          href: 'fig1.tif',
        },
      ]);
    });

    it('prefers the pointer whose specific-use names the web over a print one before it', () => {
      const article = articleWithFig(
        el('label', [t('Figure 1')]),
        el('alternatives', [
          graphic('fig1-print.tif', { '@_specific-use': 'print' }),
          graphic('fig1-web.jpg', { '@_specific-use': 'web' }),
        ]),
      );

      expect(extractPmcAssets(article)[0]?.href).toBe('fig1-web.jpg');
    });

    it('matches a specific-use value that contains web, on a <media> as well as a <graphic>', () => {
      const article = articleWithFig(
        el('label', [t('Movie 1')]),
        el('alternatives', [
          el('media', [], { '@_xlink:href': 'movie1.mov', '@_specific-use': 'print-only' }),
          el('media', [], { '@_xlink:href': 'movie1.mp4', '@_specific-use': 'Web-Version' }),
        ]),
      );

      expect(extractPmcAssets(article)[0]?.href).toBe('movie1.mp4');
    });

    it('reads a label and caption hung on the wrapped pointer and names the marker with it', () => {
      // `label?, caption?` are in the content model of <graphic>; a label hung
      // there rather than on the <fig> must reach both the asset and the marker
      // the tool layer rebuilds from it.
      const article = articleWithFig(
        el('alternatives', [
          graphic('fig2.jpg', { '@_specific-use': 'web' }, [
            el('label', [t('Figure 2')]),
            el('caption', [el('p', [t('Enrollment flow.')])]),
          ]),
          graphic('fig2.tif', { '@_specific-use': 'print' }),
        ]),
      );

      expect(extractPmcAssets(article)).toEqual([
        {
          assetType: 'figure',
          id: 'Fig1',
          label: 'Figure 2',
          caption: 'Enrollment flow.',
          sectionTitle: 'Results',
          href: 'fig2.jpg',
        },
      ]);
      expect(parsePmcArticle(article).sections[0]?.text).toBe('[Figure: Figure 2]');
    });

    it('keeps a direct pointer ahead of any under <alternatives>', () => {
      // Characterization: the direct child resolves first, <graphic> before
      // <media>, exactly as before the <alternatives> fallback existed.
      const direct = articleWithFig(
        el('label', [t('Figure 1')]),
        graphic('direct.jpg'),
        el('alternatives', [graphic('wrapped.jpg', { '@_specific-use': 'web' })]),
      );
      const directMedia = articleWithFig(
        el('media', [], { '@_xlink:href': 'direct.mp4' }),
        el('alternatives', [graphic('wrapped.jpg', { '@_specific-use': 'web' })]),
      );

      expect(extractPmcAssets(direct)[0]?.href).toBe('direct.jpg');
      expect(extractPmcAssets(directMedia)[0]?.href).toBe('direct.mp4');
    });

    it('reports no href when neither the figure nor its <alternatives> holds a pointer', () => {
      // Characterization: an <alternatives> of renderings that name no file
      // still leaves the figure without an href — nothing is fabricated.
      const article = articleWithFig(
        el('label', [t('Figure 3')]),
        el('caption', [el('p', [t('Schematic.')])]),
        el('alternatives', [texMath('x^2'), el('textual-form', [t('A parabola.')])]),
      );

      expect(extractPmcAssets(article)).toEqual([
        {
          assetType: 'figure',
          id: 'Fig1',
          label: 'Figure 3',
          caption: 'Schematic.',
          sectionTitle: 'Results',
        },
      ]);
    });
  });
});

describe('an asset deposited inside another', () => {
  const inResults = (body: string) =>
    jatsArticle(articleXml('', `<sec><title>Results</title>${body}</sec>`));

  /** PMC13249424 Figure 1, its captions shortened: an eLife figure supplement. */
  const FIGURE_WITH_SUPPLEMENTS =
    '<fig position="float" id="fig1"><label>Figure 1.</label><caption><title>Olfactory responses.</title><p>Recorded areas.</p></caption><graphic xlink:href="elife-103373-fig1.jpg"/>' +
    '<p content-type="supplemental-figure"><fig position="anchor" id="fig1s1" specific-use="child-fig"><label>Figure 1—figure supplement 1.</label><caption><title>Experimental protocol.</title></caption><graphic xlink:href="elife-103373-fig1-figsupp1.jpg"/></fig></p>' +
    '<p content-type="supplemental-figure"><fig position="anchor" id="fig1s2" specific-use="child-fig"><label>Figure 1—figure supplement 2.</label><graphic xlink:href="elife-103373-fig1-figsupp2.jpg"/></fig></p></fig>';

  it('returns a figure’s supplements after it, in the same section (PMC13249424)', () => {
    const next =
      '<fig id="fig2"><label>Figure 2.</label><graphic xlink:href="elife-103373-fig2.jpg"/></fig>';
    const article = inResults(`<p>Odors evoked spikes.</p>${FIGURE_WITH_SUPPLEMENTS}${next}`);

    expect(extractPmcAssets(article)).toEqual([
      {
        assetType: 'figure',
        id: 'fig1',
        label: 'Figure 1',
        caption: 'Olfactory responses. Recorded areas.',
        sectionTitle: 'Results',
        href: 'elife-103373-fig1.jpg',
      },
      {
        assetType: 'figure',
        id: 'fig1s1',
        label: 'Figure 1—figure supplement 1',
        caption: 'Experimental protocol.',
        sectionTitle: 'Results',
        href: 'elife-103373-fig1-figsupp1.jpg',
      },
      {
        assetType: 'figure',
        id: 'fig1s2',
        label: 'Figure 1—figure supplement 2',
        sectionTitle: 'Results',
        href: 'elife-103373-fig1-figsupp2.jpg',
      },
      {
        assetType: 'figure',
        id: 'fig2',
        label: 'Figure 2',
        sectionTitle: 'Results',
        href: 'elife-103373-fig2.jpg',
      },
    ]);
    // The outer figure's marker stands for the group; the prose is otherwise as before.
    expect(parsePmcArticle(article).sections[0]?.text).toBe(
      'Odors evoked spikes.\n\n[Figure: Figure 1]\n\n[Figure: Figure 2]',
    );
  });

  it('reaches source data in the caption of a supplement, three levels deep (PMC9213002)', () => {
    const article = inResults(
      '<fig id="fig3"><label>Figure 3.</label><caption><title>Alignment.</title></caption><graphic xlink:href="fig3.jpg"/>' +
        '<p content-type="supplemental-figure"><fig id="fig3s1"><label>Figure 3—figure supplement 1.</label><caption><title>Cross-modality alignments.</title>' +
        '<p>\n<supplementary-material id="fig3s1sdata1"><label>Figure 3—figure supplement 1—source data 1.</label><caption><title>Bean stage.</title></caption><media xlink:href="fig3-figsupp1-data1.zip"/></supplementary-material>\n</p>' +
        '</caption><graphic xlink:href="fig3-figsupp1.jpg"/></fig></p></fig>',
    );

    expect(extractPmcAssets(article).map((a) => [a.assetType, a.id, a.caption, a.href])).toEqual([
      ['figure', 'fig3', 'Alignment.', 'fig3.jpg'],
      [
        'figure',
        'fig3s1',
        'Cross-modality alignments. [Supplementary: Figure 3—figure supplement 1—source data 1]',
        'fig3-figsupp1.jpg',
      ],
      ['supplementary-material', 'fig3s1sdata1', 'Bean stage.', 'fig3-figsupp1-data1.zip'],
    ]);
  });

  it.each([
    [
      'a paragraph (PMC13554608)',
      '<supplementary-material id="s1"><p>\n<fig id="v1"><media xlink:href="video.mov"/></fig>\n</p></supplementary-material>',
    ],
    [
      'its caption (PMC13530966)',
      '<supplementary-material id="s1"><caption><p>\n<fig id="v1"><media xlink:href="video.mov"/></fig>\n</p></caption></supplementary-material>',
    ],
  ])('reads a file wrapped in a bare <fig> in %s as the file of the item', (_where, xml) => {
    expect(extractPmcAssets(inResults(xml)).map((a) => [a.assetType, a.id, a.href])).toEqual([
      ['supplementary-material', 's1', 'video.mov'],
    ]);
  });

  it('names no section for a supplement in a <floats-group>, like its figure', () => {
    const article = jatsArticle(
      `<article><front><article-meta/></front><body><sec><title>Results</title><p>Text.</p></sec></body><floats-group>${FIGURE_WITH_SUPPLEMENTS}</floats-group></article>`,
    );
    expect(extractPmcAssets(article).map((a) => [a.id, a.sectionTitle])).toEqual([
      ['fig1', undefined],
      ['fig1s1', undefined],
      ['fig1s2', undefined],
    ]);
  });

  it('returns a table inside a figure, and a figure inside a table, once each', () => {
    const table = (id: string, cell: string) =>
      `<table-wrap id="${id}"><table><tbody><tr><td>${cell}</td></tr></tbody></table></table-wrap>`;
    const article = inResults(
      `<fig id="f1"><graphic xlink:href="f1.jpg"/><p>${table('t1', '149')}</p></fig>${table('t2', '<fig id="f2"><graphic xlink:href="f2.jpg"/></fig>')}`,
    );
    expect(extractPmcAssets(article).map((a) => a.id)).toEqual(['f1', 'f2']);
    expect(extractPmcTables(article).map((tb) => [tb.id, tb.rows.length])).toEqual([
      ['t1', 1],
      ['t2', 1],
    ]);
  });
});

describe('the text deposited beside a figure or supplementary file (#372)', () => {
  /** The assets of one untitled-section article holding `xml`, a captured element unless a test says otherwise. */
  const assetsIn = (xml: string) =>
    extractPmcAssets(jatsArticle(articleXml('', `<sec>${xml}</sec>`)));

  /** A `<fig>` labelled `Fig. 1` with the caption `Cohort flow.`, around the given children. */
  const figure = (children: string, label = 'Fig. 1') =>
    `<fig id="f1"><label>${label}</label><caption><p>Cohort flow.</p></caption>${children}</fig>`;

  describe('alt text and long descriptions', () => {
    it('reads both off the <fig>, and ends the caption with every <attrib> (PMC13816120)', () => {
      expect(
        assetsIn(
          '<fig position="float" id="f0003" fig-type="figure" orientation="portrait"><label>Figure 3</label><caption><p>Adjusted associations with LNG-IUS malposition within 1 year.</p></caption><long-desc>A forest plot listing variables with aHR (95 percent CI) and P value, plotted against hazard ratio. Postabortion insertion: 0.91 (0.53 to 1.57), P value 0.729.</long-desc><alt-text>A forest plot of aHR values for LNG-IUS malposition predictors, with confidence intervals and P values.</alt-text><graphic xmlns:xlink="http://www.w3.org/1999/xlink" content-type="print-only" position="float" orientation="portrait" xlink:href="IJWH-18-660337-g0003.webp"/><attrib><bold>Notes</bold>: Forest plot of aHRs and 95% CIs from Model A (1 year). Uterine volume was analyzed per 10 mL increase. Vertical reference line indicates HR=1.0. Red markers indicate P&lt;0.05.</attrib><attrib><bold>Abbreviations</bold>: aHR, adjusted hazard ratio; CI, confidence interval.</attrib></fig>',
        ),
      ).toEqual([
        {
          assetType: 'figure',
          id: 'f0003',
          label: 'Figure 3',
          caption:
            'Adjusted associations with LNG-IUS malposition within 1 year. Notes: Forest plot of aHRs and 95% CIs from Model A (1 year). Uterine volume was analyzed per 10 mL increase. Vertical reference line indicates HR=1.0. Red markers indicate P<0.05. Abbreviations: aHR, adjusted hazard ratio; CI, confidence interval.',
          href: 'IJWH-18-660337-g0003.webp',
          altText:
            'A forest plot of aHR values for LNG-IUS malposition predictors, with confidence intervals and P values.',
          longDescription:
            'A forest plot listing variables with aHR (95 percent CI) and P value, plotted against hazard ratio. Postabortion insertion: 0.91 (0.53 to 1.57), P value 0.729.',
        },
      ]);
    });

    it('reads both off the <graphic> the href comes from, and says the deposit marks them machine-generated (PMC13883115)', () => {
      expect(
        assetsIn(
          '<fig position="float" id="zoi261305f2" fig-type="figure" orientation="portrait"><label>Figure 2. </label><caption><title>Bar Graphs of Mean Change</title></caption><graphic xmlns:xlink="http://www.w3.org/1999/xlink" position="float" orientation="portrait" xlink:href="jamanetwopen-e2649504-g002.webp"><alt-text content-type="machine-generated">Two-panel bar charts of DASH score change and systolic blood pressure change.</alt-text><long-desc content-type="machine-generated">Two side-by-side panels labeled A and B. At week 12, an orange bar rises to about zero point six seven.</long-desc></graphic></fig>',
        ),
      ).toEqual([
        {
          assetType: 'figure',
          id: 'zoi261305f2',
          label: 'Figure 2',
          caption: 'Bar Graphs of Mean Change',
          href: 'jamanetwopen-e2649504-g002.webp',
          altText: 'Two-panel bar charts of DASH score change and systolic blood pressure change.',
          longDescription:
            'Two side-by-side panels labeled A and B. At week 12, an orange bar rises to about zero point six seven.',
          descriptionMachineGenerated: true,
        },
      ]);
    });

    it.each([
      ['no content-type', '<alt-text>Flow of 116 subjects.</alt-text>'],
      [
        'another content-type (PMC13812863)',
        '<alt-text content-type="Alt Text">Flow of 116 subjects.</alt-text>',
      ],
    ])('leaves the machine-generated field out for %s', (_case, altText) => {
      const [asset] = assetsIn(figure(altText));
      expect(asset?.altText).toBe('Flow of 116 subjects.');
      expect(asset).not.toHaveProperty('descriptionMachineGenerated');
    });

    it.each([
      ['alt text', ' content-type="machine-generated"', ''],
      ['long description', '', ' content-type="machine-generated"'],
    ])('sets it when only the %s is marked', (_case, altMark, longMark) => {
      const [asset] = assetsIn(
        figure(`<alt-text${altMark}>Flow.</alt-text><long-desc${longMark}>Two arms.</long-desc>`),
      );
      expect(asset).toMatchObject({
        altText: 'Flow.',
        longDescription: 'Two arms.',
        descriptionMachineGenerated: true,
      });
    });

    it('prefers the text on the <fig> to the text on its <graphic>', () => {
      const [asset] = assetsIn(
        figure(
          '<alt-text>On the figure.</alt-text><graphic><alt-text content-type="machine-generated">On the graphic.</alt-text><long-desc>Only on the graphic.</long-desc></graphic>',
        ),
      );
      expect(asset?.altText).toBe('On the figure.');
      expect(asset?.longDescription).toBe('Only on the graphic.');
      // The marked text is not the text returned, so nothing here is machine-generated.
      expect(asset).not.toHaveProperty('descriptionMachineGenerated');
    });

    it('reads a figure holding <alternatives> from itself, else from the rendering its href names (PMC13761380)', () => {
      const alternatives = (web = '', print = '') =>
        `<alternatives><graphic specific-use="print-only" xlink:href="F1_PB.webp">${print}</graphic><graphic specific-use="web-only" xlink:href="F1_OC.webp">${web}</graphic></alternatives>`;
      const own = assetsIn(figure(`<alt-text>On the figure.</alt-text>${alternatives()}`))[0];
      expect(own).toMatchObject({ altText: 'On the figure.', href: 'F1_OC.webp' });
      const wrapped = assetsIn(
        figure(alternatives('<alt-text>Web copy.</alt-text>', '<alt-text>Print copy.</alt-text>')),
      )[0];
      expect(wrapped).toMatchObject({ altText: 'Web copy.', href: 'F1_OC.webp' });
    });

    it('describes only the file it points at when a figure deposits several graphics', () => {
      const graphics = (first: string, second: string) =>
        assetsIn(
          figure(
            `<graphic xlink:href="f1a.webp">${first}</graphic><graphic xlink:href="f1b.webp">${second}</graphic>`,
          ),
        )[0];
      expect(
        graphics('<alt-text>Panel A.</alt-text>', '<alt-text>Panel B.</alt-text>'),
      ).toMatchObject({ href: 'f1a.webp', altText: 'Panel A.' });
      const second = graphics('', '<alt-text>Panel B.</alt-text>');
      expect(second?.href).toBe('f1a.webp');
      expect(second).not.toHaveProperty('altText');
    });

    it('reads source line breaks as spaces and an empty element as no text (PMC13596876)', () => {
      expect(
        assetsIn(
          figure(
            '<alt-text>\n</alt-text><long-desc>\nHydrogen peroxide (H\n2\nO\n2) in the aorta (E<sub>max</sub>).\n</long-desc>',
          ),
        ),
      ).toEqual([
        {
          assetType: 'figure',
          id: 'f1',
          label: 'Fig. 1',
          caption: 'Cohort flow.',
          longDescription: 'Hydrogen peroxide (H 2 O 2) in the aorta (Emax).',
        },
      ]);
    });
  });

  describe('alt text that repeats the entry', () => {
    it.each([
      ['the label (PMC6424015)', 'Fig. 1', 'Fig. 1'],
      ['the label with the delimiter `label` drops', 'Figure 1.', 'Figure 1.'],
      ['the label without that delimiter', 'Figure 1 |', 'Figure 1'],
      ['the label in another case and spacing', 'Fig. 1', ' FIG.\n1 '],
      ['the caption (PMC13852198)', 'Fig. 1', 'Cohort flow.'],
      ['the caption without its final period', 'Fig. 1', 'Cohort flow'],
    ])('leaves out %s', (_case, label, altText) => {
      const [asset] = assetsIn(figure(`<alt-text>${altText}</alt-text>`, label));
      expect(asset?.caption).toBe('Cohort flow.');
      expect(asset).not.toHaveProperty('altText');
    });

    it.each([
      ['a stub (PMC13690585)', 'Fig 1 dummy alt text'],
      ['the label under another abbreviation (PMC13681667)', 'Figure 1'],
      ['another figure’s label', 'Fig. 11'],
      ['the caption with more after it', 'Cohort flow. 116 enrolled.'],
      ['one word of the caption', 'Cohort'],
    ])('keeps %s', (_case, altText) => {
      expect(assetsIn(figure(`<alt-text>${altText}</alt-text>`))[0]?.altText).toBe(altText);
    });

    it('reads the caption whole, title and paragraphs, and before its notes', () => {
      const withTitle = (altText: string) =>
        assetsIn(
          `<fig><caption><title>Trial profile.</title><p>Two arms.</p></caption><alt-text>${altText}</alt-text><attrib>Source: registry.</attrib></fig>`,
        )[0];
      expect(withTitle('Trial profile. Two arms.')).toEqual({
        assetType: 'figure',
        caption: 'Trial profile. Two arms. Source: registry.',
      });
      expect(withTitle('Trial profile.')?.altText).toBe('Trial profile.');
    });

    it('leaves out alt text repeating a statement that stands in for the caption', () => {
      expect(
        assetsIn(
          '<fig><statement><p>PSC grade.</p></statement><alt-text>PSC grade.</alt-text></fig>',
        ),
      ).toEqual([{ assetType: 'figure', caption: 'PSC grade.' }]);
    });

    it('drops the machine-generated mark with the text that carried it', () => {
      const marked = '<alt-text content-type="machine-generated">Fig. 1</alt-text>';
      expect(assetsIn(figure(marked))[0]).not.toHaveProperty('descriptionMachineGenerated');
      const described = assetsIn(figure(`${marked}<long-desc>Two arms.</long-desc>`))[0];
      expect(described?.longDescription).toBe('Two arms.');
      expect(described).not.toHaveProperty('descriptionMachineGenerated');
    });
  });

  describe('figure notes', () => {
    it('takes a <statement> as the caption of a figure that has none (PMC4715392)', () => {
      expect(
        assetsIn(
          '<fig id="F5" orientation="portrait" position="float"><label>\nFig. 5\n</label><graphic xmlns:xlink="http://www.w3.org/1999/xlink" position="float" orientation="portrait" xlink:href="MJIRI-29-251-g005.jpg"/><statement><p>Average percentage of respondents giving their PSC grade</p></statement></fig>',
        ),
      ).toEqual([
        {
          assetType: 'figure',
          id: 'F5',
          label: 'Fig. 5',
          caption: 'Average percentage of respondents giving their PSC grade',
          href: 'MJIRI-29-251-g005.jpg',
        },
      ]);
    });

    it('ends the caption with a footnote deposited in a <p> of the figure (PMC13884711)', () => {
      expect(
        assetsIn(
          '<fig position="float" id="sch4" fig-type="scheme" orientation="portrait"><label>4</label><caption><title>Proposed Rationale<xref rid="sch4-fn1" ref-type="fn"/>\n</title></caption><graphic xmlns:xlink="http://www.w3.org/1999/xlink" id="gr4" position="float" orientation="portrait" xlink:href="ja6c21008_0004.webp"/><p>\n<fn id="sch4-fn1"><label>a</label><p>DHP = dihydropyridine.</p></fn>\n</p></fig>',
        )[0]?.caption,
      ).toBe('Proposed Rationale a DHP = dihydropyridine.');
    });

    it('joins notes in source order after the caption, wherever the caption sits', () => {
      expect(
        assetsIn(
          '<fig><attrib>Source: registry.</attrib><statement><title>Theorem 1</title><p>First.</p><p>Second.</p></statement><graphic xlink:href="a.jpg"><caption><p>On the graphic.</p></caption></graphic><attrib>CI, confidence interval.</attrib></fig>',
        )[0]?.caption,
      ).toBe('On the graphic. Source: registry. Theorem 1 First. Second. CI, confidence interval.');
    });

    it('leaves the section text as it was: the marker, and nothing the entry carries', () => {
      const { sections } = parsePmcArticle(
        jatsArticle(
          articleXml(
            '',
            `<sec><title>Results</title><p>Enrolment closed.</p>${figure('<alt-text>Flow of 116 subjects.</alt-text><long-desc>Two arms.</long-desc><attrib>Source: registry.</attrib>')}<disp-quote><p>Quoted.</p><attrib>Carson, 1962</attrib></disp-quote></sec>`,
          ),
        ),
      );
      expect(sections).toEqual([
        {
          title: 'Results',
          text: 'Enrolment closed.\n\n[Figure: Fig. 1]\n\n> Quoted.\n> — Carson, 1962',
        },
      ]);
    });
  });

  describe('a figure nested inside a figure', () => {
    /** eLife's figure-supplement shape (PMC13249424), with text on each nested figure. */
    const supplement = (id: string, inner = '') =>
      `<p content-type="supplemental-figure"><fig id="${id}" specific-use="child-fig"><label>Figure 1—figure supplement 1.</label><caption><title>Child caption.</title></caption><alt-text content-type="machine-generated">Child alt text.</alt-text><long-desc>Child long description.</long-desc><graphic xlink:href="${id}.jpg"/><attrib>Child note.</attrib>${inner}</fig></p>`;

    it.each([
      ['one level down', supplement('fig1s1')],
      ['two levels down', supplement('fig1s1', supplement('fig1s2'))],
      ['beside each other', supplement('fig1s1') + supplement('fig1s2')],
    ])('leaves the parent without the text of one %s', (_case, nested) => {
      const parent = assetsIn(
        `<fig id="fig1"><label>Figure 1.</label><caption><title>Olfactory responses.</title></caption><graphic xlink:href="fig1.jpg"/>${nested}</fig>`,
      ).find((asset) => asset.id === 'fig1');
      expect(parent).toEqual({
        assetType: 'figure',
        id: 'fig1',
        label: 'Figure 1',
        caption: 'Olfactory responses.',
        href: 'fig1.jpg',
      });
    });

    it('keeps the parent’s own note from a <p> that also holds a nested figure', () => {
      const parent = assetsIn(
        figure(`<p>a Adapted from ref 9.<fig id="f1s1"><label>S1</label></fig></p>`),
      ).find((asset) => asset.id === 'f1');
      expect(parent?.caption).toBe('Cohort flow. a Adapted from ref 9.');
    });
  });

  describe('supplementary files', () => {
    it('takes the <p> of an uncaptioned file as its caption (PMC13815748)', () => {
      expect(
        assetsIn(
          '<supplementary-material id="app1" position="float" content-type="local-data" orientation="portrait"><label>Multimedia Appendix 1</label><p>Guide Groups and Interviews – Lived Experience.</p><media xmlns:xlink="http://www.w3.org/1999/xlink" xlink:href="rehab_v13i1e97602_app1.docx" xlink:title="DOCX File , 197 KB" id="d103e1241" position="anchor" orientation="portrait"/></supplementary-material>',
        ),
      ).toEqual([
        {
          assetType: 'supplementary-material',
          id: 'app1',
          label: 'Multimedia Appendix 1',
          caption: 'Guide Groups and Interviews – Lived Experience.',
          href: 'rehab_v13i1e97602_app1.docx',
        },
      ]);
    });

    it.each([
      ['on the element (PMC13815254)', '<caption><title>Data S1</title></caption>', ''],
      ['on the <media>', '', '<caption><title>Data S1</title></caption>'],
    ])('keeps a caption deposited %s without the <p> beside it', (_case, own, onMedia) => {
      expect(
        assetsIn(
          `<supplementary-material>${own}<media xlink:href="s1.docx">${onMedia}</media><p>Supplemental material, s1 for the article.</p></supplementary-material>`,
        )[0]?.caption,
      ).toBe('Data S1');
    });

    it('joins several paragraphs with a space, and reads an empty <caption> as none', () => {
      expect(
        assetsIn(
          '<supplementary-material><caption/><p>Raw data.</p><p>Units are mg.</p></supplementary-material>',
        )[0]?.caption,
      ).toBe('Raw data. Units are mg.');
    });

    it.each([
      [
        'other supplementary files (PMC12699793)',
        '<supplementary-material><label>Data S1</label><caption><p>Counts.</p></caption></supplementary-material>',
      ],
      ['a figure (PMC13554608)', '<fig><label>Video 1</label><media xlink:href="v1.mov"/></fig>'],
      [
        'a link to the file (PMC13492543)',
        '<inline-supplementary-material xlink:href="s1.pdf"/>',
        's1.pdf',
      ],
      ['nothing', ''],
    ])('gives no caption to a wrapper whose <p> holds only %s', (_case, held, href?: string) => {
      const [wrapper] = assetsIn(
        `<supplementary-material id="wrap"><p>\n${held}\n</p></supplementary-material>`,
      );
      expect(wrapper).toEqual({ assetType: 'supplementary-material', id: 'wrap', href });
    });

    it('returns no alt text for a supplementary file (PMC6661399)', () => {
      expect(
        assetsIn(
          '<supplementary-material><caption><title>S1 Table - Kafta Humera data</title></caption><media xlink:href="s1.csv"><alt-text>S1 Table</alt-text></media></supplementary-material>',
        ),
      ).toEqual([
        {
          assetType: 'supplementary-material',
          caption: 'S1 Table - Kafta Humera data',
          href: 's1.csv',
        },
      ]);
    });
  });

  it('leaves a table as it was: no alt text, its <attrib> in the footnotes (PMC13623392)', () => {
    expect(
      extractPmcTables(
        jatsArticle(
          articleXml(
            '',
            '<sec><table-wrap id="t2"><label>Table 2</label><caption><title>Results from factor analysis</title></caption><alt-text>Table 2</alt-text><table><tbody><tr><td>1</td><td>3.835</td></tr></tbody></table><table-wrap-foot><attrib>\n<italic toggle="yes">KMO - Kaiser-Meyer-Olkin measure of sampling adequacy.</italic>\n</attrib></table-wrap-foot></table-wrap></sec>',
          ),
        ),
      ),
    ).toEqual([
      {
        id: 't2',
        label: 'Table 2',
        caption: 'Results from factor analysis',
        headerRowCount: 0,
        rows: [['1', '3.835']],
        footnotes: 'KMO - Kaiser-Meyer-Olkin measure of sampling adequacy.',
      },
    ]);
  });
});

describe('extractReferences', () => {
  it('returns empty for undefined', () => {
    expect(extractReferences(undefined)).toEqual([]);
  });

  it('extracts mixed-citation references', () => {
    const back = el('back', [
      el('ref-list', [
        el(
          'ref',
          [el('label', [t('1')]), el('mixed-citation', [t('Smith J et al. Nature 2024.')])],
          { '@_id': 'ref1' },
        ),
      ]),
    ]);
    const refs = extractReferences(back);
    expect(refs).toHaveLength(1);
    expect(refs[0]?.id).toBe('ref1');
    expect(refs[0]?.label).toBe('1');
    expect(refs[0]?.citation).toBe('Smith J et al. Nature 2024.');
  });

  it('falls back to element-citation', () => {
    const back = el('back', [
      el('ref-list', [el('ref', [el('element-citation', [t('Citation text here.')])])]),
    ]);
    const refs = extractReferences(back);
    expect(refs).toHaveLength(1);
    expect(refs[0]?.citation).toBe('Citation text here.');
  });

  it('skips references without citation text', () => {
    const back = el('back', [
      el('ref-list', [
        el('ref', [el('label', [t('1')])]),
        el('ref', [el('mixed-citation', [t('   ')])]),
      ]),
    ]);

    expect(extractReferences(back)).toEqual([]);
  });

  it('extracts references wrapped in citation-alternatives, preferring mixed-citation (regression #66)', () => {
    // <ref id="CR15"><citation-alternatives><element-citation/><mixed-citation/></citation-alternatives></ref>
    // — the AlphaFold (PMC8371605) shape that previously dropped 64 of 84 refs.
    const back = el('back', [
      el('ref-list', [
        el(
          'ref',
          [
            el('label', [t('15')]),
            el('citation-alternatives', [
              el('element-citation', [t('Structured citation form.')]),
              el('mixed-citation', [t('Jumper J, et al. Nature. 2021;596:583-9.')]),
            ]),
          ],
          { '@_id': 'CR15' },
        ),
        // a direct mixed-citation ref still works alongside wrapped ones
        el('ref', [el('mixed-citation', [t('Direct ref. Science. 2020.')])], { '@_id': 'CR16' }),
      ]),
    ]);
    const refs = extractReferences(back);
    expect(refs).toHaveLength(2);
    expect(refs[0]?.id).toBe('CR15');
    expect(refs[0]?.label).toBe('15');
    // prefers the readable mixed-citation form inside citation-alternatives
    expect(refs[0]?.citation).toBe('Jumper J, et al. Nature. 2021;596:583-9.');
    expect(refs[1]?.id).toBe('CR16');
    expect(refs[1]?.citation).toBe('Direct ref. Science. 2020.');
  });

  it('falls back to element-citation inside citation-alternatives when no mixed form exists', () => {
    const back = el('back', [
      el('ref-list', [
        el('ref', [el('citation-alternatives', [el('element-citation', [t('Element only.')])])], {
          '@_id': 'CR1',
        }),
      ]),
    ]);
    const refs = extractReferences(back);
    expect(refs).toHaveLength(1);
    expect(refs[0]?.citation).toBe('Element only.');
  });

  it('renders structured element-citation fields with separators, pages verbatim (regression #69)', () => {
    // PMC12973387 (Elsevier deposit) ships <element-citation> only. Its child
    // elements carry no punctuation, so the old flat textContent() ran every
    // field together (DomanJ.L.…editorsCell18618…) and <lpage>4002.e26</lpage>
    // coerced upstream to 4.002e+29. Authors must separate, fields must space,
    // typed pub-ids must label, page tokens must survive verbatim.
    const back = el('back', [
      el('ref-list', [
        el(
          'ref',
          [
            el('label', [t('2')]),
            el('element-citation', [
              el(
                'person-group',
                [
                  el('name', [el('surname', [t('Doman')]), el('given-names', [t('J.L.')])]),
                  el('name', [el('surname', [t('Pandey')]), el('given-names', [t('S.')])]),
                ],
                { '@_person-group-type': 'author' },
              ),
              el('article-title', [t('Phage-assisted evolution yields compact prime editors')]),
              el('source', [t('Cell')]),
              el('volume', [t('186')]),
              el('issue', [t('18')]),
              el('year', [t('2023')]),
              el('fpage', [t('3983')]),
              el('lpage', [t('4002.e26')]),
              el('pub-id', [t('37657419')], { '@_pub-id-type': 'pmid' }),
              el('pub-id', [t('10.1016/j.cell.2023.07.039')], { '@_pub-id-type': 'doi' }),
              el('pub-id', [t('PMC10482982')], { '@_pub-id-type': 'pmcid' }),
            ]),
          ],
          { '@_id': 'bib2' },
        ),
      ]),
    ]);

    const refs = extractReferences(back);
    expect(refs).toHaveLength(1);
    expect(refs[0]?.id).toBe('bib2');
    // Volume(issue) and the page range read as they print (#209), page tokens verbatim.
    expect(refs[0]?.citation).toBe(
      'Doman J.L., Pandey S. Phage-assisted evolution yields compact prime editors Cell 186(18) 2023 3983–4002.e26 PMID 37657419 DOI 10.1016/j.cell.2023.07.039 PMCID PMC10482982',
    );
    // Acceptance invariants from the issue:
    expect(refs[0]?.citation).not.toMatch(/e\+\d+/); // no scientific-notation page
    expect(refs[0]?.citation).not.toContain('DomanJ.L.'); // authors not run together
  });

  /** Wrap `children` as the sole `<mixed-citation>` of a single `<ref>`. */
  function mixedRef(children: JatsNode[], id = 'R1'): JatsNode {
    return el('back', [
      el('ref-list', [el('ref', [el('mixed-citation', children)], { '@_id': id })]),
    ]);
  }

  it('separates and labels two adjacent zero-gap pub-ids (regression #115)', () => {
    // PMC11391094 ref C37: `doi:<pub-id doi/><pub-id pmid/>` — the literal
    // `doi:` prefix must not be double-labeled, and the PMID must not fuse onto
    // the DOI.
    const refs = extractReferences(
      mixedRef(
        [
          el('source', [t('Clin Exp Allergy')]),
          t(' 2020; 50: 1267–1269. doi:'),
          el('pub-id', [t('10.1111/cea.13720')], { '@_pub-id-type': 'doi' }),
          el('pub-id', [t('32762056')], { '@_pub-id-type': 'pmid' }),
          t('\n'),
        ],
        'C37',
      ),
    );

    expect(refs[0]?.citation).toBe(
      'Clin Exp Allergy 2020; 50: 1267–1269. doi:10.1111/cea.13720 PMID 32762056',
    );
    expect(refs[0]?.citation).not.toContain('1372032762056');
  });

  it('separates and labels three adjacent zero-gap pub-ids (regression #115)', () => {
    // PMC8371605 ref CR1: DOI + PMCID + PMID run together with zero-length gaps.
    const refs = extractReferences(
      mixedRef(
        [
          t('Thompson, M. C. Advances in methods. '),
          el('italic', [t('F1000Res')], { '@_toggle': 'yes' }),
          t('. '),
          el('bold', [t('9')]),
          t(', 667 (2020).'),
          el('pub-id', [t('10.12688/f1000research.25097.1')], { '@_pub-id-type': 'doi' }),
          el('pub-id', [t('PMC7333361')], { '@_pub-id-type': 'pmcid' }),
          el('pub-id', [t('32676184')], { '@_pub-id-type': 'pmid' }),
        ],
        'CR1',
      ),
    );

    expect(refs[0]?.citation).toBe(
      'Thompson, M. C. Advances in methods. F1000Res. 9, 667 (2020). DOI 10.12688/f1000research.25097.1 PMCID PMC7333361 PMID 32676184',
    );
    expect(refs[0]?.citation).not.toContain('25097.1PMC733336132676184');
  });

  it('separates an inserted label from the prose it follows (regression #115)', () => {
    // Cochrane style: the DOI carries a literal `[DOI: ` prefix and the PMID
    // follows the closing bracket with no gap. The prefixed id keeps its own
    // spacing byte-for-byte; the label this renderer inserts gets separated from
    // the `]` so it does not read as one token.
    const refs = extractReferences(
      mixedRef([
        el('source', [t('Journal of Pediatrics')]),
        el('year', [t('2011')]),
        t(':'),
        el('fpage', [t('119')]),
        t('. [DOI: '),
        el('pub-id', [t('10.1016/j.jpeds.2010.07.021')], { '@_pub-id-type': 'doi' }),
        t(']'),
        el('pub-id', [t('20850761')], { '@_pub-id-type': 'pmid' }),
      ]),
    );

    expect(refs[0]?.citation).toBe(
      'Journal of Pediatrics 2011:119. [DOI: 10.1016/j.jpeds.2010.07.021] PMID 20850761',
    );
  });

  it('collapses a whitespace-only gap between pub-ids to one space (regression #115)', () => {
    const refs = extractReferences(
      mixedRef([
        t('Ref. '),
        el('pub-id', [t('31235882')], { '@_pub-id-type': 'pmid' }),
        t('\n'),
        el('pub-id', [t('10.1038/s41592-019-0437-4')], { '@_pub-id-type': 'doi' }),
      ]),
    );

    expect(refs[0]?.citation).toBe('Ref. PMID 31235882 DOI 10.1038/s41592-019-0437-4');
  });

  it('spaces a zero-gap italic title against a bold volume (regression #123)', () => {
    // PMC8371605 ref CR7: `<italic>Nat. Methods</italic><bold>16</bold>, …`.
    const refs = extractReferences(
      mixedRef(
        [
          t('Steinegger, M. Protein-level assembly. '),
          el('italic', [t('Nat. Methods')], { '@_toggle': 'yes' }),
          el('bold', [t('16')]),
          t(', 603–606 (2019).'),
          el('pub-id', [t('31235882')], { '@_pub-id-type': 'pmid' }),
        ],
        'CR7',
      ),
    );

    expect(refs[0]?.citation).toBe(
      'Steinegger, M. Protein-level assembly. Nat. Methods 16, 603–606 (2019). PMID 31235882',
    );
    expect(refs[0]?.citation).not.toContain('Nat. Methods16');
  });

  it('separates a zero-gap surname and given-names inside a bare <name> (regression #124)', () => {
    // PMC7250045 ref R1: `<name><surname>Nybakken</surname><given-names>JW</given-names></name>`
    // is a direct child of the mixed-citation, with zero characters between the
    // two parts. All 1150 <name> authors in that record share the shape.
    const refs = extractReferences(
      mixedRef([
        el('name', [el('surname', [t('Nybakken')]), el('given-names', [t('JW')])], {
          '@_name-style': 'western',
        }),
        t('\n'),
        el('source', [t('Marine Biology: An Ecological Approach')]),
        t(', '),
        el('edition', [t('4th ed.')]),
        t('; '),
        el('publisher-name', [t('Addison-Wessley Publishing')]),
        t(': '),
        el('publisher-loc', [t('Boston, MA')]),
        t(', '),
        el('year', [t('2001')]),
        t('.'),
      ]),
    );

    expect(refs[0]?.citation).toBe(
      'Nybakken JW Marine Biology: An Ecological Approach, 4th ed.; Addison-Wessley Publishing: Boston, MA, 2001.',
    );
    expect(refs[0]?.citation).not.toContain('NybakkenJW');
  });

  /**
   * PMC11391094 ref C37's author block. `separator` is the text node the source
   * carries between `<surname>` and `<given-names>` — a newline live, and empty
   * in the constructed zero-gap variant. Either way the rendered citation must
   * come out identical.
   */
  function personGroupRef(separator: string): JatsNode {
    const stringName = (surname: string, given: string) =>
      el(
        'string-name',
        separator
          ? [el('surname', [t(surname)]), t(separator), el('given-names', [t(given)])]
          : [el('surname', [t(surname)]), el('given-names', [t(given)])],
        { '@_name-style': 'western' },
      );

    return mixedRef(
      [
        el(
          'person-group',
          [
            stringName('Lommatzsch', 'M'),
            t(', '),
            stringName('Marchewski', 'H'),
            t(', '),
            stringName('Schwefel', 'G'),
            t(', '),
            el('etal', [t('et al.')]),
          ],
          { '@_person-group-type': 'author' },
        ),
        t('\n'),
        el('article-title', [
          t('Benralizumab strongly reduces blood basophils in severe eosinophilic asthma'),
        ]),
        t('. '),
        el('source', [t('Clin Exp Allergy')]),
        t(' 2020; 50: 1267–1269. doi:'),
        el('pub-id', [t('10.1111/cea.13720')], { '@_pub-id-type': 'doi' }),
        el('pub-id', [t('32762056')], { '@_pub-id-type': 'pmid' }),
        t('\n'),
      ],
      'C37',
    );
  }

  const C37_CITATION =
    'Lommatzsch M, Marchewski H, Schwefel G, et al. Benralizumab strongly reduces blood basophils in severe eosinophilic asthma. Clin Exp Allergy 2020; 50: 1267–1269. doi:10.1111/cea.13720 PMID 32762056';

  it('separates a zero-gap <string-name> nested in a <person-group> (regression #124)', () => {
    const refs = extractReferences(personGroupRef(''));
    expect(refs[0]?.citation).toBe(C37_CITATION);
    expect(refs[0]?.citation).not.toContain('LommatzschM');
  });

  it('leaves a <person-group> whose name parts carry source whitespace unchanged (regression #124)', () => {
    const refs = extractReferences(personGroupRef('\n'));
    expect(refs[0]?.citation).toBe(C37_CITATION);
  });

  it('leaves punctuated and text-adjacent transitions unchanged (regression #115)', () => {
    // Elements already separated by punctuation must render byte-identical, and
    // a zero-gap text→element transition (a footnote-style marker) must not gain
    // a space.
    const refs = extractReferences(
      mixedRef([
        el('string-name', [el('surname', [t('Lommatzsch')]), t(' '), el('given-names', [t('M')])]),
        t(', '),
        el('etal', [t('et al.')]),
        t(' '),
        el('article-title', [t('Benralizumab reduces basophils')]),
        t('. '),
        el('source', [t('Clin Exp Allergy')]),
        t('; '),
        el('volume', [t('50')]),
        t(': '),
        el('fpage', [t('1267')]),
        t('–'),
        el('lpage', [t('1269')]),
        t('.'),
        el('sup', [t('a')]),
      ]),
    );

    expect(refs[0]?.citation).toBe(
      'Lommatzsch M, et al. Benralizumab reduces basophils. Clin Exp Allergy; 50: 1267–1269.a',
    );
  });

  it('finds a ref-list nested at any depth, not just as a direct <back> child (regression #116)', () => {
    // PMC12973387's shape: no <back> at all — the list sits at
    // body/sec[References]/sec/ref-list.
    const article = el('article', [
      el('body', [
        el('sec', [el('title', [t('Introduction')]), el('p', [t('Intro text.')])]),
        el('sec', [
          el('title', [t('References')]),
          el('sec', [
            el('ref-list', [
              el('ref', [el('label', [t('1.')]), el('element-citation', [t('First reference.')])], {
                '@_id': 'bib1',
              }),
              el(
                'ref',
                [el('label', [t('2.')]), el('element-citation', [t('Second reference.')])],
                { '@_id': 'bib2' },
              ),
            ]),
          ]),
        ]),
      ]),
    ]);

    expect(extractReferences(article).map((r) => r.label)).toEqual(['1.', '2.']);
  });

  it('descends through a matched ref-list into a nested one (regression #116)', () => {
    const article = el('article', [
      el('back', [
        el('ref-list', [
          el('title', [t('References')]),
          el('ref', [el('mixed-citation', [t('Outer ref.')])], { '@_id': 'OUT1' }),
          el('ref-list', [
            el('title', [t('Further reading')]),
            el('ref', [el('mixed-citation', [t('Inner ref.')])], { '@_id': 'IN1' }),
          ]),
        ]),
      ]),
    ]);

    expect(extractReferences(article).map((r) => r.id)).toEqual(['OUT1', 'IN1']);
  });

  it('yields each reference once when <back> and <body> both carry a ref-list (regression #116)', () => {
    // Synthetic — not observed live, but the JATS DTD permits both containers.
    const ref = (id: string, citation: string) =>
      el('ref', [el('mixed-citation', [t(citation)])], { '@_id': id });
    const article = el('article', [
      el('body', [
        el('sec', [
          el('title', [t('Discussion')]),
          el('p', [t('Body text.')]),
          el('sec', [el('ref-list', [ref('R1', 'Alpha 2020.'), ref('R2', 'Beta 2021.')])]),
        ]),
      ]),
      el('back', [el('ref-list', [ref('R1', 'Alpha 2020.'), ref('R3', 'Gamma 2022.')])]),
    ]);

    const refs = extractReferences(article);
    expect(refs.map((r) => r.id)).toEqual(['R1', 'R2', 'R3']);
  });

  it('renders element-citation collab + etal author forms (regression #69)', () => {
    const back = el('back', [
      el('ref-list', [
        el(
          'ref',
          [
            el('element-citation', [
              el(
                'person-group',
                [el('collab', [t('The ENCODE Project Consortium')]), el('etal', [])],
                { '@_person-group-type': 'author' },
              ),
              el('source', [t('Nature')]),
              el('year', [t('2012')]),
            ]),
          ],
          { '@_id': 'bib9' },
        ),
      ]),
    ]);
    const refs = extractReferences(back);
    expect(refs[0]?.citation).toBe('The ENCODE Project Consortium, et al. Nature 2012');
  });
});

describe('parsePmcArticle', () => {
  it('parses a minimal JATS article', () => {
    const article = el(
      'article',
      [
        el('front', [
          el('article-meta', [
            el('article-id', [t('PMC1234567')], { '@_pub-id-type': 'pmcid' }),
            el('article-id', [t('12345')], { '@_pub-id-type': 'pmid' }),
            el('article-id', [t('10.1000/test')], { '@_pub-id-type': 'doi' }),
            el('title-group', [el('article-title', [t('Test Article Title')])]),
            el('contrib-group', [
              el(
                'contrib',
                [el('name', [el('surname', [t('Smith')]), el('given-names', [t('J')])])],
                { '@_contrib-type': 'author' },
              ),
            ]),
          ]),
        ]),
        el('body', [
          el('sec', [el('title', [t('Introduction')]), el('p', [t('Body text here.')])]),
        ]),
      ],
      { '@_article-type': 'research-article' },
    );

    const result = parsePmcArticle(article);
    expect(result.pmcId).toBe('PMC1234567');
    expect(result.pmid).toBe('12345');
    expect(result.doi).toBe('10.1000/test');
    expect(result.title).toBe('Test Article Title');
    expect(result.authors).toHaveLength(1);
    expect(result.sections).toHaveLength(1);
    expect(result.articleType).toBe('research-article');
    expect(result.pmcUrl).toBe('https://pmc.ncbi.nlm.nih.gov/articles/PMC1234567/');
    expect(result.pubmedUrl).toBe('https://pubmed.ncbi.nlm.nih.gov/12345/');
  });

  it('normalizes PMCID without PMC prefix', () => {
    const article = el('article', [
      el('front', [
        el('article-meta', [el('article-id', [t('1234567')], { '@_pub-id-type': 'pmc-uid' })]),
      ]),
    ]);
    const result = parsePmcArticle(article);
    expect(result.pmcId).toBe('PMC1234567');
  });

  it('reads the article version its XML names, and sets none when it names none (#381)', () => {
    // The ids of PMC10609652's own `<article-meta>`, as EFetch and Europe PMC both send them.
    const ids = [
      el('article-id', [t('PMC10609652')], { '@_pub-id-type': 'pmcid' }),
      el('article-id', [t('10609652')], { '@_pub-id-type': 'pmcaid' }),
      el('article-id', [t('12721622')], { '@_pub-id-type': 'pmcaiid' }),
    ];
    const version = el('article-id', [t('PMC10609652.2')], { '@_pub-id-type': 'pmcid-ver' });
    const read = (articleIds: JatsNode[]) =>
      parsePmcArticle(el('article', [el('front', [el('article-meta', articleIds)])]));

    expect(read([...ids, version])).toMatchObject({
      pmcId: 'PMC10609652',
      pmcVersionId: 'PMC10609652.2',
    });
    expect(read(ids)).not.toHaveProperty('pmcVersionId');
  });

  it('keeps mixed-content abstracts readable (regression for issue #19)', () => {
    // <abstract><p>Candidates include <italic>NF1</italic> and <italic>MED12</italic>, as well as <italic>NF2</italic>, <italic>CUL3</italic>.</p></abstract>
    const article = el('article', [
      el('front', [
        el('article-meta', [
          el('article-id', [t('PMC4089965')], { '@_pub-id-type': 'pmcid' }),
          el('abstract', [
            el('p', [
              t('Candidates include '),
              el('italic', [t('NF1')]),
              t(' and '),
              el('italic', [t('MED12')]),
              t(', as well as '),
              el('italic', [t('NF2')]),
              t(', '),
              el('italic', [t('CUL3')]),
              t('.'),
            ]),
          ]),
        ]),
      ]),
    ]);
    const result = parsePmcArticle(article);
    expect(result.abstract).toBe('Candidates include NF1 and MED12, as well as NF2, CUL3.');
  });

  it('joins abstract sections as "Title: text" blocks and paragraphs with one space (#134)', () => {
    // Characterization. This is the shape every record with one untyped
    // abstract already returns, and the selection rule must not disturb it:
    // sibling paragraphs inside a section separate by a single space, sections
    // by a blank line, and a section without a title contributes its prose bare.
    const article = el('article', [
      el('front', [
        el('article-meta', [
          el('article-id', [t('PMC900')], { '@_pub-id-type': 'pmcid' }),
          el('abstract', [
            el('sec', [
              el('title', [t('Background')]),
              el('p', [t('First paragraph.')]),
              el('p', [t('Second paragraph.')]),
            ]),
            el('sec', [el('p', [t('Untitled section prose.')])]),
          ]),
        ]),
      ]),
    ]);

    expect(parsePmcArticle(article).abstract).toBe(
      'Background: First paragraph. Second paragraph.\n\nUntitled section prose.',
    );
  });

  it('falls back to print publication dates and direct abstract text', () => {
    const article = el('article', [
      el('front', [
        el('article-meta', [
          el('article-id', [t('PMC100')], { '@_pub-id-type': 'pmcid' }),
          el('pub-date', [el('year', [t('2022')]), el('month', [t('11')]), el('day', [t('05')])], {
            '@_pub-type': 'ppub',
          }),
          el('abstract', [t('Plain abstract text.')]),
        ]),
      ]),
    ]);

    const result = parsePmcArticle(article);
    expect(result.publicationDate).toEqual({ year: '2022', month: '11', day: '05' });
    expect(result.abstract).toBe('Plain abstract text.');
  });

  it('prefers the untyped <abstract> over typed ones serialized before it (#134)', () => {
    // PMC13131449 and PMC13539245 deposit `graphical`, `author-highlights` and
    // the untyped abstract in that order, so reading the first one returned the
    // graphical abstract's 18-character title as the article's abstract and the
    // real one never reached the response.
    const article = el('article', [
      el('front', [
        el('article-meta', [
          el('article-id', [t('PMC13131449')], { '@_pub-id-type': 'pmcid' }),
          el(
            'abstract',
            [
              el('title', [t('Graphical abstract')]),
              el('fig', [el('graphic', [], { '@_xlink:href': 'ga.jpg' })], { '@_id': 'ga' }),
            ],
            { '@_abstract-type': 'graphical' },
          ),
          el('abstract', [el('p', [t('Highlight one.')])], {
            '@_abstract-type': 'author-highlights',
          }),
          el('abstract', [el('p', [t('The article’s own abstract.')])]),
        ]),
      ]),
    ]);

    expect(parsePmcArticle(article).abstract).toBe('The article’s own abstract.');
  });

  it('falls back to the first <abstract> when the record deposits no untyped one (#134)', () => {
    const article = el('article', [
      el('front', [
        el('article-meta', [
          el('article-id', [t('PMC901')], { '@_pub-id-type': 'pmcid' }),
          el('abstract', [el('p', [t('Executive summary prose.')])], {
            '@_abstract-type': 'executive-summary',
          }),
          el('abstract', [el('p', [t('Short form.')])], { '@_abstract-type': 'short' }),
        ]),
      ]),
    ]);

    expect(parsePmcArticle(article).abstract).toBe('Executive summary prose.');
  });

  it('lifts a <fig> and renders a <list> inside the chosen abstract (#134)', () => {
    // PMC13316352's graphical abstract reaches the output today through a
    // <p><fig><caption>, so the abstract arrives as a 453-character figure
    // caption. Inside the selected element the body walk's rule applies: the
    // caption belongs to assets[], and the figure leaves its marker behind.
    const article = el('article', [
      el('front', [
        el('article-meta', [
          el('article-id', [t('PMC13316352')], { '@_pub-id-type': 'pmcid' }),
          el('abstract', [
            el('p', [
              t('Attachment is promoted by stress fibers.'),
              el(
                'fig',
                [
                  el('label', [t('Fig. 7')]),
                  el('caption', [el('p', [t('STK11 facilitates influenza A virus attachment.')])]),
                ],
                { '@_id': 'fx1' },
              ),
            ]),
            el('list', [el('list-item', [el('p', [t('Sialic acid clusters stay disordered.')])])], {
              '@_list-type': 'bullet',
            }),
          ]),
        ]),
      ]),
    ]);

    // The list reads on lines of its own, set apart by a blank line as in a
    // body section, rather than running onto the figure marker. (#202)
    const parsed = parsePmcArticle(article);
    expect(parsed.abstract).toBe(
      'Attachment is promoted by stress fibers.\n\n[Figure: Fig. 7]\n\n- Sialic acid clusters stay disordered.',
    );
    expect(parsed.abstract).not.toContain('STK11 facilitates');
    expect(parsed.assets?.[0]?.caption).toBe('STK11 facilitates influenza A virus attachment.');
  });

  it('surfaces body-nested references without disturbing sections[] (regression #116)', () => {
    // PMC12973387 via Europe PMC: no <back>, the ref-list sits under a
    // "References" <sec> that carries no prose of its own.
    const article = el('article', [
      el('front', [
        el('article-meta', [el('article-id', [t('PMC12973387')], { '@_pub-id-type': 'pmcid' })]),
      ]),
      el('body', [
        el('sec', [el('title', [t('Introduction')]), el('p', [t('Intro text.')])]),
        el('sec', [el('title', [t('Methods')]), el('p', [t('Methods text.')])]),
        el('sec', [
          el('title', [t('References')]),
          el('sec', [
            el('ref-list', [
              el('ref', [el('label', [t('1.')]), el('mixed-citation', [t('Alpha 2020.')])], {
                '@_id': 'bib1',
              }),
            ]),
          ]),
        ]),
      ]),
    ]);

    const result = parsePmcArticle(article);
    expect(result.references).toEqual([{ id: 'bib1', label: '1.', citation: 'Alpha 2020.' }]);
    // The References wrapper has no prose, so it must not leak in as an empty
    // section, and the surrounding sections keep document order.
    expect(result.sections.map((s) => s.title)).toEqual(['Introduction', 'Methods']);
  });

  it('parses rich JATS metadata without fabricating missing fields', () => {
    const article = el(
      'article',
      [
        el('front', [
          el('journal-meta', [
            el('journal-title-group', [el('journal-title', [t('Journal of Tests')])]),
            el('issn', [t('1234-5678')]),
          ]),
          el('article-meta', [
            el('article-id', [t('PMC7654321')], { '@_pub-id-type': 'pmcid' }),
            el('article-id', [t('7654321')], { '@_pub-id-type': 'pmid' }),
            el('title-group', [el('article-title', [t('Structured Article')])]),
            el('contrib-group', [
              el('contrib', [el('name', [el('surname', [t('Smith')])])], {
                '@_contrib-type': 'author',
              }),
            ]),
            el('aff', [t('Department of Testing')]),
            el('pub-date', [el('year', [t('2020')])], { '@_pub-type': 'ppub' }),
            el('pub-date', [el('year', [t('2021')]), el('month', [t('03')])], {
              '@_pub-type': 'epub',
            }),
            el('volume', [t('12')]),
            el('issue', [t('2')]),
            el('fpage', [t('10')]),
            el('lpage', [t('12')]),
            el('abstract', [
              el('sec', [el('title', [t('Background')]), el('p', [t('Why it matters.')])]),
              el('sec', [el('p', [t('Unlabeled abstract text.')])]),
            ]),
            el('kwd-group', [el('kwd', [t('PubMed')]), el('kwd', [t('Testing')])]),
          ]),
        ]),
        el('body', [el('p', [t('Opening body.')])]),
        el('back', [
          el('ref-list', [
            el('ref', [el('mixed-citation', [t('Reference text.')])], { '@_id': 'R1' }),
          ]),
        ]),
      ],
      { '@_article-type': 'review-article' },
    );

    const result = parsePmcArticle(article);

    expect(result).toMatchObject({
      pmcId: 'PMC7654321',
      pmid: '7654321',
      title: 'Structured Article',
      affiliations: ['Department of Testing'],
      journal: {
        title: 'Journal of Tests',
        issn: '1234-5678',
        volume: '12',
        issue: '2',
        pages: '10-12',
      },
      publicationDate: { year: '2021', month: '03' },
      abstract: 'Background: Why it matters.\n\nUnlabeled abstract text.',
      keywords: ['PubMed', 'Testing'],
      sections: [{ text: 'Opening body.' }],
      references: [{ id: 'R1', citation: 'Reference text.' }],
      articleType: 'review-article',
    });
    expect(result.doi).toBeUndefined();
  });

  it('surfaces <elocation-id> for an article-meta with no <fpage>', () => {
    // Shape of a real PMC deposit (The Plant Genome 18(1), e20542): article
    // number only, no page range — roughly half of PMC full-text records.
    const article = el('article', [
      el('front', [
        el('journal-meta', [
          el('journal-title-group', [el('journal-title', [t('The Plant Genome')])]),
        ]),
        el('article-meta', [
          el('article-id', [t('PMC11711121')], { '@_pub-id-type': 'pmcid' }),
          el('title-group', [el('article-title', [t('Article Number Only')])]),
          el('volume', [t('18')]),
          el('issue', [t('1')]),
          el('elocation-id', [t('e20542')]),
        ]),
      ]),
      el('body', [el('p', [t('Opening body.')])]),
    ]);

    const result = parsePmcArticle(article);
    expect(result.journal).toMatchObject({
      title: 'The Plant Genome',
      volume: '18',
      issue: '1',
      elocationId: 'e20542',
    });
    expect(result.journal?.pages).toBeUndefined();
  });

  it('carries both when an article-meta has <fpage> and <elocation-id>', () => {
    const article = el('article', [
      el('front', [
        el('journal-meta', [el('journal-title-group', [el('journal-title', [t('PLoS One')])])]),
        el('article-meta', [
          el('volume', [t('19')]),
          el('fpage', [t('e0300123')]),
          el('elocation-id', [t('e0300123')]),
        ]),
      ]),
      el('body', [el('p', [t('Opening body.')])]),
    ]);

    const result = parsePmcArticle(article);
    expect(result.journal?.pages).toBe('e0300123');
    expect(result.journal?.elocationId).toBe('e0300123');
  });
});

// ─── LaTeX preambles and <alternatives> duplication (#135) ───────────────────

describe('tex-math preamble and alternatives duplication (#135)', () => {
  /** Text a `<p>` contributes when it sits alone in a titled section. */
  const paragraphText = (children: JatsNode[]): string =>
    extractBodySections(
      el('body', [el('sec', [el('title', [t('Methods')]), el('p', children)])]),
    )[0]?.text ?? '';

  it('renders a bare <inline-formula><tex-math> in place without the preamble', () => {
    // PMC12855809's dominant shape: 310 bare inline formulae, every one carrying
    // the \documentclass preamble, no <alternatives> and no <mml:math>.
    const text = paragraphText([
      t('Operations run over '),
      el('inline-formula', [texMath('$$\\mathbb {F}_q$$')], { '@_id': 'IEq1' }),
      t(' throughout.'),
    ]);

    expect(text).toBe('Operations run over $$\\mathbb {F}_q$$ throughout.');
    expect(text).not.toContain('\\documentclass');
    expect(text).not.toContain('\\usepackage');
    expect(text).not.toContain('\\begin{document}');
  });

  it('renders an <alternatives>-wrapped inline formula once, without the preamble', () => {
    const text = paragraphText([
      t('Reducing threshold RH '),
      el(
        'inline-formula',
        [el('alternatives', [texMath('$$\\eta_{crit}$$'), el('mml:math', [t('ηcrit')])])],
        { '@_id': 'IEq1' },
      ),
      t(' by 0.8.'),
    ]);

    expect(text).toBe('Reducing threshold RH $$\\eta_{crit}$$ by 0.8.');
    expect(text).not.toContain('ηcrit');
    expect(text).not.toContain('\\documentclass');
  });

  it('reaches a formula nested inside <italic> inside a <p>', () => {
    const text = paragraphText([
      t('The bound '),
      el('italic', [
        el('inline-formula', [
          el('alternatives', [texMath('$$\\eta$$'), el('mml:math', [t('η')])]),
        ]),
      ]),
      t(' holds.'),
    ]);

    expect(text).toBe('The bound $$\\eta$$ holds.');
  });

  it('renders a <disp-formula> at block position without the preamble', () => {
    const body = el('body', [
      el('sec', [
        el('title', [t('Model')]),
        el('p', [t('We define the delay as')]),
        el('disp-formula', [el('label', [t('1')]), texMath('$$D = a - b$$')], { '@_id': 'Equ1' }),
        el('p', [t('where a is arrival.')]),
      ]),
    ]);

    const text = extractBodySections(body)[0]?.text ?? '';
    expect(text).toBe('We define the delay as\n\n1 $$D = a - b$$\n\nwhere a is arrival.');
    expect(text).not.toContain('\\documentclass');
  });

  it('renders a <disp-formula> whose <tex-math> sits under <alternatives>', () => {
    const body = el('body', [
      el('sec', [
        el('title', [t('Model')]),
        el('disp-formula', [
          el('label', [t('2')]),
          el('alternatives', [texMath('$$E = mc^2$$'), el('mml:math', [t('E=mc2')])]),
        ]),
      ]),
    ]);

    expect(extractBodySections(body)[0]?.text).toBe('2 $$E = mc^2$$');
  });

  it('renders a <disp-formula> whose rendering sits beside a pointer carrying alt text', () => {
    // renderDispFormula excludes <graphic> from its fallback text, so choosing
    // the pointer leaves the formula with no body and it drops out entirely,
    // label and all.
    const body = el('body', [
      el('sec', [
        el('title', [t('Model')]),
        el('p', [t('Before.')]),
        el('disp-formula', [
          el('label', [t('3')]),
          el('alternatives', [
            el('graphic', [el('alt-text', [t('equ3.gif')])], { '@_xlink:href': 'equ3.gif' }),
            el('mml:math', [t('η')]),
          ]),
        ]),
        el('p', [t('After.')]),
      ]),
    ]);

    expect(extractBodySections(body)[0]?.text).toBe('Before.\n\n3 η\n\nAfter.');
  });

  it('renders the MathML beside a <tex-math> carrying no expression', () => {
    const text = paragraphText([
      t('Threshold '),
      el('inline-formula', [
        el('alternatives', [el('tex-math', []), el('mml:math', [t('ηcrit')])]),
      ]),
      t(' applies.'),
    ]);

    expect(text).toBe('Threshold ηcrit applies.');
  });

  it('keeps block placement for a <disp-formula> under <alternatives> in a nested <sec>', () => {
    const body = el('body', [
      el('sec', [
        el('title', [t('Results')]),
        el('sec', [
          el('title', [t('Derivation')]),
          el('p', [t('Before.')]),
          el('alternatives', [el('disp-formula', [texMath('$$x = y$$')])]),
          el('p', [t('After.')]),
        ]),
      ]),
    ]);

    const subsection = extractBodySections(body)[0]?.subsections?.[0];
    expect(subsection?.text).toBe('Before.\n\n$$x = y$$\n\nAfter.');
  });

  it('strips the preamble from an <alternatives> inside a <td> inside a nested <table-wrap>', () => {
    // PMC12816603's only <alternatives> sits in a table cell, so the defect
    // reaches tables[].rows as well as sections[].text.
    const tableWrap = el(
      'table-wrap',
      [
        el('label', [t('Table 1')]),
        el('table', [
          el('tbody', [
            el('tr', [
              el('td', [t('REF-S2')]),
              el('td', [
                t('Reducing threshold RH '),
                el('inline-formula', [
                  el('alternatives', [texMath('$$\\eta_{crit}$$'), el('mml:math', [t('ηcrit')])]),
                ]),
                t(' over the ocean'),
              ]),
            ]),
          ]),
        ]),
      ],
      { '@_id': 'Tab1' },
    );

    const body = el('body', [el('sec', [el('title', [t('Setup')]), el('p', [tableWrap])])]);
    const article = el('article', [body]);

    const tables = extractPmcTables(article);
    expect(tables[0]?.rows).toEqual([
      ['REF-S2', 'Reducing threshold RH $$\\eta_{crit}$$ over the ocean'],
    ]);
    expect(JSON.stringify(tables)).not.toContain('documentclass');
    // The table's text is carried by tables[], never duplicated into the prose.
    expect(extractBodySections(body)[0]?.text).toBe('');
  });

  it('leaves a record with no <tex-math> and no <alternatives> untouched', () => {
    const body = el('body', [
      el('sec', [
        el('title', [t('Results')]),
        el('p', [t('Our candidates include '), el('italic', [t('NF1')]), t('.')]),
      ]),
    ]);

    expect(extractBodySections(body)).toEqual([
      { title: 'Results', text: 'Our candidates include NF1.' },
    ]);
  });

  it('carries no LaTeX preamble anywhere in a parsed article (#135)', () => {
    const article = el('article', [
      el('front', [
        el('journal-meta', [el('journal-title-group', [el('journal-title', [t('Sci Rep')])])]),
        el('article-meta', [
          el('article-id', [t('12855809')], { '@_pub-id-type': 'pmcid' }),
          el('title-group', [el('article-title', [t('Threshold transport')])]),
          el('abstract', [
            el('p', [t('We bound '), el('inline-formula', [texMath('$$Q$$')]), t(' from below.')]),
          ]),
        ]),
      ]),
      el('body', [
        el('sec', [
          el('title', [t('Methods')]),
          el('p', [
            t('Operations run over '),
            el('inline-formula', [texMath('$$\\mathbb {F}_q$$')]),
            t('.'),
          ]),
          el('disp-formula', [el('label', [t('1')]), texMath('$$D = a - b$$')]),
          el(
            'table-wrap',
            [
              el('caption', [
                el('p', [t('Symbols used in '), el('inline-formula', [texMath('$$Q$$')])]),
              ]),
              el('table', [
                el('tbody', [
                  el('tr', [
                    el('td', [el('inline-formula', [texMath('$$r_i$$')])]),
                    el('td', [t('rounds')]),
                  ]),
                ]),
              ]),
            ],
            { '@_id': 'Tab1' },
          ),
        ]),
      ]),
    ]);

    const parsed = parsePmcArticle(article);
    const serialized = JSON.stringify(parsed);

    for (const marker of ['documentclass', 'usepackage', 'begin{document}']) {
      expect(serialized).not.toContain(marker);
    }
    expect(parsed.abstract).toBe('We bound $$Q$$ from below.');
    expect(parsed.sections[0]?.text).toBe(
      'Operations run over $$\\mathbb {F}_q$$.\n\n1 $$D = a - b$$',
    );
    expect(parsed.tables?.[0]?.rows).toEqual([['$$r_i$$', 'rounds']]);
    expect(parsed.tables?.[0]?.caption).toBe('Symbols used in $$Q$$');
    // One rendering per formula: the expression appears exactly once per site.
    expect(parsed.sections[0]?.text.match(/\$\$/g)).toHaveLength(4);
  });
});

// ─── Structural boundaries (#185), affiliations (#196), citation runs (#197) ───

/** Parse a JATS fragment with the server's ordered parser options. */
const jatsArticle = (xml: string): JatsNode => {
  const parsed = new XMLParser(ORDERED_XML_PARSER_OPTIONS).parse(xml) as JatsNode[];
  const article = parsed.find((node) => 'article' in node);
  if (!article) throw new Error('fixture has no <article>');
  return article;
};

/** An `<article>` around the given `<article-meta>` children and `<body>` content. */
const articleXml = (meta: string, body = '') =>
  `<article><front><article-meta><article-id pub-id-type="pmcid">PMC1</article-id>${meta}</article-meta></front><body>${body}</body></article>`;

describe('structural boundaries in tables and prose (#185)', () => {
  /** PMC10164684's three tables, reduced to the cells and footnotes under test. */
  const PMC10164684 = jatsArticle(
    articleXml(
      '',
      '<sec><title>Results</title>' +
        '<table-wrap id="T1"><label>Table 1</label><table><thead><tr><th>Characteristic</th></tr></thead><tbody><tr><td>Age</td></tr></tbody></table>' +
        '<table-wrap-foot><fn id="TFN1"><p id="P50">Abbreviations: IQR, interquartile range; OCS, oral corticosteroids.</p></fn>' +
        '<fn id="TFN2"><label>+</label><p id="P51">66 (97%) of the 68% patients on dupilumab were using the 300 mg every 2-week dose.</p></fn>' +
        '<fn id="TFN3"><label>*</label><p id="P52">No patient within this cohort was uninsured</p></fn>' +
        '<fn id="TFN4"><label>#</label><p id="P53">The five patients on omalizumab all had IgE within the accepted level.</p></fn></table-wrap-foot></table-wrap>' +
        '<table-wrap id="T2"><label>Table 2</label><table><thead><tr><th align="left" valign="bottom" rowspan="1" colspan="1">EXACERBATION RATE RATIOS<break/>IRR (95% CI)</th><th>MEPOLIZUMAB</th></tr></thead></table></table-wrap>' +
        '<table-wrap id="T3"><label>Table 3</label><table><thead><tr><th align="left" valign="bottom" rowspan="1" colspan="1">MEAN DIFFERENCE IN LITERS<break/>(95% CI)</th><th>MEPOLIZUMAB</th></tr></thead></table></table-wrap>' +
        '</sec>',
    ),
  );

  it('keeps a <break/> in a header cell as a line boundary (PMC10164684 Tables 2 and 3)', () => {
    const tables = parsePmcArticle(PMC10164684).tables ?? [];
    expect(tables[1]?.rows[0]).toEqual(['EXACERBATION RATE RATIOS\nIRR (95% CI)', 'MEPOLIZUMAB']);
    expect(tables[2]?.rows[0]).toEqual(['MEAN DIFFERENCE IN LITERS\n(95% CI)', 'MEPOLIZUMAB']);
  });

  it('returns one footnotes line per <fn>, each marker leading its line (PMC10164684 Table 1)', () => {
    const footnotes = parsePmcArticle(PMC10164684).tables?.[0]?.footnotes;
    expect(footnotes?.split('\n')).toEqual([
      'Abbreviations: IQR, interquartile range; OCS, oral corticosteroids.',
      '+ 66 (97%) of the 68% patients on dupilumab were using the 300 mg every 2-week dose.',
      '* No patient within this cohort was uninsured',
      '# The five patients on omalizumab all had IgE within the accepted level.',
    ]);
  });

  it('splits multi-value cells at <break/> instead of fusing their numbers (PMC11176230, PMC13531951)', () => {
    const article = jatsArticle(
      articleXml(
        '',
        '<table-wrap id="Tab4"><table><thead><tr><th/><th align="left" colspan="2" rowspan="1">KTR<break/><italic toggle="yes">n</italic>\u2009=\u2009157<break/>mean measured GFR: 57\u2009±\u200920<break/>95 percentile range: 25–87</th></tr></thead>' +
          '<tbody><tr><td>Creatine</td><td align="center" valign="top" rowspan="1" colspan="1">1.08<break/>2.44</td><td>0.020</td></tr></tbody></table></table-wrap>',
      ),
    );
    const rows = parsePmcArticle(article).tables?.[0]?.rows ?? [];
    expect(rows[0]?.[1]).toBe(
      'KTR\nn = 157\nmean measured GFR: 57 ± 20\n95 percentile range: 25–87',
    );
    expect(rows[1]).toEqual(['Creatine', '1.08\n2.44', '0.020']);
    expect(JSON.stringify(rows)).not.toMatch(/2095|1\.082\.44/);
  });

  it('gives a <list> in a cell one line per item, label included (PMC12892626)', () => {
    const article = jatsArticle(
      articleXml(
        '',
        '<table-wrap id="tbl1"><table><tbody><tr><td align="left"><list list-type="simple" id="celist10">' +
          '<list-item id="celistitem10"><label>1.</label><p id="para10">Hispanic, or of Hispanic origin, background or descendent</p></list-item>' +
          '<list-item id="celistitem20"><label>2.</label><p id="para20">Aged 55 or over</p></list-item>' +
          '</list></td></tr></tbody></table></table-wrap>',
      ),
    );
    expect(parsePmcArticle(article).tables?.[0]?.rows[0]?.[0]).toBe(
      '1. Hispanic, or of Hispanic origin, background or descendent\n2. Aged 55 or over',
    );
  });

  it('leaves a single-footnote footer and inline cell markers as they read before', () => {
    const article = jatsArticle(
      articleXml(
        '',
        '<table-wrap><table><tbody><tr><td>0.108<sup>a</sup></td></tr></tbody></table>' +
          '<table-wrap-foot><p><sup>a</sup>Fisher’s exact test</p></table-wrap-foot></table-wrap>',
      ),
    );
    const table = parsePmcArticle(article).tables?.[0];
    expect(table?.rows).toEqual([['0.108a']]);
    expect(table?.footnotes).toBe('aFisher’s exact test');
  });

  it('keeps each item label of a simple list in section text (PMC12878422 celist10)', () => {
    const article = jatsArticle(
      articleXml(
        '',
        '<sec><title>Methods</title><p id="para140">\n<list list-type="simple" id="celist10">' +
          '<list-item id="celistitem10"><label>1.</label><p id="para150">Cereals (including potatoes, bread, pasta, rice, cookies)</p></list-item>' +
          '<list-item id="celistitem20"><label>2.</label><p id="para160">Pulses</p></list-item>' +
          '</list></p></sec>',
      ),
    );
    expect(parsePmcArticle(article).sections[0]?.text).toBe(
      '1. Cereals (including potatoes, bread, pasta, rice, cookies)\n2. Pulses',
    );
  });

  it('leaves the label out of a list that prints its own marker, and a simple list without labels bare', () => {
    const sections = extractBodySections(
      el('body', [
        el('list', [el('list-item', [el('label', [t('(a)')]), el('p', [t('First.')])])], {
          '@_list-type': 'order',
        }),
        el('list', [el('list-item', [el('label', [t('•')]), el('p', [t('Dot.')])])], {
          '@_list-type': 'bullet',
        }),
        el('list', [el('list-item', [el('p', [t('Bare.')])])], { '@_list-type': 'simple' }),
      ]),
    );
    expect(sections[0]?.text).toBe('1. First.\n\n- Dot.\n\nBare.');
  });

  it('reads a <fig-group> label beside its caption with one space (PMC12266799)', () => {
    const article = jatsArticle(
      articleXml(
        '',
        '<sec><title>Results</title><p>Shown below.</p><fig-group position="float" id="F3" orientation="portrait"><label>FIGURE 3</label>' +
          '<caption><p>Kaplan-Meier cumulative incidence curves.</p></caption></fig-group></sec>',
      ),
    );
    expect(parsePmcArticle(article).sections[0]?.text).toBe(
      'Shown below.\n\nFIGURE 3 Kaplan-Meier cumulative incidence curves.',
    );
  });

  it('reads <break/>, <hr/> and an inline <fn> in a paragraph as one space each', () => {
    const article = jatsArticle(
      articleXml(
        '',
        '<sec><title>Intro</title><p>Line one<break/>line two<hr/>line three<fn id="fn1"><label>a</label><p>A note.</p></fn>after.</p></sec>',
      ),
    );
    expect(parsePmcArticle(article).sections[0]?.text).toBe(
      'Line one line two line three a A note. after.',
    );
  });

  it('keeps inline markup in section prose unspaced', () => {
    const article = jatsArticle(
      articleXml(
        '',
        '<sec><title>Intro</title><p>H<sub>2</sub>O<sub>2</sub> at 1 × 10<sup>−5</sup> M, kg/m<sup>2</sup>, the i<italic>th</italic> run (Smith et al., <xref ref-type="bibr" rid="b1">2008</xref>).</p></sec>',
      ),
    );
    expect(parsePmcArticle(article).sections[0]?.text).toBe(
      'H2O2 at 1 × 10−5 M, kg/m2, the ith run (Smith et al., 2008).',
    );
  });
});

describe('adjacent citation markers in prose (#197)', () => {
  it('separates a run of markers with nothing between them by commas (PMC13581315)', () => {
    const article = jatsArticle(
      articleXml(
        '',
        '<sec><title>Introduction</title><p>recognised among Asians.[<xref rid="R1" ref-type="bibr">1</xref><xref rid="R2" ref-type="bibr">2</xref>' +
          '<xref rid="R3" ref-type="bibr">3</xref><xref rid="R4" ref-type="bibr">4</xref>] Delayed diagnosis.[<xref rid="R5" ref-type="bibr">5</xref>,' +
          '<xref rid="R7" ref-type="bibr">7</xref>–<xref rid="R9" ref-type="bibr">9</xref>]</p></sec>',
      ),
    );
    expect(parsePmcArticle(article).sections[0]?.text).toBe(
      'recognised among Asians.[1,2,3,4] Delayed diagnosis.[5,7–9]',
    );
  });

  it('starts a fresh run after a block interrupts the paragraph', () => {
    const article = jatsArticle(
      articleXml(
        '',
        '<sec><title>Intro</title><p>Before <xref>1</xref><list><list-item><p>item</p></list-item></list><xref>2</xref> after.</p></sec>',
      ),
    );
    expect(parsePmcArticle(article).sections[0]?.text).toBe('Before 1\n\n- item\n\n2 after.');
  });
});

describe('affiliations at every front-matter level (#196)', () => {
  it('reads <aff> inside <contrib-group> (PMC11176230 shape)', () => {
    const article = jatsArticle(
      articleXml(
        '<contrib-group><contrib contrib-type="author"><name><surname>Post</surname><given-names>Adrian</given-names></name><xref ref-type="aff" rid="aff1">1</xref></contrib>' +
          '<contrib contrib-type="author"><name><surname>Bakker</surname><given-names>Stephan</given-names></name><xref ref-type="aff" rid="aff1">1</xref><xref ref-type="aff" rid="aff2">2</xref></contrib>' +
          '<aff id="aff1"><label>1</label>Department of Internal Medicine, University Medical Center Groningen, Groningen, The Netherlands</aff>' +
          '<aff id="aff2"><label>2</label>Laboratory Medicine, Groningen, The Netherlands</aff></contrib-group>',
      ),
    );
    expect(parsePmcArticle(article).affiliations).toEqual([
      '1 Department of Internal Medicine, University Medical Center Groningen, Groningen, The Netherlands',
      '2 Laboratory Medicine, Groningen, The Netherlands',
    ]);
  });

  it('reads <aff> inside each <contrib>, one copy per distinct affiliation (PMC13588555 shape)', () => {
    const article = jatsArticle(
      articleXml(
        '<contrib-group><contrib contrib-type="author"><name><surname>Rajasingham</surname></name><aff id="A1">Emergency Response and Recovery Branch, CDC, Atlanta, USA</aff></contrib>' +
          '<contrib contrib-type="author"><name><surname>Harvey</surname></name><aff id="A2">Ethiopia WASH Cluster, Addis Ababa, Ethiopia</aff></contrib>' +
          '<contrib contrib-type="author"><name><surname>Martinsen</surname></name><aff id="A5">Emergency Response and Recovery Branch, CDC, Atlanta, USA</aff></contrib></contrib-group>',
      ),
    );
    expect(parsePmcArticle(article).affiliations).toEqual([
      'Emergency Response and Recovery Branch, CDC, Atlanta, USA',
      'Ethiopia WASH Cluster, Addis Ababa, Ethiopia',
    ]);
  });

  it('reads both levels in document order, an <aff> directly under <article-meta> included', () => {
    const article = jatsArticle(
      articleXml(
        '<contrib-group><contrib><name><surname>A</surname></name><aff id="a1">Group-level contrib aff</aff></contrib><aff id="a2">Group aff</aff></contrib-group>' +
          '<aff id="a3">Meta-level aff</aff>',
      ),
    );
    expect(parsePmcArticle(article).affiliations).toEqual([
      'Group-level contrib aff',
      'Group aff',
      'Meta-level aff',
    ]);
  });

  it('reads an <institution-wrap> as the institution and address only, without ROR/GRID/ISNI ids', () => {
    const article = jatsArticle(
      articleXml(
        '<contrib-group><aff id="Aff1"><label>1</label><institution-wrap><institution-id institution-id-type="ROR">https://ror.org/034t3zs45</institution-id>' +
          '<institution-id institution-id-type="GRID">grid.454711.2</institution-id><institution-id institution-id-type="ISNI">0000 0001 1942 5509</institution-id>' +
          '<institution>School of Food and Biological Engineering, </institution><institution>Shaanxi University of Science and Technology, </institution></institution-wrap>Xi’an, 710021 China </aff></contrib-group>',
      ),
    );
    const [affiliation] = parsePmcArticle(article).affiliations ?? [];
    expect(affiliation).toBe(
      '1 School of Food and Biological Engineering, Shaanxi University of Science and Technology, Xi’an, 710021 China',
    );
    expect(affiliation).not.toMatch(/ror\.org|grid\.|0000 0001/);
  });

  it('returns an <aff> directly under <article-meta> as before', () => {
    const article = jatsArticle(
      articleXml(
        '<aff id="aff1">Department of Testing, Example University</aff><aff id="aff2">Second Institute</aff>',
      ),
    );
    expect(parsePmcArticle(article).affiliations).toEqual([
      'Department of Testing, Example University',
      'Second Institute',
    ]);
  });

  it('omits the field when the front matter carries no <aff>', () => {
    const article = jatsArticle(
      articleXml(
        '<contrib-group><contrib><name><surname>A</surname></name></contrib></contrib-group>',
      ),
    );
    expect(parsePmcArticle(article).affiliations).toBeUndefined();
  });
});

describe('a nested list inside a list item paragraph (#200)', () => {
  /** The text of the first body section holding `secContent`. */
  const sectionText = (secContent: string): string | undefined =>
    parsePmcArticle(jatsArticle(articleXml('', `<sec><title>S</title>${secContent}</sec>`)))
      .sections[0]?.text;

  /** A `bullet` list of plain paragraph items. */
  const bullets = (...items: string[]) =>
    `<list list-type="bullet">${items.map((i) => `<list-item><p>${i}</p></list-item>`).join('')}</list>`;

  it('starts every nested item on a line of its own beneath its parent (PMC12892673)', () => {
    const text = sectionText(
      '<p id="para40">We agreed on the following priorities:<list list-type="simple" id="celist10">' +
        '<list-item id="celistitem10"><label>-</label><p id="para50">PREVENTION:<list list-type="simple" id="celist20">' +
        '<list-item id="celistitem20"><label>•</label><p id="para60">Implementation and education of known risk factors;</p></list-item>' +
        '<list-item id="celistitem30"><label>•</label><p id="para70">Large interventional studies.</p></list-item></list></p></list-item>' +
        '<list-item id="celistitem40"><label>-</label><p id="para80">EARLY DIAGNOSIS:<list list-type="simple" id="celist30">' +
        '<list-item id="celistitem50"><label>•</label><p id="para90">Development and validation of new biological markers;</p></list-item></list></p></list-item>' +
        '</list></p>',
    );
    expect(text).toBe(
      [
        'We agreed on the following priorities:',
        '',
        '- PREVENTION:',
        '  • Implementation and education of known risk factors;',
        '  • Large interventional studies.',
        '- EARLY DIAGNOSIS:',
        '  • Development and validation of new biological markers;',
      ].join('\n'),
    );
  });

  it('renders a list inside the item paragraph exactly as one that is a direct child of the item', () => {
    const inParagraph = sectionText(
      `<list list-type="order"><list-item><p>Parent:${bullets('Child one', 'Child two')}` +
        '<def-list><def-item><term>BMI</term><def><p>body mass index</p></def></def-item></def-list></p></list-item></list>',
    );
    const directChild = sectionText(
      `<list list-type="order"><list-item><p>Parent:</p>${bullets('Child one', 'Child two')}` +
        '<def-list><def-item><term>BMI</term><def><p>body mass index</p></def></def-item></def-list></list-item></list>',
    );
    expect(inParagraph).toBe('1. Parent:\n  - Child one\n  - Child two\n  - BMI — body mass index');
    expect(inParagraph).toBe(directChild);
  });

  it('indents a list nested two paragraphs deep two levels', () => {
    const text = sectionText(
      `<list list-type="bullet"><list-item><p>Top<list list-type="bullet"><list-item><p>Middle${bullets('Bottom')}</p></list-item></list></p></list-item></list>`,
    );
    expect(text).toBe('- Top\n  - Middle\n    - Bottom');
  });

  it('keeps prose that follows the nested list below it, in document order (PMC8533647)', () => {
    // The rest of the same <p>, then a later sibling <p>, both after the list.
    const text = sectionText(
      `<list list-type="order"><list-item><label>3.</label><p>RoB from confounding${bullets('Assumes a list', 'Low RoB requires balance.')}` +
        ' </p><p>Assess against the worksheet.</p></list-item><list-item><p>Next.</p></list-item></list>',
    );
    expect(text).toBe(
      '1. RoB from confounding\n  - Assumes a list\n  - Low RoB requires balance.\n  Assess against the worksheet.\n2. Next.',
    );
    expect(
      sectionText(
        `<list list-type="bullet"><list-item><p>Before${bullets('Child')}after.</p></list-item></list>`,
      ),
    ).toBe('- Before\n  - Child\n  after.');
  });

  it('keeps prose after a direct-child list below it as well (#203)', () => {
    expect(
      sectionText(
        `<list list-type="bullet"><list-item><p>Before</p>${bullets('Child')}<p>after.</p></list-item></list>`,
      ),
    ).toBe('- Before\n  - Child\n  after.');
  });

  it('leaves flat lists and direct-child nested lists as they read before', () => {
    expect(
      sectionText(
        '<list list-type="bullet"><list-item><p>First para.</p><p>Second para.</p></list-item>' +
          '<list-item><p>Next.</p></list-item></list>',
      ),
    ).toBe('- First para. Second para.\n- Next.');
    expect(
      sectionText(
        `<list list-type="bullet"><list-item><p>Parent</p>${bullets('Child one', 'Child two')}</list-item></list>`,
      ),
    ).toBe('- Parent\n  - Child one\n  - Child two');
    expect(sectionText(`<p>Lead-in:${bullets('A', 'B')}</p>`)).toBe('Lead-in:\n\n- A\n- B');
  });
});

describe('a list inside an abstract reads on lines of its own (#202)', () => {
  /** The `abstract` parsed from an `<abstract>` holding `content`. */
  const abstractOf = (content: string): string | undefined =>
    parsePmcArticle(jatsArticle(articleXml(`<abstract>${content}</abstract>`))).abstract;

  /** A `bullet` list of plain paragraph items. */
  const bullets = (...items: string[]) =>
    `<list list-type="bullet">${items.map((i) => `<list-item><p>${i}</p></list-item>`).join('')}</list>`;

  it('starts a section that opens with a list on the line below its heading (PMC10869376)', () => {
    const abstract = abstractOf(
      '<sec><title>Abstract</title><p>Type 2 diabetes mellitus (T2DM) was reported to be associated with impaired immune response.</p></sec>' +
        '<sec><title>Key points</title><p id="Par2">\n<list list-type="bullet">' +
        '<list-item><p id="Par3">\n<italic toggle="yes">Hyperglycemia may suppress tryptophanase activity.</italic>\n</p></list-item>' +
        '<list-item><p id="Par4">\n<italic toggle="yes">The low abundance of Bacteroides may lead to the decrease of skatole.</italic>\n</p></list-item>' +
        '<list-item><p id="Par5">\n<italic toggle="yes">A low abundance of</italic> anti-inflammatory bacteria <italic toggle="yes">may induce an inflammatory response.</italic></p></list-item>' +
        '</list>\n</p></sec>' +
        '<sec><title>Supplementary Information</title><p>The online version contains supplementary material.</p></sec>',
    );
    expect(abstract).toBe(
      [
        'Abstract: Type 2 diabetes mellitus (T2DM) was reported to be associated with impaired immune response.',
        '',
        'Key points:',
        '- Hyperglycemia may suppress tryptophanase activity.',
        '- The low abundance of Bacteroides may lead to the decrease of skatole.',
        '- A low abundance of anti-inflammatory bacteria may induce an inflammatory response.',
        '',
        'Supplementary Information: The online version contains supplementary material.',
      ].join('\n'),
    );
  });

  it('breaks the heading line for a one-item list and for a definition list', () => {
    expect(
      abstractOf(
        '<sec><title>Key point</title><list list-type="order"><list-item><p>Only one.</p></list-item></list></sec>',
      ),
    ).toBe('Key point:\n1. Only one.');
    expect(
      abstractOf(
        '<sec><title>Abbreviations</title><def-list><def-item><term>BMI</term><def><p>body mass index</p></def></def-item></def-list></sec>',
      ),
    ).toBe('Abbreviations:\n- BMI — body mass index');
  });

  it('sets a list apart from the statements around it with a blank line, as a body section does', () => {
    const list = bullets('First.', 'Second.');
    expect(abstractOf(`<p>Intro.</p>${list}<p>After.</p>`)).toBe(
      'Intro.\n\n- First.\n- Second.\n\nAfter.',
    );
    // A list in the middle of a paragraph leaves that paragraph's own edges
    // prose, so the statement after it still joins with a space.
    expect(abstractOf(`<p>Intro:${list}then more.</p><p>Next.</p>`)).toBe(
      'Intro:\n\n- First.\n- Second.\n\nthen more. Next.',
    );
    expect(
      abstractOf(`<sec><title>Results</title><p>We found:</p>${list}<p>After.</p></sec>`),
    ).toBe('Results: We found:\n\n- First.\n- Second.\n\nAfter.');
    const body = parsePmcArticle(
      jatsArticle(
        articleXml('', `<sec><title>S</title><p>We found:</p>${list}<p>After.</p></sec>`),
      ),
    ).sections[0]?.text;
    expect(body).toBe('We found:\n\n- First.\n- Second.\n\nAfter.');
  });

  it('ends a list that closes a paragraph before the next statement starts (PMC8533648)', () => {
    const abstract = abstractOf(
      '<sec><title>Executive Summary/Abstract</title>' +
        '<sec><title>OBJECTIVES</title><p>The main goal is to examine the evidence.</p>' +
        '<p>The research questions underlying this project are as follows:\n' +
        bullets(
          'Do programmes reduce exclusion?',
          'Are some approaches more effective than others?',
        ) +
        '\n</p></sec>' +
        '<sec><title>SEARCH METHODS</title><p>The authors conducted a comprehensive search.</p></sec></sec>',
    );
    expect(abstract).toBe(
      'Executive Summary/Abstract: OBJECTIVES The main goal is to examine the evidence. ' +
        'The research questions underlying this project are as follows:\n\n' +
        '- Do programmes reduce exclusion?\n- Are some approaches more effective than others?\n\n' +
        'SEARCH METHODS The authors conducted a comprehensive search.',
    );
  });

  it('lays out an abstract that holds no list as before, apart from the #210 box delimiters', () => {
    expect(
      abstractOf(
        '<sec><title>Plain language summary</title><sec><title>The review in brief</title><p>Interventions have a temporary effect.</p>' +
          '<boxed-text><sec><title>What is the aim of this review?</title><p>This review examines exclusion.</p></sec></boxed-text></sec></sec>' +
          '<sec><title>Background</title><p>One.</p><p>Two <disp-formula><tex-math>x=1</tex-math></disp-formula> three.</p></sec>',
      ),
    ).toBe(
      // The box stands on lines of its own between its delimiters, as a list does (#210).
      'Plain language summary: The review in brief Interventions have a temporary effect.\n\n[Box]\n\nWhat is the aim of this review?\n' +
        'This review examines exclusion.\n\n[End of box]\n\nBackground: One. Two\n\nx=1\n\nthree.',
    );
    expect(abstractOf('<p>First paragraph.</p><p>Second <italic>paragraph</italic>.</p>')).toBe(
      'First paragraph. Second paragraph.',
    );
  });
});

describe('bullet-character paragraphs in an abstract (#218)', () => {
  /** The `abstract` parsed from an `<abstract>` holding `content`. */
  const abstractOf = (content: string): string | undefined =>
    parsePmcArticle(jatsArticle(articleXml(`<abstract>${content}</abstract>`))).abstract;

  it('space-joins paragraphs that do not open with a bullet character followed by text', () => {
    expect(
      abstractOf(
        '<p>Intro.</p><p>· Middle dot.</p><p>■ Square.</p><p>* Star.</p><p>- Hyphen.</p><p>– Dash.</p>' +
          '<p>Text • with a bullet inside.</p><p>•</p><p>• </p><p>After.</p>',
      ),
    ).toBe(
      'Intro. · Middle dot. ■ Square. * Star. - Hyphen. – Dash. Text • with a bullet inside. • • After.',
    );
  });

  it('keeps a list of bullet-labelled items on its own lines, as #202 lays it out (PMC11292240)', () => {
    const list =
      '<list list-type="simple"><list-item><label>•</label><p>First.</p></list-item><list-item><label>•</label><p>Second.</p></list-item></list>';
    expect(abstractOf(`<p>Intro.</p>${list}<p>After.</p>`)).toBe(
      'Intro.\n\n• First.\n• Second.\n\nAfter.',
    );
    expect(abstractOf(`<sec><title>Highlights</title>${list}${list}</sec>`)).toBe(
      'Highlights:\n• First.\n• Second.\n\n• First.\n• Second.',
    );
  });

  it('lays out a run of bullet paragraphs one per line below the section heading (PMC10799778)', () => {
    const abstract = abstractOf(
      '<sec><title>Abstract</title><p>Cardiometabolic disease (CMD) encompasses a range of diseases.</p></sec>' +
        '<sec><title>Key points</title>' +
        '<p id="Par2">• <italic toggle="yes">To highlight the complex interaction of the gut microbiota and their metabolites with CMD progression and to further centralize and conceptualize the mechanisms of action between microbial and host disease phenotypes</italic>.</p>' +
        '<p id="Par3">• <italic toggle="yes">We also discuss the potential of targeting modulations of gut microbes and metabolites as new targets for prevention and treatment of CMD, including the use of emerging technologies such as FMT and nanomedicine</italic>.</p>' +
        '<p id="Par4">• <italic toggle="yes">Our study provides insight into identification-specific microbiomes and metabolites involved in CMD, and microbial-host changes and physiological factors as disease phenotypes develop, which will help to map the microbiome individually and capture pathogenic mechanisms as a whole</italic>.</p></sec>' +
        '<sec><title>Supplementary Information</title><p>The online version contains supplementary material.</p></sec>',
    );
    expect(abstract).toBe(
      [
        'Abstract: Cardiometabolic disease (CMD) encompasses a range of diseases.',
        '',
        'Key points:',
        '• To highlight the complex interaction of the gut microbiota and their metabolites with CMD progression and to further centralize and conceptualize the mechanisms of action between microbial and host disease phenotypes.',
        '• We also discuss the potential of targeting modulations of gut microbes and metabolites as new targets for prevention and treatment of CMD, including the use of emerging technologies such as FMT and nanomedicine.',
        '• Our study provides insight into identification-specific microbiomes and metabolites involved in CMD, and microbial-host changes and physiological factors as disease phenotypes develop, which will help to map the microbiome individually and capture pathogenic mechanisms as a whole.',
        '',
        'Supplementary Information: The online version contains supplementary material.',
      ].join('\n'),
    );
  });

  it('sets a bullet paragraph apart from the plain statements on either side with a blank line', () => {
    expect(abstractOf('<p>Intro.</p><p>• Point.</p><p>After.</p>')).toBe(
      'Intro.\n\n• Point.\n\nAfter.',
    );
    expect(
      abstractOf(
        '<sec><title>Results</title><p>We found:</p><p>• One.</p><p>• Two.</p><p>So.</p></sec>',
      ),
    ).toBe('Results: We found:\n\n• One.\n• Two.\n\nSo.');
  });

  it.each([
    ['•', 'U+2022'],
    ['‣', 'U+2023'],
    ['⁃', 'U+2043'],
    ['◦', 'U+25E6'],
  ])(
    'reads a paragraph opening with %s (%s) as a bullet, with or without a space after it',
    (bullet) => {
      expect(abstractOf(`<p>${bullet} One.</p><p>${bullet}Two.</p>`)).toBe(
        `${bullet} One.\n${bullet}Two.`,
      );
    },
  );

  it('lays out bullet paragraphs in a section nested inside another', () => {
    expect(
      abstractOf(
        '<sec><title>Summary</title><p>Lead.</p><sec><title>Key points</title><p>• A.</p><p>• B.</p></sec></sec>',
      ),
    ).toBe('Summary: Lead. Key points\n\n• A.\n• B.');
  });

  it('sets a bullet paragraph apart from a list beside it, leaving the list as #202 lays it out', () => {
    const list = '<list list-type="bullet"><list-item><p>Item.</p></list-item></list>';
    expect(abstractOf(`<p>• Point.</p>${list}<p>• Other.</p>`)).toBe(
      '• Point.\n\n- Item.\n\n• Other.',
    );
  });
});

describe('prose after a nested list that is a direct child of its item (#203)', () => {
  /** The text of the first body section holding `secContent`. */
  const sectionText = (secContent: string): string | undefined =>
    parsePmcArticle(jatsArticle(articleXml('', `<sec><title>S</title>${secContent}</sec>`)))
      .sections[0]?.text;

  /** A `bullet` list of plain paragraph items. */
  const bullets = (...items: string[]) =>
    `<list list-type="bullet">${items.map((i) => `<list-item><p>${i}</p></list-item>`).join('')}</list>`;

  it('keeps the prose after the nested list below it, in source order', () => {
    expect(
      sectionText(
        '<list><list-item><p>A</p><list><list-item><p>x</p></list-item></list><p>B</p></list-item></list>',
      ),
    ).toBe('- A\n  - x\n  B');
  });

  it('renders the item as #200 renders the same list nested inside the item paragraph', () => {
    const direct = sectionText(
      `<list list-type="order"><list-item><p>A</p>${bullets('x')}<p>B</p></list-item><list-item><p>Next.</p></list-item></list>`,
    );
    const inParagraph = sectionText(
      `<list list-type="order"><list-item><p>A${bullets('x')}B</p></list-item><list-item><p>Next.</p></list-item></list>`,
    );
    expect(direct).toBe('1. A\n  - x\n  B\n2. Next.');
    expect(direct).toBe(inParagraph);
  });

  it('keeps prose between and after two nested lists in order, two levels deep too', () => {
    expect(
      sectionText(
        `<list list-type="bullet"><list-item><p>A</p>${bullets('x')}<p>B</p>${bullets('y')}<p>C</p></list-item></list>`,
      ),
    ).toBe('- A\n  - x\n  B\n  - y\n  C');
    expect(
      sectionText(
        `<list list-type="bullet"><list-item><p>Top</p><list list-type="bullet"><list-item><p>Middle</p>${bullets('Bottom')}<p>Tail.</p></list-item></list></list-item></list>`,
      ),
    ).toBe('- Top\n  - Middle\n    - Bottom\n    Tail.');
  });

  it('keeps the marker of an item whose text all follows its nested list', () => {
    expect(
      sectionText(
        `<list list-type="order"><list-item><p>First.</p></list-item><list-item>${bullets('x')}<p>B</p></list-item><list-item><p>Third.</p></list-item></list>`,
      ),
    ).toBe('1. First.\n2.\n  - x\n  B\n3. Third.');
    expect(
      sectionText(`<list list-type="bullet"><list-item><p>${bullets('x')}B</p></list-item></list>`),
    ).toBe('-\n  - x\n  B');
  });

  it('leaves an item whose paragraphs all precede its nested list as it read before', () => {
    expect(
      sectionText(
        `<list list-type="bullet"><list-item><p>Parent</p><p>More.</p>${bullets('Child one', 'Child two')}</list-item></list>`,
      ),
    ).toBe('- Parent More.\n  - Child one\n  - Child two');
    expect(
      sectionText(
        `<list list-type="order"><list-item><p>First.</p></list-item><list-item>${bullets('x')}</list-item></list>`,
      ),
    ).toBe('1. First.\n  - x');
  });
});

describe('abstract content outside any section (#204)', () => {
  /** The `abstract` parsed from an `<abstract>` holding `content`. */
  const abstractOf = (content: string): string | undefined =>
    parsePmcArticle(jatsArticle(articleXml(`<abstract id="Abs1">${content}</abstract>`))).abstract;

  /** The "Supplementary Information" section Springer deposits after the abstract. */
  const supplementary = (doi: string) =>
    `<sec><title>Supplementary Information</title><p>The online version contains supplementary material available at ${doi}.</p></sec>`;

  it('keeps a direct paragraph that precedes a section, as a paragraph of its own (PMC11281965)', () => {
    const abstract = abstractOf(
      '<p id="Par1">Sepsis is characterized by a metabolic disorder of amino acid occurs in the early stage. ' +
        'Serum samples were collected on the 1<sup>st</sup>, 3<sup>rd</sup> and 7<sup>th</sup> day following admission. ' +
        'PLS-DA (VIP &gt; 1.0) and <italic toggle="yes">Kruskal-Wallis</italic> test (<italic toggle="yes">p</italic> &lt; 0.05) were employed.</p>' +
        supplementary('10.1007/s00726-024-03408-3'),
    );
    expect(abstract).toBe(
      'Sepsis is characterized by a metabolic disorder of amino acid occurs in the early stage. ' +
        'Serum samples were collected on the 1st, 3rd and 7th day following admission. ' +
        'PLS-DA (VIP > 1.0) and Kruskal-Wallis test (p < 0.05) were employed.\n\n' +
        'Supplementary Information: The online version contains supplementary material available at 10.1007/s00726-024-03408-3.',
    );
  });

  it('reads a run of direct paragraphs as an untitled section does, space-joined (PMC11176230)', () => {
    const abstract = abstractOf(
      '<p id="Par1">Creatine is a natural nitrogenous organic acid.</p>' +
        '<p id="Par2">Trial registration ID: <ext-link ext-link-type="pmc:clinical-trial" xlink:href="NCT02811835">NCT02811835</ext-link>.</p>' +
        '<p id="Par5"><bold>Trial registration URL</bold>: <ext-link ext-link-type="uri" xlink:href="https://clinicaltrials.gov/ct2/show/NCT02811835">https://clinicaltrials.gov/ct2/show/NCT02811835</ext-link>.</p>' +
        supplementary('10.1007/s00726-024-03401-w'),
    );
    expect(abstract).toBe(
      'Creatine is a natural nitrogenous organic acid. Trial registration ID: NCT02811835. ' +
        'Trial registration URL: https://clinicaltrials.gov/ct2/show/NCT02811835.\n\n' +
        'Supplementary Information: The online version contains supplementary material available at 10.1007/s00726-024-03401-w.',
    );
    // An untitled <sec> holding the same paragraphs reads the same way.
    expect(
      abstractOf(
        '<sec><p>Creatine is a natural nitrogenous organic acid.</p><p>Trial registration ID: NCT02811835.</p></sec>' +
          supplementary('10.1007/s00726-024-03401-w'),
      ),
    ).toBe(
      abstractOf(
        '<p>Creatine is a natural nitrogenous organic acid.</p><p>Trial registration ID: NCT02811835.</p>' +
          supplementary('10.1007/s00726-024-03401-w'),
      ),
    );
  });

  it('keeps direct content between and after sections in source order', () => {
    expect(
      abstractOf(
        '<sec><title>Background</title><p>Why.</p></sec><p>Loose one.</p><p>Loose two.</p>' +
          '<sec><title>Methods</title><p>How.</p></sec><p>Tail.</p>',
      ),
    ).toBe('Background: Why.\n\nLoose one. Loose two.\n\nMethods: How.\n\nTail.');
  });

  it("leaves out the abstract's own title and label, and lays out a direct list as #202 does", () => {
    expect(
      abstractOf(
        '<label>A</label><title>Abstract</title><p>Lead.</p>' +
          '<list list-type="bullet"><list-item><p>One.</p></list-item><list-item><p>Two.</p></list-item></list>' +
          '<sec><title>Results</title><p>Found.</p></sec>',
      ),
    ).toBe('Lead.\n\n- One.\n- Two.\n\nResults: Found.');
  });

  it('leaves abstracts made only of sections, or only of paragraphs, byte-identical', () => {
    expect(
      abstractOf(
        '\n<title>Abstract</title>\n<sec>\n<title>Background</title>\n<p>One.</p>\n<p>Two.</p>\n</sec>\n' +
          '<sec>\n<p>Untitled.</p>\n</sec>\n<sec>\n<title>Conclusions</title>\n<p>Three.</p>\n</sec>\n',
      ),
    ).toBe('Background: One. Two.\n\nUntitled.\n\nConclusions: Three.');
    expect(
      abstractOf('\n<p>First paragraph.</p>\n<p>Second <italic>paragraph</italic>.</p>\n'),
    ).toBe('First paragraph. Second paragraph.');
  });
});

describe('abstract section titles that already end in punctuation (#205)', () => {
  const abstractOf = (content: string): string | undefined =>
    parsePmcArticle(jatsArticle(articleXml(`<abstract>${content}</abstract>`))).abstract;

  it('adds no second colon to a title deposited with one (PMC10164684)', () => {
    expect(
      abstractOf(
        '<sec><title>Background:</title><p>Multiple monoclonal antibodies are approved.</p></sec>' +
          '<sec><title>Methods:</title><p>We pooled trials.</p></sec>',
      ),
    ).toBe(
      'Background: Multiple monoclonal antibodies are approved.\n\nMethods: We pooled trials.',
    );
  });

  it('keeps a title ending in a period, question mark, or exclamation mark as written', () => {
    expect(
      abstractOf(
        '<sec><title>Study Design.</title><p>Cohort.</p></sec>' +
          '<sec><title>What is known?</title><p>Little.</p></sec>' +
          '<sec><title>Take home!</title><p>Act.</p></sec>',
      ),
    ).toBe('Study Design. Cohort.\n\nWhat is known? Little.\n\nTake home! Act.');
  });

  it('still adds the colon to a title with no terminal punctuation', () => {
    expect(abstractOf('<sec><title>Results</title><p>It worked.</p></sec>')).toBe(
      'Results: It worked.',
    );
  });
});

describe('affiliations of contributors who are not authors (#196)', () => {
  const affiliationsOf = (meta: string): string[] | undefined =>
    parsePmcArticle(jatsArticle(articleXml(meta))).affiliations;

  it("leaves out an <aff> inside an editor's <contrib> (PMC10666927 shape)", () => {
    expect(
      affiliationsOf(
        '<contrib-group><contrib contrib-type="author"><name><surname>Kohrs</surname></name><xref ref-type="aff" rid="aff1">1</xref></contrib>' +
          '<aff id="aff1"><label>1</label>QUEST Center for Responsible Research, Berlin, Germany</aff></contrib-group>' +
          '<contrib-group><contrib contrib-type="editor"><name><surname>Rodgers</surname></name>' +
          '<aff><institution-wrap><institution-id institution-id-type="ror">https://ror.org/04a9tmd77</institution-id><institution>Icahn School of Medicine at Mount Sinai</institution></institution-wrap><country>United States</country></aff></contrib>' +
          '<contrib contrib-type="senior_editor"><name><surname>Zaidi</surname></name><aff><institution>Icahn School of Medicine at Mount Sinai</institution></aff></contrib></contrib-group>',
      ),
    ).toEqual(['1 QUEST Center for Responsible Research, Berlin, Germany']);
  });

  it('leaves out a direct <aff> of a <contrib-group> that holds no author', () => {
    expect(
      affiliationsOf(
        '<contrib-group><contrib><name><surname>Author</surname></name></contrib><aff id="a1">Author Institute</aff></contrib-group>' +
          '<contrib-group><contrib contrib-type="reviewer"><name><surname>Reviewer</surname></name></contrib><aff id="r1">Reviewer Institute</aff></contrib-group>',
      ),
    ).toEqual(['Author Institute']);
  });

  it("keeps an untyped <contrib>'s <aff> and a direct <aff> of a group mixing authors with others", () => {
    expect(
      affiliationsOf(
        '<contrib-group><contrib><name><surname>A</surname></name><aff id="a1">Untyped contributor aff</aff></contrib>' +
          '<contrib contrib-type="editor"><name><surname>E</surname></name></contrib><aff id="a2">Shared group aff</aff></contrib-group>' +
          '<contrib-group><aff id="a3">Group with no contrib</aff></contrib-group>',
      ),
    ).toEqual(['Untyped contributor aff', 'Shared group aff', 'Group with no contrib']);
  });
});

describe('institution identifiers in body text (#208)', () => {
  const fundingSource = (id: string, name: string) =>
    `<funding-source><institution-wrap><institution-id institution-id-type="doi">${id}</institution-id><institution>${name}</institution></institution-wrap></funding-source>`;

  it('names the funder without its id in section prose (PMC11609225 Funding)', () => {
    const article = jatsArticle(
      articleXml(
        '',
        `<sec><title>Funding</title><p>This research was sponsored by the ${fundingSource('10.13039/501100001809', 'National Natural Science Foundation of China')} grant No. <award-id award-type="grant">12250410247</award-id>, and also by the <funding-source>Ministry of Science and Technology of China</funding-source>.</p></sec>` +
          `<sec><title>Declaration of Competing Interest</title><p>Article publishing charges were provided by ${fundingSource('10.13039/501100014881', 'Guangzhou University')}.</p></sec>`,
      ),
    );
    const [funding, declaration] = parsePmcArticle(article).sections;
    expect(funding?.text).toBe(
      'This research was sponsored by the National Natural Science Foundation of China grant No. 12250410247, and also by the Ministry of Science and Technology of China.',
    );
    expect(declaration?.text).toBe(
      'Article publishing charges were provided by Guangzhou University.',
    );
  });

  it('leaves an id out of a table cell and a figure caption too', () => {
    const article = jatsArticle(
      articleXml(
        '',
        `<sec><title>S</title><table-wrap id="T1"><caption><p>Funded by ${fundingSource('10.13039/100000002', 'NIH')}.</p></caption><table><tbody><tr><td>${fundingSource('10.13039/100000001', 'NSF')}</td></tr></tbody></table></table-wrap></sec>`,
      ),
    );
    const table = parsePmcArticle(article).tables?.[0];
    expect(table?.caption).toBe('Funded by NIH.');
    expect(table?.rows).toEqual([['NSF']]);
  });

  it('reads funding prose with no <institution-id> as before', () => {
    const article = jatsArticle(
      articleXml(
        '',
        '<sec><title>Funding</title><p>Supported by the <funding-source><institution-wrap><institution>Wellcome Trust</institution></institution-wrap></funding-source> (grant <award-id>12345</award-id>).</p></sec>',
      ),
    );
    expect(parsePmcArticle(article).sections[0]?.text).toBe(
      'Supported by the Wellcome Trust (grant 12345).',
    );
  });
});

describe('MathML-only formulas in prose (#207)', () => {
  const MML = 'xmlns:mml="http://www.w3.org/1998/Math/MathML"';
  /** A MathML formula with no `<tex-math>`, as PMC11609225 deposits every one. */
  const formula = (id: string, inner: string) =>
    `<mml:math ${MML} id="${id}" altimg="${id}.svg">${inner}</mml:math>`;
  /** `x^{2}`, deposited as MathML alone. */
  const square = formula('Mx', '<mml:msup><mml:mi>x</mml:mi><mml:mn>2</mml:mn></mml:msup>');
  /** The first body section's text, its `<sec>` holding `content`. */
  const sectionText = (content: string) =>
    parsePmcArticle(jatsArticle(articleXml('', `<sec><title>S</title>${content}</sec>`)))
      .sections[0]?.text;

  it('keeps the limits, scripts and spacing of inline formulas in a paragraph (PMC11609225)', () => {
    const text = sectionText(
      '<p>It is evident that <inline-formula>' +
        formula(
          'M24',
          '<mml:msubsup><mml:mrow><mml:mo>∑</mml:mo></mml:mrow><mml:mrow><mml:mtable><mml:mtr><mml:mtd columnalign="center"><mml:mi>j</mml:mi><mml:mo>=</mml:mo><mml:mn>1</mml:mn></mml:mtd></mml:mtr></mml:mtable></mml:mrow><mml:mrow><mml:mi>N</mml:mi></mml:mrow></mml:msubsup><mml:msub><mml:mrow><mml:mi>l</mml:mi></mml:mrow><mml:mrow><mml:mi>i</mml:mi><mml:mi>j</mml:mi></mml:mrow></mml:msub><mml:mo linebreak="goodbreak" linebreakstyle="after">=</mml:mo><mml:mn>0</mml:mn>',
        ) +
        '</inline-formula> for <inline-formula>' +
        formula(
          'M25',
          '<mml:mi>i</mml:mi><mml:mo>=</mml:mo><mml:mn>1</mml:mn><mml:mo>,</mml:mo><mml:mn>2</mml:mn><mml:mo>,</mml:mo><mml:mo>.</mml:mo><mml:mo>.</mml:mo><mml:mo>.</mml:mo><mml:mo>,</mml:mo><mml:mi>N</mml:mi>',
        ) +
        '</inline-formula>.</p>' +
        '<p><italic toggle="yes">Which also hold the</italic>\n<inline-formula>' +
        formula(
          'M27',
          '<mml:mo stretchy="false">(</mml:mo><mml:mi>N</mml:mi><mml:mo>−</mml:mo><mml:msup><mml:mrow><mml:mi>M</mml:mi></mml:mrow><mml:mrow><mml:mi>T</mml:mi></mml:mrow></mml:msup><mml:msup><mml:mrow><mml:mi>L</mml:mi></mml:mrow><mml:mrow><mml:mo>−</mml:mo><mml:mn>1</mml:mn></mml:mrow></mml:msup><mml:mi>M</mml:mi><mml:mo stretchy="false">)</mml:mo><mml:mo>&lt;</mml:mo><mml:mn>0</mml:mn><mml:mspace width="0.25em"/><mml:mi>a</mml:mi><mml:mi>n</mml:mi><mml:mi>d</mml:mi><mml:mspace width="0.25em"/><mml:mi>L</mml:mi><mml:mo>&lt;</mml:mo><mml:mn>0</mml:mn>',
        ) +
        '</inline-formula></p>',
    );
    expect(text).toBe(
      'It is evident that ∑_{j=1}^{N}l_{ij}=0 for i=1,2,...,N.\n\nWhich also hold the (N−M^{T}L^{−1}M)<0 and L<0',
    );
  });

  it('keeps the rows and cells of a matrix in a displayed formula (PMC11609225)', () => {
    const cell = (inner: string) => `<mml:mtd columnalign="center">${inner}</mml:mtd>`;
    const row = (...cells: string[]) => `<mml:mtr>${cells.map(cell).join('')}</mml:mtr>`;
    const neg = (n: string) => `<mml:mo>−</mml:mo><mml:mn>${n}</mml:mn>`;
    const n = (v: string) => `<mml:mn>${v}</mml:mn>`;
    const text = sectionText(
      '<statement id="en0010"><label>Lemma 2.1</label><p><italic>Inequality hold for the matrices L, M, N</italic></p><p>\n<disp-formula id="fm0020">' +
        formula(
          'M26',
          `<mml:mrow><mml:mo>(</mml:mo><mml:mtable>${row('<mml:mi>L</mml:mi>', '<mml:mi>M</mml:mi>')}${row('<mml:msup><mml:mrow><mml:mi>M</mml:mi></mml:mrow><mml:mrow><mml:mi>T</mml:mi></mml:mrow></mml:msup>', '<mml:mi>N</mml:mi>')}</mml:mtable><mml:mo>)</mml:mo></mml:mrow><mml:mo>&lt;</mml:mo><mml:mn>0</mml:mn><mml:mo>.</mml:mo>`,
        ) +
        '</disp-formula>\n</p></statement>' +
        '<disp-formula id="fm0300">' +
        formula(
          'M127',
          `<mml:mi>M</mml:mi><mml:mo>=</mml:mo><mml:mrow><mml:mo>(</mml:mo><mml:mtable>${row(neg('4.4'), n('0'), n('1.2'))}${row(n('0'), neg('4.3'), n('0'))}${row(n('0.9'), n('0'), neg('4.6'))}</mml:mtable><mml:mo>)</mml:mo></mml:mrow><mml:mo>.</mml:mo>`,
        ) +
        '</disp-formula>',
    );
    expect(text).toBe(
      'Lemma 2.1 Inequality hold for the matrices L, M, N\n\n(L & M \\\\ M^{T} & N)<0.\n\nM=(−4.4 & 0 & 1.2 \\\\ 0 & −4.3 & 0 \\\\ 0.9 & 0 & −4.6).',
    );
  });

  it('reads a formula sitting directly in a <p>, an abstract, a list item and a caption', () => {
    const article = parsePmcArticle(
      jatsArticle(
        articleXml(
          `<abstract><p>We bound <inline-formula>${square}</inline-formula>.</p></abstract>`,
          `<sec><title>S</title><p>Direct ${square} here.</p>` +
            `<list list-type="bullet"><list-item><p>Item ${square}.</p></list-item></list>` +
            `<fig id="F1"><label>Figure 1</label><caption><title>Plot of <inline-formula>${square}</inline-formula>.</title><p>Axis ${square}.</p></caption><graphic xlink:href="f1.jpg"/></fig>` +
            `<table-wrap id="T1"><caption><p>Values of ${square}</p></caption><table><tbody><tr><td>${square}</td></tr></tbody></table></table-wrap></sec>`,
        ),
      ),
    );
    expect(article.abstract).toBe('We bound x^{2}.');
    expect(article.sections[0]?.text).toBe(
      'Direct x^{2} here.\n\n- Item x^{2}.\n\n[Figure: Figure 1]',
    );
    expect(article.assets?.[0]?.caption).toBe('Plot of x^{2}. Axis x^{2}.');
    expect(article.tables?.[0]?.caption).toBe('Values of x^{2}');
    expect(article.tables?.[0]?.rows).toEqual([['x^{2}']]);
  });

  it('reads the MathML of an <alternatives> that holds no <tex-math>, and the TeX of one that does, once each', () => {
    const graphic = '<inline-graphic xlink:href="x.gif"/>';
    const tex = '<tex-math>\\begin{document}$$y^2$$\\end{document}</tex-math>';
    expect(
      sectionText(
        `<p>A <inline-formula><alternatives>${graphic}${square}</alternatives></inline-formula>, B <inline-formula><alternatives>${tex}${square}</alternatives></inline-formula>.</p>`,
      ),
    ).toBe('A x^{2}, B $$y^2$$.');
  });
});

describe('line breaks before closing punctuation in prose (#225)', () => {
  const MML = 'xmlns:mml="http://www.w3.org/1998/Math/MathML"';
  /** A MathML formula with no `<tex-math>`, as PMC11609225 deposits every one. */
  const formula = (inner: string) =>
    `<inline-formula><mml:math ${MML}>${inner}</mml:math></inline-formula>`;
  const lessThanZero = formula('<mml:mi>L</mml:mi><mml:mo>&lt;</mml:mo><mml:mn>0</mml:mn>');
  const indices = formula(
    '<mml:mi>j</mml:mi><mml:mo>=</mml:mo><mml:mn>1</mml:mn><mml:mo>,</mml:mo><mml:mn>2</mml:mn>',
  );

  it('reads PMC11609225 paragraphs with no space before the punctuation that follows a formula', () => {
    const article = parsePmcArticle(
      jatsArticle(
        articleXml(
          `<abstract><p>Both hold for ${indices}\n<italic toggle="yes">,</italic> so it converges.</p></abstract>`,
          '<sec><title>S</title>' +
            `<p><italic toggle="yes">Which also hold the</italic>\n${lessThanZero}\n<italic toggle="yes">.</italic></p>` +
            `<p>It maps (bounded sets of <bold>N</bold>\n<italic toggle="yes">)</italic> into <list list-type="bullet"><list-item><p>sets ${indices}\n<italic>;</italic></p></list-item></list></p>` +
            `<fig id="F1"><label>Figure 1</label><caption><title>Error for ${lessThanZero}\n<italic>.</italic></title></caption><graphic xlink:href="f1.jpg"/></fig>` +
            '</sec>',
        ),
      ),
    );
    expect(article.abstract).toBe('Both hold for j=1,2, so it converges.');
    expect(article.sections[0]?.text).toBe(
      'Which also hold the L<0.\n\nIt maps (bounded sets of N) into\n\n- sets j=1,2;\n\n[Figure: Figure 1]',
    );
    expect(article.assets?.[0]?.caption).toBe('Error for L<0.');
  });

  it('keeps a space-only gap, a gap before "(", and a line break before a word', () => {
    const article = parsePmcArticle(
      jatsArticle(
        articleXml(
          '',
          `<sec><title>S</title><p>Hold ${lessThanZero} . Then ${lessThanZero}\n(see) and ${lessThanZero}\nmore.</p></sec>`,
        ),
      ),
    );
    expect(article.sections[0]?.text).toBe('Hold L<0 . Then L<0 (see) and L<0 more.');
  });
});

describe('reference fields that run together (#209)', () => {
  /** The `references[]` of an article whose `<back>` holds `refs`. */
  const referencesOf = (refs: string) =>
    extractReferences(
      jatsArticle(
        `<article><front><article-meta><article-id pub-id-type="pmcid">PMC1</article-id></article-meta></front><back><ref-list>${refs}</ref-list></back></article>`,
      ),
    );
  const name = (surname: string, given: string) =>
    `<name name-style="western"><surname>${surname}</surname><given-names>${given}</given-names></name>`;

  it('separates zero-gap <name>s with ", " and reads an empty <etal/> as "et al." (PMC10754557 R19)', () => {
    const [ref] = referencesOf(
      `<ref id="R19"><label>[19]</label><mixed-citation publication-type="journal"><person-group person-group-type="author">${name('Zwierenga', 'F')}${name('van Veggel', 'B')}${name('Hendriks', 'LEL')}<etal/></person-group>. ` +
        '<article-title>High dose osimertinib in patients with advanced stage EGFR exon 20 mutation-positive NSCLC.</article-title>\n<source>Lung Cancer</source>. <year>2022</year>;<volume>170</volume>:<fpage>133</fpage>–<lpage>40</lpage>.</mixed-citation></ref>',
    );
    expect(ref?.citation).toBe(
      'Zwierenga F, van Veggel B, Hendriks LEL, et al. High dose osimertinib in patients with advanced stage EGFR exon 20 mutation-positive NSCLC. Lung Cancer. 2022;170:133–40.',
    );
  });

  it('separates names a newline alone divides, and closes "et al." with the source period (PMC12266799)', () => {
    const [ref] = referencesOf(
      `<ref id="r1"><mixed-citation>\n<person-group person-group-type="author">\n${name('Berzigotti', 'A')}\n${name('García-Pagán', 'JC')}\n<etal/>\n</person-group>. <article-title>Elastography and spleen size</article-title>. <source>Gastroenterology</source>.</mixed-citation></ref>`,
    );
    expect(ref?.citation).toBe(
      'Berzigotti A, García-Pagán JC, et al. Elastography and spleen size. Gastroenterology.',
    );
  });

  it('reads an <etal/> outside the <person-group> after source punctuation (PMC10164684, PMC11572527, PMC13610153)', () => {
    const refs = referencesOf(
      `<ref id="a"><mixed-citation>${name('Liao', 'KP')}, ${name('Cai', 'T')}, <etal/>\n<article-title>Development of phenotype algorithms</article-title>.</mixed-citation></ref>` +
        `<ref id="b"><mixed-citation><person-group person-group-type="author">${name('Wray', 'NR')}, ${name('Ripke', 'S')}</person-group>, <etal/>. <article-title>Genome-wide association analyses</article-title>.</mixed-citation></ref>` +
        `<ref id="c"><mixed-citation><person-group person-group-type="author">${name('Hirsch', 'JS')}${name('Ng', 'JH')}<etal/></person-group>; <collab>Northwell COVID-19 Research Consortium</collab>. <article-title>Acute kidney injury</article-title>.</mixed-citation></ref>`,
    );
    expect(refs.map((ref) => ref.citation)).toEqual([
      'Liao KP, Cai T, et al. Development of phenotype algorithms.',
      'Wray NR, Ripke S, et al. Genome-wide association analyses.',
      'Hirsch JS, Ng JH, et al.; Northwell COVID-19 Research Consortium. Acute kidney injury.',
    ]);
  });

  it('keeps an <etal> that carries its own text, and a source "et al.." the renderer did not supply, as written', () => {
    const refs = referencesOf(
      `<ref id="a"><mixed-citation><person-group>${name('Smith', 'J')}, <etal>et al</etal></person-group>. <source>Cell</source>.</mixed-citation></ref>` +
        '<ref id="b"><mixed-citation><string-name><surname>Doe</surname> <given-names>K</given-names></string-name> et al.. <source>Cell</source>.</mixed-citation></ref>',
    );
    expect(refs.map((ref) => ref.citation)).toEqual([
      'Smith J, et al. Cell.',
      'Doe K et al.. Cell.',
    ]);
  });

  it('joins an <element-citation> page range and volume(issue) (PMC11292240 bib2)', () => {
    const [ref] = referencesOf(
      `<ref id="bib2"><label>2</label><element-citation publication-type="journal"><person-group person-group-type="author">${name('Pasteur', 'M.C.')}${name('Bilton', 'D.')}</person-group>` +
        '<article-title>British thoracic society guideline for non-CF bronchiectasis</article-title><source>Thorax</source><volume>65</volume><issue>SUPPL. 1</issue><year>2010</year><fpage>i1</fpage><lpage>i58</lpage>' +
        '<pub-id pub-id-type="pmid">20627931</pub-id></element-citation></ref>',
    );
    expect(ref?.citation).toBe(
      'Pasteur M.C., Bilton D. British thoracic society guideline for non-CF bronchiectasis Thorax 65(SUPPL. 1) 2010 i1–i58 PMID 20627931',
    );
    expect(ref?.label).toBe('2');
  });

  it('leaves <element-citation> fields that are not an adjacent pair spaced as before', () => {
    const [ref] = referencesOf(
      '<ref id="r"><element-citation><source>Nurse Res.</source><volume>16</volume><year>2008</year><issue>1</issue><fpage>56</fpage>\n<elocation-id>e5</elocation-id><lpage>71</lpage></element-citation></ref>',
    );
    expect(ref?.citation).toBe('Nurse Res. 16 2008 1 56 e5 71');
  });

  it('drops the square brackets a <label> is printed in, and keeps every other label as printed', () => {
    const refs = referencesOf(
      '<ref id="R19"><label>[19]</label><mixed-citation>A.</mixed-citation></ref>' +
        '<ref id="B1"><label>1.</label><mixed-citation>B.</mixed-citation></ref>' +
        '<ref id="C3"><label>(3)</label><mixed-citation>C.</mixed-citation></ref>' +
        '<ref id="D4"><label>[4]–[5]</label><mixed-citation>D.</mixed-citation></ref>',
    );
    expect(refs.map((ref) => ref.label)).toEqual(['19', '1.', '(3)', '[4]–[5]']);
  });
});

describe('formatting whitespace before closing punctuation in a reference (#219)', () => {
  /** The citations of an article whose `<back>` holds `refs`. */
  const citationsOf = (refs: string) =>
    extractReferences(
      jatsArticle(
        `<article><front><article-meta><article-id pub-id-type="pmcid">PMC1</article-id></article-meta></front><back><ref-list>${refs}</ref-list></back></article>`,
      ),
    ).map((ref) => ref.citation);
  /** A pretty-printed `<name>` on a line of its own, as PMC12266799 deposits it. */
  const name = (surname: string, given: string) =>
    `\n<name name-style="western"><surname>${surname}</surname><given-names>${given}</given-names></name>`;
  /** A pretty-printed `<string-name>`, every part on a line of its own (PMC12806063). */
  const stringName = (surname: string, given?: string) =>
    `<string-name name-style="western">\n<surname>${surname}</surname>${given ? `\n<given-names>${given}</given-names>` : ''}\n</string-name>`;

  it('keeps the spacing the citation text itself puts before punctuation, and the space before an opening bracket', () => {
    expect(
      citationsOf(
        '<ref id="a"><mixed-citation><source>Lancet</source> : <volume>12</volume>  ; <fpage>3</fpage>\t.</mixed-citation></ref>' +
          `<ref id="b"><mixed-citation><person-group>${name('Henry', 'L')}\n</person-group> (<year>2020</year>) [<fpage>1</fpage>]</mixed-citation></ref>` +
          `<ref id="c"><mixed-citation>${stringName('Henry', 'L')}\n– <source>Cell</source>\n– <year>2020</year></mixed-citation></ref>`,
      ),
    ).toEqual(['Lancet : 12 ; 3 .', 'Henry L (2020) [1]', 'Henry L – Cell – 2020']);
  });

  it('leaves whitespace that only the citation text holds, with no element before it, as written', () => {
    expect(
      citationsOf(
        '<ref id="a"><mixed-citation>Smith J\n. <source>Cell</source>, 2020 ,\n12.</mixed-citation></ref>',
      ),
    ).toEqual(['Smith J . Cell, 2020 , 12.']);
  });

  it('drops the line break a <person-group> holds before its close tag (PMC12266799 R1)', () => {
    expect(
      citationsOf(
        `<ref id="R1"><label>1</label><mixed-citation publication-type="journal">\n<person-group person-group-type="author">${name('Younossi', 'ZM')}${name('Wong', 'G')}${name('Anstee', 'QM')}${name('Henry', 'L')}\n</person-group>. <article-title>The global burden of liver disease</article-title>. <source>Clin Gastroenterol Hepatol</source>. <year>2023</year>;<volume>21</volume>:<fpage>1978</fpage>–<lpage>1991</lpage>.<pub-id pub-id-type="pmid">37121527</pub-id>\n<pub-id pub-id-type="doi" assigning-authority="pmc">10.1016/j.cgh.2023.04.015</pub-id></mixed-citation></ref>`,
      ),
    ).toEqual([
      'Younossi ZM, Wong G, Anstee QM, Henry L. The global burden of liver disease. Clin Gastroenterol Hepatol. 2023;21:1978–1991. PMID 37121527 DOI 10.1016/j.cgh.2023.04.015',
    ]);
  });

  it('drops the indentation inside a <string-name> and the line break after a <collab> (PMC12806063)', () => {
    expect(
      citationsOf(
        `<ref id="b1"><mixed-citation>\n${stringName('Li', 'X')}, ${stringName('Shi', 'J')}, ${stringName('Li', 'LM')}. <article-title>The human intelligence evolved from proximal <italic toggle="yes">cis</italic>‐regulatory saltations</article-title>. <source>Quant Biol</source>.</mixed-citation></ref>` +
          '<ref id="b11"><mixed-citation>\n<collab collab-type="authors">The UniProt Consortium</collab>\n. <article-title>UniProt: a worldwide hub of protein knowledge</article-title>. <source>Nucleic Acids Res</source>.</mixed-citation></ref>',
      ),
    ).toEqual([
      'Li X, Shi J, Li LM. The human intelligence evolved from proximal cis‐regulatory saltations. Quant Biol.',
      'The UniProt Consortium. UniProt: a worldwide hub of protein knowledge. Nucleic Acids Res.',
    ]);
  });

  it('applies inside a <person-group> as well as at the citation level (PMC12874376)', () => {
    const deMoura =
      '<string-name name-style="western">\n<surname>de Moura</surname>, <given-names>C. E. V.</given-names>\n</string-name>';
    const sokolov =
      '<string-name name-style="western">\n<surname>Sokolov</surname>, <given-names>A. Yu.</given-names>\n</string-name>';
    expect(
      citationsOf(
        // `;` inside the wrapper after a <string-name>; nothing before the title.
        `<ref id="a"><mixed-citation>\n<person-group person-group-type="allauthors">\n${deMoura}; ${sokolov}\n</person-group>\n<article-title>Prism</article-title>. <year>2025</year>.</mixed-citation></ref>` +
          // Whitespace two wrappers deep — a <string-name>'s, then its <person-group>'s — before `,`.
          `<ref id="b"><mixed-citation><person-group>${stringName('Stanton', 'J.')}\n</person-group>, <source>Cell</source>.</mixed-citation></ref>`,
      ),
    ).toEqual(['de Moura, C. E. V.; Sokolov, A. Yu. Prism. 2025.', 'Stanton J., Cell.']);
  });

  it.each([
    ['.', 'Lancet.'],
    [',', 'Lancet,'],
    [';', 'Lancet;'],
    [':', 'Lancet:'],
    [')', 'Lancet)'],
    [']', 'Lancet]'],
  ])('drops it before "%s"', (mark, expected) => {
    // Inside the element, outside it with a line break, and both.
    expect(
      citationsOf(
        `<ref id="a"><mixed-citation><source>Lancet  </source>${mark}</mixed-citation></ref>` +
          `<ref id="b"><mixed-citation><source>Lancet</source>\n  ${mark}</mixed-citation></ref>` +
          `<ref id="c"><mixed-citation><source>Lancet\t</source>  ${mark}</mixed-citation></ref>`,
      ),
    ).toEqual([expected, expected, expected]);
  });
});

describe('boxed text set apart from the body (#210)', () => {
  /** The sections of an article whose `<body>` holds `body`. */
  const sectionsOf = (body: string) => parsePmcArticle(jatsArticle(articleXml('', body))).sections;

  it('opens a floating box with its label and title and closes it before the body resumes (PMC10666927)', () => {
    const [section] = sectionsOf(
      '<sec><title>Introduction</title><p>Members organized a virtual brainstorming event (see <xref rid="box1" ref-type="boxed-text">Box 1</xref>).</p>' +
        '<boxed-text id="box1" position="float"><label>Box 1.</label><caption><title>Virtual unconference format</title></caption><p>In March 2022, 96 participants took part.</p></boxed-text>' +
        '<p>The first section of this paper provides a brief overview.</p></sec>',
    );
    expect(section?.text).toBe(
      'Members organized a virtual brainstorming event (see Box 1).\n\n' +
        '[Box: Box 1. Virtual unconference format]\n\nIn March 2022, 96 participants took part.\n\n[End of box]\n\n' +
        'The first section of this paper provides a brief overview.',
    );
  });

  it('names a box by its title alone, keeps its caption paragraphs, and delimits one nested in a <p>', () => {
    const [section] = sectionsOf(
      '<sec><title>Summary</title><p>Before the box.<boxed-text><caption><title>Highlights</title><p>Caption note.</p></caption>' +
        '<p>Fusions are rare.</p><list list-type="bullet"><list-item><p>Actionable.</p></list-item></list></boxed-text>After the box.</p></sec>',
    );
    expect(section?.text).toBe(
      'Before the box.\n\n[Box: Highlights]\n\nCaption note.\n\nFusions are rare.\n\n- Actionable.\n\n[End of box]\n\nAfter the box.',
    );
  });

  it('delimits a box inside a box, each closing in order', () => {
    const [section] = sectionsOf(
      '<sec><title>S</title><boxed-text><label>Box 2</label><p>Outer.</p><boxed-text><caption><title>Inner</title></caption><p>Inside.</p></boxed-text><p>Outer again.</p></boxed-text></sec>',
    );
    expect(section?.text).toBe(
      '[Box: Box 2]\n\nOuter.\n\n[Box: Inner]\n\nInside.\n\n[End of box]\n\nOuter again.\n\n[End of box]',
    );
  });

  it('keeps a named box with no readable content as its opening line, and an unnamed one out', () => {
    const [section] = sectionsOf(
      '<sec><title>S</title><p>Prose.</p><boxed-text><caption><title>Figure panel</title></caption><graphic href="a.jpg"/></boxed-text>' +
        '<boxed-text><graphic href="b.jpg"/></boxed-text></sec>',
    );
    expect(section?.text).toBe('Prose.\n\n[Box: Figure panel]');
  });

  it('leaves a titled box that forms a section of its own as it read before', () => {
    expect(
      sectionsOf(
        '<boxed-text><caption><title>Key messages:</title></caption><p>In this cohort:</p><list list-type="bullet"><list-item><p>Dupilumab helped.</p></list-item></list></boxed-text>' +
          '<sec><title>Methods</title><p>Text.</p></sec>',
      ),
    ).toEqual([
      { title: 'Key messages:', text: 'In this cohort:\n\n- Dupilumab helped.' },
      { title: 'Methods', text: 'Text.' },
    ]);
  });
});

describe('back matter as sections (#206)', () => {
  const BODY = '<sec><title>Results</title><p>Body text.</p></sec>';
  const REFS =
    '<ref-list><ref id="R1"><mixed-citation>Alpha A. A study. 2020.</mixed-citation></ref></ref-list>';

  /** Parse an `<article>` carrying `body` and `back` as its `<body>` and `<back>`, each only when given. */
  const parseArticle = ({ body, back }: { body?: string | undefined; back?: string | undefined }) =>
    parsePmcArticle(
      jatsArticle(
        '<article><front><article-meta><article-id pub-id-type="pmcid">PMC1</article-id></article-meta></front>' +
          (body === undefined ? '' : `<body>${body}</body>`) +
          (back === undefined ? '' : `<back>${back}</back>`) +
          '</article>',
      ),
    );

  it('leaves an article whose <back> holds only references, or that has no <back>, as it read before', () => {
    for (const back of [REFS, `<app-group>${REFS}</app-group>`, undefined]) {
      const parsed = parseArticle({ body: BODY, back });
      expect(parsed.sections).toEqual([{ title: 'Results', text: 'Body text.' }]);
      expect('backSections' in parsed).toBe(false);
      expect(parsed.references ?? []).toEqual(
        back ? [{ id: 'R1', citation: 'Alpha A. A study. 2020.' }] : [],
      );
    }
  });

  it('reads a back-matter element inside a body <sec> as that section’s text, a <fn-group> one paragraph per <fn> (#229)', () => {
    const parsed = parseArticle({
      body:
        '<sec><title>Methods</title><p>Text.</p>' +
        '<notes><title>Note</title><p>Body note.</p><table-wrap id="T1"><table><tbody><tr><td>a</td><td>b</td></tr></tbody></table></table-wrap></notes>' +
        '<fn-group><title>Group</title><fn><p>One.</p></fn><fn><p>Two.</p></fn></fn-group></sec>',
    });
    expect(parsed.sections).toEqual([
      { title: 'Methods', text: 'Text.\n\nNote Body note.\n\nGroup\n\nOne.\n\nTwo.' },
    ]);
    expect(parsed.tables?.map((tb) => tb.sectionTitle)).toEqual(['Methods']);
  });

  it('returns every <back> child but <ref-list> as a section in source order, titled by its element when it carries no title or label', () => {
    const parsed = parseArticle({
      body: BODY,
      back:
        '<ack><p>Thanks to the lab.</p></ack>' +
        '<fn-group><fn><p>Publisher’s note.</p></fn></fn-group>' +
        REFS +
        '<notes notes-type="data-availability"><title>Data Availability Statement</title><p>On request.</p></notes>' +
        '<notes><p>An untitled note.</p></notes>' +
        '<bio><p>The author studies twins.</p></bio>' +
        '<glossary><array><tbody>' +
        '<tr><td>RSNA</td><td>Radiological Society of North America</td></tr>' +
        '<tr><td>CI</td><td>confidence interval </td></tr>' +
        '</tbody></array></glossary>' +
        '<sec sec-type="funding-information"><title>Funding</title><p>Grant 1.</p></sec>' +
        '<notes><label>Note 1</label><p>A labelled note.</p></notes>',
    });
    expect(parsed.sections).toEqual([{ title: 'Results', text: 'Body text.' }]);
    expect(parsed.backSections).toEqual([
      { title: 'Acknowledgments', text: 'Thanks to the lab.' },
      { title: 'Footnotes', text: 'Publisher’s note.' },
      { title: 'Data Availability Statement', text: 'On request.' },
      { title: 'Notes', text: 'An untitled note.' },
      { title: 'Biography', text: 'The author studies twins.' },
      {
        title: 'Glossary',
        text: '- RSNA — Radiological Society of North America\n- CI — confidence interval',
      },
      { title: 'Funding', text: 'Grant 1.' },
      { label: 'Note 1', text: 'A labelled note.' },
    ]);
    expect(parsed.references).toHaveLength(1);
  });

  it('takes the title of a titled block that is all a back-matter element holds', () => {
    const parsed = parseArticle({
      body: BODY,
      back: '<glossary><def-list><title>Abbreviations</title><def-item><term>CI</term><def><p>confidence interval</p></def></def-item></def-list></glossary>',
    });
    expect(parsed.backSections).toEqual([
      { title: 'Abbreviations', text: '- CI — confidence interval' },
    ]);
  });

  it('splices an untitled <app-group> into its <app>s and nests the <app>s of a titled one', () => {
    const parsed = parseArticle({
      body: BODY,
      back:
        '<app-group><app id="app1"><title>Appendix A</title><p>Search strategy.</p></app>' +
        `<app id="app2"><p>Untitled appendix.</p></app>${REFS}</app-group>` +
        '<app-group><title>Appendices</title><app><title>Appendix C</title><p>Scale.</p></app></app-group>',
    });
    expect(parsed.backSections).toEqual([
      { title: 'Appendix A', text: 'Search strategy.' },
      { title: 'Appendix', text: 'Untitled appendix.' },
      { title: 'Appendices', text: '', subsections: [{ title: 'Appendix C', text: 'Scale.' }] },
    ]);
  });

  it('keeps the content an untitled <app-group> holds besides its <app>s', () => {
    // JATS lets an <app-group> carry paragraphs, lists and figures ahead of its
    // <app>s; splicing in only the <app>s dropped them.
    const parsed = parseArticle({
      body: BODY,
      back:
        '<app-group><p>Two appendices follow.</p>' +
        '<list list-type="bullet"><list-item><p>Search terms</p></list-item></list>' +
        '<app><title>Appendix A</title><p>Search strategy.</p></app></app-group>',
    });
    expect(parsed.backSections).toEqual([
      { text: 'Two appendices follow.\n\n- Search terms' },
      { title: 'Appendix A', text: 'Search strategy.' },
    ]);
  });

  it('nests a back-matter element inside another as a subsection, at every depth', () => {
    const parsed = parseArticle({
      body: BODY,
      back:
        // PMC10799778's Springer `Declarations`, one level deeper.
        '<notes><title>Declarations</title>' +
        '<notes id="FPar1"><title>Ethics approval</title><p>Not applicable.</p></notes>' +
        '<notes id="FPar2"><title>Conflict of interest</title><p>None.</p>' +
        '<notes><title>Funding disclosure</title><p>Grant.</p></notes></notes></notes>' +
        // PMC10666927's eLife `Additional information`: titled groups in a back <sec>.
        '<sec sec-type="additional-information"><title>Additional information</title>' +
        '<fn-group content-type="competing-interest"><title>Competing interests</title><fn><p>No competing interests declared.</p></fn></fn-group>' +
        '<fn-group content-type="author-contribution"><title>Author contributions</title><fn><p>Investigation.</p></fn><fn><p>Conceptualization, Methodology.</p></fn></fn-group></sec>',
    });
    expect(parsed.backSections).toEqual([
      {
        title: 'Declarations',
        text: '',
        subsections: [
          { title: 'Ethics approval', text: 'Not applicable.' },
          {
            title: 'Conflict of interest',
            text: 'None.',
            subsections: [{ title: 'Funding disclosure', text: 'Grant.' }],
          },
        ],
      },
      {
        title: 'Additional information',
        text: '',
        subsections: [
          { title: 'Competing interests', text: 'No competing interests declared.' },
          {
            title: 'Author contributions',
            text: 'Investigation.\n\nConceptualization, Methodology.',
          },
        ],
      },
    ]);
  });

  it('reads each <fn> as a paragraph of its own', () => {
    const parsed = parseArticle({
      body: BODY,
      back:
        // PMC10754557's two footnote groups, and the Springer and Elsevier note shapes.
        '<fn-group><fn fn-type="abbr"><p><def-list><title>Abbreviations:</title>' +
        '<def-item><term>AEs</term><def><p>adverse events</p></def></def-item>' +
        '<def-item><term>CNS</term><def><p>central nervous system</p></def></def-item></def-list></p></fn></fn-group>' +
        '<fn-group><fn fn-type="equal"><p>HH and XZ contributed equally to this work.</p></fn>' +
        '<fn fn-type="other"><p>Data sharing not applicable to this article.</p></fn>' +
        '<fn id="appsec2" fn-type="supplementary-material"><label>Appendix A</label><p>Supplementary data online.</p></fn>' +
        '<fn><p><bold>Publisher’s Note</bold></p><p>Springer Nature remains neutral.</p></fn></fn-group>',
    });
    expect(parsed.backSections).toEqual([
      {
        title: 'Footnotes',
        subjects: expect.arrayContaining(['abbreviation']),
        text: 'Abbreviations:\n- AEs — adverse events\n- CNS — central nervous system',
      },
      {
        title: 'Footnotes',
        subjects: expect.arrayContaining(['equal contribution', 'supplementary material']),
        text:
          'HH and XZ contributed equally to this work.\n\n' +
          'Data sharing not applicable to this article.\n\n' +
          'Appendix A Supplementary data online.\n\n' +
          'Publisher’s Note\n\nSpringer Nature remains neutral.',
      },
    ]);
  });

  it('reads each <p> of a back-matter <fn> as a paragraph of its own, its <label> leading the first', () => {
    // BMC's footnote shape (PMC4392481): read as one run, the heading <p> fused
    // into the statement after it (`Competing interests The authors declare…`).
    const parsed = parseArticle({
      body: BODY,
      back:
        '<fn-group><fn><p><bold>Competing interests</bold></p><p>The authors declare none.</p>' +
        '<p>THA was employed by FHI 360.</p></fn>' +
        '<fn><label>1</label><p>First note.</p><p>Second paragraph.</p></fn>' +
        '<fn>Inline <italic>only</italic> note.</fn></fn-group>',
    });
    expect(parsed.backSections).toEqual([
      {
        title: 'Footnotes',
        text:
          'Competing interests\n\nThe authors declare none.\n\nTHA was employed by FHI 360.\n\n' +
          '1 First note.\n\nSecond paragraph.\n\n' +
          'Inline only note.',
      },
    ]);
  });

  it('renders an <array> one row per line, its cells joined as a <def-list> item joins term and definition', () => {
    // The default arm flattened every cell into one run (`CodeMeaningAAlpha…`).
    const [section] = parseArticle({
      body:
        '<sec><title>Methods</title><p>Codes used:</p><array><tbody>' +
        '<tr><th>Code</th><th>Meaning</th></tr>' +
        '<tr><td>A</td><td>Alpha</td><td/></tr>' +
        '<tr><td>B</td><td>Beta <italic>b</italic></td><td>2</td></tr>' +
        '</tbody></array></sec>',
    }).sections;
    expect(section?.text).toBe('Codes used:\n\n- Code — Meaning\n- A — Alpha\n- B — Beta b — 2');
  });

  it('names the back-matter section a table or asset sits in, and keeps one the table emptied as a heading', () => {
    const parsed = parseArticle({
      body: BODY,
      back:
        '<notes><title>Data Availability</title><p>Files:<supplementary-material id="S1"><label>File S1</label><media xlink:href="s1.csv"/></supplementary-material></p></notes>' +
        '<fn-group><fn><p>Table note.<table-wrap id="TF"><table><tbody><tr><td>f</td></tr></tbody></table></table-wrap></p></fn></fn-group>' +
        '<notes><title>Declarations</title><notes><title>Ethics</title><p>Approved.</p>' +
        '<table-wrap id="TN"><table><tbody><tr><td>n</td></tr></tbody></table></table-wrap></notes></notes>' +
        '<app-group><app><title>Appendix C</title><table-wrap id="TA1"><label>Table A1</label>' +
        '<table><tbody><tr><td>Study</td><td>Score</td></tr></tbody></table></table-wrap></app>' +
        '<app><label>Appendix D</label><table-wrap id="TL"><table><tbody><tr><td>l</td></tr></tbody></table></table-wrap></app></app-group>',
    });
    expect(parsed.tables?.map((tb) => [tb.id, tb.sectionTitle])).toEqual([
      ['TF', 'Footnotes'],
      ['TN', 'Ethics'],
      ['TA1', 'Appendix C'],
      // A labelled appendix takes no element title, so it names nothing, as a labelled <sec> would.
      ['TL', undefined],
    ]);
    expect(parsed.assets?.map((a) => [a.id, a.sectionTitle])).toEqual([
      ['S1', 'Data Availability'],
    ]);
    expect(parsed.backSections).toEqual([
      { title: 'Data Availability', text: 'Files:\n\n[Supplementary: File S1]' },
      { title: 'Footnotes', text: 'Table note.' },
      { title: 'Declarations', text: '', subsections: [{ title: 'Ethics', text: 'Approved.' }] },
      { title: 'Appendix C', text: '' },
      { label: 'Appendix D', text: '' },
    ]);
    // Cells reach `tables[]` alone, never the section text.
    expect(JSON.stringify(parsed.backSections)).not.toContain('Study');
  });

  it('returns the back matter of an article with no body apart from its empty body sections', () => {
    const parsed = parseArticle({ back: '<ack><title>Acknowledgements</title><p>None.</p></ack>' });
    expect(parsed.sections).toEqual([]);
    expect(parsed.backSections).toEqual([{ title: 'Acknowledgements', text: 'None.' }]);
  });
});

describe('the subject a section with no heading declares (#374)', () => {
  const CONFLICT = 'competing interests statement';
  const FUNDING = 'funding statement';
  const table = (id: string) =>
    `<table-wrap id="${id}"><table><tbody><tr><td>${id}</td></tr></tbody></table></table-wrap>`;
  const file = (id: string) =>
    `<supplementary-material id="${id}"><media xlink:href="${id}.pdf"/></supplementary-material>`;

  const parseArticle = ({ front = '', body = '', back = '' }) =>
    parsePmcArticle(
      jatsArticle(
        '<article xmlns:xlink="http://www.w3.org/1999/xlink"><front><article-meta><article-id pub-id-type="pmcid">PMC1</article-id></article-meta>' +
          `${front}</front><body><sec><title>Results</title><p>Body.</p></sec>${body}</body><back>${back}</back></article>`,
      ),
    );
  /** Whether a section declares the subject named, else its absence. */
  const declares = (subjects: string[] | undefined, name: string) =>
    subjects?.includes(subjectKey(name)) ?? false;

  it('carries the subject of an untitled <notes> beside the title its element names', () => {
    const { backSections } = parseArticle({
      front: '<notes notes-type="data-availability"><p>On request.</p></notes>',
      back:
        '<notes notes-type="COI-statement"><p>None.</p></notes>' +
        '<notes notes-type="funding-statement"><p>Grant.</p></notes>' +
        '<notes><p>Untyped.</p></notes>',
    });
    expect(backSections?.map((s) => [s.title, s.text])).toEqual([
      ['Notes', 'None.'],
      ['Notes', 'Grant.'],
      ['Notes', 'Untyped.'],
      ['Notes', 'On request.'],
    ]);
    expect(backSections?.map((s) => declares(s.subjects, CONFLICT))).toEqual([
      true,
      false,
      false,
      false,
    ]);
    expect(backSections?.map((s) => declares(s.subjects, FUNDING))).toEqual([
      false,
      true,
      false,
      false,
    ]);
    expect(declares(backSections?.[3]?.subjects, 'data availability statement')).toBe(true);
    expect(backSections?.[2]).not.toHaveProperty('subjects');
  });

  it('carries the subjects of the footnotes in an untitled group, and of an untitled body <sec>', () => {
    const { sections, backSections } = parseArticle({
      body: '<sec sec-type="supplementary-material"><p>Files.</p></sec>',
      back: '<fn-group><fn fn-type="COI-statement"><p>None.</p></fn><fn fn-type="supported-by"><p>Grant.</p></fn></fn-group>',
    });
    expect(sections.map((s) => declares(s.subjects, 'supplementary material'))).toEqual([
      false,
      true,
    ]);
    expect(backSections?.[0]?.title).toBe('Footnotes');
    expect(declares(backSections?.[0]?.subjects, CONFLICT)).toBe(true);
    expect(declares(backSections?.[0]?.subjects, FUNDING)).toBe(true);
  });

  // The filter never reads a label, so the type is all that finds one of these. ACS
  // marks a note with the symbol of its footnote (PMC12771414).
  it.each(['#', '1', 'Supplementary Material'])(
    'carries the subject of an untitled section labelled %j',
    (label) => {
      const { backSections } = parseArticle({
        back: `<notes notes-type="COI-statement"><label>${label}</label><p>None.</p></notes>`,
      });
      expect(backSections).toEqual([{ label, subjects: expect.any(Array), text: 'None.' }]);
      expect(declares(backSections?.[0]?.subjects, CONFLICT)).toBe(true);
    },
  );

  it('names every section around a table or asset by the section itself, outermost first', () => {
    const { sections, backSections, tables, assets } = parseArticle({
      front: `<notes notes-type="data-availability"><p>Files:</p>${file('F1')}</notes>`,
      body:
        `<sec><title>Methods</title><sec><title>Assay</title>${table('T1')}</sec></sec>` +
        `<sec><title>Findings</title><sec><title>Assay</title>${table('T2')}<sec><p>Untitled.</p>${file('F2')}</sec></sec></sec>` +
        `<boxed-text><caption><title>Box</title></caption><p>Text.</p>${table('T3')}<sec><title>Inner</title>${file('F3')}</sec></boxed-text>` +
        table('T4'),
      back:
        `<app-group><app><title>Appendix A</title>${table('T5')}</app></app-group>` +
        `<notes notes-type="si"><p>Files:</p><sec><title>Movies</title>${file('F4')}</sec></notes>` +
        `<notes notes-type="si"><p>More:</p>${file('F5')}</notes>`,
    });
    const [, methods, findings, box] = sections;
    const [appendix, first, second, data] = backSections ?? [];
    const placed = new Map([...(tables ?? []), ...(assets ?? [])].map((i) => [i.id, i.enclosing]));
    const untitled = findings?.subsections?.[0]?.subsections?.[0];
    expect(untitled?.text).toContain('Untitled.');
    const expected = {
      T1: [methods, methods?.subsections?.[0]],
      T2: [findings, findings?.subsections?.[0]],
      T3: [box],
      T5: [appendix],
      F1: [data],
      F2: [findings, findings?.subsections?.[0], untitled],
      F3: [box],
      F4: [first, first?.subsections?.[0]],
      F5: [second],
    };
    for (const [id, around] of Object.entries(expected)) {
      expect(around, id).not.toContain(undefined);
      expect(placed.get(id), id).toHaveLength(around.length);
      for (const [i, section] of around.entries()) expect(placed.get(id)?.[i], id).toBe(section);
    }
    expect(placed.has('T4')).toBe(true);
    expect(placed.get('T4')).toBeUndefined();
  });
});

describe('the subject a heading names (#379)', () => {
  const SUBJECTS = {
    conflict: 'competing interests statement',
    contributions: 'author contributions statement',
    data: 'data availability statement',
    declarations: 'declarations',
    ethics: 'ethics statement',
    funding: 'funding statement',
    methods: 'materials and methods',
    results: 'results',
    supplement: 'supplementary material',
  };
  /** Each section under its title path, with the subjects of the table above it carries. */
  const outline = (
    sections: ParsedPmcSection[] = [],
    path: string[] = [],
  ): [string, ...string[]][] =>
    sections.flatMap((section) => {
      const at = [...path, section.title ?? '-'];
      const about = Object.entries(SUBJECTS)
        .filter(([, name]) => section.subjects?.includes(subjectKey(name)))
        .map(([key]) => key);
      return [[at.join(' > '), ...about], ...outline(section.subsections, at)];
    });
  const read = ({ front = '', body = '', back = '' }) => {
    const { sections, backSections } = readPmcArticle(
      jatsArticle(
        '<article><front><article-meta><article-id pub-id-type="pmcid">PMC1</article-id></article-meta>' +
          `${front}</front><body>${body}</body><back>${back}</back></article>`,
      ),
    );
    return { back: outline(backSections), body: outline(sections) };
  };

  it('reads the deposited heading before the type, in the body, the back and the front notes', () => {
    // PMC6935945's wrong types, PLOS's `Discussion` typed `conclusions` (PMC4319725).
    const { back, body } = read({
      front:
        '<notes notes-type="COI-statement"><title>Data Availability</title><p>Deposited.</p></notes>',
      body:
        '<sec sec-type="materials|methods"><title>Experimental Section</title><p>Text.</p></sec>' +
        '<sec sec-type="conclusions"><title>Results and Discussion</title><p>Text.</p></sec>',
      back:
        '<sec sec-type="competing-interests"><title>CONSENT FOR PUBLICATION</title><p>Waived.</p></sec>' +
        '<sec sec-type="financial-disclosure"><title>AVAILABILITY OF DATA AND MATERIALS</title><p>On request.</p></sec>' +
        '<fn-group><title>Conflicts of interest</title><fn fn-type="supported-by"><p>None.</p></fn></fn-group>',
    });
    expect(body).toEqual([
      ['Experimental Section', 'methods'],
      ['Results and Discussion', 'results'],
    ]);
    expect(back).toEqual([
      ['CONSENT FOR PUBLICATION', 'declarations', 'ethics'],
      ['AVAILABILITY OF DATA AND MATERIALS', 'data', 'declarations'],
      ['Conflicts of interest', 'conflict', 'declarations'],
      ['Data Availability', 'data', 'declarations'],
    ]);
  });

  it('reads the type under a heading that names nothing listed (PMC11341230)', () => {
    const { back } = read({
      back:
        '<sec sec-type="funding-statement"><title>基金资助</title><p>Grant.</p></sec>' +
        '<notes notes-type="COI-statement"><title>Notes</title><p>None.</p></notes>' +
        '<notes><title>Notes</title><p>Untyped.</p></notes>',
    });
    expect(back).toEqual([
      ['基金资助', 'declarations', 'funding'],
      ['Notes', 'conflict', 'declarations'],
      ['Notes'],
    ]);
  });

  it('reads the title a lone or body-level block lifts to its section', () => {
    const list = (title: string) =>
      `<list><title>${title}</title><list-item><p>One.</p></list-item></list>`;
    const { back, body } = read({
      body: `${list('Competing interests')}<sec><p>Text.</p></sec><sec>${list('Supplementary files')}</sec>`,
      back:
        `<sec sec-type="COI-statement">${list('Interests')}</sec>${list('Funding')}` +
        '<app-group content-type="funding"><title>Supplementary data</title><app><title>A</title><p>Text.</p></app></app-group>' +
        '<app-group content-type="funding"><title>Appendices</title><app><title>B</title><p>Text.</p></app></app-group>',
    });
    expect(body).toEqual([
      ['Competing interests', 'conflict', 'declarations'],
      ['-'],
      ['Supplementary files', 'supplement'],
    ]);
    expect(back).toEqual([
      ['Interests', 'conflict', 'declarations'],
      ['Funding', 'declarations', 'funding'],
      ['Supplementary data', 'supplement'],
      ['Supplementary data > A'],
      ['Appendices'],
      ['Appendices > B'],
    ]);
  });

  it('takes no subject from the title an element is given', () => {
    const { back } = read({
      back: '<ack><p>Thanks.</p></ack><notes><p>Note.</p></notes><app><p>Appendix.</p></app>',
    });
    expect(back).toEqual([['Acknowledgments'], ['Notes'], ['Appendix']]);
  });

  it('takes a topic of the paper for no statement, at any depth of a body section', () => {
    // PMC types a heading by its words (PMC13884491).
    const theme = (title: string, inner = '') =>
      `<sec sec-type="COI-statement"><title>${title}</title><p>Participants spoke.</p>${inner}</sec>`;
    const { body } = read({
      body:
        `<sec><title>Results</title>${theme('Disclosure')}<sec><p>Untitled.</p>${theme('HIV status disclosure')}</sec>` +
        `<sec><title>Theme 2</title><p>Text.</p>${theme('Support', theme('Conflicts of interest'))}</sec></sec>` +
        // Circulation's end matter, deposited in the <body> (PMC12908634).
        `<sec><title>ARTICLE INFORMATION</title>${theme('Disclosures')}<sec><title>Sources of Funding</title><p>Grant.</p></sec></sec>` +
        theme('Disclosure'),
    });
    expect(body).toEqual([
      ['Results', 'results'],
      ['Results > Disclosure'],
      ['Results > -'],
      ['Results > - > HIV status disclosure'],
      ['Results > Theme 2'],
      ['Results > Theme 2 > Support'],
      ['Results > Theme 2 > Support > Conflicts of interest', 'conflict', 'declarations'],
      ['ARTICLE INFORMATION'],
      ['ARTICLE INFORMATION > Disclosures', 'conflict', 'declarations'],
      ['ARTICLE INFORMATION > Sources of Funding', 'declarations', 'funding'],
      ['Disclosure', 'conflict', 'declarations'],
    ]);
  });

  it('reads the same heading as a statement at any depth of the back matter (PMC6923788)', () => {
    const { back } = read({
      back: '<ack><title>Acknowledgements</title><p>Thanks.</p><sec><title>Disclosure</title><p>None.</p></sec></ack>',
    });
    expect(back).toEqual([
      ['Acknowledgements'],
      ['Acknowledgements > Disclosure', 'conflict', 'declarations'],
    ]);
  });

  it('gives a section that only gathers statements the name of none of them', () => {
    const { back } = read({
      back:
        // PMC5580284, then PMC5318321, then one with text of its own (PMC6095001).
        '<notes notes-type="COI-statement"><sec><title>Ethics approval</title><p>Approved.</p></sec><sec><title>Competing interests</title><p>None.</p></sec></notes>' +
        '<notes><title>Compliance with Ethical Standards</title><notes><title>Funding</title><p>Grant.</p></notes></notes>' +
        '<notes><title>Author contributions</title><p>All wrote.</p><sec><title>Conflict of interest statement</title><p>None.</p></sec></notes>',
    });
    expect(back).toEqual([
      ['Notes', 'declarations'],
      ['Notes > Ethics approval', 'declarations', 'ethics'],
      ['Notes > Competing interests', 'conflict', 'declarations'],
      ['Compliance with Ethical Standards', 'declarations'],
      ['Compliance with Ethical Standards > Funding', 'declarations', 'funding'],
      ['Author contributions', 'contributions', 'declarations'],
      ['Author contributions > Conflict of interest statement', 'conflict', 'declarations'],
    ]);
  });
});

describe('front-matter notes read as back matter (#340)', () => {
  const XLINK = 'xmlns:xlink="http://www.w3.org/1999/xlink"';
  const BODY = '<sec><title>Results</title><p>Body text.</p></sec>';
  const ACK = '<ack><title>Acknowledgments</title><p>We thank the lab.</p></ack>';
  const REFS =
    '<ref-list><ref id="R1"><mixed-citation>Alpha A. A study. 2020.</mixed-citation></ref></ref-list>';
  /** PMC13037964's PLOS Data Availability statement, as deposited. */
  const PLOS_NOTE = `<notes><title>Data Availability</title><p>The data underlying the results presented in the study are available from the Gene Expression Omnibus repository (<ext-link ${XLINK} xlink:href="https://www.ncbi.nlm.nih.gov/geo/query/acc.cgi?acc=GSE298690" ext-link-type="uri">https://www.ncbi.nlm.nih.gov/geo/query/acc.cgi?acc=GSE298690)</ext-link>.</p></notes>`;
  const PLOS_TEXT =
    'The data underlying the results presented in the study are available from the Gene Expression Omnibus repository (https://www.ncbi.nlm.nih.gov/geo/query/acc.cgi?acc=GSE298690).';
  /** Europe PMC's own wrapper on a converted deposit: history dates and keywords, never article content. */
  const EPMC_ARTICLE_NOTES =
    '<notes notes-type="article-notes"><sec id="historyarticle-meta1" sec-type="history" disp-level="2"><p>Received 2019 Nov 5; Accepted 2019 Dec 18; Collection date 2019.</p></sec>' +
    '<sec id="kwd-group1" sec-type="kwd-group" disp-level="2"><p><bold>Keywords:</bold> macrophage, <italic>Leishmania</italic></p></sec></notes>';

  /** Parse an `<article>` whose `<front>` carries `front` after its `<article-meta>`, with `body` and `back` when given. */
  const parseArticle = ({
    front = '',
    body,
    back,
  }: {
    front?: string;
    body?: string | undefined;
    back?: string | undefined;
  }) =>
    parsePmcArticle(
      jatsArticle(
        '<article><front><journal-meta><journal-title-group><journal-title>J</journal-title></journal-title-group></journal-meta>' +
          `<article-meta><article-id pub-id-type="pmcid">PMC1</article-id></article-meta>${front}</front>` +
          (body === undefined ? '' : `<body>${body}</body>`) +
          (back === undefined ? '' : `<back>${back}</back>`) +
          '</article>',
      ),
    );

  it('leaves an article whose <front> carries no <notes> as it read before', () => {
    const parsed = parseArticle({ body: BODY, back: ACK + REFS });
    expect(parsed.sections).toEqual([{ title: 'Results', text: 'Body text.' }]);
    expect(parsed.backSections).toEqual([{ title: 'Acknowledgments', text: 'We thank the lab.' }]);
    expect('backSections' in parseArticle({ body: BODY, back: REFS })).toBe(false);
  });

  it('returns a titled front <notes> after every <back> section (PMC13037964)', () => {
    const parsed = parseArticle({ front: PLOS_NOTE, body: BODY, back: ACK + REFS });
    expect(parsed.sections).toEqual([{ title: 'Results', text: 'Body text.' }]);
    expect(parsed.backSections).toEqual([
      { title: 'Acknowledgments', text: 'We thank the lab.' },
      { title: 'Data Availability', text: PLOS_TEXT },
    ]);
  });

  it('titles an untitled front <notes> Notes, whatever its notes-type (PMC13758936, PMC8963249)', () => {
    const parsed = parseArticle({
      front:
        `<notes notes-type="frontiers-research-topic"><p>Editorial on the Research Topic <ext-link ${XLINK} xlink:href="https://www.frontiersin.org/research-topics/69010/" ext-link-type="uri">Plant virus evolution</ext-link> </p></notes>` +
        '<notes notes-type="status-note"><p>New search for studies and content updated (no change to conclusions)</p></notes>',
      body: BODY,
    });
    expect(parsed.backSections).toEqual([
      {
        title: 'Notes',
        subjects: ['frontier research topic'],
        text: 'Editorial on the Research Topic Plant virus evolution',
      },
      {
        title: 'Notes',
        subjects: ['statu note'],
        text: 'New search for studies and content updated (no change to conclusions)',
      },
    ]);
  });

  it('keeps a front note and the copy the deposit repeats in <back>, the back copy first (PMC10186863)', () => {
    const note = 'This article is a corrected and republished version of an earlier article.';
    const parsed = parseArticle({
      front: `<notes notes-type="publisher-note"><title>PUBLISHER’S NOTE</title><p>${note}</p></notes>`,
      body: BODY,
      back: `${ACK}<notes notes-type="publishers-note-dup"><p>${note}</p></notes>${REFS}`,
    });
    expect(parsed.backSections).toEqual([
      { title: 'Acknowledgments', text: 'We thank the lab.' },
      { title: 'Notes', subjects: ['publisher note dup'], text: note },
      { title: 'PUBLISHER’S NOTE', text: note },
    ]);
  });

  it('returns a titled abbreviations list deposited in <front> after every <back> section (PMC10774765)', () => {
    const item = (term: string, meaning: string) =>
      `<def-item><term>${term}</term><def><p>${meaning}</p></def></def-item>`;
    const parsed = parseArticle({
      front: `<def-list><title>Abbreviations and Acronyms</title>${item('CCS', 'childhood cancer survivor(s)')}${item('csH', 'cause-specific hazard')}</def-list>`,
      body: BODY,
      back: ACK + REFS,
    });
    expect(parsed.sections).toEqual([{ title: 'Results', text: 'Body text.' }]);
    expect(parsed.backSections).toEqual([
      { title: 'Acknowledgments', text: 'We thank the lab.' },
      {
        title: 'Abbreviations and Acronyms',
        text: '- CCS — childhood cancer survivor(s)\n- csH — cause-specific hazard',
      },
    ]);
  });

  it('nests the back-matter elements a front <notes> holds as subsections, at every depth', () => {
    const parsed = parseArticle({
      front:
        // PMC13385198's Wiley shape: a self-citation paragraph, then a footnote group.
        '<notes><p content-type="self-citation">See the companion trial.</p>' +
        '<fn-group><fn id="fn1"><p><bold>Academic Editor:</bold> Jane Doe</p></fn></fn-group></notes>' +
        '<notes><title>Declarations</title><notes><title>Ethics</title><p>Approved.</p>' +
        '<notes><title>Funding disclosure</title><p>Grant.</p></notes></notes></notes>',
      body: BODY,
    });
    expect(parsed.backSections).toEqual([
      {
        title: 'Notes',
        text: 'See the companion trial.',
        subsections: [{ title: 'Footnotes', text: 'Academic Editor: Jane Doe' }],
      },
      {
        title: 'Declarations',
        text: '',
        subsections: [
          {
            title: 'Ethics',
            text: 'Approved.',
            subsections: [{ title: 'Funding disclosure', text: 'Grant.' }],
          },
        ],
      },
    ]);
  });

  it('skips Europe PMC’s article-notes wrapper, alone or beside a publisher note (PMC7005219)', () => {
    const alone = parseArticle({ front: EPMC_ARTICLE_NOTES, body: BODY });
    expect('backSections' in alone).toBe(false);
    expect(alone.sections).toEqual([{ title: 'Results', text: 'Body text.' }]);

    const beside = parseArticle({ front: EPMC_ARTICLE_NOTES + PLOS_NOTE, body: BODY });
    expect(beside.backSections).toEqual([{ title: 'Data Availability', text: PLOS_TEXT }]);
    expect(JSON.stringify(beside)).not.toContain('Received 2019');
  });

  it('leaves the body of a record with a front note and no <body> empty (PMC8963249)', () => {
    const parsed = parseArticle({
      front: '<notes notes-type="status-note"><p>New search for studies.</p></notes>',
    });
    expect(parsed.sections).toEqual([]);
    expect(parsed.backSections).toEqual([
      { title: 'Notes', subjects: ['statu note'], text: 'New search for studies.' },
    ]);
  });

  it('reads a front note’s self-citation as the reference list reads it (pmc12806063)', () => {
    // Pretty-printed as Wiley deposits it: zero characters between the last two <pub-id>s.
    const parsed = parseArticle({
      front:
        '<notes><p content-type="self-citation">\n<mixed-citation publication-type="self-citation" id="qub292-cit-0021">\n' +
        '<string-name name-style="western">\n<surname>Li</surname>\n<given-names>LM</given-names>\n</string-name>. ' +
        '<article-title>Commentary to “The human intelligence evolved from proximal cis‐regulatory saltations”</article-title>. ' +
        '<source>Quantitative Biology</source>. <year>2025</year>;<elocation-id>e92</elocation-id>. <pub-id pub-id-type="doi">10.1002/qub2.92</pub-id>\n' +
        '<pub-id pub-id-type="pmcid">PMC12806063</pub-id><pub-id pub-id-type="pmid">41675504</pub-id></mixed-citation>\n</p></notes>',
      body: BODY,
    });
    expect(parsed.backSections).toEqual([
      {
        title: 'Notes',
        text: 'Li LM. Commentary to “The human intelligence evolved from proximal cis‐regulatory saltations”. Quantitative Biology. 2025;e92. DOI 10.1002/qub2.92 PMCID PMC12806063 PMID 41675504',
      },
    ]);
  });

  it('names a front note as the section of a table or asset inside it', () => {
    const parsed = parseArticle({
      front:
        `<notes><title>Data Availability</title><p>Files:<supplementary-material id="S1"><label>File S1</label><media ${XLINK} xlink:href="s1.csv"/></supplementary-material></p>` +
        '<table-wrap id="TN"><label>Table N1</label><table><tbody><tr><td>n</td></tr></tbody></table></table-wrap></notes>',
      body: BODY,
    });
    expect(parsed.backSections).toEqual([
      { title: 'Data Availability', text: 'Files:\n\n[Supplementary: File S1]' },
    ]);
    expect(parsed.assets?.map((a) => [a.id, a.sectionTitle])).toEqual([
      ['S1', 'Data Availability'],
    ]);
    expect(parsed.tables?.map((tb) => [tb.id, tb.sectionTitle])).toEqual([
      ['TN', 'Data Availability'],
    ]);
  });
});

describe('a citation set in prose reads as the reference list reads it (#340)', () => {
  const NAMES =
    '<person-group person-group-type="author"><name><surname>Doman</surname><given-names>JL</given-names></name>' +
    '<name><surname>Raguram</surname><given-names>A</given-names></name></person-group>';
  const MIXED = `<mixed-citation>${NAMES}. Cell. 2023;186:1.<pub-id pub-id-type="pmid">37657419</pub-id><pub-id pub-id-type="doi">10.1016/j.cell.2023.07.039</pub-id></mixed-citation>`;
  const ELEMENT =
    '<element-citation publication-type="journal"><person-group><name><surname>Doman</surname><given-names>J.L.</given-names></name></person-group>' +
    '<source>Cell</source><year>2023</year><volume>186</volume><fpage>56</fpage><lpage>71</lpage><pub-id pub-id-type="pmid">37657419</pub-id></element-citation>';

  /** The text of the one body section holding `paragraph`. */
  const textOf = (paragraph: string) =>
    parsePmcArticle(jatsArticle(articleXml('', `<sec><title>Results</title>${paragraph}</sec>`)))
      .sections[0]?.text;

  it('separates the names and the typed identifiers of a <mixed-citation>, punctuation after it kept', () => {
    expect(textOf(`<p>As shown by ${MIXED}, editors improved.</p>`)).toBe(
      'As shown by Doman JL, Raguram A. Cell. 2023;186:1. PMID 37657419 DOI 10.1016/j.cell.2023.07.039, editors improved.',
    );
  });

  it('delimits the fields of an <element-citation>', () => {
    expect(textOf(`<p>See ${ELEMENT}.</p>`)).toBe(
      'See Doman J.L. Cell 2023 186 56–71 PMID 37657419.',
    );
  });

  it('reads one form of a <citation-alternatives>, the mixed citation before the structured one', () => {
    expect(
      textOf(`<p>See <citation-alternatives>${ELEMENT}${MIXED}</citation-alternatives>.</p>`),
    ).toBe(
      'See Doman JL, Raguram A. Cell. 2023;186:1. PMID 37657419 DOI 10.1016/j.cell.2023.07.039.',
    );
    expect(textOf(`<p>See <citation-alternatives>${ELEMENT}</citation-alternatives>.</p>`)).toBe(
      'See Doman J.L. Cell 2023 186 56–71 PMID 37657419.',
    );
  });
});

describe('footnotes the section walk reads in body text (#229)', () => {
  /** Parse an `<article>` whose `<body>` (and optional `<back>`) carry the given XML. */
  const parseArticle = (body: string, back?: string) =>
    parsePmcArticle(
      jatsArticle(
        '<article><front><article-meta><article-id pub-id-type="pmcid">PMC1</article-id></article-meta></front>' +
          `<body>${body}</body>${back === undefined ? '' : `<back>${back}</back>`}</article>`,
      ),
    );

  /** PMC11542918's six author-contribution footnotes, as deposited. */
  const CONTRIBUTIONS = [
    'Conceptualization, Data curation, Formal analysis, Validation, Investigation, Visualization, Methodology, Writing – original draft.',
    'Data curation, Formal analysis, Validation, Investigation, Visualization, Writing – review and editing.',
    'Resources, Formal analysis, Methodology.',
    'Resources, Formal analysis, Investigation, Methodology.',
    'Conceptualization, Data curation, Formal analysis, Supervision, Investigation, Writing – original draft, Writing – review and editing.',
    'Conceptualization, Supervision, Funding acquisition, Writing – original draft, Writing – review and editing.',
  ];
  const contributionFns = CONTRIBUTIONS.map(
    (text, i) => `<fn id="con${i + 1}"><p>${text}</p></fn>`,
  ).join('');

  it('reads each <fn> of a Europe PMC body <fn-group> as the PMC tier reads it from <back> (PMC11542918)', () => {
    // Europe PMC moves back matter into <body> as <sec sec-type="fn-group"><fn-group>…;
    // the PMC tier carries the same footnotes in <back>.
    const epmc = parseArticle(
      '<sec id="s5"><title>Additional information</title>' +
        '<sec id="fn-group1" sec-type="fn-group"><title>Competing interests</title><fn-group><fn id="conf1"><p>No competing interests declared.</p></fn></fn-group></sec>' +
        `<sec id="fn-group2" sec-type="fn-group"><title>Author contributions</title><fn-group>${contributionFns}</fn-group></sec></sec>`,
    );
    const pmc = parseArticle(
      '<sec><title>Results</title><p>Body text.</p></sec>',
      '<sec sec-type="additional-information"><title>Additional information</title>' +
        '<fn-group content-type="competing-interest"><title>Competing interests</title><fn id="conf1"><p>No competing interests declared.</p></fn></fn-group>' +
        `<fn-group content-type="author-contribution"><title>Author contributions</title>${contributionFns}</fn-group></sec>`,
    );

    const expected = {
      title: 'Additional information',
      text: '',
      subsections: [
        { title: 'Competing interests', text: 'No competing interests declared.' },
        { title: 'Author contributions', text: CONTRIBUTIONS.join('\n\n') },
      ],
    };
    expect(epmc.sections).toEqual([expected]);
    expect(pmc.backSections).toEqual([expected]);
  });

  it('reads each <p> of a body <fn> as a paragraph of its own (PMC11176230)', () => {
    const parsed = parseArticle(
      '<sec><title>Methods</title><p>Text.</p></sec>' +
        '<sec id="fn-group1" sec-type="fn-group" disp-level="1"><title>Footnotes</title><fn-group><fn id="fn2">' +
        '<p><bold>Publisher’s Note</bold></p><p>Springer Nature remains neutral with regard to jurisdictional claims in published maps and institutional affiliations.</p>' +
        '</fn></fn-group></sec>',
    );
    expect(parsed.sections).toEqual([
      { title: 'Methods', text: 'Text.' },
      {
        title: 'Footnotes',
        text: 'Publisher’s Note\n\nSpringer Nature remains neutral with regard to jurisdictional claims in published maps and institutional affiliations.',
      },
    ]);
  });

  it('keeps a body <fn>’s label leading its first paragraph (PMC12696417)', () => {
    const parsed = parseArticle(
      '<sec id="efs29780-ntgp-1342" sec-type="fn-group" disp-level="1"><title>Notes</title><fn-group>' +
        '<fn id="efs29780-note-1003"><label>\n<sup>1</sup>\n</label><p>Regulation (EC) No 1831/2003 of the European Parliament and of the council of 22 September 2003 on the additives for use in animal nutrition. OJ L 268, 18.10.2003, p. 29.</p></fn>' +
        '<fn id="efs29780-note-1004"><label>\n<sup>2</sup>\n</label><p>Imerys Talc Europe, 2 place Edouard Bouillères ‐ BP 33662, 31,036 (31100) Toulouse, France.</p><p>A second paragraph.</p></fn>' +
        '</fn-group></sec>',
    );
    expect(parsed.sections).toEqual([
      {
        title: 'Notes',
        text:
          '1 Regulation (EC) No 1831/2003 of the European Parliament and of the council of 22 September 2003 on the additives for use in animal nutrition. OJ L 268, 18.10.2003, p. 29.\n\n' +
          '2 Imerys Talc Europe, 2 place Edouard Bouillères ‐ BP 33662, 31,036 (31100) Toulouse, France.\n\n' +
          'A second paragraph.',
      },
    ]);
  });

  it('reads a <fn> standing in a body <sec> outside any <fn-group> the same way', () => {
    const parsed = parseArticle(
      '<sec><title>S</title><p>Before.</p><fn><label>a</label><p>First.</p><p>Second.</p></fn><p>After.</p></sec>',
    );
    expect(parsed.sections).toEqual([
      { title: 'S', text: 'Before.\n\na First.\n\nSecond.\n\nAfter.' },
    ]);
  });

  it('reads a <fn-group> sitting directly in <body> one paragraph per <fn>, in an untitled section', () => {
    const parsed = parseArticle(
      '<p>Lead.</p><fn-group><fn><p>A.</p></fn><fn><p>B.</p><p>B2.</p></fn></fn-group>' +
        '<sec><title>Methods</title><p>Text.</p></sec>',
    );
    expect(parsed.sections).toEqual([
      { text: 'Lead.\n\nA.\n\nB.\n\nB2.' },
      { title: 'Methods', text: 'Text.' },
    ]);
  });

  it('splits the footnotes of a <fn-group> inside a <boxed-text>, in body and back matter alike', () => {
    const box = (prefix: string) =>
      `<boxed-text><fn-group><fn><p>${prefix}-A.</p></fn><fn><p>${prefix}-B.</p></fn></fn-group></boxed-text>`;
    const parsed = parseArticle(
      `<sec><title>Body box</title>${box('BF')}</sec>`,
      `<sec><title>Back box</title>${box('BBF')}</sec>`,
    );
    expect(parsed.sections).toEqual([
      { title: 'Body box', text: '[Box]\n\nBF-A.\n\nBF-B.\n\n[End of box]' },
    ]);
    expect(parsed.backSections).toEqual([
      { title: 'Back box', text: '[Box]\n\nBBF-A.\n\nBBF-B.\n\n[End of box]' },
    ]);
  });

  it('splits the footnotes of a <fn-group> in a <sec> a <boxed-text> flattens, at every depth', () => {
    const parsed = parseArticle(
      '<sec><title>S</title><boxed-text><caption><title>Panel</title></caption>' +
        '<sec><title>Outer</title><fn-group><fn><p>O-A.</p></fn><fn><p>O-B.</p></fn></fn-group>' +
        '<sec><title>Inner</title><fn><p>I-A.</p><p>I-B.</p></fn></sec></sec></boxed-text></sec>',
    );
    expect(parsed.sections).toEqual([
      {
        title: 'S',
        text: '[Box: Panel]\n\nOuter\nO-A.\n\nO-B.\n\nInner\nI-A.\n\nI-B.\n\n[End of box]',
      },
    ]);
  });

  it('leaves an inline <fn> inside a <p> reading inside its sentence', () => {
    // Characterization: only a <fn> outside a <p> is a footnote block.
    const parsed = parseArticle(
      '<sec><title>S</title><p>Dose was fixed<fn><p>Per protocol.</p></fn> for all arms.</p></sec>',
    );
    expect(parsed.sections).toEqual([
      { title: 'S', text: 'Dose was fixed Per protocol. for all arms.' },
    ]);
  });
});

describe('trailing delimiters on table and asset labels (#240)', () => {
  const parse = (body: string, back = '') =>
    parsePmcArticle(
      jatsArticle(
        '<article><front><article-meta><article-id pub-id-type="pmcid">PMC1</article-id></article-meta></front>' +
          `<body>${body}</body>${back && `<back>${back}</back>`}</article>`,
      ),
    );
  const tableWrap = (label: string) =>
    `<table-wrap id="T"><label>${label}</label><table><tbody><tr><td>x</td></tr></tbody></table></table-wrap>`;
  const figure = (label: string) =>
    `<fig id="F"><label>${label}</label><caption><p>Cap.</p></caption><graphic xlink:href="f.jpg"/></fig>`;

  it.each([
    // Delimiter shapes measured over 1,048 deposited labels.
    ['Table 1 |', 'Table 1'],
    ['Table 2.', 'Table 2'],
    ['Figure 1:', 'Figure 1'],
    ['Fig. 1.', 'Fig. 1'],
    ['Figure.', 'Figure'],
    ['Document S1. Figures S1–S8.', 'Document S1. Figures S1–S8'],
    // Only one delimiter goes, and an internal one stays.
    ['Table 2..', 'Table 2.'],
    ['Fig. 1', 'Fig. 1'],
    ['TABLE 1', 'TABLE 1'],
  ])('reads a table and a figure labelled %j as %j, in the prose marker too', (printed, read) => {
    const parsed = parse(
      `<sec><title>S</title><p>Prose.</p>${figure(printed)}${tableWrap(printed)}</sec>`,
    );
    expect(parsed.tables?.map((tb) => tb.label)).toEqual([read]);
    expect(parsed.assets?.map((a) => a.label)).toEqual([read]);
    expect(parsed.sections).toEqual([{ title: 'S', text: `Prose.\n\n[Figure: ${read}]` }]);
  });

  it('strips the delimiter from a label the deposit hangs on the asset’s pointer', () => {
    const parsed = parse(
      '<sec><title>S</title><supplementary-material id="S1"><media xlink:href="s1.pdf"><label>Supplementary file 1.</label></media></supplementary-material></sec>',
    );
    expect(parsed.assets).toEqual([
      {
        assetType: 'supplementary-material',
        id: 'S1',
        label: 'Supplementary file 1',
        enclosing: [parsed.sections?.[0]],
        sectionTitle: 'S',
        href: 's1.pdf',
      },
    ]);
    expect(parsed.sections?.[0]?.text).toBe('[Supplementary: Supplementary file 1]');
  });

  it('drops a label that is nothing but a delimiter rather than reporting an empty one', () => {
    const parsed = parse(`<sec><title>S</title>${figure(' | ')}${tableWrap('.')}</sec>`);
    expect(parsed.assets?.[0]).not.toHaveProperty('label');
    expect(parsed.tables?.[0]).not.toHaveProperty('label');
    expect(parsed.sections?.[0]?.text).toBe('[Figure]');
  });

  it('keeps a bare-number supplement label as deposited (PMC13419574)', () => {
    const parsed = parse(
      '<sec><title>S</title><supplementary-material id="SD1"><label>1</label><media xlink:href="NIHPPRS-supplement-1.pdf"/></supplementary-material></sec>',
    );
    expect(parsed.assets?.map((a) => a.label)).toEqual(['1']);
    expect(parsed.sections?.[0]?.text).toBe('[Supplementary: 1]');
  });

  it('leaves reference labels as printed (#209)', () => {
    const parsed = parse(
      '<sec><title>S</title><p>Text.</p></sec>',
      '<ref-list><ref id="R1"><label>1.</label><mixed-citation>Alpha A. A study. 2020.</mixed-citation></ref></ref-list>',
    );
    expect(parsed.references).toEqual([
      { id: 'R1', label: '1.', citation: 'Alpha A. A study. 2020.' },
    ]);
  });
});

/** CPU time of `run`, in ms — this thread's user + system time, not wall clock. */
const cpuMs = (run: () => void): number => {
  const start = process.threadCpuUsage();
  run();
  const { user, system } = process.threadCpuUsage(start);
  return (user + system) / 1000;
};

/**
 * CPU time of one call each of `small` and `large`, in ms. Each call repeats
 * until a reading spans a millisecond, well above the clock's resolution; then
 * the two are read in turn for seven rounds and each keeps its fastest. Taking
 * turns lands a stretch of contention, a slower core or a collection on both
 * sizes, where reading one size after the other lets it skew their ratio. The
 * rounds stop early once they have spent two seconds, so a quadratic call fails
 * the ratio rather than the test's timeout.
 */
const cpuMsPerCall = (small: () => void, large: () => void): [number, number] => {
  const readers = [small, large].map((call) => {
    const read = (reps: number) =>
      cpuMs(() => {
        for (let i = 0; i < reps; i++) call();
      });
    let reps = 1;
    while (read(reps) < 1) reps *= 2;
    return { reps, read: () => read(reps) };
  });
  const fastest = [Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY];
  let spentMs = 0;
  for (let round = 0; round < 7 && spentMs < 2_000; round++) {
    readers.forEach(({ reps, read }, i) => {
      const ms = read();
      spentMs += ms;
      fastest[i] = Math.min(fastest[i] as number, ms / reps);
    });
  }
  return fastest as [number, number];
};

describe('reference rendering runs in linear time (#209)', () => {
  /** `unit` repeated until its serialized form spans about `chars` characters. */
  const repeat = (unit: JatsNode[], unitChars: number, chars: number): JatsNode[] =>
    Array.from({ length: Math.ceil(chars / unitChars) }, () => unit).flat();

  const nameNode = el('name', [el('surname', [t('A')]), el('given-names', [t('B')])]);
  const inPersonGroup = (children: JatsNode[]) =>
    el('mixed-citation', [el('person-group', children)]);
  /** The empty `<ext-link>` a converted copy holds in place of a `<pub-id>`. */
  const linkedId = (type: string, href: string) =>
    el('ext-link', [], { '@_ext-link-type': type, '@_xlink:href': href });

  it.each([
    // `<name>…</name><name>…</name>`: a ", " owed between every pair.
    ['zero-gap names', (units: JatsNode[]) => inPersonGroup(units), [nameNode], 63],
    // `<name>…</name>\n`: whitespace held, then dropped for a ", ".
    [
      'names a newline divides',
      (units: JatsNode[]) => inPersonGroup(units),
      [nameNode, t('\n')],
      64,
    ],
    // `<etal/>.`: a supplied "et al." whose period the source closes every time.
    [
      'supplied et al. closed by the source',
      (units: JatsNode[]) => el('mixed-citation', units),
      [el('etal', []), t('.')],
      8,
    ],
    // `<pub-id/>`: a label read against the text written so far, every time.
    [
      'zero-gap typed pub-ids',
      (units: JatsNode[]) => el('mixed-citation', units),
      [el('pub-id', [t('1')], { '@_pub-id-type': 'pmid' })],
      37,
    ],
    // `<fpage/><lpage/>`: a range joined from the part just written.
    [
      'element-citation page pairs',
      (units: JatsNode[]) => el('element-citation', units),
      [el('fpage', [t('1')]), el('lpage', [t('2')])],
      32,
    ],
    // Every linked identifier asks whether the citation's own text prints it. (#352)
    [
      'linked identifiers',
      (units: JatsNode[]) => el('mixed-citation', units),
      [linkedId('pmid', '1')],
      49,
    ],
    // Every structured identifier asks the same of the mixed form.
    [
      'identifiers of both citation forms',
      (units: JatsNode[]) =>
        el('citation-alternatives', [el('element-citation', units), el('mixed-citation', units)]),
      [el('pub-id', [t('1')], { '@_pub-id-type': 'pmid' })],
      74,
    ],
    ...(
      [
        ['DOI prefixes that never reach a suffix', '', '10.1234.', ''],
        ['a DOI holding a run of closing punctuation', '10.1000/x', ').', 'y'],
        ['DOIs on one line before a line break', '', '10.1000/x ', '\ny'],
        ['identifier types without a value', '', 'pmid : pmcid', ''],
        ['percent-encoded characters', '', '%2F', ''],
        ['line breaks throughout', '', 'x  \r\n', ''],
      ] as const
    ).map(
      ([label, start, unit, end]): [
        string,
        (units: JatsNode[]) => JatsNode,
        JatsNode[],
        number,
      ] => [
        `a linked DOI after ${label}`,
        (units) =>
          el('mixed-citation', [t(start), ...units, t(end), linkedId('doi', '10.1000/x.1')]),
        [t(unit)],
        unit.length,
      ],
    ),
  ])(
    'renders %s in linear CPU time',
    (_label, wrap, unit, unitChars) => {
      // extractReferences reads the `<ref-list>`s below the node it is given
      const at = (chars: number) =>
        el('back', [
          el('ref-list', [
            el('ref', [wrap(repeat(unit as JatsNode[], unitChars as number, chars))]),
          ]),
        ]);
      // Smaller sizes first: a quadratic render fails here rather than holding the suite at 320k
      for (const chars of [20_000, 80_000]) {
        const back = at(chars);
        expect(cpuMs(() => extractReferences(back))).toBeLessThan(200);
      }
      const small = at(5_000);
      const large = at(320_000);
      // The whole input must render, or the timing below measures an empty walk
      const [smallRefs, largeRefs] = [extractReferences(small), extractReferences(large)];
      expect(smallRefs).toHaveLength(1);
      expect(largeRefs).toHaveLength(1);
      const smallChars = smallRefs[0]?.citation.length ?? 0;
      expect(smallChars).toBeGreaterThan(0);
      expect(largeRefs[0]?.citation.length).toBeGreaterThan(smallChars * 60);
      /**
       * A 64x span: linear is 64 and quadratic 4,096. A quadratic step with a
       * large linear term (each `<pub-id>` re-reading the whole citation) measured
       * about 100 over a 16x span, too near that span's bound of 64 to fail
       * reliably, and about 450 over this one.
       */
      const [t5k, t320k] = cpuMsPerCall(
        () => extractReferences(small),
        () => extractReferences(large),
      );
      expect(t320k / t5k).toBeLessThan(256);
      expect(t320k).toBeLessThan(200);
    },
    30_000,
  );
});

describe('reference, abstract, formula and prose rendering run in linear time (#207, #218, #219, #225)', () => {
  /** `unit` repeated until its serialized form spans about `chars` characters. */
  const repeat = (unit: JatsNode[], unitChars: number, chars: number): JatsNode[] =>
    Array.from({ length: Math.ceil(chars / unitChars) }, () => unit).flat();

  /** Characters other than whitespace in `text`. */
  const visible = (text: string): number => text.replace(/\s+/g, '').length;

  /** Characters other than whitespace the text nodes under `node` deposit. */
  const deposited = (node: JatsNode): number =>
    '#text' in node
      ? visible(String(node['#text']))
      : (Object.values(node).filter(Array.isArray).flat() as JatsNode[]).reduce<number>(
          (count, child) => count + deposited(child),
          0,
        );

  /**
   * `render`, once its output is checked to carry every character `fixture`
   * deposits: a walk that reads nothing, or stops short, runs as fast as a
   * linear one and passes the bound below.
   */
  const whole = (fixture: JatsNode, render: () => string) => {
    const want = deposited(fixture);
    if (!want || visible(render()) < want) throw new Error('fixture does not render whole');
    return render;
  };

  /**
   * Render a `<mixed-citation>` holding `citation` through `extractReferences`,
   * from a `<back>`: the search starts below the node it is handed, so a
   * `<ref-list>` passed itself is never read.
   */
  const references = (citation: JatsNode[]) => {
    const back = el('back', [el('ref-list', [el('ref', [el('mixed-citation', citation)])])]);
    return whole(back, () =>
      extractReferences(back)
        .map((ref) => ref.citation)
        .join(''),
    );
  };

  /** Parse an article whose `<abstract>` holds `content`. */
  const abstract = (content: JatsNode[]) => {
    const article = el('article', [el('front', [el('article-meta', [el('abstract', content)])])]);
    return whole(article, () => parsePmcArticle(article).abstract ?? '');
  };

  /**
   * Parse an article whose one body section holds `content` twice: in a
   * paragraph, read by the prose walk, and in a table cell, read by the shared
   * text reader.
   */
  const prose = (content: JatsNode[]) => {
    const table = el('table-wrap', [el('table', [el('tbody', [el('tr', [el('td', content)])])])]);
    const article = el('article', [el('body', [el('sec', [el('p', content), table])])]);
    return whole(article, () => {
      const { sections, tables } = parsePmcArticle(article);
      return `${sections[0]?.text ?? ''}${tables?.[0]?.rows.flat().join('') ?? ''}`;
    });
  };

  /** {@link prose} holding `math` as an inline formula. */
  const formula = (math: JatsNode) => prose([el('inline-formula', [el('mml:math', [math])])]);

  /** `wrap` applied `levels` times around `innermost`. */
  const nest = (levels: number, wrap: (inner: JatsNode) => JatsNode, innermost: JatsNode) =>
    Array.from({ length: Math.ceil(levels) }).reduce<JatsNode>((inner) => wrap(inner), innermost);

  /** A pretty-printed `<string-name>` whose close tag sits on a line of its own. */
  const indentedName = el('string-name', [t('\n'), el('surname', [t('A')]), t('\n  ')]);

  const p = (text: string) => el('p', [t(text)]);
  const mi = el('mml:mi', [t('a')]);

  /** Every fixture but the nested ones spans 5k to 320k characters. */
  const WIDE: [number, number] = [5_000, 320_000];
  /**
   * The nested fixtures span 8 to 500 levels. The renderers recurse once per
   * level, and before the JIT optimizes them their frames are large enough
   * that about 1,200 nested `<msup>`s overflow the stack, so a first render
   * deep enough to need the optimized frames fails on how warm the JIT is.
   */
  const NESTED: [number, number] = [20_000 / 64, 20_000];

  it.each([
    // #219 `<string-name>…\n  </string-name>, `: whitespace inside every name dropped before its comma.
    [
      'names closed by punctuation',
      (chars: number) => references(repeat([indentedName, t(', ')], 52, chars)),
      WIDE,
    ],
    // #219 The same two wrappers deep, the `;` inside the <person-group>.
    [
      'names closed by punctuation inside a person-group',
      (chars: number) =>
        references([el('person-group', repeat([indentedName, t('\n; ')], 53, chars)), t('\n.')]),
      WIDE,
    ],
    // #219 `<source>A</source>\n   ….`: one line break and run of spaces scanned before the period.
    [
      'one long run before the punctuation',
      (chars: number) => references([el('source', [t('A')]), t(`\n${' '.repeat(chars)}.`)]),
      WIDE,
    ],
    // #219 `<source>A   …</source>.`: one long run inside the element.
    [
      'one long run inside the element',
      (chars: number) => references([el('source', [t(`A${' '.repeat(chars)}`)]), t('.')]),
      WIDE,
    ],
    // #219 `<source>A</source>\n   …x`: a long run scanned that ends in no punctuation.
    [
      'one long run before ordinary text',
      (chars: number) => references([el('source', [t('A')]), t(`\n${' '.repeat(chars)}x`)]),
      WIDE,
    ],
    // #218 `<p>• Point.</p>`: every paragraph a bullet, each joined to the last by a line break.
    ['bullet paragraphs', (chars: number) => abstract(repeat([p('• Point.')], 15, chars)), WIDE],
    // #218 Bullet and plain paragraphs alternating: a blank line owed at every join.
    [
      'bullet and plain paragraphs alternating',
      (chars: number) => abstract(repeat([p('• Point.'), p('Plain.')], 28, chars)),
      WIDE,
    ],
    // #218 One bullet paragraph whose text runs on.
    [
      'one long bullet paragraph',
      (chars: number) => abstract([p(`• ${'word '.repeat(chars / 5)}`), p('• End.')]),
      WIDE,
    ],
    // #207 `<msup><mi>a</mi><msup>…`: scripts nested one inside the next.
    [
      'superscripts nested one inside the next',
      (chars: number) =>
        formula(nest(chars / 40, (inner) => el('mml:msup', [mi, inner]), el('mml:mi', [t('b')]))),
      NESTED,
    ],
    // #207 `<mrow><mi>a</mi><mspace/><mrow>…`: rows nested one inside the next.
    [
      'rows nested one inside the next',
      (chars: number) =>
        formula(nest(chars / 48, (inner) => el('mml:mrow', [mi, el('mml:mspace', []), inner]), mi)),
      NESTED,
    ],
    // #207 One <mtable> of ten-cell rows: a separator before every cell and row.
    [
      'a matrix of many cells',
      (chars: number) =>
        formula(
          el(
            'mml:mtable',
            repeat([el('mml:mtr', repeat([el('mml:mtd', [mi])], 1, 10))], 300, chars),
          ),
        ),
      WIDE,
    ],
    // #225 `<inline-formula>…</inline-formula>\n<italic>.</italic>`: a line break dropped after every formula.
    [
      'formulas each followed by a line break and a period',
      (chars: number) =>
        prose(
          repeat(
            [el('inline-formula', [el('mml:math', [mi])]), t('\n'), el('italic', [t('.')])],
            70,
            chars,
          ),
        ),
      WIDE,
    ],
    // #225 `<italic>A</italic>\n   …<italic>.</italic>`: one long run dropped before the period.
    [
      'one long run with a line break before a period',
      (chars: number) =>
        prose([el('italic', [t('A')]), t(`\n${' '.repeat(chars)}`), el('italic', [t('.')])]),
      WIDE,
    ],
    // #225 `<italic>A\n   …</italic>.`: one long run inside the element.
    [
      'one long run with a line break inside the element',
      (chars: number) => prose([el('italic', [t(`A\n${' '.repeat(chars)}`)]), t('.')]),
      WIDE,
    ],
    // #225 `<italic>A</italic>\n<b/>\n<b/>….`: a gap of many pieces dropped at once.
    [
      'a gap of many whitespace nodes before a period',
      (chars: number) =>
        prose([el('italic', [t('A')]), ...repeat([t('\n'), el('b', [])], 6, chars), t('.')]),
      WIDE,
    ],
    // #225 `<italic>A</italic>\n   …x`: a long run scanned that ends in no punctuation.
    [
      'one long run with a line break before ordinary text',
      (chars: number) => prose([el('italic', [t('A')]), t(`\n${' '.repeat(chars)}x`)]),
      WIDE,
    ],
    // #207 One <mfenced> whose separators attribute names a separator per child.
    [
      'a fenced list with a separator per child',
      (chars: number) =>
        formula(
          el('mml:mfenced', repeat([mi], 18, chars), { '@_separators': ';'.repeat(chars / 18) }),
        ),
      WIDE,
    ],
  ])(
    'renders %s in linear CPU time across a 64x span',
    (_label, at, [smallChars, largeChars]) => {
      // Linear work grows 64x across the span; quadratic grows 4,096x.
      const [tSmall, tLarge] = cpuMsPerCall(at(smallChars), at(largeChars));
      expect(tLarge / tSmall).toBeLessThan(256);
      expect(tLarge).toBeLessThan(200);
    },
    30_000,
  );
});

describe('preformat fence sizing runs in linear time (#255)', () => {
  /** Fastest of five readings of one render of a `<preformat>` holding `content`. */
  const fastestMs = (content: string): number => {
    const body = el('body', [el('preformat', [t(content)])]);
    const render = () => extractBodySections(body)[0]?.text ?? '';
    if (render().length < content.trim().length) throw new Error('preformat did not render whole');
    return Math.min(...Array.from({ length: 5 }, () => cpuMs(() => render())));
  };

  it.each([
    ['a backtick run', (n: number) => '`'.repeat(n)],
    ['runs of every length up to the line', (n: number) => '`x``x```x'.repeat(n / 9)],
    ['one long line ending in a break', (n: number) => `${'§1 x'.repeat(n / 4)}\ny`],
    ['line breaks throughout', (n: number) => `x${'  \r\n'.repeat(n / 4)}x`],
  ])('scales from 5k to 320k characters of %s', (_label, build) => {
    // Doubling from 5k, each size checked against the absolute bound before the next runs.
    const times: number[] = [];
    for (let n = 5_000; n <= 320_000; n *= 2) {
      const ms = fastestMs(build(n));
      expect(ms).toBeLessThan(200);
      times.push(ms);
    }
    // Linear work grows 64x across the span; quadratic grows 4,096x.
    expect((times.at(-1) ?? 0) / Math.max(times[0] ?? 0, 0.05)).toBeLessThan(256);
  });
});

// ─── Author name suffixes (#226) ────────────────────────────────────────────

describe('JATS <suffix> on a name (#226)', () => {
  /** PMC13052355's fourth author, as the deposit writes the `<contrib>`. */
  const HABECK_CONTRIB =
    '<contrib contrib-type="author"><name name-style="western"><surname>Habeck</surname>' +
    '<given-names initials="EW">Edward W.</given-names><suffix>IV</suffix></name>' +
    '<xref rid="A1" ref-type="aff">1</xref></contrib>';

  it('keeps an author suffix verbatim through parsePmcArticle (PMC13052355)', () => {
    const parsed = parsePmcArticle(
      jatsArticle(
        articleXml(
          `<contrib-group><contrib contrib-type="author"><name name-style="western"><surname>Boyle</surname><given-names initials="MJ">Mark J.</given-names></name></contrib>${HABECK_CONTRIB}</contrib-group>`,
        ),
      ),
    );
    expect(parsed.authors).toStrictEqual([
      { lastName: 'Boyle', givenNames: 'Mark J.' },
      { lastName: 'Habeck', givenNames: 'Edward W.', suffix: 'IV' },
    ]);
  });

  it('omits an empty <suffix> rather than writing ""', () => {
    const group = el('contrib-group', [
      el('contrib', [el('name', [el('surname', [t('Solo')]), el('suffix', [])])]),
    ]);
    expect(extractJatsAuthors(group)).toStrictEqual([{ lastName: 'Solo' }]);
  });

  it('keeps the suffix of a name in an element-citation reference', () => {
    // PMC10799778's CR92, reduced to its element-citation with two authors.
    const parsed = parsePmcArticle(
      jatsArticle(
        articleXml('').replace(
          '</body>',
          '</body><back><ref-list><ref id="CR92"><element-citation publication-type="journal"><person-group person-group-type="author">' +
            '<name name-style="western"><surname>Appel</surname><given-names>LJ</given-names></name>' +
            '<name name-style="western"><surname>Miller</surname><given-names>ER</given-names><suffix>III</suffix></name>' +
            '</person-group><source>Ann Intern Med</source><year>2020</year></element-citation></ref></ref-list></back>',
        ),
      ),
    );
    expect(parsed.references).toStrictEqual([
      { id: 'CR92', citation: 'Appel LJ, Miller ER III Ann Intern Med 2020' },
    ]);
  });
});

describe('a <collab> name beside nested members and footnote markers (#251)', () => {
  /** A member `<contrib>` as consortium deposits nest them, with an optional affiliation marker. */
  const member = (surname: string, given: string, affXref = '') =>
    `<contrib contrib-type="author"><name name-style="western"><surname>${surname}</surname><given-names>${given}</given-names></name>${affXref}</contrib>`;

  /** The authors of an article whose one `<contrib-group>` holds `contribs`. */
  const authorsOf = (contribs: string) =>
    parsePmcArticle(jatsArticle(articleXml(`<contrib-group>${contribs}</contrib-group>`))).authors;

  it.each([
    [
      'a nested member list, with the footnote marker after the collab (PMC8084355)',
      `<contrib contrib-type="author"><collab>RECOVERY Collaborative Group<contrib-group>${member('Abani', 'Obbina')}${member('Abbas', 'Ali')}</contrib-group></collab><xref rid="fn1" ref-type="fn">†</xref></contrib>`,
      'RECOVERY Collaborative Group',
    ],
    [
      'a footnote marker inside the collab, before its members (PMC8639161)',
      `<contrib contrib-type="author"><collab>COV-BOOST study group<xref rid="fn3" ref-type="fn">‡</xref><contrib-group>${member('Riordan', 'Andrew')}${member('Ustianowski', 'Andrew')}</contrib-group></collab></contrib>`,
      'COV-BOOST study group',
    ],
    [
      'members carrying affiliation markers (PMC8688480)',
      `<contrib contrib-type="author"><collab>International Parkinson’s Disease Genomics Consortium (IPDGC)<contrib-group>${member('Noyce', 'Alastair J.', '<xref ref-type="aff" rid="Aff8">8</xref><xref ref-type="aff" rid="Aff9">9</xref>')}${member('Kaiyrzhanov', 'Rauan', '<xref ref-type="aff" rid="Aff10">10</xref>')}</contrib-group></collab></contrib>`,
      'International Parkinson’s Disease Genomics Consortium (IPDGC)',
    ],
    [
      'a plain collab with a collab-type (PMC12958241)',
      '<contrib contrib-type="author"><collab collab-type="authors">NBCA Consortium</collab></contrib>',
      'NBCA Consortium',
    ],
    [
      'inline markup inside the name',
      '<contrib contrib-type="author"><collab>The <named-content content-type="study">ABC-2</named-content> <italic>Study</italic> Group</collab></contrib>',
      'The ABC-2 Study Group',
    ],
    [
      'a footnote inside the collab',
      '<contrib contrib-type="author"><collab>ABC Study Group<fn id="f1"><p>Members are listed in the appendix</p></fn></collab></contrib>',
      'ABC Study Group',
    ],
    [
      'a contact email and affiliation inside the collab',
      '<contrib contrib-type="author"><collab>DEF Investigators<email>def@example.org</email><aff>Example University</aff></collab></contrib>',
      'DEF Investigators',
    ],
  ])('reads the collab’s own name: %s', (_label, contrib, collectiveName) => {
    expect(authorsOf(contrib)).toStrictEqual([{ collectiveName }]);
  });

  it('yields no author for a collab whose only content is its members', () => {
    expect(
      authorsOf(
        `<contrib contrib-type="author"><collab> <contrib-group>${member('Abani', 'Obbina')}</contrib-group></collab></contrib>`,
      ),
    ).toBeUndefined();
  });

  it('keeps named authors beside the collab and the group’s affiliations, and lets no member through', () => {
    const parsed = parsePmcArticle(
      jatsArticle(
        articleXml(
          '<contrib-group>' +
            '<contrib contrib-type="author"><name><surname>Horby</surname><given-names>Peter W</given-names></name><xref ref-type="aff" rid="aff1">a</xref></contrib>' +
            `<contrib contrib-type="author"><collab>RECOVERY Collaborative Group<contrib-group>${member('Abani', 'Obbina')}` +
            // A member who is a group in turn, with members and an affiliation of its own.
            `<contrib contrib-type="author"><collab>Writing Committee<contrib-group>${member('Landray', 'Martin J')}</contrib-group></collab><aff id="m1">Member-only Institute</aff></contrib>` +
            '</contrib-group></collab></contrib>' +
            '<contrib contrib-type="author"><name><surname>Landray</surname><given-names>Martin J</given-names></name></contrib>' +
            '<aff id="aff1">Nuffield Department of Medicine, University of Oxford, Oxford, UK</aff>' +
            '</contrib-group>',
        ),
      ),
    );
    expect(parsed.authors).toStrictEqual([
      { lastName: 'Horby', givenNames: 'Peter W' },
      { collectiveName: 'RECOVERY Collaborative Group' },
      { lastName: 'Landray', givenNames: 'Martin J' },
    ]);
    expect(parsed.affiliations).toStrictEqual([
      'Nuffield Department of Medicine, University of Oxford, Oxford, UK',
    ]);
  });

  describe('in a reference', () => {
    /** The citation of the one `<ref>` an article's `<back>` holds. */
    const citationOf = (ref: string) =>
      extractReferences(
        jatsArticle(
          `<article><front><article-meta><article-id pub-id-type="pmcid">PMC1</article-id></article-meta></front><back><ref-list><ref id="r1">${ref}</ref></ref-list></back></article>`,
        ),
      )[0]?.citation;
    const RECOVERY = `RECOVERY Collaborative Group<xref rid="fn1" ref-type="fn">†</xref><contrib-group>${member('Abani', 'Obbina')}${member('Abbas', 'Ali')}</contrib-group>`;
    const TAIL = 'Dexamethasone in Hospitalized Patients with Covid-19';

    it.each([
      [
        'an <element-citation> <person-group>',
        `<element-citation><person-group person-group-type="author"><collab>${RECOVERY}</collab><etal/></person-group><article-title>${TAIL}</article-title><source>N Engl J Med</source><year>2021</year></element-citation>`,
        `RECOVERY Collaborative Group, et al. ${TAIL} N Engl J Med 2021`,
      ],
      [
        'a <mixed-citation> <person-group>',
        `<mixed-citation><person-group person-group-type="author"><collab>${RECOVERY}</collab></person-group>. <article-title>${TAIL}</article-title>. <source>N Engl J Med</source>. <year>2021</year>.</mixed-citation>`,
        `RECOVERY Collaborative Group. ${TAIL}. N Engl J Med. 2021.`,
      ],
      [
        'a <mixed-citation> after named authors',
        `<mixed-citation><person-group person-group-type="author"><name><surname>Horby</surname><given-names>P</given-names></name></person-group>; <collab>${RECOVERY}</collab>. <article-title>${TAIL}</article-title>.</mixed-citation>`,
        `Horby P; RECOVERY Collaborative Group. ${TAIL}.`,
      ],
    ])('cites the collab’s own name in %s', (_label, ref, citation) => {
      expect(citationOf(ref)).toBe(citation);
    });

    it.each([
      [
        'an <element-citation>',
        '<element-citation><person-group person-group-type="author"><collab>The <named-content content-type="study">ABC-2</named-content> <italic>Study</italic> Group</collab></person-group><source>Lancet</source></element-citation>',
        'The ABC-2 Study Group Lancet',
      ],
      [
        'a <mixed-citation>',
        '<mixed-citation><collab>The <named-content content-type="study">ABC-2</named-content> <italic>Study</italic> Group</collab>. <source>Lancet</source>.</mixed-citation>',
        'The ABC-2 Study Group. Lancet.',
      ],
    ])('keeps inline markup inside a reference collab name in %s', (_label, ref, citation) => {
      expect(citationOf(ref)).toBe(citation);
    });
  });
});

describe('article-meta license statements (#269)', () => {
  const XLINK = 'xmlns:xlink="http://www.w3.org/1999/xlink"';
  const ALI = 'xmlns:ali="http://www.niso.org/schemas/ali/1.0/"';
  const CC_BY_HTTPS = 'https://creativecommons.org/licenses/by/4.0/';
  const CC_BY_HTTP = 'http://creativecommons.org/licenses/by/4.0/';
  const BODY = '<sec><title>Results</title><p>Body text.</p></sec>';

  /** The licenses an article reads with `permissions` as its `<article-meta>` permissions. */
  const licensesOf = (permissions: string, body = BODY) =>
    parsePmcArticle(jatsArticle(articleXml(permissions, body))).licenses;

  it('reports no licenses for an article whose article-meta deposits none', () => {
    for (const meta of [
      '',
      '<permissions><copyright-statement>© 2024 The Authors.</copyright-statement></permissions>',
    ]) {
      const parsed = parsePmcArticle(jatsArticle(articleXml(meta, BODY)));
      expect(parsed).not.toHaveProperty('licenses');
    }
  });

  it('reads the license text and its ali:license_ref, leaving the inline ext-link in the text (PMC10455816)', () => {
    expect(
      licensesOf(
        `<permissions><copyright-statement>© 2023 by the authors.</copyright-statement><copyright-year>2023</copyright-year><license><ali:license_ref ${ALI} specific-use="textmining" content-type="ccbylicense">${CC_BY_HTTPS}</ali:license_ref><license-p>Licensee MDPI, Basel, Switzerland. This article is an open access article distributed under the terms and conditions of the Creative Commons Attribution (CC BY) license (<ext-link ${XLINK} ext-link-type="uri" xlink:href="${CC_BY_HTTPS}">${CC_BY_HTTPS}</ext-link>).</license-p></license></permissions>`,
      ),
    ).toEqual([
      {
        text: `Licensee MDPI, Basel, Switzerland. This article is an open access article distributed under the terms and conditions of the Creative Commons Attribution (CC BY) license (${CC_BY_HTTPS}).`,
        urls: [CC_BY_HTTPS],
      },
    ]);
  });

  it('keeps every license in document order, the xlink:href before the ali:license_ref (PMC6354903)', () => {
    expect(
      licensesOf(
        `<permissions><copyright-statement>Copyright: © 2018 Yakubu A et al.</copyright-statement><license ${XLINK} xlink:href="${CC_BY_HTTP}"><ali:license_ref ${ALI} specific-use="textmining" content-type="ccbylicense">${CC_BY_HTTPS}</ali:license_ref><license-p>This is an open access article distributed under the terms of the Creative Commons Attribution Licence.</license-p></license><license><license-p>The author(s) is/are employees of the US Government and therefore domestic copyright protection in USA does not apply to this work.</license-p></license></permissions>`,
      ),
    ).toEqual([
      {
        text: 'This is an open access article distributed under the terms of the Creative Commons Attribution Licence.',
        urls: [CC_BY_HTTP, CC_BY_HTTPS],
      },
      {
        text: 'The author(s) is/are employees of the US Government and therefore domestic copyright protection in USA does not apply to this work.',
      },
    ]);
  });

  it('reads a text-only license with no urls (PMC5959047)', () => {
    expect(
      licensesOf(
        '<permissions><license><license-p>This file is available for text mining. It may also be used consistent with the principles of fair use under the copyright law.</license-p></license></permissions>',
      ),
    ).toEqual([
      {
        text: 'This file is available for text mining. It may also be used consistent with the principles of fair use under the copyright law.',
      },
    ]);
  });

  it('lists a url the xlink:href and an ali:license_ref both carry once, and a url-only license with no text', () => {
    expect(
      licensesOf(
        `<permissions><license ${XLINK} xlink:href="${CC_BY_HTTPS}"><ali:license_ref ${ALI}>${CC_BY_HTTPS}</ali:license_ref><ali:license_ref ${ALI}>${CC_BY_HTTP}</ali:license_ref></license></permissions>`,
      ),
    ).toEqual([{ urls: [CC_BY_HTTPS, CC_BY_HTTP] }]);
  });

  it('separates the paragraphs of a license with a blank line', () => {
    expect(
      licensesOf(
        '<permissions><license><license-p>First <italic>paragraph</italic>.</license-p><license-p>Second paragraph.</license-p></license></permissions>',
      ),
    ).toEqual([{ text: 'First paragraph.\n\nSecond paragraph.' }]);
  });

  it('skips a license that deposits neither text nor a url', () => {
    expect(
      licensesOf(
        `<permissions><license><license-p> </license-p></license><license ${XLINK} xlink:href="${CC_BY_HTTPS}"/></permissions>`,
      ),
    ).toEqual([{ urls: [CC_BY_HTTPS] }]);
  });

  it('never reads a figure’s or a table’s permissions as the article’s', () => {
    const permissions = `<permissions><license ${XLINK} xlink:href="${CC_BY_HTTP}"><license-p>Reproduced with permission.</license-p></license></permissions>`;
    const parsed = parsePmcArticle(
      jatsArticle(
        articleXml(
          '',
          `<sec><title>Results</title><p>Body text.</p><fig id="F1"><label>Figure 1</label><caption><p>A figure.</p></caption>${permissions}<graphic ${XLINK} xlink:href="f1.jpg"/></fig><table-wrap id="T1"><label>Table 1</label><caption><p>A table.</p></caption><table><tr><td>1</td></tr></table>${permissions}</table-wrap></sec>`,
        ),
      ),
    );
    expect(parsed).not.toHaveProperty('licenses');
  });
});

describe('article-meta notice links (#337)', () => {
  const XLINK = 'xmlns:xlink="http://www.w3.org/1999/xlink"';
  const BODY = '<sec><title>Results</title><p>Body text.</p></sec>';

  /** A `<related-article>` as PMC deposits it: typed, linked by `ext-link-type`, with its title, citation and `<pub-id>`s. */
  const related = (type: string, href: string, inner: string, linkType = 'pmc') =>
    `<related-article ${XLINK} related-article-type="${type}" xml:lang="en" journal-id="J" journal-id-type="nlm-ta" ext-link-type="${linkType}" xlink:href="${href}">${inner}</related-article>`;
  const pubIds = (ids: Record<string, string>) =>
    Object.entries(ids)
      .map(([type, value]) => `<pub-id pub-id-type="${type}">${value}</pub-id>`)
      .join('');
  const CITATION = '<volume>30</volume><date><year>2025</year></date><source>A Journal</source>';

  /** PMC6894134's retraction link, as PMC EFetch and Europe PMC both serve it. */
  const PMC6894134_RETRACTION = related(
    'retraction-forward',
    'PMC12008909',
    '<article-title>Retraction Note: MicroRNA-582–3p negatively regulates cell proliferation and cell cycle progression in acute myeloid leukemia by targeting cyclin B2</article-title>' +
      `${CITATION}${pubIds({ doi: '10.1186/s11658-025-00729-3', pmcid: 'PMC12008909', pmid: '40251503' })}`,
  );

  /** Europe PMC's prose rewrite of a link on a converted deposit (PMC4494595, PMC7005219). */
  const prose = (type: string, lead: string, pmcid: string, citation: string) =>
    `<related-article related-article-type="${type}"><bold>${lead}</bold> See <ext-link ${XLINK} ext-link-type="pmcid" xlink:href="${pmcid}">${citation}</ext-link>.</related-article>`;

  /** The notices an article reads with `meta` in its `<article-meta>`. */
  const noticesOf = (meta: string) => parsePmcArticle(jatsArticle(articleXml(meta, BODY))).notices;

  it('carries no notices field for an article whose article-meta links none', () => {
    for (const meta of [
      '',
      '<article-categories><subj-group><subject>Letter</subject></subj-group></article-categories>',
    ]) {
      expect(parsePmcArticle(jatsArticle(articleXml(meta, BODY)))).not.toHaveProperty('notices');
    }
  });

  it('reads the type, title and every <pub-id> of a retraction link (PMC6894134)', () => {
    expect(noticesOf(PMC6894134_RETRACTION)).toEqual([
      {
        type: 'retraction-forward',
        title:
          'Retraction Note: MicroRNA-582–3p negatively regulates cell proliferation and cell cycle progression in acute myeloid leukemia by targeting cyclin B2',
        doi: '10.1186/s11658-025-00729-3',
        pmcId: 'PMC12008909',
        pmid: '40251503',
      },
    ]);
  });

  it('takes an id no <pub-id> carries from the link’s own xlink:href, by its ext-link-type', () => {
    const title = '<article-title>Correction: A study</article-title>';
    expect(
      noticesOf(
        // PMC13758936's shape: a `pmcid` <pub-id> only, the same id in the href.
        related(
          'correction-forward',
          'PMC13832500',
          `${title}${pubIds({ pmcid: 'PMC13832500' })}`,
        ) +
          related('correction-forward', '41234567', title, 'pubmed') +
          related('expression-of-concern', '10.1000/eoc.1', title, 'doi') +
          related(
            'correction-forward',
            'PMC999',
            `${title}${pubIds({ doi: '10.1000/c.2', pmid: '42' })}`,
          ),
      ),
    ).toEqual([
      { type: 'correction-forward', title: 'Correction: A study', pmcId: 'PMC13832500' },
      { type: 'correction-forward', title: 'Correction: A study', pmid: '41234567' },
      { type: 'expression-of-concern', title: 'Correction: A study', doi: '10.1000/eoc.1' },
      {
        type: 'correction-forward',
        title: 'Correction: A study',
        doi: '10.1000/c.2',
        pmcId: 'PMC999',
        pmid: '42',
      },
    ]);
  });

  it('prefers a <pub-id> to the href when both name the same kind of id', () => {
    expect(noticesOf(related('retraction-forward', 'PMC1', pubIds({ pmcid: 'PMC2' })))).toEqual([
      { type: 'retraction-forward', pmcId: 'PMC2' },
    ]);
  });

  it('reads Europe PMC’s prose form by its nested pmcid <ext-link>, with no title (PMC4494595, PMC7005219)', () => {
    expect(
      noticesOf(
        prose(
          'expression-of-concern',
          'An expression of concern has been published for this article.',
          'PMC12339168',
          'Int J Mol Med. 2025 Jul 30;56(4):159',
        ) +
          prose(
            'correction-forward',
            'This article has been corrected.',
            'PMC13825304',
            'Int J Mol Med. 2026 Dec 1;59(1):23',
          ),
      ),
    ).toEqual([
      { type: 'expression-of-concern', pmcId: 'PMC12339168' },
      { type: 'correction-forward', pmcId: 'PMC13825304' },
    ]);
    expect(
      noticesOf(
        prose(
          'retraction-forward',
          'This article has been retracted.',
          'PMC11351090',
          'Front Immunol. 2024 Aug 14;15:1474944',
        ) +
          `<related-article related-article-type="corrected-article">This corrects the article "<ext-link ${XLINK} ext-link-type="pmcid" xlink:href="PMC5526900">l-Arginine Uptake</ext-link>" in volume 8, 839.</related-article>`,
      ),
    ).toEqual([{ type: 'retraction-forward', pmcId: 'PMC11351090' }]);
  });

  it('keeps the four forward types in document order and drops every other (PMC9241835, PMC7005219)', () => {
    const title = (text: string) => `<article-title>${text}</article-title>`;
    expect(
      noticesOf(
        related('republication', 'PMC10186863', title('Retracted and Republished from: a study')) +
          related('commentary', 'PMC9927294', title('A letter')) +
          related('retraction-forward', 'PMC9927318', title('Retraction for Sun et al.')) +
          related(
            'corrected-article',
            'PMC5526900',
            title(
              '<sc>l</sc>-Arginine Uptake by <italic toggle="yes">Leishmania donovani</italic>',
            ),
          ),
      ),
    ).toEqual([
      {
        type: 'republication',
        title: 'Retracted and Republished from: a study',
        pmcId: 'PMC10186863',
      },
      { type: 'retraction-forward', title: 'Retraction for Sun et al.', pmcId: 'PMC9927318' },
    ]);
  });

  it('reads no link a notice carries back to its subject, nor any peer-review, commentary or version link', () => {
    const backward = [
      'retracted-article',
      'corrected-article',
      'object-of-concern',
      'republished-article',
      'repub-note',
      'reviewed-article',
      'editor-report',
      'commentary',
      'update',
      'updated-article',
      'retraction-republication',
      'retracted-republished-article',
    ];
    const parsed = parsePmcArticle(
      jatsArticle(
        articleXml(
          backward
            .map((type) => related(type, 'PMC1', '<article-title>T</article-title>'))
            .join(''),
          BODY,
        ),
      ),
    );
    expect(parsed).not.toHaveProperty('notices');
  });

  it('reads a link only as a direct child of <article-meta> (PMC7909120)', () => {
    const forward = related('retraction-forward', 'PMC8830871', '<article-title>T</article-title>');
    const parsed = parsePmcArticle(
      jatsArticle(
        '<article><front><article-meta><article-id pub-id-type="pmcid">PMC7909120</article-id>' +
          `<title-group><article-title>A notice</article-title></title-group>` +
          `<abstract><p>Retracted: ${forward}</p></abstract></article-meta></front>` +
          `<body><sec><title>Results</title><p>See ${forward}.</p>${forward}</sec></body>` +
          `<back>${forward}<ref-list><ref id="R1"><mixed-citation>Alpha A. A study. 2020. ${forward}</mixed-citation></ref></ref-list></back>` +
          `<sub-article article-type="reply"><front-stub>${forward}</front-stub><body><p>Reply.</p></body></sub-article>` +
          '</article>',
      ),
    );
    expect(parsed).not.toHaveProperty('notices');
  });

  it('keeps a link that names nothing but its type', () => {
    expect(noticesOf('<related-article related-article-type="retraction-forward"/>')).toEqual([
      { type: 'retraction-forward' },
    ]);
  });
});

describe('Europe PMC converted-copy keywords (#342)', () => {
  const BODY = '<sec><title>Results</title><p>Body text.</p></sec>';

  /** Parse an `<article>` with custom `<article-meta>` inner XML and optional `<front>` tail (after `</article-meta>`). */
  const parseConverted = ({ meta = '', front = '' }: { meta?: string; front?: string }) =>
    parsePmcArticle(
      jatsArticle(
        '<article><front><journal-meta><journal-title-group><journal-title>J</journal-title></journal-title-group></journal-meta>' +
          `<article-meta><article-id pub-id-type="pmcid">PMC1</article-id>${meta}</article-meta>${front}</front>` +
          `<body>${BODY}</body></article>`,
      ),
    );

  // Characterization: baseline behavior before #342 must stay intact.
  it('preserves standard <kwd-group> keywords, non-kwd-group abstract sections, and empty-keyword omission', () => {
    const standard = parseConverted({
      meta:
        '<abstract><sec sec-type="methods"><title>Methods</title><p>Trial design.</p></sec>' +
        '<sec><title>Results</title><p>Positive outcome.</p></sec></abstract>' +
        '<kwd-group><kwd>alpha</kwd><kwd>beta</kwd></kwd-group>',
    });
    expect(standard.keywords).toEqual(['alpha', 'beta']);
    expect(standard.abstract).toBe('Methods: Trial design.\n\nResults: Positive outcome.');

    const bare = parseConverted({ meta: '<abstract><p>Plain abstract.</p></abstract>' });
    expect(bare.abstract).toBe('Plain abstract.');
    expect('keywords' in bare).toBe(false);
  });

  it('extracts keywords from <sec sec-type="kwd-group"> in a structured <abstract> without leaking into abstract (PMC10754557)', () => {
    const parsed = parseConverted({
      meta:
        '<abstract id="abstract1"><title>Abstract</title>' +
        '<sec id="sec1" disp-level="2"><title>Rationale:</title><p>First-line EGFR treatment.</p></sec>' +
        '<sec id="sec5" disp-level="2"><title>Conclusion:</title><p>Furmonertinib may help.</p></sec>' +
        '<sec id="kwd-group1" sec-type="kwd-group" disp-level="2">' +
        '<p><bold>Keywords:</bold> EGFR ex20ins mutation, EGFR TKIs, first-line, furmonertinib, lung adenocarcinoma</p>' +
        '</sec></abstract>',
      front:
        '<notes notes-type="article-notes"><sec id="historyarticle-meta1" sec-type="history" disp-level="2">' +
        '<p>Received 2023 Sep 19; Accepted 2023 Nov 23; Collection date 2023 Dec 29.</p></sec></notes>',
    });

    expect(parsed.keywords).toEqual([
      'EGFR ex20ins mutation',
      'EGFR TKIs',
      'first-line',
      'furmonertinib',
      'lung adenocarcinoma',
    ]);
    expect(parsed.abstract).toBe(
      'Rationale: First-line EGFR treatment.\n\nConclusion: Furmonertinib may help.',
    );
    expect('backSections' in parsed).toBe(false);
  });

  it('extracts keywords from an unstructured <abstract> and keeps the abstract unstructured (PMC13316373)', () => {
    const epmc = parseConverted({
      meta:
        '<abstract id="abstract1" abstract-type="toc"><title>Abstract</title>' +
        '<p>Film-based pedagogy has become more visible.</p>' +
        '<p>Students were highly motivated.</p>' +
        '<sec id="kwd-group1" sec-type="kwd-group" disp-level="2">' +
        '<p><bold>Keywords:</bold> cinema, movie, cinemeducation, medical humanities</p>' +
        '</sec></abstract>',
    });
    const pmc = parseConverted({
      meta:
        '<abstract abstract-type="toc">' +
        '<p>Film-based pedagogy has become more visible.</p>' +
        '<p>Students were highly motivated.</p></abstract>' +
        '<kwd-group><kwd>cinema</kwd><kwd>movie</kwd><kwd>cinemeducation</kwd><kwd>medical humanities</kwd></kwd-group>',
    });

    expect(epmc.keywords).toEqual(['cinema', 'movie', 'cinemeducation', 'medical humanities']);
    expect(epmc.keywords).toEqual(pmc.keywords);
    expect(epmc.abstract).toBe(
      'Film-based pedagogy has become more visible. Students were highly motivated.',
    );
    expect(epmc.abstract).toBe(pmc.abstract);
  });

  it('returns abstract: undefined and populated keywords when <abstract> holds only <sec sec-type="kwd-group">', () => {
    const bare = parseConverted({
      meta: '<abstract><sec sec-type="kwd-group"><p><bold>Keywords:</bold> alpha, beta</p></sec></abstract>',
    });
    expect(bare.abstract).toBeUndefined();
    expect('abstract' in bare).toBe(false);
    expect(bare.keywords).toEqual(['alpha', 'beta']);

    const titled = parseConverted({
      meta: '<abstract><title>Abstract</title><sec sec-type="kwd-group"><p><bold>Keywords:</bold> gamma</p></sec></abstract>',
    });
    expect(titled.abstract).toBeUndefined();
    expect(titled.keywords).toEqual(['gamma']);
  });

  it('extracts keywords from <front>/<notes notes-type="article-notes"> without abstract, backSections, or history dates (PMC7005219)', () => {
    const parsed = parseConverted({
      front:
        '<notes notes-type="article-notes">' +
        '<sec id="historyarticle-meta1" sec-type="history" disp-level="2"><p>Received 2019 Nov 5; Accepted 2019 Dec 18; Collection date 2019.</p></sec>' +
        '<sec id="kwd-group1" sec-type="kwd-group" disp-level="2"><p><bold>Keywords:</bold> macrophage, <italic>Leishmania</italic>, <sc>l</sc>-arginine, CAT-2, arginase, nitric oxide, polyamine, cytokine</p></sec>' +
        '</notes>',
    });

    expect(parsed.keywords).toEqual([
      'macrophage',
      'Leishmania',
      'l-arginine',
      'CAT-2',
      'arginase',
      'nitric oxide',
      'polyamine',
      'cytokine',
    ]);
    expect('abstract' in parsed).toBe(false);
    expect('backSections' in parsed).toBe(false);
    expect(JSON.stringify(parsed)).not.toContain('Received 2019');
  });

  it('ignores <sec sec-type="kwd-group"> inside publisher front notes and reads abstract before article-notes in document order', () => {
    const publisherNoteOnly = parseConverted({
      front:
        '<notes notes-type="publisher-note"><title>Publisher Note</title>' +
        '<sec sec-type="kwd-group"><p><bold>Keywords:</bold> not-a-keyword</p></sec></notes>',
    });
    expect('keywords' in publisherNoteOnly).toBe(false);
    expect(publisherNoteOnly.backSections).toEqual([
      {
        title: 'Publisher Note',
        text: '',
        subsections: [{ subjects: ['kwd group'], text: 'Keywords: not-a-keyword' }],
      },
    ]);

    const both = parseConverted({
      meta:
        '<abstract><p>Body of abstract.</p>' +
        '<sec sec-type="kwd-group"><p><bold>Keywords:</bold> first, second</p></sec></abstract>',
      front:
        '<notes notes-type="article-notes">' +
        '<sec sec-type="kwd-group"><p><bold>Keywords:</bold> third, fourth</p></sec></notes>' +
        '<notes notes-type="publisher-note"><title>Note</title><p>Keep me.</p></notes>',
    });
    expect(both.keywords).toEqual(['first', 'second', 'third', 'fourth']);
    expect(both.abstract).toBe('Body of abstract.');
    expect(both.backSections).toEqual([{ title: 'Note', text: 'Keep me.' }]);
  });

  it('handles bold label variants, plain-text prefix fallback, unlabeled <p>, and empty <p>s', () => {
    const boldVariants = parseConverted({
      meta:
        '<abstract><sec sec-type="kwd-group">' +
        '<p>\n  <bold>Key words:</bold> alpha, beta\n</p>' +
        '<p><bold>Author Keywords: </bold>gamma, delta</p>' +
        '<p><bold>Subject terms:</bold> epsilon</p>' +
        '<p><bold>Keywords</bold>: zeta, eta</p>' +
        '<p><bold>BRCA1</bold>, breast cancer</p>' +
        '</sec></abstract>',
    });
    expect(boldVariants.keywords).toEqual([
      'alpha',
      'beta',
      'gamma',
      'delta',
      'epsilon',
      'zeta',
      'eta',
      'BRCA1',
      'breast cancer',
    ]);

    const plainTextVariants = parseConverted({
      meta:
        '<abstract><sec sec-type="kwd-group"><title>Keywords</title>' +
        '<p>Keywords: one, two</p>' +
        '<p>Author key words : three, four</p>' +
        '<p>Keyword: five</p>' +
        '<p>six, seven</p>' +
        '</sec></abstract>',
    });
    expect(plainTextVariants.keywords).toEqual([
      'one',
      'two',
      'three',
      'four',
      'five',
      'six',
      'seven',
    ]);

    const empty = parseConverted({
      meta:
        '<abstract><sec sec-type="kwd-group">' +
        '<p><bold>Keywords:</bold></p>' +
        '<p>Keywords:   </p>' +
        '<p>   </p>' +
        '</sec></abstract>',
    });
    expect('keywords' in empty).toBe(false);
  });

  it('splits semicolon lists preserving internal commas and comma lists preserving unspaced chemical commas', () => {
    const semi = parseConverted({
      meta:
        '<abstract><sec sec-type="kwd-group">' +
        "<p><bold>Keywords:</bold> 1,2-propanediol; Parkinson's disease, early-onset; ; alpha-synuclein;</p>" +
        '</sec></abstract>',
    });
    expect(semi.keywords).toEqual([
      '1,2-propanediol',
      "Parkinson's disease, early-onset",
      'alpha-synuclein',
    ]);

    const chem = parseConverted({
      meta:
        '<abstract><sec sec-type="kwd-group">' +
        '<p><bold>Keywords:</bold> 1,2-propanediol, 3,4-dihydroxybenzoic acid, , CAT-2, </p>' +
        '</sec></abstract>',
    });
    expect(chem.keywords).toEqual(['1,2-propanediol', '3,4-dihydroxybenzoic acid', 'CAT-2']);
  });

  it('gives standard <kwd-group> precedence without duplicates and falls back when <kwd-group> is empty', () => {
    const standardWins = parseConverted({
      meta:
        '<abstract><p>Summary.</p>' +
        '<sec sec-type="kwd-group"><p><bold>Keywords:</bold> dup-a, dup-b</p></sec></abstract>' +
        '<kwd-group><kwd>real-a</kwd><kwd>real-b</kwd></kwd-group>',
      front:
        '<notes notes-type="article-notes">' +
        '<sec sec-type="kwd-group"><p><bold>Keywords:</bold> dup-c</p></sec></notes>',
    });
    expect(standardWins.keywords).toEqual(['real-a', 'real-b']);
    expect(standardWins.abstract).toBe('Summary.');

    const emptyKwdGroupFallsBack = parseConverted({
      meta:
        '<abstract><p>Summary.</p>' +
        '<sec sec-type="kwd-group"><p><bold>Keywords:</bold> fallback-a, fallback-b</p></sec></abstract>' +
        '<kwd-group><title>Keywords</title></kwd-group>',
    });
    expect(emptyKwdGroupFallsBack.keywords).toEqual(['fallback-a', 'fallback-b']);
    expect(emptyKwdGroupFallsBack.abstract).toBe('Summary.');
  });

  it.each([
    [
      'long repeated prefix-like text with spaces and line breaks',
      (n: number) => `author ${'key '.repeat(n / 4)}\n${'word '.repeat(n / 5)}`,
    ],
    ['long comma-delimited list', (n: number) => 'kw, '.repeat(n / 4)],
    ['long semicolon-delimited list', (n: number) => 'kw; '.repeat(n / 4)],
    ['long unspaced comma run', (n: number) => `${','.repeat(n)}tail`],
  ])('parses converted keywords in linear time for %s', (_label, build) => {
    const fastestMs = (text: string): number => {
      const article = el('article', [
        el('front', [
          el('article-meta', [
            el('abstract', [el('sec', [el('p', [t(text)])], { '@_sec-type': 'kwd-group' })]),
          ]),
        ]),
      ]);
      const run = () => parsePmcArticle(article).keywords ?? [];
      if (run().length === 0) throw new Error('expected non-empty keywords');
      return Math.min(...Array.from({ length: 5 }, () => cpuMs(() => run())));
    };

    const times: number[] = [];
    for (let n = 5_000; n <= 320_000; n *= 2) {
      const ms = fastestMs(build(n));
      expect(ms).toBeLessThan(200);
      times.push(ms);
    }
    expect((times.at(-1) ?? 0) / Math.max(times[0] ?? 0, 0.05)).toBeLessThan(256);
  });
});

describe('reference notice links (#343)', () => {
  const XLINK = 'xmlns:xlink="http://www.w3.org/1999/xlink"';

  const articleWithRefs = (refsXml: string, metaExtra = '') =>
    parsePmcArticle(
      jatsArticle(
        '<article><front><article-meta><article-id pub-id-type="pmcid">PMC7909120</article-id>' +
          `<title-group><article-title>Test article</article-title></title-group>${metaExtra}</article-meta></front>` +
          '<body><sec><title>Introduction</title><p>Body text.</p></sec></body>' +
          `<back><ref-list><title>References</title>${refsXml}</ref-list></back></article>`,
      ),
    );

  // Characterization: baseline behavior before #343 must stay intact.
  it('omits notices on unflagged references and on references carrying only non-qualifying related-article links', () => {
    const parsed = articleWithRefs(
      '<ref id="R1"><label>[1]</label><mixed-citation publication-type="journal">' +
        'Alpha A. Plain study. <source>J Med</source>. <year>2020</year>.</mixed-citation></ref>' +
        '<ref id="R2"><label>2</label><element-citation publication-type="journal">' +
        '<person-group person-group-type="author"><name><surname>Beta</surname><given-names>B</given-names></name></person-group>' +
        '<article-title>Another study</article-title><source>Nature</source><year>2021</year>' +
        `<related-article ${XLINK} related-article-type="commentary" ext-link-type="pmc" xlink:href="PMC111"/>` +
        `<related-article ${XLINK} related-article-type="retracted-article" ext-link-type="pmc" xlink:href="PMC222"/>` +
        '</element-citation></ref>',
    );

    expect(parsed.notices).toBeUndefined();
    expect('notices' in parsed).toBe(false);
    expect(parsed.references).toEqual([
      { id: 'R1', label: '1', citation: 'Alpha A. Plain study. J Med. 2020.' },
      { id: 'R2', label: '2', citation: 'Beta B Another study Nature 2021' },
    ]);
    expect('notices' in (parsed.references?.[0] ?? {})).toBe(false);
    expect('notices' in (parsed.references?.[1] ?? {})).toBe(false);
  });

  it('extracts retraction-forward on PMC ext-link-type="pmc" and Europe PMC ext-link-type="pmcid" (PMC7909120 R1)', () => {
    const pmc = articleWithRefs(
      '<ref id="R1"><label>[1]</label><mixed-citation publication-type="journal">' +
        '<person-group person-group-type="author"><name><surname>Yang</surname><given-names>L</given-names></name></person-group>. ' +
        '<article-title>Tranexamic acid protocol</article-title>. <source>Medicine</source>. <year>2020</year> <volume>99</volume>:<fpage>e22069</fpage>.' +
        '<pub-id pub-id-type="pmid">32925743</pub-id><pub-id pub-id-type="pmcid">PMC7489668</pub-id>' +
        `<related-article ${XLINK} related-article-type="retraction-forward" ext-link-type="pmc" xlink:href="PMC8830871"/>` +
        '</mixed-citation></ref>',
      `<related-article ${XLINK} related-article-type="corrected-article" ext-link-type="pmc" xlink:href="PMC7489668"><article-title>Original</article-title></related-article>`,
    );

    const epmc = parsePmcArticle(
      jatsArticle(
        '<article><front><article-meta><article-id pub-id-type="pmcid">PMC7909120</article-id>' +
          '<title-group><article-title>Partial Retraction</article-title></title-group>' +
          `<related-article related-article-type="corrected-article">This corrects "<ext-link ${XLINK} ext-link-type="pmcid" xlink:href="PMC7489668">Original</ext-link>".</related-article>` +
          '</article-meta></front><body><p>Body.</p><sec sec-type="ref-list"><ref-list>' +
          '<ref id="R1"><label>[1]</label><mixed-citation>' +
          '<named-content content-type="citation-string">Yang L. Tranexamic acid protocol. Medicine. 2020. 99:e22069.</named-content>' +
          `<ext-link ${XLINK} ext-link-type="pmcid" xlink:href="PMC7489668"/>` +
          `<related-article ${XLINK} related-article-type="retraction-forward" ext-link-type="pmcid" xlink:href="PMC8830871"/>` +
          '</mixed-citation></ref></ref-list></sec></body></article>',
      ),
    );

    expect('notices' in pmc).toBe(false);
    expect('notices' in epmc).toBe(false);
    expect(pmc.references?.[0]?.notices).toEqual([
      { type: 'retraction-forward', pmcId: 'PMC8830871' },
    ]);
    expect(epmc.references?.[0]?.notices).toEqual([
      { type: 'retraction-forward', pmcId: 'PMC8830871' },
    ]);
  });

  it('preserves multiple notices per reference in document order across mixed-citation and element-citation (PMC13004600 R36, PMC13520915 bib0039)', () => {
    const parsed = articleWithRefs(
      '<ref id="R36"><mixed-citation publication-type="journal">' +
        '<name><surname>Mehra</surname><given-names>MR</given-names></name> (<year>2020</year>). ' +
        '<article-title>Hydroxychloroquine registry analysis</article-title>. <source>The Lancet</source>.' +
        '<pub-id pub-id-type="pmid">32450107</pub-id>' +
        `<related-article ${XLINK} related-article-type="expression-of-concern" ext-link-type="pmc" xlink:href="PMC7269709"/>` +
        `<related-article ${XLINK} related-article-type="retraction-forward" ext-link-type="pmc" xlink:href="PMC7274621"/>` +
        '</mixed-citation></ref>' +
        '<ref id="bib0039"><label>39</label><element-citation publication-type="journal">' +
        '<person-group person-group-type="author"><name><surname>Mehra</surname><given-names>M.R.</given-names></name></person-group>' +
        '<article-title>Cardiovascular Disease in Covid-19</article-title><source>N Engl J Med</source>' +
        '<volume>382</volume><issue>25</issue><year>2020</year>' +
        '<pub-id pub-id-type="pmid">32356626</pub-id>' +
        `<related-article ${XLINK} related-article-type="expression-of-concern" ext-link-type="pmc" xlink:href="PMC7269012"/>` +
        `<related-article ${XLINK} related-article-type="retraction-forward" ext-link-type="pmc" xlink:href="PMC7274164"/>` +
        '</element-citation></ref>',
    );

    expect(parsed.references?.[0]?.notices).toEqual([
      { type: 'expression-of-concern', pmcId: 'PMC7269709' },
      { type: 'retraction-forward', pmcId: 'PMC7274621' },
    ]);
    expect(parsed.references?.[1]?.notices).toEqual([
      { type: 'expression-of-concern', pmcId: 'PMC7269012' },
      { type: 'retraction-forward', pmcId: 'PMC7274164' },
    ]);
  });

  it('deduplicates identical notices inside <citation-alternatives> and keeps distinct ones in first-seen order (pmc10799778 CR143)', () => {
    const parsed = articleWithRefs(
      '<ref id="CR143"><citation-alternatives>' +
        '<element-citation publication-type="journal">' +
        '<person-group person-group-type="author"><name><surname>Qi</surname><given-names>D</given-names></name></person-group>' +
        '<article-title>Probiotics and blood pressure</article-title><source>Lipids Health Dis</source><year>2020</year>' +
        `<related-article ${XLINK} related-article-type="retraction-forward" ext-link-type="pmc" xlink:href="PMC11667904"/>` +
        '</element-citation>' +
        '<mixed-citation publication-type="journal">Qi D (2020) Probiotics and blood pressure. Lipids Health Dis' +
        `<related-article ${XLINK} related-article-type="retraction-forward" ext-link-type="pmc" xlink:href="PMC11667904"/>` +
        '</mixed-citation></citation-alternatives></ref>' +
        '<ref id="CR144"><citation-alternatives>' +
        '<element-citation publication-type="journal"><article-title>Element-only notice</article-title>' +
        `<related-article ${XLINK} related-article-type="expression-of-concern" ext-link-type="pmc" xlink:href="PMC111"/>` +
        `<related-article ${XLINK} related-article-type="retraction-forward" ext-link-type="pmc" xlink:href="PMC222"/>` +
        '</element-citation>' +
        '<mixed-citation publication-type="journal">Element-only notice (mixed).' +
        `<related-article ${XLINK} related-article-type="retraction-forward" ext-link-type="pmc" xlink:href="PMC222"/>` +
        `<related-article ${XLINK} related-article-type="retraction-forward" ext-link-type="pmc" xlink:href="PMC333"/>` +
        '</mixed-citation></citation-alternatives></ref>',
    );

    expect(parsed.references?.[0]?.notices).toEqual([
      { type: 'retraction-forward', pmcId: 'PMC11667904' },
    ]);
    expect(parsed.references?.[1]?.notices).toEqual([
      { type: 'expression-of-concern', pmcId: 'PMC111' },
      { type: 'retraction-forward', pmcId: 'PMC222' },
      { type: 'retraction-forward', pmcId: 'PMC333' },
    ]);
  });

  it('extracts direct <ref> child links and every shared notice-link id/title form', () => {
    const parsed = articleWithRefs(
      '<ref id="R1"><mixed-citation>Direct sibling study. 2020.</mixed-citation>' +
        `<related-article ${XLINK} related-article-type="retraction-forward" ext-link-type="pubmed" xlink:href="40000001">` +
        '<article-title>Retraction Notice</article-title><pub-id pub-id-type="doi">10.1000/ret.1</pub-id></related-article>' +
        `<related-article ${XLINK} related-article-type="correction-forward" ext-link-type="doi" xlink:href="10.1000/cor.2"/>` +
        `<related-article related-article-type="republication"><bold>Republished.</bold> See <ext-link ${XLINK} ext-link-type="pmcid" xlink:href="PMC9000001">new version</ext-link>.</related-article>` +
        '<related-article related-article-type="expression-of-concern"/>' +
        '</ref>',
    );

    expect(parsed.references?.[0]?.citation).toBe('Direct sibling study. 2020.');
    expect(parsed.references?.[0]?.notices).toEqual([
      {
        type: 'retraction-forward',
        title: 'Retraction Notice',
        doi: '10.1000/ret.1',
        pmid: '40000001',
      },
      { type: 'correction-forward', doi: '10.1000/cor.2' },
      { type: 'republication', pmcId: 'PMC9000001' },
      { type: 'expression-of-concern' },
    ]);
  });

  it('skips qualifying <related-article> text in both mixed-citation and element-citation so notice prose never leaks into citation', () => {
    const parsed = articleWithRefs(
      '<ref id="R1"><mixed-citation publication-type="journal">' +
        'Smith J. <article-title>Mixed study</article-title>. <source>J Test</source>. <year>2020</year>' +
        `<related-article ${XLINK} related-article-type="retraction-forward" ext-link-type="pmc" xlink:href="PMC555">` +
        '<article-title>Retraction Note: Mixed study</article-title><pub-id pub-id-type="pmid">999</pub-id></related-article>.' +
        '</mixed-citation></ref>' +
        '<ref id="R2"><element-citation publication-type="journal">' +
        '<person-group person-group-type="author"><name><surname>Jones</surname><given-names>A</given-names></name></person-group>' +
        '<article-title>Element study</article-title><source>Bio J</source><volume>12</volume>' +
        `<related-article ${XLINK} related-article-type="expression-of-concern" ext-link-type="pmcid" xlink:href="PMC666">` +
        '<bold>Expression of concern:</bold> see notice</related-article>' +
        '<issue>3</issue><fpage>10</fpage><lpage>20</lpage><year>2021</year>' +
        '</element-citation></ref>',
    );

    expect(parsed.references?.[0]?.citation).toBe('Smith J. Mixed study. J Test. 2020.');
    expect(parsed.references?.[0]?.notices).toEqual([
      {
        type: 'retraction-forward',
        title: 'Retraction Note: Mixed study',
        pmcId: 'PMC555',
        pmid: '999',
      },
    ]);
    expect(parsed.references?.[1]?.citation).toBe('Jones A Element study Bio J 12(3) 10–20 2021');
    expect(parsed.references?.[1]?.notices).toEqual([
      { type: 'expression-of-concern', pmcId: 'PMC666' },
    ]);
  });
});

describe('identifiers Europe PMC links in a converted reference (#352)', () => {
  const XLINK = 'xmlns:xlink="http://www.w3.org/1999/xlink"';

  /** The empty `<ext-link>` a converted copy holds in place of each `<pub-id>`. */
  const link = (type: string, href: string) =>
    `<ext-link ${XLINK} ext-link-type="${type}" xlink:href="${href}"/>`;

  /** The one reference of an article whose `<ref>` holds `ref`. */
  const reference = (ref: string) =>
    parsePmcArticle(
      jatsArticle(
        `<article><body><sec sec-type="ref-list"><ref-list><ref id="R1">${ref}</ref></ref-list></sec></body></article>`,
      ),
    ).references?.[0];

  /** The rendered citation of a converted reference: its text in one element, then its links. */
  const converted = (text: string, ...links: string[]) =>
    reference(
      `<mixed-citation><named-content content-type="citation-string">${text}</named-content>${links.join('')}</mixed-citation>`,
    )?.citation;

  it('labels the DOI, PMCID and PMID in document order beside an unchanged notice (PMC7909120 R1)', () => {
    expect(
      reference(
        '<label>[1]</label><mixed-citation><named-content content-type="citation-string">Yang L, Jia X, Yang J. Tranexamic acid reduces blood cost in long-segment spinal fusion surgery: A randomized controlled study protocol. <italic>Medicine</italic>. 2020. \n99:e22069.</named-content>' +
          link('doi', '10.1097/MD.0000000000022069') +
          link('pmcid', 'PMC7489668') +
          link('pmid', '32925743') +
          link(
            'google-scholar',
            'journal=Medicine&amp;volume=99&amp;publication_year=2020&amp;pages=e22069&amp;pmid=32925743&amp;doi=10.1097/MD.0000000000022069&amp;',
          ) +
          `<related-article ${XLINK} related-article-type="retraction-forward" ext-link-type="pmcid" xlink:href="PMC8830871"/></mixed-citation>`,
      ),
    ).toEqual({
      id: 'R1',
      label: '1',
      citation:
        'Yang L, Jia X, Yang J. Tranexamic acid reduces blood cost in long-segment spinal fusion surgery: A randomized controlled study protocol. Medicine. 2020. 99:e22069. DOI 10.1097/MD.0000000000022069 PMCID PMC7489668 PMID 32925743',
      notices: [{ type: 'retraction-forward', pmcId: 'PMC8830871' }],
    });
  });

  it.each([
    [
      'the same DOI closing a sentence (PMC13316373 R1)',
      'Lancet. 2024;403(10428):710–711. doi: 10.1016/S0140-6736(23)01011-5.',
      '10.1016/S0140-6736(23)01011-5',
      '38364837',
    ],
    [
      'the DOI in another casing (PMC11176230 CR24)',
      'Ren Fail 26:339–344. 10.1081/JDI-120039812\n',
      '10.1081/jdi-120039812',
      '15462098',
    ],
    [
      'a DOI ending in the digits of the PMID (PMC4769382 R8)',
      'Am J Respir Crit Care Med\n1996;154:\n1450–5. 10.1164/ajrccm.154.5.8912763',
      '10.1164/ajrccm.154.5.8912763',
      '8912763',
    ],
    [
      'the DOI inside a link (PMC13520915 bib0039)',
      'N Engl J Med. 2020;382(25) http://www.nejm.org/doi/10.1056/NEJMoa2007621 June 18',
      '10.1056/NEJMoa2007621',
      '32356626',
    ],
    [
      'the DOI percent-encoded inside a link',
      'Stat Med. 1998. https://doi.org/10.1002%2F(SICI)1097-0258(19980430)17:8%3C873::AID-SIM779%3E3.0.CO;2-I.',
      '10.1002/(SICI)1097-0258(19980430)17:8&lt;873::AID-SIM779&gt;3.0.CO;2-I',
      '9595616',
    ],
    ['the DOI in parentheses', 'Cell (doi:10.1000/x.1).', '10.1000/x.1', '11'],
    [
      'the DOI with a [doi] tag attached (PMC11176230 CR6)',
      'Amino Acids 40:1325–1331. 10.1007/s00726-011-0853-y[doi]\n',
      '10.1007/s00726-011-0853-y',
      '21387089',
    ],
    [
      'a DOI with brackets of its own',
      'Ecology 82:290. 10.1890/0012-9658(2001)082[0290:FMMTMD]2.0.CO;2.',
      '10.1890/0012-9658(2001)082[0290:FMMTMD]2.0.CO;2',
      '11',
    ],
    ['a DOI divided by inline markup', 'Cell. 10.1000/<italic>x</italic>.1', '10.1000/x.1', '11'],
  ])(
    'prints the DOI once and still adds the PMID where the text holds %s',
    (_label, text, doi, pmid) => {
      const printed = converted(text);
      expect(converted(text, link('doi', doi), link('pmid', pmid))).toBe(`${printed} PMID ${pmid}`);
    },
  );

  it.each([
    ['only a longer DOI that starts with the linked one', 'Cell. 10.1000/x.12', '10.1000/x.1'],
    ['a component of the linked DOI', 'Cell. 10.1000/x.1.s001', '10.1000/x.1'],
    ['only the start of the linked DOI', 'Cell. 10.1000/x', '10.1000/x.1'],
    ['no DOI', 'Cell. 2020.', '10.1000/x.1'],
  ])('adds the DOI where the text holds %s', (_label, text, doi) => {
    expect(converted(text, link('doi', doi))).toBe(`${text} DOI ${doi}`);
  });

  it('adds a DOI that only a notice link names, which the citation leaves out', () => {
    expect(
      reference(
        `<mixed-citation>Cell. 2020.${link('doi', '10.1000/x.1')}` +
          `<related-article related-article-type="retraction-forward">Retracts 10.1000/x.1 </related-article></mixed-citation>`,
      )?.citation,
    ).toBe('Cell. 2020. DOI 10.1000/x.1');
  });

  it.each([
    ['PMID', 'pmid', '7489668'],
    ['PMCID', 'pmcid', 'PMC7489668'],
  ])('adds a %s unless the text names its type in front of it', (label, type, id) => {
    const inDoi = `Cell. 10.1000/${id}`;
    expect(converted(inDoi, link(type, id))).toBe(`${inDoi} ${label} ${id}`);
    expect(converted(`Cell 1:${id}`, link(type, id))).toBe(`Cell 1:${id} ${label} ${id}`);
    const longer = `Cell. ${label}: ${id}1.`;
    expect(converted(longer, link(type, id))).toBe(`${longer} ${label} ${id}`);
    const named = `Cell. ${label}: ${id}.`;
    expect(converted(named, link(type, id))).toBe(named);
  });

  it('does not repeat an identifier a <pub-id> of the same citation already gives', () => {
    expect(
      reference(
        '<mixed-citation>Cell. 2020.<pub-id pub-id-type="doi">10.1000/x.1</pub-id><pub-id pub-id-type="pmid">11</pub-id>' +
          `${link('doi', '10.1000/x.1')}${link('pmid', '11')}${link('pmcid', 'PMC12')}</mixed-citation>`,
      )?.citation,
    ).toBe('Cell. 2020. DOI 10.1000/x.1 PMID 11 PMCID PMC12');
  });

  it('leaves no space or separator where a repeated DOI is left out', () => {
    const doi = link('doi', '10.1000/x.1');
    const citation = (content: string) =>
      reference(`<mixed-citation>${content}</mixed-citation>`)?.citation;
    expect(citation(`<source>10.1000/x.1</source>${doi}.`)).toBe('10.1000/x.1.');
    expect(citation(`${doi}10.1000/x.1`)).toBe('10.1000/x.1');
    expect(citation(`<source>Cell</source>${doi}<comment>(10.1000/x.1)</comment>`)).toBe(
      'Cell (10.1000/x.1)',
    );
    expect(
      citation(
        `10.1000/x.1 <person-group><name><surname>A</surname></name>${doi}<name><surname>B</surname></name></person-group>`,
      ),
    ).toBe('10.1000/x.1 A, B');
  });

  it('keeps the space between the text before a link it leaves out and the element after it', () => {
    const citation = (doi: string) =>
      reference(
        `<mixed-citation>Cell. 10.1000/x.1${link('doi', doi)}<comment>Epub 2020.</comment></mixed-citation>`,
      )?.citation;
    expect(citation('10.1000/x.1')).toBe('Cell. 10.1000/x.1 Epub 2020.');
    expect(citation('')).toBe('Cell. 10.1000/x.1 Epub 2020.');
  });

  it('fills a literal prefix the text ends on, without a second label', () => {
    expect(converted('Cell. 2020. doi:', link('doi', '10.1000/x.1'), link('pmid', '11'))).toBe(
      'Cell. 2020. doi: 10.1000/x.1 PMID 11',
    );
    expect(converted('Cell. https://doi.org/10.1000/x.1. doi:', link('doi', '10.1000/x.1'))).toBe(
      'Cell. https://doi.org/10.1000/x.1. doi: 10.1000/x.1',
    );
  });

  it('renders every other <ext-link> as its own text', () => {
    expect(
      converted(
        `Cell. 2020. <ext-link ${XLINK} ext-link-type="uri" xlink:href="https://example.org/a">https://example.org/a</ext-link>`,
        link('google-scholar', 'journal=Cell&amp;pmid=11&amp;doi=10.1000/x.1&amp;'),
        link('uri', 'https://example.org/b'),
        link('doi', ' '),
      ),
    ).toBe('Cell. 2020. https://example.org/a');
    expect(
      reference(
        `<mixed-citation>See <ext-link ${XLINK} ext-link-type="doi" xlink:href="10.1000/x.1">the article</ext-link> and <ext-link ${XLINK} ext-link-type="pmcid" xlink:href="PMC12">its correction</ext-link>.</mixed-citation>`,
      )?.citation,
    ).toBe('See the article and its correction.');
  });

  it('applies to a citation set in prose', () => {
    expect(
      parsePmcArticle(
        jatsArticle(
          articleXml(
            '',
            `<sec><title>S</title><p>See <mixed-citation><named-content>Doman JL. Cell. doi: 10.1000/x.1</named-content>${link('doi', '10.1000/x.1')}${link('pmid', '37657419')}</mixed-citation>, and others.</p></sec>`,
          ),
        ),
      ).sections[0]?.text,
    ).toBe('See Doman JL. Cell. doi: 10.1000/x.1 PMID 37657419, and others.');
  });
});

describe('identifiers only the structured form of a citation carries', () => {
  const id = (type: string, value: string) => `<pub-id pub-id-type="${type}">${value}</pub-id>`;

  /** The citation of a `<ref>` holding a structured form with `structured`, and the mixed form `mixed`. */
  const alternatives = (structured: string, mixed: string) =>
    `<citation-alternatives><element-citation publication-type="journal"><source>J Biol Chem</source>${structured}</element-citation>` +
    `<mixed-citation publication-type="journal">${mixed}</mixed-citation></citation-alternatives>`;

  const citationOf = (ref: string) =>
    parsePmcArticle(
      jatsArticle(
        `<article><back><ref-list><ref id="CR1">${ref}</ref></ref-list></back></article>`,
      ),
    ).references?.[0]?.citation;

  it('follows the mixed form with a DOI it leaves out (PMC11176230 CR15)', () => {
    expect(
      citationOf(
        alternatives(
          id('doi', '10.1016/S0021-9258(18)64389-3') + id('pmid', '13700027'),
          `Fitch CD, Hsu C, Dinning JS (1961) The mechanism of kidney transamidinase reduction in vitamin E-deficient rabbits. J Biol Chem 236:490–492${id('pmid', '13700027')}\n`,
        ),
      ),
    ).toBe(
      'Fitch CD, Hsu C, Dinning JS (1961) The mechanism of kidney transamidinase reduction in vitamin E-deficient rabbits. J Biol Chem 236:490–492 PMID 13700027 DOI 10.1016/S0021-9258(18)64389-3',
    );
  });

  it('adds nothing the mixed form prints as text or tags (PMC11176230 CR4, CR24)', () => {
    expect(
      citationOf(
        alternatives(
          id('doi', '10.1016/s0021-9258(17)30910-9') + id('pmid', '20238607'),
          `J Biol Chem 168:493–510. 10.1016/s0021-9258(17)30910-9${id('pmid', '20238607')}\n`,
        ),
      ),
    ).toBe('J Biol Chem 168:493–510. 10.1016/s0021-9258(17)30910-9 PMID 20238607');
    expect(
      citationOf(
        alternatives(
          id('doi', '10.1081/JDI-120039812') + id('pmid', '15462098'),
          `Ren Fail 26:339–344. 10.1081/JDI-120039812${id('pmid', '15462098')}\n<pub-id pub-id-type="doi" assigning-authority="pmc">10.1081/jdi-120039812</pub-id>`,
        ),
      ),
    ).toBe('Ren Fail 26:339–344. 10.1081/JDI-120039812 PMID 15462098 DOI 10.1081/jdi-120039812');
  });

  it('judges a PMID and PMCID by the type named in front, never by their digits alone', () => {
    const structured = id('pmid', '8912763') + id('pmcid', 'PMC12');
    expect(citationOf(alternatives(structured, 'Chest. 10.1164/ajrccm.154.5.8912763'))).toBe(
      'Chest. 10.1164/ajrccm.154.5.8912763 PMID 8912763 PMCID PMC12',
    );
    expect(citationOf(alternatives(structured, 'Chest. PMID: 8912763; PMCID: PMC12.'))).toBe(
      'Chest. PMID: 8912763; PMCID: PMC12.',
    );
  });

  it('adds only labeled identifiers, each once', () => {
    expect(
      citationOf(
        alternatives(
          id('publisher-id', 'P1') +
            id('pii', 'S00') +
            id('doi', '10.1000/x.1') +
            id('doi', '10.1000/x.1') +
            id('pmid', ''),
          'Cell. 2020.',
        ),
      ),
    ).toBe('Cell. 2020. DOI 10.1000/x.1');
  });

  it('keeps two citations of one <ref> apart, since only <citation-alternatives> says they are the same work', () => {
    expect(
      citationOf(
        `<element-citation><source>Cell</source>${id('doi', '10.1000/other')}</element-citation><mixed-citation>Nature. 2020.</mixed-citation>`,
      ),
    ).toBe('Nature. 2020.');
  });

  it('applies to a citation set in prose', () => {
    expect(
      parsePmcArticle(
        jatsArticle(
          articleXml(
            '',
            `<sec><title>S</title><p>See ${alternatives(id('doi', '10.1000/x.1'), 'Cell. 2020')}, and others.</p></sec>`,
          ),
        ),
      ).sections[0]?.text,
    ).toBe('See Cell. 2020 DOI 10.1000/x.1, and others.');
  });
});

describe('a contributor group whose content-type names the role its members share', () => {
  /** A `<contrib-group>` of `contribs`, its role named on the group. */
  const group = (contentType: string | undefined, contribs: string) =>
    `<contrib-group${contentType === undefined ? '' : ` content-type="${contentType}"`}>${contribs}</contrib-group>`;

  const contrib = (surname: string, type?: string) =>
    `<contrib${type ? ` contrib-type="${type}"` : ''}><name><surname>${surname}</surname></name><aff>${surname} Institute</aff></contrib>`;

  /** Author surnames, and the affiliations, of an article holding `groups`. */
  const read = (...groups: string[]) => {
    const { authors, affiliations } = parsePmcArticle(jatsArticle(articleXml(groups.join(''))));
    return { authors: authors?.map((author) => author.lastName), affiliations };
  };

  it('leaves out the academic editor of a converted copy (PMC10707391)', () => {
    expect(
      parsePmcArticle(
        jatsArticle(
          articleXml(
            '<contrib-group content-type="author"><contrib><name name-style="western"><surname>Rondagh</surname><given-names initials="M">Mathies</given-names></name><xref ref-type="aff" rid="af1-jcm-12-07211">1</xref></contrib></contrib-group>' +
              '<contrib-group content-type="editor"><contrib><name name-style="western"><surname>Klinge</surname><given-names initials="P">Petra</given-names></name><role>Academic Editor</role></contrib></contrib-group>',
          ),
        ),
      ).authors,
    ).toEqual([{ lastName: 'Rondagh', givenNames: 'Mathies' }]);
  });

  it.each([
    'editor',
    'conference-editors',
    'issue-editors',
    'Editors',
    'Academic Editor',
    'reviewer',
    'reviewers',
    'translator',
  ])('leaves an untyped contributor of a "%s" group out of authors and affiliations', (role) => {
    expect(
      read(
        group('author', contrib('Author')),
        group(role, `${contrib('Other')}<aff>Shared Institute</aff>`),
      ),
    ).toEqual({ authors: ['Author'], affiliations: ['Author Institute'] });
  });

  // JATS takes any text here, so a role that names no editor, reviewer, or translator settles nothing.
  it.each([
    undefined,
    '',
    'author',
    'authors',
    'Authors',
    'author-group',
    'corresponding-author',
    'contributors',
    'section',
  ])(
    'keeps an untyped contributor of a group typed %j, and the affiliation the group shares',
    (role) => {
      expect(read(group(role, `${contrib('Author')}<aff>Shared Institute</aff>`))).toEqual({
        authors: ['Author'],
        affiliations: ['Author Institute', 'Shared Institute'],
      });
    },
  );

  it("reads a contributor's own type over the group's", () => {
    expect(
      read(
        group('editor', contrib('Typed author', 'author') + contrib('Untyped')),
        group('author', contrib('Typed editor', 'editor')),
      ),
    ).toEqual({ authors: ['Typed author'], affiliations: ['Typed author Institute'] });
  });
});
