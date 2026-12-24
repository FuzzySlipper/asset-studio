import { names, stage } from './stage';
import type { Subject } from './bake';

const el = (id: string) => document.getElementById(id)!;
const select = (id: string) => el(id) as HTMLSelectElement;
const range = (id: string) => el(id) as HTMLInputElement;
const format = (n: number) => n.toLocaleString('en-US');

export async function show(payload: string, background: string) {
  const packed = Uint8Array.from(atob(payload), (c) => c.charCodeAt(0));
  const model: Subject = await new Response(
    new Blob([packed]).stream().pipeThrough(new DecompressionStream('gzip')),
  ).json();
  const root = el('stage');
  const { draw, state, counts } = stage(root, model);
  const phase = range('phase'),
    count = model.walk.frames.length;
  phase.max = String(count - 1);
  const level = select('level'),
    path = select('path'),
    normal = select('normal');
  model.lods.forEach((lod, i) => level.add(new Option(format(lod.indices.length / 3) + ' triangles', String(i))));
  level.value = '1';
  if (!background) el('view').querySelector('[data-index="3"]')!.remove();
  else
    for (let i = 0; i < 3; i++) {
      const img = new Image();
      img.alt = '';
      img.src = background;
      el('plate').append(img);
    }
  let panel = 0,
    solo = -1;
  const descriptions = [
    'Surface trace keeps the original outline. The envelope adds room for relief on the hair, limbs and hem.',
    'Three stepped meshes sample the same fine paint. The coarser cuts project it onto larger cells.',
    'One ordinary skinned mesh. Fixed paint stays in place. The other two trace the view through the surface.',
    'The same shader, paint and walk on three simplified meshes. Counts exclude the shared shadow pass.',
  ];
  const labels = ['High detail', 'Medium detail', 'Low detail'];
  function timeReadout() {
    phase.value = String(Math.max(0, state.frame));
    el('counter').textContent = state.frame < 0 ? 'Standing' : state.frame + 1 + ' / ' + count;
  }
  function sliders() {
    for (const key of ['lift', 'light', 'elevation'] as const) {
      const input = range(key);
      input.value = String(state[key]);
      input.previousElementSibling!.textContent = key === 'lift' ? state.lift.toFixed(2) + '×' : state[key] + '°';
    }
  }
  function update() {
    const methods = [[0, 3, 4], [0, 5, 1], [2, 3, 4], Array(3).fill(Number(path.value))][panel] as number[];
    const lods = panel === 3 ? [0, 1, 2] : Array(3).fill(Number(level.value));
    const ids = solo < 0 ? [0, 1, 2] : [solo];
    state.methods = ids.map((i) => methods[i]);
    state.lods = ids.map((i) => lods[i]);
    state.form = Number(normal.value);
    level.hidden = panel === 1 || panel === 3;
    path.hidden = panel !== 3;
    normal.hidden = panel === 1;
    range('lift').parentElement!.hidden = !methods.includes(4);
    root.classList.toggle('ruins', state.view === 3);
    root.classList.toggle('full', state.view === 1);
    root.dataset.many = String(solo < 0);
    root.style.setProperty('--copies', String(ids.length));
    for (const id of ['compare', 'view']) {
      for (const b of el(id).querySelectorAll('button'))
        b.setAttribute(
          'aria-pressed',
          String(Number(b.dataset.index) === (id === 'compare' ? panel : state.view)),
        );
    }
    timeReadout();
    sliders();
    draw();
    el('legend')
      .querySelectorAll('button')
      .forEach((b, i) => {
        const stats = counts(methods[i], lods[i]);
        const text = panel === 3 ? labels[i] : names[methods[i]];
        const sub = document.createElement('span');
        sub.textContent = format(stats.triangles) + ' tris · ' + format(stats.vertices) + ' verts';
        b.replaceChildren(text, sub);
        b.setAttribute('aria-pressed', String(solo === i));
      });
    el('isolate').textContent = solo >= 0 ? 'Compare all' : panel === 3 ? 'Isolate medium' : 'Isolate right';
    el('note').textContent =
      state.view === 3
        ? '3D character on a fixed backdrop. Drag to adjust the viewing angle.'
        : descriptions[panel];
  }
  for (const key of ['compare', 'view', 'legend']) {
    el(key).onclick = (event) => {
      const b = (event.target as HTMLElement).closest('button');
      if (!b) return;
      const i = Number(b.dataset.index);
      if (key === 'compare') {
        panel = i;
        solo = -1;
      }
      if (key === 'legend') solo = solo === i ? -1 : i;
      if (key === 'view') {
        state.view = i;
        if (i === 4) state.angle = -90;
        else if (state.angle === -90) state.angle = -27;
        if (i === 3 && solo < 0) solo = panel === 3 ? 1 : 2;
      }
      update();
    };
  }
  el('isolate').onclick = () => {
    solo = solo >= 0 ? -1 : panel === 3 ? 1 : 2;
    update();
  };
  for (const s of [level, path, normal]) s.onchange = update;
  let walk = false,
    sun = false,
    last = 0,
    request = 0,
    t = 0,
    direction = state.light;
  function animate(now: number) {
    request = 0;
    const dt = last ? now - last : 0;
    last = now;
    if (walk) {
      t = (t + ((dt / 1000) * count) / model.walk.duration) % count;
      state.frame = Math.floor(t);
      timeReadout();
    }
    if (sun) {
      direction = ((direction + 180 + dt * 0.025) % 360) - 180;
      state.light = Math.round(direction);
      sliders();
    }
    draw();
    schedule();
  }
  function schedule() {
    if ((walk || sun) && !request) request = requestAnimationFrame(animate);
    if (!walk && !sun) last = 0;
    el('play').textContent = walk ? 'Pause walk' : 'Play walk';
    el('sweep').textContent = sun ? 'Pause sun' : 'Sweep sun';
  }
  el('play').onclick = () => {
    walk = !walk;
    t = Math.max(0, state.frame);
    schedule();
  };
  el('sweep').onclick = () => {
    sun = !sun;
    direction = state.light;
    schedule();
  };
  el('stand').onclick = () => {
    walk = false;
    state.frame = -1;
    schedule();
    update();
  };
  phase.oninput = () => {
    walk = false;
    state.frame = phase.valueAsNumber;
    schedule();
    timeReadout();
    draw();
  };
  for (const id of ['lift', 'light', 'elevation'] as const) {
    const control = range(id);
    control.oninput = () => {
      if (id === 'light') {
        sun = false;
        schedule();
      }
      state[id] = control.valueAsNumber;
      sliders();
      draw();
    };
  }
  let start = 0;
  root.onpointerdown = (e) => {
    root.setPointerCapture(e.pointerId);
    start = state.angle + e.clientX * 0.5;
  };
  root.onpointermove = (e) => {
    if (root.hasPointerCapture(e.pointerId)) {
      state.angle = start - e.clientX * 0.5;
      draw();
    }
  };
  root.onkeydown = (e) => {
    if (['ArrowRight', 'ArrowLeft'].includes(e.key)) {
      state.angle += e.key === 'ArrowRight' ? 5 : -5;
      e.preventDefault();
      draw();
    }
  };
  new ResizeObserver(draw).observe(root);
  update();
}
