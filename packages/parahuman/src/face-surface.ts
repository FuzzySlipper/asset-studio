import { gaussian, smoothstep } from './mesh/geometry';

export interface FacePlanes {
  height: number;
  halfWidth: number;
  eyeX: number;
  eyeLevel: number;
  eyeRadius: number;
  eyeTilt: number;
  noseLevel: number;
  noseHalfWidth: number;
  projection: number;
  mouthHalfWidth: number;
  lipThickness: number;
  brow: number;
  cheeks: number;
}

export const MOUTH_LEVEL = 0.755;

export function lipSection(t: number, x: number, face: FacePlanes) {
  const u = Math.abs(x) / face.mouthHalfWidth;
  const envelope = 1 - smoothstep(0.35, 1, u);
  const line = MOUTH_LEVEL - 0.008 * u * u;
  const upper = gaussian(t - line + 0.018 + 0.006 * gaussian(u - 0.24, 0.12), 0.012 * face.lipThickness);
  const lower = gaussian(t - line - 0.017, 0.014 * face.lipThickness);
  return { volume: envelope * (0.75 * upper + lower), crease: envelope * gaussian(t - line, 0.005) };
}

/** Additive relief in metres on the anterior skull. Eyes, lids and the surface
 * generator sample the same field, including when a face handle moves. */
export function facialRelief(t: number, x: number, face: FacePlanes): number {
  const side = Math.abs(x);
  const orbitalX = (side - face.eyeX) / face.halfWidth;
  const orbit = gaussian(orbitalX, 0.23) * gaussian(t - face.eyeLevel, 0.047);
  const ex = (side - face.eyeX) / face.eyeRadius;
  const ey = (face.eyeLevel - t) * face.height / face.eyeRadius - ex * (0.09 + Math.tan(face.eyeTilt));
  const aperture = Math.max(0, 1 - (ex / 1.12) ** 2);
  const lidEnds = 1 - smoothstep(0.58, 1.28, Math.abs(ex));
  const eyelids = lidEnds * face.eyeRadius * (0.23 * gaussian(ey - 0.40 * aperture, 0.20)
    + 0.13 * gaussian(ey + 0.36 * aperture, 0.17) - 0.08 * gaussian(ey - 0.75 * aperture, 0.15));
  const brow = gaussian(orbitalX, 0.30) * gaussian(t - face.eyeLevel + 0.072, 0.029);
  const cheek = gaussian(orbitalX - 0.23, 0.24) * gaussian(t - 0.56, 0.065);
  const bridge = smoothstep(0.32, face.noseLevel - 0.025, t)
    * (gaussian(Math.max(0, t - face.noseLevel + 0.018), 0.032));
  const ridge = gaussian(x, face.noseHalfWidth * 0.45) * bridge;
  const tip = gaussian(x, face.noseHalfWidth * 0.53) * gaussian(t - face.noseLevel, 0.033);
  const alae = gaussian(side - face.noseHalfWidth * 0.70, face.noseHalfWidth * 0.32)
    * gaussian(t - face.noseLevel - 0.013, 0.023);
  const nostril = gaussian(side - face.noseHalfWidth * 0.54, face.noseHalfWidth * 0.18)
    * gaussian(t - face.noseLevel - 0.031, 0.011);
  const lips = lipSection(t, x, face);
  const chin = gaussian(x / face.halfWidth, 0.42) * gaussian(t - 0.91, 0.047);
  const muzzle = gaussian(x / face.mouthHalfWidth, 0.94) * gaussian(t - MOUTH_LEVEL, 0.059);
  const relief = eyelids + face.projection * (0.64 * ridge + 0.40 * tip + 0.47 * alae - 0.29 * nostril)
    + face.height * (-0.039 * orbit + (0.016 + 0.022 * face.brow) * brow
      + (0.014 + 0.024 * face.cheeks) * cheek + 0.020 * muzzle + 0.027 * lips.volume - 0.013 * lips.crease + 0.032 * chin);
  return relief * (1 - smoothstep(0.79, 0.98, side / face.halfWidth));
}
