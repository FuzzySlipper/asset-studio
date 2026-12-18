/**
 * `make_shells.py`-style body-clearance pass and surface envelope utilities for
 * `@asset-studio/paracritter` (Workstream F, #11911).
 *
 * Prevents body poke-through on both procedural tack pieces and external `bone-box`
 * fitted meshes across neutral proportions, `warp.js` warped proportions, and
 * animated walk/run clips:
 * - `'dorsal'` mode: swells vertices upward over the local body roof + smooths lifts
 *   iteratively over mesh adjacency so rises become smooth anatomical swells, never spikes.
 * - `'radial'` mode: pushes vertices radially outside the body surface around an axis
 *   (e.g. neck for collar, muzzle for bridle noseband, barrel for harness/girth) + smooths.
 * - `'surface-push'` mode: pushes any penetrating vertex of an arbitrary mesh outward
 *   along the local body surface normal + smooths.
 * - `trunkRegionsOnly`: ignores limb regions (`4..9`) when fitting torso tack so swinging
 *   limbs never distort a saddle, harness, or barding rim (directly following `make_shells.py`).
 */
import { BufferAttribute, BufferGeometry, Matrix4, SkinnedMesh, Triangle, Vector3, type Vector3Tuple } from 'three';
import type { CritterLiveRig, CritterMorphEvaluation } from '../kernel/types.js';
import type { TackBodyClearanceReport, TackClearanceOptions } from './types.js';

/** Trunk + neck + head region IDs (`CritterRegionId`: 0=torso, 1=head, 2=neck). */
const TRUNK_REGIONS = new Set<number>([0, 1, 2]);

export interface BodySurfaceCloud {
  readonly positions: Float32Array;
  readonly normals: Float32Array;
  readonly count: number;
}

/**
 * Extract a filtered body surface point + normal cloud from morphed skin buffers.
 * When `regionsFilter` is provided, only vertices in those anatomical regions are kept.
 */
export function buildBodySurfaceCloud(
  skinPositions: Float32Array,
  skinNormals: Float32Array,
  regions?: Uint8Array,
  regionsFilter?: ReadonlySet<number> | null,
): BodySurfaceCloud {
  const n = Math.floor(skinPositions.length / 3);
  if (!regions || !regionsFilter || regionsFilter.size === 0) {
    return { positions: skinPositions, normals: skinNormals, count: n };
  }
  let kept = 0;
  for (let i = 0; i < n; i++) {
    if (regionsFilter.has(regions[i])) kept++;
  }
  if (kept === 0 || kept === n) {
    return { positions: skinPositions, normals: skinNormals, count: n };
  }
  const positions = new Float32Array(kept * 3);
  const normals = new Float32Array(kept * 3);
  let dst = 0;
  for (let i = 0; i < n; i++) {
    if (!regionsFilter.has(regions[i])) continue;
    positions[dst * 3] = skinPositions[i * 3];
    positions[dst * 3 + 1] = skinPositions[i * 3 + 1];
    positions[dst * 3 + 2] = skinPositions[i * 3 + 2];
    normals[dst * 3] = skinNormals[i * 3];
    normals[dst * 3 + 1] = skinNormals[i * 3 + 1];
    normals[dst * 3 + 2] = skinNormals[i * 3 + 2];
    dst++;
  }
  return { positions, normals, count: kept };
}

/** Extract trunk-only body cloud (torso/head/neck, excluding limbs/wings/tail) for torso tack. */
export function buildTrunkBodyCloud(
  skinPositions: Float32Array,
  skinNormals: Float32Array,
  regions?: Uint8Array,
): BodySurfaceCloud {
  return buildBodySurfaceCloud(skinPositions, skinNormals, regions, TRUNK_REGIONS);
}

/**
 * Query the highest body surface Y within horizontal radius `reachM` of `(x, z)`
 * (above optional `minY` floor), directly matching `make_shells.py`'s `body_envelope()`.
 */
export function sampleDorsalBodyHeight(
  cloud: BodySurfaceCloud,
  x: number,
  z: number,
  reachM: number,
  minY = -Infinity,
): number {
  const r2 = reachM * reachM;
  const P = cloud.positions;
  let best = -Infinity;
  for (let i = 0; i < cloud.count; i++) {
    const dx = P[i * 3] - x;
    const dz = P[i * 3 + 2] - z;
    if (dx * dx + dz * dz > r2) continue;
    const y = P[i * 3 + 1];
    if (y < minY) continue;
    if (y > best) best = y;
  }
  return best;
}

/**
 * Sample the radial outer boundary of the body surface around an axis `origin + s * axisDir`
 * at axial coordinate `s` and radial direction `radialDir` (unit perpendicular to `axisDir`).
 * Returns the maximum projection `(b - c) · radialDir` among body points within `reachAxial`
 * along the axis and angular cone `cosMinAngle` around `radialDir`.
 */
export function sampleRadialBodyRadius(
  cloud: BodySurfaceCloud,
  axisOrigin: Vector3Tuple,
  axisDir: Vector3Tuple,
  s: number,
  radialDir: Vector3Tuple,
  reachAxial: number,
  cosMinAngle = 0.82,
  maxRadius = Infinity,
): number {
  const P = cloud.positions;
  const cx = axisOrigin[0] + axisDir[0] * s;
  const cy = axisOrigin[1] + axisDir[1] * s;
  const cz = axisOrigin[2] + axisDir[2] * s;
  let best = -Infinity;

  for (let i = 0; i < cloud.count; i++) {
    const px = P[i * 3] - axisOrigin[0];
    const py = P[i * 3 + 1] - axisOrigin[1];
    const pz = P[i * 3 + 2] - axisOrigin[2];
    const ps = px * axisDir[0] + py * axisDir[1] + pz * axisDir[2];
    if (Math.abs(ps - s) > reachAxial) continue;

    // Perpendicular vector from the axis at ps
    const rx = P[i * 3] - (axisOrigin[0] + axisDir[0] * ps);
    const ry = P[i * 3 + 1] - (axisOrigin[1] + axisDir[1] * ps);
    const rz = P[i * 3 + 2] - (axisOrigin[2] + axisDir[2] * ps);
    const rLen = Math.hypot(rx, ry, rz);
    if (rLen < 1e-5 || rLen > maxRadius) continue;

    const dot = rx * radialDir[0] + ry * radialDir[1] + rz * radialDir[2];
    if (dot / rLen < cosMinAngle) continue;

    // Project relative to slice center `c` along `radialDir`
    const proj = (P[i * 3] - cx) * radialDir[0] + (P[i * 3 + 1] - cy) * radialDir[1] + (P[i * 3 + 2] - cz) * radialDir[2];
    if (proj > best) best = proj;
  }
  return best;
}

/** Build vertex-to-vertex adjacency lists from an indexed or non-indexed `BufferGeometry`. */
function buildGeometryAdjacency(geom: BufferGeometry): number[][] {
  const pos = geom.getAttribute('position') as BufferAttribute | undefined;
  if (!pos) return [];
  const n = pos.count;
  const sets: Array<Set<number>> = Array.from({ length: n }, () => new Set<number>());
  const idx = geom.getIndex();
  if (idx) {
    const arr = idx.array;
    for (let i = 0; i + 2 < arr.length; i += 3) {
      const a = arr[i], b = arr[i + 1], c = arr[i + 2];
      sets[a].add(b); sets[a].add(c);
      sets[b].add(a); sets[b].add(c);
      sets[c].add(a); sets[c].add(b);
    }
  } else {
    for (let i = 0; i + 2 < n; i += 3) {
      const a = i, b = i + 1, c = i + 2;
      sets[a].add(b); sets[a].add(c);
      sets[b].add(a); sets[b].add(c);
      sets[c].add(a); sets[c].add(b);
    }
  }
  return sets.map((s) => [...s]);
}

export interface RadialAxisSpec {
  origin: Vector3Tuple;
  dir: Vector3Tuple;
  maxRadius?: number;
}

/**
 * Apply the `make_shells.py`-style body-clearance pass in-place to a world-space `BufferGeometry`.
 * Returns the maximum displacement (metres) applied to clear the body surface.
 */
export function applyTackBodyClearance(
  geom: BufferGeometry,
  cloud: BodySurfaceCloud,
  options: TackClearanceOptions = {},
  radialAxis?: RadialAxisSpec,
): number {
  if (options.enabled === false || cloud.count === 0) return 0;
  const pos = geom.getAttribute('position') as BufferAttribute | undefined;
  if (!pos || pos.count === 0) return 0;

  const mode = options.mode ?? (radialAxis ? 'radial' : 'surface-push');
  const clearanceM = options.clearanceM ?? 0.018;
  const reachM = options.reachM ?? 0.075;
  const easeIters = Math.max(0, options.easeIters ?? 6);
  const n = pos.count;

  if (mode === 'dorsal') {
    const origY = new Float32Array(n);
    const floorY = new Float32Array(n);
    const liftedY = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const x = pos.getX(i);
      const y = pos.getY(i);
      const z = pos.getZ(i);
      origY[i] = y;
      const bodyTop = sampleDorsalBodyHeight(cloud, x, z, reachM, y - Math.max(0.18, reachM * 2.5));
      const req = bodyTop > -Infinity ? bodyTop + clearanceM : -Infinity;
      floorY[i] = req;
      liftedY[i] = Math.max(y, req);
    }

    if (easeIters > 0) {
      const adj = buildGeometryAdjacency(geom);
      const tmp = new Float32Array(n);
      for (let it = 0; it < easeIters; it++) {
        for (let i = 0; i < n; i++) {
          const nb = adj[i];
          if (nb.length === 0) {
            tmp[i] = liftedY[i];
            continue;
          }
          let avg = 0;
          for (let k = 0; k < nb.length; k++) avg += liftedY[nb[k]];
          avg /= nb.length;
          const eased = 0.5 * liftedY[i] + 0.5 * avg;
          tmp[i] = Math.max(eased, floorY[i], origY[i]);
        }
        liftedY.set(tmp);
      }
    }

    let maxRise = 0;
    for (let i = 0; i < n; i++) {
      const rise = liftedY[i] - origY[i];
      if (rise > maxRise) maxRise = rise;
      pos.setY(i, liftedY[i]);
    }
    pos.needsUpdate = true;
    if (maxRise > 1e-5) {
      geom.computeVertexNormals();
      geom.computeBoundingBox();
      geom.computeBoundingSphere();
    }
    return maxRise;
  }

  if (mode === 'radial' && radialAxis) {
    const axLen = Math.hypot(radialAxis.dir[0], radialAxis.dir[1], radialAxis.dir[2]) || 1;
    const ad: Vector3Tuple = [radialAxis.dir[0] / axLen, radialAxis.dir[1] / axLen, radialAxis.dir[2] / axLen];
    const ao = radialAxis.origin;

    const origR = new Float32Array(n);
    const floorR = new Float32Array(n);
    const liftedR = new Float32Array(n);
    const sVals = new Float32Array(n);
    const dirs = new Float32Array(n * 3);

    for (let i = 0; i < n; i++) {
      const x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i);
      const vx = x - ao[0], vy = y - ao[1], vz = z - ao[2];
      const s = vx * ad[0] + vy * ad[1] + vz * ad[2];
      sVals[i] = s;
      const rx = x - (ao[0] + ad[0] * s);
      const ry = y - (ao[1] + ad[1] * s);
      const rz = z - (ao[2] + ad[2] * s);
      const rLen = Math.hypot(rx, ry, rz);
      origR[i] = rLen;
      if (rLen < 1e-5) {
        floorR[i] = -Infinity;
        liftedR[i] = rLen;
        continue;
      }
      const rdx = rx / rLen, rdy = ry / rLen, rdz = rz / rLen;
      dirs[i * 3] = rdx;
      dirs[i * 3 + 1] = rdy;
      dirs[i * 3 + 2] = rdz;
      const bodyR = sampleRadialBodyRadius(
        cloud,
        ao,
        ad,
        s,
        [rdx, rdy, rdz],
        reachM,
        0.8,
        radialAxis.maxRadius ?? Infinity,
      );
      const req = bodyR > -Infinity ? bodyR + clearanceM : -Infinity;
      floorR[i] = req;
      liftedR[i] = Math.max(rLen, req);
    }

    if (easeIters > 0) {
      const adj = buildGeometryAdjacency(geom);
      const tmp = new Float32Array(n);
      for (let it = 0; it < easeIters; it++) {
        for (let i = 0; i < n; i++) {
          const nb = adj[i];
          if (nb.length === 0) {
            tmp[i] = liftedR[i];
            continue;
          }
          let avg = 0;
          for (let k = 0; k < nb.length; k++) avg += liftedR[nb[k]];
          avg /= nb.length;
          tmp[i] = Math.max(0.5 * liftedR[i] + 0.5 * avg, floorR[i], origR[i]);
        }
        liftedR.set(tmp);
      }
    }

    let maxPush = 0;
    for (let i = 0; i < n; i++) {
      const push = liftedR[i] - origR[i];
      if (push > 1e-6) {
        if (push > maxPush) maxPush = push;
        const s = sVals[i];
        const r = liftedR[i];
        pos.setXYZ(
          i,
          ao[0] + ad[0] * s + dirs[i * 3] * r,
          ao[1] + ad[1] * s + dirs[i * 3 + 1] * r,
          ao[2] + ad[2] * s + dirs[i * 3 + 2] * r,
        );
      }
    }
    pos.needsUpdate = true;
    if (maxPush > 1e-5) {
      geom.computeVertexNormals();
      geom.computeBoundingBox();
      geom.computeBoundingSphere();
    }
    return maxPush;
  }

  // Generic `'surface-push'` clearance for arbitrary bone-box meshes:
  // push any vertex inside or closer than `clearanceM` outward along nearest body normal.
  const P = cloud.positions;
  const N = cloud.normals;
  const r2Max = reachM * reachM;
  const pushVec = new Float32Array(n * 3);
  const pushNrm = new Float32Array(n * 3);
  const pushMag = new Float32Array(n);

  for (let i = 0; i < n; i++) {
    const vx = pos.getX(i), vy = pos.getY(i), vz = pos.getZ(i);
    let bestDist2 = r2Max;
    let bestIdx = -1;
    for (let b = 0; b < cloud.count; b++) {
      const dx = vx - P[b * 3];
      const dy = vy - P[b * 3 + 1];
      const dz = vz - P[b * 3 + 2];
      const d2 = dx * dx + dy * dy + dz * dz;
      if (d2 < bestDist2) {
        bestDist2 = d2;
        bestIdx = b;
      }
    }
    if (bestIdx < 0) continue;
    const bx = P[bestIdx * 3], by = P[bestIdx * 3 + 1], bz = P[bestIdx * 3 + 2];
    const nx = N[bestIdx * 3], ny = N[bestIdx * 3 + 1], nz = N[bestIdx * 3 + 2];
    const signedDist = (vx - bx) * nx + (vy - by) * ny + (vz - bz) * nz;
    if (signedDist < clearanceM) {
      const need = clearanceM - signedDist;
      pushVec[i * 3] = nx * need;
      pushVec[i * 3 + 1] = ny * need;
      pushVec[i * 3 + 2] = nz * need;
      pushNrm[i * 3] = nx;
      pushNrm[i * 3 + 1] = ny;
      pushNrm[i * 3 + 2] = nz;
      pushMag[i] = need;
    }
  }

  if (easeIters > 0) {
    const adj = buildGeometryAdjacency(geom);
    const tmp = new Float32Array(n * 3);
    for (let it = 0; it < Math.min(4, easeIters); it++) {
      for (let i = 0; i < n; i++) {
        const nb = adj[i];
        if (nb.length === 0) {
          tmp[i * 3] = pushVec[i * 3];
          tmp[i * 3 + 1] = pushVec[i * 3 + 1];
          tmp[i * 3 + 2] = pushVec[i * 3 + 2];
          continue;
        }
        let ax = 0, ay = 0, az = 0;
        for (let k = 0; k < nb.length; k++) {
          ax += pushVec[nb[k] * 3];
          ay += pushVec[nb[k] * 3 + 1];
          az += pushVec[nb[k] * 3 + 2];
        }
        ax /= nb.length; ay /= nb.length; az /= nb.length;
        // Blend smooth swell while never reducing outward normal clearance below pushMag[i]
        const bx = 0.55 * pushVec[i * 3] + 0.45 * ax;
        const by = 0.55 * pushVec[i * 3 + 1] + 0.45 * ay;
        const bz = 0.55 * pushVec[i * 3 + 2] + 0.45 * az;
        const proj =
          pushMag[i] > 0
            ? bx * pushNrm[i * 3] + by * pushNrm[i * 3 + 1] + bz * pushNrm[i * 3 + 2]
            : 0;
        if (pushMag[i] === 0 || proj >= pushMag[i]) {
          tmp[i * 3] = bx; tmp[i * 3 + 1] = by; tmp[i * 3 + 2] = bz;
        } else {
          tmp[i * 3] = pushVec[i * 3];
          tmp[i * 3 + 1] = pushVec[i * 3 + 1];
          tmp[i * 3 + 2] = pushVec[i * 3 + 2];
        }
      }
      pushVec.set(tmp);
    }
  }

  let maxPush = 0;
  for (let i = 0; i < n; i++) {
    const px = pushVec[i * 3], py = pushVec[i * 3 + 1], pz = pushVec[i * 3 + 2];
    const len = Math.hypot(px, py, pz);
    if (len > 1e-6) {
      if (len > maxPush) maxPush = len;
      pos.setXYZ(i, pos.getX(i) + px, pos.getY(i) + py, pos.getZ(i) + pz);
    }
  }
  // Final strict clearance floor clamp so smoothing never pulls any vertex inside the body envelope
  for (let i = 0; i < n; i++) {
    const vx = pos.getX(i), vy = pos.getY(i), vz = pos.getZ(i);
    let bestDist2 = r2Max;
    let bestIdx = -1;
    for (let b = 0; b < cloud.count; b++) {
      const dx = vx - P[b * 3];
      const dy = vy - P[b * 3 + 1];
      const dz = vz - P[b * 3 + 2];
      const d2 = dx * dx + dy * dy + dz * dz;
      if (d2 < bestDist2) {
        bestDist2 = d2;
        bestIdx = b;
      }
    }
    if (bestIdx < 0) continue;
    const bx = P[bestIdx * 3], by = P[bestIdx * 3 + 1], bz = P[bestIdx * 3 + 2];
    const nx = N[bestIdx * 3], ny = N[bestIdx * 3 + 1], nz = N[bestIdx * 3 + 2];
    const signedDist = (vx - bx) * nx + (vy - by) * ny + (vz - bz) * nz;
    if (signedDist < clearanceM) {
      const need = clearanceM - signedDist;
      pos.setXYZ(i, vx + nx * need, vy + ny * need, vz + nz * need);
      if (need > maxPush) maxPush = need;
    }
  }
  pos.needsUpdate = true;
  if (maxPush > 1e-5) {
    geom.computeVertexNormals();
    geom.computeBoundingBox();
    geom.computeBoundingSphere();
  }
  return maxPush;
}

/**
 * Evaluate the live skinned world-space positions & normals of a `SkinnedMesh` at its
 * current animated skeleton pose (works identically in browser and headless Node without GPU).
 */
export function evaluateLiveSkinnedCloud(
  skinMesh: SkinnedMesh,
  regions?: Uint8Array,
  regionsFilter?: ReadonlySet<number> | null,
): BodySurfaceCloud {
  skinMesh.updateMatrixWorld(true);
  skinMesh.skeleton.update();
  const geom = skinMesh.geometry;
  const posAttr = geom.getAttribute('position') as BufferAttribute;
  const nrmAttr = geom.getAttribute('normal') as BufferAttribute | undefined;
  const uvMap = geom.userData?.critterUvMap as Uint16Array | Uint32Array | undefined;
  const count = posAttr.count;

  const worldPos = new Float32Array(count * 3);
  const worldNrm = new Float32Array(count * 3);
  const tmpV = new Vector3();
  const tmpN = new Vector3();
  const normMat = new Matrix4();

  let kept = 0;
  const keepFlags = new Uint8Array(count);
  for (let i = 0; i < count; i++) {
    const sv = uvMap ? uvMap[i] : i;
    const reg = regions && sv < regions.length ? regions[sv] : 0;
    if (!regionsFilter || regionsFilter.size === 0 || regionsFilter.has(reg)) {
      keepFlags[i] = 1;
      kept++;
    }
  }

  const outPos = new Float32Array(kept * 3);
  const outNrm = new Float32Array(kept * 3);
  let dst = 0;

  for (let i = 0; i < count; i++) {
    if (!keepFlags[i]) continue;
    tmpV.fromBufferAttribute(posAttr, i);
    skinMesh.applyBoneTransform(i, tmpV);
    tmpV.applyMatrix4(skinMesh.matrixWorld);
    outPos[dst * 3] = tmpV.x;
    outPos[dst * 3 + 1] = tmpV.y;
    outPos[dst * 3 + 2] = tmpV.z;

    if (nrmAttr) {
      tmpN.fromBufferAttribute(nrmAttr, i);
      // Approximate skinned normal using dominant bone matrix
      const si = geom.getAttribute('skinIndex') as BufferAttribute | undefined;
      const boneIdx = si ? Math.round(si.getComponent(i, 0)) : 0;
      const bone = skinMesh.skeleton.bones[boneIdx];
      const invBind = skinMesh.skeleton.boneInverses[boneIdx];
      if (bone && invBind) {
        normMat.multiplyMatrices(bone.matrixWorld, invBind);
        tmpN.transformDirection(normMat);
      } else {
        tmpN.transformDirection(skinMesh.matrixWorld);
      }
      tmpN.normalize();
      outNrm[dst * 3] = tmpN.x;
      outNrm[dst * 3 + 1] = tmpN.y;
      outNrm[dst * 3 + 2] = tmpN.z;
    } else {
      outNrm[dst * 3 + 1] = 1;
    }
    dst++;
  }

  // Silence unused warning while keeping flat arrays concise
  void worldPos;
  void worldNrm;
  return { positions: outPos, normals: outNrm, count: kept };
}

/**
 * Measure signed body clearance of a set of world-space tack positions against a body surface cloud.
 * Positive clearance means the tack vertex sits outside the body surface; negative means penetration.
 */
export function measureTackWorldClearance(
  tackWorldPositions: readonly Vector3[],
  cloud: BodySurfaceCloud,
  searchRadiusM = 0.09,
): TackBodyClearanceReport {
  if (tackWorldPositions.length === 0 || cloud.count === 0) {
    return { evaluatedVertices: 0, penetratingVertices: 0, minClearanceM: 0, meanClearanceM: 0 };
  }
  const r2Max = searchRadiusM * searchRadiusM;
  const P = cloud.positions;
  const N = cloud.normals;
  let evaluated = 0;
  let penetrating = 0;
  let minC = Infinity;
  let sumC = 0;

  for (const v of tackWorldPositions) {
    let bestD2 = r2Max;
    let bestIdx = -1;
    for (let b = 0; b < cloud.count; b++) {
      const dx = v.x - P[b * 3];
      const dy = v.y - P[b * 3 + 1];
      const dz = v.z - P[b * 3 + 2];
      const d2 = dx * dx + dy * dy + dz * dz;
      if (d2 < bestD2) {
        bestD2 = d2;
        bestIdx = b;
      }
    }
    if (bestIdx < 0) continue;
    const signed =
      (v.x - P[bestIdx * 3]) * N[bestIdx * 3] +
      (v.y - P[bestIdx * 3 + 1]) * N[bestIdx * 3 + 1] +
      (v.z - P[bestIdx * 3 + 2]) * N[bestIdx * 3 + 2];
    evaluated++;
    sumC += signed;
    if (signed < minC) minC = signed;
    if (signed < -0.002) penetrating++;
  }

  return {
    evaluatedVertices: evaluated,
    penetratingVertices: penetrating,
    minClearanceM: evaluated > 0 ? Number(minC.toFixed(4)) : 0,
    meanClearanceM: evaluated > 0 ? Number((sumC / evaluated).toFixed(4)) : 0,
  };
}

/**
 * Enforce strict minimum clearance against the actual morphed body **triangle surface**
 * (never missing the interior of coarse triangles between sparse vertex rings, R11911-4).
 * Uses AABB-accelerated `Triangle.closestPointToPoint` and interpolated outward skin normals.
 */
export function enforceTriangleSurfaceClearance(
  geom: BufferGeometry,
  morph: CritterMorphEvaluation,
  allowedRegions: ReadonlySet<number>,
  clearanceM: number,
  maxSearchDistM = 0.25,
): number {
  const posAttr = geom.getAttribute('position') as BufferAttribute | undefined;
  if (!posAttr || posAttr.count === 0) return 0;

  const skinPos = morph.skinPositions;
  const skinNrm = morph.skinNormals;
  const skinTri = morph.topology.skinTri;
  const regions = morph.topology.regions;

  const candTris: number[] = [];
  for (let t = 0; t + 2 < skinTri.length; t += 3) {
    const a = skinTri[t], b = skinTri[t + 1], c = skinTri[t + 2];
    if (
      allowedRegions.size === 0 ||
      allowedRegions.has(regions[a]) ||
      allowedRegions.has(regions[b]) ||
      allowedRegions.has(regions[c])
    ) {
      candTris.push(a, b, c);
    }
  }
  const useTris = candTris.length >= 3 ? candTris : Array.from(skinTri);
  const triCount = Math.floor(useTris.length / 3);
  if (triCount === 0) return 0;

  const triBounds = new Float32Array(triCount * 6);
  for (let t = 0; t < triCount; t++) {
    const a = useTris[t * 3] * 3;
    const b = useTris[t * 3 + 1] * 3;
    const c = useTris[t * 3 + 2] * 3;
    const ax = skinPos[a], ay = skinPos[a + 1], az = skinPos[a + 2];
    const bx = skinPos[b], by = skinPos[b + 1], bz = skinPos[b + 2];
    const cx = skinPos[c], cy = skinPos[c + 1], cz = skinPos[c + 2];
    const o = t * 6;
    triBounds[o] = Math.min(ax, bx, cx);
    triBounds[o + 1] = Math.max(ax, bx, cx);
    triBounds[o + 2] = Math.min(ay, by, cy);
    triBounds[o + 3] = Math.max(ay, by, cy);
    triBounds[o + 4] = Math.min(az, bz, cz);
    triBounds[o + 5] = Math.max(az, bz, cz);
  }

  const maxD2 = maxSearchDistM * maxSearchDistM;
  const triObj = new Triangle();
  const pt = new Vector3();
  const closest = new Vector3();
  const bestClosest = new Vector3();
  const bary = new Vector3();
  const bestBary = new Vector3();
  const nrm = new Vector3();
  let maxPush = 0;

  for (let i = 0; i < posAttr.count; i++) {
    pt.fromBufferAttribute(posAttr, i);
    const px = pt.x, py = pt.y, pz = pt.z;
    let bestD2 = maxD2;
    let bestA = -1, bestB = -1, bestC = -1;

    for (let t = 0; t < triCount; t++) {
      const o = t * 6;
      const dx = px < triBounds[o] ? triBounds[o] - px : px > triBounds[o + 1] ? px - triBounds[o + 1] : 0;
      const dy = py < triBounds[o + 2] ? triBounds[o + 2] - py : py > triBounds[o + 3] ? py - triBounds[o + 3] : 0;
      const dz = pz < triBounds[o + 4] ? triBounds[o + 4] - pz : pz > triBounds[o + 5] ? pz - triBounds[o + 5] : 0;
      if (dx * dx + dy * dy + dz * dz >= bestD2) continue;

      const a = useTris[t * 3];
      const b = useTris[t * 3 + 1];
      const c = useTris[t * 3 + 2];
      triObj.a.set(skinPos[a * 3], skinPos[a * 3 + 1], skinPos[a * 3 + 2]);
      triObj.b.set(skinPos[b * 3], skinPos[b * 3 + 1], skinPos[b * 3 + 2]);
      triObj.c.set(skinPos[c * 3], skinPos[c * 3 + 1], skinPos[c * 3 + 2]);
      triObj.closestPointToPoint(pt, closest);
      const d2 = pt.distanceToSquared(closest);
      if (d2 < bestD2) {
        bestD2 = d2;
        bestA = a;
        bestB = b;
        bestC = c;
        bestClosest.copy(closest);
        triObj.getBarycoord(closest, bary);
        bestBary.copy(bary);
      }
    }

    if (bestA < 0) continue;
    const wa = Math.max(0, bestBary.x);
    const wb = Math.max(0, bestBary.y);
    const wc = Math.max(0, bestBary.z);
    nrm.set(
      skinNrm[bestA * 3] * wa + skinNrm[bestB * 3] * wb + skinNrm[bestC * 3] * wc,
      skinNrm[bestA * 3 + 1] * wa + skinNrm[bestB * 3 + 1] * wb + skinNrm[bestC * 3 + 1] * wc,
      skinNrm[bestA * 3 + 2] * wa + skinNrm[bestB * 3 + 2] * wb + skinNrm[bestC * 3 + 2] * wc,
    );
    if (nrm.lengthSq() < 1e-8) continue;
    nrm.normalize();

    const signed =
      (px - bestClosest.x) * nrm.x +
      (py - bestClosest.y) * nrm.y +
      (pz - bestClosest.z) * nrm.z;
    if (signed < clearanceM) {
      const need = clearanceM - signed;
      posAttr.setXYZ(i, px + nrm.x * need, py + nrm.y * need, pz + nrm.z * need);
      if (need > maxPush) maxPush = need;
    }
  }

  if (maxPush > 1e-5) {
    posAttr.needsUpdate = true;
    geom.computeVertexNormals();
    geom.computeBoundingBox();
    geom.computeBoundingSphere();
  }
  return maxPush;
}

/**
 * Transfer smooth barycentric skin weights (`skinIndex`, `skinWeight`, top-4 normalized)
 * from the creature's morphed body triangles onto a world-space tack `BufferGeometry`
 * so multi-bone torso/neck tack (`saddle`, `collar`) flexes in exact lockstep with the
 * underlying body surface across all locomotion phases with zero poke-through (R11911-4).
 */
export function transferBarycentricSkinWeights(
  geom: BufferGeometry,
  morph: CritterMorphEvaluation,
  rig: CritterLiveRig,
  allowedRegions: ReadonlySet<number>,
  fallbackBoneName: string,
): void {
  const posAttr = geom.getAttribute('position') as BufferAttribute | undefined;
  if (!posAttr || posAttr.count === 0) return;

  const skinPos = morph.skinPositions;
  const skinTri = morph.topology.skinTri;
  const regions = morph.topology.regions;
  const srcIdx4 = rig.fitted.skinIdx4;
  const srcW4 = rig.fitted.skinW4;
  const fallbackBoneIdx = rig.indexByName.get(fallbackBoneName) ?? 0;

  // Pre-filter candidate body triangles belonging to the allowed anatomical regions
  const candTris: number[] = [];
  for (let t = 0; t + 2 < skinTri.length; t += 3) {
    const a = skinTri[t], b = skinTri[t + 1], c = skinTri[t + 2];
    if (
      allowedRegions.size === 0 ||
      allowedRegions.has(regions[a]) ||
      allowedRegions.has(regions[b]) ||
      allowedRegions.has(regions[c])
    ) {
      candTris.push(a, b, c);
    }
  }

  // Fallback to all triangles if region filter yielded nothing
  const useTris = candTris.length >= 3 ? candTris : Array.from(skinTri);
  const triCount = Math.floor(useTris.length / 3);
  const triBounds = new Float32Array(triCount * 6);
  for (let t = 0; t < triCount; t++) {
    const a = useTris[t * 3] * 3;
    const b = useTris[t * 3 + 1] * 3;
    const c = useTris[t * 3 + 2] * 3;
    const ax = skinPos[a], ay = skinPos[a + 1], az = skinPos[a + 2];
    const bx = skinPos[b], by = skinPos[b + 1], bz = skinPos[b + 2];
    const cx = skinPos[c], cy = skinPos[c + 1], cz = skinPos[c + 2];
    const o = t * 6;
    triBounds[o] = Math.min(ax, bx, cx);
    triBounds[o + 1] = Math.max(ax, bx, cx);
    triBounds[o + 2] = Math.min(ay, by, cy);
    triBounds[o + 3] = Math.max(ay, by, cy);
    triBounds[o + 4] = Math.min(az, bz, cz);
    triBounds[o + 5] = Math.max(az, bz, cz);
  }

  const outIdx = new Uint16Array(posAttr.count * 4);
  const outW = new Float32Array(posAttr.count * 4);

  const triObj = new Triangle();
  const pt = new Vector3();
  const closest = new Vector3();
  const bary = new Vector3();
  const bestBary = new Vector3();
  const accum = new Map<number, number>();

  for (let i = 0; i < posAttr.count; i++) {
    pt.fromBufferAttribute(posAttr, i);
    const px = pt.x, py = pt.y, pz = pt.z;
    let bestD2 = Infinity;
    let bestA = -1, bestB = -1, bestC = -1;

    for (let t = 0; t < triCount; t++) {
      const o = t * 6;
      const dx = px < triBounds[o] ? triBounds[o] - px : px > triBounds[o + 1] ? px - triBounds[o + 1] : 0;
      const dy = py < triBounds[o + 2] ? triBounds[o + 2] - py : py > triBounds[o + 3] ? py - triBounds[o + 3] : 0;
      const dz = pz < triBounds[o + 4] ? triBounds[o + 4] - pz : pz > triBounds[o + 5] ? pz - triBounds[o + 5] : 0;
      if (dx * dx + dy * dy + dz * dz >= bestD2) continue;

      const a = useTris[t * 3];
      const b = useTris[t * 3 + 1];
      const c = useTris[t * 3 + 2];
      triObj.a.set(skinPos[a * 3], skinPos[a * 3 + 1], skinPos[a * 3 + 2]);
      triObj.b.set(skinPos[b * 3], skinPos[b * 3 + 1], skinPos[b * 3 + 2]);
      triObj.c.set(skinPos[c * 3], skinPos[c * 3 + 1], skinPos[c * 3 + 2]);
      triObj.closestPointToPoint(pt, closest);
      const d2 = pt.distanceToSquared(closest);
      if (d2 < bestD2) {
        bestD2 = d2;
        bestA = a;
        bestB = b;
        bestC = c;
        triObj.getBarycoord(closest, bary);
        bestBary.copy(bary);
      }
    }

    const base = i * 4;
    if (bestA < 0) {
      outIdx[base] = fallbackBoneIdx;
      outW[base] = 1;
      continue;
    }

    accum.clear();
    const verts: [number, number][] = [
      [bestA, Math.max(0, bestBary.x)],
      [bestB, Math.max(0, bestBary.y)],
      [bestC, Math.max(0, bestBary.z)],
    ];
    for (const [vi, bw] of verts) {
      if (bw <= 1e-6) continue;
      const vBase = vi * 4;
      for (let k = 0; k < 4; k++) {
        const w = srcW4[vBase + k] * bw;
        if (w <= 1e-6) continue;
        const bi = srcIdx4[vBase + k];
        accum.set(bi, (accum.get(bi) ?? 0) + w);
      }
    }

    const pairs = [...accum.entries()].sort((x, y) => y[1] - x[1]).slice(0, 4);
    let sum = 0;
    for (const [, w] of pairs) sum += w;
    if (pairs.length === 0 || sum <= 1e-6) {
      outIdx[base] = fallbackBoneIdx;
      outW[base] = 1;
    } else {
      const inv = 1 / sum;
      for (let k = 0; k < pairs.length; k++) {
        outIdx[base + k] = pairs[k][0];
        outW[base + k] = pairs[k][1] * inv;
      }
    }
  }

  geom.setAttribute('skinIndex', new BufferAttribute(outIdx, 4));
  geom.setAttribute('skinWeight', new BufferAttribute(outW, 4));
}
