/**
 * @fileoverview The one rule that decides whether a later call can clear a caught
 * provider failure (#351), tabled over every reason the service contracts declare, the
 * codes a failure with no declared reason carries, and a failure that says so itself.
 * The per-tool suites prove only that each notice and hint asks it.
 * @module tests/mcp-server/tools/definitions/_retryable-failure.test
 */

import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { describe, expect, it } from 'vitest';
import { retryableFailure } from '@/mcp-server/tools/definitions/_retryable-failure.js';
import {
  EUROPEPMC_SERVICE_ERRORS,
  ICITE_SERVICE_ERRORS,
  NCBI_SERVICE_ERRORS,
  OPENALEX_SERVICE_ERRORS,
} from '@/services/error-contracts.js';

const RETRYABLE_REASONS = [
  'queue_full',
  'ncbi_unreachable',
  'ncbi_rate_limited',
  'ncbi_deadline_exceeded',
  'ncbi_timed_out',
  'ncbi_invalid_response',
  'icite_unreachable',
  'icite_deadline_exceeded',
  'icite_timed_out',
  'icite_invalid_response',
  'europepmc_unreachable',
  'europepmc_deadline_exceeded',
  'europepmc_timed_out',
  'europepmc_rate_limited',
  'europepmc_invalid_response',
  'openalex_unreachable',
  'openalex_deadline_exceeded',
  'openalex_invalid_response',
];
const PERMANENT_REASONS = [
  'ncbi_resource_not_found',
  'icite_unrequested_record',
  'europepmc_invalid_input',
  'openalex_budget_exceeded',
  'openalex_auth_failed',
];

const failure = (code: JsonRpcErrorCode, data?: Record<string, unknown>) =>
  new McpError(code, 'failed', data);

describe('retryableFailure', () => {
  it('has a verdict here for every reason the service contracts declare', () => {
    const declared = [
      ...NCBI_SERVICE_ERRORS,
      ...ICITE_SERVICE_ERRORS,
      ...EUROPEPMC_SERVICE_ERRORS,
      ...OPENALEX_SERVICE_ERRORS,
    ].map((entry) => entry.reason);
    expect([...RETRYABLE_REASONS, ...PERMANENT_REASONS].sort()).toEqual(declared.sort());
  });

  // A code outside the transient set, so only the reason can make the failure retryable.
  it.each(RETRYABLE_REASONS)('%s: retryable whatever its code', (reason) => {
    expect(retryableFailure(failure(JsonRpcErrorCode.SerializationError, { reason }))).toBe(true);
  });

  // A transient code, so only the reason can make the failure permanent.
  it.each(PERMANENT_REASONS)('%s: not retryable whatever its code', (reason) => {
    expect(retryableFailure(failure(JsonRpcErrorCode.ServiceUnavailable, { reason }))).toBe(false);
  });

  it.each([
    ['ServiceUnavailable', JsonRpcErrorCode.ServiceUnavailable, true],
    ['Timeout', JsonRpcErrorCode.Timeout, true],
    ['RateLimited', JsonRpcErrorCode.RateLimited, true],
    ['InvalidParams', JsonRpcErrorCode.InvalidParams, false],
    ['NotFound', JsonRpcErrorCode.NotFound, false],
    ['Forbidden', JsonRpcErrorCode.Forbidden, false],
    ['ConfigurationError', JsonRpcErrorCode.ConfigurationError, false],
  ])('a %s no contract names is decided by its code', (_label, code, retryable) => {
    expect(retryableFailure(failure(code))).toBe(retryable);
    expect(retryableFailure(failure(code, { reason: 'undeclared' }))).toBe(retryable);
  });

  it('takes a failure’s own `retryable: false` over its reason and its code', () => {
    expect(
      retryableFailure(
        failure(JsonRpcErrorCode.ServiceUnavailable, {
          reason: 'icite_unreachable',
          retryable: false,
        }),
      ),
    ).toBe(false);
    expect(
      retryableFailure(failure(JsonRpcErrorCode.ServiceUnavailable, { retryable: false })),
    ).toBe(false);
  });

  it.each([
    ['an Error', new Error('socket hang up')],
    ['a thrown string', 'socket hang up'],
  ])('treats %s that is no McpError as transient', (_label, thrown) => {
    expect(retryableFailure(thrown)).toBe(true);
  });
});
