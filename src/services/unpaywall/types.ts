/**
 * @fileoverview Schemas and types for the Unpaywall API and the content extracted
 * from open-access copies it indexes.
 * @module src/services/unpaywall/types
 */

import { z } from '@cyanheads/mcp-ts-core';

import { nullAsAbsent } from '@/services/null-as-absent.js';

export const UNPAYWALL_API_BASE = 'https://api.unpaywall.org/v2';

/**
 * Wire schema for a single OA location record returned by Unpaywall. Fields
 * mirror https://unpaywall.org/data-format; undeclared keys pass through, and
 * optional or nullable fields read `null` as absent. Keeping `url` optional on
 * the wire schema prevents a `null` URL on an unused `oa_locations` entry from
 * rejecting a valid `best_oa_location`.
 */
export const UnpaywallLocationSchema = z.looseObject({
  /** `publisher` or `repository`. */
  host_type: nullAsAbsent(z.string()),
  /** SPDX-ish license identifier (`cc-by`, `cc0`, `public-domain`, …). */
  license: nullAsAbsent(z.string()),
  /** Direct link to the OA copy (HTML landing page or PDF). */
  url: nullAsAbsent(z.string()),
  /** Direct link to a PDF when one is known; separate from `url`. */
  url_for_pdf: nullAsAbsent(z.string()),
  /** `submittedVersion`, `acceptedVersion`, `publishedVersion`. */
  version: nullAsAbsent(z.string()),
});

/** Unpaywall location as parsed from the wire, before narrowing `url`. */
export type UnpaywallWireLocation = z.infer<typeof UnpaywallLocationSchema>;

/**
 * Resolved OA location record guaranteed to carry a non-empty `url` for
 * `UnpaywallService.fetchContent`. All other fields are best-effort.
 */
export type UnpaywallLocation = UnpaywallWireLocation & {
  url: string;
};

/**
 * Wire schema for the subset of Unpaywall's `/v2/{doi}` DOI object this server
 * consumes. Undeclared keys (`doi`, `oa_status`, `url_for_landing_page`, etc.)
 * pass through via `z.looseObject`. Bibliographic fields stay `z.unknown()` so
 * blank or mistyped values continue to be omitted rather than failing lookup.
 */
export const UnpaywallResponseSchema = z.looseObject({
  best_oa_location: nullAsAbsent(UnpaywallLocationSchema),
  is_oa: z.boolean(),
  journal_name: nullAsAbsent(z.unknown()),
  oa_locations: nullAsAbsent(z.array(UnpaywallLocationSchema)),
  title: nullAsAbsent(z.unknown()),
  year: nullAsAbsent(z.unknown()),
});

/** Subset of the Unpaywall `/v2/{doi}` DOI object parsed at the service boundary. */
export type UnpaywallResponse = z.infer<typeof UnpaywallResponseSchema>;

/**
 * Outcome of resolving a DOI to an OA copy. A `found` resolution also carries
 * the DOI object's own title, journal name, and year — each present only when
 * Unpaywall supplies a usable value.
 */
export type UnpaywallResolution =
  | {
      kind: 'found';
      location: UnpaywallLocation;
      journalName?: string;
      title?: string;
      year?: number;
    }
  | { kind: 'no-oa'; reason: string };

/** Raw content + type tag, pre-extraction. Discriminated on `kind` so the body type narrows. */
export type UnpaywallContent =
  | { kind: 'html'; fetchedUrl: string; body: string }
  | { kind: 'pdf'; fetchedUrl: string; body: Uint8Array };

/** Kind of content body returned by a successful Unpaywall fetch. */
export type UnpaywallContentKind = UnpaywallContent['kind'];
