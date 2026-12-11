import type * as THREE from 'three';
import type { CustomMeshLoader } from '@asset-studio/viewer-mesh';

export type Vec3Tuple = [number, number, number];
export type QuatTuple = [number, number, number, number];

export interface BlockLayerSpec {
  id: string;
  label: string;
  color: string;
  visible?: boolean;
}

export interface BlockAttachmentSpec {
  url: string;
  offset?: Vec3Tuple;
  yawDeg?: number;
}

export interface BlockPlacement {
  id: string;
  layer: string;
  url?: string;
  label?: string;
  position: Vec3Tuple;
  /** Yaw in degrees about +Y (turning +Z toward +X). Ignored if `quaternion` is provided. */
  yawDeg?: number;
  quaternion?: QuatTuple;
  scale?: Vec3Tuple | number;
  /** Optional visual lift above ground (e.g. Dagger people sprites) compensated on edit commit. */
  yOffset?: number;
  /** Sub-attachments (e.g. Wandering wear overlays or mill wheels). */
  attachments?: BlockAttachmentSpec[];
  /** Custom fallback object builder when `url` is absent or fails to load. */
  fallbackObject?: () => THREE.Object3D;
  canTranslate?: boolean;
  canRotate?: boolean;
  readOnly?: boolean;
  userData?: Record<string, unknown>;
}

export interface BlockEditConstraints {
  /** Translate snap increment in metres (0 = free). Default 0.25. */
  gridSnapM?: number;
  /** Y-axis rotation snap increment in degrees (0 = free). Default 15. */
  yawSnapDeg?: number;
  /** Lock translation to XZ ground plane (Y unchanged). Default false. */
  planeOnlyXZ?: boolean;
  /** Optional AABB clamp in world coordinates. */
  bounds?: { min: Vec3Tuple; max: Vec3Tuple };
}

export interface BlockTransformCommit {
  id: string;
  position: Vec3Tuple;
  yawDeg: number;
}

export interface BlockPickResult {
  id: string;
  layer: string;
  point: Vec3Tuple;
  object: THREE.Object3D;
  userData: Record<string, unknown>;
}

export interface BlockValidationIssue {
  severity: 'error' | 'warning';
  code?: string;
  placementId?: string;
  message: string;
}

export interface BlockLoadProgress {
  loaded: number;
  total: number;
  failed: number;
}

export interface BlockSceneHostOptions {
  background?: string;
  layers?: BlockLayerSpec[];
  customLoaders?: Record<string, CustomMeshLoader>;
  textureBase?: string;
  enableFlyKeys?: boolean;
  onPick?: (hit: BlockPickResult | null) => void;
  onProgress?: (progress: BlockLoadProgress) => void;
}
