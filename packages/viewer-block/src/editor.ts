import * as THREE from 'three';
import { TransformControls } from 'three/examples/jsm/controls/TransformControls.js';
import type { BlockSceneHost } from './scene-host.js';
import type {
  BlockEditConstraints,
  BlockTransformCommit,
  BlockValidationIssue,
  Vec3Tuple,
} from './types.js';

const RAD2DEG = 180 / Math.PI;
const DEG2RAD = Math.PI / 180;

/** Snaps a scalar value to `step` (returning unmodified value if step <= 0). */
export function snapScalar(v: number, step: number): number {
  if (!Number.isFinite(step) || step <= 0) return Math.round(v * 10000) / 10000;
  return Math.round(Math.round(v / step) * step * 10000) / 10000;
}

/**
 * Applies grid/angle snapping, XZ plane lock, bounds clamping, Y-only yaw extraction
 * (stripping pitch/roll drift via YXZ Euler), and `yOffset` foot-position compensation.
 */
export function constrainPlacementTransform(
  rawPosition: Vec3Tuple,
  rawEuler: THREE.Euler | { x: number; y: number; z: number; order?: string },
  constraints: BlockEditConstraints = {},
  opts?: { yOffset?: number; baseY?: number },
): { position: Vec3Tuple; yawDeg: number } {
  const gridSnap = constraints.gridSnapM ?? 0.25;
  const yawSnap = constraints.yawSnapDeg ?? 15;
  const yOffset = opts?.yOffset ?? 0;

  let x = snapScalar(rawPosition[0], gridSnap);
  let y = constraints.planeOnlyXZ
    ? opts?.baseY ?? rawPosition[1] - yOffset
    : snapScalar(rawPosition[1] - yOffset, gridSnap);
  let z = snapScalar(rawPosition[2], gridSnap);

  if (constraints.bounds) {
    const { min, max } = constraints.bounds;
    x = Math.max(min[0], Math.min(max[0], x));
    y = Math.max(min[1], Math.min(max[1], y));
    z = Math.max(min[2], Math.min(max[2], z));
  }

  // Extract pure Y yaw via YXZ Euler to strip pitch/roll drift
  const euler =
    rawEuler instanceof THREE.Euler
      ? rawEuler.clone().reorder('YXZ')
      : new THREE.Euler(rawEuler.x, rawEuler.y, rawEuler.z, 'YXZ');
  let yawDeg = snapScalar(euler.y * RAD2DEG, yawSnap);
  yawDeg = ((yawDeg % 360) + 360) % 360;
  if (yawDeg === 360) yawDeg = 0;

  return { position: [x, y, z], yawDeg };
}

/** Bounded 40-deep undo/redo draft stack (matching Dagger/Wandering editing UX). */
export class UndoStack<T> {
  private readonly maxDepth: number;
  private baselineJson: string;
  private currentVal: T;
  private past: T[] = [];
  private future: T[] = [];

  constructor(initial: T, maxDepth = 40) {
    this.maxDepth = maxDepth;
    this.currentVal = structuredClone(initial);
    this.baselineJson = JSON.stringify(initial);
  }

  get current(): T {
    return this.currentVal;
  }

  get canUndo(): boolean {
    return this.past.length > 0;
  }

  get canRedo(): boolean {
    return this.future.length > 0;
  }

  get dirty(): boolean {
    return JSON.stringify(this.currentVal) !== this.baselineJson;
  }

  push(next: T): void {
    this.past.push(structuredClone(this.currentVal));
    if (this.past.length > this.maxDepth) this.past.shift();
    this.currentVal = structuredClone(next);
    this.future = [];
  }

  undo(): T | null {
    if (!this.past.length) return null;
    this.future.push(structuredClone(this.currentVal));
    this.currentVal = this.past.pop()!;
    return this.currentVal;
  }

  redo(): T | null {
    if (!this.future.length) return null;
    this.past.push(structuredClone(this.currentVal));
    this.currentVal = this.future.pop()!;
    return this.currentVal;
  }

  markSaved(saved: T = this.currentVal): void {
    this.currentVal = structuredClone(saved);
    this.baselineJson = JSON.stringify(saved);
  }

  reset(next: T): void {
    this.past = [];
    this.future = [];
    this.currentVal = structuredClone(next);
    this.baselineJson = JSON.stringify(next);
  }
}

export interface ConstrainedBlockEditorOptions<TDraft> {
  host: BlockSceneHost;
  constraints?: BlockEditConstraints;
  readOnly?: boolean;
  readOnlyReason?: string;
  validate?: (draft: TDraft) => Promise<BlockValidationIssue[]> | BlockValidationIssue[];
  save?: (draft: TDraft) => Promise<void>;
  onCommitTransform?: (commit: BlockTransformCommit) => void;
}

/**
 * Constrained 3D placement editor wrapping Three.js `TransformControls`:
 * - `G` = translate (grid snap, optional XZ-only plane lock & bounds clamp)
 * - `R` = Y-axis-only yaw rotate (angle snap, pitch/roll stripped via YXZ Euler)
 * - Disables `OrbitControls` while dragging and suppresses post-drag raycast click
 * - Guards read-only generated blocks and runs async validation hook before save
 */
export class BlockPlacementEditor<TDraft = unknown> {
  readonly host: BlockSceneHost;
  readonly gizmo: TransformControls;
  private constraints: BlockEditConstraints;
  private readOnly: boolean;
  private readOnlyReason: string;
  private activeId: string | null = null;
  private activeBaseY = 0;
  private activeYOffset = 0;
  private activeCanRotate = true;
  private readonly validateFn?: (draft: TDraft) => Promise<BlockValidationIssue[]> | BlockValidationIssue[];
  private readonly saveFn?: (draft: TDraft) => Promise<void>;
  private readonly onCommitTransform?: (commit: BlockTransformCommit) => void;

  constructor(opts: ConstrainedBlockEditorOptions<TDraft>) {
    this.host = opts.host;
    this.constraints = opts.constraints ?? {};
    this.readOnly = Boolean(opts.readOnly);
    this.readOnlyReason = opts.readOnlyReason || 'Generated block is read-only';
    this.validateFn = opts.validate;
    this.saveFn = opts.save;
    this.onCommitTransform = opts.onCommitTransform;

    this.gizmo = new TransformControls(this.host.camera, this.host.renderer.domElement);
    this.gizmo.setSpace('world');
    this.applyMode('translate');
    this.host.scene.add(this.gizmo.getHelper());

    this.gizmo.addEventListener('dragging-changed', (ev: { value: unknown }) => {
      const dragging = Boolean(ev.value);
      this.host.controls.enabled = !dragging;
      if (!dragging) {
        this.host.suppressNextPick();
        this.commitActiveTransform();
      }
    });

    window.addEventListener('keydown', this.handleKeyDown);
  }

  setReadOnly(readOnly: boolean, reason = ''): void {
    this.readOnly = readOnly;
    if (reason) this.readOnlyReason = reason;
    if (readOnly) this.detach();
  }

  setConstraints(next: BlockEditConstraints): void {
    this.constraints = next;
    this.applyMode(this.gizmo.getMode() === 'rotate' ? 'rotate' : 'translate');
  }

  applyMode(mode: 'translate' | 'rotate'): void {
    if (mode === 'rotate' && !this.activeCanRotate) return;
    this.gizmo.setMode(mode);
    if (mode === 'rotate') {
      this.gizmo.showX = false;
      this.gizmo.showY = true;
      this.gizmo.showZ = false;
      const yawSnap = this.constraints.yawSnapDeg ?? 15;
      this.gizmo.setRotationSnap(yawSnap > 0 ? yawSnap * DEG2RAD : null);
    } else {
      this.gizmo.showX = true;
      this.gizmo.showY = !this.constraints.planeOnlyXZ;
      this.gizmo.showZ = true;
      const gridSnap = this.constraints.gridSnapM ?? 0.25;
      this.gizmo.setTranslationSnap(gridSnap > 0 ? gridSnap : null);
    }
  }

  attach(placementId: string): boolean {
    if (this.readOnly) return false;
    const entry = this.host.getPlacementObject(placementId);
    if (!entry || entry.spec.readOnly || entry.spec.canTranslate === false) {
      this.detach();
      return false;
    }
    this.activeId = placementId;
    this.activeBaseY = entry.spec.position[1];
    this.activeYOffset = entry.spec.yOffset ?? 0;
    this.activeCanRotate = entry.spec.canRotate !== false;
    this.gizmo.attach(entry.root);
    this.applyMode('translate');
    return true;
  }

  detach(): void {
    this.activeId = null;
    this.gizmo.detach();
  }

  private commitActiveTransform(): void {
    if (!this.activeId) return;
    const entry = this.host.getPlacementObject(this.activeId);
    if (!entry) return;
    const rawPos: Vec3Tuple = [entry.root.position.x, entry.root.position.y, entry.root.position.z];
    const constrained = constrainPlacementTransform(rawPos, entry.root.rotation, this.constraints, {
      yOffset: this.activeYOffset,
      baseY: this.activeBaseY,
    });
    this.host.setPlacementTransform(this.activeId, constrained.position, constrained.yawDeg);
    this.onCommitTransform?.({
      id: this.activeId,
      position: constrained.position,
      yawDeg: constrained.yawDeg,
    });
  }

  /**
   * Validates `draft` via the configured validation hook and persists via `save` only when
   * zero `error`-severity issues are returned and the block is not read-only.
   */
  async validateAndSave(draft: TDraft): Promise<{ ok: boolean; issues: BlockValidationIssue[] }> {
    if (this.readOnly) {
      return { ok: false, issues: [{ severity: 'error', code: 'read-only', message: this.readOnlyReason }] };
    }
    const issues = this.validateFn ? await this.validateFn(draft) : [];
    const hasErrors = issues.some((i) => i.severity === 'error');
    if (hasErrors) {
      return { ok: false, issues };
    }
    if (this.saveFn) {
      await this.saveFn(draft);
    }
    return { ok: true, issues };
  }

  private handleKeyDown = (e: KeyboardEvent) => {
    if (this.readOnly || !this.activeId) return;
    const tag = (e.target as HTMLElement | null)?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
    if (e.key === 'g' || e.key === 'G') {
      e.preventDefault();
      this.applyMode('translate');
    } else if ((e.key === 'r' || e.key === 'R') && this.activeCanRotate) {
      e.preventDefault();
      this.applyMode('rotate');
    }
  };

  dispose(): void {
    window.removeEventListener('keydown', this.handleKeyDown);
    this.detach();
    this.host.scene.remove(this.gizmo.getHelper());
    this.gizmo.dispose();
  }
}
