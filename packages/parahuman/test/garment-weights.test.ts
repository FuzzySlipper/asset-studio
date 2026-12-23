import { expect, it } from 'vitest';
import { buildBodySurfaceIndex, transferGarmentWeights } from '../src/kernel/garments';
import { packTwoPanelsV2 } from '../src/kernel/pattern-garments';

it('uses the arm under a loose sleeve even when the ribs are nearer', () => {
  const P = new Float32Array([0,0,0, 0,1,0, 0,0,1, 0.1,0,0, 0.1,1,0, 0.1,0,1]);
  const T = new Uint32Array([0, 1, 2, 3, 4, 5]);
  const arm = buildBodySurfaceIndex(P, T.slice(3));
  const body = { P, T, k: 1, idx: new Uint16Array([5,5,5,8,8,8]), w: new Float32Array(6).fill(1) };
  const points = new Float32Array([0.01,0.5,0.1, 0.03,0.4,0.2]);
  const binding = transferGarmentWeights(body, points, undefined, { surfaceForVertex: i => i === 1 ? arm : undefined });
  expect(binding.idx[0]).toBe(5);
  expect(binding.idx[4]).toBe(8);
  expect(binding.w[4]).toBeCloseTo(1);
});

it('keeps sewing membership on both copies of the armhole when UVs split', () => {
  const p = new Float32Array([0,0,0, 0.2,0,0, 0.2,0.3,0, 0.5,0.1,0]);
  const uv = new Float64Array([0,0, 0.2,0, 0.2,0.3, 0.5,0.1]);
  const packed = packTwoPanelsV2(p, new Uint32Array([0,1,2, 1,3,2]), uv, new Int8Array(4).fill(1), {
    sleeveStart: 0.21, sleeveSide: new Int8Array([0, 1, 0, 1]),
  });
  expect(packed.P.length).toBe(6 * 3);
  for (const [k, v] of packed.T.entries()) expect(packed.sleeveSide![v]).toBe([0,1,0,1,1,0][k]);
});
