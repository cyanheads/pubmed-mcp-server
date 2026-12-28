/**
 * @fileoverview Article ID conversion tool. Converts between DOI, PMID, and PMCID
 * using the NCBI PMC ID Converter API for deterministic, batch-friendly resolution.
 * Every submitted element gets its own record, in submission order, with the
 * caller's own spelling as `requestedId`; a zero-padded PMID or PMC ID is
 * converted as the ID it spells.
 * @module src/mcp-server/tools/definitions/convert-ids.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { startCallDeadline } from '@/services/call-deadline.js';
import { normalizeDoi } from '@/services/doi.js';
import { NCBI_ID_INPUT_ERRORS, NCBI_SERVICE_ERRORS } from '@/services/error-contracts.js';
import { getNcbiService } from '@/services/ncbi/ncbi-service.js';
import { NOT_IN_PMC_ERRMSG } from '@/services/ncbi/types.js';
import { conceptMeta, EDAM_ACCESSION, EDAM_ID_MAPPING } from './_concepts.js';
import {
  doiStringSchema,
  normalizePmcid,
  normalizePmid,
  otherIdRejection,
  pmcidStringSchema,
  pmidStringSchema,
} from './_schemas.js';
import { escapeMarkdownTableCell } from './_text.js';

/**
 * What {@link NOT_IN_PMC_ERRMSG} becomes. The PMC ID Converter gives that one wording
 * for any non-PMC ID — even articles that exist in PubMed and have a recoverable DOI —
 * so this points the caller at the recovery path; the original is logged at debug.
 */
const PMC_NOT_FOUND_REWRITE =
  'Not in PMC ID Converter. Article may still exist in PubMed — try pubmed_fetch_articles (PMID → DOI) or pubmed_search_articles.';

/**
 * Per-`idType` element format, checked in the handler rather than the schema:
 * a Zod `.regex()` on `ids` cannot branch on the sibling `idType` field.
 *
 * Every one of these rejects an element carrying a comma, which is what closes
 * #120 — the converter reads a comma as its list delimiter, so a packed element
 * comes back as several records and breaks the one-record-per-submitted-ID
 * contract the counts are computed from.
 */
const ID_ELEMENT_SCHEMAS = {
  doi: doiStringSchema,
  pmcid: pmcidStringSchema,
  pmid: pmidStringSchema,
} as const;

/**
 * Where a PMC ID or DOI submitted as `idType` "pmid" goes instead. One type per
 * call, because a bare-digit PMID left in a "pmcid" batch reads as a PMC ID.
 */
const OTHER_ID_ROUTE =
  'Submit PMC IDs with idType "pmcid" and DOIs with idType "doi", one type per call.';

/** Cap the offending value echoed back so an oversized element can't bloat the error. */
const MAX_ECHOED_ID_LENGTH = 120;

/** A submitted element the converter's answer carries no record for. */
const NO_RECORD_ERRMSG =
  'The PMC ID Converter returned no record for this ID. Article may still exist in PubMed — try pubmed_search_articles.';

/**
 * The form an element is checked and sent in: a PMID's canonical digits (#161),
 * a PMC ID as `PMC<digits>` (#329), the bare DOI a DOI link or `doi:` form
 * names (#299).
 */
function sentForm(id: string, idType: 'pmid' | 'pmcid' | 'doi'): string {
  switch (idType) {
    case 'pmid':
      return normalizePmid(id);
    case 'pmcid':
      return normalizePmcid(id);
    case 'doi':
      return normalizeDoi(id);
  }
}

/**
 * The key an element and the converter's echo of it share, so each element can
 * be matched to its answer: the form it was sent in, a DOI lower-cased — DOIs
 * are case-insensitive, and the converter echoes one casing for DOIs that
 * differ only in case.
 */
function matchKey(id: string, idType: 'pmid' | 'pmcid' | 'doi'): string {
  const sent = sentForm(id, idType);
  return idType === 'doi' ? sent.toLowerCase() : sent;
}

export const convertIdsTool = tool('pubmed_convert_ids', {
  description: `Convert between article identifiers (DOI, PMID, PMCID). Accepts up to 50 IDs of a single type per request. Only resolves articles indexed in PubMed Central — for articles not in PMC, use pubmed_search_articles instead.`,
  annotations: { readOnlyHint: true, openWorldHint: true },
  _meta: conceptMeta([EDAM_ID_MAPPING, EDAM_ACCESSION]),
  sourceUrl:
    'https://github.com/cyanheads/pubmed-mcp-server/blob/main/src/mcp-server/tools/definitions/convert-ids.tool.ts',

  errors: [...NCBI_SERVICE_ERRORS, ...NCBI_ID_INPUT_ERRORS] as const,

  input: z.object({
    ids: z
      .array(z.string().min(1))
      .min(1)
      .max(50)
      .describe(
        'Article identifiers to convert — one identifier per element, all of the same type. Each element is checked against `idType` before the request: `doi` starts with "10." and carries a "/" ("10.1093/nar/gks1195"), or is a DOI link ("https://doi.org/10.1093/nar/gks1195", "http://dx.doi.org/…") or carries the "doi:" scheme ("doi:10.1093/nar/gks1195", a space after the colon allowed), each read as the bare DOI; `pmid` is digits ("23193287"); `pmcid` is digits with an optional "PMC" prefix in any case ("PMC3531190", "pmc3531190" or "3531190"). A PMID or PMC ID is read with leading zeros dropped ("0003531190" is PMC3531190). No element may otherwise contain a comma or whitespace — a packed value like "23193287,37952131" is rejected, so split it across elements.',
      ),
    idType: z
      .enum(['pmcid', 'pmid', 'doi'])
      .describe(
        'The type of IDs being submitted. Required so the API can unambiguously resolve them.',
      ),
  }),

  output: z.object({
    records: z
      .array(
        z
          .object({
            requestedId: z.string().describe('The ID that was submitted'),
            pmid: z
              .string()
              .optional()
              .describe(
                'PubMed ID; absent if the article has none on record. A failed record (`errmsg` present) can carry the submitted PMID here, as sent to the converter with leading zeros dropped — an echo of the input, not a mapping.',
              ),
            pmcid: z
              .string()
              .optional()
              .describe(
                'PubMed Central ID ("PMC" plus digits); absent if the article has no PMC copy. PMC assigns it before an embargoed article is out, and `releaseDate` then says when. A failed record (`errmsg` present) can carry the submitted PMC ID here, as sent to the converter in that form with leading zeros dropped — an echo of the input, not a PMC copy.',
              ),
            releaseDate: z
              .string()
              .optional()
              .describe(
                'The day PMC releases the article, `YYYY-MM-DD`. Present only while the article is embargoed: until then PMC serves no page, full text, or PDF for its `pmcid`.',
              ),
            doi: z
              .string()
              .optional()
              .describe(
                'Digital Object Identifier, cased as the PMC ID Converter reports it; absent if no DOI is on record. DOIs are case-insensitive by spec and no case normalization is applied here, so casing can differ from a Europe PMC-sourced `doi` — compare the two case-insensitively. A failed record (`errmsg` present) can carry the submitted DOI here — an echo of the input, not a mapping.',
              ),
            errmsg: z
              .string()
              .optional()
              .describe(
                'Error message if conversion failed. Presence of `errmsg` is the failure signal; absence means the conversion succeeded.',
              ),
          })
          .describe('Per-ID conversion record'),
      )
      .describe('Conversion results, one per input ID'),
    totalConverted: z.number().describe('Number of IDs successfully converted'),
    totalSubmitted: z.number().describe('Number of IDs submitted'),
  }),

  async handler(input, ctx) {
    const deadline = startCallDeadline();
    ctx.log.info('Executing pubmed_convert_ids', {
      count: input.ids.length,
      idType: input.idType,
    });

    const elementSchema = ID_ELEMENT_SCHEMAS[input.idType];
    for (const id of input.ids) {
      const parsed = elementSchema.safeParse(sentForm(id, input.idType));
      if (parsed.success) continue;
      const shown = id.length > MAX_ECHOED_ID_LENGTH ? `${id.slice(0, MAX_ECHOED_ID_LENGTH)}…` : id;
      const otherId = input.idType === 'pmid' ? otherIdRejection(id, OTHER_ID_ROUTE) : undefined;
      // The contract's recovery asks for the declared idType's format, which for
      // another kind of ID reads as advice to strip it to digits. (#355)
      throw ctx.fail(
        'malformed_id',
        `Invalid ${input.idType} element "${shown}". ${otherId ?? parsed.error.issues[0]?.message}`,
        otherId ? { recovery: { hint: OTHER_ID_ROUTE } } : undefined,
      );
    }

    // The converter parses `0023193287` as PMID 23193287 yet answers "not found
    // in PMC" for it, and so for any zero-padded PMC ID, so a PMID or PMC ID is
    // sent in its canonical form (#161, #329); it rejects a DOI link or `doi:`
    // form outright, so a DOI is sent bare (#299). Each is sent once.
    const ids = [...new Set(input.ids.map((id) => sentForm(id, input.idType)))];
    const raw = await getNcbiService().idConvert(ids, input.idType, {
      signal: ctx.signal,
      deadline,
    });

    const conversions = new Map<
      string,
      { pmid?: string; pmcid?: string; releaseDate?: string; doi?: string; errmsg?: string }
    >();
    for (const r of raw) {
      const requested = r['requested-id'];
      let { errmsg } = r;
      if (errmsg !== undefined && NOT_IN_PMC_ERRMSG.test(errmsg)) {
        ctx.log.debug('Rewriting PMC-not-found errmsg', {
          requestedId: requested,
          original: errmsg,
        });
        errmsg = PMC_NOT_FOUND_REWRITE;
      }
      conversions.set(matchKey(requested, input.idType), {
        ...(r.pmid !== undefined && { pmid: r.pmid }),
        ...(r.pmcid !== undefined && { pmcid: r.pmcid }),
        ...(r.live === false && r['release-date'] && { releaseDate: r['release-date'] }),
        ...(r.doi !== undefined && { doi: r.doi }),
        ...(errmsg !== undefined && { errmsg }),
      });
    }

    // Elements that name one identifier share one answer, which echoes the form
    // it was sent in — or another element's DOI casing — so each element is
    // matched to its answer by that key and reported under its own spelling.
    // (#165)
    const records = input.ids.map((requestedId) => ({
      requestedId,
      ...(conversions.get(matchKey(requestedId, input.idType)) ?? { errmsg: NO_RECORD_ERRMSG }),
    }));

    const totalConverted = records.filter((r) => !r.errmsg).length;
    ctx.log.info('pubmed_convert_ids completed', {
      totalConverted,
      totalSubmitted: input.ids.length,
    });

    return { records, totalConverted, totalSubmitted: input.ids.length };
  },

  format: (result) => {
    // Few articles are embargoed, so the column is there only when one is.
    const hasReleaseDates = result.records.some((r) => r.releaseDate);
    const lines = [
      `## ID Conversion Results`,
      `**Converted:** ${result.totalConverted}/${result.totalSubmitted}`,
      '',
      `| Requested ID | PMID | PMCID |${hasReleaseDates ? ' PMC release date |' : ''} DOI | Error |`,
      `|:---|:---|:---|${hasReleaseDates ? ':---|' : ''}:---|:---|`,
    ];
    // The caller's spelling, the DOI and NCBI's error text are free text: a `|`
    // in one would end its cell and shift the rest of the row. (#255)
    const cell = (value: string | undefined) => (value ? escapeMarkdownTableCell(value) : '-');
    for (const r of result.records) {
      const releaseDate = hasReleaseDates ? ` ${cell(r.releaseDate)} |` : '';
      lines.push(
        `| ${cell(r.requestedId)} | ${r.pmid ?? '-'} | ${r.pmcid ?? '-'} |${releaseDate} ${cell(r.doi)} | ${cell(r.errmsg)} |`,
      );
    }
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
