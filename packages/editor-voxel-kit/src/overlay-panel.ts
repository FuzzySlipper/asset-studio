/** The prefabs of the game that are seen on a model: which, and where. */
import { button, fill, h, options, rebuilt } from './dom.js';
import { triple } from './fields.js';
import { relativePath } from './model-edits.js';
import { OVERLAY_FACINGS, overlaysIn, soundOverlays, type OverlayFacing, type OverlaySpec, type PrefabFile } from './overlays.js';
import { besideFile } from './voxel-model.js';

export interface OverlayEvents {
  /** The list as the model is to have it; undefined for none. */
  onOverlays: (overlays: OverlaySpec[] | undefined) => void;
  prefabs: (path: string) => Promise<PrefabFile | null>;
  files: () => Promise<string[]>;
  /** The metres across a cell that other models of the file have for theirs. */
  cell: () => number | undefined;
}

const TURNS = ['as it is', 'turned clockwise', 'turned about', 'turned anticlockwise'];
const WAYS = ['East', 'Up', 'South'];
type Choice = { path: string; kind: 'prefab' | 'fx'; id: string; name: string };

export class OverlayPanel {
  readonly element: HTMLDetailsElement;
  private readonly body = h('div', { class: 'as-vk-clip' });
  private readonly told = h('div', { class: 'as-vk-quiet' });
  private readonly choice = h('select', { class: 'as-vk-select', 'aria-label': 'A prefab or an effect to add', 'data-key': 'overlay/choice' });
  private readonly add = button('Add', 'See it with the model', () => this.put());
  private file = '';
  private given: OverlaySpec[] = [];
  private choices: Choice[] = [];
  private turn = 0;

  constructor(private readonly events: OverlayEvents) {
    this.element = h(
      'details',
      { class: 'as-vk-panel', ontoggle: () => void this.offer() },
      h('summary', { title: 'Sprites, billboards and meshes of the game that stand with it. Only the lab shows them.' }, 'Overlays'),
      this.body,
      this.told,
      h('div', { class: 'as-vk-row' }, this.choice, this.add),
    );
  }

  /** The overlays of a model in a file. */
  show(file: string, overlays: unknown): void {
    if (file !== this.file) this.choices = [];
    this.file = file;
    // What is not sound stays in the file as it is, and is none of the rows.
    this.given = Array.isArray(overlays) ? (overlays as OverlaySpec[]) : [];
    void this.offer();
    rebuilt(this.body, () => fill(this.body, soundOverlays(overlays).map(({ at, spec }) => this.row(at, spec))));
  }

  /** What of them cannot be seen. */
  tell(notes: readonly string[]): void {
    fill(this.told, notes.map((note) => h('div', {}, note)));
  }

  private change(at: number, change: Partial<OverlaySpec>): void {
    const now = Object.fromEntries(Object.entries({ ...this.given[at], ...change }).filter(([, value]) => value !== undefined)) as unknown as OverlaySpec;
    this.events.onOverlays(this.given.map((one, index) => (index === at ? now : one)));
  }

  private row(at: number, spec: OverlaySpec): HTMLElement {
    const key = `overlay/${at}`;
    const id = spec.prefab ?? spec.fx!;
    const field = (name: 'scale' | 'cell_size', title: string) => {
      const input = h('input', {
        type: 'number', class: 'as-vk-number', min: '0', step: name === 'scale' ? '0.05' : '0.5', value: String(spec[name] ?? 1), title, 'aria-label': `${title} of ${id}`, 'data-key': `${key}/${name}`,
        onchange: () => {
          const now = Number(input.value);
          if (now > 0) this.change(at, { [name]: now === 1 ? undefined : now });
          else input.value = String(spec[name] ?? 1);
        },
      });
      return input;
    };
    const states = h('select', { class: 'as-vk-select', title: 'The state it is seen in', 'aria-label': `State of ${id}`, 'data-key': `${key}/state`, hidden: true, onchange: () => this.change(at, { state: states.value || undefined }) });
    const facing = h('select', { class: 'as-vk-select', title: 'Which way its mesh faces', 'aria-label': `OverlayFacing of ${id}`, 'data-key': `${key}/facing`, hidden: true, onchange: () => this.change(at, { facing: facing.value === 'north' ? undefined : (facing.value as OverlayFacing) }) });
    options(facing, OVERLAY_FACINGS.map((one) => ({ value: one, label: `faces ${one}` })), spec.facing ?? 'north');
    const turn = h('select', { class: 'as-vk-select', title: 'How the area turns the model, for an offset that is copied from there', 'aria-label': `Turn of the model where ${id} is placed`, 'data-key': `${key}/turn`, onchange: () => this.change(at, { turn: Number(turn.value) || undefined }) });
    options(turn, TURNS.map((label, quarters) => ({ value: String(quarters), label })), String(spec.turn ?? 0));
    void this.events.prefabs(besideFile(this.file, spec.file)).then((file) => {
      const known = (file ? overlaysIn(file) : []).find((one) => one.id === id && one.kind === (spec.prefab ? 'prefab' : 'fx'));
      facing.hidden = !known?.meshes;
      if (!known?.states.length) return;
      options(states, [{ value: '', label: 'as it starts' }, ...known.states.map((one) => ({ value: one, label: one }))], spec.state ?? '');
      states.hidden = false;
    });
    return h(
      'div',
      { class: 'as-vk-overlay' },
      h('div', { class: 'as-vk-row' }, h('strong', { title: spec.file }, id), h('span', { class: 'as-vk-quiet' }, spec.prefab ? 'prefab' : 'effect'), states, facing, h('span', { class: 'as-vk-spacer' }), h('button', { type: 'button', class: 'as-vk-x', title: `Take ${id} away`, 'aria-label': `Take ${id} away`, onclick: () => this.remove(at) }, '×')),
      h('div', { class: 'as-vk-row' }, h('span', { class: 'as-vk-field', title: 'From the origin of the model in cells: east, up and south, as an area has it' }, 'at', ...triple(`${key}/offset`, WAYS, spec.offset ?? [0, 0, 0], 0.01, (offset) => this.change(at, { offset: offset.some(Boolean) ? offset : undefined })))),
      h('div', { class: 'as-vk-row' }, h('label', { class: 'as-vk-field' }, 'scale', field('scale', 'Scale')), h('label', { class: 'as-vk-field' }, 'cells of', field('cell_size', 'Metres across a cell of its area'), 'm'), h('label', { class: 'as-vk-field' }, 'the area has the model', turn)),
    );
  }

  private remove(at: number): void {
    const left = this.given.filter((_, index) => index !== at);
    this.events.onOverlays(left.length ? left : undefined);
  }

  /** Lists what may be added, once it is looked at. */
  private async offer(): Promise<void> {
    this.add.disabled = !this.choices.length;
    if (!this.element.open || this.choices.length || !this.file) return;
    const turn = (this.turn += 1);
    options(this.choice, [{ value: '', label: 'Looking for prefabs…' }], '');
    const near = soundOverlays(this.given).map(({ spec }) => besideFile(this.file, spec.file));
    const paths = [...new Set([...near, ...(await this.events.files())])];
    const files = await Promise.all(paths.map(async (path) => ({ path, file: await this.events.prefabs(path) })));
    if (turn !== this.turn) return;
    this.choices = files.flatMap(({ path, file }) => (file ? overlaysIn(file).map(({ kind, id, name }) => ({ path, kind, id, name })) : []));
    // An effect that a prefab shows is in more than one list only by way of that prefab.
    this.choices = this.choices.filter((one, at) => this.choices.findIndex((other) => other.kind === one.kind && other.id === one.id) === at);
    options(this.choice, this.choices.length ? this.choices.map(({ kind, id, name }, at) => ({ value: String(at), label: `${id}${kind === 'fx' ? ' (effect)' : ''}${name ? `: ${name}` : ''}` })) : [{ value: '', label: 'No prefabs beside this file' }], this.choices.length ? '0' : '');
    this.add.disabled = !this.choices.length;
  }

  private put(): void {
    const chosen = this.choices[Number(this.choice.value)];
    if (!chosen) return;
    // Those of one model are of one area, mostly.
    const cell = this.given[this.given.length - 1]?.cell_size ?? this.events.cell();
    this.events.onOverlays([...this.given, { [chosen.kind]: chosen.id, file: relativePath(this.file, chosen.path), ...(cell ? { cell_size: cell } : {}) } as unknown as OverlaySpec]);
  }
}
