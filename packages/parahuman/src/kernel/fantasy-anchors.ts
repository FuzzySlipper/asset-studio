/**
 * Basis-agnostic anatomical surface anchors for fantasy parts (`tusks`, `fangs`,
 * `horns`, `wings`, `tail`) shared by core procedural builders (`fantasy-parts.ts`)
 * and modular wardrobe mounting (`parahuman-wardrobe.ts`).
 *
 * Every anchor is measured directly from the evaluated morphed skin and live
 * skeleton rather than hardcoded bone-box offsets, so parts seat cleanly across
 * GNM Body v4, MetaHuman (`spine_05`, 342 bones), MetaHuman Character Study,
 * and MPFB2 across any stature, gender, fat, hunch, or brute-bulk setting.
 */
import { measureFaceAnchors, type FaceAnchors } from './expressions';
import { readSkull, unit, type Skull, type V3 } from './skull';
import type { MorphEvaluation } from './types';

export interface WingAnchor {
  /** Upper-thoracic bone carrying the wing root (`spine_05` on MetaHuman 342, `spine_04` on GNM/MPFB). */
  boneName: string;
  /** World-space midline point seated slightly into the upper-back spine cleft. */
  midRoot: V3;
  /** Bilateral scapular root points seated slightly into the back muscles (+X left, -X right). */
  leftRoot: V3;
  rightRoot: V3;
  /** Outward posterior-back surface normal (tilts automatically with `body.hunch`). */
  backNormal: V3;
  /** Rearmost measured scapular skin Z (world metres, before root embed). */
  backZ: number;
  /** Bilateral scapular X offset from midline. */
  scapX: number;
  /** Scapula height in world metres. */
  scapY: number;
  /** Measured torso half-width at scapula height. */
  torsoHalfW: number;
  /** Shoulder-to-shoulder span in world metres. */
  shoulderSpan: number;
}

export interface TailAnchor {
  /** Pelvis bone carrying the caudal chain (`pelvis`). */
  boneName: string;
  /** World-space sacral root seated slightly into the lower back. */
  root: V3;
  /** Outward posterior-inferior sacral surface normal. */
  backNormal: V3;
  /** Rearmost measured sacral skin Z (world metres, before root embed). */
  backZ: number;
  /** Sacrum height above ground in world metres. */
  sacrumY: number;
}

export interface CanineAnchor {
  boneName: string;
  face: FaceAnchors;
  /** Bilateral lower-canine sockets on the anterior lower-lip surface (+X left, -X right). */
  lowerL: V3;
  lowerR: V3;
  /** Bilateral upper-canine sockets on the anterior upper-lip surface (+X left, -X right). */
  upperL: V3;
  upperR: V3;
  /** Canine X half-spacing from midline. */
  canineX: number;
  /** Face height (`eyeY - jawY`). */
  faceH: number;
}

export interface WaistAnchor {
  /** Pelvis bone carrying the non-bipedal lower body (`pelvis`). */
  boneName: string;
  /** Anatomical iliac/hip cut height cleanly above the leg bifurcation (world metres). */
  cutY: number;
  /** World-space cross-section center `[0, cutY, midZ]`. */
  center: V3;
  /** Measured half-width (X) and half-depth (Z) at `cutY`. */
  rx: number;
  rz: number;
  /**
   * 24-bin smoothed polar radial contour around `center` (`θ = i / 24 * 2π`, where `x = r * cos(θ)`, `z = r * sin(θ)`),
   * enabling form-fitting serpent & arachnid waist collars across GNM, MetaHuman, and MPFB2.
   */
  contour: readonly number[];
}

export interface NeckAnchor {
  /** Head bone carrying replacement heads (`head`). */
  boneName: string;
  /** Lower neck root height near the collarbones (world metres). */
  neckBaseY: number;
  /** Upper neck socket height right at the head/neck border (region 2 top, world metres). */
  neckTopY: number;
  /** World-space upper neck center `[0, neckTopY, topMidZ]` where a custom head's neck collar seats. */
  topCenter: V3;
  /** Measured upper-neck half-width (X) and half-depth (Z). */
  rx: number;
  rz: number;
  /** Skull size ratio relative to reference head (tracks `frame.headSize` and `frame.height`). */
  headSizeScale: number;
}

export interface FantasyAnchors {
  skull: Skull;
  neck: NeckAnchor;
  canine: CanineAnchor;
  wings: WingAnchor;
  tail: TailAnchor;
  waist: WaistAnchor;
  /** Stature ratio relative to a 1.78 m reference adult. */
  heightScale: number;
}

const clamp = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v);

/**
 * Pick the true upper-thoracic spine bone for back/wing attachment:
 * MetaHuman's 5-spine rig places `spine_05` at the upper chest (`spine_04` is ~15 cm lower),
 * whereas GNM Body v4 and MPFB2 use 4 spine segments with `spine_04` at the upper chest.
 */
export function resolveUpperBackBoneName(boneNames: Iterable<string>): string {
  let has05 = false;
  let has04 = false;
  let has03 = false;
  for (const name of boneNames) {
    if (name === 'spine_05') has05 = true;
    else if (name === 'spine_04') has04 = true;
    else if (name === 'spine_03') has03 = true;
  }
  if (has05) return 'spine_05';
  if (has04) return 'spine_04';
  if (has03) return 'spine_03';
  return 'spine_02';
}

/**
 * Measure exact anatomical sockets for tusks/fangs, horns, wings, and tail directly
 * on any evaluated `BodyKernel` surface (`gnm`, `metahuman`, `mpfb`, or custom).
 */
export function measureFantasyAnchors(
  morph: MorphEvaluation,
  boneNames: Iterable<string> = [],
): FantasyAnchors {
  const sp = morph.skinPositions;
  const sn = morph.skinNormals;
  const reg = morph.topology.regions;
  const vc = sp.length / 3;
  const H = Math.max(0.6, morph.heightM || 1.78);
  const hs = H / 1.78;

  const skull = readSkull(morph);
  const face = measureFaceAnchors(sp, morph);

  // ── 1. Canine sockets (lower & upper lip corners tracked directly via FaceAnchors) ──
  const faceH = Math.max(0.075 * hs, face.eyeY - face.jawY);
  const canineX = clamp(face.mouthHalfW * 0.72, 0.014 * hs, 0.036 * hs);
  const bandX = Math.max(0.006 * hs, face.mouthHalfW * 0.28);
  const bandY = Math.max(0.006 * hs, faceH * 0.065);

  let lowerFrontZ = -Infinity;
  let upperFrontZ = -Infinity;
  for (let i = 0; i < vc; i++) {
    const x = sp[i * 3]!;
    const y = sp[i * 3 + 1]!;
    const z = sp[i * 3 + 2]!;
    if (z < face.eyeZ - 0.03 * hs) continue;
    if (Math.abs(Math.abs(x) - canineX) > bandX) continue;
    if (Math.abs(y - face.lowerLipY) <= bandY && z > lowerFrontZ) lowerFrontZ = z;
    if (Math.abs(y - face.upperLipY) <= bandY && z > upperFrontZ) upperFrontZ = z;
  }
  const lowerLipZ = Number.isFinite(lowerFrontZ) ? lowerFrontZ : face.mouthZ - 0.004 * hs;
  const upperLipZ = Number.isFinite(upperFrontZ) ? upperFrontZ : face.mouthZ;
  const lowerY = face.lowerLipY - 0.0015 * hs;
  const upperY = face.upperLipY + 0.0015 * hs;

  const canine: CanineAnchor = {
    boneName: 'head',
    face,
    lowerL: [canineX, lowerY, lowerLipZ],
    lowerR: [-canineX, lowerY, lowerLipZ],
    upperL: [canineX, upperY, upperLipZ],
    upperR: [-canineX, upperY, upperLipZ],
    canineX,
    faceH,
  };

  // ── 2. Scapular upper-back wing sockets (region 0 posterior surface) ────────────────
  const lm = morph.landmarks;
  const shL = lm.shoulderL ?? ([0.18 * hs, H * 0.80, 0] as V3);
  const shR = lm.shoulderR ?? ([-0.18 * hs, H * 0.80, 0] as V3);
  const neck = lm.neck ?? ([0, H * 0.83, 0] as V3);
  const pelvis = lm.pelvis ?? ([0, H * 0.52, 0] as V3);
  const shoulderSpan = Math.max(0.20 * hs, Math.abs(shL[0] - shR[0]));
  const shMidY = 0.5 * (shL[1] + shR[1]);
  const shMidZ = 0.5 * (shL[2] + shR[2]);
  const scapY = clamp(shMidY - 0.052 * hs, pelvis[1] + 0.16 * hs, neck[1] - 0.028 * hs);
  const scapX = clamp(shoulderSpan * 0.23, 0.044 * hs, 0.135 * hs);

  let scapBackZ = Infinity;
  let spineBackZ = Infinity;
  let torsoHalfW = shoulderSpan * 0.48;
  let torsoFrontZ = -Infinity;
  const yTolW = 0.032 * hs;
  const xTolW = 0.030 * hs;

  for (let i = 0; i < vc; i++) {
    if (reg[i] !== 0) continue;
    const x = sp[i * 3]!;
    const y = sp[i * 3 + 1]!;
    const z = sp[i * 3 + 2]!;
    if (Math.abs(y - scapY) > yTolW) continue;
    const ax = Math.abs(x);
    if (ax < shoulderSpan * 0.62 && ax > torsoHalfW) torsoHalfW = ax;
    if (ax < 0.06 * hs && z > torsoFrontZ) torsoFrontZ = z;
    if (Math.abs(ax - scapX) <= xTolW && z < scapBackZ) scapBackZ = z;
    if (ax <= 0.026 * hs && z < spineBackZ) spineBackZ = z;
  }
  if (!Number.isFinite(scapBackZ)) scapBackZ = shMidZ - 0.10 * hs;
  if (!Number.isFinite(spineBackZ)) spineBackZ = scapBackZ + 0.010 * hs;

  // Average outward back normal on posterior scapular vertices (tracks body.hunch slope cleanly)
  let wnx = 0, wny = 0, wnz = 0, wCnt = 0;
  for (let i = 0; i < vc; i++) {
    if (reg[i] !== 0) continue;
    const x = sp[i * 3]!;
    const y = sp[i * 3 + 1]!;
    const z = sp[i * 3 + 2]!;
    if (Math.abs(y - scapY) > yTolW || Math.abs(x) > scapX + xTolW) continue;
    if (z > scapBackZ + 0.024 * hs) continue;
    const nz = sn[i * 3 + 2]!;
    if (nz > -0.15) continue;
    wnx += sn[i * 3]!;
    wny += sn[i * 3 + 1]!;
    wnz += nz;
    wCnt++;
  }
  const rawBackN: V3 = wCnt > 0 ? unit([0, clamp(wny / wCnt, -0.35, 0.55), Math.min(-0.4, wnz / wCnt)]) : [0, 0.05, -1];
  const wingEmbed = 0.012 * hs;
  const wings: WingAnchor = {
    boneName: resolveUpperBackBoneName(boneNames),
    midRoot: [0, scapY, spineBackZ + wingEmbed],
    leftRoot: [scapX, scapY, scapBackZ + wingEmbed],
    rightRoot: [-scapX, scapY, scapBackZ + wingEmbed],
    backNormal: rawBackN,
    backZ: scapBackZ,
    scapX,
    scapY,
    torsoHalfW,
    shoulderSpan,
  };

  // ── 3. Sacral lower-back tail socket (eliminates GNM/MetaHuman pelvis-bone Z burial) ──
  const sacrumY = pelvis[1] + 0.012 * hs;
  const yTolT = 0.036 * hs;
  const xTolT = 0.038 * hs;
  let sacrumBackZ = Infinity;
  for (let i = 0; i < vc; i++) {
    const r = reg[i];
    if (r !== 0 && r !== 7 && r !== 8) continue;
    const x = sp[i * 3]!;
    const y = sp[i * 3 + 1]!;
    const z = sp[i * 3 + 2]!;
    if (Math.abs(y - sacrumY) > yTolT || Math.abs(x) > xTolT) continue;
    if (z < sacrumBackZ) sacrumBackZ = z;
  }
  if (!Number.isFinite(sacrumBackZ)) sacrumBackZ = pelvis[2] - 0.12 * hs;

  let tny = 0, tnz = 0, tCnt = 0;
  for (let i = 0; i < vc; i++) {
    if (reg[i] !== 0) continue;
    const x = sp[i * 3]!;
    const y = sp[i * 3 + 1]!;
    const z = sp[i * 3 + 2]!;
    if (Math.abs(y - sacrumY) > yTolT || Math.abs(x) > xTolT) continue;
    if (z > sacrumBackZ + 0.022 * hs) continue;
    const nz = sn[i * 3 + 2]!;
    if (nz > -0.15) continue;
    tny += sn[i * 3 + 1]!;
    tnz += nz;
    tCnt++;
  }
  const tailNormal: V3 = tCnt > 0 ? unit([0, clamp(tny / tCnt, -0.45, 0.25), Math.min(-0.4, tnz / tCnt)]) : [0, -0.18, -0.98];
  const tailEmbed = 0.016 * hs;
  const tail: TailAnchor = {
    boneName: 'pelvis',
    root: [0, sacrumY, sacrumBackZ + tailEmbed],
    backNormal: tailNormal,
    backZ: sacrumBackZ,
    sacrumY,
  };

  // ── 4. Waist / iliac cross-section contour (for serpent & arachnid lower bodies) ──
  const hipL = lm.hipL ?? ([0.10 * hs, pelvis[1] - 0.04 * hs, pelvis[2]] as V3);
  const hipR = lm.hipR ?? ([-0.10 * hs, pelvis[1] - 0.04 * hs, pelvis[2]] as V3);
  const hipMidY = 0.5 * (hipL[1] + hipR[1]);
  // Cut cleanly across the upper pelvis / lower-hip contour, safely above the crotch bifurcation on all bases
  const cutY = clamp(Math.min(pelvis[1] - 0.015 * hs, hipMidY + 0.015 * hs), H * 0.44, H * 0.57);
  const bandW = 0.032 * hs;
  let wMinX = Infinity, wMaxX = -Infinity, wMinZ = Infinity, wMaxZ = -Infinity;
  const ringPts: Array<[number, number]> = [];
  for (let i = 0; i < vc; i++) {
    const r = reg[i];
    if (r !== 0 && r !== 7 && r !== 8) continue;
    const x = sp[i * 3]!;
    const y = sp[i * 3 + 1]!;
    const z = sp[i * 3 + 2]!;
    if (Math.abs(y - cutY) > bandW) continue;
    ringPts.push([x, z]);
    if (x < wMinX) wMinX = x;
    if (x > wMaxX) wMaxX = x;
    if (z < wMinZ) wMinZ = z;
    if (z > wMaxZ) wMaxZ = z;
  }
  const rx = Number.isFinite(wMaxX) && wMaxX > wMinX ? clamp(0.5 * (wMaxX - wMinX), 0.10 * hs, 0.30 * hs) : 0.165 * hs;
  const rz = Number.isFinite(wMaxZ) && wMaxZ > wMinZ ? clamp(0.5 * (wMaxZ - wMinZ), 0.075 * hs, 0.24 * hs) : 0.115 * hs;
  const midZ = Number.isFinite(wMinZ) ? 0.5 * (wMinZ + wMaxZ) : pelvis[2];

  const BINS = 24;
  const binVals: number[][] = Array.from({ length: BINS }, () => []);
  for (const [px, pz] of ringPts) {
    const dx = px;
    const dz = pz - midZ;
    const rad = Math.hypot(dx, dz);
    if (rad < 0.04 * hs) continue;
    let ang = Math.atan2(dz, dx);
    if (ang < 0) ang += Math.PI * 2;
    const bi = Math.min(BINS - 1, Math.floor((ang / (Math.PI * 2)) * BINS));
    binVals[bi]!.push(rad);
  }
  let contour = new Array<number>(BINS);
  for (let i = 0; i < BINS; i++) {
    const arr = binVals[i]!;
    if (arr.length > 0) {
      arr.sort((a, b) => a - b);
      contour[i] = arr[Math.min(arr.length - 1, Math.floor(arr.length * 0.90))]!;
    } else {
      const ang = ((i + 0.5) / BINS) * Math.PI * 2;
      const ca = Math.cos(ang), sa = Math.sin(ang);
      contour[i] = 1 / Math.hypot(ca / rx, sa / rz);
    }
  }
  // 2 circular smoothing passes so waist collar stays silky-smooth
  for (let pass = 0; pass < 2; pass++) {
    const next = new Array<number>(BINS);
    for (let i = 0; i < BINS; i++) {
      next[i] = 0.25 * contour[(i + BINS - 1) % BINS]! + 0.5 * contour[i]! + 0.25 * contour[(i + 1) % BINS]!;
    }
    contour = next;
  }

  const waist: WaistAnchor = {
    boneName: 'pelvis',
    cutY,
    center: [0, cutY, midZ],
    rx,
    rz,
    contour,
  };

  // ── 5. Upper neck socket anchor (for non-human replacement heads: dragon, bug, lizard, etc.) ──
  const neckLm = lm.neck ?? ([0, H * 0.83, 0] as V3);
  const headLm = lm.head ?? ([0, H * 0.89, 0] as V3);
  const neckYs: number[] = [];
  for (let i = 0; i < vc; i++) {
    if (reg[i] === 2) neckYs.push(sp[i * 3 + 1]!);
  }
  neckYs.sort((a, b) => a - b);
  const neckBaseY = neckYs.length >= 12 ? neckYs[Math.floor(neckYs.length * 0.12)]! : neckLm[1] - 0.02 * hs;
  const neckTopY =
    neckYs.length >= 12
      ? clamp(neckYs[Math.floor(neckYs.length * 0.86)]!, neckLm[1] + 0.015 * hs, face.jawY + 0.045 * hs)
      : clamp(0.5 * (neckLm[1] + headLm[1]), neckLm[1] + 0.025 * hs, face.jawY + 0.03 * hs);
  let nMinX = Infinity, nMaxX = -Infinity, nMinZ = Infinity, nMaxZ = -Infinity;
  const nBand = 0.022 * hs;
  for (let i = 0; i < vc; i++) {
    if (reg[i] !== 2) continue;
    const x = sp[i * 3]!, y = sp[i * 3 + 1]!, z = sp[i * 3 + 2]!;
    if (Math.abs(y - neckTopY) > nBand) continue;
    if (x < nMinX) nMinX = x;
    if (x > nMaxX) nMaxX = x;
    if (z < nMinZ) nMinZ = z;
    if (z > nMaxZ) nMaxZ = z;
  }
  const neckRx = Number.isFinite(nMaxX) && nMaxX > nMinX ? clamp(0.5 * (nMaxX - nMinX), 0.038 * hs, 0.105 * hs) : 0.056 * hs;
  const neckRz = Number.isFinite(nMaxZ) && nMaxZ > nMinZ ? clamp(0.5 * (nMaxZ - nMinZ), 0.038 * hs, 0.105 * hs) : 0.058 * hs;
  const neckMidZ = Number.isFinite(nMinZ) ? 0.5 * (nMinZ + nMaxZ) : neckLm[2];

  const neckAnchor: NeckAnchor = {
    boneName: 'head',
    neckBaseY,
    neckTopY,
    topCenter: [0, neckTopY, neckMidZ],
    rx: neckRx,
    rz: neckRz,
    headSizeScale: skull.size,
  };

  return {
    skull,
    neck: neckAnchor,
    canine,
    wings,
    tail,
    waist,
    heightScale: hs,
  };
}
