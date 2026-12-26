/**
 * @fileoverview PubMed's own name for a journal or MeSH term that matches
 * nothing in quotes. Quoting a filter value turns off PubMed's name mapping, so
 * `"NEJM"[Journal]` matches nothing while `NEJM[Journal]` is read as
 * `"n engl j med"[Journal]`. These functions find the values ESearch reported
 * unmatched, build the one search that maps them all, and read PubMed's name for
 * each from its translation, or nothing when any of them is not exactly one.
 * (#371)
 * @module src/mcp-server/tools/definitions/_term-mapping
 */

import { decodeHtmlEntities } from '@/services/ncbi/parsing/text-helpers.js';
import type { ESearchResult } from '@/services/ncbi/types.js';
import { pubmedSpelling } from './_letters.js';
import { droppedNegation } from './_pubmed-query.js';
import { markdownCodeSpan } from './_text.js';

/** A filter value sent as `"value"[field]`. */
export interface FilterTerm {
  field: 'Journal' | 'MeSH Terms';
  value: string;
}

/** A filter value PubMed maps to one name in its own field. */
export interface MappedTerm extends FilterTerm {
  /** The name as PubMed's translation writes it, without quotes. */
  mapped: string;
}

/**
 * A clause in the spelling ESearch reports it in (`"TNF-α"` as `"TNF-alpha"`),
 * without its whitespace, which ESearch trims inside the quotes. (#376)
 */
const clauseKey = (clause: string) => pubmedSpelling(clause).replace(/\s+/g, '');

/**
 * The `terms` whose quoted clause ESearch reported matching nothing, each once.
 * ESearch encodes `&`, `<`, and `>` twice in that list, so each entry takes one
 * more decode than the parser gives it. (#273)
 */
export function unmatchedTerms(terms: FilterTerm[], result: ESearchResult): FilterTerm[] {
  const reported = new Set(
    (result.warningList?.QuotedPhraseNotFound ?? []).map((clause) =>
      clauseKey(decodeHtmlEntities(clause)),
    ),
  );
  const unmatched = new Map<string, FilterTerm>();
  for (const term of terms) {
    const clause = `"${term.value}"[${term.field}]`;
    if (reported.has(clauseKey(clause))) unmatched.set(clause, term);
  }
  return [...unmatched.values()];
}

/** What a lookup leaves out of a value: characters that are query syntax once it is unquoted. */
const LOOKUP_SYNTAX = /["()[\]\s]+/g;

/**
 * The one ESearch term that maps every one of `terms`: each unquoted, with its
 * field tag, in parentheses of its own, joined by AND. Linear in the values.
 */
export function mappingQuery(terms: FilterTerm[]): string {
  return terms
    .map(({ field, value }) => `(${value.replace(LOOKUP_SYNTAX, ' ').trim()}[${field}])`)
    .join(' AND ');
}

/** One quoted clause of a `QueryTranslation`, and what joins it to the next. */
const TRANSLATED_CLAUSE = /"([^"]+)"\[([^\]]+)\](?: AND |$)/y;

/**
 * Whether PubMed's name can stand for the value. Its mapping takes a plain title
 * to one that opens with `open` (`Diabetes Journal` to `open diabetes j`), and a
 * publication type to the heading for papers about it (`Randomized Controlled
 * Trial` to `randomized controlled trials as topic`), so a name holding either
 * is used only for a value that has it too.
 */
function namesTheSame({ field, value }: FilterTerm, mapped: string): boolean {
  if (field === 'Journal') {
    return !mapped.startsWith('open ') || /^\W*(?:the\s+)?open\s/i.test(value);
  }
  const [heading = ''] = mapped.split('/');
  return !heading.endsWith(' as topic') || /\sas\s+topic\b/i.test(value);
}

/**
 * PubMed's name for each of `terms`, from the ESearch answer to their
 * {@link mappingQuery}, in order. `undefined`, for all of them, unless every
 * word was found and the whole translation is one quoted clause per term, in
 * order and each in its term's field: filters are joined by AND, so one term
 * left unresolved keeps the search at nothing. A NOT that PubMed reports leaving
 * out (`NOT NEJM`) maps to what the value excludes and is refused as well.
 * Linear in the translation.
 */
export function mappedTerms(terms: FilterTerm[], answer: ESearchResult): MappedTerm[] | undefined {
  const { errorList, queryTranslation, warningList } = answer;
  const notFound = [
    errorList?.PhraseNotFound,
    errorList?.FieldNotFound,
    warningList?.PhraseNotFound,
    warningList?.FieldNotFound,
    warningList?.QuotedPhraseNotFound,
  ];
  if (notFound.some((list) => list && list.length > 0)) return;
  if (droppedNegation(answer)) return;

  const clause = new RegExp(TRANSLATED_CLAUSE);
  const mapped: MappedTerm[] = [];
  for (const term of terms) {
    const [, name, field] = clause.exec(queryTranslation) ?? [];
    if (name === undefined || field !== term.field || !namesTheSame(term, name)) return;
    mapped.push({ ...term, mapped: name });
  }
  return clause.lastIndex === queryTranslation.length ? mapped : undefined;
}

/** PubMed's name for a value of `field` among `terms`, or the value itself when it is not one of them. */
export function mappedName(
  terms: MappedTerm[],
  field: FilterTerm['field'],
): (value: string) => string {
  const names = new Map<string, string>();
  for (const term of terms) if (term.field === field) names.set(term.value, term.mapped);
  return (value) => names.get(value) ?? value;
}

/** A sentence per substitution, naming what was searched in place of the caller's value. */
export function mappedTermNotices(terms: MappedTerm[]): string[] {
  return terms.map(({ field, mapped, value }) => {
    const searched = `${markdownCodeSpan(value.trim())} was searched as ${markdownCodeSpan(`"${mapped}"[${field}]`)}`;
    return field === 'Journal'
      ? `${searched}, the one journal PubMed maps that name to. Check that it is the journal you meant.`
      : `${searched}, the one MeSH term PubMed maps that name to.`;
  });
}
