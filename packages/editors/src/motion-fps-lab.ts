/**
 * Interactive First-Person Animation Lab for `<as-motion-editor>`:
 * - True game-matched FPS camera (`fov`, `16:9` aspect, `near`, level `+Z` horizon, eye/carry offset)
 * - Split / Picture-in-Picture (PiP) viewport rendering inside the single WebGL context + 2D HUD overlay
 *   (crosshair, safe-zone, live eye clearance & bearing HUD, weapon-tip arc across commit window)
 * - Held weapon/prop mounting (length-scaled proxies or custom GLB) using canonical `FirstPersonAnchors`
 *   palm frames + two-bone off-hand socket IK lock (single pose or baked across clip)
 * - Camera-space hand positioning, Hand Grip Presets (`pistol`, `sword-hilt`, etc.) + `hand.trigger`,
 *   1-click FPS Stage, Action Phase Marks & Cues + Phase-Warped Playback Preview, and FPS Validation.
 */
import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
// A plain clone() leaves a gun with moving parts drawn by the joints of the original, which stands on the floor.
import { clone as cloneModel } from 'three/examples/jsm/utils/SkeletonUtils.js';
import type { HumanModel } from '@asset-studio/parahuman';
import {
  aimFrameFromHandle,
  applyWeaponRigFingerGrip,
  socketScale,
  weaponCarrier,
  applySolvedHandGripPose,
  applyWeaponMovingParts,
  buildFpsWeaponProxy,
  buildWeaponRigFromGrip,
  compileMotion,
  computeFpsEyePosition,
  createWeaponRigGizmo,
  defaultFpsCameraConfig,
  defaultFpsPropConfig,
  defaultGripRecipeForProp,
  defaultWeaponAimFrame,
  detectCandidateMovingParts,
  evaluateMotionAt,
  flipWeaponCuttingEdge,
  fpsCameraBasis,
  frameTimes,
  GRIP_FINGER_NAMES,
  GRIP_RECIPES,
  HAND_GRIP_PRESETS,
  handGripControls,
  inferWeaponAimFromObject,
  inspectFpsPose,
  inspectWeaponAim,
  mountPropWithGrip,
  gripForHandAxes,
  parseAxisShorthand,
  parseSocketDocument,
  parseWeaponPartsDocument,
  phaseWarpedDuration,
  resolveFpsEyePositionFromBase,
  simplifyTrack,
  solveContactDrivenGrip,
  solveHandToCameraBearing,
  solveOffHandSocketLockPose,
  stageMotionSpecForFps,
  validateFpsMotion,
  warpPhaseTime,
  WEAPON_GIZMO_LEGEND,
  WEAPON_RIG_SCHEMA,
  type ControlRig,
  type ControlValues,
  type FingerTweakMap,
  type FpsCameraConfig,
  type FpsPropMountConfig,
  type FpsPropPresetId,
  type FpsValidationReport,
  type GripFingerName,
  type GripRecipeId,
  type GripSolveResult,
  type GripStopRule,
  type HandGripPresetId,
  type MotionClipMarks,
  type MotionPhaseTiming,
  type MotionSpec,
  type Side,
  type SocketLocalTransform,
  type SolveWeaponCameraSpaceOptions,
  type WeaponAimFrame,
  type WeaponMetadataSpec,
  type WeaponRigGizmoHandle,
  type WeaponRigSpec,
} from '@asset-studio/motion';

import type { MotionSpecSession } from './motion-author-panel.js';
import { WeaponKeysPanel } from './motion-weapon-keys.js';

export type FpsViewportMode = 'off' | 'pip' | 'split' | 'fullscreen';

export interface LoadWeaponOptions {
  label?: string;
  side?: Side;
  /** Explicit socket in `hand_r` / `mixamorig:RightHand` local space (accepts `{ position, quaternion }` or Tales `{ offset, rotation }`). */
  socket?: SocketLocalTransform | Record<string, unknown>;
  /** Optional `asset-studio.weapon-rig/1` object (or URL string to fetch). */
  weaponRig?: WeaponRigSpec | Record<string, unknown> | string;
  /** Optional weapon-local muzzle/barrel axis override (e.g. `"+Z"` or `[0, 0, 1]`). */
  muzzleAxis?: string | [number, number, number];
  /** Optional grip recipe when auto-seating (default `'rifle'`). */
  recipe?: GripRecipeId;
  /** Fit bare weapons and rigs with a primary grip to the active model. Explicit sockets win. */
  autoGrip?: boolean;
}

export interface MotionFpsLabHost {
  viewportEl: HTMLElement;
  getHuman: () => HumanModel | null;
  /** Optional external rigged character root (e.g. mixamo-22 Parabot GLB) when Parahuman is not active. */
  getActiveModelRoot?: () => THREE.Object3D | null;
  /** Optional external rigged character skeleton when Parahuman is not active. */
  getActiveSkeleton?: () => THREE.Skeleton | null;
  getControlRig: () => ControlRig | null;
  getActiveSpec: () => MotionSpec | null;
  setActiveSpec: (spec: MotionSpec) => void;
  /** The open spec with its playhead and undo steps, for the weapon key editor. */
  getSession: () => MotionSpecSession;
  getCurrentTime: () => number;
  applyAuthorControls: (patch: Partial<ControlValues>, keyframe?: boolean) => void;
  getCurrentAuthorValues: () => ControlValues | null;
  setHeadless: (enabled: boolean) => void;
  onStatus: (msg: string, busy?: boolean) => void;
  onRefreshUI: () => void;
  onWeaponChanged?: () => void;
}

const DEG = Math.PI / 180;

function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

export class MotionFpsLab {
  private readonly host: MotionFpsLabHost;
  public viewportMode: FpsViewportMode = 'off';
  public cameraConfig: FpsCameraConfig = defaultFpsCameraConfig();
  public propConfig: FpsPropMountConfig = defaultFpsPropConfig('none');
  public offHandLockLive = false;
  public phaseWarpEnabled = false;
  public phaseTiming: MotionPhaseTiming = { windup: 0.18, commit: 0.08, recovery: 0.3 };

  // Camera-space hand placement state
  public aimHand: Side = 'R';
  public aimBearingRightDeg = 16;
  public aimBearingUpDeg = -13;
  public aimReachM = 0.36;
  public gripHand: Side = 'R';

  // FPS staging params
  public stageGain = 0.65;
  public stageReachM = 0.36;
  public stageClearanceM = 0.28;

  // Dedicated FPS PerspectiveCamera + 2D HUD overlay canvas
  private readonly fpsCamera = new THREE.PerspectiveCamera(75, 16 / 9, 0.05, 50);
  private readonly hudCanvas: HTMLCanvasElement;
  private readonly hudCtx: CanvasRenderingContext2D | null;

  // Mounted prop attachment in hand bone local space
  private propAnchor: THREE.Group | null = null;
  private propInner: THREE.Group | null = null;
  private customPropScene: THREE.Object3D | null = null;
  private customPropName = '';
  private mountedHuman: HumanModel | null = null;
  private mountedModelRoot: THREE.Object3D | null = null;
  private explicitSocket: SocketLocalTransform | null = null;
  private explicitAimFrame: WeaponAimFrame | null = null;
  private mountedPropObject: THREE.Object3D | null = null;
  public showWeaponGizmos = false;
  private activeWeaponRig: WeaponRigSpec | WeaponMetadataSpec | null = null;
  private mountFit: {
    source: WeaponRigSpec | WeaponMetadataSpec;
    muzzleOverride?: [number, number, number];
    root?: THREE.Object3D;
    side?: Side;
  } | null = null;
  private movingPartPhases: Record<string, number> = {};
  private weaponGizmo: WeaponRigGizmoHandle | null = null;
  private liveOffHandStatus: { slipMm?: number; clamped?: string[] } | null = null;

  // Contact-driven auto-seat & grip state (MeshGrip-inspired)
  public gripRecipeId: GripRecipeId = 'sword';
  public seatFlip = false;
  public seatRollDeg = 0;
  public seatPitchDeg = 0;
  public seatDepthMm = 0;
  public seatStopRule: GripStopRule | 'auto' = 'auto';
  public pickHandleActive = false;
  public pickPointLocal: [number, number, number] | null = null;
  public fingerTweaks: FingerTweakMap = {};
  public showAllFingerTweaks = false;
  public lastGripResult: GripSolveResult | null = null;

  // Cached validation report & weapon-tip arc
  public lastValidation: FpsValidationReport | null = null;
  private phaseWarpPlayhead = 0;

  public readonly weaponKeys: WeaponKeysPanel;
  /** The first-person picture in viewport pixels, as last drawn. */
  private lensRect: { x: number; y: number; w: number; h: number } | null = null;

  constructor(host: MotionFpsLabHost) {
    this.host = host;
    this.weaponKeys = new WeaponKeysPanel({
      session: () => this.host.getSession(),
      camera: () => this.cameraConfig,
      weapon: () => this.heldWeapon(),
      lensRect: () => (this.viewportMode === 'off' ? null : this.lensRect),
      openLens: () => this.setViewportMode('split'),
      onStatus: (msg) => this.host.onStatus(msg),
      onRefreshUI: () => this.host.onRefreshUI(),
    });
    this.hudCanvas = document.createElement('canvas');
    this.hudCanvas.style.cssText =
      'position:absolute;inset:0;width:100%;height:100%;pointer-events:none;z-index:5;display:none;';
    this.host.viewportEl.appendChild(this.hudCanvas);
    this.hudCtx = this.hudCanvas.getContext('2d');
  }

  public setViewportMode(mode: FpsViewportMode): void {
    this.viewportMode = mode;
    this.hudCanvas.style.display = mode === 'off' ? 'none' : 'block';
    if (mode !== 'off') {
      this.host.setHeadless(true);
    }
    this.host.onRefreshUI();
  }

  public setCameraConfig(patch: Partial<FpsCameraConfig>, viewportMode?: FpsViewportMode): void {
    this.cameraConfig = defaultFpsCameraConfig({ ...this.cameraConfig, ...patch });
    if (viewportMode !== undefined) {
      this.setViewportMode(viewportMode);
    } else {
      this.host.onRefreshUI();
    }
  }

  public resetPhasePlayhead(): void {
    this.phaseWarpPlayhead = 0;
  }

  /**
   * Advances phase-warped playback time when enabled and returns the mapped spec timestamp.
   * Returns `null` when phase-warped playback is off.
   */
  public stepPhaseWarpedTime(dt: number, spec: MotionSpec): { specTime: number; finished: boolean } | null {
    if (!this.phaseWarpEnabled) return null;
    const total = phaseWarpedDuration(this.phaseTiming);
    this.phaseWarpPlayhead += dt;
    let finished = false;
    if (this.phaseWarpPlayhead >= total) {
      if (spec.loop) {
        this.phaseWarpPlayhead %= total;
      } else {
        this.phaseWarpPlayhead = total;
        finished = true;
      }
    }
    return {
      specTime: warpPhaseTime(spec, this.phaseWarpPlayhead, this.phaseTiming),
      finished,
    };
  }

  private findTargetHandBone(root: THREE.Object3D, side: Side): THREE.Bone | null {
    const pattern =
      side === 'L'
        ? /^(hand_l|mixamorig:?LeftHand|left_hand|LeftHand)$/i
        : /^(hand_r|mixamorig:?RightHand|right_hand|RightHand)$/i;
    let foundBone: THREE.Bone | null = null;
    let fallbackNode: THREE.Bone | null = null;
    root.traverse((o) => {
      if (!pattern.test(o.name)) return;
      if ((o as { isBone?: boolean }).isBone) {
        if (!foundBone) foundBone = o as THREE.Bone;
      } else if (!fallbackNode) {
        fallbackNode = o as THREE.Bone;
      }
    });
    return foundBone ?? fallbackNode;
  }

  /** Keep automatic fits transient. Explicit spec poses and animated channels take precedence. */
  public withMountedGrip(spec: MotionSpec): MotionSpec {
    return applyWeaponRigFingerGrip(spec, this.lastGripResult?.gripJson);
  }

  private fitMountedWeapon(root: THREE.Object3D, skeleton: THREE.Skeleton, side: Side): void {
    const request = this.mountFit;
    if (!request || !this.customPropScene || (request.root === root && request.side === side)) return;
    request.root = root;
    request.side = side;
    const { source, muzzleOverride } = request;
    this.lastGripResult = null;
    this.activeWeaponRig = source;
    this.explicitSocket = source.socket ?? null;
    try {
      const solved = solveContactDrivenGrip(root, skeleton, side, this.customPropScene, {
        recipe: this.gripRecipeId, weaponScale: socketScale(source.socket),
        seedMount: source.side === side && 'palmFrame' in source ? source.palmFrame : undefined,
        weaponParts: source.parts, triggerPart: source.movingParts?.trigger, muzzleAxisLocal: muzzleOverride, refineSurface: true,
      });
      // Rigid hands can still carry their reviewed game socket.
      if (source.socket && !solved.gripJson.fit.surfaceFit) return;
      const built = buildWeaponRigFromGrip(solved.gripJson, {
        id: source.id, weapon: source.weapon, parts: source.parts,
        movingParts: source.movingParts, sightLine: source.sightLine, muzzleAxisOverride: muzzleOverride,
      });
      this.activeWeaponRig = { ...source, ...built, aim: source.aim ?? built.aim };
      this.explicitAimFrame = muzzleOverride ? built.aim : (source.aim ?? built.aim);
      this.lastGripResult = solved;
      this.explicitSocket = built.socket;
      this.propConfig = { ...this.propConfig, ...solved.mount };
    } catch (err) {
      console.warn('Unable to fit weapon on this armature', err);
    }
  }

  /** Rebuilds and attaches the weapon/prop mesh onto the active character's `hand_r` / `hand_l` (Parahuman or rigged GLB). */
  public syncMountedProp(): void {
    this.detachProp();
    const human = this.host.getHuman();
    const modelRoot = human ? human.root : (this.host.getActiveModelRoot?.() ?? null);
    if (!modelRoot) return;
    if (this.propConfig.preset === 'none' && !this.customPropScene) return;

    const side = this.propConfig.hand;
    const handBone = human
      ? (human.skeleton.skeleton.bones.find((b) => b.name === (side === 'R' ? 'hand_r' : 'hand_l')) ?? null)
      : this.findTargetHandBone(modelRoot, side);
    if (!handBone) return;
    const skeleton = human?.skeleton.skeleton ?? this.host.getActiveSkeleton?.();
    if (skeleton) this.fitMountedWeapon(modelRoot, skeleton, side);

    // Direct hand-bone socket path (works identically on Parahuman AND external mixamo-22 / custom GLBs!)
    if (this.explicitSocket && this.customPropScene) {
      const cloned = cloneModel(this.customPropScene);
      const joint = skeleton && this.activeWeaponRig && weaponCarrier(this.activeWeaponRig, new Set(skeleton.bones.map((b) => b.name)));
      const mounted = mountPropWithGrip((joint && skeleton.bones.find((b) => b.name === joint)) || handBone, cloned, this.explicitSocket);
      this.propAnchor = mounted as THREE.Group;
      this.propInner = cloned as THREE.Group;
      this.mountedPropObject = mounted;
      this.mountedHuman = human;
      this.mountedModelRoot = modelRoot;
      modelRoot.updateMatrixWorld(true);
      this.syncWeaponGizmo();
      return;
    }

    if (!human) {
      // Fallback socket on external GLB when no explicit socket was provided
      const propObj = this.customPropScene
        ? cloneModel(this.customPropScene)
        : buildFpsWeaponProxy(this.propConfig);
      const mounted = mountPropWithGrip(handBone, propObj, {
        position: [0, 0.06, 0.02],
        quaternion: [0, 0, 0, 1],
      });
      this.propAnchor = mounted as THREE.Group;
      this.propInner = propObj as THREE.Group;
      this.mountedPropObject = mounted;
      this.mountedHuman = null;
      this.mountedModelRoot = modelRoot;
      modelRoot.updateMatrixWorld(true);
      this.syncWeaponGizmo();
      return;
    }

    const anchors = human.getFirstPersonAnchors();
    const palm = side === 'R' ? anchors.palmR : anchors.palmL;

    const anchor = new THREE.Group();
    anchor.name = 'fps_weapon_mount_anchor';
    anchor.position.copy(palm.localPosition);
    anchor.quaternion.copy(palm.localQuaternion);

    const inner = new THREE.Group();
    inner.position.set(...this.propConfig.gripOffset);
    inner.rotation.set(
      this.propConfig.gripRotationDeg[0] * DEG,
      this.propConfig.gripRotationDeg[1] * DEG,
      this.propConfig.gripRotationDeg[2] * DEG,
      'XYZ',
    );
    if (this.customPropScene) {
      inner.add(cloneModel(this.customPropScene));
    } else if (this.propConfig.preset !== 'none') {
      inner.add(buildFpsWeaponProxy(this.propConfig));
    }
    anchor.add(inner);
    handBone.add(anchor);
    this.propAnchor = anchor;
    this.propInner = inner;
    this.mountedPropObject = inner;
    this.mountedHuman = human;
    this.mountedModelRoot = human.root;
    human.root.updateMatrixWorld(true);
    this.syncWeaponGizmo();
  }

  public syncWeaponGizmo(): void {
    this.weaponGizmo?.dispose();
    this.weaponGizmo = null;
    if (!this.mountedPropObject) return;
    if (this.activeWeaponRig?.movingParts) {
      applyWeaponMovingParts(this.mountedPropObject, this.activeWeaponRig, this.movingPartPhases);
    }
    if (!this.showWeaponGizmos) return;
    const gizmoRig: Partial<WeaponRigSpec> | WeaponMetadataSpec | null =
      this.activeWeaponRig ??
      (this.explicitAimFrame
        ? { schema: WEAPON_RIG_SCHEMA, recipe: this.gripRecipeId, aim: this.explicitAimFrame }
        : null);
    if (!gizmoRig) return;
    this.weaponGizmo = createWeaponRigGizmo(gizmoRig);
    this.weaponGizmo.update(gizmoRig, this.movingPartPhases);
    this.mountedPropObject.add(this.weaponGizmo.group);
  }

  /** What the weapon key editor needs to know about the mounted weapon. */
  private heldWeapon(): ReturnType<ConstructorParameters<typeof WeaponKeysPanel>[0]['weapon']> {
    const aim = this.explicitAimFrame ?? this.activeWeaponRig?.aim;
    const recipe = this.gripRecipeId;
    const scale = socketScale(this.explicitSocket ?? this.activeWeaponRig?.socket);
    const length = aim ? new THREE.Vector3(...aim.muzzle).distanceTo(new THREE.Vector3(...aim.origin)) * scale : this.propConfig.lengthM;
    const parts = this.activeWeaponRig?.parts ?? {};
    const movingParts = this.activeWeaponRig?.movingParts ?? {};
    return {
      hand: this.propConfig.hand,
      archetype: /pistol/.test(recipe) ? 'pistol' : /rifle|longarm/.test(recipe) ? 'rifle' : 'melee',
      lengthM: length > 0.05 ? length : 0.6,
      movingParts,
      gripParts: [...new Set([...Object.keys(parts).filter((p) => p !== 'custom'), ...Object.keys(parts.custom ?? {}), ...Object.keys(movingParts)])],
    };
  }

  public getWeaponIkOptions(): Omit<SolveWeaponCameraSpaceOptions, 'warmStart'> | null {
    const human = this.host.getHuman();
    if (!human) return null;
    const anchors = human.getFirstPersonAnchors();
    const side = this.propConfig.hand;
    const palm = side === 'L' ? anchors.palmL : anchors.palmR;
    const defaultSocket: SocketLocalTransform = {
      position: [palm.localPosition.x, palm.localPosition.y, palm.localPosition.z],
      quaternion: [palm.localQuaternion.x, palm.localQuaternion.y, palm.localQuaternion.z, palm.localQuaternion.w],
    };
    const aimFrame =
      this.explicitAimFrame ??
      this.activeWeaponRig?.aim ??
      (this.propConfig.preset !== 'none' ? defaultWeaponAimFrame(this.propConfig.preset) : undefined);
    return {
      camera: this.cameraConfig,
      eyeAnchorRest: human.getEyeAnchorRest(),
      socket: this.explicitSocket ?? this.activeWeaponRig?.socket ?? defaultSocket,
      aimFrame,
      offHandSocket: this.activeWeaponRig?.offHandSocket ?? this.activeWeaponRig?.offHandGrip?.center,
      offHandGrip: this.activeWeaponRig?.offHandGrip,
      weaponRig: this.activeWeaponRig ?? undefined,
    };
  }

  public applyLiveWeaponPartPhases(phases: Record<string, number>): void {
    this.movingPartPhases = { ...phases };
    if (this.mountedPropObject && this.activeWeaponRig) {
      applyWeaponMovingParts(this.mountedPropObject, this.activeWeaponRig, this.movingPartPhases);
      this.weaponGizmo?.update(this.activeWeaponRig, this.movingPartPhases);
    }
  }

  public setLiveOffHandStatus(status: { slipMm?: number; clamped?: string[] } | null): void {
    this.liveOffHandStatus = status;
  }

  public flipActiveCuttingEdge(): void {
    if (!this.activeWeaponRig) {
      this.host.onStatus('Load or auto-grip a weapon first to flip its cutting edge');
      return;
    }
    this.activeWeaponRig = flipWeaponCuttingEdge(this.activeWeaponRig);
    if (this.activeWeaponRig.aim) {
      this.explicitAimFrame = { ...this.activeWeaponRig.aim };
    }
    this.syncWeaponGizmo();
    this.host.onWeaponChanged?.();
    this.host.onStatus('Flipped weapon cutting edge 180° around shaft');
    this.host.onRefreshUI();
  }

  public exportWeaponRigJson(): void {
    const rigDoc =
      this.activeWeaponRig ??
      (this.lastGripResult
        ? buildWeaponRigFromGrip(this.lastGripResult.gripJson, {
            id: (this.customPropName || this.propConfig.preset || this.gripRecipeId).replace(/\.[^.]+$/, ''),
            weapon: this.customPropName || undefined,
          })
        : null);
    if (!rigDoc) {
      this.host.onStatus('Load or auto-grip a weapon first to export weapon-rig.json');
      return;
    }
    const baseName = (this.customPropName || this.propConfig.preset || rigDoc.recipe || 'weapon').replace(/\.[^.]+$/, '');
    const blob = new Blob([JSON.stringify(rigDoc, null, 2) + '\n'], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${baseName}.weapon-rig.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    this.host.onStatus(`Exported ${baseName}.weapon-rig.json`);
  }

  public detachProp(): void {
    this.weaponGizmo?.dispose();
    this.weaponGizmo = null;
    if (this.propAnchor) {
      this.propAnchor.removeFromParent();
      this.propAnchor = null;
    }
    this.propInner = null;
    this.mountedPropObject = null;
    this.mountedHuman = null;
    this.mountedModelRoot = null;
  }

  /**
   * Programmatically loads and mounts a weapon GLB URL onto the active character (Parahuman or rigged GLB)
   * with an optional `weapon-rig/1` contract or inline socket. Pass `null` to clear the mounted weapon.
   */
  public async loadWeaponFromUrl(url: string | null, opts: LoadWeaponOptions = {}): Promise<void> {
    if (!url) {
      this.explicitSocket = null;
      this.explicitAimFrame = null;
      this.propConfig = { ...this.propConfig, preset: 'none' };
      this.clearCustomProp();
      return;
    }
    const label = opts.label || url.split('/').pop() || 'Weapon';
    this.host.onStatus(`Loading weapon "${label}"...`, true);
    try {
      const res = await fetch(url);
      if (!res.ok) throw new Error(`HTTP ${res.status} fetching ${url}`);
      const buf = await res.arrayBuffer();
      const loader = new GLTFLoader();
      const gltf = await new Promise<{ scene: THREE.Group }>((resolve, reject) => {
        loader.parse(buf, '', (parsed) => resolve(parsed as { scene: THREE.Group }), reject);
      });

      let weaponRigObj: unknown = opts.weaponRig;
      if (typeof opts.weaponRig === 'string' && opts.weaponRig.trim()) {
        const wrRes = await fetch(opts.weaponRig);
        if (wrRes.ok) {
          weaponRigObj = await wrRes.json();
        }
      }

      const side: Side = opts.side ?? this.propConfig.hand ?? 'R';
      const ownWr = weaponRigObj ? parseSocketDocument(weaponRigObj, side) : null;
      const body = this.host.getHuman();
      const parsedWr = ownWr && body ? gripForHandAxes(ownWr, body.skeleton.skeleton) : ownWr;
      const parsedMeta = weaponRigObj ? parseWeaponPartsDocument(weaponRigObj, side) : null;
      const parsedSock = opts.socket ? parseSocketDocument(opts.socket, parsedWr?.side ?? side) : null;
      const muzzleOverride = parseAxisShorthand(opts.muzzleAxis) ?? undefined;
      this.movingPartPhases = {};

      this.customPropScene = gltf.scene;
      this.customPropName = label;
      this.pickPointLocal = null;
      this.seatFlip = false;
      this.seatRollDeg = 0;
      this.seatPitchDeg = 0;
      this.seatDepthMm = 0;
      this.fingerTweaks = {};
      this.propConfig = {
        ...defaultFpsPropConfig('rifle'),
        ...this.propConfig,
        preset: 'rifle',
        hand: parsedSock?.side ?? parsedWr?.side ?? side,
      };
      this.gripRecipeId = opts.recipe ?? parsedMeta?.recipe ?? parsedWr?.recipe ?? 'rifle';
      this.lastGripResult = null;
      this.activeWeaponRig = null;
      this.mountFit = null;

      let resolvedSocket: SocketLocalTransform | null = parsedSock?.socket ?? parsedWr?.socket ?? null;
      let aimFrame: WeaponAimFrame | null = parsedWr?.aim ?? parsedSock?.aim ?? null;
      if (!aimFrame) {
        aimFrame = inferWeaponAimFromObject(gltf.scene, muzzleOverride);
      } else if (muzzleOverride) {
        aimFrame = { ...aimFrame, axis: [...muzzleOverride] };
      }
      this.explicitAimFrame = aimFrame;
      const autoMoving = detectCandidateMovingParts(gltf.scene, aimFrame);
      const mergedMoving = { ...autoMoving, ...(parsedMeta?.movingParts ?? {}) };

      if (resolvedSocket) {
        this.explicitSocket = resolvedSocket;
        this.activeWeaponRig =
          weaponRigObj && typeof weaponRigObj === 'object' && (weaponRigObj as Record<string, unknown>).schema === WEAPON_RIG_SCHEMA
            ? {
                ...(weaponRigObj as WeaponRigSpec),
                ...(Object.keys(mergedMoving).length > 0 ? { movingParts: mergedMoving } : {}),
              }
            : {
                schema: WEAPON_RIG_SCHEMA,
                id: label.replace(/\.[^.]+$/, ''),
                weapon: label,
                recipe: opts.recipe ?? parsedWr?.recipe ?? this.gripRecipeId,
                side: this.propConfig.hand,
                socket: resolvedSocket,
                aim: aimFrame,
                offHandSocket: parsedWr?.offHandSocket,
                offHandGrip: parsedWr?.offHandGrip,
                parts: parsedMeta?.parts,
                ...(Object.keys(mergedMoving).length > 0 ? { movingParts: mergedMoving } : {}),
              };
      } else {
        this.explicitSocket = null;
        this.activeWeaponRig = {
          schema: WEAPON_RIG_SCHEMA, id: label.replace(/\.[^.]+$/, ''), weapon: label,
          recipe: this.gripRecipeId, side: this.propConfig.hand, parts: parsedMeta?.parts,
          movingParts: mergedMoving, sightLine: parsedMeta?.sightLine,
        };
      }
      // An explicit game socket remains authoritative. A rig with an authored grip
      // describes the *weapon* and can be fitted afresh for every body.
      if (!parsedSock && opts.autoGrip !== false &&
          (!resolvedSocket || parsedMeta?.parts?.primaryGrip || opts.autoGrip === true)) {
        this.mountFit = { source: this.activeWeaponRig, muzzleOverride };
      }
      this.syncMountedProp();
      this.host.onWeaponChanged?.();
      this.host.onStatus(`Mounted weapon "${label}"`);
      this.host.onRefreshUI();
    } catch (err) {
      this.host.onStatus(`Weapon load failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  public async loadCustomPropGlb(file: File): Promise<void> {
    this.host.onStatus(`Loading weapon GLB "${file.name}"...`, true);
    try {
      const buf = await file.arrayBuffer();
      const loader = new GLTFLoader();
      const gltf = await new Promise<{ scene: THREE.Group }>((resolve, reject) => {
        loader.parse(buf, '', (res) => resolve(res as { scene: THREE.Group }), reject);
      });
      this.customPropScene = gltf.scene;
      this.customPropName = file.name;
      this.mountFit = null;
      this.explicitSocket = null;
      this.activeWeaponRig = null;
      this.explicitAimFrame = null;
      this.pickPointLocal = null;
      this.seatFlip = false;
      this.seatRollDeg = 0;
      this.seatPitchDeg = 0;
      this.seatDepthMm = 0;
      this.fingerTweaks = {};
      if (this.propConfig.preset === 'none') {
        this.propConfig = { ...defaultFpsPropConfig('sword'), preset: 'sword', hand: this.propConfig.hand };
      }
      this.syncMountedProp();
      // Immediately run auto-seat & contact grip on freshly dropped weapon GLB
      this.runAutoGrip(true);
    } catch (err) {
      this.host.onStatus(`Prop GLB load failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  public clearCustomProp(): void {
    this.customPropScene = null;
    this.mountFit = null;
    this.activeWeaponRig = null;
    this.explicitAimFrame = null;
    this.explicitSocket = null;
    this.customPropName = '';
    this.pickPointLocal = null;
    this.lastGripResult = null;
    this.syncMountedProp();
    this.host.onRefreshUI();
  }

  /**
   * Handles a viewport pointer click when `pickHandleActive` is enabled: raycasts against the
   * mounted weapon mesh, converts the hit point into prop-local coordinates, and re-runs Auto-Grip.
   * Returns true if the click was consumed.
   */
  public handleViewportClick(event: MouseEvent, camera: THREE.Camera): boolean {
    if (!this.pickHandleActive || !this.propInner) return false;
    const rect = this.host.viewportEl.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return false;
    const ndc = new THREE.Vector2(
      ((event.clientX - rect.left) / rect.width) * 2 - 1,
      -((event.clientY - rect.top) / rect.height) * 2 + 1,
    );
    const raycaster = new THREE.Raycaster();
    raycaster.setFromCamera(ndc, camera);
    this.propInner.updateMatrixWorld(true);
    const hits = raycaster.intersectObject(this.propInner, true);
    if (!hits.length) {
      this.host.onStatus('Pick Handle: click directly on the weapon handle in the 3D viewport');
      return true;
    }
    const localPt = this.propInner.worldToLocal(hits[0].point.clone());
    this.pickPointLocal = [
      Math.round(localPt.x * 10000) / 10000,
      Math.round(localPt.y * 10000) / 10000,
      Math.round(localPt.z * 10000) / 10000,
    ];
    this.pickHandleActive = false;
    this.runAutoGrip(true);
    return true;
  }

  /**
   * Runs handle detection + palm-line auto-seating + contact-driven per-phalanx finger closing
   * on the active Parahuman's `propConfig.hand`, mounts the seated weapon, applies the solved
   * finger pose live, and saves it into `spec.handGrips[side]` so playback & baking keep it.
   */
  public runAutoGrip(autoSeat = true): GripSolveResult | null {
    const human = this.host.getHuman();
    if (!human) {
      this.host.onStatus('Load a Parahuman character first to run Auto-Grip');
      return null;
    }
    const recipe = GRIP_RECIPES[this.gripRecipeId] ?? GRIP_RECIPES.sword;
    const side = recipe.kind === 'empty' ? this.gripHand : this.propConfig.hand;

    // Build/obtain unposed prop geometry in prop-local space
    let propObj: THREE.Object3D | null = null;
    if (recipe.kind === 'weapon') {
      if (this.customPropScene) {
        propObj = this.customPropScene;
      } else if (this.propConfig.preset !== 'none') {
        propObj = buildFpsWeaponProxy(this.propConfig);
      }
    }

    const manual = this.pickPointLocal || this.seatFlip || this.seatPitchDeg || this.seatRollDeg ||
      this.seatDepthMm || this.seatStopRule !== 'auto' || Object.keys(this.fingerTweaks).length;
    // Hints and nudges still end in the surface fit. Only hand-set finger angles replace it, and only a depth or
    // pitch nudge holds the wrist where it was put: the fit would undo those.
    const ownFingers = Object.keys(this.fingerTweaks).length > 0;
    const source = this.mountFit?.source;
    const res = solveContactDrivenGrip(human.root, human.skeleton.skeleton, side, propObj, {
      weaponScale: socketScale(this.explicitSocket ?? this.activeWeaponRig?.socket),
      refineSurface: autoSeat && !ownFingers,
      lockWrist: Boolean(this.seatDepthMm || this.seatPitchDeg),
      seedMount: autoSeat && !manual && source?.side === side && source.recipe === this.gripRecipeId &&
        'palmFrame' in source ? source.palmFrame : undefined,
      recipe: this.gripRecipeId,
      autoSeat,
      pickPointLocal: this.pickPointLocal ?? undefined,
      weaponParts: this.activeWeaponRig?.parts,
      triggerPart: this.activeWeaponRig?.movingParts?.trigger,
      seat: {
        flip: this.seatFlip,
        rollDeg: this.seatRollDeg,
        pitchDeg: this.seatPitchDeg,
        depthBiasM: this.seatDepthMm / 1000,
        stopRule: this.seatStopRule === 'auto' ? undefined : this.seatStopRule,
      },
      existingMount: this.propConfig,
      tweaks: this.fingerTweaks,
      applyToSkeleton: true,
    });
    this.lastGripResult = res;
    if (propObj) {
      const autoMoving = detectCandidateMovingParts(
        propObj,
        res.handle ? aimFrameFromHandle(res.handle, this.gripRecipeId) : undefined,
      );
      const mergedMoving = { ...autoMoving, ...(this.activeWeaponRig?.movingParts ?? {}) };
      const builtRig = buildWeaponRigFromGrip(res.gripJson, {
        id: (this.customPropName || this.propConfig.preset || this.gripRecipeId).replace(/\.[^.]+$/, ''),
        weapon: this.customPropName || undefined,
        parts: this.activeWeaponRig?.parts,
        movingParts: Object.keys(mergedMoving).length > 0 ? mergedMoving : undefined,
      });
      this.activeWeaponRig = builtRig;
      this.explicitSocket = builtRig.socket;
      this.explicitAimFrame = { ...builtRig.aim };
    }

    if (res.mount) {
      this.propConfig = {
        ...this.propConfig,
        gripOffset: res.mount.gripOffset,
        gripRotationDeg: res.mount.gripRotationDeg,
        offHandSocket: res.mount.offHandSocket,
        tipOffset: res.mount.tipOffset,
      };
      this.syncMountedProp();
    }

    // Persist solved per-phalanx finger pose in active MotionSpec (and update scalar controls)
    const spec = this.host.getActiveSpec();
    if (spec) {
      this.host.setActiveSpec({
        ...spec,
        handGrips: { ...(spec.handGrips ?? {}), [side]: res.handPose },
      });
    }
    applySolvedHandGripPose(human.skeleton.skeleton, res.handPose);
    human.root.updateMatrixWorld(true);

    const src = res.handle ? ` · ${res.handle.source} (${Math.round(res.handle.confidence * 100)}%)` : '';
    const missTxt = res.missedFingers.length ? ` · missed: ${res.missedFingers.join(', ')}` : ' · all wrap fingers seated';
    this.host.onWeaponChanged?.();
    this.host.onStatus(`Auto-Grip (${recipe.label}): fit ${res.score}/100${missTxt}${src}`);
    this.host.onRefreshUI();
    return res;
  }

  public clearSolvedGrip(): void {
    const spec = this.host.getActiveSpec();
    const side = this.propConfig.hand;
    if (spec?.handGrips && spec.handGrips[side]) {
      const nextGrips = { ...spec.handGrips };
      delete nextGrips[side];
      this.host.setActiveSpec({
        ...spec,
        handGrips: Object.keys(nextGrips).length ? nextGrips : undefined,
      });
    }
    this.lastGripResult = null;
    this.fingerTweaks = {};
    this.host.onStatus(`Cleared contact-solved grip on ${side} hand`);
    this.host.onRefreshUI();
  }

  public exportGripJson(): void {
    const res = this.lastGripResult ?? this.runAutoGrip(false);
    if (!res) return;
    const baseName = (this.customPropName || this.propConfig.preset || res.recipe).replace(/\.[^.]+$/, '');
    const blob = new Blob([JSON.stringify(res.gripJson, null, 2) + '\n'], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${baseName}.${res.side.toLowerCase()}.grip.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    this.host.onStatus(`Exported ${a.download}`);
  }

  /**
   * Renders the main 3rd-person orbit camera AND (when enabled) the locked 16:9 FPS game viewport
   * inside the same WebGLRenderer pass using scissor/viewport regions, then draws the 2D HUD overlay.
   */
  public renderWithViewport(
    renderer: THREE.WebGLRenderer,
    scene: THREE.Scene,
    mainCamera: THREE.PerspectiveCamera,
    viewportW: number,
    viewportH: number,
  ): void {
    this.weaponKeys.tick();
    const w = Math.max(1, Math.floor(viewportW));
    const h = Math.max(1, Math.floor(viewportH));
    // Keep renderer logical size in exact sync with viewport CSS pixels so scissor/viewport
    // rectangles align 1:1 with the 2D HUD overlay across HiDPI displays and resizes.
    const curSize = renderer.getSize(new THREE.Vector2());
    if (Math.round(curSize.x) !== w || Math.round(curSize.y) !== h) {
      renderer.setSize(w, h, false);
    }
    const human = this.host.getHuman();
    const modelRoot = human ? human.root : (this.host.getActiveModelRoot?.() ?? null);
    if (modelRoot && this.mountedModelRoot !== modelRoot && (this.propConfig.preset !== 'none' || this.customPropScene)) {
      this.syncMountedProp();
    }

    if (this.viewportMode === 'off' || !modelRoot) {
      renderer.setScissorTest(false);
      renderer.setViewport(0, 0, w, h);
      if (mainCamera.aspect !== w / h) {
        mainCamera.aspect = w / h;
        mainCamera.updateProjectionMatrix();
      }
      renderer.render(scene, mainCamera);
      if (this.hudCtx) {
        this.hudCtx.clearRect(0, 0, this.hudCanvas.width, this.hudCanvas.height);
      }
      return;
    }

    // Update FPS camera from Parahuman or external rigged character eye anchor + FpsCameraConfig (honors eyeHeightM + fpsOffset!)
    const rig = this.host.getControlRig();
    let eyeRest: THREE.Vector3;
    if (human) {
      eyeRest = human.getEyeAnchorRest(new THREE.Vector3());
    } else {
      let headBone: THREE.Object3D | null = null;
      modelRoot.traverse((o) => {
        if (!headBone && /^(head|mixamorig:?Head)$/i.test(o.name)) headBone = o;
      });
      if (headBone) {
        const hp = (headBone as THREE.Object3D).getWorldPosition(new THREE.Vector3());
        eyeRest = new THREE.Vector3(hp.x, hp.y + 0.06, hp.z + 0.08);
      } else {
        eyeRest = new THREE.Vector3(0, this.cameraConfig.eyeHeightM ?? 1.56, 0.08);
      }
    }
    const eyeModel = resolveFpsEyePositionFromBase(eyeRest, this.cameraConfig);
    // The editor stands an imported model on its own bounding box, so the game's exact eye point has to move with it.
    // An eye guessed from the posed head is already in the world.
    const eyeRoot = human ? human.root : this.cameraConfig.eyeAnchorM ? modelRoot : null;
    const eyeWorld = eyeModel.clone();
    if (eyeRoot) eyeWorld.applyMatrix4(eyeRoot.matrixWorld);
    const { forward, up } = fpsCameraBasis(this.cameraConfig);
    const targetWorld = eyeWorld.clone().add(forward);

    this.fpsCamera.fov = this.cameraConfig.fovDeg;
    this.fpsCamera.near = this.cameraConfig.nearM;
    this.fpsCamera.far = this.cameraConfig.farM;
    this.fpsCamera.position.copy(eyeWorld);
    this.fpsCamera.up.copy(up);
    this.fpsCamera.lookAt(targetWorld);

    // Compute CSS-pixel rectangle for the FPS 16:9 lens
    let fpsRect = { x: 0, y: 0, w, h };

    if (this.viewportMode === 'fullscreen') {
      const boxH = Math.min(h, Math.round(w / this.cameraConfig.aspect));
      const boxW = Math.round(boxH * this.cameraConfig.aspect);
      fpsRect = { x: Math.floor((w - boxW) / 2), y: Math.floor((h - boxH) / 2), w: boxW, h: boxH };

      renderer.setScissorTest(false);
      renderer.setViewport(0, 0, w, h);
      renderer.clear();
      renderer.setScissorTest(true);
      const glY = h - (fpsRect.y + fpsRect.h);
      renderer.setViewport(fpsRect.x, glY, fpsRect.w, fpsRect.h);
      renderer.setScissor(fpsRect.x, glY, fpsRect.w, fpsRect.h);
      this.fpsCamera.aspect = fpsRect.w / Math.max(1, fpsRect.h);
      this.fpsCamera.updateProjectionMatrix();
      renderer.render(scene, this.fpsCamera);
      renderer.setScissorTest(false);
    } else if (this.viewportMode === 'split') {
      const halfW = Math.max(1, Math.floor(w / 2));
      const rightW = Math.max(1, w - halfW);

      // Left half: free-orbit 3rd-person camera
      renderer.setScissorTest(true);
      renderer.setViewport(0, 0, halfW, h);
      renderer.setScissor(0, 0, halfW, h);
      mainCamera.aspect = halfW / h;
      mainCamera.updateProjectionMatrix();
      renderer.render(scene, mainCamera);

      // Right half: letterboxed 16:9 FPS game lens
      const boxH = Math.max(1, Math.min(h - 16, Math.round((rightW - 16) / this.cameraConfig.aspect)));
      const boxW = Math.max(1, Math.round(boxH * this.cameraConfig.aspect));
      fpsRect = {
        x: halfW + Math.floor((rightW - boxW) / 2),
        y: Math.floor((h - boxH) / 2),
        w: boxW,
        h: boxH,
      };
      // Clear right half backdrop first
      renderer.setViewport(halfW, 0, rightW, h);
      renderer.setScissor(halfW, 0, rightW, h);
      renderer.clear();

      const glY = h - (fpsRect.y + fpsRect.h);
      renderer.setViewport(fpsRect.x, glY, fpsRect.w, fpsRect.h);
      renderer.setScissor(fpsRect.x, glY, fpsRect.w, fpsRect.h);
      renderer.clear();
      this.fpsCamera.aspect = fpsRect.w / Math.max(1, fpsRect.h);
      this.fpsCamera.updateProjectionMatrix();
      renderer.render(scene, this.fpsCamera);
      renderer.setScissorTest(false);
    } else {
      // PiP mode: full 3rd-person orbit + bottom-right 16:9 FPS PiP window
      renderer.setScissorTest(false);
      renderer.setViewport(0, 0, w, h);
      mainCamera.aspect = w / h;
      mainCamera.updateProjectionMatrix();
      renderer.render(scene, mainCamera);

      const pad = 12;
      const maxPipW = Math.max(1, w - pad * 2);
      const pipW = Math.min(maxPipW, Math.max(200, Math.min(Math.round(w * 0.36), 440)));
      const pipH = Math.min(Math.max(1, h - pad * 2), Math.max(112, Math.round(pipW / this.cameraConfig.aspect)));
      fpsRect = { x: Math.max(0, w - pipW - pad), y: Math.max(0, h - pipH - pad), w: pipW, h: pipH };
      const glY = h - (fpsRect.y + fpsRect.h);

      renderer.setScissorTest(true);
      renderer.setViewport(fpsRect.x, glY, fpsRect.w, fpsRect.h);
      renderer.setScissor(fpsRect.x, glY, fpsRect.w, fpsRect.h);
      renderer.clear();
      this.fpsCamera.aspect = fpsRect.w / Math.max(1, fpsRect.h);
      this.fpsCamera.updateProjectionMatrix();
      renderer.render(scene, this.fpsCamera);
      renderer.setScissorTest(false);
    }

    this.lensRect = fpsRect;
    this.drawHudOverlay(w, h, fpsRect, rig, eyeWorld);
  }

  private drawHudOverlay(
    w: number,
    h: number,
    rect: { x: number; y: number; w: number; h: number },
    rig: ControlRig | null,
    eyeWorld: THREE.Vector3,
  ): void {
    const ctx = this.hudCtx;
    if (!ctx) return;
    if (this.hudCanvas.width !== w || this.hudCanvas.height !== h) {
      this.hudCanvas.width = w;
      this.hudCanvas.height = h;
    }
    ctx.clearRect(0, 0, w, h);

    // Split divider line
    if (this.viewportMode === 'split') {
      ctx.strokeStyle = 'rgba(255,255,255,0.18)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(Math.floor(w / 2) + 0.5, 0);
      ctx.lineTo(Math.floor(w / 2) + 0.5, h);
      ctx.stroke();
    }

    // 16:9 frame border
    ctx.strokeStyle = 'rgba(99, 179, 237, 0.78)';
    ctx.lineWidth = 1.5;
    ctx.strokeRect(rect.x + 0.5, rect.y + 0.5, rect.w - 1, rect.h - 1);

    // Dashed safe-zone guide (10% inset)
    if (this.cameraConfig.safeZone) {
      const sx = Math.round(rect.w * 0.1);
      const sy = Math.round(rect.h * 0.1);
      ctx.save();
      ctx.setLineDash([4, 4]);
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.25)';
      ctx.lineWidth = 1;
      ctx.strokeRect(rect.x + sx + 0.5, rect.y + sy + 0.5, rect.w - sx * 2 - 1, rect.h - sy * 2 - 1);
      ctx.restore();
    }

    // Weapon-tip arc overlay (from last FPS validation)
    if (this.lastValidation?.weaponArc && this.lastValidation.weaponArc.length > 1) {
      ctx.save();
      ctx.strokeStyle = 'rgba(251, 191, 36, 0.85)';
      ctx.lineWidth = 2;
      ctx.beginPath();
      let started = false;
      for (const pt of this.lastValidation.weaponArc) {
        const px = rect.x + (pt.ndcX * 0.5 + 0.5) * rect.w;
        const py = rect.y + (0.5 - pt.ndcY * 0.5) * rect.h;
        if (!started) {
          ctx.moveTo(px, py);
          started = true;
        } else {
          ctx.lineTo(px, py);
        }
      }
      ctx.stroke();
      ctx.restore();
    }

    this.weaponKeys.draw(ctx, rect);

    // Center crosshair reticle
    if (this.cameraConfig.crosshair) {
      const cx = rect.x + rect.w * 0.5;
      const cy = rect.y + rect.h * 0.5;
      ctx.strokeStyle = 'rgba(110, 231, 183, 0.9)';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(cx - 9, cy);
      ctx.lineTo(cx - 3, cy);
      ctx.moveTo(cx + 3, cy);
      ctx.lineTo(cx + 9, cy);
      ctx.moveTo(cx, cy - 9);
      ctx.lineTo(cx, cy - 3);
      ctx.moveTo(cx, cy + 3);
      ctx.lineTo(cx, cy + 9);
      ctx.stroke();
    }

    // Top badge + live clearance/bearing & 2H IK slip HUD
    const slipMm = this.liveOffHandStatus?.slipMm;
    const hasSlip = slipMm !== undefined && slipMm > 20;
    const severeSlip = slipMm !== undefined && slipMm > 45;
    ctx.fillStyle = severeSlip
      ? 'rgba(185, 28, 28, 0.88)'
      : hasSlip
        ? 'rgba(180, 83, 9, 0.88)'
        : 'rgba(13, 17, 23, 0.78)';
    ctx.fillRect(rect.x + 1, rect.y + 1, rect.w - 2, 18);
    ctx.font = '11px monospace';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = hasSlip ? '#fef08a' : '#93c5fd';
    const ikBadge =
      slipMm !== undefined
        ? hasSlip
          ? ` · 2H SLIP ${slipMm.toFixed(0)}mm${this.liveOffHandStatus?.clamped?.length ? ` (${this.liveOffHandStatus.clamped[0]})` : ''}`
          : ` · 2H Lock ${slipMm.toFixed(0)}mm`
        : '';
    ctx.fillText(
      `FPS ${this.cameraConfig.fovDeg}° 16:9 · near ${(this.cameraConfig.nearM * 100).toFixed(0)}cm${ikBadge}`,
      rect.x + 6,
      rect.y + 10,
      rect.w - 12,
    );

    // Live barrel aim diamond + aim yaw/pitch/roll HUD when a weapon is mounted
    const aimFrame = this.explicitAimFrame ?? (this.propConfig.preset !== 'none' ? defaultWeaponAimFrame(this.propConfig.preset) : null);
    let aimText = '';
    let aimOk = true;
    if (this.mountedPropObject && aimFrame) {
      this.mountedPropObject.updateMatrixWorld(true);
      const aim = inspectWeaponAim(this.mountedPropObject, aimFrame, eyeWorld, this.cameraConfig);
      aimOk = Math.abs(aim.aimYawDeg) <= 10 && Math.abs(aim.aimPitchDeg) <= 10 && Math.abs(aim.rollDeg) <= 15;
      const sx = (v: number) => (v >= 0 ? `+${v.toFixed(1)}` : v.toFixed(1));
      aimText = `aim ${sx(aim.aimYawDeg)}°/${sx(aim.aimPitchDeg)}° · roll ${sx(aim.rollDeg)}°`;
      if (aim.farPointOnScreen && aim.farPointNdc) {
        const ax = rect.x + (aim.farPointNdc[0] * 0.5 + 0.5) * rect.w;
        const ay = rect.y + (0.5 - aim.farPointNdc[1] * 0.5) * rect.h;
        if (ax >= rect.x && ax <= rect.x + rect.w && ay >= rect.y && ay <= rect.y + rect.h) {
          ctx.save();
          ctx.strokeStyle = aimOk ? 'rgba(45, 212, 191, 0.95)' : 'rgba(251, 146, 60, 0.95)';
          ctx.lineWidth = 1.5;
          ctx.beginPath();
          ctx.moveTo(ax, ay - 6);
          ctx.lineTo(ax + 6, ay);
          ctx.lineTo(ax, ay + 6);
          ctx.lineTo(ax - 6, ay);
          ctx.closePath();
          ctx.stroke();
          ctx.restore();
        }
      }
    }

    if (rig) {
      const snap = inspectFpsPose(rig, {
        camera: this.cameraConfig,
        eyeAnchorRest: eyeWorld,
        prop: this.propConfig.preset !== 'none' ? this.propConfig : undefined,
      });
      const color = snap.nearClipped || !aimOk ? '#f87171' : snap.proximityWarn ? '#fbbf24' : '#6ee7b7';
      ctx.fillStyle = 'rgba(13, 17, 23, 0.78)';
      ctx.fillRect(rect.x + 1, rect.y + rect.h - 19, rect.w - 2, 18);
      ctx.fillStyle = color;
      const rTxt = `R(${snap.handR.bearingRightDeg.toFixed(0)}°,${snap.handR.bearingUpDeg.toFixed(0)}°)`;
      const lTxt = `L(${snap.handL.bearingRightDeg.toFixed(0)}°,${snap.handL.bearingUpDeg.toFixed(0)}°)`;
      const obs = snap.crosshairObstructed ? ' · XHAIR!' : '';
      const prefix = aimText ? `${aimText} · ` : '';
      ctx.fillText(
        `${prefix}clr ${(snap.minClearanceM * 100).toFixed(1)}cm(${snap.minClearancePart}) ${rTxt} ${lTxt}${obs}`,
        rect.x + 6,
        rect.y + rect.h - 10,
        rect.w - 12,
      );
    } else if (aimText) {
      ctx.fillStyle = aimOk ? 'rgba(13, 17, 23, 0.78)' : 'rgba(127, 29, 29, 0.84)';
      ctx.fillRect(rect.x + 1, rect.y + rect.h - 19, rect.w - 2, 18);
      ctx.fillStyle = aimOk ? '#6ee7b7' : '#fca5a5';
      ctx.fillText(aimText, rect.x + 6, rect.y + rect.h - 10, rect.w - 12);
    }
  }

  /** Solves camera-space hand position into range-limited arm controls and applies to Author rig. */
  public applyCameraSpaceHandAim(keyframe = false): void {
    const rig = this.host.getControlRig();
    const human = this.host.getHuman();
    const vals = this.host.getCurrentAuthorValues();
    if (!rig || !human || !vals) {
      this.host.onStatus('Load a Parahuman character first to use FPS camera-space aiming');
      return;
    }
    const res = solveHandToCameraBearing(
      rig,
      this.aimHand,
      this.aimBearingRightDeg,
      this.aimBearingUpDeg,
      this.aimReachM,
      vals,
      this.cameraConfig,
      human.getEyeAnchorRest(),
    );
    this.host.applyAuthorControls(res.controls, keyframe);
    this.host.onStatus(
      `FPS aim ${this.aimHand}: err ${res.errorMm}mm · elbow clearance ${(res.eyeClearanceM * 100).toFixed(1)}cm`,
    );
  }

  /** Applies a named Hand Grip Preset to `gripHand` (clears solved per-phalanx grip on that side). */
  public applyGripPreset(presetId: HandGripPresetId, keyframe = false): void {
    const spec = this.host.getActiveSpec();
    if (spec?.handGrips && spec.handGrips[this.gripHand]) {
      const nextGrips = { ...spec.handGrips };
      delete nextGrips[this.gripHand];
      this.host.setActiveSpec({
        ...spec,
        handGrips: Object.keys(nextGrips).length ? nextGrips : undefined,
      });
    }
    const patch = handGripControls(this.gripHand, presetId);
    this.host.applyAuthorControls(patch, keyframe);
    this.host.onStatus(`Applied "${HAND_GRIP_PRESETS[presetId].label}" grip to ${this.gripHand} hand`);
  }

  /** Solves 2-bone off-hand socket lock on the current pose. */
  public solveOffHandCurrentPose(keyframe = false): void {
    const rig = this.host.getControlRig();
    const human = this.host.getHuman();
    const vals = this.host.getCurrentAuthorValues();
    if (!rig || !human || !vals) {
      this.host.onStatus('Load a Parahuman character first');
      return;
    }
    if (this.propConfig.preset === 'none' && !this.customPropScene) {
      this.host.onStatus('Mount a weapon proxy or GLB first to lock the off-hand');
      return;
    }
    const res = solveOffHandSocketLockPose(rig, this.propConfig, vals, this.cameraConfig, human.getEyeAnchorRest());
    this.host.applyAuthorControls(res.controls, keyframe);
    this.host.onStatus(`Off-hand locked to socket (err ${res.errorMm}mm, clearance ${(res.eyeClearanceM * 100).toFixed(1)}cm)`);
  }

  /** Bakes 2-bone off-hand socket lock across every frame of the active authored MotionSpec. */
  public bakeOffHandLockAcrossClip(): void {
    const rig = this.host.getControlRig();
    const human = this.host.getHuman();
    const spec = this.host.getActiveSpec();
    if (!rig || !human || !spec) {
      this.host.onStatus('Load a Parahuman character & active motion spec first');
      return;
    }
    if (this.propConfig.preset === 'none' && !this.customPropScene) {
      this.host.onStatus('Mount a weapon proxy or GLB first');
      return;
    }
    const compiled = compileMotion(spec, rig);
    if (compiled.errors.length) {
      this.host.onStatus(`Fix spec errors first: ${compiled.errors[0]}`);
      return;
    }
    const offSide: Side = this.propConfig.hand === 'R' ? 'L' : 'R';
    const armKeys = [`${offSide}.arm.raise`, `${offSide}.arm.direction`, `${offSide}.arm.twist`, `${offSide}.elbow.bend`];
    const times = frameTimes(compiled);
    const series: Record<string, number[]> = {};
    for (const k of armKeys) series[k] = [];
    const eyeRest = human.getEyeAnchorRest();
    let maxErr = 0;

    rig.reset();
    for (const t of times) {
      const raw = evaluateMotionAt(compiled, t);
      const { values } = rig.apply(raw, raw);
      const ik = solveOffHandSocketLockPose(rig, this.propConfig, values, this.cameraConfig, eyeRest);
      maxErr = Math.max(maxErr, ik.errorMm);
      for (const k of armKeys) series[k].push(ik.controls[k] ?? values[k] ?? 0);
    }
    rig.reset();

    const filteredLayers = spec.layers.filter((l) => !('track' in l && armKeys.includes(l.track)));
    for (const k of armKeys) {
      filteredLayers.push({
        track: k,
        keys: simplifyTrack(times, series[k], 1.2),
        ease: 'linear',
        label: `Off-hand lock (${offSide})`,
      });
    }
    this.host.setActiveSpec({ ...spec, layers: filteredLayers });
    this.host.onStatus(`Baked ${offSide} off-hand socket lock across ${times.length} frames (max err ${maxErr.toFixed(1)}mm)`);
    this.host.onRefreshUI();
  }

  /** Runs camera-space FPS staging on the active MotionSpec. */
  public stageActiveSpecForFps(): void {
    const rig = this.host.getControlRig();
    const human = this.host.getHuman();
    const spec = this.host.getActiveSpec();
    if (!rig || !human || !spec) {
      this.host.onStatus('Load a Parahuman character & motion spec first');
      return;
    }
    this.host.onStatus('Staging clip into FPS camera space...', true);
    try {
      const staged = stageMotionSpecForFps(spec, rig, {
        camera: this.cameraConfig,
        eyeAnchorRest: human.getEyeAnchorRest(),
        gain: this.stageGain,
        rightAnchor: [16, -13, this.stageReachM],
        leftAnchor: [-18, -14, this.stageReachM],
        minElbowClearanceM: this.stageClearanceM,
        lockOffHandProp: this.offHandLockLive && this.propConfig.preset !== 'none' ? this.propConfig : undefined,
      });
      this.host.setActiveSpec(staged.spec);
      this.runValidation();
      this.host.onStatus(
        `FPS staged: ${staged.stats.activeTracks} tracks · min elbow clearance ${(staged.stats.minElbowClearanceM * 100).toFixed(1)}cm`,
      );
      this.host.onRefreshUI();
    } catch (err) {
      this.host.onStatus(`FPS stage failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** Runs full per-frame FPS camera-clearance & framing validation on the active MotionSpec. */
  public runValidation(): FpsValidationReport | null {
    const rig = this.host.getControlRig();
    const human = this.host.getHuman();
    const spec = this.host.getActiveSpec();
    if (!rig || !human || !spec) return null;
    this.lastValidation = validateFpsMotion(spec, rig, {
      camera: this.cameraConfig,
      eyeAnchorRest: human.getEyeAnchorRest(),
      prop: this.propConfig.preset !== 'none' ? this.propConfig : undefined,
    });
    this.host.onRefreshUI();
    return this.lastValidation;
  }

  /** Renders the interactive FPS Authoring Lab controls into `containerEl`. */
  public renderPanel(containerEl: HTMLElement): void {
    const human = this.host.getHuman();
    const spec = this.host.getActiveSpec();
    const marks: MotionClipMarks = spec?.marks ?? {};
    const events = spec?.events ?? [];
    const val = this.lastValidation;
    const tNow = this.host.getCurrentTime();

    const modeBtn = (m: FpsViewportMode, label: string) =>
      `<button type="button" class="as-ed-btn ${this.viewportMode === m ? 'active' : ''}" data-fps-vp="${m}" style="font-size:11px;padding:3px 7px;">${label}</button>`;

    const markRow = (k: keyof MotionClipMarks, label: string) => {
      const v = marks[k];
      return `
        <div style="display:flex;align-items:center;gap:4px;margin-top:3px;">
          <span style="width:58px;font-size:11px;color:#b8c0cc;">${label}</span>
          <input type="number" step="0.01" min="0" value="${v !== undefined ? v.toFixed(2) : ''}" placeholder="—" data-fps-mark="${k}" class="as-ed-input" style="width:66px;padding:2px 4px;font-size:11px;" />
          <button type="button" class="as-ed-btn" data-fps-mark-now="${k}" style="font-size:10px;padding:2px 6px;">Set @ ${tNow.toFixed(2)}s</button>
        </div>
      `;
    };

    const gripButtons = (Object.keys(HAND_GRIP_PRESETS) as HandGripPresetId[])
      .map(
        (id) =>
          `<button type="button" class="as-ed-btn" data-fps-grip="${id}" title="${esc(HAND_GRIP_PRESETS[id].description)}" style="font-size:10px;padding:3px 6px;">${esc(HAND_GRIP_PRESETS[id].label)}</button>`,
      )
      .join('');

    const eventRows = events
      .map(
        (ev, idx) => `
        <div style="display:flex;align-items:center;gap:4px;font-size:11px;margin-top:3px;">
          <span style="color:#93c5fd;min-width:44px;">${ev.time.toFixed(2)}s</span>
          <span style="flex:1;color:#e5e7eb;">${esc(ev.name)}</span>
          <button type="button" class="as-ed-btn" data-fps-ev-del="${idx}" style="font-size:10px;padding:1px 5px;">×</button>
        </div>`,
      )
      .join('');

    const valHtml = val
      ? `
        <div style="margin-top:6px;padding:6px 8px;border-radius:4px;background:rgba(255,255,255,0.04);font-size:11px;">
          <div style="font-weight:600;color:${val.ok ? '#6ee7b7' : '#f87171'};">
            ${val.ok ? 'PASS' : 'NEAR-PLANE CLIP'} · min clr ${(val.minClearanceM * 100).toFixed(1)}cm (${esc(val.minClearancePart)} @ ${val.minClearanceTime.toFixed(2)}s)
          </div>
          <div style="color:#b8c0cc;margin-top:2px;">
            R-Hand: ${val.handR.onScreenPct}% on-screen (${val.handR.meanBearingRightDeg}°, ${val.handR.meanBearingUpDeg}°) ·
            L-Hand: ${val.handL.onScreenPct}% on-screen (${val.handL.meanBearingRightDeg}°, ${val.handL.meanBearingUpDeg}°)
          </div>
          ${val.issues.map((i) => `<div style="color:${i.severity === 'error' ? '#f87171' : '#fbbf24'};margin-top:2px;">• ${esc(i.message)}</div>`).join('')}
        </div>`
      : '';

    const gripRes = this.lastGripResult;
    const lowConf = Boolean(gripRes?.handle && gripRes.handle.confidence < 0.55);
    const fingersToTweak: GripFingerName[] = this.showAllFingerTweaks
      ? [...GRIP_FINGER_NAMES]
      : (gripRes?.missedFingers ?? []);

    const gripRecipeOptions = (Object.keys(GRIP_RECIPES) as GripRecipeId[])
      .map((id) => `<option value="${id}" ${this.gripRecipeId === id ? 'selected' : ''}>${esc(GRIP_RECIPES[id].label)}</option>`)
      .join('');

    const gripStatusHtml = gripRes
      ? `
        <div style="margin-top:6px;padding:6px 8px;border-radius:4px;background:rgba(255,255,255,0.04);font-size:11px;">
          <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
            <span style="font-weight:600;color:${gripRes.score >= 80 ? '#6ee7b7' : gripRes.score >= 55 ? '#fbbf24' : '#f87171'};">
              Fit ${gripRes.score}/100
            </span>
            <span style="color:#b8c0cc;">${gripRes.touchingCount}/5 contact · pen ${gripRes.maxPenetrationMm.toFixed(1)}mm</span>
            ${gripRes.handle ? `<span style="color:${lowConf ? '#fbbf24' : '#93c5fd'};">${esc(gripRes.handle.source)} ${Math.round(gripRes.handle.confidence * 100)}%</span>` : ''}
          </div>
          <div style="display:flex;flex-wrap:wrap;gap:4px;margin-top:4px;font-size:10px;">
            ${GRIP_FINGER_NAMES.map((fn) => {
              const fr = gripRes.fingers[fn];
              const ok = !fr.missed && fr.contact !== 'none';
              const col = fr.missed ? '#f87171' : ok ? '#6ee7b7' : '#94a3b8';
              const tag = fr.minPropDistMm !== null ? `${fr.minPropDistMm.toFixed(1)}mm` : fr.contact;
              return `<span style="padding:1px 5px;border-radius:3px;background:rgba(255,255,255,0.06);color:${col};">${fn} ${ok ? '✓' : fr.missed ? '!' : '·'} ${esc(tag)}</span>`;
            }).join('')}
          </div>
          ${lowConf ? `<div style="color:#fbbf24;margin-top:4px;font-size:10px;">Ambiguous handle shape — click <b>Pick Handle</b> and click the grip in the 3D view.</div>` : ''}
          <div class="as-ed-row" style="gap:4px;margin-top:5px;">
            <button type="button" class="as-ed-btn ${this.showAllFingerTweaks ? 'active' : ''}" data-fps-grip-finetune style="font-size:10px;padding:2px 6px;">${this.showAllFingerTweaks ? 'Hide Fine-Tune' : 'Fine-Tune Fingers'}</button>
            <button type="button" class="as-ed-btn" data-fps-grip-export style="font-size:10px;padding:2px 6px;">Export grip.json</button>
            <button type="button" class="as-ed-btn" data-fps-grip-clear style="font-size:10px;padding:2px 6px;margin-left:auto;">Clear</button>
          </div>
          ${
            fingersToTweak.length > 0
              ? `<div style="margin-top:6px;padding-top:5px;border-top:1px solid rgba(255,255,255,0.08);">
                  <div style="font-size:10px;color:#b8c0cc;margin-bottom:3px;">${this.showAllFingerTweaks ? 'Per-finger offsets' : 'Missed fingers — quick adjust'}</div>
                  ${fingersToTweak
                    .map((fn) => {
                      const tw = this.fingerTweaks[fn] ?? {};
                      const c = tw.curlDeg ?? 0;
                      const s = tw.spreadDeg ?? 0;
                      return `
                        <div style="display:grid;grid-template-columns:46px 1fr 1fr;gap:4px;align-items:center;font-size:10px;margin-top:3px;">
                          <span style="color:#e5e7eb;text-transform:capitalize;">${fn}</span>
                          <label>Curl ${c >= 0 ? '+' : ''}${c}°<input type="range" min="-35" max="35" step="1" value="${c}" data-fps-tw-curl="${fn}" style="width:100%;" /></label>
                          <label>Spr ${s >= 0 ? '+' : ''}${s}°<input type="range" min="-18" max="18" step="1" value="${s}" data-fps-tw-spread="${fn}" style="width:100%;" /></label>
                        </div>`;
                    })
                    .join('')}
                </div>`
              : ''
          }
        </div>`
      : '';

    containerEl.innerHTML = `
      <div class="as-ed-section">
        <div class="as-ed-section-title">1. Game-Matched FPS Camera &amp; Viewport</div>
        ${
          !human
            ? this.host.getActiveModelRoot?.()
              ? `<div class="as-ed-meta" style="color:#6ee7b7;margin-bottom:6px;">Rigged GLB active — live FPS lens &amp; weapon socket preview.</div>`
              : `<div class="as-ed-meta" style="color:#fbbf24;margin-bottom:6px;">Load a Parahuman or rigged character first.</div>`
            : ''
        }
        <div class="as-ed-row" style="gap:4px;flex-wrap:wrap;margin-bottom:6px;">
          ${modeBtn('off', '3P Only')}
          ${modeBtn('pip', 'PiP 16:9')}
          ${modeBtn('split', 'Split 50/50')}
          ${modeBtn('fullscreen', 'FPS Full')}
        </div>
        <div class="as-ed-field-row">
          <label>FOV (°): <span data-fps-fov-lbl>${this.cameraConfig.fovDeg}</span></label>
          <input type="range" min="50" max="110" step="1" value="${this.cameraConfig.fovDeg}" data-fps-fov />
        </div>
        <div class="as-ed-field-row">
          <label>Near (cm): <span data-fps-near-lbl>${(this.cameraConfig.nearM * 100).toFixed(0)}</span></label>
          <input type="range" min="2" max="15" step="1" value="${Math.round(this.cameraConfig.nearM * 100)}" data-fps-near />
        </div>
        <div class="as-ed-field-row">
          <label>Horizon Pitch (°): <span data-fps-pitch-lbl>${this.cameraConfig.pitchDeg}</span></label>
          <input type="range" min="-25" max="25" step="1" value="${this.cameraConfig.pitchDeg}" data-fps-pitch />
        </div>
        <div class="as-ed-row" style="gap:10px;margin-top:4px;">
          <label style="font-size:11px;display:flex;align-items:center;gap:4px;">
            <input type="checkbox" ${this.cameraConfig.crosshair ? 'checked' : ''} data-fps-crosshair /> Crosshair
          </label>
          <label style="font-size:11px;display:flex;align-items:center;gap:4px;">
            <input type="checkbox" ${this.cameraConfig.safeZone ? 'checked' : ''} data-fps-safezone /> 16:9 Safe Zone
          </label>
        </div>
      </div>

      <div class="as-ed-section">
        <div class="as-ed-section-title">2. Weapon Keys</div>
        <div data-fps-weapon-keys></div>
      </div>

      <div class="as-ed-section">
        <div class="as-ed-section-title">3. Held Weapon / Prop, Auto-Seat &amp; Contact Grip</div>
        <div class="as-ed-row" style="gap:4px;flex-wrap:wrap;margin-bottom:6px;">
          <select class="as-ed-select" data-fps-prop style="flex:1;">
            ${(['none', 'sword', 'pistol', 'rifle', 'axe', 'dagger'] as FpsPropPresetId[])
              .map((p) => `<option value="${p}" ${this.propConfig.preset === p ? 'selected' : ''}>${p === 'none' ? 'No prop' : p}</option>`)
              .join('')}
          </select>
          <select class="as-ed-select" data-fps-prop-hand style="width:74px;">
            <option value="R" ${this.propConfig.hand === 'R' ? 'selected' : ''}>Right</option>
            <option value="L" ${this.propConfig.hand === 'L' ? 'selected' : ''}>Left</option>
          </select>
          <label class="as-ed-btn" style="font-size:11px;padding:3px 7px;cursor:pointer;">
            GLB…<input type="file" accept=".glb,.gltf" data-fps-prop-file style="display:none;" />
          </label>
        </div>
        ${this.customPropName ? `<div class="as-ed-meta" style="margin-bottom:4px;">Custom GLB: ${esc(this.customPropName)} <button type="button" class="as-ed-btn" data-fps-prop-clear style="font-size:10px;padding:1px 5px;">Clear</button></div>` : ''}
        <div class="as-ed-field-row">
          <label>Length (m): <span data-fps-plen-lbl>${this.propConfig.lengthM.toFixed(2)}</span></label>
          <input type="range" min="0.18" max="1.30" step="0.02" value="${this.propConfig.lengthM}" data-fps-plen />
        </div>
        <div style="margin-top:6px;padding-top:6px;border-top:1px solid rgba(255,255,255,0.08);">
          <div class="as-ed-row" style="gap:4px;margin-bottom:5px;">
            <select class="as-ed-select" data-fps-grip-recipe style="flex:1;" title="Anatomical contact-driven grip recipe">
              ${gripRecipeOptions}
            </select>
            <select class="as-ed-select" data-fps-seat-stop style="width:78px;" title="Handle seating stop">
              <option value="auto" ${this.seatStopRule === 'auto' ? 'selected' : ''}>Auto stop</option>
              <option value="guard" ${this.seatStopRule === 'guard' ? 'selected' : ''}>Guard</option>
              <option value="butt" ${this.seatStopRule === 'butt' ? 'selected' : ''}>Butt</option>
              <option value="mid" ${this.seatStopRule === 'mid' ? 'selected' : ''}>Mid-shaft</option>
              <option value="trigger" ${this.seatStopRule === 'trigger' ? 'selected' : ''}>Trigger</option>
            </select>
          </div>
          <div class="as-ed-row" style="gap:4px;flex-wrap:wrap;">
            <button type="button" class="as-ed-btn primary" data-fps-autogrip style="flex:1;font-size:11px;">Auto-Seat &amp; Grip</button>
            <button type="button" class="as-ed-btn ${this.seatFlip ? 'active' : ''}" data-fps-seat-flip style="font-size:10px;padding:3px 6px;" title="Flip weapon 180°">Flip</button>
            <button type="button" class="as-ed-btn" data-fps-seat-roll style="font-size:10px;padding:3px 6px;" title="Roll weapon +90° around handle">Roll ${this.seatRollDeg}°</button>
            <button type="button" class="as-ed-btn ${this.pickHandleActive ? 'active' : ''}" data-fps-pick-handle style="font-size:10px;padding:3px 6px;${lowConf ? 'border-color:#fbbf24;color:#fbbf24;' : ''}" title="Click the weapon handle in the 3D view">${this.pickHandleActive ? 'Click Handle…' : 'Pick Handle'}</button>
          </div>
          <div class="as-ed-field-row" style="margin-top:4px;">
            <label>Pitch (°): <span data-fps-seat-pitch-lbl>${this.seatPitchDeg}</span></label>
            <input type="range" min="-45" max="45" step="1" value="${this.seatPitchDeg}" data-fps-seat-pitch title="Forward pitch offset (+ tilts tip/barrel forward-down, - tilts nose-up)" />
          </div>
          <div class="as-ed-field-row">
            <label>Palm Depth (mm): <span data-fps-seat-depth-lbl>${this.seatDepthMm}</span></label>
            <input type="range" min="-15" max="15" step="1" value="${this.seatDepthMm}" data-fps-seat-depth title="Palm seating depth (negative seats deeper into palm/thumb-web, positive pushes toward fingertips)" />
          </div>
          <div style="margin-top:6px;padding-top:6px;border-top:1px solid rgba(255,255,255,0.08);">
            <div class="as-ed-row" style="gap:4px;flex-wrap:wrap;">
              <button type="button" class="as-ed-btn ${this.showWeaponGizmos ? 'active' : ''}" data-fps-weapon-gizmos style="font-size:10px;padding:3px 7px;" title="Show 3D cutting edge, aim, grip, reload &amp; moving-part gizmos">Weapon Gizmos</button>
              <button type="button" class="as-ed-btn" data-fps-flip-edge style="font-size:10px;padding:3px 7px;" title="Flip melee cutting edge 180° around shaft">Flip Edge 180°</button>
              <button type="button" class="as-ed-btn" data-fps-export-rig style="font-size:10px;padding:3px 7px;" title="Download weapon-rig/1 JSON with parts &amp; movingParts">Export Rig</button>
            </div>
            ${
              this.showWeaponGizmos
                ? `<div style="display:flex;flex-wrap:wrap;gap:6px;margin-top:5px;font-size:9px;color:#cbd5e1;">
                    ${WEAPON_GIZMO_LEGEND.map(
                      (item) => `<span style="display:inline-flex;align-items:center;gap:3px;"><span style="width:7px;height:7px;border-radius:50%;background:${item.color};display:inline-block;"></span>${esc(item.label)}</span>`,
                    ).join('')}
                  </div>`
                : ''
            }
            ${
              this.activeWeaponRig?.movingParts && Object.keys(this.activeWeaponRig.movingParts).length > 0
                ? `<div style="margin-top:6px;">
                    <div style="font-size:10px;color:#fb923c;margin-bottom:3px;">Moving Parts</div>
                    ${Object.entries(this.activeWeaponRig.movingParts)
                      .map(([k, mp]) => {
                        const ph = Math.round((this.movingPartPhases[k] ?? mp.rest ?? 0) * 100);
                        return `
                          <div class="as-ed-field-row" style="margin-top:2px;">
                            <label>${esc(mp.label || k)} (${mp.kind}): <span data-fps-mp-lbl="${esc(k)}">${ph}%</span></label>
                            <input type="range" min="0" max="100" step="1" value="${ph}" data-fps-mp-slider="${esc(k)}" />
                          </div>`;
                      })
                      .join('')}
                  </div>`
                : ''
            }
          </div>
          ${gripStatusHtml}
        </div>
        <div class="as-ed-row" style="gap:4px;flex-wrap:wrap;margin-top:6px;">
          <button type="button" class="as-ed-btn" data-fps-lock-pose style="font-size:11px;">Lock Off-Hand (Pose)</button>
          <button type="button" class="as-ed-btn" data-fps-lock-clip style="font-size:11px;">Bake Off-Hand Lock</button>
        </div>
      </div>

      <div class="as-ed-section">
        <div class="as-ed-section-title">4. Camera-Space Aim &amp; FPS Staging</div>
        <div class="as-ed-row" style="gap:4px;margin-bottom:4px;">
          <button type="button" class="as-ed-btn ${this.aimHand === 'R' ? 'active' : ''}" data-fps-aim-hand="R" style="font-size:11px;padding:2px 8px;">Right Hand</button>
          <button type="button" class="as-ed-btn ${this.aimHand === 'L' ? 'active' : ''}" data-fps-aim-hand="L" style="font-size:11px;padding:2px 8px;">Left Hand</button>
          <button type="button" class="as-ed-btn" data-fps-aim-key style="font-size:11px;padding:2px 8px;margin-left:auto;">Key @ ${tNow.toFixed(2)}s</button>
        </div>
        <div class="as-ed-field-row">
          <label>Bearing Right (°): <span data-fps-br-lbl>${this.aimBearingRightDeg}</span></label>
          <input type="range" min="-42" max="42" step="1" value="${this.aimBearingRightDeg}" data-fps-br />
        </div>
        <div class="as-ed-field-row">
          <label>Bearing Up (°): <span data-fps-bu-lbl>${this.aimBearingUpDeg}</span></label>
          <input type="range" min="-32" max="28" step="1" value="${this.aimBearingUpDeg}" data-fps-bu />
        </div>
        <div class="as-ed-field-row">
          <label>Reach from Eye (m): <span data-fps-reach-lbl>${this.aimReachM.toFixed(2)}</span></label>
          <input type="range" min="0.26" max="0.62" step="0.01" value="${this.aimReachM}" data-fps-reach />
        </div>
        <div class="as-ed-row" style="gap:6px;margin-top:6px;">
          <button type="button" class="as-ed-btn primary" data-fps-stage style="flex:1;font-size:11px;">FPS Stage Active Clip</button>
          <button type="button" class="as-ed-btn" data-fps-validate style="font-size:11px;">Validate FPS</button>
        </div>
        ${valHtml}
      </div>

      <div class="as-ed-section">
        <div class="as-ed-section-title">5. Hand Grip Presets &amp; Trigger Finger</div>
        <div class="as-ed-row" style="gap:4px;margin-bottom:5px;">
          <button type="button" class="as-ed-btn ${this.gripHand === 'R' ? 'active' : ''}" data-fps-grip-hand="R" style="font-size:11px;padding:2px 8px;">Right</button>
          <button type="button" class="as-ed-btn ${this.gripHand === 'L' ? 'active' : ''}" data-fps-grip-hand="L" style="font-size:11px;padding:2px 8px;">Left</button>
          <label style="font-size:11px;margin-left:auto;display:flex;align-items:center;gap:4px;" title="Omit finger tracks on bake so engine grip shaping controls digits">
            <input type="checkbox" ${spec?.keepDigitsNeutral ? 'checked' : ''} data-fps-neutral-digits /> Neutral digits on bake
          </label>
        </div>
        <div style="display:flex;flex-wrap:wrap;gap:4px;">${gripButtons}</div>
      </div>

      <div class="as-ed-section">
        <div class="as-ed-section-title">6. Phase Marks, Cues &amp; Warped Playback</div>
        ${markRow('start', 'Start')}
        ${markRow('strike', 'Strike')}
        ${markRow('recover', 'Recover')}
        ${markRow('end', 'End')}
        <div style="margin-top:6px;padding-top:6px;border-top:1px solid rgba(255,255,255,0.08);">
          <label style="font-size:11px;display:flex;align-items:center;gap:5px;font-weight:600;">
            <input type="checkbox" ${this.phaseWarpEnabled ? 'checked' : ''} data-fps-warp-en /> Phase-Warped Playback Preview
          </label>
          <div style="display:grid;grid-template-columns:1fr 1fr 1fr;gap:4px;margin-top:4px;font-size:10px;">
            <label>Windup(s)<input type="number" step="0.02" min="0.02" value="${this.phaseTiming.windup}" data-fps-warp="windup" class="as-ed-input" style="width:100%;padding:2px;font-size:11px;" /></label>
            <label>Commit(s)<input type="number" step="0.02" min="0.02" value="${this.phaseTiming.commit}" data-fps-warp="commit" class="as-ed-input" style="width:100%;padding:2px;font-size:11px;" /></label>
            <label>Recov(s)<input type="number" step="0.02" min="0.02" value="${this.phaseTiming.recovery}" data-fps-warp="recovery" class="as-ed-input" style="width:100%;padding:2px;font-size:11px;" /></label>
          </div>
        </div>
        <div style="margin-top:6px;padding-top:6px;border-top:1px solid rgba(255,255,255,0.08);">
          <div style="font-size:11px;color:#b8c0cc;margin-bottom:3px;">Event Cues (${events.length})</div>
          <div style="display:flex;gap:4px;">
            <input type="text" placeholder="Hit / MagazineOut / Cock" data-fps-ev-name class="as-ed-input" style="flex:1;padding:2px 5px;font-size:11px;" />
            <button type="button" class="as-ed-btn" data-fps-ev-add style="font-size:10px;padding:2px 7px;">+ @ ${tNow.toFixed(2)}s</button>
          </div>
          ${eventRows}
        </div>
      </div>
    `;

    this.weaponKeys.render(containerEl.querySelector<HTMLElement>('[data-fps-weapon-keys]')!);
    this.bindPanelEvents(containerEl);
  }

  private bindPanelEvents(root: HTMLElement): void {
    root.querySelectorAll<HTMLButtonElement>('[data-fps-vp]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.setViewportMode(btn.dataset.fpsVp as FpsViewportMode);
      });
    });

    const fovIn = root.querySelector<HTMLInputElement>('[data-fps-fov]');
    fovIn?.addEventListener('input', () => {
      this.cameraConfig.fovDeg = Number(fovIn.value);
      const lbl = root.querySelector('[data-fps-fov-lbl]');
      if (lbl) lbl.textContent = String(this.cameraConfig.fovDeg);
    });

    const nearIn = root.querySelector<HTMLInputElement>('[data-fps-near]');
    nearIn?.addEventListener('input', () => {
      this.cameraConfig.nearM = Number(nearIn.value) / 100;
      const lbl = root.querySelector('[data-fps-near-lbl]');
      if (lbl) lbl.textContent = nearIn.value;
    });

    const pitchIn = root.querySelector<HTMLInputElement>('[data-fps-pitch]');
    pitchIn?.addEventListener('input', () => {
      this.cameraConfig.pitchDeg = Number(pitchIn.value);
      const lbl = root.querySelector('[data-fps-pitch-lbl]');
      if (lbl) lbl.textContent = pitchIn.value;
    });

    root.querySelector<HTMLInputElement>('[data-fps-crosshair]')?.addEventListener('change', (e) => {
      this.cameraConfig.crosshair = (e.target as HTMLInputElement).checked;
    });
    root.querySelector<HTMLInputElement>('[data-fps-safezone]')?.addEventListener('change', (e) => {
      this.cameraConfig.safeZone = (e.target as HTMLInputElement).checked;
    });

    const propSel = root.querySelector<HTMLSelectElement>('[data-fps-prop]');
    propSel?.addEventListener('change', () => {
      const next = defaultFpsPropConfig(propSel.value as FpsPropPresetId);
      next.hand = this.propConfig.hand;
      this.propConfig = next;
      this.pickPointLocal = null;
      this.seatFlip = false;
      this.seatRollDeg = 0;
      this.seatPitchDeg = 0;
      this.seatDepthMm = 0;
      if (next.preset !== 'none') {
        this.gripRecipeId = defaultGripRecipeForProp(next.preset);
      }
      this.syncMountedProp();
      this.host.onRefreshUI();
    });
    const handSel = root.querySelector<HTMLSelectElement>('[data-fps-prop-hand]');
    handSel?.addEventListener('change', () => {
      this.propConfig = { ...this.propConfig, hand: handSel.value as Side };
      this.syncMountedProp();
    });
    root.querySelector<HTMLInputElement>('[data-fps-prop-file]')?.addEventListener('change', (e) => {
      const f = (e.target as HTMLInputElement).files?.[0];
      if (f) void this.loadCustomPropGlb(f);
    });
    root.querySelector('[data-fps-prop-clear]')?.addEventListener('click', () => this.clearCustomProp());
    const plenIn = root.querySelector<HTMLInputElement>('[data-fps-plen]');
    plenIn?.addEventListener('input', () => {
      this.propConfig = { ...this.propConfig, lengthM: Number(plenIn.value) };
      const lbl = root.querySelector('[data-fps-plen-lbl]');
      if (lbl) lbl.textContent = this.propConfig.lengthM.toFixed(2);
      this.syncMountedProp();
    });

    const recipeSel = root.querySelector<HTMLSelectElement>('[data-fps-grip-recipe]');
    recipeSel?.addEventListener('change', () => {
      this.gripRecipeId = recipeSel.value as GripRecipeId;
      this.fingerTweaks = {};
    });
    const stopSel = root.querySelector<HTMLSelectElement>('[data-fps-seat-stop]');
    stopSel?.addEventListener('change', () => {
      this.seatStopRule = stopSel.value as GripStopRule | 'auto';
      if (this.lastGripResult) this.runAutoGrip(true);
    });
    root.querySelector('[data-fps-autogrip]')?.addEventListener('click', () => this.runAutoGrip(true));
    root.querySelector('[data-fps-seat-flip]')?.addEventListener('click', () => {
      this.seatFlip = !this.seatFlip;
      this.runAutoGrip(true);
    });
    root.querySelector('[data-fps-seat-roll]')?.addEventListener('click', () => {
      this.seatRollDeg = (this.seatRollDeg + 90) % 360;
      this.runAutoGrip(true);
    });
    const seatPitchIn = root.querySelector<HTMLInputElement>('[data-fps-seat-pitch]');
    seatPitchIn?.addEventListener('input', () => {
      this.seatPitchDeg = Number(seatPitchIn.value);
      const lbl = root.querySelector('[data-fps-seat-pitch-lbl]');
      if (lbl) lbl.textContent = String(this.seatPitchDeg);
    });
    seatPitchIn?.addEventListener('change', () => {
      this.seatPitchDeg = Number(seatPitchIn.value);
      this.runAutoGrip(true);
    });
    const seatDepthIn = root.querySelector<HTMLInputElement>('[data-fps-seat-depth]');
    seatDepthIn?.addEventListener('input', () => {
      this.seatDepthMm = Number(seatDepthIn.value);
      const lbl = root.querySelector('[data-fps-seat-depth-lbl]');
      if (lbl) lbl.textContent = String(this.seatDepthMm);
    });
    seatDepthIn?.addEventListener('change', () => {
      this.seatDepthMm = Number(seatDepthIn.value);
      this.runAutoGrip(true);
    });
    root.querySelector('[data-fps-pick-handle]')?.addEventListener('click', () => {
      this.pickHandleActive = !this.pickHandleActive;
      this.host.onStatus(
        this.pickHandleActive
          ? 'Pick Handle active: click directly on the weapon handle in the 3D viewport'
          : 'Pick Handle cancelled',
      );
      this.host.onRefreshUI();
    });
    root.querySelector('[data-fps-grip-finetune]')?.addEventListener('click', () => {
      this.showAllFingerTweaks = !this.showAllFingerTweaks;
      this.host.onRefreshUI();
    });
    root.querySelector('[data-fps-grip-export]')?.addEventListener('click', () => this.exportGripJson());
    root.querySelector('[data-fps-grip-clear]')?.addEventListener('click', () => this.clearSolvedGrip());
    root.querySelector('[data-fps-weapon-gizmos]')?.addEventListener('click', () => {
      this.showWeaponGizmos = !this.showWeaponGizmos;
      this.syncWeaponGizmo();
      this.host.onRefreshUI();
    });
    root.querySelector('[data-fps-flip-edge]')?.addEventListener('click', () => this.flipActiveCuttingEdge());
    root.querySelector('[data-fps-export-rig]')?.addEventListener('click', () => this.exportWeaponRigJson());
    root.querySelectorAll<HTMLInputElement>('[data-fps-mp-slider]').forEach((inp) => {
      inp.addEventListener('input', () => {
        const key = inp.dataset.fpsMpSlider;
        if (!key) return;
        const pct = Number(inp.value);
        this.movingPartPhases[key] = pct / 100;
        const lbl = root.querySelector(`[data-fps-mp-lbl="${key}"]`);
        if (lbl) lbl.textContent = `${pct}%`;
        if (this.mountedPropObject && this.activeWeaponRig) {
          applyWeaponMovingParts(this.mountedPropObject, this.activeWeaponRig, this.movingPartPhases);
          this.weaponGizmo?.update(this.activeWeaponRig, this.movingPartPhases);
        }
      });
    });
    root.querySelectorAll<HTMLInputElement>('[data-fps-tw-curl]').forEach((inp) => {
      inp.addEventListener('change', () => {
        const fn = inp.dataset.fpsTwCurl as GripFingerName;
        this.fingerTweaks = { ...this.fingerTweaks, [fn]: { ...(this.fingerTweaks[fn] ?? {}), curlDeg: Number(inp.value) } };
        this.runAutoGrip(false);
      });
    });
    root.querySelectorAll<HTMLInputElement>('[data-fps-tw-spread]').forEach((inp) => {
      inp.addEventListener('change', () => {
        const fn = inp.dataset.fpsTwSpread as GripFingerName;
        this.fingerTweaks = { ...this.fingerTweaks, [fn]: { ...(this.fingerTweaks[fn] ?? {}), spreadDeg: Number(inp.value) } };
        this.runAutoGrip(false);
      });
    });

    root.querySelector('[data-fps-lock-pose]')?.addEventListener('click', () => this.solveOffHandCurrentPose(false));
    root.querySelector('[data-fps-lock-clip]')?.addEventListener('click', () => this.bakeOffHandLockAcrossClip());

    root.querySelectorAll<HTMLButtonElement>('[data-fps-aim-hand]').forEach((b) => {
      b.addEventListener('click', () => {
        this.aimHand = b.dataset.fpsAimHand as Side;
        this.host.onRefreshUI();
      });
    });
    const brIn = root.querySelector<HTMLInputElement>('[data-fps-br]');
    brIn?.addEventListener('input', () => {
      this.aimBearingRightDeg = Number(brIn.value);
      const lbl = root.querySelector('[data-fps-br-lbl]');
      if (lbl) lbl.textContent = brIn.value;
      this.applyCameraSpaceHandAim(false);
    });
    const buIn = root.querySelector<HTMLInputElement>('[data-fps-bu]');
    buIn?.addEventListener('input', () => {
      this.aimBearingUpDeg = Number(buIn.value);
      const lbl = root.querySelector('[data-fps-bu-lbl]');
      if (lbl) lbl.textContent = buIn.value;
      this.applyCameraSpaceHandAim(false);
    });
    const reachIn = root.querySelector<HTMLInputElement>('[data-fps-reach]');
    reachIn?.addEventListener('input', () => {
      this.aimReachM = Number(reachIn.value);
      const lbl = root.querySelector('[data-fps-reach-lbl]');
      if (lbl) lbl.textContent = this.aimReachM.toFixed(2);
      this.applyCameraSpaceHandAim(false);
    });
    root.querySelector('[data-fps-aim-key]')?.addEventListener('click', () => this.applyCameraSpaceHandAim(true));
    root.querySelector('[data-fps-stage]')?.addEventListener('click', () => this.stageActiveSpecForFps());
    root.querySelector('[data-fps-validate]')?.addEventListener('click', () => this.runValidation());

    root.querySelectorAll<HTMLButtonElement>('[data-fps-grip-hand]').forEach((b) => {
      b.addEventListener('click', () => {
        this.gripHand = b.dataset.fpsGripHand as Side;
        this.host.onRefreshUI();
      });
    });
    root.querySelectorAll<HTMLButtonElement>('[data-fps-grip]').forEach((b) => {
      b.addEventListener('click', () => this.applyGripPreset(b.dataset.fpsGrip as HandGripPresetId, false));
    });
    root.querySelector<HTMLInputElement>('[data-fps-neutral-digits]')?.addEventListener('change', (e) => {
      const spec = this.host.getActiveSpec();
      if (!spec) return;
      this.host.setActiveSpec({ ...spec, keepDigitsNeutral: (e.target as HTMLInputElement).checked });
    });

    root.querySelectorAll<HTMLInputElement>('[data-fps-mark]').forEach((inp) => {
      inp.addEventListener('change', () => {
        const spec = this.host.getActiveSpec();
        if (!spec) return;
        const k = inp.dataset.fpsMark as keyof MotionClipMarks;
        const nextMarks: MotionClipMarks = { ...(spec.marks ?? {}) };
        if (inp.value.trim() === '') delete nextMarks[k];
        else nextMarks[k] = Number(inp.value);
        this.host.setActiveSpec({ ...spec, marks: nextMarks });
      });
    });
    root.querySelectorAll<HTMLButtonElement>('[data-fps-mark-now]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const spec = this.host.getActiveSpec();
        if (!spec) return;
        const k = btn.dataset.fpsMarkNow as keyof MotionClipMarks;
        const t = Math.round(this.host.getCurrentTime() * 100) / 100;
        this.host.setActiveSpec({ ...spec, marks: { ...(spec.marks ?? {}), [k]: t } });
        this.host.onRefreshUI();
      });
    });

    root.querySelector<HTMLInputElement>('[data-fps-warp-en]')?.addEventListener('change', (e) => {
      this.phaseWarpEnabled = (e.target as HTMLInputElement).checked;
      this.phaseWarpPlayhead = 0;
    });
    root.querySelectorAll<HTMLInputElement>('[data-fps-warp]').forEach((inp) => {
      inp.addEventListener('change', () => {
        const k = inp.dataset.fpsWarp as keyof MotionPhaseTiming;
        const v = Math.max(0.02, Number(inp.value) || 0.1);
        this.phaseTiming = { ...this.phaseTiming, [k]: v };
      });
    });

    root.querySelector('[data-fps-ev-add]')?.addEventListener('click', () => {
      const spec = this.host.getActiveSpec();
      const nameIn = root.querySelector<HTMLInputElement>('[data-fps-ev-name]');
      const name = nameIn?.value.trim() ?? '';
      if (!spec || !name) return;
      const t = Math.round(this.host.getCurrentTime() * 100) / 100;
      const nextEvents = [...(spec.events ?? []), { time: t, name }].sort((a, b) => a.time - b.time);
      this.host.setActiveSpec({ ...spec, events: nextEvents });
      this.host.onRefreshUI();
    });
    root.querySelectorAll<HTMLButtonElement>('[data-fps-ev-del]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const spec = this.host.getActiveSpec();
        if (!spec) return;
        const idx = Number(btn.dataset.fpsEvDel);
        const nextEvents = (spec.events ?? []).filter((_, i) => i !== idx);
        this.host.setActiveSpec({ ...spec, events: nextEvents });
        this.host.onRefreshUI();
      });
    });
  }

  public dispose(): void {
    this.weaponKeys.dispose();
    this.detachProp();
    this.hudCanvas.remove();
  }
}
