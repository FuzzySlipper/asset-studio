import fs from 'node:fs';
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { createHuman, presetParams } from '@asset-studio/parahuman';
import { initMpfbPacksFromDir } from '../../parahuman/src/node.js';
import { createParahumanControlRig } from '../src/parahuman.js';
import {
  aimAnglesOf,
  buildFpsStarterTemplate,
  cameraBearingToModelPoint,
  compileMotion,
  defaultFpsCameraConfig,
  defaultWeaponAimFrame,
  edgeTurnDeg,
  evaluatedAimDirection,
  evaluateWeaponIkAt,
  isWeaponIkLayer,
  linkedWeaponKeys,
  offsetWeaponKeys,
  patchWeaponKeys,
  projectPointToFpsCamera,
  putWeaponKey,
  removeWeaponKey,
  retimeWeaponKey,
  sampleWeaponLayer,
  screenDragToBearing,
  solveEdgeLeadingWeaponQuat,
  turnEdgeDir,
  weaponAimDirection,
  weaponKeyIndexAt,
  weaponScreenPath,
  type ControlRig,
  type EvaluatedWeaponIkTarget,
  type FpsStarterTemplateId,
  type MotionSpec,
  type WeaponIkLayer,
} from '../src/authoring/index.js';
import { Vector3 } from 'three';

const PACKS = path.resolve(process.cwd(), 'packages/parahuman-data/packs');
const hasPacks = fs.existsSync(path.join(PACKS, 'mesh.aspack'));
let rig: ControlRig;

beforeAll(async () => {
  if (!hasPacks) return;
  await initMpfbPacksFromDir(PACKS);
  rig = createParahumanControlRig(createHuman({ params: presetParams('average'), surfaceMode: 'stick', quality: 'low' }));
});

const layer = (over: Partial<WeaponIkLayer> = {}): WeaponIkLayer => ({
  weaponIk: 'R',
  mode: 'set',
  keys: [
    { t: 0, pos: [37, -29, 0.4], aim: [-6, 62], edgeDir: [-0.8, 0, 0.6] },
    { t: 0.1, pos: [34, -11, 0.46], aim: [70, 36], edgeDir: [-0.6, 0.4, 0.7], ease: 'linear' },
    { t: 0.5, pos: [37, -29, 0.4], aim: [-6, 62], edgeDir: [-0.8, 0, 0.6] },
  ],
  ...over,
});

describe('weapon key edits', () => {
  it('leaves the layer it was given alone', () => {
    const l = layer();
    const before = JSON.stringify(l);
    putWeaponKey(l, { t: 0.3, pos: [0, 0, 0.4] });
    removeWeaponKey(l, 1);
    retimeWeaponKey(l, 1, 0.2, 0.5);
    patchWeaponKeys(l, [0], { aim: undefined });
    offsetWeaponKeys(l, [0, 1, 2], { pos: [1, 1, 0.1], aim: [1, 1], rollDeg: 3, edgeTurnDeg: 5 });
    expect(JSON.stringify(l)).toBe(before);
  });

  it('puts keys in time order and replaces the one already there', () => {
    const put = putWeaponKey(layer(), { t: 0.3, pos: [1, 2, 0.3] });
    expect(put.index).toBe(2);
    expect(put.layer.keys.map((k) => k.t)).toEqual([0, 0.1, 0.3, 0.5]);
    const over = putWeaponKey(layer(), { t: 0.102, pos: [1, 2, 0.3] });
    expect(over.index).toBe(1);
    expect(over.layer.keys[1]).toEqual({ t: 0.1, pos: [1, 2, 0.3] });
    expect(weaponKeyIndexAt(layer(), 0.3)).toBe(-1);
  });

  it('keeps the last key, and stops a moved key short of its neighbours and the ends', () => {
    const one = layer({ keys: [{ t: 0, pos: [0, 0, 0.4] }] });
    expect(removeWeaponKey(one, 0)).toBe(one);
    expect(removeWeaponKey(layer(), 1).keys.map((k) => k.t)).toEqual([0, 0.5]);
    expect(retimeWeaponKey(layer(), 1, 9, 0.6).keys[1].t).toBeCloseTo(0.495);
    expect(retimeWeaponKey(layer(), 1, -9, 0.6).keys[1].t).toBeCloseTo(0.005);
    expect(retimeWeaponKey(layer(), 2, 9, 0.6).keys[2].t).toBe(0.6);
    expect(retimeWeaponKey(layer(), 1, Number.NaN, 0.6).keys[1].t).toBe(0.1);
  });

  it('takes a field off when it is patched to undefined', () => {
    const next = patchWeaponKeys(layer(), [1], { ease: undefined, lockOffHand: true });
    expect('ease' in next.keys[1]).toBe(false);
    expect(next.keys[1].lockOffHand).toBe(true);
    expect(next.keys[0].lockOffHand).toBeUndefined();
  });

  it('links the ends of a seamless loop, and only those', () => {
    expect(linkedWeaponKeys(layer(), 0, true, 0.5)).toEqual([0, 2]);
    expect(linkedWeaponKeys(layer(), 2, true, 0.5)).toEqual([0, 2]);
    expect(linkedWeaponKeys(layer(), 1, true, 0.5)).toEqual([1]);
    expect(linkedWeaponKeys(layer(), 0, false, 0.5)).toEqual([0]);
    expect(linkedWeaponKeys(layer(), 0, true, 0.8)).toEqual([0]);
    expect(linkedWeaponKeys(patchWeaponKeys(layer(), [2], { rollDeg: 5 }), 0, true, 0.5)).toEqual([0]);
  });

  it('shifts several keys at once, keeps a three-number aim and skips crosshair keys', () => {
    const l = layer({
      keys: [
        { t: 0, pos: [10, -10, 0.4], aim: [1, 2, 30] },
        { t: 0.2, pos: [20, -20, 0.11], aim: 'crosshair', rollDeg: 4 },
      ],
    });
    const next = offsetWeaponKeys(l, [0, 1], { pos: [2, -3, -0.05], aim: [5, 5], rollDeg: 10 });
    expect(next.keys[0]).toEqual({ t: 0, pos: [12, -13, 0.35], aim: [6, 7, 40] });
    expect(next.keys[1]).toEqual({ t: 0.2, pos: [22, -23, 0.1], aim: 'crosshair', rollDeg: 14 });
  });

  it('starts a field a key lacks from the pose showing there, or from nothing on an add layer', () => {
    const shown = { side: 'R', pos: [15, -12, 0.42], aimMode: 'angles', aimAngles: [3, -13], rollDeg: 6 } as EvaluatedWeaponIkTarget;
    const bare = { keys: [{ t: 0 }] };
    const offset = { pos: [1, 1, 0.01] as [number, number, number], aim: [1, 1] as [number, number], rollDeg: 1 };
    expect(offsetWeaponKeys(layer(bare), [0], offset, () => shown).keys[0]).toEqual({ t: 0, pos: [16, -11, 0.43], aim: [4, -12], rollDeg: 7 });
    expect(offsetWeaponKeys(layer({ ...bare, mode: 'add' }), [0], offset, () => shown).keys[0]).toEqual({
      t: 0,
      pos: [1, 1, 0.01],
      aim: [1, 1],
      rollDeg: 1,
    });
  });
});

describe('weapon key directions', () => {
  it('turns the edge the same way as roll does in the solver', () => {
    const frame = defaultWeaponAimFrame('sword');
    const toModel = ([r, u, f]: [number, number, number]) => new Vector3(-r, u, f);
    for (const aim of [[0, 0], [-6, 62], [70, 36], [-40, -20]] as [number, number][]) {
      const dir = weaponAimDirection(aim);
      const edge: [number, number, number] = [-0.6, 0.4, 0.7];
      const rolled = solveEdgeLeadingWeaponQuat(undefined, frame, toModel(dir), toModel(edge), { leadWith: 'cuttingEdge', rollDeg: 25 });
      const turned = solveEdgeLeadingWeaponQuat(undefined, frame, toModel(dir), toModel(turnEdgeDir(edge, dir, 25)), { leadWith: 'cuttingEdge' });
      expect(rolled.angleTo(turned)).toBeLessThan(1e-3);
      const change = edgeTurnDeg(turnEdgeDir(edge, dir, 25), dir) - edgeTurnDeg(edge, dir);
      expect(((change % 360) + 360) % 360).toBeCloseTo(25, 0);
    }
    expect(edgeTurnDeg([0, 1, 0], [0, 0, 1])).toBe(0);
    expect(edgeTurnDeg([-1, 0, 0], [0, 0, 1])).toBe(90);
  });

  it('works out the angles of a crosshair aim', () => {
    const [yaw, pitch] = aimAnglesOf(evaluatedAimDirection({ pos: [30, -20, 0.5], aimMode: 'crosshair', aimAngles: [0, 0] }));
    expect(yaw).toBeLessThan(0);
    expect(yaw).toBeGreaterThan(-1);
    expect(pitch).toBeGreaterThan(0);
    expect(pitch).toBeLessThan(1);
  });

  it('drags by exactly the distance the pointer moved on screen', () => {
    const cam = defaultFpsCameraConfig();
    const eye = new Vector3();
    const pos: [number, number, number] = [30, -25, 0.45];
    const on = (p: [number, number, number]) => projectPointToFpsCamera(cameraBearingToModelPoint(eye, ...p, cam), eye, cam);
    const [r, u] = screenDragToBearing(pos, -0.3, 0.2, cam);
    const a = on(pos);
    const b = on([pos[0] + r, pos[1] + u, pos[2]]);
    expect(b.ndcX - a.ndcX).toBeCloseTo(-0.3, 5);
    expect(b.ndcY - a.ndcY).toBeCloseTo(0.2, 5);
  });
});

const TEMPLATES: FpsStarterTemplateId[] = ['fps_melee_slash', 'fps_rifle_reload', 'fps_shotgun_fire', 'fps_pistol_idle', 'fps_throw'];

describe.skipIf(!hasPacks)('weapon keys on a rig', () => {
  const evalAt = (spec: MotionSpec, t: number) => {
    const c = compileMotion(spec, rig);
    expect(c.errors).toEqual([]);
    return evaluateWeaponIkAt(c, t).R!;
  };

  it.each(TEMPLATES)('adding a key to %s does not change the pose at its time', (id) => {
    const spec = buildFpsStarterTemplate(id, { inlineAnchor: true });
    const at = spec.layers.findIndex(isWeaponIkLayer);
    for (const curve of ['eased', 'flow'] as const) {
      const base = { ...(spec.layers[at] as WeaponIkLayer), curve };
      const withLayer = (l: WeaponIkLayer): MotionSpec => ({ ...spec, layers: spec.layers.map((x, i) => (i === at ? l : x)) });
      for (const f of [0.13, 0.37, 0.71]) {
        const t = Math.round(f * spec.duration * 1000) / 1000;
        if (weaponKeyIndexAt(base, t) >= 0) continue;
        const key = sampleWeaponLayer(base, t, rig, spec);
        const { layer: next } = putWeaponKey(base, key);
        const a = evalAt(withLayer(base), t);
        const b = evalAt(withLayer(next), t);
        a.pos.forEach((v, i) => expect(b.pos[i]).toBeCloseTo(v, 2));
        a.aimAngles.forEach((v, i) => expect(b.aimAngles[i]).toBeCloseTo(v, 1));
        expect(b.rollDeg).toBeCloseTo(a.rollDeg, 2);
        expect(b.lockOffHand).toBe(a.lockOffHand);
        expect(b.leadWith).toBe(a.leadWith);
        for (const [k, v] of Object.entries(a.partPhases ?? {})) expect(b.partPhases![k]).toBeCloseTo(v, 2);
        if (a.edgeDir) a.edgeDir.forEach((v, i) => expect(b.edgeDir![i]).toBeCloseTo(v, 2));
      }
    }
  });

  it('carries the fields a project keeps on its keys onto a new one', () => {
    const own = (forearm: number[], note: string) => ({ forearm, note }) as object;
    const l = layer({
      ease: 'linear',
      keys: [
        { t: 0, pos: [0, 0, 0.4], ...own([1, 0, 0], 'a'), ...({ idle: true } as object) },
        { t: 0.4, pos: [10, 0, 0.4], speed: 2, ...own([0, 1, 0], 'b') },
      ],
    });
    const clip = { ...buildFpsStarterTemplate('fps_melee_slash'), duration: 0.5 };
    const at = (t: number) => sampleWeaponLayer(l, t, rig, clip);
    expect(at(0.1)).toEqual({ t: 0.1, pos: [2.5, 0, 0.4], forearm: [0.75, 0.25, 0], note: 'a' });
    expect(at(0.45)).toEqual({ t: 0.45, pos: [10, 0, 0.4], forearm: [0, 1, 0], note: 'b' });
  });

  it('draws the path through the keys on screen', () => {
    const spec = buildFpsStarterTemplate('fps_melee_slash', { inlineAnchor: true });
    const pts = weaponScreenPath(compileMotion(spec, rig), 'R', [0, 0.1, 0.3], defaultFpsCameraConfig(), 0.6);
    expect(pts).toHaveLength(3);
    // The ready pose holds low on the right, blade up.
    expect(pts[0].grip![0]).toBeGreaterThan(0);
    expect(pts[0].grip![1]).toBeLessThan(0);
    expect(pts[0].tip![1]).toBeGreaterThan(pts[0].grip![1]);
  });
});
