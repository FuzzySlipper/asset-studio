import type { Vector3 } from 'three';
import type { BustPlan } from './bust';
import type { DigitPath } from './digits';
import type { FacePlanes } from './face-surface';
import type { HumanParams, LandmarkId } from './params';
import type { ExtremityRecipe } from './recipes/extremities';
import type { BoneId, FingerId, Side } from './rig/bones';

export interface TorsoRing {
  outline?: (angle: number) => { x: number; y?: number; z: number };
  y: number;
  halfWidth: number;
  frontDepth: number;
  backDepth: number;
  centerZ: number;
  exponent: number;
  pec: number;
  glute: number;
  belly: number;
  lat: number;
  trap: number;
}

export interface ArmStation {
  t: number;
  radius: number;
  outer: number;
}

export interface ArmSpec {
  side: Side;
  shoulder: Vector3;
  elbow: Vector3;
  wrist: Vector3;
  root: Vector3;
  upperDirection: Vector3;
  foreDirection: Vector3;
  upperLength: number;
  foreLength: number;
  stations: ArmStation[];
  radiusAt: (t: number, angle?: number) => number;
}

export interface LegStation {
  t: number;
  radius: number;
  front: number;
  back: number;
}

export interface LegSpec {
  side: Side;
  hip: Vector3;
  knee: Vector3;
  ankle: Vector3;
  root: Vector3;
  thighDirection: Vector3;
  shinDirection: Vector3;
  thighLength: number;
  shinLength: number;
  stations: LegStation[];
  radiusAt: (t: number, angle?: number) => number;
}

export interface FingerSpec {
  hinges: [number, number];
  id: FingerId;
  side: Side;
  base: Vector3;
  direction: Vector3;
  segmentLengths: [number, number, number];
  radius: number;
  splay: number;
  tip: Vector3;
  bonePositions: [Vector3, Vector3, Vector3];
}

export interface HandSpec {
  scale: { across: number; along: number; depth: number };
  side: Side;
  wrist: Vector3;
  direction: Vector3;
  palmNormal: Vector3;
  widthAxis: Vector3;
  palmLength: number;
  palmWidth: number;
  palmThickness: number;
  knuckleCenter: Vector3;
  fingers: FingerSpec[];
  thumb: FingerSpec;
}

export interface HeadRing {
  outline?: (angle: number) => { x: number; y?: number; z: number };
  t: number;
  y: number;
  halfWidth: number;
  frontDepth: number;
  backDepth: number;
  centerZ: number;
  exponent: number;
}

export interface HeadSpec {
  center: Vector3;
  boneOrigin: Vector3;
  crownY: number;
  chinY: number;
  height: number;
  halfWidth: number;
  halfDepth: number;
  rings: HeadRing[];
  eyeY: number;
  eyeX: number;
  eyeZ: number;
  eyeRadius: number;
  eyeTilt: number;
  browY: number;
  browZ: number;
  noseBaseY: number;
  noseTipY: number;
  noseTipZ: number;
  noseBaseZ: number;
  noseHalfWidth: number;
  mouthY: number;
  mouthZ: number;
  mouthHalfWidth: number;
  lipThickness: number;
  chinZ: number;
  jawHalfWidth: number;
  earY: number;
  earX: number;
  earZ: number;
  earHeight: number;
  earWidth: number;
  cheekY: number;
  cheekX: number;
  cheekZ: number;
  planes: FacePlanes;
  sectionAt: (fraction: number) => HeadRing;
  faceZAt: (fraction: number, x?: number) => number;
}

export interface FootSpec {
  toes: DigitPath[];
  side: Side;
  ankle: Vector3;
  ball: Vector3;
  toeTip: Vector3;
  heel: Vector3;
  width: number;
  heelWidth: number;
  soleY: number;
  footHeight: number;
  toeLength: number;
}

export interface LandmarkAnchor {
  bone: BoneId;
  offset: Vector3;
}

export interface Anatomy {
  build?: unknown;
  extremities: ExtremityRecipe;
  measured?: unknown;
  params: HumanParams;
  height: number;
  crownY: number;
  chinY: number;
  headHeight: number;
  headBoneY: number;
  neckBaseY: number;
  neckLength: number;
  shoulderY: number;
  hipY: number;
  kneeY: number;
  ankleY: number;
  waistY: number;
  chestY: number;
  crotchY: number;
  torsoBottomY: number;
  torsoTopY: number;
  shoulderHalfWidth: number;
  neckRadius: number;
  torsoRings: TorsoRing[];
  torsoCage: TorsoRing[];
  bust: BustPlan;
  torsoSectionAt: (row: number) => TorsoRing;
  shoulderOpening: { bottom: number; top: number };
  arms: Record<Side, ArmSpec>;
  legs: Record<Side, LegSpec>;
  hands: Record<Side, HandSpec>;
  feet: Record<Side, FootSpec>;
  head: HeadSpec;
  joints: Map<BoneId, Vector3>;
  parents: Map<BoneId, BoneId | null>;
  landmarks: Map<LandmarkId, LandmarkAnchor>;
}
