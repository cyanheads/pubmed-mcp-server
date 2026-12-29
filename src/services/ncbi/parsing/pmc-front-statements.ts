/**
 * @fileoverview Reads the acknowledgments and the statements on funding, competing
 * interests, author contributions, data availability and ethics that a publisher
 * deposits in `<article-meta>` alone, where no other reader looks:
 * `<funding-statement>`s, and the footnotes and paragraphs of `<author-notes>`. A
 * heading says what one is on, else its type, else its own words. (#380, #395, #399)
 * @module src/services/ncbi/parsing/pmc-front-statements
 */

import type { ParsedPmcSection } from '../types.js';
import {
  childrenOf,
  findAll,
  findAllDescendants,
  findOne,
  type JatsNode,
  tagNameOf,
  textContent,
} from './pmc-xml-helpers.js';
import { DECLARATIONS, declaredSubjects, headingSubjects, subjectKey } from './section-subjects.js';
import {
  isEqualContribution,
  statesFunding,
  statesInterests,
  statesThanks,
} from './statement-wording.js';

/** How the article parser reads a footnote: one entry per paragraph or block in it. */
type ParagraphReader = (footnote: JatsNode) => string[];

/** A heading and the names of the subjects it is on; `supplied` when the article prints none. */
interface Heading {
  names: string[];
  supplied?: true;
  title: string;
}

/** A statement as it is gathered. */
interface Statement extends Heading {
  paragraphs: string[];
}

const supplied = (title: string): Heading => ({
  names: headingSubjects(title) ?? [],
  supplied: true,
  title,
});

/** The section a statement comes back as, for the paragraphs of it that are kept. */
const toSection = (
  { names, supplied: isSupplied, title }: Heading,
  paragraphs: readonly string[],
): ParsedPmcSection => ({
  title,
  ...(isSupplied && { suppliedTitle: true }),
  subjects: names,
  text: paragraphs.join('\n\n'),
});

const ACKNOWLEDGMENTS = supplied('Acknowledgments');
/** Titled as Europe PMC titles the funding statements it moves into `<body>`. */
const FUNDING = supplied('Funding Statement');
const INTERESTS = supplied('Competing Interests');
const CONTRIBUTIONS = supplied('Author Contributions');

/** The subjects read here, each under the title a statement printed with none takes. */
const SUBJECTS: readonly Heading[] = [
  ACKNOWLEDGMENTS,
  FUNDING,
  INTERESTS,
  CONTRIBUTIONS,
  supplied('Data Availability'),
  supplied('Ethics Statement'),
];

/** The subjects a paragraph's own words can say, each with what a title that joins several calls it. */
const WORDED: readonly { name: string; states: (text: string) => boolean; subject: Heading }[] = [
  { name: 'Acknowledgments', states: statesThanks, subject: ACKNOWLEDGMENTS },
  { name: 'Funding', states: statesFunding, subject: FUNDING },
  { name: 'Competing Interests', states: statesInterests, subject: INTERESTS },
];

const LIST = new Intl.ListFormat('en');

/**
 * What a paragraph is on by its own words, undefined when they do not say. eNeuro puts
 * thanks and grants in one paragraph, and others grants and interests; it is one
 * statement on each, under a title that names them all (`Acknowledgments and
 * Funding`), so no term finds a section whose title hides why.
 */
function wordedSubject(text: string): Heading | undefined {
  const stated = WORDED.filter(({ states }) => states(text));
  return stated.length > 1
    ? supplied(LIST.format(stated.map(({ name }) => name)))
    : stated[0]?.subject;
}

/**
 * The subjects read here that `names` are of, told by the first name of each, which
 * no other subject shares: `declarations` and `financial disclosures` are names of
 * several.
 */
function subjectsIn(names: readonly string[] | undefined): Heading[] {
  return SUBJECTS.filter(({ names: [first = ''] }) => names?.includes(first));
}

/** The subject read here that an element's own type declares. */
function declaredSubject(node: JatsNode): Heading | undefined {
  return subjectsIn(declaredSubjects(node))[0];
}

/** Longest text read as a heading, in characters. */
const MAX_HEADING = 60;

/** A heading run into its paragraph: `Competing interests: The authors…`, `Funding. This work…`. */
const RUN_IN_HEADINGS: readonly RegExp[] = [
  new RegExp(`^([^:：\\n]{2,${MAX_HEADING}})[:：]\\s*`),
  new RegExp(`^([^.–—\\n]{2,${MAX_HEADING}})[.–—]\\s+`),
];

/**
 * The listed heading a paragraph opens with or consists of, on any subject, and the
 * text after it. Bare `Contributions` is one here, as AME's journals print it over
 * who did what; over a section it is as often what the paper adds.
 */
function headingOf(text: string): (Heading & { rest: string }) | undefined {
  const read = (heading: string, rest: string) => {
    const title = heading.trim();
    const names =
      subjectKey(title) === 'contribution' ? CONTRIBUTIONS.names : headingSubjects(title);
    return names && { names, rest, title };
  };
  for (const pattern of RUN_IN_HEADINGS) {
    const match = pattern.exec(text);
    const found = match?.[1] && read(match[1], text.slice(match[0].length));
    if (found) return found;
  }
  return text.length <= MAX_HEADING ? read(text.replace(/[\s:：.]+$/, ''), '') : undefined;
}

/**
 * A paragraph on whom to write to, who reviewed the paper, or where to read its
 * statements (`Go to Neurology.org/N for full disclosures`): never part of one.
 */
const NOT_A_STATEMENT =
  /^\W{0,5}(?:address (?:all |for )?(?:correspondence|reprint)|correspond|go to |reprint|reviewers?:)/i;

/**
 * Gathers statements from footnotes, one per subject, in the order they open; the
 * paragraphs of a later one on the same subject follow, as F1000Research deposits its
 * funding in two `<funding-statement>`s.
 */
class StatementReader {
  readonly statements: Statement[] = [];

  private open(heading: Heading): Statement {
    const about = subjectsIn(heading.names);
    const found = this.statements.find((statement) => {
      const other = subjectsIn(statement.names);
      return other.length === about.length && other.every((subject, i) => subject === about[i]);
    });
    if (found) return found;
    const statement: Statement = { ...heading, paragraphs: [] };
    this.statements.push(statement);
    return statement;
  }

  /**
   * Read the paragraphs of one footnote or `<funding-statement>` whose type declares
   * `declared`. A heading opens a statement, or closes the one before it when it is
   * on a subject not read here; `Declaration:` says none, so what it heads is on what
   * the type or the words say. Then the type opens one, or where there is none, words
   * on a subject the open one is not on; anything else goes on with the open one, or
   * is no statement.
   */
  read(paragraphs: readonly string[], declared: Heading | undefined): void {
    let current: Statement | undefined;
    for (const text of paragraphs) {
      const heading = headingOf(text);
      if (heading) {
        const { names, rest, title } = heading;
        const namesNone = names.every((name) => name === DECLARATIONS);
        const about = namesNone ? ((declared ?? wordedSubject(rest))?.names ?? []) : names;
        current = subjectsIn(about).length > 0 ? this.open({ names: about, title }) : undefined;
        if (rest) current?.paragraphs.push(rest);
        continue;
      }
      if (NOT_A_STATEMENT.test(text)) {
        current = undefined;
        continue;
      }
      if (declared) {
        if (!current && !isEqualContribution(text)) current = this.open(declared);
      } else {
        const worded = wordedSubject(text);
        const open = subjectsIn(current?.names);
        if (worded && !subjectsIn(worded.names).every((subject) => open.includes(subject)))
          current = this.open(worded);
      }
      current?.paragraphs.push(text);
    }
  }
}

/** The paragraphs of a `<fn>` or `<p>` without its `<label>`, the mark that ties it to an author's name. */
function paragraphsOf(node: JatsNode, readParagraphs: ParagraphReader): string[] {
  const content =
    tagNameOf(node) === 'p'
      ? [node]
      : childrenOf(node).filter((child) => tagNameOf(child) !== 'label');
  return readParagraphs({ fn: content });
}

/** The footnotes and paragraphs directly in an `<author-notes>`, its `<corresp>`s left out. */
const notesIn = (notes: JatsNode): JatsNode[] =>
  childrenOf(notes).filter((child) => ['fn', 'p'].includes(tagNameOf(child) ?? ''));

/**
 * An `<author-notes>` with a title and paragraphs of its own, as one statement on
 * every subject in it. JAMA's journals deposit their `Article Information` so, and
 * its untyped paragraphs (`Concept and design: …`, `Group Information: …`) cannot be
 * told apart by statement, so it is read whole but for the correspondence. Undefined
 * for any other, whose footnotes are read one by one, and for one that holds none of
 * the statements read here.
 */
function titledNotes(notes: JatsNode, readParagraphs: ParagraphReader): Statement | undefined {
  const title = textContent(findOne(notes, 'title'));
  if (!title || findAll(notes, 'p').length === 0) return;
  const names = new Set<string>();
  const paragraphs: string[] = [];
  for (const child of notesIn(notes)) {
    const text = paragraphsOf(child, readParagraphs).join('\n\n');
    if (!text || NOT_A_STATEMENT.test(text)) continue;
    paragraphs.push(text);
    const declared = declaredSubject(child);
    const about = declared
      ? [declared]
      : subjectsIn((headingOf(text) ?? wordedSubject(text))?.names);
    for (const name of about.flatMap((subject) => subject.names)) names.add(name);
  }
  return names.size > 0 ? { names: [...names], paragraphs, title } : undefined;
}

/** Text as its lower-case words, whatever spacing and punctuation divide them. */
function wordsOf(text: string): string[] {
  return text
    .normalize('NFKC')
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
}

/**
 * Whether a text holds `words` one after another: a test that reads each text once,
 * however often either repeats itself (Knuth–Morris–Pratt). No text holds an empty run.
 */
function runFinder(words: readonly string[]): (text: readonly string[]) => boolean {
  /** How far a match of the words so far reaches when `word` follows it. */
  const extend = (matched: number, word: string): number => {
    let length = matched;
    while (length > 0 && words[length] !== word) length = overlaps[length - 1] ?? 0;
    return words[length] === word ? length + 1 : 0;
  };
  /** At each word, the length of the longest opening of `words` that ends there, itself excluded. */
  const overlaps = [0];
  for (const word of words.slice(1)) overlaps.push(extend(overlaps.at(-1) ?? 0, word));
  return (text) => {
    let matched = 0;
    return text.some((word) => {
      matched = extend(matched, word);
      return matched > 0 && matched === words.length;
    });
  };
}

/**
 * Fewest words that tell one paragraph from another. `None declared.` and `Nil.`
 * answer several questions alike, so a shorter one counts as printed only in a
 * section on the same subject.
 */
const MIN_DISTINCT_WORDS = 5;

/** The sections of an article by their words, asked which already print a paragraph. */
class PrintedText {
  private readonly entries: { section: ParsedPmcSection; words: string[] }[] = [];

  add(sections: readonly ParsedPmcSection[]): void {
    for (const section of sections) {
      this.entries.push({ section, words: wordsOf(section.text) });
      this.add(section.subsections ?? []);
    }
  }

  /**
   * Whether a section prints `text` word for word in its own text. The first that does
   * is marked with each subject of `names` that none of them is on, so the `sections`
   * filter finds the statement where it is printed.
   */
  holds(text: string, names: readonly string[]): boolean {
    const words = wordsOf(text);
    const about = subjectsIn(names);
    const isOn = ({ section }: { section: ParsedPmcSection }, subject: Heading) =>
      subjectsIn(section.subjects).includes(subject);
    const isShort = words.length < MIN_DISTINCT_WORDS;
    const isPrintedIn = runFinder(words);
    const holders = this.entries.filter(
      (entry) =>
        (!isShort || about.some((subject) => isOn(entry, subject))) && isPrintedIn(entry.words),
    );
    const [first] = holders;
    if (!first) return false;
    const unmarked = about.filter((subject) => !holders.some((entry) => isOn(entry, subject)));
    if (unmarked.length > 0)
      first.section.subjects = [
        ...new Set([
          ...(first.section.subjects ?? []),
          ...unmarked.flatMap((subject) => subject.names),
        ]),
      ];
    return true;
  }
}

/**
 * The statements `<article-meta>` holds that no section of `printed` — the sections
 * read from the rest of the article, in document order — already prints, as sections
 * of their own: under the heading a statement prints, which leaves its text, or else
 * under its subject. A paragraph one of `printed` holds is left out, and that section
 * is marked with the subject. `readParagraphs` reads a footnote. (#380)
 */
export function extractFrontStatements(
  articleMeta: JatsNode | undefined,
  printed: readonly ParsedPmcSection[],
  readParagraphs: ParagraphReader,
): ParsedPmcSection[] {
  const sections: ParsedPmcSection[] = [];
  const reader = new StatementReader();
  for (const notes of findAll(articleMeta, 'author-notes')) {
    const titled = titledNotes(notes, readParagraphs);
    if (titled) {
      sections.push(toSection(titled, titled.paragraphs));
      continue;
    }
    for (const note of notesIn(notes)) {
      const declared = declaredSubject(note);
      // A labelled `con` footnote marks an author's name: equal contribution, a study group.
      if (declared === CONTRIBUTIONS && textContent(findOne(note, 'label'))) continue;
      reader.read(paragraphsOf(note, readParagraphs), declared);
    }
  }
  for (const statement of findAllDescendants(articleMeta, 'funding-statement'))
    reader.read(readParagraphs(statement), FUNDING);
  if (reader.statements.length === 0) return sections;

  const text = new PrintedText();
  text.add([...printed, ...sections]);
  for (const statement of reader.statements) {
    const unprinted = [...new Set(statement.paragraphs)].filter(
      (paragraph) => !text.holds(paragraph, statement.names),
    );
    if (unprinted.length === 0) continue;
    const section = toSection(statement, unprinted);
    sections.push(section);
    text.add([section]);
  }
  return sections;
}
