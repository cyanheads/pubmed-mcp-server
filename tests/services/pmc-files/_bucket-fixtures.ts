/**
 * @fileoverview PMC open-data bucket fixtures and a `fetch` fake for its host.
 * `fixtures/<version ID>.json` are the bucket's own file lists, captured in December
 * 2026 and only re-indented.
 * @module tests/services/pmc-files/_bucket-fixtures
 */

import { readFileSync } from 'node:fs';
import { vi } from 'vitest';

export const BUCKET_HOST = 'pmc-oa-opendata.s3.amazonaws.com';

/** The captured JSON of one article version, as text. */
export function bucketJson(versionId: string): string {
  return readFileSync(new URL(`./fixtures/${versionId}.json`, import.meta.url), 'utf8');
}

/** The bucket's answer for an object it holds: every one is `binary/octet-stream`. */
export function objectResponse(body: string): Response {
  return new Response(body, {
    status: 200,
    headers: { 'content-type': 'binary/octet-stream' },
  });
}

/** The bucket's XML error answer. */
export function errorResponse(status: number, code: string): Response {
  return new Response(
    `<?xml version="1.0" encoding="UTF-8"?>\n<Error><Code>${code}</Code></Error>`,
    { status, headers: { 'content-type': 'application/xml' } },
  );
}

type Responder = (url: URL, init: RequestInit | undefined) => Response | Promise<Response>;

/** Stubs the global `fetch`: a bucket request goes to `respond`, any other rejects. */
export function stubBucketFetch(respond: Responder) {
  const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname !== BUCKET_HOST) throw new Error(`unmocked fetch: ${url.hostname}`);
    return respond(url, init);
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

/** A request that never answers until its signal aborts, then rejects with the abort reason. */
export function hangingUntilAborted(_url: URL, init: RequestInit | undefined): Promise<Response> {
  return new Promise((_resolve, reject) => {
    const signal = init?.signal;
    if (!signal) return;
    if (signal.aborted) reject(signal.reason);
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
}

/** A 200 whose headers arrive at once and whose body stalls until the request's signal aborts. */
export function stallingAfterHeaders(_url: URL, init: RequestInit | undefined): Response {
  const signal = init?.signal;
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"pmcid": '));
        signal?.addEventListener('abort', () => controller.error(signal.reason), { once: true });
      },
    }),
    { status: 200 },
  );
}
