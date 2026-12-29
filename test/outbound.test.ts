import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Page } from 'puppeteer-core';
import { outboundFetch, outboundGoto, retryAfterMs } from '../src/net/outbound.js';
import * as limiter from '../src/net/limiter.js';

const URL_OK = 'https://www.facebook.com/x';

function serve(...answers: Array<() => Response | Promise<Response>>) {
  const mock = vi.fn(async (_url: URL, _init?: RequestInit) => answers[Math.min(mock.mock.calls.length, answers.length) - 1]());
  vi.stubGlobal('fetch', mock);
  return mock;
}

/** Watches turns being taken and blocks being reported. */
function watchTurns() {
  const release = vi.fn(async () => {});
  const block = vi.fn(async (_retryAfterMs: number | undefined) => Date.now() + 60_000);
  const acquire = vi.spyOn(limiter, 'acquireSlot').mockResolvedValue({ release, block });
  return { acquire, release, block };
}

afterEach(() => vi.useRealTimers());

describe('where requests may go', () => {
  it.each([
    'http://www.facebook.com/x',
    'https://www.facebook.com:8443/x',
    'https://user:pass@www.facebook.com/x',
    'https://www.facebook.com.evil.example/x',
    'https://evilfbcdn.net/x',
    'https://127.0.0.1/x',
    'https://[::1]/x',
    'https://api.ebay.com/x',
  ])('refuses %s for Facebook before taking a turn', async (url) => {
    const mock = serve(() => new Response('{}'));
    const { acquire } = watchTurns();
    await expect(outboundFetch('facebook', url)).rejects.toThrow('is not an address facebook requests may go to');
    expect(mock).not.toHaveBeenCalled();
    expect(acquire).not.toHaveBeenCalled();
  });

  it('refuses a redirect off the marketplace', async () => {
    const mock = serve(() => new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/' } }));
    await expect(outboundFetch('facebook', URL_OK)).rejects.toThrow('is not an address');
    expect(mock).toHaveBeenCalledTimes(1);
  });

  it('takes a turn for each redirect it follows, up to two', async () => {
    const hop = () => new Response(null, { status: 302, headers: { location: '/y' } });
    const { acquire, release } = watchTurns();
    serve(hop, () => new Response('there'));
    expect(await (await outboundFetch('facebook', URL_OK)).text()).toBe('there');
    expect(acquire).toHaveBeenCalledTimes(2);

    serve(hop);
    await expect(outboundFetch('facebook', URL_OK)).rejects.toThrow('too many times');
    expect(acquire).toHaveBeenCalledTimes(5);
    expect(release).toHaveBeenCalledTimes(5);
  });

  it.each([{ headers: { Authorization: 'Bearer secret' } }, { method: 'POST', body: 'a=1' }])(
    'never carries credentials or a posted body across a redirect',
    async (init) => {
      const mock = serve(() => new Response(null, { status: 307, headers: { location: 'https://api.ebay.com/elsewhere' } }));
      await expect(outboundFetch('ebay', 'https://api.ebay.com/x', init)).rejects.toThrow('should not be redirected');
      expect(mock).toHaveBeenCalledTimes(1);
    }
  );
});

describe('blocks', () => {
  it.each([
    ['403', () => new Response('no', { status: 403 }), undefined],
    ['429 with seconds', () => new Response('no', { status: 429, headers: { 'retry-after': '7200' } }), 7_200_000],
    ['503 with Retry-After', () => new Response('no', { status: 503, headers: { 'retry-after': '60' } }), 60_000],
    ['a Cloudflare challenge', () => new Response('x', { status: 200, headers: { 'cf-mitigated': 'challenge' } }), undefined],
    ['a redirect to a checkpoint', () => new Response(null, { status: 302, headers: { location: '/checkpoint/1' } }), undefined],
    ['HTML where JSON was due', () => new Response(' <!DOCTYPE html>'), undefined],
  ])('starts a cooldown on %s and makes no further request', async (_label, answer, retryAfter) => {
    const mock = serve(answer);
    const { block, release } = watchTurns();
    await expect(outboundFetch('facebook', URL_OK, { expect: 'json' })).rejects.toThrow('Try again after');
    expect(block).toHaveBeenCalledExactlyOnceWith(retryAfter);
    expect(release).toHaveBeenCalledTimes(1);
    expect(mock).toHaveBeenCalledTimes(1);
  });

  it('counts a refusal whose body never arrives', async () => {
    const { block } = watchTurns();
    serve(() => new Response(new ReadableStream({}), { status: 429 }));
    await expect(outboundFetch('facebook', URL_OK)).rejects.toThrow('status 429');
    expect(block).toHaveBeenCalledTimes(1);
  });

  it('leaves a plain server error to the caller', async () => {
    const { block } = watchTurns();
    serve(() => new Response('down', { status: 503 }));
    expect((await outboundFetch('facebook', URL_OK)).status).toBe(503);
    expect(block).not.toHaveBeenCalled();
  });

  it('reads Retry-After as seconds or a date, and ignores anything else', () => {
    vi.useFakeTimers({ now: Date.parse('2026-01-01T00:00:00Z') });
    expect(retryAfterMs('120')).toBe(120_000);
    expect(retryAfterMs('Thu, 01 Jan 2026 01:00:00 GMT')).toBe(3_600_000);
    expect(retryAfterMs('Wed, 31 Dec 2025 00:00:00 GMT')).toBe(0);
    expect(retryAfterMs('soon')).toBeUndefined();
    expect(retryAfterMs(null)).toBeUndefined();
  });
});

describe('size and time limits', () => {
  it('stops reading a body past 10 MB', async () => {
    let sent = 0;
    const endless = new ReadableStream({
      pull(controller) {
        sent++;
        controller.enqueue(new Uint8Array(1024 * 1024));
      },
    });
    serve(() => new Response(endless));
    await expect(outboundFetch('facebook', URL_OK)).rejects.toThrow('sent more than');
    expect(sent).toBeLessThan(15);
  });

  it('gives up on a reply that stalls part-way, and ends the turn', async () => {
    vi.useFakeTimers();
    const { release } = watchTurns();
    serve(() => new Response(new ReadableStream({ start: (c) => c.enqueue(new Uint8Array(1)) })));
    const pending = expect(outboundFetch('facebook', URL_OK, { timeoutMs: 1_000 })).rejects.toThrow('no reply within 1 seconds');
    await vi.advanceTimersByTimeAsync(1_000);
    await pending;
    expect(release).toHaveBeenCalledTimes(1);
  });

  it("passes on the caller's own abort", async () => {
    serve(() => new Promise<Response>(() => {}));
    const stop = new AbortController();
    const pending = expect(outboundFetch('facebook', URL_OK, { signal: stop.signal })).rejects.toThrow('caller stopped');
    stop.abort(new Error('caller stopped'));
    await pending;
  });
});

describe('browser pages', () => {
  const page = (status: number, title = 'Search', headers: Record<string, string> = {}) =>
    ({ goto: vi.fn(async () => ({ status: () => status, headers: () => headers })), title: async () => title }) as unknown as Page;

  it('takes a turn for a navigation', async () => {
    const { acquire, release } = watchTurns();
    expect(await outboundGoto('depop', page(200), 'https://www.depop.com/search/', 5_000)).toBe(200);
    expect(acquire).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('starts a cooldown on a block, honouring Retry-After', async () => {
    const { block } = watchTurns();
    await expect(outboundGoto('depop', page(429, 'x', { 'retry-after': '5' }), 'https://www.depop.com/', 5_000)).rejects.toThrow('Try again');
    expect(block).toHaveBeenCalledWith(5_000);
    await expect(outboundGoto('depop', page(200, 'Just a moment...'), 'https://www.depop.com/', 5_000)).rejects.toThrow('Try again');
  });

  it('does not mistake a listing about a challenge for one', async () => {
    watchTurns();
    expect(await outboundGoto('depop', page(200, 'Band tee, Access Denied tour'), 'https://www.depop.com/', 5_000)).toBe(200);
  });

  it('never opens a page elsewhere', async () => {
    const elsewhere = page(200);
    await expect(outboundGoto('depop', elsewhere, 'file:///etc/passwd', 5_000)).rejects.toThrow('is not an address');
    expect(elsewhere.goto).not.toHaveBeenCalled();
  });
});
