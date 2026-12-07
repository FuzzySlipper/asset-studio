/**
 * Simplified pose-guide surface builder (`surfaceMode: 'mannequin' | 'stick'`).
 *
 * Builds featureless matte-clay artist mannequin primitives or a minimal
 * stick-figure armature directly from the live posed skeleton and measured
 * body proportions. Shares 100% of bone pivots, limb lengths, hand curl, and
 * camera framing with the full anatomical surface so Pass 1 pose-setting
 * renders stay locked to Pass 2 character fitting with zero drift.
 */

import {
  BufferAttribute,
  BufferGeometry,
  Group,
  Mesh,
  MeshStandardMaterial,
  SkinnedMesh,
  Vector3,
} from 'three';
import type { Anatomy } from '../anatomy';
import type { MorphEvaluation } from '../kernel/types';
import { loadMpfbMesh } from '../kernel/pack-reader';
import { makeMaterials, makePalette } from '../palette';
import {
  FINGERS,
  SIDES,
  fingerBone,
  type BoneId,
  type FingerId,
} from '../rig/bones';
import { IDENTITY_BIND_MATRIX, type BuiltSkeleton } from '../rig/skeleton';
import type { HumanQuality, Surfaces } from '../surfaces';

export type GuideSurfaceMode = 'mannequin' | 'stick';

interface MeasuredBodyRadii {
  headCenter: Vector3;
  headRx: number;
  headRy: number;
  headRz: number;
  neckR: number;
  chestRx: number;
  chestRz: number;
  chestCenterZ: number;
  waistRx: number;
  waistRz: number;
  waistCenterZ: number;
  hipRx: number;
  hipRz: number;
  hipCenterZ: number;
  upperarmR: number;
  forearmR: number;
  wristR: number;
  thighR: number;
  kneeR: number;
  shinR: number;
  ankleR: number;
  footHalfW: number;
  soleY: number;
}

class PrimitiveAccumulator {
  readonly pos: number[] = [];
  readonly norm: number[] = [];
  readonly uv: number[] = [];
  readonly idx: number[] = [];
  readonly skinIdx: number[] = [];
  readonly skinW: number[] = [];

  private pushVert(
    x: number, y: number, z: number,
    nx: number, ny: number, nz: number,
    u: number, v: number,
    boneIdx: number,
  ): number {
    const id = this.pos.length / 3;
    const nl = Math.hypot(nx, ny, nz) || 1;
    this.pos.push(x, y, z);
    this.norm.push(nx / nl, ny / nl, nz / nl);
    this.uv.push(u, v);
    this.skinIdx.push(boneIdx, 0, 0, 0);
    this.skinW.push(1, 0, 0, 0);
    return id;
  }

  /**
   * Closed ellipsoid with optional jaw taper (`lowerTaper < 1` narrows the
   * bottom hemisphere into a clean featureless mannequin egg head).
   */
  addEllipsoid(
    center: Vector3,
    rx: number,
    ry: number,
    rz: number,
    boneIdx: number,
    segU: number,
    segV: number,
    lowerTaper = 1.0,
    axisX?: Vector3,
    axisY?: Vector3,
    axisZ?: Vector3,
  ): void {
    const ax = axisX ?? new Vector3(1, 0, 0);
    const ay = axisY ?? new Vector3(0, 1, 0);
    const az = axisZ ?? new Vector3(0, 0, 1);

    const pBot = this.pushVert(
      center.x - ay.x * ry,
      center.y - ay.y * ry,
      center.z - ay.z * ry,
      -ay.x, -ay.y, -ay.z,
      0.5, 0,
      boneIdx,
    );

    const ringStarts: number[] = [];
    for (let iv = 1; iv < segV; iv++) {
      const phi = -Math.PI * 0.5 + (iv / segV) * Math.PI;
      const sinP = Math.sin(phi);
      const cosP = Math.cos(phi);
      // Smoothly taper lower half (sinP < 0) for subtle egg/jaw silhouette
      const taper = sinP < 0 ? 1 - (1 - lowerTaper) * (-sinP) * (-sinP) : 1;
      const rux = rx * taper;
      const ruz = rz * taper;
      const start = this.pos.length / 3;
      ringStarts.push(start);
      for (let iu = 0; iu < segU; iu++) {
        const theta = (iu / segU) * Math.PI * 2;
        const ct = Math.cos(theta);
        const st = Math.sin(theta);
        const lx = cosP * ct * rux;
        const ly = sinP * ry;
        const lz = cosP * st * ruz;
        const px = center.x + ax.x * lx + ay.x * ly + az.x * lz;
        const py = center.y + ax.y * lx + ay.y * ly + az.y * lz;
        const pz = center.z + ax.z * lx + ay.z * ly + az.z * lz;
        const nxl = (cosP * ct) / Math.max(1e-5, rux);
        const nyl = sinP / Math.max(1e-5, ry);
        const nzl = (cosP * st) / Math.max(1e-5, ruz);
        const nx = ax.x * nxl + ay.x * nyl + az.x * nzl;
        const ny = ax.y * nxl + ay.y * nyl + az.y * nzl;
        const nz = ax.z * nxl + ay.z * nyl + az.z * nzl;
        this.pushVert(px, py, pz, nx, ny, nz, iu / segU, iv / segV, boneIdx);
      }
    }

    const pTop = this.pushVert(
      center.x + ay.x * ry,
      center.y + ay.y * ry,
      center.z + ay.z * ry,
      ay.x, ay.y, ay.z,
      0.5, 1,
      boneIdx,
    );

    // Bottom cap (outward normal along -ay)
    const r0 = ringStarts[0];
    for (let iu = 0; iu < segU; iu++) {
      const nIu = (iu + 1) % segU;
      this.idx.push(pBot, r0 + iu, r0 + nIu);
    }
    // Middle quads: note with ax=X, ay=Y, az=Z: (+theta) x (+phi) points inward if using cos*X + sin*Z!
    // Check: at theta=0, phi=0: dP/dtheta = +Z, dP/dphi = +Y, (+Z) x (+Y) = -X (inward!).
    // Therefore outward CCW is (+phi) x (+theta) => (a, c, d), (a, d, b)!
    for (let ir = 0; ir < ringStarts.length - 1; ir++) {
      const a0 = ringStarts[ir];
      const b0 = ringStarts[ir + 1];
      for (let iu = 0; iu < segU; iu++) {
        const nIu = (iu + 1) % segU;
        const a = a0 + iu;
        const b = a0 + nIu;
        const c = b0 + iu;
        const d = b0 + nIu;
        this.idx.push(a, c, d, a, d, b);
      }
    }
    // Top cap (outward normal along +ay)
    const rLast = ringStarts[ringStarts.length - 1];
    for (let iu = 0; iu < segU; iu++) {
      const nIu = (iu + 1) % segU;
      this.idx.push(rLast + iu, pTop, rLast + nIu);
    }
  }

  /**
   * Closed tapered elliptical capsule along `a -> b` with hemispherical caps
   * at both ends. Strictly outward-CCW wound with zero degenerate triangles.
   */
  addEllipticalCapsule(
    a: Vector3,
    b: Vector3,
    rxA: number,
    rzA: number,
    rxB: number,
    rzB: number,
    boneIdx: number,
    segU: number,
    segCap: number,
    hintFwd?: Vector3,
    capScale = 1.0,
  ): void {
    const T = b.clone().sub(a);
    const len = T.length();
    if (len < 1e-5) {
      this.addEllipsoid(a, (rxA + rxB) * 0.5, (rxA + rxB) * 0.5 * capScale, (rzA + rzB) * 0.5, boneIdx, segU, Math.max(6, segCap * 2));
      return;
    }
    T.divideScalar(len);

    const ref = hintFwd && Math.abs(hintFwd.dot(T)) < 0.92
      ? hintFwd.clone()
      : Math.abs(T.z) < 0.9
        ? new Vector3(0, 0, 1)
        : new Vector3(1, 0, 0);
    const U = new Vector3().crossVectors(T, ref).normalize();
    const V = new Vector3().crossVectors(U, T).normalize();

    const rCapA = (rxA + rzA) * 0.5 * capScale;
    const rCapB = (rxB + rzB) * 0.5 * capScale;

    // Build profile stations: bottom hemisphere -> cylinder shaft -> top hemisphere
    interface RingSpec {
      center: Vector3;
      rx: number;
      rz: number;
      nyAxis: number; // normal component along T
      nrScale: number; // radial normal weight
      vCoord: number;
    }
    const rings: RingSpec[] = [];
    for (let i = 1; i <= segCap; i++) {
      const ang = -Math.PI * 0.5 + (i / segCap) * (Math.PI * 0.5);
      const s = Math.sin(ang);
      const c = Math.cos(ang);
      rings.push({
        center: a.clone().addScaledVector(T, s * rCapA),
        rx: rxA * c,
        rz: rzA * c,
        nyAxis: s,
        nrScale: c,
        vCoord: (i / segCap) * 0.2,
      });
    }
    // Mid-shaft ring for smooth shading & clean aspect ratio
    const nShaft = 2;
    for (let i = 1; i < nShaft; i++) {
      const f = i / nShaft;
      rings.push({
        center: a.clone().lerp(b, f),
        rx: rxA + (rxB - rxA) * f,
        rz: rzA + (rzB - rzA) * f,
        nyAxis: (rxA - rxB) / Math.max(1e-4, len),
        nrScale: 1,
        vCoord: 0.2 + f * 0.6,
      });
    }
    for (let i = 0; i < segCap; i++) {
      const ang = (i / segCap) * (Math.PI * 0.5);
      const s = Math.sin(ang);
      const c = Math.cos(ang);
      rings.push({
        center: b.clone().addScaledVector(T, s * rCapB),
        rx: rxB * c,
        rz: rzB * c,
        nyAxis: s,
        nrScale: c,
        vCoord: 0.8 + (i / segCap) * 0.2,
      });
    }

    const pBot = this.pushVert(
      a.x - T.x * rCapA,
      a.y - T.y * rCapA,
      a.z - T.z * rCapA,
      -T.x, -T.y, -T.z,
      0.5, 0,
      boneIdx,
    );

    const ringStarts: number[] = [];
    for (const ring of rings) {
      const start = this.pos.length / 3;
      ringStarts.push(start);
      for (let iu = 0; iu < segU; iu++) {
        const theta = (iu / segU) * Math.PI * 2;
        const ct = Math.cos(theta);
        const st = Math.sin(theta);
        const px = ring.center.x + U.x * (ct * ring.rx) + V.x * (st * ring.rz);
        const py = ring.center.y + U.y * (ct * ring.rx) + V.y * (st * ring.rz);
        const pz = ring.center.z + U.z * (ct * ring.rx) + V.z * (st * ring.rz);
        const nu = (ct / Math.max(1e-5, ring.rx || 1)) * ring.nrScale * Math.max(ring.rx, ring.rz, 1e-4);
        const nv = (st / Math.max(1e-5, ring.rz || 1)) * ring.nrScale * Math.max(ring.rx, ring.rz, 1e-4);
        const nx = U.x * nu + V.x * nv + T.x * ring.nyAxis;
        const ny = U.y * nu + V.y * nv + T.y * ring.nyAxis;
        const nz = U.z * nu + V.z * nv + T.z * ring.nyAxis;
        this.pushVert(px, py, pz, nx, ny, nz, iu / segU, ring.vCoord, boneIdx);
      }
    }

    const pTop = this.pushVert(
      b.x + T.x * rCapB,
      b.y + T.y * rCapB,
      b.z + T.z * rCapB,
      T.x, T.y, T.z,
      0.5, 1,
      boneIdx,
    );

    // Same winding check as addEllipsoid: U=+X, T=+Y, V=+Z => outward CCW is (+T) x (+theta)
    const r0 = ringStarts[0];
    for (let iu = 0; iu < segU; iu++) {
      const nIu = (iu + 1) % segU;
      this.idx.push(pBot, r0 + iu, r0 + nIu);
    }
    for (let ir = 0; ir < ringStarts.length - 1; ir++) {
      const a0 = ringStarts[ir];
      const b0 = ringStarts[ir + 1];
      for (let iu = 0; iu < segU; iu++) {
        const nIu = (iu + 1) % segU;
        const ia = a0 + iu;
        const ib = a0 + nIu;
        const ic = b0 + iu;
        const id = b0 + nIu;
        this.idx.push(ia, ic, id, ia, id, ib);
      }
    }
    const rLast = ringStarts[ringStarts.length - 1];
    for (let iu = 0; iu < segU; iu++) {
      const nIu = (iu + 1) % segU;
      this.idx.push(rLast + iu, pTop, rLast + nIu);
    }
  }

  addCapsule(
    a: Vector3,
    b: Vector3,
    rA: number,
    rB: number,
    boneIdx: number,
    segU: number,
    segCap: number,
  ): void {
    this.addEllipticalCapsule(a, b, rA, rA, rB, rB, boneIdx, segU, segCap);
  }

  /**
   * Flat-soled rounded foot wedge resting cleanly on `y = soleY`, oriented
   * from heel through ankle to toe tip.
   */
  addFlatFoot(
    heel: Vector3,
    toe: Vector3,
    soleY: number,
    halfW: number,
    heelHeight: number,
    toeHeight: number,
    boneIdx: number,
    segU: number,
  ): void {
    const dir = new Vector3(toe.x - heel.x, 0, toe.z - heel.z);
    const len = dir.length();
    if (len < 1e-4) dir.set(0, 0, 1);
    else dir.divideScalar(len);
    const lat = new Vector3(dir.z, 0, -dir.x); // perpendicular in XZ plane

    // Cross-section stations along foot length [0..1]
    const stations: Array<{ f: number; hw: number; h: number }> = [
      { f: 0.0, hw: halfW * 0.62, h: heelHeight * 0.65 },
      { f: 0.14, hw: halfW * 0.84, h: heelHeight },
      { f: 0.45, hw: halfW * 0.90, h: heelHeight * 0.80 },
      { f: 0.78, hw: halfW * 1.0, h: toeHeight * 1.15 },
      { f: 0.95, hw: halfW * 0.72, h: toeHeight * 0.85 },
      { f: 1.0, hw: halfW * 0.32, h: toeHeight * 0.48 },
    ];

    const ringStarts: number[] = [];
    for (const st of stations) {
      const cx = heel.x + dir.x * (st.f * len);
      const cz = heel.z + dir.z * (st.f * len);
      const start = this.pos.length / 3;
      ringStarts.push(start);
      for (let iu = 0; iu < segU; iu++) {
        // Angle around cross-section: flat bottom at soleY, domed top
        const theta = (iu / segU) * Math.PI * 2;
        const ct = Math.cos(theta);
        const s = Math.sin(theta);
        const ux = ct * st.hw;
        // Bottom half (s <= 0) stays flat on soleY with gentle bevel; top half domes smoothly
        const uy = s >= 0 ? soleY + s * st.h : soleY + Math.max(0, (1 + s) * 0.08 * st.h);
        const px = cx + lat.x * ux;
        const pz = cz + lat.z * ux;
        const nx = lat.x * ct;
        const ny = s >= 0 ? s : -1;
        const nz = lat.z * ct;
        this.pushVert(px, uy, pz, nx, ny, nz, iu / segU, st.f, boneIdx);
      }
    }

    // Back heel cap center & front toe cap center
    const pHeel = this.pushVert(
      heel.x - dir.x * 0.008,
      soleY + heelHeight * 0.34,
      heel.z - dir.z * 0.008,
      -dir.x, 0, -dir.z,
      0.5, 0,
      boneIdx,
    );
    const pToe = this.pushVert(
      toe.x + dir.x * 0.008,
      soleY + toeHeight * 0.24,
      toe.z + dir.z * 0.008,
      dir.x, 0, dir.z,
      0.5, 1,
      boneIdx,
    );

    // Check handedness: lat = (dir.z, 0, -dir.x), up = +Y, dir = (dir.x, 0, dir.z)
    // lat x up = (dir.z, 0, -dir.x) x (0, 1, 0) = (dir.x, 0, dir.z) = +dir!
    // At theta=0 (lat): dP/dtheta = +Y, dP/df = +dir => (+Y) x (+dir) = +lat (OUTWARD!).
    // So outward CCW is (+theta) x (+f) => (a, b, d), (a, d, c)!
    const r0 = ringStarts[0];
    for (let iu = 0; iu < segU; iu++) {
      const nIu = (iu + 1) % segU;
      this.idx.push(pHeel, r0 + nIu, r0 + iu);
    }
    for (let ir = 0; ir < ringStarts.length - 1; ir++) {
      const a0 = ringStarts[ir];
      const b0 = ringStarts[ir + 1];
      for (let iu = 0; iu < segU; iu++) {
        const nIu = (iu + 1) % segU;
        const a = a0 + iu;
        const b = a0 + nIu;
        const c = b0 + iu;
        const d = b0 + nIu;
        this.idx.push(a, b, d, a, d, c);
      }
    }
    const rLast = ringStarts[ringStarts.length - 1];
    for (let iu = 0; iu < segU; iu++) {
      const nIu = (iu + 1) % segU;
      this.idx.push(rLast + iu, rLast + nIu, pToe);
    }
  }

  toGeometry(withSkin8: boolean): BufferGeometry {
    const geom = new BufferGeometry();
    geom.setAttribute('position', new BufferAttribute(new Float32Array(this.pos), 3));
    geom.setAttribute('normal', new BufferAttribute(new Float32Array(this.norm), 3));
    geom.setAttribute('uv', new BufferAttribute(new Float32Array(this.uv), 2));
    geom.setIndex(new BufferAttribute(new Uint32Array(this.idx), 1));
    geom.setAttribute('skinIndex', new BufferAttribute(new Uint16Array(this.skinIdx), 4));
    geom.setAttribute('skinWeight', new BufferAttribute(new Float32Array(this.skinW), 4));
    if (withSkin8) {
      const nv = this.pos.length / 3;
      geom.setAttribute('JOINTS_1', new BufferAttribute(new Uint16Array(nv * 4), 4));
      geom.setAttribute('WEIGHTS_1', new BufferAttribute(new Float32Array(nv * 4), 4));
    }
    geom.computeVertexNormals();
    geom.computeBoundingSphere();
    geom.computeBoundingBox();
    return geom;
  }
}

/** Measure live body cross-section radii from MPFB morphed skin or Anatomy fallback. */
function measureBodyRadii(anatomy: Anatomy, morph?: MorphEvaluation): MeasuredBodyRadii {
  const H = anatomy.height;
  const j = (id: BoneId) => anatomy.joints.get(id) ?? new Vector3();
  const hips = j('hips');
  const spine = j('spine');
  const chest = j('chest');
  const neck = j('neck');
  const head = j('head');
  const shL = j('upperarm.L');
  const elL = j('forearm.L');
  const wrL = j('hand.L');
  const hipL = j('thigh.L');
  const knL = j('shin.L');
  const anL = j('foot.L');

  // Defaults scaled to stature
  const out: MeasuredBodyRadii = {
    headCenter: new Vector3(0, head.y + 0.055 * H, head.z + 0.008 * H),
    headRx: 0.044 * H,
    headRy: 0.064 * H,
    headRz: 0.054 * H,
    neckR: 0.032 * H,
    chestRx: Math.max(0.085 * H, Math.abs(shL.x) * 0.86),
    chestRz: 0.068 * H,
    chestCenterZ: chest.z + 0.01 * H,
    waistRx: 0.078 * H,
    waistRz: 0.062 * H,
    waistCenterZ: spine.z + 0.01 * H,
    hipRx: Math.max(0.090 * H, Math.abs(hipL.x) * 1.48),
    hipRz: 0.068 * H,
    hipCenterZ: hips.z,
    upperarmR: 0.029 * H,
    forearmR: 0.023 * H,
    wristR: 0.017 * H,
    thighR: 0.046 * H,
    kneeR: 0.031 * H,
    shinR: 0.029 * H,
    ankleR: 0.021 * H,
    footHalfW: 0.026 * H,
    soleY: 0,
  };

  if (morph) {
    const P = morph.skinPositions;
    const mpfb = loadMpfbMesh();
    const reg = mpfb.regions;
    const nv = P.length / 3;
    const hasReg = reg.length === nv;

    // 1. Head bounding ellipsoid (strictly head region = 1)
    let hx0 = Infinity, hx1 = -Infinity, hy0 = Infinity, hy1 = -Infinity, hz0 = Infinity, hz1 = -Infinity;
    let soleY = Infinity;
    for (let v = 0; v < nv; v++) {
      const y = P[v * 3 + 1];
      if (y < soleY) soleY = y;
      if (hasReg && reg[v] !== 1) continue;
      if (!hasReg && y < neck.y + 0.02) continue;
      const x = P[v * 3], z = P[v * 3 + 2];
      if (x < hx0) hx0 = x; if (x > hx1) hx1 = x;
      if (y < hy0) hy0 = y; if (y > hy1) hy1 = y;
      if (z < hz0) hz0 = z; if (z > hz1) hz1 = z;
    }
    if (Number.isFinite(hx0) && hx1 > hx0) {
      out.headCenter.set((hx0 + hx1) * 0.5, (hy0 + hy1) * 0.5 + 0.004 * H, (hz0 + hz1) * 0.5);
      // Slight trim (~93%) so featureless egg sits cleanly inside hair/ear silhouette
      out.headRx = Math.max(0.038 * H, (hx1 - hx0) * 0.45);
      out.headRy = Math.max(0.056 * H, (hy1 - hy0) * 0.48);
      out.headRz = Math.max(0.046 * H, (hz1 - hz0) * 0.45);
    }
    if (Number.isFinite(soleY)) out.soleY = Math.max(0, soleY);

    // 2. Torso section widths & depths (strictly torso region = 0)
    const sliceTorso = (yTarget: number, halfBand = 0.026) => {
      let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity, cnt = 0;
      for (let v = 0; v < nv; v++) {
        if (hasReg && reg[v] !== 0) continue;
        const y = P[v * 3 + 1];
        if (Math.abs(y - yTarget) > halfBand) continue;
        const x = P[v * 3], z = P[v * 3 + 2];
        if (x < x0) x0 = x; if (x > x1) x1 = x;
        if (z < z0) z0 = z; if (z > z1) z1 = z;
        cnt++;
      }
      return cnt >= 8 ? { rx: (x1 - x0) * 0.5, rz: (z1 - z0) * 0.5, cz: (z0 + z1) * 0.5 } : null;
    };

    const chestY = (chest.y + shL.y) * 0.5 - 0.02 * H;
    const bustY = (morph.landmarks.breastL[1] + morph.landmarks.breastR[1]) * 0.5;
    const chestSl = sliceTorso(chestY);
    const bustSl = sliceTorso(bustY);
    if (chestSl) {
      out.chestRx = Math.min(Math.abs(shL.x) * 0.94, Math.max(0.075 * H, chestSl.rx * 0.92));
      out.chestRz = Math.max(chestSl.rz, bustSl ? bustSl.rz * 0.94 : 0) * 0.94;
      out.chestCenterZ = bustSl ? (chestSl.cz * 0.55 + bustSl.cz * 0.45) : chestSl.cz;
    }
    const waistY = spine.y * 0.55 + hips.y * 0.45 + 0.02 * H;
    const waistSl = sliceTorso(waistY);
    if (waistSl) {
      out.waistRx = Math.max(0.062 * H, waistSl.rx * 0.92);
      out.waistRz = Math.max(0.050 * H, waistSl.rz * 0.92);
      out.waistCenterZ = waistSl.cz;
    }
    const hipSl = sliceTorso(hips.y - 0.015 * H);
    if (hipSl) {
      out.hipRx = Math.max(0.082 * H, hipSl.rx * 0.94);
      out.hipRz = Math.max(0.056 * H, hipSl.rz * 0.92);
      out.hipCenterZ = hipSl.cz;
    }
    const neckSl = sliceTorso(neck.y + 0.015 * H, 0.018);
    if (neckSl) {
      out.neckR = Math.max(0.026 * H, Math.min(0.044 * H, (neckSl.rx + neckSl.rz) * 0.46));
    }

    // 3. Limb radii along bone axes (strictly arm.L=3, leg.L=7)
    const segRadius = (a: Vector3, b: Vector3, regionId: number, fLo: number, fHi: number, fallback: number) => {
      const dir = b.clone().sub(a);
      const len = dir.length();
      if (len < 1e-4) return fallback;
      dir.divideScalar(len);
      let sum = 0, cnt = 0;
      for (let v = 0; v < nv; v++) {
        if (hasReg && reg[v] !== regionId) continue;
        const vx = P[v * 3] - a.x, vy = P[v * 3 + 1] - a.y, vz = P[v * 3 + 2] - a.z;
        const pr = vx * dir.x + vy * dir.y + vz * dir.z;
        if (pr < fLo * len || pr > fHi * len) continue;
        const r = Math.hypot(vx - pr * dir.x, vy - pr * dir.y, vz - pr * dir.z);
        if (r < 0.16 * H) { sum += r; cnt++; }
      }
      return cnt >= 6 ? (sum / cnt) * 0.96 : fallback;
    };

    out.upperarmR = segRadius(shL, elL, 3, 0.22, 0.72, out.upperarmR);
    out.forearmR = segRadius(elL, wrL, 3, 0.18, 0.58, out.forearmR);
    out.wristR = segRadius(elL, wrL, 3, 0.76, 0.96, out.wristR);
    out.thighR = segRadius(hipL, knL, 7, 0.22, 0.65, out.thighR);
    out.kneeR = segRadius(hipL, knL, 7, 0.80, 0.98, out.kneeR);
    out.shinR = segRadius(knL, anL, 7, 0.20, 0.62, out.shinR);
    out.ankleR = segRadius(knL, anL, 7, 0.78, 0.96, out.ankleR);
    out.footHalfW = Math.max(0.022 * H, out.ankleR * 1.15);
  } else {
    // Legacy/procedural fallback from Anatomy measurements
    const headSpec = anatomy.head;
    out.headCenter.copy(headSpec.center);
    out.headRx = headSpec.halfWidth * 0.92;
    out.headRy = headSpec.height * 0.48;
    out.headRz = headSpec.halfDepth * 0.92;
    out.neckR = 0.032 * H * anatomy.params['body.neckGirth'];
    const arm = anatomy.arms.L;
    out.upperarmR = arm.radiusAt(0.45);
    out.forearmR = arm.radiusAt(1.35);
    out.wristR = arm.radiusAt(1.92);
    const leg = anatomy.legs.L;
    out.thighR = leg.radiusAt(0.40);
    out.kneeR = leg.radiusAt(0.95);
    out.shinR = leg.radiusAt(1.40);
    out.ankleR = leg.radiusAt(1.92);
    out.footHalfW = anatomy.feet.L.width * 0.46;
  }

  return out;
}

/**
 * Build a complete `Surfaces` bundle for `'mannequin'` or `'stick'` pose-guide mode,
 * bound directly to the live `BuiltSkeleton` (works identically on MPFB and legacy rigs).
 */
export function buildMannequinSurfaces(
  anatomy: Anatomy,
  rig: BuiltSkeleton,
  quality: HumanQuality,
  mode: GuideSurfaceMode,
  settings: { castShadow: boolean; receiveShadow: boolean },
  options: {
    morph?: MorphEvaluation;
    enableSkin8?: (mat: MeshStandardMaterial) => void;
  } = {},
): Surfaces {
  const isStick = mode === 'stick';
  const withSkin8 = Boolean(rig.mpfbRig);
  const palette = makePalette(anatomy.params);
  const materials = makeMaterials(palette, 1, false);

  // Neutral featureless matte clay materials (zero specular glare, zero distracting detail)
  materials.skin.color.set(isStick ? '#b8b0a6' : '#ccc3b8');
  materials.skin.roughness = 0.88;
  materials.skin.metalness = 0.0;
  materials.skin.vertexColors = false;

  materials.skinShadow.color.set(isStick ? '#7c746b' : '#968d82');
  materials.skinShadow.roughness = 0.82;
  materials.skinShadow.metalness = 0.0;
  materials.skinShadow.vertexColors = false;

  if (options.enableSkin8) {
    options.enableSkin8(materials.skin);
    options.enableSkin8(materials.skinShadow);
  }

  const segU = quality === 'low' ? 12 : quality === 'high' ? 24 : 16;
  const segV = quality === 'low' ? 8 : quality === 'high' ? 14 : 10;
  const segCap = quality === 'low' ? 3 : quality === 'high' ? 6 : 4;
  const segFinger = quality === 'low' ? 6 : 8;

  const H = anatomy.height;
  const m = measureBodyRadii(anatomy, options.morph);
  const j = (id: BoneId): Vector3 => (anatomy.joints.get(id) ?? new Vector3()).clone();
  const bi = (id: BoneId): number => rig.boneIndex.get(id) ?? 0;

  const bodyAcc = new PrimitiveAccumulator();
  const jointAcc = new PrimitiveAccumulator();
  const footAccL = new PrimitiveAccumulator();
  const footAccR = new PrimitiveAccumulator();

  const pelvis = j('hips');
  const spine = j('spine');
  const chest = j('chest');
  const neck = j('neck');

  const shL = j('upperarm.L'), shR = j('upperarm.R');
  const elL = j('forearm.L'), elR = j('forearm.R');
  const wrL = j('hand.L'), wrR = j('hand.R');
  const hipL = j('thigh.L'), hipR = j('thigh.R');
  const knL = j('shin.L'), knR = j('shin.R');
  const anL = j('foot.L'), anR = j('foot.R');
  const toL = j('toe.L'), toR = j('toe.R');

  const bHips = bi('hips');
  const bSpine = bi('spine');
  const bChest = bi('chest');
  const bNeck = bi('neck');
  const bHead = bi('head');

  if (isStick) {
    // ── Stick-figure articulated armature ───────────────────────────────────
    const rSpine = 0.011 * H;
    const rLimb = 0.0085 * H;
    const rJoint = 0.015 * H;
    const rMinor = 0.012 * H;

    // Head egg (compact 80% scale so orientation reads cleanly without imposing hair/jaw volume)
    bodyAcc.addEllipsoid(m.headCenter, m.headRx * 0.80, m.headRy * 0.84, m.headRz * 0.80, bHead, segU, segV, 0.82);

    // Axial spine & neck rods
    bodyAcc.addCapsule(pelvis, spine, rSpine, rSpine, bHips, segU, segCap);
    bodyAcc.addCapsule(spine, chest, rSpine, rSpine, bSpine, segU, segCap);
    bodyAcc.addCapsule(chest, neck, rSpine * 0.9, rSpine * 0.85, bChest, segU, segCap);
    bodyAcc.addCapsule(neck, m.headCenter.clone().add(new Vector3(0, -m.headRy * 0.55, 0)), rLimb, rLimb, bNeck, segU, segCap);

    // Shoulder & hip crossbars
    const shMid = shL.clone().lerp(shR, 0.5);
    bodyAcc.addCapsule(shMid, shL, rLimb, rLimb, bi('clavicle.L'), segU, segCap);
    bodyAcc.addCapsule(shMid, shR, rLimb, rLimb, bi('clavicle.R'), segU, segCap);
    bodyAcc.addCapsule(pelvis, hipL, rLimb, rLimb, bHips, segU, segCap);
    bodyAcc.addCapsule(pelvis, hipR, rLimb, rLimb, bHips, segU, segCap);

    // Spine joint markers
    jointAcc.addEllipsoid(pelvis, rJoint * 1.15, rJoint * 1.15, rJoint * 1.15, bHips, segU, segV);
    jointAcc.addEllipsoid(spine, rMinor, rMinor, rMinor, bSpine, segU, segV);
    jointAcc.addEllipsoid(chest, rJoint, rJoint, rJoint, bChest, segU, segV);
    jointAcc.addEllipsoid(neck, rMinor, rMinor, rMinor, bNeck, segU, segV);

    // Arms & legs
    for (const side of SIDES) {
      const sh = side === 'L' ? shL : shR;
      const el = side === 'L' ? elL : elR;
      const wr = side === 'L' ? wrL : wrR;
      const hp = side === 'L' ? hipL : hipR;
      const kn = side === 'L' ? knL : knR;
      const an = side === 'L' ? anL : anR;
      const to = side === 'L' ? toL : toR;

      const bUA = bi(`upperarm.${side}`);
      const bFA = bi(`forearm.${side}`);
      const bHand = bi(`hand.${side}`);
      const bTh = bi(`thigh.${side}`);
      const bSh = bi(`shin.${side}`);
      const bFt = bi(`foot.${side}`);

      bodyAcc.addCapsule(sh, el, rLimb, rLimb * 0.92, bUA, segU, segCap);
      bodyAcc.addCapsule(el, wr, rLimb * 0.90, rLimb * 0.78, bFA, segU, segCap);
      bodyAcc.addCapsule(hp, kn, rLimb * 1.15, rLimb, bTh, segU, segCap);
      bodyAcc.addCapsule(kn, an, rLimb, rLimb * 0.88, bSh, segU, segCap);

      jointAcc.addEllipsoid(sh, rJoint, rJoint, rJoint, bUA, segU, segV);
      jointAcc.addEllipsoid(el, rMinor, rMinor, rMinor, bFA, segU, segV);
      jointAcc.addEllipsoid(wr, rMinor * 0.82, rMinor * 0.82, rMinor * 0.82, bHand, segU, segV);
      jointAcc.addEllipsoid(hp, rJoint, rJoint, rJoint, bTh, segU, segV);
      jointAcc.addEllipsoid(kn, rMinor * 1.05, rMinor * 1.05, rMinor * 1.05, bSh, segU, segV);
      jointAcc.addEllipsoid(an, rMinor * 0.88, rMinor * 0.88, rMinor * 0.88, bFt, segU, segV);

      // Simplified live-rigged hand (palm fan + slender finger rods)
      const idx1 = j(fingerBone('index', '01', side));
      const mid1 = j(fingerBone('middle', '01', side));
      const rng1 = j(fingerBone('ring', '01', side));
      const pnk1 = j(fingerBone('pinky', '01', side));
      const knuckleCenter = idx1.clone().add(mid1).add(rng1).add(pnk1).multiplyScalar(0.25);
      const palmMid = wr.clone().lerp(knuckleCenter, 0.85);
      bodyAcc.addCapsule(wr, palmMid, rLimb * 0.72, rLimb * 0.82, bHand, segFinger, 2);
      for (const f of FINGERS) {
        const b1 = fingerBone(f, '01', side);
        const b2 = fingerBone(f, '02', side);
        const b3 = fingerBone(f, '03', side);
        const p1 = j(b1), p2 = j(b2), p3 = j(b3);
        const tipDir = p3.clone().sub(p2);
        const pTip = p3.clone().addScaledVector(tipDir, 0.75);
        const rf = f === 'thumb' ? 0.0046 * H : 0.0036 * H;
        bodyAcc.addCapsule(wr.clone().lerp(p1, 0.45), p1, rf * 1.1, rf, bHand, segFinger, 2);
        bodyAcc.addCapsule(p1, p2, rf, rf * 0.9, bi(b1), segFinger, 2);
        bodyAcc.addCapsule(p2, p3, rf * 0.9, rf * 0.82, bi(b2), segFinger, 2);
        bodyAcc.addCapsule(p3, pTip, rf * 0.82, rf * 0.65, bi(b3), segFinger, 2);
      }

      // Grounded flat foot rod resting cleanly at soleY
      const fAcc = side === 'L' ? footAccL : footAccR;
      const foot = anatomy.feet[side];
      const heelPt = new Vector3(an.x, m.soleY + rLimb, foot.heel.z);
      const toePt = new Vector3(to.x, m.soleY + rLimb, foot.toeTip.z);
      fAcc.addCapsule(an, heelPt, rLimb * 0.85, rLimb, bFt, segU, segCap);
      fAcc.addCapsule(heelPt, toePt, rLimb, rLimb * 0.9, bFt, segU, segCap);
    }
  } else {
    // ── Featureless matte-clay artist mannequin ─────────────────────────────
    // 1. Featureless smooth egg head + clearly visible neck column
    const headCy = Math.max(m.headCenter.y, neck.y + m.headRy * 1.18);
    const headPos = new Vector3(m.headCenter.x, headCy, m.headCenter.z);
    bodyAcc.addEllipsoid(headPos, m.headRx, m.headRy, m.headRz, bHead, segU, segV, 0.78);
    const neckTop = new Vector3(headPos.x, headPos.y - m.headRy * 0.62, headPos.z - 0.005 * H);
    const neckBot = new Vector3(neck.x, neck.y - 0.028 * H, neck.z);
    bodyAcc.addCapsule(neckBot, neckTop, m.neckR * 0.98, m.neckR * 0.88, bNeck, segU, segCap);

    // 2. Sculpted 3-block artist mannequin torso (ribcage, waist bridge, pelvis block)
    // Oblate end-caps (`capScale = 0.28`) keep the shoulders crisp and leave the neck completely clear!
    const chestCapH = (m.chestRx + m.chestRz) * 0.5 * 0.28;
    const chestTopY = Math.min(neck.y - 0.012 * H, (shL.y + neck.y) * 0.5 + 0.012 * H) - chestCapH;
    const chestBotY = spine.y + 0.018 * H;
    bodyAcc.addEllipticalCapsule(
      new Vector3(0, chestBotY, (m.chestCenterZ + m.waistCenterZ) * 0.5),
      new Vector3(0, Math.max(chestBotY + 0.04 * H, chestTopY), m.chestCenterZ),
      m.waistRx * 0.96,
      m.waistRz * 0.96,
      m.chestRx * 0.96,
      m.chestRz * 0.94,
      bChest,
      segU,
      segCap,
      undefined,
      0.28,
    );

    const waistBotY = pelvis.y + 0.022 * H;
    const waistTopY = Math.max(waistBotY + 0.03 * H, spine.y + 0.022 * H);
    bodyAcc.addEllipticalCapsule(
      new Vector3(0, waistBotY, m.hipCenterZ),
      new Vector3(0, waistTopY, m.waistCenterZ),
      m.hipRx * 0.84,
      m.hipRz * 0.86,
      m.waistRx * 0.90,
      m.waistRz * 0.92,
      bSpine,
      segU,
      segCap,
      undefined,
      0.32,
    );

    const pelvCenter = new Vector3(0, pelvis.y - 0.020 * H, m.hipCenterZ);
    bodyAcc.addEllipsoid(
      pelvCenter,
      m.hipRx * 0.95,
      Math.max(0.052 * H, (pelvis.y - (hipL.y - 0.038 * H)) * 0.88),
      m.hipRz * 0.94,
      bHips,
      segU,
      segV,
      0.84,
    );

    // Subtle collarbone/shoulder bridge connecting ribcage cleanly to deltoid joint balls
    bodyAcc.addCapsule(
      new Vector3(shR.x * 0.86, shR.y - 0.008 * H, (shR.z + m.chestCenterZ) * 0.5),
      new Vector3(shL.x * 0.86, shL.y - 0.008 * H, (shL.z + m.chestCenterZ) * 0.5),
      m.upperarmR * 0.72,
      m.upperarmR * 0.72,
      bChest,
      segU,
      segCap,
    );

    // 3. Limbs, joint balls, articulated capsule hands, and grounded flat feet
    const fingerRadii: Record<FingerId, number> = {
      thumb: 0.0072 * H,
      index: 0.0056 * H,
      middle: 0.0058 * H,
      ring: 0.0054 * H,
      pinky: 0.0046 * H,
    };

    for (const side of SIDES) {
      const sh = side === 'L' ? shL : shR;
      const el = side === 'L' ? elL : elR;
      const wr = side === 'L' ? wrL : wrR;
      const hp = side === 'L' ? hipL : hipR;
      const kn = side === 'L' ? knL : knR;
      const an = side === 'L' ? anL : anR;

      const bUA = bi(`upperarm.${side}`);
      const bFA = bi(`forearm.${side}`);
      const bHand = bi(`hand.${side}`);
      const bTh = bi(`thigh.${side}`);
      const bSh = bi(`shin.${side}`);
      const bFt = bi(`foot.${side}`);

      // Upper arm & forearm capsules inset slightly from joint centers so joint balls read cleanly
      const uaStart = sh.clone().lerp(el, 0.16);
      const uaEnd = sh.clone().lerp(el, 0.88);
      bodyAcc.addCapsule(uaStart, uaEnd, m.upperarmR * 0.94, m.upperarmR * 0.78, bUA, segU, segCap);

      const faStart = el.clone().lerp(wr, 0.12);
      const faEnd = el.clone().lerp(wr, 0.90);
      bodyAcc.addCapsule(faStart, faEnd, m.forearmR * 0.94, m.wristR * 0.92, bFA, segU, segCap);

      // Thigh & shin capsules
      const thStart = hp.clone().lerp(kn, 0.12);
      const thEnd = hp.clone().lerp(kn, 0.90);
      bodyAcc.addCapsule(thStart, thEnd, m.thighR * 0.96, m.kneeR * 0.90, bTh, segU, segCap);

      const shStart = kn.clone().lerp(an, 0.12);
      const shEnd = kn.clone().lerp(an, 0.90);
      bodyAcc.addCapsule(shStart, shEnd, m.shinR * 0.96, m.ankleR * 0.92, bSh, segU, segCap);

      // Artist mannequin joint balls (slightly darker neutral clay)
      jointAcc.addEllipsoid(sh, m.upperarmR * 0.90, m.upperarmR * 0.90, m.upperarmR * 0.90, bUA, segU, segV);
      jointAcc.addEllipsoid(el, m.forearmR * 0.86, m.forearmR * 0.86, m.forearmR * 0.86, bFA, segU, segV);
      jointAcc.addEllipsoid(wr, m.wristR * 0.86, m.wristR * 0.86, m.wristR * 0.86, bHand, segU, segV);
      jointAcc.addEllipsoid(hp, m.thighR * 0.82, m.thighR * 0.82, m.thighR * 0.82, bTh, segU, segV);
      jointAcc.addEllipsoid(kn, m.kneeR * 0.90, m.kneeR * 0.90, m.kneeR * 0.90, bSh, segU, segV);
      jointAcc.addEllipsoid(an, m.ankleR * 0.90, m.ankleR * 0.90, m.ankleR * 0.90, bFt, segU, segV);

      // Articulated capsule hand (compact palm derived from live knuckles + live finger bone capsules)
      const idx1 = j(fingerBone('index', '01', side));
      const mid1 = j(fingerBone('middle', '01', side));
      const rng1 = j(fingerBone('ring', '01', side));
      const pnk1 = j(fingerBone('pinky', '01', side));
      const knuckleCenter = idx1.clone().add(mid1).add(rng1).add(pnk1).multiplyScalar(0.25);
      const palmSpan = idx1.clone().sub(pnk1);
      const palmWidth = Math.max(0.038 * H, palmSpan.length() + 0.014 * H);
      const palmThickness = Math.max(0.013 * H, palmWidth * 0.34);
      const palmDir = knuckleCenter.clone().sub(wr).normalize();
      const palmNormal = new Vector3().crossVectors(palmDir, palmSpan).normalize();
      const palmStart = wr.clone().lerp(knuckleCenter, 0.14);
      const palmEnd = wr.clone().lerp(knuckleCenter, 0.88);
      bodyAcc.addEllipticalCapsule(
        palmStart,
        palmEnd,
        m.wristR * 0.95,
        m.wristR * 0.62,
        palmWidth * 0.44,
        palmThickness * 0.48,
        bHand,
        segU,
        segCap,
        palmNormal,
      );
      for (const f of FINGERS) {
        const b1 = fingerBone(f, '01', side);
        const b2 = fingerBone(f, '02', side);
        const b3 = fingerBone(f, '03', side);
        const p1 = j(b1), p2 = j(b2), p3 = j(b3);
        const segLen = p3.distanceTo(p2);
        const tipDir = p3.clone().sub(p2).normalize();
        const pTip = p3.clone().addScaledVector(tipDir, Math.max(0.012, segLen * 0.72));
        const rf = fingerRadii[f];
        if (f === 'thumb') {
          bodyAcc.addCapsule(wr.clone().lerp(p1, 0.35), p1, rf * 1.35, rf * 1.10, bHand, segFinger, 2);
        }
        bodyAcc.addCapsule(p1, p2, rf * 1.02, rf * 0.92, bi(b1), segFinger, 2);
        bodyAcc.addCapsule(p2, p3, rf * 0.90, rf * 0.82, bi(b2), segFinger, 2);
        bodyAcc.addCapsule(p3, pTip, rf * 0.80, rf * 0.66, bi(b3), segFinger, 2);
      }

      // Grounded flat-soled mannequin foot
      const fAcc = side === 'L' ? footAccL : footAccR;
      const foot = anatomy.feet[side];
      const heelPt = new Vector3(an.x, m.soleY, foot.heel.z);
      const toePt = new Vector3(foot.toeTip.x, m.soleY, foot.toeTip.z);
      fAcc.addFlatFoot(
        heelPt,
        toePt,
        m.soleY,
        m.footHalfW,
        Math.max(0.032 * H, an.y - m.soleY),
        0.016 * H,
        bFt,
        segU,
      );
    }
  }

  const body = new Group();
  body.name = 'body';
  const headDetails = new Group();
  headDetails.name = 'head-details';
  const meshes: Record<string, Mesh> = {};

  const mount = (name: string, acc: PrimitiveAccumulator, mat: MeshStandardMaterial, part: string) => {
    const geom = acc.toGeometry(withSkin8);
    const mesh = new SkinnedMesh(geom, mat);
    mesh.name = name;
    mesh.userData.part = part;
    mesh.userData.guideMode = mode;
    mesh.bind(rig.skeleton, IDENTITY_BIND_MATRIX);
    mesh.frustumCulled = false;
    mesh.castShadow = settings.castShadow;
    mesh.receiveShadow = settings.receiveShadow;
    body.add(mesh);
    meshes[name] = mesh;
    return mesh;
  };

  mount('mannequin.body', bodyAcc, materials.skin, 'mannequin');
  mount('mannequin.joints', jointAcc, materials.skinShadow, 'mannequin-joints');
  mount('mannequin.foot.L', footAccL, materials.skin, 'mannequin-foot');
  mount('mannequin.foot.R', footAccR, materials.skin, 'mannequin-foot');

  const emptyEyeGroup = new Group();
  emptyEyeGroup.name = 'face';
  headDetails.add(emptyEyeGroup);

  return {
    body,
    headDetails,
    face: {
      group: emptyEyeGroup,
      leftIris: new Mesh(),
      rightIris: new Mesh(),
    } as unknown as Surfaces['face'],
    meshes,
    materials,
    palette,
    seams: [],
  };
}
