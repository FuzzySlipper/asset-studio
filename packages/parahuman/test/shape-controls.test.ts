import { beforeAll, describe, expect, it } from 'vitest';
import { createDefaultParams, createHuman, PARAMS, type HumanParams } from '../src/index.js';
import { evaluateMpfbMorph } from '../src/kernel/morph.js';
import { loadMpfbMesh } from '../src/kernel/pack-reader.js';
import { headScaleMask } from '../src/kernel/sculpt.js';
import { initMpfbPacksFromDir } from '../src/node.js';

const evaluate = (patch: Partial<HumanParams> = {}) =>
  evaluateMpfbMorph({ ...createDefaultParams(), ...patch });

/** Targets and sculpt layers the details step applied, as id -> weight. */
function details(patch: Partial<HumanParams> = {}): Map<string, number> {
  const step = evaluate(patch).editLine.steps.find((s) => s.stage === 'details');
  return new Map(step!.targetsApplied.map((t) => [t.id, t.weight]));
}

describe('parahuman body-shape sliders', () => {
  beforeAll(async () => {
    await initMpfbPacksFromDir();
  });

  it('moves the skin at both ends of every frame, body and head slider that shapes it', () => {
    const base = evaluate().skinPositions;
    const moved = (patch: Partial<HumanParams>): number => {
      const P = evaluate(patch).skinPositions;
      let max = 0;
      for (let i = 0; i < P.length; i += 3) {
        max = Math.max(max, Math.hypot(P[i] - base[i], P[i + 1] - base[i + 1], P[i + 2] - base[i + 2]));
      }
      return max;
    };
    const dead: string[] = [];
    for (const def of PARAMS) {
      if (def.kind !== 'range' || !/^(frame|body|head)\./.test(def.id)) continue;
      if (def.id === 'head.tusks') continue; // Adds teeth of its own and leaves the skin alone: checked below.
      const ends = def.default === def.min ? [def.max] : [def.min, def.max];
      for (const value of ends) {
        // A missing pack target or an unread slider shows up as no movement at all.
        if (moved({ [def.id]: value }) < 0.0005) dead.push(`${def.id}=${value}`);
      }
    }
    expect(dead).toEqual([]);
  });

  it('grows the lower tusks steadily from none to full', () => {
    const sizes = [0, 0.25, 0.5, 1].map((value) => {
      const human = createHuman({ params: { 'frame.basis': 'mpfb', 'head.tusks': value }, quality: 'low', textures: false });
      try {
        const geometry = human.meshes['head.tusks']?.geometry;
        if (!geometry) return 0;
        geometry.computeBoundingBox();
        return geometry.boundingBox!.max.y - geometry.boundingBox!.min.y;
      } finally {
        human.dispose();
      }
    });
    expect(sizes[0]).toBe(0);
    for (let i = 1; i < sizes.length; i++) expect(sizes[i]).toBeGreaterThan(sizes[i - 1]! + 0.002);
  }, 60_000);

  it('keeps the base mesh when every by-region slider is at its default', () => {
    const applied = [...details().keys()];
    expect(applied.sort()).toEqual(['torso.belly.incr', 'torso.glutes.incr']);
  });

  it('adds region muscle sliders on top of heroic musculature', () => {
    expect(details({ 'body.heroicMuscle': 1 }).get('torso.pectorals.incr')).toBeCloseTo(0.65, 4);
    expect(details({ 'body.heroicMuscle': 1, 'body.pectorals': 0.75 }).get('torso.pectorals.incr')).toBeCloseTo(1.15, 4);
    expect(details({ 'body.pectorals': 0 }).get('torso.pectorals.decr')).toBeCloseTo(1, 4);
    expect(details({ 'body.heroicMuscle': 1, 'body.hourglass': 1 }).get('torso.stomachTone.incr')).toBeCloseTo(0.9, 4);
  });

  it('leaves the face on the base mesh at default chin, nose tip and eye tilt', () => {
    const applied = [...details().keys()].filter((id) => /chin|noseTip|eyeTilt|shoulder-slope/.test(id));
    expect(applied).toEqual([]);
  });

  it('drives chin, nose tip and eye tilt across both directions of their targets', () => {
    expect(details({ 'head.chin': 0.8 }).get('head.chin.decr')).toBeCloseTo(1, 4);
    expect(details({ 'head.chin': 1.2 }).get('head.chin.incr')).toBeCloseTo(1, 4);
    expect(details({ 'head.noseTip': 0 }).get('head.noseTip.down')).toBeCloseTo(1, 4);
    expect(details({ 'head.noseTip': 1 }).get('head.noseTip.up')).toBeCloseTo(1, 4);
    expect(details({ 'head.eyeTilt': -10 }).get('head.eyeTilt.down')).toBeCloseTo(1, 4);
    expect(details({ 'head.eyeTilt': 5 }).get('head.eyeTilt.up')).toBeCloseTo(0.5, 4);
    expect(details({ 'head.eyeTilt': 10 }).get('head.eyeTilt.up')).toBeCloseTo(1, 4);
  });

  it('raises the shoulders when square and drops them when sloped, carrying the arms', () => {
    const square = evaluate({ 'body.shoulderSlope': 0 }).landmarks;
    const neutral = evaluate().landmarks;
    const sloped = evaluate({ 'body.shoulderSlope': 1 }).landmarks;
    for (const side of ['shoulderL', 'shoulderR', 'wristL', 'wristR'] as const) {
      expect(square[side][1] - neutral[side][1]).toBeGreaterThan(0.012);
      expect(neutral[side][1] - sloped[side][1]).toBeGreaterThan(0.012);
    }
    // The neck root and the ribcage stay where they were.
    expect(Math.abs(square.neck[1] - sloped.neck[1])).toBeLessThan(0.004);
    expect(Math.abs(square.chest[1] - sloped.chest[1])).toBeLessThan(0.002);
  });

  it('scales the head without a step where the neck joins the torso', () => {
    const mesh = loadMpfbMesh();
    const inHead = (i: number) => mesh.regions[i] === 1 || mesh.regions[i] === 2;
    const collar: Array<[number, number]> = [];
    const torso: Array<[number, number]> = [];
    for (let t = 0; t < mesh.skinTri.length; t += 3) {
      for (let e = 0; e < 3; e++) {
        const a = mesh.skinTri[t + e], b = mesh.skinTri[t + ((e + 1) % 3)];
        if (inHead(a) !== inHead(b)) collar.push([a, b]);
        else if (mesh.regions[a] === 0 && mesh.regions[b] === 0) torso.push([a, b]);
      }
    }
    expect(collar.length).toBeGreaterThan(20);

    const base = evaluate().skinPositions;
    const length = (P: Float32Array, a: number, b: number) =>
      Math.hypot(P[a * 3] - P[b * 3], P[a * 3 + 1] - P[b * 3 + 1], P[a * 3 + 2] - P[b * 3 + 2]);
    for (const headSize of [0.86, 1.14]) {
      const scaled = evaluate({ 'frame.headSize': headSize }).skinPositions;
      // Stature renormalisation rescales the whole body; the torso gives that factor.
      const body = length(scaled, ...torso[0]) / length(base, ...torso[0]);
      for (const [a, b] of collar) {
        expect(length(scaled, a, b) / length(base, a, b)).toBeCloseTo(body, 3);
      }
    }

    // The face is scaled in full; only the neck blends.
    const weight = headScaleMask();
    let full = 0, blended = 0;
    for (let i = 0; i < mesh.skinVerts; i++) {
      if (!inHead(i)) continue;
      if (weight[i] > 0.999) full++;
      else blended++;
    }
    expect(full).toBeGreaterThan(blended * 8);
  });
});
