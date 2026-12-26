import './node-file-reader';
import { beforeAll, describe, expect, it } from 'vitest';
import { Matrix4, Ray, Vector3, type Mesh, type SkinnedMesh } from 'three';
import { applyNedoDrape, createHuman, nedoSource, type HumanModel, type HumanParams } from '../src/index';
import { vertexNormals } from '../src/cloth/geometry';
import { followSkin, PER, type Skinned } from '../src/cloth/follow';
import { encodeWords } from '../src/nedo';
import { initGnmPackFromDir } from '../src/node';

const NAMES = ['spine_01', 'upperarm_l', 'lowerarm_l'];

/** A tube along x from `from` to `to`. `share` gives the bones of each ring. */
function tube(from: number, to: number, radius: number, share: (x: number) => number[], y = 0, rings = 41, sides = 24): Skinned {
  const n = rings * sides, points = new Float32Array(n * 3), bones = new Uint16Array(n * PER), weights = new Float32Array(n * PER), tris: number[] = [];
  for (let r = 0; r < rings; r++) for (let s = 0; s < sides; s++) {
    const v = r * sides + s, x = from + ((to - from) * r) / (rings - 1), a = (s / sides) * 2 * Math.PI;
    points.set([x, y + radius * Math.cos(a), radius * Math.sin(a)], v * 3);
    share(x).forEach((w, b) => { bones[v * PER + b] = b; weights[v * PER + b] = w; });
    if (r < rings - 1) {
      const e = r * sides + ((s + 1) % sides);
      tris.push(v, e, v + sides, e, e + sides, v + sides);
    }
  }
  return { points, tris: Uint32Array.from(tris), bones, weights };
}
/** Upper arm up to x = 0.3, then a 6 cm elbow, then the lower arm. */
const elbow = (x: number): number[] => { const t = Math.min(1, Math.max(0, (x - 0.27) / 0.06)); return [0, 1 - t, t]; };
/** How much a point moves with one bone. */
const shareOf = (s: Skinned, v: number, bone: number): number => { let w = 0; for (let j = v * PER; j < (v + 1) * PER; j++) if (s.bones[j] === bone) w += s.weights[j]; return w; };

function moved(s: Skinned, mats: ArrayLike<number>): Float32Array {
  const out = new Float32Array(s.points.length), p = new Vector3(), m = new Matrix4();
  for (let v = 0; v < out.length / 3; v++) {
    const sum = new Vector3();
    for (let j = v * PER; j < (v + 1) * PER; j++) if (s.weights[j]) sum.addScaledVector(p.fromArray(s.points, v * 3).applyMatrix4(m.fromArray(mats as number[], s.bones[j] * 16)), s.weights[j]);
    sum.toArray(out, v * 3);
  }
  return out;
}
/** The lower arm bent by `angle` at the elbow. */
const bent = (angle: number): number[] => [new Matrix4(), new Matrix4(), new Matrix4().makeTranslation(0.3, 0, 0).multiply(new Matrix4().makeRotationZ(angle)).multiply(new Matrix4().makeTranslation(-0.3, 0, 0))].flatMap((m) => m.toArray());

describe('cloth that has slid', () => {
  const skin = tube(0, 0.6, 0.04, elbow), sleeve = tube(0.05, 0.55, 0.046, (x) => elbow(x + 0.08));

  it('moves with the skin it lies on, not with the skin it was cut for', () => {
    const out = followSkin(sleeve, skin, NAMES, null);
    let before = 0, after = 0;
    for (let v = 0; v < sleeve.points.length / 3; v++) {
      const want = elbow(sleeve.points[v * 3])[2];
      before = Math.max(before, Math.abs(shareOf(sleeve, v, 2) - want));
      after = Math.max(after, Math.abs(shareOf(out, v, 2) - want));
      let total = 0;
      for (let j = v * PER; j < (v + 1) * PER; j++) total += out.weights[j];
      expect(total).toBeCloseTo(1, 5);
    }
    expect(before).toBeGreaterThan(0.9);
    expect(after).toBeLessThan(0.15);
  });

  it('keeps its shape in the pose it settled in', () => {
    const mats = bent(0.5), near = tube(0.05, 0.55, 0.046, (x) => elbow(x + 0.015)), had = moved(near, mats), has = moved(followSkin(near, tube(0, 0.6, 0.02, elbow), NAMES, mats), mats);
    let most = 0;
    for (let k = 0; k < had.length; k++) most = Math.max(most, Math.abs(had[k] - has[k]));
    expect(most).toBeLessThan(1e-4);
  });

  it('stays with its own limb when another one is nearer', () => {
    // The side of a shirt, with an arm hanging right beside it.
    const trunk = tube(0, 0.6, 0.15, () => [1], -0.2), arm = tube(0, 0.6, 0.04, () => [0, 1]), n = trunk.points.length / 3;
    const body: Skinned = {
      points: Float32Array.from([...trunk.points, ...arm.points]), tris: Uint32Array.from([...trunk.tris, ...Array.from(arm.tris, (v) => v + n)]),
      bones: Uint16Array.from([...trunk.bones, ...arm.bones]), weights: Float32Array.from([...trunk.weights, ...arm.weights]),
    };
    const shirt = { ...tube(0.05, 0.55, 0.165, () => [1], -0.2), sleeve: new Float32Array(41 * 24) }, out = followSkin(shirt, body, NAMES, null);
    for (let v = 0; v < 41 * 24; v++) expect(shareOf(out, v, 1)).toBeLessThan(0.01);
  });
});

describe('a settled shirt', () => {
  beforeAll(() => { initGnmPackFromDir(); });
  const worn: Partial<HumanParams> = {
    'frame.basis': 'gnm', 'frame.height': 1.8, 'outfit.top': 'shirt', 'outfit.bottom': 'trousers', 'outfit.shoes': 'boots', 'outfit.armor': 'none', 'outfit.belt': 'none', 'outfit.cloak': 'none', 'outfit.sleeveLength': 1,
  };
  const make = (more: Partial<HumanParams> = {}): HumanModel => createHuman({ params: { ...worn, ...more }, quality: 'low', textures: false });
  const matrices = (h: HumanModel): Float32Array => {
    h.root.updateMatrixWorld(true);
    h.skeleton.skeleton.update();
    return Float32Array.from(h.skeleton.skeleton.boneMatrices!);
  };
  function posed(h: HumanModel, id: string): { points: Float32Array; tris: Uint32Array } {
    const mesh = h.meshes[id] as SkinnedMesh, g = mesh.geometry.attributes, n = g.position.count, s: Skinned = { points: Float32Array.from(g.position.array), tris: Uint32Array.from(mesh.geometry.index!.array), bones: new Uint16Array(n * PER), weights: new Float32Array(n * PER) };
    [['skinIndex', 'skinWeight'], ['JOINTS_1', 'WEIGHTS_1']].forEach(([ids, shares], set) => {
      if (g[ids]) for (let v = 0; v < n; v++) for (let j = 0; j < 4; j++) {
        s.bones[v * PER + set * 4 + j] = g[ids].getComponent(v, j);
        s.weights[v * PER + set * 4 + j] = g[shares].getComponent(v, j);
      }
    });
    return { points: moved(s, matrices(h)), tris: s.tris };
  }
  /** The shirt with its sleeves pushed 4 cm up the arms, as the bound points a settle saves. */
  function slid(h: HumanModel): string {
    const g = (h.meshes['garment.shirt'] as Mesh).geometry, p = Float32Array.from(g.attributes.position.array), at = (name: string): Vector3 => {
      const i = h.skeleton.skeleton.bones.findIndex((b) => b.name === name);
      return new Vector3().setFromMatrixPosition(h.skeleton.skeleton.boneInverses[i].clone().invert());
    };
    for (const side of ['l', 'r']) {
      const from = at(`lowerarm_${side}`), up = at(`upperarm_${side}`).sub(from).normalize();
      for (let v = 0; v < p.length; v += 3) if (Math.sign(p[v]) === Math.sign(from.x)) {
        const along = Math.min(1, Math.max(0, (Math.abs(p[v]) - 0.24) / 0.06));
        p[v] += 0.04 * along * up.x;
        p[v + 1] += 0.04 * along * up.y;
        p[v + 2] += 0.04 * along * up.z;
      }
    }
    return encodeWords(p);
  }
  /** Upper arm skin with nothing over it, as a share of all of it. */
  function shown(h: HumanModel): number {
    const covers = Object.keys(h.meshes).filter((id) => /^(garment|armor)\./.test(id)).map((id) => posed(h, id)), skin = posed(h, 'body.skin'), bones = h.skeleton.skeleton.bones, g = (h.meshes['body.skin'] as Mesh).geometry.attributes;
    const normals = vertexNormals(skin.points, skin.tris), ray = new Ray(), [a, b, c, at] = [0, 1, 2, 3].map(() => new Vector3());
    let all = 0, bare = 0;
    for (let v = 0; v < skin.points.length / 3; v++) {
      // Pushing the sleeves by hand kinks them at the elbow, so that part does not count.
      const on = [0, 1, 2, 3].filter((j) => g.skinWeight.getComponent(v, j) > 0.05).map((j) => bones[g.skinIndex.getComponent(v, j)].name);
      if (!/upperarm|bicep|armtop/.test(on[0] ?? '') || on.some((n) => /lowerarm|forearm|elbow/.test(n))) continue;
      ray.direction.fromArray(normals, v * 3).normalize();
      ray.origin.fromArray(skin.points, v * 3).addScaledVector(ray.direction, -0.001);
      all++;
      if (!covers.some(({ points: p, tris }) => { for (let t = 0; t < tris.length; t += 3) if (ray.intersectTriangle(a.fromArray(p, tris[t] * 3), b.fromArray(p, tris[t + 1] * 3), c.fromArray(p, tris[t + 2] * 3), false, at)) return true; return false; })) bare++;
    }
    expect(all).toBeGreaterThan(60);
    return bare / all;
  }
  const RAISED = { up: { rotations: { 'clavicle.L': [0, 0, 24], 'clavicle.R': [0, 0, -24], 'upperarm.L': [0, 0, 80], 'upperarm.R': [0, 0, -80] } }, forward: { rotations: { 'upperarm.L': [-80, 0, 0], 'upperarm.R': [-80, 0, 0] } }, guard: 'guard' };

  it.each([['bare arms', {}], ['shoulder guards', { 'outfit.shoulderGuards': 'plated' }]] as [string, Partial<HumanParams>][])('covers raised arms: %s', (_name, more) => {
    const h = make(more);
    expect(applyNedoDrape(h, { source: nedoSource(h), report: {} as never, positions: { 'garment.shirt': slid(h) } })).toBe(true);
    for (const [name, pose] of Object.entries(RAISED)) {
      h.resetPose();
      h.setPose(pose as never);
      expect({ name, few: shown(h) < 0.01 }).toEqual({ name, few: true });
    }
  }, 60_000);

  it('takes the portrait pose when a drape names none, and leaves the figure as it stood', () => {
    const [a, b] = [make(), make()], positions = { 'garment.shirt': slid(a) };
    b.setPose('portrait');
    const pose = encodeWords(matrices(b));
    a.setPose('guard');
    const stood = matrices(a);
    expect(applyNedoDrape(a, { source: nedoSource(a), report: {} as never, positions })).toBe(true);
    expect(applyNedoDrape(b, { source: nedoSource(b), report: {} as never, positions, pose })).toBe(true);
    expect([...matrices(a)]).toEqual([...stood]);
    const [p, q] = [a, b].map((h) => (h.meshes['garment.shirt'] as Mesh).geometry.attributes.position.array);
    let most = 0;
    for (let k = 0; k < p.length; k++) most = Math.max(most, Math.abs(p[k] - q[k]));
    expect(most).toBeLessThan(1e-5);
  }, 60_000);
});
