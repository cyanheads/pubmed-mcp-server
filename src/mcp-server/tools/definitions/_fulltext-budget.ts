/**
 * @fileoverview The per-article character budget of `pubmed_fetch_fulltext`: how `maxCharacters`, `maxCharactersPerSection`, and `overflowMode` cut an article, and the ledger of what was cut.
 * @module src/mcp-server/tools/definitions/_fulltext-budget
 */

import type { z } from '@cyanheads/mcp-ts-core';
import type { ParsedPmcArticle, ParsedPmcAsset, ParsedPmcTable } from '@/services/ncbi/types.js';
import { fitWholeItems } from './_budget.js';
import {
  type ParsedSection,
  type WithAssets,
  type WithTables,
  withAssets,
  withTables,
} from './_fulltext-filter.js';
import { assetDisplayNames, tableDisplayName } from './_fulltext-names.js';
import type { SectionLedgerEntry, TruncatedArticleSchema } from './_fulltext-schemas.js';
import { outlineShares } from './_outline-shares.js';
import { isWhitespace, sliceAtWordBoundary } from './_text.js';

/** The character budget a request asked for, lifted off the parsed input. */
export interface BudgetOptions {
  maxCharacters?: number | undefined;
  maxCharactersPerSection?: number | undefined;
  overflowMode: 'truncate' | 'outline';
}

/** One article's accounting, before the stage stamps on `id` and `source`. */
type UnkeyedTruncation = Omit<z.infer<typeof TruncatedArticleSchema>, 'id' | 'source'>;

/** True when the request asked for any budget at all. Without one, every budget
 *  helper returns its input untouched so the response is byte-identical. */
function budgetRequested(budget: BudgetOptions): boolean {
  return budget.maxCharacters !== undefined || budget.maxCharactersPerSection !== undefined;
}

/** Every text field in a section subtree, in document order, own text first. */
function sectionTextFields(section: ParsedSection): string[] {
  return [section.text, ...(section.subsections ?? []).flatMap(sectionTextFields)];
}

/** Combined length of the strings given, skipping the absent ones. */
function totalLength(parts: readonly (string | undefined)[]): number {
  return parts.reduce((n, part) => n + (part?.length ?? 0), 0);
}

/**
 * Body characters a section carries — its own text plus every nested
 * subsection's. Measured off {@link sectionTextFields} rather than its own walk,
 * so the count the budget reports as `originalCharacters` is always taken over
 * exactly the fields {@link fitFields} shortens.
 */
function sectionCharacters(section: ParsedSection): number {
  return totalLength(sectionTextFields(section));
}

/**
 * Characters a table entry costs the budget: everything it renders — label,
 * caption, every cell, footnotes. The whole figure is what admitting the entry
 * spends, and a table is admitted or dropped whole, so there is no partial
 * measure to take. (#111)
 */
function tableCharacters(table: ParsedPmcTable): number {
  return totalLength([table.label, table.caption, table.footnotes, ...table.rows.flat()]);
}

/** The entries read from one `<table-wrap>`, one per `<table>` it holds. */
type TableParts = [ParsedPmcTable, ...ParsedPmcTable[]];

/**
 * Group table entries by the `<table-wrap>` they were read from — the unit the
 * budget admits, counts and names, so part of a split table is never returned as
 * though it were all of it. The parts are consecutive and repeat the wrap's `id`,
 * which is unique in its article; a wrap deposited without one is recognized by
 * its label and caption. (#362)
 */
function groupTableParts(tables: readonly ParsedPmcTable[]): TableParts[] {
  const isSameWrap = (a: ParsedPmcTable, b: ParsedPmcTable) =>
    a.id !== undefined || b.id !== undefined
      ? a.id === b.id
      : (a.label ?? a.caption) !== undefined && a.label === b.label && a.caption === b.caption;

  const groups: TableParts[] = [];
  for (const table of tables) {
    const open = groups.at(-1);
    if (open && isSameWrap(open[0], table)) open.push(table);
    else groups.push([table]);
  }
  return groups;
}

/**
 * Characters an asset costs the budget: the text it carries — label, caption,
 * alt text, long description, and the `href` pointer. Positional metadata is
 * excluded, exactly as {@link tableCharacters} excludes `sectionTitle` and `id`:
 * it places the asset rather than being content the caller asked for. An asset
 * is admitted or dropped whole — a caption cut in half is a caption that says
 * something else — so there is no partial measure to take. (#130, #372)
 */
function assetCharacters(asset: ParsedPmcAsset): number {
  return totalLength([
    asset.label,
    asset.caption,
    asset.altText,
    asset.longDescription,
    asset.href,
  ]);
}

/**
 * Admit tables, then assets, in document order until the allowance is spent,
 * then drop the rest whole and name them. The split is {@link fitWholeItems}'s
 * prefix cut, the same one `maxResponseCharacters` applies to whole articles.
 *
 * Admission stops at the first entry that does not fit rather than skipping past
 * it to a smaller one further down: the returned set stays a document-order
 * prefix, so a caller reading it knows where the response stopped instead of
 * receiving a late entry with nothing saying the earlier ones exist. An entry
 * that does not fit is never cut either — half a grid reads as a complete table
 * carrying values that were never deposited, the defect the table extraction
 * exists to fix, and half a caption says something the deposit does not.
 * (#111, #130)
 */
function fitWholeNamed<T>(
  items: readonly T[],
  allowance: number,
  measure: (item: T) => number,
  name: (item: T, index: number) => string,
): { kept: T[]; omittedNames: string[]; spent: number } {
  const fit = fitWholeItems(items, allowance, measure);
  return {
    kept: fit.kept,
    omittedNames: fit.deferred.map((item, i) => name(item, fit.kept.length + i)),
    spent: fit.keptCharacters,
  };
}

/**
 * True when the budget emptied a node that had text — which `truncate` mode
 * drops, at any depth, and `outline` mode keeps as a heading-only entry. A node
 * that never carried text is kept either way: there was nothing to cut.
 */
export function isBudgetEmptied(entry: SectionLedgerEntry): boolean {
  return entry.returnedCharacters === 0 && entry.originalCharacters > 0;
}

/**
 * Sections and subsections `truncate` mode dropped, read off the ledger. A
 * dropped node counts once and takes its subtree with it, so its subsections
 * are not counted again. Shared by the budget pass and the deferral roll-back
 * so both count by one rule. (#81, #143)
 */
export function countDroppedSections(
  entries: readonly SectionLedgerEntry[],
  mode: 'truncate' | 'outline',
): number {
  if (mode !== 'truncate') return 0;
  return entries.reduce(
    (n, entry) =>
      n + (isBudgetEmptied(entry) ? 1 : countDroppedSections(entry.subsections ?? [], mode)),
    0,
  );
}

/**
 * Rebuild a section subtree from `fitted` — one entry per node, in the document
 * order {@link sectionTextFields} produced them, `cursor` walking the flat list
 * across the whole subtree — together with its ledger entry.
 *
 * In `truncate` mode a node the budget emptied is dropped (`kept` is absent) at
 * every depth, where only a top-level section used to be: a subsection left as
 * a heading over nothing is a stub, not content. `outline` mode keeps it, and
 * `format()` marks it. The entry lists its subsections only when this node was
 * shortened, which is where they say something a whole section's entry does
 * not. (#81, #143)
 */
function fitSectionTree(
  section: ParsedSection,
  fitted: string[],
  cursor: { i: number },
  mode: 'truncate' | 'outline',
): { entry: SectionLedgerEntry; kept?: ParsedSection } {
  const text = fitted[cursor.i++] ?? '';
  const children = (section.subsections ?? []).map((sub) =>
    fitSectionTree(sub, fitted, cursor, mode),
  );
  const originalCharacters = sectionCharacters(section);
  const returnedCharacters = children.reduce(
    (n, child) => n + child.entry.returnedCharacters,
    text.length,
  );
  const truncated = returnedCharacters < originalCharacters;
  const entry: SectionLedgerEntry = {
    ...(section.title !== undefined && { title: section.title }),
    ...(section.label !== undefined && { label: section.label }),
    originalCharacters,
    returnedCharacters,
    truncated,
    ...(truncated && children.length > 0 && { subsections: children.map((c) => c.entry) }),
  };
  if (mode === 'truncate' && isBudgetEmptied(entry)) return { entry };

  const { subsections: _replaced, ...rest } = section;
  const subsections = children.flatMap((child) => (child.kept ? [child.kept] : []));
  return {
    entry,
    kept: { ...rest, text, ...(subsections.length > 0 && { subsections }) },
  };
}

/**
 * Shorten an ordered list of text fields so their combined length fits
 * `allowance` — `truncate` mode's fill inside one section. Fields are filled in
 * order, so earlier fields survive whole — the section's own text before its
 * subsections — and the first field that does not fit is cut at the last word
 * boundary inside what is left, or emptied when what is left cannot hold its
 * first word ({@link sliceWholeWords}). Every field after that cut is past it and
 * returns empty, the way a top-level section past the budget does, even when
 * the cut left a few characters unspent: handing those on would open the next
 * subsection with a fragment of its first word. (#143)
 *
 * No marker is appended, so the reported `returnedCharacters` is exact;
 * `format()` carries the human-visible note. Counts are measured off the
 * returned text, never off the allowance, which stays a ceiling. (#93)
 */
function fitFields(fields: string[], allowance: number): string[] {
  let remaining = Math.max(allowance, 0);
  return fields.map((text) => {
    if (text.length <= remaining) {
      remaining -= text.length;
      return text;
    }
    const kept = sliceWholeWords(text, remaining);
    remaining = 0;
    return kept;
  });
}

/** A word starting after whitespace — what makes a field prose rather than one token. */
const LATER_WORD_RE = /\s\S/;

/**
 * {@link sliceAtWordBoundary} for section text, which never returns part of a
 * word of prose. When the allowance cannot hold the field's first word — a few
 * characters a cut left over, or a cap smaller than that word — prose comes back
 * empty, so the budget pass drops it in `truncate` mode or keeps the heading in
 * `outline` mode, and its characters count as cut. A field that is one unbroken
 * token, such as a sequence or a URL, keeps the hard-cut prefix: no allowance
 * short of the whole field could ever end it on a boundary. (#271)
 */
function sliceWholeWords(text: string, allowance: number): string {
  const kept = sliceAtWordBoundary(text, allowance);
  // A word-boundary cut always stops before whitespace; one that stops inside
  // a run of non-whitespace is the hard cut.
  const hardCut = kept.length > 0 && !isWhitespace(text, kept.length);
  return hardCut && LATER_WORD_RE.test(text.slice(kept.length)) ? '' : kept;
}

/**
 * The shortest excerpt `outline` mode cuts a part down to. A first sentence in
 * PMC body sections runs about 100 characters at its shortest quartile, so an
 * excerpt this long reads as a sentence or a whole clause rather than a fragment
 * such as "Data available on". (#252)
 */
const OUTLINE_MIN_EXCERPT_CHARACTERS = 100;

/**
 * The excerpt floor a request's `outline` budget applies: 100 characters, or
 * `maxCharactersPerSection` when that is lower — a per-section cap is the
 * excerpt the caller asked for, which the floor never empties. (#252)
 */
function outlineFloor(budget: BudgetOptions): number {
  return Math.min(
    OUTLINE_MIN_EXCERPT_CHARACTERS,
    budget.maxCharactersPerSection ?? OUTLINE_MIN_EXCERPT_CHARACTERS,
  );
}

/**
 * `outline` mode's fill inside one section: its own text and each subsection
 * subtree split `allowance` by {@link outlineShares}, the way top-level
 * sections split `maxCharacters`, and each subtree splits its share again one
 * level down. Returns the shortened fields in {@link sectionTextFields} order
 * for {@link fitSectionTree}. A cut ends at the last word boundary inside its
 * share. (#252)
 */
function fitOutlineFields(section: ParsedSection, allowance: number, floor: number): string[] {
  const subsections = section.subsections ?? [];
  const [own = 0, ...subShares] = outlineShares(
    [section.text.length, ...subsections.map(sectionCharacters)],
    allowance,
    floor,
  );
  return [
    sliceWholeWords(section.text, own),
    ...subsections.flatMap((sub, i) => fitOutlineFields(sub, subShares[i] ?? 0, floor)),
  ];
}

/**
 * Decide how many characters each top-level section may keep.
 *
 * `truncate` fills sections greedily in document order: early sections keep
 * their full text and sections reached after the budget is spent get nothing.
 * `outline` spreads `maxCharacters` across every section instead, by
 * {@link outlineShares}, so each heading survives with an excerpt of at least
 * the floor — or with none — rather than the budget being consumed by the first
 * sections. `maxCharactersPerSection` caps each section under either mode.
 */
function allotSectionBudgets(sizes: number[], budget: BudgetOptions): number[] {
  const perSection = budget.maxCharactersPerSection;
  const total = budget.maxCharacters;

  if (budget.overflowMode === 'outline' && total !== undefined) {
    return outlineShares(
      sizes.map((size) => Math.min(perSection ?? size, size)),
      total,
      outlineFloor(budget),
    );
  }

  let remaining = total ?? sizes.reduce((sum, size) => sum + size, 0);
  return sizes.map((size) => {
    const allowance = Math.min(perSection ?? size, size, remaining);
    remaining -= allowance;
    return allowance;
  });
}

/**
 * Apply the character budget to a JATS article's body. Runs as a pure
 * post-processing pass after `applyPmcFilters`, so `sections` / `maxSections` /
 * `includeReferences` / `includeTables` and the empty-body signals they feed are
 * unaffected. Titles, abstracts, identifiers, and references are never counted
 * or cut — the budget spends on body text and table content, keeping every
 * article citable.
 *
 * Body sections are served first, then tables, then assets, then back-matter
 * sections, each spending what `maxCharacters` has left, in document order. A
 * table or asset that does not fit is dropped whole and counted, never
 * truncated into a partial grid or a caption cut short, and the parts of a split
 * table are kept or dropped as one (#362). Back matter comes last
 * so it never displaces a table or figure: it is shortened or dropped the way
 * body sections are, from whatever the rest left. The first `bodySections`
 * entries of `article.sections` are the body; spend order aside, `sections` and
 * the ledger stay in document order. With no `maxCharacters` — a bare
 * `maxCharactersPerSection` request — nothing bounds the tables or assets and
 * every entry is kept. (#111, #130, #206)
 *
 * Returns the article untouched (same object identity) when no budget was
 * requested or nothing exceeded it. A section or subsection left with zero
 * characters is dropped in `truncate` mode and counted as omitted; `outline`
 * keeps it as a heading-only entry. Dropped nodes still appear in the accounting
 * so the caller can see which headings exist. (#81, #143)
 */
export function applyPmcBudget<
  T extends { sections: ParsedPmcArticle['sections'] } & WithTables & WithAssets,
>(
  article: T,
  budget: BudgetOptions,
  bodySections: number,
): { article: T; omittedSections: number; truncation?: UnkeyedTruncation } {
  const tables = article.tables ?? [];
  const assets = article.assets ?? [];
  if (
    !budgetRequested(budget) ||
    (article.sections.length === 0 && tables.length === 0 && assets.length === 0)
  ) {
    return { article, omittedSections: 0 };
  }

  const sizes = article.sections.map(sectionCharacters);
  const tablesOriginal = tables.reduce((sum, table) => sum + tableCharacters(table), 0);
  const assetsOriginal = assets.reduce((sum, asset) => sum + assetCharacters(asset), 0);
  const originalCharacters =
    sizes.reduce((sum, size) => sum + size, 0) + tablesOriginal + assetsOriginal;

  const kept: ParsedPmcArticle['sections'] = [];
  const sectionReports: SectionLedgerEntry[] = [];
  let returnedCharacters = 0;

  // Each stage spends whatever `maxCharacters` has left. A bare per-section
  // budget sets no total, so nothing bounds the tables or assets.
  const remainingAllowance = () =>
    budget.maxCharacters === undefined
      ? Number.POSITIVE_INFINITY
      : Math.max(budget.maxCharacters - returnedCharacters, 0);

  const fitSections = (sections: ParsedSection[], total: number | undefined) => {
    const allowances = allotSectionBudgets(sections.map(sectionCharacters), {
      ...budget,
      maxCharacters: total,
    });
    sections.forEach((section, i) => {
      const allowance = allowances[i] ?? 0;
      const fitted =
        budget.overflowMode === 'outline'
          ? fitOutlineFields(section, allowance, outlineFloor(budget))
          : fitFields(sectionTextFields(section), allowance);
      const fit = fitSectionTree(section, fitted, { i: 0 }, budget.overflowMode);
      returnedCharacters += fit.entry.returnedCharacters;
      sectionReports.push(fit.entry);
      if (fit.kept) kept.push(fit.kept);
    });
  };

  fitSections(article.sections.slice(0, bodySections), budget.maxCharacters);

  const fittedTables = fitWholeNamed(
    groupTableParts(tables),
    remainingAllowance(),
    (parts) => parts.reduce((sum, part) => sum + tableCharacters(part), 0),
    ([first], index) => tableDisplayName(first, index),
  );
  returnedCharacters += fittedTables.spent;
  const omittedTables = fittedTables.omittedNames.length;

  const assetNames = assetDisplayNames(assets);
  const fittedAssets = fitWholeNamed(
    assets,
    remainingAllowance(),
    assetCharacters,
    (_asset, index) => assetNames[index] ?? '',
  );
  returnedCharacters += fittedAssets.spent;
  const omittedAssets = fittedAssets.omittedNames.length;

  fitSections(
    article.sections.slice(bodySections),
    budget.maxCharacters === undefined ? undefined : remainingAllowance(),
  );
  const omittedSections = countDroppedSections(sectionReports, budget.overflowMode);

  if (
    returnedCharacters === originalCharacters &&
    omittedSections === 0 &&
    omittedTables === 0 &&
    omittedAssets === 0
  ) {
    return { article, omittedSections: 0 };
  }

  return {
    article: withAssets(
      withTables({ ...article, sections: kept }, fittedTables.kept.flat()),
      fittedAssets.kept,
    ),
    omittedSections,
    truncation: {
      originalCharacters,
      returnedCharacters,
      sections: sectionReports,
      ...(omittedTables > 0 && {
        omittedTables,
        omittedTableNames: fittedTables.omittedNames,
      }),
      ...(omittedAssets > 0 && {
        omittedAssets,
        omittedAssetNames: fittedAssets.omittedNames,
      }),
    },
  };
}

/**
 * Apply the character budget to an Unpaywall body. That body is one
 * unstructured blob — HTML-as-Markdown or PDF-as-text — so only `maxCharacters`
 * applies, and `outline` mode has no headings to preserve and behaves like
 * `truncate`. The cut ends at a word boundary, as a section cut does. (#81, #143)
 */
export function applyContentBudget(
  content: string,
  budget: BudgetOptions,
): { content: string; truncation?: UnkeyedTruncation } {
  const cap = budget.maxCharacters;
  if (cap === undefined || content.length <= cap) return { content };
  const kept = sliceAtWordBoundary(content, cap);
  return {
    content: kept,
    truncation: { originalCharacters: content.length, returnedCharacters: kept.length },
  };
}
