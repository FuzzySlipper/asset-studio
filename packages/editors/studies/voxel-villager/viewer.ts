import { stage } from './render';
import type { StudyModel } from './bake';

const el = (id: string) => document.getElementById(id)!;
export async function show(payload: string, background: string) {
  const binary = Uint8Array.from(atob(payload), (c) => c.charCodeAt(0));
  const stream = new Blob([binary]).stream().pipeThrough(new DecompressionStream('gzip'));
  const models: StudyModel[] = await new Response(stream).json();
  const root = el('stage');
  const { state, draw, groups } = stage(root, models);
  const compare = el('compare'),
    sweep = el('sweep'),
    play = el('play');
  const phase = el('phase') as HTMLInputElement;
  const body = el('model') as HTMLSelectElement;
  const headers = Array.from(el('legend').querySelectorAll('button'));
  models.forEach((model, i) => body.add(new Option(model.name, String(i))));
  if (models.length === 1)
    el('group')
      .querySelectorAll('[data-value="outfit"],[data-value="body"]')
      .forEach((b) => b.remove());
  const controls = [
    'paintStrength',
    'light',
    'elevation',
    'clothEdge',
    'hairEdge',
    'leatherEdge',
    'steps',
  ] as const;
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
    const modelsVary = state.group === 'outfit' || state.group === 'body';
    const many = state.mode === -1;
    const labels = groups[state.group];
    body.hidden = modelsVary;
    for (const button of el('group').querySelectorAll('button'))
      button.setAttribute('aria-pressed', String(button.dataset.value === state.group));
    root.classList.toggle('ruins', state.view === 3);
    root.classList.toggle('full', state.view === 1);
    root.dataset.many = String(many);
    root.style.setProperty('--copies', many ? '3' : '1');
    body.value = String(state.model);
    headers.forEach((button, i) => {
      button.textContent = state.group === 'body' && i === 2 ? 'GNM tuned' : labels[i];
      button.setAttribute('aria-pressed', String(i === state.mode));
    });
    for (const id of ['view', 'detail'] as const) {
      for (const button of el(id).querySelectorAll('button')) {
        button.setAttribute('aria-pressed', String(Number(button.dataset.value) === state[id]));
      }
    }
    const preferred = state.group === 'lighting' ? 1 : 2;
    compare.textContent = many ? 'Isolate ' + headers[preferred].textContent : 'Compare all';
    for (const id of controls) {
      const input = el(id) as HTMLInputElement;
      const value = state[id];
      input.value = String(value);
      input.previousElementSibling!.textContent =
        id.endsWith('Edge') || id === 'paintStrength'
          ? Math.round(value * 100) + '%'
          : id === 'steps'
            ? String(value || 'Off')
            : value + '°';
    }
    el('status').textContent = modelsVary
      ? state.group === 'outfit'
        ? 'Same GNM body · mixed lighting'
        : 'Same wardrobe · mixed lighting'
      : models[state.model].variants[state.detail].length.toLocaleString('en-US') +
        ' cells  ·  ' +
        (state.detail ? '15 mm throughout' : '3.75 mm face  ·  7.5 mm trim  ·  15 mm skirt');
    el('note').textContent =
      state.view === 3
        ? 'Live figure over a fixed reference image'
        : 'Drag to orbit · Select a heading to inspect a single view.';
    updatePhase();
    draw();
  }
  body.onchange = () => {
    state.model = Number(body.value);
    update();
  };
  el('group').onclick = (e) => {
    const button = (e.target as HTMLElement).closest('button');
    if (!button) return;
    const next = button.dataset.value as keyof typeof groups;
    if (state.mode >= 0 && (state.group === 'outfit' || state.group === 'body')) {
      state.model = models.findIndex((m) => m.name === groups[state.group][state.mode]);
    }
    state.group = next;
    state.mode = -1;
    if (next === 'outfit') {
      state.view = 4;
      state.angle = -90;
    }
    if (next === 'body') {
      state.view = 1;
      state.angle = -27;
    }
    if (next === 'paint' && state.view === 4) {
      state.view = 0;
      state.angle = -27;
    }
    update();
  };
  headers.forEach((button, i) => {
    button.onclick = () => {
      state.mode = state.mode === i ? -1 : i;
      update();
    };
  });
  for (const id of ['view', 'detail'] as const) {
    el(id).onclick = (e) => {
      const button = (e.target as HTMLElement).closest('button');
      if (!button) return;
      state[id] = Number(button.dataset.value);
      if (id === 'view') {
        if (state.view === 4) state.angle = -90;
        else if (state.angle === -90) state.angle = -27;
        if (state.view === 3 && state.mode < 0) state.mode = state.group === 'lighting' ? 1 : 2;
      }
      update();
    };
  }
  compare.onclick = () => {
    state.mode = state.mode === -1 ? (state.group === 'lighting' ? 1 : 2) : -1;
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
      if (state.group === 'lighting' && (id.endsWith('Edge') || id === 'steps') && state.mode >= 0) state.mode = 1;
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
