/**
 * @fileoverview The record shaping `pubmed_europepmc_search` hits and
 * `pubmed_europepmc_fetch` records share: one builder from a Europe PMC search
 * hit and one line renderer, so both tools normalize the same fields the same
 * way and lay them out alike. Each tool keeps its own schema descriptions,
 * abstract fields, and heading. (#102, #255, #261, #272, #274, #328)
 * @module src/mcp-server/tools/definitions/_europepmc-record
 */

import {
  type EUROPEPMC_ALL_SOURCES,
  type EuropePmcSearchHit,
  epmcFullTextId,
  epmcJournal,
  epmcPreprintServer,
  epmcVersionLinks,
} from '@/services/europe-pmc/types.js';
import { europePmcTitleText, toDisplayText } from '@/services/ncbi/parsing/text-helpers.js';
import { escapeMarkdownInParagraph, markdownAutolink, markdownCodeSpan } from './_text.js';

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
  // A `lite` result carries the server but no link list, so no `versionLinks`.
  const preprintServer = epmcPreprintServer(h);
  const versionLinks = epmcVersionLinks(h);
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
  pmcId?: string | undefined;
  pmid?: string | undefined;
  preprintServer?: string | undefined;
  pubYear?: string | undefined;
  source: string;
  versionLinks?: readonly VersionLinkInput[] | undefined;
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
 * A record's lines from its source through its URL. Escaping is render-time
 * only — the structuredContent values stay plain text; only these
 * interpolations are neutralized. The lines share one paragraph, where a lone
 * delimiter in one value pairs with one in another, so each is escaped as
 * paragraph text. (#261)
 */
export function epmcRecordLines(r: EpmcRecordLinesInput): string[] {
  const lines = [`**Source:** ${r.source} | **EPMC ID:** ${escapeMarkdownInParagraph(r.epmcId)}`];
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
