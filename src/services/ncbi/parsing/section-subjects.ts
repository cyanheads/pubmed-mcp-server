/**
 * @fileoverview The subject a JATS section declares in its type attributes
 * rather than in a heading: ACS deposits its data availability statement as
 * `<notes notes-type="data-availability">`, and many publishers their
 * competing-interest statement as `<fn fn-type="COI-statement">`. The type is
 * read as the names a reader would ask for the statement by. (#374)
 * @module src/services/ncbi/parsing/section-subjects
 */

import { attrOf, findAll, type JatsNode } from './pmc-xml-helpers.js';

/** One subject: the names its statement goes by, and the type values that declare it. */
interface SectionSubject {
  /**
   * Headings publishers print over the statement. One that begins another here is
   * left out: a term is matched by what it begins.
   */
  names: readonly string[];
  /** Type values that declare the subject, beside the {@link names} themselves. */
  types: readonly string[];
}

/**
 * Subjects by the types that declare them. The types are those 900 PMC articles
 * carry on an unheaded note or footnote and those the JATS tag library suggests;
 * the names are the headings the same articles print over the same types.
 * `financial-disclosure` is JATS's funding statement, and reads as one in 70 of
 * the 74 seen; `presented-by` and `participating-researchers` hold contributor
 * roles. `Declarations` heads a set of statements, so each of the four in it goes
 * by that name too.
 */
const SUBJECTS: readonly SectionSubject[] = [
  {
    names: [
      'conflicts of interest statement',
      'conflicts of interest disclosure',
      'competing interests statement',
      'competing financial interests',
      'declaration of interests statement',
      'declaration of competing interests',
      'declaration of conflicting interests',
      'declaration of conflicts of interest',
      'disclosure statement',
      'disclosure of interests',
      'disclosure of conflicts of interest',
      'disclosure of potential conflicts of interest',
      'potential conflicts of interest',
      'financial disclosures',
      'COI statement',
      'declarations',
    ],
    types: ['conflict', 'conflict-interest', 'conflict-of-interest', 'competing-interests'],
  },
  {
    names: [
      'funding statement',
      'funding information',
      'funding sources',
      'funding support',
      'sources of funding',
      'sources of support',
      'financial support and sponsorship',
      'financial disclosures',
      'grant support',
      'grant information',
      'support',
      'declarations',
    ],
    types: ['funding', 'financial-disclosure', 'financial-support', 'supported-by'],
  },
  {
    names: [
      'author contributions statement',
      'authorship contributions statement',
      'contributions statement',
      'contributions of authors',
      'contributorship statement',
      'CRediT authorship contribution statement',
      'CRediT author statement',
      'declarations',
    ],
    types: ['con', 'author-contributions', 'participating-researchers', 'presented-by'],
  },
  {
    names: [
      'supporting information available',
      'supporting materials',
      'electronic supplementary material',
      'supplemental digital content',
      'additional files',
      ...['supplementary', 'supplemental'].flatMap((word) =>
        [
          'material',
          'information',
          'data',
          'files',
          'figures',
          'tables',
          'appendix',
          'content',
        ].map((noun) => `${word} ${noun}`),
      ),
    ],
    types: ['si', 'supporting-information', 'supplement', 'supplementary', 'supplemental'],
  },
  {
    names: [
      'data availability statement',
      'data and code availability',
      'data and materials availability',
      'data, code, and materials availability',
      'data, materials, and code availability',
      'data sharing statement',
      'data access statement',
      'data accessibility statement',
      'data statement',
      'code and data availability',
      'availability of data and materials',
      'availability of data and code',
      'declarations',
    ],
    types: ['data-availability', 'data-sharing', 'data-access', 'data-accessibility'],
  },
  { names: ['abbreviations', 'list of abbreviations'], types: ['abbr'] },
  { names: ['equal contributions', 'contributed equally'], types: ['equal'] },
  {
    names: [
      'present addresses',
      'current addresses',
      'present affiliations',
      'current affiliations',
      'author present addresses',
    ],
    types: ['present-address', 'current-aff'],
  },
  { names: ['corresponding authors', 'correspondence'], types: ['corresp'] },
  { names: ['communicated by'], types: ['com'] },
  { names: ['introduction'], types: ['intro'] },
  { names: ['declarations'], types: ['declarations'] },
];

/**
 * Reduce a type value, or a term a caller typed, to the form subjects are
 * compared in: lower-case words of letters and digits, one space apart, `&` read
 * as `and`, apostrophes dropped and each word's plural `s` cut, so `Authors’
 * contributions` and `author-contribution` are one. Empty for text with no letter
 * or digit.
 */
export function subjectKey(text: string): string {
  return text
    .toLowerCase()
    .replace(/['’‘`]/g, '')
    .replaceAll('&', ' and ')
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean)
    .map((word) => (word.length > 3 && word.endsWith('s') ? word.slice(0, -1) : word))
    .join(' ');
}

/**
 * The names each type value stands for, both in {@link subjectKey} form. A listed
 * type wins over a name two subjects share.
 */
const NAMES_BY_TYPE: ReadonlyMap<string, readonly string[]> = new Map(
  (['names', 'types'] as const).flatMap((field) =>
    SUBJECTS.flatMap((subject) => {
      const names = subject.names.map(subjectKey);
      return subject[field].map((value) => [subjectKey(value), names] as const);
    }),
  ),
);

/** Each run of whole words that begins a listed name, in {@link subjectKey} form. */
const NAME_OPENINGS: ReadonlySet<string> = new Set(
  [...NAMES_BY_TYPE.values()].flat().flatMap((name) => {
    const words = name.split(' ');
    return words.map((_, index) => words.slice(0, index + 1).join(' '));
  }),
);

/**
 * Whether `term` begins `name`. It can stop inside a word (`suppl`), but one that
 * opens a listed name in whole words is read as those words: `support` heads a
 * funding statement, so it does not begin `supporting information`.
 */
function begins(name: string, term: string): boolean {
  if (term === '' || !name.startsWith(term)) return false;
  return !NAME_OPENINGS.has(term) || name === term || name[term.length] === ' ';
}

/**
 * Type values that say nothing of the subject: JATS's catch-alls, F1000's review
 * status line, and the wrapper Europe PMC puts around a converted article's
 * history. `other`, numbered or not, holds data statements, ethics approvals,
 * ORCID lists and plain notes alike.
 */
const NO_SUBJECT: ReadonlySet<string> = new Set(
  ['other', 'custom', 'article-notes', 'pub-status'].map(subjectKey),
);

/** The names of one declared type: its subject's, or for an unlisted type its own words. */
function namesOfType(type: string): readonly string[] {
  const key = subjectKey(type);
  if (!key || NO_SUBJECT.has(key.replace(/\d+$/, ''))) return [];
  return NAMES_BY_TYPE.get(key) ?? [key];
}

/** The type values `node` carries, a `custom` one read from the attribute that spells it out. */
function typesOf(node: JatsNode): string[] {
  return ['notes-type', 'content-type', 'sec-type', 'fn-type', 'custom-type'].flatMap(
    (name) => attrOf(node, name) ?? [],
  );
}

/**
 * The names of every subject a section element declares: by its own type, and by
 * the type of each `<fn>` directly inside it. JATS joins the types of a section
 * that has several with `|`, and each is read, and all of them as one
 * (`materials|methods` is also `material and method`). Undefined when no type
 * names a subject.
 */
export function declaredSubjects(node: JatsNode): string[] | undefined {
  const types = [node, ...findAll(node, 'fn')].flatMap(typesOf);
  const names = types.flatMap((type) => {
    const parts = type.split('|');
    return [...parts, ...(parts.length > 1 ? [parts.join(' and ')] : [])].flatMap(namesOfType);
  });
  return names.length > 0 ? [...new Set(names)] : undefined;
}

/**
 * The declared names that one of `terms`, each in {@link subjectKey} form,
 * begins. A term inside a name does not match it: `materials` asks for a methods
 * section, not for a statement on the availability of data and materials.
 */
export function matchedSubjects(subjects: string[] | undefined, terms: string[]): string[] {
  return (subjects ?? []).filter((name) => terms.some((term) => begins(name, term)));
}
