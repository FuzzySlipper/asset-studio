import type { SoundBankEntry } from '@asset-studio/core';

/**
 * `<as-audio-bank>` — Web Audio API single-clip & randomized sound-bank auditioner
 * with live gain, pitch, jitter, and loop controls.
 */
export class AsAudioBankElement extends HTMLElement {
  static get observedAttributes(): string[] {
    return ['src', 'label'];
  }

  private entries: SoundBankEntry[] = [];
  private ctx: AudioContext | null = null;
  private buffers = new Map<string, AudioBuffer>();
  private activeSource: AudioBufferSourceNode | null = null;
  private gain = 0.85;
  private pitch = 1.0;
  private loop = false;
  private statusEl: HTMLSpanElement | null = null;
  private listEl: HTMLDivElement | null = null;

  set sounds(list: SoundBankEntry[]) {
    this.entries = [...list];
    this.renderEntries();
  }

  connectedCallback(): void {
    if (this.statusEl) return;
    this.classList.add('as-media-host');
    const src = this.getAttribute('src');
    if (src && !this.entries.length) {
      this.entries = [{ src, label: this.getAttribute('label') || src.split('/').pop() || 'Audio' }];
    }
    this.innerHTML = `
      <div class="as-media-shell">
        <div class="as-media-toolbar">
          <button type="button" class="as-media-btn active" data-act="play">Play / Random</button>
          <button type="button" class="as-media-btn" data-act="stop">Stop</button>
          <label class="as-media-meta">Gain <input data-role="gain" type="range" min="0" max="1.5" step="0.05" value="${this.gain}" /></label>
          <label class="as-media-meta">Pitch <input data-role="pitch" type="range" min="0.5" max="1.8" step="0.05" value="${this.pitch}" /></label>
          <label class="as-media-meta"><input data-role="loop" type="checkbox" /> Loop</label>
          <span class="as-media-spacer"></span>
          <span class="as-media-meta" data-role="status">Ready</span>
        </div>
        <div class="as-audio-list" data-role="list"></div>
      </div>
    `;
    this.statusEl = this.querySelector('[data-role="status"]');
    this.listEl = this.querySelector('[data-role="list"]');

    this.querySelector('[data-act="play"]')?.addEventListener('click', () => {
      if (!this.entries.length) return;
      const pick = this.entries[Math.floor(Math.random() * this.entries.length)];
      void this.playEntry(pick);
    });
    this.querySelector('[data-act="stop"]')?.addEventListener('click', () => this.stop());
    this.querySelector<HTMLInputElement>('[data-role="gain"]')?.addEventListener('input', (e) => {
      this.gain = Number((e.target as HTMLInputElement).value);
    });
    this.querySelector<HTMLInputElement>('[data-role="pitch"]')?.addEventListener('input', (e) => {
      this.pitch = Number((e.target as HTMLInputElement).value);
    });
    this.querySelector<HTMLInputElement>('[data-role="loop"]')?.addEventListener('change', (e) => {
      this.loop = (e.target as HTMLInputElement).checked;
    });

    this.renderEntries();
  }

  attributeChangedCallback(name: string, _old: string | null, val: string | null): void {
    if (name === 'src' && val) {
      this.entries = [{ src: val, label: this.getAttribute('label') || val.split('/').pop() || 'Audio' }];
      this.renderEntries();
    }
  }

  disconnectedCallback(): void {
    this.stop();
    void this.ctx?.close();
    this.ctx = null;
  }

  stop(): void {
    try {
      this.activeSource?.stop();
    } catch {
      // ignore if already stopped
    }
    this.activeSource = null;
    if (this.statusEl) this.statusEl.textContent = 'Stopped';
  }

  private renderEntries(): void {
    if (!this.listEl) return;
    this.listEl.innerHTML = '';
    for (const entry of this.entries) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'as-media-btn';
      btn.textContent = `▶ ${entry.label || entry.src.split('/').pop()}`;
      btn.addEventListener('click', () => void this.playEntry(entry));
      this.listEl.appendChild(btn);
    }
  }

  private async playEntry(entry: SoundBankEntry): Promise<void> {
    this.stop();
    if (!this.ctx) {
      const Ctor = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      this.ctx = new Ctor();
    }
    if (this.ctx.state === 'suspended') {
      await this.ctx.resume();
    }
    try {
      let buf = this.buffers.get(entry.src);
      if (!buf) {
        if (this.statusEl) this.statusEl.textContent = 'Decoding…';
        const res = await fetch(entry.src);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        buf = await this.ctx.decodeAudioData(await res.arrayBuffer());
        this.buffers.set(entry.src, buf);
      }
      const srcNode = this.ctx.createBufferSource();
      srcNode.buffer = buf;
      const pMin = entry.pitchMin ?? 1;
      const pMax = entry.pitchMax ?? 1;
      const randPitch = pMin + Math.random() * Math.max(0, pMax - pMin);
      srcNode.playbackRate.value = this.pitch * randPitch;
      srcNode.loop = this.loop;

      const gainNode = this.ctx.createGain();
      gainNode.gain.value = this.gain * (entry.gain ?? 1);
      srcNode.connect(gainNode);
      gainNode.connect(this.ctx.destination);
      srcNode.onended = () => {
        if (this.activeSource === srcNode && this.statusEl) {
          this.statusEl.textContent = `Ready · ${buf.duration.toFixed(2)}s`;
        }
      };
      this.activeSource = srcNode;
      srcNode.start();
      if (this.statusEl) {
        this.statusEl.textContent = `Playing · ${buf.duration.toFixed(2)}s @ ${srcNode.playbackRate.value.toFixed(2)}×`;
      }
    } catch (err) {
      if (this.statusEl) {
        this.statusEl.textContent = `Error: ${err instanceof Error ? err.message : String(err)}`;
      }
    }
  }
}

export function defineAudioBankElement(tagName = 'as-audio-bank'): void {
  if (typeof customElements !== 'undefined' && !customElements.get(tagName)) {
    customElements.define(tagName, AsAudioBankElement);
  }
}
