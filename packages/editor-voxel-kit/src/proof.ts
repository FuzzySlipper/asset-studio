/** Proof sheets of a kit, for `studio voxel-kit render` and for posting where nobody can turn the view. */
import {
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
import { effectiveBorder, readPicture, sameRelief } from './picture.js';
import { RELIEF_WALLS, bayScene, pieceScene, reliefWall, type VoxelScene } from './scenes.js';
import { DEFAULT_LIGHT, VoxelStage, texturesFromUrls, type RakingLight, type ReliefMode, type TextureSource } from './stage.js';

export interface ProofJob {
  files: KitFile[];
  /** Where the picture of each texture asset is served. */
  textures: Record<string, string>;
  /** Ids, where the files have several. */
  kit?: string;
  set?: string;
  /** What to show; everything in small without any of these. */
  relief?: string;
  piece?: string;
  style?: string;
  /** What the relief is shown on, or what `main` is made of. */
  surface?: string;
  light?: Partial<RakingLight>;
  worn?: boolean;
  seed?: number;
  title?: string;
}

export interface ProofSheet {
  canvas: HTMLCanvasElement;
  kind: 'relief' | 'piece' | 'style' | 'overview';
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
    private readonly set: SurfaceSetSpec,
    textures: TextureSource,
    light: Partial<RakingLight>,
  ) {
    this.stage = new VoxelStage(document.createElement('div'), { still: true, textures, background: PANEL });
    this.stage.setLight({ ...DEFAULT_LIGHT, ...light });
  }

  async take(scene: VoxelScene, width: number, height: number, relief: ReliefMode, views: View[], set = this.set): Promise<HTMLCanvasElement[]> {
    this.stage.resize(width, height);
    this.stage.setRelief(relief);
    await this.stage.setScene(scene, set);
    return views.map((view) => {
      this.stage.fit();
      const near = this.stage.getCamera();
      this.stage.setCamera({
        azimuthDeg: view.azimuthDeg,
        pitchDeg: view.pitchDeg,
        distance: view.distance ?? near.distance * (view.azimuthDeg || view.pitchDeg ? 1.12 : 1),
        target: view.target ?? near.target,
      });
      this.stage.render();
      const copy = document.createElement('canvas');
      copy.width = width;
      copy.height = height;
      copy.getContext('2d')!.drawImage(this.stage.canvas, 0, 0);
      return copy;
    });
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
  const { kit, set } = choose(document_, job);
  if (job.surface && !set.surfaces[job.surface]) throw known('surface', job.surface, Object.keys(set.surfaces));
  const textures = texturesFromUrls((id) => {
    const url = job.textures[id];
    return url ? { url, nearest: document_.textures.get(id)?.nearest ?? false } : null;
  });
  const photographer = new Photographer(set, textures, job.light ?? {});
  try {
    if (job.relief !== undefined) return await reliefSheet(photographer, set, job, job.relief);
    if (!kit) {
      if (job.piece !== undefined || job.style !== undefined) throw new Error('the file has no voxel_kit');
      return await overviewSheet(photographer, null, set, job);
    }
    if (job.piece !== undefined) return await pieceSheet(photographer, kit, set, job, job.piece);
    if (job.style !== undefined) return await styleSheet(photographer, kit, set, job, job.style);
    return await overviewSheet(photographer, kit, set, job);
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

async function pieceSheet(photographer: Photographer, kit: VoxelKitSpec, set: SurfaceSetSpec, job: ProofJob, id: string): Promise<ProofSheet> {
  const spec = kit.pieces[id];
  if (!spec) throw known('piece', id, Object.keys(kit.pieces));
  const style = job.style !== undefined ? kit.styles[job.style] : firstStyleOf(kit, id);
  if (job.style !== undefined && !style) throw known('style', job.style, Object.keys(kit.styles));
  const surface = job.surface ?? firstSurface(set);
  const scene = pieceScene(kit, set, id, { style, main: surface, worn: job.worn });
  if (!scene) throw new Error(`piece "${id}" has no rows`);
  const views: (View & { caption: string })[] = [
    { azimuthDeg: 0, pitchDeg: 0, caption: 'Front' },
    { azimuthDeg: 38, pitchDeg: 16, caption: 'From the right' },
    { azimuthDeg: -62, pitchDeg: 8, caption: 'Along the wall' },
    { azimuthDeg: 0, pitchDeg: 58, caption: 'From above' },
  ];
  const images = await photographer.take(scene, 460, 460, 'on', views);
  const tiles = images.map((image, at) => ({ image, caption: views[at].caption }));
  const used = [...new Set(Object.values(spec.legend).flatMap((layers) => layers.map((layer) => layer.surface ?? '(cut away)')))];
  const canvas = layout(
    job.title ?? `${id} of ${kit.id}`,
    [`${spec.rows[0].length} × ${spec.rows.length} cubes${spec.repeat ? ', repeats' : ''}. Made of ${used.join(', ')}; "main" is ${surface}.`],
    [tiles.slice(0, 2), tiles.slice(2)],
  );
  return { canvas, kind: 'piece', subject: id, surface, notes: [] };
}

async function styleSheet(photographer: Photographer, kit: VoxelKitSpec, set: SurfaceSetSpec, job: ProofJob, id: string): Promise<ProofSheet> {
  const surface = job.surface ?? firstSurface(set);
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

async function overviewSheet(photographer: Photographer, kit: VoxelKitSpec | null, set: SurfaceSetSpec, job: ProofJob): Promise<ProofSheet> {
  const surface = job.surface ?? firstSurface(set);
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
  if (!tiles.length) throw new Error(`${set.id} has no reliefs, and there is no voxel_kit to show`);
  const rows: Tile[][] = [];
  for (let at = 0; at < tiles.length; at += 8) rows.push(tiles.slice(at, at + 8));
  const canvas = layout(
    job.title ?? kit?.name ?? kit?.id ?? set.id,
    [`${Object.keys(set.reliefs ?? {}).length} reliefs, ${Object.keys(kit?.pieces ?? {}).length} pieces. "main" is ${surface}.`],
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
