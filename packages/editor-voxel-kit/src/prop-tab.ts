/** Prop sets: what generators may put into rooms, with tags, places and whether it breaks, seen in a room of a theme. */
import { button, check, fill, h, options, rebuilt } from './dom.js';
import { freeName, isId } from './edits.js';
import type { LabContext, LabTab } from './lab.js';
import { setOfKit, writtenIn, type Anchor, type Placed, type PropSetSpec, type PropSpec, type PropYaw } from './model.js';
import { ANCHORS, bodyOfProp, furnish, madeOf, meshId, modelOfProp, placeOfProp, standFor, thingOf, type Furnished } from './props.js';
import { pick, tagField, themeSource, tilesetSource } from './room-tab.js';
import { RoomView, type RoomSource } from './room-view.js';
import type { RoomPlan, RoomScene } from './rooms.js';
import type { SceneThing } from './scenes.js';
import { addDefinition, putProp, putPropSet, removeProp, renameProp } from './theme-edits.js';
import { UNIVERSAL, fits, tagsOf } from './themes.js';
import type { ViewState } from './view.js';

/** Somewhere to see props in, with what fits it. */
interface Where {
  key: string;
  label: string;
  tags: string[];
  source: RoomSource | null;
}

const YAWS: { value: PropYaw; label: string }[] = [
  { value: 'any', label: 'any way' },
  { value: 'quarter', label: 'by quarter turns' },
  { value: 'wall', label: 'its back to the wall' },
];

export class PropTab implements LabTab {
  readonly list = h('div', { class: 'as-vk-tab' });
  readonly editor = h('div', { class: 'as-vk-tab' });
  readonly stages: HTMLElement;
  private readonly rooms: RoomView;
  private set: Placed<PropSetSpec> | null = null;
  private id: string | null = null;
  private where: string | null = null;
  private furnished = false;
  private wanted = '';
  private exporting = false;

  private readonly sets = h('select', { class: 'as-vk-select', title: 'Prop set', onchange: () => this.lab.open('props', this.sets.value) });
  private readonly filter = h('select', { class: 'as-vk-select', title: 'Only what goes with', onchange: () => ((this.wanted = this.filter.value), this.listNames()) });
  private readonly names = h('div', { class: 'as-vk-items' });
  private readonly models = h('select', { class: 'as-vk-select', 'aria-label': 'What to add' });
  private readonly form = h('div', { class: 'as-vk-form' });
  private readonly places = h('select', { class: 'as-vk-select', title: 'Whose rooms it is seen in', onchange: () => ((this.where = this.places.value), this.stage()) });
  private readonly fitted = h('span', { class: 'as-vk-quiet' });

  constructor(private readonly lab: LabContext) {
    this.list.append(
      h('div', { class: 'as-vk-row' }, this.sets, this.filter),
      this.names,
      h('div', { class: 'as-vk-row' }, button('Add', 'Put a model or a box of its own into the set', () => this.add()), this.models),
      h('div', { class: 'as-vk-row' }, button('New set', 'Another prop set in this file', () => this.newSet())),
    );
    this.editor.append(this.form);
    this.rooms = new RoomView(lab, 'No theme or tileset is here to show rooms of. Name the file of a kit as "surfaces" of this one.');
    this.stages = h(
      'div',
      { class: 'as-vk-tab' },
      h(
        'div',
        { class: 'as-vk-row' },
        h('label', { class: 'as-vk-field' }, 'In rooms of', this.places),
        check('Furnish', 'With all of the set that goes with the rooms, by weight, spacing and clearance. The game places by its own rules.', false, (on) => ((this.furnished = on), this.stage())),
        this.fitted,
      ),
      this.rooms.element,
    );
  }

  /** `id` is of a set, or `<set>/<prop>`. */
  show(id: string | null): string | null {
    const { propSets } = this.lab.document;
    const [setId, prop] = (id ?? '').split('/');
    this.set = propSets.find((one) => one.spec.id === setId) ?? (id === null ? propSets.find((one) => one.spec.id === this.set?.spec.id) : null) ?? propSets[0] ?? null;
    const names = Object.keys(this.set?.spec.props ?? {});
    this.id = prop && names.includes(prop) ? prop : (names[0] ?? null);
    options(this.sets, propSets.map((one) => ({ value: one.spec.id, label: one.spec.name ?? one.spec.id })), this.set?.spec.id ?? '');
    this.sets.hidden = propSets.length < 2;
    const known = this.allTags();
    if (this.wanted && !known.includes(this.wanted)) this.wanted = '';
    options(this.filter, [{ value: '', label: 'All tags' }, ...known], this.wanted);
    this.listNames();
    this.listModels();
    rebuilt(this.form, () => fill(this.form, this.fields()));
    this.stage();
    return this.set && (this.id ? `${this.set.spec.id}/${this.id}` : this.set.spec.id);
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

  // ---- the list ----

  private allTags(): string[] {
    const own = Object.values(this.set?.spec.props ?? {}).flatMap((prop) => prop.tags ?? []);
    return [...new Set([UNIVERSAL, ...own, ...this.wheres().flatMap((one) => one.tags)])].sort();
  }

  private listNames(): void {
    const { set } = this;
    const props = Object.entries(set?.spec.props ?? {}).filter(([, prop]) => !this.wanted || fits(prop, [this.wanted]));
    fill(
      this.names,
      props.map(([id, prop]) =>
        h(
          'button',
          { type: 'button', class: 'as-vk-item', 'aria-current': String(id === this.id), onclick: () => this.lab.open('props', `${set!.spec.id}/${id}`) },
          h('span', {}, prop.name ?? id, h('small', {}, [prop.breakable && 'breaks', prop.anchor ?? 'floor', (prop.tags?.length ? prop.tags : [UNIVERSAL]).join(', ')].filter(Boolean).join(' · '))),
        ),
      ),
      !props.length && h('p', { class: 'as-vk-quiet' }, !set ? 'This file has no prop set.' : this.wanted ? `Nothing of this set goes with ${this.wanted}.` : 'This set is empty.'),
    );
  }

  /** What may be added: models that the set has not, and a box to draw from. */
  private listModels(): void {
    const { allModels } = this.lab.document;
    const used = new Set(Object.values(this.set?.spec.props ?? {}).map((prop) => modelOfProp(this.lab.document, prop)?.spec.id));
    const free = allModels.map((model) => model.spec).filter((model) => !used.has(model.id));
    options(this.models, [...free.map((model) => ({ value: model.id, label: model.name ?? model.id })), { value: '', label: 'New boxes' }], free[0]?.id ?? '');
  }

  private newSet(): void {
    const { lab } = this;
    const { document } = lab;
    const file = document.files[0].path.split('/').pop()?.replace(/\.json$/, '') ?? '';
    const id = freeName(isId(file) ? file : 'props', Object.fromEntries([...document.propSets, ...document.models, ...document.kits, ...document.sets].map((one) => [one.spec.id, true])));
    const surfaces = document.models[0]?.spec.surfaces ?? document.kits[0]?.spec.surfaces ?? lab.set?.spec.id;
    const spec: PropSetSpec = { type: 'prop_set', id, name: 'New props', ...(surfaces ? { surfaces } : {}), props: {} };
    lab.apply(addDefinition(document, spec), id);
  }

  private add(): void {
    const { lab, set } = this;
    if (!set) return this.newSet();
    const model = lab.document.allModels.find((one) => one.spec.id === this.models.value)?.spec;
    const id = freeName(model?.id ?? 'crate', set.spec.props);
    const surface = Object.keys(lab.set?.spec.surfaces ?? {})[0] ?? 'main';
    const prop: PropSpec = model
      ? { ...(model.name ? { name: model.name } : {}), ...(model.stands === 'wall' ? { anchor: 'wall' } : model.stands === 'ceiling' ? { anchor: 'ceiling' } : {}), mesh: meshId(model.id) }
      : { shapes: [{ min: [-0.375, -0.375, 0], max: [0.375, 0.375, 0.75], surface }] };
    lab.apply(putProp(lab.document, set, id, prop), `${set.spec.id}/${id}`);
  }

  // ---- one prop ----

  private fields(): (Node | false | null)[] {
    const { lab, set, id } = this;
    if (!set) return [h('p', { class: 'as-vk-quiet' }, 'A prop set lists what generators may put into rooms: pickups, crates and furniture, with tags for the themes each goes with.')];
    const { document } = lab;
    const { spec } = set;
    const name = h('input', { type: 'text', class: 'as-vk-input', value: spec.name ?? '', placeholder: spec.id, 'data-key': 'set/name', onchange: () => lab.apply(putPropSet(document, set, { name: name.value.trim() || spec.id })) });
    const needsExport = lab.exportNeeded(spec.id);
    const busyExport = this.exporting || lab.exporting;
    const exportBtn = lab.exportProps
      ? h(
          'button',
          {
            type: 'button',
            class: `as-vk-btn as-vk-export-btn${needsExport && !busyExport ? ' needs-export' : ''}`,
            disabled: busyExport,
            title: needsExport
              ? 'Source changes were saved since the last export — pack cubes and meshes and write them with the set into the module'
              : 'Pack its cubes and meshes, and write them with the set into the module',
            onclick: () => void this.export(),
          },
          busyExport ? 'Exporting…' : 'Export to the game',
          needsExport && !busyExport && h('span', { class: 'as-vk-export-badge' }, 'Export needed'),
        )
      : null;
    const head = [
      h(
        'div',
        { class: 'as-vk-row' },
        h('label', { class: 'as-vk-field' }, 'Set', name),
        exportBtn,
      ),
    ];
    const prop = id === null ? undefined : spec.props[id];
    if (!prop || id === null) return [...head, h('p', { class: 'as-vk-quiet' }, 'Add a model of this file, or boxes to draw.')];
    const key = `${spec.id}/${id}`;
    const put = (change: Partial<PropSpec>) => lab.apply(putProp(document, set, id, change), key);
    const made = madeOf(prop);
    const model = modelOfProp(document, prop);
    const heir = writtenIn(set, 'props', id) !== set;
    const own = h('input', {
      type: 'text', class: 'as-vk-input', value: id, title: 'Its id', 'aria-label': 'Its id', 'data-key': 'id',
      onchange: () => {
        const now = own.value.trim();
        if (now === id) return;
        const refused = !isId(now) ? 'A name has small letters, digits and underscores, a letter first.' : spec.props[now] ? `There is a "${now}" already.` : null;
        if (!refused) return lab.apply(renameProp(document, set, id, now), `${spec.id}/${now}`);
        own.value = id;
        lab.refuse(refused);
      },
    });
    const text = (field: 'name' | 'on_break', label: string, title: string, holder = '') => {
      const input = h('input', { type: 'text', class: 'as-vk-input', value: prop[field] ?? '', title, placeholder: holder, 'data-key': field, onchange: () => put({ [field]: input.value.trim() || undefined }) });
      return h('label', { class: 'as-vk-field', title }, label, input);
    };
    const number = (field: string, label: string, title: string, value: number, usual: number, least: number, step: number, take: (value: number | undefined) => void) => {
      const input = h('input', {
        type: 'number', class: 'as-vk-number', min: String(least), step: String(step), value: String(value), title, 'data-key': field,
        onchange: () => {
          const given = input.value.trim() ? Number(input.value) : usual;
          if (!Number.isFinite(given) || given < least) {
            input.value = String(value);
            return lab.refuse(`${label} is at least ${least}.`);
          }
          take(given === usual ? undefined : given);
        },
      });
      return h('label', { class: 'as-vk-field', title }, label, input);
    };
    const [east, south] = prop.footprint ?? [1, 1];
    const size = (at: 0 | 1) => (value: number | undefined) => {
      const now: [number, number] = [east, south];
      now[at] = value ?? 1;
      put({ footprint: now[0] === 1 && now[1] === 1 ? undefined : now });
    };
    const goes = this.wheres().filter((one) => fits(prop, one.tags));
    return [
      ...head,
      h('div', { class: 'as-vk-row' }, h('h3', {}, prop.name ?? id), own, button('Remove', 'Take it out of the set (Ctrl+Z brings it back)', () => lab.apply(removeProp(document, set, id), spec.id))),
      heir && h('p', { class: 'as-vk-quiet' }, `This set has it from ${writtenIn(set, 'props', id).spec.id}.`),
      h('div', { class: 'as-vk-row' }, text('name', 'Name', 'What the game calls it', id), tagField(prop.tags, `Themes and kinds of rooms it goes with. Without any, or with ${UNIVERSAL}, it goes with all.`, (tags) => put({ tags }), (message) => lab.refuse(message))),
      h('p', { class: 'as-vk-quiet' }, goes.length ? `Goes with ${goes.map((one) => one.label).join(', ')}.` : 'Goes with none of the themes and tilesets here.'),
      h('h4', {}, 'Made of'),
      h(
        'div',
        { class: 'as-vk-row' },
        made === 'shapes'
          ? [h('span', {}, `${prop.shapes!.length} boxes`), button('Draw', 'Work on its boxes', () => lab.open('models', key))]
          : [
              pick('made', ['object', 'mesh'], made ?? 'mesh', (now) => this.remake(put, prop, now as 'object' | 'mesh')),
              h('span', { class: model ? '' : 'as-vk-quiet' }, model ? (model.spec.name ?? model.spec.id) : `${prop.object ?? prop.mesh}, which is not made here`),
              model && model.file === 0 && button('Draw', 'Work on the model', () => lab.open('models', model.spec.id)),
            ],
      ),
      h('p', { class: 'as-vk-quiet' }, { shapes: 'Boxes that are part of the level.', object: 'An object of cubes with relief, that can break, burn and be pushed.', mesh: 'One mesh in a GLB, as for a pickup. It does not break.', none: 'Nothing yet.' }[made ?? 'none']),
      h(
        'div',
        { class: 'as-vk-row' },
        check('Breakable', 'Whether shots and blows break it', prop.breakable === true, (on) => {
          if (on && made === 'mesh') {
            if (!model) return lab.refuse('A mesh is one piece. To break, it has to be made of cubes here.'), lab.open('props', key);
            return put({ breakable: true, mesh: undefined, object: model.spec.id });
          }
          put({ breakable: on || undefined });
        }),
        prop.breakable === true && text('on_break', 'Then', 'The event that happens when it breaks', 'event'),
      ),
      h('h4', {}, 'Place'),
      h(
        'div',
        { class: 'as-vk-row' },
        h('label', { class: 'as-vk-field' }, 'Stands at', pick('anchor', ANCHORS, prop.anchor ?? 'floor', (anchor) => put({ anchor: anchor === 'floor' ? undefined : (anchor as Anchor) }))),
        h('label', { class: 'as-vk-field' }, 'Turned', yawField(prop, (yaw) => put({ yaw }))),
      ),
      h(
        'div',
        { class: 'as-vk-row' },
        number('footprint/0', 'Cells wide', 'Cells from side to side, seen with its back to the wall', east, 1, 1, 1, size(0)),
        number('footprint/1', 'deep', 'Cells from its back to its front', south, 1, 1, 1, size(1)),
        number('clearance', 'Free about it', 'Cells that stay free all about it', prop.clearance ?? 0, 0, 0, 1, (clearance) => put({ clearance })),
        number('spacing', 'To the next', 'Cells to the next of its kind', prop.spacing ?? 0, 0, 0, 1, (spacing) => put({ spacing })),
        number('weight', 'Weight', 'How often it is chosen among the others', prop.weight ?? 1, 1, 0, 0.5, (weight) => put({ weight })),
      ),
      this.sizeNote(prop, id),
    ];
  }

  private remake(put: (change: Partial<PropSpec>) => void, prop: PropSpec, made: 'object' | 'mesh'): void {
    const model = modelOfProp(this.lab.document, prop);
    const asset = model?.spec.id ?? prop.object ?? prop.mesh ?? '';
    if (made === 'object') put({ object: asset, mesh: undefined, scale: undefined });
    else put({ mesh: model ? meshId(asset) : asset, object: undefined, materials: undefined, breakable: undefined, on_break: undefined });
  }

  /** Whether it is larger than the cells it says it covers. */
  private sizeNote(prop: PropSpec, id: string): HTMLElement | null {
    const made = bodyOfProp(this.lab.document, this.set!.spec, id);
    if (!made) return null;
    const { grid, cube } = made.body;
    const [low, high]: [number[], number[]] = [[Infinity, Infinity, Infinity], [0, 0, 0]];
    grid.cells.forEach((slot, at) => {
      if (!slot) return;
      const place = [at % grid.size[0], Math.floor(at / grid.size[0]) % grid.size[1], Math.floor(at / (grid.size[0] * grid.size[1]))];
      place.forEach((edge, axis) => ((low[axis] = Math.min(low[axis], edge)), (high[axis] = Math.max(high[axis], edge + 1))));
    });
    if (!Number.isFinite(low[0])) return null;
    const [wide, tall, deep] = high.map((edge, axis) => (edge - low[axis]) * cube);
    const [east, south] = prop.footprint ?? [1, 1];
    const metres = this.current()?.source?.cellMetres ?? 1;
    const over = wide > east * metres + 1e-6 || deep > south * metres + 1e-6;
    return h('p', { class: over ? 'as-vk-warn' : 'as-vk-quiet' }, `It is ${[wide, deep, tall].map((edge) => Number(edge.toFixed(2))).join(' × ')} m${over ? `, which is more than its ${east} × ${south} cells of ${metres} m` : ''}.`);
  }

  // ---- rooms ----

  private wheres(): Where[] {
    const { document } = this.lab;
    return [
      ...document.allKits.flatMap((kit) =>
        Object.entries(kit.spec.themes ?? {}).map(([id, theme]): Where => ({ key: `theme/${kit.spec.id}/${id}`, label: theme.name ?? id, tags: tagsOf(id, theme.tags), source: themeSource(kit.spec, setOfKit(document, kit.spec)?.spec ?? null, id, theme) })),
      ),
      ...document.allTilesets.map(({ spec }): Where => ({ key: `tileset/${spec.id}`, label: spec.name ?? spec.id, tags: tagsOf(spec.id, spec.tags), source: tilesetSource(this.lab, spec) })),
    ];
  }

  private current(): Where | null {
    const all = this.wheres();
    const prop = this.id === null ? undefined : this.set?.spec.props[this.id];
    return all.find((one) => one.key === this.where) ?? all.find((one) => one.source && prop && fits(prop, one.tags)) ?? all.find((one) => one.source) ?? null;
  }

  private stage(): void {
    const where = this.current();
    options(this.places, this.wheres().map(({ key, label }) => ({ value: key, label })), where?.key ?? '');
    const { set, id } = this;
    const prop = id === null ? undefined : set?.spec.props[id];
    this.fitted.textContent = where && prop && !fits(prop, where.tags) ? `${prop.name ?? id} does not go with ${where.label}.` : '';
    const about = (plan: RoomPlan) => (prop ? standFor(plan, prop) : null);
    this.rooms.show(where?.source ? { ...where.source, key: `${where.key} ${set?.spec.id}/${id} ${prop?.anchor}`, about, things: (scene, plan) => this.things(scene, plan, where) } : null);
  }

  private things(scene: RoomScene, plan: RoomPlan, where: Where): SceneThing[] {
    const { set, id } = this;
    if (!set || !where.source) return [];
    const { document } = this.lab;
    const prop = id === null ? undefined : set.spec.props[id];
    const stand = prop && standFor(plan, prop);
    const first: Furnished | undefined = id !== null && stand ? { id, stand } : undefined;
    const all = this.furnished ? furnish(plan, set.spec, where.tags, this.rooms.shuffle, first) : first ? [first] : [];
    const { source } = where;
    return all.flatMap((one): SceneThing[] => {
      const thing = thingOf(document, set.spec, one.id, this.lab.view.worn, source.cellMetres);
      if (!thing) return [];
      const zone = plan.rows[one.stand.at[1]][one.stand.at[0]];
      const { height } = source.look(plan.zones[zone], false);
      return [{ scene: thing.scene, set: thing.set, ...placeOfProp(scene, set.spec.props[one.id], thing.body, one.stand, height, source.thickness) }];
    });
  }

  private async export(): Promise<void> {
    const { lab, set } = this;
    if (!lab.exportProps || !set || this.exporting) return;
    this.exporting = true;
    this.show(this.id && `${set.spec.id}/${this.id}`);
    try {
      lab.tell(await lab.exportProps(set.spec.id));
    } catch (error) {
      lab.refuse(`Not exported: ${error instanceof Error ? error.message : String(error)}`);
    }
    this.exporting = false;
    if (!this.editor.hidden) this.show(this.id && `${set.spec.id}/${this.id}`);
  }
}

function yawField(prop: PropSpec, put: (yaw: PropYaw | undefined) => void): HTMLSelectElement {
  const select = h('select', { class: 'as-vk-select', 'data-key': 'yaw', onchange: () => put((select.value || undefined) as PropYaw | undefined) });
  options(select, [{ value: '', label: 'as the game likes' }, ...YAWS], prop.yaw ?? '');
  return select;
}
