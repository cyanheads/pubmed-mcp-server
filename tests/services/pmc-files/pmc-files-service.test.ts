/**
 * @fileoverview Tests for the PMC open-data bucket's file lookup: the request it
 * sends, the listing read out of captured JSON, and what each other answer means.
 * `fetch` is stubbed at the global, so `fetchWithTimeout`'s real status mapping and
 * `withRetry`'s real clock run under every case.
 * @module tests/services/pmc-files/pmc-files-service.test
 */

import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  getPmcFilesService,
  isPmcVersionId,
  type PmcFilesCallOptions,
  PmcFilesService,
} from '@/services/pmc-files/pmc-files-service.js';

import {
  bucketJson,
  errorResponse,
  hangingUntilAborted,
  objectResponse,
  stallingAfterHeaders,
  stubBucketFetch,
} from './_bucket-fixtures.js';

const VERSION = 'PMC11711298.2';
const FOLDER = `https://pmc-oa-opendata.s3.amazonaws.com/${VERSION}`;

const lookup = (versionId = VERSION, options?: PmcFilesCallOptions) =>
  new PmcFilesService().lookup(versionId, options);

/** A listing of `fields` for {@link VERSION}. */
const listing = (fields: Record<string, unknown>) =>
  JSON.stringify({ pmcid: 'PMC11711298', version: 2, ...fields });
const answering = (fields: Record<string, unknown>) =>
  stubBucketFetch(() => objectResponse(listing(fields)));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  // Mid-range jitter: the one backoff is exactly its 250 ms base.
  vi.spyOn(Math, 'random').mockReturnValue(0.5);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('the request', () => {
  it('sends one anonymous GET for the version folder’s own JSON', async () => {
    const fetchMock = stubBucketFetch(() => objectResponse(bucketJson(VERSION)));
    await lookup();

    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(String(url)).toBe(`${FOLDER}/PMC11711298.2.json`);
    expect(init?.method ?? 'GET').toBe('GET');
    const headers = new Headers(init?.headers);
    expect(headers.get('user-agent')).toBe(
      'pubmed-mcp-server (+https://github.com/cyanheads/pubmed-mcp-server)',
    );
    expect(headers.has('authorization')).toBe(false);
  });

  it.each(['PMC11711298.2', 'PMC4818075.1', 'PMC2212422.319'])('takes %s', async (versionId) => {
    expect(isPmcVersionId(versionId)).toBe(true);
    const fetchMock = stubBucketFetch(() => errorResponse(404, 'NoSuchKey'));
    await lookup(versionId);
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe(
      `https://pmc-oa-opendata.s3.amazonaws.com/${versionId}/${versionId}.json`,
    );
  });

  it.each(['PMC11711298', '11711298.2', 'PMC11711298.', 'PMC1.2/../x', 'PMC1.2\n', ''])(
    'refuses %j without a request',
    async (versionId) => {
      expect(isPmcVersionId(versionId)).toBe(false);
      const fetchMock = stubBucketFetch(() => objectResponse('{}'));
      await expect(lookup(versionId)).rejects.toMatchObject({
        code: JsonRpcErrorCode.InternalError,
      });
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  it('hands every caller the same instance', () => {
    expect(getPmcFilesService()).toBe(getPmcFilesService());
  });
});

describe('the listing', () => {
  it('reads the PDF, the media by name, the license, and the title', async () => {
    stubBucketFetch(() => objectResponse(bucketJson(VERSION)));
    const files = await lookup();

    expect(files).toMatchObject({ versionId: VERSION, isRetracted: false, licenseCode: 'CC BY' });
    expect(files?.title).toMatch(/^Integration of machine learning and genome‐wide/);
    expect(files?.pdf).toEqual({
      md5: '8e862d2fb2d884a7105978619e357f55',
      name: 'PMC11711298.2.pdf',
      url: `${FOLDER}/PMC11711298.2.pdf`,
    });
    expect([...(files?.media.keys() ?? [])]).toEqual([
      'TPG2-18-e20549-g001.jpg',
      'TPG2-18-e20549-g002.jpg',
      'TPG2-18-e20549-g003.jpg',
      'TPG2-18-e20549-g004.jpg',
      'TPG2-18-e20549-g005.jpg',
      'TPG2-18-e20549-s001.pdf',
    ]);
    expect(files?.media.get('TPG2-18-e20549-s001.pdf')).toEqual({
      md5: 'f97f8a87d0a908b5fde46b9f0deaf688',
      name: 'TPG2-18-e20549-s001.pdf',
      url: `${FOLDER}/TPG2-18-e20549-s001.pdf`,
    });
  });

  it.each([
    [
      'PMC11222129.1',
      'usg-24015-Supplementary-Table-1,2.pdf',
      'usg-24015-Supplementary-Table-1%2C2.pdf',
    ],
    [
      'PMC11790012.1',
      'newsupplementaryfilecleanjtravmed2023_taae033(1).docx',
      'newsupplementaryfilecleanjtravmed2023_taae033(1).docx',
    ],
  ])('keeps the raw name of a file in %s and encodes it in the URL', async (id, name, encoded) => {
    stubBucketFetch(() => objectResponse(bucketJson(id)));
    const file = (await lookup(id))?.media.get(name);
    expect(file?.name).toBe(name);
    expect(file?.url).toBe(`https://pmc-oa-opendata.s3.amazonaws.com/${id}/${encoded}`);
  });

  it('reads a name holding URL syntax as the raw text it is', async () => {
    const name = 'Fig #1? 50% (ü)?md5=x.tif';
    const md5 = '0123456789abcdef0123456789abcdef';
    answering({ media_urls: [`s3://pmc-oa-opendata/${VERSION}/${name}?md5=${md5}`] });
    const file = (await lookup())?.media.get(name);
    expect(file).toEqual({
      md5,
      name,
      url: `${FOLDER}/Fig%20%231%3F%2050%25%20(%C3%BC)%3Fmd5%3Dx.tif`,
    });
    expect(decodeURIComponent(new URL(file?.url ?? '').pathname)).toBe(`/${VERSION}/${name}`);
  });

  it('keeps a video and its transcoded copy apart', async () => {
    stubBucketFetch(() => objectResponse(bucketJson('PMC4818075.1')));
    const files = await lookup('PMC4818075.1');
    expect(files?.media).toHaveProperty('size', 11);
    expect(files?.media.get('cureus-0008-000000000517-i01.mp4')?.md5).toBe(
      'd77e2dd197a159f44320aae1b4bb2e1f',
    );
  });

  it('returns no PDF and no media for an author manuscript, which is still an answer', async () => {
    stubBucketFetch(() => objectResponse(bucketJson('PMC6910084.1')));
    const files = await lookup('PMC6910084.1');
    expect(files).toEqual({
      versionId: 'PMC6910084.1',
      isRetracted: false,
      licenseCode: 'TDM',
      media: new Map(),
      title:
        'LSD1-Mediated Demethylation of H3K4me2 Is Required for the Transition from Late Progenitor to Differentiated Mouse Rod Photoreceptor',
    });
    expect(files).not.toHaveProperty('pdf');
  });

  it('reads null fields as absent and a retraction as one', async () => {
    answering({
      is_retracted: true,
      license_code: null,
      media_urls: null,
      pdf_url: null,
      title: null,
    });
    await expect(lookup()).resolves.toEqual({
      versionId: VERSION,
      isRetracted: true,
      media: new Map(),
    });
  });
});

describe('answers that are not a listing', () => {
  const FOLDER = `s3://pmc-oa-opendata/${VERSION}`;
  const MD5 = '0123456789abcdef0123456789abcdef';
  const NOT_JSON = 'a body that is not JSON';
  const OTHER_SHAPE = 'JSON of an unexpected shape';
  const OTHER_VERSION = 'the file list of another article version';
  const UNKNOWN_ADDRESS = 'a file address in an unknown form';

  /** Runs a lookup to its end under the fake clock and returns what it threw. */
  async function failure(call: Promise<unknown>): Promise<unknown> {
    const outcome = call.then(
      (value) => {
        throw new Error(`expected a failure, got ${JSON.stringify(value)}`);
      },
      (error: unknown) => error,
    );
    await vi.runAllTimersAsync();
    return outcome;
  }

  it('reads a 404 as nothing held, on one request', async () => {
    const fetchMock = stubBucketFetch(() => errorResponse(404, 'NoSuchKey'));
    await expect(lookup()).resolves.toBeUndefined();
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it('fails a 403 as unreachable without a retry, never as an absent article', async () => {
    const fetchMock = stubBucketFetch(() => errorResponse(403, 'AccessDenied'));
    expect(await failure(lookup())).toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      message: "PMC's open-data bucket answered HTTP 403 for PMC11711298.2.",
      data: { reason: 'pmc_files_unreachable', status: 403, versionId: VERSION },
    });
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it('retries a 503 once, 250 ms later, and returns the listing', async () => {
    const sentAt: number[] = [];
    const start = Date.now();
    stubBucketFetch(() => {
      sentAt.push(Date.now() - start);
      return sentAt.length === 1
        ? errorResponse(503, 'SlowDown')
        : objectResponse(bucketJson(VERSION));
    });
    const call = lookup();
    await vi.runAllTimersAsync();
    expect((await call)?.pdf?.name).toBe('PMC11711298.2.pdf');
    expect(sentAt).toEqual([0, 250]);
  });

  it('fails as unreachable after a second 503', async () => {
    const fetchMock = stubBucketFetch(() => errorResponse(503, 'SlowDown'));
    expect(await failure(lookup())).toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: { reason: 'pmc_files_unreachable', status: 503 },
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('fails a network error as unreachable, with no status and the cause kept', async () => {
    stubBucketFetch(() => Promise.reject(new TypeError('fetch failed')));
    const error = await failure(lookup());
    expect(error).toMatchObject({
      message: "PMC's open-data bucket could not be reached for PMC11711298.2.",
      data: { reason: 'pmc_files_unreachable' },
    });
    expect(error).toHaveProperty('cause');
    expect(error).not.toHaveProperty('data.status');
  });

  it.each([
    ['an HTML page', NOT_JSON, '<html><body>Sign in</body></html>'],
    ['an empty body', NOT_JSON, ''],
    ['a JSON array', OTHER_SHAPE, '[]'],
    // Read as a listing, each of these would say PMC has the article and no file of it. (#391)
    ['an empty object', OTHER_SHAPE, '{}'],
    ['an error object', OTHER_SHAPE, '{"error": "busy", "version": 2}'],
    ['a listing that names no article', OTHER_SHAPE, listing({ pmcid: null })],
    ['a listing that names no version', OTHER_SHAPE, listing({ version: undefined })],
    ['the listing of another version', OTHER_VERSION, listing({ version: 1 })],
    ['the listing of another article', OTHER_VERSION, bucketJson('PMC4818075.1')],
    [
      'the listing of an article without files',
      OTHER_VERSION,
      listing({ pmcid: 'PMC6910084', version: 2 }),
    ],
    ['a PDF address that is not text', OTHER_SHAPE, listing({ pdf_url: 7 })],
    [
      'media that is not a list',
      OTHER_SHAPE,
      listing({ media_urls: `${FOLDER}/a.jpg?md5=${MD5}` }),
    ],
    [
      'a PDF address without a checksum',
      UNKNOWN_ADDRESS,
      listing({ pdf_url: `${FOLDER}/${VERSION}.pdf` }),
    ],
    // One file left out in silence would read as one PMC does not list.
    [
      'an unreadable PDF address beside a readable figure',
      UNKNOWN_ADDRESS,
      listing({ pdf_url: `${FOLDER}/${VERSION}.pdf`, media_urls: [`${FOLDER}/a.jpg?md5=${MD5}`] }),
    ],
    [
      'a file of another version beside a readable figure',
      UNKNOWN_ADDRESS,
      listing({
        media_urls: [
          `${FOLDER}/a.jpg?md5=${MD5}`,
          `s3://pmc-oa-opendata/PMC11711298.1/b.jpg?md5=${MD5}`,
        ],
      }),
    ],
    [
      'an address outside the bucket beside a readable PDF',
      UNKNOWN_ADDRESS,
      listing({
        pdf_url: `${FOLDER}/${VERSION}.pdf?md5=${MD5}`,
        media_urls: [`https://example.org/${VERSION}/d.jpg?md5=${MD5}`],
      }),
    ],
  ])('fails %s as an invalid response without a retry', async (_label, what, body) => {
    const fetchMock = stubBucketFetch(() => objectResponse(body));
    expect(await failure(lookup())).toMatchObject({
      code: JsonRpcErrorCode.SerializationError,
      message: `PMC's open-data bucket answered for ${VERSION} with ${what}.`,
      data: { reason: 'pmc_files_invalid_response', versionId: VERSION },
    });
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it.each([
    ['before the headers', hangingUntilAborted],
    ['mid-body', stallingAfterHeaders],
  ])('gives up on a request that hangs %s at 5 seconds', async (_label, respond) => {
    const fetchMock = stubBucketFetch(respond);
    const start = Date.now();
    expect(await failure(lookup())).toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: { reason: 'pmc_files_unreachable' },
    });
    expect(Date.now() - start).toBe(5_000);
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it('holds a retry that hangs to the same 5 seconds', async () => {
    let sent = 0;
    stubBucketFetch((url, init) =>
      ++sent === 1 ? errorResponse(500, 'InternalError') : hangingUntilAborted(url, init),
    );
    const start = Date.now();
    expect(await failure(lookup())).toMatchObject({ data: { reason: 'pmc_files_unreachable' } });
    expect(sent).toBe(2);
    expect(Date.now() - start).toBe(5_000);
  });
});

describe('the caller’s deadline and signal', () => {
  const deadline = (leftMs: number) => ({ expiresAt: Date.now() + leftMs, totalMs: 50_000 });
  const settled = async (call: Promise<unknown>) => {
    const outcome = call.catch((error: unknown) => error);
    await vi.runAllTimersAsync();
    return outcome;
  };

  it('ends a hang when the call’s deadline comes first, naming its length', async () => {
    stubBucketFetch(hangingUntilAborted);
    const start = Date.now();
    expect(await settled(lookup(VERSION, { deadline: deadline(1_200) }))).toMatchObject({
      code: JsonRpcErrorCode.Timeout,
      data: { reason: 'pmc_files_deadline_exceeded', deadlineMs: 50_000, versionId: VERSION },
    });
    expect(Date.now() - start).toBe(1_200);
  });

  it('reports the failure itself when the time left is too short to retry it', async () => {
    const fetchMock = stubBucketFetch(() => errorResponse(503, 'SlowDown'));
    expect(await settled(lookup(VERSION, { deadline: deadline(200) }))).toMatchObject({
      data: { reason: 'pmc_files_unreachable', status: 503 },
    });
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it('sends nothing on a spent deadline', async () => {
    const fetchMock = stubBucketFetch(() => objectResponse(bucketJson(VERSION)));
    expect(await settled(lookup(VERSION, { deadline: deadline(0) }))).toMatchObject({
      code: JsonRpcErrorCode.Timeout,
      data: { reason: 'pmc_files_deadline_exceeded', deadlineMs: 50_000 },
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('passes an abort during the request through as the cancellation it is', async () => {
    stubBucketFetch(hangingUntilAborted);
    const controller = new AbortController();
    const call = lookup(VERSION, { signal: controller.signal, deadline: deadline(40_000) });
    controller.abort(new DOMException('The client went away', 'AbortError'));
    await expect(call).rejects.toMatchObject({ code: JsonRpcErrorCode.RequestCancelled });
  });

  it('passes an abort during the backoff through, and never retries after it', async () => {
    const fetchMock = stubBucketFetch(() => errorResponse(503, 'SlowDown'));
    const controller = new AbortController();
    const reason = new DOMException('The client went away', 'AbortError');
    const call = lookup(VERSION, { signal: controller.signal });
    call.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(100);
    controller.abort(reason);
    await expect(call).rejects.toBe(reason);
    await vi.runAllTimersAsync();
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it('leaves no timer running after an answer', async () => {
    stubBucketFetch(() => objectResponse(bucketJson(VERSION)));
    await lookup();
    expect(vi.getTimerCount()).toBe(0);
  });
});
