/**
 * @fileoverview Whether a later call can clear a provider failure a tool caught — the
 * one rule every notice, recovery hint, and `retryable` field asks before it offers the
 * caller a retry (#318, #351).
 * @module src/mcp-server/tools/definitions/_retryable-failure
 */

import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import {
  EUROPEPMC_SERVICE_ERRORS,
  ICITE_SERVICE_ERRORS,
  NCBI_SERVICE_ERRORS,
  OPENALEX_SERVICE_ERRORS,
} from '@/services/error-contracts.js';

/** Declared retryability per reason a provider can throw, from the service contracts. */
const RETRYABLE_BY_REASON = new Map<unknown, boolean>(
  [
    ...NCBI_SERVICE_ERRORS,
    ...ICITE_SERVICE_ERRORS,
    ...EUROPEPMC_SERVICE_ERRORS,
    ...OPENALEX_SERVICE_ERRORS,
  ].map((entry) => [entry.reason, entry.retryable]),
);

/**
 * Codes a later call can clear: the framework's transient set. Its `defaultIsTransient`
 * is not used, since it also refuses a pacer shed and a caller-side deadline, which
 * its own retry loop must not repeat but a later call can.
 */
const RETRYABLE_CODES = new Set<JsonRpcErrorCode>([
  JsonRpcErrorCode.ServiceUnavailable,
  JsonRpcErrorCode.Timeout,
  JsonRpcErrorCode.RateLimited,
]);

/**
 * Whether a later call can clear `err`, in this order:
 *
 * - The failure's own `data.retryable: false` wins, as it does over a contract entry on
 *   the wire: an HTTP 501 shares its code with an outage and differs only by that flag.
 * - A reason a service contract declares is as retryable as its entry says.
 * - With no declared reason, the code decides; one outside {@link RETRYABLE_CODES} — a
 *   rejected request, a redirect chain `fetchWithTimeout` refused, a provider turned off
 *   by configuration — would only repeat.
 * - A failure that is not an `McpError` is treated as transient.
 */
export function retryableFailure(err: unknown): boolean {
  if (!(err instanceof McpError)) return true;
  if (err.data?.retryable === false) return false;
  return RETRYABLE_BY_REASON.get(err.data?.reason) ?? RETRYABLE_CODES.has(err.code);
}
