import { vi } from 'vitest';

/**
 * The marketplace tests are about parsing and routing, and would otherwise
 * wait out real spacing. Only turn-taking is replaced: blocks, redirects, size
 * and time limits still run. The limiter itself is tested unmocked in
 * limiter.test.ts, outbound.test.ts and no-bypass.test.ts.
 */
vi.mock('../src/net/limiter.js', () => ({
  MAX_REQUEST_MS: 30_000,
  MAX_WAIT_MS: 45_000,
  acquireSlot: async (_marketplace: string, signal?: AbortSignal) => {
    signal?.throwIfAborted();
    return { release: async () => {}, block: async () => Date.now() + 60_000 };
  },
}));
