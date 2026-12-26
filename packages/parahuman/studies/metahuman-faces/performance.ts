import { smooth } from '../gnm-anatomy/geometry';
import { neutral, type Pose } from './motion';

// A short, repeatable test. Hold each extreme, with quick saccades,
// a slower reopening than closing, and one blink within the smile.
export const poses = {
  Rest: neutral,
  Blink: { ...neutral, blink: 1 },
  Left: { ...neutral, x: -0.88 },
  Right: { ...neutral, x: 0.88 },
  Up: { ...neutral, y: 0.8 },
  Down: { ...neutral, y: -0.8 },
  Smile: { ...neutral, smile: 1 },
  SmileBlink: { ...neutral, smile: 1, blink: 1 },
  Scowl: { ...neutral, scowl: 1 },
};
type Key = keyof typeof poses;
export const sequence: [number, Key][] = [
  [0, 'Rest'],
  [0.4, 'Rest'],
  [0.53, 'Blink'],
  [0.6, 'Blink'],
  [0.81, 'Rest'],
  [1, 'Rest'],
  [1.17, 'Left'],
  [1.72, 'Left'],
  [1.96, 'Right'],
  [2.5, 'Right'],
  [2.7, 'Up'],
  [3.14, 'Up'],
  [3.38, 'Down'],
  [3.82, 'Down'],
  [4.02, 'Rest'],
  [4.26, 'Rest'],
  [4.98, 'Smile'],
  [5.56, 'Smile'],
  [5.69, 'SmileBlink'],
  [5.75, 'SmileBlink'],
  [5.98, 'Smile'],
  [6.38, 'Smile'],
  [7.02, 'Rest'],
  [7.32, 'Rest'],
  [7.97, 'Scowl'],
  [8.86, 'Scowl'],
  [9.58, 'Rest'],
  [10, 'Rest'],
];
export const duration = sequence[sequence.length - 1][0];

export function atTime(t: number) {
  const i = Math.max(
    1,
    sequence.findIndex(([s]) => s >= t),
  );
  const [begin, a] = sequence[i - 1],
    [end, b] = sequence[i];
  const w = smooth(begin, end, t);
  const pose: Pose = { ...neutral };
  for (const k of Object.keys(pose) as (keyof Pose)[]) pose[k] = poses[a][k] * (1 - w) + poses[b][k] * w;
  return pose;
}

export function performancePanel(refresh: () => void, compare: () => void) {
  const get = (id: string) => document.getElementById(id)!;
  const control = (id: string) => get(id) as HTMLInputElement;
  const sliders = new Map<keyof Pose, [HTMLInputElement, HTMLOutputElement]>();
  const pose = { ...neutral };
  let playing = false,
    elapsed = 0,
    last = 0,
    manualPose = false;
  function expand(open = true) {
    get('motion').setAttribute('aria-expanded', String(open));
    get('performance').hidden = !open;
  }
  function sync(manual = false) {
    manualPose = manual;
    (get('play') as HTMLButtonElement).textContent = playing ? 'Ⅱ Pause' : '▶ Play';
    control('time').valueAsNumber = elapsed;
    get('timecode').textContent = manual ? 'Manual' : elapsed.toFixed(2) + ' s';
    for (const [k, [input, out]] of sliders) {
      const val = Math.round(100 * pose[k]);
      input.valueAsNumber = val;
      out.value = String(val) + '%';
    }
    for (const b of get('poses').querySelectorAll('button')) {
      const p = poses[b.value as Key];
      b.setAttribute('aria-pressed', String([...sliders.keys()].every((k) => p[k] === pose[k])));
    }
  }
  function hold(p: Partial<Pose>, manual = true) {
    playing = false;
    Object.assign(pose, p);
    if (manual) elapsed = 0;
    sync(manual);
    refresh();
  }
  function play() {
    expand();
    last = performance.now();
    playing = !playing;
    sync();
    refresh();
  }
  get('play').onclick = play;
  get('motion').onclick = () => expand(get('performance').hidden);
  get('center').onclick = () => hold({ x: 0, y: 0 });
  get('rest').onclick = () => {
    elapsed = 0;
    hold(neutral, false);
  };
  get('compare-rest').onclick = compare;
  control('time').oninput = () => {
    elapsed = control('time').valueAsNumber;
    hold(atTime(elapsed), false);
  };
  for (const b of get('poses').querySelectorAll('button')) b.onclick = () => hold(poses[b.value as Key]);
  for (const [key, label, min] of [
    ['blink', 'Blink', 0],
    ['x', 'Left / right', -100],
    ['y', 'Down / up', -100],
    ['smile', 'Smile', 0],
    ['scowl', 'Scowl', 0],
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
      const value = input.valueAsNumber / 100;
      if (key === 'smile') pose.scowl = 0;
      if (key === 'scowl') pose.smile = 0;
      hold({ [key]: value });
    };
    input.ondblclick = () => hold({ [key]: 0 });
    sliders.set(key, [input, output]);
    row.append(name, input, output);
    get('pose-sliders').append(row);
  }
  sync();
  return {
    get playing() {
      return playing;
    },
    gallery(gallery: boolean) {
      if (gallery) playing = false;
      (get('play') as HTMLButtonElement).disabled = gallery;
      get('compare-rest').hidden = gallery;
      get('motion-note').textContent = gallery
        ? 'Scrub or choose a pose for all faces. Select a face to play.'
        : 'Shared motion · Double-click a slider to zero it. Recipes and standard exports keep the resting face.';
      sync(manualPose);
    },
    tick() {
      if (playing) {
        const now = performance.now();
        elapsed = (elapsed + Math.min(0.065, (now - last) * 0.001)) % duration;
        last = now;
        Object.assign(pose, atTime(elapsed));
        sync();
      }
      return Object.values(pose).some(Boolean) ? { ...pose } : null;
    },
  };
}
