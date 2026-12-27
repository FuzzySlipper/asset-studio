/**
 * Reference art that a model or a piece is drawn after. Only the lab reads it: a model has it in its own definition, whose
 * unknown fields the Engine passes over, and pieces in a file beside their kit, as the game refuses a kit with more in it.
 */
import type { Region } from './pixels.js';

export type ViewName = 'front' | 'side' | 'back' | 'top';
export const VIEW_NAMES: readonly ViewName[] = ['front', 'side', 'back', 'top'];

/** From where a proof sheet looks at what a reference shows. */
export interface StraightView {
  azimuthDeg: number;
  pitchDeg: number;
  caption: string;
}

export const STRAIGHT_VIEWS: Readonly<Record<ViewName, StraightView>> = {
  front: { azimuthDeg: 0, pitchDeg: 0, caption: 'From the south' },
  side: { azimuthDeg: 90, pitchDeg: 0, caption: 'From the east' },
  back: { azimuthDeg: 180, pitchDeg: 0, caption: 'From the north' },
  top: { azimuthDeg: 0, pitchDeg: 89, caption: 'From above' },
};

const PIECE_FRONT: StraightView = { ...STRAIGHT_VIEWS.front, caption: 'Front' };
const PIECE_VIEWS: readonly StraightView[] = [
  PIECE_FRONT,
  { azimuthDeg: 38, pitchDeg: 16, caption: 'From the right' },
  { azimuthDeg: -62, pitchDeg: 8, caption: 'Along the wall' },
  { azimuthDeg: 0, pitchDeg: 58, caption: 'From above' },
];

/** How a proof sheet shows a piece: straight at each side that has a reference, to go beside it, and then the usual views. */
export function pieceViews(references: readonly ViewName[]): { beside: StraightView[]; usual: StraightView[] } {
  const captions: Partial<Record<ViewName, string>> = { front: PIECE_FRONT.caption, top: 'Straight from above' };
  return {
    beside: references.map((name) => ({ ...STRAIGHT_VIEWS[name], caption: captions[name] ?? STRAIGHT_VIEWS[name].caption })),
    usual: references.includes('front') ? PIECE_VIEWS.slice(1) : [...PIECE_VIEWS],
  };
}

export interface ReferenceSpec {
  /** An image, from the folder of the file that the model or the kit is in. */
  image: string;
  /** The part of it that shows the thing: left, top, width and height in pixels. All of it where it is not said. */
  region?: Region;
  /** Mirrored, such as a side that is drawn from the west: here a side is seen from the east. */
  flip?: boolean;
}

export type ReferenceFit = 'bounds' | 'aspect';

export interface ReferencesSpec {
  views: Partial<Record<ViewName, ReferenceSpec>>;
  /** How strongly it shows over the slices, 0 to 1. */
  opacity?: number;
  /** Stretched to the grid it is laid over, or as wide for its height as it is. */
  fit?: ReferenceFit;
  /** Of a piece: cubes from the floor to its foot, where a texture made for it stands right. */
  height?: number;
}

export const DEFAULT_OPACITY = 0.45;
/** What the file beside `kit.json` with the references of its pieces ends on. The game reads every .json of a module. */
export const REFERENCES_EXTENSION = '.voxelrefs';
export const BLANK_REFERENCES = '{\n  "type": "voxel_references",\n  "pieces": {}\n}\n';

export function referencesFile(kitFile: string): string {
  return kitFile.replace(/\.json$/i, '') + REFERENCES_EXTENSION;
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const share = (value: unknown): number | undefined => (typeof value === 'number' && value >= 0 && value <= 1 ? value : undefined);

/** What a file says of references, without what is not as it should be. */
export function soundReferences(given: unknown): ReferencesSpec {
  if (!isObject(given)) return { views: {} };
  const views: ReferencesSpec['views'] = {};
  for (const name of VIEW_NAMES) {
    const view = isObject(given.views) ? given.views[name] : undefined;
    if (!isObject(view) || typeof view.image !== 'string' || !view.image) continue;
    const region = Array.isArray(view.region) && view.region.length === 4 && view.region.every(Number.isFinite) ? (view.region as Region) : undefined;
    views[name] = { image: view.image, ...(region ? { region } : {}), ...(view.flip === true ? { flip: true } : {}) };
  }
  const opacity = share(given.opacity);
  const height = typeof given.height === 'number' && Number.isInteger(given.height) && given.height >= 0 ? given.height : undefined;
  return { views, ...(opacity === undefined ? {} : { opacity }), ...(given.fit === 'aspect' ? { fit: 'aspect' } : {}), ...(height ? { height } : {}) };
}

/** Where a picture goes over a box, as wide for its height as it is or stretched: left, top, width and height. */
export function placeIn(box: readonly [number, number], picture: readonly [number, number], fit: ReferenceFit = 'bounds', stands = true): Region {
  if (fit === 'bounds') return [0, 0, box[0], box[1]];
  const scale = Math.min(box[0] / picture[0], box[1] / picture[1]);
  const [wide, high] = [picture[0] * scale, picture[1] * scale];
  return [(box[0] - wide) / 2, stands ? box[1] - high : (box[1] - high) / 2, wide, high];
}
