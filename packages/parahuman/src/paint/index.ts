/**
 * The painter: covers a figure in brush strokes placed by rule. No picture is projected or copied.
 * See `docs/pipelines/brushwork.md`.
 *
 * It needs only surfaces with texture coordinates and a few landmarks, so it works on any body.
 */
import { readLight, readRelief, type Relief } from './relief';
import type { Sheet } from './stencil';
import { SurfaceRules, type Painter } from './strokes';
import { paintStyle, resolveDials, type PaintSettings } from './style';
import { fillGround, finishTexture, mapTexels, openCanvas, stampStrokes, type TexelMap } from './texels';
import type { PaintedFigure, PaintedSurface, PaintKind, PaintScene, PaintSurface } from './types';

export * from './types';
export {
  defaultPaint, PAINT_DIALS, PAINT_STYLES, paintStyle, readPaintSettings, resolveDials,
  type PaintDial, type PaintDialId, type PaintSettings, type PaintStyle,
} from './style';
export { PRINTS, TRIMS, type PrintDef, type TrimDef } from './motifs';
export { usualInks, type GarmentPaint, type Print, type Trim, type TrimEdge } from './stencil';
export { figureScene, ownMaterial, paintableMeshes, paintedGarments, type FigureOptions } from './figure';
export { PaintCoat } from './coat';
export { LivePainter, type LivePaintHost, type LivePaintSizes, type LivePaintStatus } from './live';
export { readPaint } from '../texels/bake';
export { paintIris, paintSclera } from './eyes';

/** What was read off a figure's shape. It holds until the shape changes, whatever the dials do. */
export interface FigureRelief {
  scene: PaintScene;
  reliefs: Relief[];
  ms: number;
  /** Texture layouts already worked out, by surface. Large ones are dropped after use to save memory. */
  maps: Map<string, TexelMap>;
  /** Garments laid out flat, by surface. */
  sheets: Map<string, Sheet>;
}

/** The biggest texture whose layout is kept between paintings. */
const KEEP_MAP = 1024;

export interface PaintPace {
  /** Called between steps with 0..1. Return false to stop; the call then resolves to null. */
  onProgress?: (done: number, label: string) => boolean | void;
  /** Longest stretch of work in milliseconds before the page gets a turn. */
  sliceMs?: number;
}

export interface PaintOptions extends PaintPace {
  /** Texture edge for the skin, and for clothes. Leather and metal get half the size of clothes. */
  skinSize?: number;
  wearSize?: number;
  /** Paint only some surfaces, for example when a dial touches nothing else. */
  only?: (s: PaintSurface) => boolean;
}

/** A patterned garment gets a texture twice as large when its texels would be coarser than this, in metres. */
const FINE = 0.0013;

/** Metres of cloth per unit of texture. */
function spread({ positions: p, uv, index: t }: PaintSurface): number {
  let real = 0, flat = 0;
  for (let i = 0; i < t.length; i += 3) {
    const [a, b, c] = [t[i], t[i + 1], t[i + 2]];
    const e = [0, 1, 2].map((d) => p[b * 3 + d] - p[a * 3 + d]), f = [0, 1, 2].map((d) => p[c * 3 + d] - p[a * 3 + d]);
    real += Math.hypot(e[1] * f[2] - e[2] * f[1], e[2] * f[0] - e[0] * f[2], e[0] * f[1] - e[1] * f[0]);
    flat += Math.abs((uv[b * 2] - uv[a * 2]) * (uv[c * 2 + 1] - uv[a * 2 + 1]) - (uv[b * 2 + 1] - uv[a * 2 + 1]) * (uv[c * 2] - uv[a * 2]));
  }
  return Math.sqrt(real / (flat || 1));
}

const SIZE: Record<PaintKind, number> = { skin: 1, cloth: 1, leather: 0.5, metal: 0.5 };

/** Timers slow to a crawl in a page that is not in front. The scheduler, where there is one, does not. */
const breathe = (): Promise<void> => new Promise((done) => {
  const { scheduler } = globalThis as { scheduler?: { postTask?(f: () => void): Promise<void> } };
  if (scheduler?.postTask) void scheduler.postTask(done);
  else setTimeout(done, 0);
});

/** Hands the page a turn when a slice is used up. Resolves to false once the caller asks to stop. */
function pacer({ onProgress, sliceMs = 24 }: PaintPace): (done: number, label: string) => Promise<boolean> {
  let last = performance.now();
  return async (done, label) => {
    if (performance.now() - last < sliceMs) return true;
    if (onProgress?.(done, label) === false) return false;
    await breathe();
    last = performance.now();
    return true;
  };
}

/** Read the folds, hems, seams and light off a figure. */
export async function readFigure(scene: PaintScene, pace: PaintPace = {}): Promise<FigureRelief | null> {
  const start = performance.now();
  const rest = pacer(pace);
  const reliefs: Relief[] = [];
  for (const s of scene.surfaces) {
    reliefs.push(readRelief(s));
    if (!(await rest(0.02, 'Reading the figure'))) return null;
  }
  let n = 0;
  for (const _ of readLight(scene.surfaces, reliefs, 0.6)) {
    if (!(await rest(0.02 + 0.001 * n++, 'Reading the light'))) return null;
  }
  return { scene, reliefs, ms: Math.round(performance.now() - start), maps: new Map(), sheets: new Map() };
}

export async function paintFigure(figure: FigureRelief, settings: PaintSettings, options: PaintOptions = {}): Promise<PaintedFigure | null> {
  const start = performance.now();
  const rest = pacer(options);
  const { scene, reliefs } = figure;
  const style = paintStyle(settings.style);
  const painter: Painter = { style, dials: resolveDials(settings, scene.frame), seed: settings.seed, frame: scene.frame };
  const jobs = scene.surfaces.map((s, i) => ({ s, r: reliefs[i] })).filter(({ s }) => !options.only || options.only(s));
  // Progress follows the work: a body holds far more strokes than a belt.
  const weights = jobs.map(({ s }) => (s.kind === 'skin' ? 8 : 1)), whole = weights.reduce((a, b) => a + b, 0) || 1;
  const out: PaintedSurface[] = [];
  let strokes = 0, texels = 0, before = 0;
  for (const [i, { s, r }] of jobs.entries()) {
    const base = s.kind === 'skin' ? options.skinSize ?? 2048 : options.wearSize ?? 1024;
    const saved = s.slot ? settings.garments?.[s.slot] : undefined;
    const worn = saved && s.faced ? { trims: saved.trims } : saved;
    let size = Math.max(64, Math.round(base * (s.formed && s.id === 'garment.boots' ? 1 : SIZE[s.kind])));
    if (worn && spread(s) / size > FINE) size *= 2;
    const at = (f: number): number => 0.1 + (0.9 * (before + weights[i] * f)) / whole;
    let map = figure.maps.get(s.id);
    if (map?.size !== size) {
      map = mapTexels(s, r, size);
      if (size <= KEEP_MAP) figure.maps.set(s.id, map);
    }
    if (!(await rest(at(0.03), 'Stretching the canvas'))) return null;
    const rules = new SurfaceRules(s, r, map, painter, worn, figure.sheets);
    for (const layer of [0, 1, 2] as const) {
      for (const _ of rules.layer(layer)) if (!(await rest(at(0.05 + 0.12 * layer), 'Placing strokes'))) return null;
    }
    for (const _ of rules.inlay()) if (!(await rest(at(0.39), 'Placing strokes'))) return null;
    rules.lines();
    const mask = rules.mask();
    const order = rules.strokes.order();
    const canvas = openCanvas(map);
    for (let to = order.length; to > 0; to -= 400) {
      stampStrokes(map, canvas, rules.strokes, order, Math.max(0, to - 400), to, style.dry, mask);
      if (!(await rest(at(0.4 + 0.6 * (1 - to / order.length)), 'Painting'))) return null;
    }
    rules.finish(canvas);
    fillGround(map, canvas, s.index, rules.ground());
    strokes += order.length;
    texels += map.count;
    before += weights[i];
    out.push({ id: s.id, size, ...finishTexture(map, canvas, Math.max(4, Math.round(size / 128))), strokes: order.length });
  }
  return { surfaces: out, report: { style: style.id, strokes, texels, ms: Math.round(performance.now() - start) } };
}
