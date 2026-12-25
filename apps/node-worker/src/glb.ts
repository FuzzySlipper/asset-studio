import fs from 'node:fs';

interface Accessor {
  bufferView: number;
  byteOffset?: number;
  componentType: number;
  count: number;
  min?: number[];
  max?: number[];
}

interface Document {
  accessors: Accessor[];
  bufferViews: { byteOffset?: number; byteLength: number; byteStride?: number }[];
  buffers: { byteLength: number }[];
  meshes: { primitives: { attributes: Record<string, number>; indices?: number }[] }[];
}

/** The first primitive of a GLB, with its points and normals replaceable in place. */
export class GlbMesh {
  readonly positions: Float32Array;
  readonly indices: Uint32Array;

  private constructor(private readonly doc: Document, private readonly bin: Buffer) {
    const { attributes, indices } = this.primitive;
    if (indices === undefined) throw new Error('The GLB mesh has no indices.');
    this.positions = this.readPoints(attributes.POSITION);
    const acc = doc.accessors[indices];
    const at = this.offset(acc);
    const size = { 5121: 1, 5123: 2, 5125: 4 }[acc.componentType];
    if (!size) throw new Error(`Unsupported GLB index type ${acc.componentType}.`);
    this.indices = Uint32Array.from({ length: acc.count }, (_, i) => bin.readUIntLE(at + i * size, size));
  }

  static read(file: string): GlbMesh {
    const raw = fs.readFileSync(file);
    if (raw.length < 28 || raw.toString('latin1', 0, 4) !== 'glTF') throw new Error(`${file} is not a GLB file.`);
    const length = raw.readUInt32LE(12);
    const doc = JSON.parse(raw.toString('utf8', 20, 20 + length)) as Document;
    const at = 20 + length;
    return new GlbMesh(doc, Buffer.from(raw.subarray(at + 8, at + 8 + raw.readUInt32LE(at))));
  }

  private get primitive() {
    return this.doc.meshes[0].primitives[0];
  }

  private offset(acc: Accessor): number {
    return (this.doc.bufferViews[acc.bufferView].byteOffset ?? 0) + (acc.byteOffset ?? 0);
  }

  private each(id: number, visit: (value: number, at: number) => void): void {
    const acc = this.doc.accessors[id];
    const stride = this.doc.bufferViews[acc.bufferView].byteStride ?? 12;
    for (let i = 0; i < acc.count; i++) for (let c = 0; c < 3; c++) visit(i * 3 + c, this.offset(acc) + i * stride + c * 4);
  }

  private readPoints(id: number): Float32Array {
    const out = new Float32Array(this.doc.accessors[id].count * 3);
    this.each(id, (v, at) => (out[v] = this.bin.readFloatLE(at)));
    return out;
  }

  /** Replace points and normals, leaving skinning, UVs, materials and vertex order alone. */
  write(file: string, positions: Float32Array, normals: Float32Array): void {
    const { POSITION, NORMAL } = this.primitive.attributes;
    const acc = this.doc.accessors[POSITION];
    if (positions.length !== acc.count * 3) throw new Error(`The GLB has ${acc.count} vertices, not ${positions.length / 3}.`);
    this.each(POSITION, (v, at) => this.bin.writeFloatLE(positions[v], at));
    if (NORMAL !== undefined) this.each(NORMAL, (v, at) => this.bin.writeFloatLE(normals[v], at));
    acc.min = [Infinity, Infinity, Infinity];
    acc.max = [-Infinity, -Infinity, -Infinity];
    positions.forEach((v, i) => {
      acc.min![i % 3] = Math.min(acc.min![i % 3], v);
      acc.max![i % 3] = Math.max(acc.max![i % 3], v);
    });
    let json = Buffer.from(JSON.stringify(this.doc));
    json = Buffer.concat([json, Buffer.alloc(-json.length & 3, ' ')]);
    const head = Buffer.alloc(20), mid = Buffer.alloc(8);
    head.write('glTF', 'latin1');
    head.writeUInt32LE(2, 4);
    head.writeUInt32LE(28 + json.length + this.bin.length, 8);
    head.writeUInt32LE(json.length, 12);
    head.write('JSON', 16, 'latin1');
    mid.writeUInt32LE(this.bin.length);
    mid.write('BIN\0', 4, 'latin1');
    fs.writeFileSync(`${file}.tmp`, Buffer.concat([head, json, mid, this.bin]));
    fs.renameSync(`${file}.tmp`, file);
  }
}
