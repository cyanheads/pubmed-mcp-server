/**
 * @fileoverview The subject of a JATS section, read as the names a reader would
 * ask for it by. A heading names it (`Conflicts of Interest`, `Disclosures` and
 * `Declaration of Competing Interest` are one subject), and where no heading does,
 * the type attributes declare it: ACS deposits its data availability statement as
 * `<notes notes-type="data-availability">`, and many publishers their
 * competing-interest statement as `<fn fn-type="COI-statement">`. (#374, #379)
 * @module src/services/ncbi/parsing/section-subjects
 */

import { attrOf, findAll, type JatsNode, tagNameOf, textContent } from './pmc-xml-helpers.js';
import { statesFunding } from './statement-wording.js';

/** One subject: the names its section goes by, and the headings and type values that carry it. */
interface SectionSubject {
  /**
   * Printed headings that name the subject but that no term is matched against,
   * beside the {@link names} and {@link types}. A term opening one of these would
   * ask for something else: `patient` for `patient consent`, `author` for `author
   * disclosures`.
   */
  headings?: readonly string[];
  /**
   * Headings publishers print over the section. One that begins another here is
   * left out: a term is matched by what it begins.
   */
  names: readonly string[];
  /** Type values that declare the subject, beside the {@link names} themselves. */
  types: readonly string[];
}

/** The two spellings of the word, each a name of the section. */
const ACKNOWLEDGMENT_SPELLINGS = ['acknowledgments', 'acknowledgements'] as const;

/** The same in {@link subjectKey} form. */
const ACKNOWLEDGMENTS: readonly string[] = ACKNOWLEDGMENT_SPELLINGS.map(subjectKey);

/** Headings on funding and acknowledgments at once that no separator splits: `Funding acknowledgement`. */
const FUNDING_ACKNOWLEDGMENTS: readonly string[] = ACKNOWLEDGMENT_SPELLINGS.flatMap((word) => [
  `funding ${word}`,
  `grant ${word}`,
  `${word} of funding`,
  `${word} of grant support`,
  `${word} of financial support`,
]);

/**
 * Subjects by the types and headings that carry them. The types are those 900 PMC
 * articles carry on an unheaded note or footnote and those the JATS tag library
 * suggests; the names are the headings the same articles print over the same types.
 * `financial-disclosure` is JATS's funding statement, and reads as one in 70 of
 * the 74 seen; `presented-by` and `participating-researchers` hold contributor
 * roles. `Declarations` heads a set of statements, so each of the five in it goes
 * by that name too.
 *
 * Ethics has a row because PMC types its headings wrong: PMC6935945 types three of
 * them `competing-interests`, and a listed heading is read before its type. (#379)
 */
const STATEMENTS: readonly SectionSubject[] = [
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
    headings: [
      'disclosures',
      'author disclosures',
      'conflict of interest declaration',
      'declaration of interests',
      'duality of interest',
    ],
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
    headings: [
      'role of the funding source',
      'role of the funder/sponsor',
      'statement of financial support',
      ...FUNDING_ACKNOWLEDGMENTS,
    ],
  },
  {
    names: ACKNOWLEDGMENT_SPELLINGS,
    types: ['ack'],
    headings: [
      ...FUNDING_ACKNOWLEDGMENTS,
      ...ACKNOWLEDGMENT_SPELLINGS.map((word) => `author ${word}`),
      'personal thanks',
      // Misspelled so in over a hundred PMC articles each.
      'acknowlegements',
      'aknowledgements',
      // The section in the other languages PMC holds.
      'agradecimentos',
      'agradecimientos',
      'danksagung',
      'danksagungen',
      'podziękowania',
      'remerciements',
      'ringraziamenti',
    ],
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
    // Bare `Contributions` heads what a paper adds as often as who wrote it.
    headings: ['authorship', 'authorship contributions', 'contributors', 'contributorship'],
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
    headings: ['source data'],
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
    headings: [
      'availability of data',
      'availability of supporting data',
      'code availability',
      'data and resource availability',
      'data, materials, and software availability',
    ],
  },
  {
    names: [
      'ethics approval and consent to participate',
      'ethics statement',
      'ethics declarations',
      'ethical approval and consent to participate',
      'ethical considerations',
      'ethical standards',
      'ethical statement',
      'institutional review board statement',
      'informed consent statement',
      'consent for publication',
      'consent to participate',
      'consent to publish',
      'declarations',
    ],
    types: ['ethics', 'ethics-approval'],
    headings: [
      'animal ethics',
      'compliance with ethical standards',
      'consent',
      'declaration of patient consent',
      'ethical approval',
      'ethics committee approval',
      'human and animal rights',
      'human ethics',
      'informed consent',
      'patient consent',
      'patient consent for publication',
      'statement of ethics',
      'study approval',
    ],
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
  { names: ['declarations'], types: ['declarations'] },
];

/**
 * The parts of a paper, by the headings they go by. Results and discussion are
 * here for their headings alone: PLOS types a `Discussion` `conclusions`. (#379)
 */
const BODY_SECTIONS: readonly SectionSubject[] = [
  { names: ['introduction', 'background'], types: ['intro'] },
  {
    names: [
      'methods and materials',
      'materials and methods',
      'patients and methods',
      'subjects and methods',
      'methodology',
      'experimental section',
      'experimental methods',
      'experimental procedures',
    ],
    types: ['methods'],
    headings: ['experimental', 'STAR methods'],
  },
  // Acta Crystallographica E types `Structural commentary` `conclusions` (PMC11974333).
  { names: ['results', 'findings'], types: [], headings: ['structural commentary'] },
  { names: ['discussion'], types: [] },
  { names: ['conclusions', 'concluding remarks'], types: [] },
];

const SUBJECTS: readonly SectionSubject[] = [...STATEMENTS, ...BODY_SECTIONS];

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
 * First words of a listed name that say nothing of its subject, in {@link
 * subjectKey} form: `potential` opens `potential conflicts of interest`. A term
 * names the subject only by going past one, so neither `experimental` nor
 * `experiments` asks for a methods section, and `experimental procedures` does.
 */
const GENERIC_OPENINGS: ReadonlySet<string> = new Set(
  [
    'additional',
    'current',
    'electronic',
    'experimental',
    'institutional',
    'list',
    'patients',
    'potential',
    'present',
    'sources',
    'subjects',
  ].map(subjectKey),
);

/**
 * Whether `term` begins `name`. It can stop inside a word (`suppl`), but one that
 * opens a listed name in whole words is read as those words: `support` heads a
 * funding statement, so it does not begin `supporting information`.
 */
function begins(name: string, term: string): boolean {
  if (term === '' || !name.startsWith(term)) return false;
  if (name === term) return true;
  const [first = ''] = name.split(' ', 1);
  if (term.length <= first.length && GENERIC_OPENINGS.has(first)) return false;
  return !NAME_OPENINGS.has(term) || name[term.length] === ' ';
}

/**
 * Type values that say nothing of the subject: JATS's catch-alls, F1000's review
 * status line, and the wrappers Europe PMC puts around a converted article's
 * history and its footnotes. `other`, numbered or not, holds data statements,
 * ethics approvals, ORCID lists and plain notes alike.
 */
const NO_SUBJECT: ReadonlySet<string> = new Set(
  ['other', 'custom', 'article-notes', 'fn-group', 'pub-status'].map(subjectKey),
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
 * (`materials|methods` is also `material and method`). `inHeadedBodySection`
 * leaves out the types this file lists (see {@link sectionSubjects}).
 * Undefined when no type names a subject.
 */
export function declaredSubjects(
  node: JatsNode,
  inHeadedBodySection = false,
): string[] | undefined {
  const types = [node, ...findAll(node, 'fn')].flatMap(typesOf);
  const names = types
    .flatMap((type) => {
      const parts = type.split('|');
      return [...parts, ...(parts.length > 1 ? [parts.join(' and ')] : [])];
    })
    .filter((type) => !(inHeadedBodySection && NAMES_BY_TYPE.has(subjectKey(type))))
    .flatMap(namesOfType);
  return names.length > 0 ? [...new Set(names)] : undefined;
}

/** Type values that are attribute shorthand, and either never printed as a heading or printed for something else. */
const TYPE_SHORTHAND: ReadonlySet<string> = new Set(
  ['ack', 'com', 'con', 'conflict', 'equal', 'intro', 'si'].map(subjectKey),
);

/** What `Declarations` heads: a set of statements, each with a heading or type of its own. */
export const DECLARATIONS = subjectKey('declarations');

/**
 * The names each printed heading stands for, both in {@link subjectKey} form. One
 * that two subjects share (`Financial disclosures`) stands for both, but
 * `Declarations` for itself alone, so the section around a set of statements is
 * not returned whole for one of them.
 */
const NAMES_BY_HEADING: ReadonlyMap<string, readonly string[]> = (() => {
  const index = new Map<string, readonly string[]>();
  for (const { headings = [], names, types } of SUBJECTS) {
    const keys = names.map(subjectKey);
    for (const heading of [...keys, ...[...types, ...headings].map(subjectKey)]) {
      if (TYPE_SHORTHAND.has(heading)) continue;
      index.set(heading, [...new Set([...(index.get(heading) ?? []), ...keys])]);
    }
  }
  return index.set(DECLARATIONS, [DECLARATIONS]);
})();

/**
 * Headings that name a statement on their own, in {@link subjectKey} form, but as
 * a subsection of the body are as often a paper's own topic: a study of HIV status
 * has a `Disclosure` subsection (PMC13836142), and a bibliometric one `Authorship`.
 */
const TOPIC_HEADINGS: ReadonlySet<string> = new Set(
  ['authorship', 'contributors', 'disclosure', 'support'].map(subjectKey),
);

/** Section numbering printed in a heading (`2.1`, `IV.`), as {@link subjectKey} leaves it. */
const LEADING_NUMBERS = /^(?:(?:\d+|[ivx]+) )+/;

/** A heading, or a part of one, in {@link subjectKey} form without its numbering. */
const headingKey = (text: string): string => subjectKey(text).replace(LEADING_NUMBERS, '');

/** Where a heading that names several subjects is split; one listed whole never is. */
const HEADING_SEPARATORS = /[,/;&]|\band\b/i;

/**
 * The names of every subject a printed heading names, or undefined when it names
 * none this file lists. The heading is read whole first, since `Ethics approval
 * and consent to participate` is one subject, then in the parts `and`, `&`, `/`,
 * `,` and `;` join: `Conflict of interest and funding` is two. A listed heading
 * inside a longer one does not count: `B cell lifespan is supported by innate
 * immunity` is not about funding, nor is `Experimental and computational workflow`
 * a methods section, though `Experimental` alone is. `inBodySection` is for a
 * heading nested in a body section (see {@link TOPIC_HEADINGS}), where `Vaccination
 * factors, willingness, payment, and acknowledgment` lists themes (PMC8920154) and
 * `Acknowledgments` alone is still that section. (#379, #399)
 */
export function headingSubjects(title: string, inBodySection = false): string[] | undefined {
  const namesOf = (key: string): readonly string[] | undefined => {
    if (inBodySection && TOPIC_HEADINGS.has(key)) return;
    return NAMES_BY_HEADING.get(key) ?? NAMES_BY_HEADING.get(key.replace(/ statement$/, ''));
  };
  const saysNothing = (part: string) =>
    GENERIC_OPENINGS.has(part) || (inBodySection && ACKNOWLEDGMENTS.includes(part));
  const names =
    namesOf(headingKey(title)) ??
    title
      .split(HEADING_SEPARATORS)
      .map(headingKey)
      .flatMap((part) => (saysNothing(part) ? [] : (namesOf(part) ?? [])));
  return names.length > 0 ? [...new Set(names)] : undefined;
}

/** Headings, beside a statement's own, that a body section gathering the end matter goes by. */
const END_MATTER_HEADINGS: ReadonlySet<string> = new Set(
  ['additional information', 'article information', 'author information', 'footnotes', 'notes'].map(
    subjectKey,
  ),
);

/**
 * Whether a heading gathers the closing statements of an article, so that the
 * sections under it are such statements and not topics of the paper: the Circulation
 * journals put `Disclosures` under `ARTICLE INFORMATION` in the `<body>`, and Europe
 * PMC moves whole back matter there. A statement's own heading does too, `Author
 * Contributions` over `Conflict of Interest`, and so does `Acknowledgments`. (#379)
 */
export function headsEndMatter(title: string): boolean {
  return (
    END_MATTER_HEADINGS.has(headingKey(title)) ||
    (headingSubjects(title)?.some(
      (name) => name === DECLARATIONS || ACKNOWLEDGMENTS.includes(name),
    ) ??
      false)
  );
}

/** A paragraph that opens with the heading of acknowledgments: `Acknowledgments. We thank…`. */
const OPENS_ACKNOWLEDGMENTS = /^\W*acknowledge?ments?\b/i;

/**
 * Whether an element is an `<ack>` of acknowledgments. Clinical Infectious Diseases and
 * Diabetes Care put a whole set of statements in one, under `Notes` or `Article
 * Information`, and about half of those hold no acknowledgments: under such a heading
 * one of its paragraphs has to open as them. (#399)
 */
function isAcknowledgments(node: JatsNode, title: string | undefined): boolean {
  if (tagNameOf(node) !== 'ack') return false;
  if (!title || !END_MATTER_HEADINGS.has(headingKey(title))) return true;
  return findAll(node, 'p').some((p) => OPENS_ACKNOWLEDGMENTS.test(textContent(p)));
}

/**
 * The names of every subject a section is about: what its deposited heading names,
 * and only where that names none, or there is no heading, what its element declares:
 * by its types (see {@link declaredSubjects}), and an `<ack>` by being one. The heading
 * comes first because it is what a reader sees, and PMC types some headed sections as
 * something else, as publishers put their funding or data statement in an `<ack>`.
 * (#379, #399)
 *
 * Acknowledgments are on funding too when a paragraph directly in them says who funded
 * the work, or that nobody did: many articles print it nowhere else (PMC12949228). A
 * section inside them that says so has subjects of its own.
 *
 * `inBodySection` is set for a section nested in a body section that is not
 * {@link headsEndMatter end matter}. There a heading this file does not list
 * outranks any type it does: PMC types by the words of a heading, so `Relational
 * contexts of HIV status disclosure`, in the Results of PMC13884491, is a
 * `COI-statement`, and Dove's journals type `Study population`, in the Results of
 * PMC6225908, `methods`. A subsection of the methods needs no type to be found: the
 * section around it is, and comes back whole.
 */
export function sectionSubjects(
  node: JatsNode,
  title: string | undefined,
  inBodySection = false,
): string[] | undefined {
  const subjects = namedSubjects(node, title, inBodySection);
  if (!subjects?.some((name) => ACKNOWLEDGMENTS.includes(name))) return subjects;
  return findAll(node, 'p').some((p) => statesFunding(textContent(p)))
    ? [...new Set([...subjects, ...namesOfType('funding')])]
    : subjects;
}

/** What {@link sectionSubjects} reads from the heading of a section, else from its element. */
function namedSubjects(
  node: JatsNode,
  title: string | undefined,
  inBodySection: boolean,
): string[] | undefined {
  const headed = title ? headingSubjects(title, inBodySection) : undefined;
  if (headed) return headed;
  const declared = declaredSubjects(node, title ? inBodySection : false);
  return isAcknowledgments(node, title)
    ? [...new Set([...(declared ?? []), ...ACKNOWLEDGMENTS])]
    : declared;
}

/** The first name of each statement `Declarations` heads, which no other subject shares. */
const DECLARED_STATEMENTS: ReadonlySet<string> = new Set(
  STATEMENTS.filter(({ names }) => names.length > 1 && names.includes('declarations')).map(
    ({ names: [first = ''] }) => subjectKey(first),
  ),
);

/**
 * The subjects of a section with no text of its own, given those of the sections
 * directly inside it. One that is a statement on something else makes it a set of
 * statements, which goes by `Declarations` and not by one of them, whatever its
 * heading or type says: Springer heads funding and conflicts `Compliance with
 * Ethical Standards` (PMC5318321), and wraps ethics, consent and competing interests
 * in one `COI-statement` note (PMC5580284). Returned whole for one subject, either
 * brings the others along. A section known by its type alone changes only when what
 * it declares is among the statements inside, and so still found. (#379)
 */
export function subjectsAround(
  subjects: string[],
  inside: readonly (string[] | undefined)[],
  headed: boolean,
): string[] {
  const statements = (names: string[] = []) =>
    names.filter((name) => DECLARED_STATEMENTS.has(name));
  const own = statements(subjects);
  const nested = inside.map(statements).filter((names) => names.length > 0);
  const isOwn = (names: string[]) => names.some((name) => own.includes(name));
  const gathers = own.length > 0 && !nested.every(isOwn) && (headed || nested.some(isOwn));
  return gathers ? [DECLARATIONS] : subjects;
}

/**
 * The names of a section's subjects that one of `terms`, each in {@link
 * subjectKey} form, begins. A term inside a name does not match it: `materials`
 * asks for a methods section, not for a statement on the availability of data and
 * materials.
 */
export function matchedSubjects(subjects: string[] | undefined, terms: string[]): string[] {
  return (subjects ?? []).filter((name) => terms.some((term) => begins(name, term)));
}
