/**
 * Author tab controller for `<as-motion-editor>` (docs/motion/authoring-v1.md "Studio UI").
 * Zero-server: all posing, validation, baking, and turnaround snapshots run locally in the browser.
 * Saving to a host project dispatches `as-motion-save` with `{ id, spec, glbBytes }`.
 */
import * as THREE from 'three';
import { applyTwistAndHelperSolve, createHuman, exportGLB, presetParams, type HumanModel } from '@asset-studio/parahuman';
import { createParahumanControlRig } from '@asset-studio/motion/parahuman';
import {
  compareMotionToClip,
  compileMotion,
  createCollisionChecker,
  evaluateMotionAt,
  evaluateWeaponIkAt,
  extractMotionSpecFromClip,
  MOTION_SPEC_SCHEMA,
  nearestTrackValues,
  renderMotionPreviewSheet,
  resolvePreviewViews,
  runMotion,
  slugify,
  solveWeaponInCameraSpace,
  type ClampReport,
  type ControlDef,
  type ControlRig,
  type ControlValues,
  type MotionComparison,
  type MotionLayer,
  type MotionReport,
  type MotionSpec,
  type PrimitiveLayer,
  type SolveWeaponCameraSpaceOptions,
  type SolveWeaponCameraSpaceResult,
  type SpecRig,
  type TrackLayer,
  type WeaponIkKey,
  type WristBend,
  type WristEase,
  type WristSpell,
} from '@asset-studio/motion';
import { MotionSpecHistory } from './motion-spec-history.js';

/** How close the arm got to where the spec wants the weapon, at the time being shown. */
export type WeaponSolveStatus = Pick<
  SolveWeaponCameraSpaceResult,
  'posErrorMm' | 'rotErrorDeg' | 'offHandPosErrorMm' | 'offHandRotErrorDeg'
> & {
  /** How far a forearm turns away from the way its key asks, to keep the wrist in range. */
  forearmGaveDeg?: number;
};

/** Says which wrists of the open clip a person would not keep bent like that, and eases them. */
export interface WristGuide {
  /** The wrists as the clip shows them now. */
  now(): Array<{ side: 'L' | 'R'; bend: WristBend; strain: number; seen: boolean }>;
  /** What would ease a wrist as it is now. */
  ease(side: 'L' | 'R'): WristEase;
  /** The strained stretches of the whole clip, as of its last finished edit. */
  spells(): Record<'L' | 'R', WristSpell[]>;
  /** The spec with its forearms turned to ease the wrists, at one key or through the clip. The same spec when that changes nothing. */
  eased(keyIndex?: number): MotionSpec;
}

/** The open spec with its playhead and undo steps, shared by the Author tab and the FPS Lab. */
export interface MotionSpecSession {
  /** The live spec. Read it; change it only through `previewSpec` and `replaceSpec`. */
  peekSpec(): MotionSpec;
  /** Goes up with every change to the spec. */
  getRevision(): number;
  /** Shows an unfinished edit: poses the current frame and leaves checks and undo for `replaceSpec`. */
  previewSpec(spec: MotionSpec): void;
  /** Finishes an edit of the open clip: checks it, adds an undo step and keeps the playhead. */
  replaceSpec(spec: MotionSpec): void;
  /** What the spec's controls and stances are, or null while there is nothing to edit it on. */
  getRig(): SpecRig | null;
  /** The clip plays on a project's own arms, whose bake reads only what every key already says. */
  readonly ownArms?: boolean;
  /** Something to know about a key before changing it. */
  readonly keyNote?: (key: WeaponIkKey) => string | undefined;
  getCurrentTime(): number;
  seek(t: number): void;
  isPlaying(): boolean;
  setPlaying(playing: boolean): void;
  /** Preview only: play over and over, and at another speed. Neither is saved in the spec. */
  repeat: boolean;
  playbackRate: number;
  readonly canUndo: boolean;
  readonly canRedo: boolean;
  undo(): boolean;
  redo(): boolean;
  save(): Promise<void>;
  getWeaponSolve(side: 'L' | 'R'): WeaponSolveStatus | null;
  /** Only on arms the session can read the wrists of. */
  readonly wrists?: WristGuide;
}

export interface MotionAuthorWeaponIkProvider {
  withMountedGrip?: (spec: MotionSpec) => MotionSpec;
  getOptions: () => Omit<SolveWeaponCameraSpaceOptions, 'warmStart'> | null;
  onPartPhases?: (phases: Record<string, number>) => void;
  onOffHandStatus?: (status: { slipMm?: number; clamped?: string[] } | null) => void;
}

export interface MotionAuthorSavePayload {
  id: string;
  spec: MotionSpec;
  glbBytes: Uint8Array;
}

export interface MotionAuthorHost {
  getHuman: () => HumanModel | null;
  getRenderer: () => THREE.WebGLRenderer;
  getScene: () => THREE.Scene;
  getActiveClip: () => { clip: THREE.AnimationClip; name: string } | null;
  getParahumanPresetId: () => string;
  loadParahuman: () => Promise<void>;
  onAddBakedClip: (clip: THREE.AnimationClip, name: string) => void;
  onSaveProject: (payload: MotionAuthorSavePayload) => void;
  setStatus: (msg: string, busy?: boolean) => void;
  /** Opens a `weaponIk` layer (index in `spec.layers`) where its keys can be edited. */
  onEditWeaponLayer?: (layerIndex: number) => void;
}

interface RegionBucket {
  id: string;
  label: string;
  controls: ControlDef[];
}

function isTrackLayer(l: MotionLayer): l is TrackLayer {
  return 'track' in l;
}

function isPrimitiveLayer(l: MotionLayer): l is PrimitiveLayer {
  return 'primitive' in l;
}

function defaultSpec(): MotionSpec {
  return {
    schema: MOTION_SPEC_SCHEMA,
    rig: 'parahuman-mpfb-123-v1',
    name: 'New Motion',
    fps: 30,
    duration: 2.0,
    loop: false,
    stance: 'relaxed',
    layers: [],
  };
}

function esc(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function fmt(v: number, digits = 2): string {
  const f = Math.pow(10, digits);
  const r = Math.round(v * f) / f;
  return Object.is(r, -0) ? '0' : String(r);
}

function groupControlsByRegion(controls: ControlDef[]): RegionBucket[] {
  const buckets: RegionBucket[] = [
    { id: 'body', label: 'Body & Pelvis', controls: [] },
    { id: 'spine-head', label: 'Spine & Head', controls: [] },
    { id: 'arm-L', label: 'Left Arm & Hand', controls: [] },
    { id: 'arm-R', label: 'Right Arm & Hand', controls: [] },
    { id: 'leg-L', label: 'Left Leg', controls: [] },
    { id: 'leg-R', label: 'Right Leg', controls: [] },
    { id: 'other', label: 'Other', controls: [] },
  ];
  const byId = new Map(buckets.map((b) => [b.id, b]));
  for (const c of controls) {
    if (c.group === 'body') byId.get('body')!.controls.push(c);
    else if (c.group === 'spine' || c.group === 'head') byId.get('spine-head')!.controls.push(c);
    else if (c.side === 'L' && (c.group === 'arm' || c.group === 'hand')) byId.get('arm-L')!.controls.push(c);
    else if (c.side === 'R' && (c.group === 'arm' || c.group === 'hand')) byId.get('arm-R')!.controls.push(c);
    else if (c.side === 'L' && c.group === 'leg') byId.get('leg-L')!.controls.push(c);
    else if (c.side === 'R' && c.group === 'leg') byId.get('leg-R')!.controls.push(c);
    else byId.get('other')!.controls.push(c);
  }
  return buckets.filter((b) => b.controls.length > 0);
}

export class MotionAuthorPanel implements MotionSpecSession {
  private host: MotionAuthorHost;
  private humanRef: HumanModel | null = null;
  private rig: ControlRig | null = null;
  private spec: MotionSpec = defaultSpec();
  private currentTime = 0;
  private playing = false;
  private livePose: ControlValues = {};
  private dirty = new Set<string>();
  private liveClamps: ClampReport[] = [];
  private liveOverlaps: Array<{ a: string; b: string; depthMm: number }> = [];
  private lastReport: MotionReport | null = null;
  private openRegions = new Set<string>(['arm-R', 'spine-head']);
  private selectedPrimitive = 'arm.raise';
  private primSide: 'L' | 'R' | 'both' = 'R';
  private primStart = 0;
  private primEnd = 0.6;
  private primParams: Record<string, string> = {};
  private snapshotDataUrl: string | null = null;
  private container: HTMLElement | null = null;
  private refClip: THREE.AnimationClip | null = null;
  private refClipName = '';
  private lastComparison: MotionComparison | null = null;
  private ghostEnabled = false;
  private ghostHuman: HumanModel | null = null;
  private ghostMixer: THREE.AnimationMixer | null = null;
  private ghostMat: THREE.MeshStandardMaterial | null = null;
  private phaseStepper: ((dt: number, spec: MotionSpec) => { specTime: number; finished: boolean } | null) | null = null;
  private weaponIkProvider: MotionAuthorWeaponIkProvider | null = null;
  /** Last solved clip; live playback starts each solve from it, so it shows the same arm pose as the bake. */
  private ikTrack: readonly { t: number; values: ControlValues }[] = [];
  private readonly history = new MotionSpecHistory(this.spec);
  private revision = 0;
  private weaponSolve: Partial<Record<'L' | 'R', WeaponSolveStatus>> = {};
  private resetPhaseStepper: (() => void) | null = null;
  public repeat = false;
  public playbackRate = 1;

  constructor(host: MotionAuthorHost) {
    this.host = host;
  }

  public setPhaseStepper(
    fn: ((dt: number, spec: MotionSpec) => { specTime: number; finished: boolean } | null) | null,
    reset?: () => void,
  ): void {
    this.phaseStepper = fn;
    this.resetPhaseStepper = reset ?? null;
  }

  public setWeaponIkProvider(provider: MotionAuthorWeaponIkProvider | null): void {
    this.weaponIkProvider = provider;
    this.ikTrack = [];
  }

  public reapplyCurrentPose(): void {
    this.ikTrack = [];
    if (this.rig) {
      this.revalidate();
      this.applyAt(this.currentTime);
    }
  }

  public getSpec(): MotionSpec {
    return structuredClone(this.spec);
  }

  public peekSpec(): MotionSpec {
    return this.spec;
  }

  public getRevision(): number {
    return this.revision;
  }

  public getWeaponSolve(side: 'L' | 'R'): WeaponSolveStatus | null {
    return this.weaponSolve[side] ?? null;
  }

  public getCurrentTime(): number {
    return this.currentTime;
  }

  public seek(t: number): void {
    this.playing = false;
    this.currentTime = Math.min(Math.max(t, 0), this.spec.duration || 1);
    this.dirty.clear();
    this.applyAt(this.currentTime);
    this.updatePlayheadDOM();
  }

  public setPlaying(playing: boolean): void {
    if (playing && !this.playing) {
      if (this.currentTime >= (this.spec.duration || 1) - 1e-6) this.currentTime = 0;
      this.resetPhaseStepper?.();
    }
    this.playing = playing;
    this.updatePlayheadDOM();
  }

  public getRig(): ControlRig | null {
    return this.syncRig();
  }

  public getCurrentValues(): ControlValues {
    this.syncRig();
    return { ...this.livePose };
  }

  private mountedSpec(): MotionSpec {
    return this.weaponIkProvider?.withMountedGrip?.(this.spec) ?? this.spec;
  }

  private applySpecHandGripsToRig(rig: ControlRig): void {
    const spec = this.mountedSpec();
    if (!spec.handGrips || spec.keepDigitsNeutral) return;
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
    this.host.getHuman()?.root.updateMatrixWorld(true);
  }

  public applyControlPatch(patch: Partial<ControlValues>, keyframe = false): void {
    const rig = this.syncRig();
    if (!rig) return;
    this.playing = false;
    const keys: string[] = [];
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined || !Number.isFinite(v)) continue;
      this.livePose[k] = v;
      this.dirty.add(k);
      keys.push(k);
    }
    const { values, clamps } = rig.apply(this.livePose, this.livePose);
    this.applySpecHandGripsToRig(rig);
    this.livePose = values;
    this.liveClamps = clamps;
    const checker = createCollisionChecker(rig, rig.profile.collision);
    this.liveOverlaps = checker.check().map((h) => ({
      a: h.a,
      b: h.b,
      depthMm: Math.round(h.depth * 10000) / 10,
    }));
    if (keyframe && keys.length > 0) {
      this.keyControls(keys);
    } else if (this.container) {
      this.render();
    }
  }

  public previewSpec(spec: MotionSpec): void {
    this.spec = spec;
    this.revision++;
    this.playing = false;
    this.dirty.clear();
    this.currentTime = Math.min(this.currentTime, spec.duration || 1);
    this.applyAt(this.currentTime);
  }

  public replaceSpec(spec: MotionSpec): void {
    this.spec = structuredClone(spec);
    this.dirty.clear();
    this.currentTime = Math.min(this.currentTime, spec.duration || 1);
    this.revalidate();
    this.applyAt(this.currentTime);
    this.render();
  }

  public get canUndo(): boolean {
    return this.history.canUndo;
  }

  public get canRedo(): boolean {
    return this.history.canRedo;
  }

  public undo(): boolean {
    return this.stepHistory('undo');
  }

  public redo(): boolean {
    return this.stepHistory('redo');
  }

  private stepHistory(way: 'undo' | 'redo'): boolean {
    // An edit made outside the usual path (a new name, say) is a step of its own.
    this.history.record(this.spec);
    const spec = way === 'undo' ? this.history.undo() : this.history.redo();
    if (!spec) return false;
    this.playing = false;
    this.replaceSpec(spec);
    return true;
  }

  public save(): Promise<void> {
    return this.saveToProject();
  }

  /** Opens another clip. To change the one that is open, use `replaceSpec`. */
  public loadSpec(spec: MotionSpec): void {
    this.spec = structuredClone(spec);
    this.history.reset(this.spec);
    this.currentTime = 0;
    this.dirty.clear();
    this.playing = false;
    this.syncRig();
    this.revalidate();
    this.applyAt(this.currentTime);
    this.render();
  }

  public isPlaying(): boolean {
    return this.playing;
  }

  public stop(): void {
    this.playing = false;
    this.setGhostVisible(false);
  }

  public dispose(): void {
    this.playing = false;
    this.disposeGhost();
  }

  public resetRigRef(): void {
    this.humanRef = null;
    this.rig = null;
    this.disposeGhost();
  }

  private disposeGhost(): void {
    if (this.ghostMixer) {
      this.ghostMixer.stopAllAction();
      this.ghostMixer = null;
    }
    if (this.ghostHuman) {
      this.ghostHuman.root.parent?.remove(this.ghostHuman.root);
      this.ghostHuman.dispose?.();
      this.ghostHuman = null;
    }
    if (this.ghostMat) {
      this.ghostMat.dispose();
      this.ghostMat = null;
    }
  }

  private setGhostVisible(visible: boolean): void {
    if (this.ghostHuman) this.ghostHuman.root.visible = visible;
  }

  private ensureGhost(): void {
    if (!this.ghostEnabled) {
      this.setGhostVisible(false);
      return;
    }
    const clip = this.refClip ?? this.host.getActiveClip()?.clip ?? null;
    if (!clip) {
      this.setGhostVisible(false);
      return;
    }
    if (!this.ghostHuman) {
      const preset = this.host.getParahumanPresetId();
      const ghost = createHuman({
        params: presetParams(preset),
        surfaceMode: 'mannequin',
        quality: 'low',
      });
      this.ghostMat = new THREE.MeshStandardMaterial({
        color: 0x38bdf8,
        emissive: 0x0c4a6e,
        emissiveIntensity: 0.35,
        roughness: 0.5,
        metalness: 0.0,
        transparent: true,
        opacity: 0.35,
        depthWrite: false,
      });
      ghost.root.traverse((o) => {
        const m = o as THREE.Mesh;
        if (m.isMesh) {
          m.material = this.ghostMat!;
          m.renderOrder = 2;
        }
      });
      this.host.getScene().add(ghost.root);
      this.ghostHuman = ghost;
      this.ghostMixer = new THREE.AnimationMixer(ghost.root);
      this.ghostMixer.clipAction(clip).play();
    }
    this.ghostHuman.root.visible = true;
    this.updateGhostPose(this.currentTime, clip);
  }

  private updateGhostPose(t: number, clip?: THREE.AnimationClip | null): void {
    if (!this.ghostEnabled || !this.ghostHuman || !this.ghostMixer) return;
    const c = clip ?? this.refClip ?? this.host.getActiveClip()?.clip ?? null;
    if (!c) return;
    this.ghostMixer.setTime(Math.min(Math.max(t, 0), Math.max(0, c.duration - 1e-5)));
    if (this.ghostHuman.skeleton.mpfbRig) {
      applyTwistAndHelperSolve(this.ghostHuman.skeleton.mpfbRig);
    }
    this.ghostHuman.root.updateMatrixWorld(true);
  }

  public convertClip(clip: THREE.AnimationClip, name: string): void {
    const rig = this.syncRig();
    const human = this.host.getHuman();
    if (!rig || !human) {
      this.host.setStatus('Load a Parahuman character first to convert clips');
      return;
    }
    this.host.setStatus(`Converting "${name}" to controls...`, true);
    const postSolve = human.skeleton.mpfbRig ? () => applyTwistAndHelperSolve(human.skeleton.mpfbRig!) : undefined;
    const res = extractMotionSpecFromClip(clip, rig, human.root, {
      name,
      toleranceDeg: 2.5,
      postSolve,
    });
    this.refClip = clip;
    this.refClipName = name;
    this.lastComparison = res.comparison;
    this.disposeGhost();
    this.spec = res.spec;
    this.history.reset(this.spec);
    this.currentTime = 0;
    this.dirty.clear();
    this.playing = false;
    this.revalidate();
    this.applyAt(0);
    this.host.setStatus(
      `Converted "${name}" -> ${res.stats.activeTracks} tracks, ${res.stats.totalKeys} keys (mean drift ${res.comparison.meanErrorMm}mm)`,
    );
    this.render();
  }

  private convertActiveClip(): void {
    const active = this.host.getActiveClip();
    if (!active) {
      this.host.setStatus('No active clip in the clip library to convert');
      return;
    }
    this.convertClip(active.clip, active.name);
  }

  private refreshComparison(): void {
    const rig = this.syncRig();
    const human = this.host.getHuman();
    const clip = this.refClip ?? this.host.getActiveClip()?.clip ?? null;
    if (!rig || !human || !clip) return;
    const postSolve = human.skeleton.mpfbRig ? () => applyTwistAndHelperSolve(human.skeleton.mpfbRig!) : undefined;
    this.lastComparison = compareMotionToClip(this.spec, clip, rig, human.root, { postSolve });
    this.applyAt(this.currentTime);
  }

  public syncRig(): ControlRig | null {
    const human = this.host.getHuman();
    if (!human) {
      this.humanRef = null;
      this.rig = null;
      return null;
    }
    if (human !== this.humanRef || !this.rig) {
      this.humanRef = human;
      this.rig = createParahumanControlRig(human);
      this.revalidate();
      this.applyAt(this.currentTime);
    }
    return this.rig;
  }

  public tick(dt: number): void {
    if (!this.playing || !this.rig) return;
    const loop = Boolean(this.spec.loop) || this.repeat;
    dt *= this.playbackRate;
    const warped = this.phaseStepper?.(dt, loop === Boolean(this.spec.loop) ? this.spec : { ...this.spec, loop });
    if (warped) {
      this.currentTime = warped.specTime;
      if (warped.finished) this.playing = false;
    } else {
      const dur = Math.max(0.05, this.spec.duration || 1);
      let next = this.currentTime + dt;
      if (next >= dur) {
        if (loop) {
          next = next % dur;
        } else {
          next = dur;
          this.playing = false;
        }
      }
      this.currentTime = next;
    }
    this.dirty.clear();
    this.applyAt(this.currentTime);
    this.updatePlayheadDOM();
  }

  private updatePlayheadDOM(): void {
    if (!this.container) return;
    const scrub = this.container.querySelector<HTMLInputElement>('[data-author-scrub]');
    if (scrub) scrub.value = String(this.currentTime);
    const lbl = this.container.querySelector<HTMLElement>('[data-author-time-label]');
    if (lbl) lbl.textContent = `${this.currentTime.toFixed(2)}s / ${(this.spec.duration || 1).toFixed(2)}s`;
    const playBtn = this.container.querySelector<HTMLButtonElement>('[data-author-play]');
    if (playBtn) playBtn.textContent = this.playing ? 'Pause' : 'Play';
  }

  private revalidate(): void {
    this.revision++;
    this.history.record(this.spec);
    if (!this.rig) return;
    const weaponIk = this.weaponIkProvider?.getOptions() ?? undefined;
    const { report, frames } = runMotion(this.mountedSpec(), this.rig, { diagnostics: false, weaponIk });
    this.lastReport = report;
    this.ikTrack = compileMotion(this.spec, this.rig).weaponIkChannels.length > 0 ? (frames ?? []) : [];
  }

  private applyAt(t: number): void {
    if (!this.rig) return;
    const compiled = compileMotion(this.spec, this.rig);
    const clampedT = Math.min(Math.max(t, 0), compiled.duration);
    const base = compiled.errors.length
      ? this.rig.stance(typeof this.spec.stance === 'string' ? this.spec.stance : 'relaxed')
      : evaluateMotionAt(compiled, clampedT);
    const merged: ControlValues = { ...base };
    this.weaponSolve = {};

    // Live 6-DOF weaponIk & articulated moving-part playback + real-time 2H off-hand slip telemetry
    if (!compiled.errors.length && compiled.weaponIkChannels.length > 0) {
      const wTargets = evaluateWeaponIkAt(compiled, clampedT);
      const ikOpts = this.weaponIkProvider?.getOptions() ?? {};
      let slipStatus: { slipMm?: number; clamped?: string[] } | null = null;
      const mergedPhases: Record<string, number> = {};
      for (const side of ['R', 'L'] as const) {
        const wt = wTargets[side];
        if (!wt) continue;
        const solved = solveWeaponInCameraSpace(this.rig, wt, merged, {
          ...ikOpts,
          warmStart: nearestTrackValues(this.ikTrack, clampedT),
        });
        Object.assign(merged, solved.controls);
        this.weaponSolve[side] = solved;
        if (wt.partPhases) Object.assign(mergedPhases, wt.partPhases);
        if (solved.offHandPosErrorMm !== undefined) {
          slipStatus = { slipMm: solved.offHandPosErrorMm, clamped: solved.offHandClampedControls };
        }
      }
      this.weaponIkProvider?.onPartPhases?.(mergedPhases);
      this.weaponIkProvider?.onOffHandStatus?.(slipStatus);
    } else {
      this.weaponIkProvider?.onOffHandStatus?.(null);
    }

    for (const id of this.dirty) {
      if (id in this.livePose) merged[id] = this.livePose[id];
    }
    const { values, clamps } = this.rig.apply(merged, merged);
    this.applySpecHandGripsToRig(this.rig);
    this.livePose = values;
    this.liveClamps = clamps;
    const checker = createCollisionChecker(this.rig, this.rig.profile.collision);
    this.liveOverlaps = checker.check().map((h) => ({
      a: h.a,
      b: h.b,
      depthMm: Math.round(h.depth * 10000) / 10,
    }));
    this.updateGhostPose(t);
  }

  private setControlValue(id: string, val: number): void {
    if (!this.rig) return;
    this.playing = false;
    this.livePose[id] = val;
    this.dirty.add(id);
    const { values, clamps } = this.rig.apply(this.livePose, this.livePose);
    this.applySpecHandGripsToRig(this.rig);
    this.livePose = values;
    this.liveClamps = clamps;
    const checker = createCollisionChecker(this.rig, this.rig.profile.collision);
    this.liveOverlaps = checker.check().map((h) => ({
      a: h.a,
      b: h.b,
      depthMm: Math.round(h.depth * 10000) / 10,
    }));
  }

  private keyControls(ids: string[]): void {
    if (!this.rig || ids.length === 0) return;
    const t = Math.round(this.currentTime * 1000) / 1000;
    for (const id of ids) {
      const val = Math.round((this.livePose[id] ?? 0) * 1000) / 1000;
      let layer = this.spec.layers.find((l): l is TrackLayer => isTrackLayer(l) && l.track === id && !l.mute && (l.mode ?? 'set') === 'set');
      if (!layer) {
        layer = { track: id, mode: 'set', ease: 'inOut', keys: [] };
        this.spec.layers.push(layer);
      }
      const existing = layer.keys.findIndex((k) => Math.abs(k[0] - t) < 1e-3);
      if (existing >= 0) {
        layer.keys[existing] = [t, val];
      } else {
        layer.keys.push([t, val]);
        layer.keys.sort((a, b) => a[0] - b[0]);
      }
      this.dirty.delete(id);
    }
    this.revalidate();
    this.applyAt(this.currentTime);
    this.host.setStatus(`Keyed ${ids.length} control(s) at t=${t.toFixed(2)}s`);
    this.render();
  }

  private mirrorPose(from: 'L' | 'R'): void {
    if (!this.rig) return;
    const to = from === 'L' ? 'R' : 'L';
    const prefixFrom = `${from}.`;
    const prefixTo = `${to}.`;
    for (const c of this.rig.profile.controls) {
      if (c.id.startsWith(prefixFrom)) {
        const targetId = prefixTo + c.id.slice(prefixFrom.length);
        if (targetId in this.livePose) {
          this.livePose[targetId] = this.livePose[c.id];
          this.dirty.add(targetId);
        }
      }
    }
    const { values, clamps } = this.rig.apply(this.livePose, this.livePose);
    this.livePose = values;
    this.liveClamps = clamps;
    this.host.setStatus(`Mirrored ${from} → ${to} pose (click "Key Changed" to save keys)`);
    this.render();
  }

  private collectKeyframeTimes(): number[] {
    const set = new Set<number>();
    for (const l of this.spec.layers) {
      if (l.mute) continue;
      if (isTrackLayer(l)) {
        for (const k of l.keys) set.add(Math.round(k[0] * 1000) / 1000);
      } else if (isPrimitiveLayer(l)) {
        set.add(Math.round(l.start * 1000) / 1000);
        set.add(Math.round(l.end * 1000) / 1000);
      } else {
        for (const k of l.keys) set.add(Math.round(k.t * 1000) / 1000);
      }
    }
    return Array.from(set).sort((a, b) => a - b);
  }

  private async bakeToClip(): Promise<void> {
    const rig = this.syncRig();
    if (!rig) return;
    const weaponIk = this.weaponIkProvider?.getOptions() ?? undefined;
    const { report, clip } = runMotion(this.mountedSpec(), rig, { bake: true, diagnostics: false, weaponIk });
    this.lastReport = report;
    if (!report.ok || !clip) {
      this.host.setStatus(`Bake failed: ${report.errors[0] ?? 'validation error'}`);
      this.render();
      return;
    }
    this.host.onAddBakedClip(clip, this.spec.name || report.id);
    this.applyAt(this.currentTime);
    this.host.setStatus(`Baked "${clip.name}" (${clip.duration.toFixed(2)}s, ${clip.tracks.length} tracks) to Clip Library`);
    this.render();
  }

  private async saveToProject(): Promise<void> {
    const rig = this.syncRig();
    const human = this.host.getHuman();
    if (!rig || !human) return;
    this.host.setStatus('Baking & saving motion...', true);
    try {
      const weaponIk = this.weaponIkProvider?.getOptions() ?? undefined;
      const { report, clip } = runMotion(this.mountedSpec(), rig, { bake: true, diagnostics: false, weaponIk });
      this.lastReport = report;
      if (!report.ok || !clip) {
        this.host.setStatus(`Cannot save: ${report.errors[0] ?? 'validation error'}`);
        this.render();
        return;
      }
      rig.reset();
      human.root.updateMatrixWorld(true);
      const glbBuf = await exportGLB(human.root, { animations: [clip] });
      const id = this.spec.id ? slugify(this.spec.id) : slugify(this.spec.name || 'motion');
      const specToSave: MotionSpec = { ...this.spec, id };
      this.applyAt(this.currentTime);
      this.host.onSaveProject({ id, spec: specToSave, glbBytes: new Uint8Array(glbBuf) });
      this.host.setStatus(`Saved motion "${id}" (${(glbBuf.byteLength / 1024).toFixed(1)} KB GLB + spec)`);
      this.render();
    } catch (err) {
      this.host.setStatus(`Save failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private takeTurnaroundSnapshot(): void {
    const rig = this.syncRig();
    const human = this.host.getHuman();
    if (!rig || !human) return;
    try {
      const sheet = renderMotionPreviewSheet({
        root: human.root,
        rig,
        spec: this.dirty.size > 0 ? undefined : this.spec,
        times: [this.currentTime],
        views: resolvePreviewViews(['turnaround']),
        cellSize: 320,
        title: `${this.spec.name || 'Pose'} @ ${this.currentTime.toFixed(2)}s`,
        renderer: this.host.getRenderer(),
      });
      this.snapshotDataUrl = sheet.canvas.toDataURL('image/png');
      this.applyAt(this.currentTime);
      this.host.setStatus(`Rendered turnaround snapshot at t=${this.currentTime.toFixed(2)}s`);
      this.render();
    } catch (err) {
      this.host.setStatus(`Snapshot failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  public mount(container: HTMLElement): void {
    this.container = container;
    this.syncRig();
    this.render();
  }

  /** Lets go of the sidebar, so edits made from another tab do not draw over it. */
  public unmount(): void {
    this.container = null;
  }

  public render(): void {
    const container = this.container;
    if (!container) return;

    const rig = this.syncRig();
    if (!rig) {
      container.innerHTML = `
        <div class="as-ed-section">
          <h3>Motion Authoring (Range-Limited Controls)</h3>
          <p class="as-ed-meta" style="margin:0 0 8px">
            Author humanoid motions using anatomical sliders and primitives bounded by the Parahuman control rig.
            Load a Parahuman character to start authoring.
          </p>
          <button class="as-ed-btn primary" data-author-load-para style="width:100%">Load Parahuman (Mannequin)</button>
        </div>
      `;
      container.querySelector<HTMLButtonElement>('[data-author-load-para]')?.addEventListener('click', () => {
        void this.host.loadParahuman();
      });
      return;
    }

    const regions = groupControlsByRegion(rig.profile.controls);
    const primDefs = rig.profile.primitives;
    const primIds = Object.keys(primDefs);
    if (!primDefs[this.selectedPrimitive] && primIds.length > 0) {
      this.selectedPrimitive = primIds[0];
    }
    const activePrim = primDefs[this.selectedPrimitive];
    const keyTimes = this.collectKeyframeTimes();
    const stanceName = typeof this.spec.stance === 'string' ? this.spec.stance : 'relaxed';

    const reportErrors = this.lastReport?.errors ?? [];
    const reportOverlaps = this.lastReport?.collisions ?? [];
    const reportClamps = this.lastReport?.clamps ?? [];

    container.innerHTML = `
      <div class="as-ed-section">
        <h3>Motion Spec</h3>
        <div class="as-ed-row" style="gap:4px">
          <input type="text" class="as-ed-input" data-author-name value="${esc(this.spec.name)}" placeholder="Motion name" style="flex:1;min-width:0;padding:4px 6px;background:#1a202c;border:1px solid #4a5568;color:#e2e8f0;border-radius:4px;font-size:12px" />
          <label class="as-ed-meta" style="display:flex;align-items:center;gap:3px">
            <input type="checkbox" data-author-loop ${this.spec.loop ? 'checked' : ''} /> Loop
          </label>
        </div>
        <div class="as-ed-row" style="gap:6px;margin-top:6px">
          <label class="as-ed-meta" style="display:flex;align-items:center;gap:4px">Dur(s)
            <input type="number" data-author-dur value="${fmt(this.spec.duration)}" min="0.2" max="30" step="0.1" style="width:54px;padding:2px 4px;background:#1a202c;border:1px solid #4a5568;color:#e2e8f0;border-radius:4px;font-size:11px" />
          </label>
          <label class="as-ed-meta" style="display:flex;align-items:center;gap:4px">FPS
            <input type="number" data-author-fps value="${this.spec.fps ?? 30}" min="10" max="60" step="5" style="width:46px;padding:2px 4px;background:#1a202c;border:1px solid #4a5568;color:#e2e8f0;border-radius:4px;font-size:11px" />
          </label>
          <select class="as-ed-select" data-author-stance style="flex:1">
            <option value="relaxed" ${stanceName === 'relaxed' ? 'selected' : ''}>Stance: relaxed</option>
            <option value="rest" ${stanceName === 'rest' ? 'selected' : ''}>Stance: rest</option>
          </select>
        </div>
        <div class="as-ed-row" style="gap:4px;margin-top:6px;flex-wrap:wrap">
          <button class="as-ed-btn primary" data-author-save style="flex:1">Save to Project</button>
          <button class="as-ed-btn" data-author-bake style="flex:1">Bake to Clips</button>
          <button class="as-ed-btn" data-author-undo ${this.canUndo ? '' : 'disabled'} title="Undo (Ctrl+Z)">↶</button>
          <button class="as-ed-btn" data-author-redo ${this.canRedo ? '' : 'disabled'} title="Redo (Ctrl+Shift+Z)">↷</button>
          <button class="as-ed-btn" data-author-snap title="Render 4-view turnaround at current time">Turnaround</button>
        </div>
        <div class="as-ed-row" style="gap:4px;margin-top:4px">
          <button class="as-ed-btn" data-author-load-json style="flex:1">Load .motion.json</button>
          <button class="as-ed-btn" data-author-dl-json style="flex:1">Download JSON</button>
          <input type="file" accept=".json" data-author-file style="display:none" />
        </div>
        ${
          this.host.getActiveClip() || this.refClip
            ? `<div class="as-ed-row" style="gap:4px;margin-top:4px">
                <button class="as-ed-btn" data-author-convert-clip style="flex:1" title="Sample active clip into editable control keyframes">Convert Active Clip</button>
                <button class="as-ed-btn ${this.ghostEnabled ? 'active' : ''}" data-author-ghost title="Toggle translucent cyan reference ghost">Ghost Ref</button>
              </div>`
            : ''
        }
        ${
          this.lastComparison
            ? `<div class="as-ed-meta" style="margin-top:4px;display:flex;justify-content:space-between;align-items:center">
                <span>vs ${esc(this.refClipName || 'ref')}: mean ${this.lastComparison.meanErrorMm}mm, max ${this.lastComparison.maxErrorMm}mm (${esc(this.lastComparison.maxErrorBone)} @ ${this.lastComparison.maxErrorTime}s)</span>
                <button class="as-ed-btn" data-author-recompare style="padding:1px 5px;font-size:10px">Diff</button>
              </div>`
            : ''
        }
      </div>

      <div class="as-ed-section">
        <h3>Timeline &amp; Pose</h3>
        <div class="as-ed-row" style="gap:6px;align-items:center">
          <button class="as-ed-btn" data-author-play style="min-width:52px">${this.playing ? 'Pause' : 'Play'}</button>
          <input type="range" data-author-scrub min="0" max="${this.spec.duration || 1}" step="0.01" value="${this.currentTime}" style="flex:1" />
          <span class="as-ed-meta" data-author-time-label style="font-variant-numeric:tabular-nums;white-space:nowrap">${this.currentTime.toFixed(2)}s / ${(this.spec.duration || 1).toFixed(2)}s</span>
        </div>
        ${
          keyTimes.length > 0
            ? `<div class="as-ed-row" style="gap:3px;flex-wrap:wrap;margin-top:4px">
                <span class="as-ed-meta">Keys:</span>
                ${keyTimes
                  .map(
                    (kt) =>
                      `<button class="as-ed-btn ${Math.abs(kt - this.currentTime) < 0.015 ? 'active' : ''}" data-author-jump="${kt}" style="padding:1px 5px;font-size:10px">${kt.toFixed(2)}s</button>`,
                  )
                  .join('')}
              </div>`
            : `<div class="as-ed-meta" style="margin-top:4px">No keyframes or primitives yet. Move sliders and click Key Changed.</div>`
        }
        <div class="as-ed-row" style="gap:4px;margin-top:6px;flex-wrap:wrap">
          <button class="as-ed-btn ${this.dirty.size > 0 ? 'primary' : ''}" data-author-key-changed style="flex:1">Key Changed (${this.dirty.size})</button>
          <button class="as-ed-btn" data-author-key-all>Key All</button>
          <button class="as-ed-btn" data-author-mirror="L" title="Mirror Left controls to Right">L→R</button>
          <button class="as-ed-btn" data-author-mirror="R" title="Mirror Right controls to Left">R→L</button>
          <button class="as-ed-btn" data-author-reset-pose title="Reset current pose to stance">Reset</button>
        </div>
      </div>

      ${
        reportErrors.length || this.liveOverlaps.length || reportOverlaps.length || this.liveClamps.length || reportClamps.length
          ? `<div class="as-ed-section" style="border-left:3px solid ${reportErrors.length || this.liveOverlaps.length ? '#f56565' : '#ecc94b'};padding-left:8px">
              <h3>Safety &amp; Limits</h3>
              ${reportErrors.map((e) => `<div style="color:#fc8181;font-size:11px">Error: ${esc(e)}</div>`).join('')}
              ${this.liveOverlaps
                .map((o) => `<div style="color:#fc8181;font-size:11px">Overlap now: ${esc(o.a)} × ${esc(o.b)} (${o.depthMm} mm)</div>`)
                .join('')}
              ${reportOverlaps
                .map(
                  (c) =>
                    `<div style="color:#f6ad55;font-size:11px">Spec overlap: ${esc(c.a)} × ${esc(c.b)} (${c.from.toFixed(2)}–${c.to.toFixed(2)}s, ${Math.round(c.worst.depth * 1000)} mm)</div>`,
                )
                .join('')}
              ${this.liveClamps
                .map(
                  (c) =>
                    `<div style="color:#faf089;font-size:11px">Clamped now: ${esc(c.control)} (${c.reason}${c.by ? ' by ' + esc(c.by) : ''}: ${fmt(c.requested)} → ${fmt(c.applied)})</div>`,
                )
                .join('')}
              ${reportClamps
                .slice(0, 4)
                .map(
                  (c) =>
                    `<div style="color:#fbd38d;font-size:11px">Spec clamp: ${esc(c.control)} (${c.from.toFixed(2)}–${c.to.toFixed(2)}s: ${fmt(c.worst.requested)} → ${fmt(c.worst.applied)})</div>`,
                )
                .join('')}
            </div>`
          : ''
      }

      ${
        this.snapshotDataUrl
          ? `<div class="as-ed-section">
              <div class="as-ed-row" style="justify-content:space-between;align-items:center">
                <h3 style="margin:0">Turnaround Snapshot</h3>
                <div style="display:flex;gap:4px">
                  <a class="as-ed-btn" href="${this.snapshotDataUrl}" download="${esc(slugify(this.spec.name || 'motion'))}-turnaround.png" style="text-decoration:none">Download PNG</a>
                  <button class="as-ed-btn" data-author-close-snap>×</button>
                </div>
              </div>
              <img src="${this.snapshotDataUrl}" style="width:100%;border-radius:4px;margin-top:6px;border:1px solid #2d3748" />
            </div>`
          : ''
      }

      <div class="as-ed-section">
        <h3>Controls (Coupled Limits)</h3>
        ${regions
          .map((reg) => {
            const isOpen = this.openRegions.has(reg.id);
            const dirtyCount = reg.controls.filter((c) => this.dirty.has(c.id)).length;
            return `
              <details data-author-region="${reg.id}" ${isOpen ? 'open' : ''} style="margin-bottom:4px">
                <summary style="cursor:pointer;font-size:12px;font-weight:600;padding:3px 0;color:#cbd5e0">
                  ${esc(reg.label)} ${dirtyCount > 0 ? `<span style="color:#63b3ed">(${dirtyCount} edited)</span>` : ''}
                </summary>
                <div style="display:flex;flex-direction:column;gap:4px;padding:4px 0 6px">
                  ${reg.controls
                    .map((c) => {
                      const val = this.livePose[c.id] ?? c.neutral ?? 0;
                      const [rMin, rMax] = rig.effectiveRange(c.id, this.livePose);
                      const step = c.unit === 'deg' ? 1 : 0.01;
                      const isDirty = this.dirty.has(c.id);
                      return `
                        <div style="display:grid;grid-template-columns:1fr 48px 22px 22px;gap:3px;align-items:center" title="${esc(c.positive ? '+: ' + c.positive : c.label)}">
                          <div>
                            <div style="display:flex;justify-content:space-between;font-size:11px;color:${isDirty ? '#90cdf4' : '#a0aec0'}">
                              <span>${esc(c.label)}</span>
                              <span style="font-size:10px;opacity:0.7">[${fmt(rMin, c.unit === 'deg' ? 0 : 2)}..${fmt(rMax, c.unit === 'deg' ? 0 : 2)}]</span>
                            </div>
                            <input type="range" data-author-ctrl="${esc(c.id)}" min="${rMin}" max="${rMax}" step="${step}" value="${val}" style="width:100%;margin:0" />
                          </div>
                          <span data-author-ctrl-val="${esc(c.id)}" style="font-size:11px;text-align:right;font-variant-numeric:tabular-nums">${fmt(val, c.unit === 'deg' ? 0 : 2)}${c.unit === 'deg' ? '°' : ''}</span>
                          <button class="as-ed-btn" data-author-key-one="${esc(c.id)}" title="Key ${esc(c.id)} at t=${this.currentTime.toFixed(2)}s" style="padding:1px 4px;font-size:10px">◆</button>
                          <button class="as-ed-btn" data-author-reset-one="${esc(c.id)}" title="Reset ${esc(c.id)} to stance default" style="padding:1px 4px;font-size:10px">↺</button>
                        </div>
                      `;
                    })
                    .join('')}
                </div>
              </details>
            `;
          })
          .join('')}
      </div>

      <div class="as-ed-section">
        <h3>Primitives</h3>
        <div class="as-ed-row" style="gap:4px">
          <select class="as-ed-select" data-author-prim style="flex:1">
            ${primIds
              .map((id) => `<option value="${esc(id)}" ${id === this.selectedPrimitive ? 'selected' : ''}>${esc(id)}</option>`)
              .join('')}
          </select>
          ${
            activePrim && activePrim.kind !== 'crouch' && activePrim.sided
              ? `<select class="as-ed-select" data-author-prim-side style="width:66px">
                  <option value="R" ${this.primSide === 'R' ? 'selected' : ''}>R</option>
                  <option value="L" ${this.primSide === 'L' ? 'selected' : ''}>L</option>
                  <option value="both" ${this.primSide === 'both' ? 'selected' : ''}>Both</option>
                </select>`
              : ''
          }
        </div>
        ${activePrim?.description ? `<div class="as-ed-meta" style="margin-top:4px">${esc(activePrim.description)}</div>` : ''}
        <div class="as-ed-row" style="gap:6px;margin-top:6px">
          <label class="as-ed-meta" style="display:flex;align-items:center;gap:4px">Start
            <input type="number" data-author-prim-start value="${fmt(this.primStart)}" min="0" max="${this.spec.duration}" step="0.1" style="width:52px;padding:2px 4px;background:#1a202c;border:1px solid #4a5568;color:#e2e8f0;border-radius:4px;font-size:11px" />
          </label>
          <label class="as-ed-meta" style="display:flex;align-items:center;gap:4px">End
            <input type="number" data-author-prim-end value="${fmt(this.primEnd)}" min="0" max="${this.spec.duration}" step="0.1" style="width:52px;padding:2px 4px;background:#1a202c;border:1px solid #4a5568;color:#e2e8f0;border-radius:4px;font-size:11px" />
          </label>
        </div>
        ${
          activePrim?.params && Object.keys(activePrim.params).length > 0
            ? `<div style="display:grid;grid-template-columns:1fr 1fr;gap:4px;margin-top:6px">
                ${Object.entries(activePrim.params)
                  .map(([k, def]) => {
                    const cur = this.primParams[k] ?? (def.default !== undefined ? String(def.default) : '');
                    return `
                      <label class="as-ed-meta" style="display:flex;flex-direction:column;gap:2px">
                        <span>${esc(k)}</span>
                        <input type="${def.type === 'number' ? 'number' : 'text'}" data-author-prim-param="${esc(k)}" value="${esc(cur)}" ${def.type === 'number' ? 'step="any"' : ''} placeholder="${def.default !== undefined ? esc(String(def.default)) : ''}" style="padding:2px 4px;background:#1a202c;border:1px solid #4a5568;color:#e2e8f0;border-radius:4px;font-size:11px" />
                      </label>
                    `;
                  })
                  .join('')}
              </div>`
            : ''
        }
        <button class="as-ed-btn" data-author-add-prim style="width:100%;margin-top:6px">+ Add Primitive Layer</button>
      </div>

      <div class="as-ed-section">
        <h3>Layers (${this.spec.layers.length})</h3>
        ${
          this.spec.layers.length === 0
            ? `<div class="as-ed-meta">No layers yet.</div>`
            : `<div style="display:flex;flex-direction:column;gap:4px">
                ${this.spec.layers
                  .map((l, idx) => {
                    const title = isTrackLayer(l)
                      ? `${l.track} (${l.keys.length} key${l.keys.length === 1 ? '' : 's'})`
                      : 'weaponIk' in l
                        ? `WeaponIK ${l.weaponIk} (${l.keys.length} key${l.keys.length === 1 ? '' : 's'})`
                        : `${l.primitive}${l.side ? ' [' + l.side + ']' : ''} ${l.start.toFixed(2)}–${l.end.toFixed(2)}s`;
                    const mode = l.mode ?? 'set';
                    return `
                      <div class="as-ed-row" style="gap:3px;align-items:center;padding:3px 5px;background:#1a202c;border-radius:4px;opacity:${l.mute ? '0.5' : '1'}">
                        <span style="flex:1;font-size:11px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${esc(title)}">${esc(title)}</span>
                        ${'weaponIk' in l && this.host.onEditWeaponLayer ? `<button class="as-ed-btn" data-author-layer-keys="${idx}" style="padding:1px 4px;font-size:10px" title="Edit these weapon keys in the FPS Lab">Keys</button>` : ''}
                        <button class="as-ed-btn" data-author-layer-mode="${idx}" style="padding:1px 4px;font-size:10px" title="Toggle set/add">${mode}</button>
                        <button class="as-ed-btn ${l.mute ? 'active' : ''}" data-author-layer-mute="${idx}" style="padding:1px 4px;font-size:10px" title="Mute">M</button>
                        <button class="as-ed-btn" data-author-layer-up="${idx}" ${idx === 0 ? 'disabled' : ''} style="padding:1px 4px;font-size:10px">↑</button>
                        <button class="as-ed-btn" data-author-layer-dn="${idx}" ${idx === this.spec.layers.length - 1 ? 'disabled' : ''} style="padding:1px 4px;font-size:10px">↓</button>
                        <button class="as-ed-btn" data-author-layer-del="${idx}" style="padding:1px 4px;font-size:10px">×</button>
                      </div>
                    `;
                  })
                  .join('')}
              </div>`
        }
      </div>
    `;

    this.bindEvents(container, rig);
  }

  private bindEvents(container: HTMLElement, rig: ControlRig): void {
    container.querySelector<HTMLInputElement>('[data-author-name]')?.addEventListener('change', (ev) => {
      this.spec.name = (ev.target as HTMLInputElement).value.trim() || 'Untitled';
    });
    container.querySelector<HTMLInputElement>('[data-author-loop]')?.addEventListener('change', (ev) => {
      this.spec.loop = (ev.target as HTMLInputElement).checked;
      this.revalidate();
      this.render();
    });
    container.querySelector<HTMLInputElement>('[data-author-dur]')?.addEventListener('change', (ev) => {
      const v = Number((ev.target as HTMLInputElement).value);
      if (Number.isFinite(v) && v >= 0.1) {
        this.spec.duration = v;
        if (this.currentTime > v) this.currentTime = v;
        this.revalidate();
        this.applyAt(this.currentTime);
        this.render();
      }
    });
    container.querySelector<HTMLInputElement>('[data-author-fps]')?.addEventListener('change', (ev) => {
      const v = Number((ev.target as HTMLInputElement).value);
      if (Number.isFinite(v) && v >= 5) {
        this.spec.fps = Math.round(v);
        this.revalidate();
      }
    });
    container.querySelector<HTMLSelectElement>('[data-author-stance]')?.addEventListener('change', (ev) => {
      this.spec.stance = (ev.target as HTMLSelectElement).value;
      this.dirty.clear();
      this.revalidate();
      this.applyAt(this.currentTime);
      this.render();
    });

    container.querySelector<HTMLButtonElement>('[data-author-save]')?.addEventListener('click', () => {
      void this.saveToProject();
    });
    container.querySelector<HTMLButtonElement>('[data-author-bake]')?.addEventListener('click', () => {
      void this.bakeToClip();
    });
    container.querySelector<HTMLButtonElement>('[data-author-undo]')?.addEventListener('click', () => this.undo());
    container.querySelector<HTMLButtonElement>('[data-author-redo]')?.addEventListener('click', () => this.redo());
    container.querySelectorAll<HTMLButtonElement>('[data-author-layer-keys]').forEach((btn) => {
      btn.addEventListener('click', () => this.host.onEditWeaponLayer?.(Number(btn.dataset.authorLayerKeys)));
    });
    container.querySelector<HTMLButtonElement>('[data-author-snap]')?.addEventListener('click', () => {
      this.takeTurnaroundSnapshot();
    });
    container.querySelector<HTMLButtonElement>('[data-author-convert-clip]')?.addEventListener('click', () => {
      this.convertActiveClip();
    });
    container.querySelector<HTMLButtonElement>('[data-author-ghost]')?.addEventListener('click', () => {
      this.ghostEnabled = !this.ghostEnabled;
      this.ensureGhost();
      this.render();
    });
    container.querySelector<HTMLButtonElement>('[data-author-recompare]')?.addEventListener('click', () => {
      this.refreshComparison();
      this.render();
    });
    container.querySelector<HTMLButtonElement>('[data-author-close-snap]')?.addEventListener('click', () => {
      this.snapshotDataUrl = null;
      this.render();
    });

    const fileInput = container.querySelector<HTMLInputElement>('[data-author-file]');
    container.querySelector<HTMLButtonElement>('[data-author-load-json]')?.addEventListener('click', () => {
      fileInput?.click();
    });
    fileInput?.addEventListener('change', async () => {
      const f = fileInput.files?.[0];
      if (!f) return;
      try {
        const parsed = JSON.parse(await f.text()) as MotionSpec;
        this.loadSpec(parsed);
        this.host.setStatus(`Loaded ${f.name}`);
      } catch (err) {
        this.host.setStatus(`Invalid motion JSON: ${err instanceof Error ? err.message : String(err)}`);
      }
    });
    container.querySelector<HTMLButtonElement>('[data-author-dl-json]')?.addEventListener('click', () => {
      const id = this.spec.id ? slugify(this.spec.id) : slugify(this.spec.name || 'motion');
      const blob = new Blob([JSON.stringify({ ...this.spec, id }, null, 2) + '\n'], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${id}.motion.json`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    });

    // Playhead
    container.querySelector<HTMLButtonElement>('[data-author-play]')?.addEventListener('click', () => {
      this.setPlaying(!this.playing);
    });
    container.querySelector<HTMLInputElement>('[data-author-scrub]')?.addEventListener('input', (ev) => {
      this.playing = false;
      this.currentTime = Number((ev.target as HTMLInputElement).value) || 0;
      this.dirty.clear();
      this.applyAt(this.currentTime);
      this.render();
    });
    container.querySelectorAll<HTMLButtonElement>('[data-author-jump]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.playing = false;
        this.currentTime = Number(btn.dataset.authorJump) || 0;
        this.dirty.clear();
        this.applyAt(this.currentTime);
        this.render();
      });
    });

    // Pose actions
    container.querySelector<HTMLButtonElement>('[data-author-key-changed]')?.addEventListener('click', () => {
      this.keyControls(Array.from(this.dirty));
    });
    container.querySelector<HTMLButtonElement>('[data-author-key-all]')?.addEventListener('click', () => {
      const stanceName = typeof this.spec.stance === 'string' ? this.spec.stance : 'relaxed';
      const base = rig.stance(stanceName);
      const changed = rig.profile.controls
        .map((c) => c.id)
        .filter((id) => Math.abs((this.livePose[id] ?? 0) - (base[id] ?? 0)) > 1e-3 || this.dirty.has(id));
      this.keyControls(changed.length > 0 ? changed : rig.profile.controls.map((c) => c.id));
    });
    container.querySelectorAll<HTMLButtonElement>('[data-author-mirror]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const side = btn.dataset.authorMirror as 'L' | 'R';
        this.mirrorPose(side);
      });
    });
    container.querySelector<HTMLButtonElement>('[data-author-reset-pose]')?.addEventListener('click', () => {
      const stanceName = typeof this.spec.stance === 'string' ? this.spec.stance : 'relaxed';
      this.livePose = rig.stance(stanceName);
      this.dirty.clear();
      rig.apply(this.livePose, this.livePose);
      this.render();
    });

    // Region collapse state
    container.querySelectorAll<HTMLDetailsElement>('[data-author-region]').forEach((el) => {
      el.addEventListener('toggle', () => {
        const id = el.dataset.authorRegion!;
        if (el.open) this.openRegions.add(id);
        else this.openRegions.delete(id);
      });
    });

    // Sliders: update live pose smoothly without rebuilding DOM on every input tick; re-render on change so coupled ranges refresh
    container.querySelectorAll<HTMLInputElement>('[data-author-ctrl]').forEach((input) => {
      const id = input.dataset.authorCtrl!;
      const def = rig.profile.controls.find((c) => c.id === id);
      input.addEventListener('input', () => {
        this.setControlValue(id, Number(input.value));
        const valEl = container.querySelector<HTMLElement>(`[data-author-ctrl-val="${CSS.escape(id)}"]`);
        if (valEl && def) {
          const v = this.livePose[id] ?? 0;
          valEl.textContent = `${fmt(v, def.unit === 'deg' ? 0 : 2)}${def.unit === 'deg' ? '°' : ''}`;
        }
      });
      input.addEventListener('change', () => {
        this.render();
      });
    });
    container.querySelectorAll<HTMLButtonElement>('[data-author-key-one]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.keyControls([btn.dataset.authorKeyOne!]);
      });
    });
    container.querySelectorAll<HTMLButtonElement>('[data-author-reset-one]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = btn.dataset.authorResetOne!;
        const stanceName = typeof this.spec.stance === 'string' ? this.spec.stance : 'relaxed';
        const base = rig.stance(stanceName);
        const def = rig.profile.controlById.get(id);
        this.setControlValue(id, base[id] ?? def?.neutral ?? 0);
        this.render();
      });
    });

    // Primitives
    container.querySelector<HTMLSelectElement>('[data-author-prim]')?.addEventListener('change', (ev) => {
      this.selectedPrimitive = (ev.target as HTMLSelectElement).value;
      this.primParams = {};
      this.render();
    });
    container.querySelector<HTMLSelectElement>('[data-author-prim-side]')?.addEventListener('change', (ev) => {
      this.primSide = (ev.target as HTMLSelectElement).value as 'L' | 'R' | 'both';
    });
    container.querySelector<HTMLInputElement>('[data-author-prim-start]')?.addEventListener('change', (ev) => {
      this.primStart = Number((ev.target as HTMLInputElement).value) || 0;
    });
    container.querySelector<HTMLInputElement>('[data-author-prim-end]')?.addEventListener('change', (ev) => {
      this.primEnd = Number((ev.target as HTMLInputElement).value) || 0.6;
    });
    container.querySelectorAll<HTMLInputElement>('[data-author-prim-param]').forEach((inp) => {
      inp.addEventListener('input', () => {
        this.primParams[inp.dataset.authorPrimParam!] = inp.value;
      });
    });
    container.querySelector<HTMLButtonElement>('[data-author-add-prim]')?.addEventListener('click', () => {
      const def = rig.profile.primitives[this.selectedPrimitive];
      if (!def) return;
      const params: Record<string, number | string> = {};
      if (def.params) {
        for (const [k, pdef] of Object.entries(def.params)) {
          const raw = (this.primParams[k] ?? '').trim();
          if (raw === '') continue;
          params[k] = pdef.type === 'number' ? Number(raw) : raw;
        }
      }
      const layer: PrimitiveLayer = {
        primitive: this.selectedPrimitive,
        start: this.primStart,
        end: Math.max(this.primStart + 0.05, this.primEnd),
        ...(def.kind !== 'crouch' && def.sided ? { side: this.primSide } : {}),
        ...(Object.keys(params).length > 0 ? { params } : {}),
      };
      this.spec.layers.push(layer);
      this.revalidate();
      this.applyAt(this.currentTime);
      this.host.setStatus(`Added primitive ${layer.primitive}`);
      this.render();
    });

    // Layer list actions
    container.querySelectorAll<HTMLButtonElement>('[data-author-layer-mode]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const i = Number(btn.dataset.authorLayerMode);
        const l = this.spec.layers[i];
        if (!l) return;
        l.mode = (l.mode ?? 'set') === 'set' ? 'add' : 'set';
        this.revalidate();
        this.applyAt(this.currentTime);
        this.render();
      });
    });
    container.querySelectorAll<HTMLButtonElement>('[data-author-layer-mute]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const i = Number(btn.dataset.authorLayerMute);
        const l = this.spec.layers[i];
        if (!l) return;
        l.mute = !l.mute;
        this.revalidate();
        this.applyAt(this.currentTime);
        this.render();
      });
    });
    container.querySelectorAll<HTMLButtonElement>('[data-author-layer-up]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const i = Number(btn.dataset.authorLayerUp);
        if (i <= 0) return;
        const [item] = this.spec.layers.splice(i, 1);
        this.spec.layers.splice(i - 1, 0, item);
        this.revalidate();
        this.applyAt(this.currentTime);
        this.render();
      });
    });
    container.querySelectorAll<HTMLButtonElement>('[data-author-layer-dn]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const i = Number(btn.dataset.authorLayerDn);
        if (i >= this.spec.layers.length - 1) return;
        const [item] = this.spec.layers.splice(i, 1);
        this.spec.layers.splice(i + 1, 0, item);
        this.revalidate();
        this.applyAt(this.currentTime);
        this.render();
      });
    });
    container.querySelectorAll<HTMLButtonElement>('[data-author-layer-del]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const i = Number(btn.dataset.authorLayerDel);
        this.spec.layers.splice(i, 1);
        this.revalidate();
        this.applyAt(this.currentTime);
        this.render();
      });
    });
  }
}
