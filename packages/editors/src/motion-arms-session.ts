/**
 * The open spec of a clip that an imported pair of first-person arms already plays. The FPS Lab edits it like a clip on
 * the Author tab's character, but on the project's own arms, and the project's own tools bake it.
 */
import type * as THREE from 'three';
import {
  ArmsClip,
  createSpecRig,
  loadControlProfile,
  type FpsCameraConfig,
  type MotionSpec,
  type SpecRig,
  type WeaponIkKey,
  type WeaponRigSpec,
  type WristRange,
  type WristSpell,
  wristSpells,
} from '@asset-studio/motion';
import { PARAHUMAN_CONTROL_PROFILE_ID } from '@asset-studio/motion/parahuman';
import type { MotionSpecSession, WeaponSolveStatus, WristGuide } from './motion-author-panel.js';
import { MotionSpecHistory } from './motion-spec-history.js';

/** What a project says of a clip, so its weapon keys can be edited on the arms that play it. */
export interface ClipSpecSource {
  /** The spec the clip was baked from. */
  spec: MotionSpec;
  /** Edits of it that were not saved yet, to go on with. */
  edited?: MotionSpec;
  /** The weapon it was made with, which may not be the one being shown. */
  weaponRig: WeaponRigSpec;
  /** How far the project lets a wrist bend, in degrees. */
  wrist?: Partial<WristRange>;
  /** The hands whose forearms this clip's own keys decide, when that is not both. Easing the wrists turns only these. */
  easesSides?: ReadonlyArray<'L' | 'R'>;
  /** Writes the spec and bakes the clip. Answers where the arms with the new clip are. */
  save: (spec: MotionSpec) => Promise<string>;
  /** Told after every finished edit: the edited spec, or null when it is as saved. */
  onEdited?: (spec: MotionSpec | null) => void;
  /** Something to know about a key before changing it. */
  keyNote?: (key: WeaponIkKey) => string | undefined;
}

export interface ArmsSpecSessionOptions extends ClipSpecSource {
  /** The editor's id of the clip. */
  clipId: string;
  root: THREE.Object3D;
  skeleton: THREE.Skeleton;
  clip: THREE.AnimationClip;
  camera: Partial<FpsCameraConfig>;
  /** Loads the arms saved at `url` and answers this clip as it is there. */
  reload: (url: string) => Promise<THREE.AnimationClip>;
  setStatus: (msg: string, busy?: boolean) => void;
}

export class ArmsSpecSession implements MotionSpecSession {
  public readonly ownArms = true;
  public readonly clipId: string;
  public readonly keyNote?: (key: WeaponIkKey) => string | undefined;
  public repeat = true;
  public playbackRate = 1;
  private readonly rig: SpecRig;
  private readonly arms: ArmsClip;
  private readonly options: ArmsSpecSessionOptions;
  private readonly history: MotionSpecHistory;
  private spec: MotionSpec;
  private saved: string;
  private time = 0;
  private playing = false;
  private saving = false;
  private revision = 0;
  private unfinished = false;
  private solve: WeaponSolveStatus | null = null;

  private strained: { spec: MotionSpec; spells: Record<'L' | 'R', WristSpell[]> } | null = null;

  public readonly wrists: WristGuide = {
    now: () => (this.solve ? (['R', 'L'] as const).map((side) => ({ side, ...this.arms.wristNow(side) })) : []),
    ease: (side) => this.arms.wristEase(side),
    spells: () => {
      // Playing it all through takes too long for every step of a drag.
      if (this.strained && (this.unfinished || this.strained.spec === this.spec)) return this.strained.spells;
      const { R, L } = this.arms.wristsThrough(this.spec);
      this.strained = { spec: this.spec, spells: { R: wristSpells(R), L: wristSpells(L) } };
      this.pose();
      return this.strained.spells;
    },
    eased: (keyIndex) => {
      const sides = this.options.easesSides;
      const out = keyIndex === undefined ? this.arms.easeWrists(this.spec, { sides }) : this.arms.easeKey(this.spec, keyIndex, sides);
      this.pose();
      return JSON.stringify(out) === JSON.stringify(this.spec) ? this.spec : out;
    },
  };

  constructor(options: ArmsSpecSessionOptions) {
    this.options = options;
    this.clipId = options.clipId;
    this.keyNote = options.keyNote;
    this.rig = createSpecRig(loadControlProfile(options.spec.rig ?? PARAHUMAN_CONTROL_PROFILE_ID));
    this.arms = new ArmsClip({ ...options, rig: this.rig });
    this.saved = JSON.stringify(options.spec);
    this.history = new MotionSpecHistory(options.spec);
    this.spec = options.spec;
    if (options.edited) {
      this.spec = options.edited;
      this.history.record(this.spec);
    }
  }

  public peekSpec(): MotionSpec {
    return this.spec;
  }

  public getRevision(): number {
    return this.revision;
  }

  public previewSpec(spec: MotionSpec): void {
    this.spec = spec;
    this.unfinished = true;
    this.revision++;
    this.playing = false;
    this.pose();
  }

  public replaceSpec(spec: MotionSpec): void {
    this.spec = spec;
    this.history.record(spec);
    this.changed();
  }

  public getRig(): SpecRig {
    return this.rig;
  }

  public getCurrentTime(): number {
    return this.time;
  }

  public seek(t: number): void {
    this.playing = false;
    this.time = Math.min(Math.max(t, 0), this.spec.duration);
    this.pose();
  }

  public isPlaying(): boolean {
    return this.playing;
  }

  public setPlaying(playing: boolean): void {
    if (playing && this.time >= this.spec.duration - 1e-6) this.time = 0;
    this.playing = playing;
  }

  public tick(dt: number): void {
    if (!this.playing) return;
    const length = Math.max(0.05, this.spec.duration);
    this.time += dt * this.playbackRate;
    if (this.time >= length) {
      const again = this.repeat || Boolean(this.spec.loop);
      this.time = again ? this.time % length : length;
      this.playing = again;
    }
    this.pose();
  }

  /** Puts the arms where the spec has them now, after something else moved them. */
  public pose(): void {
    try {
      const { forearmGaveDeg } = this.arms.pose(this.spec, this.time);
      this.solve = { posErrorMm: 0, rotErrorDeg: 0, forearmGaveDeg };
    } catch (err) {
      this.solve = null;
      this.options.setStatus(`Cannot show this edit: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  public getWeaponSolve(): WeaponSolveStatus | null {
    return this.solve;
  }

  public get canUndo(): boolean {
    return this.history.canUndo;
  }

  public get canRedo(): boolean {
    return this.history.canRedo;
  }

  public undo(): boolean {
    return this.goTo(this.history.undo());
  }

  public redo(): boolean {
    return this.goTo(this.history.redo());
  }

  public async save(): Promise<void> {
    const { save, reload, setStatus } = this.options;
    if (this.saving) return;
    const spec = this.spec;
    const text = JSON.stringify(spec);
    if (text === this.saved) {
      setStatus('Nothing to save: this clip is as it was baked.');
      return;
    }
    this.saving = true;
    setStatus(`Saving and baking ${spec.name}...`);
    try {
      const url = await save(spec);
      const clip = await reload(url);
      this.arms.setBaked(clip, spec);
      this.saved = text;
      this.changed();
      setStatus(`Saved ${spec.name}. These arms now play the new bake.`);
    } catch (err) {
      setStatus(`Not saved: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      this.saving = false;
    }
  }

  private goTo(spec: MotionSpec | null): boolean {
    if (!spec) return false;
    this.spec = spec;
    this.changed();
    return true;
  }

  private changed(): void {
    this.unfinished = false;
    this.revision++;
    this.time = Math.min(this.time, this.spec.duration);
    this.pose();
    this.options.onEdited?.(JSON.stringify(this.spec) === this.saved ? null : this.spec);
  }
}
