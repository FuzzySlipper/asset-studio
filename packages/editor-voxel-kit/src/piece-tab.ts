/** Pieces: rows of marks to draw, the legend that gives each mark its depth, and the piece on a wall. */
import { SurfaceColors, pixelReader } from './colors.js';
import { button, coalesced, fill, h, keepText, options, rebuilt } from './dom.js';
import { imageList } from './image-list.js';
import { pieceReferences, putLegend, putPieceReferences, putPieceRows, removeLegend } from './edits.js';
import type { LabContext, LabTab } from './lab.js';
import { defaultWallSurface, resolveKitScale, stylesOf, surfaceOfRole, type LayerSpec, type PieceSpec, type StyleSpec } from './model.js';
import { GridPainter } from './painter.js';
import { frontOf } from './piece.js';
import { pieceScene } from './scenes.js';
import { ReferencePanel } from './reference-panel.js';
import { paintTools } from './tools.js';
import { StageRow, type ViewState } from './view.js';
import { besideFile } from './voxel-model.js';

export class PieceTab implements LabTab {
  readonly list = h('div', { class: 'as-vk-tab' });
  readonly editor = h('div', { class: 'as-vk-tab' });
  readonly stages: HTMLElement;
  private readonly row: StageRow;
  private readonly painter: GridPainter;
  private readonly tools: ReturnType<typeof paintTools>;
  private readonly colors: SurfaceColors;
  private readonly references: ReferencePanel;
  private readonly preview = coalesced(() => this.showPiece());
  private readonly recolor = coalesced(() => this.refresh());
  private id: string | null = null;
  private fitted: string | null = null;
  private draft: string[] | null = null;
  private main: string | null = null;
  private style: string | null = null;

  private readonly filter = h('input', { type: 'search', class: 'as-vk-input', placeholder: 'Find a piece', 'aria-label': 'Find a piece', oninput: () => this.listNames() });
  private readonly names = h('div', { class: 'as-vk-items' });
  private readonly title = h('h3', {});
  private readonly told = h('p', { class: 'as-vk-quiet' });
  private readonly used = h('div', { class: 'as-vk-chips' });
  private readonly legend = h('div', { class: 'as-vk-legend' });
  private readonly surfaceNames = h('datalist', { id: `as-vk-surfaces-${Math.random().toString(36).slice(2)}` });
  private readonly text = h('textarea', { class: 'as-vk-text', spellcheck: false, rows: 10, 'aria-label': 'Rows as text', onchange: () => this.takeText() });
  private readonly on = h('select', { class: 'as-vk-select', title: 'What "main" is made of', onchange: () => ((this.main = this.on.value), this.refresh()) });
  private readonly styles = h('select', { class: 'as-vk-select', title: 'Whose materials it wears', onchange: () => ((this.style = this.styles.value), this.refresh()) });

  constructor(private readonly lab: LabContext) {
    this.colors = new SurfaceColors(lab.textures, () => this.recolor.ask());
    const images = pixelReader(lab.textures, 'image');
    const choices = imageList(lab, () => this.lab.kit?.file ?? 0);
    this.references = new ReferencePanel(
      {
        onReferences: (spec) => this.lab.kit && this.id && this.lab.apply(putPieceReferences(this.lab.document, this.lab.kit.spec.id, this.id, spec), this.id),
        onLook: () => this.painter.draw(),
        image: (path) => images(besideFile(this.lab.document.files[this.lab.kit!.file].path, path)),
        images: choices.id,
        refuse: (message) => this.lab.refuse(message),
      },
      ['front', 'side'],
      true,
    );
    this.references.element.addEventListener('toggle', () => choices.fill());
    this.painter = new GridPainter(
      'The piece from the front, in cubes',
      { colorOf: (mark) => this.colorOf(mark), labelOf: (mark) => mark.trim(), over: (ink, cell, columns, rows) => (this.references.over(ink, columns * cell, rows * cell, 'front'), this.drawRepeat(ink, cell)) },
      {
        onDraft: (rows) => ((this.draft = rows), this.preview.ask()),
        onCommit: (rows) => this.putRows(rows),
        onPick: (mark) => this.setInk(mark),
      },
    );
    this.painter.other = ' ';
    this.tools = paintTools(this.painter);
    this.list.append(h('div', { class: 'as-vk-row' }, this.filter), this.names);
    this.editor.append(
      h('div', { class: 'as-vk-row' }, this.title, this.used),
      this.told,
      this.tools.element,
      this.painter.element,
      this.legend,
      this.references.element,
      choices.element,
      this.surfaceNames,
      h('details', {}, h('summary', {}, 'Rows as text'), this.text),
    );
    this.row = new StageRow([{ label: 'On its wall' }], lab.textures, lab.view);
    this.stages = h(
      'div',
      { class: 'as-vk-tab' },
      h('div', { class: 'as-vk-row' }, h('label', { class: 'as-vk-field' }, 'main', this.on), h('label', { class: 'as-vk-field' }, 'materials of', this.styles)),
      h('div', { class: 'as-vk-beside' }, this.row.element, this.references.card),
    );
  }

  show(id: string | null): string | null {
    const pieces = this.lab.kit?.spec.pieces ?? {};
    const found = id !== null && pieces[id] ? id : (Object.keys(pieces)[0] ?? null);
    if (found !== this.id) this.style = null;
    this.id = found;
    this.draft = null;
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
    return this.tools.key(event);
  }

  dispose(): void {
    this.preview.stop();
    this.recolor.stop();
    this.painter.dispose();
    this.row.dispose();
  }

  private get piece(): PieceSpec | null {
    return this.id ? (this.lab.kit?.spec.pieces[this.id] ?? null) : null;
  }

  private worn(): { style: StyleSpec | null; main: string } {
    const [kit, set] = [this.lab.kit!.spec, this.lab.set!.spec];
    const of = this.style && kit.styles[this.style] ? this.style : this.id ? stylesOf(kit, this.id)[0] : undefined;
    const style = of ? kit.styles[of] : null;
    return { style, main: this.main && set.surfaces[this.main] ? this.main : defaultWallSurface(this.lab.document, kit, set, style) };
  }

  private refresh(): void {
    const { kit, set } = this.lab;
    this.editor.classList.toggle('blank', !this.piece || !set);
    if (!kit || !set) {
      fill(this.names, h('p', { class: 'as-vk-quiet' }, kit ? 'The surface set of this kit is not here.' : 'This file has no voxel kit.'));
      return;
    }
    this.listNames();
    const { piece, id } = this;
    if (!piece || !id) return;
    const { main } = this.worn();
    const users = stylesOf(kit.spec, id);
    options(this.on, Object.keys(set.spec.surfaces), main);
    options(this.styles, Object.keys(kit.spec.styles), this.style ?? users[0] ?? Object.keys(kit.spec.styles)[0] ?? '');
    this.title.textContent = id;
    fill(this.used, users.map((style) => h('button', { type: 'button', class: 'as-vk-chip', title: 'Open this style', onclick: () => this.lab.open('styles', style) }, style)));
    const depths = Object.values(piece.legend).flat();
    const [proud, deep] = [Math.max(0, ...depths.map((layer) => layer.to)), Math.max(0, ...depths.map((layer) => -layer.from))];
    const { columns, rows } = piece.repeat ?? {};
    this.references.element.hidden = !this.lab.document.references;
    this.references.show(`${kit.spec.id}/${id}`, pieceReferences(this.lab.document, kit.spec.id, id));
    this.told.textContent = [
      `${piece.rows[0]?.length ?? 0} × ${piece.rows.length} cubes, ${proud} out of the wall and ${deep} into it`,
      columns && `columns ${columns[0]} to ${columns[1]} repeat`,
      rows && `rows ${rows[0]} to ${rows[1]} repeat`,
      piece.light && 'has a lamp',
      users.length ? '' : 'in no style',
    ]
      .filter(Boolean)
      .join('; ');
    const marks = Object.keys(piece.legend);
    if (this.painter.ink !== ' ' && !marks.includes(this.painter.ink)) this.painter.ink = marks[0] ?? ' ';
    this.painter.setRows(piece.rows);
    keepText(this.text, piece.rows.join('\n'));
    const roles = ['main', ...Object.keys({ ...kit.spec.materials, ...Object.assign({}, ...Object.values(kit.spec.styles).map((style) => style.materials ?? {})) })];
    fill(this.surfaceNames, [...new Set([...roles, ...Object.keys(set.spec.surfaces)])].map((name) => h('option', { value: name })));
    rebuilt(this.legend, () => this.buildLegend(piece));
    this.preview.ask();
  }

  private listNames(): void {
    const pieces = this.lab.kit?.spec.pieces ?? {};
    const sought = this.filter.value.trim().toLowerCase();
    fill(
      this.names,
      Object.entries(pieces)
        .filter(([id]) => id.toLowerCase().includes(sought))
        .map(([id, piece]) =>
          h(
            'button',
            { type: 'button', class: 'as-vk-item', 'aria-current': String(id === this.id), onclick: () => this.lab.open('pieces', id) },
            h('span', { class: 'as-vk-thumb' }, this.thumbnail(piece)),
            h('span', {}, id, h('small', {}, `${piece.rows[0]?.length ?? 0} × ${piece.rows.length}`)),
          ),
        ),
    );
  }

  private thumbnail(piece: PieceSpec): HTMLCanvasElement {
    const [columns, rows] = [piece.rows[0]?.length ?? 1, piece.rows.length || 1];
    const canvas = h('canvas', { width: columns, height: rows });
    // As large as whole pixels allow, so that it stays crisp.
    const scale = Math.max(1, Math.floor(36 / Math.max(columns, rows)));
    canvas.style.width = `${columns * scale}px`;
    canvas.style.height = `${rows * scale}px`;
    const ink = canvas.getContext('2d')!;
    piece.rows.forEach((row, y) =>
      [...row].forEach((mark, x) => {
        ink.fillStyle = this.colorOf(mark, piece);
        ink.fillRect(x, y, 1, 1);
      }),
    );
    return canvas;
  }

  /** A mark's foremost cube in its surface's colour, lighter the farther out it stands. */
  private colorOf(mark: string, piece = this.piece): string {
    const layers = piece?.legend[mark];
    const { kit, set } = this.lab;
    if (!layers?.length || !kit || !set) return mark === ' ' || layers ? '#1b2027' : '#ff00ff';
    const { style, main } = this.worn();
    const { depth, surface } = frontOf(layers);
    const light = depth >= 0 ? Math.min(1.5, 0.75 + 0.12 * depth) : Math.max(0.12, 0.45 + 0.06 * depth);
    return this.colors.of(set.spec, surfaceOfRole(kit.spec, style, surface ?? 'main', main), light);
  }

  /** Marks at the upper and left edge what repeats. */
  private drawRepeat(ink: CanvasRenderingContext2D, cell: number): void {
    const { columns, rows } = this.piece?.repeat ?? {};
    ink.fillStyle = '#5eead4';
    if (columns) ink.fillRect(columns[0] * cell, 0, (columns[1] - columns[0] + 1) * cell, 3);
    if (rows) ink.fillRect(0, rows[0] * cell, 3, (rows[1] - rows[0] + 1) * cell);
  }

  private async showPiece(): Promise<void> {
    const { kit, set } = this.lab;
    const { piece, id } = this;
    if (!kit || !set || !piece || !id || this.stages.hidden) return;
    const spec = this.draft ? { ...kit.spec, pieces: { ...kit.spec.pieces, [id]: { ...piece, rows: this.draft } } } : kit.spec;
    const scale = resolveKitScale(this.lab.document, spec, set.spec);
    const scene = pieceScene(spec, set.spec, id, {
      ...this.worn(),
      worn: this.lab.view.worn,
      foot: pieceReferences(this.lab.document, kit.spec.id, id).height,
      cellMetres: scale.cellMetres,
      cubeMetres: scale.cubeMetres,
    });
    if (!scene) return;
    await this.row.show(0, scene, set.spec, this.fitted !== id);
    this.fitted = id;
  }

  // ---- changes ----

  private putRows(rows: string[]): void {
    const { kit } = this.lab;
    if (kit && this.id) this.lab.apply(putPieceRows(this.lab.document, kit, this.id, rows), this.id);
  }

  private takeText(): void {
    const rows = this.text.value.replace(/\n+$/, '').split('\n');
    const width = Math.max(...rows.map((row) => row.length));
    if (width) return this.putRows(rows.map((row) => row.padEnd(width, ' ')));
    this.lab.refuse('A piece needs at least one row.');
    this.refresh();
  }

  private putMark(mark: string, layers: LayerSpec[]): void {
    const { kit } = this.lab;
    if (!kit || !this.id) return;
    if (layers.some((layer) => !(Number.isInteger(layer.from) && Number.isInteger(layer.to) && layer.from < layer.to))) {
      this.lab.refuse('A layer runs from a cube up to one farther out.');
      return this.refresh();
    }
    this.lab.apply(putLegend(this.lab.document, kit, this.id, mark, layers), this.id);
  }

  private setInk(mark: string): void {
    this.painter.ink = mark;
    for (const one of this.legend.querySelectorAll<HTMLElement>('.as-vk-mark')) one.setAttribute('aria-pressed', String(one.dataset.key === `ink/${mark}`));
  }

  private buildLegend(piece: PieceSpec): void {
    const add = h('input', {
      class: 'as-vk-mark-input',
      maxLength: 1,
      placeholder: '+',
      title: 'Type a character to add a mark',
      'data-key': 'add',
      oninput: () => {
        const mark = add.value.trim();
        if (!mark) return;
        if (piece.legend[mark]) this.lab.refuse(`'${mark}' is there already.`);
        else {
          this.painter.ink = mark;
          this.putMark(mark, [{ from: 0, to: 1, surface: 'main' }]);
        }
        add.value = '';
      },
    });
    const inkOf = (mark: string, label: string, title: string) =>
      h(
        'button',
        {
          type: 'button',
          class: 'as-vk-mark',
          title,
          'data-key': `ink/${mark}`,
          'aria-pressed': String(this.painter.ink === mark),
          style: `background: ${this.colorOf(mark)}`,
          onclick: () => this.setInk(mark),
        },
        label,
      );
    fill(
      this.legend,
      h('div', { class: 'as-vk-legend-row' }, inkOf(' ', '␣', 'Draw the wall as it is (so does the right button)'), h('span', { class: 'as-vk-quiet' }, 'the wall as it is')),
      Object.entries(piece.legend).map(([mark, layers]) => {
        const count = piece.rows.reduce((sum, row) => sum + row.split(mark).length - 1, 0);
        return h(
          'div',
          { class: 'as-vk-legend-row' },
          inkOf(mark, mark, `Draw with '${mark}'`),
          h(
            'div',
            { class: 'as-vk-layers' },
            layers.map((layer, at) => this.layerRow(mark, layers, layer, at)),
            !layers.length && h('span', { class: 'as-vk-quiet' }, 'the wall as it is'),
          ),
          button('+', 'Another layer for this mark', () => {
            const from = Math.max(0, ...layers.map((layer) => layer.to));
            this.putMark(mark, [...layers, { from, to: from + 1, surface: 'main' }]);
          }),
          h('span', { class: 'as-vk-quiet as-vk-count' }, `× ${count}`),
          count ? null : button('Delete', 'Nothing is drawn with it', () => {
            const { kit } = this.lab;
            if (kit && this.id) this.lab.apply(removeLegend(this.lab.document, kit, this.id, mark), this.id);
          }),
        );
      }),
      h('div', { class: 'as-vk-legend-row' }, add, h('span', { class: 'as-vk-quiet' }, 'a new mark')),
    );
  }

  private layerRow(mark: string, layers: LayerSpec[], layer: LayerSpec, at: number): HTMLElement {
    const change = (part: Partial<LayerSpec>) => this.putMark(mark, layers.map((one, index) => (index === at ? { ...one, ...part } : one)));
    const depth = (field: 'from' | 'to', title: string) => {
      const input = h('input', { type: 'number', class: 'as-vk-number', step: '1', title, value: String(layer[field]), 'data-key': `${mark}/${at}/${field}`, onchange: () => change({ [field]: Number(input.value) }) });
      return input;
    };
    const surface = h('input', {
      class: 'as-vk-input',
      placeholder: 'cut away',
      title: 'A material of the kit or a surface of its set; blank cuts the cubes away',
      value: layer.surface ?? '',
      'data-key': `${mark}/${at}/surface`,
      onchange: () => change({ surface: surface.value.trim() || undefined }),
    });
    surface.setAttribute('list', this.surfaceNames.id);
    return h(
      'div',
      { class: 'as-vk-layer' },
      depth('from', 'First cube, counted out of the wall; below 0 is inside it'),
      '–',
      depth('to', 'Up to this cube, which is not part of it'),
      surface,
      h('button', { type: 'button', class: 'as-vk-x', title: 'Take this layer away', onclick: () => this.putMark(mark, layers.filter((_, index) => index !== at)) }, '×'),
    );
  }
}
