import { dispatchStudioEvent } from '@asset-studio/viewer-core';
import { mountSplatViewer, type SplatViewerHandle } from './viewer.js';

/**
 * Self-contained `<as-splat-viewer>` Custom Element (zero server, zero importmaps).
 * Attributes: `manifest` (or `src`), `splat-url`, `clip`, `variant`, `bones`, `title`, `asset-id`.
 */
export class AsSplatViewerElement extends HTMLElement {
  static get observedAttributes(): string[] {
    return ['manifest', 'src', 'splat-url', 'clip', 'variant', 'bones', 'title'];
  }

  private handle: SplatViewerHandle | null = null;
  private stageEl: HTMLDivElement | null = null;
  private clipEl: HTMLSelectElement | null = null;
  private variantEl: HTMLSelectElement | null = null;
  private statusEl: HTMLSpanElement | null = null;
  private playing = true;
  private showBones = false;
  private annotator: { dispose(): void } | null = null;
  private _defectSubmitHandler: ((ticket: Record<string, unknown>) => unknown | Promise<unknown>) | null = null;

  /** Optional async handler set by host apps (e.g. FeedReviewView) so Save Ticket awaits persistence. */
  get defectSubmitHandler(): ((ticket: Record<string, unknown>) => unknown | Promise<unknown>) | null {
    return this._defectSubmitHandler;
  }

  set defectSubmitHandler(fn: ((ticket: Record<string, unknown>) => unknown | Promise<unknown>) | null) {
    this._defectSubmitHandler = typeof fn === 'function' ? fn : null;
  }

  get viewport(): SplatViewerHandle | null {
    return this.handle;
  }

  connectedCallback(): void {
    // Preserve defectSubmitHandler if a host framework assigned it before customElements.define upgraded this node.
    if (Object.prototype.hasOwnProperty.call(this, 'defectSubmitHandler')) {
      const pre = (this as unknown as Record<string, unknown>).defectSubmitHandler;
      delete (this as unknown as Record<string, unknown>).defectSubmitHandler;
      if (typeof pre === 'function') {
        this._defectSubmitHandler = pre as (ticket: Record<string, unknown>) => unknown | Promise<unknown>;
      }
    }
    if (this.stageEl) return;
    this.classList.add('as-splat-host');
    const title = this.getAttribute('title') || 'Splat Viewer';
    this.showBones = this.hasAttribute('bones') && this.getAttribute('bones') !== 'false';

    this.innerHTML = `
      <div class="sv-shell">
        <div class="sv-toolbar">
          <span class="sv-title" data-role="title">${title}</span>
          <select class="sv-select" data-role="clip" aria-label="Clip"></select>
          <select class="sv-select hidden" data-role="variant" aria-label="Variant"></select>
          <button class="sv-btn" data-act="play" type="button">Pause</button>
          <button class="sv-btn" data-act="fit" type="button">Fit</button>
          <button class="sv-btn ${this.showBones ? 'active' : ''}" data-act="bones" type="button">Bones</button>
          <button class="sv-btn" data-act="mark" type="button">Mark Defect</button>
          <span class="sv-spacer"></span>
          <span data-role="status" style="color:#94a3b8;">Loading…</span>
        </div>
        <div class="sv-stage" data-role="stage"></div>
      </div>
    `;

    this.stageEl = this.querySelector('[data-role="stage"]');
    this.clipEl = this.querySelector('[data-role="clip"]');
    this.variantEl = this.querySelector('[data-role="variant"]');
    this.statusEl = this.querySelector('[data-role="status"]');

    this.mountInner();

    const playBtn = this.querySelector<HTMLButtonElement>('[data-act="play"]');
    const bonesBtn = this.querySelector<HTMLButtonElement>('[data-act="bones"]');
    const markBtn = this.querySelector<HTMLButtonElement>('[data-act="mark"]');

    this.clipEl?.addEventListener('change', () => {
      const clip = this.clipEl!.value;
      this.handle?.setClip?.(clip);
      dispatchStudioEvent(this, 'as:clip-change', { clip });
    });
    this.variantEl?.addEventListener('change', () => {
      void this.handle?.setVariant(this.variantEl!.value || null);
    });
    playBtn?.addEventListener('click', () => {
      this.playing = !this.playing;
      this.handle?.setPlaying?.(this.playing);
      playBtn.textContent = this.playing ? 'Pause' : 'Play';
    });
    this.querySelector('[data-act="fit"]')?.addEventListener('click', () => this.handle?.fit());
    bonesBtn?.addEventListener('click', () => {
      this.showBones = !this.showBones;
      bonesBtn.classList.toggle('active', this.showBones);
      this.handle?.setShowBones(this.showBones);
    });
    markBtn?.addEventListener('click', () => {
      if (this.annotator) {
        this.annotator.dispose();
        this.annotator = null;
        markBtn.classList.remove('active');
        return;
      }
      const opened =
        this.handle?.openAnnotator({
          onClose: () => {
            this.annotator = null;
            markBtn.classList.remove('active');
          },
          onSaved: () => {
            this.annotator = null;
            markBtn.classList.remove('active');
          },
        }) ?? null;
      if (opened) {
        this.annotator = opened;
        markBtn.classList.add('active');
      }
    });
  }

  private mountInner(): void {
    if (!this.stageEl) return;
    this.handle?.dispose();
    const rawManifest = this.getAttribute('manifest') || this.getAttribute('src') || undefined;
    const rawSplat = this.getAttribute('splat-url') || undefined;
    const isDirectSplat = Boolean(rawManifest && /\.(?:vsplat|spz|bbbin)(?:[?#].*)?$/i.test(rawManifest));
    const manifestUrl = isDirectSplat ? undefined : rawManifest;
    const splatUrl = rawSplat || (isDirectSplat ? rawManifest : undefined);
    if (!manifestUrl && !splatUrl) {
      if (this.statusEl) this.statusEl.textContent = 'Set manifest="..." or splat-url="..."';
      return;
    }

    this.handle = mountSplatViewer(this.stageEl, {
      manifestUrl,
      splatUrl,
      clip: this.getAttribute('clip') || undefined,
      variant: this.getAttribute('variant') || undefined,
      showBones: this.showBones,
      assetMeta: {
        id: this.getAttribute('asset-id') || 'character',
        title: this.getAttribute('title') || undefined,
      },
      onDefectSubmit: async (ticket) => {
        if (this._defectSubmitHandler) {
          const saved = await this._defectSubmitHandler(ticket);
          dispatchStudioEvent(this, 'as:defect-mark', saved && typeof saved === 'object' ? saved : ticket);
          return saved;
        }
        const endpoint = this.getAttribute('tickets-endpoint');
        if (endpoint) {
          const res = await fetch(endpoint, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(ticket),
          });
          const data = await res.json().catch(() => null);
          if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);
          const saved = data?.defect ?? data?.ticket ?? data ?? ticket;
          dispatchStudioEvent(this, 'as:defect-mark', saved);
          return saved;
        }
        dispatchStudioEvent(this, 'as:defect-mark', ticket);
        return ticket;
      },
      onToast: (message) => {
        dispatchStudioEvent(this, 'as:toast', { message });
      },
      onReady: (info) => {
        if (this.clipEl) {
          this.clipEl.innerHTML = '';
          const seen = new Set<string>();
          const entries: Array<[string, string]> = [];
          for (const c of info.clips as Array<{ id: string; label?: string; name?: string }>) {
            if (seen.has(c.id)) continue;
            seen.add(c.id);
            entries.push([c.id, c.label || c.name || c.id]);
          }
          if (!seen.has('rest')) entries.push(['rest', 'Rest']);
          for (const [id, lbl] of entries) {
            const opt = document.createElement('option');
            opt.value = id;
            opt.textContent = lbl;
            this.clipEl.appendChild(opt);
          }
          const pb = this.handle?.getPlayback?.() as { clip?: string } | null;
          const activeClip = this.getAttribute('clip') || pb?.clip || info.clips[0]?.id || 'rest';
          this.clipEl.value = activeClip;
        }
        if (this.variantEl) {
          if (info.variants.length) {
            this.variantEl.classList.remove('hidden');
            this.variantEl.innerHTML = '<option value="">Default</option>';
            for (const v of info.variants) {
              const opt = document.createElement('option');
              opt.value = v;
              opt.textContent = v;
              this.variantEl.appendChild(opt);
            }
          } else {
            this.variantEl.classList.add('hidden');
          }
        }
        if (this.statusEl) this.statusEl.textContent = `Ready · ${info.joints} bones`;
        dispatchStudioEvent(this, 'as:ready', info);
      },
      onChange: (pb) => {
        if (!pb) return;
        const playing = Boolean(pb.playing);
        this.playing = playing;
        const playBtn = this.querySelector<HTMLButtonElement>('[data-act="play"]');
        if (playBtn) playBtn.textContent = playing ? 'Pause' : 'Play';
        if (this.clipEl && typeof pb.clip === 'string' && this.clipEl.value !== pb.clip) {
          this.clipEl.value = pb.clip;
        }
      },
      onError: (err) => {
        if (this.statusEl) this.statusEl.textContent = `Error: ${err.message}`;
        dispatchStudioEvent(this, 'as:error', { message: err.message });
      },
    });
  }

  attributeChangedCallback(name: string, oldVal: string | null, newVal: string | null): void {
    if (oldVal === newVal || !this.stageEl) return;
    if (name === 'manifest' || name === 'src' || name === 'splat-url') {
      this.mountInner();
    } else if (name === 'clip' && newVal) {
      this.handle?.setClip?.(newVal);
    } else if (name === 'variant') {
      void this.handle?.setVariant(newVal || null);
    } else if (name === 'bones') {
      this.showBones = newVal !== null && newVal !== 'false';
      this.handle?.setShowBones(this.showBones);
    } else if (name === 'title') {
      const el = this.querySelector('[data-role="title"]');
      if (el) el.textContent = newVal || 'Splat Viewer';
    }
  }

  disconnectedCallback(): void {
    this.annotator?.dispose();
    this.annotator = null;
    this.handle?.dispose();
    this.handle = null;
  }
}

export function defineSplatViewerElement(tagName = 'as-splat-viewer'): void {
  if (typeof customElements !== 'undefined' && !customElements.get(tagName)) {
    customElements.define(tagName, AsSplatViewerElement);
  }
}
