/**
 * @fileoverview Supplementary files as `assets` lists them, whatever element deposits
 * them: a `<media>` alone in the text, an `<inline-supplementary-material>`, one of
 * several files in a `<supplementary-material>`, or a `<fig>` around nothing but a file
 * (#387). Read through the article parser, which is what renders each entry and the
 * marker it leaves. An element followed by a PMCID is that article's own, its text cut.
 * @module tests/services/ncbi/parsing/pmc-asset-files.test
 */

import { XMLParser } from 'fast-xml-parser';
import { describe, expect, it } from 'vitest';
import { ORDERED_XML_PARSER_OPTIONS } from '@/services/ncbi/parsing/ordered-xml-parser-options.js';
import {
  extractPmcAssets,
  extractPmcTables,
  parsePmcArticle,
} from '@/services/ncbi/parsing/pmc-article-parser.js';
import type { JatsNode } from '@/services/ncbi/parsing/pmc-xml-helpers.js';
import { cpuMsPerCall } from '../../../_helpers.js';

const jatsArticle = (xml: string): JatsNode => {
  const parsed = new XMLParser(ORDERED_XML_PARSER_OPTIONS).parse(xml) as JatsNode[];
  const article = parsed.find((node) => 'article' in node);
  if (!article) throw new Error('fixture has no <article>');
  return article;
};

/** An `<article>` around the given `<article-meta>` children and `<body>` content. */
const articleXml = (meta: string, body = '') =>
  `<article><front><article-meta><article-id pub-id-type="pmcid">PMC1</article-id>${meta}</article-meta></front><body>${body}</body></article>`;

describe('a supplementary file outside <supplementary-material>, or one of several in it (#387)', () => {
  const XLINK = 'xmlns:xlink="http://www.w3.org/1999/xlink"';
  const inResults = (body: string) =>
    jatsArticle(articleXml('', `<sec><title>Results</title>${body}</sec>`));
  const assetsIn = (body: string) => extractPmcAssets(inResults(body));
  /** The text of the one section `inResults` puts `body` in. */
  const textIn = (body: string) => parsePmcArticle(inResults(body)).sections[0]?.text;
  /** What tells one entry from another. */
  const summary = (body: string) =>
    assetsIn(body).map(({ assetType, caption, href, id, label }) => ({
      kind: assetType,
      ...(id && { id }),
      ...(label && { label }),
      ...(caption && { caption }),
      href,
    }));
  const lone = (id: string, href: string, inside = '') =>
    `<media ${XLINK} position="anchor" xlink:href="${href}" id="${id}" orientation="portrait">${inside}</media>`;
  const inline = (href: string, words: string, id = 'd103e245') =>
    `<inline-supplementary-material ${XLINK} xlink:title="local_file" xlink:href="${href}" id="${id}" content-type="local-data">${words}</inline-supplementary-material>`;
  const SUPPLEMENT = 'supplementary-material';

  describe('a <media> standing alone', () => {
    it('is one entry with its label, caption, and section, and leaves a marker (PMC5123239)', () => {
      const article = jatsArticle(
        `<article><front><article-meta/></front><body><sec><title>Results</title><p>See Additional file <xref rid="MOESM1" ref-type="media">1</xref>.</p></sec></body><back><app-group><app id="App1"><sec id="Sec18"><title>Additional files</title><p> ${lone('MOESM1', '13195_2016_217_MOESM1_ESM.doc', '<label>Additional file 1: Table S1.</label><caption><p>MRC identifiers for all cases. (DOC 80 kb)</p></caption>')} ${lone('MOESM2', '13195_2016_217_MOESM2_ESM.tif', '<label>Additional file 2: Figure S1.</label><caption><p>Each point represents a separate brain. ****<italic toggle="yes">P</italic> &lt; 0.0001. (TIF 26 kb)</p></caption>')} </p></sec></app></app-group></back></article>`,
      );

      expect(extractPmcAssets(article)).toEqual([
        {
          assetType: SUPPLEMENT,
          id: 'MOESM1',
          label: 'Additional file 1: Table S1',
          caption: 'MRC identifiers for all cases. (DOC 80 kb)',
          sectionTitle: 'Additional files',
          href: '13195_2016_217_MOESM1_ESM.doc',
        },
        {
          assetType: SUPPLEMENT,
          id: 'MOESM2',
          label: 'Additional file 2: Figure S1',
          caption: 'Each point represents a separate brain. ****P < 0.0001. (TIF 26 kb)',
          sectionTitle: 'Additional files',
          href: '13195_2016_217_MOESM2_ESM.tif',
        },
      ]);
      expect(parsePmcArticle(article).backSections?.[0]?.subsections?.[0]?.text).toBe(
        '[Supplementary: Additional file 1: Table S1]\n\n[Supplementary: Additional file 2: Figure S1]',
      );
    });

    it('splits the sentence it sits in at its own position (PMC5663046)', () => {
      const body = `<p>Severe dilatation (Additional file <xref rid="MOESM1" ref-type="media">1</xref> ${lone('MOESM1', '13019_2017_654_MOESM1_ESM.mp4', '<caption><p> <bold>Additional file 1: Movie S1.</bold> Sarcoma infiltrating the valve. (MP4 1935 kb)</p></caption>')}).</p>`;
      expect(summary(body)).toEqual([
        {
          kind: SUPPLEMENT,
          id: 'MOESM1',
          caption: 'Additional file 1: Movie S1. Sarcoma infiltrating the valve. (MP4 1935 kb)',
          href: '13019_2017_654_MOESM1_ESM.mp4',
        },
      ]);
      expect(textIn(body)).toBe('Severe dilatation (Additional file 1\n\n[Supplementary]\n\n).');
    });

    it.each([
      [
        'a table cell',
        (media: string) =>
          `<table-wrap id="t1"><table><tbody><tr><td>${media}</td></tr></tbody></table></table-wrap>`,
      ],
      ['a list item', (media: string) => `<list><list-item><p>${media}</p></list-item></list>`],
      [
        'a figure caption',
        (media: string) =>
          `<fig><label>Fig. 1</label><caption><p>Counts. ${media}</p></caption><graphic xlink:href="f1.jpg"/></fig>`,
      ],
      ['the section itself', (media: string) => media],
      ['a boxed text', (media: string) => `<boxed-text><p>${media}</p></boxed-text>`],
      ['a footnote', (media: string) => `<fn-group><fn><p>${media}</p></fn></fn-group>`],
    ])('is found in %s', (_where, around) => {
      const body = around(lone('M1', 's1.xlsx', '<label>File S1</label>'));
      expect(summary(body).filter((asset) => asset.kind === SUPPLEMENT)).toEqual([
        { kind: SUPPLEMENT, id: 'M1', label: 'File S1', href: 's1.xlsx' },
      ]);
    });

    it('is found in an abstract, in no section, and leaves its marker there', () => {
      const article = jatsArticle(
        articleXml(
          `<abstract><p>Dose response. ${lone('M1', 's1.pdf', '<label>Online Resource 1</label>')}</p></abstract>`,
          '<sec><title>Results</title><p>Text.</p></sec>',
        ),
      );
      expect(extractPmcAssets(article)).toEqual([
        { assetType: SUPPLEMENT, id: 'M1', label: 'Online Resource 1', href: 's1.pdf' },
      ]);
      expect(parsePmcArticle(article).abstract).toBe(
        'Dose response.\n\n[Supplementary: Online Resource 1]',
      );
    });

    it('stays in a table’s text, which is returned whole', () => {
      const [table] = extractPmcTables(
        inResults(
          `<table-wrap id="t1"><table><tbody><tr><td>${lone('M1', 's1.xlsx', '<label>File S1</label><caption><p>Reads.</p></caption>')}</td></tr></tbody></table></table-wrap>`,
        ),
      );
      expect(table?.rows).toEqual([['File S1 Reads.']]);
    });
  });

  describe('an <inline-supplementary-material>', () => {
    it('is one entry labelled by its words, which stay in the sentence', () => {
      const body = `<p>Primers are listed in ${inline('LSA_TableS1.xlsx', 'Table S1')}.</p>`;
      expect(assetsIn(body)).toEqual([
        {
          assetType: SUPPLEMENT,
          id: 'd103e245',
          label: 'Table S1',
          sectionTitle: 'Results',
          href: 'LSA_TableS1.xlsx',
        },
      ]);
      expect(textIn(body)).toBe('Primers are listed in Table S1.');
    });

    it('gives the item that holds it its file, and the item keeps its words (PMC8127327)', () => {
      const body = `<p><supplementary-material content-type="local-data" id="SM1"><p>Table S1 ${inline('LSA-2021-01051_TableS1.xlsx', 'Primer sequences used in this study.')}</p></supplementary-material></p>`;
      expect(summary(body)).toEqual([
        {
          kind: SUPPLEMENT,
          id: 'SM1',
          caption: 'Table S1 Primer sequences used in this study.',
          href: 'LSA-2021-01051_TableS1.xlsx',
        },
      ]);
    });

    it('is read in the caption of an item as well (PMC13890042)', () => {
      const body = `<supplementary-material id="fig4-1"><label>Figure 4-1</label><caption><p>Coronal sections. Download ${inline('eneuro-s005.tif', 'Figure 4-1, TIF file')}.</p></caption></supplementary-material>`;
      expect(summary(body)).toEqual([
        {
          kind: SUPPLEMENT,
          id: 'fig4-1',
          label: 'Figure 4-1',
          caption: 'Coronal sections. Download Figure 4-1, TIF file.',
          href: 'eneuro-s005.tif',
        },
      ]);
    });
  });

  describe('several files in one item', () => {
    it('is one entry each, with the item’s caption, when nothing tells them apart (PMC3777111)', () => {
      const body = `<supplementary-material id="PMC_1" content-type="local-data"><caption><title>Supplementary Data</title></caption><media ${XLINK} mimetype="text" mime-subtype="html" xlink:href="supp_29_19_2387__index.html"/><media ${XLINK} xlink:role="associated-file" mimetype="application" mime-subtype="x-zip-compressed" xlink:href="supp_btt419_suppl_data.zip"/></supplementary-material>`;
      const item = { kind: SUPPLEMENT, id: 'PMC_1', caption: 'Supplementary Data' };
      expect(summary(body)).toEqual([
        { ...item, href: 'supp_29_19_2387__index.html' },
        { ...item, href: 'supp_btt419_suppl_data.zip' },
      ]);
      expect(textIn(body)).toBe('[Supplementary]');
    });

    it('reads each file’s own paragraph, and one that names no file with all of them (PMC13598626)', () => {
      const file = (id: string, href: string) =>
        `<fig id="${id}" position="anchor"><media ${XLINK} xlink:href="${href}"/></fig>`;
      const body = `<supplementary-material id="supplementary" content-type="local-data"><object-id pub-id-type="doi">10.1183/16000617.0008-2026.Supp1</object-id><p><bold>Please note:</bold> supplementary material is not edited.</p><p>Supplementary table S1 ${file('SS1', 'ERR-0008-2026.SUPPLEMENT.pdf')}ERR-0008-2026.SUPPLEMENT</p><p>Supplementary figure S1 ${file('SS2', 'ERR-0008-2026.SUPPLEMENT.png')}ERR-0008-2026.SUPPLEMENT</p></supplementary-material>`;
      expect(summary(body)).toEqual([
        {
          kind: SUPPLEMENT,
          id: 'supplementary',
          caption:
            'Please note: supplementary material is not edited. Supplementary table S1 ERR-0008-2026.SUPPLEMENT',
          href: 'ERR-0008-2026.SUPPLEMENT.pdf',
        },
        {
          kind: SUPPLEMENT,
          id: 'supplementary',
          caption:
            'Please note: supplementary material is not edited. Supplementary figure S1 ERR-0008-2026.SUPPLEMENT',
          href: 'ERR-0008-2026.SUPPLEMENT.png',
        },
      ]);
    });

    it('names each of the disclosures one item links from a line of its own (PMC9488585)', () => {
      const body = `<supplementary-material id="disclosures"><p>C. Albera ${inline('ERR-0057-2017_Albera.pdf', 'ERR-0057-2017_Albera', 'SS1')}</p><p>U. Costabel ${inline('ERR-0057-2017_Costabel.pdf', 'ERR-0057-2017_Costabel', 'SS2')}</p></supplementary-material>`;
      expect(summary(body)).toEqual([
        {
          kind: SUPPLEMENT,
          id: 'disclosures',
          caption: 'C. Albera ERR-0057-2017_Albera',
          href: 'ERR-0057-2017_Albera.pdf',
        },
        {
          kind: SUPPLEMENT,
          id: 'disclosures',
          caption: 'U. Costabel ERR-0057-2017_Costabel',
          href: 'ERR-0057-2017_Costabel.pdf',
        },
      ]);
    });

    it('adds what each file carries itself to what the item says of them all', () => {
      const body = `<supplementary-material id="S1"><label>Data S1</label><caption><title>Raw data.</title></caption><media xlink:href="a.csv"><label>Part A</label><caption><p>Counts.</p></caption></media><media xlink:href="b.csv"><caption><p>Weights.</p></caption></media><p>Supplemental material, S1 for the article.</p></supplementary-material>`;
      const item = { kind: SUPPLEMENT, id: 'S1', label: 'Data S1' };
      expect(summary(body)).toEqual([
        { ...item, caption: 'Raw data. Part A Counts.', href: 'a.csv' },
        { ...item, caption: 'Raw data. Weights.', href: 'b.csv' },
      ]);
    });

    it('reads one file offered in several formats as one', () => {
      const body =
        '<supplementary-material id="S1"><label>Data S1</label><alternatives><media xlink:href="s1.xlsx"/><media xlink:href="s1.csv"/></alternatives></supplementary-material>';
      expect(summary(body)).toEqual([
        { kind: SUPPLEMENT, id: 'S1', label: 'Data S1', href: 's1.xlsx' },
      ]);
    });

    it('keeps an item that names no file, and reads a file named on the item itself', () => {
      expect(
        summary(
          '<supplementary-material id="S1"><label>Data S1</label></supplementary-material><supplementary-material id="S2" xlink:href="s2.zip"><label>Data S2</label></supplementary-material>',
        ),
      ).toEqual([
        { kind: SUPPLEMENT, id: 'S1', label: 'Data S1', href: undefined },
        { kind: SUPPLEMENT, id: 'S2', label: 'Data S2', href: 's2.zip' },
      ]);
    });
  });

  describe('a <fig> that only wraps a file', () => {
    it('is the file of the item it sits in, not a figure or a caption (PMC13482225)', () => {
      const body = `<supplementary-material id="SD1" content-type="local-data"><label>Supplementary Appendix</label><caption><p> <fig id="d69e474" position="anchor"><media ${XLINK} xlink:href="2025_289079_CHAI_SUPPL.pdf" position="float"/></fig> </p></caption></supplementary-material>`;
      expect(summary(body)).toEqual([
        {
          kind: SUPPLEMENT,
          id: 'SD1',
          label: 'Supplementary Appendix',
          href: '2025_289079_CHAI_SUPPL.pdf',
        },
      ]);
    });

    it.each([
      [
        'a peer review PDF (PMC13875220)',
        `<fig id="d69e1520" position="anchor"><media ${XLINK} xlink:href="bmjopen-2026-125457.reviewer_comments.pdf"/></fig>`,
        'bmjopen-2026-125457.reviewer_comments.pdf',
      ],
      [
        'a data sharing statement, whose <media> has an id of its own (PMC13838519)',
        `<fig id="d69e1520" position="anchor"><media ${XLINK} xlink:href="jtd-18-11-1223-dss.pdf"><object-id pub-id-type="doi">10.21037/jtd-2026-2323</object-id></media></fig>`,
        'jtd-18-11-1223-dss.pdf',
      ],
      [
        'the same file as Europe PMC serves it',
        `<fig id="d69e1520"><media ${XLINK} xlink:href="review.pdf" mimetype="application" mime-subtype="pdf"><?size 219778?></media></fig>`,
        'review.pdf',
      ],
    ])('is a supplementary file where it stands alone: %s', (_what, fig, href) => {
      expect(summary(fig)).toEqual([{ kind: SUPPLEMENT, id: 'd69e1520', href }]);
      expect(textIn(fig)).toBe('[Supplementary]');
    });

    it.each([
      [
        'a surgical video (PMC13600588)',
        '<media mimetype="video" xlink:href="v1.mp4"><object-id>EST Tall Playlist Player</object-id></media>',
      ],
      [
        'a video with its still (PMC6101732)',
        '<alternatives><media mimetype="video" xlink:href="v1.mp4"/><graphic xlink:href="thumb.jpg"/></alternatives>',
      ],
      [
        'a video the deposit does not mark, with its still',
        '<alternatives><media xlink:href="v1.mp4"/><graphic xlink:href="thumb.jpg"/></alternatives>',
      ],
      ['a labelled video (PMC4067530)', '<label>Video 1.</label><media xlink:href="v1.mp4"/>'],
      [
        'a captioned video (PMC12005103)',
        '<caption><p>Mitosis.</p></caption><media xlink:href="v1.mp4"/>',
      ],
    ])('stays a figure when it is %s', (_what, inside) => {
      expect(summary(`<fig id="v1">${inside}</fig>`)).toMatchObject([
        { kind: 'figure', id: 'v1', href: 'v1.mp4' },
      ]);
    });
  });

  describe('one file linked from several places', () => {
    const item = (inside: string, id = 'SD1') =>
      `<supplementary-material id="${id}">${inside}<media xlink:href="s001.pdf"/></supplementary-material>`;

    it('is the entry of the item that holds it, with the item’s words (PMC13178631)', () => {
      const listed = item(
        '<caption><title>Supplementary figures for Sections 3.4.2 and 5.3.</title></caption>',
      );
      const article = jatsArticle(
        articleXml(
          '',
          `<sec><title>Methods</title><p>See ${inline('s001.pdf', 'Supplement 1', 'd67e943')} Fig. S1.</p></sec><sec><title>Results</title><p>See ${inline('s001.pdf', 'Supplement 1', 'd67e1699')} Fig. S2.</p></sec><sec><title>Supplemental</title>${listed}</sec>`,
        ),
      );
      expect(extractPmcAssets(article)).toEqual([
        {
          assetType: SUPPLEMENT,
          id: 'SD1',
          caption: 'Supplementary figures for Sections 3.4.2 and 5.3.',
          sectionTitle: 'Supplemental',
          href: 's001.pdf',
        },
      ]);
      // Every section that links it, so a `sections` filter on any of them keeps it.
      expect(
        parsePmcArticle(article)
          .assets?.[0]?.enclosing?.map((section) => section.title)
          .sort(),
      ).toEqual(['Methods', 'Results', 'Supplemental']);
    });

    it('takes the words of a link to it when the item says nothing', () => {
      const link = inline('s001.pdf', 'Supplementary Table 1');
      for (const body of [`<p>${link}</p>${item('')}`, `${item('')}<p>${link}</p>`]) {
        expect(summary(body)).toEqual([
          { kind: SUPPLEMENT, id: 'SD1', label: 'Supplementary Table 1', href: 's001.pdf' },
        ]);
      }
    });

    it('keeps the first place of a file two sentences link, with the longer words', () => {
      const body = `<p>${inline('s001.pdf', 'Table S1', 'a')} and ${inline('s001.pdf', 'Supplementary Table S1', 'b')} beside ${inline('s002.pdf', 'Table S2', 'c')}</p>`;
      expect(summary(body)).toEqual([
        { kind: SUPPLEMENT, id: 'a', label: 'Supplementary Table S1', href: 's001.pdf' },
        { kind: SUPPLEMENT, id: 'c', label: 'Table S2', href: 's002.pdf' },
      ]);
    });

    it('keeps the fuller of two items for one file (PMC12282423)', () => {
      const article = jatsArticle(
        articleXml(
          `<abstract abstract-type="graphical"><title>Video</title><p>${item('', 'mmc1a')}</p></abstract>`,
          `<sec><title>Supplementary data</title>${item('<label>Video 1</label><caption><p>0:00-2:18: Introduction of case.</p></caption>', 'mmc1')}</sec>`,
        ),
      );
      expect(extractPmcAssets(article)).toEqual([
        {
          assetType: SUPPLEMENT,
          id: 'mmc1',
          label: 'Video 1',
          caption: '0:00-2:18: Introduction of case.',
          sectionTitle: 'Supplementary data',
          href: 's001.pdf',
          // What the other copy left in the text, for `includeAssets: false` to remove.
          otherMarkers: ['[Supplementary]'],
        },
      ]);
    });

    const labelled = (label: string, caption = '') =>
      `<label>${label}</label>${caption && `<caption><title>${caption}</title></caption>`}`;
    const captioned = (caption: string) => `<caption><title>${caption}</title></caption>`;

    it('keeps the labelled one of two items for one file (PMC13822487)', () => {
      const body =
        item(captioned('Reviewer comments'), 'd104e471') +
        item(labelled('OPEN PEER REVIEW', 'An accounting of the reviewer comments.'), 'SuF2');
      expect(summary(body)).toEqual([
        {
          kind: SUPPLEMENT,
          id: 'SuF2',
          label: 'OPEN PEER REVIEW',
          caption: 'An accounting of the reviewer comments.',
          href: 's001.pdf',
        },
      ]);
    });

    it.each([
      ['labels', labelled('Table S1'), labelled('Table S2')],
      ['captions', captioned('Table S1'), captioned('Table S2')],
    ])('keeps two items that name different things in one file by their %s', (_by, a, b) => {
      expect(summary(item(a, 'a') + item(b, 'b')).map((asset) => asset.id)).toEqual(['a', 'b']);
    });

    it('adds nothing for a link to a file a figure shows', () => {
      const body = `<fig id="v1"><label>Video 1</label><media mimetype="video" xlink:href="v1.mp4"/></fig><p>Download ${inline('v1.mp4', 'the video')}.</p>`;
      expect(summary(body)).toEqual([
        { kind: 'figure', id: 'v1', label: 'Video 1', href: 'v1.mp4' },
      ]);
    });
  });

  it.each([
    [
      'the video of a figure group (PMC13784901)',
      '<fig-group><caption><p><bold>Video 1</bold> Direct visualization.</p></caption><media xlink:href="29986594-e4741fbe.mp4" content-type="video"><uri xlink:href="29986594-e4741fbe.mp4"/></media></fig-group>',
      'Video 1 Direct visualization.',
    ],
    [
      'an image or formula in a table',
      '<table-wrap><alternatives><graphic xlink:href="t1.jpg"/><media xlink:href="t1.xlsx"/></alternatives></table-wrap><table-wrap><table><tbody><tr><td><inline-graphic xlink:href="i1.gif"/><graphic xlink:href="i2.gif"/></td><td><inline-formula><alternatives><graphic xlink:href="e1.webp"/><tex-math>x</tex-math></alternatives></inline-formula></td></tr></tbody></table></table-wrap><p>Text.</p>',
      'Text.',
    ],
    [
      'a <media> that names no file',
      '<p>Text.<media><label>Video</label></media></p>',
      'Text.\n\nVideo',
    ],
    [
      'a link that names no file',
      '<p>See <inline-supplementary-material>Table S1</inline-supplementary-material>.</p>',
      'See Table S1.',
    ],
  ])('gives no entry to %s, and leaves the text as it was', (_what, body, text) => {
    expect(assetsIn(body)).toEqual([]);
    expect(textIn(body)).toBe(text);
  });

  it('leaves a formula’s image, a table, and a captioned figure inside an item out of its files', () => {
    const body =
      '<supplementary-material id="S1"><caption><p>Fit of <inline-formula><alternatives><graphic xlink:href="pbio.e062.webp"/><tex-math>y</tex-math></alternatives></inline-formula>.</p></caption><media xlink:href="s1.csv"/><p><fig id="F9"><label>Fig. S1</label><graphic xlink:href="f9.jpg"/></fig></p><table-wrap><graphic xlink:href="t9.jpg"/></table-wrap></supplementary-material>';
    expect(summary(body)).toEqual([
      { kind: SUPPLEMENT, id: 'S1', caption: 'Fit of y.', href: 's1.csv' },
      { kind: 'figure', id: 'F9', label: 'Fig. S1', href: 'f9.jpg' },
    ]);
  });

  it('points a figure at its file, not at the player’s web address before it (PMC12237252)', () => {
    const player = 'https://movie.rupress.org/media/by_doi/10.1083/jcb.202407209.v1/source';
    const video = (rest: string) =>
      `<fig id="video1"><label>Video 1.</label><alternatives><media content-type="glencoe" xlink:href="${player}"/>${rest}</alternatives></fig>`;
    const file =
      '<media content-type="media-archive" xlink:href="jcb_202407209_v1.mp4" mimetype="video"/>';
    expect(assetsIn(video(file))[0]?.href).toBe('jcb_202407209_v1.mp4');
    expect(assetsIn(video(''))[0]?.href).toBe(player);
  });
});

describe('the cost of reading supplementary files (#387)', () => {
  const link = (href: string, words = 'Supplement') =>
    `<inline-supplementary-material xlink:href="${href}">${words}</inline-supplementary-material>`;
  const item = (inside: string) => `<supplementary-material>${inside}</supplementary-material>`;

  /** Each shape repeats one unit; `wrap` puts the units where the reader meets them. */
  it.each<[string, (i: number) => string, (units: string) => string]>([
    ['one item of many files', (i) => `<p>File ${i} ${link(`f${i}.csv`)}</p>`, item],
    [
      'one paragraph of many links',
      (i) => `${link(`f${i}.csv`, `S${i}`)}, `,
      (s) => item(`<p>${s}</p>`),
    ],
    [
      'many files alone in the text',
      (i) => `<media xlink:href="f${i}.csv"><label>S${i}</label></media>`,
      (s) => `<p>${s}</p>`,
    ],
    [
      'one file linked from many sections',
      () => `<sec><title>T</title><p>${link('f.csv')}</p></sec>`,
      (s) => s,
    ],
    ['line breaks throughout', (i) => `<p>\r\n  ${link(`f${i}.csv`)}\r\n</p>\r\n`, item],
  ])('grows in line with the article for %s', { timeout: 0 }, (_shape, unit, wrap) => {
    const build = (size: number): JatsNode => {
      const count = Math.ceil(size / unit(1_000).length);
      const units = Array.from({ length: count }, (_, i) => unit(i)).join('');
      return jatsArticle(articleXml('', `<sec><title>Data</title>${wrap(units)}</sec>`));
    };
    const msPerCall = (article: JatsNode, size: number) =>
      cpuMsPerCall(size, () => parsePmcArticle(article));

    const small = build(5_000);
    expect(parsePmcArticle(small).assets?.length).toBeGreaterThan(0);
    let growth = 0;
    for (let size = 10_000; size <= 320_000; size *= 2) {
      const large = build(size);
      growth = msPerCall(large, size) / msPerCall(small, 5_000);
      // Quadratic work reaches the square of the size ratio; each size is checked before the next.
      expect(growth, `${size} characters`).toBeLessThan((4 * size) / 5_000);
    }
  });
});
