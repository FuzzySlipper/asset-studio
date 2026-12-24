import { hemHeight } from './tailored';
import { DataTexture, Vector3, RGBAFormat, UnsignedByteType, MathUtils } from 'three';
import { Part, unit } from './voxelize';

// Draw on an eye-relative grid once, while the character is in the portrait
// pose. Short marks follow feature boundaries. Leave most skin to the light.
const strokes = [
  // x, y from the midpoint between the eyes, positive down
  [-9, -9, '        ++'],
  [-9, -8, ' .    ++ +    .'],
  [-12, -6, '  .:bb:.        .:bb:.'],
  [-12, -5, ' .bbbbb:      :bbbbbb'],
  [-12, -4, '   +: .:      :. +'],
  [-10, -3, '  ..  :      : ..'],
  [-6, -2, '   :     .'],
  [-4, -1, '  .+    :'],
  [-4, 0, '  .+   .:'],
  [-4, 1, '  .+   .:'],
  [-14, 2, '    ::    .  +  .:    .::'],
  [-14, 3, ' .::...   .  +   :   ...::'],
  [-14, 4, '   ++  +     +   .    ++  .'],
  [-15, 5, '   + ++  .    ++   .  ++*+'],
  [-16, 6, '   ++ ++       +     o+++o'],
  [-16, 7, '  ooofovo   .      . ovovovo'],
  [-16, 8, '   ovo ovo  . +++  .  ovfovo'],
  [-16, 9, '   foovoo  . ++*++ .    ovvo'],
  [-16, 10, '    o o   .:   +    :   oo'],
  [-9, 11, '   .:  .    . :.'],
  [-9, 12, '   .dd:  :: :dd.'],
  [-9, 13, ' .   .::bb::.   .'],
  [-10, 14, ' :     ...       .:'],
  [-11, 15, ' .  .+    .     + .'],
  [-11, 16, '  d.    rr rr     b'],
  [-11, 17, '  .bbrrr.rrr.rrrbb.'],
  [-11, 18, '    :bdddbbbbbdb:'],
  [-11, 19, '      vrrrrrrrv'],
  [-11, 20, '        ++*+ '],
  [-11, 21, '         vvv  '],
  [-11, 22, '       .:::.. '],
  [-11, 23, '        ... '],
  [-4, 25, '   +++'],
  [-4, 26, '  ++ +'],
] as const;

export const swatches: Record<string, [number, number, boolean]> = {
  // color, paint coverage, accent layer
  '.': [0x783948, 0.19, false],
  ':': [0x73323b, 0.36, false],
  b: [0x492031, 0.58, false],
  d: [0x401824, 0.76, false],
  r: [0xb8453d, 0.45, true],
  v: [0xc7483d, 0.3, true],
  o: [0xf28048, 0.25, true],
  f: [0x89332b, 0.38, true],
  '+': [0xffce93, 0.36, true],
  '*': [0xffe7b3, 0.51, true],
};
export const pattern = new Map<number, string>();
for (const [x, y, line] of strokes) {
  for (let i = 0; i < line.length; i++) if (line[i] !== ' ') pattern.set(y * 64 + x + i, line[i]);
}

function faceGrid(landmarks: number[][]) {
  const [l, r] = landmarks.map((v) => new Vector3().fromArray(v).multiplyScalar(1 / unit));
  const center = l.clone().lerp(r, 0.5);
  const right = l.clone().sub(r);
  const scale = 18 / right.length();
  right.normalize();
  const front = new Vector3(-right.z, 0, right.x).normalize();
  const down = new Vector3().crossVectors(right, front);
  return { right, down, front, center, scale };
}

// Each cell has two alternative unlit colors. The shader applies exactly
// the same light, shadow map and material mix after selecting the paint.
export function paintedColors(rows: number[][], landmarks: number[][], short: boolean) {
  const height = Math.ceil(rows.length / 256);
  const pixels = new Uint8Array(512 * height * 4);
  const face = faceGrid(landmarks);
  const pos = new Vector3(),
    shade = new Vector3(),
    detail = new Vector3(),
    color = new Vector3();
  function stroke(hex: number, a: number, accent = false) {
    color.set(hex >> 16, (hex >> 8) & 255, hex & 255).multiplyScalar(1 / 255);
    if (!accent) shade.lerp(color, a);
    detail.lerp(color, a);
  }
  // Store covered surface samples by material so strokes trace the actual
  // sleeve and collar, including around the back. Index at the finest pitch.
  const cloth = new Set<number>();
  const key = (x: number, y: number, z: number) => (Math.floor(x) * 1024 + Math.floor(y)) * 1024 + Math.floor(z);
  const hem = new Float32Array(64).fill(1);
  const section = (x: number, z: number) => Math.floor((Math.atan2(x, z) / Math.PI + 1) * 32) % 64;
  for (const [x, y, z, s, part] of rows) {
    if (part === Part.Cloth) {
      if (y * unit > 1.08) {
        for (let a = -s / 2; a < s / 2; a++)
          for (let b = -s / 2; b < s / 2; b++)
            for (let c = -s / 2; c < s / 2; c++) cloth.add(key(x + a, y + b, z + c));
      }
      const j = section(x, z);
      hem[j] = Math.min(hem[j], y * unit);
    }
  }
  rows.forEach(([x, y, z, s, part, r, g, b, nx, ny, nz, ao], index) => {
    const h = y * unit;
    const segment = section(x, z);
    shade.set(r, g, b);
    detail.copy(shade);
    if (part === Part.Skin && h > 1.08 && h < 1.36) {
      const sleeve = Math.abs(x * unit) > 0.17;
      const sign = sleeve ? 1 : -1;
      const contact = [1, 2, 3, 4].some((d) => cloth.has(key(x + nx * d, y + s * sign + ny * d, z + nz * d)));
      if (contact) stroke(0x74323b, sleeve ? 0.48 : 0.29);
    }
    if (part === Part.Skin && h > 1.32) {
      pos.set(x, y, z).sub(face.center);
      const u = Math.round(pos.dot(face.right) * face.scale),
        v = Math.round(pos.dot(face.down) * face.scale);
      const depth = pos.dot(face.front);
      if (Math.abs(u) <= 20 && v >= -15 && v <= 30 && depth > -6 && s === 1) {
        const mark = pattern.get(v * 64 + u);
        if (mark) stroke(...swatches[mark]);
        if (ao < 0.69 && v < 0) stroke(0x4d2633, 0.27);
        if (Math.abs(u) > 13 && v > 10 && v < 24 && ny < -0.27) stroke(0x9c4242, 0.21, true);
      }
      if (v >= 26 && v < 39 && ny < -0.43) stroke(0x572939, 0.25);
      if (v > 30 && v < 43 && ao < 0.65) stroke(0x5b2938, 0.15);
    } else if (part === Part.Hair) {
      if (ny < -0.34 || (ao < 0.63 && r < 0.4)) stroke(0x27152a, 0.4);
      else if (ny < -0.13 && r < 0.34) stroke(0x36172c, 0.23);
      if (r > 0.58 && ny > 0.1) stroke(0xf59444, 0.53, true);
      else if (r > 0.46 && ny > 0.22) stroke(0xde6530, 0.4, true);
      else if (r < 0.28) stroke(0x39172d, 0.34, true);
    } else if (part === Part.Cloth) {
      const blue = b > r && g > r;
      if (blue) {
        if (ny < -0.16 && h > 1.06) stroke(0x102032, 0.46);
        if (ao < 0.76) stroke(0x0f1b32, 0.27);
        if (ny > 0.17 && g > 0.27) stroke(0x6aa699, 0.31, true);
        if (g < 0.21) stroke(0x211b3b, 0.24, true);
        // Narrow bands of glints broken around the darker cloth folds.
        if (h > 1.18 && nz > 0.3 && g > 0.28 && ny > 0.12) stroke(0x83b9ab, 0.34, true);
        if (h > 1.1 && h < 1.17 && nz > 0.2 && ny < -0.16) stroke(0x111c33, 0.38);
        if (short) {
          const fromEdge = h - hemHeight(x * unit, z * unit);
          if (fromEdge >= 0 && fromEdge < 0.013) stroke(0x101626, 0.68);
          if (fromEdge >= 0.013 && fromEdge < 0.022) stroke(0xd89443, 0.66, true);
        }
      } else if (h > 1.08) {
        // Narrow linen folds and the brass eyelets in the lacing.
        if (Math.abs(x) < 12 && z > 0 && h < 1.175) {
          if (g < 0.36) stroke(0x502135, 0.42);
          else stroke(0xffcf6d, 0.68, true);
        } else if (ny < -0.1 || ao < 0.69) stroke(0x693442, 0.36);
        else if (g > 0.77 && ny > 0.12) stroke(0xffeca8, 0.27, true);
      } else {
        const dy = Math.round((h - hem[segment]) / 0.015);
        if (short && h > 0.942) stroke(0x4a2430, 0.4);
        if (dy === 0 || dy === 3) stroke(0x58202a, 0.55);
        if (dy === 1 || dy === 2) {
          stroke(0x993629, 0.7, true);
          if ((segment + dy) % 3 === 0) stroke(0xf6bd59, 0.86, true);
        }
        if (g < 0.29) stroke(0x7c2d36, 0.34, true);
        else if (g > 0.53) stroke(0xffb344, 0.31, true);
      }
    } else if (part === Part.Leather) {
      if (ny < -0.22 || ao < 0.64) stroke(0x271525, 0.41);
      if (ny > 0.32 && r > 0.27) stroke(0xe29653, 0.4, true);
    }
    for (const [k, c] of [shade, detail].entries()) {
      const i = 8 * index + 4 * k;
      pixels[i] = Math.round(c.x * 255);
      pixels[i + 1] = Math.round(c.y * 255);
      pixels[i + 2] = Math.round(c.z * 255);
      pixels[i + 3] = 255;
    }
  });
  const texture = new DataTexture(pixels, 512, height, RGBAFormat, UnsignedByteType);
  texture.needsUpdate = true;
  return texture;
}
