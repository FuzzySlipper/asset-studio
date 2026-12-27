/** `<as-voxel-kit-lab src="kit.json">`: the lab on a page of its own, with nothing to serve it but the files. */
import { h } from './dom.js';
import { mountVoxelKitLab, type VoxelKitLabHandle, type VoxelKitLabOptions } from './lab.js';
import type { KitFile } from './model.js';
import { prefabFileOf } from './overlays.js';

/** So that the package can be loaded where there is no page, as in tests. */
const Base = globalThis.HTMLElement ?? (class {} as typeof HTMLElement);

/**
 * Attributes: `src`, the URL of a file with a kit or a surface set; `companions`, URLs of files with the set or textures
 * or prefabs it uses, parted by spaces; `route`, what to open. Textures and images are found from the file that names them. `open` gives
 * it files from anywhere else. It sends `as-voxel-kit-change` whenever the files change, with `{ files, dirty }`.
 */
export class AsVoxelKitLabElement extends Base {
  static readonly observedAttributes = ['src', 'companions'];
  private lab: VoxelKitLabHandle | null = null;
  private turn = 0;

  connectedCallback(): void {
    this.classList.add('as-vk-host');
    if (!this.lab) void this.load();
  }

  disconnectedCallback(): void {
    this.turn += 1;
    this.close();
  }

  attributeChangedCallback(): void {
    if (this.isConnected) void this.load();
  }

  /** The files as they are now. */
  get files(): KitFile[] {
    return this.lab?.files() ?? [];
  }

  open(options: VoxelKitLabOptions): VoxelKitLabHandle {
    this.turn += 1;
    this.close();
    this.lab = mountVoxelKitLab(this.holder(), {
      ...options,
      onChange: (files, dirty) => {
        options.onChange?.(files, dirty);
        this.dispatchEvent(new CustomEvent('as-voxel-kit-change', { bubbles: true, detail: { files, dirty } }));
      },
    });
    return this.lab;
  }

  private async load(): Promise<void> {
    const src = this.getAttribute('src');
    if (!src) return;
    const turn = (this.turn += 1);
    const urls = [src, ...(this.getAttribute('companions') ?? '').split(/\s+/).filter(Boolean)].map((url) => new URL(url, this.ownerDocument.baseURI).href);
    try {
      const files = await Promise.all(
        urls.map(async (path) => {
          const response = await fetch(path);
          if (!response.ok) throw new Error(`${path}: HTTP ${response.status}`);
          return { path, text: await response.text() };
        }),
      );
      if (turn !== this.turn) return;
      this.open({
        files,
        texture: (_, asset) => asset && { url: new URL(asset.file, asset.definedIn).href, nearest: asset.nearest },
        image: (url) => ({ url, nearest: false }),
        prefabs: async (path) => {
          if (files.some((file) => file.path === path)) return prefabFileOf(path, files);
          const response = await fetch(path);
          return response.ok ? prefabFileOf(path, [{ path, text: await response.text() }, ...files]) : null;
        },
        prefabFiles: async () => files.map(({ path }) => path),
        route: this.getAttribute('route') ?? undefined,
      });
    } catch (error) {
      if (turn === this.turn) this.replaceChildren(h('p', { role: 'alert' }, error instanceof Error ? error.message : String(error)));
    }
  }

  private holder(): HTMLElement {
    const holder = h('div', { class: 'as-vk-container' });
    this.replaceChildren(holder);
    return holder;
  }

  private close(): void {
    this.lab?.dispose();
    this.lab = null;
  }
}

export function defineVoxelKitLabElement(name = 'as-voxel-kit-lab'): void {
  if (!customElements.get(name)) customElements.define(name, AsVoxelKitLabElement);
}
