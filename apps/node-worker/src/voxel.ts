/** Models and props of cubes for `studio voxel`: the lab's own exporters, run without a page. */
import fs from 'node:fs';
import {
  DEFAULT_CUBE,
  assetEntry,
  findSubject,
  importVox,
  modelGlb,
  modelOfBody,
  onCubes,
  propSetFiles,
  readBoxes,
  readKitDocument,
  readModel,
  setNamed,
  resolutionFor,
  trimmed,
  writeBoxes,
  type BoxSpec,
  type KitDocument,
  type ModelBody,
  type PixelPicture,
  type SurfaceSetSpec,
} from '@asset-studio/editor-voxel-kit/models';

interface Job {
  files: { path: string; text: string; module?: string }[];
  /** Pixels of the textures, RGBA in base64. */
  pictures?: Record<string, { width: number; height: number; rgba: string }>;
  subject?: string;
  /** Metres across a cube. */
  cube?: number;
  out?: string;
}

const documentOf = (job: Job): KitDocument => readKitDocument(job.files);

function picturesOf(job: Job): Record<string, PixelPicture> {
  return Object.fromEntries(Object.entries(job.pictures ?? {}).map(([id, { width, height, rgba }]) => [id, { width, height, data: Buffer.from(rgba, 'base64') }]));
}

const told = (body: ModelBody) => ({
  cubes: body.grid.cells.reduce((sum, slot) => sum + (slot ? 1 : 0), 0),
  grid: [body.grid.size[0], body.grid.size[2], body.grid.size[1]],
  cube: body.cube,
});

async function exportGlb(job: Job & { rigged?: boolean; texels?: number; file?: string }) {
  const subject = findSubject(documentOf(job), job.subject, job.cube);
  const { body, set, key } = subject;
  const glb = await modelGlb(body, set, picturesOf(job), { rigged: job.rigged, texels: job.texels });
  const { bytes, ...rest } = glb;
  if (job.out) fs.writeFileSync(job.out, bytes);
  const notes: string[] = [];
  if (!set) notes.push('Its surface set was not found, so every cube is magenta.');
  if (!job.rigged && Object.keys(body.clips).length) notes.push('It has clips, which a static mesh leaves out; --rigged keeps them.');
  return { subject: key, bytes: bytes.length, ...told(body), ...rest, asset: assetEntry(body.id, glb, job.file), notes };
}

function exportProps(job: Job & { cellMetres?: number; resolution?: number; name?: string }) {
  const { body, key } = findSubject(documentOf(job), job.subject, job.cube);
  const cell = job.cellMetres ?? 1;
  const boxes = writeBoxes(body, cell);
  const resolution = job.resolution ?? 16;
  const notes: string[] = [];
  if (!onCubes(boxes, resolution)) notes.push(`Its cubes of ${body.cube * 100} cm do not fit an area of ${resolution} cubes to a cell, which would move its edges.`);
  if (Object.keys(body.clips).length) notes.push('Props do not move, so its clips are left out.');
  return { subject: key, ...told(body), name: job.name ?? body.id, resolution: resolutionFor(boxes, cell / body.cube, job.resolution), boxes, notes };
}

/** A prop set for a module: its text, and the assets it names. Meshes are baked here; the Engine packs the cubes. */
async function exportPropSet(job: Job & { set?: string; module?: string }) {
  const document = documentOf(job);
  const { objects, meshes, ...rest } = propSetFiles(document, job.set, job.module);
  const pictures = picturesOf(job);
  const baked = [];
  for (const { asset, file, model } of meshes) {
    const { bytes } = await modelGlb(readModel(model), setNamed(document, model.surfaces), pictures, {});
    baked.push({ asset, file, model: model.id, base64: Buffer.from(bytes).toString('base64') });
  }
  return { ...rest, objects: objects.map(({ asset, file, model }) => ({ asset, file, model: model.id })), source: JSON.stringify(objects.map(({ model }) => model)), meshes: baked };
}

function importProps(job: Job & { resolution?: number; id?: string; surfaces: string }) {
  const { shape } = findSubject(documentOf(job), job.subject);
  if (!shape) throw new Error('that is a model already');
  const resolution = job.resolution ?? shape.resolution;
  const body = trimmed(readBoxes(job.id ?? shape.name, shape.boxes as BoxSpec[], resolution, shape.cellMetres));
  return { ...told(body), model: modelOfBody(body, shape.surfaces ?? job.surfaces) };
}

function importVoxFile(job: Job & { vox: string; id: string; index?: number; surfaces: string }) {
  const set: SurfaceSetSpec | undefined = documentOf(job).sets.find((one) => one.spec.id === job.surfaces)?.spec;
  if (!set) throw new Error(`no surface set "${job.surfaces}"`);
  const { body, colors } = importVox(new Uint8Array(Buffer.from(job.vox, 'base64')), job.id, set, picturesOf(job), { cube: job.cube ?? DEFAULT_CUBE, index: job.index });
  return { ...told(body), colors, model: modelOfBody(body, job.surfaces) };
}

export const VOXEL_METHODS = new Set(['voxel.exportGlb', 'voxel.exportProps', 'voxel.exportPropSet', 'voxel.importProps', 'voxel.importVox']);

export async function handleVoxel(method: string, params: Record<string, unknown>): Promise<unknown> {
  const job = params as unknown as Job;
  switch (method) {
    case 'voxel.exportGlb':
      return exportGlb(job);
    case 'voxel.exportProps':
      return exportProps(job);
    case 'voxel.exportPropSet':
      return exportPropSet(job);
    case 'voxel.importProps':
      return importProps(job as Parameters<typeof importProps>[0]);
    case 'voxel.importVox':
      return importVoxFile(job as Parameters<typeof importVoxFile>[0]);
    default:
      throw new Error(`Unknown voxel method: ${method}`);
  }
}
