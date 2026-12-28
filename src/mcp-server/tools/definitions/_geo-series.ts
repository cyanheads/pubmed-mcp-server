/**
 * @fileoverview The `geoSeries` field of `pubmed_fetch_articles`: its schema, the lookup
 * that fills it once the articles are in hand, the notice owed when that lookup does not
 * answer in full, and the `content[]` lines it renders as. (#384)
 * @module src/mcp-server/tools/definitions/_geo-series
 */

import { type Context, z } from '@cyanheads/mcp-ts-core';
import { McpError } from '@cyanheads/mcp-ts-core/errors';
import { type CallDeadline, shareDeadline } from '@/services/call-deadline.js';
import { getNcbiService } from '@/services/ncbi/ncbi-service.js';
import { GEO_SERIES_MAX, type ParsedGeoSeries } from '@/services/ncbi/parsing/geo-series.js';
import { retryableFailure } from './_retryable-failure.js';
import { escapeMarkdownInParagraph, markdownCodeSpan } from './_text.js';

/** {@link GEO_SERIES_MAX} as the descriptions and notices write it. */
const SERIES_LIMIT = GEO_SERIES_MAX.toLocaleString('en-US');

export const GeoSeriesSchema = z
  .object({
    accession: z.string().describe('GEO series accession (e.g. "GSE159114")'),
    title: z.string().optional().describe('Title of the series, as its submitter wrote it'),
    types: z
      .array(z.string())
      .optional()
      .describe(
        'Kinds of study in the series, as GEO names them (e.g. ["Expression profiling by high throughput sequencing"]). `Third-party reanalysis` marks a series built on data others deposited. Absent when GEO gives none.',
      ),
    organisms: z
      .array(z.string())
      .optional()
      .describe(
        'Organisms the samples come from (e.g. ["Homo sapiens", "Mus musculus"]). Absent when GEO gives none, as on some reanalyses.',
      ),
    sampleCount: z
      .number()
      .optional()
      .describe(
        'Samples in the series (e.g. 12). Absent when GEO gives no count, as on some reanalyses.',
      ),
  })
  .describe('One series in the NCBI Gene Expression Omnibus (GEO)');

/** `includeGeoSeries`, as the tool advertises it. */
export const INCLUDE_GEO_SERIES_DESCRIPTION = `Include \`geoSeries\`: the GEO series (expression, sequencing, and other functional-genomics datasets) NCBI links to each journal article, most of which \`dataBanks\` does not list. Off by default because it takes one or two more NCBI requests once the articles are fetched. One call describes up to ${SERIES_LIMIT} series across its articles; past that none are listed and \`notice\` gives the count. A lookup that fails costs only this field, and \`notice\` says so.`;

/** `geoSeries`, as the tool advertises it. */
export const GEO_SERIES_DESCRIPTION =
  "GEO series NCBI links to the article, highest accession number first. A link means the GEO record cites the article: usually the article's own deposit, sometimes a reanalysis or a consortium reference. A SuperSeries is listed beside the series it is made of, so sample counts overlap. `[]` means NCBI links none, not that the article has no data. Absent when the lookup did not answer for the article, which `notice` reports and which never means there are none; a list can also be short of a series `notice` names. Read a series at `https://www.ncbi.nlm.nih.gov/geo/query/acc.cgi?acc=<accession>`. Present only when `includeGeoSeries` is set, never on `book-chapter` or `book` records, and counted under `maxResponseCharacters`.";

/** What the lookup gives the call that asked for it. */
export interface GeoSeriesFindings {
  /** The series of each article the lookup answered for; an article missing here is unanswered. */
  byPmid: ReadonlyMap<string, ParsedGeoSeries[]>;
  /** What the caller must know to read `byPmid`, when it is not a full answer. */
  notice?: string;
}

/**
 * The GEO series of the articles in `pmids`, for a call that already has its articles: a
 * lookup that fails gives a notice and no lists, never an error. It runs on half the
 * time the call has left, both requests together, so it cannot carry the call past its
 * deadline. A caller cancellation, or a failure that is no upstream one, still rejects.
 *
 * While NCBI leaves a linked series undescribed, which article it belongs to is unknown.
 * An article with no described series is then left unanswered rather than given `[]`, and
 * the notice says a list that is there can be short.
 */
export async function findGeoSeries(
  pmids: readonly string[],
  ctx: Pick<Context, 'log' | 'signal'>,
  deadline: CallDeadline,
): Promise<GeoSeriesFindings> {
  const one = pmids.length === 1;
  const articles = one ? 'this article' : `these ${pmids.length} articles`;
  try {
    const lookup = await getNcbiService().geoSeries(pmids, {
      signal: ctx.signal,
      deadline: shareDeadline(deadline),
    });
    if (lookup.status === 'over-limit') {
      const count = lookup.seriesCount.toLocaleString('en-US');
      return {
        byPmid: new Map(),
        notice: `NCBI links ${count} GEO series to ${articles}${one ? '' : ' together'}, more than the ${SERIES_LIMIT} one call describes, so \`geoSeries\` is missing.${one ? '' : ' Ask for fewer articles at a time.'}`,
      };
    }
    const { byPmid, undescribed } = lookup;
    if (undescribed.length === 0) return { byPmid };
    const listed = new Map([...byPmid].filter(([, series]) => series.length > 0));
    const it = undescribed.length === 1 ? 'it' : 'them';
    const effect = one
      ? `\`geoSeries\` is ${listed.size > 0 ? `short of ${it}` : 'missing'}`
      : `which article has ${it} is unknown: any \`geoSeries\` list here can be short of ${it}, and an article without \`geoSeries\` can have ${it}`;
    return {
      byPmid: listed,
      notice: `NCBI links ${undescribed.join(', ')} to ${articles} but gave no usable summary of ${it}, so ${effect}.`,
    };
  } catch (error: unknown) {
    if (ctx.signal.aborted || !(error instanceof McpError)) throw error;
    const reason = error.data?.reason;
    ctx.log.warning('GEO series lookup failed; returning the articles without it', {
      articles: pmids.length,
      code: error.code,
      reason,
    });
    return {
      byPmid: new Map(),
      notice: `NCBI did not return the GEO series for ${articles}${typeof reason === 'string' ? ` (${markdownCodeSpan(reason)})` : ''}, so \`geoSeries\` is missing; that does not mean there are none.${retryableFailure(error) ? ' Call again to get them.' : ''}`,
    };
  }
}

/** The `content[]` lines for one article's series: every series on a line of its own, with every field. */
export function geoSeriesLines(series: readonly z.infer<typeof GeoSeriesSchema>[]): string[] {
  if (series.length === 0) return ['\n**GEO Series:** none linked by NCBI'];
  return [
    `\n#### GEO Series (${series.length})`,
    ...series.map((s) => {
      const parts = [s.accession];
      if (s.title) parts.push(escapeMarkdownInParagraph(s.title));
      if (s.types) parts.push(`Types: ${escapeMarkdownInParagraph(s.types.join('; '))}`);
      if (s.organisms) {
        parts.push(`Organisms: ${escapeMarkdownInParagraph(s.organisms.join('; '))}`);
      }
      if (s.sampleCount !== undefined) parts.push(`Samples: ${s.sampleCount}`);
      return `- ${parts.join(' — ')}`;
    }),
  ];
}
