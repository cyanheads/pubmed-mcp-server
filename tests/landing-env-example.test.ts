/**
 * @fileoverview The sample environment the HTTP landing page prints in its connect
 * snippet, held against the real server config: a sample contact address pasted
 * unedited must stop the server at startup, not run as an address that reaches no
 * one (NCBI accepts it) or that the upstream refuses (Unpaywall). Its own file
 * because `index.test.ts` replaces the config module this one runs.
 * @module tests/landing-env-example.test
 */

import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

const createApp = vi.fn(
  async (_options: { landing: { envExample: Record<string, string> } }) => undefined,
);

vi.mock('@cyanheads/mcp-ts-core', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  createApp,
}));

let envExample: Record<string, string>;

/** The config a fresh process would parse with `name` set to `value`. */
async function configWith(name: string, value: string | undefined) {
  vi.resetModules();
  vi.stubEnv(name, value);
  const { getServerConfig } = await import('@/config/server-config.js');
  return getServerConfig();
}

describe('landing page sample environment', () => {
  beforeAll(async () => {
    await import('@/index.js');
    envExample = createApp.mock.calls[0]?.[0].landing.envExample ?? {};
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('samples exactly the contact addresses checked here', () => {
    expect(Object.keys(envExample).filter((name) => name.endsWith('_EMAIL'))).toEqual([
      'NCBI_ADMIN_EMAIL',
      'UNPAYWALL_EMAIL',
    ]);
  });

  it.each(['NCBI_ADMIN_EMAIL', 'UNPAYWALL_EMAIL'])(
    'the %s sample is refused at startup by name when pasted unedited, and an address is not',
    async (name) => {
      await expect(configWith(name, envExample[name])).rejects.toMatchObject({
        code: JsonRpcErrorCode.ConfigurationError,
        message: expect.stringContaining(name),
      });
      await expect(configWith(name, 'oa@example.com')).resolves.toBeDefined();
    },
  );
});
