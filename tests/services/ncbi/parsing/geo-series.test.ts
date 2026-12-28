/**
 * @fileoverview Tests for the readers of the GEO series lookup (#384). Every answer runs
 * through the production `NcbiResponseHandler`, with the sample lists dropped the way the
 * service drops them, so a scalar the flat parser collapses reaches the reader as it does
 * in a call.
 * @module tests/services/ncbi/parsing/geo-series.test
 */

import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { describe, expect, it, vi } from 'vitest';
import { readSeriesLinks, readSeriesSummaries } from '@/services/ncbi/parsing/geo-series.js';
import { NcbiResponseHandler } from '@/services/ncbi/response-handler.js';
import {
  BLANK_FIELDS_SERIES,
  CUT_AND_TAG_TITLE,
  elinkDocument,
  elinkXml,
  FIGSHARE_PMID,
  type GeoDocument,
  geoDocumentXml,
  geoSummaryXml,
  HIPS_PMID,
  HIPS_SERIES,
  idList,
  SHARED_SERIES,
  undescribedDocumentXml,
} from './_geo-fixtures.js';

vi.mock('@cyanheads/mcp-ts-core/utils', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warning: vi.fn(), error: vi.fn() },
  requestContextService: { createRequestContext: vi.fn(() => ({ requestId: 'test' })) },
}));

const handler = new NcbiResponseHandler();

const links = (xml: string, pmids: readonly string[]) =>
  readSeriesLinks(handler.parseAndHandleResponse(xml, 'elink', { retmode: 'xml' }), pmids);

const summaries = (xml: string, uids: readonly string[], pmids: readonly string[]) =>
  readSeriesSummaries(
    handler.parseAndHandleResponse(xml, 'esummary', { retmode: 'xml', omitElement: 'Samples' }),
    uids,
    pmids,
  );

/** The series of one document under the first article it cites. */
const readOne = (doc: GeoDocument) =>
  summaries(geoSummaryXml([geoDocumentXml(doc)]), [doc.uid], doc.pmids).byPmid.get(
    doc.pmids[0] as string,
  )?.[0];

/** What `run` throws; fails the test when it returns instead. */
function thrown(run: () => unknown): McpError {
  try {
    run();
  } catch (error: unknown) {
    expect(error).toBeInstanceOf(McpError);
    return error as McpError;
  }
  throw new Error('expected the answer to be refused');
}

describe('readSeriesLinks', () => {
  it('returns the eight series of PMID 37587336 in ELink order', () => {
    const uids = HIPS_SERIES.map((doc) => doc.uid);
    expect(links(elinkXml([HIPS_PMID], uids), [HIPS_PMID])).toEqual([
      '200246103',
      '200239579',
      '200178779',
      '200160933',
      '200159718',
      '200159297',
      '200159296',
      '200159114',
    ]);
  });

  it('keeps series only, at both ends of their range, each once', () => {
    const uids = [
      '200033415',
      '200033415',
      '300000001',
      '299999999',
      '200000001',
      '199999999',
      '100016188',
      '5526',
    ];
    expect(links(elinkXml(['15345032'], uids), ['15345032'])).toEqual([
      '200033415',
      '299999999',
      '200000001',
    ]);
  });

  it('reads a lone link, which the parser collapses, and links split over two sets', () => {
    expect(links(elinkXml(['1'], ['200000007']), ['1'])).toEqual(['200000007']);
    const split = elinkDocument(
      ['11', '12']
        .map(
          (pmid) =>
            `<LinkSet>${idList([pmid])}<LinkSetDb><DbTo>gds</DbTo><LinkName>pubmed_gds</LinkName><Link><Id>2000000${pmid}</Id></Link></LinkSetDb></LinkSet>`,
        )
        .join(''),
    );
    expect(links(split, ['11', '12'])).toEqual(['200000011', '200000012']);
  });

  it.each([
    ['no LinkSetDb', elinkXml(['1', '2'], [])],
    ['platforms and DataSets alone', elinkXml(['1', '2'], ['100016188', '5526'])],
    [
      'an empty LinkSetDb',
      elinkDocument(
        `<LinkSet>${idList(['1', '2'])}<LinkSetDb><DbTo>gds</DbTo><LinkName>pubmed_gds</LinkName></LinkSetDb></LinkSet>`,
      ),
    ],
    [
      'ELink saying the result is empty',
      elinkDocument(
        `<LinkSet>${idList(['1', '2'])}<LinkSetDb><DbTo>gds</DbTo><LinkName>pubmed_gds</LinkName><Info>Empty result</Info></LinkSetDb></LinkSet>`,
      ),
    ],
  ])('reads %s as no series', (_label, xml) => {
    expect(links(xml, ['1', '2'])).toEqual([]);
  });

  const db = (rest: string) =>
    `<LinkSetDb><DbTo>gds</DbTo><LinkName>pubmed_gds</LinkName>${rest}</LinkSetDb>`;
  const LINK = '<Link><Id>200159114</Id></Link>';

  it.each([
    ['LinkSet', `<LinkSet>${idList(['1'])}<ERROR>Cannot reach the link server</ERROR></LinkSet>`],
    [
      'LinkSet beside links',
      `<LinkSet>${idList(['1'])}${db(LINK)}<ERROR>Cut short</ERROR></LinkSet>`,
    ],
    ['LinkSet, twice', `<LinkSet>${idList(['1'])}<ERROR>a</ERROR><ERROR>b</ERROR></LinkSet>`],
    ['LinkSet, empty', `<LinkSet>${idList(['1'])}<ERROR/></LinkSet>`],
    ['LinkSet alone', '<LinkSet><DbFrom>pubmed</DbFrom><ERROR>Failed</ERROR></LinkSet>'],
    ['LinkSetDb', `<LinkSet>${idList(['1'])}${db('<ERROR>Failed</ERROR>')}</LinkSet>`],
    [
      'LinkSetDb beside links',
      `<LinkSet>${idList(['1'])}${db(`${LINK}<ERROR>x</ERROR>`)}</LinkSet>`,
    ],
    [
      'the second LinkSetDb',
      `<LinkSet>${idList(['1'])}${db(LINK)}${db('<ERROR>Failed</ERROR>')}</LinkSet>`,
    ],
    [
      'Info in place of links',
      `<LinkSet>${idList(['1'])}${db('<Info>Timed out</Info>')}</LinkSet>`,
    ],
  ])('refuses an error ELink reports inside %s', (_label, content) => {
    expect(thrown(() => links(elinkDocument(content), ['1']))).toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: { reason: 'ncbi_unreachable', endpoint: 'elink' },
    });
  });

  it.each([
    ['no LinkSet', elinkDocument('')],
    ['another root', '<?xml version="1.0"?><html><body>Sorry</body></html>'],
    ['a PMID it was asked about and does not repeat', elinkXml(['1'], ['200159114'])],
    ['no IdList', elinkDocument('<LinkSet><DbFrom>pubmed</DbFrom></LinkSet>')],
    ['a UID past every known kind', elinkXml(['1', '2'], ['200159114', '400000000'])],
    ['a zero UID', elinkXml(['1', '2'], ['0'])],
    ['a UID that is no number', elinkXml(['1', '2'], ['GSE159114'])],
    ['an empty UID', elinkXml(['1', '2'], [''])],
  ])('refuses an answer with %s', (_label, xml) => {
    expect(thrown(() => links(xml, ['1', '2']))).toMatchObject({
      code: JsonRpcErrorCode.SerializationError,
      data: { reason: 'ncbi_invalid_response', endpoint: 'elink' },
    });
  });

  it.each([[undefined], [null], [''], [7], [[]], [{ eLinkResult: '' }], [{ eLinkResult: [1] }]])(
    'refuses %j without a TypeError',
    (response) => {
      expect(thrown(() => readSeriesLinks(response, ['1'])).data?.reason).toBe(
        'ncbi_invalid_response',
      );
    },
  );
});

describe('readSeriesSummaries', () => {
  it('places the eight series of PMID 37587336, splitting the SuperSeries types', () => {
    const uids = HIPS_SERIES.map((doc) => doc.uid);
    const { byPmid, undescribed } = summaries(
      geoSummaryXml(HIPS_SERIES.map(geoDocumentXml)),
      uids,
      [HIPS_PMID, FIGSHARE_PMID],
    );

    expect(undescribed).toEqual([]);
    expect(byPmid.get(FIGSHARE_PMID)).toEqual([]);
    const series = byPmid.get(HIPS_PMID);
    expect(series?.map((s) => [s.accession, s.sampleCount])).toEqual([
      ['GSE246103', 2],
      ['GSE239579', 6],
      ['GSE178779', 12],
      ['GSE160933', 23],
      ['GSE159718', 22],
      ['GSE159297', 112],
      ['GSE159296', 48],
      ['GSE159114', 12],
    ]);
    expect(series?.[5]).toEqual({
      accession: 'GSE159297',
      title: 'Transient naive reprogramming corrects hiPS cells functionally and epigenetically',
      types: [
        'Expression profiling by high throughput sequencing',
        'Methylation profiling by high throughput sequencing',
        'Genome binding/occupancy profiling by high throughput sequencing',
      ],
      organisms: ['Homo sapiens'],
      sampleCount: 112,
    });
  });

  it('puts a series under each requested article it cites, and ignores the others', () => {
    const { byPmid, undescribed } = summaries(
      geoSummaryXml([geoDocumentXml(SHARED_SERIES)]),
      [SHARED_SERIES.uid],
      ['37864274', '40197327', '11111111'],
    );
    expect(undescribed).toEqual([]);
    expect([...byPmid].map(([pmid, series]) => [pmid, series.map((s) => s.accession)])).toEqual([
      ['37864274', ['GSE217517']],
      ['40197327', ['GSE217517']],
      ['11111111', []],
    ]);
  });

  it('lists a series once under an article its summary names twice', () => {
    const doc = { ...SHARED_SERIES, pmids: ['37864274', '37864274'] };
    expect(
      summaries(geoSummaryXml([geoDocumentXml(doc)]), [doc.uid], ['37864274']).byPmid.get(
        '37864274',
      ),
    ).toHaveLength(1);
  });

  it('omits the sample count and organism GEO does not give (GSE232215)', () => {
    const blank = readOne(BLANK_FIELDS_SERIES);
    expect(blank).not.toHaveProperty('sampleCount');
    expect(blank).not.toHaveProperty('organisms');
    expect(blank?.types).toEqual([
      'Third-party reanalysis',
      'Expression profiling by high throughput sequencing',
      'Genome binding/occupancy profiling by high throughput sequencing',
      'Other',
      'Methylation profiling by high throughput sequencing',
    ]);
  });

  it.each([
    ['a blank sample count', { nSamples: '' }, 'sampleCount'],
    ['a sample count that is no whole number', { nSamples: 'n/a' }, 'sampleCount'],
    ['a blank title', { title: '  ' }, 'title'],
    ['a type list of separators alone', { gdsType: ' ; ' }, 'types'],
  ])('omits %s', (_label, blank, field) => {
    expect(readOne({ ...SHARED_SERIES, ...blank })).not.toHaveProperty(field);
  });

  it('decodes and trims a title, and keeps one that reads as a number', () => {
    expect(readOne({ ...SHARED_SERIES, title: CUT_AND_TAG_TITLE })?.title).toBe(
      'DNA-contact mutant p53 displaces BRCA2 from chromatin and drives R-loop associated genome instability [CUT&Tag ]',
    );
    expect(readOne({ ...SHARED_SERIES, title: '007' })?.title).toBe('007');
    expect(readOne({ ...SHARED_SERIES, title: '1e5' })?.title).toBe('1e5');
  });

  it('names a series it cannot place, and still places the rest', () => {
    const [first, second] = HIPS_SERIES as [GeoDocument, GeoDocument];
    const elsewhere = { ...second, uid: '200000003', accession: 'GSE3', pmids: ['999'] };
    const uncited = { ...second, uid: '200000004', accession: 'GSE4', pmids: [] };
    const unnamed = { ...second, uid: '200000005', accession: '' };
    const { byPmid, undescribed } = summaries(
      geoSummaryXml([
        geoDocumentXml(first),
        undescribedDocumentXml('200999999'),
        geoDocumentXml(elsewhere),
        geoDocumentXml(uncited),
        geoDocumentXml(unnamed),
      ]),
      [first.uid, '200999999', '200000003', '200000004', '200000005', '200000006'],
      [HIPS_PMID],
    );
    expect(byPmid.get(HIPS_PMID)?.map((s) => s.accession)).toEqual(['GSE246103']);
    // GSE6 was asked for and left out of the answer altogether.
    expect(undescribed).toEqual(['GSE999999', 'GSE3', 'GSE4', 'GSE5', 'GSE6']);
  });

  it('ignores a summary for a UID it did not ask about', () => {
    const [first, second] = HIPS_SERIES as [GeoDocument, GeoDocument];
    const { byPmid, undescribed } = summaries(
      geoSummaryXml([geoDocumentXml(first), geoDocumentXml(second)]),
      [first.uid],
      [HIPS_PMID],
    );
    expect(byPmid.get(HIPS_PMID)?.map((s) => s.accession)).toEqual(['GSE246103']);
    expect(undescribed).toEqual([]);
  });

  it.each([
    ['an empty set', { eSummaryResult: { DocumentSummarySet: '' } }],
    ['no set', { eSummaryResult: '' }],
    ['another root', { html: { body: 'Sorry' } }],
    ['nothing', undefined],
  ])('refuses %s', (_label, response) => {
    expect(thrown(() => readSeriesSummaries(response, ['200159114'], ['1']))).toMatchObject({
      code: JsonRpcErrorCode.SerializationError,
      data: { reason: 'ncbi_invalid_response', endpoint: 'esummary' },
    });
  });
});

describe('an answer cut off anywhere', () => {
  it('is refused at every character of an ELink body, never read as fewer series', () => {
    const uids = ['200246103', '100016188', '200159114'];
    const xml = elinkXml([HIPS_PMID, FIGSHARE_PMID], uids).trimEnd();
    for (let end = 1; end < xml.length; end++) {
      thrown(() => links(xml.slice(0, end), [HIPS_PMID, FIGSHARE_PMID]));
    }
    expect(links(xml, [HIPS_PMID, FIGSHARE_PMID])).toEqual(['200246103', '200159114']);
  });

  it('is refused at every character of an ESummary body, inside a dropped sample list too', () => {
    const docs = HIPS_SERIES.slice(0, 2);
    const uids = docs.map((doc) => doc.uid);
    const xml = geoSummaryXml(docs.map(geoDocumentXml)).trimEnd();
    for (let end = 1; end < xml.length; end++) {
      thrown(() => summaries(xml.slice(0, end), uids, [HIPS_PMID]));
    }
    expect(summaries(xml, uids, [HIPS_PMID]).byPmid.get(HIPS_PMID)).toHaveLength(2);
  });
});
