import fs from 'node:fs';
import path from 'node:path';
import {
  coverBody,
  openClothDevice,
  settleCloth,
  settleStrips,
  splitTriangles,
  SurfaceGrid,
  weldedNormals,
  weldSurface,
  type ClothPart,
  type ClothScene,
  type ClothSettleOptions,
  type ClothSettleResult,
  type HairStrips,
} from '@asset-studio/parahuman/cloth';
import { encodePng } from '@asset-studio/parahuman/skin';
import { renderProof, type ProofPart } from './cloth-proof';
import { GlbMesh } from './glb';

export const CLOTH_METHODS = new Set(['parahuman.settle_cloth', 'parahuman.settle_proxy']);

let gpu: GPU | undefined;

/** Dawn runs WebGPU without a browser. Its entry object must stay reachable, or the process aborts. */
async function openDevice() {
  if (!gpu) {
    const { create, globals } = await import('webgpu');
    Object.assign(globalThis, globals);
    gpu = create([]) as GPU;
  }
  const found = await openClothDevice(gpu);
  if (!found) throw new Error('The cloth settle needs a graphics card with WebGPU support, and this machine has none available.');
  return found;
}

/** Runs one solve on the graphics card and lets go of it again. */
async function onCard<T>(solve: (context: { device: GPUDevice; deviceName: string }) => Promise<T>): Promise<T> {
  const { device, name } = await openDevice();
  const faults: string[] = [];
  device.onuncapturederror = (e) => faults.push(e.error.message);
  try {
    const result = await solve({ device, deviceName: name });
    if (faults.length) throw new Error(`The graphics card reported a fault: ${faults[0].slice(0, 300)}`);
    return result;
  } finally {
    device.destroy();
  }
}

const settle = (scene: ClothScene, options: ClothSettleOptions): Promise<ClothSettleResult> => onCard((context) => settleCloth(scene, options, context));

const bytes = (a: Float32Array) => Buffer.from(a.buffer, a.byteOffset, a.byteLength).toString('base64');

function words(value: unknown, name: string): ArrayBuffer {
  if (typeof value !== 'string' || !value) throw new Error(`The cloth settle needs ${name}.`);
  const raw = Buffer.from(value, 'base64');
  return raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.length) as ArrayBuffer;
}

export async function handleCloth(method: string, params: Record<string, unknown>): Promise<unknown> {
  const options = (params.options ?? {}) as ClothSettleOptions;
  if (method === 'parahuman.settle_cloth' && params.hair) {
    const { strips, width, ground } = params.hair as HairStrips & { ground: Record<string, unknown> };
    const hair = { strips, width, ground: { points: new Float32Array(words(ground.points, 'the ground under the hair')), tris: new Uint32Array(words(ground.tris, 'the ground under the hair')) } };
    return onCard((context) => settleStrips(hair, {}, context));
  }
  if (method === 'parahuman.settle_cloth') {
    const { garments, report } = await settle({
      positions: new Float32Array(words(params.positions, 'positions')),
      indices: new Uint32Array(words(params.indices, 'indices')),
      parts: params.parts as ClothPart[],
    }, options);
    return {
      garments: Object.fromEntries(Object.entries(garments).map(([name, g]) => [name, { ...g, positions: bytes(g.positions) }])),
      report,
    };
  }
  return settleProxy(params, options);
}

const COLORS: Record<string, [number, number, number]> = {
  top: [206, 198, 180], bottom: [140, 128, 116], coat: [120, 142, 172], waistcoat: [170, 120, 96], cloak: [126, 150, 126],
  poncho: [126, 150, 126], tabard: [172, 96, 92], apron: [186, 176, 150], belt: [110, 78, 54], boots: [104, 80, 62], armor: [160, 166, 176],
};

/** Settle an exported proxy.glb in place, keeping its vertex order for the texture and rig stages. */
async function settleProxy(params: Record<string, unknown>, options: ClothSettleOptions) {
  const started = performance.now();
  const file = (key: string) => {
    if (typeof params[key] !== 'string' || !params[key]) throw new Error(`parahuman.settle_proxy requires params.${key}`);
    return path.resolve(params[key]);
  };
  const source = GlbMesh.read(file('source'));
  const { part_ranges: parts } = JSON.parse(fs.readFileSync(file('parts'), 'utf8')) as { part_ranges: ClothPart[] };
  const collider = params.collider ? GlbMesh.read(file('collider')) : null;
  let body: ClothScene['body'];
  if (collider) {
    const ranges = (JSON.parse(fs.readFileSync(file('colliderParts'), 'utf8')) as { part_ranges: ClothPart[] }).part_ranges;
    const skin = ranges.find((p) => p.name === 'body.skin');
    if (skin) body = { positions: collider.positions, indices: collider.indices.slice(skin.triStart * 3, (skin.triStart + skin.triCount) * 3) };
  }
  const { garments, report } = await settle({ positions: source.positions, indices: source.indices, parts, body }, options);

  const trisOf = (p: ClothPart) => source.indices.slice(p.triStart * 3, (p.triStart + p.triCount) * 3).map((v) => v - p.vertStart);
  const positions = Float32Array.from(source.positions);
  const own = parts.find((p) => p.name === 'body.skin');
  const skin = body ?? (own && { positions: source.positions, indices: source.indices.slice(own.triStart * 3, (own.triStart + own.triCount) * 3) });
  const surface = skin && weldSurface(skin.positions, skin.indices), grid = surface && new SurfaceGrid(surface.points, surface.tris);
  for (const part of parts) {
    // The garment's own vertices come before those the solver added.
    const settled = garments[part.name]?.positions.subarray(0, part.vertCount * 3);
    if (!settled) continue;
    const points = settled.slice();
    if (grid && garments[part.name].subdivisions) coverBody(points, trisOf(part), grid);
    positions.set(points, part.vertStart * 3);
  }
  const normals = weldedNormals(positions, source.indices);
  for (const part of parts) {
    const g = garments[part.name];
    // Shade from the finer cloth. The proxy's own triangles are too coarse to follow a fold.
    if (g?.subdivisions) normals.set(weldedNormals(g.positions, splitTriangles(part.vertCount, trisOf(part), g.subdivisions)).subarray(0, part.vertCount * 3), part.vertStart * 3);
  }
  source.write(file('out'), positions, normals);
  if (params.proof) {
    const row = (after: boolean): ProofPart[] => parts.filter((p) => p.triCount > 0).map((p) => {
      const g = after && params.proofFine ? garments[p.name] : undefined;
      return {
        points: g?.positions ?? (after ? positions : source.positions).slice(p.vertStart * 3, (p.vertStart + p.vertCount) * 3),
        tris: splitTriangles(p.vertCount, trisOf(p), g?.subdivisions ?? 0),
        color: COLORS[p.garmentName] ?? (/^skin/.test(p.garmentName) ? [214, 170, 146] : [92, 84, 80]),
      };
    });
    const proof = file('proof');
    fs.mkdirSync(path.dirname(proof), { recursive: true });
    fs.writeFileSync(proof, encodePng(renderProof([row(false), row(true)])));
  }
  if (params.save) {
    fs.writeFileSync(file('save'), JSON.stringify(Object.fromEntries(Object.entries(garments).map(([k, g]) => [k, { ...g, positions: bytes(g.positions) }]))));
  }
  return { ok: true, ...report, totalSeconds: Number(((performance.now() - started) / 1000).toFixed(2)) };
}
