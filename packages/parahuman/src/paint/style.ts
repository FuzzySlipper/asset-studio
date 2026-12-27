/**
 * A style is a painter's hand: brush sizes, how much each layer covers, how colour is broken.
 * Settings are the dials a person turns on one character. Settings scale a style, so a style can
 * be swapped without losing the character.
 */
import { readGarmentPaint, type GarmentPaint } from './stencil';
import type { PaintKind } from './types';

/** Brush length and width in millimetres for the block-in, the forms and the accents. */
export type BrushSet = readonly [readonly [number, number], readonly [number, number], readonly [number, number]];

export interface PaintStyle {
  id: string;
  label: string;
  hint: string;
  brushes: Record<PaintKind, BrushSet>;
  /** How many strokes deep each layer lies, and how opaque each is. */
  cover: readonly [number, number, number];
  opacity: readonly [number, number, number];
  /** Value is pulled to flat steps in the early layers, and wanders from stroke to stroke. */
  steps: readonly [number, number, number];
  flicker: readonly [number, number, number];
  /** How far a stroke may stray from the direction of the form, in radians. */
  stray: readonly [number, number, number];
  contrast: number;
  /** Lab offsets (green to red, blue to yellow) of deep shadow and full light. */
  shadow: readonly [number, number];
  light: readonly [number, number];
  /** Strength of the broken colour, and how strongly bristles part. */
  breaks: number;
  dry: number;
  thick: number;
}

const OIL: PaintStyle = {
  id: 'oil',
  label: 'Oil portrait',
  hint: 'Layered strokes that follow the folds, with broken colour in the half-tones',
  brushes: {
    skin: [[22, 8.5], [11, 4], [7, 1.2]],
    cloth: [[115, 28], [60, 13], [36, 3.6]],
    leather: [[50, 19], [26, 9], [20, 2.2]],
    metal: [[60, 14], [34, 7], [24, 1.8]],
  },
  cover: [4.5, 2.2, 3],
  opacity: [0.95, 0.78, 0.7],
  steps: [0.3, 0.12, 0],
  flicker: [0.03, 0.035, 0.02],
  stray: [0.3, 0.22, 0.1],
  contrast: 1,
  shadow: [0.012, 0.006],
  light: [-0.002, 0.006],
  breaks: 1,
  dry: 0.45,
  thick: 1,
};

export const PAINT_STYLES: readonly PaintStyle[] = [
  OIL,
  {
    ...OIL,
    id: 'gouache',
    label: 'Bold gouache',
    hint: 'Few, wide, flat strokes and clear steps between light and dark',
    brushes: {
      skin: [[30, 13], [17, 7], [9, 1.8]],
      cloth: [[150, 42], [84, 22], [46, 6]],
      leather: [[72, 28], [40, 15], [26, 3.6]],
      metal: [[90, 22], [50, 12], [30, 3]],
    },
    cover: [4, 1.6, 2],
    opacity: [1, 0.92, 0.85],
    steps: [0.8, 0.6, 0.2],
    flicker: [0.02, 0.025, 0.015],
    contrast: 1.12,
    shadow: [0.004, -0.026],
    light: [0.004, 0.022],
    breaks: 0.7,
    dry: 0.25,
    thick: 0.6,
  },
  {
    ...OIL,
    id: 'sketch',
    label: 'Dry brush',
    hint: 'Thin scratchy strokes, worn and earthy',
    brushes: {
      skin: [[24, 6], [14, 2.8], [9, 1]],
      cloth: [[95, 20], [56, 9], [34, 2.6]],
      leather: [[60, 14], [34, 6], [24, 1.8]],
      metal: [[70, 11], [40, 5], [26, 1.5]],
    },
    cover: [4.5, 2.8, 4],
    opacity: [0.9, 0.68, 0.62],
    steps: [0.25, 0.1, 0],
    flicker: [0.045, 0.05, 0.03],
    stray: [0.42, 0.34, 0.2],
    contrast: 1.08,
    shadow: [0.016, 0.02],
    light: [-0.004, 0.01],
    breaks: 0.85,
    dry: 0.85,
    thick: 1.4,
  },
  {
    ...OIL,
    id: 'soft',
    label: 'Soft storybook',
    hint: 'Gentle blended strokes with clean colour',
    brushes: {
      skin: [[20, 10], [12, 6], [8, 1.6]],
      cloth: [[80, 38], [46, 20], [28, 5]],
      leather: [[50, 24], [28, 12], [20, 3]],
      metal: [[60, 18], [36, 10], [24, 2.6]],
    },
    cover: [5, 3, 1.8],
    opacity: [0.7, 0.45, 0.5],
    steps: [0.1, 0, 0],
    flicker: [0.018, 0.018, 0.01],
    stray: [0.22, 0.16, 0.08],
    contrast: 0.86,
    shadow: [0.014, -0.012],
    light: [0.004, 0.012],
    breaks: 0.55,
    dry: 0.12,
    thick: 0.35,
  },
];

export function paintStyle(id: string | undefined): PaintStyle {
  return PAINT_STYLES.find((s) => s.id === id) ?? OIL;
}

export interface PaintDial {
  id: string;
  group: 'Brush' | 'Skin' | 'Face' | 'Cloth';
  label: string;
  hint: string;
  min: number;
  max: number;
  value: number;
}

const dial = <I extends string>(id: I, group: PaintDial['group'], label: string, value: number, hint: string, min = 0, max = 2): PaintDial & { id: I } => ({ id, group, label, hint, min, max, value });

/** Every dial, in the order a panel shows them. */
export const PAINT_DIALS = [
  dial('size', 'Brush', 'Brush size', 1, 'Bigger brushes read bolder from a distance', 0.5, 2.5),
  dial('contrast', 'Brush', 'Contrast', 1, 'How far shadows fall and lights climb'),
  dial('form', 'Brush', 'Painted light', 1, 'How much light and shadow is painted in. Lower it for scenes with strong lighting'),
  dial('breaks', 'Brush', 'Broken colour', 1, 'How much other colours are mixed into each area'),
  dial('warmth', 'Brush', 'Warmth', 0, 'Cooler to the left, warmer to the right', -1, 1),
  dial('ridge', 'Brush', 'Paint relief', 1, 'How much the strokes catch the light'),
  dial('flush', 'Skin', 'Flush', 1, 'Red in the cheeks, nose, ears, knuckles, elbows and knees'),
  dial('sallow', 'Skin', 'Forehead gold', 1, 'Yellow in the forehead and over bone'),
  dial('veins', 'Skin', 'Cool shadows', 1, 'Blue and violet in the eye sockets, jaw and thin skin'),
  dial('freckles', 'Skin', 'Freckles', 0, 'Small spots over the cheeks, nose and shoulders'),
  dial('age', 'Face', 'Age lines', 0.6, 'Creases at the brow, eyes, nose and mouth'),
  dial('eyes', 'Face', 'Eye definition', 1, 'Lid lines, lashes and the crease above the eye'),
  dial('brows', 'Face', 'Painted brows', 1, 'Brows drawn hair by hair. Zero keeps the modelled brows'),
  dial('lips', 'Face', 'Lip colour', 1, 'Depth of the lips and the line between them'),
  dial('stubble', 'Face', 'Beard shadow', 0, 'Cool jaw and short stubble'),
  dial('hair', 'Face', 'Painted hair', 1, 'How boldly strokes show in grown hair. Zero keeps single strands'),
  dial('crop', 'Face', 'Cropped hair', 0, 'Short hair painted on the scalp, also under modelled hair', 0, 1),
  dial('folds', 'Cloth', 'Fold accents', 1, 'Light on the ridges and dark in the valleys'),
  dial('seams', 'Cloth', 'Seams', 1, 'Stitch lines where panels join'),
  dial('hems', 'Cloth', 'Hem line', 1, 'A drawn border along every free edge'),
  dial('edges', 'Cloth', 'Picture edges', 1, 'How firmly strokes stop where the garment texture changes colour. Zero lets them smear across'),
  dial('wear', 'Cloth', 'Wear', 0.6, 'Faded elbows, knees, shoulders and edges'),
  dial('dirt', 'Cloth', 'Dirt', 0.3, 'Mud and dust climbing from the ground'),
] as const satisfies readonly PaintDial[];

export type PaintDialId = (typeof PAINT_DIALS)[number]['id'];

/** What is saved with a character. Dials left out keep their usual value. */
export interface PaintSettings {
  schema: 'parahuman-paint/1';
  style: string;
  seed: number;
  dials: Partial<Record<PaintDialId, number>>;
  /** Patterns and trims by what a garment is worn as: `top`, `bottom`, `coat`, `waistcoat` and so on. */
  garments?: Record<string, GarmentPaint>;
}

export function defaultPaint(style = 'oil'): PaintSettings {
  return { schema: 'parahuman-paint/1', style, seed: 1, dials: {} };
}

/** Accept saved settings from anywhere: unknown styles fall back, dials are held to their range. */
export function readPaintSettings(value: unknown): PaintSettings | null {
  if (!value || typeof value !== 'object') return null;
  const v = value as Partial<PaintSettings>;
  if (v.schema !== 'parahuman-paint/1') return null;
  const dials: PaintSettings['dials'] = {};
  for (const d of PAINT_DIALS) {
    const n = v.dials?.[d.id];
    if (typeof n === 'number' && Number.isFinite(n)) dials[d.id] = Math.min(d.max, Math.max(d.min, n));
  }
  const garments: NonNullable<PaintSettings['garments']> = {};
  if (v.garments && typeof v.garments === 'object') {
    for (const [slot, saved] of Object.entries(v.garments)) {
      const g = /^[a-z_]{1,24}$/.test(slot) && readGarmentPaint(saved);
      if (g) garments[slot] = g;
    }
  }
  return {
    schema: 'parahuman-paint/1',
    style: paintStyle(v.style).id,
    seed: typeof v.seed === 'number' && Number.isFinite(v.seed) ? Math.trunc(v.seed) : 1,
    dials,
    ...(Object.keys(garments).length ? { garments } : {}),
  };
}

/** Every dial with its value for this figure. A few start from the figure itself until they are set. */
export function resolveDials(settings: PaintSettings, figure: { masculine: number; haired: boolean }): Record<PaintDialId, number> {
  const { masculine, haired } = figure;
  const out = {} as Record<PaintDialId, number>;
  for (const d of PAINT_DIALS) out[d.id] = settings.dials[d.id] ?? d.value;
  if (settings.dials.stubble === undefined) out.stubble = masculine > 0.6 ? 0.8 : 0;
  if (settings.dials.lips === undefined) out.lips = 1 - 0.4 * masculine;
  if (settings.dials.age === undefined) out.age = 0.25 + 0.5 * masculine;
  if (settings.dials.crop === undefined) out.crop = haired ? 0.9 : 0;
  return out;
}
