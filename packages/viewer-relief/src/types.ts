import type * as THREE from 'three';

export interface ReliefGround {
  id: string;
  width: number;
  height: number;
  data: Float32Array;
  /** World extent in metres across the grid (e.g. `2 * radius`). */
  worldSizeM: number;
  /** Scene units per metre (default `0.001` for kilometre scenes, `1` for metre scenes). */
  unitScale?: number;
  waterLevelM?: number;
}

export interface ReliefDrape {
  width: number;
  height: number;
  data: Uint8ClampedArray;
}

export interface ReliefTileCoord {
  tx: number;
  tz: number;
}

export interface ReliefTileData {
  tx: number;
  tz: number;
  side: number;
  data: Float32Array;
  worldMinXM: number;
  worldMinZM: number;
  tileSizeM: number;
}

export interface ReliefTileSource {
  tileSizeM: number;
  maxDistanceUnits?: number;
  maxDrawn?: number;
  maxCached?: number;
  maxConcurrent?: number;
  hasTile?: (tx: number, tz: number) => boolean;
  loadTile: (tx: number, tz: number) => Promise<ReliefTileData | null>;
}

export interface ReliefTileStatus {
  active: boolean;
  drawn: number;
  cached: number;
  loading: number;
  lodSegments: number;
}

export interface ReliefPickResult {
  xM: number;
  zM: number;
  heightM: number;
}

export interface ReliefViewState {
  xM: number;
  zM: number;
  distanceUnits: number;
}

export interface ReliefViewerOptions {
  background?: string;
  exaggeration?: number;
  showGrid?: boolean;
  showContours?: boolean;
  seamMarked?: boolean;
  tileSource?: ReliefTileSource;
  onSettled?: (view: ReliefViewState) => void;
  onPick?: (hit: ReliefPickResult | null) => void;
  onToggleAB?: (showingB: boolean) => void;
  onTileStatus?: (status: ReliefTileStatus) => void;
}

export interface ReliefViewerHandle {
  renderer: THREE.WebGLRenderer;
  scene: THREE.Scene;
  camera: THREE.PerspectiveCamera;
  setGroundA: (ground: ReliefGround, opts?: { preserveCamera?: boolean }) => void;
  setGroundB: (ground: ReliefGround | null) => void;
  setBlendAB: (blend: number) => void;
  toggleAB: () => boolean;
  setDrape: (drape: ReliefDrape | THREE.Texture | null) => void;
  setOverlay: (canvasOrTexture: HTMLCanvasElement | THREE.Texture | null) => void;
  setLinesVisible: (show: boolean) => void;
  setContoursVisible: (show: boolean) => void;
  setSeamMarked: (marked: boolean) => void;
  setExaggeration: (exag: number) => void;
  setShowGrid: (show: boolean) => void;
  flyTo: (xM: number, zM: number, distanceUnits?: number) => void;
  getView: () => ReliefViewState;
  getTileStatus: () => ReliefTileStatus;
  pickAt: (clientX: number, clientY: number) => ReliefPickResult | null;
  dispose: () => void;
}
