import { BufferGeometry, Float32BufferAttribute, Matrix4, Mesh, MeshBasicMaterial, Vector3, type SkinnedMesh } from 'three';
import { exportGLB } from './export';
import type { HumanModel } from './human';
import { extractClothConstraints, type ClothConstraintsSpec } from './kernel/cloth-constraints';
import { classifyMeshGarment } from './vdtm-export';

export interface NedoReport {
  device: string;
  fabric: string;
  steps: number;
  iterations: number;
  clothVerts: number;
  parts: { name: string }[];
}

/** A settled cut in bind space. Save it with the recipe so playback needs no server. */
export interface NedoDrape {
  source: string;
  report: NedoReport;
  positions: Record<string, string>;
}

export type NedoRunner = (data: FormData) => Promise<{ positions: string; report: NedoReport }>;

interface Part {
  name: string;
  garmentName: string;
  vertStart: number;
  vertCount: number;
  triStart: number;
  triCount: number;
  clothConstraints?: ClothConstraintsSpec;
}

const soft = new Set(['top', 'bottom', 'coat', 'waistcoat', 'cloak', 'tabard', 'poncho', 'apron']);

function encode(data: Float32Array): string {
  const bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  let s = '';
  for (let i = 0; i < bytes.length; i += 16384) s += String.fromCharCode(...bytes.subarray(i, i + 16384));
  return btoa(s);
}

function decode(data: string): Float32Array {
  const bytes = Uint8Array.from(atob(data), c => c.charCodeAt(0));
  return new Float32Array(bytes.buffer);
}

export function nedoSource(human: HumanModel): string {
  const shape = Object.entries(human.params).filter(([id]) => !id.startsWith('style.') && !id.endsWith('Color'));
  return JSON.stringify([human.quality, human.clothQuality, shape.sort(([a], [b]) => a.localeCompare(b))]);
}

const original = new WeakMap<BufferGeometry, Float32Array>();

function updateSurface(geo: BufferGeometry, points: Float32Array): void {
  const p = geo.attributes.position;
  p.array.set(points);
  p.needsUpdate = true;
  geo.computeVertexNormals();
  geo.computeBoundingSphere();
  geo.computeBoundingBox();
}

/** Apply all layers together. A stale shirt on a different cut could explode even
 * when the two garments happen to have the same number of vertices. */
export function applyNedoDrape(human: HumanModel, drape: NedoDrape): boolean {
  if (drape.source !== nedoSource(human)) return false;
  const parts = Object.entries(drape.positions).map(([key, data]) =>
    ({ geo: human.meshes[key]?.geometry, points: decode(data) }));
  if (!parts.length || parts.some(({ geo, points }) => !geo || points.length !== geo.attributes.position.count * 3)) return false;
  for (const { geo, points } of parts) {
    if (!original.has(geo)) original.set(geo, Float32Array.from(geo.attributes.position.array));
    updateSurface(geo, points);
  }
  return true;
}

export function resetNedoDrape(human: HumanModel): void {
  for (const mesh of Object.values(human.meshes)) {
    const before = original.get(mesh.geometry);
    if (before) {
      updateSurface(mesh.geometry, before);
      original.delete(mesh.geometry);
    }
  }
}

/** Capture the current pose, not a separately regenerated preset. Keep the exact
 * eight-weight transforms used to bring the solution back to rest space. */
export async function settleNedoDrape(human: HumanModel, run: NedoRunner, fabric = 'tailored'): Promise<NedoDrape> {
  const source = nedoSource(human);
  const parts: Part[] = [];
  const inverses = new Map<string, Matrix4[]>();
  const xyz: number[] = [], indices: number[] = [];
  const point = new Vector3();
  human.root.updateMatrixWorld(true);
  const local = human.root.matrixWorld.clone().invert();
  // The worker measures radial hardware clearance from the pelvis axis.
  const pelvis = human.skeleton.skeleton.getBoneByName('pelvis');
  if (pelvis) {
    const center = pelvis.getWorldPosition(new Vector3()).applyMatrix4(local);
    local.premultiply(new Matrix4().makeTranslation(-center.x, 0, -center.z));
  }

  function append(mesh: Mesh, garmentName: string, geo = mesh.geometry) {
    const a = geo.attributes;
    if (!geo.index) return;
    const tri = geo.index.array as Uint16Array | Uint32Array;
    const part: Part = {
      name: mesh.name, garmentName, vertStart: xyz.length / 3, vertCount: a.position.count,
      triStart: indices.length / 3, triCount: tri.length / 3,
    };
    const toModel = local.clone().multiply(mesh.matrixWorld);
    const sk = mesh as SkinnedMesh;
    const inverse: Matrix4[] = [];
    const posed = new Matrix4(), blend = new Matrix4();
    const rest = original.get(geo);
    const sets = [[a.skinIndex, a.skinWeight], [a.JOINTS_1, a.WEIGHTS_1]];
    if (sk.isSkinnedMesh) sk.skeleton.update();
    for (let i = 0; i < part.vertCount; i++) {
      posed.copy(toModel);
      if (sk.isSkinnedMesh) {
        const mats = sk.skeleton.boneMatrices!;
        blend.elements.fill(0);
        for (const [ids, weights] of sets) {
          if (!ids || !weights) continue;
          for (let j = 0; j < 4; j++) {
            const w = weights.getComponent(i, j);
            if (!w) continue;
            const offset = 16 * ids.getComponent(i, j);
            for (let k = 0; k < 16; k++) blend.elements[k] += w * mats[offset + k];
          }
        }
        posed.multiply(sk.bindMatrixInverse).multiply(blend).multiply(sk.bindMatrix);
      }
      if (rest) point.fromArray(rest, 3 * i);
      else point.fromBufferAttribute(a.position, i);
      point.applyMatrix4(posed);
      xyz.push(point.x, point.y, point.z);
      if (soft.has(garmentName)) inverse.push(posed.clone().invert());
    }
    for (const i of tri) indices.push(part.vertStart + i);
    if (inverse.length) {
      inverses.set(mesh.name, inverse);
      part.clothConstraints = extractClothConstraints(Float32Array.from(xyz.slice(part.vertStart * 3)), tri, mesh.name);
    }
    parts.push(part);
  }

  // Restore hidden skin triangles for contacts while keeping the live rig.
  const body = human.kernel.evaluateMorph(human.params);
  const full = human.kernel.buildSkinGeometry(body, human.kernel.fitSkeleton(body, human.params), human.params, human.quality);
  append(human.meshes['body.skin'], 'skin_body', full);
  full.dispose();
  human.root.traverseVisible(obj => {
    if (!(obj as Mesh).isMesh) return;
    const type = obj.name.startsWith('wardrobe.belt.') ? 'belt'
      : obj.name.startsWith('wardrobe.boots.') ? 'boots' : classifyMeshGarment(obj.name);
    if (soft.has(type) || type === 'belt' || type === 'boots' || type === 'armor') append(obj as Mesh, type);
  });
  // No simulated part means a plain pattern export would be mislabeled as settled.
  if (!inverses.size) throw new Error('NeDO needs at least one visible soft garment.');
  const geom = new BufferGeometry();
  geom.setAttribute('position', new Float32BufferAttribute(xyz, 3));
  geom.setAttribute('uv', new Float32BufferAttribute(new Float32Array(xyz.length / 3 * 2), 2));
  geom.setIndex(indices);
  geom.computeVertexNormals();
  const mesh = new Mesh(geom, new MeshBasicMaterial());
  const data = new FormData();
  try {
    data.set('mesh', new Blob([await exportGLB(mesh)]), 'proxy.glb');
  } finally {
    mesh.material.dispose();
    geom.dispose();
  }
  data.set('parts', new Blob([JSON.stringify({part_ranges: parts})]), 'parametric_parts.json');
  data.set('fabric', fabric);
  const reply = await run(data);
  const result = decode(reply.positions);
  // Reject incomplete solves instead of mixing raw and simulated layers.
  if (result.length !== xyz.length || !result.every(Number.isFinite) || !reply.report.steps ||
      [...inverses.keys()].some(name => !reply.report.parts.some(part => part.name === name))) {
    throw new Error('Incomplete NeDO result. The previous garment shapes were kept.');
  }
  const positions: Record<string, string> = {};
  for (const part of parts) {
    const inverse = inverses.get(part.name);
    if (!inverse) continue;
    const bind = new Float32Array(3 * part.vertCount);
    inverse.forEach((mat, i) => point.fromArray(result, 3 * (i + part.vertStart)).applyMatrix4(mat).toArray(bind, 3 * i));
    positions[part.name] = encode(bind);
  }
  return { source, report: reply.report, positions };
}
