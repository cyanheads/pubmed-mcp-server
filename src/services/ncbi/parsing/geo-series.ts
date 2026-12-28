/**
 * @fileoverview Reads the GEO series NCBI links to PubMed articles from the two answers
 * that hold them: ELink's `pubmed_gds` links, which name every linked GEO record by UID,
 * and ESummary's `db=gds` summaries, which describe each series and name the articles it
 * cites. ELink merges the links of every article in one request, so a summary's
 * `PubMedIds` is what places a series under its articles. An answer that cannot be
 * complete throws, so "NCBI links none" is only ever read from one that is. (#384)
 * @module src/services/ncbi/parsing/geo-series
 */

import { serializationError, serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import { ensureArray, getAttribute, getText } from './xml-helpers.js';

/**
 * Series one call describes, a bound on the size of the ESummary answer. Past it nothing
 * is described: ELink's merged answer does not say which article holds the excess, so any
 * subset would leave some article's list short with no way to tell whose.
 */
export const GEO_SERIES_MAX = 1_000;

/**
 * `db=gds` UIDs state the kind of record in their leading digit: a series is this plus its
 * `GSE` number, a platform 100000000 plus its `GPL` number, a sample 300000000 plus its
 * `GSM` number, and a curated DataSet is its bare `GDS` number.
 */
const SERIES_UID_BASE = 200_000_000;
const SAMPLE_UID_BASE = 300_000_000;
const UID_END = 400_000_000;

/** One GEO series, from its `db=gds` ESummary. A field NCBI leaves blank is absent. */
export interface ParsedGeoSeries {
  accession: string;
  /** `taxon`, split at its semicolons. */
  organisms?: string[];
  sampleCount?: number;
  title?: string;
  /** `gdsType`, split at its semicolons. */
  types?: string[];
}

/** The described series of each article asked about, and the ones NCBI did not describe. */
export interface GeoSeriesSummaries {
  /** Every PMID asked about, with its described series in ELink's order. */
  byPmid: Map<string, ParsedGeoSeries[]>;
  /**
   * Accessions ELink links to these articles that no usable summary describes. Which
   * article each belongs to is unknown, so while there are any, every list in `byPmid`
   * can be short.
   */
  undescribed: string[];
}

/** What NCBI answered about a set of articles: their series, or only how many there are. */
export type GeoSeriesLookup =
  ({ status: 'described' } & GeoSeriesSummaries) | { status: 'over-limit'; seriesCount: number };

/** A child of a flat-parser node, whatever shape the node turned out to have. */
function childOf(node: unknown, name: string): unknown {
  return node !== null && typeof node === 'object'
    ? (node as Record<string, unknown>)[name]
    : undefined;
}

/** A well-formed answer that is not a complete one. */
function incompleteAnswer(endpoint: 'elink' | 'esummary', problem: string) {
  return serializationError(`NCBI answered the GEO series lookup with ${problem}.`, {
    reason: 'ncbi_invalid_response',
    endpoint,
  });
}

/**
 * The UIDs of the GEO series ELink links to `pmids`, each once, in its order. Platforms,
 * samples, and curated DataSets are left out: a DataSet's source series is linked too.
 *
 * An empty list means NCBI links no series, so everything that could make one false
 * throws instead: an `<ERROR>` the DTD allows inside `LinkSet` or `LinkSetDb`, where the
 * response handler does not look; an `<Info>` other than ELink's "Empty result" standing
 * where the links would be; no `LinkSet`; a PMID the answer does not repeat in `IdList`,
 * as it does even for one it does not know; and a UID of no known kind.
 */
export function readSeriesLinks(response: unknown, pmids: readonly string[]): string[] {
  const linkSets = ensureArray(childOf(childOf(response, 'eLinkResult'), 'LinkSet'));
  const linkSetDbs = linkSets.flatMap((set) => ensureArray(childOf(set, 'LinkSetDb')));

  const errors = [...linkSets, ...linkSetDbs].flatMap((node) =>
    ensureArray(childOf(node, 'ERROR')),
  );
  const infos = linkSetDbs.flatMap((db) => ensureArray(childOf(db, 'Info')));
  const failures = [
    ...errors.map((error) => getText(error)),
    ...infos.map((info) => getText(info)).filter((info) => !/^\s*empty result\b/i.test(info)),
  ];
  if (failures.length > 0) {
    throw serviceUnavailable('NCBI ELink reported an error in place of the GEO links.', {
      reason: 'ncbi_unreachable',
      endpoint: 'elink',
      ncbiErrors: failures,
    });
  }

  const answered = new Set(
    linkSets.flatMap((set) =>
      ensureArray(childOf(childOf(set, 'IdList'), 'Id')).map((id) => getText(id)),
    ),
  );
  if (pmids.some((pmid) => !answered.has(pmid))) {
    throw incompleteAnswer('elink', 'links that do not cover every article asked about');
  }

  const series = new Set<string>();
  for (const link of linkSetDbs.flatMap((db) => ensureArray(childOf(db, 'Link')))) {
    const uid = getText(childOf(link, 'Id'));
    if (!/^[1-9]\d*$/.test(uid) || Number(uid) >= UID_END) {
      throw incompleteAnswer('elink', 'a linked record that is no known kind of GEO record');
    }
    if (Number(uid) >= SERIES_UID_BASE && Number(uid) < SAMPLE_UID_BASE) series.add(uid);
  }
  return [...series];
}

/** The entries of a `; `-separated summary field, `undefined` when it is blank. */
function splitList(field: unknown): string[] | undefined {
  const entries = getText(field)
    .split(';')
    .map((entry) => entry.trim())
    .filter(Boolean);
  return entries.length > 0 ? entries : undefined;
}

/**
 * The series of `uids` placed under the articles of `pmids`, from their ESummary answer.
 * A series on several of the articles goes under each; articles a summary names beyond
 * `pmids` are ignored.
 *
 * `undescribed` takes every UID whose summary cannot be placed: ESummary reported an error
 * for it, left it out, gave no `GSE` accession, or named none of these articles. An
 * answer holding no summary at all throws, since it describes nothing.
 */
export function readSeriesSummaries(
  response: unknown,
  uids: readonly string[],
  pmids: readonly string[],
): GeoSeriesSummaries {
  const set = childOf(childOf(response, 'eSummaryResult'), 'DocumentSummarySet');
  const documents = new Map(
    ensureArray(childOf(set, 'DocumentSummary')).map((doc) => [getAttribute(doc, 'uid'), doc]),
  );
  if (documents.size === 0) {
    throw incompleteAnswer('esummary', 'no series summary');
  }

  const byPmid = new Map<string, ParsedGeoSeries[]>(pmids.map((pmid) => [pmid, []]));
  const undescribed: string[] = [];
  for (const uid of uids) {
    const doc = documents.get(uid);
    const accession = getText(childOf(doc, 'Accession'));
    const cited = ensureArray(childOf(childOf(doc, 'PubMedIds'), 'int')).map((id) => getText(id));
    const lists = [...new Set(cited)]
      .map((pmid) => byPmid.get(pmid))
      .filter((list) => list !== undefined);
    if (childOf(doc, 'error') !== undefined || !/^GSE\d+$/.test(accession) || lists.length === 0) {
      undescribed.push(`GSE${Number(uid) - SERIES_UID_BASE}`);
      continue;
    }

    const title = getText(childOf(doc, 'title')).trim();
    const types = splitList(childOf(doc, 'gdsType'));
    const organisms = splitList(childOf(doc, 'taxon'));
    // `0` is how the XML writes the count GEO does not give, which the JSON form leaves blank.
    const samples = getText(childOf(doc, 'n_samples'));
    const series: ParsedGeoSeries = {
      accession,
      ...(title && { title }),
      ...(types && { types }),
      ...(organisms && { organisms }),
      ...(/^[1-9]\d*$/.test(samples) && { sampleCount: Number(samples) }),
    };
    for (const list of lists) list.push(series);
  }
  return { byPmid, undescribed };
}
