/**
 * @fileoverview End-to-end coverage for how `pubmed_fetch_fulltext` routes
 * identifiers through its tier chain and titles what the Unpaywall tier serves,
 * run through the real handler, the real NcbiService, EuropePmcService and
 * UnpaywallService, and the real HTML and PDF extractors behind a stubbed global
 * fetch.
 *
 * The stub answers the way the live upstreams do: the PMC ID Converter echoes
 * one casing — the spelling submitted last — for DOIs that differ only in case,
 * PMC EFetch reads each id as the number it spells, returns one article per
 * distinct one, and rejects an all-zero list as empty, Europe PMC answers a
 * `DOI:"…"` / `PMCID:…` / `EXT_ID:… AND SRC:MED` search with its record, and
 * Unpaywall returns a DOI object carrying `title`, `journal_name` and `year`
 * beside its OA locations. The Unpaywall records are built from the documented
 * DOI-object shape (every bibliographic field nullable) and the values the
 * medRxiv preprint 10.64898/2026.08.13.26360411 is reported to carry, not
 * captured from a live response.
 *
 * Covers DOI matching and dispatch (#166), per-PMCID dispatch on the `pmcids`
 * branch with zero-padded PMC IDs run in canonical form (#170), the title / journal / year an Unpaywall-served article carries and
 * the order its title sources are consulted in (#144), tier failures
 * staying on the chain rather than reaching the caller as an error (#168), an
 * address Unpaywall refuses reported as the operator's setting (#350),
 * the Europe PMC tier's parallel fan-out staying within four requests in flight
 * (#163), `pmcids`, `pmids`, and `dois` in one call, each tier working a
 * record once for every id that reaches it (#192), articles returned, cut,
 * and deferred in routing order whatever order PMC EFetch answers in (#235),
 * and the whole chain settling inside one call deadline against hung upstreams
 * (#310).
 * @module tests/mcp-server/tools/definitions/fetch-fulltext-routing.test
 */

import {
  createMockContext,
  getEnrichment,
  type MockContextLogger,
  runToolContract,
} from '@cyanheads/mcp-ts-core/testing';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { textBlocks } from '../../../_helpers.js';
import { stubPmcFileLookup } from '../../../services/pmc-files/_lookup-stub.js';
import { stubDns } from '../../../services/unpaywall/_dns-stub.js';

vi.mock('@cyanheads/mcp-ts-core/utils', async () => {
  const actual = await vi.importActual<typeof import('@cyanheads/mcp-ts-core/utils')>(
    '@cyanheads/mcp-ts-core/utils',
  );
  return {
    ...actual,
    logger: { debug: vi.fn(), info: vi.fn(), notice: vi.fn(), warning: vi.fn(), error: vi.fn() },
    requestContextService: { createRequestContext: vi.fn(() => ({ requestId: 'test' })) },
  };
});

// Before the tool modules load: the fulltext tool and every service read the
// server config once, at import or init time.
vi.stubEnv('NCBI_API_KEY', '');
vi.stubEnv('NCBI_REQUEST_DELAY_MS', '50');
vi.stubEnv('EUROPEPMC_ENABLED', 'true');
vi.stubEnv('EUROPEPMC_REQUEST_DELAY_MS', '50');
vi.stubEnv('EUROPEPMC_MAX_RETRIES', '0');
vi.stubEnv('UNPAYWALL_EMAIL', 'oa@example.com');

const { initNcbiService } = await import('@/services/ncbi/ncbi-service.js');
const { initEuropePmcService } = await import('@/services/europe-pmc/europe-pmc-service.js');
const { initUnpaywallService } = await import('@/services/unpaywall/unpaywall-service.js');
const { fetchFulltextTool } = await import('@/mcp-server/tools/definitions/fetch-fulltext.tool.js');

stubPmcFileLookup();

// ─── Fixtures ────────────────────────────────────────────────────────────────

/** A PMC article, from the live converter's answer for 10.1093/nar/gks1195. */
const GENBANK = { pmid: 23193287, pmcid: 'PMC3531190', doi: '10.1093/nar/gks1195' };
/** A second, unrelated PMC article. */
const SECOND = { pmid: 30000001, pmcid: 'PMC7000001', doi: '10.1000/second' };

/** The medRxiv preprint the #144 report reproduces with: no PMC copy, no EPMC fullTextXML. */
const PREPRINT_DOI = '10.64898/2026.08.13.26360411';
const PREPRINT_TITLE =
  'Global genomics in over 4 million individuals prioritizes therapeutic targets for heart failure and its subtypes';
const PREPRINT_PDF_URL = `https://www.medrxiv.org/content/${PREPRINT_DOI}v1.full.pdf`;
const PREPRINT_LANDING_URL = `https://www.medrxiv.org/content/${PREPRINT_DOI}v1`;

/** Converter answers keyed by the lower-cased identifier; `null` models a dropped record. */
type ConverterEntry = { pmid?: number; pmcid?: string; doi?: string } | null;

interface EpmcHit {
  doi?: string;
  fullTextIdList?: { fullTextId: string[] };
  id: string;
  isOpenAccess?: 'Y' | 'N';
  pmcid?: string;
  pmid?: string;
  source: string;
  title?: string;
}

/**
 * What a Europe PMC hit carries when Europe PMC serves `fullTextXML` for it:
 * open access, with the id the XML is requested under. A hit without it is
 * never requested. (#267)
 */
function openAccess(fullTextId: string): Pick<EpmcHit, 'fullTextIdList' | 'isOpenAccess'> {
  return { isOpenAccess: 'Y', fullTextIdList: { fullTextId: [fullTextId] } };
}

type OaContent = { kind: 'pdf'; body: Uint8Array } | { kind: 'html'; body: string };

const converter = new Map<string, ConverterEntry>();
/**
 * `requested-id` spellings the converter echoes in place of the one sent, keyed
 * by the lower-cased DOI. The live converter answers a request carrying several
 * casings of one DOI with the last one for every record, so a record's echo is
 * not always the casing sent for it.
 */
const converterEchoes = new Map<string, string>();
const pmcJats = new Map<string, string>();
const epmcHits = new Map<string, EpmcHit>();
const epmcFullText = new Map<string, string>();
const unpaywallRecords = new Map<string, Record<string, unknown>>();
const oaContent = new Map<string, OaContent>();
/** PubMed records by PMID, each with the DOI its citation carries, if any. */
const pubmedRecords = new Map<string, { doi?: string }>();
/** Upstream endpoints the stub answers with a 503, keyed by a URL prefix. */
const failing = new Set<string>();

function jats(pmcid: string, title: string, doi?: string): string {
  return `<article article-type="research-article"><front><article-meta>
<article-id pub-id-type="pmcid">${pmcid}</article-id>${doi ? `<article-id pub-id-type="doi">${doi}</article-id>` : ''}
<title-group><article-title>${title}</article-title></title-group>
</article-meta></front><body><sec><title>Introduction</title><p>Body text of ${pmcid}.</p></sec></body></article>`;
}

/** A one-page PDF whose text layer holds `lines`, with an exact xref table. */
function buildPdf(lines: string[]): Uint8Array {
  const stream = `BT /F1 12 Tf 72 720 Td 14 TL ${lines.map((l) => `(${l}) Tj T*`).join(' ')} ET`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let out = '%PDF-1.4\n';
  const offsets: number[] = [];
  objects.forEach((body, i) => {
    offsets.push(out.length);
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  out += offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('');
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new TextEncoder().encode(out);
}

/** An HTML landing page whose `<title>` Defuddle reports as the page title. */
function landingPage(pageTitle: string): string {
  return `<html><head><title>${pageTitle}</title></head><body><article><h1>${pageTitle}</h1><p>${'Heart failure genomics body text. '.repeat(30)}</p></article></body></html>`;
}

/**
 * An Unpaywall DOI object for the preprint. Every bibliographic field defaults
 * to `null`, the documented value when Unpaywall has none; tests set the ones
 * they exercise.
 */
function preprintRecord(fields: Record<string, unknown> = {}, pdf = true): Record<string, unknown> {
  const location = {
    url: PREPRINT_LANDING_URL,
    url_for_pdf: pdf ? PREPRINT_PDF_URL : null,
    host_type: 'repository',
    license: 'cc-by',
    version: 'acceptedVersion',
  };
  return {
    doi: PREPRINT_DOI,
    is_oa: true,
    oa_status: 'green',
    genre: 'posted-content',
    publisher: 'openRxiv',
    title: null,
    journal_name: null,
    year: null,
    best_oa_location: location,
    oa_locations: [location],
    ...fields,
  };
}

/** Serve the preprint as a converter miss, an EPMC `PPR` record, and an Unpaywall OA copy. */
function servePreprint(opts: {
  record?: Record<string, unknown>;
  epmcTitle?: string;
  content?: 'pdf' | 'html';
  pageTitle?: string;
}) {
  converter.set(PREPRINT_DOI, { doi: PREPRINT_DOI });
  epmcHits.set(`DOI:"${PREPRINT_DOI}"`, {
    id: 'PPR1299678',
    source: 'PPR',
    doi: PREPRINT_DOI,
    ...(opts.epmcTitle !== undefined && { title: opts.epmcTitle }),
  });
  const html = opts.content === 'html';
  unpaywallRecords.set(PREPRINT_DOI, opts.record ?? preprintRecord({}, !html));
  if (html) {
    oaContent.set(PREPRINT_LANDING_URL, {
      kind: 'html',
      body: landingPage(opts.pageTitle ?? 'medRxiv landing page'),
    });
  } else {
    oaContent.set(PREPRINT_PDF_URL, {
      kind: 'pdf',
      body: buildPdf([PREPRINT_TITLE, 'Heart failure is a leading cause of hospitalization.']),
    });
  }
}

// ─── Upstream stub ───────────────────────────────────────────────────────────

type IdType = 'pmid' | 'pmcid' | 'doi';

function idConvert(url: URL): Response {
  const idType = url.searchParams.get('idtype') as IdType;
  const ids = (url.searchParams.get('ids') ?? '').split(',');
  /** The live converter answers DOIs that differ only in case with the last spelling sent. */
  const echoOf = (id: string) =>
    idType === 'doi'
      ? (converterEchoes.get(id.toLowerCase()) ??
        ids.findLast((other) => other.toLowerCase() === id.toLowerCase()) ??
        id)
      : idType === 'pmcid'
        ? id.toUpperCase()
        : id;
  const records = [...new Set(ids.map(echoOf))].flatMap((echo): Record<string, unknown>[] => {
    const entry = converter.get(echo.toLowerCase());
    if (entry === null) return [];
    if (entry?.pmcid) return [{ ...entry, 'requested-id': echo }];
    return [
      {
        ...(entry ?? {}),
        ...(idType === 'pmid' ? { pmid: asUid(echo) } : { [idType]: echo }),
        'requested-id': echo,
        status: 'error',
        errmsg: 'Identifier not found in PMC',
      },
    ];
  });
  // The live converter writes `pmid` as a JSON number carrying every digit of
  // the PMID, past 2^53 too: the stub holds it as digits and unquotes them.
  return new Response(
    JSON.stringify({ status: 'ok', records }).replace(/"pmid":"(\d+)"/g, '"pmid":$1'),
  );
}

const EMPTY_ID_LIST =
  '<?xml version="1.0" encoding="UTF-8" ?>\n<!DOCTYPE eEfetchResult PUBLIC "-//NLM//DTD efetch 20131226//EN" "https://eutils.ncbi.nlm.nih.gov/eutils/dtd/20131226/efetch.dtd">\n<eFetchResult>\n\t<ERROR>ID list is empty! Possibly it has no correct IDs.</ERROR>\n</eFetchResult>\n';

/** NCBI's reading of an ID: the decimal number its digits spell. */
const asUid = (id: string) => BigInt(id).toString();

/**
 * Whether PMC EFetch answers in the reverse of the order it was asked. The live
 * service's record order is neither request order nor stable from one call to
 * the next, so a test can serve either and expect the same response. (#235)
 */
let pmcAnswersReversed = false;

/**
 * PMC EFetch reads each ID as the number it spells, so `03531190` is PMC3531190,
 * answers a repeated UID once, and rejects a list with no UID in it with the
 * `ID list is empty!` envelope.
 */
function pmcEfetch(url: URL): Response {
  const uids = [...new Set((url.searchParams.get('id') ?? '').split(',').map(asUid))];
  if (uids.every((uid) => uid === '0')) return new Response(EMPTY_ID_LIST, { status: 400 });
  if (pmcAnswersReversed) uids.reverse();
  const articles = uids.map((uid) => pmcJats.get(uid) ?? '').join('');
  return new Response(`<?xml version="1.0"?><pmc-articleset>${articles}</pmc-articleset>`);
}

/**
 * PubMed EFetch: a `PubmedArticle` per PMID {@link pubmedRecords} holds, its DOI
 * in a valid DOI `ELocationID`; an unknown PMID is left out, as NCBI leaves it.
 */
function pubmedEfetch(url: URL): Response {
  const articles = (url.searchParams.get('id') ?? '').split(',').flatMap((pmid) => {
    const record = pubmedRecords.get(pmid);
    if (record === undefined) return [];
    const doi = record.doi
      ? `<ELocationID EIdType="doi" ValidYN="Y">${record.doi}</ELocationID>`
      : '';
    return [
      `<PubmedArticle><MedlineCitation><PMID Version="1">${pmid}</PMID><Article><ArticleTitle>PubMed record ${pmid}</ArticleTitle>${doi}</Article></MedlineCitation></PubmedArticle>`,
    ];
  });
  return new Response(
    `<?xml version="1.0"?><PubmedArticleSet>${articles.join('')}</PubmedArticleSet>`,
  );
}

function epmcSearch(url: URL): Response {
  const hit = epmcHits.get(url.searchParams.get('query') ?? '');
  return Response.json({
    version: '6.9',
    hitCount: hit ? 1 : 0,
    request: { queryString: url.searchParams.get('query') },
    resultList: { result: hit ? [hit] : [] },
  });
}

function upstream(url: URL): Response {
  for (const prefix of failing) {
    if (url.href.startsWith(prefix)) return new Response('upstream down', { status: 503 });
  }
  if (url.pathname.includes('/idconv/')) return idConvert(url);
  if (url.pathname.endsWith('/efetch.fcgi') && url.searchParams.get('db') === 'pmc') {
    return pmcEfetch(url);
  }
  if (url.pathname.endsWith('/efetch.fcgi') && url.searchParams.get('db') === 'pubmed') {
    return pubmedEfetch(url);
  }
  if (url.hostname === 'www.ebi.ac.uk') {
    if (url.pathname.endsWith('/search')) return epmcSearch(url);
    const fullText = url.pathname.match(/\/rest\/([^/]+)\/fullTextXML$/);
    if (fullText) {
      const xml = epmcFullText.get(decodeURIComponent(fullText[1] ?? ''));
      return xml ? new Response(xml) : new Response('not found', { status: 404 });
    }
  }
  if (url.hostname === 'api.unpaywall.org') {
    const doi = decodeURIComponent(url.pathname.replace(/^\/v2\//, ''));
    const record = unpaywallRecords.get(doi.toLowerCase());
    return record ? Response.json(record) : Response.json({ error: true }, { status: 404 });
  }
  const content = oaContent.get(url.href);
  if (content?.kind === 'pdf') return new Response(content.body);
  if (content?.kind === 'html') {
    return new Response(content.body, { headers: { 'content-type': 'text/html' } });
  }
  throw new Error(`unexpected request ${url.href}`);
}

let fetchSpy: ReturnType<typeof vi.spyOn>;
/** Addresses the OA hosts resolve to, by host; any other is public. */
const privateHosts: Record<string, string> = {};
let dns: ReturnType<typeof stubDns>;

beforeAll(() => {
  dns = stubDns(privateHosts);
  fetchSpy = vi
    .spyOn(globalThis, 'fetch')
    .mockImplementation(async (input) => upstream(new URL(String(input))));
  initNcbiService();
  initEuropePmcService();
  initUnpaywallService();
});

beforeEach(() => {
  fetchSpy.mockClear();
  for (const host of Object.keys(privateHosts)) delete privateHosts[host];
  pmcAnswersReversed = false;
  for (const table of [
    converter,
    converterEchoes,
    pmcJats,
    epmcHits,
    epmcFullText,
    unpaywallRecords,
    oaContent,
    pubmedRecords,
    failing,
  ]) {
    table.clear();
  }
});

afterAll(() => {
  dns.restore();
  fetchSpy.mockRestore();
  vi.unstubAllEnvs();
});

/** The URLs the chain requested, in order. */
const requests = (): URL[] =>
  fetchSpy.mock.calls.map((args: unknown[]) => new URL(String(args[0])));
const pmcEfetchIds = () =>
  requests()
    .filter((u) => u.pathname.endsWith('/efetch.fcgi') && u.searchParams.get('db') === 'pmc')
    .map((u) => u.searchParams.get('id'));
const converterIds = () =>
  requests()
    .filter((u) => u.pathname.includes('/idconv/'))
    .map((u) => u.searchParams.get('ids'));
const epmcQueries = () =>
  requests()
    .filter((u) => u.hostname === 'www.ebi.ac.uk' && u.pathname.endsWith('/search'))
    .map((u) => u.searchParams.get('query'));
const unpaywallLookups = () => requests().filter((u) => u.hostname === 'api.unpaywall.org');

async function fetchFulltext(input: Record<string, unknown>) {
  const ctx = createMockContext({ errors: fetchFulltextTool.errors });
  const result = await fetchFulltextTool.handler(fetchFulltextTool.input.parse(input), ctx);
  const text = textBlocks(fetchFulltextTool.format!(result))
    .map((b) => b.text)
    .join('\n');
  return { result, text, enrichment: getEnrichment(ctx) };
}

type Result = Awaited<ReturnType<typeof fetchFulltext>>['result'];

/** The article at `index`, narrowed to the Unpaywall shape. */
function unpaywallArticle(result: Result, index = 0) {
  const article = result.articles[index];
  if (article?.source !== 'unpaywall') throw new Error(`article ${index} is not unpaywall`);
  return article;
}

/** The article at `index`, narrowed to the JATS shape. */
function pmcArticle(result: Result, index = 0) {
  const article = result.articles[index];
  if (article?.source !== 'pmc') throw new Error(`article ${index} is not pmc`);
  return article;
}

function serveGenbank() {
  converter.set(GENBANK.doi, GENBANK);
  pmcJats.set('3531190', jats(GENBANK.pmcid, 'GenBank', GENBANK.doi));
}

// ─── #166: DOI routing ───────────────────────────────────────────────────────

describe('dois routing through the PMC ID Converter', () => {
  it('routes a single PMC-indexed DOI to PMC EFetch', async () => {
    serveGenbank();
    const { result } = await fetchFulltext({ dois: [GENBANK.doi] });

    expect(result.articles.map((a) => [a.viaSource, a.pmcId])).toEqual([['pmc', 'PMC3531190']]);
    expect(result.unavailable).toBeUndefined();
    expect(converterIds()).toEqual([GENBANK.doi]);
    expect(pmcEfetchIds()).toEqual(['3531190']);
    expect(epmcQueries()).toEqual([]);
  });

  it('routes two distinct PMC-indexed DOIs to one PMC EFetch call', async () => {
    serveGenbank();
    converter.set(SECOND.doi, SECOND);
    pmcJats.set('7000001', jats(SECOND.pmcid, 'Second', SECOND.doi));
    const { result } = await fetchFulltext({ dois: [GENBANK.doi, SECOND.doi] });

    expect(result.articles.map((a) => [a.viaSource, a.pmcId])).toEqual([
      ['pmc', 'PMC3531190'],
      ['pmc', 'PMC7000001'],
    ]);
    expect(pmcEfetchIds()).toEqual(['3531190,7000001']);
    expect(epmcQueries()).toEqual([]);
  });

  it('sends a DOI the converter returns no record for on to Europe PMC and Unpaywall', async () => {
    serveGenbank();
    const dropped = '10.5555/dropped';
    converter.set(dropped, null);
    const { result, text } = await fetchFulltext({ dois: [GENBANK.doi, dropped] });

    expect(result.articles.map((a) => a.pmcId)).toEqual(['PMC3531190']);
    expect(result.unavailable).toEqual([
      {
        id: dropped,
        idType: 'doi',
        reason: 'no-oa',
        triedTiers: [
          {
            tier: 'pmc',
            outcome: 'not-attempted',
            detail: 'ID Converter returned no record for this DOI',
          },
          { tier: 'europepmc', outcome: 'miss' },
          { tier: 'unpaywall', outcome: 'no-oa', detail: 'DOI unknown to Unpaywall' },
        ],
      },
    ]);
    expect(epmcQueries()).toEqual([`DOI:"${dropped}"`]);
    expect(text).toContain(`- [doi] ${dropped} — no-oa`);
  });

  it('routes every spelling of a DOI that differs only in case through PMC, fetching it once (#166)', async () => {
    serveGenbank();
    const spellings = ['10.1093/nar/gks1195', '10.1093/NAR/GKS1195'];
    const { result, text } = await fetchFulltext({ dois: spellings, maxCharacters: 200 });

    expect(result.articles.map((a) => [a.viaSource, a.pmcId])).toEqual([['pmc', 'PMC3531190']]);
    expect(result.unavailable).toBeUndefined();
    expect(pmcEfetchIds()).toEqual(['3531190']);
    // Nothing fell through: the second spelling never reached Europe PMC.
    expect(epmcQueries()).toEqual([]);
    expect(text).toContain('**Articles Returned:** 1');
    expect(text).not.toContain('Unavailable');
  });

  it('credits one converter record to every spelling among distinct DOIs (#166)', async () => {
    serveGenbank();
    converter.set(SECOND.doi, SECOND);
    pmcJats.set('7000001', jats(SECOND.pmcid, 'Second', SECOND.doi));
    const { result } = await fetchFulltext({
      dois: ['10.1093/NAR/gks1195', SECOND.doi, '10.1093/nar/GKS1195', '10.1093/nar/gks1195'],
    });

    expect(result.articles.map((a) => [a.viaSource, a.pmcId])).toEqual([
      ['pmc', 'PMC3531190'],
      ['pmc', 'PMC7000001'],
    ]);
    expect(result.unavailable).toBeUndefined();
    expect(pmcEfetchIds()).toEqual(['3531190,7000001']);
    expect(epmcQueries()).toEqual([]);
  });

  it('matches a converter record that echoes a different casing than the DOI sent (#166)', async () => {
    serveGenbank();
    const sent = '10.1093/NAR/gks1195';
    converterEchoes.set(GENBANK.doi, '10.1093/nar/GKS1195');
    const { result, text } = await fetchFulltext({ dois: [sent] });

    expect(converterIds()).toEqual([sent]);
    expect(result.articles.map((a) => [a.viaSource, a.pmcId])).toEqual([['pmc', 'PMC3531190']]);
    expect(result.unavailable).toBeUndefined();
    expect(pmcEfetchIds()).toEqual(['3531190']);
    expect(epmcQueries()).toEqual([]);
    expect(text).toContain('**Articles Returned:** 1');
    expect(text).not.toContain('Unavailable');
  });

  it('runs the fallback chain once for a non-PMC DOI and reports every spelling (#166)', async () => {
    const lower = '10.7777/closed';
    const upper = '10.7777/CLOSED';
    converter.set(lower, { doi: lower });
    const { result, text } = await fetchFulltext({ dois: [lower, upper] });

    expect(result.articles).toEqual([]);
    const chain = [
      { tier: 'pmc', outcome: 'not-attempted', detail: 'DOI has no PMC counterpart' },
      { tier: 'europepmc', outcome: 'miss' },
      { tier: 'unpaywall', outcome: 'no-oa', detail: 'DOI unknown to Unpaywall' },
    ];
    expect(result.unavailable).toEqual([
      { id: lower, idType: 'doi', reason: 'no-oa', triedTiers: chain },
      { id: upper, idType: 'doi', reason: 'no-oa', triedTiers: chain },
    ]);
    expect(epmcQueries()).toEqual([`DOI:"${lower}"`]);
    expect(unpaywallLookups()).toHaveLength(1);
    expect(text).toContain(`- [doi] ${lower} — no-oa`);
    expect(text).toContain(`- [doi] ${upper} — no-oa`);
  });

  it('recovers two different DOIs the converter places on one PMC record, fetching it once', async () => {
    serveGenbank();
    const alias = '10.9999/genbank-alias';
    converter.set(alias, { ...GENBANK, doi: alias });
    const { result, text } = await fetchFulltext({ dois: [GENBANK.doi, alias] });

    expect(result.articles.map((a) => [a.viaSource, a.pmcId])).toEqual([['pmc', 'PMC3531190']]);
    expect(result.unavailable).toBeUndefined();
    expect(pmcEfetchIds()).toEqual(['3531190']);
    expect(epmcQueries()).toEqual([]);
    expect(text).not.toContain('Unavailable');
  });

  it('reports both DOIs with the shared chain when their one PMC record is missing', async () => {
    const first = '10.9999/first';
    const second = '10.9999/second';
    converter.set(first, { pmcid: 'PMC8000001', doi: first });
    converter.set(second, { pmcid: 'PMC8000001', doi: second });
    const { result } = await fetchFulltext({ dois: [first, second] });

    expect(result.articles).toEqual([]);
    expect(pmcEfetchIds()).toEqual(['8000001']);
    const chain = [
      { tier: 'pmc', outcome: 'miss' },
      { tier: 'europepmc', outcome: 'miss' },
      { tier: 'unpaywall', outcome: 'no-oa', detail: 'DOI unknown to Unpaywall' },
    ];
    expect(result.unavailable).toEqual([
      { id: first, idType: 'doi', reason: 'no-oa', triedTiers: chain },
      { id: second, idType: 'doi', reason: 'no-oa', triedTiers: chain },
    ]);
    expect(epmcQueries()).toEqual([`DOI:"${first}"`]);
  });

  it('defers a case-variant DOI under the first spelling submitted (#166)', async () => {
    serveGenbank();
    const spellings = ['10.1093/NAR/GKS1195', '10.1093/nar/gks1195'];
    const { result, text } = await fetchFulltext({ dois: spellings, maxResponseCharacters: 1 });

    expect(result.articles).toEqual([]);
    expect(result.deferred).toMatchObject({ idType: 'doi', ids: ['10.1093/NAR/GKS1195'] });
    expect(text).toContain('as `dois`: 10.1093/NAR/GKS1195');
  });
});

// ─── #299: DOI link and doi: forms ───────────────────────────────────────────

describe('dois sent as a link or with the doi: scheme (#299)', () => {
  const HINT =
    'dois.0: DOI must start with "10." and contain a "/" (e.g. "10.1093/nar/gks1195"). Remove any whitespace or commas — provide each DOI separately.';

  it.each([
    'doi:10.1093/nar/gks1195',
    'DOI: 10.1093/nar/gks1195',
    'https://doi.org/10.1093/nar/gks1195',
    'http://dx.doi.org/10.1093%2Fnar%2Fgks1195?utm_source=x',
  ])('resolves %s as the bare DOI', async (sent) => {
    serveGenbank();
    const { result } = await fetchFulltext({ dois: [sent] });

    expect(result.articles.map((a) => [a.viaSource, a.pmcId])).toEqual([['pmc', 'PMC3531190']]);
    expect(converterIds()).toEqual([GENBANK.doi]);
  });

  it('fetches and counts a link and its bare DOI once', async () => {
    serveGenbank();
    const { result } = await fetchFulltext({
      dois: ['https://doi.org/10.1093/nar/gks1195', GENBANK.doi],
    });

    expect(result.articles.map((a) => a.pmcId)).toEqual(['PMC3531190']);
    expect(result.totalReturned).toBe(1);
    expect(converterIds()).toEqual([GENBANK.doi]);
    expect(pmcEfetchIds()).toEqual(['3531190']);
  });

  it('reports an unresolvable link under its bare DOI in unavailable[]', async () => {
    const missing = '10.5555/missing';
    converter.set(missing, null);
    const { result, text } = await fetchFulltext({ dois: [`https://doi.org/${missing}`] });

    expect(result.unavailable?.map((u) => [u.id, u.idType])).toEqual([[missing, 'doi']]);
    expect(epmcQueries()).toEqual([`DOI:"${missing}"`]);
    expect(unpaywallLookups().map((u) => decodeURIComponent(u.pathname))).toEqual([
      `/v2/${missing}`,
    ]);
    expect(text).toContain(`- [doi] ${missing} — no-oa`);
  });

  it('hands back a deferred or over-limit link under its bare DOI', async () => {
    serveGenbank();
    const deferred = await fetchFulltext({
      dois: ['doi:10.1093/nar/gks1195'],
      maxResponseCharacters: 1,
    });
    expect(deferred.result.deferred).toMatchObject({ idType: 'doi', ids: [GENBANK.doi] });

    // Ten DOIs no tier knows fill the per-call limit ahead of the link.
    const first = Array.from({ length: 10 }, (_, i) => `10.5555/n${i}`);
    const overLimit = await fetchFulltext({ dois: [...first, 'https://doi.org/10.5555/eleventh'] });
    expect(overLimit.result.overLimit).toEqual({
      limit: 10,
      idType: 'doi',
      ids: ['10.5555/eleventh'],
    });
  });

  it.each([
    ['a lone string', { dois: 'doi:10.1093/nar/gks1195' }],
    ['a lone string under the singular alias', { doi: 'https://doi.org/10.1093/nar/gks1195' }],
    ['a JSON-stringified array', { dois: '["doi:10.1093/nar/gks1195"]' }],
    ['null beside another field', { pmcids: ['PMC3531190'], dois: null }],
  ])('still validates %s once the framework repairs it', async (_label, input) => {
    serveGenbank();
    const result = await runToolContract(fetchFulltextTool, input as never);

    expect(result.isError).toBeFalsy();
    const { articles } = result.structuredContent as { articles: { pmcId?: string }[] };
    expect(articles.map((a) => a.pmcId)).toEqual(['PMC3531190']);
  });

  it.each([
    'https://example.org/10.1093/nar/gks1195',
    'urn:doi:10.1093/nar/gks1195',
    '10.1093%2Fnar%2Fgks1195',
    'https://doi.org/10.1093/nar%2Cgks1195',
  ])('rejects %s with the DOI rejection and its recovery hint', async (sent) => {
    const result = await runToolContract(fetchFulltextTool, { dois: [sent] });

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: {
        code: -32602,
        data: {
          reason: 'invalid_arguments',
          recovery: { hint: HINT },
          issues: [{ code: 'invalid_format', path: ['dois', 0] }],
        },
      },
    });
    expect(
      textBlocks(result.content)
        .map((b) => b.text)
        .join('\n'),
    ).toContain(HINT);
    expect(requests()).toEqual([]);
  });
});

// ─── pmids routing ───────────────────────────────────────────────────────────

describe('pmids routing', () => {
  it('recovers two PMIDs the converter places on one PMC record, fetching it once', async () => {
    converter.set('23193287', GENBANK);
    converter.set('23193288', { ...GENBANK, pmid: 23193288 });
    pmcJats.set('3531190', jats(GENBANK.pmcid, 'GenBank', GENBANK.doi));
    const { result } = await fetchFulltext({ pmids: ['23193287', '23193288'] });

    expect(result.articles.map((a) => [a.viaSource, a.pmcId])).toEqual([['pmc', 'PMC3531190']]);
    expect(result.unavailable).toBeUndefined();
    expect(pmcEfetchIds()).toEqual(['3531190']);
  });

  it('places the converter’s answer on a PMID past 2^53 and works that PMID alone down the chain (#322)', async () => {
    const pmids = ['10000000000000000000000', '9007199254740993'];
    const { result, text } = await fetchFulltext({ pmids });

    expect(result.unavailable).toEqual(
      pmids.map((id) => ({
        id,
        idType: 'pmid',
        reason: 'not-found',
        triedTiers: [
          { tier: 'pmc', outcome: 'not-attempted', detail: 'PMID has no PMC counterpart' },
          { tier: 'europepmc', outcome: 'miss' },
          { tier: 'unpaywall', outcome: 'no-doi' },
        ],
      })),
    );
    for (const pmid of pmids) {
      expect(text).toContain(
        `- [pmid] ${pmid} — not-found\n  chain: pmc:not-attempted (PMID has no PMC counterpart) → europepmc:miss → unpaywall:no-doi`,
      );
    }
    // Only the PMIDs sent reach Europe PMC and the PubMed DOI lookup, never one
    // a rounded `pmid` names (`1e+22`, 9007199254740992).
    const pubmedEfetchIds = requests()
      .filter((u) => u.pathname.endsWith('/efetch.fcgi') && u.searchParams.get('db') === 'pubmed')
      .flatMap((u) => (u.searchParams.get('id') ?? '').split(','));
    expect(epmcQueries().toSorted()).toEqual(
      pmids.map((pmid) => `EXT_ID:${pmid} AND SRC:MED`).toSorted(),
    );
    expect(pubmedEfetchIds.toSorted()).toEqual(pmids.toSorted());
  });
});

// ─── pmcids routing ──────────────────────────────────────────────────────────

describe('pmcids routing', () => {
  it('fetches an ordinary PMC ID from PMC EFetch', async () => {
    pmcJats.set('3531190', jats(GENBANK.pmcid, 'GenBank', GENBANK.doi));
    const { result } = await fetchFulltext({ pmcids: ['PMC3531190'] });

    expect(result.articles.map((a) => [a.viaSource, a.pmcId])).toEqual([['pmc', 'PMC3531190']]);
    expect(pmcEfetchIds()).toEqual(['3531190']);
  });

  it('dispatches each PMC ID once however many spellings name it', async () => {
    const pmcid = 'PMC9000001';
    epmcHits.set(`PMCID:${pmcid}`, {
      id: pmcid,
      source: 'PMC',
      pmcid,
      doi: '10.9000/one',
      ...openAccess(pmcid),
    });
    epmcFullText.set(pmcid, jats(pmcid, 'Served by Europe PMC'));
    const { result } = await fetchFulltext({ pmcids: ['PMC9000001', 'pmc9000001', '9000001'] });

    expect(pmcEfetchIds()).toEqual(['9000001']);
    expect(epmcQueries()).toEqual([`PMCID:${pmcid}`]);
    expect(result.articles.map((a) => [a.viaSource, a.pmcId])).toEqual([
      ['europepmc', 'PMC9000001'],
    ]);
  });

  it('runs a zero-padded PMC ID as the PMC ID it spells (#170)', async () => {
    pmcJats.set('3531190', jats(GENBANK.pmcid, 'GenBank', GENBANK.doi));
    const { result, text } = await fetchFulltext({ pmcids: ['PMC03531190'], maxCharacters: 100 });

    expect(result.articles.map((a) => [a.viaSource, a.pmcId])).toEqual([['pmc', 'PMC3531190']]);
    expect(result.unavailable).toBeUndefined();
    expect(pmcEfetchIds()).toEqual(['3531190']);
    expect(epmcQueries()).toEqual([]);
    expect(text).toContain('**Articles Returned:** 1');
    expect(text).not.toContain('Unavailable');
  });

  it('fetches a PMC ID once when it is also submitted zero-padded (#170)', async () => {
    pmcJats.set('3531190', jats(GENBANK.pmcid, 'GenBank', GENBANK.doi));
    const { result, text } = await fetchFulltext({ pmcids: ['PMC3531190', 'PMC03531190'] });

    expect(result.articles.map((a) => [a.viaSource, a.pmcId])).toEqual([['pmc', 'PMC3531190']]);
    expect(result.totalReturned).toBe(1);
    expect(result.unavailable).toBeUndefined();
    expect(pmcEfetchIds()).toEqual(['3531190']);
    expect(epmcQueries()).toEqual([]);
    expect(text).toContain('**Articles Returned:** 1');
    expect(text).not.toContain('Unavailable');
  });

  it('sends a zero-padded PMC ID that misses PMC on to Europe PMC in its canonical form (#170)', async () => {
    const pmcid = 'PMC9000001';
    epmcHits.set(`PMCID:${pmcid}`, {
      id: pmcid,
      source: 'PMC',
      pmcid,
      doi: '10.9000/one',
      ...openAccess(pmcid),
    });
    epmcFullText.set(pmcid, jats(pmcid, 'Served by Europe PMC'));
    const { result, text } = await fetchFulltext({ pmcids: ['PMC09000001'] });

    expect(pmcEfetchIds()).toEqual(['9000001']);
    expect(epmcQueries()).toEqual([`PMCID:${pmcid}`]);
    expect(result.articles.map((a) => [a.viaSource, a.pmcId])).toEqual([
      ['europepmc', 'PMC9000001'],
    ]);
    expect(result.unavailable).toBeUndefined();
    expect(text).not.toContain('Unavailable');
  });

  it('defers a zero-padded PMC ID under its PMC<digits> form (#170)', async () => {
    pmcJats.set('3531190', jats(GENBANK.pmcid, 'GenBank', GENBANK.doi));
    const { result, text } = await fetchFulltext({
      pmcids: ['PMC03531190'],
      maxResponseCharacters: 1,
    });

    expect(result.articles).toEqual([]);
    expect(result.unavailable).toBeUndefined();
    expect(result.deferred).toMatchObject({ idType: 'pmcid', ids: ['PMC3531190'] });
    expect(text).toContain('as `pmcids`: PMC3531190');
    expect(text).not.toContain('Unavailable');
  });

  it('reports an all-zero PMC ID unavailable in PMC<digits> form, without an error (#170)', async () => {
    const { result, text } = await fetchFulltext({ pmcids: ['PMC0000000'] });

    expect(result.articles).toEqual([]);
    expect(result.unavailable).toEqual([
      {
        id: 'PMC0',
        idType: 'pmcid',
        reason: 'not-found',
        triedTiers: [
          { tier: 'pmc', outcome: 'miss' },
          { tier: 'europepmc', outcome: 'miss' },
          { tier: 'unpaywall', outcome: 'no-doi' },
        ],
      },
    ]);
    expect(pmcEfetchIds()).toEqual(['0']);
    expect(text).toContain('- [pmcid] PMC0 — not-found');
  });
});

// ─── #192: pmcids, pmids, and dois in one call ───────────────────────────────

/** A third PMC article, for calls that name one article per field. */
const THIRD = { pmid: 30000002, pmcid: 'PMC7000002', doi: '10.1000/third' };

/** The Watson & Crick letter: in PubMed and Europe PMC, not in PMC. */
const DNA = { pmid: '13054692', doi: '10.1038/171737a0' };
const DNA_PDF_URL = 'https://repository.example.org/watson-crick-1953.pdf';

/** Europe PMC's MED record for the letter, found by its PMID and by its DOI alike. */
function serveDnaInEpmc(pmcid?: string) {
  const hit: EpmcHit = {
    id: DNA.pmid,
    source: 'MED',
    pmid: DNA.pmid,
    doi: DNA.doi,
    title: 'Molecular structure of nucleic acids',
    ...(pmcid && { pmcid, ...openAccess(pmcid) }),
  };
  epmcHits.set(`EXT_ID:${DNA.pmid} AND SRC:MED`, hit);
  epmcHits.set(`DOI:"${DNA.doi}"`, hit);
}

/** An Unpaywall OA copy of the letter, served as a PDF. */
function serveDnaInUnpaywall() {
  const location = {
    url: DNA_PDF_URL,
    url_for_pdf: DNA_PDF_URL,
    host_type: 'repository',
    license: 'cc-by',
    version: 'publishedVersion',
  };
  unpaywallRecords.set(DNA.doi, {
    doi: DNA.doi,
    is_oa: true,
    title: 'Molecular Structure of Nucleic Acids',
    journal_name: 'Nature',
    year: 1953,
    best_oa_location: location,
    oa_locations: [location],
  });
  oaContent.set(DNA_PDF_URL, {
    kind: 'pdf',
    body: buildPdf(['Molecular Structure of Nucleic Acids', 'We wish to suggest a structure.']),
  });
}

const fullTextXmlRequests = () =>
  requests().filter((u) => u.hostname === 'www.ebi.ac.uk' && u.pathname.endsWith('/fullTextXML'));

describe('pmcids, pmids, and dois together (#192)', () => {
  it('returns one article named once per field, from one PMC EFetch request', async () => {
    converter.set(String(GENBANK.pmid), GENBANK);
    serveGenbank();
    const { result, text } = await fetchFulltext({
      pmcids: [GENBANK.pmcid],
      pmids: [String(GENBANK.pmid)],
      dois: [GENBANK.doi],
    });

    expect(result.articles.map((a) => [a.viaSource, a.pmcId])).toEqual([['pmc', 'PMC3531190']]);
    expect(result.totalReturned).toBe(1);
    expect(result.unavailable).toBeUndefined();
    expect(converterIds()).toEqual([String(GENBANK.pmid), GENBANK.doi]);
    expect(pmcEfetchIds()).toEqual(['3531190']);
    expect(epmcQueries()).toEqual([]);
    expect(text).toContain('**Articles Returned:** 1');
    expect(text).not.toContain('Unavailable');
  });

  it('returns three articles named one per field, from one PMC EFetch request in field order', async () => {
    converter.set(String(GENBANK.pmid), GENBANK);
    converter.set(THIRD.doi, THIRD);
    pmcJats.set('3531190', jats(GENBANK.pmcid, 'GenBank', GENBANK.doi));
    pmcJats.set('7000001', jats(SECOND.pmcid, 'Second', SECOND.doi));
    pmcJats.set('7000002', jats(THIRD.pmcid, 'Third', THIRD.doi));
    const { result, text } = await fetchFulltext({
      pmcids: [SECOND.pmcid],
      pmids: [String(GENBANK.pmid)],
      dois: [THIRD.doi],
    });

    expect(result.articles.map((a) => a.pmcId)).toEqual(['PMC7000001', 'PMC3531190', 'PMC7000002']);
    expect(result.unavailable).toBeUndefined();
    expect(pmcEfetchIds()).toEqual(['7000001,3531190,7000002']);
    expect(text).toContain('**Articles Returned:** 3');
  });

  it('reports each unavailable id under its own field, running a shared record once', async () => {
    serveDnaInEpmc();
    const { result, text } = await fetchFulltext({
      pmcids: ['PMC99999999'],
      pmids: [DNA.pmid],
      dois: [DNA.doi],
    });

    expect(result.articles).toEqual([]);
    // The PMID and the DOI name one Europe PMC record: one chain from there on,
    // one Unpaywall lookup, and each id reported under the field it was sent
    // in, with its own PMC step from before the record joined them.
    const sharedTail = [
      {
        tier: 'europepmc',
        outcome: 'no-fulltext',
        detail:
          'EPMC does not mark this record open access; fullTextXML covers its open-access subset only',
      },
      { tier: 'unpaywall', outcome: 'no-oa', detail: 'DOI unknown to Unpaywall' },
    ];
    expect(result.unavailable).toEqual([
      {
        id: 'PMC99999999',
        idType: 'pmcid',
        reason: 'not-found',
        triedTiers: [
          { tier: 'pmc', outcome: 'miss' },
          { tier: 'europepmc', outcome: 'miss' },
          { tier: 'unpaywall', outcome: 'no-doi' },
        ],
      },
      {
        id: DNA.pmid,
        idType: 'pmid',
        reason: 'no-oa',
        triedTiers: [
          { tier: 'pmc', outcome: 'not-attempted', detail: 'PMID has no PMC counterpart' },
          ...sharedTail,
        ],
      },
      {
        id: DNA.doi,
        idType: 'doi',
        reason: 'no-oa',
        triedTiers: [
          { tier: 'pmc', outcome: 'not-attempted', detail: 'DOI has no PMC counterpart' },
          ...sharedTail,
        ],
      },
    ]);
    expect(epmcQueries()).toEqual([
      'PMCID:PMC99999999',
      `EXT_ID:${DNA.pmid} AND SRC:MED`,
      `DOI:"${DNA.doi}"`,
    ]);
    expect(unpaywallLookups()).toHaveLength(1);
    expect(text).toContain('- [pmcid] PMC99999999 — not-found');
    expect(text).toContain(`- [pmid] ${DNA.pmid} — no-oa`);
    expect(text).toContain(`- [doi] ${DNA.doi} — no-oa`);
  });

  it('fetches a Europe PMC record a PMID and a DOI both reach once, returning one article', async () => {
    serveDnaInEpmc('PMC9100001');
    epmcFullText.set('PMC9100001', jats('PMC9100001', 'Molecular structure', DNA.doi));
    const { result, text } = await fetchFulltext({ pmids: [DNA.pmid], dois: [DNA.doi] });

    expect(result.articles.map((a) => [a.viaSource, a.pmcId, a.pmid])).toEqual([
      ['europepmc', 'PMC9100001', DNA.pmid],
    ]);
    expect(result.unavailable).toBeUndefined();
    expect(epmcQueries()).toHaveLength(2);
    expect(fullTextXmlRequests()).toHaveLength(1);
    expect(unpaywallLookups()).toEqual([]);
    expect(text).toContain('**Articles Returned:** 1');
    expect(text).not.toContain('Unavailable');
  });

  it('returns a PMC-served article once when a DOI the converter cannot place reaches it through Europe PMC', async () => {
    // The converter has no PMC record for this DOI, but Europe PMC's record for
    // it links the PMC ID that PMC EFetch already served in this call.
    const alias = '10.9999/genbank-alias';
    pmcJats.set('3531190', jats(GENBANK.pmcid, 'GenBank', GENBANK.doi));
    epmcFullText.set(GENBANK.pmcid, jats(GENBANK.pmcid, 'GenBank', GENBANK.doi));
    epmcHits.set(`DOI:"${alias}"`, {
      id: String(GENBANK.pmid),
      source: 'MED',
      pmid: String(GENBANK.pmid),
      pmcid: GENBANK.pmcid,
      doi: GENBANK.doi,
      ...openAccess(GENBANK.pmcid),
    });
    const { result, text } = await fetchFulltext({ pmcids: [GENBANK.pmcid], dois: [alias] });

    expect(result.articles.map((a) => [a.viaSource, a.pmcId])).toEqual([['pmc', GENBANK.pmcid]]);
    expect(result.unavailable).toBeUndefined();
    expect(fullTextXmlRequests()).toEqual([]);
    expect(text).toContain('**Articles Returned:** 1');
  });

  it('resolves a DOI that a PMID and a DOI share through Unpaywall once, under the PMID', async () => {
    // The converter carries the PMID's DOI; Europe PMC knows neither id, so the
    // only place the two meet is Unpaywall's DOI — cased differently here.
    converter.set(DNA.pmid, { pmid: Number(DNA.pmid), doi: DNA.doi });
    serveDnaInUnpaywall();
    const { result, text } = await fetchFulltext({
      pmids: [DNA.pmid],
      dois: ['10.1038/171737A0'],
    });

    expect(unpaywallLookups()).toHaveLength(1);
    expect(result.articles).toHaveLength(1);
    expect(unpaywallArticle(result)).toMatchObject({
      source: 'unpaywall',
      pmid: DNA.pmid,
      doi: DNA.doi,
      sourceUrl: DNA_PDF_URL,
    });
    expect(unpaywallArticle(result)).not.toHaveProperty('pmcId');
    expect(result.unavailable).toBeUndefined();
    expect(text).toContain('**Articles Returned:** 1');
    expect(text).not.toContain('Unavailable');
  });

  it('carries a DOI that joined a PMC ID’s record on to Unpaywall', async () => {
    const doi = '10.9999/first';
    converter.set(doi, { pmcid: 'PMC8000001', doi });
    const { result } = await fetchFulltext({ pmcids: ['PMC8000001'], dois: [doi] });

    expect(pmcEfetchIds()).toEqual(['8000001']);
    // The PMC ID owns the record, so Europe PMC is searched by it alone, and
    // the DOI the caller sent spares the PMCID → DOI converter lookup.
    expect(epmcQueries()).toEqual(['PMCID:PMC8000001']);
    expect(converterIds()).toEqual([doi]);
    const chain = [
      { tier: 'pmc', outcome: 'miss' },
      { tier: 'europepmc', outcome: 'miss' },
      { tier: 'unpaywall', outcome: 'no-oa', detail: 'DOI unknown to Unpaywall' },
    ];
    expect(result.unavailable).toEqual([
      { id: 'PMC8000001', idType: 'pmcid', reason: 'no-oa', triedTiers: chain },
      { id: doi, idType: 'doi', reason: 'no-oa', triedTiers: chain },
    ]);
    expect(unpaywallLookups()).toHaveLength(1);
  });

  it('sends a record a PMID owns on to Europe PMC by that PMID when PMC misses', async () => {
    const doi = '10.9999/pmid-owned';
    converter.set('30000009', { pmid: 30000009, pmcid: 'PMC8000002' });
    converter.set(doi, { pmcid: 'PMC8000002', doi });
    const { result } = await fetchFulltext({ pmids: ['30000009'], dois: [doi] });

    expect(pmcEfetchIds()).toEqual(['8000002']);
    expect(epmcQueries()).toEqual(['EXT_ID:30000009 AND SRC:MED']);
    expect(result.unavailable?.map((u) => [u.idType, u.id])).toEqual([
      ['pmid', '30000009'],
      ['doi', doi],
    ]);
  });

  it('carries an id that joined at Europe PMC along when its owner joins another at Unpaywall', async () => {
    // The DOI joins the PMID at Europe PMC (one MED record); the PMC ID misses
    // both PMC and Europe PMC, and its converter DOI is the same DOI — so at
    // Unpaywall the PMID's chain, the DOI riding on it, joins the PMC ID's.
    const pmcid = 'PMC8000003';
    serveDnaInEpmc();
    converter.set(pmcid.toLowerCase(), { pmcid, doi: DNA.doi });
    serveDnaInUnpaywall();
    const { result, text } = await fetchFulltext({
      pmcids: [pmcid],
      pmids: [DNA.pmid],
      dois: [DNA.doi],
    });

    expect(epmcQueries()).toEqual([
      `PMCID:${pmcid}`,
      `EXT_ID:${DNA.pmid} AND SRC:MED`,
      `DOI:"${DNA.doi}"`,
    ]);
    expect(unpaywallLookups()).toHaveLength(1);
    expect(result.articles).toHaveLength(1);
    expect(unpaywallArticle(result)).toMatchObject({ pmcId: pmcid, doi: DNA.doi });
    expect(unpaywallArticle(result)).not.toHaveProperty('pmid');
    expect(result.unavailable).toBeUndefined();
    expect(text).toContain('**Articles Returned:** 1');
    expect(text).not.toContain('Unavailable');
  });

  it('reports each of three ids with its own tiers up to the join and the shared Unpaywall lookup after', async () => {
    const pmcid = 'PMC8000003';
    serveDnaInEpmc();
    converter.set(pmcid.toLowerCase(), { pmcid, doi: DNA.doi });
    const { result } = await fetchFulltext({
      pmcids: [pmcid],
      pmids: [DNA.pmid],
      dois: [DNA.doi],
    });

    const unpaywall = { tier: 'unpaywall', outcome: 'no-oa', detail: 'DOI unknown to Unpaywall' };
    const epmcNoFulltext = {
      tier: 'europepmc',
      outcome: 'no-fulltext',
      detail:
        'EPMC does not mark this record open access; fullTextXML covers its open-access subset only',
    };
    expect(result.unavailable).toEqual([
      {
        id: pmcid,
        idType: 'pmcid',
        reason: 'no-oa',
        triedTiers: [
          { tier: 'pmc', outcome: 'miss' },
          { tier: 'europepmc', outcome: 'miss' },
          unpaywall,
        ],
      },
      {
        id: DNA.pmid,
        idType: 'pmid',
        reason: 'no-oa',
        triedTiers: [
          { tier: 'pmc', outcome: 'not-attempted', detail: 'PMID has no PMC counterpart' },
          epmcNoFulltext,
          unpaywall,
        ],
      },
      {
        id: DNA.doi,
        idType: 'doi',
        reason: 'no-oa',
        triedTiers: [
          { tier: 'pmc', outcome: 'not-attempted', detail: 'DOI has no PMC counterpart' },
          epmcNoFulltext,
          unpaywall,
        ],
      },
    ]);
    expect(unpaywallLookups()).toHaveLength(1);
  });

  /** One PMC ID and one DOI naming two PMC articles, served in that order. */
  function serveMixedPair() {
    serveGenbank();
    pmcJats.set('7000001', jats(SECOND.pmcid, 'Second', SECOND.doi));
  }
  const mixedPair = { pmcids: [SECOND.pmcid], dois: [GENBANK.doi] };

  it('lists a mixed deferral under each id’s own field, without `idType`', async () => {
    serveMixedPair();
    const sizes = (await fetchFulltext(mixedPair)).result.articles.map(
      (a) => JSON.stringify(a).length,
    );

    const { result, text, enrichment } = await fetchFulltext({
      ...mixedPair,
      maxResponseCharacters: 1,
    });

    expect(result.articles).toEqual([]);
    expect(result.deferred).toEqual({
      maxResponseCharacters: 1,
      returnedCharacters: 0,
      deferredCount: 2,
      ids: ['PMC7000001', GENBANK.doi],
      pmcids: ['PMC7000001'],
      dois: [GENBANK.doi],
      nextDeferredCharacters: sizes[0],
    });
    const lists = `\`pmcids\`: PMC7000001; \`dois\`: ${GENBANK.doi}`;
    expect(text).toContain(`each under its own field — ${lists}`);
    expect(text).not.toContain('undefined');
    expect(enrichment.notice).toContain(`deferred whole: PMC7000001, ${GENBANK.doi}.`);
    expect(enrichment.notice).toContain(lists);
    expect(enrichment.notice).not.toContain('undefined');

    // Resending the per-field lists retrieves exactly the deferred articles.
    const deferred = result.deferred;
    const resumed = await fetchFulltext({ pmcids: deferred?.pmcids, dois: deferred?.dois });
    expect(resumed.result.articles.map((a) => a.pmcId)).toEqual(['PMC7000001', 'PMC3531190']);
    expect(resumed.result.deferred).toBeUndefined();
  });

  it('keeps `idType` when every deferred id of a mixed call came from one field', async () => {
    serveMixedPair();
    const sizes = (await fetchFulltext(mixedPair)).result.articles.map(
      (a) => JSON.stringify(a).length,
    );

    const { result, text } = await fetchFulltext({
      ...mixedPair,
      maxResponseCharacters: sizes[0] ?? 0,
    });

    expect(result.articles.map((a) => a.pmcId)).toEqual(['PMC7000001']);
    expect(result.deferred).toEqual({
      maxResponseCharacters: sizes[0],
      returnedCharacters: sizes[0],
      deferredCount: 1,
      idType: 'doi',
      ids: [GENBANK.doi],
      nextDeferredCharacters: sizes[1],
    });
    expect(text).toContain(`as \`dois\`: ${GENBANK.doi}`);
    expect(text).not.toContain('each under its own field');
  });
});

// ─── #235: routing order of articles ─────────────────────────────────────────

describe('articles in routing order (#235)', () => {
  /** A fourth PMC article, so a cut can leave two behind. */
  const FOURTH = { pmid: 30000003, pmcid: 'PMC7000003', doi: '10.1000/fourth' };
  const FOUR_PMCIDS = [SECOND.pmcid, THIRD.pmcid, GENBANK.pmcid, FOURTH.pmcid];

  function serveFour() {
    serveGenbank();
    pmcJats.set('7000001', jats(SECOND.pmcid, 'Second', SECOND.doi));
    pmcJats.set('7000002', jats(THIRD.pmcid, 'Third', THIRD.doi));
    pmcJats.set('7000003', jats(FOURTH.pmcid, 'Fourth', FOURTH.doi));
  }

  const pmcIdsOf = (result: Result) =>
    result.articles.map((a) => (a.source === 'pmc' ? a.pmcId : a.doi));

  it('returns PMC-served articles in request order when PMC EFetch answers out of it', async () => {
    serveFour();
    const inOrder = await fetchFulltext({ pmcids: FOUR_PMCIDS });
    pmcAnswersReversed = true;
    const reversed = await fetchFulltext({ pmcids: FOUR_PMCIDS });

    expect(pmcIdsOf(inOrder.result)).toEqual(FOUR_PMCIDS);
    expect(pmcIdsOf(reversed.result)).toEqual(FOUR_PMCIDS);
    expect(reversed.result).toEqual(inOrder.result);
    expect(reversed.text).toBe(inOrder.text);
  });

  it('keeps and defers the same articles under one ceiling whatever order PMC EFetch answers in', async () => {
    serveFour();
    const sizes = (await fetchFulltext({ pmcids: FOUR_PMCIDS })).result.articles.map(
      (a) => JSON.stringify(a).length,
    );
    const ceiling = (sizes[0] ?? 0) + (sizes[1] ?? 0) + 1;
    const budgeted = { pmcids: FOUR_PMCIDS, maxResponseCharacters: ceiling };

    const inOrder = await fetchFulltext(budgeted);
    pmcAnswersReversed = true;
    const reversed = await fetchFulltext(budgeted);

    for (const run of [inOrder, reversed]) {
      expect(pmcIdsOf(run.result)).toEqual([SECOND.pmcid, THIRD.pmcid]);
      expect(run.result.deferred).toEqual({
        maxResponseCharacters: ceiling,
        returnedCharacters: (sizes[0] ?? 0) + (sizes[1] ?? 0),
        deferredCount: 2,
        idType: 'pmcid',
        ids: [GENBANK.pmcid, FOURTH.pmcid],
        nextDeferredCharacters: sizes[2],
      });
    }
    expect(reversed.enrichment.notice).toBe(inOrder.enrichment.notice);

    // Re-calling with the deferred ids resumes at the article the cut measured.
    const resumed = await fetchFulltext({ pmcids: reversed.result.deferred?.ids });
    expect(pmcIdsOf(resumed.result)).toEqual([GENBANK.pmcid, FOURTH.pmcid]);
    expect(JSON.stringify(resumed.result.articles[0]).length).toBe(
      reversed.result.deferred?.nextDeferredCharacters,
    );
  });

  it('lists per-article truncation in routing order whatever order PMC EFetch answers in', async () => {
    serveFour();
    const shortened = { pmcids: FOUR_PMCIDS, maxCharacters: 10 };

    const inOrder = await fetchFulltext(shortened);
    pmcAnswersReversed = true;
    const reversed = await fetchFulltext(shortened);

    for (const run of [inOrder, reversed]) {
      expect(run.result.truncation?.articles.map((a) => a.id)).toEqual(FOUR_PMCIDS);
    }
    expect(reversed.result).toEqual(inOrder.result);
    expect(reversed.text).toBe(inOrder.text);
    expect(reversed.enrichment.notice).toBe(inOrder.enrichment.notice);
  });

  it('names section-filter misses in routing order whatever order PMC EFetch answers in', async () => {
    serveFour();
    const filtered = { pmcids: FOUR_PMCIDS, sections: ['no such section'] };

    const inOrder = await fetchFulltext(filtered);
    pmcAnswersReversed = true;
    const reversed = await fetchFulltext(filtered);

    expect(inOrder.enrichment.notice).toContain(FOUR_PMCIDS.join(', '));
    expect(reversed.enrichment.notice).toBe(inOrder.enrichment.notice);
  });

  it('places a Europe PMC- or Unpaywall-served article ahead of a PMC-served one later in routing order', async () => {
    serveGenbank();
    pmcJats.set('7000002', jats(THIRD.pmcid, 'Third', THIRD.doi));
    serveDnaInEpmc('PMC9100001');
    epmcFullText.set('PMC9100001', jats('PMC9100001', 'Molecular structure', DNA.doi));
    servePreprint({});
    pmcAnswersReversed = true;
    const input = {
      pmcids: [THIRD.pmcid],
      pmids: [DNA.pmid],
      dois: [PREPRINT_DOI, GENBANK.doi],
    };

    const { result } = await fetchFulltext(input);

    expect(result.articles.map((a) => [a.viaSource, a.doi])).toEqual([
      ['pmc', THIRD.doi],
      ['europepmc', DNA.doi],
      ['unpaywall', PREPRINT_DOI],
      ['pmc', GENBANK.doi],
    ]);
    expect(result.unavailable).toBeUndefined();

    // The cut follows the same order: the PMC-served DOI is deferred last.
    const sizes = result.articles.map((a) => JSON.stringify(a).length);
    const budgeted = await fetchFulltext({ ...input, maxResponseCharacters: sizes[0] ?? 0 });
    expect(budgeted.result.deferred).toMatchObject({
      ids: [DNA.pmid, PREPRINT_DOI, GENBANK.doi],
      pmids: [DNA.pmid],
      dois: [PREPRINT_DOI, GENBANK.doi],
      nextDeferredCharacters: sizes[1],
    });
  });

  it('places an article two ids name at the position of the id it is deferred under', async () => {
    // THIRD is named by a PMID and by a DOI; the PMID routes first and owns it.
    converter.set(String(THIRD.pmid), THIRD);
    converter.set(THIRD.doi, THIRD);
    serveGenbank();
    pmcJats.set('7000001', jats(SECOND.pmcid, 'Second', SECOND.doi));
    pmcJats.set('7000002', jats(THIRD.pmcid, 'Third', THIRD.doi));
    pmcAnswersReversed = true;
    const input = {
      pmcids: [SECOND.pmcid],
      pmids: [String(THIRD.pmid)],
      dois: [GENBANK.doi, THIRD.doi],
    };

    const { result } = await fetchFulltext(input);
    expect(pmcIdsOf(result)).toEqual([SECOND.pmcid, THIRD.pmcid, GENBANK.pmcid]);

    const sizes = result.articles.map((a) => JSON.stringify(a).length);
    const budgeted = await fetchFulltext({ ...input, maxResponseCharacters: sizes[0] ?? 0 });
    expect(budgeted.result.deferred).toMatchObject({
      ids: [String(THIRD.pmid), GENBANK.doi],
      pmids: [String(THIRD.pmid)],
      dois: [GENBANK.doi],
    });
  });

  it('places a PMC-served article a Europe PMC hit joins at its owner’s position, once', async () => {
    const alias = '10.9999/genbank-alias';
    converter.set(String(THIRD.pmid), THIRD);
    pmcJats.set('3531190', jats(GENBANK.pmcid, 'GenBank', GENBANK.doi));
    pmcJats.set('7000002', jats(THIRD.pmcid, 'Third', THIRD.doi));
    epmcHits.set(`DOI:"${alias}"`, {
      id: String(GENBANK.pmid),
      source: 'MED',
      pmid: String(GENBANK.pmid),
      pmcid: GENBANK.pmcid,
      doi: GENBANK.doi,
      ...openAccess(GENBANK.pmcid),
    });
    pmcAnswersReversed = true;

    const { result } = await fetchFulltext({
      pmcids: [GENBANK.pmcid],
      pmids: [String(THIRD.pmid)],
      dois: [alias],
    });

    expect(pmcIdsOf(result)).toEqual([GENBANK.pmcid, THIRD.pmcid]);
    expect(result.unavailable).toBeUndefined();
    expect(fullTextXmlRequests()).toEqual([]);
  });
});

// ─── #222: the per-call fetch limit ──────────────────────────────────────────

describe('the per-call fetch limit (#222)', () => {
  /** Nine PMIDs with no PMC copy, each carrying a DOI the converter reports. */
  const PMIDS = Array.from({ length: 9 }, (_, i) => String(40_000_001 + i));
  const pmidDoi = (pmid: string) => `10.7777/pm${pmid}`;
  /** Thirty-nine DOIs no tier knows. */
  const DOIS = Array.from({ length: 39 }, (_, i) => `10.7777/ol${i + 1}`);
  const fifty = { pmcids: [SECOND.pmcid, THIRD.pmcid], pmids: PMIDS, dois: DOIS };
  /** The ten identifiers the 50-identifier call fetches: routing order, first ten. */
  const firstTen = { pmcids: fifty.pmcids, pmids: PMIDS.slice(0, 8) };

  function serveRecords() {
    pmcJats.set('7000001', jats(SECOND.pmcid, 'Second', SECOND.doi));
    pmcJats.set('7000002', jats(THIRD.pmcid, 'Third', THIRD.doi));
    for (const pmid of PMIDS) converter.set(pmid, { doi: pmidDoi(pmid) });
  }

  it('sends the first 10 of a 50-identifier mixed call through every tier, issuing exactly the requests of those 10 alone', async () => {
    serveRecords();
    const alone = await fetchFulltext(firstTen);
    const aloneRequests = requests()
      .map((u) => u.href)
      .sort();
    fetchSpy.mockClear();

    const { result, text, enrichment } = await fetchFulltext(fifty);

    expect(
      requests()
        .map((u) => u.href)
        .sort(),
    ).toEqual(aloneRequests);
    // One converter request for the 8 PMIDs, none for the DOIs; one PMC
    // EFetch; then one Europe PMC search and one Unpaywall lookup per PMID.
    expect(converterIds()).toEqual([PMIDS.slice(0, 8).join(',')]);
    expect(pmcEfetchIds()).toEqual(['7000001,7000002']);
    expect(epmcQueries()).toEqual(PMIDS.slice(0, 8).map((p) => `EXT_ID:${p} AND SRC:MED`));
    expect(unpaywallLookups()).toHaveLength(8);
    expect(requests()).toHaveLength(18);
    // Decoded: a DOI's `/` reaches every upstream URL percent-encoded.
    const overLimitIds = [PMIDS[8] as string, ...DOIS];
    const sentText = requests().map((u) => decodeURIComponent(u.href));
    expect(sentText.filter((href) => overLimitIds.some((id) => href.includes(id)))).toEqual([]);

    expect(result.articles.map((a) => a.pmcId)).toEqual([SECOND.pmcid, THIRD.pmcid]);
    expect(result.unavailable?.map((u) => u.id)).toEqual(PMIDS.slice(0, 8));
    expect(result.unavailable).toEqual(alone.result.unavailable);
    expect(result.overLimit).toEqual({
      limit: 10,
      ids: overLimitIds,
      pmids: [PMIDS[8]],
      dois: DOIS,
    });
    expect(text).toContain(
      `each under its own field — \`pmids\`: ${PMIDS[8]}; \`dois\`: ${DOIS.join(', ')}`,
    );
    expect(enrichment.truncated).toBe(true);
    expect(enrichment.notice).toContain('40 more were not fetched');
  });
});

// ─── #312: an OA copy whose address is private ───────────────────────────────

describe('an open-access copy at a private address (#312)', () => {
  const REFUSED =
    "The open-access copy was not downloaded: its address, or one it redirects to, is on a private or reserved network. A proxy or DNS service that answers the server's lookups with reserved addresses can also cause this.";

  /** The service reads the transport as it starts. (#398) */
  function startOver(transport: 'stdio' | 'http') {
    vi.stubEnv('MCP_TRANSPORT_TYPE', transport);
    initUnpaywallService();
  }
  afterEach(() => startOver('stdio'));

  it('is downloaded over stdio, where the network is the caller’s own (#398)', async () => {
    startOver('stdio');
    servePreprint({ record: preprintRecord() });
    privateHosts[new URL(PREPRINT_PDF_URL).hostname] = '198.18.0.5';

    const { result } = await fetchFulltext({ dois: [PREPRINT_DOI] });

    expect(result.unavailable).toBeUndefined();
    expect(unpaywallArticle(result)).toMatchObject({ sourceUrl: PREPRINT_PDF_URL });
  });

  it('ends the tier over HTTP as fetch-failed, says why on both surfaces, and never names the address', async () => {
    startOver('http');
    servePreprint({ content: 'html' });
    privateHosts[new URL(PREPRINT_LANDING_URL).hostname] = '10.20.30.40';

    const { result, text } = await fetchFulltext({ dois: [PREPRINT_DOI] });

    expect(result.unavailable).toMatchObject([
      {
        id: PREPRINT_DOI,
        reason: 'fetch-failed',
        triedTiers: expect.arrayContaining([
          { tier: 'unpaywall', outcome: 'fetch-failed', detail: REFUSED },
        ]),
      },
    ]);
    expect(text).toContain(REFUSED);
    expect(`${text}${JSON.stringify(result)}`).not.toContain('10.20.30.40');
    expect(requests().map((u) => u.href)).not.toContain(PREPRINT_LANDING_URL);
  });

  it('serves a public copy as before', async () => {
    servePreprint({ content: 'html' });

    const { result } = await fetchFulltext({ dois: [PREPRINT_DOI] });

    expect(unpaywallArticle(result)).toMatchObject({ sourceUrl: PREPRINT_LANDING_URL });
  });
});

// ─── #144: title, journal, and year on an Unpaywall-served article ───────────

describe('Unpaywall article metadata', () => {
  it('keeps the tier-identifying fields of a pdf-text article', async () => {
    servePreprint({ record: preprintRecord({ title: PREPRINT_TITLE }) });
    const { result } = await fetchFulltext({ dois: [PREPRINT_DOI], maxCharacters: 1500 });

    expect(unpaywallArticle(result)).toMatchObject({
      source: 'unpaywall',
      viaSource: 'unpaywall',
      contentFormat: 'pdf-text',
      doi: PREPRINT_DOI,
      sourceUrl: PREPRINT_PDF_URL,
      totalPages: 1,
      license: 'cc-by',
      hostType: 'repository',
      version: 'acceptedVersion',
    });
  });

  it('titles a pdf-text article from Unpaywall and carries its journal and year (#144)', async () => {
    servePreprint({
      record: preprintRecord({ title: PREPRINT_TITLE, journal_name: 'medRxiv', year: 2026 }),
      epmcTitle: 'A different Europe PMC title',
    });
    const { result, text } = await fetchFulltext({ dois: [PREPRINT_DOI], maxCharacters: 1500 });

    const article = unpaywallArticle(result);
    expect(article.title).toBe(PREPRINT_TITLE);
    expect(article.journalName).toBe('medRxiv');
    expect(article.year).toBe(2026);
    expect(text).toContain(`### ${PREPRINT_TITLE}`);
    expect(text).not.toContain(`### DOI ${PREPRINT_DOI}`);
    expect(text).toContain('**Journal:** medRxiv');
    expect(text).toContain('**Year:** 2026');
  });

  it('titles a pdf-text article from the Europe PMC record when Unpaywall has no title (#144)', async () => {
    servePreprint({ epmcTitle: `<i>Global</i> genomics &amp; heart failure.` });
    const { result, text } = await fetchFulltext({ dois: [PREPRINT_DOI] });

    const article = unpaywallArticle(result);
    expect(article.title).toBe('Global genomics & heart failure.');
    expect(text).toContain('### Global genomics & heart failure.');
  });

  it("reads the Europe PMC title's extra entity layer once, as the other title paths do (#272)", async () => {
    servePreprint({ epmcTitle: 'Parkinson&amp;apos;s disease and &amp;amp;lt; sleep' });
    const { result, text } = await fetchFulltext({ dois: [PREPRINT_DOI] });

    // One decode past the strip's own, never to a fixed point.
    expect(unpaywallArticle(result).title).toBe("Parkinson's disease and &lt; sleep");
    expect(text.split('\n')).toContain("### Parkinson's disease and \\&lt; sleep");
  });

  it('prefers the Unpaywall title over the HTML page title (#144)', async () => {
    servePreprint({
      record: preprintRecord({ title: PREPRINT_TITLE }, false),
      epmcTitle: 'A different Europe PMC title',
      content: 'html',
      pageTitle: 'medRxiv landing page',
    });
    const { result } = await fetchFulltext({ dois: [PREPRINT_DOI] });

    const article = unpaywallArticle(result);
    expect(article.contentFormat).toBe('html-markdown');
    expect(article.title).toBe(PREPRINT_TITLE);
  });

  it('prefers the Europe PMC title over the HTML page title (#144)', async () => {
    servePreprint({
      epmcTitle: 'Title from Europe PMC',
      content: 'html',
      pageTitle: 'medRxiv landing page',
    });
    const { result } = await fetchFulltext({ dois: [PREPRINT_DOI] });

    expect(unpaywallArticle(result).title).toBe('Title from Europe PMC');
  });

  it('falls back to the HTML page title when no record carries one', async () => {
    servePreprint({ content: 'html', pageTitle: 'medRxiv landing page' });
    const { result, text } = await fetchFulltext({ dois: [PREPRINT_DOI] });

    expect(unpaywallArticle(result).title).toBe('medRxiv landing page');
    expect(text).toContain('### medRxiv landing page');
  });

  it('leaves a pdf-text article untitled when no source carries a title', async () => {
    servePreprint({});
    const { result, text } = await fetchFulltext({ dois: [PREPRINT_DOI] });

    const article = unpaywallArticle(result);
    expect(article).not.toHaveProperty('title');
    expect(article).not.toHaveProperty('journalName');
    expect(article).not.toHaveProperty('year');
    expect(text).toContain(`### DOI ${PREPRINT_DOI}`);
    expect(text).not.toContain('**Journal:**');
    expect(text).not.toContain('**Year:**');
  });

  it('skips a blank Unpaywall title and a non-integer year rather than reporting them (#144)', async () => {
    servePreprint({
      record: preprintRecord({ title: '   ', journal_name: '', year: '2026' }),
      epmcTitle: 'Title from Europe PMC',
    });
    const { result } = await fetchFulltext({ dois: [PREPRINT_DOI] });

    const article = unpaywallArticle(result);
    expect(article.title).toBe('Title from Europe PMC');
    expect(article).not.toHaveProperty('journalName');
    expect(article).not.toHaveProperty('year');
  });

  it('carries the Europe PMC title to Unpaywall on the pmids branch (#144)', async () => {
    const pmid = '41000001';
    converter.set(pmid, {});
    epmcHits.set(`EXT_ID:${pmid} AND SRC:MED`, {
      id: pmid,
      source: 'MED',
      pmid,
      doi: PREPRINT_DOI,
      title: 'Title from the PubMed-derived Europe PMC record',
    });
    unpaywallRecords.set(PREPRINT_DOI, preprintRecord());
    oaContent.set(PREPRINT_PDF_URL, { kind: 'pdf', body: buildPdf(['Body text.']) });
    const { result } = await fetchFulltext({ pmids: [pmid] });

    const article = unpaywallArticle(result);
    expect(article.pmid).toBe(pmid);
    expect(article.title).toBe('Title from the PubMed-derived Europe PMC record');
  });

  it('carries the Europe PMC title to Unpaywall on the pmcids branch, behind the Unpaywall title (#144)', async () => {
    const pmcid = 'PMC9100001';
    epmcHits.set(`PMCID:${pmcid}`, {
      id: '41000002',
      source: 'MED',
      pmcid,
      doi: PREPRINT_DOI,
      title: 'Title from Europe PMC',
    });
    unpaywallRecords.set(PREPRINT_DOI, preprintRecord());
    oaContent.set(PREPRINT_PDF_URL, { kind: 'pdf', body: buildPdf(['Body text.']) });

    const fromEpmc = await fetchFulltext({ pmcids: [pmcid] });
    expect(unpaywallArticle(fromEpmc.result)).toMatchObject({
      pmcId: pmcid,
      title: 'Title from Europe PMC',
    });

    unpaywallRecords.set(PREPRINT_DOI, preprintRecord({ title: PREPRINT_TITLE, year: 2026 }));
    const fromUnpaywall = await fetchFulltext({ pmcids: [pmcid] });
    expect(unpaywallArticle(fromUnpaywall.result)).toMatchObject({
      pmcId: pmcid,
      title: PREPRINT_TITLE,
      year: 2026,
    });
  });
});

// ─── #267: Europe PMC full text follows open-access status ──────────────────

describe('Europe PMC full-text availability (#267)', () => {
  /** PPR1325930's JATS carries no PMCID, as a preprint's does not. */
  const PPR_JATS = `<article article-type="preprint"><front><article-meta>
<article-id pub-id-type="doi">10.21203/rs.3.rs-11130366/v1</article-id>
<title-group><article-title>An open-access preprint</article-title></title-group>
</article-meta></front><body><sec><title>Introduction</title><p>Preprint body.</p></sec></body></article>`;

  it('requests an open-access preprint under its own accession and returns it with no pmcId', async () => {
    const doi = '10.21203/rs.3.rs-11130366/v1';
    converter.set(doi, { doi });
    epmcHits.set(`DOI:"${doi}"`, {
      id: 'PPR1325930',
      source: 'PPR',
      doi,
      ...openAccess('PPR1325930'),
    });
    epmcFullText.set('PPR1325930', PPR_JATS);
    const { result, text } = await fetchFulltext({ dois: [doi] });

    expect(fullTextXmlRequests().map((u) => u.pathname)).toEqual([
      '/europepmc/webservices/rest/PPR1325930/fullTextXML',
    ]);
    const article = pmcArticle(result);
    expect(article).toMatchObject({
      viaSource: 'europepmc',
      epmcId: 'PPR1325930',
      epmcSource: 'PPR',
      title: 'An open-access preprint',
    });
    expect(article).not.toHaveProperty('pmcId');
    expect(result.unavailable).toBeUndefined();
    expect(text).toContain('\n**EPMC ID:** PPR1325930 (PPR)\n');
  });

  it('never requests a PMC-backed record Europe PMC does not mark open access', async () => {
    const pmcid = 'PMC13536919';
    epmcHits.set(`PMCID:${pmcid}`, {
      id: '42684012',
      source: 'MED',
      pmid: '42684012',
      pmcid,
      isOpenAccess: 'N',
      fullTextIdList: { fullTextId: [pmcid] },
    });
    // Served if asked: only the gate keeps the request from going out.
    epmcFullText.set(pmcid, jats(pmcid, 'Not open access'));
    const { result } = await fetchFulltext({ pmcids: [pmcid] });

    expect(fullTextXmlRequests()).toEqual([]);
    expect(result.articles).toEqual([]);
    expect(result.unavailable?.[0]?.triedTiers).toEqual([
      { tier: 'pmc', outcome: 'miss' },
      {
        tier: 'europepmc',
        outcome: 'no-fulltext',
        detail:
          'EPMC does not mark this record open access; fullTextXML covers its open-access subset only',
      },
      { tier: 'unpaywall', outcome: 'no-doi' },
    ]);
  });
});

// ─── #168: tier failures stay on the chain ───────────────────────────────────

describe('Europe PMC and Unpaywall failures', () => {
  it('report through triedTiers and never reach the caller as an error (#168)', async () => {
    converter.set(PREPRINT_DOI, { doi: PREPRINT_DOI });
    failing.add('https://www.ebi.ac.uk/');
    failing.add('https://api.unpaywall.org/');
    const { result, text } = await fetchFulltext({ dois: [PREPRINT_DOI] });

    expect(result.articles).toEqual([]);
    const [entry] = result.unavailable ?? [];
    expect(entry?.reason).toBe('service-error');
    expect(entry?.triedTiers.map((t) => `${t.tier}:${t.outcome}`)).toEqual([
      'pmc:not-attempted',
      'europepmc:service-error',
      'unpaywall:service-error',
    ]);
    expect(text).toContain(`- [doi] ${PREPRINT_DOI} — service-error`);
  });

  it('fold a failed Europe PMC fullTextXML fetch and an Unpaywall content failure into the chain (#168)', async () => {
    const pmcid = 'PMC9200001';
    epmcHits.set(`PMCID:${pmcid}`, {
      id: pmcid,
      source: 'PMC',
      pmcid,
      doi: PREPRINT_DOI,
      ...openAccess(pmcid),
    });
    failing.add(`https://www.ebi.ac.uk/europepmc/webservices/rest/${pmcid}/fullTextXML`);
    unpaywallRecords.set(PREPRINT_DOI, preprintRecord());
    failing.add('https://www.medrxiv.org/');
    const { result } = await fetchFulltext({ pmcids: [pmcid] });

    expect(result.articles).toEqual([]);
    expect(result.unavailable?.[0]?.triedTiers.map((t) => `${t.tier}:${t.outcome}`)).toEqual([
      'pmc:miss',
      'europepmc:service-error',
      'unpaywall:fetch-failed',
    ]);
  });
});

// ─── An Unpaywall copy in place of structured text ───────────────────────────

describe('an Unpaywall copy returned because structured text could not be had', () => {
  afterEach(restoreUpstreams);

  const EPMC_ID = 'PPR1282913';
  const XML_URL = `https://www.ebi.ac.uk/europepmc/webservices/rest/${EPMC_ID}/fullTextXML`;
  const NO_PMC = { tier: 'pmc', outcome: 'not-attempted', detail: 'DOI has no PMC counterpart' };

  /** The preprint with an Unpaywall PDF, and the Europe PMC record `hit` describes. */
  function servePreprintBehindEpmc(hit: Partial<EpmcHit> = openAccess(EPMC_ID)) {
    servePreprint({ record: preprintRecord({ title: PREPRINT_TITLE }) });
    epmcHits.set(`DOI:"${PREPRINT_DOI}"`, {
      id: EPMC_ID,
      source: 'PPR',
      doi: PREPRINT_DOI,
      ...hit,
    });
  }

  async function fetchLogged(input: Record<string, unknown>) {
    const ctx = createMockContext({ errors: fetchFulltextTool.errors });
    const result = await fetchFulltextTool.handler(fetchFulltextTool.input.parse(input), ctx);
    const text = textBlocks(fetchFulltextTool.format!(result))
      .map((b) => b.text)
      .join('\n');
    const warnings = (ctx.log as MockContextLogger).calls.filter((c) => c.level === 'warning');
    return { result, text, notice: getEnrichment(ctx).notice, warnings };
  }

  it('says so on both surfaces when the Europe PMC full text failed', async () => {
    servePreprintBehindEpmc();
    failing.add(XML_URL);
    const { result, text, notice } = await fetchLogged({ dois: [PREPRINT_DOI] });

    const article = unpaywallArticle(result);
    expect(article.triedTiers).toEqual([
      NO_PMC,
      { tier: 'europepmc', outcome: 'service-error', detail: expect.stringContaining('503') },
    ]);
    expect(text).toMatch(
      /\*\*Tried first:\*\* pmc:not-attempted \(DOI has no PMC counterpart\) → europepmc:service-error \(.*503/,
    );
    expect(notice).toContain(PREPRINT_DOI);
    expect(notice).toContain('europepmc:service-error');
    expect(notice).toContain('Repeat the call');
  });

  it('says so when the Europe PMC search failed', async () => {
    servePreprintBehindEpmc();
    failing.add('https://www.ebi.ac.uk/europepmc/webservices/rest/search');
    const { result, notice } = await fetchLogged({ dois: [PREPRINT_DOI] });

    expect(unpaywallArticle(result).triedTiers?.at(-1)).toMatchObject({
      tier: 'europepmc',
      outcome: 'service-error',
    });
    expect(notice).toContain('europepmc:service-error');
  });

  it('says so when PMC failed and Europe PMC has no open-access text', async () => {
    servePreprintBehindEpmc({ isOpenAccess: 'N' });
    // A 400 is never retried, so the lookup fails at once.
    answerWhere(
      (url) => url.pathname.includes('/idconv/'),
      () => new Response('bad request', { status: 400 }),
    );
    const { result, notice } = await fetchLogged({ dois: [PREPRINT_DOI] });

    expect(unpaywallArticle(result).triedTiers?.map((t) => `${t.tier}:${t.outcome}`)).toEqual([
      'pmc:service-error',
      'europepmc:no-fulltext',
    ]);
    expect(notice).toContain('pmc:service-error');
    expect(notice).not.toContain('europepmc:');
  });

  it.each([
    ['a 404', undefined, 'EPMC has no fullTextXML for this record'],
    ['an empty body', ' ', 'EPMC returned an empty fullTextXML body'],
  ])(
    'says so, and logs a warning, when an open-access record answers with %s',
    async (_label, body, detail) => {
      servePreprintBehindEpmc();
      if (body) epmcFullText.set(EPMC_ID, body);
      const { result, notice, warnings } = await fetchLogged({ dois: [PREPRINT_DOI] });

      expect(unpaywallArticle(result).triedTiers).toEqual([
        NO_PMC,
        { tier: 'europepmc', outcome: 'no-fulltext', detail },
      ]);
      expect(notice).toContain(`europepmc:no-fulltext, ${detail}`);
      expect(notice).not.toContain('Repeat the call');
      expect(warnings).toContainEqual(
        expect.objectContaining({
          data: { epmcId: EPMC_ID, source: 'PPR', outcome: 'no-fulltext', detail },
        }),
      );
    },
  );

  it.each([
    ['does not mark the record open access', { isOpenAccess: 'N' as const }],
    ['has no record of the article', undefined],
  ])('adds nothing when Europe PMC %s', async (_label, hit) => {
    servePreprintBehindEpmc(hit);
    if (!hit) epmcHits.clear();
    const { result, text, notice, warnings } = await fetchLogged({ dois: [PREPRINT_DOI] });

    expect(unpaywallArticle(result)).not.toHaveProperty('triedTiers');
    expect(text).not.toContain('Tried first');
    expect(notice).toBeUndefined();
    expect(warnings).toEqual([]);
  });

  it('names only returned articles: one the response budget deferred is left out', async () => {
    servePreprintBehindEpmc();
    failing.add(XML_URL);
    const { result, notice } = await fetchLogged({
      dois: [PREPRINT_DOI],
      maxResponseCharacters: 10,
    });

    expect(result.articles).toEqual([]);
    expect(notice).not.toContain('europepmc:service-error');
  });
});

// ─── #350: an address Unpaywall refuses ──────────────────────────────────────

describe('a 422 from Unpaywall (#350)', () => {
  afterEach(restoreUpstreams);

  /** Answer every Unpaywall lookup with `status` and `body`. */
  const answerLookups = (status: number, body: string, contentType = 'application/json') =>
    answerWhere(
      (url) => url.hostname === 'api.unpaywall.org',
      () => new Response(body, { status, headers: { 'content-type': contentType } }),
    );

  /** Unpaywall's answer to a placeholder address, as captured live. */
  const REFUSAL = `{
    "HTTP_status_code": 422,
    "error": true,
    "message": "Please use your own email address in API calls. See http://unpaywall.org/products/api"
}`;
  const REFUSED = {
    tier: 'unpaywall',
    outcome: 'service-error',
    detail:
      'Unpaywall refused the address in UNPAYWALL_EMAIL (HTTP 422), so this DOI was not looked up. Only the server operator can fix it.',
  };
  const NO_PMC = { tier: 'pmc', outcome: 'not-attempted', detail: 'DOI has no PMC counterpart' };
  const EPMC_MISS = { tier: 'europepmc', outcome: 'miss' };

  const call = async (input: Parameters<typeof runToolContract<typeof fetchFulltextTool>>[1]) => {
    const result = await runToolContract(fetchFulltextTool, input);
    const text = textBlocks(result.content)
      .map((b) => b.text)
      .join('\n');
    return { result, text, output: result.structuredContent as Record<string, unknown> };
  };

  it('reports the operator’s setting on both surfaces, and the address on neither', async () => {
    answerLookups(422, REFUSAL);
    const { result, text, output } = await call({ dois: [PREPRINT_DOI] });

    expect(result.isError).toBeFalsy();
    // Exact, so a tier that was asked is not also listed as unqueried.
    expect(output.unavailable).toEqual([
      {
        id: PREPRINT_DOI,
        idType: 'doi',
        reason: 'service-error',
        triedTiers: [NO_PMC, EPMC_MISS, REFUSED],
      },
    ]);
    expect(output).not.toHaveProperty('notice');
    expect(text).toContain(`- [doi] ${PREPRINT_DOI} — service-error`);
    expect(text).toContain(`europepmc:miss → unpaywall:service-error (${REFUSED.detail})`);
    expect(text).not.toContain('Not queried');

    expect(unpaywallLookups().map((u) => u.searchParams.get('email'))).toEqual(['oa@example.com']);
    const surfaces = JSON.stringify(result);
    expect(surfaces).not.toContain('oa@example.com');
    expect(surfaces).not.toContain('oa%40example.com');
  });

  it('asks once per DOI, reports each under its own id, and still returns what PMC serves', async () => {
    serveGenbank();
    answerLookups(422, REFUSAL);
    const dois = [PREPRINT_DOI, '10.5555/second', '10.5555/third'];
    const { text, output } = await call({ pmcids: [GENBANK.pmcid], dois });

    expect(output.articles).toEqual([
      expect.objectContaining({ pmcId: GENBANK.pmcid, viaSource: 'pmc' }),
    ]);
    expect(output.unavailable).toEqual(
      dois.map((id) => ({
        id,
        idType: 'doi',
        reason: 'service-error',
        triedTiers: [NO_PMC, EPMC_MISS, REFUSED],
      })),
    );
    for (const doi of dois) expect(text).toContain(`- [doi] ${doi} — service-error`);
    expect(unpaywallLookups().map((u) => decodeURIComponent(u.pathname))).toEqual(
      dois.map((doi) => `/v2/${doi}`),
    );
  });

  it('keeps the address out of the client-visible log', async () => {
    answerLookups(422, REFUSAL);
    const ctx = createMockContext({ errors: fetchFulltextTool.errors });
    await fetchFulltextTool.handler(fetchFulltextTool.input.parse({ dois: [PREPRINT_DOI] }), ctx);

    const { calls } = ctx.log as MockContextLogger;
    expect(calls.filter((entry) => entry.msg === 'Unpaywall DOI resolve failed')).toEqual([
      expect.objectContaining({ data: { doi: PREPRINT_DOI, error: REFUSED.detail } }),
    ]);
    expect(JSON.stringify(calls)).not.toMatch(/oa(@|%40)example\.com/);
  });

  it('reports a 422 that says nothing about the address as a failed lookup, blaming no setting', async () => {
    answerLookups(422, '<title>422 Unprocessable</title>', 'text/html');
    const { text, output } = await call({ dois: [PREPRINT_DOI] });

    const detail =
      'Unpaywall request failed: Fetch failed for https://api.unpaywall.org/…?…. Status: 422';
    expect(output.unavailable).toEqual([
      {
        id: PREPRINT_DOI,
        idType: 'doi',
        reason: 'service-error',
        triedTiers: [NO_PMC, EPMC_MISS, { tier: 'unpaywall', outcome: 'service-error', detail }],
      },
    ]);
    expect(text).toContain(`unpaywall:service-error (${detail})`);
    expect(text).not.toContain('UNPAYWALL_EMAIL');
  });
});

describe('PMC-served article from the dois branch', () => {
  it('carries the PMC record’s own DOI casing for an upper-cased DOI', async () => {
    serveGenbank();
    const { result } = await fetchFulltext({ dois: ['10.1093/NAR/GKS1195'] });

    expect(pmcArticle(result)).toMatchObject({ pmcId: 'PMC3531190', doi: GENBANK.doi });
  });
});

// ─── Europe PMC fan-out stays within the request pacer's cap ─────────────────

describe('Europe PMC fan-out', () => {
  it('keeps at most four Europe PMC requests in flight across parallel candidates', async () => {
    const dois = Array.from({ length: 8 }, (_, i) => `10.5555/fanout-${i}`);
    for (const doi of dois) converter.set(doi, null);

    /**
     * Each Europe PMC answer takes 300 ms against a 50 ms start gap, so without
     * the cap six or more requests would overlap. A fake clock keeps both
     * intervals exact, however late a real timer would fire.
     */
    let inFlight = 0;
    let peak = 0;
    fetchSpy.mockImplementation(async (input: Parameters<typeof fetch>[0]) => {
      const url = new URL(String(input));
      if (url.hostname !== 'www.ebi.ac.uk') return upstream(url);
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 300));
      inFlight--;
      return upstream(url);
    });

    vi.useFakeTimers();
    try {
      const settled = fetchFulltext({ dois });
      await vi.advanceTimersByTimeAsync(5_000);
      const { result } = await settled;
      expect(result.unavailable?.map((u) => u.id)).toEqual(dois);
    } finally {
      vi.useRealTimers();
      fetchSpy.mockImplementation(async (input: Parameters<typeof fetch>[0]) =>
        upstream(new URL(String(input))),
      );
    }

    expect(epmcQueries()).toHaveLength(8);
    expect(peak).toBe(4);
  });
});

// ─── Hung and failing upstreams on a fake clock (#310, #319) ─────────────────

/**
 * A request that never answers, as a socket that accepts and stays silent: it
 * settles only by rejecting with its signal's reason once that signal aborts.
 */
const silent = (init: RequestInit | undefined) =>
  new Promise<Response>((_resolve, reject) => {
    const signal = init?.signal;
    signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
  });

/** Answer every request `pick` selects with `answer`; the stub answers the rest. */
function answerWhere(
  pick: (url: URL) => boolean,
  answer: (init: RequestInit | undefined) => Promise<Response> | Response,
) {
  fetchSpy.mockImplementation(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = new URL(String(input));
    return pick(url) ? answer(init) : upstream(url);
  });
}

/** Leave every request `hung` picks unanswered; the stub answers the rest. */
function hangWhere(hung: (url: URL) => boolean) {
  answerWhere(hung, silent);
}

/** Fresh services: new request pacers, and no endpoint left marked failing. */
function initServices() {
  initNcbiService();
  initEuropePmcService();
  initUnpaywallService();
}

/** Real timers, fresh services, and the plain stub again, after a test changed them. */
function restoreUpstreams() {
  vi.useRealTimers();
  initServices();
  fetchSpy.mockImplementation(async (input: Parameters<typeof fetch>[0]) =>
    upstream(new URL(String(input))),
  );
}

/**
 * Run `call` on a fake clock, firing its timers one at a time until it settles,
 * so how long it took reads off the clock exactly. Fails rather than spinning
 * once the clock passes the MCP SDK client's 60 s request timeout, or when the
 * call is pending with no timer left to fire.
 */
async function settleOnFakeClock<T>(call: () => Promise<T>) {
  vi.useFakeTimers();
  // Fresh request pacers, which read the clock: one left by an earlier test
  // holds start times from a clock that has since moved, or been put back.
  initServices();
  const startedAt = Date.now();
  let outcome: { value: T } | { error: unknown } | undefined;
  call().then(
    (value) => {
      outcome = { value };
    },
    (error: unknown) => {
      outcome = { error };
    },
  );
  for (;;) {
    // Let the call's promise chain run on, without moving the clock, until it
    // settles or next waits on a timer: the chain from one tier's last timer to
    // the next tier's first runs longer than one step's own flush.
    await vi.advanceTimersByTimeAsync(0);
    if (outcome !== undefined) break;
    const elapsedMs = Date.now() - startedAt;
    if (elapsedMs > 60_000) throw new Error(`Call still pending ${elapsedMs}ms in.`);
    if (vi.getTimerCount() === 0) {
      throw new Error(`Call still pending ${elapsedMs}ms in, with no timer left to fire.`);
    }
    await vi.advanceTimersToNextTimerAsync();
  }
  return { outcome, elapsedMs: Date.now() - startedAt };
}

/** The call's result, or its rejection rethrown. */
function settledValue<T>(outcome: { value: T } | { error: unknown }): T {
  if ('error' in outcome) throw outcome.error;
  return outcome.value;
}

// ─── #310: one deadline across the tier chain ────────────────────────────────

describe('the call deadline across the tier chain (issue #310)', () => {
  afterEach(restoreUpstreams);

  it('settles a pmcids call with every upstream hung inside the call deadline, each tier failing on its share', async () => {
    hangWhere(() => true);
    const pmcids = [GENBANK.pmcid, SECOND.pmcid];
    const { outcome, elapsedMs } = await settleOnFakeClock(() => fetchFulltext({ pmcids }));

    // PMC EFetch holds 25 s, Europe PMC 12.5 s, the DOI backfill 6.25 s; with no
    // DOI found, Unpaywall sends nothing.
    expect(elapsedMs).toBe(43_750);
    const { result, text } = settledValue(outcome);
    expect(result.articles).toEqual([]);
    const triedTiers = [
      {
        tier: 'pmc',
        outcome: 'service-error',
        detail: 'ncbi_deadline_exceeded: NCBI request deadline (25000ms) exceeded',
      },
      {
        tier: 'europepmc',
        outcome: 'service-error',
        detail: 'europepmc_deadline_exceeded: Europe PMC request deadline (12500ms) exceeded',
      },
      {
        tier: 'unpaywall',
        outcome: 'doi-lookup-failed',
        detail: 'ncbi_deadline_exceeded: NCBI request deadline (6250ms) exceeded',
      },
    ];
    expect(result.unavailable).toEqual(
      pmcids.map((id) => ({ id, idType: 'pmcid', reason: 'doi-lookup-failed', triedTiers })),
    );
    expect(text).toContain(`- [pmcid] ${GENBANK.pmcid} — doi-lookup-failed`);
    expect(unpaywallLookups()).toHaveLength(0);
  });

  it('returns Europe PMC’s article when PMC EFetch hangs, once PMC’s share of the deadline runs out', async () => {
    const pmcid = 'PMC9200001';
    epmcHits.set(`PMCID:${pmcid}`, { id: pmcid, source: 'PMC', pmcid, ...openAccess(pmcid) });
    epmcFullText.set(pmcid, jats(pmcid, 'Served by Europe PMC'));
    hangWhere((url) => url.pathname.endsWith('/efetch.fcgi'));

    const { outcome, elapsedMs } = await settleOnFakeClock(() =>
      fetchFulltext({ pmcids: [pmcid] }),
    );

    const { result } = settledValue(outcome);
    expect(pmcArticle(result)).toMatchObject({ pmcId: pmcid, viaSource: 'europepmc' });
    expect(result.unavailable).toBeUndefined();
    // PMC EFetch held its 25 s share; Europe PMC answered right after it.
    expect(elapsedMs).toBeGreaterThanOrEqual(25_000);
    expect(elapsedMs).toBeLessThan(26_000);
  });

  it('settles a pmids call with every upstream hung inside the call deadline, the routing lookup failing on its share (#319)', async () => {
    hangWhere(() => true);
    const pmid = String(GENBANK.pmid);
    const { outcome, elapsedMs } = await settleOnFakeClock(() => fetchFulltext({ pmids: [pmid] }));

    // The routing lookup holds 25 s, Europe PMC 12.5 s, the PubMed DOI lookup
    // 6.25 s; with no DOI found, Unpaywall sends nothing.
    expect(elapsedMs).toBe(43_750);
    const { result, text } = settledValue(outcome);
    expect(result.articles).toEqual([]);
    expect(result.unavailable).toEqual([
      {
        id: pmid,
        idType: 'pmid',
        reason: 'doi-lookup-failed',
        triedTiers: [
          {
            tier: 'pmc',
            outcome: 'service-error',
            detail:
              'ncbi_deadline_exceeded: ID Converter lookup failed: NCBI request deadline (25000ms) exceeded',
          },
          {
            tier: 'europepmc',
            outcome: 'service-error',
            detail: 'europepmc_deadline_exceeded: Europe PMC request deadline (12500ms) exceeded',
          },
          {
            tier: 'unpaywall',
            outcome: 'doi-lookup-failed',
            detail: 'ncbi_deadline_exceeded: NCBI request deadline (6250ms) exceeded',
          },
        ],
      },
    ]);
    expect(text).toContain(`- [pmid] ${pmid} — doi-lookup-failed`);
    expect(text).toContain(
      'chain: pmc:service-error (ncbi_deadline_exceeded: ID Converter lookup failed: NCBI request deadline (25000ms) exceeded) → europepmc:service-error',
    );
    expect(pmcEfetchIds()).toEqual([]);
    expect(epmcQueries()).toEqual([`EXT_ID:${pmid} AND SRC:MED`]);
    expect(unpaywallLookups()).toHaveLength(0);
  });

  it('settles a pmids call inside the call deadline when the routing lookup answers and every tier after it hangs', async () => {
    converter.set(String(GENBANK.pmid), GENBANK);
    hangWhere((url) => !url.pathname.includes('/idconv/'));

    const { outcome, elapsedMs } = await settleOnFakeClock(() =>
      fetchFulltext({ pmids: [String(GENBANK.pmid)] }),
    );

    // PMC EFetch holds 25 s and Europe PMC 12.5 s; Unpaywall, the last tier,
    // takes the 12.5 s left.
    expect(elapsedMs).toBe(50_000);
    expect(settledValue(outcome).result.unavailable).toEqual([
      {
        id: String(GENBANK.pmid),
        idType: 'pmid',
        reason: 'service-error',
        triedTiers: [
          {
            tier: 'pmc',
            outcome: 'service-error',
            detail: 'ncbi_deadline_exceeded: NCBI request deadline (25000ms) exceeded',
          },
          {
            tier: 'europepmc',
            outcome: 'service-error',
            detail: 'europepmc_deadline_exceeded: Europe PMC request deadline (12500ms) exceeded',
          },
          {
            tier: 'unpaywall',
            outcome: 'service-error',
            detail: 'unpaywall_deadline_exceeded: Unpaywall request deadline (50000ms) exceeded',
          },
        ],
      },
    ]);
  });
});

// ─── #319: a failed routing lookup is the PMC tier's outcome ─────────────────

describe('a failed ID Converter routing lookup (issue #319)', () => {
  afterEach(restoreUpstreams);

  /** An ID Converter request, of one `idtype` when it is named. */
  const lookup = (idtype?: 'pmid' | 'doi') => (url: URL) =>
    url.pathname.includes('/idconv/') &&
    (idtype === undefined || url.searchParams.get('idtype') === idtype);
  const unavailableAnswer = () => new Response('upstream down', { status: 503 });
  /** The `pmc` entry of an id whose lookup answered HTTP 503 on every attempt it made. */
  const LOOKUP_503 = {
    tier: 'pmc',
    outcome: 'service-error',
    detail: expect.stringMatching(
      /^ID Converter lookup failed: NCBI returned HTTP 503\. \(failed after \d+ attempts\)$/,
    ),
  };

  it('sends a PMID on to Europe PMC by PMID, then Unpaywall, when every lookup attempt answers 503', async () => {
    const pmid = String(GENBANK.pmid);
    // Europe PMC indexes the record but publishes no full text; its DOI reaches
    // Unpaywall, which has no copy.
    epmcHits.set(`EXT_ID:${pmid} AND SRC:MED`, {
      id: pmid,
      source: 'MED',
      pmid,
      pmcid: GENBANK.pmcid,
      doi: GENBANK.doi,
    });
    answerWhere(lookup(), unavailableAnswer);

    const { outcome, elapsedMs } = await settleOnFakeClock(() => fetchFulltext({ pmids: [pmid] }));

    expect(elapsedMs).toBeLessThan(50_000);
    const { result, text } = settledValue(outcome);
    expect(result.articles).toEqual([]);
    expect(result.unavailable).toEqual([
      {
        id: pmid,
        idType: 'pmid',
        reason: 'no-oa',
        triedTiers: [
          LOOKUP_503,
          {
            tier: 'europepmc',
            outcome: 'no-fulltext',
            detail:
              'EPMC does not mark this record open access; fullTextXML covers its open-access subset only',
          },
          { tier: 'unpaywall', outcome: 'no-oa', detail: 'DOI unknown to Unpaywall' },
        ],
      },
    ]);
    expect(text).toContain(`- [pmid] ${pmid} — no-oa`);
    expect(text).toMatch(
      /chain: pmc:service-error \(ID Converter lookup failed: NCBI returned HTTP 503\. \(failed after \d+ attempts\)\) → europepmc:no-fulltext/,
    );
    expect(converterIds().every((ids) => ids === pmid)).toBe(true);
    expect(pmcEfetchIds()).toEqual([]);
    expect(epmcQueries()).toEqual([`EXT_ID:${pmid} AND SRC:MED`]);
    expect(unpaywallLookups().map((u) => decodeURIComponent(u.pathname))).toEqual([
      `/v2/${GENBANK.doi}`,
    ]);
  });

  it('sends each DOI on to Europe PMC by DOI, then Unpaywall, when every lookup attempt answers 503', async () => {
    // Europe PMC serves the first DOI's full text; the second is in neither
    // Europe PMC nor Unpaywall.
    epmcHits.set(`DOI:"${GENBANK.doi}"`, {
      id: String(GENBANK.pmid),
      source: 'MED',
      pmcid: GENBANK.pmcid,
      doi: GENBANK.doi,
      ...openAccess(GENBANK.pmcid),
    });
    epmcFullText.set(GENBANK.pmcid, jats(GENBANK.pmcid, 'GenBank', GENBANK.doi));
    const dropped = '10.5555/dropped';
    answerWhere(lookup(), unavailableAnswer);

    const { outcome } = await settleOnFakeClock(() =>
      fetchFulltext({ dois: [GENBANK.doi, dropped] }),
    );

    const { result, text } = settledValue(outcome);
    expect(pmcArticle(result)).toMatchObject({ pmcId: GENBANK.pmcid, viaSource: 'europepmc' });
    expect(result.unavailable).toEqual([
      {
        id: dropped,
        idType: 'doi',
        reason: 'no-oa',
        triedTiers: [
          LOOKUP_503,
          { tier: 'europepmc', outcome: 'miss' },
          { tier: 'unpaywall', outcome: 'no-oa', detail: 'DOI unknown to Unpaywall' },
        ],
      },
    ]);
    expect(text).toContain(`- [doi] ${dropped} — no-oa`);
    expect(converterIds().every((ids) => ids === `${GENBANK.doi},${dropped}`)).toBe(true);
    expect(pmcEfetchIds()).toEqual([]);
    expect(epmcQueries()).toEqual([`DOI:"${GENBANK.doi}"`, `DOI:"${dropped}"`]);
    expect(unpaywallLookups().map((u) => decodeURIComponent(u.pathname))).toEqual([
      `/v2/${dropped}`,
    ]);
  });

  it('returns a PMC ID’s article once the hung lookup’s share of the deadline runs out, the PMID’s chain opening on that share', async () => {
    const pmid = String(GENBANK.pmid);
    pmcJats.set('7000001', jats(SECOND.pmcid, 'Second', SECOND.doi));
    // Neither Europe PMC nor Unpaywall has the PMID's article.
    pubmedRecords.set(pmid, { doi: GENBANK.doi });
    hangWhere(lookup());

    const { outcome, elapsedMs } = await settleOnFakeClock(() =>
      fetchFulltext({ pmids: [pmid], pmcids: [SECOND.pmcid] }),
    );

    // The lookup holds half the call deadline; every tier after it answers.
    expect(elapsedMs).toBeGreaterThanOrEqual(25_000);
    expect(elapsedMs).toBeLessThan(26_000);
    const { result, text } = settledValue(outcome);
    expect(pmcArticle(result)).toMatchObject({ pmcId: SECOND.pmcid, viaSource: 'pmc' });
    expect(result.unavailable).toEqual([
      {
        id: pmid,
        idType: 'pmid',
        reason: 'no-oa',
        triedTiers: [
          {
            tier: 'pmc',
            outcome: 'service-error',
            detail:
              'ncbi_deadline_exceeded: ID Converter lookup failed: NCBI request deadline (25000ms) exceeded',
          },
          { tier: 'europepmc', outcome: 'miss' },
          { tier: 'unpaywall', outcome: 'no-oa', detail: 'DOI unknown to Unpaywall' },
        ],
      },
    ]);
    expect(text).toContain(`- [pmid] ${pmid} — no-oa`);
    expect(pmcEfetchIds()).toEqual(['7000001']);
  });

  it('settles a pmids and pmcids call with every upstream hung inside the call deadline', async () => {
    hangWhere(() => true);
    const pmid = String(GENBANK.pmid);

    const { outcome, elapsedMs } = await settleOnFakeClock(() =>
      fetchFulltext({ pmids: [pmid], pmcids: [SECOND.pmcid] }),
    );

    // The lookup holds 25 s, PMC EFetch 12.5 s, Europe PMC 6.25 s, and the two
    // DOI lookups one 3.125 s share; with no DOI found, Unpaywall sends nothing.
    expect(elapsedMs).toBe(46_875);
    const { result } = settledValue(outcome);
    expect(result.articles).toEqual([]);
    const fromEuropePmc = [
      {
        tier: 'europepmc',
        outcome: 'service-error',
        detail: 'europepmc_deadline_exceeded: Europe PMC request deadline (6250ms) exceeded',
      },
      {
        tier: 'unpaywall',
        outcome: 'doi-lookup-failed',
        detail: 'ncbi_deadline_exceeded: NCBI request deadline (3125ms) exceeded',
      },
    ];
    expect(result.unavailable).toEqual([
      {
        id: SECOND.pmcid,
        idType: 'pmcid',
        reason: 'doi-lookup-failed',
        triedTiers: [
          {
            tier: 'pmc',
            outcome: 'service-error',
            detail: 'ncbi_deadline_exceeded: NCBI request deadline (12500ms) exceeded',
          },
          ...fromEuropePmc,
        ],
      },
      {
        id: pmid,
        idType: 'pmid',
        reason: 'doi-lookup-failed',
        triedTiers: [
          {
            tier: 'pmc',
            outcome: 'service-error',
            detail:
              'ncbi_deadline_exceeded: ID Converter lookup failed: NCBI request deadline (25000ms) exceeded',
          },
          ...fromEuropePmc,
        ],
      },
    ]);
    expect(pmcEfetchIds()).toEqual(['7000001']);
    expect(unpaywallLookups()).toHaveLength(0);
  });

  it.each([
    ['pmid', 'doi'],
    ['doi', 'pmid'],
  ] as const)(
    'routes the answered field to PMC EFetch when only the %s lookup fails',
    async (failingField, answeredField) => {
      const pmid = String(GENBANK.pmid);
      converter.set(pmid, GENBANK);
      converter.set(SECOND.doi, SECOND);
      pmcJats.set('3531190', jats(GENBANK.pmcid, 'GenBank', GENBANK.doi));
      pmcJats.set('7000001', jats(SECOND.pmcid, 'Second', SECOND.doi));
      // The failing field's id: no Europe PMC record, no Unpaywall copy.
      pubmedRecords.set(pmid, { doi: GENBANK.doi });
      answerWhere(lookup(failingField), unavailableAnswer);

      const { outcome } = await settleOnFakeClock(() =>
        fetchFulltext({ pmids: [pmid], dois: [SECOND.doi] }),
      );

      const { result } = settledValue(outcome);
      const served = answeredField === 'pmid' ? GENBANK : SECOND;
      const failed = failingField === 'pmid' ? pmid : SECOND.doi;
      expect(result.articles.map((a) => [a.viaSource, a.pmcId])).toEqual([['pmc', served.pmcid]]);
      expect(pmcEfetchIds()).toEqual([served.pmcid.replace('PMC', '')]);
      expect(result.unavailable).toEqual([
        {
          id: failed,
          idType: failingField,
          reason: 'no-oa',
          triedTiers: [
            LOOKUP_503,
            { tier: 'europepmc', outcome: 'miss' },
            { tier: 'unpaywall', outcome: 'no-oa', detail: 'DOI unknown to Unpaywall' },
          ],
        },
      ]);
    },
  );

  it.each(['pmids', 'dois'] as const)(
    'rethrows the caller’s cancellation when it aborts during the %s lookup, sending nothing after it',
    async (field) => {
      initServices();
      const started = Promise.withResolvers<void>();
      answerWhere(lookup(), (init) => {
        started.resolve();
        return silent(init);
      });
      const controller = new AbortController();
      const reason = new DOMException('The client went away', 'AbortError');
      const ctx = createMockContext({
        errors: fetchFulltextTool.errors,
        signal: controller.signal,
      });
      const ids = field === 'pmids' ? [String(GENBANK.pmid)] : [GENBANK.doi];

      const call = fetchFulltextTool.handler(
        fetchFulltextTool.input.parse({ [field]: ids, pmcids: [SECOND.pmcid] }),
        ctx,
      );
      await started.promise;
      controller.abort(reason);

      await expect(call).rejects.toBe(reason);
      // The lookup rethrows before its catch logs: a cancellation is no lookup
      // failure, though PMC EFetch's own abort check would reject this call too.
      const log = ctx.log as MockContextLogger;
      expect(
        log.calls.filter((entry) => entry.msg.startsWith('ID Converter routing lookup failed')),
      ).toEqual([]);
      expect(pmcEfetchIds()).toEqual([]);
      expect(epmcQueries()).toEqual([]);
      expect(unpaywallLookups()).toHaveLength(0);
    },
  );
});
