/** A grid of marks to draw on: the half cubes of a relief, or the rows of a piece. */
import { h } from './dom.js';
import { lineCells, mirrored, rectCells, type Symmetry } from './picture.js';

export type PaintTool = 'brush' | 'line' | 'box' | 'filled';

export interface PainterLook {
  colorOf: (mark: string, column: number, row: number) => string;
  /** Written on cells that are large enough. */
  labelOf?: (mark: string) => string;
  /** Drawn over the cells; `cell` is how many pixels one is. */
  over?: (ink: CanvasRenderingContext2D, cell: number, columns: number, rows: number) => void;
}

export interface PainterEvents {
  /** While a stroke is drawn; null when it is given up. */
  onDraft: (rows: string[] | null) => void;
  onCommit: (rows: string[]) => void;
  /** A mark was picked off the grid, to draw with from now on; false where that is none to draw with. */
  onPick: (mark: string) => boolean | void;
}

export class GridPainter {
  readonly element: HTMLElement;
  tool: PaintTool = 'brush';
  size = 1;
  symmetry: Symmetry = 'none';
  /** What the left button draws, and the right one. */
  ink = '.';
  other = '#';
  /** Told when picking starts and ends. */
  readonly watchers: ((picking: boolean) => void)[] = [];
  private armed = false;
  private readonly canvas: HTMLCanvasElement;
  private readonly where: HTMLElement;
  private readonly observer: ResizeObserver;
  private cells: string[][] = [];
  private draft: string[][] | null = null;
  private stroke: { mark: string; from: [number, number]; last: [number, number] } | null = null;
  private hover: [number, number] | null = null;
  private cell = 8;

  constructor(
    label: string,
    private readonly look: PainterLook,
    private readonly events: PainterEvents,
  ) {
    this.canvas = h('canvas', { class: 'as-vk-painter-canvas', tabIndex: 0, 'aria-label': label });
    this.where = h('div', { class: 'as-vk-painter-where' });
    this.element = h('div', { class: 'as-vk-painter' }, this.canvas, this.where);
    this.observer = new ResizeObserver(() => this.draw());
    this.observer.observe(this.element);
    this.canvas.addEventListener('contextmenu', (event) => event.preventDefault());
    this.canvas.addEventListener('pointerdown', (event) => this.down(event));
    this.canvas.addEventListener('pointermove', (event) => this.move(event));
    this.canvas.addEventListener('pointerup', () => this.up());
    this.canvas.addEventListener('pointercancel', () => this.cancel());
    this.canvas.addEventListener('pointerleave', () => {
      this.hover = null;
      this.draw();
    });
  }

  get columns(): number {
    return this.cells[0]?.length ?? 0;
  }

  /** Whether the next click picks a mark up instead of drawing. */
  get picking(): boolean {
    return this.armed;
  }

  set picking(on: boolean) {
    if (on === this.armed) return;
    this.armed = on;
    this.canvas.classList.toggle('picking', on);
    this.draw();
    for (const watcher of this.watchers) watcher(on);
  }

  setRows(rows: readonly string[]): void {
    const width = Math.max(0, ...rows.map((row) => row.length));
    this.cells = rows.map((row) => [...row.padEnd(width, ' ')]);
    this.stroke = this.draft = null;
    this.draw();
  }

  /** Gives up the stroke that is being drawn; whether there was one. */
  cancel(): boolean {
    if (!this.stroke) return false;
    this.stroke = this.draft = null;
    this.events.onDraft(null);
    this.draw();
    return true;
  }

  dispose(): void {
    this.observer.disconnect();
  }

  private at(event: PointerEvent): [number, number] {
    const box = this.canvas.getBoundingClientRect();
    return [Math.floor((event.clientX - box.left) / this.cell), Math.floor((event.clientY - box.top) / this.cell)];
  }

  private down(event: PointerEvent): void {
    if (!this.cells.length || (event.button !== 0 && event.button !== 2)) return;
    event.preventDefault();
    this.canvas.focus({ preventScroll: true }); // so that the tools' keys reach the lab
    const at = this.at(event);
    if (this.armed || (event.altKey && event.button === 0)) {
      const mark = this.cells[at[1]]?.[at[0]];
      if (mark === undefined) return;
      if (this.events.onPick(mark) !== false) this.picking = false;
      return this.draw();
    }
    this.canvas.setPointerCapture(event.pointerId);
    this.stroke = { mark: event.button === 2 ? this.other : this.ink, from: at, last: at };
    this.draft = this.cells.map((row) => row.slice());
    this.extend(at);
  }

  private move(event: PointerEvent): void {
    const at = this.at(event);
    if (this.hover && at[0] === this.hover[0] && at[1] === this.hover[1]) return;
    this.hover = at;
    if (this.stroke) this.extend(at);
    else this.draw();
  }

  private up(): void {
    if (!this.stroke || !this.draft) return;
    const changed = this.draft.some((row, y) => row.some((mark, x) => mark !== this.cells[y][x]));
    const rows = this.draft.map((row) => row.join(''));
    if (changed) this.cells = this.draft;
    this.stroke = this.draft = null;
    if (changed) this.events.onCommit(rows);
    else this.events.onDraft(null);
    this.draw();
  }

  private extend(to: [number, number]): void {
    const { stroke } = this;
    if (!stroke || !this.draft) return;
    if (this.tool === 'brush') {
      this.put(this.draft, lineCells(...stroke.last, ...to).flatMap((cell) => this.dab(cell)), stroke.mark);
    } else {
      this.draft = this.cells.map((row) => row.slice());
      this.put(this.draft, this.shape(stroke.from, to), stroke.mark);
    }
    stroke.last = to;
    this.events.onDraft(this.draft.map((row) => row.join('')));
    this.draw();
  }

  private shape(from: [number, number], to: [number, number]): [number, number][] {
    if (this.tool === 'line') return lineCells(...from, ...to).flatMap((cell) => this.dab(cell));
    return rectCells(...from, ...to, this.tool === 'filled');
  }

  private dab([column, row]: [number, number]): [number, number][] {
    const low = Math.floor((this.size - 1) / 2);
    return rectCells(column - low, row - low, column - low + this.size - 1, row - low + this.size - 1, true);
  }

  private put(cells: string[][], at: readonly [number, number][], mark: string): void {
    const [width, height] = [this.columns, cells.length];
    for (const cell of at) {
      for (const [column, row] of mirrored(...cell, width, height, this.symmetry)) {
        if (cells[row]?.[column] !== undefined) cells[row][column] = mark;
      }
    }
  }

  draw(): void {
    const cells = this.draft ?? this.cells;
    const [columns, rows] = [this.columns, cells.length];
    const [wide, high] = [this.element.clientWidth - 2, this.element.clientHeight - 24];
    if (!columns || wide < 8 || high < 8) return;
    this.cell = Math.max(4, Math.min(28, Math.floor(Math.min(wide / columns, high / rows))));
    const { cell } = this;
    const sharp = window.devicePixelRatio || 1;
    this.canvas.width = Math.round(columns * cell * sharp);
    this.canvas.height = Math.round(rows * cell * sharp);
    this.canvas.style.width = `${columns * cell}px`;
    this.canvas.style.height = `${rows * cell}px`;
    const ink = this.canvas.getContext('2d')!;
    ink.scale(sharp, sharp);
    ink.font = `${Math.floor(cell * 0.62)}px ui-monospace, monospace`;
    ink.textAlign = 'center';
    ink.textBaseline = 'middle';
    cells.forEach((row, y) =>
      row.forEach((mark, x) => {
        ink.fillStyle = this.look.colorOf(mark, x, y);
        ink.fillRect(x * cell, y * cell, cell, cell);
        const label = cell >= 13 ? this.look.labelOf?.(mark) : undefined;
        if (!label) return;
        ink.fillStyle = 'rgba(255, 255, 255, 0.75)';
        ink.fillText(label, (x + 0.5) * cell, (y + 0.55) * cell);
      }),
    );
    if (cell >= 6) {
      ink.strokeStyle = 'rgba(0, 0, 0, 0.28)';
      ink.lineWidth = 1;
      ink.beginPath();
      for (let x = 1; x < columns; x += 1) ink.rect(x * cell - 0.5, 0, 0, rows * cell);
      for (let y = 1; y < rows; y += 1) ink.rect(0, y * cell - 0.5, columns * cell, 0);
      ink.stroke();
    }
    this.look.over?.(ink, cell, columns, rows);
    this.drawSymmetry(ink, cell, columns, rows);
    if (this.hover && !this.stroke) {
      ink.strokeStyle = '#ffffff';
      ink.lineWidth = 1.5;
      const under = !this.armed && (this.tool === 'brush' || this.tool === 'line') ? this.dab(this.hover) : [this.hover];
      for (const at of under) {
        for (const [x, y] of mirrored(...at, columns, rows, this.armed ? 'none' : this.symmetry)) {
          if (x >= 0 && y >= 0 && x < columns && y < rows) ink.strokeRect(x * cell + 0.75, y * cell + 0.75, cell - 1.5, cell - 1.5);
        }
      }
    }
    this.where.textContent = this.told(columns, rows);
  }

  private told(columns: number, rows: number): string {
    const { hover, stroke } = this;
    if (stroke && hover && this.tool !== 'brush') {
      return `${Math.abs(hover[0] - stroke.from[0]) + 1} × ${Math.abs(hover[1] - stroke.from[1]) + 1}`;
    }
    const inside = hover && hover[0] >= 0 && hover[1] >= 0 && hover[0] < columns && hover[1] < rows;
    return inside ? `column ${hover[0]}, row ${hover[1]}` : `${columns} × ${rows}`;
  }

  private drawSymmetry(ink: CanvasRenderingContext2D, cell: number, columns: number, rows: number): void {
    if (this.symmetry === 'none') return;
    ink.strokeStyle = '#5eead4';
    ink.lineWidth = 1;
    ink.setLineDash([4, 3]);
    ink.beginPath();
    if (this.symmetry !== 'vertical') ink.rect((columns * cell) / 2, 0, 0, rows * cell);
    if (this.symmetry !== 'horizontal') ink.rect(0, (rows * cell) / 2, columns * cell, 0);
    ink.stroke();
    ink.setLineDash([]);
  }
}
