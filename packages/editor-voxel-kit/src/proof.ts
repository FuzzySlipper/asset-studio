/** Proof sheets of a kit, for `studio voxel-kit render` and for posting where nobody can turn the view. */
import {
  defaultWallSurface,
  firstStyleOf,
  firstSurface,
  readKitDocument,
  reliefOf,
  setOfKit,
  type KitDocument,
  type KitFile,
  type ReliefSpec,
  type SurfaceSetSpec,
  type VoxelKitSpec,
} from './model.js';
import type { FileSource } from './overlay-stage.js';
import { overlaysOf, type PrefabFile } from './overlays.js';
import { drawnIn } from './pixels.js';
import { effectiveBorder, readPicture, sameRelief } from './picture.js';
import { imagesOf, picturesOf, pixelReader } from './colors.js';
import { modelGlb, type ModelGlb } from './model-glb.js';
import { RELIEF_WALLS, bayScene, modelScene, pieceScene, reliefWall, type VoxelScene } from './scenes.js';
import { pieceReferences } from './edits.js';
import { STRAIGHT_VIEWS, VIEW_NAMES, pieceViews, type ViewName } from './references.js';
import { DEFAULT_LIGHT, FREE_VIEW, VoxelStage, texturesFromUrls, type RakingLight, type ReliefMode, type TextureSource } from './stage.js';
import { findSubject, subjectKeys, type Subject } from './subject.js';
import { writeBoxes } from './voxel-model.js';

export interface ProofJob {
  files: KitFile[];
  /** Where the picture of each texture asset is served. */
  textures: Record<string, string>;
  /** And the images that models show, by their paths from the folder of the files. */
  images?: Record<string, string>;
  /** The files of prefabs that models have as overlays, by their paths; `images` has the pictures and meshes of these. */
  prefabs?: Record<string, PrefabFile>;
  /** Leaves the overlays of models out. */
  bare?: boolean;
  /** And reference art to put beside the views of a model or a piece. */
  references?: Partial<Record<ViewName, string>>;
  /** Ids, where the files have several. */
  kit?: string;
  set?: string;
  /** What to show; everything in small without any of these. */
  relief?: string;
  piece?: string;
  style?: string;
  /** A voxel_model by its id, or a prop by its name. */
  model?: string;
  /** What the relief is shown on, or what `main` is made of. */
  surface?: string;
  light?: Partial<RakingLight>;
  worn?: boolean;
  seed?: number;
  title?: string;
}

export interface ProofSheet {
  canvas: HTMLCanvasElement;
  kind: 'relief' | 'piece' | 'style' | 'model' | 'overview';
  subject: string;
  surface: string;
  notes: string[];
}

const PAGE = '#15181d';
const PANEL = '#1d2128';
const INK = '#e6e9ee';
const QUIET = '#97a1af';
const GAP = 16;
const FONT = 'system-ui, "Segoe UI", sans-serif';

interface View {
  azimuthDeg: number;
  pitchDeg: number;
  /** In metres; as near as it fits without. */
  distance?: number;
  /** In metres from the middle. */
  target?: [number, number, number];
}

/** Draws scenes one after another with one renderer: a browser keeps only so many. */
class Photographer {
  private readonly stage: VoxelStage;

  constructor(
    private readonly set: SurfaceSetSpec | null,
    readonly textures: TextureSource,
    light: Partial<RakingLight>,
    files: FileSource,
  ) {
    this.stage = new VoxelStage(document.createElement('div'), { still: true, textures, files, background: PANEL });
    this.stage.setLight({ ...DEFAULT_LIGHT, ...light });
  }

  async take(scene: VoxelScene, width: number, height: number, relief: ReliefMode, views: View[], set: SurfaceSetSpec | null = this.set): Promise<HTMLCanvasElement[]> {
    this.stage.resize(width, height);
    this.stage.setRelief(relief);
    await this.stage.setScene(scene, set);
    return views.map((view) => {
      if (scene.free) this.stage.setCamera({ azimuthDeg: view.azimuthDeg, pitchDeg: view.pitchDeg });
      this.stage.fit();
      const near = this.stage.getCamera();
      this.stage.setCamera({
        azimuthDeg: view.azimuthDeg,
        pitchDeg: view.pitchDeg,
        distance: view.distance ?? near.distance * (!scene.free && (view.azimuthDeg || view.pitchDeg) ? 1.12 : 1),
        target: view.target ?? near.target,
      });
      return this.shot(width, height);
    });
  }

  /** A GLB where the scene that was taken last stands, at rest and then so far into its clips. */
  async takeGlb(glb: ModelGlb, width: number, height: number, poses: { clip: string; share: number }[]): Promise<HTMLCanvasElement[]> {
    this.stage.resize(width, height);
    this.stage.setOverlays(false); // it is as large in the picture as if it had none
    this.stage.setCamera(FREE_VIEW);
    this.stage.fit(poses.length ? 1.5 : 1.08);
    await this.stage.setGlb(glb.bytes);
    try {
      if (!poses.length) return [this.shot(width, height)];
      return poses.map(({ clip, share }) => {
        this.stage.pose(clip, share);
        return this.shot(width, height);
      });
    } finally {
      await this.stage.setGlb(null);
      this.stage.setOverlays(true);
    }
  }

  private shot(width: number, height: number): HTMLCanvasElement {
    this.stage.render();
    const copy = document.createElement('canvas');
    copy.width = width;
    copy.height = height;
    copy.getContext('2d')!.drawImage(this.stage.canvas, 0, 0);
    return copy;
  }

  dispose(): void {
    this.stage.dispose();
  }
}

interface Tile {
  image: HTMLCanvasElement;
  caption: string;
}

function layout(title: string, lines: string[], rows: Tile[][]): HTMLCanvasElement {
  const caption = 24;
  const width = Math.max(720, ...rows.map((row) => row.reduce((sum, tile) => sum + tile.image.width + GAP, GAP)));
  const header = 52 + 20 * lines.length;
  const height = rows.reduce((sum, row) => sum + Math.max(...row.map((tile) => tile.image.height)) + caption + GAP, header);
  const page = document.createElement('canvas');
  page.width = width;
  page.height = height;
  const ink = page.getContext('2d')!;
  ink.fillStyle = PAGE;
  ink.fillRect(0, 0, width, height);
  ink.fillStyle = INK;
  ink.font = `600 22px ${FONT}`;
  ink.fillText(title, GAP, 34, width - 2 * GAP);
  ink.fillStyle = QUIET;
  ink.font = `14px ${FONT}`;
  lines.forEach((line, at) => ink.fillText(line, GAP, 56 + 20 * at, width - 2 * GAP));
  let top = header;
  for (const row of rows) {
    let left = GAP;
    for (const { image, caption: text } of row) {
      ink.fillStyle = INK;
      ink.fillText(text, left, top + 15, image.width);
      ink.drawImage(image, left, top + caption);
      left += image.width + GAP;
    }
    top += Math.max(...row.map((tile) => tile.image.height)) + caption + GAP;
  }
  return page;
}

/** A reference on a panel as large as a view, its pixels kept sharp. */
async function referenceTile(url: string, name: ViewName, edge: number): Promise<Tile> {
  const image = new Image();
  image.src = url;
  await image.decode();
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = edge;
  const ink = canvas.getContext('2d')!;
  ink.fillStyle = PANEL;
  ink.fillRect(0, 0, edge, edge);
  // What is drawn of it, as large as a view shows a model.
  const drawn = drawnIn(pixelsOf(image)) ?? [0, 0, image.width, image.height];
  const room = edge * 0.84;
  const scale = Math.min(room / drawn[2], room / drawn[3]);
  const [wide, high] = [drawn[2] * scale, drawn[3] * scale];
  ink.imageSmoothingEnabled = scale < 1;
  ink.drawImage(image, ...drawn, (edge - wide) / 2, (edge - high) / 2, wide, high);
  return { image: canvas, caption: `Reference: ${name}` };
}

/** The sides that a job has a reference of, the front first. */
function referencesOf(job: ProofJob): ViewName[] {
  return VIEW_NAMES.filter((name) => job.references?.[name]);
}

/** Each reference, and after it what the sheet shows from the same side. */
async function pairs(job: ProofJob, names: readonly ViewName[], shown: readonly Tile[], edge: number): Promise<Tile[]> {
  const references = await Promise.all(names.map((name) => referenceTile(job.references![name]!, name, edge)));
  return references.flatMap((tile, at) => [tile, shown[at]]);
}

function inRows(tiles: readonly Tile[], across: number): Tile[][] {
  return Array.from({ length: Math.ceil(tiles.length / across) }, (_, row) => tiles.slice(row * across, (row + 1) * across));
}

function pixelsOf(image: HTMLImageElement): ImageData {
  const canvas = document.createElement('canvas');
  [canvas.width, canvas.height] = [image.width, image.height];
  const ink = canvas.getContext('2d', { willReadFrequently: true })!;
  ink.drawImage(image, 0, 0);
  return ink.getImageData(0, 0, image.width, image.height);
}

/** The picture drawn flat, its border told apart from the middle that repeats. */
export function drawPicture(relief: ReliefSpec, width: number, height: number, margin = GAP): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ink = canvas.getContext('2d')!;
  ink.fillStyle = PANEL;
  ink.fillRect(0, 0, width, height);
  const picture = readPicture(relief.picture);
  if (!picture) return canvas;
  const cell = Math.max(1, Math.floor(Math.min((width - 2 * margin) / picture.width, (height - 2 * margin) / picture.height)));
  const [left, top] = [Math.floor((width - cell * picture.width) / 2), Math.floor((height - cell * picture.height) / 2)];
  const border = effectiveBorder(relief.border ?? 0, picture.width, picture.height);
  for (let row = 0; row < picture.height; row += 1) {
    for (let column = 0; column < picture.width; column += 1) {
      const pinned = column < border || row < border || column >= picture.width - border || row >= picture.height - border;
      const cut = picture.cut[row * picture.width + column] === 1;
      ink.fillStyle = cut ? (pinned ? '#3a2f1d' : '#262b33') : pinned ? '#e3ad55' : '#aeb7c4';
      ink.fillRect(left + column * cell, top + row * cell, cell - (cell > 5 ? 1 : 0), cell - (cell > 5 ? 1 : 0));
    }
  }
  return canvas;
}

/** The set with a relief on a surface and on what that wears to, for showing one no surface has yet. */
export function withRelief(set: SurfaceSetSpec, surface: string, relief: ReliefSpec): SurfaceSetSpec {
  const surfaces = { ...set.surfaces };
  for (const name of [surface, set.surfaces[surface]?.worn]) if (name && surfaces[name]) surfaces[name] = { ...surfaces[name], relief };
  return { ...set, surfaces };
}

/** The surfaces that have a relief by its name. */
export function surfacesWith(set: SurfaceSetSpec, relief: string): string[] {
  return Object.keys(set.surfaces).filter((name) => set.surfaces[name].relief === relief);
}

function known(what: string, id: string, there: Iterable<string>): Error {
  return new Error(`no ${what} "${id}"; the file has ${[...there].join(', ') || 'none'}`);
}

function choose(document: KitDocument, job: ProofJob): { kit: VoxelKitSpec | null; set: SurfaceSetSpec } {
  const kits = document.kits.map((kit) => kit.spec);
  const kit = job.kit ? kits.find((one) => one.id === job.kit) : kits[0];
  if (job.kit && !kit) throw known('voxel_kit', job.kit, kits.map((one) => one.id));
  const sets = document.sets.map((set) => set.spec);
  const linked = kit && (job.kit || !job.set) ? setOfKit(document, kit)?.spec : undefined;
  const set = job.set ? sets.find((one) => one.id === job.set) : (linked ?? sets[0]);
  if (!set) throw known('surface_set', job.set ?? kit?.surfaces ?? '', sets.map((one) => one.id));
  return { kit: kit ?? null, set };
}

export async function renderProof(job: ProofJob): Promise<ProofSheet> {
  const document_ = readKitDocument(job.files);
  const textures = texturesFromUrls((id) => {
    const url = job.textures[id];
    return url ? { url, nearest: document_.textures.get(id)?.nearest ?? false } : null;
  }, (path) => (job.images?.[path] ? { url: job.images[path], nearest: false } : null));
  const files = (path: string) => job.images?.[path] ?? null;
  const props = document_.models.length + document_.shapes.length;
  if (job.model !== undefined || (props && !document_.sets.length)) {
    const subject = findSubject(document_, job.model);
    const photographer = new Photographer(subject.set, textures, job.light ?? {}, files);
    try {
      return await modelSheet(photographer, subject, job);
    } finally {
      photographer.dispose();
    }
  }
  const { kit, set } = choose(document_, job);
  if (job.surface && !set.surfaces[job.surface]) throw known('surface', job.surface, Object.keys(set.surfaces));
  const photographer = new Photographer(set, textures, job.light ?? {}, files);
  try {
    if (job.relief !== undefined) return await reliefSheet(photographer, set, job, job.relief);
    if (!kit) {
      if (job.piece !== undefined || job.style !== undefined) throw new Error('the file has no voxel_kit');
      return await overviewSheet(photographer, null, set, job, document_);
    }
    if (job.piece !== undefined) return await pieceSheet(photographer, kit, set, job, job.piece, document_);
    if (job.style !== undefined) return await styleSheet(photographer, kit, set, job, job.style, document_);
    return await overviewSheet(photographer, kit, set, job, document_);
  } finally {
    photographer.dispose();
  }
}

async function reliefSheet(photographer: Photographer, set: SurfaceSetSpec, job: ProofJob, id: string): Promise<ProofSheet> {
  const relief = set.reliefs?.[id];
  if (!relief) throw known('relief', id, Object.keys(set.reliefs ?? {}));
  const picture = readPicture(relief.picture);
  if (!picture) throw new Error(`relief "${id}" has no row that is not blank`);
  const users = surfacesWith(set, id);
  const surface = job.surface ?? users[0] ?? firstSurface(set);
  const notes: string[] = [];
  let shown = set;
  if (!sameRelief(reliefOf(set, set.surfaces[surface]), relief)) {
    shown = withRelief(set, surface, relief);
    notes.push(`${surface} does not have this relief in the file; it is laid on it here.`);
  }
  const worn = shown.surfaces[surface]?.worn;
  if (worn && shown.surfaces[worn] && !sameRelief(reliefOf(shown, shown.surfaces[worn]), relief)) {
    notes.push(`${surface} wears to ${worn}, which has another relief: worn cubes split its plates.`);
  }
  const [high, front] = [540, { azimuthDeg: 0, pitchDeg: 0 }];
  const [on, off]: Tile[][] = [[], []];
  const far: Tile[] = [];
  for (const { id: wall, label } of RELIEF_WALLS) {
    const scene = reliefWall(shown, surface, wall, { worn: job.worn });
    const width = wall === 'strip' ? 160 : 400;
    const [image] = await photographer.take(scene, width, high, 'on', [front], shown);
    on.push({ image, caption: wall === 'strip' ? label : `${label}, relief on` });
    const [plain] = await photographer.take(scene, width, high, 'off', [front], shown);
    off.push({ image: plain, caption: wall === 'strip' ? label : `${label}, whole cubes` });
    if (wall === 'blast') {
      const at: View = { azimuthDeg: 24, pitchDeg: 4 };
      const images = await photographer.take(
        scene,
        400,
        400,
        'auto',
        [{ ...at, distance: 2, target: [0.35, 0.4, 0] }, { ...at, distance: 6 }, { ...at, distance: 14 }],
        shown,
      );
      images.forEach((one, index) => far.push({ image: one, caption: `${[2, 6, 14][index]} m away, as large as at 1080p` }));
    }
  }
  const border = effectiveBorder(relief.border ?? 0, picture.width, picture.height);
  on.push({ image: drawPicture(relief, 400, high), caption: border ? `Picture: the ${border} at each side (amber) keep to edges` : 'Picture: all of it repeats' });
  const canvas = layout(
    job.title ?? `${id} on ${surface}`,
    [
      `${picture.width} × ${picture.height} half cubes, border ${border}, wear ${relief.wear ?? 0}. ${users.length ? `Worn by ${users.join(', ')}.` : 'No surface has it yet.'}`,
      ...notes,
    ],
    [on, off, far],
  );
  return { canvas, kind: 'relief', subject: id, surface, notes };
}

async function pieceSheet(photographer: Photographer, kit: VoxelKitSpec, set: SurfaceSetSpec, job: ProofJob, id: string, document_: KitDocument): Promise<ProofSheet> {
  const spec = kit.pieces[id];
  if (!spec) throw known('piece', id, Object.keys(kit.pieces));
  const style = job.style !== undefined ? kit.styles[job.style] : firstStyleOf(kit, id);
  if (job.style !== undefined && !style) throw known('style', job.style, Object.keys(kit.styles));
  const surface = job.surface ?? defaultWallSurface(document_, kit, set, style);
  const { height } = pieceReferences(document_, kit.id, id);
  const scene = pieceScene(kit, set, id, { style, main: surface, worn: job.worn, foot: height });
  if (!scene) throw new Error(`piece "${id}" has no rows`);
  const names = referencesOf(job);
  const { beside, usual } = pieceViews(names);
  const views = [...beside, ...usual];
  const images = await photographer.take(scene, 460, 460, 'on', views);
  const tiles = images.map((image, at) => ({ image, caption: views[at].caption }));
  const paired = await pairs(job, names, tiles, 460);
  const used = [...new Set(Object.values(spec.legend).flatMap((layers) => layers.map((layer) => layer.surface ?? '(cut away)')))];
  const canvas = layout(
    job.title ?? `${id} of ${kit.id}`,
    [`${spec.rows[0].length} × ${spec.rows.length} cubes${spec.repeat ? ', repeats' : ''}. Made of ${used.join(', ')}; "main" is ${surface}.`],
    [...inRows(paired, 2), ...inRows(tiles.slice(names.length), 2)],
  );
  return { canvas, kind: 'piece', subject: id, surface, notes: [] };
}

async function styleSheet(photographer: Photographer, kit: VoxelKitSpec, set: SurfaceSetSpec, job: ProofJob, id: string, document_: KitDocument): Promise<ProofSheet> {
  const style = kit.styles[id];
  if (!style) throw known('style', id, Object.keys(kit.styles));
  const surface = job.surface ?? defaultWallSurface(document_, kit, set, style);
  const scene = bayScene(kit, set, id, { wall: surface, seed: job.seed, worn: job.worn, ceiling: false });
  if (!scene) throw known('style', id, Object.keys(kit.styles));
  const [front] = await photographer.take(scene, 1160, 620, 'on', [{ azimuthDeg: 0, pitchDeg: 6 }]);
  const near = await photographer.take(scene, 572, 460, 'on', [
    { azimuthDeg: 32, pitchDeg: 12, distance: 4.6, target: [0.8, -0.3, 0.3] },
    { azimuthDeg: -20, pitchDeg: 4, distance: 2.4, target: [-1.2, 0, 0] },
  ]);
  const rows: Tile[][] = [
    [{ image: front, caption: 'Six cells of wall' }],
    [
      { image: near[0], caption: 'Toward the doorway' },
      { image: near[1], caption: 'Close' },
    ],
  ];
  const cut = scene.surfaces.filter((name) => reliefOf(set, set.surfaces[name]));
  if (cut.length) {
    const [plain] = await photographer.take(scene, 1160, 620, 'off', [{ azimuthDeg: 0, pitchDeg: 6 }]);
    rows.push([{ image: plain, caption: 'The same without its relief' }]);
  }
  const canvas = layout(
    job.title ?? `${id} of ${kit.id}`,
    [`Walls of ${surface}. ${cut.length ? `With relief: ${cut.join(', ')}.` : 'None of its surfaces has relief.'}`],
    rows,
  );
  return { canvas, kind: 'style', subject: id, surface, notes: [] };
}

/** What stands with a model in the game, and what of it is not found. */
function overlaysFor(model: Subject['model'], job: ProofJob): ReturnType<typeof overlaysOf> {
  if (!model || job.bare) return Promise.resolve({ layers: [], notes: [] });
  return overlaysOf(model.spec.overlays, job.files[model.file].path, async (path) => job.prefabs?.[path] ?? null, model.spec.stands);
}

async function modelSheet(photographer: Photographer, subject: Subject, job: ProofJob): Promise<ProofSheet> {
  const { body, set, model, key } = subject;
  const notes: string[] = [];
  if (!set) notes.push('Its surface set is not found, so its cubes are plain magenta.');
  const overlays = await overlaysFor(model, job);
  notes.push(...overlays.notes);
  const scene = modelScene(body, set, { worn: !model && job.worn !== false, uncut: model !== null, file: model ? job.files[model.file].path : undefined, overlays: overlays.layers });
  const edge = 380;
  const round = [0, 90, 180, 270].map((turn) => ({ azimuthDeg: FREE_VIEW.azimuthDeg + turn, pitchDeg: FREE_VIEW.pitchDeg }));
  const names = referencesOf(job);
  const sides: ViewName[] = ['front', 'side', 'top', ...(names.includes('back') ? (['back'] as const) : [])];
  const flat = sides.map((name) => STRAIGHT_VIEWS[name]);
  const images = await photographer.take(scene, edge, edge, 'auto', [...round, ...flat]);
  const captions = ['From the south-east', 'From the north-east', 'From the north-west', 'From the south-west', ...flat.map(({ caption }) => caption)];
  const tiles = images.map((image, at) => ({ image, caption: captions[at] }));
  const used = [...new Set(body.marks.map(({ surface }) => surface))];
  const pictures = await picturesOf(set, used, pixelReader(photographer.textures));
  const clips = Object.keys(body.clips);
  const images_ = await imagesOf(body, model ? job.files[model.file].path : '', pixelReader(photographer.textures, 'image'));
  const glb = await modelGlb(body, set, pictures, { rigged: clips.length > 0, images: images_ });
  const [still] = await photographer.takeGlb(glb, edge, edge, []);
  tiles.push({ image: still, caption: 'The GLB it exports to' });
  // Each reference with the view of the same side, and the rest after them.
  const paired = await pairs(job, names, names.map((name) => tiles[round.length + sides.indexOf(name)]), edge);
  const rest = tiles.slice(round.length).filter((tile) => !paired.includes(tile));
  const rows: Tile[][] = [...inRows(paired, 4), tiles.slice(0, round.length), rest].filter((row) => row.length);
  const small = 188;
  for (const { name, seconds } of glb.clips) {
    const shares = [0, 0.12, 0.25, 0.4, 0.55, 0.7, 0.85, 1];
    const frames = await photographer.takeGlb(glb, small, small, shares.map((share) => ({ clip: name, share })));
    rows.push(frames.map((image, at) => ({ image, caption: `${name} ${(shares[at] * seconds).toFixed(2)} s` })));
  }
  const cubes = body.grid.cells.reduce((sum, slot) => sum + (slot ? 1 : 0), 0);
  const [east, south, up] = glb.size.map((one) => one.toFixed(2));
  const canvas = layout(
    job.title ?? (model?.spec.name || key),
    [
      `${cubes} cubes of ${body.cube * 100} cm; ${east} × ${south} × ${up} m (east, south, up). The gold lines are cells of 1 m, the fine ones cubes of 6.25 cm. Made of ${used.join(', ')}.`,
      `GLB: ${glb.triangles} triangles, ${glb.materials.length} materials, ${glb.atlas.join(' × ')} picture, ${(glb.bytes.length / 1000).toFixed(0)} kB. As prop_shapes: ${model ? writeBoxes(body, 1).length : subject.shape!.boxes.length} boxes.`,
      ...notes,
    ],
    rows,
  );
  return { canvas, kind: 'model', subject: key, surface: '', notes };
}

async function overviewSheet(photographer: Photographer, kit: VoxelKitSpec | null, set: SurfaceSetSpec, job: ProofJob, document_: KitDocument): Promise<ProofSheet> {
  const surface = job.surface ?? defaultWallSurface(document_, kit, set);
  const tiles: Tile[] = [];
  const edge = 190;
  for (const [id, relief] of Object.entries(set.reliefs ?? {})) {
    if (!readPicture(relief.picture)) continue;
    const on = surfacesWith(set, id)[0] ?? surface;
    const shown = withRelief(set, on, relief);
    const [image] = await photographer.take(reliefWall(shown, on, 'blast', { worn: job.worn }), edge, edge, 'on', [{ azimuthDeg: 0, pitchDeg: 0 }], shown);
    tiles.push({ image, caption: `relief ${id}` });
  }
  for (const id of Object.keys(kit?.pieces ?? {})) {
    const scene = pieceScene(kit!, set, id, { style: firstStyleOf(kit!, id), main: surface, worn: job.worn });
    if (!scene) continue;
    const [image] = await photographer.take(scene, edge, edge, 'on', [{ azimuthDeg: 28, pitchDeg: 14 }]);
    tiles.push({ image, caption: id });
  }
  const props = subjectKeys(document_);
  for (const key of props) {
    const { body, set: own, model } = findSubject(document_, key);
    const [image] = await photographer.take(modelScene(body, own, { worn: !model && job.worn !== false, uncut: model !== null, file: model ? job.files[model.file].path : undefined, overlays: (await overlaysFor(model, job)).layers }), edge, edge, 'auto', [FREE_VIEW], own);
    tiles.push({ image, caption: body.id });
  }
  if (!tiles.length) throw new Error(`${set.id} has no reliefs, and there is no voxel_kit or voxel_model to show`);
  const rows: Tile[][] = [];
  for (let at = 0; at < tiles.length; at += 8) rows.push(tiles.slice(at, at + 8));
  const canvas = layout(
    job.title ?? kit?.name ?? kit?.id ?? set.id,
    [`${Object.keys(set.reliefs ?? {}).length} reliefs, ${Object.keys(kit?.pieces ?? {}).length} pieces, ${props.length} models and props.${kit ? ` "main" is ${surface}.` : ''}`],
    rows,
  );
  return { canvas, kind: 'overview', subject: kit?.id ?? set.id, surface, notes: [] };
}

export interface ProofResult {
  ok: boolean;
  error?: string;
  pngBase64?: string;
  width?: number;
  height?: number;
  kind?: string;
  subject?: string;
  surface?: string;
  notes?: string[];
}

/** Draws the job at a URL, for a page a program opened; what comes of it is the caller's to send on. */
export async function runProof(jobUrl: string): Promise<ProofResult> {
  try {
    const response = await fetch(jobUrl);
    if (!response.ok) throw new Error(`HTTP ${response.status} for ${jobUrl}`);
    const { canvas, ...sheet } = await renderProof((await response.json()) as ProofJob);
    const data = canvas.toDataURL('image/png');
    return { ok: true, ...sheet, width: canvas.width, height: canvas.height, pngBase64: data.slice(data.indexOf(',') + 1) };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}
