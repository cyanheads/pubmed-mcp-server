/**
 * @fileoverview PubMed search field tags — the one set `pubmed_search_articles`
 * reads for its blank-query check and its advice on a clause PubMed matched
 * nothing for (its field, and the proximity search it can take instead), and
 * `pubmed_spell_check` reads to keep the value of an indexed field as written.
 * @module src/services/ncbi/field-tags
 */

/**
 * PubMed search field tags, lowercased: the tags in PubMed's search-field help,
 * their full names, ESearch's own field names, and the other names ESearch reads
 * for the same fields, each confirmed live to be
 * read as a field tag — a bare `[pdat]` returns "No items found." PubMed searches
 * the content of any other bracket as text (`[18F]`, `[cancer]`, `[smith j]`, and
 * `[ab]` all return matches). A tag missing here fails safe: its bare form is
 * sent and answered as an ordinary zero-hit search, and spell-check treats its
 * bracket like any other.
 */
const PUBMED_FIELD_TAGS: ReadonlySet<string> = new Set(
  [
    '1au|ad|aid|all|au|auid|book|cn|cois|crdt|dcom|doi|dp|ed|edat|fau|filter|fir|gr|ip|ir',
    'isbn|jid|la|lastau|lid|lr|majr|mh|mhda|nm|ot|pa|pg|pl|pmid|ps|pt|pubn|rn|sb|sh|si|so',
    'ta|ti|tiab|tt|tw|vi|affl|aucl|auth|cdat|cnty|coln|ecno|eid|epdat|epdt|faut|filt|finv',
    'full|grnt|iss|jour|lang|laut|mdat|mesh|otrm|page|papx|pdat|pid|ppdat|ppdt|ptyp|subh',
    'subs|titl|vol|word|author|editor|issue|subset|title|volume',
    'keyword|affiliation|all fields|author - corporate|author - first|author - identifier',
    'author - last|author cluster id|completion date|conflict of interest statements',
    'corporate author|create date|date - completion|date - create|date - entry|date - mesh',
    'date - modification|date - publication|ec/rn number|electronic publication date',
    'entry date|extended pmid|first author name|full author name|full investigator name',
    'grants and funding|investigator|journal|language|last author name|location id',
    'mesh date|mesh major topic|mesh subheading|mesh terms|modification date|other term',
    'pagination|personal name as subject|pharmacological action|place of publication',
    'print publication date|publication date|publication type|publisher|publisher id',
    'secondary source id|subheading|subject - personal name|supplementary concept|text word',
    'title/abstract|transliterated title',
    'affil|author - full|author name|collective name|country|cy|date|date - entrez|date completed',
    'date revised|ec|entrez date|fauth|first author|full investigator|grant|grant number',
    'investigator - full|is|journal name|last author|lauth|mj|nlmid|page number|personal name',
    'pharm action|pii|substance|substance name|text|title word|title/abstract word|uid',
  ]
    .join('|')
    .split('|'),
);

/**
 * The field tags whose value is words of the record's own text — Title/Abstract,
 * Title, Text Word, Other Term, Transliterated Title, All Fields, and Conflict
 * of Interest Statements, by tag, full name, or ESearch field name. Every other
 * field matches against an index (MeSH headings, publication types, journal
 * abbreviations, author names, subsets, language codes) that ESpell's dictionary
 * does not hold. (#259)
 */
const FREE_TEXT_FIELD_TAGS: ReadonlySet<string> = new Set([
  'tiab',
  'title/abstract',
  'ti',
  'title',
  'titl',
  'title word',
  'title/abstract word',
  'tw',
  'text',
  'text word',
  'word',
  'ot',
  'other term',
  'otrm',
  'keyword',
  'tt',
  'transliterated title',
  'all',
  'all fields',
  'cois',
  'conflict of interest statements',
]);

/** Which index a PubMed field tag searches, as advice on a clause matching nothing tells them apart. */
export type FieldTagGroup = 'mesh' | 'journal' | 'language' | 'other';

/**
 * The field tags of the indexes a clause matching nothing is advised by, by
 * tag, full name, or ESearch field name: MeSH vocabulary — headings, major
 * topics, supplementary concepts, pharmacological actions, subheadings, and
 * publication types, every record type `pubmed_lookup_mesh` resolves — then
 * journals and languages. Every other field tag is `other`. (#294)
 */
const FIELD_TAG_GROUPS: ReadonlyMap<string, Exclude<FieldTagGroup, 'other'>> = new Map([
  ...[
    'mh',
    'mesh',
    'mesh terms',
    'majr',
    'mesh major topic',
    'mj',
    'nm',
    'subs',
    'substance',
    'substance name',
    'supplementary concept',
    'pa',
    'papx',
    'pharm action',
    'pharmacological action',
    'sh',
    'subh',
    'subheading',
    'mesh subheading',
    'pt',
    'ptyp',
    'publication type',
  ].map((tag) => [tag, 'mesh'] as const),
  ...['ta', 'is', 'jour', 'journal', 'journal name', 'nlmid'].map(
    (tag) => [tag, 'journal'] as const,
  ),
  ...['la', 'lang', 'language'].map((tag) => [tag, 'language'] as const),
]);

/**
 * The field tags that search PubMed's index of authors' own names — Author, Author -
 * First, Author - Last, and Full Author Name, by tag, full name, or ESearch field
 * name — and no group, investigator, or subject of a record. (#377)
 */
const AUTHOR_NAME_FIELD_TAGS: ReadonlySet<string> = new Set(
  [
    'au|auth|author|author name|full|1au|author - first|faut|fauth|first author',
    'first author name|author - last|last author|last author name|lastau|laut|lauth',
    'author - full|fau|full author name',
  ]
    .join('|')
    .split('|'),
);

/**
 * Every field tag whose value is the name of a person or a group: the authors' own, then
 * Investigator, Editor, Personal Name as Subject, and Corporate Author. PubMed looks an
 * unquoted value of any of them up as one name, and splits one it does not hold. Each is
 * ESearch's reading, 2026-12-28. (#388)
 */
const NAME_FIELD_TAGS: ReadonlySet<string> = new Set([
  ...AUTHOR_NAME_FIELD_TAGS,
  ...[
    'ir|fir|finv|investigator|full investigator|full investigator name|investigator - full',
    'ed|editor|ps|personal name|personal name as subject|subject - personal name',
    'cn|coln|corporate author|author - corporate|collective name',
  ]
    .join('|')
    .split('|'),
]);

/**
 * The fields PubMed runs a proximity search (`"words"[field:~N]`) in, by tag or
 * full name: Title, Title/Abstract, and Affiliation. (NLM PubMed Help,
 * Proximity searching; #325)
 */
const PROXIMITY_FIELD_TAGS: ReadonlySet<string> = new Set([
  'ti',
  'title',
  'tiab',
  'title/abstract',
  'ad',
  'affiliation',
]);

/** A proximity search modifier, `~` and a word distance, once its colon is cut off. */
const PROXIMITY_MODIFIER = /^~\d+$/;

/** A character that makes a whitespace-separated run of text a word. */
const LETTER_OR_DIGIT = /[\p{L}\p{N}]/u;

/**
 * A bracket's content as a tag name: trimmed, lowercased, and cut at a search
 * modifier (`mh:noexp`, `tiab:~3`). Linear in `content`.
 */
function tagName(content: string): string {
  const name = content.trim().toLowerCase();
  const colon = name.indexOf(':');
  return colon < 0 ? name : name.slice(0, colon).trimEnd();
}

/**
 * The search modifier in a bracket's content, trimmed — what follows its first
 * colon (`noexp`, `~3`) — or `undefined` when it carries none. Linear in
 * `content`.
 */
function tagModifier(content: string): string | undefined {
  const colon = content.indexOf(':');
  return colon < 0 ? undefined : content.slice(colon + 1).trim();
}

/**
 * A clause as ESearch reports it, split at the bracket that closes it: the
 * text before it and the bracket's content (`"a b"[tiab:~3]` → `"a b"` and
 * `tiab:~3`), or `undefined` when no bracket closes it. Linear in `clause`:
 * one scan back from its end.
 */
function closingBracket(clause: string): { head: string; content: string } | undefined {
  const text = clause.trimEnd();
  if (!text.endsWith(']')) return;
  const open = text.lastIndexOf('[');
  if (open < 0) return;
  return { head: text.slice(0, open), content: text.slice(open + 1, -1) };
}

/** The words in `text`: its whitespace-separated runs that hold a letter or digit. Linear in `text`. */
function wordCount(text: string): number {
  return text.split(/\s+/).filter((run) => LETTER_OR_DIGIT.test(run)).length;
}

/**
 * What a bracket's content names: a PubMed field tag whose value is free text,
 * one whose value matches an index, or — `undefined` — no field tag at all
 * (`18F`, `cancer`, `ab`). Case, surrounding whitespace, and a search modifier
 * (`mh:noexp`, `tiab:~3`) do not change what a tag is. Linear in `content`.
 */
export function fieldTagKind(content: string): 'free-text' | 'indexed' | undefined {
  const tag = tagName(content);
  if (!PUBMED_FIELD_TAGS.has(tag)) return;
  return FREE_TEXT_FIELD_TAGS.has(tag) ? 'free-text' : 'indexed';
}

/**
 * The {@link FieldTagGroup} of the field a bracket's content names, read as
 * {@link fieldTagKind} reads it, or `undefined` when it names no PubMed field
 * tag. Linear in `content`.
 */
export function fieldTagGroup(content: string): FieldTagGroup | undefined {
  const tag = tagName(content);
  if (!PUBMED_FIELD_TAGS.has(tag)) return;
  return FIELD_TAG_GROUPS.get(tag) ?? 'other';
}

/** Whether a bracket's content names a field of authors' own names. Linear in `content`. */
export function isAuthorNameTag(content: string): boolean {
  return AUTHOR_NAME_FIELD_TAGS.has(tagName(content));
}

/** Whether a bracket's content names a field of people's or groups' names. Linear in `content`. */
export function isNameTag(content: string): boolean {
  return NAME_FIELD_TAGS.has(tagName(content));
}

/** The Affiliation field, by tag, full name, or ESearch field name. */
const AFFILIATION_FIELD_TAGS: ReadonlySet<string> = new Set(['ad', 'affl', 'affil', 'affiliation']);

/**
 * Whether a bracket's content names a field that holds text as each record prints it: a
 * free-text field or the authors' affiliations. NLM writes the values of every other
 * field in one spelling. Linear in `content`. (#396)
 */
export function holdsRecordText(content: string): boolean {
  return fieldTagKind(content) === 'free-text' || AFFILIATION_FIELD_TAGS.has(tagName(content));
}

/**
 * The {@link FieldTagGroup} of a clause as ESearch reports it matching nothing,
 * read from the bracket that closes it: `"dapagliflozin"[MeSH Terms]` is
 * `mesh`. ESearch keeps the tag only on a quoted clause
 * (`QuotedPhraseNotFound`); an unquoted one comes back bare
 * (`dapagliflozin[mh]` as `dapagliflozin`, in `PhraseNotFound`), so its field
 * is unknown and this returns `undefined`, as it does for a clause whose
 * bracket names no field tag. Linear in `clause`: one scan back from its end.
 */
export function clauseFieldGroup(clause: string): FieldTagGroup | undefined {
  const bracket = closingBracket(clause);
  return bracket && fieldTagGroup(bracket.content);
}

/**
 * The text inside a quoted phrase — `"heart failure"` → `heart failure` — or
 * `undefined` when `text`, trimmed, is not one pair of double quotes around
 * text holding no other. Linear in `text`.
 */
export function quotedPhraseText(text: string): string | undefined {
  const phrase = text.trim();
  if (phrase.length < 2 || !phrase.startsWith('"') || !phrase.endsWith('"')) return;
  const words = phrase.slice(1, -1);
  return words.includes('"') ? undefined : words;
}

/** What proximity searching offers a quoted clause ESearch reports. (#325) */
export type ClauseProximity =
  /** Its field tag carries a proximity modifier (`:~N`) already. */
  | { kind: 'modifier' }
  /** The search for its words next to each other in any order, at distance 0. */
  | { kind: 'search'; query: string };

/**
 * What proximity searching (`"words"[field:~N]`) offers a clause as ESearch
 * reports it, read from the bracket that closes it:
 * - `modifier` when its field tag carries a proximity modifier, whatever the
 *   field and words. ESearch runs a proximity clause it can and lists one in
 *   `QuotedPhraseNotFound` only when it could not: a field other than Title,
 *   Title/Abstract, or Affiliation, one word, or a wildcard.
 * - `search` with the `:~0` search for a quoted phrase of two or more words
 *   and no `*`, untagged (as Title/Abstract, `[tiab:~0]`) or tagged
 *   {@link PROXIMITY_FIELD_TAGS} with no modifier (under its own tag, as it
 *   wrote it: `[Title/Abstract:~0]`).
 * - `undefined` for any other clause: another field, a bracket that is no
 *   field tag, another modifier, or no quoted phrase.
 *
 * Linear in `clause`.
 */
export function clauseProximity(clause: string): ClauseProximity | undefined {
  const bracket = closingBracket(clause);
  if (bracket) {
    const tag = tagName(bracket.content);
    if (!PUBMED_FIELD_TAGS.has(tag)) return;
    const modifier = tagModifier(bracket.content);
    if (modifier !== undefined) {
      return PROXIMITY_MODIFIER.test(modifier) ? { kind: 'modifier' } : undefined;
    }
    if (!PROXIMITY_FIELD_TAGS.has(tag)) return;
  }
  const words = quotedPhraseText(bracket ? bracket.head : clause);
  if (words === undefined || words.includes('*') || wordCount(words) < 2) return;
  return {
    kind: 'search',
    query: `"${words}"[${bracket ? bracket.content.trim() : 'tiab'}:~0]`,
  };
}
