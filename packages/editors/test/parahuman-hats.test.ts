import { describe, expect, it } from 'vitest';
import { DEFAULT_PARAMS, HATS } from '@asset-studio/parahuman';
import { HAT_COLORS, hatColorFor } from '../src/parahuman-hats';

describe('hat colours', () => {
  it('starts each hat in its own colour and keeps one that was chosen', () => {
    expect(hatColorFor('wide-brim', DEFAULT_PARAMS['outfit.hatColor'])).toBe(HAT_COLORS['wide-brim']);
    expect(hatColorFor('top-hat', HAT_COLORS['wide-brim']!)).toBe(HAT_COLORS['top-hat']);
    expect(hatColorFor('top-hat', DEFAULT_PARAMS['outfit.hatColor'])).toBeNull();
    expect(hatColorFor('wide-brim', '#4c1f22')).toBeNull();
    for (const hat of ['bowler', 'slouch'] as const) expect(hatColorFor(hat, HAT_COLORS['wide-brim']!)).toBe(HAT_COLORS[hat]);
    expect(new Set(Object.values(HAT_COLORS)).size).toBe(HATS.length);
    expect(HATS.every((hat) => HAT_COLORS[hat])).toBe(true);
    expect(hatColorFor('none', HAT_COLORS['wide-brim']!)).toBeNull();
  });
});
