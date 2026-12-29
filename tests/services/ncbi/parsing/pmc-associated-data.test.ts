/**
 * @fileoverview Tests for the pass that returns a converted Europe PMC copy's
 * "Associated Data" content once (#360). Cases read what `parsePmcArticle`
 * returns, so they cover the section, reference, table, and asset readers that
 * each walk the article on their own.
 * @module tests/services/ncbi/parsing/pmc-associated-data.test
 */

import { XMLParser } from 'fast-xml-parser';
import { describe, expect, it } from 'vitest';
import { ORDERED_XML_PARSER_OPTIONS } from '@/services/ncbi/parsing/ordered-xml-parser-options.js';
import { parsePmcArticle } from '@/services/ncbi/parsing/pmc-article-parser.js';
import { withoutRepeatedAssociatedData } from '@/services/ncbi/parsing/pmc-associated-data.js';
import {
  attrOf,
  findAll,
  findAllDescendants,
  findOne,
  type JatsNode,
  textContent,
} from '@/services/ncbi/parsing/pmc-xml-helpers.js';
import type { ParsedPmcSection } from '@/services/ncbi/types.js';
import { cpuMsPerCall } from '../../../_helpers.js';
import {
  ALL_KINDS_XML,
  FILELESS_SUPPLEMENTS_XML,
  REVIEW_FILES_XML,
  SUB_ARTICLE_XML,
  UNTITLED_FILE_XML,
  UNTITLED_STATEMENT_XML,
} from './_associated-data-fixtures.js';

const parser = new XMLParser(ORDERED_XML_PARSER_OPTIONS);

function articleNode(xml: string): JatsNode {
  const node = findOne(parser.parse(xml) as JatsNode[], 'article');
  if (!node) throw new Error('fixture has no <article>');
  return node;
}

const parse = (xml: string) => parsePmcArticle(articleNode(xml));

/** A section tree as one line per section: its headings joined by ` > `, then its text. */
const outline = (sections: ParsedPmcSection[] = [], above: string[] = []): string[] =>
  sections.flatMap(({ title = '(untitled)', text, subsections }) => {
    const path = [...above, title];
    return [
      ...(text ? [`${path.join(' > ')}: ${text.replaceAll('\n\n', ' ¶ ')}`] : []),
      ...outline(subsections, path),
    ];
  });

/** Every section of the article, back matter last. */
const outlineOf = (xml: string): string[] => {
  const { backSections, sections } = parse(xml);
  return outline([...sections, ...(backSections ?? [])]);
};

/** Each asset as its id, its file, and the heading it sits under. */
const assetsOf = (xml: string) =>
  (parse(xml).assets ?? []).map(({ href, id, sectionTitle }) => [id, href, sectionTitle]);

const refsOf = (xml: string) =>
  (parse(xml).references ?? []).map(({ citation, id }) => [id, citation]);

describe('converted copies, as Europe PMC served them (#360)', () => {
  it('returns a statement, a file, and a reference once, each from its original (PMC11176230)', () => {
    expect(outlineOf(ALL_KINDS_XML)).toEqual([
      'Introduction: Opening.',
      'Data availability: Data described in the manuscript, code book, and analytic code will be made available upon request of the editor.',
      'Electronic supplementary material: Below is the link to the electronic supplementary material. ¶ [Supplementary]',
    ]);
    expect(assetsOf(ALL_KINDS_XML)).toEqual([
      ['MOESM1', '726_2024_3401_MOESM1_ESM.docx', 'Electronic supplementary material'],
    ]);
    expect(refsOf(ALL_KINDS_XML).map(([id]) => id)).toEqual(['CR25', 'CR29']);
  });

  it('keeps the dataset reference that only a <sub-article> container lists (PMC13446904)', () => {
    expect(assetsOf(SUB_ARTICLE_XML)).toEqual([
      ['mdar', 'elife-103224-mdarchecklist1.docx', 'Additional files'],
    ]);
    const references = refsOf(SUB_ARTICLE_XML);
    expect(references.map(([id]) => id)).toEqual(['bib68', '_dbx_ref_dataset1']);
    expect(references[1]?.[1]).toContain(
      'Dryad Digital Repository. DOI 10.5061/dryad.vdncjszbc PMCID PMC13446904 PMID 42559936',
    );
  });

  it('keeps the titled copy of a statement deposited under no heading (PMC13613912)', () => {
    expect(outlineOf(UNTITLED_STATEMENT_XML)).toEqual([
      'Introduction: Opening.',
      'Associated Data > Data Availability Statement: The data that has been used is confidential.',
    ]);
  });

  it('keeps the titled copy of a file deposited under no heading (PMC13581315)', () => {
    expect(outlineOf(UNTITLED_FILE_XML)).toEqual([
      'Introduction: Opening.',
      'Associated Data > Supplementary Materials: [Supplementary: Figure S1]',
    ]);
    expect(assetsOf(UNTITLED_FILE_XML)).toEqual([
      ['db_ds_supplementary-material1_reqid_', 'SMJ-67-487_Suppl1.tif', 'Supplementary Materials'],
    ]);
  });

  it('keeps files attached to author comments where they are (PMC13614604)', () => {
    expect(assetsOf(REVIEW_FILES_XML)).toEqual([
      ['pone.0358858.s002', 'pone.0358858.s002.docx', undefined],
      ['pone.0358858.s003', 'pone.0358858.s003.docx', undefined],
    ]);
  });

  it('compares a supplement that names no file by its text (PMC13741332)', () => {
    const { assets = [], sections } = parse(FILELESS_SUPPLEMENTS_XML);
    expect(sections.map(({ title }) => title)).toEqual(['Introduction', 'Supplementary Material']);
    expect(assets.map(({ caption, href, id }) => [id, href ?? caption])).toEqual([
      ['supplementary-material1', 'e-82-01300-sup1.cif'],
      ['supplementary-material2', 'e-82-01300-Isup2.hkl'],
      ['supplementary-material3', 'e-82-01300-Isup3.cml'],
      ['supplementary-material4', 'CCDC reference: 2594032'],
      [
        'supplementary-material5',
        'Additional supporting information: crystallographic information; 3D view; checkCIF report',
      ],
    ]);
  });
});

describe('what counts as a repeat (#360)', () => {
  const titled = (title: string, content: string) => `<sec><title>${title}</title>${content}</sec>`;
  const supplement = (id: string, file: string, caption = '') =>
    `<supplementary-material id="${id}">${caption && `<caption><p>${caption}</p></caption>`}<media xlink:href="${file}"/></supplementary-material>`;
  const reference = (id: string, citation: string) =>
    `<ref id="${id}"><mixed-citation>${citation}</mixed-citation></ref>`;

  const secContainer = (content: string) =>
    `<sec id="_ad93_" sec-type="associated-data"><title>Associated Data</title>${content}</sec>`;
  const subArticleContainer = (content: string) =>
    `<sub-article id="_ad93_" article-type="associated-data"><front><article-meta><title-group><article-title>Associated Data</article-title></title-group></article-meta></front><body>${content}</body></sub-article>`;
  const statement = (content: string) => titled('Data Availability Statement', content);

  const article = ({ meta = '', front = '', body = '', after = '' }) =>
    `<article><front><article-meta><article-id pub-id-type="pmcid">PMC1</article-id>${meta}</article-meta>${front}</front><body>${titled('Introduction', '<p>Opening.</p>')}${body}</body>${after}</article>`;
  /** An article whose body closes with a `<sec>` container holding `content`. */
  const copy = (body: string, content: string) => article({ body: body + secContainer(content) });

  const STATEMENT = 'Data are held by the authors.';
  const KEPT_COPY = `Associated Data > Data Availability Statement: ${STATEMENT}`;

  /** For calls made on the pass alone, where the article parser supplies its own. */
  const readers = {
    citation: (ref: JatsNode) => textContent(findOne(ref, 'mixed-citation')),
    files: (block: JatsNode) =>
      findAll(block, 'media').flatMap((media) => attrOf(media, 'xlink:href') ?? []),
  };

  it('keeps a paragraph the container alone holds, under its heading, and drops the one beside it', () => {
    expect(
      outlineOf(
        copy(
          titled('Data availability', `<p>${STATEMENT}</p>`),
          statement(`<p>${STATEMENT}</p><p>Code is on Zenodo.</p>`),
        ),
      ),
    ).toEqual([
      'Introduction: Opening.',
      `Data availability: ${STATEMENT}`,
      'Associated Data > Data Availability Statement: Code is on Zenodo.',
    ]);
  });

  it.each([
    ['more than', `${STATEMENT} Requests need approval.`],
    ['less than', 'Data are held.'],
  ])('returns both statements when the container holds %s the original', (_label, text) => {
    expect(
      outlineOf(
        copy(titled('Data availability', `<p>${STATEMENT}</p>`), statement(`<p>${text}</p>`)),
      ),
    ).toEqual([
      'Introduction: Opening.',
      `Data availability: ${STATEMENT}`,
      `Associated Data > Data Availability Statement: ${text}`,
    ]);
  });

  it.each([
    ['whitespace', '\n  Smith&#xa0;&amp;\n Lee’s data are at https://x.org/1 .\n'],
    ['entities', 'Smith &#38; Lee&#8217;s data are at https://x.org/1 .'],
    [
      'inline markup',
      '<bold>Smith</bold> &amp; Lee’s <italic>data</italic> are at <ext-link xlink:href="https://x.org/1">https://x.org/1</ext-link> .',
    ],
  ])('reads two copies that differ in %s as one', (_label, text) => {
    expect(
      outlineOf(
        copy(
          titled('Data availability', '<p>Smith &amp; Lee’s data are at https://x.org/1 .</p>'),
          statement(`<p>${text}</p>`),
        ),
      ),
    ).toEqual([
      'Introduction: Opening.',
      'Data availability: Smith & Lee’s data are at https://x.org/1 .',
    ]);
  });

  it.each([
    ['an author note', { meta: `<author-notes><fn><p>${STATEMENT}</p></fn></author-notes>` }],
    ['the abstract', { meta: `<abstract><p>${STATEMENT}</p></abstract>` }],
    [
      'a sub-article',
      {
        after: `<sub-article article-type="reply"><body>${titled('Data', `<p>${STATEMENT}</p>`)}</body></sub-article>`,
      },
    ],
    [
      'a figure caption',
      {
        body: titled('Results', `<fig id="F1"><caption><p>${STATEMENT}</p></caption></fig>`),
      },
    ],
    [
      'a reference list',
      { body: titled('References', `<ref-list><p>${STATEMENT}</p></ref-list>`) },
    ],
  ])(
    'keeps a statement whose only other copy is in %s, which no section returns',
    (_label, parts) => {
      const xml = article({
        ...parts,
        body: `${'body' in parts ? parts.body : ''}${secContainer(statement(`<p>${STATEMENT}</p>`))}`,
      });
      expect(outlineOf(xml)).toContain(KEPT_COPY);
      const node = articleNode(xml);
      expect(withoutRepeatedAssociatedData(node, readers)).toBe(node);
    },
  );

  it.each([
    ['front notes', { front: `<notes><title>Data</title><p>${STATEMENT}</p></notes>` }],
    [
      'back matter',
      { after: `<back><notes><title>Data</title><p>${STATEMENT}</p></notes></back>` },
    ],
  ])('drops a statement %s already return', (_label, parts) => {
    expect(
      outlineOf(article({ ...parts, body: secContainer(statement(`<p>${STATEMENT}</p>`)) })),
    ).toEqual(['Introduction: Opening.', `Data: ${STATEMENT}`]);
  });

  it.each([
    ['in no section', `<p>${STATEMENT}</p>`],
    ['in an untitled section', `<sec><p>${STATEMENT}</p></sec>`],
    ['in a section whose title is empty', `<sec><title/><p>${STATEMENT}</p></sec>`],
    ['in an untitled part of a titled section', titled('Notes', `<sec><p>${STATEMENT}</p></sec>`)],
  ])('moves an original %s to the titled copy', (_label, body) => {
    expect(outlineOf(copy(body, statement(`<p>${STATEMENT}</p>`)))).toEqual([
      'Introduction: Opening.',
      KEPT_COPY,
    ]);
  });

  it('leaves every original in place when one of them has a heading', () => {
    expect(
      outlineOf(
        copy(
          `<sec><p>Not applicable.</p></sec>${titled('Ethics approval', '<p>Not applicable.</p>')}`,
          statement('<p>Not applicable.</p>'),
        ),
      ),
    ).toEqual([
      'Introduction: Opening.',
      '(untitled): Not applicable.',
      'Ethics approval: Not applicable.',
    ]);
  });

  it('returns two untitled supplements that share a file once each', () => {
    const xml = copy(
      `<sec>${supplement('S1', 'all.zip', 'Table S1')}${supplement('S2', 'all.zip', 'Table S2')}</sec>`,
      titled(
        'Supplementary Materials',
        supplement('c1', 'all.zip', 'Table S1') + supplement('c2', 'all.zip', 'Table S2'),
      ),
    );
    expect(assetsOf(xml)).toEqual([
      ['c1', 'all.zip', 'Supplementary Materials'],
      ['c2', 'all.zip', 'Supplementary Materials'],
    ]);
  });

  it('returns a file the container lists beside one the article holds (PMC3777111)', () => {
    // As served 2026-12-28: the converter left the item its first file and put both in the container.
    const caption = '<caption><title>Supplementary Data</title></caption>';
    const [page, archive] = ['supp_29_19_2387__index.html', 'supp_btt419_suppl_data.zip'].map(
      (file) => `<media xlink:href="${file}"/>`,
    );
    const xml = copy(
      titled(
        'Supplementary Material',
        `<supplementary-material id="PMC_1">${caption}${page}</supplementary-material>`,
      ),
      titled(
        'Supplementary Materials',
        `<supplementary-material id="c1">${caption}${page}${archive}</supplementary-material>`,
      ),
    );
    expect(assetsOf(xml)).toEqual([
      ['PMC_1', 'supp_29_19_2387__index.html', 'Supplementary Material'],
      ['c1', 'supp_btt419_suppl_data.zip', 'Supplementary Materials'],
    ]);
  });

  it('keeps references that repeat one another outside the container (PMC13878389)', () => {
    const xml = copy(
      titled(
        'References',
        `<ref-list>${reference('B1', 'Alpha A. 2020.')}${reference('B2', 'Alpha A. 2020.')}${reference('B3', 'Beta B. 2021.')}</ref-list>`,
      ),
      titled('Data Citations', `<ref-list>${reference('_dbx_1', 'Alpha A. 2020.')}</ref-list>`),
    );
    expect(refsOf(xml)).toEqual([
      ['B1', 'Alpha A. 2020.'],
      ['B2', 'Alpha A. 2020.'],
      ['B3', 'Beta B. 2021.'],
    ]);
  });

  it('keeps the reference the text cites when its list has no heading', () => {
    const xml = copy(
      `<sec><ref-list>${reference('B1', 'Alpha A. 2020.')}${reference('B2', 'Beta B. 2021.')}</ref-list></sec>`,
      titled('Data Citations', `<ref-list>${reference('_dbx_1', 'Alpha A. 2020.')}</ref-list>`),
    );
    expect(refsOf(xml).map(([id]) => id)).toEqual(['B1', 'B2']);
  });

  it('keeps a reference the container alone lists, with no empty section for it', () => {
    const xml = copy(
      titled('References', `<ref-list>${reference('B1', 'Alpha A. 2020.')}</ref-list>`),
      titled('Data Citations', `<ref-list>${reference('_dbx_1', 'Dataset. Dryad.')}</ref-list>`),
    );
    expect(refsOf(xml).map(([id]) => id)).toEqual(['B1', '_dbx_1']);
    expect(outlineOf(xml)).toEqual(['Introduction: Opening.']);
  });

  it('keeps the caption of a file the container alone lists, though a paragraph says the same', () => {
    const xml = copy(
      titled('Methods', '<p>Survey form.</p>'),
      titled('Supplementary Materials', supplement('c1', 'form.pdf', 'Survey form.')),
    );
    expect(parse(xml).assets).toEqual([
      {
        assetType: 'supplementary-material',
        id: 'c1',
        caption: 'Survey form.',
        enclosing: expect.any(Array),
        sectionTitle: 'Supplementary Materials',
        href: 'form.pdf',
      },
    ]);
  });

  it('keeps a paragraph that reads the same but holds another file', () => {
    const xml = copy(
      titled('Data', `<p>Raw data. ${supplement('S1', 'a.csv')}</p>`),
      statement(`<p>Raw data. ${supplement('c1', 'b.csv')}</p>`),
    );
    expect(assetsOf(xml)).toEqual([
      ['S1', 'a.csv', 'Data'],
      ['c1', 'b.csv', 'Data Availability Statement'],
    ]);
    expect(outlineOf(copy(titled('Data', '<p/>'), statement('<p/><p>Text.</p>')))).toEqual([
      'Introduction: Opening.',
      'Associated Data > Data Availability Statement: Text.',
    ]);
  });

  it('drops the copy of an empty supplement, and the section it leaves empty (PMC13159162)', () => {
    // As served 2026-12-22, `<media>` attributes aside: Wiley deposits an empty element for the group.
    const xml = copy(
      titled(
        'Supporting information',
        `<supplementary-material id="advs74574-supinfo-0001" position="float"/>${supplement('advs74574-supitem-0001', 'ADVS-13-e23702-s001.docx', '<bold>Supporting File</bold>: advs74574‐sup‐0001‐SuppMat.docx.')}`,
      ),
      titled(
        'Supplementary Materials',
        `<supplementary-material id="db_ds_supplementary-material1_reqid_" position="float"/>${supplement('db_ds_supplementary-material2_reqid_', 'ADVS-13-e23702-s001.docx', '<bold>Supporting File</bold>: advs74574‐sup‐0001‐SuppMat.docx.')}`,
      ),
    );
    expect(assetsOf(xml).map(([id]) => id)).toEqual([
      'advs74574-supinfo-0001',
      'advs74574-supitem-0001',
    ]);
    expect(outlineOf(xml).filter((line) => line.startsWith('Associated Data'))).toEqual([]);
  });

  it('keeps a supplement that names nothing to compare but holds one that does', () => {
    const group = (id: string, inside: string) =>
      `<supplementary-material id="${id}">${inside}</supplementary-material>`;
    const xml = copy(
      titled('Results', '<p>Text.</p>'),
      titled('Supplementary Materials', group('c1', supplement('c2', 'raw.csv'))),
    );
    expect(assetsOf(xml).map(([id]) => id)).toEqual(['c1', 'c2']);
  });

  it('keeps a supplement whose file another kind of block shows', () => {
    const figure = (id: string, file: string) =>
      `<fig id="${id}"><graphic xlink:href="${file}"/></fig>`;
    const xml = copy(
      titled('Results', figure('F1', 'map.tif')),
      titled('Supplementary Materials', supplement('c2', 'map.tif') + figure('c3', 'plot.tif')),
    );
    expect(assetsOf(xml).map(([id]) => id)).toEqual(['F1', 'c2', 'c3']);
  });

  it('drops a file whose original sits in a figure’s caption', () => {
    const xml = copy(
      titled(
        'Results',
        `<fig id="F1"><label>Figure 1</label><caption><p>Counts. ${supplement('SD1', 'fig1-data1.csv')}</p></caption><graphic xlink:href="fig1.tif"/></fig>`,
      ),
      titled('Supplementary Materials', supplement('c1', 'fig1-data1.csv')),
    );
    expect(assetsOf(xml).map(([id]) => id)).toEqual(['F1', 'SD1']);
  });

  it('compares lists, tables, and figures in nested sections of a kind not seen before', () => {
    const list = '<list><list-item><p>Raw reads</p></list-item></list>';
    const table = (id: string, cell: string) =>
      `<table-wrap id="${id}"><label>Table 1</label><table><tbody><tr><td>${cell}</td></tr></tbody></table></table-wrap>`;
    const figure = (id: string) => `<fig id="${id}"><graphic xlink:href="map.tif"/></fig>`;
    const xml = copy(
      titled(
        'Data availability',
        titled(
          'Underlying data',
          `<p>Held at Zenodo.</p>${list}${table('T1', 'SRR1')}${figure('F1')}`,
        ),
      ),
      `<sec sec-type="code-availability"><title>Code</title>${titled(
        'Underlying data',
        `<p>Held at Zenodo.</p>${list}${table('c1', 'SRR1')}${table('c2', 'SRR2')}${figure('c3')}`,
      )}</sec>`,
    );
    const parsed = parse(xml);
    expect(outline(parsed.sections)).toEqual([
      'Introduction: Opening.',
      'Data availability > Underlying data: Held at Zenodo. ¶ - Raw reads ¶ [Figure]',
    ]);
    expect(parsed.tables?.map(({ id }) => id)).toEqual(['T1', 'c2']);
    expect(parsed.assets?.map(({ id }) => id)).toEqual(['F1']);
  });

  it('finds a container that is not last', () => {
    expect(
      outlineOf(
        article({
          body:
            secContainer(statement(`<p>${STATEMENT}</p>`)) +
            titled('Data availability', `<p>${STATEMENT}</p>`),
        }),
      ),
    ).toEqual(['Introduction: Opening.', `Data availability: ${STATEMENT}`]);
  });

  it('returns what two containers share once', () => {
    const files = titled('Supplementary Materials', supplement('c1', 'a.csv'));
    const again = titled('Supplementary Materials', supplement('c2', 'a.csv'));
    const xml = article({
      body:
        secContainer(statement(`<p>${STATEMENT}</p>`) + files) +
        secContainer(statement(`<p>${STATEMENT}</p>`)),
      after: subArticleContainer(again),
    });
    expect(outlineOf(xml)).toEqual([
      'Introduction: Opening.',
      KEPT_COPY,
      'Associated Data > Supplementary Materials: [Supplementary]',
    ]);
    expect(assetsOf(xml).map(([id]) => id)).toEqual(['c1']);
  });

  it('never moves an original into a <sub-article> container, whose text no section returns', () => {
    const xml = article({
      body: `<sec><p>${STATEMENT}</p>${supplement('S1', 'a.csv')}</sec>`,
      after: subArticleContainer(
        statement(`<p>${STATEMENT}</p>`) +
          titled('Supplementary Materials', supplement('c1', 'a.csv')),
      ),
    });
    expect(outlineOf(xml)).toEqual([
      'Introduction: Opening.',
      `(untitled): ${STATEMENT} ¶ [Supplementary]`,
    ]);
    expect(assetsOf(xml).map(([id]) => id)).toEqual(['S1']);
  });

  it('returns a publisher’s own associated-data section whole, repeats inside it included', () => {
    expect(
      outlineOf(
        copy(
          '',
          `${titled('Data', '<p>Not applicable.</p>')}${titled('Code', '<p>Not applicable.</p>')}`,
        ),
      ),
    ).toEqual([
      'Introduction: Opening.',
      'Associated Data > Data: Not applicable.',
      'Associated Data > Code: Not applicable.',
    ]);
  });

  it.each([
    [
      'no container',
      article({
        body: titled('Data', `<p>${STATEMENT}</p><p>${STATEMENT}</p>`),
      }),
    ],
    ['a container that repeats nothing', copy('', statement(`<p>${STATEMENT}</p>`))],
    ['an empty container', copy('', '')],
    ['no body', '<article><front/></article>'],
  ])('returns the same object for an article with %s', (_label, xml) => {
    const node = articleNode(xml);
    expect(withoutRepeatedAssociatedData(node, readers)).toBe(node);
  });

  it('leaves the article it was given unchanged', () => {
    const node = articleNode(ALL_KINDS_XML);
    const before = structuredClone(node);
    const result = withoutRepeatedAssociatedData(node, readers);
    expect(node).toEqual(before);
    expect(result).not.toBe(node);
    expect(findAllDescendants(result, 'media')).toHaveLength(1);
  });

  /**
   * About `size` characters of markup, half in originals and half in their
   * copies. In an untitled section each copy replaces an original, all of them
   * under one key in the third shape.
   */
  it.each([
    ['titled statements', true, (i: number) => `<p>Statement ${i}.</p>`],
    ['untitled statements', false, (i: number) => `<p>Statement ${i}.</p>`],
    ['untitled statements that all read alike', false, () => '<p>Statement.</p>'],
    ['line breaks throughout', true, (i: number) => `<p>Line ${i}\r\n  of text.</p>\r\n`],
    [
      'references',
      true,
      (i: number) => `<ref-list><ref><mixed-citation>Work ${i}.</mixed-citation></ref></ref-list>`,
    ],
  ])('takes linear time over %s', { timeout: 0 }, (_label, hasTitle, unit) => {
    const build = (size: number): JatsNode => {
      const count = Math.ceil(size / 2 / unit(1_000).length);
      const items = Array.from({ length: count }, (_, i) => unit(i)).join('');
      return articleNode(
        copy(hasTitle ? titled('Data', items) : `<sec>${items}</sec>`, statement(items)),
      );
    };
    const msPerCall = (node: JatsNode, size: number) =>
      cpuMsPerCall(size, () => withoutRepeatedAssociatedData(node, readers));

    const small = build(5_000);
    let growth = 0;
    for (let size = 10_000; size <= 320_000; size *= 2) {
      const large = build(size);
      // The same object back means nothing was found to repeat, and nothing was timed.
      expect(withoutRepeatedAssociatedData(large, readers)).not.toBe(large);
      const smallMs = msPerCall(small, 5_000);
      const largeMs = msPerCall(large, size);
      expect(largeMs).toBeLessThan(400);
      growth = largeMs / smallMs;
    }
    expect(growth).toBeLessThan(256);
  });
});
