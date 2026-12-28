/**
 * @fileoverview Europe PMC record fetch tool. Detail counterpart to
 * `pubmed_europepmc_search`: resolves specific records by `source` + `epmcId`
 * and returns each one's complete, untruncated abstract. That pair is the only
 * identifier many PPR, PAT, and AGR records carry, so `pubmed_fetch_articles`
 * (PMIDs) and `pubmed_fetch_fulltext` (PMCIDs / PMIDs / DOIs) cannot reach them.
 * A lower-case `source` is read as its upper-case code.
 *
 * Only registered when `EUROPEPMC_ENABLED=true` (the default). The handler
 * fails fast with a configuration error if the service is unset, since the
 * tool wouldn't be registered in that case.
 *
 * @module src/mcp-server/tools/definitions/pubmed-europepmc-fetch.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { startCallDeadline } from '@/services/call-deadline.js';
import { EUROPEPMC_SERVICE_ERRORS } from '@/services/error-contracts.js';
import { getEuropePmcService } from '@/services/europe-pmc/europe-pmc-service.js';
import { EPMC_VERSION_LINK_TYPES, EUROPEPMC_ALL_SOURCES } from '@/services/europe-pmc/types.js';
import { toDisplayText } from '@/services/ncbi/parsing/text-helpers.js';
import { buildDeferralNotice, fitWholeItems } from './_budget.js';
import {
  conceptMeta,
  EDAM_ACCESSION,
  EDAM_DATA_RETRIEVAL,
  SCHEMA_SCHOLARLY_ARTICLE,
} from './_concepts.js';
import { EpmcNoticeSchema, epmcRecordFields, epmcRecordLines } from './_europepmc-record.js';
import { europePmcSourceInputSchema } from './_schemas.js';
import { escapeMarkdownBlock, escapeMarkdownInline, markdownCodeSpan } from './_text.js';

const SourceEnum = z.enum(EUROPEPMC_ALL_SOURCES);

/**
 * Europe PMC ids are identifier tokens (`PPR1283828`, `KR20120031038`,
 * `IND609436151`, `PMC13294766`, or a bare PMID). Restricting the character set
 * keeps them safe to interpolate unquoted into the EPMC lookup query, where the
 * quoted form matches nothing.
 */
const epmcIdSchema = z
  .string()
  .regex(
    /^[A-Za-z0-9][A-Za-z0-9._-]*$/,
    'epmcId must be a Europe PMC record identifier — letters, digits, dots, hyphens, or underscores only (e.g. "PPR1283828", "KR20120031038", "IND609436151"). Copy it verbatim from a pubmed_europepmc_search hit\'s `epmcId`.',
  )
  .max(64);

/** An `epmcId` in PMCID shape — `pubmed_fetch_fulltext` addresses these directly. */
const PMCID_SHAPED_RE = /^PMC\d+$/i;

const RecordRefSchema = z
  .object({
    source: europePmcSourceInputSchema.describe(
      "Europe PMC source corpus — `MED` (PubMed), `PMC` (PubMed Central), `PPR` (preprint), `PAT` (patent), `AGR` (Agricola). Copy it from the search hit's `source`. `PMC` paired with a PMCID resolves whether or not the article is also indexed in PubMed, and a PubMed-indexed one comes back as its canonical `MED` record carrying that PMCID in `pmcId`.",
    ),
    epmcId: epmcIdSchema.describe(
      "Europe PMC's own record id within that source. Copy it from the search hit's `epmcId` — for `MED` records this is the PMID; for the other sources it is an EPMC-native accession.",
    ),
  })
  .describe('One record address: the Europe PMC source corpus plus its id within that corpus');

const VersionLinkSchema = z
  .object({
    type: z
      .enum(EPMC_VERSION_LINK_TYPES)
      .describe(
        '`Preprint of` — this record is a preprint and the linked record is its published version. `Preprint in` — this record is the published record and the linked record is a preprint of it.',
      ),
    source: z
      .string()
      .describe(
        'Europe PMC source of the linked record — `MED` for a published (PubMed) record, `PPR` for a preprint.',
      ),
    epmcId: z
      .string()
      .describe(
        "The linked record's Europe PMC id. Pass it with `source` back to this tool as `records: [{ source, epmcId }]`; a `MED` id is the PMID, which `pubmed_fetch_articles` takes in `pmids`.",
      ),
    reference: z
      .string()
      .optional()
      .describe(
        'Citation of the linked record as Europe PMC gives it (journal, date, volume, pages), as display-ready plain text. Europe PMC supplies it on `Preprint of` links, not on `Preprint in`.',
      ),
    note: z
      .string()
      .optional()
      .describe(
        "Europe PMC's note on how it made the link, as display-ready plain text — `CrossRef Pre-print loader` (a Crossref relation), or `Link created based on a title-first author match`, which is weaker evidence.",
      ),
  })
  .describe('One link between a preprint and its published version');

const FetchedRecordSchema = z
  .object({
    source: SourceEnum.describe('Europe PMC source the record was resolved from'),
    epmcId: z.string().describe("Europe PMC's internal record id"),
    title: z
      .string()
      .optional()
      .describe(
        'Record title as display-ready plain text — JATS/HTML markup stripped and HTML entities decoded.',
      ),
    authors: z
      .string()
      .optional()
      .describe(
        'Formatted author string as display-ready plain text — JATS/HTML markup stripped and HTML entities decoded.',
      ),
    journal: z
      .string()
      .optional()
      .describe(
        'Journal name as Europe PMC reports it — its MEDLINE abbreviation where it records one (e.g. `Otolaryngol Pol`), else the full journal title — the same name `pubmed_europepmc_search` returns for the record. Display-ready plain text — JATS/HTML markup stripped and HTML entities decoded. Absent when Europe PMC carries no journal, as for preprints.',
      ),
    preprintServer: z
      .string()
      .optional()
      .describe(
        'Server or platform a preprint was posted to, as Europe PMC names it (`bioRxiv`, `medRxiv`, `Research Square`, `F1000Res`). Display-ready plain text. Preprints (`source: PPR`) only; absent on every other source and on a preprint Europe PMC names no server for.',
      ),
    pubYear: z.string().optional().describe('Publication year'),
    firstPublicationDate: z.string().optional().describe('First publication date (ISO YYYY-MM-DD)'),
    pmid: z.string().optional().describe('PMID when present in PubMed'),
    pmcId: z.string().optional().describe('PMC ID when present in PMC'),
    doi: z
      .string()
      .optional()
      .describe(
        'DOI when present, cased as Europe PMC reports it. DOIs are case-insensitive by spec and no case normalization is applied here, so the same DOI can arrive in a different case from `pubmed_fetch_articles` (Europe PMC `10.1056/nejmoa2212948`, NCBI `10.1056/NEJMoa2212948`) — a byte-for-byte comparison across the two reports a false mismatch.',
      ),
    versionLinks: z
      .array(VersionLinkSchema)
      .optional()
      .describe(
        "Links between a preprint and its published version, in Europe PMC's order: `Preprint of` on a preprint, naming the published record it became; `Preprint in` on a published record, naming a preprint of it. A published record's `Preprint in` names one preprint record even when several preprint versions link to it, so deduplicate preprints against published records from the preprint side. Not the preprint's own revision history. Absent on a record with no such link.",
      ),
    notices: z
      .array(EpmcNoticeSchema)
      .optional()
      .describe(
        "Retraction, erratum, and expression-of-concern notices Europe PMC links to this record, in Europe PMC's order, each typed RetractionIn, RetractedandRepublishedIn, ExpressionOfConcernIn, ErratumIn, or CorrectedandRepublishedIn — the names `pubmed_fetch_articles` gives the same links. A link from a record that is itself a notice (`Retraction of`, `Erratum for`), comments, updates, `Republished in`, and preprint links are not notices. An entry carries no `epmcId` when Europe PMC links no record for it. Absent when Europe PMC links none: it records these links on `MED` records, so absence on a record from any other source does not show the record has none.",
      ),
    isOpenAccess: z
      .boolean()
      .optional()
      .describe('Whether Europe PMC reports the record as open access'),
    hasFullTextXml: z
      .boolean()
      .optional()
      .describe(
        'Whether Europe PMC publishes a fullTextXML for this record: true when Europe PMC marks it open access and lists a full-text id for it, open-access preprints (`PPR`) included; false otherwise. False on an NCBI Bookshelf record, such as a StatPearls or GeneReviews chapter, whose text `pubmed_fetch_fulltext` may still return. Absent when Europe PMC reports no open-access status.',
      ),
    license: z
      .string()
      .optional()
      .describe(
        'License Europe PMC records for this record, verbatim (e.g. `cc by`, `cc by-nc-nd`, `cc0`). Relayed as Europe PMC states it, never interpreted. Absent when Europe PMC supplies none.',
      ),
    abstract: z
      .string()
      .optional()
      .describe(
        'Complete abstract as display-ready plain text — JATS/HTML markup stripped and HTML entities decoded, never truncated. Omitted when Europe PMC carries no abstract for the record.',
      ),
    citedByCount: z.number().optional().describe('Citation count reported by Europe PMC'),
    epmcUrl: z.string().describe('Europe PMC article URL'),
  })
  .describe('Complete Europe PMC record');

const DeferredSchema = z
  .object({
    maxResponseCharacters: z
      .number()
      .describe('The `maxResponseCharacters` ceiling this response was budgeted against'),
    returnedCharacters: z
      .number()
      .describe('Serialized characters the returned records account for'),
    deferredCount: z
      .number()
      .describe('Records that resolved but were withheld to stay under the ceiling'),
    records: z
      .array(
        FetchedRecordSchema.pick({ source: true, epmcId: true }).describe(
          'One deferred record, addressed by its own `source` + `epmcId`',
        ),
      )
      .describe(
        "The deferred records, in response order, each as the resolved record's own `source` + `epmcId` — a `PMC` request answered by its `MED` record is listed as that `MED` pair. Pass them back as `records` to retrieve them. Never contains a pair from `notFound`.",
      ),
    nextDeferredCharacters: z
      .number()
      .describe(
        'Serialized size of the next deferred record — the first entry in `records`, where the response stopped — and the continuation ceiling: re-calling with the deferred pairs needs `maxResponseCharacters` ≥ this to return anything, and a smaller record further down `records` cannot be reached until this one fits. Repeating this same call needs `maxResponseCharacters` ≥ `returnedCharacters` + this to return this record as well.',
      ),
  })
  .describe(
    'Continuation state for records the whole-response budget withheld. Present only when `maxResponseCharacters` deferred at least one record.',
  );

// ─── Tool Definition ─────────────────────────────────────────────────────────

export const pubmedEuropepmcFetchTool = tool('pubmed_europepmc_fetch', {
  description:
    "Fetch complete Europe PMC records — including the full, untruncated abstract — addressed as `records: [{ source, epmcId }]`, an array even for one record. Pairs with `pubmed_europepmc_search`, which returns bounded `abstractSnippet` values and flags cut ones with `abstractTruncated: true`; copy each hit's `source` and `epmcId` into `records` here to read the whole abstract. This is the retrieval path for preprint (`PPR`), patent (`PAT`), and Agricola (`AGR`) records, which frequently carry no PMID and no DOI, so `pubmed_fetch_articles` and `pubmed_fetch_fulltext` cannot address them. Up to 25 records per call. Set `maxResponseCharacters` to bound the whole response: records past the ceiling are deferred whole and listed in `deferred.records` for a follow-up call.",
  annotations: { readOnlyHint: true, openWorldHint: true },
  _meta: conceptMeta([SCHEMA_SCHOLARLY_ARTICLE, EDAM_DATA_RETRIEVAL, EDAM_ACCESSION]),
  sourceUrl:
    'https://github.com/cyanheads/pubmed-mcp-server/blob/main/src/mcp-server/tools/definitions/pubmed-europepmc-fetch.tool.ts',

  errors: [
    // Only the outage recoveries are this tool's own: they name the tool that
    // reads a `MED` record while Europe PMC is down. A rate limit keeps the
    // shared hint, which says to wait out `retryAfter`. (#288, #305, #315)
    ...EUROPEPMC_SERVICE_ERRORS.map((entry) =>
      entry.reason === 'europepmc_unreachable' ||
      entry.reason === 'europepmc_deadline_exceeded' ||
      entry.reason === 'europepmc_timed_out'
        ? {
            ...entry,
            recovery:
              "Retry after a brief delay, or pass a `MED` record's `epmcId`, which is its PMID, to pubmed_fetch_articles in `pmids`. That tool reads PubMed only, so it does not reach `PMC`, `PPR`, `PAT`, or `AGR` records.",
          }
        : entry,
    ),
    {
      reason: 'europepmc_disabled',
      code: JsonRpcErrorCode.ConfigurationError,
      when: 'Europe PMC service is disabled via EUROPEPMC_ENABLED=false.',
      recovery: 'Set EUROPEPMC_ENABLED=true (the default) and restart the server to use this tool.',
    },
  ] as const,

  input: z.object({
    records: z
      .array(RecordRefSchema)
      .min(1)
      .max(25)
      .describe(
        'Records to retrieve, each addressed by the `source` and `epmcId` of a `pubmed_europepmc_search` hit. The whole batch resolves in one Europe PMC request.',
      ),
    maxResponseCharacters: z
      .number()
      .int()
      .min(1)
      .optional()
      .describe(
        'Opt-in ceiling for the whole response, in characters. Each record is measured as the JSON record it is returned as — title, authors, journal, abstract, identifiers, every field it carries. Records are kept in the order Europe PMC returned them until the next one would cross the ceiling; that record and the rest are deferred whole (never partially populated) and listed in `deferred.records`. Response envelope fields — `notFound`, `deferred` itself — are not counted. Omit to return every resolved record.',
      ),
  }),

  output: z.object({
    records: z
      .array(FetchedRecordSchema)
      .describe(
        'Resolved records, in the order Europe PMC returned them. Under a `maxResponseCharacters` budget, only the leading records that fit; `deferred.records` lists the rest.',
      ),
    notFound: z
      .array(RecordRefSchema)
      .optional()
      .describe(
        'Requested `source` + `epmcId` pairs Europe PMC returned no record for. Reported in full regardless of where a `maxResponseCharacters` cut lands — these are misses, not deferrals.',
      ),
    deferred: DeferredSchema.optional(),
  }),

  // Recovery guidance when some or all requested pairs resolve to nothing, and
  // when the whole-response budget deferred records — agent-facing context,
  // surfaced to structuredContent and content[] alike.
  enrichment: {
    notice: z
      .string()
      .optional()
      .describe(
        'Guidance when one or more requested records could not be resolved, or when `maxResponseCharacters` deferred records — naming how to retrieve them. Absent when every requested record came back.',
      ),
    truncated: z
      .boolean()
      .optional()
      .describe(
        'True when `maxResponseCharacters` withheld at least one resolved record. Absent when the response carries every record that resolved. The continuation state is in `deferred`.',
      ),
  },

  async handler(input, ctx) {
    // One deadline for the whole call, started before any upstream request. (#310)
    const deadline = startCallDeadline();
    ctx.log.info('Executing pubmed_europepmc_fetch', { recordCount: input.records.length });
    const epmc = getEuropePmcService();
    if (!epmc) {
      throw ctx.fail(
        'europepmc_disabled',
        'Europe PMC service is not available. Set EUROPEPMC_ENABLED=true to use this tool.',
      );
    }

    const hits = await epmc.fetchRecords(input.records, ctx.signal, deadline);

    // Normalized as `pubmed_europepmc_search` hits are, the abstract untruncated;
    // the version links, notices, and preprint server are part of the record as
    // served, so the response budget below counts them.
    const resolvedRecords = hits.map((h) => {
      const abstract = h.abstractText ? toDisplayText(h.abstractText) : '';
      return epmcRecordFields(h, abstract ? { abstract } : {});
    });

    // Europe PMC treats identifiers case-insensitively, so match the request
    // against the response on an upper-cased key rather than reporting a hit as
    // missing over a casing difference.
    const refKey = (source: string, id: string) => `${source}:${id.toUpperCase()}`;
    const resolved = new Set<string>();
    for (const r of resolvedRecords) {
      resolved.add(refKey(r.source, r.epmcId));
      // A `PMC` request for a PubMed-indexed article resolves to that article's
      // canonical `MED` record, which reports the requested PMCID in `pmcId`
      // instead of as its own id. Without this alias the record comes back in
      // `records` and is reported missing in the same response.
      if (r.pmcId) resolved.add(refKey('PMC', r.pmcId));
    }
    // Diffed against every resolved record, before the budget cut below, so a
    // deferred record is never also reported missing.
    const notFound = input.records.filter((ref) => !resolved.has(refKey(ref.source, ref.epmcId)));

    // Whole-response budget: fill with complete records in response order and
    // hand the rest back as pairs the caller can re-submit. Without
    // `maxResponseCharacters` nothing is measured and the response is exactly
    // what it was before the budget existed. (#188)
    const ceiling = input.maxResponseCharacters;
    const fit = ceiling === undefined ? undefined : fitWholeItems(resolvedRecords, ceiling);
    const records = fit?.kept ?? resolvedRecords;
    const deferred =
      ceiling !== undefined && fit?.nextDeferredCharacters !== undefined
        ? {
            maxResponseCharacters: ceiling,
            returnedCharacters: fit.keptCharacters,
            deferredCount: fit.deferred.length,
            records: fit.deferred.map((r) => ({ source: r.source, epmcId: r.epmcId })),
            nextDeferredCharacters: fit.nextDeferredCharacters,
          }
        : undefined;

    ctx.log.info('pubmed_europepmc_fetch completed', {
      requested: input.records.length,
      returned: records.length,
      ...(deferred && { deferred: deferred.deferredCount }),
    });

    // An unresolved id shaped like a PMCID is reachable by another route:
    // pubmed_fetch_fulltext addresses PMCIDs directly, with no `source` pair.
    const pmcidHint = notFound.some((r) => PMCID_SHAPED_RE.test(r.epmcId))
      ? ' An id shaped like a PMCID also resolves through pubmed_fetch_fulltext, whose `pmcids` input takes it on its own.'
      : '';

    // Only the last ctx.enrich.notice survives, so the applicable guidance is
    // collected and emitted once. The empty-batch case keys on what resolved,
    // not on what the budget kept: a batch emptied by a small ceiling is a
    // budget outcome, not a batch of unknown pairs.
    const notices: string[] = [];
    if (resolvedRecords.length === 0) {
      notices.push(
        `Europe PMC returned no record for any requested pair. Both fields must be copied verbatim from a pubmed_europepmc_search hit — \`epmcId\` is Europe PMC's own id (the PMID only for \`source: "MED"\`), and it must be paired with the same hit's \`source\`.${pmcidHint}`,
      );
    } else if (notFound.length > 0) {
      notices.push(
        `Europe PMC returned no record for ${notFound.length} of ${input.records.length} requested pairs: ${pairList(notFound)}. Verify each against its pubmed_europepmc_search hit — a mismatched \`source\` is the usual cause.${pmcidHint}`,
      );
    }
    if (deferred) {
      ctx.enrich({ truncated: true });
      notices.push(
        buildDeferralNotice(deferred, {
          noun: 'record',
          ids: pairList(deferred.records),
          recall: 'pubmed_europepmc_fetch with those pairs as `records: [{ source, epmcId }]`',
        }),
      );
    }
    if (notices.length > 0) ctx.enrich.notice(notices.join(' '));

    return {
      records,
      ...(notFound.length > 0 && { notFound }),
      ...(deferred && { deferred }),
    };
  },

  format: (result) => {
    const lines = ['## Europe PMC Records', `**Returned:** ${result.records.length}`];

    if (result.notFound?.length) {
      lines.push(`**Not found:** ${pairList(result.notFound)}`);
    }

    if (result.deferred) {
      const d = result.deferred;
      lines.push(
        `**Deferred by the response budget:** ${d.deferredCount} record(s) — ${d.returnedCharacters} of ${d.maxResponseCharacters} budgeted characters returned; next deferred record ${d.nextDeferredCharacters} characters`,
        `Re-call \`pubmed_europepmc_fetch\` with these as \`records\` (\`source\`/\`epmcId\`): ${pairList(d.records)}`,
      );
    }

    for (const r of result.records) {
      // Escaping is render-time only — the structuredContent values above stay
      // plain text; only these interpolations are neutralized. (#102) The
      // heading is one inline run; the lines under it share one paragraph,
      // where a lone delimiter in one value pairs with one in another. (#261)
      lines.push(`\n### ${escapeMarkdownInline(r.title ?? r.epmcId)}`);
      lines.push(...epmcRecordLines(r));
      // Plain text with no structure of its own, escaped as prose throughout,
      // line starts included. (#255)
      if (r.abstract) lines.push(`\n#### Abstract\n${escapeMarkdownBlock(r.abstract, 'plain')}`);
    }

    return [{ type: 'text', text: lines.join('\n') }];
  },
});

/**
 * Record addresses as the notices and `content[]` quote them: each
 * `SOURCE/epmcId` its own code span, so an id reads back exactly as written,
 * raw and rendered. The ids are the caller's, or Europe PMC's on a deferred
 * record. (#255, #263)
 */
function pairList(pairs: readonly { epmcId: string; source: string }[]): string {
  return pairs.map((p) => markdownCodeSpan(`${p.source}/${p.epmcId}`)).join(', ');
}
