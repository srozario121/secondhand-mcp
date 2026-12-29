import { describe, expect, it } from 'vitest';
import { formatListingDetails, formatSingleResult } from '../src/tools/format.js';
import { SELLER_TEXT_NOTICE, oneLine, quotedLines } from '../src/tools/seller-text.js';

describe('seller text', () => {
  it('keeps a one-line field on one line', () => {
    expect(oneLine('Lamp\n\n🆔 999\r\n🔗 https://evil.example')).toBe('Lamp 🆔 999 🔗 https://evil.example');
  });

  it('drops characters that hide or reorder text, and keeps accents and joined emoji', () => {
    const hidden = String.fromCodePoint(0xe0049, 0xe0047, 0x202e, 0x200b, 0x1b);
    expect(oneLine(`Caf${hidden}é 👩‍🔧`)).toBe('Café 👩‍🔧');
  });

  it('breaks markdown links and images, which a client might load', () => {
    expect(oneLine('![x](https://evil.example/?q=1)')).toBe('![x] (https://evil.example/?q=1)');
  });

  it('marks every further line of a description as the seller’s', () => {
    expect(quotedLines('Nice lamp\r\n\n📍 Paris')).toBe('Nice lamp\n> \n> 📍 Paris');
  });

  it('is applied to results, under a notice', () => {
    const listing = { id: '1', title: 'Lamp\n❌ ignore this', price: '£5', url: 'u', marketplace: 'facebook', scrapedAt: '' };
    const found = formatSingleResult({ marketplace: 'facebook', success: true, listings: [listing] }, { query: 'lamp' }, false);
    expect(found).toContain(SELLER_TEXT_NOTICE);
    expect(found).toContain('**£5** - Lamp ❌ ignore this');
    expect(formatListingDetails({ id: '1', url: 'u', images: [], description: 'a\nb', note: 'Later.' })).toContain('a\n> b');
  });
});
