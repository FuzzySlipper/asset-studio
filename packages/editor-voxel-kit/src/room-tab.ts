/** Themes and tilesets: which pieces and surfaces a whole level wears, seen in a few rooms of it. */
import { button, check, fill, h, options, rebuilt } from './dom.js';
import { freeName, isId } from './edits.js';
import type { LabContext, LabTab } from './lab.js';
import { firstSurface, localId, partsOf, setOfKit, type DoorMotion, type PieceChoice, type Placed, type SurfaceSetSpec, type ThemeSpec, type TilesetSpec, type VoxelKitSpec } from './model.js';
import { RoomView, type RoomSource } from './room-view.js';
import { addDefinition, addStyle, putTheme, putTileset, removeDefinition, removeTheme, renameTheme } from './theme-edits.js';
import { DEFAULT_CELL_SIZE, DEFAULT_LAMP_EVERY, ROLES, bareKit, choicesOf, kitOfTileset, piecesFor, setOfTileset, sizesOf, styleOfTileset, themeLook, tilesetLook } from './themes.js';
import type { ViewState } from './view.js';

type Shown = { kind: 'theme'; id: string; kit: Placed<VoxelKitSpec>; theme: ThemeSpec } | { kind: 'tileset'; id: string; tileset: Placed<TilesetSpec> };

/** What a tileset has one piece of, with what the game asks of it. */
const SLOTS: { field: 'corner' | 'edge' | 'pillar' | 'base' | 'top'; label: string; note: string; fits: Parameters<typeof piecesFor>[1] }[] = [
  { field: 'corner', label: 'Corner', note: 'Where two walls meet', fits: 'upright' },
  { field: 'edge', label: 'Outer edge', note: 'Where a wall turns away', fits: 'upright' },
  { field: 'pillar', label: 'Pillar', note: 'Between the bays of a wall', fits: 'upright' },
  { field: 'base', label: 'Base', note: 'Along the floor', fits: 'band' },
  { field: 'top', label: 'Top', note: 'Along the ceiling', fits: 'band' },
];
const DOORS = [
  { field: 'frame', label: 'Frame', note: 'About doors and archways', fits: 'frame' },
  { field: 'leaf', label: 'Leaf', note: 'The door itself', fits: 'leaf' },
  { field: 'lip', label: 'Lip', note: 'Along the edge over an opening without a frame', fits: 'band' },
] as const;
const MOTIONS: DoorMotion[] = ['swing', 'slide', 'lift', 'none'];

export class RoomTab implements LabTab {
  readonly list = h('div', { class: 'as-vk-tab' });
  readonly editor = h('div', { class: 'as-vk-tab' });
  readonly stages: HTMLElement;
  private readonly rooms: RoomView;
  private shown: Shown | null = null;
  /** Metres that halls and rooms of a theme are high; the game's areas say it, not the theme. */
  private high = { hall: 3, room: 4 };
  private all = false;
  private readonly names = h('div', { class: 'as-vk-items' });
  private readonly form = h('div', { class: 'as-vk-form' });

  constructor(private readonly lab: LabContext) {
    this.list.append(
      this.names,
      h(
        'div',
        { class: 'as-vk-row' },
        button('New theme', 'Another look for levels, of the styles of the kit', () => this.newTheme()),
        button('New tileset', 'Walls, floors, doors and corners for maps drawn cell by cell', () => this.newTileset()),
      ),
    );
    this.editor.append(this.form);
    this.rooms = new RoomView(lab, 'There is no theme or tileset to show, or the kit or surfaces it names are not here.');
    this.stages = this.rooms.element;
  }

  show(id: string | null): string | null {
    const all = this.everything();
    const shown = all.find((one) => keyOf(one) === id) ?? all[0] ?? null;
    this.shown = shown;
    const items = (kind: Shown['kind'], title: string, none: string) => {
      const of = all.filter((one) => one.kind === kind);
      return [
        h('h4', {}, title),
        ...of.map((one) => {
          const name = one.kind === 'theme' ? one.theme.name : one.tileset.spec.name;
          return h('button', { type: 'button', class: 'as-vk-item', 'aria-current': String(one === shown), onclick: () => this.lab.open('rooms', keyOf(one)) }, h('span', {}, name ?? one.id, name && name !== one.id && h('small', {}, one.id)));
        }),
        !of.length && h('p', { class: 'as-vk-quiet' }, none),
      ];
    };
    fill(this.names, items('theme', 'Themes', this.lab.kit ? 'This kit has no themes.' : 'Themes are part of a voxel_kit, and this file has none.'), items('tileset', 'Tilesets', 'This file has no tilesets.'));
    rebuilt(this.form, () => fill(this.form, shown ? (shown.kind === 'theme' ? this.themeForm(shown) : this.tilesetForm(shown.tileset)) : []));
    this.rooms.show(shown && this.sourceOf(shown));
    return shown && keyOf(shown);
  }

  setView(view: ViewState): void {
    this.rooms.setView(view);
  }

  setDistance(distance: number | 'fit'): void {
    this.rooms.setDistance(distance);
  }

  key(event: KeyboardEvent): boolean {
    return this.rooms.key(event);
  }

  dispose(): void {
    this.rooms.dispose();
  }

  private everything(): Shown[] {
    const { document, kit } = this.lab;
    return [
      ...Object.entries(kit?.spec.themes ?? {}).map(([id, theme]): Shown => ({ kind: 'theme', id, kit: kit!, theme })),
      ...document.tilesets.map((tileset): Shown => ({ kind: 'tileset', id: tileset.spec.id, tileset })),
    ];
  }

  private sourceOf(shown: Shown): RoomSource | null {
    return shown.kind === 'theme' ? themeSource(shown.kit.spec, setOfKit(this.lab.document, shown.kit.spec)?.spec ?? this.lab.set?.spec ?? null, shown.id, shown.theme, this.high) : tilesetSource(this.lab, shown.tileset.spec);
  }

  // ---- themes ----

  private themeForm({ id, kit, theme }: Shown & { kind: 'theme' }): (Node | false)[] {
    const { lab } = this;
    const put = (change: Partial<ThemeSpec>) => lab.apply(putTheme(lab.document, kit, id, change), `theme/${id}`);
    const surfaces = Object.keys(setOfKit(lab.document, kit.spec)?.spec.surfaces ?? {});
    const styles = Object.keys(kit.spec.styles);
    const roles = Object.keys(theme.roles);
    const added = h('input', { type: 'text', class: 'as-vk-input', list: 'as-vk-roles', placeholder: 'Another role', 'aria-label': 'Another role', 'data-key': 'role+' });
    const add = () => {
      const role = added.value.trim();
      if (!isId(role)) return lab.refuse('A role has small letters, digits and underscores, a letter first.');
      if (theme.roles[role]) return lab.refuse(`The theme has a style for "${role}" already.`);
      if (!styles.length) return lab.refuse('This kit has no styles.');
      put({ roles: { ...theme.roles, [role]: styles.find((style) => style.endsWith(role)) ?? theme.roles.hall ?? styles[0] } });
    };
    return [
      h('div', { class: 'as-vk-row' }, h('h3', {}, theme.name ?? id), ...this.ownRow(id, Object.keys(kit.spec.themes ?? {}), (name) => lab.apply(renameTheme(lab.document, kit, id, name), `theme/${name}`), () => lab.apply(removeTheme(lab.document, kit, id), null))),
      this.nameAndTags(theme.name, theme.tags, id, put),
      h('h4', {}, 'Styles by what a place is for'),
      h(
        'div',
        { class: 'as-vk-slots' },
        roles.flatMap((role) => [
          h('label', { for: `as-vk-role-${role}` }, role),
          pick(`role/${role}`, styles, theme.roles[role], (style) => put({ roles: { ...theme.roles, [role]: style } }), { id: `as-vk-role-${role}` }),
          h(
            'span',
            { class: 'as-vk-row' },
            button('Open', `See and shuffle a wall of ${theme.roles[role]}`, () => lab.open('styles', theme.roles[role])),
            button('×', `No style for ${role}`, () => put({ roles: Object.fromEntries(Object.entries(theme.roles).filter(([one]) => one !== role)) }), 'as-vk-x'),
          ),
        ]),
      ),
      h('datalist', { id: 'as-vk-roles' }, ROLES.filter((role) => !theme.roles[role]).map((role) => h('option', { value: role }))),
      h('div', { class: 'as-vk-row' }, added, button('Add', 'Give it a style', add)),
      h('h4', {}, 'Surfaces'),
      h(
        'div',
        { class: 'as-vk-row' },
        (['walls', 'floors', 'ceilings', 'doors'] as const).map((part) =>
          h('label', { class: 'as-vk-field' }, part[0].toUpperCase() + part.slice(1), pick(`surface/${part}`, surfaces, theme.surfaces?.[part] ?? '', (surface) => put({ surfaces: { ...theme.surfaces, [part]: surface || undefined } }), {}, part === 'walls' ? 'the area says' : 'as the walls')),
        ),
      ),
      h('h4', {}, 'Seen with'),
      h(
        'div',
        { class: 'as-vk-row' },
        (['hall', 'room'] as const).map((part) =>
          h('label', { class: 'as-vk-field' }, part === 'hall' ? 'Halls' : 'Rooms', pick(`high/${part}`, ['2', '2.5', '3', '4', '5', '6'], String(this.high[part]), (metres) => ((this.high = { ...this.high, [part]: Number(metres) }), this.show(`theme/${id}`))), 'm high'),
        ),
      ),
      h('h4', {}, 'Pieces'),
      h(
        'div',
        { class: 'as-vk-parts' },
        [...new Set(Object.values(theme.roles))]
          .filter((style) => kit.spec.styles[style])
          .map((style) => {
            const pieces = [...new Set(partsOf(kit.spec.styles[style]).flatMap((part) => part.pieces.map(({ piece }) => piece)))];
            return h('section', {}, h('h4', {}, `${style} (${roles.filter((role) => theme.roles[role] === style).join(', ')})`), pieces.map((piece) => h('button', { type: 'button', class: 'as-vk-part', title: 'Open this piece', onclick: () => lab.open('pieces', piece) }, piece)));
          }),
      ),
    ];
  }

  private newTheme(): void {
    const { lab } = this;
    const { kit } = lab;
    if (!kit) return lab.refuse('A theme is part of a voxel_kit, and this file has none. Open the file of the kit.');
    const like = this.shown?.kind === 'theme' ? this.shown.theme : null;
    const styles = Object.keys(kit.spec.styles);
    if (!styles.length) return lab.refuse('A theme gives roles to the styles of its kit, and this one has none. Make a tileset, and keep it as a style.');
    const id = freeName(like ? (this.shown as Shown).id : 'theme', kit.spec.themes);
    const named = ROLES.filter((role) => styles.includes(role)).map((role) => [role, role]);
    const theme: ThemeSpec = like ? { ...structuredClone(like), name: undefined } : { roles: named.length ? Object.fromEntries(named) : { hall: styles[0] } };
    lab.apply(putTheme(lab.document, kit, id, JSON.parse(JSON.stringify(theme)) as ThemeSpec), `theme/${id}`);
  }

  // ---- tilesets ----

  private tilesetForm(tileset: Placed<TilesetSpec>): (Node | false | null)[] {
    const { lab } = this;
    const { spec } = tileset;
    const { document } = lab;
    const key = `tileset/${spec.id}`;
    const put = (change: Partial<TilesetSpec>) => lab.apply(putTileset(document, tileset, change), key);
    const kit = kitOfTileset(document, spec)?.spec ?? null;
    const set = setOfTileset(document, spec)?.spec ?? null;
    const sizes = sizesOf(spec, kit);
    const surfaces = Object.keys(set?.surfaces ?? {});
    const fitting = (slot: Parameters<typeof piecesFor>[1]) => (kit ? piecesFor(kit, this.all ? 'any' : slot) : []);
    const number = (field: 'cell_size' | 'height' | 'door_height' | 'wall_thickness' | 'bay', label: string, unit: string, value: number, step: string, title: string) => {
      const input = h('input', {
        type: 'number', class: 'as-vk-number', step, min: '0', value: String(value), title, 'data-key': field,
        onchange: () => {
          const given = Number(input.value);
          put({ [field]: input.value.trim() && Number.isFinite(given) ? given : undefined });
        },
      });
      return h('label', { class: 'as-vk-field', title }, label, input, unit);
    };
    const slot = (name: string, label: string, note: string, slotFits: Parameters<typeof piecesFor>[1], value: string | undefined, take: (piece: string | undefined) => void) => [
      h('label', { title: note }, label),
      pick(name, fitting(slotFits), value ?? '', (piece) => take(piece || undefined), { title: note }, 'none'),
      value && kit?.pieces[value] ? button('Open', `Draw ${value}`, () => lab.open('pieces', value)) : h('span', {}),
    ];
    const weighted = (field: 'wall' | 'floor' | 'ceiling', label: string, note: string, slotFits: Parameters<typeof piecesFor>[1]) => {
      const choices = choicesOf(spec[field]);
      const take = (now: PieceChoice[]) => put({ [field]: now.length === 1 && (now[0].weight ?? 1) === 1 ? now[0].piece : now.length ? now : undefined });
      const rows = choices.flatMap((choice, at) => {
        const weight = h('input', {
          type: 'number', class: 'as-vk-number', min: '0', step: '0.5', value: String(choice.weight ?? 1), title: 'How often it is chosen among the others', 'data-key': `${field}/${at}/weight`,
          onchange: () => (Number(weight.value) > 0 ? take(choices.map((one, i) => (i === at ? { piece: one.piece, ...(Number(weight.value) !== 1 ? { weight: Number(weight.value) } : {}) } : one))) : lab.refuse('A weight is above 0.')),
        });
        return [
          h('label', { title: note }, at ? '' : label),
          pick(`${field}/${at}`, fitting(slotFits), choice.piece, (piece) => take(piece ? choices.map((one, i) => (i === at ? { ...one, piece } : one)) : choices.filter((_, i) => i !== at)), { title: note }, 'none'),
          h('span', { class: 'as-vk-row' }, choices.length > 1 && weight, kit?.pieces[choice.piece] && button('Open', `Draw ${choice.piece}`, () => lab.open('pieces', choice.piece))),
        ];
      });
      const more = pick(`${field}+`, fitting(slotFits).filter((piece) => !choices.some((one) => one.piece === piece)), '', (piece) => piece && take([...choices, { piece }]), { title: note }, choices.length ? 'and another…' : 'none');
      return [...rows, h('label', { title: note }, choices.length ? '' : label), more, h('span', {})];
    };
    const style = styleOfTileset(spec, kit);
    const others = document.tilesets.map((one) => one.spec.id);
    return [
      h('div', { class: 'as-vk-row' }, h('h3', {}, spec.name ?? spec.id), ...this.ownRow(spec.id, others, (name) => lab.apply(putTileset(document, tileset, { id: name }), `tileset/${name}`), () => lab.apply(removeDefinition(document, tileset), null))),
      this.nameAndTags(spec.name, spec.tags, spec.id, put, false),
      h(
        'div',
        { class: 'as-vk-row' },
        h('label', { class: 'as-vk-field' }, 'Kit', pick('kit', this.kitNames(spec.kit), spec.kit ?? '', (name) => put({ kit: name || undefined }), {}, 'none, surfaces alone')),
        h('label', { class: 'as-vk-field' }, 'Surfaces of', pick('surface_set', this.setNames(spec.surface_set), spec.surface_set ?? '', (name) => put({ surface_set: name || undefined }), {}, spec.kit ? "the kit's" : 'none')),
      ),
      spec.kit !== undefined && !kit && h('p', { class: 'as-vk-quiet' }, `The kit ${spec.kit} is not here. Name its file as "surfaces" of this one, or keep the two in one folder.`),
      h('h4', {}, 'Sizes'),
      h(
        'div',
        { class: 'as-vk-row' },
        number('cell_size', 'Cell', 'm', sizes.cellSize, '0.5', 'Metres across a cell of the map'),
        number('height', 'High', 'm', sizes.height, '0.25', 'Metres from the floor to the ceiling'),
        number('door_height', 'Doors', 'm', Math.round((sizes.doorHeight * sizes.cellSize * 100) / sizes.resolution) / 100, '0.25', 'Metres from the floor to the top of a doorway'),
        number('wall_thickness', 'Walls', 'cubes', sizes.thickness, '1', 'How far a wall stands into the cells on both sides of it'),
        kit && number('bay', 'Bays', 'cells', spec.bay ?? 0, '0.5', 'About so many cells from pillar to pillar; 0 for none'),
      ),
      h('h4', {}, 'Surfaces'),
      h(
        'div',
        { class: 'as-vk-slots two' },
        (['wall', 'floor', 'ceiling', 'door', 'jamb', 'inside'] as const).flatMap((part) => [
          h('label', {}, { wall: 'Walls', floor: 'Floor', ceiling: 'Ceiling', door: 'Doors', jamb: 'Jambs', inside: 'Inside of walls' }[part]),
          pick(`surface/${part}`, surfaces, spec.surfaces?.[part] ?? '', (surface) => put({ surfaces: { ...spec.surfaces, [part]: surface || undefined } }), {}, part === 'wall' ? (set ? firstSurface(set) : 'none') : 'as the walls'),
          h('span', { class: 'as-vk-quiet' }, reliefNote(set, spec.surfaces?.[part])),
        ]),
      ),
      h('h4', {}, 'Pieces'),
      kit
        ? h(
            'div',
            { class: 'as-vk-slots' },
            weighted('wall', 'Walls', 'Panels that fill the walls', 'panel'),
            slot('door/frame', DOORS[0].label, DOORS[0].note, DOORS[0].fits, spec.door?.frame, (piece) => put({ door: { ...spec.door, frame: piece } })),
            slot('door/leaf', DOORS[1].label, DOORS[1].note, DOORS[1].fits, spec.door?.leaf, (piece) => put({ door: { ...spec.door, leaf: piece } })),
            slot('door/lip', DOORS[2].label, DOORS[2].note, DOORS[2].fits, spec.door?.lip, (piece) => put({ door: { ...spec.door, lip: piece } })),
            weighted('floor', 'Floor', 'Tiles of one cell', 'tile'),
            weighted('ceiling', 'Ceiling', 'Tiles of one cell', 'tile'),
            SLOTS.flatMap(({ field, label, note, fits: slotFits }) => slot(field, label, note, slotFits, spec[field], (piece) => put({ [field]: piece }))),
            slot('lamp', 'Ceiling lamp', 'A tile that shines, one in so many cells each way', 'lamp', spec.lamp?.piece, (piece) => put({ lamp: piece ? { ...spec.lamp, piece } : undefined })),
          )
        : h('p', { class: 'as-vk-quiet' }, 'Without a kit its walls are flat, with the relief of their surfaces.'),
      h(
        'div',
        { class: 'as-vk-row' },
        spec.lamp && h('label', { class: 'as-vk-field' }, 'A lamp every', pick('every', ['1', '2', '3', '4', '5', '6', '8'], String(spec.lamp.every ?? DEFAULT_LAMP_EVERY), (every) => put({ lamp: { ...spec.lamp!, every: Number(every) } })), 'cells'),
        h('label', { class: 'as-vk-field' }, 'Doors', pick('door_motion', MOTIONS, spec.door_motion ?? spec.door?.motion ?? 'swing', (motion) => put({ door_motion: motion as DoorMotion }))),
        kit && check('Any piece', 'Offer pieces that do not fit the slot too', this.all, (on) => ((this.all = on), this.show(key))),
        style && this.lab.kit?.spec.id === kit?.id && button('Keep as a style', 'Add it to the styles of the kit, for themes to use', () => this.keepStyle(spec, style)),
      ),
    ];
  }

  private keepStyle(spec: TilesetSpec, style: NonNullable<ReturnType<typeof styleOfTileset>>): void {
    const { lab } = this;
    const id = freeName(spec.id, lab.kit!.spec.styles);
    lab.apply(addStyle(lab.document, lab.kit!, id, style), `tileset/${spec.id}`);
    lab.open('styles', id);
  }

  private newTileset(): void {
    const { lab } = this;
    const { document } = lab;
    const like = this.shown?.kind === 'tileset' ? this.shown.tileset : null;
    const kit = lab.kit ?? document.allKits[0] ?? null;
    const set = kit ? setOfKit(document, kit.spec) : lab.set;
    if (!kit && !set) return lab.refuse('A tileset needs a kit or a surface set, and there is none here.');
    const taken = Object.fromEntries(document.tilesets.map((one) => [one.spec.id, true]));
    const id = freeName(like?.spec.id ?? 'tileset', taken);
    const wall = set ? firstSurface(set.spec) : undefined;
    const spec: TilesetSpec = like
      ? { ...structuredClone(like.spec), id, name: `${like.spec.name ?? like.spec.id} 2` }
      : {
          type: 'voxel_tileset',
          id,
          name: 'New tileset',
          ...(kit ? { kit: this.kitNames()[document.allKits.indexOf(kit)] } : { surface_set: set!.spec.id }),
          cell_size: DEFAULT_CELL_SIZE,
          height: DEFAULT_CELL_SIZE,
          ...(wall ? { surfaces: { wall } } : {}),
          ...(kit && piecesFor(kit.spec, 'panel')[0] ? { wall: piecesFor(kit.spec, 'panel')[0] } : {}),
        };
    lab.apply(addDefinition(document, JSON.parse(JSON.stringify(spec)) as TilesetSpec, like ?? undefined), `tileset/${id}`);
  }

  // ---- both ----

  /** Kits as this file would name them: those of others as it does already, if it does. */
  private kitNames(given?: string): string[] {
    const { document } = this.lab;
    const used = [given, ...document.tilesets.map((one) => one.spec.kit)].filter((name): name is string => Boolean(name));
    return withGiven(document.allKits.map((kit) => used.find((name) => localId(name) === kit.spec.id) ?? kit.spec.id), given);
  }

  private setNames(given?: string): string[] {
    const { document } = this.lab;
    const used = [given, ...document.allKits.map((kit) => kit.spec.surfaces), ...document.tilesets.map((one) => one.spec.surface_set)].filter((name): name is string => Boolean(name));
    return withGiven(document.sets.map((set) => used.find((name) => localId(name) === set.spec.id) ?? set.spec.id), given);
  }

  private ownRow(id: string, taken: string[], rename: (name: string) => void, remove: () => void): Node[] {
    const input = h('input', {
      type: 'text', class: 'as-vk-input', value: id, title: 'Its id', 'aria-label': 'Its id', 'data-key': 'id',
      onchange: () => {
        const name = input.value.trim();
        if (name === id) return;
        const refused = !isId(name) ? 'A name has small letters, digits and underscores, a letter first.' : taken.includes(name) ? `There is a "${name}" already.` : null;
        if (!refused) return rename(name);
        input.value = id;
        this.lab.refuse(refused);
      },
    });
    return [input, button('Remove', 'Take it out of the file (Ctrl+Z brings it back)', remove)];
  }

  private nameAndTags(name: string | undefined, tags: string[] | undefined, id: string, put: (change: { name?: string; tags?: string[] }) => void, optional = true): HTMLElement {
    const nameField = h('input', { type: 'text', class: 'as-vk-input', value: name ?? '', placeholder: id, 'data-key': 'name', onchange: () => put({ name: nameField.value.trim() || (optional ? undefined : id) }) });
    return h('div', { class: 'as-vk-row' }, h('label', { class: 'as-vk-field' }, 'Name', nameField), tagField(tags, `${id} is one always`, (now) => put({ tags: now }), (message) => this.lab.refuse(message)));
  }
}

const keyOf = (one: Shown): string => `${one.kind}/${one.id}`;
const withGiven = (names: string[], given?: string): string[] => (given && !names.includes(given) ? [...names, given] : names);

function reliefNote(set: SurfaceSetSpec | null, surface: string | undefined): string {
  const relief = surface ? set?.surfaces[surface]?.relief : undefined;
  return relief === undefined ? '' : `relief ${typeof relief === 'string' ? relief : 'of its own'}`;
}

/** Tags parted by commas or spaces. */
export function tagField(tags: string[] | undefined, title: string, put: (tags: string[] | undefined) => void, refuse: (message: string) => void): HTMLElement {
  const text = (tags ?? []).join(', ');
  const input = h('input', {
    type: 'text', class: 'as-vk-input as-vk-tags', value: text, placeholder: 'lab, tech', title, 'data-key': 'tags',
    onchange: () => {
      const now = [...new Set(input.value.split(/[\s,]+/).filter(Boolean))];
      const bad = now.find((tag) => !isId(tag));
      if (!bad) return put(now.length ? now : undefined);
      input.value = text;
      refuse(`"${bad}" is no tag: small letters, digits and underscores, a letter first.`);
    },
  });
  return h('label', { class: 'as-vk-field' }, 'Tags', input);
}

/** A choice of names, with one that is not among them kept. `none` is what an empty one means. */
export function pick(key: string, names: readonly string[], value: string, take: (name: string) => void, properties: Record<string, unknown> = {}, none?: string): HTMLSelectElement {
  const select = h('select', { class: 'as-vk-select', 'data-key': key, ...properties, onchange: () => take(select.value) });
  const all = value && !names.includes(value) ? [value, ...names] : names;
  options(select, [...(none === undefined ? [] : [{ value: '', label: none }]), ...all], value);
  return select;
}

/** Rooms of a theme. Heights are in metres, which a theme leaves to the area. */
export function themeSource(kit: VoxelKitSpec, set: SurfaceSetSpec | null, id: string, theme: ThemeSpec, high = { hall: 3, room: 4 }): RoomSource | null {
  if (!set) return null;
  const resolution = kit.resolution ?? 16;
  return {
    key: `theme/${id}`,
    kit,
    set,
    look: (roles, solid) => themeLook(kit, set, theme, roles, solid, Math.round((roles.includes('atrium') ? high.room : high.hall) * resolution)),
    cellMetres: 1,
    thickness: 1,
    plan: 'wide',
  };
}

/** Rooms of a tileset, at the size of its kit's pieces: the game draws each of their cubes as more at a finer resolution. */
export function tilesetSource(lab: Pick<LabContext, 'document'>, spec: TilesetSpec): RoomSource | null {
  const set = setOfTileset(lab.document, spec)?.spec;
  if (!set) return null;
  const kit = kitOfTileset(lab.document, spec)?.spec ?? bareKit(set, spec.resolution);
  const finer = Math.max(1, (spec.resolution ?? kit.resolution ?? 16) / (kit.resolution ?? 16));
  const plain = { ...spec, resolution: undefined, ...(spec.wall_thickness === undefined ? {} : { wall_thickness: Math.round(spec.wall_thickness / finer) }) };
  const sizes = sizesOf(plain, kit);
  const look = tilesetLook(plain, spec.kit ? kit : null, set);
  return { key: `tileset/${spec.id}`, kit, set, look: () => look, cellMetres: sizes.cellSize, thickness: sizes.thickness, plan: sizes.cellSize < 2 ? 'wide' : 'grid' };
}
