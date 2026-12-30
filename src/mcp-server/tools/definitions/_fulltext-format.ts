/**
 * @fileoverview The `content[]` rendering of `pubmed_fetch_fulltext`.
 * @module src/mcp-server/tools/definitions/_fulltext-format
 */

import type { z } from '@cyanheads/mcp-ts-core';
import { isBudgetEmptied } from './_fulltext-budget.js';
import { articleDisplayId, assetLabelName, sectionHeading } from './_fulltext-names.js';
import { UNEXTRACTABLE_TABLE_EXPLANATIONS } from './_fulltext-notices.js';
import type {
  AssetSchema,
  DepositNoticeSchema,
  PmcArticleSchema,
  SectionCapSchema,
  SectionLedgerEntry,
  TableSchema,
  TriedTierSchema,
  TruncatedArticleSchema,
  TruncationSchema,
  UnpaywallArticleSchema,
  UnqueriedTierSchema,
} from './_fulltext-schemas.js';
import { noticeBanner } from './_notices.js';
import {
  escapeMarkdownBlock,
  escapeMarkdownInline,
  escapeMarkdownInParagraph,
  escapeMarkdownLineStart,
  escapeMarkdownListItem,
  escapeMarkdownTableCell,
  markdownAutolink,
} from './_text.js';

/** Human-readable tier names for the unqueried-tier line. */
const UNQUERIED_TIER_LABELS: Record<z.infer<typeof UnqueriedTierSchema>, string> = {
  europepmc: 'Europe PMC',
  unpaywall: 'Unpaywall',
};

/**
 * Name each unqueried tier with the reason its chain entry gave for skipping it,
 * so a `content[]` reader learns which setting is missing without decoding the
 * chain line. The detail is escaped as the chain line escapes it — it is the
 * same string, in the same paragraph. (#110, #318)
 */
export function formatUnqueriedTiers(
  tiers: z.infer<typeof UnqueriedTierSchema>[],
  chain: z.infer<typeof TriedTierSchema>[],
): string {
  return tiers
    .map((tier) => {
      const detail = chain.find((t) => t.tier === tier && t.outcome === 'not-attempted')?.detail;
      const label = UNQUERIED_TIER_LABELS[tier];
      return detail ? `${label} (${escapeMarkdownInParagraph(detail)})` : label;
    })
    .join(', ');
}

/** A tier chain on one line, `tier:outcome (detail) → …`, its details escaped for the paragraph. */
export function formatTierChain(chain: z.infer<typeof TriedTierSchema>[]): string {
  return chain
    .map(
      (t) => `${t.tier}:${t.outcome}${t.detail ? ` (${escapeMarkdownInParagraph(t.detail)})` : ''}`,
    )
    .join(' → ');
}

/**
 * Render the response-level character accounting. Every field is rendered
 * unconditionally so `content[]` readers see the same budget detail
 * `structuredContent` readers get. Counts are printed raw — no thousands
 * separators — so the numbers stay greppable. (#81)
 */
export function formatTruncation(t: z.infer<typeof TruncationSchema>, lines: string[]): void {
  const tablesOmitted =
    t.omittedTables === undefined ? '' : `; ${t.omittedTables} table(s) omitted whole`;
  const assetsOmitted =
    t.omittedAssets === undefined ? '' : `; ${t.omittedAssets} asset(s) omitted whole`;
  lines.push(
    `\n**Truncated (${t.mode} mode):** ${t.returnedCharacters} of ${t.originalCharacters} body characters returned across ${t.articles.length} article(s); ${t.omittedSections} section(s) omitted${tablesOmitted}${assetsOmitted}`,
  );
  const budgets = [
    t.maxCharacters === undefined ? undefined : `maxCharacters ${t.maxCharacters}`,
    t.maxCharactersPerSection === undefined
      ? undefined
      : `maxCharactersPerSection ${t.maxCharactersPerSection}`,
  ].filter((b): b is string => b !== undefined);
  if (budgets.length) lines.push(`Budget applied: ${budgets.join(', ')}`);

  // The id, which opens the list item, and the dropped table and asset names are
  // upstream strings sharing one paragraph, escaped at render time. (#255, #261)
  for (const a of t.articles) {
    const tablesDropped =
      a.omittedTables === undefined
        ? ''
        : `, ${a.omittedTables} table(s) dropped whole: ${escapeMarkdownInParagraph((a.omittedTableNames ?? []).join(', '))}`;
    const assetsDropped =
      a.omittedAssets === undefined
        ? ''
        : `, ${a.omittedAssets} asset(s) dropped whole: ${escapeMarkdownInParagraph((a.omittedAssetNames ?? []).join(', '))}`;
    lines.push(
      `- ${escapeMarkdownLineStart(escapeMarkdownInParagraph(a.id))} (${a.source}): ${a.returnedCharacters} of ${a.originalCharacters} characters${tablesDropped}${assetsDropped}`,
    );
    for (const s of a.sections ?? []) formatLedgerEntry(s, lines, t.mode, 1);
  }
}

/**
 * One section's ledger line, then its subsections' one level deeper. The line
 * names the section by {@link sectionHeading}, so it reads exactly as the
 * section's heading does in the body. The heading is the only upstream value in
 * its item, so it keeps the heading's escape, plus a line-start escape: it opens
 * the item, where a numbered title (`1. Introduction`) would start a nested
 * ordered list. An entry the budget emptied says what became of it — dropped in
 * `truncate` mode, kept as a bare heading in `outline` mode. (#143, #148, #261)
 */
function formatLedgerEntry(
  entry: SectionLedgerEntry,
  lines: string[],
  mode: 'truncate' | 'outline',
  depth: number,
): void {
  const fate = isBudgetEmptied(entry)
    ? mode === 'truncate'
      ? ' — dropped'
      : ' — heading only'
    : '';
  lines.push(
    `${'  '.repeat(depth)}- ${escapeMarkdownLineStart(sectionHeading(entry))} — ${entry.returnedCharacters} of ${entry.originalCharacters} characters (truncated: ${entry.truncated})${fate}`,
  );
  for (const sub of entry.subsections ?? []) formatLedgerEntry(sub, lines, mode, depth + 1);
}

/**
 * Render the sections `maxSections` cut, per article, each named by {@link
 * sectionHeading} as the body heading would be. A heading opens its list item,
 * where a numbered title (`2. Methodology`) would start a nested ordered list,
 * so it is line-start escaped too. (#268)
 */
export function formatSectionCap(cap: z.infer<typeof SectionCapSchema>, lines: string[]): void {
  const omitted = cap.articles.reduce((n, a) => n + a.omittedSections.length, 0);
  lines.push(
    `\n**Section cap (maxSections ${cap.maxSections}):** ${omitted} top-level section(s) left out across ${cap.articles.length} article(s)`,
  );
  for (const a of cap.articles) {
    lines.push(
      `- ${escapeMarkdownListItem(a.id)}: first ${cap.maxSections} of ${cap.maxSections + a.omittedSections.length} top-level sections kept; left out:`,
      ...a.omittedSections.map((s) => `  - ${escapeMarkdownLineStart(sectionHeading(s))}`),
    );
  }
}

/** Per-article inline marker so a reader of one article's body knows it is partial. */
function truncationNote(t: z.infer<typeof TruncatedArticleSchema>): string {
  return `\n> Body shortened to fit the requested character budget — ${t.returnedCharacters} of ${t.originalCharacters} characters returned. See \`truncation\` for per-section counts.`;
}

/**
 * The marker an `outline`-mode heading carries when the budget left it no text,
 * so it reads as withheld rather than as a heading over nothing. (#143)
 */
function emptiedSectionNote(originalCharacters: number): string {
  return `> Text omitted to fit the requested character budget — 0 of ${originalCharacters} characters returned.`;
}

/**
 * A deposited URL as a Markdown link, so it renders as one and its text reads
 * back as deposited. The destination is angle-bracketed, so parentheses in the
 * URL cannot end it early. A value that is not an absolute `http(s)` URL with no
 * whitespace is rendered as escaped text instead. The label takes the paragraph
 * escape: it shares the license paragraph, and a code span there would reach
 * across the link to a backtick in the license text. (#261, #269)
 */
function markdownUrl(url: string): string {
  const label = escapeMarkdownInParagraph(url);
  return /^https?:\/\/\S+$/i.test(url) ? `[${label}](<${url.replace(/[<>\\]/g, '\\$&')}>)` : label;
}

/**
 * One deposit notice as a list item: its type, then its title and ids, which
 * share the item's paragraph and so take the paragraph escape. (#261, #337)
 */
function depositNoticeLine(notice: z.infer<typeof DepositNoticeSchema>): string {
  const parts = [
    notice.title && escapeMarkdownInParagraph(notice.title),
    notice.pmcId && `PMCID ${escapeMarkdownInParagraph(notice.pmcId)}`,
    notice.pmid && `PMID ${escapeMarkdownInParagraph(notice.pmid)}`,
    notice.doi && `DOI ${escapeMarkdownInParagraph(notice.doi)}`,
  ].filter(Boolean);
  return parts.length > 0 ? `- **${notice.type}:** ${parts.join(' — ')}` : `- **${notice.type}**`;
}

export function formatPmcArticle(
  a: z.infer<typeof PmcArticleSchema>,
  lines: string[],
  truncation?: z.infer<typeof TruncatedArticleSchema>,
  mode?: 'truncate' | 'outline',
): void {
  // Render-time only — `structuredContent.articles[].title` keeps the
  // plain-text value the JATS parser produced. (#102)
  lines.push(`### ${escapeMarkdownInline(a.title ?? articleDisplayId(a))}`);
  // With no author, affiliation or journal block, the identifier lines continue
  // this line's paragraph, so its source code takes the paragraph escape. (#261)
  const sourceLabel =
    a.viaSource === 'europepmc'
      ? `Europe PMC (structured ${a.book ? 'BITS' : 'JATS'}${a.epmcSource ? `, source: ${escapeMarkdownInParagraph(a.epmcSource)}` : ''})`
      : 'PMC (structured JATS)';
  lines.push(`**Source:** ${sourceLabel}`);

  // A retraction or correction qualifies everything below it, so it leads, ahead
  // of name lists that grow with the record, as NCBI's links lead in
  // `pubmed_fetch_articles`; the banner names the deposit as their source. (#337)
  if (a.notices?.length) {
    const retracted = a.notices.some((notice) => notice.type === 'retraction-forward');
    lines.push('', noticeBanner(retracted, "The article's own JATS deposit"));
    for (const notice of a.notices) lines.push(depositNoticeLine(notice));
  }

  // Every upstream value below is escaped on its own — a list item's value with
  // its line start too, since it opens the item's content; the bullets, bold and
  // separators around them are this server's. (#255)
  if (a.authors?.length) {
    lines.push(`\n**Authors (${a.authors.length}):**`);
    for (const au of a.authors) lines.push(`- ${escapeMarkdownListItem(formatPmcAuthor(au))}`);
  }

  if (a.affiliations?.length) {
    lines.push(`\n**Affiliations:**`);
    for (const aff of a.affiliations) lines.push(`- ${escapeMarkdownListItem(aff)}`);
  }

  // The journal and identifier lines form one paragraph, so each value takes the
  // paragraph escape: a lone delimiter in two of them would otherwise pair across
  // lines, and one in the volume would close its `**…**`. The paragraph opens
  // after a blank line when it follows the notice, author or affiliation list,
  // which it would otherwise continue as part of the list's last item. (#261)
  const followsList = Boolean(a.notices?.length || a.authors?.length || a.affiliations?.length);
  const meta: string[] = [];
  if (a.journal) {
    const j = a.journal;
    const parts: string[] = [];
    if (j.title) parts.push(escapeMarkdownInParagraph(j.title));
    // Some journals number issues and no volumes, so either stands alone. (#366)
    if (j.volume || j.issue) {
      const volume = j.volume ? `**${escapeMarkdownInParagraph(j.volume)}**` : '';
      const issue = j.issue ? `(${escapeMarkdownInParagraph(j.issue)})` : '';
      parts.push(`${volume}${issue}`);
    }
    if (j.pages) parts.push(escapeMarkdownInParagraph(j.pages));
    if (j.elocationId) parts.push(escapeMarkdownInParagraph(j.elocationId));
    if (j.issn) parts.push(`ISSN ${escapeMarkdownInParagraph(j.issn)}`);
    if (parts.length) meta.push(`\n**Journal:** ${parts.join(', ')}`);
  }
  if (a.book) {
    const { title, publisher, accession, url, lastUpdated } = a.book;
    const book = [title, publisher].filter((part) => part !== undefined);
    if (book.length) meta.push(`**Book:** ${escapeMarkdownInParagraph(book.join(' — '))}`);
    if (accession) meta.push(`**Bookshelf ID:** ${escapeMarkdownInParagraph(accession)}`);
    if (url) meta.push(`**Bookshelf:** ${markdownAutolink(url)}`);
    if (lastUpdated) meta.push(`**Last updated:** ${escapeMarkdownInParagraph(lastUpdated)}`);
  }
  if (a.articleType) meta.push(`**Type:** ${escapeMarkdownInParagraph(a.articleType)}`);
  if (a.publicationDate) {
    const d = a.publicationDate;
    // JATS deposits often write `<month>7</month>`; the rendered date pads a
    // one-digit numeric month or day so it reads as ISO, while the structured
    // parts stay as deposited. A named month (`Jul`) passes through. (#242)
    const pad = (part: string | undefined) => (part && /^\d$/.test(part) ? `0${part}` : part);
    const dateParts = [d.year, pad(d.month), pad(d.day)].filter(Boolean);
    if (dateParts.length) {
      meta.push(`**Published:** ${escapeMarkdownInParagraph(dateParts.join('-'))}`);
    }
  }
  if (a.pmcId) meta.push(`**PMCID:** ${escapeMarkdownInParagraph(a.pmcId)}`);
  if (a.epmcId) {
    const source = a.epmcSource ? ` (${escapeMarkdownInParagraph(a.epmcSource)})` : '';
    meta.push(`**EPMC ID:** ${escapeMarkdownInParagraph(a.epmcId)}${source}`);
  }
  if (a.pmid) meta.push(`**PMID:** ${escapeMarkdownInParagraph(a.pmid)}`);
  if (a.doi) meta.push(`**DOI:** ${escapeMarkdownInParagraph(a.doi)}`);
  if (a.pmcUrl) meta.push(`**PMC:** ${markdownAutolink(a.pmcUrl)}`);
  if (a.pdfUrl) meta.push(`**PDF:** ${markdownAutolink(a.pdfUrl)}`);
  if (a.pubmedUrl) meta.push(`**PubMed:** ${markdownAutolink(a.pubmedUrl)}`);
  if (a.keywords?.length) {
    meta.push(`**Keywords:** ${escapeMarkdownInParagraph(a.keywords.join(', '))}`);
  }
  const [first] = meta;
  if (first !== undefined && followsList && !first.startsWith('\n')) meta[0] = `\n${first}`;
  lines.push(...meta);
  // Each license opens a paragraph of its own: its URLs on the label line, its
  // text — prose with no Markdown of its own, and possibly two paragraphs —
  // below it, escaped as plain text so a paragraph break survives. (#269)
  for (const [i, license] of (a.licenses ?? []).entries()) {
    const count = a.licenses?.length ?? 0;
    const label = count === 1 ? 'License' : `License ${i + 1} of ${count}`;
    const urls = license.urls?.map(markdownUrl).join(', ');
    const text = license.text ? `\n${escapeMarkdownBlock(license.text, 'plain')}` : '';
    lines.push(`\n**${label}:**${urls ? ` ${urls}` : ''}${text}`);
  }
  if (truncation) lines.push(truncationNote(truncation));
  // The JATS abstract carries the parser's line grammar — the list lines,
  // bullet runs and box lines `abstractProse` lays out — so it is escaped
  // around that structure, as a body section is. (#255)
  if (a.abstract) lines.push(`\n#### Abstract\n${escapeMarkdownBlock(a.abstract, 'structured')}`);

  // `outline` mode keeps every section and subsection, so each one lines up
  // with its ledger entry by position. `truncate` mode drops the emptied ones —
  // positions no longer line up, and nothing left needs a marker.
  const ledger = mode === 'outline' ? truncation?.sections : undefined;
  a.sections.forEach((sec, i) => {
    formatSection(sec, lines, 4, ledger?.[i]);
  });

  if (a.tables?.length) formatTables(a.tables, lines);

  if (a.assets?.length) formatAssets(a.assets, lines, a.book !== undefined);

  if (a.references?.length) {
    lines.push(`\n#### References (${a.references.length})`);
    for (const ref of a.references) {
      const tag = [ref.label, ref.id].filter(Boolean).join(' ');
      // The bracketed tag opens the item: a tag of `x` or a space would render
      // as a task-list checkbox, so it is escaped as a line start. Tag and
      // citation share the item's paragraph. (#255, #261)
      lines.push(
        tag
          ? `- ${escapeMarkdownLineStart(`[${escapeMarkdownInParagraph(tag)}]`)} ${escapeMarkdownInParagraph(ref.citation)}`
          : `- ${escapeMarkdownListItem(ref.citation)}`,
      );
      if (ref.notices?.length) {
        for (const notice of ref.notices) lines.push(`  ${depositNoticeLine(notice)}`);
      }
    }
  }
}

/**
 * Render every table as a Markdown grid, so a `content[]` reader gets the same
 * cells `structuredContent` carries rather than a note that tables exist. (#111)
 *
 * Cell text goes through {@link escapeMarkdownTableCell} — the inline escape
 * plus the `|` a cell cannot carry raw. The parser expands `colspan` and
 * `rowspan`, so a well-formed table arrives rectangular and every value renders
 * under the header it belongs to; a row still short of the widest is padded on
 * the right with empty cells only, never a neighbour's value.
 *
 * A grid row and the Footnotes line are single lines, so the `\n` a cell or the
 * footer keeps between its lines renders as {@link inlineLines} says. (#185)
 */
function formatTables(tables: z.infer<typeof TableSchema>[], lines: string[]): void {
  lines.push(`\n#### Tables (${tables.length})`);
  for (const table of tables) {
    const heading = [table.label, table.caption].filter(Boolean).join(' — ');
    lines.push(`\n##### ${escapeMarkdownInline(heading || 'Table')}`);

    // The meta values sit inside this server's `*…*`, where a lone `*` would
    // close it early. (#261)
    const meta = [
      table.sectionTitle ? `Section: ${escapeMarkdownInParagraph(table.sectionTitle)}` : undefined,
      table.id ? `id: ${escapeMarkdownInParagraph(table.id)}` : undefined,
      describeHeaderRows(table),
    ].filter((part): part is string => part !== undefined);
    if (meta.length) lines.push(`*${meta.join(' · ')}*`);

    if (table.unextractableReason) {
      lines.push(
        `\n> Table body could not be read (${table.unextractableReason}) — ${UNEXTRACTABLE_TABLE_EXPLANATIONS[table.unextractableReason]}. The label and caption above are all this deposit carries; no cell values exist to return.`,
      );
    }
    if (table.rows.length > 0) lines.push(...renderTableGrid(table.rows, table.headerRowCount));
    if (table.footnotes) {
      lines.push(`\nFootnotes: ${escapeMarkdownInline(inlineLines(table.footnotes))}`);
    }
  }
}

/**
 * Lay a multi-line cell or footer value onto one Markdown line, its lines joined
 * by ` · ` — the joiner the header fold and the meta lines already use. A bare
 * space would run one footnote into the next, and a line per footnote would put
 * markers such as `*`, `#` and `1.` at the start of a line, where they become
 * Markdown structure. Callers escape the joined result, so emphasis pairing is
 * judged across the whole rendered line rather than one source line at a time.
 * (#185)
 */
function inlineLines(text: string): string {
  return text.replaceAll('\n', ' · ');
}

/**
 * Render every figure and supplementary item, so a `content[]` reader gets the
 * same caption, descriptions, pointer and placement `structuredContent` carries
 * rather than a count saying they exist. Each field of `AssetSchema` appears here
 * — that is what `format-parity` verifies, except for a boolean, which it does
 * not report when missing. (#130, #372)
 *
 * The heading and each description are a whole inline run and go through {@link
 * escapeMarkdownInline}, the meta-line values through {@link
 * escapeMarkdownInParagraph}, since they share this server's `*…*`: the parser
 * stores the raw upstream text, and a value carrying `[`, `*` or a tag-shaped
 * `<` would otherwise form a link, emphasis or raw HTML at the render boundary.
 * (#261)
 *
 * The machine-generated mark sits on the meta line, above the text it is about.
 * One flag covers both texts, so with both present it names either rather than
 * calling each of them machine-generated. (#372)
 *
 * The note about `href` is worth its line: the value is a filename inside the PMC
 * deposit, and an agent that reads it as a URL will spend a request on a 404 for
 * every figure in the article. A chapter has no PMC page, so it names Bookshelf. A
 * linked item means the article's files were checked, so the note can then say what an
 * item without a link lacks; with none linked it claims nothing about PMC's listing,
 * which may not have been read. (#381)
 */
function formatAssets(
  assets: z.infer<typeof AssetSchema>[],
  lines: string[],
  isChapter: boolean,
): void {
  lines.push(`\n#### Assets (${assets.length})`);
  const [deposit, view] = isChapter
    ? ['NCBI Bookshelf', 'Open the chapter on NCBI Bookshelf']
    : ['PMC', 'Open the article at the PMC link above'];
  lines.push(
    assets.some((asset) => asset.url)
      ? `\n> \`file\` is the name as deposited; \`Link\` downloads that file from PMC's open-data bucket. An item without a link has no file there that PMC lists: open the article at the PMC link above to view it.`
      : `\n> \`file\` is the pointer exactly as deposited — a name inside the ${deposit} deposit, not a fetchable URL. ${view} to view it.`,
  );
  for (const asset of assets) {
    const heading = [assetLabelName(asset), asset.caption].filter(Boolean).join(' — ');
    lines.push(`\n##### ${escapeMarkdownInline(heading || 'Asset')}`);

    const described = [
      asset.altText ? 'alt text' : undefined,
      asset.longDescription ? 'long description' : undefined,
    ].filter((name) => name !== undefined);
    const meta = [
      asset.assetType,
      asset.sectionTitle ? `Section: ${escapeMarkdownInParagraph(asset.sectionTitle)}` : undefined,
      asset.id ? `id: ${escapeMarkdownInParagraph(asset.id)}` : undefined,
      asset.href ? `file: ${escapeMarkdownInParagraph(asset.href)}` : undefined,
      asset.descriptionMachineGenerated
        ? `${described.join(' or ')} marked machine-generated`
        : undefined,
    ].filter((part): part is string => part !== undefined);
    lines.push(`*${meta.join(' · ')}*`);
    if (asset.url) lines.push(`Link: ${markdownAutolink(asset.url)}`);
    if (asset.altText) lines.push(`\nAlt text: ${escapeMarkdownInline(asset.altText)}`);
    if (asset.longDescription) {
      lines.push(`\nLong description: ${escapeMarkdownInline(asset.longDescription)}`);
    }
  }
}

/**
 * The meta-line clause describing a table's header rows.
 *
 * A Markdown grid carries exactly one header row, so a table declaring several
 * has them folded into it — say how many were folded, or the grid understates
 * what the deposit declared. A table declaring none still needs the empty header
 * row Markdown requires above the divider; naming that keeps a reader from
 * taking the blank row for a header the publisher deposited and left empty.
 */
function describeHeaderRows(table: z.infer<typeof TableSchema>): string | undefined {
  if (table.rows.length === 0) return;
  if (table.headerRowCount === 0) return 'header rows: none declared — every row below is data';
  if (table.headerRowCount === 1) return 'header rows: 1';
  return `header rows: ${table.headerRowCount} (folded into one)`;
}

/**
 * Join one grid column's header cells into the single header path Markdown can
 * carry. Consecutive repeats — what expanding a `colspan` produces — collapse to
 * one, so a group header spanning three columns reads once per column rather
 * than three times in each.
 */
function foldHeaderColumn(headerRows: string[][], column: number): string {
  const path: string[] = [];
  for (const row of headerRows) {
    const cell = row[column] ?? '';
    if (cell && cell !== path.at(-1)) path.push(cell);
  }
  return path.join(' · ');
}

/** One table's rows as Markdown grid lines, preceded by a blank line. */
function renderTableGrid(rows: string[][], headerRowCount: number): string[] {
  const columns = rows.reduce((widest, row) => Math.max(widest, row.length), 0);
  const renderRow = (cells: string[]) =>
    `| ${Array.from({ length: columns }, (_, i) => escapeMarkdownTableCell(inlineLines(cells[i] ?? ''))).join(' | ')} |`;
  const headerRows = rows.slice(0, headerRowCount);
  const header = Array.from({ length: columns }, (_, i) => foldHeaderColumn(headerRows, i));
  return [
    '',
    renderRow(header),
    `| ${Array.from({ length: columns }, () => '---').join(' | ')} |`,
    ...rows.slice(headerRowCount).map(renderRow),
  ];
}

export function formatUnpaywallArticle(
  a: z.infer<typeof UnpaywallArticleSchema>,
  lines: string[],
  truncation?: z.infer<typeof TruncatedArticleSchema>,
): void {
  const requestedId = a.pmcId ? `PMCID ${a.pmcId}` : a.pmid ? `PMID ${a.pmid}` : `DOI ${a.doi}`;
  const heading = a.title ?? requestedId;
  const formatLabel =
    a.contentFormat === 'html-markdown'
      ? 'Unpaywall (HTML → Markdown, best-effort)'
      : 'Unpaywall (PDF → plain text)';
  lines.push(`### ${escapeMarkdownInline(heading)}`);
  // One paragraph from here to the notice below, so every upstream value takes
  // the paragraph escape. (#261)
  lines.push(`**Source:** ${formatLabel}`);
  if (a.triedTiers) lines.push(`**Tried first:** ${formatTierChain(a.triedTiers)}`);
  if (a.journalName) lines.push(`**Journal:** ${escapeMarkdownInParagraph(a.journalName)}`);
  if (a.year !== undefined) lines.push(`**Year:** ${a.year}`);
  if (a.pmcId) lines.push(`**PMCID:** ${a.pmcId}`);
  if (a.pmid) lines.push(`**PMID:** ${a.pmid}`);
  lines.push(`**DOI:** ${escapeMarkdownInParagraph(a.doi)}`);
  if (a.pubmedUrl) lines.push(`**PubMed:** ${markdownAutolink(a.pubmedUrl)}`);
  lines.push(`**OA Copy:** ${markdownAutolink(a.sourceUrl)}`);
  if (a.license) lines.push(`**License:** ${escapeMarkdownInParagraph(a.license)}`);
  if (a.hostType) lines.push(`**Host Type:** ${escapeMarkdownInParagraph(a.hostType)}`);
  if (a.version) lines.push(`**Version:** ${escapeMarkdownInParagraph(a.version)}`);
  if (a.wordCount !== undefined) lines.push(`**Word Count:** ${a.wordCount}`);
  if (a.totalPages !== undefined) lines.push(`**Pages:** ${a.totalPages}`);
  lines.push(
    `\n> Section structure is not guaranteed for this source. Treat the content as best-effort raw text. OA location metadata courtesy of Unpaywall (<https://unpaywall.org>).`,
  );
  if (truncation) lines.push(truncationNote(truncation));
  // PDF text is prose with no Markdown of its own, so every line of it is
  // escaped; HTML converted to Markdown is Markdown already and passes as it
  // came. (#255)
  const content =
    a.contentFormat === 'pdf-text' ? escapeMarkdownBlock(a.content, 'plain') : a.content;
  lines.push(`\n#### Full Text\n${content}`);
}

type FormattedPmcAuthor = {
  collectiveName?: string | undefined;
  givenNames?: string | undefined;
  lastName?: string | undefined;
  suffix?: string | undefined;
};

function formatPmcAuthor(au: FormattedPmcAuthor): string {
  const parts: string[] = [];
  if (au.collectiveName) parts.push(`${au.collectiveName} (collective)`);
  const name = [au.givenNames, au.lastName, au.suffix].filter(Boolean).join(' ');
  if (name) parts.push(name);
  return parts.join(' — ') || 'Unknown';
}

/**
 * A section at any nesting level. The schema inlines one type per level so
 * the emitted JSON Schema stays `$ref`-free, and every one of those types is a
 * subset of this shape, so the renderer takes it for all of them.
 */
interface RenderableSection {
  label?: string | undefined;
  subsections?: RenderableSection[] | undefined;
  text: string;
  title?: string | undefined;
}

/**
 * Render one section and everything nested under it, one markdown heading
 * level per nesting level. Walks the full depth the output schema carries, so
 * `content[]` shows every section `structuredContent` does. Headings stop
 * deepening at `######`, the deepest markdown supports. (#112)
 *
 * Every section gets a heading — an untitled one included, under the name the
 * truncation ledger gives it — so its text never runs on from the block before
 * it. `ledger` is the section's `outline`-mode accounting, when there is one: a
 * section it shows the budget emptied carries a marker under its heading.
 * (#143, #148)
 */
function formatSection(
  section: RenderableSection,
  lines: string[],
  depth: number,
  ledger?: SectionLedgerEntry,
): void {
  lines.push(`\n${'#'.repeat(Math.min(depth, 6))} ${sectionHeading(section)}`);
  // Escaped around the parser's lists, quotes and fences, which keep rendering;
  // `structuredContent` keeps the plain text. (#255)
  if (section.text) lines.push(escapeMarkdownBlock(section.text, 'structured'));
  else if (ledger && isBudgetEmptied(ledger)) {
    lines.push(emptiedSectionNote(ledger.originalCharacters));
  }
  section.subsections?.forEach((sub, i) => {
    formatSection(sub, lines, depth + 1, ledger?.subsections?.[i]);
  });
}
