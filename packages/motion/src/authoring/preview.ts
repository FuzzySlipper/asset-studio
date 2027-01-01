/**
 * Rendered motion previews (docs/motion/authoring-v1.md "Previews"): pose a control rig at chosen times,
 * render it from named directions or an azimuth/elevation, and lay the cells out on a labelled contact
 * sheet. Browser-only at call time (WebGL + 2D canvas); shared by `studio motion preview` (headless
 * Chromium) and the Motion Studio Author tab.
 */
import { fpsWeaponFamily, measureFpsFraming, type FpsFramingSnapshot, type FpsWeaponFamily } from './fps-framing.js';
import {
  AmbientLight,
  AnimationMixer,
  ArrowHelper,
  Bone,
  Box3,
  BoxGeometry,
  BufferGeometry,
  Color,
  CylinderGeometry,
  DirectionalLight,
  EdgesGeometry,
  Float32BufferAttribute,
  GridHelper,
  Group,
  HemisphereLight,
  Line,
  LineBasicMaterial,
  LineSegments,
  Mesh,
  MeshBasicMaterial,
  MeshStandardMaterial,
  PerspectiveCamera,
  Quaternion,
  RingGeometry,
  Scene,
  Sphere,
  SphereGeometry,
  Vector2,
  Vector3,
  WebGLRenderer,
  type AnimationClip,
  type Material,
  type Object3D,
} from 'three';
import type { StationSpec } from './foundry-schemas.js';
import { createCollisionChecker } from './collision.js';
import {
  computeFpsEyePosition,
  defaultFpsCameraConfig,
  evaluateSpecWeaponPartPhases,
  fpsCameraBasis,
  inspectFpsMeshCoverage,
  inspectWeaponAim,
  resolveFpsEyePositionFromBase,
  restWorldPosition,
  solveWeaponInCameraSpace,
  type FpsCameraConfig,
  type FpsMeshCoverageSnapshot,
  type FpsWeaponAimSnapshot,
  type SolveWeaponCameraSpaceOptions,
} from './fps.js';
import {
  applyWeaponMovingParts,
  type WeaponAimFrame,
  type WeaponMetadataSpec,
  type WeaponRigSpec,
} from './weapon-rig.js';
import { createWeaponRigGizmo, type WeaponRigGizmoHandle } from './weapon-gizmo.js';
import { compileMotion, evaluateMotionAt, evaluateWeaponIkAt, frameTimes, type MotionSpec } from './spec.js';
import { nearestTrackValues, solveWeaponIkTrack } from './weapon-track.js';
import type { ClampReport, ControlRig } from './control-rig.js';
import type { ControlValues } from './types.js';

function applySpecHandGripsToRig(rig: ControlRig, spec?: MotionSpec): void {
  if (!spec?.handGrips || spec.keepDigitsNeutral) return;
  const byName = new Map(rig.bones.map((b) => [b.name, b]));
  for (const pose of Object.values(spec.handGrips)) {
    if (!pose?.boneQuaternions) continue;
    for (const [bName, q] of Object.entries(pose.boneQuaternions)) {
      const b = byName.get(bName);
      if (b && Array.isArray(q) && q.length === 4) {
        b.quaternion.set(q[0], q[1], q[2], q[3]).normalize();
      }
    }
  }
}

/** Create a reusable WebGLRenderer configured for crisp headless contact-sheet or video-frame rendering. */
export function createMotionPreviewRenderer(): WebGLRenderer {
  return new WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
}

export interface PreviewView {
  label: string;
  /** Degrees around the character. 0 = camera in front (character faces the camera); positive = the camera moves to the character's left. */
  azimuth: number;
  /** Degrees above the horizon. */
  elevation: number;
  /**
   * `'fps'` places the camera at the character's eye looking forward (`+Z`) with game FOV/near plane.
   * `'hand'` looks at the weapon hand from a side of the *hand* (palm, thumb, fingers, back), so the view
   * shows the grip whatever the arm is doing. `'hand-eye'` looks at it along the player's line of sight.
   */
  mode?: 'orbit' | 'fps' | 'hand' | 'hand-eye';
}

/** Named directions. Elevation 8 gives a slight look-down so the ground grid reads. */
export const PREVIEW_VIEWS: Record<string, { azimuth: number; elevation: number; mode?: PreviewView['mode'] }> = {
  front: { azimuth: 0, elevation: 8 },
  'three-quarter-left': { azimuth: 45, elevation: 8 },
  left: { azimuth: 90, elevation: 8 },
  back: { azimuth: 180, elevation: 8 },
  right: { azimuth: -90, elevation: 8 },
  side: { azimuth: -90, elevation: 8 },
  'three-quarter-right': { azimuth: -45, elevation: 8 },
  top: { azimuth: 0, elevation: 89 },
  fps: { azimuth: 0, elevation: 0, mode: 'fps' },
  // Hand-relative close-ups. Azimuth runs palm (0) -> fingertips (90) -> back of hand (180); elevation 90 is the thumb side.
  'hand-palm': { azimuth: 0, elevation: 20, mode: 'hand' },
  'hand-fingers': { azimuth: 75, elevation: 15, mode: 'hand' },
  'hand-back': { azimuth: 180, elevation: 10, mode: 'hand' },
  'hand-thumb': { azimuth: 30, elevation: 72, mode: 'hand' },
  'hand-eye': { azimuth: 0, elevation: 0, mode: 'hand-eye' },
};

export const PREVIEW_VIEW_SETS: Record<string, string[]> = {
  turnaround: ['front', 'right', 'back', 'left'],
  'turnaround-8': ['front', 'three-quarter-right', 'right', 'back', 'left', 'three-quarter-left'],
  quad: ['three-quarter-right', 'side', 'front', 'top'],
  'quad-2x2': ['three-quarter-right', 'side', 'front', 'top'],
  'fps+side': ['fps', 'side'],
  'grip-proof': ['hand-eye', 'hand-palm', 'hand-fingers', 'hand-thumb', 'hand-back'],
  '2h-proof': ['fps', 'three-quarter-left', 'three-quarter-right', 'top'],
};

const FPS_COLLAPSE_HEAD_BONE_RE = /^(?:head|neck_01|mixamorig:?Head|mixamorig:?Neck)$/i;
const FPS_HIDE_HEAD_MESH_RE = /(?:^head$|head_mesh|helmet|visor|^neck$|neck_collar|hair|beard|brow|eyelash|eye_l|eye_r|mouth|teeth|tongue)/i;

/**
 * Temporarily collapses `head`/`neck` bones to near-zero scale and hides standalone head/visor/hair
 * meshes while rendering an `fps` view cell (matching AAA FPS local-camera culling), then restores
 * everything immediately afterwards so orbit views (`side`, `3/4`, `top`) show the full character.
 * What hangs from `held` is a weapon's, whatever it is called: an axe or a hammer has a `head` too.
 */
export function withFpsHeadCulled<T>(root: Object3D, held: Object3D | null | undefined, fn: () => T): T {
  const savedScales: Array<[Object3D, Vector3]> = [];
  const savedVis: Array<[Object3D, boolean]> = [];
  const skinnedMeshes: Array<{ skeleton?: { update: () => void } }> = [];
  const cull = (o: Object3D): void => {
    if (o === held) return;
    const isBone = (o as { isBone?: boolean }).isBone;
    if (isBone && FPS_COLLAPSE_HEAD_BONE_RE.test(o.name)) {
      savedScales.push([o, o.scale.clone()]);
      o.scale.set(0.0001, 0.0001, 0.0001);
    }
    if ((o as { isMesh?: boolean }).isMesh) {
      const label = `${o.parent?.name ?? ''} ${o.name ?? ''}`.trim();
      if (o.visible && (FPS_HIDE_HEAD_MESH_RE.test(o.name) || /\b(head|helmet|visor|hair|eyelash|eyebrow)\b/i.test(label))) {
        savedVis.push([o, o.visible]);
        o.visible = false;
      }
      if ((o as { isSkinnedMesh?: boolean }).isSkinnedMesh) {
        skinnedMeshes.push(o as unknown as { skeleton?: { update: () => void } });
      }
    }
    for (const child of o.children) cull(child);
  };
  cull(root);
  root.updateMatrixWorld(true);
  for (const sm of skinnedMeshes) sm.skeleton?.update();
  try {
    return fn();
  } finally {
    for (const [o, sc] of savedScales) o.scale.copy(sc);
    for (const [o, vis] of savedVis) o.visible = vis;
    root.updateMatrixWorld(true);
    for (const sm of skinnedMeshes) sm.skeleton?.update();
  }
}

/**
 * Resolve `--views` names (comma list, named sets) and an optional explicit azimuth/elevation into views.
 * An explicit azimuth adds one custom view; an explicit elevation overrides named views' elevation.
 */
export function resolvePreviewViews(names: string[] = [], azimuth?: number, elevation?: number): PreviewView[] {
  const out: PreviewView[] = [];
  const expanded = names.flatMap((n) => PREVIEW_VIEW_SETS[n.trim()] ?? [n.trim()]).filter(Boolean);
  for (const name of expanded) {
    const v = PREVIEW_VIEWS[name];
    if (!v) {
      const known = [...Object.keys(PREVIEW_VIEWS), ...Object.keys(PREVIEW_VIEW_SETS)].join(', ');
      throw new Error(`unknown preview view "${name}" (known: ${known})`);
    }
    out.push({ label: name, azimuth: v.azimuth, elevation: v.mode && v.mode !== 'orbit' ? v.elevation : (elevation ?? v.elevation), mode: v.mode });
  }
  if (azimuth !== undefined && Number.isFinite(azimuth)) {
    const el = elevation ?? 8;
    out.push({ label: `az ${fmt(azimuth)}${el ? ` el ${fmt(el)}` : ''}`, azimuth, elevation: el });
  }
  if (!out.length) out.push({ label: 'front', ...PREVIEW_VIEWS.front });
  return out;
}

export interface MotionPreviewOptions {
  /** Character root (already in the scene graph or not; it is re-parented temporarily). */
  root: Object3D;
  rig: ControlRig;
  /** Motion to pose. Without a spec, the rig's current values are rendered at every time. */
  spec?: MotionSpec;
  times: number[];
  views: PreviewView[];
  /** Cell size in pixels (square). Default 384. */
  cellSize?: number;
  /** Sheet title; defaults to the spec name. */
  title?: string;
  background?: string;
  /** Reuse a renderer (the Author tab passes its own). */
  renderer?: WebGLRenderer;
  /** Plain frames for an unprimed viewer: no title, labels, reticle, aim HUD, gizmos or grid. */
  clean?: boolean;
  /** Optional bone name to frame closely (e.g. `hand_r`, `head`) instead of full body. */
  focusBone?: string;
  /** Optional game-matched FPS camera config for `fps` views. */
  fpsCamera?: Partial<FpsCameraConfig>;
  /** Optional explicit rest-space eye anchor for `fps` views. */
  eyeAnchorRest?: Vector3;
  /** Optional mounted weapon `Object3D` for barrel aim-axis HUD & 3D arrow overlay. */
  mountedPropObject?: Object3D;
  /** Optional weapon-local aim/muzzle frame (`weapon-rig/1` `aim`). */
  weaponAimFrame?: WeaponAimFrame;
  /** Optional full/partial `weapon-rig/1` (for gizmos, cutting edge, and moving-part articulation). */
  weaponRig?: Partial<WeaponRigSpec> | WeaponMetadataSpec;
  /** Render 3D `WeaponRigGizmo` overlay (cutting edge, grips, triggers, moving parts) on the mounted weapon. */
  showWeaponGizmos?: boolean;
  /** Optional `weaponIk` solver options (socket, aimFrame, offHandSocket, camera). */
  weaponIk?: Omit<SolveWeaponCameraSpaceOptions, 'warmStart'>;
  /** Frames already solved by `runMotion` for this spec, so repeated renders skip the whole-clip solve. */
  weaponIkTrack?: readonly { t: number; values: ControlValues }[];
  /** Optional reference clip rendered on a second character as a translucent overlay or side-by-side. */
  reference?: {
    root: Object3D;
    clip: AnimationClip;
    mode?: 'overlay' | 'side-by-side';
    postSolve?: () => void;
    label?: string;
  };
}

export interface MotionPreviewCell {
  row: number;
  col: number;
  time: number;
  view: PreviewView;
  camera: { position: [number, number, number]; target: [number, number, number]; fov: number };
  values: ControlValues;
  clamps: ClampReport[];
  overlaps: Array<{ a: string; b: string; depthMm: number }>;
  offHandSlipMm?: number;
  offHandClamped?: string[];
  weaponAim?: FpsWeaponAimSnapshot;
  meshCoverage?: FpsMeshCoverageSnapshot;
  /** Who covers the frame, and where the weapon sits in it. */
  framing?: FpsFramingSnapshot;
}

export interface MotionPreviewResult {
  canvas: HTMLCanvasElement;
  width: number;
  height: number;
  cellSize: number;
  title: string;
  cells: MotionPreviewCell[];
}

const fmt = (n: number) => String(Math.round(n * 100) / 100);
const r3 = (v: Vector3): [number, number, number] => [
  Math.round(v.x * 1000) / 1000,
  Math.round(v.y * 1000) / 1000,
  Math.round(v.z * 1000) / 1000,
];

const HEADER = 34;
const LABEL = 22;

interface SheetLayout {
  header: number;
  label: number;
  cellH: number;
}

/** Clean sheets drop the title and label strips, and all-fps clean sheets drop the letterbox bars too. */
function resolveSheetLayout(clean: boolean, views: PreviewView[], cellSize: number, aspect: number): SheetLayout {
  if (!clean) return { header: HEADER, label: LABEL, cellH: cellSize };
  const allFps = views.every((v) => v.mode === 'fps');
  return { header: 0, label: 0, cellH: allFps ? fpsRenderHeight(cellSize, aspect) : cellSize };
}

function fpsRenderHeight(cellSize: number, aspect: number): number {
  return Math.max(64, Math.min(cellSize, Math.round(cellSize / aspect)));
}

/** Plain daylight ground and sky, so a viewer judges the frame as a game picture instead of a debug sheet. */
function addCleanBackdrop(scene: Scene, floorY: number): () => void {
  scene.background = new Color('#9db0bd');
  // In half-metre rings: the software renderer gets the depth of 60 m triangles wrong, and they hid the hands in the game's view.
  const ground = new Mesh(new RingGeometry(0, 60, 48, 120).rotateX(-Math.PI / 2), new MeshStandardMaterial({ color: 0x77705f, roughness: 1 }));
  ground.position.y = floorY - 0.01;
  scene.add(ground);
  return () => {
    scene.remove(ground);
    ground.geometry.dispose();
    (ground.material as MeshStandardMaterial).dispose();
  };
}

function resolveFocusSide(focusBone?: string, weaponRig?: Partial<WeaponRigSpec> | WeaponMetadataSpec): 'L' | 'R' {
  if (focusBone) return /(?:_l|lefthand)$/i.test(focusBone) ? 'L' : 'R';
  return weaponRig?.side === 'L' ? 'L' : 'R';
}

const HAND_FRAME_DISTANCE_M = 0.62;
const HAND_FRAME_FOV_DEG = 30;

/**
 * Places `camera` on a hand-relative close-up. The palm side is the side the fingertips curl towards, so
 * it holds for either hand and any arm pose. Hands without finger bones fall back to a body-relative orbit.
 */
function placeHandCamera(
  camera: PerspectiveCamera,
  root: Object3D,
  view: PreviewView,
  side: 'L' | 'R',
  eye: Vector3,
): Vector3 {
  const s = side === 'L' ? 'l' : 'r';
  const long = side === 'L' ? 'Left' : 'Right';
  const find = (pattern: RegExp): Vector3 | null => {
    let hit: Object3D | null = null;
    root.traverse((o) => {
      if (!hit && pattern.test(o.name)) hit = o;
    });
    return hit ? (hit as Object3D).getWorldPosition(new Vector3()) : null;
  };
  const wrist = find(new RegExp(`^(hand_${s}|mixamorig:?${long}Hand)$`, 'i')) ?? new Vector3(0, 1.2, 0.3);
  const knuckle = find(new RegExp(`^middle_01_${s}$`, 'i'));
  const index = find(new RegExp(`^index_01_${s}$`, 'i'));
  const pinky = find(new RegExp(`^pinky_01_${s}$`, 'i'));
  const tip = find(new RegExp(`^middle_03_${s}$`, 'i'));
  camera.fov = HAND_FRAME_FOV_DEG;
  camera.aspect = 1;
  camera.near = 0.01;
  camera.far = 100;
  camera.up.set(0, 1, 0);

  let target = wrist;
  const dir = new Vector3();
  if (knuckle && index && pinky) {
    const distal = knuckle.clone().sub(wrist).normalize();
    const radial = index.clone().sub(pinky);
    radial.addScaledVector(distal, -radial.dot(distal)).normalize();
    const palm = new Vector3().crossVectors(distal, radial).normalize();
    // The right palm lies on +(distal x radial) and the left on the opposite side; curled fingertips confirm it.
    if (side === 'L') palm.negate();
    if (tip && tip.clone().sub(knuckle).dot(palm) < -0.01) palm.negate();
    target = knuckle.clone().lerp(wrist, 0.25).addScaledVector(palm, 0.025);
    const az = (view.azimuth * Math.PI) / 180;
    const el = (view.elevation * Math.PI) / 180;
    dir
      .addScaledVector(palm, Math.cos(el) * Math.cos(az))
      .addScaledVector(distal, Math.cos(el) * Math.sin(az))
      .addScaledVector(radial, Math.sin(el));
    camera.up.copy(Math.abs(view.elevation) > 60 ? distal : radial);
  } else {
    const az = ((view.azimuth + (side === 'R' ? 90 : -90)) * Math.PI) / 180;
    const el = (view.elevation * Math.PI) / 180;
    dir.set(Math.cos(el) * Math.sin(az), Math.sin(el), Math.cos(el) * Math.cos(az));
  }
  if (view.mode === 'hand-eye') {
    dir.copy(eye).sub(target).normalize();
    camera.up.set(0, 1, 0);
  }
  camera.position.copy(target).addScaledVector(dir.normalize(), HAND_FRAME_DISTANCE_M);
  if (!Number.isFinite(camera.position.lengthSq())) throw new Error('hand view: the hand has no valid position in this pose, so there is nothing to show');
  camera.lookAt(target);
  camera.updateProjectionMatrix();
  return target;
}

function attachTemporaryAimArrow(
  propObj?: Object3D,
  aimFrame?: WeaponAimFrame,
): { arrow: ArrowHelper | null; dispose: () => void } {
  if (!propObj || !aimFrame) return { arrow: null, dispose: () => {} };
  const dir = new Vector3(...aimFrame.axis);
  if (dir.lengthSq() < 1e-8) return { arrow: null, dispose: () => {} };
  dir.normalize();
  const origin = new Vector3(...aimFrame.origin);
  const muzzle = new Vector3(...aimFrame.muzzle);
  const len = Math.max(0.28, origin.distanceTo(muzzle) + 0.16);
  const arrow = new ArrowHelper(dir, origin, len, 0x38bdf8, 0.055, 0.032);
  arrow.name = '__preview_aim_arrow';
  propObj.add(arrow);
  return {
    arrow,
    dispose: () => {
      propObj.remove(arrow);
      arrow.dispose();
    },
  };
}

function drawFpsAimHudOverlay(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  padY: number,
  renderW: number,
  renderH: number,
  aimSnap?: FpsWeaponAimSnapshot,
  covSnap?: FpsMeshCoverageSnapshot,
  framing?: FpsFramingSnapshot,
  family?: FpsWeaponFamily,
): void {
  const isMelee = family === 'melee';
  const frameTop = y + padY;
  const cx = x + renderW * 0.5;
  const cy = frameTop + renderH * 0.5;

  if (aimSnap && !isMelee) {
    const mNdcX = aimSnap.muzzleProj.ndcX;
    const mNdcY = aimSnap.muzzleProj.ndcY;
    const fNdcX = aimSnap.farPointNdc[0];
    const fNdcY = aimSnap.farPointNdc[1];

    const toPx = (nx: number, ny: number): [number, number] => [
      x + (nx * 0.5 + 0.5) * renderW,
      frameTop + (0.5 - ny * 0.5) * renderH,
    ];
    const [mx, my] = toPx(Math.max(-1.2, Math.min(1.2, mNdcX)), Math.max(-1.2, Math.min(1.2, mNdcY)));
    const clampedFx = Math.max(-0.96, Math.min(0.96, fNdcX));
    const clampedFy = Math.max(-0.94, Math.min(0.94, fNdcY));
    const [fx, fy] = toPx(clampedFx, clampedFy);

    const aligned = Math.abs(aimSnap.aimYawDeg) <= 12 && Math.abs(aimSnap.aimPitchDeg) <= 12;
    const aimColor = aligned ? 'rgba(56, 224, 180, 0.92)' : 'rgba(251, 191, 36, 0.95)';

    ctx.save();
    ctx.beginPath();
    ctx.rect(x, frameTop, renderW, renderH);
    ctx.clip();

    if (aimSnap.muzzleProj.forwardM > 0.02) {
      ctx.setLineDash([4, 3]);
      ctx.strokeStyle = aimColor;
      ctx.lineWidth = 1.4;
      ctx.beginPath();
      ctx.moveTo(mx, my);
      ctx.lineTo(fx, fy);
      ctx.stroke();
      ctx.setLineDash([]);
    }

    if (!aligned) {
      ctx.strokeStyle = 'rgba(251, 113, 133, 0.55)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(cx, cy);
      ctx.lineTo(fx, fy);
      ctx.stroke();
    }

    ctx.strokeStyle = aimColor;
    ctx.fillStyle = aimSnap.farPointOnScreen ? 'rgba(15, 23, 42, 0.55)' : 'rgba(248, 113, 113, 0.9)';
    ctx.lineWidth = 1.6;
    const r = 5.5;
    ctx.beginPath();
    ctx.moveTo(fx, fy - r);
    ctx.lineTo(fx + r, fy);
    ctx.lineTo(fx, fy + r);
    ctx.lineTo(fx - r, fy);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
    ctx.restore();
  }

  if (aimSnap || covSnap) {
    const parts: string[] = [];
    let warn = false;
    if (aimSnap && !isMelee) {
      const ySign = aimSnap.aimYawDeg >= 0 ? '+' : '';
      const pSign = aimSnap.aimPitchDeg >= 0 ? '+' : '';
      parts.push(`aim ${ySign}${aimSnap.aimYawDeg.toFixed(1)}°/${pSign}${aimSnap.aimPitchDeg.toFixed(1)}°`);
      parts.push(`roll ${aimSnap.rollDeg.toFixed(0)}°`);
      if (Math.abs(aimSnap.aimYawDeg) > 12 || Math.abs(aimSnap.aimPitchDeg) > 12 || Math.abs(aimSnap.rollDeg) > 22) {
        warn = true;
      }
    }
    if (covSnap) {
      parts.push(`cov ${covSnap.screenCoveragePct.toFixed(0)}%`);
      if (covSnap.screenCoveragePct > 38) warn = true;
      if (covSnap.centerConeOccluded) {
        parts.push('OCCLUDED');
        warn = true;
      } else if (covSnap.meshNearClipped) {
        parts.push('NEAR-CLIP');
        warn = true;
      }
    }
    if (framing) {
      const { arm, handL, handR } = framing.coveragePct;
      parts.push(`weapon ${framing.coveragePct.weapon.toFixed(0)}% · arms ${(arm + handL + handR).toFixed(0)}%`);
    }
    const barH = 18;
    const barY = frameTop + renderH - barH;
    ctx.fillStyle = warn ? 'rgba(120, 28, 28, 0.82)' : 'rgba(15, 23, 34, 0.78)';
    ctx.fillRect(x + 1, barY, renderW - 2, barH);
    ctx.font = 'bold 10.5px monospace';
    ctx.fillStyle = warn ? '#fde68a' : '#86efac';
    ctx.textBaseline = 'middle';
    ctx.fillText(parts.join(' · '), x + 6, barY + barH / 2, renderW - 12);
  }
}

/** Render a contact sheet: rows = times, columns = views. The rig is reset afterwards. */
export function renderMotionPreviewSheet(options: MotionPreviewOptions): MotionPreviewResult {
  const { root, rig } = options;
  const cellSize = Math.max(96, Math.min(2048, Math.round(options.cellSize ?? 384)));
  const times = options.times.length ? options.times : [0];
  const views = options.views.length ? options.views : resolvePreviewViews();
  const compiled = options.spec ? compileMotion(options.spec, rig) : undefined;
  if (compiled?.errors.length) throw new Error(`motion spec has errors:\n${compiled.errors.join('\n')}`);
  const title = options.title ?? options.spec?.name ?? 'Pose';

  const prevParent = root.parent;
  const prevRootPos = root.position.clone();
  const scene = new Scene();
  scene.background = new Color(options.background ?? '#2b2f36');
  scene.add(new HemisphereLight(0xdfe8ff, 0x3a3228, 1.6));
  scene.add(new AmbientLight(0xffffff, 0.25));
  const key = new DirectionalLight(0xffffff, 2.2);
  key.position.set(1.5, 3, 2.5);
  scene.add(key);
  const rim = new DirectionalLight(0xbfd4ff, 0.9);
  rim.position.set(-2, 2, -2.5);
  scene.add(rim);
  scene.add(root);

  // Optional reference character (overlay ghost or side-by-side).
  const ref = options.reference;
  const refMode = ref?.mode ?? 'overlay';
  const refPrevParent = ref?.root.parent ?? null;
  const refPrevPos = ref?.root.position.clone() ?? null;
  const refSavedMats = new Map<Mesh, Material | Material[]>();
  let refGhostMat: MeshStandardMaterial | null = null;
  let refMixer: AnimationMixer | null = null;
  if (ref) {
    if (refMode === 'side-by-side') {
      root.position.x -= 0.48;
      ref.root.position.x += 0.48;
    } else {
      refGhostMat = new MeshStandardMaterial({
        color: 0x38bdf8,
        emissive: 0x0c4a6e,
        emissiveIntensity: 0.35,
        roughness: 0.5,
        metalness: 0.0,
        transparent: true,
        opacity: 0.38,
        depthWrite: false,
      });
      ref.root.traverse((o) => {
        const m = o as Mesh;
        if (m.isMesh) {
          refSavedMats.set(m, m.material);
          m.material = refGhostMat!;
          m.renderOrder = 2;
        }
      });
    }
    scene.add(ref.root);
    refMixer = new AnimationMixer(ref.root);
    refMixer.clipAction(ref.clip).play();
  }

  // Pose every time first so the framing is shared by all cells (consistent scale across the sheet).
  const checker = createCollisionChecker(rig, rig.profile.collision);
  const poses: Array<{
    values: ControlValues;
    clamps: ClampReport[];
    overlaps: MotionPreviewCell['overlaps'];
    offHandSlipMm?: number;
    offHandClamped?: string[];
  }> = [];
  const bounds = new Box3();
  const tmp = new Box3();
  const p = new Vector3();
  const ikOptions = {
    camera: options.fpsCamera,
    eyeAnchorRest: options.eyeAnchorRest,
    aimFrame: options.weaponAimFrame,
    weaponRig: options.weaponRig,
    ...(options.weaponIk ?? {}),
  };
  // Solve the whole clip once so every cell shows the arm pose the bake will use.
  const ikTrack =
    compiled && compiled.weaponIkChannels.length > 0
      ? (options.weaponIkTrack ?? solveWeaponIkTrack(compiled, rig, frameTimes(compiled), ikOptions))
      : [];
  for (const t of times) {
    let applied: { values: ControlValues; clamps: ClampReport[] };
    let offHandSlipMm: number | undefined;
    let offHandClamped: string[] | undefined;
    if (compiled) {
      const clampedT = Math.min(Math.max(t, 0), compiled.duration);
      const raw = evaluateMotionAt(compiled, clampedT);
      if (compiled.weaponIkChannels.length > 0) {
        const wTargets = evaluateWeaponIkAt(compiled, clampedT);
        for (const side of ['R', 'L'] as const) {
          const wt = wTargets[side];
          if (!wt) continue;
          const solved = solveWeaponInCameraSpace(rig, wt, raw, {
            ...ikOptions,
            warmStart: nearestTrackValues(ikTrack, clampedT),
          });
          Object.assign(raw, solved.controls);
          if (solved.offHandPosErrorMm !== undefined) {
            offHandSlipMm = solved.offHandPosErrorMm;
            offHandClamped = solved.offHandClampedControls;
          }
        }
      }
      applied = rig.apply(raw, raw);
    } else {
      applied = { values: rig.measure(), clamps: [] };
    }
    root.updateMatrixWorld(true);
    tmp.setFromObject(root, true);
    if (!tmp.isEmpty()) bounds.union(tmp);
    for (const b of rig.bones) bounds.expandByPoint(b.getWorldPosition(p));
    if (ref && refMixer) {
      refMixer.setTime(Math.min(Math.max(t, 0), Math.max(0, ref.clip.duration - 1e-5)));
      ref.postSolve?.();
      ref.root.updateMatrixWorld(true);
      tmp.setFromObject(ref.root, true);
      if (!tmp.isEmpty()) bounds.union(tmp);
    }
    const overlaps = checker.check().map((h) => ({ a: h.a, b: h.b, depthMm: Math.round(h.depth * 10000) / 10 }));
    poses.push({ values: applied.values, clamps: applied.clamps, overlaps, offHandSlipMm, offHandClamped });
  }
  if (bounds.isEmpty()) bounds.set(new Vector3(-0.5, 0, -0.5), new Vector3(0.5, 1.8, 0.5));
  const floorY = bounds.min.y;
  const sphere = bounds.getBoundingSphere(new Sphere());
  if (options.focusBone) {
    // Frame tightly around the requested bone (and its immediate children, e.g. hand + fingers).
    const focusBounds = new Box3();
    const fp = new Vector3();
    for (const b of rig.bones) {
      if (b.name === options.focusBone || b.parent?.name === options.focusBone || b.parent?.parent?.name === options.focusBone) {
        focusBounds.expandByPoint(b.getWorldPosition(fp));
      }
    }
    if (!focusBounds.isEmpty()) {
      focusBounds.expandByScalar(0.06);
      focusBounds.getBoundingSphere(sphere);
    }
  }
  const fov = 30;
  const dist = (sphere.radius * 1.08) / Math.sin((fov * Math.PI) / 360);

  const grid = new GridHelper(4, 16, 0x6b7380, 0x454b55);
  grid.position.y = floorY;
  scene.add(grid);
  // Facing marker: the character faces +Z.
  const facing = new ArrowHelper(new Vector3(0, 0, 1), new Vector3(0, floorY + 0.002, 0), 0.45, 0xf0b429, 0.1, 0.06);
  scene.add(facing);
  if (options.clean) {
    grid.visible = false;
    facing.visible = false;
  }
  const removeBackdrop = options.clean ? addCleanBackdrop(scene, floorY) : null;
  const aimArrow = attachTemporaryAimArrow(options.mountedPropObject, options.weaponAimFrame);
  let weaponGizmo: WeaponRigGizmoHandle | null = null;
  if (options.showWeaponGizmos && !options.clean && options.mountedPropObject) {
    const gizmoRig = options.weaponRig ?? (options.weaponAimFrame ? { aim: options.weaponAimFrame } : undefined);
    if (gizmoRig) {
      weaponGizmo = createWeaponRigGizmo(gizmoRig);
      options.mountedPropObject.add(weaponGizmo.group);
    }
  }

  const renderer = options.renderer ?? new WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
  const ownRenderer = !options.renderer;
  const prevSize = renderer.getSize(new Vector2());
  const prevRatio = renderer.getPixelRatio();
  renderer.setPixelRatio(1);
  renderer.setSize(cellSize, cellSize, false);

  const camera = new PerspectiveCamera(fov, 1, 0.01, 100);
  const sheet = document.createElement('canvas');
  // Single-view filmstrips lay out horizontally (up to 6 per row); multi-view grids keep rows = times, cols = views.
  const filmstrip = views.length === 1 && times.length > 1;
  const cols = filmstrip ? Math.min(6, times.length) : views.length;
  const rows = filmstrip ? Math.ceil(times.length / cols) : times.length;
  const width = cols * cellSize;
  const layout = resolveSheetLayout(options.clean === true, views, cellSize, defaultFpsCameraConfig(options.fpsCamera).aspect);
  const height = layout.header + rows * (layout.cellH + layout.label);
  sheet.width = width;
  sheet.height = height;
  const ctx = sheet.getContext('2d');
  if (!ctx) throw new Error('2D canvas unavailable');
  ctx.fillStyle = '#16181c';
  ctx.fillRect(0, 0, width, height);
  ctx.fillStyle = '#e8eaed';
  ctx.font = 'bold 16px sans-serif';
  ctx.textBaseline = 'middle';
  const refBadge = ref
    ? refMode === 'side-by-side'
      ? `  ·  Author (left) vs Ref${ref.label ? ' ' + ref.label : ''} (right)`
      : `  ·  Ref ghost (cyan)${ref.label ? ': ' + ref.label : ''}`
    : '';
  if (!options.clean) ctx.fillText(`${title}  ·  ${rig.profile.id}${refBadge}`, 10, HEADER / 2);

  const cells: MotionPreviewCell[] = [];
  times.forEach((t, timeIdx) => {
    const pose = poses[timeIdx];
    if (compiled) {
      rig.apply(pose.values, pose.values);
      applySpecHandGripsToRig(rig, options.spec);
    }
    const phases = options.spec ? evaluateSpecWeaponPartPhases(options.spec, t) : {};
    if (options.mountedPropObject && options.weaponRig) {
      applyWeaponMovingParts(options.mountedPropObject, options.weaponRig, phases);
      weaponGizmo?.update(options.weaponRig, phases);
    }
    root.updateMatrixWorld(true);
    if (ref && refMixer) {
      refMixer.setTime(Math.min(Math.max(t, 0), Math.max(0, ref.clip.duration - 1e-5)));
      ref.postSolve?.();
      ref.root.updateMatrixWorld(true);
    }
    views.forEach((view, viewIdx) => {
      const row = filmstrip ? Math.floor(timeIdx / cols) : timeIdx;
      const col = filmstrip ? timeIdx % cols : viewIdx;
      const x = col * cellSize;
      const y = layout.header + row * (layout.cellH + layout.label);

      let camFov = fov;
      let camTarget = sphere.center.clone();
      let cellAim: FpsWeaponAimSnapshot | undefined;
      let cellCov: FpsMeshCoverageSnapshot | undefined;
      let cellFraming: FpsFramingSnapshot | undefined;
      if (view.mode === 'fps') {
        const fpsCfg = defaultFpsCameraConfig(options.fpsCamera);
        const eye = computeFpsEyePosition(rig, fpsCfg, options.eyeAnchorRest);
        const { forward, up } = fpsCameraBasis(fpsCfg);
        camFov = fpsCfg.fovDeg;
        camTarget = eye.clone().add(forward);

        if (aimArrow.arrow) aimArrow.arrow.visible = false;

        // Render true aspect-matched (16:9) FPS frame centered inside the square cell
        const renderW = cellSize;
        const renderH = fpsRenderHeight(cellSize, fpsCfg.aspect);
        const padY = Math.floor((layout.cellH - renderH) / 2);
        renderer.setSize(renderW, renderH, false);
        camera.fov = fpsCfg.fovDeg;
        camera.aspect = renderW / renderH;
        camera.near = fpsCfg.nearM;
        camera.far = fpsCfg.farM;
        camera.position.copy(eye);
        camera.up.copy(up);
        camera.lookAt(camTarget);
        camera.updateProjectionMatrix();
        withFpsHeadCulled(root, options.mountedPropObject, () => {
          renderer.render(scene, camera);
          if (options.mountedPropObject && options.weaponAimFrame) {
            cellAim = inspectWeaponAim(options.mountedPropObject, options.weaponAimFrame, eye, fpsCfg);
            cellCov = inspectFpsMeshCoverage(root, eye, fpsCfg, { weaponObject: options.mountedPropObject });
            cellFraming = measureFpsFraming(root, eye, fpsCfg, { weaponObject: options.mountedPropObject });
          }
        });

        ctx.fillStyle = '#0d0f14';
        ctx.fillRect(x, y, cellSize, layout.cellH);
        ctx.drawImage(renderer.domElement, 0, 0, renderW, renderH, x, y + padY, renderW, renderH);

        // 16:9 frame border + safe-zone + crosshair reticle
        ctx.strokeStyle = 'rgba(99, 179, 237, 0.55)';
        ctx.lineWidth = 1;
        if (!options.clean) ctx.strokeRect(x + 0.5, y + padY + 0.5, renderW - 1, renderH - 1);
        if (fpsCfg.safeZone && !options.clean) {
          const sx = Math.round(renderW * 0.1);
          const sy = Math.round(renderH * 0.1);
          ctx.save();
          ctx.setLineDash([4, 4]);
          ctx.strokeStyle = 'rgba(255,255,255,0.22)';
          ctx.strokeRect(x + sx + 0.5, y + padY + sy + 0.5, renderW - sx * 2 - 1, renderH - sy * 2 - 1);
          ctx.restore();
        }
        if (fpsCfg.crosshair && !options.clean) {
          const cx = x + renderW * 0.5;
          const cy = y + padY + renderH * 0.5;
          ctx.strokeStyle = 'rgba(120, 255, 160, 0.85)';
          ctx.lineWidth = 1.5;
          ctx.beginPath();
          ctx.moveTo(cx - 8, cy); ctx.lineTo(cx - 2.5, cy);
          ctx.moveTo(cx + 2.5, cy); ctx.lineTo(cx + 8, cy);
          ctx.moveTo(cx, cy - 8); ctx.lineTo(cx, cy - 2.5);
          ctx.moveTo(cx, cy + 2.5); ctx.lineTo(cx, cy + 8);
          ctx.stroke();
        }
        if (!options.clean) drawFpsAimHudOverlay(ctx, x, y, padY, renderW, renderH, cellAim, cellCov, cellFraming, fpsWeaponFamily(options.weaponRig?.recipe));

        // Restore square orbit renderer dimensions
        renderer.setSize(cellSize, cellSize, false);
        camera.fov = fov;
        camera.aspect = 1;
        camera.near = 0.01;
        camera.far = 100;
      } else if (view.mode === 'hand' || view.mode === 'hand-eye') {
        if (aimArrow.arrow) aimArrow.arrow.visible = false;
        const eye = computeFpsEyePosition(rig, defaultFpsCameraConfig(options.fpsCamera), options.eyeAnchorRest);
        camFov = HAND_FRAME_FOV_DEG;
        camTarget = placeHandCamera(camera, root, view, resolveFocusSide(options.focusBone, options.weaponRig), eye);
        withFpsHeadCulled(root, options.mountedPropObject, () => renderer.render(scene, camera));
        ctx.drawImage(renderer.domElement, 0, 0, cellSize, cellSize, x, y, cellSize, cellSize);
      } else {
        if (aimArrow.arrow) aimArrow.arrow.visible = !options.clean;
        const az = (view.azimuth * Math.PI) / 180;
        const el = (Math.min(89.5, Math.max(-89.5, view.elevation)) * Math.PI) / 180;
        camera.fov = fov;
        camera.aspect = 1;
        camera.near = 0.01;
        camera.far = 100;
        camera.position.set(
          sphere.center.x + dist * Math.cos(el) * Math.sin(az),
          sphere.center.y + dist * Math.sin(el),
          sphere.center.z + dist * Math.cos(el) * Math.cos(az),
        );
        camera.up.set(0, 1, 0);
        camera.lookAt(sphere.center);
        camera.updateProjectionMatrix();
        renderer.render(scene, camera);
        ctx.drawImage(renderer.domElement, 0, 0, cellSize, cellSize, x, y, cellSize, cellSize);
      }

      cells.push({
        row,
        col,
        time: t,
        view,
        camera: { position: r3(camera.position), target: r3(camTarget), fov: camFov },
        values: pose.values,
        clamps: pose.clamps,
        overlaps: pose.overlaps,
        ...(pose.offHandSlipMm !== undefined ? { offHandSlipMm: pose.offHandSlipMm } : {}),
        ...(pose.offHandClamped?.length ? { offHandClamped: pose.offHandClamped } : {}),
        ...(cellAim ? { weaponAim: cellAim } : {}),
        ...(cellCov ? { meshCoverage: cellCov } : {}),
        ...(cellFraming ? { framing: cellFraming } : {}),
      });
      if (options.clean) return;

      // Label strip under the cell.
      ctx.fillStyle = '#1f2228';
      ctx.fillRect(x, y + cellSize, cellSize, LABEL);
      ctx.font = '12px sans-serif';
      ctx.fillStyle = '#cfd3da';
      const viewDesc =
        view.mode === 'fps'
          ? `t=${t.toFixed(2)}s · fps (fov ${fmt(camFov)}° 16:9)`
          : `t=${t.toFixed(2)}s · ${view.label}${view.mode ? '' : ` (az ${fmt(view.azimuth)}, el ${fmt(view.elevation)})`}`;
      ctx.fillText(viewDesc, x + 6, y + cellSize + LABEL / 2);
      let topBannerY = y;
      if (pose.overlaps.length) {
        ctx.fillStyle = 'rgba(200,40,40,0.85)';
        ctx.fillRect(x, topBannerY, cellSize, 18);
        ctx.fillStyle = '#fff';
        ctx.font = 'bold 11px sans-serif';
        const txt = pose.overlaps.map((o) => `${o.a}×${o.b} ${o.depthMm}mm`).join(', ');
        ctx.fillText(`overlap: ${txt}`, x + 4, topBannerY + 9, cellSize - 8);
        topBannerY += 18;
      }
      if (pose.offHandSlipMm !== undefined && pose.offHandSlipMm > 20) {
        const severe = pose.offHandSlipMm > 45;
        ctx.fillStyle = severe ? 'rgba(210,55,40,0.90)' : 'rgba(202,128,16,0.90)';
        ctx.fillRect(x, topBannerY, cellSize, 18);
        ctx.fillStyle = '#fff';
        ctx.font = 'bold 11px sans-serif';
        const clampsTxt = pose.offHandClamped?.length ? ` · clamped: ${pose.offHandClamped.slice(0, 2).join(', ')}` : '';
        ctx.fillText(
          `2H off-hand slip ${pose.offHandSlipMm.toFixed(0)}mm${clampsTxt} — adjust motion`,
          x + 4,
          topBannerY + 9,
          cellSize - 8,
        );
      }
      ctx.strokeStyle = '#000';
      ctx.strokeRect(x + 0.5, y + 0.5, cellSize - 1, cellSize + LABEL - 1);
    });
  });

  // Restore.
  scene.remove(root);
  root.position.copy(prevRootPos);
  if (prevParent) prevParent.add(root);
  if (ref) {
    refMixer?.stopAllAction();
    scene.remove(ref.root);
    if (refPrevPos) ref.root.position.copy(refPrevPos);
    for (const [m, mat] of refSavedMats) {
      m.material = mat;
      m.renderOrder = 0;
    }
    refGhostMat?.dispose();
    if (refPrevParent) refPrevParent.add(ref.root);
  }
  grid.geometry.dispose();
  (Array.isArray(grid.material) ? grid.material : [grid.material]).forEach((m) => m.dispose());
  facing.dispose();
  removeBackdrop?.();
  aimArrow.dispose();
  weaponGizmo?.dispose();
  rig.reset();
  root.updateMatrixWorld(true);
  if (ownRenderer) renderer.dispose();
  else {
    renderer.setPixelRatio(prevRatio);
    renderer.setSize(prevSize.x, prevSize.y, false);
  }
  return { canvas: sheet, width, height, cellSize, title, cells };
}

export interface GlbMotionPreviewOptions {
  /** Primary loaded GLB scene root. */
  root: Object3D;
  /** Optional animation clip to play on `root` (when omitted, renders rest pose). */
  clip?: AnimationClip;
  /** Label shown in header / corner badge for primary asset. */
  label?: string;
  /** Timestamps (seconds) to sample. */
  times: number[];
  /** Views to render. */
  views: PreviewView[];
  /** Square cell size in pixels (default 384). */
  cellSize?: number;
  /** Contact sheet title. */
  title?: string;
  /** Background hex color (default `#232730`). */
  background?: string;
  /** Force articulated bone-capsule skeleton visualization even if meshes exist. */
  showSkeleton?: boolean;
  /** Optional game-matched FPS camera config for `fps` views. */
  fpsCamera?: Partial<FpsCameraConfig>;
  /** Optional explicit rest-space eye anchor `[x, y, z]` (e.g. from `asset.extras.parabot.eyeMidpoint`). */
  eyeAnchorRest?: Vector3 | [number, number, number];
  /** Optional bone name to frame closely on orbit views (e.g. `hand_r` for 4-angle grip proof). */
  focusBone?: string;
  /** Optional mounted weapon `Object3D` for barrel aim-axis HUD & 3D arrow overlay. */
  mountedPropObject?: Object3D;
  /** Optional weapon-local aim/muzzle frame (`weapon-rig/1` `aim`). */
  weaponAimFrame?: WeaponAimFrame;
  /** Optional full/partial `weapon-rig/1` (for gizmos, cutting edge, and moving-part articulation). */
  weaponRig?: Partial<WeaponRigSpec> | WeaponMetadataSpec;
  /** Render 3D `WeaponRigGizmo` overlay (cutting edge, grips, triggers, moving parts) on the mounted weapon. */
  showWeaponGizmos?: boolean;
  /** Optional callback returning moving-part phases `{ pump: 0..1 }` at timestamp `t`. */
  weaponPartPhasesAt?: (t: number) => Record<string, number>;
  /** Optional reuse WebGLRenderer. */
  renderer?: WebGLRenderer;
  /** Plain frames for an unprimed viewer: no title, labels, reticle, aim HUD, gizmos or grid. */
  clean?: boolean;
  /** Keep the 25 cm floor grid visible even in `clean` mode (recommended for third-person video critique). */
  keepFloorGrid?: boolean;
  /** Lay 4 views at a single timestamp out in a 2x2 grid instead of a 4x1 strip. */
  quadGrid?: boolean;
  /** Optional `station-spec/1` wireframe/translucent proxies & contact rings rendered in the scene. */
  station?: StationSpec;
  /** Author-only motion diagnostics (jerk-colored trails, green/red foot contact dots, CoM plumb-line). Never shown when `clean` is true. */
  diagnosticsOverlay?: boolean;
  /** Optional pre-computed world bounds locking camera framing identically across all video frames. */
  fixedBounds?: Box3;
  /** Optional second GLB asset for side-by-side or translucent overlay comparison. */
  reference?: {
    root: Object3D;
    clip?: AnimationClip;
    mode?: 'overlay' | 'side-by-side';
    label?: string;
    showSkeleton?: boolean;
  };
}

export interface GlbMotionPreviewCell {
  row: number;
  col: number;
  time: number;
  view: PreviewView;
  subject: 'primary' | 'reference' | 'overlay';
  camera: { position: [number, number, number]; target: [number, number, number]; fov: number };
  weaponAim?: FpsWeaponAimSnapshot;
  meshCoverage?: FpsMeshCoverageSnapshot;
  /** Who covers the frame, and where the weapon sits in it. */
  framing?: FpsFramingSnapshot;
}

export interface GlbMotionPreviewResult {
  canvas: HTMLCanvasElement;
  width: number;
  height: number;
  cellSize: number;
  title: string;
  cells: GlbMotionPreviewCell[];
}

function classifyBoneVizRole(name: string): 'left' | 'right' | 'center' | 'torso' | 'foot' {
  const n = name.toLowerCase();
  if (/(?:_l$|\.l$|left$)/.test(n)) return 'left';
  if (/(?:_r$|\.r$|right$)/.test(n)) return 'right';
  if (/(?:_c$|\.c$)/.test(n)) return 'center';
  if (/paw|hoof|toe|foot|tarsus/.test(n)) return 'foot';
  return 'torso';
}

/**
 * Attaches lightweight articulated capsule + joint-sphere proxy geometry directly onto a
 * skeleton hierarchy so skeleton-only creature/humanoid GLBs render with razor-sharp anatomical
 * readability (left = cyan, right = coral, spine/head/tail = warm sand, ground at y = 0).
 */
function attachBoneRigProxy(
  root: Object3D,
  palette: 'primary' | 'reference' = 'primary',
): () => void {
  const added: Array<{ parent: Object3D; child: Object3D }> = [];
  const geos: Array<{ dispose(): void }> = [];
  const mats: MeshStandardMaterial[] = [];

  const mkMat = (hex: number, rough = 0.42) => {
    const m = new MeshStandardMaterial({ color: hex, roughness: rough, metalness: 0.08 });
    mats.push(m);
    return m;
  };

  const roleMats =
    palette === 'primary'
      ? {
          torso: mkMat(0xe6c88a),
          left: mkMat(0x38bdf8),
          right: mkMat(0xfb7185),
          center: mkMat(0x34d399),
          foot: mkMat(0xfbbf24),
          joint: mkMat(0xf8fafc, 0.3),
        }
      : {
          torso: mkMat(0x93c5fd),
          left: mkMat(0x2dd4bf),
          right: mkMat(0xfdba74),
          center: mkMat(0xa78bfa),
          foot: mkMat(0xfde047),
          joint: mkMat(0xe2e8f0, 0.3),
        };

  const sphereGeo = new SphereGeometry(1, 10, 8);
  const cylGeo = new CylinderGeometry(0.68, 1.0, 1, 10);
  geos.push(sphereGeo, cylGeo);

  const bones: Object3D[] = [];
  root.traverse((o) => {
    if ((o as Bone).isBone || (o !== root && o.children.some((c) => (c as Bone).isBone))) {
      bones.push(o);
    }
  });
  // Fallback when GLTFLoader imported bone nodes as plain Object3Ds (skeleton-only GLB without skin)
  if (bones.length === 0) {
    root.traverse((o) => {
      if (o !== root && !(o as Mesh).isMesh && o.name) bones.push(o);
    });
  }

  root.updateMatrixWorld(true);
  const upY = new Vector3(0, 1, 0);
  const dir = new Vector3();
  const q = new Quaternion();

  for (const b of bones) {
    const isOriginRoot = b.name === 'root' || b.name === 'Armature';
    const childJoints = b.children.filter((c) => !(c as Mesh).isMesh && c.name);
    let maxLen = 0;

    if (!isOriginRoot) {
      for (const c of childJoints) {
        const len = c.position.length();
        if (len < 0.004) continue;
        if (len > maxLen) maxLen = len;
        const role = classifyBoneVizRole(c.name || b.name);
        const isSpine = /pelvis|spine|chest|neck|head|body/.test((b.name + ' ' + c.name).toLowerCase());
        const rad = Math.max(0.010, Math.min(isSpine ? 0.052 : 0.034, len * (isSpine ? 0.22 : 0.14)));

        const seg = new Mesh(cylGeo, roleMats[role]);
        seg.name = '__preview_bone_seg';
        dir.copy(c.position).normalize();
        q.setFromUnitVectors(upY, dir);
        seg.position.copy(c.position).multiplyScalar(0.5);
        seg.quaternion.copy(q);
        seg.scale.set(rad, len, rad);
        b.add(seg);
        added.push({ parent: b, child: seg });
      }
      const jRad = Math.max(0.012, Math.min(0.044, (maxLen > 0 ? maxLen : 0.08) * 0.17));
      const jMesh = new Mesh(sphereGeo, roleMats.joint);
      jMesh.name = '__preview_joint_dot';
      jMesh.scale.setScalar(jRad);
      b.add(jMesh);
      added.push({ parent: b, child: jMesh });
    }
  }

  return () => {
    for (const { parent, child } of added) parent.remove(child);
    for (const g of geos) g.dispose();
    for (const m of mats) m.dispose();
  };
}

function hasVisibleMesh(obj: Object3D): boolean {
  let found = false;
  obj.traverse((o) => {
    if ((o as Mesh).isMesh && o.visible) found = true;
  });
  return found;
}

function measureObjectBounds(obj: Object3D): Box3 {
  const b = new Box3();
  const tmp = new Box3();
  const p = new Vector3();
  obj.updateMatrixWorld(true);
  obj.traverse((o) => {
    if ((o as Mesh).isMesh && o.visible) {
      tmp.setFromObject(o);
      if (!tmp.isEmpty()) b.union(tmp);
    } else if (o !== obj && o.name && o.name !== 'root') {
      b.expandByPoint(o.getWorldPosition(p));
    }
  });
  return b;
}

function attachStationProxies(scene: Scene, station: StationSpec, clean: boolean): () => void {
  const group = new Group();
  group.name = '__station_proxies';
  const geos: BufferGeometry[] = [];
  const mats: Material[] = [];

  for (const p of station.proxies ?? []) {
    const geo =
      p.shape === 'cylinder'
        ? new CylinderGeometry(p.size[0] * 0.5, p.size[2] * 0.5, p.size[1], 16)
        : new BoxGeometry(p.size[0], p.size[1], p.size[2]);
    const color = new Color(p.color ?? '#94a3b8');
    const fillMat = new MeshStandardMaterial({
      color,
      roughness: 0.7,
      metalness: 0.1,
      transparent: true,
      opacity: clean ? 0.42 : 0.34,
      depthWrite: false,
    });
    const mesh = new Mesh(geo, fillMat);
    mesh.position.set(p.center[0], p.center[1], p.center[2]);
    group.add(mesh);

    const edgesGeo = new EdgesGeometry(geo);
    const edgesMat = new LineBasicMaterial({ color, transparent: true, opacity: 0.85 });
    const wire = new LineSegments(edgesGeo, edgesMat);
    wire.position.copy(mesh.position);
    group.add(wire);

    geos.push(geo, edgesGeo);
    mats.push(fillMat, edgesMat);
  }

  if (station.workSurface && !clean) {
    const ws = station.workSurface;
    const wsGeo = new BoxGeometry(ws.size[0], Math.max(0.01, ws.size[1]), ws.size[2]);
    const wsEdges = new EdgesGeometry(wsGeo);
    const wsMat = new LineBasicMaterial({ color: 0xf59e0b, transparent: true, opacity: 0.9 });
    const wsWire = new LineSegments(wsEdges, wsMat);
    wsWire.position.set(ws.center[0], ws.center[1], ws.center[2]);
    group.add(wsWire);
    geos.push(wsGeo, wsEdges);
    mats.push(wsMat);
  }

  if (!clean && station.objectLocalContacts) {
    const sGeo = new SphereGeometry(0.025, 10, 8);
    const sMat = new MeshBasicMaterial({ color: 0x38bdf8, wireframe: true });
    geos.push(sGeo);
    mats.push(sMat);
    for (const c of station.objectLocalContacts) {
      const m = new Mesh(sGeo, sMat);
      m.position.set(c.position[0], c.position[1], c.position[2]);
      group.add(m);
    }
  }

  scene.add(group);
  return () => {
    scene.remove(group);
    for (const g of geos) g.dispose();
    for (const m of mats) m.dispose();
  };
}

function attachMotionDiagnosticsOverlay(
  scene: Scene,
  root: Object3D,
  clip: AnimationClip | undefined,
  evalTime: number,
  floorY: number,
): () => void {
  const group = new Group();
  group.name = '__motion_diagnostics';
  const geos: BufferGeometry[] = [];
  const mats: Material[] = [];

  const findByPattern = (re: RegExp): Object3D | undefined => {
    let hit: Object3D | undefined;
    root.traverse((o) => {
      if (!hit && o.name && re.test(o.name)) hit = o;
    });
    return hit;
  };
  const pelvis = findByPattern(/^(?:pelvis|mixamorig:?Hips|Hips)$/i);
  const tracked: Array<{ node: Object3D; isFoot: boolean }> = [];
  for (const [re, isFoot] of [
    [/^(?:hand_l|mixamorig:?LeftHand|LeftHand)$/i, false],
    [/^(?:hand_r|mixamorig:?RightHand|RightHand)$/i, false],
    [/^(?:ball_l|foot_l|mixamorig:?LeftToeBase|mixamorig:?LeftFoot)$/i, true],
    [/^(?:ball_r|foot_r|mixamorig:?RightToeBase|mixamorig:?RightFoot)$/i, true],
  ] as const) {
    const n = findByPattern(re);
    if (n) tracked.push({ node: n, isFoot });
  }

  // CoM plumb-line from pelvis straight to floor
  if (pelvis) {
    const pp = pelvis.getWorldPosition(new Vector3());
    const plumbGeo = new BufferGeometry().setFromPoints([pp, new Vector3(pp.x, floorY + 0.005, pp.z)]);
    const plumbMat = new LineBasicMaterial({ color: 0xfacc15 });
    group.add(new Line(plumbGeo, plumbMat));
    const discGeo = new CylinderGeometry(0.055, 0.055, 0.004, 16);
    const discMat = new MeshBasicMaterial({ color: 0xfacc15 });
    const disc = new Mesh(discGeo, discMat);
    disc.position.set(pp.x, floorY + 0.004, pp.z);
    group.add(disc);
    geos.push(plumbGeo, discGeo);
    mats.push(plumbMat, discMat);
  }

  // Sample short history window [evalTime - 0.5s .. evalTime] for trails & foot-contact dots
  if (clip && clip.duration > 1e-4 && tracked.length > 0) {
    const saved = new Map<Object3D, { p: Vector3; q: Quaternion; s: Vector3 }>();
    root.traverse((o) => saved.set(o, { p: o.position.clone(), q: o.quaternion.clone(), s: o.scale.clone() }));
    const mixer = new AnimationMixer(root);
    mixer.clipAction(clip).play();
    const steps = 16;
    const windowSec = Math.min(0.55, clip.duration);
    const dt = windowSec / Math.max(1, steps - 1);
    const trails: Vector3[][] = tracked.map(() => []);

    for (let i = 0; i < steps; i++) {
      const ts = Math.max(0, evalTime - windowSec + i * dt);
      mixer.setTime(Math.min(Math.max(0, clip.duration - 1e-5), ts));
      root.updateMatrixWorld(true);
      for (let ti = 0; ti < tracked.length; ti++) {
        trails[ti].push(tracked[ti].node.getWorldPosition(new Vector3()));
      }
    }
    mixer.stopAllAction();
    for (const [o, st] of saved.entries()) {
      o.position.copy(st.p);
      o.quaternion.copy(st.q);
      o.scale.copy(st.s);
    }
    root.updateMatrixWorld(true);

    const dotGeo = new CylinderGeometry(0.045, 0.045, 0.008, 14);
    geos.push(dotGeo);
    for (let ti = 0; ti < tracked.length; ti++) {
      const pts = trails[ti];
      if (pts.length < 2) continue;
      // Vertex-colored trail: cyan (smooth) -> amber -> red (high local acceleration)
      const posArr: number[] = [];
      const colArr: number[] = [];
      const c = new Color();
      for (let i = 0; i < pts.length; i++) {
        posArr.push(pts[i].x, pts[i].y, pts[i].z);
        let acc = 0;
        if (i > 0 && i < pts.length - 1 && dt > 1e-5) {
          const v1 = pts[i].clone().sub(pts[i - 1]).divideScalar(dt);
          const v2 = pts[i + 1].clone().sub(pts[i]).divideScalar(dt);
          acc = v2.sub(v1).length() / dt;
        }
        const heat = Math.min(1, acc / 25);
        c.setRGB(0.15 + 0.85 * heat, 0.88 - 0.65 * heat, 0.92 * (1 - heat));
        colArr.push(c.r, c.g, c.b);
      }
      const tGeo = new BufferGeometry();
      tGeo.setAttribute('position', new Float32BufferAttribute(posArr, 3));
      tGeo.setAttribute('color', new Float32BufferAttribute(colArr, 3));
      const tMat = new LineBasicMaterial({ vertexColors: true });
      group.add(new Line(tGeo, tMat));
      geos.push(tGeo);
      mats.push(tMat);

      if (tracked[ti].isFoot) {
        const cur = pts[pts.length - 1];
        const prev = pts[pts.length - 2];
        const nearFloor = cur.y - floorY <= 0.095;
        if (nearFloor) {
          const hSpeed = dt > 1e-5 ? Math.hypot(cur.x - prev.x, cur.z - prev.z) / dt : 0;
          const sliding = hSpeed > 0.25;
          const dotMat = new MeshBasicMaterial({ color: sliding ? 0xef4444 : 0x22c55e });
          const dot = new Mesh(dotGeo, dotMat);
          dot.position.set(cur.x, floorY + 0.006, cur.z);
          group.add(dot);
          mats.push(dotMat);
        }
      }
    }
  }

  scene.add(group);
  return () => {
    scene.remove(group);
    for (const g of geos) g.dispose();
    for (const m of mats) m.dispose();
  };
}

/**
 * Computes unified bounding box for a GLB + optional clip across evenly sampled timestamps so
 * `--video` renders keep a rock-steady locked camera across all frames.
 */
export function measureGlbClipBounds(root: Object3D, clip?: AnimationClip, samples = 16): Box3 {
  const bounds = new Box3();
  const saved = new Map<Object3D, { p: Vector3; q: Quaternion; s: Vector3 }>();
  root.traverse((o) => saved.set(o, { p: o.position.clone(), q: o.quaternion.clone(), s: o.scale.clone() }));
  const mixer = clip ? new AnimationMixer(root) : null;
  mixer?.clipAction(clip!).play();
  const dur = Math.max(0, clip?.duration ?? 0);
  const n = clip && dur > 1e-4 ? Math.max(2, samples) : 1;
  for (let i = 0; i < n; i++) {
    if (mixer && clip) {
      const t = n > 1 ? (i / (n - 1)) * dur : 0;
      mixer.setTime(i === n - 1 && dur > 1e-4 ? Math.max(0, dur - 1e-5) : t);
    }
    const b = measureObjectBounds(root);
    if (!b.isEmpty()) bounds.union(b);
  }
  mixer?.stopAllAction();
  for (const [o, st] of saved.entries()) {
    o.position.copy(st.p);
    o.quaternion.copy(st.q);
    o.scale.copy(st.s);
  }
  root.updateMatrixWorld(true);
  return bounds;
}

/**
 * Renders a zero-server labelled contact sheet for ANY animated or static GLB (Paracritter creature,
 * skeleton-only clip pack, or skinned mesh), with optional `side-by-side` paired exact-camera
 * comparison against a second reference GLB!
 */
export function renderGlbMotionPreviewSheet(options: GlbMotionPreviewOptions): GlbMotionPreviewResult {
  const { root, clip } = options;
  const cellSize = Math.max(96, Math.min(2048, Math.round(options.cellSize ?? 384)));
  const times = options.times.length ? options.times : [0];
  const views = options.views.length ? options.views : resolvePreviewViews(['side', 'three-quarter-right']);
  const primaryLabel = options.label ?? clip?.name ?? 'Baked';
  const title = options.title ?? (clip?.name ? `${primaryLabel} · ${clip.name}` : primaryLabel);

  const prevParent = root.parent;
  const prevRootPos = root.position.clone();

  const ref = options.reference;
  const refMode = ref?.mode ?? 'side-by-side';
  const refPrevParent = ref?.root.parent ?? null;
  const refPrevPos = ref?.root.position.clone() ?? null;
  const refLabel = ref?.label ?? ref?.clip?.name ?? 'Reference';

  const cleanups: Array<() => void> = [];
  if (options.showSkeleton || !hasVisibleMesh(root)) {
    cleanups.push(attachBoneRigProxy(root, 'primary'));
  }
  if (ref && (ref.showSkeleton || !hasVisibleMesh(ref.root))) {
    cleanups.push(attachBoneRigProxy(ref.root, 'reference'));
  }

  const scene = new Scene();
  scene.background = new Color(options.background ?? '#22262f');
  scene.add(new HemisphereLight(0xe5eeff, 0x3b352c, 1.65));
  scene.add(new AmbientLight(0xffffff, 0.28));
  const key = new DirectionalLight(0xffffff, 2.2);
  key.position.set(2.2, 4.0, 3.0);
  scene.add(key);
  const rim = new DirectionalLight(0xbfd4ff, 0.95);
  rim.position.set(-2.5, 2.4, -2.8);
  scene.add(rim);

  const primaryGroup = new Group();
  primaryGroup.add(root);
  scene.add(primaryGroup);

  const refGroup = new Group();
  const refSavedMats = new Map<Mesh, Material | Material[]>();
  let refGhostMat: MeshStandardMaterial | null = null;
  if (ref) {
    if (refMode === 'overlay') {
      refGhostMat = new MeshStandardMaterial({
        color: 0x38bdf8,
        emissive: 0x0c4a6e,
        emissiveIntensity: 0.32,
        roughness: 0.45,
        metalness: 0.0,
        transparent: true,
        opacity: 0.42,
        depthWrite: false,
      });
      ref.root.traverse((o) => {
        const m = o as Mesh;
        if (m.isMesh) {
          refSavedMats.set(m, m.material);
          m.material = refGhostMat!;
          m.renderOrder = 2;
        }
      });
    }
    refGroup.add(ref.root);
    scene.add(refGroup);
  }

  const primaryMixer = clip ? new AnimationMixer(root) : null;
  primaryMixer?.clipAction(clip!).play();
  const refMixer = ref?.clip ? new AnimationMixer(ref.root) : null;
  refMixer?.clipAction(ref!.clip!).play();

  const evalClipTime = (mixer: AnimationMixer | null, c: AnimationClip | undefined, t: number) => {
    if (!mixer || !c) return;
    const dur = Math.max(0, c.duration);
    if (dur <= 1e-5) {
      mixer.setTime(0);
    } else {
      const clamped = t >= dur ? Math.max(0, dur - 1e-5) : Math.max(0, t);
      mixer.setTime(clamped);
    }
  };

  // Compute unified bounds across all timestamps (or use caller-provided fixedBounds for steady video framing)
  const bounds = options.fixedBounds ? options.fixedBounds.clone() : new Box3();
  if (bounds.isEmpty()) {
    for (const t of times) {
      evalClipTime(primaryMixer, clip, t);
      const b1 = measureObjectBounds(primaryGroup);
      if (!b1.isEmpty()) bounds.union(b1);
      if (ref) {
        evalClipTime(refMixer, ref.clip, t);
        const b2 = measureObjectBounds(refGroup);
        if (!b2.isEmpty()) bounds.union(b2);
      }
    }
  }
  if (options.station?.proxies) {
    for (const p of options.station.proxies) {
      bounds.expandByPoint(new Vector3(p.center[0] - p.size[0] * 0.5, p.center[1] - p.size[1] * 0.5, p.center[2] - p.size[2] * 0.5));
      bounds.expandByPoint(new Vector3(p.center[0] + p.size[0] * 0.5, p.center[1] + p.size[1] * 0.5, p.center[2] + p.size[2] * 0.5));
    }
  }
  if (bounds.isEmpty()) bounds.set(new Vector3(-0.6, 0, -0.6), new Vector3(0.6, 1.4, 0.6));
  // Anchor ground grid at exact y = 0 (creature-v1 & humanoid floor invariant)
  const floorY = Math.min(0, bounds.min.y);
  const sphere = bounds.getBoundingSphere(new Sphere());
  const fov = 30;
  const dist = Math.max(1.2, (sphere.radius * 1.15) / Math.sin((fov * Math.PI) / 360));

  const gridSize = Math.max(4, Math.ceil(sphere.radius * 4));
  const grid = new GridHelper(gridSize, gridSize * 4, 0x6b7380, 0x3b414d);
  grid.position.y = floorY;
  scene.add(grid);
  const facing = new ArrowHelper(new Vector3(0, 0, 1), new Vector3(0, floorY + 0.004, 0), Math.max(0.35, sphere.radius * 0.55), 0xf0b429, 0.09, 0.055);
  scene.add(facing);
  if (options.clean) {
    grid.visible = options.keepFloorGrid === true;
    facing.visible = false;
  }
  const removeBackdrop = options.clean && !options.keepFloorGrid ? addCleanBackdrop(scene, floorY) : null;
  if (options.station) {
    cleanups.push(attachStationProxies(scene, options.station, options.clean === true));
  }
  const aimArrow = attachTemporaryAimArrow(options.mountedPropObject, options.weaponAimFrame);
  let weaponGizmo: WeaponRigGizmoHandle | null = null;
  if (options.showWeaponGizmos && !options.clean && options.mountedPropObject) {
    const gizmoRig = options.weaponRig ?? (options.weaponAimFrame ? { aim: options.weaponAimFrame } : undefined);
    if (gizmoRig) {
      weaponGizmo = createWeaponRigGizmo(gizmoRig);
      options.mountedPropObject.add(weaponGizmo.group);
    }
  }

  if (options.focusBone) {
    let focusObj: Object3D | null = null;
    const pat = options.focusBone.toLowerCase();
    root.traverse((o) => {
      if (focusObj) return;
      const n = o.name.toLowerCase();
      if (n === pat || n === `mixamorig:${pat}` || (pat === 'hand_r' && /righthand/.test(n)) || (pat === 'hand_l' && /lefthand/.test(n))) {
        focusObj = o;
      }
    });
    if (focusObj) {
      const fp = new Vector3();
      (focusObj as Object3D).getWorldPosition(fp);
      sphere.center.copy(fp);
      sphere.radius = 0.24;
    }
  }
  const orbitDist = options.focusBone
    ? Math.max(0.45, (sphere.radius * 1.15) / Math.sin((fov * Math.PI) / 360))
    : dist;

  const renderer = options.renderer ?? new WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
  const ownRenderer = !options.renderer;
  const prevSize = renderer.getSize(new Vector2());
  const prevRatio = renderer.getPixelRatio();
  renderer.setPixelRatio(1);
  renderer.setSize(cellSize, cellSize, false);

  const camera = new PerspectiveCamera(fov, 1, 0.01, 200);
  const sheet = document.createElement('canvas');

  const isSideBySide = Boolean(ref && refMode === 'side-by-side');
  const isQuadGrid = !isSideBySide && options.quadGrid === true && times.length === 1 && views.length === 4;
  const filmstrip = !isSideBySide && !isQuadGrid && views.length === 1 && times.length > 1;
  const cols = isSideBySide ? views.length * 2 : isQuadGrid ? 2 : filmstrip ? Math.min(6, times.length) : views.length;
  const rows = isSideBySide ? times.length : isQuadGrid ? 2 : filmstrip ? Math.ceil(times.length / cols) : times.length;
  const width = cols * cellSize;
  const layout = resolveSheetLayout(options.clean === true, views, cellSize, defaultFpsCameraConfig(options.fpsCamera).aspect);
  const height = layout.header + rows * (layout.cellH + layout.label);
  sheet.width = width;
  sheet.height = height;
  const ctx = sheet.getContext('2d');
  if (!ctx) throw new Error('2D canvas unavailable');
  ctx.fillStyle = '#14171d';
  ctx.fillRect(0, 0, width, height);
  ctx.fillStyle = '#eef1f6';
  ctx.font = 'bold 15px sans-serif';
  ctx.textBaseline = 'middle';
  const hdr = isSideBySide
    ? `${title}  ·  Left: ${primaryLabel}  |  Right: ${refLabel}`
    : ref
      ? `${title}  ·  Overlay: ${primaryLabel} + ${refLabel} (cyan)`
      : title;
  if (!options.clean) ctx.fillText(hdr, 10, HEADER / 2);

  const cells: GlbMotionPreviewCell[] = [];

  // Resolve rest-space FPS eye anchor (from explicit eyeAnchorRest or rest head bone + [0, 0.06, 0.08]).
  // Eye-rooted fp-view-68 rigs (`weapon_r` without `head`) always have their eye at the root origin (0,0,0).
  const isFirstPersonRig = Boolean(root.getObjectByName('weapon_r') && !root.getObjectByName('head'));
  const resolvedEyeBase = (() => {
    if (isFirstPersonRig) return new Vector3();
    if (options.eyeAnchorRest) {
      return Array.isArray(options.eyeAnchorRest)
        ? new Vector3(options.eyeAnchorRest[0], options.eyeAnchorRest[1], options.eyeAnchorRest[2])
        : options.eyeAnchorRest.clone();
    }
    root.updateMatrixWorld(true);
    let headObj: Object3D | null = null;
    root.traverse((o) => {
      if (headObj) return;
      if (/^(mixamorig:?Head|head)$/i.test(o.name)) headObj = o;
    });
    if (headObj) {
      const hp = restWorldPosition(root, headObj);
      return new Vector3(hp.x, hp.y + 0.06, hp.z + 0.08);
    }
    return new Vector3(sphere.center.x, bounds.max.y - 0.14, sphere.center.z + 0.08);
  })();

  const renderCell = (
    row: number,
    col: number,
    t: number,
    view: PreviewView,
    subject: 'primary' | 'reference' | 'overlay',
    badge: string,
    badgeColor: string,
  ) => {
    const x = col * cellSize;
    const y = layout.header + row * (layout.cellH + layout.label);
    let cellFov = fov;
    let cellTarget = sphere.center.clone();
    let cellAim: FpsWeaponAimSnapshot | undefined;
    let cellCov: FpsMeshCoverageSnapshot | undefined;
    let cellFraming: FpsFramingSnapshot | undefined;

    if (view.mode === 'fps') {
      const rawFpsCfg = defaultFpsCameraConfig(options.fpsCamera);
      // On an eye-rooted fp-view-68 GLB, ignore standing eyeHeightM/eyeAnchorM from shared contexts
      // so the camera stays at the rig's eye root (0,0,0) + any fpsOffset/eyeOffset.
      const fpsCfg = isFirstPersonRig
        ? { ...rawFpsCfg, eyeHeightM: undefined, eyeAnchorM: undefined }
        : rawFpsCfg;
      const eye = resolveFpsEyePositionFromBase(resolvedEyeBase, fpsCfg);
      const { forward, up } = fpsCameraBasis(fpsCfg);
      cellFov = fpsCfg.fovDeg;
      cellTarget = eye.clone().add(forward);

      if (aimArrow.arrow) aimArrow.arrow.visible = false;

      const renderW = cellSize;
      const renderH = fpsRenderHeight(cellSize, fpsCfg.aspect);
      const padY = Math.floor((layout.cellH - renderH) / 2);
      renderer.setSize(renderW, renderH, false);
      camera.fov = fpsCfg.fovDeg;
      camera.aspect = renderW / renderH;
      camera.near = fpsCfg.nearM;
      camera.far = fpsCfg.farM;
      camera.position.copy(eye);
      camera.up.copy(up);
      camera.lookAt(cellTarget);
      camera.updateProjectionMatrix();
      withFpsHeadCulled(root, options.mountedPropObject, () => {
        renderer.render(scene, camera);
        if (subject !== 'reference' && options.mountedPropObject && options.weaponAimFrame) {
          cellAim = inspectWeaponAim(options.mountedPropObject, options.weaponAimFrame, eye, fpsCfg);
          cellCov = inspectFpsMeshCoverage(root, eye, fpsCfg, { weaponObject: options.mountedPropObject });
          cellFraming = measureFpsFraming(root, eye, fpsCfg, { weaponObject: options.mountedPropObject });
        } else if (subject !== 'reference') {
          cellCov = inspectFpsMeshCoverage(root, eye, fpsCfg);
        }
      });

      ctx.fillStyle = '#0d0f14';
      ctx.fillRect(x, y, cellSize, layout.cellH);
      ctx.drawImage(renderer.domElement, 0, 0, renderW, renderH, x, y + padY, renderW, renderH);

      ctx.strokeStyle = 'rgba(99, 179, 237, 0.55)';
      ctx.lineWidth = 1;
      if (!options.clean) ctx.strokeRect(x + 0.5, y + padY + 0.5, renderW - 1, renderH - 1);
      if (fpsCfg.safeZone && !options.clean) {
        const sx = Math.round(renderW * 0.1);
        const sy = Math.round(renderH * 0.1);
        ctx.save();
        ctx.setLineDash([4, 4]);
        ctx.strokeStyle = 'rgba(255,255,255,0.22)';
        ctx.strokeRect(x + sx + 0.5, y + padY + sy + 0.5, renderW - sx * 2 - 1, renderH - sy * 2 - 1);
        ctx.restore();
      }
      if (fpsCfg.crosshair && !options.clean) {
        const cx = x + renderW * 0.5;
        const cy = y + padY + renderH * 0.5;
        ctx.strokeStyle = 'rgba(120, 255, 160, 0.85)';
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.moveTo(cx - 8, cy);
        ctx.lineTo(cx - 2.5, cy);
        ctx.moveTo(cx + 2.5, cy);
        ctx.lineTo(cx + 8, cy);
        ctx.moveTo(cx, cy - 8);
        ctx.lineTo(cx, cy - 2.5);
        ctx.moveTo(cx, cy + 2.5);
        ctx.lineTo(cx, cy + 8);
        ctx.stroke();
      }
      if (!options.clean) drawFpsAimHudOverlay(ctx, x, y, padY, renderW, renderH, cellAim, cellCov, cellFraming, fpsWeaponFamily(options.weaponRig?.recipe));

      renderer.setSize(cellSize, cellSize, false);
      camera.fov = fov;
      camera.aspect = 1;
      camera.near = 0.01;
      camera.far = 200;
    } else if (view.mode === 'hand' || view.mode === 'hand-eye') {
      if (aimArrow.arrow) aimArrow.arrow.visible = false;
      const eye = resolveFpsEyePositionFromBase(resolvedEyeBase, defaultFpsCameraConfig(options.fpsCamera));
      cellFov = HAND_FRAME_FOV_DEG;
      cellTarget = placeHandCamera(camera, root, view, resolveFocusSide(options.focusBone, options.weaponRig), eye);
      withFpsHeadCulled(root, options.mountedPropObject, () => renderer.render(scene, camera));
      ctx.drawImage(renderer.domElement, 0, 0, cellSize, cellSize, x, y, cellSize, cellSize);
    } else {
      if (aimArrow.arrow) aimArrow.arrow.visible = !options.clean;
      const az = (view.azimuth * Math.PI) / 180;
      const el = (Math.min(89.5, Math.max(-89.5, view.elevation)) * Math.PI) / 180;
      let focusCenter = sphere.center;
      let focusDist = orbitDist;
      if (options.focusBone) {
        const focusBounds = new Box3();
        const fp = new Vector3();
        const normFocus = options.focusBone.replace(/:/g, '').toLowerCase();
        root.traverse((o) => {
          const n = o.name.replace(/:/g, '').toLowerCase();
          const pn = o.parent?.name.replace(/:/g, '').toLowerCase() ?? '';
          const gpn = o.parent?.parent?.name.replace(/:/g, '').toLowerCase() ?? '';
          if (n === normFocus || pn === normFocus || gpn === normFocus) {
            focusBounds.expandByPoint(o.getWorldPosition(fp));
          }
        });
        if (!focusBounds.isEmpty()) {
          // Ensure a clean close-up framing radius (~16 cm) even on rigid-hand bots with no finger child bones
          focusBounds.expandByScalar(0.16);
          const fSphere = focusBounds.getBoundingSphere(new Sphere());
          focusCenter = fSphere.center;
          focusDist = (fSphere.radius * 1.1) / Math.sin((fov * Math.PI) / 360);
        }
      }
      cellTarget = focusCenter.clone();
      camera.fov = fov;
      camera.aspect = 1;
      camera.near = 0.01;
      camera.far = 200;
      camera.position.set(
        focusCenter.x + focusDist * Math.cos(el) * Math.sin(az),
        focusCenter.y + focusDist * Math.sin(el),
        focusCenter.z + focusDist * Math.cos(el) * Math.cos(az),
      );
      camera.up.set(0, 1, 0);
      camera.lookAt(focusCenter);
      camera.updateProjectionMatrix();
      renderer.render(scene, camera);
      ctx.drawImage(renderer.domElement, 0, 0, cellSize, cellSize, x, y, cellSize, cellSize);
    }

    cells.push({
      row,
      col,
      time: t,
      view,
      subject,
      camera: { position: r3(camera.position), target: r3(cellTarget), fov: cellFov },
      ...(cellAim ? { weaponAim: cellAim } : {}),
      ...(cellCov ? { meshCoverage: cellCov } : {}),
      ...(cellFraming ? { framing: cellFraming } : {}),
    });
    if (options.clean) return;

    // Top-left badge pill
    if (badge) {
      ctx.font = 'bold 11px sans-serif';
      const tw = ctx.measureText(badge).width;
      ctx.fillStyle = 'rgba(15, 18, 24, 0.78)';
      ctx.fillRect(x + 6, y + 6, tw + 12, 20);
      ctx.fillStyle = badgeColor;
      ctx.fillText(badge, x + 12, y + 16);
    }

    // Label strip
    ctx.fillStyle = '#1b1f27';
    ctx.fillRect(x, y + cellSize, cellSize, LABEL);
    ctx.font = '12px sans-serif';
    ctx.fillStyle = '#cfd3da';
    const labelText =
      view.mode === 'fps'
        ? `t=${t.toFixed(2)}s · fps (fov ${fmt(cellFov)}° 16:9)`
        : `t=${t.toFixed(2)}s · ${view.label}${view.mode ? '' : ` (az ${fmt(view.azimuth)}, el ${fmt(view.elevation)})`}`;
    ctx.fillText(labelText, x + 6, y + cellSize + LABEL / 2);
    ctx.strokeStyle = '#090b0f';
    ctx.strokeRect(x + 0.5, y + 0.5, cellSize - 1, cellSize + LABEL - 1);
  };

  times.forEach((t, timeIdx) => {
    evalClipTime(primaryMixer, clip, t);
    const phases = options.weaponPartPhasesAt ? options.weaponPartPhasesAt(t) : {};
    if (options.mountedPropObject && options.weaponRig) {
      applyWeaponMovingParts(options.mountedPropObject, options.weaponRig, phases);
      weaponGizmo?.update(options.weaponRig, phases);
    }
    primaryGroup.updateMatrixWorld(true);
    let removeDiag: (() => void) | null = null;
    if (options.diagnosticsOverlay && !options.clean) {
      removeDiag = attachMotionDiagnosticsOverlay(scene, root, clip, t, floorY);
    }
    if (ref) {
      evalClipTime(refMixer, ref.clip, t);
      refGroup.updateMatrixWorld(true);
    }

    views.forEach((view, viewIdx) => {
      if (isSideBySide) {
        // Paired exact-camera comparison: left cell = primary, right cell = reference
        primaryGroup.visible = true;
        refGroup.visible = false;
        renderCell(timeIdx, viewIdx * 2, t, view, 'primary', primaryLabel, '#fbbf24');

        primaryGroup.visible = false;
        refGroup.visible = true;
        renderCell(timeIdx, viewIdx * 2 + 1, t, view, 'reference', refLabel, '#38bdf8');
      } else {
        primaryGroup.visible = true;
        if (ref) refGroup.visible = true;
        const row = isQuadGrid ? Math.floor(viewIdx / 2) : filmstrip ? Math.floor(timeIdx / cols) : timeIdx;
        const col = isQuadGrid ? viewIdx % 2 : filmstrip ? timeIdx % cols : viewIdx;
        renderCell(row, col, t, view, ref ? 'overlay' : 'primary', primaryLabel, '#fbbf24');
      }
    });
    removeDiag?.();
  });

  // Restore scene state & dispose temporary resources
  primaryMixer?.stopAllAction();
  refMixer?.stopAllAction();
  for (const fn of cleanups) fn();
  primaryGroup.remove(root);
  root.position.copy(prevRootPos);
  if (prevParent) prevParent.add(root);
  if (ref) {
    refGroup.remove(ref.root);
    if (refPrevPos) ref.root.position.copy(refPrevPos);
    for (const [m, mat] of refSavedMats) {
      m.material = mat;
      m.renderOrder = 0;
    }
    refGhostMat?.dispose();
    if (refPrevParent) refPrevParent.add(ref.root);
  }
  grid.geometry.dispose();
  (Array.isArray(grid.material) ? grid.material : [grid.material]).forEach((m) => m.dispose());
  facing.dispose();
  removeBackdrop?.();
  aimArrow.dispose();
  weaponGizmo?.dispose();
  if (ownRenderer) renderer.dispose();
  else {
    renderer.setPixelRatio(prevRatio);
    renderer.setSize(prevSize.x, prevSize.y, false);
  }

  return { canvas: sheet, width, height, cellSize, title, cells };
}
