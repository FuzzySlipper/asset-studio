import { describe, expect, it } from 'vitest';
import { BufferGeometry, Float32BufferAttribute, Mesh } from 'three';
import { createDefaultParams } from '@asset-studio/parahuman';
import { garmentTargets } from '../src/parahuman-garments';
import { applyGarmentUvLayout } from '../src/parahuman-garment-uv';

const parka = { uvLayout: 'v1' as const, uvBounds: { vMin: 0.015, vMax: 0.3825 } };

function tunic() {
  const geometry = new BufferGeometry();
  const primary = new Float32BufferAttribute([0.1, 0.02, 0.4, 0.56, 0.8, 0.9], 2);
  // V range of the unsnapped MPFB2 hunter drape, with the cuff at mid-height.
  const legacy = new Float32BufferAttribute([0.015, 0.015, 0.4867, 0.15941276, 0.9867, 0.30382553], 2);
  geometry.setAttribute('uv', primary);
  geometry.setAttribute('uv_v1', legacy);
  return { geometry, primary, legacy };
}

describe('legacy garment paint alignment', () => {
  it('aligns the parka without a drape preset and preserves the raw cuff and panel coordinates', () => {
    const { geometry, legacy } = tunic();
    const original = legacy.array.slice();
    applyGarmentUvLayout(geometry, parka);
    const uv = geometry.getAttribute('uv');
    expect(uv.getY(0)).toBeCloseTo(0.015, 6);
    expect(uv.getY(1)).toBeCloseTo(0.19875, 6);
    expect(uv.getY(2)).toBeCloseTo(0.3825, 6);
    for (let i = 0; i < legacy.count; i++) expect(uv.getX(i)).toBe(legacy.getX(i));
    expect(legacy.array).toEqual(original);
    applyGarmentUvLayout(geometry, parka);
    expect(geometry.getAttribute('uv')).toBe(uv);
  });

  it('switches paints, restores v2 or untextured UVs and defaults unmarked paint to v1', () => {
    const { geometry, primary, legacy } = tunic();
    applyGarmentUvLayout(geometry, parka);
    const first = geometry.getAttribute('uv').array.slice();
    applyGarmentUvLayout(geometry, { uvBounds: { vMin: 0.02, vMax: 0.56 } });
    expect(geometry.getAttribute('uv').getY(1)).toBeCloseTo(0.29);
    applyGarmentUvLayout(geometry, { ...parka, uvLayout: 'v2' });
    expect(geometry.getAttribute('uv')).toBe(primary);
    applyGarmentUvLayout(geometry, {});
    expect(geometry.getAttribute('uv')).toBe(legacy);
    applyGarmentUvLayout(geometry, parka);
    expect(geometry.getAttribute('uv').array).toEqual(first);
    applyGarmentUvLayout(geometry);
    expect(geometry.getAttribute('uv')).toBe(primary);
  });

  it('uses the original single atlas for legacy-only garments, including after morph rebuilds', () => {
    for (const height of [0.7, 0.92, 0.988]) {
      const geometry = new BufferGeometry();
      const source = new Float32BufferAttribute([0, 0.012, 1, height], 2);
      geometry.setAttribute('uv', source);
      applyGarmentUvLayout(geometry, { uvBounds: { vMin: 0.012, vMax: 0.8227 } });
      expect(geometry.getAttribute('uv').getY(1)).toBeCloseTo(0.8227, 6);
      applyGarmentUvLayout(geometry);
      expect(geometry.getAttribute('uv')).toBe(source);
    }
  });

  it('leaves missing or collapsed ranges unscaled', () => {
    const { geometry, legacy } = tunic();
    applyGarmentUvLayout(geometry, { uvBounds: { vMin: 0.6, vMax: 0.6 } });
    expect(geometry.getAttribute('uv')).toBe(legacy);
    for (let i = 0; i < legacy.count; i++) legacy.setY(i, 0.2);
    applyGarmentUvLayout(geometry, parka);
    expect(geometry.getAttribute('uv')).toBe(legacy);
    const empty = new BufferGeometry();
    applyGarmentUvLayout(empty, parka);
    expect(empty.getAttribute('uv')).toBeUndefined();
  });
});

it('paints the active shirt and skirt without matching the robe substring in wardrobe attachments', () => {
  const params = createDefaultParams();
  params['outfit.top'] = 'shirt';
  params['outfit.bottom'] = 'long-skirt';
  const meshes = {
    'garment.shirt': new Mesh(),
    'garment.robe': new Mesh(),
    'garment.skirt': new Mesh(),
    'wardrobe.hair.braid': new Mesh(),
    'wardrobe.boots.R': new Mesh(),
  };
  expect(garmentTargets({ params, meshes }, 'top')).toEqual([meshes['garment.shirt']]);
  expect(garmentTargets({ params, meshes }, 'bottom')).toEqual([meshes['garment.skirt']]);
});
