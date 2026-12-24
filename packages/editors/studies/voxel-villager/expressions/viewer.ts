import { EXPRESSION_NAMES, type ExpressionWeights } from '@asset-studio/parahuman';
import { stage } from './stage';
import { duration, performanceAt, poses } from './performance';
import type { Character } from './bake';

const el = (id: string) => document.getElementById(id)!;
const input = (id: string) => el(id) as HTMLInputElement;
const percent = (v: number) => Math.round(v * 100) + '%';
function group(id: string, active: number) {
  el(id)
    .querySelectorAll('button')
    .forEach((b, i) => b.setAttribute('aria-pressed', String(i === active)));
}
function buttons(id: string, change: (idx: number) => void) {
  el(id)
    .querySelectorAll('button')
    .forEach((b, i) => (b.onclick = () => change(i)));
}

export async function show(payload: string) {
  const bytes = Uint8Array.from(atob(payload), (c) => c.charCodeAt(0));
  const models: Character[] = await new Response(
    new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip')),
  ).json();
  const root = el('stage');
  const { state, draw } = stage(root, models);
  el('loading').remove();
  const face = el('face') as HTMLSelectElement;
  const style = el('style') as HTMLSelectElement;
  const all = models.map((_, i) => i);
  face.add(new Option('All characters', '-1'));
  models.forEach((m, i) => face.add(new Option(m.name, String(i))));
  let active = 0,
    solo = all.length === 1,
    playing = false,
    turn = false,
    sweep = false,
    now = 0,
    last = 0,
    request = 0;
  const phase = input('phase');
  phase.max = String(duration);
  const names = Object.keys(poses);
  for (const name of names) {
    const b = document.createElement('button');
    b.textContent = name;
    el('poses').append(b);
  }
  const labels = [
    'Left blink',
    'Right blink',
    'Open jaw',
    'Rounded lips',
    'Smile',
    'Frown',
    'Raise brows',
    'Furrow',
  ];
  EXPRESSION_NAMES.forEach((key, i) => {
    const label = document.createElement('label');
    label.textContent = labels[i];
    const slider = document.createElement('input');
    slider.type = 'range';
    slider.min = '0';
    slider.max = '1';
    slider.step = '.01';
    slider.id = key;
    slider.oninput = () => manual({ ...state.weights, [key]: slider.valueAsNumber });
    label.append(document.createElement('output'), slider);
    el('mix').append(label);
  });
  const sliders = ['angle', 'light', 'elevation', 'strength'] as const;
  function controls() {
    for (const key of sliders) {
      const s = input(key);
      s.value = String(state[key]);
      s.previousElementSibling!.textContent =
        key === 'strength' ? percent(state[key]) : Math.round(state[key]) + '°';
    }
    for (const k of EXPRESSION_NAMES) {
      const s = input(k);
      s.value = String(state.weights[k] ?? 0);
      s.previousElementSibling!.textContent = percent(state.weights[k] ?? 0);
    }
  }
  function columns() {
    const compare = state.compare;
    const ids = (state.ids = compare ? [active, active, active] : solo ? [active] : all);
    face.options[0].hidden = compare;
    face.value = String(compare || solo ? active : -1);
    style.hidden = compare;
    group('mode', +compare);
    group('view', state.frame);
    root.classList.toggle('full', state.frame === 3);
    root.dataset.many = String(ids.length === 3);
    el('study').style.setProperty('--cols', String(ids.length));
    const header = el('legend');
    header.replaceChildren();
    ids.forEach((id, i) => {
      const m = models[id],
        b = document.createElement('button'),
        sub = document.createElement('span');
      b.textContent = compare ? style.options[i].text : m.name;
      sub.textContent = compare
        ? ['Scaled from the eyes', 'Neutral marks on moving skin', 'Updated with each expression'][i]
        : m.basis.toUpperCase() + ' · ' + (m.mesh.indices.length / 3).toLocaleString('en-US') + ' triangles';
      b.append(sub);
      header.append(b);
      b.title = compare ? 'Isolate this treatment' : solo ? 'Show all characters' : 'Isolate ' + m.name;
      b.onclick = () => {
        if (compare) {
          state.paint = style.selectedIndex = i;
          state.compare = false;
          solo = true;
        } else {
          active = id;
          solo = !solo;
        }
        columns();
      };
    });
    el('download').textContent = solo || compare ? 'Save ' + models[active].name + ' bake' : 'Save all bakes';
    el('note').textContent = compare
      ? 'Same expression and light in each column. Select a heading to isolate its paint.'
      : 'Select a name to isolate a character. The iris and eyelid controls are independent of accent strength.';
    controls();
    draw();
  }
  function schedule() {
    el('play').textContent = playing ? 'Pause' : 'Play expressions';
    for (const [id, on] of [
      ['play', playing],
      ['turn', turn],
      ['sweep', sweep],
    ] as const)
      el(id).setAttribute('aria-pressed', String(on));
    if (playing || turn || sweep) {
      if (!request) request = requestAnimationFrame(tick);
    } else last = 0;
  }
  function manual(weights: ExpressionWeights, name = 'Custom') {
    playing = false;
    state.weights = weights;
    group('poses', names.indexOf(name));
    now = 0;
    phase.value = '0';
    el('counter').textContent = name;
    schedule();
    controls();
    draw();
  }
  function at(t: number) {
    now = t;
    phase.value = String(now);
    state.weights = performanceAt(t);
    el('counter').textContent = t.toFixed(2) + ' / ' + duration + ' s';
    group('poses', -1);
  }
  const wrap = (x: number) => (((x % 360) + 540) % 360) - 180;
  function tick(ms: number) {
    request = 0;
    const dt = last ? (ms - last) / 1000 : 0;
    last = ms;
    if (playing) at((now + dt) % duration);
    if (turn) state.angle = wrap(state.angle + dt * 24);
    if (sweep) state.light = wrap(state.light + dt * 32);
    controls();
    draw();
    schedule();
  }
  buttons('poses', (i) => manual(poses[names[i]], names[i]));
  buttons('mode', (i) => {
    state.compare = !!i;
    columns();
  });
  buttons('view', (i) => {
    state.frame = i;
    columns();
  });
  face.onchange = () => {
    solo = face.value !== '-1';
    if (solo) active = +face.value;
    columns();
  };
  style.onchange = () => {
    state.paint = style.selectedIndex;
    draw();
  };
  el('more').onclick = () => {
    const m = el('mix');
    m.hidden = !m.hidden;
    el('more').setAttribute('aria-expanded', String(!m.hidden));
    el('more').textContent = m.hidden ? 'Mix expressions' : 'Hide mixer';
  };
  el('play').onclick = () => {
    playing = !playing;
    schedule();
  };
  el('sweep').onclick = () => {
    sweep = !sweep;
    schedule();
  };
  el('turn').onclick = () => {
    turn = !turn;
    schedule();
  };
  phase.oninput = () => {
    playing = false;
    at(phase.valueAsNumber);
    controls();
    draw();
    schedule();
  };
  for (const key of sliders)
    input(key).oninput = () => {
      state[key] = input(key).valueAsNumber;
      if (key === 'angle') turn = false;
      if (key === 'light') sweep = false;
      controls();
      draw();
      schedule();
    };
  let start = 0;
  root.onpointerdown = (e) => {
    turn = false;
    schedule();
    root.setPointerCapture(e.pointerId);
    start = state.angle + 0.43 * e.clientX;
  };
  root.onpointermove = (e) => {
    if (root.hasPointerCapture(e.pointerId)) {
      state.angle = wrap(start - 0.43 * e.clientX);
      controls();
      draw();
    }
  };
  root.onkeydown = (e) => {
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      turn = false;
      state.angle = wrap(state.angle + (e.key === 'ArrowLeft' ? -5 : 5));
      controls();
      draw();
      schedule();
      e.preventDefault();
    }
  };
  el('download').onclick = async () => {
    const ids = solo || state.compare ? [active] : all;
    const records = ids.map((i) => ({ name: models[i].name, field: models[i].field }));
    const data = new Blob([JSON.stringify(records)]).stream().pipeThrough(new CompressionStream('gzip'));
    const link = document.createElement('a');
    link.href = URL.createObjectURL(await new Response(data).blob());
    link.download = 'parahuman-relief.json.gz';
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  };
  new ResizeObserver(draw).observe(root);
  columns();
  manual(poses.Smile, 'Smile');
}
