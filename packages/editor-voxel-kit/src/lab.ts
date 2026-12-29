/** The Voxel Lab: a kit's reliefs, pieces and styles, and models and props of cubes, judged in raking light. */
import { button, check, download, fill, h, options, segmented } from './dom.js';
import { readKitDocument, setOfKit, type KitDocument, type KitFile, type Placed, type SurfaceSetSpec, type TextureAsset, type VoxelKitSpec } from './model.js';
import type { FileSource } from './overlay-stage.js';
import type { PrefabFile } from './overlays.js';
import { ModelTab } from './model-tab.js';
import { PieceTab } from './piece-tab.js';
import { PropTab } from './prop-tab.js';
import type { JsonPath } from './json-text.js';
import { BLANK_REFERENCES, referencesFile } from './references.js';
import { ReliefTab } from './relief-tab.js';
import { texturesFromUrls, type TextureSource } from './stage.js';
import { RoomTab } from './room-tab.js';
import { StyleTab } from './style-tab.js';
import { DEFAULT_VIEW, viewBar, type ViewState } from './view.js';

export interface KitProblem {
  file: string;
  path: string;
  message: string;
}

export interface KitReport {
  problems: KitProblem[];
  warnings: KitProblem[];
}

export type LabTabId = 'relief' | 'pieces' | 'styles' | 'rooms' | 'models' | 'props';

export interface VoxelKitLabOptions {
  /** The file to work on first, then any that hold the surface set or textures it uses. */
  files: KitFile[];
  /** Where the picture of a texture asset is. `asset` is its definition, where the files have it. */
  texture?: (id: string, asset: TextureAsset | null) => { url: string; nearest: boolean } | null;
  /** Where an image is that a model shows in a place for a picture, or an image or a mesh of a prefab, by its path among those of `files`. */
  image?: (path: string) => { url: string; nearest: boolean } | null;
  /** The images there are to choose from, by their paths among those of `files`. */
  images?: () => Promise<string[]>;
  /** The prefabs of a file with all they show, by its path among those of `files`, to be seen on models. */
  prefabs?: (path: string) => Promise<PrefabFile | null>;
  /** The files of prefabs there are to choose from. */
  prefabFiles?: () => Promise<string[]>;
  /** Keeps the files that changed. Without it the lab offers them for download. */
  save?: (changed: KitFile[]) => Promise<void | { exportNeeded?: Record<string, boolean> }>;
  /** Writes a prop set of the saved files with its assets where the game reads them, and tells what it wrote. */
  exportProps?: (set: string) => Promise<string | { message: string; exportNeeded?: Record<string, boolean> }>;
  /** Initial per-prop-set unexported-changes state from the host (true when saved source differs from or is newer than exported output). */
  exportNeeded?: Record<string, boolean>;
  /** Initial state of the "Export on save" toggle (persisted per workspace/browser or set in asset-studio.json). */
  exportOnSave?: boolean;
  /** Called whenever the user toggles "Export on save". */
  onExportOnSaveChange?: (on: boolean) => void;
  /** Checks the files as the game would. */
  validate?: (files: KitFile[]) => Promise<KitReport>;
  onChange?: (files: KitFile[], dirty: boolean) => void;
  /** What to open, such as `relief/plate`, `pieces/tank`, `styles/atrium`, `rooms/theme/lab`, `rooms/tileset/crypt`, `models/drum` or `props/furniture/crate`; a prop is `models/<definition>/<name>`. */
  route?: string;
  onRoute?: (route: string) => void;
  toast?: (message: string) => void;
  /** Something of the host's own at the start of the header, such as a choice of files. */
  header?: HTMLElement;
  /** Texts as they are kept, where `files` already differ from them. */
  saved?: KitFile[];
}

export interface VoxelKitLabHandle {
  files: () => KitFile[];
  dirty: () => boolean;
  open: (route: string) => void;
  save: () => Promise<void>;
  dispose: () => void;
}

/** What the tabs know of the lab. */
export interface LabContext {
  readonly document: KitDocument;
  readonly kit: Placed<VoxelKitSpec> | null;
  readonly set: Placed<SurfaceSetSpec> | null;
  readonly view: ViewState;
  readonly textures: TextureSource;
  /** The images there are, by their paths among those of the files. */
  readonly images: () => Promise<string[]>;
  /** Where the image or the mesh at a path is. */
  readonly fileAt: FileSource;
  /** The prefabs of a file; read again after `prefabs.anew()`. */
  readonly prefabs: ((path: string) => Promise<PrefabFile | null>) & { anew: () => void };
  readonly prefabFiles: () => Promise<string[]>;
  /** Takes the files an edit gives as one step to undo, and shows `id` after it. */
  apply: (files: KitFile[], id?: string | null) => void;
  open: (tab: LabTabId, id: string) => void;
  /** Tells why an edit was not taken. */
  refuse: (message: string) => void;
  tell: (message: string) => void;
  /** Writes a prop set with its assets for the game, after saving; not there where the host cannot. Tells what it wrote. */
  readonly exportProps: ((set: string) => Promise<string>) | null;
  /** Whether the named prop set (or any prop set in the file, when omitted) has saved changes not yet exported. */
  readonly exportNeeded: (set?: string) => boolean;
  /** Whether a prop-set export is currently running. */
  readonly exporting: boolean;
}

export interface LabTab {
  readonly list: HTMLElement;
  readonly editor: HTMLElement;
  readonly stages: HTMLElement;
  /** Shows what has the id, or the first there is; gives the id it shows. */
  show: (id: string | null) => string | null;
  setView: (view: ViewState) => void;
  setDistance: (distance: number | 'fit') => void;
  /** Whether it took the key. */
  key: (event: KeyboardEvent) => boolean;
  dispose: () => void;
}

interface Step {
  files: KitFile[];
  tab: LabTabId;
  id: string | null;
}

const TABS: { id: LabTabId; label: string }[] = [
  { id: 'relief', label: 'Relief' },
  { id: 'pieces', label: 'Pieces' },
  { id: 'styles', label: 'Styles' },
  { id: 'rooms', label: 'Themes & tiles' },
  { id: 'models', label: 'Models' },
  { id: 'props', label: 'Prop sets' },
];

export function mountVoxelKitLab(container: HTMLElement, lab: VoxelKitLabOptions): VoxelKitLabHandle {
  let document_ = readKitDocument(lab.files);
  // What pieces are drawn after has a file of its own, which comes to be with the first of it.
  const blank: KitFile[] = document_.kits.length && !document_.references && !lab.files[0].readonly && !lab.files.some(({ path }) => path === referencesFile(lab.files[0].path)) ? [{ path: referencesFile(lab.files[0].path), text: BLANK_REFERENCES }] : [];
  if (blank.length) document_ = readKitDocument([...lab.files, ...blank]);
  const given = (files: KitFile[]): KitFile[] => files.filter((file) => !blank.some((one) => one.path === file.path && one.text === file.text));
  const models = document_.models.length + document_.shapes.length;
  if (!document_.sets.length && !models && !document_.propSets.length) throw new Error('these files have no surface_set and no models');
  let saved = [...(lab.saved ?? lab.files), ...blank];
  let kit = document_.kits[0]?.spec.id ?? null;
  let set = document_.sets[0]?.spec.id ?? '';
  if (kit) set = setOfKit(document_, document_.kits[0].spec)?.spec.id ?? set;
  let view = DEFAULT_VIEW;
  let tab: LabTabId = 'relief';
  let shown: string | null = null;
  let disposed = false;
  const [undone, done]: [Step[], Step[]] = [[], []];

  const toast = lab.toast ?? ((message: string) => {
    status.textContent = message;
  });
  let typed: EventTarget | null = null;
  let refusals = 0;
  let images: Promise<string[]> | null = null;
  let exportNeededMap: Record<string, boolean> = { ...(lab.exportNeeded ?? {}) };
  let exportOnSave = lab.exportOnSave === true;
  let exportingNow = false;
  const read = new Map<string, Promise<PrefabFile | null>>();

  function isExportNeeded(setId?: string): boolean {
    if (!lab.exportProps || !document_.propSets.length) return false;
    if (setId !== undefined) return exportNeededMap[setId] === true;
    return document_.propSets.some((ps) => exportNeededMap[ps.spec.id] === true);
  }

  function applyExportNeeded(next: Record<string, boolean> | undefined): void {
    if (!next) return;
    exportNeededMap = { ...exportNeededMap, ...next };
  }

  async function runExport(setId: string, saveFirst: boolean): Promise<string> {
    if (!lab.exportProps) throw new Error('export is not configured');
    if (saveFirst) {
      await save(true);
      if (dirty().length) throw new Error('the file could not be saved first');
    }
    exportingNow = true;
    updateExportControls();
    try {
      const outcome = await lab.exportProps(setId);
      const message = typeof outcome === 'string' ? outcome : outcome.message;
      if (typeof outcome !== 'string' && outcome.exportNeeded) applyExportNeeded(outcome.exportNeeded);
      else exportNeededMap[setId] = false;
      clearExportError();
      return message;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      exportNeededMap[setId] = true;
      showExportError(`Export failed for ${setId}: ${message}`);
      throw error;
    } finally {
      exportingNow = false;
      if (!disposed) {
        updateExportControls();
        if (tab === 'props') show('props', shown);
      }
    }
  }

  const context: LabContext = {
    get document() {
      return document_;
    },
    get kit() {
      return document_.kits.find((one) => one.spec.id === kit) ?? null;
    },
    get set() {
      return document_.sets.find((one) => one.spec.id === set) ?? null;
    },
    get view() {
      return view;
    },
    textures: texturesFromUrls((id) => lab.texture?.(id, document_.textures.get(id) ?? null) ?? null, (path) => lab.image?.(path) ?? null),
    fileAt: (path) => lab.image?.(path)?.url ?? null,
    prefabs: Object.assign(
      (path: string) => {
        let file = read.get(path);
        if (!file) read.set(path, (file = lab.prefabs?.(path).catch(() => null) ?? Promise.resolve(null)));
        return file;
      },
      { anew: () => read.clear() },
    ),
    prefabFiles: () => lab.prefabFiles?.().catch(() => []) ?? Promise.resolve([]),
    images: () => (images ??= lab.images?.().catch(() => []) ?? Promise.resolve([])),
    apply: (files, id = shown) => {
      if (files.every((file, at) => file.text === document_.files[at].text)) return show(tab, id);
      const locked = files.find((file, at) => file.readonly && file.text !== document_.files[at].text);
      if (locked) {
        context.refuse(`${locked.path.split('/').pop()} is read only here.`);
        return show(tab, shown);
      }
      done.push({ files: document_.files, tab, id: shown });
      if (done.length > 200) done.shift();
      undone.length = 0;
      take(files);
      show(tab, id);
    },
    open: (to, id) => show(to, id),
    refuse: (message) => {
      refusals += 1;
      toast(message);
    },
    tell: (message) => toast(message),
    exportProps: lab.exportProps ? (id) => runExport(id, true) : null,
    exportNeeded: (id) => isExportNeeded(id),
    get exporting() {
      return exportingNow;
    },
  };

  const tabs: Record<LabTabId, LabTab> = { relief: new ReliefTab(context), pieces: new PieceTab(context), styles: new StyleTab(context), rooms: new RoomTab(context), models: new ModelTab(context), props: new PropTab(context) };

  const status = h('span', { class: 'as-vk-status', role: 'status' });
  const undoButton = button('Undo', 'Undo (Ctrl+Z)', () => undo(done, undone));
  const redoButton = button('Redo', 'Redo (Ctrl+Shift+Z)', () => undo(undone, done));
  const saveButton = button(lab.save ? 'Save' : 'Download', lab.save ? 'Save (Ctrl+S)' : 'Download the files that changed', () => void save(), 'primary');
  const exportBadge = h('span', { class: 'as-vk-export-badge', hidden: true }, 'Export needed');
  const exportLabel = h('span', {}, 'Export to the game');
  const exportButton = h(
    'button',
    {
      type: 'button',
      class: 'as-vk-btn as-vk-export-btn',
      title: 'Pack prop sets and write them into the configured export folder',
      hidden: true,
      onclick: () => void exportAllSets(true),
    },
    exportLabel,
    exportBadge,
  );
  const exportOnSaveToggle = check('Export on save', 'Automatically run export-prop-set right after Ctrl+S (errors show inline without blocking save)', exportOnSave, (on) => {
    exportOnSave = on;
    lab.onExportOnSaveChange?.(on);
  });
  exportOnSaveToggle.classList.add('as-vk-export-toggle');
  exportOnSaveToggle.hidden = true;
  const exportErrorText = h('span', {});
  const exportErrorBanner = h(
    'div',
    { class: 'as-vk-problems as-vk-export-error', role: 'alert', hidden: true },
    h('div', { class: 'as-vk-row' }, exportErrorText, h('span', { class: 'as-vk-spacer' }), button('Dismiss', 'Hide this export error', () => clearExportError())),
  );
  const report = h('button', { type: 'button', class: 'as-vk-btn as-vk-report', hidden: !lab.validate, onclick: () => (problems.hidden = !problems.hidden) });
  const problems = h('div', { class: 'as-vk-problems', hidden: true });
  const kits = h('select', { class: 'as-vk-select', title: 'Voxel kit', onchange: () => chooseKit(kits.value) });
  const sets = h('select', { class: 'as-vk-select', title: 'Surface set', onchange: () => ((set = sets.value), show(tab, null)) });
  const tabBar = segmented('What to work on', TABS, (id) => show(id, null));
  const panes = { list: h('div', { class: 'as-vk-list' }), editor: h('div', { class: 'as-vk-editor' }), stages: h('div', { class: 'as-vk-stage-area' }) };
  const root = h(
    'div',
    { class: 'as-vk-lab', tabIndex: -1, onkeydown: (event: KeyboardEvent) => key(event) },
    h('div', { class: 'as-vk-header' }, lab.header, kits, sets, tabBar.element, h('span', { class: 'as-vk-spacer' }), status, report, undoButton, redoButton, exportOnSaveToggle, exportButton, saveButton),
    exportErrorBanner,
    problems,
    h(
      'div',
      { class: 'as-vk-body' },
      panes.list,
      panes.editor,
      h(
        'div',
        { class: 'as-vk-preview' },
        viewBar(view, {
          onView: (now) => {
            view = now;
            for (const one of Object.values(tabs)) one.setView(now);
          },
          onDistance: (distance) => tabs[tab].setDistance(distance),
        }),
        panes.stages,
      ),
    ),
  );
  for (const { id } of TABS) {
    panes.list.append(tabs[id].list);
    panes.editor.append(tabs[id].editor);
    panes.stages.append(tabs[id].stages);
  }
  container.append(root);

  function dirty(): KitFile[] {
    return document_.files.filter((file) => saved.find((one) => one.path === file.path)?.text !== file.text);
  }

  function take(files: KitFile[]): void {
    document_ = readKitDocument(files);
    lab.onChange?.(given(files), dirty().length > 0);
    checkSoon();
  }

  function undo(from: Step[], to: Step[]): void {
    const step = from.pop();
    if (!step) return;
    to.push({ files: document_.files, tab, id: shown });
    take(step.files);
    show(step.tab, step.id);
  }

  function showExportError(message: string): void {
    exportErrorText.textContent = message;
    exportErrorBanner.hidden = false;
  }

  function clearExportError(): void {
    exportErrorText.textContent = '';
    exportErrorBanner.hidden = true;
  }

  function updateExportControls(): void {
    const canExport = Boolean(lab.exportProps && document_.propSets.length > 0);
    exportButton.hidden = !canExport;
    exportOnSaveToggle.hidden = !canExport;
    if (!canExport) return;
    const needed = isExportNeeded();
    exportButton.disabled = exportingNow;
    exportButton.classList.toggle('needs-export', needed && !exportingNow);
    exportLabel.textContent = exportingNow ? 'Exporting…' : 'Export to the game';
    exportBadge.hidden = !needed || exportingNow;
    exportButton.title = needed
      ? 'Source changes were saved since the last export — click to pack and export to the game'
      : 'Pack prop sets and write them into the configured export folder';
  }

  async function exportAllSets(saveFirst: boolean): Promise<void> {
    if (!lab.exportProps || !document_.propSets.length || exportingNow) return;
    if (saveFirst && dirty().length) {
      await save(true);
      if (dirty().length) return;
    }
    const messages: string[] = [];
    const errors: string[] = [];
    for (const ps of document_.propSets) {
      try {
        messages.push(await runExport(ps.spec.id, false));
      } catch (error) {
        errors.push(`${ps.spec.id}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (errors.length) {
      const text = `Export failed (${errors.join('; ')})`;
      showExportError(text);
      toast(text);
    } else if (messages.length) {
      clearExportError();
      toast(messages.join(' '));
    }
  }

  function show(to: LabTabId, id: string | null): void {
    const changed = to !== tab;
    tab = to;
    for (const one of TABS) {
      const here = tabs[one.id];
      here.list.hidden = here.editor.hidden = here.stages.hidden = one.id !== to;
    }
    tabBar.set(to);
    shown = tabs[to].show(id ?? (changed ? null : shown));
    root.dataset.tab = to;
    options(kits, document_.kits.map((one) => ({ value: one.spec.id, label: one.spec.name ?? one.spec.id })), kit ?? '');
    options(sets, document_.sets.map((one) => one.spec.id), set);
    kits.hidden = document_.kits.length < 2;
    sets.hidden = document_.sets.length < 2;
    undoButton.disabled = !done.length;
    redoButton.disabled = !undone.length;
    saveButton.disabled = !dirty().length;
    root.classList.toggle('dirty', dirty().length > 0);
    updateExportControls();
    lab.onRoute?.(shown ? `${to}/${shown.split('/').map(encodeURIComponent).join('/')}` : to);
  }

  function chooseKit(id: string): void {
    kit = id;
    const linked = context.kit && setOfKit(document_, context.kit.spec);
    if (linked) set = linked.spec.id;
    show(tab, null);
  }

  function open(route: string): void {
    const [to, ...id] = route.replace(/^\/+/, '').split('/');
    const found = TABS.find((one) => one.id === to);
    show(found?.id ?? tab, found && id.length ? decodeURIComponent(id.join('/')) : null);
  }

  async function save(skipAutoExport = false): Promise<void> {
    if (!settle()) return;
    const changed = dirty();
    if (!changed.length) return;
    const files = document_.files;
    saveButton.disabled = true;
    let savedOk = false;
    try {
      if (lab.save) {
        const res = await lab.save(changed);
        saved = files;
        savedOk = true;
        if (res && typeof res === 'object' && res.exportNeeded) {
          applyExportNeeded(res.exportNeeded);
        } else if (lab.exportProps) {
          for (const ps of document_.propSets) exportNeededMap[ps.spec.id] = true;
        }
        toast(`Saved ${changed.map((file) => file.path.split('/').pop()).join(', ')}`);
      } else {
        for (const file of changed) {
          download(file.path.split('/').pop() || 'kit.json', file.text, 'application/json');
        }
      }
    } catch (error) {
      toast(`Not saved: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (disposed) return;
    saveButton.disabled = !dirty().length;
    root.classList.toggle('dirty', dirty().length > 0);
    updateExportControls();
    if (tab === 'props') show('props', shown);
    lab.onChange?.(given(document_.files), dirty().length > 0);
    if (savedOk && !skipAutoExport && exportOnSave && lab.exportProps && document_.propSets.length > 0) {
      await exportAllSets(false);
    }
  }

  let checking: ReturnType<typeof setTimeout> | undefined;
  function checkSoon(delay = 400): void {
    if (!lab.validate) return;
    clearTimeout(checking);
    checking = setTimeout(async () => {
      const files = document_.files;
      try {
        const found = await lab.validate!(given(files));
        if (!disposed && files === document_.files) tell(found);
      } catch (error) {
        report.textContent = 'Not checked';
        report.title = error instanceof Error ? error.message : String(error);
      }
    }, delay);
  }

  function tell(found: KitReport): void {
    const count = (many: number, what: string) => `${many} ${what}${many === 1 ? '' : 's'}`;
    const all = [...found.problems.map((one) => ({ ...one, bad: true })), ...found.warnings.map((one) => ({ ...one, bad: false }))];
    report.classList.toggle('bad', found.problems.length > 0);
    report.classList.toggle('warn', !found.problems.length && found.warnings.length > 0);
    report.textContent = all.length
      ? [found.problems.length && count(found.problems.length, 'problem'), found.warnings.length && count(found.warnings.length, 'warning')].filter(Boolean).join(', ')
      : 'No problems';
    report.disabled = !all.length;
    if (!all.length) problems.hidden = true;
    fill(
      problems,
      all.map((one) => {
        const to = placeOf(document_, one);
        const place = to ? h('button', { type: 'button', class: 'as-vk-link', onclick: () => show(...to) }, one.path) : h('code', {}, one.path);
        return h('div', { class: one.bad ? 'bad' : 'warn' }, place, ' ', one.message);
      }),
    );
  }

  function key(event: KeyboardEvent): void {
    const typing = event.target instanceof HTMLElement && event.target.matches('input:not([type=range], [type=checkbox]), textarea, select');
    const command = event.ctrlKey || event.metaKey;
    const letter = event.key.toLowerCase();
    if (command && letter === 's') void save();
    else if (typing) return;
    else if (command && letter === 'z') undo(...(event.shiftKey ? ([undone, done] as const) : ([done, undone] as const)));
    else if (command && letter === 'y') undo(undone, done);
    else if (command || event.altKey || !tabs[tab].key(event)) return;
    event.preventDefault();
  }

  // A field tells of an edit only when it is left, so one that is still being typed in is kept here until then.
  root.addEventListener('input', (event) => (typed = event.target), true);
  root.addEventListener('change', () => (typed = null), true);

  /** Takes the edit of a field that was not left yet. False if it was refused. */
  function settle(): boolean {
    const field = typed;
    const before = refusals;
    typed = null;
    field?.dispatchEvent(new Event('change', { bubbles: true }));
    return refusals === before;
  }

  const leaving = (event: BeforeUnloadEvent) => {
    if (!settle() || dirty().length) event.preventDefault();
  };
  window.addEventListener('beforeunload', leaving);

  // A file of models opens on them, also a new one that has none yet.
  const first = document_.files[0];
  const kitless = !document_.kits.length && !document_.sets.some((one) => one.file === 0);
  const only = document_.propSets.length && !models ? 'props' : document_.tilesets.length ? 'rooms' : 'models';
  open(lab.route || (kitless && (models || document_.propSets.length || document_.tilesets.length || first.text.trim().length < 5) ? (models ? 'models' : only) : Object.keys(context.set?.spec.reliefs ?? {}).length || !kit ? 'relief' : 'pieces'));
  checkSoon(0);
  return {
    files: () => {
      settle();
      return given(document_.files);
    },
    dirty: () => {
      settle();
      return dirty().length > 0;
    },
    open: (route) => {
      settle();
      open(route);
    },
    save,
    dispose: () => {
      disposed = true;
      typed = null;
      clearTimeout(checking);
      window.removeEventListener('beforeunload', leaving);
      for (const one of Object.values(tabs)) one.dispose();
      root.remove();
    },
  };
}

/** The tab and the id of what a problem is about. */
function placeOf(document: KitDocument, { file, path }: KitProblem): [LabTabId, string] | null {
  const inFile = (at: number) => document.files[at].path === file;
  const under = (root: JsonPath) => {
    const start = root.reduce<string>((text, part) => text + (typeof part === 'number' ? `[${part}]` : `.${part}`), '$');
    return path.startsWith(start) && !/^\w/.test(path.slice(start.length));
  };
  const model = document.models.find((one) => inFile(one.file) && under(one.path));
  if (model) return ['models', model.spec.id];
  const shape = document.shapes.find((one) => inFile(one.file) && under(one.path));
  if (shape) return ['models', shape.key];
  const tileset = document.tilesets.find((one) => inFile(one.file) && under(one.path));
  if (tileset) return ['rooms', `tileset/${tileset.spec.id}`];
  const props = document.propSets.find((one) => inFile(one.file) && under(one.path));
  if (props) return ['props', [props.spec.id, /\.props\.([^.[]+)/.exec(path)?.[1]].filter(Boolean).join('/')];
  const theme = /\.themes\.([^.[]+)/.exec(path);
  if (theme) return ['rooms', `theme/${theme[1]}`];
  const where = /\.(reliefs|pieces|styles)\.([^.[]+)/.exec(path);
  return where && [({ reliefs: 'relief', pieces: 'pieces', styles: 'styles' } as const)[where[1] as 'reliefs' | 'pieces' | 'styles'], where[2]];
}
