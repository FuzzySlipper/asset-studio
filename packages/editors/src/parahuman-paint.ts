import type { HumanModel } from '@asset-studio/parahuman';
import {
  defaultPaint, LivePainter, ownMaterial, PAINT_DIALS, PAINT_STYLES, paintStyle, readPaint, resolveDials,
  type LivePaintSizes, type LivePaintStatus, type PaintImage, type PaintSettings,
} from '@asset-studio/parahuman/paint';
import type { Mesh, Texture } from 'three';
import { patternSection } from './parahuman-paint-patterns.js';
import { hasActiveFaceLayers, type FaceLayerSelection } from './parahuman-faces.js';

export interface FigurePaintHost {
  figure(): HumanModel | null;
  /** Face layers now chosen. */
  face(): FaceLayerSelection;
  settled?(): Promise<unknown>;
  onWear?(): void;
  onStatus?(status: LivePaintStatus): void;
}

/**
 * Face layers to composite while the figure is painted. The painter does the skin itself, so it
 * wants the chosen features over flat colour.
 */
export function layersUnderPaint(face: FaceLayerSelection, painted: boolean): FaceLayerSelection {
  return painted ? { ...face, skinMode: 'flat' } : { ...face };
}

/** A painter that works over the garment textures and face layers chosen in the editor or a recipe. */
export function createFigurePainter(host: FigurePaintHost, sizes?: LivePaintSizes): LivePainter {
  const pixels = new WeakMap<Texture, { version: number; image: PaintImage | null }>();
  const read = (map: Texture): PaintImage | null => {
    const kept = pixels.get(map);
    if (kept?.version === map.version) return kept.image;
    const image = readPaint(map) ?? null;
    pixels.set(map, { version: map.version, image });
    return image;
  };
  return new LivePainter({
    figure: host.figure,
    settled: host.settled,
    onWear: host.onWear,
    onStatus: host.onStatus,
    art(mesh: Mesh) {
      const { map, userData } = ownMaterial(mesh);
      if (!map) return null;
      if (mesh.name === 'body.skin') return hasActiveFaceLayers(layersUnderPaint(host.face(), true)) ? read(map) : null;
      return userData.__asGarmentTex ? read(map) : null;
    },
    tune(settings) {
      // Features taken from the catalogue are already drawn. Do not draw them twice.
      const face = host.face(), dials = { ...settings.dials };
      if (face.brows) dials.brows = 0;
      if (face.lips) dials.lips = 0;
      if (face.facialHair) dials.stubble = 0;
      return { ...settings, dials };
    },
  }, sizes);
}

const GROUP_HINTS: Record<string, string> = {
  Brush: 'Everything the figure wears, and its skin',
  Skin: 'Colour under the skin',
  Face: 'Features drawn on the model',
  Cloth: 'Clothes, leather and armour',
};

/** The Paint tab. It holds no state of its own beyond the last settings used, so paint can be switched off and on. */
export class PaintPanel {
  private last: PaintSettings | null = null;
  private note: HTMLElement | null = null;
  private status: LivePaintStatus | null = null;
  private readonly folded = new Set<string>(['Skin', 'Face', 'Cloth']);
  private readonly unfolded = new Set<string>(['patterns']);

  constructor(private readonly painter: LivePainter) {}

  show(status: LivePaintStatus): void {
    this.status = status;
    if (!this.note?.isConnected) return;
    const { done, label, report } = status;
    this.note.textContent = done < 1 ? `${label}… ${Math.round(done * 100)}%`
      : report ? `${paintStyle(this.painter.value?.style).label} · ${report.strokes.toLocaleString()} strokes in the last pass` : label;
  }

  open(host: HTMLElement, human: HumanModel, change: (settings: PaintSettings | null) => void): void {
    host.replaceChildren();
    const settings = this.painter.value;
    const set = (next: PaintSettings | null, redraw = true): void => {
      if (next) this.last = next;
      change(next);
      if (redraw) this.open(host, human, change);
    };

    const toggle = document.createElement('label');
    toggle.className = 'as-ed-check-row';
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.checked = Boolean(settings);
    box.dataset.role = 'paint-on';
    box.onchange = () => set(box.checked ? this.last ?? defaultPaint() : null);
    const text = document.createElement('span');
    text.textContent = 'Paint this character';
    toggle.append(box, text);
    this.note = document.createElement('p');
    this.note.className = 'as-ed-meta';
    this.note.dataset.role = 'paint-status';
    host.append(toggle, this.note);
    if (!settings) {
      this.note.textContent = 'Brush strokes that follow the folds and features. They work over any colours, textures and face layers you choose.';
      return;
    }
    if (this.status) this.show(this.status);
    if (human.surfaceMode !== 'styled') this.note.textContent = 'Paint shows with the Styled surface.';

    const styles = document.createElement('div');
    styles.className = 'as-ed-btn-row';
    styles.style.cssText = 'display:grid;grid-template-columns:1fr 1fr;gap:6px;margin:8px 0';
    for (const s of PAINT_STYLES) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = `as-ed-btn ${s.id === settings.style ? 'active' : ''}`;
      b.textContent = s.label;
      b.title = s.hint;
      b.dataset.style = s.id;
      b.setAttribute('aria-pressed', String(s.id === settings.style));
      b.onclick = () => set({ ...this.painter.value!, style: s.id });
      styles.append(b);
    }
    const hint = document.createElement('p');
    hint.className = 'as-ed-meta';
    hint.textContent = paintStyle(settings.style).hint;
    const actions = document.createElement('div');
    actions.className = 'as-ed-btn-row';
    actions.style.cssText = 'display:flex;gap:6px;margin:8px 0';
    const action = (label: string, title: string, run: () => void): HTMLButtonElement => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'as-ed-btn';
      b.textContent = label;
      b.title = title;
      b.onclick = run;
      actions.append(b);
      return b;
    };
    action('New strokes', 'Same style and settings, different strokes', () => set({ ...this.painter.value!, seed: this.painter.value!.seed + 1 }, false));
    const reset = action('Reset dials', 'Every dial back to its usual value', () => set({ ...this.painter.value!, dials: {} }));
    reset.disabled = !Object.keys(settings.dials).length;
    host.append(styles, hint, actions, patternSection(human, () => this.painter.value!, this.unfolded, set));

    // Beard shadow, age and cropped hair start from the figure until they are set.
    const values = resolveDials(settings, {
      masculine: Math.min(1, Math.max(0, Number(human.params['body.gender'] ?? 0.5))),
      haired: Boolean(human.wig) || !['none', 'bald'].includes(String(human.params['style.hairStyle'] ?? 'bald')),
    });
    const bodies = new Map<string, HTMLElement>();
    for (const d of PAINT_DIALS) {
      let body = bodies.get(d.group);
      if (!body) {
        const section = document.createElement('details');
        section.className = 'as-ed-section';
        section.open = !this.folded.has(d.group);
        section.ontoggle = () => (section.open ? this.folded.delete(d.group) : this.folded.add(d.group));
        const title = document.createElement('summary');
        title.className = 'as-ed-section-title';
        title.textContent = d.group;
        title.title = GROUP_HINTS[d.group];
        body = document.createElement('div');
        body.className = 'as-ed-section-body';
        section.append(title, body);
        host.append(section);
        bodies.set(d.group, body);
      }
      const row = document.createElement('label');
      row.className = 'as-ed-row';
      row.title = d.hint;
      const name = document.createElement('span');
      name.className = 'as-ed-label';
      name.textContent = d.label;
      const wrap = document.createElement('div');
      wrap.className = 'as-ed-range-wrap';
      const input = document.createElement('input');
      Object.assign(input, { type: 'range', min: String(d.min), max: String(d.max), step: '0.05' });
      input.value = String(values[d.id]);
      input.dataset.dial = d.id;
      const out = document.createElement('span');
      out.className = 'as-ed-val';
      out.textContent = values[d.id].toFixed(2);
      input.oninput = () => {
        out.textContent = input.valueAsNumber.toFixed(2);
        reset.disabled = false;
        const now = this.painter.value!;
        set({ ...now, dials: { ...now.dials, [d.id]: input.valueAsNumber } }, false);
      };
      wrap.append(input, out);
      row.append(name, wrap);
      body.append(row);
    }
  }
}
