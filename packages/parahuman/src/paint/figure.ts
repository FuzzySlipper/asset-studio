/** Reads a live Parahuman into the painter's terms: named surfaces and a frame of landmarks. */
import type { BufferGeometry, Mesh, MeshStandardMaterial } from 'three';
import type { HumanModel } from '../human';
import { measureFaceAnchors } from '../kernel/expressions';
import { isLasted } from '../kernel/lasted-shoes';
import { hexToSrgb } from './color';
import { rimOf } from './hairline';
import { classifyMeshGarment } from '../vdtm-export';
import type { PaintFrame, PaintImage, PaintKind, PaintScene, PaintSurface, Vec3 } from './types';

export interface FigureOptions {
  /** Art already on a part, to paint over in its own colours. Return null to paint from the plain colour. */
  art?: (mesh: Mesh) => PaintImage | null;
}

/** A part's own material while it wears paint. Kept off the mesh, whose user data is copied into exports. */
const own = new WeakMap<Mesh, Mesh['material']>();
export function keepOwnMaterial(mesh: Mesh): void {
  if (!own.has(mesh)) own.set(mesh, mesh.material);
}
export function forgetOwnMaterial(mesh: Mesh): void {
  own.delete(mesh);
}
export function ownMaterial(mesh: Mesh): MeshStandardMaterial {
  const m = own.get(mesh) ?? mesh.material;
  return (Array.isArray(m) ? m[0] : m) as MeshStandardMaterial;
}

/** Quick fingerprint of an array, to notice that a shape, a layout or a picture changed. */
export function hashOf(data: ArrayBufferView, seed = 0): number {
  const whole = data.byteOffset % 4 === 0 && data.byteLength % 4 === 0;
  const words = whole ? new Uint32Array(data.buffer, data.byteOffset, data.byteLength / 4) : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  let h = Math.imul(seed + words.length, 0x9e3779b1);
  for (let i = 0; i < words.length; i++) h = Math.imul(h ^ words[i], 0x01000193) ^ (h >>> 15);
  return h;
}

function kindOf(name: string, material: MeshStandardMaterial): PaintKind | null {
  if (name === 'body.skin') return 'skin';
  if (name.endsWith('.lining')) return null;
  if (name === 'head.tusks' || name === 'fantasy.horns' || name === 'fantasy.wings' || name === 'fantasy.wings.claws' || name.startsWith('fantasy.tail') || name.startsWith('fantasy.lower')) {
    return 'leather';
  }
  if (name === 'fantasy.wings.feathers' || name === 'fantasy.wings.membrane') {
    return material.transparent ? null : 'cloth';
  }
  if (name.startsWith('armor.')) return material.metalness > 0.3 ? 'metal' : 'leather';
  if (!name.startsWith('garment.') || /\.(buttons|laces|stitching)$/.test(name)) return null;
  return /boot|shoe|belt|sandal|strap/.test(name) ? 'leather' : 'cloth';
}

/** Parts the painter covers, in painting order. */
export function paintableMeshes(human: HumanModel): { mesh: Mesh; kind: PaintKind }[] {
  const out: { mesh: Mesh; kind: PaintKind }[] = [];
  for (const [name, mesh] of Object.entries(human.meshes)) {
    const g = mesh.geometry;
    const kind = kindOf(name, ownMaterial(mesh));
    if (kind && mesh.visible && g.getAttribute('uv') && g.getIndex()) out.push({ mesh, kind });
  }
  return out;
}

/** What the figure wears that can take a print or a trim, with the colour of its cloth. */
export function paintedGarments(human: HumanModel): { slot: string; label: string; color: string }[] {
  const out = new Map<string, { slot: string; label: string; color: string }>();
  for (const { mesh, kind } of paintableMeshes(human)) {
    if (!mesh.name.startsWith('garment.')) continue;
    const slot = classifyMeshGarment(mesh.name), name = mesh.name.split('.')[1];
    if (kind !== 'cloth' || out.has(slot) || mesh.geometry.userData.rim) continue;
    out.set(slot, { slot, label: name[0].toUpperCase() + name.slice(1), color: `#${ownMaterial(mesh).color.getHexString()}` });
  }
  return [...out.values()];
}

/** Where a closed front really meets. Below the last button it parts. */
function buttoned(g: BufferGeometry): Float32Array {
  const p = g.attributes.position.array;
  return Float32Array.from((g.userData.closure as [number, number][]).filter(([a, b]) => Math.hypot(p[a * 3] - p[b * 3], p[a * 3 + 1] - p[b * 3 + 1], p[a * 3 + 2] - p[b * 3 + 2]) < 0.01)
    .flatMap(([a]) => [p[a * 3], p[a * 3 + 1], p[a * 3 + 2]]));
}

function hairlineOf(human: HumanModel): Vec3[] | null {
  const cap = human.meshes['hair.scalp'], index = cap?.geometry.getIndex();
  return cap?.visible && index ? rimOf(cap.geometry.getAttribute('position').array, index.array) : null;
}

export function paintFrame(human: HumanModel): PaintFrame {
  const m = human.kernel.evaluateMorph(human.params);
  const face = measureFaceAnchors(m.renderPositions, m);
  const at = (id: string): Vec3 | null => (m.landmarks[id] ? [...m.landmarks[id]] : null);
  const hairline = hairlineOf(human);
  const limbs: PaintFrame['limbs'] = [];
  for (const side of ['L', 'R']) {
    const arm = ['shoulder', 'elbow', 'wrist'].map((j) => at(j + side)).filter((p): p is Vec3 => p !== null);
    if (arm.length === 3) {
      // The hand carries on from the forearm for about a third of its length.
      const [e, w] = [arm[1], arm[2]];
      arm.push([w[0] + 0.33 * (w[0] - e[0]), w[1] + 0.33 * (w[1] - e[1]), w[2] + 0.33 * (w[2] - e[2])]);
      limbs.push({ id: 'arm', joints: arm });
    }
    const leg = ['hip', 'knee', 'ankle', 'toe'].map((j) => at(j + side)).filter((p): p is Vec3 => p !== null);
    if (leg.length >= 3) limbs.push({ id: 'leg', joints: leg });
  }
  const [neck, pelvis] = [at('neck'), at('pelvis')];
  if (neck && pelvis) {
    // Landmarks differ on how deep the spine lies. Only its height and line matter here.
    const z = ((at('shoulderL')?.[2] ?? neck[2]) + (at('hipL')?.[2] ?? pelvis[2])) / 2;
    limbs.push({ id: 'spine', joints: [[0, neck[1], z], [0, pelvis[1], z]] });
  }
  return {
    eyeL: [...m.eyeL.center],
    eyeR: [...m.eyeR.center],
    eyeRadius: (m.eyeL.radius + m.eyeR.radius) / 2,
    noseTipY: face.noseTipY,
    mouthY: face.mouthSlitY,
    upperLipY: face.upperLipY,
    lowerLipY: face.lowerLipY,
    chinY: m.landmarks.jaw[1],
    crownY: m.landmarks.crown[1],
    limbs,
    groundY: 0,
    heightM: m.heightM,
    masculine: Math.min(1, Math.max(0, Number(human.params['body.gender'] ?? 0.5))),
    hair: hexToSrgb(String(human.params['style.hairColor'] ?? '#3a2a22')),
    haired: Boolean(human.wig) || !['none', 'bald'].includes(String(human.params['style.hairStyle'] ?? 'bald')),
    ...(hairline ? { hairline } : {}),
  };
}

export function figureScene(human: HumanModel, options: FigureOptions = {}): PaintScene {
  const lasted = isLasted(human.params['outfit.shoes']);
  const surfaces: PaintSurface[] = paintableMeshes(human).map(({ mesh, kind }) => {
    const g = mesh.geometry;
    return {
      id: mesh.name,
      kind,
      ...(kind === 'skin' ? {} : { slot: classifyMeshGarment(mesh.name) }),
      ...((lasted && mesh.name.startsWith('garment.boots')) || mesh.name.startsWith('garment.hat') || mesh.name === 'head.tusks' || mesh.name.startsWith('fantasy.') ? { formed: true } : {}),
      ...(g.userData.closure ? { shut: buttoned(g) } : {}),
      ...(g.userData.rim ? { rim: g.userData.rim as Uint8Array, faced: mesh.name.endsWith('.facing') } : {}),
      positions: Float32Array.from(g.getAttribute('position').array),
      uv: Float32Array.from(g.getAttribute('uv').array),
      index: Uint32Array.from(g.getIndex()!.array),
      color: hexToSrgb(ownMaterial(mesh).color.getHexString()),
      art: options.art?.(mesh) ?? null,
    };
  });
  return { surfaces, frame: paintFrame(human) };
}
