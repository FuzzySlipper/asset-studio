import { describe, expect, it } from 'vitest';
import {
  Bone,
  BoxGeometry,
  Float32BufferAttribute,
  Group,
  Mesh,
  Skeleton,
  SkinnedMesh,
  Uint16BufferAttribute,
  Vector3,
} from 'three';
import { withFpsHeadCulled } from '../src/authoring/preview.js';
import {
  buildEdgeLeadingSwingKeys,
  buildFpsStarterPack,
  buildFpsStarterTemplate,
  defaultFpsCameraConfig,
  FPS_FRAMING_REFERENCES,
  fpsWeaponFamily,
  judgeFpsFraming,
  measureFpsFraming,
  type FpsFramingSnapshot,
  type MotionPoseSpec,
} from '../src/index.js';
import { resolveFpsEyePositionFromBase, restWorldPosition } from '../src/authoring/fps.js';

const frame = (over: Partial<FpsFramingSnapshot> = {}): FpsFramingSnapshot => ({
  weaponBox: [0.55, 0.45, 1, 1],
  weaponEdges: ['right', 'bottom'],
  coveragePct: { weapon: 15, handR: 0.5, handL: 0.5, arm: 1 },
  weaponSharePct: 88,
  weaponLeanDeg: 30,
  centreCovered: false,
  ...over,
});
const notesFor = (family: Parameters<typeof judgeFpsFraming>[1], over: Partial<FpsFramingSnapshot> = {}) =>
  judgeFpsFraming([frame(over)], family)!.notes.join('\n');

describe('first-person framing', () => {
  const camera = { ...defaultFpsCameraConfig(), fovDeg: 90, aspect: 1, nearM: 0.05 };
  // A weapon box one metre ahead of the eye, along the camera's own forward axis.
  const scene = () => {
    const root = new Group();
    const weapon = new Mesh(new BoxGeometry(0.5, 0.5, 0.02));
    weapon.position.set(0, 0, 1);
    root.add(weapon);
    return { root, weapon };
  };

  it('measures the weapon box from what is drawn', () => {
    const { root, weapon } = scene();
    const snap = measureFpsFraming(root, new Vector3(), camera, { weaponObject: weapon });
    snap.weaponBox!.forEach((n, i) => expect(n).toBeCloseTo([0.375, 0.375, 0.625, 0.625][i]!, 1));
    expect(snap.weaponSharePct).toBe(100);
    expect(snap.centreCovered).toBe(true);
    expect(snap.weaponEdges).toEqual([]);
  });

  it('gives hidden pixels to whatever is in front', () => {
    const { root, weapon } = scene();
    const forearm = new Bone();
    forearm.name = 'lowerarm_r';
    const sleeve = new Mesh(new BoxGeometry(0.5, 0.5, 0.02));
    sleeve.position.set(0, 0, 0.6);
    forearm.add(sleeve);
    root.add(forearm);
    const snap = measureFpsFraming(root, new Vector3(), camera, { weaponObject: weapon });
    expect(snap.weaponSharePct).toBe(0);
    expect(snap.coveragePct.arm).toBeGreaterThan(10);
  });

  it('accepts every shipped-game reference box for size', () => {
    for (const ref of FPS_FRAMING_REFERENCES) {
      if (ref.id === 'dusk-shotgun' || ref.id === 'dusk-sword') continue; // deliberately narrow silhouettes
      const view = judgeFpsFraming([frame({ weaponBox: ref.box })], ref.family)!;
      expect(view.nearestReference, ref.id).toMatchObject({ id: ref.id, overlap: 1 });
      expect(view.notes.join(), ref.id).not.toMatch(/spans only/);
    }
  });

  it('wants a held gun to point vaguely ahead, not at the crosshair', () => {
    expect(notesFor('longarm', { barrelOffAxisDeg: 1.4 })).toMatch(/points at the crosshair/);
    expect(notesFor('pistol', { barrelOffAxisDeg: 3 })).toMatch(/points at the crosshair/);
    expect(notesFor('longarm', { barrelOffAxisDeg: 13 })).not.toMatch(/crosshair/);
    expect(notesFor('melee', { barrelOffAxisDeg: 1 })).not.toMatch(/points at the crosshair/);
    const { root, weapon } = scene();
    const barrel = new Vector3(0, -Math.sin(0.2), Math.cos(0.2));
    expect(measureFpsFraming(root, new Vector3(), camera, { weaponObject: weapon, barrel }).barrelOffAxisDeg).toBeCloseTo(11.5, 1);
    for (const anchor of ['rifle', 'shotgun', 'pistol']) {
      const ik = buildFpsStarterPack('all', { inlineAnchor: true }).anchors.find((a) => a.id === `fps_${anchor}_ready`)!.pose.weaponIk!.R!;
      expect(Math.hypot(...(ik.aim as [number, number])), anchor).toBeGreaterThan(7);
    }
  });

  it('wants only fingers of the support hand on a long gun', () => {
    const over = { coveragePct: { weapon: 15, handR: 0, handL: 5, arm: 1 } };
    expect(notesFor('longarm', over)).toMatch(/support hand/);
    expect(notesFor('pistol', over)).not.toMatch(/support hand/);
  });

  it('names the usual ways a hold goes wrong', () => {
    expect(notesFor('longarm')).toBe('');
    expect(notesFor('longarm', { weaponBox: [0.6, 0.8, 0.8, 1] })).toMatch(/spans only 4%/);
    expect(notesFor('longarm', { weaponSharePct: 30 })).toMatch(/outweigh the weapon/);
    expect(notesFor('longarm', { coveragePct: { weapon: 15, handR: 3, handL: 0, arm: 1 } })).toMatch(/trigger hand/);
    expect(notesFor('melee', { weaponLeanDeg: 3 })).toMatch(/reads like an icon/);
    expect(notesFor('pistol', { coveragePct: { weapon: 15, handR: 0, handL: 0, arm: 0 } })).toMatch(/no hand or wrist is in view/);
    expect(notesFor('longarm', { coveragePct: { weapon: 15, handR: 0, handL: 0, arm: 0 } })).toBe('');
    expect(notesFor('melee', { weaponBox: null })).toMatch(/out of view/);
  });

  it('wants a swing to cross the view, not point at the target', () => {
    const swing = (tips: Array<[number, number]>) =>
      tips.map((tipNdc, i) => frame({ tipNdc, time: i * 0.1 }));
    const sweep = judgeFpsFraming(swing([[0.7, 0.8], [0.9, 0.9], [-0.8, -0.4], [-0.75, -0.35], [0.7, 0.8]]), 'melee', 0.2)!;
    expect(sweep.notes).toEqual([]);
    expect(sweep.sweep).toBeGreaterThan(0.8);
    expect(sweep.finishHeld).toBe(0.25);
    const out = swing([[0.7, 0.8], [0.9, 0.9], [-1.4, -0.4], [-1.4, -0.4], [0.7, 0.8]]);
    expect(judgeFpsFraming(out, 'melee', 0.2)!.finishHeld).toBe(0.25); // A long blade may run off the edge...
    for (const s of out.slice(2, 4)) s.coveragePct = { ...s.coveragePct, weapon: 0 };
    const gone = judgeFpsFraming(out, 'melee', 0.2)!; // ...but not leave the view.
    expect(gone.notes.join()).toMatch(/finish is held in view for only 0%/);

    const poke = swing([[0.3, 0.3], [0.1, 0.1], [0, 0], [0.05, 0], [0.1, 0.1]]);
    const parked = judgeFpsFraming(poke, 'melee', 0.2)!.notes.join('\n');
    expect(parked).toMatch(/crosses only/);
    expect(parked).toMatch(/points at the crosshair/);
    expect(judgeFpsFraming(poke, 'melee', 0.2, { thrust: true })!.notes.join()).not.toMatch(/crosses only/);
  });

  it('notices a weapon that shrinks into the distance at the strike', () => {
    const snaps = [frame({ time: 0 }), frame({ time: 0.2, weaponBox: [0.48, 0.48, 0.6, 0.6] }), frame({ time: 0.4 })];
    expect(judgeFpsFraming(snaps, 'melee', 0.2)!.notes.join()).toMatch(/shrinks to/);
  });

  it('maps grip recipes to weapon families', () => {
    expect(['pistol-fire', 'rifle', 'shotgun', 'axe', 'relaxed', undefined].map((r) => fpsWeaponFamily(r))).toEqual([
      'pistol', 'longarm', 'longarm', 'melee', undefined, undefined,
    ]);
  });
});

describe('first-person eye', () => {
  it('takes the exact anchor over height and offset', () => {
    const eye = resolveFpsEyePositionFromBase(new Vector3(0, 1.6, 0), {
      ...defaultFpsCameraConfig(),
      eyeHeightM: 1.2,
      eyeAnchorM: [-0.003, 1.66, 0.055],
    });
    expect(eye.toArray().map((n) => Math.round(n * 1000) / 1000)).toEqual([-0.003, 1.66, 0.055]);
  });
});

describe('swing keys', () => {
  it.each(['chop', 'slash-rl', 'slash-lr', 'diagonal-rl', 'overhead'] as const)('%s sweeps instead of aiming', (pattern) => {
    const keys = buildEdgeLeadingSwingKeys({ duration: 0.6, pattern });
    expect(keys.at(-1)).toMatchObject({ pos: keys[0]!.pos, aim: keys[0]!.aim });
    expect(keys.some((k) => k.aim === 'crosshair')).toBe(false);
    const travel = [0, 1].map((axis) => {
      const v = keys.map((k) => (k.pos as number[])[axis]! + (k.aim as number[])[axis]!);
      return Math.max(...v) - Math.min(...v);
    });
    expect(Math.max(...travel)).toBeGreaterThan(60);
    const beats = keys.slice(1).map((k, i) => k.t - keys[i]!.t);
    expect(Math.min(...beats)).toBeCloseTo(1 / 30, 2); // The cut.
    expect(keys[5]!.t - keys[3]!.t).toBeGreaterThan(0.6 * 0.3); // The held finish.
  });

  it('mirrors the whole ready pose for a left-handed weapon', () => {
    const ready = (side: 'R' | 'L') => {
      const anchor = buildFpsStarterTemplate('fps_melee_slash', { side, inlineAnchor: true }).anchor as MotionPoseSpec;
      return anchor.weaponIk![side]!;
    };
    const [r, l] = [ready('R'), ready('L')];
    const flip = (v: unknown) => (v as number[]).map((n, i) => (i === 0 ? -n : n));
    expect(l.pos).toEqual(flip(r.pos));
    expect(l.aim).toEqual(flip(r.aim));
    expect((l.edgeDir as number[]).map((n) => n + 0)).toEqual(flip(r.edgeDir).map((n) => n + 0));
  });
});

describe('rest eye', () => {
  it('ignores the pose, so the camera does not move from clip to clip', () => {
    const head = new Bone();
    head.position.set(0, 1.6, 0);
    const geometry = new BoxGeometry(0.1, 0.1, 0.1);
    const n = geometry.getAttribute('position').count;
    geometry.setAttribute('skinIndex', new Uint16BufferAttribute(new Uint16Array(n * 4), 4));
    geometry.setAttribute('skinWeight', new Float32BufferAttribute(new Float32Array(n * 4).fill(0.25), 4));
    const mesh = new SkinnedMesh(geometry);
    mesh.add(head);
    mesh.updateMatrixWorld(true);
    mesh.bind(new Skeleton([head]));
    const root = new Group().add(mesh);
    head.position.set(0.2, 1.3, 0.1);
    const eye = restWorldPosition(root, head);
    [0, 1.6, 0].forEach((v, i) => expect(eye.toArray()[i]).toBeCloseTo(v, 5));
  });
});

describe('head culling in the fps view', () => {
  it("hides the character's head and keeps a held weapon's", () => {
    const part = (name: string) => Object.assign(new Mesh(new BoxGeometry(0.1, 0.1, 0.1)), { name });
    const [own, axe] = [part('head'), part('head')];
    const held = new Group().add(axe);
    const root = new Group().add(own, new Group().add(held));
    const seen = withFpsHeadCulled(root, held, () => [own.visible, axe.visible]);
    expect(seen).toEqual([false, true]);
    expect(own.visible).toBe(true);
  });
});
