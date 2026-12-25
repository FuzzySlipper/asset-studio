import * as T from 'three';
import type { HumanModel } from '@asset-studio/parahuman';
import {
  createCrunchPreview,
  crunchSettings,
  presets,
  regions,
  type CrunchSettings,
} from '@asset-studio/parahuman/relief';

/** Preview only while inspecting Crunch. The source stays available for export. */
export class CrunchPanel {
  private preview?: ReturnType<typeof createCrunchPreview>;
  private revision = 0;
  private enabled = false;
  private reset?: () => void;

  close() {
    this.invalidate();
    this.reset = undefined;
  }
  invalidate() {
    ++this.revision;
    this.preview?.dispose();
    this.preview = undefined;
    this.enabled = false;
    this.reset?.();
  }
  render(renderer: T.WebGLRenderer, camera: T.Camera, background: T.Scene['background']) {
    if (!this.preview || !this.enabled) return false;
    this.preview.scene.background = background;
    this.preview.render(renderer, camera);
    return true;
  }
  open(
    host: HTMLElement,
    human: HumanModel,
    initial: CrunchSettings | undefined,
    ready: () => Promise<void>,
    save: (v: CrunchSettings) => void,
  ) {
    let settings = initial ? structuredClone(initial) : crunchSettings();
    const actions = document.createElement('div');
    actions.style.cssText = 'display:flex;gap:6px;flex-wrap:wrap';
    function button(text: string) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'as-ed-btn';
      b.textContent = text;
      actions.append(b);
      return b;
    }
    const bake = button('Bake pose'),
      toggle = button('Show source'),
      download = button('Save field');
    const note = document.createElement('p');
    note.className = 'as-ed-meta';
    host.append(actions, note);
    this.reset = () => {
      note.textContent = 'Bake the current pose with a neutral expression. Orbit to check the silhouette.';
      toggle.disabled = download.disabled = true;
      toggle.textContent = 'Show source';
      bake.disabled = false;
    };
    this.reset();
    bake.onclick = async () => {
      this.invalidate();
      const id = this.revision;
      bake.disabled = true;
      note.textContent = 'Preparing textures and sampling surfaces…';
      try {
        await ready();
        if (id !== this.revision) return;
        this.preview = createCrunchPreview(human);
        this.preview.apply(settings);
        this.enabled = true;
        toggle.disabled = download.disabled = false;
        note.textContent = this.preview.field.rows.length.toLocaleString() + ' cells · Pose snapshot';
      } catch (err) {
        if (id === this.revision) note.textContent = String(err);
      } finally {
        bake.disabled = false;
      }
    };
    toggle.onclick = () => {
      this.enabled = !this.enabled;
      toggle.textContent = this.enabled ? 'Show source' : 'Show crunch';
    };
    download.onclick = () => {
      const link = document.createElement('a');
      link.download = 'parahuman-crunch.json';
      const blob = new Blob([JSON.stringify({ settings, field: this.preview?.field })], {
        type: 'application/json',
      });
      link.href = URL.createObjectURL(blob);
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 1000);
    };
    function select(name: string, choices: readonly string[]) {
      const label = document.createElement('label'),
        pick = document.createElement('select');
      label.style.cssText = 'display:grid;gap:4px;margin:10px 0';
      for (const choice of choices) pick.add(new Option(choice));
      label.append(name, pick);
      host.append(label);
      return pick;
    }
    const preset = select('Lighting', [...Object.keys(presets), 'Custom']);
    const region = select('Material', ['Face', 'Body skin', 'Cloth', 'Hair', 'Leather']);
    const controls = document.createElement('div');
    host.append(controls);
    const update = () => {
      this.preview?.apply(settings);
      save(structuredClone(settings));
    };
    function slider(label: string, v: number, min: number, max: number, set: (n: number) => void, step = 1) {
      const group = document.createElement('label'),
        input = document.createElement('input'),
        out = document.createElement('output');
      group.style.cssText = 'display:block;margin:10px 0';
      out.style.float = 'right';
      Object.assign(input, { type: 'range', min, max, step, value: v });
      input.style.width = '100%';
      out.value = String(v);
      input.oninput = () => {
        set(input.valueAsNumber);
        out.value = input.value;
        preset.value = 'Custom';
        update();
      };
      group.append(out, label, input);
      controls.append(group);
    }
    function render() {
      controls.replaceChildren();
      const m = settings[regions[region.selectedIndex]];
      slider('Facets (%)', m.facets, 0, 100, (n) => (m.facets = n));
      slider('Planes (%)', m.planes, 0, 100, (n) => (m.planes = n));
      slider('Bands (%)', m.banding, 0, 100, (n) => (m.banding = n));
      controls.append(document.createElement('hr'));
      slider('Envelope lift (cells)', settings.lift, 0, 1, (n) => (settings.lift = n), 0.01);
      slider('Skin steps', settings.skinSteps, 2, 12, (n) => (settings.skinSteps = n));
      slider('Outfit steps', settings.outfitSteps, 2, 12, (n) => (settings.outfitSteps = n));
      slider('Protect face paint (%)', settings.protection, 0, 100, (n) => (settings.protection = n));
      slider('Outfit tint (%)', settings.tint, 0, 100, (n) => (settings.tint = n));
    }
    preset.value =
      Object.keys(presets).find(
        (name) => JSON.stringify(crunchSettings(name)) === JSON.stringify(settings),
      ) ?? 'Custom';
    preset.onchange = () => {
      if (preset.value !== 'Custom') {
        settings = crunchSettings(preset.value);
        render();
        update();
      }
    };
    region.onchange = render;
    render();
  }
}
