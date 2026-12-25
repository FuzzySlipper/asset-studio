import type { ExpressionWeights, EyeLookState } from '../kernel/expressions';
import type { ReliefFace } from './bake';

export const faceSize = 64;
export const faceOrigin = [32, 17] as const;
type RGB = [number, number, number];
const rgb = (s: string): RGB => {
  const n = parseInt(s.replace('#', ''), 16);
  return [n >> 16, (n >> 8) & 255, n & 255];
};
function mix(a: RGB, b: RGB, t: number): RGB {
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
}

// A small unlit overlay in head coordinates. Alpha 255 identifies the eye
// for the lighting pass. The other strokes let the underlying skin show.
export function paintExpression(
  face: ReliefFace,
  weights: ExpressionWeights = {},
  out = new Uint8Array(faceSize * faceSize * 4),
  gaze?: EyeLookState,
  cheeks: 'blush' | 'contour' = 'blush',
) {
  out.fill(0);
  const {
    blink_L = 0,
    blink_R = 0,
    mouth_open: open = 0,
    mouth_oh: oh = 0,
    mouth_smile: smile = 0,
    mouth_frown: frown = 0,
    brow_up: up = 0,
    brow_furrow: knit = 0,
  } = weights;
  const ink: RGB = [52, 21, 33],
    light: RGB = [255, 229, 173];
  const skin = rgb(face.skin),
    iris = rgb(face.iris),
    brow = rgb(face.eyebrows);
  const line = mix(skin, ink, 0.77),
    glow = mix(skin, light, 0.72);
  const dark = mix(ink, [20, 11, 22], 0.58);
  const blush = mix(skin, [185, 45, 46], 0.62);
  const red = mix(skin, [171, 37, 54], 0.57 - 0.27 * face.age);
  const lips = mix(red, ink, 0.43);
  function dot(x: number, y: number, c: RGB, t: number, eye = false) {
    const i = 4 * ((faceOrigin[1] + Math.round(y)) * faceSize + faceOrigin[0] + Math.round(x));
    if (i < 0 || i >= out.length || t <= 0) return;
    out[i] = Math.round(c[0]);
    out[i + 1] = Math.round(c[1]);
    out[i + 2] = Math.round(c[2]);
    out[i + 3] = eye ? 255 : Math.min(254, Math.round(255 * t));
  }
  const { age, eyeX, eyeRadius } = face;
  // Same eye-local angles and limits as Parahuman's setEyeLook. Quantize
  // once per pair so the pupils always advance by the same number of cells.
  const offset = (a: number, limit: number) =>
    Math.round(eyeRadius * Math.sin((Math.max(-limit, Math.min(limit, a)) * Math.PI) / 180));
  const gazeX = offset(gaze?.yawDeg ?? 0, 26);
  const gazeY = -offset(gaze?.pitchDeg ?? 0, 16);
  for (const s of [-1, 1]) {
    const blink = s > 0 ? blink_L : blink_R;
    const eye = Math.round(eyeX);
    const w = Math.round(eyeRadius * 1.08);
    const browY = -face.browHeight - 1.75 * up;
    if (cheeks === 'contour') {
      // A broken ridge running out toward the ear. The smile compresses
      // the plane upward, meeting the lower lid during a squint.
      const lift = smile * 1.45 + blink * 0.48;
      for (let i = -2; i <= 6; i++) {
        const x = s * (eye + i);
        const ridge = 7.4 - i * 0.48 - lift + 0.07 * s;
        if (i !== 2 && i < 5) dot(x, ridge, glow, 0.23 - 0.012 * Math.abs(i));
        if (i > 0 && i !== 4) dot(x, ridge + 2, line, 0.1 + 0.11 * age + 0.07 * smile);
        if (i < 3) dot(x, ridge + 1, blush, 0.065 + 0.065 * smile);
      }
    } else {
      for (let j = -4; j <= 4; j++)
        for (let i = -5; i <= 5; i++) {
          const strength = 0.47 * Math.exp((-i * i) / 21 - (j * j) / 9);
          dot(s * (eye + 2 + i), 7 + j - smile * 0.88, blush, strength);
        }
    }
    for (let i = -w - 1; i <= w + 1; i++) {
      const t = i / (w + 1),
        x = s * (eye + i);
      const y = browY + 1.45 * t * t - 0.3 * t + knit * (0.72 - 1.5 * t) + i * -face.tilt;
      const weight = Math.abs(t) > 0.88 ? 0.48 : 0.85;
      const bx = x - s * knit * (1 - t) * 0.57;
      dot(bx, y - 1, glow, 0.25);
      dot(bx, y, brow, weight);
      if (t < 0.68 && t > -0.94 && (face.brow > 0.52 || t < 0.3))
        dot(bx, y + 1, mix(brow, ink, 0.3), 0.51 + face.brow * 0.3);
      if (t < -0.45) dot(bx, y + 2, line, 0.22 + knit * 0.17);
      if (t < -0.83) dot(bx - s, y + 3, line, 0.17 + knit * 0.34);
    }
    if (age > 0.1 || up > 0.2) {
      for (let i = -4; i <= 3; i++) {
        const y = browY - 3 + (i < -2 ? 1 : 0);
        if (i !== 2) dot(s * (eye - 2 + i), y, line, age * (0.25 + 0.2 * up) + 0.04 * up);
        if (i < 0) dot(s * (eye - 2 + i), y - 1, glow, age * 0.18);
      }
    }
    if (knit > 0.1) {
      dot(s * 2, -6, line, knit * 0.38);
      dot(s, -5, line, knit * 0.47);
      dot(s, -4, line, knit * 0.33);
    }
    // Lids advance independently. All whites, iris and catchlight share
    // the aperture, including the last narrow row before a blink closes.
    const irisEdge = mix(iris, dark, 0.59),
      irisLight = mix(iris, [154, 193, 166], 0.28);
    for (let i = -w; i <= w; i++) {
      const x = s * (eye + i),
        t = i / w;
      const arch = Math.sqrt(Math.max(0, 1 - t * t));
      const seam = 0.55 + 0.25 * t * t - 0.38 * smile - i * face.tilt + gazeY * 0.35 * (1 - blink);
      const top = Math.round(
        seam - (1 - blink) * (0.82 + arch * ((1.72 * eyeRadius) / 4 + 0.51 * up - 0.36 * knit - 0.1 * age)),
      );
      const bottom = Math.round(seam + (1 - blink) * arch * (0.8 + up * 0.55 - 0.28 * smile));
      if (arch > 0.5) dot(x, top - 1, line, 0.24);
      dot(x, top, mix(brow, dark, 0.55), Math.abs(i) === w ? 0.62 : 0.96);
      for (let y = top + 1; y <= bottom; y++) {
        const dx = i * s - gazeX;
        let c: RGB = y === top + 1 ? [169, 144, 132] : [217, 204, 188];
        if (Math.abs(dx) <= 2) {
          c = Math.abs(dx) === 2 || y === top + 1 ? irisEdge : y === bottom ? irisLight : iris;
          if (Math.abs(dx) <= 1 && y <= gazeY && y >= gazeY - 2) c = [17, 21, 27];
          else if (y === bottom && Math.abs(dx) === 2) c = iris;
          if (dx === 1 && y === Math.max(gazeY - 1, top + 1) && blink < 0.5) c = [255, 248, 226];
        }
        dot(x, y, c, 1, true);
      }
      if (arch > 0.4) dot(x, bottom + 1, line, 0.26 + 0.13 * age);
      if (i > -3 && i < 2) dot(x, bottom + 2, glow, 0.26 + 0.16 * smile);
      if (i >= 0 && i < w) dot(x, bottom + 3 - (i === w - 1 ? 1 : 0), line, 0.14 + 0.35 * age + 0.14 * smile);
    }
    const outer = s * (eye + w);
    dot(outer + s, -1, line, 0.24 + 0.35 * age + 0.18 * smile);
    dot(outer + s, 1, line, 0.15 + 0.35 * age + 0.18 * smile);
    dot(outer + 2 * s, 2, line, 0.28 * age + 0.11 * smile);
    // Break up the highlight and nostril contour along the nose.
    if (age > 0) {
      // A broken lid fold, crows' feet and the lower smile fold.
      for (let i = 0; i < 4; i++) {
        dot(outer + s * (i + 1), -2 - (i >> 1), line, (0.5 - 0.085 * i) * age);
        dot(outer + s * (i + 1), 2 + (i >> 1), line, (0.53 - 0.08 * i) * age);
        dot(outer + s * (i + 1), 3 + (i >> 1), glow, (0.3 - 0.04 * i) * age);
      }
      for (let i = -1; i <= 3; i++) {
        const row = 4.8 - 0.18 * i - 0.4 * smile;
        dot(s * (eye + i), row, line, 0.4 * age);
        dot(s * (eye + i), row + 1, glow, 0.27 * age);
      }
      for (let j = 0; j < 9; j++) {
        const x = s * (Math.round(face.halfWidth) + 1 + Math.round(Math.sqrt(j)));
        if (j !== 3 && j !== 6) dot(x, face.seam - 4 - smile + j, line, (0.38 + 0.16 * smile) * age);
        if (j < 6) dot(x + s, face.seam - 4 - smile + j, glow, 0.34 * age);
      }
    }
    const nose = face.nose + 2.35;
    dot(s * 4, nose, glow, 0.28);
    dot(s * 3, nose + 1, line, 0.38);
    dot(s * 2, nose + 1, mix(ink, dark, 0.18), 0.62);
    dot(s, nose + 2, line, 0.36);
    dot(s, nose, glow, 0.31);
    dot(s * 2, nose + 3, line, 0.16);
    for (let i = 0; i < 5; i++) {
      const x = s * (5 + Math.round(i * 0.63) + Math.round(smile));
      if (i !== 2) dot(x, nose + 2 + i, line, 0.12 + 0.27 * age + 0.12 * smile);
    }
  }
  for (const j of [-2, -1, 0, 1, 3]) dot(-1, j, glow, 0.28);
  dot(0, face.nose + 1, glow, 0.53);
  dot(-1, face.nose, glow, 0.55);
  // Fit the seam, both lip crests and the cavity to the measured mouth.
  const half = face.halfWidth + smile * 1.1 - frown * 0.36 - oh * 1.2;
  const opening = ((open * 4.35 + oh * 3.1) * face.seam) / 19;
  for (let x = -Math.round(half); x <= Math.round(half); x++) {
    const u = Math.min(1, Math.abs(x) / half);
    const curve = smile * (0.77 + 1.51 * u * u * u) - frown * (0.31 + 1.47 * u * u);
    const upper = Math.round(face.seam - curve - 0.095 * opening);
    const lower = upper + Math.round(opening * Math.max(0, 1 - u ** (2.45 - oh * 1.2)));
    const edge = Math.max(0, 1 - u * u);
    const thickness = Math.round(0.43 * (1 - 0.34 * age) * face.lipHeight * edge);
    dot(x, upper, dark, 0.72);
    // A narrow glimpse of upper teeth for the open vowels and a
    // shorter pink stroke inside the lower rim keep the opening legible.
    for (let y = upper + 1; y <= lower; y++) {
      const teeth =
        y === upper + 1 && lower - upper >= 2 && u < 0.51 && open > 0.36 && smile > 0.26 && oh < 0.45;
      const tongue = y === lower && u < 0.47 && lower - upper >= 3;
      const color: RGB = teeth
        ? u > 0.46
          ? [156, 116, 101]
          : [201, 173, 152]
        : tongue
          ? [126, 47, 54]
          : [38, 13, 23];
      dot(x, y, color, 0.99);
    }
    for (let j = 1; j <= thickness; j++) {
      dot(x, upper - j, lips, j === 1 ? 0.56 : 0.29);
      dot(x, lower + j, red, j === 1 ? 0.68 : 0.44);
    }
    if (u < 0.38 && x !== 1) dot(x, lower + Math.max(1, thickness), mix(red, light, 0.68), 0.56);
    if (u > 0.87) dot(x, upper - 1, line, 0.42);
    if (u < 0.5) dot(x, lower + thickness + 2, line, 0.25);
    if (u < 0.32) dot(x, lower + thickness + 4, glow, 0.23);
  }
  return out;
}
