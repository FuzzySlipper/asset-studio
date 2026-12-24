import { stage } from './render';
import type { StudyModel } from './bake';

const el = (id: string) => document.getElementById(id)!;
export async function show(payload: string, background: string) {
  const binary = Uint8Array.from(atob(payload), (c) => c.charCodeAt(0));
  const stream = new Blob([binary]).stream().pipeThrough(new DecompressionStream('gzip'));
  const models: StudyModel[] = await new Response(stream).json();
  const root = el('stage');
  const { state, draw } = stage(root, models);
  const compare = el('compare'),
    sweep = el('sweep'),
    play = el('play');
  const phase = el('phase') as HTMLInputElement;
  const body = el('model') as HTMLSelectElement;
  const headers = Array.from(el('legend').querySelectorAll('button'));
  const treatments = headers.map((button) => button.innerHTML);
  models.forEach((model, i) => body.add(new Option(model.name, String(i))));
  if (models.length === 3) body.add(new Option('Compare bodies', '-1'));
  const controls = ['light', 'elevation', 'clothEdge', 'hairEdge', 'leatherEdge', 'steps'] as const;
  const walk = models[0].walk;
  const count = walk.frames.length;
  phase.max = String(count - 1);
  if (!background) el('view').querySelector('[data-value="3"]')!.remove();
  else
    for (let i = 0; i < 3; i++) {
      const image = new Image();
      image.alt = '';
      image.src = background;
      el('plate').append(image);
    }

  function updatePhase() {
    phase.value = String(Math.max(state.frame, 0));
    el('counter').textContent = state.frame < 0 ? 'Standing' : state.frame + 1 + ' / ' + count;
  }
  function update() {
    const bodies = state.model < 0;
    const many = bodies || state.mode === -1;
    root.classList.toggle('ruins', state.view === 3);
    root.classList.toggle('full', state.view === 1);
    root.dataset.many = String(many);
    root.style.setProperty('--copies', many ? '3' : '1');
    body.value = String(state.model);
    headers.forEach((button, i) => {
      button.innerHTML = bodies ? models[2 - i].name : treatments[i];
      button.setAttribute('aria-pressed', String(!bodies && i === state.mode));
    });
    for (const id of ['view', 'detail'] as const) {
      for (const button of el(id).querySelectorAll('button')) {
        button.setAttribute('aria-pressed', String(Number(button.dataset.value) === state[id]));
      }
    }
    compare.textContent = bodies ? 'Compare lighting' : many ? 'Isolate mix' : 'Compare lighting';
    for (const id of controls) {
      const input = el(id) as HTMLInputElement;
      const value = state[id];
      input.value = String(value);
      input.previousElementSibling!.textContent = id.endsWith('Edge')
        ? Math.round(value * 100) + '%'
        : id === 'steps'
          ? String(value || 'Off')
          : value + '°';
    }
    el('status').textContent = bodies
      ? 'Same wardrobe, camera and mixed lighting'
      : models[state.model].variants[state.detail].length.toLocaleString('en-US') +
        ' cells  ·  ' +
        (state.detail ? '15 mm throughout' : '3.75 mm face  ·  7.5 mm trim  ·  15 mm skirt');
    el('note').textContent =
      state.view === 3
        ? 'Live figure over a fixed reference image'
        : 'Skin keeps B lighting across all treatments.';
    updatePhase();
    draw();
  }
  body.onchange = () => {
    state.model = Number(body.value);
    if (state.model < 0) state.mode = -1;
    update();
  };
  headers.forEach((button, i) => {
    button.onclick = () => {
      if (state.model < 0) {
        state.model = 2 - i;
        state.mode = 1;
      } else state.mode = state.mode === i ? -1 : i;
      update();
    };
  });
  for (const id of ['view', 'detail'] as const) {
    el(id).onclick = (e) => {
      const button = (e.target as HTMLElement).closest('button');
      if (!button) return;
      state[id] = Number(button.dataset.value);
      if (state.model >= 0 && state.view === 3 && state.mode === -1) state.mode = 1;
      update();
    };
  }
  compare.onclick = () => {
    if (state.model < 0) {
      state.model = 0;
      state.mode = -1;
    } else state.mode = state.mode === -1 ? 1 : -1;
    update();
  };

  let walking = false,
    sweeping = false,
    last = 0,
    tick = 0,
    sun = state.light,
    time = 0;
  function animate(now: number) {
    tick = 0;
    const elapsed = last ? now - last : 0;
    last = now;
    const old = state.frame,
      angle = state.light;
    if (walking) {
      time = (time + (elapsed / 1000 / walk.duration) * count) % count;
      state.frame = Math.floor(time);
    }
    if (sweeping) {
      sun = ((sun + elapsed * 0.025 + 180) % 360) - 180;
      state.light = Math.round(sun);
    }
    if (state.light !== angle) update();
    else if (state.frame !== old) {
      updatePhase();
      draw();
    }
    if (walking || sweeping) tick = requestAnimationFrame(animate);
  }
  function playback() {
    play.textContent = walking ? 'Pause walk' : 'Play walk';
    sweep.textContent = sweeping ? 'Pause sun' : 'Sweep sun';
    if (!tick && (walking || sweeping)) {
      last = 0;
      tick = requestAnimationFrame(animate);
    }
  }
  play.onclick = () => {
    walking = !walking;
    time = Math.max(0, state.frame);
    playback();
  };
  sweep.onclick = () => {
    sweeping = !sweeping;
    sun = state.light;
    playback();
  };
  el('stand').onclick = () => {
    walking = false;
    state.frame = -1;
    playback();
    update();
  };
  phase.oninput = () => {
    walking = false;
    state.frame = phase.valueAsNumber;
    playback();
    update();
  };
  for (const id of controls) {
    const input = el(id) as HTMLInputElement;
    input.oninput = () => {
      if (id === 'light') {
        sweeping = false;
        playback();
      }
      if ((id.endsWith('Edge') || id === 'steps') && state.mode >= 0) state.mode = 1;
      state[id] = input.valueAsNumber;
      update();
    };
  }
  let start = 0,
    pending = false;
  root.onpointerdown = (e) => {
    root.setPointerCapture(e.pointerId);
    start = state.angle + e.clientX * 0.5;
  };
  root.onpointermove = (e) => {
    if (!root.hasPointerCapture(e.pointerId)) return;
    state.angle = start - e.clientX * 0.5;
    if (!pending) {
      pending = true;
      requestAnimationFrame(() => {
        pending = false;
        draw();
      });
    }
  };
  root.onkeydown = (e) => {
    if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
      e.preventDefault();
      state.angle += e.key === 'ArrowRight' ? 5 : -5;
      draw();
    }
  };
  new ResizeObserver(draw).observe(root);
  update();
}
