/**
 * @fileoverview Tests for `pubmed_save_article`, run through the framework's argument
 * path into a real folder. The PMC ID Converter is stubbed with records it sent live;
 * the open-data bucket is a stubbed `fetch`, so the lookup, the download, and its checks
 * are the real ones. Every failure is checked against the folder's listing, hidden files
 * included, and against the text a client that reads only `content[]` gets.
 * @module tests/mcp-server/tools/definitions/save-article.tool.test
 */

import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ContentBlock } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { NCBI_SERVICE_ERRORS } from '@/services/error-contracts.js';

import { readCommonMark, textBlocks } from '../../../_helpers.js';
import {
  bucketJson,
  errorResponse,
  objectResponse,
  stubBucketFetch,
} from '../../../services/pmc-files/_bucket-fixtures.js';

const settings = vi.hoisted(() => ({ saveDir: undefined as string | undefined }));
vi.mock('@/config/server-config.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/config/server-config.js')>();
  return {
    ...real,
    getServerConfig: () => ({ ...real.getServerConfig(), saveDir: settings.saveDir }),
  };
});

const mockIdConvert = vi.fn();
vi.mock('@/services/ncbi/ncbi-service.js', () => ({
  getNcbiService: () => ({ idConvert: mockIdConvert }),
}));

const { saveArticleTool } = await import('@/mcp-server/tools/definitions/save-article.tool.js');

const BUCKET = 'https://pmc-oa-opendata.s3.amazonaws.com';

/** Converter records as `NcbiService.idConvert` returns them, from live `versions=yes` answers. */
const OATS = {
  doi: '10.1002/tpg2.20549',
  pmcid: 'PMC11711298',
  pmid: '39780036',
  versions: [
    { pmcid: 'PMC11711298.1', current: false },
    { pmcid: 'PMC11711298.2', current: true },
  ],
  'requested-id': 'PMC11711298',
};
/** Its `.2` is the superseded ahead-of-print copy. */
const MYOPATHY = {
  doi: '10.1177/22143602251339569',
  pmcid: 'PMC13142837',
  pmid: '40397026',
  versions: [
    { pmcid: 'PMC13142837.1', current: true },
    { pmcid: 'PMC13142837.2', current: false },
  ],
  'requested-id': 'PMC13142837',
};
const EMBARGOED = {
  doi: '10.1039/d6md00961a',
  live: false,
  pmcid: 'PMC13897885',
  pmid: '43236606',
  'release-date': '2027-12-15',
  versions: [{ pmcid: 'PMC13897885.1', current: false, 'release-date': '2027-12-15', live: false }],
  'requested-id': '43236606',
};
const NOT_IN_PMC = {
  pmid: '13054692',
  'requested-id': '13054692',
  status: 'error',
  errmsg: 'Identifier not found in PMC',
};

const PDF = `%PDF-1.7\n${'oats '.repeat(3_000)}%%EOF`;
const OATS_PDF_URL = `${BUCKET}/PMC11711298.2/PMC11711298.2.pdf`;
const OATS_PAGE = 'https://pmc.ncbi.nlm.nih.gov/articles/PMC11711298/';

/** The oat article's captured listing, its PDF's checksum set to that of `PDF`. */
const listing = (fields: Record<string, unknown> = {}) =>
  JSON.stringify({
    ...(JSON.parse(bucketJson('PMC11711298.2')) as object),
    pdf_url: `s3://pmc-oa-opendata/PMC11711298.2/PMC11711298.2.pdf?md5=${createHash('md5').update(PDF).digest('hex')}`,
    ...fields,
  });

type Answer = () => Response | Promise<Response>;

/** A bucket that answers for the listing and the PDF; returns the paths asked for. */
function bucket({
  list = () => objectResponse(listing()),
  pdf = () => objectResponse(PDF),
}: {
  list?: Answer;
  pdf?: (init: RequestInit | undefined) => Response | Promise<Response>;
} = {}): string[] {
  const asked: string[] = [];
  stubBucketFetch((url, init) => {
    asked.push(url.pathname);
    return url.pathname.endsWith('.json') ? list() : pdf(init);
  });
  return asked;
}

let folder: string;

/** Every entry of the folder, hidden ones included. */
const entries = () => readdirSync(folder).sort();

interface Failure {
  code: number;
  data: Record<string, unknown> & { reason?: string; recovery?: { hint: string } };
  message: string;
}

/** One call through the framework's argument path, both surfaces read. */
async function save(args: Record<string, unknown>) {
  const result = await runToolContract(saveArticleTool, args as never);
  const text = textBlocks(result.content as ContentBlock[])
    .map((block) => block.text)
    .join('\n');
  const structured = result.structuredContent as Record<string, unknown> & { error?: Failure };
  return { isError: result.isError === true, structured, error: structured?.error, text };
}

/** A call that must fail with `reason`, leaving the folder as it was. */
async function failing(args: Record<string, unknown>, reason: string) {
  const before = entries();
  const { isError, error, text } = await save(args);
  expect(isError).toBe(true);
  expect(error?.data.reason).toBe(reason);
  expect(entries()).toEqual(before);
  return { error: error as Failure, text, read: readCommonMark(text) };
}

beforeEach(() => {
  folder = realpathSync(mkdtempSync(join(tmpdir(), 'pubmed-save-tool-')));
  settings.saveDir = folder;
  mockIdConvert.mockReset().mockResolvedValue([OATS]);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  rmSync(folder, { recursive: true, force: true });
});

describe('a saved article', () => {
  it('returns every field on both surfaces, and the file holds the bytes', async () => {
    const asked = bucket();
    const { isError, structured, text } = await save({ pmcid: 'PMC11711298' });

    expect(isError).toBe(false);
    const path = join(folder, 'PMC11711298.2.pdf');
    const title =
      'Integration of machine learning and genome‐wide association study to explore the genomic prediction accuracy of agronomic trait in oats (Avena sativa L.)';
    expect(structured).toEqual({
      path,
      filename: 'PMC11711298.2.pdf',
      sizeBytes: PDF.length,
      pmcid: 'PMC11711298',
      title,
      pdfUrl: OATS_PDF_URL,
      license: 'CC BY',
    });
    expect(readCommonMark(text)).toBe(
      [
        `⟨strong⟩Saved:⟨/strong⟩ ⟨code_inline:${path}⟩`,
        `⟨strong⟩File:⟨/strong⟩ ⟨code_inline:PMC11711298.2.pdf⟩, ${PDF.length} bytes`,
        `⟨strong⟩Title:⟨/strong⟩ ${title}`,
        '⟨strong⟩PMCID:⟨/strong⟩ PMC11711298',
        '⟨strong⟩License:⟨/strong⟩ CC BY',
        `⟨strong⟩PDF source:⟨/strong⟩ ⟨a href=${OATS_PDF_URL}⟩${OATS_PDF_URL}⟨/a⟩`,
      ].join('\n'),
    );
    expect(readFileSync(path, 'utf8')).toBe(PDF);
    expect(entries()).toEqual(['PMC11711298.2.pdf']);
    expect(asked).toEqual([
      '/PMC11711298.2/PMC11711298.2.json',
      '/PMC11711298.2/PMC11711298.2.pdf',
    ]);
  });

  it('opens with a retraction, and leaves out a title and license PMC does not give', async () => {
    bucket({
      list: () => objectResponse(listing({ is_retracted: true, license_code: null, title: null })),
    });
    const { structured, text } = await save({ pmcid: 'PMC11711298' });

    expect(structured.retracted).toBe(true);
    expect(structured).not.toHaveProperty('title');
    expect(structured).not.toHaveProperty('license');
    expect(readCommonMark(text)).toMatch(
      /^⟨strong⟩Retracted:⟨\/strong⟩ PMC marks this article as retracted\.\n\n⟨strong⟩Saved:/,
    );
    expect(text).not.toMatch(/Title|License/);
  });

  it.each([
    [{ pmcid: 'PMC11711298' }, 'pmcid', 'PMC11711298'],
    [{ pmcid: 'pmc0011711298' }, 'pmcid', 'PMC11711298'],
    [{ pmcid: '11711298' }, 'pmcid', 'PMC11711298'],
    [{ pmcId: ' PMC11711298 ' }, 'pmcid', 'PMC11711298'],
    [{ pmid: '39780036' }, 'pmid', '39780036'],
    [{ pmid: '0039780036' }, 'pmid', '39780036'],
    [{ pmid: 39780036 }, 'pmid', '39780036'],
    [{ doi: '10.1002/tpg2.20549' }, 'doi', '10.1002/tpg2.20549'],
    [{ doi: ' https://doi.org/10.1002/tpg2.20549 ' }, 'doi', '10.1002/tpg2.20549'],
    [{ doi: 'doi: 10.1002/tpg2.20549' }, 'doi', '10.1002/tpg2.20549'],
    // What a form sends for the fields left empty.
    [{ pmcid: 'PMC11711298', pmid: '', doi: '', filename: '' }, 'pmcid', 'PMC11711298'],
    [{ pmcid: ' ', pmid: '39780036', doi: null, filename: '  ' }, 'pmid', '39780036'],
  ])('resolves %j as one ID', async (args, idType, id) => {
    bucket();
    const { isError, structured } = await save(args);
    expect(isError).toBe(false);
    expect(structured.filename).toBe('PMC11711298.2.pdf');
    expect(mockIdConvert).toHaveBeenCalledOnce();
    expect(mockIdConvert.mock.calls[0]?.slice(0, 2)).toEqual([[id], idType]);
    expect(mockIdConvert.mock.calls[0]?.[2]).toMatchObject({ versions: true });
  });

  it('takes the version PMC marks current, not the highest', async () => {
    mockIdConvert.mockResolvedValue([MYOPATHY]);
    const md5 = createHash('md5').update(PDF).digest('hex');
    const asked = bucket({
      list: () =>
        objectResponse(
          JSON.stringify({
            pmcid: 'PMC13142837',
            version: 1,
            pdf_url: `s3://pmc-oa-opendata/PMC13142837.1/PMC13142837.1.pdf?md5=${md5}`,
          }),
        ),
    });
    const { structured } = await save({ pmcid: 'PMC13142837' });
    expect(structured).toMatchObject({ filename: 'PMC13142837.1.pdf', pmcid: 'PMC13142837' });
    expect(asked[0]).toBe('/PMC13142837.1/PMC13142837.1.json');
  });

  it.each([
    ['Smith 2024 oat genomics', 'Smith 2024 oat genomics.pdf'],
    ['Smith et al.', 'Smith et al..pdf'],
    ['研究.PDF', '研究.PDF'],
    ['a_b `c` [d]', 'a_b `c` [d].pdf'],
  ])('saves under the name %j', async (filename, saved) => {
    bucket();
    const { structured, text } = await save({ pmcid: 'PMC11711298', filename });
    expect(structured).toMatchObject({ filename: saved, path: join(folder, saved) });
    expect(entries().map((name) => name.normalize('NFC'))).toEqual([saved]);
    expect(readCommonMark(text)).toContain(`⟨code_inline:${join(folder, saved)}⟩`);
  });
});

describe('arguments that are refused before any request', () => {
  const NONE_OR_MANY = 'Provide exactly one of `pmcid`, `pmid`, or `doi`.';

  it.each([
    ['no identifier', {}, NONE_OR_MANY],
    ['only blanks', { pmcid: '', pmid: ' ', doi: '', filename: 'x' }, NONE_OR_MANY],
    ['two identifiers', { pmcid: 'PMC11711298', pmid: '39780036' }, NONE_OR_MANY],
    ['three identifiers', { pmcid: 'PMC1', pmid: '1', doi: '10.1/x' }, NONE_OR_MANY],
    ['a PMC ID as a PMID', { pmid: 'PMC11711298' }, 'Pass a PMC ID as pmcid'],
    ['a DOI as a PMID', { pmid: '10.1002/tpg2.20549' }, 'a DOI as doi'],
    ['two PMC IDs in one', { pmcid: 'PMC1,PMC2' }, 'provide each PMC ID separately'],
    ['a title', { doi: 'oat genomics' }, 'DOI must start with "10."'],
  ])('refuses %s', async (_what, args, message) => {
    const asked = bucket();
    const { isError, error } = await save(args);
    expect(isError).toBe(true);
    expect(error?.message).toContain(message);
    expect(mockIdConvert).not.toHaveBeenCalled();
    expect(asked).toEqual([]);
    expect(entries()).toEqual([]);
  });

  it('refuses a filename with every problem and its fix', async () => {
    const asked = bucket();
    const { error, read } = await failing(
      { pmcid: 'PMC11711298', filename: '../CON*\u202e' },
      'invalid_filename',
    );
    expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(error.message).toBe(
      'That filename cannot be used. It holds characters some systems do not allow in a file name ( / * ): remove or replace them. It is a name in the folder set up for this server, never a path. It holds control, text-direction, or broken characters (U+202E): remove them. It holds two dots in a row: use one. It starts with a dot, which hides the file: start it with another character.',
    );
    expect(read).toContain(error.message);
    expect(mockIdConvert).not.toHaveBeenCalled();
    expect(asked).toEqual([]);
  });

  it('refuses a missing folder, naming it, and does not create it', async () => {
    const asked = bucket();
    settings.saveDir = join(folder, 'unmounted_drive', 'Papers');
    const { error, read } = await failing({ pmcid: 'PMC11711298' }, 'save_dir_unusable');
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.ConfigurationError,
      message: `Cannot save into ${settings.saveDir}: the folder does not exist.`,
      data: { path: settings.saveDir, retryable: false },
    });
    expect(read).toContain(`⟨code_inline:${settings.saveDir}⟩`);
    expect(mockIdConvert).not.toHaveBeenCalled();
    expect(asked).toEqual([]);
  });

  it('says how to turn saving on when called with no folder set', async () => {
    settings.saveDir = undefined;
    const { error } = await failing({ pmcid: 'PMC11711298' }, 'save_dir_unusable');
    expect(error.data.recovery?.hint).toBe(
      'Ask the user to set PUBMED_SAVE_DIR and restart the server.',
    );
  });

  it.each([
    ['a file', (path: string) => writeFileSync(path, 'mine')],
    ['a folder', (path: string) => mkdirSync(path)],
    ['a link', (path: string) => symlinkSync(join(folder, 'nowhere'), path)],
  ])('refuses a given name held by %s, on no request', async (kind, hold) => {
    const asked = bucket();
    const path = join(folder, 'my_paper.pdf');
    hold(path);
    const { error, read } = await failing(
      { pmcid: 'PMC11711298', filename: 'my_paper' },
      'file_exists',
    );
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.Conflict,
      message: `${path} is already ${kind}, and an existing file is never replaced. Nothing was saved.`,
      data: { path, retryable: false },
    });
    expect(read).toContain(`⟨code_inline:${path}⟩`);
    expect(mockIdConvert).not.toHaveBeenCalled();
    expect(asked).toEqual([]);
  });
});

describe('a name taken by the time it matters', () => {
  it('refuses the default name before the PDF is asked for', async () => {
    const path = join(folder, 'PMC11711298.2.pdf');
    writeFileSync(path, 'mine');
    const asked = bucket();
    const { error } = await failing({ pmid: '39780036' }, 'file_exists');
    expect(error.data.path).toBe(path);
    expect(asked).toEqual(['/PMC11711298.2/PMC11711298.2.json']);
    expect(readFileSync(path, 'utf8')).toBe('mine');
  });

  it('refuses a repeat of a call that saved, with the path it saved to', async () => {
    bucket();
    const first = await save({ pmcid: 'PMC11711298' });
    const { error } = await failing({ pmcid: 'PMC11711298' }, 'file_exists');
    expect(error.data.path).toBe(first.structured.path);
  });

  it('lets one of two concurrent calls win, whole', async () => {
    bucket();
    const outcomes = await Promise.all([
      save({ pmcid: 'PMC11711298', filename: 'oats' }),
      save({ pmid: '39780036', filename: 'oats' }),
    ]);
    expect(outcomes.map(({ isError }) => isError).sort()).toEqual([false, true]);
    expect(outcomes.find(({ isError }) => isError)?.error?.data).toMatchObject({
      reason: 'file_exists',
      path: join(folder, 'oats.pdf'),
    });
    expect(readFileSync(join(folder, 'oats.pdf'), 'utf8')).toBe(PDF);
    expect(entries()).toEqual(['oats.pdf']);
  });
});

describe('an article there is no PDF to save of', () => {
  it.each([
    ['pmid', '13054692', 'PMID 13054692'],
    ['pmcid', 'PMC99999999', 'PMC ID PMC99999999'],
    ['doi', '10.9999/no_such_doi', 'DOI 10.9999/no_such_doi'],
  ])('says PMC has no article for an unknown %s', async (idType, id, named) => {
    // An unknown PMC ID comes back with that ID as the record's own `pmcid`.
    mockIdConvert.mockResolvedValue([{ ...NOT_IN_PMC, [idType]: id }]);
    const asked = bucket();
    const { error, read } = await failing({ [idType]: id }, 'not_in_pmc');
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      message: `PMC has no article with ${named}.`,
      data: { retryable: false },
    });
    expect(read).toContain(`⟨code_inline:${id}⟩`);
    expect(error.data.recovery?.hint).toContain('pubmed_fetch_fulltext with its PMID or DOI');
    expect(asked).toEqual([]);
  });

  it('reads a record with no PMC ID and no error as not in PMC', async () => {
    mockIdConvert.mockResolvedValue([{ 'requested-id': '42', pmid: '42' }]);
    await failing({ pmid: '42' }, 'not_in_pmc');
  });

  it('gives the release date of an embargoed article, and the PMID its abstract is under', async () => {
    mockIdConvert.mockResolvedValue([EMBARGOED]);
    const asked = bucket();
    const { error, text } = await failing({ doi: '10.1039/d6md00961a' }, 'embargoed');
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      message: 'PMC holds PMC13897885 but does not release it until 2027-12-15.',
      data: {
        pmcid: 'PMC13897885',
        pmid: '43236606',
        releaseDate: '2027-12-15',
        retryable: false,
      },
    });
    expect(text).toContain('2027-12-15');
    expect(asked).toEqual([]);
  });

  it('says so when PMC gives no release date', async () => {
    const { 'release-date': _date, ...undated } = EMBARGOED;
    mockIdConvert.mockResolvedValue([undated]);
    const { error } = await failing({ pmid: '43236606' }, 'embargoed');
    expect(error.message).toBe('PMC holds PMC13897885 but has not released it, and gives no date.');
    expect(error.data).not.toHaveProperty('releaseDate');
  });

  it.each([
    // An author manuscript's listing, which leaves both out.
    [
      'its listing has none',
      () => objectResponse(listing({ pdf_url: undefined, media_urls: undefined })),
    ],
    ['the bucket holds nothing for it', () => errorResponse(404, 'NoSuchKey')],
  ])('gives the article page when %s', async (_why, list) => {
    const asked = bucket({ list });
    const { error, read } = await failing({ pmcid: 'PMC11711298' }, 'no_pdf');
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      message: `PMC lists no PDF of PMC11711298 for download, as for author manuscripts and articles outside its open-access subset. The article page is at ${OATS_PAGE}`,
      data: { pmcid: 'PMC11711298', pmcUrl: OATS_PAGE, retryable: false },
    });
    expect(read).toContain(`⟨code_inline:${OATS_PAGE}⟩`);
    expect(asked).toHaveLength(1);
  });
});

/** None of these may read as "not in PMC" or "no PDF": nobody found out. */
describe('an answer that settles nothing', () => {
  it.each([
    ['no record', [], 'gave no usable answer about PMID 39780036.'],
    [
      'an error in other words',
      [{ 'requested-id': '39780036', status: 'error', errmsg: 'Backend busy' }],
      'gave no usable answer about PMID 39780036: Backend busy.',
    ],
    [
      'an error with no words',
      [{ 'requested-id': '39780036', status: 'error' }],
      'gave no usable answer about PMID 39780036.',
    ],
    [
      'no version marked current',
      [{ ...OATS, versions: [{ pmcid: 'PMC11711298.1', current: false }] }],
      'did not say which version of PMC11711298 is current.',
    ],
    ['no versions', [{ ...OATS, versions: undefined }], 'did not say which version'],
    [
      'a version ID that is not one',
      [{ ...OATS, versions: [{ pmcid: '../PMC11711298', current: true }] }],
      'did not say which version',
    ],
  ])('fails %s as an unreadable answer', async (_what, records, message) => {
    mockIdConvert.mockResolvedValue(records);
    const asked = bucket();
    const { error } = await failing({ pmid: '39780036' }, 'ncbi_invalid_response');
    expect(error.code).toBe(JsonRpcErrorCode.SerializationError);
    expect(error.message).toContain(message);
    expect(error.data.retryable).toBe(true);
    expect(asked).toEqual([]);
  });

  it.each([
    ['a refused listing', () => errorResponse(403, 'AccessDenied'), 'pmc_files_unreachable'],
    ['an unreadable listing', () => objectResponse('<html>'), 'pmc_files_invalid_response'],
    // Neither says PMC has no PDF of this article. (#391)
    ['JSON that names no article', () => objectResponse('{}'), 'pmc_files_invalid_response'],
    [
      'the listing of an article without files',
      () => objectResponse(bucketJson('PMC6910084.1')),
      'pmc_files_invalid_response',
    ],
  ])('gives the article page after %s', async (_what, list, reason) => {
    bucket({ list });
    const { error, read } = await failing({ pmcid: 'PMC11711298' }, reason);
    expect(error.data).toMatchObject({ pmcUrl: OATS_PAGE, retryable: true });
    expect(error.data).not.toHaveProperty('pdfUrl');
    expect(error.message).toMatch(
      /Nothing was saved\. The article page is at https:\/\/pmc\.ncbi\.nlm\.nih\.gov\/articles\/PMC11711298\/$/,
    );
    expect(read).toContain(`⟨code_inline:${OATS_PAGE}⟩`);
  });
});

describe('a download that does not give the PDF', () => {
  it.each([
    [
      'a web page in its place',
      () => objectResponse(`<html><title>Preparing to download ...</title>${' '.repeat(2_000)}`),
      'invalid_pdf',
      'something other than a PDF',
    ],
    ['a body cut short', () => objectResponse(PDF.slice(0, 9_000)), 'invalid_pdf', 'checksum'],
    ['other bytes', () => objectResponse(`${PDF} `), 'invalid_pdf', 'checksum'],
    ['a 404', () => errorResponse(404, 'NoSuchKey'), 'pmc_files_unreachable', 'HTTP 404'],
    ['a 503', () => errorResponse(503, 'SlowDown'), 'pmc_files_unreachable', 'HTTP 503'],
  ])('leaves no file after %s, and gives the link', async (_what, pdf, reason, message) => {
    writeFileSync(join(folder, 'other.pdf'), 'mine');
    bucket({ pdf });
    const { error, read } = await failing({ pmcid: 'PMC11711298', filename: 'oats' }, reason);
    expect(error.message).toContain(message);
    expect(error.message).toContain(`Nothing was saved. PMC lists the PDF at ${OATS_PDF_URL}`);
    expect(error.data).toMatchObject({ pdfUrl: OATS_PDF_URL, retryable: true });
    expect(error.data.recovery?.hint).toContain('error.data.pdfUrl');
    expect(read).toContain(`⟨code_inline:${OATS_PDF_URL}⟩`);
  });

  /** The first 3,000 bytes of the PDF and nothing more until the request is aborted. */
  const stalled = (init: RequestInit | undefined): Response =>
    new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(PDF.slice(0, 3_000)));
          init?.signal?.addEventListener('abort', () => controller.error(init.signal?.reason), {
            once: true,
          });
        },
      }),
      { status: 200, headers: { 'content-length': String(PDF.length) } },
    );

  /** Resolves once the first bytes are in the temporary file. */
  const firstBytesWritten = () =>
    vi.waitFor(() => {
      const [part] = entries().filter((name) => name.startsWith('.'));
      expect(part && statSync(join(folder, part)).size).toBe(3_000);
    });

  it('tells a slow line from a missing PDF: how far it got, and where the PDF is', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    bucket({ pdf: stalled });
    const call = save({ pmcid: 'PMC11711298' });
    await firstBytesWritten();
    await vi.advanceTimersByTimeAsync(50_000);
    const { error, text } = await call;

    expect(error).toMatchObject({
      code: JsonRpcErrorCode.Timeout,
      message: `The call's 50000ms deadline ran out before PMC11711298.2.pdf had finished downloading from PMC's open-data bucket: 3000 of ${PDF.length} bytes had arrived. Nothing was saved. PMC lists the PDF at ${OATS_PDF_URL}`,
      data: {
        reason: 'pmc_files_deadline_exceeded',
        deadlineMs: 50_000,
        receivedBytes: 3_000,
        totalBytes: PDF.length,
        pdfUrl: OATS_PDF_URL,
        retryable: true,
      },
    });
    expect(text).not.toMatch(/no PDF of/);
    expect(entries()).toEqual([]);
  });

  it('leaves no file when the caller cancels mid-download', async () => {
    const caller = new AbortController();
    bucket({ pdf: stalled });
    const call = saveArticleTool.handler(
      saveArticleTool.input.parse({ pmcid: 'PMC11711298' }),
      createMockContext({ errors: saveArticleTool.errors, signal: caller.signal }),
    );
    const settled = expect(call).rejects.toMatchObject({
      code: JsonRpcErrorCode.RequestCancelled,
    });
    await firstBytesWritten();
    caller.abort(new DOMException('The user cancelled.', 'AbortError'));
    await settled;
    expect(entries()).toEqual([]);
  });

  it('blames the folder, not the bucket, when it goes away mid-download', async () => {
    bucket({
      pdf: () => {
        rmSync(folder, { recursive: true });
        return objectResponse(PDF);
      },
    });
    const { error } = await save({ pmcid: 'PMC11711298' });
    expect(error).toMatchObject({
      message: `Cannot save into ${folder}: the folder does not exist.`,
      data: { reason: 'save_dir_unusable', path: folder },
    });
    expect(error?.data).not.toHaveProperty('pdfUrl');
    expect(existsSync(folder)).toBe(false);
  });
});

describe('the call’s deadline', () => {
  it('gives the converter half of it, so a hung converter leaves time to download', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.UTC(2026, 0, 1));
    bucket();
    await save({ pmcid: 'PMC11711298' });
    expect(mockIdConvert.mock.calls[0]?.[2]).toMatchObject({
      deadline: { expiresAt: Date.UTC(2026, 0, 1) + 25_000, totalMs: 25_000 },
    });
  });
});

describe('the declared contract', () => {
  const recoveryOf = (reason: string) =>
    saveArticleTool.errors?.find((entry) => entry.reason === reason)?.recovery ?? '';

  it('declares a tool that writes, destroys nothing, and is safe to repeat', () => {
    expect(saveArticleTool.annotations).toEqual({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    });
  });

  it('declares every reason once', () => {
    const reasons = saveArticleTool.errors?.map((entry) => entry.reason) ?? [];
    expect([...reasons].sort()).toEqual(
      [
        'embargoed',
        'file_exists',
        'invalid_filename',
        'invalid_pdf',
        'ncbi_deadline_exceeded',
        'ncbi_invalid_response',
        'ncbi_rate_limited',
        'ncbi_timed_out',
        'ncbi_unreachable',
        'no_pdf',
        'not_in_pmc',
        'pmc_files_deadline_exceeded',
        'pmc_files_invalid_response',
        'pmc_files_unreachable',
        'queue_full',
        'save_dir_unusable',
      ].sort(),
    );
  });

  /**
   * The shared NCBI texts were written for the tools that read in batches through
   * E-utilities. This one converts one ID, through a service no API key speeds up.
   */
  it.each(
    NCBI_SERVICE_ERRORS.filter(({ reason }) => reason !== 'ncbi_resource_not_found').map(
      ({ reason, code }) => [reason, code] as const,
    ),
  )('passes %s on with a recovery that fits one article', async (reason, code) => {
    mockIdConvert.mockRejectedValue(new McpError(code, 'NCBI said no.', { reason }));
    const asked = bucket();
    const { error } = await failing({ pmcid: 'PMC11711298' }, reason);
    expect(error.code).toBe(code);
    expect(error.data.recovery?.hint).toBe(recoveryOf(reason));
    expect(error.data.recovery?.hint).not.toMatch(/batch|split|API_KEY|E-utilities/i);
    expect(asked).toEqual([]);
  });

  it('sends the caller only to tools every deployment lists', () => {
    const named = (saveArticleTool.errors ?? []).flatMap(
      ({ recovery }) => recovery.match(/pubmed_\w+/g) ?? [],
    );
    expect(new Set(named)).toEqual(new Set(['pubmed_fetch_fulltext', 'pubmed_fetch_articles']));
  });
});
