/** All pitches here are screen pixels per painted texel at 720p. */
export const REFERENCE_HEIGHT = 720;
export const SECONDARY_LIMIT = 0.20;
export const DEFAULT_TEXEL_TARGET = 2.5;
export const DEFAULT_BODY_PIXELS = 610;

export interface TexelPixels {
  width: number;
  height: number;
  data: Uint8ClampedArray | Uint8Array;
}

/** Detect exact nearest-enlargements. A flat image alone says nothing about its paint grid. */
export function paintedStep({ data, width, height }: TexelPixels): number {
  let step = 16;
  while (width % step || height % step) step /= 2;
  let changed = false;
  for (let y = 0; y < height && step > 1; y++) {
    for (let x = 0; x < width && step > 1; x++) {
      const p = 4 * (y * width + x);
      for (let k = p; k < p + 4; k++) {
        if (x && data[k] !== data[k - 4]) {
          changed = true;
          while (x % step) step /= 2;
        }
        if (y && data[k] !== data[k - 4 * width]) {
          changed = true;
          while (y % step) step /= 2;
        }
      }
    }
  }
  return changed ? step : 1;
}

// The measurement shader writes a tile address, log pitch and map ID to RGBA8.
// Reserve zero for background, occluders and highly foreshortened samples.
export const LOG_ZERO = 128;
export const LOG_SCALE = 16;

export interface TexelGrid {
  columns: number;
  rows: number;
  step: number;
  width: number;
  height: number;
}

export function texelGrid(pixels: TexelPixels, step = paintedStep(pixels)): TexelGrid {
  // Address in logical texels. A tile is a local neighbourhood, not a UV island.
  if (!Number.isInteger(step) || step < 1 || pixels.width % step || pixels.height % step) step = paintedStep(pixels);
  const width = pixels.width / step;
  const height = pixels.height / step;
  const tiles = (length: number) => Math.min(256, Math.ceil(length / 48));
  return { columns: tiles(width), rows: tiles(height), step, width, height };
}

export interface TexelPlan {
  grid: TexelGrid;
  /** Number of painted cells along each axis per tile. Zero leaves the source alone. */
  across: Uint16Array;
  down: Uint16Array;
  /** Log of resulting pitch multiplier, also used for the live overlay. */
  gain: Uint8Array;
}

export interface TexelReport {
  samples: number;
  sourceMedian: number;
  fittedMedian: number;
  sourceInRange: number;
  fittedInRange: number;
  /** Fraction of measured area already coarser than the upper end on the source. */
  sourceLimited: number;
}

export function tileSpan(length: number, tiles: number, index: number): [number, number] {
  return [Math.ceil(index * length / tiles), Math.ceil((index + 1) * length / tiles)];
}

function cellCount(size: number, primary: number, secondary: number, target: number): number {
  const count = (log: number) => Math.max(1, Math.min(size, Math.round(size * 2 ** log / target)));
  const baseline = count(primary);
  // Secondary observations have one fifth of the weight regardless of camera count
  // or zoom. Bound the actual quantized result, including on tiny UV regions.
  const desired = count(primary + (secondary - primary) * 0.2);
  return Math.max(Math.ceil(baseline / (1 + SECONDARY_LIMIT)),
    Math.min(Math.floor(baseline / (1 - SECONDARY_LIMIT)), desired));
}

/** One vote per visible pixel. Equal-area views contribute in proportion to coverage. */
export function fitTexels(
  grids: TexelGrid[], primary: Uint8Array[], secondary: Uint8Array[], target: number,
  preserve: ReadonlySet<number> = new Set(),
): { plans: TexelPlan[]; reports: TexelReport[]; secondaryCoverage: boolean } {
  const plans = grids.map((grid) => {
    const size = grid.columns * grid.rows;
    return { grid, across: new Uint16Array(size), down: new Uint16Array(size), gain: new Uint8Array(size).fill(LOG_ZERO) };
  });

  function collect(frames: Uint8Array[]) {
    const stats = plans.map(({ gain }) => ({ sum: new Float64Array(gain.length), n: new Uint32Array(gain.length) }));
    for (const frame of frames) {
      for (let i = 0; i < frame.length; i += 4) {
        const id = frame[i + 3] - 1;
        if (!grids[id]) continue;
        const tile = frame[i + 1] * grids[id].columns + frame[i];
        stats[id].sum[tile] += (frame[i + 2] - LOG_ZERO) / LOG_SCALE;
        stats[id].n[tile]++;
      }
    }
    return stats;
  }

  const base = collect(primary);
  const extra = collect(secondary);
  plans.forEach(({ grid, across, down, gain }, id) => {
    if (preserve.has(id)) return;
    for (let t = 0; t < gain.length; t++) {
      if (!base[id].n[t]) continue; // A close-up cannot take ownership of a hidden panel.
      const log = base[id].sum[t] / base[id].n[t];
      const other = extra[id].n[t] ? extra[id].sum[t] / extra[id].n[t] : log;
      const [x, x1] = tileSpan(grid.width, grid.columns, t % grid.columns);
      const [y, y1] = tileSpan(grid.height, grid.rows, Math.floor(t / grid.columns));
      across[t] = cellCount(x1 - x, log, other, target);
      down[t] = cellCount(y1 - y, log, other, target);
      const ratio = ((x1 - x) * (y1 - y)) / (across[t] * down[t]);
      gain[t] = Math.min(255, LOG_ZERO + Math.round(LOG_SCALE * 0.5 * Math.log2(ratio)));
    }
  });

  const hist = plans.map(() => ({ source: new Uint32Array(256), fit: new Uint32Array(256), n: 0 }));
  for (const frame of primary) {
    for (let i = 0; i < frame.length; i += 4) {
      const id = frame[i + 3] - 1;
      if (!grids[id]) continue;
      const t = frame[i + 1] * grids[id].columns + frame[i];
      const bin = frame[i + 2];
      hist[id].source[bin]++;
      hist[id].fit[Math.min(255, bin + plans[id].gain[t] - LOG_ZERO)]++;
      hist[id].n++;
    }
  }
  const reports = hist.map(({ source, fit, n }) => {
    let before = 0, after = 0, coarse = 0, a = 0, b = 0, sourceMedian = 0, fittedMedian = 0;
    for (let i = 0; i < 256; i++) {
      const pitch = 2 ** ((i - LOG_ZERO) / LOG_SCALE);
      a += source[i];
      b += fit[i];
      if (n && !sourceMedian && a * 2 >= n) sourceMedian = pitch;
      if (n && !fittedMedian && b * 2 >= n) fittedMedian = pitch;
      if (pitch > target * 1.5) coarse += source[i];
      else if (pitch >= target * 0.75) {
        before += source[i];
        after += fit[i];
      }
    }
    return { samples: n, sourceMedian, fittedMedian, sourceInRange: before / (n || 1),
      fittedInRange: after / (n || 1), sourceLimited: coarse / (n || 1) };
  });
  const secondaryCoverage = extra.some(({ n }, id) => n.some((hits, t) => hits && base[id].n[t]));
  return { plans, reports, secondaryCoverage };
}
