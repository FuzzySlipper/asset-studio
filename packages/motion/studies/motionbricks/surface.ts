// Independent of contact declarations and the audit's inferred stance.
// Positions must already include scene travel relative to the floor.
type Point = { x: number; y: number; z: number };
type RecordPoint = { mm: number; vertex: number; side: 'L' | 'R'; from: number; to: number };
const round = (x: number) => Math.round(x * 10000) / 10000;

export function surfaceTrace(vertexCount: number) {
  const bands = [1, 3, 6, 15].map((heightMm) => ({
    heightMm,
    start: new Float64Array(vertexCount).fill(-1),
    x: new Float64Array(vertexCount),
    z: new Float64Array(vertexCount),
    peak: null as RecordPoint | null,
  }));
  const px = new Float64Array(vertexCount),
    pz = new Float64Array(vertexCount);
  let dx = 0,
    dz = 0,
    count = 0,
    minY = Infinity;
  const frames: { time: number; side: 'L' | 'R'; minYMm: number; points: number; movementMm: number | null }[] =
    [];
  return {
    sample(index: number, p: Point, time: number, side: 'L' | 'R') {
      minY = Math.min(minY, p.y);
      for (const band of bands) {
        if (p.y > band.heightMm * 0.001) {
          band.start[index] = -1;
          continue;
        }
        if (band.start[index] < 0) {
          band.start[index] = time;
          band.x[index] = p.x;
          band.z[index] = p.z;
          continue;
        }
        // Same material, not the coordinate of the lowest vertex (which
        // can jump between heel and toe even when the boot is stationary).
        const distance = 1000 * Math.hypot(p.x - band.x[index], p.z - band.z[index]);
        if (!band.peak || distance > band.peak.mm)
          band.peak = { mm: distance, vertex: index, side, from: band.start[index], to: time };
        if (band.heightMm === 3) {
          dx += p.x - px[index];
          dz += p.z - pz[index];
          count++;
        }
      }
      px[index] = p.x;
      pz[index] = p.z;
    },
    endFoot(time: number, side: 'L' | 'R') {
      frames.push({
        time: round(time),
        side,
        minYMm: round(minY * 1000),
        points: count,
        movementMm: count ? round((Math.hypot(dx, dz) * 1000) / count) : null,
      });
      dx = dz = count = 0;
      minY = Infinity;
    },
    result() {
      const drift = bands.map(({ heightMm, peak }) => ({
        heightMm,
        peak: peak && { ...peak, mm: round(peak.mm), from: round(peak.from), to: round(peak.to) },
      }));
      const peakPatch = frames.reduce((a, b) => ((a.movementMm ?? -1) >= (b.movementMm ?? -1) ? a : b));
      return { drift, peakPatch };
    },
    at(time: number, side: 'L' | 'R') {
      return frames.find((f) => f.side === side && Math.abs(f.time - time) < 0.0006) ?? null;
    },
  };
}
