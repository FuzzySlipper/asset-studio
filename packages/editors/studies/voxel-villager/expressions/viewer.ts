import { EXPRESSION_NAMES, type ExpressionWeights } from '@asset-studio/parahuman';
import { stage } from './stage';
import { actionAt, forward } from './glance';
import { duration, poses } from './performance';
import type { Character } from './bake';
import { calibration } from './calibration';
import { exhibit, type Study } from '../styles/exhibit';
import { loadSurfaces } from '../styles/paint';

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

export async function show(payload: string, _backdrop = '', calibrating = false) {
  const bytes = Uint8Array.from(atob(payload), (c) => c.charCodeAt(0));
  const data: Character[] | Study = await new Response(
    new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip')),
  ).json();
  const root = el('stage');
  const study = Array.isArray(data) ? undefined : data;
  const models = Array.isArray(data) ? data : data.models;
  const engine = stage(root, models, study ? await loadSurfaces(study.models, study.plates) : undefined);
  const { state, draw } = engine;
  let art: ReturnType<typeof exhibit> | undefined;
  el('loading').remove();
  const face = el('face') as HTMLSelectElement;
  const style = el('style') as HTMLSelectElement;
  const all = models.map((_, i) => i);
  face.add(new Option('All characters', '-1'));
  models.forEach((m, i) => face.add(new Option(m.name, String(i))));
  const speed = el('speed') as HTMLSelectElement;
  let active = 0,
    solo = all.length === 1,
    playing = !study && !calibrating && !matchMedia('(prefers-reduced-motion: reduce)').matches,
    turn = false,
    sweep = false,
    last = 0,
    request = 0;
  let focus = -1;
  const lightingIndices = () => (focus < 0 ? [0, 1, 2] : [focus]);
  const lab = calibration(columns, () => {
    if (art) {
      const headers = el('legend').querySelectorAll('button');
      headers.forEach((b) => {
        const slot = Number(b.dataset.slot);
        b.firstChild!.textContent = lab.title(slot);
        b.querySelector('span')!.textContent = lab.subtitle(slot);
      });
      draw();
      return;
    }
    const headings = el('legend').querySelectorAll('button');
    lightingIndices().forEach((id, i) => lightingHeading(headings[i], id));
    draw();
  });
  function lightingHeading(b: HTMLButtonElement, id: number) {
    const sub = document.createElement('span');
    sub.textContent = lab.subtitle(id);
    b.replaceChildren(lab.title(id), sub);
    b.title = focus < 0 ? 'Isolate this lighting' : 'Compare all three';
    b.onclick = () => {
      focus = focus < 0 ? id : -1;
      lab.select(id);
      columns();
    };
  }
  const phase = input('phase');
  phase.max = String(duration);
  const names = Object.keys(poses);
  for (const name of names) {
    const b = document.createElement('button');
    b.textContent = name;
    el('poses').append(b);
  }
  const aim = [
    ['yaw', 'Head turn', 48],
    ['pitch', 'Nod', 17],
    ['yawDeg', 'Eye direction', 26],
    ['pitchDeg', 'Eye height', 16],
  ] as const;
  const current = () => actionAt(state.time, state.unison ? 0 : state.ids[0]);
  for (const [key, title, limit] of aim) {
    const label = document.createElement('label');
    label.textContent = title;
    const slider = document.createElement('input');
    slider.type = 'range';
    slider.id = key;
    slider.min = String(-limit);
    slider.max = String(limit);
    slider.step = '1';
    slider.oninput = () => {
      if (state.glancing) state.look = { ...current().look };
      state.look[key] = slider.valueAsNumber;
      state.glancing = false;
      controls();
      draw();
    };
    label.append(document.createElement('output'), slider);
    el('mix').append(label);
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
    slider.oninput = () =>
      manual({ ...(state.acting ? current().expression : state.weights), [key]: slider.valueAsNumber });
    label.append(document.createElement('output'), slider);
    el('mix').append(label);
  });
  const sliders = ['angle', 'light', 'elevation', 'strength'] as const;
  const layers = ['walking', 'glancing', 'acting', 'unison'] as const;
  function controls() {
    for (const key of layers) el(key).setAttribute('aria-pressed', String(state[key]));
    for (const key of sliders) {
      const s = input(key);
      s.value = String(state[key]);
      s.previousElementSibling!.textContent =
        key === 'strength' ? percent(state[key]) : Math.round(state[key]) + '°';
    }
    if (el('mix').hidden) return;
    const action = current();
    const look = state.glancing ? action.look : state.look;
    const weights = state.acting ? action.expression : state.weights;
    for (const [key] of aim) {
      const s = input(key);
      s.value = String(look[key]);
      s.previousElementSibling!.textContent = Math.round(look[key]) + '°';
    }
    for (const k of EXPRESSION_NAMES) {
      const s = input(k);
      s.value = String(weights[k] ?? 0);
      s.previousElementSibling!.textContent = percent(weights[k] ?? 0);
    }
  }
  function columns() {
    if (art) {
      art.columns();
      controls();
      draw();
      return;
    }
    const { compare, pair } = state;
    const indices = lightingIndices();
    const single = compare || pair || calibrating || solo;
    const ids = calibrating
      ? indices.map(() => active)
      : compare
        ? [active, active, active]
        : pair
          ? [active, active]
          : solo
            ? [active]
            : all;
    state.ids = ids;
    state.lighting = lab.layout(calibrating, indices);
    state.paint = calibrating ? 2 : style.selectedIndex;
    face.options[0].hidden = compare || pair || calibrating;
    face.value = String(single ? active : -1);
    style.hidden = compare || calibrating;
    group('mode', calibrating ? 3 : compare ? 2 : pair ? 1 : 0);
    el('view').hidden = pair;
    el('study').classList.toggle('calibrating', calibrating);
    root.classList.toggle('pair', pair);
    group('view', state.frame);
    root.classList.toggle('full', !pair && state.frame === 3);
    root.dataset.many = String(ids.length === 3);
    el('study').style.setProperty('--cols', String(ids.length));
    const header = el('legend');
    header.replaceChildren();
    ids.forEach((id, i) => {
      const m = models[id],
        b = document.createElement('button'),
        sub = document.createElement('span');
      header.append(b);
      if (calibrating) {
        lightingHeading(b, indices[i]);
        return;
      }
      b.textContent = compare
        ? style.options[i].text
        : pair
          ? m.name + (i ? ' · Face' : ' · Stride')
          : m.name;
      sub.textContent = compare
        ? ['Scaled from the eyes', 'Neutral marks on moving skin', 'Updated with each expression'][i]
        : m.basis.toUpperCase() + ' · ' + (m.mesh.indices.length / 3).toLocaleString('en-US') + ' triangles';
      b.append(sub);
      b.title = pair
        ? 'Isolate this camera'
        : compare
          ? 'Isolate this treatment'
          : solo
            ? 'Show all characters'
            : 'Isolate ' + m.name;
      b.onclick = () => {
        if (pair) {
          state.frame = i ? 0 : 3;
          state.pair = false;
          solo = true;
        } else if (compare) {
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
    el('download').textContent = single ? 'Save ' + models[active].name + ' bake' : 'Save all bakes';
    el('note').textContent = calibrating
      ? 'Select a heading to isolate its lighting. Switch to Lineup to try it on everyone.'
      : compare
        ? 'Same expression and light in each column. Select a heading to isolate its paint.'
        : pair
          ? 'Both cameras show the same moment. Select a heading to isolate that view.'
          : 'Select a name to isolate a character. Choose an expression to hold it through the walk.';
    controls();
    draw();
  }
  function schedule() {
    el('play').textContent = playing ? 'Pause' : 'Play';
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
    state.acting = false;
    state.weights = weights;
    group('poses', names.indexOf(name));

    schedule();
    controls();
    draw();
  }
  function at(t: number) {
    state.time = t;
    phase.value = String(t);
    el('counter').textContent = t.toFixed(2) + ' / ' + duration + ' s';
  }
  const wrap = (x: number) => (((x % 360) + 540) % 360) - 180;
  function tick(ms: number) {
    request = 0;
    const dt = last ? (ms - last) / 1000 : 0;
    last = ms;
    if (playing) at((state.time + dt * Number(speed.value)) % duration);
    if (turn) state.angle = wrap(state.angle + dt * 24);
    if (sweep) state.light = wrap(state.light + dt * 32);
    controls();
    draw();
    schedule();
  }
  buttons('poses', (i) => manual(poses[names[i]], names[i]));
  buttons('mode', (i) => {
    if (i === 3 && !calibrating && (el('apply-look') as HTMLSelectElement).value === '-1')
      lab.select(focus < 0 ? 1 : focus);
    calibrating = i === 3;
    state.compare = i === 2;
    state.pair = i === 1;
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
    el('more').textContent = m.hidden ? 'Pose controls' : 'Hide controls';
    controls();
  };
  for (const key of layers) {
    el(key).onclick = () => {
      state[key] = !state[key];
      if (key === 'glancing') state.look = { ...forward };
      if (key === 'acting') {
        state.weights = {};
        group('poses', state.acting ? -1 : 0);
      }
      controls();
      draw();
    };
  }
  el('reset').onclick = () => {
    turn = sweep = false;
    Object.assign(state, {
      walking: true,
      glancing: true,
      acting: true,
      unison: false,
      angle: -12,
      light: 42,
      elevation: 27,
      strength: 0.84,
      paint: 2,
      weights: {},
      look: { ...forward },
    });
    speed.value = '1';
    style.selectedIndex = 2;
    at(0);
    group('poses', -1);
    columns();
    schedule();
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
    const ids = solo || state.pair || state.compare || calibrating ? [active] : all;
    const records = art ? art.records() : ids.map((i) => ({ name: models[i].name, field: models[i].field }));
    const data = new Blob([JSON.stringify(records)]).stream().pipeThrough(new CompressionStream('gzip'));
    const link = document.createElement('a');
    link.href = URL.createObjectURL(await new Response(data).blob());
    link.download = 'parahuman-relief.json.gz';
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  };
  if (study) art = exhibit(study, engine, lab, columns);
  new ResizeObserver(draw).observe(root);
  if (calibrating) {
    lab.select(1);
    state.frame = 0;
    state.angle = -23;
    state.light = 55;
    state.elevation = 29;
  }
  at(study || calibrating ? 2.85 : 0);
  group('poses', -1);
  columns();
  schedule();
}
