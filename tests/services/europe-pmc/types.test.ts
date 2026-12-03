/**
 * @fileoverview Tests for the Europe PMC hit rules both Europe PMC tools share:
 * full-text availability, `epmcFullTextId()`, which the Europe PMC tier of
 * `pubmed_fetch_fulltext` also uses, the journal name, `epmcJournal()`, a
 * preprint's server, `epmcPreprintServer()`, and its links to its published
 * version, `epmcVersionLinks()` over `epmcCommentCorrections()`. The tools' own
 * suites prove only their wiring.
 * @module tests/services/europe-pmc/types.test
 */

import { describe, expect, it } from 'vitest';

import {
  type EuropePmcSearchHit,
  epmcCommentCorrections,
  epmcFullTextId,
  epmcJournal,
  epmcPreprintServer,
  epmcVersionLinks,
} from '@/services/europe-pmc/types.js';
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

describe('epmcCommentCorrections', () => {
  it('selects the entry types its caller names, in Europe PMC order, as the same link shape', () => {
    expect(
      epmcCommentCorrections(MED42000234_CORE as EuropePmcSearchHit, ['Retraction in']),
    ).toEqual([
      {
        type: 'Retraction in',
        source: 'MED',
        epmcId: '42315454',
        reference:
          'Psychiatry Res Neuroimaging. 2026 Oct;362:112268. doi: 10.1016/j.pscychresns.2026.112268.',
      },
      {
        type: 'Retraction in',
        source: 'MED',
        epmcId: '42527287',
        reference:
          'Psychiatry Res Neuroimaging. 2026 Dec;363:112287. doi: 10.1016/j.pscychresns.2026.112287.',
      },
    ]);
  });

  it('returns nothing when no entry carries a named type', () => {
    expect(
      epmcCommentCorrections(PPR1367458_CORE as EuropePmcSearchHit, ['Retraction in']),
    ).toEqual([]);
  });
});
