import { SkinnedMesh, Vector3 } from 'three';
import type { HandSpec } from '../anatomy';
import { smoothstep } from '../mesh/geometry';
import { digitClearance, digitVertices } from './skin-contact';

/** Fairing and pad compression can move the low-density fingertip off its
 * original contact. Seat the distal thumb about the actual IP pivot on the
 * finished closed surface. Taper the correction through whole shaft rings. */
export function seatDistalThumb(mesh: SkinnedMesh, hand: HandSpec, closed: Vector3[]) {
  const samples = mesh.geometry.userData.surfaceSamples as Record<string, number>;
  const witnesses = Object.entries(samples).filter(([name]) => name.startsWith('thumb.contact.'));
  const distal = witnesses.filter(([name]) => {
    const [, , station, lane] = name.split('.');
    return Number(station) >= 75 && Number(lane) >= 5;
  }).map(([, i]) => i);
  if (!distal.length) return;

  const field = digitClearance(mesh, ['index', 'middle'], i => closed[i]);
  const tips = [samples['thumb.tip'], samples['thumb.pad']], length = hand.palmLength;
  const closest = distal.reduce((best, i) => field(closed[i]) < field(closed[best]) ? i : best);
  const padGap = field(closed[closest]), tipGap = Math.min(...tips.map(i => field(closed[i])));
  if (padGap <= 0.018 * length && tipGap <= 0.078 * length) return;

  const joint = mesh.skeleton.getBoneByName('thumb.03.' + hand.side)!;
  const pivot = mesh.worldToLocal(joint.getWorldPosition(new Vector3()));
  const uv = mesh.geometry.getAttribute('uv'), point = new Vector3();
  const rotate = (i: number, axis: Vector3, angle: number) =>
    point.copy(closed[i]).sub(pivot).applyAxisAngle(axis, angle * smoothstep(0.56, 0.82, uv.getY(i))).add(pivot);
  const cost = (pad: number, tip: number, skin: number) =>
    8 * Math.max(0, -skin - 0.006 * length) + Math.max(0, pad - 0.012 * length) + 0.8 * Math.max(0, tip - 0.066 * length);
  const axes = [...tips, closest].map(i => {
    const hit = new Vector3(); field(closed[i], hit);
    return closed[i].clone().sub(pivot).cross(hit.sub(pivot)).normalize();
  }).filter(axis => axis.lengthSq() > 0.5);
  let best = cost(padGap, tipGap, Math.min(...witnesses.map(([, i]) => field(closed[i]))));
  let preference = Infinity;
  let selected: { axis: Vector3; angle: number } | undefined;
  for (let degrees = 4; degrees <= 32 && best > 0; degrees += 4) {
    const angle = degrees * Math.PI / 180;
    for (const axis of axes) {
      const gap = (i: number) => field(rotate(i, axis, angle));
      const pad = Math.min(...distal.map(gap)), minimum = Math.min(...witnesses.map(([, i]) => gap(i)));
      const score = cost(pad, Math.min(...tips.map(gap)), minimum);
      const contact = 2 * Math.max(0, -minimum) + 0.25 * Math.abs(pad - 0.005 * length);
      if (score < best || (selected && score === best && contact < preference)) {
        best = score; preference = contact; selected = { axis, angle };
      }
    }
  }
  if (selected) for (const i of digitVertices(mesh, 'thumb')) closed[i].copy(rotate(i, selected.axis, selected.angle));
}
