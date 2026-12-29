import { randomUUID } from 'node:crypto';

import { RateLimitedError } from './errors.js';
import { Limits, MarketplaceName, limitsFor } from './limits.js';
import { LimiterState, THIS_PROCESS, mayBeRunning, updateState } from './state.js';

const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;
/** Spacing gets up to this share more, at random, so requests don't land on a fixed beat. */
const JITTER = 0.5;
/** Longest a request may take, so a lease outlives any request that is still running. */
export const MAX_REQUEST_MS = 30_000;
const LEASE_MS = 2 * MAX_REQUEST_MS;
const LEASE_POLL_MS = 250;
/** Waiting longer than this for a turn risks the client giving up first, so the caller is told when to come back. */
export const MAX_WAIT_MS = 45_000;
const MAX_RETRY_AFTER_MS = 7 * DAY_MS;

export interface Slot {
  /** Ends the request's turn. After a block, also stops every request until the returned time. */
  release(): Promise<void>;
  block(retryAfterMs: number | undefined): Promise<number>;
}

type Turn = { leaseId: string } | { waitUntil: number };

/** Waits for a marketplace's turn and counts the request; one is counted whether or not it then succeeds. */
export async function acquireSlot(marketplace: MarketplaceName, signal?: AbortSignal): Promise<Slot> {
  const limits = limitsFor(marketplace);
  const giveUpAt = Date.now() + MAX_WAIT_MS;
  for (;;) {
    signal?.throwIfAborted();
    const turn = await updateState(marketplace, (state) => takeTurn(marketplace, state, limits));
    if ('error' in turn) throw turn.error;
    if ('leaseId' in turn) return slot(marketplace, turn.leaseId, limits);
    if (turn.waitUntil > giveUpAt) {
      throw new RateLimitedError(`${marketplace} requests are being spaced out and others are ahead of this one.`, turn.waitUntil);
    }
    await sleep(turn.waitUntil - Date.now(), signal);
  }
}

function takeTurn(marketplace: MarketplaceName, state: LimiterState, limits: Limits): Turn | { error: RateLimitedError } {
  const now = Date.now();
  state.requests = state.requests.filter((at) => at > now - DAY_MS).sort((a, b) => a - b);

  const lastDay = state.requests;
  const lastHour = lastDay.filter((at) => at > now - HOUR_MS);
  const refusals = [
    { until: cooldownEnd(marketplace, state), message: `${marketplace} blocked an earlier request, so all requests to it are paused.` },
    { until: freesAt(lastDay, limits.daily, DAY_MS), message: `The limit of ${limits.daily} ${marketplace} requests a day is used up.` },
    { until: freesAt(lastHour, limits.hourly, HOUR_MS), message: `The limit of ${limits.hourly} ${marketplace} requests an hour is used up.` },
  ].filter(({ until }) => until > now);
  if (refusals.length > 0) {
    const last = refusals.reduce((latest, refusal) => (refusal.until > latest.until ? refusal : latest));
    return { error: new RateLimitedError(last.message, last.until) };
  }

  const { lease } = state;
  if (lease && lease.expiresAt > now && mayBeRunning(lease.owner)) return { waitUntil: now + LEASE_POLL_MS };
  const spacedUntil = Math.max(state.nextAllowedAt, (lastDay.at(-1) ?? 0) + limits.spacingMs);
  if (spacedUntil > now) return { waitUntil: spacedUntil };

  const leaseId = randomUUID();
  state.requests.push(now);
  state.nextAllowedAt = now + Math.ceil(limits.spacingMs * (1 + JITTER * Math.random()));
  state.lease = { id: leaseId, owner: THIS_PROCESS, expiresAt: now + LEASE_MS };
  return { leaseId };
}

/** When enough of the oldest requests leave the window for one more to fit; 0 when one fits already. */
function freesAt(requests: number[], limit: number, windowMs: number): number {
  return requests.length < limit ? 0 : requests[requests.length - limit] + windowMs;
}

// Kept in memory too, so a block still counts when it could not be saved.
const cooldownsHere = new Map<MarketplaceName, number>();

function cooldownEnd(marketplace: MarketplaceName, state: LimiterState): number {
  return Math.max(state.cooldownUntil, cooldownsHere.get(marketplace) ?? 0);
}

function slot(marketplace: MarketplaceName, leaseId: string, limits: Limits): Slot {
  const endLease = (state: LimiterState) => {
    if (state.lease?.id === leaseId) state.lease = null;
  };
  return {
    release: () => updateState(marketplace, endLease),
    block: (retryAfterMs = 0) => {
      const pause = Math.max(limits.cooldownMs, Math.min(retryAfterMs, MAX_RETRY_AFTER_MS));
      cooldownsHere.set(marketplace, Date.now() + pause);
      return updateState(marketplace, (state) => {
        state.cooldownUntil = cooldownEnd(marketplace, state);
        endLease(state);
        return state.cooldownUntil;
      });
    },
  };
}

function sleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    const stop = () => {
      clearTimeout(timer);
      reject(signal!.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', stop);
      resolve();
    }, Math.max(ms, 1));
    signal?.addEventListener('abort', stop, { once: true });
  });
}
