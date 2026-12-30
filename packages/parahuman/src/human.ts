import { showPreviewWear } from './preview-wear';
import { AnimationClip, BufferAttribute, Color, Group, Matrix4, Mesh, Object3D, Quaternion, Vector3 } from 'three';
import type { Anatomy } from './anatomy';
import type { BodySeam, FaceBuild, HumanQuality, SurfaceMode, Surfaces } from './surfaces';
import { disposeSurfaces } from './surfaces';
import { makePalette, type HumanMaterials, type Palette } from './palette';
import {
  createDefaultParams,
  MATERIAL_ONLY_PARAMS,
  resolveParams,
  type HumanParams,
  type LandmarkId,
  type ParamId,
} from './params';
import type { BoneId, Side } from './rig/bones';
import type { BuiltSkeleton } from './rig/skeleton';
import { applyPose, capturePose, groundSoles, resetPose, type CapturedPose, type PoseName, type PoseSpec } from './pose';
import { exportGLB, type GLBExportOptions } from './export';
import { readWigSurface, type WigSurface } from './mesh/wig';
import { readCapturedOutfit, type CapturedOutfit } from './capture';
import { PORTRAIT_STANCE, type PortraitStance } from './rig/portrait';
import {
  applyTwistAndHelperSolve,
  buildMpfbHuman,
  getMpfbPublicBoneEuler,
  rebuildMpfbHuman,
  setMpfbPublicBoneEuler,
} from './kernel/builder';
import {
  EXPRESSION_NAMES,
  applyEyeLook,
  type ExpressionName,
  type ExpressionWeights,
  type EyeLookState,
} from './kernel/expressions';
import { preferredBodyBasis, resolveBasisId, type BodyKernel } from './kernel/body-kernel';
import {
  bakeFantasyMotionClip,
  hasFantasyAppendageBones,
  resetFantasyAppendages,
  updateFantasyAppendages,
  type BakeFantasyClipOptions,
  type FantasyMotionInput,
} from './kernel/fantasy-parts';
import type { BodyBasisId, EditLine } from './kernel/types';

export type { HumanQuality, SurfaceMode } from './surfaces';
export const MPFB_RIG_PROFILE = 'parahuman-mpfb-123-v1' as const;

export interface HumanOptions {
  wig?: WigSurface;
  outfit?: CapturedOutfit;
  params?: Partial<HumanParams>;
  quality?: HumanQuality;
  /** Optional override for draped garment panel density (defaults to `quality`). */
  clothQuality?: HumanQuality;
  surfaceMode?: SurfaceMode;
  textures?: boolean;
  seed?: number;
  castShadow?: boolean;
  receiveShadow?: boolean;
  editLineStep?: number;
  /** Hide head/neck skin regions (1 & 2) and head attachments (eyes, mouth, hair) for first-person rigs. */
  headless?: boolean;
  /** Show a plain top and shorts wherever the figure wears none. For previews: they are never exported. */
  previewWear?: boolean;
}

export interface LandmarkInfo {
  id: LandmarkId;
  bone: BoneId;
  label: string;
}

export interface HandGripFrame {
  /** Palm center in rest model space (or bone-local space for localOffset). */
  position: Vector3;
  /** Canonical grip orientation: +Z = weapon barrel/blade forward (along fingers/thumb-side), +Y = grip up, +X = palm-out/right. */
  quaternion: Quaternion;
  /** Local position offset inside `hand_l` / `hand_r` bone space for rigid weapon parenting. */
  localPosition: Vector3;
  /** Local rotation inside `hand_l` / `hand_r` bone space for rigid weapon parenting. */
  localQuaternion: Quaternion;
}

/**
 * Canonical rest-space first-person calibration & weapon-socket anchors (aligned with
 * `rusty-parahuman`'s `FirstPersonAnchors` and `rusty-riders`'s `FirstPersonArms`).
 */
export interface FirstPersonAnchors {
  eyeAnchorRest: Vector3;
  shoulderLRest: Vector3;
  shoulderRRest: Vector3;
  palmL: HandGripFrame;
  palmR: HandGripFrame;
}

export interface HumanModel {
  readonly root: Group;
  readonly params: HumanParams;
  readonly skeleton: BuiltSkeleton;
  readonly materials: HumanMaterials;
  readonly palette: Palette;
  readonly anatomy: Anatomy;
  readonly meshes: Readonly<Record<string, Mesh>>;
  readonly face: FaceBuild;
  readonly sockets: Readonly<Record<string, Object3D>>;
  readonly landmarks: readonly LandmarkInfo[];
  readonly quality: HumanQuality;
  readonly clothQuality: HumanQuality;
  readonly surfaceMode: SurfaceMode;
  readonly wig?: WigSurface;
  readonly outfit?: CapturedOutfit;
  readonly portraitStance?: PortraitStance;
  readonly basis: BodyBasisId;
  readonly kernel: BodyKernel;
  readonly rigProfile: string;
  readonly seams: readonly BodySeam[];
  readonly editLine?: EditLine;
  readonly editLineStep: number | null;
  readonly headless: boolean;
  setHeadless(enabled: boolean): void;
  readonly previewWear: boolean;
  setPreviewWear(enabled: boolean): void;
  /** Rest-space eye midpoint relative to root (camera tether offset for FPS headless rigs). */
  getEyeAnchorRest(target?: Vector3): Vector3;
  /** Canonical rest-space FPS anchors (eye, shoulders, and palm/weapon grip frames). */
  getFirstPersonAnchors(): FirstPersonAnchors;
  setEditLineStep(step: number | null): void;
  setSurfaceMode(mode: SurfaceMode): void;
  setWig(wig: WigSurface | null): void;
  setOutfit(outfit: CapturedOutfit | null): void;
  set<K extends ParamId>(id: K, value: HumanParams[K]): void;
  update(patch: Partial<HumanParams>): void;
  setQuality(quality: HumanQuality): void;
  setPose(name: PoseName | PoseSpec): void;
  setBoneRotation(bone: BoneId, eulerDegrees: [number, number, number]): void;
  getBoneRotation(bone: BoneId): [number, number, number];
  setHandCurl(side: Side, value: number): void;
  getHandCurl(side: Side): number | null;
  getHandCurlClip(side: Side): AnimationClip;
  getHandSpreadClip(side: Side): AnimationClip;
  getHandTriggerClip(side: Side): AnimationClip;
  getThumbOpposeClip(side: Side): AnimationClip;
  setExpression(name: ExpressionName, value: number): void;
  setExpressions(weights: ExpressionWeights): void;
  getExpressions(): Record<ExpressionName, number>;
  setEyeLook(yawDeg: number, pitchDeg: number): void;
  getEyeLook(): EyeLookState;
  /** Drive procedural wing-flap, tail-sway, serpent slither, or arachnid tetrapod gait on unified appendage bones. */
  updateFantasyMotion(timeSec: number, motion?: FantasyMotionInput): void;
  /** Snap unified fantasy appendage bones back to exact rest pose (e.g. before GLB export). */
  resetFantasyMotion(): void;
  /** Bake procedural fantasy appendage motion into a standard looping `THREE.AnimationClip` for glTF/game runtimes. */
  bakeFantasyClip(name?: string, options?: BakeFantasyClipOptions): AnimationClip;
  getPose(): CapturedPose;
  resetPose(): void;
  exportGLB(options?: GLBExportOptions): Promise<ArrayBuffer>;
  getLandmarkWorld(id: LandmarkId, target?: Vector3): Vector3;
  serialize(): HumanParams;
  dispose(): void;
}

/**
 * Create a deterministic MPFB2 123-bone parametric human model.
 * Call `await initMpfbPacksFromUrl(...)` (browser) or `await initMpfbPacksFromDir()` (Node) first.
 */
export function createHuman(options: HumanOptions = {}): HumanModel {
  const settings = {
    seed: options.seed ?? 1,
    textures: options.textures ?? true,
    castShadow: options.castShadow ?? true,
    receiveShadow: options.receiveShadow ?? true,
  };
  const defaults = createDefaultParams();
  const requestedBasis = options.params ? resolveBasisId(options.params['frame.basis']) : preferredBodyBasis();
  let params = resolveParams(defaults, { ...options.params, 'frame.basis': requestedBasis });
  let quality: HumanQuality = options.quality ?? 'medium';
  let clothQuality: HumanQuality | undefined = options.clothQuality;
  let mode: SurfaceMode = options.surfaceMode ?? 'styled';
  let wig = options.wig && readWigSurface(options.wig);
  let outfit = options.outfit && readCapturedOutfit(options.outfit);
  let editLineStep: number | null = options.editLineStep ?? null;
  let headless = Boolean(options.headless), previewWear = Boolean(options.previewWear);

  const built = buildMpfbHuman(params, mode, settings, {
    maxStep: editLineStep ?? undefined,
    wig,
    outfit,
    quality,
    clothQuality,
  });
  let activeKernel: BodyKernel = built.kernel;
  let anatomy: Anatomy = built.anatomy;
  let skeleton: BuiltSkeleton = built.skeleton;
  let surfaces: Surfaces = built.surfaces;
  let editLine: EditLine | undefined = built.editLine;

  const root = new Group();
  root.name = 'Parahuman';
  root.userData.rigProfile = activeKernel.capabilities.rigProfile;
  root.userData.bodyBasis = activeKernel.id;
  root.add(skeleton.rootBone);

  const SOCKET_DEFS: readonly { id: string; bone: BoneId; x: number; y: number; z: number }[] = [
    { id: 'hand.L', bone: 'hand.L', x: 0.02, y: 0.03, z: 0.03 },
    { id: 'hand.R', bone: 'hand.R', x: -0.02, y: 0.03, z: 0.03 },
    { id: 'head', bone: 'head', x: 0, y: 0.08, z: 0.01 },
    { id: 'chest', bone: 'chest', x: 0, y: 0.03, z: 0.05 },
  ];
  const sockets: Record<string, Object3D> = {};
  for (const def of SOCKET_DEFS) {
    const socket = new Object3D();
    socket.name = 'socket.' + def.id;
    socket.position.set(def.x, def.y, def.z);
    sockets[def.id] = socket;
  }
  function parentSocketsToSkeleton() {
    for (const def of SOCKET_DEFS) {
      const socket = sockets[def.id];
      socket.removeFromParent();
      (skeleton.bones.get(def.bone) ?? skeleton.rootBone).add(socket);
    }
  }
  parentSocketsToSkeleton();

  let landmarks: LandmarkInfo[] = [...anatomy.landmarks].map(([id, anchor]) => ({
    id,
    bone: anchor.bone,
    label: id.replace(/\./g, ' '),
  }));

  let disposed = false;
  let seated = false;
  let portrait: PoseSpec | undefined;
  let portraitSample: number[] = [];
  const expressionWeights: Record<ExpressionName, number> = Object.fromEntries(
    EXPRESSION_NAMES.map((n) => [n, 0]),
  ) as Record<ExpressionName, number>;
  let eyeLookState: EyeLookState = { yawDeg: 0, pitchDeg: 0 };

  function syncExpressionsToMeshes() {
    const applyTo = (mesh: { morphTargetDictionary?: Record<string, number>; morphTargetInfluences?: number[] } | undefined) => {
      if (!mesh?.morphTargetDictionary || !mesh.morphTargetInfluences) return;
      for (const name of EXPRESSION_NAMES) {
        const idx = mesh.morphTargetDictionary[name];
        if (idx !== undefined) {
          mesh.morphTargetInfluences[idx] = expressionWeights[name] ?? 0;
        }
      }
    };
    applyTo(surfaces.meshes['body.skin']);
    // Also drive morph targets on any attached 3D beard / facial wardrobe meshes under root
    root.traverse((obj) => {
      const m = obj as unknown as { isMesh?: boolean; name?: string; morphTargetDictionary?: Record<string, number>; morphTargetInfluences?: number[] };
      if (m.isMesh && m.morphTargetDictionary && m !== surfaces.meshes['body.skin']) {
        applyTo(m);
      }
    });
    eyeLookState = applyEyeLook(surfaces.headDetails, eyeLookState.yawDeg, eyeLookState.pitchDeg);
  }

  const sampleLocalPose = () =>
    skeleton.skeleton.bones
      .flatMap((b) => b.quaternion.toArray())
      .concat(skeleton.rootBone.position.toArray());
  const stillPortrait = () =>
    Boolean(portrait && sampleLocalPose().every((v, i) => Math.abs(v - portraitSample[i]) < 1e-8));

  const HEAD_WARDROBE_SLOTS = new Set(['hair', 'beard', 'helmet', 'hat', 'horns', 'tusks', 'eyewear']);

  function getHeadNeckBoneIndices(): Set<number> {
    const out = new Set<number>();
    skeleton.skeleton.bones.forEach((b, idx) => {
      const n = b.name.toLowerCase();
      if (n === 'head' || n.includes('neck')) out.add(idx);
    });
    return out;
  }

  function applyHeadlessToMesh(mesh: Mesh | undefined, enabled: boolean, headBones: Set<number>) {
    if (!mesh?.geometry) return;
    const geom = mesh.geometry;
    const ud = geom.userData as {
      mpfbRegions?: Uint8Array;
      preHeadlessIndex?: BufferAttribute | null;
      headlessApplied?: boolean;
    };
    if (enabled) {
      if (ud.headlessApplied) return;
      const curIdx = geom.getIndex();
      if (!curIdx) return;
      ud.preHeadlessIndex = curIdx;
      const regions = ud.mpfbRegions;
      const skinIdx = geom.getAttribute('skinIndex') as BufferAttribute | undefined;
      const kept: number[] = [];
      for (let t = 0; t + 2 < curIdx.count; t += 3) {
        const a = curIdx.getX(t);
        const b = curIdx.getX(t + 1);
        const c = curIdx.getX(t + 2);
        if (regions) {
          const ra = regions[a], rb = regions[b], rc = regions[c];
          if (ra === 1 || ra === 2 || rb === 1 || rb === 2 || rc === 1 || rc === 2) continue;
        } else if (skinIdx) {
          if (headBones.has(skinIdx.getX(a)) || headBones.has(skinIdx.getX(b)) || headBones.has(skinIdx.getX(c))) continue;
        }
        kept.push(a, b, c);
      }
      const nextArr = curIdx.array instanceof Uint32Array ? new Uint32Array(kept) : new Uint16Array(kept);
      geom.setIndex(new BufferAttribute(nextArr, 1));
      ud.headlessApplied = true;
    } else if (ud.headlessApplied) {
      if (ud.preHeadlessIndex !== undefined) {
        geom.setIndex(ud.preHeadlessIndex);
      }
      delete ud.preHeadlessIndex;
      ud.headlessApplied = false;
    }
  }

  function syncHeadlessState() {
    surfaces.headDetails.visible = !headless;
    surfaces.body.traverse((obj) => {
      const m = obj as Mesh;
      if (!m.isMesh) return;
      if (m.userData?.part === 'hair' || (m.userData?.part === 'fantasy' && (m.userData?.fantasySlot === 'tusks' || m.userData?.fantasySlot === 'horns'))) {
        if (headless) {
          if (m.visible) {
            m.userData.hiddenByHeadless = true;
            m.visible = false;
          }
        } else if (m.userData.hiddenByHeadless) {
          m.visible = true;
          delete m.userData.hiddenByHeadless;
        }
      }
    });
    const headBones = getHeadNeckBoneIndices();
    applyHeadlessToMesh(surfaces.meshes['body.skin'], headless, headBones);
    applyHeadlessToMesh(surfaces.meshes['mannequin.body'], headless, headBones);
    applyHeadlessToMesh(surfaces.meshes['mannequin.joints'], headless, headBones);

    // Hide/restore any mounted head wardrobe groups attached under head bone (hair, beard, helmet, hat, eyewear, etc.)
    skeleton.bones.get('head')?.children.forEach((child) => {
      const slot = (child.userData as { wardrobeSlot?: string } | undefined)?.wardrobeSlot;
      if (!slot && !HEAD_WARDROBE_SLOTS.has(slot ?? '')) return;
      if (headless) {
        if (child.visible) {
          child.userData.hiddenByHeadless = true;
          child.visible = false;
        }
      } else if (child.userData.hiddenByHeadless) {
        child.visible = true;
        delete child.userData.hiddenByHeadless;
      }
    });
  }

  function attach() {
    root.add(surfaces.body);
    skeleton.bones.get('head')?.add(surfaces.headDetails);
    syncExpressionsToMeshes();
    syncHeadlessState();
    showPreviewWear(surfaces.meshes, previewWear);
    root.updateMatrixWorld(true);
  }
  attach();

  function rebuild(
    nextParams: HumanParams,
    nextQuality: HumanQuality,
    nextMode: SurfaceMode,
    nextWig: WigSurface | null = wig ?? null,
    nextOutfit: CapturedOutfit | null = outfit ?? null,
    nextEditLineStep: number | null = editLineStep,
  ) {
    const refitPortrait = stillPortrait();
    const nextBasis = resolveBasisId(nextParams['frame.basis']);
    const basisChanged = nextBasis !== activeKernel.id;
    const prevApp = hasFantasyAppendageBones(params);
    const nextApp = hasFantasyAppendageBones(nextParams);
    const appendageBonesChanged =
      prevApp.wings !== nextApp.wings ||
      prevApp.tail !== nextApp.tail ||
      prevApp.lowerBody !== nextApp.lowerBody;

    if (basisChanged || appendageBonesChanged) {
      const rebuilt = buildMpfbHuman(nextParams, nextMode, settings, {
        maxStep: nextEditLineStep ?? undefined,
        wig: nextWig ?? undefined,
        outfit: nextOutfit ?? undefined,
        quality: nextQuality,
        clothQuality,
      });
      disposeSurfaces(surfaces);
      skeleton.rootBone.removeFromParent();
      skeleton.skeleton.dispose();
      activeKernel = rebuilt.kernel;
      skeleton = rebuilt.skeleton;
      surfaces = rebuilt.surfaces;
      anatomy = rebuilt.anatomy;
      editLine = rebuilt.editLine;
      root.userData.rigProfile = activeKernel.capabilities.rigProfile;
      root.userData.bodyBasis = activeKernel.id;
      root.add(skeleton.rootBone);
      parentSocketsToSkeleton();
      landmarks = [...anatomy.landmarks].map(([id, anchor]) => ({
        id,
        bone: anchor.bone,
        label: id.replace(/\./g, ' '),
      }));
    } else {
      const rebuilt = rebuildMpfbHuman(skeleton.mpfbRig!, skeleton, nextParams, nextMode, settings, {
        maxStep: nextEditLineStep ?? undefined,
        wig: nextWig ?? undefined,
        outfit: nextOutfit ?? undefined,
        quality: nextQuality,
        clothQuality,
      });
      disposeSurfaces(surfaces);
      surfaces = rebuilt.surfaces;
      anatomy = rebuilt.anatomy;
      editLine = rebuilt.editLine;
    }

    params = nextParams;
    quality = nextQuality;
    mode = nextMode;
    wig = nextWig ?? undefined;
    outfit = nextOutfit ?? undefined;
    editLineStep = nextEditLineStep;
    attach();
    if (seated) groundSoles(root, skeleton);
    if (refitPortrait && portrait) {
      applyPose(root, skeleton, portrait);
      portraitSample = sampleLocalPose();
    } else {
      portrait = undefined;
    }
  }

  const api: HumanModel = {
    root,
    sockets,
    get skeleton() { return skeleton; },
    get landmarks() { return landmarks; },
    get basis() { return activeKernel.id; },
    get kernel() { return activeKernel; },
    get rigProfile() { return activeKernel.capabilities.rigProfile; },
    get params() { return { ...params }; },
    get materials() { return surfaces.materials; },
    get palette() { return surfaces.palette; },
    get anatomy() { return anatomy; },
    get meshes() { return surfaces.meshes; },
    get face() { return surfaces.face; },
    get seams() { return surfaces.seams; },
    get quality() { return quality; },
    get clothQuality() { return clothQuality ?? quality; },
    get surfaceMode() { return mode; },
    get wig() { return wig; },
    get outfit() { return outfit; },
    get editLine() { return editLine; },
    get editLineStep() { return editLineStep; },
    get headless() { return headless; },
    setHeadless(enabled) {
      const next = Boolean(enabled);
      if (next === headless) return;
      headless = next;
      syncHeadlessState();
    },
    get previewWear() { return previewWear; },
    setPreviewWear(enabled) {
      previewWear = enabled;
      showPreviewWear(surfaces.meshes, previewWear);
    },
    getEyeAnchorRest(target = new Vector3()) {
      return target.set(
        anatomy.head.boneOrigin.x,
        anatomy.head.boneOrigin.y + anatomy.head.eyeY,
        anatomy.head.boneOrigin.z + anatomy.head.eyeZ,
      );
    },
    getFirstPersonAnchors() {
      const rig = skeleton.mpfbRig;
      const boneRestPos = (name: string): Vector3 => {
        const col = rig?.restWorldCol.get(name);
        if (col && col.length >= 15) return new Vector3(col[12], col[13], col[14]);
        return (anatomy.joints.get(name as BoneId) ?? new Vector3()).clone();
      };
      const boneRestQuat = (name: string): Quaternion =>
        (rig?.restWorldQuat.get(name) ?? new Quaternion()).clone();

      const buildPalm = (side: 'l' | 'r'): HandGripFrame => {
        const handPos = boneRestPos(`hand_${side}`);
        const handQ = boneRestQuat(`hand_${side}`);
        const idxPos = boneRestPos(`index_01_${side}`);
        const midPos = boneRestPos(`middle_01_${side}`);
        const pnkPos = boneRestPos(`pinky_01_${side}`);

        const zAxis = midPos.clone().sub(handPos);
        if (zAxis.lengthSq() < 1e-8) zAxis.set(0, -1, 0);
        else zAxis.normalize();

        const radial = idxPos.clone().sub(pnkPos);
        if (radial.lengthSq() < 1e-8) radial.set(0, 0, 1);
        const yAxis = radial.addScaledVector(zAxis, -radial.dot(zAxis));
        if (yAxis.lengthSq() < 1e-8) yAxis.set(0, 0, 1);
        else yAxis.normalize();

        const xAxis = new Vector3().crossVectors(yAxis, zAxis).normalize();
        yAxis.crossVectors(zAxis, xAxis).normalize();

        // Palm center: 55% from wrist to middle knuckle, offset 1.4cm toward palm interior
        const palmSign = side === 'r' ? 1 : -1;
        const position = handPos.clone().lerp(midPos, 0.55).addScaledVector(xAxis, palmSign * 0.014);
        const basis = new Matrix4().makeBasis(xAxis, yAxis, zAxis);
        const quaternion = new Quaternion().setFromRotationMatrix(basis);

        const invHandQ = handQ.clone().invert();
        const localPosition = position.clone().sub(handPos).applyQuaternion(invHandQ);
        const localQuaternion = invHandQ.clone().multiply(quaternion).normalize();

        return { position, quaternion, localPosition, localQuaternion };
      };

      return {
        eyeAnchorRest: api.getEyeAnchorRest(new Vector3()),
        shoulderLRest: boneRestPos('upperarm_l'),
        shoulderRRest: boneRestPos('upperarm_r'),
        palmL: buildPalm('l'),
        palmR: buildPalm('r'),
      };
    },
    get portraitStance() {
      return stillPortrait() ? { ...PORTRAIT_STANCE, ...portrait?.portrait } : undefined;
    },
    setEditLineStep(step) {
      const normalized = step === null ? null : Math.max(0, Math.min(20, Math.round(step)));
      if (normalized !== editLineStep) rebuild(params, quality, mode, wig ?? null, outfit ?? null, normalized);
    },
    set(id, value) {
      api.update({ [id]: value } as Partial<HumanParams>);
    },
    update(patch) {
      const normalizedPatch: Partial<HumanParams> =
        patch['frame.basis'] !== undefined
          ? { ...patch, 'frame.basis': resolveBasisId(patch['frame.basis']) }
          : patch;
      const next = resolveParams(params, normalizedPatch);
      const changed = (Object.keys(normalizedPatch) as ParamId[]).filter((id) => params[id] !== next[id]);
      if (!changed.length) return;
      if (changed.every((id) => MATERIAL_ONLY_PARAMS.has(id))) {
        params = next;
        anatomy.params = next;
        const palette = makePalette(params);
        surfaces.palette = palette;
        if (mode === 'styled') {
          const m = surfaces.materials;
          m.iris.color.copy(palette.eye);
          m.iris.emissive.copy(palette.eyeEmissive > 1e-3 ? palette.eye : new Color(0x000000));
          m.iris.emissiveIntensity = palette.eyeEmissive * 1.45;
          m.sclera.color.copy(palette.sclera);
          m.sclera.emissive.copy(palette.eyeEmissive > 1e-3 ? palette.sclera : new Color(0x000000));
          m.sclera.emissiveIntensity = palette.eyeEmissive * 0.35;
          m.top.color.copy(palette.top);
          m.cloak.color.copy(palette.cloak);
          m.armor.color.copy(palette.armor);
          m.guard.color.copy(palette.guard);
          m.bottom.color.copy(palette.bottom);
          m.shoe.color.copy(palette.shoe);
          m.hat.color.copy(palette.hat);
          m.hatBand.color.copy(palette.hatBand);
          m.accent.color.copy(palette.accent);
          m.velvet.color.copy(palette.velvet);
          m.button.color.copy(palette.button);
          m.waistcoat.color.copy(palette.waistcoat);
          m.waistcoatButton.color.copy(palette.waistcoatButton);
          m.sole.color.copy(palette.sole);
          m.lace.color.copy(palette.lace);
          m.thread.color.copy(palette.thread);
          m.horn.color.copy(palette.horn);
          m.wing.color.copy(palette.wing);
          m.wingMembrane.color.copy(palette.wingMembrane);
          m.wingFeather.color.copy(palette.wingFeather);
          m.tail.color.copy(palette.tail);
          m.lowerBody.color.copy(palette.lowerBody);
          m.lowerBodyAccent.color.copy(palette.lowerBodyAccent);
        }
      } else {
        rebuild(next, quality, mode);
      }
    },
    setQuality(next) { if (next !== quality) rebuild(params, next, mode); },
    setSurfaceMode(next) { if (next !== mode) rebuild(params, quality, next); },
    setWig(next) {
      if ((next ?? undefined) !== wig) rebuild(params, quality, mode, next && readWigSurface(next));
    },
    setOutfit(next) {
      if ((next ?? undefined) !== outfit) rebuild(params, quality, mode, wig ?? null, next && readCapturedOutfit(next));
    },
    setPose(pose) {
      applyPose(root, skeleton, pose);
      seated = pose === 'sit';
      portrait =
        pose === 'portrait'
          ? { portrait: {} }
          : typeof pose === 'object' && pose.portrait
            ? structuredClone(pose)
            : undefined;
      if (portrait) portraitSample = sampleLocalPose();
    },
    setHandCurl(side, value) {
      const track = stillPortrait();
      skeleton.handControls[side].set(value);
      if (skeleton.mpfbRig) applyTwistAndHelperSolve(skeleton.mpfbRig);
      root.updateMatrixWorld(true);
      if (track && portrait) {
        portrait.handCurl = { ...portrait.handCurl, [side]: value };
        portraitSample = sampleLocalPose();
      } else {
        portrait = undefined;
      }
    },
    getHandCurl(side) { return skeleton.handControls[side].value; },
    getHandCurlClip(side) { return skeleton.handControls[side].toClip(); },
    getHandSpreadClip(side) {
      const hc = skeleton.handControls[side] as unknown as { toSpreadClip?: () => AnimationClip };
      return hc.toSpreadClip ? hc.toSpreadClip() : new AnimationClip(`hand.spread.${side}`, 1, []);
    },
    getHandTriggerClip(side) {
      const hc = skeleton.handControls[side] as unknown as { toTriggerClip?: () => AnimationClip };
      return hc.toTriggerClip ? hc.toTriggerClip() : new AnimationClip(`hand.trigger.${side}`, 1, []);
    },
    getThumbOpposeClip(side) {
      const hc = skeleton.handControls[side] as unknown as { toThumbOpposeClip?: () => AnimationClip };
      return hc.toThumbOpposeClip ? hc.toThumbOpposeClip() : new AnimationClip(`hand.thumb.${side}`, 1, []);
    },
    setExpression(name, value) {
      expressionWeights[name] = Math.max(0, Math.min(1, Number.isFinite(value) ? value : 0));
      syncExpressionsToMeshes();
    },
    setExpressions(weights) {
      for (const [k, v] of Object.entries(weights)) {
        if (k in expressionWeights && typeof v === 'number' && Number.isFinite(v)) {
          expressionWeights[k as ExpressionName] = Math.max(0, Math.min(1, v));
        }
      }
      syncExpressionsToMeshes();
    },
    getExpressions() {
      return { ...expressionWeights };
    },
    setEyeLook(yawDeg, pitchDeg) {
      eyeLookState = applyEyeLook(surfaces.headDetails, yawDeg, pitchDeg);
    },
    getEyeLook() {
      return { ...eyeLookState };
    },
    updateFantasyMotion(timeSec, motion = 0.25) {
      updateFantasyAppendages(skeleton.mpfbRig, timeSec, motion);
      root.updateMatrixWorld(true);
    },
    resetFantasyMotion() {
      resetFantasyAppendages(skeleton.mpfbRig);
      root.updateMatrixWorld(true);
    },
    bakeFantasyClip(name = 'fantasy_motion', options) {
      if (!skeleton.mpfbRig) return new AnimationClip(name, options?.durationSec ?? 2.0, []);
      return bakeFantasyMotionClip(skeleton.mpfbRig, name, options);
    },
    setBoneRotation(bone, rotation) {
      setMpfbPublicBoneEuler(skeleton.mpfbRig!, bone, rotation);
      applyTwistAndHelperSolve(skeleton.mpfbRig!);
      seated = false;
      portrait = undefined;
      root.updateMatrixWorld(true);
    },
    getBoneRotation(bone) { return getMpfbPublicBoneEuler(skeleton.mpfbRig!, bone); },
    getPose() { return capturePose(skeleton); },
    resetPose() {
      seated = false;
      portrait = undefined;
      resetPose(skeleton);
      resetFantasyAppendages(skeleton.mpfbRig);
      root.updateMatrixWorld(true);
    },
    exportGLB(options?: GLBExportOptions) {
      return exportGLB(root, {
        solvedSlots: options?.solvedSlots,
        animations: options?.animations ?? [api.getHandCurlClip('L'), api.getHandCurlClip('R')],
        onlyVisible: options?.onlyVisible,
        binary: options?.binary,
        maxWeights: options?.maxWeights,
        triangleBudget: options?.triangleBudget,
        colorMaps: options?.colorMaps,
      });
    },
    getLandmarkWorld(id, target = new Vector3()) {
      const anchor = anatomy.landmarks.get(id);
      if (!anchor) throw new Error(`unknown landmark ${id}`);
      return skeleton.bones.get(anchor.bone)!.localToWorld(target.copy(anchor.offset));
    },
    serialize() { return { ...params }; },
    dispose() {
      if (disposed) return;
      disposed = true;
      disposeSurfaces(surfaces);
      skeleton.skeleton.dispose();
      root.removeFromParent();
    },
  };

  return api;
}
