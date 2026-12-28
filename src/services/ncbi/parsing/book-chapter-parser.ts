/**
 * @fileoverview Reads an NCBI Bookshelf chapter from the BITS XML Europe PMC serves as
 * `bookXML`. BITS shares its body markup with JATS, so the chapter is rebuilt as a JATS
 * `<article>` and read by `parsePmcArticle`: this module maps the elements only a book has,
 * and settles which of the chapter's and the book's metadata describes the chapter. (#382)
 * @module src/services/ncbi/parsing/book-chapter-parser
 */

import type { ParsedPmcArticle } from '../types.js';
import { extractJatsAuthors, parsePmcArticle } from './pmc-article-parser.js';
import {
  attrOf,
  childrenOf,
  findAll,
  findOne,
  type JatsNode,
  type JatsNodeList,
  tagNameOf,
  textContent,
} from './pmc-xml-helpers.js';

/** A Bookshelf chapter as an article, with the book it belongs to. */
export interface ParsedBookChapter {
  article: ParsedPmcArticle;
  book: {
    /** The later of the chapter's `updated` and `revised` dates, ISO to the precision deposited. */
    lastUpdated?: string;
    publisher?: string;
    title?: string;
  };
  /**
   * The latest date the chapter states for itself, else its book's publication date, ISO to
   * the precision deposited. Absent when neither states one.
   */
  textDate?: string;
}

/** Build an element, carrying over the attributes of `attributesOf` when given. */
function element(tag: string, children: JatsNodeList, attributesOf?: JatsNode): JatsNode {
  const attributes = attributesOf?.[':@'];
  return { [tag]: children, ...(attributes !== undefined && { ':@': attributes }) };
}

/** An element holding one run of text. */
const textElement = (tag: string, text: string): JatsNode => element(tag, [{ '#text': text }]);

/**
 * The chapter inside a `bookXML` root: the wrapper's `<book-part>`, or the root itself in
 * the older book DTD. `undefined` for a whole book, which Europe PMC serves as title pages
 * and a table of contents: a wrapper with no `<book-part>`, or a `book-part-type="toc"`
 * whose `<body>` holds the contents list. The wrapper's own `content-type="toc"` marks no
 * such thing, since a report published as one document carries it around its full text.
 */
function chapterOf(root: JatsNode): JatsNode | undefined {
  const part = tagNameOf(root) === 'book-part' ? root : findOne(root, 'book-part');
  return part && attrOf(part, 'book-part-type') !== 'toc' ? part : undefined;
}

/** What a `<floats-group>` holds. */
const FLOAT_TAGS: ReadonlySet<string> = new Set([
  'fig',
  'fig-group',
  'table-wrap',
  'table-wrap-group',
]);

/**
 * Whether a section of the body is the chapter's `<floats-group>` under another name: some
 * deposits, GeneReviews among them, end the body with an untitled
 * `<sec sec-type="figs-and-tables">` that holds its figures and no text. One with a title or
 * a paragraph is a section like any other.
 */
function isFloatsSection(node: JatsNode): boolean {
  return (
    tagNameOf(node) === 'sec' &&
    attrOf(node, 'sec-type') === 'figs-and-tables' &&
    childrenOf(node).every(
      (child) => FLOAT_TAGS.has(tagNameOf(child) ?? '') || textContent([child]) === '',
    )
  );
}

/** What a `<ref-list>` holds besides text of its own, such as a note on where the survey is documented. */
const REFERENCE_LIST_TAGS: ReadonlySet<string> = new Set(['label', 'ref', 'ref-list', 'title']);

/** The parts of an address a publisher may set side by side with nothing between them. */
const ADDRESS_TAGS: ReadonlySet<string> = new Set([
  'addr-line',
  'country',
  'institution',
  'institution-wrap',
]);

/** An affiliation's children with a comma between address parts the deposit leaves touching. */
function separateAddressParts(children: JatsNodeList): JatsNodeList {
  const isAddressPart = (node: JatsNode | undefined) =>
    node !== undefined && ADDRESS_TAGS.has(tagNameOf(node) ?? '');
  return children.flatMap((child, i) =>
    isAddressPart(child) && isAddressPart(children[i - 1]) ? [{ '#text': ', ' }, child] : [child],
  );
}

/**
 * Rebuild BITS content with the element names the JATS walk reads the same way.
 *
 * | BITS | Read as |
 * |:--|:--|
 * | `aff` | itself, with a comma between parts that touch (`<addr-line>Bonn</addr-line><country>Germany</country>`) |
 * | `related-object` | `ext-link`: Bookshelf's inline link to a glossary term or another chapter, which the JATS walk would set as a block, splitting its sentence |
 * | `<?break?>` | `<break/>`: Bookshelf's line break between names or links |
 * | `citation` | `mixed-citation`, its name in the older book DTD |
 * | `license` paragraphs | `license-p`, which the older book DTD writes `p` |
 * | `sec-meta` | nothing: a section's keywords, not its text |
 * | `question-wrap` | a `sec` titled by the question, holding the answer |
 * | `front-matter-part` | a `sec` titled by its own metadata, such as "Highlights" |
 * | `ref-list` holding more than references | itself, after a `sec` of its title and that text |
 */
function toJats(nodes: JatsNodeList): JatsNodeList {
  return nodes.flatMap((node): JatsNodeList => {
    const tag = tagNameOf(node);
    if (!tag) return [node];
    const children = childrenOf(node);
    switch (tag) {
      case '?break':
        return [element('break', [])];
      case 'sec-meta':
        return [];
      case 'related-object':
        return [element('ext-link', toJats(children))];
      case 'citation':
        return [element('mixed-citation', toJats(children), node)];
      case 'license':
        return [
          element(
            'license',
            children.map((child) =>
              tagNameOf(child) === 'p' ? element('license-p', childrenOf(child)) : child,
            ),
            node,
          ),
        ];
      case 'aff':
        return [element('aff', toJats(separateAddressParts(children)), node)];
      case 'ref-list': {
        const isListed = (child: JatsNode) => REFERENCE_LIST_TAGS.has(tagNameOf(child) ?? '');
        const isSection = (child: JatsNode) => tagNameOf(child) === 'sec';
        const prose = children.filter((child) => !isListed(child));
        const list = toJats(children.filter(isListed));
        return [
          // Without prose this is a title alone, which the JATS walk returns no section for.
          element('sec', toJats([...findAll(node, 'title'), ...prose])),
          // The section of a list nested in this one, which the JATS walk reads no text from.
          ...list.filter(isSection),
          element(
            'ref-list',
            list.filter((child) => !isSection(child)),
            node,
          ),
        ];
      }
      case 'question-wrap-group':
      case 'question-preamble':
      case 'answer':
      case 'named-book-part-body':
        return toJats(children);
      case 'question-wrap':
        return [
          element('sec', [
            textElement('title', textContent(findOne(node, 'question'))),
            ...toJats(children.filter((child) => tagNameOf(child) !== 'question')),
          ]),
        ];
      case 'front-matter-part':
        return [
          element('sec', [
            textElement('title', titleOf(findOne(node, 'book-part-meta'))),
            ...toJats(children.filter((child) => tagNameOf(child) !== 'book-part-meta')),
          ]),
        ];
      default:
        return [element(tag, toJats(children), node)];
    }
  });
}

/** The `content-type`s the older book DTD marks a title with when it names what holds the chapter. */
const CONTAINER_TITLE_TYPES: ReadonlySet<string | undefined> = new Set(['book', 'part']);

/**
 * A title group's title and subtitles joined by `: `, as PubMed and Europe PMC title the
 * record: PDQ's versions and a drug review's separate documents differ in the subtitle alone.
 * World Bank chapters open the group with the book's title and the part's, which are left out.
 */
function titleOf(meta: JatsNode | undefined, group = 'title-group', title = 'title'): string {
  const titleGroup = findOne(meta, group);
  return [...findAll(titleGroup, title), ...findAll(titleGroup, 'subtitle')]
    .filter((node) => !CONTAINER_TITLE_TYPES.has(attrOf(node, 'content-type')))
    .map(textContent)
    .filter(Boolean)
    .join(': ');
}

// ─── Dates ──────────────────────────────────────────────────────────────────

const DATE_PARTS = [
  ['year', /^\d{4}$/],
  ['month', /^(?:0?[1-9]|1[0-2])$/],
  ['day', /^(?:0?[1-9]|[12]\d|3[01])$/],
] as const;

/** A date element in ISO form, as far as its parts are numeric (`2022`, `2022-03`, `2022-03-23`). */
function isoDate(date: JatsNode): string | undefined {
  const parts: string[] = [];
  for (const [tag, pattern] of DATE_PARTS) {
    const value = textContent(findOne(date, tag));
    if (!pattern.test(value)) break;
    parts.push(value.padStart(2, '0'));
  }
  return parts.length > 0 ? parts.join('-') : undefined;
}

/** The latest of the dates that can be read; one stated more precisely wins over its own prefix. */
function latestDate(dates: JatsNodeList): string | undefined {
  return dates
    .map(isoDate)
    .filter((date) => date !== undefined)
    .sort()
    .at(-1);
}

/**
 * The publication dates `meta` states. A book kept current also states the span it has run
 * (`pubr`, or `epubr` in the older DTD), which dates no chapter of it.
 */
function publicationDates(meta: JatsNode | undefined): JatsNodeList {
  return findAll(meta, 'pub-date').filter(
    (date) => !(attrOf(date, 'date-type') ?? attrOf(date, 'pub-type'))?.endsWith('pubr'),
  );
}

/**
 * When the chapter was published and last revised. The publication date is the chapter's own
 * `pub-date`, else the day it was created. Only a chapter that dates nothing takes its book's:
 * one that states a revision alone has no known publication date.
 */
function chapterDates(partMeta: JatsNode | undefined, bookMeta: JatsNode | undefined) {
  const history = [
    ...findAll(findOne(partMeta, 'pub-history'), 'date'),
    ...findAll(findOne(partMeta, 'history'), 'date'),
  ];
  const ofType = (type: string) => history.filter((date) => attrOf(date, 'date-type') === type);
  const created = ofType('created').map((date) => element('pub-date', childrenOf(date)));
  const revisions = [...ofType('updated'), ...ofType('revised')];
  const own = publicationDates(partMeta);
  const books = publicationDates(bookMeta);
  const stated = [own, created].find((dates) => dates.length > 0);

  return {
    published: stated ?? (revisions.length > 0 ? [] : books),
    lastUpdated: latestDate(revisions),
    textDate: latestDate([...own, ...created, ...revisions]) ?? latestDate(books),
  };
}

// ─── Metadata ───────────────────────────────────────────────────────────────

/**
 * The chapter's contributors and their affiliations: its own, else the contributors its book
 * credits as `author`, never the book's editors.
 */
function chapterCredits(
  partMeta: JatsNode | undefined,
  bookMeta: JatsNode | undefined,
): JatsNodeList {
  const own = findAll(partMeta, 'contrib-group');
  if (own.some((group) => extractJatsAuthors(group).length > 0)) {
    return [...own, ...findAll(partMeta, 'aff')];
  }
  const bookGroups = findAll(bookMeta, 'contrib-group');
  const authors = bookGroups
    .flatMap((group) => findAll(group, 'contrib'))
    .filter((contrib) => attrOf(contrib, 'contrib-type') === 'author');
  if (authors.length === 0) return [];
  const affiliationIds = new Set(
    authors.flatMap((author) => findAll(author, 'xref')).map((xref) => attrOf(xref, 'rid')),
  );
  const affiliations = [bookMeta, ...bookGroups]
    .flatMap((holder) => findAll(holder, 'aff'))
    .filter((aff) => affiliationIds.has(attrOf(aff, 'id')));
  return [element('contrib-group', authors), ...affiliations];
}

/** The chapter's `<permissions>` when it states a license, else its book's. */
function chapterPermissions(
  partMeta: JatsNode | undefined,
  bookMeta: JatsNode | undefined,
): JatsNodeList {
  const licensed = [partMeta, bookMeta]
    .map((meta) => findOne(meta, 'permissions'))
    .find((permissions) => findOne(permissions, 'license'));
  return licensed ? [licensed] : [];
}

/**
 * The chapter's abstracts. A report published as one document (`<?single-document-source?>`)
 * is its own book and deposits its abstract there; any other book's describes the book.
 */
function chapterAbstracts(
  root: JatsNode,
  partMeta: JatsNode | undefined,
  bookMeta: JatsNode | undefined,
): JatsNodeList {
  const own = findAll(partMeta, 'abstract');
  if (own.length > 0 || !findOne(root, '?single-document-source')) return own;
  return findAll(bookMeta, 'abstract');
}

// ─── Main Parser ────────────────────────────────────────────────────────────

/**
 * Parse a `bookXML` root — a `<book-part-wrapper>`, or a bare `<book-part>` — into the
 * chapter it holds. `undefined` when it holds a whole book rather than a chapter: title pages
 * and a table of contents, with no chapter text.
 */
export function parseBookChapter(root: JatsNode): ParsedBookChapter | undefined {
  const part = chapterOf(root);
  if (!part) return;
  const partMeta = findOne(part, 'book-part-meta');
  const bookMeta = findOne(root, 'book-meta');
  const back = childrenOf(findOne(part, 'back') ?? {});
  const body = childrenOf(findOne(part, 'body') ?? {});
  const { published, lastUpdated, textDate } = chapterDates(partMeta, bookMeta);

  // The book's own DOI is on `<book-id>` and is never the chapter's. (#114)
  const doi = findAll(partMeta, 'book-part-id').find(
    (id) => attrOf(id, 'book-part-id-type') === 'doi',
  );
  const articleMeta = element('article-meta', [
    ...(doi ? [element('article-id', childrenOf(doi), { ':@': { '@_pub-id-type': 'doi' } })] : []),
    element('title-group', [textElement('article-title', titleOf(partMeta))]),
    ...published,
    ...toJats([
      ...chapterPermissions(partMeta, bookMeta),
      ...chapterCredits(partMeta, bookMeta),
      ...chapterAbstracts(root, partMeta, bookMeta),
      ...findAll(partMeta, 'kwd-group'),
      // The authors' disclosures: StatPearls deposits them here alone. (#380)
      ...findAll(partMeta, 'author-notes'),
      ...findAll(partMeta, 'funding-group'),
    ]),
  ]);
  const { keywords, ...article } = parsePmcArticle(
    element('article', [
      element('front', [articleMeta]),
      element(
        'body',
        toJats([
          ...childrenOf(findOne(part, 'front-matter') ?? {}),
          ...body.filter((child) => !isFloatsSection(child)),
        ]),
      ),
      element('back', toJats(back.filter((child) => tagNameOf(child) !== 'floats-group'))),
      // A chapter's floats sit beside `<back>`, or in it or the body, where the JATS walk reads a section.
      ...toJats([
        ...body.filter(isFloatsSection).map((sec) => element('floats-group', childrenOf(sec))),
        ...findAll(part, 'floats-group'),
        ...findAll(back, 'floats-group'),
      ]),
    ]),
  );

  const bookTitle = titleOf(bookMeta, 'book-title-group', 'book-title');
  const publisher = textContent(findOne(findOne(bookMeta, 'publisher'), 'publisher-name'));
  return {
    // PDQ repeats a keyword across its `<kwd-group>`s.
    article: { ...article, ...(keywords && { keywords: [...new Set(keywords)] }) },
    book: {
      ...(bookTitle && { title: bookTitle }),
      ...(publisher && { publisher }),
      ...(lastUpdated && { lastUpdated }),
    },
    ...(textDate && { textDate }),
  };
}
