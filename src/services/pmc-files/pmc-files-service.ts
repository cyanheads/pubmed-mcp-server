/**
 * @fileoverview PMC's open-data bucket: which files PMC publishes for one version of
 * an article, each with its plain HTTPS address. The bucket keeps a folder per article
 * version (`PMC11711298.2/`) holding a JSON of the same name that lists them. It takes
 * no key or login, so this service needs no configuration.
 *
 * It answers 404 for a version it does not hold, which {@link PmcFilesService.lookup}
 * returns as `undefined`. Every other failure throws, so a caller can tell "PMC lists
 * no file" from "nobody could look".
 * @module src/services/pmc-files/pmc-files-service
 */

import { createHash } from 'node:crypto';

import { z } from '@cyanheads/mcp-ts-core';
import {
  internalError,
  JsonRpcErrorCode,
  McpError,
  serializationError,
  serviceUnavailable,
  timeout,
} from '@cyanheads/mcp-ts-core/errors';
import {
  fetchWithTimeout,
  type RequestContext,
  requestContextService,
  withRetry,
} from '@cyanheads/mcp-ts-core/utils';

import { type CallDeadline, upstreamBound } from '@/services/call-deadline.js';
import { readBody } from '@/services/fetch-redaction.js';
import { nullAsAbsent } from '@/services/null-as-absent.js';

const USER_AGENT = 'pubmed-mcp-server (+https://github.com/cyanheads/pubmed-mcp-server)';

const BUCKET_ORIGIN = 'https://pmc-oa-opendata.s3.amazonaws.com';

/** What every address in an article's JSON opens with, ahead of its version folder. */
const BUCKET_S3_ROOT = 's3://pmc-oa-opendata/';

/** Longest one lookup may take, its retry included, in ms. */
const LOOKUP_TIMEOUT_MS = 5_000;

/** `PMC<digits>.<version>`. Versions are not always small: author manuscripts reach `.358`. */
const VERSION_ID_RE = /^PMC\d+\.\d+$/;

/** A file's address after its version folder: the name as deposited, then its MD5. */
const LISTED_FILE_RE = /^(.+)\?md5=([0-9a-f]{32})$/;

/** What a PDF opens with, and how far in a reader accepts it. */
const PDF_HEADER = '%PDF-';
const PDF_HEADER_WINDOW_BYTES = 1_024;

/** One object PMC lists for an article version. */
export interface PmcFile {
  /** The object's MD5, 32 lowercase hex digits. */
  readonly md5: string;
  /** Raw file name, spelled as JATS `xlink:href` spells it. */
  readonly name: string;
  /** HTTPS address, its name percent-encoded, with no query. */
  readonly url: string;
}

/** What the open-data bucket holds for one article version. */
export interface PmcArticleFiles {
  /** Whether PMC marks the article retracted. */
  readonly isRetracted: boolean;
  /** PMC's license code, such as `CC BY-NC` or `TDM`; absent when PMC gives none. */
  readonly licenseCode?: string;
  /** Figures and supplementary files, by exact {@link PmcFile.name}. */
  readonly media: ReadonlyMap<string, PmcFile>;
  /** The article's PDF; absent when PMC lists none, as for author manuscripts. */
  readonly pdf?: PmcFile;
  readonly title?: string;
  /** The version these files belong to, such as `PMC11711298.2`. */
  readonly versionId: string;
}

export interface PmcFilesCallOptions {
  /** The tool call's deadline; a request never outlasts it. */
  readonly deadline?: CallDeadline;
  readonly signal?: AbortSignal;
}

/**
 * The fields read from an article version's JSON. `pmcid` (`"PMC11711298"`) and `version`
 * (`2`) name the version and are on every listing, one without files included. `pdf_url`
 * and `media_urls` are left out, not null, when PMC publishes no such file, so a body
 * that names no version must not be read as a listing of none. (#391)
 */
const ArticleJsonSchema = z.object({
  is_retracted: nullAsAbsent(z.boolean()),
  license_code: nullAsAbsent(z.string()),
  media_urls: nullAsAbsent(z.array(z.string())),
  pdf_url: nullAsAbsent(z.string()),
  pmcid: z.string(),
  title: nullAsAbsent(z.string()),
  version: z.number(),
});

/** Whether `value` names one version of a PMC article, the only form a lookup takes. */
export function isPmcVersionId(value: string): boolean {
  return VERSION_ID_RE.test(value);
}

/** Reads PMC's open-data bucket. */
export class PmcFilesService {
  /**
   * The files PMC lists for the article version `versionId`, which must pass
   * {@link isPmcVersionId}. `undefined` when the bucket holds nothing for that version
   * (HTTP 404); one it holds without files, such as an author manuscript, comes back
   * with no `pdf` and an empty `media`.
   *
   * Takes at most 5 seconds, or the time `deadline` has left when that is less, one
   * retry of a transient failure included. A caller's abort passes through unchanged.
   * Every other failure throws one of these as `data.reason`:
   *
   * - `pmc_files_unreachable` (`ServiceUnavailable`, with `status` when there was one):
   *   no answer in 5 seconds, a network failure, or any status other than 200 and 404.
   *   A 403 is one of these: the bucket allows listing, so it answers 404 for a missing
   *   file, and a refusal says nothing about the article.
   * - `pmc_files_deadline_exceeded` (`Timeout`, with `deadlineMs`): `deadline` ran out
   *   first. One already spent sends nothing.
   * - `pmc_files_invalid_response` (`SerializationError`): the answer was not the JSON
   *   PMC documents, or was another version's. Not retried.
   */
  async lookup(
    versionId: string,
    options: PmcFilesCallOptions = {},
  ): Promise<PmcArticleFiles | undefined> {
    if (!isPmcVersionId(versionId)) {
      throw internalError('A PMC file lookup needs an article version ID such as PMC11711298.2.', {
        versionId,
      });
    }
    const { deadline, signal } = options;
    const bound = upstreamBound(LOOKUP_TIMEOUT_MS, deadline);
    if (bound.spent && !signal?.aborted) throw deadlineExceeded(bound.deadlineMs, versionId);
    /** Which clock the retry loop runs on, fixed as it is armed: no elapsed time is compared later. */
    const callDeadlineBinds = bound.remainingMs < LOOKUP_TIMEOUT_MS;

    const context = requestContextService.createRequestContext({
      operation: 'PmcFilesLookup',
      additionalContext: { versionId },
    });
    let loopSignal: AbortSignal | undefined;
    try {
      return await withRetry(
        (attempt) => {
          loopSignal = attempt.signal;
          return readArticleFiles(versionId, context, attempt.signal);
        },
        {
          maxRetries: 1,
          baseDelayMs: 250,
          deadlineMs: bound.remainingMs,
          operation: 'PMC open-data file list',
          context,
          ...(signal && { signal }),
        },
      );
    } catch (error: unknown) {
      if (signal?.aborted) throw error;
      // The caller is ruled out, so the loop's signal has aborted only if its clock fired.
      if (loopSignal?.aborted && callDeadlineBinds) {
        throw deadlineExceeded(bound.deadlineMs, versionId, error);
      }
      throw toLookupFailure(error, versionId);
    }
  }

  /**
   * Streams the PDF `file` through `write` one chunk at a time and returns its size in
   * bytes, once the whole body has proved to be the PDF PMC lists: `%PDF-` within its
   * first 1,024 bytes, and the MD5 of the listing. `write` has by then received bytes
   * that may prove wrong, so keep them aside until this resolves.
   *
   * One attempt, for as long as `deadline` leaves and with no size limit of its own. A
   * caller's abort and an error of `write` pass through unchanged. Every other failure
   * throws one of these as `data.reason`, none of which says the article has no PDF:
   *
   * - `pmc_files_unreachable` (`ServiceUnavailable`, with `status` when there was one):
   *   a dropped connection or any status but 200, a 404 for the listed file included.
   * - `pmc_files_deadline_exceeded` (`Timeout`, with `deadlineMs`, `receivedBytes`, and
   *   `totalBytes` when the bucket gave it): `deadline` ran out first.
   * - `invalid_pdf` (`SerializationError`): the body is not that PDF.
   */
  async download(
    file: PmcFile,
    write: (chunk: Uint8Array) => Promise<void>,
    options: PmcFilesCallOptions & { readonly deadline: CallDeadline },
  ): Promise<number> {
    const { deadline, signal } = options;
    const bound = upstreamBound(Number.POSITIVE_INFINITY, deadline);
    let receivedBytes = 0;
    let totalBytes: number | undefined;
    const fail = (error?: unknown): unknown => {
      if (signal?.aborted) return error ?? signal.reason;
      if (error !== undefined && !isFetchTimeout(error)) {
        return downloadBroke(file, receivedBytes, error);
      }
      return downloadCut(file, bound.deadlineMs, receivedBytes, totalBytes, error);
    };
    if (bound.spent) throw fail();

    const response = await fetchWithTimeout(
      file.url,
      bound.remainingMs,
      requestContextService.createRequestContext({
        operation: 'PmcFilesDownload',
        additionalContext: { file: file.name },
      }),
      { headers: { 'User-Agent': USER_AGENT }, ...(signal && { signal }) },
    ).catch((error: unknown) => {
      throw fail(error);
    });
    totalBytes = Number(response.headers.get('content-length')) || undefined;

    const hash = createHash('md5');
    let head: Buffer | undefined = Buffer.alloc(0);
    const reader = response.body?.getReader();
    try {
      while (reader) {
        const { done, value } = await reader.read().catch((error: unknown) => {
          throw fail(error);
        });
        if (done) break;
        receivedBytes += value.byteLength;
        if (head) {
          head = Buffer.concat([head, value]).subarray(0, PDF_HEADER_WINDOW_BYTES);
          if (head.includes(PDF_HEADER)) head = undefined;
          else if (head.length === PDF_HEADER_WINDOW_BYTES) throw notAPdf(file);
        }
        hash.update(value);
        await write(value);
      }
    } finally {
      // Lets go of the connection when the body was abandoned; a finished one ignores it.
      await reader?.cancel().catch(() => undefined);
    }
    if (head) throw notAPdf(file);
    if (hash.digest('hex') !== file.md5) {
      throw serializationError(
        `The ${receivedBytes} bytes PMC's open-data bucket sent for ${file.name} do not match the checksum PMC lists for it.`,
        { reason: 'invalid_pdf' },
      );
    }
    return receivedBytes;
  }
}

/**
 * One request for the JSON of `versionId`, read into {@link PmcArticleFiles}. The
 * bucket serves every object as `binary/octet-stream`, this JSON included, so the
 * declared type is never read.
 */
async function readArticleFiles(
  versionId: string,
  context: RequestContext,
  signal: AbortSignal,
): Promise<PmcArticleFiles | undefined> {
  let response: Response;
  try {
    response = await fetchWithTimeout(
      `${BUCKET_ORIGIN}/${versionId}/${versionId}.json`,
      LOOKUP_TIMEOUT_MS,
      context,
      { headers: { 'User-Agent': USER_AGENT }, expectedStatuses: [404], signal },
    );
  } catch (error: unknown) {
    if (error instanceof McpError && error.code === JsonRpcErrorCode.NotFound) return;
    throw error;
  }
  const text = await readBody(response.text());

  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch (error: unknown) {
    throw invalidResponse('a body that is not JSON', versionId, error);
  }
  const parsed = ArticleJsonSchema.safeParse(body);
  if (!parsed.success) {
    throw invalidResponse('JSON of an unexpected shape', versionId, parsed.error);
  }
  if (`${parsed.data.pmcid}.${parsed.data.version}` !== versionId) {
    throw invalidResponse('the file list of another article version', versionId);
  }
  return toArticleFiles(parsed.data, versionId);
}

/**
 * The JSON's listing as {@link PmcArticleFiles}. A listed address in another form than
 * {@link toPmcFile} reads fails the whole answer as invalid: leaving the file out would
 * say PMC does not have it.
 */
function toArticleFiles(
  json: z.infer<typeof ArticleJsonSchema>,
  versionId: string,
): PmcArticleFiles {
  const read = (address: string): PmcFile => {
    const file = toPmcFile(address, versionId);
    if (!file) throw invalidResponse('a file address in an unknown form', versionId);
    return file;
  };
  const pdf = json.pdf_url ? read(json.pdf_url) : undefined;
  const media = (json.media_urls ?? []).map(read);
  return {
    versionId,
    isRetracted: json.is_retracted === true,
    media: new Map(media.map((file) => [file.name, file])),
    ...(json.license_code && { licenseCode: json.license_code }),
    ...(json.title && { title: json.title }),
    ...(pdf && { pdf }),
  };
}

/**
 * The file an `s3://` address names: `s3://pmc-oa-opendata/<versionId>/<name>?md5=<hex>`.
 * Matched as raw text and never through `URL`: the name is not encoded, so a `#`, `?`,
 * or `%` in it would be misread. `undefined` for an address in any other form.
 */
function toPmcFile(address: string, versionId: string): PmcFile | undefined {
  const folder = `${BUCKET_S3_ROOT}${versionId}/`;
  if (!address.startsWith(folder)) return;
  const [, name, md5] = LISTED_FILE_RE.exec(address.slice(folder.length)) ?? [];
  if (!name || !md5) return;
  return { md5, name, url: `${BUCKET_ORIGIN}/${versionId}/${encodeURIComponent(name)}` };
}

/** The expiry of the tool call's deadline, `deadlineMs` long, during a request about `versionId`. */
function deadlineExceeded(deadlineMs: number, versionId: string, cause?: unknown): McpError {
  return timeout(
    `The call's ${deadlineMs}ms deadline ran out before PMC's open-data bucket answered for ${versionId}.`,
    { reason: 'pmc_files_deadline_exceeded', deadlineMs, versionId },
    cause === undefined ? undefined : { cause },
  );
}

/** An answer about `versionId` that was `what` instead of the JSON PMC documents. */
function invalidResponse(what: string, versionId: string, cause?: unknown): McpError {
  return serializationError(
    `PMC's open-data bucket answered for ${versionId} with ${what}.`,
    { reason: 'pmc_files_invalid_response', versionId },
    cause === undefined ? undefined : { cause },
  );
}

/**
 * What a failed lookup throws once neither the caller nor the call's deadline ended it:
 * an unreadable answer as it is, anything else as `pmc_files_unreachable`. The loop
 * reports a retry that would not fit the time left as its own expiry, with the last
 * attempt's error as the cause, so that error is the one read.
 */
function toLookupFailure(error: unknown, versionId: string): unknown {
  const last =
    error instanceof McpError && error.data?.reason === 'retry_deadline_exceeded'
      ? (error.cause ?? error)
      : error;
  const data = last instanceof McpError ? last.data : undefined;
  if (data?.reason === 'pmc_files_invalid_response') return last;
  const status = typeof data?.status === 'number' ? data.status : undefined;
  return serviceUnavailable(
    status === undefined
      ? `PMC's open-data bucket could not be reached for ${versionId}.`
      : `PMC's open-data bucket answered HTTP ${status} for ${versionId}.`,
    { reason: 'pmc_files_unreachable', versionId, ...(status !== undefined && { status }) },
    { cause: last },
  );
}

/** Whether `fetchWithTimeout` ended the request on its own timer, not on an HTTP 504 or 408. */
function isFetchTimeout(error: unknown): boolean {
  return error instanceof McpError && error.data?.errorSource === 'FetchTimeout';
}

/** A download the call's deadline, `deadlineMs` long, ended or left no time to start. */
function downloadCut(
  file: PmcFile,
  deadlineMs: number,
  receivedBytes: number,
  totalBytes: number | undefined,
  cause?: unknown,
): McpError {
  const progress =
    totalBytes === undefined ? `${receivedBytes} bytes` : `${receivedBytes} of ${totalBytes} bytes`;
  return timeout(
    `The call's ${deadlineMs}ms deadline ran out before ${file.name} had finished downloading from PMC's open-data bucket: ${progress} had arrived.`,
    {
      reason: 'pmc_files_deadline_exceeded',
      deadlineMs,
      receivedBytes,
      ...(totalBytes !== undefined && { totalBytes }),
    },
    cause === undefined ? undefined : { cause },
  );
}

/** A download the bucket refused, or whose connection failed after `receivedBytes`. */
function downloadBroke(file: PmcFile, receivedBytes: number, error: unknown): McpError {
  const status =
    error instanceof McpError && typeof error.data?.status === 'number'
      ? error.data.status
      : undefined;
  return serviceUnavailable(
    status === undefined
      ? `The connection to PMC's open-data bucket failed after ${receivedBytes} bytes of ${file.name}.`
      : `PMC's open-data bucket answered HTTP ${status} for ${file.name}, a file PMC lists.`,
    { reason: 'pmc_files_unreachable', ...(status !== undefined && { status }) },
    { cause: error },
  );
}

/** A body that does not open as a PDF, such as a web page served in its place. */
function notAPdf(file: PmcFile): McpError {
  return serializationError(
    `PMC's open-data bucket sent something other than a PDF for ${file.name}.`,
    { reason: 'invalid_pdf' },
  );
}

const service = new PmcFilesService();

/** The bucket's service. It holds no configuration, so there is nothing to initialize. */
export function getPmcFilesService(): PmcFilesService {
  return service;
}
