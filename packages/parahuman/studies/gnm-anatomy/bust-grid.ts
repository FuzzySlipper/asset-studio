import { joint, smooth, smoothDelta, vector, type Body } from './geometry';
import type { Recipe } from './recipes';

export const columns = 23,
  rows = 27,
  layers = 6,
  count = columns * rows;
const angle = 1.52;
export const grid = (i: number, j: number) => i * columns + j;
export const blend = (a: number, b: number, t: number) => a + t * (b - a);
export const height = (i: number) => 0.495 + (0.55 * i) / (rows - 1);
export const theta = (j: number) => (angle * j) / (columns - 1);

export function attachment(body: Body, scale = 1, measure = false) {
  const x = body.basePositions,
    hip = joint(body, 'thigh_r').y,
    rise = joint(body, 'upperarm_r').y - hip;
  let width = 0,
    depth = 0;
  body.regions.forEach((r, i) => {
    if (r !== 0 || Math.abs((x[3 * i + 1] - hip) / rise - 0.77) > 0.08) return;
    width = Math.max(width, Math.abs(x[3 * i]));
    depth = Math.max(depth, x[3 * i + 2]);
  });
  const ids: { vertex: number; start: number; s: number; t: number; sign: number }[] = [];
  const mass = new Float64Array(count),
    reach = new Float64Array(count);
  body.regions.forEach((region, id) => {
    if (region !== 0 || x[3 * id + 2] <= 0) return;
    const p = vector(x, id);
    const a = Math.atan2(Math.abs(p.x) / width, p.z / depth);
    const u = (a / angle) * (columns - 1),
      v = ((p.y - hip) / rise - height(0)) / (height(1) - height(0));
    if (u >= columns - 1 || v < 0 || v >= rows - 1) return;
    const j = Math.floor(u),
      i = Math.floor(v),
      s = u - j,
      t = v - i;
    ids.push({ vertex: id, start: grid(i, j), s, t, sign: Math.sign(p.x) });
    if (!measure) return;
    const radius = Math.hypot(p.x / width, p.z / depth);
    for (let m = Math.max(0, i - 2); m <= Math.min(rows - 1, i + 3); m++)
      for (let n = Math.max(0, j - 2); n <= Math.min(columns - 1, j + 3); n++) {
        const w = Math.exp(-0.55 * ((v - m) ** 2 + (u - n) ** 2));
        mass[grid(m, n)] += w;
        reach[grid(m, n)] += w * radius;
      }
  });
  function transfer(motion: Float32Array) {
    const d = new Float32Array(x.length);
    for (const { vertex, start, s, t, sign } of ids)
      for (let k = 0; k < 3; k++) {
        const a = start * 3 + k,
          b = a + columns * 3;
        const offset = blend(blend(motion[a], motion[a + 3], s), blend(motion[b], motion[b + 3], s), t);
        // Ease lateral travel at the medial attachments. A lifted, close
        // distribution must not pull the two sides through one another.
        d[3 * vertex + k] = k === 0 ? offset * sign * smooth(0, 0.037 * scale, Math.abs(x[3 * vertex])) : offset;
      }
    smoothDelta(d, body.skinTri, 3);
    return d;
  }
  // Integrate only the moving patch and a generous rim of fixed vertices.
  // An offset shared by both endpoints contributes no volume.
  const faces: number[] = [];
  for (let i = 0; i < body.skinTri.length; i += 3) {
    const v = 3 * body.skinTri[i];
    if (Math.abs(x[v + 1] - hip - rise * 0.76) < 0.24 * scale && x[v + 2] > -0.08 * scale)
      faces.push(body.skinTri[i], body.skinTri[i + 1], body.skinTri[i + 2]);
  }
  function section(delta?: Float32Array, fill?: Float32Array, amount = 0) {
    let sum = 0;
    const position = (index: number) => x[index] + scale * ((delta?.[index] ?? 0) + (fill?.[index] ?? 0) * amount);
    for (let i = 0; i < faces.length; i += 3) {
      const a = 3 * faces[i],
        b = 3 * faces[i + 1],
        c = 3 * faces[i + 2];
      const ax = position(a),
        ay = position(a + 1),
        az = position(a + 2);
      const bx = position(b),
        by = position(b + 1),
        bz = position(b + 2);
      const cx = position(c),
        cy = position(c + 1),
        cz = position(c + 2);
      sum += ax * (by * cz - bz * cy) + ay * (bz * cx - bx * cz) + az * (bx * cy - by * cx);
    }
    return (sum * 1000) / (6 * scale ** 3);
  }
  const base = section();
  function shape(fields: Record<string, Float32Array>, recipe: Recipe) {
    const { motion, fill } = bustMotion(fields, recipe, rise / scale);
    const delta = transfer(motion);
    // Mixing independently settled meshes is not volume preserving.
    // Find the small additional fill that restores the requested litres.
    const target = recipe.bust * 2;
    let error = section(delta) - base - target;
    if (target > 0 && Math.abs(error) > 0.001) {
      const adjustment = transfer(fill);
      let prev = 0,
        amount = 0.02;
      for (let i = 0; i < 5; i++) {
        const next = section(delta, adjustment, amount) - base - target;
        if (Math.abs(next) < 0.001 || Math.abs(next - error) < 1e-8) break;
        const step = (next * (amount - prev)) / (next - error);
        prev = amount;
        amount = Math.min(0.75, Math.max(-0.5, amount - step));
        error = next;
      }
      for (let i = 0; i < delta.length; i++) delta[i] += amount * adjustment[i];
    }
    return delta;
  }
  return { width, depth, hip, rise, mass, reach, transfer, shape };
}

// Blend on the material grid first. Skin transfer is linear, so the editor
// only needs to map a single small result to the welded skin per edit.
export function bustMotion(fields: Record<string, Float32Array>, recipe: Recipe, rise: number) {
  const motion = new Float32Array(3 * count),
    load = motion.slice(),
    growth = motion.slice(),
    shearTravel = motion.slice();
  const add = (key: string, weight: number, to = motion) => {
    if (!weight) return;
    const f = fields[key];
    for (let i = 0; i < motion.length; i++) to[i] += f[i] * weight;
  };
  const target = 2 * recipe.bust;
  for (const m of ['Firm', 'Soft']) {
    const w = m === 'Soft' ? recipe.bustDrape : 1 - recipe.bustDrape;
    add('bustBaseLift' + m, recipe.bustLift * w * Math.max(0, 1 - target));
  }
  const hi = target > 2 ? 4 : target > 1 ? 2 : 1;
  const lo = hi === 1 ? 0 : hi / 2;
  const t = (target - lo) / (hi - lo);
  for (const amount of [lo, hi]) {
    if (!amount) continue;
    const share = amount === lo ? 1 - t : t;
    for (const profile of ['Broad', 'Forward']) {
      const w = share * (profile === 'Broad' ? 1 - recipe.bustProjection : recipe.bustProjection);
      const prefix = 'bust_' + recipe.bustPattern + amount + profile;
      add(prefix, w, growth);
      if (recipe.bustGravity) {
        add(prefix + 'FirmFree', w, shearTravel);
        add(prefix + 'SoftFree', -w, shearTravel);
      }
      for (const m of ['Firm', 'Soft']) {
        const weight = w * (m === 'Soft' ? recipe.bustDrape : 1 - recipe.bustDrape);
        if (recipe.bustGravity) {
          add(prefix + m + 'Free', weight * (1 - recipe.bustSupport), load);
          add(prefix + m + 'Held', weight * recipe.bustSupport, load);
        }
        add(prefix + m + 'Lift', weight * recipe.bustLift);
      }
    }
  }
  // Approximate sliding of the superficial layer over the deeper one.
  // Use the difference in settled heights of the two materials averaged
  // along each loaded meridian. Support takes up the sliding allowance.
  const slide = new Float32Array(columns);
  const relaxation = recipe.bustDrape * (1 - recipe.bustSupport) * (recipe.bustGravity ? 1 : 0);
  for (let col = 1; col < columns - 1; col++) {
    let depth = 0,
      travel = 0;
    for (let row = 1; row < rows - 1; row++) {
      const k = 3 * grid(row, col);
      const weight = Math.max(0, growth[k + 2]);
      depth += weight;
      travel += weight * Math.max(0, shearTravel[k + 1]);
    }
    const allowance = 0.019 - 0.012 * smooth(2, 4, target);
    slide[col] = allowance * relaxation * (1 - 0.75 * recipe.bustLift) * Math.tanh(travel / (0.019 * (depth + 0.02)));
  }
  // Carry the mobile layer on an arc from the rib wall. A tetrahedral
  // displacement alone can shear the layer straight down, leaving the
  // upper surface stretched out in front. Limit that extra reach as the
  // suspended mass falls, and recover volume around the lower pole.
  const fill = new Float32Array(motion.length);
  for (let i = 0; i < count; i++) {
    const j = i * 3;
    const y = height(Math.floor(i / columns));
    const a = theta(i % columns);
    // Spread the weight across the lower skin rather than letting the
    // whole fall end in one row at the crease. The sliding cover below
    // the fullest point follows part of its downward motion.
    const lower = smooth(0.81, 0.595, y);
    const below = load[j + 1];
    const adjacent = load[j + 1 + 3 * columns] ?? below;
    const above = load[j + 1 + 6 * columns] ?? adjacent;
    const fall = blend(below, 0.35 * adjacent + 0.65 * above, lower * 0.94 * smooth(0.495, 0.585, y));
    const slip = slide[i % columns] * smooth(0.495, 0.673, y) * smooth(1.045, 0.801, y);
    const drop = Math.max(0, -fall + 0.4 * slip);
    const depth = Math.max(0, growth[j + 2]);
    const length = 0.025 + Math.hypot(growth[j], depth);
    const swing = Math.min(0.86, drop / length);
    const loss = length * (1 - Math.sqrt(1 - swing * swing));
    const swingWeight = smooth(0.0, 0.037, depth) * smooth(0.54, 0.75, y);
    const retract = loss * swingWeight * (1 - 0.75 * recipe.bustLift);
    motion[j] += growth[j] + load[j];
    motion[j + 1] += growth[j + 1] + fall - slip;
    motion[j + 2] += growth[j + 2] + load[j + 2] - retract;
    const shear = smooth(0.0, 0.04, drop);
    fill[j] = growth[j] + depth * 0.8 * shear * smooth(0.35, 1, a);
    fill[j + 1] = growth[j + 1] - depth * shear * lower;
    fill[j + 2] = depth * (1 + shear * (1.1 * lower - 0.5));
  }
  // Tension in the outside layer smooths the lower turn. Preserve the
  // anchored perimeter and the prominence supplied by the pressure solve.
  const saved = motion.slice();
  for (let pass = 0; pass < 5; pass++) {
    saved.set(motion);
    for (let row = 1; row < rows - 1; row++)
      for (let col = 1; col < columns - 1; col++) {
        const center = 3 * grid(row, col);
        const weight = relaxation * smooth(0.845, 0.615, height(row)) * smooth(0.003, 0.045, -load[center + 1]);
        for (let c = 0; c < 3; c++) {
          const k = center + c;
          const mean =
            0.35 * (saved[k - 3 * columns] + saved[k + 3 * columns]) + 0.15 * (saved[k - 3] + saved[k + 3]);
          motion[k] = blend(saved[k], mean, weight);
        }
      }
  }
  // Keep the underside attached to the torso. As tissue settles the
  // rows can crowd at the crease, but must stay in material order.
  const spacing = (height(1) - height(0)) * rise;
  for (let row = 1; row < rows; row++)
    for (let col = 1; col < columns - 1; col++) {
      const j = grid(row, col) * 3 + 1;
      const floor = motion[j - 3 * columns] - 0.8 * spacing;
      const gap = motion[j] - floor;
      if (gap < 0.003) {
        motion[j] = Math.max(floor, motion[j]) + Math.max(0, 0.003 - Math.abs(gap)) ** 2 / 0.012;
      }
    }
  return { motion, fill };
}
