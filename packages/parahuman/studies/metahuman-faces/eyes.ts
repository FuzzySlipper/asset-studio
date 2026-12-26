import { Vector3 } from 'three';
import { smooth, vector } from '../gnm-anatomy/geometry';
import type { Mesh, Recipe } from './model';

export interface Eye {
  joint: number;
  mesh: number;
  upper: number[];
  lower: number[];
  inner: number;
  outer: number;
}

// A ray from the joint intersects the actual exported triangles, including
// the corneal bulge. For columns [a b c] of an eye triangle, inverse(A)*d
// gives the barycentric weights divided by the ray distance. Index directions
// on the unit sphere once per identity to keep live fitting inexpensive.
type Cone = { u: Vector3; v: Vector3; w: Vector3 };
const bin = (x: number) => Math.min(15, Math.max(0, Math.floor((x + 1) * 8)));
export function globe(p: Float32Array, mesh: Mesh, center: Vector3) {
  const vertices = Array.from({ length: mesh.count }, (_, i) => vector(p, mesh.offset + i).sub(center));
  const bins: Cone[][] = Array.from({ length: 4096 }, () => []);
  const dir = vertices.map((v) => v.clone().normalize());
  const idx = Uint16Array.from(mesh.triangles, (i) => mesh.map[i]);
  for (let i = 0; i < idx.length; i += 3) {
    const a = idx[i],
      b = idx[i + 1],
      c = idx[i + 2];
    const u = new Vector3().crossVectors(vertices[b], vertices[c]);
    const det = u.dot(vertices[a]);
    if (Math.abs(det) < 1e-9) continue;
    const tri = {
      u: u.divideScalar(det),
      v: new Vector3().crossVectors(vertices[c], vertices[a]).divideScalar(det),
      w: new Vector3().crossVectors(vertices[a], vertices[b]).divideScalar(det),
    };
    // Normalising a point in the triangle can extend its range slightly
    // beyond the directions of its corners.
    const pad = 1 - Math.min(dir[a].dot(dir[b]), dir[a].dot(dir[c]), dir[b].dot(dir[c]));
    const lo = (k: 'x' | 'y' | 'z') => bin(Math.min(dir[a][k], dir[b][k], dir[c][k]) - pad);
    const hi = (k: 'x' | 'y' | 'z') => bin(Math.max(dir[a][k], dir[b][k], dir[c][k]) + pad);
    const x1 = hi('x'),
      y1 = hi('y'),
      z1 = hi('z');
    for (let x = lo('x'); x <= x1; x++)
      for (let y = lo('y'); y <= y1; y++) for (let z = lo('z'); z <= z1; z++) bins[x + 16 * y + 256 * z].push(tri);
  }
  const mean = vertices.reduce((s, v) => s + v.length(), 0) / vertices.length;
  function radius(x: number, y: number, z: number) {
    const length = Math.sqrt(x * x + y * y + z * z);
    const cell = bins[bin(x / length) + 16 * bin(y / length) + 256 * bin(z / length)];
    const dot = (n: Vector3) => n.x * x + n.y * y + n.z * z;
    let r = 0;
    for (const { u, v, w } of cell) {
      const a = dot(u),
        b = dot(v),
        c = dot(w);
      if (Math.min(a, b, c) >= -1e-6) r = Math.max(r, length / (a + b + c));
    }
    return r || mean;
  }
  return { radius, mean };
}

export function marginHeight(points: Float32Array, edge: number[], cx: number) {
  // The named lid curves are vertex sets. Sample the edge at the pupil
  // by interpolating between the two closest points bracketing it.
  let left = -1,
    right = -1;
  for (const i of edge) {
    const x = points[3 * i];
    if (x <= cx && (left < 0 || x > points[3 * left])) left = i;
    if (x >= cx && (right < 0 || x < points[3 * right])) right = i;
  }
  if (left === right || left < 0 || right < 0) return points[3 * Math.max(left, right) + 1];
  const t = (cx - points[3 * left]) / (points[3 * right] - points[3 * left]);
  return points[3 * left + 1] * (1 - t) + points[3 * right + 1] * t;
}

export function fitOrbit(base: Float32Array, meshes: Mesh[], eye: Eye) {
  const center = vector(base, eye.joint);
  const side = Math.sign(center.x);
  const mesh = meshes[eye.mesh];
  const shell = globe(base, mesh, center);
  const upper = marginHeight(base, eye.upper, center.x),
    lower = marginHeight(base, eye.lower, center.x);
  const mid = (upper + lower) / 2 - center.y,
    aperture = Math.max(2.5, (upper - lower) / 2);
  const half = Math.abs(base[3 * eye.inner] - base[3 * eye.outer]) * 0.5;
  // Extend the full contact response past the farthest canthus instead
  // of giving the named rim a different motion from its immediate neighbours.
  const rim = [...eye.upper, ...eye.lower].map((i) => vector(base, i).sub(center));
  const reach = Math.max(...rim.map((v) => v.length())) + 0.5;
  const margin = Math.max(...rim.map((v) => v.length() - shell.radius(v.x, v.y, v.z))) + 0.5;
  const neighborhood: {
    j: number;
    x: number;
    y: number;
    z: number;
    r: number;
    follow: number;
    wrap: number;
    gap: number;
  }[] = [];
  const end = meshes[0].offset + meshes[0].count;
  for (let i = 0; i < end; i++) {
    const j = 3 * i;
    const x = base[j] - center.x,
      y = base[j + 1] - center.y,
      z = base[j + 2] - center.z;
    const r = Math.hypot(x, y, z);
    if (r > 43 || base[j] * side <= 0 || i === eye.joint) continue;
    const bridge = smooth(0, 10, Math.abs(base[j]));
    const follow = bridge * smooth(42, Math.max(18, reach), r);
    if (!follow) continue;
    const distance = r < 26 ? shell.radius(x, y, z) : shell.mean;
    const gap = r - distance;
    const wrap = smooth(margin + 5, margin, gap);
    neighborhood.push({ j, x, y, z, r, follow, wrap, gap });
  }

  return function adjust(points: Float32Array, recipe: Recipe) {
    const { socketSpacing, socketHeight, socketDepth, socketWidth, eyeTilt, eyeSize, lidOpening } = recipe;
    if (!(socketSpacing || socketHeight || socketDepth || socketWidth || eyeTilt || eyeSize || lidOpening)) return;
    const scale = 1 + eyeSize / 100;
    const tx = socketSpacing * side,
      ty = socketHeight,
      tz = -0.82 * socketDepth;
    // The eyeball travels as one object. Only the explicit size control
    // can change its shape, and then by a uniform scale about the pivot.
    for (let i = mesh.offset; i < mesh.offset + mesh.count; i++) {
      const j = i * 3;
      points[j] = center.x + tx + (base[j] - center.x) * scale;
      points[j + 1] = center.y + ty + (base[j + 1] - center.y) * scale;
      points[j + 2] = center.z + tz + (base[j + 2] - center.z) * scale;
    }
    points[3 * eye.joint] = center.x + tx;
    points[3 * eye.joint + 1] = center.y + ty;
    points[3 * eye.joint + 2] = center.z + tz;
    const angle = (side * eyeTilt * Math.PI) / 180,
      cs = Math.cos(angle),
      sn = Math.sin(angle);
    // Keep the corners from turning through their own crease when a
    // resized globe and a width edit both consume the available skin.
    const width = socketWidth * (1 - 0.6 * (eyeSize / 10) ** 2);
    // Depth changes how much of the globe is exposed. A wider orbit
    // opens the lid arc a little. Keep the eyelid control independent.
    const requested = lidOpening / aperture - 0.034 * socketDepth + 0.026 * width + 0.3 * (scale - 1);
    // On a naturally narrow aperture the combined controls can otherwise
    // squeeze the lid past its own crease. Ease the last part of travel.
    const opening =
      Math.abs(requested) <= 0.3
        ? requested
        : Math.sign(requested) * (0.3 + 0.14 * Math.tanh((Math.abs(requested) - 0.3) / 0.14));
    for (const { j, x, y, z, r, follow, wrap, gap } of neighborhood) {
      const inner = smooth(34, 16, r);
      const span = width + (socketWidth - width) * smooth(reach, 32, r);
      const X = x * (1 + (span / half) * inner);
      // The fold follows the margin as a unit. Continuing to scale
      // height beyond the opening would pinch the double layer above it.
      const travel = Math.min(aperture, Math.max(-aperture, y - mid));
      const Y =
        y + travel * opening * smooth(1.3, 0.35, Math.abs(x) / half) * smooth(22, 12, Math.abs(y - mid)) * inner;
      const dx = X * cs - Y * sn,
        dy = Y * cs + X * sn;
      let radial = 1;
      if (wrap && r > 1) {
        const distance = Math.sqrt(dx * dx + dy * dy + z * z);
        // Slide along the new ray while retaining this vertex's original
        // signed stand-off. Do not flatten the thick outer fold onto the eye.
        // The thin folded surface above the cornea should slide together.
        // Keep the detailed ray correction at the rim and both canthi,
        // fading out the triangle-scale variation through the thickness.
        const detail = 1 - smooth(0.8, 2.5, gap) * smooth(7, 4, Math.abs(x));
        const corrected = shell.radius(dx, dy, z) * scale + gap;
        const bulk = distance * scale;
        radial += wrap * ((bulk + detail * (corrected - bulk)) / distance - 1);
      }
      points[j] += follow * (tx + dx * radial - x);
      points[j + 1] += follow * (ty + dy * radial - y);
      points[j + 2] += follow * (tz + z * (radial - 1));
    }
  };
}
