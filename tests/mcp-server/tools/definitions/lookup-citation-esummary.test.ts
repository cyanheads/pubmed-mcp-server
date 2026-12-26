/**
 * @fileoverview `pubmed_lookup_citation`'s match verification against real
 * ESummary bodies (#199, #201). Only the transport is faked: the real
 * `NcbiService`, `NcbiResponseHandler` and ESummary parser run, and the fake
 * endpoint answers in the format the request names — version 2.0 when it asks
 * for `version=2.0`, the version 1 DocSum otherwise — so a request for the wrong
 * format reaches the tool's output. Both response surfaces are read from the
 * assembled tool result.
 * @module tests/mcp-server/tools/definitions/lookup-citation-esummary.test
 */

import type { ContentBlock } from '@cyanheads/mcp-ts-core';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { createPacer } from '@cyanheads/mcp-ts-core/utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NcbiApiClient } from '@/services/ncbi/api-client.js';
import { NcbiResponseHandler } from '@/services/ncbi/response-handler.js';

import { textBlocks } from '../../../_helpers.js';
import {
  VERSION_PAIR_ESUMMARY_V1_XML,
  VERSION_PAIR_ESUMMARY_V2_XML,
} from '../../../services/ncbi/parsing/_book-fixtures.js';

const harness = vi.hoisted(() => ({ service: undefined as unknown }));

vi.mock('@/services/ncbi/ncbi-service.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/ncbi/ncbi-service.js')>();
  return { ...actual, getNcbiService: () => harness.service };
});

const { NcbiService } = await import('@/services/ncbi/ncbi-service.js');
const { lookupCitationTool } = await import(
  '@/mcp-server/tools/definitions/lookup-citation.tool.js'
);

/**
 * ECitMatch answers, keyed by `journal|year|volume|firstPage`. The 2026 Health
 * Technol Assess row and the Nature row are what ecitmatch.cgi returned live
 * for these fields; the other rows stand in for a match so the verification of
 * that record is pinned. Live ECitMatch answered `NOT_FOUND;INVALID_JOURNAL` to
 * every Bookshelf line tried (`genereviews|1993`, `genereviews|2018`, the NICE
 * book's title), and `NOT_FOUND` to the 2025 Health Technol Assess line. It
 * matched `nurs times|2006|102|35` to 17212296 and answered `NOT_FOUND` to the
 * 2007 and 2005 lines, which stand in for a match here. It matched
 * `j plan educ res|43|525` to 38883690 dated 2020 or 2023, and `endoscopy|55|C14`
 * to 39701556 dated 2023; their other years answered `NOT_FOUND` and stand in for
 * a match here, as do the PLoS One and `undated j` lines.
 */
const ECITMATCH_PMIDS: Record<string, string> = {
  'health technol assess|2026|30|1': '42474064',
  'health technol assess|2025|30|1': '42474064',
  'nature|2015|526|68': '26432245',
  'genereviews|1993||': '20301340',
  'genereviews|2018||': '20301340',
  'nice technology appraisal guidance|2024||': '40825089',
  'withdrawn j|2001|1|1': '99999999',
  'nurs times|2006|102|35': '17212296',
  'nurs times|2007|102|35': '17212296',
  'nurs times|2005|102|35': '17212296',
  'j plan educ res|2020|43|525': '38883690',
  'j plan educ res|2021|43|525': '38883690',
  'j plan educ res|2023|43|525': '38883690',
  'endoscopy|2022|55|C14': '39701556',
  'endoscopy|2023|55|C14': '39701556',
  'endoscopy|2024|55|C14': '39701556',
  'plos one|2020|15|e0244611': '33383578',
  'plos one|2021|15|e0244611': '33383578',
  'undated j|2020|1|1': '99999998',
  'undated j|2023|1|1': '99999998',
  'med sci sports exerc|2014|46|1359': '24389522',
  'eur heart j|2017|38|3211': '28369481',
  'nature|1953|171|737': '13054692',
  'bmc neurol|2020|20|84': '32145744',
  'lancet|2016|388|1159': '27650091',
  'ir j psychol med|2021|38|9': '33715646',
  'eur stroke j|2018|3|22': '31008334',
  'roster j|2020|1|1': '99999997',
};

/** How version 2.0 answers a UID it holds no record for, verbatim from a live response. */
const UNKNOWN_UID_V2_RECORD =
  '<DocumentSummary uid = "99999999"><error>cannot get document summary</error></DocumentSummary>';

/**
 * 17212296's version 2.0 record, fetched 2026-11-10 and trimmed to the fields
 * verification reads: a weekly issue dated `2006 Dec 12-2007 Jan 1`. (#293)
 */
const WEEKLY_ISSUE_V2_RECORD =
  '<DocumentSummary uid = "17212296"><PubDate>2006 Dec 12-2007 Jan 1</PubDate><EPubDate/><Source>Nurs Times</Source><Authors><Author><Name>Coad J</Name><AuthType>Author</AuthType><ClusterID/></Author><Author><Name>Hardicre J</Name><AuthType>Author</AuthType><ClusterID/></Author><Author><Name>Devitt P</Name><AuthType>Author</AuthType><ClusterID/></Author></Authors><Title>How to search for and use \'grey literature\' in research.</Title><DocType>citation</DocType><DocDate/></DocumentSummary>';

const datedRecord = (
  uid: string,
  pubDate: string,
  epubDate: string,
  source: string,
  name: string,
) =>
  `<DocumentSummary uid = "${uid}"><PubDate>${pubDate}</PubDate><EPubDate>${epubDate}</EPubDate><Source>${source}</Source><Authors><Author><Name>${name}</Name><AuthType>Author</AuthType><ClusterID/></Author></Authors><DocType>citation</DocType><DocDate/></DocumentSummary>`;

/**
 * Records dated by print and online publication, their `PubDate` and `EPubDate`
 * as ESummary returned them 2026-12-14: online three years before print, online
 * a year after print, and online only, where `PubDate` is the issue's bare year.
 * 99999998 is made up: ESummary gave a `PubDate` on every record read, so a date
 * the parser cannot read stands for a missing one. (#356)
 */
const ELECTRONIC_DATE_V2_RECORDS: [uid: string, record: string][] = [
  ['38883690', datedRecord('38883690', '2023 Sep', '2020 Feb 18', 'J Plan Educ Res', 'Boeing G')],
  ['39701556', datedRecord('39701556', '2023 Dec', '2024 Dec 19', 'Endoscopy', 'Maisterra S')],
  ['33383578', datedRecord('33383578', '2020', '2020 Dec 31', 'PLoS One', 'Holcombe AO')],
  ['99999998', datedRecord('99999998', 'Undated', '2020 Feb 18', 'Undated J', 'Boeing G')],
];

/** A version 2.0 record with these authors; `*` before a name marks a collective one. */
const rosterRecord = (uid: string, pubDate: string, source: string, names: readonly string[]) =>
  `<DocumentSummary uid = "${uid}"><PubDate>${pubDate}</PubDate><EPubDate/><Source>${source}</Source><Authors>${names
    .map(
      (name) =>
        `<Author><Name>${name.replace(/^\*/, '')}</Name><AuthType>${name.startsWith('*') ? 'CollectiveName' : 'Author'}</AuthType><ClusterID/></Author>`,
    )
    .join('')}</Authors><DocType>citation</DocType><DocDate/></DocumentSummary>`;

/**
 * Records with the author rosters #364 reproduces on, as ESummary returned them
 * 2026-12-22, trimmed to the fields verification reads.
 */
const SURNAME_V2_RECORDS: [uid: string, record: string][] = [
  [
    '24389522',
    rosterRecord('24389522', '2014 Jul', 'Med Sci Sports Exerc', [
      'van der Berg JD',
      'Bosma H',
      'Caserotti P',
      'Eiriksdottir G',
      'Arnardottir NY',
      'Martin KR',
      'Brychta RJ',
      'Chen KY',
      'Sveinsson T',
      'Johannsson E',
      'Launer LJ',
      'Gudnason V',
      'Jonsson PV',
      'Stehouwer CD',
      'Harris TB',
      'Koster A',
    ]),
  ],
  [
    '28369481',
    rosterRecord('28369481', '2017 Nov 14', 'Eur Heart J', [
      'van den Berg MJ',
      'Bhatt DL',
      'Kappelle LJ',
      'de Borst GJ',
      'Cramer MJ',
      'van der Graaf Y',
      'Steg PG',
      'Visseren FLJ',
      '*SMART study group',
      '*REACH Registry investigators',
    ]),
  ],
  ['13054692', rosterRecord('13054692', '1953 Apr 25', 'Nature', ['WATSON JD', 'CRICK FH'])],
  [
    '32145744',
    rosterRecord('32145744', '2020 Mar 7', 'BMC Neurol', [
      'Müller K',
      'Fröhlich S',
      'Germano AMC',
      'Kondragunta J',
      'Agoitia Hurtado MFDC',
      'Rudisch J',
      'Schmidt D',
      'Hirtz G',
      'Stollmann P',
      'Voelcker-Rehage C',
    ]),
  ],
  ['27650091', rosterRecord('27650091', '2016 Sep 17', 'Lancet', ["O'Brien JM"])],
  [
    '33715646',
    rosterRecord('33715646', '2021 Mar', 'Ir J Psychol Med', [
      'Murphy V',
      'Hallahan B',
      "O' Connell H",
      'Wright B',
      'Kelly BD',
      'Gulati G',
      'Shankar R',
    ]),
  ],
  [
    '31008334',
    rosterRecord('31008334', '2018 Mar', 'Eur Stroke J', [
      'Berge E',
      'Ford GA',
      'Stapf C',
      'Al-Shahi Salman R',
      'Fischer U',
      'Coveney S',
      'Weimar C',
      'Arnold M',
      'Arsovska A',
      'Lemmens R',
      'Nederkoorn PJ',
      'Kelly PJ',
    ]),
  ],
];

/** The authors 99999997, a made-up record, is served with; each test sets its own. */
let madeUpRoster: readonly string[] = [];

/** ecitmatch.cgi: one row per submitted line, the line echoed with its outcome appended. */
function ecitmatchAnswer(bdata: string): string {
  return bdata
    .split('\r')
    .map((line) => {
      const [journal = '', year = '', volume = '', firstPage = ''] = line.split('|');
      const pmid = ECITMATCH_PMIDS[`${journal.toLowerCase()}|${year}|${volume}|${firstPage}`];
      return `${line}${pmid ?? 'NOT_FOUND;INVALID_JOURNAL'}`;
    })
    .join('\n');
}

const V2_RECORD = /<DocumentSummary uid = "(\d+)">[\s\S]*?<\/DocumentSummary>/g;
const V1_RECORD = /<DocSum><Id>(\d+)<\/Id>[\s\S]*?<\/DocSum>/g;

/**
 * esummary.fcgi: the requested PMIDs, in request order, in the format the
 * request names. In version 2.0, 99999999 answers with the error record
 * ESummary returns for a UID it cannot summarize, 99999997 with {@link madeUpRoster},
 * and 17212296, the {@link ELECTRONIC_DATE_V2_RECORDS}, and the {@link SURNAME_V2_RECORDS}
 * with their own records; any other PMID the fixtures do not hold is left out.
 */
function esummaryAnswer(params: { id?: string; version?: string }): string {
  const v2 = params.version === '2.0';
  const xml = v2 ? VERSION_PAIR_ESUMMARY_V2_XML : VERSION_PAIR_ESUMMARY_V1_XML;
  const records = new Map(
    [...xml.matchAll(v2 ? V2_RECORD : V1_RECORD)].map((m) => [m[1] as string, m[0]]),
  );
  if (v2) {
    records.set('99999999', UNKNOWN_UID_V2_RECORD);
    records.set('17212296', WEEKLY_ISSUE_V2_RECORD);
    for (const [uid, record] of [...ELECTRONIC_DATE_V2_RECORDS, ...SURNAME_V2_RECORDS]) {
      records.set(uid, record);
    }
    records.set('99999997', rosterRecord('99999997', '2020', 'Roster J', madeUpRoster));
  }
  const head = xml.slice(0, xml.search(v2 ? /<DocumentSummary uid/ : /<DocSum>/));
  const body = (params.id ?? '')
    .split(',')
    .map((id) => records.get(id) ?? '')
    .join('');
  return `${head}${body}${v2 ? '</DocumentSummarySet></eSummaryResult>' : '</eSummaryResult>'}`;
}

const makeRequest = vi.fn(async (endpoint: string, params: Record<string, string>) => {
  if (endpoint === 'ecitmatch.cgi') return ecitmatchAnswer(String(params.bdata));
  if (endpoint === 'esummary') return esummaryAnswer(params);
  throw new Error(`unmocked request: ${endpoint}`);
});

const esummaryRequests = () =>
  makeRequest.mock.calls.filter(([endpoint]) => endpoint === 'esummary').map(([, p]) => p);

type LookupResult = {
  key: string;
  pmid?: string;
  matched: boolean;
  status: string;
  matchedFirstAuthor?: string;
  warnings?: { code: string; message: string }[];
};

const call = (citations: unknown[]) =>
  runToolContract(lookupCitationTool, { citations } as never).then((result) => ({
    structured: result.structuredContent as {
      results: LookupResult[];
      totalMatched: number;
      totalSubmitted: number;
      totalWarnings: number;
    },
    text: textBlocks(result.content as ContentBlock[])
      .map((b) => b.text)
      .join('\n'),
    isError: result.isError,
  }));

beforeEach(() => {
  makeRequest.mockClear();
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('unmocked fetch')));
  harness.service = new NcbiService(
    { makeRequest } as unknown as NcbiApiClient,
    createPacer({ name: 'ncbi-test' }),
    new NcbiResponseHandler(),
    0,
    60_000,
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const CHAPTER = { journal: 'GeneReviews', authorName: 'bird td', key: 'chapter' };
const KGP = {
  journal: 'Nature',
  year: '2015',
  volume: '526',
  firstPage: '68',
  key: 'kgp',
};
const HTA = { journal: 'Health Technol Assess', volume: '30', firstPage: '1' };

describe('pubmed_lookup_citation reads ESummary 2.0', () => {
  it('asks once for every matched PMID in the 2.0 XML format', async () => {
    await call([
      { ...HTA, year: '2026', key: 'a' },
      { ...KGP, authorName: 'auton a' },
      { ...HTA, year: '2026', key: 'b' },
      { journal: 'Unknown J', year: '2000', key: 'miss' },
    ]);

    expect(esummaryRequests()).toEqual([
      { db: 'pubmed', version: '2.0', retmode: 'xml', id: '42474064,26432245' },
    ]);
  });

  it('leaves a PMID ESummary cannot summarize unverified without failing its batch-mates', async () => {
    const result = await call([
      { journal: 'Withdrawn J', year: '2001', volume: '1', firstPage: '1', authorName: 'x y' },
      { ...KGP, authorName: 'auton a' },
    ]);

    expect(result.isError).toBeFalsy();
    expect(result.structured.results).toEqual([
      { key: '1', matched: true, status: 'matched', pmid: '99999999' },
      {
        key: 'kgp',
        matched: true,
        status: 'matched',
        pmid: '26432245',
        matchedFirstAuthor: '1000 Genomes Project Consortium',
      },
    ]);
    expect(result.text).toContain(
      '### 1 · 1\n**PMID:** 99999999\n**Status:** Matched\n**Next Step:** PMID is ready',
    );
    expect(result.text).not.toContain('cannot get document summary');
  });

  it('asks ESummary nothing when no citation matched', async () => {
    const result = await call([{ journal: 'Unknown J', year: '2000', authorName: 'smith j' }]);

    expect(result.structured.totalMatched).toBe(0);
    expect(esummaryRequests()).toEqual([]);
  });
});

/**
 * The controls below are pinned to the output the tool produced while it asked
 * for the version 1 format, captured against these same fixtures and compared
 * as serialized JSON and text, so a changed value or key order fails.
 */
describe('records with no consortium author and no chapter date are unchanged', () => {
  it('a journal match: verified author, author mismatch, year mismatch', async () => {
    const result = await call([
      { ...HTA, year: '2026', authorName: 'lall r', key: 'verified' },
      { ...HTA, year: '2026', authorName: 'nobody x', key: 'author-off' },
      { ...HTA, year: '2025', authorName: 'smyth ma', key: 'year-off' },
    ]);
    const authorMessage =
      'Queried author "nobody x" not found in the matched article\'s 13-author roster (Smyth MA, Noordali H, Lall R, et al.). ECitMatch weights journal+volume+page and may return a PMID whose authors disagree with the query — verify before using this PMID.';
    // PubDate "2026 Jul", read at its month precision (#293)
    const yearMessage =
      'Queried year "2025" does not match matched article year "2026" (pubDate 2026-07). ECitMatch tolerates year disagreement — verify before using this PMID.';
    const matched = { pmid: '42474064', matched: true, status: 'matched' };

    expect(JSON.stringify(result.structured)).toBe(
      JSON.stringify({
        results: [
          { key: 'verified', ...matched, matchedFirstAuthor: 'Smyth MA' },
          {
            key: 'author-off',
            ...matched,
            matchedFirstAuthor: 'Smyth MA',
            warnings: [{ code: 'author_mismatch', message: authorMessage }],
          },
          {
            key: 'year-off',
            ...matched,
            matchedFirstAuthor: 'Smyth MA',
            warnings: [{ code: 'year_mismatch', message: yearMessage }],
          },
        ],
        totalMatched: 3,
        totalSubmitted: 3,
        totalWarnings: 2,
      }),
    );
    expect(result.text).toBe(
      [
        '## Citation Lookup Results',
        '**Matched:** 3/3',
        '**Warnings:** 2',
        '',
        '### 1 · verified',
        '**PMID:** 42474064',
        '**First Author:** Smyth MA',
        '**Status:** Matched',
        '**Next Step:** PMID is ready for downstream PubMed fetch or citation tools.',
        '',
        '### 2 · author-off',
        '**PMID:** 42474064',
        '**First Author:** Smyth MA',
        '**Warnings:**',
        `- [author_mismatch] ${authorMessage}`,
        '**Status:** Matched',
        '**Next Step:** author_mismatch detected — confirm this PMID is the intended article before citing. ECitMatch weights journal+volume+page and can resolve despite author/year disagreement.',
        '',
        '### 3 · year-off',
        '**PMID:** 42474064',
        '**First Author:** Smyth MA',
        '**Warnings:**',
        `- [year_mismatch] ${yearMessage}`,
        '**Status:** Matched',
        '**Next Step:** year_mismatch detected — confirm this PMID is the intended article before citing. ECitMatch weights journal+volume+page and can resolve despite author/year disagreement.',
      ].join('\n'),
    );
  });

  it('a whole-book match: no contributors, dated by its PubDate', async () => {
    const result = await call([
      {
        journal: 'NICE technology appraisal guidance',
        year: '2024',
        authorName: 'smith j',
        key: 'book',
      },
    ]);
    const yearMessage =
      'Queried year "2024" does not match matched article year "2025" (pubDate 2025-07-02). ECitMatch tolerates year disagreement — verify before using this PMID.';

    expect(JSON.stringify(result.structured)).toBe(
      JSON.stringify({
        results: [
          {
            key: 'book',
            pmid: '40825089',
            matched: true,
            status: 'matched',
            warnings: [{ code: 'year_mismatch', message: yearMessage }],
          },
        ],
        totalMatched: 1,
        totalSubmitted: 1,
        totalWarnings: 1,
      }),
    );
    expect(result.text).toBe(
      [
        '## Citation Lookup Results',
        '**Matched:** 1/1',
        '**Warnings:** 1',
        '',
        '### 1 · book',
        '**PMID:** 40825089',
        '**Warnings:**',
        `- [year_mismatch] ${yearMessage}`,
        '**Status:** Matched',
        '**Next Step:** year_mismatch detected — confirm this PMID is the intended article before citing. ECitMatch weights journal+volume+page and can resolve despite author/year disagreement.',
      ].join('\n'),
    );
  });
});

describe('a matched Bookshelf chapter is year-checked against its own date (#199)', () => {
  it('flags a query dated by the book against the chapter revision, on both surfaces', async () => {
    const result = await call([{ ...CHAPTER, year: '1993' }]);
    const message =
      'Queried year "1993" does not match matched article year "2018" (pubDate 2018-12-20). ECitMatch tolerates year disagreement — verify before using this PMID.';

    expect(result.isError).toBeFalsy();
    expect(result.structured).toEqual({
      results: [
        {
          key: 'chapter',
          matched: true,
          status: 'matched',
          pmid: '20301340',
          matchedFirstAuthor: 'Bird TD',
          warnings: [{ code: 'year_mismatch', message }],
        },
      ],
      totalMatched: 1,
      totalSubmitted: 1,
      totalWarnings: 1,
    });
    expect(result.text).toContain(`**Warnings:**\n- [year_mismatch] ${message}`);
    expect(result.text).toContain('**Next Step:** year_mismatch detected');
  });

  it('accepts a query dated by the chapter revision, on both surfaces', async () => {
    const result = await call([{ ...CHAPTER, year: '2018' }]);

    expect(result.structured.results).toEqual([
      {
        key: 'chapter',
        matched: true,
        status: 'matched',
        pmid: '20301340',
        matchedFirstAuthor: 'Bird TD',
      },
    ]);
    expect(result.structured.totalWarnings).toBe(0);
    expect(result.text).not.toContain('year_mismatch');
    expect(result.text).toContain(
      '**First Author:** Bird TD\n**Status:** Matched\n**Next Step:** PMID is ready',
    );
  });
});

describe('a match dated by a range is year-checked against either end (#293)', () => {
  const WEEKLY = {
    journal: 'Nurs Times',
    volume: '102',
    firstPage: '35',
    authorName: 'coad j',
    key: 'weekly',
  };

  it.each([
    ['start', '2006'],
    ['end', '2007'],
  ])("accepts a query dated by the range's %s year, on both surfaces", async (_end, year) => {
    const result = await call([{ ...WEEKLY, year }]);

    expect(result.structured.results).toEqual([
      {
        key: 'weekly',
        matched: true,
        status: 'matched',
        pmid: '17212296',
        matchedFirstAuthor: 'Coad J',
      },
    ]);
    expect(result.structured.totalWarnings).toBe(0);
    expect(result.text).not.toContain('year_mismatch');
    expect(result.text).toContain(
      '**First Author:** Coad J\n**Status:** Matched\n**Next Step:** PMID is ready',
    );
  });

  it('flags a query dated outside the range, naming both of its years, on both surfaces', async () => {
    const result = await call([{ ...WEEKLY, year: '2005' }]);
    const message =
      'Queried year "2005" does not match matched article year "2006/2007" (pubDate 2006-12-12/2007-01-01). ECitMatch tolerates year disagreement — verify before using this PMID.';

    expect(result.structured.results[0]?.warnings).toEqual([{ code: 'year_mismatch', message }]);
    expect(result.structured.totalWarnings).toBe(1);
    expect(result.text).toContain(`**Warnings:**\n- [year_mismatch] ${message}`);
    expect(result.text).toContain('**Next Step:** year_mismatch detected');
  });
});

describe('a match is year-checked against its print and its electronic date (#356)', () => {
  const PLANNING = { journal: 'J Plan Educ Res', volume: '43', firstPage: '525' };
  const ENDOSCOPY = { journal: 'Endoscopy', volume: '55', firstPage: 'C14' };
  const PLOS = { journal: 'PLoS One', volume: '15', firstPage: 'e0244611' };
  const UNDATED = { journal: 'Undated J', volume: '1', firstPage: '1' };

  it.each([
    ['the electronic year, before print', { ...PLANNING, year: '2020' }],
    ['the print year', { ...PLANNING, year: '2023' }],
    ['the electronic year, after print', { ...ENDOSCOPY, year: '2024' }],
    ['the print year, before the electronic one', { ...ENDOSCOPY, year: '2023' }],
    ['the one year an online-only record has', { ...PLOS, year: '2020' }],
    ['the electronic year, where no print date reads', { ...UNDATED, year: '2020' }],
    ['any other year, where no print date reads to compare', { ...UNDATED, year: '2023' }],
  ])('accepts %s, on both surfaces', async (_label, citation) => {
    const result = await call([citation]);

    expect(result.structured.results[0]).toMatchObject({ matched: true, status: 'matched' });
    expect(result.structured.results[0]).not.toHaveProperty('warnings');
    expect(result.structured.totalWarnings).toBe(0);
    expect(result.text).not.toContain('year_mismatch');
    expect(result.text).toContain('**Next Step:** PMID is ready');
  });

  it.each([
    [
      'between the two',
      { ...PLANNING, year: '2021' },
      'Queried year "2021" does not match matched article year "2023" (pubDate 2023-09, epubDate 2020-02-18).',
    ],
    [
      'before both',
      { ...ENDOSCOPY, year: '2022' },
      'Queried year "2022" does not match matched article year "2023" (pubDate 2023-12, epubDate 2024-12-19).',
    ],
    [
      'off an online-only record',
      { ...PLOS, year: '2021' },
      'Queried year "2021" does not match matched article year "2020" (pubDate 2020, epubDate 2020-12-31).',
    ],
  ])('flags a year %s, naming both dates, on both surfaces', async (_label, citation, opening) => {
    const result = await call([citation]);
    const message = `${opening} ECitMatch tolerates year disagreement — verify before using this PMID.`;

    expect(result.structured.results[0]?.warnings).toEqual([{ code: 'year_mismatch', message }]);
    expect(result.structured.totalWarnings).toBe(1);
    expect(result.text).toContain(`**Warnings:**\n- [year_mismatch] ${message}`);
    expect(result.text).toContain('**Next Step:** year_mismatch detected');
  });

  it('still checks the author on a match the electronic year clears', async () => {
    const result = await call([{ ...PLANNING, year: '2020', authorName: 'nobody x' }]);

    expect(result.structured.results[0]?.warnings?.map((w) => w.code)).toEqual(['author_mismatch']);
  });
});

describe('a consortium author is on the verification roster (#201)', () => {
  it('names the consortium first author and verifies a query naming it, on both surfaces', async () => {
    const result = await call([{ ...KGP, authorName: '1000 Genomes Project Consortium' }]);

    expect(result.structured.results).toEqual([
      {
        key: 'kgp',
        matched: true,
        status: 'matched',
        pmid: '26432245',
        matchedFirstAuthor: '1000 Genomes Project Consortium',
      },
    ]);
    expect(result.structured.totalWarnings).toBe(0);
    expect(result.text).toContain(
      '### 1 · kgp\n**PMID:** 26432245\n**First Author:** 1000 Genomes Project Consortium\n**Status:** Matched',
    );
    expect(result.text).not.toContain('author_mismatch');
  });

  it('reports the consortium in the roster of a mismatch, on both surfaces', async () => {
    const result = await call([{ ...KGP, authorName: 'nobody x' }]);
    const message =
      'Queried author "nobody x" not found in the matched article\'s 11-author roster (1000 Genomes Project Consortium, Auton A, Brooks LD, et al.). ECitMatch weights journal+volume+page and may return a PMID whose authors disagree with the query — verify before using this PMID.';

    expect(result.structured.results[0]?.warnings).toEqual([{ code: 'author_mismatch', message }]);
    expect(result.text).toContain(`- [author_mismatch] ${message}`);
  });

  it('still verifies a named person on the same roster', async () => {
    const result = await call([{ ...KGP, authorName: 'abecasis gr' }]);

    expect(result.structured.results[0]?.warnings).toBeUndefined();
    expect(result.structured.results[0]?.matchedFirstAuthor).toBe(
      '1000 Genomes Project Consortium',
    );
  });
});

describe('the queried author is checked by surname, not by first word (#364)', () => {
  const SPORTS = { journal: 'Med Sci Sports Exerc', year: '2014', volume: '46', firstPage: '1359' };
  const HEART = { journal: 'Eur Heart J', year: '2017', volume: '38', firstPage: '3211' };
  const DNA = { journal: 'Nature', year: '1953', volume: '171', firstPage: '737' };
  const NEUROL = { journal: 'BMC Neurol', year: '2020', volume: '20', firstPage: '84' };
  const LANCET = { journal: 'Lancet', year: '2016', volume: '388', firstPage: '1159' };
  const PSYCHOL = { journal: 'Ir J Psychol Med', year: '2021', volume: '38', firstPage: '9' };
  const STROKE = { journal: 'Eur Stroke J', year: '2018', volume: '3', firstPage: '22' };
  const ROSTER = { journal: 'Roster J', year: '2020', volume: '1', firstPage: '1' };

  it.each([
    [
      'van Dijk PA',
      SPORTS,
      'Queried author "van Dijk PA" not found in the matched article\'s 16-author roster (van der Berg JD, Bosma H, Caserotti P, et al.).',
    ],
    [
      'de Wit HM',
      HEART,
      'Queried author "de Wit HM" not found in the matched article\'s 10-author roster (van den Berg MJ, Bhatt DL, Kappelle LJ, et al.).',
    ],
  ])('flags %s for a shared particle, on both surfaces', async (authorName, citation, opening) => {
    const result = await call([{ ...citation, authorName }]);
    const message = `${opening} ECitMatch weights journal+volume+page and may return a PMID whose authors disagree with the query — verify before using this PMID.`;

    expect(result.structured.results[0]?.warnings).toEqual([{ code: 'author_mismatch', message }]);
    expect(result.structured.totalWarnings).toBe(1);
    expect(result.text).toContain(`**Warnings:**\n- [author_mismatch] ${message}`);
    expect(result.text).toContain('**Next Step:** author_mismatch detected');
  });

  it.each([
    ['Watson, J', DNA],
    ['James Watson', DNA],
    ['Muller K', NEUROL],
    ['O’Brien JM', LANCET],
    ["O'Connell H", PSYCHOL],
    ['Al-Shahi R', STROKE],
    ['SMART study group', HEART],
  ])('accepts %s, on both surfaces', async (authorName, citation) => {
    const result = await call([{ ...citation, authorName }]);

    expect(result.structured.results[0]).toMatchObject({ matched: true, status: 'matched' });
    expect(result.structured.results[0]).not.toHaveProperty('warnings');
    expect(result.structured.totalWarnings).toBe(0);
    expect(result.text).not.toContain('author_mismatch');
    expect(result.text).toContain('**Next Step:** PMID is ready');
  });

  it('sends ECitMatch the author as the caller wrote it', async () => {
    await call([{ ...LANCET, authorName: 'O’Brien JM' }]);

    const bdata = makeRequest.mock.calls.find(([endpoint]) => endpoint === 'ecitmatch.cgi')?.[1];
    expect(bdata?.bdata).toMatch(/^Lancet\|2016\|388\|1159\|O’Brien JM\|/);
  });

  /** The warning codes for `authorName` against an article by `names`. */
  const codesFor = async (authorName: string, names: readonly string[]) => {
    madeUpRoster = names;
    const result = await call([{ ...ROSTER, authorName }]);
    expect(result.isError).toBeFalsy();
    const codes = result.structured.results[0]?.warnings?.map((w) => w.code) ?? [];
    expect(result.text.includes('- [author_mismatch] ')).toBe(codes.includes('author_mismatch'));
    return codes;
  };

  it.each([
    // The record's own form, and the letter case a citation database wants.
    ['van der Berg JD', ['van der Berg JD']],
    ['mann bj', ['Mann BJ']],
    ['VAN DER BERG, J.D.', ['van der Berg JD']],
    ['VAN OYE E', ['van Oye E']],
    ['van Oye E', ['VAN OYE E']],
    ['Theresia', ['Theresia']],
    ['Le LN', ['Le LN']],
    ['O YH', ['O YH']],
    // The surname first, however the given name follows.
    ['Watson, J', ['WATSON JD']],
    ['Watson,James D.', ['WATSON JD']],
    ['Watson', ['WATSON JD']],
    ['Watson et al.', ['WATSON JD']],
    // The given name first.
    ['James Watson', ['WATSON JD']],
    ['J. D. Watson', ['WATSON JD']],
    ['J.D.Watson', ['WATSON JD']],
    ['wei li', ['Li W']],
    ['J. D. van der Berg', ['van der Berg JD']],
    ['Ramón García-López', ['Garcia Lopez R']],
    // Diacritics, composed or not, and letters that have no decomposition.
    ['Muller K', ['Müller K']],
    ['Mu\u0308ller K', ['Müller K']],
    ['MÜLLER K', ['Muller K']],
    ['Sorensen P', ['Sørensen P']],
    ['Walesa L', ['Wałęsa L']],
    ['Weiss A', ['Weiß A']],
    ['WEIẞ A', ['Weiss A']],
    ['Naess O', ['Næss O']],
    ['Coeur J', ['Cœur J']],
    ['Dordevic D', ['Đorđević D']],
    ['Thordarson G', ['Þórðarson G']],
    ['Yildiz M', ['Yıldız M']],
    ['YILDIZ M', ['Yıldız M']],
    ['İnan M', ['Inan M']],
    ['Əliyev E', ['Aliyev E']],
    ['Ŋuyen T', ['Nuyen T']],
    // Apostrophes, a space after one, and a surname that ends in one.
    ['O’Brien JM', ["O'Brien JM"]],
    ['O´Brien JM', ["O'Brien JM"]],
    ['OBrien JM', ["O'Brien JM"]],
    ["O'Connell H", ["O' Connell H"]],
    ['H. O’ Connell', ["O' Connell H"]],
    ["O' Connell H", ["O'Connell H"]],
    ["Dell' Acqua F", ["Dell'Acqua F"]],
    ["Dell'Acqua F", ["Dell' Acqua F"]],
    ["Calo' L", ["Calo' L"]],
    ['Calò L', ["Calo' L"]],
    ["calo' l", ['Calò L']],
    ["Leonardo Calo'", ["Calo' L"]],
    ["De' Angelis N", ["De' Angelis N"]],
    ['De Angelis N', ["De' Angelis N"]],
    ["De' Angelis N", ['De Angelis N']],
    // A shortened compound surname, and a dropped or added particle.
    ['Garcia M', ['Garcia Lopez M']],
    ['Garcia-Lopez M', ['García López M']],
    ['Garcia–Lopez M', ['García-López M']],
    ['Al-Shahi R', ['Al-Shahi Salman R']],
    ['da Silva RA', ['da Silva Pereira RA']],
    ['van Bekerom MP', ['van den Bekerom MP']],
    ['Berg JD', ['van der Berg JD']],
    ['van den Berg JD', ['Berg JD']],
    // Generational suffixes, on either side.
    ['Smith JA Jr', ['Smith JA Jr']],
    ['John Smith', ['Smith JA Jr']],
    ['John A. Smith Jr.', ['Smith JA Jr']],
    ['John A. Smith Jr.', ['Smith JA']],
    ['Kevin L. Todd III', ['Todd KL 3rd']],
    ['Ivanov II', ['Ivanov II']],
    ['Ivan Ivanov', ['Ivanov II']],
    ['Antonio de Sá', ['de Sá ACP Filho']],
    // Collective names.
    ['SMART study group', ['*SMART study group']],
    ['The 1000 Genomes Project Consortium', ['*1000 Genomes Project Consortium']],
    ['WHO MONICA Project', ['*WHO MONICA Project']],
    // Anywhere on the roster.
    ['de Borst GJ', ['van den Berg MJ', 'Bhatt DL', 'Kappelle LJ', 'de Borst GJ']],
  ])('accepts %j on a roster of %j', async (authorName, names) => {
    expect(await codesFor(authorName, names)).toEqual([]);
  });

  it.each([
    // A shared particle is not a shared surname.
    ['van Dijk PA', ['van der Berg JD']],
    ['de Wit HM', ['van den Berg MJ', 'de Borst GJ']],
    ['Ben Salem K', ['Ben Ahmed K']],
    ['Abdel-Wahed M', ['Abdel-Kawi AF']],
    ['van der', ['van der Berg JD']],
    // A shared stem, or one half of a hyphenated surname, isn't either.
    ['Smith J', ['Smithson J']],
    ['Smithson J', ['Smith J']],
    ['Rodríguez-García M', ['Rodríguez-Martín B']],
    ['Rodríguez-García M', ['Rodríguez B']],
    ['Hernández-Restrepo M', ['Hernández M']],
    ['Hernández M', ['Hernández-Restrepo M']],
    // Initials are not a surname, nor is a surname that closes the wrong name.
    ['Smith MA', ['Ma Y']],
    ['smith ma', ['Ma Y']],
    ['Falcone, R.', ['R G']],
    ['Peter Li', ['Li W']],
    ['Jean Garcia-Li', ['Li J']],
    ['O YH', ["O' Connell H"]],
    ["O' Connell H", ['O YH']],
    ['W. R. Connell', ["O' Connell H"]],
    ['Jr', ['Smith JA Jr']],
    // Respellings, and a second surname alone.
    ['Mueller K', ['Müller K']],
    ['Vanderberg J', ['van der Berg J']],
    ['Lopez M', ['Garcia Lopez M']],
    // Nothing to read as a name, on either side.
    ['.', ['Smith J']],
    ['- -', ['Smith J']],
    ['Smith J', ['*…', '*-']],
  ])('flags %j on a roster of %j', async (authorName, names) => {
    expect(await codesFor(authorName, names)).toEqual(['author_mismatch']);
  });
});
