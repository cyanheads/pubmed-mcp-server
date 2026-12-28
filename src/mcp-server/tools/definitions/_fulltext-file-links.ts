/**
 * @fileoverview The file-link step of `pubmed_fetch_fulltext`. Once every tier has
 * finished, each article PMC holds is looked up in PMC's open-data bucket, by the
 * version its XML names, for download links to its PDF and to the files its assets
 * name. The step only ever adds: an article whose lookup fails is returned as it was,
 * and reported as unchecked, so a missing link never reads as a file PMC does not
 * list. (#381)
 * @module src/mcp-server/tools/definitions/_fulltext-file-links
 */

import type { Context, z } from '@cyanheads/mcp-ts-core';
import type { CallDeadline } from '@/services/call-deadline.js';
import {
  getPmcFilesService,
  isPmcVersionId,
  type PmcArticleFiles,
} from '@/services/pmc-files/pmc-files-service.js';
import type { FulltextArticle, PmcArticleSchema } from './_fulltext-schemas.js';
import { tierFailureDetail } from './_fulltext-tiers.js';

type PmcArticle = z.infer<typeof PmcArticleSchema>;

/**
 * Why an article's files were not checked: `lookup-failed` for a lookup that got no
 * answer or that the tool call's deadline left no time to send, `no-version-id` for
 * XML that does not name the version PMC files are kept under.
 */
export type UncheckedReason = 'lookup-failed' | 'no-version-id';

/** The articles whose files were not checked, each with the reason. */
export type UncheckedArticles = ReadonlyMap<FulltextArticle, UncheckedReason>;

/**
 * Look up the files of every article in `articles`, one request each and all at once,
 * and set `pdfUrl` and each asset's `url` on the articles themselves: the handler keys
 * its bookkeeping on those objects. Takes as long as the slowest lookup, 5 seconds at
 * most, and never outlasts `deadline`.
 *
 * `versionIds` holds the version ID each article's XML named. An article without one
 * sends no request; it is reported unchecked only when it has a PMC ID, since PMC
 * holds no files for a record outside PMC. The caller's cancellation is the one failure
 * thrown.
 */
export async function linkPmcFiles(
  articles: readonly PmcArticle[],
  versionIds: ReadonlyMap<PmcArticle, string>,
  ctx: Context,
  deadline: CallDeadline,
): Promise<UncheckedArticles> {
  const unchecked = new Map<FulltextArticle, UncheckedReason>();
  await Promise.all(
    articles.map(async (article) => {
      const versionId = versionIds.get(article);
      if (versionId === undefined || !isPmcVersionId(versionId)) {
        if (article.pmcId) unchecked.set(article, 'no-version-id');
        return;
      }
      try {
        const files = await getPmcFilesService().lookup(versionId, {
          signal: ctx.signal,
          deadline,
        });
        if (files) attachLinks(article, files);
      } catch (error: unknown) {
        if (ctx.signal.aborted) throw error;
        ctx.log.warning('PMC file lookup failed; the article is returned without file links', {
          versionId,
          error: tierFailureDetail(error),
        });
        unchecked.set(article, 'lookup-failed');
      }
    }),
  );
  return unchecked;
}

/** Set the links `files` has for `article`, matching an asset to a file by its exact `href`. */
function attachLinks(article: PmcArticle, files: PmcArticleFiles): void {
  if (files.pdf) article.pdfUrl = files.pdf.url;
  if (!article.assets) return;
  article.assets = article.assets.map((asset) => {
    const file = asset.href === undefined ? undefined : files.media.get(asset.href);
    return file ? { ...asset, url: file.url } : asset;
  });
}
