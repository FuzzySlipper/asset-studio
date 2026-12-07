import { BufferAttribute, BufferGeometry, Float32BufferAttribute, Matrix3, Matrix4, Quaternion, SkinnedMesh, Vector3, Vector4 } from 'three';
import type { HandSpec } from '../anatomy';
import { smoothstep } from '../mesh/geometry';
import { FINGERS, type FingerId } from './bones';
import { digitClearance, digitVertices, skinClearance } from './skin-contact';
import { supportThumbShaft } from './thumb-shaft';
import { seatDistalThumb } from './thumb-contact';

const authoredOffsets = new WeakMap<BufferGeometry, Float32Array>();

/** Restore the sculpted, uncalibrated endpoint before fitting a new skin.
 * Repeated fits on one geometry must give the same contact surface. */
export function resetFistSurface(mesh: SkinnedMesh) {
  const g = mesh.geometry, morph = g.morphAttributes.position![0] as BufferAttribute;
  const base = authoredOffsets.get(g);
  if (base) morph.array.set(base);
  else authoredOffsets.set(g, Float32Array.from(morph.array));
}

function palette(mesh: SkinnedMesh) {
  return mesh.skeleton.bones.map((bone, i) => {
    const m = mesh.bindMatrixInverse.clone().multiply(bone.matrixWorld).multiply(mesh.skeleton.boneInverses[i]).multiply(mesh.bindMatrix);
    const rotation = new Quaternion().setFromRotationMatrix(new Matrix4().extractRotation(m));
    const t = new Vector3().setFromMatrixPosition(m);
    const dual = new Quaternion(t.x / 2, t.y / 2, t.z / 2, 0).multiply(rotation);
    return { linear: new Matrix3().setFromMatrix4(m), rotation, dual };
  });
}

/** Blend rigid transforms for joint volume, then express the difference
 * through the inverse of the ordinary linear skin matrix. The result plays
 * on standard glTF bones and a single morph target. */
function skinPoint(mesh: SkinnedMesh, i: number, bind: Vector3, bones: ReturnType<typeof palette>) {
  const g = mesh.geometry, indices = g.getAttribute('skinIndex'), weights = g.getAttribute('skinWeight');
  const linear = new Matrix3().set(0,0,0,0,0,0,0,0,0);
  const real = new Vector4(0,0,0,0), dual = new Vector4(0,0,0,0);
  const reference = bones[indices.getX(i)].rotation;
  for (let slot = 0; slot < 4; slot++) {
    const w = weights.getComponent(i, slot);
    if (!w) continue;
    const bone = bones[indices.getComponent(i, slot)];
    for (let k = 0; k < 9; k++) linear.elements[k] += w * bone.linear.elements[k];
    const s = reference.dot(bone.rotation) < 0 ? -w : w;
    const a = bone.rotation, b = bone.dual;
    real.x += s*a.x; real.y += s*a.y; real.z += s*a.z; real.w += s*a.w;
    dual.x += s*b.x; dual.y += s*b.y; dual.z += s*b.z; dual.w += s*b.w;
  }
  const length = real.length();
  real.divideScalar(length); dual.divideScalar(length);
  const q = new Quaternion(real.x, real.y, real.z, real.w);
  const translation = new Quaternion(dual.x, dual.y, dual.z, dual.w).multiply(q.clone().conjugate());
  const rigid = bind.clone().applyQuaternion(q).add(new Vector3(translation.x, translation.y, translation.z).multiplyScalar(2));
  return { inverse: linear.invert(), rigid };
}

function relaxThumbWeb(points: Vector3[], triangles: ArrayLike<number>, influence: number[], rest: Vector3[]) {
  const rings = points.map(() => new Set<number>());
  for (let f = 0; f < triangles.length; f += 3) for (let j = 0; j < 3; j++) {
    const a = triangles[f+j], b = triangles[f+(j+1)%3];
    if (influence[a]) rings[a].add(b);
    if (influence[b]) rings[b].add(a);
  }
  const stencils = rings.map((ring, i) => [...ring].map(j => ({ j, w: 1 / Math.sqrt(Math.max(1e-7, rest[i].distanceTo(rest[j]))) })));
  for (let pass = 0; pass < 26; pass++) {
    const previous = points.map(p => p.clone());
    for (let i = 0; i < points.length; i++) {
      if (!influence[i]) continue;
      const avg = new Vector3(); let sum = 0;
      for (const {j,w} of stencils[i]) {
        avg.addScaledVector(previous[j], w); sum += w;
      }
      if (sum) points[i].lerp(avg.divideScalar(sum), influence[i] * 0.62);
    }
  }
}

/** Ease sharply folded triangles locally after the pads meet. The open hand
 * and smooth portions of the closed hand are outside this relaxation. */
function fairFolds(points: Vector3[], index: ArrayLike<number>, rest: Vector3[], active: number[]) {
  const rings = points.map(() => new Set<number>());
  const edges = new Map<number, { a: number; b: number; first: number; opposite: number }>();
  const pairs: { a: number; b: number; c: number; d: number; left: number; right: number }[] = [];
  const faces = Array.from({length: index.length / 3}, (_, f) => [index[3*f],index[3*f+1],index[3*f+2]]);
  faces.forEach((face,f) => face.forEach((a,j) => {
    const b = face[(j+1)%3], c = face[(j+2)%3], key = Math.min(a,b)*points.length + Math.max(a,b);
    rings[a].add(b); rings[b].add(a);
    const e = edges.get(key);
    if (e) pairs.push({a,b,c,d:e.opposite,left:e.first,right:f});
    else edges.set(key,{a,b,first:f,opposite:c});
  }));
  const stencils = rings.map((ring,i) => [...ring].map(j => ({ j, w: 1/Math.sqrt(Math.max(1e-7,rest[i].distanceTo(rest[j]))) })));
  const normals = faces.map(() => new Vector3()), temp = new Vector3();
  for (let pass = 0; pass < 24; pass++) {
    faces.forEach(([a,b,c],i) => normals[i].subVectors(points[b],points[a]).cross(temp.subVectors(points[c],points[a])).normalize());
    const focus = new Map<number, number>();
    for (const edge of pairs) {
      const dot = normals[edge.left].dot(normals[edge.right]);
      if (dot >= 0.69) continue;
      const w = 0.32 + 0.50 * smoothstep(0, 1.4, 0.69 - dot);
      for (const i of [edge.a,edge.b,edge.c,edge.d]) if (active[i] > 0.2) focus.set(i, Math.max(focus.get(i) ?? 0, w));
    }
    if (!focus.size) break;
    const next: [number,Vector3][] = [];
    for (const [i,weight] of focus) {
      const avg = new Vector3(); let sum = 0;
      for (const {j,w} of stencils[i]) { avg.addScaledVector(points[j],w); sum += w; }
      next.push([i, points[i].clone().lerp(avg.divideScalar(sum), weight)]);
    }
    for (const [i,p] of next) points[i].copy(p);
  }
}

/** Adjacent pads share a contact plane when squeezed. Move each side back
 * by its share of the measured overlap, protecting the common digit webs. */
function compressPads(mesh: SkinnedMesh, positions: Vector3[], unit: number) {
  const uv = mesh.geometry.getAttribute('uv');
  const digits = FINGERS.map(name => ({ name, ids: digitVertices(mesh, name).filter(i => uv.getY(i) > 0.37) }));
  const neighbours: Record<FingerId, FingerId[]> = {
    thumb: ['index','middle'], index: ['middle'], middle: ['index','ring'], ring: ['middle','pinky'], pinky: ['ring'],
  };
  let current = positions;
  const contact = new Vector3(), shift = new Vector3();
  for (let pass = 0; pass < 3; pass++) {
    const fields = new Map(digits.map(d => [d.name, digitClearance(mesh, [d.name], i => current[i], true)]));
    const palm = skinClearance(mesh, ['pad'], i => current[i]);
    const next = current.map(p => p.clone());
    let worst = 0;
    for (const {name, ids} of digits) for (const i of ids) {
      const p = current[i], webFade = smoothstep(0.37, 0.46, uv.getY(i));
      if (name !== 'thumb' && uv.getY(i) > 0.79) {
        const d = palm(p, contact);
        if (d < 0 && d > -unit * 0.10) {
          worst = Math.max(worst, -d);
          next[i].add(shift.copy(contact).sub(p).setLength(-d + unit * 0.0015));
        }
      }
      for (const other of neighbours[name]) {
        const d = fields.get(other)!(p, contact);
        if (d >= 0) continue;
        worst = Math.max(worst, -d);
        const share = name === 'thumb' ? 1.02 : 0.58;
        next[i].add(shift.copy(contact).sub(p).multiplyScalar(share * webFade).clampLength(0, unit * 0.035));
      }
    }
    current = next;
    if (worst < unit * 0.0008) break;
  }
  return current;
}

export function sculptClosedHand(mesh: SkinnedMesh, hand: HandSpec) {
  const g = mesh.geometry, pos = g.getAttribute('position'), normal = g.getAttribute('normal');
  const morph = g.morphAttributes.position![0] as BufferAttribute, morphNormals = g.morphAttributes.normal![0] as BufferAttribute;
  const bones = palette(mesh), inverse: Matrix3[] = [], linear: Vector3[] = [], shaped: Vector3[] = [], neutral: Vector3[] = [], web: number[] = [], active: number[] = [];
  const uv = g.getAttribute('uv'), thumb = new Set(digitVertices(mesh, 'thumb'));
  for (let i = 0; i < pos.count; i++) {
    const rest = new Vector3().fromBufferAttribute(pos, i);
    neutral.push(rest.clone());
    const bind = rest.clone().add(new Vector3().fromBufferAttribute(morph, i));
    const {inverse: inv, rigid} = skinPoint(mesh, i, bind, bones);
    const relative = rest.sub(hand.wrist), t = relative.dot(hand.direction) / hand.palmLength, u = relative.dot(hand.widthAxis) / hand.palmLength;
    const live = mesh.getVertexPosition(i, new Vector3()), strength = smoothstep(0.13, 0.35, t);
    inverse.push(inv); linear.push(live); active.push(strength);
    shaped.push(live.clone().lerp(rigid, 0.76 * strength));
    const radialPalm = smoothstep(0.07, 0.22, u) * smoothstep(0.21, 0.40, t) * (1 - smoothstep(0.82, 1.04, t));
    web.push(thumb.has(i) ? Math.max(radialPalm, 0.95) * (1 - smoothstep(0.55, 0.78, uv.getY(i))) : radialPalm);
  }
  // In opposition the fleshy first web gathers against the outside of the
  // folded index. Fit the existing web to that crease in the *posed* frame;
  // a bind-space bulge alone leaves a view through to the other fingertips.
  const samples = g.userData.surfaceSamples as Record<string, number>;
  const upper = samples['firstWeb.dorsal'], lower = samples['firstWeb.pad'];
  const restLip = neutral[upper].clone().lerp(neutral[lower], 0.5);
  const wrist = mesh.skeleton.getBoneByName('hand.' + hand.side)!;
  const worldToMesh = mesh.matrixWorld.clone().invert(), wristToMesh = worldToMesh.clone().multiply(wrist.matrixWorld);
  const radial = hand.widthAxis.clone().transformDirection(wristToMesh);
  const palmar = hand.palmNormal.clone().transformDirection(wristToMesh);
  const along = hand.direction.clone().transformDirection(wristToMesh);
  const joint = (segment: string) => mesh.skeleton.getBoneByName('index.' + segment + '.' + hand.side)!
    .getWorldPosition(new Vector3()).applyMatrix4(worldToMesh);
  const knuckle = joint('02'), radius = hand.fingers[0].radius;
  const dorsalFold = joint('01').lerp(knuckle, 0.59).addScaledVector(radial, radius * 1.20)
    .addScaledVector(along, -radius * 0.32).sub(shaped[upper]).clampLength(0, hand.palmLength * 0.37);
  const thumbIP = mesh.skeleton.getBoneByName('thumb.03.' + hand.side)!.getWorldPosition(new Vector3()).applyMatrix4(worldToMesh);
  const palmarFold = joint('03').lerp(thumbIP, 0.50).addScaledVector(radial, radius * 1.17)
    .sub(shaped[lower]).clampLength(0, hand.palmLength * 0.29);
  const depth = neutral[lower].clone().sub(neutral[upper]).dot(hand.palmNormal);
  for (let i = 0; i < shaped.length; i++) {
    const offset = neutral[i].clone().sub(restLip).divideScalar(hand.palmLength);
    const w = Math.exp(-((offset.dot(hand.widthAxis) / 0.25) ** 2 + (offset.dot(hand.direction) / 0.29) ** 2
      + (offset.dot(hand.palmNormal) / 0.34) ** 2));
    const ends = thumb.has(i) ? 1 - smoothstep(0.77, 0.93, uv.getY(i)) : 1;
    const fraction = smoothstep(0, depth, neutral[i].clone().sub(neutral[upper]).dot(hand.palmNormal));
    shaped[i].addScaledVector(dorsalFold, w * ends * active[i] * (1-fraction))
      .addScaledVector(palmarFold, w * ends * active[i] * fraction);
    // The first dorsal interosseous and the thenar pad rise on opposite
    // sides of the web. Keep a shallow separating fold along the thumb.
    const p = neutral[i].clone().sub(hand.wrist).divideScalar(hand.palmLength);
    const x = p.dot(hand.widthAxis), y = p.dot(hand.direction), z = p.dot(hand.palmNormal);
    const firstDorsal = Math.exp(-(((x - 0.29) / 0.17) ** 2 + ((y - 0.73) / 0.22) ** 2 + ((z - 0.02) / 0.19) ** 2));
    const thenar = Math.exp(-(((x - 0.24) / 0.19) ** 2 + ((y - 0.53) / 0.25) ** 2 + ((z - 0.26) / 0.19) ** 2));
    const fold = Math.exp(-(((x - (0.25 + 0.15 * (y - 0.58))) / 0.052) ** 2 + ((y - 0.65) / 0.21) ** 2 + ((z - 0.22) / 0.18) ** 2));
    const scale = hand.palmLength * ends * active[i];
    shaped[i].addScaledVector(radial, scale * (0.082*firstDorsal + 0.052*thenar - 0.021*fold))
      .addScaledVector(palmar, scale * (0.05*thenar - 0.033*firstDorsal - 0.015*fold))
      .addScaledVector(along, scale * 0.045*firstDorsal);
  }
  relaxThumbWeb(shaped, g.index!.array, web, neutral);
  fairFolds(shaped, g.index!.array, neutral, active);
  const closed = compressPads(mesh, shaped, hand.palmLength);
  fairFolds(closed, g.index!.array, neutral, active);
  supportThumbShaft(mesh, neutral, closed);
  seatDistalThumb(mesh, hand, closed);
  const surface = new BufferGeometry();
  surface.setIndex(g.index); surface.setAttribute('position', new Float32BufferAttribute(closed.flatMap(p => p.toArray()), 3));
  surface.computeVertexNormals();
  const normals = surface.getAttribute('normal');
  for (let i = 0; i < pos.count; i++) {
    const delta = closed[i].clone().sub(linear[i]).applyMatrix3(inverse[i]);
    morph.setXYZ(i, morph.getX(i) + delta.x, morph.getY(i) + delta.y, morph.getZ(i) + delta.z);
    const base = new Vector3().fromBufferAttribute(normal, i);
    const n = new Vector3().fromBufferAttribute(normals, i).applyMatrix3(inverse[i]).normalize().sub(base).multiplyScalar(active[i]);
    morphNormals.setXYZ(i, n.x, n.y, n.z);
  }
  surface.dispose(); morph.needsUpdate = morphNormals.needsUpdate = true;
  g.computeBoundingBox(); g.computeBoundingSphere();
}
