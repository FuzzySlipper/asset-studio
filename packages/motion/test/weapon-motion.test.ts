import { beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { Bone, Skeleton, Vector3 } from 'three';
import { createHuman, presetParams, type HumanModel } from '@asset-studio/parahuman';
import { initMpfbPacksFromDir } from '../../parahuman/src/node.js';
import { createParahumanControlRig, fitParahumanRestToSkeleton } from '../src/parahuman.js';
import {
  buildFpsStarterTemplate,
  compileMotion,
  evaluateMotionAt,
  evaluateWeaponIkAt,
  MOTION_SPEC_SCHEMA,
  runMotion,
  solveWeaponInCameraSpace,
  type ControlRig,
  type MotionSpec,
  type WeaponIkKey,
  type WeaponIkLayer,
} from '../src/authoring/index.js';

const PACKS = path.resolve(process.cwd(), 'packages/parahuman-data/packs');
const hasPacks = fs.existsSync(path.join(PACKS, 'mesh.aspack'));
const ARM = ['shrug', 'shoulder.reach', 'arm.raise', 'arm.direction', 'arm.twist', 'elbow.bend', 'forearm.turn', 'wrist.bend', 'wrist.tilt'];

let human: HumanModel;
let rig: ControlRig;

beforeAll(async () => {
  if (!hasPacks) return;
  await initMpfbPacksFromDir(PACKS);
  human = createHuman({ params: presetParams('average'), surfaceMode: 'stick', quality: 'low' });
  rig = createParahumanControlRig(human);
});

const SWING: WeaponIkKey[] = [
  { t: 0, pos: [20, -20, 0.4], aim: [10, 40] },
  { t: 0.2, pos: [30, -8, 0.36], aim: [25, 60] },
  { t: 0.3, pos: [8, -14, 0.42], aim: [-5, 25], speed: 1.6 },
  { t: 0.42, pos: [-6, -24, 0.4], aim: [-20, 0] },
  { t: 0.7, pos: [20, -20, 0.4], aim: [10, 40] },
];

function swing(layer: Partial<WeaponIkLayer> = {}, spec: Partial<MotionSpec> = {}): MotionSpec {
  return {
    schema: MOTION_SPEC_SCHEMA,
    rig: 'parahuman-mpfb-123-v1',
    id: 'swing',
    name: 'Swing',
    fps: 60,
    duration: 0.7,
    stance: 'relaxed',
    layers: [{ weaponIk: 'R', mode: 'set', curve: 'flow', keys: SWING, ...layer }],
    ...spec,
  } as MotionSpec;
}

const at = (spec: MotionSpec) => {
  const compiled = compileMotion(spec, rig);
  expect(compiled.errors).toEqual([]);
  return (t: number) => evaluateWeaponIkAt(compiled, t).R!;
};

describe.skipIf(!hasPacks)('weaponIk flow curves', () => {
  it('passes through every key', () => {
    const f = at(swing());
    for (const k of SWING) {
      f(k.t).pos.forEach((v, i) => expect(v).toBeCloseTo(k.pos![i], 4));
      f(k.t).aimAngles.forEach((v, i) => expect(v).toBeCloseTo((k.aim as number[])[i], 3));
    }
  });

  it('keeps velocity continuous through the strike, where eased segments jump', () => {
    const jump = (spec: MotionSpec) => {
      const f = at(spec);
      const h = 1e-4;
      const vel = (a: number, b: number) => f(b).pos.map((v, i) => (v - f(a).pos[i]) / (b - a));
      const before = vel(0.3 - h, 0.3);
      const after = vel(0.3, 0.3 + h);
      return Math.hypot(...before.map((v, i) => v - after[i])) / Math.max(Math.hypot(...before), Math.hypot(...after));
    };
    expect(jump(swing())).toBeLessThan(0.02);
    const eased = SWING.map((k, i) => ({ ...k, speed: undefined, ease: i === 1 ? ('whipIn' as const) : ('linear' as const) }));
    expect(jump(swing({ curve: 'eased', keys: eased }))).toBeGreaterThan(0.3);
  });

  it('carries more speed through a key with a higher `speed` and stops on `speed: 0`', () => {
    const speedAt = (speed: number) => {
      const f = at(swing({ keys: SWING.map((k) => (k.t === 0.3 ? { ...k, speed } : k)) }));
      return Math.hypot(...f(0.301).pos.map((v, i) => v - f(0.299).pos[i])) / 0.002;
    };
    expect(speedAt(2)).toBeGreaterThan(speedAt(1) * 1.3);
    expect(speedAt(0)).toBeLessThan(speedAt(1) * 0.1);
  });

  it('freezes for `hitPause` and still reaches the next key on time', () => {
    const f = at(swing({ keys: SWING.map((k) => (k.t === 0.3 ? { ...k, hitPause: 0.05 } : k)) }));
    expect(f(0.34).pos).toEqual(f(0.3).pos);
    expect(f(0.36).pos).not.toEqual(f(0.3).pos);
    f(0.42).pos.forEach((v, i) => expect(v).toBeCloseTo([-6, -24, 0.4][i], 4));
  });

  it('stays the opt-in: layers without `curve` keep their eases, and misplaced fields warn', () => {
    const plain = { ...swing(), layers: [{ weaponIk: 'R', keys: [{ t: 0, pos: [0, 0, 0.4] }, { t: 0.7, pos: [10, 0, 0.4], speed: 2 }], ease: 'linear' }] };
    const compiled = compileMotion(plain as MotionSpec, rig);
    expect(evaluateWeaponIkAt(compiled, 0.35).R!.pos[0]).toBeCloseTo(5, 5);
    expect(compiled.warnings.join()).toMatch(/speed: only used on a "flow" curve/);
    expect(compileMotion(swing({ ease: 'out' }), rig).warnings.join()).toMatch(/ease: ignored on a "flow" curve/);
    expect(compileMotion(swing({ curve: 'wavy' as never }), rig).errors.join()).toMatch(/curve/);
  });
});

describe.skipIf(!hasPacks)('arm solver continuity', () => {
  it('bakes a held weapon as exactly one pose', () => {
    const held = swing({ keys: [SWING[0], { ...SWING[0], t: 0.7 }] });
    const { frames, report } = runMotion(held, rig, { diagnostics: false });
    expect(report.weaponIk!.maxPosErrorMm).toBeLessThan(5);
    for (const f of frames!) for (const k of ARM) expect(f.values[`R.${k}`]).toBe(frames![0].values[`R.${k}`]);
  });

  it('gives neighbouring frames neighbouring poses', () => {
    const { frames } = runMotion(swing(), rig, { diagnostics: false });
    for (let i = 1; i < frames!.length; i++) {
      const dt = frames![i].t - frames![i - 1].t;
      for (const k of ['arm.raise', 'arm.direction', 'elbow.bend']) {
        const rate = Math.abs(frames![i].values[`R.${k}`] - frames![i - 1].values[`R.${k}`]) / dt;
        expect(rate, `${k} at ${frames![i].t}`).toBeLessThan(1500);
      }
    }
  });

  it('reaches the same accuracy from a neighbouring pose as from scratch', () => {
    const compiled = compileMotion(swing(), rig);
    const solve = (t: number, warmStart?: Record<string, number>) =>
      solveWeaponInCameraSpace(rig, evaluateWeaponIkAt(compiled, t).R!, evaluateMotionAt(compiled, t), { warmStart });
    const near = solve(0.1);
    const warm = solve(0.12, near.controls);
    const cold = solve(0.12);
    expect(warm.posErrorMm).toBeLessThan(cold.posErrorMm + 1);
    expect(warm.rotErrorDeg).toBeLessThan(cold.rotErrorDeg + 0.5);
  });

  it('keeps the clavicle at rest when bridging to another rig', () => {
    const compiled = compileMotion(swing(), rig);
    const res = solveWeaponInCameraSpace(rig, evaluateWeaponIkAt(compiled, 0.2).R!, evaluateMotionAt(compiled, 0.2), {
      rigBridge: { handRestQuat: {}, shoulderRestPos: {}, armLengthM: {} },
    });
    expect(res.controls['R.shrug']).toBe(0);
    expect(res.controls['R.shoulder.reach']).toBe(0);
  });

  it('ships the melee template on a flow curve at 60 fps', () => {
    const spec = buildFpsStarterTemplate('fps_melee_slash');
    expect(spec.fps).toBe(60);
    const compiled = compileMotion(spec, rig);
    expect(compiled.weaponIkChannels[0].curve).toBe('flow');
    expect(compiled.warnings.join()).not.toMatch(/ease/);
  });
});

describe.skipIf(!hasPacks)('solving on another character’s proportions', () => {
  const cloneScaled = (armScale: number, turnHand = 0): Skeleton => {
    rig.reset();
    const map = new Map<Bone, Bone>();
    const src = human.skeleton.skeleton.bones;
    for (const b of src) {
      const c = new Bone();
      c.name = b.name;
      c.position.copy(b.position);
      c.quaternion.copy(b.quaternion);
      if (/^(lowerarm|hand)_[lr]$/.test(b.name)) c.position.multiplyScalar(armScale);
      if (b.name === 'hand_r') c.rotateX(turnHand);
      map.set(b, c);
    }
    for (const b of src) map.get(b.parent as Bone)?.add(map.get(b)!);
    return new Skeleton(src.map((b) => map.get(b)!));
  };

  it('moves every joint onto the target skeleton, whatever the bone order', () => {
    const target = cloneScaled(1.2);
    const rest = fitParahumanRestToSkeleton(human, target)!;
    const fitted = createParahumanControlRig(human, { restTransforms: rest });
    fitted.reset();
    for (const name of ['clavicle_l', 'upperarm_r', 'lowerarm_r', 'hand_r', 'hand_l', 'head']) {
      const want = target.bones.find((b) => b.name === name)!.getWorldPosition(new Vector3());
      expect(fitted.restBonePosition(name).distanceTo(want), name).toBeLessThan(1e-4);
    }
    rig.reset();
  });

  it('refuses a skeleton whose joints are oriented differently', () => {
    expect(fitParahumanRestToSkeleton(human, cloneScaled(1, 0.5))).toBeNull();
  });
});
