import { describe, expect, it } from 'vitest';
import { BufferGeometry, Float32BufferAttribute, Mesh } from 'three';
import { createDefaultParams } from '@asset-studio/parahuman';
import { garmentTargets } from '../src/parahuman-garments';
import { applyGarmentUvLayout, cuffSpan, layOutGarment, panelInset } from '../src/parahuman-garment-uv';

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

  it('moves the lining of thick cloth with its garment, and back', () => {
    const { geometry } = tunic(), inside = new BufferGeometry(), own = new Float32BufferAttribute([0.8, 0.91, 0.1, 0.01], 2);
    inside.setAttribute('uv', own);
    inside.userData.under = Uint32Array.of(2, 0);
    const garment = new Mesh(geometry), lining = new Mesh(inside);
    garment.name = 'garment.tunic';
    const meshes = { 'garment.tunic': garment, 'garment.tunic.lining': lining };
    layOutGarment(meshes, garment, parka);
    const uv = geometry.getAttribute('uv'), moved = inside.getAttribute('uv');
    expect([moved.getX(0), moved.getY(0), moved.getX(1), moved.getY(1)]).toEqual([uv.getX(2), uv.getY(2), uv.getX(0), uv.getY(0)]);
    layOutGarment(meshes, garment);
    expect(inside.getAttribute('uv')).toBe(own);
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

it('keeps a wide v2 apron on the painted bib and leaves tie UVs untouched', () => {
  const geometry = new BufferGeometry();
  const raw = new Float32BufferAttribute([0.03, 0.04, 0.31, 0.48, 0.67, 0.1], 2);
  geometry.setAttribute('uv', raw);
  const apron = { garment: 'apron', uvLayout: 'v2' as const };
  applyGarmentUvLayout(geometry, apron);
  const fixed = geometry.getAttribute('uv');
  expect(fixed.getX(0)).toBeCloseTo(0.03);
  expect(fixed.getX(1)).toBeCloseTo(0.25);
  expect(fixed.getX(2)).toEqual(raw.getX(2));
  expect(fixed.getY(1)).toEqual(raw.getY(1));
  applyGarmentUvLayout(geometry, apron);
  expect(geometry.getAttribute('uv')).toBe(fixed);
  applyGarmentUvLayout(geometry);
  expect(geometry.getAttribute('uv')).toBe(raw);
});

it('bounds v2 panel padding only when all four edges have a consistent margin', () => {
  const strip = new Uint8ClampedArray(256 * 4 * 6);
  const fill = (from: number, to: number) => {
    for (let y = 0; y < 6; y++) for (let x = from; x < to; x++) {
      strip[(y * 256 + x) * 4] = x;
    }
  };
  expect(panelInset(strip, 256, 6)).toBe(0);
  fill(22, 106);
  expect(panelInset(strip, 256, 6)).toBe(0);
  fill(150, 234);
  expect(panelInset(strip, 256, 6)).toBeCloseTo(21 / 256);
  fill(0, 14);
  expect(panelInset(strip, 256, 6)).toBe(0);
});

it('aligns the hem of a short v2 shirt while keeping its sleeve islands fixed', () => {
  const geo = tunic().geometry;
  const raw = new Float32BufferAttribute([0.1, 0.3, 0.4, 0.56, 0.67, 0.85], 2);
  geo.setAttribute('uv', raw);
  applyGarmentUvLayout(geo, { garment: 'shirt', uvLayout: 'v2', uvBounds: {vMin: 0.2, vMax: 0.97} });
  expect(geo.getAttribute('uv').getY(0)).toBeCloseTo(0.2);
  expect(geo.getAttribute('uv').getY(1)).toBeCloseTo(0.56);
  expect(geo.getAttribute('uv').getY(2)).toEqual(raw.getY(2));
  applyGarmentUvLayout(geo);
  expect(geo.getAttribute('uv')).toBe(raw);
});

it('measures matching sleeve ends without using isolated marks or asymmetric padding', () => {
  const pixels = new Uint8ClampedArray(200 * 200 * 4);
  function columns(from: number, to: number) {
    for (let y = 120; y < 195; y++) for (let x = from; x < to; x++) {
      pixels[(y * 200 + x) * 4] = x;
    }
  }
  expect(cuffSpan(pixels, 200, 200)).toBe(0);
  columns(4, 66);
  expect(cuffSpan(pixels, 200, 200)).toBe(0);
  columns(104, 166);
  columns(84, 89); // blended padding at the midpoint of an actual jacket atlas
  expect(cuffSpan(pixels, 200, 200)).toBeCloseTo(0.305);
});

it('fits both coat sleeve rows to the painted vertical range without moving their centers', () => {
  const geo = tunic().geometry;
  const uv = new Float32BufferAttribute([0.03, 0.05, 0.46, 0.55, 0.23, 0.955, 0.19, 0.61, 0.6, 0.885], 2);
  geo.setAttribute('uv', uv);
  applyGarmentUvLayout(geo, { garment: 'coat', uvLayout: 'v2', uvBounds: { vMin: 0.05, vMax: 0.968 } });
  const mapped = geo.getAttribute('uv');
  expect(mapped.getY(2)).toBeCloseTo(0.968);
  expect(mapped.getY(3)).toBeCloseTo(0.597);
  expect(mapped.getY(4)).toBeCloseTo(0.885);
  expect(mapped.getX(2)).toEqual(uv.getX(2));
  applyGarmentUvLayout(geo);
  expect(geo.getAttribute('uv')).toBe(uv);
});
