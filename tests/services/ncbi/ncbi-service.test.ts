/**
 * @fileoverview Tests for the NCBI service facade.
 * @module tests/services/ncbi/ncbi-service.test
 */

import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import {
  createPacer,
  logger,
  type Pacer,
  type PacerRunOptions,
  requestContextService,
} from '@cyanheads/mcp-ts-core/utils';
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from 'vitest';
import type { CallDeadline } from '@/services/call-deadline.js';
import type { NcbiApiClient } from '@/services/ncbi/api-client.js';
import {
  NcbiService,
  rebuildSpelledQuery,
  type SpelledSegment,
} from '@/services/ncbi/ncbi-service.js';
import { createNcbiRequestQueue } from '@/services/ncbi/request-queue.js';
import { NcbiResponseHandler } from '@/services/ncbi/response-handler.js';
import type { NcbiRequestOptions, NcbiRequestParams } from '@/services/ncbi/types.js';
import {
  CAPTURED_COUNTS,
  CHECKED_TERMS,
  capturedCheckedEspell,
  capturedEspell,
  ESPELL_TERMS,
  esearchCountBody,
  espellBody,
} from './_espell-fixtures.js';
import { driveUntilSettled, track } from './_fake-clock.js';
import {
  elinkXml,
  FIGSHARE_PMID,
  type GeoDocument,
  geoDocumentXml,
  geoSummaryXml,
  HIPS_PMID,
  HIPS_SERIES,
} from './parsing/_geo-fixtures.js';

vi.mock('@cyanheads/mcp-ts-core/utils', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@cyanheads/mcp-ts-core/utils')>();
  return {
    // Retry, pacing, and the transience verdict stay real — they are behavior under test.
    createPacer: actual.createPacer,
    defaultIsTransient: actual.defaultIsTransient,
    withRetry: actual.withRetry,
    // The one test that runs the real NCBI client goes through these to `fetch`.
    fetchWithTimeout: actual.fetchWithTimeout,
    httpErrorFromResponse: actual.httpErrorFromResponse,
    logger: { debug: vi.fn(), info: vi.fn(), notice: vi.fn(), warning: vi.fn(), error: vi.fn() },
    requestContextService: {
      createRequestContext: vi.fn(() => ({ requestId: 'test' })),
    },
  };
});

/** Tests use a generous deadline so only explicit deadline tests hit it. */
const TEST_DEADLINE_MS = 60_000;

/**
 * A real pacer with no limits — it starts every task at once and arms no timer, as
 * the NCBI queue does when idle — so suites that fire timers synchronously still run.
 */
function idleQueue(): Pacer {
  return createPacer({ name: 'ncbi-test' });
}

/**
 * A queue whose worker never frees up: every task waits until its signal aborts, then
 * rejects with the signal's reason, as a real queue does for a caller still waiting.
 */
function saturatedQueue(): Pacer {
  return {
    run: vi.fn(
      (_task: unknown, options?: PacerRunOptions) =>
        new Promise((_, reject) => {
          const signal = options?.signal;
          if (signal?.aborted) {
            reject(signal.reason);
            return;
          }
          signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
        }),
    ),
  } as unknown as Pacer;
}

const PENDING = Symbol('pending');

/**
 * What `promise` has settled to so far, or `PENDING` — read without waiting on it,
 * so a fake-clock test can assert a call settled by a given instant and not later.
 */
const settledValue = <T>(promise: Promise<T>): Promise<T | typeof PENDING> =>
  Promise.race([promise, Promise.resolve(PENDING)]);

function createMockService(deadlineMs = TEST_DEADLINE_MS) {
  const mockApiClient = {
    makeRequest: vi.fn(),
  } as unknown as NcbiApiClient;

  const mockQueue = idleQueue();

  const mockResponseHandler = {
    parseAndHandleResponse: vi.fn(),
  } as unknown as NcbiResponseHandler;

  const service = new NcbiService(mockApiClient, mockQueue, mockResponseHandler, 0, deadlineMs);
  return { service, mockApiClient, mockQueue, mockResponseHandler };
}

describe('NcbiService', () => {
  describe('eSearch', () => {
    it('returns parsed search results', async () => {
      const { service, mockApiClient, mockResponseHandler } = createMockService();
      (mockApiClient.makeRequest as ReturnType<typeof vi.fn>).mockResolvedValue('<xml/>');
      (mockResponseHandler.parseAndHandleResponse as ReturnType<typeof vi.fn>).mockReturnValue({
        eSearchResult: {
          Count: '42',
          RetMax: '20',
          RetStart: '0',
          IdList: { Id: ['111', '222'] },
          QueryTranslation: 'cancer[All Fields]',
        },
      });

      const result = await service.eSearch({ db: 'pubmed', term: 'cancer' });
      expect(result.count).toBe(42);
      expect(result.retmax).toBe(20);
      expect(result.idList).toEqual(['111', '222']);
      expect(result.queryTranslation).toBe('cancer[All Fields]');
    });

    it('handles empty IdList', async () => {
      const { service, mockApiClient, mockResponseHandler } = createMockService();
      (mockApiClient.makeRequest as ReturnType<typeof vi.fn>).mockResolvedValue('<xml/>');
      (mockResponseHandler.parseAndHandleResponse as ReturnType<typeof vi.fn>).mockReturnValue({
        eSearchResult: {
          Count: '0',
          RetMax: '20',
          RetStart: '0',
          QueryTranslation: 'xyz[All Fields]',
        },
      });

      const result = await service.eSearch({ db: 'pubmed', term: 'xyz' });
      expect(result.count).toBe(0);
      expect(result.idList).toEqual([]);
    });

    it('omits errorList and warningList when upstream reports neither', async () => {
      const { service, mockApiClient, mockResponseHandler } = createMockService();
      (mockApiClient.makeRequest as ReturnType<typeof vi.fn>).mockResolvedValue('<xml/>');
      (mockResponseHandler.parseAndHandleResponse as ReturnType<typeof vi.fn>).mockReturnValue({
        eSearchResult: {
          Count: '1',
          RetMax: '1',
          RetStart: '0',
          IdList: { Id: ['111'] },
          QueryTranslation: 'cancer[All Fields]',
        },
      });

      const result = await service.eSearch({ db: 'pubmed', term: 'cancer' });
      expect(result.errorList).toBeUndefined();
      expect(result.warningList).toBeUndefined();
    });

    it('normalizes single-entry ErrorList/WarningList members to string arrays', async () => {
      const { service, mockApiClient, mockResponseHandler } = createMockService();
      (mockApiClient.makeRequest as ReturnType<typeof vi.fn>).mockResolvedValue('<xml/>');
      // NCBI collapses a one-entry list to a scalar, and parseTagValue coerces a
      // numeric-looking phrase to a number.
      (mockResponseHandler.parseAndHandleResponse as ReturnType<typeof vi.fn>).mockReturnValue({
        eSearchResult: {
          Count: '870',
          RetMax: '20',
          RetStart: '0',
          IdList: { Id: ['111'] },
          QueryTranslation: 'lecanemab[All Fields]',
          ErrorList: { FieldNotFound: 'NoSuchField' },
          WarningList: { QuotedPhraseNotFound: 2024, OutputMessage: 'No items found.' },
        },
      });

      const result = await service.eSearch({ db: 'pubmed', term: 'lecanemab[NoSuchField]' });
      expect(result.errorList).toEqual({ FieldNotFound: ['NoSuchField'] });
      expect(result.warningList).toEqual({
        QuotedPhraseNotFound: ['2024'],
        OutputMessage: ['No items found.'],
      });
    });

    it('passes multi-entry ErrorList/WarningList members through unchanged', async () => {
      const { service, mockApiClient, mockResponseHandler } = createMockService();
      (mockApiClient.makeRequest as ReturnType<typeof vi.fn>).mockResolvedValue('<xml/>');
      (mockResponseHandler.parseAndHandleResponse as ReturnType<typeof vi.fn>).mockReturnValue({
        eSearchResult: {
          Count: '0',
          RetMax: '20',
          RetStart: '0',
          QueryTranslation: 'x',
          ErrorList: { FieldNotFound: ['Aithor', 'Jrnal'], PhraseNotFound: ['nomatch'] },
          WarningList: { QuotedPhraseNotFound: ['"Notarealmeshterm"[MeSH Terms]'] },
        },
      });

      const result = await service.eSearch({ db: 'pubmed', term: 'x' });
      expect(result.errorList).toEqual({
        FieldNotFound: ['Aithor', 'Jrnal'],
        PhraseNotFound: ['nomatch'],
      });
      expect(result.warningList).toEqual({
        QuotedPhraseNotFound: ['"Notarealmeshterm"[MeSH Terms]'],
      });
    });

    it('rejects a well-formed document with no <eSearchResult> as ncbi_invalid_response, unretried', async () => {
      const { service, mockApiClient, mockResponseHandler } = createMockService();
      (mockApiClient.makeRequest as ReturnType<typeof vi.fn>).mockResolvedValue('<html/>');
      (mockResponseHandler.parseAndHandleResponse as ReturnType<typeof vi.fn>).mockReturnValue({
        html: { body: { p: 'The service is temporarily unavailable.' } },
      });

      await expect(service.eSearch({ db: 'pubmed', term: 'cancer' })).rejects.toMatchObject({
        code: JsonRpcErrorCode.SerializationError,
        data: { reason: 'ncbi_invalid_response', endpoint: 'esearch' },
      });
      expect(mockApiClient.makeRequest).toHaveBeenCalledTimes(1);
    });

    /** A service with two retries whose ESearch answers `body`, parsed by the real response handler. */
    function esearchService(body: string) {
      const makeRequest = vi.fn().mockResolvedValue(body);
      const service = new NcbiService(
        { makeRequest } as unknown as NcbiApiClient,
        idleQueue(),
        new NcbiResponseHandler(),
        2,
        TEST_DEADLINE_MS,
      );
      return { service, makeRequest };
    }

    it.each([
      [
        'no <Count>',
        '<eSearchResult><RetMax>20</RetMax><RetStart>0</RetStart><IdList/><QueryTranslation>cancer[All Fields]</QueryTranslation></eSearchResult>',
      ],
      ['an empty <eSearchResult>', '<eSearchResult></eSearchResult>'],
      ['an empty <Count>', '<eSearchResult><Count></Count></eSearchResult>'],
      ['a non-numeric <Count>', '<eSearchResult><Count>many</Count></eSearchResult>'],
    ])('rejects an answer with %s as ncbi_invalid_response, unretried', async (_label, result) => {
      const { service, makeRequest } = esearchService(
        `<?xml version="1.0" encoding="UTF-8" ?>\n${result}`,
      );

      await expect(service.eSearch({ db: 'pubmed', term: 'cancer' })).rejects.toMatchObject({
        code: JsonRpcErrorCode.SerializationError,
        data: { reason: 'ncbi_invalid_response', endpoint: 'esearch' },
      });
      expect(makeRequest).toHaveBeenCalledTimes(1);
    });

    it('reads <Count>0</Count> as zero records', async () => {
      const { service } = esearchService(esearchCountBody(0));

      const result = await service.eSearch({ db: 'pubmed', term: 'zzqxw', rettype: 'count' });

      expect(result.count).toBe(0);
    });

    /**
     * ESearch refuses a term outright with HTTP 200 and either a count of 0 and an
     * `OutputMessage`, which read as a count is a false empty result, or the `<ERROR>`
     * its backend failures arrive in. Every body here but the plain backend failures and
     * the last is a live capture (2026-12-22).
     */
    describe('a term ESearch refuses', () => {
      const PROLOG =
        '<?xml version="1.0" encoding="UTF-8" ?>\n<!DOCTYPE eSearchResult PUBLIC "-//NLM//DTD esearch 20060628//EN" "https://eutils.ncbi.nlm.nih.gov/eutils/dtd/20060628/esearch.dtd">\n';
      const ZERO =
        '<eSearchResult><Count>0</Count><RetMax>0</RetMax><RetStart>0</RetStart><IdList/>';
      const PUBMED_REFERENCE = `${PROLOG}${ZERO}<TranslationSet/><QueryTranslation/><WarningList><OutputMessage>Wrong subquery #1</OutputMessage><OutputMessage>No items found.</OutputMessage></WarningList></eSearchResult>`;
      const MESH_REFERENCE = `${PROLOG}${ZERO}<TranslationSet><Translation>     <From>asthma</From>     <To>"asthma"[MeSH Terms] OR asthma[Text Word]</To>    </Translation></TranslationSet><QueryTranslation>asthma[All Fields] OR #1</QueryTranslation><WarningList><OutputMessage>Wrong subquery #1.</OutputMessage><OutputMessage>No items found.</OutputMessage></WarningList></eSearchResult>`;
      const TOO_LONG = `${PROLOG}${ZERO}<TranslationSet/><QueryTranslation/><WarningList><OutputMessage>Query length too big. Max query length 204800</OutputMessage><OutputMessage>No items found.</OutputMessage></WarningList></eSearchResult>`;

      const BACKEND =
        'Search Backend failed: An error occurred while processing request. Status: 500. Source: /api/search/?r= Details: ';
      const failure = (details: string) =>
        `${PROLOG}<eSearchResult>\n\t<ERROR>${BACKEND}${details}</ERROR>\n</eSearchResult>\n`;
      const TOO_MANY_OPERATORS = failure(
        'Cannot search because the number of Boolean operators exceeds 2048',
      );
      const TOO_MANY_TERMS = failure(
        'Search is temporarily unavailable. Please try again later. Details: Cannot search because the query is too long. Please reduce the number of search terms.',
      );

      it.each([
        ['pubmed', '"patient #1"', PUBMED_REFERENCE, /`#1`.*earlier search/, /without its `#`/],
        ['mesh', 'asthma OR #1', MESH_REFERENCE, /`#1`.*earlier search/, /without its `#`/],
        ['pubmed', 'an over-long term', TOO_LONG, /Max query length 204800/, /Shorten the query/],
        [
          'pubmed',
          'a term of 2,049 operators',
          TOO_MANY_OPERATORS,
          /^NCBI refused the query: the number of Boolean operators exceeds 2048\.$/,
          /Shorten the query/,
        ],
        [
          'pubmed',
          'a term of 2,600 words',
          TOO_MANY_TERMS,
          /^NCBI refused the query: the query is too long\. Please reduce the number of search terms\.$/,
          /Shorten the query/,
        ],
        [
          'pubmed',
          'a term of 200,001 characters',
          failure('Cannot search because the query exceeds 200000 characters.'),
          /^NCBI refused the query: the query exceeds 200000 characters\.$/,
          /Shorten the query/,
        ],
        [
          'pubmed',
          'a term of 257 wildcards',
          failure('Cannot search because the number of wildcards (*) exceeds 256.'),
          /^NCBI refused the query: the number of wildcards \(\*\) exceeds 256\.$/,
          /Shorten the query/,
        ],
      ])(
        'rejects a db=%s search for %s as ncbi_query_refused, unretried, with a hint that fits it',
        async (db, term, body, message, hint) => {
          const { service, makeRequest } = esearchService(body);

          const error = await service.eSearch({ db, term }).catch((e: unknown) => e);

          expect(error).toMatchObject({
            code: JsonRpcErrorCode.ValidationError,
            message: expect.stringMatching(message),
            data: {
              reason: 'ncbi_query_refused',
              endpoint: 'esearch',
              recovery: { hint: expect.stringMatching(hint) },
            },
          });
          expect(makeRequest).toHaveBeenCalledTimes(1);
        },
      );

      it.each([
        'Search is temporarily unavailable. Please try again later.',
        // Not seen from NCBI: a reason that isn't the term's size must not read as a refusal.
        'Cannot search because the search service is overloaded.',
      ])(
        'still retries a backend failure that names nothing wrong with the term: %s',
        async (text) => {
          const { service, makeRequest } = esearchService(failure(text));

          await expect(service.eSearch({ db: 'pubmed', term: 'asthma' })).rejects.toMatchObject({
            code: JsonRpcErrorCode.ServiceUnavailable,
            data: { reason: 'ncbi_unreachable' },
          });
          expect(makeRequest).toHaveBeenCalledTimes(3);
        },
      );

      it.each([
        ['AND', '<OutputMessage>No items found.</OutputMessage>'],
        [
          '1:abc[dp]',
          '<OutputMessage>1</OutputMessage><OutputMessage>:</OutputMessage><OutputMessage>abc</OutputMessage><OutputMessage>No items found.</OutputMessage>',
        ],
      ])('still answers zero records for %s, which ESearch ran', async (term, messages) => {
        const { service } = esearchService(
          `${PROLOG}${ZERO}<TranslationSet/><QueryTranslation>${term}</QueryTranslation><WarningList>${messages}</WarningList></eSearchResult>`,
        );

        expect((await service.eSearch({ db: 'pubmed', term })).count).toBe(0);
      });

      it.each([
        ['"review', 'Unmatched double quote ignored.'],
        ['asthma OR #1', 'Wrong subquery #1'],
      ])('serves the records of a nonzero answer to %s that says %s', async (term, said) => {
        const { service } = esearchService(
          `${PROLOG}<eSearchResult><Count>1</Count><RetMax>1</RetMax><RetStart>0</RetStart><IdList><Id>42986446</Id></IdList><TranslationSet/><QueryTranslation>review</QueryTranslation><WarningList><OutputMessage>${said}</OutputMessage></WarningList></eSearchResult>`,
        );

        expect((await service.eSearch({ db: 'pubmed', term })).idList).toEqual(['42986446']);
      });
    });
  });

  describe('eSpell', () => {
    /**
     * A service whose ESpell request answers `body`, parsed by the real response
     * handler. Every PubMed record count comes back as 1, so each replacement
     * passes the count check (#316) and the rebuild alone decides the result.
     */
    function espellService(body: string) {
      const mockApiClient = {
        makeRequest: vi.fn((endpoint: string) =>
          Promise.resolve(endpoint === 'esearch' ? esearchCountBody(1) : body),
        ),
      } as unknown as NcbiApiClient;
      const service = new NcbiService(
        mockApiClient,
        idleQueue(),
        new NcbiResponseHandler(),
        0,
        TEST_DEADLINE_MS,
      );
      return { service, mockApiClient };
    }

    /** An ESpell body for `query` whose `<SpelledQuery>` holds `segments`, in ESpell's shape. */
    function spelled(query: string, segments: string): string {
      return espellBody(
        `<eSpellResult>\n\t<Database>pubmed</Database>\n\t<Query>${query}</Query>\n\t<CorrectedQuery>ignored</CorrectedQuery>\n\t<SpelledQuery>${segments}</SpelledQuery>\n\t<ERROR/>\n</eSpellResult>\n`,
      );
    }

    async function spell(body: string, term: string) {
      return espellService(body).service.eSpell({ db: 'pubmed', term });
    }

    describe('rebuilds the correction from <SpelledQuery> against the caller’s text (#241)', () => {
      // Measured against live ESpell (2026-10-12); each row replays the captured answer.
      const CAPTURED: [term: string, corrected: string, hasSuggestion: boolean][] = [
        ['BRCA1 tamoxifen resistence', 'BRCA1 tamoxifen resistance', true],
        [
          'breast cancer[MeSH] AND tamoxifen resistence',
          'breast cancer[MeSH] AND tamoxifen resistance',
          true,
        ],
        ['(lung OR brest) cancr', '(lung OR breast) cancer', true],
        ['heart  attack   treatmnt', 'heart  attack   treatment', true],
        ['diabetis mellitus type 2', 'diabetes mellitus type 2', true],
        ['myocardial infarcton NOT stemi', 'myocardial infarction NOT stemi', true],
        ['H1N1 vacine 2009 pandemc', 'H1N1 vaccine 2009 pandemc', true],
        ['alzhiemer diseese treatmnt outcomse', 'alzheimer disease treatment outcomes', true],
        ['HbA1c', 'HbA1c', false],
        ['IL6', 'IL6', false],
        ['Tamoxifen', 'Tamoxifen', false],
        ['breast cancer[mesh]', 'breast cancer[mesh]', false],
        ['1918 influenza pandemc', '1918 influenza pandemc', false],
        ['COVID-19 vaccin efficacy', 'COVID-19 vaccin efficacy', false],
        ['PCR assay sensitivty', 'PCR assay sensitivty', false],
        ['Sjögren syndrom', 'Sjögren syndrom', false],
        ['007', '007', false],
        ['1e5', '1e5', false],
        ['33306283', '33306283', false],
        // Non-goals: all-uppercase typos stay as written, and a replacement that
        // passes the rules ships as ESpell wrote it.
        ['ALZHIEMER DISEESE', 'ALZHIEMER DISEESE', false],
        ['raloxifen breast cancr', 'tamoxifen breast cancer', true],
        // Field tags stay as written, and the rebuild continues past them; a
        // letter swapped for another letter is no spelling evidence. (#250)
        ['risk[tiab] AND alzhiemer', 'risk[tiab] AND alzheimer', true],
        ['smith j[au] AND diabetis', 'smith j[au] AND diabetes', true],
        ['dementia[mh] AND alzhiemer', 'dementia[mh] AND alzheimer', true],
        [
          'alzheimer disease[MeSH Terms] AND treatmnt',
          'alzheimer disease[MeSH Terms] AND treatment',
          true,
        ],
        ['"heart attack"[tiab] AND treatmnt', '"heart attack"[tiab] AND treatment', true],
        [
          'risk[tiab] AND smith j[au] AND alzhiemer',
          'risk[tiab] AND smith j[au] AND alzheimer',
          true,
        ],
        ['q fever outbreak', 'q fever outbreaks', true],
        ['smith q AND diabetis', 'smith q AND diabetes', true],
        ['breast cancer n women', 'breast cancer in women', true],
        ['cancr AND 2020:2024[dp]', 'cancer AND 2020:2024[dp]', true],
        ['2020/01/01[dp] AND cancr', '2020/01/01[dp] AND cancr', false],
        ['diabetis[tiab]', 'diabetes[tiab]', true],
        // The value of an indexed field stays as written: ESpell's dictionary is
        // not the field's index, so it rewrites valid values (`aged` → `age`,
        // `zhang` → `jhang`) into ones the field doesn't hold, and a typo'd
        // value (`humen[mh]`) is left for PubMed to report as unmatched. A
        // free-text field (`[tiab]`) is corrected as before. (#259)
        ['neoplasm[mh] AND humen[mh]', 'neoplasm[mh] AND humen[mh]', false],
        ['cancr AND free full text[sb]', 'cancer AND free full text[sb]', true],
        ['cancr AND "free full text"[sb]', 'cancer AND "free full text"[sb]', true],
        ['cancr AND "pubmed books"[sb]', 'cancer AND "pubmed books"[sb]', true],
        [
          'cancr AND randomized controlled trial[pt]',
          'cancer AND randomized controlled trial[pt]',
          true,
        ],
        ['cancr AND lancet[ta]', 'cancer AND lancet[ta]', true],
        ['cancr AND aged[mh]', 'cancer AND aged[mh]', true],
        ['cancr AND aged[MeSH Terms]', 'cancer AND aged[MeSH Terms]', true],
        ['cancr AND eng[la]', 'cancer AND eng[la]', true],
        ['cancr AND zhang y[au]', 'cancer AND zhang y[au]', true],
        ['cancr AND [sb]', 'cancer AND [sb]', true],
        ['cancr AND diabetis[tiab]', 'cancer AND diabetes[tiab]', true],
        [
          'asthma AND smith j[Author] AND englsh[Language]',
          'asthma AND smith j[Author] AND englsh[Language]',
          false,
        ],
      ];

      it.each(CAPTURED)('%j → %j', async (term, corrected, hasSuggestion) => {
        expect(await spell(capturedEspell(term), term)).toEqual({
          original: term,
          corrected,
          hasSuggestion,
        });
      });

      it('covers every captured response', () => {
        expect(CAPTURED.map(([term]) => term).toSorted()).toEqual(ESPELL_TERMS.toSorted());
      });

      it('keeps a caller span that differs from the replacement only in case', async () => {
        const body = spelled(
          'Tamoxifen breast cancr',
          '<Original></Original><Replaced>tamoxifen</Replaced><Original> breast </Original><Replaced>cancer</Replaced>',
        );
        expect(await spell(body, 'Tamoxifen breast cancr')).toEqual({
          original: 'Tamoxifen breast cancr',
          corrected: 'Tamoxifen breast cancer',
          hasSuggestion: true,
        });
      });

      it('stops at an empty replacement and keeps the rest as written', async () => {
        const body = spelled(
          'tumr cancr',
          '<Original></Original><Replaced></Replaced><Original> </Original><Replaced>cancer</Replaced>',
        );
        expect(await spell(body, 'tumr cancr')).toEqual({
          original: 'tumr cancr',
          corrected: 'tumr cancr',
          hasSuggestion: false,
        });
      });

      it('stops at a replacement more than two edits from its span, keeping earlier fixes', async () => {
        const body = spelled(
          'cancr zzzzzz tumr',
          '<Original></Original><Replaced>cancer</Replaced><Original> </Original><Replaced>tumor</Replaced><Original> </Original><Replaced>tumor</Replaced>',
        );
        expect(await spell(body, 'cancr zzzzzz tumr')).toEqual({
          original: 'cancr zzzzzz tumr',
          corrected: 'cancer zzzzzz tumr',
          hasSuggestion: true,
        });
      });

      it('stops when two replacements arrive with no caller text between them', async () => {
        const body = spelled(
          'cancr tumr',
          '<Original></Original><Replaced>cancer</Replaced><Replaced>tumor</Replaced>',
        );
        expect(await spell(body, 'cancr tumr')).toEqual({
          original: 'cancr tumr',
          corrected: 'cancr tumr',
          hasSuggestion: false,
        });
      });

      it('stops when an <Original> is not the caller’s text', async () => {
        const body = spelled(
          'cancr tumr',
          '<Original></Original><Replaced>cancer</Replaced><Original> and </Original><Replaced>tumor</Replaced>',
        );
        expect(await spell(body, 'cancr tumr')).toEqual({
          original: 'cancr tumr',
          corrected: 'cancr tumr',
          hasSuggestion: false,
        });
      });

      it('reads entity-escaped text and ignores whitespace between segments', async () => {
        const body = spelled(
          'tumor &amp; cancr',
          '\n\t\t<Original>tumor &amp; </Original>\n\t\t<Replaced>cancer</Replaced>\n\t',
        );
        expect(await spell(body, 'tumor & cancr')).toEqual({
          original: 'tumor & cancr',
          corrected: 'tumor & cancer',
          hasSuggestion: true,
        });
      });

      describe('field tags and single letters (#250)', () => {
        it('keeps a span that takes in a tag bracket, and applies the next replacement', async () => {
          const body = spelled(
            'cancr[tiab] tumr',
            '<Original></Original><Replaced>cancer</Replaced><Original>tiab] </Original><Replaced>tumor</Replaced>',
          );
          expect(await spell(body, 'cancr[tiab] tumr')).toEqual({
            original: 'cancr[tiab] tumr',
            corrected: 'cancr[tiab] tumor',
            hasSuggestion: true,
          });
        });

        it('keeps a tag span whatever the replacement, rather than stopping', async () => {
          // `tuberculosis` is far more than two edits from `tiab`, which would stop
          // the rebuild outside a tag; inside one the span is kept and the rebuild
          // goes on to the next replacement.
          const body = spelled(
            'risk[tiab] AND cancr',
            '<Original>risk[</Original><Replaced>tuberculosis</Replaced><Original>] AND </Original><Replaced>cancer</Replaced>',
          );
          expect(await spell(body, 'risk[tiab] AND cancr')).toEqual({
            original: 'risk[tiab] AND cancr',
            corrected: 'risk[tiab] AND cancer',
            hasSuggestion: true,
          });
        });

        it('reports no suggestion when the only replacement is inside a tag', async () => {
          const body = spelled(
            'dementia[tiab]',
            '<Original>dementia[</Original><Replaced>tia</Replaced><Original>]</Original>',
          );
          expect(await spell(body, 'dementia[tiab]')).toEqual({
            original: 'dementia[tiab]',
            corrected: 'dementia[tiab]',
            hasSuggestion: false,
          });
        });

        it('reads an unclosed `[` as no tag', async () => {
          const body = spelled(
            'risk[tiab AND alzhiemer',
            '<Original>risk[</Original><Replaced>tia</Replaced><Original> AND </Original><Replaced>alzheimer</Replaced>',
          );
          expect(await spell(body, 'risk[tiab AND alzhiemer')).toEqual({
            original: 'risk[tiab AND alzhiemer',
            corrected: 'risk[tia AND alzheimer',
            hasSuggestion: true,
          });
        });

        it('keeps an uppercase letter replaced by another letter', async () => {
          const body = spelled(
            'Q fever outbrek',
            '<Original></Original><Replaced>c</Replaced><Original> fever </Original><Replaced>outbreak</Replaced>',
          );
          expect(await spell(body, 'Q fever outbrek')).toEqual({
            original: 'Q fever outbrek',
            corrected: 'Q fever outbreak',
            hasSuggestion: true,
          });
        });
      });

      describe('the value of an indexed field tag (#259)', () => {
        /**
         * `query` with ESpell replacing each `[word, replacement]` pair in turn,
         * the caller's text between them as `<Original>`s — ESpell's own shape.
         */
        const replacing = (query: string, pairs: [word: string, replacement: string][]) => {
          let segments = '';
          let cursor = 0;
          for (const [word, replacement] of pairs) {
            const at = query.indexOf(word, cursor);
            segments += `<Original>${query.slice(cursor, at)}</Original><Replaced>${replacement}</Replaced>`;
            cursor = at + word.length;
          }
          const rest = query.slice(cursor);
          return spelled(query, rest ? `${segments}<Original>${rest}</Original>` : segments);
        };

        it.each<[string, string, [string, string][], string, boolean]>([
          [
            'an OR before the value',
            'cancr OR aged[mh]',
            [
              ['cancr', 'cancer'],
              ['aged', 'age'],
            ],
            'cancer OR aged[mh]',
            true,
          ],
          [
            'a NOT before the value',
            'cancr NOT aged[mh]',
            [
              ['cancr', 'cancer'],
              ['aged', 'age'],
            ],
            'cancer NOT aged[mh]',
            true,
          ],
          [
            'a parenthesis before the value',
            '(cancr) zhang y[au]',
            [
              ['cancr', 'cancer'],
              ['zhang', 'jhang'],
            ],
            '(cancer) zhang y[au]',
            true,
          ],
          [
            'a parenthesis after the value',
            'cancr AND (zhang y[au])',
            [
              ['cancr', 'cancer'],
              ['zhang', 'jhang'],
            ],
            'cancer AND (zhang y[au])',
            true,
          ],
          [
            'a field tag ending the clause before',
            'cancr[tiab] zhang y[au]',
            [
              ['cancr', 'cancer'],
              ['tiab', 'tia'],
              ['zhang', 'jhang'],
            ],
            'cancer[tiab] zhang y[au]',
            true,
          ],
          [
            'a search modifier on the tag',
            'cancr AND aged[mh:noexp]',
            [
              ['cancr', 'cancer'],
              ['aged', 'age'],
            ],
            'cancer AND aged[mh:noexp]',
            true,
          ],
          [
            'several indexed values with words to correct between them',
            'zhang y[au] AND cancr AND aged[mh] AND tumr',
            [
              ['zhang', 'jhang'],
              ['cancr', 'cancer'],
              ['aged', 'age'],
              ['tumr', 'tumor'],
            ],
            'zhang y[au] AND cancer AND aged[mh] AND tumor',
            true,
          ],
          [
            'a quoted value holding a parenthesis',
            'cancr AND "pubmed (books)"[sb]',
            [
              ['cancr', 'cancer'],
              ['books', 'hooks'],
            ],
            'cancer AND "pubmed (books)"[sb]',
            true,
          ],
          // A word in the same unquoted run as the value is part of it. (non-goal)
          [
            'a misspelled word in the same unquoted run',
            'cancr AND smokng free full text[sb]',
            [
              ['cancr', 'cancer'],
              ['smokng', 'smoking'],
              ['free', 'fred'],
            ],
            'cancer AND smokng free full text[sb]',
            true,
          ],
          // PubMed's operators are uppercase; a lowercase `and` is a word of the run.
          [
            'a lowercase and',
            'cancr and aged[mh]',
            [
              ['cancr', 'cancer'],
              ['aged', 'age'],
            ],
            'cancr and aged[mh]',
            false,
          ],
          // A bracket that is not a PubMed field tag protects only itself.
          [
            'a bracket that is not a field tag',
            'zhang y[xyz] AND cancr',
            [
              ['zhang', 'jhang'],
              ['cancr', 'cancer'],
            ],
            'jhang y[xyz] AND cancer',
            true,
          ],
          [
            'a free-text tag by its long name',
            'cancr AND diabetis[Title/Abstract]',
            [
              ['cancr', 'cancer'],
              ['diabetis', 'diabetes'],
            ],
            'cancer AND diabetes[Title/Abstract]',
            true,
          ],
        ])('bounds the value at %s', async (_label, query, pairs, corrected, hasSuggestion) => {
          expect(await spell(replacing(query, pairs), query)).toEqual({
            original: query,
            corrected,
            hasSuggestion,
          });
        });
      });
    });

    it('returns an all-numeric term as a string on both fields (#108)', async () => {
      const result = await spell(capturedEspell('33306283'), '33306283');
      expect(result).toEqual({
        original: '33306283',
        corrected: '33306283',
        hasSuggestion: false,
      });
      expect(typeof result.original).toBe('string');
      expect(typeof result.corrected).toBe('string');
    });

    it.each([
      ['007', 'leading zero'],
      ['1e5', 'exponential literal'],
    ])('round-trips %s (%s) byte-identically (#108)', async (term) => {
      const result = await spell(capturedEspell(term), term);
      expect(result.original).toBe(term);
      expect(result.corrected).toBe(term);
      expect(result.hasSuggestion).toBe(false);
    });

    it('still reports a genuine misspelling as a suggestion (#108 regression)', async () => {
      const body = spelled('cancr', '<Original></Original><Replaced>cancer</Replaced>');
      const result = await spell(body, 'cancr');
      expect(result).toEqual({ original: 'cancr', corrected: 'cancer', hasSuggestion: true });
    });

    it('falls back to the requested term when ESpell omits <Query>', async () => {
      const body = espellBody(
        '<eSpellResult>\n\t<Database>pubmed</Database>\n\t<SpelledQuery/>\n\t<ERROR/>\n</eSpellResult>\n',
      );
      const result = await spell(body, '007');
      expect(result).toEqual({ original: '007', corrected: '007', hasSuggestion: false });
    });

    it('surfaces the message of a non-empty ESpell <ERROR>', async () => {
      const body = espellBody(
        '<eSpellResult>\n\t<Database>pubmed</Database>\n\t<Query>cancr</Query>\n\t<CorrectedQuery/>\n\t<SpelledQuery/>\n\t<ERROR>Backend spell service unavailable</ERROR>\n</eSpellResult>\n',
      );
      await expect(spell(body, 'cancr')).rejects.toMatchObject({
        message: expect.stringContaining('Backend spell service unavailable'),
      });
    });

    it.each([
      [
        'an XHTML page behind an XML prolog',
        '<?xml version="1.0" encoding="UTF-8"?>\n<html xmlns="http://www.w3.org/1999/xhtml"><body><p>Service temporarily unavailable.</p></body></html>',
      ],
      ['another E-utility’s document', esearchCountBody(3)],
    ])(
      'rejects %s, which has no <eSpellResult>, as ncbi_invalid_response',
      async (_label, body) => {
        const { service, mockApiClient } = espellService(body);

        await expect(service.eSpell({ db: 'pubmed', term: 'cancr' })).rejects.toMatchObject({
          code: JsonRpcErrorCode.SerializationError,
          data: { reason: 'ncbi_invalid_response', endpoint: 'espell' },
        });
        expect(mockApiClient.makeRequest).toHaveBeenCalledTimes(1);
      },
    );

    describe('checks each replacement against PubMed record counts (#316)', () => {
      const espellRequest = (db: 'pubmed' | 'mesh', term: string) => `espell?db=${db} ${term}`;
      const countRequest = (term: string) => `esearch?db=pubmed&rettype=count ${term}`;

      /** Answers one request, given in the form the two builders above write. */
      type Answer = (request: string, signal: AbortSignal | undefined) => Promise<string>;

      /**
       * A service whose every request `answer` replies to, parsed by the real
       * response handler, with no retries; `requests` records each one in the
       * order it was sent.
       */
      function checkedService(answer: Answer) {
        const requests: string[] = [];
        const makeRequest = vi.fn(
          (endpoint: string, params: NcbiRequestParams, options?: NcbiRequestOptions) => {
            const rettype = params.rettype === undefined ? '' : `&rettype=${params.rettype}`;
            const request = `${endpoint}?db=${params.db}${rettype} ${params.term}`;
            requests.push(request);
            return answer(request, options?.signal);
          },
        );
        const service = new NcbiService(
          { makeRequest } as unknown as NcbiApiClient,
          idleQueue(),
          new NcbiResponseHandler(),
          0,
          TEST_DEADLINE_MS,
        );
        return { service, requests };
      }

      /** Replies as NCBI did on 2026-11-21; a request the captures don't hold fails the call. */
      const fromCaptures: Answer = async (request) => {
        const [route, ...words] = request.split(' ');
        const term = words.join(' ');
        if (route === 'espell?db=pubmed') return capturedCheckedEspell('pubmed', term);
        if (route === 'espell?db=mesh') return capturedCheckedEspell('mesh', term);
        const count = CAPTURED_COUNTS[term];
        if (route === 'esearch?db=pubmed&rettype=count' && count !== undefined) {
          return esearchCountBody(count);
        }
        throw new Error(`no capture answers ${request}`);
      };

      const unavailable = () =>
        Promise.reject(new McpError(JsonRpcErrorCode.ServiceUnavailable, 'NCBI did not answer'));

      // Measured against live ESpell and ESearch (2026-11-21); each row replays the captures.
      const CHECKED: [
        term: string,
        corrected: string,
        hasSuggestion: boolean,
        requests: string[],
      ][] = [
        // Correctly spelled, rewritten into a word PubMed holds once: dropped, and
        // the MeSH dictionary leaves the word as written.
        [
          'tirzepatide',
          'tirzepatide',
          false,
          [
            espellRequest('pubmed', 'tirzepatide'),
            countRequest('tirzepatide'),
            countRequest('irzepatide'),
            espellRequest('mesh', 'tirzepatide'),
          ],
        ],
        // Dropped, then corrected by the MeSH dictionary's word, which outnumbers it.
        [
          'tirzepatid',
          'tirzepatide',
          true,
          [
            espellRequest('pubmed', 'tirzepatid'),
            countRequest('tirzepatid'),
            countRequest('irzepatide'),
            espellRequest('mesh', 'tirzepatid'),
            countRequest('tirzepatide'),
          ],
        ],
        // Dropped; the MeSH dictionary's `crispa` is rarer than `crispr`, which stays.
        [
          'crispr screen',
          'crispr screen',
          false,
          [
            espellRequest('pubmed', 'crispr screen'),
            countRequest('crispr'),
            countRequest('crispri'),
            espellRequest('mesh', 'crispr screen'),
            countRequest('crispa'),
          ],
        ],
        [
          '"heart failure"[tiab] AND tirzepatid',
          '"heart failure"[tiab] AND tirzepatide',
          true,
          [
            espellRequest('pubmed', '"heart failure"[tiab] AND tirzepatid'),
            countRequest('tirzepatid'),
            countRequest('irzepatide'),
            espellRequest('mesh', '"heart failure"[tiab] AND tirzepatid'),
            countRequest('tirzepatide'),
          ],
        ],
        // As common as the word it replaces: applied.
        [
          'dexamethazone',
          'dexamethasone',
          true,
          [
            espellRequest('pubmed', 'dexamethazone'),
            countRequest('dexamethazone'),
            countRequest('dexamethasone'),
          ],
        ],
        // A word PubMed holds no record of cannot be outnumbered, so its
        // replacement is never counted.
        [
          'metformn insulin resistence',
          'metformin insulin resistance',
          true,
          [
            espellRequest('pubmed', 'metformn insulin resistence'),
            countRequest('metformn'),
            countRequest('resistence'),
            countRequest('resistance'),
          ],
        ],
      ];

      it.each(CHECKED)('%j → %j', async (term, corrected, hasSuggestion) => {
        const { service } = checkedService(fromCaptures);
        expect(await service.eSpell({ db: 'pubmed', term })).toEqual({
          original: term,
          corrected,
          hasSuggestion,
        });
      });

      it.each(CHECKED)('%j sends only the requests its checks need', async (term, ...rest) => {
        const { service, requests } = checkedService(fromCaptures);
        await service.eSpell({ db: 'pubmed', term });
        expect(requests).toEqual(rest[2]);
      });

      it('covers every record-count capture', () => {
        expect(CHECKED.map(([term]) => term).toSorted()).toEqual(CHECKED_TERMS.toSorted());
      });

      it.each(['IL6', 'HbA1c', 'breast cancer[mesh]', '1918 influenza pandemc'])(
        'sends one request for %j, which ESpell leaves as written',
        async (term) => {
          const { service, mockApiClient } = espellService(capturedEspell(term));
          expect(await service.eSpell({ db: 'pubmed', term })).toEqual({
            original: term,
            corrected: term,
            hasSuggestion: false,
          });
          expect(mockApiClient.makeRequest).toHaveBeenCalledTimes(1);
        },
      );

      /** `count` words, `cancra`, `cancrb`, …, which ESpell replaces with `cancera`, `cancerb`, …. */
      const misspelled = (count: number) => {
        const words = Array.from(
          { length: count },
          (_, i) => `cancr${String.fromCharCode(97 + i)}`,
        );
        const replacements = words.map((word) => word.replace('cancr', 'cancer'));
        const query = words.join(' ');
        const segments = replacements.map(
          (replacement, i) =>
            `<Original>${i === 0 ? '' : ' '}</Original><Replaced>${replacement}</Replaced>`,
        );
        return { words, replacements, query, body: spelled(query, segments.join('')) };
      };

      /**
       * Answers `db=pubmed` with `body`, `db=mesh` with `mesh`, and each count
       * from `counts`, 5 for a term it doesn't list.
       */
      const answering =
        (body: string, counts: Record<string, number> = {}, mesh?: string): Answer =>
        async (request) => {
          const term = request.slice(request.indexOf(' ') + 1);
          if (request.startsWith('espell?db=pubmed ')) return body;
          if (request.startsWith('espell?db=mesh ') && mesh !== undefined) return mesh;
          if (request.startsWith('esearch?')) return esearchCountBody(counts[term] ?? 5);
          throw new Error(`unexpected request ${request}`);
        };

      it('stops at 12 requests and applies every later correction as ESpell wrote it', async () => {
        const { words, replacements, query, body } = misspelled(10);
        const { service, requests } = checkedService(answering(body));

        const result = await service.eSpell({ db: 'pubmed', term: query });

        expect(requests).toEqual([
          espellRequest('pubmed', query),
          ...words
            .slice(0, 6)
            .flatMap((word, i) => [countRequest(word), countRequest(replacements[i] ?? '')]),
        ]);
        expect(result).toEqual({
          original: query,
          corrected: replacements.join(' '),
          hasSuggestion: true,
          skippedChecks: words.slice(6).map((word, i) => ({
            check: 'count',
            word,
            replacement: replacements[i + 6],
            reason: 'request_cap',
          })),
        });
      });

      it('keeps a dropped word as written when the cap leaves no request for the MeSH dictionary', async () => {
        const { words, replacements, query, body } = misspelled(6);
        const { service, requests } = checkedService(answering(body, { cancera: 0 }));

        const result = await service.eSpell({ db: 'pubmed', term: query });

        expect(requests).toHaveLength(13);
        expect(requests).not.toContain(espellRequest('mesh', query));
        expect(result).toEqual({
          original: query,
          corrected: ['cancra', ...replacements.slice(1)].join(' '),
          hasSuggestion: true,
          skippedChecks: [
            { check: 'mesh', word: words[0], replacement: 'cancera', reason: 'request_cap' },
          ],
        });
      });

      it('spends the 12th request on the first MeSH word and keeps the next dropped word as written', async () => {
        const { words, replacements, query, body } = misspelled(5);
        const mesh = spelled(
          query,
          '<Original></Original><Replaced>cancroa</Replaced><Original> </Original><Replaced>cancrob</Replaced><Original> cancrc cancrd cancre</Original>',
        );
        const counts = { cancera: 0, cancerb: 0, cancroa: 50, cancrob: 50 };
        const { service, requests } = checkedService(answering(body, counts, mesh));

        const result = await service.eSpell({ db: 'pubmed', term: query });

        expect(requests).toEqual([
          espellRequest('pubmed', query),
          ...words.flatMap((word, i) => [countRequest(word), countRequest(replacements[i] ?? '')]),
          espellRequest('mesh', query),
          countRequest('cancroa'),
        ]);
        expect(result).toEqual({
          original: query,
          corrected: ['cancroa', 'cancrb', ...replacements.slice(2)].join(' '),
          hasSuggestion: true,
          skippedChecks: [
            { check: 'mesh', word: 'cancrb', replacement: 'cancerb', reason: 'request_cap' },
          ],
        });
      });

      it('sends no 12th request for a correction whose two counts arrive with 11 sent', async () => {
        // `cancra` has no PubMed record, so its check costs one request; five pairs follow.
        const { query, body } = misspelled(7);
        const { service, requests } = checkedService(answering(body, { cancra: 0 }));

        const result = await service.eSpell({ db: 'pubmed', term: query });

        expect(requests).toEqual([
          espellRequest('pubmed', query),
          countRequest('cancra'),
          ...['b', 'c', 'd', 'e', 'f'].flatMap((x) => [
            countRequest(`cancr${x}`),
            countRequest(`cancer${x}`),
          ]),
        ]);
        expect(result).toEqual({
          original: query,
          corrected: 'cancera cancerb cancerc cancerd cancere cancerf cancerg',
          hasSuggestion: true,
          skippedChecks: [
            { check: 'count', word: 'cancrg', replacement: 'cancerg', reason: 'request_cap' },
          ],
        });
      });

      it('sends nothing once the cap stops a check, not even a MeSH lookup that would fit under it', async () => {
        // `cancra` is dropped (2 requests), `cancrb` has no record (1), and four pairs
        // follow (8): `cancrg`'s pair would make 13, the MeSH lookup alone 12.
        const { query, body } = misspelled(7);
        const mesh = spelled(query, `<Original>${query}</Original>`);
        const { service, requests } = checkedService(
          answering(body, { cancra: 5, cancera: 0, cancrb: 0 }, mesh),
        );

        const result = await service.eSpell({ db: 'pubmed', term: query });

        expect(requests).toEqual([
          espellRequest('pubmed', query),
          countRequest('cancra'),
          countRequest('cancera'),
          countRequest('cancrb'),
          ...['c', 'd', 'e', 'f'].flatMap((x) => [
            countRequest(`cancr${x}`),
            countRequest(`cancer${x}`),
          ]),
        ]);
        expect(result).toEqual({
          original: query,
          corrected: 'cancra cancerb cancerc cancerd cancere cancerf cancerg',
          hasSuggestion: true,
          skippedChecks: [
            { check: 'count', word: 'cancrg', replacement: 'cancerg', reason: 'request_cap' },
            { check: 'mesh', word: 'cancra', replacement: 'cancera', reason: 'request_cap' },
          ],
        });
      });

      it('keeps a dropped word when the MeSH dictionary’s word holds only as many records', async () => {
        const { query, body } = misspelled(1);
        const mesh = spelled(query, '<Original></Original><Replaced>cancroa</Replaced>');
        const { service, requests } = checkedService(
          answering(body, { cancra: 5, cancera: 0, cancroa: 5 }, mesh),
        );

        expect(await service.eSpell({ db: 'pubmed', term: query })).toEqual({
          original: query,
          corrected: 'cancra',
          hasSuggestion: false,
        });
        expect(requests).toEqual([
          espellRequest('pubmed', query),
          countRequest('cancra'),
          countRequest('cancera'),
          espellRequest('mesh', query),
          countRequest('cancroa'),
        ]);
      });

      it('keeps a dropped word when the MeSH dictionary replaces a span that runs past it', async () => {
        const query = 'cancr a';
        const body = spelled(
          query,
          '<Original></Original><Replaced>cancer</Replaced><Original> a</Original>',
        );
        // One replacement for both words, starting where the dropped `cancr` starts.
        const mesh = spelled(query, '<Original></Original><Replaced>cancera</Replaced>');
        const { service, requests } = checkedService(
          answering(body, { cancr: 5, cancer: 0, cancera: 50 }, mesh),
        );

        expect(await service.eSpell({ db: 'pubmed', term: query })).toEqual({
          original: query,
          corrected: 'cancr a',
          hasSuggestion: false,
        });
        expect(requests).toEqual([
          espellRequest('pubmed', query),
          countRequest('cancr'),
          countRequest('cancer'),
          espellRequest('mesh', query),
        ]);
      });

      it('counts a word once however often the query repeats it', async () => {
        const query = 'cancr AND cancr';
        const body = spelled(
          query,
          '<Original></Original><Replaced>cancer</Replaced><Original> AND </Original><Replaced>cancer</Replaced>',
        );
        const { service, requests } = checkedService(answering(body));

        expect(await service.eSpell({ db: 'pubmed', term: query })).toEqual({
          original: query,
          corrected: 'cancer AND cancer',
          hasSuggestion: true,
        });
        expect(requests).toEqual([
          espellRequest('pubmed', query),
          countRequest('cancr'),
          countRequest('cancer'),
        ]);
      });

      it('applies a correction unchecked when a count fails, and still checks the next', async () => {
        const { words, replacements, query, body } = misspelled(2);
        const answer = answering(body);
        const { service, requests } = checkedService((request, signal) =>
          request === countRequest('cancera') ? unavailable() : answer(request, signal),
        );

        expect(await service.eSpell({ db: 'pubmed', term: query })).toEqual({
          original: query,
          corrected: replacements.join(' '),
          hasSuggestion: true,
          skippedChecks: [
            { check: 'count', word: words[0], replacement: 'cancera', reason: 'request_failed' },
          ],
        });
        expect(requests).toEqual([
          espellRequest('pubmed', query),
          countRequest('cancra'),
          countRequest('cancera'),
          countRequest('cancrb'),
          countRequest('cancerb'),
        ]);
      });

      it('applies a correction unchecked when a count answers a document with no <eSearchResult>', async () => {
        const { words, replacements, query, body } = misspelled(1);
        const answer = answering(body);
        const { service } = checkedService((request, signal) =>
          request === countRequest('cancera')
            ? Promise.resolve('<?xml version="1.0"?>\n<eSummaryResult><DocSum/></eSummaryResult>')
            : answer(request, signal),
        );

        expect(await service.eSpell({ db: 'pubmed', term: query })).toEqual({
          original: query,
          corrected: replacements.join(' '),
          hasSuggestion: true,
          skippedChecks: [
            { check: 'count', word: words[0], replacement: 'cancera', reason: 'request_failed' },
          ],
        });
      });

      it('applies a correction unchecked when a count answers no <Count>', async () => {
        const { words, replacements, query, body } = misspelled(1);
        // A MeSH dictionary with nothing to offer, should the correction be dropped.
        const answer = answering(body, {}, spelled(query, `<Original>${query}</Original>`));
        const { service, requests } = checkedService((request, signal) =>
          request === countRequest('cancera')
            ? Promise.resolve('<?xml version="1.0"?>\n<eSearchResult></eSearchResult>')
            : answer(request, signal),
        );

        expect(await service.eSpell({ db: 'pubmed', term: query })).toEqual({
          original: query,
          corrected: replacements.join(' '),
          hasSuggestion: true,
          skippedChecks: [
            { check: 'count', word: words[0], replacement: 'cancera', reason: 'request_failed' },
          ],
        });
        expect(requests).toEqual([
          espellRequest('pubmed', query),
          countRequest('cancra'),
          countRequest('cancera'),
        ]);
      });

      it('keeps a dropped word as written, naming its MeSH lookup, when the MeSH dictionary answers a document with no <eSpellResult>', async () => {
        const { service, requests } = checkedService((request, signal) =>
          request === espellRequest('mesh', 'tirzepatid')
            ? Promise.resolve(
                '<?xml version="1.0" encoding="UTF-8"?>\n<html xmlns="http://www.w3.org/1999/xhtml"><body><p>Service temporarily unavailable.</p></body></html>',
              )
            : fromCaptures(request, signal),
        );

        expect(await service.eSpell({ db: 'pubmed', term: 'tirzepatid' })).toEqual({
          original: 'tirzepatid',
          corrected: 'tirzepatid',
          hasSuggestion: false,
          skippedChecks: [
            {
              check: 'mesh',
              word: 'tirzepatid',
              replacement: 'irzepatide',
              reason: 'request_failed',
            },
          ],
        });
        expect(requests).toEqual([
          espellRequest('pubmed', 'tirzepatid'),
          countRequest('tirzepatid'),
          countRequest('irzepatide'),
          espellRequest('mesh', 'tirzepatid'),
        ]);
      });

      it.each([
        ['the MeSH dictionary’s answer', espellRequest('mesh', 'tirzepatid')],
        ['the count of the MeSH dictionary’s word', countRequest('tirzepatide')],
      ])('keeps a dropped word as written when %s fails', async (_label, failing) => {
        const { service } = checkedService((request, signal) =>
          request === failing ? unavailable() : fromCaptures(request, signal),
        );

        expect(await service.eSpell({ db: 'pubmed', term: 'tirzepatid' })).toEqual({
          original: 'tirzepatid',
          corrected: 'tirzepatid',
          hasSuggestion: false,
          skippedChecks: [
            {
              check: 'mesh',
              word: 'tirzepatid',
              replacement: 'irzepatide',
              reason: 'request_failed',
            },
          ],
        });
      });

      it('rejects with an unclassified error a check throws instead of degrading on it', async () => {
        const defect = new TypeError('not an NCBI failure');
        const { service } = checkedService((request, signal) =>
          request === countRequest('irzepatide')
            ? Promise.reject(defect)
            : fromCaptures(request, signal),
        );

        await expect(service.eSpell({ db: 'pubmed', term: 'tirzepatide' })).rejects.toBe(defect);
      });

      it('rejects with the caller’s reason when the caller cancels during a check', async () => {
        const controller = new AbortController();
        // A classified reason, as the framework's own cancellation is: one the checks
        // would otherwise degrade on as a failed NCBI request.
        const reason = new McpError(
          JsonRpcErrorCode.RequestCancelled,
          'caller cancelled mid-check',
        );
        const { service, requests } = checkedService((request, signal) => {
          if (request !== countRequest('irzepatide')) return fromCaptures(request, signal);
          controller.abort(reason);
          // The request then fails with an error of its own.
          return unavailable();
        });

        await expect(
          service.eSpell({ db: 'pubmed', term: 'tirzepatide' }, { signal: controller.signal }),
        ).rejects.toBe(reason);
        // No MeSH lookup follows the cancellation.
        expect(requests).toEqual([
          espellRequest('pubmed', 'tirzepatide'),
          countRequest('tirzepatide'),
          countRequest('irzepatide'),
        ]);
      });

      describe('the 10 s bound across every check', () => {
        /** Fake-clock origin. Nonzero so no scheduler reads a zero timestamp as "never started". */
        const T0 = 1_000_000;

        beforeEach(() => {
          vi.useFakeTimers({ now: T0 });
        });

        afterEach(() => {
          vi.useRealTimers();
        });

        /** A request that ends only when its signal aborts, as one NCBI never answers does. */
        const hang = (signal: AbortSignal | undefined) =>
          new Promise<string>((_, reject) => {
            signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
          });

        it('applies a correction unchecked when its count hangs past the bound, and checks nothing after', async () => {
          const { words, replacements, query, body } = misspelled(2);
          const answer = answering(body);
          const { service, requests } = checkedService((request, signal) =>
            request === countRequest('cancera') ? hang(signal) : answer(request, signal),
          );

          const call = service.eSpell({ db: 'pubmed', term: query });
          expect(await driveUntilSettled(track(call))).toEqual({ ok: true });

          expect(Date.now() - T0).toBe(10_000);
          expect(await call).toEqual({
            original: query,
            corrected: replacements.join(' '),
            hasSuggestion: true,
            skippedChecks: words.map((word, i) => ({
              check: 'count',
              word,
              replacement: replacements[i],
              reason: 'time_limit',
            })),
          });
          expect(requests).toEqual([
            espellRequest('pubmed', query),
            countRequest('cancra'),
            countRequest('cancera'),
          ]);
          expect(vi.getTimerCount()).toBe(0);
        });

        it('keeps a dropped word as written when the MeSH dictionary hangs past the bound', async () => {
          const { service } = checkedService((request, signal) =>
            request === espellRequest('mesh', 'tirzepatid')
              ? hang(signal)
              : fromCaptures(request, signal),
          );

          const call = service.eSpell({ db: 'pubmed', term: 'tirzepatid' });
          expect(await driveUntilSettled(track(call))).toEqual({ ok: true });

          expect(Date.now() - T0).toBe(10_000);
          expect(await call).toEqual({
            original: 'tirzepatid',
            corrected: 'tirzepatid',
            hasSuggestion: false,
            skippedChecks: [
              {
                check: 'mesh',
                word: 'tirzepatid',
                replacement: 'irzepatide',
                reason: 'time_limit',
              },
            ],
          });
          expect(vi.getTimerCount()).toBe(0);
        });

        it('clears its timer when every check finishes inside the bound', async () => {
          const { service } = checkedService(fromCaptures);

          await service.eSpell({ db: 'pubmed', term: 'tirzepatid' });

          expect(Date.now() - T0).toBe(0);
          expect(vi.getTimerCount()).toBe(0);
        });

        it('clears its timer when a check rejects', async () => {
          const defect = new TypeError('not an NCBI failure');
          const { service } = checkedService((request, signal) =>
            request === countRequest('irzepatide')
              ? Promise.reject(defect)
              : fromCaptures(request, signal),
          );

          await expect(service.eSpell({ db: 'pubmed', term: 'tirzepatide' })).rejects.toBe(defect);
          expect(vi.getTimerCount()).toBe(0);
        });

        it('checks nothing once the bound runs out, not even a repeated word whose counts are known', async () => {
          const query = 'cancr AND cancr';
          const body = spelled(
            query,
            '<Original></Original><Replaced>cancer</Replaced><Original> AND </Original><Replaced>cancer</Replaced>',
          );
          const answer = answering(body);
          // The count of `cancer` answers 1 ms after the bound fires, as a request that
          // ignores its signal does.
          const { service, requests } = checkedService((request, signal) =>
            request === countRequest('cancer')
              ? new Promise<string>((resolve) =>
                  setTimeout(() => resolve(esearchCountBody(5)), 10_001),
                )
              : answer(request, signal),
          );

          const call = service.eSpell({ db: 'pubmed', term: query });
          expect(await driveUntilSettled(track(call))).toEqual({ ok: true });

          expect(Date.now() - T0).toBe(10_001);
          expect(await call).toEqual({
            original: query,
            corrected: 'cancer AND cancer',
            hasSuggestion: true,
            skippedChecks: [
              { check: 'count', word: 'cancr', replacement: 'cancer', reason: 'time_limit' },
            ],
          });
          expect(requests).toEqual([
            espellRequest('pubmed', query),
            countRequest('cancr'),
            countRequest('cancer'),
          ]);
          expect(vi.getTimerCount()).toBe(0);
        });
      });

      /**
       * The checks run under the smaller of their own 10 s and the time the tool call
       * has left, and the ESpell request under the tool call's deadline (#310). Checks
       * the deadline cuts short degrade as the 10 s bound's do; the call never fails on them.
       */
      describe('under the tool call’s deadline (#310)', () => {
        /** Fake-clock origin. Nonzero so no scheduler reads a zero timestamp as "never started". */
        const T0 = 1_000_000;

        beforeEach(() => {
          vi.useFakeTimers({ now: T0 });
        });

        afterEach(() => {
          vi.useRealTimers();
        });

        /** A tool call deadline 50 s long with `leftMs` left on it now. */
        const deadlineWith = (leftMs: number): CallDeadline => ({
          expiresAt: Date.now() + leftMs,
          totalMs: 50_000,
        });

        /** A request that ends only when its signal aborts, as one NCBI never answers does. */
        const hang = (signal: AbortSignal | undefined) =>
          new Promise<string>((_, reject) => {
            signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
          });

        it('stops the checks at the deadline when it has under 10 s left, applying the correction unchecked', async () => {
          const { words, replacements, query, body } = misspelled(2);
          const answer = answering(body);
          const { service, requests } = checkedService((request, signal) =>
            request === countRequest('cancera') ? hang(signal) : answer(request, signal),
          );

          const call = service.eSpell(
            { db: 'pubmed', term: query },
            { deadline: deadlineWith(4_000) },
          );
          expect(await driveUntilSettled(track(call))).toEqual({ ok: true });

          expect(Date.now() - T0).toBe(4_000);
          expect(await call).toEqual({
            original: query,
            corrected: replacements.join(' '),
            hasSuggestion: true,
            skippedChecks: words.map((word, i) => ({
              check: 'count',
              word,
              replacement: replacements[i],
              reason: 'time_limit',
            })),
          });
          expect(requests).toEqual([
            espellRequest('pubmed', query),
            countRequest('cancra'),
            countRequest('cancera'),
          ]);
          expect(vi.getTimerCount()).toBe(0);
        });

        it('keeps a dropped word as written when the deadline runs out during its MeSH lookup', async () => {
          const { service } = checkedService((request, signal) =>
            request === espellRequest('mesh', 'tirzepatid')
              ? hang(signal)
              : fromCaptures(request, signal),
          );

          const call = service.eSpell(
            { db: 'pubmed', term: 'tirzepatid' },
            { deadline: deadlineWith(4_000) },
          );
          expect(await driveUntilSettled(track(call))).toEqual({ ok: true });

          expect(Date.now() - T0).toBe(4_000);
          expect(await call).toEqual({
            original: 'tirzepatid',
            corrected: 'tirzepatid',
            hasSuggestion: false,
            skippedChecks: [
              {
                check: 'mesh',
                word: 'tirzepatid',
                replacement: 'irzepatide',
                reason: 'time_limit',
              },
            ],
          });
          expect(vi.getTimerCount()).toBe(0);
        });

        it('still stops the checks at 10 s when the deadline has more left', async () => {
          const { query, body } = misspelled(1);
          const answer = answering(body);
          const { service } = checkedService((request, signal) =>
            request === countRequest('cancera') ? hang(signal) : answer(request, signal),
          );

          const call = service.eSpell(
            { db: 'pubmed', term: query },
            { deadline: deadlineWith(30_000) },
          );
          expect(await driveUntilSettled(track(call))).toEqual({ ok: true });

          expect(Date.now() - T0).toBe(10_000);
          expect((await call).skippedChecks).toEqual([
            { check: 'count', word: 'cancra', replacement: 'cancera', reason: 'time_limit' },
          ]);
        });

        it('sends no check once ESpell answers on a spent deadline, applying every correction unchecked', async () => {
          // ESpell answers 1 ms before the deadline, leaving the checks none.
          const { words, replacements, query, body } = misspelled(2);
          const answer = answering(body);
          const { service, requests } = checkedService((request, signal) =>
            request.startsWith('espell?')
              ? new Promise<string>((resolve) => setTimeout(() => resolve(body), 999))
              : answer(request, signal),
          );

          const call = service.eSpell(
            { db: 'pubmed', term: query },
            { deadline: deadlineWith(1_000) },
          );
          expect(await driveUntilSettled(track(call))).toEqual({ ok: true });

          expect(Date.now() - T0).toBe(999);
          expect(await call).toEqual({
            original: query,
            corrected: replacements.join(' '),
            hasSuggestion: true,
            skippedChecks: words.map((word, i) => ({
              check: 'count',
              word,
              replacement: replacements[i],
              reason: 'time_limit',
            })),
          });
          expect(requests).toEqual([espellRequest('pubmed', query)]);
          expect(vi.getTimerCount()).toBe(0);
        });

        it('rejects with the caller’s reason when the caller cancels as ESpell answers on a spent deadline', async () => {
          const controller = new AbortController();
          const reason = new Error('caller cancelled as ESpell answered');
          const { query, body } = misspelled(1);
          const { service, requests } = checkedService(
            () =>
              new Promise<string>((resolve) =>
                setTimeout(() => {
                  controller.abort(reason);
                  resolve(body);
                }, 999),
              ),
          );

          const outcome = await driveUntilSettled(
            track(
              service.eSpell(
                { db: 'pubmed', term: query },
                { deadline: deadlineWith(1_000), signal: controller.signal },
              ),
            ),
          );

          expect(outcome).toEqual({ ok: false, error: reason });
          expect(requests).toEqual([espellRequest('pubmed', query)]);
        });

        it('fails the call when the ESpell request itself outlasts the deadline', async () => {
          const { service } = checkedService((_request, signal) => hang(signal));

          const outcome = await driveUntilSettled(
            track(
              service.eSpell({ db: 'pubmed', term: 'cancra' }, { deadline: deadlineWith(4_000) }),
            ),
          );

          expect(outcome).toMatchObject({
            ok: false,
            error: {
              code: JsonRpcErrorCode.Timeout,
              data: { reason: 'ncbi_deadline_exceeded', deadlineMs: 50_000 },
            },
          });
          expect(Date.now() - T0).toBe(4_000);
        });

        it('rejects with the caller’s reason when the caller cancels a check under the deadline', async () => {
          const controller = new AbortController();
          const reason = new Error('caller cancelled mid-check');
          const { query, body } = misspelled(1);
          const answer = answering(body);
          const { service } = checkedService((request, signal) =>
            request === countRequest('cancera') ? hang(signal) : answer(request, signal),
          );

          const call = track(
            service.eSpell(
              { db: 'pubmed', term: query },
              { deadline: deadlineWith(4_000), signal: controller.signal },
            ),
          );
          await vi.advanceTimersByTimeAsync(2_000);
          controller.abort(reason);
          await vi.advanceTimersByTimeAsync(0);

          expect(call.outcome).toEqual({ ok: false, error: reason });
          expect(vi.getTimerCount()).toBe(0);
        });
      });
    });
  });

  describe('rebuildSpelledQuery — linear time on adversarial input (#241)', () => {
    /** CPU time of `run`, in ms — this thread's user + system time, not wall clock. */
    const cpuMs = (run: () => void): number => {
      const start = process.threadCpuUsage();
      run();
      const { user, system } = process.threadCpuUsage(start);
      return (user + system) / 1000;
    };

    /**
     * Fastest of three single-call measurements after one warm-up call — the least noisy reading
     * of the work that keeps the 320k step inside the suite's per-test timeout under full load.
     */
    const fastestMs = ([query, segments]: [string, SpelledSegment[]]): number => {
      rebuildSpelledQuery(query, segments);
      return Math.min(
        ...Array.from({ length: 3 }, () => cpuMs(() => rebuildSpelledQuery(query, segments))),
      );
    };

    const original = (text: string): SpelledSegment => ({ kind: 'Original', text });
    const replaced = (text: string): SpelledSegment => ({ kind: 'Replaced', text });

    it.each<[string, (n: number) => [string, SpelledSegment[]]]>([
      [
        'one applied replacement per word',
        (n) => {
          const words = Math.floor(n / 6);
          return [
            'cancr '.repeat(words),
            Array.from({ length: words }, (_, i) => [
              original(i === 0 ? '' : ' '),
              replaced('cancer'),
            ]).flat(),
          ];
        },
      ],
      [
        'a span and a replacement of near-equal length, three edits apart',
        (n) => {
          const half = 'a'.repeat(Math.floor(n / 2) - 2);
          return [`x${half}y${half}z`, [original(''), replaced(`q${half}r${half}s`)]];
        },
      ],
      [
        'an <Original> that is never found',
        (n) => ['a'.repeat(n), [original(''), replaced('b'), original('ab')]],
      ],
      [
        'an <Original> that matches the text all but its last character',
        (n) => ['a'.repeat(n), [original(''), replaced('b'), original(`${'a'.repeat(n / 2)}b`)]],
      ],
      [
        'a span of uppercase letters and digits',
        (n) => [`${'AB1'.repeat(Math.floor(n / 3))}`, [original(''), replaced('ab')]],
      ],
      [
        'a field tag after every word, each rewritten by ESpell (#250)',
        (n) => {
          const words = Math.floor(n / 12);
          return [
            'cancr[tiab] '.repeat(words),
            Array.from({ length: words }, (_, i) => [
              original(i === 0 ? '' : ' '),
              replaced('cancer'),
              original('['),
              replaced('tia'),
              original(']'),
            ]).flat(),
          ];
        },
      ],
      [
        'one span across many field tags (#250)',
        (n) => [`x${'[a]'.repeat(Math.floor(n / 3))}`, [original(''), replaced('y')]],
      ],
      [
        'brackets with no closing partner (#250)',
        (n) => [`${'['.repeat(n - 1)}a`, [original('['.repeat(n - 1)), replaced('b')]],
      ],
      [
        'one long line ending in a break',
        (n) => [`${'§1 x'.repeat(n / 4)}\ny`, [original(''), replaced('q')]],
      ],
      ['line breaks throughout', (n) => ['  \r\n'.repeat(n / 4), [original(''), replaced('q')]]],
    ])('scales linearly from 5k to 320k characters: %s', (_label, build) => {
      // Doubling from 5k, each size checked against the absolute bound before the next runs.
      const times: number[] = [];
      for (let n = 5_000; n <= 320_000; n *= 2) {
        const ms = fastestMs(build(n));
        expect(ms).toBeLessThan(400);
        times.push(ms);
      }
      // Linear work grows 64× across the span; quadratic grows 4096×.
      expect((times.at(-1) ?? 0) / Math.max(times[0] ?? 0, 0.05)).toBeLessThan(256);
    });

    // Each query's replaced word lies inside the value of an indexed field, so
    // at every size the rebuild keeps the query as written (#259).
    it.each<[string, (n: number) => [string, SpelledSegment[]]]>([
      [
        'an indexed tag after every word, each value rewritten by ESpell',
        (n) => {
          const words = Math.floor(n / 10);
          return [
            'zhang[au] '.repeat(words),
            [
              original(''),
              ...Array.from({ length: words }, () => [replaced('jhang'), original('[au] ')]).flat(),
            ],
          ];
        },
      ],
      [
        'an operator before every word ahead of one indexed value',
        (n) => {
          const before = 'ab AND '.repeat(Math.floor(n / 7));
          return [`${before}ab[au]`, [original(before), replaced('ac'), original('[au]')]];
        },
      ],
      [
        'operator prefixes that never complete',
        (n) => {
          const rest = `${' AN'.repeat(Math.floor(n / 3))}[au]`;
          return [`ab${rest}`, [original(''), replaced('ac'), original(rest)]];
        },
      ],
      [
        'quotes with no partner before a quoted indexed value',
        (n) => {
          const quotes = '"'.repeat(n - 6);
          return [`${quotes}ab"[sb]`, [original(quotes), replaced('ac'), original('"[sb]')]];
        },
      ],
      [
        'whitespace with no operator before an indexed tag',
        (n) => {
          const rest = `${' '.repeat(n)}[mh]`;
          return [`ab${rest}`, [original(''), replaced('ac'), original(rest)]];
        },
      ],
      [
        'one long bracket naming a tag and a modifier',
        (n) => {
          const rest = `[mh${' '.repeat(n)}:noexp]`;
          return [`ab${rest}`, [original(''), replaced('ac'), original(rest)]];
        },
      ],
    ])(
      'keeps an indexed value as written from 5k to 320k characters: %s (#259)',
      (_label, build) => {
        // Doubling from 5k, each size checked against the outcome and the absolute
        // bound before the next runs.
        const times: number[] = [];
        for (let n = 5_000; n <= 320_000; n *= 2) {
          const [query, segments] = build(n);
          expect(rebuildSpelledQuery(query, segments)).toEqual({
            corrected: query,
            hasSuggestion: false,
          });
          const ms = fastestMs([query, segments]);
          expect(ms).toBeLessThan(400);
          times.push(ms);
        }
        // Linear work grows 64× across the span; quadratic grows 4096×.
        expect((times.at(-1) ?? 0) / Math.max(times[0] ?? 0, 0.05)).toBeLessThan(256);
      },
    );
  });

  describe('eSummary', () => {
    it('returns summary result', async () => {
      const { service, mockApiClient, mockResponseHandler } = createMockService();
      (mockApiClient.makeRequest as ReturnType<typeof vi.fn>).mockResolvedValue('<xml/>');
      const mockResult = { DocumentSummarySet: { DocumentSummary: [] } };
      (mockResponseHandler.parseAndHandleResponse as ReturnType<typeof vi.fn>).mockReturnValue({
        eSummaryResult: mockResult,
      });

      const result = await service.eSummary({ db: 'pubmed', id: '123' });
      expect(result).toEqual(mockResult);
    });
  });

  describe('eFetch', () => {
    it('sends efetch as XML, switching to POST past 200 IDs, and returns the parsed response', async () => {
      const { service, mockApiClient, mockResponseHandler } = createMockService();
      const makeRequest = mockApiClient.makeRequest as ReturnType<typeof vi.fn>;
      makeRequest.mockResolvedValue('<xml/>');
      const mockData = { PubmedArticleSet: {} };
      (mockResponseHandler.parseAndHandleResponse as ReturnType<typeof vi.fn>).mockReturnValue(
        mockData,
      );
      const ids = (count: number) =>
        Array.from({ length: count }, (_, i) => String(i + 1)).join(',');

      expect(await service.eFetch({ db: 'pubmed', id: '123' })).toBe(mockData);
      await service.eFetch({ db: 'pubmed', id: ids(200) });
      await service.eFetch({ db: 'pubmed', id: ids(201) });

      expect(
        makeRequest.mock.calls.map(([endpoint, params, options]) => [
          endpoint,
          params,
          options?.retmode,
          options?.usePost,
        ]),
      ).toEqual([
        ['efetch', { db: 'pubmed', id: '123' }, 'xml', false],
        ['efetch', { db: 'pubmed', id: ids(200) }, 'xml', false],
        ['efetch', { db: 'pubmed', id: ids(201) }, 'xml', true],
      ]);
      expect(mockResponseHandler.parseAndHandleResponse).toHaveBeenCalledWith(
        '<xml/>',
        'efetch',
        expect.objectContaining({ retmode: 'xml' }),
      );
    });

    it('parses entity-heavy XML responses end to end', async () => {
      const mockApiClient = {
        makeRequest: vi.fn(),
      } as unknown as NcbiApiClient;
      const mockQueue = idleQueue();
      const service = new NcbiService(
        mockApiClient,
        mockQueue,
        new NcbiResponseHandler(),
        0,
        TEST_DEADLINE_MS,
      );

      const heavyTitle = `Signal${'&#x2013;'.repeat(1001)}axis`;
      (
        mockApiClient.makeRequest as ReturnType<typeof vi.fn>
      ).mockResolvedValue(`<?xml version="1.0"?>
<PubmedArticleSet>
  <PubmedArticle>
    <MedlineCitation>
      <PMID>12345</PMID>
      <Article>
        <ArticleTitle>${heavyTitle}</ArticleTitle>
        <Pagination>
          <MedlinePgn>100&#x2013;108</MedlinePgn>
        </Pagination>
        <Journal>
          <Title>Journal of Testing</Title>
          <JournalIssue>
            <PubDate>
              <Year>2024</Year>
            </PubDate>
          </JournalIssue>
        </Journal>
        <PublicationTypeList>
          <PublicationType>Journal Article</PublicationType>
        </PublicationTypeList>
      </Article>
    </MedlineCitation>
  </PubmedArticle>
</PubmedArticleSet>`);

      const result = await service.eFetch<Record<string, unknown>>({ db: 'pubmed', id: '12345' });
      const articleSet = result.PubmedArticleSet as Record<string, unknown>;
      const articles = articleSet.PubmedArticle as Record<string, unknown>[];
      const article = articles[0] as Record<string, unknown>;
      const medlineCitation = article.MedlineCitation as Record<string, unknown>;
      const parsedArticle = medlineCitation.Article as Record<string, unknown>;

      expect(articles).toHaveLength(1);
      expect(parsedArticle.ArticleTitle).toBe(`Signal${'\u2013'.repeat(1001)}axis`);
      expect((parsedArticle.Pagination as Record<string, unknown>).MedlinePgn).toBe('100\u2013108');
    });
  });

  describe('eLink', () => {
    it('sends elink with the caller’s params as XML and returns the parsed response', async () => {
      const { service, mockApiClient, mockResponseHandler } = createMockService();
      (mockApiClient.makeRequest as ReturnType<typeof vi.fn>).mockResolvedValue('<xml/>');
      const mockLinks = { eLinkResult: {} };
      (mockResponseHandler.parseAndHandleResponse as ReturnType<typeof vi.fn>).mockReturnValue(
        mockLinks,
      );
      const params = { db: 'pubmed', dbfrom: 'pubmed', id: '123', cmd: 'neighbor_score' };

      expect(await service.eLink(params)).toBe(mockLinks);
      expect(mockApiClient.makeRequest).toHaveBeenCalledWith(
        'elink',
        params,
        expect.objectContaining({ retmode: 'xml' }),
      );
      expect(mockResponseHandler.parseAndHandleResponse).toHaveBeenCalledWith(
        '<xml/>',
        'elink',
        expect.objectContaining({ retmode: 'xml' }),
      );
    });
  });

  describe('geoSeries (issue #384)', () => {
    const ELINK_REQUEST = {
      dbfrom: 'pubmed',
      db: 'gds',
      linkname: 'pubmed_gds',
      cmd: 'neighbor',
      retmode: 'xml',
    };

    /** A service over the real response handler, answering ELink and ESummary with these bodies. */
    const geoService = (elink: string, esummary?: string) => {
      const makeRequest = vi.fn(async (endpoint: string) => {
        const body = endpoint === 'elink' ? elink : esummary;
        if (body === undefined) throw new Error(`unexpected ${endpoint} request`);
        return body;
      });
      const service = new NcbiService(
        { makeRequest } as unknown as NcbiApiClient,
        idleQueue(),
        new NcbiResponseHandler(),
        0,
        TEST_DEADLINE_MS,
      );
      /** Each request's endpoint and params, in order. */
      const requests = () =>
        (makeRequest.mock.calls as unknown as [string, NcbiRequestParams][]).map(
          ([endpoint, params]) => [endpoint, params],
        );
      return { service, requests };
    };
    const seriesUids = (count: number) =>
      Array.from({ length: count }, (_, i) => String(200_000_001 + i));
    const seriesDocument = (uid: string, pmid: string) =>
      geoDocumentXml({
        ...(HIPS_SERIES[0] as GeoDocument),
        uid,
        accession: `GSE${Number(uid) - 200_000_000}`,
        pmids: [pmid],
      });

    /**
     * NCBI answers a misspelled `linkname` exactly as it answers an article with no
     * links, so nothing but this pin would notice one.
     */
    it('asks ELink for every PMID in one id, then ESummary for the series alone', async () => {
      const pmids = [HIPS_PMID, FIGSHARE_PMID];
      const { service, requests } = geoService(
        elinkXml(pmids, ['200246103', '100016188', '200225147', '5526']),
        geoSummaryXml([
          geoDocumentXml(HIPS_SERIES[0] as GeoDocument),
          seriesDocument('200225147', FIGSHARE_PMID),
        ]),
      );

      const lookup = await service.geoSeries(pmids);

      expect(requests()).toEqual([
        ['elink', { ...ELINK_REQUEST, id: '37587336,37588058' }],
        ['esummary', { db: 'gds', version: '2.0', id: '200246103,200225147', retmode: 'xml' }],
      ]);
      if (lookup.status !== 'described') throw new Error(`unexpected ${lookup.status}`);
      expect(lookup.undescribed).toEqual([]);
      expect(
        [...lookup.byPmid].map(([pmid, list]) => [pmid, list.map((s) => s.accession)]),
      ).toEqual([
        [HIPS_PMID, ['GSE246103']],
        [FIGSHARE_PMID, ['GSE225147']],
      ]);
    });

    it('sends no ESummary when no series is linked', async () => {
      const { service, requests } = geoService(elinkXml(['1', '2'], ['100016188']));
      expect(await service.geoSeries(['1', '2'])).toEqual({
        status: 'described',
        byPmid: new Map([
          ['1', []],
          ['2', []],
        ]),
        undescribed: [],
      });
      expect(requests().map(([endpoint]) => endpoint)).toEqual(['elink']);
    });

    it('describes 1,000 series and refuses to describe 1,001, counting series alone', async () => {
      const thousand = seriesUids(1_000);
      // A platform past the thousand does not count toward it.
      const atLimit = geoService(
        elinkXml(['1'], [...thousand, '100016188']),
        geoSummaryXml(thousand.map((uid) => seriesDocument(uid, '1'))),
      );
      const lookup = await atLimit.service.geoSeries(['1']);
      if (lookup.status !== 'described') throw new Error(`unexpected ${lookup.status}`);
      expect(lookup.byPmid.get('1')).toHaveLength(1_000);
      expect(atLimit.requests()[1]?.[1]).toMatchObject({ id: thousand.join(',') });

      const over = geoService(elinkXml(['1'], seriesUids(1_001)));
      expect(await over.service.geoSeries(['1'])).toEqual({
        status: 'over-limit',
        seriesCount: 1_001,
      });
      expect(over.requests().map(([endpoint]) => endpoint)).toEqual(['elink']);
    });

    it('sends both requests under the one deadline and signal it was given', async () => {
      const pmid = '1';
      const makeRequest = vi.fn(async (endpoint: string) =>
        endpoint === 'elink'
          ? elinkXml([pmid], ['200000001'])
          : geoSummaryXml([seriesDocument('200000001', pmid)]),
      );
      const service = new NcbiService(
        { makeRequest } as unknown as NcbiApiClient,
        idleQueue(),
        new NcbiResponseHandler(),
        0,
        TEST_DEADLINE_MS,
      );
      const spent: CallDeadline = { expiresAt: Date.now(), totalMs: 25_000 };
      await expect(service.geoSeries([pmid], { deadline: spent })).rejects.toMatchObject({
        data: { reason: 'ncbi_deadline_exceeded', deadlineMs: 25_000 },
      });
      expect(makeRequest).not.toHaveBeenCalled();

      const reason = new DOMException('stop', 'AbortError');
      const controller = new AbortController();
      makeRequest.mockImplementationOnce(async () => {
        controller.abort(reason);
        return elinkXml([pmid], ['200000001']);
      });
      await expect(service.geoSeries([pmid], { signal: controller.signal })).rejects.toBe(reason);
      expect(makeRequest).toHaveBeenCalledTimes(1);
    });
  });

  describe('eInfo', () => {
    it('sends einfo with the caller’s params as XML and returns the parsed response', async () => {
      const { service, mockApiClient, mockResponseHandler } = createMockService();
      (mockApiClient.makeRequest as ReturnType<typeof vi.fn>).mockResolvedValue('<xml/>');
      const mockInfo = { eInfoResult: { DbInfo: {} } };
      (mockResponseHandler.parseAndHandleResponse as ReturnType<typeof vi.fn>).mockReturnValue(
        mockInfo,
      );

      expect(await service.eInfo({ db: 'pubmed' })).toBe(mockInfo);
      expect(mockApiClient.makeRequest).toHaveBeenCalledWith(
        'einfo',
        { db: 'pubmed' },
        expect.objectContaining({ retmode: 'xml' }),
      );
      expect(mockResponseHandler.parseAndHandleResponse).toHaveBeenCalledWith(
        '<xml/>',
        'einfo',
        expect.objectContaining({ retmode: 'xml' }),
      );
    });
  });
});

/**
 * Mocked upstream responses carry the citation's 1-based position in the wire-key
 * slot (field 6), not the caller's `key` — ecitmatch.cgi echoes back whatever the
 * request put there, and `eCitMatch` submits positional tokens so the caller's
 * label never reaches NCBI's field parsing. The caller's label is restored on the
 * way out, so the asserted `key` on each result is still the one submitted.
 * (#113, #125)
 */
describe('NcbiService.eCitMatch', () => {
  it('formats bdata and parses matched response', async () => {
    const { service, mockApiClient, mockResponseHandler } = createMockService();
    (mockApiClient.makeRequest as ReturnType<typeof vi.fn>).mockResolvedValue('<xml/>');
    (mockResponseHandler.parseAndHandleResponse as ReturnType<typeof vi.fn>).mockReturnValue(
      'proc natl acad sci u s a|1991|88|3248|mann bj|1|8400044\r\n',
    );

    const results = await service.eCitMatch([
      {
        journal: 'proc natl acad sci u s a',
        year: '1991',
        volume: '88',
        firstPage: '3248',
        authorName: 'mann bj',
        key: 'ref1',
      },
    ]);

    expect(results).toEqual([{ key: 'ref1', matched: true, pmid: '8400044', status: 'matched' }]);
  });

  it('handles NOT_FOUND responses', async () => {
    const { service, mockApiClient, mockResponseHandler } = createMockService();
    (mockApiClient.makeRequest as ReturnType<typeof vi.fn>).mockResolvedValue('<xml/>');
    (mockResponseHandler.parseAndHandleResponse as ReturnType<typeof vi.fn>).mockReturnValue(
      'unknown|||||1|NOT_FOUND\r\n',
    );

    const results = await service.eCitMatch([{ key: 'ref1', journal: 'unknown' }]);
    expect(results).toEqual([
      { key: 'ref1', matched: false, pmid: null, status: 'not_found', detail: 'NOT_FOUND' },
    ]);
  });

  it('handles AMBIGUOUS responses', async () => {
    const { service, mockApiClient, mockResponseHandler } = createMockService();
    (mockApiClient.makeRequest as ReturnType<typeof vi.fn>).mockResolvedValue('<xml/>');
    (mockResponseHandler.parseAndHandleResponse as ReturnType<typeof vi.fn>).mockReturnValue(
      '|2020||||1|AMBIGUOUS\r\n',
    );

    const results = await service.eCitMatch([{ key: 'ref1', year: '2020' }]);
    expect(results).toEqual([
      { key: 'ref1', matched: false, pmid: null, status: 'ambiguous', detail: 'AMBIGUOUS' },
    ]);
  });

  it('parses AMBIGUOUS response with candidate PMIDs into candidatePmids array', async () => {
    const { service, mockApiClient, mockResponseHandler } = createMockService();
    (mockApiClient.makeRequest as ReturnType<typeof vi.fn>).mockResolvedValue('<xml/>');
    (mockResponseHandler.parseAndHandleResponse as ReturnType<typeof vi.fn>).mockReturnValue(
      'nature|2020|||zhang f|1|AMBIGUOUS 33057196,32076266,32025019\r\n',
    );

    const results = await service.eCitMatch([
      { journal: 'nature', year: '2020', authorName: 'zhang f', key: 'ref1' },
    ]);

    expect(results[0]).toEqual({
      key: 'ref1',
      matched: false,
      pmid: null,
      status: 'ambiguous',
      detail: 'AMBIGUOUS 33057196,32076266,32025019',
      candidatePmids: ['33057196', '32076266', '32025019'],
    });
  });

  it('parses multiple citations in one response', async () => {
    const { service, mockApiClient, mockResponseHandler } = createMockService();
    (mockApiClient.makeRequest as ReturnType<typeof vi.fn>).mockResolvedValue('<xml/>');
    (mockResponseHandler.parseAndHandleResponse as ReturnType<typeof vi.fn>).mockReturnValue(
      'nature|2020|||smith|1|12345\r\nscience|2021|||jones|2|NOT_FOUND\r\n',
    );

    const results = await service.eCitMatch([
      { journal: 'nature', year: '2020', authorName: 'smith', key: 'ref1' },
      { journal: 'science', year: '2021', authorName: 'jones', key: 'ref2' },
    ]);

    expect(results).toHaveLength(2);
    expect(results[0]).toEqual({ key: 'ref1', matched: true, pmid: '12345', status: 'matched' });
    expect(results[1]).toEqual({
      key: 'ref2',
      matched: false,
      pmid: null,
      status: 'not_found',
      detail: 'NOT_FOUND',
    });
  });

  it('fills empty fields with empty strings in bdata', async () => {
    const { service, mockApiClient, mockResponseHandler } = createMockService();
    (mockApiClient.makeRequest as ReturnType<typeof vi.fn>).mockResolvedValue('<xml/>');
    (mockResponseHandler.parseAndHandleResponse as ReturnType<typeof vi.fn>).mockReturnValue(
      '||||smith|1|12345\r\n',
    );

    await service.eCitMatch([{ authorName: 'smith', key: 'ref1' }]);

    // Field 6 is the wire key — the citation's position, not the caller's "ref1".
    const bdata = (mockApiClient.makeRequest as ReturnType<typeof vi.fn>).mock.calls[0]?.[1]?.bdata;
    expect(bdata).toBe('||||smith|1|');
  });

  it('reconciles dropped upstream rows as not_found (issue #54)', async () => {
    // Upstream only ever answers the first citation. The response stops at the
    // second, which is reported not_found; the third, requested again on its
    // own, gets no row either. (#193)
    const { service, mockApiClient, mockResponseHandler } = createMockService();
    (mockApiClient.makeRequest as ReturnType<typeof vi.fn>).mockResolvedValue('<xml/>');
    (mockResponseHandler.parseAndHandleResponse as ReturnType<typeof vi.fn>).mockReturnValue(
      'nature|2020|||smith|1|12345\r\n',
    );

    const results = await service.eCitMatch([
      { journal: 'nature', year: '2020', authorName: 'smith', key: 'ref1' },
      { journal: 'science', year: '2021', key: 'ref2' },
      { journal: 'lancet', key: 'ref3' },
    ]);

    expect(results).toHaveLength(3);
    expect(results[0]).toEqual({ key: 'ref1', matched: true, pmid: '12345', status: 'matched' });
    expect(results[1]).toEqual({ key: 'ref2', matched: false, pmid: null, status: 'not_found' });
    expect(results[2]).toEqual({ key: 'ref3', matched: false, pmid: null, status: 'not_found' });
    expect(mockApiClient.makeRequest).toHaveBeenCalledTimes(2);
  });

  it('preserves upstream row order and fills gaps (issue #54)', async () => {
    // Upstream returns the second citation but not the first or third. The
    // response stops at the third, the last line, so nothing is re-requested.
    const { service, mockApiClient, mockResponseHandler } = createMockService();
    (mockApiClient.makeRequest as ReturnType<typeof vi.fn>).mockResolvedValue('<xml/>');
    (mockResponseHandler.parseAndHandleResponse as ReturnType<typeof vi.fn>).mockReturnValue(
      '|2020||||2|NOT_FOUND\r\n',
    );

    const results = await service.eCitMatch([
      { journal: 'nature', key: 'ref1' },
      { year: '2020', key: 'ref2' },
      { journal: 'lancet', year: '2019', key: 'ref3' },
    ]);

    // Results must follow submission order, not upstream response order.
    expect(results).toHaveLength(3);
    expect(results[0]?.key).toBe('ref1');
    expect(results[0]?.status).toBe('not_found');
    expect(results[1]?.key).toBe('ref2');
    expect(results[1]?.status).toBe('not_found');
    expect(results[2]?.key).toBe('ref3');
    expect(results[2]?.status).toBe('not_found');
    expect(mockApiClient.makeRequest).toHaveBeenCalledTimes(1);
  });

  /**
   * Stand in for ecitmatch.cgi: echo every submitted bdata line back verbatim
   * with the outcome appended after the trailing pipe, resolving the PMID from
   * the journal field. Verified against the live endpoint — it emits one line
   * per submitted citation, in submission order, echoing whatever key the
   * request carried, so the response follows the bdata the service builds.
   */
  function mockEcitmatchEcho(
    mockApiClient: NcbiApiClient,
    mockResponseHandler: NcbiResponseHandler,
    pmidByJournal: Record<string, string>,
  ) {
    (mockApiClient.makeRequest as ReturnType<typeof vi.fn>).mockImplementation(
      async (_endpoint: string, params: { bdata?: string }) => params.bdata ?? '',
    );
    (mockResponseHandler.parseAndHandleResponse as ReturnType<typeof vi.fn>).mockImplementation(
      (bdata: string) =>
        bdata
          .split('\r')
          .map((line) => `${line}${pmidByJournal[line.split('|')[0] ?? ''] ?? 'NOT_FOUND'}`)
          .join('\n'),
    );
  }

  it('correlates colliding caller keys to their own upstream rows (issue #113)', async () => {
    const { service, mockApiClient, mockResponseHandler } = createMockService();
    mockEcitmatchEcho(mockApiClient, mockResponseHandler, {
      'Eur Respir J': '39060015',
      'N Engl J Med': '38407394',
    });

    // Both citations carry key "2" — one explicit, one the positional value the
    // tool auto-assigns to the second citation.
    const results = await service.eCitMatch([
      { journal: 'Eur Respir J', year: '2024', volume: '64', authorName: 'Gauvreau GM', key: '2' },
      {
        journal: 'N Engl J Med',
        year: '2024',
        volume: '390',
        firstPage: '889',
        authorName: 'Wood RA',
        key: '2',
      },
    ]);

    expect(results).toHaveLength(2);
    expect(results[0]).toEqual({ key: '2', matched: true, pmid: '39060015', status: 'matched' });
    expect(results[1]).toEqual({ key: '2', matched: true, pmid: '38407394', status: 'matched' });
  });

  it('submits unique wire keys when caller keys repeat (issue #113)', async () => {
    const { service, mockApiClient, mockResponseHandler } = createMockService();
    mockEcitmatchEcho(mockApiClient, mockResponseHandler, {});

    await service.eCitMatch([
      { journal: 'nature', key: 'dup' },
      { journal: 'science', key: 'dup' },
      { journal: 'lancet', key: 'dup' },
    ]);

    const bdata = String(
      (mockApiClient.makeRequest as ReturnType<typeof vi.fn>).mock.calls[0]?.[1]?.bdata,
    );
    const wireKeys = bdata.split('\r').map((line) => line.split('|')[5]);
    expect(new Set(wireKeys).size).toBe(3);
  });

  it('matches a citation whose key contains a pipe (issue #125)', async () => {
    const { service, mockApiClient, mockResponseHandler } = createMockService();
    // Stand in for ecitmatch.cgi's own field parsing: it reads each submitted
    // line as exactly six pipe-delimited fields and echoes those six back with
    // the outcome appended. A seventh field created by a `|` inside one of them
    // is consumed as the (ignored) PMID slot — the live shape recorded in #125.
    (mockApiClient.makeRequest as ReturnType<typeof vi.fn>).mockImplementation(
      async (_endpoint: string, params: { bdata?: string }) => params.bdata ?? '',
    );
    (mockResponseHandler.parseAndHandleResponse as ReturnType<typeof vi.fn>).mockImplementation(
      (bdata: string) =>
        bdata
          .split('\r')
          .map((line) => `${line.split('|').slice(0, 6).join('|')}|38407394`)
          .join('\n'),
    );

    const results = await service.eCitMatch([
      {
        journal: 'N Engl J Med',
        year: '2024',
        volume: '390',
        firstPage: '889',
        authorName: 'Wood RA',
        key: 'a|b',
      },
    ]);

    expect(results).toEqual([{ key: 'a|b', matched: true, pmid: '38407394', status: 'matched' }]);
  });

  it('keeps the caller key off the wire entirely (issue #125)', async () => {
    const { service, mockApiClient, mockResponseHandler } = createMockService();
    mockEcitmatchEcho(mockApiClient, mockResponseHandler, {});

    await service.eCitMatch([
      { journal: 'nature', key: 'a|b' },
      { journal: 'science', key: 'ref-2' },
    ]);

    const bdata = String(
      (mockApiClient.makeRequest as ReturnType<typeof vi.fn>).mock.calls[0]?.[1]?.bdata,
    );
    expect(bdata).toBe('nature|||||1|\rscience|||||2|');
  });

  it('keeps a dropped row as not_found under colliding keys (issue #113)', async () => {
    const { service, mockApiClient, mockResponseHandler } = createMockService();
    // Upstream classifies only the second citation and omits the first.
    (mockApiClient.makeRequest as ReturnType<typeof vi.fn>).mockImplementation(
      async (_endpoint: string, params: { bdata?: string }) => params.bdata ?? '',
    );
    (mockResponseHandler.parseAndHandleResponse as ReturnType<typeof vi.fn>).mockImplementation(
      (bdata: string) => `${bdata.split('\r')[1] ?? ''}38407394\n`,
    );

    const results = await service.eCitMatch([
      { journal: 'Eur Respir J', year: '2024', key: 'dup' },
      { journal: 'N Engl J Med', year: '2024', key: 'dup' },
    ]);

    expect(results).toHaveLength(2);
    expect(results[0]).toEqual({ key: 'dup', matched: false, pmid: null, status: 'not_found' });
    expect(results[1]).toEqual({ key: 'dup', matched: true, pmid: '38407394', status: 'matched' });
  });
});

describe('NcbiService.idConvert', () => {
  function createIdConvertService() {
    const mockApiClient = {
      makeExternalRequest: vi.fn(),
    } as unknown as NcbiApiClient;

    const mockQueue = idleQueue();

    const service = new NcbiService(
      mockApiClient,
      mockQueue,
      {} as unknown as NcbiResponseHandler,
      0,
      TEST_DEADLINE_MS,
    );
    return { service, mockApiClient };
  }

  it('parses valid JSON response and returns records', async () => {
    const { service, mockApiClient } = createIdConvertService();
    (mockApiClient.makeExternalRequest as ReturnType<typeof vi.fn>).mockResolvedValue(
      JSON.stringify({
        status: 'ok',
        'response-date': '2026-03-31',
        request: {},
        records: [
          {
            'requested-id': '23193287',
            pmid: '23193287',
            pmcid: 'PMC3531190',
            doi: '10.1093/nar/gks1195',
          },
        ],
      }),
    );

    const records = await service.idConvert(['23193287'], 'pmid');
    expect(records).toEqual([
      {
        'requested-id': '23193287',
        pmid: '23193287',
        pmcid: 'PMC3531190',
        doi: '10.1093/nar/gks1195',
      },
    ]);
  });

  it('joins multiple IDs with commas', async () => {
    const { service, mockApiClient } = createIdConvertService();
    (mockApiClient.makeExternalRequest as ReturnType<typeof vi.fn>).mockResolvedValue(
      JSON.stringify({ records: [] }),
    );

    await service.idConvert(['111', '222', '333'], 'pmid');

    const params = (mockApiClient.makeExternalRequest as ReturnType<typeof vi.fn>).mock
      .calls[0]?.[1];
    expect(params?.ids).toBe('111,222,333');
    expect(params?.idtype).toBe('pmid');
  });

  it('omits idtype param when not provided', async () => {
    const { service, mockApiClient } = createIdConvertService();
    (mockApiClient.makeExternalRequest as ReturnType<typeof vi.fn>).mockResolvedValue(
      JSON.stringify({ records: [] }),
    );

    await service.idConvert(['PMC123']);

    const params = (mockApiClient.makeExternalRequest as ReturnType<typeof vi.fn>).mock
      .calls[0]?.[1];
    expect(params).not.toHaveProperty('idtype');
  });

  it('throws SerializationError on invalid JSON', async () => {
    const { service, mockApiClient } = createIdConvertService();
    (mockApiClient.makeExternalRequest as ReturnType<typeof vi.fn>).mockResolvedValue('not json');

    await expect(service.idConvert(['123'])).rejects.toMatchObject({
      code: JsonRpcErrorCode.SerializationError,
      message: expect.stringContaining('Failed to parse'),
    });
  });

  it('SerializationError on idConvert carries reason ncbi_invalid_response', async () => {
    const { service, mockApiClient } = createIdConvertService();
    (mockApiClient.makeExternalRequest as ReturnType<typeof vi.fn>).mockResolvedValue('not json');

    await expect(service.idConvert(['123'])).rejects.toMatchObject({
      code: JsonRpcErrorCode.SerializationError,
      data: {
        reason: 'ncbi_invalid_response',
      },
    });
  });

  /**
   * A body without the shape the callers read fails at the boundary, once, as
   * `ncbi_invalid_response` — never as a `TypeError` further down, or as zero
   * records that read as "no record" for every requested id. (#334)
   */
  it.each([
    ['a body with no records list', JSON.stringify({ status: 'ok' })],
    ['a null body', 'null'],
    [
      'a record without its requested-id',
      '{"status":"ok","records":[{"pmcid":"PMC3531190","pmid":23193287}]}',
    ],
    ['a records value that is not a list', '{"status":"ok","records":{"requested-id":"1"}}'],
    ['a requested-id that is not a string', '{"records":[{"requested-id":23193287}]}'],
    ['a null records value', '{"status":"ok","records":null}'],
    ['a null requested-id', '{"records":[{"requested-id":null,"pmid":23193287}]}'],
  ])('fails %s as ncbi_invalid_response, unretried', async (_label, body) => {
    const mockApiClient = { makeExternalRequest: vi.fn() } as unknown as NcbiApiClient;
    (mockApiClient.makeExternalRequest as ReturnType<typeof vi.fn>).mockResolvedValue(body);
    const service = new NcbiService(
      mockApiClient,
      idleQueue(),
      {} as unknown as NcbiResponseHandler,
      2,
      TEST_DEADLINE_MS,
    );

    const err = (await service.idConvert(['123'], 'pmid').catch((e: unknown) => e)) as McpError;

    expect(err).toBeInstanceOf(McpError);
    expect(err.code).toBe(JsonRpcErrorCode.SerializationError);
    expect(err.data?.reason).toBe('ncbi_invalid_response');
    expect(err.message).toBe(
      'PMC ID Converter returned JSON without a list of records that each name their requested ID.',
    );
    expect((err.cause as Error).name).toBe('ZodError');
    expect(mockApiClient.makeExternalRequest).toHaveBeenCalledTimes(1);
  });

  it('keeps a recorded matched + unmatched body, and an empty records list, as sent', async () => {
    const { service, mockApiClient } = createIdConvertService();
    (mockApiClient.makeExternalRequest as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce(
        '{"status":"ok","response-date":"2026-12-05 18:17:05","request":{"format":"json","idtype":"pmid","ids":["23193287","1"]},"records":[{"doi":"10.1093/nar/gks1195","pmcid":"PMC3531190","pmid":23193287,"requested-id":"23193287"},{"pmid":1,"requested-id":"1","status":"error","errmsg":"Identifier not found in PMC"}]}',
      )
      .mockResolvedValueOnce('{"status":"ok","records":[]}');

    expect(await service.idConvert(['23193287', '1'], 'pmid')).toEqual([
      {
        doi: '10.1093/nar/gks1195',
        pmcid: 'PMC3531190',
        pmid: '23193287',
        'requested-id': '23193287',
      },
      {
        pmid: '1',
        'requested-id': '1',
        status: 'error',
        errmsg: 'Identifier not found in PMC',
      },
    ]);
    expect(await service.idConvert(['2'], 'pmid')).toEqual([]);
  });

  /**
   * A `null` in place of any optional field of a record reads as that field
   * absent: one `null` never fails the whole batch, and none reaches a caller.
   * (#334)
   */
  it.each([
    'pmid',
    'pmcid',
    'doi',
    'errmsg',
    'status',
    'live',
    'release-date',
    'versions',
  ] as const)('reads a null %s on a record as absent', async (field) => {
    const { service, mockApiClient } = createIdConvertService();
    const sent = {
      'requested-id': '23193287',
      pmid: 23193287,
      pmcid: 'PMC3531190',
      doi: '10.1093/nar/gks1195',
      errmsg: 'Identifier not found in PMC',
      status: 'error',
      live: false,
      'release-date': '2027-12-15',
      versions: [{ pmcid: 'PMC3531190.1', current: true }],
    };
    (mockApiClient.makeExternalRequest as ReturnType<typeof vi.fn>).mockResolvedValue(
      JSON.stringify({ status: 'ok', records: [{ ...sent, [field]: null }] }),
    );
    const { [field]: _dropped, ...expected } = { ...sent, pmid: '23193287' };

    const [record] = await service.idConvert(['23193287'], 'pmid');

    expect(record).toEqual(expected);
    expect(record?.[field]).toBeUndefined();
  });

  describe('article versions and release dates (issue #386)', () => {
    /** Records of live answers to `versions=yes`: one article with two versions, one not released yet. */
    const VERSIONS_BODY =
      '{"status":"ok","response-date":"2026-12-28 11:18:20","request":{"versions":"yes","format":"json","idtype":"pmid","ids":["40397026","43236606"],"showaiid":"no"},"records":[{"doi":"10.1177/22143602251339569","pmcid":"PMC13142837","pmid":40397026,"versions":[{"pmcid":"PMC13142837.1","doi":"10.1177/22143602251339569","current":true},{"pmcid":"PMC13142837.2","doi":"10.1177/22143602251339569","current":false}],"requested-id":"40397026"},{"doi":"10.1039/d6md00961a","live":false,"pmcid":"PMC13897885","pmid":43236606,"release-date":"2027-12-15","versions":[{"pmcid":"PMC13897885.1","doi":"10.1039/d6md00961a","current":false,"release-date":"2027-12-15","live":false}],"requested-id":"43236606"}]}';

    it('asks for versions only when told to', async () => {
      const { service, mockApiClient } = createIdConvertService();
      const request = mockApiClient.makeExternalRequest as ReturnType<typeof vi.fn>;
      request.mockResolvedValue(VERSIONS_BODY);

      await service.idConvert(['40397026'], 'pmid', { versions: true });
      await service.idConvert(['40397026'], 'pmid');
      await service.idConvert(['40397026'], 'pmid', { versions: false });

      expect(request.mock.calls.map(([, params]) => params.versions)).toEqual([
        'yes',
        undefined,
        undefined,
      ]);
      expect(request.mock.calls[1]?.[1]).not.toHaveProperty('versions');
    });

    it('returns which version is current, and the release date of an article not out yet', async () => {
      const { service, mockApiClient } = createIdConvertService();
      (mockApiClient.makeExternalRequest as ReturnType<typeof vi.fn>).mockResolvedValue(
        VERSIONS_BODY,
      );

      const [released, embargoed] = await service.idConvert(['40397026', '43236606'], 'pmid', {
        versions: true,
      });

      expect(released?.versions?.map(({ pmcid, current }) => [pmcid, current])).toEqual([
        ['PMC13142837.1', true],
        ['PMC13142837.2', false],
      ]);
      expect(released?.live).toBeUndefined();
      expect(released?.['release-date']).toBeUndefined();
      expect(embargoed?.live).toBe(false);
      expect(embargoed?.['release-date']).toBe('2027-12-15');
    });

    it('fails a versions list without version IDs as ncbi_invalid_response', async () => {
      const { service, mockApiClient } = createIdConvertService();
      (mockApiClient.makeExternalRequest as ReturnType<typeof vi.fn>).mockResolvedValue(
        '{"records":[{"requested-id":"1","pmcid":"PMC1","versions":[{"current":true}]}]}',
      );
      await expect(service.idConvert(['1'], 'pmid', { versions: true })).rejects.toMatchObject({
        code: JsonRpcErrorCode.SerializationError,
        data: { reason: 'ncbi_invalid_response' },
      });
    });
  });

  it('rewrites the message of an upstream 400 with an idType-specific hint, keeping InvalidParams', async () => {
    const { service, mockApiClient } = createIdConvertService();
    (mockApiClient.makeExternalRequest as ReturnType<typeof vi.fn>).mockRejectedValue(
      new McpError(JsonRpcErrorCode.InvalidParams, 'NCBI returned HTTP 400 Bad Request.', {
        host: 'pmc.ncbi.nlm.nih.gov',
        status: 400,
        body: '<html>Bad Request</html>',
      }),
    );

    await expect(service.idConvert(['not-a-real-id'], 'pmid')).rejects.toMatchObject({
      code: JsonRpcErrorCode.InvalidParams,
      message: expect.stringMatching(/idType="pmid".*numeric digits/i),
      data: { idType: 'pmid', idCount: 1 },
    });
  });

  it('falls back to a generic message when idtype is unknown', async () => {
    const { service, mockApiClient } = createIdConvertService();
    (mockApiClient.makeExternalRequest as ReturnType<typeof vi.fn>).mockRejectedValue(
      new McpError(JsonRpcErrorCode.InvalidParams, 'NCBI returned HTTP 400 Bad Request.'),
    );

    await expect(service.idConvert(['x'])).rejects.toMatchObject({
      code: JsonRpcErrorCode.InvalidParams,
      message: expect.stringContaining('unspecified'),
    });
  });

  it('does not rewrite non-400 errors', async () => {
    const { service, mockApiClient } = createIdConvertService();
    (mockApiClient.makeExternalRequest as ReturnType<typeof vi.fn>).mockRejectedValue(
      new McpError(JsonRpcErrorCode.ServiceUnavailable, 'NCBI returned HTTP 503.'),
    );

    await expect(service.idConvert(['123'], 'pmid')).rejects.toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
    });
  });

  it('canonicalizes bare-digit PMCIDs to PMC-prefixed before the request (#73)', async () => {
    const { service, mockApiClient } = createIdConvertService();
    (mockApiClient.makeExternalRequest as ReturnType<typeof vi.fn>).mockResolvedValue(
      JSON.stringify({ records: [] }),
    );

    // Mixed batch — one prefixed, one bare, one with surrounding whitespace. The
    // upstream 400s on a mixed batch unless every PMCID is in the same form.
    await service.idConvert(['PMC3531190', '3531190', ' 7925010 '], 'pmcid');

    const params = (mockApiClient.makeExternalRequest as ReturnType<typeof vi.fn>).mock
      .calls[0]?.[1];
    expect(params?.ids).toBe('PMC3531190,PMC3531190,PMC7925010');
  });

  it('does not PMC-prefix non-pmcid id types (#73)', async () => {
    const { service, mockApiClient } = createIdConvertService();
    (mockApiClient.makeExternalRequest as ReturnType<typeof vi.fn>).mockResolvedValue(
      JSON.stringify({ records: [] }),
    );

    await service.idConvert(['23193287', '12345'], 'pmid');

    const params = (mockApiClient.makeExternalRequest as ReturnType<typeof vi.fn>).mock
      .calls[0]?.[1];
    expect(params?.ids).toBe('23193287,12345');
  });

  it('rejects an element containing a comma before the request (#120)', async () => {
    const { service, mockApiClient } = createIdConvertService();

    await expect(service.idConvert(['39060015,38407394'], 'pmid')).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      message: expect.stringContaining('39060015,38407394'),
    });
    expect(mockApiClient.makeExternalRequest).not.toHaveBeenCalled();
  });

  it('rejects a comma-bearing element for any id type, including unspecified (#120)', async () => {
    const { service, mockApiClient } = createIdConvertService();

    await expect(service.idConvert(['10.1002/a,b'], 'doi')).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
    });
    await expect(service.idConvert(['PMC1,PMC2'])).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
    });
    expect(mockApiClient.makeExternalRequest).not.toHaveBeenCalled();
  });

  describe('the PMID a record carries (issue #322)', () => {
    /**
     * Live ID Converter bodies, verbatim. The converter writes `pmid` as a JSON
     * number carrying every digit of the PMID; every other field is a string.
     */
    const PMID_BODY =
      '{"status":"ok","response-date":"2026-12-03 06:59:07","request":{"warnings":["query param `email` is missing."],"format":"json","idtype":"pmid","ids":["23193287","9007199254740993","10000000000000000000000","99999999999"],"tool":"pubmed-mcp-server","echo":"ids=23193287%2C9007199254740993%2C10000000000000000000000%2C99999999999&idtype=pmid&format=json&tool=pubmed-mcp-server","versions":"no","showaiid":"no"},"records":[{"doi":"10.1093/nar/gks1195","pmcid":"PMC3531190","pmid":23193287,"requested-id":"23193287"},{"pmid":9007199254740993,"requested-id":"9007199254740993","status":"error","errmsg":"Identifier not found in PMC"},{"pmid":10000000000000000000000,"requested-id":"10000000000000000000000","status":"error","errmsg":"Identifier not found in PMC"},{"pmid":99999999999,"requested-id":"99999999999","status":"error","errmsg":"Identifier not found in PMC"}]}';
    const PMCID_BODY =
      '{"status":"ok","response-date":"2026-12-03 07:00:35","request":{"format":"json","idtype":"pmcid","ids":["PMC3531190","PMC0003531190"],"versions":"no","showaiid":"no"},"records":[{"doi":"10.1093/nar/gks1195","pmcid":"PMC3531190","pmid":23193287,"requested-id":"PMC3531190"},{"pmcid":"PMC0003531190","requested-id":"PMC0003531190","status":"error","errmsg":"Identifier not found in PMC"}]}';
    const PMCID_MISS_BODY =
      '{"status":"ok","response-date":"2026-12-03 07:00:53","request":{"format":"json","idtype":"pmcid","ids":["PMC10000000000000000000000","PMC99999999"],"versions":"no","showaiid":"no"},"records":[{"pmcid":"PMC10000000000000000000000","requested-id":"PMC10000000000000000000000","status":"error","errmsg":"Identifier not found in PMC"},{"pmcid":"PMC99999999","requested-id":"PMC99999999","status":"error","errmsg":"Identifier not found in PMC"}]}';
    const DOI_BODY =
      '{"status":"ok","response-date":"2026-12-03 07:01:11","request":{"format":"json","idtype":"doi","ids":["10.1093/nar/gks1195","10.9999/no-such-doi-322"],"versions":"no","showaiid":"no"},"records":[{"doi":"10.1093/nar/gks1195","pmcid":"PMC3531190","pmid":23193287,"requested-id":"10.1093/nar/gks1195"},{"doi":"10.9999/no-such-doi-322","requested-id":"10.9999/no-such-doi-322","status":"error","errmsg":"Identifier not found in PMC"}]}';

    async function convert(body: string, ids: string[], idType: 'pmid' | 'pmcid' | 'doi') {
      const { service, mockApiClient } = createIdConvertService();
      (mockApiClient.makeExternalRequest as ReturnType<typeof vi.fn>).mockResolvedValue(body);
      return await service.idConvert(ids, idType);
    }

    it('adds no PMID to a record the converter sent without one, and keeps every other field as sent', async () => {
      expect(
        await convert(PMCID_MISS_BODY, ['PMC10000000000000000000000', 'PMC99999999'], 'pmcid'),
      ).toEqual([
        {
          pmcid: 'PMC10000000000000000000000',
          'requested-id': 'PMC10000000000000000000000',
          status: 'error',
          errmsg: 'Identifier not found in PMC',
        },
        {
          pmcid: 'PMC99999999',
          'requested-id': 'PMC99999999',
          status: 'error',
          errmsg: 'Identifier not found in PMC',
        },
      ]);

      const [hit, miss] = await convert(
        DOI_BODY,
        ['10.1093/nar/gks1195', '10.9999/no-such-doi-322'],
        'doi',
      );
      expect(hit).toMatchObject({
        doi: '10.1093/nar/gks1195',
        pmcid: 'PMC3531190',
        'requested-id': '10.1093/nar/gks1195',
      });
      expect(miss).toEqual({
        doi: '10.9999/no-such-doi-322',
        'requested-id': '10.9999/no-such-doi-322',
        status: 'error',
        errmsg: 'Identifier not found in PMC',
      });
    });

    it('returns each PMID as the digits the converter sent, past 2^53 too', async () => {
      const ids = ['23193287', '9007199254740993', '10000000000000000000000', '99999999999'];
      const records = await convert(PMID_BODY, ids, 'pmid');

      // A plain parse reads these as 23193287, 9007199254740992, 1e+22, 99999999999.
      expect(records.map((r) => r.pmid)).toEqual(ids);
      expect(records.map((r) => r['requested-id'])).toEqual(ids);
    });

    it('returns the PMID of a PMCID or DOI lookup as its digits', async () => {
      const [pmcidHit, pmcidMiss] = await convert(
        PMCID_BODY,
        ['PMC3531190', 'PMC0003531190'],
        'pmcid',
      );
      const [doiHit] = await convert(DOI_BODY, ['10.1093/nar/gks1195'], 'doi');

      expect(pmcidHit?.pmid).toBe('23193287');
      expect(doiHit?.pmid).toBe('23193287');
      expect(pmcidMiss).not.toHaveProperty('pmid');
    });
  });
});

describe('NcbiService retry behavior', () => {
  let setTimeoutSpy: ReturnType<typeof vi.spyOn>;

  /**
   * Retry backoff delays are capped at 30s (37.5s with jitter). The service-level
   * deadline timer uses the same `setTimeout` but is typically ≥60s. Threshold
   * of 50s keeps backoff tests deterministic (fire immediately) while leaving
   * deadline timers pending — so only tests that explicitly set a short
   * `totalDeadlineMs` exercise the deadline path.
   */
  beforeEach(() => {
    setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
      fn: () => void,
      ms?: number,
    ) => {
      if (typeof ms === 'number' && ms >= 50_000) {
        return 0 as unknown as ReturnType<typeof setTimeout>;
      }
      fn();
      return 0 as unknown as ReturnType<typeof setTimeout>;
    }) as unknown as typeof setTimeout);
  });

  afterEach(() => {
    setTimeoutSpy.mockRestore();
  });

  function createRetryService(maxRetries: number, deadlineMs = TEST_DEADLINE_MS) {
    const mockApiClient = {
      makeRequest: vi.fn(),
    } as unknown as NcbiApiClient;

    const mockQueue = idleQueue();

    const mockResponseHandler = {
      parseAndHandleResponse: vi.fn(),
    } as unknown as NcbiResponseHandler;

    const service = new NcbiService(
      mockApiClient,
      mockQueue,
      mockResponseHandler,
      maxRetries,
      deadlineMs,
    );
    return { service, mockApiClient, mockResponseHandler };
  }

  it('succeeds on first attempt without retrying', async () => {
    const { service, mockApiClient, mockResponseHandler } = createRetryService(3);
    const makeRequest = mockApiClient.makeRequest as ReturnType<typeof vi.fn>;
    const parseResponse = mockResponseHandler.parseAndHandleResponse as ReturnType<typeof vi.fn>;

    makeRequest.mockResolvedValue('<xml/>');
    parseResponse.mockReturnValue({
      eSearchResult: {
        Count: '1',
        RetMax: '1',
        RetStart: '0',
        IdList: { Id: ['1'] },
        QueryTranslation: '',
      },
    });

    const result = await service.eSearch({ db: 'pubmed', term: 'test' });
    expect(result.count).toBe(1);
    expect(makeRequest).toHaveBeenCalledTimes(1);
    expect(parseResponse).toHaveBeenCalledTimes(1);
  });

  it('retries on ServiceUnavailable and eventually succeeds', async () => {
    const { service, mockApiClient, mockResponseHandler } = createRetryService(2);
    const makeRequest = mockApiClient.makeRequest as ReturnType<typeof vi.fn>;
    const parseResponse = mockResponseHandler.parseAndHandleResponse as ReturnType<typeof vi.fn>;

    makeRequest
      .mockRejectedValueOnce(new McpError(JsonRpcErrorCode.ServiceUnavailable, 'unavailable'))
      .mockResolvedValueOnce('<xml/>');
    parseResponse.mockReturnValue({
      eSearchResult: {
        Count: '1',
        RetMax: '1',
        RetStart: '0',
        IdList: { Id: ['1'] },
        QueryTranslation: '',
      },
    });

    const result = await service.eSearch({ db: 'pubmed', term: 'test' });
    expect(result.count).toBe(1);
    expect(makeRequest).toHaveBeenCalledTimes(2);
  });

  it('retries on XML-level ServiceUnavailable and eventually succeeds', async () => {
    const { service, mockApiClient, mockResponseHandler } = createRetryService(2);
    const makeRequest = mockApiClient.makeRequest as ReturnType<typeof vi.fn>;
    const parseResponse = mockResponseHandler.parseAndHandleResponse as ReturnType<typeof vi.fn>;

    makeRequest.mockResolvedValue('<xml/>');
    parseResponse
      .mockImplementationOnce(() => {
        throw new McpError(
          JsonRpcErrorCode.ServiceUnavailable,
          'NCBI API temporarily unavailable (connection reset)',
        );
      })
      .mockReturnValueOnce({
        eSearchResult: {
          Count: '1',
          RetMax: '1',
          RetStart: '0',
          IdList: { Id: ['1'] },
          QueryTranslation: '',
        },
      });

    const result = await service.eSearch({ db: 'pubmed', term: 'test' });
    expect(result.count).toBe(1);
    expect(makeRequest).toHaveBeenCalledTimes(2);
    expect(parseResponse).toHaveBeenCalledTimes(2);
  });

  it('retries on RateLimited and eventually succeeds', async () => {
    const { service, mockApiClient, mockResponseHandler } = createRetryService(2);
    const makeRequest = mockApiClient.makeRequest as ReturnType<typeof vi.fn>;
    const parseResponse = mockResponseHandler.parseAndHandleResponse as ReturnType<typeof vi.fn>;

    makeRequest
      .mockRejectedValueOnce(new McpError(JsonRpcErrorCode.RateLimited, 'rate limited'))
      .mockResolvedValueOnce('<xml/>');
    parseResponse.mockReturnValue({
      eSearchResult: {
        Count: '1',
        RetMax: '1',
        RetStart: '0',
        IdList: { Id: ['1'] },
        QueryTranslation: '',
      },
    });

    const result = await service.eSearch({ db: 'pubmed', term: 'test' });
    expect(result.count).toBe(1);
    expect(makeRequest).toHaveBeenCalledTimes(2);
  });

  it('retries on Timeout and eventually succeeds', async () => {
    const { service, mockApiClient, mockResponseHandler } = createRetryService(2);
    const makeRequest = mockApiClient.makeRequest as ReturnType<typeof vi.fn>;
    const parseResponse = mockResponseHandler.parseAndHandleResponse as ReturnType<typeof vi.fn>;

    makeRequest
      .mockRejectedValueOnce(new McpError(JsonRpcErrorCode.Timeout, 'timed out'))
      .mockResolvedValueOnce('<xml/>');
    parseResponse.mockReturnValue({
      eSearchResult: {
        Count: '1',
        RetMax: '1',
        RetStart: '0',
        IdList: { Id: ['1'] },
        QueryTranslation: '',
      },
    });

    const result = await service.eSearch({ db: 'pubmed', term: 'test' });
    expect(result.count).toBe(1);
    expect(makeRequest).toHaveBeenCalledTimes(2);
  });

  it('does not retry on non-retryable errors', async () => {
    const { service, mockApiClient } = createRetryService(3);
    const makeRequest = mockApiClient.makeRequest as ReturnType<typeof vi.fn>;

    makeRequest.mockRejectedValueOnce(new McpError(JsonRpcErrorCode.InvalidRequest, 'bad request'));

    await expect(service.eSearch({ db: 'pubmed', term: 'test' })).rejects.toMatchObject({
      code: JsonRpcErrorCode.InvalidRequest,
      message: 'bad request',
    });
    expect(makeRequest).toHaveBeenCalledTimes(1);
  });

  it('does not retry plain request errors', async () => {
    const { service, mockApiClient, mockResponseHandler } = createRetryService(3);
    const makeRequest = mockApiClient.makeRequest as ReturnType<typeof vi.fn>;
    const parseResponse = mockResponseHandler.parseAndHandleResponse as ReturnType<typeof vi.fn>;

    makeRequest.mockRejectedValueOnce(new Error('socket hang up'));

    await expect(service.eSearch({ db: 'pubmed', term: 'test' })).rejects.toThrow('socket hang up');
    expect(makeRequest).toHaveBeenCalledTimes(1);
    expect(parseResponse).not.toHaveBeenCalled();
  });

  it('does not retry plain response-handling errors', async () => {
    const { service, mockApiClient, mockResponseHandler } = createRetryService(3);
    const makeRequest = mockApiClient.makeRequest as ReturnType<typeof vi.fn>;
    const parseResponse = mockResponseHandler.parseAndHandleResponse as ReturnType<typeof vi.fn>;

    makeRequest.mockResolvedValue('<xml/>');
    parseResponse.mockRejectedValueOnce(new Error('Entity expansion limit exceeded: 1001 > 1000'));

    await expect(service.eSearch({ db: 'pubmed', term: 'test' })).rejects.toThrow(
      /Entity expansion limit exceeded/,
    );
    expect(makeRequest).toHaveBeenCalledTimes(1);
    expect(parseResponse).toHaveBeenCalledTimes(1);
  });

  it('does not retry non-transient response McpErrors', async () => {
    const { service, mockApiClient, mockResponseHandler } = createRetryService(3);
    const makeRequest = mockApiClient.makeRequest as ReturnType<typeof vi.fn>;
    const parseResponse = mockResponseHandler.parseAndHandleResponse as ReturnType<typeof vi.fn>;

    makeRequest.mockResolvedValue('<bad>');
    parseResponse.mockImplementation(() => {
      throw new McpError(JsonRpcErrorCode.SerializationError, 'Invalid XML');
    });

    await expect(service.eSearch({ db: 'pubmed', term: 'test' })).rejects.toThrow('Invalid XML');
    expect(makeRequest).toHaveBeenCalledTimes(1);
    expect(parseResponse).toHaveBeenCalledTimes(1);
  });

  it('gives up after maxRetries and includes attempt count', async () => {
    const { service, mockApiClient } = createRetryService(2);
    const makeRequest = mockApiClient.makeRequest as ReturnType<typeof vi.fn>;

    makeRequest.mockRejectedValue(new McpError(JsonRpcErrorCode.ServiceUnavailable, 'unavailable'));

    await expect(service.eSearch({ db: 'pubmed', term: 'test' })).rejects.toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      message: expect.stringContaining('failed after 3 attempts'),
    });
    // 1 initial + 2 retries = 3 total
    expect(makeRequest).toHaveBeenCalledTimes(3);
  });

  it('exhausted retries stamp reason ncbi_unreachable', async () => {
    const { service, mockApiClient } = createRetryService(1);
    const makeRequest = mockApiClient.makeRequest as ReturnType<typeof vi.fn>;
    makeRequest.mockRejectedValue(new McpError(JsonRpcErrorCode.ServiceUnavailable, 'down'));

    await expect(service.eSearch({ db: 'pubmed', term: 'test' })).rejects.toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: {
        reason: 'ncbi_unreachable',
        endpoint: 'esearch',
        attempts: 2,
      },
    });
  });

  it('exhausted retries on RateLimited stamp ncbi_rate_limited with the last Retry-After', async () => {
    const { service, mockApiClient } = createRetryService(1);
    const makeRequest = mockApiClient.makeRequest as ReturnType<typeof vi.fn>;
    makeRequest
      .mockRejectedValueOnce(
        new McpError(JsonRpcErrorCode.RateLimited, 'too many', { status: 429, retryAfter: 4 }),
      )
      .mockRejectedValueOnce(
        new McpError(JsonRpcErrorCode.RateLimited, 'too many', { status: 429, retryAfter: 2 }),
      );

    const error = (await service
      .eSearch({ db: 'pubmed', term: 'test' })
      .catch((e: unknown) => e)) as McpError;

    expect(error).toMatchObject({
      code: JsonRpcErrorCode.RateLimited,
      message: 'too many (failed after 2 attempts)',
      data: { reason: 'ncbi_rate_limited', endpoint: 'esearch', attempts: 2, retryAfter: 2 },
    });
  });

  it('exhausted retries on RateLimited without a Retry-After carry no retryAfter', async () => {
    const { service, mockApiClient } = createRetryService(1);
    const makeRequest = mockApiClient.makeRequest as ReturnType<typeof vi.fn>;
    makeRequest.mockRejectedValue(new McpError(JsonRpcErrorCode.RateLimited, 'too many'));

    const error = (await service
      .eSearch({ db: 'pubmed', term: 'test' })
      .catch((e: unknown) => e)) as McpError;

    expect(error).toMatchObject({
      code: JsonRpcErrorCode.RateLimited,
      data: { reason: 'ncbi_rate_limited', endpoint: 'esearch', attempts: 2 },
    });
    expect(error.data).not.toHaveProperty('retryAfter');
  });

  it('exhausted retries on Timeout stamp ncbi_timed_out', async () => {
    const { service, mockApiClient } = createRetryService(1);
    const makeRequest = mockApiClient.makeRequest as ReturnType<typeof vi.fn>;
    makeRequest.mockRejectedValue(new McpError(JsonRpcErrorCode.Timeout, 'slow'));

    const error = (await service
      .eSearch({ db: 'pubmed', term: 'test' })
      .catch((e: unknown) => e)) as McpError;

    expect(error).toMatchObject({
      code: JsonRpcErrorCode.Timeout,
      message: 'slow (failed after 2 attempts)',
      data: { reason: 'ncbi_timed_out', endpoint: 'esearch', attempts: 2 },
    });
  });

  it('keeps the error text of a JSON response as ncbiErrors when retries run out', async () => {
    const failure = 'Search Backend failed: Cannot connect to SOLR';
    const makeRequest = vi.fn().mockResolvedValue(JSON.stringify({ error: failure }));
    const service = new NcbiService(
      { makeRequest } as unknown as NcbiApiClient,
      idleQueue(),
      new NcbiResponseHandler(),
      1,
      TEST_DEADLINE_MS,
    );

    await expect(
      service.eSummary({ db: 'pubmed', id: '1', version: '2.0', retmode: 'json' }),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      message: `NCBI API Error: ${failure} (failed after 2 attempts)`,
      data: {
        reason: 'ncbi_unreachable',
        endpoint: 'esummary',
        attempts: 2,
        ncbiErrors: [failure],
      },
    });
    expect(makeRequest).toHaveBeenCalledTimes(2);
  });

  it('applies capped exponential backoff with jitter', async () => {
    // Math.random() = 0 puts each sleep at the bottom of its ±25% jitter band.
    const random = vi.spyOn(Math, 'random').mockReturnValue(0);
    try {
      const { service, mockApiClient } = createRetryService(6);
      const makeRequest = mockApiClient.makeRequest as ReturnType<typeof vi.fn>;

      makeRequest.mockRejectedValue(
        new McpError(JsonRpcErrorCode.ServiceUnavailable, 'unavailable'),
      );

      await service.eSearch({ db: 'pubmed', term: 'test' }).catch(() => {});

      const retryDelays = (setTimeoutSpy.mock.calls as [unknown, unknown][])
        .map(([, ms]) => ms)
        .filter((ms): ms is number => typeof ms === 'number' && ms >= 500 && ms < 50_000);

      // 1s doubling per retry, each 25% under its value; the sixth would be 32s
      // and is held to the 30s cap before jitter: 30s × 0.75.
      expect(retryDelays).toEqual([750, 1500, 3000, 6000, 12_000, 22_500]);
      expect(makeRequest).toHaveBeenCalledTimes(7);
    } finally {
      random.mockRestore();
    }
  });

  it('throws Timeout with deadline message when deadline fires before first attempt', async () => {
    // Deadline 1ms — fires immediately under the setTimeout mock (< 50_000).
    const { service, mockApiClient } = createRetryService(3, 1);
    const makeRequest = mockApiClient.makeRequest as ReturnType<typeof vi.fn>;

    // Shouldn't be reached — deadline aborts before the first attempt executes.
    makeRequest.mockRejectedValue(new McpError(JsonRpcErrorCode.ServiceUnavailable, 'down'));

    await expect(service.eSearch({ db: 'pubmed', term: 'test' })).rejects.toMatchObject({
      code: JsonRpcErrorCode.Timeout,
      message: expect.stringMatching(/deadline.*exceeded/i),
    });
    expect(makeRequest).not.toHaveBeenCalled();
  });

  it('deadline-fired error stamps reason ncbi_deadline_exceeded', async () => {
    const { service, mockApiClient } = createRetryService(3, 1);
    const makeRequest = mockApiClient.makeRequest as ReturnType<typeof vi.fn>;
    makeRequest.mockRejectedValue(new McpError(JsonRpcErrorCode.ServiceUnavailable, 'down'));

    await expect(service.eSearch({ db: 'pubmed', term: 'test' })).rejects.toMatchObject({
      code: JsonRpcErrorCode.Timeout,
      data: {
        reason: 'ncbi_deadline_exceeded',
        deadlineMs: 1,
      },
    });
  });

  it('short-circuits retry chain when caller signal aborts before invocation', async () => {
    const { service, mockApiClient } = createRetryService(3);
    const makeRequest = mockApiClient.makeRequest as ReturnType<typeof vi.fn>;

    makeRequest.mockRejectedValue(new McpError(JsonRpcErrorCode.ServiceUnavailable, 'down'));

    const controller = new AbortController();
    controller.abort(new Error('client cancelled'));

    await expect(
      service.eSearch({ db: 'pubmed', term: 'test' }, { signal: controller.signal }),
    ).rejects.toThrow(/client cancelled/);
    expect(makeRequest).not.toHaveBeenCalled();
  });

  it('short-circuits retry chain when caller signal aborts between attempts', async () => {
    const { service, mockApiClient } = createRetryService(3);
    const makeRequest = mockApiClient.makeRequest as ReturnType<typeof vi.fn>;

    const controller = new AbortController();

    // Abort after the first attempt fails, before the backoff sleep resumes.
    makeRequest.mockImplementationOnce(() => {
      controller.abort(new Error('client cancelled mid-flight'));
      return Promise.reject(new McpError(JsonRpcErrorCode.ServiceUnavailable, 'down'));
    });

    await expect(
      service.eSearch({ db: 'pubmed', term: 'test' }, { signal: controller.signal }),
    ).rejects.toThrow(/client cancelled mid-flight/);
    // Only the first attempt should have happened — no retry after abort.
    expect(makeRequest).toHaveBeenCalledTimes(1);
  });
});

/**
 * Real-timer tests for the deadline + caller-signal wiring *during* backoff
 * sleeps. The retry-behavior suite above fires all setTimeout callbacks
 * synchronously, which collapses the backoff window to zero and makes it
 * impossible to observe what happens when an abort races the sleep. These
 * tests use real timers and intentionally short delays so the races play out.
 */
describe('NcbiService signal wiring during backoff sleep', () => {
  function createRealTimerService(maxRetries: number, deadlineMs: number) {
    const mockApiClient = {
      makeRequest: vi.fn(),
      makeExternalRequest: vi.fn(),
    } as unknown as NcbiApiClient;

    const mockQueue = idleQueue();

    const mockResponseHandler = {
      parseAndHandleResponse: vi.fn(),
    } as unknown as NcbiResponseHandler;

    const service = new NcbiService(
      mockApiClient,
      mockQueue,
      mockResponseHandler,
      maxRetries,
      deadlineMs,
    );
    return { service, mockApiClient, mockResponseHandler };
  }

  it('throws Timeout when deadline expires during backoff sleep', async () => {
    // The loop only sleeps a backoff that fits in the time left, so a deadline can
    // interrupt one only when the two land on the same instant. On a fake clock
    // with jitter pinned, the first backoff is exactly the 1000ms deadline; the
    // deadline's timer was armed first and fires first, mid-sleep.
    vi.useFakeTimers();
    const random = vi.spyOn(Math, 'random').mockReturnValue(0.5);
    try {
      const { service, mockApiClient } = createRealTimerService(3, 1000);
      const makeRequest = mockApiClient.makeRequest as ReturnType<typeof vi.fn>;
      makeRequest.mockRejectedValue(new McpError(JsonRpcErrorCode.ServiceUnavailable, 'down'));

      const settled = service.eSearch({ db: 'pubmed', term: 'test' }).catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(1000);

      expect(await settled).toMatchObject({
        code: JsonRpcErrorCode.Timeout,
        message: expect.stringMatching(/deadline.*exceeded/i),
        data: { reason: 'ncbi_deadline_exceeded', deadlineMs: 1000 },
      });

      // Only one attempt fired; the chain was cancelled during the first sleep.
      expect(makeRequest).toHaveBeenCalledTimes(1);
    } finally {
      random.mockRestore();
      vi.useRealTimers();
    }
  });

  it('gives up with the last attempt’s error when the next backoff cannot fit the deadline (#174)', async () => {
    // Backoff for attempt 0 is 750–1250ms (1000ms ±25% jitter), which never fits a
    // 200ms deadline. The loop stops without sleeping and before the deadline fires:
    // every attempt made failed, so this is retry exhaustion, not an expiry.
    vi.useFakeTimers();
    try {
      const { service, mockApiClient } = createRealTimerService(3, 200);
      const makeRequest = mockApiClient.makeRequest as ReturnType<typeof vi.fn>;
      makeRequest.mockRejectedValue(
        new McpError(JsonRpcErrorCode.ServiceUnavailable, 'down', {
          ncbiErrors: ['backend down'],
        }),
      );

      const settled = service.eSearch({ db: 'pubmed', term: 'test' }).catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(0);

      // Settled with the clock unmoved — no backoff slept, no deadline waited out.
      expect(await settledValue(settled)).toMatchObject({
        code: JsonRpcErrorCode.ServiceUnavailable,
        message: 'down (failed after 1 attempt)',
        data: {
          reason: 'ncbi_unreachable',
          endpoint: 'esearch',
          attempts: 1,
          ncbiErrors: ['backend down'],
        },
      });
      expect(makeRequest).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('propagates caller signal abort that fires during backoff sleep', async () => {
    // Jitter pinned, so the first backoff is exactly 1000ms; the abort lands 200ms in.
    vi.useFakeTimers();
    const random = vi.spyOn(Math, 'random').mockReturnValue(0.5);
    try {
      const { service, mockApiClient } = createRealTimerService(3, 60_000);
      const makeRequest = mockApiClient.makeRequest as ReturnType<typeof vi.fn>;
      makeRequest.mockRejectedValue(new McpError(JsonRpcErrorCode.ServiceUnavailable, 'down'));

      const controller = new AbortController();
      const settled = service
        .eSearch({ db: 'pubmed', term: 'test' }, { signal: controller.signal })
        .catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(200);
      expect(makeRequest).toHaveBeenCalledTimes(1);

      controller.abort(new Error('cancelled during sleep'));
      await vi.advanceTimersByTimeAsync(0);

      // Settled at the abort, 800ms before the sleep would have ended.
      expect(await settledValue(settled)).toMatchObject({ message: 'cancelled during sleep' });
      expect(makeRequest).toHaveBeenCalledTimes(1);
    } finally {
      random.mockRestore();
      vi.useRealTimers();
    }
  });

  /** A request that settles only when the signal it is handed aborts, recording that signal. */
  function hangingRequest() {
    const signals: (AbortSignal | undefined)[] = [];
    const makeRequest = vi.fn(
      (_endpoint: string, _params: unknown, options?: { signal?: AbortSignal }) =>
        new Promise<string>((_, reject) => {
          const signal = options?.signal;
          signals.push(signal);
          if (!signal) {
            reject(new Error('request carried no abort signal'));
            return;
          }
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        }),
    );
    return { makeRequest, signals };
  }

  it('ends the in-flight request when the caller aborts', async () => {
    const { makeRequest, signals } = hangingRequest();
    const service = new NcbiService(
      { makeRequest } as unknown as NcbiApiClient,
      idleQueue(),
      { parseAndHandleResponse: vi.fn() } as unknown as NcbiResponseHandler,
      3,
      60_000,
    );
    const controller = new AbortController();
    const reason = new Error('caller cancelled mid-request');

    const settled = service
      .eSearch({ db: 'pubmed', term: 'test' }, { signal: controller.signal })
      .catch((e: unknown) => e);
    await vi.waitFor(() => expect(makeRequest).toHaveBeenCalledTimes(1));
    controller.abort(reason);

    expect(await settled).toBe(reason);
    expect(signals[0]?.aborted).toBe(true);
    expect(makeRequest).toHaveBeenCalledTimes(1);
  });

  it('ends the in-flight request when the call’s deadline fires', async () => {
    vi.useFakeTimers();
    try {
      const { makeRequest, signals } = hangingRequest();
      const service = new NcbiService(
        { makeRequest } as unknown as NcbiApiClient,
        idleQueue(),
        { parseAndHandleResponse: vi.fn() } as unknown as NcbiResponseHandler,
        3,
        1000,
      );

      const settled = service.eSearch({ db: 'pubmed', term: 'test' }).catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(1000);

      expect(await settledValue(settled)).toMatchObject({
        code: JsonRpcErrorCode.Timeout,
        data: { reason: 'ncbi_deadline_exceeded', deadlineMs: 1000 },
      });
      expect(signals[0]?.aborted).toBe(true);
      expect(makeRequest).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('idConvert honors deadline during backoff sleep', async () => {
    // Same race as above, but through idConvert's own call into the retry loop
    // (external-API code path).
    vi.useFakeTimers();
    const random = vi.spyOn(Math, 'random').mockReturnValue(0.5);
    try {
      const { service, mockApiClient } = createRealTimerService(3, 1000);
      const makeExternalRequest = mockApiClient.makeExternalRequest as ReturnType<typeof vi.fn>;
      makeExternalRequest.mockRejectedValue(
        new McpError(JsonRpcErrorCode.ServiceUnavailable, 'down'),
      );

      const settled = service.idConvert(['123'], 'pmid').catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(1000);

      expect(await settled).toMatchObject({
        code: JsonRpcErrorCode.Timeout,
        message: expect.stringMatching(/deadline.*exceeded/i),
        data: { reason: 'ncbi_deadline_exceeded' },
      });

      expect(makeExternalRequest).toHaveBeenCalledTimes(1);
    } finally {
      random.mockRestore();
      vi.useRealTimers();
    }
  });

  it('idConvert gives up with the last attempt’s error when the next backoff cannot fit (#174)', async () => {
    vi.useFakeTimers();
    try {
      const { service, mockApiClient } = createRealTimerService(3, 200);
      const makeExternalRequest = mockApiClient.makeExternalRequest as ReturnType<typeof vi.fn>;
      makeExternalRequest.mockRejectedValue(
        new McpError(JsonRpcErrorCode.ServiceUnavailable, 'NCBI returned HTTP 503.'),
      );

      const settled = service.idConvert(['123'], 'pmid').catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(0);

      // Settled with the clock unmoved — no backoff slept, no deadline waited out.
      expect(await settledValue(settled)).toMatchObject({
        code: JsonRpcErrorCode.ServiceUnavailable,
        message: 'NCBI returned HTTP 503. (failed after 1 attempt)',
        data: { reason: 'ncbi_unreachable', endpoint: 'idconv', attempts: 1 },
      });
      expect(makeExternalRequest).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('aborts queue wait when caller signal fires before dispatch', async () => {
    const mockApiClient = {
      makeRequest: vi.fn(),
    } as unknown as NcbiApiClient;
    const mockQueue = saturatedQueue();
    const mockResponseHandler = {
      parseAndHandleResponse: vi.fn(),
    } as unknown as NcbiResponseHandler;
    const service = new NcbiService(mockApiClient, mockQueue, mockResponseHandler, 3, 60_000);

    const controller = new AbortController();
    setTimeout(() => controller.abort(new Error('caller cancelled while queued')), 50);

    await expect(
      service.eSearch({ db: 'pubmed', term: 'test' }, { signal: controller.signal }),
    ).rejects.toThrow(/caller cancelled while queued/);
    expect(mockApiClient.makeRequest).not.toHaveBeenCalled();
  }, 2000);

  it('hands the queue a live deadline-aware signal and the time left as its wait budget', async () => {
    const mockApiClient = {
      makeRequest: vi.fn().mockResolvedValue('<xml/>'),
    } as unknown as NcbiApiClient;
    const mockQueue = idleQueue();
    const run = vi.spyOn(mockQueue, 'run');
    const mockResponseHandler = {
      parseAndHandleResponse: vi.fn().mockReturnValue({
        eSearchResult: { Count: '0', RetMax: '0', RetStart: '0', QueryTranslation: '' },
      }),
    } as unknown as NcbiResponseHandler;
    const service = new NcbiService(mockApiClient, mockQueue, mockResponseHandler, 0, 60_000);

    await service.eSearch({ db: 'pubmed', term: 'test' });

    expect(run).toHaveBeenCalledTimes(1);
    const options = run.mock.calls[0]?.[1];
    expect(options?.signal).toBeInstanceOf(AbortSignal);
    expect(options?.signal?.aborted).toBe(false);
    // The whole deadline is left on a first attempt, plus the margin that leaves
    // expiry of a still-queued call to the deadline.
    expect(options?.maxWaitMs).toBeGreaterThan(59_000);
    expect(options?.maxWaitMs).toBeLessThanOrEqual(60_001);
  });

  it('logs a failed attempt with its endpoint and attempt number', async () => {
    const mockApiClient = {
      makeRequest: vi
        .fn()
        .mockRejectedValue(new McpError(JsonRpcErrorCode.ServiceUnavailable, 'down')),
    } as unknown as NcbiApiClient;
    const service = new NcbiService(
      mockApiClient,
      idleQueue(),
      { parseAndHandleResponse: vi.fn() } as unknown as NcbiResponseHandler,
      1,
      200,
    );
    vi.mocked(logger.warning).mockClear();

    // The 1s backoff cannot fit a 200ms deadline, so the call fails after one attempt.
    await expect(service.eSearch({ db: 'pubmed', term: 'cancer' })).rejects.toMatchObject({
      data: { reason: 'ncbi_unreachable', attempts: 1 },
    });

    expect(logger.warning).toHaveBeenCalledWith(
      expect.stringContaining('esearch'),
      expect.anything(),
    );
    expect(requestContextService.createRequestContext).toHaveBeenCalledWith({
      operation: 'NcbiRetry',
      additionalContext: expect.objectContaining({ endpoint: 'esearch', attempt: 1 }),
    });
  });

  it('idConvert throws Timeout when deadline expires while waiting in the queue', async () => {
    vi.useFakeTimers();
    try {
      const mockApiClient = {
        makeRequest: vi.fn(),
        makeExternalRequest: vi.fn(),
      } as unknown as NcbiApiClient;
      const service = new NcbiService(
        mockApiClient,
        saturatedQueue(),
        {} as unknown as NcbiResponseHandler,
        3,
        200,
      );

      const settled = service.idConvert(['123'], 'pmid').catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(199);
      expect(await settledValue(settled)).toBe(PENDING);
      await vi.advanceTimersByTimeAsync(1);

      // Settled at the deadline itself.
      expect(await settledValue(settled)).toMatchObject({
        code: JsonRpcErrorCode.Timeout,
        message: expect.stringMatching(/deadline.*exceeded/i),
        data: { reason: 'ncbi_deadline_exceeded' },
      });
      expect(mockApiClient.makeExternalRequest).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('idConvert aborts queue wait when caller signal fires before dispatch', async () => {
    const mockApiClient = {
      makeRequest: vi.fn(),
      makeExternalRequest: vi.fn(),
    } as unknown as NcbiApiClient;
    const mockQueue = saturatedQueue();
    const service = new NcbiService(
      mockApiClient,
      mockQueue,
      {} as unknown as NcbiResponseHandler,
      3,
      60_000,
    );

    const controller = new AbortController();
    setTimeout(() => controller.abort(new Error('idconv cancelled in queue')), 50);

    await expect(service.idConvert(['123'], 'pmid', { signal: controller.signal })).rejects.toThrow(
      /idconv cancelled in queue/,
    );
    expect(mockApiClient.makeExternalRequest).not.toHaveBeenCalled();
  }, 2000);

  it('throws Timeout when the deadline expires while waiting in the queue', async () => {
    // Queue mock that holds a task until the abort signal fires — simulating a
    // saturated worker (the deadline must abort the wait, not just the in-flight
    // request).
    vi.useFakeTimers();
    try {
      const mockApiClient = {
        makeRequest: vi.fn(),
      } as unknown as NcbiApiClient;
      const mockResponseHandler = {
        parseAndHandleResponse: vi.fn(),
      } as unknown as NcbiResponseHandler;
      const service = new NcbiService(mockApiClient, saturatedQueue(), mockResponseHandler, 3, 200);

      const settled = service.eSearch({ db: 'pubmed', term: 'test' }).catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(199);
      expect(await settledValue(settled)).toBe(PENDING);
      await vi.advanceTimersByTimeAsync(1);

      // Settled at the deadline itself.
      expect(await settledValue(settled)).toMatchObject({
        code: JsonRpcErrorCode.Timeout,
        message: expect.stringMatching(/deadline.*exceeded/i),
        data: { reason: 'ncbi_deadline_exceeded' },
      });
      expect(mockApiClient.makeRequest).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('a deadline that expires in the queue before any request carries no ncbiErrors (#174)', async () => {
    const mockApiClient = { makeRequest: vi.fn() } as unknown as NcbiApiClient;
    const service = new NcbiService(
      mockApiClient,
      saturatedQueue(),
      { parseAndHandleResponse: vi.fn() } as unknown as NcbiResponseHandler,
      3,
      100,
    );

    const error = (await service
      .eSearch({ db: 'pubmed', term: 'test' })
      .catch((e) => e)) as McpError;

    expect(error).toMatchObject({
      code: JsonRpcErrorCode.Timeout,
      data: { reason: 'ncbi_deadline_exceeded', deadlineMs: 100 },
    });
    expect(error.data).not.toHaveProperty('ncbiErrors');
    expect(error.data).not.toHaveProperty('attempts');
    expect(mockApiClient.makeRequest).not.toHaveBeenCalled();
  }, 2000);

  it('idConvert honors caller signal during backoff sleep', async () => {
    // Jitter pinned, so the first backoff is exactly 1000ms; the abort lands 200ms in.
    vi.useFakeTimers();
    const random = vi.spyOn(Math, 'random').mockReturnValue(0.5);
    try {
      const { service, mockApiClient } = createRealTimerService(3, 60_000);
      const makeExternalRequest = mockApiClient.makeExternalRequest as ReturnType<typeof vi.fn>;
      makeExternalRequest.mockRejectedValue(
        new McpError(JsonRpcErrorCode.ServiceUnavailable, 'down'),
      );

      const controller = new AbortController();
      const settled = service
        .idConvert(['123'], 'pmid', { signal: controller.signal })
        .catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(200);
      expect(makeExternalRequest).toHaveBeenCalledTimes(1);

      controller.abort(new Error('idconv cancelled'));
      await vi.advanceTimersByTimeAsync(0);

      // Settled at the abort, 800ms before the sleep would have ended.
      expect(await settledValue(settled)).toMatchObject({ message: 'idconv cancelled' });
      expect(makeExternalRequest).toHaveBeenCalledTimes(1);
    } finally {
      random.mockRestore();
      vi.useRealTimers();
    }
  });
});

/**
 * Timer-leak guardrails. The call's deadline is a `setTimeout` the retry loop arms
 * once per call and must clear on every exit; one left armed fires after the request
 * settled. These tests pin the contract: every request — success or failure — arms
 * exactly one deadline timer and clears that one.
 */
describe('NcbiService deadline timer cleanup', () => {
  let setTimeoutSpy: ReturnType<typeof vi.spyOn>;
  let clearTimeoutSpy: MockInstance<typeof globalThis.clearTimeout>;
  let timerId = 0;
  /** Ids of the timers armed for 50s or longer — the deadline; shorter ones are backoff sleeps. */
  let deadlineTimers: number[] = [];

  beforeEach(() => {
    timerId = 0;
    deadlineTimers = [];
    setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
      fn: () => void,
      ms?: number,
    ) => {
      timerId += 1;
      // Short timers fire immediately (backoff sleep); long ones stay pending (deadline).
      if (typeof ms === 'number' && ms < 50_000) {
        fn();
      } else if (typeof ms === 'number') {
        deadlineTimers.push(timerId);
      }
      return timerId as unknown as ReturnType<typeof setTimeout>;
    }) as unknown as typeof setTimeout);
    clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout');
  });

  afterEach(() => {
    setTimeoutSpy.mockRestore();
    clearTimeoutSpy.mockRestore();
  });

  function createService(maxRetries: number) {
    const mockApiClient = {
      makeRequest: vi.fn(),
    } as unknown as NcbiApiClient;
    const mockQueue = idleQueue();
    const mockResponseHandler = {
      parseAndHandleResponse: vi.fn(),
    } as unknown as NcbiResponseHandler;
    const service = new NcbiService(
      mockApiClient,
      mockQueue,
      mockResponseHandler,
      maxRetries,
      TEST_DEADLINE_MS,
    );
    return { service, mockApiClient, mockResponseHandler };
  }

  /** For each long timer armed, whether `clearTimeout` was called with its id. */
  const deadlineTimersCleared = () =>
    deadlineTimers.map((id) => clearTimeoutSpy.mock.calls.some(([cleared]) => cleared === id));

  /** At least the deadline was armed, and every long timer armed was cleared. */
  const expectAllCleared = () => {
    expect(deadlineTimersCleared()).not.toHaveLength(0);
    expect(deadlineTimersCleared()).not.toContain(false);
  };

  it('clears deadline timer on successful request', async () => {
    const { service, mockApiClient, mockResponseHandler } = createService(0);
    const makeRequest = mockApiClient.makeRequest as ReturnType<typeof vi.fn>;
    const parseResponse = mockResponseHandler.parseAndHandleResponse as ReturnType<typeof vi.fn>;

    makeRequest.mockResolvedValue('<xml/>');
    parseResponse.mockReturnValue({
      eSearchResult: { Count: '0', RetMax: '0', RetStart: '0', QueryTranslation: '' },
    });

    await service.eSearch({ db: 'pubmed', term: 'test' });

    expectAllCleared();
  });

  it('clears deadline timer on non-retryable error', async () => {
    const { service, mockApiClient } = createService(3);
    const makeRequest = mockApiClient.makeRequest as ReturnType<typeof vi.fn>;

    makeRequest.mockRejectedValue(new McpError(JsonRpcErrorCode.InvalidRequest, 'bad'));

    await expect(service.eSearch({ db: 'pubmed', term: 'test' })).rejects.toThrow();
    expectAllCleared();
  });

  it('clears deadline timer after retries exhausted', async () => {
    const { service, mockApiClient } = createService(2);
    const makeRequest = mockApiClient.makeRequest as ReturnType<typeof vi.fn>;

    makeRequest.mockRejectedValue(new McpError(JsonRpcErrorCode.ServiceUnavailable, 'down'));

    await expect(service.eSearch({ db: 'pubmed', term: 'test' })).rejects.toThrow();
    expectAllCleared();
    expect(makeRequest).toHaveBeenCalledTimes(3);
  });
});

/**
 * A call under a tool call's deadline (#310) runs under the smaller of NCBI's own
 * deadline and the time the tool call has left, reports the length of whichever bound
 * fired, and sends nothing once the tool call's deadline is spent.
 */
describe('NcbiService under a tool call’s deadline (#310)', () => {
  /** Fake-clock origin. Nonzero so no scheduler reads a zero timestamp as "never started". */
  const T0 = 1_000_000;
  /** The tool call deadline's length. Each test hands it over partway through, so its length and the time left differ. */
  const CALL_MS = 50_000;

  beforeEach(() => {
    vi.useFakeTimers({ now: T0 });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  /** A tool call deadline {@link CALL_MS} long with `leftMs` left on it now. */
  const deadlineWith = (leftMs: number): CallDeadline => ({
    expiresAt: Date.now() + leftMs,
    totalMs: CALL_MS,
  });

  /** A request that ends only when its signal aborts, as one NCBI never answers does. */
  const hangUntilAborted = (signal: AbortSignal | undefined) =>
    new Promise<string>((_, reject) => {
      signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
    });

  const hangingRequest = (_endpoint: string, _params: unknown, options?: NcbiRequestOptions) =>
    hangUntilAborted(options?.signal);

  const deadlineExceeded = (deadlineMs: number) => ({
    ok: false,
    error: {
      code: JsonRpcErrorCode.Timeout,
      data: { reason: 'ncbi_deadline_exceeded', deadlineMs },
    },
  });

  /** A service whose every ESearch body parses as an empty result; requests answer at once unless given. */
  function deadlineService(
    options: {
      makeExternalRequest?: (url: string, params: unknown, signal?: AbortSignal) => Promise<string>;
      makeRequest?: (
        endpoint: string,
        params: unknown,
        options?: NcbiRequestOptions,
      ) => Promise<string>;
      maxRetries?: number;
      ncbiDeadlineMs?: number;
      queue?: Pacer;
    } = {},
  ) {
    const apiClient = {
      makeRequest: vi.fn(options.makeRequest ?? (() => Promise.resolve('<xml/>'))),
      makeExternalRequest: vi.fn(
        options.makeExternalRequest ?? (() => Promise.resolve('{"records":[]}')),
      ),
    };
    const responseHandler = {
      parseAndHandleResponse: vi.fn(() => ({
        eSearchResult: { Count: '0', RetMax: '0', RetStart: '0', QueryTranslation: '' },
      })),
    };
    const service = new NcbiService(
      apiClient as unknown as NcbiApiClient,
      options.queue ?? idleQueue(),
      responseHandler as unknown as NcbiResponseHandler,
      options.maxRetries ?? 0,
      options.ncbiDeadlineMs ?? TEST_DEADLINE_MS,
    );
    return { service, apiClient };
  }

  const search = (
    service: NcbiService,
    options: { deadline: CallDeadline; signal?: AbortSignal },
  ) => service.eSearch({ db: 'pubmed', term: 'asthma' }, options);

  describe('eSearch', () => {
    it.each<
      [
        label: string,
        leftMs: number,
        requests: number,
        build: () => ReturnType<typeof deadlineService>,
      ]
    >([
      ['mid-request', 20_000, 1, () => deadlineService({ makeRequest: hangingRequest })],
      [
        'waiting on a queue that never frees a slot',
        20_000,
        0,
        () => deadlineService({ queue: saturatedQueue() }),
      ],
      [
        // Jitter pinned, so the first backoff is exactly the 1000 ms left; the deadline's
        // timer was armed first and fires first, mid-sleep.
        'mid-backoff',
        1_000,
        1,
        () => {
          vi.spyOn(Math, 'random').mockReturnValue(0.5);
          return deadlineService({
            maxRetries: 3,
            makeRequest: () =>
              Promise.reject(new McpError(JsonRpcErrorCode.ServiceUnavailable, 'down')),
          });
        },
      ],
    ])(
      'ends at the tool call deadline’s instant, %s, reporting its length',
      async (_label, leftMs, requests, build) => {
        const { service, apiClient } = build();

        const outcome = await driveUntilSettled(
          track(search(service, { deadline: deadlineWith(leftMs) })),
        );

        expect(outcome).toMatchObject(deadlineExceeded(CALL_MS));
        expect(Date.now() - T0).toBe(leftMs);
        expect(apiClient.makeRequest).toHaveBeenCalledTimes(requests);
        expect(vi.getTimerCount()).toBe(0);
      },
    );

    it('ends at the tool call deadline’s instant, never shed as queue_full, when the real queue’s next start is 1 ms past its time left', async () => {
      /**
       * The real queue, with one start already in its history: the next may start
       * 20 001 ms from now, so a call with 20 000 ms left projects a wait 1 ms longer
       * than its time. The wait budget the queue is offered carries a 1 ms margin past
       * the deadline, so the call waits and the deadline ends it, rather than the queue
       * shedding it at once.
       */
      const queue = createNcbiRequestQueue({ minStartGapMs: 20_001, maxConcurrent: 1 });
      const { service, apiClient } = deadlineService({ queue });
      await service.eSearch({ db: 'pubmed', term: 'asthma' });

      const outcome = await driveUntilSettled(
        track(search(service, { deadline: deadlineWith(20_000) })),
      );

      expect(outcome).toMatchObject(deadlineExceeded(CALL_MS));
      expect(Date.now() - T0).toBe(20_000);
      expect(apiClient.makeRequest).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('ends at NCBI’s own deadline when that comes first, reporting its length', async () => {
      const { service } = deadlineService({ ncbiDeadlineMs: 1_000, makeRequest: hangingRequest });

      const outcome = await driveUntilSettled(
        track(search(service, { deadline: deadlineWith(20_000) })),
      );

      expect(outcome).toMatchObject(deadlineExceeded(1_000));
      expect(Date.now() - T0).toBe(1_000);
    });

    it.each([0, 1])(
      'sends nothing and arms no timer on a deadline with %i ms left',
      async (leftMs) => {
        const { service, apiClient } = deadlineService();

        const error = await search(service, { deadline: deadlineWith(leftMs) }).catch(
          (e: unknown) => e,
        );

        expect({ ok: false, error }).toMatchObject(deadlineExceeded(CALL_MS));
        expect(apiClient.makeRequest).not.toHaveBeenCalled();
        expect(vi.getTimerCount()).toBe(0);
      },
    );

    it('fails a spent deadline with the error a deadline that fires mid-request ends with', async () => {
      const fired = await driveUntilSettled(
        track(
          search(deadlineService({ makeRequest: hangingRequest }).service, {
            deadline: deadlineWith(20_000),
          }),
        ),
      );
      const spent = (await search(deadlineService().service, { deadline: deadlineWith(0) }).catch(
        (e: unknown) => e,
      )) as McpError;

      expect(fired.ok).toBe(false);
      const expired = (fired as { error: McpError }).error;
      expect(spent).toBeInstanceOf(McpError);
      expect(spent.code).toBe(expired.code);
      expect(spent.message).toBe(expired.message);
      expect(spent.data).toEqual(expired.data);
    });

    it('rethrows the caller’s reason on a spent deadline once the caller has aborted', async () => {
      const controller = new AbortController();
      const reason = new Error('caller cancelled');
      controller.abort(reason);
      const { service, apiClient } = deadlineService();

      await expect(
        search(service, { deadline: deadlineWith(0), signal: controller.signal }),
      ).rejects.toBe(reason);
      expect(apiClient.makeRequest).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    });

    it('rethrows the caller’s reason when the caller aborts under a deadline', async () => {
      const controller = new AbortController();
      // A reason the service's mapping would relabel (a transient McpError reads as
      // ncbi_unreachable), so only the caller-abort rethrow returns it as it came.
      const reason = new McpError(JsonRpcErrorCode.ServiceUnavailable, 'Server shutting down');
      const { service } = deadlineService({ makeRequest: hangingRequest });

      const call = track(
        search(service, { deadline: deadlineWith(20_000), signal: controller.signal }),
      );
      await vi.advanceTimersByTimeAsync(5_000);
      controller.abort(reason);
      await vi.advanceTimersByTimeAsync(0);

      expect(call.outcome).toEqual({ ok: false, error: reason });
      expect(Date.now() - T0).toBe(5_000);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('cuts the second of two calls sharing one deadline at the shared instant', async () => {
      // The first call answers after 15 s; the second never does.
      const makeRequest = vi.fn(
        (endpoint: string, params: unknown, options?: NcbiRequestOptions): Promise<string> =>
          makeRequest.mock.calls.length === 1
            ? new Promise((resolve) => setTimeout(() => resolve('<xml/>'), 15_000))
            : hangingRequest(endpoint, params, options),
      );
      const { service } = deadlineService({ makeRequest });
      const deadline = deadlineWith(20_000);

      const outcome = await driveUntilSettled(
        track(
          (async () => {
            await search(service, { deadline });
            await search(service, { deadline });
          })(),
        ),
      );

      expect(outcome).toMatchObject(deadlineExceeded(CALL_MS));
      expect(Date.now() - T0).toBe(20_000);
      expect(makeRequest).toHaveBeenCalledTimes(2);
    });
  });

  describe('idConvert', () => {
    it('ends at the tool call deadline’s instant, reporting its length', async () => {
      const { service, apiClient } = deadlineService({
        makeExternalRequest: (_url, _params, signal) => hangUntilAborted(signal),
      });

      const outcome = await driveUntilSettled(
        track(service.idConvert(['123'], 'pmid', { deadline: deadlineWith(20_000) })),
      );

      expect(outcome).toMatchObject(deadlineExceeded(CALL_MS));
      expect(Date.now() - T0).toBe(20_000);
      expect(apiClient.makeExternalRequest).toHaveBeenCalledTimes(1);
    });

    it.each([0, 1])(
      'sends nothing and arms no timer on a deadline with %i ms left',
      async (leftMs) => {
        const { service, apiClient } = deadlineService();

        const error = await service
          .idConvert(['123'], 'pmid', { deadline: deadlineWith(leftMs) })
          .catch((e: unknown) => e);

        expect({ ok: false, error }).toMatchObject(deadlineExceeded(CALL_MS));
        expect(apiClient.makeExternalRequest).not.toHaveBeenCalled();
        expect(vi.getTimerCount()).toBe(0);
      },
    );
  });
});

/**
 * Integration suite: the real NCBI request queue paired with a mock `NcbiApiClient`.
 * Exercises the full deadline → retry → queue → execute chain to lock in the fixes
 * from #50 (queue wait counts toward the deadline; concurrent calls don't serialize
 * behind a single worker) and #157 (a shed surfaces as `queue_full`).
 */
describe('NcbiService integration with real queue', () => {
  function realQueue(minStartGapMs: number, maxConcurrent: number, maxQueueDepth?: number) {
    return createNcbiRequestQueue({
      minStartGapMs,
      maxConcurrent,
      ...(maxQueueDepth !== undefined && { maxQueueDepth }),
    });
  }

  function createService(opts: {
    maxConcurrent: number;
    deadlineMs: number;
    requestDelayMs?: number;
    maxRetries?: number;
    apiDurationMs?: number;
  }) {
    const mockApiClient = {
      makeRequest: vi
        .fn()
        .mockImplementation(
          () => new Promise<string>((r) => setTimeout(() => r('<xml/>'), opts.apiDurationMs ?? 30)),
        ),
      makeExternalRequest: vi.fn(),
    } as unknown as NcbiApiClient;
    const mockResponseHandler = {
      parseAndHandleResponse: vi.fn().mockReturnValue({
        eSearchResult: { Count: '0', RetMax: '0', RetStart: '0', QueryTranslation: '' },
      }),
    } as unknown as NcbiResponseHandler;
    const service = new NcbiService(
      mockApiClient,
      realQueue(opts.requestDelayMs ?? 0, opts.maxConcurrent),
      mockResponseHandler,
      opts.maxRetries ?? 0,
      opts.deadlineMs,
    );
    return { service, mockApiClient };
  }

  it('queue wait counts toward totalDeadlineMs (regression for issue #50)', async () => {
    vi.useFakeTimers();
    try {
      const { service, mockApiClient } = createService({
        maxConcurrent: 1,
        deadlineMs: 200,
        apiDurationMs: 500,
      });

      // Blocker holds the single in-flight slot for 500ms.
      const blocker = service.eSearch({ db: 'pubmed', term: 'blocker' });
      const queued = service.eSearch({ db: 'pubmed', term: 'queued' }).catch((e: unknown) => e);

      await vi.advanceTimersByTimeAsync(199);
      expect(await settledValue(queued)).toBe(PENDING);
      await vi.advanceTimersByTimeAsync(1);

      // Queued call fails at its 200ms deadline, while the blocker still holds the slot.
      expect(await settledValue(queued)).toMatchObject({
        code: JsonRpcErrorCode.Timeout,
        data: { reason: 'ncbi_deadline_exceeded' },
      });
      expect(await settledValue(blocker)).toBe(PENDING);
      // Queued call never reached the API client; only the blocker did.
      expect(mockApiClient.makeRequest).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(300);
      await blocker;
    } finally {
      vi.useRealTimers();
    }
  }, 2000);

  it('concurrent calls execute in parallel up to maxConcurrent', async () => {
    vi.useFakeTimers();
    try {
      const { service, mockApiClient } = createService({
        maxConcurrent: 3,
        deadlineMs: 60_000,
        apiDurationMs: 60,
      });

      const calls = ['a', 'b', 'c'].map((term) => service.eSearch({ db: 'pubmed', term }));

      // All three start at once and settle together at 60ms, not one after another by 180ms.
      await vi.advanceTimersByTimeAsync(0);
      expect(mockApiClient.makeRequest).toHaveBeenCalledTimes(3);
      await vi.advanceTimersByTimeAsync(59);
      for (const call of calls) expect(await settledValue(call)).toBe(PENDING);
      await vi.advanceTimersByTimeAsync(1);
      for (const call of calls) expect(await settledValue(call)).not.toBe(PENDING);
      await Promise.all(calls);
    } finally {
      vi.useRealTimers();
    }
  }, 2000);

  it('a slow upstream call does not delay an independent fast call', async () => {
    // Two concurrent slots. First call hits a slow path (300ms); second uses a
    // fresh request flow that resolves at once. Without concurrency, the
    // second would have to wait for the first.
    vi.useFakeTimers();
    try {
      const mockApiClient = {
        makeRequest: vi
          .fn()
          .mockImplementationOnce(
            () => new Promise<string>((r) => setTimeout(() => r('<xml/>'), 300)),
          )
          .mockImplementation(() => Promise.resolve('<xml/>')),
        makeExternalRequest: vi.fn(),
      } as unknown as NcbiApiClient;
      const mockResponseHandler = {
        parseAndHandleResponse: vi.fn().mockReturnValue({
          eSearchResult: { Count: '0', RetMax: '0', RetStart: '0', QueryTranslation: '' },
        }),
      } as unknown as NcbiResponseHandler;
      const service = new NcbiService(
        mockApiClient,
        realQueue(0, 2),
        mockResponseHandler,
        0,
        60_000,
      );

      const slow = service.eSearch({ db: 'pubmed', term: 'slow' });
      const fast = service.eSearch({ db: 'pubmed', term: 'fast' });

      // Fast call settles at 0 without waiting on the slow one, which settles at 300ms.
      await vi.advanceTimersByTimeAsync(0);
      expect(await settledValue(fast)).not.toBe(PENDING);
      await vi.advanceTimersByTimeAsync(299);
      expect(await settledValue(slow)).toBe(PENDING);
      await vi.advanceTimersByTimeAsync(1);
      expect(await settledValue(slow)).not.toBe(PENDING);
      await Promise.all([slow, fast]);
    } finally {
      vi.useRealTimers();
    }
  }, 2000);

  it('respects maxConcurrent ceiling with many enqueued calls', async () => {
    const { service, mockApiClient } = createService({
      maxConcurrent: 2,
      deadlineMs: 60_000,
      apiDurationMs: 50,
    });
    let inFlight = 0;
    let peak = 0;
    (mockApiClient.makeRequest as ReturnType<typeof vi.fn>).mockImplementation(() => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      return new Promise<string>((r) =>
        setTimeout(() => {
          inFlight -= 1;
          r('<xml/>');
        }, 50),
      );
    });

    await Promise.all(
      Array.from({ length: 6 }, (_, i) => service.eSearch({ db: 'pubmed', term: `q-${i}` })),
    );

    expect(peak).toBe(2);
    expect(mockApiClient.makeRequest).toHaveBeenCalledTimes(6);
  }, 2000);

  it('enforces minStartGapMs across consecutive calls', async () => {
    vi.useFakeTimers();
    try {
      const { service, mockApiClient } = createService({
        maxConcurrent: 4,
        deadlineMs: 60_000,
        requestDelayMs: 80,
        apiDurationMs: 5,
      });
      const startTimes: number[] = [];
      (mockApiClient.makeRequest as ReturnType<typeof vi.fn>).mockImplementation(() => {
        startTimes.push(Date.now());
        return Promise.resolve('<xml/>');
      });

      const begin = Date.now();
      const all = Promise.all([
        service.eSearch({ db: 'pubmed', term: 'a' }),
        service.eSearch({ db: 'pubmed', term: 'b' }),
        service.eSearch({ db: 'pubmed', term: 'c' }),
      ]);
      await vi.advanceTimersByTimeAsync(160);
      await all;

      // One start every 80ms, the first at once.
      expect(startTimes.map((t) => t - begin)).toEqual([0, 80, 160]);
    } finally {
      vi.useRealTimers();
    }
  }, 2000);

  it('queue_full when load exceeds the queue depth + maxConcurrent', async () => {
    const mockApiClient = {
      makeRequest: vi
        .fn()
        .mockImplementation(() => new Promise<string>((r) => setTimeout(() => r('<xml/>'), 100))),
      makeExternalRequest: vi.fn(),
    } as unknown as NcbiApiClient;
    const mockResponseHandler = {
      parseAndHandleResponse: vi.fn().mockReturnValue({
        eSearchResult: { Count: '0', RetMax: '0', RetStart: '0', QueryTranslation: '' },
      }),
    } as unknown as NcbiResponseHandler;
    // 1 in-flight + 1 waiting = capacity of 2. The 3rd call overflows.
    const service = new NcbiService(
      mockApiClient,
      realQueue(0, 1, 1),
      mockResponseHandler,
      3,
      60_000,
    );

    const p1 = service.eSearch({ db: 'pubmed', term: 'a' });
    const p2 = service.eSearch({ db: 'pubmed', term: 'b' });
    await expect(service.eSearch({ db: 'pubmed', term: 'c' })).rejects.toMatchObject({
      code: JsonRpcErrorCode.RateLimited,
      message: expect.stringContaining('queue is full'),
      data: {
        reason: 'queue_full',
        endpoint: 'esearch',
        queueSize: 1,
        retryAfter: expect.any(Number),
      },
    });
    // Rejected at the queue: the overflowing call never reached the upstream, and
    // three retries left did not send it back into the queue.
    expect(mockApiClient.makeRequest).toHaveBeenCalledTimes(1);

    await Promise.all([p1, p2]);
  }, 2000);

  it('cancelling one queued call does not affect others', async () => {
    const mockApiClient = {
      makeRequest: vi
        .fn()
        .mockImplementation(() => new Promise<string>((r) => setTimeout(() => r('<xml/>'), 80))),
      makeExternalRequest: vi.fn(),
    } as unknown as NcbiApiClient;
    const mockResponseHandler = {
      parseAndHandleResponse: vi.fn().mockReturnValue({
        eSearchResult: { Count: '0', RetMax: '0', RetStart: '0', QueryTranslation: '' },
      }),
    } as unknown as NcbiResponseHandler;
    const service = new NcbiService(mockApiClient, realQueue(0, 1), mockResponseHandler, 0, 60_000);

    const blocker = service.eSearch({ db: 'pubmed', term: 'blocker' });

    const controller = new AbortController();
    const cancellable = service.eSearch(
      { db: 'pubmed', term: 'cancellable' },
      { signal: controller.signal },
    );
    const survivor = service.eSearch({ db: 'pubmed', term: 'survivor' });

    controller.abort(new Error('cancel'));

    await expect(cancellable).rejects.toThrow(/cancel/);
    const [b, s] = await Promise.all([blocker, survivor]);
    expect(b).toBeDefined();
    expect(s).toBeDefined();
    expect(mockApiClient.makeRequest).toHaveBeenCalledTimes(2);
  }, 2000);
});

/**
 * The reason a call reaches its caller under when the retry loop stops on a transient
 * failure, through the real retry loop, pacer, and the service's reclassification of
 * each request's failure. A request fails the way the NCBI client fails it for that HTTP
 * answer — the framework's `httpErrorFromResponse` over the response — so only the
 * client's fetch is stood in for. On a fake clock with jitter pinned, a retry waits 1 s,
 * then 2 s.
 */
describe('NcbiService reasons for a call stopped on a transient failure', () => {
  const T0 = 1_000_000;

  type HttpReply = { status: number; statusText: string; retryAfter?: string };

  const GATEWAY_TIMEOUT: HttpReply = { status: 504, statusText: 'Gateway Timeout' };

  let httpErrorFromResponse: typeof import('@cyanheads/mcp-ts-core/utils').httpErrorFromResponse;
  let random: MockInstance<typeof Math.random>;

  beforeEach(async () => {
    ({ httpErrorFromResponse } = await vi.importActual<
      typeof import('@cyanheads/mcp-ts-core/utils')
    >('@cyanheads/mcp-ts-core/utils'));
    vi.useFakeTimers({ now: T0 });
    random = vi.spyOn(Math, 'random').mockReturnValue(0.5);
  });

  afterEach(() => {
    random.mockRestore();
    vi.useRealTimers();
  });

  /**
   * A service whose every request fails as NCBI's answer would — one reply per request,
   * the last repeating — recording the instant (ms since T0) each request started.
   */
  function serviceAnswering(replies: HttpReply[], maxRetries: number, deadlineMs: number) {
    const starts: number[] = [];
    const makeRequest = vi.fn(async (endpoint: string) => {
      const { status, statusText, retryAfter } = replies[
        Math.min(starts.length, replies.length - 1)
      ] as HttpReply;
      starts.push(Date.now() - T0);
      throw await httpErrorFromResponse(
        new Response('', {
          status,
          statusText,
          ...(retryAfter && { headers: { 'retry-after': retryAfter } }),
        }),
        { service: 'NCBI', data: { endpoint } },
      );
    });
    const service = new NcbiService(
      { makeRequest } as unknown as NcbiApiClient,
      idleQueue(),
      new NcbiResponseHandler(),
      maxRetries,
      deadlineMs,
    );
    return { service, starts };
  }

  /** Drives one ESearch call to its failure: the error and the instant (ms since T0) it settled. */
  async function failure(service: NcbiService) {
    const outcome = await driveUntilSettled(
      track(service.eSearch({ db: 'pubmed', term: 'asthma' })),
      60_000,
    );
    if (outcome.ok) throw new Error('Expected the call to fail.');
    return { error: outcome.error, settledAt: Date.now() - T0 };
  }

  it.each([
    { reply: GATEWAY_TIMEOUT, code: JsonRpcErrorCode.Timeout, reason: 'ncbi_timed_out' },
    {
      reply: { status: 408, statusText: 'Request Timeout' },
      code: JsonRpcErrorCode.Timeout,
      reason: 'ncbi_timed_out',
    },
    {
      reply: { status: 503, statusText: 'Service Unavailable' },
      code: JsonRpcErrorCode.ServiceUnavailable,
      reason: 'ncbi_unreachable',
    },
    {
      reply: { status: 429, statusText: 'Too Many Requests' },
      code: JsonRpcErrorCode.RateLimited,
      reason: 'ncbi_rate_limited',
    },
  ])(
    'ends HTTP $reply.status on every attempt as $reason once retries run out',
    async ({ reply, code, reason }) => {
      const { service, starts } = serviceAnswering([reply], 2, 60_000);

      const { error, settledAt } = await failure(service);

      expect(error).toMatchObject({
        code,
        message: `NCBI returned HTTP ${reply.status} ${reply.statusText}. (failed after 3 attempts)`,
      });
      expect(error.data).toEqual({ reason, endpoint: 'esearch', attempts: 3 });
      expect(starts).toEqual([0, 1000, 3000]);
      expect(settledAt).toBe(3000);
    },
  );

  /** An honored Retry-After replaces the backoff, so each retry starts 1 s after the last. */
  it.each([
    {
      reply: { status: 503, statusText: 'Service Unavailable', retryAfter: '1' },
      code: JsonRpcErrorCode.ServiceUnavailable,
      reason: 'ncbi_unreachable',
    },
    {
      reply: { ...GATEWAY_TIMEOUT, retryAfter: '1' },
      code: JsonRpcErrorCode.Timeout,
      reason: 'ncbi_timed_out',
    },
  ])(
    'keeps the Retry-After of a $reply.status on every attempt once retries run out',
    async ({ reply, code, reason }) => {
      const { service, starts } = serviceAnswering([reply], 2, 60_000);

      const { error, settledAt } = await failure(service);

      expect(error).toMatchObject({
        code,
        message: `NCBI returned HTTP ${reply.status} ${reply.statusText}. (failed after 3 attempts)`,
      });
      expect(error.data).toEqual({ reason, endpoint: 'esearch', attempts: 3, retryAfter: 1 });
      expect(starts).toEqual([0, 1000, 2000]);
      expect(settledAt).toBe(2000);
    },
  );

  it('ends a 504 whose next backoff cannot fit as ncbi_timed_out, before the deadline fires', async () => {
    // Attempt 2 fails at 1000ms; its 2000ms backoff cannot fit the 1500ms left of a
    // 2500ms deadline, so the loop stops there.
    const { service, starts } = serviceAnswering([GATEWAY_TIMEOUT], 3, 2500);

    const { error, settledAt } = await failure(service);

    expect(error).toMatchObject({
      code: JsonRpcErrorCode.Timeout,
      message: 'NCBI returned HTTP 504 Gateway Timeout. (failed after 2 attempts)',
    });
    expect(error.data).toEqual({ reason: 'ncbi_timed_out', endpoint: 'esearch', attempts: 2 });
    expect(starts).toEqual([0, 1000]);
    expect(settledAt).toBe(1000);
  });

  it('still ends a 504 ladder the deadline cuts short as ncbi_deadline_exceeded', async () => {
    // The 1000ms backoff after attempt 1 ends exactly at the 1000ms deadline, so it is
    // slept, and the deadline's timer — armed first — interrupts it.
    const { service, starts } = serviceAnswering([GATEWAY_TIMEOUT], 3, 1000);

    const { error, settledAt } = await failure(service);

    expect(error).toMatchObject({
      code: JsonRpcErrorCode.Timeout,
      message: 'NCBI request deadline (1000ms) exceeded',
      data: { reason: 'ncbi_deadline_exceeded', deadlineMs: 1000 },
    });
    expect(error.data).not.toHaveProperty('attempts');
    expect(starts).toEqual([0]);
    expect(settledAt).toBe(1000);
  });

  /**
   * The loop never retries a failure whose Retry-After outlasts the 30 s backoff cap or
   * the time left: that attempt's own error, Retry-After intact, ends the call.
   */
  it.each([
    {
      label: 'a 503 whose Retry-After outlasts the backoff cap',
      reply: { status: 503, statusText: 'Service Unavailable', retryAfter: '40' },
      retryAfterSeconds: 40,
      deadlineMs: 60_000,
      code: JsonRpcErrorCode.ServiceUnavailable,
      reason: 'ncbi_unreachable',
      requestStarts: [0],
    },
    {
      label: 'a 504 whose Retry-After outlasts the time left',
      reply: { ...GATEWAY_TIMEOUT, retryAfter: '3' },
      retryAfterSeconds: 3,
      deadlineMs: 5000,
      code: JsonRpcErrorCode.Timeout,
      reason: 'ncbi_timed_out',
      requestStarts: [0, 3000],
    },
  ])(
    'reports $label as $reason with its Retry-After',
    async ({ reply, retryAfterSeconds, deadlineMs, code, reason, requestStarts }) => {
      const { service, starts } = serviceAnswering([reply], 3, deadlineMs);

      const { error, settledAt } = await failure(service);

      expect(error).toMatchObject({
        code,
        message: `NCBI returned HTTP ${reply.status} ${reply.statusText}.`,
        data: { reason, endpoint: 'esearch', status: reply.status, retryAfter: retryAfterSeconds },
      });
      expect(error.data).not.toHaveProperty('attempts');
      expect(starts).toEqual(requestStarts);
      expect(settledAt).toBe(requestStarts.at(-1));
    },
  );

  it('leaves a 501, which is never retried, without a reason', async () => {
    const { service, starts } = serviceAnswering(
      [{ status: 501, statusText: 'Not Implemented' }],
      3,
      60_000,
    );

    const { error } = await failure(service);

    expect(error).toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      message: 'NCBI returned HTTP 501 Not Implemented.',
      data: { status: 501, retryable: false },
    });
    expect(error.data).not.toHaveProperty('reason');
    expect(starts).toEqual([0]);
  });

  /**
   * The client reports a request its own timeout ended as `ncbi_unreachable` before the
   * loop sees it, so a call whose every attempt timed out that way ends there, not as
   * `ncbi_timed_out`. Runs the real client, whose timeout runs on the fake clock.
   */
  it('ends a per-request timeout on every attempt as ncbi_unreachable', async () => {
    const { NcbiApiClient } = await import('@/services/ncbi/api-client.js');
    const starts: number[] = [];
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((_url, init) => {
      starts.push(Date.now() - T0);
      return new Promise<Response>((_, reject) => {
        const signal = init?.signal as AbortSignal;
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    });
    try {
      const service = new NcbiService(
        new NcbiApiClient({ toolIdentifier: 'test', timeoutMs: 5000 }),
        idleQueue(),
        new NcbiResponseHandler(),
        1,
        60_000,
      );

      const { error, settledAt } = await failure(service);

      expect(error).toMatchObject({
        code: JsonRpcErrorCode.ServiceUnavailable,
        message: expect.stringMatching(
          /^NCBI request failed: The operation timed out\. \(failed after 2 attempts\)$/,
        ),
      });
      expect(error.data).toEqual({ reason: 'ncbi_unreachable', endpoint: 'esearch', attempts: 2 });
      // Each attempt ran out its 5 s timeout, with the 1 s backoff between them.
      expect(starts).toEqual([0, 6000]);
      expect(settledAt).toBe(11_000);
    } finally {
      fetchSpy.mockRestore();
    }
  });
});

describe('initNcbiService / getNcbiService', () => {
  afterEach(() => {
    vi.resetModules();
  });

  it('throws if getNcbiService called before init', async () => {
    const { getNcbiService } = await import('@/services/ncbi/ncbi-service.js');
    expect(() => getNcbiService()).toThrow(/not initialized/);
  });
});

describe('NcbiService.eSearch string coercion and omitted QueryTranslation (#349)', () => {
  it('returns queryKey as a string and defaults an omitted QueryTranslation to empty string', async () => {
    const mockApiClient = {
      makeRequest: vi
        .fn()
        .mockResolvedValueOnce(
          '<?xml version="1.0" encoding="UTF-8" ?><eSearchResult><Count>42</Count><QueryKey>1</QueryKey><WebEnv>MCID_123</WebEnv></eSearchResult>',
        ),
    } as unknown as NcbiApiClient;
    const service = new NcbiService(
      mockApiClient,
      { run: <T>(fn: () => Promise<T>) => fn() } as unknown as Pacer,
      new NcbiResponseHandler(),
      0,
      60_000,
    );

    const result = await service.eSearch({ db: 'pubmed', term: 'asthma', rettype: 'count' });

    expect(result.count).toBe(42);
    expect(result.queryKey).toBe('1');
    expect(typeof result.queryKey).toBe('string');
    expect(result.queryTranslation).toBe('');
  });
});
