/**
 * @fileoverview Output schemas of `pubmed_fetch_fulltext`: the article union, the per-identifier miss, and the budget, deferral, and cap ledgers.
 * @module src/mcp-server/tools/definitions/_fulltext-schemas
 */

import { z } from '@cyanheads/mcp-ts-core';
import { PMC_NOTICE_TYPES } from '@/services/ncbi/types.js';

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
export const MAX_SECTION_DEPTH = 2;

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
export const DepositNoticeSchema = z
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
export const TableSchema = z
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
 * One figure or one supplementary file, hung off the article beside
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
 * There is no media-type field and no per-asset unextractable reason: few deposits
 * carry a `mimetype` and every file name has its extension, and an uncaptioned
 * supplement is still fully described by its `id` and `href`, unlike a table that
 * promises cells and carries none. (#130)
 */
export const AssetSchema = z
  .object({
    assetType: z
      .enum(['figure', 'supplementary-material'])
      .describe(
        '`figure` for a figure or a video presented as one, `supplementary-material` for a supplementary file, wherever the article links it: in its list of supplements, a paragraph, a table cell, or a sentence.',
      ),
    label: z
      .string()
      .optional()
      .describe(
        'Display label as printed, e.g. `Fig. 1`, less one trailing ` |`, `.` or `:` (`Figure 1.` reads `Figure 1`). Some supplements carry a bare number (`1`), kept as deposited here. A supplementary file with no label or caption of its own takes the words the text links it by.',
      ),
    caption: z
      .string()
      .optional()
      .describe(
        'Caption text, with the label excluded. A figure caption ends with the notes deposited beside it, such as a source, an abbreviation key, or a footnote, and is those notes alone when the figure has no other caption. For a supplementary item with no caption, the description deposited with the file. When one item holds several files, what it says of them all, then what it says of this file.',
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
      .describe(
        'JATS `id` attribute — the target body-text cross-references point at. Supplementary files with the same `id` are the files of one item.',
      ),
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
        'The `@xlink:href` that names the file, exactly as deposited: a file name (`MOL2-20-1253-g001.jpg`), or a web address when the deposit gives nothing else. `url` is its download link when PMC lists the file. Absent when the deposit names no file.',
      ),
    url: z
      .string()
      .optional()
      .describe(
        "Direct download link for the file `href` names. Absent when PMC's open-data bucket does not list that file, or when the article's files could not be checked, which `notice` says. Never set on an NCBI Bookshelf chapter, whose figures are at `book.url`.",
      ),
  })
  .describe(
    'One figure or supplementary file, with its caption, descriptions, pointer, and section',
  );

const PublicationDateSchema = z
  .object({
    year: z.string().optional().describe('Publication year'),
    month: z.string().optional().describe('Publication month'),
    day: z.string().optional().describe('Publication day'),
  })
  .describe(
    "Publication date. For an NCBI Bookshelf chapter, its own, else the day it was created, else, when it states no date at all, its book's; absent when it states only an update, which is `book.lastUpdated`.",
  );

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

/** The book an NCBI Bookshelf chapter belongs to. Flat: the article union is four schema hops deep. (#382) */
export const BookSchema = z
  .object({
    title: z.string().optional().describe('Title of the book, e.g. `StatPearls`'),
    publisher: z.string().optional().describe('Publisher of the book'),
    accession: z.string().optional().describe('NCBI Bookshelf accession, e.g. `NBK430873`'),
    url: z
      .string()
      .optional()
      .describe('NCBI Bookshelf page of the chapter: its current text, figures, and terms of use'),
    lastUpdated: z
      .string()
      .optional()
      .describe(
        'When the returned text says it was last updated or revised, whichever is later, as an ISO date to the precision deposited. Absent when it gives neither.',
      ),
  })
  .describe(
    'The book an NCBI Bookshelf chapter belongs to. Present when the text is such a chapter, absent on every article.',
  );

export const PmcArticleSchema = z
  .object({
    source: z
      .literal('pmc')
      .describe(
        'Structured sections from publisher XML: JATS for an article, whether from NCBI PMC or Europe PMC, and its book form, BITS, for an NCBI Bookshelf chapter',
      ),
    viaSource: z
      .enum(['pmc', 'europepmc'])
      .describe(
        'Which layer produced the XML: `pmc` for NCBI PMC EFetch (db=pmc), `europepmc` for Europe PMC, as `fullTextXML` for an article and `bookXML` for an NCBI Bookshelf chapter. Every path returns the same shape; the discriminator records origin for observability and license attribution.',
      ),
    book: BookSchema.optional(),
    pmcId: z
      .string()
      .optional()
      .describe(
        'PMC ID — present for NCBI PMC records and Europe PMC entries that have a PMC counterpart. Absent for EPMC-only records like preprints and NCBI Bookshelf chapters; use `epmcId` in that case.',
      ),
    pmcUrl: z.string().optional().describe('PMC URL — derived from `pmcId` when present'),
    pdfUrl: z
      .string()
      .optional()
      .describe(
        "Direct download link for the article's PDF in PMC's open-data bucket, for the version of the article returned here. Absent when PMC lists no PDF there, as for author manuscripts and articles outside its open-access subset, or when the article's files could not be checked, which `notice` says.",
      ),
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
        "The reuse statements the article's JATS deposits, from NCBI PMC and Europe PMC alike: one entry per `<license>` in its article-meta `<permissions>`, in document order. Figure and table permissions are not included. Relayed as deposited, never interpreted. Absent when the article-meta carries no `<license>`. For an NCBI Bookshelf chapter, the license stated on the chapter, else the one on its book; absent when neither states one, which does not make the text free to reuse.",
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
        'Article sections: the body, then the back matter, each in source order — acknowledgments, notes and declarations, footnotes, glossary, appendices, then the notes a publisher places in the front matter, such as a data availability statement, and last the acknowledgments and the statements on funding, competing interests, author contributions, data availability, or ethics that only the article metadata holds. A back-matter element with no heading of its own is titled by its kind, such as `Footnotes`, `Notes`, or `Appendix`, whatever its subject, so a funding statement can read `Notes`. A metadata statement is titled by the heading it prints, else by what it is on, such as `Funding Statement` or `Acknowledgments and Funding`.',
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
        'Every figure and supplementary file the article carries, in document order — from the body and from `<floats-group>`, `<back>` and appendices alike. A supplementary item that holds several files is one entry per file. A file linked from several places is one entry, under the section of the item that describes it, else of its first link, and a `sections` filter that selects any section linking it keeps it. Two items that name different things in one file, such as `Table S1` and `Table S2`, are both returned. Each figure or item lifted from a section, body or back matter, leaves a `[Figure: <label>]` or `[Supplementary: <label>]` marker at its position in the section text, so reading order survives the lift. One inside another, such as a figure supplement or the source data in a figure caption, follows the item that holds it and leaves no marker in the section text, and a link in a sentence leaves its own words there instead. Absent when the article deposits none, when `includeAssets` is false, or when a `sections` filter left none standing.',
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
    'Structured full text of an article, or of an NCBI Bookshelf chapter, which carries `book`. `viaSource` records whether it came from NCBI PMC or Europe PMC.',
  );

export const TierOutcomeSchema = z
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
    "Per-tier outcome. not-attempted: the tier did not run — it is not configured, it could not apply to this id, or the tool call's deadline left it no time; `detail` says which. miss: tier returned no record. no-fulltext: EPMC indexed the record but publishes no full text for it. no-body: the tier returned a record with front matter and abstract but no body sections, or a whole NCBI Bookshelf book's title pages and table of contents, so the chain continued. When `detail` concerns an NCBI Bookshelf record, it ends with the page to read it at. no-doi: the DOI lookup ran and this record has none, so Unpaywall could not be queried. doi-lookup-failed: the DOI lookup itself errored, so whether a DOI exists is unknown and Unpaywall was never reached — retry the request, unless `detail` shows NCBI refused it (such as HTTP 400), which a retry repeats. no-oa: Unpaywall reports no open-access copy. fetch-failed: the OA copy did not download, or was larger than the 50 MiB read limit — `detail` says which. parse-failed: the OA copy downloaded, but extraction returned no text, failed, (HTML) ran past its 10 s deadline, or was stopped or never started because the tool call's deadline ran out — `detail` says which. service-error: tier service threw — an upstream failure, or Unpaywall refusing the address the server operator set in `UNPAYWALL_EMAIL`, which it does for every DOI until the operator changes it; `detail` says which. A tier whose upstream request the tool call's deadline cut reports its usual failure outcome, with the provider's `*_deadline_exceeded` reason leading `detail`.",
  );

export const TriedTierSchema = z
  .object({
    tier: z.enum(['pmc', 'europepmc', 'unpaywall']).describe('Which tier in the resolution chain'),
    outcome: TierOutcomeSchema,
    detail: z.string().optional().describe('Tier-specific context when available'),
  })
  .describe('One tier the resolution chain attempted, with its outcome');

export const UnpaywallArticleSchema = z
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
    triedTiers: z
      .array(TriedTierSchema)
      .optional()
      .describe(
        'What PMC and Europe PMC reported before this copy was fetched, in execution order. Present only when one of them failed, or Europe PMC returned no text for a record it marks open access, so the article may have structured text that this copy stands in for; after a `service-error`, repeating the call can return it. Absent when they answered and hold none, the ordinary fallback.',
      ),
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

export const ArticleSchema = z
  .discriminatedUnion('source', [PmcArticleSchema, UnpaywallArticleSchema])
  .describe(
    'Full-text article; shape depends on `source` (pmc = structured sections, unpaywall = best-effort)',
  );

/** A returned article of either shape — the unit the whole-response budget defers. */
export type FulltextArticle = z.infer<typeof ArticleSchema>;

export const UnavailableReasonSchema = z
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
    "Why no full text was returned — the most specific signal any tier that answered reported. not-found: upstream returned no record for this ID. no-pmc-fallback-disabled: every tier was skipped (`triedTiers` is all `not-attempted`) — typically because EPMC (`EUROPEPMC_ENABLED`) and Unpaywall (`UNPAYWALL_EMAIL`) are not configured, or because the tool call's deadline left them no time; each tier's `detail` says which. no-epmc-fulltext: EPMC indexed the record but publishes no full text for it. no-body: the record was retrieved but carries front matter and abstract only, with no body sections, or is a whole NCBI Bookshelf book, held as title pages and a table of contents — use `pubmed_fetch_articles` for the metadata. no-doi: the DOI lookup ran and this record has none, so Unpaywall could not be queried. doi-lookup-failed: the DOI lookup itself errored, so whether a DOI exists is unknown and Unpaywall was never reached; unlike no-doi this is not a settled answer — retry the request, unless the unpaywall tier `detail` shows NCBI refused it (such as HTTP 400), which a retry repeats. no-oa: Unpaywall has no OA copy. fetch-failed: the OA copy did not download, or was larger than the 50 MiB read limit — the unpaywall tier `detail` says which. parse-failed: the OA copy downloaded, but extraction returned no text, failed, (HTML) ran past its 10 s deadline, or was stopped or never started because the tool call's deadline ran out — the unpaywall tier `detail` says which. service-error: upstream server failure (threw, timed out, or returned malformed data), or Unpaywall refused the address the server operator set in `UNPAYWALL_EMAIL`, which it does for every DOI until the operator changes it — the tier `detail` says which. A reason never means the chain ran to completion — read `unqueriedTiers` for tiers this deployment has not configured, and `triedTiers` for a tier the tool call's deadline left no time to run.",
  );

export const UnqueriedTierSchema = z
  .enum(['europepmc', 'unpaywall'])
  .describe('A fallback tier this deployment has not configured');

export const UnavailableSchema = z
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
export type SectionLedgerEntry = z.infer<typeof TruncatedSubsectionSchema> & {
  subsections?: SectionLedgerEntry[] | undefined;
};

export const TruncatedArticleSchema = z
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
        "The dropped assets by name, in document order — each asset's label (a bare-number label led by its type, `Supplementary material 1`), else its `id`, else `asset <n>` for its position in the article. One that shares its name with another asset of the article has its file name after it, in parentheses. Contiguous for the same reason `omittedTableNames` is: admission stops at the first asset that did not fit rather than skipping ahead to a smaller one. Absent when none were dropped.",
      ),
  })
  .describe('Character accounting for one article the budget shortened');

export const TruncationSchema = z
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

export const DeferredSchema = z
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

export const OverLimitSchema = z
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
export const CappedSectionSchema = z
  .object({
    title: z.string().optional().describe('Section heading, when the section carries one'),
    label: z
      .string()
      .optional()
      .describe('Section label as printed (e.g. `2`), when the section carries one'),
  })
  .describe('One top-level section the cap left out');

export const SectionCapArticleSchema = z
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

export const SectionCapSchema = z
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
