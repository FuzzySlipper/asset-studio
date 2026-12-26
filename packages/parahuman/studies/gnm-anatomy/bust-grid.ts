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
  // Estimate the rib wall directly below the lower fold on each meridian.
  // Use the same elliptical coordinates as the NeDO patch.
  const root = new Float64Array(columns),
    norm = new Float64Array(columns);
  for (const { vertex, start, s } of ids) {
    const p = 3 * vertex;
    const h = (x[p + 1] - hip) / rise;
    if (h > 0.61) continue;
    const r = Math.hypot(x[p] / width, x[p + 2] / depth);
    for (let i = 0; i < columns; i++) {
      const weight = Math.exp(-0.39 * ((start % columns) + s - i) ** 2);
      root[i] += r * weight;
      norm[i] += weight;
    }
  }
  for (let i = 0; i < columns; i++) root[i] = norm[i] ? root[i] / norm[i] : 1;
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
  function section(delta?: Float32Array, fill?: Float32Array, amount = 0, slip?: Float32Array) {
    let sum = 0;
    const position = (index: number) =>
      x[index] +
      scale * ((delta?.[index] ?? 0) + (fill?.[index] ?? 0) * amount) -
      (slip && index % 3 === 1 ? slip[(index - 1) / 3] : 0);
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
  let relaxed: Float32Array | undefined;
  function shape(fields: Record<string, Float32Array>, recipe: Recipe) {
    const { motion, fill, travel } = bustMotion(fields, recipe, rise / scale, width / scale);
    const tapered = (src: Float32Array) => {
      const out = src.slice();
      for (let i = 0; i < count; i++) {
        const axilla = smooth(1.32, 0.72, theta(i % columns));
        for (let k = 0; k < 3; k++) out[3 * i + k] *= axilla;
      }
      return transfer(out);
    };
    const delta = tapered(motion);
    // Some stocky frames have a double fold in the source skin. Relax
    // that crease before applying pressure, including its reference for
    // area preservation. Never relax an unedited body.
    if (!relaxed) {
      relaxed = x.slice();
      smoothDelta(relaxed, body.skinTri, 15);
    }
    const reference = x.slice();
    for (const { vertex: i } of ids) {
      const j = 3 * i;
      const y0 = (x[j + 1] - hip) / rise,
        z0 = x[j + 2];
      const weight =
        smooth(0.08 * scale, 0.135 * scale, z0) *
        smooth(0.5, 0.58, y0) *
        smooth(0.73, 0.63, y0) *
        smooth(0, 0.45, recipe.bust);
      for (let d = 0; d < 3; d++) {
        reference[j + d] += weight * (relaxed[j + d] - x[j + d]);
        delta[j + d] += (reference[j + d] - x[j + d]) / scale;
      }
    }
    // Mixing independently settled meshes is not volume preserving.
    // Find the small additional fill that restores the requested litres.
    const target = recipe.bust * 2;
    const shift = travel ? wallMotion(travel, depth / scale, root) : undefined;
    const slip = shift ? new Float32Array(x.length / 3) : undefined;
    // The outer skin's travel depends on its distance from the wall.
    // Include that change in each volume trial, in actual frame metres.
    const updateSlip = (fill?: Float32Array, amount = 0) => {
      if (!shift || !slip) return;
      for (const { vertex, start, s } of ids) {
        const k = 3 * vertex;
        const h = (x[k + 1] - hip) / rise;
        const sx = (x[k] + (delta[k] + amount * (fill?.[k] ?? 0)) * scale) / width;
        const sz = (x[k + 2] + (delta[k + 2] + amount * (fill?.[k + 2] ?? 0)) * scale) / depth;
        const axilla = smooth(1.25, 0.69, ((start % columns) + s) * theta(1));
        slip[vertex] = scale * shift(sx, sz) * axilla * smooth(0.495, 0.6, h) * smooth(1.0, 0.86, h);
      }
    };
    updateSlip();
    let error = section(delta, undefined, 0, slip) - base - target;
    if (target > 0 && Math.abs(error) > 0.001) {
      const adjustment = tapered(fill);
      let prev = 0,
        amount = 0.02;
      for (let i = 0; i < 5; i++) {
        updateSlip(adjustment, amount);
        const next = section(delta, adjustment, amount, slip) - base - target;
        if (Math.abs(next) < 0.001 || Math.abs(next - error) < 1e-8) break;
        const step = (next * (amount - prev)) / (next - error);
        prev = amount;
        amount = Math.min(1.5, Math.max(-0.5, amount - step));
        error = next;
      }
      for (let i = 0; i < delta.length; i++) delta[i] += amount * adjustment[i];
      updateSlip();
    }
    return { delta, slip, reference };
  }
  return { width, depth, hip, rise, mass, reach, transfer, shape };
}

// Blend on the material grid first. Skin transfer is linear, so the editor
// only needs to map a single small result to the welded skin per edit.
export function bustMotion(fields: Record<string, Float32Array>, recipe: Recipe, rise: number, width: number) {
  const motion = new Float32Array(3 * count),
    load = motion.slice(),
    growth = motion.slice();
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
  const free = recipe.bustGravity ? 1 - recipe.bustSupport : 0;
  const relaxation = recipe.bustDrape * free;
  const spacing = (height(1) - height(0)) * rise;
  const travel = wallSlide(growth, recipe, spacing, width);
  const taper =
    free * (1 - 0.8 * recipe.bustLift) * (1 - 0.8 * recipe.bustProjection) * (0.3 + 0.7 * recipe.bustDrape);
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
    // A small part of the slide follows the bulk. The remaining
    // travel turns the free surface down around the fold in wallMotion.
    const slip = travel ? 0.13 * travel[i] : 0;
    const drop = Math.max(0, -fall + 0.4 * slip);
    const depth = Math.max(0, growth[j + 2]);
    const length = 0.025 + Math.hypot(growth[j], depth);
    const swing = Math.min(0.86, drop / length);
    const loss = length * (1 - Math.sqrt(1 - swing * swing));
    const swingWeight = smooth(0.0, 0.037, depth) * smooth(0.54, 0.75, y);
    const retract = loss * swingWeight * (1 - 0.75 * recipe.bustLift);
    const draw = taper * (0.55 + 0.31 * smooth(0, 4, target)) * smooth(0.752, 1.005, y);
    // Settling concentrates even a broad footprint near its peak. Keep
    // the forward profile distinct by focusing its deepest pressure
    // samples before we normalize the enclosed volume.
    const focus = free * recipe.bustProjection * smooth(0.02, 0.085, depth);
    motion[j] += (growth[j] + load[j]) * (1 - draw);
    motion[j + 1] += growth[j + 1] + fall - slip;
    motion[j + 2] += (growth[j + 2] + load[j + 2] - retract) * (1 - draw) * (1 + 0.18 * focus);
    // Recover the displaced upper volume on the lower surface. Carry
    // some of this fill inwards to avoid splaying the two lobes apart.
    const pool = smooth(1.1, 0.775, y);
    const medial = smooth(0.75, 0.23, a);
    fill[j] = (growth[j] + depth * (0.35 * smooth(0.35, 1, a) - 0.62 * taper * medial)) * pool;
    fill[j + 1] = growth[j + 1] * pool;
    fill[j + 2] = depth * pool * (0.75 + taper * medial * 0.9);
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
  for (let row = 1; row < rows; row++)
    for (let col = 1; col < columns - 1; col++) {
      const j = grid(row, col) * 3 + 1;
      const floor = motion[j - 3 * columns] - 0.8 * spacing;
      const gap = motion[j] - floor;
      if (gap < 0.003) {
        motion[j] = Math.max(floor, motion[j]) + Math.max(0, 0.003 - Math.abs(gap)) ** 2 / 0.012;
      }
    }
  return { motion, fill, travel };
}
// Reduced version of the mobile attachment in Lopes, Clain & Fernandes,
// arXiv:1901.00518, section 2. The NeDO bulk fields are relative to a
// fixed wall. Resolve the remaining tangential freedom on a curved grid
// with one vertical degree of freedom per wall sample. No normal travel.
function wallSlide(growth: Float32Array, r: Recipe, dy: number, width: number) {
  if (!r.bustGravity || !r.bust || r.bustSupport === 1) return;
  const dx = width * theta(1);
  // Minimize spring energy, membrane stretch and gravitational potential.
  // An increase in thickness adds load at fixed gravity. The material
  // constants are authoring values, not fitted patient parameters.
  const stiffness = 10200; // N/m³
  const tension = 14; // N/m
  const weightDensity = 930 * 9.81; // N/m³
  const xForce = tension / (dx * dx),
    yForce = tension / (dy * dy);
  const diagonal = stiffness + 2 * (xForce + yForce);
  const mobility =
    (0.36 + 0.64 * r.bustDrape) * (1 - r.bustSupport) * (1 - 0.8 * r.bustLift) * (1 - 0.55 * r.bustProjection);
  const load = new Float32Array(count);
  const s = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    const angle = theta(i % columns);
    const thickness = Math.max(0, growth[3 * i] * Math.sin(angle) + growth[3 * i + 2] * Math.cos(angle));
    load[i] = weightDensity * thickness * mobility;
  }
  // The lower fold (row zero), medial edge and axillary edge are
  // restrained. The slip decays into unedited skin near the collar.
  // Successive over-relaxation on the fixed 23 × 27 grid.
  for (let pass = 0; pass < 48; pass++) {
    for (let i = 1; i < rows - 1; i++)
      for (let j = 1; j < columns - 1; j++) {
        const k = grid(i, j);
        const value =
          (load[k] + xForce * (s[k - 1] + s[k + 1]) + yForce * (s[k - columns] + s[k + columns])) / diagonal;
        s[k] += 1.53 * (value - s[k]);
      }
  }
  return s;
}

// Use the peak slide along each meridian as a free-surface allowance.
// At the rib wall the shear is zero. Farther out the skin can return
// under the lower pole without driving the attachment into the torso.
function wallMotion(slide: Float32Array, depth: number, root: Float64Array) {
  const amplitude = new Float64Array(columns);
  for (let j = 0; j < columns; j++) {
    for (let i = 0; i < rows; i++) amplitude[j] = Math.max(amplitude[j], slide[grid(i, j)]);
  }
  return (x: number, z: number) => {
    const u = (Math.atan2(Math.abs(x), z) * (columns - 1)) / angle;
    if (u >= columns - 1) return 0;
    const j = Math.floor(u);
    const at = (q: Float64Array) => blend(q[j], q[j + 1], u - j);
    const reach = Math.max(0, (Math.hypot(x, z) - at(root)) * depth);
    return (
      0.96 * at(amplitude) * (1 - 0.6 * smooth(0.4, 1.02, u * theta(1))) * (1 - Math.exp(-((reach / 0.043) ** 1.65)))
    );
  };
}
