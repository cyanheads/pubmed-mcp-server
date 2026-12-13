/**
 * @fileoverview The form every optional field of the upstream body schemas takes
 * (PMC ID Converter, Europe PMC, OpenAlex, Unpaywall): a `null` reads as absent. (#334, #344)
 * @module src/services/null-as-absent
 */

import { z } from '@cyanheads/mcp-ts-core';

/**
 * An optional field of an upstream body that reads `null` as absent, so one
 * `null` never fails a whole page, lookup, or batch: the field's readers answer
 * as for a missing one, and no `null` reaches a caller. A required field
 * rejects `null`.
 */
export const nullAsAbsent = <S extends z.ZodType>(schema: S) =>
  z.preprocess((value) => value ?? undefined, schema.optional());
