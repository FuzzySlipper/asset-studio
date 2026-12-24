import { stage } from './render';

const el = (id: string) => document.getElementById(id)!;
export function show(models: number[][][], background: string) {
  const root = el('stage');
  const { state, draw } = stage(root, models);
  const compare = el('compare');
  const sweep = el('sweep');
  const panels = ['view', 'detail', 'legend'] as const;
  const knobs = ['light', 'elevation', 'crunch', 'steps'] as const;
  const sliders = knobs.map((id) => el(id) as HTMLInputElement);
  if (!background) el('view').querySelector('[data-value="3"]')!.remove();
  else
    for (let i = 0; i < 3; i++) {
      const image = new Image();
      image.alt = '';
      image.src = background;
      el('plate').append(image);
    }
  function update() {
    const many = state.mode === -1;
    const ruins = state.view === 3;
    root.classList.toggle('ruins', ruins);
    root.classList.toggle('full', state.view === 1);
    root.dataset.many = String(many);
    root.style.setProperty('--copies', many ? '3' : '1');
    for (const id of panels) {
      for (const button of el(id).querySelectorAll('button')) {
        const active = Number(button.dataset.value) === state[id === 'legend' ? 'mode' : id];
        button.setAttribute('aria-pressed', String(active));
      }
    }
    compare.textContent = many ? 'Isolate C' : 'Compare all three';
    for (const [i, input] of sliders.entries()) {
      const id = knobs[i];
      const value = state[id];
      input.value = String(value);
      input.previousElementSibling!.textContent =
        id === 'crunch' ? Math.round(value * 100) + '%' : id === 'steps' ? String(value || 'Off') : value + '°';
    }
    el('status').textContent =
      models[state.detail].length.toLocaleString('en-US') +
      ' surface cells  ·  ' +
      (state.detail ? '15 mm throughout' : '3.75 mm face  ·  7.5 mm trim  ·  15 mm skirt');
    el('note').textContent = ruins
      ? 'Live character on a fixed reference background'
      : state.steps
        ? 'C uses twice as many light steps on skin.'
        : 'C uses continuous light with material-specific edges.';
    draw();
  }

  for (const id of panels) {
    el(id).onclick = (e) => {
      const button = (e.target as HTMLElement).closest('button');
      if (!button) return;
      const key = id === 'legend' ? 'mode' : id;
      const value = Number(button.dataset.value);
      if (key === 'view' && value === 3 && state.mode === -1) state.mode = 2;
      state[key] = key === 'mode' && state.mode === value ? -1 : value;
      update();
    };
  }
  compare.onclick = () => {
    state.mode = state.mode === -1 ? 2 : -1;
    update();
  };
  let frame = 0;
  function stop() {
    cancelAnimationFrame(frame);
    frame = 0;
    sweep.textContent = 'Sweep sun';
  }
  sweep.onclick = () => {
    if (frame) return stop();
    const start = performance.now();
    const original = state.light;
    sweep.textContent = 'Pause sun';
    function tick(t: number) {
      const angle = ((Math.round(original + (t - start) * 0.025) + 180) % 360) - 180;
      if (state.light !== angle) {
        state.light = angle;
        update();
      }
      frame = requestAnimationFrame(tick);
    }
    frame = requestAnimationFrame(tick);
  };
  sliders.forEach((input, i) => {
    input.oninput = () => {
      const id = knobs[i];
      if (id === 'light') stop();
      if (i >= 2 && state.mode >= 0) state.mode = 2;
      state[id] = input.valueAsNumber;
      update();
    };
  });
  let start = 0;
  let pending = false;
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
