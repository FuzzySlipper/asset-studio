import { describe, expect, it } from 'vitest';
import { DEFAULT_FX_SPEC, normalizeFxSpec } from '../src/fx-editor.js';
import { DEFAULT_PREFAB_SPEC } from '../src/prefab-editor.js';

describe('@asset-studio/editors canonical FX & Prefab schemas', () => {
  it('uses canonical size_curve, color_curve, and lights[] in DEFAULT_FX_SPEC', () => {
    expect(DEFAULT_FX_SPEC.type).toBe('fx');
    expect(DEFAULT_FX_SPEC.particles?.[0]?.size_curve?.length).toBeGreaterThanOrEqual(2);
    expect(DEFAULT_FX_SPEC.particles?.[0]?.color_curve?.length).toBeGreaterThanOrEqual(2);
    expect(DEFAULT_FX_SPEC.lights?.length).toBe(1);
    expect(DEFAULT_FX_SPEC.light).toBeUndefined();
  });

  it('normalizes legacy size_start/color_start/light fields into canonical curves & lights[]', () => {
    const norm = normalizeFxSpec({
      id: 'legacy_spark',
      particles: [
        {
          mode: 'burst',
          blend: 'additive',
          burst: 16,
          size_start: 0.12,
          size_end: 0.02,
          color_start: '#ffaa44',
          color_end: '#aa2200',
        },
      ],
      light: { color: '#ffaa44', intensity: 2.0, range: 4.0 },
    });

    expect(norm.type).toBe('fx');
    expect(norm.particles?.[0]?.size_curve).toEqual([
      { age: 0, value: 0.12 },
      { age: 1, value: 0.02 },
    ]);
    expect(norm.particles?.[0]?.color_curve).toEqual([
      { age: 0, color: '#ffaa44ff' },
      { age: 1, color: '#aa220000' },
    ]);
    expect(norm.lights).toHaveLength(1);
    expect(norm.lights?.[0]?.color).toBe('#ffaa44');
    expect(norm.light).toBeUndefined();
  });

  it('provides valid stateful DEFAULT_PREFAB_SPEC', () => {
    expect(DEFAULT_PREFAB_SPEC.type).toBe('prefab');
    expect(DEFAULT_PREFAB_SPEC.default_state).toBe('lit');
    expect(DEFAULT_PREFAB_SPEC.states?.some((s) => s.id === DEFAULT_PREFAB_SPEC.default_state)).toBe(true);
  });
});
