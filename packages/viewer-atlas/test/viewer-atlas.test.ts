import { describe, expect, it } from 'vitest';
import {
  AtlasTileCache,
  compositeCategoricalMask,
  decodeAtlasCamera,
  decodeRleInt16,
  decodeRleUint8,
  encodeAtlasCamera,
  packRgba32,
  screenToWorld,
  tryPlaceLabelBox,
  worldToScreen,
  zoomAroundCursor,
} from '../src/index.js';

describe('@asset-studio/viewer-atlas', () => {
  it('keeps the world point under cursor anchored across cursor-anchored wheel zoom', () => {
    const cam = { cx: 500, cy: 250, zoom: 1.5 };
    const sx = 640;
    const sy = 180;
    const [wxBefore, wyBefore] = screenToWorld(sx, sy, cam, 1000, 600);
    const zoomed = zoomAroundCursor(cam, sx, sy, 1.25, 1000, 600, 0.1, 20);
    const [sxAfter, syAfter] = worldToScreen(wxBefore, wyBefore, zoomed, 1000, 600);
    expect(sxAfter).toBeCloseTo(sx, 6);
    expect(syAfter).toBeCloseTo(sy, 6);
  });

  it('round-trips URL camera state cleanly', () => {
    const encoded = encodeAtlasCamera({ cx: -12450.25, cy: 8420.5, zoom: 0.025 });
    expect(decodeAtlasCamera(encoded)).toEqual({ cx: -12450.25, cy: 8420.5, zoom: 0.025 });
    expect(decodeAtlasCamera('bad')).toBeNull();
  });

  it('decodes RLE political/climate masks and composites 1px 4-neighbor borders', () => {
    const politic = decodeRleInt16([-1, 2, 1, 2, 1, 2, 2, 2], 8);
    expect(Array.from(politic)).toEqual([-1, -1, 1, 1, 1, 1, 2, 2]);
    const climate = decodeRleUint8([224, 3, 226, 2], 5);
    expect(Array.from(climate)).toEqual([224, 224, 224, 226, 226]);

    const border = packRgba32(255, 255, 255, 255);
    const fill1 = packRgba32(10, 20, 30, 255);
    const fill2 = packRgba32(40, 50, 60, 255);
    const img = compositeCategoricalMask(
      politic,
      4,
      2,
      (v) => (v === 1 ? fill1 : v === 2 ? fill2 : 0),
      (v) => (v > 0 ? border : 0),
    );
    expect(img[2]).toBe(border); // region 1 touches -1 on left
    expect(img[6]).toBe(border); // region 2 touches 1 on left/top
  });

  it('deduplicates tile requests and evicts farthest/oldest tiles cleanly', async () => {
    const cache = new AtlasTileCache<string>({ maxEntries: 2, maxConcurrent: 4 });
    let loads = 0;
    const load = (id: string) => async () => {
      loads += 1;
      return `tile:${id}`;
    };
    cache.request('a', 0, 0, load('a'), 0, 0);
    cache.request('a', 0, 0, load('a'), 0, 0); // deduped
    cache.request('b', 10, 0, load('b'), 0, 0);
    cache.request('far', 1000, 1000, load('far'), 0, 0);
    await new Promise((r) => setTimeout(r, 10));
    expect(loads).toBe(3);
    expect(cache.size()).toBe(2);
    expect(cache.has('far')).toBe(false);
  });

  it('avoids overlapping pin labels via AABB placement', () => {
    const placed: Array<{ x0: number; y0: number; x1: number; y1: number }> = [];
    expect(tryPlaceLabelBox(placed, { x0: 10, y0: 10, x1: 60, y1: 24 })).toBe(true);
    expect(tryPlaceLabelBox(placed, { x0: 30, y0: 12, x1: 80, y1: 26 })).toBe(false);
    expect(tryPlaceLabelBox(placed, { x0: 70, y0: 10, x1: 120, y1: 24 })).toBe(true);
  });
});
