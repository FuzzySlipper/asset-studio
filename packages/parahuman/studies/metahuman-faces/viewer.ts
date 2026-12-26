import { blank, bones, pads, evaluate, keys, looks, skin, targets, type Frame, type Recipe } from './model';
import { decode, topology, type Catalog } from './pack';
import { studio, exportFace } from './render';
import { controls as anatomy, loadSettings, type Control } from './model';
import { marginHeight } from './eyes';
import { section } from './section';

const get = (id: string) => document.getElementById(id)!;
const button = (id: string) => get(id) as HTMLButtonElement;
const input = (id: string) => get(id) as HTMLInputElement;
const first = get('first') as HTMLSelectElement,
  second = get('second') as HTMLSelectElement;
const message = get('message');
function notice(text: string) {
  message.hidden = !text;
  message.textContent = text;
}
const fail = (e: unknown) => notice(e instanceof Error ? e.message : String(e));
function download(data: ArrayBuffer | string, name: string, type: string) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([data], { type }));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 30000);
}
function data(name: string) {
  const raw = atob(get('face-' + name).textContent!);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < bytes.length; i++) bytes[i] = raw.charCodeAt(i);
  return bytes;
}
function start() {
  const catalog = JSON.parse(get('catalog').textContent!) as Catalog;
  const meshes = topology(data('topology'));
  const reg = skin(meshes[0]);
  const display = studio(document.querySelector('canvas')!, meshes);
  const names = catalog.names;
  const scroll = get('scroll'),
    cells = get('cells');
  const frames = new Map<string, Frame>();
  const results = new Map<string, Float32Array>();
  const references = new Map<string, Float32Array>();
  const reference = get('reference') as HTMLSelectElement;
  const recipe = { ...looks['Deep set'] };
  let focus = 'face';
  let angle = 0,
    pitch = 0,
    zoom = 1,
    heat = false,
    showOriginals = false,
    mode = 'compare';
  get('source').textContent = names.length + ' presets · LOD 0 · NeDO';
  get('all').textContent = 'All ' + names.length;
  for (const name of names) {
    first.add(new Option(name, name));
    second.add(new Option(name, name));
  }
  first.value = names.includes('Ada') ? 'Ada' : names[0];
  second.value = names.includes('Bruce') ? 'Bruce' : names[1];
  function state(name: string) {
    let frame = frames.get(name);
    if (!frame) {
      frame = decode(catalog, meshes, name, data(name), data(name + '.light'));
      frames.set(name, frame);
    }
    return frame;
  }
  function result(frame: Frame) {
    let pos = results.get(frame.name);
    if (!pos) {
      pos = evaluate(reg, frame, recipe).points;
      results.set(frame.name, pos);
    }
    return pos;
  }
  function left(frame: Frame) {
    if (mode === 'all' || reference.value === 'base') return frame.base;
    let pos = references.get(frame.name);
    if (!pos) {
      const r = { ...recipe, drape: 0 };
      if (reference.value === 'structure') for (const k of keys(pads)) r[k] = 0;
      pos = evaluate(reg, frame, r).points;
      references.set(frame.name, pos);
    }
    return pos;
  }
  function span(points: Float32Array, region: string) {
    const marker = (side: string) => points[catalog.markers[region + '_' + side] * 3];
    return Math.abs(marker('L') - marker('R')).toFixed(1);
  }
  function readout(p: Float32Array) {
    const a = meshes[0].anatomy!;
    const x = (v: number) => p[3 * v],
      y = (v: number) => p[3 * v + 1];
    const distance = (ids: number[]) => {
      const values = ids.map(x);
      return (Math.max(...values) - Math.min(...values)).toFixed(1);
    };
    if (focus !== 'face' || group === 'orbit') {
      const [l, r] = a.eyes,
        cx = x(r.joint);
      const gap = marginHeight(p, r.upper, cx) - marginHeight(p, r.lower, cx);
      return 'Centers ' + (x(l.joint) - cx).toFixed(1) + ' · Opening ' + gap.toFixed(1) + ' mm';
    }
    if (group === 'nose') return 'Nostril span ' + distance(a.nostrils) + ' mm';
    if (group === 'skull') return 'Cranium ' + span(p, 'skullSide') + ' · Ears ' + distance(a.earTips) + ' mm';
    if (group === 'mouth')
      return 'Width ' + distance(a.corners) + ' · Lips ' + (y(a.upperLip) - y(a.lowerLip)).toFixed(1) + ' mm';
    return 'Cheek ' + span(p, 'cheekbone') + ' · Jaw ' + span(p, 'jaw') + ' mm';
  }
  function pressed(id: string, value: string) {
    get(id)
      .querySelectorAll('button')
      .forEach((b) => b.setAttribute('aria-pressed', String(b.value === value)));
  }

  // All cards share one renderer. Evaluate only visible identities, caching
  // the rest and edited positions until a parameter actually changes.
  let pending = 0;
  function* draw() {
    const bounds = get('stage').getBoundingClientRect();
    if (!bounds.width || !bounds.height) return;
    display.begin();
    let start = performance.now();
    for (const cell of cells.querySelectorAll<HTMLElement>('.cell')) {
      const rect = cell.getBoundingClientRect();
      if (rect.bottom <= bounds.top || rect.top >= bounds.bottom) continue;
      const frame = state(cell.dataset.name!);
      const changed = cell.classList.contains('edit') && !(mode === 'all' && showOriginals);
      const before = left(frame);
      const points = changed ? result(frame) : before;
      const slice = cell.querySelector('canvas');
      if (slice) section(slice, meshes, frame.base, points, zoom);
      else
        display.draw(
          frame,
          points,
          new DOMRect(rect.x - bounds.left, rect.y - bounds.top, rect.width, rect.height),
          (angle * Math.PI) / 180,
          (pitch * Math.PI) / 180,
          zoom,
          focus === 'eyes',
          heat && changed ? before : undefined,
        );
      const tag = cell.querySelector('.tag');
      if (tag) {
        const label = readout(points);
        if (tag.textContent !== label) tag.textContent = label;
      }
      // First opening the gallery can involve decoding all 29 heads.
      // Share the main thread with pointer and scroll events between cards.
      if (mode === 'all' && performance.now() - start > 26) {
        yield;
        start = performance.now();
      }
    }
  }
  function refresh() {
    cancelAnimationFrame(pending);
    const work = draw();
    const next = () => {
      try {
        if (!work.next().done) pending = requestAnimationFrame(next);
      } catch (e) {
        fail(e);
      }
    };
    pending = requestAnimationFrame(next);
  }
  function addCell(name: string, label: string, edit: boolean) {
    const cell = document.createElement(mode === 'all' ? 'button' : 'div');
    cell.className = edit ? 'cell edit' : 'cell';
    cell.dataset.name = name;
    const badge = document.createElement('span');
    badge.className = 'badge';
    badge.textContent = label;
    cell.append(badge);
    if (mode === 'all') {
      cell.setAttribute('aria-label', 'Inspect ' + name);
      cell.onclick = () => {
        first.value = name;
        layout('single');
      };
    } else {
      if (focus === 'section') cell.append(document.createElement('canvas'));
      const tag = document.createElement('span');
      tag.className = 'tag';
      cell.append(tag);
    }
    cells.append(cell);
  }
  function overlays() {
    get('change').setAttribute('aria-pressed', String(heat));
    get('change').textContent = heat ? 'Hide change' : 'Show change';
    get('original').setAttribute('aria-pressed', String(showOriginals));
    get('legend').hidden = !heat || focus === 'section';
    refresh();
  }
  function layout(view: string) {
    mode = view;
    if (mode === 'all' && focus === 'section') focus = 'eyes';
    const cut = focus === 'section';
    pressed('focus', focus);
    get('angle').hidden = get('change').hidden = cut;
    get('focus').querySelector<HTMLButtonElement>('[value=section]')!.hidden = mode === 'all';
    showOriginals = false;
    pressed('mode', mode);
    get('original').hidden = mode !== 'all';
    reference.hidden = mode === 'all';
    get('b').hidden = get('swap').hidden = mode !== 'compare';
    get('note').textContent =
      mode === 'compare'
        ? 'A and B share every edit. Export saves A.'
        : mode === 'single'
          ? 'Changing the preset keeps the same edit.'
          : 'Choose a head to inspect it. Export saves A.';
    get('guide').textContent = cut
      ? 'Right eye · Globe in teal · Skin in amber · 5 mm grid · Scroll to zoom'
      : mode === 'all'
        ? 'Select a face to inspect · Scroll for more'
        : 'Drag to orbit · Scroll to zoom · Double-click to reset';
    cells.className = mode;
    cells.replaceChildren();
    scroll.scrollTop = 0;
    if (mode === 'all') {
      for (const name of names) addCell(name, name, true);
    } else {
      const row = (name: string, code: string) => {
        const label =
          reference.value === 'base' ? 'Original' : reference.value === 'structure' ? 'Structure' : 'Gravity off';
        addCell(name, code + ' · ' + name + ' / ' + label, false);
        addCell(name, code + ' · ' + name + ' / Edited', true);
      };
      row(first.value, 'A');
      if (mode === 'compare') row(second.value, 'B');
    }
    overlays();
  }
  function setNames(a: string, b: string) {
    first.value = a;
    second.value = b;
    layout(mode);
  }
  first.onchange = second.onchange = () => layout(mode);
  for (const b of get('focus').querySelectorAll('button'))
    b.onclick = () => {
      focus = b.value;
      zoom = 1;
      if (focus === 'eyes') {
        angle = 0;
        pitch = 0;
        pressed('angle', '0');
      }
      layout(mode);
    };
  reference.onchange = () => {
    references.clear();
    layout(mode);
  };
  button('swap').onclick = () => setNames(second.value, first.value);
  get('mode')
    .querySelectorAll('button')
    .forEach((b) => (b.onclick = () => layout(b.value)));
  get('angle')
    .querySelectorAll('button')
    .forEach(
      (b) =>
        (b.onclick = () => {
          angle = Number(b.value);
          pitch = 0;
          pressed('angle', b.value);
          refresh();
        }),
    );
  get('change').onclick = () => {
    heat = !heat;
    if (heat) showOriginals = false;
    overlays();
  };
  get('original').onclick = () => {
    showOriginals = !showOriginals;
    if (showOriginals) heat = false;
    overlays();
  };
  let drag: { x: number; y: number; angle: number; pitch: number } | null = null;
  scroll.onpointerdown = (e) => {
    if (mode === 'all' || focus === 'section') return;
    scroll.setPointerCapture(e.pointerId);
    drag = { x: e.clientX, y: e.clientY, angle, pitch };
  };
  scroll.onpointermove = (e) => {
    if (!drag) return;
    angle = drag.angle + (e.clientX - drag.x) * 0.43;
    pitch = Math.min(42, Math.max(-42, drag.pitch + (e.clientY - drag.y) * 0.31));
    pressed('angle', '');
    refresh();
  };
  scroll.onlostpointercapture = () => {
    drag = null;
  };
  scroll.onwheel = (e) => {
    if (mode === 'all') return;
    e.preventDefault();
    zoom = Math.min(2.6, Math.max(0.72, zoom * Math.exp(-e.deltaY * 0.001)));
    refresh();
  };
  scroll.ondblclick = get('reset-view').onclick = () => {
    angle = 0;
    pitch = 0;
    zoom = 1;
    pressed('angle', '0');
    refresh();
  };
  scroll.onscroll = refresh;

  const controls = new Map<keyof Recipe, { control: HTMLInputElement; output: HTMLOutputElement; unit: string }>();
  function slider(parent: string, key: keyof Recipe, label: string, min: number, max: number, unit: string) {
    const row = document.createElement('label'),
      name = document.createElement('span'),
      control = document.createElement('input'),
      output = document.createElement('output');
    name.textContent = label;
    row.className = 'slider';
    control.type = 'range';
    control.id = 'edit-' + key;
    control.min = String(min);
    control.max = String(max);
    control.step =
      key === 'drape'
        ? '.01'
        : key === 'lidOpening' || key === 'underEye'
          ? '.1'
          : unit === '%' || unit === '°'
            ? '1'
            : '.5';
    control.setAttribute('aria-label', label);
    control.oninput = () => {
      recipe[key] = control.valueAsNumber;
      apply();
    };
    control.ondblclick = () => {
      recipe[key] = blank[key];
      apply();
    };
    controls.set(key, { control, unit, output });
    row.append(name, control, output);
    get(parent).append(row);
  }
  const groups = {
    orbit: {
      title: 'Sockets, lids & brows',
      items: [
        'socketSpacing',
        'socketHeight',
        'socketDepth',
        'socketWidth',
        'eyeTilt',
        'eyeSize',
        'lidOpening',
        'browHeight',
        'browDepth',
      ],
      hint: 'Depth seats the eye farther back. Width changes the opening. Only Globe size scales the eyeball. Select Section to inspect lid fit.',
    },
    nose: {
      title: 'Nose',
      items: ['bridge', 'noseWidth', 'noseLength', 'noseTip', 'tipAngle'],
      hint: 'Positive bridge depth and tip projection move forward. A positive tip angle turns the nose up.',
    },
    mouth: {
      title: 'Mouth & lips',
      items: ['mouthWidth', 'mouthHeight', 'muzzle', 'upperLip', 'lowerLip'],
      hint: 'Height and projection carry the dental arch. Upper and lower fullness share the closed lip seam.',
    },
    bones: {
      title: 'Jaw & cheeks',
      items: keys(bones),
      hint: 'Width is per side. Positive chin length extends downward. Add cheek volume separately under Soft tissue.',
    },
    skull: {
      title: 'Cranium & ears',
      items: ['skullWidth', 'skullHeight', 'skullBack', 'forehead', 'earHeight', 'earSize', 'earFlare'],
      hint: 'Use Side to compare the vault and forehead. Ear flare rotates the outer ear about its attachment.',
    },
    pads: {
      title: 'Soft tissue · NeDO',
      items: keys(pads),
      hint: 'Volume per side. Compare against Structure left to isolate the tissue layer. Gravity applies to additions.',
    },
  } as const;
  type Group = keyof typeof groups;
  let group: Group = 'orbit';
  function selectGroup(key: Group) {
    group = key;
    pressed('regions', key);
    get('group-label').textContent = groups[key].title;
    get('hint').textContent = groups[key].hint;
    get('settling').hidden = key !== 'pads';
    for (const id of keys(groups)) get(id).hidden = id !== key;
    refresh();
  }
  for (const key of keys(groups)) {
    const box = document.createElement('div');
    box.id = key;
    get('sliders').append(box);
    if (key !== 'bones' && key !== 'pads')
      for (const id of groups[key].items) {
        const [label, max, unit] = anatomy[id as Control];
        slider(key, id, label, -max, max, unit);
      }
  }
  for (const b of get('regions').querySelectorAll('button'))
    b.onclick = () => {
      selectGroup(b.value as Group);
      if (focus !== 'face' && group !== 'orbit' && group !== 'pads') {
        focus = 'face';
        zoom = 1;
        layout(mode);
      }
    };
  for (const k of keys(bones)) slider('bones', k, bones[k], -6, 6, 'mm');
  for (const k of keys(pads)) slider('pads', k, pads[k], -Math.round(targets[k] / 2), targets[k], 'mL');
  slider('drape', 'drape', 'Drape', 0, 1, '%');
  let previousDrape = 0.75;
  function apply() {
    for (const [k, { control, unit, output }] of controls) {
      const value = recipe[k];
      control.value = String(value);
      output.value =
        k === 'drape'
          ? Math.round(value * 100) + '%'
          : (value > 0 ? '+' : '') + value + (unit === '%' || unit === '°' ? '' : ' ') + unit;
    }
    input('gravity').checked = recipe.drape > 0;
    const current = Object.keys(looks).find((name) => keys(recipe).every((k) => recipe[k] === looks[name][k]));
    pressed('looks', current ?? '');
    results.clear();
    references.clear();
    showOriginals = false;
    overlays();
  }
  input('gravity').onchange = () => {
    if (!input('gravity').checked) {
      previousDrape = recipe.drape;
      recipe.drape = 0;
    } else recipe.drape = previousDrape;
    apply();
  };
  for (const [name, r] of Object.entries(looks)) {
    const b = document.createElement('button');
    b.value = b.textContent = name;
    b.onclick = () => {
      Object.assign(recipe, r);
      apply();
    };
    get('looks').append(b);
  }
  button('clear').onclick = () => {
    Object.assign(recipe, blank);
    apply();
  };
  button('reset-group').onclick = () => {
    for (const k of groups[group].items) recipe[k] = 0;
    if (group === 'pads') recipe.drape = blank.drape;
    apply();
  };

  button('save').onclick = () =>
    download(
      JSON.stringify({ format: 'studio-face-study/2', first: first.value, second: second.value, recipe }, null, 2),
      first.value + '-' + second.value + '.face.json',
      'application/json',
    );
  button('load').onclick = () => input('file').click();
  input('file').onchange = async () => {
    const f = input('file').files?.[0];
    if (!f) return;
    try {
      const data = loadSettings(await f.text(), names);
      // A partial or incompatible recipe would overwrite the current
      // comparison with the wrong faces or silently clamped controls.
      if (!data) return notice('Choose a face study recipe with the installed presets.');
      for (const k of keys(blank)) recipe[k] = data.recipe[k];
      setNames(data.first, data.second);
      apply();
      notice('');
    } catch (e) {
      fail(e);
    } finally {
      input('file').value = '';
    }
  };
  button('export').onclick = async () => {
    const frame = state(first.value);
    try {
      const file = await exportFace(meshes, result(frame), frame.name, { ...recipe });
      download(file, frame.name + '.glb', 'model/gltf-binary');
      notice('');
    } catch (e) {
      fail(e);
    }
  };
  new ResizeObserver(refresh).observe(get('stage'));
  selectGroup(group);
  pressed('angle', String(angle));
  layout(mode);
  apply();
  notice('');
}

try {
  start();
} catch (e) {
  fail(e);
}
