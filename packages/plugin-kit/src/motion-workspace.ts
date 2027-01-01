/**
 * Helper for Asset Studio module plugins to mount a preconfigured Motion / FPS Studio workspace
 * (Character dropdown, Weapon dropdown, Animation jam bar, FPS Split/PiP/Fullscreen lens, and
 * scoped Save/Bake) without reimplementing `<as-motion-editor>`.
 */

export interface MotionWorkspaceCharacter {
  id: string;
  label?: string;
  glb?: string;
  recipe?: string | Record<string, unknown>;
  parahumanPreset?: string;
  surface?: 'styled' | 'mannequin' | 'blockout';
  camera?: Record<string, unknown>;
  socket?: Record<string, unknown>;
  default?: boolean;
}

export interface MotionWorkspaceWeapon {
  id: string;
  label?: string;
  glb?: string | null;
  weaponRig?: string | Record<string, unknown>;
  socket?: Record<string, unknown>;
  muzzleAxis?: string | [number, number, number];
  side?: 'L' | 'R';
  recipe?: string;
  /** False keeps the hold in `weaponRig` as it is. Otherwise a rig with a primary grip is fitted to the character's hand. */
  autoGrip?: boolean;
  defaultAnimation?: string;
  default?: boolean;
}

export interface MotionWorkspaceAnimationItem {
  id: string;
  label?: string;
  kind: 'embedded' | 'spec' | 'glb';
  path?: string;
  clipName?: string;
  spec?: Record<string, unknown>;
  weaponId?: string;
  /** Other weapons that play it too: picking the clip leaves one of these in the hand. */
  sharedWith?: string[];
  /** For an `'embedded'` clip baked from a spec: the rig of the weapon it was made with, and how far a wrist may bend. */
  edit?: { weaponRig: string | Record<string, unknown>; wrist?: { flexion?: number; extension?: number; radial?: number; ulnar?: number } };
}

/** How the plugin reads and writes the specs behind embedded clips, for items that have `edit`. */
export interface MotionWorkspaceClipSpecs {
  /** Answers the spec the clip was baked from, with every key filled in. */
  open: (item: MotionWorkspaceAnimationItem) => Promise<Record<string, unknown>>;
  /** Writes the edited spec and bakes it into the character's GLB. */
  save: (item: MotionWorkspaceAnimationItem, spec: Record<string, unknown>) => Promise<void>;
  /** Something to know about a key before changing it. */
  keyNote?: (key: Record<string, unknown>) => string | undefined;
}

export interface MotionWorkspaceConfig {
  title?: string;
  defaultTab?: 'rig' | 'weights' | 'animate' | 'author' | 'fps' | 'cloth' | 'export';
  viewportMode?: 'off' | 'pip' | 'split' | 'fullscreen';
  fpsContext?: string;
  camera?: {
    fovDeg?: number;
    aspect?: number;
    nearM?: number;
    farM?: number;
    eyeHeightM?: number;
    /** The game's camera as an exact point in the character's rest-pose model space; replaces `eyeHeightM` and `eyeOffset`. */
    eyeAnchorM?: [number, number, number];
    eyeOffset?: [number, number, number];
    fpsOffset?: [number, number, number];
    crosshair?: boolean;
    safeZone?: boolean;
  };
  characters?: MotionWorkspaceCharacter[];
  weapons?: MotionWorkspaceWeapon[];
  animations?: {
    specDir?: string;
    bakedDir?: string;
    includeEmbedded?: boolean;
    embeddedPrefix?: string;
    default?: string;
    items?: MotionWorkspaceAnimationItem[];
    /** Lets the FPS Lab edit the weapon keys of embedded clips on the character that plays them. */
    clipSpecs?: MotionWorkspaceClipSpecs;
  };
  packsUrl?: string;
  parahumanPacksUrl?: string;
  parahumanDataUrl?: string;
}

export interface MotionWorkspacePluginContext {
  projectId: string;
  pluginId: string;
  apiBase: string;
  config?: Record<string, unknown>;
  toast?: (msg: string) => void;
  mountMotionWorkspace?: (container: HTMLElement, config: MotionWorkspaceConfig) => () => void;
}

/**
 * Mounts the built-in preconfigured Motion / FPS Studio workspace inside a custom plugin tab.
 * Merges `ctx.config` (from `asset-studio.json`) with any dynamic overrides passed in `config`.
 */
export function mountMotionWorkspace(
  container: HTMLElement,
  ctx: MotionWorkspacePluginContext,
  config: MotionWorkspaceConfig = {},
): () => void {
  if (typeof ctx.mountMotionWorkspace !== 'function') {
    throw new Error(
      'mountMotionWorkspace: Asset Studio host context does not provide mountMotionWorkspace (upgrade Asset Studio Hub).',
    );
  }
  const merged: MotionWorkspaceConfig = {
    ...((ctx.config as MotionWorkspaceConfig | undefined) ?? {}),
    ...config,
  };
  return ctx.mountMotionWorkspace(container, merged);
}
