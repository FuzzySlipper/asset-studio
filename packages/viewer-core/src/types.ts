export interface CameraState {
  azimuthDeg: number;
  pitchDeg: number;
  distance: number;
  target: [number, number, number];
  projection: 'perspective' | 'ortho';
  orthoHeight?: number;
  fovDeg?: number;
}

export type CameraPresetName =
  | 'front'
  | 'back'
  | 'left'
  | 'right'
  | 'three-quarter'
  | 'first-person'
  | 'side-view'
  | 'tactical'
  | 'overhead'
  | 'head'
  | 'upper-body';

export const CAMERA_PRESETS: Record<CameraPresetName, Partial<CameraState>> = {
  front: { azimuthDeg: 0, pitchDeg: 8, projection: 'perspective' },
  back: { azimuthDeg: 180, pitchDeg: 8, projection: 'perspective' },
  left: { azimuthDeg: -90, pitchDeg: 8, projection: 'perspective' },
  right: { azimuthDeg: 90, pitchDeg: 8, projection: 'perspective' },
  'three-quarter': { azimuthDeg: 35, pitchDeg: 14, projection: 'perspective' },
  'first-person': { azimuthDeg: 0, pitchDeg: 4, distance: 2.2, projection: 'perspective' },
  'side-view': { azimuthDeg: 90, pitchDeg: 10, projection: 'ortho' },
  tactical: { azimuthDeg: 45, pitchDeg: 35, projection: 'ortho' },
  overhead: { azimuthDeg: 0, pitchDeg: 65, projection: 'ortho' },
  head: { azimuthDeg: 0, pitchDeg: 5, distance: 0.9, projection: 'perspective' },
  'upper-body': { azimuthDeg: 12, pitchDeg: 8, distance: 1.6, projection: 'perspective' },
};

export interface AnnotationContext {
  assetKind: 'splat' | 'vdtm' | 'mesh' | 'media';
  viewportSize: [number, number];
  camera?: CameraState;
  clip?: string;
  timeSec?: number;
  joints?: string[];
  extra?: Record<string, unknown>;
}

/**
 * Universal viewer handle contract implemented by all 3D viewers
 * (`viewer-splat`, `viewer-vdtm`, `viewer-mesh`) so CameraSync,
 * side-by-side comparison, and `<as-review-annotator>` work identically everywhere.
 */
export interface ViewportHandle {
  fit(): void;
  setCamera(state: Partial<CameraState>): void;
  getCamera(): CameraState;
  onCameraChange(cb: (state: CameraState) => void): () => void;
  setClip?(clipId: string): void;
  setPlaying?(playing: boolean): void;
  getClips?(): string[];
  captureFrame(mime?: string): Promise<Blob | null>;
  getAnnotationContext?(): AnnotationContext;
  dispose(): void;
}

/** Dispatch a bubbling, composed CustomEvent from a Web Component or container element. */
export function dispatchStudioEvent<T>(target: EventTarget, name: string, detail: T): void {
  target.dispatchEvent(
    new CustomEvent<T>(name, {
      detail,
      bubbles: true,
      composed: true,
    }),
  );
}
