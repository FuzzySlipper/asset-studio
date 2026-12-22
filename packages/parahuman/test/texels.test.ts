import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { bakePaint, islandMask } from '../src/texels/bake';
import {
  fitTexels, LOG_SCALE, LOG_ZERO, paintedStep, SECONDARY_LIMIT, texelGrid,
  type TexelGrid, type TexelPixels,
} from '../src/texels/fit';
import { probeMaterial, thirdPersonViews } from '../src/texels/project';
import { withPaint } from '../src/texels';
import { enable8WeightSkinning } from '../src/kernel/builder';

const grid: TexelGrid = { width: 96, height: 48, step: 1, columns: 2, rows: 1 };
function hit(x: number, pitch: number, id = 1) {
  return [x, 0, Math.round(LOG_ZERO + LOG_SCALE * Math.log2(pitch)), id];
}

describe('projected paint', () => {
  it('calibrates third person to a standing height, independent of body size and editor camera', () => {
    const root = new THREE.Group();
    root.position.set(7, 0, 3);
    for (const height of [1.5, 1.8, 2.05]) {
      const views = thirdPersonViews(root, height, 550);
      expect(views).toHaveLength(4);
      for (const cam of views) {
        cam.updateMatrixWorld();
        const foot = root.position.clone().project(cam);
        const head = root.position.clone().add(new THREE.Vector3(0, height, 0)).project(cam);
        expect(Math.abs((head.y - foot.y) * 360 - 550)).toBeLessThan(3);
      }
      expect(views[0].position.z).toBeGreaterThan(3);
      expect(views[1].position.x).toBeGreaterThan(7);
      expect(views[2].position.z).toBeLessThan(3);
      expect(views[3].position.x).toBeLessThan(7);
    }
  });

  it('uses the original painted grid for nearest-upscaled colour maps', () => {
    const pixels: TexelPixels = { width: 512, height: 512, data: new Uint8Array(512 * 512 * 4) };
    expect(paintedStep(pixels)).toBe(1);
    for (let y = 0; y < 512; y++) {
      for (let x = 0; x < 512; x++) pixels.data[4 * (512 * y + x)] = (x >> 1) ^ (y >> 1);
    }
    expect(texelGrid(pixels)).toMatchObject({ width: 256, height: 256, step: 2 });
    expect(texelGrid(pixels, 1).width).toBe(512);
    pixels.data[4] = 60;
    expect(paintedStep(pixels)).toBe(1);
  });

  it('fits different UV neighbourhoods on the same map and ignores background and occluders', () => {
    const view = new Uint8Array([...hit(0, 1), ...hit(1, 0.5), ...hit(0, 32, 0)]);
    const { plans: [plan], reports: [report] } = fitTexels([grid], [view], [], 3);
    expect([...plan.across]).toEqual([16, 8]);
    expect(report.samples).toBe(2);
    expect(report.sourceInRange).toBe(0);
    expect(report.fittedInRange).toBe(1);
    expect(report.fittedMedian).toBeCloseTo(3, 1);
  });

  it('bounds the final cell sizes after rounding even with extreme or repeated secondary views', () => {
    for (const n of [1, 2, 7, 16, 24, 34, 45, 48]) {
      const ref = new Uint8Array(hit(0, 3 * n / 48));
      const [base] = fitTexels([grid], [ref], [], 3).plans;
      for (const pitch of [0.01, 80]) {
        const zoom = new Uint8Array([...hit(0, pitch), ...hit(1, pitch)]);
        const [fit] = fitTexels([grid], [ref], Array(20).fill(zoom), 3).plans;
        const change = base.across[0] / fit.across[0];
        expect(Math.abs(change - 1)).toBeLessThanOrEqual(SECONDARY_LIMIT + 1e-9);
        if (n === 24) expect(change).not.toBe(1);
        expect(fit.across[1]).toEqual(0);
        expect(fit.gain[1]).toEqual(LOG_ZERO);
      }
    }
  });

  it('reports coarse paint without manufacturing detail or modifying protected maps', () => {
    const view = new Uint8Array([...hit(0, 16), ...hit(0, 0.5, 2)]);
    const { plans, reports } = fitTexels([grid, grid], [view], [], 3, new Set([1]));
    expect(reports[0].sourceLimited).toBe(1);
    expect(reports[0].fittedMedian).toBe(16);
    expect(reports[1].fittedMedian).toBe(0.5);
    expect(plans[1].across[0]).toBe(0);
  });

  it('keeps the original eight-weight shader in both measured and fitted renders', () => {
    const original = new THREE.MeshStandardMaterial({ map: new THREE.Texture() });
    enable8WeightSkinning(original);
    const replacements = new Map([[original.map!, new THREE.Texture()]]);
    const copy = withPaint(original, replacements);
    expect(copy.map).not.toBe(original.map);
    expect(withPaint(original, new Map())).toBe(original);
    const probe = probeMaterial(original, 0, grid, 3);
    for (const mat of [copy, probe.mat]) {
      const shader = { vertexShader: '#include <skinning_vertex>', fragmentShader: '', uniforms: {} };
      mat.onBeforeCompile(shader as Parameters<typeof mat.onBeforeCompile>[0], {} as THREE.WebGLRenderer);
      expect(shader.vertexShader).toContain('WEIGHTS_1');
    }
    expect(probe.mat.customProgramCacheKey()).not.toBe(original.customProgramCacheKey());
  });
});

describe('stable colour bake', () => {
  it('separates islands, keeps alpha, palette and padding and leaves the input untouched', () => {
    const map = new THREE.DataTexture(new Uint8Array(8 * 4), 8, 1);
    const g = new THREE.BufferGeometry();
    const rect = (a: number, b: number) => [a, 0, b, 0, a, 1, b, 0, b, 1, a, 1];
    g.setAttribute('uv', new THREE.Float32BufferAttribute([...rect(0, 3 / 8), ...rect(4 / 8, 1)], 2));
    const mask = islandMask(map, [{ geometry: g, start: 0, count: 12 }]);
    expect(mask[0]).toBe(mask[2]);
    expect(mask[3]).toBe(0);
    expect(mask[0]).not.toBe(mask[4]);
    const pixels = map.image;
    pixels.data.set([200,0,0,255, 19,0,0,15, 201,0,0,255, 9,9,9,255,
      0,0,191,255, 0,0,168,255, 0,0,199,255, 7,8,9,0]);
    const original = pixels.data.slice();
    const [plan] = fitTexels([texelGrid(pixels, 1)], [new Uint8Array(hit(0, .25))], [], 4).plans;
    const out = bakePaint(pixels, plan, mask);
    expect([...out]).toEqual([200,0,0,255, 200,0,0,15, 200,0,0,255, 9,9,9,255,
      0,0,191,255, 0,0,191,255, 0,0,191,255, 7,8,9,0]);
    expect(pixels.data).toEqual(original);
    expect(bakePaint(pixels, plan, mask)).toEqual(out);
  });

  it('uses the texture channel, UV transform and flip when locating paint', () => {
    const map = new THREE.DataTexture(new Uint8Array(64), 4, 4);
    map.channel = 1;
    map.offset.x = 0.5;
    map.flipY = true;
    const g = new THREE.BufferGeometry();
    g.setAttribute('uv1', new THREE.Float32BufferAttribute([0, 0, .5, 0, 0, .5], 2));
    const mask = islandMask(map, [{ geometry: g, start: 0, count: 3 }]);
    expect(mask[14]).toBeGreaterThan(0);
    expect(mask[0]).toEqual(0);
    expect(mask[2]).toEqual(0);
  });
});
