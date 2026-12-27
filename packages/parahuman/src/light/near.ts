/** Points sorted into cubes, to ask what lies within one cube's width of a place. */
export class Near {
  private readonly cells = new Map<string, number[]>();

  constructor(private readonly pos: ArrayLike<number>, private readonly reach: number, ids?: Iterable<number>) {
    for (const i of ids ?? Array.from({ length: pos.length / 3 }, (_, k) => k)) {
      const key = this.key(pos[3 * i], pos[3 * i + 1], pos[3 * i + 2]);
      const cell = this.cells.get(key);
      if (cell) cell.push(i);
      else this.cells.set(key, [i]);
    }
  }

  private key(x: number, y: number, z: number, i = 0, j = 0, k = 0): string {
    return `${Math.floor(x / this.reach) + i},${Math.floor(y / this.reach) + j},${Math.floor(z / this.reach) + k}`;
  }

  /** Calls `found` for every point in reach, until it returns true. Says whether it did. */
  each(x: number, y: number, z: number, found: (id: number, distance: number) => boolean | void): boolean {
    for (let i = -1; i < 2; i++) for (let j = -1; j < 2; j++) for (let k = -1; k < 2; k++) {
      for (const id of this.cells.get(this.key(x, y, z, i, j, k)) ?? []) {
        const d = Math.hypot(this.pos[3 * id] - x, this.pos[3 * id + 1] - y, this.pos[3 * id + 2] - z);
        if (d <= this.reach && found(id, d)) return true;
      }
    }
    return false;
  }

  any(x: number, y: number, z: number): boolean {
    return this.each(x, y, z, () => true);
  }
}

/** One number for all points that share a place (and, if given, a spot on the picture). */
export function weld(pos: ArrayLike<number>, uv?: ArrayLike<number>): { group: Uint32Array; first: number[] } {
  const known = new Map<string, number>(), first: number[] = [], group = new Uint32Array(pos.length / 3);
  for (let i = 0; i < group.length; i++) {
    let key = `${Math.round(pos[3 * i] * 1e5)},${Math.round(pos[3 * i + 1] * 1e5)},${Math.round(pos[3 * i + 2] * 1e5)}`;
    if (uv) key += `,${Math.round(uv[2 * i] * 1e4)},${Math.round(uv[2 * i + 1] * 1e4)}`;
    let g = known.get(key);
    if (g === undefined) {
      known.set(key, (g = first.length));
      first.push(i);
    }
    group[i] = g;
  }
  return { group, first };
}
