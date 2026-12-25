import { BufferAttribute, BufferGeometry, Matrix4, SkinnedMesh, Vector3, type Mesh } from 'three';
import type { HumanMaterials } from '../palette';
import { wearsWaistcoat, type HumanParams } from '../params';
import { cutCollar, cutPieces, isTailoredPiece, type PieceMesh, type PieceStyle } from './pieces';
import { contactSurface, mergeSurfaces } from './tailoring';

type Meshes = Record<string, Mesh>;

const TOP = /^garment\.(tunic|robe|shirt|longsleeve|tee|tank|jerkin)$/;

export const isCutCollar = (neckline: string | undefined): neckline is 'standing' | 'turndown' => neckline === 'standing' || neckline === 'turndown';

/** Whether a garment wears a cut collar, which holds its neck edge while the rest of the cloth settles. */
export const holdsNeck = (garment: string, params: HumanParams): boolean =>
  garment === 'top' ? isCutCollar(params['outfit.neckline'])
    : (garment === 'waistcoat' && wearsWaistcoat(params)) || ((garment === 'coat' || garment === 'waistcoat') && (params['outfit.lapels'] ?? 'soft') !== 'soft');

/** What the pieces of a garment look like. A waistcoat worn under the outerwear has a style of its own. */
export function pieceStyle(params: HumanParams, garment = 'coat'): PieceStyle {
  if (garment === 'waistcoat' && wearsWaistcoat(params)) return {
    lapels: params['outfit.waistcoatLapels'] ?? 'none',
    facing: 'self',
    cuffs: 'plain',
    pockets: params['outfit.pockets'] ?? 'none',
    buttons: params['outfit.waistcoatButtons'] ?? 'horn',
    breast: params['outfit.waistcoat'] === 'double' ? 'double' : 'single',
    closed: true,
  };
  return {
    lapels: params['outfit.lapels'] ?? 'soft',
    facing: params['outfit.facing'] ?? 'self',
    cuffs: params['outfit.cuffs'] ?? 'plain',
    pockets: params['outfit.pockets'] ?? 'none',
    buttons: params['outfit.buttons'] ?? 'none',
    breast: params['outfit.breast'] ?? 'single',
  };
}

const wanted = (s: PieceStyle): boolean => ['notched', 'peak', 'shawl'].includes(s.lapels) || s.cuffs === 'turned' || s.pockets === 'flaps' || s.buttons !== 'none' || Boolean(s.closed);

const SKIN = [['skinIndex', 'skinWeight'], ['JOINTS_1', 'WEIGHTS_1']];

/**
 * Give new vertices the skin weights of the vertices they came from, `per` parents each. Bone numbers
 * cannot be averaged, so add the parents up by bone and keep the strongest.
 */
export function mixSkin(source: BufferGeometry, parents: ArrayLike<number>, shares: ArrayLike<number> | null, per: number, target: BufferGeometry, start: number): void {
  const sets = SKIN.filter(([ids]) => source.attributes[ids]);
  if (!sets.length) return;
  for (let m = 0; m < parents.length; m += per) {
    const sum = new Map<number, number>();
    for (let p = 0; p < per; p++) for (const [ids, weights] of sets) for (let j = 0; j < 4; j++) {
      const w = source.attributes[weights].getComponent(parents[m + p], j) * (shares ? shares[m + p] : 1);
      const bone = source.attributes[ids].getComponent(parents[m + p], j);
      if (w) sum.set(bone, (sum.get(bone) ?? 0) + w);
    }
    const top = [...sum].sort((x, y) => y[1] - x[1]).slice(0, sets.length * 4);
    const total = top.reduce((s, [, w]) => s + w, 0) || 1;
    for (let k = 0; k < sets.length * 4; k++) {
      const [bone, w] = top[k] ?? [0, 0];
      target.attributes[sets[k >> 2][0]].setComponent(start + m / per, k & 3, bone);
      target.attributes[sets[k >> 2][1]].setComponent(start + m / per, k & 3, w / total);
    }
  }
}

function pieceGeometry(piece: PieceMesh, garment: BufferGeometry): BufferGeometry {
  const geo = new BufferGeometry(), n = piece.positions.length / 3;
  geo.setAttribute('position', new BufferAttribute(piece.positions, 3));
  geo.setAttribute('uv', new BufferAttribute(piece.uv, 2));
  for (const name of SKIN.flat()) {
    const from = garment.attributes[name];
    if (from) geo.setAttribute(name, new BufferAttribute(new (from.array.constructor as Float32ArrayConstructor)(n * 4), 4));
  }
  mixSkin(garment, piece.under, piece.shares, 3, geo, 0);
  geo.setIndex(new BufferAttribute(piece.index, 1));
  // The painter runs trims along this edge only.
  geo.userData.rim = piece.rim;
  geo.computeVertexNormals();
  geo.computeBoundingSphere();
  geo.computeBoundingBox();
  return geo;
}

/** Garments that carry pieces, innermost first, so that a coat collar finds the shirt collar in place. */
const carriers = (meshes: Readonly<Meshes>): string[] => [TOP, /^garment\.waistcoat$/, /^garment\.coat$/].flatMap((worn) => Object.keys(meshes).filter((id) => worn.test(id)));

/** Cut the pieces for a garment as it hangs now. The garment is pressed under its collar on the way. */
function cut(name: string, meshes: Readonly<Meshes>, params: HumanParams, shape: (mesh: Mesh) => BufferGeometry): Map<string, BufferGeometry> {
  const out = new Map<string, BufferGeometry>(), style = pieceStyle(params, name.split('.')[1]), garment = meshes[name], geo = garment.geometry;
  const bones = (garment as SkinnedMesh).skeleton, top = TOP.test(name), neckline = params['outfit.neckline'];
  if (!(top ? isCutCollar(neckline) : wanted(style)) || !bones || !geo.index || !geo.attributes.uv) return out;
  const rest = (bone: string): Vector3 | null => {
    const i = bones.bones.findIndex((b) => b.name === bone);
    return i < 0 ? null : new Vector3().setFromMatrixPosition(new Matrix4().copy(bones.boneInverses[i]).invert());
  };
  const neck = rest('neck_01'), pelvis = rest('pelvis');
  if (!neck || !pelvis) return out;
  const heightM = params['frame.height'], inner: number[] = [], over: ReturnType<typeof contactSurface>[] = [], laid: typeof over = [];
  for (const [id, mesh] of Object.entries(meshes)) {
    const under = id.replace(/\.pieces$/, ''), worn = !top && under !== name && (TOP.test(under) || under === 'garment.waistcoat');
    if (id !== 'body.skin' && !worn) continue;
    const g = shape(mesh), p = g.attributes.position.array as Float32Array, t = g.index?.array;
    if (!t) continue;
    if (worn && under === id) over.push(contactSurface(p, Uint32Array.from(t)));
    if (name === 'garment.coat' && id === 'garment.waistcoat.pieces') laid.push(contactSurface(p, Uint32Array.from(t)));
    for (let f = 0; f < t.length; f += 3) {
      const y = [0, 1, 2].map((k) => p[t[f + k] * 3 + 1]);
      // The chin juts out over a collar and is no reason to widen it.
      if (Math.max(...y) < neck.y - 0.06 * heightM || (id === 'body.skin' && Math.max(...y) > neck.y + 0.03 * heightM)) continue;
      for (let k = 0; k < 3; k++) for (let d = 0; d < 3; d++) inner.push(p[t[f + k] * 3 + d]);
    }
  }
  const flat = { positions: geo.attributes.position.array, uv: geo.attributes.uv.array, index: geo.index.array };
  const body = {
    heightM, inner, neck: [0, neck.y, neck.z] as [number, number, number], waistY: pelvis.y + 0.1 * heightM, hipY: pelvis.y - 0.02 * heightM,
    buttonSide: params['body.gender'] > 0.5 ? -1 as const : 1 as const, ...(over.length ? { over: mergeSurfaces(over) } : {}), ...(laid.length ? { laid: laid[0] } : {}),
  };
  const { pieces, cloth } = top && isCutCollar(neckline) ? cutCollar(flat, neckline, style.buttons !== 'none', body) : cutPieces(flat, style, body, name === 'garment.coat');
  if (!pieces.length) return out;
  geo.attributes.position.array.set(cloth);
  geo.attributes.position.needsUpdate = true;
  geo.computeVertexNormals();
  for (const p of pieces) out.set(`${name}.${p.part}`, pieceGeometry(p, geo));
  return out;
}

/** Hang collars, lapels, cuffs, flaps and buttons on freshly built garments. */
export function addTailoredPieces(meshes: Meshes, params: HumanParams, materials: HumanMaterials): void {
  for (const name of carriers(meshes)) {
    const garment = meshes[name] as SkinnedMesh, own = name === 'garment.waistcoat' && wearsWaistcoat(params);
    const facing = params['outfit.facing'] === 'accent' ? materials.accent : materials.velvet, button = own ? materials.waistcoatButton : materials.button;
    for (const [id, geo] of cut(name, meshes, params, (m) => m.geometry)) {
      const part = id.split('.')[2];
      const mesh = new SkinnedMesh(geo, part === 'buttons' ? button : part === 'facing' ? facing : garment.material);
      mesh.name = id;
      mesh.userData.part = garment.userData.part;
      mesh.bind(garment.skeleton, garment.bindMatrix);
      mesh.frustumCulled = false;
      garment.parent?.add(mesh);
      meshes[id] = mesh;
    }
  }
}

/** Cut the pieces again after their garments took a new shape. Returns the geometry each piece now needs. */
export function recutPieces(meshes: Readonly<Meshes>, params: HumanParams): Map<Mesh, BufferGeometry> {
  const out = new Map<Mesh, BufferGeometry>();
  for (const name of carriers(meshes)) {
    if (!Object.keys(meshes).some((id) => isTailoredPiece(id) && id.startsWith(`${name}.`))) continue;
    for (const [id, geo] of cut(name, meshes, params, (m) => out.get(m) ?? m.geometry)) if (meshes[id]) out.set(meshes[id], geo);
  }
  return out;
}
