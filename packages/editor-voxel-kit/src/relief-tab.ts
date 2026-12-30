/** Reliefs: a 1-bit picture to draw or import, and three walls that show what the Engine makes of it. */
import { button, check, coalesced, fill, h, keepText, options, segmented } from './dom.js';
import { assignRelief, freeName, isId, putRelief, removeRelief, renameRelief } from './edits.js';
import type { LabContext, LabTab } from './lab.js';
import { firstSurface, resolveKitScale, type ReliefSpec } from './model.js';
import { GridPainter } from './painter.js';
import {
  MAX_BORDER,
  MAX_PICTURE,
  blankPicture,
  effectiveBorder,
  importPicture,
  readPicture,
  resizePicture,
  writePicture,
  type Picture,
} from './picture.js';
import { drawPicture, surfacesWith, withRelief } from './proof.js';
import { RELIEF_WALLS, reliefWall, type ReliefWall } from './scenes.js';
import { paintTools } from './tools.js';
import { StageRow, type ViewState } from './view.js';

const SIZES = ['8 × 8', '16 × 16', '32 × 16', '32 × 32', '64 × 32', '64 × 64'];

interface Import {
  name: string;
  pixels: Uint8ClampedArray;
  width: number;
  height: number;
  image: HTMLCanvasElement;
}

function rowsOf(picture: Picture | null): string[] {
  return picture ? writePicture(picture) : [];
}

export class ReliefTab implements LabTab {
  readonly list = h('div', { class: 'as-vk-tab' });
  readonly editor = h('div', { class: 'as-vk-tab' });
  readonly stages: HTMLElement;
  private readonly row: StageRow;
  private readonly painter: GridPainter;
  private readonly tools: ReturnType<typeof paintTools>;
  private readonly preview = coalesced(() => this.showWalls());
  private id: string | null = null;
  private surface: string | null = null;
  /** What is being drawn or slid and is not in the file yet. */
  private draft: ReliefSpec | null = null;
  private importing: Import | null = null;
  private wall: ReliefWall | 'all' = 'all';
  private alsoWorn = true;

  private readonly names = h('div', { class: 'as-vk-items' });
  private readonly name = h('input', { class: 'as-vk-input', title: 'Name', spellcheck: false, onchange: () => this.rename() });
  private readonly width = this.sizeInput('Width in half cubes');
  private readonly height = this.sizeInput('Height in half cubes');
  private readonly sizes = h('select', { class: 'as-vk-select', title: 'Usual sizes', onchange: () => this.resizeTo(this.sizes.value) });
  private readonly border = h('input', { type: 'range', min: '0', max: String(MAX_BORDER), step: '1', oninput: () => this.slide('border'), onchange: () => this.keepDraft() });
  private readonly wear = h('input', { type: 'range', min: '0', max: '1', step: '0.05', oninput: () => this.slide('wear'), onchange: () => this.keepDraft() });
  private readonly borderSays = h('output', { class: 'as-vk-quiet' });
  private readonly wearSays = h('output', { class: 'as-vk-quiet' });
  private readonly surfaces = h('div', { class: 'as-vk-chips' });
  private readonly adding = h('select', { class: 'as-vk-select', title: 'Give a surface this relief', onchange: () => this.assign(this.adding.value, true) });
  private readonly on = h('select', { class: 'as-vk-select', title: 'Surface the walls are made of', onchange: () => ((this.surface = this.on.value), this.preview.ask()) });
  private readonly text = h('textarea', { class: 'as-vk-text', spellcheck: false, rows: 8, 'aria-label': 'Rows as text', onchange: () => this.takeText() });
  private readonly file = h('input', { type: 'file', accept: 'image/png,image/*', hidden: true, onchange: () => void this.readImage(this.file.files?.[0]) });
  private readonly drawing: HTMLElement;
  private readonly importer = h('div', { class: 'as-vk-importer', hidden: true });
  private readonly empty = h('p', { class: 'as-vk-quiet as-vk-empty' }, 'This set has no reliefs yet. Start a new one, or import a black and white PNG.');
  private readonly threshold = h('input', { type: 'range', min: '0', max: '1', step: '0.01', value: '0.5', oninput: () => this.reimport() });
  private readonly invert = h('input', { type: 'checkbox', onchange: () => this.reimport() });
  private readonly importWidth = h('input', { type: 'number', class: 'as-vk-number', min: '1', max: String(MAX_PICTURE), value: '32', oninput: () => this.reimport() });
  private readonly importHeight = h('input', { type: 'number', class: 'as-vk-number', min: '1', max: String(MAX_PICTURE), value: '32', oninput: () => this.reimport() });

  constructor(private readonly lab: LabContext) {
    this.painter = new GridPainter(
      'The relief, in half cubes',
      {
        colorOf: (mark, column, row) => this.colorOf(mark, column, row),
        over: (ink, cell, columns, rows) => this.drawBorder(ink, cell, columns, rows),
      },
      {
        onDraft: (rows) => this.drawn(rows),
        onCommit: (rows) => {
          this.drawn(rows);
          this.keepDraft();
        },
        onPick: (mark) => this.setInk(mark === '.'),
      },
    );
    this.tools = paintTools(this.painter);
    const inks = segmented(
      'Ink',
      [
        { id: 'cut', label: 'Cut', title: 'Left button cuts, right button restores (X swaps)' },
        { id: 'stand', label: 'Erase', title: 'Left button restores, right button cuts (X swaps)' },
      ],
      (id) => this.setInk(id === 'cut'),
    );
    this.setInk = (cut) => {
      [this.painter.ink, this.painter.other] = cut ? ['.', '#'] : ['#', '.'];
      inks.set(cut ? 'cut' : 'stand');
    };
    this.setInk(true);
    options(this.sizes, [{ value: '', label: 'Size…' }, ...SIZES.map((size) => ({ value: size, label: size }))], '');
    this.drawing = h(
      'div',
      { class: 'as-vk-drawing' },
      h('div', { class: 'as-vk-row' }, this.name, this.width, '×', this.height, this.sizes, button('Duplicate', 'A copy under another name', () => this.duplicate()), button('Delete', 'Take it away, and from the surfaces that have it', () => this.remove())),
      h('div', { class: 'as-vk-row' }, inks.element, this.tools.element, button('Invert', 'Cut what stands and leave what is cut', () => this.redraw((cut) => 1 - cut)), button('Clear', 'Let all of it stand', () => this.redraw(() => 0))),
      this.painter.element,
      h(
        'div',
        { class: 'as-vk-sliders' },
        h('label', { class: 'as-vk-slider', title: 'Half cubes at each side that keep to the edges of a flat patch. What lies between repeats.' }, h('span', {}, 'Border'), this.border, this.borderSays),
        h('label', { class: 'as-vk-slider', title: "Share of a patch's outer edges that is chipped" }, h('span', {}, 'Wear'), this.wear, this.wearSays),
      ),
      h('div', { class: 'as-vk-row' }, h('span', { class: 'as-vk-quiet' }, 'Surfaces'), this.surfaces, this.adding, check('and what they wear to', 'Worn cubes without the same relief would split its plates', true, (on) => (this.alsoWorn = on))),
      h('details', {}, h('summary', {}, 'Rows as text'), this.text),
    );
    this.list.append(
      h('div', { class: 'as-vk-row' }, button('New', 'A blank relief', () => this.create()), button('Import PNG…', 'Make one of a black and white picture', () => this.file.click()), this.file),
      this.names,
    );
    this.editor.append(this.empty, this.drawing, this.importer);
    for (const [event, listener] of [
      ['dragover', (dragged: DragEvent) => dragged.preventDefault()],
      ['drop', (dropped: DragEvent) => (dropped.preventDefault(), void this.readImage(dropped.dataTransfer?.files[0]))],
    ] as const) {
      this.editor.addEventListener(event, listener);
    }
    this.row = new StageRow(
      RELIEF_WALLS.map((wall) => ({ ...wall, grow: wall.id === 'strip' ? 1 : 2.4 })),
      lab.textures,
      lab.view,
    );
    const walls = segmented<ReliefWall | 'all'>('Walls', [{ id: 'all', label: 'All' }, ...RELIEF_WALLS.map(({ id, label, note }) => ({ id, label, title: note }))], (id) => {
      this.wall = id;
      this.row.only(id === 'all' ? null : RELIEF_WALLS.findIndex((wall) => wall.id === id));
      this.preview.ask();
    });
    walls.set('all');
    this.stages = h('div', { class: 'as-vk-tab' }, h('div', { class: 'as-vk-row' }, walls.element, h('label', { class: 'as-vk-field' }, 'on', this.on)), this.row.element);
  }

  show(id: string | null): string | null {
    const set = this.lab.set?.spec;
    const reliefs = set?.reliefs ?? {};
    const found = id !== null && reliefs[id] ? id : (Object.keys(reliefs)[0] ?? null);
    if (found !== this.id) this.surface = null;
    this.id = found;
    this.draft = null;
    this.stopImport();
    this.refresh();
    return found;
  }

  setView(view: ViewState): void {
    if (this.row.setView(view)) this.preview.ask();
  }

  setDistance(distance: number | 'fit'): void {
    this.row.setDistance(distance);
  }

  key(event: KeyboardEvent): boolean {
    if (event.key === 'Escape' && this.importing) {
      this.stopImport();
      this.refresh();
      return true;
    }
    if (event.key.toLowerCase() === 'x') {
      this.setInk(this.painter.ink === '#');
      return true;
    }
    return this.tools.key(event);
  }

  dispose(): void {
    this.preview.stop();
    this.painter.dispose();
    this.row.dispose();
  }

  // ---- what is shown ----

  private setInk: (cut: boolean) => void;

  private get relief(): ReliefSpec | null {
    return this.draft ?? (this.id ? (this.lab.set?.spec.reliefs?.[this.id] ?? null) : null);
  }

  private refresh(): void {
    const set = this.lab.set?.spec;
    const relief = this.relief;
    if (!set) return;
    fill(
      this.names,
      Object.entries(set.reliefs ?? {}).map(([id, spec]) => {
        const users = surfacesWith(set, id).length;
        const size = readPicture(spec.picture);
        return h(
          'button',
          { type: 'button', class: 'as-vk-item', 'aria-current': String(id === this.id && !this.importing), onclick: () => this.lab.open('relief', id) },
          h('span', { class: 'as-vk-thumb' }, drawPicture(spec, 72, 72, 2)),
          h('span', {}, id, h('small', {}, `${size?.width ?? 0} × ${size?.height ?? 0} · ${users ? `${users} surface${users === 1 ? '' : 's'}` : 'unused'}`)),
        );
      }),
    );
    this.empty.hidden = Boolean(relief) || Boolean(this.importing);
    this.drawing.hidden = !relief || Boolean(this.importing);
    this.importer.hidden = !this.importing;
    const users = this.id ? surfacesWith(set, this.id) : [];
    options(this.on, Object.keys(set.surfaces), this.shownOn());
    if (relief && !this.importing) {
      const picture = readPicture(relief.picture);
      this.name.value = this.id ?? '';
      this.width.value = String(picture?.width ?? 0);
      this.height.value = String(picture?.height ?? 0);
      this.sizes.value = '';
      this.border.value = String(relief.border ?? 0);
      this.wear.value = String(relief.wear ?? 0);
      this.painter.setRows(rowsOf(picture));
      keepText(this.text, relief.picture.join('\n'));
      this.say();
      fill(
        this.surfaces,
        users.map((name) => h('span', { class: 'as-vk-chip' }, name, h('button', { type: 'button', title: `Take it from ${name}`, onclick: () => this.assign(name, false) }, '×'))),
      );
      const rest = Object.keys(set.surfaces).filter((name) => !users.includes(name));
      options(this.adding, [{ value: '', label: 'Add a surface…' }, ...rest.map((name) => ({ value: name, label: set.surfaces[name].relief === undefined ? name : `${name} (has another)` }))], '');
    }
    this.preview.ask();
  }

  private say(): void {
    const relief = this.relief;
    const picture = relief && readPicture(relief.picture);
    if (!relief || !picture) return;
    const border = relief.border ?? 0;
    const used = effectiveBorder(border, picture.width, picture.height);
    this.borderSays.textContent = used === border ? String(border) : `${border}, but only ${used} fit`;
    this.wearSays.textContent = `${Math.round((relief.wear ?? 0) * 100)}%`;
  }

  private shownOn(): string {
    const set = this.lab.set!.spec;
    if (this.surface && set.surfaces[this.surface]) return this.surface;
    return (this.id && surfacesWith(set, this.id)[0]) || firstSurface(set);
  }

  private async showWalls(): Promise<void> {
    const set = this.lab.set?.spec;
    if (!set || this.stages.hidden) return;
    const surface = this.shownOn();
    const relief = this.relief;
    let shown = set;
    if (relief) {
      const drafted = this.id && !this.importing ? { ...set, reliefs: { ...set.reliefs, [this.id]: relief } } : set;
      const has = !this.importing && set.surfaces[surface]?.relief === this.id;
      shown = has ? drafted : withRelief(drafted, surface, relief);
    }
    const scale = resolveKitScale(this.lab.document, this.lab.kit?.spec ?? null, set);
    await Promise.all(
      RELIEF_WALLS.map(async ({ id }, index) => {
        if (this.wall === 'all' || this.wall === id) await this.row.show(index, reliefWall(shown, surface, id, { worn: this.lab.view.worn, cubeMetres: scale.cubeMetres }), shown);
      }),
    );
  }

  private pinned(column: number, row: number): boolean {
    const picture = this.relief && readPicture(this.relief.picture);
    if (!picture) return false;
    const border = effectiveBorder(this.relief!.border ?? 0, picture.width, picture.height);
    return column < border || row < border || column >= picture.width - border || row >= picture.height - border;
  }

  private colorOf(mark: string, column: number, row: number): string {
    const pinned = this.pinned(column, row);
    if (mark === '.') return pinned ? '#4a3a1c' : '#20252d';
    return pinned ? '#e3ad55' : '#aeb7c4';
  }

  private drawBorder(ink: CanvasRenderingContext2D, cell: number, columns: number, rows: number): void {
    const border = effectiveBorder(this.relief?.border ?? 0, columns, rows);
    if (!border) return;
    ink.strokeStyle = '#ff8a3d';
    ink.lineWidth = 2;
    ink.strokeRect(border * cell, border * cell, (columns - 2 * border) * cell, (rows - 2 * border) * cell);
  }

  // ---- changes ----

  private drawn(rows: string[] | null): void {
    const relief = this.relief;
    if (!relief) return;
    const kept = this.id ? this.lab.set?.spec.reliefs?.[this.id] : undefined;
    const picture = rows && readPicture(rows);
    this.draft = picture ? { ...relief, picture: writePicture(picture, kept?.picture) } : null;
    this.preview.ask();
  }

  /** Takes only the slider that moved: the other one shows a value from the file rounded to its steps. */
  private slide(field: 'border' | 'wear'): void {
    const relief = this.relief;
    if (!relief) return;
    this.draft = { ...relief, [field]: Number(this[field].value) };
    this.say();
    this.painter.draw();
    this.preview.ask();
  }

  /** Puts what is being drawn into the file. */
  private keepDraft(): void {
    const { draft, id } = this;
    const { set } = this.lab;
    if (draft && id && set) this.lab.apply(putRelief(this.lab.document, set, id, draft), id);
  }

  private redraw(of: (cut: number) => number): void {
    const picture = this.relief && readPicture(this.relief.picture);
    if (!picture) return;
    this.drawn(writePicture({ ...picture, cut: picture.cut.map(of) }));
    this.keepDraft();
  }

  private sizeInput(title: string): HTMLInputElement {
    const input: HTMLInputElement = h('input', { type: 'number', class: 'as-vk-number', title, min: '1', max: String(MAX_PICTURE), onchange: () => this.resizeTo(`${this.width.value} × ${this.height.value}`) });
    return input;
  }

  private resizeTo(size: string): void {
    const [width, height] = size.split('×').map((part) => Math.max(1, Math.min(MAX_PICTURE, Math.round(Number(part)) || 0)));
    const picture = this.relief && readPicture(this.relief.picture);
    if (!picture || !height) return;
    this.drawn(writePicture(resizePicture(picture, width, height)));
    this.keepDraft();
  }

  private takeText(): void {
    const picture = readPicture(this.text.value.split('\n'));
    if (!picture || !this.relief) {
      this.lab.refuse('A picture needs at least one row that is not blank.');
      return this.refresh();
    }
    this.draft = { ...this.relief, picture: writePicture(picture, this.text.value.split('\n')) };
    this.keepDraft();
  }

  private put(base: string, relief: ReliefSpec): void {
    const { set } = this.lab;
    if (!set) return;
    const id = freeName(base, set.spec.reliefs);
    this.lab.apply(putRelief(this.lab.document, set, id, relief), id);
  }

  private create(): void {
    this.put('relief_1', { picture: writePicture(blankPicture(32, 32)), border: 4 });
  }

  private duplicate(): void {
    if (this.id && this.relief) this.put(this.id, this.relief);
  }

  private remove(): void {
    const { set } = this.lab;
    if (this.id && set) this.lab.apply(removeRelief(this.lab.document, set, this.id), null);
  }

  private rename(): void {
    const { set } = this.lab;
    const name = this.name.value.trim();
    if (!this.id || !set || name === this.id) return;
    const refused = !isId(name) ? 'A name has small letters, digits and underscores, a letter first.' : set.spec.reliefs?.[name] ? `There is a relief "${name}" already.` : null;
    if (refused) {
      this.lab.refuse(refused);
      this.name.value = this.id;
      return;
    }
    this.lab.apply(renameRelief(this.lab.document, set, this.id, name), name);
  }

  private assign(surface: string, on: boolean): void {
    const { set } = this.lab;
    if (!set || !this.id || !surface) return;
    if (on) this.surface = surface;
    this.lab.apply(assignRelief(this.lab.document, set, surface, on ? this.id : null, this.alsoWorn), this.id);
  }

  // ---- a picture from an image ----

  private async readImage(file: File | undefined): Promise<void> {
    this.file.value = '';
    if (!file) return;
    try {
      const image = await createImageBitmap(file, { premultiplyAlpha: 'none', colorSpaceConversion: 'none' });
      const canvas = h('canvas', { width: image.width, height: image.height });
      const ink = canvas.getContext('2d', { willReadFrequently: true })!;
      ink.drawImage(image, 0, 0);
      const { data, width, height } = ink.getImageData(0, 0, image.width, image.height);
      image.close();
      const name = file.name.replace(/\.[^.]*$/, '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^[_0-9]+|_+$/g, '');
      this.importing = { name: name || 'relief_1', pixels: data, width, height, image: canvas };
      // As many half cubes as pixels where that is a size to draw at, else the usual one in the image's shape.
      const fits = width <= 64 && height <= 64;
      this.importWidth.value = String(fits ? width : width >= height ? 32 : Math.max(1, Math.round((32 * width) / height)));
      this.importHeight.value = String(fits ? height : height >= width ? 32 : Math.max(1, Math.round((32 * height) / width)));
      this.draft = null;
      this.reimport();
      this.showImport();
      this.refresh();
    } catch (error) {
      this.lab.refuse(`Not an image the browser reads: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private showImport(): void {
    const { importing } = this;
    if (!importing) return;
    importing.image.className = 'as-vk-import-image';
    const replaces = this.id && this.lab.set?.spec.reliefs?.[this.id] ? this.id : null;
    fill(
      this.importer,
      h('h3', {}, `${importing.name} · ${importing.width} × ${importing.height} pixels`),
      h('div', { class: 'as-vk-import-pair' }, importing.image, this.importResult),
      h('div', { class: 'as-vk-row' }, h('label', { class: 'as-vk-field' }, 'Width', this.importWidth), h('label', { class: 'as-vk-field' }, 'Height', this.importHeight), h('span', { class: 'as-vk-quiet' }, 'half cubes'), h('label', { class: 'as-vk-check', title: 'Cut what is bright and leave what is dark' }, this.invert, 'Invert')),
      h('label', { class: 'as-vk-slider' }, h('span', {}, 'Threshold'), this.threshold, this.thresholdSays),
      h(
        'div',
        { class: 'as-vk-row' },
        button('Add as new', 'A new relief with this picture', () => this.takeImport(null), 'primary'),
        replaces && button(`Replace ${replaces}`, 'Its border, wear and surfaces stay', () => this.takeImport(replaces)),
        button('Cancel', 'Back to drawing (Esc)', () => (this.stopImport(), this.refresh())),
      ),
    );
  }

  private readonly importResult = h('div', { class: 'as-vk-import-result' });
  private readonly thresholdSays = h('output', { class: 'as-vk-quiet' });

  private reimport(): void {
    const { importing } = this;
    if (!importing) return;
    const side = (input: HTMLInputElement) => Math.max(1, Math.min(MAX_PICTURE, Math.round(Number(input.value)) || 1));
    const picture = importPicture(importing.pixels, importing.width, importing.height, {
      width: side(this.importWidth),
      height: side(this.importHeight),
      threshold: Number(this.threshold.value),
      invert: this.invert.checked,
    });
    const like = this.id ? this.lab.set?.spec.reliefs?.[this.id] : undefined;
    this.draft = { picture: writePicture(picture), border: like?.border ?? 4, wear: like?.wear };
    this.thresholdSays.textContent = this.threshold.value;
    fill(this.importResult, drawPicture(this.draft, 260, 260, 4));
    this.preview.ask();
  }

  private takeImport(id: string | null): void {
    const { importing, draft } = this;
    const { set } = this.lab;
    if (!importing || !draft || !set) return;
    this.stopImport();
    if (id) this.lab.apply(putRelief(this.lab.document, set, id, { ...set.spec.reliefs![id], picture: draft.picture }), id);
    else this.put(importing.name, draft);
  }

  private stopImport(): void {
    if (!this.importing) return;
    this.importing = null;
    this.draft = null;
  }
}
