import { Vector3, type Mesh } from 'three';
import { smoothstep, type SkinSection } from '../mesh/geometry';
import { digitClearance } from './skin-contact';

function centerOf(points: Vector3[]) {
  return points.reduce((sum, p) => sum.add(p), new Vector3()).divideScalar(points.length);
}

/** Shortest caliper of a skin ring in the plane across the local shaft.
 * Projecting out the longitudinal component also handles the oblique web. */
function caliper(ring: Vector3[], tangent: Vector3) {
  let width = Infinity;
  const axis = new Vector3(), edgeNormal = new Vector3();
  // A supporting edge of the projected hull can span a skin crease.
  for (let i = 0; i < ring.length; i++) {
    for (let j = i + 1; j < ring.length; j++) {
      edgeNormal.subVectors(ring[j], ring[i]).cross(tangent);
      if (edgeNormal.lengthSq() < 1e-18) continue;
      edgeNormal.normalize();
      let lo = Infinity, hi = -Infinity;
      for (const point of ring) {
        const p = point.dot(edgeNormal);
        lo = Math.min(lo, p); hi = Math.max(hi, p);
      }
      if (hi - lo < width) { width = hi - lo; axis.copy(edgeNormal); }
    }
  }
  return { width, axis };
}

function sectionProfile(sections: SkinSection[], i: number, point: (id: number) => Vector3) {
  const section = sections[i];
  let previous = sections[0];
  for (let k = i - 1; k >= 0; k--) {
    if (sections[k].t <= section.t - 0.045) { previous = sections[k]; break; }
  }
  const following = sections.find(s => s.t >= section.t + 0.045) ?? sections[sections.length - 1];
  const tangent = centerOf(following.ring.map(point)).sub(centerOf(previous.ring.map(point))).normalize();
  const ring = section.ring.map(point);
  return { ...caliper(ring, tangent), center: centerOf(ring), tangent, ring };
}

/** Report physical widths for the span between the web and the thumb's
 * outer joint. Each measurement uses the same material ring in both poses. */
export function thumbShaftWidths(mesh: Mesh) {
  const sections = mesh.geometry.userData.thumbSections as SkinSection[];
  const positions = mesh.geometry.getAttribute('position');
  const neutral = (id: number) => new Vector3().fromBufferAttribute(positions, id);
  const live = (id: number) => mesh.getVertexPosition(id, new Vector3());
  return sections.flatMap((section, i) => {
    if (section.t < 0.50 || section.t > 0.67) return [];
    return [{ t: section.t, openWidthMm: sectionProfile(sections, i, neutral).width * 1000,
      widthMm: sectionProfile(sections, i, live).width * 1000 }];
  });
}

/** Web relaxation also runs around the thumb tube. Limit transverse
 * compression on the proximal shaft after that pass, leaving its centreline
 * and the fitted thumb-pad contacts in their authored positions. */
export function supportThumbShaft(mesh: Mesh, rest: Vector3[], closed: Vector3[]) {
  const sections = mesh.geometry.userData.thumbSections as SkinSection[];
  const clearance = digitClearance(mesh, ['index', 'middle'], id => closed[id], true);
  const contact = new Vector3();
  for (let i = 1; i < sections.length; i++) {
    const { t, ring } = sections[i];
    const influence = smoothstep(sections[0].t, 0.49, t) * (1 - smoothstep(0.64, 0.75, t));
    if (!influence) continue;
    const open = sectionProfile(sections, i, id => rest[id]);
    const posed = sectionProfile(sections, i, id => closed[id]);
    if (posed.width >= 0.96 * open.width) continue;
    const target = posed.width + influence * (0.96 * open.width - posed.width);
    // A coarse ring can have two compressed directions. Recheck the
    // caliper as each direction recovers instead of ballooning the ring.
    let narrow = { width: posed.width, axis: posed.axis };
    for (let pass = 0; pass < 5 && narrow.width > 1e-8 && narrow.width < target * 0.995; pass++) {
      const gain = target / narrow.width - 1;
      const midpoint = posed.center.dot(narrow.axis);
      for (const p of posed.ring) p.addScaledVector(narrow.axis, (p.dot(narrow.axis) - midpoint) * gain);
      narrow = caliper(posed.ring, posed.tangent);
    }
    // The pad keeps its contact plane where a neighbouring finger already
    // occupies part of the recovered cross-section.
    for (const id of ring) if (clearance(closed[id], contact) < 0) closed[id].copy(contact);
  }
}
