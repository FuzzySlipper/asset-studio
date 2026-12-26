/** What a model is besides its cubes when the Rusty Engine puts it into a game as furniture. None of it is in a GLB or in prop boxes. */
import { button, check, fill, h, options, rebuilt } from './dom.js';
import { SIDES, triple } from './fields.js';
import { partNames, pivotOf } from './motions.js';
import { BODY, type HingeSpec, type JointSpec, type LampSpec, type Mark, type ModelBody, type PartSpec, type Stands } from './voxel-model.js';

export interface GameEvents {
  onStands: (stands: Stands) => void;
  onMark: (mark: Mark) => void;
  onPart: (part: string, spec: PartSpec) => void;
  onLamp: (name: string, lamp: LampSpec | undefined) => void;
  colorOf: (surface: string) => string;
}

const STANDS: { value: Stands; label: string }[] = [
  { value: 'floor', label: 'on the floor' },
  { value: 'wall', label: 'against a wall to its north' },
  { value: 'ceiling', label: 'under a ceiling' },
];
const TURNS = [
  { value: '0', label: 'as it is' },
  { value: '1', label: 'a quarter turn' },
  { value: '2', label: 'half a turn' },
  { value: '3', label: 'three quarters' },
];
type JointName = 'glued' | 'glue' | 'loose' | 'hinge';
const JOINTS: { value: JointName; label: string }[] = [
  { value: 'glued', label: 'of one piece with' },
  { value: 'glue', label: 'glued to' },
  { value: 'loose', label: 'lying loose on' },
  { value: 'hinge', label: 'on a hinge of' },
];
const AIMS: { value: string; label: string; aim?: [number, number, number] }[] = [
  { value: 'all', label: 'every way' },
  { value: 'down', label: 'down', aim: [0, 0, -1] },
  { value: 'up', label: 'up', aim: [0, 0, 1] },
  { value: 'south', label: 'south', aim: [0, 1, 0] },
  { value: 'north', label: 'north', aim: [0, -1, 0] },
  { value: 'east', label: 'east', aim: [1, 0, 0] },
  { value: 'west', label: 'west', aim: [-1, 0, 0] },
];

/** What the Engine takes where a model does not say. */
const LAMP = { color: '#ffd9a0', candela: 20, reach: 6, angle: 60 };
const HINGE: HingeSpec = { hinge: 'up', to: 90 };
const GLUE = 0.5;

const jointName = (joint: JointSpec | undefined): JointName => (typeof joint === 'object' ? ('hinge' in joint ? 'hinge' : 'glue') : (joint ?? 'glued'));

export class GamePanel {
  readonly element = h('details', { class: 'as-vk-panel' });
  private readonly summary = h('summary', {}, 'In the game');
  private readonly rows = h('div', { class: 'as-vk-clips' });

  constructor(private readonly events: GameEvents) {
    this.element.append(this.summary, h('p', { class: 'as-vk-quiet' }, 'How it stands, holds together and shines where a game breaks, pushes and burns it. A GLB and prop boxes have none of this.'), this.rows);
  }

  show(body: ModelBody): void {
    const hinges = Object.values(body.parts).filter(({ joint }) => jointName(joint) === 'hinge').length;
    const lamps = Object.keys(body.lamps ?? {}).length;
    const told = [body.stands && body.stands !== 'floor' && `on a ${body.stands}`, hinges && `${hinges} hinged`, lamps && `${lamps} lit`].filter(Boolean);
    this.summary.textContent = told.length ? `In the game (${told.join(', ')})` : 'In the game';
    rebuilt(this.rows, () => fill(this.rows, this.stands(body), this.marks(body), this.joints(body), this.lamps(body)));
  }

  private stands(body: ModelBody): HTMLElement {
    const stands = this.select('game/stands', 'What its origin lies on', STANDS, body.stands ?? 'floor', (value) => this.events.onStands(value as Stands));
    return h('div', { class: 'as-vk-row' }, h('span', { class: 'as-vk-field-name' }, 'Stands'), stands);
  }

  private marks(body: ModelBody): HTMLElement {
    return h(
      'div',
      { class: 'as-vk-clip' },
      h('h4', {}, 'Cubes'),
      body.marks.map((mark) => {
        const put = (change: Partial<Mark>) => this.events.onMark({ ...mark, ...change });
        return h(
          'div',
          { class: 'as-vk-row' },
          this.chip(mark),
          h('span', { class: 'as-vk-field-name' }, mark.surface),
          this.keyed(check('Held', 'Where these lie against the floor, the wall or the ceiling, the thing is fixed to it', mark.held ?? false, (held) => put({ held })), `game/${mark.mark}/held`),
          this.select(`game/${mark.mark}/turn`, 'How its picture is turned, clockwise from above', TURNS, String(mark.turn ?? 0), (turn) => put({ turn: Number(turn) })),
          h('label', { class: 'as-vk-field' }, 'Look', this.number(`game/${mark.mark}/variant`, 'Which of the looks that the game gives the surface', mark.variant ?? 0, 1, (variant) => put({ variant: Math.max(0, Math.min(8191, Math.round(variant ?? 0))) }))),
        );
      }),
    );
  }

  private joints(body: ModelBody): HTMLElement | null {
    const parts = partNames(body);
    if (parts.length < 2) return null;
    return h('div', { class: 'as-vk-clip' }, h('h4', {}, 'Parts'), parts.filter((part) => part !== BODY).flatMap((part) => this.joint(body, part, parts)));
  }

  private joint(body: ModelBody, part: string, parts: string[]): HTMLElement[] {
    const spec = body.parts[part] ?? {};
    const { joint, parent } = spec;
    const put = (change: Partial<PartSpec>) => this.events.onPart(part, { ...spec, ...change });
    const name = jointName(joint);
    const kinds: Record<JointName, () => Partial<PartSpec>> = {
      glued: () => ({ joint: undefined }),
      loose: () => ({ joint: 'loose' }),
      glue: () => ({ joint: { glue: GLUE } }),
      // It has to turn about something.
      hinge: () => ({ joint: HINGE, pivot: spec.pivot ?? pivotOf(body, part) }),
    };
    const rows = [
      h(
        'div',
        { class: 'as-vk-row' },
        h('span', { class: 'as-vk-field-name' }, part),
        this.select(`joint/${part}`, `How ${part} is joined`, JOINTS, name, (kind) => put(kinds[kind as JointName]())),
        this.select(`joint/${part}/on`, `What ${part} is joined to`, parts.filter((one) => one !== part).map((one) => ({ value: one, label: one })), parent ?? BODY, (one) => put({ parent: one === BODY ? undefined : one })),
        ...(typeof joint === 'object' && 'glue' in joint
          ? [h('label', { class: 'as-vk-field' }, 'as strong as', this.number(`joint/${part}/glue`, 'A share of what the cubes themselves hold, 0 to 1', joint.glue, 0.05, (glue) => put({ joint: { glue: Math.max(0, Math.min(1, glue ?? GLUE)) } })))]
          : []),
      ),
    ];
    if (typeof joint !== 'object' || !('hinge' in joint)) return rows;
    const turn = (change: Partial<HingeSpec>) => put({ joint: { ...joint, ...change } });
    const axes = [
      { value: 'east', label: 'an axis to the east' },
      { value: 'south', label: 'an axis to the south' },
      { value: 'up', label: 'an upright axis' },
    ];
    rows.push(
      h(
        'div',
        { class: 'as-vk-row' },
        this.select(`joint/${part}/axis`, 'The way its axis goes', axes, joint.hinge, (axis) => turn({ hinge: axis as HingeSpec['hinge'] })),
        h('span', { class: 'as-vk-quiet' }, 'at'),
        ...triple(`joint/${part}/pivot`, SIDES, spec.pivot ?? pivotOf(body, part), 0.5, (pivot) => put({ pivot: pivot as [number, number, number] })),
      ),
      h(
        'div',
        { class: 'as-vk-row' },
        h('label', { class: 'as-vk-field' }, 'opens from', this.number(`joint/${part}/from`, 'Degrees to the left about the axis; as it is drawn is 0', joint.from ?? 0, 5, (from) => turn({ from: Math.max(-180, Math.min(0, from ?? 0)) || undefined }))),
        h('label', { class: 'as-vk-field' }, 'to', this.number(`joint/${part}/to`, 'Degrees to the right about the axis', joint.to, 5, (to) => turn({ to: Math.max(0, Math.min(180, to ?? 0)) }))),
        h('label', { class: 'as-vk-field' }, 'drag', this.number(`joint/${part}/drag`, 'What slows it, in newton metre seconds', joint.drag, 0.05, (drag) => turn({ drag: drag === undefined ? undefined : Math.max(0, drag) }))),
      ),
    );
    return rows;
  }

  private lamps(body: ModelBody): HTMLElement {
    const lamps = Object.entries(body.lamps ?? {});
    const free = ['lamp', ...Array.from({ length: lamps.length + 1 }, (_, at) => `lamp_${at + 2}`)].find((name) => !body.lamps?.[name])!;
    const add = button('Add a light', 'A light that goes out when its cubes are gone', () => {
      const shines = body.marks[body.marks.length - 1];
      if (shines) this.events.onLamp(free, { marks: [shines.mark] });
    });
    return h('div', { class: 'as-vk-clip' }, h('h4', {}, 'Lights'), lamps.flatMap(([name, lamp]) => this.lamp(body, name, lamp)), add);
  }

  private lamp(body: ModelBody, name: string, lamp: LampSpec): HTMLElement[] {
    const put = (change: Partial<LampSpec>) => this.events.onLamp(name, { ...lamp, ...change });
    const shine = (mark: Mark): HTMLElement => {
      const on = lamp.marks.includes(mark.mark);
      return h(
        'button',
        {
          type: 'button',
          class: 'as-vk-mark',
          title: `${mark.surface} ${on ? 'shines' : 'does not shine'}`,
          'data-key': `lamp/${name}/${mark.mark}`,
          'aria-pressed': String(on),
          style: `background: ${this.events.colorOf(mark.surface)}`,
          onclick: () => {
            const { [mark.mark]: _, ...spent } = lamp.spent ?? {};
            put({ marks: on ? lamp.marks.filter((one) => one !== mark.mark) : [...lamp.marks, mark.mark], spent: some(spent) });
          },
        },
        mark.mark,
      );
    };
    const color = h('input', { type: 'color', value: lamp.color ?? LAMP.color, title: 'Its colour', 'aria-label': `Colour of ${name}`, 'data-key': `lamp/${name}/color`, onchange: () => put({ color: color.value }) });
    const aim = AIMS.find((one) => one.aim && lamp.aim && one.aim.join() === lamp.aim.join());
    const aims = [...AIMS, ...(lamp.aim && !aim ? [{ value: 'own', label: lamp.aim.join(', ') }] : [])];
    return [
      h('div', { class: 'as-vk-row' }, h('strong', { class: 'as-vk-field-name' }, name), color, button('Remove', `Take ${name} away`, () => this.events.onLamp(name, undefined))),
      h('div', { class: 'as-vk-row' }, h('span', { class: 'as-vk-field-name' }, 'Its cubes'), body.marks.map(shine)),
      ...body.marks
        .filter(({ mark }) => lamp.marks.includes(mark))
        .map(({ mark, surface }) => {
          const all = [{ value: '', label: 'stays as it is' }, ...body.marks.filter((one) => one.mark !== mark).map((one) => ({ value: one.mark, label: `becomes ${one.mark}, ${one.surface}` }))];
          return h(
            'div',
            { class: 'as-vk-row' },
            h('span', { class: 'as-vk-field-name' }, `${mark}, ${surface}, out`),
            this.select(`lamp/${name}/${mark}/spent`, 'What it is when the light is out', all, lamp.spent?.[mark] ?? '', (to) => {
              const { [mark]: _, ...rest } = lamp.spent ?? {};
              put({ spent: some(to ? { ...rest, [mark]: to } : rest) });
            }),
          );
        }),
      h(
        'div',
        { class: 'as-vk-row' },
        h('label', { class: 'as-vk-field' }, 'Candela', this.number(`lamp/${name}/candela`, 'How bright it is', lamp.candela, 5, (candela) => (candela ?? 1) > 0 && put({ candela }), LAMP.candela)),
        h('label', { class: 'as-vk-field' }, 'over', this.number(`lamp/${name}/reach`, 'How far it shines, in metres', lamp.reach, 0.5, (reach) => (reach ?? 1) > 0 && put({ reach }), LAMP.reach), 'm'),
      ),
      h(
        'div',
        { class: 'as-vk-row' },
        this.select(`lamp/${name}/aim`, 'The way it shines', aims, aim?.value ?? (lamp.aim ? 'own' : 'all'), (value) => put({ aim: AIMS.find((one) => one.value === value)?.aim, ...(value === 'all' ? { angle: undefined } : {}) })),
        lamp.aim && h('label', { class: 'as-vk-field' }, 'in', this.number(`lamp/${name}/angle`, 'Degrees across its cone', lamp.angle, 5, (angle) => put({ angle: angle === undefined ? undefined : Math.max(1, Math.min(179, angle)) }), LAMP.angle), '°'),
      ),
      h(
        'div',
        { class: 'as-vk-row' },
        check('Its light is at', 'Amid its cubes where this is off', Boolean(lamp.at), (on) => put({ at: on ? [0, 0, 0] : undefined })),
        ...(lamp.at ? triple(`lamp/${name}/at`, SIDES, lamp.at, 0.5, (at) => put({ at: at as [number, number, number] })) : []),
      ),
    ];
  }

  private chip(mark: Mark): HTMLElement {
    return h('span', { class: 'as-vk-mark', style: `background: ${this.events.colorOf(mark.surface)}` }, mark.mark);
  }

  private keyed(field: HTMLLabelElement, key: string): HTMLElement {
    field.querySelector('input')!.dataset.key = key;
    return field;
  }

  private select(key: string, title: string, names: readonly { value: string; label: string }[], value: string, put: (value: string) => void): HTMLSelectElement {
    const select = h('select', { class: 'as-vk-select', title, 'aria-label': title, 'data-key': key, onchange: () => put(select.value) });
    options(select, names, value);
    return select;
  }

  /** A field that may be blank, for what the Engine then takes. */
  private number(key: string, title: string, value: number | undefined, step: number, put: (value: number | undefined) => void, blank?: number): HTMLInputElement {
    const field = h('input', {
      type: 'number',
      class: 'as-vk-number',
      step: String(step),
      value: value === undefined ? '' : String(value),
      placeholder: blank === undefined ? '' : String(blank),
      title,
      'aria-label': title,
      'data-key': key,
      onchange: () => {
        const text = field.value.trim();
        if (!text) put(undefined);
        else if (Number.isFinite(Number(text))) put(Number(text));
      },
    });
    return field;
  }
}

const some = (spent: Record<string, string>): Record<string, string> | undefined => (Object.keys(spent).length ? spent : undefined);
