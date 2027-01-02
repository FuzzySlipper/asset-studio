/** Models and props of cubes for `studio voxel`: the lab's own exporters, run without a page. */
import fs from 'node:fs';
import {
  BLANK_REFERENCES,
  DEFAULT_CUBE,
  assetEntry,
  besideFile,
  compositeOver,
  cropped,
  cutPicture,
  encodeRgbaPng,
  findSubject,
  hasTransparency,
  importPiece,
  importViews,
  importVox,
  modelGlb,
  modelOfBody,
  onCubes,
  pictureBackdrop,
  printJson,
  propSetFiles,
  putField,
  putMark,
  putPiece,
  putPieceReferences,
  putTexturedSurface,
  readBoxes,
  readKitDocument,
  readModel,
  legendEntry,
  parseSlopeSpec,
  setNamed,
  resolutionFor,
  samplePalette,
  shownOf,
  trimmed,
  withoutBackdrop,
  writeBoxes,
  type BoxSpec,
  type FoliageLayerSpec,
  type GroundSkirtSpec,
  type KitDocument,
  type ModelBody,
  type PictureSpec,
  type PixelPicture,
  type ReferencesSpec,
  type SlopeSpec,
  type SurfaceSetSpec,
  type ViewName,
  type VoxelModelSpec,
  type WoodExportSpec,
} from '@asset-studio/editor-voxel-kit/models';

/** Pixels, RGBA in base64. */
interface Sent {
  width: number;
  height: number;
  rgba: string;
}

interface Job {
  files: { path: string; text: string; module?: string; readonly?: boolean }[];
  /** The textures, by their ids. */
  pictures?: Record<string, Sent>;
  /** What the models' pictures show, by their paths from the folder of the file. */
  images?: Record<string, Sent>;
  subject?: string;
  /** Metres across a cube. */
  cube?: number;
  out?: string;
}

const documentOf = (job: Job): KitDocument => readKitDocument(job.files);

const received = ({ width, height, rgba }: Sent): PixelPicture => ({ width, height, data: Buffer.from(rgba, 'base64') });

function picturesOf(job: Job): Record<string, PixelPicture> {
  return Object.fromEntries(Object.entries(job.pictures ?? {}).map(([id, sent]) => [id, received(sent)]));
}

const imageOf = (job: Job, { image }: PictureSpec): PixelPicture | null => {
  const sent = image === undefined ? undefined : job.images?.[besideFile('', image)];
  return sent ? received(sent) : null;
};

/** What the pictures of a model show, by their names. */
function shownIn(job: Job, body: ModelBody, pictureBg?: string): Record<string, PixelPicture> {
  return Object.fromEntries(
    Object.entries(body.pictures ?? {}).flatMap(([name, spec]) => {
      const image = imageOf(job, spec);
      if (!image) return [];
      const shown = shownOf(spec, image);
      return [[name, pictureBg ? compositeOver(shown, pictureBg) : shown]];
    }),
  );
}

const png = async ({ width, height, data }: PixelPicture): Promise<string> => Buffer.from(await encodeRgbaPng(width, height, data)).toString('base64');

const HEX_COLOR = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;

function setOf(job: Job, id: string): SurfaceSetSpec {
  const set = documentOf(job).sets.find((one) => one.spec.id === id)?.spec;
  if (!set) throw new Error(`no surface set "${id}"`);
  return set;
}

const told = (body: ModelBody) => ({
  cubes: body.grid.cells.reduce((sum, slot) => sum + (slot ? 1 : 0), 0),
  grid: [body.grid.size[0], body.grid.size[2], body.grid.size[1]],
  cube: body.cube,
});

async function exportGlb(
  job: Job & {
    rigged?: boolean;
    texels?: number;
    file?: string;
    wood?: WoodExportSpec;
    foliage?: FoliageLayerSpec;
    foliageAtlas?: Sent;
    groundSkirt?: GroundSkirtSpec;
    groundSkirtTexture?: Sent;
    treeMode?: boolean;
  },
) {
  const subject = findSubject(documentOf(job), job.subject, job.cube);
  const { body, set, key } = subject;
  const foliageSpec = body.foliage || job.foliage ? ({ ...body.foliage, ...job.foliage } as FoliageLayerSpec) : undefined;
  const skirtSpec = body.groundSkirt || job.groundSkirt ? ({ ...body.groundSkirt, ...job.groundSkirt } as GroundSkirtSpec) : undefined;
  let foliageAtlas = job.foliageAtlas ? received(job.foliageAtlas) : undefined;
  if (!foliageAtlas && foliageSpec?.atlas) {
    const sent = job.images?.[besideFile('', foliageSpec.atlas)];
    if (sent) foliageAtlas = received(sent);
  }
  let groundSkirtTexture = job.groundSkirtTexture ? received(job.groundSkirtTexture) : undefined;
  if (!groundSkirtTexture && skirtSpec?.texture) {
    const sent = job.images?.[besideFile('', skirtSpec.texture)];
    if (sent) groundSkirtTexture = received(sent);
  }
  const glb = await modelGlb(body, set, picturesOf(job), {
    rigged: job.rigged,
    texels: job.texels,
    images: shownIn(job, body),
    wood: job.wood,
    foliage: foliageSpec,
    foliageAtlas,
    groundSkirt: skirtSpec,
    groundSkirtTexture,
    treeMode: job.treeMode,
  });
  const { bytes, ...rest } = glb;
  if (job.out) fs.writeFileSync(job.out, bytes);
  const notes: string[] = [];
  for (const [name, spec] of Object.entries(body.pictures ?? {})) if (!imageOf(job, spec)) notes.push(`Its picture ${name} has no image here, so the mesh is without it.`);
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
  if (body.marks.some((mark) => mark.slope !== undefined)) notes.push('Props of boxes are whole cubes, so its slopes are left out.');
  if (Object.keys(body.clips).length) notes.push('Props do not move, so its clips are left out.');
  return { subject: key, ...told(body), name: job.name ?? body.id, resolution: resolutionFor(boxes, cell / body.cube, job.resolution), boxes, notes };
}

/** A prop set for a module: its text, and the assets it names. Meshes are baked and pictures cut out here; the Engine packs the cubes. */
async function exportPropSet(job: Job & { set?: string; module?: string; pictureBg?: string }) {
  if (job.pictureBg && !HEX_COLOR.test(job.pictureBg)) {
    throw new Error(`--picture-bg takes a hex colour as #rgb or #rrggbb, not "${job.pictureBg}"`);
  }
  const document = documentOf(job);
  const { objects, meshes, images, ...rest } = propSetFiles(document, job.set, job.module);
  const pictures = picturesOf(job);
  const baked = [];
  for (const { asset, file, model } of meshes) {
    const body = readModel(model);
    const { bytes } = await modelGlb(body, setNamed(document, model.surfaces), pictures, { images: shownIn(job, body, job.pictureBg) });
    baked.push({ asset, file, model: model.id, base64: Buffer.from(bytes).toString('base64') });
  }
  const modelsById = new Map(objects.map(({ model }) => [model.id, model]));
  const cut = [];
  for (const { asset, file, model, name, picture } of images) {
    const image = imageOf(job, picture);
    if (!image) throw new Error(`${model}: its picture "${name}" has no image${picture.image === undefined ? '' : ` at ${picture.image}`}, which the game needs: give it one, or take the picture out`);
    const modelSpec = modelsById.get(model);
    const shown = shownOf(picture, image);
    const bg =
      job.pictureBg ??
      (hasTransparency(shown) && modelSpec
        ? pictureBackdrop(modelSpec, picture, setNamed(document, modelSpec.surfaces), pictures)
        : null);
    cut.push({ asset, file, model, base64: await png(cutPicture(picture, image, { background: bg, opaque: true })) });
  }
  return { ...rest, objects: objects.map(({ asset, file, model }) => ({ asset, file, model: model.id })), source: JSON.stringify(objects.map(({ model }) => model)), meshes: baked, images: cut };
}

function importProps(job: Job & { resolution?: number; id?: string; surfaces: string }) {
  const { shape } = findSubject(documentOf(job), job.subject);
  if (!shape) throw new Error('that is a model already');
  const resolution = job.resolution ?? shape.resolution;
  const body = trimmed(readBoxes(job.id ?? shape.name, shape.boxes as BoxSpec[], resolution, shape.cellMetres));
  return { ...told(body), model: modelOfBody(body, shape.surfaces ?? job.surfaces) };
}

function importVoxFile(job: Job & { vox: string; id: string; index?: number; surfaces: string }) {
  const set = setOf(job, job.surfaces);
  const { body, colors } = importVox(new Uint8Array(Buffer.from(job.vox, 'base64')), job.id, set, picturesOf(job), { cube: job.cube ?? DEFAULT_CUBE, index: job.index });
  return { ...told(body), colors, model: modelOfBody(body, job.surfaces) };
}

/** A picture on a command line: its pixels, the part that is meant, and how the new file calls it. */
interface Given extends Sent {
  region?: [number, number, number, number];
  flip?: boolean;
  image: string;
}

const source = (given: Given) => ({ picture: received(given), region: given.region, flip: given.flip });

interface ImportOptions {
  only?: string[];
  most?: number;
  ignore?: string[];
  solid?: number;
}

/** `laid` is what the paths of the pictures that go over the cubes begin with; none are where it is not given. */
async function importViewPictures(job: Job & { views: Partial<Record<ViewName, Given>>; id: string; surfaces: string; surfacesFile?: string; laid?: string; options: ImportOptions & { size?: [number, number, number]; lathe?: boolean; loose?: boolean } }) {
  const views = Object.entries(job.views) as [ViewName, Given][];
  const made = importViews(Object.fromEntries(views.map(([name, given]) => [name, source(given)])), job.id, setOf(job, job.surfaces), picturesOf(job), { ...job.options, cube: job.cube });
  const references: ReferencesSpec = { views: Object.fromEntries(Object.entries(made.views).map(([name, view]) => [name, { image: job.views[name as ViewName]!.image, ...view }])) };
  const files: { path: string; base64: string }[] = [];
  const { body } = made;
  if (job.laid !== undefined) {
    body.pictures = {};
    for (const { name, spec, picture } of made.pictures) {
      const image = `${job.laid}${name}.png`;
      body.pictures[name] = { ...spec, image };
      files.push({ path: image, base64: await png(picture) });
    }
  }
  const model = { ...modelOfBody(body, job.surfaces, job.surfacesFile ? { surfaces_file: job.surfacesFile } : {}), references };
  const { colors, dropped, bridged, notes } = made;
  return { ...told(body), colors, dropped, bridged, notes, model, text: `${printJson([model], '')}\n`, files };
}

/** Into the kit of the job's file where `into` is said, and as a file of its own otherwise. */
async function importPiecePicture(job: Job & { source: Given; mask?: Sent; id: string; kit?: string; into?: boolean; force?: boolean; surfaces: string; options: ImportOptions & { size?: [number, number]; resolution?: number; depth: number }; texture?: { surface: string; asset: string; file: string; height: number; cell: number } }) {
  const document = readKitDocument(job.files);
  const kit = job.into ? (job.kit ? document.kits.find((one) => one.spec.id === job.kit) : document.kits[0]) : undefined;
  if (job.into && !kit) throw new Error(job.kit ? `no voxel_kit "${job.kit}" in this file` : 'the file has no voxel_kit to add it to');
  const set = document.sets.find((one) => one.spec.id === job.surfaces);
  if (!set) throw new Error(`no surface set "${job.surfaces}"`);
  if (!job.force && kit?.spec.pieces[job.id]) throw new Error(`${kit.spec.id} has a piece "${job.id}" already; give another --id or pass --force`);
  const { texture } = job;
  if (!job.force && texture && (set.spec.surfaces[texture.surface] || document.textures.has(texture.asset))) throw new Error(`there is a surface or a texture "${texture.surface}" already; give another --id or pass --force`);
  if (job.force && kit && texture && document.textures.has(texture.asset)) {
    const rawSet = JSON.parse(document.files[set.file].text.replace(/^\uFEFF/, '')) as unknown;
    const inSetFile = Array.isArray(rawSet) && rawSet.some((one) => typeof one === 'object' && one !== null && (one as Record<string, unknown>).type === 'asset' && (one as Record<string, unknown>).id === texture.asset);
    if (!inSetFile) throw new Error(`texture asset "${texture.asset}" is defined in another file and cannot be replaced in place`);
  }
  const resolution = kit?.spec.resolution ?? job.options.resolution ?? 16;
  // Exclude generated piece-picture surfaces (<name> backed by "<name>_picture" or the piece's own target
  // surface) from automatic colour matching unless the caller explicitly passed --only, so multi-piece
  // deterministic scripts use a stable palette across both initial and --force passes.
  let matchSet = set.spec;
  if (!job.options.only?.length) {
    const filtered = Object.fromEntries(
      Object.entries(set.spec.surfaces).filter(
        ([name, spec]) => spec.texture !== `${name}_picture` && name !== texture?.surface,
      ),
    );
    if (Object.keys(filtered).length > 0) matchSet = { ...set.spec, surfaces: filtered };
  }
  const { piece, colors, region, size, notes, texture: laid } = importPiece(received(job.source), matchSet, picturesOf(job), {
    ...job.options, resolution, region: job.source.region, mask: job.mask && received(job.mask), texture,
  });
  const references: ReferencesSpec = { views: { front: { image: job.source.image, region } }, ...(texture?.height ? { height: texture.height } : {}) };
  const asset = texture && { type: 'asset', id: texture.asset, media: 'image', file: texture.file, sampling: 'nearest', meta: { slot: 'surface' } };
  const result = { id: job.id, size, colors, notes, texture: laid && { base64: await png(laid.picture), width: laid.picture.width, height: laid.picture.height } };
  if (!kit) {
    const own = `${job.id}_surfaces`;
    const definitions = [
      ...(asset && laid ? [asset, { type: 'surface_set', id: own, extends: job.surfaces, surfaces: { [texture.surface]: laid.surface } }] : []),
      { type: 'voxel_kit', id: `${job.id}_kit`, surfaces: asset ? own : job.surfaces, resolution, pieces: { [job.id]: piece }, styles: {} },
    ];
    const blank = readKitDocument([{ path: '', text: BLANK_REFERENCES }]);
    return { ...result, kit: `${job.id}_kit`, text: `${printJson(definitions, '')}\n`, references: putPieceReferences(blank, `${job.id}_kit`, job.id, references)[0].text };
  }
  let files = putPiece(document, kit, job.id, piece);
  if (asset && laid) files = putTexturedSurface({ ...document, files }, set, texture.surface, laid.surface, asset);
  files = putPieceReferences({ ...document, files }, kit.spec.id, job.id, references);
  return { ...result, kit: kit.spec.id, files: files.filter((file, at) => file.text !== job.files[at].text).map(({ path, text }) => ({ path, text })) };
}

/** Gives the pictures of a model that show a part of an image an image each, as the game needs them. */
async function cutPictures(job: Job & { folder: string; pictureBg?: string }) {
  if (job.pictureBg && !HEX_COLOR.test(job.pictureBg)) {
    throw new Error(`--picture-bg takes a hex colour as #rgb or #rrggbb, not "${job.pictureBg}"`);
  }
  let document = documentOf(job);
  const model = document.models.find((one) => !job.subject || one.spec.id === job.subject);
  if (!model) throw new Error(job.subject ? `no voxel_model "${job.subject}"` : 'the file has no voxel_model');
  const modelSet = setNamed(document, model.spec.surfaces);
  const texPictures = picturesOf(job);
  const pictures = { ...(readModel(model.spec).pictures ?? {}) };
  const files: { path: string; base64: string }[] = [];
  const cut: string[] = [];
  for (const [name, spec] of Object.entries(pictures)) {
    const image = imageOf(job, spec);
    if (!spec.region && !spec.flip && !(image && hasTransparency(shownOf(spec, image)))) continue;
    if (!image) throw new Error(`the image of its picture ${name} is not there`);
    const { region: _region, flip: _flip, ...rest } = spec;
    const path = `${job.folder ? `${job.folder}/` : ''}${model.spec.id}_${name}.png`;
    const shown = shownOf(spec, image);
    const bg = job.pictureBg ?? (hasTransparency(shown) ? pictureBackdrop(model.spec, spec, modelSet, texPictures) : null);
    files.push({ path, base64: await png(cutPicture(spec, image, { background: bg, opaque: true })) });
    pictures[name] = { ...rest, image: path };
    cut.push(name);
  }
  if (cut.length) document = { ...document, files: putField(document, model, 'pictures', pictures as VoxelModelSpec['pictures']) };
  return { id: model.spec.id, cut, files, text: document.files[model.file].text };
}

function palette(job: Job & { source: Given; colors: number; ignore?: string[]; texture?: { id: string; size?: [number, number]; picture?: Sent } }) {
  const picture = withoutBackdrop(cropped(received(job.source), job.source.region), job.ignore ?? []);
  return { colors: samplePalette(picture, job.colors, job.texture && { ...job.texture, picture: job.texture.picture && received(job.texture.picture) }) };
}

function setSlope(job: Job & { mark: string; slope?: SlopeSpec | null }) {
  const document = documentOf(job);
  const model = document.models.find((one) => !job.subject || one.spec.id === job.subject);
  if (!model) throw new Error(job.subject ? `no voxel_model "${job.subject}"` : 'the file has no voxel_model');
  const raw = model.spec.legend[job.mark];
  if (raw === undefined) throw new Error(`no mark "${job.mark}" in legend of "${model.spec.id}"`);
  const entry = { ...legendEntry(raw) };
  if (job.slope === undefined || job.slope === null) {
    delete entry.slope;
  } else {
    if (!parseSlopeSpec(job.slope)) {
      throw new Error(`invalid slope "${Array.isArray(job.slope) ? job.slope.join(', ') : job.slope}"`);
    }
    entry.slope = job.slope;
  }
  const files = putMark(document, model, job.mark, entry);
  return { id: model.spec.id, mark: job.mark, slope: entry.slope ?? null, text: files[model.file].text };
}

export const VOXEL_METHODS = new Set([
  'voxel.exportGlb', 'voxel.exportProps', 'voxel.exportPropSet', 'voxel.importProps', 'voxel.importVox', 'voxel.importViews', 'voxel.importPiece', 'voxel.cutPictures', 'voxel.palette', 'voxel.setSlope',
]);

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
    case 'voxel.importViews':
      return importViewPictures(job as Parameters<typeof importViewPictures>[0]);
    case 'voxel.importPiece':
      return importPiecePicture(job as Parameters<typeof importPiecePicture>[0]);
    case 'voxel.cutPictures':
      return cutPictures(job as Parameters<typeof cutPictures>[0]);
    case 'voxel.palette':
      return palette(job as Parameters<typeof palette>[0]);
    case 'voxel.setSlope':
      return setSlope(job as Parameters<typeof setSlope>[0]);
    default:
      throw new Error(`Unknown voxel method: ${method}`);
  }
}
