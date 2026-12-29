/**
 * @fileoverview The `sections` filter, table and asset filters, and the `maxSections` cap of `pubmed_fetch_fulltext`, applied to one parsed PMC article.
 * @module src/mcp-server/tools/definitions/_fulltext-filter
 */

import type { z } from '@cyanheads/mcp-ts-core';
import { matchedSubjects, subjectKey } from '@/services/ncbi/parsing/section-subjects.js';
import type { ParsedPmcArticle, ParsedPmcAsset, ParsedPmcTable } from '@/services/ncbi/types.js';
import { formatHeading } from './_fulltext-names.js';
import { type CappedSectionSchema, MAX_SECTION_DEPTH } from './_fulltext-schemas.js';
import { hasVisibleText } from './_visible-text.js';

/**
 * The `sections` filter's matching rule for one heading: a lower-cased term
 * matches when it is a substring of the heading, case-insensitively. The heading
 * is lower-cased once, however many terms it is tested against.
 */
function sectionTitleMatcher(title: string): (lowerTerm: string) => boolean {
  const lowered = title.toLowerCase();
  return (lowerTerm) => lowered.includes(lowerTerm);
}

/**
 * A `sections` filter as it applies to one article. Each term reads headings
 * first: only one that matches no title anywhere in the article is tried against
 * the subjects its sections are about, so a term with a heading to match selects by
 * headings alone. The title of a statement that prints none (see `suppliedTitle`) is
 * no heading the article has: a term it matches selects by it only when it names no
 * subject, so `funding statement` finds eLife's grants, headed `Funding Information`,
 * beside the statement titled so. (#374, #379, #380)
 */
interface SectionFilter {
  /** Terms that begin a name of a section's subject, in {@link subjectKey} form. */
  subjectTerms: string[];
  /** Terms that match a title, lower-cased. */
  titleTerms: string[];
  /** Terms that match neither anywhere in the article, as given. */
  unmatched: string[];
}

/**
 * Sort the terms of a `sections` filter by what each matches in one article,
 * read on the whole of it, back matter included, at every depth and before
 * `maxSections` slices it: a term whose only match the cap cut counts as
 * matched, and `sectionCap` names that cut. (#298, #374)
 */
function resolveSectionFilter(sections: ParsedSection[], terms: string[]): SectionFilter {
  const headings: ((lowerTerm: string) => boolean)[] = [];
  const suppliedTitles: ((lowerTerm: string) => boolean)[] = [];
  const subjects = new Set<string>();
  const collect = (nodes: ParsedSection[]) => {
    for (const section of nodes) {
      if (section.title !== undefined)
        (section.suppliedTitle ? suppliedTitles : headings).push(
          sectionTitleMatcher(section.title),
        );
      for (const name of section.subjects ?? []) subjects.add(name);
      collect(section.subsections ?? []);
    }
  };
  collect(sections);

  const subjectNames = [...subjects];
  const filter: SectionFilter = { subjectTerms: [], titleTerms: [], unmatched: [] };
  for (const term of terms) {
    const lowerTerm = term.toLowerCase();
    const subjectTerm = subjectKey(term);
    if (headings.some((matches) => matches(lowerTerm))) filter.titleTerms.push(lowerTerm);
    else if (matchedSubjects(subjectNames, [subjectTerm]).length > 0)
      filter.subjectTerms.push(subjectTerm);
    else if (suppliedTitles.some((matches) => matches(lowerTerm)))
      filter.titleTerms.push(lowerTerm);
    else filter.unmatched.push(term);
  }
  return filter;
}

/** Whether the filter selects a section by its own title or a subject it is about. */
function matchesSection(section: ParsedSection, filter: SectionFilter): boolean {
  return (
    (section.title !== undefined && filter.titleTerms.some(sectionTitleMatcher(section.title))) ||
    matchedSubjects(section.subjects, filter.subjectTerms).length > 0
  );
}

/**
 * Split a `sections` filter into the terms it filters on and the paths of its
 * blank elements. An exactly-empty element is skipped — form clients send one
 * for a field left untouched — so `[""]` filters on nothing and `["Methods", ""]`
 * on Methods alone. An element with no visible character (`hasVisibleText`)
 * names no heading — as a substring, a single space matches every multi-word
 * title and a zero-width space usually none — so it is reported by its index
 * (`sections.1`) instead. A kept term is trimmed of surrounding whitespace, so
 * `[" Methods"]` matches what `["Methods"]` does — as a substring, a padded
 * term misses every heading the padding does not happen to fit. Whitespace
 * inside a term and every other character are matched literally. (#186)
 */
export function splitSectionFilter(sections: string[] = []): { blank: string[]; terms: string[] } {
  const blank: string[] = [];
  const terms: string[] = [];
  for (const [index, term] of sections.entries()) {
    if (term === '') continue;
    if (hasVisibleText(term)) terms.push(term.trim());
    else blank.push(`sections.${index}`);
  }
  return { blank, terms };
}

/**
 * Prune a section tree to the branches a `sections` filter selects, matching
 * titles, and the subjects sections are about, at every nesting depth rather than
 * the top level alone. (#126, #374, #379)
 *
 * A section that matches is returned whole — object identity
 * included, so an unfiltered subtree is never rebuilt. A section kept only
 * because a descendant matched becomes a breadcrumb: its `title` and `label`
 * survive so the match can be placed in the document, its own `text` is cleared
 * because the caller filtered that prose away, and it carries just the matching
 * branch of its subsections. Promoting the match to the top level instead would
 * make `maxSections` — which caps genuine top-level sections — count nested
 * content as top-level.
 */
function pruneSections(sections: ParsedSection[], filter: SectionFilter): ParsedSection[] {
  const kept: ParsedSection[] = [];
  for (const section of sections) {
    if (matchesSection(section, filter)) {
      kept.push(section);
      continue;
    }
    const subsections = pruneSections(section.subsections ?? [], filter);
    if (subsections.length > 0) kept.push({ ...section, text: '', subsections });
  }
  return kept;
}

/** The part of a table or asset that places it: the sections around it. */
type Placed = Pick<ParsedPmcTable, 'enclosing'>;

/**
 * Whether a table or asset sits in a section the filter selected, given the tree
 * the filter left: one of the sections around it is a section that matched,
 * which comes back with everything beneath it. Told by the section itself, never
 * its title, since papers repeat a title: a subsection of Results is often headed
 * as one of Methods is, and every unheaded `<notes>` is titled `Notes`. Breadcrumb
 * ancestors are left out: their own text was cleared because the caller did not
 * ask for it, and a table sitting in one was not asked for either. Read off the
 * *pruned* tree, so a top-level section the `maxSections` slice removed
 * contributes nothing. (#111, #374)
 */
function inSelectedSection(
  sections: ParsedSection[],
  filter: SectionFilter,
): (item: Placed) => boolean {
  const matched = new Set<ParsedSection>();
  const walk = (nodes: ParsedSection[]) => {
    for (const section of nodes) {
      if (matchesSection(section, filter)) matched.add(section);
      else walk(section.subsections ?? []);
    }
  };
  walk(sections);
  return ({ enclosing = [] }) => enclosing.some((section) => matched.has(section));
}

/** A table or asset as it is returned, without the sections it was filtered by. (#374) */
function withoutEnclosing<T extends Placed>({ enclosing: _, ...item }: T) {
  return item;
}

/** An asset as it is returned, without what only the filters read. (#374, #387) */
function returnedAsset({ otherMarkers: _, ...asset }: ParsedPmcAsset): ParsedPmcAsset {
  return withoutEnclosing(asset);
}

export interface PmcFilterOptions {
  includeAssets: boolean;
  includeReferences: boolean;
  includeTables: boolean;
  maxSections?: number | undefined;
  sections?: string[] | undefined;
}

/** One section, body or back matter, at any nesting level, as the parser produces it. */
export type ParsedSection = ParsedPmcArticle['sections'][number];

/**
 * Render a section subtree as text blocks, in document order: each section's
 * heading on its own line above its text. Used for the levels past
 * {@link MAX_SECTION_DEPTH}, which have no node of their own to live in. (#112)
 */
function flattenSectionText(section: ParsedSection): string[] {
  const heading = section.title ? formatHeading(section.label, section.title) : undefined;
  const block = [heading, section.text].filter(Boolean).join('\n');
  return [...(block ? [block] : []), ...(section.subsections ?? []).flatMap(flattenSectionText)];
}

/**
 * Clamp a section tree to the depth the output schema declares. A section at the
 * deepest level absorbs its descendants into its own text instead of carrying
 * them as subsections the schema would strip on validation — silently, from both
 * `structuredContent` and `content[]`. Every section also loses its `subjects` and
 * `suppliedTitle`, which only the filter reads. (#112, #374, #380)
 */
function clampSectionDepth(sections: ParsedSection[], depth = 1): ParsedSection[] {
  return sections.map(({ subjects: _, suppliedTitle: _supplied, ...section }) => {
    const subsections = section.subsections;
    if (!subsections?.length) return section;
    if (depth < MAX_SECTION_DEPTH) {
      return { ...section, subsections: clampSectionDepth(subsections, depth + 1) };
    }
    const { subsections: _dropped, ...rest } = section;
    const tail = subsections.flatMap(flattenSectionText);
    return { ...rest, text: [section.text, ...tail].filter(Boolean).join('\n\n') };
  });
}

/** Anything carrying the optional table list — the article, before or after filtering. */
export type WithTables = { tables?: ParsedPmcTable[] | undefined };

/**
 * Replace an article's table list, dropping the field entirely when nothing is
 * left. An empty array would read as "this article has no tables", which is the
 * one thing an absent field already says and a filtered-to-nothing list does
 * not mean.
 */
export function withTables<T extends WithTables>(article: T, tables: ParsedPmcTable[]): T {
  const { tables: _replaced, ...rest } = article;
  return (tables.length > 0 ? { ...rest, tables } : rest) as T;
}

/**
 * Narrow the table list to what the request asked for. `includeTables: false`
 * is the wholesale off switch. An active `sections` filter narrows tables with
 * it, by `selected` (see {@link inSelectedSection}): a table survives when a
 * section around it did — body, back matter or appendix alike — and one in no
 * section, such as a `<floats-group>` deposit, is dropped because the caller
 * asked for named headings and it belongs to none.
 * With no `sections` filter every table is returned. (#111)
 */
function applyTableFilters(
  article: ParsedPmcArticle,
  includeTables: boolean,
  selected: ((table: Placed) => boolean) | undefined,
): ParsedPmcArticle {
  if (!article.tables?.length) return article;
  const tables = includeTables ? article.tables : [];
  const kept = selected ? tables.filter(selected) : tables;
  return withTables(article, kept.map(withoutEnclosing));
}

/** Anything carrying the optional asset list — the article, before or after filtering. */
export type WithAssets = { assets?: ParsedPmcAsset[] | undefined };

/**
 * Replace an article's asset list, dropping the field entirely when nothing is
 * left — the same rule {@link withTables} follows, and for the same reason: an
 * empty array claims the article deposits no figures, which a filtered-to-nothing
 * list does not mean.
 */
export function withAssets<T extends WithAssets>(article: T, assets: ParsedPmcAsset[]): T {
  const { assets: _replaced, ...rest } = article;
  return (assets.length > 0 ? { ...rest, assets } : rest) as T;
}

/**
 * The positional marker the parser leaves in section text where an asset was
 * lifted out — `[Figure: Fig. 1]`, `[Supplementary: Table S3]`, or the bare
 * `[Figure]` / `[Supplementary]` when the deposit carries no label.
 *
 * Mirrors `markerText` in `pmc-article-parser.ts`, which is the only producer.
 * The two must stay byte-identical: this is what {@link stripAssetMarkers}
 * removes, and a marker built any other way would leave the real one in place.
 * Derived per asset rather than matched as a pattern, so prose that happens to
 * carry a bracketed word is never touched. (#130)
 */
function assetMarkerText(asset: ParsedPmcAsset): string {
  const kind = asset.assetType === 'figure' ? 'Figure' : 'Supplementary';
  return asset.label ? `[${kind}: ${asset.label}]` : `[${kind}]`;
}

/**
 * Remove every marker in `markers` from one text field and close the gap it
 * leaves: trailing whitespace on a line the marker ended, and the blank line a
 * marker that stood alone as its own block leaves behind.
 */
function stripAssetMarkers(text: string, markers: readonly string[]): string {
  if (!text) return text;
  let out = text;
  for (const marker of markers) out = out.split(marker).join('');
  if (out === text) return text;
  return out
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/, ''))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Strip asset markers from a section and every subsection beneath it. */
function sectionWithoutMarkers(section: ParsedSection, markers: readonly string[]): ParsedSection {
  const text = stripAssetMarkers(section.text, markers);
  const subsections = section.subsections?.map((sub) => sectionWithoutMarkers(sub, markers));
  if (text === section.text && subsections === undefined) return section;
  return { ...section, text, ...(subsections && { subsections }) };
}

/**
 * Narrow the asset list to what the request asked for, mirroring {@link
 * applyTableFilters}: `includeAssets: false` is the wholesale off switch, and an
 * active `sections` filter keeps an asset whose section survived while dropping
 * one in no section at all — a `<floats-group>` deposit — since the caller asked
 * for named headings and it belongs to none. A supplementary file linked from several
 * sections is in each of them. (#387)
 *
 * Where it goes beyond the table counterpart: turning assets off also removes the
 * positional markers the parser left in the section text. The marker is the
 * lift's anchor, and without the array to resolve it against it points at
 * nothing. Prose-shaped blocks — lists, quotes, formulae — are section text
 * rather than assets and this switch never touches them. (#130)
 */
function applyAssetFilters(
  article: ParsedPmcArticle,
  includeAssets: boolean,
  selected: ((asset: Placed) => boolean) | undefined,
): ParsedPmcArticle {
  const assets = article.assets;
  if (!assets?.length) return article;

  if (!includeAssets) {
    const markers = [
      ...new Set(
        assets.flatMap((asset) => [assetMarkerText(asset), ...(asset.otherMarkers ?? [])]),
      ),
    ];
    return withAssets(
      { ...article, sections: article.sections.map((s) => sectionWithoutMarkers(s, markers)) },
      [],
    );
  }
  const kept = selected ? assets.filter(selected) : assets;
  return withAssets(article, kept.map(returnedAsset));
}

/**
 * The top-level sections the `sections` filter and the `maxSections` slice
 * select, in order, and the ones the slice cut — the filter's selection past the
 * cap, so a section the filter excluded is never among them. Both act on each
 * top-level section independently or cut a prefix, so applied to the body alone
 * `kept` is exactly the body prefix of what it is for body plus back matter —
 * which is how {@link applyPmcFilters} finds where the back matter starts.
 * (#268)
 */
function selectSections(
  sections: ParsedSection[],
  filter: SectionFilter | undefined,
  maxSections: number | undefined,
): { kept: ParsedSection[]; pastCap: ParsedSection[] } {
  const pruned = filter ? pruneSections(sections, filter) : sections;
  if (maxSections === undefined) return { kept: pruned, pastCap: [] };
  return { kept: pruned.slice(0, maxSections), pastCap: pruned.slice(maxSections) };
}

/** A top-level section `maxSections` cut, named the way the truncation ledger names one. */
type CappedSection = z.infer<typeof CappedSectionSchema>;

/** Name each section the cap cut by its own title and label, in document order. (#268) */
function cappedSections(pastCap: ParsedSection[]): CappedSection[] {
  return pastCap.map((section) => ({
    ...(section.title !== undefined && { title: section.title }),
    ...(section.label !== undefined && { label: section.label }),
  }));
}

/**
 * How a `sections` filter missed in one article: no term matched there, so the
 * filter emptied it (`all`), or some terms matched and these did not (`some`).
 * (#80, #298)
 */
export type SectionFilterMiss = { kind: 'all' } | { kind: 'some'; terms: string[] };

/** A {@link SectionFilterMiss} under the id the article is reported by. */
export type ArticleSectionFilterMiss = SectionFilterMiss & { id: string };

/**
 * How the `sections` filter missed in an article, or `undefined` when every term
 * matched. A term that matched keeps at least one section, so only a filter with
 * none leaves the article empty: `maxSections` carries a `.min(1)` floor. (#80,
 * #206, #298)
 */
function sectionFilterMiss({
  subjectTerms,
  titleTerms,
  unmatched,
}: SectionFilter): SectionFilterMiss | undefined {
  if (unmatched.length === 0) return;
  return subjectTerms.length + titleTerms.length === 0
    ? { kind: 'all' }
    : { kind: 'some', terms: unmatched };
}

/** One article as the request's filters leave it, and what they did to it. */
interface FilteredPmcArticle {
  article: ParsedPmcArticle;
  /**
   * How many leading entries of the filtered `sections` are body sections, the
   * rest being back matter. The depth clamp maps sections one to one, so the
   * count holds for the article returned. (#206)
   */
  bodySectionCount: number;
  /** Set when a term of the `sections` filter matched nothing in the article. */
  filterMiss: SectionFilterMiss | undefined;
  /** The top-level sections `maxSections` cut, named for `sectionCap`. (#268) */
  pastCap: CappedSection[];
}

/**
 * Append the back matter, apply the requested section/reference/table/asset
 * filters, then clamp the section tree to the depth the output schema carries.
 * All of it runs here so every path producing a `pmc` article — PMC EFetch and
 * the Europe PMC stage — shares one shape, and the budget helpers downstream
 * count the text that will actually survive validation. The `sections` filter is
 * resolved once, on the whole article, so the sections, tables, assets, body
 * count and miss all follow one reading of its terms. (#112, #374)
 *
 * Order is load-bearing. Tables and assets are matched against the section tree
 * *after* the filter and the `maxSections` slice, so they narrow with exactly
 * what the response returns, and *before* `clampSectionDepth`, which rebuilds
 * every section and folds those past {@link MAX_SECTION_DEPTH} into a parent's
 * text, leaving none for a table or figure to be matched by. Stripping
 * the asset markers also has to precede the clamp, or a marker in a folded-away
 * section survives in the text it was folded into. (#111, #130)
 */
export function applyPmcFilters(
  parsed: ParsedPmcArticle,
  filters: PmcFilterOptions,
): FilteredPmcArticle {
  const whole = withBackMatter(parsed);
  const filter = filters.sections?.length
    ? resolveSectionFilter(whole.sections, filters.sections)
    : undefined;
  const { kept, pastCap } = selectSections(whole.sections, filter, filters.maxSections);
  const selected = filter && inSelectedSection(kept, filter);

  let out: ParsedPmcArticle = { ...whole, sections: kept };
  if (!filters.includeReferences) {
    const { references: _, ...rest } = out;
    out = rest as ParsedPmcArticle;
  }
  out = applyTableFilters(out, filters.includeTables, selected);
  out = applyAssetFilters(out, filters.includeAssets, selected);
  return {
    article: { ...out, sections: clampSectionDepth(out.sections) },
    bodySectionCount: selectSections(parsed.sections, filter, filters.maxSections).kept.length,
    filterMiss: filter && sectionFilterMiss(filter),
    pastCap: cappedSections(pastCap),
  };
}

/**
 * True when the upstream JATS carried no body sections at all — front matter and
 * abstract only. Publishers that block full-text XML download still return an
 * `<article>` with a populated `<front>`, so the parsed article looks like a hit
 * while carrying nothing to read. Distinct from a {@link SectionFilterMiss},
 * which needs a non-empty pre-filter body: the two never overlap. Evaluated
 * against the *pre-filter* article so a `sections` filter can't be mistaken for
 * an upstream absence, and before {@link withBackMatter}, so acknowledgments, a
 * data-availability note or a funding statement alone — in `<back>`, in `<front>` or
 * in its metadata — are no body and the chain still moves on to the next tier. (#86,
 * #206, #340, #380)
 */
export function isBodylessArticle(parsed: ParsedPmcArticle): boolean {
  return parsed.sections.length === 0;
}

/**
 * The parsed article with its back-matter sections — the publisher's front
 * `<notes>`, then the statements in the article's metadata, last among them —
 * appended after the body ones, where every filter, slice, and budget downstream
 * treats them as ordinary sections, and with no `backSections` field of its own left
 * to reach the output. (#206, #340, #380)
 */
function withBackMatter({ backSections, ...article }: ParsedPmcArticle): ParsedPmcArticle {
  return backSections ? { ...article, sections: [...article.sections, ...backSections] } : article;
}
