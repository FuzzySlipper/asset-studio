import './node-file-reader';
import { beforeAll, describe, expect, it } from 'vitest';
import { Vector3, type Mesh } from 'three';
import { coincident } from '../src/cloth/geometry';
import { gatherSleeve, type ArmAxis, type Sleeve } from '../src/cloth/gather';
import { createHuman, type HumanModel, type HumanParams } from '../src/index';
import { initGnmPackFromDir } from '../src/node';

/** A left arm along x: the elbow at 0.3 m, a bracer from 0.35 to 0.53 m. */
const arm: ArmAxis = { from: [0.3, 1, 0], along: [1, 0, 0], up: [-1, 0, 0], out: [0, 1, 0], front: [0, 0, 1], start: 0.05, end: 0.23 };
const ARM = 0.04, LID = 0.004;

function skin(): Float32Array {
  const out: number[] = [];
  for (let x = 0; x <= 0.66; x += 0.005) for (let s = 0; s < 48; s++) out.push(x, 1 + ARM * Math.cos((s * Math.PI) / 24), ARM * Math.sin((s * Math.PI) / 24));
  return Float32Array.from(out);
}

/** A sleeve of a front and a back that hangs from the top of the arm, from 0.06 to 0.58 m. */
function hanging(radius: number, under = false): { cloth: Float32Array; sleeve: Sleeve; rings: number; half: number } {
  const rings = 53, half = 25, cloth: number[] = [], uv: number[] = [], tris: number[] = [];
  for (const side of [0, 1]) for (let r = 0; r < rings; r++) for (let s = 0; s < half; s++) {
    const x = 0.06 + r * 0.01, across = s / (half - 1), a = Math.PI * (side ? -across : across), v = cloth.length / 3;
    cloth.push(x, 1 + ARM + LID - radius + radius * Math.cos(a), radius * Math.sin(a));
    uv.push(x, side + Math.PI * radius * across);
    if (r < rings - 1 && s < half - 1) tris.push(...(side ? [v, v + half, v + 1, v + 1, v + half, v + half + 1] : [v, v + 1, v + half, v + 1, v + half + 1, v + half]));
  }
  return { cloth: Float32Array.from(cloth), sleeve: { uv, tris: Uint32Array.from(tris), marks: new Float32Array(cloth.length / 3).fill(1), side: 'l', under }, rings, half };
}
const off = (p: Float32Array, v: number): number => Math.hypot(p[v * 3 + 1] - 1, p[v * 3 + 2]);
const all = (p: Float32Array): number[] => Array.from({ length: p.length / 3 }, (_, v) => v);

describe('a wide sleeve under a bracer', () => {
  it('lies on the arm all the way round instead of hanging out below', () => {
    const { cloth } = hanging(0.07), before = cloth.slice(), { sleeve } = hanging(0.07), done = gatherSleeve(cloth, sleeve, arm, skin(), LID)!;
    const held = all(cloth).filter((v) => cloth[v * 3] > 0.37 && cloth[v * 3] < 0.51);
    expect(Math.max(...held.map((v) => off(before, v)))).toBeGreaterThan(0.09);
    expect(Math.max(...held.map((v) => off(cloth, v)))).toBeLessThan(ARM + LID + 0.004);
    expect(Math.min(...held.map((v) => off(cloth, v)))).toBeGreaterThan(ARM);
    expect(held.every((v) => done.held[v] > 0.99)).toBe(true);
    // The spare cloth is spread evenly: no side has much more of it than another.
    const quarters = [0, 0, 0, 0];
    for (const v of held) quarters[Math.floor(((Math.atan2(cloth[v * 3 + 2], cloth[v * 3 + 1] - 1) / (2 * Math.PI) + 1.125) % 1) * 4)]++;
    expect(Math.max(...quarters) / Math.min(...quarters)).toBeLessThan(1.35);
  });

  it('opens again at the wrist, and hangs as it did further up', () => {
    const { cloth, sleeve } = hanging(0.07), before = cloth.slice();
    gatherSleeve(cloth, sleeve, arm, skin(), LID);
    const cuff = all(cloth).filter((v) => before[v * 3] > 0.575);
    expect(cuff.reduce((s, v) => s + off(cloth, v), 0) / cuff.length).toBeGreaterThan(ARM + LID + 0.008);
    for (const v of all(cloth)) if (before[v * 3] < 0.09) for (let k = 0; k < 3; k++) expect(cloth[v * 3 + k]).toBeCloseTo(before[v * 3 + k], 6);
  });

  it('stays sewn along both seams', () => {
    const { cloth, sleeve } = hanging(0.07), id = coincident(cloth, 2e4);
    gatherSleeve(cloth, sleeve, arm, skin(), LID);
    const first = new Map<number, number>();
    let seam = 0;
    for (const v of all(cloth)) {
      const w = first.get(id[v]);
      if (w === undefined) { first.set(id[v], v); continue; }
      seam++;
      for (let k = 0; k < 3; k++) expect(cloth[v * 3 + k]).toBeCloseTo(cloth[w * 3 + k], 6);
    }
    expect(seam).toBe(2 * 53);
  });

  it('opens less when another sleeve goes over it', () => {
    const open = (under: boolean): number => {
      const { cloth, sleeve } = hanging(0.07, under);
      gatherSleeve(cloth, sleeve, arm, skin(), LID);
      return Math.max(...all(cloth).filter((v) => cloth[v * 3] > 0.54).map((v) => off(cloth, v)));
    };
    expect(open(true)).toBeLessThan(open(false) - 0.004);
  });

  it('leaves a close sleeve, and the other arm, alone', () => {
    for (const [radius, side] of [[0.047, 'l'], [0.07, 'r']] as const) {
      const { cloth, sleeve } = hanging(radius), before = cloth.slice();
      expect(gatherSleeve(cloth, { ...sleeve, side }, arm, skin(), LID)).toBeNull();
      expect(cloth).toEqual(before);
    }
  });
});

describe('a coat with bracers', () => {
  const make = (bracers: HumanParams['outfit.bracers']): HumanModel => createHuman({
    params: {
      'frame.basis': 'gnm', 'frame.height': 1.8, 'outfit.top': 'shirt', 'outfit.bottom': 'trousers', 'outfit.shoes': 'boots', 'outfit.armor': 'none', 'outfit.belt': 'none', 'outfit.cloak': 'coat',
      'outfit.sleeveLength': 1, 'outfit.fullness': 1, 'outfit.lapels': 'notched', 'outfit.buttons': 'horn', 'outfit.cuffs': 'plain', 'outfit.bracers': bracers,
    }, quality: 'low', textures: false,
  });
  let coat: HumanModel, plain: HumanModel;
  beforeAll(() => {
    initGnmPackFromDir();
    [coat, plain] = [make('smooth'), make('none')];
  }, 120_000);
  const points = (h: HumanModel, id: string): Float32Array => Float32Array.from((h.meshes[id] as Mesh).geometry.attributes.position.array);

  /** How far sleeve cloth reaches from the bone of the forearm in the middle of the bracer. */
  const reach = (h: HumanModel, side: 'l' | 'r'): number => {
    const c = points(h, 'garment.coat'), bone = (n: string): Vector3 => h.skeleton.skeleton.bones.find((b) => b.name === n)!.getWorldPosition(new Vector3());
    const elbow = bone(`lowerarm_${side}`), along = bone(`hand_${side}`).sub(elbow), L = along.length(), p = new Vector3();
    along.normalize();
    let far = 0;
    for (let v = 0; v < c.length; v += 3) {
      const t = p.fromArray(c, v).sub(elbow).dot(along);
      if (t > 0.3 * L && t < 0.8 * L && Math.abs(c[v]) > Math.abs(elbow.x) - 0.03) far = Math.max(far, p.addScaledVector(along, -t).length());
    }
    return far;
  };

  it('has no sleeve hanging beside them', () => {
    for (const side of ['l', 'r'] as const) {
      expect(reach(plain, side)).toBeGreaterThan(0.1);
      expect(reach(coat, side)).toBeLessThan(0.065);
    }
  });

  it('keeps the buttons at the cuffs', () => {
    const at = (h: HumanModel): Vector3[] => { const p = points(h, 'garment.coat.buttons'); return Array.from({ length: p.length / 3 }, (_, v) => new Vector3().fromArray(p, v * 3)).filter((q) => Math.abs(q.x) > 0.35); };
    const [now, before] = [at(coat), at(plain)];
    expect(now.length).toBeGreaterThan(0);
    expect(now.length).toBe(before.length);
    for (const q of now) expect(Math.min(...before.map((b) => b.distanceTo(q)))).toBeLessThan(0.06);
  });
});
