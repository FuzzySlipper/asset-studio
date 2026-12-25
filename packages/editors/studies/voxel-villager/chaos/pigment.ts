import { Part, unit, type ReliefBake } from '@asset-studio/parahuman/relief';
import { MathUtils } from 'three';
import { revised } from './cast';

type Color = [number, number, number];
function rgb(n: number): Color {
  return [n >> 16, (n >> 8) & 255, n & 255];
}
const mul = (c: Color, x: number): Color => [x * c[0], x * c[1], x * c[2]];
const mix = (a: Color, b: Color, t: number): Color => [
  a[0] + t * (b[0] - a[0]),
  a[1] + t * (b[1] - a[1]),
  a[2] + t * (b[2] - a[2]),
];
const clamp = (x: number) => Math.max(0, Math.min(1, x));
const ink = rgb(0x321f30),
  light = rgb(0xffdf9f),
  brass = rgb(0xeeb143),
  cream = rgb(0xf6dfac);
const red = rgb(0xb42f32);
const smooth = MathUtils.smoothstep;
const wave = (n: number) => Math.abs(n - Math.round(n));

// Put broad uniform details in garment coordinates. The diagonal leather
// and woven straps, braid and buttons share the underlying drape and rig.
function costume(role: number, x: number, drop: number, z: number, base: Color, faceY: number): Color {
  const a = Math.abs(x),
    front = z > 0.036;
  const y = drop;
  const tau = (y - 0.155) * 8.6;
  if (role === 2) {
    if (y > 0.326) {
      const hem = wave((faceY - y * faceY - 0.312) * 15);
      return mix(
        mul(rgb(0x874835), 0.77 + (0.34 * base[0]) / 115),
        rgb(0xd78749),
        hem < 0.1 && y > 0.702 ? 0.82 : 0,
      );
    }
    if (front && Math.abs(x - (y - 0.24) * 0.69) < 0.022) return rgb(0x5e3022);
    return mix(base, rgb(0x366574), 0.36);
  }
  if (role === 4) {
    if (y < 0.53 && front && a < 0.205) {
      if ((y > 0.21 && a < 0.117) || y > 0.34) {
        if (Math.abs(a - 0.089) < 0.01 && Math.abs(y - 0.239) < 0.008) return brass;
        if (y > 0.318 && y < 0.34 && a < 0.106) return rgb(0x713824);
        return mix(base, rgb(0x96452a), 0.34);
      }
    }
    return base;
  }
  const coat = [0x355780, 0x66283b, 0, 0x185759][role];
  const cloth = mul(rgb(coat), 0.86 + (0.23 * base[0]) / 128);
  if (y > 0.58) return base;
  if (y > 0.48 && a < 0.125 && z > 0.025 && base[2] > base[0] && base[2] > base[1]) return base;
  if (a > 0.219 && y > 0.33) {
    if (y > 0.371 && y < 0.423) return wave(54 * y) < 0.22 ? brass : role === 1 ? cream : red;
    return cloth;
  }
  if (role === 1) {
    if (!front || a > 0.18) return cloth;
    const width = 0.04 + 0.062 * Math.max(0, 1 - Math.abs(y - 0.224) * 5.6);
    if (a < width && y < 0.435) {
      if (a < 0.067 - (y - 0.128) * 0.41) return cream;
      if (Math.abs(x - 0.002) < 0.014 && wave(tau * 2) < 0.19) return brass;
      if (x < 0 && Math.abs(y - 0.312 - 0.022 * Math.sin(x * 38)) < 0.006) return light;
      return mul(rgb(0xc38642), 0.82 + (0.23 * base[0]) / 128);
    }
    if (a < width + 0.044 && y < 0.31) return mix(ink, cloth, 0.4);
    return cloth;
  }
  if (role === 0) {
    if (y > 0.328 && y < 0.366) return a < 0.037 && front ? brass : rgb(0x533127);
    if (y < 0.342) {
      const strap = Math.abs(x + 0.12 - (y - 0.12) * 1.19);
      if (strap < 0.033) return strap < 0.024 ? cream : rgb(0x916447);
    }
    if (front && Math.abs(a - 0.069) < 0.012 && wave(tau * 2.06) < 0.19 && y < 0.334) return brass;
    if (a < 0.01 && front && y < 0.47) return red;
    return cloth;
  }
  if (y > 0.312 && y < 0.358) return y > 0.326 && y < 0.335 ? brass : red;
  if (a > 0.15 && a < 0.26 && y < 0.155) return y > 0.14 ? brass : red;
  if (front && y < 0.316) {
    const edge = 0.148 - 0.38 * (y - 0.14);
    const braid = wave((y - 0.014 * Math.cos(x * 27)) * 28);
    if (a < edge) {
      if (a < 0.012) return red;
      if (braid < 0.214 || (a > edge - 0.018 && braid < 0.31)) return a > edge - 0.021 ? light : brass;
    }
  }
  return cloth;
}

// Rest-space strokes stay registered during the walk. The large temperature
// changes are independent of direct light and the moving eyelids and mouth.
export function illustrate({ rows, face }: ReliefBake, role: number, direction: number) {
  const [ex, ey, ez] = face.eyes;
  const skin = rgb(parseInt(face.skin.substring(1), 16));
  const social = direction === 1,
    line = direction === 2;
  for (const row of rows) {
    const [i, j, k, , part, r, g, b, ao] = row;
    if (part >= Part.Eye) continue;
    const nx = row[9] / 127.5 - 1,
      ny = row[10] / 127.5 - 1,
      nz = row[11] / 127.5 - 1;
    const x = i * unit - ex,
      y = ey - j * unit,
      z = k * unit;
    const a = Math.abs(x / unit),
      v = y / unit;
    const grain =
      Math.sin(0.37 * i + 0.11 * j + 0.17 * k) +
      Math.cos(0.62 * j - 0.41 * i) +
      Math.sin(0.18 * i - 0.19 * j - 0.33 * k);
    const stroke = Math.floor(grain * 1.36) * 0.25;
    const side = ny * 0.57 - nx * 0.27 + nz * 0.19 + (ao - 219) / 318;
    let c: Color = [r, g, b];
    if (part === Part.Cloth) c = costume(role, x, y / ey, z, c, ey);
    if (part === Part.Skin && v < face.seam + 15 && z > ez - 0.077) {
      const area = (u: number, w: number, rx: number, ry: number) =>
        clamp(1 - ((a - u) / rx) ** 2 - ((v - w) / ry) ** 2);
      const cheek = area(face.eyeX + 2, 7, 7, 6),
        nose = area(0, face.nose + 1, 5, 4);
      const socket = area(face.eyeX, -1, 7.5, 5.7);
      const jaw = area(3, face.seam + 3, 15, 9);
      const rim = area(face.eyeX, 4, 6.5, 2);
      const brow = area(face.eyeX, -7, 7, 3);
      const middle = area(0, 0, 3, 12);
      c = mix(skin, c, line ? 0.25 : 0.51);
      if (social) {
        const patch = side + stroke * 0.24;
        // Opaque, interlocking planes of russet, rose, violet and ochre.
        c = mix(c, rgb(0x713752), patch < -0.22 ? 0.42 : patch < 0.06 ? 0.16 : 0);
        c = mix(c, rgb(0xffbd53), patch > 0.49 ? 0.39 : 0.045);
        c = mix(c, rgb(0x6b6869), jaw * (role === 0 || role === 4 ? 0.61 : 0.21));
        c = mix(c, rgb(0x8c3452), 0.47 * socket + 0.14 * rim);
        c = mix(c, rgb(0xec4829), clamp(0.58 * cheek + 0.57 * nose + 0.1 * stroke));
        c = mix(c, light, 0.34 * brow + 0.32 * middle + 0.21 * rim);
        if (a > 5 && a < 17 && Math.abs(v - (12 - 0.55 * (a - 5) + stroke)) < 1.1)
          c = mix(c, rgb(0xff9359), 0.37);
        // Narrow wedges of reflected colour under the cheekbone and brow.
        const cut = v + 0.62 * (a - 8) + stroke;
        if (a > 8 && a < 17 && cut > 12 && cut < 16) c = mix(c, rgb(0x71516c), 0.24);
        if (a < 16 && a > 9 && v < -3 && v > -6 && stroke > 0.1) c = mix(c, rgb(0xef8842), 0.28);
        if (
          a < 13 &&
          v > face.seam - 4 &&
          v < face.seam + 3 &&
          Math.abs(a - 6 - (v - face.seam + 7) * 0.67) < 0.67
        )
          c = mix(c, ink, 0.17 + 0.23 * face.age);
        if (v < face.seam + 4 && v > 3 && a > 8 && stroke > 0.65) c = mix(c, rgb(0x732c28), 0.21);
      } else if (line) {
        c = mix(c, rgb(0xffdfaf), 0.13 + 0.18 * middle);
        c = mix(c, rgb(0xd45732), 0.28 * cheek + 0.33 * nose);
        c = mix(c, ink, 0.18 * socket);
        if (v > 5 && v < 12 && a > face.eyeX + 4 && side < 0 && wave((i - j) / 3) < 0.12)
          c = mix(c, ink, 0.23);
        if (
          a > 5 &&
          a < 11 &&
          v > face.seam - 4 &&
          v < face.seam + 1 &&
          Math.abs(a - 8 - (v - face.seam) * 0.59) < 0.6
        )
          c = mix(c, ink, 0.31);
      } else {
        c = mix(c, rgb(0x844660), 0.42 * socket + 0.24 * jaw);
        const plane = side + 0.08 * grain;
        c = mix(c, rgb(0xffb96c), smooth(plane, 0.17, 0.62) * 0.32);
        c = mix(c, rgb(0x624167), (1 - smooth(plane, -0.4, 0.049)) * 0.28);
        if (direction === revised) {
          // A diagonal change of plane follows the zygomatic arch. Keep
          // the open mid-cheek quiet between it and the mouth crease.
          const lateral = a - face.eyeX;
          const depth = v - (7.9 - 0.54 * lateral);
          const arch = clamp(1 - ((lateral - 2) / 7) ** 2);
          const hollow = arch * smooth(depth, 0, 3) * (1 - smooth(depth, 4, 10));
          const ridge = arch * clamp(1 - Math.abs(depth + 1 + 0.4 * stroke) / 2.4);
          const cool = mix(mul(skin, 0.63), rgb(0x493451), 0.32);
          c = mix(c, cool, hollow * (0.31 + 0.19 * face.age));
          c = mix(c, light, 0.14 * ridge + 0.19 * area(1, face.nose - 1, 1.6, 6));
          c = mix(c, rgb(0xae543b), 0.11 * nose);
          // Separate the temple, under-eye and jaw in local skin tones.
          c = mix(c, cool, 0.25 * area(face.eyeX + 7, -1, 4, 8));
          c = mix(c, cool, (0.15 + 0.15 * face.age) * area(face.eyeX - 1, 3, 4, 1.6));
          const fold = Math.abs(a - 5.5 - 0.55 * (v - face.nose - 3));
          if (v > face.nose + 3 && v < face.seam && fold < 1.05)
            c = mix(c, ink, (1 - fold / 1.05) * (0.12 + 0.23 * face.age));
          if (role === 0 || role === 4) c = mix(c, rgb(0x52505a), jaw * (role === 0 ? 0.34 : 0.21));
          if (role === 4 && v > 4 && v < 11 && a < 15 && stroke > 0.62) c = mix(c, rgb(0x70332a), 0.29);
        } else c = mix(c, rgb(0xdd5534), 0.26 * (cheek + nose));
        c = mix(c, light, 0.18 * middle + 0.17 * rim + 0.12 * brow);
      }
    }
    if (line) {
      c = mix(c, cream, 0.055);
      if (side < -0.23) c = mix(c, ink, 0.31);
      if (side > 0.64) c = mix(c, light, 0.15);
      if (ny < -0.65 && ao < 240) c = mix(c, ink, 0.49);
    } else if (social) {
      if (part !== Part.Skin) {
        c = mul(c, 1 + 0.13 * stroke);
        if (side < 0.065) c = mix(c, rgb(0x482445), 0.31);
        if (side > 0.47) c = mix(c, rgb(0xffb442), 0.24);
      }
    } else {
      c = mul(c, 0.94 + 0.18 * side + 0.08 * stroke);
      c = mix(c, rgb(0x39435f), 0.34 * (1 - smooth(side, -0.41, 0.25)));
      c = mix(c, rgb(0xffc67d), 0.13 * smooth(side, 0.19, 0.74));
    }
    for (let d = 0; d < 3; d++) row[d + 5] = Math.round(255 * clamp(c[d] / 255));
  }
}
