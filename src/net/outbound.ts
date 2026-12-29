import type { Page } from 'puppeteer-core';

import { BlockedError, ForbiddenUrlError } from './errors.js';
import { MAX_REQUEST_MS, Slot, acquireSlot } from './limiter.js';
import { MarketplaceName } from './limits.js';

/**
 * The only place this server talks to the network. Every request, page of
 * results, retry, redirect, photo and browser navigation takes its own turn
 * from the limiter here. test/no-bypass.test.ts fails if anything else does.
 */

const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_BODY_BYTES = 10 * 1024 * 1024;
const MAX_REDIRECTS = 2;
const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const EMPTY_STATUSES = new Set([204, 205, 304]);

// A leading dot covers every subdomain.
const HOSTS: Record<MarketplaceName, string[]> = {
  facebook: ['www.facebook.com', '.fbcdn.net'],
  ebay: ['api.ebay.com', 'ebay.us', 'ebay.io', '.ebayimg.com'],
  depop: ['www.depop.com', '.depop.com'],
  poshmark: ['poshmark.com', '.poshmark.com', 'di2ponv0v5otw.cloudfront.net'],
  sidelineswap: ['api.sidelineswap.com', '.sidelineswap.com'],
  geartrade: ['geartrade.com', 'cdn.shopify.com'],
};

const CHALLENGE_PATH = /\/(?:login|checkpoint|challenge|captcha)\b/i;
const CHALLENGE_TITLE = /^\W*(?:just a moment|forbidden|403|attention required|access denied|captcha)/i;

export interface OutboundOptions extends Omit<RequestInit, 'redirect'> {
  timeoutMs?: number;
  /** What the reply should be; a web page where JSON was due is a challenge page. */
  expect?: 'json' | 'html' | 'image';
  /** Whether a 200 reply is really a block. */
  isChallenge?: (body: string) => boolean;
  /** Hands back a redirect instead of following it. */
  readRedirect?: boolean;
  /** undici's proxy hook, which fetch takes but the DOM types leave out. */
  dispatcher?: unknown;
}

/** Makes one request in its turn. The reply is complete: its body is already read, within the size and time limits. */
export async function outboundFetch(
  marketplace: MarketplaceName,
  target: string | URL,
  options: OutboundOptions = {}
): Promise<Response> {
  let url = new URL(target);
  for (let redirects = 0; ; redirects++) {
    checkUrl(marketplace, url);
    const response = await takeTurn(marketplace, options.signal ?? undefined, (slot) =>
      requestOnce(marketplace, url, options, slot)
    );
    const location = response.headers.get('location');
    if (options.readRedirect || !REDIRECTS.has(response.status) || !location) return response;
    // Credentials and posted bodies never follow a redirect.
    if (options.body || new Headers(options.headers).has('authorization')) {
      throw new Error(`${marketplace} redirected a request that should not be redirected`);
    }
    if (redirects === MAX_REDIRECTS) throw new Error(`${marketplace} redirected too many times`);
    url = new URL(location, url);
  }
}

/** Opens a page in the browser in its turn, and returns the status it answered with. */
export async function outboundGoto(marketplace: MarketplaceName, page: Page, target: string, timeoutMs: number): Promise<number> {
  checkUrl(marketplace, new URL(target));
  return takeTurn(marketplace, undefined, async (slot) => {
    const response = await page.goto(target, { waitUntil: 'domcontentloaded', timeout: Math.min(timeoutMs, MAX_REQUEST_MS) });
    const status = response?.status() ?? 0;
    const retryAfter = response?.headers()['retry-after'] ?? null;
    if (refuses(status, retryAfter) || CHALLENGE_TITLE.test(await page.title())) {
      throw await blocked(marketplace, slot, `status ${status}`, retryAfter);
    }
    return status;
  });
}

async function takeTurn<T>(marketplace: MarketplaceName, signal: AbortSignal | undefined, run: (slot: Slot) => Promise<T>): Promise<T> {
  const slot = await acquireSlot(marketplace, signal);
  try {
    return await run(slot);
  } finally {
    // The reply is already in hand; if this fails, the lease holds everyone else back until it expires.
    await slot.release().catch((error) => console.error(`[${marketplace}]`, error));
  }
}

async function requestOnce(marketplace: MarketplaceName, url: URL, options: OutboundOptions, slot: Slot): Promise<Response> {
  const { timeoutMs = DEFAULT_TIMEOUT_MS, expect, isChallenge, readRedirect: _readRedirect, signal, ...init } = options;
  const { response, body } = await withinTime(Math.min(timeoutMs, MAX_REQUEST_MS), signal, async (abort) => {
    const answer = await fetch(url, { ...init, redirect: 'manual', signal: abort } as RequestInit);
    // A refusal counts from its status alone; waiting on its body could time out and hide it.
    if (refuses(answer.status, answer.headers.get('retry-after'))) {
      await answer.body?.cancel().catch(() => {});
      return { response: answer, body: new Uint8Array() };
    }
    return { response: answer, body: await readBody(answer, marketplace) };
  });

  const retryAfter = response.headers.get('retry-after');
  if (refuses(response.status, retryAfter) || response.headers.get('cf-mitigated') === 'challenge') {
    throw await blocked(marketplace, slot, `status ${response.status}`, retryAfter);
  }
  const location = response.headers.get('location');
  if (location && REDIRECTS.has(response.status) && CHALLENGE_PATH.test(new URL(location, url).pathname)) {
    throw await blocked(marketplace, slot, 'a sign-in or challenge page', retryAfter);
  }
  if (response.ok && expect !== 'image' && isChallengeBody(body, expect, isChallenge)) {
    throw await blocked(marketplace, slot, 'a sign-in or challenge page', retryAfter);
  }
  return new Response(EMPTY_STATUSES.has(response.status) ? null : body, { status: response.status, headers: response.headers });
}

function isChallengeBody(body: Uint8Array<ArrayBuffer>, expect: OutboundOptions['expect'], isChallenge: OutboundOptions['isChallenge']): boolean {
  const text = new TextDecoder().decode(body);
  if (expect === 'json' && text.trimStart().startsWith('<')) return true;
  return isChallenge?.(text) ?? false;
}

function refuses(status: number, retryAfter: string | null): boolean {
  return status === 403 || status === 429 || (status === 503 && retryAfter !== null);
}

async function blocked(marketplace: MarketplaceName, slot: Slot, answer: string, retryAfter: string | null): Promise<BlockedError> {
  const until = await slot.block(retryAfterMs(retryAfter));
  return new BlockedError(`${marketplace} turned the request away (${answer}), so all requests to it are paused.`, until);
}

const MS_PER_SECOND = 1000;

/** Retry-After is a number of seconds or a date. */
export function retryAfterMs(header: string | null): number | undefined {
  if (!header) return undefined;
  if (/^\d+$/.test(header.trim())) return Number(header) * MS_PER_SECOND;
  const at = Date.parse(header);
  return Number.isNaN(at) ? undefined : Math.max(0, at - Date.now());
}

function checkUrl(marketplace: MarketplaceName, url: URL): void {
  const known = HOSTS[marketplace].some((host) => (host.startsWith('.') ? url.hostname.endsWith(host) : url.hostname === host));
  if (url.protocol !== 'https:' || url.port || url.username || url.password || !known) {
    throw new ForbiddenUrlError(`${url.protocol}//${url.host} is not an address ${marketplace} requests may go to`);
  }
}

/** The race matters: a transport slow to honour its abort would otherwise outlast the limit. */
async function withinTime<T>(ms: number, signal: AbortSignal | null | undefined, run: (abort: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  let stop!: (reason: unknown) => void;
  const stopped = new Promise<never>((_, reject) => {
    stop = (reason) => {
      controller.abort(reason);
      reject(reason);
    };
  });
  const timer = setTimeout(
    () => stop(Object.assign(new Error(`no reply within ${ms / MS_PER_SECOND} seconds`), { name: 'TimeoutError' })),
    ms
  );
  const onAbort = () => stop(signal!.reason);
  signal?.addEventListener('abort', onAbort, { once: true });
  if (signal?.aborted) onAbort();
  try {
    return await Promise.race([run(controller.signal), stopped]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

/** Counts bytes after decompression, so a small compressed reply can't expand without limit. */
async function readBody(response: Response, marketplace: MarketplaceName): Promise<Uint8Array<ArrayBuffer>> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = response.body?.getReader();
  while (reader) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BODY_BYTES) {
      await reader.cancel().catch(() => {});
      throw new Error(`${marketplace} sent more than ${MAX_BODY_BYTES} bytes`);
    }
    chunks.push(value);
  }
  return new Uint8Array(Buffer.concat(chunks));
}
