import {
  buildAudioShareParams,
  computeTakeSlice,
  formatAudioTime,
  parseAudioTime,
  type AudioCompareConfig,
  type AudioCompareGroup,
  type AudioCompareNote,
  type AudioCompareRating,
  type AudioCompareState,
  type AudioCompareTake,
} from './audio-compare-logic.js';

export * from './audio-compare-logic.js';

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

async function copyTextWithFallback(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Non-HTTPS LAN origin blocks navigator.clipboard; fall through to execCommand.
    }
  }
  if (typeof document === 'undefined') return false;
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.setAttribute('readonly', '');
  ta.style.position = 'fixed';
  ta.style.top = '-9999px';
  ta.style.left = '-9999px';
  document.body.appendChild(ta);
  ta.select();
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } catch {
    ok = false;
  }
  document.body.removeChild(ta);
  return ok;
}

interface ScheduledCycle {
  windowStart: number;
  windowEnd: number;
  ctxStart: number;
  ctxEnd: number;
  sources: AudioBufferSourceNode[];
}

/**
 * `<as-audio-compare>` — Zero-server Web Audio synchronized A/B/C audio comparison player
 * with song-clock alignment, per-take origin offsets, unequal-tail silence handling,
 * editable loop ranges, section jump marks, loudness-match toggling, ratings, and timed notes.
 */
export class AsAudioCompareElement extends HTMLElement {
  private _config: AudioCompareConfig | null = null;
  private _notes: AudioCompareNote[] = [];
  private _ratings: Record<string, AudioCompareRating> = {};
  private _shareBaseUrl = '';
  private _initialState: Partial<AudioCompareState> | null = null;
  private _appliedInitial = false;

  // Current playback/UI state
  private groupId = '';
  private takeId = '';
  private songTime = 0;
  private loopStart: number | null = null;
  private loopEnd: number | null = null;
  private repeat = false;
  private useMatchedLevels = true;
  private playing = false;
  private loadingGroup = false;
  private statusMsg = '';

  // Note capture state
  private noteCapture: {
    groupId: string;
    takeId: string;
    itemName: string;
    songTime: number;
    includeLoop: boolean;
  } | null = null;
  private noteDraftText = '';

  // Web Audio graph & scheduler (for active group only)
  private ctx: AudioContext | null = null;
  private masterGain: GainNode | null = null;
  private takeGains = new Map<string, GainNode>();
  private decodedGroupId = '';
  private buffers = new Map<string, AudioBuffer>();
  private cycles: ScheduledCycle[] = [];
  private rafId = 0;
  private schedulerId: ReturnType<typeof setInterval> | null = null;
  private loadSeq = 0;
  private keyHandler: ((e: KeyboardEvent) => void) | null = null;

  set config(val: AudioCompareConfig | null) {
    const prevFirstGroup = this._config?.groups[0]?.id ?? '';
    const nextFirstGroup = val?.groups[0]?.id ?? '';
    this._config = val;
    if (!val || val.groups.length === 0) {
      this.stopPlayback(false);
      this.evictBuffers();
      this.render();
      return;
    }
    const stillHasGroup = val.groups.some((g) => g.id === this.groupId);
    if (!stillHasGroup || (!this._appliedInitial && prevFirstGroup !== nextFirstGroup)) {
      this.applyInitialOrDefaultGroup();
    } else {
      this.render();
    }
  }

  get config(): AudioCompareConfig | null {
    return this._config;
  }

  set notes(val: AudioCompareNote[]) {
    this._notes = Array.isArray(val) ? [...val] : [];
    this.renderNotesSection();
  }

  get notes(): AudioCompareNote[] {
    return this._notes;
  }

  set ratings(val: Record<string, AudioCompareRating>) {
    this._ratings = val ? { ...val } : {};
    this.renderRatingsUI();
  }

  get ratings(): Record<string, AudioCompareRating> {
    return this._ratings;
  }

  set shareBaseUrl(val: string) {
    this._shareBaseUrl = val || '';
  }

  set initialState(val: Partial<AudioCompareState> | null) {
    this._initialState = val;
    this._appliedInitial = false;
    if (this._config && this._config.groups.length > 0) {
      this.applyInitialOrDefaultGroup();
    }
  }

  /** Jump externally (e.g. from a note replay link) to a specific group, take, time, and optional loop. */
  public jumpToState(next: Partial<AudioCompareState>, autoPlay = false): void {
    const groups = this._config?.groups ?? [];
    if (groups.length === 0) return;
    const targetGroupId = next.groupId && groups.some((g) => g.id === next.groupId) ? next.groupId : this.groupId || groups[0].id;
    const groupChanged = targetGroupId !== this.groupId;
    if (groupChanged) {
      this.selectGroup(targetGroupId, false);
    }
    const grp = this.activeGroup();
    if (!grp) return;

    if (next.takeId && grp.takes.some((t) => t.id === next.takeId)) {
      this.takeId = next.takeId;
    }
    if (next.loopStart !== undefined && next.loopEnd !== undefined) {
      if (next.loopStart !== null && next.loopEnd !== null && next.loopEnd > next.loopStart) {
        this.loopStart = next.loopStart;
        this.loopEnd = next.loopEnd;
        this.repeat = next.repeat ?? true;
      } else {
        this.loopStart = null;
        this.loopEnd = null;
      }
    }
    if (typeof next.songTime === 'number' && Number.isFinite(next.songTime)) {
      this.songTime = this.clampSongTime(grp, next.songTime);
    }
    this.updateTakeGains(false);
    this.render();
    this.emitState();
    if (autoPlay) {
      void this.startPlayback();
    } else if (this.playing) {
      void this.restartAtCurrentTime();
    }
  }

  public getState(): AudioCompareState {
    return {
      groupId: this.groupId,
      takeId: this.takeId,
      songTime: Math.round(this.songTime * 100) / 100,
      loopStart: this.loopStart,
      loopEnd: this.loopEnd,
      repeat: this.repeat,
    };
  }

  public buildShareUrl(): string {
    const base = this._shareBaseUrl || (typeof window !== 'undefined' ? window.location.origin + window.location.pathname : '');
    const params = buildAudioShareParams(this.getState());
    const qs = params.toString();
    return qs ? `${base}?${qs}` : base;
  }

  connectedCallback(): void {
    this.classList.add('as-media-host', 'as-ac-host');
    if (!this.keyHandler) {
      this.keyHandler = (e: KeyboardEvent) => this.handleKeyDown(e);
      window.addEventListener('keydown', this.keyHandler);
    }
    if (this._config && !this.groupId) {
      this.applyInitialOrDefaultGroup();
    } else {
      this.render();
    }
  }

  disconnectedCallback(): void {
    if (this.keyHandler) {
      window.removeEventListener('keydown', this.keyHandler);
      this.keyHandler = null;
    }
    this.stopPlayback(false);
    this.evictBuffers();
    if (this.ctx) {
      void this.ctx.close();
      this.ctx = null;
      this.masterGain = null;
      this.takeGains.clear();
    }
  }

  private activeGroup(): AudioCompareGroup | null {
    if (!this._config) return null;
    return this._config.groups.find((g) => g.id === this.groupId) ?? this._config.groups[0] ?? null;
  }

  private activeTake(): AudioCompareTake | null {
    const g = this.activeGroup();
    if (!g) return null;
    return g.takes.find((t) => t.id === this.takeId) ?? g.takes[0] ?? null;
  }

  private clampSongTime(grp: AudioCompareGroup, t: number): number {
    const lo = grp.playableRange.start;
    const hi = grp.playableRange.end;
    if (!Number.isFinite(t)) return lo;
    return Math.min(hi, Math.max(lo, t));
  }

  private defaultStartForGroup(grp: AudioCompareGroup): number {
    if (grp.loop && grp.loop.end > grp.loop.start) {
      return this.clampSongTime(grp, grp.loop.start);
    }
    if (grp.commonRange) {
      return this.clampSongTime(grp, grp.commonRange.start);
    }
    return grp.playableRange.start;
  }

  private applyInitialOrDefaultGroup(): void {
    const groups = this._config?.groups ?? [];
    if (groups.length === 0) return;

    const init = this._initialState;
    const initGroup = init?.groupId && groups.find((g) => g.id === init.groupId) ? init.groupId : groups[0].id;
    this.selectGroup(initGroup, false);

    const grp = this.activeGroup();
    if (grp && init) {
      if (init.takeId && grp.takes.some((t) => t.id === init.takeId)) {
        this.takeId = init.takeId;
      }
      if (init.loopStart !== undefined && init.loopEnd !== undefined && init.loopStart !== null && init.loopEnd !== null && init.loopEnd > init.loopStart) {
        this.loopStart = this.clampSongTime(grp, init.loopStart);
        this.loopEnd = this.clampSongTime(grp, init.loopEnd);
        this.repeat = init.repeat ?? true;
      }
      if (typeof init.songTime === 'number' && Number.isFinite(init.songTime)) {
        this.songTime = this.clampSongTime(grp, init.songTime);
      }
    }
    this._appliedInitial = true;
    this.render();
    this.emitState();
  }

  private selectGroup(nextGroupId: string, shouldRender = true): void {
    const groups = this._config?.groups ?? [];
    const grp = groups.find((g) => g.id === nextGroupId) ?? groups[0];
    if (!grp) return;

    const changed = grp.id !== this.groupId;
    if (changed) {
      this.stopPlayback(false);
      // Evict previous group's AudioBuffers so only the active group stays decoded in memory.
      this.evictBuffers();
    }
    this.groupId = grp.id;
    this.takeId = grp.takes[0]?.id ?? '';
    this.useMatchedLevels = grp.levels === 'match';
    if (grp.loop && grp.loop.end > grp.loop.start) {
      this.loopStart = this.clampSongTime(grp, grp.loop.start);
      this.loopEnd = this.clampSongTime(grp, grp.loop.end);
      this.repeat = true;
    } else {
      this.loopStart = null;
      this.loopEnd = null;
      this.repeat = false;
    }
    this.songTime = this.defaultStartForGroup(grp);
    this.statusMsg = '';
    this.noteCapture = null;

    if (shouldRender) {
      this.render();
      this.emitState();
    }
  }

  private evictBuffers(): void {
    this.buffers.clear();
    this.decodedGroupId = '';
    for (const g of this.takeGains.values()) {
      try {
        g.disconnect();
      } catch {
        // ignore
      }
    }
    this.takeGains.clear();
  }

  private ensureAudioContext(): AudioContext {
    if (!this.ctx) {
      const Ctor =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      this.ctx = new Ctor();
      this.masterGain = this.ctx.createGain();
      this.masterGain.gain.value = 1.0;
      this.masterGain.connect(this.ctx.destination);
    }
    return this.ctx;
  }

  private async ensureGroupDecoded(grp: AudioCompareGroup): Promise<boolean> {
    const ctx = this.ensureAudioContext();
    if (this.decodedGroupId === grp.id && this.buffers.size === grp.takes.length) {
      return true;
    }
    const seq = ++this.loadSeq;
    this.loadingGroup = true;
    this.statusMsg = `Loading ${grp.takes.length} take${grp.takes.length === 1 ? '' : 's'}…`;
    this.updateTransportDOM();

    try {
      this.evictBuffers();
      // Deduplicate fetches when two takes share the same src URL.
      const uniqueUrls = Array.from(new Set(grp.takes.map((t) => t.src)));
      const decodedByUrl = new Map<string, AudioBuffer>();
      await Promise.all(
        uniqueUrls.map(async (url) => {
          const res = await fetch(url);
          if (!res.ok) throw new Error(`HTTP ${res.status} loading ${url}`);
          const arr = await res.arrayBuffer();
          const buf = await ctx.decodeAudioData(arr);
          decodedByUrl.set(url, buf);
        }),
      );
      if (seq !== this.loadSeq) return false;

      for (const tk of grp.takes) {
        const buf = decodedByUrl.get(tk.src);
        if (buf) this.buffers.set(tk.id, buf);
        const gn = ctx.createGain();
        gn.gain.value = 0;
        gn.connect(this.masterGain!);
        this.takeGains.set(tk.id, gn);
      }
      this.decodedGroupId = grp.id;
      this.loadingGroup = false;
      this.statusMsg = '';
      this.updateTransportDOM();
      return true;
    } catch (err) {
      if (seq === this.loadSeq) {
        this.loadingGroup = false;
        this.statusMsg = `Audio load failed: ${err instanceof Error ? err.message : String(err)}`;
        this.updateTransportDOM();
      }
      return false;
    }
  }

  private effectiveGainForTake(tk: AudioCompareTake): number {
    if (!this.useMatchedLevels) return 1.0;
    return Number.isFinite(tk.gain) && tk.gain > 0 ? tk.gain : 1.0;
  }

  private updateTakeGains(smooth = true): void {
    const ctx = this.ctx;
    const grp = this.activeGroup();
    if (!ctx || !grp) return;
    const now = ctx.currentTime;
    for (const tk of grp.takes) {
      const gn = this.takeGains.get(tk.id);
      if (!gn) continue;
      const target = tk.id === this.takeId ? this.effectiveGainForTake(tk) : 0;
      gn.gain.cancelScheduledValues(now);
      if (smooth && this.playing) {
        gn.gain.setTargetAtTime(target, now, 0.012);
      } else {
        gn.gain.setValueAtTime(target, now);
      }
    }
  }

  private activeLoopWindow(grp: AudioCompareGroup): { start: number; end: number; isLoop: boolean } {
    if (this.loopStart !== null && this.loopEnd !== null && this.loopEnd > this.loopStart + 0.05) {
      return { start: this.loopStart, end: this.loopEnd, isLoop: true };
    }
    return { start: grp.playableRange.start, end: grp.playableRange.end, isLoop: false };
  }

  private scheduleCycle(grp: AudioCompareGroup, windowStart: number, windowEnd: number, ctxStart: number): ScheduledCycle {
    const ctx = this.ctx!;
    const cycleDur = Math.max(0.01, windowEnd - windowStart);
    const sources: AudioBufferSourceNode[] = [];

    for (const tk of grp.takes) {
      const buf = this.buffers.get(tk.id);
      const gn = this.takeGains.get(tk.id);
      if (!buf || !gn) continue;
      const slice = computeTakeSlice(tk.origin, buf.duration, windowStart, windowEnd);
      if (!slice) continue;
      const src = ctx.createBufferSource();
      src.buffer = buf;
      src.connect(gn);
      src.start(ctxStart + slice.delaySec, slice.bufferOffset, slice.playDuration);
      sources.push(src);
    }

    return {
      windowStart,
      windowEnd,
      ctxStart,
      ctxEnd: ctxStart + cycleDur,
      sources,
    };
  }

  private computeLiveSongTime(): number {
    if (!this.playing || !this.ctx || this.cycles.length === 0) {
      return this.songTime;
    }
    const now = this.ctx.currentTime;
    for (const c of this.cycles) {
      if (now < c.ctxStart) {
        return c.windowStart;
      }
      if (now >= c.ctxStart && now <= c.ctxEnd) {
        return c.windowStart + (now - c.ctxStart);
      }
    }
    const last = this.cycles[this.cycles.length - 1];
    return last.windowEnd;
  }

  private async startPlayback(): Promise<void> {
    const grp = this.activeGroup();
    if (!grp || grp.takes.length === 0) return;

    const ctx = this.ensureAudioContext();
    if (ctx.state === 'suspended') {
      await ctx.resume();
    }
    const ready = await this.ensureGroupDecoded(grp);
    if (!ready) return;

    this.stopNodesOnly();

    const win = this.activeLoopWindow(grp);
    // If playhead sits at or past the end of the active window, restart from window start.
    if (this.songTime >= win.end - 0.03 || (win.isLoop && this.repeat && this.songTime < win.start - 0.03)) {
      this.songTime = win.start;
    }

    const firstEnd = this.repeat || win.isLoop ? Math.max(this.songTime + 0.05, win.end) : grp.playableRange.end;
    const when = ctx.currentTime + 0.025;
    this.cycles = [this.scheduleCycle(grp, this.songTime, Math.min(firstEnd, grp.playableRange.end), when)];

    this.playing = true;
    // Fade in smoothly from zero to avoid initial click.
    for (const tk of grp.takes) {
      const gn = this.takeGains.get(tk.id);
      if (!gn) continue;
      const target = tk.id === this.takeId ? this.effectiveGainForTake(tk) : 0;
      gn.gain.cancelScheduledValues(ctx.currentTime);
      gn.gain.setValueAtTime(0, ctx.currentTime);
      gn.gain.setTargetAtTime(target, when, 0.01);
    }

    this.startSchedulers();
    this.updateTransportDOM();
  }

  private async restartAtCurrentTime(): Promise<void> {
    const grp = this.activeGroup();
    if (!grp) return;
    this.stopNodesOnly();
    await this.startPlayback();
  }

  private stopNodesOnly(): void {
    const ctx = this.ctx;
    const now = ctx ? ctx.currentTime : 0;
    for (const gn of this.takeGains.values()) {
      if (ctx) {
        gn.gain.cancelScheduledValues(now);
        gn.gain.setTargetAtTime(0, now, 0.006);
      }
    }
    for (const c of this.cycles) {
      for (const s of c.sources) {
        try {
          s.stop(now + 0.03);
        } catch {
          // already ended
        }
      }
    }
    this.cycles = [];
  }

  private stopPlayback(emit = true): void {
    if (this.playing) {
      this.songTime = this.computeLiveSongTime();
    }
    this.playing = false;
    cancelAnimationFrame(this.rafId);
    this.rafId = 0;
    if (this.schedulerId !== null) {
      clearInterval(this.schedulerId);
      this.schedulerId = null;
    }
    this.stopNodesOnly();
    this.updateTransportDOM();
    if (emit) this.emitState();
  }

  private startSchedulers(): void {
    if (this.schedulerId !== null) clearInterval(this.schedulerId);
    this.schedulerId = setInterval(() => this.maintainSchedule(), 40);

    cancelAnimationFrame(this.rafId);
    const loopTick = () => {
      if (!this.playing) return;
      this.maintainSchedule();
      this.songTime = this.computeLiveSongTime();
      this.updateTransportDOM();
      this.rafId = requestAnimationFrame(loopTick);
    };
    this.rafId = requestAnimationFrame(loopTick);
  }

  private maintainSchedule(): void {
    if (!this.playing || !this.ctx) return;
    const grp = this.activeGroup();
    if (!grp || this.cycles.length === 0) return;

    const now = this.ctx.currentTime;
    // Prune completed past cycles (keep at least the current/last one).
    while (this.cycles.length > 1 && now > this.cycles[0].ctxEnd + 0.05) {
      this.cycles.shift();
    }

    const last = this.cycles[this.cycles.length - 1];
    if (this.repeat) {
      const win = this.activeLoopWindow(grp);
      // Schedule next loop cycle 0.25s ahead of the boundary for gapless repetition.
      if (last.ctxEnd - now < 0.25 && win.end > win.start + 0.05) {
        this.cycles.push(this.scheduleCycle(grp, win.start, win.end, last.ctxEnd));
      }
    } else if (now >= last.ctxEnd + 0.01) {
      // Reached end without repeat: stop cleanly at the end.
      const win = this.activeLoopWindow(grp);
      this.songTime = win.start;
      this.stopPlayback(true);
    }
  }

  private seekTo(targetSongTime: number): void {
    const grp = this.activeGroup();
    if (!grp) return;
    const clamped = this.clampSongTime(grp, targetSongTime);
    const wasPlaying = this.playing;
    if (wasPlaying) {
      this.stopNodesOnly();
    }
    this.songTime = clamped;
    this.updateTransportDOM();
    this.emitState();
    if (wasPlaying) {
      void this.startPlayback();
    }
  }

  private selectTake(nextTakeId: string): void {
    const grp = this.activeGroup();
    if (!grp || !grp.takes.some((t) => t.id === nextTakeId)) return;
    if (this.takeId === nextTakeId) return;
    this.takeId = nextTakeId;
    this.updateTakeGains(true);
    this.renderTakeButtons();
    this.updateTransportDOM();
    this.renderRatingsUI();
    if (!this.noteCapture) {
      this.renderNoteCaptureBadge();
    }
    this.emitState();
  }

  private setLoopRange(start: number | null, end: number | null): void {
    const grp = this.activeGroup();
    if (!grp) return;
    if (start === null || end === null || end <= start + 0.05) {
      this.loopStart = null;
      this.loopEnd = null;
    } else {
      this.loopStart = Math.round(this.clampSongTime(grp, start) * 100) / 100;
      this.loopEnd = Math.round(this.clampSongTime(grp, end) * 100) / 100;
      if (this.loopEnd <= this.loopStart + 0.05) {
        this.loopStart = null;
        this.loopEnd = null;
      } else {
        this.repeat = true;
      }
    }
    this.renderLoopBar();
    this.updateTransportDOM();
    this.emitState();
    if (this.playing) {
      void this.restartAtCurrentTime();
    }
  }

  private captureCurrentMomentForNote(): void {
    const grp = this.activeGroup();
    const tk = this.activeTake();
    if (!grp || !tk) return;
    const liveT = this.playing ? this.computeLiveSongTime() : this.songTime;
    this.noteCapture = {
      groupId: grp.id,
      takeId: tk.id,
      itemName: tk.itemName || '',
      songTime: Math.round(liveT * 100) / 100,
      includeLoop: this.loopStart !== null && this.loopEnd !== null,
    };
    this.renderNoteCaptureBadge();
  }

  private handleKeyDown(e: KeyboardEvent): void {
    if (!this._config || !this.isConnected) return;
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const target = e.target as HTMLElement | null;
    const tag = target?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target?.isContentEditable) return;

    const grp = this.activeGroup();
    if (!grp) return;

    if (e.code === 'Space') {
      e.preventDefault();
      if (this.playing) this.stopPlayback(true);
      else void this.startPlayback();
      return;
    }
    if (e.key >= '1' && e.key <= '9') {
      const idx = Number(e.key) - 1;
      if (idx < grp.takes.length) {
        e.preventDefault();
        this.selectTake(grp.takes[idx].id);
      }
      return;
    }
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      e.preventDefault();
      const delta = e.key === 'ArrowRight' ? 2 : -2;
      const live = this.playing ? this.computeLiveSongTime() : this.songTime;
      this.seekTo(live + delta);
      return;
    }
    if (e.key === 'l' || e.key === 'L') {
      e.preventDefault();
      this.repeat = !this.repeat;
      this.renderLoopBar();
      this.emitState();
      if (this.playing) void this.restartAtCurrentTime();
      return;
    }
    if (e.key === '[') {
      e.preventDefault();
      const live = this.playing ? this.computeLiveSongTime() : this.songTime;
      const end = this.loopEnd !== null && this.loopEnd > live + 0.1 ? this.loopEnd : grp.playableRange.end;
      this.setLoopRange(live, end);
      return;
    }
    if (e.key === ']') {
      e.preventDefault();
      const live = this.playing ? this.computeLiveSongTime() : this.songTime;
      const start = this.loopStart !== null && this.loopStart < live - 0.1 ? this.loopStart : grp.playableRange.start;
      this.setLoopRange(start, live);
      return;
    }
    if (e.key === 'n' || e.key === 'N') {
      e.preventDefault();
      this.captureCurrentMomentForNote();
      const ta = this.querySelector<HTMLTextAreaElement>('[data-role="note-input"]');
      ta?.focus();
    }
  }

  private emitState(): void {
    this.dispatchEvent(
      new CustomEvent('as-audio-state', {
        detail: this.getState(),
        bubbles: true,
      }),
    );
  }

  private render(): void {
    const grp = this.activeGroup();
    if (!grp) {
      this.innerHTML = `<div class="as-ac-empty">No audio comparison groups loaded.</div>`;
      return;
    }

    const groups = this._config?.groups ?? [];
    const spanStart = grp.playableRange.start;
    const spanEnd = Math.max(spanStart + 0.1, grp.playableRange.end);
    const hasMatchGains = grp.levels === 'match';

    const ticks = this.buildTickLabels(spanStart, spanEnd);
    const warningsHtml =
      grp.warnings && grp.warnings.length > 0
        ? `<div class="as-ac-warnings">${grp.warnings.map((w) => `<div class="as-ac-warning">⚠ ${escapeHtml(w)}</div>`).join('')}</div>`
        : '';

    this.innerHTML = `
      <div class="as-ac-shell">
        <div class="as-ac-sticky">
          <div class="as-ac-transport-head">
            <div class="as-ac-clock-wrap">
              <strong class="as-ac-clock" data-role="clock">${formatAudioTime(this.songTime)}</strong>
              <span class="as-ac-take-now" data-role="active-label"></span>
            </div>
            <div class="as-ac-head-actions">
              ${
                hasMatchGains
                  ? `<button type="button" class="as-ac-chip ${this.useMatchedLevels ? 'active' : ''}" data-act="toggle-levels" title="Toggle loudness-matched gain trims vs original mix levels">
                      ${this.useMatchedLevels ? 'Levels: Matched' : 'Levels: Original'}
                    </button>`
                  : `<span class="as-ac-chip muted" title="Stems keep their original mix levels">Levels: Preserve</span>`
              }
              <button type="button" class="as-ac-btn" data-act="copy-link" title="Copy deep link to this group, take, time, and loop">🔗 Copy link</button>
            </div>
          </div>

          <div class="as-ac-scrub-wrap">
            <div class="as-ac-track-overlay" data-role="track-overlay"></div>
            <input
              class="as-ac-scrub"
              data-role="scrub"
              type="range"
              min="${spanStart}"
              max="${spanEnd}"
              step="0.01"
              value="${this.songTime}"
              aria-label="Song position"
            />
          </div>
          <div class="as-ac-ticks">
            ${ticks.map((t) => `<span>${formatAudioTime(t, false)}</span>`).join('')}
          </div>

          <div class="as-ac-controls">
            <button type="button" class="as-ac-btn as-ac-btn-play" data-act="play" title="Play / Pause (Space)">▶ Play</button>
            <button type="button" class="as-ac-btn" data-act="restart" title="Jump to loop or excerpt start">↺ Start</button>
            <label class="as-ac-check" title="Repeat loop or full excerpt (L)">
              <input type="checkbox" data-role="repeat" ${this.repeat ? 'checked' : ''} /> Repeat
            </label>
            <span class="as-ac-spacer"></span>
            <div class="as-ac-loop-group" data-role="loop-bar"></div>
          </div>
          <div class="as-ac-status" data-role="status"></div>
        </div>

        <div class="as-ac-body">
          ${
            groups.length > 1
              ? `<nav class="as-ac-groups" role="tablist" aria-label="Comparison groups">
                  ${groups
                    .map(
                      (g) => `
                    <button
                      type="button"
                      role="tab"
                      class="as-ac-group-tab ${g.id === grp.id ? 'active' : ''}"
                      aria-selected="${g.id === grp.id ? 'true' : 'false'}"
                      data-group="${escapeHtml(g.id)}"
                    >${escapeHtml(g.title || g.id)}</button>
                  `,
                    )
                    .join('')}
                </nav>`
              : ''
          }

          ${grp.question ? `<div class="as-ac-question">${escapeHtml(grp.question)}</div>` : ''}
          ${warningsHtml}

          <section class="as-ac-section">
            <div class="as-ac-section-head">
              <span class="as-ac-label">Takes</span>
              <span class="as-ac-hint">Keys 1–${Math.min(9, grp.takes.length)} · Space play · ←/→ ±2s</span>
            </div>
            <div class="as-ac-takes" role="group" aria-label="Compare takes" data-role="takes"></div>
            <div class="as-ac-take-detail" data-role="take-detail"></div>
          </section>

          ${
            grp.marks && grp.marks.length > 0
              ? `<section class="as-ac-section">
                  <div class="as-ac-section-head">
                    <span class="as-ac-label">Jump to Passage</span>
                  </div>
                  <div class="as-ac-marks" data-role="marks">
                    ${grp.marks
                      .map(
                        (m) => `
                      <button type="button" class="as-ac-mark-btn" data-jump="${m.at}">
                        <span class="as-ac-mark-time">${formatAudioTime(m.at, m.at % 1 !== 0)}</span>
                        <span>${escapeHtml(m.label || 'Mark')}</span>
                      </button>
                    `,
                      )
                      .join('')}
                  </div>
                </section>`
              : ''
          }

          <section class="as-ac-section as-ac-ratings-row" data-role="ratings-bar"></section>

          <section class="as-ac-section as-ac-notes-section">
            <div class="as-ac-section-head">
              <span class="as-ac-label">Timed Notes</span>
              <span class="as-ac-hint">Press N or focus box to pin current take &amp; time</span>
            </div>
            <div class="as-ac-note-composer">
              <div class="as-ac-note-capture" data-role="note-capture"></div>
              <textarea
                class="as-ac-note-input"
                data-role="note-input"
                rows="2"
                placeholder="Leave a timed note (e.g. 'I lose the fiddle here')…"
              >${escapeHtml(this.noteDraftText)}</textarea>
              <div class="as-ac-note-actions">
                <label class="as-ac-check">
                  <input type="checkbox" data-role="note-include-loop" ${this.loopStart !== null && this.loopEnd !== null ? 'checked' : ''} />
                  Attach loop range
                </label>
                <div class="as-ac-btn-inline">
                  <button type="button" class="as-ac-btn as-ac-btn-sm" data-act="refresh-capture" title="Update pinned timestamp to current playhead">⏱ Pin now</button>
                  <button type="button" class="as-ac-btn as-ac-btn-primary" data-act="submit-note">Add Timed Note</button>
                </div>
              </div>
            </div>
            <div class="as-ac-notes-list" data-role="notes-list"></div>
          </section>
        </div>
      </div>
    `;

    this.bindEvents();
    this.renderLoopBar();
    this.renderTakeButtons();
    this.renderRatingsUI();
    this.renderNoteCaptureBadge();
    this.renderNotesSection();
    this.updateTransportDOM();
  }

  private buildTickLabels(start: number, end: number): number[] {
    const count = 4;
    const out: number[] = [];
    for (let i = 0; i <= count; i++) {
      out.push(start + ((end - start) * i) / count);
    }
    return out;
  }

  private bindEvents(): void {
    this.querySelector('[data-act="play"]')?.addEventListener('click', () => {
      if (this.playing) this.stopPlayback(true);
      else void this.startPlayback();
    });
    this.querySelector('[data-act="restart"]')?.addEventListener('click', () => {
      const grp = this.activeGroup();
      if (!grp) return;
      const win = this.activeLoopWindow(grp);
      this.seekTo(win.start);
    });
    this.querySelector<HTMLInputElement>('[data-role="repeat"]')?.addEventListener('change', (e) => {
      this.repeat = (e.target as HTMLInputElement).checked;
      this.emitState();
      if (this.playing) void this.restartAtCurrentTime();
    });
    this.querySelector<HTMLInputElement>('[data-role="scrub"]')?.addEventListener('input', (e) => {
      this.seekTo(Number((e.target as HTMLInputElement).value));
    });
    this.querySelector('[data-act="toggle-levels"]')?.addEventListener('click', () => {
      this.useMatchedLevels = !this.useMatchedLevels;
      this.updateTakeGains(true);
      const btn = this.querySelector<HTMLButtonElement>('[data-act="toggle-levels"]');
      if (btn) {
        btn.classList.toggle('active', this.useMatchedLevels);
        btn.textContent = this.useMatchedLevels ? 'Levels: Matched' : 'Levels: Original';
      }
      this.renderTakeButtons();
    });
    this.querySelector('[data-act="copy-link"]')?.addEventListener('click', async () => {
      const url = this.buildShareUrl();
      const copied = await copyTextWithFallback(url);
      this.statusMsg = copied ? `Copied link: ${url}` : `Link: ${url}`;
      this.updateTransportDOM();
      this.dispatchEvent(new CustomEvent('as-audio-copy-link', { detail: { url, copied }, bubbles: true }));
    });

    this.querySelectorAll<HTMLButtonElement>('[data-group]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const gid = btn.dataset.group;
        if (gid) this.selectGroup(gid, true);
      });
    });

    this.querySelectorAll<HTMLButtonElement>('[data-jump]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const t = Number(btn.dataset.jump);
        if (Number.isFinite(t)) this.seekTo(t);
      });
    });

    const noteInput = this.querySelector<HTMLTextAreaElement>('[data-role="note-input"]');
    noteInput?.addEventListener('focus', () => {
      if (!this.noteCapture) {
        this.captureCurrentMomentForNote();
      }
    });
    noteInput?.addEventListener('input', () => {
      this.noteDraftText = noteInput.value;
      if (!this.noteCapture && this.noteDraftText.trim()) {
        this.captureCurrentMomentForNote();
      }
    });
    noteInput?.addEventListener('keydown', (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
        e.preventDefault();
        this.submitNote();
      }
    });

    this.querySelector('[data-act="refresh-capture"]')?.addEventListener('click', () => {
      this.captureCurrentMomentForNote();
    });
    this.querySelector('[data-act="submit-note"]')?.addEventListener('click', () => {
      this.submitNote();
    });
  }

  private submitNote(): void {
    const grp = this.activeGroup();
    const tk = this.activeTake();
    if (!grp || !tk) return;
    const text = this.noteDraftText.trim();
    if (!text) return;

    if (!this.noteCapture) {
      this.captureCurrentMomentForNote();
    }
    const cap = this.noteCapture!;
    const includeLoop = this.querySelector<HTMLInputElement>('[data-role="note-include-loop"]')?.checked ?? false;
    const hasLoop = includeLoop && this.loopStart !== null && this.loopEnd !== null && this.loopEnd > this.loopStart;

    this.dispatchEvent(
      new CustomEvent('as-audio-note-add', {
        detail: {
          groupId: cap.groupId,
          takeId: cap.takeId,
          itemName: cap.itemName,
          songTime: cap.songTime,
          loopStart: hasLoop ? this.loopStart : null,
          loopEnd: hasLoop ? this.loopEnd : null,
          text,
        },
        bubbles: true,
      }),
    );

    this.noteDraftText = '';
    this.noteCapture = null;
    const ta = this.querySelector<HTMLTextAreaElement>('[data-role="note-input"]');
    if (ta) ta.value = '';
    this.renderNoteCaptureBadge();
  }

  private renderLoopBar(): void {
    const bar = this.querySelector('[data-role="loop-bar"]');
    const grp = this.activeGroup();
    if (!bar || !grp) return;

    const aVal = this.loopStart !== null ? formatAudioTime(this.loopStart) : '';
    const bVal = this.loopEnd !== null ? formatAudioTime(this.loopEnd) : '';

    bar.innerHTML = `
      <span class="as-ac-loop-label">Loop</span>
      <input class="as-ac-time-in" data-role="loop-a" type="text" value="${escapeHtml(aVal)}" placeholder="${formatAudioTime(grp.playableRange.start)}" aria-label="Loop start" />
      <span class="as-ac-loop-sep">–</span>
      <input class="as-ac-time-in" data-role="loop-b" type="text" value="${escapeHtml(bVal)}" placeholder="${formatAudioTime(grp.playableRange.end)}" aria-label="Loop end" />
      <button type="button" class="as-ac-btn as-ac-btn-sm" data-act="set-a" title="Set loop start to current playhead ([)">A</button>
      <button type="button" class="as-ac-btn as-ac-btn-sm" data-act="set-b" title="Set loop end to current playhead (])">B</button>
      ${this.loopStart !== null ? `<button type="button" class="as-ac-btn as-ac-btn-sm" data-act="clear-loop" title="Clear loop range">✕</button>` : ''}
    `;

    const applyInputs = () => {
      const rawA = bar.querySelector<HTMLInputElement>('[data-role="loop-a"]')?.value ?? '';
      const rawB = bar.querySelector<HTMLInputElement>('[data-role="loop-b"]')?.value ?? '';
      if (!rawA.trim() && !rawB.trim()) {
        this.setLoopRange(null, null);
        return;
      }
      const a = parseAudioTime(rawA) ?? grp.playableRange.start;
      const b = parseAudioTime(rawB) ?? grp.playableRange.end;
      if (b > a + 0.05) {
        this.setLoopRange(a, b);
      }
    };

    bar.querySelector('[data-role="loop-a"]')?.addEventListener('change', applyInputs);
    bar.querySelector('[data-role="loop-b"]')?.addEventListener('change', applyInputs);
    bar.querySelector('[data-act="set-a"]')?.addEventListener('click', () => {
      const live = this.playing ? this.computeLiveSongTime() : this.songTime;
      const end = this.loopEnd !== null && this.loopEnd > live + 0.1 ? this.loopEnd : grp.playableRange.end;
      this.setLoopRange(live, end);
    });
    bar.querySelector('[data-act="set-b"]')?.addEventListener('click', () => {
      const live = this.playing ? this.computeLiveSongTime() : this.songTime;
      const start = this.loopStart !== null && this.loopStart < live - 0.1 ? this.loopStart : grp.playableRange.start;
      this.setLoopRange(start, live);
    });
    bar.querySelector('[data-act="clear-loop"]')?.addEventListener('click', () => {
      this.setLoopRange(null, null);
    });

    const repeatCb = this.querySelector<HTMLInputElement>('[data-role="repeat"]');
    if (repeatCb) repeatCb.checked = this.repeat;
  }

  private renderTakeButtons(): void {
    const wrap = this.querySelector('[data-role="takes"]');
    const detail = this.querySelector('[data-role="take-detail"]');
    const grp = this.activeGroup();
    if (!wrap || !grp) return;

    wrap.innerHTML = grp.takes
      .map((tk, idx) => {
        const isActive = tk.id === this.takeId;
        const r = tk.itemName ? this._ratings[tk.itemName] : undefined;
        const badge =
          r?.rating === 'good'
            ? '<span class="as-ac-rbadge ok">✓</span>'
            : r?.rating === 'maybe'
              ? '<span class="as-ac-rbadge warn">?</span>'
              : r?.rating === 'bad'
                ? '<span class="as-ac-rbadge err">!</span>'
                : '';
        const star = r?.marked ? '<span class="as-ac-rbadge gold">★</span>' : '';
        const gainBadge =
          grp.levels === 'match' && this.useMatchedLevels && typeof tk.gainDb === 'number' && Math.abs(tk.gainDb) >= 0.05
            ? `<span class="as-ac-take-gain">${tk.gainDb > 0 ? '+' : ''}${tk.gainDb.toFixed(1)} dB</span>`
            : '';
        return `
          <button
            type="button"
            class="as-ac-take-btn ${isActive ? 'active' : ''}"
            aria-pressed="${isActive ? 'true' : 'false'}"
            data-take="${escapeHtml(tk.id)}"
          >
            <span class="as-ac-take-key">${idx + 1}</span>
            <span class="as-ac-take-name">${escapeHtml(tk.label || tk.id)}</span>
            ${gainBadge}${badge}${star}
          </button>
        `;
      })
      .join('');

    wrap.querySelectorAll<HTMLButtonElement>('[data-take]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const tid = btn.dataset.take;
        if (tid) this.selectTake(tid);
      });
    });

    if (detail) {
      const tk = this.activeTake();
      if (!tk) {
        detail.innerHTML = '';
      } else {
        const parts: string[] = [];
        if (tk.note) parts.push(`<div class="as-ac-take-note">${escapeHtml(tk.note)}</div>`);
        const metaBits = [
          `Span ${formatAudioTime(tk.origin)}–${formatAudioTime(tk.origin + tk.duration)}`,
          `${tk.duration.toFixed(1)}s`,
        ];
        if (typeof tk.lufs === 'number') metaBits.push(`${tk.lufs.toFixed(1)} LUFS`);
        if (tk.transcoded) metaBits.push('MP3 preview');
        parts.push(`<div class="as-ac-take-meta">${metaBits.join(' · ')}</div>`);
        detail.innerHTML = parts.join('');
      }
    }
  }

  private renderRatingsUI(): void {
    const bar = this.querySelector('[data-role="ratings-bar"]');
    const tk = this.activeTake();
    const grp = this.activeGroup();
    if (!bar || !tk || !grp) return;

    const r = tk.itemName ? this._ratings[tk.itemName] ?? {} : {};
    bar.innerHTML = `
      <span class="as-ac-label">Rate Take (${escapeHtml(tk.label || tk.id)})</span>
      <div class="as-ac-btn-inline">
        ${(['good', 'maybe', 'bad'] as const)
          .map(
            (val) => `
          <button type="button" class="as-ac-btn as-ac-btn-sm ${r.rating === val ? 'active' : ''}" data-rate="${val}">
            ${val === 'good' ? '✓ Good' : val === 'maybe' ? '? Maybe' : '! Bad'}
          </button>
        `,
          )
          .join('')}
        <button type="button" class="as-ac-btn as-ac-btn-sm ${r.marked ? 'active' : ''}" data-mark-star="1" title="Star / Bookmark take">
          ${r.marked ? '★ Starred' : '☆ Star'}
        </button>
      </div>
    `;

    bar.querySelectorAll<HTMLButtonElement>('[data-rate]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const val = btn.dataset.rate as 'good' | 'maybe' | 'bad';
        const nextRating = r.rating === val ? '' : val;
        this.dispatchEvent(
          new CustomEvent('as-audio-rate', {
            detail: {
              groupId: grp.id,
              takeId: tk.id,
              itemName: tk.itemName || '',
              rating: nextRating,
            },
            bubbles: true,
          }),
        );
      });
    });

    bar.querySelector('[data-mark-star]')?.addEventListener('click', () => {
      this.dispatchEvent(
        new CustomEvent('as-audio-rate', {
          detail: {
            groupId: grp.id,
            takeId: tk.id,
            itemName: tk.itemName || '',
            marked: !r.marked,
          },
          bubbles: true,
        }),
      );
    });

    this.renderTakeButtons();
  }

  private renderNoteCaptureBadge(): void {
    const el = this.querySelector('[data-role="note-capture"]');
    if (!el) return;
    if (!this.noteCapture) {
      const tk = this.activeTake();
      const lbl = tk ? tk.label || tk.id : 'take';
      el.innerHTML = `<span class="as-ac-capture-idle">Will pin <strong>${escapeHtml(lbl)}</strong> at current time when you start typing</span>`;
      return;
    }
    const grp = this._config?.groups.find((g) => g.id === this.noteCapture!.groupId);
    const tk = grp?.takes.find((t) => t.id === this.noteCapture!.takeId);
    const tkLabel = tk?.label || this.noteCapture.takeId;
    el.innerHTML = `<span class="as-ac-capture-pinned">Pinned: <strong>${escapeHtml(tkLabel)}</strong> @ <code>${formatAudioTime(this.noteCapture.songTime)}</code></span>`;
  }

  private renderNotesSection(): void {
    const list = this.querySelector('[data-role="notes-list"]');
    if (!list) return;

    if (this._notes.length === 0) {
      list.innerHTML = `<div class="as-ac-notes-empty">No timed notes yet.</div>`;
      return;
    }

    list.innerHTML = this._notes
      .map((n) => {
        const grp = this._config?.groups.find((g) => g.id === n.groupId);
        const tk = grp?.takes.find((t) => t.id === n.takeId);
        const takeLabel = tk?.label || n.takeId || n.itemName || 'Take';
        const groupPrefix =
          (this._config?.groups.length ?? 0) > 1 && grp ? `${grp.title || grp.id} · ` : '';
        const loopTag =
          typeof n.loopStart === 'number' && typeof n.loopEnd === 'number' && n.loopEnd > n.loopStart
            ? `<span class="as-ac-note-loop">loop ${formatAudioTime(n.loopStart, false)}–${formatAudioTime(n.loopEnd, false)}</span>`
            : '';
        return `
          <div class="as-ac-note-row" data-note-id="${escapeHtml(n.id)}">
            <button type="button" class="as-ac-note-jump" data-note-jump="${escapeHtml(n.id)}" title="Jump to this take &amp; timestamp">
              <span class="as-ac-note-time">${formatAudioTime(n.songTime)}</span>
              <span class="as-ac-note-who">${escapeHtml(groupPrefix + takeLabel)}</span>
            </button>
            ${loopTag}
            <div class="as-ac-note-text">${escapeHtml(n.text)}</div>
            <button type="button" class="as-ac-note-del" data-note-del="${escapeHtml(n.id)}" title="Delete note">✕</button>
          </div>
        `;
      })
      .join('');

    list.querySelectorAll<HTMLButtonElement>('[data-note-jump]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const nid = btn.dataset.noteJump;
        const note = this._notes.find((x) => x.id === nid);
        if (!note) return;
        this.jumpToState(
          {
            groupId: note.groupId || this.groupId,
            takeId: note.takeId || this.takeId,
            songTime: note.songTime,
            loopStart: note.loopStart ?? null,
            loopEnd: note.loopEnd ?? null,
            repeat: note.loopStart != null && note.loopEnd != null,
          },
          true,
        );
      });
    });

    list.querySelectorAll<HTMLButtonElement>('[data-note-del]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const nid = btn.dataset.noteDel;
        if (!nid) return;
        this.dispatchEvent(new CustomEvent('as-audio-note-delete', { detail: { noteId: nid }, bubbles: true }));
      });
    });
  }

  private updateTransportDOM(): void {
    const grp = this.activeGroup();
    const tk = this.activeTake();
    if (!grp) return;

    const clockEl = this.querySelector('[data-role="clock"]');
    if (clockEl) clockEl.textContent = formatAudioTime(this.songTime);

    const activeLabelEl = this.querySelector('[data-role="active-label"]');
    if (activeLabelEl) activeLabelEl.textContent = tk ? tk.label || tk.id : '';

    const scrub = this.querySelector<HTMLInputElement>('[data-role="scrub"]');
    if (scrub) {
      scrub.value = String(this.songTime);
      scrub.setAttribute('aria-valuetext', formatAudioTime(this.songTime));
    }

    const playBtn = this.querySelector<HTMLButtonElement>('[data-act="play"]');
    if (playBtn) {
      playBtn.textContent = this.loadingGroup ? 'Loading…' : this.playing ? '❚❚ Pause' : '▶ Play';
      playBtn.classList.toggle('playing', this.playing);
      playBtn.disabled = this.loadingGroup;
    }

    // Visual track overlay: active take coverage bar + loop highlight + mark ticks
    const overlay = this.querySelector('[data-role="track-overlay"]');
    if (overlay) {
      const spanStart = grp.playableRange.start;
      const spanLen = Math.max(0.01, grp.playableRange.end - spanStart);
      const pct = (t: number) => Math.max(0, Math.min(100, ((t - spanStart) / spanLen) * 100));

      const bits: string[] = [];
      if (tk) {
        const left = pct(tk.origin);
        const right = pct(tk.origin + tk.duration);
        bits.push(`<div class="as-ac-take-span" style="left:${left}%;width:${Math.max(0, right - left)}%"></div>`);
      }
      if (this.loopStart !== null && this.loopEnd !== null && this.loopEnd > this.loopStart) {
        const left = pct(this.loopStart);
        const right = pct(this.loopEnd);
        bits.push(`<div class="as-ac-loop-span" style="left:${left}%;width:${Math.max(0, right - left)}%"></div>`);
      }
      for (const m of grp.marks ?? []) {
        const left = pct(m.at);
        bits.push(`<div class="as-ac-mark-pin" style="left:${left}%" title="${escapeHtml(m.label)} (${formatAudioTime(m.at)})"></div>`);
      }
      overlay.innerHTML = bits.join('');
    }

    const statusEl = this.querySelector('[data-role="status"]');
    if (statusEl) {
      let msg = this.statusMsg;
      if (!msg && tk) {
        if (this.songTime < tk.origin - 0.02) {
          msg = `Silent here — ${tk.label || tk.id} starts at ${formatAudioTime(tk.origin)}`;
        } else if (this.songTime > tk.origin + tk.duration + 0.02) {
          msg = `Silent here — ${tk.label || tk.id} ends at ${formatAudioTime(tk.origin + tk.duration)}`;
        }
      }
      statusEl.textContent = msg;
      statusEl.classList.toggle('has-msg', Boolean(msg));
    }
  }
}

export function defineAudioCompareElement(tagName = 'as-audio-compare'): void {
  if (typeof customElements !== 'undefined' && !customElements.get(tagName)) {
    customElements.define(tagName, AsAudioCompareElement);
  }
}
