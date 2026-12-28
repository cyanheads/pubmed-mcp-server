/**
 * @fileoverview The tiers behind PMC in `pubmed_fetch_fulltext`: the Europe PMC stage, the Unpaywall resolver, and how their outcomes become a miss reason.
 * @module src/mcp-server/tools/definitions/_fulltext-tiers
 */

import type { Context, z } from '@cyanheads/mcp-ts-core';
import { McpError } from '@cyanheads/mcp-ts-core/errors';
import { pdfParser } from '@cyanheads/mcp-ts-core/utils';
import { type CallDeadline, isSpent } from '@/services/call-deadline.js';
import type { EuropePmcService } from '@/services/europe-pmc/europe-pmc-service.js';
import {
  type EuropePmcSearchHit,
  epmcBookId,
  epmcBookshelfUrl,
  epmcFullTextId,
} from '@/services/europe-pmc/types.js';
import { getNcbiService } from '@/services/ncbi/ncbi-service.js';
import { parseArticleSet } from '@/services/ncbi/parsing/article-parser.js';
import {
  type ParsedBookChapter,
  parseBookChapter,
} from '@/services/ncbi/parsing/book-chapter-parser.js';
import { parsePmcArticle } from '@/services/ncbi/parsing/pmc-article-parser.js';
import { europePmcTitleText, toDisplayText } from '@/services/ncbi/parsing/text-helpers.js';
import type { ParsedPmcArticle, XmlPubmedArticleSet } from '@/services/ncbi/types.js';
import { extractHtml } from '@/services/unpaywall/html-extraction.js';
import type {
  UnpaywallContent,
  UnpaywallLocation,
  UnpaywallResolution,
} from '@/services/unpaywall/types.js';
import type { UnpaywallService } from '@/services/unpaywall/unpaywall-service.js';
import { applyContentBudget, applyPmcBudget, type BudgetOptions } from './_fulltext-budget.js';
import {
  type ArticleSectionFilterMiss,
  applyPmcFilters,
  isBodylessArticle,
  type PmcFilterOptions,
  type SectionFilterMiss,
} from './_fulltext-filter.js';
import type { CallerId } from './_fulltext-identifiers.js';
import { articleDisplayId } from './_fulltext-names.js';
import type { OlderChapterText, PartialBook } from './_fulltext-notices.js';
import type {
  PmcArticleSchema,
  SectionCapArticleSchema,
  TierOutcomeSchema,
  TriedTierSchema,
  TruncatedArticleSchema,
  UnavailableReasonSchema,
  UnpaywallArticleSchema,
} from './_fulltext-schemas.js';
import { normalizePmcid } from './_schemas.js';

/**
 * What a Europe PMC search hit tells the Unpaywall stage about a candidate it
 * did not serve: the record's DOI and its display title, captured whatever the
 * fetch outcome was. The title is the article's fallback when Unpaywall's own
 * record carries none. (#88, #144)
 */
type EpmcHitCarry = { doi?: string; title?: string };

/**
 * An id the chain is still resolving after PMC, under its chain key: a
 * `PMC<digits>` PMC ID, a canonical PMID, or a DOI as first submitted. `idType`
 * is the field of the id that owns the record — it decides how Europe PMC is
 * searched and which identifier an Unpaywall article is stamped with. `doi` is
 * a `dois` entry's own, one the routing learned for the record, or one a later
 * tier found (the Europe PMC hit, else the PMC ID Converter for a PMC ID or
 * PubMed metadata for a PMID); Unpaywall needs one. (#88, #192)
 */
export type FallbackCandidate = CallerId & EpmcHitCarry;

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
  /** Filled with the version ID each returned article's XML names, for the file lookup. (#381) */
  versionIds: Map<z.infer<typeof PmcArticleSchema>, string>;
}

/** Per-candidate EPMC outcome the handler folds into each id's `triedTiers` chain. */
type EpmcCandidateOutcome =
  | { kind: 'hit' }
  | { kind: 'miss' }
  | { kind: 'no-fulltext'; detail?: string }
  /** `book` is set on a Bookshelf record Europe PMC holds only a part of, none of it the text. */
  | { kind: 'no-body'; detail: string; book?: PartialBook }
  | { kind: 'service-error'; detail: string };

export interface EpmcStageOutput {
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
  /** Bookshelf chapters whose text is over a year older than Europe PMC's record of them. (#382) */
  olderTexts: OlderChapterText[];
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
 * own id; each record the searches reach is then fetched as fullTextXML (bookXML
 * for an NCBI Bookshelf record) once, for the first candidate in field order that
 * reached it, and any later one joins that candidate's chain. Hits become `source: 'pmc'` articles with
 * `viaSource: 'europepmc'`; misses flow through to the Unpaywall stage
 * unchanged.
 *
 * Searches and fetches run in parallel — the EPMC request queue caps
 * concurrency so this stays polite without serializing. Errors are caught and
 * logged inside the helpers; a transient EPMC failure must not block the
 * downstream Unpaywall fallback.
 */
export async function runEpmcStage(
  epmc: EuropePmcService,
  args: EpmcStageInput,
): Promise<EpmcStageOutput> {
  /** The DOI and title the hit carried sit on the run itself, set on non-hit outcomes too. */
  type CandidateRun = EpmcHitCarry & {
    c: FallbackCandidate;
    outcome: EpmcCandidateOutcome;
    article?: z.infer<typeof PmcArticleSchema>;
    /** Set when a Bookshelf chapter's text is over a year older than its record. (#382) */
    olderText?: OlderChapterText;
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
    if (fetched.kind !== 'article') return { c, ...hit, outcome: fetched };
    return {
      c,
      ...hit,
      outcome: { kind: 'hit' },
      article: fetched.article,
      omittedSections: fetched.omittedSections,
      ...(fetched.olderText && { olderText: fetched.olderText }),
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
    olderTexts: runs.flatMap((run) => run.olderText ?? []),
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
      olderText?: OlderChapterText;
      sectionFilterMiss?: SectionFilterMiss;
      omittedSections: number;
      truncation?: z.infer<typeof TruncatedArticleSchema>;
      sectionCap?: z.infer<typeof SectionCapArticleSchema>;
    }
  | Extract<EpmcCandidateOutcome, { kind: 'no-body' | 'no-fulltext' }>
  | { kind: 'error'; detail: string };

/** A hit's parsed full text, or why Europe PMC has none to give. */
type EpmcFullText =
  | { kind: 'parsed'; article: ParsedPmcArticle; chapter?: ParsedBookChapter }
  | Extract<EpmcFetchResult, { kind: 'no-body' | 'no-fulltext' }>;

/** Fetch and parse a hit's `fullTextXML` under the id `epmcFullTextId` returned. */
async function readFullTextXml(
  epmc: EuropePmcService,
  fullTextId: string,
  hit: EuropePmcSearchHit,
  args: EpmcStageInput,
): Promise<EpmcFullText> {
  const result = await epmc.fullTextXml(fullTextId, hit.source, args.ctx.signal, args.deadline);
  if (result.kind === 'not-available') {
    return { kind: 'no-fulltext', detail: 'EPMC fullTextXML not available for this record' };
  }

  const articleNode = epmc.parseFullTextXml(result.xml);
  if (!articleNode) {
    return { kind: 'no-fulltext', detail: 'EPMC fullTextXML payload had no <article> element' };
  }

  const article = parsePmcArticle(articleNode);
  if (isBodylessArticle(article)) {
    return {
      kind: 'no-body',
      detail: 'EPMC fullTextXML carried front matter and abstract only, with no body sections',
    };
  }
  return { kind: 'parsed', article };
}

/**
 * The Bookshelf book that holds NIHR Health Technology Assessment reports of 2003 to 2010 as
 * their executive summaries. The record is the report's, so its summary is not its text; a
 * record of a summary published as such has a book title of another form. (#382)
 */
const SUMMARIES_BOOK_TITLE = /\bExecutive Summaries$/;

/**
 * Fetch and parse an NCBI Bookshelf hit's `bookXML` under the id `epmcBookId`
 * returned. A record PubMed keeps for a whole book comes back as its title pages
 * and table of contents, and some reports as their executive summary, neither of
 * which is the text; and Europe PMC marks some records open access it holds
 * nothing for. (#382)
 */
async function readBookXml(
  epmc: EuropePmcService,
  bookId: string,
  hit: EuropePmcSearchHit,
  args: EpmcStageInput,
): Promise<EpmcFullText> {
  const page = epmcBookshelfUrl(hit);
  const result = await epmc.bookXml(bookId, hit.source, args.ctx.signal, args.deadline);
  const root = result.kind === 'found' ? epmc.parseBookXml(result.xml) : undefined;
  if (!root) {
    return {
      kind: 'no-fulltext',
      detail: withBookshelfPage(
        'EPMC marks this NCBI Bookshelf record open access but holds no text for it.',
        page,
      ),
    };
  }

  const ids = { ...(hit.pmid && { pmid: hit.pmid }), ...(page && { url: page }) };
  const chapter = parseBookChapter(root);
  if (!chapter) {
    return {
      kind: 'no-body',
      detail: withBookshelfPage(
        'EPMC holds only the title pages and table of contents of this NCBI Bookshelf book.',
        page,
      ),
      book: { held: 'contents', ...ids },
    };
  }
  if (SUMMARIES_BOOK_TITLE.test(chapter.book.title ?? '')) {
    return {
      kind: 'no-body',
      detail: withBookshelfPage(
        'EPMC holds only the executive summary of this NCBI Bookshelf report.',
        page,
        'summary',
      ),
      book: { held: 'summary', ...ids },
    };
  }
  if (isBodylessArticle(chapter.article)) {
    return {
      kind: 'no-body',
      detail: withBookshelfPage('EPMC holds no body text for this NCBI Bookshelf chapter.', page),
    };
  }
  return { kind: 'parsed', article: chapter.article, chapter };
}

/** `detail` with the page an NCBI Bookshelf record can be read at, when the hit names one. (#382) */
function withBookshelfPage(
  detail: string,
  page: string | undefined,
  held: 'text' | 'summary' = 'text',
): string {
  if (!page) return detail;
  return `${detail}${/[.!?]$/.test(detail) ? '' : '.'} Read the ${held} at ${page}`;
}

/**
 * Whether a chapter's text is dated more than a year before the date Europe PMC
 * gives its record. A date stated to the month or year counts as its last day, so
 * only an established gap counts. Both are ISO, which orders them as strings. (#382)
 */
function isOverAYearOlder(textDate: string, recordDate: string): boolean {
  const lastDay = `${textDate}${'-12-31'.slice(textDate.length - 4)}`;
  return `${Number(lastDay.slice(0, 4)) + 1}${lastDay.slice(4)}` < recordDate;
}

/**
 * Fetch and parse the full text of an EPMC hit: an NCBI Bookshelf record's
 * `bookXML` (see `epmcBookId`), any other's `fullTextXML`. Returns a
 * discriminated outcome so the chain can record `no-fulltext` (record exists but
 * EPMC publishes no XML) separately from `service-error` (transient failure). A
 * hit outside Europe PMC's open-access subset, or one listing no full-text id,
 * short-circuits to `no-fulltext` with no request (see `epmcFullTextId`). An
 * open-access preprint is requested under its own accession and comes back with
 * no `pmcId`. (#267, #382)
 */
async function fetchEpmcArticle(
  epmc: EuropePmcService,
  hit: EuropePmcSearchHit,
  args: EpmcStageInput,
  contextPmid?: string,
): Promise<EpmcFetchResult> {
  const fullTextId = epmcFullTextId(hit);
  const bookId = epmcBookId(hit);
  const bookshelfUrl = epmcBookshelfUrl(hit);
  const read = bookId
    ? () => readBookXml(epmc, bookId, hit, args)
    : fullTextId && (() => readFullTextXml(epmc, fullTextId, hit, args));
  if (!read) {
    if (hit.hasBook === 'Y') {
      return {
        kind: 'no-fulltext',
        detail: withBookshelfPage(
          'EPMC does not mark this NCBI Bookshelf record open access, so it serves no text for it.',
          bookshelfUrl,
        ),
      };
    }
    return {
      kind: 'no-fulltext',
      detail:
        hit.isOpenAccess === 'Y'
          ? 'EPMC lists no full-text id for this open-access record'
          : 'EPMC does not mark this record open access; fullTextXML covers its open-access subset only',
    };
  }

  try {
    const fullText = await read();
    if (fullText.kind !== 'parsed') return fullText;
    const { chapter } = fullText;
    const { pmcVersionId, ...parsedArticle } = fullText.article;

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
      ...(chapter && {
        book: {
          ...chapter.book,
          ...(hit.bookid && { accession: hit.bookid }),
          ...(bookshelfUrl && { url: bookshelfUrl }),
        },
      }),
    };
    if (pmcVersionId) args.versionIds.set(article, pmcVersionId);

    const textDate = chapter?.textDate;
    const recordDate = hit.firstPublicationDate;
    return {
      kind: 'article',
      ...(filterMiss && { sectionFilterMiss: filterMiss }),
      ...(textDate &&
        recordDate &&
        isOverAYearOlder(textDate, recordDate) && {
          olderText: {
            id: articleDisplayId(article),
            textDate,
            recordDate,
            ...(bookshelfUrl && { url: bookshelfUrl }),
          },
        }),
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
    args.ctx.log.warning('Europe PMC full text failed; chain continues with next layer', {
      epmcId: hit.id,
      source: hit.source,
      error: detail,
    });
    return { kind: 'error', detail: bookId ? withBookshelfPage(detail, bookshelfUrl) : detail };
  }
}

/**
 * Batch-fetch DOIs from PubMed metadata for PMIDs that lack one after the PMC
 * ID Converter roundtrip. The Converter only returns DOIs for articles already
 * in PMC, so non-PMC PMIDs arrive here with `doi: undefined` — yet the DOI is
 * present in PubMed's own record (ELocationID / ArticleIdList) and is required
 * to query Unpaywall. NCBI Bookshelf records, which PubMed keeps under an element
 * of their own, are read too: a chapter's own DOI, never its book's. One eFetch
 * call covers the whole batch.
 */
export async function fetchPubmedDois(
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

  for (const { pmid, doi } of parseArticleSet(xmlData?.PubmedArticleSet)) {
    if (pmid && doi) out.set(pmid, doi);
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
export async function resolveUnpaywall(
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
export function outOfTime(
  tier: z.infer<typeof TriedTierSchema>['tier'],
): z.infer<typeof TriedTierSchema> {
  return { tier, outcome: 'not-attempted', detail: NO_TIME_LEFT };
}

/**
 * Whether the tool call's deadline leaves time to start the next step. Once it is
 * spent, a caller who has cancelled ends the call with their own reason, never with
 * a step skipped for time. (#310)
 */
export function hasTimeLeft(deadline: CallDeadline, signal: AbortSignal): boolean {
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
export function tierFailureDetail(error: unknown, step?: string): string {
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
export function epmcTierFromOutcome(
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
export function unpaywallReasonToTierOutcome(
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
export function reasonFromChain(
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
    // Nor does it settle an id Europe PMC failed to answer for: the text may be
    // there on a retry, as it is for most NCBI Bookshelf chapters, few of which
    // have a DOI. Kept to that tier: a failed ID Converter lookup is no failed
    // read of the text. (#382)
    if (lastContentSignal?.tier === 'europepmc' && lastContentSignal.outcome === 'service-error') {
      return 'service-error';
    }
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
