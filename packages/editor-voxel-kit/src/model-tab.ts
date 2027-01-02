/** Models and props: cubes sculpted in 3D or drawn layer by layer, seen on the ground and as the GLB they export to. */
import type { PixelPicture } from './bake.js';
import { SurfaceColors, imagesOf, picturesOf, pixelReader } from './colors.js';
import { button, check, coalesced, download, fill, groupedOptions, h, options, rebuilt, segmented } from './dom.js';
import { freeName, isId } from './edits.js';
import { GamePanel } from './game-panel.js';
import { imageList } from './image-list.js';
import type { Size3, VoxelGrid } from './grid.js';
import { printJson } from './json-text.js';
import type { LabContext, LabTab } from './lab.js';
import { DEFAULT_RESOLUTION, localId, type KitFile, type Placed, type SurfaceSetSpec } from './model.js';
import { addModel, addShape, modelFile, putBody, putBoxes, putCubes, putField, putMark, putNamed, putPart, relativePath, removeModel, removeShape, renameModel } from './model-edits.js';
import { modelGlb, type ModelGlb } from './model-glb.js';
import { BoxPanel, ExportPanel, MotionPanel, toldOf, type ExportEvents } from './model-panels.js';
import { fittings } from './motions.js';
import { effectiveColor, muddied } from './palette.js';
import { meanOf } from './matcher.js';
import { pictureFromReference, referenceFor } from './picture-cut.js';
import { OverlayPanel } from './overlay-panel.js';
import { overlaysOf, soundOverlays } from './overlays.js';
import { ReferencePanel } from './reference-panel.js';
import { soundReferences } from './references.js';
import { GridPainter } from './painter.js';
import type { Symmetry } from './picture.js';
import { modelScene } from './scenes.js';
import { SLICE_AXES, alongSide, cutAway, pick, reached, sameCells, sculpted, sliceCube, sliceSize, type CubeRange, type SculptAction, type SculptReach, type SculptTool, type SliceAxis } from './sculpt.js';
import { MOST_CUT_VARIANT, SLOPE_GROUPS, canonicalSlopeInput, resolveSlopes, type SlopeSpec } from './slopes.js';
import type { Outline, Ray, VoxelStage } from './stage.js';
import { findSubject, setNamed } from './subject.js';
import { paintTools } from './tools.js';
import { StageRow, type ViewState } from './view.js';
import { importVox } from './vox.js';
import {
  BODY,
  DEFAULT_CUBE,
  HALF_CUBE,
  MAX_MODEL,
  besideFile,
  boundsOf,
  boxesForChange,
  cubesOfBox,
  freeMark,
  groundOf,
  halved,
  indexOf,
  namedMarks,
  mirroredCubes,
  modelOfBody,
  onCubes,
  padded,
  readBoxes,
  readModel,
  resizeBody,
  resized,
  resolutionFor,
  roomFor,
  standing,
  symmetryFor,
  unpadded,
  writeBoxes,
  type BoxSpec,
  type CubeHit,
  type LegendEntry,
  type Mark,
  type ModelBody,
  type ModelSymmetry,
  type PlacedShape,
  type VoxelModelSpec,
} from './voxel-model.js';

/** Free cubes about what is worked on, to build into. */
const ROOM = 8;

const ACTIONS: { id: SculptAction; label: string; key: string; title: string }[] = [
  { id: 'add', label: 'Add', key: 'a', title: 'Put cubes on the side under the pointer (A)' },
  { id: 'remove', label: 'Carve', key: 'd', title: 'Take cubes away (D)' },
  { id: 'paint', label: 'Paint', key: 'p', title: 'Give cubes another surface (P)' },
  { id: 'pick', label: 'Pick', key: 'i', title: 'Click a cube to paint with what it is of (I, or Alt and a click)' },
  { id: 'select', label: 'Select', key: 'v', title: 'Choose the box a cube is of (V)' },
];
const REACHES: { id: SculptReach; label: string; key: string; title: string }[] = [
  { id: 'cube', label: 'Cube', key: 'b', title: 'One cube after another (B)' },
  { id: 'box', label: 'Box', key: 'o', title: 'Drag a box along the side it starts on (O)' },
  { id: 'fill', label: 'Fill', key: 'f', title: 'The whole flat patch pushed out or in; painting, all that hangs together (F)' },
];
const SYMMETRIES: { id: ModelSymmetry; label: string; title: string }[] = [
  { id: 'none', label: 'Off', title: 'Only where the pointer is' },
  { id: 'x', label: 'E–W', title: 'Mirror from east to west' },
  { id: 'z', label: 'N–S', title: 'Mirror from north to south' },
  { id: 'xz', label: 'Both', title: 'Mirror both ways' },
  { id: 'radial', label: '4 turns', title: 'Four quarter turns about the middle' },
];
const WHY = { dark: 'Its texture is too dark for the tint', colored: 'Its texture is of too strong a colour for the tint' };
const COLORS: Record<SculptAction, string> = { add: '#5eead4', remove: '#ff8f7d', paint: '#ffd27a', pick: '#ffffff', select: '#7cc4ff' };
const FITTINGS = { hinge: '#5fd3a8', lamp: '#ffd166' };

const STARTS: { label: string; size: Size3; cube: number }[] = [
  { label: '16 × 16 × 16, 1 m', size: [16, 16, 16], cube: DEFAULT_CUBE },
  { label: '16 × 16 × 24, 1.5 m high', size: [16, 24, 16], cube: DEFAULT_CUBE },
  { label: '8 × 8 × 8, 50 cm', size: [8, 8, 8], cube: DEFAULT_CUBE },
  { label: '32 × 32 × 32 half cubes, 1 m', size: [32, 32, 32], cube: HALF_CUBE },
  { label: '16 × 16 × 16 half cubes, 50 cm', size: [16, 16, 16], cube: HALF_CUBE },
];

/** What is worked on: its cubes with room about them, and the part of those a slice shows. */
type Work = { key: string; body: ModelBody; room: number; range: CubeRange; set: SurfaceSetSpec | null } & (
  | { model: Placed<VoxelModelSpec>; shape: null }
  | { model: null; shape: PlacedShape; owner: Int32Array }
);

interface Stroke {
  path: CubeHit[];
  was: VoxelGrid;
  draft: VoxelGrid;
}

export class ModelTab implements LabTab {
  readonly list = h('div', { class: 'as-vk-tab' });
  readonly editor = h('div', { class: 'as-vk-tab' });
  readonly stages: HTMLElement;
  private readonly row: StageRow;
  private readonly colors: SurfaceColors;
  private readonly painter: GridPainter;
  private readonly tools: ReturnType<typeof paintTools>;
  private readonly boxes: BoxPanel;
  private readonly motion: MotionPanel;
  private readonly game: GamePanel;
  private readonly exporter: ExportPanel;
  private readonly references: ReferencePanel;
  private readonly overlays: OverlayPanel;
  private readonly overlaid: HTMLLabelElement;
  private readonly preview = coalesced(() => this.showWork());
  private readonly export_ = coalesced(() => this.showGlb());
  private readonly recolor = coalesced(() => (this.thumbs.clear(), this.refresh()));
  private readonly thumbs = new Map<string, HTMLCanvasElement>();
  private readonly pixels: (texture: string) => Promise<PixelPicture | null>;
  private readonly images: (path: string) => Promise<PixelPicture | null>;

  private work: Work | null = null;
  private tool: SculptTool = { action: 'add', reach: 'cube', depth: 1, symmetry: 'none' };
  /** What is done again once a surface is picked. */
  private before: SculptAction = 'add';
  private stroke: Stroke | null = null;
  /** What the painter draws just now. */
  private sketch: VoxelGrid | null = null;
  private hover: { x: number; y: number } | null = null;
  private slot = 1;
  /** Surfaces chosen for a prop that none of its boxes has yet. */
  private extra: string[] = [];
  /** Marks currently toggled into custom comma-separated slope list editing. */
  private customSlopeMarks = new Set<string>();
  private axis: SliceAxis = 'up';
  private level = 0;
  private cut = false;
  private asGlb = false;
  private playing: string | null = null;
  private fitted: string | null = null;

  private readonly filter = h('input', { type: 'search', class: 'as-vk-input', placeholder: 'Find a model', 'aria-label': 'Find a model', oninput: () => this.listNames() });
  private readonly names = h('div', { class: 'as-vk-items' });
  private readonly start = h('select', { class: 'as-vk-select', 'aria-label': 'Size of a new model' });
  private readonly voxFile = h('input', { type: 'file', accept: '.vox', hidden: true, onchange: () => void this.takeVox() });
  private readonly title = h('h3', {});
  private readonly told = h('p', { class: 'as-vk-quiet' });
  private readonly own = h('div', { class: 'as-vk-row' });
  private readonly palette = h('div', { class: 'as-vk-legend' });
  private readonly surfaces = h('details', { class: 'as-vk-panel', ontoggle: () => void this.learnSurfaces() });
  /** What surfaces come out as, texture and tint together, and why one is not what its tint says. */
  private truth = new Map<string, { color: string; under: string; why: 'dark' | 'colored' | null }>();
  private truthOf: string | null = null;
  private readonly swatches = h('div', { class: 'as-vk-swatches' });
  private readonly sought = h('input', { type: 'search', class: 'as-vk-input', placeholder: 'Find a surface', 'aria-label': 'Find a surface', oninput: () => this.listSurfaces() });
  private readonly surfaceNames = h('datalist', { id: `as-vk-model-surfaces-${Math.random().toString(36).slice(2)}` });
  private readonly levels = h('input', { type: 'range', class: 'as-vk-levels', step: '1', 'aria-label': 'Slice', oninput: () => this.setLevel(Number(this.levels.value)) });
  private readonly levelTold = h('span', { class: 'as-vk-quiet as-vk-level' });
  private readonly size = h('div', { class: 'as-vk-row' });
  private readonly actions = segmented('Do', ACTIONS, (id) => this.setTool({ action: id }));
  private readonly reaches = segmented('With', REACHES, (id) => this.setTool({ reach: id }));
  private readonly mirror = segmented('Mirror', SYMMETRIES, (id) => this.setTool({ symmetry: id }));
  private readonly looks = segmented<'cubes' | 'glb'>(
    'Show',
    [
      { id: 'cubes', label: 'Cubes', title: 'The cubes as they are worked on' },
      { id: 'glb', label: 'As exported', title: 'The GLB, read back as any program would' },
    ],
    (id) => this.setLook(id === 'glb'),
  );
  /** What is drawn with, beside the tools. */
  private readonly paint = h('span', { class: 'as-vk-field', title: 'What Add and Paint draw with', role: 'status' });
  private readonly clips = h('span', { class: 'as-vk-row' });
  private readonly glbTold = h('span', { class: 'as-vk-quiet' });

  constructor(private readonly lab: LabContext) {
    this.pixels = pixelReader(lab.textures);
    this.images = pixelReader(lab.textures, 'image');
    this.colors = new SurfaceColors(lab.textures, () => this.recolor.ask());
    const choices = imageList(lab, () => (this.work?.model ?? this.work?.shape)?.file ?? 0);
    this.references = new ReferencePanel({
      onReferences: (spec) => {
        if (!this.work?.model || !this.editable()) return this.refresh();
        lab.apply(putField(lab.document, this.work.model, 'references', Object.keys(spec.views).length ? spec : undefined), this.work.key);
      },
      onLook: () => this.painter.draw(),
      image: (path) => (this.work ? this.images(besideFile(this.fileOf(this.work).path, path)) : Promise.resolve(null)),
      images: choices.id,
      refuse: (message) => lab.refuse(message),
    });
    this.painter = new GridPainter(
      'A slice of the model, in cubes',
      { colorOf: (mark, column, row) => this.sliceColor(mark, column, row), labelOf: (mark) => (mark === '.' ? '' : mark), over: (ink, cell, columns, rows) => this.drawReference(ink, columns * cell, rows * cell) },
      {
        onDraft: (rows) => ((this.sketch = rows && this.withSlice(rows)), this.preview.ask()),
        onCommit: (rows) => ((this.sketch = null), this.commit(this.withSlice(rows))),
        onPick: (mark) => this.picked((this.work?.body.marks.findIndex((one) => one.mark === mark) ?? -1) + 1),
      },
    );
    this.painter.other = '.';
    this.tools = paintTools(this.painter, false);
    this.painter.watchers.push((on) => on !== (this.tool.action === 'pick') && this.setTool({ action: on ? 'pick' : this.before }));
    options(this.start, STARTS.map(({ label }, at) => ({ value: String(at), label })), '0');
    this.boxes = new BoxPanel(
      { onSelect: (at) => this.selectBox(at), onBoxes: (boxes, at) => this.putBoxes(boxes, at), colorOf: (surface) => this.colorOf(surface), surfaces: this.surfaceNames.id },
      () => this.tidy(),
    );
    this.motion = new MotionPanel(
      (name, clip) => this.work?.model && this.editable() && lab.apply(putNamed(lab.document, this.work.model, 'clips', name, clip), this.work.key),
      (part, pivot) =>
        this.work?.model && this.editable() && lab.apply(putNamed(lab.document, this.work.model, 'parts', part, { ...this.work.body.parts[part], pivot: pivot as Size3 }), this.work.key),
      (name) => {
        this.exporter.setRigged(true);
        this.playing = name;
        this.setLook(true);
      },
    );
    this.game = new GamePanel({
      onStands: (stands) => {
        if (!this.work?.model || !this.editable()) return;
        // Its origin moves, and the view with it.
        this.fitted = null;
        lab.apply(putBody(lab.document, this.work.model, standing(readModel(this.work.model.spec), stands)), this.work.key);
      },
      onMark: (mark) => this.work?.model && this.editable() && lab.apply(putMark(lab.document, this.work.model, mark.mark, mark), this.work.key),
      onPart: (part, spec) => this.work?.model && this.editable() && lab.apply(putNamed(lab.document, this.work.model, 'parts', part, spec), this.work.key),
      onLamp: (name, lamp) => this.work?.model && this.editable() && lab.apply(putNamed(lab.document, this.work.model, 'lamps', name, lamp), this.work.key),
      onOwn: (name) => this.ownCubes(name),
      onReference: (name) => this.takeReference(name),
      references: () => soundReferences(this.work?.model?.spec.references).views,
      images: choices.id,
      onPicture: (name, picture) => this.work?.model && this.editable() && lab.apply(putNamed(lab.document, this.work.model, 'pictures', name, picture), this.work.key),
      colorOf: (surface) => this.colorOf(surface),
    });
    this.overlays = new OverlayPanel({
      onOverlays: (overlays) => this.work?.model && this.editable() && lab.apply(putField(lab.document, this.work.model, 'overlays', overlays), this.work.key),
      prefabs: lab.prefabs,
      files: lab.prefabFiles,
      cell: () => lab.document.models.flatMap(({ spec }) => soundOverlays(spec.overlays)).find(({ spec }) => spec.cell_size)?.spec.cell_size,
    });
    this.overlaid = check('Show overlays', 'The prefabs of the game that stand with it, as its Overlays say', true, (on) => this.stage?.setOverlays(on));
    this.exporter = new ExportPanel(
      { glb: (how) => this.makeGlb(how), boxes: () => this.boxesOf(), tell: (message) => lab.refuse(message) },
      () => this.asGlb && this.export_.ask(),
    );
    this.list.append(
      h('div', { class: 'as-vk-row' }, this.filter),
      this.names,
      h('div', { class: 'as-vk-row' }, button('New', 'Another one, a block to carve from', () => this.create()), this.start),
      h('div', { class: 'as-vk-row' }, button('Import .vox', 'A MagicaVoxel file, each colour as the surface nearest to it', () => this.voxFile.click()), this.voxFile),
    );
    this.surfaces.append(h('summary', {}, 'Surfaces'), h('div', { class: 'as-vk-row' }, this.sought), this.swatches);
    const slices = segmented('Slice', SLICE_AXES, (id) => {
      this.axis = id;
      this.level = -1;
      this.refresh();
    });
    slices.set(this.axis);
    this.editor.append(
      h('div', { class: 'as-vk-row' }, this.title, this.own),
      this.told,
      this.palette,
      this.surfaces,
      this.surfaceNames,
      choices.element,
      h('div', { class: 'as-vk-row' }, slices.element, this.levels, this.levelTold),
      h('div', { class: 'as-vk-row' }, this.tools.element, check('Cut away', 'Hide what lies before the slice', false, (on) => ((this.cut = on), this.preview.ask()))),
      this.painter.element,
      this.references.element,
      this.overlays.element,
      this.size,
      this.boxes.element,
      this.game.element,
      this.motion.element,
      this.exporter.element,
    );
    this.row = new StageRow([{ label: 'As it stands', note: 'Left draws on the model and turns the view beside it; right always turns it, middle moves it' }], lab.textures, lab.view, lab.fileAt);
    this.row.onStage = (stage) => this.attach(stage);
    this.game.element.addEventListener('toggle', () => (this.outline(), choices.fill()));
    this.references.element.addEventListener('toggle', () => choices.fill());
    const depth = h('select', { class: 'as-vk-select', title: 'How many cubes out or in', onchange: () => this.setTool({ depth: Number(depth.value) }) });
    options(depth, ['1', '2', '3', '4', '6', '8', '16'], '1');
    this.stages = h(
      'div',
      { class: 'as-vk-tab' },
      h(
        'div',
        { class: 'as-vk-row' },
        this.actions.element,
        this.paint,
        this.reaches.element,
        h('label', { class: 'as-vk-field' }, 'Depth', depth),
        h('span', { class: 'as-vk-field' }, 'Mirror', this.mirror.element),
      ),
      h(
        'div',
        { class: 'as-vk-row' },
        this.looks.element,
        this.clips,
        check('Turntable', 'Turn it slowly', false, (on) => this.stage?.setTurning(on)),
        check('Scale', 'The ground with 1 m cells, model-scale cube grid, and a ruler', true, (on) => this.stage?.setGround(on)),
        this.overlaid,
        this.glbTold,
      ),
      h('div', { class: 'as-vk-beside' }, this.row.element, this.references.card),
    );
    this.setTool({});
    this.looks.set('cubes');
  }

  // ---- the tab ----

  show(id: string | null): string | null {
    const { document } = this.lab;
    const known = (key: string) => document.models.some((one) => one.spec.id === key) || document.shapes.some((one) => one.key === key);
    const key = id !== null && known(id) ? id : (document.models[0]?.spec.id ?? document.shapes[0]?.key ?? null);
    if (key !== this.work?.key) {
      this.lab.prefabs.anew();
      this.extra = [];
      this.customSlopeMarks.clear();
      this.slot = 1;
      this.level = -1;
      this.playing = null;
      this.boxes.selected = null;
    }
    this.stroke = null;
    this.sketch = null;
    this.work = key === null ? null : this.read(key);
    this.refresh();
    return key;
  }

  setView(view: ViewState): void {
    if (this.row.setView(view)) this.preview.ask();
  }

  setDistance(distance: number | 'fit'): void {
    this.row.setDistance(distance);
  }

  key(event: KeyboardEvent): boolean {
    const letter = event.key.toLowerCase();
    if (event.key === 'Escape') {
      if (this.tool.action !== 'pick') return this.giveUp() || this.painter.cancel();
      this.setTool({ action: this.before });
      return true;
    }
    if (letter === '[' || letter === ']') return this.setLevel(this.level + (letter === ']' ? 1 : -1)), true;
    const step = { arrowleft: [-1, 0, 0], arrowright: [1, 0, 0], arrowup: [0, -1, 0], arrowdown: [0, 1, 0], pageup: [0, 0, 1], pagedown: [0, 0, -1] }[letter];
    const ranged = event.target instanceof HTMLInputElement;
    if (this.work?.shape && !ranged) {
      if (step && this.boxes.selected !== null) return this.editable() && this.boxes.nudge(step, event.shiftKey);
      if ((letter === 'delete' || letter === 'backspace') && this.boxes.selected !== null) return this.editable() && this.boxes.remove();
    }
    const action = ACTIONS.find((one) => one.key === letter);
    if (action && (action.id !== 'select' || this.work?.shape)) return this.setTool({ action: action.id }), true;
    // The letters of the painter's own tools are its own while it is the one drawn on.
    if (this.painter.element.contains(event.target as Node) && this.tools.key(event)) return true;
    const reach = REACHES.find((one) => one.key === letter);
    if (!reach) return false;
    this.setTool({ reach: reach.id });
    return true;
  }

  dispose(): void {
    this.preview.stop();
    this.export_.stop();
    this.recolor.stop();
    this.painter.dispose();
    this.row.dispose();
  }

  private get stage(): VoxelStage | null {
    return this.row.stage(0);
  }

  // ---- what is worked on ----

  private read(key: string): Work {
    const { document } = this.lab;
    const model = document.models.find((one) => one.spec.id === key);
    if (model) {
      const plain = readModel(model.spec);
      const room = roomFor(plain, ROOM);
      const body = padded(plain, room);
      const from = plain.corner.map((edge, axis) => edge - body.corner[axis]) as Size3;
      const to = plain.grid.size.map((edge, axis) => from[axis] + edge) as Size3;
      return { key, body, room, range: { from, to }, set: setNamed(document, model.spec.surfaces), model, shape: null };
    }
    const { shape } = findSubject(document, key);
    if (!shape) throw new Error(`no model "${key}"`);
    const { owner, ...body } = readBoxes(shape.name, shape.boxes, shape.resolution, shape.cellMetres, ROOM);
    const marks = body.marks.slice();
    for (const surface of this.extra) if (!marks.some((mark) => mark.surface === surface)) marks.push({ mark: freeMark(surface, marks.map(({ mark }) => mark)), surface, part: BODY });
    const half = Math.ceil(shape.resolution / 2);
    const bounds = boundsOf(body.grid) ?? { from: body.corner.map((edge) => -edge) as Size3, to: body.corner.map((edge) => -edge) as Size3 };
    const range: CubeRange = { from: [0, 0, 0], to: [0, 0, 0] };
    for (const axis of [0, 1, 2]) {
      const middle = -body.corner[axis];
      range.from[axis] = Math.min(bounds.from[axis], axis === 1 ? middle : middle - half);
      range.to[axis] = Math.min(body.grid.size[axis], Math.max(bounds.to[axis] + (axis === 1 ? 2 : 0), middle + (axis === 1 ? 2 : half)));
    }
    return { key, body: { ...body, marks }, room: ROOM, range, set: setNamed(document, shape.surfaces) ?? this.lab.set?.spec ?? null, model: null, shape, owner };
  }

  private fileOf(work: Work): KitFile {
    return this.lab.document.files[(work.model ?? work.shape).file];
  }

  /** Whether the file may be changed; tells why where it may not. */
  private editable(): boolean {
    const { work } = this;
    if (!work) return false;
    if (!this.fileOf(work).readonly) return true;
    this.lab.refuse('This file is read only here.');
    return false;
  }

  private colorOf(surface: string, light = 1): string {
    const set = this.work?.set ?? this.lab.set?.spec;
    return set ? this.colors.of(set, surface, light) : '#8b93a0';
  }

  private refresh(): void {
    const { work } = this;
    this.editor.classList.toggle('blank', !work);
    this.listNames();
    if (!work) {
      void this.stage?.setGlb(null);
      return;
    }
    const { body, model, shape } = work;
    const count = body.grid.cells.reduce((sum, slot) => sum + (slot ? 1 : 0), 0);
    const resolvedShapes = model ? resolveSlopes(body) : undefined;
    const cutCount = resolvedShapes ? resolvedShapes.reduce((sum, s) => sum + (s !== 0 ? 1 : 0), 0) : 0;
    const bounds = boundsOf(body.grid);
    const metres = bounds ? [0, 2, 1].map((axis) => ((bounds.to[axis] - bounds.from[axis]) * body.cube).toFixed(2)).join(' × ') : '0';
    this.title.textContent = model ? (model.spec.name ?? model.spec.id) : shape.name;
    this.told.textContent = [
      model ? 'Voxel model' : `Prop of ${shape.key === shape.name ? 'an area' : shape.key.slice(0, -shape.name.length - 1)}`,
      `${count} cubes of ${body.cube * 100} cm${cutCount ? ` (${cutCount} sloped)` : ''}`,
      `${metres} m`,
      !work.set && `the surface set ${model ? model.spec.surfaces : (shape.surfaces ?? '')} is not here`,
      this.fileOf(work).readonly && 'read only',
    ]
      .filter(Boolean)
      .join('; ');
    rebuilt(this.own, () => this.buildOwn(work));
    this.slot = Math.max(1, Math.min(this.slot, body.marks.length));
    fill(this.surfaceNames, Object.keys(work.set?.surfaces ?? {}).map((name) => h('option', { value: name })));
    rebuilt(this.palette, () => this.buildPalette(work));
    this.tellPaint();
    this.listSurfaces();
    void this.learnSurfaces();
    this.size.hidden = !model;
    this.motion.element.hidden = !model;
    this.game.element.hidden = !model;
    this.references.element.hidden = !model;
    this.references.show(work.key, model ? soundReferences(model.spec.references) : { views: {} });
    this.overlays.element.hidden = !model;
    this.overlaid.hidden = !model?.spec.overlays;
    if (model) this.overlays.show(this.fileOf(work).path, model.spec.overlays);
    this.boxes.element.hidden = !shape;
    if (model) {
      rebuilt(this.size, () => this.buildSize(model));
      this.motion.show(body);
      this.game.show(body);
      // Of what hangs on a wall, north and south are no two sides.
      this.mirror.allow((id) => symmetryFor(id, body.stands) === id);
    } else {
      this.boxes.show(shape);
      this.mirror.allow(() => true);
    }
    this.exporter.show(body.id);
    const select = this.actions.element.lastElementChild as HTMLElement;
    select.hidden = !shape;
    if (!shape && this.tool.action === 'select') this.setTool({ action: 'add' });
    this.setLevel(this.level < 0 ? -1 : this.level);
    this.preview.ask();
    if (this.asGlb) this.export_.ask();
  }

  private buildOwn(work: Work): void {
    const { model, shape, key } = work;
    const name = h('input', {
      class: 'as-vk-input',
      value: work.body.id,
      title: 'Its id',
      'aria-label': 'Id',
      'data-key': 'id',
      onchange: () => this.rename(name.value.trim()),
    });
    fill(
      this.own,
      model && name,
      button('Duplicate', 'The same again under another name', () => this.duplicate()),
      shape && button('As a model', 'A voxel_model of it, to rig or to draw finer', () => this.toModel()),
      button('Delete', `Delete ${key}`, () => {
        if (this.editable()) this.lab.apply(model ? removeModel(this.lab.document, model) : removeShape(this.lab.document, shape), null);
      }),
    );
  }

  private buildPalette(work: Work): void {
    const { body, model } = work;
    const counts = new Array<number>(body.marks.length + 1).fill(0);
    for (const slot of body.grid.cells) counts[slot] += 1;
    const named = namedMarks(body);
    fill(
      this.palette,
      body.marks.map((mark, at) => {
        const surface = h('input', {
          class: 'as-vk-input',
          value: mark.surface,
          title: 'The surface it stands for',
          'aria-label': `Surface of ${mark.mark}`,
          'data-key': `${mark.mark}/surface`,
          onchange: () => this.remark(mark, surface.value.trim()),
        });
        surface.setAttribute('list', this.surfaceNames.id);
        const part = h('input', {
          class: 'as-vk-input as-vk-part-name',
          value: mark.part === BODY ? '' : mark.part,
          placeholder: BODY,
          title: 'The part it moves with; blank is the body',
          'aria-label': `Part of ${mark.mark}`,
          'data-key': `${mark.mark}/part`,
          onchange: () => this.repart(mark, part.value.trim() || BODY),
        });
        const isCustomList = Array.isArray(mark.slope) || this.customSlopeMarks.has(mark.mark);
        const slopeValue = isCustomList ? '__custom__' : (mark.slope ?? '');
        let slopeSelect: HTMLSelectElement | null = null;
        if (model) {
          const selectEl = h('select', {
            class: 'as-vk-select as-vk-slope-select',
            title: 'How its cubes are cut at 45° (drawing only)',
            'aria-label': `Slope of ${mark.mark}`,
            'data-key': `${mark.mark}/slope`,
            onchange: () => {
              const chosen = selectEl.value;
              if (chosen === '__custom__') {
                this.customSlopeMarks.add(mark.mark);
                rebuilt(this.palette, () => this.buildPalette(work));
                this.palette.querySelector<HTMLInputElement>(`[data-key="${CSS.escape(`${mark.mark}/slope-list`)}"]`)?.focus();
                return;
              }
              this.customSlopeMarks.delete(mark.mark);
              this.reslope(mark, chosen ? chosen : undefined);
            },
          });
          groupedOptions(
            selectEl,
            [
              { value: '', label: 'Whole cube' },
              ...SLOPE_GROUPS,
              { value: '__custom__', label: 'Custom list…' },
            ],
            typeof slopeValue === 'string' ? slopeValue : '__custom__',
          );
          if (typeof mark.slope === 'string' && !isCustomList && selectEl.value !== mark.slope) {
            this.customSlopeMarks.add(mark.mark);
            selectEl.value = '__custom__';
          }
          slopeSelect = selectEl;
        }
        let slopeListInput: HTMLInputElement | null = null;
        if (model && (isCustomList || (mark.slope && slopeSelect?.value === '__custom__'))) {
          const listEl = h('input', {
            class: 'as-vk-input as-vk-slope-list',
            value: Array.isArray(mark.slope) ? mark.slope.join(', ') : (mark.slope ?? ''),
            placeholder: 'top north, top south',
            title: 'Comma-separated list of slope rules; each cube picks the first that fits its neighbours',
            'aria-label': `Slope list of ${mark.mark}`,
            'data-key': `${mark.mark}/slope-list`,
            onchange: () => {
              const parsed = canonicalSlopeInput(listEl.value);
              if (parsed === null) {
                this.lab.refuse('Slope must be side pairs (top south), outer/inner corners, a single side, or "sides", separated by commas.');
                listEl.value = Array.isArray(mark.slope) ? mark.slope.join(', ') : (mark.slope ?? '');
                return;
              }
              if (parsed === undefined) this.customSlopeMarks.delete(mark.mark);
              this.reslope(mark, parsed);
            },
          });
          slopeListInput = listEl;
        }
        return h(
          'div',
          { class: 'as-vk-legend-row' },
          h(
            'button',
            { type: 'button', class: 'as-vk-mark', title: `Draw with ${mark.surface}`, 'data-key': `ink/${mark.mark}`, 'aria-pressed': String(at + 1 === this.slot), style: `background: ${this.colorOf(mark.surface)}`, onclick: () => this.setSlot(at + 1) },
            mark.mark,
          ),
          surface,
          model && part,
          slopeSelect,
          slopeListInput,
          h('span', { class: 'as-vk-quiet as-vk-count' }, `× ${counts[at + 1]}`),
          model && button('Split', `Another mark of ${mark.surface}, for cubes that are of another part, turned, held, or sloped`, () => this.addMark(mark)),
          model && !counts[at + 1] && !named.has(mark.mark) && button('Delete', 'Nothing is drawn with it', () => this.editable() && this.lab.apply(putMark(this.lab.document, model, mark.mark, null), work.key)),
        );
      }),
    );
  }

  private listSurfaces(): void {
    const { work } = this;
    const sought = this.sought.value.trim().toLowerCase();
    fill(
      this.swatches,
      Object.keys(work?.set?.surfaces ?? {})
        .filter((name) => name.toLowerCase().includes(sought))
        .map((name) => {
          const known = this.truth.get(name);
          const tint = work!.set!.surfaces[name].color;
          const told = [`Draw with ${name}`, known && `${known.color} as a whole${tint ? `: ${tint} over a texture of ${known.under}` : ''}`, known?.why && WHY[known.why]].filter(Boolean).join('. ');
          return h(
            'button',
            { type: 'button', class: `as-vk-chip${known?.why ? ' warn' : ''}`, title: told, onclick: () => this.takeSurface(name) },
            h('span', { class: 'as-vk-swatch', style: `background: ${known?.color ?? this.colorOf(name)}` }, known?.why ? '!' : ''),
            name,
          );
        }),
    );
  }

  /** Works out what the surfaces come out as, once for each set as it is, while their list is open. */
  private async learnSurfaces(): Promise<void> {
    const set = this.work?.set;
    if (!set || !this.surfaces.open) return;
    const key = JSON.stringify(set);
    if (key === this.truthOf) return;
    this.truthOf = key;
    const pictures = await picturesOf(set, Object.keys(set.surfaces), this.pixels);
    if (key !== this.truthOf) return;
    const means = new Map(Object.entries(pictures).map(([id, picture]) => [id, meanOf(picture)]));
    this.truth = new Map(
      Object.entries(set.surfaces).map(([name, spec]) => {
        const id = spec.texture ?? '';
        return [name, { color: effectiveColor(spec, pictures[id]), under: effectiveColor({}, pictures[id]), why: muddied(spec, means.get(id) ?? null) }];
      }),
    );
    this.listSurfaces();
  }

  private buildSize(model: Placed<VoxelModelSpec>): void {
    const { spec } = model;
    const cube = spec.cube ?? DEFAULT_CUBE;
    const fields = spec.size.map((edge, axis) => {
      const field = h('input', {
        type: 'number',
        class: 'as-vk-number',
        min: '1',
        max: String(MAX_MODEL),
        value: String(edge),
        title: ['Cubes to the east', 'Cubes to the south', 'Cubes up'][axis],
        'aria-label': ['Cubes to the east', 'Cubes to the south', 'Cubes up'][axis],
        'data-key': `size/${axis}`,
        onchange: () => this.resize(spec.size.map((one, at) => (at === axis ? Math.round(Number(field.value)) : one))),
      });
      return field;
    });
    const metres = h('input', {
      type: 'number',
      class: 'as-vk-number as-vk-wide',
      step: '0.03125',
      value: String(cube),
      title: 'Metres across a cube',
      'aria-label': 'Metres across a cube',
      'data-key': 'cube',
      onchange: () => {
        const given = Number(metres.value);
        if (given > 0 && given <= 1) return this.editable() && this.lab.apply(putField(this.lab.document, model, 'cube', given), spec.id);
        this.lab.refuse('A cube is above 0 and at most 1 metre across.');
        this.refresh();
      },
    });
    const half = button('Halve cubes', 'The same model of eight times the cubes, for finer detail', () => {
      if (!this.editable()) return;
      this.lab.apply(putBody(this.lab.document, model, halved(readModel(spec))), spec.id);
    });
    half.disabled = spec.size.some((edge) => edge * 2 > MAX_MODEL);
    fill(this.size, h('span', { class: 'as-vk-field' }, 'Grid', ...fields), h('span', { class: 'as-vk-field' }, 'cubes of', metres, 'm'), half);
  }

  private listNames(): void {
    const { document } = this.lab;
    const sought = this.filter.value.trim().toLowerCase();
    const item = (key: string, name: string, note: string, thumb: HTMLCanvasElement) =>
      h('button', { type: 'button', class: 'as-vk-item', 'aria-current': String(key === this.work?.key), onclick: () => this.lab.open('models', key) }, h('span', { class: 'as-vk-thumb' }, thumb), h('span', {}, name, h('small', {}, note)));
    const models = document.models.filter(({ spec }) => `${spec.id} ${spec.name ?? ''}`.toLowerCase().includes(sought));
    const shapes = document.shapes.filter(({ key }) => key.toLowerCase().includes(sought));
    const several = new Set(document.shapes.map(({ key, name }) => key.slice(0, -name.length))).size > 1;
    fill(
      this.names,
      models.length > 0 && h('h4', {}, 'Models'),
      models.map(({ spec }) => item(spec.id, spec.name ?? spec.id, spec.size.join(' × '), this.thumbnail(JSON.stringify(spec), () => readModel(spec), setNamed(document, spec.surfaces)))),
      shapes.length > 0 && h('h4', {}, 'Props'),
      shapes.map((shape) =>
        item(shape.key, several ? shape.key : shape.name, `${shape.boxes.length} boxes`, this.thumbnail(JSON.stringify([shape.surfaces, shape.resolution, shape.boxes]), () => readBoxes(shape.name, shape.boxes, shape.resolution, shape.cellMetres), setNamed(document, shape.surfaces))),
      ),
      !document.models.length && !document.shapes.length && h('p', { class: 'as-vk-quiet' }, 'This file has no models yet.'),
    );
  }

  /** The model from the front, as small as its cubes. */
  private thumbnail(key: string, read: () => ModelBody, set: SurfaceSetSpec | null): HTMLCanvasElement {
    const kept = this.thumbs.get(key);
    if (kept) return kept;
    const { grid, marks } = read();
    const [width, height, depth] = grid.size;
    const canvas = h('canvas', { width, height });
    const scale = Math.max(1, Math.floor(38 / Math.max(width, height)));
    canvas.style.width = `${width * scale}px`;
    canvas.style.height = `${height * scale}px`;
    const ink = canvas.getContext('2d')!;
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        let z = depth - 1;
        while (z >= 0 && !grid.get(x, y, z)) z -= 1;
        if (z < 0) continue;
        const surface = marks[grid.get(x, y, z) - 1].surface;
        ink.fillStyle = set ? this.colors.of(set, surface, 0.65 + (0.55 * (z + 1)) / depth) : '#8b93a0';
        ink.fillRect(x, height - 1 - y, 1, 1);
      }
    }
    if (this.thumbs.size > 400) this.thumbs.clear();
    this.thumbs.set(key, canvas);
    return canvas;
  }

  // ---- slices ----

  private setLevel(level: number): void {
    const { work } = this;
    if (!work) return;
    const axis = SLICE_AXES.find((one) => one.id === this.axis)!.axis;
    const [low, high] = [work.range.from[axis], work.range.to[axis] - 1];
    this.level = level < 0 ? Math.floor((low + high) / 2) : Math.max(low, Math.min(high, level));
    [this.levels.min, this.levels.max] = [String(low), String(high)];
    this.levels.value = String(this.level);
    this.levelTold.textContent = `${this.level - low + 1} of ${high - low + 1}`;
    this.painter.symmetry = this.sliceSymmetry();
    this.painter.ink = work.body.marks[this.slot - 1]?.mark ?? '.';
    this.painter.setRows(this.slice(work.body.grid));
    this.outline();
    if (this.cut) this.preview.ask();
  }

  private slice(grid: VoxelGrid): string[] {
    const { body, range } = this.work!;
    const [columns, rows] = sliceSize(range, this.axis);
    return Array.from({ length: rows }, (_, row) => {
      let text = '';
      for (let column = 0; column < columns; column += 1) text += body.marks[grid.get(...sliceCube(range, this.axis, this.level, column, row)) - 1]?.mark ?? '.';
      return text;
    });
  }

  private withSlice(rows: string[]): VoxelGrid {
    const { body, range } = this.work!;
    const slots = new Map(body.marks.map(({ mark }, at) => [mark, at + 1]));
    const out = body.grid.clone();
    rows.forEach((text, row) =>
      [...text].forEach((mark, column) => {
        const cube = sliceCube(range, this.axis, this.level, column, row);
        const slot = slots.get(mark) ?? 0;
        if (slot === body.grid.get(...cube)) return;
        for (const at of mirroredCubes(cube, body.grid.size, this.symmetry)) out.set(...at, slot);
      }),
    );
    return out;
  }

  private get symmetry(): ModelSymmetry {
    return symmetryFor(this.tool.symmetry, this.work?.body.stands);
  }

  /** The reference of the side a slice is seen from. The one from the side is seen from the west, and its picture is drawn from the east. */
  private drawReference(ink: CanvasRenderingContext2D, wide: number, high: number): void {
    if (this.work?.model) this.references.over(ink, wide, high, this.axis === 'up' ? 'top' : this.axis === 'south' ? 'front' : 'side', this.axis === 'east');
  }

  private sliceSymmetry(): Symmetry {
    const { symmetry } = this;
    const [across, up] = this.axis === 'up' ? ['x', 'z'] : this.axis === 'south' ? ['x', ''] : ['z', ''];
    const [sideways, upright] = [symmetry === across || symmetry === 'xz', symmetry === up || (symmetry === 'xz' && up !== '')];
    return sideways && upright ? 'both' : sideways ? 'horizontal' : upright ? 'vertical' : 'none';
  }

  /** Empty places show faintly what the slice before has there. */
  private sliceColor(mark: string, column: number, row: number): string {
    const { work } = this;
    const found = work?.body.marks.find((one) => one.mark === mark);
    if (found) return this.colorOf(found.surface);
    if (!work) return '#1b2027';
    const under = sliceCube(work.range, this.axis, this.level - 1, column, row);
    return work.body.grid.get(...under) ? '#323a45' : '#1b2027';
  }

  // ---- tools ----

  private setTool(part: Partial<SculptTool>): void {
    if (part.action === 'pick' && this.tool.action !== 'pick') this.before = this.tool.action === 'add' ? 'add' : 'paint';
    this.tool = { ...this.tool, ...part };
    this.actions.set(this.tool.action);
    this.reaches.set(this.tool.reach);
    this.mirror.set(this.tool.symmetry);
    this.stage?.setDrawing(!this.asGlb);
    if (this.painter) {
      this.painter.picking = this.tool.action === 'pick';
      this.painter.symmetry = this.sliceSymmetry();
      this.painter.draw();
    }
    this.outline();
  }

  private setSlot(slot: number): void {
    this.slot = slot;
    const { work } = this;
    if (!work) return;
    this.painter.ink = work.body.marks[slot - 1]?.mark ?? '.';
    for (const [at, one] of [...this.palette.querySelectorAll('.as-vk-mark')].entries()) one.setAttribute('aria-pressed', String(at + 1 === slot));
    this.tellPaint();
  }

  private tellPaint(): void {
    const mark = this.work?.body.marks[this.slot - 1];
    fill(this.paint, mark && h('span', { class: 'as-vk-swatch', style: `background: ${this.colorOf(mark.surface)}` }), mark && `${mark.surface} (${mark.mark})`);
  }

  /** Draws with what a click was on; where that was nothing, the next click picks. */
  private picked(slot: number): boolean {
    if (!slot) return false;
    this.setSlot(slot);
    if (this.tool.action === 'pick') this.setTool({ action: this.before });
    return true;
  }

  /** Draws with a surface from now on, with a mark for it if the model has none. */
  private takeSurface(surface: string): void {
    const { work } = this;
    if (!work) return;
    const there = work.body.marks.findIndex((mark) => mark.surface === surface);
    if (there >= 0) return this.setSlot(there + 1);
    if (!this.editable()) return;
    if (work.model) return this.addMark({ surface });
    this.slot = work.body.marks.length + 1;
    this.extra.push(surface);
    this.work = this.read(work.key);
    this.refresh();
  }

  /** Another mark of the model, to draw with from now on. */
  private addMark(entry: LegendEntry): void {
    const { work } = this;
    if (!work?.model || !this.editable()) return;
    this.slot = work.body.marks.length + 1;
    this.lab.apply(putMark(this.lab.document, work.model, freeMark(entry.surface, work.body.marks.map(({ mark }) => mark)), entry), work.key);
  }

  /** A mark for a picture alone, so that it shows just on the cubes that are painted with it. */
  private ownCubes(name: string): void {
    const { work } = this;
    const picture = work?.body.pictures?.[name];
    if (!work?.model || !picture || !this.editable()) return;
    const like = work.body.marks.find(({ mark }) => picture.marks.includes(mark)) ?? work.body.marks[0];
    const { slope: _slope, ...plainLike } = like;
    const mark = freeMark(like.surface, work.body.marks.map((one) => one.mark));
    this.slot = work.body.marks.length + 1;
    this.setTool({ action: 'paint' });
    const { document } = this.lab;
    const files = putMark(document, work.model, mark, plainLike);
    this.lab.apply(putNamed({ ...document, files }, work.model, 'pictures', name, { ...picture, marks: [mark] }), work.key);
    this.lab.refuse(`Paint the cubes that show ${name} with ${mark}.`);
  }

  /** The part of a reference that lies over a picture's cubes, as its image. */
  private takeReference(name: string): void {
    const { work } = this;
    const picture = work?.body.pictures?.[name];
    if (!work?.model || !picture || !this.editable()) return;
    const { views } = soundReferences(work.model.spec.references);
    const found = referenceFor(picture.side, views);
    const whole = found && this.references.whole(found.view);
    if (!found || !whole) return this.lab.refuse('No reference shows that side, or its image is not there.');
    const taken = pictureFromReference(readModel(work.model.spec), picture, views, whole);
    if (!taken) return this.lab.refuse('No cube shows the picture yet.');
    this.lab.apply(putNamed(this.lab.document, work.model, 'pictures', name, taken), work.key);
  }

  private setLook(asGlb: boolean): void {
    this.asGlb = asGlb;
    this.looks.set(asGlb ? 'glb' : 'cubes');
    this.stage?.setDrawing(!asGlb);
    this.outline();
    if (asGlb) this.export_.ask();
    else {
      this.playing = null;
      fill(this.clips);
      this.glbTold.textContent = '';
      void this.stage?.setGlb(null);
      this.preview.ask();
    }
  }

  // ---- drawing in 3D ----

  private attach(stage: VoxelStage): void {
    stage.setDrawing(true);
    const host = stage.canvas.parentElement!;
    const canvas = stage.canvas;
    canvas.tabIndex = 0;
    canvas.setAttribute('aria-label', 'The model in 3D');
    canvas.addEventListener('contextmenu', (event) => event.preventDefault());
    // Before the controls hear of it, on the way down: what draws does not turn the view.
    host.addEventListener('pointerdown', (event) => this.down(event, stage), true);
    host.addEventListener('pointermove', (event) => this.move(event, stage), true);
    host.addEventListener('pointerup', (event) => this.up(event, stage), true);
    host.addEventListener('pointercancel', () => this.giveUp(), true);
    host.addEventListener('pointerleave', () => {
      this.hover = null;
      this.outline();
    });
  }

  /** A line of sight in cubes from the corner of the grid. */
  private sight(ray: Ray): [Size3, Size3] {
    const { cube, corner } = this.work!.body;
    return [ray.origin.map((edge, axis) => edge / cube - corner[axis]) as Size3, ray.direction];
  }

  /** The cubes that are in sight. */
  private seen(grid = this.work!.body.grid): VoxelGrid {
    return this.cut ? cutAway(grid, this.axis, this.level) : grid;
  }

  private meet(stage: VoxelStage, x: number, y: number, grid = this.seen()): CubeHit | null {
    const { body } = this.work!;
    return pick(grid, groundOf(body), ...this.sight(stage.rayAt(x, y)), this.tool.action === 'add');
  }

  private down(event: PointerEvent, stage: VoxelStage): void {
    const { work } = this;
    if (!work || this.asGlb || event.button !== 0 || this.stroke) return;
    const hit = this.meet(stage, event.clientX, event.clientY);
    if (!hit) return; // beside the model, where the view is turned
    event.stopPropagation();
    event.preventDefault();
    stage.canvas.focus({ preventScroll: true });
    if (event.altKey || this.tool.action === 'pick') return void this.picked(work.body.grid.get(...hit.cube));
    if (this.tool.action === 'select') {
      if (work.shape) this.selectBox(work.owner[indexOf(work.body.grid, ...hit.cube)]);
      return;
    }
    if (!this.editable()) return;
    stage.canvas.setPointerCapture(event.pointerId);
    const was = this.seen();
    this.stroke = { path: [hit], was, draft: was };
    this.draw();
  }

  private move(event: PointerEvent, stage: VoxelStage): void {
    if (!this.work || this.asGlb) return;
    this.hover = { x: event.clientX, y: event.clientY };
    const { stroke } = this;
    if (!stroke) return event.buttons ? undefined : this.outline();
    event.stopPropagation();
    const last = stroke.path[stroke.path.length - 1];
    if (this.tool.reach === 'fill') return;
    let hit: CubeHit | null;
    if (this.tool.reach === 'box') {
      const cube = alongSide(this.work.body.grid, stroke.path[0], ...this.sight(stage.rayAt(event.clientX, event.clientY)));
      hit = cube && { cube, side: stroke.path[0].side };
    } else hit = this.meet(stage, event.clientX, event.clientY, stroke.was);
    if (!hit || (hit.cube.join() === last.cube.join() && hit.side === last.side)) return;
    stroke.path.push(hit);
    this.draw();
  }

  private draw(): void {
    const { stroke, work } = this;
    if (!stroke || !work) return;
    const cubes = reached(stroke.was, this.tool, stroke.path);
    stroke.draft = sculpted(work.body.grid, cubes, this.tool.action, this.slot, this.symmetry);
    this.outline();
    this.preview.ask();
  }

  private up(event: PointerEvent, stage: VoxelStage): void {
    const { stroke } = this;
    if (!stroke) return;
    event.stopPropagation();
    if (stage.canvas.hasPointerCapture(event.pointerId)) stage.canvas.releasePointerCapture(event.pointerId);
    this.stroke = null;
    this.commit(stroke.draft);
    this.outline();
  }

  private giveUp(): boolean {
    if (!this.stroke) return false;
    this.stroke = null;
    this.outline();
    this.preview.ask();
    return true;
  }

  /** Boxes about what is chosen, what the pointer would change, and the slice. */
  private outline(): void {
    const { work, stage } = this;
    if (!stage) return;
    const out: Outline[] = [];
    if (work && !this.asGlb) {
      const { corner, cube, grid } = work.body;
      const add = (from: Size3, to: Size3, color: string) => out.push({ from: from.map((edge, axis) => (edge + corner[axis]) * cube) as Size3, to: to.map((edge, axis) => (edge + corner[axis]) * cube) as Size3, color });
      const box = work.shape && this.boxes.selected !== null ? work.shape.boxes[this.boxes.selected] : undefined;
      if (box && work.shape) for (const { from, to } of cubesOfBox(box, work.shape.resolution)) out.push({ from: from.map((edge) => edge * cube) as Size3, to: to.map((edge) => edge * cube) as Size3, color: '#7cc4ff' });
      const axis = SLICE_AXES.find((one) => one.id === this.axis)!.axis;
      const [from, to]: Size3[] = [[...work.range.from], [...work.range.to]];
      [from[axis], to[axis]] = [this.level, this.level + 1];
      add(from, to, '#5b6675');
      // Hinges and lights are numbers in the panel, so they show while it is open.
      if (work.model && this.game.element.open) for (const { kind, from, to } of fittings(work.body)) out.push({ from: from.map((edge) => edge * cube) as Size3, to: to.map((edge) => edge * cube) as Size3, color: FITTINGS[kind] });
      const hit = !this.stroke && this.hover ? this.meet(stage, this.hover.x, this.hover.y) : null;
      if (hit) {
        const color = COLORS[this.tool.action];
        const one = this.tool.action === 'select' || this.tool.action === 'pick';
        const cubes = one ? [hit.cube] : reached(this.seen(), this.tool, [hit]);
        const each = (at: Size3) => add(at, at.map((edge) => edge + 1) as Size3, color);
        if (this.tool.reach === 'fill' && !one) {
          const low = [0, 1, 2].map((k) => Math.min(...cubes.map((at) => at[k]))) as Size3;
          const high = [0, 1, 2].map((k) => Math.max(...cubes.map((at) => at[k])) + 1) as Size3;
          if (cubes.length > 80) add(low, high, color);
          else cubes.forEach(each);
        } else for (const cube of cubes) for (const at of one ? [cube] : mirroredCubes(cube, grid.size, this.symmetry)) each(at);
      }
    }
    stage.setOutlines(out);
  }

  private async showWork(): Promise<void> {
    const { work } = this;
    if (!work || this.stages.hidden) return;
    // What stands before a slice that is cut into would hide it.
    const { layers, notes } = work.model && !this.cut ? await overlaysOf(work.model.spec.overlays, this.fileOf(work).path, this.lab.prefabs, work.body.stands) : { layers: [], notes: [] };
    if (work !== this.work) return;
    if (!this.cut) this.overlays.tell(notes);
    const grid = this.seen(this.stroke?.draft ?? this.sketch ?? work.body.grid);
    const scene = modelScene({ ...work.body, grid, ...(this.cut && { pictures: undefined }) }, work.set, { worn: Boolean(work.shape) && this.lab.view.worn && !this.cut, uncut: Boolean(work.model), file: work.model ? this.lab.document.files[work.model.file].path : undefined, overlays: layers });
    await this.row.show(0, scene, work.set, this.fitted !== work.key);
    this.fitted = work.key;
    this.outline();
  }

  // ---- changes ----

  private commit(now: VoxelGrid): void {
    const { work } = this;
    if (!work) return;
    if (sameCells(work.body.grid, now) || !this.editable()) return this.preview.ask(), this.setLevel(this.level);
    const { document } = this.lab;
    if (work.model) {
      // Slices count from the same cube when the model has grown to both sides.
      const body = unpadded({ ...work.body, grid: now }, work.room);
      return this.lab.apply(putCubes(document, work.model, body), work.key);
    }
    const { shape, body } = work;
    const added = boxesForChange(body.grid, now, body.marks, body.corner, shape.resolution);
    this.lab.apply(putBoxes(document, shape, [...shape.boxes, ...added]), work.key);
  }

  private selectBox(at: number | null): void {
    this.boxes.select(at !== null && at >= 0 ? at : null);
    this.outline();
  }

  private putBoxes(boxes: BoxSpec[], selected: number | null): void {
    const { work } = this;
    if (!work?.shape || !this.editable()) return;
    this.boxes.selected = selected;
    this.lab.apply(putBoxes(this.lab.document, work.shape, boxes), work.key);
  }

  private tidy(): void {
    const { work } = this;
    if (!work?.shape || !this.editable()) return;
    const boxes = writeBoxes(work.body, work.shape.cellMetres);
    const was = work.shape.boxes.length;
    if (boxes.length >= was) return this.lab.refuse(`No fewer than its ${was} boxes were found.`);
    this.putBoxes(boxes, null);
    this.lab.refuse(`${was} boxes are now ${boxes.length}.`);
  }

  private remark(mark: Mark, surface: string): void {
    const { work } = this;
    if (!work || !this.editable()) return;
    if (!surface || (work.set && !work.set.surfaces[surface])) {
      this.lab.refuse(`${surface || 'Nothing'} is not a surface of the set.`);
      return this.refresh();
    }
    if (work.model) return this.lab.apply(putMark(this.lab.document, work.model, mark.mark, { ...mark, surface }), work.key);
    this.extra = this.extra.map((one) => (one === mark.surface ? surface : one));
    this.lab.apply(putBoxes(this.lab.document, work.shape, work.shape.boxes.map((box) => (box.surface === mark.surface ? { ...box, surface } : box))), work.key);
  }

  private repart(mark: Mark, part: string): void {
    const { work } = this;
    if (!work?.model || !this.editable()) return;
    if (part === 'root' || /[. ]/.test(part)) {
      this.lab.refuse(`"${part}" is not a name for a part: no dots or spaces, and "root" is what all of them hang on.`);
      return this.refresh();
    }
    this.lab.apply(putPart(this.lab.document, work.model, mark.mark, part), work.key);
  }

  private reslope(mark: Mark, slope: SlopeSpec | undefined): void {
    const { work } = this;
    if (!work?.model || !this.editable()) return;
    if (slope !== undefined && (mark.variant ?? 0) > MOST_CUT_VARIANT) {
      this.lab.refuse(`Mark "${mark.mark}" has look/variant ${mark.variant}; sloped cubes support variants 0 to ${MOST_CUT_VARIANT}.`);
      return this.refresh();
    }
    const { slope: _old, ...rest } = mark;
    const next: LegendEntry = slope !== undefined ? { ...rest, slope } : rest;
    this.lab.apply(putMark(this.lab.document, work.model, mark.mark, next), work.key);
  }

  private resize(size: number[]): void {
    const { work } = this;
    if (!work?.model || !this.editable()) return;
    if (size.some((edge) => !(edge >= 1 && edge <= MAX_MODEL))) {
      this.lab.refuse(`A model is 1 to ${MAX_MODEL} cubes a side.`);
      return this.refresh();
    }
    this.lab.apply(putCubes(this.lab.document, work.model, resized(readModel(work.model.spec), [size[0], size[2], size[1]])), work.key);
  }

  // ---- whole models ----

  private taken(): Record<string, true> {
    const { document } = this.lab;
    return Object.fromEntries([...document.models.map(({ spec }) => spec.id), ...document.shapes.map(({ name }) => name)].map((name) => [name, true]));
  }

  /** What a new model names its surfaces from. */
  private linked(file: number): { surfaces: string; surfaces_file?: string } | null {
    const { document } = this.lab;
    const like = document.models.find((one) => one.file === file)?.spec;
    if (like) return { surfaces: like.surfaces, ...(like.surfaces_file ? { surfaces_file: like.surfaces_file } : {}) };
    const set = this.lab.set;
    if (!set) return null;
    const [from, to] = [document.files[file].path, document.files[set.file].path];
    const path = relativePath(from, to);
    return { surfaces: localId(set.spec.id), ...(path.includes('/') ? { surfaces_file: path } : {}) };
  }

  /** Adds a model where models go, or its boxes beside the prop that is shown. */
  private put(body: ModelBody): void {
    const { document } = this.lab;
    const file = modelFile(this.lab.document);
    const id = freeName(body.id, this.taken());
    if (file >= 0) {
      const link = this.linked(file);
      if (!link) return this.lab.refuse('There is no surface set to choose from.');
      return this.lab.apply(addModel(document, file, modelOfBody({ ...body, id }, link.surfaces, link.surfaces_file ? { surfaces_file: link.surfaces_file } : {})), id);
    }
    const beside = this.work?.shape;
    if (!beside) return this.lab.refuse('This file is not one for models. Open a file with voxel_model definitions, or a new one.');
    if (!this.editable()) return;
    const boxes = writeBoxes(body, beside.cellMetres);
    if (!onCubes(boxes, beside.resolution)) return this.lab.refuse(`Its cubes of ${body.cube * 100} cm are finer than the ${beside.resolution} to a cell of this area.`);
    this.lab.apply(addShape(document, beside, id, boxes), beside.key.slice(0, -beside.name.length) + id);
  }

  private create(): void {
    const { size, cube } = STARTS[Number(this.start.value)];
    const surface = this.work?.body.marks[this.slot - 1]?.surface ?? Object.keys((this.work?.set ?? this.lab.set?.spec)?.surfaces ?? {})[0];
    if (!surface) return this.lab.refuse('There is no surface set to choose from.');
    const corner: Size3 = [-size[0] / 2, 0, -size[2] / 2];
    const body: ModelBody = { id: 'model', cube, corner, grid: resizeBody({ grid: { size: [0, 0, 0] } } as unknown as ModelBody, size), marks: [{ mark: freeMark(surface, []), surface, part: BODY }], parts: {}, clips: {} };
    body.grid.fill([size[0] / 4, 0, size[2] / 4], [(size[0] * 3) / 4, size[1] / 2, (size[2] * 3) / 4], 1);
    this.put(body);
  }

  private duplicate(): void {
    const { work } = this;
    const { document } = this.lab;
    if (!work || !this.editable()) return;
    const id = freeName(work.body.id, this.taken());
    if (work.model) return this.lab.apply(addModel(document, work.model.file, { ...structuredClone(work.model.spec), id }, work.model), id);
    this.lab.apply(addShape(document, work.shape, id, work.shape.boxes), work.key.slice(0, -work.shape.name.length) + id);
  }

  private rename(id: string): void {
    const { work } = this;
    if (!work?.model || id === work.key || !this.editable()) return;
    if (!isId(id) || this.taken()[id]) {
      this.lab.refuse(isId(id) ? `${id} is there already.` : 'An id is small letters, digits and underscores.');
      return this.refresh();
    }
    this.lab.apply(renameModel(this.lab.document, work.model, id), id);
  }

  private toModel(): void {
    const { work } = this;
    if (!work?.shape) return;
    const { shape } = work;
    const body = readBoxes(shape.name, shape.boxes, shape.resolution, shape.cellMetres);
    if (modelFile(this.lab.document) >= 0) return this.put(body);
    // An area's file is the game's, which knows no models; so it goes into one of its own.
    download(`${shape.name}.json`, `${printJson([modelOfBody(body, shape.surfaces ?? this.lab.set?.spec.id ?? '')], '')}\n`, 'application/json');
    this.lab.refuse(`${shape.name}.json has the model. Keep it where the game does not read it, such as a module's source folder.`);
  }

  private async takeVox(): Promise<void> {
    const file = this.voxFile.files?.[0];
    this.voxFile.value = '';
    const set = this.work?.set ?? this.lab.set?.spec;
    if (!file) return;
    if (!set) return this.lab.refuse('There is no surface set to choose from.');
    try {
      const name = file.name.replace(/\.vox$/i, '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^[^a-z]+|_+$/g, '') || 'model';
      const bytes = new Uint8Array(await file.arrayBuffer());
      const { body, colors } = importVox(bytes, name, set, await picturesOf(set, Object.keys(set.surfaces), this.pixels));
      this.put(body);
      this.lab.refuse(`${colors.length} colours became ${new Set(colors.map(({ surface }) => surface)).size} surfaces.`);
    } catch (error) {
      this.lab.refuse(`${file.name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  // ---- exports ----

  private async makeGlb(how: { rigged: boolean; texels?: number }): Promise<ModelGlb> {
    const { work } = this;
    if (!work) throw new Error('There is nothing to export.');
    return modelGlb(work.body, work.set, await picturesOf(work.set, work.body.marks.map(({ surface }) => surface), this.pixels), { ...how, images: await imagesOf(work.body, this.fileOf(work).path, this.images) });
  }

  private boxesOf(): ReturnType<ExportEvents['boxes']> {
    const { work } = this;
    if (!work) return { boxes: [], resolution: DEFAULT_RESOLUTION, cellMetres: 1, notes: [] };
    if (work.shape) return { boxes: work.shape.boxes, resolution: work.shape.resolution, cellMetres: work.shape.cellMetres, notes: [] };
    const boxes = writeBoxes(work.body, 1);
    const resolution = resolutionFor(boxes, 1 / work.body.cube);
    return { boxes, resolution, cellMetres: 1, notes: onCubes(boxes, 16) ? ['In cells of 1 m, for an area of 16 cubes to a cell.'] : [`Its cubes of ${work.body.cube * 100} cm need an area of ${resolution} cubes to a cell of 1 m.`] };
  }

  private async showGlb(): Promise<void> {
    if (!this.asGlb || this.stages.hidden || !this.work) return;
    await this.showWork(); // for the light and the ground, which are fitted to it
    try {
      const glb = await this.makeGlb({ rigged: this.exporter.rigged, texels: this.exporter.texels });
      const names = (await this.stage?.setGlb(glb.bytes)) ?? [];
      if (!this.asGlb) return void this.stage?.setGlb(null);
      this.glbTold.textContent = toldOf(glb);
      const buttons = segmented('Clip', [{ id: '', label: 'Still' }, ...names.map((name) => ({ id: name, label: name }))], (name) => this.play(name || null));
      fill(this.clips, names.length > 0 && buttons.element);
      if (this.playing && !names.includes(this.playing)) this.playing = null;
      buttons.set(this.playing ?? '');
      this.play(this.playing);
    } catch (error) {
      void this.stage?.setGlb(null);
      this.glbTold.textContent = error instanceof Error ? error.message : String(error);
    }
  }

  private play(name: string | null): void {
    this.playing = name;
    this.stage?.play(name);
  }
}
