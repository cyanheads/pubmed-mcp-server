/**
 * @fileoverview Tests for the reader of Bookshelf chapters (#382). Every fragment is
 * hand-written: its markup is what Europe PMC's `bookXML` sends, in the BITS 2.0 form or
 * the older book DTD's, and its words are not from any chapter. Cases read what
 * `parseBookChapter` returns, so they cover the JATS walk that reads the rebuilt tree.
 * @module tests/services/ncbi/parsing/book-chapter-parser.test
 */

import { XMLParser } from 'fast-xml-parser';
import { describe, expect, it } from 'vitest';
import { parseBookChapter } from '@/services/ncbi/parsing/book-chapter-parser.js';
import { ORDERED_XML_PARSER_OPTIONS } from '@/services/ncbi/parsing/ordered-xml-parser-options.js';
import type { JatsNodeList } from '@/services/ncbi/parsing/pmc-xml-helpers.js';
import type { ParsedPmcSection } from '@/services/ncbi/types.js';

const parser = new XMLParser(ORDERED_XML_PARSER_OPTIONS);

function read(xml: string) {
  const root = (parser.parse(xml) as JatsNodeList).find(
    (node) => 'book-part-wrapper' in node || 'book-part' in node,
  );
  if (!root) throw new Error('fixture has no book root');
  return parseBookChapter(root);
}

interface Parts {
  back?: string;
  body?: string;
  /** Children of `<book-meta>` past the book's title and publisher. */
  bookMeta?: string;
  /** What sits between `<book-part-meta>` and `<body>`. */
  front?: string;
  /** Children of `<book-part-meta>` past the chapter's title. */
  partMeta?: string;
  title?: string;
}

const BOOK_TITLE =
  '<book-title-group><book-title>Handbook of Tides</book-title></book-title-group>';
const PUBLISHER =
  '<publisher><publisher-name>Harbour Press</publisher-name><publisher-loc>Hull (UK)</publisher-loc></publisher>';

/** A `<book-part>`'s content, in the order both DTDs give it. */
const partContent = ({
  back = '',
  body = '<p>Water rises twice a day.</p>',
  front = '',
  partMeta = '',
  title = '<title>Spring Tides</title>',
}: Parts) =>
  `<book-part-meta><title-group>${title}</title-group>${partMeta}</book-part-meta>${front}<body>${body}</body><back>${back}</back>`;

/** A BITS 2.0 chapter: the book's metadata, then the chapter, inside a wrapper. */
const wrapped = (parts: Parts = {}) =>
  `<book-part-wrapper content-type="chapter"><book-meta>${BOOK_TITLE}${parts.bookMeta ?? ''}${PUBLISHER}</book-meta><book-part book-part-type="chapter">${partContent(parts)}</book-part></book-part-wrapper>`;

/** An older-DTD chapter: a bare `<book-part>` holding the book's metadata as well. */
const bare = (parts: Parts = {}) =>
  `<book-part book-part-type="chapter" id="CDR1"><book-meta>${BOOK_TITLE}${PUBLISHER}${parts.bookMeta ?? ''}</book-meta>${partContent(parts)}</book-part>`;

function chapter(xml: string) {
  const parsed = read(xml);
  if (!parsed) throw new Error('fixture read as a whole book');
  return parsed;
}

/** A section tree as one line per section: its headings joined by ` > `, then its text. */
const outline = (sections: ParsedPmcSection[] = [], above: string[] = []): string[] =>
  sections.flatMap(({ title = '(untitled)', text, subsections }) => {
    const path = [...above, title];
    return [
      `${path.join(' > ')}: ${text.replaceAll('\n\n', ' ¶ ')}`,
      ...outline(subsections, path),
    ];
  });

/** Every section of a chapter, back matter last. */
const outlineOf = (parts: Parts, form = wrapped): string[] => {
  const { backSections, sections } = chapter(form(parts)).article;
  return outline([...sections, ...(backSections ?? [])]);
};

const FIGURE = (n: number) =>
  `<fig id="f${n}" position="float"><label>Figure ${n}.</label><caption><p>Gauge ${n}.</p></caption><graphic xlink:href="gauge${n}"/></fig>`;

// ─── Chapter or whole book ───────────────────────────────────────────────────

describe('a chapter and a whole book', () => {
  const TOC =
    '<toc><toc-entry id="t1"><title>Neap Tides</title><nav-pointer><related-object link-type="booklink"/></nav-pointer></toc-entry></toc>';
  const CONTENTS_BODY =
    '<list list-type="simple"><list-item><p><related-object link-type="booklink">Neap Tides</related-object></p></list-item></list>';

  it('reads a chapter in a wrapper', () => {
    const { article, book } = chapter(wrapped());

    expect(article.title).toBe('Spring Tides');
    expect(article.sections).toEqual([{ text: 'Water rises twice a day.' }]);
    expect(book).toEqual({ title: 'Handbook of Tides', publisher: 'Harbour Press' });
  });

  it('reads the same chapter from the bare root of the older DTD', () => {
    expect(chapter(bare())).toEqual(chapter(wrapped()));
  });

  it('reads a report published as one document, whose wrapper is marked as contents', () => {
    const report = wrapped().replace('content-type="chapter"', 'content-type="toc"');

    expect(report).toContain('<book-part-wrapper content-type="toc">');
    expect(chapter(report).article.sections).toEqual([{ text: 'Water rises twice a day.' }]);
  });

  it.each([
    [
      'a wrapper around a table of contents',
      `<book-part-wrapper content-type="toc"><book-meta>${BOOK_TITLE}${PUBLISHER}</book-meta>${TOC}</book-part-wrapper>`,
    ],
    [
      'a bare root whose body lists the contents',
      `<book-part book-part-type="toc"><book-meta>${BOOK_TITLE}${PUBLISHER}</book-meta><body>${CONTENTS_BODY}</body></book-part>`,
    ],
  ])('returns nothing for a whole book: %s', (_, xml) => {
    expect(read(xml)).toBeUndefined();
  });

  it('returns a chapter that has no body with no sections, not as a whole book', () => {
    const { article } = chapter(wrapped({ body: '' }));

    expect(article.title).toBe('Spring Tides');
    expect(article.sections).toEqual([]);
  });
});

// ─── Text ────────────────────────────────────────────────────────────────────

describe('the text of a chapter', () => {
  it('keeps a sentence whole around inline links to a glossary', () => {
    const link = (id: string, text: string) =>
      `<related-object source-id="tides" document-id="glossary" object-id="${id}" object-type="def-item">${text}</related-object>`;

    expect(
      outlineOf({
        body: `<sec><title>Causes</title><p>The ${link('g1', 'moon')} pulls the ${link('g2', '<italic>near</italic> ocean')}, then lets go.</p></sec>`,
      }),
    ).toEqual(['Causes: The moon pulls the near ocean, then lets go.']);
  });

  it('keeps such a link inline in a list and in a table cell', () => {
    const { article } = chapter(
      wrapped({
        body: '<sec><title>Causes</title><list list-type="bullet"><list-item><p>The <related-object object-id="g1">moon</related-object> itself</p></list-item></list><table-wrap id="t1"><label>Table 1</label><table><tr><td>A <related-object object-id="g1">moon</related-object> day</td></tr></table></table-wrap></sec>',
      }),
    );

    expect(outline(article.sections)).toEqual(['Causes: - The moon itself']);
    expect(article.tables?.map((t) => t.rows)).toEqual([[['A moon day']]]);
  });

  it("leaves a section's keywords out of its text", () => {
    expect(
      outlineOf(
        {
          body: '<sec><sec-meta><kwd-group kwd-group-type="section-type"><kwd>Tide description</kwd></kwd-group><kwd-group><kwd>Gauge description</kwd></kwd-group></sec-meta><title>General Information</title><p>Tides are long waves.</p></sec>',
        },
        bare,
      ),
    ).toEqual(['General Information: Tides are long waves.']);
  });

  it('separates the lines a break instruction sets apart', () => {
    const { article } = chapter(
      wrapped({
        body: '<sec><title>Links</title><table-wrap><label>Table 1</label><table><tr><td><ext-link xlink:href="https://a.example">Tide atlas</ext-link><?break?><ext-link xlink:href="https://b.example">Tide index</ext-link></td></tr></table></table-wrap></sec>',
      }),
    );

    expect(article.tables?.[0]?.rows).toEqual([['Tide atlas\nTide index']]);
  });

  it('titles a subsection by each question and holds its answer in it', () => {
    const wrap = (question: string, answer: string) =>
      `<question-wrap><question><p>\n<bold>${question}</bold>\n</p></question><answer>${answer}</answer></question-wrap>`;

    expect(
      outlineOf({
        body: `<sec><title>Bathing</title><question-wrap-group><question-preamble><p>This sheet is about bathing.</p><p>It is no advice.</p></question-preamble>${wrap(
          'Is a neap tide safe?',
          '<p>Often.</p><p>Ask first.</p>',
        )}${wrap(
          'What about a spring tide?',
          `<p>Less so.</p><sec><title>By month</title><p>March is worst.</p></sec>${wrap('And at night?', '<p>No.</p>')}`,
        )}</question-wrap-group></sec>`,
      }),
    ).toEqual([
      'Bathing: This sheet is about bathing. ¶ It is no advice.',
      'Bathing > Is a neap tide safe?: Often. ¶ Ask first.',
      'Bathing > What about a spring tide?: Less so.',
      'Bathing > What about a spring tide? > By month: March is worst.',
      'Bathing > What about a spring tide? > And at night?: No.',
    ]);
  });

  it('puts the front matter ahead of the body, each part under its own title', () => {
    const part = (title: string, content: string) =>
      `<front-matter-part><book-part-meta><title-group><title>${title}</title></title-group><contrib-group><contrib><string-name>Not a heading</string-name></contrib></contrib-group></book-part-meta><named-book-part-body>${content}</named-book-part-body></front-matter-part>`;

    expect(
      outlineOf({
        front: `<front-matter>${part(
          'Highlights',
          '<list list-type="bullet"><list-item><p>Gauges agree.</p></list-item></list>',
        )}${part(
          'Summary',
          '<sec><title>Findings</title><p>Three.</p><sec><title>Limits</title><p>One.</p></sec></sec>',
        )}</front-matter>`,
        body: '<sec><title>Introduction</title><p>Start here.</p></sec>',
      }),
    ).toEqual([
      'Highlights: - Gauges agree.',
      'Summary: ',
      'Summary > Findings: Three.',
      'Summary > Findings > Limits: One.',
      'Introduction: Start here.',
    ]);
  });

  it('returns the statements only its metadata holds, and none of its book’s (#380)', () => {
    const disclosure = (name: string) =>
      `<fn fn-type="COI-statement"><p><bold>Disclosure: </bold>${name} declares no ties to ferry operators.</p></fn>`;
    const parts: Parts = {
      partMeta: `<author-notes>${disclosure('Ann Shaw')}${disclosure('Ben Cole')}<fn><p>Medical Editor: Liz Reed, MA</p></fn></author-notes><funding-group><funding-statement>The Harbour Trust paid for this chapter.</funding-statement></funding-group>`,
      bookMeta: `<author-notes>${disclosure('Cy Dunn')}</author-notes>`,
    };

    for (const form of [wrapped, bare])
      expect(outlineOf(parts, form)).toEqual([
        '(untitled): Water rises twice a day.',
        'Disclosure: Ann Shaw declares no ties to ferry operators. ¶ Ben Cole declares no ties to ferry operators.',
        'Funding Statement: The Harbour Trust paid for this chapter.',
      ]);
  });
});

// ─── References ──────────────────────────────────────────────────────────────

describe('the references of a chapter', () => {
  it('reads a citation as the older DTD names it', () => {
    const { article } = chapter(
      bare({
        body: '<sec><title>Causes</title><p>See [1].</p><sec><title>Current Data</title><ref-list><title>References</title><ref id="r1"><citation citation-type="journal">Pool A: Long waves. J Tides 8 (1): 3-7, 1999.<pub-id pub-id-type="pmid">10468306</pub-id></citation></ref></ref-list></sec></sec>',
      }),
    );

    expect(article.references).toEqual([
      expect.objectContaining({
        id: 'r1',
        citation: expect.stringMatching(/^Pool A: Long waves\. J Tides 8 \(1\): 3-7, 1999\./),
      }),
    ]);
  });

  it('returns what a reference list says besides its references, as a section', () => {
    const { article } = chapter(
      wrapped({
        back: '<ref-list><title>Sources</title><p>The gauges are described elsewhere.</p><ref id="r1"><label>1.</label><mixed-citation>Pool A. Gauges.</mixed-citation></ref><ref-list><title>Further reading</title><p>Start with the atlas.</p><ref id="r2"><mixed-citation>Lee B. Atlas.</mixed-citation></ref></ref-list></ref-list>',
      }),
    );

    expect(outline(article.backSections)).toEqual([
      'Sources: The gauges are described elsewhere.',
      'Further reading: Start with the atlas.',
    ]);
    expect(article.references?.map((ref) => ref.id)).toEqual(['r1', 'r2']);
  });

  it('adds no section for a list of references alone', () => {
    const { article } = chapter(
      wrapped({
        back: '<ref-list><label>5</label><title>Sources</title><ref id="r1"><mixed-citation>Pool A. Gauges.</mixed-citation></ref></ref-list>',
      }),
    );

    expect(article.backSections).toBeUndefined();
    expect(article.references).toHaveLength(1);
  });
});

// ─── Figures and tables ──────────────────────────────────────────────────────

describe('the figures and tables of a chapter', () => {
  it.each([
    [
      'in the back matter',
      { back: `<floats-group>${FIGURE(1)}${FIGURE(2)}</floats-group>` },
      wrapped,
    ],
    [
      'in the untitled last section an older deposit gives them',
      {
        body: `<sec><title>Causes</title><p>See Figure 1.</p></sec><sec sec-type="figs-and-tables"><title/>${FIGURE(1)}${FIGURE(2)}</sec>`,
      },
      bare,
    ],
  ])('returns floats %s, with no section made of their markers', (_, parts, form) => {
    const body = '<sec><title>Causes</title><p>See Figure 1.</p></sec>';
    const { article } = chapter(form({ body, ...parts }));

    expect(outline([...article.sections, ...(article.backSections ?? [])])).toEqual([
      'Causes: See Figure 1.',
    ]);
    expect(article.assets?.map(({ id, label, sectionTitle }) => [id, label, sectionTitle])).toEqual(
      [
        ['f1', 'Figure 1', undefined],
        ['f2', 'Figure 2', undefined],
      ],
    );
  });

  it('returns floats beside the back matter, and floats that are tables', () => {
    const { article } = chapter(
      wrapped().replace(
        '</book-part>',
        `<floats-group>${FIGURE(1)}<table-wrap id="t1"><label>Table 1</label><table><tr><td>4.2</td></tr></table></table-wrap></floats-group></book-part>`,
      ),
    );

    expect(article.assets?.map((asset) => asset.id)).toEqual(['f1']);
    expect(article.tables?.map(({ id, rows }) => [id, rows])).toEqual([['t1', [['4.2']]]]);
    expect(article.sections).toEqual([{ text: 'Water rises twice a day.' }]);
  });

  it('keeps a section of figures that has a title, or text of its own', () => {
    const figures = (inner: string) => `<sec sec-type="figs-and-tables">${inner}${FIGURE(1)}</sec>`;

    expect(outlineOf({ body: figures('<title>Charts</title>') })).toEqual([
      'Charts: [Figure: Figure 1]',
    ]);
    expect(outlineOf({ body: figures('<title/><p>All gauges read high.</p>') })).toEqual([
      '(untitled): All gauges read high. ¶ [Figure: Figure 1]',
    ]);
  });

  it('returns the data table a figure offers beside its image, under the figure’s name', () => {
    const { article } = chapter(
      wrapped({
        body: '<sec><title>Results</title><fig id="f1"><label>Figure 1</label><caption><title>High water by port</title></caption><alternatives><graphic xlink:href="ports"/><table><thead><tr><th>Port</th><th>Metres</th></tr></thead><tbody><tr><td>Hull</td><td>7.4</td></tr></tbody></table></alternatives></fig></sec>',
      }),
    );

    expect(article.assets).toEqual([
      expect.objectContaining({ id: 'f1', label: 'Figure 1', href: 'ports' }),
    ]);
    expect(article.tables).toEqual([
      expect.objectContaining({
        id: 'f1',
        label: 'Figure 1',
        caption: 'High water by port',
        rows: [
          ['Port', 'Metres'],
          ['Hull', '7.4'],
        ],
        sectionTitle: 'Results',
      }),
    ]);
  });

  it('adds no table for a figure whose alternatives are images', () => {
    const { article } = chapter(
      wrapped({
        body: '<fig id="f1"><label>Figure 1</label><alternatives><graphic xlink:href="big"/><graphic xlink:href="small"/></alternatives></fig>',
      }),
    );

    expect(article.assets).toHaveLength(1);
    expect(article.tables).toBeUndefined();
  });
});

// ─── Titles ──────────────────────────────────────────────────────────────────

describe('the titles of a chapter and its book', () => {
  it.each([
    [
      'one subtitle',
      '<title>Spring Tides</title><subtitle>Patient Version</subtitle>',
      'Spring Tides: Patient Version',
    ],
    [
      'several subtitles',
      '<title>Tidal Gauge (Marlow)</title><subtitle>Area: Harbours</subtitle><subtitle>Review Report</subtitle>',
      'Tidal Gauge (Marlow): Area: Harbours: Review Report',
    ],
    ['an empty subtitle', '<title>Spring Tides</title><subtitle/>', 'Spring Tides'],
    ['a label', '<label>16</label><title>Spring Tides</title>', 'Spring Tides'],
    [
      'the book’s and the part’s titles ahead of the chapter’s own',
      '<title content-type="book">Handbook of Tides</title><subtitle content-type="part"><related-object id="pt3">Coasts</related-object></subtitle><title>Spring Tides</title>',
      'Spring Tides',
    ],
  ])('reads a title with %s', (_, title, expected) => {
    expect(chapter(wrapped({ title })).article.title).toBe(expected);
  });

  it('joins the book’s subtitle to its title', () => {
    const xml = wrapped().replace(
      '</book-title>',
      '</book-title><subtitle>Third Edition (Volume 3)</subtitle><alt-title>Tides</alt-title>',
    );

    expect(chapter(xml).book.title).toBe('Handbook of Tides: Third Edition (Volume 3)');
  });

  it('leaves out the book fields a deposit does not state', () => {
    const xml = wrapped().replace(BOOK_TITLE, '').replace(PUBLISHER, '');

    expect(chapter(xml).book).toEqual({});
  });
});

// ─── Contributors ────────────────────────────────────────────────────────────

describe('the authors of a chapter', () => {
  const contrib = (type: string, surname: string, rest = '') =>
    `<contrib contrib-type="${type}"><name><surname>${surname}</surname><given-names>A</given-names></name>${rest}</contrib>`;
  const xref = (id: string) => `<xref ref-type="aff" rid="${id}"/>`;
  const aff = (id: string, name: string) => `<aff id="${id}">${name}</aff>`;
  const creditsOf = (parts: Parts) => {
    const { affiliations, authors } = chapter(wrapped(parts)).article;
    return { affiliations, authors: authors?.map((a) => a.lastName ?? a.collectiveName) };
  };
  const BOOK_CREDITS = `<contrib-group>${contrib('editor', 'Marsh', xref('b1'))}${contrib('author', 'Quay', xref('b2'))}</contrib-group>${aff('b1', 'Marsh College')}${aff('b2', 'Quay Institute')}`;

  it('are its own, not its book’s, with their affiliations', () => {
    expect(
      creditsOf({
        partMeta: `<contrib-group>${contrib('author', 'Pool', xref('a1'))}</contrib-group><contrib-group>${contrib('author', 'Lee', '<aff>Lee Laboratory</aff>')}</contrib-group>${aff('a1', 'Pool University')}`,
        bookMeta: BOOK_CREDITS,
      }),
    ).toEqual({
      authors: ['Pool', 'Lee'],
      affiliations: expect.arrayContaining(['Pool University', 'Lee Laboratory']),
    });
  });

  it('are the contributors its book credits as authors when it names none', () => {
    expect(creditsOf({ bookMeta: BOOK_CREDITS })).toEqual({
      authors: ['Quay'],
      affiliations: ['Quay Institute'],
    });
  });

  it('are never the book’s editors', () => {
    expect(
      creditsOf({
        bookMeta: `<contrib-group>${contrib('editor', 'Marsh', xref('b1'))}</contrib-group>${aff('b1', 'Marsh College')}`,
      }),
    ).toEqual({ authors: undefined, affiliations: undefined });
  });

  it('sets touching parts of an address apart, and leaves punctuated ones alone', () => {
    const affiliationOf = (inner: string) =>
      creditsOf({
        partMeta: `<contrib-group>${contrib('author', 'Pool')}</contrib-group><aff>${inner}</aff>`,
      }).affiliations;

    expect(
      affiliationOf(
        '<institution-wrap><institution>Tidal Institute</institution></institution-wrap><addr-line>Bonn</addr-line><country>Germany</country>',
      ),
    ).toEqual(['Tidal Institute, Bonn, Germany']);
    expect(
      affiliationOf('<institution>Tidal Institute</institution>, <country>Germany</country>'),
    ).toEqual(['Tidal Institute, Germany']);
  });
});

// ─── License, abstract, keywords, DOI ────────────────────────────────────────

describe('what describes a chapter, and what describes its book', () => {
  const license = (text: string, tag = 'license-p') =>
    `<permissions><copyright-statement>© Harbour Press</copyright-statement><license xlink:href="https://license.example/${text}"><${tag}>${text}</${tag}></license></permissions>`;
  const COPYRIGHT_ONLY =
    '<permissions><copyright-statement>© Harbour Press</copyright-statement></permissions>';
  const licensesOf = (parts: Parts, form = wrapped) => chapter(form(parts)).article.licenses;
  const stated = (text: string) => [{ text, urls: [`https://license.example/${text}`] }];

  it.each([
    ['the chapter’s', { partMeta: license('ours'), bookMeta: license('theirs') }, stated('ours')],
    ['the chapter’s alone', { partMeta: license('ours') }, stated('ours')],
    [
      'the book’s for a chapter that states none',
      { bookMeta: license('theirs') },
      stated('theirs'),
    ],
    [
      'the book’s for a chapter that states a copyright alone',
      { partMeta: COPYRIGHT_ONLY, bookMeta: license('theirs') },
      stated('theirs'),
    ],
    [
      'none when neither states one',
      { partMeta: COPYRIGHT_ONLY, bookMeta: COPYRIGHT_ONLY },
      undefined,
    ],
  ])('takes the license: %s', (_, parts, expected) => {
    expect(licensesOf(parts)).toEqual(expected);
  });

  it('reads a license paragraph as the older DTD writes it', () => {
    expect(licensesOf({ bookMeta: license('theirs', 'p') }, bare)).toEqual(stated('theirs'));
  });

  const abstract = (text: string) => `<abstract><p>${text}</p></abstract>`;
  /** The mark of a report published as one document, which is its own book. */
  const singleDocument = (parts: Parts) =>
    wrapped(parts).replace('<book-part ', '<?single-document-source?><book-part ');

  it.each([
    ['its own', wrapped({ partMeta: abstract('Ours.'), bookMeta: abstract('Theirs.') }), 'Ours.'],
    [
      'its own in a single document',
      singleDocument({ partMeta: abstract('Ours.'), bookMeta: abstract('Theirs.') }),
      'Ours.',
    ],
    [
      'the book’s in a single document',
      singleDocument({ bookMeta: abstract('Theirs.') }),
      'Theirs.',
    ],
    [
      'none when only its series has one',
      wrapped({ bookMeta: abstract('About the series.') }),
      undefined,
    ],
  ])('takes the abstract: %s', (_, xml, expected) => {
    expect(chapter(xml).article.abstract).toBe(expected);
  });

  it('lists each keyword once, and none of the book’s', () => {
    const { article } = chapter(
      bare({
        partMeta:
          '<kwd-group kwd-group-type="topics"><kwd>spring tide</kwd></kwd-group><kwd-group kwd-group-type="search"><kwd>spring tide</kwd><kwd>syzygy</kwd></kwd-group>',
        bookMeta: '<kwd-group><kwd>oceans</kwd></kwd-group>',
      }),
    );

    expect(article.keywords).toEqual(['spring tide', 'syzygy']);
    expect(chapter(bare()).article).not.toHaveProperty('keywords');
  });

  it('takes the DOI of the chapter, never the DOI of the book', () => {
    const bookMeta = '<book-id book-id-type="doi">10.1000/book</book-id>';

    expect(
      chapter(
        wrapped({
          bookMeta,
          partMeta:
            '<book-part-id book-part-id-type="pmcid">ch16</book-part-id><book-part-id book-part-id-type="doi">10.1000/book_ch16</book-part-id>',
        }),
      ).article.doi,
    ).toBe('10.1000/book_ch16');
    expect(chapter(wrapped({ bookMeta })).article).not.toHaveProperty('doi');
  });
});

// ─── Dates ───────────────────────────────────────────────────────────────────

describe('the dates of a chapter', () => {
  /** `2015-7-10` as date parts, in the order deposits write them. */
  const parts = (date: string) => {
    const [year, month, day] = date.split('-');
    return `${day ? `<day>${day}</day>` : ''}${month ? `<month>${month}</month>` : ''}<year>${year}</year>`;
  };
  const pubDate = (date: string, type = 'date-type="pub"') =>
    `<pub-date ${type}>${parts(date)}</pub-date>`;
  const history = (dates: Record<string, string>, tag = 'pub-history') =>
    `<${tag}>${Object.entries(dates)
      .map(([type, date]) => `<date date-type="${type}">${parts(date)}</date>`)
      .join('')}</${tag}>`;
  const BOOK_DATE = pubDate('2001-02-03');

  it.each<[string, Parts, { published?: string; textDate?: string; updated?: string }]>([
    [
      'its own publication date before the day it was created',
      { partMeta: pubDate('2015-7-10') + history({ created: '2014-1-1' }), bookMeta: BOOK_DATE },
      { published: '2015-7-10', textDate: '2015-07-10' },
    ],
    [
      'the day it was created before its book’s date',
      { partMeta: history({ created: '1998-9-4' }), bookMeta: BOOK_DATE },
      { published: '1998-9-4', textDate: '1998-09-04' },
    ],
    [
      'its book’s date when it states none',
      { bookMeta: BOOK_DATE },
      { published: '2001-02-03', textDate: '2001-02-03' },
    ],
    [
      'no publication date, not its book’s, when it states an update alone',
      { partMeta: history({ updated: '2025-2-26' }), bookMeta: BOOK_DATE },
      { updated: '2025-02-26', textDate: '2025-02-26' },
    ],
    [
      'an update later than a revision',
      { partMeta: history({ created: '2002-8-13', updated: '2017-8-3', revised: '2008-1-9' }) },
      { published: '2002-8-13', updated: '2017-08-03', textDate: '2017-08-03' },
    ],
    [
      'a revision later than an update, across an unpadded month',
      { partMeta: history({ updated: '2025-9-30', revised: '2025-10-2' }) },
      { updated: '2025-10-02', textDate: '2025-10-02' },
    ],
    [
      'a revision deposited under the name an article gives its history',
      { partMeta: history({ revised: '2019-5-6' }, 'history') },
      { updated: '2019-05-06', textDate: '2019-05-06' },
    ],
    [
      'a publication date later than its last revision, as the date of its text',
      { partMeta: pubDate('2022-9-15') + history({ revised: '2021-1-1' }) },
      { published: '2022-9-15', updated: '2021-01-01', textDate: '2022-09-15' },
    ],
    [
      'a date to the month',
      { partMeta: pubDate('2022-02') },
      { published: '2022-02', textDate: '2022-02' },
    ],
    ['a date to the year', { partMeta: pubDate('2012') }, { published: '2012', textDate: '2012' }],
    [
      'only the year of a date whose month is a word',
      { partMeta: pubDate('2012-Spring') },
      { published: '2012-Spring', textDate: '2012' },
    ],
    [
      'nothing from the years its book has run',
      { bookMeta: pubDate('2002', 'date-type="pubr"') },
      {},
    ],
    [
      'nothing from the years its book has run, in the older DTD',
      { bookMeta: pubDate('2002', 'pub-type="epubr"') },
      {},
    ],
    ['nothing from a review or acceptance', { partMeta: history({ accepted: '2017-2-1' }) }, {}],
    ['nothing when neither states one', {}, {}],
  ])('are %s', (_, xmlParts, expected) => {
    const { article, book, textDate } = chapter(wrapped(xmlParts));
    const { year, month, day } = article.publicationDate ?? {};

    expect({
      published: [year, month, day].filter(Boolean).join('-') || undefined,
      updated: book.lastUpdated,
      textDate,
    }).toEqual({
      published: expected.published,
      updated: expected.updated,
      textDate: expected.textDate,
    });
  });
});
