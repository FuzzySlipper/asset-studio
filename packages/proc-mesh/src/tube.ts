import { BufferGeometry, CatmullRomCurve3, Float32BufferAttribute, Vector3 } from 'three';

const TAU = Math.PI * 2;

export interface TaperedTubeOptions {
  /** Control points along the spline in metres. */
  points: Array<[number, number, number]>;
  /** Radius per control point (interpolated along curve), or a single constant radius. */
  radii: number | number[];
  tubularSegments?: number;
  radialSegments?: number;
  capStart?: boolean;
  capEnd?: boolean;
  color?: [number, number, number];
}

/**
 * Sweeps a circular or tapered profile along a Catmull-Rom 3D curve using parallel-transport
 * frames (Frenet-twist-free). Useful for horns, tails, branches, handles, cables, and arches.
 */
export function buildTaperedTube(options: TaperedTubeOptions): BufferGeometry {
  if (options.points.length < 2) {
    throw new Error('buildTaperedTube requires at least 2 points');
  }
  const curve = new CatmullRomCurve3(options.points.map(([x, y, z]) => new Vector3(x, y, z)));
  const segs = Math.max(2, Math.round(options.tubularSegments ?? options.points.length * 6));
  const sides = Math.max(3, Math.round(options.radialSegments ?? 12));
  const frames = curve.computeFrenetFrames(segs, false);
  const radiiList = Array.isArray(options.radii) ? options.radii : [options.radii];
  const color = options.color ?? [1, 1, 1];

  const sampleRadius = (t: number): number => {
    if (radiiList.length === 1) return radiiList[0];
    const scaled = t * (radiiList.length - 1);
    const i0 = Math.min(radiiList.length - 1, Math.floor(scaled));
    const i1 = Math.min(radiiList.length - 1, i0 + 1);
    const f = scaled - i0;
    return radiiList[i0] * (1 - f) + radiiList[i1] * f;
  };

  const positions: number[] = [];
  const uvs: number[] = [];
  const colors: number[] = [];
  const indices: number[] = [];
  const rings: number[][] = [];
  const p = new Vector3();
  const n = new Vector3();
  const b = new Vector3();
  const v = new Vector3();

  for (let s = 0; s <= segs; s++) {
    const t = s / segs;
    curve.getPointAt(t, p);
    n.copy(frames.normals[s]);
    b.copy(frames.binormals[s]);
    const r = Math.max(1e-4, sampleRadius(t));
    const ring: number[] = [];
    for (let i = 0; i < sides; i++) {
      const ang = (i / sides) * TAU;
      const ca = Math.cos(ang);
      const sa = Math.sin(ang);
      v.copy(p).addScaledVector(n, ca * r).addScaledVector(b, sa * r);
      ring.push(positions.length / 3);
      positions.push(v.x, v.y, v.z);
      uvs.push(i / sides, t);
      colors.push(color[0], color[1], color[2]);
    }
    rings.push(ring);
  }

  for (let s = 0; s < segs; s++) {
    for (let i = 0; i < sides; i++) {
      const next = (i + 1) % sides;
      indices.push(rings[s][i], rings[s][next], rings[s + 1][next]);
      indices.push(rings[s][i], rings[s + 1][next], rings[s + 1][i]);
    }
  }

  const addCap = (s: number, flip: boolean) => {
    curve.getPointAt(s === 0 ? 0 : 1, p);
    const center = positions.length / 3;
    positions.push(p.x, p.y, p.z);
    uvs.push(0.5, s === 0 ? 0 : 1);
    colors.push(color[0], color[1], color[2]);
    for (let i = 0; i < sides; i++) {
      const next = (i + 1) % sides;
      if (flip) indices.push(center, rings[s][next], rings[s][i]);
      else indices.push(center, rings[s][i], rings[s][next]);
    }
  };

  if (options.capStart !== false) addCap(0, true);
  if (options.capEnd !== false) addCap(segs, false);

  const geo = new BufferGeometry();
  geo.setAttribute('position', new Float32BufferAttribute(positions, 3));
  geo.setAttribute('uv', new Float32BufferAttribute(uvs, 2));
  geo.setAttribute('color', new Float32BufferAttribute(colors, 3));
  geo.setIndex(indices);
  geo.computeVertexNormals();
  return geo;
}

export interface LatheProfileOptions {
  /** `[radius, y]` pairs from bottom to top. */
  profile: Array<[number, number]>;
  sides?: number;
  capBottom?: boolean;
  capTop?: boolean;
  color?: [number, number, number];
}

/** Axis-symmetric revolved profile geometry (pillars, lanterns, potions, barrels, pommels). */
export function buildProfileLathe(options: LatheProfileOptions): BufferGeometry {
  if (options.profile.length < 2) {
    throw new Error('buildProfileLathe requires at least 2 profile points');
  }
  const sides = Math.max(3, Math.round(options.sides ?? 16));
  const color = options.color ?? [1, 1, 1];
  const positions: number[] = [];
  const uvs: number[] = [];
  const colors: number[] = [];
  const indices: number[] = [];
  const rings: number[][] = [];

  for (let r = 0; r < options.profile.length; r++) {
    const [rad, y] = options.profile[r];
    const row: number[] = [];
    for (let i = 0; i < sides; i++) {
      const ang = (i / sides) * TAU;
      row.push(positions.length / 3);
      positions.push(Math.sin(ang) * rad, y, Math.cos(ang) * rad);
      uvs.push(i / sides, r / (options.profile.length - 1));
      colors.push(color[0], color[1], color[2]);
    }
    rings.push(row);
  }

  for (let r = 0; r < options.profile.length - 1; r++) {
    for (let i = 0; i < sides; i++) {
      const next = (i + 1) % sides;
      indices.push(rings[r][i], rings[r][next], rings[r + 1][next]);
      indices.push(rings[r][i], rings[r + 1][next], rings[r + 1][i]);
    }
  }

  const addCap = (r: number, top: boolean) => {
    const [, y] = options.profile[r];
    const center = positions.length / 3;
    positions.push(0, y, 0);
    uvs.push(0.5, top ? 1 : 0);
    colors.push(color[0], color[1], color[2]);
    for (let i = 0; i < sides; i++) {
      const next = (i + 1) % sides;
      if (top) indices.push(center, rings[r][i], rings[r][next]);
      else indices.push(center, rings[r][next], rings[r][i]);
    }
  };
  if (options.capBottom !== false && options.profile[0][0] > 1e-4) addCap(0, false);
  if (options.capTop !== false && options.profile[options.profile.length - 1][0] > 1e-4) {
    addCap(options.profile.length - 1, true);
  }

  const geo = new BufferGeometry();
  geo.setAttribute('position', new Float32BufferAttribute(positions, 3));
  geo.setAttribute('uv', new Float32BufferAttribute(uvs, 2));
  geo.setAttribute('color', new Float32BufferAttribute(colors, 3));
  geo.setIndex(indices);
  geo.computeVertexNormals();
  return geo;
}
