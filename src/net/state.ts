import { randomUUID } from 'node:crypto';
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { isAbsolute, join } from 'node:path';

import { LimiterStateError } from './errors.js';
import { MarketplaceName, STATE_DIR_ENV } from './limits.js';

/** The process making a request, so another can tell when it died without finishing. */
export interface Lease {
  id: string;
  owner: string;
  expiresAt: number;
}

export interface LimiterState {
  /** Start times of the last day's requests. No queries or listings are ever stored. */
  requests: number[];
  nextAllowedAt: number;
  cooldownUntil: number;
  lease: Lease | null;
}

const LOCK_TIMEOUT_MS = 5_000;
const LOCK_RETRY_MS = 10;
// The lock is only held across a few synchronous file calls, so one this old was left by a crash.
const LOCK_STALE_MS = 5 * 60_000;
const PRIVATE_DIR = 0o700;
const PRIVATE_FILE = 0o600;

const HOST = hostname().replace(/[^A-Za-z0-9-]/g, '-');
export const THIS_PROCESS = `${HOST}~${process.pid}`;

export function stateDir(env: NodeJS.ProcessEnv = process.env): string {
  const chosen = env[STATE_DIR_ENV]?.trim();
  if (chosen) {
    if (!isAbsolute(chosen)) throw new LimiterStateError(`${STATE_DIR_ENV} must be an absolute path, not "${chosen}"`);
    return chosen;
  }
  const base = env.XDG_STATE_HOME?.trim();
  return join(base && isAbsolute(base) ? base : join(homedir(), '.local', 'state'), 'secondhand-mcp');
}

/** False only when the owner is certainly gone; a process on another host or in another container can't be checked. */
export function mayBeRunning(owner: string): boolean {
  const [host, pid] = owner.split('~');
  if (host !== HOST) return true;
  try {
    process.kill(Number(pid), 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

/** Reads, changes and saves one marketplace's state while no other process can. */
export async function updateState<T>(marketplace: MarketplaceName, change: (state: LimiterState) => T): Promise<T> {
  const dir = stateDir();
  const file = join(dir, `${marketplace}.json`);
  const lock = join(dir, `${marketplace}.lock`);
  try {
    mkdirSync(lock, { recursive: true, mode: PRIVATE_DIR });
    const deadline = Date.now() + LOCK_TIMEOUT_MS;
    for (;;) {
      const token = takeLock(lock);
      if (token) {
        try {
          const state = readState(file);
          const result = change(state);
          writeState(file, state);
          return result;
        } finally {
          rmSync(token, { force: true });
        }
      }
      if (Date.now() >= deadline) throw new LimiterStateError(`another process is holding ${lock}`);
      await new Promise((resolve) => setTimeout(resolve, LOCK_RETRY_MS * (1 + Math.random())));
    }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new LimiterStateError(
      `Request counts for ${marketplace} could not be read or saved, so requests to it are stopped: ${reason}. Check that ${dir} is writable and ${file} is intact.`
    );
  }
}

/**
 * Each contender adds a uniquely named file, then holds the lock only if its
 * file is the only one. Whichever of two contenders looks second always sees
 * both, so two can never hold it. Names are never reused, so clearing a dead
 * process's file cannot remove a live one's.
 */
function takeLock(lock: string): string | undefined {
  const name = `${THIS_PROCESS}~${randomUUID()}`;
  const path = join(lock, name);
  closeSync(openSync(path, 'wx', PRIVATE_FILE));
  let held = false;
  try {
    const others = readdirSync(lock).filter((other) => other !== name);
    held = others.filter((other) => !clearedIfStale(join(lock, other), other)).length === 0;
    return held ? path : undefined;
  } finally {
    if (!held) rmSync(path, { force: true });
  }
}

function clearedIfStale(path: string, owner: string): boolean {
  if (mayBeRunning(owner)) {
    const created = statSync(path, { throwIfNoEntry: false })?.mtimeMs;
    if (created !== undefined && Date.now() - created < LOCK_STALE_MS) return false;
  }
  rmSync(path, { force: true });
  return true;
}

function readState(file: string): LimiterState {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return { requests: [], nextAllowedAt: 0, cooldownUntil: 0, lease: null };
  }
  const state: unknown = JSON.parse(text);
  if (!isState(state)) throw new Error('the saved counts are not in the expected form');
  return state;
}

function isState(value: unknown): value is LimiterState {
  if (typeof value !== 'object' || value === null) return false;
  const { requests, nextAllowedAt, cooldownUntil, lease } = value as Record<string, unknown>;
  return (
    Array.isArray(requests) &&
    requests.every(Number.isFinite) &&
    Number.isFinite(nextAllowedAt) &&
    Number.isFinite(cooldownUntil) &&
    (lease === null || isLease(lease))
  );
}

function isLease(value: unknown): value is Lease {
  if (typeof value !== 'object' || value === null) return false;
  const { id, owner, expiresAt } = value as Record<string, unknown>;
  return typeof id === 'string' && typeof owner === 'string' && Number.isFinite(expiresAt);
}

/** Written aside and renamed, so a crash leaves the old counts or the new ones, never half of either. */
function writeState(file: string, state: LimiterState): void {
  const next = `${file}.new`;
  const fd = openSync(next, 'w', PRIVATE_FILE);
  try {
    writeSync(fd, JSON.stringify(state));
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(next, file);
}
