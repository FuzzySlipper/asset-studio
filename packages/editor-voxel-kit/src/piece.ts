/** A kit's pieces: small drawings in depth, and how one is laid on a face. As `RustyTales.Core/Campaigns/VoxelKit.cs`. */
import type { LayerSpec, PieceLightSpec, PieceSpec } from './model.js';

interface Repeat {
  first: number;
  count: number;
}

const NONE: Repeat = { first: 0, count: 0 };

export class VoxelPiece {
  readonly width: number;
  readonly height: number;
  readonly columns: Repeat;
  /** Counted from the bottom row. */
  readonly rows: Repeat;
  readonly size: readonly [number, number] | null;
  readonly light: PieceLightSpec | null;
  /** How far it stands out of its face. */
  readonly proud: number;
  /** How far into its face it reaches, cut or coloured. */
  readonly deep: number;
  private readonly places: readonly (readonly LayerSpec[])[];

  constructor(
    readonly id: string,
    spec: PieceSpec,
  ) {
    this.height = spec.rows.length;
    this.width = spec.rows[0]?.length ?? 0;
    const places: (readonly LayerSpec[])[] = [];
    for (let row = this.height - 1; row >= 0; row -= 1) {
      for (let column = 0; column < this.width; column += 1) places.push(spec.legend[spec.rows[row][column]] ?? []);
    }
    this.places = places;
    const range = (side: 'columns' | 'rows'): Repeat => {
      const given = spec.repeat?.[side];
      return given ? { first: given[0], count: given[1] - given[0] + 1 } : NONE;
    };
    this.columns = range('columns');
    const rows = range('rows');
    this.rows = rows.count ? { first: this.height - rows.first - rows.count, count: rows.count } : NONE;
    this.size = spec.size ?? null;
    this.light = spec.light ?? null;
    const layers = places.flat();
    this.proud = Math.max(0, ...layers.map((layer) => layer.to));
    this.deep = Math.max(0, ...layers.map((layer) => -layer.from));
  }

  /** Whether it can be laid this wide and high. */
  fits(width: number, height: number): boolean {
    return fits(width, this.width, this.columns) && fits(height, this.height, this.rows);
  }

  /** Its width in a place this wide: as drawn, or stretched to its size or to the whole place. */
  widthIn(width: number): number {
    return !this.columns.count ? this.width : this.size ? Math.min(this.size[0], width) : width;
  }

  heightIn(height: number): number {
    return !this.rows.count ? this.height : this.size ? Math.min(this.size[1], height) : height;
  }

  /** The layers at a column and a row (from the bottom) of the piece laid this wide and high. */
  at(column: number, row: number, width: number, height: number): readonly LayerSpec[] {
    return this.places[drawn(row, height, this.height, this.rows) * this.width + drawn(column, width, this.width, this.columns)];
  }

  /** Where its light shines from, laid this wide and high: right, up and out of its lower left corner. */
  lightAt(width: number, height: number): [number, number, number] | null {
    if (!this.light) return null;
    const { at, out } = this.light;
    const column = at?.[0] ?? (this.width - 1) / 2;
    const row = at ? this.height - 1 - at[1] : (this.height - 1) / 2;
    const layers = this.places[Math.floor(row) * this.width + Math.floor(column)];
    return [
      find(column, width, this.width, this.columns) + 0.5,
      find(row, height, this.height, this.rows) + 0.5,
      out ?? frontOf(layers).depth + 0.5,
    ];
  }
}

/** How far out the foremost cube of some layers on a wall is, and its surface; none where it is the wall itself. */
export function frontOf(layers: readonly LayerSpec[]): { depth: number; surface?: string } {
  const [proud, deep] = [Math.max(0, ...layers.map((layer) => layer.to)), Math.min(0, ...layers.map((layer) => layer.from))];
  const last = [...layers].reverse();
  for (let depth = proud; depth > deep; depth -= 1) {
    const layer = last.find((one) => depth - 1 >= one.from && depth - 1 < one.to);
    if (layer?.surface !== undefined) return { depth, surface: layer.surface };
    if (!layer && depth <= 0) return { depth };
  }
  return { depth: deep };
}

function fits(size: number, asDrawn: number, repeat: Repeat): boolean {
  return repeat.count > 0 ? size >= asDrawn - repeat.count : size === asDrawn;
}

function drawn(at: number, size: number, asDrawn: number, repeat: Repeat): number {
  if (!repeat.count) return at % asDrawn;
  const after = asDrawn - repeat.first - repeat.count;
  if (at < repeat.first) return at;
  return at >= size - after ? at - size + asDrawn : repeat.first + ((at - repeat.first) % repeat.count);
}

function find(at: number, size: number, asDrawn: number, repeat: Repeat): number {
  const after = asDrawn - repeat.first - repeat.count;
  if (!repeat.count || at < repeat.first) return at;
  return at >= asDrawn - after ? size - asDrawn + at : (repeat.first + size - after - 1) / 2;
}
