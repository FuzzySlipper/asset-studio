import { Box3, Vector3 } from 'three';
import type { SurfaceCell } from './surface';
import { Visibility } from './visibility';

export type ShellCell = SurfaceCell & { opposite?: SurfaceCell };

// Two sides of a thin shell can land in the same cell. Keep the closest
// sample on each side until the full pose is available for visibility.
export function shellSample(hit: SurfaceCell, previous: ShellCell): ShellCell {
  const near: ShellCell = hit.distance <= previous.distance ? hit : previous;
  const far = near === hit ? previous : hit;
  const alternate = previous.opposite;
  if (near.normal.dot(far.normal) < -0.5) {
    if (near === hit || !alternate || far.distance < alternate.distance) near.opposite = far;
  } else if (alternate) {
    near.opposite = alternate;
  }
  return near;
}

export function exposedSurface(samples: ShellCell[]) {
  const bounds = new Box3();
  const probes = samples.slice();
  for (const c of samples) {
    bounds.expandByPoint(c.center);
    // Identical positions and sizes leave the depth field unchanged.
    if (c.opposite) probes.push(c.opposite);
  }
  const width = 2 * Math.ceil(bounds.getSize(new Vector3()).length() / 2 + 4);
  const ao = new Visibility(probes, width, bounds.getCenter(new Vector3())).ambient(
    probes.map((c) => c.normal),
  );
  let other = samples.length;
  for (let i = 0; i < samples.length; i++) {
    const alternate = samples[i].opposite;
    if (!alternate) continue;
    // Keep the nearer side on a tie or where both sides are exposed.
    if (ao[other] > ao[i] + 0.1) {
      samples[i] = alternate;
      ao[i] = ao[other];
    }
    other++;
  }
  return ao.subarray(0, samples.length);
}
