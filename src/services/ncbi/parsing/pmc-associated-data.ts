/**
 * @fileoverview Removes the content a CloudPMC-converted Europe PMC copy adds a
 * second time. The converter closes the article with an "Associated Data"
 * container holding copies of the data citations, supplementary files, and data
 * availability statement the article already carries where its publisher put
 * them. (#360)
 * @module src/services/ncbi/parsing/pmc-associated-data
 */

import {
  attrOf,
  childrenOf,
  findAll,
  findAllDescendants,
  findOne,
  type JatsNode,
  LIFTED_BLOCK_TAGS,
  tagNameOf,
  textContent,
} from './pmc-xml-helpers.js';

/** How the article parser reads the two items that aren't compared by their text. */
interface ItemReaders {
  /** The citation a `<ref>` renders as; empty when it holds none. */
  citation: (ref: JatsNode) => string;
  /** The `<graphic>` or `<media>` naming the file of a figure, supplement, or table. */
  pointer: (block: JatsNode) => JatsNode | undefined;
}

/** One item of a container; `key` is equal for two copies of the same content. */
interface Item {
  key: string;
  node: JatsNode;
  tag: string;
}

/** The copies of one item found outside the containers. */
interface Originals {
  /** At least one of them sits under a heading. */
  titled: boolean;
  /** The ones that sit under none, in document order. */
  untitled: JatsNode[];
}

/** Elements that group a container's items rather than being one. */
const GROUP_TAGS: ReadonlySet<string> = new Set(['ref-list', 'sec']);

/**
 * Elements whose text the parser returns in no section, so a paragraph in one is
 * not the copy that lets a container's go. The figures, supplements, tables, and
 * references inside them are returned wherever they sit.
 */
const UNREAD_TEXT_TAGS: ReadonlySet<string> = new Set([
  ...LIFTED_BLOCK_TAGS,
  'article-meta',
  'floats-group',
  'journal-meta',
  'ref-list',
  'response',
  'sub-article',
]);

/**
 * The container in either form the converter writes: a last `<sec>` in `<body>`,
 * or a last `<sub-article>` in an article that has others.
 */
function associatedDataContainers(article: JatsNode): JatsNode[] {
  return [
    ...findAll(findOne(article, 'body'), 'sec').filter(
      (sec) => attrOf(sec, 'sec-type') === 'associated-data',
    ),
    ...findAll(article, 'sub-article').filter(
      (sub) => attrOf(sub, 'article-type') === 'associated-data',
    ),
  ];
}

/**
 * What makes two items copies of one: a reference's rendered citation (the
 * converter rewrites its markup and id), the file a figure, supplement, or table
 * points to, and the text of anything else or of a block naming no file. A
 * paragraph also counts the files of the blocks inside it. Undefined for an item
 * with nothing to compare, which is never a copy.
 */
function itemKey(node: JatsNode, tag: string, readers: ItemReaders): string | undefined {
  const fileOf = (block: JatsNode): string => {
    const pointer = readers.pointer(block);
    return (pointer && attrOf(pointer, 'xlink:href')) ?? '';
  };
  let parts: string[];
  if (tag === 'ref') {
    parts = [readers.citation(node)];
  } else if (LIFTED_BLOCK_TAGS.has(tag)) {
    parts = [fileOf(node) || textContent(node)];
  } else {
    const blocks = [...LIFTED_BLOCK_TAGS].flatMap((lifted) => findAllDescendants(node, lifted));
    parts = [textContent(node), ...blocks.map(fileOf)];
  }
  return parts.some(Boolean) ? [tag, ...parts].join('\n') : undefined;
}

/**
 * A container's items in document order, however deep its sections nest, and the
 * figures, supplements, and tables in it that are empty elements. Wiley deposits
 * an empty `<supplementary-material>` for a group of files (PMC13159162); its
 * copy has no text or file to compare and none to lose.
 */
function containerItems(
  container: JatsNode,
  readers: ItemReaders,
): { empty: JatsNode[]; items: Item[] } {
  const items: Item[] = [];
  const empty: JatsNode[] = [];
  const visit = (node: JatsNode | undefined): void => {
    if (!node) return;
    for (const child of childrenOf(node)) {
      const tag = tagNameOf(child);
      if (!tag || tag === 'title' || tag === 'label') continue;
      if (GROUP_TAGS.has(tag)) {
        visit(child);
        continue;
      }
      const key = itemKey(child, tag, readers);
      if (key) items.push({ key, node: child, tag });
      else if (LIFTED_BLOCK_TAGS.has(tag) && !childrenOf(child).some(tagNameOf)) empty.push(child);
    }
  };
  visit(tagNameOf(container) === 'sub-article' ? findOne(container, 'body') : container);
  return { empty, items };
}

/**
 * Every element outside `containers` that could be the original of one of
 * `items`, by key. One in an untitled `<sec>`, or in no section, sits under no
 * heading, whatever the titles above that `<sec>`.
 */
function collectOriginals(
  article: JatsNode,
  containers: ReadonlySet<JatsNode>,
  items: readonly Item[],
  readers: ItemReaders,
): Map<string, Originals> {
  const tags = new Set(items.map((item) => item.tag));
  const originals = new Map<string, Originals>();

  const visit = (parent: JatsNode, titled: boolean, readsText: boolean): void => {
    for (const child of childrenOf(parent)) {
      const tag = tagNameOf(child);
      if (!tag || containers.has(child)) continue;
      if (tags.has(tag) && (readsText || tag === 'ref' || LIFTED_BLOCK_TAGS.has(tag))) {
        const key = itemKey(child, tag, readers);
        if (key) {
          const found = originals.get(key) ?? { titled: false, untitled: [] };
          if (titled) found.titled = true;
          else found.untitled.push(child);
          originals.set(key, found);
        }
      }
      visit(
        child,
        textContent(findOne(child, 'title')) !== '' || (titled && tag !== 'sec'),
        readsText && !UNREAD_TEXT_TAGS.has(tag),
      );
    }
  };
  visit(article, false, true);
  return originals;
}

/** `node` without the `dropped` elements; any subtree that held none is the same object. */
function withoutNodes(node: JatsNode, dropped: ReadonlySet<JatsNode>): JatsNode {
  const tag = tagNameOf(node);
  if (!tag) return node;
  const children = childrenOf(node);
  const kept = children
    .filter((child) => !dropped.has(child))
    .map((child) => withoutNodes(child, dropped));
  const unchanged =
    kept.length === children.length && kept.every((child, i) => child === children[i]);
  return unchanged ? node : { ...node, [tag]: kept };
}

/**
 * `article` with each item of an "Associated Data" container that repeats one
 * outside it returned once, before the section, reference, table, and asset
 * readers each walk the tree. The original is the copy kept, except for an item
 * of a `<sec>` container whose originals all sit under no heading: the
 * container's titled copy then stands in for one of them, so a `sections` filter
 * still finds it. A reference keeps its original either way, since only that one
 * carries the label and id the text cites. (#360)
 *
 * Only a container's items are ever compared. An item found nowhere else stays,
 * unless it is an empty element; references outside the container that repeat one
 * another stay; and an article with no container is returned as the same object.
 */
export function withoutRepeatedAssociatedData(article: JatsNode, readers: ItemReaders): JatsNode {
  const containers = associatedDataContainers(article);
  if (containers.length === 0) return article;

  const contents = containers.map((container) => ({
    isSection: tagNameOf(container) === 'sec',
    ...containerItems(container, readers),
  }));
  const originals = collectOriginals(
    article,
    new Set(containers),
    contents.flatMap(({ items }) => items),
    readers,
  );

  const dropped = new Set(contents.flatMap(({ empty }) => empty));
  for (const { isSection, items } of contents) {
    const kept: string[] = [];
    for (const { key, node, tag } of items) {
      const original = originals.get(key);
      if (!original) {
        kept.push(key);
        continue;
      }
      const replaceable = isSection && tag !== 'ref' && !original.titled;
      dropped.add((replaceable && original.untitled.pop()) || node);
    }
    // What this container alone holds is an original to the next one.
    for (const key of kept) originals.set(key, { titled: true, untitled: [] });
  }
  return dropped.size > 0 ? withoutNodes(article, dropped) : article;
}
