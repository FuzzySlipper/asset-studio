import {
  BoxGeometry,
  BufferGeometry,
  Float32BufferAttribute,
  ShapeUtils,
  Vector2,
  Vector3,
} from 'three';

export interface BevelBoxOptions {
  /** Full box dimensions `[width, height, depth]` in metres. */
  size: [number, number, number];
  /** Chamfer/bevel inset in metres (clamped to `< 0.45 * min(size)`). Default `0.02 * min(size)`. */
  bevel?: number;
  /** Bevel subdivisions: `1` produces a crisp 44-tri 45° chamfer; `>= 2` produces a smooth rounded fillet. Default `1`. */
  segments?: number;
}

export interface ExtrudePlateOptions {
  /** 2D polygon vertices `[x, y]` in metres (automatically wound CCW). Minimum 3 vertices. */
  contour: Array<[number, number]>;
  /** Total extrusion thickness along Z in metres (centered at `z = 0`). */
  thickness: number;
  /** Optional front/back edge chamfer depth & inset in metres. Default `0`. */
  bevel?: number;
}

export interface CarapaceShellOptions {
  /** Length along Z in metres. */
  length: number;
  /** Maximum width along X in metres. */
  width: number;
  /** Vertical dome height along +Y in metres. */
  domeHeight: number;
  /** Shell wall thickness in metres (produces a watertight double-walled solid). Default `0.015`. */
  thickness?: number;
  /** Width multiplier at the front (`+Z`) tip. Default `0.72`. */
  taperFront?: number;
  /** Width multiplier at the rear (`-Z`) tip. Default `0.85`. */
  taperBack?: number;
  /** Optional dorsal midline ridge crest height in metres. Default `0`. */
  ridgeHeight?: number;
  /** Width grid subdivisions (even number >= 4 recommended). Default `10`. */
  segmentsU?: number;
  /** Length grid subdivisions (>= 4 recommended). Default `10`. */
  segmentsV?: number;
}

function pushTri(
  positions: number[],
  normals: number[],
  uvs: number[],
  a: Vector3,
  b: Vector3,
  c: Vector3,
  ua: [number, number],
  ub: [number, number],
  uc: [number, number],
  na?: Vector3,
  nb?: Vector3,
  nc?: Vector3,
): void {
  const e1 = new Vector3().subVectors(b, a);
  const e2 = new Vector3().subVectors(c, a);
  const fn = new Vector3().crossVectors(e1, e2);
  if (fn.lengthSq() < 1e-18) return;
  fn.normalize();
  const n0 = na ?? fn;
  const n1 = nb ?? fn;
  const n2 = nc ?? fn;
  positions.push(a.x, a.y, a.z, b.x, b.y, b.z, c.x, c.y, c.z);
  normals.push(n0.x, n0.y, n0.z, n1.x, n1.y, n1.z, n2.x, n2.y, n2.z);
  uvs.push(ua[0], ua[1], ub[0], ub[1], uc[0], uc[1]);
}

function pushQuad(
  positions: number[],
  normals: number[],
  uvs: number[],
  a: Vector3,
  b: Vector3,
  c: Vector3,
  d: Vector3,
  ua: [number, number],
  ub: [number, number],
  uc: [number, number],
  ud: [number, number],
  na?: Vector3,
  nb?: Vector3,
  nc?: Vector3,
  nd?: Vector3,
): void {
  pushTri(positions, normals, uvs, a, b, c, ua, ub, uc, na, nb, nc);
  pushTri(positions, normals, uvs, a, c, d, ua, uc, ud, na, nc, nd);
}

/**
 * Builds a watertight chamfered or rounded hard-surface box centered at the origin.
 * - `segments === 1`: exact 44-triangle 45° beveled prism with crisp flat normals.
 * - `segments >= 2`: smooth Minkowski-sum rounded box with seamless outward normals.
 */
export function buildBevelBox(options: BevelBoxOptions): BufferGeometry {
  const [w, h, d] = options.size;
  if (!(w > 0 && h > 0 && d > 0)) {
    throw new Error(`buildBevelBox: size dimensions must be positive, got [${w}, ${h}, ${d}]`);
  }
  const minDim = Math.min(w, h, d);
  const rawBevel = options.bevel ?? minDim * 0.08;
  const b = Math.max(0, Math.min(rawBevel, minDim * 0.45));
  if (b <= 1e-6) {
    return new BoxGeometry(w, h, d);
  }

  const segments = Math.max(1, Math.floor(options.segments ?? 1));
  const hx = w * 0.5;
  const hy = h * 0.5;
  const hz = d * 0.5;
  const ix = hx - b;
  const iy = hy - b;
  const iz = hz - b;

  const positions: number[] = [];
  const normals: number[] = [];
  const uvs: number[] = [];

  if (segments === 1) {
    // 24 exact chamfer vertices: 4 corners per each of the 6 inset faces.
    // Face order: +X, -X, +Y, -Y, +Z, -Z
    const v = (x: number, y: number, z: number) => new Vector3(x, y, z);

    // Each face's 4 corners in CCW order when viewed from outside
    const px = [v(hx, -iy, iz), v(hx, -iy, -iz), v(hx, iy, -iz), v(hx, iy, iz)];
    const nx = [v(-hx, -iy, -iz), v(-hx, -iy, iz), v(-hx, iy, iz), v(-hx, iy, -iz)];
    const py = [v(-ix, hy, iz), v(ix, hy, iz), v(ix, hy, -iz), v(-ix, hy, -iz)];
    const ny = [v(-ix, -hy, -iz), v(ix, -hy, -iz), v(ix, -hy, iz), v(-ix, -hy, iz)];
    const pz = [v(-ix, -iy, hz), v(ix, -iy, hz), v(ix, iy, hz), v(-ix, iy, hz)];
    const nz = [v(ix, -iy, -hz), v(-ix, -iy, -hz), v(-ix, iy, -hz), v(ix, iy, -hz)];

    const u0: [number, number] = [0, 0];
    const u1: [number, number] = [1, 0];
    const u2: [number, number] = [1, 1];
    const u3: [number, number] = [0, 1];

    // 6 main flat faces
    for (const face of [px, nx, py, ny, pz, nz]) {
      pushQuad(positions, normals, uvs, face[0], face[1], face[2], face[3], u0, u1, u2, u3);
    }

    // 12 edge bevel quads (CCW from outside)
    // +Z edges
    pushQuad(positions, normals, uvs, pz[1], px[0], px[3], pz[2], u0, u1, u2, u3); // +Z/+X
    pushQuad(positions, normals, uvs, nx[1], pz[0], pz[3], nx[2], u0, u1, u2, u3); // +Z/-X
    pushQuad(positions, normals, uvs, pz[3], pz[2], py[1], py[0], u0, u1, u2, u3); // +Z/+Y
    pushQuad(positions, normals, uvs, ny[3], ny[2], pz[1], pz[0], u0, u1, u2, u3); // +Z/-Y
    // -Z edges
    pushQuad(positions, normals, uvs, px[1], nz[0], nz[3], px[2], u0, u1, u2, u3); // -Z/+X
    pushQuad(positions, normals, uvs, nz[1], nx[0], nx[3], nz[2], u0, u1, u2, u3); // -Z/-X
    pushQuad(positions, normals, uvs, nz[3], nz[2], py[3], py[2], u0, u1, u2, u3); // -Z/+Y
    pushQuad(positions, normals, uvs, ny[1], ny[0], nz[1], nz[0], u0, u1, u2, u3); // -Z/-Y
    // X/Y edges
    pushQuad(positions, normals, uvs, px[3], px[2], py[2], py[1], u0, u1, u2, u3); // +X/+Y
    pushQuad(positions, normals, uvs, ny[2], ny[1], px[1], px[0], u0, u1, u2, u3); // +X/-Y
    pushQuad(positions, normals, uvs, py[0], py[3], nx[3], nx[2], u0, u1, u2, u3); // -X/+Y
    pushQuad(positions, normals, uvs, nx[0], nx[1], ny[3], ny[0], u0, u1, u2, u3); // -X/-Y

    // 8 corner triangles (CCW from outside)
    pushTri(positions, normals, uvs, pz[2], px[3], py[1], u0, u1, u2); // +X +Y +Z
    pushTri(positions, normals, uvs, pz[3], py[0], nx[2], u0, u1, u2); // -X +Y +Z
    pushTri(positions, normals, uvs, pz[1], ny[2], px[0], u0, u1, u2); // +X -Y +Z
    pushTri(positions, normals, uvs, pz[0], nx[1], ny[3], u0, u1, u2); // -X -Y +Z
    pushTri(positions, normals, uvs, nz[3], py[2], px[2], u0, u1, u2); // +X +Y -Z
    pushTri(positions, normals, uvs, nz[2], nx[3], py[3], u0, u1, u2); // -X +Y -Z
    pushTri(positions, normals, uvs, nz[0], px[1], ny[1], u0, u1, u2); // +X -Y -Z
    pushTri(positions, normals, uvs, nz[1], ny[0], nx[0], u0, u1, u2); // -X -Y -Z

    const geo = new BufferGeometry();
    geo.setAttribute('position', new Float32BufferAttribute(positions, 3));
    geo.setAttribute('normal', new Float32BufferAttribute(normals, 3));
    geo.setAttribute('uv', new Float32BufferAttribute(uvs, 2));
    geo.computeBoundingBox();
    geo.computeBoundingSphere();
    return geo;
  }

  // Smooth Minkowski-sum rounded box for segments >= 2
  const n = 2 * segments + 1;
  const axisSample = (i: number): { core: number; off: number } => {
    if (i <= segments) {
      return { core: -1, off: -(segments - i) / segments };
    }
    return { core: 1, off: (i - (segments + 1)) / segments };
  };

  interface FaceDef {
    uAxis: Vector3;
    vAxis: Vector3;
    wAxis: Vector3;
  }
  const faces: FaceDef[] = [
    { uAxis: new Vector3(1, 0, 0), vAxis: new Vector3(0, 1, 0), wAxis: new Vector3(0, 0, 1) },   // +Z
    { uAxis: new Vector3(-1, 0, 0), vAxis: new Vector3(0, 1, 0), wAxis: new Vector3(0, 0, -1) }, // -Z
    { uAxis: new Vector3(0, 0, -1), vAxis: new Vector3(0, 1, 0), wAxis: new Vector3(1, 0, 0) },  // +X
    { uAxis: new Vector3(0, 0, 1), vAxis: new Vector3(0, 1, 0), wAxis: new Vector3(-1, 0, 0) },  // -X
    { uAxis: new Vector3(1, 0, 0), vAxis: new Vector3(0, 0, -1), wAxis: new Vector3(0, 1, 0) },  // +Y
    { uAxis: new Vector3(1, 0, 0), vAxis: new Vector3(0, 0, 1), wAxis: new Vector3(0, -1, 0) },  // -Y
  ];

  const indices: number[] = [];
  let vertexOffset = 0;

  for (const f of faces) {
    for (let j = 0; j <= n; j++) {
      const sv = axisSample(j);
      for (let i = 0; i <= n; i++) {
        const su = axisSample(i);
        const core = new Vector3()
          .addScaledVector(f.uAxis, su.core)
          .addScaledVector(f.vAxis, sv.core)
          .addScaledVector(f.wAxis, 1);
        const off = new Vector3()
          .addScaledVector(f.uAxis, su.off)
          .addScaledVector(f.vAxis, sv.off)
          .addScaledVector(f.wAxis, 1)
          .normalize();

        positions.push(core.x * ix + off.x * b, core.y * iy + off.y * b, core.z * iz + off.z * b);
        normals.push(off.x, off.y, off.z);
        uvs.push(i / n, j / n);
      }
    }
    const stride = n + 1;
    for (let j = 0; j < n; j++) {
      for (let i = 0; i < n; i++) {
        const a = vertexOffset + j * stride + i;
        const bIdx = a + 1;
        const c = a + stride + 1;
        const dIdx = a + stride;
        indices.push(a, bIdx, c, a, c, dIdx);
      }
    }
    vertexOffset += stride * stride;
  }

  const geo = new BufferGeometry();
  geo.setAttribute('position', new Float32BufferAttribute(positions, 3));
  geo.setAttribute('normal', new Float32BufferAttribute(normals, 3));
  geo.setAttribute('uv', new Float32BufferAttribute(uvs, 2));
  geo.setIndex(indices);
  geo.computeBoundingBox();
  geo.computeBoundingSphere();
  return geo;
}

function signedArea2D(pts: readonly Vector2[]): number {
  let area = 0;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % pts.length];
    area += a.x * b.y - b.x * a.y;
  }
  return area * 0.5;
}

function insetContourCCW(pts: readonly Vector2[], amount: number): Vector2[] {
  const n = pts.length;
  const out: Vector2[] = [];
  for (let i = 0; i < n; i++) {
    const prev = pts[(i - 1 + n) % n];
    const curr = pts[i];
    const next = pts[(i + 1) % n];
    const e1 = new Vector2().subVectors(curr, prev);
    const e2 = new Vector2().subVectors(next, curr);
    const l1 = e1.length();
    const l2 = e2.length();
    if (l1 < 1e-8 || l2 < 1e-8) {
      out.push(curr.clone());
      continue;
    }
    e1.divideScalar(l1);
    e2.divideScalar(l2);
    // Inward normals for CCW polygon: (-ey, ex)
    const n1 = new Vector2(-e1.y, e1.x);
    const n2 = new Vector2(-e2.y, e2.x);
    const bisector = new Vector2().addVectors(n1, n2);
    const bl = bisector.length();
    if (bl < 1e-6) {
      out.push(curr.clone().addScaledVector(n1, amount));
      continue;
    }
    bisector.divideScalar(bl);
    const denom = Math.max(0.35, bisector.dot(n1));
    const miter = Math.min(amount / denom, amount * 2.5);
    out.push(curr.clone().addScaledVector(bisector, miter));
  }
  return out;
}

/**
 * Builds a watertight extruded 2D polygon plate centered along Z (`[-thickness/2, +thickness/2]`)
 * with optional front/back chamfer bevels. Ideal for armor panels, visors, scythe blades, and brackets.
 */
export function buildExtrudePlate(options: ExtrudePlateOptions): BufferGeometry {
  if (!Array.isArray(options.contour) || options.contour.length < 3) {
    throw new Error('buildExtrudePlate: contour requires at least 3 [x, y] points');
  }
  if (!(options.thickness > 0)) {
    throw new Error(`buildExtrudePlate: thickness must be positive, got ${options.thickness}`);
  }

  let pts = options.contour.map(([x, y]) => new Vector2(x, y));
  // Drop closing duplicate vertex if repeated
  if (pts.length > 3 && pts[0].distanceTo(pts[pts.length - 1]) < 1e-7) {
    pts = pts.slice(0, -1);
  }
  if (signedArea2D(pts) < 0) {
    pts.reverse();
  }

  // Compute bounding box for planar cap UVs
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const p of pts) {
    if (p.x < minX) minX = p.x;
    if (p.x > maxX) maxX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.y > maxY) maxY = p.y;
  }
  const spanX = Math.max(1e-6, maxX - minX);
  const spanY = Math.max(1e-6, maxY - minY);
  const capUv = (p: Vector2): [number, number] => [(p.x - minX) / spanX, (p.y - minY) / spanY];

  const halfT = options.thickness * 0.5;
  const maxBevel = Math.min(halfT * 0.45, Math.min(spanX, spanY) * 0.25);
  const bevel = Math.max(0, Math.min(options.bevel ?? 0, maxBevel));

  const positions: number[] = [];
  const normals: number[] = [];
  const uvs: number[] = [];

  const capPts = bevel > 1e-6 ? insetContourCCW(pts, bevel) : pts;
  const triangles = ShapeUtils.triangulateShape(capPts, []);
  if (triangles.length === 0) {
    throw new Error('buildExtrudePlate: failed to triangulate contour');
  }

  const frontZ = halfT;
  const backZ = -halfT;
  const wallFrontZ = halfT - bevel;
  const wallBackZ = -halfT + bevel;

  const frontNormal = new Vector3(0, 0, 1);
  const backNormal = new Vector3(0, 0, -1);

  // Front cap (+Z)
  for (const [ia, ib, ic] of triangles) {
    const a = capPts[ia];
    const b = capPts[ib];
    const c = capPts[ic];
    pushTri(
      positions,
      normals,
      uvs,
      new Vector3(a.x, a.y, frontZ),
      new Vector3(b.x, b.y, frontZ),
      new Vector3(c.x, c.y, frontZ),
      capUv(a),
      capUv(b),
      capUv(c),
      frontNormal,
      frontNormal,
      frontNormal,
    );
  }

  // Back cap (-Z, reversed winding)
  for (const [ia, ib, ic] of triangles) {
    const a = capPts[ia];
    const b = capPts[ib];
    const c = capPts[ic];
    pushTri(
      positions,
      normals,
      uvs,
      new Vector3(a.x, a.y, backZ),
      new Vector3(c.x, c.y, backZ),
      new Vector3(b.x, b.y, backZ),
      capUv(a),
      capUv(c),
      capUv(b),
      backNormal,
      backNormal,
      backNormal,
    );
  }

  // Perimeter rings
  const n = pts.length;
  let totalPerim = 0;
  for (let i = 0; i < n; i++) {
    totalPerim += pts[i].distanceTo(pts[(i + 1) % n]);
  }
  totalPerim = Math.max(1e-6, totalPerim);

  let acc = 0;
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    const p0 = pts[i];
    const p1 = pts[j];
    const u0 = acc / totalPerim;
    acc += p0.distanceTo(p1);
    const u1 = acc / totalPerim;

    // Main side wall
    const wf0 = new Vector3(p0.x, p0.y, wallFrontZ);
    const wf1 = new Vector3(p1.x, p1.y, wallFrontZ);
    const wb0 = new Vector3(p0.x, p0.y, wallBackZ);
    const wb1 = new Vector3(p1.x, p1.y, wallBackZ);
    pushQuad(positions, normals, uvs, wb0, wb1, wf1, wf0, [u0, 0], [u1, 0], [u1, 1], [u0, 1]);

    // Front & back chamfer rings
    if (bevel > 1e-6) {
      const c0 = capPts[i];
      const c1 = capPts[j];
      const cf0 = new Vector3(c0.x, c0.y, frontZ);
      const cf1 = new Vector3(c1.x, c1.y, frontZ);
      pushQuad(positions, normals, uvs, wf0, wf1, cf1, cf0, [u0, 0], [u1, 0], [u1, 1], [u0, 1]);

      const cb0 = new Vector3(c0.x, c0.y, backZ);
      const cb1 = new Vector3(c1.x, c1.y, backZ);
      pushQuad(positions, normals, uvs, cb0, cb1, wb1, wb0, [u0, 0], [u1, 0], [u1, 1], [u0, 1]);
    }
  }

  const geo = new BufferGeometry();
  geo.setAttribute('position', new Float32BufferAttribute(positions, 3));
  geo.setAttribute('normal', new Float32BufferAttribute(normals, 3));
  geo.setAttribute('uv', new Float32BufferAttribute(uvs, 2));
  geo.computeBoundingBox();
  geo.computeBoundingSphere();
  return geo;
}

/**
 * Builds a watertight curved chitin/armor carapace dome shell with inner wall and sealed rim.
 * Centered in X and Z, base rim resting at `y = 0`, arching upward to `+domeHeight`.
 */
export function buildCarapaceShell(options: CarapaceShellOptions): BufferGeometry {
  const { length, width, domeHeight } = options;
  if (!(length > 0 && width > 0 && domeHeight >= 0)) {
    throw new Error(
      `buildCarapaceShell: length (${length}) & width (${width}) must be > 0 and domeHeight (${domeHeight}) >= 0`,
    );
  }
  const thickness = Math.max(0.002, Math.min(options.thickness ?? 0.015, Math.min(width, length) * 0.25));
  const taperFront = Math.max(0.15, options.taperFront ?? 0.72);
  const taperBack = Math.max(0.15, options.taperBack ?? 0.85);
  const ridgeHeight = Math.max(0, options.ridgeHeight ?? 0);
  const segU = Math.max(4, Math.floor(options.segmentsU ?? 10));
  const segV = Math.max(4, Math.floor(options.segmentsV ?? 10));

  const sampleOuter = (u: number, v: number): Vector3 => {
    // u in [-1, 1] across X; v in [-1, 1] from rear (-Z) to front (+Z)
    const v01 = (v + 1) * 0.5; // 0 = rear, 1 = front
    const endTaper = (1 - v01) * taperBack + v01 * taperFront;
    // Elliptical planform taper near the front/rear ends
    const planProfile = Math.sqrt(Math.max(0.06, 1 - v * v * 0.82));
    const halfW = width * 0.5 * endTaper * planProfile;
    const x = u * halfW;
    const z = v * length * 0.5;

    // Smooth dome profile across u & v, zero at rim (|u|=1 or |v|=1)
    const uArch = Math.max(0, 1 - u * u);
    const vArch = Math.max(0, 1 - v * v * 0.92);
    const ridge = ridgeHeight * Math.pow(Math.max(0, 1 - Math.abs(u)), 2.2) * vArch;
    const y = domeHeight * Math.pow(uArch, 0.78) * Math.pow(vArch, 0.65) + ridge;
    return new Vector3(x, y, z);
  };

  // Evaluate outer grid and smooth outward normals
  const cols = segU + 1;
  const rows = segV + 1;
  const outerPos: Vector3[] = new Array(cols * rows);
  const outerNorm: Vector3[] = new Array(cols * rows);
  const innerPos: Vector3[] = new Array(cols * rows);

  for (let j = 0; j < rows; j++) {
    const v = -1 + (2 * j) / segV;
    for (let i = 0; i < cols; i++) {
      const u = -1 + (2 * i) / segU;
      outerPos[j * cols + i] = sampleOuter(u, v);
    }
  }

  for (let j = 0; j < rows; j++) {
    for (let i = 0; i < cols; i++) {
      const i0 = Math.max(0, i - 1);
      const i1 = Math.min(segU, i + 1);
      const j0 = Math.max(0, j - 1);
      const j1 = Math.min(segV, j + 1);
      const du = new Vector3().subVectors(outerPos[j * cols + i1], outerPos[j * cols + i0]);
      const dv = new Vector3().subVectors(outerPos[j1 * cols + i], outerPos[j0 * cols + i]);
      // +X cross +Z = -Y, so dv cross du = +Y (outward upward normal)
      const n = new Vector3().crossVectors(dv, du);
      if (n.lengthSq() < 1e-12) n.set(0, 1, 0);
      else n.normalize();
      const idx = j * cols + i;
      outerNorm[idx] = n;
      // Inner shell vertex offset inward along -normal
      innerPos[idx] = outerPos[idx].clone().addScaledVector(n, -thickness);
    }
  }

  const positions: number[] = [];
  const normals: number[] = [];
  const uvs: number[] = [];

  // Outer surface (facing +normal)
  for (let j = 0; j < segV; j++) {
    for (let i = 0; i < segU; i++) {
      const a = j * cols + i;
      const b = j * cols + i + 1;
      const c = (j + 1) * cols + i + 1;
      const d = (j + 1) * cols + i;
      const ua: [number, number] = [i / segU, j / segV];
      const ub: [number, number] = [(i + 1) / segU, j / segV];
      const uc: [number, number] = [(i + 1) / segU, (j + 1) / segV];
      const ud: [number, number] = [i / segU, (j + 1) / segV];
      // a(u0,v0) -> d(u0,v1) -> c(u1,v1) -> b(u1,v0) has (d-a) x (c-a) = +Z x +X = +Y (outward)
      pushQuad(
        positions,
        normals,
        uvs,
        outerPos[a],
        outerPos[d],
        outerPos[c],
        outerPos[b],
        ua,
        ud,
        uc,
        ub,
        outerNorm[a],
        outerNorm[d],
        outerNorm[c],
        outerNorm[b],
      );
    }
  }

  // Inner surface (reversed winding, facing -normal)
  for (let j = 0; j < segV; j++) {
    for (let i = 0; i < segU; i++) {
      const a = j * cols + i;
      const b = j * cols + i + 1;
      const c = (j + 1) * cols + i + 1;
      const d = (j + 1) * cols + i;
      const ua: [number, number] = [i / segU, j / segV];
      const ub: [number, number] = [(i + 1) / segU, j / segV];
      const uc: [number, number] = [(i + 1) / segU, (j + 1) / segV];
      const ud: [number, number] = [i / segU, (j + 1) / segV];
      pushQuad(
        positions,
        normals,
        uvs,
        innerPos[a],
        innerPos[b],
        innerPos[c],
        innerPos[d],
        ua,
        ub,
        uc,
        ud,
        outerNorm[a].clone().negate(),
        outerNorm[b].clone().negate(),
        outerNorm[c].clone().negate(),
        outerNorm[d].clone().negate(),
      );
    }
  }

  // Stitch the 4 perimeter rim edges to make the shell completely watertight
  // Rear edge (j = 0, i = 0..segU): outward normal roughly -Z
  for (let i = 0; i < segU; i++) {
    const a = i;
    const b = i + 1;
    pushQuad(
      positions,
      normals,
      uvs,
      outerPos[a],
      outerPos[b],
      innerPos[b],
      innerPos[a],
      [i / segU, 0],
      [(i + 1) / segU, 0],
      [(i + 1) / segU, 1],
      [i / segU, 1],
    );
  }
  // Front edge (j = segV, i = 0..segU): outward normal roughly +Z
  for (let i = 0; i < segU; i++) {
    const a = segV * cols + i;
    const b = segV * cols + i + 1;
    pushQuad(
      positions,
      normals,
      uvs,
      outerPos[b],
      outerPos[a],
      innerPos[a],
      innerPos[b],
      [(i + 1) / segU, 0],
      [i / segU, 0],
      [i / segU, 1],
      [(i + 1) / segU, 1],
    );
  }
  // Right edge (i = 0, j = 0..segV): outward normal roughly -X
  for (let j = 0; j < segV; j++) {
    const a = j * cols;
    const b = (j + 1) * cols;
    pushQuad(
      positions,
      normals,
      uvs,
      outerPos[b],
      outerPos[a],
      innerPos[a],
      innerPos[b],
      [(j + 1) / segV, 0],
      [j / segV, 0],
      [j / segV, 1],
      [(j + 1) / segV, 1],
    );
  }
  // Left edge (i = segU, j = 0..segV): outward normal roughly +X
  for (let j = 0; j < segV; j++) {
    const a = j * cols + segU;
    const b = (j + 1) * cols + segU;
    pushQuad(
      positions,
      normals,
      uvs,
      outerPos[a],
      outerPos[b],
      innerPos[b],
      innerPos[a],
      [j / segV, 0],
      [(j + 1) / segV, 0],
      [(j + 1) / segV, 1],
      [j / segV, 1],
    );
  }

  const geo = new BufferGeometry();
  geo.setAttribute('position', new Float32BufferAttribute(positions, 3));
  geo.setAttribute('normal', new Float32BufferAttribute(normals, 3));
  geo.setAttribute('uv', new Float32BufferAttribute(uvs, 2));
  geo.computeBoundingBox();
  geo.computeBoundingSphere();
  return geo;
}
