import { Box3, Vector3, type BufferGeometry, type SkinnedMesh } from 'three';
import { getSkinnedVertex8, type HumanModel } from '@asset-studio/parahuman';

const SAMPLES = 64;
/** Belt models stand out as far as a finger is thick. Worn, their relief is pressed this much flatter. */
const FLAT = 0.5;
const axes = Array.from({ length: SAMPLES }, (_, i) => {
  const a = 2 * Math.PI * i / SAMPLES;
  return { x: Math.sin(a), z: Math.cos(a) };
});

/** Wrap a taut band around cross-sections of the actual dressed waist.
 * Support planes bridge small folds without tracing the belt through them.
 * The front hardware and the strap keep the shape of their relief, but lie flatter.
 */
export function fitBeltContour(human: HumanModel, parts: BufferGeometry[], waistY: number): void {
  const box = new Box3();
  for (const part of parts) {
    part.computeBoundingBox();
    box.union(part.boundingBox!);
  }
  const center = box.getCenter(new Vector3());
  const half = box.getSize(new Vector3()).multiplyScalar(0.5);
  if (half.x < 0.04 || half.z < 0.04 || half.y < 0.001) return;

  // Sample the leather band, leaving the projecting buckle out of its height.
  // A strap usually has vertices only along its two rims. Fit a line that
  // clears the middle section as well as the top and bottom of the cloth.
  const step = Math.min(0.022, half.y * 0.66);
  const offsets = [-1, -0.5, 0, 0.5, 1];
  const levels = offsets.map(h => waistY + step * h);
  const planes = levels.map(() => new Float64Array(SAMPLES).fill(-Infinity));
  function include(k: number, x: number, z: number) {
    for (let j = 0; j < SAMPLES; j++) {
      const projected = x * axes[j].x + z * axes[j].z;
      planes[k][j] = Math.max(planes[k][j], projected);
    }
  }
  // Open coats hang outside the belt. A work apron runs under the buckle.
  // Exclude hands and sleeves by skin weights. A distance cutoff from the
  // bare belt box can discard the entire crest of a thick waistcoat.
  const point = new Vector3();
  for (const key of ['body.skin', 'garment.trousers', 'garment.skirt', 'garment.shirt', 'garment.tunic',
    'garment.robe', 'garment.jerkin', 'garment.longsleeve', 'garment.tee', 'garment.tank', 'garment.waistcoat',
    'garment.apron']) {
    const mesh = human.meshes[key] as SkinnedMesh | undefined;
    if (!mesh?.isSkinnedMesh) continue;
    mesh.updateWorldMatrix(true, false);
    const { position, skinIndex } = mesh.geometry.attributes;
    const regions: Uint8Array | undefined = mesh.geometry.userData.mpfbRegions;
    const arm = mesh.skeleton.bones.map(b => /^(upperarm|lowerarm|hand|thumb|index|middle|ring|pinky)_/.test(b.name));
    const index = mesh.geometry.index;
    const points = new Float32Array(3 * position.count);
    for (let i = 0; i < position.count; i++) {
      if ((key === 'body.skin' && regions && regions[i] !== 0) || arm[skinIndex.getX(i)]) {
        points[3 * i + 1] = NaN;
        continue;
      }
      getSkinnedVertex8(mesh, i, point).applyMatrix4(mesh.matrixWorld);
      points[3 * i] = point.x - center.x;
      points[3 * i + 1] = point.y;
      points[3 * i + 2] = point.z - center.z;
      // Keep the peaks of folds between the slices. Point-only geometry
      // can contribute to the two nearest sections without triangle edges.
      if (Math.abs(point.y - waistY) <= step + (index ? 0 : step)) {
        const row = Math.max(0, Math.min(4, Math.round((point.y - waistY) * 2 / step) + 2));
        include(row, point.x - center.x, point.z - center.z);
        if (!index) {
          if (row > 0) include(row - 1, point.x - center.x, point.z - center.z);
          if (row < 4) include(row + 1, point.x - center.x, point.z - center.z);
        }
      }
    }
    if (!index) continue;
    // Use triangle crossings. A nearby vertex on a flared skirt can sit
    // several centimetres further out than the fabric at the belt itself.
    for (let t = 0; t < index.count; t += 3) {
      for (let e = 0; e < 3; e++) {
        const a = 3 * index.getX(t + e), b = 3 * index.getX(t + (e + 1) % 3);
        const y0 = points[a + 1], y1 = points[b + 1];
        if (!(Math.min(y0, y1) <= waistY + step && Math.max(y0, y1) >= waistY - step && y0 !== y1)) continue;
        for (let k = 0; k < levels.length; k++) {
          const u = (levels[k] - y0) / (y1 - y0);
          if (u < 0 || u > 1) continue;
          include(k, points[a] + u * (points[b] - points[a]), points[a + 2] + u * (points[b + 2] - points[a + 2]));
        }
      }
    }
  }
  if (planes.some(row => row.some(v => v < 0.025))) return;
  function radius(row: Float64Array, x: number, z: number) {
    let r = Infinity;
    for (let i = 0; i < SAMPLES; i++) {
      const dot = x * axes[i].x + z * axes[i].z;
      if (dot > 0) r = Math.min(r, (row[i] + 0.002) / dot);
    }
    return r;
  }

  // Measure the inner strap, excluding the front buckle. Use the same
  // radial displacement for both sides of the leather at a given angle.
  // Normalize the ellipse before measuring leather depth. The two edges
  // of a bevel can straddle an angular bin, leaving just the outer edge
  // in one bin. Take a local lower envelope so a rivet never sets the fit.
  const inside = new Float64Array(SAMPLES).fill(Infinity);
  const covered = new Set<number>();
  for (const g of parts) {
    const pos = g.attributes.position;
    for (let i = 0; i < pos.count; i++) {
      const x = pos.getX(i) - center.x, z = pos.getZ(i) - center.z;
      const r = Math.hypot(x, z);
      if (r < half.z * 0.4) continue;
      const u = Math.atan2(x, z) * SAMPLES / (2 * Math.PI);
      const j = Math.round(u);
      covered.add((j + SAMPLES) % SAMPLES);
      const normalized = Math.hypot(x / half.x, z / half.z);
      for (let k = j - 2; k <= j + 2; k++) {
        const bin = (k + SAMPLES) % SAMPLES;
        inside[bin] = Math.min(inside[bin], normalized + 0.005 * (k - u) ** 2);
      }
    }
  }
  // Oval straps rarely put a corner in every angular bin. Interpolate
  // across small gaps but leave non-ring accessories untouched.
  const valid = [...covered].sort((a, b) => a - b);
  if (valid.length < 3) return;
  for (let k = 0; k < valid.length; k++) {
    const i = valid[k], j = valid[k + 1] ?? (valid[0] + SAMPLES);
    if (j - i > SAMPLES / 8) return;
    for (let q = i + 1; q < j; q++) {
      if (!Number.isFinite(inside[q % SAMPLES])) {
        inside[q % SAMPLES] = inside[i] + (inside[j % SAMPLES] - inside[i]) * (q - i) / (j - i);
      }
    }
  }
  for (const g of parts) {
    const pos = g.attributes.position;
    for (let i = 0; i < pos.count; i++) {
      const x = pos.getX(i) - center.x, z = pos.getZ(i) - center.z;
      const r = Math.hypot(x, z);
      if (r < 1e-5) continue;
      const u = (SAMPLES + Math.atan2(x, z) * SAMPLES / (2 * Math.PI)) % SAMPLES;
      const j = Math.floor(u), t = u - j;
      const norm = inside[j] * (1 - t) + inside[(j + 1) % SAMPLES] * t;
      const inner = r * norm / Math.hypot(x / half.x, z / half.z);
      const h = Math.max(-1, Math.min(1, (pos.getY(i) - center.y) / step));
      const radii = planes.map(row => radius(row, x / r, z / r));
      const slope = Math.max(-step * 0.36, Math.min(step * 0.36, (radii[4] - radii[0]) * 0.5));
      const target = Math.max(...radii.map((v, k) => v - offsets[k] * slope)) + slope * h;
      const dr = target + (r - inner) * FLAT - r;
      pos.setX(i, pos.getX(i) + dr * x / r);
      pos.setZ(i, pos.getZ(i) + dr * z / r);
    }
    pos.needsUpdate = true;
    g.computeVertexNormals();
    g.computeBoundingBox();
    g.computeBoundingSphere();
  }
}
