/**
 * @fileoverview The record shaping `pubmed_europepmc_search` hits and
 * `pubmed_europepmc_fetch` records share: one builder from a Europe PMC search
 * hit, one schema for the notices both return, and one line renderer, so both
 * tools normalize the same fields the same way and lay them out alike. Each tool
 * keeps its own field descriptions, abstract fields, and heading. (#102, #255,
 * #261, #272, #274, #328, #333)
 * @module src/mcp-server/tools/definitions/_europepmc-record
 */

import { z } from '@cyanheads/mcp-ts-core';
import {
  type EUROPEPMC_ALL_SOURCES,
  type EuropePmcSearchHit,
  epmcFullTextId,
  epmcJournal,
  epmcNotices,
  epmcPreprintServer,
  epmcVersionLinks,
} from '@/services/europe-pmc/types.js';
import { CITATION_NOTICE_TYPES } from '@/services/ncbi/formatting/citation-formatter.js';
import { europePmcTitleText, toDisplayText } from '@/services/ncbi/parsing/text-helpers.js';
import { isRetractionNotice, noticeBanner } from './_notices.js';
import { escapeMarkdownInParagraph, markdownAutolink, markdownCodeSpan } from './_text.js';

/**
 * One `notices` entry as both tools return it: a retraction, erratum, or
 * expression of concern Europe PMC links to the record, in the `versionLinks`
 * entry shape. (#333)
 */
export const EpmcNoticeSchema = z
  .object({
    type: z
      .enum(CITATION_NOTICE_TYPES)
      .describe(
        "The notice's type, under the NCBI `RefType` name `pubmed_fetch_articles` uses for it: RetractionIn, RetractedandRepublishedIn, ExpressionOfConcernIn, ErratumIn, or CorrectedandRepublishedIn. Europe PMC's own spelling (`Retraction in`, `Expression of concern in`, …) is mapped onto these names.",
      ),
    source: z
      .string()
      .describe(
        'Europe PMC source of the notice — `MED` (a PubMed record) on every notice sampled.',
      ),
    epmcId: z
      .string()
      .optional()
      .describe(
        "The notice's Europe PMC id. Pass it with `source` to `pubmed_europepmc_fetch` as `records: [{ source, epmcId }]`; a `MED` id is the PMID, which `pubmed_fetch_articles` takes in `pmids`. Absent when Europe PMC links no record for the notice — `reference` then cites it, sometimes only by DOI.",
      ),
    reference: z
      .string()
      .optional()
      .describe(
        'Citation of the notice as Europe PMC gives it (journal, date, volume, pages, DOI), as display-ready plain text.',
      ),
    note: z
      .string()
      .optional()
      .describe(
        "Europe PMC's note on the link, as display-ready plain text. Absent when Europe PMC gives none.",
      ),
  })
  .describe('One retraction, erratum, or expression-of-concern notice linked to the record');

/**
 * A hit as both tools return it, minus the abstract. EPMC returns the title,
 * authors, and journal as raw JSON strings carrying JATS/HTML markup,
 * un-decoded entities, and soft hyphens (no XML parser runs on them), so each
 * takes the single-pass normalization the abstract gets. Title is the
 * confirmed live vector — preprints carry italicized species and gene names —
 * and alone carries NCBI's residual entity layer as well. `abstractFields`
 * lands in the position the abstract holds in the record, so key order is
 * stable across tools.
 */
export function epmcRecordFields<A extends object>(h: EuropePmcSearchHit, abstractFields: A) {
  const title = h.title ? europePmcTitleText(h.title) : '';
  const authors = h.authorString ? toDisplayText(h.authorString) : '';
  // `lite` results keep the journal in `journalTitle`, `core` in `journalInfo`.
  const journalName = epmcJournal(h);
  const journal = journalName ? toDisplayText(journalName) : '';
  // A `lite` result carries the server but no link list, so no `versionLinks`
  // and no `notices`.
  const preprintServer = epmcPreprintServer(h);
  const versionLinks = epmcVersionLinks(h);
  const notices = epmcNotices(h);
  return {
    source: h.source as (typeof EUROPEPMC_ALL_SOURCES)[number],
    epmcId: h.id,
    ...(title && { title }),
    ...(authors && { authors }),
    ...(journal && { journal }),
    ...(preprintServer && { preprintServer }),
    ...(h.pubYear && { pubYear: h.pubYear }),
    ...(h.firstPublicationDate && { firstPublicationDate: h.firstPublicationDate }),
    ...(h.pmid && { pmid: h.pmid }),
    ...(h.pmcid && { pmcId: h.pmcid }),
    ...(h.doi && { doi: h.doi }),
    ...(versionLinks.length > 0 && { versionLinks }),
    ...(notices.length > 0 && { notices }),
    ...(h.isOpenAccess !== undefined && { isOpenAccess: h.isOpenAccess === 'Y' }),
    ...(h.isOpenAccess !== undefined && { hasFullTextXml: epmcFullTextId(h) !== undefined }),
    ...(h.license && { license: h.license }),
    ...abstractFields,
    ...(typeof h.citedByCount === 'number' && { citedByCount: h.citedByCount }),
    epmcUrl: `https://europepmc.org/article/${h.source}/${h.id}`,
  };
}

/** A `versionLinks` entry as {@link epmcRecordLines} reads it, schema-parsed or not. */
interface VersionLinkInput {
  epmcId: string;
  note?: string | undefined;
  reference?: string | undefined;
  source: string;
  type: string;
}

/** A `notices` entry as {@link epmcRecordLines} reads it. */
type NoticeInput = z.infer<typeof EpmcNoticeSchema>;

/** The fields {@link epmcRecordLines} lays out. */
interface EpmcRecordLinesInput {
  authors?: string | undefined;
  citedByCount?: number | undefined;
  doi?: string | undefined;
  epmcId: string;
  epmcUrl: string;
  firstPublicationDate?: string | undefined;
  hasFullTextXml?: boolean | undefined;
  isOpenAccess?: boolean | undefined;
  journal?: string | undefined;
  license?: string | undefined;
  notices?: readonly NoticeInput[] | undefined;
  pmcId?: string | undefined;
  pmid?: string | undefined;
  preprintServer?: string | undefined;
  pubYear?: string | undefined;
  source: string;
  versionLinks?: readonly VersionLinkInput[] | undefined;
}

/**
 * One `notices` entry as a list item: its type as the label, the notice as the
 * `SOURCE/epmcId` code span a `versionLinks` line quotes — or its source and
 * `(no linked record)` when Europe PMC links none — then the citation and note
 * when present. The values share the item's paragraph. (#333)
 */
function noticeLine(notice: NoticeInput): string {
  const target = notice.epmcId
    ? markdownCodeSpan(`${notice.source}/${notice.epmcId}`)
    : `${escapeMarkdownInParagraph(notice.source)} (no linked record)`;
  const parts = [`- **${notice.type}:** ${target}`];
  if (notice.reference) parts.push(escapeMarkdownInParagraph(notice.reference));
  if (notice.note) parts.push(`Note: ${escapeMarkdownInParagraph(notice.note)}`);
  return parts.join(' — ');
}

/**
 * One `versionLinks` entry as a line: its type as the label, the linked record
 * as the `SOURCE/epmcId` code span the fetch tool quotes pairs in, then the
 * citation and Europe PMC's note when present.
 */
function versionLinkLine(link: VersionLinkInput): string {
  const parts = [`**${link.type}:** ${markdownCodeSpan(`${link.source}/${link.epmcId}`)}`];
  if (link.reference) parts.push(escapeMarkdownInParagraph(link.reference));
  if (link.note) parts.push(`Note: ${escapeMarkdownInParagraph(link.note)}`);
  return parts.join(' — ');
}

/**
 * A record's lines from its source through its URL, opened by its notices when
 * it carries any. Escaping is render-time only — the structuredContent values
 * stay plain text; only these interpolations are neutralized. The lines share
 * one paragraph, where a lone delimiter in one value pairs with one in another,
 * so each is escaped as paragraph text. (#261)
 */
export function epmcRecordLines(r: EpmcRecordLinesInput): string[] {
  const lines: string[] = [];
  // A retraction or correction qualifies everything below it, so it leads, as
  // NCBI's links lead in `pubmed_fetch_articles`; the banner names Europe PMC as
  // their source. The blank line ends the list, so the identifiers below are a
  // paragraph of their own rather than the last item's continuation. (#333)
  if (r.notices?.length) {
    const retracted = r.notices.some((notice) => isRetractionNotice(notice.type));
    lines.push(noticeBanner(retracted, 'Europe PMC'), ...r.notices.map(noticeLine), '');
  }
  lines.push(`**Source:** ${r.source} | **EPMC ID:** ${escapeMarkdownInParagraph(r.epmcId)}`);
  if (r.authors) lines.push(`**Authors:** ${escapeMarkdownInParagraph(r.authors)}`);
  if (r.journal) lines.push(`**Journal:** ${escapeMarkdownInParagraph(r.journal)}`);
  if (r.preprintServer) {
    lines.push(`**Preprint server:** ${escapeMarkdownInParagraph(r.preprintServer)}`);
  }
  if (r.firstPublicationDate) {
    lines.push(`**Published:** ${escapeMarkdownInParagraph(r.firstPublicationDate)}`);
  }
  if (r.pubYear) lines.push(`**Year:** ${escapeMarkdownInParagraph(r.pubYear)}`);
  if (r.pmid) lines.push(`**PMID:** ${escapeMarkdownInParagraph(r.pmid)}`);
  if (r.pmcId) lines.push(`**PMCID:** ${escapeMarkdownInParagraph(r.pmcId)}`);
  if (r.doi) lines.push(`**DOI:** ${escapeMarkdownInParagraph(r.doi)}`);
  for (const link of r.versionLinks ?? []) lines.push(versionLinkLine(link));
  if (r.isOpenAccess !== undefined) lines.push(`**Open Access:** ${r.isOpenAccess ? 'yes' : 'no'}`);
  if (r.hasFullTextXml !== undefined) {
    lines.push(`**Full-text XML in EPMC:** ${r.hasFullTextXml ? 'yes' : 'no'}`);
  }
  if (r.license) lines.push(`**License:** ${escapeMarkdownInParagraph(r.license)}`);
  if (typeof r.citedByCount === 'number') lines.push(`**Cited by:** ${r.citedByCount}`);
  lines.push(`**URL:** ${markdownAutolink(r.epmcUrl)}`);
  return lines;
}
