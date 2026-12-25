import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  effectiveBorder,
  importPicture,
  lineCells,
  mirrored,
  readPicture,
  rectCells,
  resizePicture,
  sameRelief,
  writePicture,
} from '../src/index.js';

interface ImportCase {
  name: string;
  /** Rows of rrggbbaa. */
  pixels: string[];
  width: number;
  height: number;
  threshold: number;
  invert: boolean;
  picture: string[];
}

// Held to by internal/voxelkit too, so that the lab and the CLI make the same picture of an image.
const CASES = JSON.parse(readFileSync(new URL('./fixtures/import-relief.json', import.meta.url), 'utf8')) as ImportCase[];

describe('importing an image', () => {
  it.each(CASES.map((one) => [one.name, one] as const))('%s', (_, one) => {
    const pixels = one.pixels.join('').match(/../g)!.map((part) => parseInt(part, 16));
    expect(writePicture(importPicture(pixels, one.pixels[0].length / 8, one.pixels.length, one))).toEqual(one.picture);
  });
});

describe('pictures', () => {
  it('reads rows as the game does: trimmed, blank ones left out, short ones whole past their ends', () => {
    const picture = readPicture(['  #..#', '', '#.', '   '])!;
    expect([picture.width, picture.height]).toEqual([4, 2]);
    expect(writePicture(picture)).toEqual(['#..#', '#.##']);
    expect(readPicture(['', '  '])).toBeNull();
  });

  it('keeps the marks an author chose for what stands', () => {
    const rows = ['ABBA', 'A..A'];
    const picture = readPicture(rows)!;
    picture.cut[1] = 1;
    picture.cut[5] = 0;
    expect(writePicture(picture, rows)).toEqual(['A.BA', 'A#.A']);
  });

  it('resizes from the top left, with what is new standing', () => {
    const picture = readPicture(['..', '#.'])!;
    expect(writePicture(resizePicture(picture, 3, 3))).toEqual(['..#', '#.#', '###']);
    expect(writePicture(resizePicture(picture, 1, 2))).toEqual(['.', '#']);
  });

  it('gives a border no more room than the Engine does', () => {
    expect([effectiveBorder(4, 32, 32), effectiveBorder(4, 8, 32), effectiveBorder(4, 7, 7), effectiveBorder(9, 64, 64)]).toEqual([4, 3, 3, 8]);
    expect(effectiveBorder(3, 1, 9)).toBe(0);
  });

  it('draws lines, boxes and mirrors', () => {
    expect(lineCells(0, 0, 3, 1)).toEqual([[0, 0], [1, 0], [2, 1], [3, 1]]);
    expect(lineCells(2, 2, 2, 2)).toEqual([[2, 2]]);
    expect(rectCells(2, 2, 0, 0, false)).toHaveLength(8);
    expect(rectCells(0, 0, 2, 2, true)).toHaveLength(9);
    expect(mirrored(1, 0, 8, 4, 'both')).toEqual([[1, 0], [6, 0], [1, 3], [6, 3]]);
    expect(mirrored(1, 0, 8, 4, 'none')).toEqual([[1, 0]]);
  });

  it('tells reliefs apart as the Engine does', () => {
    const one = { picture: ['####', '#..#'], border: 0 };
    expect(sameRelief(one, { picture: [' ####', 'x..x'], wear: 0 })).toBe(true);
    expect(sameRelief(one, { ...one, wear: 0.1 })).toBe(false);
    expect(sameRelief(one, null)).toBe(false);
    expect(sameRelief(null, null)).toBe(true);
  });
});
