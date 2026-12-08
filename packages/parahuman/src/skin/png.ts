/**
 * A small PNG codec for skin textures: 8-bit, non-interlaced, grey / grey+alpha / RGB / RGBA /
 * palette on the way in, grey / RGB / RGBA on the way out. Enough to read a baked art texture and
 * write a painted one without a native dependency, in Node or a browser.
 */
import { unzlibSync, zlibSync } from 'fflate';

export interface RasterImage {
  width: number;
  height: number;
  /** 1 (grey), 3 (RGB) or 4 (RGBA) bytes per pixel, rows top to bottom. */
  channels: 1 | 3 | 4;
  data: Uint8Array;
}

const SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];

let crcTable: Uint32Array | null = null;
function crc32(bytes: Uint8Array, start: number, end: number): number {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
  }
  let c = 0xffffffff;
  for (let i = start; i < end; i++) c = crcTable[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

export function encodePng(image: RasterImage): Uint8Array {
  const { width, height, channels, data } = image;
  if (data.length !== width * height * channels) {
    throw new Error(`encodePng: ${data.length} bytes is not ${width}x${height}x${channels}`);
  }
  const stride = width * channels;
  // Filter every row with "up": cheap, and painted skin changes slowly from row to row.
  const raw = new Uint8Array((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    const o = y * (stride + 1);
    raw[o] = y === 0 ? 0 : 2;
    const row = y * stride;
    if (y === 0) raw.set(data.subarray(0, stride), o + 1);
    else for (let x = 0; x < stride; x++) raw[o + 1 + x] = (data[row + x] - data[row - stride + x]) & 0xff;
  }
  const idat = zlibSync(raw, { level: 6 });
  const out = new Uint8Array(8 + 25 + 12 + idat.length + 12);
  const dv = new DataView(out.buffer);
  out.set(SIGNATURE, 0);
  let at = 8;
  const chunk = (type: string, body: Uint8Array): void => {
    dv.setUint32(at, body.length);
    for (let i = 0; i < 4; i++) out[at + 4 + i] = type.charCodeAt(i);
    out.set(body, at + 8);
    dv.setUint32(at + 8 + body.length, crc32(out, at + 4, at + 8 + body.length));
    at += 12 + body.length;
  };
  const ihdr = new Uint8Array(13);
  const hv = new DataView(ihdr.buffer);
  hv.setUint32(0, width);
  hv.setUint32(4, height);
  ihdr[8] = 8;
  ihdr[9] = channels === 1 ? 0 : channels === 3 ? 2 : 6;
  chunk('IHDR', ihdr);
  chunk('IDAT', idat);
  chunk('IEND', new Uint8Array(0));
  return out;
}

export function decodePng(bytes: Uint8Array): RasterImage {
  for (let i = 0; i < 8; i++) if (bytes[i] !== SIGNATURE[i]) throw new Error('decodePng: not a PNG file');
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let width = 0;
  let height = 0;
  let colourType = 0;
  let palette: Uint8Array | null = null;
  const idat: Uint8Array[] = [];
  let at = 8;
  while (at + 8 <= bytes.length) {
    const len = dv.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const body = bytes.subarray(at + 8, at + 8 + len);
    if (type === 'IHDR') {
      width = dv.getUint32(at + 8);
      height = dv.getUint32(at + 12);
      colourType = body[9];
      if (body[8] !== 8) throw new Error(`decodePng: ${body[8]}-bit PNGs are not supported, save as 8-bit`);
      if (body[12] !== 0) throw new Error('decodePng: interlaced PNGs are not supported');
    } else if (type === 'PLTE') palette = body;
    else if (type === 'IDAT') idat.push(body);
    else if (type === 'IEND') break;
    at += 12 + len;
  }
  const inChannels = ({ 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 } as Record<number, number>)[colourType];
  if (!inChannels || !width || !height) throw new Error(`decodePng: unsupported colour type ${colourType}`);
  let total = 0;
  for (const part of idat) total += part.length;
  const joined = new Uint8Array(total);
  let off = 0;
  for (const part of idat) {
    joined.set(part, off);
    off += part.length;
  }
  const raw = unzlibSync(joined);
  const stride = width * inChannels;
  if (raw.length < (stride + 1) * height) throw new Error('decodePng: truncated image data');
  const px = new Uint8Array(stride * height);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const dst = y * stride;
    for (let x = 0; x < stride; x++) {
      const left = x >= inChannels ? px[dst + x - inChannels] : 0;
      const up = y > 0 ? px[dst + x - stride] : 0;
      const upLeft = y > 0 && x >= inChannels ? px[dst + x - stride - inChannels] : 0;
      let predicted = 0;
      if (filter === 1) predicted = left;
      else if (filter === 2) predicted = up;
      else if (filter === 3) predicted = (left + up) >> 1;
      else if (filter === 4) {
        const p = left + up - upLeft;
        const pa = Math.abs(p - left);
        const pb = Math.abs(p - up);
        const pc = Math.abs(p - upLeft);
        predicted = pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft;
      } else if (filter !== 0) throw new Error(`decodePng: bad row filter ${filter}`);
      px[dst + x] = (raw[src + x] + predicted) & 0xff;
    }
  }
  if (colourType === 0 || colourType === 2 || colourType === 6) {
    return { width, height, channels: inChannels as 1 | 3 | 4, data: px };
  }
  const n = width * height;
  if (colourType === 3) {
    if (!palette) throw new Error('decodePng: palette image without a palette');
    const out = new Uint8Array(n * 3);
    for (let i = 0; i < n; i++) out.set(palette.subarray(px[i] * 3, px[i] * 3 + 3), i * 3);
    return { width, height, channels: 3, data: out };
  }
  // Grey + alpha: keep the grey.
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i++) out[i] = px[i * 2];
  return { width, height, channels: 1, data: out };
}

/** Any decoded image as tightly packed RGB. */
export function toRgb(image: RasterImage): Uint8Array {
  if (image.channels === 3) return image.data;
  const n = image.width * image.height;
  const out = new Uint8Array(n * 3);
  const c = image.channels;
  for (let i = 0; i < n; i++) {
    out[i * 3] = image.data[i * c];
    out[i * 3 + 1] = image.data[i * c + (c === 1 ? 0 : 1)];
    out[i * 3 + 2] = image.data[i * c + (c === 1 ? 0 : 2)];
  }
  return out;
}
