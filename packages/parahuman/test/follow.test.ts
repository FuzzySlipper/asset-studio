import './node-file-reader';
import { beforeAll, describe, expect, it } from 'vitest';
import { Matrix4, Ray, Vector3, type Mesh, type SkinnedMesh } from 'three';
import { applyNedoDrape, createHuman, nedoSource, type HumanModel, type HumanParams } from '../src/index';
import { coincident, SurfaceGrid, vertexNormals } from '../src/cloth/geometry';
import { coverClothes, drawIn, followSkin, giveWay, PER, raiseArms, swingArms, tuckUnder, type Skinned } from '../src/cloth/follow';
import { encodeWords } from '../src/nedo';
import { initGnmPackFromDir, initMetaHumanPackFromDir } from '../src/node';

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

describe('a shirt under a coat', () => {
  const upper = (): number[] => [0, 1], radius = (p: ArrayLike<number>, v: number): number => Math.hypot(p[v * 3 + 1], p[v * 3 + 2]);
  const skin = tube(0, 0.6, 0.04, upper), shirt = tube(0.05, 0.55, 0.07, upper), coat = tube(0.05, 0.45, 0.08, upper);

  it('is drawn in to the skin where the coat hides it, and nowhere else', () => {
    const out = drawIn(shirt, coat, skin, NAMES, null, 0.004);
    for (let v = 0; v < out.length / 3; v++) {
      const x = shirt.points[v * 3];
      if (x > 0.17 && x < 0.33) { expect(radius(out, v)).toBeLessThan(0.05); expect(radius(out, v)).toBeGreaterThan(0.041); }
      // Close to the end of the coat sleeve, and beyond it.
      if (x < 0.07 || x > 0.43) expect(radius(out, v)).toBeCloseTo(0.07, 5);
    }
  });

  it('stays outside the clothes between it and the skin', () => {
    const body = (): number[] => [1], trunk = tube(0, 0.6, 0.04, body), hem = tube(0.05, 0.55, 0.07, body), trousers = tube(0, 0.6, 0.055, body), out = drawIn(hem, coat, trunk, NAMES, null, 0.004, [trousers]);
    for (let v = 0; v < out.length / 3; v++) if (hem.points[v * 3] > 0.17 && hem.points[v * 3] < 0.33) { expect(radius(out, v)).toBeLessThan(0.064); expect(radius(out, v)).toBeGreaterThan(0.057); }
    // One that is tucked in stays where it is.
    const tucked = tube(0.05, 0.55, 0.05, body);
    expect(Array.from(drawIn(tucked, coat, trunk, NAMES, null, 0.004, [trousers]))).toEqual(Array.from(tucked.points));
  });

  it('keeps its seams closed, and its place in the pose it settled in', () => {
    const soup = (s: Skinned): Skinned => ({
      points: Float32Array.from(Array.from(s.tris).flatMap((v) => [...s.points.subarray(v * 3, v * 3 + 3)])), tris: Uint32Array.from(s.tris, (_, k) => k),
      bones: Uint16Array.from(Array.from(s.tris).flatMap((v) => [...s.bones.subarray(v * PER, (v + 1) * PER)])), weights: Float32Array.from(Array.from(s.tris).flatMap((v) => [...s.weights.subarray(v * PER, (v + 1) * PER)])),
    });
    const cut = soup(shirt), id = coincident(cut.points, 2e4), turn = [new Matrix4(), new Matrix4().makeRotationZ(0.6), new Matrix4()].flatMap((m) => m.toArray()), out = drawIn(cut, coat, skin, NAMES, turn, 0.004), first = new Map<number, number>();
    let open = 0, off = 0;
    for (let v = 0; v < id.length; v++) {
      const a = first.get(id[v]) ?? v;
      first.set(id[v], a);
      for (let c = 0; c < 3; c++) open = Math.max(open, Math.abs(out[v * 3 + c] - out[a * 3 + c]));
      if (cut.points[v * 3] < 0.07) for (let c = 0; c < 3; c++) off = Math.max(off, Math.abs(out[v * 3 + c] - cut.points[v * 3 + c]));
    }
    expect(open).toBeLessThan(1e-5);
    expect(off).toBeLessThan(1e-5);
  });

  it('does not come through the front of the coat when the arm swings forward', () => {
    // Both hang down from the shoulder at the origin.
    const hang = (s: Skinned): Skinned => ({ ...s, points: s.points.map((_, k) => (k % 3 === 0 ? -s.points[k + 1] : k % 3 === 1 ? s.points[k - 1] : s.points[k])) });
    const inner = hang(tube(-0.4, 0, 0.05, upper)), over = hang(tube(-0.4, 0, 0.07, (y) => { const t = Math.min(1, 0.3 - 1.75 * y); return [1 - t, t]; }));
    const swing = swingArms(NAMES, [[0, 0, 0], null], 80), out = giveWay(over, inner, NAMES, swing, 1, null), after = moved(inner, swing);
    const through = (s: Skinned): number => {
      const sheet = new SurfaceGrid(moved(s, swing), s.tris, 0.09);
      let count = 0;
      for (let v = 0; v < after.length / 3; v++) if ((sheet.query(after[v * 3], after[v * 3 + 1], after[v * 3 + 2])?.distance ?? 0) > 0.001) count++;
      return count;
    };
    expect(through(over)).toBeGreaterThan(20);
    expect(through(out)).toBeLessThan(0.1 * through(over));
    expect(Array.from(out.points)).toEqual(Array.from(over.points));
    for (let v = 0; v < out.points.length / 3; v++) expect(out.weights.subarray(v * PER, (v + 1) * PER).reduce((a, b) => a + b, 0)).toBeCloseTo(1, 5);
    // Nothing under it that goes with the arms: nothing to give way to.
    expect(giveWay(over, hang(tube(-0.4, 0, 0.05, () => [1])), NAMES, swing, 1, null)).toBe(over);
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

describe('layers over a shoulder', () => {
  const body = (): number[] => [1, 0], radius = (p: ArrayLike<number>, v: number): number => Math.hypot(p[v * 3 + 1], p[v * 3 + 2]);
  const shirt = tube(0, 0.6, 0.06, body);
  // A dent of 5 mm below the shirt, all the way round.
  const dented = (s: Skinned): Skinned => ({ ...s, points: s.points.map((p, k) => { const x = s.points[k - (k % 3)]; return k % 3 && x > 0.25 && x < 0.35 ? p * (0.055 / 0.064) : p; }) });
  const coat = dented(tube(0.1, 0.5, 0.064, body));

  it('lifts a coat off the shirt that comes through it, and leaves the rest', () => {
    const out = coat.points.slice();
    coverClothes(out, coat.tris, [shirt]);
    for (let v = 0; v < out.length / 3; v++) {
      expect(radius(out, v)).toBeGreaterThan(0.0605);
      // The lift is spread over the cloth around it.
      expect(radius(out, v)).toBeLessThan(0.07);
      if (coat.points[v * 3] < 0.15) expect(radius(out, v)).toBeCloseTo(0.064, 3);
    }
  });

  it('does not lift cloth over what is far outside it, like a sleeve beside an armhole', () => {
    const out = coat.points.slice();
    coverClothes(out, coat.tris, [tube(0, 0.6, 0.09, body)]);
    expect(Array.from(out)).toEqual(Array.from(coat.points));
  });

  it('does not push cloth that crosses a sleeve further out with every pass', () => {
    for (const y of [0.01, 0.02, 0.03, 0.04]) {
      const across = tube(0.1, 0.5, 0.064, body, y), out = across.points.slice();
      coverClothes(out, across.tris, [shirt, tube(0, 0.6, 0.06, body, 2 * y)]);
      let most = 0;
      for (let v = 0; v < out.length; v += 3) most = Math.max(most, Math.hypot(out[v] - across.points[v], out[v + 1] - across.points[v + 1], out[v + 2] - across.points[v + 2]));
      expect(most).toBeLessThan(0.0206);
    }
  });

  it('tucks the shirt under the coat, except where it may be seen', () => {
    const out = tuckUnder(shirt, coat, [null]);
    for (let v = 0; v < out.length / 3; v++) {
      const x = shirt.points[v * 3];
      if (x > 0.26 && x < 0.34) expect(radius(out, v)).toBeLessThan(0.054);
      if (x < 0.1 || x > 0.5) expect(radius(out, v)).toBeCloseTo(0.06, 5);
    }
  });

  it('keeps what it tucks off the skin, and leaves cloth that is not tucked alone', () => {
    // Skin that comes through the shirt everywhere, and far through where the coat does not reach.
    const skin = tube(0, 0.6, 0.0605, body), chin = skin.points.map((p, k) => (k % 3 && skin.points[k - (k % 3)] < 0.05 ? p * 1.15 : p)), grid = new SurfaceGrid(chin, skin.tris, 0.03);
    // The second pose brings rounding with it.
    const out = tuckUnder(shirt, coat, [null, swingArms(NAMES, [[0, 0, 0], null], 20)], -Infinity, { grid, tris: skin.tris });
    let under = 0;
    for (let v = 0; v < out.length / 3; v++) {
      const x = shirt.points[v * 3];
      if (x > 0.28 && x < 0.32 && radius(out, v) > 0.0605) under++;
      if (x < 0.06 || x > 0.54) expect(radius(out, v)).toBeCloseTo(0.06, 4);
    }
    expect(under).toBeGreaterThan(40);
  });

  it('raises both arms to the sides, with their collar bones', () => {
    const mats = raiseArms(['upperarm_l', 'upperarm_r', 'clavicle_l', 'spine_03'], [[0.2, 1.4, 0], [-0.2, 1.4, 0]], [null, null], 90);
    const at = (b: number, p: [number, number, number]): number[] => new Vector3(...p).applyMatrix4(new Matrix4().fromArray(Array.from(mats), b * 16)).toArray();
    [[0.6, 1.4, 0.1], [-0.6, 1.4, 0.1]].forEach((hand, b) => at(b, [b ? -0.2 : 0.2, 1.0, 0.1]).forEach((x, c) => expect(x).toBeCloseTo(hand[c], 5)));
    at(3, [0.1, 1.2, 0]).forEach((x, c) => expect(x).toBeCloseTo([0.1, 1.2, 0][c], 6));
  });
});

describe('shoulders of whole figures', () => {
  beforeAll(() => { initGnmPackFromDir(); initMetaHumanPackFromDir(); });

  it.each([['gnm', 'coat', 'single'], ['metahuman', 'coat', 'single'], ['gnm', 'none', 'single'], ['metahuman', 'long', 'none']])('%s: no shirt or waistcoat comes through (%s, waistcoat %s)', (basis, cloak, waistcoat) => {
    const h = createHuman({ params: { 'frame.basis': basis, 'body.gender': 0, 'outfit.top': 'shirt', 'outfit.bottom': 'trousers', 'outfit.armor': 'none', 'outfit.belt': 'none', 'outfit.waistcoat': waistcoat, 'outfit.cloak': cloak, 'outfit.lapels': 'notched' } as Partial<HumanParams>, quality: 'low', textures: false });
    const order = ['garment.shirt', 'garment.waistcoat', 'garment.coat', 'garment.cloak'].filter((n) => h.meshes[n]), armpit = h.anatomy.height * 0.76;
    expect(order.length).toBeGreaterThan(1);
    order.forEach((outer, k) => {
      const g = h.meshes[outer].geometry, sheet = new SurfaceGrid(g.attributes.position.array, Uint32Array.from(g.index!.array), 0.03);
      for (const inner of order.slice(0, k)) {
        const p = h.meshes[inner].geometry.attributes.position.array;
        let through = 0;
        for (let v = 0; v < p.length; v += 3) {
          const hit = p[v + 1] > armpit ? sheet.query(p[v], p[v + 1], p[v + 2]) : null;
          if (hit && hit.distance > 0.001 && hit.distance < 0.015 && hit.distance - hit.height < 0.0005) through++;
        }
        expect(through, `${inner} through ${outer}`).toBeLessThanOrEqual(2);
      }
    });
    h.dispose();
  }, 120_000);
});
