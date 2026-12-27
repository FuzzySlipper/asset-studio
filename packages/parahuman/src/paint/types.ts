/**
 * What the painter works on. Nothing here names a body: a figure is a list of surfaces with
 * their own texture layouts, plus a frame of landmarks every body can supply.
 */
export type Vec3 = [number, number, number];

/** How a surface takes paint. */
export type PaintKind = 'skin' | 'cloth' | 'leather' | 'metal';

export interface PaintImage {
  width: number;
  height: number;
  /** RGBA bytes, row 0 at v = 0. */
  data: Uint8Array | Uint8ClampedArray;
}

export interface PaintSurface {
  id: string;
  kind: PaintKind;
  /** What the garment is worn as (`top`, `coat`, `bottom`), for settings that belong to one piece of clothing. */
  slot?: string;
  /** For a piece laid on a garment, such as a lapel: 1 for vertices on its outer edge, or 2 where that edge is the
   * front of the garment. */
  rim?: Uint8Array;
  /** Points where two edges are buttoned to each other, out of sight. */
  shut?: Float32Array;
  /** Cloth of its own that does not take the garment's print, such as a velvet collar. */
  faced?: boolean;
  /** A shoe or a hat: formed round and open to the sky, and laid out in charts that meet where nothing is sewn. */
  formed?: boolean;
  /** Rest-pose positions in metres, Y up, facing +Z. */
  positions: Float32Array;
  uv: Float32Array;
  index: Uint32Array;
  /** sRGB 0..1. The colour the paint is mixed from. */
  color: Vec3;
  /** Art already on this surface. Each stroke picks its colour up from here in place of `color`. */
  art?: PaintImage | null;
}

/** Landmarks the rules hang on. Any body that can fill this in can be painted. */
export interface PaintFrame {
  eyeL: Vec3;
  eyeR: Vec3;
  eyeRadius: number;
  noseTipY: number;
  mouthY: number;
  upperLipY: number;
  lowerLipY: number;
  chinY: number;
  crownY: number;
  /** Joint chains, body outwards: arms, legs and the spine. */
  limbs: { id: 'arm' | 'leg' | 'spine'; joints: Vec3[] }[];
  groundY: number;
  heightM: number;
  /** 0 feminine to 1 masculine: only picks sensible starting values. */
  masculine: number;
  hair: Vec3;
  /** The figure wears modelled hair, so the scalp under it is painted to match. */
  haired: boolean;
  /** The lower rim of the hair that grows on this head, as points in order all the way round. */
  hairline?: Vec3[];
}

export interface PaintScene {
  surfaces: PaintSurface[];
  frame: PaintFrame;
}

export interface PaintedSurface {
  id: string;
  size: number;
  /** Opaque RGBA bytes, row 0 at v = 0. */
  rgba: Uint8Array;
  /** How thick the paint lies, one byte per texel. 128 is flat canvas. */
  height: Uint8Array;
  strokes: number;
}

export interface PaintReport {
  style: string;
  strokes: number;
  texels: number;
  ms: number;
}

export interface PaintedFigure {
  surfaces: PaintedSurface[];
  report: PaintReport;
}
