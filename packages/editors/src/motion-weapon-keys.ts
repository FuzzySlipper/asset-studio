/**
 * The FPS Lab's weapon key editor: a strip of keys to scrub and retime, sliders for the key under the playhead, and
 * dragging the weapon itself in the first-person view. The key being edited is always the one at the playhead.
 */
import {
  aimAnglesOf,
  compileMotion,
  describeWristBend,
  EASES,
  edgeTurnDeg,
  evaluatedAimDirection,
  evaluateWeaponIkAt,
  FPS_STARTER_ANCHORS,
  isWeaponIkLayer,
  linkedWeaponKeys,
  offsetWeaponKeys,
  patchWeaponKeys,
  putWeaponKey,
  removeWeaponKey,
  retimeWeaponKey,
  sampleWeaponLayer,
  screenDragToBearing,
  WEAPON_KEY_MIN_GAP_SEC,
  weaponKeyIndexAt,
  weaponScreenPath,
  wristLevel,
  type EaseName,
  type EvaluatedWeaponIkTarget,
  type FpsCameraConfig,
  type FpsStarterArchetype,
  type MotionSpec,
  type Side,
  type WeaponIkKey,
  type WeaponIkLayer,
  type WeaponKeyOffset,
  type WeaponLeadWith,
  type WeaponPathPoint,
  type WristLevel,
} from '@asset-studio/motion';
import type { MotionSpecSession } from './motion-author-panel.js';

export interface WeaponKeysHost {
  session: () => MotionSpecSession;
  camera: () => FpsCameraConfig;
  /** What is held: the hand for a new layer, how long the weapon is, and the parts keys can move or hold. */
  weapon: () => {
    hand: Side;
    archetype: FpsStarterArchetype;
    lengthM: number;
    movingParts: Record<string, { label?: string }>;
    gripParts: string[];
  };
  /** The first-person picture inside the viewport in CSS pixels, or null when it is not showing. */
  lensRect: () => { x: number; y: number; w: number; h: number } | null;
  openLens: () => void;
  onStatus: (msg: string) => void;
  onRefreshUI: () => void;
}

type DragMode = 'move' | 'aim' | 'turn';
/** Keys of a project's own arms say which way each forearm runs, hand to elbow: [right, up, forward]. */
type ArmField = 'forearm' | 'offForearm';
type FieldId = 'right' | 'up' | 'reach' | 'yaw' | 'pitch' | 'roll' | 'edge' | 'elbowDrop' | 'offHandRollDeg' | `part:${string}` | `${ArmField}:${'out' | 'down'}`;
type KeyField = 'pos' | 'aim' | 'rollDeg' | 'edgeDir' | 'elbowDrop' | 'offHandRollDeg' | 'partPhases' | ArmField;

interface Field {
  id: FieldId;
  key: KeyField;
  label: string;
  title: string;
  value: number;
  /** Slider range, for absolute values and for offsets. */
  range: [number, number];
  step: number;
  digits: number;
  unit: string;
}

function armWayOf(key: object, field: ArmField): [number, number, number] | null {
  const way = (key as Record<string, unknown>)[field];
  return Array.isArray(way) && way.length === 3 ? (way as [number, number, number]) : null;
}

/** A forearm's way as degrees right of straight back, and degrees down. */
export function armWayAngles([x, y, z]: readonly [number, number, number]): [number, number] {
  return [(Math.atan2(x, -z) * 180) / Math.PI, (Math.asin(clamp(-y / Math.hypot(x, y, z), -1, 1)) * 180) / Math.PI];
}

export function turnedArmWay(way: readonly [number, number, number], rightDeg: number, downDeg: number): [number, number, number] {
  const [right, down] = armWayAngles(way);
  const a = ((right + rightDeg) * Math.PI) / 180;
  const b = (clamp(down + downDeg, -89, 89) * Math.PI) / 180;
  return [Math.sin(a) * Math.cos(b), -Math.sin(b), -Math.cos(a) * Math.cos(b)].map((v) => Math.round(v * 1e3) / 1e3) as [number, number, number];
}

/** An edit in progress. Each step is worked out from where it started, so rounding never adds up. */
interface Gesture {
  spec: MotionSpec;
  layerIndex: number;
  layer: WeaponIkLayer;
  keyIndex: number;
  indices: number[];
  shown: EvaluatedWeaponIkTarget | undefined;
  changed: boolean;
}

const WHEEL_STEP_M = 0.005;
const WHEEL_SETTLE_MS = 350;
const PATH_SAMPLES = 90;
const WRIST_NAME: Record<Side, string> = { R: 'Right wrist', L: 'Left wrist' };
const WRIST_COLOR: Record<WristLevel, string> = { easy: '#6ee7b7', tense: '#fbbf24', painful: '#f87171' };
const RATES = [0.1, 0.25, 0.5, 1];

/** Shared by every open editor, so a pose can be copied from one clip to another. */
let copiedKey: { key: WeaponIkKey; mode: 'set' | 'add' } | null = null;

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

export class WeaponKeysPanel {
  private readonly host: WeaponKeysHost;
  private root: HTMLElement | null = null;
  private layerIndex = -1;
  private allKeys = false;
  private dragMode: DragMode = 'move';
  private showPath = true;
  private gesture: Gesture | null = null;
  private viewDrag: { x: number; y: number; mode: DragMode } | null = null;
  private stripDrag: { key: number | null; moved: boolean } | null = null;
  private wheelTimer: ReturnType<typeof setTimeout> | null = null;
  private wasPlaying = false;
  private path: { stamp: string; points: WeaponPathPoint[]; keys: WeaponPathPoint[] } | null = null;

  constructor(host: WeaponKeysHost) {
    this.host = host;
  }

  public selectLayer(index: number): void {
    this.settle();
    this.layerIndex = index;
    this.host.onRefreshUI();
  }

  // ---- What is being edited ----------------------------------------------------------------------

  private get session(): MotionSpecSession {
    return this.host.session();
  }

  private layers(): Array<{ index: number; layer: WeaponIkLayer }> {
    return this.session.peekSpec().layers.flatMap((layer, index) => (isWeaponIkLayer(layer) ? [{ index, layer }] : []));
  }

  private current(): { index: number; layer: WeaponIkLayer } | null {
    const all = this.layers();
    const hit = all.find((l) => l.index === this.layerIndex) ?? all.find((l) => !l.layer.mute) ?? all[0] ?? null;
    this.layerIndex = hit?.index ?? -1;
    return hit;
  }

  private keyAtPlayhead(layer: WeaponIkLayer): number {
    return this.session.isPlaying() ? -1 : weaponKeyIndexAt(layer, this.session.getCurrentTime());
  }

  private shownAt(spec: MotionSpec, side: Side, t: number): EvaluatedWeaponIkTarget | undefined {
    const rig = this.session.getRig();
    return rig ? evaluateWeaponIkAt(compileMotion(spec, rig), t)[side] : undefined;
  }

  private withLayer(spec: MotionSpec, index: number, layer: WeaponIkLayer): MotionSpec {
    return { ...spec, layers: spec.layers.map((l, i) => (i === index ? layer : l)) };
  }

  // ---- Edits -------------------------------------------------------------------------------------

  /** Starts an edit of the key at the playhead, giving it `field` first when it has none of its own. */
  private begin(field: KeyField): Gesture | null {
    const cur = this.current();
    const rig = this.session.getRig();
    if (!cur || !rig) return null;
    const keyIndex = this.keyAtPlayhead(cur.layer);
    if (keyIndex < 0) return null;
    const spec = this.session.peekSpec();
    let layer = cur.layer;
    const linked = linkedWeaponKeys(layer, keyIndex, Boolean(spec.loop), spec.duration);
    const having = layer.keys.flatMap((k, i) => ((k as unknown as Record<string, unknown>)[field] !== undefined ? [i] : []));
    const indices = this.allKeys && having.length ? [...new Set([...having, ...linked])] : linked;
    const missing = field === 'forearm' || field === 'offForearm' ? [] : indices.filter((i) => layer.keys[i][field] === undefined);
    if (missing.length && field !== 'forearm' && field !== 'offForearm') {
      const own = sampleWeaponLayer(layer, layer.keys[keyIndex].t, rig, spec);
      if (own[field] !== undefined) layer = patchWeaponKeys(layer, missing, { [field]: own[field] });
    }
    this.gesture = {
      spec,
      layerIndex: cur.index,
      layer,
      keyIndex,
      indices,
      shown: this.shownAt(spec, layer.weaponIk, layer.keys[keyIndex].t),
      changed: false,
    };
    return this.gesture;
  }

  private offset(g: Gesture, by: WeaponKeyOffset): void {
    const seen = new Map<number, EvaluatedWeaponIkTarget | undefined>();
    const seed = (i: number) => {
      if (i === g.keyIndex) return g.shown;
      if (!seen.has(i)) seen.set(i, this.shownAt(g.spec, g.layer.weaponIk, g.layer.keys[i].t));
      return seen.get(i);
    };
    this.preview(g, offsetWeaponKeys(g.layer, g.indices, by, seed));
  }

  private preview(g: Gesture, layer: WeaponIkLayer): void {
    g.changed = true;
    this.session.previewSpec(this.withLayer(g.spec, g.layerIndex, layer));
  }

  /** Ends the edit in progress and makes it one undo step. */
  private settle(): void {
    if (this.wheelTimer) clearTimeout(this.wheelTimer);
    this.wheelTimer = null;
    const g = this.gesture;
    this.gesture = null;
    if (g?.changed) this.session.replaceSpec(this.session.peekSpec());
  }

  private commitLayer(index: number, layer: WeaponIkLayer): void {
    this.settle();
    this.session.replaceSpec(this.withLayer(this.session.peekSpec(), index, layer));
    this.host.onRefreshUI();
  }

  private patch(patch: Partial<Omit<WeaponIkKey, 't'>>): void {
    this.settle();
    const cur = this.current();
    if (!cur) return;
    const at = this.keyAtPlayhead(cur.layer);
    if (at < 0) return;
    const spec = this.session.peekSpec();
    const indices = this.allKeys ? cur.layer.keys.map((_, i) => i) : linkedWeaponKeys(cur.layer, at, Boolean(spec.loop), spec.duration);
    this.commitLayer(cur.index, patchWeaponKeys(cur.layer, indices, patch));
  }

  private setField(id: FieldId, value: number): void {
    const field = this.fields().find((f) => f.id === id);
    if (!field || !Number.isFinite(value)) return;
    const g = this.gesture ?? this.begin(field.key);
    if (!g) return;
    if (id === 'elbowDrop' || id === 'offHandRollDeg') {
      this.preview(g, patchWeaponKeys(g.layer, g.indices, { [id]: value }));
      return;
    }
    if (id.startsWith('part:')) {
      const part = id.slice(5);
      this.preview(g, {
        ...g.layer,
        keys: g.layer.keys.map((k, i) => (g.indices.includes(i) ? { ...k, partPhases: { ...k.partPhases, [part]: value } } : k)),
      });
      return;
    }
    const by = value - this.baseValue(g, id);
    const [arm, turn] = id.split(':') as [ArmField, string];
    if (turn) {
      this.preview(g, {
        ...g.layer,
        keys: g.layer.keys.map((k, i) => {
          const way = g.indices.includes(i) ? armWayOf(k, arm) : null;
          return way ? { ...k, [arm]: turnedArmWay(way, turn === 'out' ? by : 0, turn === 'down' ? by : 0) } : k;
        }),
      });
      return;
    }
    const offsets: Record<string, WeaponKeyOffset> = {
      right: { pos: [by, 0, 0] },
      up: { pos: [0, by, 0] },
      reach: { pos: [0, 0, by] },
      yaw: { aim: [by, 0] },
      pitch: { aim: [0, by] },
      roll: { rollDeg: by },
      edge: { edgeTurnDeg: by },
    };
    this.offset(g, offsets[id]);
  }

  /** The value an edit started from. */
  private baseValue(g: Gesture, id: FieldId): number {
    return this.fieldsOf(g.layer, g.keyIndex, g.shown).find((f) => f.id === id)?.value ?? 0;
  }

  private addKey(): void {
    this.settle();
    const cur = this.current();
    const rig = this.session.getRig();
    if (!cur || !rig) return;
    const spec = this.session.peekSpec();
    const t = clamp(this.session.getCurrentTime(), 0, spec.duration);
    if (weaponKeyIndexAt(cur.layer, t) >= 0) return;
    const { layer } = putWeaponKey(cur.layer, sampleWeaponLayer(cur.layer, t, rig, spec));
    this.goTo(t);
    this.commitLayer(cur.index, layer);
    this.host.onStatus(`Added a weapon key at ${t.toFixed(3)}s`);
  }

  private deleteKey(): void {
    this.settle();
    const cur = this.current();
    if (!cur) return;
    const at = this.keyAtPlayhead(cur.layer);
    if (at < 0) return;
    if (cur.layer.keys.length < 2) {
      this.host.onStatus('A weapon layer needs at least one key. Delete the layer in the Author tab instead.');
      return;
    }
    this.commitLayer(cur.index, removeWeaponKey(cur.layer, at));
  }

  private copyKey(): void {
    const cur = this.current();
    const rig = this.session.getRig();
    if (!cur || !rig) return;
    const at = this.keyAtPlayhead(cur.layer);
    const key = at >= 0 ? cur.layer.keys[at] : sampleWeaponLayer(cur.layer, this.session.getCurrentTime(), rig, this.session.peekSpec());
    copiedKey = { key: structuredClone(key), mode: cur.layer.mode ?? 'set' };
    this.host.onStatus('Copied the weapon key. Paste it at another time, or in another clip.');
    this.host.onRefreshUI();
  }

  private pasteKey(): void {
    this.settle();
    const cur = this.current();
    if (!cur || !copiedKey) return;
    if (copiedKey.mode !== (cur.layer.mode ?? 'set')) {
      this.host.onStatus('That key is from the other kind of layer: offsets and absolute poses do not mix.');
      return;
    }
    const t = clamp(this.session.getCurrentTime(), 0, this.session.peekSpec().duration);
    this.goTo(t);
    this.commitLayer(cur.index, putWeaponKey(cur.layer, { ...copiedKey.key, t: Math.round(t * 1000) / 1000 }).layer);
  }

  private addLayer(): void {
    this.settle();
    const spec = this.session.peekSpec();
    const { hand, archetype } = this.host.weapon();
    const anchored = typeof spec.anchor === 'object' && Boolean(spec.anchor.weaponIk?.[hand]);
    const under = anchored || this.layers().some((l) => l.layer.weaponIk === hand);
    const t = Math.round(clamp(this.session.getCurrentTime(), 0, spec.duration) * 1000) / 1000;
    let layer: WeaponIkLayer;
    if (under) {
      layer = { weaponIk: hand, mode: 'add', label: 'Adjust', keys: [{ t, pos: [0, 0, 0], aim: [0, 0], rollDeg: 0 }] };
    } else {
      const ready = structuredClone(FPS_STARTER_ANCHORS[archetype].pose.weaponIk?.R ?? { pos: [32, -30, 0.36] as [number, number, number] });
      if (hand === 'L') {
        if (ready.pos) ready.pos[0] *= -1;
        if (Array.isArray(ready.aim)) ready.aim[0] *= -1;
        if (ready.edgeDir) ready.edgeDir[0] *= -1;
        if (ready.rollDeg) ready.rollDeg *= -1;
      }
      layer = { weaponIk: hand, mode: 'set', label: 'Weapon', keys: [{ t, ...ready }] };
    }
    this.layerIndex = spec.layers.length;
    this.goTo(t);
    this.session.replaceSpec({ ...spec, layers: [...spec.layers, layer] });
    this.host.onRefreshUI();
  }

  /** Moves the playhead from outside the panel. */
  public seek(t: number): void {
    this.settle();
    this.goTo(t);
    this.renderDetail();
  }

  private goTo(t: number): void {
    this.session.seek(t);
  }

  public stepKey(way: -1 | 1): void {
    this.settle();
    const cur = this.current();
    if (!cur) return;
    const now = this.session.getCurrentTime();
    const gap = WEAPON_KEY_MIN_GAP_SEC / 2;
    const next = way > 0 ? cur.layer.keys.find((k) => k.t > now + gap) : [...cur.layer.keys].reverse().find((k) => k.t < now - gap);
    if (next) this.goTo(next.t);
    this.host.onRefreshUI();
  }

  public step(way: 'undo' | 'redo'): void {
    this.settle();
    if (way === 'undo' ? this.session.undo() : this.session.redo()) this.host.onRefreshUI();
  }

  /** Keyboard shortcuts of the lab. True when the key was used. */
  public handleKey(ev: KeyboardEvent): boolean {
    if (ev.ctrlKey || ev.metaKey || ev.altKey || !this.current()) return false;
    if (ev.key === ',') this.stepKey(-1);
    else if (ev.key === '.') this.stepKey(1);
    else if (ev.key === 'k' || ev.key === 'K') this.addKey();
    else return false;
    return true;
  }

  // ---- Fields ------------------------------------------------------------------------------------

  private fields(): Field[] {
    const cur = this.current();
    if (!cur) return [];
    const at = this.keyAtPlayhead(cur.layer);
    if (at < 0) return [];
    return this.fieldsOf(cur.layer, at, this.shownAt(this.session.peekSpec(), cur.layer.weaponIk, cur.layer.keys[at].t));
  }

  private fieldsOf(layer: WeaponIkLayer, at: number, shown: EvaluatedWeaponIkTarget | undefined): Field[] {
    const rig = this.session.getRig();
    if (!rig) return [];
    const key = layer.keys[at];
    const add = layer.mode === 'add';
    // What the key says, then what its layer works out for that moment, then what is underneath.
    const own = { ...sampleWeaponLayer(layer, key.t, rig, this.session.peekSpec()), ...key };
    const pos = own.pos ?? (add || !shown ? [0, 0, 0] : shown.pos);
    const showsAim = shown ? aimAnglesOf(evaluatedAimDirection(shown)) : [0, 0];
    const aim: readonly number[] = Array.isArray(own.aim) ? own.aim : add ? [0, 0] : showsAim;
    const roll = own.rollDeg ?? (Array.isArray(own.aim) ? own.aim[2] : undefined) ?? (add ? 0 : (shown?.rollDeg ?? 0));
    const edge = own.edgeDir ?? shown?.edgeDir;
    const edgeLed = Boolean(edge) || shown?.leadWith === 'cuttingEdge' || shown?.leadWith === 'backEdge';
    const out: Field[] = [
      { id: 'right', key: 'pos', label: 'Right', title: 'Where the hold sits, in degrees right of the view centre', value: pos[0], range: add ? [-30, 30] : [-70, 70], step: 0.25, digits: 2, unit: '°' },
      { id: 'up', key: 'pos', label: 'Up', title: 'Degrees above the view centre', value: pos[1], range: add ? [-30, 30] : [-60, 60], step: 0.25, digits: 2, unit: '°' },
      { id: 'reach', key: 'pos', label: 'Reach', title: 'Distance from the eye', value: pos[2], range: add ? [-0.25, 0.25] : [0.1, 0.9], step: 0.005, digits: 3, unit: 'm' },
    ];
    if (own.aim !== 'crosshair') {
      out.push(
        { id: 'yaw', key: 'aim', label: 'Aim right', title: 'Where the barrel or blade points, in degrees right of straight ahead', value: aim[0], range: add ? [-60, 60] : [-180, 180], step: 0.5, digits: 2, unit: '°' },
        { id: 'pitch', key: 'aim', label: 'Aim up', title: 'Degrees above straight ahead', value: aim[1], range: add ? [-60, 60] : [-90, 90], step: 0.5, digits: 2, unit: '°' },
      );
    }
    if (edgeLed && shown) {
      out.push({ id: 'edge', key: 'edgeDir', label: 'Edge turn', title: 'Which way the cutting edge faces about the blade: 0 is up, + turns it to the left. Edits edgeDir.', value: edgeTurnDeg(edge ?? [0, 0, 1], evaluatedAimDirection(shown)), range: [-180, 180], step: 1, digits: 1, unit: '°' });
    }
    if (this.session.ownArms) {
      for (const [arm, side] of [['forearm', ''], ['offForearm', layer.weaponIk === 'R' ? 'L ' : 'R ']] as const) {
        const way = armWayOf(own, arm);
        if (!way) continue;
        const [turnedOut, turnedDown] = armWayAngles(way);
        const name = (s: string) => (side ? side + s.toLowerCase() : s);
        out.push(
          { id: `${arm}:out`, key: arm, label: name('Elbow right'), title: `Which way the forearm runs from the hand: degrees right of straight back. It decides how much sleeve shows. Edits ${arm}.`, value: turnedOut, range: [-120, 120], step: 1, digits: 1, unit: '°' },
          { id: `${arm}:down`, key: arm, label: name('Elbow down'), title: `How far the forearm runs down from the hand. It gives way where the wrist cannot bend that far. Edits ${arm}.`, value: turnedDown, range: [-30, 89], step: 1, digits: 1, unit: '°' },
        );
      }
      return out;
    }
    if (!edgeLed || roll) {
      out.push({ id: 'roll', key: 'rollDeg', label: 'Roll', title: 'Turns the weapon about its aim: + tips its top to the left', value: roll, range: add ? [-90, 90] : [-180, 180], step: 0.5, digits: 2, unit: '°' });
    }
    out.push({ id: 'elbowDrop', key: 'elbowDrop', label: 'Elbow', title: 'How far the elbow drops: -1 out and up, 1 down and in', value: own.elbowDrop ?? shown?.elbowDrop ?? 0.35, range: [-1, 1], step: 0.05, digits: 2, unit: '' });
    if (own.lockOffHand ?? shown?.lockOffHand) {
      out.push({ id: 'offHandRollDeg', key: 'offHandRollDeg', label: 'Support roll', title: 'Turns the support hand about the weapon', value: own.offHandRollDeg ?? shown?.offHandRollDeg ?? 0, range: [-90, 90], step: 1, digits: 1, unit: '°' });
    }
    const parts = new Set([...Object.keys(this.host.weapon().movingParts), ...layer.keys.flatMap((k) => Object.keys(k.partPhases ?? {}))]);
    for (const p of parts) {
      out.push({ id: `part:${p}`, key: 'partPhases', label: this.host.weapon().movingParts[p]?.label ?? p, title: `Moving part "${p}": 0 at rest, 1 all the way`, value: own.partPhases?.[p] ?? shown?.partPhases?.[p] ?? 0, range: [0, 1], step: 0.01, digits: 2, unit: '' });
    }
    return out;
  }

  // ---- Panel -------------------------------------------------------------------------------------

  public render(root: HTMLElement): void {
    this.root = root;
    const s = this.session;
    if (!s.getRig()) {
      root.innerHTML = `<div class="as-ed-meta">Load a Parahuman, or pick a clip that has a spec, to edit weapon keys.</div>`;
      return;
    }
    const layers = this.layers();
    const cur = this.current();
    const btn = (act: string, label: string, title: string, on = false, off = false) =>
      `<button type="button" class="as-ed-btn ${on ? 'active' : ''}" data-wk="${act}" title="${esc(title)}" ${off ? 'disabled' : ''} style="font-size:11px;padding:3px 7px;">${label}</button>`;
    root.innerHTML = `
      <div class="as-ed-row" style="gap:4px;flex-wrap:wrap;">
        ${btn('play', s.isPlaying() ? 'Pause' : 'Play', 'Play the clip')}
        ${btn('repeat', 'Repeat', 'Play over and over while you tune. Not saved in the clip.', s.repeat)}
        <select class="as-ed-select" data-wk="rate" title="Preview speed" style="width:64px;">
          ${RATES.map((r) => `<option value="${r}" ${s.playbackRate === r ? 'selected' : ''}>${r}x</option>`).join('')}
        </select>
        <span style="flex:1;"></span>
        ${btn('undo', '↶', 'Undo (Ctrl+Z)', false, !s.canUndo)}
        ${btn('redo', '↷', 'Redo (Ctrl+Shift+Z)', false, !s.canRedo)}
        ${btn('save', 'Save', s.ownArms ? "Write the clip's spec and bake it with the project's own tool" : 'Bake and save the clip and its spec to the project')}
      </div>
      <div class="as-ed-row" style="gap:4px;margin-top:5px;">
        ${
          layers.length
            ? `<select class="as-ed-select" data-wk="layer" title="Weapon layer" style="flex:1;min-width:0;">
                ${layers.map(({ index, layer: l }) => `<option value="${index}" ${index === cur?.index ? 'selected' : ''}>${esc(l.label ?? 'Weapon')} · ${l.weaponIk}${l.mode === 'add' ? ' · offset' : ''}${l.mute ? ' · muted' : ''}</option>`).join('')}
              </select>`
            : `<span class="as-ed-meta" style="flex:1;">This clip has no weapon keys yet.</span>`
        }
        ${
          cur && !s.ownArms
            ? `<select class="as-ed-select" data-wk="curve" title="Eased: every step between two keys has its own ease. Flow: one smooth path through all keys." style="width:74px;">
                <option value="eased" ${cur.layer.curve !== 'flow' ? 'selected' : ''}>Eased</option>
                <option value="flow" ${cur.layer.curve === 'flow' ? 'selected' : ''}>Flow</option>
              </select>`
            : ''
        }
        ${s.ownArms ? '' : btn('add-layer', '+ Layer', 'Add a weapon layer: offsets on top of the pose when there is one, or a ready pose to start from')}
      </div>
      ${cur ? `<div data-wk-strip style="margin-top:7px;">${this.stripHtml(cur.layer)}</div>${s.wrists ? this.wristsHtml() : ''}<div data-wk-detail style="margin-top:6px;"></div>` : ''}
    `;
    this.bindFrame(root);
    if (cur) {
      this.bindStrip(root.querySelector<HTMLElement>('[data-wk-strip]')!);
      this.renderDetail();
    }
  }

  private pct(t: number): number {
    return clamp((t / Math.max(1e-3, this.session.peekSpec().duration)) * 100, 0, 100);
  }

  private stripHtml(layer: WeaponIkLayer): string {
    const spec = this.session.peekSpec();
    const marks = Object.entries(spec.marks ?? {}).filter((m): m is [string, number] => typeof m[1] === 'number');
    return `
      <div data-wk-track style="position:relative;height:34px;margin:0 7px;cursor:pointer;touch-action:none;user-select:none;">
        <div style="position:absolute;left:-7px;right:-7px;top:12px;height:16px;border-radius:4px;background:rgba(255,255,255,0.07);"></div>
        ${marks.map(([n, t]) => `<div title="${esc(n)} ${t.toFixed(3)}s" style="position:absolute;left:${this.pct(t)}%;top:0;height:28px;border-left:1px dashed rgba(251,191,36,0.6);pointer-events:none;"><span style="position:absolute;top:-2px;${this.pct(t) > 80 ? 'right' : 'left'}:3px;font-size:9px;line-height:1;color:#fbbf24;">${esc(n)}</span></div>`).join('')}
        ${(spec.events ?? []).map((e) => `<div title="${esc(e.name)}" style="position:absolute;left:${this.pct(e.time)}%;top:24px;width:2px;height:4px;background:#93c5fd;pointer-events:none;"></div>`).join('')}
        ${layer.keys.map((_, i) => `<div data-wk-key="${i}" style="position:absolute;top:15px;width:10px;height:10px;margin-left:-5px;transform:rotate(45deg);border:1px solid #0b1120;border-radius:2px;cursor:ew-resize;"></div>`).join('')}
        <div data-wk-playhead style="position:absolute;top:8px;height:24px;margin-left:-1px;width:2px;background:#f8fafc;pointer-events:none;"></div>
      </div>`;
  }

  /** One line for each hand: how its wrist is now, and where in the clip it is strained. */
  private wristsHtml(): string {
    const spells = this.session.wrists!.spells();
    const lane = (side: Side) =>
      spells[side]
        .map((w) => {
          const says = `${WRIST_NAME[side]} ${w.held ? 'stays' : 'passes through'} ${describeWristBend(w.worst.bend)}, ${w.from.toFixed(2)}-${w.to.toFixed(2)}s${w.held ? '' : ': fine, it is only for a moment'}${w.seen ? '' : ' (outside the picture)'}`;
          return `<div title="${esc(says)}" style="position:absolute;left:${this.pct(w.from)}%;width:max(2px,${this.pct(w.to) - this.pct(w.from)}%);top:0;bottom:0;border-radius:2px;background:${WRIST_COLOR[w.level]};opacity:${w.held ? (w.seen ? 1 : 0.6) : 0.3};"></div>`;
        })
        .join('');
    const held = (['R', 'L'] as const).some((side) => spells[side].some((w) => w.held));
    const button = (act: string, label: string, title: string) =>
      `<button type="button" class="as-ed-btn" data-wk="${act}" title="${esc(title)}" style="font-size:11px;padding:2px 6px;">${label}</button>`;
    return `
      <div data-wk-wrists style="margin-top:3px;font-size:11px;">
        ${(['R', 'L'] as const)
          .map(
            (side) => `
        <div data-wk-wrist-lane="${side}" title="Where the ${WRIST_NAME[side].toLowerCase()} is strained. Yellow is tense, red is painful. Faint stretches are short enough to pass through." style="position:relative;height:4px;margin:2px 7px;border-radius:2px;background:rgba(255,255,255,0.07);">${lane(side)}</div>`,
          )
          .join('')}
        ${(['R', 'L'] as const).map((side) => `<div data-wk-wrist="${side}" style="margin-top:2px;"></div>`).join('')}
        ${
          held
            ? `<div class="as-ed-row" style="gap:4px;margin-top:3px;">
                 <span class="as-ed-meta" style="flex:1;">A wrist stays strained. Turn the elbows:</span>
                 <span data-wk-ease-key>${button('ease-key', 'This key', "Turn this key's forearms until its wrists are easy, as far as an elbow goes")}</span>
                 ${button('ease-clip', 'Whole clip', 'Turn the forearms of every key until no wrist stays strained, as far as elbows go')}
               </div>`
            : ''
        }
      </div>`;
  }

  private syncWrists(): void {
    const guide = this.session.wrists;
    if (!guide || !this.root?.querySelector('[data-wk-wrists]')) return;
    for (const { side, bend, strain, seen } of guide.now()) {
      const el = this.root.querySelector<HTMLElement>(`[data-wk-wrist="${side}"]`);
      if (!el) continue;
      const level = wristLevel(strain);
      const help = level === 'easy' || this.session.isPlaying() ? '' : guide.ease(side).says;
      el.style.color = WRIST_COLOR[level];
      el.textContent = `${WRIST_NAME[side]}: ${describeWristBend(bend)}${level === 'easy' ? '' : `, ${level}`}${seen ? '' : ' (outside the picture)'}${help.startsWith('no elbow') ? `. ${help[0].toUpperCase()}${help.slice(1)}.` : ''}`;
    }
    const cur = this.current();
    const one = this.root.querySelector<HTMLElement>('[data-wk-ease-key]');
    if (one) one.style.display = cur && this.keyAtPlayhead(cur.layer) >= 0 ? '' : 'none';
  }

  private easeWrists(wholeClip: boolean): void {
    this.settle();
    const s = this.session;
    const cur = this.current();
    const at = cur ? this.keyAtPlayhead(cur.layer) : -1;
    if (!s.wrists || (!wholeClip && at < 0)) return;
    let spec = s.wrists.eased(wholeClip ? undefined : at);
    if (!wholeClip && cur && spec !== s.peekSpec()) {
      const layer = spec.layers[cur.index] as WeaponIkLayer;
      const { forearm, offForearm } = layer.keys[at] as unknown as Partial<Record<ArmField, [number, number, number]>>;
      const linked = linkedWeaponKeys(layer, at, Boolean(spec.loop), spec.duration);
      spec = this.withLayer(spec, cur.index, patchWeaponKeys(layer, linked, { ...(forearm ? { forearm } : {}), ...(offForearm ? { offForearm } : {}) } as Partial<WeaponIkKey>));
    }
    if (spec !== s.peekSpec()) s.replaceSpec(spec);
    this.refresh();
  }

  /** Moves the keys and playhead without rebuilding them, so it can run during a drag and on every frame. */
  private syncStrip(): void {
    const track = this.root?.querySelector<HTMLElement>('[data-wk-track]');
    const cur = track ? this.current() : null;
    if (!track || !cur) return;
    const at = this.keyAtPlayhead(cur.layer);
    track.querySelectorAll<HTMLElement>('[data-wk-key]').forEach((el) => {
      const i = Number(el.dataset.wkKey);
      const key = cur.layer.keys[i];
      if (!key) return;
      el.style.left = `${this.pct(key.t)}%`;
      el.style.background = i === at ? '#fbbf24' : '#94a3b8';
      el.title = `Key ${i + 1} at ${key.t.toFixed(3)}s. Drag to move it in time.`;
    });
    const head = track.querySelector<HTMLElement>('[data-wk-playhead]');
    if (head) head.style.left = `${this.pct(this.session.getCurrentTime())}%`;
    const time = this.root?.querySelector('[data-wk-now]');
    if (time) time.textContent = `${this.session.getCurrentTime().toFixed(3)}s`;
    this.syncWrists();
  }

  /** Called on every frame: follows playback, and shows the key again when it stops. */
  public tick(): void {
    if (!this.root?.isConnected) return;
    const playing = this.session.isPlaying();
    if (playing !== this.wasPlaying) {
      this.wasPlaying = playing;
      const play = this.root.querySelector('[data-wk="play"]');
      if (play) play.textContent = playing ? 'Pause' : 'Play';
      this.renderDetail();
    }
    if (playing) this.syncStrip();
  }

  private renderDetail(): void {
    const el = this.root?.querySelector<HTMLElement>('[data-wk-detail]');
    const cur = this.current();
    if (!el || !cur) return;
    this.syncStrip();
    const s = this.session;
    const at = this.keyAtPlayhead(cur.layer);
    const key = cur.layer.keys[at];
    const small = 'font-size:11px;padding:3px 6px;';
    const act = (id: string, label: string, title: string, on = false, off = false) =>
      `<button type="button" class="as-ed-btn ${on ? 'active' : ''}" data-wk="${id}" title="${esc(title)}" ${off ? 'disabled' : ''} style="${small}">${label}</button>`;
    const nav = `
      <div class="as-ed-row" style="gap:4px;flex-wrap:wrap;">
        ${act('prev', '◀', 'Previous key (,)')}
        ${act('next', '▶', 'Next key (.)')}
        <span style="font-size:11px;font-weight:600;">${key ? `Key ${at + 1}/${cur.layer.keys.length}` : s.isPlaying() ? 'Playing' : 'Between keys'}</span>
        ${
          key
            ? `<input type="number" class="as-ed-input" data-wk="time" value="${key.t.toFixed(3)}" min="0" step="0.01" title="Time of this key in seconds" style="width:54px;padding:2px 3px;font-size:11px;" />`
            : `<span data-wk-now class="as-ed-meta" style="font-variant-numeric:tabular-nums;">${s.getCurrentTime().toFixed(3)}s</span>`
        }
        <span style="flex:1;"></span>
        ${key ? act('delete', 'Delete', 'Delete this key', false, cur.layer.keys.length < 2) : act('add', '+ Key', 'Add a key here (K). The pose at this moment stays as it is.')}
      </div>
      <div class="as-ed-row" style="gap:4px;margin-top:5px;">
        ${act('copy', 'Copy', 'Copy this pose')}
        ${act('paste', 'Paste', 'Paste the copied pose at the playhead', false, !copiedKey)}
        <span style="flex:1;"></span>
        ${act('path', 'Path', 'Draw the path of the hold and the far end of the weapon in the first-person view', this.showPath)}
        ${key ? act('all', 'All keys', 'Shift every key of the layer by the same amount instead of only this one', this.allKeys) : ''}
      </div>`;
    if (!key) {
      el.innerHTML = nav;
      this.bindDetail(el);
      return;
    }

    const add = cur.layer.mode === 'add';
    const flow = cur.layer.curve === 'flow';
    const spec = s.peekSpec();
    const linked = !this.allKeys && linkedWeaponKeys(cur.layer, at, Boolean(spec.loop), spec.duration).length > 1;
    const rows = this.fields().map((f) => {
      const has = (key as unknown as Record<string, unknown>)[f.key] !== undefined && (!f.id.startsWith('part:') || key.partPhases?.[f.id.slice(5)] !== undefined);
      const lo = Math.min(f.range[0], f.value);
      const hi = Math.max(f.range[1], f.value);
      return `
        <div title="${esc(f.title)}" style="display:grid;grid-template-columns:76px minmax(0,1fr) 66px 18px;gap:5px;align-items:center;margin-top:3px;font-size:11px;opacity:${has ? 1 : 0.6};">
          <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${esc(f.label)}${f.unit ? ` <span style="opacity:0.6;">${f.unit}</span>` : ''}</span>
          <input type="range" data-wk-field="${esc(f.id)}" min="${lo}" max="${hi}" step="any" value="${f.value}" style="width:100%;margin:0;" />
          <input type="number" class="as-ed-input" data-wk-number="${esc(f.id)}" step="${f.step}" value="${f.value.toFixed(f.digits)}" style="width:100%;padding:2px 4px;font-size:11px;" />
          ${has && !s.ownArms ? `<button type="button" class="as-ed-btn" data-wk-clear="${esc(f.id)}" title="Take ${esc(f.key)} off this key, so the keys around it or the pose underneath decide" style="font-size:10px;padding:1px 4px;">×</button>` : '<span></span>'}
        </div>`;
    });
    const note = s.keyNote?.(key);
    const option = (v: string, label: string, on: boolean) => `<option value="${esc(v)}" ${on ? 'selected' : ''}>${esc(label)}</option>`;
    const pick = (id: string, label: string, title: string, options: string) =>
      `<label title="${esc(title)}" style="font-size:10px;color:#b8c0cc;min-width:0;">${label}<select class="as-ed-select" data-wk="${id}" style="width:100%;font-size:11px;">${options}</select></label>`;
    const customEase = key.ease !== undefined && typeof key.ease !== 'string';
    const { gripParts } = this.host.weapon();
    const parts = [...new Set([...gripParts, ...(key.offHandPart ? [key.offHandPart] : [])])];
    const lead: WeaponLeadWith[] = ['muzzle', 'tip', 'cuttingEdge', 'backEdge'];
    const leadName: Record<WeaponLeadWith, string> = { muzzle: 'Muzzle', tip: 'Tip', cuttingEdge: 'Cutting edge', backEdge: 'Back edge' };

    el.innerHTML = `
      ${nav}
      <div class="as-ed-row" style="gap:4px;margin-top:5px;flex-wrap:wrap;">
        <span class="as-ed-meta" title="What dragging in the first-person view does">Drag in view</span>
        ${act('drag-move', 'Move', 'Drag moves the weapon. The wheel changes its reach.', this.dragMode === 'move')}
        ${act('drag-aim', 'Aim', 'Drag swings the barrel or blade. Hold Shift for this at any time.', this.dragMode === 'aim')}
        ${act('drag-turn', 'Turn', 'Drag sideways to roll the weapon or turn its edge. Hold Alt for this at any time.', this.dragMode === 'turn')}
      </div>
      ${this.host.lensRect() ? '' : `<div class="as-ed-row" style="gap:6px;margin-top:4px;"><span class="as-ed-meta" style="flex:1;">The first-person view is off.</span>${act('lens', 'Show it', 'Open the first-person view')}</div>`}
      ${add ? '<div class="as-ed-meta" style="margin-top:4px;">Offset layer: values add to the pose underneath.</div>' : ''}
      ${linked ? '<div class="as-ed-meta" style="margin-top:4px;">First and last key change together, so the loop stays seamless.</div>' : ''}
      ${note ? `<div class="as-ed-meta" style="margin-top:4px;">${esc(note)}</div>` : ''}
      <div data-wk-solve style="font-size:11px;margin-top:4px;"></div>
      ${rows.join('')}
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:5px;margin-top:6px;">
        ${add || s.ownArms ? '' : pick('aim-mode', 'Aim at', 'Crosshair points the weapon at the centre of the view: for aimed-down-sights poses only', option('angles', 'Set angles', key.aim !== 'crosshair') + option('crosshair', 'Crosshair', key.aim === 'crosshair'))}
        ${
          flow
            ? `<label title="How fast the weapon goes through this key: 0 stops on it, 1 is natural, 1.5 to 3 whips through" style="font-size:10px;color:#b8c0cc;">Speed through<input type="number" class="as-ed-input" data-wk="speed" min="0" step="0.1" value="${key.speed ?? 1}" style="width:100%;padding:2px 4px;font-size:11px;" /></label>
               <label title="Seconds to freeze on this key before going on" style="font-size:10px;color:#b8c0cc;">Hit pause (s)<input type="number" class="as-ed-input" data-wk="hitPause" min="0" step="0.01" value="${key.hitPause ?? 0}" style="width:100%;padding:2px 4px;font-size:11px;" /></label>`
            : pick('ease', 'Ease to next key', 'How the weapon travels from this key to the next', option('', `Layer (${typeof cur.layer.ease === 'string' ? cur.layer.ease : cur.layer.ease ? 'custom' : 'inOut'})`, key.ease === undefined) + (customEase ? option('custom', `Custom ${JSON.stringify(key.ease)}`, true) : '') + EASES.map((e) => option(e, e, key.ease === e)).join(''))
        }
        ${s.ownArms ? '' : pick('lead', 'Leads with', 'The part of the weapon that faces the way it travels. The edges use "Edge turn".', option('', 'As before', key.leadWith === undefined) + lead.map((l) => option(l, leadName[l], key.leadWith === l)).join(''))}
        ${s.ownArms ? '' : pick('lock', 'Support hand', 'From this key on', option('', 'As before', key.lockOffHand === undefined) + option('on', 'Holds the weapon', key.lockOffHand === true) + option('off', 'Free', key.lockOffHand === false))}
        ${parts.length && !s.ownArms ? pick('off-part', 'Support hand holds', 'From this key on', option('', 'As before', !key.offHandPart) + parts.map((p) => option(p, p, key.offHandPart === p)).join('')) : ''}
      </div>`;
    this.syncSolve();
    this.bindDetail(el);
  }

  /** Says when the arm cannot do what the key asks. */
  private syncSolve(): void {
    const el = this.root?.querySelector<HTMLElement>('[data-wk-solve]');
    const side = this.current()?.layer.weaponIk;
    if (!el || !side) return;
    const got = this.session.getWeaponSolve(side);
    if (!got) {
      el.textContent = '';
      return;
    }
    const misses: string[] = [];
    if (got.posErrorMm > 10 || got.rotErrorDeg > 3) misses.push(`the arm stops ${got.posErrorMm.toFixed(0)} mm and ${got.rotErrorDeg.toFixed(0)}° short`);
    if ((got.offHandPosErrorMm ?? 0) > 10) misses.push(`the support hand is ${got.offHandPosErrorMm!.toFixed(0)} mm off`);
    if ((got.forearmGaveDeg ?? 0) > 5) {
      el.style.color = '#fbbf24';
      el.textContent = `The forearm turns ${got.forearmGaveDeg!.toFixed(0)}° from where the key asks, to keep the wrist in range.`;
      return;
    }
    el.style.color = misses.length ? '#fbbf24' : '#6ee7b7';
    el.textContent = misses.length ? `Out of reach: ${misses.join(', ')}.` : 'The arms reach this pose.';
  }

  /** Refreshes the numbers during an edit, leaving the control being used alone. */
  private syncFields(except?: string): void {
    for (const f of this.fields()) {
      if (f.id === except) continue;
      const slider = this.root?.querySelector<HTMLInputElement>(`[data-wk-field="${CSS.escape(f.id)}"]`);
      if (slider) slider.value = String(f.value);
      const num = this.root?.querySelector<HTMLInputElement>(`[data-wk-number="${CSS.escape(f.id)}"]`);
      if (num && num !== document.activeElement) num.value = f.value.toFixed(f.digits);
    }
    this.syncSolve();
    this.syncWrists();
  }

  /** Rebuilds the lab panel after an edit and puts the focus back, so arrow keys can go on nudging a number. */
  private refresh(): void {
    const active = document.activeElement;
    const focus = active instanceof HTMLElement && this.root?.contains(active) ? { ...active.dataset } : null;
    this.host.onRefreshUI();
    const attr = focus?.wkNumber !== undefined ? 'wk-number' : focus?.wkField !== undefined ? 'wk-field' : focus?.wk !== undefined ? 'wk' : null;
    const value = focus?.wkNumber ?? focus?.wkField ?? focus?.wk;
    if (attr && value !== undefined) this.root?.querySelector<HTMLElement>(`[data-${attr}="${CSS.escape(value)}"]`)?.focus({ preventScroll: true });
  }

  private bindFrame(root: HTMLElement): void {
    const s = this.session;
    const on = <T extends HTMLElement>(act: string, type: string, fn: (el: T) => void) => {
      const el = root.querySelector<T>(`[data-wk="${act}"]`);
      el?.addEventListener(type, () => fn(el));
    };
    on('play', 'click', () => {
      this.settle();
      s.setPlaying(!s.isPlaying());
    });
    on('repeat', 'click', (el) => {
      s.repeat = !s.repeat;
      el.classList.toggle('active', s.repeat);
    });
    on<HTMLSelectElement>('rate', 'change', (el) => {
      s.playbackRate = Number(el.value) || 1;
    });
    on('undo', 'click', () => this.step('undo'));
    on('redo', 'click', () => this.step('redo'));
    on('save', 'click', () => {
      this.settle();
      void s.save();
    });
    on<HTMLSelectElement>('layer', 'change', (el) => this.selectLayer(Number(el.value)));
    on<HTMLSelectElement>('curve', 'change', (el) => {
      const cur = this.current();
      if (cur) this.commitLayer(cur.index, { ...cur.layer, curve: el.value === 'flow' ? 'flow' : 'eased' });
    });
    on('add-layer', 'click', () => this.addLayer());
    on('ease-key', 'click', () => this.easeWrists(false));
    on('ease-clip', 'click', () => this.easeWrists(true));
  }

  private bindDetail(el: HTMLElement): void {
    const on = <T extends HTMLElement>(act: string, type: string, fn: (e: T) => void) => {
      const target = el.querySelector<T>(`[data-wk="${act}"]`);
      target?.addEventListener(type, () => fn(target));
    };
    on('prev', 'click', () => this.stepKey(-1));
    on('next', 'click', () => this.stepKey(1));
    on('add', 'click', () => this.addKey());
    on('copy', 'click', () => this.copyKey());
    on('paste', 'click', () => this.pasteKey());
    on('delete', 'click', () => this.deleteKey());
    on('lens', 'click', () => this.host.openLens());
    for (const mode of ['move', 'aim', 'turn'] as const) {
      on(`drag-${mode}`, 'click', () => {
        this.dragMode = mode;
        this.renderDetail();
      });
    }
    on('path', 'click', () => {
      this.showPath = !this.showPath;
      this.renderDetail();
    });
    on('all', 'click', () => {
      this.allKeys = !this.allKeys;
      this.renderDetail();
    });
    on<HTMLInputElement>('time', 'change', (e) => {
      this.settle();
      const cur = this.current();
      const at = cur ? this.keyAtPlayhead(cur.layer) : -1;
      if (!cur || at < 0) return;
      const layer = retimeWeaponKey(cur.layer, at, Number(e.value), this.session.peekSpec().duration);
      this.session.replaceSpec(this.withLayer(this.session.peekSpec(), cur.index, layer));
      this.goTo(layer.keys[at].t);
      this.refresh();
    });
    on<HTMLSelectElement>('aim-mode', 'change', (e) => {
      const cur = this.current();
      const at = cur ? this.keyAtPlayhead(cur.layer) : -1;
      if (!cur || at < 0) return;
      const shown = this.shownAt(this.session.peekSpec(), cur.layer.weaponIk, cur.layer.keys[at].t);
      // Leaving the crosshair keeps the direction it had worked out.
      this.patch({ aim: e.value === 'crosshair' ? 'crosshair' : shown ? aimAnglesOf(evaluatedAimDirection(shown)) : [0, 0] });
    });
    on<HTMLSelectElement>('ease', 'change', (e) => {
      if (e.value !== 'custom') this.patch({ ease: (e.value || undefined) as EaseName | undefined });
    });
    on<HTMLInputElement>('speed', 'change', (e) => {
      const v = Math.max(0, Number(e.value) || 0);
      this.patch({ speed: v === 1 ? undefined : v });
    });
    on<HTMLInputElement>('hitPause', 'change', (e) => this.patch({ hitPause: Math.max(0, Number(e.value) || 0) || undefined }));
    on<HTMLSelectElement>('lead', 'change', (e) => this.patch({ leadWith: (e.value || undefined) as WeaponLeadWith | undefined }));
    on<HTMLSelectElement>('lock', 'change', (e) => this.patch({ lockOffHand: e.value === '' ? undefined : e.value === 'on' }));
    on<HTMLSelectElement>('off-part', 'change', (e) => this.patch({ offHandPart: e.value || undefined }));

    el.querySelectorAll<HTMLInputElement>('[data-wk-field], [data-wk-number]').forEach((input) => {
      const id = (input.dataset.wkField ?? input.dataset.wkNumber) as FieldId;
      const slider = input.dataset.wkField !== undefined;
      input.addEventListener('input', () => {
        if (input.value === '') return;
        this.setField(id, Number(input.value));
        this.syncFields(slider ? undefined : id);
      });
      input.addEventListener('change', () => {
        this.settle();
        this.refresh();
      });
    });
    el.querySelectorAll<HTMLButtonElement>('[data-wk-clear]').forEach((b) => {
      b.addEventListener('click', () => {
        const id = b.dataset.wkClear as FieldId;
        const field = this.fields().find((f) => f.id === id);
        const cur = this.current();
        if (!field || !cur) return;
        if (!id.startsWith('part:')) {
          this.patch({ [field.key]: undefined });
          return;
        }
        const at = this.keyAtPlayhead(cur.layer);
        const phases = { ...cur.layer.keys[at]?.partPhases };
        delete phases[id.slice(5)];
        this.patch({ partPhases: Object.keys(phases).length ? phases : undefined });
      });
    });
  }

  private bindStrip(strip: HTMLElement): void {
    const track = strip.querySelector<HTMLElement>('[data-wk-track]')!;
    const timeAt = (ev: PointerEvent) => {
      const r = track.getBoundingClientRect();
      return clamp((ev.clientX - r.left) / Math.max(1, r.width), 0, 1) * this.session.peekSpec().duration;
    };
    /** Times a key or a scrub snaps to, unless Alt is held. */
    const snap = (t: number, ev: PointerEvent, to: number[]) => {
      if (ev.altKey) return t;
      const near = (6 / Math.max(1, track.clientWidth)) * this.session.peekSpec().duration;
      const hit = to.filter((x) => Math.abs(x - t) <= near).sort((a, b) => Math.abs(a - t) - Math.abs(b - t))[0];
      return hit ?? Math.round(t * 1000) / 1000;
    };
    track.addEventListener('pointerdown', (ev) => {
      const cur = this.current();
      if (ev.button !== 0 || !cur) return;
      ev.preventDefault();
      this.settle();
      const el = (ev.target as HTMLElement).closest<HTMLElement>('[data-wk-key]');
      const key = el ? Number(el.dataset.wkKey) : null;
      this.stripDrag = { key, moved: false };
      track.setPointerCapture(ev.pointerId);
      this.goTo(key !== null ? cur.layer.keys[key].t : snap(timeAt(ev), ev, cur.layer.keys.map((k) => k.t)));
      this.renderDetail();
    });
    track.addEventListener('pointermove', (ev) => {
      const drag = this.stripDrag;
      const cur = this.current();
      if (!drag || !cur) return;
      const spec = this.session.peekSpec();
      if (drag.key === null) {
        this.goTo(snap(timeAt(ev), ev, cur.layer.keys.map((k) => k.t)));
      } else {
        const marks = Object.values(spec.marks ?? {}).filter((m): m is number => typeof m === 'number');
        const layer = retimeWeaponKey(cur.layer, drag.key, snap(timeAt(ev), ev, [...marks, ...(spec.events ?? []).map((e) => e.time)]), spec.duration);
        if (layer.keys[drag.key].t === cur.layer.keys[drag.key].t) return;
        drag.moved = true;
        this.session.previewSpec(this.withLayer(spec, cur.index, layer));
        this.goTo(layer.keys[drag.key].t);
      }
      this.renderDetail();
    });
    const end = () => {
      const drag = this.stripDrag;
      this.stripDrag = null;
      if (!drag?.moved) return;
      this.session.replaceSpec(this.session.peekSpec());
      this.host.onRefreshUI();
    };
    track.addEventListener('pointerup', end);
    track.addEventListener('pointercancel', end);
  }

  // ---- The first-person view -----------------------------------------------------------------------

  /** Starts a drag of the weapon, or jumps to a key whose dot was clicked. `x` and `y` are viewport pixels. */
  public pointerDown(ev: PointerEvent, x: number, y: number): boolean {
    const r = this.host.lensRect();
    if (ev.button !== 0 || !r || x < r.x || y < r.y || x > r.x + r.w || y > r.y + r.h) return false;
    const cur = this.current();
    if (!cur || !this.session.getRig()) return false;
    this.settle();
    if (this.session.isPlaying()) this.session.setPlaying(false);
    const at = this.keyAtPlayhead(cur.layer);
    if (this.showPath) {
      const dots = this.screenPath()?.keys ?? [];
      const hit = dots.findIndex((p, i) => i !== at && p.grip && Math.hypot(r.x + (p.grip[0] * 0.5 + 0.5) * r.w - x, r.y + (0.5 - p.grip[1] * 0.5) * r.h - y) < 8);
      if (hit >= 0) {
        this.goTo(dots[hit].t);
        this.host.onRefreshUI();
        return true;
      }
    }
    if (at < 0) {
      this.host.onStatus('The playhead is between keys. Pick a key, or press K to add one here.');
      return true;
    }
    const mode: DragMode = ev.shiftKey ? 'aim' : ev.altKey ? 'turn' : this.dragMode;
    if (mode === 'aim' && cur.layer.keys[at].aim === 'crosshair') {
      this.host.onStatus('This key aims at the crosshair. Set "Aim at" to "Set angles" to swing it.');
      return true;
    }
    const edge = this.fields().some((f) => f.id === 'edge');
    if (!this.begin(mode === 'move' ? 'pos' : mode === 'aim' ? 'aim' : edge ? 'edgeDir' : 'rollDeg')) return false;
    this.viewDrag = { x, y, mode };
    return true;
  }

  public pointerMove(x: number, y: number): void {
    const d = this.viewDrag;
    const g = this.gesture;
    const r = this.host.lensRect();
    if (!d || !g || !r) return;
    const dx = ((x - d.x) / r.w) * 2;
    const dy = (-(y - d.y) / r.h) * 2;
    const cam = this.host.camera();
    if (d.mode === 'move') {
      if (!g.shown) return;
      const [right, up] = screenDragToBearing(g.shown.pos, dx, dy, cam);
      this.offset(g, { pos: [right, up, 0] });
    } else if (d.mode === 'aim') {
      this.offset(g, { aim: [dx * cam.fovDeg * 0.5 * cam.aspect, dy * cam.fovDeg * 0.5] });
    } else if (this.fields().some((f) => f.id === 'edge')) {
      this.offset(g, { edgeTurnDeg: -dx * 90 });
    } else {
      this.offset(g, { rollDeg: -dx * 90 });
    }
    this.syncFields();
  }

  public pointerUp(): void {
    if (!this.viewDrag) return;
    this.viewDrag = null;
    this.settle();
    this.host.onRefreshUI();
  }

  /** Changes the reach. A run of wheel steps is one edit. */
  public wheel(ev: WheelEvent, x: number, y: number): boolean {
    const r = this.host.lensRect();
    if (!r || x < r.x || y < r.y || x > r.x + r.w || y > r.y + r.h || this.viewDrag) return false;
    const cur = this.current();
    if (!cur || this.keyAtPlayhead(cur.layer) < 0 || !ev.deltaY) return false;
    if (!this.wheelTimer) this.settle();
    const g = this.gesture ?? this.begin('pos');
    if (!g) return false;
    const now = this.fields().find((f) => f.id === 'reach')?.value ?? 0;
    this.offset(g, { pos: [0, 0, now - this.baseValue(g, 'reach') - Math.sign(ev.deltaY) * WHEEL_STEP_M] });
    this.syncFields();
    if (this.wheelTimer) clearTimeout(this.wheelTimer);
    this.wheelTimer = setTimeout(() => {
      this.settle();
      this.host.onRefreshUI();
    }, WHEEL_SETTLE_MS);
    return true;
  }

  private screenPath(): { points: WeaponPathPoint[]; keys: WeaponPathPoint[] } | null {
    const cur = this.current();
    const rig = this.session.getRig();
    if (!cur || !rig) return null;
    const cam = this.host.camera();
    const length = this.host.weapon().lengthM;
    const stamp = [this.session.getRevision(), cur.index, cam.fovDeg, cam.aspect, length].join('|');
    if (this.path?.stamp !== stamp) {
      const spec = this.session.peekSpec();
      const compiled = compileMotion(spec, rig);
      if (compiled.errors.length) return null;
      const keyTimes = cur.layer.keys.map((k) => k.t);
      const times = [...Array.from({ length: PATH_SAMPLES + 1 }, (_, i) => (i / PATH_SAMPLES) * spec.duration), ...keyTimes].sort((a, b) => a - b);
      const at = (ts: number[]) => weaponScreenPath(compiled, cur.layer.weaponIk, ts, cam, length);
      this.path = { stamp, points: at(times), keys: at(keyTimes) };
    }
    return this.path;
  }

  /** Draws the weapon's path over the first-person picture. */
  public draw(ctx: CanvasRenderingContext2D, r: { x: number; y: number; w: number; h: number }): void {
    if (!this.showPath || !this.root?.isConnected) return;
    const path = this.screenPath();
    const cur = this.current();
    if (!path || !cur || path.points.length === 0) return;
    const px = (p: [number, number]): [number, number] => [r.x + (p[0] * 0.5 + 0.5) * r.w, r.y + (0.5 - p[1] * 0.5) * r.h];
    const at = this.keyAtPlayhead(cur.layer);
    ctx.save();
    ctx.beginPath();
    ctx.rect(r.x, r.y, r.w, r.h);
    ctx.clip();
    for (const [end, color] of [['tip', 'rgba(251,191,36,0.55)'], ['grip', 'rgba(56,189,248,0.8)']] as const) {
      ctx.strokeStyle = color;
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      let pen = false;
      for (const p of path.points) {
        const q = p[end];
        if (q) {
          const [x, y] = px(q);
          if (pen) ctx.lineTo(x, y);
          else ctx.moveTo(x, y);
        }
        pen = Boolean(q);
      }
      ctx.stroke();
    }
    path.keys.forEach((k, i) => {
      if (!k.grip) return;
      const [x, y] = px(k.grip);
      if (k.tip) {
        const [tx, ty] = px(k.tip);
        ctx.strokeStyle = i === at ? 'rgba(251,191,36,0.9)' : 'rgba(255,255,255,0.22)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(x, y);
        ctx.lineTo(tx, ty);
        ctx.stroke();
      }
      ctx.fillStyle = i === at ? '#fbbf24' : '#e2e8f0';
      ctx.beginPath();
      ctx.arc(x, y, i === at ? 5 : 3.5, 0, Math.PI * 2);
      ctx.fill();
    });
    ctx.restore();
  }

  public dispose(): void {
    if (this.wheelTimer) clearTimeout(this.wheelTimer);
    this.wheelTimer = null;
    this.root = null;
  }
}
