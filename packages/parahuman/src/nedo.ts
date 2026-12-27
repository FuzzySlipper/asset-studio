import { BufferAttribute, BufferGeometry, Matrix4, Mesh, Vector3, type SkinnedMesh } from 'three';
import { subdivide, subdividePoints } from './cloth/geometry';
import type { ClothPart, ClothScene, ClothSettleOptions, ClothSettleReport, ClothSettleResult } from './cloth/types';
import type { HumanModel } from './human';
import { applyPose } from './pose';
import { wearsWaistcoat, type HumanParams, type ParamId } from './params';
import { extractClothConstraints } from './kernel/cloth-constraints';
import { isGuard } from './cloth/guards';
import { isTailoredPiece } from './cloth/pieces';
import { relayHair, stripsOf } from './kernel/builder';
import type { HairLay, HairStrips } from './kernel/scalp-hair';
import type { HairSettleResult } from './cloth/hair';
import { bindToSkin, holdsNeck, looseSheet, mixSkin, recutPieces, sleeves } from './cloth/tailor';
import { UNDER_BELT, wrapStrap } from './cloth/tailoring';
import { classifyMeshGarment } from './vdtm-export';

/** Drapes saved before the browser solver carry only the first group of fields. */
export type NedoReport = Pick<ClothSettleReport, 'device' | 'fabric' | 'steps' | 'iterations' | 'clothVerts'>
  & Partial<Omit<ClothSettleReport, 'parts'>> & { parts: { name: string }[] };

/** A settled cut in bind space. Save it with the recipe so playback needs no server. */
export interface NedoDrape {
  source: string;
  report: NedoReport;
  positions: Record<string, string>;
  /** How many times each garment's triangles were split in four. Missing means none. */
  subdivisions?: Record<string, number>;
  /** Bone matrices of the pose the clothes settled in. Missing means the portrait pose. */
  pose?: string;
  /** How loose hair came to rest on them. */
  hair?: NedoHair;
}

/** How far each strip of hair moved. It fits only hair of the same shape, over the clothes it was laid on. */
export interface NedoHair { source: string; /** Points in each strip. */ rows: number[]; moved: string }

export interface NedoRunner {
  (scene: ClothScene, options: ClothSettleOptions, onProgress?: (fraction: number) => void): Promise<ClothSettleResult>;
  hair?: (strips: HairStrips) => Promise<HairSettleResult>;
}

const soft = new Set(['top', 'bottom', 'coat', 'waistcoat', 'cloak', 'tabard', 'poncho', 'apron']);

export function encodeWords(data: Float32Array | Uint32Array): string {
  const bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  let s = '';
  for (let i = 0; i < bytes.length; i += 16384) s += String.fromCharCode(...bytes.subarray(i, i + 16384));
  return btoa(s);
}

export function decodePoints(data: string): Float32Array {
  const bytes = Uint8Array.from(atob(data), c => c.charCodeAt(0));
  return new Float32Array(bytes.buffer);
}

const PIECES = new Set(['outfit.facing', 'outfit.breast', 'outfit.buttons', 'outfit.cuffs', 'outfit.pockets', 'outfit.waistcoatLapels', 'outfit.waistcoatButtons', 'outfit.outerThickness', 'outfit.clothThickness',
  'outfit.bracers', 'outfit.shoulderGuards', 'outfit.kneeGuards', 'outfit.shinGuards', 'outfit.guardThickness', 'outfit.guardStiffness', 'outfit.guardFinish',
  'outfit.toeShape', 'outfit.toeCap', 'outfit.heelHeight', 'outfit.bootCuff', 'outfit.trouserLegs']);

export function nedoSource(human: HumanModel): string {
  const shape = Object.entries(human.params).filter(([id, value]) => !id.startsWith('style.') && !id.endsWith('Color')
    // Pieces are cut after the settle. Only a coat cut for a separate collar hangs differently.
    && !PIECES.has(id) && !(id === 'outfit.lapels' && value === 'soft') && !(id === 'outfit.waistcoat' && !wearsWaistcoat(human.params)))
    .map(([id, value]) => (id === 'outfit.lapels' || id === 'outfit.waistcoat' ? [id, 'cut'] : [id, value]) as [string, HumanParams[ParamId]]);
  return JSON.stringify([human.quality, human.clothQuality, shape.sort(([a], [b]) => a.localeCompare(b))]);
}

const hairSource = ({ params }: HumanModel): string => JSON.stringify((['style.hairStyle', 'style.hairPart', 'style.hairLength', 'style.hairVolume', 'style.hairRecede', 'style.hairFall'] as const).map((id) => params[id]));

function readHair(human: HumanModel, hair: NedoHair | undefined): HairLay | null {
  if (!hair || hair.source !== hairSource(human)) return null;
  const all = decodePoints(hair.moved);
  let at = 0;
  if (all.length !== 3 * hair.rows.reduce((a, b) => a + b, 0) || !all.every(Number.isFinite)) return null;
  return hair.rows.map((n) => Array.from({ length: n }, () => [all[at++], all[at++], all[at++]]));
}

/** The geometry each settled mesh was cut with. */
const pattern = new WeakMap<Mesh, BufferGeometry>();

const SKIN = [['skinIndex', 'skinWeight'], ['JOINTS_1', 'WEIGHTS_1']];

/** Split every triangle in four, carrying UVs, colours and skin weights to the new vertices.
 * Original vertices keep their indices, in the order the cloth settle returns them. */
export function refineGarment(source: BufferGeometry, times: number): BufferGeometry {
  let geo = source.clone(), sides = sleeves.get(source);
  for (let pass = 0; pass < times; pass++) {
    const count = geo.attributes.position.count;
    const { tris, parents } = subdivide(count, Uint32Array.from(geo.index!.array));
    const next = new BufferGeometry();
    for (const g of geo.groups) next.addGroup(g.start * 4, g.count * 4, g.materialIndex);
    for (const [name, attr] of Object.entries(geo.attributes)) {
      const mixed = subdividePoints(attr.array, parents, attr.itemSize);
      const array = new (attr.array.constructor as Float32ArrayConstructor)(mixed.length);
      array.set(mixed);
      next.setAttribute(name, new BufferAttribute(array, attr.itemSize, attr.normalized));
    }
    mixSkin(geo, parents, null, 2, next, count);
    next.setIndex(new BufferAttribute(tris, 1));
    sides = sides && subdividePoints(sides, parents, 1);
    geo = next;
  }
  geo.userData = { ...source.userData };
  if (sides) sleeves.set(geo, sides);
  return geo;
}

/** Bone matrices of the portrait pose. The figure is left as it stands. */
function portraitBones({ root, skeleton }: HumanModel): Float32Array {
  const hands = Object.values(skeleton.handControls), curls = hands.map((h) => h.value);
  const stood = skeleton.skeleton.bones.map((b) => ({ b, at: b.position.clone(), turn: b.quaternion.clone(), size: b.scale.clone() }));
  applyPose(root, skeleton, 'portrait');
  root.updateMatrixWorld(true);
  skeleton.skeleton.update();
  const mats = Float32Array.from(skeleton.skeleton.boneMatrices!);
  hands.forEach((h, i) => { if (curls[i] !== null) h.set(curls[i]!); });
  for (const { b, at, turn, size } of stood) {
    b.position.copy(at);
    b.quaternion.copy(turn);
    b.scale.copy(size);
  }
  root.updateMatrixWorld(true);
  skeleton.skeleton.update();
  return mats;
}

function wrapBelt(meshes: HumanModel['meshes']): Map<Mesh, BufferGeometry> {
  const belt = meshes['garment.belt'] as Mesh | undefined;
  const clothes = Object.values(meshes).filter((m) => m.geometry.index && !isTailoredPiece(m.name) && UNDER_BELT.has(classifyMeshGarment(m.name)));
  if (!belt || !clothes.length) return new Map();
  const geo = (pattern.get(belt) ?? belt.geometry).clone(), at = geo.attributes.position.array as Float32Array;
  at.set(wrapStrap(at, clothes.map((m) => ({ points: m.geometry.attributes.position.array as Float32Array, tris: m.geometry.index!.array as Uint32Array }))));
  geo.computeVertexNormals();
  geo.computeBoundingSphere();
  geo.computeBoundingBox();
  return new Map([[belt, geo]]);
}

/** Swap in new shapes. What a mesh was made with is kept for a reset. */
function change(fresh: Map<Mesh, BufferGeometry>): void {
  for (const [mesh, geo] of fresh) {
    if (pattern.has(mesh)) mesh.geometry.dispose();
    else pattern.set(mesh, mesh.geometry);
    mesh.geometry = geo;
  }
}

/** Lay loose hair down once on what the figure wears now, and show it. Returns null for hair that has no strips.
 * Settle the clothes first, and keep the result with them in `NedoDrape.hair`. */
export async function settleHair(human: HumanModel, host?: NedoRunner | null): Promise<NedoHair | null> {
  const source = hairSource(human), strips = stripsOf(human.meshes);
  if (!strips) return null;
  const { openClothDevice, settleStrips } = await import('./cloth/index');
  const local = await openClothDevice();
  let result: HairSettleResult;
  if (local) {
    try { result = await settleStrips(strips, {}, { device: local.device }); } finally { local.device.destroy(); }
  } else {
    if (!host?.hair) throw new Error('Laying hair needs WebGPU in this browser or a Studio host that can do it.');
    result = await host.hair(strips);
  }
  const { moved } = result;
  if (moved.length !== strips.strips.length || moved.some((s, i) => s.length !== strips.strips[i].path.length)) throw new Error('Incomplete hair. It was left as it was.');
  if (source !== hairSource(human)) return null;
  change(relayHair(human.meshes, moved));
  return { source, rows: moved.map((s) => s.length), moved: encodeWords(Float32Array.from(moved.flat(2))) };
}

/** Apply all layers together. A stale shirt on a different cut could explode even
 * when the two garments happen to have the same number of vertices. */
export function applyNedoDrape(human: HumanModel, drape: NedoDrape): boolean {
  if (drape.source !== nedoSource(human)) return false;
  const parts = Object.entries(drape.positions).map(([key, data]) => {
    const mesh = human.meshes[key] as Mesh | undefined;
    const base = mesh && (pattern.get(mesh) ?? mesh.geometry);
    return { mesh, base, points: decodePoints(data), geo: base && refineGarment(looseSheet(base), drape.subdivisions?.[key] ?? 0) };
  });
  if (!parts.length || parts.some(({ geo, points }) => !geo || points.length !== geo.attributes.position.count * 3)) return false;
  for (const { points, geo } of parts) geo!.attributes.position.array.set(points);
  // The cloth has slid over the body as it settled. From here on it moves with the skin it came to lie on.
  bindToSkin(parts.map(({ mesh, geo }) => [mesh!.name, geo!]), human.meshes['body.skin'] as SkinnedMesh, drape.pose ? decodePoints(drape.pose) : portraitBones(human));
  for (const { mesh, base, geo } of parts) {
    geo!.computeVertexNormals();
    geo!.computeBoundingSphere();
    geo!.computeBoundingBox();
    pattern.set(mesh!, base!);
    mesh!.geometry.dispose();
    mesh!.geometry = geo!;
  }
  // Cutting presses the garment itself. One that did not settle keeps its pattern for a reset.
  for (const [name, mesh] of Object.entries(human.meshes)) if (/^garment\.[a-z]+$/.test(name) && !pattern.has(mesh)) {
    const geo = looseSheet(mesh.geometry).clone();
    pattern.set(mesh, mesh.geometry);
    mesh.geometry = geo;
  }
  // The belt goes around the clothes as they lie now.
  change(wrapBelt(human.meshes));
  // Lapels, cuffs and buttons lie on the cloth, so they are cut again for its new shape.
  change(recutPieces(human.meshes, human.params));
  // Long hair lies on all of that.
  change(relayHair(human.meshes, readHair(human, drape.hair)));
  return true;
}

export function resetNedoDrape(human: HumanModel): void {
  for (const mesh of Object.values(human.meshes)) {
    const base = pattern.get(mesh);
    if (!base) continue;
    mesh.geometry.dispose();
    mesh.geometry = base;
    pattern.delete(mesh);
  }
}

/** Settle in this browser when it has a usable graphics card, or on the given host when it does not.
 * Browsers turn WebGPU off for plain http pages on another machine. */
export async function runNedo(scene: ClothScene, options: ClothSettleOptions, host?: NedoRunner | null, onProgress?: (fraction: number) => void): Promise<ClothSettleResult> {
  const { openClothDevice, settleCloth } = await import('./cloth/index');
  const local = await openClothDevice();
  if (local) {
    try {
      return await settleCloth(scene, options, { device: local.device, deviceName: local.name, onProgress });
    } finally {
      local.device.destroy();
    }
  }
  if (!host) throw new Error('This browser has no WebGPU. Open the page over https or on localhost, or connect a Studio host.');
  return host(scene, options, onProgress);
}

/** A runner that settles on a Studio host. `post` sends the JSON body and returns the JSON reply of
 * the Node worker's `parahuman.settle_cloth`. */
export function hostNedoRunner(post: (body: string) => Promise<unknown>): NedoRunner {
  const cloth: NedoRunner = async ({ positions, indices, parts }, options) => {
    const reply = await post(JSON.stringify({ positions: encodeWords(positions), indices: encodeWords(indices), parts, options })) as {
      garments: Record<string, { positions: string; subdivisions: number }>; report: ClothSettleReport;
    };
    const garments = Object.entries(reply.garments).map(([name, g]) => [name, { ...g, positions: decodePoints(g.positions) }]);
    return { garments: Object.fromEntries(garments), report: reply.report };
  };
  cloth.hair = async ({ strips, width, ground }) => await post(JSON.stringify({ hair: { strips, width, ground: { points: encodeWords(ground.points), tris: encodeWords(ground.tris) } } })) as HairSettleResult;
  return cloth;
}

/** Freeze the pose of one mesh. The result gives the model-space transform of each vertex of any
 * geometry on it. Keep the exact blend, because its inverse brings the solution back to rest space. */
function freezePose(mesh: Mesh, local: Matrix4): (geo: BufferGeometry) => Matrix4[] {
  const toModel = local.clone().multiply(mesh.matrixWorld);
  const sk = mesh as SkinnedMesh;
  if (!sk.isSkinnedMesh) return (geo) => Array.from({ length: geo.attributes.position.count }, () => toModel.clone());
  sk.skeleton.update();
  const mats = Float32Array.from(sk.skeleton.boneMatrices!);
  const before = toModel.multiply(sk.bindMatrixInverse), after = sk.bindMatrix.clone(), blend = new Matrix4();
  return ({ attributes: a }) => Array.from({ length: a.position.count }, (_, i) => {
    blend.elements.fill(0);
    for (const [ids, weights] of SKIN) {
      if (!a[ids] || !a[weights]) continue;
      for (let j = 0; j < 4; j++) {
        const w = a[weights].getComponent(i, j);
        if (!w) continue;
        const offset = 16 * a[ids].getComponent(i, j);
        for (let k = 0; k < 16; k++) blend.elements[k] += w * mats[offset + k];
      }
    }
    return before.clone().multiply(blend).multiply(after);
  });
}

/** Capture the current pose, not a separately regenerated preset. */
export async function settleNedoDrape(human: HumanModel, run: NedoRunner, options: ClothSettleOptions = {}, onProgress?: (fraction: number) => void): Promise<NedoDrape> {
  const source = nedoSource(human);
  const parts: ClothPart[] = [];
  const cloth = new Map<string, { base: BufferGeometry; pose: ReturnType<typeof freezePose> }>();
  const xyz: number[] = [], indices: number[] = [];
  const point = new Vector3();
  human.root.updateMatrixWorld(true);
  const local = human.root.matrixWorld.clone().invert();
  human.skeleton.skeleton.update();
  const bones = encodeWords(Float32Array.from(human.skeleton.skeleton.boneMatrices!));
  // Hardware clearance is measured from the pelvis axis.
  const pelvis = human.skeleton.skeleton.getBoneByName('pelvis');
  if (pelvis) {
    const center = pelvis.getWorldPosition(new Vector3()).applyMatrix4(local);
    local.premultiply(new Matrix4().makeTranslation(-center.x, 0, -center.z));
  }

  function append(mesh: Mesh, garmentName: string, geo = looseSheet(pattern.get(mesh) ?? mesh.geometry)) {
    if (!geo.index) return;
    const tri = geo.index.array as Uint16Array | Uint32Array;
    const part: ClothPart = {
      name: mesh.name, garmentName, vertStart: xyz.length / 3, vertCount: geo.attributes.position.count,
      triStart: indices.length / 3, triCount: tri.length / 3,
    };
    const pose = freezePose(mesh, local);
    // Thickness and guards come after the settle, so they do not change how the cloth falls.
    pose(geo).forEach((posed, i) => {
      point.fromBufferAttribute(geo.attributes.position, i).applyMatrix4(posed);
      xyz.push(point.x, point.y, point.z);
    });
    for (const i of tri) indices.push(part.vertStart + i);
    if (soft.has(garmentName)) {
      cloth.set(mesh.name, { base: geo, pose });
      part.clothConstraints = extractClothConstraints(Float32Array.from(xyz.slice(part.vertStart * 3)), tri, mesh.name, { closure: geo.userData.closure });
      part.clothConstraints.holdNeck = holdsNeck(garmentName, human.params);
    }
    parts.push(part);
  }

  // Restore hidden skin triangles for contacts while keeping the live rig.
  const body = human.kernel.evaluateMorph(human.params);
  const full = human.kernel.buildSkinGeometry(body, human.kernel.fitSkeleton(body, human.params), human.params, human.quality);
  append(human.meshes['body.skin'], 'skin_body', full);
  full.dispose();
  human.root.traverseVisible(obj => {
    if (!(obj as Mesh).isMesh || isTailoredPiece(obj.name) || isGuard(obj.name)) return;
    const type = obj.name.startsWith('wardrobe.belt.') ? 'belt'
      : obj.name.startsWith('wardrobe.boots.') ? 'boots' : classifyMeshGarment(obj.name);
    if (soft.has(type) || type === 'belt' || type === 'boots' || type === 'armor') append(obj as Mesh, type);
  });
  // No simulated part means a plain pattern export would be mislabeled as settled.
  if (!cloth.size) throw new Error('NeDO needs at least one visible soft garment.');
  const { garments, report } = await run({ positions: Float32Array.from(xyz), indices: Uint32Array.from(indices), parts }, options, onProgress);
  const positions: Record<string, string> = {}, subdivisions: Record<string, number> = {};
  for (const [name, { base, pose }] of cloth) {
    const settled = garments[name];
    const geo = settled && refineGarment(base, settled.subdivisions);
    // Reject incomplete solves instead of mixing raw and simulated layers.
    if (!geo || !report.steps || settled.positions.length !== 3 * geo.attributes.position.count || !settled.positions.every(Number.isFinite)) {
      throw new Error('Incomplete NeDO result. The previous garment shapes were kept.');
    }
    const bind = new Float32Array(settled.positions.length);
    pose(geo).forEach((posed, i) => point.fromArray(settled.positions, 3 * i).applyMatrix4(posed.invert()).toArray(bind, 3 * i));
    positions[name] = encodeWords(bind);
    if (settled.subdivisions) subdivisions[name] = settled.subdivisions;
  }
  return { source, report, positions, subdivisions, pose: bones };
}
