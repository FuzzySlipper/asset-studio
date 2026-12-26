import { describe, expect, it } from 'vitest';
import { DEFAULT_PARAMS } from '@asset-studio/parahuman';
import { SHOE_LEATHER, shoeColorFor } from '../src/parahuman-footwear';

const pale = DEFAULT_PARAMS['outfit.shoeColor'];

describe('colour of newly picked shoes', () => {
  it('starts shoes made on a last in brown leather', () => {
    for (const style of ['laced-boots', 'elastic-boots', 'button-boots', 'tall-boots', 'low-shoes'] as const) {
      expect(shoeColorFor('sneakers', style, pale, false)).toBe(SHOE_LEATHER);
      expect(shoeColorFor('barefoot', style, pale.toUpperCase(), false)).toBe(SHOE_LEATHER);
    }
  });

  it('keeps a chosen colour, and pale shoes that are already worn', () => {
    expect(shoeColorFor('boots', 'laced-boots', '#3b291e', false)).toBeNull();
    expect(shoeColorFor('laced-boots', 'tall-boots', pale, false)).toBeNull();
    expect(shoeColorFor('sneakers', 'boots', pale, false)).toBeNull();
  });

  it('gives the older footwear its pale colour back, unless brown was chosen', () => {
    expect(shoeColorFor('laced-boots', 'sneakers', SHOE_LEATHER, true)).toBe(pale);
    expect(shoeColorFor('laced-boots', 'sneakers', SHOE_LEATHER, false)).toBeNull();
    expect(shoeColorFor('laced-boots', 'sneakers', '#112233', true)).toBeNull();
  });
});
