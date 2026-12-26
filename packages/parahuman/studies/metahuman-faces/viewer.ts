import { blank, bones, pads, evaluate, keys, looks, skin, targets, type Frame, type Recipe, type Pad } from './model';
import { decode, topology, type Catalog } from './pack';
import { studio, exportFace } from './render';
import { controls as anatomy, type Control } from './model';
import { marginHeight } from './eyes';
import { section } from './section';
import { choices, loadBodies, fetchMaps, unpack, type Maps } from './assets';
import {
  fitted,
  resolveTissue,
  startingTissue,
  bodyLabel,
  saveComparison,
  loadComparison,
  type Body,
  type Build,
} from './character';
import { exportCharacter } from './character-export';
import type { GameRig } from './game-rig';
import { packGame, type Profile } from './game-pack';
import { browserWebP } from './pack-browser';
import { animation, type Animator } from './motion';
import { performancePanel } from './performance';
import { playback } from './lip-sync';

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
  return unpack(get('face-' + name).textContent!);
}
async function start() {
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
  let animator: Animator | undefined;
  const rig = () => (animator ??= animation(meshes, data('motion')));
  const automatic = playback((rest, pose) => rig()(rest, pose));
  const motion = performancePanel(
    refresh,
    () => {
      reference.value = reference.value === 'rest' ? 'base' : 'rest';
      layout(mode);
    },
    rig,
  );
  const recipe = { ...blank };
  const auto = new Set<Pad>(keys(pads));
  const bodyPickers = ['bodyA', 'bodyB'].map((id) => get(id) as HTMLSelectElement);
  const { builds, initial } = await choices(catalog.registration);
  const loadBody = loadBodies(catalog.registration);
  const outfits: (Body | undefined)[] = [];
  let texturing = true,
    loading = false;
  const textures = new Map<string, Maps>(),
    pendingMaps = new Map<string, Promise<Maps>>();
  const fittedFaces = new Map<string, Frame>();
  let focus = 'portrait';
  let angle = 23,
    pitch = 0,
    zoom = 1,
    heat = false,
    showOriginals = false,
    mode = 'compare';
  get('source').textContent =
    names.length + ' faces · ' + Object.keys(catalog.registration.transforms).length + ' frames';
  get('all').textContent = 'All ' + names.length;
  for (const name of names) {
    first.add(new Option(name, name));
    second.add(new Option(name, name));
  }
  first.value = names.includes('Ada') ? 'Ada' : names[0];
  second.value = names.includes('Bruce') ? 'Bruce' : names[1];
  function addBuild(b: Build) {
    for (const picker of bodyPickers) {
      const option = new Option(bodyLabel(b), b.key);
      option.title = bodyLabel(b);
      picker.add(option);
    }
  }
  for (const picker of bodyPickers) picker.add(new Option('Head only', ''));
  builds.forEach(addBuild);
  function option(picker: HTMLSelectElement, key: string, fallback: number) {
    picker.value = builds.find((b) => b.key === key)?.key ?? builds[fallback]?.key ?? builds[0]?.key ?? '';
  }
  option(bodyPickers[0], initial?.key ?? 'f_med_nrw-power', 0);
  option(bodyPickers[1], 'm_med_ovw-heavy', 1);
  function stored(build: Build | null) {
    if (!build) return '';
    const found = builds.find(
      (b) => b.frame === build.frame && keys(b.recipe).every((k) => b.recipe[k] === build.recipe[k]),
    );
    if (found) return found.key;
    const snapshot = { ...build, key: 'saved-' + builds.length };
    builds.push(snapshot);
    addBuild(snapshot);
    return snapshot.key;
  }
  function effective(slot: number) {
    const build = outfits[slot]?.build;
    if (build) return resolveTissue(recipe, auto, build);
    const r = { ...recipe };
    for (const k of auto) r[k] = 0;
    return r;
  }
  async function selectBodies() {
    loading = true;
    notice('Fitting the selected bodies…');
    for (const el of [
      ...bodyPickers,
      button('swap'),
      button('save'),
      button('load'),
      button('export'),
      button('character'),
      button('game'),
      button('clips'),
    ])
      el.disabled = true;
    try {
      const next = await Promise.all(
        bodyPickers.map((picker, i) => {
          const b = builds.find((b) => b.key === picker.value);
          if (b) return outfits[i]?.build === b ? outfits[i] : loadBody(b);
        }),
      );
      outfits.splice(0, 2, ...next);
      fittedFaces.clear();
      notice('');
      if (!outfits[0] && focus === 'body') focus = 'portrait';
    } catch (e) {
      for (const [i, el] of bodyPickers.entries()) el.value = outfits[i]?.build.key ?? '';
      fail(e);
    } finally {
      loading = false;
      for (const el of [...bodyPickers, button('swap'), button('save'), button('load'), button('export')])
        el.disabled = false;
      button('character').disabled = button('game').disabled = button('clips').disabled = !outfits[0];
      apply();
      layout(mode);
    }
  }
  for (const picker of bodyPickers) picker.onchange = selectBodies;
  function skinMaps(name: string) {
    if (!pendingMaps.has(name)) {
      const promise = fetchMaps(name).then((m) => {
        textures.set(name, m);
        return m;
      });
      pendingMaps.set(name, promise);
    }
    return pendingMaps.get(name)!;
  }
  function state(name: string, slot: number) {
    const id = slot + name;
    const existing = fittedFaces.get(id);
    if (existing) return existing;
    let frame = frames.get(name);
    if (!frame) {
      frame = decode(catalog, meshes, name, data(name), data(name + '.light'));
      frames.set(name, frame);
    }
    const body = outfits[slot];
    const skin = body ? fitted(frame, body, catalog.registration, meshes[0]) : frame;
    fittedFaces.set(id, skin);
    return skin;
  }
  function result(frame: Frame, slot: number) {
    const id = slot + frame.name;
    let pos = results.get(id);
    if (!pos) {
      pos = evaluate(reg, frame, effective(slot)).points;
      results.set(id, pos);
    }
    return pos;
  }
  function left(frame: Frame, slot: number) {
    if (mode === 'all' || reference.value === 'base') return frame.base;
    if (reference.value === 'rest') return result(frame, slot);
    const id = slot + frame.name;
    let pos = references.get(id);
    if (!pos) {
      const r = effective(slot);
      if (reference.value === 'auto')
        Object.assign(
          r,
          outfits[slot] ? startingTissue(outfits[slot]!.build) : Object.fromEntries(keys(pads).map((k) => [k, 0])),
        );
      else if (reference.value === 'structure') {
        for (const k of keys(pads)) if (k !== 'masseter') r[k] = 0;
      } else r.drape = 0;
      pos = evaluate(reg, frame, r).points;
      references.set(id, pos);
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
    if (focus === 'mouth' || (motion.track !== 'sequence' && focus !== 'eyes' && focus !== 'section')) {
      const mid = a.seal.length / 2,
        cx = (x(a.corners[0]) + x(a.corners[1])) / 2;
      const gap = marginHeight(p, a.seal.slice(0, mid), cx) - marginHeight(p, a.seal.slice(mid), cx);
      return 'Width ' + distance(a.corners) + ' · Lip gap ' + Math.max(0, gap).toFixed(1) + ' mm';
    }
    if (focus === 'eyes' || focus === 'section' || group === 'orbit') {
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
    if (loading) return;
    const bounds = get('stage').getBoundingClientRect();
    if (!bounds.width || !bounds.height) return;
    display.begin();
    const pose = motion.tick();
    const frameAtTime = motion.frame;
    const posed = new Map<Float32Array, Float32Array>();
    const move = (p: Float32Array) => {
      if (!pose) return p;
      if (!posed.has(p)) posed.set(p, frameAtTime ? automatic(p, frameAtTime) : rig()(p, pose).points);
      return posed.get(p)!;
    };
    let start = performance.now();
    for (const cell of cells.querySelectorAll<HTMLElement>('.cell')) {
      const rect = cell.getBoundingClientRect();
      if (rect.bottom <= bounds.top || rect.top >= bounds.bottom) continue;
      const slot = Number(cell.dataset.slot);
      const frame = state(cell.dataset.name!, slot);
      const body = outfits[slot];
      if (texturing && !pendingMaps.has(frame.name)) void skinMaps(frame.name).then(() => refresh(), fail);
      const changed = cell.classList.contains('edit') && !(mode === 'all' && showOriginals);
      const base = left(frame, slot);
      const before = (mode !== 'all' && reference.value === 'rest') || (changed && !heat) ? base : move(base);
      const points = changed ? move(result(frame, slot)) : before;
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
          focus,
          heat && changed ? before : undefined,
          body,
          texturing ? textures.get(frame.name) : undefined,
        );
      const tag = cell.querySelector('.tag');
      if (tag) {
        const label = focus === 'body' && body ? bodyLabel(body.build) : readout(points);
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
        else if (motion.playing && !loading) refresh();
      } catch (e) {
        fail(e);
      }
    };
    pending = requestAnimationFrame(next);
  }
  function addCell(name: string, label: string, edit: boolean, slot = 0) {
    const cell = document.createElement(mode === 'all' ? 'button' : 'div');
    cell.className = edit ? 'cell edit' : 'cell';
    cell.dataset.name = name;
    cell.dataset.slot = String(slot);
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
    motion.gallery(mode === 'all');
    button('compare-rest').setAttribute('aria-pressed', String(reference.value === 'rest'));
    writeControls();
    if (mode === 'all' && focus === 'section') focus = 'eyes';
    const cut = focus === 'section';
    pressed('focus', focus);
    get('angle').hidden = get('change').hidden = cut;
    get('focus').querySelector<HTMLButtonElement>('[value=section]')!.hidden = mode === 'all';
    showOriginals = false;
    pressed('mode', mode);
    get('original').hidden = mode !== 'all';
    reference.hidden = mode === 'all';
    get('b').hidden = get('swap').hidden = get('same').hidden = mode !== 'compare';
    get('note').textContent =
      mode === 'compare'
        ? 'Manual edits are shared. Auto follows each build. Export saves A.'
        : mode === 'single'
          ? 'Changing the preset keeps the same edit.'
          : 'All faces use body A. Select one to inspect it.';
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
          reference.value === 'rest'
            ? 'Edited at rest'
            : reference.value === 'base'
              ? 'Original'
              : reference.value === 'auto'
                ? 'Auto'
                : reference.value === 'structure'
                  ? 'Structure'
                  : 'Gravity off';
        addCell(name, code + ' · ' + name + ' / ' + label, false, code === 'B' ? 1 : 0);
        addCell(name, code + ' · ' + name + ' / Edited', true, code === 'B' ? 1 : 0);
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
  button('same').onclick = () => setNames(first.value, first.value);
  for (const b of get('focus').querySelectorAll('button'))
    b.onclick = () => {
      focus = b.value;
      zoom = 1;
      if (focus === 'eyes' || focus === 'mouth') {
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
  button('swap').onclick = () => {
    [bodyPickers[0].value, bodyPickers[1].value] = [bodyPickers[1].value, bodyPickers[0].value];
    outfits.reverse();
    fittedFaces.clear();
    button('character').disabled = button('game').disabled = button('clips').disabled = !outfits[0];
    setNames(second.value, first.value);
    apply();
  };
  get('material')
    .querySelectorAll('button')
    .forEach(
      (b) =>
        (b.onclick = () => {
          texturing = b.value === 'skin';
          pressed('material', b.value);
          refresh();
        }),
    );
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
    angle = focus === 'eyes' || focus === 'mouth' ? 0 : 23;
    pitch = 0;
    zoom = 1;
    pressed('angle', String(angle));
    refresh();
  };
  scroll.onscroll = refresh;

  const controls = new Map<keyof Recipe, { control: HTMLInputElement; output: HTMLOutputElement; unit: string }>();
  const switches = new Map<Pad, HTMLButtonElement>();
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
      if (key in pads) auto.delete(key as Pad);
      recipe[key] = control.valueAsNumber;
      apply();
    };
    control.ondblclick = () => {
      if (key in pads) auto.add(key as Pad);
      recipe[key] = blank[key];
      apply();
    };
    controls.set(key, { control, unit, output });
    row.append(name, control, output);
    if (key in pads) {
      const wrap = document.createElement('div'),
        toggle = document.createElement('button'),
        k = key as Pad;
      wrap.className = 'pad';
      toggle.setAttribute('aria-label', 'Auto ' + label);
      toggle.onclick = () => {
        if (auto.has(k)) {
          recipe[k] = effective(0)[k];
          auto.delete(k);
        } else auto.add(k);
        apply();
      };
      switches.set(k, toggle);
      wrap.append(row, toggle);
      get(parent).append(wrap);
    } else get(parent).append(row);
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
      hint: 'Height and projection carry the dental arches. Try Jaw or Speech in Facial motion to check the fit.',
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
      hint: 'Volume per side. Masseter is firm jaw muscle. Gravity applies to added fat. Auto left shows physique defaults with your structure.',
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
    get('follow').hidden = key !== 'pads';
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
      if ((focus === 'eyes' || focus === 'section') && group !== 'orbit' && group !== 'pads') {
        focus = 'face';
        zoom = 1;
        layout(mode);
      }
    };
  for (const k of keys(bones)) slider('bones', k, bones[k], -6, 6, 'mm');
  for (const k of keys(pads)) slider('pads', k, pads[k], -Math.round(targets[k] / 2), targets[k], 'mL');
  slider('drape', 'drape', 'Drape', 0, 1, '%');
  let previousDrape = 0.75;
  function writeControls() {
    const a = effective(0),
      b = effective(1);
    get('auto-note').textContent =
      mode === 'compare'
        ? 'A / B in mL. Drag to set both. Auto follows each build.'
        : 'Drag to override. Auto follows the physique.';
    for (const [k, { control, unit, output }] of controls) {
      const value = a[k];
      control.value = String(value);
      if (k in pads) {
        const toggle = switches.get(k as Pad)!,
          linked = auto.has(k as Pad);
        toggle.textContent = linked ? 'Auto' : 'Manual';
        toggle.setAttribute('aria-pressed', String(linked));
        toggle.title = linked ? 'Hold the value from A' : 'Use the selected physique';
        output.value = mode === 'compare' && value !== b[k] ? value + ' / ' + b[k] : value + ' mL';
        continue;
      }
      output.value =
        k === 'drape'
          ? Math.round(value * 100) + '%'
          : (value > 0 ? '+' : '') + value + (unit === '%' || unit === '°' ? '' : ' ') + unit;
    }
    input('gravity').checked = recipe.drape > 0;
    const current = Object.keys(looks).find((name) => keys(recipe).every((k) => recipe[k] === looks[name][k]));
    pressed('looks', current ?? '');
  }
  function apply() {
    writeControls();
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
      for (const k of keys(pads)) {
        if (r[k]) auto.delete(k);
        else auto.add(k);
      }
      apply();
    };
    get('looks').append(b);
  }
  button('clear').onclick = () => {
    Object.assign(recipe, blank);
    for (const k of keys(pads)) auto.add(k);
    apply();
  };
  button('match').onclick = () => {
    for (const k of keys(pads)) auto.add(k);
    apply();
  };
  button('hold').onclick = () => {
    const a = effective(0);
    for (const k of keys(pads)) recipe[k] = a[k];
    auto.clear();
    apply();
  };
  button('zero').onclick = () => {
    auto.clear();
    for (const k of keys(pads)) recipe[k] = 0;
    apply();
  };
  button('reset-group').onclick = () => {
    for (const k of groups[group].items) recipe[k] = 0;
    if (group === 'pads') {
      recipe.drape = blank.drape;
      for (const k of keys(pads)) auto.add(k);
    }
    apply();
  };

  button('save').onclick = () =>
    download(
      saveComparison({
        first: first.value,
        second: second.value,
        recipe,
        automatic: [...auto],
        bodies: outfits.map((b) => b?.build ?? null),
        texturing,
      }),
      first.value + '-' + second.value + '.character.json',
      'application/json',
    );
  button('load').onclick = () => input('file').click();
  input('file').onchange = async () => {
    const f = input('file').files?.[0];
    if (!f) return;
    try {
      const data = loadComparison(await f.text(), names, catalog.registration);
      // A partial or incompatible recipe would overwrite the current
      // comparison with the wrong faces or silently clamped controls.
      if (!data) return notice('Choose a character or face recipe with the installed presets.');
      for (const [i, picker] of bodyPickers.entries()) picker.value = stored(data.bodies[i]);
      auto.clear();
      for (const k of data.automatic) auto.add(k);
      texturing = data.texturing;
      pressed('material', texturing ? 'skin' : 'clay');
      focus = data.bodies[0] ? 'portrait' : 'face';
      for (const k of keys(blank)) recipe[k] = data.recipe[k];
      setNames(data.first, data.second);
      await selectBodies();
    } catch (e) {
      fail(e);
    } finally {
      input('file').value = '';
    }
  };
  button('export').onclick = async () => {
    const frame = state(first.value, 0);
    try {
      const file = await exportFace(meshes, result(frame, 0), frame.name, effective(0));
      download(file, frame.name + '.glb', 'model/gltf-binary');
      notice('');
    } catch (e) {
      fail(e);
    }
  };
  button('character').onclick = () => saveBody(false);
  button('clips').onclick = () => saveBody(true);
  button('game').onclick = () => saveBody(false, (get('game-profile') as HTMLSelectElement).value as GameRig);
  async function saveBody(animated: boolean, profile?: GameRig) {
    const body = outfits[0];
    if (!body) return;
    const frame = state(first.value, 0),
      points = result(frame, 0),
      r = effective(0);
    const take = animated ? motion.recording?.take : undefined;
    const triangles = profile ? Number((get('game-budget') as HTMLSelectElement).value) || undefined : undefined;
    const compression = profile ? ((get('game-pack') as HTMLSelectElement).value as Profile | '') : '';
    try {
      notice('Baking character…');
      const maps = texturing ? await skinMaps(frame.name) : undefined;
      let file = await exportCharacter(
        meshes,
        points,
        frame.name,
        r,
        body,
        maps,
        animated || profile ? rig() : undefined,
        take,
        profile ? { profile, template: catalog.rigs, triangles } : undefined,
      );
      if (compression) file = await packGame(file, compression, browserWebP);
      const filename =
        frame.name +
        '-' +
        body.build.key +
        (profile ? '-' + profile : take ? '-synced' : animated ? '-animated' : '') +
        (triangles ? '-' + triangles / 1000 + 'k' : '') +
        (compression ? '-' + compression : '') +
        '.glb';
      download(file, filename, 'model/gltf-binary');
      if (profile)
        get('game-result').textContent = 'Saved ' + filename + ' · ' + (file.byteLength / 1e6).toFixed(2) + ' MB';
      notice('');
    } catch (e) {
      fail(e);
    }
  }
  new ResizeObserver(refresh).observe(get('stage'));
  selectGroup('pads');
  pressed('angle', String(angle));
  await selectBodies();
  const demo = new URLSearchParams(location.search).get('motion');
  if (demo && ['play', 'smile', 'blink', 'scowl', 'rest', 'speech', 'jaw', 'sync'].includes(demo)) {
    get('motion').click();
    reference.value = 'rest';
    focus = 'face';
    angle = 0;
    pressed('angle', '0');
    layout(mode);
    if (demo === 'sync') {
      get('tracks').querySelector<HTMLButtonElement>('[value=speech]')!.click();
      get('auto').click();
    }
    if (demo === 'speech' || demo === 'jaw')
      get('tracks')
        .querySelector<HTMLButtonElement>('[value=' + demo + ']')!
        .click();
    if (demo === 'play' || demo === 'jaw') get('play').click();
    else for (const b of get('poses').querySelectorAll('button')) if (b.value.toLowerCase() === demo) b.click();
  }
}

start().catch(fail);
