export interface AudioRangeSpan {
  start: number;
  end: number;
}

export interface AudioCompareMark {
  at: number;
  label: string;
}

export interface AudioCompareTake {
  id: string;
  label: string;
  src: string;
  itemName?: string;
  originalFile?: string;
  origin: number;
  duration: number;
  gain: number;
  gainDb?: number;
  lufs?: number;
  truePeakDb?: number;
  transcoded?: boolean;
  note?: string;
}

export interface AudioCompareGroup {
  id: string;
  title: string;
  question?: string;
  levels: 'preserve' | 'match';
  origin: number;
  loop?: AudioRangeSpan | null;
  commonRange?: AudioRangeSpan | null;
  playableRange: AudioRangeSpan;
  marks?: AudioCompareMark[];
  takes: AudioCompareTake[];
  warnings?: string[];
}

export interface AudioCompareConfig {
  title?: string;
  description?: string;
  groups: AudioCompareGroup[];
}

export interface AudioCompareNote {
  id: string;
  groupId?: string;
  takeId?: string;
  itemName?: string;
  songTime: number;
  loopStart?: number | null;
  loopEnd?: number | null;
  text: string;
  author?: string;
  replayUrl?: string;
  createdAt?: string;
}

export interface AudioCompareRating {
  rating?: '' | 'good' | 'maybe' | 'bad';
  marked?: boolean;
}

export interface AudioCompareState {
  groupId: string;
  takeId: string;
  songTime: number;
  loopStart: number | null;
  loopEnd: number | null;
  repeat: boolean;
}

export interface TakeSliceSchedule {
  delaySec: number;
  bufferOffset: number;
  playDuration: number;
}

/** Formats song-clock seconds as m:ss.s (or m:ss when tenths is false). */
export function formatAudioTime(sec: number, tenths = true): string {
  const safe = Number.isFinite(sec) && sec > 0 ? sec : 0;
  const mins = Math.floor(safe / 60);
  const rem = safe - mins * 60;
  if (!tenths) {
    const r = Math.round(rem);
    if (r === 60) return `${mins + 1}:00`;
    return `${mins}:${String(r).padStart(2, '0')}`;
  }
  const rounded = Math.round(rem * 10) / 10;
  if (rounded >= 60) return `${mins + 1}:00.0`;
  const whole = Math.floor(rounded);
  const frac = Math.round((rounded - whole) * 10);
  return `${mins}:${String(whole).padStart(2, '0')}.${frac}`;
}

/** Parses decimal seconds ("84.5") or mm:ss(.s) ("1:24.5") into seconds, or null if invalid. */
export function parseAudioTime(raw: string): number | null {
  const s = raw.trim();
  if (!s) return null;
  if (!s.includes(':')) {
    const v = Number(s);
    return Number.isFinite(v) && v >= 0 ? v : null;
  }
  const parts = s.split(':');
  if (parts.length < 2 || parts.length > 3) return null;
  let total = 0;
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i].trim();
    if (!p) return null;
    const v = Number(p);
    if (!Number.isFinite(v) || v < 0) return null;
    if (i > 0 && v >= 60) return null;
    total = total * 60 + v;
  }
  return total;
}

/**
 * Computes the exact Web Audio schedule slice for a take within a song-clock playback window
 * `[windowStart, windowEnd]`. Returns null when the take does not overlap the window at all
 * (so shorter takes play silence rather than silently wrapping/restarting early).
 */
export function computeTakeSlice(
  takeOrigin: number,
  takeDuration: number,
  windowStart: number,
  windowEnd: number,
): TakeSliceSchedule | null {
  if (windowEnd <= windowStart || takeDuration <= 0) return null;
  const takeEnd = takeOrigin + takeDuration;
  const ovStart = Math.max(windowStart, takeOrigin);
  const ovEnd = Math.min(windowEnd, takeEnd);
  if (ovEnd <= ovStart + 0.001) return null;
  return {
    delaySec: Math.max(0, ovStart - windowStart),
    bufferOffset: Math.max(0, ovStart - takeOrigin),
    playDuration: ovEnd - ovStart,
  };
}

/** Formats a seconds value cleanly for URL query params (trims trailing zeros). */
export function formatQuerySeconds(sec: number): string {
  const safe = Number.isFinite(sec) && sec > 0 ? sec : 0;
  return safe.toFixed(2).replace(/\.?0+$/, '') || '0';
}

/** Serializes deep-link state into URLSearchParams. */
export function buildAudioShareParams(state: AudioCompareState): URLSearchParams {
  const params = new URLSearchParams();
  if (state.groupId) params.set('group', state.groupId);
  if (state.takeId) params.set('take', state.takeId);
  params.set('t', formatQuerySeconds(state.songTime));
  if (state.loopStart !== null && state.loopEnd !== null && state.loopEnd > state.loopStart) {
    params.set('loop', `${formatQuerySeconds(state.loopStart)}..${formatQuerySeconds(state.loopEnd)}`);
  }
  return params;
}

/** Parses deep-link audio state from a URL query string. */
export function parseAudioShareParams(search: string): Partial<AudioCompareState> {
  const params = new URLSearchParams(search.startsWith('?') ? search.slice(1) : search);
  const out: Partial<AudioCompareState> = {};
  const g = params.get('group');
  if (g) out.groupId = g;
  const tk = params.get('take');
  if (tk) out.takeId = tk;
  const tRaw = params.get('t');
  if (tRaw !== null) {
    const t = parseAudioTime(tRaw);
    if (t !== null) out.songTime = t;
  }
  const loopRaw = params.get('loop');
  if (loopRaw && loopRaw.includes('..')) {
    const idx = loopRaw.indexOf('..');
    const s = parseAudioTime(loopRaw.slice(0, idx));
    const e = parseAudioTime(loopRaw.slice(idx + 2));
    if (s !== null && e !== null && e > s) {
      out.loopStart = s;
      out.loopEnd = e;
      out.repeat = true;
    }
  }
  return out;
}
