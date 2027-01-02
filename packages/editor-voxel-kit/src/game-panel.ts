/** What a model is besides its cubes when the Rusty Engine puts it into a game as furniture. None of it is in a GLB or in prop boxes. */
import { button, check, fill, h, options, rebuilt } from './dom.js';
import { SIDES, triple } from './fields.js';
import type { Region } from './pixels.js';
import { partNames, pivotOf } from './motions.js';
import { referenceFor } from './picture-cut.js';
import type { ReferencesSpec } from './references.js';
import { BODY, placeOf, shapeOf, type HingeSpec, type JointSpec, type LampSpec, type Mark, type ModelBody, type PartSpec, type PictureSpec, type Side, type Stands } from './voxel-model.js';
import { FIRST_CUT_VARIANT, LAST_CUT_VARIANT, MOST_CUT_VARIANT, resolveSlopes } from './slopes.js';

export interface GameEvents {
  onStands: (stands: Stands) => void;
  onMark: (mark: Mark) => void;
  onPart: (part: string, spec: PartSpec) => void;
  onLamp: (name: string, lamp: LampSpec | undefined) => void;
  onPicture: (name: string, picture: PictureSpec | undefined) => void;
  /** Gives a picture a mark of its own, to paint its cubes with. */
  onOwn: (name: string) => void;
  /** Takes the image from the reference that shows the same side. */
  onReference: (name: string) => void;
  references: () => ReferencesSpec['views'];
  /** The `datalist` with images to choose from. */
  images: string;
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

const FACING: { value: Side; label: string }[] = [
  { value: 'south', label: 'their south' },
  { value: 'north', label: 'their north' },
  { value: 'east', label: 'their east' },
  { value: 'west', label: 'their west' },
  { value: 'top', label: 'top' },
  { value: 'under', label: 'the underside' },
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
    this.element.append(this.summary, h('p', { class: 'as-vk-quiet' }, 'How it stands, holds together, slopes and shines where a game breaks, pushes and burns it. A GLB has its slopes and pictures, and prop boxes have none of this.'), this.rows);
  }

  show(body: ModelBody): void {
    const hinges = Object.values(body.parts).filter(({ joint }) => jointName(joint) === 'hinge').length;
    const sloped = body.marks.filter(({ slope }) => slope !== undefined).length;
    const lamps = Object.keys(body.lamps ?? {}).length;
    const pictures = Object.keys(body.pictures ?? {}).length;
    const told = [body.stands && body.stands !== 'floor' && `on a ${body.stands}`, sloped && `${sloped} sloped`, hinges && `${hinges} hinged`, lamps && `${lamps} lit`, pictures && `${pictures} pictured`].filter(Boolean);
    this.summary.textContent = told.length ? `In the game (${told.join(', ')})` : 'In the game';
    rebuilt(this.rows, () => fill(this.rows, this.stands(body), this.marks(body), this.joints(body), this.lamps(body), this.pictures(body)));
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
        const hasSlope = mark.slope !== undefined;
        const slopeLabel = Array.isArray(mark.slope) ? mark.slope.join(', ') : mark.slope;
        const variantTitle = hasSlope
          ? `Which of the looks that the game gives the surface (0–${MOST_CUT_VARIANT} on sloped cubes)`
          : `Which of the looks that the game gives the surface (0–${FIRST_CUT_VARIANT - 1}; ${FIRST_CUT_VARIANT}–${LAST_CUT_VARIANT} reserved for slopes)`;
        const variantField = this.number(`game/${mark.mark}/variant`, variantTitle, mark.variant ?? 0, 1, (variant) => {
          let next = Math.max(0, Math.min(hasSlope ? MOST_CUT_VARIANT : 8191, Math.round(variant ?? 0)));
          if (!hasSlope && next >= FIRST_CUT_VARIANT && next <= LAST_CUT_VARIANT) next = FIRST_CUT_VARIANT - 1;
          put({ variant: next });
        });
        if (hasSlope) variantField.max = String(MOST_CUT_VARIANT);
        return h(
          'div',
          { class: 'as-vk-row' },
          this.chip(mark),
          h('span', { class: 'as-vk-field-name' }, mark.surface),
          this.keyed(check('Held', 'Where these lie against the floor, the wall or the ceiling, the thing is fixed to it', mark.held ?? false, (held) => put({ held })), `game/${mark.mark}/held`),
          this.select(`game/${mark.mark}/turn`, 'How its picture is turned, clockwise from above', TURNS, String(mark.turn ?? 0), (turn) => put({ turn: Number(turn) })),
          h('label', { class: 'as-vk-field' }, 'Look', variantField),
          slopeLabel && h('span', { class: 'as-vk-quiet', title: 'Slope rule set in the legend above' }, `slope: ${slopeLabel}`),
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
    const free = freeName('lamp', body.lamps);
    const add = button('Add a light', 'A light that goes out when its cubes are gone', () => {
      const shines = body.marks[body.marks.length - 1];
      if (shines) this.events.onLamp(free, { marks: [shines.mark] });
    });
    return h('div', { class: 'as-vk-clip' }, h('h4', {}, 'Lights'), lamps.flatMap(([name, lamp]) => this.lamp(body, name, lamp)), add);
  }

  private lamp(body: ModelBody, name: string, lamp: LampSpec): HTMLElement[] {
    const put = (change: Partial<LampSpec>) => this.events.onLamp(name, { ...lamp, ...change });
    const shines = this.toggles(body, `lamp/${name}`, lamp.marks, ['shines', 'does not shine'], (marks, mark) => {
      const { [mark]: _, ...spent } = lamp.spent ?? {};
      put({ marks, spent: some(spent) });
    });
    const color = h('input', { type: 'color', value: lamp.color ?? LAMP.color, title: 'Its colour', 'aria-label': `Colour of ${name}`, 'data-key': `lamp/${name}/color`, onchange: () => put({ color: color.value }) });
    const aim = AIMS.find((one) => one.aim && lamp.aim && one.aim.join() === lamp.aim.join());
    const aims = [...AIMS, ...(lamp.aim && !aim ? [{ value: 'own', label: lamp.aim.join(', ') }] : [])];
    return [
      h('div', { class: 'as-vk-row' }, h('strong', { class: 'as-vk-field-name' }, name), color, button('Remove', `Take ${name} away`, () => this.events.onLamp(name, undefined))),
      h('div', { class: 'as-vk-row' }, h('span', { class: 'as-vk-field-name' }, 'Its cubes'), shines),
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

  private pictures(body: ModelBody): HTMLElement {
    const add = button('Add a picture', 'A label, a painting or a screen over one side of some cubes, which a game may change', () => {
      const shows = body.marks[body.marks.length - 1];
      if (shows) this.events.onPicture(freeName('picture', body.pictures), { side: 'south', marks: [shows.mark] });
    });
    return h('div', { class: 'as-vk-clip' }, h('h4', {}, 'Pictures'), Object.entries(body.pictures ?? {}).flatMap(([name, picture]) => this.picture(body, name, picture)), add);
  }

  private picture(body: ModelBody, name: string, picture: PictureSpec): HTMLElement[] {
    const put = (change: Partial<PictureSpec>) => this.events.onPicture(name, { ...picture, ...change });
    const upright = picture.side !== 'top' && picture.side !== 'under';
    const place = placeOf(body, picture);
    const resolvedShapes = place ? resolveSlopes(body) : undefined;
    const [width, height] = body.grid.size;
    const onSlopedCube = Boolean(
      place &&
        resolvedShapes &&
        place.cubes.some(([x, y, z]) => resolvedShapes[x + width * (y + height * z)] !== 0),
    );
    const text = (field: 'shows' | 'image', title: string, blank: string): HTMLInputElement => {
      const input = h('input', {
        class: 'as-vk-input', value: picture[field] ?? '', placeholder: blank, title, 'aria-label': title, 'data-key': `picture/${name}/${field}`,
        onchange: () => put({ [field]: input.value.trim() || undefined }),
      });
      return input;
    };
    const image = text('image', "An image to show here, from the folder of the model's file", 'no image');
    image.setAttribute('list', this.events.images);
    const part = h('input', {
      class: 'as-vk-input', value: picture.region?.join(', ') ?? '', placeholder: 'all of it', title: 'The part of the image it shows: left, top, width and height in pixels', 'aria-label': `Part of the image of ${name}`, 'data-key': `picture/${name}/region`,
      onchange: () => {
        const given = part.value.split(/[\s,]+/).filter(Boolean).map(Number);
        const sound = given.length === 4 && given.every((edge, at) => Number.isFinite(edge) && edge >= (at > 1 ? 1 : 0));
        if (sound || !given.length) put({ region: sound ? (given as unknown as Region) : undefined });
        else part.value = picture.region?.join(', ') ?? '';
      },
    });
    return [
      h('div', { class: 'as-vk-row' }, h('strong', { class: 'as-vk-field-name' }, name), button('Paint its cubes', 'A mark of its own, to paint just the cubes that show it', () => this.events.onOwn(name)), button('Remove', `Take ${name} away`, () => this.events.onPicture(name, undefined))),
      h('div', { class: 'as-vk-row' }, h('span', { class: 'as-vk-field-name' }, 'Its cubes'), this.toggles(body, `picture/${name}`, picture.marks, ['shows it', 'does not show it'], (marks) => put({ marks }))),
      h(
        'div',
        { class: 'as-vk-row' },
        h('span', { class: 'as-vk-field-name' }, 'It is on'),
        this.select(`picture/${name}/side`, 'The side of the cubes that shows it', FACING, picture.side, (side) => put({ side: side as Side, ...(side === 'top' || side === 'under' ? {} : { turn: undefined }) })),
        // One that a file turns on an upright side is wrong, and taken away here.
        (!upright || Boolean(picture.turn)) && this.select(`picture/${name}/turn`, 'How it is turned by the clock, for whoever looks at it; its upper edge is to the north as it is', TURNS, String(picture.turn ?? 0), (turn) => put({ turn: Number(turn) || undefined })),
        h('span', { class: 'as-vk-quiet' }, place ? `${shapeOf(place).join(' × ')} cubes, to which it is stretched` : 'no cube shows it'),
      ),
      h(
        'div',
        { class: 'as-vk-row' },
        h('label', { class: 'as-vk-field' }, 'shows', text('shows', 'What the game calls the picture', name)),
        h('label', { class: 'as-vk-field' }, 'here', image),
        referenceFor(picture.side, this.events.references()) && button('From the reference', 'The part of the reference art that lies over its cubes', () => this.events.onReference(name)),
      ),
      ...(picture.image ? [h('div', { class: 'as-vk-row' }, h('label', { class: 'as-vk-field' }, 'its part', part), check('Mirror', 'Left to right', picture.flip ?? false, (flip) => put({ flip: flip || undefined })))] : []),
      ...(onSlopedCube ? [h('p', { class: 'as-vk-report bad' }, 'Sloped cubes cannot show a picture: clear the slope on those cubes or pick another mark.')] : []),
    ];
  }

  /** The marks of a body, each on or off. */
  private toggles(body: ModelBody, key: string, marks: string[], [is, isNot]: [string, string], put: (marks: string[], mark: string) => void): HTMLElement[] {
    return body.marks.map(({ mark, surface }) => {
      const on = marks.includes(mark);
      return h(
        'button',
        {
          type: 'button',
          class: 'as-vk-mark',
          title: `${surface} ${on ? is : isNot}`,
          'data-key': `${key}/${mark}`,
          'aria-pressed': String(on),
          style: `background: ${this.events.colorOf(surface)}`,
          onclick: () => put(on ? marks.filter((one) => one !== mark) : [...marks, mark], mark),
        },
        mark,
      );
    });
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

/** `lamp`, `lamp_2` and so on, whichever is not taken. */
function freeName(kind: string, taken: Record<string, unknown> = {}): string {
  for (let at = 1; ; at += 1) {
    const name = at > 1 ? `${kind}_${at}` : kind;
    if (!(name in taken)) return name;
  }
}

const some = (spent: Record<string, string>): Record<string, string> | undefined => (Object.keys(spent).length ? spent : undefined);
