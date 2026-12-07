/**
 * Universal domain types shared across Asset Studio packages, viewers, and Go/TS APIs.
 */

export type ReviewStatus =
  | 'draft'
  | 'in-review'
  | 'needs-fix'
  | 'question'
  | 'approved'
  | 'rejected'
  | 'resolved';

export type ReviewRating = 'good' | 'maybe' | 'bad' | null;

export interface ReviewRecord {
  scope: string;
  assetId: string;
  status: ReviewStatus;
  rating: ReviewRating;
  previousRating?: ReviewRating;
  marked: boolean;
  note: string;
  contentHash: string;
  stale?: boolean;
  updatedAt: string;
}

export type AnnotationKind = 'bbox_2d' | 'mask_3d' | 'socket_note' | 'general';

export interface BBox2D {
  x: number;
  y: number;
  w: number;
  h: number;
  /** Optional normalized coordinates (0..1) relative to media dimensions. */
  normalized?: boolean;
}

export interface AnnotationRecord {
  id: string;
  assetId: string;
  stage?: string;
  kind: AnnotationKind;
  tag: string;
  note: string;
  bbox?: BBox2D;
  payload?: Record<string, unknown>;
  status: 'open' | 'resolved';
  createdAt: string;
  resolvedAt?: string;
}

export interface SplatDefectTicket {
  id?: string;
  assetId: string;
  title?: string;
  tag: string;
  note: string;
  severity?: 'low' | 'medium' | 'high';
  camera?: Record<string, unknown>;
  maskDataUrl?: string;
  anchorWorld?: [number, number, number];
  clip?: string;
  timeSec?: number;
  createdAt?: string;
}

export type StandardSocket =
  | 'hand_r'
  | 'hand_l'
  | 'back'
  | 'head'
  | 'waist'
  | 'offhand'
  | 'weapon_r'
  | 'weapon_l';

export type AttachmentHandPose = 'auto' | 'fist' | 'open' | 'hidden';

export interface SocketTransform {
  socket: StandardSocket | string;
  offset: [number, number, number];
  rotation: [number, number, number];
  scale: number;
  handPose?: AttachmentHandPose;
  fxOffset?: [number, number, number];
}

export interface EngineVdtmManifest {
  format: 'rvdtm-engine-v1';
  mesh: string;
  color: string;
  depth: string;
  fallback?: string;
  face?: string;
  face_grid?: [number, number];
  face_center?: [number, number, number];
  face_ortho_scale?: number;
  face_split_v?: number;
  height_m: number;
  floor_y?: number;
  views: number;
  grid: [number, number];
  yaw0_deg: number;
  yaw_step_deg: number;
  pitch_deg: number;
  target: [number, number, number];
  ortho_scale: number;
  uv_min: [number, number];
  uv_max: [number, number];
  z_min: number;
  z_max: number;
  bbox_min: [number, number, number];
  bbox_max: [number, number, number];
  bbox_span: number;
  sharpness?: number;
  clips?: string[];
  slots?: Record<string, number>;
  wardrobe?: Record<string, Record<string, string>>;
}

export interface ResolvedEngineVdtmBundle {
  manifest: EngineVdtmManifest;
  baseUrl: string;
  meshUrl: string;
  colorUrl: string;
  depthUrl: string;
  fallbackUrl?: string;
  faceUrl?: string;
  wardrobe: Record<string, Record<string, string>>;
}

export interface SplatClipEntry {
  file: string;
  label?: string;
  fps?: number;
  loop?: boolean;
}

export interface SplatLayerEntry {
  file?: string;
  body?: string;
  label?: string;
  kind?: string;
}

export interface SplatCharacterManifest {
  body?: string;
  rig?: string;
  finish?: Record<string, unknown>;
  defaults?: Record<string, unknown>;
  variants?: Record<string, string | { body: string; label?: string }>;
  clips?: Record<string, SplatClipEntry>;
  layers?: Record<string, SplatLayerEntry>;
  [key: string]: unknown;
}

export interface SpriteSheetAnimation {
  frames?: number[];
  start?: number;
  count?: number;
  fps?: number;
  loop?: boolean;
}

export interface SpriteSheetSpec {
  src: string;
  frameWidth: number;
  frameHeight: number;
  animations?: Record<string, SpriteSheetAnimation>;
  pixelated?: boolean;
}

export interface SoundBankEntry {
  src: string;
  label?: string;
  gain?: number;
  pitchMin?: number;
  pitchMax?: number;
}
