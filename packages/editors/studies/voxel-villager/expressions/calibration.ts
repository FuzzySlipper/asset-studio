import {
  changed,
  comparisons,
  presets,
  readSamples,
  regions,
  sample,
  samplesFor,
  type Sample,
} from './lighting';

const get = (id: string) => document.getElementById(id)!;
const dropdown = (id: string) => get(id) as HTMLSelectElement;
const labels = ['Face', 'Body skin', 'Cloth', 'Hair', 'Leather', 'Extras'];
const letters = ['A', 'B', 'C'];

// Each group has its own editable copies. Switching groups or characters
// keeps a comparison intact until its reset button is pressed.
export function calibration(refresh: () => void, redraw: () => void) {
  const group = dropdown('comparison'),
    apply = dropdown('apply-look');
  const panels = get('panels'),
    file = get('settings-file') as HTMLInputElement;
  const groups = new Map<string, Sample[]>();
  for (const key of Object.keys(comparisons)) {
    group.add(new Option(key, key));
    groups.set(key, samplesFor(key));
  }
  const current = () => groups.get(group.value)!;
  let tab = 0;
  const surface = get('region');
  const loadName = 'Loaded settings';
  const title = (index: number) => {
    const entry = current()[index];
    return letters[index] + ' · ' + entry.preset + (changed(entry) ? ' *' : '');
  };
  const subtitle = (index: number) => {
    const values = current()[index].settings;
    if (tab === regions.length)
      return values.skinSteps + ' skin steps · ' + values.outfitSteps + ' outfit steps';
    const { facets, planes, banding } = values[regions[tab]];
    return labels[tab] + ' · ' + facets + '% facets · ' + planes + '% planes · ' + banding + '% bands';
  };
  for (let i = 0; i < labels.length; i++) {
    const b = document.createElement('button');
    b.textContent = labels[i];
    b.onclick = () => {
      tab = i;
      refresh();
    };
    surface.append(b);
  }
  function panel(index: number) {
    const entry = current()[index],
      v = entry.settings;
    const box = document.createElement('div');
    box.className = 'controls';
    const row = document.createElement('div');
    const select = document.createElement('select');
    select.setAttribute('aria-label', 'Preset ' + letters[index]);
    for (const key of Object.keys(presets)) select.add(new Option(key, key));
    select.value = entry.preset;
    const reset = document.createElement('button');
    reset.textContent = 'Reset ' + letters[index];
    reset.disabled = !changed(entry);
    select.onchange = reset.onclick = () => {
      current()[index] = sample(select.value);
      refresh();
    };
    row.append(select, reset);
    box.append(row);
    function slider(label: string, value: number, change: (v: number) => void, steps = false) {
      const line = document.createElement('label');
      const range = document.createElement('input'),
        out = document.createElement('output');
      range.type = 'range';
      range.min = steps ? '2' : '0';
      range.max = steps ? '12' : '100';
      range.value = String(value);
      range.setAttribute('aria-label', [letters[index], labels[tab], label].join(' '));
      out.textContent = value + (steps ? '' : '%');
      line.append(label, range, out);
      box.append(line);
      range.oninput = () => {
        change(range.valueAsNumber);
        out.textContent = range.value + (steps ? '' : '%');
        reset.disabled = !changed(entry);
        redraw();
      };
    }
    const region = regions[tab];
    if (region) {
      const mix = v[region];
      slider('Facets', mix.facets, (n) => (mix.facets = n));
      slider('Planes', mix.planes, (n) => (mix.planes = n));
      slider('Bands', mix.banding, (n) => (mix.banding = n));
    } else {
      slider('Skin steps', v.skinSteps, (n) => (v.skinSteps = n), true);
      slider('Outfit steps', v.outfitSteps, (n) => (v.outfitSteps = n), true);
      slider('Protect paint', v.protection, (n) => (v.protection = n));
      slider('Outfit tint', v.tint, (n) => (v.tint = n));
    }
    return box;
  }
  group.onchange = () => refresh();
  apply.onchange = () => refresh();
  get('save-settings').onclick = () => {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(
      new Blob([JSON.stringify(current(), null, 2)], { type: 'application/json' }),
    );
    a.download = 'portrait-lighting.json';
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  };
  get('load-settings').onclick = () => file.click();
  file.onchange = async () => {
    const chosen = file.files?.[0];
    if (!chosen) return;
    let loaded: Sample[] | undefined;
    try {
      loaded = readSamples(await chosen.text());
    } catch {
      /* Keep the current settings. */
    }
    file.value = '';
    const status = get('load-status');
    status.textContent = loaded ? '' : 'Choose the JSON file from Save settings.';
    if (!loaded) return;
    if (!groups.has(loadName)) group.add(new Option(loadName, loadName));
    groups.set(loadName, loaded);
    group.value = loadName;
    refresh();
  };
  function layout(visible: boolean, indices: number[]) {
    for (const id of ['light-tools', 'panels', 'light-tip']) get(id).hidden = !visible;
    apply.hidden = visible;
    if (!visible) {
      const selected = apply.value;
      apply.replaceChildren(
        new Option('Original lighting', '-1'),
        ...current().map((_, i) => new Option(title(i), String(i))),
      );
      apply.value = selected;
      return [current()[Number(selected)]?.settings ?? presets.Original];
    }
    surface.querySelectorAll('button').forEach((b, i) => b.setAttribute('aria-pressed', String(tab === i)));
    panels.replaceChildren(...indices.map(panel));
    panels.style.setProperty('--cols', String(indices.length));
    get('light-tip').textContent =
      tab === regions.length
        ? 'Fewer steps give wider light bands. Protect paint softens the effect on facial marks. Outfit tint scales the extra cell highlights and shadows.'
        : 'Facets light the voxel sides. Planes group similar surface normals. Bands step the direct light. Choose Extras for step counts and paint protection.';
    return indices.map((i) => current()[i].settings);
  }
  return {
    title,
    subtitle,
    layout,
    select(index: number) {
      apply.value = String(index);
    },
  };
}
