import { LimitConfigError } from './errors.js';

export const MARKETPLACE_NAMES = ['facebook', 'ebay', 'depop', 'poshmark', 'sidelineswap', 'geartrade'] as const;
export type MarketplaceName = (typeof MARKETPLACE_NAMES)[number];

export interface Limits {
  /** Least time between the starts of two requests; jitter only ever adds to it. */
  spacingMs: number;
  hourly: number;
  daily: number;
  /** How long to stop after a block, unless Retry-After asks for longer. */
  cooldownMs: number;
}

interface Setting {
  suffix: string;
  default: number;
  min: number;
  max: number;
  whole: boolean;
}

type Policy = Record<'spacing' | 'hourly' | 'daily' | 'cooldown', Setting>;
type Range = [standard: number, min: number, max: number];

const MS_PER_SECOND = 1000;
const MS_PER_MINUTE = 60_000;
const ENV_PREFIX = 'SECONDHAND_';
export const STATE_DIR_ENV = 'SECONDHAND_STATE_DIR';

function policy(spacing: Range, hourly: Range, daily: Range, cooldown: Range): Policy {
  const setting = (suffix: string, [standard, min, max]: Range, whole: boolean): Setting => ({
    suffix,
    default: standard,
    min,
    max,
    whole,
  });
  return {
    spacing: setting('MIN_SPACING_SECONDS', spacing, false),
    hourly: setting('HOURLY_LIMIT', hourly, true),
    daily: setting('DAILY_LIMIT', daily, true),
    cooldown: setting('COOLDOWN_MINUTES', cooldown, false),
  };
}

const WEEK_MINUTES = 7 * 24 * 60;
const OTHER_SITES = policy([3, 2, 600], [40, 1, 80], [200, 1, 400], [30, 15, WEEK_MINUTES]);

// [default, lowest allowed, highest allowed]. The bounds are hard: no setting turns a limit off.
const POLICIES: Record<MarketplaceName, Policy> = {
  facebook: policy([10, 5, 600], [20, 1, 40], [100, 1, 200], [60, 30, WEEK_MINUTES]),
  // An official API with a published allowance of 5,000 calls a day.
  ebay: policy([1, 0.5, 600], [100, 1, 500], [500, 1, 4000], [15, 5, WEEK_MINUTES]),
  depop: OTHER_SITES,
  poshmark: OTHER_SITES,
  sidelineswap: OTHER_SITES,
  geartrade: OTHER_SITES,
};

function envName(marketplace: MarketplaceName, setting: Setting): string {
  return `${ENV_PREFIX}${marketplace.toUpperCase()}_${setting.suffix}`;
}

function read(marketplace: MarketplaceName, setting: Setting, env: NodeJS.ProcessEnv): number {
  const name = envName(marketplace, setting);
  const text = env[name]?.trim();
  if (!text) return setting.default;
  const value = /^\d+(\.\d+)?$/.test(text) ? Number(text) : NaN;
  const allowed = value >= setting.min && value <= setting.max && (!setting.whole || Number.isInteger(value));
  if (!allowed) {
    const kind = setting.whole ? 'a whole number' : 'a number';
    throw new LimitConfigError(`${name} must be ${kind} from ${setting.min} to ${setting.max}, not "${text}"`);
  }
  return value;
}

export function limitsFor(marketplace: MarketplaceName, env: NodeJS.ProcessEnv = process.env): Limits {
  const { spacing, hourly, daily, cooldown } = POLICIES[marketplace];
  return {
    spacingMs: read(marketplace, spacing, env) * MS_PER_SECOND,
    hourly: read(marketplace, hourly, env),
    daily: read(marketplace, daily, env),
    cooldownMs: read(marketplace, cooldown, env) * MS_PER_MINUTE,
  };
}

/** Rejects a bad value for any marketplace, and a misspelt setting that would otherwise be silently ignored. */
export function checkLimitSettings(env: NodeJS.ProcessEnv = process.env): void {
  const known = new Set<string>([STATE_DIR_ENV]);
  for (const marketplace of MARKETPLACE_NAMES) {
    limitsFor(marketplace, env);
    for (const setting of Object.values(POLICIES[marketplace])) known.add(envName(marketplace, setting));
  }
  const unknown = Object.keys(env).filter((name) => name.startsWith(ENV_PREFIX) && !known.has(name));
  if (unknown.length > 0) throw new LimitConfigError(`Unknown setting ${unknown.join(', ')}`);
}
