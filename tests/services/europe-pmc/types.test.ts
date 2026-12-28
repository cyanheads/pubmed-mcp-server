/**
 * @fileoverview Tests for the Europe PMC hit rules both Europe PMC tools share:
 * full-text availability, `epmcFullTextId()`, which the Europe PMC tier of
 * `pubmed_fetch_fulltext` also uses, that tier's own rules for a Bookshelf
 * record, `epmcBookId()` and `epmcBookshelfUrl()`, the journal name, `epmcJournal()`, a
 * preprint's server, `epmcPreprintServer()`, its links to its published
 * version, `epmcVersionLinks()`, and the retraction, erratum, and
 * expression-of-concern notices linked to a record, `epmcNotices()`; and the
 * boundary schemas' reading of a `null` optional field as an absent one. The
 * tools' own suites prove only their wiring.
 * @module tests/services/europe-pmc/types.test
 */

import { describe, expect, it } from 'vitest';

import {
  EuropePmcLinksResponseSchema,
  type EuropePmcSearchHit,
  EuropePmcSearchResponseSchema,
  epmcBookId,
  epmcBookshelfUrl,
  epmcFullTextId,
  epmcJournal,
  epmcNotices,
  epmcPreprintServer,
  epmcVersionLinks,
} from '@/services/europe-pmc/types.js';
import {
  LITE_BODY,
  MED9500320_NOTICES,
  MED31844417_NOTICES,
  MED35536057_NOTICES,
  MED39624286_NOTICES,
  MED42085213_NOTICES,
  MED42382811_NOTICES,
  NO_ID_BODY,
  NOTICES_BODY,
  PMC_LOOKUP_BODY,
  recordedHit,
  recordedHits,
} from './_notice-fixtures.js';
import {
  MED32134616_BOOKSHELF,
  MED42000234_CORE,
  MED42962293_CORE,
  MED43044327_CORE,
  MED43044327_LINK,
  MED43044327_LITE,
  PPR697503_CORE,
  PPR1308370_CORE,
  PPR1367458_CORE,
  PPR1367458_LINK,
  PPR1367458_LITE,
} from './_preprint-fixtures.js';

const ids = (...fullTextId: string[]) => ({ fullTextIdList: { fullTextId } });

describe('epmcFullTextId', () => {
  /**
   * `inPMC` and `inEPMC` are set opposite to the answer on every row they
   * appear on: across a 68-record sample, both disagreed with whether
   * `fullTextXML` existed in each direction, and only `isOpenAccess` matched it.
   */
  it.each<[string, Partial<EuropePmcSearchHit>, string | undefined]>([
    [
      'an open-access preprint, by its own accession',
      { id: 'PPR1325930', source: 'PPR', isOpenAccess: 'Y', inPMC: 'N', ...ids('PPR1325930') },
      'PPR1325930',
    ],
    [
      'an open-access preprint Europe PMC does not mark in EPMC',
      { id: 'PPR9', source: 'PPR', isOpenAccess: 'Y', inEPMC: 'N', ...ids('PPR9') },
      'PPR9',
    ],
    [
      'an open-access MED record, by its PMCID',
      { id: '42', source: 'MED', pmcid: 'PMC42', isOpenAccess: 'Y', ...ids('PMC42') },
      'PMC42',
    ],
    [
      'a PMC deposit outside the open-access subset',
      {
        id: '42684012',
        source: 'MED',
        pmcid: 'PMC13536919',
        isOpenAccess: 'N',
        inPMC: 'Y',
        ...ids('PMC13536919'),
      },
      undefined,
    ],
    [
      'a preprint outside the open-access subset',
      { id: 'PPR7', source: 'PPR', isOpenAccess: 'N', inEPMC: 'Y', ...ids('PPR7') },
      undefined,
    ],
    [
      'an open-access record that lists no full-text id',
      { id: '43', source: 'MED', pmcid: 'PMC43', isOpenAccess: 'Y', inPMC: 'Y' },
      undefined,
    ],
    [
      'an open-access record whose full-text id list is empty',
      { id: '44', source: 'MED', pmcid: 'PMC44', isOpenAccess: 'Y', ...ids() },
      undefined,
    ],
    [
      'a record Europe PMC reports no open-access status for',
      { id: '45', source: 'MED', pmcid: 'PMC45', inPMC: 'Y', ...ids('PMC45') },
      undefined,
    ],
  ])('%s', (_label, hit, expected) => {
    expect(epmcFullTextId(hit as EuropePmcSearchHit)).toBe(expected);
  });
});

describe('a Bookshelf record (#382)', () => {
  const CHAPTER = { id: '28613623', source: 'MED', hasBook: 'Y', bookid: 'NBK430873' };
  const PAGE = 'https://www.ncbi.nlm.nih.gov/books/NBK430873/';

  /** Each hit with the id its `bookXML` is requested under, and its Bookshelf page. */
  it.each<
    [string, Partial<EuropePmcSearchHit>, { bookId?: string; fullTextId?: string; page?: string }]
  >([
    [
      'open access, by its PMID',
      { ...CHAPTER, isOpenAccess: 'Y' },
      { bookId: '28613623', page: PAGE },
    ],
    [
      'open access, by its accession when PubMed has no record of it',
      { ...CHAPTER, id: 'NBK5191', source: 'NBK', bookid: 'NBK5191', isOpenAccess: 'Y' },
      { bookId: 'NBK5191', page: 'https://www.ncbi.nlm.nih.gov/books/NBK5191/' },
    ],
    ['outside the open-access subset', { ...CHAPTER, isOpenAccess: 'N' }, { page: PAGE }],
    ['of no reported open-access status', { ...CHAPTER }, { page: PAGE }],
    [
      'with a full-text id of its own, which wins',
      { ...CHAPTER, isOpenAccess: 'Y', ...ids('PMC42') },
      { fullTextId: 'PMC42', page: PAGE },
    ],
    [
      'whose full-text id list is empty',
      { ...CHAPTER, isOpenAccess: 'Y', ...ids() },
      { bookId: '28613623', page: PAGE },
    ],
    [
      'that names no accession',
      { ...CHAPTER, bookid: undefined, isOpenAccess: 'Y' },
      { bookId: '28613623' },
    ],
    [
      'not flagged as a book, whatever else names one',
      { ...CHAPTER, hasBook: 'N', isOpenAccess: 'Y' },
      {},
    ],
    ['with no book flag at all', { ...CHAPTER, hasBook: undefined, isOpenAccess: 'Y' }, {}],
  ])('%s', (_label, fields, expected) => {
    const hit = fields as EuropePmcSearchHit;

    expect({
      bookId: epmcBookId(hit),
      fullTextId: epmcFullTextId(hit),
      page: epmcBookshelfUrl(hit),
    }).toEqual({
      bookId: expected.bookId,
      fullTextId: expected.fullTextId,
      page: expected.page,
    });
  });
});

describe('epmcJournal', () => {
  /** `journalInfo.journal` as a `core` result carries it. */
  const journal = (fields: Record<string, string>) => ({ journalInfo: { journal: fields } });

  /**
   * Rows mirror captured `core` and `lite` results for the same records: across
   * 300 records (100 MED, 100 PMC, 52 AGR, 48 PPR), `lite`'s `journalTitle`
   * equalled `medlineAbbreviation`, else `title`, on every one, while
   * `isoabbreviation` is absent on AGR records and `title` is the full name on
   * MED and PMC ones.
   */
  it.each<[string, Partial<EuropePmcSearchHit>, string | undefined]>([
    [
      'a lite result, by its journalTitle',
      { id: '42515993', source: 'MED', journalTitle: 'Otolaryngol Pol' },
      'Otolaryngol Pol',
    ],
    [
      'a core MED result, by its MEDLINE abbreviation rather than the full title',
      {
        id: '42515993',
        source: 'MED',
        ...journal({
          medlineAbbreviation: 'Otolaryngol Pol',
          title: 'Otolaryngologia polska = The Polish otolaryngology',
          isoabbreviation: 'Otolaryngol Pol',
        }),
      },
      'Otolaryngol Pol',
    ],
    [
      'a core AGR result whose MEDLINE abbreviation is cased apart from its title',
      {
        id: 'IND609457914',
        source: 'AGR',
        ...journal({
          medlineAbbreviation: 'Journal of phytopathology.',
          title: 'Journal of Phytopathology',
        }),
      },
      'Journal of phytopathology.',
    ],
    [
      'a core AGR result with no abbreviation, by its title',
      { id: 'IND608907408', source: 'AGR', ...journal({ title: 'Heliyon' }) },
      'Heliyon',
    ],
    [
      'a preprint, which carries no journal on either result type',
      { id: 'PPR1', source: 'PPR' },
      undefined,
    ],
    [
      'a journalInfo block with no journal in it',
      { id: '1', source: 'MED', journalInfo: {} },
      undefined,
    ],
    [
      'an empty MEDLINE abbreviation, by the title',
      { id: '2', source: 'AGR', ...journal({ medlineAbbreviation: '', title: 'Plant Science.' }) },
      'Plant Science.',
    ],
  ])('%s', (_label, hit, expected) => {
    expect(epmcJournal(hit as EuropePmcSearchHit)).toBe(expected);
  });
});

describe('epmcPreprintServer', () => {
  it.each<[string, object, string | undefined]>([
    ['a core preprint, by its publisher', PPR1367458_CORE, 'bioRxiv'],
    ['a lite preprint, which carries the publisher too', PPR1367458_LITE, 'bioRxiv'],
    ['a Research Square preprint', PPR1308370_CORE, 'Research Square'],
    /**
     * Europe PMC sends `bookOrReportDetails.publisher` on `MED` Bookshelf
     * records as well, where it names the book's publisher, not a server.
     */
    [
      'a MED Bookshelf record, whose publisher is a book publisher',
      MED32134616_BOOKSHELF,
      undefined,
    ],
    ['a MED record with no bookOrReportDetails', MED43044327_CORE, undefined],
    ['a preprint with no bookOrReportDetails', { id: 'PPR1', source: 'PPR' }, undefined],
    [
      'a preprint whose bookOrReportDetails names no publisher',
      { id: 'PPR2', source: 'PPR', bookOrReportDetails: { yearOfPublication: 2026 } },
      undefined,
    ],
    [
      'a preprint with an empty publisher',
      { id: 'PPR3', source: 'PPR', bookOrReportDetails: { publisher: '' } },
      undefined,
    ],
    [
      'a publisher carrying an encoded entity and padding, as display text',
      {
        id: 'PPR4',
        source: 'PPR',
        bookOrReportDetails: { publisher: ' Authorea &amp; Preprints\n' },
      },
      'Authorea & Preprints',
    ],
  ])('%s', (_label, hit, expected) => {
    expect(epmcPreprintServer(hit as EuropePmcSearchHit)).toBe(expected);
  });
});

describe('epmcVersionLinks', () => {
  it('reads a one-entry `Preprint of` list, collapsing the line break inside `reference`', () => {
    expect(epmcVersionLinks(PPR1367458_CORE as EuropePmcSearchHit)).toEqual([PPR1367458_LINK]);
  });

  it('reads a `Preprint in` link with no `reference` key at all', () => {
    const links = epmcVersionLinks(MED43044327_CORE as EuropePmcSearchHit);
    expect(links).toEqual([MED43044327_LINK]);
    expect(Object.keys(links[0] ?? {})).toEqual(['type', 'source', 'epmcId', 'note']);
  });

  it("keeps a Crossref link's note, and a reference's raw ampersand", () => {
    expect(epmcVersionLinks(PPR1308370_CORE as EuropePmcSearchHit)).toEqual([
      {
        type: 'Preprint of',
        source: 'MED',
        epmcId: '42993417',
        reference: 'Veterinary research communications. 2026 Nov;51(1):37',
        note: 'CrossRef Pre-print loader',
      },
    ]);
    expect(epmcVersionLinks(PPR697503_CORE as EuropePmcSearchHit)[0]?.reference).toBe(
      'Attention, perception & psychophysics. 2026 Nov;89(1):4',
    );
  });

  it('keeps only the preprint-type entry of a list that leads with `Update of`', () => {
    expect(epmcVersionLinks(MED42962293_CORE as EuropePmcSearchHit)).toEqual([
      {
        type: 'Preprint in',
        source: 'PPR',
        epmcId: 'PPR1212952',
        note: 'Link created based on a title-first author match',
      },
    ]);
  });

  it.each<[string, object]>([
    ['a list of erratum and retraction links only', MED42000234_CORE],
    ['a lite result, which carries no list', PPR1367458_LITE],
    ['a lite MED result', MED43044327_LITE],
    ['a MED Bookshelf record with neither field', MED32134616_BOOKSHELF],
    ['an empty list', { id: '1', source: 'MED', commentCorrectionList: { commentCorrection: [] } }],
    ['a list block with no entries', { id: '2', source: 'MED', commentCorrectionList: {} }],
    [
      '`Comment in`, `Retraction of`, and `Erratum for` entries',
      {
        id: '3',
        source: 'MED',
        commentCorrectionList: {
          commentCorrection: [
            { source: 'MED', id: '10', reference: 'N Engl J Med. 2022', type: 'Comment in' },
            { source: 'MED', id: '11', reference: 'Lancet. 2026', type: 'Retraction of' },
            { source: 'MED', id: '12', reference: 'BMJ. 2026', type: 'Erratum for' },
          ],
        },
      },
    ],
  ])('returns no links for %s', (_label, hit) => {
    expect(epmcVersionLinks(hit as EuropePmcSearchHit)).toEqual([]);
  });

  it('reads a one-entry list that arrives as a bare object, as `resultList.result` can', () => {
    const [entry] = PPR1367458_CORE.commentCorrectionList.commentCorrection;
    const hit = { ...PPR1367458_CORE, commentCorrectionList: { commentCorrection: entry } };
    expect(epmcVersionLinks(hit as EuropePmcSearchHit)).toEqual([PPR1367458_LINK]);
  });

  it('keeps every preprint link of a several-entry list, in Europe PMC order', () => {
    const hit = {
      id: '43085058',
      source: 'MED',
      commentCorrectionList: {
        commentCorrection: [
          { source: 'PPR', id: 'PPR1380698', type: 'Preprint in', orderIn: 10002 },
          { source: 'MED', id: '1', reference: 'x', type: 'Erratum for', orderIn: 1 },
          {
            source: 'MED',
            id: '2',
            reference: 'J  *Biol*\tChem.',
            note: 'CrossRef Pre-print loader',
            type: 'Preprint of',
            orderIn: 10001,
          },
        ],
      },
    };
    expect(epmcVersionLinks(hit as EuropePmcSearchHit)).toEqual([
      { type: 'Preprint in', source: 'PPR', epmcId: 'PPR1380698' },
      {
        type: 'Preprint of',
        source: 'MED',
        epmcId: '2',
        reference: 'J *Biol* Chem.',
        note: 'CrossRef Pre-print loader',
      },
    ]);
  });
});

describe('epmcNotices (#333)', () => {
  const hitWith = (...commentCorrection: object[]) =>
    ({
      id: '1',
      source: 'MED',
      commentCorrectionList: { commentCorrection },
    }) as EuropePmcSearchHit;
  const entry = (type: string) => ({ source: 'MED', id: '10', reference: 'Lancet. 2026', type });

  /**
   * Europe PMC writes NCBI's `RefType` split at its capitals (`Retraction in`,
   * `Retractedand republished in`), and the unsplit form on records first
   * indexed the same day. Every forward type sampled on 2026-12-05 was spaced,
   * on the subjects of notices indexed that week too; the rest are the same
   * names in the other spellings the comparison accepts.
   */
  it.each([
    ['Retraction in', 'RetractionIn'],
    ['Erratum in', 'ErratumIn'],
    ['Expression of concern in', 'ExpressionOfConcernIn'],
    ['Retractedand republished in', 'RetractedandRepublishedIn'],
    ['Corrected and republished in', 'CorrectedandRepublishedIn'],
    ['Retracted and republished in', 'RetractedandRepublishedIn'],
    ['RetractionIn', 'RetractionIn'],
    ['ErratumIn', 'ErratumIn'],
    ['ExpressionOfConcernIn', 'ExpressionOfConcernIn'],
    ['RetractedandRepublishedIn', 'RetractedandRepublishedIn'],
    ['CorrectedandRepublishedIn', 'CorrectedandRepublishedIn'],
    ['RETRACTION IN', 'RetractionIn'],
    ['erratum  in', 'ErratumIn'],
    [' Expression of\tconcern\nin ', 'ExpressionOfConcernIn'],
  ])('reads %j as %s', (type, expected) => {
    expect(epmcNotices(hitWith(entry(type)))).toEqual([
      { type: expected, source: 'MED', epmcId: '10', reference: 'Lancet. 2026' },
    ]);
  });

  /**
   * Every other type in the sample: links pointing the other way (this record is
   * the notice), `Republished in` (NCBI's `RepublishedIn`, outside the five),
   * comments, updates, reprints, preprint links — and near misses of the five.
   */
  it.each([
    'Preprint of',
    'Preprint in',
    'Erratum for',
    'ErratumFor',
    'Retraction of',
    'RetractionOf',
    'Expression of concern for',
    'ExpressionOfConcernFor',
    'Republished from',
    'Republished in',
    'RepublishedIn',
    'Comment in',
    'Comment on',
    'CommentOn',
    'Update of',
    'Update in',
    'Reprint of',
    'Reprint in',
    'Retractedand republished from',
    'Original report in',
    'Retraction',
    'Retraction in.',
    'Erratum-in',
    '',
  ])('reads no notice from %j', (type) => {
    expect(epmcNotices(hitWith(entry(type)))).toEqual([]);
  });

  it('reads none from a list of only excluded types, and none from an absent or empty list', () => {
    const excluded = ['Erratum for', 'ErratumFor', 'Republished in', 'Comment in', 'Update of'];
    expect(epmcNotices(hitWith(...excluded.map(entry)))).toEqual([]);
    expect(epmcNotices({ id: '2', source: 'MED' } as EuropePmcSearchHit)).toEqual([]);
    expect(epmcNotices(hitWith())).toEqual([]);
    expect(
      epmcNotices({ id: '3', source: 'MED', commentCorrectionList: {} } as EuropePmcSearchHit),
    ).toEqual([]);
  });

  it.each([
    ['MED 9500320, among 26 `Comment in` entries', NOTICES_BODY, '9500320', MED9500320_NOTICES],
    ['MED 35536057, without its `Republished in`', NOTICES_BODY, '35536057', MED35536057_NOTICES],
    ['MED 39624286', NOTICES_BODY, '39624286', MED39624286_NOTICES],
    ['MED 42382811, without its `Republished in`', NOTICES_BODY, '42382811', MED42382811_NOTICES],
    ['MED 31844417', NOTICES_BODY, '31844417', MED31844417_NOTICES],
    ['MED 31844417 answering a PMC lookup', PMC_LOOKUP_BODY, '31844417', MED31844417_NOTICES],
    ['MED 42085213, from an entry with no `id`', NO_ID_BODY, '42085213', MED42085213_NOTICES],
  ])('reads the recorded %s', (_label, body, id, expected) => {
    expect(epmcNotices(recordedHit(body, id))).toEqual(expected);
  });

  it('gives an entry with no `id` no `epmcId` key, and keeps its DOI-only reference', () => {
    const [notice] = epmcNotices(recordedHit(NO_ID_BODY, '42085213'));
    expect(Object.keys(notice ?? {})).toEqual(['type', 'source', 'reference']);
  });

  it('reads an empty `id` as no linked record', () => {
    const [notice] = epmcNotices(hitWith({ ...entry('Erratum in'), id: '' }));
    expect(notice).toEqual({ type: 'ErratumIn', source: 'MED', reference: 'Lancet. 2026' });
  });

  it('keeps the field order of a `versionLinks` entry', () => {
    const [notice] = epmcNotices(
      hitWith({ note: 'n', reference: 'r', id: '7', source: 'MED', type: 'Erratum in' }),
    );
    expect(Object.keys(notice ?? {})).toEqual(['type', 'source', 'epmcId', 'reference', 'note']);
  });

  it('reads a one-entry list that arrives as a bare object', () => {
    const hit = {
      id: '4',
      source: 'MED',
      commentCorrectionList: { commentCorrection: entry('Retraction in') },
    } as EuropePmcSearchHit;
    expect(epmcNotices(hit)).toEqual([
      { type: 'RetractionIn', source: 'MED', epmcId: '10', reference: 'Lancet. 2026' },
    ]);
  });

  it("collapses a reference's line break, decodes its entities, and keeps a note, as display text", () => {
    const hit = hitWith({
      source: 'MED',
      id: '42577679',
      reference: 'GMS J Med Educ. \n    2026 Aug 07;43(5):Doc70 &amp; Doc71.',
      note: ' Sentence “We conducted…” has been changed.\n',
      type: 'Erratum in',
    });
    expect(epmcNotices(hit)).toEqual([
      {
        type: 'ErratumIn',
        source: 'MED',
        epmcId: '42577679',
        reference: 'GMS J Med Educ. 2026 Aug 07;43(5):Doc70 & Doc71.',
        note: 'Sentence “We conducted…” has been changed.',
      },
    ]);
  });

  it('drops an empty reference and note rather than returning empty strings', () => {
    expect(epmcNotices(hitWith({ ...entry('Erratum in'), reference: '', note: ' ' }))).toEqual([
      { type: 'ErratumIn', source: 'MED', epmcId: '10' },
    ]);
  });

  it('reads no notices from a recorded lite page, which carries no list', () => {
    const hits = recordedHits(LITE_BODY);
    expect(hits).toHaveLength(3);
    expect(hits.map(epmcNotices)).toEqual([[], [], []]);
  });

  it('leaves versionLinks empty on every recorded record carrying notices', () => {
    const hits = [...recordedHits(NOTICES_BODY), ...recordedHits(NO_ID_BODY)];
    expect(hits).toHaveLength(6);
    expect(hits.map(epmcVersionLinks)).toEqual([[], [], [], [], [], []]);
  });
});

type Path = readonly (string | number)[];

/** A deep copy of `body` with the value at `path` replaced by `replacement`, or removed. */
function editAt(body: unknown, path: Path, replacement: null | 'remove'): unknown {
  const copy = structuredClone(body) as Record<string | number, unknown>;
  let node = copy;
  for (const key of path.slice(0, -1)) node = node[key] as Record<string | number, unknown>;
  const last = path[path.length - 1] as string | number;
  if (replacement === 'remove') delete node[last];
  else node[last] = replacement;
  return copy;
}

/** The value at `path`, `undefined` once a step is missing. */
function valueAt(value: unknown, path: Path): unknown {
  let node = value;
  for (const key of path) node = (node as Record<string | number, unknown> | undefined)?.[key];
  return node;
}

/** Table rows naming each path, so a failing row reads `resultList.result.0.doi`. */
const labeled = (paths: Path[]) => paths.map((path) => [path.join('.'), path] as const);

/**
 * Every optional field Europe PMC can send `null` in place of reads as absent,
 * on the hit, its comment-correction entries and nested blocks, and the
 * envelope: one `null` never fails a whole page, a record's readers answer as
 * if the field were missing, and no `null` is passed on. A required field stays
 * required, `null` included. (#334)
 */
describe('Europe PMC schemas read a null optional field as absent (#334)', () => {
  const HIT_PATH = ['resultList', 'result', 0] as const;
  const ENTRY_PATH = [...HIT_PATH, 'commentCorrectionList', 'commentCorrection'] as const;
  const SEARCH_BODY = {
    version: '6.9',
    hitCount: 1,
    nextCursorMark: 'AoE/abc',
    request: { queryString: '(EXT_ID:1 AND SRC:PPR)', resultType: 'core' },
    errCode: 0,
    errMsg: '',
    resultList: {
      result: [
        {
          id: 'PPR1',
          source: 'PPR',
          pmid: '1',
          pmcid: 'PMC1',
          doi: '10.1101/1',
          title: 'A title',
          authorString: 'Doe J.',
          journalTitle: 'J Lite',
          abstractText: 'An abstract.',
          pubYear: '2026',
          firstPublicationDate: '2026-01-02',
          license: 'cc by',
          isOpenAccess: 'Y',
          citedByCount: 3,
          fullTextIdList: { fullTextId: ['PPR1'] },
          hasBook: 'Y',
          bookid: 'NBK1',
          bookOrReportDetails: { publisher: 'bioRxiv' },
          journalInfo: { journal: { medlineAbbreviation: 'J Abbr', title: 'Journal' } },
          commentCorrectionList: {
            commentCorrection: [
              { type: 'Retraction in', source: 'MED', id: '2', reference: 'Ref', note: 'Note' },
              { type: 'Preprint of', source: 'MED', id: '3', reference: 'Pub', note: 'Link' },
            ],
          },
        },
      ],
    },
  };

  /** Every reader the tools run on a hit. */
  const readAll = (hit: EuropePmcSearchHit) => ({
    bookId: epmcBookId(hit),
    bookshelfUrl: epmcBookshelfUrl(hit),
    fullTextId: epmcFullTextId(hit),
    journal: epmcJournal(hit),
    preprintServer: epmcPreprintServer(hit),
    versionLinks: epmcVersionLinks(hit),
    notices: epmcNotices(hit),
  });

  it.each(
    labeled([
      ['hitCount'],
      ['nextCursorMark'],
      ['request'],
      ['request', 'queryString'],
      ['errCode'],
      ['errMsg'],
      ['resultList'],
      ['resultList', 'result'],
      [...HIT_PATH, 'pmid'],
      [...HIT_PATH, 'pmcid'],
      [...HIT_PATH, 'doi'],
      [...HIT_PATH, 'title'],
      [...HIT_PATH, 'authorString'],
      [...HIT_PATH, 'journalTitle'],
      [...HIT_PATH, 'abstractText'],
      [...HIT_PATH, 'pubYear'],
      [...HIT_PATH, 'firstPublicationDate'],
      [...HIT_PATH, 'license'],
      [...HIT_PATH, 'isOpenAccess'],
      [...HIT_PATH, 'citedByCount'],
      [...HIT_PATH, 'fullTextIdList'],
      [...HIT_PATH, 'fullTextIdList', 'fullTextId'],
      [...HIT_PATH, 'hasBook'],
      [...HIT_PATH, 'bookid'],
      [...HIT_PATH, 'bookOrReportDetails'],
      [...HIT_PATH, 'bookOrReportDetails', 'publisher'],
      [...HIT_PATH, 'journalInfo'],
      [...HIT_PATH, 'journalInfo', 'journal'],
      [...HIT_PATH, 'journalInfo', 'journal', 'medlineAbbreviation'],
      [...HIT_PATH, 'journalInfo', 'journal', 'title'],
      [...HIT_PATH, 'commentCorrectionList'],
      [...ENTRY_PATH],
      [...ENTRY_PATH, 0, 'id'],
      [...ENTRY_PATH, 0, 'reference'],
      [...ENTRY_PATH, 0, 'note'],
      [...ENTRY_PATH, 1, 'id'],
    ]),
  )('search: reads a null %s as absent', (_label, path) => {
    const parsed = EuropePmcSearchResponseSchema.safeParse(editAt(SEARCH_BODY, path, null));
    const absent = EuropePmcSearchResponseSchema.parse(editAt(SEARCH_BODY, path, 'remove'));

    expect(parsed.success).toBe(true);
    expect(valueAt(parsed.data, path)).toBeUndefined();
    expect(parsed.data).toEqual(absent);
    const hit = valueAt(parsed.data, HIT_PATH) as EuropePmcSearchHit | undefined;
    if (hit) expect(readAll(hit)).toEqual(readAll(valueAt(absent, HIT_PATH) as EuropePmcSearchHit));
  });

  it.each(
    labeled([
      [...HIT_PATH, 'id'],
      [...HIT_PATH, 'source'],
      [...ENTRY_PATH, 0, 'type'],
      [...ENTRY_PATH, 0, 'source'],
    ]),
  )('search: still rejects a null %s', (_label, path) => {
    expect(EuropePmcSearchResponseSchema.safeParse(editAt(SEARCH_BODY, path, null)).success).toBe(
      false,
    );
  });

  const LINKS_BODY = {
    version: '6.9',
    hitCount: 2,
    errCode: 0,
    errMsg: '',
    citationList: { citation: [{ id: '10', source: 'MED', pmid: '10', pubYear: 2020 }] },
    referenceList: { reference: [{ id: '11', source: 'MED', pmid: '11', pubYear: 1993 }] },
  };

  it.each(
    labeled([
      ['hitCount'],
      ['errCode'],
      ['errMsg'],
      ['citationList'],
      ['citationList', 'citation'],
      ['citationList', 'citation', 0, 'id'],
      ['citationList', 'citation', 0, 'source'],
      ['citationList', 'citation', 0, 'pmid'],
      ['referenceList'],
      ['referenceList', 'reference'],
      ['referenceList', 'reference', 0, 'id'],
      ['referenceList', 'reference', 0, 'source'],
      ['referenceList', 'reference', 0, 'pmid'],
    ]),
  )('citations/references: reads a null %s as absent', (_label, path) => {
    const parsed = EuropePmcLinksResponseSchema.safeParse(editAt(LINKS_BODY, path, null));

    expect(parsed.success).toBe(true);
    expect(valueAt(parsed.data, path)).toBeUndefined();
    expect(parsed.data).toEqual(
      EuropePmcLinksResponseSchema.parse(editAt(LINKS_BODY, path, 'remove')),
    );
  });

  it('passes a body without nulls through unchanged', () => {
    expect(EuropePmcSearchResponseSchema.parse(SEARCH_BODY)).toStrictEqual(SEARCH_BODY);
    expect(EuropePmcLinksResponseSchema.parse(LINKS_BODY)).toStrictEqual(LINKS_BODY);
  });
});
