/**
 * @fileoverview Which files a PMC article's figures and supplementary items link, and
 * which elements link a supplementary file with no `<supplementary-material>` around
 * it. Publishers deposit one in several elements: a `<supplementary-material>` naming
 * one file or ten, a `<media>` standing alone in a paragraph or table cell, an
 * `<inline-supplementary-material>` in a sentence, or a `<fig>` with nothing in it but
 * the file. These rules read structure alone; the article parser renders what they
 * find. (#387)
 * @module src/services/ncbi/parsing/pmc-asset-files
 */

import {
  attrOf,
  childrenOf,
  findAll,
  findOne,
  type JatsNode,
  tagNameOf,
  textContentExcluding,
} from './pmc-xml-helpers.js';

/** Pointer elements an asset's `<alternatives>` can offer its file through. */
const ASSET_POINTER_TAGS: ReadonlySet<string> = new Set(['graphic', 'media']);

/** A supplementary file linked from running text, its content the words of the link. */
export const INLINE_SUPPLEMENT_TAG = 'inline-supplementary-material';

/** The name of the file an element links, as deposited; undefined when it names none. */
export function fileNameOf(node: JatsNode | undefined): string | undefined {
  return (node && attrOf(node, 'xlink:href')) || undefined;
}

/** True for a link to a web address, where a file PMC holds is named by its bare name. */
const isWebAddress = (href: string | undefined): boolean => /^https?:\/\//i.test(href ?? '');

/**
 * The `<graphic>`/`<media>` pointer an asset hangs its file on, and the element
 * a deposit may hang the label and caption on instead of on the asset itself.
 *
 * A direct child wins, a `<graphic>` before a `<media>`. Without one, the
 * pointer is read from the asset's `<alternatives>`, where publishers offer the
 * same figure in several file formats — the fallback `<table-wrap>` and
 * `<disp-formula>` already apply to their own `<alternatives>` children. (#142)
 *
 * A `<supplementary-material>`'s is the first of its {@link supplementFiles}, which can
 * sit deeper in it. (#387)
 */
export function assetPointer(node: JatsNode): JatsNode | undefined {
  const [first] = tagNameOf(node) === 'supplementary-material' ? supplementFiles(node) : [];
  return (
    first?.pointer ??
    findOne(node, 'graphic') ??
    findOne(node, 'media') ??
    alternativePointer(findOne(node, 'alternatives'))
  );
}

/**
 * The `<graphic>`/`<media>` an `<alternatives>` offers for display: one whose
 * `@specific-use` names the web (`web`, `web-version`, `web-only`), else the
 * first in document order that names a file rather than a web address, else the
 * first. JATS4R marks the renderings of one figure `web` and
 * `print` exactly this way, and keying on that attribute needs no list of file
 * formats to rank, which would have to track every publisher's spelling of
 * them. Rockefeller University Press puts its video player's address ahead of the
 * file (PMC12237252), and only the file is one PMC holds. Not `selectAlternative`:
 * that picks the rendering whose *text* stands for the element, and a pointer
 * carries a file reference, not text. (#142, #387)
 */
function alternativePointer(alternatives: JatsNode | undefined): JatsNode | undefined {
  if (!alternatives) return;
  const pointers = childrenOf(alternatives).filter((child) =>
    ASSET_POINTER_TAGS.has(tagNameOf(child) ?? ''),
  );
  return (
    pointers.find((pointer) => attrOf(pointer, 'specific-use')?.toLowerCase().includes('web')) ??
    pointers.find((pointer) => !isWebAddress(fileNameOf(pointer))) ??
    pointers[0]
  );
}

/** What a `<fig>` can carry beside its file and still say nothing about it. */
const IDENTIFIER_ONLY: ReadonlySet<string> = new Set(['object-id']);

/** True for a `<fig>` that names a file and has no label, caption, or other text of its own. */
function isBareFigure(fig: JatsNode): boolean {
  return fileNameOf(assetPointer(fig)) !== undefined && !textContentExcluding(fig, IDENTIFIER_ONLY);
}

/** The kinds of `<media>` a figure shows rather than offers for download. */
const SHOWN_MEDIA_TYPES: ReadonlySet<string | undefined> = new Set(['audio', 'image', 'video']);

/**
 * True for a `<fig>` that is only the wrapper of a supplementary document: a lone
 * `<media>` the deposit does not mark as an image, video, or sound, and nothing said
 * of it. BMJ deposits a paper's peer review PDF this way (PMC13875220), and AME its
 * data sharing statement (PMC13838519). A figure with a label, a caption, or a
 * `<graphic>` is a figure whatever file it holds. (#387)
 */
export function isSupplementFigure(fig: JatsNode): boolean {
  const pointer = assetPointer(fig);
  return (
    pointer !== undefined &&
    tagNameOf(pointer) === 'media' &&
    !SHOWN_MEDIA_TYPES.has(attrOf(pointer, 'mimetype')) &&
    findAll(findOne(fig, 'alternatives'), 'graphic').length === 0 &&
    isBareFigure(fig)
  );
}

/**
 * Elements whose own content a `<media>` directly inside them is: a figure's image, a
 * figure group's video (PMC13784901), one rendering of a table or formula.
 */
const MEDIA_HOLDER_TAGS: ReadonlySet<string> = new Set([
  'alternatives',
  'chem-struct',
  'chem-struct-wrap',
  'disp-formula',
  'fig',
  'fig-group',
  'inline-formula',
  'supplementary-material',
  'table-wrap',
]);

/**
 * True for a `<media>` that links a supplementary file by itself, given the tag of the
 * element it sits in: BMC and Springer deposited each `Additional file` that way until
 * about 2017 (PMC5123239). (#387)
 */
export function isLoneMedia(media: JatsNode, parentTag: string | undefined): boolean {
  return fileNameOf(media) !== undefined && !MEDIA_HOLDER_TAGS.has(parentTag ?? '');
}

/** The names of the files a figure, supplementary item, or table links, in document order. */
export function filesOf(node: JatsNode): string[] {
  const pointers =
    tagNameOf(node) === 'supplementary-material'
      ? supplementFiles(node).map(({ pointer }) => pointer)
      : [assetPointer(node)];
  return pointers.map(fileNameOf).filter((name) => name !== undefined);
}

/** One file of a supplementary item. */
export interface SupplementFile {
  /**
   * The child of the item it sits in, or of the item's `<caption>`: the statement that
   * is about this file. The element itself when nothing holds it.
   */
  readonly holder: JatsNode;
  /** The element that names the file, and may carry a label and caption for it. */
  readonly pointer: JatsNode;
  /** The outermost element that is only this file, a `<fig>` or `<alternatives>` around the pointer included. */
  readonly wrapper: JatsNode;
}

/** Elements inside a supplementary item whose images and files are their own, not the item's. */
const SEPARATE_CONTENT_TAGS: ReadonlySet<string> = new Set([
  'chem-struct',
  'chem-struct-wrap',
  'disp-formula',
  'inline-formula',
  'supplementary-material',
  'table-wrap',
]);

/**
 * The files a `<supplementary-material>` links, in document order and at any depth: on a
 * `<graphic>` or `<media>`, in a paragraph or its caption as an
 * `<inline-supplementary-material>` (PMC9488585), or in a `<fig>` that says nothing of
 * it (PMC13454880). An `<alternatives>` offers one file in several formats and counts
 * once. Left out is what has an entry or a place of its own: an item inside this one, a
 * figure with a label or caption, and the images of a table or formula. (#387)
 */
export function supplementFiles(item: JatsNode): SupplementFile[] {
  const files: SupplementFile[] = [];
  const visit = (parent: JatsNode, holder?: JatsNode): void => {
    for (const child of childrenOf(parent)) {
      const tag = tagNameOf(child);
      if (!tag || SEPARATE_CONTENT_TAGS.has(tag)) continue;
      if (tag === 'fig' && !isBareFigure(child)) continue;
      const within = holder ?? (tag === 'caption' ? undefined : child);
      const pointer =
        tag === 'fig'
          ? assetPointer(child)
          : tag === 'alternatives'
            ? alternativePointer(child)
            : ASSET_POINTER_TAGS.has(tag) || tag === INLINE_SUPPLEMENT_TAG
              ? child
              : undefined;
      if (pointer && fileNameOf(pointer)) {
        files.push({ holder: within ?? child, pointer, wrapper: child });
      } else visit(child, within);
    }
  };
  visit(item);
  return files;
}
