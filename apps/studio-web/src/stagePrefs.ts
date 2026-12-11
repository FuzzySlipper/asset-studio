import type { MeshShadingMode, MeshTextureFilter, ReviewPaintMode } from '@asset-studio/viewer-mesh';

export type StageSurfaceTabId = 'render' | 'review' | (string & {});

export interface StagePrefs {
  activeTab: StageSurfaceTabId;
  mesh: {
    wireframe: boolean;
    ortho: boolean;
    grid: boolean;
    autoRotate: boolean;
    textureFilter: MeshTextureFilter;
    shading: MeshShadingMode;
    pixelScale: number;
    cameraPreset: string;
  };
  vdtm: {
    bones: boolean;
    pixel: boolean;
    autoOrbit: boolean;
    playing: boolean;
    cameraPreset: string;
  };
  splat: {
    bones: boolean;
    playing: boolean;
  };
  image: {
    mode: 'auto' | 'static';
    spriteFrameSize: number;
    pixelated: boolean;
  };
  review: {
    paintMode: ReviewPaintMode;
    brushRadius: number;
  };
}

const STORAGE_KEY = 'asset-studio.stage-prefs.v1';

export const DEFAULT_STAGE_PREFS: StagePrefs = {
  activeTab: 'render',
  mesh: {
    wireframe: false,
    ortho: false,
    grid: true,
    autoRotate: false,
    textureFilter: 'linear',
    shading: 'lit',
    pixelScale: 1,
    cameraPreset: '',
  },
  vdtm: {
    bones: false,
    pixel: false,
    autoOrbit: false,
    playing: true,
    cameraPreset: '',
  },
  splat: {
    bones: false,
    playing: true,
  },
  image: {
    mode: 'auto',
    spriteFrameSize: 64,
    pixelated: false,
  },
  review: {
    paintMode: 'off',
    brushRadius: 18,
  },
};

export function loadStagePrefs(): StagePrefs {
  try {
    const raw = window.sessionStorage.getItem(STORAGE_KEY);
    if (!raw) return structuredClone(DEFAULT_STAGE_PREFS);
    const parsed = JSON.parse(raw) as Partial<StagePrefs>;
    return {
      activeTab: typeof parsed.activeTab === 'string' && parsed.activeTab ? parsed.activeTab : DEFAULT_STAGE_PREFS.activeTab,
      mesh: { ...DEFAULT_STAGE_PREFS.mesh, ...(parsed.mesh ?? {}) },
      vdtm: { ...DEFAULT_STAGE_PREFS.vdtm, ...(parsed.vdtm ?? {}) },
      splat: { ...DEFAULT_STAGE_PREFS.splat, ...(parsed.splat ?? {}) },
      image: { ...DEFAULT_STAGE_PREFS.image, ...(parsed.image ?? {}) },
      review: { ...DEFAULT_STAGE_PREFS.review, ...(parsed.review ?? {}) },
    };
  } catch {
    return structuredClone(DEFAULT_STAGE_PREFS);
  }
}

export function saveStagePrefs(prefs: StagePrefs): void {
  try {
    window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // Best-effort session persistence; ignore quota/privacy-mode errors.
  }
}
