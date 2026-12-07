/**
 * Strict TypeScript port of MeshTailor's twist and helper bone solver
 * (`tools/skeleton_rules.py`, MIT license).
 *
 * Given posed world matrices for the 54 main bones, deterministically computes
 * the 16 limb twist bones and 51 corrective helper bones every frame/pose so
 * broad shoulders, elbows, forearms, hips, and knees deform cleanly without
 * collapsing.
 */
import type { SkeletonRulesSpec, TwistRuleEntry } from './pack-reader';

type Mat3 = [number, number, number, number, number, number, number, number, number]; // row-major 3x3
type Mat4 = number[]; // row-major 4x4 (16 elements)
type Vec3 = [number, number, number];

// Frame conversion C: rules frame (+X front, +Y left, +Z up) -> glTF frame (+X left, +Y up, +Z front)
// C = [[0,1,0],[0,0,1],[1,0,0]], C^T = [[0,0,1],[1,0,0],[0,1,0]]
const C3: Mat3 = [0, 1, 0, 0, 0, 1, 1, 0, 0];
const CT3: Mat3 = [0, 0, 1, 1, 0, 0, 0, 1, 0];

function mul3(A: Mat3, B: Mat3): Mat3 {
  return [
    A[0] * B[0] + A[1] * B[3] + A[2] * B[6],
    A[0] * B[1] + A[1] * B[4] + A[2] * B[7],
    A[0] * B[2] + A[1] * B[5] + A[2] * B[8],
    A[3] * B[0] + A[4] * B[3] + A[5] * B[6],
    A[3] * B[1] + A[4] * B[4] + A[5] * B[7],
    A[3] * B[2] + A[4] * B[5] + A[5] * B[8],
    A[6] * B[0] + A[7] * B[3] + A[8] * B[6],
    A[6] * B[1] + A[7] * B[4] + A[8] * B[7],
    A[6] * B[2] + A[7] * B[5] + A[8] * B[8],
  ];
}

function transpose3(A: Mat3): Mat3 {
  return [A[0], A[3], A[6], A[1], A[4], A[7], A[2], A[5], A[8]];
}

function mul3v(A: Mat3, v: Vec3): Vec3 {
  return [
    A[0] * v[0] + A[1] * v[1] + A[2] * v[2],
    A[3] * v[0] + A[4] * v[1] + A[5] * v[2],
    A[6] * v[0] + A[7] * v[1] + A[8] * v[2],
  ];
}

function mul4(A: Mat4, B: Mat4): Mat4 {
  const out = new Array<number>(16).fill(0);
  for (let r = 0; r < 4; r++) {
    for (let c = 0; c < 4; c++) {
      out[r * 4 + c] =
        A[r * 4] * B[c] +
        A[r * 4 + 1] * B[4 + c] +
        A[r * 4 + 2] * B[8 + c] +
        A[r * 4 + 3] * B[12 + c];
    }
  }
  return out;
}

function inv4Affine(M: Mat4): Mat4 {
  const a00 = M[0], a01 = M[1], a02 = M[2], tx = M[3];
  const a10 = M[4], a11 = M[5], a12 = M[6], ty = M[7];
  const a20 = M[8], a21 = M[9], a22 = M[10], tz = M[11];
  const c00 = a11 * a22 - a12 * a21;
  const c01 = -(a10 * a22 - a12 * a20);
  const c02 = a10 * a21 - a11 * a20;
  const c10 = -(a01 * a22 - a02 * a21);
  const c11 = a00 * a22 - a02 * a20;
  const c12 = -(a00 * a21 - a01 * a20);
  const c20 = a01 * a12 - a02 * a11;
  const c21 = -(a00 * a12 - a02 * a10);
  const c22 = a00 * a11 - a01 * a10;
  const det = a00 * c00 + a01 * c01 + a02 * c02 || 1e-30;
  const inv = 1 / det;
  const i00 = c00 * inv, i01 = c10 * inv, i02 = c20 * inv;
  const i10 = c01 * inv, i11 = c11 * inv, i12 = c21 * inv;
  const i20 = c02 * inv, i21 = c12 * inv, i22 = c22 * inv;
  return [
    i00, i01, i02, -(i00 * tx + i01 * ty + i02 * tz),
    i10, i11, i12, -(i10 * tx + i11 * ty + i12 * tz),
    i20, i21, i22, -(i20 * tx + i21 * ty + i22 * tz),
    0, 0, 0, 1,
  ];
}

function flat3(m: number[][]): Mat3 {
  return [m[0][0], m[0][1], m[0][2], m[1][0], m[1][1], m[1][2], m[2][0], m[2][1], m[2][2]];
}

function rotx(a: number): Mat3 {
  const c = Math.cos(a), s = Math.sin(a);
  return [1, 0, 0, 0, c, -s, 0, s, c];
}

function wrap(a: number): number {
  let x = (a + Math.PI) % (2 * Math.PI);
  if (x < 0) x += 2 * Math.PI;
  return x - Math.PI;
}

function rodrigues(rx: number, ry: number, rz: number): Mat3 {
  const th = Math.hypot(rx, ry, rz);
  if (th < 1e-12) return [1, 0, 0, 0, 1, 0, 0, 0, 1];
  const kx = rx / th, ky = ry / th, kz = rz / th;
  const s = Math.sin(th), c1 = 1 - Math.cos(th);
  const K: Mat3 = [0, -kz, ky, kz, 0, -kx, -ky, kx, 0];
  const K2 = mul3(K, K);
  return [
    1 + s * K[0] + c1 * K2[0], s * K[1] + c1 * K2[1], s * K[2] + c1 * K2[2],
    s * K[3] + c1 * K2[3], 1 + s * K[4] + c1 * K2[4], s * K[5] + c1 * K2[5],
    s * K[6] + c1 * K2[6], s * K[7] + c1 * K2[7], 1 + s * K[8] + c1 * K2[8],
  ];
}

function swingTwistAngle(Dseg: Mat3, Doth: Mat3, axis: Vec3): number {
  // Relative rotation in world frame: R_rel = D_oth^T @ D_seg
  const R = mul3(transpose3(Doth), Dseg);
  // Posed axis direction u1 = R * u0
  const u0 = axis;
  const u1 = mul3v(R, u0);
  // Shortest-arc swing rotation from u0 -> u1 (zero twist)
  const dot = Math.max(-1, Math.min(1, u0[0] * u1[0] + u0[1] * u1[1] + u0[2] * u1[2]));
  let Rswing: Mat3;
  if (dot > 0.999999) {
    Rswing = [1, 0, 0, 0, 1, 0, 0, 0, 1];
  } else if (dot < -0.999999) {
    // Near 180 deg swing: fall back to 0 twist to avoid singularity
    return 0;
  } else {
    const cx = u0[1] * u1[2] - u0[2] * u1[1];
    const cy = u0[2] * u1[0] - u0[0] * u1[2];
    const cz = u0[0] * u1[1] - u0[1] * u1[0];
    const cl = Math.hypot(cx, cy, cz) || 1;
    const ang = Math.acos(dot);
    Rswing = rodrigues((cx / cl) * ang, (cy / cl) * ang, (cz / cl) * ang);
  }
  // Pure axial twist: R_twist = R_swing^T @ R
  const Rt = mul3(transpose3(Rswing), R);
  // Extract signed angle around u0 using orthonormal basis (v1, v2) perpendicular to u0
  const ref: Vec3 = Math.abs(u0[0]) < 0.8 ? [1, 0, 0] : [0, 1, 0];
  let vx = ref[0] - (ref[0] * u0[0] + ref[1] * u0[1] + ref[2] * u0[2]) * u0[0];
  let vy = ref[1] - (ref[0] * u0[0] + ref[1] * u0[1] + ref[2] * u0[2]) * u0[1];
  let vz = ref[2] - (ref[0] * u0[0] + ref[1] * u0[1] + ref[2] * u0[2]) * u0[2];
  const vl = Math.hypot(vx, vy, vz) || 1;
  vx /= vl; vy /= vl; vz /= vl;
  const wx = u0[1] * vz - u0[2] * vy;
  const wy = u0[2] * vx - u0[0] * vz;
  const wz = u0[0] * vy - u0[1] * vx;
  const tv = mul3v(Rt, [vx, vy, vz]);
  const cosA = tv[0] * vx + tv[1] * vy + tv[2] * vz;
  const sinA = tv[0] * wx + tv[1] * wy + tv[2] * wz;
  return Math.atan2(sinA, cosA);
}

function rollSingle(r: TwistRuleEntry, Dseg: Mat3, Doth: Mat3): [number, number] {
  const A = flat3(r.A), B = flat3(r.B);
  const AT = transpose3(A);
  if (r.kind === 'root') {
    // Use gimbal-free swing-twist decomposition around the limb's rest longitudinal axis (column 0 of B)
    // so overhead arm raises / high leg kicks never suffer Euler gimbal-lock candy-wrapper twist!
    const axis: Vec3 = [B[0], B[3], B[6]];
    return [swingTwistAngle(Dseg, Doth, axis), 1];
  }
  const M = mul3(AT, mul3(mul3(transpose3(Dseg), Doth), B));
  if (r.kind === 'wrist') {
    return [Math.atan2(M[7], M[4]), Math.hypot(M[7], M[4])];
  }
  // ankle
  const p = r.p!;
  const q: Vec3 = [M[0], M[3], M[6]];
  const Rr = Math.hypot(p[0], p[1]) || 1e-12;
  const dl = Math.atan2(p[1], p[0]);
  const b = Math.acos(Math.max(-1, Math.min(1, q[0] / Rr))) - dl;
  const vy = p[0] * Math.sin(b) + p[1] * Math.cos(b);
  const vz = p[2];
  return [wrap(Math.atan2(q[2], q[1]) - Math.atan2(vz, vy)), Math.hypot(q[2], q[1])];
}

/**
 * Convert a glTF column-major 4x4 matrix (Y-up, scale 1) into rules row-major 4x4
 * (Z-up, 0.01 scale on 3x3).
 */
export function gltfColToRulesRow(col: readonly number[]): Mat4 {
  // Convert column-major glTF matrix Mg to row-major, then compute C4^T @ Mg @ diag(0.01,0.01,0.01,1)
  const R: Mat3 = [
    col[0] * 0.01, col[4] * 0.01, col[8] * 0.01,
    col[1] * 0.01, col[5] * 0.01, col[9] * 0.01,
    col[2] * 0.01, col[6] * 0.01, col[10] * 0.01,
  ];
  const CR = mul3(CT3, R);
  const t = mul3v(CT3, [col[12], col[13], col[14]]);
  return [
    CR[0], CR[1], CR[2], t[0],
    CR[3], CR[4], CR[5], t[1],
    CR[6], CR[7], CR[8], t[2],
    0, 0, 0, 1,
  ];
}

/**
 * Convert a rules row-major 4x4 matrix (Z-up, 0.01 scale) back to glTF column-major 4x4
 * (Y-up, scale 1).
 */
export function rulesRowToGltfCol(Mr: Mat4): number[] {
  const R: Mat3 = [
    Mr[0] * 100, Mr[1] * 100, Mr[2] * 100,
    Mr[4] * 100, Mr[5] * 100, Mr[6] * 100,
    Mr[8] * 100, Mr[9] * 100, Mr[10] * 100,
  ];
  const CR = mul3(C3, R);
  const t = mul3v(C3, [Mr[3], Mr[7], Mr[11]]);
  // Column-major
  return [
    CR[0], CR[3], CR[6], 0,
    CR[1], CR[4], CR[7], 0,
    CR[2], CR[5], CR[8], 0,
    t[0], t[1], t[2], 1,
  ];
}

export interface CompiledRules {
  nameToIndex: ReadonlyMap<string, number>;
  restRules: Mat4[];
  restInvRules: Mat4[];
  rules: SkeletonRulesSpec;
}

/**
 * Bind `skeleton_rules` to a specific fitted body's rest matrices (in glTF column-major,
 * scale 1, metres). Call once whenever the body shape changes.
 */
export function compileRulesForRest(
  rules: SkeletonRulesSpec,
  fittedGltfRestByName: ReadonlyMap<string, readonly number[]>,
): CompiledRules {
  const nameToIndex = new Map<string, number>();
  const restRules: Mat4[] = [];
  const restInvRules: Mat4[] = [];
  for (let i = 0; i < rules.bones.length; i++) {
    const b = rules.bones[i];
    nameToIndex.set(b.name, i);
    const gltfCol = fittedGltfRestByName.get(b.name);
    const mr: Mat4 = gltfCol
      ? gltfColToRulesRow(gltfCol)
      : [
          b.rest[0][0], b.rest[0][1], b.rest[0][2], b.rest[0][3],
          b.rest[1][0], b.rest[1][1], b.rest[1][2], b.rest[1][3],
          b.rest[2][0], b.rest[2][1], b.rest[2][2], b.rest[2][3],
          b.rest[3][0], b.rest[3][1], b.rest[3][2], b.rest[3][3],
        ];
    restRules.push(mr);
    restInvRules.push(inv4Affine(mr));
  }
  return { nameToIndex, restRules, restInvRules, rules };
}

function extractTurns(G: Mat4[], compiled: CompiledRules): { D: Mat3[]; Mall: Mat4[] } {
  const D: Mat3[] = new Array(G.length);
  const Mall: Mat4[] = new Array(G.length);
  for (let i = 0; i < G.length; i++) {
    const M = mul4(G[i], compiled.restInvRules[i]);
    Mall[i] = M;
    D[i] = [M[0], M[1], M[2], M[4], M[5], M[6], M[8], M[9], M[10]];
  }
  return { D, Mall };
}

/**
 * Evaluate the 16 twist bones and 51 helper bones for a single posed frame.
 * `posedGltfByName` provides current posed world matrices (column-major, scale 1)
 * for the 54 main bones. Returns computed world matrices (column-major, scale 1)
 * for all 67 driven (twist + helper) bones.
 */
export function solveTwistAndHelpers(
  compiled: CompiledRules,
  posedGltfByName: ReadonlyMap<string, readonly number[]>,
  bodyHeightM: number,
): Map<string, number[]> {
  const { nameToIndex, restRules, rules } = compiled;
  const n = rules.bones.length;
  const G: Mat4[] = new Array(n);
  for (let i = 0; i < n; i++) {
    const col = posedGltfByName.get(rules.bones[i].name);
    G[i] = col ? gltfColToRulesRow(col) : restRules[i].slice();
  }

  // Pass 1: 16 Twist bones
  const t1 = extractTurns(G, compiled);
  for (const [bName, r] of Object.entries(rules.twist_rule)) {
    const bi = nameToIndex.get(bName);
    const oi = nameToIndex.get(r.other);
    if (bi === undefined || oi === undefined) continue;
    const sep = bName.lastIndexOf('_');
    const seg = bName.slice(0, sep);
    const side = bName.slice(sep + 1);
    const [a, q] = rollSingle(r, t1.D[bi], t1.D[oi]);
    const da = r.kind === 'root' ? wrap(a) : q >= 0.1 ? wrap(a - r.a0) : 0;
    const M = t1.Mall[bi];
    const MR: Mat3 = [M[0], M[1], M[2], M[4], M[5], M[6], M[8], M[9], M[10]];
    const Mp: Vec3 = [M[3], M[7], M[11]];
    const Bl = flat3(r.kind === 'root' ? r.B : r.Bl!);
    const BlT = transpose3(Bl);

    for (let k = 1; k <= 2; k++) {
      const ti = nameToIndex.get(`${seg}_twist_0${k}_${side}`);
      if (ti === undefined) continue;
      const f = r.shares[k - 1];
      const angle = (r.kind === 'root' ? -f : f) * da;
      const Rt = mul3(t1.D[bi], mul3(Bl, mul3(rotx(angle), BlT)));
      const c: Vec3 = [restRules[ti][3], restRules[ti][7], restRules[ti][11]];
      const Mc = mul3v(MR, c);
      const Rtc = mul3v(Rt, c);
      const Mt: Mat4 = [
        Rt[0], Rt[1], Rt[2], Mc[0] + Mp[0] - Rtc[0],
        Rt[3], Rt[4], Rt[5], Mc[1] + Mp[1] - Rtc[1],
        Rt[6], Rt[7], Rt[8], Mc[2] + Mp[2] - Rtc[2],
        0, 0, 0, 1,
      ];
      G[ti] = mul4(Mt, restRules[ti]);
    }
  }

  // Pass 2: 51 Helper bones
  const t2 = extractTurns(G, compiled);
  const tscale = (rules.tscale * bodyHeightM) / rules.reference_height_m;
  for (const h of rules.helpers) {
    const hi = nameToIndex.get(h.name);
    const pi = nameToIndex.get(h.parent);
    if (hi === undefined || pi === undefined) continue;

    const F: number[] = [];
    for (const [driverName, refName] of h.drivers) {
      const di = nameToIndex.get(driverName);
      const ri = nameToIndex.get(refName);
      if (di === undefined || ri === undefined) continue;
      const Rr = mul3(transpose3(t2.D[ri]), t2.D[di]);
      // First two columns minus identity [1,0,0, 0,1,0]
      const x = [Rr[0] - 1, Rr[3], Rr[6], Rr[1], Rr[4] - 1, Rr[7]];
      for (let j = 0; j < 6; j++) F.push(x[j]);
      for (let j = 0; j < 6; j++) F.push(x[j] * x[j]);
    }

    const o = [0, 0, 0, 0, 0, 0];
    for (let row = 0; row < 6; row++) {
      let s = 0;
      const Arow = h.A[row];
      for (let col = 0; col < F.length; col++) s += F[col] * Arow[col];
      o[row] = s;
    }

    // Softly bound helper rotation and shift so quadratic polynomial extrapolation
    // never blows up on extreme/heroic poses outside the training envelope.
    const rotMag = Math.hypot(o[0], o[1], o[2]);
    const maxRot = 0.42; // ~24 deg max corrective helper rotation
    const rotScale = rotMag > maxRot ? (maxRot * Math.tanh(rotMag / maxRot)) / rotMag : 1;
    const R = rodrigues(o[0] * rotScale, o[1] * rotScale, o[2] * rotScale);
    let tx = o[3] * tscale, ty = o[4] * tscale, tz = o[5] * tscale;
    const tMag = Math.hypot(tx, ty, tz);
    const maxShift = 0.024 * (bodyHeightM / rules.reference_height_m); // 24 mm max corrective skin slide
    if (tMag > maxShift) {
      const s = (maxShift * Math.tanh(tMag / maxShift)) / tMag;
      tx *= s; ty *= s; tz *= s;
    }
    const tv: Vec3 = [tx, ty, tz];
    const c: Vec3 = [restRules[hi][3], restRules[hi][7], restRules[hi][11]];
    const Rc = mul3v(R, c);
    const localShift: Vec3 = [c[0] + tv[0] - Rc[0], c[1] + tv[1] - Rc[1], c[2] + tv[2] - Rc[2]];
    const Dp = t2.D[pi];
    const pShift = mul3v(Dp, localShift);
    const Rh = mul3(Dp, R);
    const Mh: Mat4 = [
      Rh[0], Rh[1], Rh[2], pShift[0] + t2.Mall[pi][3],
      Rh[3], Rh[4], Rh[5], pShift[1] + t2.Mall[pi][7],
      Rh[6], Rh[7], Rh[8], pShift[2] + t2.Mall[pi][11],
      0, 0, 0, 1,
    ];
    G[hi] = mul4(Mh, restRules[hi]);
  }

  const out = new Map<string, number[]>();
  for (let i = 0; i < n; i++) {
    const b = rules.bones[i];
    if (b.kind !== 'main') {
      out.set(b.name, rulesRowToGltfCol(G[i]));
    }
  }
  return out;
}
