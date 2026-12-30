/** The 3D side of the lab: canvases with their captions, and the light, distance and relief switches they share. */
import { CameraSyncGroup } from '@asset-studio/viewer-core';
import { button, check, fill, h, options, segmented } from './dom.js';
import type { SurfaceSetSpec } from './model.js';
import type { FileSource } from './overlay-stage.js';
import { reliefDistances } from './relief.js';
import type { VoxelScene } from './scenes.js';
import { DEFAULT_LIGHT, GAME_SCREEN, VoxelStage, type RakingLight, type ReliefMode, type TextureSource } from './stage.js';

export interface ViewState {
  light: RakingLight;
  relief: ReliefMode;
  /** Target display height in pixels for SmallestCube=2px relief LOD (1080, 1440, 1600, 2160). */
  displayHeight: number;
  /** Whether the pieces' lamps shine. */
  lamps: boolean;
  /** Whether outer edges wear to their surface's other one. */
  worn: boolean;
  /** Whether foliage_lighting mesh overlays preview with grazing-angle 4×4 Bayer dissolve. */
  foliageDissolve: boolean;
}

export const DEFAULT_VIEW: ViewState = {
  light: DEFAULT_LIGHT,
  relief: 'auto',
  displayHeight: GAME_SCREEN.height,
  lamps: true,
  worn: true,
  foliageDissolve: true,
};

/** Where the light comes from, dragged as a point before the wall. */
class LightPad {
  readonly element: HTMLElement;
  private readonly knob = h('span', { class: 'as-vk-light-knob' });

  constructor(
    private light: RakingLight,
    private readonly onpick: (light: RakingLight) => void,
  ) {
    this.element = h(
      'div',
      {
        class: 'as-vk-light',
        tabIndex: 0,
        role: 'application',
        title: 'Drag the light. At the rim it lies along the wall; in the middle it shines straight on.',
        'aria-label': 'Where the light comes from; arrow keys move it',
        onpointerdown: (event: PointerEvent) => {
          this.element.setPointerCapture(event.pointerId);
          this.drag(event);
        },
        onpointermove: (event: PointerEvent) => {
          if (this.element.hasPointerCapture(event.pointerId)) this.drag(event);
        },
        onkeydown: (event: KeyboardEvent) => {
          const step = { ArrowLeft: [-4, 0], ArrowRight: [4, 0], ArrowUp: [0, 4], ArrowDown: [0, -4] }[event.key];
          if (!step) return;
          event.preventDefault();
          this.set(this.light.azimuthDeg + step[0], this.light.elevationDeg + step[1]);
        },
      },
      this.knob,
    );
    this.place();
  }

  private drag(event: PointerEvent): void {
    const box = this.element.getBoundingClientRect();
    this.set(((event.clientX - box.left) / box.width - 0.5) * 180, (0.5 - (event.clientY - box.top) / box.height) * 180);
  }

  private set(azimuth: number, elevation: number): void {
    const near = (degrees: number) => Math.round(Math.max(-88, Math.min(88, degrees)));
    this.light = { ...this.light, azimuthDeg: near(azimuth), elevationDeg: near(elevation) };
    this.place();
    this.onpick(this.light);
  }

  private place(): void {
    this.knob.style.left = `${50 + (this.light.azimuthDeg / 180) * 100}%`;
    this.knob.style.top = `${50 - (this.light.elevationDeg / 180) * 100}%`;
    this.element.dataset.angles = `${this.light.azimuthDeg}°, ${this.light.elevationDeg}°`;
  }
}

export interface ViewBarEvents {
  onView: (view: ViewState) => void;
  /** In metres, or as near as all fits. */
  onDistance: (distance: number | 'fit') => void;
}

export interface ViewBarHandle {
  element: HTMLElement;
  /** Recomputes Distance stop labels/targets when the active kit's voxel scale changes. */
  setCubeMetres: (cubeMetres: number) => void;
}

const DISPLAY_HEIGHTS = [
  { value: '1080', label: '1080p' },
  { value: '1440', label: '1440p' },
  { value: '1600', label: '1600p' },
  { value: '2160', label: '2160p (4K)' },
];

export function viewBar(start: ViewState, events: ViewBarEvents, initialCubeMetres = 0.0625): ViewBarHandle {
  let view = start;
  let cubeMetres = initialCubeMetres;
  const distanceRow = h('div', { class: 'as-vk-row' });
  const renderDistanceButtons = () => {
    const stops = reliefDistances(cubeMetres, view.displayHeight);
    const fmt = (m: number) => `${Number.isInteger(m) ? m : Number(m.toFixed(2))} m`;
    fill(distanceRow, [
      h('span', { class: 'as-vk-quiet' }, 'Distance'),
      button('Fit', 'As near as all of it fits', () => events.onDistance('fit')),
      button(fmt(stops.near), 'Close up', () => events.onDistance(stops.near)),
      button(fmt(stops.mid), 'Mid-distance', () => events.onDistance(stops.mid)),
      button(
        fmt(stops.justInside),
        `Just inside SmallestCube=2px cutoff (${stops.reach.toFixed(1)} m at ${view.displayHeight}p, ${(cubeMetres * 100).toFixed(2)} cm cubes)`,
        () => events.onDistance(stops.justInside),
      ),
      button(
        fmt(stops.justPast),
        `Past relief cutoff (${stops.reach.toFixed(1)} m at ${view.displayHeight}p)`,
        () => events.onDistance(stops.justPast),
      ),
    ]);
  };
  const change = (part: Partial<ViewState>) => {
    view = { ...view, ...part };
    if (part.displayHeight !== undefined) renderDistanceButtons();
    events.onView(view);
  };
  const relief = segmented<ReliefMode>(
    'Relief',
    [
      { id: 'auto', label: 'As in game', title: 'Relief as far as the game draws it at the selected display height' },
      { id: 'on', label: 'On', title: 'Relief at any distance' },
      { id: 'off', label: 'Off', title: 'Whole cubes (R toggles)' },
    ],
    (mode) => change({ relief: mode }),
  );
  relief.set(view.relief);
  const displaySelect = h('select', {
    class: 'as-vk-select',
    title: 'Target display height for SmallestCube=2px relief LOD cutoff',
    onchange: () => change({ displayHeight: Number(displaySelect.value) || GAME_SCREEN.height }),
  });
  options(displaySelect, DISPLAY_HEIGHTS, String(view.displayHeight));
  renderDistanceButtons();
  const slider = (label: string, field: 'strength' | 'fill', most: number) => {
    const input = h('input', {
      type: 'range',
      min: '0',
      max: String(most),
      step: '0.1',
      value: String(view.light[field]),
      oninput: () => change({ light: { ...view.light, [field]: Number(input.value) } }),
    });
    return h('label', { class: 'as-vk-field' }, label, input);
  };
  const element = h(
    'div',
    { class: 'as-vk-viewbar' },
    new LightPad(view.light, ({ azimuthDeg, elevationDeg }) => change({ light: { ...view.light, azimuthDeg, elevationDeg } })).element,
    h('div', { class: 'as-vk-viewbar-sliders' }, slider('Light', 'strength', 20), slider('Fill', 'fill', 8)),
    h(
      'div',
      { class: 'as-vk-viewbar-rest' },
      distanceRow,
      h('div', { class: 'as-vk-row' }, h('span', { class: 'as-vk-quiet' }, 'Relief'), relief.element, displaySelect),
      h(
        'div',
        { class: 'as-vk-row' },
        check('Worn edges', 'Edges take the surface theirs wears to, as in the game', view.worn, (worn) => change({ worn })),
        check('Lamps', "The pieces' own lights", view.lamps, (lamps) => change({ lamps })),
        check('Foliage dissolve', 'Grazing-angle 4×4 Bayer dissolve on foliage_lighting overlays, matching in-game leaf cards', view.foliageDissolve, (foliageDissolve) => change({ foliageDissolve })),
      ),
    ),
  );
  return {
    element,
    setCubeMetres: (next: number) => {
      if (next > 0 && Math.abs(next - cubeMetres) > 1e-6) {
        cubeMetres = next;
        renderDistanceButtons();
      }
    },
  };
}

interface Box {
  element: HTMLElement;
  host: HTMLElement;
  badge: HTMLElement;
  stage: VoxelStage | null;
  fitted: boolean;
}

/** Canvases that turn together. Each is made when it is first shown something. */
export class StageRow {
  readonly element: HTMLElement;
  private readonly boxes: Box[];
  private readonly sync = new CameraSyncGroup();
  private view: ViewState;
  /** Told of every canvas as it is made. */
  onStage: ((stage: VoxelStage, index: number) => void) | null = null;

  constructor(
    captions: readonly { label: string; note?: string; grow?: number }[],
    private readonly textures: TextureSource,
    view: ViewState,
    private readonly files?: FileSource,
  ) {
    this.view = view;
    this.boxes = captions.map(({ label, note, grow }) => {
      const badge = h('span', { class: 'as-vk-badge' });
      const host = h('div', { class: 'as-vk-stage-host' });
      const element = h(
        'div',
        { class: 'as-vk-stage', style: `flex-grow: ${grow ?? 1}` },
        h('div', { class: 'as-vk-stage-caption' }, h('span', { title: note ?? label }, label), badge),
        host,
      );
      return { element, host, badge, stage: null, fitted: false };
    });
    this.element = h('div', { class: 'as-vk-stages' }, this.boxes.map((box) => box.element));
  }

  /** Shows a scene on one of the canvases. The first is fitted, and later ones when `fit` says so. */
  async show(index: number, scene: VoxelScene, set: SurfaceSetSpec | null, fit = false): Promise<void> {
    const box = this.boxes[index];
    if (!box.stage) {
      const stage = new VoxelStage(box.host, { textures: this.textures, files: this.files, displayHeight: this.view.displayHeight });
      stage.resize(box.host.clientWidth, box.host.clientHeight, Math.min(window.devicePixelRatio || 1, 2));
      stage.onReliefShown = (shown, distance, reach) => {
        const text = `${shown ? 'relief' : 'whole cubes'} · ${distance.toFixed(1)} m (≤ ${reach.toFixed(1)} m @ ${this.view.displayHeight}p)`;
        if (box.badge.textContent !== text) box.badge.textContent = text;
        box.badge.classList.toggle('off', !shown);
      };
      box.stage = stage;
      this.onStage?.(stage, index);
      this.sync.add(stage);
      this.dress(stage);
    }
    await box.stage.setScene(scene, set);
    if (!box.fitted || fit) this.fit(index);
    box.fitted = true;
  }

  stage(index: number): VoxelStage | null {
    return this.boxes[index]?.stage ?? null;
  }

  /** Whether the scenes have to be built anew for it. */
  setView(view: ViewState): boolean {
    const anew = view.worn !== this.view.worn;
    this.view = view;
    for (const { stage } of this.boxes) if (stage) this.dress(stage);
    return anew;
  }

  setDistance(distance: number | 'fit'): void {
    const shown = this.boxes.findIndex((box) => box.stage && !box.element.hidden);
    if (distance === 'fit') return this.fit(shown);
    const first = this.boxes[shown]?.stage;
    first?.setCamera({ distance });
    if (first) this.sync.syncFrom(first);
  }

  /** Only one of the canvases, or all. */
  only(index: number | null): void {
    this.boxes.forEach((box, at) => {
      box.element.hidden = index !== null && index !== at;
    });
  }

  dispose(): void {
    this.sync.dispose();
    for (const { stage } of this.boxes) stage?.dispose();
  }

  private fit(index: number): void {
    const stage = this.boxes[index]?.stage;
    if (!stage) return;
    // From the front again: what fits from the side does not say how near that is.
    stage.setCamera(stage.firstView);
    stage.fit();
    this.sync.syncFrom(stage);
  }

  private dress(stage: VoxelStage): void {
    stage.setLight(this.view.light);
    stage.setRelief(this.view.relief);
    stage.setDisplayHeight(this.view.displayHeight);
    stage.setLamps(this.view.lamps);
    stage.setFoliageDissolve(this.view.foliageDissolve);
  }
}
