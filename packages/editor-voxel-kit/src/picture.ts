/** Pictures of relief: rows of half cubes, `.` cut and `#` standing. */
import type { ReliefSpec } from './model.js';

export const MAX_BORDER = 8;
/** What the lab offers to draw at; a file may have others. */
export const MAX_PICTURE = 128;

export interface Picture {
  width: number;
  height: number;
  /** By rows from the top one: 1 where a half cube is cut. */
  cut: Uint8Array;
}

/** A picture as the game reads it: rows trimmed, blank ones left out, short ones standing past their ends. */
export function readPicture(rows: readonly string[]): Picture | null {
  const lines = rows.map((row) => row.trim()).filter((row) => row.length > 0);
  if (!lines.length) return null;
  const width = Math.max(...lines.map((line) => line.length));
  const cut = new Uint8Array(width * lines.length);
  lines.forEach((line, row) => {
    for (let column = 0; column < line.length; column += 1) if (line[column] === '.') cut[row * width + column] = 1;
  });
  return { width, height: lines.length, cut };
}

/**
 * The picture as rows. A cell keeps the character `like` has there while it stays as it was, so marks an author chose
 * for what stands are not flattened.
 */
export function writePicture(picture: Picture, like?: readonly string[]): string[] {
  const old = like?.map((row) => row.trim()).filter((row) => row.length > 0) ?? [];
  return Array.from({ length: picture.height }, (_, row) => {
    let line = '';
    for (let column = 0; column < picture.width; column += 1) {
      const mark = old[row]?.[column];
      line += picture.cut[row * picture.width + column] ? '.' : mark && mark !== '.' && mark.trim() ? mark : '#';
    }
    return line;
  });
}

export function blankPicture(width: number, height: number): Picture {
  return { width, height, cut: new Uint8Array(width * height) };
}

/** Another size, the drawing kept at the top left and what is new standing. */
export function resizePicture(picture: Picture, width: number, height: number): Picture {
  const resized = blankPicture(width, height);
  for (let row = 0; row < Math.min(height, picture.height); row += 1) {
    for (let column = 0; column < Math.min(width, picture.width); column += 1) {
      resized.cut[row * width + column] = picture.cut[row * picture.width + column];
    }
  }
  return resized;
}

/** The border the Engine uses: at most 8, and less than half the smaller side. */
export function effectiveBorder(border: number, width: number, height: number): number {
  return Math.max(0, Math.min(Math.trunc(border), MAX_BORDER, Math.floor((Math.min(width, height) - 1) / 2)));
}

export type Symmetry = 'none' | 'horizontal' | 'vertical' | 'both';

/** The cells one cell stands for under a symmetry: its mirror from left to right, from top to bottom, or both. */
export function mirrored(column: number, row: number, width: number, height: number, symmetry: Symmetry): [number, number][] {
  const cells: [number, number][] = [[column, row]];
  if (symmetry === 'horizontal' || symmetry === 'both') cells.push([width - 1 - column, row]);
  if (symmetry === 'vertical' || symmetry === 'both') cells.push([column, height - 1 - row]);
  if (symmetry === 'both') cells.push([width - 1 - column, height - 1 - row]);
  return cells;
}

/** Every cell of a straight line between two cells, both included. */
export function lineCells(fromColumn: number, fromRow: number, toColumn: number, toRow: number): [number, number][] {
  const cells: [number, number][] = [];
  const across = Math.abs(toColumn - fromColumn);
  const down = Math.abs(toRow - fromRow);
  const stepX = Math.sign(toColumn - fromColumn);
  const stepY = Math.sign(toRow - fromRow);
  let [column, row, error] = [fromColumn, fromRow, across - down];
  for (;;) {
    cells.push([column, row]);
    if (column === toColumn && row === toRow) return cells;
    const twice = 2 * error;
    if (twice > -down) {
      error -= down;
      column += stepX;
    }
    if (twice < across) {
      error += across;
      row += stepY;
    }
  }
}

/** The cells of a rectangle between two corners: all of them, or its outline. */
export function rectCells(aColumn: number, aRow: number, bColumn: number, bRow: number, filled: boolean): [number, number][] {
  const [left, right] = [Math.min(aColumn, bColumn), Math.max(aColumn, bColumn)];
  const [top, bottom] = [Math.min(aRow, bRow), Math.max(aRow, bRow)];
  const cells: [number, number][] = [];
  for (let row = top; row <= bottom; row += 1) {
    for (let column = left; column <= right; column += 1) {
      if (filled || row === top || row === bottom || column === left || column === right) cells.push([column, row]);
    }
  }
  return cells;
}

export interface ImportOptions {
  width: number;
  height: number;
  /** From 0 to 1: what is as bright or brighter stands. */
  threshold?: number;
  /** Bright is cut and dark stands. */
  invert?: boolean;
}

/**
 * A picture from an image's 8-bit RGBA pixels: each half cube is the mean brightness (Rec. 709, clear pixels dark) of
 * the part of the image it covers. `internal/voxelkit` does the same sums for the CLI, and both are held to one set of
 * fixtures.
 */
export function importPicture(pixels: ArrayLike<number>, width: number, height: number, options: ImportOptions): Picture {
  const threshold = options.threshold ?? 0.5;
  const picture = blankPicture(options.width, options.height);
  const spanOf = (index: number, count: number, size: number): [number, number] => [(index * size) / count, ((index + 1) * size) / count];
  for (let row = 0; row < options.height; row += 1) {
    const [top, bottom] = spanOf(row, options.height, height);
    for (let column = 0; column < options.width; column += 1) {
      const [left, right] = spanOf(column, options.width, width);
      let sum = 0;
      let area = 0;
      for (let y = Math.floor(top); y < Math.min(height, Math.ceil(bottom)); y += 1) {
        const tall = Math.min(bottom, y + 1) - Math.max(top, y);
        for (let x = Math.floor(left); x < Math.min(width, Math.ceil(right)); x += 1) {
          const covered = tall * (Math.min(right, x + 1) - Math.max(left, x));
          const at = 4 * (y * width + x);
          const light = (0.2126 * pixels[at] + 0.7152 * pixels[at + 1] + 0.0722 * pixels[at + 2]) / 255;
          sum += covered * light * (pixels[at + 3] / 255);
          area += covered;
        }
      }
      // A flat image right at the threshold must not turn on the last bit of the sum.
      const stands = area > 0 && sum / area >= threshold - 1e-9;
      picture.cut[row * options.width + column] = stands === Boolean(options.invert) ? 1 : 0;
    }
  }
  return picture;
}

/** Whether two reliefs are one to the Engine, whose patches go on from a material to another with an equal one. */
export function sameRelief(one: ReliefSpec | null, other: ReliefSpec | null): boolean {
  if (!one || !other) return one === other;
  const [a, b] = [readPicture(one.picture), readPicture(other.picture)];
  if (!a || !b) return a === b;
  return (
    a.width === b.width &&
    a.height === b.height &&
    a.cut.every((cut, at) => cut === b.cut[at]) &&
    effectiveBorder(one.border ?? 0, a.width, a.height) === effectiveBorder(other.border ?? 0, b.width, b.height) &&
    (one.wear ?? 0) === (other.wear ?? 0)
  );
}
