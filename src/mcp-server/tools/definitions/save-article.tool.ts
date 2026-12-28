/**
 * @fileoverview Saves one article's PDF from PubMed Central into the folder the operator
 * chose with `PUBMED_SAVE_DIR`. The PMC ID Converter resolves the identifier to the
 * version PMC marks current, and PMC's open-data bucket lists that version's PDF with
 * its MD5; the file takes its name only once the bytes match. The one tool here that
 * writes to disk: `src/index.ts` offers it over stdio with a folder set, and nowhere else.
 * @module src/mcp-server/tools/definitions/save-article.tool
 */

import { join } from 'node:path';

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError, serializationError } from '@cyanheads/mcp-ts-core/errors';
import { getServerConfig } from '@/config/server-config.js';
import { shareDeadline, startCallDeadline } from '@/services/call-deadline.js';
import { normalizeDoi } from '@/services/doi.js';
import { NCBI_SERVICE_ERRORS, PMC_FILES_SERVICE_ERRORS } from '@/services/error-contracts.js';
import { getNcbiService } from '@/services/ncbi/ncbi-service.js';
import { pmcArticleUrl } from '@/services/ncbi/pmc-article-url.js';
import { NOT_IN_PMC_ERRMSG } from '@/services/ncbi/types.js';
import { getPmcFilesService, isPmcVersionId } from '@/services/pmc-files/pmc-files-service.js';
import { assertFolderUsable, assertNameFree, saveNewFile } from '@/services/save-file.js';
import { conceptMeta, EDAM_DATA_RETRIEVAL, SCHEMA_SCHOLARLY_ARTICLE } from './_concepts.js';
import { readSaveFilename } from './_save-filename.js';
import {
  doiStringSchema,
  normalizePmcid,
  normalizePmid,
  pmcidStringSchema,
  pmidInputSchema,
} from './_schemas.js';
import { escapeMarkdownInParagraph, markdownAutolink, markdownCodeSpan } from './_text.js';

/**
 * An identifier as a form client may send it: a blank reads as unset and surrounding
 * whitespace is dropped. The framework makes both repairs only on a read-only tool.
 */
const trimmedOrUnset = (value: unknown): unknown =>
  typeof value === 'string' ? value.trim() || undefined : value;

/**
 * Recovery text for the NCBI failures whose shared text fits another tool: this one
 * converts a single ID, so it has no batch to split, and the ID Converter is not an
 * E-utility, so an API key does not raise its limit.
 */
const CONVERTER_RECOVERIES: ReadonlyMap<string, string> = new Map([
  [
    'ncbi_rate_limited',
    "Wait the number of seconds in `retryAfter` when present, otherwise a few seconds, then retry; NCBI is throttling this server's requests.",
  ],
  [
    'ncbi_deadline_exceeded',
    'Retry after a brief delay; the PMC ID Converter did not answer in time and may be under temporary load.',
  ],
  [
    'ncbi_timed_out',
    'Retry after a brief delay; the PMC ID Converter did not answer in time and may be under temporary load.',
  ],
]);

/** The failures that leave the user a link to follow, which their declared recovery names. */
const LINKED_REASONS: ReadonlySet<unknown> = new Set([
  ...PMC_FILES_SERVICE_ERRORS.map((entry) => entry.reason),
  'invalid_pdf',
]);

/**
 * Runs a request to PMC's open-data bucket. A failure of the bucket gains `link`, the
 * address that still gets the user the article; every other rejection passes unchanged.
 */
async function withLink<T>(
  link: { pdfUrl: string } | { pmcUrl: string },
  request: Promise<T>,
): Promise<T> {
  try {
    return await request;
  } catch (error: unknown) {
    if (!(error instanceof McpError) || !LINKED_REASONS.has(error.data?.reason)) throw error;
    const [where, url] =
      'pdfUrl' in link
        ? ['PMC lists the PDF at', link.pdfUrl]
        : ['The article page is at', link.pmcUrl];
    throw new McpError(
      error.code,
      `${error.message} Nothing was saved. ${where} ${url}`,
      { ...error.data, ...link },
      { cause: error, literals: [url] },
    );
  }
}

export const saveArticleTool = tool('pubmed_save_article', {
  description:
    "Save one article's PDF from PubMed Central as a file in the folder set up for this server, and return its path. Use it when the user wants to keep the file; to read or quote an article use pubmed_fetch_fulltext, which saves nothing. An existing file is never replaced.",
  // Idempotent: a repeat is refused with the path of the file already there.
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
  _meta: conceptMeta([SCHEMA_SCHOLARLY_ARTICLE, EDAM_DATA_RETRIEVAL]),
  sourceUrl:
    'https://github.com/cyanheads/pubmed-mcp-server/blob/main/src/mcp-server/tools/definitions/save-article.tool.ts',

  errors: [
    {
      reason: 'invalid_filename',
      code: JsonRpcErrorCode.ValidationError,
      when: '`filename` is a path, or a name that would not work on every system; the message lists each problem and its fix. Nothing was requested or saved.',
      recovery:
        'Send `filename` again with the changes the message lists, or omit it to name the file by its PMC ID.',
      retryable: false,
      severity: 'notice',
    },
    {
      reason: 'save_dir_unusable',
      code: JsonRpcErrorCode.ConfigurationError,
      when: 'The folder set up for saved articles is missing, is not a folder, cannot be written to, or is on a full volume. It is never created.',
      recovery:
        "Ask the user to create or fix the folder at `error.data.path`, which needs no restart, or to point this server's save folder setting (`PUBMED_SAVE_DIR`) at another one and restart it.",
      retryable: false,
      thrownBy: 'service',
    },
    {
      reason: 'file_exists',
      code: JsonRpcErrorCode.Conflict,
      when: 'The name is taken in the folder, by a file, a folder, or a link. `path` says where.',
      recovery:
        'Use the file at `error.data.path` if it is this article; otherwise pass another `filename`.',
      retryable: false,
      severity: 'notice',
      thrownBy: 'service',
    },
    {
      reason: 'not_in_pmc',
      code: JsonRpcErrorCode.NotFound,
      when: 'PMC holds no article for the identifier: it is mistyped, or the article is outside PMC.',
      recovery:
        'Check the identifier for a typo. For an article outside PMC, call pubmed_fetch_fulltext with its PMID or DOI: it may find an open copy and return its `sourceUrl`.',
      retryable: false,
      severity: 'notice',
    },
    {
      reason: 'embargoed',
      code: JsonRpcErrorCode.NotFound,
      when: 'PMC has the article but has not released it yet. `releaseDate` is the day it will.',
      recovery:
        'Try again after `error.data.releaseDate`; until then pubmed_fetch_articles returns the abstract for `error.data.pmid`.',
      retryable: false,
      severity: 'notice',
    },
    {
      reason: 'no_pdf',
      code: JsonRpcErrorCode.NotFound,
      when: 'PMC has the article and lists no PDF of it for download, as for author manuscripts and articles outside its open-access subset.',
      recovery:
        'Give the user `error.data.pmcUrl`, where the article can be opened in a browser; pubmed_fetch_fulltext may return its text.',
      retryable: false,
      severity: 'notice',
    },
    {
      reason: 'invalid_pdf',
      code: JsonRpcErrorCode.SerializationError,
      when: 'What arrived is not the PDF PMC lists: it does not open as a PDF, or its checksum differs. It was discarded.',
      recovery:
        'Retry once; if it fails again, give the user `error.data.pdfUrl`, a direct download link.',
      retryable: true,
      thrownBy: 'service',
    },
    ...PMC_FILES_SERVICE_ERRORS,
    // The converter reports an unknown ID in its answer, never as this reason.
    ...NCBI_SERVICE_ERRORS.filter((entry) => entry.reason !== 'ncbi_resource_not_found').map(
      (entry) => ({
        ...entry,
        recovery: CONVERTER_RECOVERIES.get(entry.reason) ?? entry.recovery,
      }),
    ),
  ],

  input: z
    .object({
      pmcid: z
        .preprocess(trimmedOrUnset, pmcidStringSchema.optional())
        .describe(
          'PMC ID of the article, e.g. "PMC11711298". Provide exactly one of `pmcid`, `pmid`, or `doi`.',
        ),
      pmid: z
        .preprocess(
          trimmedOrUnset,
          pmidInputSchema('Pass a PMC ID as pmcid and a DOI as doi.').optional(),
        )
        .describe('PubMed ID of the article, e.g. "39780036". It must be in PMC.'),
      doi: z
        .preprocess((value) => {
          const doi = trimmedOrUnset(value);
          return typeof doi === 'string' ? normalizeDoi(doi) : doi;
        }, doiStringSchema.optional())
        .describe('DOI of the article, e.g. "10.1002/tpg2.20549". It must be in PMC.'),
      filename: z
        .string()
        .optional()
        .describe(
          'Name for the file, e.g. "Smith 2024 oat genomics". A name only, not a path; `.pdf` is added when missing. Omit to use the PMC ID with its version, e.g. PMC11711298.2.pdf.',
        ),
    })
    .superRefine((input, refinement) => {
      const given = [input.pmcid, input.pmid, input.doi].filter((id) => id !== undefined);
      if (given.length !== 1) {
        refinement.addIssue({
          code: 'custom',
          message: 'Provide exactly one of `pmcid`, `pmid`, or `doi`.',
        });
      }
    }),

  output: z.object({
    path: z.string().describe('Absolute path of the saved file, on the machine the server runs on'),
    filename: z.string().describe('Name of the saved file'),
    sizeBytes: z.number().describe('Size of the saved file in bytes'),
    pmcid: z.string().describe('PMC ID of the article'),
    title: z.string().optional().describe('Article title; absent when PMC gives none'),
    pdfUrl: z
      .string()
      .describe("Where the PDF was downloaded from, a direct link in PMC's open-data bucket"),
    license: z
      .string()
      .optional()
      .describe(
        "License code PMC gives the article, e.g. CC BY or CC BY-NC-ND. Absent when PMC gives none, which is not permission to reuse it: the article's page states its terms.",
      ),
    retracted: z
      .literal(true)
      .optional()
      .describe('Present, and true, when PMC marks the article as retracted'),
  }),

  async handler(input, ctx) {
    const deadline = startCallDeadline();
    const [idType, id] = input.pmcid
      ? (['pmcid', normalizePmcid(input.pmcid)] as const)
      : input.pmid
        ? (['pmid', normalizePmid(input.pmid)] as const)
        : (['doi', input.doi ?? ''] as const);
    ctx.log.info('Executing pubmed_save_article', { idType, id });

    // Everything that can be settled without a request comes first.
    let filename: string | undefined;
    if (input.filename?.trim()) {
      const read = readSaveFilename(input.filename);
      if (read.problems.length > 0) {
        throw ctx.fail(
          'invalid_filename',
          `That filename cannot be used. ${read.problems.join(' ')}`,
        );
      }
      filename = read.filename;
    }
    const folder = getServerConfig().saveDir;
    if (!folder) {
      throw ctx.fail('save_dir_unusable', 'No folder is set up for saved articles.', {
        recovery: { hint: 'Ask the user to set PUBMED_SAVE_DIR and restart the server.' },
      });
    }
    await assertFolderUsable(folder);
    if (filename) await assertNameFree(folder, filename);

    const label = { pmcid: 'PMC ID', pmid: 'PMID', doi: 'DOI' }[idType];
    const [record] = await getNcbiService().idConvert([id], idType, {
      versions: true,
      signal: ctx.signal,
      deadline: shareDeadline(deadline),
    });
    const { errmsg, pmcid } = record ?? {};
    const refused = errmsg !== undefined || record?.status === 'error';
    if (!record || (refused && !NOT_IN_PMC_ERRMSG.test(errmsg ?? ''))) {
      // No record, or an error in other words, says nothing about whether PMC has it.
      throw serializationError(
        `The PMC ID Converter gave no usable answer about ${label} ${id}${errmsg ? `: ${errmsg}` : ''}.`,
        { reason: 'ncbi_invalid_response' },
        { literals: [id] },
      );
    }
    if (refused || !pmcid) {
      throw ctx.fail('not_in_pmc', `PMC has no article with ${label} ${id}.`, undefined, {
        literals: [id],
      });
    }
    if (record.live === false) {
      const releaseDate = record['release-date'];
      throw ctx.fail(
        'embargoed',
        releaseDate
          ? `PMC holds ${pmcid} but does not release it until ${releaseDate}.`
          : `PMC holds ${pmcid} but has not released it, and gives no date.`,
        {
          pmcid,
          ...(record.pmid && { pmid: record.pmid }),
          ...(releaseDate && { releaseDate }),
        },
      );
    }
    // The current version is not always the highest: an ahead-of-print copy can follow it.
    const versionId = record.versions?.find((version) => version.current)?.pmcid;
    if (!versionId || !isPmcVersionId(versionId)) {
      throw serializationError(
        `The PMC ID Converter did not say which version of ${pmcid} is current.`,
        { reason: 'ncbi_invalid_response' },
      );
    }

    const pmcUrl = pmcArticleUrl(pmcid);
    const files = await withLink(
      { pmcUrl },
      getPmcFilesService().lookup(versionId, { signal: ctx.signal, deadline }),
    );
    const pdf = files?.pdf;
    if (!pdf) {
      throw ctx.fail(
        'no_pdf',
        `PMC lists no PDF of ${pmcid} for download, as for author manuscripts and articles outside its open-access subset. The article page is at ${pmcUrl}`,
        { pmcid, pmcUrl },
        { literals: [pmcUrl] },
      );
    }

    if (!filename) {
      filename = `${versionId}.pdf`;
      await assertNameFree(folder, filename);
    }
    const sizeBytes = await withLink(
      { pdfUrl: pdf.url },
      saveNewFile(
        folder,
        filename,
        (write) => getPmcFilesService().download(pdf, write, { signal: ctx.signal, deadline }),
        ctx.signal,
      ),
    );
    ctx.log.info('pubmed_save_article completed', { versionId, sizeBytes });

    return {
      path: join(folder, filename),
      filename,
      sizeBytes,
      pmcid,
      ...(files.title && { title: files.title }),
      pdfUrl: pdf.url,
      ...(files.licenseCode && { license: files.licenseCode }),
      ...(files.isRetracted && { retracted: true as const }),
    };
  },

  format: (result) => {
    const lines = [
      `**Saved:** ${markdownCodeSpan(result.path)}`,
      `**File:** ${markdownCodeSpan(result.filename)}, ${result.sizeBytes} bytes`,
      ...(result.title ? [`**Title:** ${escapeMarkdownInParagraph(result.title)}`] : []),
      `**PMCID:** ${escapeMarkdownInParagraph(result.pmcid)}`,
      ...(result.license ? [`**License:** ${escapeMarkdownInParagraph(result.license)}`] : []),
      `**PDF source:** ${markdownAutolink(result.pdfUrl)}`,
    ];
    if (result.retracted) lines.unshift('**Retracted:** PMC marks this article as retracted.', '');
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
