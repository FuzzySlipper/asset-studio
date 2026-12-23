import type { Vector3Tuple } from 'three';
import type { HumanParams } from '../params';

export const MPFB_SKIN_VERTS = 13380;

/**
 * Identifier for an anatomical base-body kernel behind `frame.basis`.
 * Built-in default is `'mpfb'`; additional kernels (e.g. `'metahuman'`, `'mhr'`,
 * or custom studio bases) plug in via `registerBodyKernel(...)`.
 */
export type BodyBasisId = 'mpfb' | 'metahuman' | 'gnm' | (string & {});

/**
 * Topology & region metadata carried on every `MorphEvaluation` so downstream
 * cloth draping, facial expressions, hair/brow sculpting, and garment weight
 * transfer never need to hardcode MPFB2 vertex counts or singleton pack loaders.
 */
export interface BodyTopology {
  readonly basisId: BodyBasisId;
  /** Shared vertex and UV layout when a family has separate fitted basis ids. */
  readonly layoutId?: BodyBasisId;
  readonly skinVerts: number;
  readonly renderVerts: number;
  readonly skinTri: Uint16Array | Uint32Array;
  readonly regions: Uint8Array;
  /** Optional brow-ridge skin vertex chains (falls back to geometric anchors when absent). */
  readonly browVerts?: {
    readonly left: readonly number[];
    readonly right: readonly number[];
  };
}

export type EditLineStage =
  | 'base'
  | 'archetype'
  | 'macro'
  | 'bust'
  | 'details'
  | 'proportions'
  | 'rigFit'
  | 'garment'
  | 'pose';

export interface TargetWeight {
  id: string;
  weight: number;
}

export interface BoundsSummary {
  min: Vector3Tuple;
  max: Vector3Tuple;
  heightM: number;
  widthM: number;
  depthM: number;
}

export interface EditLineStep {
  index: number;
  stage: EditLineStage;
  label: string;
  params: Record<string, number | string | boolean>;
  targetsApplied: TargetWeight[];
  maxDisplacementMm: number;
  bounds: BoundsSummary;
}

export interface EditLine {
  kernel: string;
  totalSteps: number;
  evaluatedSteps: number;
  steps: EditLineStep[];
}

export interface ArchetypeDelta {
  id: string;
  label: string;
  source: string;
  indices: Uint16Array;
  /** Displacements in metres (flat xyz, length = indices.length * 3). */
  deltas: Float32Array;
}

export interface EyePlacement {
  center: Vector3Tuple;
  radius: number;
}

export interface MorphEvaluation {
  /** Basis topology & region metadata for this evaluation (eliminates hardcoded vertex counts downstream). */
  topology: BodyTopology;
  /** Logical skin vertex positions (metres, Y-up, +Z front, grounded at Y=0; length = topology.skinVerts * 3). */
  skinPositions: Float32Array;
  /** Welded smooth normals on the logical skin vertices. */
  skinNormals: Float32Array;
  /** UV-split render positions (length = topology.renderVerts * 3). */
  renderPositions: Float32Array;
  /** UV-split render normals copied from welded skin normals (no UV shading seams). */
  renderNormals: Float32Array;
  heightM: number;
  eyeL: EyePlacement;
  eyeR: EyePlacement;
  landmarks: Record<string, Vector3Tuple>;
  editLine: EditLine;
}

export type RegionId =
  | 0 // torso
  | 1 // head
  | 2 // neck
  | 3 // armL
  | 4 // armR
  | 5 // handL
  | 6 // handR
  | 7 // legL
  | 8 // legR
  | 9 // footL
  | 10; // footR

export const REGION_NAMES: readonly string[] = [
  'torso',
  'head',
  'neck',
  'arm.L',
  'arm.R',
  'hand.L',
  'hand.R',
  'leg.L',
  'leg.R',
  'foot.L',
  'foot.R',
] as const;

const clamp01 = (v: number): number => Math.min(1, Math.max(0, v));

/**
 * Shared gate for every breast target: full strength on feminine builds, ramping
 * in as Bust volume rises past 25% so a raised bust still works on a masculine
 * macro shape. Zero means the breast targets must not move the chest at all.
 */
export function bustFeminineWeight(params: HumanParams): number {
  const fem = 1 - clamp01(params['body.gender']);
  const bust = clamp01(params['body.chestShape']);
  return Math.max(fem, bust > 0.25 ? clamp01((bust - 0.25) / 0.45) : 0);
}
