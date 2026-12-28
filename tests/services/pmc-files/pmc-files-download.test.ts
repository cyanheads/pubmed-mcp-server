/**
 * @fileoverview Tests for downloading a PDF from PMC's open-data bucket: what counts as
 * the PDF PMC lists, and what each way of not getting it throws. `fetch` is stubbed at
 * the global, so `fetchWithTimeout`'s real timer and body stream run under every case.
 * @module tests/services/pmc-files/pmc-files-download.test
 */

import { createHash } from 'node:crypto';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { type PmcFile, PmcFilesService } from '@/services/pmc-files/pmc-files-service.js';

import { errorResponse, hangingUntilAborted, stubBucketFetch } from './_bucket-fixtures.js';

const URL_OF_PDF = 'https://pmc-oa-opendata.s3.amazonaws.com/PMC11711298.2/PMC11711298.2.pdf';

const bytes = (text: string) => new TextEncoder().encode(text);

const PDF = bytes(`%PDF-1.7\n${'body '.repeat(2_000)}%%EOF`);

/** The listing's entry for `body`. */
const listed = (body: Uint8Array): PmcFile => ({
  md5: createHash('md5').update(body).digest('hex'),
  name: 'PMC11711298.2.pdf',
  url: URL_OF_PDF,
});

/** A 200 that sends `chunks` one at a time, then ends, or runs `after` instead of ending. */
function streaming(
  chunks: readonly Uint8Array[],
  headers: Record<string, string> = {},
  after?: (controller: ReadableStreamDefaultController<Uint8Array>) => void,
): Response {
  let next = 0;
  return new Response(
    new ReadableStream<Uint8Array>({
      pull(controller) {
        const chunk = chunks[next++];
        if (chunk) controller.enqueue(chunk);
        else if (after) after(controller);
        else controller.close();
      },
    }),
    { status: 200, headers: { 'content-type': 'binary/octet-stream', ...headers } },
  );
}

/** A 200 that sends `first` and then nothing, until the request's signal aborts it. */
const stallingAfter =
  (first: Uint8Array, headers: Record<string, string> = {}) =>
  (_url: URL, init: RequestInit | undefined): Response => {
    const signal = init?.signal;
    return new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(first);
          signal?.addEventListener('abort', () => controller.error(signal.reason), { once: true });
        },
      }),
      { status: 200, headers },
    );
  };

const inPieces = (body: Uint8Array, size: number) =>
  Array.from({ length: Math.ceil(body.length / size) }, (_, i) =>
    body.slice(i * size, (i + 1) * size),
  );

/** One download, with every chunk `write` received. */
function download(
  file: PmcFile,
  {
    signal,
    totalMs = 50_000,
    leftMs = totalMs,
  }: {
    signal?: AbortSignal;
    totalMs?: number;
    leftMs?: number;
  } = {},
) {
  const written: Uint8Array[] = [];
  const outcome = new PmcFilesService().download(
    file,
    async (chunk) => {
      written.push(chunk);
    },
    { deadline: { expiresAt: Date.now() + leftMs, totalMs }, ...(signal && { signal }) },
  );
  return { written, outcome };
}

const joined = (chunks: Uint8Array[]) => Buffer.concat(chunks);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('a PDF that is the one PMC lists', () => {
  it('hands over every byte in order and returns the size, on one anonymous request', async () => {
    const fetchMock = stubBucketFetch(() => streaming(inPieces(PDF, 1_000)));
    const { written, outcome } = download(listed(PDF));

    await expect(outcome).resolves.toBe(PDF.length);
    expect(joined(written).equals(PDF)).toBe(true);
    expect(written.length).toBeGreaterThan(5);
    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(String(url)).toBe(URL_OF_PDF);
    const headers = new Headers(init?.headers);
    expect(headers.get('user-agent')).toBe(
      'pubmed-mcp-server (+https://github.com/cyanheads/pubmed-mcp-server)',
    );
    expect(headers.has('authorization')).toBe(false);
  });

  it.each([
    ['split across chunks', bytes('%PDF-1.4 x'), 2],
    ['after a few stray bytes', bytes(`\r\n\0junk%PDF-1.4 ${'x'.repeat(2_000)}`), 700],
    ['at the end of its window', bytes(`${' '.repeat(1_019)}%PDF-1.4 ${'x'.repeat(50)}`), 1_021],
  ])('finds the header %s', async (_where, body, size) => {
    stubBucketFetch(() => streaming(inPieces(body, size)));
    await expect(download(listed(body)).outcome).resolves.toBe(body.length);
  });

  it('leaves no timer running', async () => {
    stubBucketFetch(() => streaming([PDF]));
    await download(listed(PDF)).outcome;
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('a body that is not that PDF', () => {
  /** The page PMC's own PDF address serves a plain download. */
  const HTML = bytes(
    `<html>\n  <head>\n    <title>Preparing to download ...</title>\n${' '.repeat(3_000)}</html>`,
  );

  it('refuses a web page even when its checksum is the listed one, and stops reading', async () => {
    let pulled = 0;
    let cancelled = false;
    stubBucketFetch(
      () =>
        new Response(
          new ReadableStream<Uint8Array>(
            {
              pull(controller) {
                controller.enqueue(HTML.slice(pulled, pulled + 600));
                pulled += 600;
              },
              cancel() {
                cancelled = true;
              },
            },
            { highWaterMark: 0 },
          ),
          { status: 200 },
        ),
    );
    await expect(download(listed(HTML)).outcome).rejects.toMatchObject({
      code: JsonRpcErrorCode.SerializationError,
      message: "PMC's open-data bucket sent something other than a PDF for PMC11711298.2.pdf.",
      data: { reason: 'invalid_pdf' },
    });
    expect(cancelled).toBe(true);
    expect(pulled).toBeLessThan(HTML.length);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    ['an empty body', bytes('')],
    ['a page shorter than the header window', bytes('<html>Preparing to download</html>')],
    ['a header past its window', bytes(`${' '.repeat(1_020)}%PDF-1.4 ${'x'.repeat(50)}`)],
  ])('refuses %s', async (_what, body) => {
    stubBucketFetch(() => streaming(inPieces(body, 512)));
    await expect(download(listed(body)).outcome).rejects.toMatchObject({
      message: expect.stringContaining('something other than a PDF'),
      data: { reason: 'invalid_pdf' },
    });
  });

  it.each([
    ['cut short with a clean end', PDF.slice(0, 5_000), 5_000],
    ['of the right length with one byte changed', PDF.with(5_000, 0), PDF.length],
  ])('refuses a PDF %s by its checksum', async (_what, body, size) => {
    stubBucketFetch(() => streaming(inPieces(body, 1_000)));
    await expect(download(listed(PDF)).outcome).rejects.toMatchObject({
      code: JsonRpcErrorCode.SerializationError,
      message: `The ${size} bytes PMC's open-data bucket sent for PMC11711298.2.pdf do not match the checksum PMC lists for it.`,
      data: { reason: 'invalid_pdf' },
    });
  });
});

describe('a download that does not finish', () => {
  it.each([
    [404, 'NoSuchKey'],
    [403, 'AccessDenied'],
    [503, 'SlowDown'],
    // A 504 is a Timeout by its code, and not the call's deadline.
    [504, 'GatewayTimeout'],
  ])('fails an HTTP %i as unreachable, on one request', async (status, code) => {
    const fetchMock = stubBucketFetch(() => errorResponse(status, code));
    await expect(download(listed(PDF)).outcome).rejects.toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      message: `PMC's open-data bucket answered HTTP ${status} for PMC11711298.2.pdf, a file PMC lists.`,
      data: { reason: 'pmc_files_unreachable', status },
    });
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it('fails a refused connection as unreachable, cause kept', async () => {
    stubBucketFetch(() => {
      throw Object.assign(new TypeError('fetch failed'), { code: 'ECONNREFUSED' });
    });
    const error = await download(listed(PDF)).outcome.catch((e: unknown) => e);
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      message:
        "The connection to PMC's open-data bucket failed after 0 bytes of PMC11711298.2.pdf.",
      data: { reason: 'pmc_files_unreachable' },
    });
    expect((error as Error).cause).toBeInstanceOf(Error);
  });

  it('fails a connection dropped mid-body as unreachable, saying how much came', async () => {
    stubBucketFetch(() =>
      streaming([PDF.slice(0, 4_000)], {}, (controller) =>
        controller.error(Object.assign(new Error('terminated'), { code: 'UND_ERR_SOCKET' })),
      ),
    );
    await expect(download(listed(PDF)).outcome).rejects.toMatchObject({
      message:
        "The connection to PMC's open-data bucket failed after 4000 bytes of PMC11711298.2.pdf.",
      data: { reason: 'pmc_files_unreachable' },
    });
  });

  /** A slow line must read as a deadline with progress, never as an article without a PDF. */
  it.each([
    ['of a known size', { 'content-length': String(PDF.length) }, PDF.length],
    ['of an unknown size', {}, undefined],
  ])(
    'reports a slow body %s as the deadline, with what had arrived',
    async (_size, headers, totalBytes) => {
      stubBucketFetch(stallingAfter(PDF.slice(0, 3_000), headers));
      const { outcome } = download(listed(PDF), { leftMs: 20_000 });
      const settled = expect(outcome).rejects.toMatchObject({
        code: JsonRpcErrorCode.Timeout,
        message: `The call's 50000ms deadline ran out before PMC11711298.2.pdf had finished downloading from PMC's open-data bucket: 3000${totalBytes ? ` of ${totalBytes}` : ''} bytes had arrived.`,
        data: {
          reason: 'pmc_files_deadline_exceeded',
          deadlineMs: 50_000,
          receivedBytes: 3_000,
          ...(totalBytes && { totalBytes }),
        },
      });
      await vi.advanceTimersByTimeAsync(20_000);
      await settled;
    },
  );

  it('reports a bucket that never answers as the deadline', async () => {
    stubBucketFetch(hangingUntilAborted);
    const { outcome } = download(listed(PDF), { leftMs: 30_000 });
    const settled = expect(outcome).rejects.toMatchObject({
      data: { reason: 'pmc_files_deadline_exceeded', deadlineMs: 50_000, receivedBytes: 0 },
    });
    await vi.advanceTimersByTimeAsync(30_000);
    await settled;
  });

  it('sends nothing on a spent deadline', async () => {
    const fetchMock = stubBucketFetch(() => streaming([PDF]));
    await expect(download(listed(PDF), { leftMs: 0 }).outcome).rejects.toMatchObject({
      data: { reason: 'pmc_files_deadline_exceeded', receivedBytes: 0 },
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('passes a cancellation between two chunks through, never as a failure of the bucket', async () => {
    const caller = new AbortController();
    stubBucketFetch(stallingAfter(PDF.slice(0, 3_000)));
    const { written, outcome } = download(listed(PDF), { signal: caller.signal });
    const settled = expect(outcome).rejects.toMatchObject({
      code: JsonRpcErrorCode.RequestCancelled,
    });
    await vi.waitFor(() => expect(written).toHaveLength(1));
    caller.abort(new DOMException('The user cancelled.', 'AbortError'));
    await settled;
  });

  it('passes a cancellation through on a spent deadline too', async () => {
    const reason = new DOMException('The user cancelled.', 'AbortError');
    stubBucketFetch(() => streaming([PDF]));
    await expect(
      download(listed(PDF), { leftMs: 0, signal: AbortSignal.abort(reason) }).outcome,
    ).rejects.toBe(reason);
  });

  it('passes a failure to write through as it came, and lets go of the body', async () => {
    let cancelled = false;
    stubBucketFetch(
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            pull: (controller) => controller.enqueue(PDF),
            cancel() {
              cancelled = true;
            },
          }),
          { status: 200 },
        ),
    );
    const full = new Error('the volume is full');
    await expect(
      new PmcFilesService().download(listed(PDF), () => Promise.reject(full), {
        deadline: { expiresAt: Date.now() + 50_000, totalMs: 50_000 },
      }),
    ).rejects.toBe(full);
    expect(cancelled).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
});
