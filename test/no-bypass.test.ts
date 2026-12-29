import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MarketplaceName } from '../src/net/limits.js';

vi.unmock('../src/net/limiter.js');
vi.mock('../src/browser.js', () => ({
  findChrome: () => '/usr/bin/chromium',
  newPage: async () => ({ goto, close: async () => {}, title: async () => '' }),
  closeBrowser: async () => {},
  withBrowserLock: (run: () => unknown) => run(),
}));

const goto = vi.fn();
const SRC = join(import.meta.dirname, '../src');
const GATE = 'net/outbound.ts';
const NETWORK = [
  /(?<![\w.$])fetch\s*\(/,
  /globalThis\s*(\.|\[)/,
  /\.goto\s*\(/,
  /XMLHttpRequest|WebSocket|EventSource|sendBeacon/,
  /from\s+'(node:)?(https?|http2|net|tls|dgram|child_process)'/,
  /import\(\s*'(node:)?(https?|http2|net|tls|dgram|child_process|undici)'/,
];

describe('source', () => {
  const files = readdirSync(SRC, { recursive: true, encoding: 'utf8' }).filter((name) => name.endsWith('.ts'));

  it.each(files.filter((name) => relative(GATE, name) !== ''))('%s makes no request of its own', (name) => {
    const code = readFileSync(join(SRC, name), 'utf8').replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');
    for (const pattern of NETWORK) expect(code).not.toMatch(pattern);
    const undici = code.match(/import .* from 'undici'/g) ?? [];
    expect(undici.filter((line) => line !== "import { ProxyAgent } from 'undici'")).toEqual([]);
  });

  it('sees the requests in the one file allowed to make them', () => {
    const gate = readFileSync(join(SRC, GATE), 'utf8');
    expect(gate).toMatch(NETWORK[0]);
    expect(gate).toMatch(NETWORK[2]);
  });
});

describe('with a limit used up', () => {
  let dir: string;
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'no-bypass-'));
    vi.stubEnv('SECONDHAND_STATE_DIR', dir);
    vi.stubEnv('MARKETPLACES', 'facebook,ebay,depop,poshmark,sidelineswap,geartrade');
    vi.stubEnv('EBAY_CLIENT_ID', 'id');
    vi.stubEnv('EBAY_CLIENT_SECRET', 'secret');
    fetchMock = vi.fn(async () => new Response('{}'));
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    goto.mockReset();
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const pause = (marketplace: MarketplaceName) =>
    writeFileSync(
      join(dir, `${marketplace}.json`),
      JSON.stringify({ requests: [], nextAllowedAt: 0, cooldownUntil: Date.now() + 3_600_000, lease: null })
    );

  const call = async (name: string, args: Record<string, unknown>) => {
    const { initializeMarketplaces } = await import('../src/marketplaces/index.js');
    initializeMarketplaces();
    return (await import('../src/tools/index.js')).callTool(name, args);
  };

  it.each([
    ['facebook', '123'],
    ['ebay', '123'],
    ['ebay', 'https://ebay.us/m/abc123'],
    ['depop', 'seller-blue-coat'],
    ['poshmark', '64b000000000000000000000'],
    ['sidelineswap', '123'],
    ['geartrade', 'blue-skis'],
  ] as const)('%s searches and looks up %s without sending anything', async (marketplace, listingId) => {
    pause(marketplace);
    for (const location of ['London, UK', 'Austin, TX']) {
      const search = await call('search_marketplace', { query: 'lamp', marketplace, location });
      expect(search.isError).toBe(true);
      expect(JSON.stringify(search)).toContain('Try again after');
    }
    const details = await call('get_listing_details', { listingId, marketplace, imageMode: 'inline' });
    expect(details.isError).toBe(true);
    expect(JSON.stringify(details)).toContain('Try again after');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(goto).not.toHaveBeenCalled();
  });

  it('stops part-way through a paged search and says so', async () => {
    vi.stubEnv('SECONDHAND_EBAY_HOURLY_LIMIT', '2');
    vi.stubEnv('SECONDHAND_EBAY_MIN_SPACING_SECONDS', '0.5');
    const items = Array.from({ length: 200 }, (_, i) => ({ itemId: `v1|${i}|0`, title: `Lamp ${i}` }));
    fetchMock.mockImplementation(async (url: URL) =>
      Response.json(url.pathname.includes('oauth2') ? { access_token: 't', expires_in: 7200 } : { total: 900, itemSummaries: items })
    );
    const text = JSON.stringify(await call('search_marketplace', { query: 'lamp', marketplace: 'ebay', limit: 900 }));
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(text).toContain('Found 200 listings');
    expect(text).toContain('The limit of 2 ebay requests an hour is used up.');
  });
});
