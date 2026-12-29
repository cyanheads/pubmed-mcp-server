/**
 * @fileoverview Server-specific configuration for NCBI E-utilities, Unpaywall,
 * Europe PMC, OpenAlex, and the folder articles are saved to. Lazy-parsed from environment
 * variables. Framework config (transport, logging, etc.) is handled by @cyanheads/mcp-ts-core.
 * @module src/config/server-config
 */

import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';

import { z } from '@cyanheads/mcp-ts-core';
import { parseEnvConfig } from '@cyanheads/mcp-ts-core/config';

const ServerConfigSchema = z.object({
  apiKey: z.string().optional().describe('NCBI API key'),
  toolIdentifier: z.string().default('pubmed-mcp-server').describe('NCBI tool identifier'),
  adminEmail: z.email().optional().describe('Admin contact email'),
  requestDelayMs: z.coerce
    .number()
    .min(50)
    .max(5000)
    .optional()
    .describe(
      'Minimum gap between NCBI request starts in ms; unset takes the keyed or keyless default',
    ),
  maxConcurrent: z.coerce
    .number()
    .min(1)
    .max(16)
    .default(8)
    .describe('Max concurrent in-flight NCBI requests'),
  maxRetries: z.coerce.number().min(0).max(10).default(6).describe('Max retry attempts'),
  timeoutMs: z.coerce
    .number()
    .min(1000)
    .max(120000)
    .default(30000)
    .describe('Per-request HTTP timeout in ms'),
  totalDeadlineMs: z.coerce
    .number()
    .min(5000)
    .max(600000)
    .default(50000)
    .describe('Total deadline across all retry attempts for one NCBI call, in ms'),
  unpaywallEmail: z
    .email()
    .optional()
    .describe('Email for Unpaywall API (enables non-PMC full-text fallback when set)'),
  unpaywallTimeoutMs: z.coerce
    .number()
    .min(1000)
    .max(120000)
    .default(20000)
    .describe(
      'Per-request HTTP timeout for Unpaywall lookups and content fetches, in ms, or the time the tool call has left when that is less',
    ),
  europepmcEnabled: z
    .stringbool()
    .default(true)
    .describe(
      'Enable Europe PMC search tool and `pubmed_fetch_fulltext` JATS fallback chain. Set false to fully disable EPMC calls.',
    ),
  europepmcEmail: z
    .email()
    .optional()
    .describe('Optional contact email sent with Europe PMC requests'),
  europepmcRequestDelayMs: z.coerce
    .number()
    .min(50)
    .max(5000)
    .default(200)
    .describe('Minimum gap between Europe PMC request starts in ms'),
  europepmcMaxRetries: z.coerce
    .number()
    .min(0)
    .max(10)
    .default(3)
    .describe(
      'Max retry attempts for failed Europe PMC, OpenAlex, and iCite requests; the iCite request behind pubmed_find_related cited_by makes at most one',
    ),
  europepmcTimeoutMs: z.coerce
    .number()
    .min(1000)
    .max(120000)
    .default(20000)
    .describe('Per-request HTTP timeout for Europe PMC, OpenAlex, and iCite calls, in ms'),
  europepmcTotalDeadlineMs: z.coerce
    .number()
    .min(5000)
    .max(600000)
    .default(45000)
    .describe(
      'Total deadline for one Europe PMC or OpenAlex call across queue wait, retry attempts, and backoff, in ms',
    ),
  openalexApiKey: z
    .string()
    .optional()
    .describe('Optional OpenAlex API key for higher daily budget and rate limits'),
  saveDir: z
    .string()
    .trim()
    .transform((path) =>
      path === '~' || path.startsWith('~/') ? join(homedir(), path.slice(1)) : path,
    )
    .refine(isAbsolute, 'must be an absolute path, or one starting with ~/')
    .transform((path) => resolve(path))
    .optional()
    .describe(
      'Folder pubmed_save_article saves PDFs into; unset, or over HTTP, the tool is not offered. Checked when an article is saved, not at startup, so a missing folder stops no other tool.',
    ),
});

/** The parsed config, with an unset `requestDelayMs` resolved to its keyed or keyless default. */
export type ServerConfig = Omit<z.infer<typeof ServerConfigSchema>, 'requestDelayMs'> & {
  requestDelayMs: number;
};

const TransportSchema = z.object({
  transport: z.enum(['stdio', 'http']).default('stdio').catch('http'),
});

/**
 * Whether the server is starting over stdio, on its caller's own machine. It decides
 * whether a tool that writes to that machine is offered, and whether an Unpaywall
 * download may go to a private address. The framework hands a definition no transport
 * when it is registered, so its variable is read here, by the framework's own rules for
 * a blank one. A value the framework refuses reads as HTTP, and the framework then stops
 * startup on it under its own message.
 */
export function startsOverStdio(): boolean {
  return parseEnvConfig(TransportSchema, { transport: 'MCP_TRANSPORT_TYPE' }).transport === 'stdio';
}

let _config: ServerConfig | undefined;

export function getServerConfig(): ServerConfig {
  if (!_config) {
    const { requestDelayMs, ...parsed } = parseEnvConfig(ServerConfigSchema, {
      apiKey: 'NCBI_API_KEY',
      toolIdentifier: 'NCBI_TOOL_IDENTIFIER',
      adminEmail: 'NCBI_ADMIN_EMAIL',
      requestDelayMs: 'NCBI_REQUEST_DELAY_MS',
      maxConcurrent: 'NCBI_MAX_CONCURRENT',
      maxRetries: 'NCBI_MAX_RETRIES',
      timeoutMs: 'NCBI_TIMEOUT_MS',
      totalDeadlineMs: 'NCBI_TOTAL_DEADLINE_MS',
      unpaywallEmail: 'UNPAYWALL_EMAIL',
      unpaywallTimeoutMs: 'UNPAYWALL_TIMEOUT_MS',
      europepmcEnabled: 'EUROPEPMC_ENABLED',
      europepmcEmail: 'EUROPEPMC_EMAIL',
      europepmcRequestDelayMs: 'EUROPEPMC_REQUEST_DELAY_MS',
      europepmcMaxRetries: 'EUROPEPMC_MAX_RETRIES',
      europepmcTimeoutMs: 'EUROPEPMC_TIMEOUT_MS',
      europepmcTotalDeadlineMs: 'EUROPEPMC_TOTAL_DEADLINE_MS',
      openalexApiKey: 'OPENALEX_API_KEY',
      saveDir: 'PUBMED_SAVE_DIR',
    });
    /**
     * An API key raises NCBI's rate ceiling from ~3 req/s to ~10 req/s, so an
     * unset delay takes 120ms with a key and 400ms without one. Unset is what
     * `parseEnvConfig` reads as unset: absent, blank, or an unsubstituted
     * `${…}` placeholder. An explicit delay always wins.
     *
     * Neither default sits at its ceiling. Without a key, gaps of 334–367ms drew a
     * 429 in every burst of concurrent calls and 400ms drew none, so NCBI counts
     * over a window somewhat wider than one second. The keyed 120ms is inferred
     * from that, not measured with a key: ten gaps span the 1,200ms that three
     * keyless 400ms gaps do, where the 100ms that 10 req/s works out to spans
     * only 1,000ms.
     */
    _config = { ...parsed, requestDelayMs: requestDelayMs ?? (parsed.apiKey ? 120 : 400) };
  }
  return _config;
}
