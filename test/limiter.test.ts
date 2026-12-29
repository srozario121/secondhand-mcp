import { chmodSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.unmock('../src/net/limiter.js');

const SECOND = 1_000;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const START = Date.parse('2026-01-01T00:00:00Z');

let dir: string;
const stateFile = (marketplace = 'facebook') => join(dir, `${marketplace}.json`);
const saved = (marketplace?: string) => JSON.parse(readFileSync(stateFile(marketplace), 'utf8'));

/** A fresh copy of the module, which is all a restarted server has. */
async function restart() {
  vi.resetModules();
  return import('../src/net/limiter.js');
}

type Limiter = Awaited<ReturnType<typeof restart>>;

async function request(limiter: Limiter, marketplace: 'facebook' | 'ebay' = 'facebook') {
  const slot = await limiter.acquireSlot(marketplace);
  await slot.release();
  return Date.now();
}

/** Makes requests as fast as the limiter allows, moving the clock past each wait. */
async function requests(limiter: Limiter, count: number, marketplace: 'facebook' | 'ebay' = 'facebook') {
  const times: number[] = [];
  for (let i = 0; i < count; i++) {
    times.push(await request(limiter, marketplace));
    vi.setSystemTime(Date.now() + 16 * SECOND);
  }
  return times;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'limiter-'));
  vi.stubEnv('SECONDHAND_STATE_DIR', dir);
  vi.useFakeTimers({ now: START });
});

afterEach(() => {
  vi.useRealTimers();
  chmodSync(dir, 0o700);
  rmSync(dir, { recursive: true, force: true });
});

describe('spacing', () => {
  it.each([
    [0, 10_000],
    [0.999, 14_995],
  ])('waits out the spacing plus jitter (random %d gives %d ms)', async (random, expected) => {
    vi.spyOn(Math, 'random').mockReturnValue(random);
    const limiter = await restart();
    await request(limiter);

    let at = 0;
    const second = request(limiter).then((time) => { at = time; });
    await vi.advanceTimersByTimeAsync(expected - 1);
    expect(at).toBe(0);
    await vi.advanceTimersByTimeAsync(2);
    await second;
    expect(at - START).toBeGreaterThanOrEqual(expected);
  });

  it('does not make one marketplace wait for another', async () => {
    const limiter = await restart();
    await request(limiter);
    expect(await request(limiter, 'ebay')).toBe(START);
  });

  it('runs one request at a time, however many are asked for together', async () => {
    const limiter = await restart();
    let running = 0;
    let most = 0;
    const slow = async () => {
      const slot = await limiter.acquireSlot('ebay');
      most = Math.max(most, ++running);
      await new Promise((resolve) => setTimeout(resolve, 5 * SECOND));
      running--;
      await slot.release();
    };
    const all = Promise.all([slow(), slow(), slow()]);
    await vi.advanceTimersByTimeAsync(40 * SECOND);
    await all;
    expect(most).toBe(1);
    expect(saved('ebay').requests).toHaveLength(3);
  });

  it('says when to come back rather than waiting longer than a client would', async () => {
    vi.stubEnv('SECONDHAND_FACEBOOK_MIN_SPACING_SECONDS', '120');
    const limiter = await restart();
    await request(limiter);
    await expect(request(limiter)).rejects.toThrow(/Try again after 2026-01-01T00:0[23]/);
    expect(saved().requests).toHaveLength(1);
  });

  it('stops waiting when the caller gives up, without counting a request', async () => {
    const limiter = await restart();
    await request(limiter);
    const giveUp = new AbortController();
    const waiting = expect(limiter.acquireSlot('facebook', giveUp.signal)).rejects.toThrow('enough');
    await vi.advanceTimersByTimeAsync(SECOND);
    giveUp.abort(new Error('enough'));
    await waiting;
    expect(saved().requests).toHaveLength(1);
  });
});

describe('caps', () => {
  it('allows 20 Facebook requests an hour, then says when the first one drops out', async () => {
    const limiter = await restart();
    await requests(limiter, 20);
    await expect(request(limiter)).rejects.toThrow(
      'The limit of 20 facebook requests an hour is used up. Try again after 2026-01-01T01:00:00.000Z'
    );
    vi.setSystemTime(START + HOUR);
    await expect(request(limiter)).resolves.toBe(START + HOUR);
  });

  it('allows 100 Facebook requests in any 24 hours', async () => {
    const limiter = await restart();
    for (let hour = 0; hour < 5; hour++) {
      vi.setSystemTime(START + hour * HOUR);
      await requests(limiter, 20);
    }
    vi.setSystemTime(START + 6 * HOUR);
    await expect(request(limiter)).rejects.toThrow(
      'The limit of 100 facebook requests a day is used up. Try again after 2026-01-02T00:00:00.000Z'
    );
    vi.setSystemTime(START + DAY);
    await expect(request(limiter)).resolves.toBe(START + DAY);
  });

  it('counts a request even when it fails', async () => {
    const limiter = await restart();
    await (await limiter.acquireSlot('facebook')).release();
    expect(saved().requests).toEqual([START]);
  });
});

describe('restarts', () => {
  it('keeps counts, spacing and cooldowns', async () => {
    await requests(await restart(), 20);
    await expect(request(await restart())).rejects.toThrow('an hour is used up');

    await (await (await restart()).acquireSlot('ebay')).block(undefined);
    await expect(request(await restart(), 'ebay')).rejects.toThrow('ebay blocked an earlier request');
  });

  it('takes over from a process that died mid-request', async () => {
    writeFileSync(
      stateFile(),
      JSON.stringify({ requests: [], nextAllowedAt: 0, cooldownUntil: 0, lease: { id: 'x', owner: await deadProcess(), expiresAt: START + DAY } })
    );
    await expect(request(await restart())).resolves.toBe(START);
  });

  it('clears a lock left by a process that died holding it', async () => {
    const limiter = await restart();
    await request(limiter);
    const left = join(dir, 'facebook.lock', `${await deadProcess()}~old`);
    writeFileSync(left, '');
    vi.setSystemTime(START + HOUR);
    await request(limiter);
    expect(readdirSync(join(dir, 'facebook.lock'))).toEqual([]);
  });

  it('stores times only, readable by this user only', async () => {
    await request(await restart());
    expect(Object.keys(saved()).sort()).toEqual(['cooldownUntil', 'lease', 'nextAllowedAt', 'requests']);
    expect(statSync(stateFile()).mode & 0o077).toBe(0);
  });
});

async function deadProcess(): Promise<string> {
  const { THIS_PROCESS } = await import('../src/net/state.js');
  return THIS_PROCESS.replace(/~\d+$/, '~99999999');
}

describe('cooldown', () => {
  it('stops everything for the default time, then allows one again', async () => {
    const limiter = await restart();
    const until = await (await limiter.acquireSlot('facebook')).block(undefined);
    expect(until).toBe(START + HOUR);
    vi.setSystemTime(START + HOUR - 1);
    await expect(request(limiter)).rejects.toThrow('Do not retry before then.');
    vi.setSystemTime(START + HOUR);
    await expect(request(limiter)).resolves.toBe(START + HOUR);
  });

  it.each([
    ['longer than the default', 3 * HOUR, 3 * HOUR],
    ['shorter than the default', SECOND, HOUR],
    ['absurdly long', 400 * DAY, 7 * DAY],
  ])('with a Retry-After %s, waits the right time', async (_label, retryAfter, expected) => {
    const slot = await (await restart()).acquireSlot('facebook');
    expect(await slot.block(retryAfter)).toBe(START + expected);
  });

  it('still holds in this process when it could not be saved', async () => {
    const limiter = await restart();
    const slot = await limiter.acquireSlot('facebook');
    const before = readFileSync(stateFile(), 'utf8');
    writeFileSync(stateFile(), 'broken');
    await expect(slot.block(undefined)).rejects.toThrow('requests to it are stopped');
    writeFileSync(stateFile(), before);
    await expect(request(limiter)).rejects.toThrow('blocked an earlier request');
  });
});

describe('unusable state', () => {
  it.each(['this-host', 'another-host'])('gives up, sending nothing, while a live process on %s holds the lock', async (where) => {
    const limiter = await restart();
    await request(limiter);
    const { THIS_PROCESS } = await import('../src/net/state.js');
    const owner = where === 'this-host' ? THIS_PROCESS : 'another-host~1';
    const held = join(dir, 'facebook.lock', `${owner}~held`);
    writeFileSync(held, '');
    vi.setSystemTime(statSync(held).mtimeMs);
    const refused = expect(request(limiter)).rejects.toThrow('another process is holding');
    await vi.advanceTimersByTimeAsync(6 * SECOND);
    await refused;
    expect(saved().requests).toEqual([START]);

    vi.setSystemTime(Date.now() + 5 * 60 * SECOND);
    await request(limiter);
    expect(readdirSync(join(dir, 'facebook.lock'))).toEqual([]);
  });

  it('keeps counts in the user state folder unless told otherwise', async () => {
    const { stateDir } = await import('../src/net/state.js');
    expect(stateDir({ XDG_STATE_HOME: '/state' })).toBe('/state/secondhand-mcp');
    expect(stateDir({ XDG_STATE_HOME: 'relative' })).toMatch(/\/\.local\/state\/secondhand-mcp$/);
    expect(stateDir({})).toMatch(/\/\.local\/state\/secondhand-mcp$/);
  });

  it.each([
    ['not JSON', '{"requests":['],
    ['empty', ''],
    ['the wrong shape', '{"requests":"none","nextAllowedAt":0,"cooldownUntil":0,"lease":null}'],
    ['missing fields', '{}'],
  ])('refuses to send when the file is %s, and leaves it alone', async (_label, text) => {
    writeFileSync(stateFile(), text);
    await expect(request(await restart())).rejects.toThrow(/could not be read or saved, so requests to it are stopped/);
    expect(readFileSync(stateFile(), 'utf8')).toBe(text);
  });

  it.skipIf(process.getuid?.() === 0)('refuses to send when the folder cannot be written', async () => {
    chmodSync(dir, 0o500);
    await expect(request(await restart())).rejects.toThrow(`Check that ${dir} is writable`);
  });

  it('refuses a relative state folder', async () => {
    vi.stubEnv('SECONDHAND_STATE_DIR', 'state');
    await expect(request(await restart())).rejects.toThrow('must be an absolute path');
  });
});
