/**
 * @fileoverview The linked-notice block a record opens with: the retraction,
 * erratum, and expression-of-concern links attached to it, under a warning when
 * one is a retraction. `pubmed_fetch_articles`, `pubmed_format_citations`,
 * `pubmed_search_articles`, and `pubmed_find_related` render NCBI's links through
 * `noticeLines`; tools whose links come from another source open their own entry
 * list with `noticeBanner`. (#215, #237, #338)
 * @module src/mcp-server/tools/definitions/_notices
 */

import { z } from '@cyanheads/mcp-ts-core';
import {
  CITATION_NOTICE_TYPES,
  type CitationNoticeType,
} from '@/services/ncbi/formatting/citation-formatter.js';
import { escapeMarkdownInParagraph } from './_text.js';

/** One NCBI comments-and-corrections link as a tool's output carries it. */
interface NoticeLink {
  note?: string | undefined;
  pmid?: string | undefined;
  refSource: string;
  refType: string;
}

/** Output schema for one NCBI comments-and-corrections link that qualifies a record. */
export const NoticeLinkSchema = z
  .object({
    refType: z
      .enum(CITATION_NOTICE_TYPES)
      .describe(
        "NCBI's `RefType` for the link: RetractionIn, RetractedandRepublishedIn, ExpressionOfConcernIn, ErratumIn, or CorrectedandRepublishedIn.",
      ),
    refSource: z
      .string()
      .describe(
        'Citation of the notice as NCBI writes it (e.g. "Lancet. 2010 Feb 6;375(9713):445. doi: 10.1016/S0140-6736(10)60175-4.").',
      ),
    pmid: z
      .string()
      .optional()
      .describe(
        'PMID of the notice — pass it to `pubmed_fetch_articles` to read it. Absent when the notice has no PMID, as with many errata.',
      ),
    note: z
      .string()
      .optional()
      .describe(
        "NCBI's note on the link, e.g. the correction an erratum makes. Absent when NCBI gives none.",
      ),
  })
  .describe('A linked notice that qualifies the article');

const NOTICE_TYPES: ReadonlySet<string> = new Set(CITATION_NOTICE_TYPES);

/**
 * The links that qualify the record itself — it was retracted, corrected, or
 * questioned — in NCBI's order. Comment, update, and `…Of`/`…For` links, which
 * point from a notice back to what it concerns, are not among them.
 */
export function noticeLinks<T extends NoticeLink>(
  links: readonly T[] | undefined,
): (T & { refType: CitationNoticeType })[] {
  return (links ?? []).filter((link): link is T & { refType: CitationNoticeType } =>
    NOTICE_TYPES.has(link.refType),
  );
}

/** Whether a notice of this type retracts the article it is linked to. */
export function isRetractionNotice(type: CitationNoticeType): boolean {
  return type === 'RetractionIn' || type === 'RetractedandRepublishedIn';
}

/**
 * The line a record's notice list opens with: a retraction warning naming the
 * source that links the notice (`NCBI`, `Europe PMC`, …), or a plain heading.
 */
export function noticeBanner(retracted: boolean, source: string): string {
  return retracted
    ? `**Retracted:** ${source} links a retraction notice to this article.`
    : '**Notices:**';
}

/**
 * The `content[]` lines for one record's NCBI notices, opening on a warning when
 * it was retracted. Each entry takes the form the record's full "Comments and
 * Corrections" list gives the same link.
 */
export function noticeLines(
  notices: readonly (NoticeLink & { refType: CitationNoticeType })[],
): string[] {
  return [
    noticeBanner(
      notices.some((notice) => isRetractionNotice(notice.refType)),
      'NCBI',
    ),
    // The source and the note share the item's paragraph. (#261)
    ...notices.map((notice) => {
      const pmid = notice.pmid ? ` — PMID ${notice.pmid}` : '';
      const note = notice.note ? ` — Note: ${escapeMarkdownInParagraph(notice.note)}` : '';
      return `- **${notice.refType}:** ${escapeMarkdownInParagraph(notice.refSource)}${pmid}${note}`;
    }),
  ];
}
