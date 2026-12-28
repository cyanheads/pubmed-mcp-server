/**
 * @fileoverview The identifiers a `pubmed_fetch_fulltext` call names: deduplicated in routing order, split at the fetch limit, and grouped by the field to resend them under.
 * @module src/mcp-server/tools/definitions/_fulltext-identifiers
 */

import type { z } from '@cyanheads/mcp-ts-core';
import type { UnavailableSchema } from './_fulltext-schemas.js';
import { normalizePmcid, normalizePmid } from './_schemas.js';
import { escapeMarkdownInParagraph } from './_text.js';

/**
 * Distinct identifiers one call fetches across `pmcids`, `pmids`, and `dois`,
 * in routing order; the rest are returned unfetched in `overLimit`. Bounds the
 * candidates every tier works per call. (#192, #222)
 */
export const FETCH_LIMIT = 10;

/** The input field an identifier was sent in, by its singular: `pmcids` → `pmcid`. */
export type IdType = z.infer<typeof UnavailableSchema>['idType'];

/** One spelling a caller sent, with the field it was sent in. (#192) */
export interface CallerId {
  id: string;
  idType: IdType;
}

/** The three identifier fields, as the input carries them. */
type IdFields = { [Field in `${IdType}s`]?: string[] | undefined };

/**
 * Ids handed back for a follow-up call — deferred or over the limit — in the
 * shape both share: `ids` in order, with `idType` when one field sent them all,
 * else a list per field saying where to resend each. (#192, #222)
 */
type IdGroup = IdFields & { ids: string[]; idType?: IdType | undefined };

/** A requested id with its key: the field plus the canonical form its chain runs on. */
interface RequestedId extends CallerId {
  key: string;
}

/**
 * Every requested id in routing order — `pmcids`, then `pmids`, then `dois`,
 * request order within each — as sent. Every spelling one field accepts for an
 * identifier shares a key, and the same digits in two fields are two keys.
 * (#192, #222)
 */
export function requestedIds(fields: IdFields): RequestedId[] {
  const inField = (idType: IdType, ids: string[] | undefined) =>
    (ids ?? []).map((id): RequestedId => ({ id, idType, key: requestKey(idType, id) }));
  return [
    ...inField('pmcid', fields.pmcids),
    ...inField('pmid', fields.pmids),
    ...inField('doi', fields.dois),
  ];
}

/** The key {@link requestedIds} gives an id sent in `idType`'s field. */
export function requestKey(idType: IdType, id: string): string {
  switch (idType) {
    case 'pmcid':
      return `pmcid:${normalizePmcid(id)}`;
    case 'pmid':
      return `pmid:${normalizePmid(id)}`;
    case 'doi':
      return `doi:${id.toLowerCase()}`;
  }
}

/**
 * Split the requested ids at the per-call fetch limit, before any upstream
 * request. The first {@link FETCH_LIMIT} distinct identifiers in routing order
 * are fetched, each with every spelling that names it; each later identifier is
 * handed back once, under its first spelling — a PMC ID in the `PMC<digits>`
 * form every output reports it in. (#222)
 */
export function splitAtFetchLimit(fields: IdFields): {
  fetched: Record<`${IdType}s`, string[]>;
  overLimit: CallerId[];
} {
  const fetched: Record<`${IdType}s`, string[]> = { pmcids: [], pmids: [], dois: [] };
  const overLimit: CallerId[] = [];
  const admitted = new Set<string>();
  const listed = new Set<string>();
  for (const { id, idType, key } of requestedIds(fields)) {
    if (admitted.has(key) || admitted.size < FETCH_LIMIT) {
      admitted.add(key);
      fetched[`${idType}s`].push(id);
    } else if (!listed.has(key)) {
      listed.add(key);
      overLimit.push({ id: idType === 'pmcid' ? normalizePmcid(id) : id, idType });
    }
  }
  return { fetched, overLimit };
}

/**
 * Group ids handed back for a follow-up call: one field names them all —
 * always so for a single-field call — or each field's list says where to
 * resend its ids. (#192, #222)
 */
export function groupIdsByField(callerIds: CallerId[]): IdGroup {
  const fields = new Set(callerIds.map((c) => c.idType));
  const [onlyField] = fields;
  const under = (idType: IdType) => callerIds.filter((c) => c.idType === idType).map((c) => c.id);
  return {
    ...(fields.size === 1 && onlyField && { idType: onlyField }),
    ids: callerIds.map((c) => c.id),
    ...(fields.size > 1 && {
      ...(fields.has('pmcid') && { pmcids: under('pmcid') }),
      ...(fields.has('pmid') && { pmids: under('pmid') }),
      ...(fields.has('doi') && { dois: under('doi') }),
    }),
  };
}

/**
 * The `content[]` lines that resend a group of ids. Rendered on presence, each
 * independently: a group carries `idType` or the per-field lists, never both.
 */
export function resendLines(group: IdGroup): string[] {
  // The ids are the caller's own spellings — a DOI can carry `*`, `_` or `<` —
  // and share a paragraph with the line above them. (#255, #261)
  const fieldLists = idFieldLists(group, escapeMarkdownInParagraph);
  return [
    ...(group.idType
      ? [
          `Re-call \`pubmed_fetch_fulltext\` with these ${group.idType} ids as \`${group.idType}s\`: ${escapeMarkdownInParagraph(group.ids.join(', '))}`,
        ]
      : []),
    ...(fieldLists
      ? [
          `Re-call \`pubmed_fetch_fulltext\` with these ids, each under its own field — ${fieldLists}`,
        ]
      : []),
  ];
}

/**
 * The per-field lists of ids handed back across fields, in field order —
 * `` `pmcids`: PMC1; `dois`: 10.1/x `` — or `''` when `idType` covers them all.
 * `content[]` passes `escapeIds` to escape the caller's ids for Markdown; a
 * notice, which reaches `structuredContent`, keeps them as sent.
 */
export function idFieldLists(group: IdFields, escapeIds = (ids: string) => ids): string {
  return (['pmcids', 'pmids', 'dois'] as const)
    .flatMap((field) => {
      const ids = group[field];
      return ids?.length ? [`\`${field}\`: ${escapeIds(ids.join(', '))}`] : [];
    })
    .join('; ');
}
