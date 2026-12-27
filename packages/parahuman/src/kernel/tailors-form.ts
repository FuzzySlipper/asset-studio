/**
 * The smooth form trousers are cut and hung over.
 *
 * Cloth laid straight onto the body dips and swells with it, which shows the body's shape through the trousers.
 * Real ones hang from the belly and the seat. So the front and back of the hips are bridged: from side to side
 * between the thighs, and from the belly or the seat down to them. The legs stay as they are. It only adds to the body.
 */
const STEP = 0.01;

/** The upper hull of evenly spaced heights. Gaps (-Infinity) are bridged, but not past the first and last height. */
function bridge(row: Float64Array): void {
  const hull: number[] = [];
  for (let i = 0; i < row.length; i++) {
    if (row[i] === -Infinity) continue;
    while (hull.length > 1) {
      const a = hull[hull.length - 2], b = hull[hull.length - 1];
      if ((row[b] - row[a]) * (i - a) > (row[i] - row[a]) * (b - a)) break;
      hull.pop();
    }
    hull.push(i);
  }
  for (let k = 1; k < hull.length; k++) {
    const a = hull[k - 1], b = hull[k];
    for (let i = a + 1; i < b; i++) row[i] = row[a] + ((row[b] - row[a]) * (i - a)) / (b - a);
  }
}

const ease = (t: number): number => { const c = Math.max(0, Math.min(1, t)); return c * c * (3 - 2 * c); };

/** Lower the crotch to just above `fork`, so there is something for a low seat to hang over. */
function lowerSeat(points: Float32Array, tris: ArrayLike<number>, fork: number, height: number): Float32Array {
  let crotch = Infinity;
  for (let t = 0; t < tris.length; t += 3) for (let k = 0; k < 3; k++) {
    const a = tris[t + k] * 3, b = tris[t + ((k + 1) % 3)] * 3, ax = points[a], bx = points[b];
    if (ax * bx > 0 || Math.max(points[a + 1], points[b + 1]) < fork - 0.05 * height) continue;
    crotch = Math.min(crotch, ax === bx ? Math.min(points[a + 1], points[b + 1]) : points[a + 1] + ((points[b + 1] - points[a + 1]) * ax) / (ax - bx));
  }
  const out = Float32Array.from(points), drop = Math.min(0.05 * height, crotch - fork - 0.004);
  if (!Number.isFinite(crotch) || drop <= 0) return out;
  for (let v = 0; v < points.length; v += 3) {
    const y = points[v + 1], above = y - crotch;
    out[v + 1] = y - drop * (1 - ease((Math.abs(points[v]) - 0.01) / (0.04 * height))) * (1 - ease(above > 0 ? above / (0.1 * height) : -above / (drop + 0.1 * height)));
  }
  return out;
}

/** The body's points with the hips smoothed. `fork` is the height where the trouser legs part. */
export function tailorsForm(body: Float32Array, tris: ArrayLike<number>, fork: number, height: number): Float32Array {
  const points = lowerSeat(body, tris, fork, height), out = Float32Array.from(points);
  const half = 0.13 * height, low = fork - 0.1 * height, high = fork + 0.16 * height;
  const nx = 2 * Math.ceil(half / STEP) + 1, ny = Math.ceil((high - low) / STEP) + 1, x0 = -((nx - 1) / 2) * STEP;
  const sides = [1, -1].map((side) => {
    const field = new Float64Array(nx * ny).fill(-Infinity);
    for (let t = 0; t < tris.length; t += 3) {
      const [a, b, c] = [tris[t] * 3, tris[t + 1] * 3, tris[t + 2] * 3];
      const ax = points[a], ay = points[a + 1], bx = points[b], by = points[b + 1], cx = points[c], cy = points[c + 1];
      if (Math.max(ay, by, cy) < low || Math.min(ay, by, cy) > high || Math.min(Math.abs(ax), Math.abs(bx), Math.abs(cx)) > half + STEP) continue;
      const area = (by - cy) * (ax - cx) + (cx - bx) * (ay - cy);
      if (Math.abs(area) < 1e-12) continue;
      const i1 = Math.min(nx - 1, Math.floor((Math.max(ax, bx, cx) - x0) / STEP)), j1 = Math.min(ny - 1, Math.floor((Math.max(ay, by, cy) - low) / STEP));
      for (let i = Math.max(0, Math.ceil((Math.min(ax, bx, cx) - x0) / STEP)); i <= i1; i++) {
        for (let j = Math.max(0, Math.ceil((Math.min(ay, by, cy) - low) / STEP)); j <= j1; j++) {
          const x = x0 + i * STEP, y = low + j * STEP;
          const u = ((by - cy) * (x - cx) + (cx - bx) * (y - cy)) / area, v = ((cy - ay) * (x - cx) + (ax - cx) * (y - cy)) / area;
          if (u < -1e-6 || v < -1e-6 || u + v > 1 + 1e-6) continue;
          const z = side * (u * points[a + 2] + v * points[b + 2] + (1 - u - v) * points[c + 2]);
          if (z > field[j * nx + i]) field[j * nx + i] = z;
        }
      }
    }
    const form = Float64Array.from(field);
    for (let j = 0; j < ny; j++) bridge(form.subarray(j * nx, (j + 1) * nx));
    const column = new Float64Array(ny);
    for (let i = 0; i < nx; i++) {
      for (let j = 0; j < ny; j++) column[j] = form[j * nx + i];
      bridge(column);
      for (let j = 0; j < ny; j++) form[j * nx + i] = column[j];
    }
    // Round off the creases where two bridges meet.
    for (let pass = 0; pass < 4; pass++) {
      const from = Float64Array.from(form);
      for (let j = 1; j < ny - 1; j++) for (let i = 1; i < nx - 1; i++) {
        const k = j * nx + i, mean = (from[k - 1] + from[k + 1] + from[k - nx] + from[k + nx]) / 4;
        if (mean > -1 && from[k] > -1) form[k] = (from[k] + mean) / 2;
      }
    }
    return { side, field, form };
  });
  const sample = (grid: Float64Array, x: number, y: number): number => {
    const fx = Math.max(0, Math.min(nx - 1.001, (x - x0) / STEP)), fy = Math.max(0, Math.min(ny - 1.001, (y - low) / STEP));
    const i = Math.floor(fx), j = Math.floor(fy), u = fx - i, v = fy - j;
    let sum = 0, weight = 0;
    for (const [k, w] of [[j * nx + i, (1 - u) * (1 - v)], [j * nx + i + 1, u * (1 - v)], [(j + 1) * nx + i, (1 - u) * v], [(j + 1) * nx + i + 1, u * v]]) {
      if (grid[k] > -1 && w > 0) { sum += grid[k] * w; weight += w; }
    }
    return weight > 0.05 ? sum / weight : -Infinity;
  };
  for (let v = 0; v < points.length; v += 3) {
    const x = points[v], y = points[v + 1], z = points[v + 2];
    if (y <= low || y >= high || Math.abs(x) >= half) continue;
    const front = sample(sides[0].field, x, y), back = -sample(sides[1].field, x, y);
    if (!Number.isFinite(front) || !Number.isFinite(back) || front - back < 0.01) continue;
    const middle = (front + back) / 2, { side, form } = sides[z >= middle ? 0 : 1], surface = z >= middle ? front : -back;
    const target = sample(form, x, y);
    if (!(target > surface)) continue;
    // Slim thighs leave a wide gap between them. Filling it out below the fork would make lumps on the legs.
    const most = 0.015 + 0.08 * ease((y - fork + 0.05 * height) / (0.1 * height));
    // Fades out just below the seat, at the outer thigh and at the waist. The small of the back needs no
    // filling, so at the back it stops above the seat.
    const fade = ease((y - low) / (0.13 * height)) * ease(((side > 0 ? high : fork + 0.1 * height) - y) / (0.04 * height)) * ease((half - Math.abs(x)) / 0.03);
    out[v + 2] = z + side * Math.min(most, target - surface) * fade * ease((side * (z - middle)) / Math.max(1e-6, surface - side * middle));
  }
  return out;
}
