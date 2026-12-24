import { BufferAttribute, Mesh, Ray, Triangle, Vector3, type Object3D, type SkinnedMesh } from 'three';

export type PinMode = 'cloak' | 'tabard' | 'skirt' | 'robe' | 'tunic';

function ramp(lo: number, hi: number, value: number) {
  const t = Math.max(0, Math.min(1, (value - lo) / (hi - lo)));
  return t * t * (3 - 2 * t);
}

/** Shared with pack-garments. Keep sleeve skinning even below the belt. */
export function heldWeight(mode: PinMode, y: number, waist: number, shoulder: number, arm: number) {
  if (mode === 'cloak') return ramp(shoulder - .14, shoulder - .02, y);
  if (mode === 'skirt') return ramp(waist - .11, waist - .02, y);
  const torso = ramp(waist - .10, waist + .01, y);
  return mode === 'tabard' ? torso : Math.max(torso, ramp(.10, .35, arm));
}

const modes: Record<string, PinMode> = {
  coat: 'tunic', robe: 'robe', tunic: 'tunic', skirt: 'skirt', kilt: 'skirt',
  cloak: 'cloak', poncho: 'cloak', apron: 'tabard', tabard: 'tabard', loincloth: 'tabard',
};
interface Surface {
  mesh: Mesh;
  vertices: Vector3[];
  held?: Float32Array;
  outside: Float32Array;
  boots: boolean;
}
interface Face {
  surface: Surface;
  ids: number[];
  tri: Triangle;
  lining: boolean;
}

/** Match rusty-parahuman hold_skirt_under_coat. Only the dressed pair in
 * this export shares pins. Exposed fabric keeps its own release line. */
function holdSkirtUnderCoat(surfaces: Surface[]) {
  const skirt = surfaces.find(s => s.mesh.name === 'garment.skirt');
  const coat = surfaces.find(s => s.mesh.name === 'garment.coat');
  if (!skirt?.held || !coat?.held) return;
  const reach = .060;
  const band = (y: number) => Math.floor(y / reach);
  const rows = new Map<number, number[]>();
  const inner = skirt.vertices, outer = coat.vertices;
  // Include the loose hem in the search so a more distant held vertex
  // cannot override a nearer flexible one.
  for (const [i, point] of outer.entries()) {
    const key = band(point.y);
    const row = rows.get(key);
    if (row) row.push(i);
    else rows.set(key, [i]);
  }
  for (const [i, point] of inner.entries()) {
    if (skirt.held[i] >= 1) continue;
    const y = band(point.y);
    let nearest = reach * reach, pin = 0;
    for (let k = y - 1; k <= y + 1; k++) {
      for (const j of rows.get(k) ?? []) {
        const d = point.distanceToSquared(outer[j]);
        if (d < nearest) {
          nearest = d;
          pin = coat.held[j];
        }
      }
    }
    skirt.held[i] = Math.max(skirt.held[i], pin);
  }
}

// Match rusty-parahuman outside.rs. Cast from held triangle centres through
// a 3 cm grid. Hidden skin and the lining of a boot must not snag loose hems.
function outsideOf(surfaces: Surface[]) {
  const grid = new Map<number, Face[]>();
  const faces: Face[] = [];
  const cell = (x: number) => Math.floor(x / .03);
  const key = (x: number, y: number, z: number) => (x * 4096 + y) * 4096 + z;
  for (const surface of surfaces) {
    const m = surface.mesh, g = m.geometry;
    const vertices = surface.vertices;
    const count = g.index?.count ?? vertices.length;
    for (let i = 0; i + 2 < count; i += 3) {
      const ids = [i, i + 1, i + 2].map(j => g.index?.getX(j) ?? j);
      if (surface.held && ids.some(j => surface.held![j] < .5)) continue;
      const [a,b,c] = ids.map(j => vertices[j]);
      const face = { surface, ids, tri: new Triangle(a,b,c), lining: false };
      faces.push(face);
      for (let x=cell(Math.min(a.x,b.x,c.x)); x<=cell(Math.max(a.x,b.x,c.x)); x++)
        for (let y=cell(Math.min(a.y,b.y,c.y)); y<=cell(Math.max(a.y,b.y,c.y)); y++)
          for (let z=cell(Math.min(a.z,b.z,c.z)); z<=cell(Math.max(a.z,b.z,c.z)); z++) {
            const k = key(x,y,z);
            const bucket = grid.get(k);
            if (bucket) bucket.push(face);
            else grid.set(k,[face]);
          }
    }
  }
  const ray = new Ray(), hit = new Vector3(), point = new Vector3();
  function covered(face: Face, lining: boolean, horizontal = false) {
    face.tri.getNormal(ray.direction);
    face.tri.getMidpoint(ray.origin).addScaledVector(ray.direction, .0001);
    if (horizontal) ray.direction.setY(0).normalize();
    for (let d=0; d <= (lining ? .255 : .09); d+=.015) {
      ray.at(d,point);
      const bucket = grid.get(key(cell(point.x),cell(point.y),cell(point.z)));
      if (!bucket) continue;
      for (const other of bucket) {
        if (other === face || (lining && other.surface !== face.surface)) continue;
        const { a,b,c } = other.tri;
        if (ray.intersectTriangle(a,b,c,lining,hit) &&
          hit.distanceTo(ray.origin) < (lining ? .25 : other.lining ? .08 : .03)) return true;
      }
    }
    return false;
  }
  for (const face of faces) {
    if (face.surface.boots) face.lining = covered(face,true) || covered(face,true,true);
  }
  for (const face of faces) {
    if (!face.lining && !covered(face,false)) {
      for (const i of face.ids) face.surface.outside[i] = 1;
    }
  }
}

/** Mark a private export clone, after any reduction. Loose panels remain
 * ordinary skinned primitives on devices without renderer cloth. */
export function markSolvedGarments(root: Object3D, slots: readonly string[]) {
  const surfaces: Surface[] = [];
  const meshes: Mesh[] = [];
  root.updateMatrixWorld(true);
  root.traverseVisible(o => {
    if ((o as Mesh).isMesh && /^(body\.skin$|garment\.[^.]+$|wardrobe\.(belt|boots)\.|armor\.)/.test(o.name)) meshes.push(o as Mesh);
  });
  const body = meshes.find(m => m.name === 'body.skin');
  if (!body) return;
  body.geometry.computeBoundingBox();
  const box = body.geometry.boundingBox!;
  const height = box.max.y - box.min.y;
  if (!meshes.some(m => modes[m.name.split('.')[1]])) return;
  const belt = meshes.find(m => m.name === 'garment.belt');
  belt?.geometry.computeBoundingBox();
  const waist = belt?.geometry.boundingBox?.getCenter(new Vector3()).y ?? box.min.y + height * .59;
  const shoulder = box.min.y + height * .81;
  for (const mesh of meshes) {
    const geom = mesh.geometry;
    const {position, skinIndex, skinWeight} = geom.attributes;
    const kind = mesh.name.split('.')[1], mode = modes[kind];
    const bind = (mesh as SkinnedMesh).isSkinnedMesh ? (mesh as SkinnedMesh).bindMatrix : mesh.matrixWorld;
    const vertices = Array.from({ length: geom.attributes.position.count }, (_, i) =>
      new Vector3().fromBufferAttribute(geom.attributes.position, i).applyMatrix4(bind));
    const surface: Surface = { mesh, vertices, outside: new Float32Array(position.count), boots: kind === 'boots' };
    surfaces.push(surface);
    const slot = ['tunic','robe'].includes(kind) ? 'top' : ['skirt','kilt','loincloth'].includes(kind) ? 'bottom' : 'cloak';
    if (!mode || !slots.some(s => s === slot || s === kind || s === slot + ':' + kind)) continue;
    const bones = (mesh as SkinnedMesh).skeleton?.bones.map(b => /^(upperarm|lowerarm|hand)_/.test(b.name));
    geom.computeBoundingBox();
    const anchor = mode === 'skirt' ? geom.boundingBox!.max.y : waist;
    surface.held = Float32Array.from({ length: position.count }, (_, i) => {
      let arm = 0;
      if (bones && skinIndex && skinWeight) for (let k=0; k<4; k++) {
        if (bones[skinIndex.getComponent(i,k)]) arm += skinWeight.getComponent(i,k);
      }
      return heldWeight(mode,position.getY(i),anchor,shoulder,arm);
    });
  }
  if (!surfaces.some(s => s.held)) return;
  outsideOf(surfaces);
  // The coat limits motion, without replacing the exposed contact surface.
  holdSkirtUnderCoat(surfaces);
  for (const { mesh, held, outside } of surfaces) {
    mesh.geometry = mesh.geometry.clone();
    mesh.geometry.setAttribute('_OUTSIDE', new BufferAttribute(outside,1));
    if (held) mesh.geometry.setAttribute('_HELD', new BufferAttribute(held,1));
  }
}
