/** What stands under the drawing of a model or a prop: the boxes of a prop, how a model moves, and what it is exported as. */
import { button, check, download, fill, h, options, rebuilt } from './dom.js';
import { assetEntry, type ModelGlb } from './model-glb.js';
import { clipSeconds, fitsBeside, freeMotion, partNames, pivotOf } from './motions.js';
import { printJson } from './json-text.js';
import { BODY, MOTIONS, cubesOfBox, propsFile, type BoxSpec, type ClipSpec, type ModelBody, type MotionName, type MotionSpec, type PlacedShape } from './voxel-model.js';

const SIDES = ['East', 'South', 'Up'];

/** Fields for a list of three numbers. */
function triple(key: string, titles: readonly string[], value: readonly number[], step: number, put: (value: number[]) => void): HTMLElement[] {
  return value.map((part, axis) => {
    const field = h('input', {
      type: 'number',
      class: 'as-vk-number',
      step: String(step),
      value: String(part),
      title: titles[axis],
      'aria-label': titles[axis],
      'data-key': `${key}/${axis}`,
      onchange: () => {
        const given = Number(field.value);
        if (field.value.trim() && Number.isFinite(given)) put(value.map((one, at) => (at === axis ? given : one)));
        else field.value = String(part);
      },
    });
    return field;
  });
}

const tidyNumber = (value: number): number => Math.round(value * 1e6) / 1e6;

export interface BoxEvents {
  onSelect: (index: number | null) => void;
  onBoxes: (boxes: BoxSpec[], selected: number | null) => void;
  colorOf: (surface: string) => string;
  /** The id of a datalist with the surfaces. */
  surfaces: string;
}

/** The boxes of a prop in the order they are laid. */
export class BoxPanel {
  readonly element = h('details', { class: 'as-vk-panel', open: true });
  private readonly count = h('summary', {});
  private readonly rows = h('div', { class: 'as-vk-boxes' });
  private readonly fields = h('div', { class: 'as-vk-box-fields' });
  private shape: PlacedShape | null = null;
  selected: number | null = null;

  constructor(
    private readonly events: BoxEvents,
    onTidy: () => void,
  ) {
    this.element.append(
      this.count,
      h('p', { class: 'as-vk-quiet' }, 'Laid in this order: a later box covers an earlier one, and a cut takes away what lies under it. Drawing in 3D adds boxes at the end.'),
      this.rows,
      this.fields,
      h('div', { class: 'as-vk-row' }, button('Add a box', 'A box of one quarter cell in the middle', () => this.add()), button('Tidy', 'Take the prop apart anew into as few boxes as are found', onTidy)),
    );
  }

  show(shape: PlacedShape): void {
    if (shape.key !== this.shape?.key) this.selected = null;
    this.shape = shape;
    if (this.selected !== null && this.selected >= shape.boxes.length) this.selected = null;
    this.count.textContent = `Boxes (${shape.boxes.length})`;
    rebuilt(this.element, () => {
      fill(this.rows, shape.boxes.map((box, at) => this.row(box, at)));
      fill(this.fields, ...this.edit());
    });
  }

  select(index: number | null): void {
    this.selected = index;
    if (this.shape) this.show(this.shape);
    this.rows.querySelector('[aria-current="true"]')?.scrollIntoView({ block: 'nearest' });
  }

  /** Moves the chosen box by cubes, or its far corner with `grow`. Whether there was one to move. */
  nudge(by: readonly number[], grow: boolean): boolean {
    const box = this.selected === null ? undefined : this.shape?.boxes[this.selected];
    if (!box || !this.shape) return false;
    const move = (corner: readonly number[]) => corner.map((edge, axis) => tidyNumber(edge + by[axis] / this.shape!.resolution));
    const [min, max] = [grow ? box.min : move(box.min), move(box.max)];
    if (min.some((edge, axis) => edge >= max[axis])) return true;
    this.put({ ...box, min, max });
    return true;
  }

  remove(): boolean {
    if (this.selected === null || !this.shape) return false;
    this.events.onBoxes(this.shape.boxes.filter((_, at) => at !== this.selected), null);
    return true;
  }

  private add(): void {
    const { shape } = this;
    if (!shape) return;
    const surface = shape.boxes.find((box) => box.surface)?.surface;
    this.events.onBoxes([...shape.boxes, { min: [-0.125, -0.125, 0], max: [0.125, 0.125, 0.25], ...(surface ? { surface } : {}) }], shape.boxes.length);
  }

  private put(box: BoxSpec): void {
    this.events.onBoxes(this.shape!.boxes.map((one, at) => (at === this.selected ? box : one)), this.selected);
  }

  private row(box: BoxSpec, at: number): HTMLElement {
    const [{ from, to }] = cubesOfBox(box, this.shape!.resolution);
    const size = [0, 2, 1].map((axis) => to[axis] - from[axis]).join(' × ');
    return h(
      'button',
      { type: 'button', class: 'as-vk-box', 'aria-current': String(at === this.selected), 'data-key': `box/${at}`, onclick: () => this.events.onSelect(at === this.selected ? null : at) },
      h('span', { class: 'as-vk-swatch', style: box.surface ? `background: ${this.events.colorOf(box.surface)}` : '' }, box.surface ? '' : '×'),
      h('span', {}, box.surface ?? 'cut'),
      h('small', {}, `${size}${box.repeat ? `, ${box.repeat.times} times` : ''}`),
    );
  }

  private edit(): HTMLElement[] {
    const { shape, selected } = this;
    const box = selected === null ? undefined : shape?.boxes[selected];
    if (!shape || !box || selected === null) return [];
    const step = 1 / shape.resolution;
    const surface = h('input', {
      class: 'as-vk-input',
      value: box.surface ?? '',
      placeholder: 'cut away',
      title: 'A surface of the set; blank cuts',
      'aria-label': 'Surface of the box',
      'data-key': 'box/surface',
      onchange: () => this.put({ min: box.min, max: box.max, ...(surface.value.trim() ? { surface: surface.value.trim() } : {}), ...(box.repeat ? { repeat: box.repeat } : {}) }),
    });
    surface.setAttribute('list', this.events.surfaces);
    const move = (to: number) => {
      const boxes = shape.boxes.slice();
      boxes.splice(to, 0, ...boxes.splice(selected, 1));
      this.events.onBoxes(boxes, to);
    };
    const [earlier, later] = [button('Earlier', 'Lay it before the one above', () => move(selected - 1)), button('Later', 'Lay it after the one below', () => move(selected + 1))];
    earlier.disabled = selected === 0;
    later.disabled = selected === shape.boxes.length - 1;
    const times = h('input', {
      type: 'number',
      class: 'as-vk-number',
      min: '1',
      max: '64',
      value: String(box.repeat?.times ?? 1),
      title: 'How many boxes there are, with the first',
      'aria-label': 'Times',
      'data-key': 'box/times',
      onchange: () => {
        const { repeat, ...rest } = box;
        const count = Math.round(Number(times.value));
        this.put(count > 1 ? { ...rest, repeat: { by: repeat?.by ?? [tidyNumber(box.max[0] - box.min[0] + step), 0, 0], times: Math.min(64, count) } } : rest);
      },
    });
    return [
      h('div', { class: 'as-vk-row' }, h('span', { class: 'as-vk-field-name' }, 'From'), ...triple('box/min', SIDES, box.min, step, (min) => this.put({ ...box, min }))),
      h('div', { class: 'as-vk-row' }, h('span', { class: 'as-vk-field-name' }, 'To'), ...triple('box/max', SIDES, box.max, step, (max) => this.put({ ...box, max }))),
      h('div', { class: 'as-vk-row' }, h('span', { class: 'as-vk-field-name' }, 'Surface'), surface),
      h(
        'div',
        { class: 'as-vk-row' },
        h('span', { class: 'as-vk-field-name' }, 'Times'),
        times,
        ...(box.repeat ? [h('span', { class: 'as-vk-quiet' }, 'each on by'), ...triple('box/by', SIDES, box.repeat.by, step, (by) => this.put({ ...box, repeat: { by, times: box.repeat!.times } }))] : []),
      ),
      h(
        'div',
        { class: 'as-vk-row' },
        earlier,
        later,
        button('Duplicate', 'The same box again, after this one', () => this.events.onBoxes([...shape.boxes.slice(0, selected + 1), structuredClone(box), ...shape.boxes.slice(selected + 1)], selected + 1)),
        button('Delete', 'Take the box away (Delete)', () => this.remove()),
      ),
      h('p', { class: 'as-vk-quiet' }, `In cells of ${shape.cellMetres} m, ${shape.resolution} cubes each. Arrow keys and Page Up and Down move it by a cube, with Shift its far corner.`),
    ];
  }
}

const CLIPS = ['idle', 'pain', 'death'];
const PRESETS: Record<string, ClipSpec> = {
  idle: { motions: [{ motion: 'pulse' }] },
  pain: { motions: [{ motion: 'wobble' }] },
  death: { motions: [{ motion: 'shatter' }] },
};
const MOTION_LABELS: Record<MotionName, string> = {
  bob: 'Bob up and down',
  pulse: 'Pulse',
  spin: 'Spin once',
  wobble: 'Wobble and settle',
  burst: 'Swell and burst',
  shatter: 'Break into pieces',
};

/** The clips a rigged GLB has. */
export class MotionPanel {
  readonly element = h('details', { class: 'as-vk-panel' });
  private readonly summary = h('summary', {}, 'Motion');
  private readonly rows = h('div', { class: 'as-vk-clips' });

  constructor(
    private readonly onClip: (name: string, clip: ClipSpec | undefined) => void,
    private readonly onPivot: (part: string, pivot: number[]) => void,
    private readonly onPlay: (name: string) => void,
  ) {
    this.element.append(
      this.summary,
      h('p', { class: 'as-vk-quiet' }, 'Clips of the rigged GLB. A part is what moves by itself: give cubes one beside their mark above.'),
      this.rows,
    );
  }

  show(body: ModelBody): void {
    const names = [...new Set([...CLIPS, ...Object.keys(body.clips)])];
    const has = Object.keys(body.clips);
    this.summary.textContent = has.length ? `Motion (${has.join(', ')})` : 'Motion';
    const parts = partNames(body);
    rebuilt(this.rows, () =>
      fill(
        this.rows,
        names.map((name) => this.clip(name, body.clips[name], parts)),
        parts.length > 1 &&
          h(
            'div',
            { class: 'as-vk-clip' },
            h('h4', {}, 'What parts turn about, in cubes from the middle at the floor'),
            parts.slice(1).map((part) =>
              h('div', { class: 'as-vk-row' }, h('span', { class: 'as-vk-field-name' }, part), ...triple(`pivot/${part}`, SIDES, pivotOf(body, part), 0.5, (pivot) => this.onPivot(part, pivot)), !body.parts[part]?.pivot && h('span', { class: 'as-vk-quiet' }, 'the middle of its foot')),
            ),
          ),
      ),
    );
  }

  private clip(name: string, clip: ClipSpec | undefined, parts: string[]): HTMLElement {
    if (!clip) return h('div', { class: 'as-vk-row' }, h('strong', { class: 'as-vk-field-name' }, name), button('Add', `Give it a clip "${name}"`, () => this.onClip(name, PRESETS[name])));
    const put = (motions: MotionSpec[]) => this.onClip(name, { ...clip, motions });
    const seconds = h('input', {
      type: 'number',
      class: 'as-vk-number',
      min: '0.1',
      max: '60',
      step: '0.1',
      value: String(clipSeconds(name, clip)),
      title: 'How long it runs, in seconds',
      'aria-label': `Seconds of ${name}`,
      'data-key': `${name}/seconds`,
      onchange: () => Number(seconds.value) > 0 && this.onClip(name, { ...clip, seconds: Number(seconds.value) }),
    });
    const free = freeMotion(clip.motions, parts);
    const more = button('+ motion', free ? 'Another motion at the same time' : 'Every part moves in every way already', () => free && put([...clip.motions, free]));
    more.disabled = !free;
    return h(
      'div',
      { class: 'as-vk-clip' },
      h('div', { class: 'as-vk-row' }, h('strong', { class: 'as-vk-field-name' }, name), seconds, h('span', { class: 'as-vk-quiet' }, 's'), button('Play', `Show the GLB and play ${name}`, () => this.onPlay(name)), button('Remove', 'Take the clip away', () => this.onClip(name, undefined))),
      clip.motions.map((motion, at) => {
        const others = clip.motions.filter((_, index) => index !== at);
        const change = (part: Partial<MotionSpec>) => put(clip.motions.map((one, index) => (index === at ? { ...one, ...part } : one)));
        const kind = h('select', { class: 'as-vk-select', 'aria-label': 'Motion', 'data-key': `${name}/${at}/kind`, onchange: () => change({ motion: kind.value as MotionName }) });
        options(kind, MOTIONS.map((value) => ({ value, label: MOTION_LABELS[value], disabled: value !== motion.motion && !fitsBeside({ ...motion, motion: value }, others) })), motion.motion);
        const part = h('select', { class: 'as-vk-select', 'aria-label': 'Part', 'data-key': `${name}/${at}/part`, onchange: () => change({ part: part.value === BODY ? undefined : part.value }) });
        options(part, parts.map((value) => ({ value, label: value === BODY ? 'all of it' : value, disabled: value !== (motion.part ?? BODY) && !fitsBeside({ ...motion, part: value }, others) })), motion.part ?? BODY);
        part.disabled = motion.motion === 'shatter';
        const amount = h('input', {
          type: 'number',
          class: 'as-vk-number',
          step: '0.25',
          value: String(motion.amount ?? 1),
          title: 'How strong it is; 1 as it is by itself',
          'aria-label': 'Amount',
          'data-key': `${name}/${at}/amount`,
          onchange: () => change({ amount: Number(amount.value) === 1 ? undefined : Number(amount.value) }),
        });
        return h('div', { class: 'as-vk-row' }, kind, part, amount, clip.motions.length > 1 && h('button', { type: 'button', class: 'as-vk-x', title: 'Take this motion away', onclick: () => put(clip.motions.filter((_, index) => index !== at)) }, '×'));
      }),
      more,
    );
  }
}

export interface ExportEvents {
  glb: (options: { rigged: boolean; texels: number }) => Promise<ModelGlb>;
  /** The boxes, with the cells they are in and the cubes of those that they need. */
  boxes: () => { boxes: BoxSpec[]; resolution: number; cellMetres: number; notes: string[] };
  tell: (message: string) => void;
}

/** What the model leaves the lab as. */
export class ExportPanel {
  readonly element = h('details', { class: 'as-vk-panel', open: true });
  rigged = false;
  texels = 4;
  private id = '';
  private readonly told = h('p', { class: 'as-vk-quiet', role: 'status' });
  private readonly entry = h('textarea', { class: 'as-vk-text', readOnly: true, rows: 4, 'aria-label': 'Asset entry', hidden: true });
  private readonly rig: HTMLLabelElement;

  constructor(
    private readonly events: ExportEvents,
    /** Told when what is exported changes, for a preview of it. */
    onChange: () => void,
  ) {
    this.rig = check('With a skin and clips', 'For media "model" with figure.kind "rigged_glb"; a static mesh without', false, (on) => ((this.rigged = on), onChange()));
    const texels = h('select', { class: 'as-vk-select', title: 'Pixels of the picture across a cube', onchange: () => ((this.texels = Number(texels.value)), onChange()) });
    options(texels, ['1', '2', '4', '8', '16'], '4');
    this.element.append(
      h('summary', {}, 'Export'),
      h('div', { class: 'as-vk-row' }, button('Download GLB', 'A binary glTF with its picture inside', () => void this.saveGlb(), 'primary'), this.rig, h('label', { class: 'as-vk-field' }, 'Pixels a cube', texels)),
      h('div', { class: 'as-vk-row' }, button('Copy boxes', 'The prop_shapes of it, to paste into an area', () => void this.copyBoxes()), button('Download boxes', 'A JSON file with its prop_shapes', () => this.saveBoxes())),
      this.told,
      this.entry,
    );
  }

  show(id: string): void {
    if (id !== this.id) {
      this.told.textContent = '';
      this.entry.hidden = true;
    }
    this.id = id;
  }

  setRigged(on: boolean): void {
    this.rigged = on;
    this.rig.querySelector('input')!.checked = on;
  }

  private async saveGlb(): Promise<void> {
    try {
      const glb = await this.events.glb({ rigged: this.rigged, texels: this.texels });
      download(`${this.id}.glb`, glb.bytes, 'model/gltf-binary');
      this.told.textContent = toldOf(glb);
      this.entry.value = printJson(assetEntry(this.id, glb), '');
      this.entry.hidden = false;
    } catch (error) {
      this.events.tell(error instanceof Error ? error.message : String(error));
    }
  }

  private text(): string {
    const { boxes, notes } = this.events.boxes();
    this.told.textContent = [`${boxes.length} boxes.`, ...notes].join(' ');
    return printJson({ [this.id]: boxes }, '');
  }

  private async copyBoxes(): Promise<void> {
    const text = this.text().replace(/^\{\n?/, '').replace(/\n?\}$/, '');
    try {
      await navigator.clipboard.writeText(text);
      this.events.tell('Copied. Paste it into the prop_shapes of an area.');
    } catch {
      this.entry.value = text; // no clipboard here, such as on a page without https
      this.entry.hidden = false;
      this.entry.select();
    }
  }

  private saveBoxes(): void {
    const { boxes, resolution, cellMetres, notes } = this.events.boxes();
    this.told.textContent = [`${boxes.length} boxes.`, ...notes].join(' ');
    download(`${this.id}.props.json`, `${printJson(propsFile(this.id, boxes, resolution, cellMetres), '')}\n`, 'application/json');
  }
}

export function toldOf(glb: ModelGlb): string {
  const size = glb.size.map((edge) => edge.toFixed(2)).join(' × ');
  return `${glb.triangles} triangles, ${glb.materials.length} materials, ${glb.atlas.join(' × ')} picture, ${(glb.bytes.length / 1000).toFixed(0)} kB; ${size} m.`;
}
