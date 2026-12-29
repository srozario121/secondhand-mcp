import { describe, expect, it } from 'vitest';
import { MARKETPLACE_NAMES, checkLimitSettings, limitsFor } from '../src/net/limits.js';

describe('limitsFor', () => {
  it('has conservative defaults, strictest for Facebook', () => {
    expect(limitsFor('facebook', {})).toEqual({ spacingMs: 10_000, hourly: 20, daily: 100, cooldownMs: 3_600_000 });
    expect(limitsFor('ebay', {})).toEqual({ spacingMs: 1_000, hourly: 100, daily: 500, cooldownMs: 900_000 });
    const facebook = limitsFor('facebook', {});
    for (const other of MARKETPLACE_NAMES.filter((name) => name !== 'facebook')) {
      const limits = limitsFor(other, {});
      expect(limits.spacingMs).toBeLessThan(facebook.spacingMs);
      expect(limits.hourly).toBeGreaterThan(facebook.hourly);
      expect(limits.daily).toBeGreaterThan(facebook.daily);
    }
  });

  it('reads each setting from the environment, and a blank one as not given', () => {
    const env = {
      SECONDHAND_FACEBOOK_MIN_SPACING_SECONDS: '12.5',
      SECONDHAND_FACEBOOK_HOURLY_LIMIT: ' 5 ',
      SECONDHAND_FACEBOOK_DAILY_LIMIT: '',
      SECONDHAND_FACEBOOK_COOLDOWN_MINUTES: '120',
    };
    expect(limitsFor('facebook', env)).toEqual({ spacingMs: 12_500, hourly: 5, daily: 100, cooldownMs: 7_200_000 });
  });
});

describe('checkLimitSettings', () => {
  it.each([
    ['MIN_SPACING_SECONDS', '0'],
    ['MIN_SPACING_SECONDS', '4.9'],
    ['MIN_SPACING_SECONDS', '-10'],
    ['HOURLY_LIMIT', '0'],
    ['HOURLY_LIMIT', '41'],
    ['HOURLY_LIMIT', '2.5'],
    ['HOURLY_LIMIT', 'unlimited'],
    ['HOURLY_LIMIT', 'Infinity'],
    ['HOURLY_LIMIT', '1e9'],
    ['DAILY_LIMIT', '201'],
    ['COOLDOWN_MINUTES', '1'],
  ])('rejects %s=%s for Facebook', (suffix, value) => {
    expect(() => checkLimitSettings({ [`SECONDHAND_FACEBOOK_${suffix}`]: value })).toThrow(`SECONDHAND_FACEBOOK_${suffix} must be`);
  });

  it('rejects a misspelt setting instead of ignoring it', () => {
    expect(() => checkLimitSettings({ SECONDHAND_FACEBOOK_HOURLY: '5' })).toThrow('Unknown setting SECONDHAND_FACEBOOK_HOURLY');
  });

  it('accepts the bounds themselves, the state folder and unrelated variables', () => {
    expect(() =>
      checkLimitSettings({
        SECONDHAND_FACEBOOK_HOURLY_LIMIT: '40',
        SECONDHAND_EBAY_DAILY_LIMIT: '4000',
        SECONDHAND_STATE_DIR: '/tmp/x',
        PATH: '/bin',
      })
    ).not.toThrow();
  });
});
