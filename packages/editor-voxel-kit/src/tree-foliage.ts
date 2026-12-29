/**
 * Hybrid micro-voxel wood + cascading/domed pixel-art foliage-card + organic ground-skirt mesh builder.
 * Pure TypeScript with zero browser/Three.js dependencies so the CLI Node worker and Voxel Lab share identical output.
 */
import type { PixelPicture } from './bake.js';
import { VoxelGrid, type Size3 } from './grid.js';
import { linearHex } from './tones.js';
import { boundsOf, type East, type ModelBody } from './voxel-model.js';

export interface WoodExportSpec {
  /** Remove disconnected floating voxels not attached to the ground/held base (or largest component). */
  prune_floating?: boolean;
  /** Blend face normal toward radial outward normal: normalize(face_n + outward * blend). Typical: 0.55. */
  outward_normal_blend?: number;
  /** Root-heel AO multiplier at y=0 (default 0.68). */
  root_heel_ao?: number;
  /** Vertical fade distance of root-heel AO in metres (default 0.35). */
  root_heel_height?: number;
  /** Under-canopy AO multiplier beneath foliage anchor clumps (default 0.62). */
  under_canopy_ao?: number;
}

export interface FoliageClumpSpec {
  /** Anchor position in cubes [east, south, up] from model origin (same as lamps.at / parts.pivot). */
  at?: East;
  /** Alternative anchor position in metres [east, up, south] from model origin. */
  at_metres?: [number, number, number];
  /** Ellipsoid radii in metres: scalar or [rx, ry, rz]. Default [0.55, 0.38, 0.55]. */
  radius?: number | [number, number, number];
  /** Optional card count override for this clump. */
  cards?: number;
}

export type FoliageCardStyle = 'cascading' | 'domed';

export interface FoliageLayerSpec {
  /** Path to pixel-art leaf-spray atlas PNG (relative to model file). */
  atlas: string;
  /** Atlas cell layout [cols, rows], default [2, 2]. */
  grid?: [number, number];
  /** Card layout: flat-topped cascading horizontal sprays (default) or domed canopy shell. */
  style?: FoliageCardStyle;
  /** Explicit foliage anchor clumps. */
  clumps?: FoliageClumpSpec[];
  /** Legend marks whose connected components become clumps and are stripped from the wood mesh. */
  anchor_marks?: string[];
  /** Leaf-spray card size [width, height] in metres (default [0.44, 0.34]). */
  card_size?: [number, number];
  /** Cards generated per clump (default 14). */
  cards_per_clump?: number;
  /** Vertical canopy AO gradient [bottom, top] (default [0.58, 1.0]). */
  ao_gradient?: [number, number];
  /** Alpha cutoff for alphaMode "MASK" (default 0.5). */
  alpha_cutoff?: number;
  /** UV inset in pixels inside each atlas cell to prevent cell-edge bleed (default 1). */
  cell_inset_px?: number;
  /** Deterministic placement seed (default 1). */
  seed?: number;
  /** Optional tint hex color (default "#ffffff"). */
  tint?: string;
  /** Flood-fill transparent texels with nearest opaque RGB while preserving strict binary alpha (default true). */
  dilate_rgb?: boolean;
}

export interface GroundSkirtSpec {
  /** Set false to disable even if present (default true). */
  enabled?: boolean;
  /** Outer radius in metres (default 0.85). */
  radius?: number;
  /** Inner trunk collar radius in metres (default 0.12). */
  inner_radius?: number;
  /** Radial polygon segments (default 16). */
  segments?: number;
  /** Organic perimeter wobble share [0..0.45] (default 0.24). */
  wobble?: number;
  /** Lift above y=0 in metres to prevent z-fighting (default 0.008). */
  lift?: number;
  /** Optional custom RGBA PNG path; when omitted, synthesizes a crisp radial root-shadow + wildflower skirt. */
  texture?: string;
  /** Root shadow hex color for synthesized skirt texture (default "#1b2416"). */
  shadow_color?: string;
  /** Wildflower accent hex colors painted as crisp 2x2 pixel tufts around the outer skirt. */
  wildflower_colors?: string[];
  /** Number of wildflower tuft clusters (default 7 when wildflower_colors is set). */
  tufts?: number;
  /** Deterministic seed (default 1). */
  seed?: number;
}

export interface ResolvedClump {
  /** World-space centre [x=east, y=up, z=south] in metres. */
  center: [number, number, number];
  /** Ellipsoid radii [rx, ry, rz] in metres. */
  radius: [number, number, number];
  cards?: number;
}

export interface PrimitiveMesh {
  positions: Float32Array;
  normals: Float32Array;
  uvs: Float32Array;
  colors: Float32Array;
  indices: Uint32Array;
  cardCount?: number;
}

/** Deterministic Mulberry32 PRNG. */
function mulberry32(seed: number): () => number {
  let a = (seed >>> 0) || 1;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Prunes disconnected floating voxels using 6-connected component flood-fill.
 * Keeps every component touching the lowest grounded layer (y === 0) or containing a `held` mark;
 * if no voxel touches y === 0 and none is `held`, keeps the single largest connected component.
 */
export function pruneFloatingVoxels(body: ModelBody): { body: ModelBody; pruned: number } {
  const { grid, marks } = body;
  const [sx, sy, sz] = grid.size;
  const total = sx * sy * sz;
  const idx = (x: number, y: number, z: number) => x + sx * (y + sy * z);
  const visited = new Uint8Array(total);
  const compId = new Int32Array(total).fill(-1);
  const heldSlots = new Set<number>();
  marks.forEach((m, i) => {
    if (m.held) heldSlots.add(i + 1);
  });

  interface Component {
    id: number;
    size: number;
    grounded: boolean;
  }
  const components: Component[] = [];
  const queue = new Int32Array(total);
  const dirs = [
    [1, 0, 0],
    [-1, 0, 0],
    [0, 1, 0],
    [0, -1, 0],
    [0, 0, 1],
    [0, 0, -1],
  ];

  for (let z = 0; z < sz; z += 1) {
    for (let y = 0; y < sy; y += 1) {
      for (let x = 0; x < sx; x += 1) {
        const start = idx(x, y, z);
        if (!grid.cells[start] || visited[start]) continue;
        const cid = components.length;
        let head = 0;
        let tail = 0;
        queue[tail++] = start;
        visited[start] = 1;
        compId[start] = cid;
        let grounded = false;
        while (head < tail) {
          const cur = queue[head++];
          const cx = cur % sx;
          const cy = Math.floor(cur / sx) % sy;
          const cz = Math.floor(cur / (sx * sy));
          const slot = grid.cells[cur];
          if (cy === 0 || heldSlots.has(slot)) grounded = true;
          for (const [dx, dy, dz] of dirs) {
            const nx = cx + dx;
            const ny = cy + dy;
            const nz = cz + dz;
            if (nx < 0 || nx >= sx || ny < 0 || ny >= sy || nz < 0 || nz >= sz) continue;
            const ni = idx(nx, ny, nz);
            if (grid.cells[ni] && !visited[ni]) {
              visited[ni] = 1;
              compId[ni] = cid;
              queue[tail++] = ni;
            }
          }
        }
        components.push({ id: cid, size: tail, grounded });
      }
    }
  }

  if (components.length <= 1) return { body, pruned: 0 };

  const anyGrounded = components.some((c) => c.grounded);
  const keep = new Set<number>();
  if (anyGrounded) {
    for (const c of components) if (c.grounded) keep.add(c.id);
  } else {
    let best = components[0];
    for (const c of components) if (c.size > best.size) best = c;
    keep.add(best.id);
  }

  const nextCells = grid.cells.slice();
  let pruned = 0;
  for (let i = 0; i < total; i += 1) {
    if (nextCells[i] && !keep.has(compId[i])) {
      nextCells[i] = 0;
      pruned += 1;
    }
  }
  if (pruned === 0) return { body, pruned: 0 };
  return {
    body: { ...body, grid: new VoxelGrid(grid.size, nextCells) },
    pruned,
  };
}

/**
 * Extracts foliage anchor clumps from connected components of voxels matching `anchorMarks`,
 * removing those anchor voxels from the wood skeleton grid.
 */
export function extractAnchorClumps(body: ModelBody, anchorMarks: readonly string[]): { body: ModelBody; clumps: ResolvedClump[] } {
  if (!anchorMarks.length) return { body, clumps: [] };
  const targetSlots = new Set<number>();
  body.marks.forEach((m, i) => {
    if (anchorMarks.includes(m.mark) || anchorMarks.includes(m.surface)) targetSlots.add(i + 1);
  });
  if (!targetSlots.size) return { body, clumps: [] };

  const { grid, corner, cube } = body;
  const [sx, sy, sz] = grid.size;
  const total = sx * sy * sz;
  const idx = (x: number, y: number, z: number) => x + sx * (y + sy * z);
  const visited = new Uint8Array(total);
  const nextCells = grid.cells.slice();
  const clumps: ResolvedClump[] = [];
  const queue = new Int32Array(total);
  const dirs = [
    [1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1],
  ];

  for (let z = 0; z < sz; z += 1) {
    for (let y = 0; y < sy; y += 1) {
      for (let x = 0; x < sx; x += 1) {
        const start = idx(x, y, z);
        if (!targetSlots.has(grid.cells[start]) || visited[start]) continue;
        let head = 0;
        let tail = 0;
        queue[tail++] = start;
        visited[start] = 1;
        let [minX, minY, minZ] = [x, y, z];
        let [maxX, maxY, maxZ] = [x + 1, y + 1, z + 1];
        let [sumX, sumY, sumZ] = [0, 0, 0];
        while (head < tail) {
          const cur = queue[head++];
          const cx = cur % sx;
          const cy = Math.floor(cur / sx) % sy;
          const cz = Math.floor(cur / (sx * sy));
          nextCells[cur] = 0;
          sumX += cx + 0.5;
          sumY += cy + 0.5;
          sumZ += cz + 0.5;
          if (cx < minX) minX = cx;
          if (cy < minY) minY = cy;
          if (cz < minZ) minZ = cz;
          if (cx + 1 > maxX) maxX = cx + 1;
          if (cy + 1 > maxY) maxY = cy + 1;
          if (cz + 1 > maxZ) maxZ = cz + 1;
          for (const [dx, dy, dz] of dirs) {
            const nx = cx + dx;
            const ny = cy + dy;
            const nz = cz + dz;
            if (nx < 0 || nx >= sx || ny < 0 || ny >= sy || nz < 0 || nz >= sz) continue;
            const ni = idx(nx, ny, nz);
            if (targetSlots.has(grid.cells[ni]) && !visited[ni]) {
              visited[ni] = 1;
              queue[tail++] = ni;
            }
          }
        }
        const n = Math.max(1, tail);
        const cxM = (sumX / n + corner[0]) * cube;
        const cyM = (sumY / n + corner[1]) * cube;
        const czM = (sumZ / n + corner[2]) * cube;
        const rx = Math.max(0.32, ((maxX - minX) * cube) * 0.65);
        const ry = Math.max(0.24, ((maxY - minY) * cube) * 0.6);
        const rz = Math.max(0.32, ((maxZ - minZ) * cube) * 0.65);
        clumps.push({ center: [cxM, cyM, czM], radius: [rx, ry, rz] });
      }
    }
  }
  return { body: { ...body, grid: new VoxelGrid(grid.size, nextCells) }, clumps };
}

/** Resolves explicit clump specs to world-space centres and radii, or derives crown clumps from upper wood boughs. */
export function resolveFoliageClumps(body: ModelBody, spec: FoliageLayerSpec, extracted: readonly ResolvedClump[] = []): ResolvedClump[] {
  const out: ResolvedClump[] = [...extracted];
  for (const clump of spec.clumps ?? []) {
    let center: [number, number, number];
    if (clump.at_metres) {
      center = [clump.at_metres[0], clump.at_metres[1], clump.at_metres[2]];
    } else if (clump.at) {
      // East = [east, south, up] in cubes -> Three.js [east, up, south] in metres
      center = [clump.at[0] * body.cube, clump.at[2] * body.cube, clump.at[1] * body.cube];
    } else {
      continue;
    }
    const radius: [number, number, number] =
      typeof clump.radius === 'number'
        ? [clump.radius, clump.radius * 0.72, clump.radius]
        : clump.radius
          ? [clump.radius[0], clump.radius[1], clump.radius[2]]
          : [0.55, 0.38, 0.55];
    out.push({ center, radius, cards: clump.cards });
  }
  if (out.length > 0) return out;
  return autoCrownClumps(body);
}

/** Synthesizes canopy anchor clumps around the upper crown of a voxel wood skeleton when none are declared explicitly. */
export function autoCrownClumps(body: ModelBody): ResolvedClump[] {
  const b = boundsOf(body.grid);
  if (!b) return [];
  const { grid, corner, cube } = body;
  const [sx, sy, sz] = grid.size;
  const minY = b.from[1];
  const maxY = b.to[1];
  const crownFloor = minY + Math.floor((maxY - minY) * 0.62);
  let sumX = 0;
  let sumY = 0;
  let sumZ = 0;
  let count = 0;
  let [cMinX, cMaxX, cMinZ, cMaxZ] = [Infinity, -Infinity, Infinity, -Infinity];
  for (let z = b.from[2]; z < b.to[2]; z += 1) {
    for (let y = crownFloor; y < b.to[1]; y += 1) {
      for (let x = b.from[0]; x < b.to[0]; x += 1) {
        if (!grid.get(x, y, z)) continue;
        sumX += x + 0.5;
        sumY += y + 0.5;
        sumZ += z + 0.5;
        count += 1;
        if (x < cMinX) cMinX = x;
        if (x + 1 > cMaxX) cMaxX = x + 1;
        if (z < cMinZ) cMinZ = z;
        if (z + 1 > cMaxZ) cMaxZ = z + 1;
      }
    }
  }
  if (!count) return [];
  const cx = (sumX / count + corner[0]) * cube;
  const cy = (sumY / count + corner[1]) * cube;
  const cz = (sumZ / count + corner[2]) * cube;
  const spanX = Math.max(0.45, ((cMaxX - cMinX) * cube) * 0.65);
  const spanZ = Math.max(0.45, ((cMaxZ - cMinZ) * cube) * 0.65);
  const spanY = Math.max(0.32, ((maxY - crownFloor) * cube) * 0.65);
  const clumps: ResolvedClump[] = [{ center: [cx, cy + spanY * 0.25, cz], radius: [spanX, spanY * 0.8, spanZ] }];
  // Add 3 surrounding bough-crown lobes for fuller silhouette if trunk is tall enough (> 0.8m).
  if ((maxY - minY) * cube >= 0.8) {
    for (let i = 0; i < 3; i += 1) {
      const ang = (i * Math.PI * 2) / 3 + 0.4;
      clumps.push({
        center: [cx + Math.cos(ang) * spanX * 0.65, cy - spanY * 0.15, cz + Math.sin(ang) * spanZ * 0.65],
        radius: [spanX * 0.72, spanY * 0.65, spanZ * 0.72],
      });
    }
  }
  return clumps;
}

/**
 * Applies blended outward normals (`normalize(face_n + outward * blend)`) and root-heel / under-canopy
 * COLOR_0 shading to micro-voxel wood vertices.
 */
export function shadeWoodVertices(
  positions: Float32Array,
  normals: Float32Array,
  body: ModelBody,
  wood: WoodExportSpec,
  clumps: readonly ResolvedClump[],
): { normals: Float32Array; colors: Float32Array } {
  const count = positions.length / 3;
  const outNormals = new Float32Array(normals);
  const colors = new Float32Array(count * 4);

  const b = boundsOf(body.grid);
  const cx = b ? ((b.from[0] + b.to[0]) * 0.5 + body.corner[0]) * body.cube : 0;
  const cy = b ? ((b.from[1] + b.to[1]) * 0.5 + body.corner[1]) * body.cube : 0;
  const cz = b ? ((b.from[2] + b.to[2]) * 0.5 + body.corner[2]) * body.cube : 0;
  const baseY = b ? (b.from[1] + body.corner[1]) * body.cube : 0;

  const blend = wood.outward_normal_blend ?? 0;
  const rootAO = Math.max(0.1, Math.min(1, wood.root_heel_ao ?? 0.68));
  const rootHeight = Math.max(0.05, wood.root_heel_height ?? 0.35);
  const canopyAO = Math.max(0.1, Math.min(1, wood.under_canopy_ao ?? 0.62));

  for (let i = 0; i < count; i += 1) {
    const vx = positions[i * 3];
    const vy = positions[i * 3 + 1];
    const vz = positions[i * 3 + 2];

    if (blend > 0) {
      const ox = vx - cx;
      const oy = Math.max(0, (vy - cy) * 0.25);
      const oz = vz - cz;
      const olen = Math.hypot(ox, oy, oz);
      if (olen > 1e-5) {
        const bx = normals[i * 3] + (ox / olen) * blend;
        const by = normals[i * 3 + 1] + (oy / olen) * blend;
        const bz = normals[i * 3 + 2] + (oz / olen) * blend;
        const blen = Math.hypot(bx, by, bz) || 1;
        outNormals[i * 3] = bx / blen;
        outNormals[i * 3 + 1] = by / blen;
        outNormals[i * 3 + 2] = bz / blen;
      }
    }

    // Root-heel shading near the base (y = baseY..baseY + rootHeight).
    const hT = Math.max(0, Math.min(1, (vy - baseY) / rootHeight));
    const smoothH = hT * hT * (3 - 2 * hT);
    const rootFactor = rootAO + (1 - rootAO) * smoothH;

    // Under-canopy shading beneath foliage anchor clumps.
    let canopyFactor = 1;
    for (const clump of clumps) {
      const dx = (vx - clump.center[0]) / Math.max(clump.radius[0] * 1.35, 0.1);
      const dz = (vz - clump.center[2]) / Math.max(clump.radius[2] * 1.35, 0.1);
      const horizDist = Math.hypot(dx, dz);
      if (horizDist >= 1) continue;
      const dy = clump.center[1] - vy; // positive when vertex is below clump center
      if (dy < -clump.radius[1] * 0.35) continue;
      const horizWeight = 1 - horizDist * horizDist;
      const vertWeight = dy <= 0 ? 1 - (-dy) / (clump.radius[1] * 0.35 + 1e-5) : Math.max(0, 1 - dy / (clump.radius[1] * 3.2 + 0.6));
      const shade = 1 - (1 - canopyAO) * horizWeight * vertWeight;
      if (shade < canopyFactor) canopyFactor = shade;
    }

    const ao = rootFactor * canopyFactor;
    colors[i * 4] = ao;
    colors[i * 4 + 1] = ao;
    colors[i * 4 + 2] = ao;
    colors[i * 4 + 3] = 1;
  }

  return { normals: outNormals, colors };
}

/**
 * Generates domed or flat-topped cascading horizontal pixel-art leaf-spray cards with spherical canopy
 * normals and vertical canopy AO gradient COLOR_0.
 */
export function buildFoliageCards(
  clumps: readonly ResolvedClump[],
  spec: FoliageLayerSpec,
  atlasWidth: number,
  atlasHeight: number,
): PrimitiveMesh {
  const style: FoliageCardStyle = spec.style ?? 'cascading';
  const [cols, rows] = spec.grid ?? [2, 2];
  const [cardW, cardH] = spec.card_size ?? [0.44, 0.34];
  const defaultCards = Math.max(1, spec.cards_per_clump ?? 14);
  const [aoBottom, aoTop] = spec.ao_gradient ?? [0.58, 1.0];
  const insetPx = Math.max(0, spec.cell_inset_px ?? 1);
  const tint = linearHex(spec.tint, '#ffffff');
  const rng = mulberry32(spec.seed ?? 1);

  interface CardPlacement {
    cx: number;
    cy: number;
    cz: number;
    right: [number, number, number];
    up: [number, number, number];
    w: number;
    h: number;
    col: number;
    row: number;
    flipU: boolean;
    clumpCenter: [number, number, number];
  }

  const placements: CardPlacement[] = [];
  for (const clump of clumps) {
    const count = Math.max(1, clump.cards ?? defaultCards);
    const [rx, ry, rz] = clump.radius;
    const [ccx, ccy, ccz] = clump.center;

    if (style === 'domed') {
      // Fibonacci dome over upper hemisphere + slight lower skirt, cards tangential to dome surface.
      const goldenAngle = Math.PI * (3 - Math.sqrt(5));
      for (let i = 0; i < count; i += 1) {
        const t = (i + 0.5) / count;
        const yDir = 1 - t * 1.32; // +1 at crown top down to -0.32 under-skirt
        const rRing = Math.sqrt(Math.max(0, 1 - yDir * yDir));
        const theta = goldenAngle * i + (rng() - 0.5) * 0.45;
        const dx = Math.cos(theta) * rRing;
        const dz = Math.sin(theta) * rRing;
        const shell = 0.72 + rng() * 0.32;
        const px = ccx + dx * rx * shell;
        const py = ccy + yDir * ry * shell;
        const pz = ccz + dz * rz * shell;

        // Outward tangent frame
        const nLen = Math.hypot(dx, yDir, dz) || 1;
        const nx = dx / nLen;
        const ny = yDir / nLen;
        const nz = dz / nLen;
        // Pick stable reference up vector
        let rxv = -nz;
        let ryv = 0;
        let rzv = nx;
        const rLen = Math.hypot(rxv, ryv, rzv);
        if (rLen < 1e-4) {
          rxv = 1;
          ryv = 0;
          rzv = 0;
        } else {
          rxv /= rLen;
          rzv /= rLen;
        }
        // up = cross(normal, right)
        const uxv = ny * rzv - nz * ryv;
        const uyv = nz * rxv - nx * rzv;
        const uzv = nx * ryv - ny * rxv;
        const scale = 0.85 + rng() * 0.32;
        placements.push({
          cx: px, cy: py, cz: pz,
          right: [rxv, ryv, rzv],
          up: [uxv, uyv, uzv],
          w: cardW * scale,
          h: cardH * scale,
          col: Math.floor(rng() * cols),
          row: Math.floor(rng() * rows),
          flipU: rng() < 0.5,
          clumpCenter: clump.center,
        });
      }
    } else {
      // Flat-topped cascading horizontal pixel-art leaf-spray cards:
      // Tier 0 (top crown cap): near-horizontal overlapping leaf mats (pitch 10°-22°)
      // Tier 1 (mid canopy): outward-draping horizontal sprays (pitch 24°-38°)
      // Tier 2 (lower cascade skirt): drooping rim sprays (pitch 38°-52°)
      const crownCount = Math.max(1, Math.round(count * 0.34));
      const midCount = Math.max(1, Math.round(count * 0.42));
      const skirtCount = Math.max(0, count - crownCount - midCount);
      const tiers = [
        { n: crownCount, yMin: 0.48, yMax: 0.82, rMin: 0.12, rMax: 0.72, pitchMin: 0.16, pitchMax: 0.38 },
        { n: midCount, yMin: -0.08, yMax: 0.45, rMin: 0.55, rMax: 0.98, pitchMin: 0.42, pitchMax: 0.68 },
        { n: skirtCount, yMin: -0.62, yMax: -0.1, rMin: 0.48, rMax: 0.92, pitchMin: 0.65, pitchMax: 0.92 },
      ];
      for (const tier of tiers) {
        const phase = rng() * Math.PI * 2;
        for (let i = 0; i < tier.n; i += 1) {
          const theta = phase + (i * Math.PI * 2) / Math.max(1, tier.n) + (rng() - 0.5) * 0.42;
          const rShare = tier.rMin + rng() * (tier.rMax - tier.rMin);
          const yShare = tier.yMin + rng() * (tier.yMax - tier.yMin);
          const px = ccx + Math.cos(theta) * rx * rShare;
          const py = ccy + yShare * ry;
          const pz = ccz + Math.sin(theta) * rz * rShare;

          // Horizontal tangent right vector around the clump perimeter, oriented so cross(right, up)
          // points upward (+cos(pitch) Y) and outward (+sin(pitch) radial) on the sun-facing top face.
          const right: [number, number, number] = [Math.sin(theta), 0, -Math.cos(theta)];
          // Outward radial vector in XZ
          const outX = Math.cos(theta);
          const outZ = Math.sin(theta);
          // Pitch angle from horizontal (0 = flat horizontal leaf spray, pi/2 = vertical hanging card)
          const pitch = tier.pitchMin + rng() * (tier.pitchMax - tier.pitchMin);
          const up: [number, number, number] = [
            -outX * Math.cos(pitch),
            Math.sin(pitch),
            -outZ * Math.cos(pitch),
          ];
          const scale = 0.88 + rng() * 0.28;
          placements.push({
            cx: px, cy: py, cz: pz,
            right,
            up,
            w: cardW * scale,
            h: cardH * scale,
            col: Math.floor(rng() * cols),
            row: Math.floor(rng() * rows),
            flipU: rng() < 0.5,
            clumpCenter: clump.center,
          });
        }
      }
    }
  }

  const cardCount = placements.length;
  const positions = new Float32Array(cardCount * 4 * 3);
  const normals = new Float32Array(cardCount * 4 * 3);
  const uvs = new Float32Array(cardCount * 4 * 2);
  const colors = new Float32Array(cardCount * 4 * 4);
  const indices = new Uint32Array(cardCount * 6);

  // Compute global canopy centre & Y span for smooth spherical canopy normals and vertical AO gradient.
  let minY = Infinity;
  let maxY = -Infinity;
  let sumX = 0;
  let sumY = 0;
  let sumZ = 0;
  const corners: [number, number][] = [
    [-0.5, -0.5],
    [0.5, -0.5],
    [0.5, 0.5],
    [-0.5, 0.5],
  ];

  const cellW = atlasWidth / cols;
  const cellH = atlasHeight / rows;
  const insetU = Math.min(insetPx / Math.max(1, atlasWidth), (0.25 / cols));
  const insetV = Math.min(insetPx / Math.max(1, atlasHeight), (0.25 / rows));

  placements.forEach((p, ci) => {
    const u0 = (p.col * cellW) / atlasWidth + insetU;
    const u1 = ((p.col + 1) * cellW) / atlasWidth - insetU;
    const v0 = (p.row * cellH) / atlasHeight + insetV;
    const v1 = ((p.row + 1) * cellH) / atlasHeight - insetV;
    const uvCorners: [number, number][] = p.flipU
      ? [[u1, v1], [u0, v1], [u0, v0], [u1, v0]]
      : [[u0, v1], [u1, v1], [u1, v0], [u0, v0]];

    for (let k = 0; k < 4; k += 1) {
      const [su, sv] = corners[k];
      const vx = p.cx + p.right[0] * (su * p.w) + p.up[0] * (sv * p.h);
      const vy = p.cy + p.right[1] * (su * p.w) + p.up[1] * (sv * p.h);
      const vz = p.cz + p.right[2] * (su * p.w) + p.up[2] * (sv * p.h);
      const vi = ci * 4 + k;
      positions[vi * 3] = vx;
      positions[vi * 3 + 1] = vy;
      positions[vi * 3 + 2] = vz;
      uvs[vi * 2] = uvCorners[k][0];
      uvs[vi * 2 + 1] = uvCorners[k][1];
      sumX += vx;
      sumY += vy;
      sumZ += vz;
      if (vy < minY) minY = vy;
      if (vy > maxY) maxY = vy;
    }
    const base = ci * 4;
    indices[ci * 6] = base;
    indices[ci * 6 + 1] = base + 1;
    indices[ci * 6 + 2] = base + 2;
    indices[ci * 6 + 3] = base;
    indices[ci * 6 + 4] = base + 2;
    indices[ci * 6 + 5] = base + 3;
  });

  const vertCount = cardCount * 4;
  const canopyX = vertCount ? sumX / vertCount : 0;
  const canopyY = vertCount ? sumY / vertCount - (maxY - minY) * 0.15 : 0;
  const canopyZ = vertCount ? sumZ / vertCount : 0;
  const ySpan = Math.max(maxY - minY, 1e-4);

  for (let vi = 0; vi < vertCount; vi += 1) {
    const vx = positions[vi * 3];
    const vy = positions[vi * 3 + 1];
    const vz = positions[vi * 3 + 2];
    // Spherical canopy normal pointing smoothly outward from crown core.
    const nx = vx - canopyX;
    const ny = vy - canopyY + 0.12;
    const nz = vz - canopyZ;
    const len = Math.hypot(nx, ny, nz) || 1;
    normals[vi * 3] = nx / len;
    normals[vi * 3 + 1] = ny / len;
    normals[vi * 3 + 2] = nz / len;

    // Vertical canopy AO gradient from bottom shade to sunlit top crown.
    const t = Math.max(0, Math.min(1, (vy - minY) / ySpan));
    const ao = aoBottom + (aoTop - aoBottom) * t;
    colors[vi * 4] = ao * tint[0];
    colors[vi * 4 + 1] = ao * tint[1];
    colors[vi * 4 + 2] = ao * tint[2];
    colors[vi * 4 + 3] = 1;
  }

  return { positions, normals, uvs, colors, indices, cardCount };
}

/**
 * Enforces strict binary alpha (A >= threshold -> 255, else 0) and flood-fills transparent texels
 * with nearest opaque RGB so alpha-cutout textures never suffer white/black halo bleeding.
 */
export function dilatePictureRgb(src: PixelPicture, threshold = 128): PixelPicture {
  const { width, height, data } = src;
  const out = new Uint8Array(width * height * 4);
  if (width === 0 || height === 0) return { width, height, data: out };

  const filled = new Uint8Array(width * height);
  const seen = new Uint8Array(width * height);
  let frontier: number[] = [];

  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const idx = y * width + x;
      const p = idx * 4;
      const a = data[p + 3];
      out[p] = data[p];
      out[p + 1] = data[p + 1];
      out[p + 2] = data[p + 2];
      if (a >= threshold) {
        out[p + 3] = 255;
        filled[idx] = 1;
        seen[idx] = 1;
        frontier.push(idx);
      } else {
        out[p + 3] = 0;
      }
    }
  }
  if (!frontier.length) return { width, height, data: out };

  while (frontier.length > 0) {
    const next: number[] = [];
    for (const cur of frontier) {
      const x = cur % width;
      const y = (cur - x) / width;
      for (let dy = -1; dy <= 1; dy += 1) {
        for (let dx = -1; dx <= 1; dx += 1) {
          if (dx === 0 && dy === 0) continue;
          const nx = x + dx;
          const ny = y + dy;
          if (nx < 0 || nx >= width || ny < 0 || ny >= height) continue;
          const ni = ny * width + nx;
          if (!seen[ni]) {
            seen[ni] = 1;
            next.push(ni);
          }
        }
      }
    }
    if (!next.length) break;
    const samples: [number, number, number, number][] = [];
    for (const ni of next) {
      const x = ni % width;
      const y = (ni - x) / width;
      let [sr, sg, sb, sw] = [0, 0, 0, 0];
      for (let dy = -1; dy <= 1; dy += 1) {
        for (let dx = -1; dx <= 1; dx += 1) {
          if (dx === 0 && dy === 0) continue;
          const nx = x + dx;
          const ny = y + dy;
          if (nx < 0 || nx >= width || ny < 0 || ny >= height) continue;
          const nidx = ny * width + nx;
          if (!filled[nidx]) continue;
          const w = dx !== 0 && dy !== 0 ? 0.70710678 : 1;
          sr += out[nidx * 4] * w;
          sg += out[nidx * 4 + 1] * w;
          sb += out[nidx * 4 + 2] * w;
          sw += w;
        }
      }
      if (sw > 0) samples.push([ni, Math.round(sr / sw), Math.round(sg / sw), Math.round(sb / sw)]);
    }
    for (const [ni, r, g, b] of samples) {
      filled[ni] = 1;
      out[ni * 4] = r;
      out[ni * 4 + 1] = g;
      out[ni * 4 + 2] = b;
      out[ni * 4 + 3] = 0;
    }
    frontier = next;
  }

  return { width, height, data: out };
}

const BAYER4 = [
  0, 8, 2, 10,
  12, 4, 14, 6,
  3, 11, 1, 9,
  15, 7, 13, 5,
];

function parseHexBytes(hex: string | undefined, fallback: [number, number, number]): [number, number, number] {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex ?? '');
  if (!m) return fallback;
  const v = parseInt(m[1], 16);
  return [(v >> 16) & 255, (v >> 8) & 255, v & 255];
}

/**
 * Builds an organic radial root-shadow + optional wildflower-tuft ground skirt mesh (Primitive 2)
 * and synthesizes a crisp 64×64 Bayer-dithered pixel-art RGBA texture when no custom texture is supplied.
 */
export function buildGroundSkirt(
  spec: GroundSkirtSpec,
  customTexture?: PixelPicture,
): { mesh: PrimitiveMesh; texture: PixelPicture } {
  const radius = Math.max(0.15, spec.radius ?? 0.85);
  const inner = Math.max(0.02, Math.min(radius * 0.6, spec.inner_radius ?? 0.12));
  const segments = Math.max(8, Math.round(spec.segments ?? 16));
  const wobble = Math.max(0, Math.min(0.45, spec.wobble ?? 0.24));
  const lift = spec.lift ?? 0.008;
  const rng = mulberry32((spec.seed ?? 1) + 7919);

  // Two concentric rings + center vertex for clean UV mapping without square borders.
  const vertCount = 1 + segments * 2;
  const positions = new Float32Array(vertCount * 3);
  const normals = new Float32Array(vertCount * 3);
  const uvs = new Float32Array(vertCount * 2);
  const colors = new Float32Array(vertCount * 4);
  const indices = new Uint32Array(segments * 9); // inner fan (3) + outer quad ring (6)

  // Center vertex 0
  positions[0] = 0;
  positions[1] = lift;
  positions[2] = 0;
  normals[1] = 1;
  uvs[0] = 0.5;
  uvs[1] = 0.5;
  colors[0] = 1;
  colors[1] = 1;
  colors[2] = 1;
  colors[3] = 1;

  const phase1 = rng() * Math.PI * 2;
  const phase2 = rng() * Math.PI * 2;
  for (let i = 0; i < segments; i += 1) {
    const theta = (i * Math.PI * 2) / segments;
    const organic = 1 + wobble * (0.65 * Math.sin(3 * theta + phase1) + 0.35 * Math.cos(5 * theta + phase2));
    const rOut = radius * organic;
    const cos = Math.cos(theta);
    const sin = Math.sin(theta);

    // Inner ring vertex: 1 + i
    const viIn = 1 + i;
    positions[viIn * 3] = cos * inner;
    positions[viIn * 3 + 1] = lift;
    positions[viIn * 3 + 2] = sin * inner;
    normals[viIn * 3 + 1] = 1;
    uvs[viIn * 2] = 0.5 + (cos * (inner / (radius * (1 + wobble)))) * 0.48;
    uvs[viIn * 2 + 1] = 0.5 + (sin * (inner / (radius * (1 + wobble)))) * 0.48;
    colors[viIn * 4] = 1;
    colors[viIn * 4 + 1] = 1;
    colors[viIn * 4 + 2] = 1;
    colors[viIn * 4 + 3] = 1;

    // Outer ring vertex: 1 + segments + i
    const viOut = 1 + segments + i;
    positions[viOut * 3] = cos * rOut;
    positions[viOut * 3 + 1] = lift;
    positions[viOut * 3 + 2] = sin * rOut;
    normals[viOut * 3 + 1] = 1;
    uvs[viOut * 2] = 0.5 + (cos * (rOut / (radius * (1 + wobble)))) * 0.48;
    uvs[viOut * 2 + 1] = 0.5 + (sin * (rOut / (radius * (1 + wobble)))) * 0.48;
    colors[viOut * 4] = 1;
    colors[viOut * 4 + 1] = 1;
    colors[viOut * 4 + 2] = 1;
    colors[viOut * 4 + 3] = 1;

    const next = (i + 1) % segments;
    const o = i * 9;
    // Inner fan triangle (CCW seen from +Y)
    indices[o] = 0;
    indices[o + 1] = 1 + next;
    indices[o + 2] = 1 + i;
    // Outer ring quad (2 triangles, CCW from +Y)
    indices[o + 3] = 1 + i;
    indices[o + 4] = 1 + next;
    indices[o + 5] = 1 + segments + next;
    indices[o + 6] = 1 + i;
    indices[o + 7] = 1 + segments + next;
    indices[o + 8] = 1 + segments + i;
  }

  let texture: PixelPicture;
  if (customTexture) {
    texture = dilatePictureRgb(customTexture, 128);
  } else {
    const size = 64;
    const rgba = new Uint8Array(size * size * 4);
    const shadow = parseHexBytes(spec.shadow_color, [27, 36, 22]);
    const moss: [number, number, number] = [
      Math.min(255, shadow[0] + 18),
      Math.min(255, shadow[1] + 28),
      Math.min(255, shadow[2] + 10),
    ];
    for (let y = 0; y < size; y += 1) {
      for (let x = 0; x < size; x += 1) {
        const dx = (x + 0.5) / size - 0.5;
        const dy = (y + 0.5) / size - 0.5;
        const r = Math.hypot(dx, dy) / 0.46;
        const ang = Math.atan2(dy, dx);
        const edgeNoise = 0.14 * Math.sin(3 * ang + phase1) + 0.08 * Math.cos(7 * ang + phase2);
        const density = Math.max(0, Math.min(1, 1.12 - (r + edgeNoise)));
        // 2x2 cluster Bayer dither so skirt silhouette stays crisp at pixel-art scale!
        const bx = (x >> 1) & 3;
        const by = (y >> 1) & 3;
        const thresh = (BAYER4[by * 4 + bx] + 0.5) / 16;
        const p = (y * size + x) * 4;
        if (density > thresh && r < 0.96) {
          const isMoss = r > 0.48 && ((x >> 1) + (y >> 1)) % 3 === 0;
          const col = isMoss ? moss : shadow;
          rgba[p] = col[0];
          rgba[p + 1] = col[1];
          rgba[p + 2] = col[2];
          rgba[p + 3] = 255;
        }
      }
    }
    // Paint optional crisp 2x2 wildflower tufts around the organic root collar perimeter.
    const flowerHexes = spec.wildflower_colors ?? [];
    const tufts = spec.tufts ?? (flowerHexes.length ? 7 : 0);
    if (flowerHexes.length && tufts > 0) {
      const flowers = flowerHexes.map((hex) => parseHexBytes(hex, [232, 208, 84]));
      const stemCol: [number, number, number] = [44, 86, 36];
      for (let t = 0; t < tufts; t += 1) {
        const ang = (t * Math.PI * 2) / tufts + (rng() - 0.5) * 0.5;
        const dist = 0.24 + rng() * 0.17;
        const fx = Math.floor((0.5 + Math.cos(ang) * dist) * size) & ~1;
        const fy = Math.floor((0.5 + Math.sin(ang) * dist) * size) & ~1;
        const col = flowers[t % flowers.length];
        const stamp = (px: number, py: number, c: [number, number, number]) => {
          for (let oy = 0; oy < 2; oy += 1) {
            for (let ox = 0; ox < 2; ox += 1) {
              const tx = px + ox;
              const ty = py + oy;
              if (tx < 2 || tx >= size - 2 || ty < 2 || ty >= size - 2) continue;
              const idx = (ty * size + tx) * 4;
              rgba[idx] = c[0];
              rgba[idx + 1] = c[1];
              rgba[idx + 2] = c[2];
              rgba[idx + 3] = 255;
            }
          }
        };
        stamp(fx, fy, col);
        stamp(fx + 2, fy + 2, stemCol);
      }
    }
    texture = dilatePictureRgb({ width: size, height: size, data: rgba }, 128);
  }

  return {
    mesh: { positions, normals, uvs, colors, indices },
    texture,
  };
}
