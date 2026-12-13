/**
 * @fileoverview Tests for server configuration parsing.
 * @module tests/config/server-config.test
 */

import { afterEach, describe, expect, it, vi } from 'vitest';

// Reset module cache between tests so _config gets cleared
async function loadModule() {
  const mod = await import('@/config/server-config.js');
  return mod.getServerConfig;
}

describe('getServerConfig', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it('returns defaults when no env vars are set', async () => {
    // Delete env vars so ?? fallback applies (empty string would bypass ??)
    delete process.env.NCBI_API_KEY;
    delete process.env.NCBI_TOOL_IDENTIFIER;
    delete process.env.NCBI_ADMIN_EMAIL;
    delete process.env.NCBI_REQUEST_DELAY_MS;
    delete process.env.NCBI_MAX_RETRIES;
    delete process.env.NCBI_TIMEOUT_MS;
    delete process.env.UNPAYWALL_EMAIL;
    delete process.env.UNPAYWALL_TIMEOUT_MS;
    delete process.env.OPENALEX_API_KEY;

    const getServerConfig = await loadModule();
    const config = getServerConfig();

    expect(config.toolIdentifier).toBe('pubmed-mcp-server');
    expect(config.requestDelayMs).toBe(400);
    expect(config.maxRetries).toBe(6);
    expect(config.timeoutMs).toBe(30000);
    expect(config.apiKey).toBeUndefined();
    expect(config.adminEmail).toBeUndefined();
    expect(config.unpaywallEmail).toBeUndefined();
    expect(config.unpaywallTimeoutMs).toBe(20000);
    expect(config.openalexApiKey).toBeUndefined();
  });

  it('picks up OPENALEX_API_KEY when set and keeps values that embed a placeholder', async () => {
    vi.stubEnv('OPENALEX_API_KEY', 'oa-test-key-123');

    const getServerConfig = await loadModule();
    expect(getServerConfig().openalexApiKey).toBe('oa-test-key-123');

    vi.resetModules();
    const field = 'openalex_api_key';
    const embedded = `prefix-\${user_config.${field}}-suffix`;
    vi.stubEnv('OPENALEX_API_KEY', embedded);

    const reload = await loadModule();
    expect(reload().openalexApiKey).toBe(embedded);
  });

  it('picks up UNPAYWALL_EMAIL and UNPAYWALL_TIMEOUT_MS when set', async () => {
    vi.stubEnv('UNPAYWALL_EMAIL', 'oa@example.com');
    vi.stubEnv('UNPAYWALL_TIMEOUT_MS', '15000');

    const getServerConfig = await loadModule();
    const config = getServerConfig();

    expect(config.unpaywallEmail).toBe('oa@example.com');
    expect(config.unpaywallTimeoutMs).toBe(15000);
  });

  it('strips unsubstituted MCPB placeholders as undefined', async () => {
    // MCPB hosts pass through literal `${user_config.X}` strings when a
    // `required: false` field is left blank and has no `default`. Those
    // strings must not crash z.email() — they should normalize to undefined.
    const mcpbPlaceholder = (field: string) => `\${user_config.${field}}`;
    vi.stubEnv('NCBI_API_KEY', mcpbPlaceholder('ncbi_api_key'));
    vi.stubEnv('NCBI_ADMIN_EMAIL', mcpbPlaceholder('ncbi_admin_email'));
    vi.stubEnv('UNPAYWALL_EMAIL', mcpbPlaceholder('unpaywall_email'));
    vi.stubEnv('EUROPEPMC_EMAIL', mcpbPlaceholder('europepmc_email'));
    vi.stubEnv('OPENALEX_API_KEY', mcpbPlaceholder('openalex_api_key'));

    const getServerConfig = await loadModule();
    const config = getServerConfig();

    expect(config.apiKey).toBeUndefined();
    expect(config.adminEmail).toBeUndefined();
    expect(config.unpaywallEmail).toBeUndefined();
    expect(config.europepmcEmail).toBeUndefined();
    expect(config.openalexApiKey).toBeUndefined();
  });

  it('reads set-but-empty optional env vars as unset', async () => {
    vi.stubEnv('NCBI_API_KEY', '');
    vi.stubEnv('NCBI_ADMIN_EMAIL', '');
    vi.stubEnv('UNPAYWALL_EMAIL', '');
    vi.stubEnv('EUROPEPMC_EMAIL', '');
    vi.stubEnv('OPENALEX_API_KEY', '');

    const getServerConfig = await loadModule();
    const config = getServerConfig();

    expect(config.apiKey).toBeUndefined();
    expect(config.adminEmail).toBeUndefined();
    expect(config.unpaywallEmail).toBeUndefined();
    expect(config.europepmcEmail).toBeUndefined();
    expect(config.openalexApiKey).toBeUndefined();
  });

  it('keeps a value that only contains a placeholder sequence', async () => {
    const field = 'ncbi_api_key';
    const value = `key-\${user_config.${field}}-suffix`;
    vi.stubEnv('NCBI_API_KEY', value);

    const getServerConfig = await loadModule();
    const config = getServerConfig();

    expect(config.apiKey).toBe(value);
  });

  it('picks up env vars when set', async () => {
    vi.stubEnv('NCBI_API_KEY', 'test-key-123');
    vi.stubEnv('NCBI_TOOL_IDENTIFIER', 'my-tool');
    vi.stubEnv('NCBI_ADMIN_EMAIL', 'test@example.com');
    vi.stubEnv('NCBI_REQUEST_DELAY_MS', '200');
    vi.stubEnv('NCBI_MAX_RETRIES', '5');
    vi.stubEnv('NCBI_TIMEOUT_MS', '60000');

    const getServerConfig = await loadModule();
    const config = getServerConfig();

    expect(config.apiKey).toBe('test-key-123');
    expect(config.toolIdentifier).toBe('my-tool');
    expect(config.adminEmail).toBe('test@example.com');
    expect(config.requestDelayMs).toBe(200);
    expect(config.maxRetries).toBe(5);
    expect(config.timeoutMs).toBe(60000);
  });

  /**
   * 120 ms, not the 100 ms that 10 req/s works out to: ten gaps then span the
   * 1,200 ms three keyless 400 ms gaps do. Keyless bursts at 400 ms drew no 429;
   * the keyed value is inferred from that, not measured with a key. (#280)
   */
  it('uses the 120 ms keyed delay when API key is present', async () => {
    vi.stubEnv('NCBI_API_KEY', 'test-key');
    delete process.env.NCBI_TOOL_IDENTIFIER;
    delete process.env.NCBI_ADMIN_EMAIL;
    delete process.env.NCBI_REQUEST_DELAY_MS;
    delete process.env.NCBI_MAX_RETRIES;
    delete process.env.NCBI_TIMEOUT_MS;

    const getServerConfig = await loadModule();
    const config = getServerConfig();

    expect(config.requestDelayMs).toBe(120);
  });

  it('uses the 120 ms keyed delay when API key is present and the delay is set but empty', async () => {
    vi.stubEnv('NCBI_API_KEY', 'test-key');
    vi.stubEnv('NCBI_REQUEST_DELAY_MS', '');

    const getServerConfig = await loadModule();
    const config = getServerConfig();

    expect(config.requestDelayMs).toBe(120);
  });

  it('uses the 120 ms keyed delay when the delay is an unsubstituted placeholder', async () => {
    vi.stubEnv('NCBI_API_KEY', 'test-key');
    vi.stubEnv('NCBI_REQUEST_DELAY_MS', `\${user_config.ncbi_request_delay_ms}`);

    const getServerConfig = await loadModule();
    expect(getServerConfig().requestDelayMs).toBe(120);
  });

  it('keeps an explicit NCBI_REQUEST_DELAY_MS over the keyed default', async () => {
    vi.stubEnv('NCBI_API_KEY', 'test-key');
    vi.stubEnv('NCBI_REQUEST_DELAY_MS', '400');

    const getServerConfig = await loadModule();
    expect(getServerConfig().requestDelayMs).toBe(400);
  });

  it('keeps an explicit NCBI_REQUEST_DELAY_MS over the default without a key', async () => {
    delete process.env.NCBI_API_KEY;
    vi.stubEnv('NCBI_REQUEST_DELAY_MS', '334');

    const getServerConfig = await loadModule();
    expect(getServerConfig().requestDelayMs).toBe(334);
  });

  it('reads a set-but-empty NCBI_REQUEST_DELAY_MS without a key as the 400 ms default', async () => {
    delete process.env.NCBI_API_KEY;
    vi.stubEnv('NCBI_REQUEST_DELAY_MS', '');

    const getServerConfig = await loadModule();
    expect(getServerConfig().requestDelayMs).toBe(400);
  });

  /** One Europe PMC call's budget, under the 60 s an MCP SDK client waits by default. (#305) */
  it.each([
    ['unset', undefined, 45_000],
    ['blank', '', 45_000],
    ['set', '30000', 30_000],
  ])('reads EUROPEPMC_TOTAL_DEADLINE_MS when %s', async (_case, value, expected) => {
    vi.stubEnv('EUROPEPMC_TOTAL_DEADLINE_MS', value);

    const getServerConfig = await loadModule();
    expect(getServerConfig().europepmcTotalDeadlineMs).toBe(expected);
  });

  it.each(['4999', '600001'])(
    'rejects EUROPEPMC_TOTAL_DEADLINE_MS=%s, naming the variable',
    async (value) => {
      vi.stubEnv('EUROPEPMC_TOTAL_DEADLINE_MS', value);

      const getServerConfig = await loadModule();
      expect(() => getServerConfig()).toThrow(/EUROPEPMC_TOTAL_DEADLINE_MS/);
    },
  );

  it('caches the config on repeated calls', async () => {
    delete process.env.NCBI_API_KEY;
    delete process.env.NCBI_TOOL_IDENTIFIER;
    delete process.env.NCBI_ADMIN_EMAIL;
    delete process.env.NCBI_REQUEST_DELAY_MS;
    delete process.env.NCBI_MAX_RETRIES;
    delete process.env.NCBI_TIMEOUT_MS;

    const getServerConfig = await loadModule();
    const first = getServerConfig();
    const second = getServerConfig();
    expect(first).toBe(second);
  });
});
