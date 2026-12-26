import { atTime, duration, neutral, poses, script, tracks, type Key, type Pose, type Track } from './sequences';

export function performancePanel(refresh: () => void, compare: () => void, prepare: () => void) {
  const get = (id: string) => document.getElementById(id)!;
  const control = (id: string) => get(id) as HTMLInputElement;
  const play = get('play') as HTMLButtonElement;
  const audio = get('line') as HTMLAudioElement;
  const time = control('time');
  const channels: Record<Track, (keyof Pose)[]> = {
    sequence: ['blink', 'x', 'y', 'smile', 'scowl'],
    jaw: ['jaw', 'slide', 'advance'],
    speech: ['jaw', 'round', 'wide', 'tip'],
  };
  const sliders = new Map<keyof Pose, [HTMLInputElement, HTMLOutputElement]>();
  const pose = { ...neutral };
  let playing = false,
    elapsed = 0,
    last = 0,
    manualPose = false,
    slow = false,
    silent = false;
  let track: Track = 'sequence';
  const words = script.map(([t, text]) => {
    if (!text) return;
    const b = document.createElement('button');
    b.textContent = text;
    b.title = 'Seek to ' + text;
    b.onclick = () => seek(t + 0.04);
    get('transcript').append(b);
    return b;
  });
  const presets = get('performance').querySelectorAll<HTMLButtonElement>('#poses button,#sounds button');
  function expand(open = true) {
    get('motion').setAttribute('aria-expanded', String(open));
    get('performance').hidden = !open;
  }
  function sync() {
    play.textContent = playing ? 'Ⅱ Pause' : '▶ Play';
    time.valueAsNumber = elapsed;
    get('timecode').textContent = manualPose ? 'Manual' : elapsed.toFixed(2) + ' s';
    for (const [k, [input, out]] of sliders) {
      const val = Math.round(100 * pose[k]);
      input.valueAsNumber = val;
      out.value = String(val) + '%';
    }
    for (const b of presets) {
      const p = poses[b.value as Key];
      b.setAttribute(
        'aria-pressed',
        String((Object.keys(p) as (keyof Pose)[]).every((k) => Math.abs(p[k] - pose[k]) < 0.001)),
      );
    }
    words.forEach((b, i) => {
      if (!b) return;
      const active = !manualPose && elapsed >= script[i][0] && elapsed < script[i + 1][0];
      b.setAttribute('aria-current', String(active));
    });
  }
  function pause() {
    playing = false;
    audio.pause();
  }
  function hold(p: Partial<Pose>, manual = true) {
    pause();
    Object.assign(pose, p);
    manualPose = manual;
    if (manual) elapsed = 0;
    sync();
    refresh();
  }
  function seek(t: number) {
    elapsed = t;
    hold(atTime(elapsed, tracks[track]), false);
  }
  function guide() {
    get('motion-note').textContent = play.disabled
      ? 'Scrub or choose a pose for all faces. Select a face to play.'
      : track === 'speech'
        ? 'Press Play or click a word to inspect it. Use Save audio with the Speech clip in the GLB.'
        : 'Shared motion · Double-click a slider to zero it. Recipes and standard exports keep the resting face.';
  }
  function select(key: Track, reset = true) {
    track = key;
    time.max = String(duration(tracks[key]));
    for (const b of get('tracks').querySelectorAll('button')) b.setAttribute('aria-pressed', String(b.value === key));
    get('dialogue').hidden = get('sounds').hidden = key !== 'speech';
    get('poses').hidden = get('center').hidden = key !== 'sequence';
    for (const [k, [input]] of sliders) input.parentElement!.hidden = !channels[key].includes(k);
    guide();
    if (reset) seek(0);
    else sync();
  }
  for (const b of get('tracks').querySelectorAll('button')) b.onclick = () => select(b.value as Track);
  play.onclick = () => {
    expand();
    if (playing) pause();
    else {
      prepare();
      last = performance.now();
      playing = true;
      manualPose = false;
      if (elapsed >= duration(tracks[track])) elapsed = 0;
      if (track === 'speech' && !silent) {
        audio.currentTime = elapsed;
        void audio.play().catch((e) => {
          if (e.name === 'AbortError') return;
          silent = true;
          get('sound').textContent = 'Audio unavailable';
          console.warn('Playing speech silently', e);
        });
      }
    }
    sync();
    refresh();
  };
  get('sound').onclick = () => {
    audio.muted = !audio.muted;
    get('sound').textContent = audio.muted ? 'Unmute' : 'Mute';
  };
  get('slow').onclick = () => {
    slow = !slow;
    audio.playbackRate = slow ? 0.5 : 1;
    get('slow').setAttribute('aria-pressed', String(slow));
  };
  get('audio-save').onclick = () => {
    const a = document.createElement('a');
    a.href = audio.src;
    a.download = 'Speech.flac';
    a.click();
  };
  get('motion').onclick = () => expand(get('performance').hidden);
  get('center').onclick = () => hold({ x: 0, y: 0 });
  get('rest').onclick = () => seek(0);
  get('compare-rest').onclick = compare;
  time.oninput = () => seek(time.valueAsNumber);
  for (const b of presets) b.onclick = () => hold(poses[b.value as Key]);
  for (const [key, label, min] of [
    ['blink', 'Blink', 0],
    ['x', 'Left / right', -100],
    ['y', 'Down / up', -100],
    ['smile', 'Smile', 0],
    ['scowl', 'Scowl', 0],
    ['jaw', 'Jaw open', 0],
    ['slide', 'Left / right', -100],
    ['advance', 'Back / out', -100],
    ['round', 'Round', 0],
    ['wide', 'Spread', 0],
    ['tip', 'Tongue tip', 0],
  ] as const) {
    const row = document.createElement('label'),
      name = document.createElement('span'),
      input = document.createElement('input'),
      output = document.createElement('output');
    row.className = 'slider';
    name.textContent = label;
    input.id = 'pose-' + key;
    input.type = 'range';
    input.min = String(min);
    input.max = '100';
    input.setAttribute('aria-label', label);
    input.oninput = () => {
      if (key === 'smile') pose.scowl = 0;
      if (key === 'scowl') pose.smile = 0;
      if (track === 'speech') pose.seal = 0;
      hold({ [key]: input.valueAsNumber / 100 });
    };
    input.ondblclick = () => hold({ [key]: 0 });
    sliders.set(key, [input, output]);
    row.append(name, input, output);
    get('pose-sliders').append(row);
  }
  select('sequence', false);
  return {
    get playing() {
      return playing;
    },
    get track() {
      return track;
    },
    gallery(gallery: boolean) {
      if (gallery) pause();
      play.disabled = gallery;
      get('compare-rest').hidden = gallery;
      guide();
      sync();
    },
    tick() {
      if (playing) {
        const now = performance.now();
        // A frame hitch must never leave the visible mouth behind the voice.
        if (track === 'speech' && !silent) elapsed = audio.currentTime;
        else
          elapsed =
            (elapsed + Math.min(0.065, (now - last) * 0.001) * (track === 'speech' && slow ? 0.5 : 1)) %
            duration(tracks[track]);
        last = now;
        Object.assign(pose, atTime(elapsed, tracks[track]));
        sync();
      }
      return Object.values(pose).some(Boolean) ? { ...pose } : null;
    },
  };
}
