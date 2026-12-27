/** 8-bit PNGs of a picture's bytes, made without a canvas, so that a page and the CLI write the same. */

const CRC = Uint32Array.from({ length: 256 }, (_, byte) => {
  let sum = byte;
  for (let bit = 0; bit < 8; bit += 1) sum = sum & 1 ? 0xedb88320 ^ (sum >>> 1) : sum >>> 1;
  return sum;
});

function chunk(name: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(data.length + 12);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  for (let at = 0; at < 4; at += 1) out[4 + at] = name.charCodeAt(at);
  out.set(data, 8);
  let sum = 0xffffffff;
  for (let at = 4; at < data.length + 8; at += 1) sum = CRC[(sum ^ out[at]) & 0xff] ^ (sum >>> 8);
  view.setUint32(data.length + 8, (sum ^ 0xffffffff) >>> 0);
  return out;
}

export function joined(parts: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

export const encodeRgbPng = (width: number, height: number, rgb: Uint8Array): Promise<Uint8Array> => encode(width, height, rgb, 3);
export const encodeRgbaPng = (width: number, height: number, rgba: ArrayLike<number>): Promise<Uint8Array> => encode(width, height, Uint8Array.from(rgba), 4);

async function encode(width: number, height: number, bytes: Uint8Array, parts: 3 | 4): Promise<Uint8Array> {
  const lines = new Uint8Array(height * (1 + width * parts));
  for (let row = 0; row < height; row += 1) lines.set(bytes.subarray(row * width * parts, (row + 1) * width * parts), row * (1 + width * parts) + 1);
  const packed = new Response(new Blob([lines]).stream().pipeThrough(new CompressionStream('deflate')));
  const header = new Uint8Array(13);
  const view = new DataView(header.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  header.set([8, parts === 3 ? 2 : 6, 0, 0, 0], 8);
  return joined([
    Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a),
    chunk('IHDR', header),
    chunk('IDAT', new Uint8Array(await packed.arrayBuffer())),
    chunk('IEND', new Uint8Array(0)),
  ]);
}
