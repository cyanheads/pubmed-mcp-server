/**
 * @fileoverview The `notice` sentences of `pubmed_fetch_fulltext`.
 * @module src/mcp-server/tools/definitions/_fulltext-notices
 */

import type { z } from '@cyanheads/mcp-ts-core';
import type { UncheckedArticles, UncheckedReason } from './_fulltext-file-links.js';
import { idFieldLists } from './_fulltext-identifiers.js';
import { articleDisplayId, tableDisplayName, UNTITLED_SECTION_LABEL } from './_fulltext-names.js';
import type {
  FulltextArticle,
  OverLimitSchema,
  SectionCapSchema,
  TableSchema,
  TruncationSchema,
} from './_fulltext-schemas.js';

/**
 * Compose the single recovery notice for `sections`-filter misses. Names the
 * requested terms and the affected article id(s) so the agent can distinguish a
 * filtered-empty body from one absent upstream, and points at the recovery. (#80)
 *
 * States the scope the filter actually searches — section and subsection titles
 * at every depth — so a caller who named a nested heading learns the term itself
 * matched nothing, rather than being left to suspect the filter never looked
 * that deep. (#126)
 *
 * Suggests no heading to try: about half of NCBI Bookshelf chapters have none of
 * Introduction, Methods, Results, or Discussion, so the notice names the call that
 * lists the headings a text does have, down to the subsections an outline shows. (#382)
 */
export function buildSectionFilterMissNotice(
  affectedIds: string[],
  sectionFilter: string[],
): string {
  const terms = sectionFilter.join(', ');
  const subject =
    affectedIds.length === 1 ? `article ${affectedIds[0]}` : `articles ${affectedIds.join(', ')}`;
  return `No section or subsection title, at any nesting depth, matched the requested section filter (${terms}) for ${subject}. The full text was retrieved but every section, back matter included, was filtered out. Retry without \`sections\`. To list ${whoseHeadings(affectedIds.length)} first, call again with \`overflowMode: "outline"\` and a small \`maxCharacters\`, without \`sections\`.`;
}

const whoseHeadings = (articles: number) =>
  `${articles === 1 ? "this article's" : "these articles'"} section and subsection headings`;

/**
 * Compose the notice for articles a `sections` filter matched only in part: one
 * sentence per article naming the terms that matched nothing in it, in the
 * order given, then the call that lists an article's headings. Without it a
 * term that missed reads as a section the article lacks, when it may stand under
 * a heading of the paper's own — a case report's results under "Case
 * presentation". Terms read as the all-terms notice reads them. (#298)
 */
export function buildUnmatchedTermsNotice(
  misses: { id: string; terms: string[] }[],
  termCount: number,
): string {
  const sentences = misses.map(({ id, terms }) => {
    const others = termCount - terms.length;
    return `No section or subsection title in ${id} matched the requested ${terms.length === 1 ? 'term' : 'terms'} (${terms.join(', ')}); the other ${others === 1 ? 'term' : 'terms'} matched.`;
  });
  return `${sentences.join(' ')} To list ${whoseHeadings(misses.length)}, call again with \`overflowMode: "outline"\` and a small \`maxCharacters\`, without \`sections\`.`;
}

/** A record of a whole NCBI Bookshelf book, of which Europe PMC holds the title pages and contents. */
export interface WholeBook {
  pmid?: string;
  /** The record's Bookshelf page. */
  url?: string;
}

/** A record the chain retrieved without its text, under the id it was requested by. */
export interface BodylessRecord {
  /** Set when the record is of a whole Bookshelf book. */
  book?: WholeBook | undefined;
  id: string;
}

/**
 * Compose the recovery notice for identifiers whose record came back without its
 * text and that no later tier recovered: an article PMC or Europe PMC returned as
 * front matter with no body, or a whole NCBI Bookshelf book, of which Europe PMC holds
 * the title pages and table of contents. (#382) Points at the tool that still serves
 * the abstract so the metadata isn't simply lost.
 *
 * States what the chain observed rather than asserting the article has no body:
 * a later tier may well have located an open-access copy and failed to download
 * it (`unpaywall:fetch-failed`), so the per-tier outcomes are the honest answer
 * and the notice defers to them. (#86)
 *
 * `pubmed_fetch_articles` takes PMIDs only, and an `unavailable` entry for a
 * PMCID carries no PMID, so the notice names the conversion step for one, and the
 * PMID itself for a book requested by its DOI.
 */
export function buildBodylessNotice(records: BodylessRecord[]): string {
  const ids = records.filter((r) => !r.book).map((r) => r.id);
  const books = records.flatMap(({ id, book }) => (book ? [{ ...book, id }] : []));
  const sentences: string[] = [];
  if (ids.length > 0) {
    const subject = ids.length === 1 ? `article ${ids[0]}` : `articles ${ids.join(', ')}`;
    sentences.push(
      `No body text could be retrieved for ${subject} — the full-text source returned front matter and abstract only, and no later tier recovered a copy.`,
    );
  }
  if (books.length > 0) {
    const [subject, held] =
      books.length === 1
        ? ['a whole NCBI Bookshelf book', 'its title pages and table of contents']
        : [
            `${books.length} whole NCBI Bookshelf books`,
            'their title pages and tables of contents',
          ];
    // Each as the id it was requested by, its PMID when that is another id, and its page.
    const named = books.map(({ id, pmid, url }) => {
      const notes = [
        pmid !== undefined && pmid !== id && `PMID ${pmid}`,
        url && `read it at ${url}`,
      ].filter(Boolean);
      return notes.length > 0 ? `${id} (${notes.join(', ')})` : id;
    });
    sentences.push(
      `No text could be retrieved for ${subject} — Europe PMC holds only ${held}, and no later tier recovered a copy: ${named.join('; ')}.`,
    );
  }
  const viaConvert = ids.some((id) => id.startsWith('PMC'))
    ? ' (it takes PMIDs: convert a PMCID with `pubmed_convert_ids` first)'
    : '';
  return `${sentences.join(' ')} See \`triedTiers\` on the \`unavailable\` entry for what each tier reported, and use \`pubmed_fetch_articles\` for the abstract and metadata${viaConvert}.`;
}

/** A returned executive summary, standing in for the report it summarizes. */
export interface ReportSummary {
  id: string;
  /** Why Unpaywall returned no copy of the report: its tier's outcome, then its detail. */
  unpaywall: string;
}

/**
 * Compose the notice for returned articles that are a report's executive summary, all
 * Europe PMC holds of the report. Says what Unpaywall answered, since the article has no
 * `unavailable` entry to say so: a server without that tier, or a download that failed,
 * leaves the whole report still to be found. Reports Unpaywall answered alike share one
 * clause. (#397)
 */
export function buildReportSummaryNotice(summaries: ReportSummary[]): string {
  const [subject, its, reports] =
    summaries.length === 1
      ? ['an NCBI Bookshelf report', 'its', 'report']
      : [`each of ${summaries.length} NCBI Bookshelf reports`, 'their', 'reports'];
  const named = [...Map.groupBy(summaries, (summary) => summary.unpaywall)].map(
    ([unpaywall, group]) => `${group.map(({ id }) => id).join(', ')} (${unpaywall})`,
  );
  return `Only the executive summary, not the full report, was returned for ${subject}. Europe PMC holds no more of ${its} text, and Unpaywall, which can have the full ${reports}, returned no copy: ${named.join('; ')}.`;
}

/** A Bookshelf chapter whose text is dated over a year before Europe PMC's record of it. */
export interface OlderChapterText {
  id: string;
  /** The record's `firstPublicationDate`. */
  recordDate: string;
  /** The latest date the text states, ISO to the precision deposited. */
  textDate: string;
  /** The chapter's Bookshelf page, where the current text is. */
  url?: string;
}

/**
 * Compose the notice for returned chapters whose text is over a year older than
 * their record. Europe PMC keeps serving a 2015 cancer-treatment summary under a
 * record dated 2022, and nothing else in the answer sets the two dates side by
 * side. (#382)
 */
export function buildOlderChapterTextNotice(chapters: OlderChapterText[]): string {
  const [subject, records] =
    chapters.length === 1
      ? ['an NCBI Bookshelf chapter', 'its record']
      : [`${chapters.length} NCBI Bookshelf chapters`, 'their records'];
  const named = chapters.map(({ id, textDate, recordDate, url }) => {
    const page = url ? `, current version at ${url}` : '';
    return `${id} (text dated ${textDate}, record dated ${recordDate}${page})`;
  });
  return `The text Europe PMC holds for ${subject} is over a year older than ${records} there, so it may be out of date: ${named.join('; ')}.`;
}

/**
 * Compose the notice for returned Unpaywall copies that stand in for structured text a
 * tier should have returned, each with what that tier reported: the failures in its
 * `triedTiers`, or where nothing failed, Europe PMC's miss on an open-access record.
 * Only a failure is worth repeating the call for. `undefined` when no returned article
 * is such a copy.
 */
export function buildMissedStructuredTextNotice(
  articles: readonly FulltextArticle[],
): string | undefined {
  const copies = articles.flatMap((article) => {
    if (article.source !== 'unpaywall' || !article.triedTiers) return [];
    const failed = article.triedTiers.filter((t) => t.outcome === 'service-error');
    const causes = failed.length > 0 ? failed : article.triedTiers.filter((t) => t.tier !== 'pmc');
    const reported = causes.map((t) =>
      [`${t.tier}:${t.outcome}`, t.detail?.replace(/\.$/, '')].filter(Boolean).join(', '),
    );
    return [{ id: articleDisplayId(article), failed: failed.length > 0, reported }];
  });
  if (copies.length === 0) return;
  const named = copies.map(({ id, reported }) => `${id} (${reported.join('; ')})`).join('; ');
  const retry = copies.filter(({ failed }) => failed).map(({ id }) => id);
  return `The text returned for ${named} is a best-effort Unpaywall copy, which can lack sections and tables, because PMC or Europe PMC did not return the structured text it may have.${retry.length > 0 ? ` Repeat the call for ${retry.join(', ')} to try for that text again.` : ''}`;
}

type UnextractableTableReason = NonNullable<z.infer<typeof TableSchema>['unextractableReason']>;

/** Why a table arrived with no rows, in the reader's terms. */
export const UNEXTRACTABLE_TABLE_EXPLANATIONS: Record<UnextractableTableReason, string> = {
  'cals-tgroup': 'it uses the CALS `<tgroup>` model, which this server does not extract',
  'graphic-only': 'it was deposited as an image, with no underlying markup to read',
  'no-rows': 'its markup carried no rows',
};

/** One returned table that carries no cell values, and the article it came from. */
interface UnextractableTableEntry {
  articleId: string;
  name: string;
  reason: UnextractableTableReason;
}

/**
 * Collect the returned tables that carry no cell values. Read off the articles
 * the response actually ships — after every filter and both budgets — so a table
 * the `sections` filter removed, or one belonging to a deferred article, is
 * never named as though the caller received it. (#111)
 */
export function collectUnextractableTables(articles: FulltextArticle[]): UnextractableTableEntry[] {
  const entries: UnextractableTableEntry[] = [];
  for (const article of articles) {
    if (article.source !== 'pmc') continue;
    for (const [index, table] of (article.tables ?? []).entries()) {
      const reason = table.unextractableReason;
      if (!reason) continue;
      entries.push({
        articleId: articleDisplayId(article),
        name: tableDisplayName(table, index),
        reason,
      });
    }
  }
  return entries;
}

/**
 * Compose the recovery notice for tables returned with a label and caption but
 * no cells. Without it a table-bearing response carries no response-level signal
 * that some of the numbers the caller asked for are absent — the per-table
 * `unextractableReason` only helps a reader who already went looking at that
 * table. One notice covers the whole response, aggregated across articles, the
 * way the `sections`-filter miss notice does. (#111)
 *
 * The wording turns on recoverability: nothing the caller changes produces these
 * cells, because the markup does not exist upstream. Tables the character budget
 * dropped are the opposite case — recoverable by raising `maxCharacters` — so
 * they stay with the rest of the budget accounting in {@link
 * buildTruncationNotice} rather than being mixed in here.
 */
export function buildUnextractableTablesNotice(entries: UnextractableTableEntry[]): string {
  const subject = entries.length === 1 ? '1 table was' : `${entries.length} tables were`;
  const named = entries.map((e) => `${e.name} (${e.articleId}, ${e.reason})`).join(', ');
  const reasons = [...new Set(entries.map((e) => e.reason))]
    .map((reason) => `${reason} — ${UNEXTRACTABLE_TABLE_EXPLANATIONS[reason]}`)
    .join('; ');
  return `${subject} returned with a label and caption but no cell values: ${named}. Re-calling will not recover the cells (${reasons}); see \`unextractableReason\` on each table.`;
}

/**
 * Compose the recovery notice for a budgeted response. Names what was spent and
 * where the detail lives so an agent reading only `content[]` knows the body it
 * received is partial. (#81)
 */
export function buildTruncationNotice(truncation: z.infer<typeof TruncationSchema>): string {
  const subject =
    truncation.articles.length === 1 ? '1 article' : `${truncation.articles.length} articles`;
  const omitted =
    truncation.omittedSections > 0
      ? ` ${truncation.omittedSections} section(s) were dropped once the budget ran out.`
      : '';
  // Tables are admitted after sections and only whole, so a dropped one is
  // absent rather than partial — say so, and name them: a bare count leaves the
  // reader unable to tell which numbers are missing from what they received.
  const droppedNames = truncation.articles.flatMap((a) => a.omittedTableNames ?? []);
  const omittedTables = truncation.omittedTables
    ? ` ${truncation.omittedTables} table(s) were dropped whole rather than cut mid-row: ${droppedNames.join(', ')}.`
    : '';
  // Assets are admitted last and only whole — a caption cut in half says
  // something the deposit does not — so name them on the same terms.
  const droppedAssetNames = truncation.articles.flatMap((a) => a.omittedAssetNames ?? []);
  const omittedAssets = truncation.omittedAssets
    ? ` ${truncation.omittedAssets} figure/supplementary item(s) were dropped whole rather than returned with a shortened caption or description: ${droppedAssetNames.join(', ')}.`
    : '';
  // Name only the budgets the request actually set — pointing at `maxCharacters`
  // when the caller only capped per-section sends them to a knob that is unset.
  const knobs = [
    truncation.maxCharacters !== undefined ? '`maxCharacters`' : undefined,
    truncation.maxCharactersPerSection !== undefined ? '`maxCharactersPerSection`' : undefined,
  ].filter((k): k is string => k !== undefined);
  return `Full text was shortened to fit the requested character budget: ${truncation.returnedCharacters} of ${truncation.originalCharacters} body characters returned across ${subject} in ${truncation.mode} mode.${omitted}${omittedTables}${omittedAssets} See \`truncation\` for per-article and per-section counts, and raise ${knobs.join(' or ')} or narrow \`sections\` to retrieve more.`;
}

/**
 * Compose the recovery notice for top-level sections `maxSections` cut: per
 * article, how many it kept of how many, and the sections it left out. Each is
 * named by its title alone — the term `sections` matches, which a label never
 * is — so the list doubles as the filter to re-call with; one with no title
 * goes by its label, else as an untitled section. (#268)
 */
export function buildSectionCapNotice(sectionCap: z.infer<typeof SectionCapSchema>): string {
  const kept = sectionCap.maxSections;
  const clauses = sectionCap.articles.map(({ id, omittedSections }) => {
    const titles = omittedSections.map((s) => s.title ?? s.label ?? UNTITLED_SECTION_LABEL);
    return `the first ${kept} of ${kept + omittedSections.length} top-level sections of ${id} and left out ${omittedSections.length}: ${titles.join(', ')}`;
  });
  return `\`maxSections\` (${kept}) kept ${clauses.join('; ')}. Re-call with \`sections\` set to the titles you need, or with a larger \`maxSections\`, to retrieve them; \`sectionCap\` lists them per article.`;
}

/**
 * Compose the recovery notice for identifiers past the per-call fetch limit:
 * how many were left unfetched, which ones, and where to resend them — so a
 * caller reading only `content[]` can retrieve the rest without inspecting
 * `overLimit`. (#222)
 */
export function buildOverLimitNotice(overLimit: z.infer<typeof OverLimitSchema>): string {
  const resend = overLimit.idType
    ? `Re-call pubmed_fetch_fulltext with those ids under \`${overLimit.idType}s\``
    : `Re-call pubmed_fetch_fulltext with each id under its own field (${idFieldLists(overLimit)})`;
  return `This call fetched the first ${overLimit.limit} distinct identifiers; ${overLimit.ids.length} more ${overLimit.ids.length === 1 ? 'was' : 'were'} not fetched: ${overLimit.ids.join(', ')}. ${resend}, at most ${overLimit.limit} per call, to retrieve them.`;
}

/**
 * Compose the notice for returned articles whose PDF and file links were not checked,
 * so a missing link never reads as a file PMC does not list. A lookup that failed is
 * worth repeating; XML that names no version is not, so that one points at the article
 * page. `undefined` when every article in `articles` was checked. (#381)
 */
export function buildUncheckedLinksNotice(
  articles: readonly FulltextArticle[],
  unchecked: UncheckedArticles,
): string | undefined {
  const idsFor = (reason: UncheckedReason) =>
    articles.filter((a) => unchecked.get(a) === reason).map(articleDisplayId);
  const failed = idsFor('lookup-failed');
  const unversioned = idsFor('no-version-id');
  const sentences = [
    failed.length > 0 &&
      `Links to the PDF and files could not be checked for ${failed.join(', ')}: PMC's open-data bucket gave no usable answer in time. The returned text is not affected; repeat the call to try again.`,
    unversioned.length > 0 &&
      `Links to the PDF and files were not looked up for ${unversioned.join(', ')}: the copy returned does not name the PMC version its files are kept under. Open the article at its \`pmcUrl\` to find them.`,
  ].filter(Boolean);
  return sentences.length > 0 ? sentences.join(' ') : undefined;
}
