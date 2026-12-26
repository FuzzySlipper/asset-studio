/**
 * UV-preserving seam welding, explicit fold/pleat dihedral constraints, point-to-point tack
 * constraints, and multi-layer cloth-on-cloth ordering & residual diagnostics for Parahuman
 * pattern garments, browser Cloth Lab (`nedo-web-sim`), and the posed cloth settle.
 */

export type ClothConstraintKind = 'pleat' | 'collar' | 'lapel';
export type ClothTackKind = 'button' | 'tie' | 'layer_pin';

/** Explicit hinge fold / pleat constraint across shared edge `(e0, e1)` with opposite verts `(opp0, opp1)`. */
export interface ClothFoldHinge {
  e0: number;
  e1: number;
  opp0: number;
  opp1: number;
  /** Signed target dihedral angle in radians (`0` = flat, `±π` = fully folded back). */
  restAngleRad: number;
  /** Hinge stiffness in N·m/rad (scaled by edge length). */
  stiffness: number;
  kind: ClothConstraintKind;
}

/** Explicit point-to-point tack constraint (fastened coat/waistcoat closure, apron tie, or pin). */
export interface ClothTackConstraint {
  vA: number;
  vB: number;
  /** Target distance in metres (0 for tight button/pin tack). */
  restDistM: number;
  /** Spring stiffness in N/m. */
  stiffness: number;
  kind: ClothTackKind;
}

/** Structural cloth simulation metadata attached to a garment mesh & serialized into `parametric_parts.json`. */
export interface ClothConstraintsSpec {
  /** Layer order for multi-layer cloth-on-cloth contact (0=bottom, 1=top, 1.5=waistcoat under outerwear, 2=waistcoat/tabard/apron, 3=coat/cloak). */
  layerOrder: number;
  /** Explicit UV-split seam vertex pairs `[vA, vB]` (in local render-vertex indices). */
  seamPairs: Array<[number, number]>;
  /** Explicit fold / pleat dihedral hinges (in local render-vertex indices). */
  folds: ClothFoldHinge[];
  /** Explicit point-to-point tack constraints (in local render-vertex indices). */
  tacks: ClothTackConstraint[];
  /** Keep the neck edge where it is, as the band of a stiff collar would. */
  holdNeck?: boolean;
}

export interface WeldedPatternResult {
  /** Unique welded solver particle positions (`simVertCount * 3`). */
  simPositions: Float32Array;
  /** Non-degenerate solver triangles indexed into `simPositions`. */
  simTriangles: Uint32Array;
  /** Maps each UV-split render vertex `ri` -> shared solver particle `si`. */
  renderToSim: Uint32Array;
  /** Canonical render vertex representative for each solver particle `si`. */
  simToRender: Uint32Array;
  /** Number of UV-split vertices merged into shared solver particles. */
  weldedSeams: number;
  /** Number of coincident vertex pairs intentionally NOT welded because their normals opposed (folded lapels/collars/pleats). */
  blockedFoldWelds: number;
}

export interface WeldPatternOptions {
  /** Euclidean weld distance tolerance in metres (default `0.0005` = 0.5 mm). */
  toleranceM?: number;
  /** Minimum dot product of vertex normals required to spatially weld (`0.25` default; prevents welding folded flaps onto chest). */
  normalMinDot?: number;
  /** Optional explicit sewn seam vertex pairs welded unconditionally before spatial matching. */
  seamPairs?: ReadonlyArray<[number, number]>;
}

/** Canonical garment layer rank for sequential/coupled multi-layer cloth contact. */
export function garmentLayerOrder(garmentNameOrMeshName: string): number {
  const n = garmentNameOrMeshName.toLowerCase();
  if (
    n.includes('bottom') ||
    n.includes('trouser') ||
    n.includes('breeches') ||
    n.includes('jeans') ||
    n.includes('shorts') ||
    n.includes('skirt') ||
    n.includes('kilt') ||
    n.includes('loincloth')
  ) {
    return 0;
  }
  if (
    n.includes('coat') && !n.includes('waistcoat')
  ) {
    return 3;
  }
  if (n.includes('cloak') || n.includes('cape') || n.includes('poncho')) {
    return 3;
  }
  if (n.includes('waistcoat') || n.includes('tabard') || n.includes('apron')) {
    return 2;
  }
  if (
    n.includes('top') ||
    n.includes('shirt') ||
    n.includes('tunic') ||
    n.includes('robe') ||
    n.includes('jerkin') ||
    n.includes('tee') ||
    n.includes('longsleeve') ||
    n.includes('tank')
  ) {
    return 1;
  }
  return 1;
}

/** Compute area-weighted vertex normals (un-welded, per render vertex). */
function computeRawVertexNormals(pos: Float32Array, tris: Uint32Array | Uint16Array): Float32Array {
  const vc = pos.length / 3;
  const nrm = new Float32Array(vc * 3);
  for (let t = 0; t < tris.length; t += 3) {
    const i0 = tris[t]!;
    const i1 = tris[t + 1]!;
    const i2 = tris[t + 2]!;
    const ax = pos[i1 * 3]! - pos[i0 * 3]!;
    const ay = pos[i1 * 3 + 1]! - pos[i0 * 3 + 1]!;
    const az = pos[i1 * 3 + 2]! - pos[i0 * 3 + 2]!;
    const bx = pos[i2 * 3]! - pos[i0 * 3]!;
    const by = pos[i2 * 3 + 1]! - pos[i0 * 3 + 1]!;
    const bz = pos[i2 * 3 + 2]! - pos[i0 * 3 + 2]!;
    const nx = ay * bz - az * by;
    const ny = az * bx - ax * bz;
    const nz = ax * by - ay * bx;
    for (const v of [i0, i1, i2]) {
      nrm[v * 3]! += nx;
      nrm[v * 3 + 1]! += ny;
      nrm[v * 3 + 2]! += nz;
    }
  }
  for (let v = 0; v < vc; v++) {
    const o = v * 3;
    const l = Math.hypot(nrm[o]!, nrm[o + 1]!, nrm[o + 2]!);
    if (l > 1e-8) {
      nrm[o]! /= l;
      nrm[o + 1]! /= l;
      nrm[o + 2]! /= l;
    }
  }
  return nrm;
}

/**
 * UV-preserving Union-Find seam welder using exact 27-cell Euclidean spatial hashing
 * (zero hash-boundary misses!) + normal-compatibility guard (prevents folded lapels,
 * turn-down collars, and tight pleats from welding onto underlying cloth panels).
 */
export function weldPatternMesh(
  positions: Float32Array,
  triangles: Uint32Array | Uint16Array,
  options: WeldPatternOptions = {},
): WeldedPatternResult {
  const vc = positions.length / 3;
  const tol = Math.max(1e-6, options.toleranceM ?? 0.0005);
  const tol2 = tol * tol;
  const normalMinDot = options.normalMinDot ?? 0.25;
  const invCell = 1 / tol;

  // Disjoint-set Union-Find
  const parent = new Int32Array(vc);
  for (let i = 0; i < vc; i++) parent[i] = i;
  const find = (x: number): number => {
    let r = x;
    while (parent[r] !== r) r = parent[r]!;
    let c = x;
    while (parent[c] !== r) {
      const next = parent[c]!;
      parent[c] = r;
      c = next;
    }
    return r;
  };
  const unite = (a: number, b: number): void => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) {
      if (ra < rb) parent[rb] = ra;
      else parent[ra] = rb;
    }
  };

  // 1. Unconditionally union explicit topological seam pairs
  if (options.seamPairs) {
    for (const [a, b] of options.seamPairs) {
      if (a >= 0 && a < vc && b >= 0 && b < vc) unite(a, b);
    }
  }

  // 2. Exact 27-cell Euclidean spatial weld with normal-compatibility check
  const normals = computeRawVertexNormals(positions, triangles);
  const buckets = new Map<string, number[]>();
  let blockedFoldWelds = 0;

  for (let vi = 0; vi < vc; vi++) {
    const px = positions[vi * 3]!;
    const py = positions[vi * 3 + 1]!;
    const pz = positions[vi * 3 + 2]!;
    const nx = normals[vi * 3]!;
    const ny = normals[vi * 3 + 1]!;
    const nz = normals[vi * 3 + 2]!;
    const cx = Math.floor(px * invCell);
    const cy = Math.floor(py * invCell);
    const cz = Math.floor(pz * invCell);

    // Search all 27 neighboring cells so pairs straddling cell boundaries never miss
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        for (let dz = -1; dz <= 1; dz++) {
          const list = buckets.get(`${cx + dx},${cy + dy},${cz + dz}`);
          if (!list) continue;
          for (let k = 0; k < list.length; k++) {
            const oi = list[k]!;
            const rx = positions[oi * 3]! - px;
            const ry = positions[oi * 3 + 1]! - py;
            const rz = positions[oi * 3 + 2]! - pz;
            if (rx * rx + ry * ry + rz * rz > tol2) continue;
            // Copies of one point, made where the UVs split, are always sewn. A sharp fold on the seam
            // would otherwise look like a flap lying on the cloth, and leave a hole.
            if (rx === 0 && ry === 0 && rz === 0) {
              unite(vi, oi);
              continue;
            }
            const dot = nx * normals[oi * 3]! + ny * normals[oi * 3 + 1]! + nz * normals[oi * 3 + 2]!;
            if (dot < normalMinDot) {
              blockedFoldWelds++;
              continue;
            }
            unite(vi, oi);
          }
        }
      }
    }

    const key = `${cx},${cy},${cz}`;
    let cell = buckets.get(key);
    if (!cell) {
      cell = [];
      buckets.set(key, cell);
    }
    cell.push(vi);
  }

  // Build compacted sim vertex array (centroid of merged render verts)
  const rootToSim = new Int32Array(vc).fill(-1);
  const renderToSim = new Uint32Array(vc);
  const simToRenderList: number[] = [];
  const simSumX: number[] = [];
  const simSumY: number[] = [];
  const simSumZ: number[] = [];
  const simCnt: number[] = [];

  for (let vi = 0; vi < vc; vi++) {
    const r = find(vi);
    let sid = rootToSim[r]!;
    if (sid < 0) {
      sid = simToRenderList.length;
      rootToSim[r] = sid;
      simToRenderList.push(vi);
      simSumX.push(0);
      simSumY.push(0);
      simSumZ.push(0);
      simCnt.push(0);
    }
    renderToSim[vi] = sid;
    simSumX[sid]! += positions[vi * 3]!;
    simSumY[sid]! += positions[vi * 3 + 1]!;
    simSumZ[sid]! += positions[vi * 3 + 2]!;
    simCnt[sid]! += 1;
  }

  const simVertCount = simToRenderList.length;
  const simPositions = new Float32Array(simVertCount * 3);
  for (let s = 0; s < simVertCount; s++) {
    const inv = 1 / Math.max(1, simCnt[s]!);
    simPositions[s * 3] = simSumX[s]! * inv;
    simPositions[s * 3 + 1] = simSumY[s]! * inv;
    simPositions[s * 3 + 2] = simSumZ[s]! * inv;
  }

  // Remap triangles and drop zero-area degenerates collapsed by welding
  const triList: number[] = [];
  for (let t = 0; t < triangles.length; t += 3) {
    const a = renderToSim[triangles[t]!]!;
    const b = renderToSim[triangles[t + 1]!]!;
    const c = renderToSim[triangles[t + 2]!]!;
    if (a === b || b === c || c === a) continue;
    triList.push(a, b, c);
  }

  return {
    simPositions,
    simTriangles: new Uint32Array(triList),
    renderToSim,
    simToRender: new Uint32Array(simToRenderList),
    weldedSeams: Math.max(0, vc - simVertCount),
    blockedFoldWelds,
  };
}

/**
 * Scatter simulated particle positions back onto UV-split render vertices and compute smooth
 * normals welded across UV seams (leaving explicit crease edges crisp).
 */
export function scatterAndComputeNormals(
  simPositions: Float32Array,
  renderToSim: Uint32Array,
  renderTriangles: Uint32Array | Uint16Array,
  outPositions?: Float32Array,
  outNormals?: Float32Array,
): { positions: Float32Array; normals: Float32Array } {
  const vc = renderToSim.length;
  const positions = outPositions && outPositions.length === vc * 3 ? outPositions : new Float32Array(vc * 3);
  const normals = outNormals && outNormals.length === vc * 3 ? outNormals : new Float32Array(vc * 3);

  for (let ri = 0; ri < vc; ri++) {
    const si = renderToSim[ri]!;
    positions[ri * 3] = simPositions[si * 3]!;
    positions[ri * 3 + 1] = simPositions[si * 3 + 1]!;
    positions[ri * 3 + 2] = simPositions[si * 3 + 2]!;
  }

  // Accumulate face normals in welded sim space so UV seams have zero shading crease
  const simCount = simPositions.length / 3;
  const simNrm = new Float32Array(simCount * 3);
  for (let t = 0; t < renderTriangles.length; t += 3) {
    const r0 = renderTriangles[t]!;
    const r1 = renderTriangles[t + 1]!;
    const r2 = renderTriangles[t + 2]!;
    const s0 = renderToSim[r0]!;
    const s1 = renderToSim[r1]!;
    const s2 = renderToSim[r2]!;
    const ax = simPositions[s1 * 3]! - simPositions[s0 * 3]!;
    const ay = simPositions[s1 * 3 + 1]! - simPositions[s0 * 3 + 1]!;
    const az = simPositions[s1 * 3 + 2]! - simPositions[s0 * 3 + 2]!;
    const bx = simPositions[s2 * 3]! - simPositions[s0 * 3]!;
    const by = simPositions[s2 * 3 + 1]! - simPositions[s0 * 3 + 1]!;
    const bz = simPositions[s2 * 3 + 2]! - simPositions[s0 * 3 + 2]!;
    const nx = ay * bz - az * by;
    const ny = az * bx - ax * bz;
    const nz = ax * by - ay * bx;
    for (const s of [s0, s1, s2]) {
      simNrm[s * 3]! += nx;
      simNrm[s * 3 + 1]! += ny;
      simNrm[s * 3 + 2]! += nz;
    }
  }
  for (let s = 0; s < simCount; s++) {
    const o = s * 3;
    const l = Math.hypot(simNrm[o]!, simNrm[o + 1]!, simNrm[o + 2]!);
    if (l > 1e-8) {
      simNrm[o]! /= l;
      simNrm[o + 1]! /= l;
      simNrm[o + 2]! /= l;
    }
  }
  for (let ri = 0; ri < vc; ri++) {
    const si = renderToSim[ri]!;
    normals[ri * 3] = simNrm[si * 3]!;
    normals[ri * 3 + 1] = simNrm[si * 3 + 1]!;
    normals[ri * 3 + 2] = simNrm[si * 3 + 2]!;
  }
  return { positions, normals };
}

/**
 * Signed dihedral angle in radians across hinge edge `(e0 -> e1)` with opposite vertices `(opp0, opp1)`.
 * Returns `0` for coplanar faces, `+π` / `-π` for sharp mountain/valley folds.
 */
export function computeDihedralAngle(
  pos: Float32Array,
  e0: number,
  e1: number,
  opp0: number,
  opp1: number,
): number {
  const x0 = pos[e0 * 3]!, y0 = pos[e0 * 3 + 1]!, z0 = pos[e0 * 3 + 2]!;
  const ex = pos[e1 * 3]! - x0, ey = pos[e1 * 3 + 1]! - y0, ez = pos[e1 * 3 + 2]! - z0;
  const el = Math.hypot(ex, ey, ez);
  if (el < 1e-8) return 0;
  const ux = ex / el, uy = ey / el, uz = ez / el;

  const a1x = pos[opp0 * 3]! - x0, a1y = pos[opp0 * 3 + 1]! - y0, a1z = pos[opp0 * 3 + 2]! - z0;
  const a2x = pos[opp1 * 3]! - x0, a2y = pos[opp1 * 3 + 1]! - y0, a2z = pos[opp1 * 3 + 2]! - z0;

  // n1 = e × a1, n2 = a2 × e
  const n1x = ey * a1z - ez * a1y;
  const n1y = ez * a1x - ex * a1z;
  const n1z = ex * a1y - ey * a1x;
  const n2x = a2y * ez - a2z * ey;
  const n2y = a2z * ex - a2x * ez;
  const n2z = a2x * ey - a2y * ex;

  const l1 = Math.hypot(n1x, n1y, n1z);
  const l2 = Math.hypot(n2x, n2y, n2z);
  if (l1 < 1e-10 || l2 < 1e-10) return 0;
  const h1x = n1x / l1, h1y = n1y / l1, h1z = n1z / l1;
  const h2x = n2x / l2, h2y = n2y / l2, h2z = n2z / l2;

  const dot = Math.max(-1, Math.min(1, h1x * h2x + h1y * h2y + h1z * h2z));
  const cx = h1y * h2z - h1z * h2y;
  const cy = h1z * h2x - h1x * h2z;
  const cz = h1x * h2y - h1y * h2x;
  const sin = cx * ux + cy * uy + cz * uz;
  return Math.atan2(sin, dot);
}

/**
 * Extract explicit UV seam pairs, fold/pleat dihedral hinges, and closure/tie tack constraints
 * directly from a draped Parahuman garment mesh.
 */
export function extractClothConstraints(
  positions: Float32Array,
  triangles: Uint32Array | Uint16Array,
  garmentName: string,
  opts: {
    /** Generate structured knife/box pleat creases on skirt garments (default `true` for skirts). */
    pleatSkirt?: boolean;
    /** Number of radial pleats around skirt circumference (default `12`). */
    pleatCount?: number;
    /** Target dihedral angle magnitude for skirt pleats in degrees (default `48°`). */
    pleatAngleDeg?: number;
    /** Fasten waistcoat / coat front closure with point-to-point tacks (default `true` for waistcoats). */
    fastenFront?: boolean;
    /** Points of two edges that are buttoned to each other. They settle as a seam, and lie
     * beneath any tabard or apron. */
    closure?: ReadonlyArray<[number, number]>;
  } = {},
): ClothConstraintsSpec {
  const gLower = garmentName.toLowerCase();
  const layerOrder = opts.closure ? 1.5 : garmentLayerOrder(gLower);
  const welded = weldPatternMesh(positions, triangles, { toleranceM: 0.0006, normalMinDot: 0.25 });

  // 1. Collect explicit UV-split seam pairs from welded groups
  const groups = new Map<number, number[]>();
  for (let ri = 0; ri < welded.renderToSim.length; ri++) {
    const s = welded.renderToSim[ri]!;
    let g = groups.get(s);
    if (!g) {
      g = [];
      groups.set(s, g);
    }
    g.push(ri);
  }
  const seamPairs: Array<[number, number]> = (opts.closure ?? []).map(([a, b]) => [a, b]);
  for (const g of groups.values()) {
    if (g.length < 2) continue;
    const anchor = g[0]!;
    for (let k = 1; k < g.length; k++) seamPairs.push([anchor, g[k]!]);
  }

  // Compute garment vertical bounds in sim space
  const simPos = welded.simPositions;
  const simTris = welded.simTriangles;
  const simVc = simPos.length / 3;
  let yMin = Infinity;
  let yMax = -Infinity;
  for (let s = 0; s < simVc; s++) {
    const y = simPos[s * 3 + 1]!;
    if (y < yMin) yMin = y;
    if (y > yMax) yMax = y;
  }
  const gHeight = Math.max(0.05, yMax - yMin);

  // Build interior edge adjacency in welded sim space -> detect fold hinges & skirt pleats
  type EdgeAdj = { e0: number; e1: number; opp0: number; opp1: number };
  const edgeMap = new Map<string, EdgeAdj>();
  for (let t = 0; t < simTris.length; t += 3) {
    const i0 = simTris[t]!;
    const i1 = simTris[t + 1]!;
    const i2 = simTris[t + 2]!;
    for (const [a, b, opp] of [
      [i0, i1, i2],
      [i1, i2, i0],
      [i2, i0, i1],
    ] as const) {
      const lo = a < b ? a : b;
      const hi = a < b ? b : a;
      const key = `${lo}:${hi}`;
      const ex = edgeMap.get(key);
      if (!ex) {
        edgeMap.set(key, { e0: a, e1: b, opp0: opp, opp1: -1 });
      } else if (ex.opp1 < 0) {
        ex.opp1 = opp;
      }
    }
  }

  const folds: ClothFoldHinge[] = [];
  const isSkirt = gLower.includes('skirt') || gLower.includes('kilt') || gLower.includes('loincloth');
  const isCoatOrTop =
    gLower.includes('coat') ||
    gLower.includes('waistcoat') ||
    gLower.includes('top') ||
    gLower.includes('shirt') ||
    gLower.includes('tunic') ||
    gLower.includes('jerkin');
  const pleatSkirt = opts.pleatSkirt ?? isSkirt;
  const pleatCount = Math.max(6, opts.pleatCount ?? 12);
  const pleatRad = ((opts.pleatAngleDeg ?? 48) * Math.PI) / 180;

  for (const adj of edgeMap.values()) {
    if (adj.opp1 < 0) continue;
    const midX = 0.5 * (simPos[adj.e0 * 3]! + simPos[adj.e1 * 3]!);
    const midY = 0.5 * (simPos[adj.e0 * 3 + 1]! + simPos[adj.e1 * 3 + 1]!);
    const midZ = 0.5 * (simPos[adj.e0 * 3 + 2]! + simPos[adj.e1 * 3 + 2]!);
    const angle = computeDihedralAngle(simPos, adj.e0, adj.e1, adj.opp0, adj.opp1);
    const absDeg = (Math.abs(angle) * 180) / Math.PI;

    // Detect folded collars & turned-back coat lapels on upper torso/neckline (`|dihedral| >= 32°`)
    if (isCoatOrTop && absDeg >= 32 && midY >= yMax - gHeight * 0.45) {
      const isLapel = midZ > 0.04 && midY < yMax - 0.06;
      folds.push({
        e0: welded.simToRender[adj.e0]!,
        e1: welded.simToRender[adj.e1]!,
        opp0: welded.simToRender[adj.opp0]!,
        opp1: welded.simToRender[adj.opp1]!,
        restAngleRad: Number(angle.toFixed(4)),
        stiffness: isLapel ? 0.0014 : 0.0018,
        kind: isLapel ? 'lapel' : 'collar',
      });
      continue;
    }

    // Structured radial knife pleats on skirts: vertical edges aligned to `pleatCount` sectors
    if (pleatSkirt && isSkirt && midY <= yMax - 0.03 && midY >= yMin + 0.015) {
      const dy = Math.abs(simPos[adj.e1 * 3 + 1]! - simPos[adj.e0 * 3 + 1]!);
      const dxz = Math.hypot(
        simPos[adj.e1 * 3]! - simPos[adj.e0 * 3]!,
        simPos[adj.e1 * 3 + 2]! - simPos[adj.e0 * 3 + 2]!,
      );
      // Only crisp vertical seam/fold lines (`dy > 1.3 * dxz`)
      if (dy > dxz * 1.3) {
        const phi = Math.atan2(midX, midZ); // -π..π
        const sector = ((phi + Math.PI) / (2 * Math.PI)) * pleatCount;
        const frac = Math.abs(sector - Math.round(sector));
        if (frac < 0.14) {
          const sign = Math.round(sector) % 2 === 0 ? 1 : -1;
          const hemWeight = 0.5 + 0.5 * ((yMax - midY) / gHeight);
          folds.push({
            e0: welded.simToRender[adj.e0]!,
            e1: welded.simToRender[adj.e1]!,
            opp0: welded.simToRender[adj.opp0]!,
            opp1: welded.simToRender[adj.opp1]!,
            restAngleRad: Number((sign * pleatRad * hemWeight).toFixed(4)),
            stiffness: 0.0010,
            kind: 'pleat',
          });
        }
      }
    }
  }

  // 2. Point-to-point tack constraints (fastened waistcoat front closures or open-front coat waist button)
  const tacks: ClothTackConstraint[] = [];
  const wantFasten =
    !opts.closure && (opts.fastenFront ?? (gLower.includes('waistcoat') || gLower.includes('apron')));
  if (wantFasten) {
    // Find open front boundary vertices near x≈0, z>0 on left (+x) and right (-x) sides
    const edgeCount = new Map<string, number>();
    for (let t = 0; t < simTris.length; t += 3) {
      const i0 = simTris[t]!, i1 = simTris[t + 1]!, i2 = simTris[t + 2]!;
      for (const [a, b] of [[i0, i1], [i1, i2], [i2, i0]] as const) {
        const k = a < b ? `${a}:${b}` : `${b}:${a}`;
        edgeCount.set(k, (edgeCount.get(k) ?? 0) + 1);
      }
    }
    const boundary = new Uint8Array(simVc);
    for (const [k, cnt] of edgeCount) {
      if (cnt === 1) {
        const [a, b] = k.split(':').map(Number);
        boundary[a!] = 1;
        boundary[b!] = 1;
      }
    }
    const leftEdge: number[] = [];
    const rightEdge: number[] = [];
    const yLo = yMin + gHeight * 0.18;
    const yHi = yMax - gHeight * 0.34;
    for (let s = 0; s < simVc; s++) {
      if (!boundary[s]) continue;
      const x = simPos[s * 3]!;
      const y = simPos[s * 3 + 1]!;
      const z = simPos[s * 3 + 2]!;
      if (y < yLo || y > yHi || z < 0.03 || Math.abs(x) > 0.065) continue;
      if (x > 0.002) leftEdge.push(s);
      else if (x < -0.002) rightEdge.push(s);
    }
    if (leftEdge.length > 0 && rightEdge.length > 0) {
      // Create 3 evenly-spaced button tacks between opposite left/right front opening vertices
      const nButtons = 3;
      for (let b = 0; b < nButtons; b++) {
        const targetY = yLo + ((b + 0.5) / nButtons) * (yHi - yLo);
        let bestL = -1, bestLD = Infinity;
        for (const s of leftEdge) {
          const d = Math.abs(simPos[s * 3 + 1]! - targetY);
          if (d < bestLD) { bestLD = d; bestL = s; }
        }
        let bestR = -1, bestRD = Infinity;
        for (const s of rightEdge) {
          const d = Math.abs(simPos[s * 3 + 1]! - targetY);
          if (d < bestRD) { bestRD = d; bestR = s; }
        }
        if (bestL >= 0 && bestR >= 0 && bestLD < 0.035 && bestRD < 0.035) {
          const restDist = Math.hypot(
            simPos[bestL * 3]! - simPos[bestR * 3]!,
            simPos[bestL * 3 + 1]! - simPos[bestR * 3 + 1]!,
            simPos[bestL * 3 + 2]! - simPos[bestR * 3 + 2]!,
          );
          tacks.push({
            vA: welded.simToRender[bestL]!,
            vB: welded.simToRender[bestR]!,
            restDistM: Number(Math.min(restDist, 0.018).toFixed(4)),
            stiffness: 650,
            kind: 'button',
          });
        }
      }
    }
  }

  return { layerOrder, seamPairs, folds, tacks };
}

export interface ClothResidualReport {
  seamMaxGapMm: number;
  foldAngleRmsDeg: number;
  tackMaxErrMm: number;
  interLayerPenetrations: number;
  maxLayerPenetrationMm: number;
}

/**
 * Measure quantitative drape residuals (UV seam gap, fold/pleat angle error, tack distance error,
 * and inter-layer radial penetration against any inner garment shell).
 */
export function measureClothResiduals(
  positions: Float32Array,
  constraints: ClothConstraintsSpec,
  innerPositionsList: ReadonlyArray<Float32Array> = [],
  minLayerGapM = 0.004,
): ClothResidualReport {
  let seamMaxGap = 0;
  for (const [a, b] of constraints.seamPairs) {
    const d = Math.hypot(
      positions[a * 3]! - positions[b * 3]!,
      positions[a * 3 + 1]! - positions[b * 3 + 1]!,
      positions[a * 3 + 2]! - positions[b * 3 + 2]!,
    );
    if (d > seamMaxGap) seamMaxGap = d;
  }

  let foldSqSum = 0;
  for (const f of constraints.folds) {
    const ang = computeDihedralAngle(positions, f.e0, f.e1, f.opp0, f.opp1);
    let diff = ang - f.restAngleRad;
    if (diff > Math.PI) diff -= 2 * Math.PI;
    if (diff < -Math.PI) diff += 2 * Math.PI;
    const deg = (diff * 180) / Math.PI;
    foldSqSum += deg * deg;
  }
  const foldAngleRmsDeg = constraints.folds.length > 0 ? Math.sqrt(foldSqSum / constraints.folds.length) : 0;

  let tackMaxErr = 0;
  for (const tk of constraints.tacks) {
    const d = Math.hypot(
      positions[tk.vA * 3]! - positions[tk.vB * 3]!,
      positions[tk.vA * 3 + 1]! - positions[tk.vB * 3 + 1]!,
      positions[tk.vA * 3 + 2]! - positions[tk.vB * 3 + 2]!,
    );
    const err = Math.abs(d - tk.restDistM);
    if (err > tackMaxErr) tackMaxErr = err;
  }

  let interLayerPenetrations = 0;
  let maxLayerPen = 0;
  if (innerPositionsList.length > 0) {
    const vc = positions.length / 3;
    for (let vi = 0; vi < vc; vi++) {
      const px = positions[vi * 3]!;
      const py = positions[vi * 3 + 1]!;
      const pz = positions[vi * 3 + 2]!;
      const rp = Math.hypot(px, pz);
      let worst = 0;
      for (const inner of innerPositionsList) {
        const ivc = inner.length / 3;
        for (let j = 0; j < ivc; j++) {
          const dy = inner[j * 3 + 1]! - py;
          if (Math.abs(dy) > 0.025) continue;
          const dx = inner[j * 3]! - px;
          const dz = inner[j * 3 + 2]! - pz;
          const d2 = dx * dx + dy * dy + dz * dz;
          if (d2 > 0.028 * 0.028) continue;
          const ri = Math.hypot(inner[j * 3]!, inner[j * 3 + 2]!);
          const pen = ri + minLayerGapM - rp;
          if (pen > worst) worst = pen;
        }
      }
      if (worst > 0.0005) {
        interLayerPenetrations++;
        if (worst > maxLayerPen) maxLayerPen = worst;
      }
    }
  }

  return {
    seamMaxGapMm: Number((seamMaxGap * 1000).toFixed(3)),
    foldAngleRmsDeg: Number(foldAngleRmsDeg.toFixed(2)),
    tackMaxErrMm: Number((tackMaxErr * 1000).toFixed(3)),
    interLayerPenetrations,
    maxLayerPenetrationMm: Number((maxLayerPen * 1000).toFixed(2)),
  };
}
