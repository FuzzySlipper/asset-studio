/** Rooms and halls to try a theme, a tileset or props in: from above without their ceiling, or from inside with it. */
import { button, check, coalesced, h, options, segmented } from './dom.js';
import type { LabContext } from './lab.js';
import type { SurfaceSetSpec, VoxelKitSpec } from './model.js';
import { FACINGS, ROOM_PLANS, canStep, cellMiddle, roomScene, stepFrom, turned, viewOfCell, type Facing, type PlanEdge, type RoomPlan, type RoomScene, type ZoneLook } from './rooms.js';
import type { SceneThing } from './scenes.js';
import { StageRow, type ViewState } from './view.js';

export interface RoomSource {
  /** What it is of, so that the view stays as it is while that is worked on. */
  key: string;
  kit: VoxelKitSpec;
  set: SurfaceSetSpec;
  /** `roles` are what the zone is there for. */
  look: (roles: readonly string[], solid: boolean) => ZoneLook;
  /** Metres across a cell. */
  cellMetres: number;
  /** Cubes that walls stand into the cells beside them. */
  thickness: number;
  /** Which plan suits it. */
  plan: string;
  things?: (scene: RoomScene, plan: RoomPlan) => SceneThing[];
  /** What of the rooms it is about, for the view to go there: the cell it is on, and which way its back is. */
  about?: (plan: RoomPlan) => PlanEdge | null;
}

/** How high eyes are over the floor, where the room is higher than that. */
const EYE_METRES = 1.6;

export class RoomView {
  readonly element: HTMLElement;
  readonly row: StageRow;
  private readonly preview = coalesced(() => this.showRooms());
  private source: RoomSource | null = null;
  private scene: RoomScene | null = null;
  private plan: RoomPlan = ROOM_PLANS[0];
  private chosen: string | null = null;
  private inside = false;
  private open = false;
  private seed = 0;
  private fitted = '';
  /** Counts what the view was sent to, and the drawings, of which a later one may overtake one before it. */
  private aims = 0;
  private drawings = 0;
  private at: readonly [number, number] = [0, 0];
  private facing: Facing = 'north';

  private readonly plans = h('select', { class: 'as-vk-select', title: 'The rooms to try it in', onchange: () => this.choosePlan(this.plans.value) });
  private readonly views = segmented<'above' | 'inside'>(
    'From',
    [
      { id: 'above', label: 'From above', title: 'All of it, without its ceiling' },
      { id: 'inside', label: 'Inside', title: 'As one walks through it, with a light in hand' },
    ],
    (id) => this.enter(id === 'inside'),
  );
  private readonly map = h('canvas', { class: 'as-vk-map', width: 220, height: 160, tabIndex: 0, role: 'img', 'aria-label': 'Map of the rooms. Click a cell to stand there.', onclick: (event: MouseEvent) => this.goTo(event) });
  private readonly steps: HTMLElement;
  private readonly told = h('span', { class: 'as-vk-quiet' });

  constructor(private readonly lab: LabContext, private readonly onMissing: string) {
    options(this.plans, ROOM_PLANS.map(({ id, label }) => ({ value: id, label })), this.plan.id);
    this.views.set('above');
    this.row = new StageRow([{ label: 'Rooms', note: 'Drag to turn, right drag to move, wheel to come nearer' }], lab.textures, lab.view);
    this.steps = h(
      'div',
      { class: 'as-vk-steps', hidden: true },
      button('↶', 'Turn left (←)', () => this.turn(-1)),
      button('↑', 'A step ahead (↑)', () => this.step(0)),
      button('↷', 'Turn right (→)', () => this.turn(1)),
      button('↓', 'A step back (↓)', () => this.step(2)),
    );
    this.element = h(
      'div',
      { class: 'as-vk-tab' },
      h(
        'div',
        { class: 'as-vk-row' },
        this.views.element,
        this.plans,
        check('Doors open', 'Open the doors', false, (on) => ((this.open = on), this.preview.ask())),
        button('Shuffle', 'Other pieces and places by the same rules', () => ((this.seed += 1), this.preview.ask())),
      ),
      h('div', { class: 'as-vk-room' }, this.row.element, h('div', { class: 'as-vk-room-map' }, this.map, this.steps)),
      this.told,
    );
    this.start();
  }

  /** Shows rooms of it, or that there is nothing to show. */
  show(source: RoomSource | null): void {
    const other = source?.key !== this.source?.key;
    this.source = source;
    if (source && other) {
      if (!this.chosen) this.setPlan(source.plan);
      this.goBefore();
    }
    this.told.textContent = source ? this.plan.note : this.onMissing;
    this.preview.ask();
  }

  get shuffle(): number {
    return this.seed;
  }

  setView(view: ViewState): void {
    if (this.row.setView(view)) this.preview.ask();
  }

  setDistance(distance: number | 'fit'): void {
    if (this.inside) this.enter(false);
    this.row.setDistance(distance);
  }

  key(event: KeyboardEvent): boolean {
    if (!this.inside) return false;
    const move = { ArrowUp: () => this.step(0), ArrowDown: () => this.step(2), ArrowLeft: () => this.turn(-1), ArrowRight: () => this.turn(1) }[event.key];
    move?.();
    return Boolean(move);
  }

  dispose(): void {
    this.preview.stop();
    this.row.dispose();
  }

  private choosePlan(id: string): void {
    this.chosen = id;
    this.setPlan(id);
    this.preview.ask();
  }

  private setPlan(id: string): void {
    this.plan = ROOM_PLANS.find((one) => one.id === id) ?? ROOM_PLANS[0];
    this.plans.value = this.plan.id;
    this.told.textContent = this.plan.note;
    this.start();
  }

  private start(): void {
    this.at = this.plan.start.at;
    this.facing = this.plan.start.side;
    this.goBefore();
    this.drawMap();
  }

  /** Stands two steps before what the rooms are shown for, if there is such a thing. */
  private goBefore(): void {
    const about = this.source?.about?.(this.plan);
    if (!about) return;
    this.aims += 1;
    let best = 0;
    for (const side of [0, 1, 3, 2].map((quarters) => turned(about.side, quarters))) {
      let [at, steps] = [about.at, 0];
      while (steps < 2 && canStep(this.plan, at[0], at[1], turned(side, 2))) [at, steps] = [stepFrom(at[0], at[1], turned(side, 2)), steps + 1];
      if (steps > best) [best, this.at, this.facing] = [steps, at, side];
    }
    this.drawMap();
  }

  private enter(inside: boolean): void {
    this.inside = inside;
    this.steps.hidden = !inside;
    this.views.set(inside ? 'inside' : 'above');
    if (!inside) this.fitted = '';
    this.preview.ask();
  }

  private turn(quarters: number): void {
    this.facing = turned(this.facing, quarters);
    this.look();
  }

  private step(quarters: number): void {
    const way = turned(this.facing, quarters);
    if (!canStep(this.plan, this.at[0], this.at[1], way)) return;
    this.at = stepFrom(this.at[0], this.at[1], way);
    this.look();
  }

  private goTo(event: MouseEvent): void {
    const { size, left, top } = this.mapSizes();
    const box = this.map.getBoundingClientRect();
    const place = [((event.clientX - box.left) / box.width) * this.map.width - left, ((event.clientY - box.top) / box.height) * this.map.height - top];
    const [x, y] = place.map((edge) => Math.floor(edge / size));
    const zone = this.plan.rows[y]?.[x];
    if (!zone || zone === '#' || zone === this.plan.solid) return;
    this.at = [x, y];
    if (this.inside) this.look();
    else this.enter(true);
  }

  private look(): void {
    this.drawMap();
    const stage = this.row.stage(0);
    if (!stage || !this.scene || !this.source) return;
    if (!this.inside) return stage.setEye(null);
    const zone = this.plan.rows[this.at[1]][this.at[0]];
    const { height } = this.source.look(this.plan.zones[zone], false);
    const up = Math.min(EYE_METRES / this.scene.cubeMetres, height * 0.62);
    stage.setEye({ at: cellMiddle(this.scene, this.at[0], this.at[1], up), headingDeg: FACINGS.indexOf(this.facing) * 90 });
  }

  private async showRooms(): Promise<void> {
    const { source, plan } = this;
    if (!source || !this.element.isConnected || this.element.closest('[hidden]')) return;
    const looks = new Map(Object.entries(plan.zones).map(([zone, roles]) => [zone, source.look(roles, zone === plan.solid)]));
    const scene = roomScene(source.kit, source.set, plan, {
      look: (zone) => looks.get(zone)!,
      ceiling: this.inside,
      open: this.open,
      seed: this.seed,
      worn: this.lab.view.worn,
      thickness: source.thickness,
      cellMetres: source.cellMetres,
    });
    scene.things = source.things?.(scene, plan);
    const fit = `${plan.id}/${source.cellMetres}/${this.aims}`;
    const mine = (this.drawings += 1);
    await this.row.show(0, scene, source.set, !this.inside && fit !== this.fitted);
    if (mine !== this.drawings) return;
    this.scene = scene;
    if (!this.inside && fit !== this.fitted) {
      const about = source.about?.(plan);
      const stage = this.row.stage(0);
      if (about && stage) {
        const target = cellMiddle(scene, about.at[0], about.at[1]).map((edge, axis) => (edge - scene.focus[axis]) * scene.cubeMetres) as [number, number, number];
const { away, ...view } = viewOfCell(scene, about.at[0], about.at[1], this.facing);
        stage.setCamera({ ...view, distance: Math.max(5, away * scene.cubeMetres), target });
      }
      this.fitted = fit;
    }
    this.look();
  }

  private mapSizes(): { size: number; left: number; top: number } {
    const [wide, high] = [this.plan.rows[0].length, this.plan.rows.length];
    const size = Math.floor(Math.min((this.map.width - 8) / wide, (this.map.height - 8) / high));
    return { size, left: (this.map.width - size * wide) / 2, top: (this.map.height - size * high) / 2 };
  }

  private drawMap(): void {
    const context = this.map.getContext('2d');
    if (!context) return;
    const { size, left, top } = this.mapSizes();
    const { rows, solid, walls = [], doors } = this.plan;
    context.setTransform(1, 0, 0, 1, 0, 0);
    context.clearRect(0, 0, this.map.width, this.map.height);
    context.translate(left, top);
    const colors: Record<string, string> = { h: '#4d5a6b', r: '#6b6150' };
    rows.forEach((row, y) =>
      [...row].forEach((zone, x) => {
        if (zone === '#' || zone === solid) return;
        context.fillStyle = colors[zone] ?? '#555';
        context.fillRect(x * size, y * size, size - 1, size - 1);
      }),
    );
    const edge = ({ at: [x, y], side }: { at: readonly [number, number]; side: Facing }, color: string, width: number) => {
      const [a, b] = { north: [[0, 0], [1, 0]], east: [[1, 0], [1, 1]], south: [[0, 1], [1, 1]], west: [[0, 0], [0, 1]] }[side];
      context.strokeStyle = color;
      context.lineWidth = width;
      context.beginPath();
      context.moveTo((x + a[0]) * size, (y + a[1]) * size);
      context.lineTo((x + b[0]) * size, (y + b[1]) * size);
      context.stroke();
    };
    for (const wall of walls) edge(wall, '#14171c', 4);
    for (const door of doors) edge(door, '#e3ad55', 4);
    if (!this.inside) return;
    context.translate((this.at[0] + 0.5) * size, (this.at[1] + 0.5) * size);
    context.rotate((FACINGS.indexOf(this.facing) * Math.PI) / 2);
    context.fillStyle = '#7cc4ff';
    context.beginPath();
    context.moveTo(0, -size * 0.38);
    context.lineTo(size * 0.28, size * 0.3);
    context.lineTo(-size * 0.28, size * 0.3);
    context.fill();
  }
}
