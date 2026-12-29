/**
 * @fileoverview How `pubmed_fetch_fulltext` names an article, section, table, or asset in its notices, ledgers, and `content[]`.
 * @module src/mcp-server/tools/definitions/_fulltext-names
 */

import type { ParsedPmcAsset } from '@/services/ncbi/types.js';
import { escapeMarkdownInline } from './_text.js';

/** Pick the best human-readable identifier for an article, for recovery notices
 *  and character-budget accounting. Treats empty strings as absent — EPMC-only
 *  records carry an empty `pmcId`. */
export function articleDisplayId(a: {
  pmcId?: string | undefined;
  pmid?: string | undefined;
  doi?: string | undefined;
  epmcId?: string | undefined;
}): string {
  return [a.pmcId, a.pmid, a.doi, a.epmcId].find((v) => v && v.length > 0) ?? 'article';
}

/** How a table is named in a notice: its label, else its id, else its position. */
export function tableDisplayName(
  table: { id?: string | undefined; label?: string | undefined },
  index: number,
): string {
  return table.label ?? table.id ?? `table ${index + 1}`;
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
 * How each asset of an article is named in a notice: its label, else its id, else its
 * position. Assets that would share a name have their file added: the ten files of one
 * item share its id, and BMJ labels every supplement `Supplementary data`. (#387)
 */
export function assetDisplayNames(
  assets: readonly (NamedAsset & { href?: string | undefined; id?: string | undefined })[],
): string[] {
  const names = assets.map((asset, i) => assetLabelName(asset) ?? asset.id ?? `asset ${i + 1}`);
  const uses = Map.groupBy(names, (name) => name);
  return names.map((name, i) => {
    const href = assets[i]?.href;
    return href && (uses.get(name)?.length ?? 0) > 1 ? `${name} (${href})` : name;
  });
}

/**
 * An asset's label as a name in a list or heading, its type leading a label that
 * is a bare number: NIH-manuscript supplements are labelled `1`, which reads as a
 * count among names (`7 asset(s) dropped whole: 1, Figure 1`). `label` and the
 * prose marker keep the number as deposited — the marker (`[Supplementary: 1]`)
 * names the kind already. (#240)
 */
export function assetLabelName(asset: NamedAsset): string | undefined {
  const { label } = asset;
  return label && /^\d+$/.test(label) ? `${ASSET_TYPE_NAMES[asset.assetType]} ${label}` : label;
}

export function formatHeading(label: string | undefined, title: string): string {
  return label ? `${label} ${title}` : title;
}

/** How a section with no title and no label is named — in its body heading and its ledger line. */
export const UNTITLED_SECTION_LABEL = 'untitled section';

/**
 * The name a section goes by in `content[]`: its label and title, else its
 * label alone, else {@link UNTITLED_SECTION_LABEL}. The body heading and the
 * truncation ledger line both take it from here, so the two always read the
 * same. Render-time escaped like every other upstream string interpolated into
 * a line, so a title's `*`, `_`, `` ` `` or `[` cannot restyle the heading;
 * `structuredContent` keeps the plain title. (#148, #169)
 */
export function sectionHeading(section: {
  label?: string | undefined;
  title?: string | undefined;
}): string {
  if (section.title) return escapeMarkdownInline(formatHeading(section.label, section.title));
  return section.label ? escapeMarkdownInline(section.label) : UNTITLED_SECTION_LABEL;
}
