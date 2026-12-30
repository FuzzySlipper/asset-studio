/** Styles: a wall dressed with all a style has, floor and ceiling before it, and the list of its pieces. */
import { button, check, coalesced, fill, h, options } from './dom.js';
import type { LabContext, LabTab } from './lab.js';
import { defaultFloorSurface, defaultWallSurface, partsOf, resolveKitScale } from './model.js';
import { bayScene } from './scenes.js';
import { StageRow, type ViewState } from './view.js';

export class StyleTab implements LabTab {
  readonly list = h('div', { class: 'as-vk-tab' });
  readonly editor = h('div', { class: 'as-vk-tab' });
  readonly stages: HTMLElement;
  private readonly row: StageRow;
  private readonly preview = coalesced(() => this.showBay());
  private id: string | null = null;
  private seed = 0;
  private doorway = true;
  private ceiling = false;
  private wall: string | null = null;
  private floor: string | null = null;
  private refit = true;

  private readonly names = h('div', { class: 'as-vk-items' });
  private readonly title = h('h3', {});
  private readonly parts = h('div', { class: 'as-vk-parts' });
  private readonly walls = h('select', { class: 'as-vk-select', onchange: () => ((this.wall = this.walls.value), this.preview.ask()) });
  private readonly floors = h('select', { class: 'as-vk-select', onchange: () => ((this.floor = this.floors.value), this.preview.ask()) });
  private readonly length = h('select', { class: 'as-vk-select', onchange: () => ((this.refit = true), this.preview.ask()) });
  private readonly height = h('select', { class: 'as-vk-select', onchange: () => ((this.refit = true), this.preview.ask()) });

  constructor(private readonly lab: LabContext) {
    options(this.length, ['3', '4', '6', '8', '12'].map((cells) => ({ value: cells, label: `${cells} m` })), '6');
    options(this.height, ['2.5', '3', '4', '6'].map((cells) => ({ value: cells, label: `${cells} m` })), '3');
    this.list.append(this.names);
    this.editor.append(
      this.title,
      h(
        'div',
        { class: 'as-vk-row' },
        h('label', { class: 'as-vk-field' }, 'Walls', this.walls),
        h('label', { class: 'as-vk-field' }, 'Floor', this.floors),
        h('label', { class: 'as-vk-field' }, 'Long', this.length),
        h('label', { class: 'as-vk-field' }, 'High', this.height),
      ),
      h(
        'div',
        { class: 'as-vk-row' },
        check('Doorway', 'A way through the wall, with the frame and leaf of the style', this.doorway, (on) => ((this.doorway = on), this.preview.ask())),
        check('Ceiling', 'Lay the ceiling too', this.ceiling, (on) => ((this.ceiling = on), this.preview.ask())),
        button('Shuffle', 'Other panels and inserts by the same rules', () => ((this.seed += 1), this.preview.ask())),
      ),
      this.parts,
    );
    this.row = new StageRow([{ label: 'A dressed wall' }], lab.textures, lab.view);
    this.stages = h('div', { class: 'as-vk-tab' }, this.row.element);
  }

  show(id: string | null): string | null {
    const styles = this.lab.kit?.spec.styles ?? {};
    this.id = id !== null && styles[id] ? id : (Object.keys(styles)[0] ?? null);
    const { set } = this.lab;
    fill(
      this.names,
      Object.keys(styles).map((name) => h('button', { type: 'button', class: 'as-vk-item', 'aria-current': String(name === this.id), onclick: () => this.lab.open('styles', name) }, name)),
      !Object.keys(styles).length && h('p', { class: 'as-vk-quiet' }, 'This file has no styles.'),
    );
    this.editor.classList.toggle('blank', !this.id || !set);
    if (!this.id || !set) return this.id;
    const names = Object.keys(set.spec.surfaces);
    const fallback = defaultWallSurface(this.lab.document, this.lab.kit?.spec ?? null, set.spec, styles[this.id]);
    const floorFallback = defaultFloorSurface(this.lab.document, this.lab.kit?.spec ?? null, set.spec, this.id) ?? fallback;
    const kept = (name: string | null, fb: string) => (name && names.includes(name) ? name : fb);
    options(this.walls, names, kept(this.wall, fallback));
    options(this.floors, names, kept(this.floor, floorFallback));
    this.title.textContent = this.id;
    fill(
      this.parts,
      partsOf(styles[this.id]).map(({ part, pieces }) =>
        h(
          'section',
          {},
          h('h4', {}, part),
          pieces.map(({ piece, note }) => h('button', { type: 'button', class: 'as-vk-part', title: 'Open this piece', onclick: () => this.lab.open('pieces', piece) }, piece, h('small', {}, note))),
        ),
      ),
    );
    this.preview.ask();
    return this.id;
  }

  setView(view: ViewState): void {
    if (this.row.setView(view)) this.preview.ask();
  }

  setDistance(distance: number | 'fit'): void {
    this.row.setDistance(distance);
  }

  key(): boolean {
    return false;
  }

  dispose(): void {
    this.preview.stop();
    this.row.dispose();
  }

  private async showBay(): Promise<void> {
    const { kit, set, view } = this.lab;
    if (!kit || !set || !this.id || this.stages.hidden) return;
    const scale = resolveKitScale(this.lab.document, kit.spec, set.spec);
    const scene = bayScene(kit.spec, set.spec, this.id, {
      length: Math.max(2, Math.round(Number(this.length.value) / scale.cellMetres)),
      height: Number(this.height.value) / scale.cellMetres,
      doorway: this.doorway,
      ceiling: this.ceiling,
      wall: this.walls.value,
      floor: this.floors.value,
      seed: this.seed,
      worn: view.worn,
      cellMetres: scale.cellMetres,
      cubeMetres: scale.cubeMetres,
    });
    if (!scene) return;
    await this.row.show(0, scene, set.spec, this.refit);
    this.refit = false;
  }
}
