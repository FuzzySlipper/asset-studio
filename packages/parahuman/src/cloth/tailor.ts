import { BufferAttribute, BufferGeometry, Matrix4, SkinnedMesh, Vector3, type Mesh } from 'three';
import type { HumanMaterials } from '../palette';
import { wearsWaistcoat, type HumanParams } from '../params';
import { PointGrid } from './geometry';
import { cutCollar, cutPieces, isTailoredPiece, type PieceMesh, type PieceStyle } from './pieces';
import { contactSurface, mergeSurfaces } from './tailoring';
import { clearCloth, LayersBeneath, lineCloth, seatThick, type Lining } from './thickness';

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

const BOTTOM = /^garment\.(trousers|breeches|jeans|shorts|skirt|kilt|loincloth)$/, OUTER = /^garment\.(cloak|poncho|tabard|apron)$/;
/** Garments that carry pieces or have thickness, innermost first, so that a coat collar finds the shirt collar in place. */
const LAYERS = [BOTTOM, TOP, /^garment\.waistcoat$/, /^garment\.coat$/, OUTER];
const carriers = (meshes: Readonly<Meshes>): string[] => LAYERS.flatMap((worn) => Object.keys(meshes).filter((id) => worn.test(id)));

/** How thick the cloth of a garment is, in metres. Zero leaves it a sheet. */
export function clothThickness(garment: string, params: HumanParams): number {
  const outer = /^garment\.coat$/.test(garment) || OUTER.test(garment) || (garment === 'garment.waistcoat' && !wearsWaistcoat(params));
  return ((outer ? params['outfit.outerThickness'] : params['outfit.clothThickness']) ?? 0) / 1000;
}

/** Everything a garment is worn over, where it is near. */
function beneath(name: string, meshes: Readonly<Meshes>, shape: (mesh: Mesh) => BufferGeometry): LayersBeneath {
  const layer = LAYERS.findIndex((worn) => worn.test(name)), layers: { points: Float32Array; tris: Uint32Array }[] = [];
  const reach = shape(meshes[name]).boundingBox ?? shape(meshes[name]).computeBoundingBox() ?? shape(meshes[name]).boundingBox!;
  for (const [id, mesh] of Object.entries(meshes)) {
    const worn = id.split('.').slice(0, 2).join('.'), at = LAYERS.findIndex((l) => l.test(worn));
    // The inside of a garment is no surface to lie on, and buttons are too small to matter.
    if (!(id === 'body.skin' || (at >= 0 && at < layer)) || /\.(lining|buttons)$/.test(id)) continue;
    const g = shape(mesh), p = g.attributes.position.array, t = g.index?.array, tris: number[] = [];
    if (!t) continue;
    for (let f = 0; f < t.length; f += 3) {
      const near = [0, 1, 2].every((c) => {
        const v = [0, 1, 2].map((k) => p[t[f + k] * 3 + c]), lo = reach.min.getComponent(c), hi = reach.max.getComponent(c);
        return Math.max(...v) > lo - 0.03 && Math.min(...v) < hi + 0.03;
      });
      if (near) tris.push(t[f], t[f + 1], t[f + 2]);
    }
    if (tris.length) layers.push({ points: Float32Array.from(p), tris: Uint32Array.from(tris) });
  }
  return new LayersBeneath(layers);
}

function liningGeometry(lining: Lining, garment: BufferGeometry): BufferGeometry {
  const n = lining.under.length, shares = new Float32Array(n * 3), under = new Uint32Array(n * 3);
  for (let i = 0; i < n; i++) {
    under.fill(lining.under[i], i * 3, i * 3 + 3);
    shares[i * 3] = 1;
  }
  const geo = pieceGeometry({ part: 'pieces', positions: lining.positions, uv: lining.uv, index: lining.index, under, shares, rim: new Uint8Array(n) }, garment);
  // Which garment vertex each point belongs to, for artwork that moves the texture coordinates.
  // Not listed, so that exporters leave it out.
  geo.userData = Object.defineProperty({}, 'under', { value: lining.under });
  return geo;
}

/** The thin sheet a thick garment was made from. */
const sheets = new WeakMap<BufferGeometry, Float32Array>();
export const thinSheet = (geo: BufferGeometry): Float32Array | undefined => sheets.get(geo);

/** Give a garment its thickness, cut its pieces, then close and line its edges. */
function finish(name: string, meshes: Readonly<Meshes>, params: HumanParams, shape: (mesh: Mesh) => BufferGeometry): Map<string, BufferGeometry> {
  const thick = clothThickness(name, params), geo = meshes[name].geometry;
  if (!(thick > 0) || !geo.index || !geo.attributes.uv) return cut(name, meshes, params, shape);
  const grid = beneath(name, meshes, shape), closure = geo.userData.closure as [number, number][] | undefined;
  const sheet = { positions: geo.attributes.position.array as Float32Array, uv: geo.attributes.uv.array as Float32Array, index: Uint32Array.from(geo.index.array) };
  const laidOn = (pieces: Map<string, BufferGeometry>): PointGrid | undefined => {
    const points = [...pieces].filter(([id]) => !id.endsWith('.buttons')).flatMap(([, g]) => Array.from(g.attributes.position.array));
    return points.length ? new PointGrid(Float32Array.from(points)) : undefined;
  };
  // Cut once to see which edges the lapels and collar fold over. Those stay where they are.
  const settled = sheet.positions.slice();
  sheets.set(geo, settled);
  const folds = laidOn(cut(name, meshes, params, shape));
  sheet.positions.set(settled);
  seatThick(sheet, thick, grid, closure, folds);
  const out = cut(name, meshes, params, shape), laid = laidOn(out);
  if (laid) clearCloth(sheet, grid, closure, laid);
  const lining = lineCloth(sheet, thick, grid, closure, laid);
  geo.attributes.position.needsUpdate = true;
  geo.computeVertexNormals();
  geo.computeBoundingBox();
  geo.computeBoundingSphere();
  if (lining) out.set(`${name}.lining`, liningGeometry(lining, geo));
  return out;
}

/** Cut the pieces for a garment as it hangs now. The garment is pressed under its collar on the way. */
function cut(name: string, meshes: Readonly<Meshes>, params: HumanParams, shape: (mesh: Mesh) => BufferGeometry): Map<string, BufferGeometry> {
  const out = new Map<string, BufferGeometry>(), style = { ...pieceStyle(params, name.split('.')[1]), thickness: clothThickness(name, params) }, garment = meshes[name], geo = garment.geometry;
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
    for (const [id, geo] of finish(name, meshes, params, (m) => m.geometry)) {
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
    for (const [id, geo] of finish(name, meshes, params, (m) => out.get(m) ?? m.geometry)) if (meshes[id]) out.set(meshes[id], geo);
  }
  return out;
}
