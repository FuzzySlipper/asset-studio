/**
 * The lab as a tab of Studio, from an entry of `asset-studio.json` alone:
 * `{ "id": "voxels", "label": "Voxel Lab", "preset": "voxel-kit", "config": { "files": ["modules/art/relief.json"] } }`.
 * Only here does the package speak to a server, and to the host it is given.
 */
import { button, fill, h, options } from './dom.js';
import { mountVoxelKitLab, type KitReport, type VoxelKitLabHandle } from './lab.js';
import type { KitFile } from './model.js';
import type { PrefabFile } from './overlays.js';

export interface VoxelKitWorkspaceHost {
  pluginId: string;
  /** Of the project, such as `/api/v1/p/game`. */
  apiBase: string;
  /** What to open: a file's id, then the lab's own route, such as `foundry/relief/plate`. */
  route?: string;
  navigate?: (route: string, options?: { replace?: boolean }) => void;
  onRouteChange?: (listener: (route: string) => void) => () => void;
  toast?: (message: string) => void;
}

interface FileRef {
  id: string;
  label: string;
  path: string;
  /** The folder that its prop sets are written to for the game. */
  export?: string;
  /** Whether asset-studio.json enables automatic export on save by default. */
  exportOnSave?: boolean;
}

interface Exported {
  folder: string;
  files: string[];
  objects: string[];
  meshes: string[];
  /** Files of the export before that it no longer has. */
  removed: string[];
  warnings: string[];
  exportNeeded?: Record<string, boolean>;
}

interface Opened {
  files: (KitFile & { sha256: string })[];
  textures: Record<string, { path: string; nearest: boolean }>;
  /** The id of the module that the first file is in. */
  module?: string;
  writable: boolean;
  writeReason: string;
  mainCheckoutGuard: boolean;
  exportNeeded?: Record<string, boolean>;
}

/** What was not saved when a lab was left, by project, plugin and file, so that changing tabs loses nothing. */
const left = new Map<string, { files: KitFile[]; saved: KitFile[]; hashes: Map<string, string> }>();

class Refused extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

export function mountVoxelKitWorkspace(container: HTMLElement, host: VoxelKitWorkspaceHost): () => void {
  const base = `${host.apiBase}/voxel-kit/${encodeURIComponent(host.pluginId)}`;
  const toast = host.toast ?? (() => undefined);
  let refs: FileRef[] = [];
  let open: { ref: FileRef; lab: VoxelKitLabHandle; saved: KitFile[]; hashes: Map<string, string> } | null = null;
  let unlocked = false;
  let turn = 0;

  const files = h('select', { class: 'as-vk-select', title: 'File', onchange: () => void load(files.value, '') });
  const unlock = button('Unlock main', 'Allow saving to the shared main checkout', () => {
    unlocked = true;
    if (open) void load(open.ref.id, route);
  });
  const locked = h('span', { class: 'as-vk-status' });
  const header = h('div', { class: 'as-vk-row' }, files, locked, unlock);
  const holder = h('div', { class: 'as-vk-container' });
  container.append(holder);
  let route = '';
  const urlOf = (ref: FileRef): string => `${base}/${encodeURIComponent(ref.id)}`;

  async function call<T>(url: string, init: RequestInit = {}): Promise<T> {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (unlocked) headers['X-Studio-Allow-Main-Edit'] = 'true';
    const response = await fetch(url, { ...init, headers });
    const data = (await response.json().catch(() => ({}))) as T & { error?: string };
    if (!response.ok) throw new Refused(data.error ?? `HTTP ${response.status}`, response.status);
    return data;
  }

  function leave(): void {
    if (!open) return;
    const key = urlOf(open.ref);
    if (open.lab.dirty()) left.set(key, { files: open.lab.files(), saved: open.saved, hashes: open.hashes });
    else left.delete(key);
    open.lab.dispose();
    open = null;
  }

  function fail(error: unknown, again: () => void): void {
    fill(
      holder,
      h('div', { class: 'as-vk-lab' }, h('div', { class: 'as-vk-header' }, header, h('span', { role: 'alert' }, error instanceof Error ? error.message : String(error)), button('Try again', 'Load it again', again))),
    );
  }

  async function load(id: string, to: string): Promise<void> {
    const ref = refs.find((one) => one.id === id) ?? refs[0];
    const mine = (turn += 1);
    leave();
    const url = urlOf(ref);
    try {
      const opened = await call<Opened>(url);
      if (mine !== turn) return;
      const kept = left.get(url);
      const saved = kept?.saved ?? opened.files.map(({ path, text, readonly }, at) => ({ path, text, ...(readonly ? { readonly } : {}), ...(at === 0 && opened.module ? { module: opened.module } : {}) }));
      const hashes = kept?.hashes ?? new Map(opened.files.map(({ path, sha256 }) => [path, sha256]));
      if (kept) toast('Changes you had not saved are back.');
      locked.textContent = opened.writable ? '' : 'Read only';
      locked.title = opened.writeReason;
      unlock.hidden = opened.writable || !opened.mainCheckoutGuard;
      options(files, refs.map((one) => ({ value: one.id, label: one.label })), ref.id);
      files.hidden = refs.length < 2;
      holder.replaceChildren();
      const assetUrl = (path: string) => `${host.apiBase}/plugin-assets/${encodeURIComponent(host.pluginId)}/${path.split('/').map(encodeURIComponent).join('/')}`;
      const exportOnSaveKey = `asset-studio:voxel-lab:export-on-save:${host.apiBase}:${host.pluginId}:${ref.id}`;
      const readExportOnSave = (): boolean => {
        try {
          const stored = window.localStorage?.getItem(exportOnSaveKey);
          if (stored === 'true') return true;
          if (stored === 'false') return false;
        } catch {
          // Ignore storage access errors in restricted embeds.
        }
        return ref.exportOnSave === true;
      };
      const lab = mountVoxelKitLab(holder, {
        files: kept?.files ?? saved,
        saved,
        header,
        toast: host.toast,
        texture: (texture) => {
          const found = opened.textures[texture];
          return found ? { url: assetUrl(found.path), nearest: found.nearest } : null;
        },
        // One outside the project is not served.
        image: (path) => (path.startsWith('../') ? null : { url: assetUrl(path), nearest: false }),
        images: async () => (await call<{ images: string[] }>(`${url}/images`)).images,
        prefabs: (path) => (path.startsWith('../') ? Promise.resolve(null) : call<PrefabFile>(`${url}/prefabs?path=${encodeURIComponent(path)}`)),
        prefabFiles: async () => (await call<{ files: string[] }>(`${url}/prefabs`)).files,
        exportNeeded: opened.exportNeeded,
        exportOnSave: readExportOnSave(),
        onExportOnSaveChange: (on) => {
          try {
            window.localStorage?.setItem(exportOnSaveKey, String(on));
          } catch {
            // Ignore storage access errors in restricted embeds.
          }
        },
        exportProps:
          ref.export && opened.writable
            ? async (set) => {
                const made = await call<Exported>(`${url}/export`, { method: 'POST', body: JSON.stringify({ set }) });
                const [objects, meshes] = [made.objects.length, made.meshes.length];
                const message = [`Wrote ${set}.json to ${made.folder}, with ${objects} breakable ${objects === 1 ? 'object' : 'objects'} and ${meshes} ${meshes === 1 ? 'mesh' : 'meshes'}.`, ...(made.removed.length ? [`Removed ${made.removed.join(' and ')}, which it no longer has.`] : []), ...made.warnings].join(' ');
                return { message, exportNeeded: made.exportNeeded };
              }
            : undefined,
        validate: (now) => call<KitReport>(`${url}/validate`, { method: 'POST', body: JSON.stringify({ files: now }) }),
        save: async (changed) => {
          try {
            const result = await call<{ files: { path: string; sha256: string }[]; exportNeeded?: Record<string, boolean> }>(url, {
              method: 'PUT',
              body: JSON.stringify({ files: changed.map(({ path, text }) => ({ path, text, sha256: hashes.get(path) })) }),
            });
            for (const file of result.files) hashes.set(file.path, file.sha256);
            if (open && open.ref.id === ref.id) open.saved = open.saved.map((file) => changed.find((one) => one.path === file.path) ?? file);
            return { exportNeeded: result.exportNeeded };
          } catch (error) {
            if (error instanceof Refused && error.status === 409) await conflict(error.message, url, hashes);
            else throw error;
          }
        },
        route: to,
        onRoute: (now) => {
          route = now;
          host.navigate?.(`/${encodeURIComponent(ref.id)}/${now}`, { replace: true });
        },
      });
      open = { ref, lab, saved, hashes };
    } catch (error) {
      if (mine === turn) fail(error, () => void load(ref.id, to));
    }
  }

  /** Somebody else wrote the file. Theirs is never overwritten without a word. */
  async function conflict(message: string, url: string, hashes: Map<string, string>): Promise<never> {
    const theirs = await call<Opened>(url);
    const mine = open;
    if (mine) {
      const overwrite = button('Overwrite it with mine', 'Save over what is on disk now', () => {
        for (const file of theirs.files) hashes.set(file.path, file.sha256);
        notice.remove();
        void mine.lab.save();
      });
      const reload = button('Drop mine and open it', 'Load the file as it is now; what you changed here is lost', () => {
        mine.lab.dispose();
        left.delete(url);
        open = null;
        void load(mine.ref.id, route);
      });
      const notice = h('div', { class: 'as-vk-problems', role: 'alert' }, h('div', { class: 'as-vk-row' }, `${message}.`, overwrite, reload));
      holder.querySelector('.as-vk-conflict')?.remove();
      notice.classList.add('as-vk-conflict');
      holder.querySelector('.as-vk-header')?.after(notice);
    }
    throw new Error(message);
  }

  function part(given: string): [string, string] {
    const [id, ...rest] = given.replace(/^\/+/, '').split('/');
    return [decodeURIComponent(id), rest.join('/')];
  }

  async function start(): Promise<void> {
    const mine = turn;
    try {
      const listed = await call<{ files: FileRef[] }>(base);
      if (mine !== turn) return;
      refs = listed.files;
      if (!refs.length) throw new Error('This plugin names no files. Give it "config": { "files": ["path/to/kit.json"] } in asset-studio.json.');
      await load(...part(host.route ?? ''));
    } catch (error) {
      if (mine === turn) fail(error, () => void start());
    }
  }

  const stopListening = host.onRouteChange?.((given) => {
    const [id, to] = part(given);
    if (open && (id === open.ref.id || !id)) {
      if (to && to !== route) open.lab.open(to);
    } else if (refs.some((one) => one.id === id)) void load(id, to);
  });
  void start();
  return () => {
    turn += 1;
    stopListening?.();
    leave();
    holder.remove();
  };
}
