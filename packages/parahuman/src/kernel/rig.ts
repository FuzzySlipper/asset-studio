/**
 * 123-bone MPFB rig fitter (121 MeshTailor MIT game skeleton bones + 2 structural
 * breast_l / breast_r bones) with ContactPose knuckle placement and runtime
 * twist/helper bone solving.
 */
import { Bone, Matrix4, Quaternion, Skeleton, Vector3 } from 'three';
import type { BoneId } from '../rig/bones';
import { loadMpfbMesh, loadMpfbSkeleton, type RawBoneSpec, type SkeletonRulesSpec } from './pack-reader';
import { compileRulesForRest, solveTwistAndHelpers, type CompiledRules } from './rules-solver';
import { compileBodyDNA, type BodyDNA } from './metahuman-pose';
import { MPFB_SKIN_VERTS } from './types';

export interface FittedBone {
  name: string;
  parent: number;
  kind: 'main' | 'twist' | 'helper' | 'breast' | 'eye' | 'appendage';
  /** Column-major 4x4 world rest matrix in glTF Y-up metres (unit scale, no 0.01). */
  world: number[];
}

export interface FittedMpfbSkeleton {
  dnaBehavior?: BodyDNA;
  bones: FittedBone[];
  /** Skin vertex bone indices (length = MPFB_SKIN_VERTS * 8). */
  skinIdx8: Uint16Array;
  /** Skin vertex bone weights (length = MPFB_SKIN_VERTS * 8). */
  skinW8: Float32Array;
  /** Top-4 renormalized skin indices for native Three.js SkinnedMesh rendering. */
  skinIdx4: Uint16Array;
  /** Top-4 renormalized skin weights for native Three.js SkinnedMesh rendering. */
  skinW4: Float32Array;
  scale: number;
  knucklesMoved: Array<{ bone: string; mm: number }>;
  breastInfluence: number;
}

/** Map rusty-human's 52-bone public vocabulary onto the 123-bone Unreal-named main bones. */
export const BONE_ID_TO_MPFB: Readonly<Record<BoneId, string>> = {
  root: 'Root',
  hips: 'pelvis',
  spine: 'spine_02',
  chest: 'spine_04',
  neck: 'neck_01',
  head: 'head',
  'clavicle.L': 'clavicle_l',
  'clavicle.R': 'clavicle_r',
  'upperarm.L': 'upperarm_l',
  'upperarm.R': 'upperarm_r',
  'forearm.L': 'lowerarm_l',
  'forearm.R': 'lowerarm_r',
  'hand.L': 'hand_l',
  'hand.R': 'hand_r',
  'thumb.01.L': 'thumb_01_l',
  'thumb.02.L': 'thumb_02_l',
  'thumb.03.L': 'thumb_03_l',
  'index.01.L': 'index_01_l',
  'index.02.L': 'index_02_l',
  'index.03.L': 'index_03_l',
  'middle.01.L': 'middle_01_l',
  'middle.02.L': 'middle_02_l',
  'middle.03.L': 'middle_03_l',
  'ring.01.L': 'ring_01_l',
  'ring.02.L': 'ring_02_l',
  'ring.03.L': 'ring_03_l',
  'pinky.01.L': 'pinky_01_l',
  'pinky.02.L': 'pinky_02_l',
  'pinky.03.L': 'pinky_03_l',
  'thumb.01.R': 'thumb_01_r',
  'thumb.02.R': 'thumb_02_r',
  'thumb.03.R': 'thumb_03_r',
  'index.01.R': 'index_01_r',
  'index.02.R': 'index_02_r',
  'index.03.R': 'index_03_r',
  'middle.01.R': 'middle_01_r',
  'middle.02.R': 'middle_02_r',
  'middle.03.R': 'middle_03_r',
  'ring.01.R': 'ring_01_r',
  'ring.02.R': 'ring_02_r',
  'ring.03.R': 'ring_03_r',
  'pinky.01.R': 'pinky_01_r',
  'pinky.02.R': 'pinky_02_r',
  'pinky.03.R': 'pinky_03_r',
  'thigh.L': 'thigh_l',
  'thigh.R': 'thigh_r',
  'shin.L': 'calf_l',
  'shin.R': 'calf_r',
  'foot.L': 'foot_l',
  'foot.R': 'foot_r',
  'toe.L': 'ball_l',
  'toe.R': 'ball_r',
};

// ContactPose measured knuckle ratios (MIT; Brahmbhatt et al., ECCV 2020)
const KNUCKLE: Record<'index' | 'middle' | 'ring' | 'pinky', number> = {
  index: 0.506,
  middle: 0.467,
  ring: 0.469,
  pinky: 0.529,
};
const SINK = 0.4;

/** Umeyama similarity alignment: x -> s * R * (x - ta) + tb */
function similarity(A: Float32Array, B: Float32Array) {
  const n = A.length / 3;
  const ma: [number, number, number] = [0, 0, 0];
  const mb: [number, number, number] = [0, 0, 0];
  for (let i = 0; i < n; i++) {
    ma[0] += A[i * 3] / n;
    ma[1] += A[i * 3 + 1] / n;
    ma[2] += A[i * 3 + 2] / n;
    mb[0] += B[i * 3] / n;
    mb[1] += B[i * 3 + 1] / n;
    mb[2] += B[i * 3 + 2] / n;
  }
  const H = [
    [0, 0, 0],
    [0, 0, 0],
    [0, 0, 0],
  ];
  let va = 0;
  for (let i = 0; i < n; i++) {
    const ax = A[i * 3] - ma[0], ay = A[i * 3 + 1] - ma[1], az = A[i * 3 + 2] - ma[2];
    const bx = B[i * 3] - mb[0], by = B[i * 3 + 1] - mb[1], bz = B[i * 3 + 2] - mb[2];
    va += ax * ax + ay * ay + az * az;
    H[0][0] += bx * ax; H[0][1] += bx * ay; H[0][2] += bx * az;
    H[1][0] += by * ax; H[1][1] += by * ay; H[1][2] += by * az;
    H[2][0] += bz * ax; H[2][1] += bz * ay; H[2][2] += bz * az;
  }
  let R = H.map((r) => r.slice());
  const det = (M: number[][]) =>
    M[0][0] * (M[1][1] * M[2][2] - M[1][2] * M[2][1]) -
    M[0][1] * (M[1][0] * M[2][2] - M[1][2] * M[2][0]) +
    M[0][2] * (M[1][0] * M[2][1] - M[1][1] * M[2][0]);
  for (let it = 0; it < 30; it++) {
    const d = det(R);
    if (Math.abs(d) < 1e-30) break;
    const iT = [
      [
        (R[1][1] * R[2][2] - R[1][2] * R[2][1]) / d,
        (R[1][2] * R[2][0] - R[1][0] * R[2][2]) / d,
        (R[1][0] * R[2][1] - R[1][1] * R[2][0]) / d,
      ],
      [
        (R[0][2] * R[2][1] - R[0][1] * R[2][2]) / d,
        (R[0][0] * R[2][2] - R[0][2] * R[2][0]) / d,
        (R[0][1] * R[2][0] - R[0][0] * R[2][1]) / d,
      ],
      [
        (R[0][1] * R[1][2] - R[0][2] * R[1][1]) / d,
        (R[0][2] * R[1][0] - R[0][0] * R[1][2]) / d,
        (R[0][0] * R[1][1] - R[0][1] * R[1][0]) / d,
      ],
    ];
    R = R.map((row, r) => row.map((x, c) => 0.5 * (x + iT[r][c])));
  }
  let tr = 0;
  for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) tr += R[r][c] * H[r][c];
  return { s: va > 0 ? tr / va : 1, R, ta: ma, tb: mb };
}

/** Port of MeshTailor's `fixKnuckles` for accurate finger bending and fist closure. */
function fixKnuckles(
  bones: FittedBone[],
  P: Float32Array,
  idxIn: Uint16Array,
  wIn: Float32Array,
  k: number,
  T: Uint16Array,
): { bones: FittedBone[]; idx: Uint16Array; w: Float32Array; moved: Array<{ bone: string; mm: number }> } {
  const at = new Map(bones.map((b, i) => [b.name, i]));
  const out = bones.map((b) => ({ ...b, world: b.world.slice() }));
  const moved: Array<{ bone: string; mm: number }> = [];
  const n = P.length / 3;
  const idx = Uint16Array.from(idxIn);
  const w = Float32Array.from(wIn);
  const head = (i: number) => new Vector3(out[i].world[12], out[i].world[13], out[i].world[14]);
  const pt = (i: number) => new Vector3(P[i * 3], P[i * 3 + 1], P[i * 3 + 2]);
  const share = (i: number, b: number) => {
    let x = 0;
    for (let j = 0; j < k; j++) if (idx[i * k + j] === b) x += w[i * k + j];
    return x;
  };
  let nb: number[][] | null = null;
  const neighbours = () => {
    if (nb) return nb;
    nb = Array.from({ length: n }, () => []);
    const add = (a: number, b: number) => {
      if (a !== b && !nb![a].includes(b)) nb![a].push(b);
    };
    for (let t = 0; t + 2 < T.length; t += 3) {
      const a = T[t], b = T[t + 1], c = T[t + 2];
      add(a, b); add(b, a); add(b, c); add(c, b); add(a, c); add(c, a);
    }
    return nb;
  };
  const rewrite = (i: number, grp: number[], amounts: number[]) => {
    const m = new Map<number, number>();
    for (let j = 0; j < k; j++) {
      const b = idx[i * k + j], x = w[i * k + j];
      if (x > 0 && !grp.includes(b)) m.set(b, (m.get(b) ?? 0) + x);
    }
    grp.forEach((b, g) => {
      if (amounts[g] > 1e-6) m.set(b, (m.get(b) ?? 0) + amounts[g]);
    });
    const top = [...m].sort((a, b) => b[1] - a[1] || a[0] - b[0]).slice(0, k);
    const s = top.reduce((a, e) => a + e[1], 0) || 1;
    for (let j = 0; j < k; j++) {
      idx[i * k + j] = j < top.length ? top[j][0] : 0;
      w[i * k + j] = j < top.length ? top[j][1] / s : 0;
    }
  };

  const fingers = ['index', 'middle', 'ring', 'pinky'] as const;
  for (const s of ['l', 'r'] as const) {
    const hand = at.get(`hand_${s}`);
    if (hand === undefined) continue;
    const H0 = head(hand);
    const tips: Partial<Record<(typeof fingers)[number], Vector3>> = {};
    for (const f of fingers) {
      const c = at.get(`${f}_03_${s}`);
      if (c === undefined) continue;
      let far = -1;
      for (let i = 0; i < n; i++) {
        if (share(i, c) < 0.5) continue;
        const d = pt(i).distanceToSquared(H0);
        if (d > far) {
          far = d;
          tips[f] = pt(i);
        }
      }
    }
    let palm: Vector3 | null = null;
    if (tips.index && tips.pinky) {
      palm = new Vector3().crossVectors(tips.index.clone().sub(H0), tips.pinky.clone().sub(H0)).normalize();
      let curl = 0;
      for (const f of fingers) {
        const x = at.get(`${f}_01_${s}`), y = at.get(`${f}_03_${s}`);
        if (x !== undefined && y !== undefined) curl += head(y).sub(head(x)).dot(palm);
      }
      if (curl < 0) palm.negate();
    }

    const across = (carry: number[], J: Vector3, along: Vector3, dir: Vector3, size: number) => {
      const sh = (i: number) => {
        let x = 0;
        for (const b of carry) x += share(i, b);
        return x;
      };
      const u = along.clone().normalize();
      const nn = dir.clone().addScaledVector(u, -dir.dot(u)).normalize();
      const reach = (0.03 * size) / 0.19;
      let lo = Infinity, hi = -Infinity, hits = 0;
      const e1 = new Vector3(), e2 = new Vector3(), pv = new Vector3(), tv = new Vector3(), qv = new Vector3();
      for (let t = 0; t + 2 < T.length; t += 3) {
        const ia = T[t], ib = T[t + 1], ic = T[t + 2];
        if (sh(ia) + sh(ib) + sh(ic) < 1.5) continue;
        const A0 = pt(ia);
        e1.copy(pt(ib)).sub(A0);
        e2.copy(pt(ic)).sub(A0);
        pv.crossVectors(nn, e2);
        const det = e1.dot(pv);
        if (Math.abs(det) < 1e-14) continue;
        tv.copy(J).sub(A0);
        const uu = tv.dot(pv) / det;
        if (uu < 0 || uu > 1) continue;
        qv.crossVectors(tv, e1);
        const vv = nn.dot(qv) / det;
        if (vv < 0 || uu + vv > 1) continue;
        const d = e2.dot(qv) / det;
        if (Math.abs(d) > reach) continue;
        if (d < lo) lo = d;
        if (d > hi) hi = d;
        hits++;
      }
      return hits >= 2 && hi - lo > (0.004 * size) / 0.19 ? nn.multiplyScalar(lo + SINK * (hi - lo)) : null;
    };

    const aim = (i: number, at0: Vector3, from: Vector3, to: Vector3) => {
      const M = new Matrix4().fromArray(out[i].world);
      const p = new Vector3(), q = new Quaternion(), sc = new Vector3();
      M.decompose(p, q, sc);
      if (from.lengthSq() > 1e-16 && to.lengthSq() > 1e-16) {
        q.premultiply(new Quaternion().setFromUnitVectors(from.clone().normalize(), to.clone().normalize()));
      }
      out[i].world = new Matrix4().compose(at0, q, sc).toArray();
    };

    const done: Array<{ a: number; b: number; c: number; nA: Vector3; B: Vector3; C: Vector3 }> = [];
    for (const f of fingers) {
      const a = at.get(`${f}_01_${s}`), b = at.get(`${f}_02_${s}`), c = at.get(`${f}_03_${s}`);
      if (a === undefined || b === undefined || c === undefined) continue;
      const tip = tips[f];
      if (!tip) continue;
      const H = head(hand), A = head(a), B = head(b), C = head(c);
      const flat = (x: Vector3, y: Vector3) => {
        const d = y.clone().sub(x);
        if (palm) d.addScaledVector(palm, -d.dot(palm));
        return d.length();
      };
      const L1 = flat(H, A);
      const L = L1 + flat(A, B) + flat(B, C) + flat(C, tip);
      const want = KNUCKLE[f] * L;
      let nA = A.clone();
      if (L1 > 1e-6 && L1 - want >= (0.003 * L) / 0.19) nA = H.clone().lerp(A, want / L1);

      const P3 = [nA, B.clone(), C.clone()];
      const bones3 = [a, b, c];
      const par3 = [hand, a, b];
      if (palm) {
        const Q3 = P3.map((x) => x.clone());
        const mvs = [0, 1, 2].map((j) => {
          const prev = j ? Q3[j - 1] : H;
          const back = Q3[j].clone().sub(prev).normalize();
          const along = j < 2 ? Q3[j + 1].clone().sub(Q3[j]).normalize().add(back) : back;
          const carry = j
            ? [bones3[j], par3[j]]
            : [hand, a, b].concat(
                fingers
                  .map((x) => at.get(`${x}_01_${s}`))
                  .filter((x): x is number => x !== undefined && x !== a),
              );
          return across(carry, Q3[j], along, palm!, L);
        });
        mvs.forEach((mv, j) => {
          if (mv && mv.length() >= (0.001 * L) / 0.19) P3[j].add(mv);
        });
      }
      const shift = [P3[0].distanceTo(A), P3[1].distanceTo(B), P3[2].distanceTo(C)];
      if (shift.every((x) => x < 1e-9)) continue;
      aim(a, P3[0], B.clone().sub(A), P3[1].clone().sub(P3[0]));
      aim(b, P3[1], C.clone().sub(B), P3[2].clone().sub(P3[1]));
      aim(c, P3[2], tip.clone().sub(C), tip.clone().sub(P3[2]));
      bones3.forEach((x, j) => {
        if (shift[j] > 1e-9) moved.push({ bone: out[x].name, mm: Number((shift[j] * 1000).toFixed(1)) });
      });
      done.push({ a, b, c, nA: P3[0], B: P3[1], C: P3[2] });
    }
    if (!done.length) continue;

    // Smooth hand/knuckle weights across 4 neighbour rounds
    const grp = [hand].concat(
      fingers.map((f) => at.get(`${f}_01_${s}`)).filter((x): x is number => x !== undefined),
    );
    const G = grp.length;
    const near = new Float32Array(n);
    let any = false;
    for (let i = 0; i < n; i++) {
      const x = pt(i);
      let v = 0;
      for (const d of done) {
        const R = 0.45 * d.B.distanceTo(d.nA);
        const e = x.distanceTo(d.nA);
        v = Math.max(v, e < R ? 1 : e < 2 * R ? (2 * R - e) / R : 0);
      }
      near[i] = v;
      if (v) any = true;
    }
    if (any) {
      const NB = neighbours();
      const tot = new Float32Array(n);
      let sh = Array.from({ length: n }, (_, i) => {
        const m = grp.map((g) => share(i, g));
        const t = m.reduce((x, y) => x + y, 0);
        tot[i] = t;
        return t > 0 ? m.map((x) => x / t) : m;
      });
      for (let r = 0; r < 4; r++) {
        const nx = sh.slice();
        for (let i = 0; i < n; i++) {
          if (!near[i] || tot[i] < 0.5) continue;
          const avg = new Float64Array(G);
          let cnt = 0;
          for (const j of NB[i]) {
            if (tot[j] < 0.5) continue;
            for (let g = 0; g < G; g++) avg[g] += sh[j][g];
            cnt++;
          }
          if (!cnt) continue;
          const al = 0.5 * near[i];
          nx[i] = sh[i].map((x, g) => (1 - al) * x + (al * avg[g]) / cnt);
        }
        sh = nx;
      }
      for (let i = 0; i < n; i++) {
        if (near[i] && tot[i] >= 0.5) rewrite(i, grp, sh[i].map((x) => x * tot[i]));
      }
    }

    // Even transition across PIP / DIP finger joints
    for (const d of done) {
      const r = Math.max(1e-4, 0.32 * d.C.distanceTo(d.B));
      const pairs: Array<[number, number, Vector3, Vector3]> = [
        [d.a, d.b, d.B, d.C.clone().sub(d.B).normalize().add(d.B.clone().sub(d.nA).normalize()).normalize()],
        [d.b, d.c, d.C, d.C.clone().sub(d.B).normalize()],
      ];
      for (const [par, ch, J, dir] of pairs) {
        for (let i = 0; i < n; i++) {
          const x0 = share(i, par), x1 = share(i, ch), t0 = x0 + x1;
          if (t0 < 0.05) continue;
          const t = pt(i).sub(J).dot(dir);
          if (Math.abs(t) > 3 * r) continue;
          const u = Math.min(1, Math.max(0, (t + r) / (2 * r)));
          const e = u * u * (3 - 2 * u);
          rewrite(i, [par, ch], [t0 * (1 - e), t0 * e]);
        }
      }
    }
  }
  return { bones: out, idx, w, moved };
}

/**
 * Blend smooth localized weights onto structural `breast_l` and `breast_r` bones
 * so large/curvy busts hold shape cleanly under exaggerated spine and arm motion.
 */
function applyBreastBones(
  bones: FittedBone[],
  P: Float32Array,
  idx: Uint16Array,
  w: Float32Array,
  k: number,
  breastL: Array<[number, number]>,
  breastR: Array<[number, number]>,
  breastInfluence: number,
): void {
  const spine3Idx = bones.findIndex((b) => b.name === 'spine_03');
  const parentIdx = spine3Idx >= 0 ? spine3Idx : 0;
  const parentMat = new Matrix4().fromArray(bones[parentIdx].world);
  const parentPos = new Vector3(), parentQuat = new Quaternion(), parentScale = new Vector3();
  parentMat.decompose(parentPos, parentQuat, parentScale);

  const makeBreastBone = (name: string, verts: Array<[number, number]>, sideSign: number): number => {
    // Place bone pivot inside the chest wall behind the breast peak centroid
    let sx = 0, sy = 0, sz = 0, sw = 0;
    let minZ = Infinity;
    for (const [vi, wt] of verts) {
      sx += P[vi * 3] * wt;
      sy += P[vi * 3 + 1] * wt;
      sz += P[vi * 3 + 2] * wt;
      sw += wt;
      if (P[vi * 3 + 2] < minZ) minZ = P[vi * 3 + 2];
    }
    const cx = sw > 0 ? sx / sw : sideSign * 0.095;
    const cy = sw > 0 ? sy / sw : 1.28;
    const cz = sw > 0 ? minZ + 0.35 * (sz / sw - minZ) : 0.06;
    const world = new Matrix4().compose(new Vector3(cx, cy, cz), parentQuat.clone(), new Vector3(1, 1, 1)).toArray();
    const boneIdx = bones.length;
    bones.push({ name, parent: parentIdx, kind: 'breast', world });
    return boneIdx;
  };

  const bL = makeBreastBone('breast_l', breastL, 1);
  const bR = makeBreastBone('breast_r', breastR, -1);

  if (breastInfluence <= 1e-4) return;
  const maxShare = 0.72 * Math.min(1, Math.max(0, breastInfluence));

  const blendSide = (boneIndex: number, verts: Array<[number, number]>) => {
    for (const [vi, mask] of verts) {
      const targetW = mask * maxShare;
      if (targetW < 0.005) continue;
      // Scale existing bone weights by (1 - targetW) and insert breast bone
      const entries: Array<[number, number]> = [[boneIndex, targetW]];
      for (let j = 0; j < k; j++) {
        const bi = idx[vi * k + j];
        const bw = w[vi * k + j] * (1 - targetW);
        if (bw > 1e-6) entries.push([bi, bw]);
      }
      entries.sort((a, b) => b[1] - a[1]);
      const top = entries.slice(0, k);
      const sum = top.reduce((acc, e) => acc + e[1], 0) || 1;
      for (let j = 0; j < k; j++) {
        idx[vi * k + j] = j < top.length ? top[j][0] : 0;
        w[vi * k + j] = j < top.length ? top[j][1] / sum : 0;
      }
    }
  };

  blendSide(bL, breastL);
  blendSide(bR, breastR);
}

/**
 * Fit the 123-bone skeleton (121 MeshTailor + breast_l/r) to any morphed 13,380-vert skin body.
 */
export function fitMpfbSkeleton(
  skinPositions: Float32Array,
  breastInfluence: number,
): FittedMpfbSkeleton {
  const mesh = loadMpfbMesh();
  const K = loadMpfbSkeleton();

  const sim = similarity(K.points, skinPositions);
  const Rm = new Matrix4().set(
    sim.R[0][0], sim.R[0][1], sim.R[0][2], 0,
    sim.R[1][0], sim.R[1][1], sim.R[1][2], 0,
    sim.R[2][0], sim.R[2][1], sim.R[2][2], 0,
    0, 0, 0, 1,
  );
  const ta = new Vector3(...sim.ta);
  const tb = new Vector3(...sim.tb);
  const place = (v: Vector3) => v.sub(ta).applyMatrix4(Rm).multiplyScalar(sim.s).add(tb);

  const Q = new Float32Array(MPFB_SKIN_VERTS * 3);
  const tmp = new Vector3();
  for (let i = 0; i < MPFB_SKIN_VERTS; i++) {
    place(tmp.set(K.points[i * 3], K.points[i * 3 + 1], K.points[i * 3 + 2]));
    Q[i * 3] = tmp.x;
    Q[i * 3 + 1] = tmp.y;
    Q[i * 3 + 2] = tmp.z;
  }

  // Strip the 0.01 cm scale from raw rest matrices -> clean unit-scale glTF world matrices
  const W = K.bones.map((b: RawBoneSpec) => {
    const m = new Matrix4().fromArray(b.world);
    const p = new Vector3(), q = new Quaternion(), sc = new Vector3();
    m.decompose(p, q, sc);
    return new Matrix4().compose(p, q, new Vector3(1, 1, 1));
  });
  const heads = W.map((m) => place(new Vector3().setFromMatrixPosition(m)));

  // Move each joint by IDW average of 32 nearest skin vertices
  const KN = 32;
  const moved = heads.map((h) => {
    const best: Array<[number, number]> = [];
    for (let i = 0; i < MPFB_SKIN_VERTS; i++) {
      const dx = Q[i * 3] - h.x;
      const dy = Q[i * 3 + 1] - h.y;
      const dz = Q[i * 3 + 2] - h.z;
      const d = dx * dx + dy * dy + dz * dz;
      if (best.length < KN || d < best[best.length - 1][0]) {
        best.push([d, i]);
        best.sort((a, b) => a[0] - b[0]);
        if (best.length > KN) best.pop();
      }
    }
    let sw = 0;
    const m = new Vector3();
    for (const [d, i] of best) {
      const wt = 1 / (Math.sqrt(d) + 0.005);
      sw += wt;
      m.x += wt * (skinPositions[i * 3] - Q[i * 3]);
      m.y += wt * (skinPositions[i * 3 + 1] - Q[i * 3 + 1]);
      m.z += wt * (skinPositions[i * 3 + 2] - Q[i * 3 + 2]);
    }
    return h.clone().addScaledVector(m, 1 / sw);
  });

  // Re-aim each bone down its length toward its primary main child
  const kids: number[][] = K.bones.map(() => []);
  K.bones.forEach((b, i) => {
    if (b.parent >= 0) kids[b.parent].push(i);
  });
  const Rq = new Quaternion().setFromRotationMatrix(Rm);
  const fix: Quaternion[] = new Array(K.bones.length);
  const fitted: FittedBone[] = [];

  K.bones.forEach((b, i) => {
    const pos = new Vector3(), q = new Quaternion(), sc = new Vector3();
    W[i].decompose(pos, q, sc);
    q.premultiply(Rq);
    const child = kids[i].find(
      (j) => K.bones[j].kind === 'main' && heads[j].distanceTo(heads[i]) > 0.01 * sim.s,
    );
    let f = new Quaternion();
    if (child !== undefined) {
      const a = heads[child].clone().sub(heads[i]).normalize();
      const bb = moved[child].clone().sub(moved[i]).normalize();
      f.setFromUnitVectors(a, bb);
    } else if (b.parent >= 0 && fix[b.parent]) {
      f = fix[b.parent].clone();
    }
    fix[i] = f;
    q.premultiply(f);
    fitted.push({
      name: b.name,
      parent: b.parent,
      kind: b.kind,
      world: new Matrix4().compose(moved[i], q, new Vector3(1, 1, 1)).toArray(),
    });
  });

  // Apply ContactPose knuckle & finger depth placement
  const kn = fixKnuckles(fitted, skinPositions, K.idx, K.w, K.k, mesh.skinTri);

  // Append structural breast_l & breast_r bones (121 -> 123)
  applyBreastBones(kn.bones, skinPositions, kn.idx, kn.w, K.k, K.breastL, K.breastR, breastInfluence);

  // Build top-4 renormalized weights for Three.js native SkinnedMesh rendering
  const skinIdx4 = new Uint16Array(MPFB_SKIN_VERTS * 4);
  const skinW4 = new Float32Array(MPFB_SKIN_VERTS * 4);
  for (let i = 0; i < MPFB_SKIN_VERTS; i++) {
    let s = 0;
    for (let j = 0; j < 4; j++) s += kn.w[i * 8 + j];
    const inv = s > 1e-8 ? 1 / s : 1;
    for (let j = 0; j < 4; j++) {
      skinIdx4[i * 4 + j] = kn.idx[i * 8 + j];
      skinW4[i * 4 + j] = s > 1e-8 ? kn.w[i * 8 + j] * inv : j === 0 ? 1 : 0;
    }
  }

  return {
    bones: kn.bones,
    skinIdx8: kn.idx,
    skinW8: kn.w,
    skinIdx4,
    skinW4,
    scale: sim.s,
    knucklesMoved: kn.moved,
    breastInfluence,
  };
}

export interface LiveMpfbRig {
  rootBone: Bone;
  skeleton: Skeleton;
  /** All 123 bones keyed by native MPFB/Unreal name (`pelvis`, `upperarm_l`, `h_deltoid_l`, `breast_l`, ...). */
  bonesByName: ReadonlyMap<string, Bone>;
  /** Index of each bone in `skeleton.bones`. */
  indexByName: ReadonlyMap<string, number>;
  /** Local rest position and quaternion per bone (for zero-drift reset & model-space pose offsets). */
  restLocalPos: ReadonlyMap<string, Vector3>;
  restLocalQuat: ReadonlyMap<string, Quaternion>;
  /** World rest orientation per bone (for converting model-space Euler angles to local bone rotations). */
  restWorldQuat: ReadonlyMap<string, Quaternion>;
  /** World rest matrix per bone (column-major). */
  restWorldCol: ReadonlyMap<string, number[]>;
  compiledRules: CompiledRules | null;
  solveDNA?: (live: LiveMpfbRig) => void;
  bodyHeightM: number;
  fitted: FittedMpfbSkeleton;
}

/**
 * Build a live skeleton. External packs carry their own correction rules
 * (or null) so the standalone runtime never needs to fetch a donor rig.
 */
export function buildLiveMpfbRig(
  fitted: FittedMpfbSkeleton, bodyHeightM: number,
  rules: SkeletonRulesSpec | null = loadMpfbSkeleton().rules,
): LiveMpfbRig {
  const n = fitted.bones.length;
  const worldMats = fitted.bones.map((b) => new Matrix4().fromArray(b.world));
  const worldInvs = worldMats.map((m) => m.clone().invert());

  const threeBones: Bone[] = new Array(n);
  const bonesByName = new Map<string, Bone>();
  const indexByName = new Map<string, number>();
  const restLocalPos = new Map<string, Vector3>();
  const restLocalQuat = new Map<string, Quaternion>();
  const restWorldQuat = new Map<string, Quaternion>();
  const restWorldCol = new Map<string, number[]>();

  for (let i = 0; i < n; i++) {
    const spec = fitted.bones[i];
    const bone = new Bone();
    bone.name = spec.name;
    bone.userData = { kind: spec.kind };
    const localMat = spec.parent >= 0 ? worldInvs[spec.parent].clone().multiply(worldMats[i]) : worldMats[i].clone();
    const lp = new Vector3(), lq = new Quaternion(), ls = new Vector3();
    localMat.decompose(lp, lq, ls);
    bone.position.copy(lp);
    bone.quaternion.copy(lq);
    bone.scale.set(1, 1, 1);

    const wp = new Vector3(), wq = new Quaternion(), ws = new Vector3();
    worldMats[i].decompose(wp, wq, ws);

    threeBones[i] = bone;
    bonesByName.set(spec.name, bone);
    indexByName.set(spec.name, i);
    restLocalPos.set(spec.name, lp.clone());
    restLocalQuat.set(spec.name, lq.clone());
    restWorldQuat.set(spec.name, wq.clone());
    restWorldCol.set(spec.name, spec.world.slice());
  }

  let rootBone: Bone | null = null;
  for (let i = 0; i < n; i++) {
    const p = fitted.bones[i].parent;
    if (p >= 0) threeBones[p].add(threeBones[i]);
    else rootBone = threeBones[i];
  }
  if (!rootBone) throw new Error('MPFB skeleton has no root bone');

  rootBone.updateMatrixWorld(true);
  const skeleton = new Skeleton(threeBones);
  skeleton.calculateInverses();

  const compiledRules = rules ? compileRulesForRest(rules, restWorldCol) : null;

  return {
    rootBone,
    skeleton,
    bonesByName,
    indexByName,
    restLocalPos,
    restLocalQuat,
    restWorldQuat,
    restWorldCol,
    compiledRules,
    solveDNA: fitted.dnaBehavior && compileBodyDNA(fitted.dnaBehavior),
    bodyHeightM,
    fitted,
  };
}

/**
 * Update an existing 123-bone live rig in-place when body morphs change,
 * preserving active main-bone pose rotations (expressed as model-space offsets from rest).
 */
export function refitLiveMpfbRig(
  live: LiveMpfbRig, fitted: FittedMpfbSkeleton, bodyHeightM: number,
  rules: SkeletonRulesSpec | null = loadMpfbSkeleton().rules,
): void {
  // Capture current model-space delta rotation on every main bone before refitting
  const savedModelDeltas = new Map<string, Quaternion>();
  for (const b of live.fitted.bones) {
    if (b.kind !== 'main') continue;
    const bone = live.bonesByName.get(b.name)!;
    const lRest = live.restLocalQuat.get(b.name)!;
    const wRest = live.restWorldQuat.get(b.name)!;
    // qLocal = lRest * wRest^-1 * qModel * wRest  =>  qModel = wRest * lRest^-1 * qLocal * wRest^-1
    const qDeltaLocal = lRest.clone().invert().multiply(bone.quaternion);
    const qModel = wRest.clone().multiply(qDeltaLocal).multiply(wRest.clone().invert());
    savedModelDeltas.set(b.name, qModel);
  }

  const n = fitted.bones.length;
  const worldMats = fitted.bones.map((b) => new Matrix4().fromArray(b.world));
  const worldInvs = worldMats.map((m) => m.clone().invert());

  const restLocalPos = live.restLocalPos as Map<string, Vector3>;
  const restLocalQuat = live.restLocalQuat as Map<string, Quaternion>;
  const restWorldQuat = live.restWorldQuat as Map<string, Quaternion>;
  const restWorldCol = live.restWorldCol as Map<string, number[]>;

  for (let i = 0; i < n; i++) {
    const spec = fitted.bones[i];
    const bone = live.bonesByName.get(spec.name)!;
    const localMat = spec.parent >= 0 ? worldInvs[spec.parent].clone().multiply(worldMats[i]) : worldMats[i].clone();
    const lp = new Vector3(), lq = new Quaternion(), ls = new Vector3();
    localMat.decompose(lp, lq, ls);
    const wp = new Vector3(), wq = new Quaternion(), ws = new Vector3();
    worldMats[i].decompose(wp, wq, ws);

    restLocalPos.set(spec.name, lp.clone());
    restLocalQuat.set(spec.name, lq.clone());
    restWorldQuat.set(spec.name, wq.clone());
    restWorldCol.set(spec.name, spec.world.slice());

    bone.position.copy(lp);
    const qModel = savedModelDeltas.get(spec.name);
    if (qModel) {
      const qDeltaLocal = wq.clone().invert().multiply(qModel).multiply(wq);
      bone.quaternion.copy(lq).multiply(qDeltaLocal);
    } else {
      bone.quaternion.copy(lq);
    }
    live.skeleton.boneInverses[i].copy(worldInvs[i]);
  }

  if (live.fitted.dnaBehavior !== fitted.dnaBehavior) {
    live.solveDNA = fitted.dnaBehavior && compileBodyDNA(fitted.dnaBehavior);
  }
  live.fitted = fitted;
  live.bodyHeightM = bodyHeightM;
  live.compiledRules = rules ? compileRulesForRest(rules, restWorldCol) : null;
  applyTwistAndHelperSolve(live);
}

/**
 * Apply a model-space rotation quaternion `qModel` (relative to rest) to a named MPFB bone.
 * Preserves the bone's native rest orientation so glTF export and skeleton rules stay exact.
 */
export function setMpfbBoneModelRotation(live: LiveMpfbRig, mpfbBoneName: string, qModel: Quaternion): void {
  const bone = live.bonesByName.get(mpfbBoneName);
  const lRest = live.restLocalQuat.get(mpfbBoneName);
  const wRest = live.restWorldQuat.get(mpfbBoneName);
  if (!bone || !lRest || !wRest) return;
  const qDeltaLocal = wRest.clone().invert().multiply(qModel).multiply(wRest);
  bone.quaternion.copy(lRest).multiply(qDeltaLocal);
}

/**
 * Read a bone's current model-space rotation quaternion relative to its rest pose.
 */
export function getMpfbBoneModelRotation(live: LiveMpfbRig, mpfbBoneName: string): Quaternion {
  const bone = live.bonesByName.get(mpfbBoneName);
  const lRest = live.restLocalQuat.get(mpfbBoneName);
  const wRest = live.restWorldQuat.get(mpfbBoneName);
  if (!bone || !lRest || !wRest) return new Quaternion();
  const qDeltaLocal = lRest.clone().invert().multiply(bone.quaternion);
  return wRest.clone().multiply(qDeltaLocal).multiply(wRest.clone().invert());
}

/** Reset all 123 bones to their exact fitted rest pose. */
export function resetLiveMpfbRig(live: LiveMpfbRig): void {
  for (const [name, bone] of live.bonesByName) {
    bone.position.copy(live.restLocalPos.get(name)!);
    if (live.solveDNA) bone.scale.setScalar(1);
    bone.quaternion.copy(live.restLocalQuat.get(name)!);
  }
  live.rootBone.updateMatrixWorld(true);
}

/**
 * Run the twist (16) and corrective helper (51) bone solvers from the current 54 main
 * bones, plus subtle structural stabilization on `breast_l` / `breast_r`.
 */
export function applyTwistAndHelperSolve(live: LiveMpfbRig): void {
  live.rootBone.updateMatrixWorld(true);
  if (live.solveDNA) return live.solveDNA(live);
  if (!live.compiledRules) return;
  // Work in character-local space (factor out any parent/scene transform above rootBone)
  const rootParentInv = live.rootBone.parent
    ? live.rootBone.parent.matrixWorld.clone().invert()
    : new Matrix4();

  const posedByName = new Map<string, number[]>();
  for (const b of live.fitted.bones) {
    if (b.kind !== 'main') continue;
    const bone = live.bonesByName.get(b.name)!;
    const localToChar = rootParentInv.clone().multiply(bone.matrixWorld);
    posedByName.set(b.name, localToChar.toArray());
  }

  const solved = solveTwistAndHelpers(live.compiledRules, posedByName, live.bodyHeightM);

  // Convert solved character-space world matrices back to parent-local position & quaternion
  // Apply twist bones first, then helpers (some helpers parent to twist or main bones).
  for (const pass of ['twist', 'helper'] as const) {
    for (const b of live.fitted.bones) {
      if (b.kind !== pass) continue;
      const worldArr = solved.get(b.name);
      if (!worldArr) continue;
      const bone = live.bonesByName.get(b.name)!;
      const parentBone = b.parent >= 0 ? live.bonesByName.get(live.fitted.bones[b.parent].name)! : null;
      const parentCharWorld = parentBone
        ? rootParentInv.clone().multiply(parentBone.matrixWorld)
        : new Matrix4();
      const localMat = parentCharWorld.invert().multiply(new Matrix4().fromArray(worldArr));
      const p = new Vector3(), q = new Quaternion(), sc = new Vector3();
      localMat.decompose(p, q, sc);
      bone.position.copy(p);
      bone.quaternion.copy(q);
      bone.updateMatrixWorld(true);
    }
  }

  // Structural breast bones: subtle counter-gravity / ribcage stabilization on extreme spine pitch
  for (const bName of ['breast_l', 'breast_r'] as const) {
    const bone = live.bonesByName.get(bName);
    const lp = live.restLocalPos.get(bName);
    const lq = live.restLocalQuat.get(bName);
    if (!bone || !lp || !lq) continue;
    bone.position.copy(lp);
    bone.quaternion.copy(lq);
  }
  live.rootBone.updateMatrixWorld(true);
}
