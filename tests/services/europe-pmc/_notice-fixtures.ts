/**
 * @fileoverview Europe PMC records carrying retraction, erratum, and
 * expression-of-concern links in `commentCorrectionList`, read from the `/search`
 * bodies recorded in `fixtures/` on 2026-12-05, and the `notices` each carries
 * as both Europe PMC tools return them. Shared by the reader's tests and both
 * tools' wiring tests. (#333)
 * @module tests/services/europe-pmc/_notice-fixtures
 */

import { readFileSync } from 'node:fs';

import {
  type EuropePmcSearchHit,
  EuropePmcSearchResponseSchema,
} from '@/services/europe-pmc/types.js';
import { ensureArray } from '@/services/ncbi/parsing/xml-helpers.js';

/** A recorded Europe PMC `/search` body from `fixtures/`, verbatim. */
export function recordedSearchBody(name: string): string {
  return readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');
}

/** The hits of a recorded `/search` body, parsed as the service parses them. */
export function recordedHits(name: string): EuropePmcSearchHit[] {
  const body = EuropePmcSearchResponseSchema.parse(JSON.parse(recordedSearchBody(name)));
  return ensureArray(body.resultList?.result);
}

/** One hit of a recorded `/search` body, by its Europe PMC id. */
export function recordedHit(name: string, id: string): EuropePmcSearchHit {
  const hit = recordedHits(name).find((h) => h.id === id);
  if (!hit) throw new Error(`${name} carries no hit ${id}`);
  return hit;
}

/** The five-record `core` page: MED 42382811, 39624286, 35536057, 31844417, 9500320. */
export const NOTICES_BODY = 'search-core-notices.json';
/** The one-hit `core` lookup of MED/42085213, whose only entry has no `id`. */
export const NO_ID_BODY = 'search-core-single-no-id-entry.json';
/** The `core` lookup of PMC/PMC6894134, answered by its `MED` record 31844417. */
export const PMC_LOOKUP_BODY = 'search-core-pmc-lookup.json';
/** A three-hit `lite` page of retracted records, none of which carries a list. */
export const LITE_BODY = 'search-lite.json';

/**
 * MED 9500320: two `Retraction in` entries and an `Expression of concern in`
 * among 26 `Comment in` entries, in Europe PMC's order.
 */
export const MED9500320_NOTICES = [
  {
    type: 'RetractionIn',
    source: 'MED',
    epmcId: '15016483',
    reference: 'Lancet. 2004 Mar 6;363(9411):750. doi: 10.1016/S0140-6736(04)15715-2',
  },
  {
    type: 'RetractionIn',
    source: 'MED',
    epmcId: '20137807',
    reference: 'Lancet. 2010 Feb 6;375(9713):445. doi: 10.1016/S0140-6736(10)60175-4',
  },
  {
    type: 'ExpressionOfConcernIn',
    source: 'MED',
    epmcId: '21971344',
    reference:
      'Eur J Gastroenterol Hepatol. 2011 Nov;23(11):1082. doi: 10.1097/MEG.0b013e328349d184',
  },
];

/**
 * MED 35536057: `Retraction in` and Europe PMC's `Retractedand republished in`;
 * its `Republished in` entry for the same 36942972 and two `Comment in` entries
 * are not notices.
 */
export const MED35536057_NOTICES = [
  {
    type: 'RetractionIn',
    source: 'MED',
    epmcId: '36511727',
    reference: 'Microbiol Spectr. 2023 Feb 14;11(1):e0311622. doi: 10.1128/spectrum.03116-22.',
  },
  {
    type: 'RetractedandRepublishedIn',
    source: 'MED',
    epmcId: '36942972',
    reference: 'Microbiol Spectr. 2023 Apr 13;11(2):e0471522. doi: 10.1128/spectrum.04715-22.',
  },
];

/** MED 39624286: one `Erratum in`. */
export const MED39624286_NOTICES = [
  {
    type: 'ErratumIn',
    source: 'MED',
    epmcId: '41216527',
    reference: 'Heliyon. 2025 Jun 30;11(12):e43572. doi: 10.1016/j.heliyon.2025.e43572.',
  },
];

/** MED 42382811: `Erratum in`; its `Republished in` MED/42577755 is not a notice. */
export const MED42382811_NOTICES = [
  {
    type: 'ErratumIn',
    source: 'MED',
    epmcId: '42577679',
    reference: 'GMS J Med Educ. 2026 Aug 07;43(5):Doc70. doi: 10.3205/zma001864.',
  },
];

/** MED 31844417 (PMC6894134): one `Retraction in`. */
export const MED31844417_NOTICES = [
  {
    type: 'RetractionIn',
    source: 'MED',
    epmcId: '40251503',
    reference: 'Cell Mol Biol Lett. 2025 Apr 18;30(1):51. doi: 10.1186/s11658-025-00729-3.',
  },
];

/**
 * MED 42085213, withdrawn as a duplicate: one `Retraction in` with no `id`,
 * whose `reference` is only a DOI.
 */
export const MED42085213_NOTICES = [
  { type: 'RetractionIn', source: 'MED', reference: '10.1093/ajrccm/aamag106' },
];
