import { Vector3 } from 'three';

// Orthographic splats in lattice units. Use the same depth convention for
// the baked sky occlusion and for the key light while it moves.
export class Visibility {
  depth: Float32Array;
  samples: Int32Array;
  heights: Float32Array;
  center = new Vector3(0, 222, -20);
  u = new Vector3();
  v = new Vector3();

  constructor(
    readonly cells: { center: Vector3; size: number }[],
    readonly width = 512,
    center?: Vector3,
  ) {
    this.depth = new Float32Array(width * width);
    if (center) this.center.copy(center);
    this.samples = new Int32Array(cells.length);
    this.heights = new Float32Array(cells.length);
  }

  project(dir: Vector3) {
    const { depth, u, v, width } = this;
    u.crossVectors(dir, new Vector3(0, 1, 0)).normalize();
    v.crossVectors(dir, u);
    depth.fill(-1024);
    const q = new Vector3();
    this.cells.forEach(({ center: p, size }, j) => {
      q.subVectors(p, this.center);
      const pixel = Math.round(q.dot(u)) + width / 2 + (Math.round(q.dot(v)) + width / 2) * width;
      this.samples[j] = pixel;
      const height = (this.heights[j] = q.dot(dir));
      const r = Math.floor(size / 2);
      for (let a = -r; a <= r; a++)
        for (let b = -r; b <= r; b++) {
          const id = pixel + a + b * width;
          depth[id] = Math.max(depth[id], height);
        }
    });
  }

  ambient(normals: Vector3[]) {
    const light = new Float32Array(this.cells.length);
    const total = new Float32Array(this.cells.length);
    const count = 48;
    for (let i = 0; i < count; i++) {
      const dir = new Vector3().setFromSphericalCoords(
        1,
        Math.acos(1 - ((i + 0.5) * 2) / count),
        i * 2.399963,
      );
      this.project(dir);
      this.cells.forEach(({ size }, j) => {
        const w = Math.max(0, normals[j].dot(dir));
        total[j] += w;
        if (this.depth[this.samples[j]] - this.heights[j] < size * 1.65) light[j] += w;
      });
    }
    return light.map((x, i) => 0.32 + (0.68 * x) / (total[i] || 1));
  }

  // Offset the receiver by a little more than a voxel to suppress the
  // staircase's self-shadow. Only larger shapes should cast visible shade.
  direct(out: Float32Array) {
    this.cells.forEach(({ size }, i) => {
      const d = this.heights[i] + size * 1.55 + 2.5;
      const p = this.samples[i];
      let visible = 0;
      for (let a = -2; a <= 2; a++)
        for (let b = -2; b <= 2; b++) {
          const z = this.depth[p + a + b * this.width];
          visible += Math.min(1, Math.max(0, (d - z) / 4 + 0.5));
        }
      out[i] = visible / 25;
    });
  }
}
