import { BufferGeometry, Float32BufferAttribute } from 'three';

const TAU = Math.PI * 2;

export interface LoftStation {
  y: number;
  halfWidth: number;
  frontDepth: number;
  backDepth?: number;
  centerX?: number;
  centerZ?: number;
  /** 2 = ellipse; >2 squares off the section; <2 pinches to a diamond. */
  exponent?: number;
  /** Optional RGB [0..1] tint for this station. */
  color?: [number, number, number];
  /** Optional custom radial/planar displacement per angle. */
  displace?: (angle: number, station: LoftStation, index: number) => { x: number; y?: number; z: number };
}

export interface SectionLoftOptions {
  sides?: number;
  capTop?: boolean;
  capBottom?: boolean;
  /** Number of chord-weighted Laplacian fairing passes across interior rings (0 = raw). */
  fairPasses?: number;
}

/** Superellipse point at `angle` (0 = +Z front, PI/2 = +X right). */
export function superellipse(
  angle: number,
  halfWidth: number,
  frontDepth: number,
  backDepth = frontDepth,
  exponent = 2,
): { x: number; z: number } {
  const s = Math.sin(angle);
  const c = Math.cos(angle);
  const p = 2 / Math.max(0.4, exponent);
  const depth = c >= 0 ? frontDepth : backDepth;
  return {
    x: Math.sign(s) * Math.pow(Math.abs(s), p) * halfWidth,
    z: Math.sign(c) * Math.pow(Math.abs(c), p) * depth,
  };
}

/**
 * Chord-weighted Laplacian fairing across a regular `(rows x sides)` vertex grid
 * stored inside a flat position array. Preserves pinned top/bottom end rims by default.
 */
export function fairRingPositions(
  positions: number[],
  rows: number,
  sides: number,
  passes: number,
  relaxEnds = false,
): void {
  if (passes <= 0 || rows < 3 || sides < 3) return;
  const dist = (src: number[], a: number, b: number) =>
    Math.hypot(src[a] - src[b], src[a + 1] - src[b + 1], src[a + 2] - src[b + 2]);

  for (let pass = 0; pass < passes; pass++) {
    const src = positions.slice(0, rows * sides * 3);
    for (let r = 0; r < rows; r++) {
      const boundary = r === 0 || r === rows - 1;
      if (boundary && !relaxEnds) continue;
      for (let i = 0; i < sides; i++) {
        const p = (r * sides + i) * 3;
        const left = (r * sides + ((i + sides - 1) % sides)) * 3;
        const right = (r * sides + ((i + 1) % sides)) * 3;
        const down = Math.max(0, p - sides * 3);
        const up = Math.min(src.length - 3, p + sides * 3);
        const a = dist(src, left, p);
        const b = dist(src, right, p);
        const u = a / (a + b || 1);
        const c = boundary ? 0 : dist(src, down, p);
        const d = boundary ? 0 : dist(src, up, p);
        const v = c / (c + d || 1);
        for (let k = 0; k < 3; k++) {
          const across = src[left + k] * (1 - u) + src[right + k] * u - src[p + k];
          const along = boundary ? 0 : src[down + k] * (1 - v) + src[up + k] * v - src[p + k];
          positions[p + k] = src[p + k] + 0.32 * (across + along);
        }
      }
    }
  }
}

/** Build a closed or open vertical superellipse section-loft BufferGeometry (for props, armor parts, creatures). */
export function buildSectionLoft(stations: LoftStation[], options: SectionLoftOptions = {}): BufferGeometry {
  if (stations.length < 2) {
    throw new Error('buildSectionLoft requires at least 2 stations');
  }
  const sides = Math.max(3, Math.round(options.sides ?? 20));
  const positions: number[] = [];
  const uvs: number[] = [];
  const colors: number[] = [];
  const indices: number[] = [];
  const grid: number[][] = [];

  for (let r = 0; r < stations.length; r++) {
    const st = stations[r];
    const row: number[] = [];
    const col = st.color ?? [1, 1, 1];
    for (let i = 0; i < sides; i++) {
      const angle = (i / sides) * TAU;
      const base = superellipse(angle, st.halfWidth, st.frontDepth, st.backDepth ?? st.frontDepth, st.exponent ?? 2);
      const disp = st.displace?.(angle, st, r) ?? { x: 0, y: 0, z: 0 };
      const idx = positions.length / 3;
      positions.push((st.centerX ?? 0) + base.x + disp.x, st.y + (disp.y ?? 0), (st.centerZ ?? 0) + base.z + disp.z);
      uvs.push(i / sides, r / (stations.length - 1));
      colors.push(col[0], col[1], col[2]);
      row.push(idx);
    }
    grid.push(row);
  }

  if (options.fairPasses && options.fairPasses > 0) {
    fairRingPositions(positions, stations.length, sides, options.fairPasses);
  }

  for (let r = 0; r < stations.length - 1; r++) {
    for (let i = 0; i < sides; i++) {
      const next = (i + 1) % sides;
      indices.push(grid[r][i], grid[r][next], grid[r + 1][next]);
      indices.push(grid[r][i], grid[r + 1][next], grid[r + 1][i]);
    }
  }

  const addCap = (ringIndex: number, top: boolean) => {
    const st = stations[ringIndex];
    const col = st.color ?? [1, 1, 1];
    const center = positions.length / 3;
    positions.push(st.centerX ?? 0, st.y, st.centerZ ?? 0);
    uvs.push(0.5, top ? 1 : 0);
    colors.push(col[0], col[1], col[2]);
    for (let i = 0; i < sides; i++) {
      const next = (i + 1) % sides;
      if (top) indices.push(center, grid[ringIndex][i], grid[ringIndex][next]);
      else indices.push(center, grid[ringIndex][next], grid[ringIndex][i]);
    }
  };

  if (options.capBottom !== false) addCap(0, false);
  if (options.capTop !== false) addCap(stations.length - 1, true);

  const geo = new BufferGeometry();
  geo.setAttribute('position', new Float32BufferAttribute(positions, 3));
  geo.setAttribute('uv', new Float32BufferAttribute(uvs, 2));
  geo.setAttribute('color', new Float32BufferAttribute(colors, 3));
  geo.setIndex(indices);
  geo.computeVertexNormals();
  return geo;
}
