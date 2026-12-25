import { styles, type StyleView } from './paint';
import type { Subject } from './bake';
import type { stage } from '../expressions/stage';
import type { calibration } from '../expressions/calibration';

export interface Study {
  models: Subject[];
  plates: string[];
}
const get = (id: string) => document.getElementById(id)!;
const select = (id: string) => get(id) as HTMLSelectElement;
const shapeLabels = ['Rounded', 'Angular', 'Faceted'];
const letters = ['A', 'B', 'C'];
const names = ['Pipeline', 'Materials', 'Geometry', 'Lighting', 'Stride + face'];

export function exhibit(
  study: Study,
  engine: ReturnType<typeof stage>,
  lab: ReturnType<typeof calibration>,
  refresh: () => void,
) {
  const { models } = study;
  const { state } = engine;
  const tool = document.createElement('div');
  tool.id = 'art-tools';
  tool.innerHTML = `
  <nav id="medium" aria-label="Art direction"></nav>
  <div id="art-slots"></div>
  <label id="shape-label">Shape <select id="shape"></select></label>
  <nav id="treatment" aria-label="Surface"><button>Source</button><button>Crunch</button></nav>
  <label>Paint mix <output id="percent"></output><input id="amount" type="range" min="0" max="100" value="100" step="1"></label>`;
  get('light-tools').before(tool);
  get('unison').hidden = true;
  get('face').hidden = true;
  get('style').hidden = true;
  get('mode').replaceChildren();
  document.title = 'The innkeeper · Art direction';
  document.querySelector('header small')!.textContent = 'Parahuman  /  Art direction';
  document.querySelector('header h1')!.textContent = 'The innkeeper';
  document.body.classList.add('art');
  const shape = select('shape'),
    strength = get('amount') as HTMLInputElement;
  const stageEl = get('stage'),
    header = get('legend'),
    apply = select('apply-look');
  const slots = [2, 3, 4];
  let mode = 0,
    medium = 4,
    raw = false,
    focus = -1;
  function tabs(id: string, items: readonly string[], change: (v: number) => void) {
    get(id).replaceChildren(
      ...items.map((name, i) => {
        const b = document.createElement('button');
        b.textContent = name;
        b.onclick = () => {
          focus = -1;
          change(i);
          refresh();
        };
        return b;
      }),
    );
  }
  function press(id: string, index: number) {
    get(id)
      .querySelectorAll('button')
      .forEach((b, i) => b.setAttribute('aria-pressed', String(i === index)));
  }
  tabs('mode', names, (i) => (mode = i));
  tabs('medium', styles, (i) => (medium = i));
  tabs('treatment', ['Source', 'Crunch'], (i) => (raw = !i));
  shapeLabels.forEach((v, i) => shape.add(new Option(v, String(i))));
  shape.onchange = () => refresh();
  slots.forEach((style, i) => {
    const label = document.createElement('label');
    label.textContent = letters[i];
    const s = document.createElement('select');
    s.setAttribute('aria-label', 'Material ' + letters[i]);
    styles.forEach((k, j) => s.add(new Option(k, String(j))));
    s.value = String(style);
    s.onchange = () => {
      slots[i] = +s.value;
      refresh();
    };
    label.append(s);
    get('art-slots').append(label);
  });
  strength.oninput = () => {
    state.views.forEach((view) => (view.mix = strength.valueAsNumber / 100));
    get('percent').textContent = strength.value + '%';
    engine.draw();
  };
  lab.select(1);
  state.angle = -11;
  state.frame = 0;
  state.light = 37;
  state.unison = true;
  function columns() {
    const id = +shape.value;
    const mix = strength.valueAsNumber / 100;
    const surface = (style: number, raw: boolean): StyleView => ({ style, raw, mix });
    let views: StyleView[];
    const lights = mode === 3;
    state.pair = mode === 4 && focus < 0;
    state.unison = true;
    state.compare = false;
    state.paint = 2;
    press('mode', mode);
    press('medium', medium);
    press('treatment', raw ? 0 : 1);
    press('view', state.frame);
    get('view').hidden = state.pair;
    if (mode === 0) {
      views = [surface(0, true), surface(medium, true), surface(medium, false)];
      if (!medium) views.shift();
    } else if (mode === 1) views = slots.map((s) => surface(s, raw));
    else views = Array.from({ length: mode === 4 ? 2 : 3 }, () => surface(medium, mode === 2 && raw));
    const visible = focus < 0 ? views.map((_, i) => i) : [focus];
    state.ids = visible.map((i) => (mode === 2 ? i : id));
    state.views = visible.map((i) => views[i]);
    state.lighting = lab.layout(lights, visible);
    apply.hidden = lights || ((mode === 1 || mode === 2) && raw);
    const light = apply.selectedIndex === 0 ? 'Original' : apply.selectedOptions[0].text.split(' · ').at(-1)!;
    get('percent').textContent = strength.value + '%';
    get('shape-label').hidden = mode === 2;
    get('medium').hidden = mode === 1;
    get('art-slots').hidden = mode !== 1;
    get('treatment').hidden = mode !== 1 && mode !== 2;
    get('study').classList.toggle('calibrating', lights);
    get('study').style.setProperty('--cols', String(visible.length));
    stageEl.classList.toggle('pair', visible.length === 2);
    stageEl.classList.toggle('full', !state.pair && state.frame === 3);
    stageEl.dataset.many = String(visible.length === 3);
    header.replaceChildren();
    visible.forEach((index, i) => {
      const view = views[index];
      const model = models[state.ids[i]];
      const b = document.createElement('button'),
        sub = document.createElement('span');
      const tris = (view.raw ? model.raw! : model.mesh).indices.length / 3;
      const art = styles[view.style];
      if (lights) {
        b.dataset.slot = String(index);
        b.textContent = lab.title(index);
        sub.textContent = lab.subtitle(index);
      } else {
        let label: string = art;
        if (mode === 0) label = view.raw ? (view.style ? art + ' surface' : 'GNM source') : art + ' + crunch';
        if (mode === 2) label = shapeLabels[index] + ' · ' + art;
        if (mode === 4) label = art + (index ? ' · Face' : ' · Stride');
        b.textContent = letters[index] + ' · ' + label;
        sub.textContent =
          (view.raw ? 'Source mesh' : light + ' lighting') + ' · ' + tris.toLocaleString('en-US') + ' tris';
      }
      b.append(sub);
      b.title = focus < 0 ? 'Isolate this view' : 'Compare all';
      b.onclick = () => {
        if (lights) lab.select(index);
        if (mode === 4) state.frame = index ? 0 : 3;
        focus = focus < 0 ? index : -1;
        refresh();
      };
      header.append(b);
    });
    get('note').textContent = [
      'Compare the original surface, the painted mesh and the same paint with relief. Select a heading to isolate it.',
      'Choose three materials. Switch between Source and Crunch without changing the camera or pose.',
      'The angular fit reshapes the head. The faceted version simplifies that fit before the bake.',
      'Adjust the lighting for this surface. Select a column to use it in the other views.',
      'Both cameras follow one performance. Choose Play and switch Walk or Look around independently.',
    ][mode];
    get('download').textContent = mode === 1 || mode === 2 ? 'Save color bakes' : 'Save color bake';
  }
  function records() {
    const unique = new Map<string, { name: string; field: Subject['field'] }>();
    state.views.forEach((view, i) => {
      if (mode === 0 && i === 0 && state.views.length > 1) return;
      const id = state.ids[i];
      const name = shapeLabels[id] + ' · ' + styles[view.style];
      if (!unique.has(name)) unique.set(name, { name, field: engine.bake(id, view) });
    });
    engine.draw();
    return [...unique.values()];
  }
  return { columns, records };
}
