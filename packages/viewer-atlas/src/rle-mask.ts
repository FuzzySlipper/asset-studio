/**
 * Decodes flat JSON RLE pairs `[value, count, value, count, ...]` into an `Int16Array`
 * (e.g. Dagger `POLITIC.PAK` region masks).
 */
export function decodeRleInt16(rle: readonly number[], expectedLength: number): Int16Array {
  const out = new Int16Array(expectedLength);
  let pos = 0;
  for (let i = 0; i + 1 < rle.length && pos < expectedLength; i += 2) {
    const val = rle[i];
    const end = Math.min(expectedLength, pos + Math.max(0, rle[i + 1]));
    out.fill(val, pos, end);
    pos = end;
  }
  return out;
}

/**
 * Decodes flat JSON RLE pairs `[value, count, value, count, ...]` into a `Uint8Array`
 * (e.g. Dagger `CLIMATE.PAK` or Wandering categorical masks).
 */
export function decodeRleUint8(rle: readonly number[], expectedLength: number): Uint8Array {
  const out = new Uint8Array(expectedLength);
  let pos = 0;
  for (let i = 0; i + 1 < rle.length && pos < expectedLength; i += 2) {
    const val = rle[i] & 0xff;
    const end = Math.min(expectedLength, pos + Math.max(0, rle[i + 1]));
    out.fill(val, pos, end);
    pos = end;
  }
  return out;
}

/** Packs RGBA (0..255) into little-endian ABGR `uint32` for direct `Uint32Array(ImageData.data.buffer)` writes. */
export function packRgba32(r: number, g: number, b: number, a = 255): number {
  return (((a & 0xff) << 24) | ((b & 0xff) << 16) | ((g & 0xff) << 8) | (r & 0xff)) >>> 0;
}

/**
 * Fast `Uint32Array` compositor for categorical masks (`Int16Array` / `Uint8Array`) with
 * crisp 1-pixel 4-neighbor border detection.
 */
export function compositeCategoricalMask(
  mask: Int16Array | Uint8Array,
  width: number,
  height: number,
  colorForValue: (val: number) => number,
  borderColorForValue?: (val: number) => number,
): Uint32Array {
  const pixels = new Uint32Array(width * height);
  for (let y = 0; y < height; y++) {
    const rowOff = y * width;
    for (let x = 0; x < width; x++) {
      const idx = rowOff + x;
      const v = mask[idx];
      if (borderColorForValue) {
        const isEdge =
          (x > 0 && mask[idx - 1] !== v) ||
          (x + 1 < width && mask[idx + 1] !== v) ||
          (y > 0 && mask[idx - width] !== v) ||
          (y + 1 < height && mask[idx + width] !== v);
        if (isEdge) {
          const bc = borderColorForValue(v);
          if (bc !== 0) {
            pixels[idx] = bc;
            continue;
          }
        }
      }
      pixels[idx] = colorForValue(v);
    }
  }
  return pixels;
}
