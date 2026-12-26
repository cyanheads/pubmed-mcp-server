/**
 * @fileoverview Full-text fetch tool. Resolves full-text articles through a
 * three-stage chain: NCBI PMC EFetch → Europe PMC `fullTextXML` → Unpaywall.
 * Accepts three input fields, alone or together, naming at most 50 distinct
 * identifiers between them. The first 10 in routing order are fetched; the rest
 * are returned unfetched in `overLimit`, before any upstream request:
 *
 *   - `pmcids` — fetch directly by PMC ID, once per record however it is
 *     spelled (`PMC123`, `pmc123`, `123`, zero-padded `PMC0123`), and reported
 *     in `PMC<digits>` form. Articles not in PMC fall through to EPMC by PMC ID,
 *     then to Unpaywall when the DOI is available.
 *   - `pmids` — resolve PMID → PMCID via PMC ID Converter, then run the chain.
 *     A zero-padded PMID runs as the PMID it spells; `unavailable[]` and
 *     `deferred.ids` report it as the caller wrote it.
 *   - `dois` — resolve DOI → PMCID via the PMC ID Converter (mirroring `pmids`),
 *     then run the chain. DOIs with no PMC counterpart fall through to EPMC
 *     search-by-DOI → fullTextXML, then Unpaywall (EPMC-only OA, preprints).
 *     DOIs are case-insensitive: every casing of one DOI runs the chain once,
 *     and `unavailable[]` reports each casing as the caller wrote it. A DOI link
 *     or `doi:` form is read as its bare DOI before any of this, so the bare DOI
 *     is the spelling reported. (#299)
 *
 * The singular `pmcid`, `pmcId`, `pmid`, and `doi` are unadvertised aliases of
 * these fields, and a lone string under any of them reads as a one-element
 * array. (#221)
 *
 * Routing runs `pmcids`, then `pmids`, then `dois`. Every tier keys its work on
 * the record — PMC on the PMCID, Europe PMC on the search hit's `source` + `id`,
 * Unpaywall on the lowercased DOI — and the first id to reach a record owns it:
 * a later id naming the same article joins the owner's chain as another caller
 * id, so the article is fetched and returned once. Each `unavailable[]` entry,
 * deferred id, and over-limit id carries the field its id was sent in.
 *
 * Output uses a discriminated union on `source` (`pmc` | `unpaywall`) with an
 * extra `viaSource` discriminator that records which layer produced the
 * content. EPMC's JATS reuses the `pmc` schema shape because it's the same
 * DTD; `viaSource: 'europepmc'` distinguishes it from PMC EFetch output. An
 * Unpaywall article takes its title from Unpaywall's record, else the Europe
 * PMC record the chain searched, else (HTML only) the page itself.
 *
 * Every upstream failure is folded into each id's `triedTiers` rather than
 * thrown. A failed PMC ID Converter lookup is the `pmc` tier's `service-error`
 * for each `pmids` or `dois` entry it was resolving, and those ids go on to
 * Europe PMC and Unpaywall as ids with no PMC counterpart do. The call fails
 * only on its input or the caller's cancellation, so the declared `errors[]`
 * covers the handler's own input check alone. (#168, #319)
 *
 * The whole chain runs under one deadline, started as the handler starts. Each
 * step that a later tier could still back up, the ID routing included, runs
 * under half the time left as it starts, and the last under the rest. A tier
 * the deadline left no time to start sends nothing and is recorded
 * `not-attempted`; one whose upstream request it cut records its usual failure
 * with the provider's `*_deadline_exceeded` reason, and an Unpaywall copy whose
 * text extraction it stopped, or left no time to start, records `parse-failed`.
 * (#310, #319)
 *
 * @module src/mcp-server/tools/definitions/fetch-fulltext.tool
 */

import { type Context, tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError, serializationError } from '@cyanheads/mcp-ts-core/errors';
import { pdfParser } from '@cyanheads/mcp-ts-core/utils';
import { getServerConfig } from '@/config/server-config.js';
import {
  type CallDeadline,
  isSpent,
  shareDeadline,
  startCallDeadline,
} from '@/services/call-deadline.js';
import {
  type EuropePmcService,
  getEuropePmcService,
} from '@/services/europe-pmc/europe-pmc-service.js';
import { type EuropePmcSearchHit, epmcFullTextId } from '@/services/europe-pmc/types.js';
import { getNcbiService } from '@/services/ncbi/ncbi-service.js';
import { extractDoi, extractPmid } from '@/services/ncbi/parsing/article-parser.js';
import { parsePmcArticle } from '@/services/ncbi/parsing/pmc-article-parser.js';
import { findAll, findOne, type JatsNodeList } from '@/services/ncbi/parsing/pmc-xml-helpers.js';
import { matchedSubjects, subjectKey } from '@/services/ncbi/parsing/section-subjects.js';
import { europePmcTitleText, toDisplayText } from '@/services/ncbi/parsing/text-helpers.js';
import { ensureArray } from '@/services/ncbi/parsing/xml-helpers.js';
import {
  type IdConvertRecord,
  type ParsedPmcArticle,
  type ParsedPmcAsset,
  type ParsedPmcTable,
  PMC_NOTICE_TYPES,
  type XmlPubmedArticle,
  type XmlPubmedArticleSet,
} from '@/services/ncbi/types.js';
import { extractHtml } from '@/services/unpaywall/html-extraction.js';
import type {
  UnpaywallContent,
  UnpaywallLocation,
  UnpaywallResolution,
} from '@/services/unpaywall/types.js';
import {
  getUnpaywallService,
  type UnpaywallService,
} from '@/services/unpaywall/unpaywall-service.js';
import { buildDeferralNotice, fitWholeItems } from './_budget.js';
import { conceptMeta, EDAM_DATA_RETRIEVAL, SCHEMA_SCHOLARLY_ARTICLE } from './_concepts.js';
import { noticeBanner } from './_notices.js';
import { outlineShares } from './_outline-shares.js';
import {
  doiInputSchema,
  normalizePmcid,
  normalizePmid,
  pmcidStringSchema,
  pmidInputSchema,
} from './_schemas.js';
import {
  escapeMarkdownBlock,
  escapeMarkdownInline,
  escapeMarkdownInParagraph,
  escapeMarkdownLineStart,
  escapeMarkdownListItem,
  escapeMarkdownTableCell,
  isWhitespace,
  markdownAutolink,
  sliceAtWordBoundary,
} from './_text.js';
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
 * the subjects its unheaded sections declare, so a term with a heading to match
 * selects by headings alone. (#374)
 */
interface SectionFilter {
  /** Terms that begin the name of a declared subject, in {@link subjectKey} form. */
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
  const titleMatchers: ((lowerTerm: string) => boolean)[] = [];
  const subjects = new Set<string>();
  const collect = (nodes: ParsedSection[]) => {
    for (const section of nodes) {
      if (section.title !== undefined) titleMatchers.push(sectionTitleMatcher(section.title));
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
    if (titleMatchers.some((matches) => matches(lowerTerm))) filter.titleTerms.push(lowerTerm);
    else if (matchedSubjects(subjectNames, [subjectTerm]).length > 0)
      filter.subjectTerms.push(subjectTerm);
    else filter.unmatched.push(term);
  }
  return filter;
}

/** Whether the filter selects a section by its own title or a subject it declares. */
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
function splitSectionFilter(sections: string[] = []): { blank: string[]; terms: string[] } {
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
 * titles, and the subjects unheaded sections declare, at every nesting depth
 * rather than the top level alone. (#126, #374)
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

interface PmcFilterOptions {
  includeAssets: boolean;
  includeReferences: boolean;
  includeTables: boolean;
  maxSections?: number | undefined;
  sections?: string[] | undefined;
}

/** One section, body or back matter, at any nesting level, as the parser produces it. */
type ParsedSection = ParsedPmcArticle['sections'][number];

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
 * `structuredContent` and `content[]`. Every section also loses its `subjects`,
 * which only the filter reads. (#112, #374)
 */
function clampSectionDepth(sections: ParsedSection[], depth = 1): ParsedSection[] {
  return sections.map(({ subjects: _, ...section }) => {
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
type WithTables = { tables?: ParsedPmcTable[] | undefined };

/**
 * Replace an article's table list, dropping the field entirely when nothing is
 * left. An empty array would read as "this article has no tables", which is the
 * one thing an absent field already says and a filtered-to-nothing list does
 * not mean.
 */
function withTables<T extends WithTables>(article: T, tables: ParsedPmcTable[]): T {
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
type WithAssets = { assets?: ParsedPmcAsset[] | undefined };

/**
 * Replace an article's asset list, dropping the field entirely when nothing is
 * left — the same rule {@link withTables} follows, and for the same reason: an
 * empty array claims the article deposits no figures, which a filtered-to-nothing
 * list does not mean.
 */
function withAssets<T extends WithAssets>(article: T, assets: ParsedPmcAsset[]): T {
  const { assets: _replaced, ...rest } = article;
  return (assets.length > 0 ? { ...rest, assets } : rest) as T;
}

/**
 * The positional marker the parser leaves in section text where an asset was
 * lifted out — `[Figure: Fig. 1]`, `[Supplementary: Table S3]`, or the bare
 * `[Figure]` / `[Supplementary]` when the deposit carries no label.
 *
 * Mirrors `assetMarker` in `pmc-article-parser.ts`, which is the only producer.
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
 * for named headings and it belongs to none.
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
    const markers = assets.map(assetMarkerText);
    return withAssets(
      { ...article, sections: article.sections.map((s) => sectionWithoutMarkers(s, markers)) },
      [],
    );
  }
  const kept = selected ? assets.filter(selected) : assets;
  return withAssets(article, kept.map(withoutEnclosing));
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
type SectionFilterMiss = { kind: 'all' } | { kind: 'some'; terms: string[] };

/** A {@link SectionFilterMiss} under the id the article is reported by. */
type ArticleSectionFilterMiss = SectionFilterMiss & { id: string };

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
function applyPmcFilters(parsed: ParsedPmcArticle, filters: PmcFilterOptions): FilteredPmcArticle {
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
 * an upstream absence, and before {@link withBackMatter}, so acknowledgments and
 * a data-availability note alone — in `<back>` or in `<front>` — are no body and
 * the chain still moves on to the next tier. (#86, #206, #340)
 */
function isBodylessArticle(parsed: ParsedPmcArticle): boolean {
  return parsed.sections.length === 0;
}

/**
 * The parsed article with its back-matter sections — the publisher's front
 * `<notes>` last among them — appended after the body ones, where every filter,
 * slice, and budget downstream treats them as ordinary sections, and with no
 * `backSections` field of its own left to reach the output. (#206, #340)
 */
function withBackMatter({ backSections, ...article }: ParsedPmcArticle): ParsedPmcArticle {
  return backSections ? { ...article, sections: [...article.sections, ...backSections] } : article;
}

/** Pick the best human-readable identifier for an article, for recovery notices
 *  and character-budget accounting. Treats empty strings as absent — EPMC-only
 *  records carry an empty `pmcId`. */
function articleDisplayId(a: {
  pmcId?: string | undefined;
  pmid?: string | undefined;
  doi?: string | undefined;
  epmcId?: string | undefined;
}): string {
  return [a.pmcId, a.pmid, a.doi, a.epmcId].find((v) => v && v.length > 0) ?? 'article';
}

/**
 * Compose the single recovery notice for `sections`-filter misses. Names the
 * requested terms and the affected article id(s) so the agent can distinguish a
 * filtered-empty body from one absent upstream, and points at the recovery. (#80)
 *
 * States the scope the filter actually searches — section and subsection titles
 * at every depth — so a caller who named a nested heading learns the term itself
 * matched nothing, rather than being left to suspect the filter never looked
 * that deep. (#126)
 */
function buildSectionFilterMissNotice(affectedIds: string[], sectionFilter: string[]): string {
  const terms = sectionFilter.join(', ');
  const subject =
    affectedIds.length === 1 ? `article ${affectedIds[0]}` : `articles ${affectedIds.join(', ')}`;
  return `No section or subsection title, at any nesting depth, matched the requested section filter (${terms}) for ${subject}. The full text was retrieved but every section, back matter included, was filtered out. Retry without \`sections\`, or filter on broader headings such as Introduction, Methods, Results, or Discussion.`;
}

/**
 * Compose the notice for articles a `sections` filter matched only in part: one
 * sentence per article naming the terms that matched nothing in it, in the
 * order given, then the call that lists an article's headings. Without it a
 * term that missed reads as a section the article lacks — a results section
 * titled "Findings" looks absent to a filter on Results. Terms read as the
 * all-terms notice reads them. (#298)
 */
function buildUnmatchedTermsNotice(
  misses: { id: string; terms: string[] }[],
  termCount: number,
): string {
  const sentences = misses.map(({ id, terms }) => {
    const others = termCount - terms.length;
    return `No section or subsection title in ${id} matched the requested ${terms.length === 1 ? 'term' : 'terms'} (${terms.join(', ')}); the other ${others === 1 ? 'term' : 'terms'} matched.`;
  });
  const whose = misses.length === 1 ? "this article's" : "these articles'";
  return `${sentences.join(' ')} To list ${whose} headings, call again with \`overflowMode: "outline"\` and a small \`maxCharacters\`, without \`sections\`.`;
}

/**
 * Compose the recovery notice for identifiers whose only retrievable record was
 * metadata-only — PMC or Europe PMC returned front matter with no body, and no
 * later tier recovered a full-text copy. Points at the tool that still serves
 * the abstract so the metadata isn't simply lost.
 *
 * States what the chain observed rather than asserting the article has no body:
 * a later tier may well have located an open-access copy and failed to download
 * it (`unpaywall:fetch-failed`), so the per-tier outcomes are the honest answer
 * and the notice defers to them. (#86)
 *
 * `pubmed_fetch_articles` takes PMIDs only, and an `unavailable` entry for a
 * PMCID carries no PMID, so the notice names the conversion step for one.
 */
function buildBodylessNotice(affectedIds: string[]): string {
  const subject =
    affectedIds.length === 1 ? `article ${affectedIds[0]}` : `articles ${affectedIds.join(', ')}`;
  const viaConvert = affectedIds.some((id) => id.startsWith('PMC'))
    ? ' (it takes PMIDs: convert a PMCID with `pubmed_convert_ids` first)'
    : '';
  return `No body text could be retrieved for ${subject} — the full-text source returned front matter and abstract only, and no later tier recovered a copy. See \`triedTiers\` on the \`unavailable\` entry for what each tier reported, and use \`pubmed_fetch_articles\` for the abstract and metadata${viaConvert}.`;
}

// ─── Schemas ─────────────────────────────────────────────────────────────────

/**
 * How many `<sec>` levels the output schema carries as structured nodes. JATS
 * nesting is unbounded and the parser recurses without a cap, so the schema is
 * what decides how deep a section survives output validation — anything past it
 * used to be dropped silently from both output surfaces (#112). Sections deeper
 * than this are now flattened into the deepest surviving node's text instead, so
 * no body content is lost at any depth.
 *
 * Two is the ceiling the tool's own contract can verify, not a guess at how deep
 * real records nest: `format-parity`'s sentinel walker stops after 8 schema hops,
 * and `articles[]` → the article union → `sections[]` → `subsections[]` already
 * spends them all. A third `subsections` level puts its own elements out of the
 * walker's reach, so `format()` parity for that subtree would ship unverified.
 * Levels are inlined rather than expressed with `z.lazy()` regardless — a
 * self-referential schema emits `$defs`/`$ref`, which Gemini rejects.
 */
const MAX_SECTION_DEPTH = 2;

const SubsectionSchema = z
  .object({
    title: z.string().optional().describe('Subsection heading'),
    label: z.string().optional().describe('Subsection label'),
    text: z
      .string()
      .describe(
        'Subsection body text. Sections nested deeper than this level are folded in here in document order, each heading rendered on its own line above its text.',
      ),
  })
  .describe('Article subsection');

const SectionSchema = z
  .object({
    title: z.string().optional().describe('Section heading'),
    label: z.string().optional().describe('Section label'),
    text: z.string().describe('Section body text'),
    subsections: z.array(SubsectionSchema).optional().describe('Nested subsections'),
  })
  .describe('Article section, from the body or from the back matter after it');

const AuthorSchema = z
  .object({
    collectiveName: z
      .string()
      .optional()
      .describe(
        "Group or consortium name, as the group's own name only: members a deposit nests inside it are not listed here or in `authors`. `pubmed_fetch_articles` with `includeInvestigators` returns a collective author's members from PubMed.",
      ),
    givenNames: z.string().optional().describe('Given names'),
    lastName: z.string().optional().describe('Last name'),
    suffix: z
      .string()
      .optional()
      .describe(
        'Generational name suffix verbatim from the JATS `<suffix>` (e.g. "Jr", "IV"), never normalized. Absent when the deposit gives none.',
      ),
  })
  .describe('Author entry');

const JournalSchema = z
  .object({
    title: z.string().optional().describe('Journal title'),
    issn: z.string().optional().describe('ISSN'),
    volume: z.string().optional().describe('Volume number'),
    issue: z.string().optional().describe('Issue number'),
    pages: z.string().optional().describe('Page range'),
    elocationId: z
      .string()
      .optional()
      .describe(
        'Electronic article locator from JATS `<elocation-id>` — the publisher-assigned article number (e.g. "e20542"). Journals that assign article numbers deposit no `<fpage>`, so this is the only locator on roughly half of PMC records. Never a substitute for `pages`; JATS carries no type attribute, so there is no counterpart to the `elocationIdType` that `pubmed_fetch_articles` reports.',
      ),
  })
  .describe('Journal information');

/** One notice link from a JATS `<related-article>` (article-meta or cited `<ref>`), relayed as deposited. (#337, #343) */
const DepositNoticeSchema = z
  .object({
    type: z
      .enum(PMC_NOTICE_TYPES)
      .describe(
        "The link's JATS `related-article-type`, as deposited: `retraction-forward` links the retraction notice, `correction-forward` a correction, `expression-of-concern` an expression of concern, and `republication` the version that replaced it.",
      ),
    title: z
      .string()
      .optional()
      .describe(
        "Title of the linked notice or replacement. Absent when the link carries none, as Europe PMC's rewritten form of the link and self-closing reference links never do.",
      ),
    doi: z
      .string()
      .optional()
      .describe('DOI of the linked article. Absent when the link carries none.'),
    pmcId: z
      .string()
      .optional()
      .describe(
        'PMC ID of the linked article — pass it to `pubmed_fetch_fulltext` to read it. Absent when the link carries none.',
      ),
    pmid: z
      .string()
      .optional()
      .describe(
        'PMID of the linked article — pass it to `pubmed_fetch_articles` to read it. Absent when the link carries none.',
      ),
  })
  .describe(
    'A retraction, correction, expression of concern, or replacement linked from the JATS deposit',
  );

const ReferenceSchema = z
  .object({
    citation: z.string().describe('Citation text'),
    id: z.string().optional().describe('Reference ID'),
    label: z.string().optional().describe('Reference label'),
    notices: z
      .array(DepositNoticeSchema)
      .optional()
      .describe(
        'Retraction, expression-of-concern, correction, or republication links the JATS deposit attaches to this cited reference, in document order. Absent when none are deposited — which does not prove the cited work was never retracted outside PMC.',
      ),
  })
  .describe('Reference entry');

/**
 * One `<table-wrap>`, or one `<table>` of a wrap that holds several (#362), hung
 * off the article rather than off a section.
 *
 * The article is the only level that can hold every table: roughly a quarter of
 * real `<table-wrap>` elements sit in `<floats-group>`, `<back>`, a
 * `<table-wrap-group>` or an appendix, with no `<sec>` to attach to. A table
 * inside a section names it in {@link sectionTitle} instead of being placed by
 * position.
 *
 * The shape also lands exactly on the `format-parity` sentinel walker's eight-hop
 * budget — `articles[]` → the article union → `tables[]` → `rows[][]` — with no
 * headroom, and a section-hung variant would spend a hop the existing
 * `sections[]` → `subsections[]` chain already needs. Re-run
 * `bun run lint:mcp` after any change here; a level added anywhere inside puts
 * its own leaves out of the walker's reach and ships their `format()` parity
 * unverified. (#111, #112)
 */
const TableSchema = z
  .object({
    label: z
      .string()
      .optional()
      .describe(
        'Table label as printed, e.g. `TABLE 1`, less one trailing ` |`, `.` or `:` (`Table 1.` reads `Table 1`)',
      ),
    caption: z.string().optional().describe('Caption text, with the label excluded'),
    id: z
      .string()
      .optional()
      .describe(
        'JATS `id` attribute — the target body-text cross-references point at. Consecutive entries with the same `id` are the parts of one table.',
      ),
    sectionTitle: z
      .string()
      .optional()
      .describe(
        'Title of the innermost titled section enclosing the table — a body section or a back-matter one such as an appendix — as that section is titled in `sections`, or, for a heading nested deeper than `sections` carries, as its heading line inside the text of the section that contains it. A `sections` filter keeps the table with that section. In back matter the section name is the only positional cue there is. Absent for a table inside no titled section, such as a `<floats-group>` deposit.',
      ),
    headerRowCount: z
      .number()
      .describe(
        'How many leading `rows` entries are header rows — a `<thead>` block, or leading rows made entirely of `<th>`. 0 when the table declares none. Several header rows stack: read one column top to bottom for its full header path.',
      ),
    rows: z
      .array(z.array(z.string()).describe('One row, as cell text by grid column'))
      .describe(
        'Cell text by row, in document order, one entry per grid column. `colspan` and `rowspan` are expanded, so a cell covering several columns or rows repeats its text across each cell it covers and a well-formed table is rectangular — align on position from the left, and read a repeated value as one spanning cell rather than several measurements. A line break in a cell — a `<break/>`, a paragraph, or a list item in the source — is kept as `\\n`, so `1.08\\n2.44` is two values; superscripts and other inline markup are never spaced (`0.108a`). Empty when `unextractableReason` is set.',
      ),
    footnotes: z
      .string()
      .optional()
      .describe(
        '`<table-wrap-foot>` text, one line per footnote or paragraph, joined by `\\n`. A footnote marker deposited as a `<label>` leads its line, followed by a space (`* No patient …`). For a table in several parts, the last part carries the footnotes of all of them.',
      ),
    unextractableReason: z
      .enum(['cals-tgroup', 'graphic-only', 'no-rows'])
      .optional()
      .describe(
        'Why `rows` is empty — set only then. graphic-only: the table was deposited as an image with no underlying markup. cals-tgroup: the table uses the CALS `<tgroup>` model, which this server does not extract (0 of 283 tables in an open-access survey used it). no-rows: the markup carried no rows. The label and caption are still returned, so a table that could not be read is visible rather than silently missing.',
      ),
  })
  .describe(
    'One table from the article, or one part of a table deposited in several, with its cells, caption, and owning section',
  );

/**
 * One `<fig>` or `<supplementary-material>`, hung off the article beside
 * {@link TableSchema} and for the same reason: a sixth of them sit in
 * `<floats-group>`, `<back>` or an appendix with no `<sec>` to attach to, so an
 * asset inside a section names it in {@link sectionTitle} rather than being
 * placed by position.
 *
 * Scalar leaves only. `articles[]` → the article union → `assets[]` → a leaf is
 * six of the eight hops the `format-parity` sentinel walker allows; a nested
 * object here (a `files[]` list, say) spends the remaining two and leaves nothing
 * for a later field. Re-run `bun run lint:mcp` after any change to this shape.
 *
 * There is no media-type field and no per-asset unextractable reason: `mimetype`
 * appears on no observed deposit, and an uncaptioned supplement is still fully
 * described by its `id` and `href`, unlike a table that promises cells and
 * carries none. (#130)
 */
const AssetSchema = z
  .object({
    assetType: z
      .enum(['figure', 'supplementary-material'])
      .describe(
        'Which captioned element this came from — `figure` for a `<fig>`, `supplementary-material` for a `<supplementary-material>` deposit',
      ),
    label: z
      .string()
      .optional()
      .describe(
        'Display label as printed, e.g. `Fig. 1`, less one trailing ` |`, `.` or `:` (`Figure 1.` reads `Figure 1`). Some supplements carry a bare number (`1`), kept as deposited here',
      ),
    caption: z
      .string()
      .optional()
      .describe(
        'Caption text, with the label excluded. A figure caption ends with the notes deposited beside it, such as a source, an abbreviation key, or a footnote, and is those notes alone when the figure has no other caption. For a supplementary item with no caption, the description deposited with the file.',
      ),
    altText: z
      .string()
      .optional()
      .describe(
        'Alternative text the publisher deposits for a figure, placeholders such as `Fig 1 dummy alt text` included. Absent when the deposit has none, when it only repeats `label` or the caption, and on every supplementary item.',
      ),
    longDescription: z
      .string()
      .optional()
      .describe(
        'Long description the publisher deposits for a figure: what the image shows, which can include values the caption lacks. Absent when the deposit has none, and on every supplementary item.',
      ),
    descriptionMachineGenerated: z
      .boolean()
      .optional()
      .describe(
        'True when the deposit marks `altText` or `longDescription` as machine-generated, so a number in it may be read off the image rather than reported by the authors. Absent otherwise, which does not show that a person wrote the text, since not every copy keeps the mark.',
      ),
    id: z
      .string()
      .optional()
      .describe('JATS `id` attribute — the target body-text cross-references point at'),
    sectionTitle: z
      .string()
      .optional()
      .describe(
        'Title of the innermost titled section enclosing the asset — a body section or a back-matter one such as an appendix — as that section is titled in `sections`, or, for a heading nested deeper than `sections` carries, as its heading line inside the text of the section that contains it. Absent for an asset inside no titled section, such as a `<floats-group>` deposit.',
      ),
    href: z
      .string()
      .optional()
      .describe(
        'The `<graphic>`/`<media>` `@xlink:href` exactly as deposited — a pointer into the PMC deposit (`MOL2-20-1253-g001.jpg`), not a fetchable URL. No absolute form of it resolves; read the rendered article at `pmcUrl` instead. Absent when the deposit names no file.',
      ),
  })
  .describe(
    'One figure or supplementary-material item, with its caption, descriptions, pointer, and section',
  );

const PublicationDateSchema = z
  .object({
    year: z.string().optional().describe('Publication year'),
    month: z.string().optional().describe('Publication month'),
    day: z.string().optional().describe('Publication day'),
  })
  .describe('Publication date');

/**
 * One `<license>` from the article-meta `<permissions>`. `urls` stays a list of
 * plain strings: `articles[].licenses[].urls[]` already sits seven hops deep,
 * one short of the `format-parity` walker's cap. (#269)
 */
const LicenseSchema = z
  .object({
    text: z
      .string()
      .optional()
      .describe(
        "The license's `<license-p>` paragraphs as plain text, a blank line between paragraphs. Absent when the license deposits only a URL.",
      ),
    urls: z
      .array(z.string())
      .optional()
      .describe(
        "The license's distinct `xlink:href`, then `ali:license_ref` values, as deposited. Absent when the license deposits only text.",
      ),
  })
  .describe('One license statement the article deposits');

const PmcArticleSchema = z
  .object({
    source: z
      .literal('pmc')
      .describe('Structured JATS — same DTD whether sourced from NCBI PMC or Europe PMC'),
    viaSource: z
      .enum(['pmc', 'europepmc'])
      .describe(
        'Which layer produced the JATS: `pmc` for NCBI PMC EFetch (db=pmc), `europepmc` for Europe PMC `fullTextXML`. Both paths return the same JATS shape; the discriminator records origin for observability and license attribution.',
      ),
    pmcId: z
      .string()
      .optional()
      .describe(
        'PMC ID — present for NCBI PMC records and Europe PMC entries that have a PMC counterpart. Absent for EPMC-only records like preprints; use `epmcId` in that case.',
      ),
    pmcUrl: z.string().optional().describe('PMC URL — derived from `pmcId` when present'),
    pmid: z.string().optional().describe('PubMed ID'),
    pubmedUrl: z.string().optional().describe('PubMed URL'),
    doi: z
      .string()
      .optional()
      .describe(
        'DOI, cased as the tier that served this record reports it (NCBI PMC, Europe PMC, or Unpaywall). DOIs are case-insensitive by spec and no case normalization is applied here, so casing can differ between tiers and from other tools — compare case-insensitively.',
      ),
    title: z.string().optional().describe('Article title'),
    abstract: z.string().optional().describe('Abstract'),
    authors: z.array(AuthorSchema).optional().describe('Authors'),
    affiliations: z.array(z.string()).optional().describe('Author affiliations'),
    journal: JournalSchema.optional(),
    keywords: z.array(z.string()).optional().describe('Keywords'),
    licenses: z
      .array(LicenseSchema)
      .optional()
      .describe(
        "The reuse statements the article's JATS deposits, from NCBI PMC and Europe PMC alike: one entry per `<license>` in its article-meta `<permissions>`, in document order. Figure and table permissions are not included. Relayed as deposited, never interpreted. Absent when the article-meta carries no `<license>`.",
      ),
    notices: z
      .array(DepositNoticeSchema)
      .optional()
      .describe(
        "The retraction, correction, expression-of-concern, and republication links the article's own JATS deposit carries in its article-meta, from NCBI PMC and Europe PMC alike, in document order. A link a notice carries back to the article it concerns and a peer-review or commentary link are not included; links annotating a cited reference appear on that entry's `references[].notices` instead. Absent when the deposit carries none — which does not show the article was never retracted or corrected: `pubmed_fetch_articles` reports NCBI's links for its PMID.",
      ),
    articleType: z.string().optional().describe('Article type'),
    publicationDate: PublicationDateSchema.optional(),
    sections: z
      .array(SectionSchema)
      .describe(
        'Article sections: the body, then the back matter, each in source order — acknowledgments, notes and declarations, footnotes, glossary, appendices, and last the notes a publisher places in the front matter, such as a data availability statement. A back-matter element with no heading of its own is titled by its kind, such as `Footnotes`, `Notes`, or `Appendix`, whatever its subject, so a funding statement can read `Notes`.',
      ),
    tables: z
      .array(TableSchema)
      .optional()
      .describe(
        'Every `<table-wrap>` the article carries, in document order — from the body and from `<floats-group>`, `<back>` and appendices alike. One that holds several `<table>` parts is one entry per part, in order, each repeating its `id`, `label`, `caption` and `sectionTitle`. Absent when the article deposits none, when `includeTables` is false, or when a `sections` filter left none standing.',
      ),
    assets: z
      .array(AssetSchema)
      .optional()
      .describe(
        'Every `<fig>` and `<supplementary-material>` the article carries, in document order — from the body and from `<floats-group>`, `<back>` and appendices alike. Each one lifted from a section, body or back matter, leaves a `[Figure: <label>]` or `[Supplementary: <label>]` marker at its position in the section text, so reading order survives the lift. One inside another, such as a figure supplement or the source data in a figure caption, follows the item that holds it and leaves no marker in the section text. Absent when the article deposits none, when `includeAssets` is false, or when a `sections` filter left none standing.',
      ),
    references: z.array(ReferenceSchema).optional().describe('Reference list'),
    epmcId: z
      .string()
      .optional()
      .describe('Europe PMC record id — present when `viaSource` is `europepmc`'),
    epmcSource: z
      .string()
      .optional()
      .describe(
        'Europe PMC source code when `viaSource` is `europepmc`. Common values: `MED` (PubMed-derived), `PMC` (PMC counterpart), `PPR` (preprint), `PAT` (patent), `AGR` (Agricola), plus less common codes (`CTX`, `CBA`, `ETH`, `HIR`). Treat as opaque — EPMC may introduce new codes.',
      ),
  })
  .describe(
    'Structured JATS full-text article. `viaSource` records whether the JATS came from NCBI PMC or Europe PMC.',
  );

const UnpaywallArticleSchema = z
  .object({
    source: z
      .literal('unpaywall')
      .describe(
        'Content fetched from an open-access copy indexed by Unpaywall. Best-effort — structural fidelity depends on `contentFormat`.',
      ),
    viaSource: z
      .literal('unpaywall')
      .describe('Layer that produced this article. Constant `unpaywall` for this branch.'),
    contentFormat: z
      .enum(['html-markdown', 'pdf-text'])
      .describe(
        'How `content` was extracted. html-markdown: Defuddle extracted Markdown from an HTML landing page; light section structure may survive but is not guaranteed. pdf-text: unpdf extracted plain text from a PDF; no section, reference, or heading structure.',
      ),
    pmcId: z
      .string()
      .optional()
      .describe(
        'PMC ID this article was requested under, in `PMC<digits>` form — present when a `pmcids` entry named it, absent when it was requested under a PMID or DOI. When several identifiers name one article, it is requested under the first to reach it: `pmcids`, then `pmids`, then `dois`. Ties the article back to the requested identifier, which `unavailable[]` keys on for the ids that found nothing.',
      ),
    pmid: z
      .string()
      .optional()
      .describe(
        'PubMed ID this article was requested under — present when it was requested under a `pmids` entry, absent when under a PMC ID or DOI (see `pmcId` for which identifier an article several of them name is requested under)',
      ),
    pubmedUrl: z.string().optional().describe('PubMed URL — present when `pmid` is set'),
    doi: z.string().describe('DOI used to locate the open-access copy'),
    sourceUrl: z.string().describe('URL the content was fetched from'),
    title: z
      .string()
      .optional()
      .describe(
        "Article title, from the first source that carries one: Unpaywall's record for the DOI, then the Europe PMC record when the chain searched Europe PMC for this id, then — for `html-markdown` content only — the title detected on the page. Absent when none of them has a title.",
      ),
    journalName: z
      .string()
      .optional()
      .describe(
        "Journal or repository name from Unpaywall's record for the DOI (e.g. `medRxiv` for a medRxiv preprint). Absent when Unpaywall has none.",
      ),
    year: z
      .number()
      .optional()
      .describe(
        "Publication year from Unpaywall's record for the DOI. Absent when Unpaywall has none.",
      ),
    content: z.string().describe('Full article text — Markdown or plain text per `contentFormat`'),
    wordCount: z
      .number()
      .optional()
      .describe('Approximate word count reported by the HTML extractor; absent for PDFs'),
    totalPages: z
      .number()
      .optional()
      .describe('Page count reported by the PDF extractor; absent for HTML'),
    license: z.string().optional().describe('License identifier from Unpaywall (e.g. cc-by, cc0)'),
    hostType: z
      .string()
      .optional()
      .describe('`publisher` or `repository` — where the OA copy is hosted'),
    version: z
      .string()
      .optional()
      .describe('OA version: submittedVersion | acceptedVersion | publishedVersion'),
  })
  .describe('Best-effort full text from an open-access copy');

const ArticleSchema = z
  .discriminatedUnion('source', [PmcArticleSchema, UnpaywallArticleSchema])
  .describe(
    'Full-text article; shape depends on `source` (pmc = structured JATS, unpaywall = best-effort)',
  );

/** A returned article of either shape — the unit the whole-response budget defers. */
type FulltextArticle = z.infer<typeof ArticleSchema>;

const UnavailableReasonSchema = z
  .enum([
    'not-found',
    'no-pmc-fallback-disabled',
    'no-epmc-fulltext',
    'no-body',
    'no-doi',
    'doi-lookup-failed',
    'no-oa',
    'fetch-failed',
    'parse-failed',
    'service-error',
  ])
  .describe(
    "Why no full text was returned — the most specific signal any tier that answered reported. not-found: upstream returned no record for this ID. no-pmc-fallback-disabled: every tier was skipped (`triedTiers` is all `not-attempted`) — typically because EPMC (`EUROPEPMC_ENABLED`) and Unpaywall (`UNPAYWALL_EMAIL`) are not configured, or because the tool call's deadline left them no time; each tier's `detail` says which. no-epmc-fulltext: EPMC indexed the record but publishes no fullTextXML. no-body: the record was retrieved but carries front matter and abstract only, with no body sections — use `pubmed_fetch_articles` for the metadata. no-doi: the DOI lookup ran and this record has none, so Unpaywall could not be queried. doi-lookup-failed: the DOI lookup itself errored, so whether a DOI exists is unknown and Unpaywall was never reached; unlike no-doi this is not a settled answer — retry the request, unless the unpaywall tier `detail` shows NCBI refused it (such as HTTP 400), which a retry repeats. no-oa: Unpaywall has no OA copy. fetch-failed: the OA copy did not download, or was larger than the 50 MiB read limit — the unpaywall tier `detail` says which. parse-failed: the OA copy downloaded, but extraction returned no text, failed, (HTML) ran past its 10 s deadline, or was stopped or never started because the tool call's deadline ran out — the unpaywall tier `detail` says which. service-error: upstream server failure (threw, timed out, or returned malformed data), or Unpaywall refused the address the server operator set in `UNPAYWALL_EMAIL`, which it does for every DOI until the operator changes it — the tier `detail` says which. A reason never means the chain ran to completion — read `unqueriedTiers` for tiers this deployment has not configured, and `triedTiers` for a tier the tool call's deadline left no time to run.",
  );

const UnqueriedTierSchema = z
  .enum(['europepmc', 'unpaywall'])
  .describe('A fallback tier this deployment has not configured');

const TierOutcomeSchema = z
  .enum([
    'not-attempted',
    'miss',
    'no-fulltext',
    'no-body',
    'no-doi',
    'doi-lookup-failed',
    'no-oa',
    'fetch-failed',
    'parse-failed',
    'service-error',
  ])
  .describe(
    "Per-tier outcome. not-attempted: the tier did not run — it is not configured, it could not apply to this id, or the tool call's deadline left it no time; `detail` says which. miss: tier returned no record. no-fulltext: EPMC indexed the record but publishes no fullTextXML. no-body: the tier returned a record with front matter and abstract but no body sections, so the chain continued. no-doi: the DOI lookup ran and this record has none, so Unpaywall could not be queried. doi-lookup-failed: the DOI lookup itself errored, so whether a DOI exists is unknown and Unpaywall was never reached — retry the request, unless `detail` shows NCBI refused it (such as HTTP 400), which a retry repeats. no-oa: Unpaywall reports no open-access copy. fetch-failed: the OA copy did not download, or was larger than the 50 MiB read limit — `detail` says which. parse-failed: the OA copy downloaded, but extraction returned no text, failed, (HTML) ran past its 10 s deadline, or was stopped or never started because the tool call's deadline ran out — `detail` says which. service-error: tier service threw — an upstream failure, or Unpaywall refusing the address the server operator set in `UNPAYWALL_EMAIL`, which it does for every DOI until the operator changes it; `detail` says which. A tier whose upstream request the tool call's deadline cut reports its usual failure outcome, with the provider's `*_deadline_exceeded` reason leading `detail`.",
  );

const TriedTierSchema = z
  .object({
    tier: z.enum(['pmc', 'europepmc', 'unpaywall']).describe('Which tier in the resolution chain'),
    outcome: TierOutcomeSchema,
    detail: z.string().optional().describe('Tier-specific context when available'),
  })
  .describe('One tier the resolution chain attempted, with its outcome');

const UnavailableSchema = z
  .object({
    id: z
      .string()
      .describe('Identifier the chain could not resolve — PMID, PMCID, or DOI per `idType`'),
    idType: z
      .enum(['pmid', 'pmcid', 'doi'])
      .describe('Which input field the id was sent in — `pmids`, `pmcids`, or `dois` respectively'),
    reason: UnavailableReasonSchema,
    triedTiers: z
      .array(TriedTierSchema)
      .describe(
        'Per-tier outcomes the chain produced for this id, in execution order. Covers `pmc`, `europepmc`, and `unpaywall` — the same tiers the tool description references. Tiers that the chain skipped appear as `outcome: not-attempted` with a `detail` explaining why.',
      ),
    unqueriedTiers: z
      .array(UnqueriedTierSchema)
      .optional()
      .describe(
        'Tiers the chain skipped because this deployment has not configured them, and that could have served this id — the search was incomplete, and a deployment with these tiers configured may still resolve the id. `triedTiers` carries which environment variable each one is waiting on. Absent when every tier that could have served the id was actually queried; a tier skipped because it was inapplicable to this id (no DOI for Unpaywall) is never listed.',
      ),
  })
  .describe('One identifier that could not be returned, with the full chain it traversed');

// ─── Character-budget schemas ────────────────────────────────────────────────

/**
 * Character accounting for one subsection. Its own type rather than a
 * self-reference for the reason {@link SubsectionSchema} is inlined: a
 * `z.lazy()` schema emits `$defs`/`$ref`. The article schema carries sections
 * two levels deep, so the ledger does too.
 *
 * The chain `truncation` → `articles[]` → `sections[]` → `subsections[]` → a
 * leaf is eight schema hops, the most the `format-parity` sentinel walker
 * reaches. Re-run `bun run lint:mcp` after any change to this shape. (#143)
 */
const TruncatedSubsectionSchema = z
  .object({
    title: z.string().optional().describe('Subsection heading, when the subsection carries one'),
    label: z
      .string()
      .optional()
      .describe('Subsection label as printed (e.g. `2.1`), when the subsection carries one'),
    originalCharacters: z
      .number()
      .describe('Body characters this subsection carried before the budget pass'),
    returnedCharacters: z
      .number()
      .describe(
        'Body characters this subsection carries in the response. Zero means it was dropped in `truncate` mode and counted in `omittedSections`, or kept as a heading-only entry in `outline` mode, marked as such in the rendered text.',
      ),
    truncated: z
      .boolean()
      .describe('True when the subsection returned fewer characters than it originally carried'),
  })
  .describe('Character accounting for one subsection of a shortened section');

const TruncatedSectionSchema = z
  .object({
    title: z.string().optional().describe('Section heading, when the section carries one'),
    label: z
      .string()
      .optional()
      .describe('Section label as printed (e.g. `2`), when the section carries one'),
    originalCharacters: z
      .number()
      .describe('Body characters this section carried before the budget pass'),
    returnedCharacters: z
      .number()
      .describe(
        'Body characters this section carries in the response. Zero means the section was dropped in `truncate` mode, or kept as a heading-only entry in `outline` mode, marked as such in the rendered text.',
      ),
    truncated: z
      .boolean()
      .describe('True when the section returned fewer characters than it originally carried'),
    subsections: z
      .array(TruncatedSubsectionSchema)
      .optional()
      .describe(
        'Per-subsection accounting for a shortened section, in document order, including subsections dropped for budget — where inside the section the cut landed. Absent when the section was returned whole or carries no subsections.',
      ),
  })
  .describe('Character accounting for one section of a budgeted article');

/** One ledger entry at either level — the shape the budget pass builds and `format()` walks. */
type SectionLedgerEntry = z.infer<typeof TruncatedSubsectionSchema> & {
  subsections?: SectionLedgerEntry[] | undefined;
};

const TruncatedArticleSchema = z
  .object({
    id: z
      .string()
      .describe(
        'Identifier for the article — PMCID, PMID, DOI, or Europe PMC id, whichever the article carries first',
      ),
    source: z
      .enum(['pmc', 'unpaywall'])
      .describe(
        'Which output shape was budgeted: `pmc` budgets sections and subsections, `unpaywall` budgets the single `content` body',
      ),
    originalCharacters: z
      .number()
      .describe('Body characters this article carried before the budget pass'),
    returnedCharacters: z.number().describe('Body characters this article carries in the response'),
    sections: z
      .array(TruncatedSectionSchema)
      .optional()
      .describe(
        'Per-section accounting for `source: pmc` articles, in document order, including sections dropped for budget; a shortened section lists its subsections. Absent for `source: unpaywall`, whose body has no section structure.',
      ),
    omittedTables: z
      .number()
      .optional()
      .describe(
        'Tables this article dropped whole because the budget left no room for them. A table is never cut mid-row, so it is either returned complete or counted here. A table in several parts counts once, and its parts are returned or dropped together. Absent when none were dropped.',
      ),
    omittedTableNames: z
      .array(z.string())
      .optional()
      .describe(
        "The dropped tables by name, in document order — each table's label, else its `id`, else `table <n>` for its position in the article, a table in several parts named once. Names the tables a bare count only hints at, the way `deferred.ids` names deferred articles. Every table from the first that did not fit onward is here: admission stops at that table rather than skipping ahead to a smaller one, so these are contiguous. Absent when none were dropped.",
      ),
    omittedAssets: z
      .number()
      .optional()
      .describe(
        'Figures and supplementary items this article dropped whole because the budget left no room once body sections and tables were served. An asset is never returned with a truncated caption or description, so it is either returned complete or counted here. Absent when none were dropped.',
      ),
    omittedAssetNames: z
      .array(z.string())
      .optional()
      .describe(
        "The dropped assets by name, in document order — each asset's label (a bare-number label led by its type, `Supplementary material 1`), else its `id`, else `asset <n>` for its position in the article. Contiguous for the same reason `omittedTableNames` is: admission stops at the first asset that did not fit rather than skipping ahead to a smaller one. Absent when none were dropped.",
      ),
  })
  .describe('Character accounting for one article the budget shortened');

const TruncationSchema = z
  .object({
    mode: z
      .enum(['truncate', 'outline'])
      .describe('The `overflowMode` that produced these results'),
    maxCharacters: z.number().optional().describe('The `maxCharacters` budget applied, when set'),
    maxCharactersPerSection: z
      .number()
      .optional()
      .describe('The `maxCharactersPerSection` budget applied, when set'),
    originalCharacters: z
      .number()
      .describe('Body characters the shortened articles carried before the budget pass'),
    returnedCharacters: z
      .number()
      .describe('Body characters the shortened articles carry in this response'),
    omittedSections: z
      .number()
      .describe(
        'Sections and subsections, back matter included, dropped entirely because an article budget was exhausted before reaching them. Back matter is reached last, after tables and assets. A dropped section counts once, together with its subsections. Always 0 in `outline` mode, which keeps every heading.',
      ),
    omittedTables: z
      .number()
      .optional()
      .describe(
        'Tables dropped whole across every budgeted article, because the budget left no room once body sections were served, a table in several parts counted once. Absent when none were dropped. Re-request the affected articles with a higher `maxCharacters`, or with `sections` narrowed, to receive them.',
      ),
    omittedAssets: z
      .number()
      .optional()
      .describe(
        'Figures and supplementary items dropped whole across every budgeted article, because the budget left no room once body sections and tables were served. Absent when none were dropped. Re-request the affected articles with a higher `maxCharacters`, or with `sections` narrowed, to receive them.',
      ),
    articles: z
      .array(TruncatedArticleSchema)
      .describe('Per-article accounting, covering only the articles the budget shortened'),
  })
  .describe(
    'Character accounting for full text the budget shortened. Present only when a budget actually removed characters — its absence means every returned article carries its full post-filter body.',
  );

const DeferredSchema = z
  .object({
    maxResponseCharacters: z
      .number()
      .describe('The `maxResponseCharacters` ceiling this response was budgeted against'),
    returnedCharacters: z
      .number()
      .describe('Serialized characters the returned article records account for'),
    deferredCount: z
      .number()
      .describe('Articles the chain resolved but withheld to stay under the ceiling'),
    idType: z
      .enum(['pmid', 'pmcid', 'doi'])
      .optional()
      .describe(
        'The input field every deferred id was sent in — re-submit them as `pmids`, `pmcids`, or `dois` respectively. Matches the `idType` on `unavailable` entries. Absent when the deferred ids came from more than one field; `pmcids` / `pmids` / `dois` then group them.',
      ),
    ids: z
      .array(z.string())
      .describe(
        'Identifiers of the deferred articles, in routing order — `pmcids`, then `pmids`, then `dois`, request order within each — keyed as they were requested (PMC IDs in `PMC<digits>` form). Re-call `pubmed_fetch_fulltext` with these under the `idType` field — or, when `idType` is absent, with the `pmcids` / `pmids` / `dois` lists below — and the same other inputs. Never contains an id from `unavailable`.',
      ),
    pmcids: z
      .array(z.string())
      .optional()
      .describe(
        'The deferred ids sent as PMC IDs, in routing order — re-submit them as `pmcids`. Present only when the deferred ids came from more than one field (so `idType` is absent) and one of them was a PMC ID.',
      ),
    pmids: z
      .array(z.string())
      .optional()
      .describe(
        'The deferred ids sent as PMIDs, in routing order — re-submit them as `pmids`. Present only when the deferred ids came from more than one field (so `idType` is absent) and one of them was a PMID.',
      ),
    dois: z
      .array(z.string())
      .optional()
      .describe(
        'The deferred ids sent as DOIs, in routing order — re-submit them as `dois`. Present only when the deferred ids came from more than one field (so `idType` is absent) and one of them was a DOI.',
      ),
    nextDeferredCharacters: z
      .number()
      .describe(
        'Serialized size of the next deferred article — the first entry in `ids`, where the response stopped — and the continuation ceiling: re-calling with the deferred ids needs `maxResponseCharacters` ≥ this to return anything, and a smaller article further down `ids` cannot be reached until this one fits. Repeating this same call needs `maxResponseCharacters` ≥ `returnedCharacters` + this to return this article as well.',
      ),
  })
  .describe(
    'Continuation state for articles the whole-response budget withheld. Present only when `maxResponseCharacters` deferred at least one article.',
  );

const OverLimitSchema = z
  .object({
    limit: z
      .number()
      .describe(
        'Distinct identifiers one call fetches. The first this many, in routing order — `pmcids`, then `pmids`, then `dois`, request order within each — were fetched; the ids below were not.',
      ),
    idType: z
      .enum(['pmid', 'pmcid', 'doi'])
      .optional()
      .describe(
        'The input field every over-limit id was sent in — re-submit them as `pmids`, `pmcids`, or `dois` respectively. Absent when the over-limit ids came from more than one field; `pmcids` / `pmids` / `dois` then group them.',
      ),
    ids: z
      .array(z.string())
      .describe(
        'Identifiers past the per-call limit, none of them fetched, in routing order — each listed once, under the first spelling sent (PMC IDs in `PMC<digits>` form). Re-call `pubmed_fetch_fulltext` with these under the `idType` field — or, when `idType` is absent, with the `pmcids` / `pmids` / `dois` lists below — and the same other inputs, at most `limit` per call. Never contains an id from `unavailable` or `deferred`.',
      ),
    pmcids: z
      .array(z.string())
      .optional()
      .describe(
        'The over-limit ids sent as PMC IDs, in routing order — re-submit them as `pmcids`. Present only when the over-limit ids came from more than one field (so `idType` is absent) and one of them was a PMC ID.',
      ),
    pmids: z
      .array(z.string())
      .optional()
      .describe(
        'The over-limit ids sent as PMIDs, in routing order — re-submit them as `pmids`. Present only when the over-limit ids came from more than one field (so `idType` is absent) and one of them was a PMID.',
      ),
    dois: z
      .array(z.string())
      .optional()
      .describe(
        'The over-limit ids sent as DOIs, in routing order — re-submit them as `dois`. Present only when the over-limit ids came from more than one field (so `idType` is absent) and one of them was a DOI.',
      ),
  })
  .describe(
    'Identifiers the call named past the per-call fetch limit, returned unfetched for a follow-up call. Present only when the call named more than `limit` distinct identifiers. Separate from `deferred`, which lists articles that were fetched but withheld by `maxResponseCharacters`.',
  );

/**
 * One top-level section `maxSections` cut. Named by `title` and `label`, the
 * pair a `truncation` ledger entry carries, so both render through
 * `sectionHeading()` and read as the body writes the heading. (#268)
 */
const CappedSectionSchema = z
  .object({
    title: z.string().optional().describe('Section heading, when the section carries one'),
    label: z
      .string()
      .optional()
      .describe('Section label as printed (e.g. `2`), when the section carries one'),
  })
  .describe('One top-level section the cap left out');

const SectionCapArticleSchema = z
  .object({
    id: z
      .string()
      .describe(
        'Identifier for the article — PMCID, PMID, DOI, or Europe PMC id, whichever the article carries first; the id `truncation.articles[].id` uses',
      ),
    omittedSections: z
      .array(CappedSectionSchema)
      .describe(
        'The top-level sections past the cap, in document order, back matter included — counted after the `sections` filter, so a section the filter excluded is not here. The article returned the first `maxSections` top-level sections and had `maxSections` plus this many.',
      ),
  })
  .describe('The top-level sections one article lost to `maxSections`');

const SectionCapSchema = z
  .object({
    maxSections: z.number().describe('The `maxSections` cap applied'),
    articles: z
      .array(SectionCapArticleSchema)
      .describe(
        'Per-article lists, in the order `articles` lists the articles, covering only the returned articles the cap cut',
      ),
  })
  .describe(
    'The top-level sections `maxSections` left out of `source: pmc` articles, PMC- and Europe PMC-served alike. Present only when the cap dropped at least one section from a returned article. Separate from `truncation`, which accounts for characters a budget removed from the sections the cap kept: no section appears in both. Re-call with `sections` set to the titles you need, or with a larger `maxSections`, to receive them.',
  );

// ─── Character budget ────────────────────────────────────────────────────────

/** The character budget a request asked for, lifted off the parsed input. */
interface BudgetOptions {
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
function isBudgetEmptied(entry: SectionLedgerEntry): boolean {
  return entry.returnedCharacters === 0 && entry.originalCharacters > 0;
}

/**
 * Sections and subsections `truncate` mode dropped, read off the ledger. A
 * dropped node counts once and takes its subtree with it, so its subsections
 * are not counted again. Shared by the budget pass and the deferral roll-back
 * so both count by one rule. (#81, #143)
 */
function countDroppedSections(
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
function applyPmcBudget<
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

  const fittedAssets = fitWholeNamed(
    assets,
    remainingAllowance(),
    assetCharacters,
    assetDisplayName,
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
function applyContentBudget(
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

type UnextractableTableReason = NonNullable<z.infer<typeof TableSchema>['unextractableReason']>;

/** Why a table arrived with no rows, in the reader's terms. */
const UNEXTRACTABLE_TABLE_EXPLANATIONS: Record<UnextractableTableReason, string> = {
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

/** How a table is named in a notice: its label, else its id, else its position. */
function tableDisplayName(
  table: { id?: string | undefined; label?: string | undefined },
  index: number,
): string {
  return table.label ?? table.id ?? `table ${index + 1}`;
}

/** How an asset is named in a notice: its label, else its id, else its position. */
function assetDisplayName(asset: NamedAsset & { id?: string | undefined }, index: number): string {
  return assetLabelName(asset) ?? asset.id ?? `asset ${index + 1}`;
}

/** What naming an asset reads: its type and its label. */
interface NamedAsset {
  assetType: ParsedPmcAsset['assetType'];
  label?: string | undefined;
}

/** The word a bare-number asset label is named with, by asset type. */
const ASSET_TYPE_NAMES: Record<ParsedPmcAsset['assetType'], string> = {
  figure: 'Figure',
  'supplementary-material': 'Supplementary material',
};

/**
 * An asset's label as a name in a list or heading, its type leading a label that
 * is a bare number: NIH-manuscript supplements are labelled `1`, which reads as a
 * count among names (`7 asset(s) dropped whole: 1, Figure 1`). `label` and the
 * prose marker keep the number as deposited — the marker (`[Supplementary: 1]`)
 * names the kind already. (#240)
 */
function assetLabelName(asset: NamedAsset): string | undefined {
  const { label } = asset;
  return label && /^\d+$/.test(label) ? `${ASSET_TYPE_NAMES[asset.assetType]} ${label}` : label;
}

/**
 * Collect the returned tables that carry no cell values. Read off the articles
 * the response actually ships — after every filter and both budgets — so a table
 * the `sections` filter removed, or one belonging to a deferred article, is
 * never named as though the caller received it. (#111)
 */
function collectUnextractableTables(articles: FulltextArticle[]): UnextractableTableEntry[] {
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
function buildUnextractableTablesNotice(entries: UnextractableTableEntry[]): string {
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
function buildTruncationNotice(truncation: z.infer<typeof TruncationSchema>): string {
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
function buildSectionCapNotice(sectionCap: z.infer<typeof SectionCapSchema>): string {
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
function buildOverLimitNotice(overLimit: z.infer<typeof OverLimitSchema>): string {
  const resend = overLimit.idType
    ? `Re-call pubmed_fetch_fulltext with those ids under \`${overLimit.idType}s\``
    : `Re-call pubmed_fetch_fulltext with each id under its own field (${idFieldLists(overLimit)})`;
  return `This call fetched the first ${overLimit.limit} distinct identifiers; ${overLimit.ids.length} more ${overLimit.ids.length === 1 ? 'was' : 'were'} not fetched: ${overLimit.ids.join(', ')}. ${resend}, at most ${overLimit.limit} per call, to retrieve them.`;
}

/**
 * The per-field lists of ids handed back across fields, in field order —
 * `` `pmcids`: PMC1; `dois`: 10.1/x `` — or `''` when `idType` covers them all.
 * `content[]` passes `escapeIds` to escape the caller's ids for Markdown; a
 * notice, which reaches `structuredContent`, keeps them as sent.
 */
function idFieldLists(group: IdFields, escapeIds = (ids: string) => ids): string {
  return (['pmcids', 'pmids', 'dois'] as const)
    .flatMap((field) => {
      const ids = group[field];
      return ids?.length ? [`\`${field}\`: ${escapeIds(ids.join(', '))}`] : [];
    })
    .join('; ');
}

// ─── Tool Definition ─────────────────────────────────────────────────────────

/**
 * Distinct identifiers one call fetches across `pmcids`, `pmids`, and `dois`,
 * in routing order; the rest are returned unfetched in `overLimit`. Bounds the
 * candidates every tier works per call. (#192, #222)
 */
const FETCH_LIMIT = 10;

/** Distinct identifiers one call may name across the three fields. (#222) */
const MAX_IDENTIFIERS = 50;

/**
 * Compose the tool description for the fallback tiers enabled in this
 * deployment. PMC EFetch is always present; Europe PMC (`EUROPEPMC_ENABLED`)
 * and Unpaywall (`UNPAYWALL_EMAIL`) are optional, so the advertised chain must
 * match what the server can actually deliver — otherwise the model requests
 * recoveries that silently can't happen.
 */
export function buildFulltextDescription(tiers: {
  europePmc: boolean;
  unpaywall: boolean;
}): string {
  const base =
    'Fetch full-text articles from PubMed Central as structured sections — the body, then back matter such as acknowledgments, data availability statements, declarations, and appendices — with tables and references.';
  const epmcClause =
    'Europe PMC `fullTextXML` (structured JATS for its open-access subset, preprints included)';
  const unpaywallClause =
    'Unpaywall — publisher-hosted or institutional open-access copies as HTML-as-Markdown or PDF-as-text';

  let fallback: string;
  if (tiers.europePmc && tiers.unpaywall) {
    fallback = `When PMC misses, transparently falls back to ${epmcClause}, then to ${unpaywallClause}.`;
  } else if (tiers.europePmc) {
    fallback = `When PMC misses, transparently falls back to ${epmcClause}.`;
  } else if (tiers.unpaywall) {
    fallback = `When PMC misses, falls back to ${unpaywallClause}.`;
  } else {
    fallback =
      'Full text is sourced from PubMed Central only; articles not in PMC return no full text in this configuration.';
  }

  const doiTail =
    tiers.europePmc && tiers.unpaywall
      ? '; preprints and EPMC-only OA fall through to the Europe PMC and Unpaywall layers'
      : tiers.europePmc
        ? '; open-access preprints recover via Europe PMC'
        : tiers.unpaywall
          ? '; DOIs with no PMC copy recover via Unpaywall open access'
          : '';
  const input = `Name articles by \`pmcids\` (PMC IDs directly), \`pmids\` (PubMed IDs, auto-resolved), \`dois\` (DOIs, auto-resolved to PMC via the ID Converter${doiTail}), or any mix of the three — up to ${MAX_IDENTIFIERS} distinct identifiers; the first ${FETCH_LIMIT} are fetched per call, the rest returned in \`overLimit\`; an article several of them name is fetched and returned once.`;
  const budget =
    'Two independent character controls: `maxCharacters` caps body text per article, `maxResponseCharacters` caps the whole response and defers articles past the ceiling whole, listing them in `deferred.ids` for a follow-up call.';

  return `${base} ${fallback} ${input} ${budget}`;
}

const serverConfig = getServerConfig();

export const fetchFulltextTool = tool('pubmed_fetch_fulltext', {
  description: buildFulltextDescription({
    europePmc: serverConfig.europepmcEnabled,
    unpaywall: Boolean(serverConfig.unpaywallEmail),
  }),
  annotations: { readOnlyHint: true, openWorldHint: true },
  _meta: conceptMeta([SCHEMA_SCHOLARLY_ARTICLE, EDAM_DATA_RETRIEVAL]),
  sourceUrl:
    'https://github.com/cyanheads/pubmed-mcp-server/blob/main/src/mcp-server/tools/definitions/fetch-fulltext.tool.ts',

  // Every upstream call sits behind a catch that folds the failure into
  // `unavailable[].triedTiers` — the ID routing's `idConvert` lookups as the
  // `pmc` tier's outcome — so no service reason reaches a caller, and none is
  // declared here. (#168, #319) `blank_filter` is the handler's own input
  // check, raised before any upstream request. (#186)
  errors: [
    {
      reason: 'blank_filter',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A `sections` element holds no visible character — only whitespace, or invisible characters such as a zero-width space — so it names no heading. An exactly-empty element is not blank here; it is skipped.',
      recovery:
        'Give each named `sections` element a heading term such as Methods, or make it an empty string, which is skipped; omit `sections` for no filter. The same blank element will be rejected again.',
      retryable: false,
    },
  ] as const,

  // Never advertised; rewritten to the canonical key before the schema parses.
  // Singular spellings sibling tools and this tool's own output use; a lone
  // string under one becomes a one-element array. (#221) `maxCharsPerArticle`
  // names what `maxCharacters` is, the per-article body budget. (#258)
  inputAliases: {
    pmcid: 'pmcids',
    pmcId: 'pmcids',
    pmid: 'pmids',
    doi: 'dois',
    maxCharsPerArticle: 'maxCharacters',
  },

  input: z
    .object({
      pmcids: z
        .array(pmcidStringSchema)
        .min(1)
        .max(MAX_IDENTIFIERS)
        .optional()
        .describe(
          `PMC IDs to fetch (e.g. ["PMC9575052"]). Combinable with \`pmids\` and \`dois\` — up to ${MAX_IDENTIFIERS} distinct identifiers across the three; the first ${FETCH_LIMIT} are fetched per call, the rest returned in \`overLimit\`. PMC IDs with no retrievable full text fall through to Europe PMC, then to Unpaywall on the DOI the chain resolves for them.`,
        ),
      pmids: z
        .array(pmidInputSchema('Pass PMC IDs as pmcids and DOIs as dois.'))
        .min(1)
        .max(MAX_IDENTIFIERS)
        .optional()
        .describe(
          `PubMed IDs. Combinable with \`pmcids\` and \`dois\` — up to ${MAX_IDENTIFIERS} distinct identifiers across the three; the first ${FETCH_LIMIT} are fetched per call, the rest returned in \`overLimit\`. Articles in PMC are returned as structured JATS; articles not in PMC fall through to Europe PMC (when EPMC has a \`fullTextXML\`), then to Unpaywall when \`UNPAYWALL_EMAIL\` is set and a DOI is available.`,
        ),
      // A link or `doi:` form reaches the handler as its bare DOI, so every id
      // the chain keys, counts, and echoes is the bare DOI. (#299)
      dois: z
        .array(doiInputSchema)
        .min(1)
        .max(MAX_IDENTIFIERS)
        .optional()
        .describe(
          `DOIs to resolve (e.g. ["10.21203/rs.3.rs-9010375/v1"]), one per element. Combinable with \`pmcids\` and \`pmids\` — up to ${MAX_IDENTIFIERS} distinct identifiers across the three; the first ${FETCH_LIMIT} are fetched per call, the rest returned in \`overLimit\`. Resolved to a PMCID via the PMC ID Converter and returned as structured JATS when the article is in PMC; DOIs with no PMC counterpart (preprints, EPMC-only OA) fall through to Europe PMC, then Unpaywall, when those layers are enabled.`,
        ),
      includeReferences: z
        .boolean()
        .default(false)
        .describe('Include reference list. Applies to `source=pmc` results only.'),
      includeTables: z
        .boolean()
        .default(true)
        .describe(
          "Include the article's tables — cells, captions, labels and footnotes. On by default because a dropped table takes its numbers with it. Table-dense articles pay for it: rendered tables typically add 12–17% to an article record and can more than double it. Set false to omit them, or cap the cost with `maxCharacters`, which drops tables it cannot fit whole. Applies to `source=pmc` results only.",
        ),
      includeAssets: z
        .boolean()
        .default(true)
        .describe(
          "Include the article's figures and supplementary material — `assets[]`, each with its label, caption, enclosing section and deposit pointer, and a figure's alt text and long description where the publisher deposits them. On by default because it is cheaper than tables: a median asset-bearing article grows about 10%, and the body prose already refers to these by label. Alt text, long descriptions and figure notes add a median of about 1,700 characters to an article that has them, and up to about 35,000. Set false to omit them, which also removes the `[Figure: …]` / `[Supplementary: …]` markers from the section text, since without the array they point at nothing. Prose-shaped blocks — lists, definition lists, block quotes, boxed text, preformatted blocks, displayed formulae — are section text rather than assets and this switch never affects them. Applies to `source=pmc` results only.",
        ),
      maxSections: z
        .number()
        .int()
        .min(1)
        .optional()
        .describe(
          'Maximum top-level sections, counted after `sections`. Back-matter sections count and follow the body, so a cap drops them first. The sections it drops are named per article in `sectionCap`. Applies to `source=pmc` results only.',
        ),
      sections: z
        .array(z.string())
        .optional()
        .describe(
          'Filter to specific sections by title (e.g. ["Introduction", "Methods", "Results", "Discussion"]). A term matches a section or subsection title at any nesting depth, case-insensitively, as a substring — "resul" matches "Results". Back-matter sections match the same way: by their own titles, or by their kind when they carry neither a title nor a label — "appendix" matches a section titled "Appendix A", "footnotes" an untitled footnote group. A label is never matched, so an appendix labelled "Appendix A" under a title of its own matches only on that title. A term that matches no title in an article also finds a section deposited without one, by the subject its markup declares, when it begins a usual heading for that subject: "data availability", "funding", "competing interests", "conflict of interest", "author contributions", and "supporting information" find such statements, which come back titled "Notes" or "Footnotes", or with no title. A section that matches is returned whole; one kept only because a nested subsection matched keeps its heading as a breadcrumb, with its own text cleared and only the matching branch beneath it. Tables and assets narrow with the filter: one whose section did not survive, or that sits in no section, is dropped. Empty strings are skipped, so `[""]` applies no filter; an element of only whitespace or invisible characters, such as a zero-width space, is rejected. Applies to `source=pmc` results only.',
        ),
      maxCharacters: z
        .number()
        .int()
        .min(1)
        .optional()
        .describe(
          'Per-article budget for body text, in characters. Counts `source=pmc` section and subsection text — which carries the inline blocks the parser renders in place, such as lists, definition lists, block quotes, boxed text, preformatted blocks and displayed formulae — plus table label, caption, cell and footnote text and asset label, caption and `href` text, including the alt text and long description of a figure; or the `source=unpaywall` `content` body. Titles, abstracts, identifiers, licenses, notices, and references are never counted or shortened. Shortened text ends at the last word boundary inside its allowance, so it can come back a few characters under it; a section or subsection whose allowance cannot hold its first word returns no text rather than part of that word, so it is dropped in `truncate` mode and heading-only in `outline` mode, while text that is one unbroken token, such as a sequence or URL, is cut at the allowance. The counted unit is that text alone — the Markdown grid `content[]` renders around the cells (pipes, padding, the divider row, headings) is scaffolding this budget does not measure, so a table renders longer than it costs here. Body sections are served first, then tables, then assets, then back-matter sections, each spending what is left, in document order. For tables and assets, admission stops at the first one that does not fit, a table in several parts counting as one, and every one from there on is dropped whole rather than cut mid-row or returned with a shortened caption or description, counted in `truncation.omittedTables` / `truncation.omittedAssets` and named in `truncation.articles[].omittedTableNames` / `omittedAssetNames`. Back matter takes only what remains and is shortened or dropped as body sections are; `sections` still returns it after the body. Applied after `sections`, `maxSections`, `includeReferences`, `includeTables`, and `includeAssets`, so semantic filtering is unaffected. This knob alone bounds only bodies: the response-wide ceiling it implies is this value times the number of articles returned, plus every uncounted field. Use `maxResponseCharacters` for a true whole-response ceiling. Omit for the full body.',
        ),
      maxCharactersPerSection: z
        .number()
        .int()
        .min(1)
        .optional()
        .describe(
          'Budget for a single top-level section, in characters, counting the section text plus its subsections. Combine with `maxCharacters` to cap both one section and the article; the tighter of the two wins. Applies to `source=pmc` results only.',
        ),
      maxResponseCharacters: z
        .number()
        .int()
        .min(1)
        .optional()
        .describe(
          'Opt-in ceiling for the whole response, in characters — the true response-wide counterpart to the per-article `maxCharacters`. Each article is measured as the JSON record it is returned as, after every filter and the per-article body budget: title, abstract, sections, references, identifiers, license and source metadata — every field it carries. One ledger covers all tiers, so PMC-, Europe PMC-, and Unpaywall-served articles spend the same budget. Articles are kept in the order `articles` lists them until the next one would cross the ceiling; that article and the rest are deferred whole (never partially populated) and listed in `deferred.ids`. Response envelope fields — counts, `unavailable`, `truncation`, `sectionCap`, `deferred` itself — are not counted. Omit to return every resolved article.',
        ),
      overflowMode: z
        .enum(['truncate', 'outline'])
        .default('truncate')
        .describe(
          'How to spend `maxCharacters` across an article that exceeds it. truncate: fill sections in document order, so early sections stay whole, the section the budget runs out in is cut, and every section or subsection past that point is dropped (counted in `truncation.omittedSections`). outline: every section and subsection keeps its heading, and the budget is split evenly at every level — across the top-level sections, then inside each one across its own text and each subsection — with what a short part does not need going to the rest. A part whose share would cut it to under 100 characters (or under `maxCharactersPerSection`, when that is lower) returns heading-only instead, its share going to the others, emptying the last such part first; a part that fits its share keeps all its text however short, and a cut excerpt ends at the last word boundary inside its share, so it can run somewhat under that floor. A heading the budget left empty is marked as such in the rendered text. In both modes the body sections spend the budget first and back-matter sections share what the body, tables, and assets leave. Use it to survey what an article contains before requesting specific `sections`. Ignored when no budget is set, and identical for `source=unpaywall` bodies, which have no headings to preserve.',
        ),
    })
    // Counted in each field's canonical form, the one its chain keys on, so the
    // ceiling is settled before any upstream request; the handler then fetches
    // the first FETCH_LIMIT the same way. (#192, #222)
    .superRefine((v, refinement) => {
      const distinct = new Set(requestedIds(v).map((r) => r.key));
      if (distinct.size === 0) {
        refinement.addIssue({
          code: 'custom',
          message: 'Provide at least one of `pmcids`, `pmids`, or `dois`.',
        });
      } else if (distinct.size > MAX_IDENTIFIERS) {
        refinement.addIssue({
          code: 'custom',
          message: `\`pmcids\`, \`pmids\`, and \`dois\` together name ${distinct.size} distinct identifiers; a call accepts at most ${MAX_IDENTIFIERS} and fetches the first ${FETCH_LIMIT} — split them across calls.`,
        });
      }
    }),

  output: z.object({
    articles: z
      .array(ArticleSchema)
      .describe(
        'Full-text articles in routing order — `pmcids`, then `pmids`, then `dois`, request order within each — each at the position of the id it would be deferred under, whichever tier served it. An article several ids name appears once.',
      ),
    totalReturned: z
      .number()
      .describe(
        'Number of articles in this response. Under a `maxResponseCharacters` budget this counts the kept articles only; `deferred.deferredCount` covers the rest.',
      ),
    unavailable: z
      .array(UnavailableSchema)
      .optional()
      .describe(
        'Per-identifier explanations for any requested PMIDs, PMCIDs, or DOIs with no returnable full text. `idType` names the field each id was sent in. Distinct from `deferred`: nothing here is retrievable by re-calling, and an id never appears in both. Ids past the per-call limit are listed in `overLimit`, never here.',
      ),
    truncation: TruncationSchema.optional(),
    sectionCap: SectionCapSchema.optional(),
    deferred: DeferredSchema.optional(),
    overLimit: OverLimitSchema.optional(),
  }),

  // Recovery guidance for eight cases — a `sections` filter that removed every
  // section (#80), `sections` terms that matched nothing in an article other
  // terms matched (#298), a record the chain could only retrieve as front
  // matter (#86), a table returned with no cell values (#111), a body the
  // per-article character budget shortened (#81), top-level sections
  // `maxSections` cut (#268), articles the whole-response budget withheld
  // (#100), and identifiers past the per-call fetch limit (#222).
  // Agent-facing context surfaced via ctx.enrich.notice() to structuredContent
  // and content[]; absent when none applies.
  enrichment: {
    notice: z
      .string()
      .optional()
      .describe(
        'Optional guidance for a partial or empty body. A `sections`-filter miss names the requested terms and affected article id(s) and suggests retrying without `sections` or using broader headings. A `sections` filter that matched in an article only in part names, per article, the terms that matched nothing there and points at `overflowMode: "outline"` for its headings. Both name returned articles only. A metadata-only record names the id(s) the chain could retrieve as front matter only and points at `pubmed_fetch_articles` for the abstract. A table returned with no cell values names the affected table(s), the article each came from, and why the cells cannot be recovered. A budgeted response names the characters returned versus carried and points at `truncation`. A `maxSections` cap that dropped sections names, per article, how many it kept of how many and the titles it left out, and points at `sections` or a larger cap. A response-wide budget that deferred articles names the ids to re-request. Identifiers past the per-call limit are named with the field to resend each under. Absent when none of those applies.',
      ),
    truncated: z
      .boolean()
      .optional()
      .describe(
        'True when a character budget shortened at least one returned body or withheld a whole article, when `maxSections` dropped top-level sections from a returned article, or when the call named more distinct identifiers than one call fetches. Absent when every requested identifier was fetched and every resolved article is present with its full post-filter body. The per-article body accounting is in `truncation`; the sections the cap dropped are in `sectionCap`; the withheld ids are in `deferred`; the unfetched ids are in `overLimit`.',
      ),
  },

  async handler(input, ctx) {
    // Every upstream call below runs under this one deadline, or a share of it. (#310)
    const deadline = startCallDeadline();
    const idCount =
      (input.pmcids?.length ?? 0) + (input.pmids?.length ?? 0) + (input.dois?.length ?? 0);
    ctx.log.info('Executing pubmed_fetch_fulltext', {
      hasPmcids: !!input.pmcids,
      hasPmids: !!input.pmids,
      hasDois: !!input.dois,
      idCount,
    });

    // A blank `sections` element fails the call before any upstream request;
    // every stage filters on the nonblank terms alone. (#186)
    const sectionFilter = splitSectionFilter(input.sections);
    if (sectionFilter.blank.length > 0) {
      const one = sectionFilter.blank.length === 1;
      throw ctx.fail(
        'blank_filter',
        `${sectionFilter.blank.map((path) => `\`${path}\``).join(', ')} ${one ? 'holds' : 'hold'} only whitespace or invisible characters, so ${one ? 'it names' : 'they name'} no section heading.`,
        { fields: sectionFilter.blank },
      );
    }
    const filters: PmcFilterOptions = { ...input, sections: sectionFilter.terms };

    // Settled before any upstream request: every tier below works the fetched
    // ids alone, and the rest are handed back in `overLimit`. (#222)
    const { fetched, overLimit: overLimitIds } = splitAtFetchLimit(input);

    // ── Chain tracking ──────────────────────────────────────────────────────
    // Per-input-id tier history (the `triedTiers` array on unavailable entries).
    // Keys: canonical PMID for a `pmids` entry, prefixed PMCID for a `pmcids`
    // entry, first-submitted casing for a `dois` entry — disjoint shapes, so
    // one map holds all three. `recoveredIds` collects ids the chain produced an
    // article for, so we can skip them when building `unavailable[]`.
    const chainByInput = new Map<string, z.infer<typeof TriedTierSchema>[]>();
    const recoveredIds = new Set<string>();
    // Per-input-id set of tiers this deployment has not configured AND that
    // could have served that id — the `unqueriedTiers` array on unavailable
    // entries. Insertion order is chain order, so the array reads in the order
    // the tiers would have run. A tier skipped as inapplicable is never marked;
    // that is a settled answer, not an incomplete search. (#110)
    const unqueriedByInput = new Map<string, Set<z.infer<typeof UnqueriedTierSchema>>>();
    const markUnqueried = (inputId: string, tier: z.infer<typeof UnqueriedTierSchema>) => {
      const tiers = unqueriedByInput.get(inputId) ?? new Set<z.infer<typeof UnqueriedTierSchema>>();
      tiers.add(tier);
      unqueriedByInput.set(inputId, tiers);
    };
    // Back-map from a prefixed PMCID to the input id that owns its record — the
    // PMC ID itself, or the PMID or DOI the converter placed on it — so the PMC
    // stage attributes recoveries and misses to the original input id.
    const pmcidToInputId = new Map<string, string>();
    // A DOI the routing learned for a PMC record — from the converter, or from a
    // `dois` entry that named it — so a PMC miss can still reach Unpaywall
    // without another lookup, whichever field owns the record.
    const doiByPmcRecord = new Map<string, string>();
    // Articles whose `sections` filter removed every section, or matched only some
    // of its terms — collected across the PMC and EPMC stages to drive their
    // recovery notices via ctx.enrich.notice (#80, #298).
    const sectionFilterMisses: ArticleSectionFilterMiss[] = [];
    // Input ids whose PMC or EPMC record carried no body sections at all. Those
    // records are not full-text hits, so the chain continues past them; ids still
    // unrecovered at the end drive the metadata-only recovery notice (#86).
    const bodylessInputIds = new Set<string>();
    // Per-article character accounting collected across all three stages, plus
    // the running count of sections the budget dropped. Empty when no budget was
    // requested or nothing exceeded it (#81).
    const truncatedArticles: z.infer<typeof TruncatedArticleSchema>[] = [];
    let omittedSections = 0;
    // Per-article lists of the top-level sections `maxSections` cut, from the
    // PMC and EPMC stages. Empty when no cap was set or none cut a section. (#268)
    const sectionCapArticles: z.infer<typeof SectionCapArticleSchema>[] = [];
    // The input id each returned article was requested under, so the
    // whole-response budget can hand deferred articles back as identifiers the
    // caller can re-submit rather than whatever id the article happens to
    // carry — a `pmids` request recovers articles keyed by PMCID. (#100)
    const inputIdByArticle = new Map<FulltextArticle, string>();
    // The caller's own spellings of each chain key, each with the field it was
    // sent in, so `unavailable[]` and `deferred` report what was submitted and
    // where. A PMID's chain runs on its canonical form and a DOI's once however
    // many casings name it, so those keys gather several spellings; a PMC ID is
    // reported in its `PMC<digits>` key form. The first entry is the key's own,
    // the id that opened the chain; an id that reaches a record another one
    // already owns is folded in after it (see `joinChain`). (#161, #166, #192)
    const callerIds = new Map<string, CallerId[]>();
    const addCallerId = (key: string, callerId: CallerId) => {
      const spellings = callerIds.get(key) ?? [];
      if (!spellings.some((s) => s.id === callerId.id && s.idType === callerId.idType)) {
        spellings.push(callerId);
      }
      callerIds.set(key, spellings);
    };
    // A joined spelling's own tiers from before its join, and the length of the
    // owner's chain at that point: it reports those tiers, then only what the
    // owner's chain gained afterwards, never a step another id took. (#192)
    const ownChainOf = new Map<
      CallerId,
      { tried: z.infer<typeof TriedTierSchema>[]; from: number }
    >();
    /**
     * Fold `joiner` into `owner` once both are known to name one record: the
     * joiner's spellings become caller ids of the owner's chain, so the record is
     * worked once and every spelling is recovered with it, or reported
     * unavailable with its own tiers up to the join and the owner's after. (#192)
     */
    const joinChain = (joiner: string, owner: string) => {
      const joinerChain = chainByInput.get(joiner) ?? [];
      const from = chainByInput.get(owner)?.length ?? 0;
      for (const callerId of callerIds.get(joiner) ?? []) {
        const own = ownChainOf.get(callerId);
        const tried = [...(own?.tried ?? []), ...joinerChain.slice(own?.from ?? 0)];
        ownChainOf.set(callerId, { tried, from });
        addCallerId(owner, callerId);
      }
      callerIds.delete(joiner);
      chainByInput.delete(joiner);
      unqueriedByInput.delete(joiner);
      if (bodylessInputIds.delete(joiner)) bodylessInputIds.add(owner);
    };

    const budget: BudgetOptions = {
      overflowMode: input.overflowMode,
      ...(input.maxCharacters !== undefined && { maxCharacters: input.maxCharacters }),
      ...(input.maxCharactersPerSection !== undefined && {
        maxCharactersPerSection: input.maxCharactersPerSection,
      }),
    };

    // ── Routing → produce the buckets the staged chain consumes ─────────────
    // `pmcids`, then `pmids`, then `dois`: the first id to reach a record owns
    // it, so the PMC IDs claim their records before any converter answer is
    // placed. Fallback candidates are bucketed by the field that owns them and
    // run in that order, which is how a later tier picks a record's owner too.
    const pmcIds: string[] = [];
    const pending: Record<IdType, FallbackCandidate[]> = { pmcid: [], pmid: [], doi: [] };

    // Send a PMCID to PMC EFetch under the input id that named it. A second
    // input id that reaches the same PMC record — two DOIs for one article, or
    // a PMID for a PMC ID already given — joins the first one's chain as
    // another spelling of it: the record is fetched once, and both ids are
    // recovered, or reported unavailable with that chain, rather than the later
    // id taking the PMCID over and leaving the earlier one with an empty chain.
    const routeToPmc = (inputId: string, pmcid: string) => {
      const prefixed = normalizePmcid(pmcid);
      const owner = pmcidToInputId.get(prefixed);
      if (owner === undefined) {
        pmcIds.push(prefixed);
        pmcidToInputId.set(prefixed, inputId);
        return;
      }
      if (owner !== inputId) joinChain(inputId, owner);
    };
    const noteRecordDoi = (pmcid: string, doi: string | undefined) => {
      const prefixed = normalizePmcid(pmcid);
      if (doi && !doiByPmcRecord.has(prefixed)) doiByPmcRecord.set(prefixed, doi);
    };

    // `PMC123`, `pmc123`, `123` and `PMC0123` name one record; it runs the
    // chain once, keyed and reported in `PMC<digits>` form. (#170)
    for (const id of fetched.pmcids) {
      const key = normalizePmcid(id);
      if (!chainByInput.has(key)) chainByInput.set(key, []);
      addCallerId(key, { id: key, idType: 'pmcid' });
      routeToPmc(key, key);
    }

    // The ID Converter parses `00000001` as PMID 1 yet reports it "not found
    // in PMC", and every later stage answers with NCBI's own PMID, so the chain
    // runs once per distinct PMID in its canonical form. (#161)
    for (const id of fetched.pmids) addCallerId(normalizePmid(id), { id, idType: 'pmid' });
    const pmids = [...new Set(fetched.pmids.map(normalizePmid))];
    // DOIs resolve through the converter too, so PMC-indexed DOIs reach PMC
    // EFetch instead of going straight to the EPMC/Unpaywall fallback (which
    // misses articles whose only OA copy is the PMC JATS).
    //
    // DOIs are case-insensitive, and the converter echoes one casing in
    // `requested-id` for DOIs that differ only in case, so every casing of a
    // DOI shares one chain, keyed by the first spelling submitted, and
    // converter records are matched to it case-insensitively. (#166) A link or
    // `doi:` form is already its bare DOI here, so it shares that chain. (#299)
    const chainKeyByDoi = new Map<string, string>();
    for (const doi of fetched.dois) {
      const key = chainKeyByDoi.get(doi.toLowerCase()) ?? doi;
      chainKeyByDoi.set(doi.toLowerCase(), key);
      addCallerId(key, { id: doi, idType: 'doi' });
    }
    const dois = [...new Set(chainKeyByDoi.values())];
    for (const key of [...pmids, ...dois]) chainByInput.set(key, []);

    // The fallback tiers this deployment runs, read up front: whether a later
    // tier could still serve what a step misses decides that step's deadline.
    const epmc = getEuropePmcService();
    const unpaywall = getUnpaywallService();
    /**
     * The deadline a tier runs under, taken as it starts: half the time left
     * while a later tier could still serve what this one misses, so a tier that
     * hangs leaves the rest time to answer; the rest of the deadline otherwise.
     */
    const tierDeadline = (laterTier: boolean): CallDeadline =>
      laterTier ? shareDeadline(deadline) : deadline;

    // The two lookups are independent, and their answers are placed in field
    // order. A lookup that fails is the `pmc` tier's outcome for every id it was
    // resolving, and those ids go on to Europe PMC and Unpaywall the way an id
    // the converter has no record for does; the other lookup's answer is placed
    // as usual. Both run under one share of the deadline while a later tier can
    // still serve an id (PMC EFetch for a PMC ID in the call, or a fallback
    // tier), so a hung lookup leaves that tier time, and under the whole
    // deadline otherwise. (#319)
    const lookupOptions = {
      signal: ctx.signal,
      deadline: tierDeadline(pmcIds.length > 0 || epmc !== undefined || unpaywall !== undefined),
    };
    /**
     * One routing lookup's records, and on any failure but the caller's
     * cancellation, the `pmc` entry every id it was resolving takes in place of
     * the converter's "no record" note.
     */
    const routingLookup = async (
      ids: string[],
      idType: 'pmid' | 'doi',
    ): Promise<{ records: IdConvertRecord[]; failure?: z.infer<typeof TriedTierSchema> }> => {
      if (ids.length === 0) return { records: [] };
      try {
        return { records: await getNcbiService().idConvert(ids, idType, lookupOptions) };
      } catch (error: unknown) {
        if (ctx.signal.aborted) throw error;
        const detail = tierFailureDetail(error, 'ID Converter lookup failed');
        ctx.log.warning('ID Converter routing lookup failed; its ids go on to the fallback tiers', {
          idType,
          idCount: ids.length,
          error: detail,
        });
        return { records: [], failure: { tier: 'pmc', outcome: 'service-error', detail } };
      }
    };
    const [pmidLookup, doiLookup] = await Promise.all([
      routingLookup(pmids, 'pmid'),
      routingLookup(dois, 'doi'),
    ]);
    /**
     * The `pmc` entry for an id its lookup left unresolved: that lookup's
     * failure, else the converter's "no record" note.
     */
    const unresolvedEntry = (
      failure: z.infer<typeof TriedTierSchema> | undefined,
      kind: 'PMID' | 'DOI',
    ): z.infer<typeof TriedTierSchema> =>
      failure
        ? { ...failure }
        : {
            tier: 'pmc',
            outcome: 'not-attempted',
            detail: `ID Converter returned no record for this ${kind}`,
          };

    const seenPmids = new Set<string>();
    for (const r of pmidLookup.records) {
      const { pmid } = r;
      if (pmid === undefined) continue;
      seenPmids.add(pmid);
      if (r.pmcid) {
        noteRecordDoi(r.pmcid, r.doi);
        routeToPmc(pmid, r.pmcid);
      } else {
        chainByInput.get(pmid)?.push({
          tier: 'pmc',
          outcome: 'not-attempted',
          detail: 'PMID has no PMC counterpart',
        });
        pending.pmid.push({ idType: 'pmid', id: pmid, ...(r.doi && { doi: r.doi }) });
      }
    }
    for (const requested of pmids) {
      if (!seenPmids.has(requested)) {
        chainByInput.get(requested)?.push(unresolvedEntry(pmidLookup.failure, 'PMID'));
        pending.pmid.push({ idType: 'pmid', id: requested });
      }
    }

    const seenDois = new Set<string>();
    for (const r of doiLookup.records) {
      // Match on the echoed `requested-id`, not `r.doi`: the record's own DOI
      // can be cased differently from anything the caller sent.
      const doi = chainKeyByDoi.get(r['requested-id'].toLowerCase());
      if (doi === undefined) continue;
      seenDois.add(doi);
      if (r.pmcid) {
        noteRecordDoi(r.pmcid, doi);
        routeToPmc(doi, r.pmcid);
      } else {
        chainByInput.get(doi)?.push({
          tier: 'pmc',
          outcome: 'not-attempted',
          detail: 'DOI has no PMC counterpart',
        });
        pending.doi.push({ idType: 'doi', id: doi, doi });
      }
    }
    for (const requested of dois) {
      if (!seenDois.has(requested)) {
        chainByInput.get(requested)?.push(unresolvedEntry(doiLookup.failure, 'DOI'));
        pending.doi.push({ idType: 'doi', id: requested, doi: requested });
      }
    }

    // Route PMC-missed prefixed PMCIDs on to the remaining tiers, each as a
    // candidate of the field that owns its record — which decides how Europe
    // PMC searches for it and which id an Unpaywall article is stamped with. A
    // DOI the routing learned for the record rides along, sparing Unpaywall a
    // lookup; a DOI owner carries its own.
    const routePmcMissesToFallback = (missingPrefixed: string[]) => {
      for (const prefixed of missingPrefixed) {
        const owner = pmcidToInputId.get(prefixed) ?? prefixed;
        const idType = callerIds.get(owner)?.[0]?.idType;
        if (idType === undefined) continue;
        const doi = idType === 'doi' ? owner : doiByPmcRecord.get(prefixed);
        pending[idType].push({ idType, id: owner, ...(doi && { doi }) });
      }
    };

    // ── Stage 1: PMC EFetch ─────────────────────────────────────────────────
    // Wrapped so transient NCBI failures fall through to EPMC/Unpaywall rather
    // than sinking the whole batch — the chain's contract is graceful fallback.
    let pmcArticles: z.infer<typeof PmcArticleSchema>[] = [];

    /** Record `entry` on every id sent to PMC EFetch and route them all on. */
    const passOverPmc = (entry: z.infer<typeof TriedTierSchema>) => {
      for (const prefixed of pmcIds) {
        const inputId = pmcidToInputId.get(prefixed) ?? prefixed;
        chainByInput.get(inputId)?.push({ ...entry });
      }
      routePmcMissesToFallback(pmcIds);
    };

    if (pmcIds.length > 0 && !hasTimeLeft(deadline, ctx.signal)) {
      passOverPmc(outOfTime('pmc'));
    } else if (pmcIds.length > 0) {
      try {
        // PMC EFetch is sent each PMC ID's digits; an all-zero ID's `0` gets
        // its empty-list envelope back. (#170)
        const xmlData = await getNcbiService().eFetch<JatsNodeList>(
          { db: 'pmc', id: pmcIds.map((id) => id.slice('PMC'.length)).join(','), retmode: 'xml' },
          {
            retmode: 'xml',
            useOrderedParser: true,
            usePost: pmcIds.length > 5,
            signal: ctx.signal,
            deadline: tierDeadline(epmc !== undefined || unpaywall !== undefined),
          },
        );

        const articleSet = findOne(xmlData, 'pmc-articleset');
        if (!articleSet) {
          throw serializationError('PMC EFetch response missing pmc-articleset wrapper');
        }

        // A parsed article with no body sections is front matter only — PMC
        // returns one whenever the publisher blocks full-text XML download. It
        // is not a hit: it never enters `articles[]`, and its id is routed to
        // the remaining tiers like any other PMC miss. (#86)
        const bodylessPmcIds = new Set<string>();
        const parsed: z.infer<typeof PmcArticleSchema>[] = [];
        for (const node of findAll(articleSet, 'article')) {
          const parsedArticle = parsePmcArticle(node);
          if (isBodylessArticle(parsedArticle)) {
            if (parsedArticle.pmcId) bodylessPmcIds.add(parsedArticle.pmcId);
            continue;
          }
          const {
            article: after,
            bodySectionCount,
            filterMiss,
            pastCap,
          } = applyPmcFilters(parsedArticle, filters);
          if (filterMiss) sectionFilterMisses.push({ id: articleDisplayId(after), ...filterMiss });
          if (pastCap.length > 0) {
            sectionCapArticles.push({ id: articleDisplayId(after), omittedSections: pastCap });
          }
          const budgeted = applyPmcBudget(after, budget, bodySectionCount);
          omittedSections += budgeted.omittedSections;
          if (budgeted.truncation) {
            truncatedArticles.push({
              id: articleDisplayId(after),
              source: 'pmc',
              ...budgeted.truncation,
            });
          }
          const article = {
            source: 'pmc' as const,
            viaSource: 'pmc' as const,
            ...budgeted.article,
          };
          parsed.push(article);
          if (article.pmcId) {
            inputIdByArticle.set(article, pmcidToInputId.get(article.pmcId) ?? article.pmcId);
          }
        }
        pmcArticles = parsed;

        const returnedPmcIds = new Set(
          pmcArticles.map((a) => a.pmcId).filter((id): id is string => !!id),
        );
        for (const prefixed of returnedPmcIds) {
          recoveredIds.add(pmcidToInputId.get(prefixed) ?? prefixed);
        }
        const missing = pmcIds.filter((id) => !returnedPmcIds.has(id));
        for (const prefixed of missing) {
          const inputId = pmcidToInputId.get(prefixed) ?? prefixed;
          if (bodylessPmcIds.has(prefixed)) {
            bodylessInputIds.add(inputId);
            chainByInput.get(inputId)?.push({
              tier: 'pmc',
              outcome: 'no-body',
              detail: 'PMC returned front matter and abstract only, with no body sections',
            });
          } else {
            chainByInput.get(inputId)?.push({ tier: 'pmc', outcome: 'miss' });
          }
        }
        routePmcMissesToFallback(missing);
      } catch (error: unknown) {
        if (ctx.signal.aborted) throw error;
        const detail = tierFailureDetail(error);
        ctx.log.warning('PMC EFetch failed; chain continues with next layer', {
          pmcIdCount: pmcIds.length,
          error: detail,
        });
        passOverPmc({ tier: 'pmc', outcome: 'service-error', detail });
      }
    }
    // The records PMC EFetch served, by PMCID, under the id that owns each: the
    // ID Converter can miss a PMC record a Europe PMC hit links, and that hit
    // joins the owner rather than fetching the article again. (#192)
    const servedByPmc = new Map<string, string>();
    for (const a of pmcArticles) {
      if (a.pmcId) servedByPmc.set(a.pmcId, inputIdByArticle.get(a) ?? a.pmcId);
    }

    // ── Stage 2: Europe PMC fullTextXML ─────────────────────────────────────
    // Each candidate's `id` is its own chain key from here on: a PMC miss is
    // routed under the id that owns the record.
    let candidates = [...pending.pmcid, ...pending.pmid, ...pending.doi];
    const epmcHasTime = hasTimeLeft(deadline, ctx.signal);
    const epmcOutcomes: EpmcStageOutput =
      epmc && epmcHasTime
        ? await runEpmcStage(epmc, {
            candidates,
            servedByPmc,
            input: filters,
            budget,
            ctx,
            deadline: tierDeadline(unpaywall !== undefined),
          })
        : {
            articles: [],
            articleInputIds: new Map(),
            joins: [],
            outcomes: new Map(),
            remaining: candidates,
            sectionFilterMisses: [],
            truncatedArticles: [],
            sectionCapArticles: [],
            omittedSections: 0,
          };

    pmcArticles = pmcArticles.concat(epmcOutcomes.articles);
    truncatedArticles.push(...epmcOutcomes.truncatedArticles);
    sectionCapArticles.push(...epmcOutcomes.sectionCapArticles);
    omittedSections += epmcOutcomes.omittedSections;
    for (const [article, candidateId] of epmcOutcomes.articleInputIds) {
      inputIdByArticle.set(article, candidateId);
    }

    // Fold EPMC outcomes into each id's chain. EPMC-served articles count as
    // recovered, so their ids are added to `recoveredIds` here.
    if (!epmc) {
      // EPMC searches by PMID, PMCID, and DOI alike, so it could have served
      // every candidate that reached this stage — no applicability test.
      for (const c of candidates) {
        chainByInput.get(c.id)?.push({
          tier: 'europepmc',
          outcome: 'not-attempted',
          detail: 'EUROPEPMC_ENABLED=false',
        });
        markUnqueried(c.id, 'europepmc');
      }
    } else if (!epmcHasTime) {
      for (const c of candidates) chainByInput.get(c.id)?.push(outOfTime('europepmc'));
    } else {
      // A candidate whose search reached a record an earlier one already owns
      // joins that chain before the owner's outcome lands on it. (#192)
      for (const { id, owner } of epmcOutcomes.joins) joinChain(id, owner);
      for (const [inputId, outcome] of epmcOutcomes.outcomes) {
        if (outcome.kind === 'hit') {
          recoveredIds.add(inputId);
          continue;
        }
        if (outcome.kind === 'no-body') bodylessInputIds.add(inputId);
        chainByInput.get(inputId)?.push(epmcTierFromOutcome(outcome));
      }
    }

    candidates = epmcOutcomes.remaining;
    sectionFilterMisses.push(...epmcOutcomes.sectionFilterMisses);

    // ── Stage 3: Unpaywall fallback ─────────────────────────────────────────
    const fallbackArticles: z.infer<typeof UnpaywallArticleSchema>[] = [];

    // Detail of a DOI-backfill lookup that threw, per field. A candidate still
    // DOI-less after one of these is an unknown, not a settled absence: it
    // reports `doi-lookup-failed` rather than `no-doi`. (#119)
    let pmcidDoiLookupFailure: string | undefined;
    let pmidDoiLookupFailure: string | undefined;

    /** The Unpaywall tier entry for a candidate that reached the stage with no DOI. */
    const doilessTierEntry = (failure: string | undefined): z.infer<typeof TriedTierSchema> => ({
      tier: 'unpaywall',
      outcome: failure ? 'doi-lookup-failed' : 'no-doi',
      ...(failure && { detail: failure }),
    });

    // Candidates reach Unpaywall on the DOI the chain already holds — a `dois`
    // entry's own, one the routing learned for a PMC record, or one a Europe
    // PMC hit carried, captured on non-hit outcomes too (#88). The rest are
    // backfilled: a PMC ID through the PMC ID Converter, which returns DOIs for
    // PMC-indexed records, and only when Unpaywall is configured; a PMID from
    // PubMed metadata (db=pubmed), since the converter returns DOIs only for
    // articles it has in PMC. The two lookups are independent, and share one
    // deadline: a share of the time left when Unpaywall runs after them, so a
    // hung lookup still leaves the candidates that hold a DOI time to resolve.
    const backfillPmcidDois = async (
      pmcids: string[],
      lookupDeadline: CallDeadline,
    ): Promise<Map<string, string>> => {
      const found = new Map<string, string>();
      if (pmcids.length === 0) return found;
      try {
        const records = await getNcbiService().idConvert(pmcids, 'pmcid', {
          signal: ctx.signal,
          deadline: lookupDeadline,
        });
        for (const r of records) {
          if (r.pmcid && r.doi) {
            found.set(normalizePmcid(r.pmcid), r.doi);
          }
        }
      } catch (error: unknown) {
        if (ctx.signal.aborted) throw error;
        pmcidDoiLookupFailure = tierFailureDetail(error);
        ctx.log.warning('Failed to resolve PMCID → DOI for the Unpaywall fallback', {
          error: pmcidDoiLookupFailure,
          pmcidCount: pmcids.length,
        });
      }
      return found;
    };
    const backfillPmidDois = async (
      pmidsNeedingDoi: string[],
      lookupDeadline: CallDeadline,
    ): Promise<Map<string, string>> => {
      if (pmidsNeedingDoi.length === 0) return new Map();
      try {
        return await fetchPubmedDois(pmidsNeedingDoi, ctx.signal, lookupDeadline);
      } catch (error: unknown) {
        if (ctx.signal.aborted) throw error;
        pmidDoiLookupFailure = tierFailureDetail(error);
        ctx.log.warning('Failed to batch-fetch DOIs from PubMed for Unpaywall fallback', {
          error: pmidDoiLookupFailure,
          pmidCount: pmidsNeedingDoi.length,
        });
        return new Map();
      }
    };
    const needingDoi = (idType: IdType) =>
      candidates.filter((c) => c.idType === idType && !c.doi).map((c) => c.id);
    // With the deadline spent, neither lookup runs: a candidate left without a
    // DOI is then unlooked-up, never a settled `no-doi`.
    const doiLookupsRan = hasTimeLeft(deadline, ctx.signal);
    let [pmcidDois, pmidDois] = [new Map<string, string>(), new Map<string, string>()];
    if (doiLookupsRan) {
      const lookupDeadline = tierDeadline(unpaywall !== undefined);
      [pmcidDois, pmidDois] = await Promise.all([
        unpaywall ? backfillPmcidDois(needingDoi('pmcid'), lookupDeadline) : pmcidDois,
        backfillPmidDois(needingDoi('pmid'), lookupDeadline),
      ]);
    }
    const backfilled = { pmcid: pmcidDois, pmid: pmidDois, doi: new Map<string, string>() };
    candidates = candidates.map((c) => {
      const doi = c.doi ?? backfilled[c.idType].get(c.id);
      return doi ? { ...c, doi } : c;
    });

    if (!unpaywall) {
      for (const c of candidates) {
        // `fetchPubmedDois` has already run, so a PMID with no DOI could not
        // have reached Unpaywall configured or not — that is `no-doi`, a real
        // answer, not an incomplete search, unless the lookup itself threw. A
        // PMC ID's DOI is looked up only for Unpaywall, so its absence means
        // "never looked up", and the tier stays a genuine unknown and is marked
        // — as is a PMID's whose lookup the spent deadline skipped.
        if (!c.doi && c.idType === 'pmid' && doiLookupsRan) {
          chainByInput.get(c.id)?.push(doilessTierEntry(pmidDoiLookupFailure));
          continue;
        }
        chainByInput.get(c.id)?.push({
          tier: 'unpaywall',
          outcome: 'not-attempted',
          detail: 'UNPAYWALL_EMAIL is not set',
        });
        markUnqueried(c.id, 'unpaywall');
      }
    } else {
      // The last tier: every DOI resolves under the deadline itself, one object
      // for all of them and for each one's download.
      const unpaywallHasTime = hasTimeLeft(deadline, ctx.signal);
      // One resolve per DOI, case-insensitively: a later candidate carrying a
      // DOI an earlier one holds joins that chain, and the article is stamped
      // with the owner's identifier. (#192)
      const ownerByDoi = new Map<string, FallbackCandidate & { doi: string }>();
      for (const c of candidates) {
        if (!c.doi) {
          const failure = c.idType === 'pmcid' ? pmcidDoiLookupFailure : pmidDoiLookupFailure;
          chainByInput
            .get(c.id)
            ?.push(doiLookupsRan ? doilessTierEntry(failure) : outOfTime('unpaywall'));
          continue;
        }
        if (!unpaywallHasTime) {
          chainByInput.get(c.id)?.push(outOfTime('unpaywall'));
          continue;
        }
        const owner = ownerByDoi.get(c.doi.toLowerCase());
        if (owner) joinChain(c.id, owner.id);
        else ownerByDoi.set(c.doi.toLowerCase(), { ...c, doi: c.doi });
      }
      // `resolveUnpaywall` catches its own failures so this Promise.all
      // doesn't reject under normal operation.
      const outcomes = await Promise.all(
        [...ownerByDoi.values()].map(async (c) => ({
          inputId: c.id,
          // A PMC ID or PMID is stamped on the article so a partially-recovered
          // batch reports its successes and its failures under the same
          // identifier; Unpaywall itself only knows the DOI. (#92)
          result: await resolveUnpaywall(
            {
              ...(c.idType === 'pmcid' && { pmcId: c.id }),
              ...(c.idType === 'pmid' && { pmid: c.id }),
              doi: c.doi,
              epmcTitle: c.title,
              budget,
            },
            unpaywall,
            ctx,
            deadline,
          ),
        })),
      );
      for (const { inputId, result } of outcomes) {
        if ('article' in result) {
          fallbackArticles.push(result.article);
          inputIdByArticle.set(result.article, inputId);
          if (result.truncation) truncatedArticles.push(result.truncation);
          recoveredIds.add(inputId);
        } else {
          const u = result.unavailable;
          chainByInput.get(inputId)?.push({
            tier: 'unpaywall',
            outcome: unpaywallReasonToTierOutcome(u.reason),
            ...(u.detail && { detail: u.detail }),
          });
        }
      }
    }

    // ── Assemble unavailable[] from chains ──────────────────────────────────
    const unavailable: z.infer<typeof UnavailableSchema>[] = [];
    for (const [id, chain] of chainByInput) {
      if (recoveredIds.has(id)) continue;
      const unqueried = unqueriedByInput.get(id);
      for (const callerId of callerIds.get(id) ?? []) {
        const own = ownChainOf.get(callerId);
        const triedTiers = own ? [...own.tried, ...chain.slice(own.from)] : chain;
        unavailable.push({
          id: callerId.id,
          idType: callerId.idType,
          reason: reasonFromChain(triedTiers),
          triedTiers,
          ...(unqueried?.size && { unqueriedTiers: [...unqueried] }),
        });
      }
    }

    // Each article is handed back under the first spelling of the id that owns
    // it, in the field that id was sent in. Every recovery site records the
    // owner; a PMC record that came back without a PMC ID has none, and is
    // reported under the id it carries — the total-function fallback, not an
    // expected path.
    const handBackId = (a: FulltextArticle): CallerId => {
      const key = inputIdByArticle.get(a);
      const owner = key === undefined ? undefined : callerIds.get(key)?.[0];
      return (
        owner ?? { id: articleDisplayId(a), idType: a.pmcId ? 'pmcid' : a.pmid ? 'pmid' : 'doi' }
      );
    };
    // Articles run in routing order, each at the position of the id it is
    // handed back under: PMC EFetch answers in an order that is neither the
    // request's nor stable between calls, and the tiers finish in tier order,
    // so neither can decide what a budget keeps. An article with no owner sorts
    // last; the sort is stable. (#235)
    const routingPosition = new Map<string, number>();
    for (const [index, { key }] of requestedIds(fetched).entries()) {
      if (!routingPosition.has(key)) routingPosition.set(key, index);
    }
    const positionOf = (a: FulltextArticle) => {
      const { idType, id } = handBackId(a);
      return routingPosition.get(requestKey(idType, id)) ?? routingPosition.size;
    };
    const resolved: FulltextArticle[] = [...pmcArticles, ...fallbackArticles]
      .map((article) => ({ article, position: positionOf(article) }))
      .sort((a, b) => a.position - b.position)
      .map(({ article }) => article);

    // Whole-response budget: fill with complete records in routing order and
    // hand the rest back as identifiers the caller can re-submit. One ledger for
    // every tier — a PMC-served article and an Unpaywall-served one spend the
    // same characters. Without `maxResponseCharacters` nothing is measured.
    // (#100)
    const ceiling = input.maxResponseCharacters;
    const fit = ceiling === undefined ? undefined : fitWholeItems(resolved, ceiling);
    const articles = fit?.kept ?? resolved;
    const nextDeferredCharacters = fit?.nextDeferredCharacters;
    const deferredIds = (fit?.deferred ?? []).map(handBackId);
    const deferred: z.infer<typeof DeferredSchema> | undefined =
      ceiling !== undefined && nextDeferredCharacters !== undefined && fit
        ? {
            maxResponseCharacters: ceiling,
            returnedCharacters: fit.keptCharacters,
            deferredCount: fit.deferred.length,
            ...groupIdsByField(deferredIds),
            nextDeferredCharacters,
          }
        : undefined;
    const overLimit: z.infer<typeof OverLimitSchema> | undefined =
      overLimitIds.length > 0
        ? { limit: FETCH_LIMIT, ...groupIdsByField(overLimitIds) }
        : undefined;

    // A deferred article takes its body accounting out of the response with it —
    // those counts describe text the caller never received.
    if (fit) {
      for (const article of fit.deferred) {
        const id = articleDisplayId(article);
        const index = truncatedArticles.findIndex((t) => t.id === id);
        if (index === -1) continue;
        const [dropped] = truncatedArticles.splice(index, 1);
        if (dropped) {
          omittedSections -= countDroppedSections(dropped.sections ?? [], input.overflowMode);
        }
      }
    }

    // The per-article ledgers fill as the tiers finish; listed in the returned
    // articles' routing order so identical calls report them identically. (#235)
    const articleRank = new Map(articles.map((a, i) => [articleDisplayId(a), i]));
    const rankOf = (id: string) => articleRank.get(id) ?? articleRank.size;
    truncatedArticles.sort((a, b) => rankOf(a.id) - rankOf(b.id));
    // Listed for the returned articles alone: a deferred article's entry leaves
    // the response with it, as its body accounting does — the deferral notice
    // names it instead. (#268, #298)
    const filterMisses = sectionFilterMisses
      .filter((m) => articleRank.has(m.id))
      .sort((a, b) => rankOf(a.id) - rankOf(b.id));
    const cappedArticles = sectionCapArticles
      .filter((a) => articleRank.has(a.id))
      .sort((a, b) => rankOf(a.id) - rankOf(b.id));
    const sectionCap: z.infer<typeof SectionCapSchema> | undefined =
      input.maxSections !== undefined && cappedArticles.length > 0
        ? { maxSections: input.maxSections, articles: cappedArticles }
        : undefined;

    ctx.log.info('pubmed_fetch_fulltext completed', {
      requested: idCount,
      returned: articles.length,
      pmcHits: pmcArticles.filter((a) => a.viaSource === 'pmc').length,
      epmcHits: pmcArticles.filter((a) => a.viaSource === 'europepmc').length,
      unpaywallHits: fallbackArticles.length,
      unavailable: unavailable.length,
      ...(deferred && { deferred: deferred.deferredCount }),
      ...(overLimit && { overLimit: overLimit.ids.length }),
    });

    // Summed off the per-article entries rather than carried through every
    // stage, so a deferred article's dropped tables leave the roll-up together
    // with its entry when the splice above removes it. (#111)
    const omittedTables = truncatedArticles.reduce((n, a) => n + (a.omittedTables ?? 0), 0);
    const omittedAssets = truncatedArticles.reduce((n, a) => n + (a.omittedAssets ?? 0), 0);

    // Rolled up only when the budget actually removed characters, so an
    // under-budget request returns exactly what it did before the budget
    // controls existed. (#81)
    const truncation: z.infer<typeof TruncationSchema> | undefined =
      truncatedArticles.length > 0
        ? {
            mode: input.overflowMode,
            ...(input.maxCharacters !== undefined && { maxCharacters: input.maxCharacters }),
            ...(input.maxCharactersPerSection !== undefined && {
              maxCharactersPerSection: input.maxCharactersPerSection,
            }),
            originalCharacters: truncatedArticles.reduce((n, a) => n + a.originalCharacters, 0),
            returnedCharacters: truncatedArticles.reduce((n, a) => n + a.returnedCharacters, 0),
            omittedSections,
            ...(omittedTables > 0 && { omittedTables }),
            ...(omittedAssets > 0 && { omittedAssets }),
            articles: truncatedArticles,
          }
        : undefined;

    // Only the last ctx.enrich.notice survives, so the applicable fragments are
    // collected and emitted once.
    const notices: string[] = [];
    const emptiedIds = filterMisses.filter((m) => m.kind === 'all').map((m) => m.id);
    if (emptiedIds.length > 0) {
      notices.push(buildSectionFilterMissNotice(emptiedIds, sectionFilter.terms));
    }
    const partialMisses = filterMisses.filter((m) => m.kind === 'some');
    if (partialMisses.length > 0) {
      notices.push(buildUnmatchedTermsNotice(partialMisses, sectionFilter.terms.length));
    }
    const unrecoveredBodyless = [...bodylessInputIds].filter((id) => !recoveredIds.has(id));
    if (unrecoveredBodyless.length > 0) notices.push(buildBodylessNotice(unrecoveredBodyless));
    const unextractableTables = collectUnextractableTables(articles);
    if (unextractableTables.length > 0) {
      notices.push(buildUnextractableTablesNotice(unextractableTables));
    }
    if (truncation) {
      notices.push(buildTruncationNotice(truncation));
      ctx.enrich({ truncated: true });
    }
    if (sectionCap) {
      notices.push(buildSectionCapNotice(sectionCap));
      ctx.enrich({ truncated: true });
    }
    if (deferred) {
      notices.push(
        buildDeferralNotice(deferred, {
          noun: 'article',
          ids: deferred.ids.join(', '),
          recall: deferred.idType
            ? `pubmed_fetch_fulltext with those ids under \`${deferred.idType}s\``
            : `pubmed_fetch_fulltext with each id under its own field (${idFieldLists(deferred)})`,
        }),
      );
      ctx.enrich({ truncated: true });
    }
    if (overLimit) {
      notices.push(buildOverLimitNotice(overLimit));
      ctx.enrich({ truncated: true });
    }
    if (notices.length > 0) ctx.enrich.notice(notices.join(' '));

    return {
      articles,
      totalReturned: articles.length,
      ...(unavailable.length > 0 && { unavailable }),
      ...(truncation && { truncation }),
      ...(sectionCap && { sectionCap }),
      ...(deferred && { deferred }),
      ...(overLimit && { overLimit }),
    };
  },

  format: (result) => {
    const lines = [`## Full-Text Articles`, `**Articles Returned:** ${result.totalReturned}`];

    if (result.unavailable?.length) {
      lines.push(`\n**Unavailable (${result.unavailable.length}):**`);
      let anyUnqueried = false;
      for (const u of result.unavailable) {
        // The id shares its item's paragraph with the chain details below it. (#261)
        lines.push(`- [${u.idType}] ${escapeMarkdownInParagraph(u.id)} — ${u.reason}`);
        if (u.unqueriedTiers?.length) {
          anyUnqueried = true;
          lines.push(`  Not queried: ${formatUnqueriedTiers(u.unqueriedTiers, u.triedTiers)}`);
        }
        // Each detail reads as `structuredContent` carries it: its producer has
        // already cut any request URL to its origin. The escape keeps its delimiters
        // from pairing with the id and the other details in the item's paragraph.
        // (#255, #261, #318)
        const chain = u.triedTiers
          .map(
            (t) =>
              `${t.tier}:${t.outcome}${t.detail ? ` (${escapeMarkdownInParagraph(t.detail)})` : ''}`,
          )
          .join(' → ');
        if (chain) lines.push(`  chain: ${chain}`);
      }
      // One explanation for the whole list — repeating it per entry buries the
      // ids it qualifies.
      if (anyUnqueried) {
        lines.push(
          `\n> Tiers marked "Not queried" were skipped because this deployment has not configured them, so those searches are incomplete — a deployment with those tiers configured may still resolve the affected ids.`,
        );
      }
    }

    if (result.deferred) {
      const d = result.deferred;
      lines.push(
        `\n**Deferred by the response budget:** ${d.deferredCount} article(s) — ${d.returnedCharacters} of ${d.maxResponseCharacters} budgeted characters returned; next deferred article ${d.nextDeferredCharacters} characters`,
        ...resendLines(d),
      );
    }

    if (result.overLimit) {
      const o = result.overLimit;
      lines.push(
        `\n**Over the per-call limit:** ${o.ids.length} identifier(s) not fetched — a call fetches the first ${o.limit} distinct identifiers`,
        ...resendLines(o),
      );
    }

    // An empty response under a budget is a deferral, not an absence — the
    // articles resolved and the ids above retrieve them.
    if (result.totalReturned === 0 && !result.deferred) {
      lines.push(
        `\n> No full-text articles returned. Articles must be open-access and indexed in PMC, Europe PMC, or recoverable via Unpaywall to retrieve full text. For metadata and abstracts only, use \`pubmed_fetch_articles\`.`,
      );
    }

    if (result.truncation) formatTruncation(result.truncation, lines);
    if (result.sectionCap) formatSectionCap(result.sectionCap, lines);

    const truncationById = new Map(result.truncation?.articles.map((t) => [t.id, t]) ?? []);
    for (const a of result.articles) {
      lines.push('');
      const t = truncationById.get(articleDisplayId(a));
      if (a.source === 'pmc') formatPmcArticle(a, lines, t, result.truncation?.mode);
      else formatUnpaywallArticle(a, lines, t);
    }

    return [{ type: 'text', text: lines.join('\n') }];
  },
});

// ─── Handler helpers ─────────────────────────────────────────────────────────

/**
 * What a Europe PMC search hit tells the Unpaywall stage about a candidate it
 * did not serve: the record's DOI and its display title, captured whatever the
 * fetch outcome was. The title is the article's fallback when Unpaywall's own
 * record carries none. (#88, #144)
 */
type EpmcHitCarry = { doi?: string; title?: string };

/** The input field an identifier was sent in, by its singular: `pmcids` → `pmcid`. */
type IdType = z.infer<typeof UnavailableSchema>['idType'];

/** One spelling a caller sent, with the field it was sent in. (#192) */
interface CallerId {
  id: string;
  idType: IdType;
}

/** The three identifier fields, as the input carries them. */
type IdFields = { [Field in `${IdType}s`]?: string[] | undefined };

/**
 * Ids handed back for a follow-up call — deferred or over the limit — in the
 * shape both share: `ids` in order, with `idType` when one field sent them all,
 * else a list per field saying where to resend each. (#192, #222)
 */
type IdGroup = IdFields & { ids: string[]; idType?: IdType | undefined };

/** A requested id with its key: the field plus the canonical form its chain runs on. */
interface RequestedId extends CallerId {
  key: string;
}

/**
 * Every requested id in routing order — `pmcids`, then `pmids`, then `dois`,
 * request order within each — as sent. Every spelling one field accepts for an
 * identifier shares a key, and the same digits in two fields are two keys.
 * (#192, #222)
 */
function requestedIds(fields: IdFields): RequestedId[] {
  const inField = (idType: IdType, ids: string[] | undefined) =>
    (ids ?? []).map((id): RequestedId => ({ id, idType, key: requestKey(idType, id) }));
  return [
    ...inField('pmcid', fields.pmcids),
    ...inField('pmid', fields.pmids),
    ...inField('doi', fields.dois),
  ];
}

/** The key {@link requestedIds} gives an id sent in `idType`'s field. */
function requestKey(idType: IdType, id: string): string {
  switch (idType) {
    case 'pmcid':
      return `pmcid:${normalizePmcid(id)}`;
    case 'pmid':
      return `pmid:${normalizePmid(id)}`;
    case 'doi':
      return `doi:${id.toLowerCase()}`;
  }
}

/**
 * Split the requested ids at the per-call fetch limit, before any upstream
 * request. The first {@link FETCH_LIMIT} distinct identifiers in routing order
 * are fetched, each with every spelling that names it; each later identifier is
 * handed back once, under its first spelling — a PMC ID in the `PMC<digits>`
 * form every output reports it in. (#222)
 */
function splitAtFetchLimit(fields: IdFields): {
  fetched: Record<`${IdType}s`, string[]>;
  overLimit: CallerId[];
} {
  const fetched: Record<`${IdType}s`, string[]> = { pmcids: [], pmids: [], dois: [] };
  const overLimit: CallerId[] = [];
  const admitted = new Set<string>();
  const listed = new Set<string>();
  for (const { id, idType, key } of requestedIds(fields)) {
    if (admitted.has(key) || admitted.size < FETCH_LIMIT) {
      admitted.add(key);
      fetched[`${idType}s`].push(id);
    } else if (!listed.has(key)) {
      listed.add(key);
      overLimit.push({ id: idType === 'pmcid' ? normalizePmcid(id) : id, idType });
    }
  }
  return { fetched, overLimit };
}

/**
 * Group ids handed back for a follow-up call: one field names them all —
 * always so for a single-field call — or each field's list says where to
 * resend its ids. (#192, #222)
 */
function groupIdsByField(callerIds: CallerId[]): IdGroup {
  const fields = new Set(callerIds.map((c) => c.idType));
  const [onlyField] = fields;
  const under = (idType: IdType) => callerIds.filter((c) => c.idType === idType).map((c) => c.id);
  return {
    ...(fields.size === 1 && onlyField && { idType: onlyField }),
    ids: callerIds.map((c) => c.id),
    ...(fields.size > 1 && {
      ...(fields.has('pmcid') && { pmcids: under('pmcid') }),
      ...(fields.has('pmid') && { pmids: under('pmid') }),
      ...(fields.has('doi') && { dois: under('doi') }),
    }),
  };
}

/**
 * The `content[]` lines that resend a group of ids. Rendered on presence, each
 * independently: a group carries `idType` or the per-field lists, never both.
 */
function resendLines(group: IdGroup): string[] {
  // The ids are the caller's own spellings — a DOI can carry `*`, `_` or `<` —
  // and share a paragraph with the line above them. (#255, #261)
  const fieldLists = idFieldLists(group, escapeMarkdownInParagraph);
  return [
    ...(group.idType
      ? [
          `Re-call \`pubmed_fetch_fulltext\` with these ${group.idType} ids as \`${group.idType}s\`: ${escapeMarkdownInParagraph(group.ids.join(', '))}`,
        ]
      : []),
    ...(fieldLists
      ? [
          `Re-call \`pubmed_fetch_fulltext\` with these ids, each under its own field — ${fieldLists}`,
        ]
      : []),
  ];
}

/**
 * An id the chain is still resolving after PMC, under its chain key: a
 * `PMC<digits>` PMC ID, a canonical PMID, or a DOI as first submitted. `idType`
 * is the field of the id that owns the record — it decides how Europe PMC is
 * searched and which identifier an Unpaywall article is stamped with. `doi` is
 * a `dois` entry's own, one the routing learned for the record, or one a later
 * tier found (the Europe PMC hit, else the PMC ID Converter for a PMC ID or
 * PubMed metadata for a PMID); Unpaywall needs one. (#88, #192)
 */
type FallbackCandidate = CallerId & EpmcHitCarry;

/**
 * Merge what a Europe PMC hit carried onto a candidate bound for Unpaywall. A
 * DOI the candidate already holds wins — for a `dois` entry it is the caller's
 * own identifier.
 */
function carryEpmcHit<C extends EpmcHitCarry>(candidate: C, hit: EpmcHitCarry): C {
  return {
    ...candidate,
    ...(hit.doi && !candidate.doi && { doi: hit.doi }),
    ...(hit.title && { title: hit.title }),
  };
}

/** Display-ready plain text, or `undefined` when nothing is left once markup is stripped. */
function nonEmptyDisplayText(raw: string | undefined): string | undefined {
  return (raw && toDisplayText(raw)) || undefined;
}

/** Reason + optional detail returned by the Unpaywall resolver; the handler
 *  stamps `id`/`idType`/`triedTiers` on top when building unavailable entries. */
type UnpaywallResolverFailure = {
  reason: z.infer<typeof UnavailableReasonSchema>;
  detail?: string;
};

type FallbackOutcome =
  | {
      article: z.infer<typeof UnpaywallArticleSchema>;
      truncation?: z.infer<typeof TruncatedArticleSchema>;
    }
  | { unavailable: UnpaywallResolverFailure };

interface EpmcStageInput {
  budget: BudgetOptions;
  /** Every candidate that fell through PMC, in field order (`pmcid`, `pmid`, `doi`). */
  candidates: FallbackCandidate[];
  ctx: Context;
  /** The tier's one deadline, for every search and full-text fetch it sends. (#310) */
  deadline: CallDeadline;
  input: PmcFilterOptions;
  /** PMC IDs (`PMC<digits>`) PMC EFetch already served, each with the id that owns it. */
  servedByPmc: Map<string, string>;
}

/** Per-candidate EPMC outcome the handler folds into each id's `triedTiers` chain. */
type EpmcCandidateOutcome =
  | { kind: 'hit' }
  | { kind: 'miss' }
  | { kind: 'no-fulltext'; detail?: string }
  | { kind: 'no-body'; detail: string }
  | { kind: 'service-error'; detail: string };

interface EpmcStageOutput {
  /** Candidate id (chain key) each EPMC-served article came from. */
  articleInputIds: Map<z.infer<typeof PmcArticleSchema>, string>;
  articles: z.infer<typeof PmcArticleSchema>[];
  /**
   * Candidates whose search reached a record an earlier candidate's search
   * already did, or one PMC EFetch already served, each with that owner's id.
   * A joiner has no outcome and no remaining entry of its own: the owner's
   * stand for it. (#192)
   */
  joins: { id: string; owner: string }[];
  /** Sections the character budget dropped across EPMC-served articles. */
  omittedSections: number;
  /** Per-candidate outcome, keyed by candidate id, for every candidate that is not a joiner. */
  outcomes: Map<string, EpmcCandidateOutcome>;
  /** Candidates EPMC did not serve, carrying what their hit told the Unpaywall stage. */
  remaining: FallbackCandidate[];
  /** Top-level sections `maxSections` cut from EPMC-served articles. (#268) */
  sectionCapArticles: z.infer<typeof SectionCapArticleSchema>[];
  /** EPMC-served articles whose `sections` filter removed every section or missed some terms. */
  sectionFilterMisses: ArticleSectionFilterMiss[];
  /** Character accounting for EPMC-served articles the budget shortened. */
  truncatedArticles: z.infer<typeof TruncatedArticleSchema>[];
}

/**
 * Run the Europe PMC step against everything that fell through PMC EFetch
 * plus any DOI the converter could not place. Each candidate is searched by its
 * own id; each record the searches reach is then fetched as fullTextXML once,
 * for the first candidate in field order that reached it, and any later one
 * joins that candidate's chain. Hits become `source: 'pmc'` articles with
 * `viaSource: 'europepmc'`; misses flow through to the Unpaywall stage
 * unchanged.
 *
 * Searches and fetches run in parallel — the EPMC request queue caps
 * concurrency so this stays polite without serializing. Errors are caught and
 * logged inside the helpers; a transient EPMC failure must not block the
 * downstream Unpaywall fallback.
 */
async function runEpmcStage(
  epmc: EuropePmcService,
  args: EpmcStageInput,
): Promise<EpmcStageOutput> {
  /** The DOI and title the hit carried sit on the run itself, set on non-hit outcomes too. */
  type CandidateRun = EpmcHitCarry & {
    c: FallbackCandidate;
    outcome: EpmcCandidateOutcome;
    article?: z.infer<typeof PmcArticleSchema>;
    sectionFilterMiss?: SectionFilterMiss;
    /** Character accounting when the budget shortened this article. (#81) */
    truncation?: z.infer<typeof TruncatedArticleSchema>;
    omittedSections?: number;
    /** The top-level sections `maxSections` cut from this article. (#268) */
    sectionCap?: z.infer<typeof SectionCapArticleSchema>;
  };

  /**
   * Query shapes are load-bearing and not interchangeable with their quoted
   * variants. Europe PMC matches zero records for `EXT_ID:"<pmid>" AND SRC:MED`
   * and `PMCID:"PMC<digits>"` — the quotes only survive as long as no `AND SRC:`
   * clause follows. `SRC:PMC` is likewise wrong for a PMCID lookup: EPMC's
   * canonical record for a PMC-indexed article has `source: MED` and carries the
   * PMCID as a field, so the filter excludes the very record being sought. DOIs
   * keep their quotes — they carry slashes and dots that need them. (#85)
   */
  const queryFor = (c: FallbackCandidate): string => {
    switch (c.idType) {
      case 'pmcid':
        return `PMCID:${c.id}`;
      case 'pmid':
        return `EXT_ID:${c.id} AND SRC:MED`;
      case 'doi':
        return `DOI:"${c.id}"`;
    }
  };

  const searched = await Promise.all(
    args.candidates.map(async (c) => ({
      c,
      search: await searchEpmcSafe(epmc, queryFor(c), args.ctx, args.deadline),
    })),
  );

  // Every tier keys on the record: the first candidate whose search reached a
  // record owns it, and a later one joins its chain rather than fetching and
  // returning the same article again — as does one whose hit names a PMC ID
  // PMC EFetch already served, joining that article's owner. (#192)
  const joins: { id: string; owner: string }[] = [];
  const ownerByRecord = new Map<string, string>();
  const owned = searched.filter(({ c, search }) => {
    if (search.kind !== 'hit') return true;
    const record = `${search.hit.source}:${search.hit.id}`;
    const pmcid = search.hit.pmcid ?? (search.hit.source === 'PMC' ? search.hit.id : undefined);
    const servedOwner =
      pmcid === undefined ? undefined : args.servedByPmc.get(normalizePmcid(pmcid));
    const owner = servedOwner ?? ownerByRecord.get(record);
    if (owner === undefined) {
      ownerByRecord.set(record, c.id);
      return true;
    }
    joins.push({ id: c.id, owner });
    return false;
  });

  const runOne = async (c: FallbackCandidate, search: EpmcSearchResult): Promise<CandidateRun> => {
    if (search.kind === 'error') {
      return { c, outcome: { kind: 'service-error', detail: search.detail } };
    }
    if (search.kind === 'miss') return { c, outcome: { kind: 'miss' } };
    // A Europe PMC title carries one more entity layer than its other fields. (#272)
    const title = (search.hit.title && europePmcTitleText(search.hit.title)) || undefined;
    const hit: EpmcHitCarry = {
      ...(search.hit.doi && { doi: search.hit.doi }),
      ...(title && { title }),
    };
    const contextPmid = c.idType === 'pmid' ? c.id : undefined;
    const fetched = await fetchEpmcArticle(epmc, search.hit, args, contextPmid);
    if (fetched.kind === 'error') {
      return { c, ...hit, outcome: { kind: 'service-error', detail: fetched.detail } };
    }
    if (fetched.kind === 'no-fulltext') {
      return {
        c,
        ...hit,
        outcome: { kind: 'no-fulltext', ...(fetched.detail && { detail: fetched.detail }) },
      };
    }
    if (fetched.kind === 'no-body') {
      return { c, ...hit, outcome: { kind: 'no-body', detail: fetched.detail } };
    }
    return {
      c,
      ...hit,
      outcome: { kind: 'hit' },
      article: fetched.article,
      omittedSections: fetched.omittedSections,
      ...(fetched.sectionFilterMiss && { sectionFilterMiss: fetched.sectionFilterMiss }),
      ...(fetched.truncation && { truncation: fetched.truncation }),
      ...(fetched.sectionCap && { sectionCap: fetched.sectionCap }),
    };
  };

  const runs = await Promise.all(owned.map(({ c, search }) => runOne(c, search)));

  const articles: z.infer<typeof PmcArticleSchema>[] = [];
  const articleInputIds = new Map<z.infer<typeof PmcArticleSchema>, string>();
  const remaining: FallbackCandidate[] = [];
  const outcomes = new Map<string, EpmcCandidateOutcome>();
  const sectionFilterMisses: ArticleSectionFilterMiss[] = [];
  const truncatedArticles: z.infer<typeof TruncatedArticleSchema>[] = [];
  const sectionCapArticles: z.infer<typeof SectionCapArticleSchema>[] = [];
  let omittedSections = 0;

  const collectHit = (
    candidateId: string,
    run: {
      article: z.infer<typeof PmcArticleSchema>;
      sectionFilterMiss?: SectionFilterMiss;
      truncation?: z.infer<typeof TruncatedArticleSchema>;
      omittedSections?: number;
      sectionCap?: z.infer<typeof SectionCapArticleSchema>;
    },
  ) => {
    articles.push(run.article);
    articleInputIds.set(run.article, candidateId);
    if (run.sectionFilterMiss) {
      sectionFilterMisses.push({ id: articleDisplayId(run.article), ...run.sectionFilterMiss });
    }
    if (run.truncation) truncatedArticles.push(run.truncation);
    if (run.sectionCap) sectionCapArticles.push(run.sectionCap);
    omittedSections += run.omittedSections ?? 0;
  };

  for (const run of runs) {
    outcomes.set(run.c.id, run.outcome);
    if (run.article) collectHit(run.c.id, { ...run, article: run.article });
    // What the EPMC hit carried is evidence the next stage needs, whatever the
    // fetch outcome was: its DOI spares Unpaywall a DOI lookup (#88, #119), and
    // its title backs up Unpaywall's own record (#144).
    else remaining.push(carryEpmcHit(run.c, run));
  }

  return {
    articles,
    articleInputIds,
    joins,
    outcomes,
    remaining,
    sectionFilterMisses,
    truncatedArticles,
    sectionCapArticles,
    omittedSections,
  };
}

type EpmcSearchResult =
  { kind: 'hit'; hit: EuropePmcSearchHit } | { kind: 'miss' } | { kind: 'error'; detail: string };

/**
 * Single-hit Europe PMC search with discriminated outcomes so the chain can
 * record `miss` vs `service-error` separately. Errors are logged and swallowed
 * so transient EPMC failures fall through to the next stage instead of
 * aborting the chain.
 */
async function searchEpmcSafe(
  epmc: EuropePmcService,
  query: string,
  ctx: Context,
  deadline: CallDeadline,
): Promise<EpmcSearchResult> {
  try {
    const result = await epmc.search({
      query,
      resultType: 'core',
      pageSize: 1,
      ...(ctx.signal && { signal: ctx.signal }),
      deadline,
    });
    return result.hits[0] ? { kind: 'hit', hit: result.hits[0] } : { kind: 'miss' };
  } catch (error: unknown) {
    if (ctx.signal.aborted) throw error;
    const detail = tierFailureDetail(error);
    ctx.log.warning('Europe PMC search failed; chain continues with next layer', {
      query,
      error: detail,
    });
    return { kind: 'error', detail };
  }
}

type EpmcFetchResult =
  | {
      kind: 'article';
      article: z.infer<typeof PmcArticleSchema>;
      sectionFilterMiss?: SectionFilterMiss;
      omittedSections: number;
      truncation?: z.infer<typeof TruncatedArticleSchema>;
      sectionCap?: z.infer<typeof SectionCapArticleSchema>;
    }
  | { kind: 'no-fulltext'; detail?: string }
  | { kind: 'no-body'; detail: string }
  | { kind: 'error'; detail: string };

/**
 * Fetch and parse the JATS for an EPMC hit. Returns a discriminated outcome so
 * the chain can record `no-fulltext` (record exists but EPMC publishes no JATS)
 * separately from `service-error` (transient failure). A hit outside Europe
 * PMC's open-access subset, or one listing no full-text id, short-circuits to
 * `no-fulltext` with no request (see `epmcFullTextId`). An open-access preprint
 * is requested under its own accession and comes back with no `pmcId`. (#267)
 */
async function fetchEpmcArticle(
  epmc: EuropePmcService,
  hit: EuropePmcSearchHit,
  args: EpmcStageInput,
  contextPmid?: string,
): Promise<EpmcFetchResult> {
  const fullTextId = epmcFullTextId(hit);
  if (!fullTextId) {
    return {
      kind: 'no-fulltext',
      detail:
        hit.isOpenAccess === 'Y'
          ? 'EPMC lists no full-text id for this open-access record'
          : 'EPMC does not mark this record open access; fullTextXML covers its open-access subset only',
    };
  }

  try {
    const result = await epmc.fullTextXml(
      fullTextId,
      hit.source,
      args.ctx.signal ?? undefined,
      args.deadline,
    );
    if (result.kind === 'not-available') {
      return { kind: 'no-fulltext', detail: 'EPMC fullTextXML not available for this record' };
    }

    const articleNode = epmc.parseFullTextXml(result.xml);
    if (!articleNode) {
      return { kind: 'no-fulltext', detail: 'EPMC fullTextXML payload had no <article> element' };
    }

    const parsedArticle = parsePmcArticle(articleNode);
    if (isBodylessArticle(parsedArticle)) {
      return {
        kind: 'no-body',
        detail: 'EPMC fullTextXML carried front matter and abstract only, with no body sections',
      };
    }

    const {
      article: parsed,
      bodySectionCount,
      filterMiss,
      pastCap,
    } = applyPmcFilters(parsedArticle, args.input);
    const budgeted = applyPmcBudget(parsed, args.budget, bodySectionCount);

    // `parsePmcArticle` always returns string fields (sometimes empty). Strip
    // empty `pmcId`/`pmcUrl` for EPMC-only records (preprints) so the schema's
    // optional shape is respected — agents read `epmcId`/`epmcSource` for those.
    const { pmcId, pmcUrl, ...rest } = budgeted.article;
    const pmid = rest.pmid ?? hit.pmid ?? contextPmid;
    const doi = rest.doi ?? hit.doi;

    const article = {
      source: 'pmc' as const,
      viaSource: 'europepmc' as const,
      ...rest,
      ...(pmcId && { pmcId, pmcUrl }),
      ...(pmid && {
        pmid,
        pubmedUrl: rest.pubmedUrl ?? `https://pubmed.ncbi.nlm.nih.gov/${pmid}/`,
      }),
      ...(doi && { doi }),
      epmcId: hit.id,
      epmcSource: hit.source,
    };

    return {
      kind: 'article',
      ...(filterMiss && { sectionFilterMiss: filterMiss }),
      article,
      omittedSections: budgeted.omittedSections,
      ...(budgeted.truncation && {
        truncation: {
          id: articleDisplayId(article),
          source: 'pmc' as const,
          ...budgeted.truncation,
        },
      }),
      ...(pastCap.length > 0 && {
        sectionCap: { id: articleDisplayId(article), omittedSections: pastCap },
      }),
    };
  } catch (error: unknown) {
    if (args.ctx.signal.aborted) throw error;
    const detail = tierFailureDetail(error);
    args.ctx.log.warning('Europe PMC fullTextXML failed; chain continues with next layer', {
      epmcId: hit.id,
      source: hit.source,
      error: detail,
    });
    return { kind: 'error', detail };
  }
}

/**
 * Batch-fetch DOIs from PubMed metadata for PMIDs that lack one after the PMC
 * ID Converter roundtrip. The Converter only returns DOIs for articles already
 * in PMC, so non-PMC PMIDs arrive here with `doi: undefined` — yet the DOI is
 * present in PubMed's own record (ELocationID / ArticleIdList) and is required
 * to query Unpaywall. One eFetch call covers the whole batch.
 */
async function fetchPubmedDois(
  pmids: string[],
  signal: AbortSignal,
  deadline: CallDeadline,
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (pmids.length === 0) return out;

  const xmlData = await getNcbiService().eFetch<{ PubmedArticleSet?: XmlPubmedArticleSet }>(
    { db: 'pubmed', id: pmids.join(','), retmode: 'xml' },
    { retmode: 'xml', usePost: pmids.length >= 100, signal, deadline },
  );

  const articles = xmlData?.PubmedArticleSet?.PubmedArticle
    ? (ensureArray(xmlData.PubmedArticleSet.PubmedArticle) as XmlPubmedArticle[])
    : [];

  for (const article of articles) {
    if (!article?.MedlineCitation) continue;
    const pmid = extractPmid(article.MedlineCitation);
    if (!pmid) continue;
    const doi = extractDoi(article.MedlineCitation.Article, article.PubmedData?.ArticleIdList);
    if (doi) out.set(pmid, doi);
  }
  return out;
}

/**
 * Resolve a DOI to an open-access article via Unpaywall. `pmcId` and `pmid`,
 * when set, are stamped onto the resulting article so the id that requested it
 * carries its identifier through — Unpaywall itself only knows the DOI.
 *
 * The article's title is the first one found in Unpaywall's own record, then
 * `epmcTitle` — the Europe PMC record the chain searched for this id — then,
 * for HTML content only, the title the extractor detects on the page. None is
 * ever invented: with no source carrying one, the article has no title. The
 * journal name and year come from Unpaywall's record alone. (#144)
 *
 * The lookup and the download both run under `deadline`. A download that
 * deadline leaves no time to start fails as `unpaywall_deadline_exceeded` like
 * one it cuts mid-flight: either way the tier ran and the deadline cut it. The
 * extraction after the download runs under it too: HTML extraction ends with it,
 * and PDF extraction, which cannot be interrupted, does not start once it is
 * spent. Either way the id ends `parse-failed`, the extraction's own message as
 * the detail. (#310)
 */
async function resolveUnpaywall(
  args: {
    pmcId?: string;
    pmid?: string;
    doi: string;
    epmcTitle?: string | undefined;
    budget: BudgetOptions;
  },
  service: UnpaywallService,
  ctx: Context,
  deadline: CallDeadline,
): Promise<FallbackOutcome> {
  const { pmcId, pmid, doi, epmcTitle, budget } = args;
  const requestedIds = { ...(pmcId && { pmcId }), ...(pmid && { pmid }) };

  /** Budget the extracted body, then pair the article with its accounting. */
  const budgeted = (
    build: (content: string) => z.infer<typeof UnpaywallArticleSchema>,
    content: string,
  ): FallbackOutcome => {
    const capped = applyContentBudget(content, budget);
    const article = build(capped.content);
    return {
      article,
      ...(capped.truncation && {
        truncation: {
          id: articleDisplayId(article),
          source: 'unpaywall' as const,
          ...capped.truncation,
        },
      }),
    };
  };

  let resolution: UnpaywallResolution;
  try {
    resolution = await service.resolve(doi, ctx.signal, deadline);
  } catch (error: unknown) {
    if (ctx.signal.aborted) throw error;
    const detail = tierFailureDetail(error);
    ctx.log.warning('Unpaywall DOI resolve failed', { doi, error: detail });
    return { unavailable: { reason: 'service-error', detail } };
  }

  if (resolution.kind === 'no-oa') {
    return { unavailable: { reason: 'no-oa', detail: resolution.reason } };
  }

  let content: UnpaywallContent;
  try {
    content = await service.fetchContent(resolution.location, ctx.signal, deadline);
  } catch (error: unknown) {
    if (ctx.signal.aborted) throw error;
    const detail = tierFailureDetail(error);
    ctx.log.warning('Unpaywall content fetch failed', { doi, error: detail });
    return { unavailable: { reason: 'fetch-failed', detail } };
  }

  const recordTitle = nonEmptyDisplayText(resolution.title) ?? epmcTitle;
  const record = {
    ...requestedIds,
    doi,
    sourceUrl: content.fetchedUrl,
    location: resolution.location,
    journalName: nonEmptyDisplayText(resolution.journalName),
    year: resolution.year,
  };

  try {
    if (content.kind === 'html') {
      const extracted = await extractHtml(content.body, content.fetchedUrl, ctx.signal, deadline);
      const body = extracted.content.trim();
      if (!body) {
        return {
          unavailable: {
            reason: 'parse-failed',
            detail: 'HTML extraction produced empty content',
          },
        };
      }
      return budgeted(
        (text) =>
          buildUnpaywallArticle({
            ...record,
            contentFormat: 'html-markdown',
            content: text,
            title: recordTitle ?? extracted.title,
            wordCount: extracted.wordCount,
          }),
        body,
      );
    }

    if (!hasTimeLeft(deadline, ctx.signal)) {
      return {
        unavailable: {
          reason: 'parse-failed',
          detail: "PDF extraction was not started: the tool call's deadline left it no time",
        },
      };
    }
    // PDF extraction cannot be interrupted once started; it runs to completion.
    const extracted = await pdfParser.extractText(content.body, { mergePages: true });
    const text = typeof extracted.text === 'string' ? extracted.text.trim() : '';
    if (!text) {
      return {
        unavailable: { reason: 'parse-failed', detail: 'PDF extraction produced empty text' },
      };
    }
    return budgeted(
      (body) =>
        buildUnpaywallArticle({
          ...record,
          contentFormat: 'pdf-text',
          content: body,
          title: recordTitle,
          totalPages: extracted.totalPages,
        }),
      text,
    );
  } catch (error: unknown) {
    // A caller abort ends the call. An extractor failure, or HTML extraction that
    // its own bound or the tool call's deadline stopped or left no time to start,
    // ends only this id, with the error as the detail.
    if (ctx.signal.aborted) throw error;
    const detail = error instanceof Error ? error.message : String(error);
    ctx.log.warning('Unpaywall content extraction failed', { pmid, doi, detail });
    return { unavailable: { reason: 'parse-failed', detail } };
  }
}

function buildUnpaywallArticle(args: {
  pmcId?: string;
  pmid?: string;
  doi: string;
  sourceUrl: string;
  location: UnpaywallLocation;
  contentFormat: 'html-markdown' | 'pdf-text';
  content: string;
  title?: string | undefined;
  journalName?: string | undefined;
  year?: number | undefined;
  wordCount?: number | undefined;
  totalPages?: number | undefined;
}): z.infer<typeof UnpaywallArticleSchema> {
  const { location } = args;
  return {
    source: 'unpaywall',
    viaSource: 'unpaywall',
    contentFormat: args.contentFormat,
    ...(args.pmcId && { pmcId: args.pmcId }),
    ...(args.pmid && {
      pmid: args.pmid,
      pubmedUrl: `https://pubmed.ncbi.nlm.nih.gov/${args.pmid}/`,
    }),
    doi: args.doi,
    sourceUrl: args.sourceUrl,
    content: args.content,
    ...(args.title && { title: args.title }),
    ...(args.journalName && { journalName: args.journalName }),
    ...(args.year !== undefined && { year: args.year }),
    ...(args.wordCount !== undefined && { wordCount: args.wordCount }),
    ...(args.totalPages !== undefined && { totalPages: args.totalPages }),
    ...(location.license && { license: location.license }),
    ...(location.host_type && { hostType: location.host_type }),
    ...(location.version && { version: location.version }),
  };
}

/** `detail` of a tier the tool call's deadline left no time to start. (#310) */
const NO_TIME_LEFT = "The tool call's deadline left no time for this tier";

/**
 * The `triedTiers` entry of a tier the tool call's deadline left no time to
 * start: it sent nothing, so it reports no outcome of the provider's. (#310)
 */
function outOfTime(tier: z.infer<typeof TriedTierSchema>['tier']): z.infer<typeof TriedTierSchema> {
  return { tier, outcome: 'not-attempted', detail: NO_TIME_LEFT };
}

/**
 * Whether the tool call's deadline leaves time to start the next step. Once it is
 * spent, a caller who has cancelled ends the call with their own reason, never with
 * a step skipped for time. (#310)
 */
function hasTimeLeft(deadline: CallDeadline, signal: AbortSignal): boolean {
  if (!isSpent(deadline)) return true;
  signal.throwIfAborted();
  return false;
}

/**
 * A tier failure's `detail`: the error's message, after the `step` of the tier
 * that failed when the tier's name alone does not say it, led by the provider's
 * `*_deadline_exceeded` reason when a deadline cut the tier, so a cut reads
 * apart from an upstream that failed on its own. (#310, #319)
 */
function tierFailureDetail(error: unknown, step?: string): string {
  const errorMessage = error instanceof Error ? error.message : String(error);
  const message = step ? `${step}: ${errorMessage}` : errorMessage;
  const reason = error instanceof McpError ? error.data?.reason : undefined;
  return typeof reason === 'string' && reason.endsWith('_deadline_exceeded')
    ? `${reason}: ${message}`
    : message;
}

/**
 * Convert an EPMC stage outcome into the `triedTiers` entry stored on
 * `chainByInput`. `hit` is filtered before calling — the chain only records
 * failure outcomes since recovered ids never appear in `unavailable[]`.
 */
function epmcTierFromOutcome(
  outcome: Exclude<EpmcCandidateOutcome, { kind: 'hit' }>,
): z.infer<typeof TriedTierSchema> {
  switch (outcome.kind) {
    case 'miss':
      return { tier: 'europepmc', outcome: 'miss' };
    case 'no-fulltext':
      return {
        tier: 'europepmc',
        outcome: 'no-fulltext',
        ...(outcome.detail && { detail: outcome.detail }),
      };
    case 'no-body':
      return { tier: 'europepmc', outcome: 'no-body', detail: outcome.detail };
    case 'service-error':
      return { tier: 'europepmc', outcome: 'service-error', detail: outcome.detail };
  }
}

/**
 * Map an Unpaywall-resolver `UnavailableReason` to its `TierOutcome`
 * counterpart. The two enums overlap on the values the Unpaywall path can
 * actually emit (`no-doi`, `no-oa`, `fetch-failed`, `parse-failed`,
 * `service-error`). Defensive branches cover values the resolver returns under
 * dead-code safety checks but never in normal flow.
 */
function unpaywallReasonToTierOutcome(
  reason: z.infer<typeof UnavailableReasonSchema>,
): z.infer<typeof TierOutcomeSchema> {
  switch (reason) {
    case 'no-body':
    case 'no-doi':
    case 'doi-lookup-failed':
    case 'no-oa':
    case 'fetch-failed':
    case 'parse-failed':
    case 'service-error':
      return reason;
    case 'no-pmc-fallback-disabled':
      return 'not-attempted';
    case 'no-epmc-fulltext':
      return 'no-fulltext';
    case 'not-found':
      return 'miss';
  }
}

/**
 * Derive the `reason` shown on the unavailable entry from its chain: the most
 * specific content signal the last tier that actually answered reported.
 *
 * Skipped tiers are deliberately not folded in here. A configuration note in
 * place of the content signal would erase the one specific thing the chain
 * learned; the incompleteness is reported alongside it, on `unqueriedTiers`,
 * where it adds to the answer instead of replacing it. A chain where no tier
 * was attempted at all has no signal to report and stays
 * `no-pmc-fallback-disabled`.
 */
function reasonFromChain(
  chain: z.infer<typeof TriedTierSchema>[],
): z.infer<typeof UnavailableReasonSchema> {
  let lastSignal: z.infer<typeof TriedTierSchema> | undefined;
  for (const t of chain) {
    if (t.outcome !== 'not-attempted') lastSignal = t;
  }
  if (!lastSignal) return 'no-pmc-fallback-disabled';

  // Unpaywall answering `no-doi` for an id the content tiers never found adds
  // nothing: record absence is the specific signal, so it stays `not-found`.
  if (lastSignal.tier === 'unpaywall' && lastSignal.outcome === 'no-doi') {
    const lastContentSignal = chain.findLast(
      (t) => t.tier !== 'unpaywall' && t.outcome !== 'not-attempted',
    );
    if (lastContentSignal?.outcome === 'miss') return 'not-found';
  }

  const key = `${lastSignal.tier}:${lastSignal.outcome}` as const;
  switch (key) {
    case 'pmc:miss':
    case 'europepmc:miss':
      return 'not-found';
    case 'europepmc:no-fulltext':
      return 'no-epmc-fulltext';
    case 'pmc:no-body':
    case 'europepmc:no-body':
      return 'no-body';
    case 'unpaywall:no-doi':
      return 'no-doi';
    // Its own case, never folded into the `unpaywall:no-doi` → `not-found`
    // collapse above: that collapse says record absence is the specific signal,
    // and a lookup that never answered has established no absence at all. (#119)
    case 'unpaywall:doi-lookup-failed':
      return 'doi-lookup-failed';
    case 'unpaywall:no-oa':
      return 'no-oa';
    case 'unpaywall:fetch-failed':
      return 'fetch-failed';
    case 'unpaywall:parse-failed':
      return 'parse-failed';
    case 'pmc:service-error':
    case 'unpaywall:service-error':
    case 'europepmc:service-error':
      return 'service-error';
    default:
      return 'not-found';
  }
}

// ─── format() helpers ────────────────────────────────────────────────────────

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
function formatUnqueriedTiers(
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

/**
 * Render the response-level character accounting. Every field is rendered
 * unconditionally so `content[]` readers see the same budget detail
 * `structuredContent` readers get. Counts are printed raw — no thousands
 * separators — so the numbers stay greppable. (#81)
 */
function formatTruncation(t: z.infer<typeof TruncationSchema>, lines: string[]): void {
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
function formatSectionCap(cap: z.infer<typeof SectionCapSchema>, lines: string[]): void {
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

function formatPmcArticle(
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
      ? `Europe PMC (structured JATS${a.epmcSource ? `, source: ${escapeMarkdownInParagraph(a.epmcSource)}` : ''})`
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

  if (a.assets?.length) formatAssets(a.assets, lines);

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
 * every figure in the article.
 */
function formatAssets(assets: z.infer<typeof AssetSchema>[], lines: string[]): void {
  lines.push(`\n#### Assets (${assets.length})`);
  lines.push(
    `\n> \`file\` is the pointer exactly as deposited — a name inside the PMC deposit, not a fetchable URL. Open the article at the PMC link above to view it.`,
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

function formatUnpaywallArticle(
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

function formatHeading(label: string | undefined, title: string): string {
  return label ? `${label} ${title}` : title;
}

/** How a section with no title and no label is named — in its body heading and its ledger line. */
const UNTITLED_SECTION_LABEL = 'untitled section';

/**
 * The name a section goes by in `content[]`: its label and title, else its
 * label alone, else {@link UNTITLED_SECTION_LABEL}. The body heading and the
 * truncation ledger line both take it from here, so the two always read the
 * same. Render-time escaped like every other upstream string interpolated into
 * a line, so a title's `*`, `_`, `` ` `` or `[` cannot restyle the heading;
 * `structuredContent` keeps the plain title. (#148, #169)
 */
function sectionHeading(section: {
  label?: string | undefined;
  title?: string | undefined;
}): string {
  if (section.title) return escapeMarkdownInline(formatHeading(section.label, section.title));
  return section.label ? escapeMarkdownInline(section.label) : UNTITLED_SECTION_LABEL;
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
