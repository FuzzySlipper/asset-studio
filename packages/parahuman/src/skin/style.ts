/**
 * A skin style: everything about a painted skin that is a matter of taste. The anatomy fields say
 * where things are; a style says how they are drawn. Changing how a character class looks means
 * changing a style file, not repainting bodies.
 */
import type { HumanParams } from '../params';
import defaultStyleJson from './default-style.json';
import type { FieldName, FieldScales } from './fields';

/** Fields that add up to the shade value, and the sign each is allowed: light and open sky brighten, cavities darken. */
export const SHADE_FEATURES: ReadonlyArray<readonly [FieldName, 1 | -1]> = [
  ['ao', 1],
  ['light', 1],
  ['form', -1],
  ['crease', -1],
  ['groove', -1],
  ['cut', -1],
  ['belly', 1],
  ['mlight', 1],
  ['mao', 1],
];
/** Shade features that are scaled by how defined this body's muscles are. */
export const MUSCLE_FEATURES: ReadonlySet<FieldName> = new Set<FieldName>(['groove', 'cut', 'belly', 'mlight', 'mao']);

export type Rgb = [number, number, number];

export interface SkinStyle {
  name: string;
  /** The body the tone curve and field scales were measured on. */
  reference: { preset: string; params: Record<string, number | string>; definition: number };
  /** `shade = sum(sign * weight * field)`, muscle features scaled by this body's definition. */
  weights: Record<string, number>;
  fieldScales: FieldScales;
  /** Shade value at each quantile of the reference body; maps shade onto the ramp. */
  shadeEdges: number[];
  /** sRGB colour at each quantile, dark to light. */
  ramp: Rgb[];
  muscleGain: number;
  /** The most the muscle features may be scaled on a very defined body. Above about 1.4 the shading turns blotchy. */
  muscleMax: number;
  /** Slow value drift over the body, as a share of the shade range. */
  mottle: number;
  blushRgb: Rgb;
  blushStrength: number;
  briefsRgb: Rgb;
  /** Strength of a line set, and how far (texels at 2048) a seed may slide it. */
  lineGain: number;
  lineWarpPx: number;
}

export const DEFAULT_SKIN_STYLE = defaultStyleJson as unknown as SkinStyle;

/** Rule: how strongly muscle is drawn. Muscle shows it, fat hides it. */
export function muscleDefinition(params: Partial<HumanParams>): number {
  const p = params as Record<string, unknown>;
  const num = (id: string, fallback: number): number => (typeof p[id] === 'number' ? (p[id] as number) : fallback);
  const muscle = num('body.muscle', 0.5) + 0.6 * num('body.heroicMuscle', 0);
  const fat = num('body.fat', 0.5);
  return Math.min(1.3, Math.max(0, (muscle - 0.25) * 1.6)) * (1 - 0.75 * fat);
}

/** The same drawing in a different skin tone: a gamma on the ramp and a per-channel tint. */
export function retoneStyle(style: SkinStyle, gamma: number, tint: Rgb): SkinStyle {
  const ramp = style.ramp.map(
    (c) => c.map((v, i) => Math.min(255, Math.max(0, 255 * (v / 255) ** gamma * tint[i]))) as Rgb,
  );
  return { ...style, ramp };
}

/** Problems that would make a style unusable, as readable sentences. Empty when the style is fine. */
export function validateSkinStyle(style: SkinStyle): string[] {
  const issues: string[] = [];
  if (!Array.isArray(style.ramp) || style.ramp.length < 2) issues.push('ramp needs at least two colours');
  if (!Array.isArray(style.shadeEdges) || style.shadeEdges.length < 2) issues.push('shadeEdges needs at least two values');
  else {
    for (let i = 1; i < style.shadeEdges.length; i++) {
      if (style.shadeEdges[i] < style.shadeEdges[i - 1]) {
        issues.push(`shadeEdges must not decrease (index ${i})`);
        break;
      }
    }
  }
  for (const [name] of SHADE_FEATURES) {
    if (typeof style.weights?.[name] !== 'number') issues.push(`weights.${name} is missing`);
    else if (style.weights[name] < 0) issues.push(`weights.${name} must not be negative (the sign is fixed by the rules)`);
  }
  for (const name of ['crease', 'form', 'groove', 'belly', 'cut', 'mlight', 'mao'] as const) {
    if (!(style.fieldScales?.[name] > 0)) issues.push(`fieldScales.${name} must be positive`);
  }
  if (!(style.reference?.definition > 0)) issues.push('reference.definition must be positive');
  return issues;
}
