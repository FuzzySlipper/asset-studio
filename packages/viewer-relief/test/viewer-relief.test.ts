import { describe, expect, it } from 'vitest';
import {
  buildSkirtedTileGeometry,
  computeChangeDrape,
  decodeDeltaInt16Relief,
  raymarchHeightfield,
  sampleHeightTriangle,
  selectReliefLodSegments,
} from '../src/index.js';

describe('@asset-studio/viewer-relief', () => {
  it('decodes row-wise delta-encoded int16 relief tiles and marks off-map samples NaN', () => {
    // 2x2 grid: row 0 = [100, +25] -> [100, 125]; row 1 = [-32768, 0] -> [NaN, NaN]
    const raw = new Int16Array([100, 25, -32768, 0]);
    const out = decodeDeltaInt16Relief(raw, 2);
    expect(out[0]).toBe(100);
    expect(out[1]).toBe(125);
    expect(Number.isNaN(out[2])).toBe(true);
    expect(Number.isNaN(out[3])).toBe(true);
  });

  it('computes sqrt-scaled blue/grey/orange change drape textures', () => {
    const cur = new Float32Array([100, 100, 100]);
    const prop = new Float32Array([100, 1600, -1400]); // unchanged, +1500 (saturated orange), -1500 (saturated blue)
    const rgba = computeChangeDrape(prop, cur, 1500);
    // unchanged -> neutral grey 70
    expect([rgba[0], rgba[1], rgba[2]]).toEqual([70, 70, 70]);
    // raised -> orange (235, 110, 60)
    expect([rgba[4], rgba[5], rgba[6]]).toEqual([235, 110, 60]);
    // lowered -> blue (70, 150, 240)
    expect([rgba[8], rgba[9], rgba[10]]).toEqual([70, 150, 240]);
  });

  it('selects distance-based LOD segment counts', () => {
    expect(selectReliefLodSegments(8)).toBe(512);
    expect(selectReliefLodSegments(20)).toBe(256);
    expect(selectReliefLodSegments(40)).toBe(128);
    expect(selectReliefLodSegments(80)).toBe(64);
  });

  it('samples triangles and ray-marches flat/sloped heightfields accurately', () => {
    // 2x2 flat plateau at 500m over 1000m world (1 km)
    const data = new Float32Array([500, 500, 500, 500]);
    expect(sampleHeightTriangle(data, 2, 2, 0.5, 0.5)).toBeCloseTo(500, 5);

    // Straight downward ray from y = 10 km at center (0, 0)
    const hit = raymarchHeightfield([0, 10, 0], [0, -1, 0], data, 2, 2, 1000, 0.001, 6, 0);
    expect(hit).not.toBeNull();
    expect(hit!.xM).toBeCloseTo(0, 1);
    expect(hit!.zM).toBeCloseTo(0, 1);
    expect(hit!.heightM).toBeCloseTo(500, 1);
  });

  it('builds skirted tile geometry with aSkirt attributes for all 4 seam edges', () => {
    const geo = buildSkirtedTileGeometry(16, 4, true);
    const pos = geo.getAttribute('position');
    const skirt = geo.getAttribute('aSkirt');
    // Surface = 5*5 = 25 verts; 4 edges * 5 verts * 2 (top/bottom) = 40 extra verts -> 65 total
    expect(pos.count).toBe(65);
    expect(skirt.count).toBe(65);
    let topCount = 0;
    let botCount = 0;
    for (let i = 0; i < skirt.count; i++) {
      if (skirt.getX(i) === 1) topCount++;
      if (skirt.getX(i) === 2) botCount++;
    }
    expect(topCount).toBe(20);
    expect(botCount).toBe(20);
    geo.dispose();
  });
});
