import { FINGERS, type FingerId } from '../rig/bones';

export const PALM_STATIONS = [0.045, 0.13, 0.23, 0.33, 0.44, 0.55, 0.66, 0.76, 0.84, 0.92] as const;

/** Millimetres in the extremity's own frame. Across runs thumb/hallux to
 * little digit. Rows traverse the wrist to knuckles or the ankle to forefoot. */
export interface SkinBand {
  at: number;
  along: number;
  height: number;
  tilt: number;
  min: number;
  max: number;
  dorsal: number[];
  pad: number[];
  /** Closed transverse contour about an interior point, in mm. Angle zero
   * faces the instep and positive angles run toward the lateral side. */
  outline?: { x: number; z: number; radii: number[] };
}

export interface DigitBand {
  t: number;
  x: number;
  z: number;
  radii: number[];
}

export interface DigitProfile {
  length: number;
  bands: DigitBand[];
}

export interface ExtremityRecipe {
  palmLength: number;
  knuckleSpan: number;
  palm: SkinBand[];
  fingers: Record<FingerId, DigitProfile>;
  footLength: number;
  footWidth: number;
  ankleHeight: number;
  heel: number;
  foot: SkinBand[];
  /** Locations are [across, forward, above sole], relative to the ankle projection. */
  toes: { path: [number, number, number][]; profile: DigitProfile }[];
}

/** The web topology uses five rows across the thumb socket. Evaluate edited
 * measurement charts at those anatomical stations regardless of input density. */
export function palmBandAt(rows: SkinBand[], t: number): SkinBand {
  let i = 1;
  while (i < rows.length - 1 && rows[i].at < t) i++;
  const a = rows[i - 1], b = rows[i];
  if (t <= a.at) return a;
  if (t >= b.at) return b;
  const f = (t - a.at) / (b.at - a.at), mix = (x: number, y: number) => x + (y - x) * f;
  return { at: t, min: mix(a.min, b.min), max: mix(a.max, b.max), along: mix(a.along, b.along),
    height: mix(a.height, b.height), tilt: mix(a.tilt, b.tilt),
    dorsal: a.dorsal.map((v, j) => mix(v, b.dorsal[j])), pad: a.pad.map((v, j) => mix(v, b.pad[j])) };
}

/** Incomplete charts produce collapsed webs or non-finite skinned vertices.
 * Report the affected region while the recipe still has its authoring names. */
export function validateExtremities(value: unknown): void {
  const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
  const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
  const positive = (v: unknown) => finite(v) && v > 0;
  const numbers = (v: unknown, n: number): v is number[] => Array.isArray(v) && v.length === n && v.every(finite);
  const invalid = (name: string): never => { throw new Error('Invalid measured extremities.' + name); };
  if (!object(value)) return invalid('dimensions');
  for (const key of ['palmLength', 'knuckleSpan', 'footLength', 'footWidth', 'ankleHeight']) if (!positive(value[key])) invalid(key);
  if (!finite(value.heel)) invalid('heel');
  for (const key of ['palm', 'foot']) {
    const rows = value[key];
    if (!Array.isArray(rows) || rows.length < (key === 'foot' ? 4 : 2)) return invalid(key);
    const columns = rows[0]?.pad?.length;
    if (!Number.isInteger(columns) || columns < 3) invalid(key);
    rows.forEach((row, i) => {
      if (!object(row) || !finite(row.at) || row.at < 0 || row.at > 1 || (i && row.at <= rows[i - 1].at)
        || ![row.along, row.height, row.tilt, row.min, row.max].every(finite) || Number(row.max) <= Number(row.min)
        || !numbers(row.pad, columns) || !numbers(row.dorsal, columns)) invalid(key + '[' + i + ']');
      // Crossed sheets have no interior from which to trace a closed contour.
      if (key === 'foot') {
        const pad = row.pad as number[], back = row.dorsal as number[];
        if (back.some((v, j) => v < pad[j]) || back[Math.floor(columns / 2)] <= pad[Math.floor(columns / 2)]) invalid(key + '[' + i + '].pad');
      }
      const outline = row.outline;
      if (outline !== undefined && (!object(outline) || !finite(outline.x) || !finite(outline.z)
        || !Array.isArray(outline.radii) || outline.radii.length < 4 || !outline.radii.every(positive))) invalid(key + '[' + i + '].outline');
    });
  }
  const profile = (v: unknown, name: string) => {
    if (!object(v) || !positive(v.length) || !Array.isArray(v.bands) || v.bands.length < 2) return invalid(name);
    const count = v.bands[0]?.radii?.length;
    if (!Number.isInteger(count) || count < 3) invalid(name);
    v.bands.forEach((b, i, rows) => {
      if (!object(b) || !finite(b.t) || b.t < 0 || b.t > 1 || (i && b.t <= rows[i - 1].t)
        || !finite(b.x) || !finite(b.z) || !numbers(b.radii, count) || !b.radii.every(positive)) invalid(name + '.bands[' + i + ']');
    });
  };
  if (!object(value.fingers)) return invalid('fingers');
  for (const id of FINGERS) profile(value.fingers[id], 'fingers.' + id);
  if (!Array.isArray(value.toes) || value.toes.length !== 5) return invalid('toes');
  value.toes.forEach((toe, i) => {
    if (!object(toe) || !Array.isArray(toe.path) || toe.path.length !== 4
      || !toe.path.every((p, j, path) => numbers(p, 3) && (!j || p.some((n, k) => n !== path[j - 1][k])))) return invalid('toes[' + i + '].path');
    profile(toe.profile, 'toes[' + i + '].profile');
  });
}
