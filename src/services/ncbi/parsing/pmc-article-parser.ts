/**
 * @fileoverview Parser for PMC full-text articles in JATS XML format.
 * Consumes the ordered tree shape from fast-xml-parser's `preserveOrder: true`
 * mode (see `pmc-xml-helpers.ts`) so that mixed-content elements — `<p>`,
 * `<abstract>`, `<title>` with inline `<italic>`, `<xref>`, `<sup>`, etc. —
 * read back in document order. Parsing in the default object shape scrambles
 * inline children and drops body sections for markup-heavy articles.
 * @module src/services/ncbi/parsing/pmc-article-parser
 */

import { pmcArticleUrl } from '../pmc-article-url.js';
import {
  type ParsedPmcArticle,
  type ParsedPmcAsset,
  type ParsedPmcAssetType,
  type ParsedPmcAuthor,
  type ParsedPmcJournal,
  type ParsedPmcNotice,
  type ParsedPmcReference,
  type ParsedPmcSection,
  type ParsedPmcTable,
  type ParsedPmcTableUnextractableReason,
  PMC_NOTICE_TYPES,
} from '../types.js';
import {
  assetPointer,
  fileNameOf,
  filesOf,
  INLINE_SUPPLEMENT_TAG,
  isLoneMedia,
  isSupplementFigure,
  type SupplementFile,
  supplementFiles,
} from './pmc-asset-files.js';
import { withoutRepeatedAssociatedData } from './pmc-associated-data.js';
import { extractFrontStatements } from './pmc-front-statements.js';
import {
  attrOf,
  CLOSING_PUNCTUATION,
  childrenOf,
  findAll,
  findAllDescendants,
  findOne,
  IDENTIFIER_TAGS,
  isMathTag,
  isTextNode,
  type JatsNode,
  type JatsNodeList,
  LIFTED_BLOCK_TAGS,
  linearMath,
  lineTextContent,
  rawTextContent,
  selectAlternative,
  TextAssembler,
  tagNameOf,
  textContent,
  textContentExcluding,
  textOf,
  withoutNodes,
} from './pmc-xml-helpers.js';
import {
  headingSubjects,
  headsEndMatter,
  sectionSubjects,
  subjectsAround,
} from './section-subjects.js';

/**
 * JATS block-level elements, which interrupt prose rather than reading inside
 * it. Membership decides *placement*, not representation: every one of these
 * flushes the prose run in progress and contributes at block position, whether
 * it renders (a `<list>`), lifts to its own field leaving a marker (a `<fig>`),
 * or contributes nothing (a `<table-wrap>`, already in `tables[]`). Anything not
 * named here is inline markup — `<italic>`, `<xref>`, `<sup>`,
 * `<inline-formula>` — and reads inside the sentence as it should.
 *
 * The set is the JATS block-display class rather than the tags observed in any
 * one draw: an element the walk does not enumerate degrades to flattened text at
 * block position, and getting it there is what stops the fusion. (#130)
 *
 * Membership governs only an element nested inside another. Every caller that
 * walks a container renders its children one at a time, so a direct `<sec>` or
 * `<body>` child already contributes at block position whether or not it is
 * named here; the live question per tag is what a paragraph-internal occurrence
 * should do. `address`, `related-article` and `related-object` are in the JATS
 * model both as display blocks and inline within a `<p>`, and they stay: a
 * wrong split costs a paragraph break with every character still present and in
 * order, while a wrong fusion fabricates adjacency the source never had, which
 * is the defect this walk exists to prevent — when a tag reads both ways,
 * splitting is the recoverable error.
 *
 * `<alternatives>` is the one element deliberately absent. It is a container
 * for equivalent renderings of a single object and never a block in its own
 * right, so its placement is whatever holds it: naming it here broke the
 * standard `<inline-formula><alternatives><tex-math/><mml:math/></alternatives>`
 * deposit out of the sentence it belonged to and split that sentence in two.
 * `<disp-formula>` and `<table-wrap>` resolve their own `<alternatives>`
 * children, and a `<fig>` is a block in its own right, so nothing depends on it
 * flushing the run. What it contributes is one of those renderings rather than
 * all of them — see `selectAlternative`. (#130, #135)
 */
const BLOCK_TAGS: ReadonlySet<string> = new Set([
  ...LIFTED_BLOCK_TAGS,
  'address',
  'array',
  'boxed-text',
  'chem-struct-wrap',
  'code',
  'def-list',
  'disp-formula',
  'disp-formula-group',
  'disp-quote',
  'fig-group',
  'graphic',
  'list',
  'media',
  'preformat',
  'ref-list',
  'related-article',
  'related-object',
  'speech',
  'statement',
  'table-wrap-group',
  'verse-group',
]);

/** True when a lifted block sits anywhere in this subtree. */
function containsLiftedBlock(node: JatsNode): boolean {
  return childrenOf(node).some(
    (child) => LIFTED_BLOCK_TAGS.has(tagNameOf(child) ?? '') || containsLiftedBlock(child),
  );
}

/**
 * True when a `<sec>` carried block content that was extracted into its own
 * field — a `<table-wrap>` or `<fig>` sitting beside its paragraphs, or nested
 * inside one.
 *
 * This is what separates a section emptied by the lift from one that never had
 * readable prose. The first is a real heading a reader needs in order to place
 * the table or figure that names it; the second is a structural wrapper — a
 * `<sec>` around a `<ref-list>`, say — which would arrive as a stray empty
 * "References" entry if every empty section survived. Only this section's own
 * children are considered: a `<table-wrap>` deeper down belongs to the nested
 * `<sec>` that holds it, and that section survives on its own account.
 * (#111, #116, #130)
 */
function hasLiftedBlockContent(sec: JatsNode): boolean {
  return childrenOf(sec).some((child) => {
    const tag = tagNameOf(child) ?? '';
    if (LIFTED_BLOCK_TAGS.has(tag)) return true;
    return tag === 'p' && containsLiftedBlock(child);
  });
}

// ─── Article IDs ────────────────────────────────────────────────────────────

function extractArticleId(
  articleMeta: JatsNode | undefined,
  pubIdType: string,
): string | undefined {
  if (!articleMeta) return;
  for (const idNode of findAll(articleMeta, 'article-id')) {
    if (attrOf(idNode, 'pub-id-type') === pubIdType) {
      return textContent(idNode) || undefined;
    }
  }
  return;
}

// ─── Authors & Affiliations ─────────────────────────────────────────────────

/** A `<contrib-group>` role naming people who are not authors, in any number or qualified (`issue-editors`). */
const NON_AUTHOR_GROUP_ROLE = /editor|reviewer|referee|translator/i;

/**
 * True for a `<contrib>` of `group` that is an author: `contrib-type="author"`,
 * or no type of its own in a group whose `content-type` names no other role.
 * JATS defines that attribute as the role every member shares, and Europe PMC's
 * converted copies move each `contrib-type` up to it, so an academic editor
 * arrives untyped in a `content-type="editor"` group (PMC10707391). It takes any
 * text, so a role this doesn't know (`author-group`, `section`) leaves the
 * members authors rather than emptying the list. Editors, reviewers and every
 * other typed contributor are not authors, and neither they nor their
 * affiliations reach the output.
 */
function isAuthorContrib(contrib: JatsNode, group: JatsNode): boolean {
  const contribType = attrOf(contrib, 'contrib-type');
  if (contribType) return contribType === 'author';
  return !NON_AUTHOR_GROUP_ROLE.test(attrOf(group, 'content-type') ?? '');
}

/**
 * What a `<collab>` holds besides its name: the member list consortium deposits
 * nest inside it (6,349 `<contrib>`s in PMC8084355), footnote markers and notes
 * (`COV-BOOST study group<xref>‡</xref>`), and the contact, affiliation, and role
 * elements JATS allows there. Read as name text, any of them runs into it. (#251)
 */
const COLLAB_NON_NAME_TAGS: ReadonlySet<string> = new Set([
  'address',
  'aff',
  'aff-alternatives',
  'author-comment',
  'bio',
  'contrib-group',
  'email',
  'fn',
  'role',
  'xref',
]);

/**
 * Extract authors from a single `<contrib-group>` node. Non-author contributors
 * are skipped. A name part the deposit lacks is omitted; a `<suffix>` is kept
 * verbatim (`IV`, never rewritten to `4th`). (#226) A `<collab>` contributes its
 * own name only — its nested members and footnote markers are left out, and a
 * collab with no name of its own yields no author. (#251)
 */
export function extractJatsAuthors(contribGroup: JatsNode | undefined): ParsedPmcAuthor[] {
  if (!contribGroup) return [];

  const authors: ParsedPmcAuthor[] = [];
  for (const contrib of findAll(contribGroup, 'contrib')) {
    if (!isAuthorContrib(contrib, contribGroup)) continue;

    const collab = findOne(contrib, 'collab');
    if (collab) {
      const collectiveName = textContentExcluding(collab, COLLAB_NON_NAME_TAGS);
      if (collectiveName) authors.push({ collectiveName });
      continue;
    }

    const nameNode = findOne(contrib, 'name');
    if (nameNode) {
      const lastName = textContent(findOne(nameNode, 'surname')) || undefined;
      const givenNames = textContent(findOne(nameNode, 'given-names')) || undefined;
      const suffix = textContent(findOne(nameNode, 'suffix')) || undefined;
      authors.push({
        ...(lastName && { lastName }),
        ...(givenNames && { givenNames }),
        ...(suffix && { suffix }),
      });
    }
  }

  return authors;
}

/**
 * Every `<aff>` in the front matter, in document order: directly under
 * `<article-meta>`, inside a `<contrib-group>`, or inside one `<contrib>` of it.
 * Most deposits put them under `<contrib-group>` — 131 articles of a
 * 187-article draw carried theirs only there — and reading `<article-meta>`
 * alone returned none for those. Some deposits repeat one affiliation as a separate
 * `<aff>` in every `<contrib>` it applies to; the text is reported once. (#196)
 *
 * An affiliation belongs to the authors only: an `<aff>` inside a non-author
 * `<contrib>` (PMC10666927's reviewing editors), and one directly under a
 * `<contrib-group>` that holds no author, are left out, as those contributors are
 * left out of `authors`. A group mixing authors and others keeps its direct
 * `<aff>`s.
 */
function extractAffiliations(articleMeta: JatsNode | undefined): string[] {
  if (!articleMeta) return [];
  const affs: JatsNode[] = [];
  for (const child of childrenOf(articleMeta)) {
    const tag = tagNameOf(child);
    if (tag === 'aff') affs.push(child);
    if (tag !== 'contrib-group') continue;
    const contribs = findAll(child, 'contrib');
    const holdsAuthor =
      contribs.length === 0 || contribs.some((contrib) => isAuthorContrib(contrib, child));
    for (const member of childrenOf(child)) {
      const memberTag = tagNameOf(member);
      if (memberTag === 'aff' && holdsAuthor) affs.push(member);
      else if (memberTag === 'contrib' && isAuthorContrib(member, child)) {
        affs.push(...findAll(member, 'aff'));
      }
    }
  }
  return [...new Set(affs.map(textContent).filter(Boolean))];
}

// ─── Journal & Publication Date ─────────────────────────────────────────────

function extractJournal(
  journalMeta: JatsNode | undefined,
  articleMeta: JatsNode | undefined,
): ParsedPmcJournal | undefined {
  if (!journalMeta) return;

  const titleGroup = findOne(journalMeta, 'journal-title-group');
  const title =
    textContent(findOne(titleGroup, 'journal-title')) ||
    textContent(findOne(journalMeta, 'journal-title')) ||
    undefined;

  const firstIssn = findAll(journalMeta, 'issn')[0];
  const issn = firstIssn ? textContent(firstIssn) || undefined : undefined;

  const volume = articleMeta ? textContent(findOne(articleMeta, 'volume')) || undefined : undefined;
  const issue = articleMeta ? textContent(findOne(articleMeta, 'issue')) || undefined : undefined;
  const fpage = articleMeta ? textContent(findOne(articleMeta, 'fpage')) : '';
  const lpage = articleMeta ? textContent(findOne(articleMeta, 'lpage')) : '';
  const pages = fpage && lpage ? `${fpage}-${lpage}` : fpage || undefined;
  // Article number for the roughly half of PMC deposits that carry
  // <elocation-id> and no <fpage>. Distinct from pages, never a stand-in for it.
  const elocationId = articleMeta
    ? textContent(findOne(articleMeta, 'elocation-id')) || undefined
    : undefined;

  if (!title && !issn && !volume && !issue && !pages && !elocationId) return;

  return {
    ...(title && { title }),
    ...(issn && { issn }),
    ...(volume && { volume }),
    ...(issue && { issue }),
    ...(pages && { pages }),
    ...(elocationId && { elocationId }),
  };
}

function extractPubDate(
  articleMeta: JatsNode | undefined,
): { day?: string; month?: string; year?: string } | undefined {
  if (!articleMeta) return;

  const dates = findAll(articleMeta, 'pub-date');
  if (dates.length === 0) return;

  const preferred =
    dates.find((d) => attrOf(d, 'pub-type') === 'epub') ??
    dates.find((d) => attrOf(d, 'pub-type') === 'ppub') ??
    dates.find((d) => attrOf(d, 'date-type') === 'pub') ??
    dates[0];

  if (!preferred) return;

  const year = textContent(findOne(preferred, 'year')) || undefined;
  if (!year) return;

  const month = textContent(findOne(preferred, 'month')) || undefined;
  const day = textContent(findOne(preferred, 'day')) || undefined;
  return {
    year,
    ...(month && { month }),
    ...(day && { day }),
  };
}

// ─── Abstract & Keywords ────────────────────────────────────────────────────

/** Closing punctuation a deposited section title can already end in. */
const TERMINAL_PUNCTUATION_RE = /[:.?!]$/;

/**
 * Read the article's own abstract.
 *
 * JATS permits several `<abstract>` elements under `<article-meta>`,
 * distinguished by `@abstract-type`, and publishers routinely deposit a
 * graphical abstract, author highlights or an executive summary alongside the
 * real one — 21 of 68 records in a validation draw carry more than one, and in
 * 4 of those the first is not the untyped element. The untyped one is the
 * article's own abstract, so it is preferred and a typed one used only when the
 * record deposits nothing else, mirroring the ladder {@link extractPubDate}
 * applies to `<pub-date>`. (#134)
 *
 * Content is read through the same flow walk the body uses, so a `<fig>` in an
 * abstract leaves its marker and its caption reaches `assets[]` alone —
 * {@link extractPmcAssets} already walks `<front>` — instead of concatenating
 * into the prose, and a `<list>` renders as list lines rather than a token run.
 * A section that opens with a list starts it on the line below its
 * `Title:` heading. (#202)
 *
 * A structured abstract is read child by child in source order: each `<sec>`
 * as `Title: text`, and each run of content outside any `<sec>` as an untitled
 * section reads — its statements space-joined, a blank line between it and the
 * sections around it. A lead paragraph before the first section therefore
 * opens the abstract as a paragraph of its own above the first `Title:` line.
 * Springer deposits the whole abstract that way, ahead of a "Supplementary
 * Information" section (PMC11281965), and reading the `<sec>`s alone returned
 * that notice as the abstract. (#204)
 *
 * A section title deposited with its own closing punctuation (`Background:`,
 * `Study Design.`, `What is known?`) keeps it in place of the added colon. (#205)
 *
 * CloudPMC-converted Europe PMC copies emit `<sec sec-type="kwd-group">` inside
 * `<abstract>` instead of a `<kwd-group>`. Those sections belong to
 * {@link extractKeywords} and are filtered out before checking whether the
 * abstract is structured, so unstructured abstracts stay unstructured and an
 * abstract holding only converted keywords returns `undefined`. (#342)
 */
function extractAbstract(articleMeta: JatsNode | undefined): string | undefined {
  if (!articleMeta) return;

  const abstracts = findAll(articleMeta, 'abstract');
  const abstractNode = abstracts.find((node) => !attrOf(node, 'abstract-type')) ?? abstracts[0];
  if (!abstractNode) return;

  const children = childrenOf(abstractNode).filter((child) => !isConvertedKeywordSection(child));
  if (!children.some((child) => tagNameOf(child) === 'sec')) {
    return abstractProse(children).text || undefined;
  }

  const parts: string[] = [];
  let outside: JatsNodeList = [];
  const addOutside = () => {
    const { text } = abstractProse(outside);
    if (text) parts.push(text);
    outside = [];
  };
  for (const child of children) {
    if (tagNameOf(child) !== 'sec') {
      outside.push(child);
      continue;
    }
    addOutside();
    const title = textContent(findOne(child, 'title'));
    const { ownLineFirst, text } = abstractProse(childrenOf(child));
    const heading = TERMINAL_PUNCTUATION_RE.test(title) ? title : `${title}:`;
    if (title && text) parts.push(`${heading}${ownLineFirst ? '\n' : ' '}${text}`);
    else if (text) parts.push(text);
  }
  addOutside();
  return parts.join('\n\n').trim() || undefined;
}

/**
 * The prose of a run of abstract content — an `<abstract>`'s or a `<sec>`'s
 * children, or what an abstract holds outside its sections — leaving out the
 * `<title>` and `<label>` the caller reports separately or not at all.
 * Statements are space-joined — the spacing the paragraph-only read this
 * replaces already produced, so a record depositing one untyped abstract of
 * plain `<p>`s comes back byte-identical.
 *
 * A list reads on lines of its own, as it does in a body section: a blank line
 * rather than a space separates it from the statement before and after it, so
 * neither its first item runs onto the text before it nor its last item onto
 * the heading or sentence after it (PMC8533648). A delimited box does the same,
 * so its `[Box]` and `[End of box]` lines stand alone. `ownLineFirst` reports
 * either on the first line, which the caller starts below the section's
 * heading (PMC10869376). (#202, #210)
 *
 * A run of {@link BULLET_STATEMENT} paragraphs — a "Key points" section a
 * deposit writes as `<p>• …</p>` rather than as a `<list>` — lays out the same
 * way: one paragraph per line with its bullet kept, set apart from the
 * statements around it by a blank line, and the first below the heading
 * (PMC10799778). (#218)
 */
function abstractProse(nodes: JatsNodeList): { ownLineFirst: boolean; text: string } {
  const prose = nodes.filter((node) => {
    const tag = tagNameOf(node);
    return tag !== 'title' && tag !== 'label';
  });
  const blocks = flowParts(prose, STATEMENT_BLOCK_TAGS);
  const bullet = blocks.map((block) => !block.ownLineFirst && BULLET_STATEMENT.test(block.text));
  let text = '';
  for (const [i, block] of blocks.entries()) {
    const previous = blocks[i - 1];
    if (previous) {
      const blankLine = previous.ownLineLast || block.ownLineFirst || bullet[i - 1] !== bullet[i];
      text += blankLine ? '\n\n' : bullet[i] ? '\n' : ' ';
    }
    text += block.text;
  }
  return { ownLineFirst: (blocks[0]?.ownLineFirst ?? false) || (bullet[0] ?? false), text };
}

/**
 * A statement deposited as a bullet point: its text opens with a bullet
 * character — `•` U+2022, `‣` U+2023, `⁃` U+2043 or `◦` U+25E6 — and carries
 * text after it. Characters that open a paragraph with another meaning stay
 * out: `·` and `∙` (multiplication), `*` and daggers (footnote marks), hyphens
 * and dashes (minus signs, ranges), `■` (an end-of-proof mark). (#218)
 */
const BULLET_STATEMENT = /^[•‣⁃◦]\s*\S/;

/**
 * True for the `<sec sec-type="kwd-group">` element CloudPMC emits on Europe PMC
 * converted copies in place of `<kwd-group>` — inside `<abstract>` when the
 * article carries one, or inside `<front>/<notes notes-type="article-notes">`
 * when it does not. (#342)
 */
function isConvertedKeywordSection(node: JatsNode): boolean {
  return tagNameOf(node) === 'sec' && attrOf(node, 'sec-type') === 'kwd-group';
}

/**
 * Plain-text keyword heading stripped when a converted `<sec sec-type="kwd-group">`
 * paragraph carries no leading `<bold>…:</bold>` label. (#342)
 */
const CONVERTED_KEYWORDS_PREFIX = /^(?:author\s+)?key\s*words?\s*:\s*/i;

/**
 * Parse keywords out of one `<p>` in a CloudPMC-converted `<sec sec-type="kwd-group">`.
 * Drops a leading `<bold>` whose trimmed text ends with `:` (covering publisher
 * headings such as `Keywords:`, `Key words:`, `Author Keywords:`), else strips a
 * plain-text {@link CONVERTED_KEYWORDS_PREFIX}. Inline markup flattens through
 * {@link textContent}; splits on `;` when present so internal commas survive,
 * else on `/,\s+/` so unspaced chemical commas (`1,2-propanediol`) stay intact. (#342)
 */
function parseConvertedKeywordParagraph(p: JatsNode): string[] {
  const children = childrenOf(p);
  const firstIndex = children.findIndex((child) =>
    isTextNode(child) ? textOf(child).trim() !== '' : true,
  );
  if (firstIndex === -1) return [];

  const first = children[firstIndex];
  const hasBoldLabel =
    first !== undefined && tagNameOf(first) === 'bold' && textContent(first).endsWith(':');
  const raw = hasBoldLabel
    ? textContent(children.slice(firstIndex + 1))
    : textContent(children).replace(CONVERTED_KEYWORDS_PREFIX, '');
  if (!raw) return [];

  const parts = raw.includes(';')
    ? raw.split(';')
    : (raw.endsWith(',') ? raw.slice(0, -1) : raw).split(/,\s+/);
  return parts.map((part) => part.trim()).filter(Boolean);
}

/**
 * Extract keywords from `<article-meta>/<kwd-group>/<kwd>`. When none exist,
 * fall back to CloudPMC-converted `<sec sec-type="kwd-group">` children of
 * `<article-meta>/<abstract>` and `<front>/<notes notes-type="article-notes">`
 * in document order. (#342)
 */
function extractKeywords(articleMeta: JatsNode | undefined, front: JatsNode | undefined): string[] {
  const keywords: string[] = [];
  if (articleMeta) {
    for (const group of findAll(articleMeta, 'kwd-group')) {
      for (const kwd of findAll(group, 'kwd')) {
        const text = textContent(kwd);
        if (text) keywords.push(text);
      }
    }
  }
  if (keywords.length > 0 || !front) return keywords;

  const convertedSections: JatsNode[] = [];
  for (const child of childrenOf(front)) {
    const tag = tagNameOf(child);
    if (tag === 'article-meta') {
      for (const abstractNode of findAll(child, 'abstract')) {
        convertedSections.push(...childrenOf(abstractNode).filter(isConvertedKeywordSection));
      }
    } else if (tag === 'notes' && attrOf(child, 'notes-type') === 'article-notes') {
      convertedSections.push(...childrenOf(child).filter(isConvertedKeywordSection));
    }
  }
  for (const sec of convertedSections) {
    for (const p of findAll(sec, 'p')) {
      keywords.push(...parseConvertedKeywordParagraph(p));
    }
  }
  return keywords;
}

// ─── Block Rendering ────────────────────────────────────────────────────────

/** Indent one nesting level of a `<list>`/`<def-list>` nested in a `<list-item>`. */
const NESTED_LIST_INDENT = '  ';

/**
 * A finished block of flow text. `ownLineFirst` / `ownLineLast` mark a block
 * whose first / last line must stand on a line of its own — a list line (a
 * `<list>` or `<def-list>`, or a container such as a `<p>` that opens or closes
 * with one) or a delimited box's `[Box]` / `[End of box]` line — which an
 * abstract's statement join reads instead of running it onto the statement
 * beside it (see {@link abstractProse}). (#202, #210)
 */
interface FlowBlock {
  ownLineFirst: boolean;
  ownLineLast: boolean;
  text: string;
}

/** A {@link FlowBlock} whose edges both stand on their own lines (`ownLines`), or neither does. */
const flowBlock = (text: string, ownLines = false): FlowBlock => ({
  text,
  ownLineFirst: ownLines,
  ownLineLast: ownLines,
});

/** A prose run under construction plus the finished blocks emitted before it. */
interface Flow {
  out: FlowBlock[];
  run: TextAssembler;
}

/** Close the prose run in progress, discarding it when it holds only whitespace. */
function flushRun(flow: Flow): void {
  const text = flow.run.toString().replace(/\s+/g, ' ').trim();
  if (text) flow.out.push(flowBlock(text));
  flow.run = new TextAssembler();
}

/**
 * Walk a mixed-content child list, accumulating inline text into a prose run and
 * emitting every block-level element at its own document position instead.
 *
 * The recursion through non-block elements is what makes the split reliable: a
 * `<fig>` nested two elements deep inside a `<p>` still flushes the sentence
 * before it rather than being flattened into the middle of one. Inline markup —
 * `<italic>`, `<xref>`, `<sup>` — is transparent here and reads in place, which
 * is the behavior {@link textContent} already gave paragraphs. (#130)
 *
 * `blockTags` names what interrupts the run: {@link BLOCK_TAGS} for article
 * prose, {@link STATEMENT_BLOCK_TAGS} for a container whose `<title>` and `<p>`
 * children are separate statements rather than one continuous sentence.
 *
 * `<tex-math>`, MathML `<math>`, `<alternatives>` and the {@link IDENTIFIER_TAGS}
 * are the elements whose text is not the concatenation of their subtree, so
 * this walk defers to the shared rule rather than reading their children one at
 * a time: a `<tex-math>` contributes its LaTeX document body via
 * `rawTextContent`, a `<math>` its TeX-style linear form via `linearMath`
 * wherever it sits — an inline formula or directly in a `<p>` — an
 * `<alternatives>` re-enters this walk with its single chosen child, which keeps
 * a `<disp-formula>` found there at block position, and an `<institution-id>`
 * in a funding statement contributes nothing. (#135, #207, #208) A citation
 * element ({@link CITATION_TAGS}) reads as the reference list renders it (see
 * {@link renderCitation}). (#340)
 *
 * The run is a {@link TextAssembler}, so prose follows the separator rules every
 * other text field does: a `<break/>`, an inline `<fn>` or a `<label>` beside its
 * text reads as one space rather than fusing the words on either side, a run of
 * `<xref>` markers with nothing between them reads `[1,2,3,4]`, and a line break
 * between a formula — or any element — and the period after it is dropped:
 * `L<0.`, not `L<0 .`. A `<tex-math>` or `<math>` is opened and closed on the
 * run like any element, so that rule sees it. (#185, #197, #225)
 *
 * `parentTag` names the element `nodes` are the children of, where it is one a
 * `<media>` can be the content of; {@link renderBlock} reads it. (#387)
 */
function walkFlow(
  nodes: JatsNodeList,
  flow: Flow,
  blockTags: ReadonlySet<string>,
  parentTag?: string,
): void {
  for (const node of nodes) {
    if (isTextNode(node)) {
      flow.run.text(textOf(node));
      continue;
    }
    const tag = tagNameOf(node) ?? '';
    if (IDENTIFIER_TAGS.has(tag)) continue;
    if (tag === 'alternatives') {
      const chosen = selectAlternative(node);
      if (chosen) walkFlow([chosen], flow, blockTags, tag);
      continue;
    }
    if (tag === 'tex-math' || isMathTag(tag)) {
      flow.run.open(tag);
      flow.run.text(tag === 'tex-math' ? rawTextContent(node) : linearMath(node));
      flow.run.close(tag);
      continue;
    }
    if (CITATION_TAGS.has(tag)) {
      flow.run.open(tag);
      flow.run.text(renderCitation(node));
      flow.run.close(tag);
      continue;
    }
    if (blockTags.has(tag)) {
      flushRun(flow);
      const block = renderBlock(node, parentTag);
      if (block.text) flow.out.push(block);
      continue;
    }
    flow.run.open(tag);
    walkFlow(childrenOf(node), flow, blockTags, tag);
    flow.run.close(tag);
  }
}

/** Ordered blocks contributed by one `<p>` — or any other flow container — with their list edges. */
function flowParts(
  nodes: JatsNodeList,
  blockTags: ReadonlySet<string> = BLOCK_TAGS,
  parentTag?: string,
): FlowBlock[] {
  const flow: Flow = { out: [], run: new TextAssembler() };
  walkFlow(nodes, flow, blockTags, parentTag);
  flushRun(flow);
  return flow.out;
}

/** Ordered text blocks contributed by one `<p>` — or any other flow container. */
function flowBlocks(nodes: JatsNodeList, blockTags: ReadonlySet<string> = BLOCK_TAGS): string[] {
  return flowParts(nodes, blockTags).map((block) => block.text);
}

/**
 * Block tags for a container whose `<title>` and `<p>` children each carry a
 * statement of their own — a `<caption>`, an `<abstract>`, an abstract `<sec>`.
 * Their children carry no punctuation between them, so the concatenating read
 * ran a caption's title straight into its first sentence
 * (`…observational constraints6.Cloud susceptibilities…`, 60 of 342 captions in
 * a 68-record draw) and would run two sibling paragraphs together. Only a
 * `<title>` or `<p>` boundary separates: inline markup between two text runs
 * stays transparent, so `Expression of <italic>NF1</italic> across 12 tissues.`
 * still reads as one sentence. (#111, #130, #134)
 */
const STATEMENT_BLOCK_TAGS: ReadonlySet<string> = new Set([...BLOCK_TAGS, 'title', 'p']);

/** A `<caption>`'s title and paragraphs, each rendered as section prose is, space-joined. */
function renderCaption(caption: JatsNode | undefined): string | undefined {
  if (!caption) return;
  return flowBlocks(childrenOf(caption), STATEMENT_BLOCK_TAGS).join(' ') || undefined;
}

/**
 * Render one block element as the text it contributes to the enclosing section.
 *
 * The default arm is the point of the dispatch: an element this parser does not
 * enumerate degrades to its flattened text at block position rather than to
 * silence, and never lands inside a neighbouring sentence. `<table-wrap>`,
 * `<fig>` and `<supplementary-material>` are carried by `tables[]` / `assets[]`,
 * so the first contributes nothing and the other two leave a marker where they
 * sat; `<ref-list>` is carried by `references[]` and likewise contributes
 * nothing, which is what keeps a `<sec>` that only wraps one from surviving as
 * an empty "References" heading. (#116, #130)
 *
 * A `<media>` that links a supplementary file by itself is an asset too, and one that
 * is the content of the element it sits in, `parentTag`, is not: that one keeps its
 * label and caption in the text. (#387)
 *
 * A `<list>`, `<def-list>` or `<array>`, and a delimited `<boxed-text>`, stand on
 * lines of their own at both edges; a container read through the default arm
 * takes the edges of its first and last blocks. (#202, #206, #210)
 */
function renderBlock(node: JatsNode, parentTag?: string): FlowBlock {
  const tag = tagNameOf(node);
  switch (tag) {
    case 'table-wrap':
    case 'ref-list':
      return flowBlock('');
    case 'fig':
    case 'supplementary-material':
      return flowBlock(assetMarker(node));
    case 'list':
      return flowBlock(renderList(node, 0), true);
    case 'def-list':
      return flowBlock(renderDefList(node, 0), true);
    case 'array':
      return flowBlock(renderArray(node), true);
    case 'disp-quote':
      return flowBlock(renderDispQuote(node));
    case 'boxed-text':
      return flowBlock(renderFloatingBox(node), true);
    case 'preformat':
      return flowBlock(renderPreformat(node));
    case 'disp-formula':
      return flowBlock(renderDispFormula(node));
    default: {
      if (tag === 'media' && isLoneMedia(node, parentTag)) return flowBlock(assetMarker(node));
      const blocks = flowParts(childrenOf(node), BLOCK_TAGS, tag);
      return {
        text: blocks.map((block) => block.text).join('\n\n'),
        ownLineFirst: blocks[0]?.ownLineFirst ?? false,
        ownLineLast: blocks.at(-1)?.ownLineLast ?? false,
      };
    }
  }
}

/**
 * An asset's display label: its own `<label>`, else one the deposit hung on the
 * pointer. Shared by {@link assetMarker} and the readers of each asset so the marker
 * left in the section text and the `label` reported in `assets[]` cannot
 * disagree — the tool layer removes the marker by rebuilding it from that label,
 * so a label resolved one way here and another way there strands the marker in
 * the prose under `includeAssets: false`. That is also why the delimiter is
 * stripped here rather than at render (see {@link floatLabel}). (#130, #240)
 */
function assetLabel(node: JatsNode): string | undefined {
  return floatLabel(findOne(node, 'label')) ?? floatLabel(findOne(assetPointer(node), 'label'));
}

/** Delimiters a deposit may print after a table or asset label. */
const LABEL_DELIMITERS: ReadonlySet<string> = new Set(['.', '|', ':']);

/**
 * A table or asset `<label>`'s text without the one delimiter some deposits
 * print after it — `Table 1.`, `Figure 1 |`, `Figure 1:` read `Table 1`,
 * `Figure 1`. Every surface that names the item puts its own punctuation after
 * the label: a heading's ` — ` before the caption, a list's `, `, a notice's
 * closing period, which read `Table 2..` with the delimiter kept. Only the last
 * character goes, so an internal one stays (`Fig. 1.` reads `Fig. 1`). A label
 * that is nothing but a delimiter reads as no label. Reference labels are not
 * read here and keep their printed form (#209). (#240)
 */
function floatLabel(label: JatsNode | undefined): string | undefined {
  return withoutDelimiter(textContent(label)) || undefined;
}

/** `text` without one trailing {@link LABEL_DELIMITERS} character. */
function withoutDelimiter(text: string): string {
  return LABEL_DELIMITERS.has(text.at(-1) ?? '') ? text.slice(0, -1).trimEnd() : text;
}

/**
 * The marker a lifted asset leaves at the position it occupied. Prose refers to
 * figures and supplements by label far more often than to tables, so removing
 * the anchor while leaving every `<xref>` pointing at it would cost more than
 * the ~18 characters the marker spends. A supplementary item leaves one, however
 * many files it holds. (#130)
 */
function assetMarker(node: JatsNode): string {
  const isFigure = tagNameOf(node) === 'fig' && !isSupplementFigure(node);
  return markerText(isFigure ? 'figure' : 'supplementary-material', assetLabel(node));
}

/** The marker of an asset of this type and label, as the tool builds it again to remove it. */
function markerText(assetType: ParsedPmcAssetType, label: string | undefined): string {
  const kind = assetType === 'figure' ? 'Figure' : 'Supplementary';
  return label ? `[${kind}: ${label}]` : `[${kind}]`;
}

/**
 * Render a `<list>`: `@list-type` picks the item marker (`order` numbers,
 * `simple` leaves the item bare, everything else bullets), the optional
 * `<title>` takes a line of its own above the items, and a `<list>` or
 * `<def-list>` nested inside a `<list-item>` — both in the JATS content model —
 * indents one level per depth. (#130)
 *
 * Publishers nest a sub-list either as a child of the `<list-item>` or inside
 * the item's `<p>` (PMC12892673), and both render the same way: below the
 * item's line, one level deeper. Read as paragraph flow instead, the inner
 * list's first item ran onto its parent's line. The item's `<p>` is split at
 * the lists it holds, so the item reads in document order: prose before the
 * first nested list stays on the item's line, and prose after one — the rest
 * of that `<p>` or a later `<p>` — keeps its place below the list on a line of
 * its own, one level deeper, rather than running onto the last nested item
 * (PMC8533647) or moving above the list onto the item's line. An item whose
 * text all follows its nested list still prints its marker, alone on the
 * item's line, so that text stays under its own item rather than reading as
 * the item before it; an item holding nothing but a nested list prints no line
 * of its own. (#200, #203)
 *
 * A `simple` list prints no marker of its own, so an item's `<label>` is its
 * only numbering and leads the item's line (`1. Cereals …`); dropping it lost
 * the source numbering of every labeled simple list. Other list types print
 * their own marker and leave the label out. (#185)
 *
 * `withTitle: false` leaves the title out, for a list whose title has become
 * the heading of the section it forms (see {@link extractBodySections}).
 */
function renderList(list: JatsNode, depth: number, withTitle = true): string {
  const pad = NESTED_LIST_INDENT.repeat(depth);
  const listType = attrOf(list, 'list-type');
  const lines: string[] = [];

  const title = withTitle ? textContent(findOne(list, 'title')) : '';
  if (title) lines.push(`${pad}${title}`);

  let ordinal = 0;
  for (const item of findAll(list, 'list-item')) {
    ordinal += 1;
    const marker = listType === 'simple' ? '' : listType === 'order' ? `${ordinal}. ` : '- ';
    const parts: string[] = [];
    const nested: string[] = [];
    /** Prose read after a nested list, kept below that list. */
    let after: string[] | undefined;
    let proseAfter = false;
    const flushAfter = () => {
      const text = after?.filter(Boolean).join(' ');
      if (!text) return;
      nested.push(`${pad}${NESTED_LIST_INDENT}${text}`);
      proseAfter = true;
    };
    const addNested = (block: string) => {
      flushAfter();
      nested.push(block);
      after = [];
    };
    for (const child of childrenOf(item)) {
      const tag = tagNameOf(child);
      if (tag === 'label') {
        if (listType === 'simple' && parts.length === 0) parts.push(textContent(child));
        continue;
      }
      // A `<p>` is read child by child, so a list inside it splits its prose;
      // any other child is one unit, itself a nested list or not.
      let prose: JatsNodeList = [];
      for (const node of tag === 'p' ? childrenOf(child) : [child]) {
        const inner = renderNestedList(node, depth + 1);
        if (inner === undefined) {
          prose.push(node);
          continue;
        }
        (after ?? parts).push(...flowBlocks(prose));
        prose = [];
        addNested(inner);
      }
      (after ?? parts).push(...flowBlocks(prose));
    }
    flushAfter();
    const text = parts.filter(Boolean).join(' ');
    if (text) lines.push(`${pad}${marker}${text}`);
    else if (proseAfter && marker) lines.push(`${pad}${marker.trimEnd()}`);
    for (const block of nested) if (block) lines.push(block);
  }

  return lines.join('\n');
}

/** A `<list>` or `<def-list>` rendered at `depth`; undefined for any other node. (#200) */
function renderNestedList(node: JatsNode, depth: number): string | undefined {
  const tag = tagNameOf(node);
  if (tag === 'list') return renderList(node, depth);
  if (tag === 'def-list') return renderDefList(node, depth);
  return;
}

/**
 * Render a `<def-list>`: its title on a line of its own, then
 * `- term — definition` per item. `withTitle: false` leaves the title out, as
 * {@link renderList} does.
 */
function renderDefList(defList: JatsNode, depth: number, withTitle = true): string {
  const pad = NESTED_LIST_INDENT.repeat(depth);
  const lines: string[] = [];

  const title = withTitle ? textContent(findOne(defList, 'title')) : '';
  if (title) lines.push(`${pad}${title}`);

  for (const item of findAll(defList, 'def-item')) {
    const term = textContent(findOne(item, 'term'));
    const definition = textContent(findOne(item, 'def'));
    const entry = [term, definition].filter(Boolean).join(' — ');
    if (entry) lines.push(`${pad}- ${entry}`);
  }

  return lines.join('\n');
}

/**
 * Render an `<array>` — tabular material with no caption of its own, such as a
 * glossary's grid of abbreviations — one row per line, its cells joined the way
 * {@link renderDefList} joins a term to its definition:
 * `- RSNA — Radiological Society of North America`. Read as flow, every cell ran
 * into the next (`RSNARadiological Society of North AmericaRT-PCR…`). (#206)
 */
function renderArray(array: JatsNode): string {
  const lines: string[] = [];
  for (const row of findAllDescendants(array, 'tr')) {
    const cells = childrenOf(row)
      .filter((cell) => {
        const tag = tagNameOf(cell);
        return tag === 'td' || tag === 'th';
      })
      .map((cell) => textContent(cell))
      .filter(Boolean);
    if (cells.length > 0) lines.push(`- ${cells.join(' — ')}`);
  }
  return lines.join('\n');
}

/** Render a `<disp-quote>`: every line quoted, its `<attrib>` as a trailing attribution line. */
function renderDispQuote(quote: JatsNode): string {
  const lines: string[] = [];
  for (const child of childrenOf(quote)) {
    if (tagNameOf(child) === 'attrib') continue;
    for (const block of flowBlocks([child])) {
      for (const line of block.split('\n')) lines.push(`> ${line}`);
    }
  }
  const attrib = textContent(findOne(quote, 'attrib'));
  if (attrib) lines.push(`> — ${attrib}`);
  return lines.join('\n');
}

/**
 * Render a `<boxed-text>` by flattening it. Almost every one is a section
 * container rather than a captioned box — 13 of the 14 in a 68-record draw carry
 * `<sec>` children and nothing else — so rendering it as a caption plus
 * paragraphs would drop the nested headings entirely. (#130)
 *
 * The `<caption>`'s `<title>` and `<p>`s are statements of their own and render
 * as separate blocks, never run together. (#169)
 *
 * `withTitle: false` leaves out the `<caption>`'s `<title>` — the box's title in
 * the JATS content model — for a box whose title has become the heading of the
 * section it forms (see {@link extractBodySections}). `withLabel: false` leaves
 * out its `<label>`, for a box whose label {@link renderFloatingBox} names it by.
 */
function renderBoxedText(
  boxedText: JatsNode,
  { withLabel = true, withTitle = true }: { withLabel?: boolean; withTitle?: boolean } = {},
): string {
  const blocks: string[] = [];
  for (const child of childrenOf(boxedText)) {
    const tag = tagNameOf(child);
    if (tag === 'sec') blocks.push(...flattenSec(child));
    else if (tag === 'caption') {
      const parts = childrenOf(child).filter((c) => withTitle || tagNameOf(c) !== 'title');
      blocks.push(...flowBlocks(parts, STATEMENT_BLOCK_TAGS));
    } else if (withLabel || tag !== 'label') blocks.push(...sectionBlocks(child));
  }
  return blocks.join('\n\n');
}

/** The line that closes a {@link renderFloatingBox} box. */
const BOX_END = '[End of box]';

/**
 * Render a `<boxed-text>` that sits in the body flow — a "Box 1", a highlights
 * panel, a sidebar — set apart from the prose around it. Read as plain
 * paragraphs, nothing marked where the box ended, so the body text after it
 * read as part of the box (PMC10666927). The box opens with a line naming it by
 * its label and `<caption>` title (`[Box: Box 1. Virtual unconference format]`,
 * or `[Box]` when it carries neither), its content follows as
 * {@link renderBoxedText} reads it, and {@link BOX_END} closes it. A box with no
 * readable content — a lone `<graphic>` — keeps only its opening line when it
 * is named, and renders nothing when it is not. (#210)
 *
 * A box that forms a section of its own (see {@link extractBodySections})
 * needs none of this: its title is the section heading, and the next heading
 * ends it.
 */
function renderFloatingBox(boxedText: JatsNode): string {
  const label = textContent(findOne(boxedText, 'label'));
  const title = textContent(findOne(findOne(boxedText, 'caption'), 'title'));
  const heading = [label, title].filter(Boolean).join(' ');
  const opening = heading ? `[Box: ${heading}]` : '[Box]';
  const content = renderBoxedText(boxedText, { withLabel: false, withTitle: false });
  if (!content) return heading ? opening : '';
  return [opening, content, BOX_END].join('\n\n');
}

/**
 * A `<sec>` subtree as flat text blocks: each heading on its own line above its
 * prose, descendants following in document order. Used where a section has no
 * node of its own to live in — inside a `<boxed-text>` — mirroring how the tool
 * layer flattens sections past the depth its schema carries.
 */
function flattenSec(sec: JatsNode): string[] {
  const title = textContent(findOne(sec, 'title'));
  const label = textContent(findOne(sec, 'label'));
  const heading = title ? (label ? `${label} ${title}` : title) : '';

  const blocks: string[] = [];
  const nested: string[] = [];
  for (const child of childrenOf(sec)) {
    const tag = tagNameOf(child);
    if (tag === 'title' || tag === 'label') continue;
    if (tag === 'sec') nested.push(...flattenSec(child));
    else blocks.push(...sectionBlocks(child));
  }

  const head = [heading, blocks.join('\n\n')].filter(Boolean).join('\n');
  return [...(head ? [head] : []), ...nested];
}

/**
 * Render a `<preformat>` as a fenced block, read raw. It carries
 * `xml:space="preserve"` and, in legacy deposits, the whole article as OCR text
 * whose meaning lives in its line breaks and column spacing — {@link textContent}
 * collapses both. Only the surrounding whitespace is trimmed, which is the XML
 * indentation the element was serialized with rather than content. (#130)
 *
 * The fence is one backtick longer than the longest backtick run in the content,
 * and never shorter than three: a fence closes only on a run at least as long
 * as the one that opened it, so no line of the content can close it early and
 * spill the rest of the block out as prose. (#255)
 */
function renderPreformat(preformat: JatsNode): string {
  const raw = rawTextContent(preformat).trim();
  if (!raw) return '';
  const fence = '`'.repeat(Math.max(3, longestBacktickRun(raw) + 1));
  return `${fence}\n${raw}\n${fence}`;
}

/** Length of the longest run of consecutive backticks in `text`. */
function longestBacktickRun(text: string): number {
  let longest = 0;
  let run = 0;
  for (let i = 0; i < text.length; i++) {
    run = text.charCodeAt(i) === 0x60 ? run + 1 : 0;
    if (run > longest) longest = run;
  }
  return longest;
}

/** Children of a `<disp-formula>` that are not its fallback text. */
const DISP_FORMULA_NON_BODY: ReadonlySet<string> = new Set(['label', 'graphic', 'media']);

/**
 * Render a `<disp-formula>`: its label, then a `<tex-math>` where the deposit
 * carries one (directly or under `<alternatives>`) and the content's text
 * otherwise — usually `<mml:math>`, which is 69 of the 78 formulae in a
 * 68-record draw against 3 for `<tex-math>`. A graphic-only deposit has no
 * fallback text and contributes nothing at all rather than a bare label on an
 * otherwise empty line. (#130)
 *
 * A `<tex-math>` contributes only the expression between `\begin{document}` and
 * `\end{document}`; `textContent` applies that rule, so the LaTeX preamble
 * publishers wrap around every formula never reaches the rendered line. (#135)
 * A MathML `<math>` reads in the TeX-style linear form `textContent` gives it
 * (`(L & M \\ M^{T} & N)<0`), so a formula keeps its scripts and matrix cells
 * whichever notation the deposit carries. (#207)
 */
function renderDispFormula(formula: JatsNode): string {
  const texMath =
    findOne(formula, 'tex-math') ?? findOne(findOne(formula, 'alternatives'), 'tex-math');
  const body = textContent(texMath) || textContentExcluding(formula, DISP_FORMULA_NON_BODY);
  if (!body) return '';
  const label = textContent(findOne(formula, 'label'));
  return [label, body].filter(Boolean).join(' ');
}

// ─── Body Sections ──────────────────────────────────────────────────────────

/**
 * The section each element was read into, filled as the sections are built and
 * read by {@link collectSectioned} to name the sections around a table or asset.
 */
type SectionNodes = Map<JatsNode, ParsedPmcSection>;

/**
 * Extract body sections from a `<body>` node, walking children in document order.
 * Consecutive bare `<p>` siblings — and any block element sitting directly under
 * `<body>` — are collected into an untitled section so articles with mixed
 * structure (direct paragraphs + trailing `<sec>`, common in
 * manuscript-submitted PMC deposits) preserve their main text.
 *
 * A `<body>` whose whole content is one block and no `<sec>` therefore yields a
 * section carrying that block's text, rather than the empty list the tool layer
 * reads as an article with no body at all. Legacy
 * `<preformat preformat-type="pmc-ocr-text">` deposits, which put the entire
 * article in one such element, are the case that matters. (#130)
 *
 * A body-level block that carries a title of its own — a `<def-list>` or
 * `<list>` `<title>`, a `<boxed-text>` `<caption>` title — forms a section of
 * its own under that title, and the title leaves the block's text. PMC13546078
 * opens its `<body>` with its abbreviations `<def-list>` this way; reporting it
 * as an untitled section left `content[]` with no heading to separate the list
 * from the abstract above it. Untitled blocks on either side of it are not its
 * content and stay in untitled sections of their own. (#148)
 */
export function extractBodySections(
  body: JatsNode | undefined,
  nodes: SectionNodes = new Map(),
): ParsedPmcSection[] {
  return body ? extractSections(childrenOf(body), false, nodes) : [];
}

/**
 * Extract back-matter sections from a `<back>` node: every child but
 * `<ref-list>` — which `references[]` carries — and `<back>`'s own label and
 * title, in source order. Each back-matter element is read as a `<sec>` is (see
 * {@link BACK_SECTION_TAGS}), taking the title its element names when it carries
 * neither a title nor a label (see {@link BACK_MATTER_TITLES}). (#206)
 */
function extractBackSections(back: JatsNode | undefined, nodes: SectionNodes): ParsedPmcSection[] {
  return back ? extractSections(childrenOf(back), true, nodes) : [];
}

/**
 * True for a section a publisher places in `<front>`, after `<article-meta>`: a
 * `<notes>`, as PLOS's Data Availability statement, an ASM publisher's note, a
 * Frontiers research-topic line or a Wiley self-citation, and the titled abbreviations
 * `<def-list>` JACC's journals deposit there (PMC10774765). Europe PMC's own
 * `notes-type="article-notes"` wrapper, which holds the history dates and keywords it
 * adds to a converted deposit, is not article content and is not one. (#340)
 */
function isPublisherFrontSection(node: JatsNode): boolean {
  const tag = tagNameOf(node);
  if (tag === 'notes') return attrOf(node, 'notes-type') !== 'article-notes';
  return tag === 'def-list' && ownBlockTitle(node) !== undefined;
}

/**
 * Extract a section from each publisher section in `<front>` (see {@link
 * isPublisherFrontSection}), read as the same element in back matter is: a `<notes>`
 * titled by its `<title>`, else `Notes`, the back-matter elements inside it
 * subsections. The parser returns them after the `<back>` sections, so every filter,
 * slice and budget downstream treats them as back matter. (#340)
 */
function extractFrontSections(
  front: JatsNode | undefined,
  nodes: SectionNodes,
): ParsedPmcSection[] {
  return front
    ? extractSections(childrenOf(front).filter(isPublisherFrontSection), true, nodes)
    : [];
}

/**
 * Read the children of `<body>` — or, with `back`, of `<back>` — into sections,
 * in document order. {@link extractBodySections} states the rules; back matter
 * adds its own section elements and skips `<back>`'s label and title.
 */
function extractSections(
  children: JatsNodeList,
  back: boolean,
  nodes: SectionNodes,
): ParsedPmcSection[] {
  const sections: ParsedPmcSection[] = [];
  let pendingBlocks: string[] = [];

  const flushPending = () => {
    if (pendingBlocks.length > 0) {
      sections.push({ text: pendingBlocks.join('\n\n') });
      pendingBlocks = [];
    }
  };

  for (const child of children) {
    const nested = nestedSections(child, back, nodes);
    if (nested) {
      flushPending();
      sections.push(...nested);
      continue;
    }
    if (back && SECTION_META_TAGS.has(tagNameOf(child) ?? '')) continue;
    const title = ownBlockTitle(child);
    if (title) {
      flushPending();
      const subjects = sectionSubjects(child, title);
      const section = {
        title,
        ...(subjects && { subjects }),
        text: renderBlockWithoutTitle(child),
      };
      nodes.set(child, section);
      sections.push(section);
      continue;
    }
    pendingBlocks.push(...sectionBlocks(child));
  }
  flushPending();

  return sections;
}

// ─── Back Matter ────────────────────────────────────────────────────────────

/**
 * Back-matter elements read as sections, each mapped to the title it goes by
 * when it carries neither a `<title>` nor a `<label>`. Most `<fn-group>`s carry
 * neither, and without a title a section renders as `untitled section` where no
 * `sections` filter term can reach it. The title names the element, not a fact
 * about the article; Europe PMC titles the same `<fn-group>` `Footnotes` when it
 * moves back matter into `<body>`. A labelled element takes no fallback, so an
 * `Appendix A` label never reads `Appendix Appendix A`. (#206)
 */
const BACK_MATTER_TITLES: ReadonlyMap<string, string> = new Map([
  ['ack', 'Acknowledgments'],
  ['app', 'Appendix'],
  ['bio', 'Biography'],
  ['fn-group', 'Footnotes'],
  ['glossary', 'Glossary'],
  ['notes', 'Notes'],
]);

/**
 * Elements that form a section of their own in back matter: `<sec>`,
 * `<app-group>`, and each element {@link BACK_MATTER_TITLES} names. One nested in
 * another is a subsection, as a `<sec>` in a `<sec>` is, so a Springer
 * `Declarations` `<notes>` keeps its inner notes' titles out of its text. In
 * `<body>` only a `<sec>` forms one: a `<notes>` or `<fn-group>` closing a body
 * `<sec>` stays that section's text, as it always read — a `<fn-group>` one
 * paragraph per footnote, as in back matter (see {@link sectionBlocks}). (#206,
 * #229)
 */
const BACK_SECTION_TAGS: ReadonlySet<string> = new Set([
  'sec',
  'app-group',
  ...BACK_MATTER_TITLES.keys(),
]);

/**
 * True for an `<app-group>` with neither a title nor a label. It has no heading
 * to give a section, so its children are read as if they sat in `<back>`: its
 * `<app>`s stand as sections in its place, and the paragraphs, lists or figures
 * JATS lets it carry ahead of them form an untitled section rather than being
 * dropped. (#206)
 */
function isHeadlessAppGroup(node: JatsNode): boolean {
  return (
    tagNameOf(node) === 'app-group' &&
    !textContent(findOne(node, 'title')) &&
    !textContent(findOne(node, 'label'))
  );
}

/**
 * The sections `node` forms where it sits among a section's children, or among
 * `<body>`'s or `<back>`'s: a `<sec>` anywhere, and in back matter each element
 * of {@link BACK_SECTION_TAGS} — a headless `<app-group>` by way of its
 * children (see {@link isHeadlessAppGroup}). Undefined for anything that is
 * section content instead. `inBodySection` is what {@link sectionSubjects} reads
 * it as. (#206, #379)
 */
function nestedSections(
  node: JatsNode,
  back: boolean,
  nodes: SectionNodes,
  inBodySection = false,
): ParsedPmcSection[] | undefined {
  const tag = tagNameOf(node) ?? '';
  if (tag !== 'sec' && !(back && BACK_SECTION_TAGS.has(tag))) return;
  if (isHeadlessAppGroup(node)) return extractSections(childrenOf(node), back, nodes);
  const section = extractSection(node, back, nodes, inBodySection);
  if (!section) return [];
  nodes.set(node, section);
  return [section];
}

/**
 * The title a back-matter element with neither a `<title>` nor a `<label>` goes
 * by (see {@link BACK_MATTER_TITLES}); undefined for every other element, a
 * `<sec>` included. (#206)
 */
function fallbackTitle(node: JatsNode): string | undefined {
  if (textContent(findOne(node, 'label'))) return;
  return BACK_MATTER_TITLES.get(tagNameOf(node) ?? '');
}

/**
 * The paragraphs of a `<fn>` that stands as a block — in back matter, or in a
 * body `<sec>`, `<boxed-text>` or `<fn-group>` (see {@link sectionBlocks}): each
 * `<p>`, and each block one holds, on its own, with the footnote's `<label>`
 * leading the first. Read as one run, a footnote whose heading sits in a `<p>`
 * of its own fused that heading into the statement after it (`Competing
 * interests The authors declare…`), the fusion a titled `<notes>` is kept from.
 * (#206, #229)
 */
function footnoteParagraphs(fn: JatsNode): string[] {
  const label = textContent(findOne(fn, 'label'));
  const [first, ...rest] = flowBlocks(
    childrenOf(fn).filter((child) => tagNameOf(child) !== 'label'),
    STATEMENT_BLOCK_TAGS,
  );
  if (first === undefined) return label ? [label] : [];
  return [label ? `${label} ${first}` : first, ...rest];
}

/**
 * The text blocks one child of a section contributes — of a `<sec>`, of
 * `<body>`, of a `<boxed-text>` or of a `<sec>` one flattens. A `<fn>` reads as
 * {@link footnoteParagraphs} reads it, and so does each `<fn>` of a
 * `<fn-group>`, the group's own `<title>` a paragraph ahead of them; anything
 * else is flow text. Europe PMC moves back matter into `<body>` as
 * `<sec sec-type="fn-group"><fn-group>…`, and read as flow text there a group's
 * footnotes ran into one paragraph where the PMC tier, reading the same group
 * from `<back>`, returned one per statement. A `<fn>` inside a `<p>` is no child
 * here and still reads inside its sentence. (#229)
 */
function sectionBlocks(child: JatsNode): string[] {
  switch (tagNameOf(child)) {
    case 'fn':
      return footnoteParagraphs(child);
    case 'fn-group':
      return childrenOf(child).flatMap(sectionBlocks);
    default:
      return flowBlocks([child]);
  }
}

// ─── Section Reading ────────────────────────────────────────────────────────

/**
 * The title a block carries of its own, where the JATS content model puts one:
 * a direct `<title>` on a `<def-list>` or `<list>`, the `<caption>` title on a
 * `<boxed-text>`. Undefined for every other element. (#148)
 */
function ownBlockTitle(node: JatsNode): string | undefined {
  switch (tagNameOf(node)) {
    case 'def-list':
    case 'list':
      return textContent(findOne(node, 'title')) || undefined;
    case 'boxed-text':
      return textContent(findOne(findOne(node, 'caption'), 'title')) || undefined;
    default:
      return;
  }
}

/** A `<sec>`'s own metadata children, which carry no body content. */
const SECTION_META_TAGS: ReadonlySet<string> = new Set(['title', 'label']);

/**
 * The titled `<def-list>`, `<list>` or `<boxed-text>` an untitled `<sec>`
 * carries as its only content — its `<label>` and an empty `<title>` aside —
 * and that block's title. A `<sec>` holding nothing but its abbreviations list
 * (PMC12696417) is that list; the list's title is the section's title the way
 * a body-level block's is. Undefined for a `<sec>` with a title of its own or
 * any other content. (#148, #169)
 */
function loneTitledBlock(sec: JatsNode): { node: JatsNode; title: string } | undefined {
  if (textContent(findOne(sec, 'title'))) return;
  const content = childrenOf(sec).filter((child) =>
    isTextNode(child)
      ? textOf(child).trim() !== ''
      : !SECTION_META_TAGS.has(tagNameOf(child) ?? ''),
  );
  const [node] = content;
  if (content.length !== 1 || !node || isTextNode(node)) return;
  const title = ownBlockTitle(node);
  return title ? { node, title } : undefined;
}

/**
 * The title a `<sec>` — or a back-matter element read as one — goes by in the
 * output: its own `<title>`, else the one {@link loneTitledBlock} lifts, else
 * the one {@link fallbackTitle} names. {@link extractSection} titles the section
 * and {@link collectSectioned} names the tables and assets inside it from this
 * one rule, so a `sections` filter keeps them together. (#169, #206)
 */
function secTitle(sec: JatsNode): string | undefined {
  return textContent(findOne(sec, 'title')) || loneTitledBlock(sec)?.title || fallbackTitle(sec);
}

/** A block whose {@link ownBlockTitle} became its section's title, rendered without it. */
function renderBlockWithoutTitle(node: JatsNode): string {
  switch (tagNameOf(node)) {
    case 'def-list':
      return renderDefList(node, 0, false);
    case 'list':
      return renderList(node, 0, false);
    case 'boxed-text':
      return renderBoxedText(node, { withTitle: false });
    default:
      return renderBlock(node).text;
  }
}

/**
 * Read one `<sec>`, walking every child in document order. The first `<title>`
 * and `<label>` are the section's own metadata, a `<sec>` is a subsection, and
 * everything else — `<p>` and block elements alike — contributes text at the
 * position it occupies. Reading `<p>` and `<sec>` alone is what dropped a
 * section's lists, figures, formulae and boxed text outright. (#130)
 *
 * An untitled `<sec>` whose only content is a titled block takes that block's
 * title, and the block renders without it (see {@link loneTitledBlock}). (#169)
 *
 * With `back`, `sec` may be any back-matter element {@link nestedSections}
 * reads as a section: the back-matter elements among its children are
 * subsections too, and with neither a title nor a label it takes the title its
 * element names. Each child contributes its own block, so every `<fn>` of a
 * `<fn-group>` is a paragraph of its own, and each `<p>` inside one too — in
 * back matter and, for a `<fn-group>` that stays a body section's text, in
 * `<body>` alike (see {@link sectionBlocks}). (#206, #229)
 *
 * A section also carries what it is about, by its deposited title or else by its
 * type (see {@link sectionSubjects}) — never by the title its element names, which
 * says nothing of the content, but for an `<ack>`. A label is no title: the `sections` filter never
 * reads one, and ACS labels a note with its footnote symbol (`#`), so the type is
 * all that finds it. An `<app-group>` carries what its title names, and never a
 * type. (#374, #379)
 */
function extractSection(
  sec: JatsNode,
  back: boolean,
  nodes: SectionNodes,
  inBodySection = false,
): ParsedPmcSection | null {
  const lone = loneTitledBlock(sec);
  if (lone) {
    const label = textContent(findOne(sec, 'label')) || undefined;
    const subjects = sectionSubjects(sec, lone.title, inBodySection);
    return {
      title: lone.title,
      ...(label && { label }),
      ...(subjects && { subjects }),
      text: renderBlockWithoutTitle(lone.node),
    };
  }

  const ownTitle = findAll(sec, 'title')
    .map((node) => textContent(node))
    .find(Boolean);
  // What the sections inside this one are read as (see `sectionSubjects`).
  const holdsBodySections = !back && (ownTitle ? !headsEndMatter(ownTitle) : inBodySection);
  let label: string | undefined;
  const textParts: string[] = [];
  const subsections: ParsedPmcSection[] = [];

  for (const child of childrenOf(sec)) {
    const tag = tagNameOf(child);
    if (tag === 'title') continue;
    if (tag === 'label') {
      label ??= textContent(child) || undefined;
      continue;
    }
    const nested = nestedSections(child, back, nodes, holdsBodySections);
    if (nested) {
      subsections.push(...nested);
      continue;
    }
    textParts.push(...sectionBlocks(child));
  }
  const title = ownTitle ?? fallbackTitle(sec);
  const text = textParts.join('\n\n');
  let subjects =
    tagNameOf(sec) === 'app-group'
      ? ownTitle && headingSubjects(ownTitle)
      : sectionSubjects(sec, ownTitle, inBodySection);
  if (subjects && !text) {
    const inside = subsections.map((section) => section.subjects);
    subjects = subjectsAround(subjects, inside, ownTitle !== undefined);
  }

  // A section left empty *because* its block content was lifted into `tables[]`
  // survives as a heading-only entry: the heading is what places the table for a
  // reader, and dropping it also erased the section from a `sections` filter's
  // reach. A section that never carried prose still drops. (#111)
  if (!text && subsections.length === 0 && !hasLiftedBlockContent(sec)) return null;

  return {
    ...(title && { title }),
    ...(label && { label }),
    ...(subjects && { subjects }),
    text,
    ...(subsections.length > 0 && { subsections }),
  };
}

// ─── Tables ─────────────────────────────────────────────────────────────────

/**
 * Extract every `<table-wrap>` under `root` in document order — pass the
 * `<article>` node. A wrap that holds several `<table>`s is several consecutive
 * entries (see {@link parseTableWrap}).
 *
 * The walk covers the whole article rather than `<body>` alone: about a quarter
 * of real tables sit in `<floats-group>`, `<back>/<sec>`, `<table-wrap-group>`
 * or `<app-group>/<app>`, so a body-scoped extractor drops them. Each table
 * names the innermost enclosing section wherever that sits — a back-matter
 * `<sec>`, `<app>`, `<notes>` or `<fn-group>` counts, and naming it is the
 * reader's only positional cue there. Only a table inside no section at all,
 * such as a `<floats-group>` deposit, carries no section name. (#206)
 *
 * Only XHTML `<tr>`/`<td>`/`<th>` bodies are read. **Decision, not an
 * oversight:** across a 283-table survey of open-access records, 276 were XHTML,
 * 7 were graphic-only deposits and 0 used the CALS `<tgroup>` model. Graphic-only
 * and CALS bodies therefore take the unextractable path — returned with their
 * label and caption and a reason — rather than adding a second table model no
 * observed record needs. Revisit only if CALS shows up in the wild. (#111)
 */
export function extractPmcTables(
  root: JatsNode | undefined,
  nodes: SectionNodes = new Map(),
): ParsedPmcTable[] {
  if (!root) return [];
  const tables: ParsedPmcTable[] = [];
  collectSectioned(root, {}, nodes, tables, (child, tag, placement) =>
    tag === 'table-wrap'
      ? parseTableWrap(child, placement)
      : tag === 'fig'
        ? figureTables(child, placement)
        : [],
  );
  return tables;
}

/** Where a table or asset sits: the title it names, and every section around it. */
type SectionPlacement = Pick<ParsedPmcTable, 'enclosing' | 'sectionTitle'>;

/**
 * Walk a subtree in document order, collecting what `take` reads from each
 * element — nothing, for one it does not recognize — and carrying the title of
 * the innermost enclosing section down to it. An untitled `<sec>` keeps its
 * parent's title rather than dropping the reader's only positional cue, and an
 * element inside no section at all gets none.
 *
 * The walk goes on inside an element it has collected: eLife deposits a figure
 * supplement as `<fig><p><fig>` and a figure's source data as a
 * `<supplementary-material>` in its caption, and a supplement can hold source
 * data of its own (PMC9213002). Each follows the element that holds it.
 *
 * A section here is whatever {@link extractBodySections},
 * {@link extractBackSections} and {@link extractFrontSections} report as one, under
 * the title they report: a `<sec>` — and inside `<back>` or a publisher's front
 * `<notes>`, each back-matter element read as one — by {@link secTitle}, and a
 * titled block sitting directly in `<body>` or `<back>` by its own title — so a
 * figure in a titled body-level box names the box, and a `sections` filter on
 * the box keeps it. A `<sec>` inside a `<boxed-text>` is no section: the box
 * flattens it into its text (see {@link renderBoxedText}), so what sits in it
 * names the section the box belongs to. (#169, #206, #340)
 *
 * The sections themselves (see {@link SectionNodes}) go down with the title, but
 * add up instead of the innermost replacing the rest: a section the filter
 * selects is returned whole, with everything in the sections inside it. (#374)
 *
 * Shared by the table and asset walks so the section-title rule has one
 * definition and cannot drift between them.
 */
function collectSectioned<T>(
  node: JatsNode,
  placement: SectionPlacement,
  nodes: SectionNodes,
  out: T[],
  take: (
    child: JatsNode,
    tag: string,
    placement: SectionPlacement,
    parentTag: string | undefined,
  ) => T[],
  inBox = false,
  inBack = false,
): void {
  const parentTag = tagNameOf(node);
  const atTopLevel = parentTag === 'body' || parentTag === 'back';
  for (const child of childrenOf(node)) {
    const tag = tagNameOf(child);
    if (!tag) continue;
    out.push(...take(child, tag, placement, parentTag));
    const inFront = parentTag === 'front' && isPublisherFrontSection(child);
    const own = inBox
      ? undefined
      : tag === 'sec' || inFront || (inBack && BACK_SECTION_TAGS.has(tag))
        ? secTitle(child)
        : atTopLevel
          ? ownBlockTitle(child)
          : undefined;
    const section = nodes.get(child);
    collectSectioned(
      child,
      {
        ...placement,
        ...(own && { sectionTitle: own }),
        ...(section && { enclosing: [...(placement.enclosing ?? []), section] }),
      },
      nodes,
      out,
      take,
      inBox || tag === 'boxed-text',
      inBack || tag === 'back' || inFront,
    );
  }
}

/**
 * Read a `<table-wrap>` as one entry per `<table>` it holds, in source order,
 * each under the wrap's own id, label, caption and section. The parts differ in
 * column count and header rows, so no single grid could hold them.
 *
 * Several `<table>`s in one `<alternatives>` are parts too, not renderings of
 * one table: SAGE deposits a split table that way (PMC13815466 Table 1 holds
 * patients' characteristics, then microbiological data), and the other rendering
 * is a `<graphic>`. In 38 multi-table wraps compared cell by cell, no two
 * `<table>`s shared even half their cells.
 *
 * Every `<table-wrap-foot>` follows the last `<table>` in the deposits seen, with
 * nothing tying one to a part, so the footnotes go on the last entry rather than
 * repeating on each. A `<table>` with no rows adds nothing beside one that has
 * some, and a wrap with no rows at all is one entry that says why. (#362)
 */
function parseTableWrap(tableWrap: JatsNode, placement: SectionPlacement): ParsedPmcTable[] {
  const id = attrOf(tableWrap, 'id');
  const label = floatLabel(findOne(tableWrap, 'label'));
  const caption = renderCaption(findOne(tableWrap, 'caption'));
  const shared = {
    ...(id && { id }),
    ...(label && { label }),
    ...(caption && { caption }),
    ...placement,
  };
  // One line per footnote or paragraph: a footer is a list of statements, and a
  // marker run into the previous note (`…dose.*No patient…`) misattributes it. (#185)
  const footnotes = findAll(tableWrap, 'table-wrap-foot')
    .map((foot) => lineTextContent(foot))
    .filter(Boolean)
    .join('\n');

  const tables = childrenOf(tableWrap).flatMap((child) => {
    const tag = tagNameOf(child);
    if (tag === 'alternatives') return findAll(child, 'table');
    return tag === 'table' ? [child] : [];
  });
  const parts = tables.map(extractTableRows).filter((part) => part.rows.length > 0);

  if (parts.length === 0) {
    return [
      {
        ...shared,
        headerRowCount: 0,
        rows: [],
        ...(footnotes && { footnotes }),
        unextractableReason: classifyUnextractable(tableWrap, tables),
      },
    ];
  }
  return parts.map((part, i) => ({
    ...shared,
    ...part,
    ...(footnotes && i === parts.length - 1 && { footnotes }),
  }));
}

/**
 * The data tables a `<fig>` offers beside its image in `<alternatives>`, under the
 * figure's own id, label and caption: AHRQ's briefs on NCBI Bookshelf deposit a chart's
 * values there and nowhere else (PMID 29281227). A figure without one is no table.
 */
function figureTables(fig: JatsNode, placement: SectionPlacement): ParsedPmcTable[] {
  return parseTableWrap(fig, placement).filter((table) => !table.unextractableReason);
}

function classifyUnextractable(
  tableWrap: JatsNode,
  tables: JatsNode[],
): ParsedPmcTableUnextractableReason {
  if ([tableWrap, ...tables].some((node) => findOne(node, 'tgroup'))) return 'cals-tgroup';
  if (findOne(tableWrap, 'graphic') || findOne(findOne(tableWrap, 'alternatives'), 'graphic')) {
    return 'graphic-only';
  }
  return 'no-rows';
}

/**
 * Widest grid a single table row may occupy, and the ceiling every declared
 * span is clamped to. Real deposits are far narrower — the widest row observed
 * across a live sample was 15 columns — so this bounds a malformed or hostile
 * span rather than limiting any genuine table: `colspan="99999999"` costs a
 * bounded row instead of an unbounded allocation, and a `rowspan` that large
 * carries a bounded number of rows down. How many rows a table has is set by its
 * source `<tr>` elements and needs no cap of its own. (#111)
 */
export const MAX_TABLE_COLUMNS = 512;

/** A `colspan`/`rowspan` value, clamped to a sane grid. Anything unparseable is 1. */
function spanOf(cell: JatsNode, name: 'colspan' | 'rowspan'): number {
  const declared = Number.parseInt(attrOf(cell, name) ?? '', 10);
  if (!Number.isFinite(declared) || declared < 1) return 1;
  return Math.min(declared, MAX_TABLE_COLUMNS);
}

/** A cell still owed to the rows below it by a `rowspan`. */
interface RowspanCarry {
  remaining: number;
  value: string;
}

/**
 * Read an XHTML `<table>` into rows of cell text, expanding `colspan` and
 * `rowspan` so every entry in a row is one grid column.
 *
 * A cell covering N columns occupies N entries and one covering M rows occupies
 * its column in the M rows below it, repeating its text across the cells it
 * genuinely covers. Repeating is the honest flattening: the value belongs to
 * each of those positions, and a reader scanning a column finds it there. The
 * alternative — keeping the source cell count — leaves the column a value
 * belongs to unrecoverable downstream, so a renderer padding rows from the left
 * puts values under the wrong headers. (#111)
 *
 * Header rows are those in `<thead>` plus any leading row made entirely of
 * `<th>` in a table that declares no `<thead>`.
 */
function extractTableRows(table: JatsNode): { headerRowCount: number; rows: string[][] } {
  const parsed: { cells: string[]; header: boolean }[] = [];
  /** Live `rowspan` obligations, indexed by grid column. */
  const carried: (RowspanCarry | undefined)[] = [];

  /** Consume the carried cells sitting at and after `col`, contiguously. */
  const drainCarried = (row: string[], col: number): number => {
    let at = col;
    while (at < MAX_TABLE_COLUMNS) {
      const carry = carried[at];
      if (!carry) return at;
      row[at] = carry.value;
      carry.remaining -= 1;
      if (carry.remaining <= 0) carried[at] = undefined;
      at += 1;
    }
    return at;
  };

  const pushRow = (tr: JatsNode, inHead: boolean) => {
    const row: string[] = [];
    let col = 0;
    let sourceCells = 0;
    let allHeaderCells = true;

    for (const cell of childrenOf(tr)) {
      const tag = tagNameOf(cell);
      if (tag !== 'td' && tag !== 'th') continue;
      if (tag === 'td') allHeaderCells = false;
      sourceCells += 1;

      col = drainCarried(row, col);
      // `\n` wherever the cell breaks a line: `1.08<break/>2.44` is two values. (#185)
      const value = lineTextContent(cell);
      const rowspan = spanOf(cell, 'rowspan');
      const width = Math.min(spanOf(cell, 'colspan'), MAX_TABLE_COLUMNS - col);
      for (let i = 0; i < width; i++) {
        row[col] = value;
        if (rowspan > 1) carried[col] = { remaining: rowspan - 1, value };
        col += 1;
      }
    }

    // Carried cells past the last source cell still hold their columns. Walk out
    // to the rightmost live obligation so they land where they belong; the gaps
    // in between are columns this row genuinely left empty.
    const rightmost = carried.reduce((last, carry, i) => (carry ? i : last), -1);
    while (col <= rightmost) col = carried[col] ? drainCarried(row, col) : col + 1;

    if (sourceCells === 0) return;
    for (let i = 0; i < row.length; i++) row[i] ??= '';
    parsed.push({ cells: row, header: inHead || allHeaderCells });
  };

  for (const child of childrenOf(table)) {
    const tag = tagNameOf(child);
    if (tag === 'tr') pushRow(child, false);
    else if (tag === 'thead' || tag === 'tbody' || tag === 'tfoot') {
      for (const tr of findAll(child, 'tr')) pushRow(tr, tag === 'thead');
    }
  }

  let headerRowCount = 0;
  while (parsed[headerRowCount]?.header) headerRowCount++;

  return { headerRowCount, rows: parsed.map((row) => row.cells) };
}

// ─── Assets ─────────────────────────────────────────────────────────────────

/** One asset the walk found, before the links to one file are brought together. */
interface FoundAsset {
  asset: ParsedPmcAsset;
  /** A `<fig>` or `<supplementary-material>`, which describes its file where other elements only link one. */
  isItem: boolean;
  /** The marker it leaves in the text; absent for a link that reads in its sentence. */
  marker?: string;
}

/**
 * Extract every figure and supplementary file under `root` in document
 * order — pass the `<article>` node. One inside another follows it: over 50 eLife
 * articles, 406 of 793 figures sat in another figure.
 *
 * A `<fig>` is one figure, or the wrapper of a supplementary file (see
 * {@link isSupplementFigure}). A `<supplementary-material>` is one entry per file it
 * holds, and one without any is still an entry. A `<media>` or an
 * `<inline-supplementary-material>` that links a file outside both is one too, and a
 * file linked from several places comes back once (see {@link oneEntryPerFile}). (#387)
 *
 * Whole-article, for the reason the table walk is: 17% of figures and 23% of
 * supplementary material sit outside `<body>` entirely — `<floats-group>`
 * deposits, `<back>/<sec>` and `<app-group>/<app>` placements, and figures
 * hanging off the abstract in `<front>`. Each asset names the innermost
 * enclosing section wherever that sits — a back-matter element read as one
 * included — an untitled `<sec>` inheriting its parent's title, so the reader
 * keeps a positional cue; an asset inside no section at all carries no section
 * name. (#130, #206)
 */
export function extractPmcAssets(
  root: JatsNode | undefined,
  nodes: SectionNodes = new Map(),
): ParsedPmcAsset[] {
  if (!root) return [];
  const found: FoundAsset[] = [];
  /** The elements that are a file of the item around them, whose entry has it. */
  const held = new Set<JatsNode>();
  collectSectioned(root, {}, nodes, found, (child, tag, placement, parentTag) => {
    if (held.has(child)) return [];
    switch (tag) {
      case 'fig':
        return isSupplementFigure(child)
          ? [readLoneFile(child, placement)]
          : [{ asset: readFigure(child, placement), isItem: true, marker: assetMarker(child) }];
      case 'supplementary-material': {
        const files = supplementFiles(child);
        for (const { pointer, wrapper } of files) held.add(pointer).add(wrapper);
        const marker = assetMarker(child);
        return readSupplement(child, files, placement).map((asset) => ({
          asset,
          isItem: true,
          marker,
        }));
      }
      case 'media':
        return isLoneMedia(child, parentTag) ? [readLoneFile(child, placement)] : [];
      case INLINE_SUPPLEMENT_TAG:
        return readInlineLink(child, placement);
      default:
        return [];
    }
  });
  return oneEntryPerFile(found);
}

/** One `<fig>`, with the file its pointer names and the text its deposit describes it by. */
function readFigure(fig: JatsNode, placement: SectionPlacement): ParsedPmcAsset {
  const id = attrOf(fig, 'id');
  const pointer = assetPointer(fig);
  const href = fileNameOf(pointer);
  // `label?, caption?` are in the JATS content model of `<media>` and
  // `<graphic>` as well as of the asset element, and a common deposit style
  // hangs them there instead — 19 of 84 supplementary items in a 68-record draw
  // carry their caption on the `<media>` and nothing on the element itself.
  // Reading direct children alone returns a pointer with no text at all. The
  // asset's own label and caption win where it deposits them. (#130)
  const label = assetLabel(fig);
  const deposited =
    renderCaption(findOne(fig, 'caption')) ?? renderCaption(findOne(pointer, 'caption'));
  const notes = textBesideCaption(
    childrenOf(fig).filter((child) => FIGURE_NOTE_TAGS.has(tagNameOf(child) ?? '')),
  );
  const caption = joinText(deposited, notes);

  return {
    assetType: 'figure',
    ...(id && { id }),
    ...(label && { label }),
    ...(caption && { caption }),
    ...figureDescriptions(fig, pointer, [label, deposited ?? caption]),
    ...placement,
    ...(href && { href }),
  };
}

/**
 * One `<supplementary-material>` as an entry per file in `files`, or one entry when it
 * holds none. Each repeats the item's id, label, and section, as the parts of a split
 * table do.
 *
 * With one file, the caption is the item's own, else the one on its pointer, else the
 * item's `<p>`s: a `<p>` describes the file when nothing else does (PMC13815748), and
 * beside a caption it is publisher boilerplate repeating it (PMC13815254). (#130, #372)
 *
 * With several, what the item says of them all is followed by what it says of this one:
 * the statement that links it, or the words of the link where a statement links more than
 * one, then the pointer's own label and caption. ERS lists a paper's disclosures as ten
 * paragraphs of one item, a name and a link in each (PMC9488585). (#387)
 */
function readSupplement(
  item: JatsNode,
  files: readonly SupplementFile[],
  placement: SectionPlacement,
): ParsedPmcAsset[] {
  const id = attrOf(item, 'id');
  const itemLabel = floatLabel(findOne(item, 'label'));
  // The words of a link are part of the statement around it. Any other element that is
  // one of the files is left out, so none reads as a marker or as text of the item.
  const fileElements = new Set(
    files.map(({ wrapper }) => wrapper).filter((node) => tagNameOf(node) !== INLINE_SUPPLEMENT_TAG),
  );
  const withoutFiles = (statements: JatsNodeList) =>
    statements
      .filter((node) => !fileElements.has(node))
      .map((node) => withoutNodes(node, fileElements));
  const statements = childrenOf(findOne(item, 'caption') ?? {});
  const paragraphs = findAll(item, 'p');
  const inCaption = (nodes: JatsNodeList) =>
    flowBlocks(withoutFiles(nodes), STATEMENT_BLOCK_TAGS).join(' ');
  const inParagraphs = (nodes: JatsNodeList) => textBesideCaption(withoutFiles(nodes));

  const itemCaption = inCaption(statements);
  const entry = (pointer: JatsNode | undefined, caption: string): ParsedPmcAsset => {
    const label = itemLabel ?? floatLabel(findOne(pointer, 'label'));
    const href = fileNameOf(pointer) ?? fileNameOf(item);
    return {
      assetType: 'supplementary-material',
      ...(id && { id }),
      ...(label && { label }),
      ...(caption && { caption }),
      ...placement,
      ...(href && { href }),
    };
  };

  if (files.length <= 1) {
    const pointer = assetPointer(item);
    const pointerCaption = renderCaption(findOne(pointer, 'caption'));
    return [entry(pointer, itemCaption || (pointerCaption ?? inParagraphs(paragraphs)))];
  }

  const filesHeld = Map.groupBy(files, ({ holder }) => holder);
  const isShared = (node: JatsNode) => !filesHeld.has(node);
  const sharedCaption = inCaption(statements.filter(isShared));
  const sharedParagraphs = itemCaption ? '' : inParagraphs(paragraphs.filter(isShared));
  const captionStatements = new Set(statements);
  /** What each holder says, read once however many files it links. */
  const said = new Map(
    [...filesHeld.keys()].map((holder) => [
      holder,
      captionStatements.has(holder)
        ? inCaption([holder])
        : tagNameOf(holder) === 'p'
          ? inParagraphs([holder])
          : '',
    ]),
  );
  return files.map(({ holder, pointer }) => {
    const pointerCaption = renderCaption(findOne(pointer, 'caption'));
    const linksOthers = (filesHeld.get(holder)?.length ?? 0) > 1;
    const words = tagNameOf(pointer) === INLINE_SUPPLEMENT_TAG ? textContent(pointer) : '';
    return entry(
      pointer,
      joinText(
        sharedCaption || (pointerCaption ? '' : sharedParagraphs),
        (linksOthers && words) || said.get(holder),
        itemLabel && floatLabel(findOne(pointer, 'label')),
        pointerCaption,
      ),
    );
  });
}

/**
 * An element that links one supplementary file with no `<supplementary-material>` around
 * it, a `<media>` or a `<fig>` that only wraps one, by the id, label, and caption it
 * carries itself. (#387)
 */
function readLoneFile(node: JatsNode, placement: SectionPlacement): FoundAsset {
  const id = attrOf(node, 'id');
  const label = assetLabel(node);
  const caption = renderCaption(findOne(node, 'caption'));
  const href = fileNameOf(node) ?? fileNameOf(assetPointer(node));
  return {
    asset: {
      assetType: 'supplementary-material',
      ...(id && { id }),
      ...(label && { label }),
      ...(caption && { caption }),
      ...placement,
      ...(href && { href }),
    },
    isItem: false,
    marker: assetMarker(node),
  };
}

/**
 * A supplementary file linked from a sentence, labelled by the words of the link, which
 * stay in the sentence and leave no marker. Nothing for a link that names no file. (#387)
 */
function readInlineLink(link: JatsNode, placement: SectionPlacement): FoundAsset[] {
  const href = fileNameOf(link);
  if (!href) return [];
  const id = attrOf(link, 'id');
  const label = floatLabel(link);
  return [
    {
      asset: {
        assetType: 'supplementary-material',
        ...(id && { id }),
        ...(label && { label }),
        ...placement,
        href,
      },
      isItem: false,
    },
  ];
}

/** How much an asset's label and caption say, in characters. */
const describedBy = ({ asset }: FoundAsset): number =>
  (asset.label?.length ?? 0) + (asset.caption?.length ?? 0);

/**
 * `found` with each supplementary file once. A paper's text links a file its
 * supplementary list holds (PMC13178631), and some journals deposit one file as two
 * items (PMC12282423).
 *
 * The entry kept is the item that describes the file, or the first link when none does.
 * Of two items it is the one that says more, and two that name different things in one
 * file both stay (see {@link isSameItem}). An item with no label or caption takes those of a
 * link, and of several links the longest words are kept. Every section that links the file is
 * one the `sections` filter finds it by, and every marker left for it is kept to be removed
 * with it. A figure is never merged with an item, only with links to its file. (#387)
 */
function oneEntryPerFile(found: readonly FoundAsset[]): ParsedPmcAsset[] {
  const byFile = new Map<string, { kept: FoundAsset; others: FoundAsset[] }>();
  const merged = new Set<FoundAsset>();
  for (const next of found) {
    const { href } = next.asset;
    if (!href) continue;
    const file = byFile.get(href);
    if (!file) {
      byFile.set(href, { kept: next, others: [] });
      continue;
    }
    const { kept, others } = file;
    if (kept.isItem && next.isItem && !isSameItem(kept.asset, next.asset)) continue;
    const nextWins = next.isItem && (!kept.isItem || describedBy(next) > describedBy(kept));
    if (nextWins) file.kept = next;
    const dropped = nextWins ? kept : next;
    others.push(dropped);
    merged.add(dropped);
  }
  for (const { kept, others } of byFile.values()) if (others.length > 0) absorbLinks(kept, others);
  return found.filter((entry) => !merged.has(entry)).map(({ asset }) => asset);
}

/**
 * True for two supplementary items that describe one file, false for two that name
 * different things in it: by different labels, or by different captions and no label.
 */
function isSameItem(a: ParsedPmcAsset, b: ParsedPmcAsset): boolean {
  if (a.assetType === 'figure' || b.assetType === 'figure') return false;
  if (a.label || b.label) return !a.label || !b.label || a.label === b.label;
  return !a.caption || !b.caption || a.caption === b.caption;
}

/** Give `kept` what `others`, the other links to its file, add (see {@link oneEntryPerFile}). */
function absorbLinks(kept: FoundAsset, others: readonly FoundAsset[]): void {
  const { asset } = kept;
  const fullest = others.reduce((most, other) =>
    describedBy(other) > describedBy(most) ? other : most,
  );
  const says = describedBy(kept);
  if (says === 0 || (!kept.isItem && describedBy(fullest) > says)) {
    const { caption, label } = fullest.asset;
    delete asset.caption;
    delete asset.label;
    Object.assign(asset, label && { label }, caption && { caption });
  }
  const links = [kept, ...others];
  const enclosing = new Set(links.flatMap((link) => link.asset.enclosing ?? []));
  if (enclosing.size > 0) asset.enclosing = [...enclosing];
  const markers = new Set(links.flatMap((link) => link.marker ?? []));
  markers.delete(markerText(asset.assetType, asset.label));
  if (markers.size > 0) asset.otherMarkers = [...markers];
}

/** The parts that say something, one space between them. */
const joinText = (...parts: readonly (string | undefined)[]): string =>
  parts.filter(Boolean).join(' ');

/**
 * Direct children of a `<fig>` that carry caption text outside its `<caption>`: its
 * notes — sources, abbreviation keys, footnotes — deposited as `<attrib>`
 * (PMC13816120), as `<statement>` (PMC4715392), or by ACS as a `<p>` around an `<fn>`
 * (PMC13884711). They end the caption, or are the only one the figure has. (#372)
 */
const FIGURE_NOTE_TAGS: ReadonlySet<string> = new Set(['attrib', 'p', 'statement']);

/** Elements inside an asset's paragraphs that have an entry of their own, and so their text. */
const BESIDE_EXCLUDED_TAGS: ReadonlySet<string> = new Set([...LIFTED_BLOCK_TAGS, 'media']);

/**
 * The text of the children an asset carries beside its `<caption>`, in source order,
 * space-joined. A lifted block inside one is left out, marker included: eLife
 * nests a figure's supplements in its `<p>`s (PMC13249424), and some deposits
 * wrap several supplementary files the same way (PMC12699793), where a marker
 * would read as a caption nobody wrote. (#372)
 */
function textBesideCaption(children: JatsNodeList): string {
  return textContentExcluding(children, BESIDE_EXCLUDED_TAGS);
}

/**
 * A figure's alt text and long description, each read from the `<fig>`, else
 * from the pointer its `href` comes from — the order its label and caption
 * follow. Direct children only, so a nested figure keeps its own.
 *
 * Alt text that is only one of `repeated` — the label, or the whole caption —
 * is left out, case and one closing delimiter aside: Elsevier deposits the label
 * there (PMC6424015). Any other stub is returned as deposited. The
 * machine-generated mark is read off the texts returned, so it goes with an alt
 * text left out. (#372)
 */
function figureDescriptions(
  fig: JatsNode,
  pointer: JatsNode | undefined,
  repeated: readonly (string | undefined)[],
): Pick<ParsedPmcAsset, 'altText' | 'descriptionMachineGenerated' | 'longDescription'> {
  const read = (tag: string) =>
    [findOne(fig, tag), findOne(pointer, tag)].find((element) => textContent(element));
  const fold = (text: string) => withoutDelimiter(text).toLowerCase();

  const altElement = read('alt-text');
  const altFolded = fold(textContent(altElement));
  const alt = repeated.some((text) => text && fold(text) === altFolded) ? undefined : altElement;
  const long = read('long-desc');
  return {
    ...(alt && { altText: textContent(alt) }),
    ...(long && { longDescription: textContent(long) }),
    ...([alt, long].some(
      (element) => element && attrOf(element, 'content-type') === 'machine-generated',
    ) && { descriptionMachineGenerated: true }),
  };
}

// ─── References ─────────────────────────────────────────────────────────────

/**
 * Identifier type → human label, so an identifier in a rendered citation reads
 * as `PMID 37657419` rather than a bare number run. The type is a `<pub-id>`'s
 * `pub-id-type`, or the `ext-link-type` of the empty `<ext-link>` that replaces
 * it in Europe PMC's converted copies. (#352)
 */
const PUB_ID_LABELS: ReadonlyMap<string, string> = new Map([
  ['pmid', 'PMID'],
  ['doi', 'DOI'],
  ['pmcid', 'PMCID'],
]);

/**
 * A DOI as text prints it, bare or inside a link, up to the next whitespace.
 * Its registrant prefix has a bounded length, so each `10.` in a run of digits
 * and periods is read once.
 */
const PRINTED_DOI = /10\.\d{4}[\d.]{0,16}\/\S+/g;

/** A PMID or PMCID as text prints it, its type in front: `PMID: 8912763`, `PMCID PMC7489668`. */
const PRINTED_PMC_ID = /(pmid|pmcid) ?[:.]? ?(?:pmc)?(\d+)/g;

/** An ASCII character percent-encoded in a link, as `/`, `<` and `>` are in a DOI's. */
const PERCENT_ENCODED = /%[2-7][\da-f]/gi;

/**
 * The identifiers a rendered citation prints, in one spelling each: lowercase,
 * percent-decoded, a DOI without the punctuation that closes its sentence or the
 * `[doi]` tag PubMed prints after one.
 *
 * A DOI counts where it stands whole, so the start of a longer one is not it.
 * A PMID or PMCID counts only with its type in front: finding its digits proves
 * nothing, since a DOI can end in them (`10.1164/ajrccm.154.5.8912763`). (#352)
 */
function printedIds(citation: string): ReadonlySet<string> {
  const text = citation
    .replace(/\s+/g, ' ')
    .replace(PERCENT_ENCODED, (code) => String.fromCharCode(Number.parseInt(code.slice(1), 16)))
    .toLowerCase()
    .replaceAll('[doi]', ' ');
  const ids = new Set<string>();
  for (const [doi] of text.matchAll(PRINTED_DOI)) {
    let end = doi.length;
    while (CLOSING_PUNCTUATION.has(doi.charAt(end - 1))) end--;
    ids.add(doi.slice(0, end));
  }
  for (const [, type, digits] of text.matchAll(PRINTED_PMC_ID)) ids.add(`${type} ${digits}`);
  return ids;
}

/** True when `printed` holds the identifier in `labeled` (`DOI 10.1000/x`). */
function holdsId(printed: ReadonlySet<string>, labeled: string): boolean {
  const [id] = printedIds(labeled);
  return id !== undefined && printed.has(id);
}

/**
 * Render one `<person-group>` child — a `<name>`, `<collab>`, or `<etal>`. A
 * name reads `Surname Given`, then any `<suffix>` verbatim (`Miller ER III`); a
 * collab reads its own name, without nested members or footnote markers. (#251)
 */
function renderCitationName(node: JatsNode): string {
  const tag = tagNameOf(node);
  if (tag === 'name' || tag === 'string-name') {
    const surname = textContent(findOne(node, 'surname'));
    const given = textContent(findOne(node, 'given-names'));
    const name = [surname, given].filter(Boolean).join(' ');
    if (!name) return textContent(node);
    const suffix = textContent(findOne(node, 'suffix'));
    return suffix ? `${name} ${suffix}` : name;
  }
  if (tag === 'collab') return textContentExcluding(node, COLLAB_NON_NAME_TAGS);
  if (tag === 'etal') return 'et al.';
  return '';
}

/**
 * Render a structured `<element-citation>` as a readable, delimited string.
 * Its child elements carry no punctuation between them, so a flat
 * `textContent()` runs every field together (`DomanJ.L.…Cell18618…`). Walk the
 * direct children in document order, joining author names with `, ` and
 * labeling typed `<pub-id>`s ({@link PUB_ID_LABELS}), so the output reads as a
 * citation rather than a token run. (#69)
 *
 * Two field pairs are joined the way a citation prints them rather than by a
 * space, which read as two unrelated numbers: an `<fpage>` followed by its
 * `<lpage>` is a page range (`56–71`, `i1–i51`), and a `<volume>` followed by
 * its `<issue>` reads `16(1)`. Each token is kept verbatim. (#209)
 */
function renderElementCitation(node: JatsNode): string {
  const parts: string[] = [];
  /** The field element that contributed the last part; undefined after anything else. */
  let previous: string | undefined;
  for (const child of childrenOf(node)) {
    const tag = tagNameOf(child);
    if (tag === 'related-article' && isNoticeType(attrOf(child, 'related-article-type'))) {
      continue;
    }
    let part: string;
    if (tag === 'person-group') {
      part = childrenOf(child).map(renderCitationName).filter(Boolean).join(', ');
    } else if (tag === 'pub-id') {
      part = renderCitationId(attrOf(child, 'pub-id-type'), textContent(child))?.text ?? '';
    } else {
      // Element field (source, volume, year, fpage, …) or a bare text node;
      // textContent renders both, and empty results drop out of the join.
      part = textContent(child);
    }
    if (!part) continue;
    if (tag === 'lpage' && previous === 'fpage') parts.push(`${parts.pop()}–${part}`);
    else if (tag === 'issue' && previous === 'volume') parts.push(`${parts.pop()}(${part})`);
    else parts.push(part);
    previous = tag;
  }
  return parts.join(' ');
}

/**
 * Author-name wrappers a `<mixed-citation>` can carry as a direct child. Their
 * parts routinely sit adjacent with zero characters between them, so the
 * sibling-element spacing rule has to reach inside them rather than stopping at
 * the wrapper. Scoped to these three deliberately: recursing into arbitrary
 * elements would change how inline markup inside `<article-title>` and friends
 * renders. (#124)
 */
const NAME_WRAPPER_TAGS: ReadonlySet<string> = new Set(['name', 'string-name', 'person-group']);

/**
 * The members of an author list: each names one contributor, or (`<etal>`)
 * stands for the rest. Two of them with nothing but whitespace between them are
 * two list entries, which the source left for the reader to separate. (#209)
 */
const PERSON_TAGS: ReadonlySet<string> = new Set(['name', 'string-name', 'collab', 'etal']);

/** What an empty `<etal/>` stands for. (#209) */
const SUPPLIED_ETAL = 'et al.';

/** Any character other than whitespace. */
const VISIBLE_TEXT = /\S/;

/**
 * How much of the citation written so far a `<pub-id>` reads for a literal
 * prefix naming its type: the prefix, its `:` or `.`, and the whitespace around
 * them. A bounded window keeps each read constant-time, since every `<pub-id>`
 * in a citation asks again and reading the whole text would make the walk
 * quadratic. (#209)
 */
const ID_PREFIX_WINDOW = 256;

/** Raw citation text, and whether it ends in a {@link SUPPLIED_ETAL}, whitespace aside. */
interface CitationRun {
  suppliedEtal: boolean;
  text: string;
}

/** One child element of a citation run, rendered. */
interface CitationPart extends CitationRun {
  /** The renderer inserted a {@link PUB_ID_LABELS} label in front of the value. */
  labeled: boolean;
}

/** True when the citation's own text already prints the linked identifier `labeled` (`DOI 10.1000/x`). */
type PrintsId = (labeled: string) => boolean;

/**
 * Render an identifier: its label and value, or the value alone when its type
 * has no label or `before`, the text it follows, already ends on a literal
 * prefix naming that type. Undefined when the deposit gives no value.
 */
function renderCitationId(
  type: string | undefined,
  value: string,
  before = '',
): CitationPart | undefined {
  if (!value) return;
  const label = type && PUB_ID_LABELS.get(type);
  return label && !hasLiteralIdPrefix(before, type)
    ? { text: `${label} ${value}`, labeled: true, suppliedEtal: false }
    : { text: value, labeled: false, suppliedEtal: false };
}

/**
 * Render one child element of a `<mixed-citation>` or name wrapper, or undefined
 * for an identifier left out: one with no value, or a linked one already printed.
 *
 * `before` is the end of the citation text written so far
 * ({@link ID_PREFIX_WINDOW}), which an identifier reads for a literal prefix
 * already naming its type. An `<ext-link>` without text whose `ext-link-type` is
 * a labeled type is the `<pub-id>` a converted copy replaced: it reads as one,
 * unless it would be labeled and the citation's own text `prints` it. (#352) Any
 * other link reads as its text.
 *
 * An `<etal>` reads as its own text, or as `et al.` when it is empty — as nearly
 * every deposit leaves it. A `<collab>` reads its own name, without nested
 * members or footnote markers. (#251)
 */
function renderCitationPart(
  child: JatsNode,
  tag: string,
  before: string,
  prints: PrintsId,
): CitationPart | undefined {
  if (tag === 'pub-id') {
    return renderCitationId(attrOf(child, 'pub-id-type'), textContent(child), before);
  }
  const linkType = tag === 'ext-link' ? attrOf(child, 'ext-link-type') : undefined;
  if (linkType && PUB_ID_LABELS.has(linkType) && !textContent(child)) {
    const id = renderCitationId(linkType, attrOf(child, 'xlink:href')?.trim() ?? '', before);
    return id?.labeled && prints(id.text) ? undefined : id;
  }
  if (NAME_WRAPPER_TAGS.has(tag)) {
    return { ...renderCitationRun(child, true, prints), labeled: false };
  }
  const text = rawTextContent(child, tag === 'collab' ? COLLAB_NON_NAME_TAGS : undefined);
  if (tag === 'etal' && !text) return { text: SUPPLIED_ETAL, labeled: false, suppliedEtal: true };
  return { text, labeled: false, suppliedEtal: false };
}

/**
 * Serialize a `<mixed-citation>` (`wrapper: false`) or a `<name>` /
 * `<string-name>` / `<person-group>` inside one (`wrapper: true`), emitting
 * source text verbatim and writing a separator only where the source left
 * none:
 *
 * - Two adjacent author-list members ({@link PERSON_TAGS}) with nothing but
 *   whitespace between them are joined by `, `: `Zwierenga F, van Veggel B,
 *   Hendriks LEL, et al.` rather than `Zwierenga F van Veggel B Hendriks LEL`.
 *   (#209)
 * - Any other two elements with nothing between them get one space: a
 *   `<surname>` and its `<given-names>`, a title and the volume after it.
 *   (#115, #123, #124)
 * - A label this renderer inserts is separated from whatever precedes it. (#115)
 * - A source `.` straight after a supplied `et al.` closes it rather than
 *   doubling its period (`<etal/></person-group>. <article-title>`). (#209)
 * - The whitespace between an element and the {@link CLOSING_PUNCTUATION}
 *   after it is dropped when any of it lies inside the element or it holds a
 *   line break: the indentation a pretty-printed deposit leaves before
 *   `</person-group>` or `</string-name>`, or the line break after
 *   `</collab>`, reads `Henry L.` rather than `Henry L .`. Spaces the
 *   citation's own text puts there (`</source> : <volume>`) are kept. (#219)
 *
 * Gaps the source already fills — `, ` text between names, a newline between a
 * `<string-name>`'s parts — are kept as written, so a fixed separator never
 * doubles punctuation the source has. Inside a wrapper an element that renders
 * nothing is skipped; at the citation's own level it still counts as the
 * element the next one follows. An identifier left out there counts only when no
 * element precedes it, so a space still parts the text before it from the element
 * after it. Returns raw text; the caller collapses whitespace once over the
 * finished citation.
 *
 * Whitespace is held in `gap` until what follows it decides whether it is
 * written, so no step re-reads the text already written and the cost stays
 * linear in the size of the citation.
 */
function renderCitationRun(node: JatsNode, wrapper: boolean, prints: PrintsId): CitationRun {
  let text = '';
  /** Whitespace not yet written: the end of the last element's text, then source whitespace after it. */
  let gap = '';
  /** `gap` begins inside the element written last. */
  let gapInside = false;
  /** The element written last, while no visible source text has followed it. */
  let previous: string | undefined;
  let suppliedEtal = false;
  /** At least the last {@link ID_PREFIX_WINDOW} characters of `text`, at most twice that. */
  let recent = '';
  const write = (chunk: string): void => {
    text += chunk;
    recent += chunk;
    if (recent.length > 2 * ID_PREFIX_WINDOW) recent = recent.slice(-ID_PREFIX_WINDOW);
  };

  for (const child of childrenOf(node)) {
    if (isTextNode(child)) {
      let raw = textOf(child);
      if (!VISIBLE_TEXT.test(raw)) {
        gap += raw;
        continue;
      }
      if (suppliedEtal) raw = raw.replace(/^(\s*)\./, '$1');
      if (previous !== undefined) {
        const lead = raw.search(VISIBLE_TEXT);
        if (
          CLOSING_PUNCTUATION.has(raw.charAt(lead)) &&
          (gapInside || gap.includes('\n') || raw.slice(0, lead).includes('\n'))
        ) {
          gap = '';
          raw = raw.slice(lead);
        }
      }
      write(gap + raw);
      gap = '';
      gapInside = false;
      previous = undefined;
      suppliedEtal = false;
      continue;
    }

    const tag = tagNameOf(child) ?? '';
    if (tag === 'related-article' && isNoticeType(attrOf(child, 'related-article-type'))) {
      continue;
    }
    const part = renderCitationPart(child, tag, recent, prints);
    if (!part || (wrapper && !part.text)) {
      if (!wrapper) previous ??= tag;
      continue;
    }

    if (previous && PERSON_TAGS.has(previous) && PERSON_TAGS.has(tag)) write(', ');
    else write((previous && !gap) || part.labeled ? `${gap} ` : gap);
    const body = part.text.trimEnd();
    write(body);
    gap = part.text.slice(body.length);
    gapInside = gap !== '';
    previous = tag;
    suppliedEtal = part.suppliedEtal;
  }

  return { text: text + gap, suppliedEtal };
}

/**
 * True when the citation text emitted so far already ends with a literal prefix
 * naming this `pub-id-type` (`doi:`, `PMID `, `pmcid.`), so prepending the label
 * would read `doi:DOI 10.1111/…`. (#115)
 */
function hasLiteralIdPrefix(rendered: string, pubIdType: string): boolean {
  const tail = rendered.trimEnd().replace(/[:.]$/, '').trimEnd();
  return tail.toLowerCase().endsWith(pubIdType.toLowerCase());
}

/**
 * Render a `<mixed-citation>` as a readable string.
 *
 * Mixed citations carry their punctuation in the text nodes between elements,
 * so a flat `textContent()` reads correctly almost everywhere. Three adjacencies
 * defeat it, all with zero characters between the elements: consecutive typed
 * `<pub-id>`s fuse into one unreadable token (#115), an inline title runs
 * straight into the volume that follows it (#123), and a `<surname>` glues onto
 * the `<given-names>` beside it inside an author-name wrapper (#124). Walk the
 * direct children so those cases can be repaired without touching `textContent`,
 * which abstracts, titles, and body paragraphs share and where zero-gap
 * adjacency is often intentional.
 *
 * Typed `<pub-id>`s, and the empty `<ext-link>`s a converted copy holds in
 * their place, are labeled (unless literal prefix text already names the type),
 * and a single space separates two adjacent elements that carry nothing between
 * them. A linked identifier the citation prints without its links is left out:
 * that text is rendered and read once, when the first link asks. (#352)
 *
 * A label is text this renderer inserts rather than source content, so it is
 * separated from whatever precedes it as well — publisher styles routinely close
 * the prose on punctuation (`… (2020).`, `…021]`) and a label butted against
 * that reads as one token. Source transitions that already carry punctuation or
 * whitespace are emitted unchanged; the trailing whitespace collapse keeps a
 * whitespace-only gap at one space. An author list whose names the source left
 * unseparated reads with `, ` between them and `et al.` for an empty `<etal/>`
 * (see {@link renderCitationRun}). (#209)
 */
function renderMixedCitation(node: JatsNode): string {
  let own: ReadonlySet<string> | undefined;
  const prints: PrintsId = (labeled) => {
    own ??= printedIds(renderCitationRun(node, false, () => true).text);
    return holdsId(own, labeled);
  };
  return renderCitationRun(node, false, prints).text.replace(/\s+/g, ' ').trim();
}

/**
 * `citation`, the rendered mixed form of a `<citation-alternatives>`, followed by
 * each labeled identifier that only the structured form beside it carries: a
 * mixed form can give the PMID and leave the DOI out (PMC11176230 `CR15`).
 */
function withStructuredIds(citation: string, structured: JatsNode): string {
  const printed = printedIds(citation);
  const missing = new Set<string>();
  for (const child of findAll(structured, 'pub-id')) {
    const id = renderCitationId(attrOf(child, 'pub-id-type'), textContent(child));
    if (id?.labeled && !holdsId(printed, id.text)) missing.add(id.text);
  }
  return [citation, ...missing].join(' ');
}

/** The elements a citation is deposited in, in a `<ref>` or set in prose. */
const CITATION_TAGS: ReadonlySet<string> = new Set([
  'mixed-citation',
  'element-citation',
  'citation-alternatives',
]);

/**
 * Render a citation: a `<mixed-citation>` or `<element-citation>` by its own
 * renderer, and a container of them — a `<citation-alternatives>` or a `<ref>` —
 * by the mixed form it holds, else the structured one. Only a
 * `<citation-alternatives>` states that its forms cite one work, so only there
 * does the structured form add to the mixed one. One rule for a reference
 * and for a citation set in prose, such as the self-citation Wiley deposits in a
 * front `<notes>`, which plain flow text would render with its adjacent
 * `<pub-id>`s fused into one number (`PMC1280606341675504`) and an
 * `<element-citation>`'s fields run into one token. (#69, #115, #340)
 */
function renderCitation(node: JatsNode): string {
  switch (tagNameOf(node)) {
    case 'mixed-citation':
      return renderMixedCitation(node);
    case 'element-citation':
      return renderElementCitation(node);
    default: {
      const mixed = findOne(node, 'mixed-citation');
      const structured = findOne(node, 'element-citation');
      if (!mixed) return structured ? renderElementCitation(structured) : '';
      const citation = renderMixedCitation(mixed);
      return citation && structured && tagNameOf(node) === 'citation-alternatives'
        ? withStructuredIds(citation, structured)
        : citation;
    }
  }
}

/**
 * A `<ref>`'s rendered citation, empty when it holds none. JATS wraps the two
 * citation forms in `<citation-alternatives>` (the NLM construct carrying both a
 * structured `<element-citation>` and a readable `<mixed-citation>`), and
 * `findOne` matches direct children only, so that container is resolved first. A
 * ref with a direct citation node falls through to itself.
 */
function referenceCitation(ref: JatsNode): string {
  return renderCitation(findOne(ref, 'citation-alternatives') ?? ref);
}

/**
 * A `<ref>`'s `<label>`, without the one pair of square brackets some deposits
 * print it in: `[19]` is reference 19, and the tool already writes each
 * reference's label and id inside brackets of its own (`[19 R19]`, not
 * `[[19] R19]`). Any other label — `1.`, `(3)`, `A12` — is kept as printed.
 * (#209)
 */
function referenceLabel(label: JatsNode | undefined): string | undefined {
  return textContent(label).replace(/^\[([^[\]]+)\]$/, '$1') || undefined;
}

/**
 * Extract references from anywhere under `root` — pass the `<article>` node to
 * cover a whole document, or a `<back>` node to scope the search to it.
 *
 * `<ref-list>` placement is not uniform: roughly 60% of Europe PMC deposits nest
 * it under `body/sec/sec` and the rest put it directly under `<back>`, so a
 * search scoped to a direct `<back>` child misses the majority. Every
 * `<ref-list>` descendant is collected in document order instead, and a `<ref>`
 * id already seen is skipped so a document exposing the same list under both
 * containers still yields each reference once. (#116)
 *
 * Prefers `<mixed-citation>` over `<element-citation>`, descending into
 * `<citation-alternatives>` when a ref carries both forms there rather than as
 * direct children of `<ref>`. Both forms are rendered child-by-child so adjacent
 * elements stay separable (see `renderMixedCitation` and
 * `renderElementCitation`).
 */
export function extractReferences(root: JatsNode | undefined): ParsedPmcReference[] {
  if (!root) return [];

  const results: ParsedPmcReference[] = [];
  const seenIds = new Set<string>();

  for (const refList of findAllDescendants(root, 'ref-list')) {
    for (const ref of findAll(refList, 'ref')) {
      const id = attrOf(ref, 'id');
      if (id && seenIds.has(id)) continue;

      const citation = referenceCitation(ref);
      if (!citation) continue;

      if (id) seenIds.add(id);
      const label = referenceLabel(findOne(ref, 'label'));
      const notices = extractReferenceNotices(ref);
      results.push({
        ...(id && { id }),
        ...(label && { label }),
        citation,
        ...(notices.length > 0 && { notices }),
      });
    }
  }

  return results;
}

// ─── Main Parser ────────────────────────────────────────────────────────────

/**
 * Parse a single JATS `<article>` node (from PMC EFetch via the ordered parser)
 * into a structured `ParsedPmcArticle`. The input node is the element wrapper
 * itself — `{ article: [...], ':@': { '@_article-type': ... } }` — not the
 * outer `<pmc-articleset>`. The node is not changed: what a converted copy
 * repeats is left out of a copy of it before anything below reads it. (#360)
 */
export function parsePmcArticle(articleNode: JatsNode): ParsedPmcArticle {
  const article = withoutRepeatedAssociatedData(articleNode, {
    citation: referenceCitation,
    files: filesOf,
  });
  const front = findOne(article, 'front');
  const articleMeta = findOne(front, 'article-meta');
  const journalMeta = findOne(front, 'journal-meta');
  const body = findOne(article, 'body');
  const back = findOne(article, 'back');

  const pmcId =
    extractArticleId(articleMeta, 'pmcid') ?? extractArticleId(articleMeta, 'pmc-uid') ?? '';
  const pmcVersionId = extractArticleId(articleMeta, 'pmcid-ver');
  const pmid = extractArticleId(articleMeta, 'pmid');
  const doi = extractArticleId(articleMeta, 'doi');

  const titleGroup = findOne(articleMeta, 'title-group');
  const title = textContent(findOne(titleGroup, 'article-title')) || undefined;

  const authors = collectAuthors(articleMeta);
  const affiliations = extractAffiliations(articleMeta);
  const journal = extractJournal(journalMeta, articleMeta);
  const publicationDate = extractPubDate(articleMeta);
  const abstract = extractAbstract(articleMeta);
  const keywords = extractKeywords(articleMeta, front);
  const licenses = extractLicenses(articleMeta);
  const notices = extractNotices(articleMeta);
  const nodes: SectionNodes = new Map();
  const sections = extractBodySections(body, nodes);
  const backSections = [...extractBackSections(back, nodes), ...extractFrontSections(front, nodes)];
  const printed = [...sections, ...backSections];
  backSections.push(...extractFrontStatements(articleMeta, printed, footnoteParagraphs));
  const references = extractReferences(article);
  const tables = extractPmcTables(article, nodes);
  const assets = extractPmcAssets(article, nodes);

  const normalizedPmcId = !pmcId ? '' : pmcId.startsWith('PMC') ? pmcId : `PMC${pmcId}`;
  const articleType = attrOf(article, 'article-type');

  return {
    pmcId: normalizedPmcId,
    ...(pmcVersionId && { pmcVersionId }),
    ...(pmid && { pmid }),
    ...(doi && { doi }),
    ...(title && { title }),
    ...(authors.length > 0 && { authors }),
    ...(affiliations.length > 0 && { affiliations }),
    ...(journal && { journal }),
    ...(publicationDate && { publicationDate }),
    ...(abstract && { abstract }),
    ...(keywords.length > 0 && { keywords }),
    ...(licenses.length > 0 && { licenses }),
    ...(notices.length > 0 && { notices }),
    sections,
    ...(backSections.length > 0 && { backSections }),
    ...(references.length > 0 && { references }),
    ...(tables.length > 0 && { tables }),
    ...(assets.length > 0 && { assets }),
    ...(articleType && { articleType }),
    pmcUrl: pmcArticleUrl(normalizedPmcId),
    ...(pmid && { pubmedUrl: `https://pubmed.ncbi.nlm.nih.gov/${pmid}/` }),
  };
}

/**
 * The article's own reuse statements: one entry per `<license>` in its
 * `<article-meta>` `<permissions>`, in document order. A figure's or a table's
 * `<permissions>` sits elsewhere and never contributes. `text` is the
 * `<license-p>` paragraphs as plain text, a blank line between them; `urls`
 * are the distinct `@xlink:href`, then `ali:license_ref` values, as deposited.
 * A link inside the text stays in the text. A `<license>` with neither is
 * skipped. `<copyright-statement>` and `license-type` are not read. (#269)
 */
function extractLicenses(
  articleMeta: JatsNode | undefined,
): NonNullable<ParsedPmcArticle['licenses']> {
  const licenses: NonNullable<ParsedPmcArticle['licenses']> = [];
  for (const license of findAll(findOne(articleMeta, 'permissions'), 'license')) {
    const text = findAll(license, 'license-p')
      .map((p) => textContent(p))
      .filter(Boolean)
      .join('\n\n');
    const urls = [
      ...new Set(
        [attrOf(license, 'xlink:href'), ...findAll(license, 'ali:license_ref').map(textContent)]
          .map((url) => url?.trim())
          .filter((url): url is string => !!url),
      ),
    ];
    if (!text && urls.length === 0) continue;
    licenses.push({ ...(text && { text }), ...(urls.length > 0 && { urls }) });
  }
  return licenses;
}

const NOTICE_TYPES: ReadonlySet<string> = new Set(PMC_NOTICE_TYPES);

/** True for a `related-article-type` that links an article or cited reference to a notice about it. */
function isNoticeType(type: string | undefined): type is ParsedPmcNotice['type'] {
  return type !== undefined && NOTICE_TYPES.has(type);
}

/**
 * The notice field a `<pub-id pub-id-type>`, a `<related-article>`'s
 * `ext-link-type`, or a nested `<ext-link ext-link-type>` names an id for. PMC
 * links by `pmc`, `pubmed` and `doi`, types its `<pub-id>`s `pmcid`, `pmid`
 * and `doi`, and Europe PMC uses `ext-link-type="pmcid"` on converted deposits
 * and inside its prose form's nested `<ext-link>`. (#337, #343)
 */
const NOTICE_ID_FIELDS: ReadonlyMap<string, 'doi' | 'pmcId' | 'pmid'> = new Map([
  ['doi', 'doi'],
  ['pmc', 'pmcId'],
  ['pmcid', 'pmcId'],
  ['pmid', 'pmid'],
  ['pubmed', 'pmid'],
]);

/**
 * Parse one `<related-article>` node if its `related-article-type` is in
 * {@link PMC_NOTICE_TYPES}. `title` is the link's `<article-title>`; each id
 * comes from the first of the `<pub-id>` of its type, the link's own
 * `xlink:href` by its `ext-link-type`, and a nested `<ext-link>` by its
 * `ext-link-type` — Europe PMC rewrites article-meta links on converted
 * deposits as prose carrying only that nested link. A value none of them
 * carries is left absent. (#337, #343)
 */
function parseNoticeLink(link: JatsNode): ParsedPmcNotice | undefined {
  const type = attrOf(link, 'related-article-type');
  if (!isNoticeType(type)) return undefined;
  const ids: Partial<Record<'doi' | 'pmcId' | 'pmid', string>> = {};
  const candidates: [string | undefined, string | undefined][] = [
    ...findAll(link, 'pub-id').map((id): [string | undefined, string] => [
      attrOf(id, 'pub-id-type'),
      textContent(id),
    ]),
    [attrOf(link, 'ext-link-type'), attrOf(link, 'xlink:href')],
    ...findAll(link, 'ext-link').map((nested): [string | undefined, string | undefined] => [
      attrOf(nested, 'ext-link-type'),
      attrOf(nested, 'xlink:href'),
    ]),
  ];
  for (const [kind, raw] of candidates) {
    const field = NOTICE_ID_FIELDS.get(kind ?? '');
    const value = raw?.trim();
    if (field && value) ids[field] ??= value;
  }
  const title = textContent(findOne(link, 'article-title')) || undefined;
  return {
    type,
    ...(title && { title }),
    ...(ids.doi && { doi: ids.doi }),
    ...(ids.pmcId && { pmcId: ids.pmcId }),
    ...(ids.pmid && { pmid: ids.pmid }),
  };
}

/**
 * The notices the article's JATS links it to: each `<related-article>` that is
 * a direct child of `<article-meta>` and whose `related-article-type` is one of
 * {@link PMC_NOTICE_TYPES}, in document order, its type as deposited. Links
 * under `<ref-list>` belong to the cited reference (see
 * {@link extractReferenceNotices}); links under `<body>`, `<back>` or a
 * `<sub-article>` never contribute here. (#337, #343)
 */
function extractNotices(articleMeta: JatsNode | undefined): ParsedPmcNotice[] {
  const notices: ParsedPmcNotice[] = [];
  for (const link of findAll(articleMeta, 'related-article')) {
    const notice = parseNoticeLink(link);
    if (notice) notices.push(notice);
  }
  return notices;
}

/** Deduplication key for a parsed notice across all five fields. */
function noticeKey(notice: ParsedPmcNotice): string {
  return JSON.stringify([
    notice.type,
    notice.title ?? null,
    notice.doi ?? null,
    notice.pmcId ?? null,
    notice.pmid ?? null,
  ]);
}

/**
 * The qualifying `<related-article>` notices attached anywhere inside a `<ref>`
 * (`<mixed-citation>`, `<element-citation>`, `<citation-alternatives>`, or a
 * direct `<ref>` child), deduplicated on `(type, title, doi, pmcId, pmid)` in
 * first-seen document order. `<citation-alternatives>` deposits often repeat
 * the same notice inside both citation forms; deduplicating keeps one entry
 * without dropping distinct notices on multi-notice refs. (#343)
 */
function extractReferenceNotices(ref: JatsNode): ParsedPmcNotice[] {
  const notices: ParsedPmcNotice[] = [];
  const seen = new Set<string>();
  for (const link of findAllDescendants(ref, 'related-article')) {
    const notice = parseNoticeLink(link);
    if (!notice) continue;
    const key = noticeKey(notice);
    if (seen.has(key)) continue;
    seen.add(key);
    notices.push(notice);
  }
  return notices;
}

/** Collect authors across every `<contrib-group>` under `<article-meta>`. */
function collectAuthors(articleMeta: JatsNode | undefined): ParsedPmcAuthor[] {
  if (!articleMeta) return [];
  const result: ParsedPmcAuthor[] = [];
  for (const group of findAll(articleMeta, 'contrib-group')) {
    result.push(...extractJatsAuthors(group));
  }
  return result;
}
