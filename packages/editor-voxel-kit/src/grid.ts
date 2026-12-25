/** Cubes in a box, x to the right, y up and z toward whoever looks at the wall. */
export type Size3 = [number, number, number];

export class VoxelGrid {
  readonly cells: Uint16Array;

  constructor(
    readonly size: Size3,
    cells?: Uint16Array,
  ) {
    this.cells = cells ?? new Uint16Array(size[0] * size[1] * size[2]);
  }

  clone(): VoxelGrid {
    return new VoxelGrid(this.size, this.cells.slice());
  }

  contains(x: number, y: number, z: number): boolean {
    return x >= 0 && y >= 0 && z >= 0 && x < this.size[0] && y < this.size[1] && z < this.size[2];
  }

  /** What stands at a place, 0 for nothing and beyond the box. */
  get(x: number, y: number, z: number): number {
    return this.contains(x, y, z) ? this.cells[x + this.size[0] * (y + this.size[1] * z)] : 0;
  }

  set(x: number, y: number, z: number, slot: number): void {
    if (this.contains(x, y, z)) this.cells[x + this.size[0] * (y + this.size[1] * z)] = slot;
  }

  fill(from: Size3, to: Size3, slot: number): void {
    for (let z = from[2]; z < to[2]; z += 1) {
      for (let y = from[1]; y < to[1]; y += 1) for (let x = from[0]; x < to[0]; x += 1) this.set(x, y, z, slot);
    }
  }
}

/** The names of the materials in a grid, whose slots count from 1. */
export class Palette {
  readonly names: string[] = [];
  private readonly slots = new Map<string, number>();

  slot(name: string): number {
    let slot = this.slots.get(name);
    if (slot === undefined) {
      this.names.push(name);
      slot = this.names.length;
      this.slots.set(name, slot);
    }
    return slot;
  }
}
