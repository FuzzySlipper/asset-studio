/**
 * Built-in canonical tack & anatomy piece generators for `@asset-studio/paracritter`
 * (Workstream F, #11911).
 *
 * Every piece derives its dimensions and seating from the creature's morphed surface,
 * landmarks, and warped anchors, then runs the `make_shells.py`-style clearance pass so
 * the exact same canonical slot piece fits across limb families (`quad-v1`, `avian-v1`, etc.),
 * across `+Z` and `-Z` facing rigs, and across neutral and `warp.js` warped proportions.
 */
import {
  BufferAttribute,
  BufferGeometry,
  Matrix4,
  Mesh,
  MeshStandardMaterial,
  SkinnedMesh,
  Vector3,
  type Vector3Tuple,
} from 'three';
import type {
  CritterLiveRig,
  CritterMorphEvaluation,
  SpeciesRestPoseInfo,
} from '../kernel/types.js';
import { mirrorGeometryX } from '../utils/bone-box.js';
import {
  applyTackBodyClearance,
  buildBodySurfaceCloud,
  buildTrunkBodyCloud,
  enforceTriangleSurfaceClearance,
  sampleDorsalBodyHeight,
  sampleRadialBodyRadius,
  transferBarycentricSkinWeights,
  type BodySurfaceCloud,
} from './clearance.js';
import { createTintableTackMaterial } from './materials.js';
import type {
  BuiltinTackPresetId,
  CanonicalTackSlotId,
  TackClearanceOptions,
  TackPieceOptions,
  TackTintOptions,
} from './types.js';

export interface BuiltTackPart {
  /** Mesh display name (e.g. `'tack.saddle.leather'`). */
  name: string;
  /** World-space geometry (converted into `boneName` local space by fitter unless `skinned === true`). */
  geometry: BufferGeometry;
  material: MeshStandardMaterial;
  /** Target actual bone name in `rig.bonesByName` (for rigid parts). */
  boneName: string;
  /** Optional full list of owning bones for multi-bone skinned parts (e.g., independent left/right reins). */
  boneNames?: readonly string[];
  /** When `true`, `geometry` already carries `skinIndex`/`skinWeight` attributes bound to `rig.skeleton`. */
  skinned?: boolean;
  /** Maximum clearance displacement applied to this part (metres). */
  clearanceAppliedM: number;
}

export interface BuildPresetContext {
  slot: CanonicalTackSlotId;
  preset: BuiltinTackPresetId;
  pieceId: string;
  morph: CritterMorphEvaluation;
  rig: CritterLiveRig;
  restPose: SpeciesRestPoseInfo;
  primaryBone: string;
  boneMap?: Readonly<Record<string, string>>;
  tint?: TackTintOptions;
  clearance?: TackClearanceOptions;
  options?: TackPieceOptions;
  nearest: boolean;
}

export interface BuiltPresetResult {
  parts: BuiltTackPart[];
  reinEndpoints?: {
    bitL: Vector3Tuple;
    bitR: Vector3Tuple;
    handL: Vector3Tuple;
    handR: Vector3Tuple;
  };
  /** Fitted world-space rider pelvis contact point directly above the saddle seat (R11911-7). */
  riderSeatWorld?: Vector3Tuple;
}

function v3(t: Vector3Tuple): Vector3 {
  return new Vector3(t[0], t[1], t[2]);
}

function lerpV3(a: Vector3, b: Vector3, t: number): Vector3 {
  return new Vector3(
    a.x + (b.x - a.x) * t,
    a.y + (b.y - a.y) * t,
    a.z + (b.z - a.z) * t,
  );
}

function makePerpBasis(dir: Vector3): { u: Vector3; v: Vector3 } {
  const d = dir.clone().normalize();
  const ref = Math.abs(d.y) < 0.9 ? new Vector3(0, 1, 0) : new Vector3(1, 0, 0);
  const u = new Vector3().crossVectors(ref, d).normalize();
  const v = new Vector3().crossVectors(d, u).normalize();
  return { u, v };
}

/** Build a closed swept tube along centerline points `pts` with per-point radii `(rx, ry)` and optional bone weights. */
function buildSweptTubeGeometry(
  pts: readonly Vector3[],
  radii: readonly [number, number][],
  radialSegs = 8,
  opts?: {
    closedLoop?: boolean;
    capEnds?: boolean;
    upHint?: Vector3;
    skinBones?: readonly [number, number];
    skinT?: readonly number[];
  },
): BufferGeometry {
  const closed = opts?.closedLoop === true;
  const ringCount = pts.length;
  const cols = radialSegs + 1;
  const positions: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];
  const skinIdx: number[] = [];
  const skinW: number[] = [];
  const hasSkin = Boolean(opts?.skinBones && opts?.skinT);
  const [b0, b1] = opts?.skinBones ?? [0, 0];

  const upHint = (opts?.upHint ?? new Vector3(0, 1, 0)).clone().normalize();
  let prevU: Vector3 | null = null;

  for (let i = 0; i < ringCount; i++) {
    const pPrev = pts[closed ? (i - 1 + ringCount) % ringCount : Math.max(0, i - 1)];
    const pNext = pts[closed ? (i + 1) % ringCount : Math.min(ringCount - 1, i + 1)];
    const tangent = new Vector3().subVectors(pNext, pPrev);
    if (tangent.lengthSq() < 1e-10) tangent.set(0, 1, 0);
    else tangent.normalize();

    let u: Vector3;
    if (prevU) {
      u = prevU.clone().addScaledVector(tangent, -prevU.dot(tangent));
      if (u.lengthSq() < 1e-6) {
        u = makePerpBasis(tangent).u;
      } else {
        u.normalize();
      }
    } else {
      u = new Vector3().crossVectors(upHint, tangent);
      if (u.lengthSq() < 1e-6) u = makePerpBasis(tangent).u;
      else u.normalize();
    }
    const v = new Vector3().crossVectors(tangent, u).normalize();
    prevU = u;

    const [rx, ry] = radii[i];
    const vCoord = ringCount > 1 ? i / (ringCount - 1) : 0;
    const tW = hasSkin ? Math.max(0, Math.min(1, opts!.skinT![i] ?? 0)) : 0;

    for (let j = 0; j < cols; j++) {
      const ang = (j / radialSegs) * Math.PI * 2;
      const ca = Math.cos(ang);
      const sa = Math.sin(ang);
      const px = pts[i].x + u.x * (ca * rx) + v.x * (sa * ry);
      const py = pts[i].y + u.y * (ca * rx) + v.y * (sa * ry);
      const pz = pts[i].z + u.z * (ca * rx) + v.z * (sa * ry);
      positions.push(px, py, pz);
      uvs.push(j / radialSegs, vCoord);
      if (hasSkin) {
        skinIdx.push(b0, b1, 0, 0);
        skinW.push(1 - tW, tW, 0, 0);
      }
    }
  }

  const segRows = closed ? ringCount : ringCount - 1;
  for (let i = 0; i < segRows; i++) {
    const iNext = (i + 1) % ringCount;
    for (let j = 0; j < radialSegs; j++) {
      const a = i * cols + j;
      const b = a + 1;
      const c = iNext * cols + j;
      const d = c + 1;
      indices.push(a, c, b);
      indices.push(b, c, d);
    }
  }

  if (!closed && opts?.capEnds !== false && ringCount >= 2) {
    const startCenterIdx = positions.length / 3;
    positions.push(pts[0].x, pts[0].y, pts[0].z);
    uvs.push(0.5, 0);
    if (hasSkin) {
      const t0 = opts!.skinT![0] ?? 0;
      skinIdx.push(b0, b1, 0, 0);
      skinW.push(1 - t0, t0, 0, 0);
    }
    for (let j = 0; j < radialSegs; j++) {
      indices.push(startCenterIdx, j + 1, j);
    }

    const endCenterIdx = positions.length / 3;
    const last = ringCount - 1;
    positions.push(pts[last].x, pts[last].y, pts[last].z);
    uvs.push(0.5, 1);
    if (hasSkin) {
      const t1 = opts!.skinT![last] ?? 1;
      skinIdx.push(b0, b1, 0, 0);
      skinW.push(1 - t1, t1, 0, 0);
    }
    const base = last * cols;
    for (let j = 0; j < radialSegs; j++) {
      indices.push(endCenterIdx, base + j, base + j + 1);
    }
  }

  const geom = new BufferGeometry();
  geom.setAttribute('position', new BufferAttribute(new Float32Array(positions), 3));
  geom.setAttribute('uv', new BufferAttribute(new Float32Array(uvs), 2));
  if (hasSkin) {
    geom.setAttribute('skinIndex', new BufferAttribute(new Uint16Array(skinIdx), 4));
    geom.setAttribute('skinWeight', new BufferAttribute(new Float32Array(skinW), 4));
  }
  geom.setIndex(indices);
  geom.computeVertexNormals();
  geom.computeBoundingBox();
  geom.computeBoundingSphere();
  return geom;
}

/** Build a solid thickened draped shell from an `(rows x cols)` upper grid and uniform thickness `thicknessM`. */
function buildThickenedGridShell(
  topGrid: readonly (readonly Vector3[])[],
  thicknessM: number,
  normalOffsetDir?: readonly (readonly Vector3[])[],
): BufferGeometry {
  const rows = topGrid.length;
  const cols = topGrid[0].length;
  const layerVerts = rows * cols;
  const positions = new Float32Array(layerVerts * 2 * 3);
  const uvs = new Float32Array(layerVerts * 2 * 2);

  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const idx = r * cols + c;
      const p = topGrid[r][c];
      positions[idx * 3] = p.x;
      positions[idx * 3 + 1] = p.y;
      positions[idx * 3 + 2] = p.z;
      uvs[idx * 2] = cols > 1 ? c / (cols - 1) : 0;
      uvs[idx * 2 + 1] = rows > 1 ? r / (rows - 1) : 0;

      // Bottom/underside vertex pushed down (or opposite local normal) by thicknessM
      const off = normalOffsetDir?.[r]?.[c];
      const bIdx = layerVerts + idx;
      if (off) {
        positions[bIdx * 3] = p.x - off.x * thicknessM;
        positions[bIdx * 3 + 1] = p.y - off.y * thicknessM;
        positions[bIdx * 3 + 2] = p.z - off.z * thicknessM;
      } else {
        positions[bIdx * 3] = p.x;
        positions[bIdx * 3 + 1] = p.y - thicknessM;
        positions[bIdx * 3 + 2] = p.z;
      }
      uvs[bIdx * 2] = uvs[idx * 2];
      uvs[bIdx * 2 + 1] = uvs[idx * 2 + 1];
    }
  }

  const indices: number[] = [];
  for (let r = 0; r < rows - 1; r++) {
    for (let c = 0; c < cols - 1; c++) {
      const a = r * cols + c;
      const b = a + 1;
      const d = (r + 1) * cols + c;
      const e = d + 1;
      // Top surface (outward +Y)
      indices.push(a, d, b);
      indices.push(b, d, e);
      // Bottom surface (inward -Y)
      const ba = layerVerts + a;
      const bb = layerVerts + b;
      const bd = layerVerts + d;
      const be = layerVerts + e;
      indices.push(ba, bb, bd);
      indices.push(bb, be, bd);
    }
  }

  // Stitch the 4 rim edges closed so the shell is solid from every camera angle
  for (let c = 0; c < cols - 1; c++) {
    // r = 0 edge
    const t0 = c, t1 = c + 1;
    const b0 = layerVerts + t0, b1 = layerVerts + t1;
    indices.push(t0, t1, b0, t1, b1, b0);
    // r = rows - 1 edge
    const u0 = (rows - 1) * cols + c, u1 = u0 + 1;
    const ub0 = layerVerts + u0, ub1 = layerVerts + u1;
    indices.push(u0, ub0, u1, u1, ub0, ub1);
  }
  for (let r = 0; r < rows - 1; r++) {
    // c = 0 edge
    const l0 = r * cols, l1 = (r + 1) * cols;
    const lb0 = layerVerts + l0, lb1 = layerVerts + l1;
    indices.push(l0, lb0, l1, l1, lb0, lb1);
    // c = cols - 1 edge
    const r0 = r * cols + (cols - 1), r1 = (r + 1) * cols + (cols - 1);
    const rb0 = layerVerts + r0, rb1 = layerVerts + r1;
    indices.push(r0, r1, rb0, r1, rb1, rb0);
  }

  const geom = new BufferGeometry();
  geom.setAttribute('position', new BufferAttribute(positions, 3));
  geom.setAttribute('uv', new BufferAttribute(uvs, 2));
  geom.setIndex(indices);
  geom.computeVertexNormals();
  geom.computeBoundingBox();
  geom.computeBoundingSphere();
  return geom;
}

/** Merge an array of compatible indexed `BufferGeometry` objects into one geometry. */
function mergeGeometries(geoms: readonly BufferGeometry[]): BufferGeometry {
  let totalVerts = 0;
  let totalIndices = 0;
  let hasSkin = true;
  for (const g of geoms) {
    const p = g.getAttribute('position');
    if (!p) continue;
    totalVerts += p.count;
    const idx = g.getIndex();
    totalIndices += idx ? idx.count : p.count;
    if (!g.getAttribute('skinIndex') || !g.getAttribute('skinWeight')) hasSkin = false;
  }

  const pos = new Float32Array(totalVerts * 3);
  const uv = new Float32Array(totalVerts * 2);
  const skinIdx = hasSkin ? new Uint16Array(totalVerts * 4) : null;
  const skinW = hasSkin ? new Float32Array(totalVerts * 4) : null;
  const outIdx = new Uint32Array(totalIndices);

  let vOff = 0;
  let iOff = 0;
  for (const g of geoms) {
    const p = g.getAttribute('position') as BufferAttribute | undefined;
    if (!p) continue;
    const u = g.getAttribute('uv') as BufferAttribute | undefined;
    const si = hasSkin ? (g.getAttribute('skinIndex') as BufferAttribute) : null;
    const sw = hasSkin ? (g.getAttribute('skinWeight') as BufferAttribute) : null;
    for (let i = 0; i < p.count; i++) {
      pos[(vOff + i) * 3] = p.getX(i);
      pos[(vOff + i) * 3 + 1] = p.getY(i);
      pos[(vOff + i) * 3 + 2] = p.getZ(i);
      if (u) {
        uv[(vOff + i) * 2] = u.getX(i);
        uv[(vOff + i) * 2 + 1] = u.getY(i);
      }
      if (skinIdx && skinW && si && sw) {
        for (let k = 0; k < 4; k++) {
          skinIdx[(vOff + i) * 4 + k] = si.getComponent(i, k);
          skinW[(vOff + i) * 4 + k] = sw.getComponent(i, k);
        }
      }
    }
    const idx = g.getIndex();
    if (idx) {
      for (let i = 0; i < idx.count; i++) outIdx[iOff + i] = idx.getX(i) + vOff;
      iOff += idx.count;
    } else {
      for (let i = 0; i < p.count; i++) outIdx[iOff + i] = vOff + i;
      iOff += p.count;
    }
    vOff += p.count;
  }

  const merged = new BufferGeometry();
  merged.setAttribute('position', new BufferAttribute(pos, 3));
  merged.setAttribute('uv', new BufferAttribute(uv, 2));
  if (skinIdx && skinW) {
    merged.setAttribute('skinIndex', new BufferAttribute(skinIdx, 4));
    merged.setAttribute('skinWeight', new BufferAttribute(skinW, 4));
  }
  merged.setIndex(new BufferAttribute(outIdx, 1));
  merged.computeVertexNormals();
  merged.computeBoundingBox();
  merged.computeBoundingSphere();
  return merged;
}

/** Measure radial cross-section contour around an axis `(origin, dir)` smoothed over `segs` angles. */
function measureClosedRingProfile(
  cloud: BodySurfaceCloud,
  origin: Vector3Tuple,
  dir: Vector3Tuple,
  segs: number,
  reachAxial: number,
  clearanceM: number,
  fallbackRadius: number,
  maxRadius: number,
): { pts: Vector3[]; center: Vector3; u: Vector3; v: Vector3 } {
  const d = new Vector3(dir[0], dir[1], dir[2]).normalize();
  const { u, v } = makePerpBasis(d);
  const rawR = new Float32Array(segs);
  const foundFlags = new Uint8Array(segs);

  for (let i = 0; i < segs; i++) {
    const ang = (i / segs) * Math.PI * 2;
    const rx = u.x * Math.cos(ang) + v.x * Math.sin(ang);
    const ry = u.y * Math.cos(ang) + v.y * Math.sin(ang);
    const rz = u.z * Math.cos(ang) + v.z * Math.sin(ang);
    const bodyR = sampleRadialBodyRadius(cloud, origin, [d.x, d.y, d.z], 0, [rx, ry, rz], reachAxial, 0.78, maxRadius);
    if (bodyR > 0.005) {
      rawR[i] = bodyR + clearanceM;
      foundFlags[i] = 1;
    } else {
      rawR[i] = fallbackRadius + clearanceM;
    }
  }

  // Fill any unhit angle bins from nearest hit neighbors
  let avgHit = 0;
  let hitCount = 0;
  for (let i = 0; i < segs; i++) {
    if (foundFlags[i]) {
      avgHit += rawR[i];
      hitCount++;
    }
  }
  const fillVal = hitCount > 0 ? avgHit / hitCount : fallbackRadius + clearanceM;
  for (let i = 0; i < segs; i++) {
    if (!foundFlags[i]) rawR[i] = fillVal;
  }

  // Smooth contour circumferentially while never shrinking below measured body + clearance floor
  const floorR = Float32Array.from(rawR);
  const smoothR = Float32Array.from(rawR);
  const tmp = new Float32Array(segs);
  for (let it = 0; it < 5; it++) {
    for (let i = 0; i < segs; i++) {
      const prev = smoothR[(i - 1 + segs) % segs];
      const next = smoothR[(i + 1) % segs];
      tmp[i] = Math.max(floorR[i], 0.5 * smoothR[i] + 0.25 * (prev + next));
    }
    smoothR.set(tmp);
  }

  const center = new Vector3(origin[0], origin[1], origin[2]);
  const pts: Vector3[] = [];
  for (let i = 0; i < segs; i++) {
    const ang = (i / segs) * Math.PI * 2;
    const r = smoothR[i];
    pts.push(
      center
        .clone()
        .addScaledVector(u, Math.cos(ang) * r)
        .addScaledVector(v, Math.sin(ang) * r),
    );
  }
  return { pts, center, u, v };
}

function resolveActualBoneIndex(
  rig: CritterLiveRig,
  boneOrCanon: string,
  boneMap?: Readonly<Record<string, string>>,
): number {
  const direct = rig.indexByName.get(boneOrCanon);
  if (direct !== undefined) return direct;
  if (boneMap) {
    for (const [src, canon] of Object.entries(boneMap)) {
      if (canon === boneOrCanon) {
        const idx = rig.indexByName.get(src);
        if (idx !== undefined) return idx;
      }
    }
  }
  return 0;
}

/**
 * Build skinned leather reins from exact `bit_l`/`bit_r` to exact `rein_hand_l`/`rein_hand_r`,
 * routing cleanly around the neck with lateral clearance so they never intersect the neck and
 * their hand endpoints sit at the exact manifest coordinates during animation.
 */
function buildSkinnedReinsPart(
  ctx: BuildPresetContext,
  trunkCloud: BodySurfaceCloud,
  strapHex: string,
): { part: BuiltTackPart; endpoints: NonNullable<BuiltPresetResult['reinEndpoints']> } | null {
  const bitLAnchor = ctx.morph.anchors.bit_l;
  const bitRAnchor = ctx.morph.anchors.bit_r;
  const handLAnchor = ctx.morph.anchors.rein_hand_l;
  const handRAnchor = ctx.morph.anchors.rein_hand_r;
  if (!bitLAnchor || !bitRAnchor || !handLAnchor || !handRAnchor) return null;

  const bitLBoneIdx = resolveActualBoneIndex(ctx.rig, bitLAnchor.bone, ctx.boneMap);
  const handLBoneIdx = resolveActualBoneIndex(ctx.rig, handLAnchor.bone, ctx.boneMap);
  const bitRBoneIdx = resolveActualBoneIndex(ctx.rig, bitRAnchor.bone, ctx.boneMap);
  const handRBoneIdx = resolveActualBoneIndex(ctx.rig, handRAnchor.bone, ctx.boneMap);
  const leftSign = ctx.restPose.facing === '-Z' ? -1 : 1;
  const H = Math.max(ctx.morph.bounds.heightM, 0.25);
  const neckClear = Math.max(0.06, Math.min(0.16, H * 0.072));
  const sag = Math.max(0.025, Math.min(0.07, H * 0.025));
  const strapHalfW = Math.max(0.008, Math.min(0.014, H * 0.0065));
  const strapHalfT = Math.max(0.004, Math.min(0.007, H * 0.0035));

  const bitL = v3(bitLAnchor.worldPosition);
  const bitR = v3(bitRAnchor.worldPosition);
  const handL = v3(handLAnchor.worldPosition);
  const handR = v3(handRAnchor.worldPosition);

  const buildOneRein = (
    start: Vector3,
    end: Vector3,
    sideSign: number,
    skinBones: [number, number],
  ): BufferGeometry => {
    const steps = 14;
    const pts: Vector3[] = [];
    const radii: [number, number][] = [];
    const skinT: number[] = [];

    for (let i = 0; i <= steps; i++) {
      const t = i / steps;
      const arch = Math.sin(t * Math.PI);
      const p = lerpV3(start, end, t);
      p.x += sideSign * neckClear * arch;
      p.y -= sag * arch;

      // Push intermediate rein points laterally outside neck/chest surface if close (never move t=0 or t=1!)
      if (i > 0 && i < steps) {
        const P = trunkCloud.positions;
        let maxAbsX = Math.abs(p.x);
        const bandZ = 0.07;
        const bandY = 0.08;
        for (let b = 0; b < trunkCloud.count; b++) {
          const bx = P[b * 3];
          const by = P[b * 3 + 1];
          const bz = P[b * 3 + 2];
          if (Math.abs(bz - p.z) > bandZ || Math.abs(by - p.y) > bandY) continue;
          if (sideSign > 0 && bx > 0 && bx + 0.032 > maxAbsX) {
            maxAbsX = bx + 0.032;
          } else if (sideSign < 0 && bx < 0 && -bx + 0.032 > maxAbsX) {
            maxAbsX = -bx + 0.032;
          }
        }
        p.x = sideSign * maxAbsX;
      }

      pts.push(p);
      radii.push([strapHalfW, strapHalfT]);
      skinT.push(t);
    }

    return buildSweptTubeGeometry(pts, radii, 6, {
      closedLoop: false,
      capEnds: true,
      upHint: new Vector3(0, 1, 0),
      skinBones,
      skinT,
    });
  };

  // Weight each rein with its own bit and hand anchor bones so independent anchor parents track accurately (R11911-8).
  const leftGeom = buildOneRein(bitL, handL, leftSign, [bitLBoneIdx, handLBoneIdx]);
  const rightGeom = buildOneRein(bitR, handR, -leftSign, [bitRBoneIdx, handRBoneIdx]);
  const merged = mergeGeometries([leftGeom, rightGeom]);
  leftGeom.dispose();
  rightGeom.dispose();

  const mat = createTintableTackMaterial({
    name: `tack.${ctx.pieceId}.reins`,
    kind: 'strap',
    tintHex: strapHex,
    roughness: ctx.tint?.roughness,
    metalness: ctx.tint?.metalness,
    nearest: ctx.nearest,
  });

  const reinBones = [...new Set([bitLAnchor.bone, bitRAnchor.bone, handLAnchor.bone, handRAnchor.bone])];

  return {
    part: {
      name: `tack.${ctx.pieceId}.reins`,
      geometry: merged,
      material: mat,
      boneName: handLAnchor.bone,
      boneNames: reinBones,
      skinned: true,
      clearanceAppliedM: 0.032,
    },
    endpoints: {
      bitL: [bitL.x, bitL.y, bitL.z],
      bitR: [bitR.x, bitR.y, bitR.z],
      handL: [handL.x, handL.y, handL.z],
      handR: [handR.x, handR.y, handR.z],
    },
  };
}

/** Build canonical draped saddle + blanket + girth strap + optional stirrups (`saddle` slot). */
function buildSaddlePreset(ctx: BuildPresetContext): BuiltPresetResult {
  const { morph, restPose } = ctx;
  // Strictly torso-only surface cloud (`region === 0`) for dorsal & girth profiles so saddle NEVER climbs onto neck/head;
  // use `trunkCloud` (`0, 1, 2`) for the final micro `surface-push` pass to clear neck-base junction vertices cleanly.
  const torsoCloud = buildBodySurfaceCloud(morph.skinPositions, morph.skinNormals, morph.topology.regions, new Set([0]));
  const trunkCloud = buildTrunkBodyCloud(morph.skinPositions, morph.skinNormals, morph.topology.regions);
  const facingSign = restPose.facing === '-Z' ? -1 : 1;
  const scaleMult = ctx.options?.scale ?? 1.0;

  const anchor = morph.anchors.saddle;
  const pelvis = v3(morph.landmarks.pelvis ?? [0, morph.bounds.heightM * 0.55, -facingSign * 0.3]);
  const chest = v3(morph.landmarks.chest ?? [0, morph.bounds.heightM * 0.62, facingSign * 0.3]);
  const backMid = v3(anchor?.worldPosition ?? morph.landmarks.back_mid ?? [0, morph.bounds.heightM * 0.72, 0]);
  const rawBelly = v3(morph.landmarks.belly ?? [0, morph.bounds.heightM * 0.42, backMid.z]);

  const spineSpan = Math.max(0.22, Math.abs(chest.z - pelvis.z));
  const H = Math.max(morph.bounds.heightM, 0.3);
  const halfLenBlanket = Math.min(spineSpan * 0.38, Math.max(0.14, H * 0.19)) * scaleMult;

  // Measure true barrel belly floor (strictly midline torso near saddle Z, excluding limbs)
  const bellyYFloorClamp = Math.max(morph.bounds.min[1] + H * 0.26, Math.min(pelvis.y, chest.y) - H * 0.28);
  let measuredBellyY = Infinity;
  for (let i = 0; i < torsoCloud.count; i++) {
    const x = torsoCloud.positions[i * 3];
    const y = torsoCloud.positions[i * 3 + 1];
    const z = torsoCloud.positions[i * 3 + 2];
    if (Math.abs(z - backMid.z) <= halfLenBlanket * 0.85 && Math.abs(x - backMid.x) <= Math.max(0.12, morph.bounds.widthM * 0.22)) {
      if (y >= bellyYFloorClamp && y < measuredBellyY) measuredBellyY = y;
    }
  }
  const bellyY = Number.isFinite(measuredBellyY)
    ? Math.max(bellyYFloorClamp, measuredBellyY)
    : Math.max(bellyYFloorClamp, rawBelly.y);
  const belly = new Vector3(backMid.x, bellyY, backMid.z);
  const barrelDepth = Math.max(0.14, backMid.y - belly.y);

  // Measure actual trunk half-width around the saddle longitudinal band (strictly upper barrel)
  let trunkHalfW = 0;
  for (let i = 0; i < torsoCloud.count; i++) {
    const x = torsoCloud.positions[i * 3];
    const y = torsoCloud.positions[i * 3 + 1];
    const z = torsoCloud.positions[i * 3 + 2];
    if (Math.abs(z - backMid.z) <= halfLenBlanket && y >= belly.y && y <= backMid.y + barrelDepth * 0.45) {
      if (Math.abs(x - backMid.x) > trunkHalfW) trunkHalfW = Math.abs(x - backMid.x);
    }
  }
  trunkHalfW = Math.max(0.08, Math.min(morph.bounds.widthM * 0.48, trunkHalfW || morph.bounds.widthM * 0.35));

  const reachM = ctx.clearance?.reachM ?? Math.max(0.08, trunkHalfW * 0.35);
  const clearanceBlanket = ctx.clearance?.clearanceM ?? Math.max(0.018, H * 0.012);
  const blanketThickness = Math.max(0.008, H * 0.006);
  const leatherThickness = Math.max(0.012, H * 0.0085);
  const maxDorsalY = backMid.y + Math.min(barrelDepth * 0.42, H * 0.11);
  const minSkirtY = belly.y + barrelDepth * 0.36;

  // Sample dorsal height profile across (rows along +Z, cols along +X) directly on the morphed torso.
  // Keeping rows ordered by +Z guarantees consistent outward (+Y) normals on both +Z and -Z facing rigs.
  const buildDrapedLayer = (
    halfW: number,
    halfL: number,
    cols: number,
    rows: number,
    baseLift: number,
    thickness: number,
    sculptedSeat: boolean,
  ): { geom: BufferGeometry; clearanceAppliedM: number } => {
    const grid: Vector3[][] = [];
    const floorGrid: number[][] = [];
    const baseGridY: number[][] = [];
    const fallbackTopY = backMid.y;

    for (let r = 0; r < rows; r++) {
      const zFrac = rows > 1 ? (r / (rows - 1)) * 2 - 1 : 0; // -1 (-Z) -> +1 (+Z)
      const alongForward = zFrac * facingSign; // -1 posterior -> +1 anterior
      const z = backMid.z + zFrac * halfL;
      const rowPts: Vector3[] = [];
      const rowFloor: number[] = [];
      const rowBase: number[] = [];
      for (let c = 0; c < cols; c++) {
        const uFrac = cols > 1 ? (c / (cols - 1)) * 2 - 1 : 0; // -1 (-X) -> +1 (+X)
        const x = backMid.x + uFrac * halfW;

        const rawTop = sampleDorsalBodyHeight(torsoCloud, x, z, reachM, minSkirtY - 0.06);
        const top = rawTop > -Infinity ? Math.min(rawTop, maxDorsalY) : -Infinity;
        const edgeRatio = Math.min(1.0, Math.abs(x - backMid.x) / Math.max(trunkHalfW, 0.05));
        const barrelFallback = Math.max(
          minSkirtY,
          fallbackTopY - Math.pow(edgeRatio, 2) * barrelDepth * 0.48,
        );

        const clampedSurfY = Math.max(minSkirtY, top > -Infinity ? top : barrelFallback);
        const reqOuter = top > -Infinity ? Math.max(minSkirtY, top) + baseLift + thickness : -Infinity;
        let y = Math.max(clampedSurfY + baseLift + thickness, reqOuter);

        if (sculptedSeat) {
          // Raised front pommel (+alongForward) and rear cantle (-alongForward) along dorsal midline
          const across = Math.min(1, Math.abs(uFrac) / 0.65);
          const centerBell = Math.max(0, 1 - across * across);
          const pommel = Math.max(0, (alongForward - 0.35) / 0.65) * Math.min(H * 0.042, barrelDepth * 0.16);
          const cantle = Math.max(0, (-alongForward - 0.30) / 0.70) * Math.min(H * 0.055, barrelDepth * 0.21);
          const seatPad = Math.min(H * 0.012, barrelDepth * 0.05);
          y += centerBell * (pommel + cantle + seatPad);
        }

        rowPts.push(new Vector3(x, y, z));
        rowFloor.push(reqOuter);
        rowBase.push(y);
      }
      grid.push(rowPts);
      floorGrid.push(rowFloor);
      baseGridY.push(rowBase);
    }

    // Smooth dorsal heights laterally & longitudinally (make_shells.py ease pass) while never dipping below floor
    const easeIters = ctx.clearance?.easeIters ?? 6;
    let maxRise = 0;
    for (let it = 0; it < easeIters; it++) {
      const nextY: number[][] = grid.map((row) => row.map((p) => p.y));
      for (let r = 1; r < rows - 1; r++) {
        for (let c = 1; c < cols - 1; c++) {
          const avg =
            0.25 *
            (grid[r - 1][c].y + grid[r + 1][c].y + grid[r][c - 1].y + grid[r][c + 1].y);
          nextY[r][c] = Math.max(floorGrid[r][c], baseGridY[r][c], 0.5 * grid[r][c].y + 0.5 * avg);
        }
      }
      for (let r = 0; r < rows; r++) {
        for (let c = 0; c < cols; c++) {
          const rise = nextY[r][c] - baseGridY[r][c];
          if (rise > maxRise) maxRise = rise;
          grid[r][c].y = nextY[r][c];
        }
      }
    }

    const geom = buildThickenedGridShell(grid, thickness);
    const surfPush = applyTackBodyClearance(geom, trunkCloud, {
      ...ctx.clearance,
      mode: 'surface-push',
      clearanceM: Math.max(0.012, baseLift * 0.72),
      reachM: Math.max(0.08, reachM),
      easeIters: 3,
    });
    return { geom, clearanceAppliedM: Math.max(baseLift, maxRise, surfPush) };
  };

  const blanketHalfW = Math.min(trunkHalfW * 0.96, trunkHalfW) * scaleMult;
  const leatherHalfW = Math.min(trunkHalfW * 0.84, trunkHalfW * 0.9) * scaleMult;
  const leatherHalfL = halfLenBlanket * 0.82;

  const blanketRes = buildDrapedLayer(
    blanketHalfW,
    halfLenBlanket,
    17,
    13,
    clearanceBlanket,
    blanketThickness,
    false,
  );
  const leatherRes = buildDrapedLayer(
    leatherHalfW,
    leatherHalfL,
    15,
    11,
    clearanceBlanket + blanketThickness + 0.005,
    leatherThickness,
    true,
  );

  // Girth cinch strap hugging the thorax around the saddle axis (clamped strictly to barrel radius!)
  const girthHalfThick = Math.max(0.009, Math.min(0.018, barrelDepth * 0.032));
  const girthHalfWidth = Math.max(0.020, Math.min(0.038, barrelDepth * 0.072));
  const girthOrigin: Vector3Tuple = [
    backMid.x,
    (backMid.y + belly.y) * 0.5,
    backMid.z + facingSign * halfLenBlanket * 0.12,
  ];
  const girthMaxR = Math.max(trunkHalfW * 1.18, barrelDepth * 0.60);
  const girthProfile = measureClosedRingProfile(
    torsoCloud,
    girthOrigin,
    [0, 0, facingSign],
    28,
    Math.max(0.06, halfLenBlanket * 0.28),
    clearanceBlanket + girthHalfThick,
    Math.min(trunkHalfW, barrelDepth * 0.52),
    girthMaxR,
  );
  const girthGeom = buildSweptTubeGeometry(
    girthProfile.pts,
    girthProfile.pts.map(() => [girthHalfThick, girthHalfWidth]),
    6,
    { closedLoop: true },
  );
  applyTackBodyClearance(girthGeom, torsoCloud, {
    ...ctx.clearance,
    mode: 'radial',
    clearanceM: clearanceBlanket * 0.6,
    reachM: Math.max(0.08, halfLenBlanket * 0.30),
  }, {
    origin: girthOrigin,
    dir: [0, 0, facingSign],
    maxRadius: girthMaxR,
  });
  applyTackBodyClearance(girthGeom, trunkCloud, {
    ...ctx.clearance,
    mode: 'surface-push',
    clearanceM: Math.max(0.012, clearanceBlanket * 0.72),
    reachM: Math.max(0.08, reachM),
    easeIters: 2,
  });

  // Enforce exact triangle-surface clearance against trunk/neck triangles so coarse body faces
  // never poke through the saddle blanket, leather, or girth (R11911-4), then transfer smooth
  // barycentric skin weights so the saddle flexes cleanly with spine deformation across all phases.
  const trunkRegions = new Set<number>([0, 1, 2]);
  const torsoRegions = new Set<number>([0]);
  const blanketTriClear = enforceTriangleSurfaceClearance(
    blanketRes.geom,
    morph,
    trunkRegions,
    Math.max(0.014, clearanceBlanket * 0.78),
    Math.max(0.28, trunkHalfW * 1.1),
  );
  const leatherTriClear = enforceTriangleSurfaceClearance(
    leatherRes.geom,
    morph,
    trunkRegions,
    Math.max(0.018, clearanceBlanket + blanketThickness * 0.6),
    Math.max(0.28, trunkHalfW * 1.1),
  );
  enforceTriangleSurfaceClearance(
    girthGeom,
    morph,
    trunkRegions,
    Math.max(0.014, clearanceBlanket * 0.78),
    Math.max(0.28, trunkHalfW * 1.1),
  );
  transferBarycentricSkinWeights(blanketRes.geom, morph, ctx.rig, torsoRegions, ctx.primaryBone);
  transferBarycentricSkinWeights(leatherRes.geom, morph, ctx.rig, torsoRegions, ctx.primaryBone);
  transferBarycentricSkinWeights(girthGeom, morph, ctx.rig, torsoRegions, ctx.primaryBone);

  // Measure the exact fitted top leather surface height directly at the seat pad so
  // `rider_seat` sits cleanly above the fitted saddle leather (R11911-7).
  const leatherPos = leatherRes.geom.getAttribute('position') as BufferAttribute;
  let seatTopY = -Infinity;
  const seatRadiusX = Math.max(0.09, leatherHalfW * 0.45);
  const seatRadiusZ = Math.max(0.09, leatherHalfL * 0.45);
  for (let i = 0; i < leatherPos.count; i++) {
    const lx = leatherPos.getX(i);
    const ly = leatherPos.getY(i);
    const lz = leatherPos.getZ(i);
    if (Math.abs(lx - backMid.x) <= seatRadiusX && Math.abs(lz - backMid.z) <= seatRadiusZ) {
      if (ly > seatTopY) seatTopY = ly;
    }
  }
  const riderSeatWorld: Vector3Tuple = [
    Number(backMid.x.toFixed(4)),
    Number(((seatTopY > -Infinity ? seatTopY : backMid.y + clearanceBlanket + blanketThickness + leatherThickness) + 0.006).toFixed(4)),
    Number(backMid.z.toFixed(4)),
  ];

  const leatherHex = ctx.tint?.primary ?? '#5c361e';
  const blanketHex = ctx.tint?.secondary ?? '#7d2820';
  const metalHex = ctx.tint?.metal ?? '#b8964c';

  const parts: BuiltTackPart[] = [
    {
      name: `tack.${ctx.pieceId}.blanket`,
      geometry: blanketRes.geom,
      material: createTintableTackMaterial({
        name: `tack.${ctx.pieceId}.blanket`,
        kind: 'blanket',
        tintHex: blanketHex,
        roughness: ctx.tint?.roughness,
        metalness: ctx.tint?.metalness,
        nearest: ctx.nearest,
      }),
      boneName: ctx.primaryBone,
      skinned: true,
      clearanceAppliedM: Math.max(blanketRes.clearanceAppliedM, blanketTriClear),
    },
    {
      name: `tack.${ctx.pieceId}.leather`,
      geometry: leatherRes.geom,
      material: createTintableTackMaterial({
        name: `tack.${ctx.pieceId}.leather`,
        kind: 'leather',
        tintHex: leatherHex,
        roughness: ctx.tint?.roughness,
        metalness: ctx.tint?.metalness,
        nearest: ctx.nearest,
      }),
      boneName: ctx.primaryBone,
      skinned: true,
      clearanceAppliedM: Math.max(leatherRes.clearanceAppliedM, leatherTriClear),
    },
    {
      name: `tack.${ctx.pieceId}.girth`,
      geometry: girthGeom,
      material: createTintableTackMaterial({
        name: `tack.${ctx.pieceId}.girth`,
        kind: 'strap',
        tintHex: leatherHex,
        roughness: ctx.tint?.roughness,
        metalness: ctx.tint?.metalness,
        nearest: ctx.nearest,
      }),
      boneName: ctx.primaryBone,
      skinned: true,
      clearanceAppliedM: clearanceBlanket * 0.9,
    },
  ];

  // Optional stirrup leathers + irons dropping to `stirrup_l` / `stirrup_r`
  if (ctx.options?.includeStirrups !== false && morph.anchors.stirrup_l && morph.anchors.stirrup_r) {
    const strapGeoms: BufferGeometry[] = [];
    const ironGeoms: BufferGeometry[] = [];
    const ironR = Math.max(0.032, H * 0.028);
    const tubeR = Math.max(0.005, H * 0.0045);

    for (const anchor of [morph.anchors.stirrup_l, morph.anchors.stirrup_r]) {
      const foot = v3(anchor.worldPosition);
      const sideSign = foot.x >= backMid.x ? 1 : -1;
      const topX = backMid.x + sideSign * (leatherHalfW * 0.84);
      const topBodyY = sampleDorsalBodyHeight(torsoCloud, topX, foot.z, reachM, minSkirtY - 0.04);
      const top = new Vector3(
        topX,
        Math.min(maxDorsalY, topBodyY > -Infinity ? topBodyY : backMid.y) + clearanceBlanket + blanketThickness + 0.012,
        foot.z,
      );
      // Clamp stirrup tread near lower barrel, keeping iron ring radius clear of the flank
      const clampedFoot = foot.clone();
      clampedFoot.y = Math.max(belly.y - barrelDepth * 0.16, clampedFoot.y);
      const minStirrupX = trunkHalfW + clearanceBlanket + ironR * 0.85 + 0.02;
      clampedFoot.x = backMid.x + sideSign * Math.max(Math.abs(clampedFoot.x - backMid.x), minStirrupX);
      const mid = lerpV3(top, clampedFoot, 0.5);
      mid.x = backMid.x + sideSign * Math.max(Math.abs(mid.x - backMid.x), minStirrupX);
      strapGeoms.push(
        buildSweptTubeGeometry(
          [top, mid, clampedFoot.clone().add(new Vector3(0, ironR, 0))],
          [
            [tubeR * 1.4, tubeR * 0.7],
            [tubeR * 1.4, tubeR * 0.7],
            [tubeR * 1.4, tubeR * 0.7],
          ],
          6,
        ),
      );
      // Stirrup iron loop around `clampedFoot`
      const loopPts: Vector3[] = [];
      for (let k = 0; k < 10; k++) {
        const a = (k / 10) * Math.PI * 2;
        loopPts.push(
          new Vector3(
            clampedFoot.x + Math.sin(a) * ironR * 0.75,
            clampedFoot.y + ironR * 0.5 - Math.cos(a) * ironR * 0.65,
            clampedFoot.z,
          ),
        );
      }
      ironGeoms.push(
        buildSweptTubeGeometry(
          loopPts,
          loopPts.map(() => [tubeR, tubeR]),
          6,
          { closedLoop: true },
        ),
      );
    }

    const mergedStraps = mergeGeometries(strapGeoms);
    enforceTriangleSurfaceClearance(
      mergedStraps,
      morph,
      trunkRegions,
      Math.max(0.012, clearanceBlanket * 0.72),
      Math.max(0.24, trunkHalfW),
    );
    const mergedIrons = mergeGeometries(ironGeoms);
    enforceTriangleSurfaceClearance(
      mergedIrons,
      morph,
      trunkRegions,
      Math.max(0.012, clearanceBlanket * 0.72),
      Math.max(0.24, trunkHalfW),
    );
    for (const g of strapGeoms) g.dispose();
    for (const g of ironGeoms) g.dispose();

    parts.push(
      {
        name: `tack.${ctx.pieceId}.stirrup_straps`,
        geometry: mergedStraps,
        material: createTintableTackMaterial({
          name: `tack.${ctx.pieceId}.stirrup_straps`,
          kind: 'strap',
          tintHex: leatherHex,
          nearest: ctx.nearest,
        }),
        boneName: ctx.primaryBone,
        clearanceAppliedM: 0.02,
      },
      {
        name: `tack.${ctx.pieceId}.stirrup_irons`,
        geometry: mergedIrons,
        material: createTintableTackMaterial({
          name: `tack.${ctx.pieceId}.stirrup_irons`,
          kind: 'metal',
          tintHex: metalHex,
          nearest: ctx.nearest,
        }),
        boneName: ctx.primaryBone,
        clearanceAppliedM: 0.02,
      },
    );
  }

  return { parts, riderSeatWorld };
}

/** Build canonical neck collar + ventral brass ring/bell (`collar` slot). */
function buildCollarPreset(ctx: BuildPresetContext): BuiltPresetResult {
  const { morph, restPose } = ctx;
  // Include neck + torso junction (`2, 0`) while capping `maxR` to neck scale so chest/shoulders clear cleanly without ballooning on tall birds
  const neckCloud = buildBodySurfaceCloud(morph.skinPositions, morph.skinNormals, morph.topology.regions, new Set([2, 0]));
  const facingSign = restPose.facing === '-Z' ? -1 : 1;
  const H = Math.max(morph.bounds.heightM, 0.25);
  const scaleMult = ctx.options?.scale ?? 1.0;

  const chest = v3(morph.landmarks.chest ?? [0, H * 0.6, 0]);
  const head = v3(morph.landmarks.head ?? [0, H * 0.82, facingSign * 0.35]);
  const collarOrigin = v3(ctx.morph.anchors.collar?.worldPosition ?? lerpV3(chest, head, 0.35));

  const neckVec = new Vector3().subVectors(head, chest);
  const neckLen = Math.max(0.14, neckVec.length());
  const neckAxis = neckVec.lengthSq() > 1e-6 ? neckVec.clone().normalize() : new Vector3(0, 0.7, facingSign * 0.7).normalize();

  const clearanceM = ctx.clearance?.clearanceM ?? Math.max(0.014, Math.min(0.03, H * 0.010));
  const reachAxial = ctx.clearance?.reachM ?? Math.max(0.06, Math.min(0.16, neckLen * 0.24));
  const fallbackR = Math.max(0.045, Math.min(morph.bounds.widthM * 0.22, neckLen * 0.26));
  const maxR = Math.max(fallbackR * 2.2, Math.min(morph.bounds.widthM * 0.44, neckLen * 0.55));
  const bandThick = Math.max(0.011, Math.min(0.024, H * 0.008)) * scaleMult;
  const bandWidth = Math.max(0.024, Math.min(0.055, H * 0.018)) * scaleMult;

  const profile = measureClosedRingProfile(
    neckCloud,
    [collarOrigin.x, collarOrigin.y, collarOrigin.z],
    [neckAxis.x, neckAxis.y, neckAxis.z],
    28,
    reachAxial,
    clearanceM + bandThick,
    fallbackR,
    maxR,
  );

  const ringGeom = buildSweptTubeGeometry(
    profile.pts,
    profile.pts.map(() => [bandThick, bandWidth]),
    8,
    { closedLoop: true },
  );

  const clearanceApplied = applyTackBodyClearance(
    ringGeom,
    neckCloud,
    { ...ctx.clearance, mode: 'radial', clearanceM: Math.max(0.006, clearanceM * 0.6), reachM: reachAxial },
    { origin: [collarOrigin.x, collarOrigin.y, collarOrigin.z], dir: [neckAxis.x, neckAxis.y, neckAxis.z], maxRadius: maxR },
  );
  const surfPush = applyTackBodyClearance(ringGeom, neckCloud, {
    ...ctx.clearance,
    mode: 'surface-push',
    clearanceM: Math.max(0.008, clearanceM * 0.6),
    reachM: Math.max(0.08, reachAxial),
    easeIters: 2,
  });

  const primaryHex = ctx.tint?.primary ?? '#6d3a24';
  const metalHex = ctx.tint?.metal ?? '#c8a24a';

  // Enforce exact triangle-surface clearance and transfer smooth barycentric neck/chest skin
  // weights so the collar stays outside the animated neck/chest across all walk/run phases (R11911-4).
  const collarRegions = new Set<number>([2, 0]);
  const triClear = enforceTriangleSurfaceClearance(
    ringGeom,
    morph,
    collarRegions,
    Math.max(0.014, clearanceM * 0.9),
    Math.max(0.28, maxR),
  );
  transferBarycentricSkinWeights(ringGeom, morph, ctx.rig, collarRegions, ctx.primaryBone);

  const parts: BuiltTackPart[] = [
    {
      name: `tack.${ctx.pieceId}.band`,
      geometry: ringGeom,
      material: createTintableTackMaterial({
        name: `tack.${ctx.pieceId}.band`,
        kind: 'leather',
        tintHex: primaryHex,
        roughness: ctx.tint?.roughness,
        metalness: ctx.tint?.metalness,
        nearest: ctx.nearest,
      }),
      boneName: ctx.primaryBone,
      skinned: true,
      clearanceAppliedM: Math.max(clearanceM, clearanceApplied, surfPush, triClear),
    },
  ];

  // Ventral brass ring / pendant tag hanging from the lowest collar point
  if (ctx.options?.includeBell !== false) {
    let lowestPt = profile.pts[0];
    for (const pt of profile.pts) {
      if (pt.y < lowestPt.y) lowestPt = pt;
    }
    const ringR = Math.max(0.022, H * 0.019) * scaleMult;
    const tagCenter = lowestPt.clone().add(new Vector3(0, -(bandThick + ringR * 0.85), facingSign * bandThick * 0.4));
    const tagPts: Vector3[] = [];
    for (let k = 0; k < 12; k++) {
      const a = (k / 12) * Math.PI * 2;
      tagPts.push(
        new Vector3(
          tagCenter.x + Math.cos(a) * ringR,
          tagCenter.y + Math.sin(a) * ringR,
          tagCenter.z,
        ),
      );
    }
    const bellGeom = buildSweptTubeGeometry(
      tagPts,
      tagPts.map(() => [ringR * 0.28, ringR * 0.28]),
      6,
      { closedLoop: true },
    );
    enforceTriangleSurfaceClearance(
      bellGeom,
      morph,
      collarRegions,
      Math.max(0.012, clearanceM * 0.75),
      Math.max(0.24, maxR),
    );
    transferBarycentricSkinWeights(bellGeom, morph, ctx.rig, collarRegions, ctx.primaryBone);
    parts.push({
      name: `tack.${ctx.pieceId}.ring`,
      geometry: bellGeom,
      material: createTintableTackMaterial({
        name: `tack.${ctx.pieceId}.ring`,
        kind: 'metal',
        tintHex: metalHex,
        nearest: ctx.nearest,
      }),
      boneName: ctx.primaryBone,
      skinned: true,
      clearanceAppliedM: clearanceM,
    });
  }

  return { parts };
}

/** Build paired horns or branched antlers mounted on the skull crown (`horns` slot). */
function buildHornsPreset(ctx: BuildPresetContext): BuiltPresetResult {
  const { morph, restPose } = ctx;
  const facingSign = restPose.facing === '-Z' ? -1 : 1;
  const leftSign = facingSign;
  const scaleMult = ctx.options?.scale ?? 1.0;

  const head = v3(morph.landmarks.head ?? [0, morph.bounds.heightM * 0.8, facingSign * 0.35]);
  const snout = v3(morph.landmarks.snout_tip ?? head.clone().add(new Vector3(0, -0.04, facingSign * 0.25)));
  const crown = v3(morph.landmarks.crown ?? head.clone().add(new Vector3(0, 0.12, 0)));
  const anchorPos = v3(ctx.morph.anchors.horns?.worldPosition ?? crown);

  const headSpan = Math.max(0.10, head.distanceTo(snout));
  const hornLen = Math.max(0.18, headSpan * 1.05) * scaleMult;
  const baseRadius = Math.max(0.018, headSpan * 0.115) * scaleMult;
  const rootSepX = Math.max(0.032, headSpan * 0.22);

  // Sample exact skull crown surface height strictly on head vertices (never wispy dorsal feather tips)
  const headOnly = buildBodySurfaceCloud(morph.skinPositions, morph.skinNormals, morph.topology.regions, new Set([1]));
  const headCloud =
    headOnly.count >= 12
      ? headOnly
      : buildBodySurfaceCloud(morph.skinPositions, morph.skinNormals, morph.topology.regions, null);
  const rootX = anchorPos.x + leftSign * rootSepX;
  const rootZ = head.z + facingSign * headSpan * 0.06;
  const sampledY = sampleDorsalBodyHeight(headCloud, rootX, rootZ, Math.max(0.04, headSpan * 0.20), head.y - 0.04);
  const cappedCrownY = Math.min(sampledY > -Infinity ? sampledY : crown.y, head.y + headSpan * 0.30);
  const rootY = Math.max(head.y + baseRadius * 0.25, cappedCrownY - baseRadius * 0.45);

  const style =
    ctx.preset === 'antlers' ? 'antlers' : ctx.options?.hornStyle ?? 'curved';

  const makeBranch = (
    origin: Vector3,
    dirFn: (t: number) => Vector3,
    len: number,
    r0: number,
    steps = 12,
  ): BufferGeometry => {
    const pts: Vector3[] = [];
    const radii: [number, number][] = [];
    for (let i = 0; i <= steps; i++) {
      const t = i / steps;
      const offset = dirFn(t).multiplyScalar(len);
      pts.push(origin.clone().add(offset));
      const r = Math.max(0.003, r0 * Math.pow(1 - t * 0.88, 1.1));
      radii.push([r, r]);
    }
    return buildSweptTubeGeometry(pts, radii, 10, { closedLoop: false, capEnds: true });
  };

  const root = new Vector3(rootX, rootY, rootZ);
  const leftParts: BufferGeometry[] = [];

  if (style === 'antlers') {
    // Main sweeping antler beam
    const beamPt = (t: number) =>
      new Vector3(
        leftSign * (0.58 * t + 0.22 * Math.sin(t * Math.PI)),
        0.82 * t + 0.18 * t * t,
        facingSign * (-0.42 * t + 0.35 * t * t),
      );
    leftParts.push(makeBranch(root, beamPt, hornLen * 1.25, baseRadius * 0.78, 14));
    // Brow tine (forward)
    const browStart = root.clone().add(beamPt(0.24).multiplyScalar(hornLen * 1.25));
    leftParts.push(
      makeBranch(
        browStart,
        (t) => new Vector3(leftSign * 0.15 * t, 0.55 * t, facingSign * 0.82 * t),
        hornLen * 0.42,
        baseRadius * 0.42,
        7,
      ),
    );
    // Mid royal tine (upward & forward)
    const midStart = root.clone().add(beamPt(0.56).multiplyScalar(hornLen * 1.25));
    leftParts.push(
      makeBranch(
        midStart,
        (t) => new Vector3(leftSign * 0.25 * t, 0.88 * t, facingSign * 0.44 * t),
        hornLen * 0.48,
        baseRadius * 0.38,
        7,
      ),
    );
    // Rear crown tine
    const topStart = root.clone().add(beamPt(0.78).multiplyScalar(hornLen * 1.25));
    leftParts.push(
      makeBranch(
        topStart,
        (t) => new Vector3(leftSign * 0.42 * t, 0.85 * t, -facingSign * 0.25 * t),
        hornLen * 0.36,
        baseRadius * 0.32,
        6,
      ),
    );
  } else if (style === 'ram') {
    leftParts.push(
      makeBranch(
        root,
        (t) => {
          const ang = t * Math.PI * 1.35;
          return new Vector3(
            leftSign * (0.35 * t + 0.38 * Math.sin(ang * 0.5)),
            0.35 * Math.sin(ang) + 0.15 * (1 - t),
            facingSign * (-0.45 * (1 - Math.cos(ang)) + 0.25 * Math.sin(ang)),
          );
        },
        hornLen * 1.05,
        baseRadius * 1.15,
        16,
      ),
    );
  } else if (style === 'straight') {
    leftParts.push(
      makeBranch(
        root,
        (t) => new Vector3(leftSign * 0.34 * t, 0.92 * t, -facingSign * 0.22 * t),
        hornLen,
        baseRadius,
        10,
      ),
    );
  } else {
    // Classic sweeping curved horns (outward, back, then curving gracefully up & forward at tips)
    leftParts.push(
      makeBranch(
        root,
        (t) =>
          new Vector3(
            leftSign * (0.48 * t + 0.16 * Math.sin(t * Math.PI)),
            0.76 * t + 0.22 * t * t,
            facingSign * (-0.46 * Math.sin(t * Math.PI * 0.72) + 0.22 * t * t),
          ),
        hornLen,
        baseRadius,
        14,
      ),
    );
  }

  const leftMerged = mergeGeometries(leftParts);
  for (const g of leftParts) g.dispose();
  const rightMirrored = mirrorGeometryX(leftMerged);
  const bothHorns = mergeGeometries([leftMerged, rightMirrored]);
  leftMerged.dispose();
  rightMirrored.dispose();

  const hornHex = ctx.tint?.primary ?? (style === 'antlers' ? '#9f8769' : '#cbbca2');
  return {
    parts: [
      {
        name: `tack.${ctx.pieceId}.horns`,
        geometry: bothHorns,
        material: createTintableTackMaterial({
          name: `tack.${ctx.pieceId}.horns`,
          kind: 'horn',
          tintHex: hornHex,
          roughness: ctx.tint?.roughness,
          metalness: ctx.tint?.metalness,
          nearest: ctx.nearest,
        }),
        boneName: ctx.primaryBone,
        clearanceAppliedM: 0.008,
      },
    ],
  };
}

/** Build canonical bridle headstall + bit rings + optional skinned reins (`bridle` slot). */
function buildBridlePreset(ctx: BuildPresetContext): BuiltPresetResult {
  const { morph, restPose } = ctx;
  const fullCloud = buildBodySurfaceCloud(morph.skinPositions, morph.skinNormals, morph.topology.regions, null);
  const trunkCloud = buildTrunkBodyCloud(morph.skinPositions, morph.skinNormals, morph.topology.regions);
  const facingSign = restPose.facing === '-Z' ? -1 : 1;
  const leftSign = facingSign;

  const head = v3(morph.landmarks.head ?? [0, morph.bounds.heightM * 0.8, facingSign * 0.35]);
  const snout = v3(morph.landmarks.snout_tip ?? head.clone().add(new Vector3(0, -0.05, facingSign * 0.28)));
  const crown = v3(morph.landmarks.crown ?? head.clone().add(new Vector3(0, 0.10, 0)));
  const headSpan = Math.max(0.10, head.distanceTo(snout));
  const muzzleAxis = new Vector3().subVectors(snout, head).normalize();
  const clearanceM = ctx.clearance?.clearanceM ?? Math.max(0.011, headSpan * 0.032);
  const strapR = Math.max(0.007, headSpan * 0.024);

  const strapGeoms: BufferGeometry[] = [];
  const metalGeoms: BufferGeometry[] = [];

  // 1. Noseband loop around the muzzle (~65% from head to snout)
  const noseCenter = lerpV3(head, snout, 0.65);
  const noseProfile = measureClosedRingProfile(
    fullCloud,
    [noseCenter.x, noseCenter.y, noseCenter.z],
    [muzzleAxis.x, muzzleAxis.y, muzzleAxis.z],
    22,
    Math.max(0.03, headSpan * 0.14),
    clearanceM + strapR,
    headSpan * 0.20,
    headSpan * 0.55,
  );
  strapGeoms.push(
    buildSweptTubeGeometry(
      noseProfile.pts,
      noseProfile.pts.map(() => [strapR * 0.8, strapR * 1.35]),
      6,
      { closedLoop: true },
    ),
  );

  // 2. Crownpiece / brow loop around head behind eyes (~22% from head to snout; capped below ear tips)
  const browCenter = lerpV3(head, snout, 0.22);
  const browProfile = measureClosedRingProfile(
    fullCloud,
    [browCenter.x, browCenter.y, browCenter.z],
    [muzzleAxis.x, muzzleAxis.y, muzzleAxis.z],
    22,
    Math.max(0.03, headSpan * 0.12),
    clearanceM + strapR,
    headSpan * 0.22,
    headSpan * 0.36,
  );
  strapGeoms.push(
    buildSweptTubeGeometry(
      browProfile.pts,
      browProfile.pts.map(() => [strapR * 0.8, strapR * 1.25]),
      6,
      { closedLoop: true },
    ),
  );

  // 3. Left & right cheekpieces connecting crown/brow down to bit rings
  const bitL = v3(
    morph.anchors.bit_l?.worldPosition ??
      lerpV3(head, snout, 0.76).add(new Vector3(leftSign * headSpan * 0.24, -headSpan * 0.06, 0)),
  );
  const bitR = v3(
    morph.anchors.bit_r?.worldPosition ??
      lerpV3(head, snout, 0.76).add(new Vector3(-leftSign * headSpan * 0.24, -headSpan * 0.06, 0)),
  );
  const crownTop = new Vector3(head.x, crown.y + clearanceM, head.z);

  for (const [sideSign, bitPt] of [
    [leftSign, bitL],
    [-leftSign, bitR],
  ] as const) {
    const temple = new Vector3(
      head.x + sideSign * Math.max(Math.abs(bitPt.x - head.x) * 1.05, headSpan * 0.24),
      (crownTop.y + head.y) * 0.52,
      head.z + facingSign * headSpan * 0.12,
    );
    const cheekMid = lerpV3(temple, bitPt, 0.5);
    cheekMid.x = head.x + sideSign * Math.max(Math.abs(cheekMid.x - head.x), Math.abs(bitPt.x - head.x) + 0.008);
    strapGeoms.push(
      buildSweptTubeGeometry(
        [crownTop, temple, cheekMid, bitPt],
        [
          [strapR * 0.75, strapR * 1.15],
          [strapR * 0.75, strapR * 1.15],
          [strapR * 0.75, strapR * 1.15],
          [strapR * 0.75, strapR * 1.15],
        ],
        6,
      ),
    );
    // Brass bit ring at exact bit_l / bit_r anchor
    const ringR = Math.max(0.018, headSpan * 0.065);
    const ringPts: Vector3[] = [];
    for (let k = 0; k < 12; k++) {
      const a = (k / 12) * Math.PI * 2;
      ringPts.push(
        new Vector3(
          bitPt.x,
          bitPt.y + Math.sin(a) * ringR,
          bitPt.z + Math.cos(a) * ringR,
        ),
      );
    }
    metalGeoms.push(
      buildSweptTubeGeometry(
        ringPts,
        ringPts.map(() => [strapR * 0.55, strapR * 0.55]),
        6,
        { closedLoop: true },
      ),
    );
  }

  const headstallGeom = mergeGeometries(strapGeoms);
  const bitsGeom = mergeGeometries(metalGeoms);
  for (const g of strapGeoms) g.dispose();
  for (const g of metalGeoms) g.dispose();

  const leatherHex = ctx.tint?.primary ?? '#4a2b17';
  const metalHex = ctx.tint?.metal ?? '#c8a552';

  const parts: BuiltTackPart[] = [
    {
      name: `tack.${ctx.pieceId}.headstall`,
      geometry: headstallGeom,
      material: createTintableTackMaterial({
        name: `tack.${ctx.pieceId}.headstall`,
        kind: 'strap',
        tintHex: leatherHex,
        roughness: ctx.tint?.roughness,
        metalness: ctx.tint?.metalness,
        nearest: ctx.nearest,
      }),
      boneName: ctx.primaryBone,
      clearanceAppliedM: clearanceM,
    },
    {
      name: `tack.${ctx.pieceId}.bits`,
      geometry: bitsGeom,
      material: createTintableTackMaterial({
        name: `tack.${ctx.pieceId}.bits`,
        kind: 'metal',
        tintHex: metalHex,
        nearest: ctx.nearest,
      }),
      boneName: ctx.primaryBone,
      clearanceAppliedM: clearanceM,
    },
  ];

  let reinEndpoints: BuiltPresetResult['reinEndpoints'];
  if (ctx.options?.includeReins !== false) {
    const reinsRes = buildSkinnedReinsPart(ctx, trunkCloud, ctx.tint?.secondary ?? leatherHex);
    if (reinsRes) {
      parts.push(reinsRes.part);
      reinEndpoints = reinsRes.endpoints;
    }
  }

  return { parts, reinEndpoints };
}

/** Build canonical cart/draft harness with NO saddle (`harness` slot, rusty-dagger style). */
function buildHarnessPreset(ctx: BuildPresetContext): BuiltPresetResult {
  const { morph, restPose } = ctx;
  // Strictly torso-only (`region === 0`) for surcingle & breastcollar so chest front NEVER jumps to the nose!
  const torsoCloud = buildBodySurfaceCloud(morph.skinPositions, morph.skinNormals, morph.topology.regions, new Set([0]));
  const trunkCloud = buildTrunkBodyCloud(morph.skinPositions, morph.skinNormals, morph.topology.regions);
  const facingSign = restPose.facing === '-Z' ? -1 : 1;
  const leftSign = facingSign;

  const H = Math.max(morph.bounds.heightM, 0.3);
  const chest = v3(morph.landmarks.chest ?? [0, H * 0.62, facingSign * 0.3]);
  const neck = v3(morph.landmarks.neck ?? [chest.x, H * 0.74, chest.z + facingSign * 0.25]);
  const pelvis = v3(morph.landmarks.pelvis ?? [0, H * 0.58, -facingSign * 0.3]);
  const withers = v3(morph.landmarks.withers ?? [0, H * 0.78, chest.z]);
  const rawBackMid = v3(morph.anchors.saddle?.worldPosition ?? morph.landmarks.back_mid ?? [0, H * 0.74, 0]);
  const rawBelly = v3(morph.landmarks.belly ?? [0, H * 0.42, rawBackMid.z]);
  const bellyY = Math.max(morph.bounds.min[1] + H * 0.26, Math.min(pelvis.y, chest.y) - H * 0.28, rawBelly.y);
  const sampledBackY = sampleDorsalBodyHeight(torsoCloud, rawBackMid.x, rawBackMid.z, 0.12, bellyY + 0.1);
  const backMid = new Vector3(
    rawBackMid.x,
    sampledBackY > -Infinity ? sampledBackY : rawBackMid.y,
    rawBackMid.z,
  );
  const belly = new Vector3(backMid.x, bellyY, backMid.z);
  const barrelDepth = Math.max(0.16, Math.max(backMid.y, Math.min(withers.y, backMid.y + H * 0.12)) - belly.y);
  const spineSpan = Math.max(0.25, Math.abs(chest.z - pelvis.z));
  const clearanceM = ctx.clearance?.clearanceM ?? Math.max(0.016, H * 0.011);
  const strapW = Math.max(0.022, Math.min(0.042, H * 0.018));
  const strapT = Math.max(0.010, Math.min(0.018, H * 0.008));

  const strapGeoms: BufferGeometry[] = [];
  const metalGeoms: BufferGeometry[] = [];

  // Measure actual torso half-width strictly on torso vertices
  let trunkWEst = 0;
  for (let i = 0; i < torsoCloud.count; i++) {
    const by = torsoCloud.positions[i * 3 + 1];
    const bz = torsoCloud.positions[i * 3 + 2];
    if (by >= belly.y && by <= backMid.y + 0.12 && Math.abs(bz - backMid.z) <= spineSpan * 0.55) {
      const ax = Math.abs(torsoCloud.positions[i * 3] - chest.x);
      if (ax > trunkWEst) trunkWEst = ax;
    }
  }
  trunkWEst = Math.max(0.10, trunkWEst || morph.bounds.widthM * 0.36);

  // 1. Surcingle / harness pad band circling the thorax cleanly at backMid (tight Z slice avoids high neck/mane!)
  const surcOrigin: Vector3Tuple = [
    backMid.x,
    (backMid.y + belly.y) * 0.5,
    backMid.z,
  ];
  const surcMaxR = Math.max(trunkWEst * 1.15, barrelDepth * 0.56);
  const surcProfile = measureClosedRingProfile(
    torsoCloud,
    surcOrigin,
    [0, 0, facingSign],
    32,
    Math.max(0.04, spineSpan * 0.09),
    clearanceM + strapT * 1.15,
    Math.min(trunkWEst, barrelDepth * 0.48),
    surcMaxR,
  );
  const surcGeom = buildSweptTubeGeometry(
    surcProfile.pts,
    surcProfile.pts.map(() => [strapT * 1.15, strapW * 1.35]),
    6,
    { closedLoop: true },
  );
  const trunkRegions = new Set<number>([0, 2, 3, 4]);
  enforceTriangleSurfaceClearance(
    surcGeom,
    morph,
    trunkRegions,
    Math.max(0.012, clearanceM * 0.8),
    Math.max(0.28, trunkWEst * 1.1),
  );
  strapGeoms.push(surcGeom);

  // 2. Breastcollar U-strap hugging the horizontal shoulder/brisket contour from shaftR around front chest to shaftL
  const shaftL = v3(
    morph.anchors.cart_shaft_l?.worldPosition ?? [
      chest.x + leftSign * (trunkWEst + 0.06),
      (chest.y + belly.y) * 0.52,
      surcOrigin[2] - facingSign * spineSpan * 0.12,
    ],
  );
  const shaftR = v3(
    morph.anchors.cart_shaft_r?.worldPosition ?? [
      chest.x - leftSign * (trunkWEst + 0.06),
      (chest.y + belly.y) * 0.52,
      surcOrigin[2] - facingSign * spineSpan * 0.12,
    ],
  );

  // Horizontal radial ray-sweep around the chest/shoulders at shaft height (excludes head & tail regions)
  const pivotX = backMid.x;
  const pivotZ = (shaftL.z + shaftR.z) * 0.5;
  const breastY = Math.max(
    belly.y + barrelDepth * 0.22,
    Math.min(backMid.y - barrelDepth * 0.16, (shaftL.y + shaftR.y) * 0.5),
  );
  const refFwdZ = facingSign > 0 ? Math.max(chest.z, neck.z) : Math.min(chest.z, neck.z);
  const maxFwdFromPivot = Math.max(0.24, (refFwdZ - pivotZ) * facingSign + barrelDepth * 0.44);
  const bandHalfH = Math.max(0.09, barrelDepth * 0.16);
  const halfSpanX = Math.max(trunkWEst + 0.04, Math.abs(shaftL.x - pivotX), Math.abs(shaftR.x - pivotX));
  const baselineFwd = Math.max(0.22, (refFwdZ - pivotZ) * facingSign + barrelDepth * 0.22);

  const breastSteps = 24;
  const measuredRadii: number[] = [];
  const smoothRadii: number[] = [];
  for (let i = 0; i <= breastSteps; i++) {
    const u = (i / breastSteps) * 2 - 1; // -1 (shaftR) .. 0 (front brisket) .. +1 (shaftL)
    const theta = u * Math.PI * 0.5;
    const rx = leftSign * Math.sin(theta);
    const rz = facingSign * Math.cos(theta);
    const fallbackR = 1 / Math.hypot(Math.sin(theta) / halfSpanX, Math.cos(theta) / baselineFwd);

    let maxProj = 0;
    for (let k = 0; k < trunkCloud.count; k++) {
      const by = trunkCloud.positions[k * 3 + 1];
      if (Math.abs(by - breastY) > bandHalfH) continue;
      const dx = trunkCloud.positions[k * 3] - pivotX;
      const dz = trunkCloud.positions[k * 3 + 2] - pivotZ;
      const dzFwd = dz * facingSign;
      if (dzFwd < -0.08 || dzFwd > maxFwdFromPivot) continue;
      const distXZ = Math.hypot(dx, dz);
      if (distXZ < 0.03) continue;
      const proj = dx * rx + dz * rz;
      if (proj / distXZ >= 0.94 && proj > maxProj) {
        maxProj = proj;
      }
    }
    const r = maxProj > 0.05 ? maxProj + clearanceM + strapT + 0.012 : fallbackR;
    measuredRadii.push(r);
    smoothRadii.push(r);
  }
  // Smooth radial contour while never shrinking inside measured body surface
  for (let pass = 0; pass < 3; pass++) {
    const next = [...smoothRadii];
    for (let i = 1; i < breastSteps; i++) {
      const avg = 0.25 * smoothRadii[i - 1] + 0.5 * smoothRadii[i] + 0.25 * smoothRadii[i + 1];
      next[i] = Math.max(measuredRadii[i], avg);
    }
    for (let i = 1; i < breastSteps; i++) smoothRadii[i] = next[i];
  }

  const breastPts: Vector3[] = [];
  for (let i = 0; i <= breastSteps; i++) {
    if (i === 0) {
      breastPts.push(shaftR.clone());
      continue;
    }
    if (i === breastSteps) {
      breastPts.push(shaftL.clone());
      continue;
    }
    const u = (i / breastSteps) * 2 - 1;
    const theta = u * Math.PI * 0.5;
    const rx = leftSign * Math.sin(theta);
    const rz = facingSign * Math.cos(theta);
    const r = smoothRadii[i];
    const targetSide = u >= 0 ? shaftL : shaftR;
    const sideY = targetSide.y * Math.abs(Math.sin(theta)) + breastY * (1 - Math.abs(Math.sin(theta)));
    const pt = new Vector3(pivotX + rx * r, sideY, pivotZ + rz * r);
    // Smoothly blend the last 2 samples near each shaft into the exact shaft anchor (R11911-6)
    const edgeSteps = Math.min(i, breastSteps - i);
    if (edgeSteps <= 2) {
      const blend = edgeSteps === 1 ? 0.55 : 0.22;
      pt.lerp(targetSide, blend);
    }
    breastPts.push(pt);
  }
  const breastGeom = buildSweptTubeGeometry(
    breastPts,
    breastPts.map(() => [strapT, strapW * 1.4]),
    6,
  );
  applyTackBodyClearance(
    breastGeom,
    trunkCloud,
    { ...ctx.clearance, mode: 'surface-push', clearanceM, reachM: Math.max(0.08, H * 0.06) },
  );
  enforceTriangleSurfaceClearance(
    breastGeom,
    morph,
    trunkRegions,
    Math.max(0.012, clearanceM * 0.8),
    Math.max(0.28, trunkWEst * 1.1),
  );
  strapGeoms.push(breastGeom);

  // 3. Wither support strap rising smoothly from the upper breastcollar sides over the torso withers
  const witherZ = surcOrigin[2] + facingSign * spineSpan * 0.14;
  const witherOrigin: Vector3Tuple = [backMid.x, (backMid.y + belly.y) * 0.5, witherZ];
  const witherRing = measureClosedRingProfile(
    torsoCloud,
    witherOrigin,
    [0, 0, facingSign],
    32,
    Math.max(0.04, spineSpan * 0.09),
    clearanceM + strapT,
    Math.min(trunkWEst, barrelDepth * 0.46),
    Math.max(trunkWEst * 1.15, barrelDepth * 0.58),
  );
  // Extract the dorsal half of the wither ring (from left breastcollar height over the withers to right)
  const attachL = breastPts[Math.round(breastSteps * 0.78)].clone();
  const attachR = breastPts[Math.round(breastSteps * 0.22)].clone();
  const upperArc = witherRing.pts
    .filter((p) => p.y >= Math.min(attachL.y, attachR.y) + 0.02)
    .sort((a, b) => (a.x - b.x) * leftSign);
  const supportPts: Vector3[] =
    upperArc.length >= 3
      ? [attachR, ...upperArc, attachL]
      : [
          attachR,
          new Vector3(backMid.x, backMid.y + clearanceM + strapT, witherZ),
          attachL,
        ];
  const supportGeom = buildSweptTubeGeometry(
    supportPts,
    supportPts.map(() => [strapT * 0.85, strapW * 1.05]),
    6,
  );
  applyTackBodyClearance(
    supportGeom,
    trunkCloud,
    { ...ctx.clearance, mode: 'surface-push', clearanceM, reachM: Math.max(0.07, H * 0.05) },
  );
  enforceTriangleSurfaceClearance(
    supportGeom,
    morph,
    trunkRegions,
    Math.max(0.012, clearanceM * 0.8),
    Math.max(0.28, trunkWEst * 1.1),
  );
  strapGeoms.push(supportGeom);

  const loopR = Math.max(0.036, H * 0.03);
  for (const shaftPt of [shaftL, shaftR]) {
    const ringPts: Vector3[] = [];
    for (let k = 0; k < 12; k++) {
      const a = (k / 12) * Math.PI * 2;
      ringPts.push(
        new Vector3(
          shaftPt.x + Math.cos(a) * loopR * 0.65,
          shaftPt.y + Math.sin(a) * loopR,
          shaftPt.z,
        ),
      );
    }
    metalGeoms.push(
      buildSweptTubeGeometry(
        ringPts,
        ringPts.map(() => [strapT * 0.75, strapT * 0.75]),
        6,
        { closedLoop: true },
      ),
    );
  }

  const harnessLeatherGeom = mergeGeometries(strapGeoms);
  const harnessMetalGeom = mergeGeometries(metalGeoms);
  for (const g of strapGeoms) g.dispose();
  for (const g of metalGeoms) g.dispose();

  const leatherHex = ctx.tint?.primary ?? '#3e2618';
  const metalHex = ctx.tint?.metal ?? '#7c7e82';

  const parts: BuiltTackPart[] = [
    {
      name: `tack.${ctx.pieceId}.straps`,
      geometry: harnessLeatherGeom,
      material: createTintableTackMaterial({
        name: `tack.${ctx.pieceId}.straps`,
        kind: 'leather',
        tintHex: leatherHex,
        roughness: ctx.tint?.roughness,
        metalness: ctx.tint?.metalness,
        nearest: ctx.nearest,
      }),
      boneName: ctx.primaryBone,
      clearanceAppliedM: clearanceM,
    },
    {
      name: `tack.${ctx.pieceId}.shaft_loops`,
      geometry: harnessMetalGeom,
      material: createTintableTackMaterial({
        name: `tack.${ctx.pieceId}.shaft_loops`,
        kind: 'metal',
        tintHex: metalHex,
        nearest: ctx.nearest,
      }),
      boneName: ctx.primaryBone,
      clearanceAppliedM: clearanceM,
    },
  ];

  let reinEndpoints: BuiltPresetResult['reinEndpoints'];
  if (ctx.options?.includeReins !== false) {
    const reinsRes = buildSkinnedReinsPart(ctx, trunkCloud, ctx.tint?.secondary ?? '#54331d');
    if (reinsRes) {
      parts.push(reinsRes.part);
      reinEndpoints = reinsRes.endpoints;
    }
  }

  return { parts, reinEndpoints };
}

/** Build paired flank saddlebags / pack with connecting dorsal yoke (`saddlebags` slot). */
function buildSaddlebagsPreset(ctx: BuildPresetContext): BuiltPresetResult {
  const { morph, restPose } = ctx;
  const trunkCloud = buildTrunkBodyCloud(morph.skinPositions, morph.skinNormals, morph.topology.regions);
  const facingSign = restPose.facing === '-Z' ? -1 : 1;
  const H = Math.max(morph.bounds.heightM, 0.3);
  const scaleMult = ctx.options?.scale ?? 1.0;

  const anchor = v3(ctx.morph.anchors.saddlebags?.worldPosition ?? morph.landmarks.back_mid ?? [0, H * 0.72, 0]);
  const belly = v3(morph.landmarks.belly ?? [0, H * 0.42, anchor.z]);
  const clearanceM = ctx.clearance?.clearanceM ?? Math.max(0.016, H * 0.012);

  let flankW = 0;
  for (let i = 0; i < trunkCloud.count; i++) {
    const x = trunkCloud.positions[i * 3];
    const y = trunkCloud.positions[i * 3 + 1];
    const z = trunkCloud.positions[i * 3 + 2];
    if (Math.abs(z - anchor.z) <= H * 0.16 && y >= belly.y) {
      if (Math.abs(x) > flankW) flankW = Math.abs(x);
    }
  }
  flankW = Math.max(0.09, flankW || morph.bounds.widthM * 0.36);

  const bagDepthX = Math.max(0.065, H * 0.055) * scaleMult;
  const bagH = Math.max(0.14, H * 0.14) * scaleMult;
  const bagLenZ = Math.max(0.15, H * 0.14) * scaleMult;

  // Build one rounded leather pouch on +X flank, then mirror cleanly to -X
  const makePouch = (): BufferGeometry => {
    const rows = 5;
    const pts: Vector3[] = [];
    const radii: [number, number][] = [];
    const cx = anchor.x + flankW + clearanceM + bagDepthX * 0.55;
    const cy = anchor.y - bagH * 0.42;
    for (let i = 0; i < rows; i++) {
      const t = i / (rows - 1);
      const swell = 0.75 + 0.25 * Math.sin(t * Math.PI);
      pts.push(new Vector3(cx, cy + (0.5 - t) * bagH, anchor.z));
      radii.push([bagDepthX * 0.5 * swell, bagLenZ * 0.5 * swell]);
    }
    return buildSweptTubeGeometry(pts, radii, 10, { upHint: new Vector3(1, 0, 0) });
  };

  const leftBag = makePouch();
  const rightBag = mirrorGeometryX(leftBag);

  // Connecting dorsal yoke strap over the back between both pouches
  const yokePts: Vector3[] = [];
  for (let i = 0; i <= 10; i++) {
    const u = (i / 10) * 2 - 1;
    const x = anchor.x + u * (flankW + clearanceM + bagDepthX * 0.2);
    const topY = sampleDorsalBodyHeight(trunkCloud, x, anchor.z, 0.08, belly.y);
    const y = (topY > -Infinity ? topY : anchor.y - Math.abs(u) * bagH * 0.25) + clearanceM + 0.012;
    yokePts.push(new Vector3(x, y, anchor.z));
  }
  const yokeGeom = buildSweptTubeGeometry(
    yokePts,
    yokePts.map(() => [Math.max(0.009, H * 0.007), Math.max(0.032, bagLenZ * 0.28)]),
    6,
    { upHint: new Vector3(0, 0, facingSign) },
  );

  const merged = mergeGeometries([leftBag, rightBag, yokeGeom]);
  leftBag.dispose();
  rightBag.dispose();
  yokeGeom.dispose();

  return {
    parts: [
      {
        name: `tack.${ctx.pieceId}.bags`,
        geometry: merged,
        material: createTintableTackMaterial({
          name: `tack.${ctx.pieceId}.bags`,
          kind: 'leather',
          tintHex: ctx.tint?.primary ?? '#623d23',
          roughness: ctx.tint?.roughness,
          metalness: ctx.tint?.metalness,
          nearest: ctx.nearest,
        }),
        boneName: ctx.primaryBone,
        clearanceAppliedM: clearanceM,
      },
    ],
  };
}

/** Build segmented rigid armor plates (`barding` slot: chest peytral + optional dorsal/crupper plates). */
function buildBardingPreset(ctx: BuildPresetContext): BuiltPresetResult {
  const { morph, restPose } = ctx;
  const TORSO_ONLY = new Set<number>([0]);
  // Chest armor wraps the front thorax, lower neck base (region 2), and shoulder points (regions 4..9
  // strictly inside the chest Y/Z slab); only head (1) and tail (3) are excluded from the slab cloud.
  const CHEST_WRAP_REGIONS = new Set<number>([0, 2, 4, 5, 6, 7, 8, 9]);
  const torsoCloud = buildBodySurfaceCloud(
    morph.skinPositions,
    morph.skinNormals,
    morph.topology.regions,
    TORSO_ONLY,
  );
  const chestWrapCloud = buildBodySurfaceCloud(
    morph.skinPositions,
    morph.skinNormals,
    morph.topology.regions,
    CHEST_WRAP_REGIONS,
  );
  const trunkCloud = buildTrunkBodyCloud(morph.skinPositions, morph.skinNormals, morph.topology.regions);
  const facingSign = restPose.facing === '-Z' ? -1 : 1;
  const H = Math.max(morph.bounds.heightM, 0.3);
  const scaleMult = ctx.options?.scale ?? 1.0;

  const chest = v3(morph.landmarks.chest ?? [0, H * 0.62, facingSign * 0.3]);
  const pelvis = v3(morph.landmarks.pelvis ?? [0, H * 0.56, -facingSign * 0.3]);
  const withers = v3(morph.landmarks.withers ?? [0, H * 0.78, chest.z]);
  const belly = v3(morph.landmarks.belly ?? [0, H * 0.42, 0]);
  const spineSpan = Math.max(0.24, Math.abs(chest.z - pelvis.z));
  const clearanceM = ctx.clearance?.clearanceM ?? Math.max(0.018, H * 0.014);
  const plateThick = Math.max(0.012, H * 0.009);

  // Locate the true front-thorax pivot along `facingSign` (R11959-1): on single-spine adopted rigs
  // like rusty-dagger's -Z horse, `chest` aliases the mid-back `spine` bone well behind the shoulders
  // and saddle, whereas `shoulder_l`/`shoulder_r` (and `neck`) mark the actual front thorax.
  let thoraxPivotX = chest.x;
  let thoraxPivotY = chest.y;
  let thoraxPivotZ = chest.z;
  const shL = morph.landmarks.shoulder_l;
  const shR = morph.landmarks.shoulder_r;
  if (shL && shR) {
    const shMidX = (shL[0] + shR[0]) * 0.5;
    const shMidY = (shL[1] + shR[1]) * 0.5;
    const shMidZ = (shL[2] + shR[2]) * 0.5;
    if ((shMidZ - thoraxPivotZ) * facingSign > 0) {
      thoraxPivotX = shMidX;
      thoraxPivotY = (chest.y + shMidY) * 0.5;
      thoraxPivotZ = shMidZ;
    }
  } else if (morph.landmarks.neck) {
    const neckFwd = (morph.landmarks.neck[2] - thoraxPivotZ) * facingSign;
    if (neckFwd > spineSpan * 0.25) {
      thoraxPivotZ = chest.z + facingSign * (neckFwd * 0.75);
    }
  }
  const fullTrunkSpan = Math.max(spineSpan, Math.abs(thoraxPivotZ - pelvis.z));

  // Curved peytral chest armor wrapping the front thorax strictly within the chest slab (#11959).
  // Excluding head/tail regions and bounding the Z slab around `thoraxPivotZ` prevents snout/chin
  // and rump vertices from inflating lateral chest radii while keeping the plate cleanly in front of
  // the saddle on single-spine (-Z) rigs as well as multi-bone (+Z) rigs.
  const rows = 8;
  const cols = 15;
  const yRef = thoraxPivotY;
  const yLow = belly.y + (yRef - belly.y) * 0.14;
  let yHigh = Math.min(withers.y, yRef + (withers.y - yRef) * 0.62);
  if (morph.landmarks.neck && morph.landmarks.neck[1] > yRef + 0.04) {
    yHigh = Math.min(yHigh, yRef + (morph.landmarks.neck[1] - yRef) * 0.78);
  }
  if (yHigh <= yLow + 0.08) yHigh = Math.min(withers.y, yLow + Math.max(0.14, H * 0.22));
  const yBandPad = Math.max(0.06, (yHigh - yLow) * 0.24);

  let zSlabBack = -Math.min(0.14, Math.max(0.07, fullTrunkSpan * 0.12));
  let zSlabFront = Math.max(0.20, fullTrunkSpan * 0.38);
  if (morph.landmarks.head) {
    const headFwd = (morph.landmarks.head[2] - thoraxPivotZ) * facingSign;
    if (headFwd > 0.14) {
      zSlabFront = Math.min(zSlabFront, Math.max(0.16, headFwd * 0.82));
    }
  }

  const filterChestSlab = (cloud: BodySurfaceCloud, back: number, front: number): BodySurfaceCloud => {
    const keptPos: number[] = [];
    const keptNrm: number[] = [];
    for (let i = 0; i < cloud.count; i++) {
      const bx = cloud.positions[i * 3];
      const by = cloud.positions[i * 3 + 1];
      const bz = cloud.positions[i * 3 + 2];
      if (by < yLow - yBandPad || by > yHigh + yBandPad) continue;
      const dzFwd = (bz - thoraxPivotZ) * facingSign;
      if (dzFwd < back || dzFwd > front) continue;
      keptPos.push(bx, by, bz);
      keptNrm.push(cloud.normals[i * 3], cloud.normals[i * 3 + 1], cloud.normals[i * 3 + 2]);
    }
    return {
      positions: new Float32Array(keptPos),
      normals: new Float32Array(keptNrm),
      count: keptPos.length / 3,
    };
  };

  let chestSlabCloud = filterChestSlab(chestWrapCloud, zSlabBack, zSlabFront);
  if (chestSlabCloud.count < 8) {
    zSlabBack = -Math.max(0.14, fullTrunkSpan * 0.25);
    zSlabFront = Math.max(0.24, fullTrunkSpan * 0.48);
    chestSlabCloud = filterChestSlab(chestWrapCloud, zSlabBack, zSlabFront);
  }
  if (chestSlabCloud.count < 6) {
    chestSlabCloud = torsoCloud;
  }

  const maxAllowedHalfW = Math.max(0.08, morph.bounds.widthM * 0.54);
  let slabMaxHalfW = 0;
  for (let i = 0; i < chestSlabCloud.count; i++) {
    const dx = Math.abs(chestSlabCloud.positions[i * 3] - thoraxPivotX);
    if (dx > slabMaxHalfW) slabMaxHalfW = dx;
  }
  slabMaxHalfW = Math.min(maxAllowedHalfW, Math.max(0.07, slabMaxHalfW > 0.04 ? slabMaxHalfW : morph.bounds.widthM * 0.36));

  const rowBand = Math.max(0.055, (yHigh - yLow) * 0.24);
  const rowHalfW: number[] = [];
  const rowFrontFwd: number[] = [];
  const fallbackFrontFwd = Math.min(zSlabFront, Math.max(0.08, fullTrunkSpan * 0.20));

  for (let r = 0; r < rows; r++) {
    const vFrac = r / (rows - 1);
    const y = yLow + (yHigh - yLow) * vFrac;
    let hw = 0;
    let fwd = -Infinity;
    for (let i = 0; i < chestSlabCloud.count; i++) {
      const by = chestSlabCloud.positions[i * 3 + 1];
      if (Math.abs(by - y) > rowBand) continue;
      const dx = Math.abs(chestSlabCloud.positions[i * 3] - thoraxPivotX);
      if (dx > hw) hw = dx;
    }
    const clampedHw = Math.min(maxAllowedHalfW, Math.max(0.06, hw > 0.04 ? hw : slabMaxHalfW));
    for (let i = 0; i < chestSlabCloud.count; i++) {
      const by = chestSlabCloud.positions[i * 3 + 1];
      if (Math.abs(by - y) > rowBand) continue;
      const dx = Math.abs(chestSlabCloud.positions[i * 3] - thoraxPivotX);
      if (dx > clampedHw * 0.82) continue;
      const dzFwd = (chestSlabCloud.positions[i * 3 + 2] - thoraxPivotZ) * facingSign;
      if (dzFwd > fwd) fwd = dzFwd;
    }
    const clampedFwd = Math.min(zSlabFront, Math.max(0.06, Number.isFinite(fwd) && fwd > 0.02 ? fwd : fallbackFrontFwd));
    rowHalfW.push(clampedHw);
    rowFrontFwd.push(clampedFwd);
  }

  // Smooth vertical chest profile (1 pass) so plates form a sleek convex breastplate
  const smoothRowHalfW = rowHalfW.map((v, r) => {
    const prev = rowHalfW[Math.max(0, r - 1)];
    const next = rowHalfW[Math.min(rows - 1, r + 1)];
    return 0.25 * prev + 0.5 * v + 0.25 * next;
  });
  const smoothRowFrontFwd = rowFrontFwd.map((v, r) => {
    const prev = rowFrontFwd[Math.max(0, r - 1)];
    const next = rowFrontFwd[Math.min(rows - 1, r + 1)];
    return 0.25 * prev + 0.5 * v + 0.25 * next;
  });

  const backOffset = Math.min(slabMaxHalfW * 0.35, fullTrunkSpan * 0.10);
  const zArcCenter = thoraxPivotZ - facingSign * backOffset;

  const rawRadii: number[][] = [];
  const floorRadii: number[][] = [];
  const dirGrid: Array<Array<[number, number]>> = [];
  const normDirs: Vector3[][] = [];

  for (let r = 0; r < rows; r++) {
    const vFrac = r / (rows - 1);
    const y = yLow + (yHigh - yLow) * vFrac;
    const a = Math.max(0.06, smoothRowHalfW[r]) * scaleMult;
    const b = Math.max(0.06, smoothRowFrontFwd[r] + backOffset) * scaleMult;
    const rRow: number[] = [];
    const fRow: number[] = [];
    const dRow: Array<[number, number]> = [];
    const nRow: Vector3[] = [];
    for (let c = 0; c < cols; c++) {
      const uFrac = (c / (cols - 1)) * 2 - 1; // -1..+1
      const ang = uFrac * Math.PI * 0.45; // ±81° hugging chest & shoulder flanks
      const sinA = Math.sin(ang);
      const cosA = Math.cos(ang);
      const ex = sinA * a;
      const ez = cosA * b * facingSign;
      const ellipseR = Math.max(0.05, Math.hypot(ex, ez));
      const dirX = ex / ellipseR;
      const dirZ = ez / ellipseR;

      const bodyR = sampleRadialBodyRadius(
        chestSlabCloud,
        [thoraxPivotX, y, zArcCenter],
        [0, 1, 0],
        0,
        [dirX, 0, dirZ],
        rowBand,
        0.90,
        ellipseR * 1.28,
      );
      const sampled =
        bodyR > 0.03 ? Math.min(ellipseR * 1.26, Math.max(ellipseR * 0.86, bodyR)) : ellipseR;
      rRow.push(sampled);
      fRow.push(bodyR > 0.03 ? Math.min(ellipseR * 1.26, bodyR) : 0);
      dRow.push([dirX, dirZ]);
      nRow.push(new Vector3(sinA / a, 0, (cosA * facingSign) / b).normalize());
    }
    rawRadii.push(rRow);
    floorRadii.push(fRow);
    dirGrid.push(dRow);
    normDirs.push(nRow);
  }

  // Smooth the radial envelope across grid neighbors while never shrinking below the sampled body floor
  const smoothRadii = rawRadii.map((row) => [...row]);
  for (let pass = 0; pass < 2; pass++) {
    const nextGrid = smoothRadii.map((row) => [...row]);
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        let sum = smoothRadii[r][c] * 2;
        let w = 2;
        if (r > 0) { sum += smoothRadii[r - 1][c]; w += 1; }
        if (r + 1 < rows) { sum += smoothRadii[r + 1][c]; w += 1; }
        if (c > 0) { sum += smoothRadii[r][c - 1]; w += 1; }
        if (c + 1 < cols) { sum += smoothRadii[r][c + 1]; w += 1; }
        nextGrid[r][c] = Math.max(floorRadii[r][c], sum / w);
      }
    }
    for (let r = 0; r < rows; r++) smoothRadii[r] = nextGrid[r];
  }

  const grid: Vector3[][] = [];
  for (let r = 0; r < rows; r++) {
    const vFrac = r / (rows - 1);
    const y = yLow + (yHigh - yLow) * vFrac;
    const rowPts: Vector3[] = [];
    for (let c = 0; c < cols; c++) {
      const [dirX, dirZ] = dirGrid[r][c];
      const rad = smoothRadii[r][c] + clearanceM + plateThick;
      rowPts.push(new Vector3(thoraxPivotX + dirX * rad, y, zArcCenter + dirZ * rad));
    }
    grid.push(rowPts);
  }

  const peytralGeom = buildThickenedGridShell(grid, plateThick, normDirs);
  const maxClear = applyTackBodyClearance(peytralGeom, chestSlabCloud, {
    ...ctx.clearance,
    mode: 'surface-push',
    clearanceM: clearanceM + plateThick * 0.25,
    reachM: Math.max(0.075, H * 0.055),
  });
  const triClear = enforceTriangleSurfaceClearance(
    peytralGeom,
    morph,
    CHEST_WRAP_REGIONS,
    clearanceM,
    Math.max(0.14, H * 0.10),
  );

  const metalHex = ctx.tint?.primary ?? '#8c949e';
  const trimHex = ctx.tint?.secondary ?? '#6e2a22';
  const parts: BuiltTackPart[] = [
    {
      name: `tack.${ctx.pieceId}.peytral`,
      geometry: peytralGeom,
      material: createTintableTackMaterial({
        name: `tack.${ctx.pieceId}.peytral`,
        kind: 'metal',
        tintHex: metalHex,
        roughness: ctx.tint?.roughness ?? 0.36,
        metalness: ctx.tint?.metalness ?? 0.82,
        nearest: ctx.nearest,
      }),
      boneName: ctx.primaryBone,
      clearanceAppliedM: Math.max(clearanceM, maxClear, triClear),
    },
  ];

  // Optional dorsal crupper plate mounted on pelvis when full barding requested & pelvis bone exists
  const trunkW = Math.min(maxAllowedHalfW, Math.max(0.10, slabMaxHalfW * 0.96)) * scaleMult;
  const pelvisBoneName =
    ctx.rig.bonesByName.has('pelvis')
      ? 'pelvis'
      : Object.entries(ctx.boneMap ?? {}).find(([, c]) => c === 'pelvis')?.[0] ?? null;

  if (ctx.options?.bardingCoverage !== 'chest' && pelvisBoneName && ctx.rig.bonesByName.has(pelvisBoneName)) {
    const cRows = 7;
    const cCols = 11;
    const cHalfW = trunkW * 0.88;
    const cHalfL = Math.max(0.10, spineSpan * 0.28);
    const cGrid: Vector3[][] = [];
    for (let r = 0; r < cRows; r++) {
      const zFrac = (r / (cRows - 1)) * 2 - 1; // monotonically increasing Z for outward +Y normals
      const z = pelvis.z + zFrac * cHalfL;
      const rowPts: Vector3[] = [];
      for (let c = 0; c < cCols; c++) {
        const uf = (c / (cCols - 1)) * 2 - 1;
        const x = pelvis.x + uf * cHalfW;
        const top = sampleDorsalBodyHeight(trunkCloud, x, z, Math.max(0.06, cHalfW * 0.32), belly.y);
        const y = (top > -Infinity ? top : pelvis.y + H * 0.08 - uf * uf * H * 0.06) + clearanceM + plateThick;
        rowPts.push(new Vector3(x, y, z));
      }
      cGrid.push(rowPts);
    }
    const crupperGeom = buildThickenedGridShell(cGrid, plateThick);
    const cClear = applyTackBodyClearance(crupperGeom, trunkCloud, {
      ...ctx.clearance,
      mode: 'dorsal',
      clearanceM: clearanceM + plateThick * 0.5,
      reachM: Math.max(0.06, cHalfW * 0.3),
    });
    parts.push({
      name: `tack.${ctx.pieceId}.crupper`,
      geometry: crupperGeom,
      material: createTintableTackMaterial({
        name: `tack.${ctx.pieceId}.crupper`,
        kind: 'metal',
        tintHex: trimHex,
        roughness: ctx.tint?.roughness ?? 0.42,
        metalness: ctx.tint?.metalness ?? 0.65,
        nearest: ctx.nearest,
      }),
      boneName: pelvisBoneName,
      clearanceAppliedM: Math.max(clearanceM, cClear),
    });
  }

  return { parts };
}

/** Build modular dorsal mane / neck crest (`mane_crest` slot). */
function buildManeCrestPreset(ctx: BuildPresetContext): BuiltPresetResult {
  const { morph, restPose } = ctx;
  const trunkCloud = buildTrunkBodyCloud(morph.skinPositions, morph.skinNormals, morph.topology.regions);
  const facingSign = restPose.facing === '-Z' ? -1 : 1;
  const H = Math.max(morph.bounds.heightM, 0.25);
  const scaleMult = ctx.options?.scale ?? 1.0;

  const withers = v3(morph.landmarks.withers ?? [0, H * 0.78, 0]);
  const crown = v3(morph.landmarks.crown ?? [0, H * 0.94, facingSign * 0.4]);
  const clearanceM = ctx.clearance?.clearanceM ?? Math.max(0.01, H * 0.008);
  const ridgeH = Math.max(0.06, H * 0.085) * scaleMult;
  const ridgeHalfW = Math.max(0.018, H * 0.016) * scaleMult;

  const segs = 12;
  const pts: Vector3[] = [];
  const radii: [number, number][] = [];
  for (let i = 0; i <= segs; i++) {
    const t = i / segs;
    const p = lerpV3(withers, crown, t);
    const bodyTop = sampleDorsalBodyHeight(trunkCloud, p.x, p.z, 0.06, p.y - 0.15);
    const baseY = bodyTop > -Infinity ? bodyTop : p.y;
    const arch = Math.sin(t * Math.PI);
    p.y = baseY + clearanceM + ridgeH * (0.25 + 0.75 * arch);
    pts.push(p);
    radii.push([ridgeHalfW * (0.55 + 0.45 * arch), ridgeH * (0.35 + 0.65 * arch)]);
  }

  const geom = buildSweptTubeGeometry(pts, radii, 8, { upHint: new Vector3(1, 0, 0) });
  return {
    parts: [
      {
        name: `tack.${ctx.pieceId}.crest`,
        geometry: geom,
        material: createTintableTackMaterial({
          name: `tack.${ctx.pieceId}.crest`,
          kind: 'mane',
          tintHex: ctx.tint?.primary ?? '#382a20',
          roughness: ctx.tint?.roughness,
          metalness: ctx.tint?.metalness,
          nearest: ctx.nearest,
        }),
        boneName: ctx.primaryBone,
        clearanceAppliedM: clearanceM,
      },
    ],
  };
}

/** Dispatch a built-in canonical tack preset generator. */
export function buildBuiltinTackPreset(ctx: BuildPresetContext): BuiltPresetResult {
  switch (ctx.preset) {
    case 'saddle':
      return buildSaddlePreset(ctx);
    case 'harness':
      return buildHarnessPreset(ctx);
    case 'bridle':
      return buildBridlePreset(ctx);
    case 'collar':
      return buildCollarPreset(ctx);
    case 'horns':
    case 'antlers':
      return buildHornsPreset(ctx);
    case 'saddlebags':
      return buildSaddlebagsPreset(ctx);
    case 'barding':
      return buildBardingPreset(ctx);
    case 'mane_crest':
      return buildManeCrestPreset(ctx);
  }
}

/**
 * Helper to create a rigid `Mesh` positioned in its parent bone's rest local frame, OR a
 * `SkinnedMesh` bound to `rig.skeleton` for multi-bone pieces (e.g. bridle/harness reins).
 */
export function instantiateTackPartMesh(
  part: BuiltTackPart,
  rig: CritterLiveRig,
  castShadow: boolean,
  receiveShadow: boolean,
  restBindMatrix?: Matrix4,
): Mesh {
  if (part.skinned) {
    part.geometry.name = part.name;
    const sm = new SkinnedMesh(part.geometry, part.material);
    sm.name = part.name;
    sm.castShadow = castShadow;
    sm.receiveShadow = receiveShadow;
    // Pass explicit rest bindMatrix so Three.js NEVER calls `skeleton.calculateInverses()`
    // from a live animated pose and corrupts `body.skin`'s shared inverse bind pose (R11911-2).
    sm.bind(rig.skeleton, restBindMatrix ? restBindMatrix.clone() : new Matrix4());
    sm.userData.tackMountKind = 'skinned';
    return sm;
  }

  // Transform world-space geometry into target bone's immutable rest local frame
  const restCol = rig.restWorldCol.get(part.boneName);
  if (restCol) {
    const invRest = new Matrix4().fromArray(restCol).invert();
    part.geometry.applyMatrix4(invRest);
    part.geometry.computeVertexNormals();
    part.geometry.computeBoundingBox();
    part.geometry.computeBoundingSphere();
  }

  part.geometry.name = part.name;
  const mesh = new Mesh(part.geometry, part.material);
  mesh.name = part.name;
  mesh.castShadow = castShadow;
  mesh.receiveShadow = receiveShadow;
  mesh.userData.tackMountKind = 'rigid';
  mesh.userData.attachBone = part.boneName;
  return mesh;
}
