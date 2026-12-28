/**
 * @fileoverview Stubs the resolvers `fetchWithTimeout` asks under `rejectPrivateIPs`, so
 * a test that lets it run sends no DNS query and decides what each host resolves to.
 * @module tests/services/unpaywall/_dns-stub
 */

import dns from 'node:dns/promises';
import { syncBuiltinESMExports } from 'node:module';
import { vi } from 'vitest';

/** A globally routable address, what every host resolves to unless a test names it. */
const PUBLIC_IP = '93.184.216.34';

/** Never answers, as a resolver that dropped the query. */
export const STALLED = 'stalled';

/**
 * Answers every lookup from `addresses` (host → IP, or {@link STALLED}), any other host
 * with a public address. Returns the hosts asked about, filled in as they are, and `restore`.
 */
export function stubDns(addresses: Readonly<Record<string, string>> = {}): {
  asked: string[];
  restore: () => void;
} {
  const asked: string[] = [];
  const answer = async (host: string, family: 4 | 6): Promise<string[]> => {
    const address = addresses[host] ?? PUBLIC_IP;
    if (address === STALLED) return new Promise<never>(() => {});
    return address.includes(':') === (family === 6) ? [address] : [];
  };
  const spies = [
    vi.spyOn(dns, 'resolve4').mockImplementation(((host: string) => {
      asked.push(host);
      return answer(host, 4);
    }) as typeof dns.resolve4),
    vi
      .spyOn(dns, 'resolve6')
      .mockImplementation(((host: string) => answer(host, 6)) as typeof dns.resolve6),
    vi
      .spyOn(dns, 'lookup')
      .mockImplementation((async (host: string) =>
        (await Promise.all([answer(host, 4), answer(host, 6)]))
          .flat()
          .map((address) => ({ address }))) as unknown as typeof dns.lookup),
  ];
  // The framework imports the resolver's named exports, which copy the stubs only here.
  syncBuiltinESMExports();
  return {
    asked,
    restore: () => {
      for (const spy of spies) spy.mockRestore();
      syncBuiltinESMExports();
    },
  };
}
