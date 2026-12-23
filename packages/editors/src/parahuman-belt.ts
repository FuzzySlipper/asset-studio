import { Box3, Vector3, type BufferGeometry, type SkinnedMesh } from 'three';
import { getSkinnedVertex8, type HumanModel } from '@asset-studio/parahuman';

const SAMPLES = 64;
const axes = Array.from({ length: SAMPLES }, (_, i) => {
  const a = 2 * Math.PI * i / SAMPLES;
  return { x: Math.sin(a), z: Math.cos(a) };
});

/** Wrap a taut band around cross-sections of the actual dressed waist.
 * Support planes bridge small folds without tracing the belt through them.
 * The front hardware and strap thickness retain their authored relief.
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

  const step = Math.min(0.018, half.y * 0.65);
  const levels = [waistY - step, waistY, waistY + step];
  const planes = levels.map(() => new Float64Array(SAMPLES).fill(-Infinity));
  const point = new Vector3();
  // Sample skin first. Ignore the hands and sleeves, even in a hanging pose.
  // Open coats and aprons sit outside the belt.
  for (const key of ['body.skin', 'garment.trousers', 'garment.skirt', 'garment.shirt', 'garment.tunic',
    'garment.robe', 'garment.jerkin', 'garment.longsleeve', 'garment.tee', 'garment.tank', 'garment.waistcoat']) {
    const mesh = human.meshes[key] as SkinnedMesh | undefined;
    if (!mesh?.isSkinnedMesh) continue;
    mesh.updateWorldMatrix(true, false);
    const { position } = mesh.geometry.attributes;
    const regions: Uint8Array | undefined = mesh.geometry.userData.mpfbRegions;
    for (let i = 0; i < position.count; i++) {
      if (key === 'body.skin' && regions && regions[i] !== 0) continue;
      // The belt target box and the fitted geometry are in world space.
      getSkinnedVertex8(mesh, i, point).applyMatrix4(mesh.matrixWorld);
      if (Math.abs(point.y - waistY) > step + 0.022) continue;
      if (Math.abs(point.x - center.x) > half.x + 0.012 || Math.abs(point.z - center.z) > half.z + 0.012) continue;
      for (let k = 0; k < levels.length; k++) {
        const dy = Math.abs(point.y - levels[k]);
        if (dy > 0.022) continue;
        for (let j = 0; j < SAMPLES; j++) {
          const { x, z } = axes[j];
          const projected = (point.x - center.x) * x + (point.z - center.z) * z;
          planes[k][j] = Math.max(planes[k][j], projected - dy * dy / 0.065);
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
  const inside = new Float64Array(SAMPLES).fill(Infinity);
  for (const g of parts) {
    const pos = g.attributes.position;
    for (let i = 0; i < pos.count; i++) {
      const x = pos.getX(i) - center.x, z = pos.getZ(i) - center.z;
      const r = Math.hypot(x, z);
      if (r < half.z * 0.4) continue;
      const j = (SAMPLES + Math.round(Math.atan2(x, z) * SAMPLES / (2 * Math.PI))) % SAMPLES;
      inside[j] = Math.min(inside[j], r);
    }
  }
  // Oval straps rarely put a corner in every angular bin. Interpolate
  // across small gaps but leave non-ring accessories untouched.
  const valid = axes.map((_, i) => i).filter(i => Number.isFinite(inside[i]));
  if (valid.length < 3) return;
  for (let k = 0; k < valid.length; k++) {
    const i = valid[k], j = valid[k + 1] ?? (valid[0] + SAMPLES);
    if (j - i > SAMPLES / 8) return;
    for (let q = i + 1; q < j; q++) {
      inside[q % SAMPLES] = inside[i] + (inside[j % SAMPLES] - inside[i]) * (q - i) / (j - i);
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
      const inner = inside[j] * (1 - t) + inside[(j + 1) % SAMPLES] * t;
      const h = Math.max(-1, Math.min(1, (pos.getY(i) - center.y) / step));
      const mid = radius(planes[1], x / r, z / r);
      const end = radius(planes[h < 0 ? 0 : 2], x / r, z / r);
      const dr = Math.max(-0.032, Math.min(0.022, mid + Math.abs(h) * (end - mid) - inner));
      pos.setX(i, pos.getX(i) + dr * x / r);
      pos.setZ(i, pos.getZ(i) + dr * z / r);
    }
    pos.needsUpdate = true;
    g.computeVertexNormals();
    g.computeBoundingBox();
    g.computeBoundingSphere();
  }
}
