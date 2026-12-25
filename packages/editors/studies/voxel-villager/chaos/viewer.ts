import { theatre, state, isStreet } from './stage';
import { names, roles, directions } from './cast';
import { duration, poses } from '../expressions/performance';

const el = (id: string) => document.getElementById(id)!;
const select = (id: string) => el(id) as HTMLSelectElement;
const input = (id: string) => el(id) as HTMLInputElement;
const views = ['Faces', 'Waist', 'Figures', 'Street', 'Footwear'];
const initial = { ...state };
const pressed = (node: Element, flag: boolean) => node.setAttribute('aria-pressed', String(flag));
function options(id: string, labels: string[]) {
  labels.forEach((label) => select(id).add(new Option(label)));
}
function buttons(id: string, labels: string[], choose: (i: number) => void) {
  const group = el(id);
  group.replaceChildren();
  labels.forEach((label, i) => {
    const b = document.createElement('button');
    b.innerHTML = label;
    b.onclick = () => choose(i);
    group.append(b);
  });
}
export function show(data: string[]) {
  const canvas = el('stage');
  const { draw, ready } = theatre(canvas, data);
  let playing = false,
    tick = 0,
    pendingFrame = 0,
    version = 0;
  function range() {
    const street = isStreet();
    const track = input('track');
    track.min = street ? '.8' : '-180';
    track.max = street ? '18' : '180';
    track.step = street ? '.05' : '1';
    track.value = String(street ? state.distance : state.angle);
    el('range').textContent = street ? state.distance.toFixed(2) + ' m' : Math.round(state.angle) + '°';
    for (const b of el('distance').children) pressed(b, parseFloat(b.textContent!) === state.distance);
  }
  function sync() {
    const street = isStreet();
    canvas.dataset.frame = state.frame;
    canvas.dataset.compare = String(state.compare);
    const columns = state.compare ? directions.length : roles.length;
    canvas.style.setProperty('--copies', String(columns));
    el('legend').style.gridTemplateColumns = 'repeat(' + columns + ',1fr)';
    for (const [i, b] of Array.from(el('art').children).entries())
      pressed(b, !state.compare && state.direction === i);
    for (const b of el('frame').children) pressed(b, b.textContent === state.frame);
    select('person').selectedIndex = state.role;
    select('motion').value = state.motion;
    select('expression').value = state.expression;
    select('motion').options[2].disabled = street;
    el('compare').hidden = street;
    select('vary').hidden = !state.compare;
    select('vary').selectedIndex = state.vary;
    el('compare').textContent = state.compare ? 'Show everyone' : 'Compare directions';
    pressed(el('compare'), state.compare);
    el('distance').hidden = !street;
    el('move').textContent = street ? 'Distance' : 'Turn';
    el('play').textContent = playing ? 'Pause' : 'Play';
    input('phase').value = String(state.time);
    range();
    const labels = state.compare ? directions : names.map((n, i) => n + '<span>' + roles[i] + '</span>');
    buttons('legend', labels, (i) => {
      if (state.compare) {
        state.direction = i;
        state.compare = false;
      } else {
        state.role = i;
        if (street) state.distance = 1;
        else state.compare = true;
      }
      refresh();
    });
    if (street) pressed(el('legend').children[state.role], true);
    el('status').textContent = street
      ? 'Eye height 1.59 m · Vertical field of view 52° · Select a name to approach. Drag to change distance.'
      : state.compare
        ? [
            'Same pose and light. Choose a heading to see the whole cast. Drag to turn.',
            directions[state.direction] + ' paint on all four builds. Drag to turn.',
            directions[state.direction] + ' build with all four finishes. Drag to turn.',
          ][state.vary]
        : 'Choose a name to compare all four directions. Drag to turn. Figures share one scale.';
  }
  async function refresh() {
    const request = ++version;
    sync();
    canvas.classList.add('busy');
    try {
      await ready();
    } catch (e) {
      canvas.classList.remove('busy');
      el('status').textContent = String(e);
      return;
    }
    if (request !== version) return;
    draw();
    canvas.classList.remove('busy');
  }
  buttons('art', directions, (i) => {
    state.direction = i;
    state.compare = false;
    refresh();
  });
  buttons('frame', views, (i) => {
    state.frame = views[i];
    if (isStreet()) {
      state.compare = false;
      if (state.motion === 'Walk') state.motion = 'Glance';
    }
    refresh();
  });
  options(
    'person',
    names.map((n, i) => n + ' · ' + roles[i]),
  );
  select('person').onchange = () => {
    state.role = select('person').selectedIndex;
    if (isStreet()) state.distance = 1;
    else state.compare = true;
    refresh();
  };
  el('compare').onclick = () => {
    state.compare = !state.compare;
    refresh();
  };
  select('vary').onchange = () => {
    state.vary = select('vary').selectedIndex;
    refresh();
  };
  options('expression', ['Auto', ...Object.keys(poses)]);
  select('expression').onchange = () => {
    state.expression = select('expression').value;
    draw();
  };
  for (const child of el('distance').querySelectorAll('button'))
    child.onclick = () => {
      state.distance = parseFloat(child.textContent!);
      range();
      draw();
    };
  input('track').oninput = () => {
    if (isStreet()) state.distance = input('track').valueAsNumber;
    else state.angle = input('track').valueAsNumber;
    range();
    draw();
  };
  let drag = 0,
    origin = 0;
  canvas.onpointerdown = (e) => {
    canvas.setPointerCapture(e.pointerId);
    drag = e.clientX;
    origin = isStreet() ? state.distance : state.angle;
  };
  canvas.onpointermove = (e) => {
    if (!canvas.hasPointerCapture(e.pointerId)) return;
    const fraction = (e.clientX - drag) / canvas.clientWidth;
    if (isStreet()) state.distance = Math.max(0.8, Math.min(18, origin + fraction * 15));
    else state.angle = Math.round(((((origin - fraction * 270) % 360) + 540) % 360) - 180);
    range();
    draw();
  };
  function animate(now: number) {
    if (!playing) return;
    state.time = (state.time + Math.max(0, Math.min(0.1, (now - tick) / 1000))) % duration;
    tick = now;
    input('phase').value = String(state.time);
    draw();
    pendingFrame = requestAnimationFrame(animate);
  }
  function play(on: boolean) {
    if (on && state.motion === 'Still') state.motion = 'Glance';
    if (on && !playing) {
      tick = performance.now();
      pendingFrame = requestAnimationFrame(animate);
    }
    if (!on) cancelAnimationFrame(pendingFrame);
    playing = on;
    sync();
    draw();
  }
  select('motion').onchange = () => {
    state.motion = select('motion').value;
    play(state.motion !== 'Still');
  };
  el('play').onclick = () => play(!playing);
  input('phase').oninput = () => {
    state.time = input('phase').valueAsNumber;
    if (state.motion === 'Still') state.motion = 'Glance';
    play(false);
  };
  el('reset').onclick = () => {
    cancelAnimationFrame(pendingFrame);
    playing = false;
    Object.assign(state, initial);
    refresh();
  };
  new ResizeObserver(draw).observe(canvas);
  refresh();
}
