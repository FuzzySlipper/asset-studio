/**
 * Keeps a figure painted while it is being edited: a quick coat at once, the full one when things
 * settle, and only the parts that a change touches.
 */
import type { Mesh } from 'three';
import type { HumanModel } from '../human';
import { PaintCoat } from './coat';
import { figureScene, hashOf } from './figure';
import { paintFigure, readFigure, type FigureRelief } from './index';
import { PAINT_DIALS, resolveDials, type PaintSettings } from './style';
import type { PaintImage, PaintReport, PaintScene, PaintSurface } from './types';

export interface LivePaintHost {
  figure(): HumanModel | null;
  /** Art to paint over on a part, or null for its plain colour. */
  art?(mesh: Mesh): PaintImage | null;
  /** Resolves once anything still loading onto the figure's own materials is there. */
  settled?(): Promise<unknown>;
  /** Last word on the settings, for example to leave out brows where the art already has some. */
  tune?(settings: PaintSettings): PaintSettings;
  /** Called each time paint has gone on. */
  onWear?(): void;
  onStatus?(status: LivePaintStatus): void;
}

export interface LivePaintStatus {
  /** 0..1 while painting, 1 when the full coat is on. */
  done: number;
  label: string;
  report?: PaintReport;
}

export interface LivePaintSizes {
  skin: number;
  wear: number;
}

const FULL: LivePaintSizes = { skin: 2048, wear: 1024 };
const QUICK: LivePaintSizes = { skin: 1024, wear: 512 };
/** Milliseconds without a change before the quick coat starts, and after it before the full one does. */
const PAUSE = 120, REST = 600;

export class LivePainter {
  private settings: PaintSettings | null = null;
  private readonly coat = new PaintCoat();
  private read: { shape: number; figure: FigureRelief } | null = null;
  /** What each part's present paint was made from, and whether that was the full size. */
  private readonly made = new Map<string, { key: string; full: boolean }>();
  private job = 0;
  private running: Promise<void> | null = null;
  private laying = false;
  /** Someone is waiting for the full coat, so skip the pauses and the quick one. */
  private waiting = 0;
  private hurry: (() => void) | null = null;
  private failed: unknown = null;

  constructor(private readonly host: LivePaintHost, private readonly full: LivePaintSizes = FULL) {}

  get value(): PaintSettings | null {
    return this.settings;
  }

  /** Change the settings, or take the paint off with null. */
  set(settings: PaintSettings | null): void {
    this.settings = settings && structuredClone(settings);
    if (settings) this.refresh();
    else {
      this.job++;
      this.coat.release();
      this.made.clear();
      this.read = null;
    }
  }

  /** Call before changing the figure's own materials. `refresh` puts the paint back. */
  lift(): void {
    this.coat.lift();
  }

  /** Call after the figure, its clothes, colours or art changed. */
  refresh(): void {
    if (!this.settings) return;
    // The paint it had goes straight back on, so an edit never flashes the bare figure.
    if (!this.laying) {
      this.laying = true;
      void Promise.resolve(this.host.settled?.()).catch(() => undefined).then(() => {
        this.laying = false;
        this.lay();
      });
    }
    const job = ++this.job;
    this.failed = null;
    const run = this.run(job).catch((err: unknown) => {
      if (job !== this.job) return;
      this.failed = err;
      this.host.onStatus?.({ done: 1, label: `Painting failed: ${err instanceof Error ? err.message : String(err)}` });
    }).finally(() => {
      if (this.running === run) this.running = null;
    });
    this.running = run;
  }

  /** Resolves when the full coat is on, or at once when the figure is not painted. */
  async ready(): Promise<void> {
    this.waiting++;
    this.hurry?.();
    try {
      while (this.running) await this.running;
      if (this.failed) throw this.failed;
    } finally {
      this.waiting--;
    }
  }

  dispose(): void {
    this.set(null);
  }

  private pause(ms: number): Promise<void> {
    if (this.waiting) return Promise.resolve();
    return new Promise((done) => {
      const timer = setTimeout(done, ms);
      this.hurry = () => {
        clearTimeout(timer);
        done();
      };
    });
  }

  private tuned(): PaintSettings {
    return this.host.tune?.(this.settings!) ?? this.settings!;
  }

  private lay(): void {
    const human = this.host.figure();
    if (!human || !this.settings) return;
    if (human.surfaceMode !== 'styled') return this.coat.lift();
    const settings = this.tuned();
    this.coat.wear(human, settings, resolveDials(settings, { masculine: 0.5, haired: false }));
    this.host.onWear?.();
  }

  private async run(job: number): Promise<void> {
    const current = (): boolean => job === this.job && this.settings !== null;
    await this.pause(PAUSE);
    await this.host.settled?.();
    const human = this.host.figure();
    if (!current() || !human || human.surfaceMode !== 'styled') return;
    const settings = structuredClone(this.tuned());
    const scene = figureScene(human, { art: this.host.art });
    const shape = shapeOf(scene);
    const onProgress = (done: number, label: string): boolean => {
      if (current()) this.host.onStatus?.({ done, label });
      return current();
    };
    if (this.read?.shape !== shape) {
      const figure = await readFigure(scene, { onProgress });
      if (!figure || !current()) return;
      this.read = { shape, figure };
    }
    const figure: FigureRelief = { ...this.read.figure, scene };
    const keys = new Map(scene.surfaces.map((s) => [s.id, `${shape}|${partKey(s, scene, settings)}`]));
    let report: PaintReport | undefined;
    for (const full of [false, true]) {
      if (!full && this.waiting) continue;
      const stale = new Set(scene.surfaces.map((s) => s.id).filter((id) => {
        const m = this.made.get(id);
        return m?.key !== keys.get(id) || (full && !m!.full);
      }));
      if (!stale.size) continue;
      if (full) await this.pause(REST);
      if (!current()) return;
      const size = full ? this.full : QUICK;
      const painted = await paintFigure(figure, settings, { skinSize: Math.min(size.skin, this.full.skin), wearSize: Math.min(size.wear, this.full.wear), only: (s) => stale.has(s.id), onProgress });
      if (!painted || !current()) return;
      this.coat.put(painted.surfaces, scene);
      for (const s of painted.surfaces) this.made.set(s.id, { key: keys.get(s.id)!, full });
      report = painted.report;
      this.lay();
    }
    this.host.onStatus?.({ done: 1, label: 'Painted', report });
  }
}

function shapeOf(scene: PaintScene): number {
  let h = 0;
  for (const s of scene.surfaces) h = hashOf(s.index, hashOf(s.uv, hashOf(s.positions, h + s.id.length)));
  return h;
}

/** Everything besides the shape that a part's paint depends on. */
function partKey(s: PaintSurface, { frame }: PaintScene, settings: PaintSettings): string {
  const skin = s.kind === 'skin';
  const dials = resolveDials(settings, frame);
  // Grown hair takes its strokes when the coat goes on, not from the skin.
  const used = PAINT_DIALS.filter((d) => d.id !== 'hair' && (d.group === 'Brush' || (d.group === 'Cloth') !== skin)).map((d) => dials[d.id]);
  return JSON.stringify([settings.style, settings.seed, used, s.color, s.art ? hashOf(s.art.data, s.art.width) : 0, skin ? [frame.hair, hashOf(Float32Array.from(frame.hairline?.flat() ?? []))] : 0, (s.slot && settings.garments?.[s.slot]) || 0]);
}
