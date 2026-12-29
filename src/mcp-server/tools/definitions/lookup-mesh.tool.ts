/**
 * @fileoverview MeSH (Medical Subject Headings) vocabulary lookup tool.
 * Searches the NCBI MeSH database with offset pagination and optionally
 * retrieves detailed records; every record carries its MeSH record type and the
 * PubMed clause that searches it. With details, the records a page links to
 * (pharmacological actions, mapped headings, and the pinned heading's broader and
 * narrower headings) are resolved in one more request. `limit`, `retmax`, and
 * `pageSize` are accepted as aliases for `maxResults`, `retstart` for `offset`, and
 * `term` for `query`. A `maxResults` past the per-call cap is served at the cap
 * with a notice. A query in letters MeSH does not read matches nothing, and is not sent.
 * @module src/mcp-server/tools/definitions/lookup-mesh.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { McpError } from '@cyanheads/mcp-ts-core/errors';
import { startCallDeadline } from '@/services/call-deadline.js';
import {
  NCBI_QUERY_ERRORS,
  NCBI_SERVICE_ERRORS,
  QUERY_INPUT_ERRORS,
} from '@/services/error-contracts.js';
import { getNcbiService } from '@/services/ncbi/ncbi-service.js';
import { ensureArray, getOptionalText, getText } from '@/services/ncbi/parsing/xml-helpers.js';
import type { ESummaryResult } from '@/services/ncbi/types.js';
import {
  conceptMeta,
  EDAM_DATA_RETRIEVAL,
  EDAM_ONTOLOGY_TERMINOLOGY,
  SCHEMA_DEFINED_TERM,
  SCHEMA_DEFINED_TERM_SET,
} from './_concepts.js';
import { greekMu, greekWords, holdsTerm, ordinaryLetters, readableText } from './_letters.js';
import { pageSizeCeiling, pageSizeClampNotice } from './_page-size.js';
import { quoteClauses } from './_pubmed-query.js';
import { retryableFailure } from './_retryable-failure.js';
import { escapeMarkdownInline, markdownCodeSpan } from './_text.js';
import { hasVisibleText } from './_visible-text.js';

// ─── MeSH eSummary parsing helpers ───────────────────────────────────────────

const MeshLinkSchema = z
  .object({
    name: z.string().describe("The linked record's preferred term, as NLM writes it."),
    meshId: z
      .string()
      .describe(
        "The linked record's canonical MeSH unique ID. A pharmacological action carries its descriptor's UI.",
      ),
    searchTerm: z
      .string()
      .describe(
        "PubMed clause that searches the linked record, by the rule the record's own `searchTerm` follows: `[mh]` for a descriptor, `[pt]` for a publication type, `[pa]` for a pharmacological action, `[sh]` for a qualifier.",
      ),
  })
  .describe('A MeSH record this record links to.');

type MeshLink = z.infer<typeof MeshLinkSchema>;

interface MeshRecord {
  broaderHeadings?: MeshLink[];
  entrezUid: string;
  entryTerms?: string[];
  headingsMappedTo?: MeshLink[];
  meshId?: string;
  name: string;
  narrowerHeadings?: MeshLink[];
  pharmacologicalActions?: MeshLink[];
  previousIndexing?: string[];
  recordType?: string;
  scopeNote?: string;
  searchTerm?: string;
  subheadings?: string[];
  treeNumbers?: string[];
  yearIntroduced?: string;
}

/** The link fields every record carries with details. (#326) */
const RECORD_LINK_FIELDS = ['pharmacologicalActions', 'headingsMappedTo'] as const;

/**
 * The link fields the pinned heading match carries: every record's, plus the headings
 * above and below it, held to the pin as its subheadings are. (#326)
 */
const PIN_LINK_FIELDS = [...RECORD_LINK_FIELDS, 'broaderHeadings', 'narrowerHeadings'] as const;

type LinkField = (typeof PIN_LINK_FIELDS)[number];

/** A summary read without details links to nothing. */
const NO_LINKS: Readonly<Record<LinkField, readonly string[]>> = {
  pharmacologicalActions: [],
  headingsMappedTo: [],
  broaderHeadings: [],
  narrowerHeadings: [],
};

/**
 * A parsed `version=2.0` MeSH summary. The allowable subheadings and the Entrez UIDs
 * of the records it links to are held beside the record rather than on it: only the
 * pinned heading match carries the subheadings and the tree links, and every link is
 * resolved to a record before it is served. (#296, #326)
 */
interface MeshSummary {
  links: Readonly<Record<LinkField, readonly string[]>>;
  record: MeshRecord;
  subheadings: string[];
}

/**
 * Records the exact-match search reads to choose its pin. A heading or a unique ID
 * usually matches one record; a drug class matches two (its pharmacological-action
 * record and its descriptor), as do a heading named like a qualifier and a name
 * NCBI translates to another heading. The rest is headroom.
 */
const EXACT_MATCH_CANDIDATES = 5;

/**
 * A MeSH unique ID: `D`, `C`, or `Q` and six or more digits. NLM's carry six or nine,
 * so names such as `C60` and `Q10` fall short of it. (#354)
 */
const MESH_UI_RE = /^[CDQ]\d{6,}$/i;

/**
 * The db=mesh ESearch term that matches the record `query` names exactly.
 *
 * A MeSH unique ID is searched as `[MHUI]`, which matches either letter case; `[MH]`
 * holds no IDs. The few MeSH names shaped like one belong to supplementary concepts,
 * which `[MH]` doesn't match either, so nothing is lost by not asking it. (#354)
 *
 * Any other query is searched as `[MH]`. NCBI translates an unquoted `X[MH]`, which is
 * what maps an entry term to its heading, but it can map a heading's own name past it
 * too: `Randomized Controlled Trial[MH]` reads as "randomized controlled trials as
 * topic"[MeSH Terms] and leaves out the publication type. The quoted literal adds the
 * record the query names, in the same request. A query holding a double quote can't be
 * quoted, so it is searched unquoted alone.
 */
function exactMatchTerm(query: string): string {
  const trimmed = query.trim();
  if (MESH_UI_RE.test(trimmed)) return `${trimmed}[MHUI]`;
  if (query.includes('"')) return `${query}[MH]`;
  return `(${query}[MH]) OR "${trimmed}"[MH]`;
}

/** An ESearch answer to a term MeSH holds nothing for. */
const NO_MATCH = { count: 0, idList: [] as string[] };

/** Records one call returns; a larger `maxResults` is served at this size. (#232) */
const MAX_RESULTS_CAP = 50;

/**
 * The record's `DS_IdxLinks/LinksType` entries, one per tree position: each names the
 * position's `TreeNum`, its `Parent`, and its `Children`. One position parses as an
 * object, several as an array.
 */
function treePositions(doc: Record<string, unknown>): Record<string, unknown>[] {
  const idxLinks = doc.DS_IdxLinks as Record<string, unknown> | undefined;
  return ensureArray(idxLinks?.LinksType as Record<string, unknown>[] | undefined);
}

/**
 * The record's tree numbers. Two `TreeNum` values are not tree positions: a
 * supplementary concept record's mapped-heading pointer (`@218176`, #76), and the
 * record's own UI, which is the only `TreeNum` a pharmacological-action record
 * carries (#247).
 */
function extractTreeNumbers(
  positions: readonly Record<string, unknown>[],
  meshId: string | undefined,
): string[] {
  return positions
    .map((position) => getText(position.TreeNum))
    .filter((treeNum) => treeNum && !treeNum.startsWith('@') && treeNum !== meshId);
}

/**
 * The entries of a summary list element: the `<string>` terms of one such as
 * `DS_Subheading`, or the `<int>` Entrez UIDs of one such as `DS_PaPx`, as strings.
 * An empty element parses as `""` and yields none; one entry parses as a scalar.
 */
function listEntries(element: unknown, entry: 'string' | 'int'): string[] {
  return ensureArray((element as Record<string, unknown> | undefined)?.[entry])
    .map((value) => getText(value))
    .filter(Boolean);
}

/**
 * The Entrez UIDs of the records a summary links to, by the field each resolves into:
 * `DS_PaPx` names its pharmacological-action records, `DS_HeadingMappedToList` a
 * supplementary concept's headings, and each tree position its `Parent` and
 * `Children`. A heading at several positions repeats its parents and children, so
 * each list holds a UID once, in the order the summary first names it. (#326)
 */
function linkUids(
  doc: Record<string, unknown>,
  positions: readonly Record<string, unknown>[],
): Record<LinkField, string[]> {
  const unique = (uids: string[]) => [...new Set(uids)];
  return {
    pharmacologicalActions: unique(listEntries(doc.DS_PaPx, 'int')),
    headingsMappedTo: unique(listEntries(doc.DS_HeadingMappedToList, 'int')),
    broaderHeadings: unique(positions.map((position) => getText(position.Parent)).filter(Boolean)),
    narrowerHeadings: unique(
      positions.flatMap((position) => listEntries(position.Children, 'int')),
    ),
  };
}

/**
 * The PubMed field tag that searches a record of this type. A supplementary
 * concept matches nothing as `[mh]`, and neither does a publication type — a
 * descriptor in the `V` tree. An unrecognized type gets no tag. (#294)
 */
function searchTagFor(
  recordType: string | undefined,
  treeNumbers: readonly string[],
): string | undefined {
  switch (recordType) {
    case 'descriptor':
      return treeNumbers.some((treeNum) => treeNum.startsWith('V')) ? 'pt' : 'mh';
    case 'supplemental-record':
      return 'nm';
    case 'pharmacological-action':
      return 'pa';
    case 'qualifier':
      return 'sh';
    default:
      return undefined;
  }
}

/**
 * Index a `version=2.0` MeSH eSummary by Entrez UID. The canonical UI is read from
 * `DS_MeSHUI`, which every record type carries; the Entrez UID encodes no UI for
 * records added in recent MeSH years or for pharmacological-action records. A
 * `<DocumentSummary>` holding only an `<error>` (a UID with no record) yields no
 * `meshId`. (#238)
 *
 * The record type and the search clause derived from it are read whatever
 * `includeDetails` says, so the tree numbers are too, for the publication-type
 * check; only the details reach the record, and only with them are its links read.
 * (#282, #294, #326)
 */
function parseSummaryRecords(
  data: ESummaryResult | undefined,
  includeDetails: boolean,
): Map<string, MeshSummary> {
  const docs = ensureArray(
    data?.DocumentSummarySet?.DocumentSummary as Record<string, unknown>[] | undefined,
  );
  const summaries = new Map<string, MeshSummary>();
  for (const doc of docs) {
    const entrezUid = getText(doc['@_uid']);
    const meshId = getOptionalText(doc.DS_MeSHUI);
    const entryTerms = listEntries(doc.DS_MeshTerms, 'string');
    const heading = entryTerms[0];
    const recordType = getOptionalText(doc.DS_RecordType);
    const positions = treePositions(doc);
    const treeNumbers = extractTreeNumbers(positions, meshId);
    const searchTag = searchTagFor(recordType, treeNumbers);
    const searchTerm =
      heading !== undefined && searchTag !== undefined ? `"${heading}"[${searchTag}]` : undefined;
    const record: MeshRecord = {
      entrezUid,
      ...(meshId !== undefined && { meshId }),
      name: heading ?? entrezUid,
      ...(recordType !== undefined && { recordType }),
      ...(searchTerm !== undefined && { searchTerm }),
    };
    if (includeDetails) {
      const scopeNote = getOptionalText(doc.DS_ScopeNote);
      if (scopeNote) record.scopeNote = scopeNote;
      if (entryTerms.length > 0) record.entryTerms = entryTerms;
      if (treeNumbers.length > 0) record.treeNumbers = treeNumbers;
      const yearIntroduced = getOptionalText(doc.DS_YearIntroduced);
      if (yearIntroduced) record.yearIntroduced = yearIntroduced;
      const previousIndexing = listEntries(doc.DS_PreviousIndexing, 'string');
      if (previousIndexing.length > 0) record.previousIndexing = previousIndexing;
    }
    summaries.set(entrezUid, {
      record,
      subheadings: includeDetails ? listEntries(doc.DS_Subheading, 'string') : [],
      links: includeDetails ? linkUids(doc, positions) : NO_LINKS,
    });
  }
  return summaries;
}

/**
 * The exact-match candidate to pin: the record the query names (`queryName`,
 * lowercased), a descriptor before a qualifier or pharmacological-action record of
 * that name; else the first descriptor, the heading an entry term maps to; else the
 * first record that is not a pharmacological action. Types and names come from
 * `summaries`, read only when there is more than one candidate; without them the
 * first candidate is pinned. (#247)
 */
function pinFrom(
  candidates: readonly string[],
  summaries: ReadonlyMap<string, MeshSummary> | undefined,
  queryName: string,
): string | undefined {
  const records = candidates.map((uid) => ({ uid, record: summaries?.get(uid)?.record }));
  const named = records.filter(({ record }) => record?.name.toLowerCase() === queryName);
  const firstOf = (list: typeof records, matches: (recordType: string | undefined) => boolean) =>
    list.find(({ record }) => matches(record?.recordType))?.uid;
  const isDescriptor = (recordType: string | undefined) => recordType === 'descriptor';
  const isNotAction = (recordType: string | undefined) => recordType !== 'pharmacological-action';
  return (
    firstOf(named, isDescriptor) ??
    firstOf(named, isNotAction) ??
    firstOf(records, isDescriptor) ??
    firstOf(records, isNotAction) ??
    candidates[0]
  );
}

// ─── Tool Definition ─────────────────────────────────────────────────────────

export const lookupMeshTool = tool('pubmed_lookup_mesh', {
  description:
    'Search and explore the MeSH (Medical Subject Headings) controlled vocabulary. Returns MeSH records of every type — descriptors, supplementary concepts, qualifiers, and pharmacological actions — each with its record type and the PubMed clause that searches it, plus tree numbers, scope notes, entry terms, year introduced, previous indexing, and the pharmacological actions (drug classes) and mapped headings it links to, each with its own search clause. The exact heading match adds its allowable subheadings and its broader and narrower headings. Pagination via offset pages past the maxResults cap.',
  annotations: { readOnlyHint: true, openWorldHint: true },
  _meta: conceptMeta([
    SCHEMA_DEFINED_TERM,
    SCHEMA_DEFINED_TERM_SET,
    EDAM_ONTOLOGY_TERMINOLOGY,
    EDAM_DATA_RETRIEVAL,
  ]),
  sourceUrl:
    'https://github.com/cyanheads/pubmed-mcp-server/blob/main/src/mcp-server/tools/definitions/lookup-mesh.tool.ts',

  errors: [...NCBI_SERVICE_ERRORS, ...NCBI_QUERY_ERRORS, ...QUERY_INPUT_ERRORS] as const,

  // Never advertised; rewritten to the canonical key before the schema parses.
  // ESearch's own names (`retmax`, `retstart`, `term`) and sibling tools' names. (#156, #190)
  inputAliases: {
    limit: 'maxResults',
    retmax: 'maxResults',
    pageSize: 'maxResults',
    retstart: 'offset',
    term: 'query',
  },

  input: z.object({
    query: z
      .string()
      .min(1)
      .describe(
        'MeSH term (a heading, supplementary concept, or qualifier name), MeSH unique ID (e.g. "D006333"), or free-text term to look up. MeSH is searched in Latin letters: a term in another script (`肿瘤`) matches nothing, and letters in another style (`𝐀`, `Ⅱ`) are read as the ordinary ones. Must carry a term: a value of only whitespace or invisible characters, such as a zero-width space, is rejected rather than searched.',
      ),
    maxResults: z
      .number()
      .int()
      .min(1)
      .max(pageSizeCeiling(MAX_RESULTS_CAP))
      .default(10)
      .describe(
        `Maximum results per page, up to ${MAX_RESULTS_CAP} per call. A larger value is served at ${MAX_RESULTS_CAP}, with a notice; continue from \`nextOffset\`.`,
      ),
    offset: z
      .number()
      .int()
      .min(0)
      .default(0)
      .describe(
        'Result offset for pagination (0-based). Pass the `nextOffset` from the previous response to get the following page; the exact match is pinned to the first page only.',
      ),
    includeDetails: z
      .boolean()
      .default(true)
      .describe(
        "Include each record's details: scope note, tree numbers, entry terms, year introduced, previous indexing, pharmacological actions, and mapped headings, and — on the exact heading match only — its allowable subheadings and broader and narrower headings. The linked records are resolved with one more request. `recordType` and `searchTerm` are returned either way.",
      ),
  }),

  output: z.object({
    query: z
      .string()
      .describe(
        'Search query as looked up: letters in another style (`𝐀`, `Ⅱ`) as the ordinary letters, and the micro sign `µ` as the Greek letter `μ`.',
      ),
    offset: z.number().describe('Result offset this page was read from'),
    nextOffset: z
      .number()
      .optional()
      .describe(
        'Offset to request for the next page. Omitted when this is the last page, so its absence is the end-of-results signal.',
      ),
    results: z
      .array(
        z
          .object({
            meshId: z
              .string()
              .optional()
              .describe(
                'Canonical MeSH unique identifier (e.g. "D003924", "C000626284", "Q000009") — resolves at the MeSH Browser and NLM linked data. A pharmacological-action record carries its descriptor\'s UI. Omitted only when eSummary returned no record for this UID.',
              ),
            entrezUid: z
              .string()
              .describe(
                'NCBI Entrez UID for this record — the join key for E-utilities (eSummary/eFetch db=mesh).',
              ),
            name: z
              .string()
              .describe(
                "The record's preferred term: a heading, qualifier, or supplementary concept name as NLM writes it.",
              ),
            recordType: z
              .string()
              .optional()
              .describe(
                'MeSH record type as NCBI reports it: "descriptor", "supplemental-record" (a supplementary concept), "pharmacological-action", or "qualifier". A drug-class heading returns two records under one name and meshId, its descriptor and its pharmacological-action record. Omitted when the summary names no type.',
              ),
            searchTerm: z
              .string()
              .optional()
              .describe(
                'PubMed clause that searches this record, for the `pubmed_search_articles` query: `"Name"[mh]` for a descriptor, `[pt]` for a publication type (a descriptor in the V tree), `[nm]` for a supplementary concept, which no `[mh]` clause matches, `[pa]` for a pharmacological action, `[sh]` for a qualifier. Omitted when recordType is absent or unrecognized.',
              ),
            treeNumbers: z
              .array(z.string())
              .optional()
              .describe(
                'Navigable MeSH tree numbers (e.g. "D02.078.370.141.450"). Omitted for supplementary concept records (SCRs), which map to a heading rather than occupying a tree position, and for pharmacological-action records, whose descriptor carries the tree positions.',
              ),
            scopeNote: z.string().optional().describe('Scope note'),
            entryTerms: z.array(z.string()).optional().describe('Synonyms / entry terms'),
            yearIntroduced: z
              .string()
              .optional()
              .describe(
                'Year the record entered MeSH, as NLM gives it, unparsed: usually a year ("2008", "2008 (1966)", "2017(1967)"), occasionally a history note. Omitted when NLM records none.',
              ),
            previousIndexing: z
              .array(z.string())
              .optional()
              .describe(
                'Headings that indexed this concept before it was introduced, each with its years (e.g. "Heart Failure, Congestive (1989-2007)"). A date-bounded search reaching back before yearIntroduced also needs them: look each up by name, without its years, and search the `searchTerm` returned. A current heading returns its own record; a retired one, which matches nothing as `[mh]`, returns the heading that holds its records. Omitted when there are none.',
              ),
            subheadings: z
              .array(z.string())
              .optional()
              .describe(
                'Qualifiers this heading accepts, each combined as `"Heading/qualifier"[mh]`; a qualifier the heading does not accept matches nothing. Present only with includeDetails, on the exact heading match pinned to the first page of a query with no field tag. Its absence on any other record does not mean the heading takes none: look that heading up by name or `meshId` to get its list.',
              ),
            pharmacologicalActions: z
              .array(MeshLinkSchema)
              .optional()
              .describe(
                'Pharmacological actions NLM assigns this record: the drug classes it belongs to, each searched as `"Class"[pa]`. A `[pa]` clause also matches articles indexed under a drug with that action but not under the class heading, which the class\'s `[mh]` clause misses. Present with includeDetails when the record lists any.',
              ),
            headingsMappedTo: z
              .array(MeshLinkSchema)
              .optional()
              .describe(
                'Headings this supplementary concept maps to, which NLM indexes its articles under beside the concept itself. Present with includeDetails when the record lists any.',
              ),
            broaderHeadings: z
              .array(MeshLinkSchema)
              .optional()
              .describe(
                "Headings one level up the MeSH tree: the parent at each of this heading's tree positions, each listed once. A heading at the top of a tree has none, its parent being a MeSH category, which no clause searches. Present only with includeDetails, on the exact heading match pinned to the first page of a query with no field tag. Its absence on any other record does not mean the heading has none: look that heading up by name or `meshId` to get them.",
              ),
            narrowerHeadings: z
              .array(MeshLinkSchema)
              .optional()
              .describe(
                "Headings one level down the MeSH tree: the children at each of this heading's tree positions, each listed once. A descriptor's own `[mh]` clause already matches them, since `[mh]` explodes to every heading below it; search one alone to narrow the query. Present only with includeDetails, on the exact heading match pinned to the first page of a query with no field tag; look any other heading up by name or `meshId` to get them.",
              ),
          })
          .describe('Matching MeSH record'),
      )
      .describe('Matching MeSH records'),
  }),

  // Result-set context — the upstream match count for disclosure against the maxResults
  // cap, and recovery guidance when no record matched or the offset overshot.
  // Surfaced via ctx.enrich(...) to structuredContent and content[] alike.
  enrichment: {
    totalCount: z
      .number()
      .describe('Total MeSH records matching the query upstream, before the maxResults cap'),
    notice: z
      .string()
      .optional()
      .describe(
        `Optional guidance when no MeSH records matched, words of the query were not looked up because they are not in Latin letters, the offset overshot the result set, a \`maxResults\` past the per-call cap of ${MAX_RESULTS_CAP} was served at ${MAX_RESULTS_CAP}, or NCBI did not resolve the records the page links to — suggests spell-check, free-text search, resetting the offset, the \`nextOffset\` to continue from, or retrying for the links. Absent on a result page that needs none of these.`,
      ),
  },

  async handler(input, ctx) {
    const deadline = startCallDeadline();
    const { offset, includeDetails } = input;
    const query = greekMu(ordinaryLetters(input.query));
    // A `maxResults` past the cap is served at the cap rather than rejected, and
    // the ranked ESearch window is sized from this applied value. (#232)
    const maxResults = Math.min(input.maxResults, MAX_RESULTS_CAP);
    const ncbi = getNcbiService();
    ctx.log.debug('MeSH lookup started', { query, maxResults, offset, includeDetails });

    // ESearch on db=mesh answers a blank term with Count=0 and a WarningList
    // rather than an error, so the empty-result branch would report "no MeSH
    // records matched" for a term that was never really searched. Invisible
    // characters such as a zero-width space count as blank. (#133, #176)
    if (!hasVisibleText(query)) {
      throw ctx.fail('blank_query', 'The `query` is blank — there is no term to look up.');
    }

    // ESearch drops letters of any script but Latin and Greek and reads the field tag
    // left behind as a term, so the exact match for `肿瘤` was an unrelated record. A
    // query with no term left is answered as any other that matches nothing, with no
    // request. (#377)
    const { dropped, left } = readableText(query);
    const unreadable = dropped.length > 0 && !holdsTerm(left);

    const hasFieldTag = /\[.+\]/.test(query);
    const callOpts = { signal: ctx.signal, deadline };
    const broadSearch = unreadable
      ? NO_MATCH
      : ncbi.eSearch({ db: 'mesh', term: query, retmax: maxResults, retstart: offset }, callOpts);
    // The exact match is resolved on every page, not just the first: it is
    // normally a member of the ranked list too, so every page has to know which UID to
    // hold back. The first page leads with it; later pages skip it where it ranks.
    const exactSearch =
      hasFieldTag || unreadable
        ? undefined
        : ncbi.eSearch(
            { db: 'mesh', term: exactMatchTerm(query), retmax: EXACT_MATCH_CANDIDATES },
            callOpts,
          );
    const [broadResult, exactResult] = await Promise.all([broadSearch, exactSearch]);

    const totalCount = broadResult.count;
    const exactIds = exactResult?.idList ?? [];
    const queryName = query.trim().toLowerCase();
    const fetchSummaries = (uids: string[]) =>
      ncbi
        .eSummary({ db: 'mesh', id: uids.join(','), version: '2.0' }, callOpts)
        .then((data) => parseSummaryRecords(data, includeDetails));
    // A query can match more than one record: a drug class its pharmacological-action
    // record ahead of its descriptor (#247), a heading named like a qualifier the
    // qualifier first, a translated name the heading it maps to beside the one it
    // names. When it does and this page leads with the pin or holds a candidate at its
    // rank, read the candidates' types and names first — the page's own summaries ride
    // the same request — and pin the record the query names.
    const pinShapesPage = offset === 0 || exactIds.some((id) => broadResult.idList.includes(id));
    const prefetched =
      exactIds.length > 1 && pinShapesPage
        ? await fetchSummaries([...new Set([...exactIds, ...broadResult.idList])])
        : undefined;
    const pinnedUid = pinFrom(exactIds, prefetched, queryName);
    const ids: string[] = [];
    if (pinnedUid !== undefined && offset === 0) ids.push(pinnedUid);
    // Count the ranked records this page consumed rather than assuming maxResults:
    // a pinned exact match outside the ranked window displaces one, and the next
    // offset has to resume exactly where this page stopped or that record is lost.
    let consumed = 0;
    for (const id of broadResult.idList) {
      // The pinned record is served once, on the first page. Count its rank slot
      // as consumed wherever it lands so no later page hands it back a second time.
      if (id === pinnedUid) {
        consumed++;
        continue;
      }
      if (ids.length >= maxResults) break;
      consumed++;
      ids.push(id);
    }

    const nextOffset = offset + consumed;
    const hasMore = consumed > 0 && nextOffset < totalCount;

    // A notice renders as authored Markdown, so the caller's query in it is a
    // code span: it reads back exactly as sent, raw and rendered. (#263)
    const quoted = markdownCodeSpan(query);
    // Only the last `ctx.enrich.notice` survives, so the page's sentences are
    // collected and emitted once, the page-size clamp first when it applied.
    const notices: string[] = [];
    if (maxResults < input.maxResults) {
      notices.push(
        pageSizeClampNotice(
          'maxResults',
          input.maxResults,
          MAX_RESULTS_CAP,
          hasMore
            ? `Pass \`offset: ${nextOffset}\`, this page's \`nextOffset\`, for the next page.`
            : undefined,
        ),
      );
    }
    if (dropped.length > 0 && !unreadable) {
      notices.push(
        `MeSH is searched in Latin letters, so ${quoteClauses(dropped)} ${dropped.length === 1 ? 'was' : 'were'} not looked up.${
          totalCount > 0 ? ' These records match the rest of the query.' : ''
        }`,
      );
    }
    if (ids.length === 0) {
      ctx.enrich.total(totalCount);
      let notice: string;
      if (unreadable || (totalCount === 0 && greekWords(query).length > 0)) {
        notice = `No MeSH records matched ${quoted}: MeSH is searched in Latin letters. Look the term up by its English name.`;
      } else if (totalCount === 0) {
        notice = `No MeSH records matched ${quoted}. Try \`pubmed_spell_check\` for a suggested correction, broaden the term, or use \`pubmed_search_articles\` for free-text discovery against article metadata.`;
      } else if (consumed > 0) {
        // The window held nothing but the pinned record, already served at offset 0.
        notice = `Offset ${offset} held only the exact match for ${quoted}, which was returned on the first page.${
          hasMore ? ` Continue with offset ${nextOffset}.` : ''
        }`;
      } else {
        notice = `Offset ${offset} returned no records — ${quoted} matches ${totalCount} MeSH record(s). Reset offset to 0 or lower it below ${totalCount}.`;
      }
      notices.push(notice);
      ctx.enrich.notice(notices.join(' '));
      return { query, offset, ...(hasMore && { nextOffset }), results: [] };
    }

    const summaries = prefetched ?? (await fetchSummaries(ids));

    // Every record links to its pharmacological actions and mapped headings; the pin
    // alone also to the headings above and below it, which run past a hundred on a
    // broad heading. Read only with details. (#326)
    const linkFieldsOf = (id: string) => (id === pinnedUid ? PIN_LINK_FIELDS : RECORD_LINK_FIELDS);
    const pageLinkUids = [
      ...new Set(
        ids.flatMap((id) => {
          const summary = summaries.get(id);
          return summary ? linkFieldsOf(id).flatMap((field) => summary.links[field]) : [];
        }),
      ),
    ];
    // Records this call has already summarized resolve from those summaries; the rest
    // ride one batched request, after the page's because the page names them.
    const unsummarized = pageLinkUids.filter((uid) => !summaries.has(uid));
    let linked: ReadonlyMap<string, MeshSummary> = summaries;
    let linkFailure: McpError | undefined;
    if (unsummarized.length > 0) {
      try {
        const data = await ncbi.eSummary(
          { db: 'mesh', id: unsummarized.join(','), version: '2.0' },
          callOpts,
        );
        linked = new Map([...summaries, ...parseSummaryRecords(data, false)]);
      } catch (error: unknown) {
        // The page's records are in hand, so an upstream failure costs only their links,
        // and the notice says so. A caller cancellation, or a failure that is no upstream
        // one, still ends the call.
        if (ctx.signal.aborted || !(error instanceof McpError)) throw error;
        ctx.log.warning('MeSH linked-record ESummary failed; returning the page without links', {
          uids: unsummarized.length,
          code: error.code,
          reason: error.data?.reason,
        });
        linkFailure = error;
      }
    }
    // A MeSH category heads a tree and no clause searches it: the parent of a
    // supplementary concept, a pharmacological action, or a top-level heading is left
    // out. A UID NCBI returned no record for is left out and counted.
    const links = new Map<string, MeshLink>();
    let unresolvedLinks = 0;
    for (const uid of linkFailure ? [] : pageLinkUids) {
      const record = linked.get(uid)?.record;
      if (record?.recordType === 'mesh-category') continue;
      if (record?.meshId === undefined || record.searchTerm === undefined) unresolvedLinks++;
      else
        links.set(uid, { name: record.name, meshId: record.meshId, searchTerm: record.searchTerm });
    }

    // The pinned heading match alone carries its allowable subheadings: on every
    // result they repeat record to record and add about a third to a ten-result page,
    // while looking a heading up by name or unique ID makes it the pinned match. The
    // pin is served only on the first page of a query with no field tag. (#296)
    const results = ids.map((id): MeshRecord => {
      const summary = summaries.get(id);
      if (summary === undefined) return { entrezUid: id, name: id };
      const record: MeshRecord =
        id === pinnedUid && summary.subheadings.length > 0
          ? { ...summary.record, subheadings: summary.subheadings }
          : { ...summary.record };
      for (const field of linkFieldsOf(id)) {
        const list = summary.links[field].flatMap((uid) => links.get(uid) ?? []);
        if (list.length > 0) record[field] = list;
      }
      return record;
    });

    results.sort((a, b) => {
      const aExact = a.name.toLowerCase() === queryName ? 0 : 1;
      const bExact = b.name.toLowerCase() === queryName ? 0 : 1;
      return aExact - bExact;
    });

    ctx.enrich.total(totalCount);
    // A page filled entirely by the pinned exact match consumed no ranked record,
    // so there is no offset that advances — say so instead of emitting one that
    // would replay this page.
    if (consumed === 0 && totalCount > 0) {
      notices.push(
        `The exact match filled this page of ${maxResults}. Raise maxResults to see the ${totalCount} ranked match(es) for ${quoted}.`,
      );
    }
    if (linkFailure) {
      const reason = linkFailure.data?.reason;
      const retry = retryableFailure(linkFailure) ? ' Retry the call to get them.' : '';
      notices.push(
        `NCBI did not resolve this page's linked MeSH records${typeof reason === 'string' ? ` (${markdownCodeSpan(reason)})` : ''}, so its records are returned without pharmacological actions, mapped headings, or broader and narrower headings.${retry}`,
      );
    } else if (unresolvedLinks > 0) {
      notices.push(
        `NCBI returned no summary for ${unresolvedLinks} linked MeSH record(s); they are left out of the link lists.`,
      );
    }
    if (notices.length > 0) ctx.enrich.notice(notices.join(' '));
    return { query, offset, ...(hasMore && { nextOffset }), results };
  },

  format: (result) => {
    const lines = [
      // The caller's query as sent, read exactly raw and rendered. (#255)
      `# MeSH Lookup: ${markdownCodeSpan(result.query)}`,
      `Found **${result.results.length}** result(s) at offset **${result.offset}**.`,
    ];
    if (result.nextOffset !== undefined) {
      lines.push(`More available — call again with \`offset: ${result.nextOffset}\`.`);
    }
    // One link per nested item: its escaped name, its UI, and its clause as a code span.
    const pushLinks = (label: string, links: readonly MeshLink[] | undefined) => {
      if (!links?.length) return;
      lines.push(
        `- **${label}:**`,
        ...links.map(
          (link) =>
            `  - ${escapeMarkdownInline(link.name)} (${link.meshId}): ${markdownCodeSpan(link.searchTerm)}`,
        ),
      );
    };
    for (const r of result.results) {
      // NLM's names, notes and lists are escaped at render time; structuredContent
      // keeps them as written. A list shares a line, so it is escaped joined. The
      // search clause is copied back into a query, so it is a code span. (#255)
      lines.push(`\n## ${escapeMarkdownInline(r.name)}`);
      if (r.recordType) lines.push(`- **Record Type:** ${escapeMarkdownInline(r.recordType)}`);
      if (r.searchTerm) lines.push(`- **Search Term:** ${markdownCodeSpan(r.searchTerm)}`);
      if (r.meshId) lines.push(`- **MeSH ID:** ${r.meshId}`);
      lines.push(`- **Entrez UID:** ${r.entrezUid}`);
      if (r.treeNumbers?.length) lines.push(`- **Tree Numbers:** ${r.treeNumbers.join(', ')}`);
      if (r.scopeNote) lines.push(`- **Scope Note:** ${escapeMarkdownInline(r.scopeNote)}`);
      if (r.entryTerms?.length) {
        lines.push(`- **Entry Terms:** ${escapeMarkdownInline(r.entryTerms.join('; '))}`);
      }
      if (r.yearIntroduced) {
        lines.push(`- **Year Introduced:** ${escapeMarkdownInline(r.yearIntroduced)}`);
      }
      if (r.previousIndexing?.length) {
        lines.push(
          `- **Previous Indexing:** ${escapeMarkdownInline(r.previousIndexing.join('; '))}`,
        );
      }
      if (r.subheadings?.length) {
        lines.push(`- **Subheadings:** ${escapeMarkdownInline(r.subheadings.join(', '))}`);
      }
      pushLinks('Pharmacological Actions', r.pharmacologicalActions);
      pushLinks('Headings Mapped To', r.headingsMappedTo);
      pushLinks('Broader Headings', r.broaderHeadings);
      pushLinks('Narrower Headings', r.narrowerHeadings);
    }
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
