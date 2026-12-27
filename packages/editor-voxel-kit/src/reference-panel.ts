/** Reference art beside what is drawn after it, and faintly over its slices. */
import type { PixelPicture } from './bake.js';
import { button, check, fill, h, options, rebuilt, segmented } from './dom.js';
import { cropped, drawnIn, frameOf, regionWithin, type Region } from './pixels.js';
import { DEFAULT_OPACITY, VIEW_NAMES, placeIn, type ReferenceFit, type ReferenceSpec, type ReferencesSpec, type ViewName } from './references.js';

export interface ReferenceEvents {
  /** Keeps them; a change that is only looked at, such as a slider that still moves, is not told. */
  onReferences: (spec: ReferencesSpec) => void;
  /** Something shows otherwise over the slices. */
  onLook: () => void;
  /** An image by its path from the folder of the file. */
  image: (path: string) => Promise<PixelPicture | null>;
  /** The `datalist` with the images there are to choose from. */
  images: string;
  refuse: (message: string) => void;
}

const LABELS: Record<ViewName, string> = { front: 'Front', side: 'Side', back: 'Back', top: 'Top' };
const SEEN: Record<ViewName, string> = { front: 'from the south', side: 'from the east; mirror one that is drawn from the west', back: 'from the north', top: 'from above, with the north at the top' };
const FITS: { id: ReferenceFit; label: string; title: string }[] = [
  { id: 'bounds', label: 'Stretch', title: 'Over the whole grid' },
  { id: 'aspect', label: 'Keep shape', title: 'As large as the grid allows, standing on its lower edge' },
];

function canvasOf(picture: PixelPicture): HTMLCanvasElement {
  const canvas = h('canvas', { width: picture.width, height: picture.height });
  canvas.getContext('2d')!.putImageData(new ImageData(Uint8ClampedArray.from(picture.data), picture.width, picture.height), 0, 0);
  return canvas;
}

export class ReferencePanel {
  /** The pictures, for beside the view in 3D. */
  readonly card = h('aside', { class: 'as-vk-reference-card', 'aria-label': 'Reference art', hidden: true });
  readonly element: HTMLDetailsElement;
  private readonly body = h('div', { class: 'as-vk-clip as-vk-references' });
  private readonly sheet = h('div', { class: 'as-vk-sheet' });
  private spec: ReferencesSpec = { views: {} };
  private key = '';
  private readonly shown = new Map<ViewName, HTMLCanvasElement>();
  private readonly wholes = new Map<ViewName, PixelPicture>();
  private readonly missing = new Set<ViewName>();
  private opacity = DEFAULT_OPACITY;
  private ghost = true;
  private back = false;
  private framed: ViewName | null = null;
  private turn = 0;

  constructor(
    private readonly events: ReferenceEvents,
    private readonly names: readonly ViewName[] = VIEW_NAMES,
    /** Tells of the height of a foot, for pieces. */
    private readonly foot = false,
  ) {
    this.element = h('details', { class: 'as-vk-panel' }, h('summary', {}, 'Reference art'), this.body, this.sheet);
  }

  /** The references of what is shown now; `key` tells one thing from another. */
  show(key: string, spec: ReferencesSpec): void {
    if (key !== this.key) {
      this.framed = null;
      this.back = false;
    }
    this.key = key;
    this.spec = spec;
    this.opacity = spec.opacity ?? DEFAULT_OPACITY;
    void this.load();
    rebuilt(this.body, () => this.build());
  }

  /** The whole image of a view, once it is in. */
  whole(view: ViewName): PixelPicture | null {
    return this.wholes.get(view) ?? null;
  }

  /** Draws a view over a box, mirrored for a slice that is seen from behind it. */
  over(ink: CanvasRenderingContext2D, wide: number, high: number, slice: 'front' | 'side' | 'top', mirrored = false): void {
    if (!this.ghost || !this.opacity) return;
    const { views } = this.spec;
    const back = slice === 'front' && Boolean(views.back) && (this.back || !views.front);
    const canvas = this.shown.get(back ? 'back' : slice);
    if (!canvas) return;
    const [left, top, width, height] = placeIn([wide, high], [canvas.width, canvas.height], this.spec.fit, slice !== 'top');
    ink.save();
    ink.globalAlpha = this.opacity;
    ink.imageSmoothingEnabled = width < canvas.width;
    if (mirrored !== back) {
      ink.translate(wide, 0);
      ink.scale(-1, 1);
    }
    ink.drawImage(canvas, left, top, width, height);
    ink.restore();
  }

  private async load(): Promise<void> {
    const mine = (this.turn += 1);
    const { views } = this.spec;
    const found = await Promise.all(this.names.map(async (name) => [name, views[name] ? await this.events.image(views[name].image) : null] as const));
    if (mine !== this.turn) return;
    this.shown.clear();
    this.wholes.clear();
    this.missing.clear();
    for (const [name, picture] of found) {
      const spec = views[name];
      if (!spec) continue;
      if (!picture) {
        this.missing.add(name);
        continue;
      }
      this.wholes.set(name, picture);
      const region = regionWithin(picture, spec.region);
      if (!region) {
        this.missing.add(name);
        continue;
      }
      const canvas = canvasOf(cropped(picture, region));
      if (spec.flip) {
        const turned = h('canvas', { width: canvas.width, height: canvas.height });
        const ink = turned.getContext('2d')!;
        ink.translate(canvas.width, 0);
        ink.scale(-1, 1);
        ink.drawImage(canvas, 0, 0);
        this.shown.set(name, turned);
      } else this.shown.set(name, canvas);
    }
    this.pin();
    this.frame();
    this.events.onLook();
  }

  private pin(): void {
    const { views } = this.spec;
    const given = this.names.filter((name) => views[name]);
    this.card.hidden = !given.length;
    fill(
      this.card,
      given.map((name) => {
        const canvas = this.shown.get(name);
        return h('figure', {}, canvas ?? h('p', { class: 'as-vk-quiet' }, `No image at ${views[name]!.image}, or its part lies outside of it.`), h('figcaption', {}, LABELS[name]));
      }),
    );
  }

  private put(change: Partial<ReferencesSpec>): void {
    this.events.onReferences({ ...this.spec, ...change });
  }

  private putView(name: ViewName, change: Partial<ReferenceSpec> | null): void {
    const { [name]: was, ...others } = this.spec.views;
    const now = change && { ...was, ...change };
    const views: ReferencesSpec['views'] = now?.image ? { ...others, [name]: Object.fromEntries(Object.entries(now).filter(([, value]) => value !== undefined && value !== false)) as unknown as ReferenceSpec } : others;
    // In the order of the views, however they were given.
    this.put({ views: Object.fromEntries(VIEW_NAMES.flatMap((one) => (views[one] ? [[one, views[one]]] : []))) });
  }

  private build(): void {
    const { spec } = this;
    const strong = h('input', {
      type: 'range', min: '0', max: '1', step: '0.05', value: String(this.opacity), title: 'How strongly it shows over the slices', 'aria-label': 'Opacity over the slices', 'data-key': 'reference/opacity',
      oninput: () => ((this.opacity = Number(strong.value)), this.events.onLook()),
      onchange: () => this.put({ opacity: Number(strong.value) }),
    });
    const fits = segmented('Fit', FITS, (fit) => this.put({ fit: fit === 'aspect' ? fit : undefined }));
    fits.set(spec.fit ?? 'bounds');
    const any = this.names.some((name) => spec.views[name]);
    const height = h('input', {
      type: 'number', class: 'as-vk-number', min: '0', step: '1', value: String(spec.height ?? 0), title: 'Cubes from the floor to its foot, where a texture of its own is to lie right', 'aria-label': 'Cubes from the floor to its foot', 'data-key': 'reference/height',
      onchange: () => this.put({ height: Math.max(0, Math.round(Number(height.value) || 0)) || undefined }),
    });
    fill(
      this.body,
      this.names.map((name) => this.view(name)),
      any &&
        h(
          'div',
          { class: 'as-vk-row' },
          check('Over the slices', 'Faintly over what is drawn', this.ghost, (on) => ((this.ghost = on), this.events.onLook())),
          strong,
          fits.element,
          spec.views.front && spec.views.back && check('Back', 'The back in place of the front, mirrored as it is seen through from the front', this.back, (on) => ((this.back = on), this.events.onLook())),
        ),
      any && this.foot && h('div', { class: 'as-vk-row' }, h('label', { class: 'as-vk-field' }, 'stands', height, 'cubes above the floor')),
    );
  }

  private view(name: ViewName): HTMLElement {
    const spec = this.spec.views[name];
    const path = h('input', {
      class: 'as-vk-input as-vk-path', value: spec?.image ?? '', placeholder: 'no image', title: `Seen ${SEEN[name]}. An image, from the folder of this file`, 'aria-label': `Image of the ${name}`, 'data-key': `reference/${name}/image`,
      onchange: () => this.putView(name, path.value.trim() ? { image: path.value.trim(), ...(path.value.trim() === spec?.image ? {} : { region: undefined }) } : null),
    });
    path.setAttribute('list', this.events.images);
    return h(
      'div',
      { class: 'as-vk-row' },
      h('span', { class: 'as-vk-field-name', title: `Seen ${SEEN[name]}` }, LABELS[name]),
      path,
      spec && check('Mirror', `Seen ${SEEN[name]}`, spec.flip ?? false, (flip) => this.putView(name, { flip })),
      spec && button('Frame', 'Choose the part of the image that shows it', () => ((this.framed = this.framed === name ? null : name), this.frame())),
      spec && h('button', { type: 'button', class: 'as-vk-x', title: `Take the ${name} away`, 'aria-label': `Take the ${name} away`, onclick: () => this.putView(name, null) }, '×'),
    );
  }

  /** The whole image, to choose a part of. */
  private frame(): void {
    const { framed } = this;
    const spec = framed ? this.spec.views[framed] : undefined;
    const whole = framed && this.wholes.get(framed);
    if (!framed || !spec || !whole) return fill(this.sheet);
    const put = (region: Region | undefined) => this.putView(framed, { region });
    const canvas = h('canvas', { class: 'as-vk-sheet-canvas', title: 'Drag a frame about the part that shows it', 'aria-label': `The image of the ${framed}` });
    const source = canvasOf(whole);
    const scale = Math.max(1, Math.min(4, Math.floor(480 / whole.width)));
    [canvas.width, canvas.height] = [whole.width * scale, whole.height * scale];
    const draw = (region: readonly number[]) => {
      const ink = canvas.getContext('2d')!;
      ink.clearRect(0, 0, canvas.width, canvas.height);
      ink.imageSmoothingEnabled = false;
      ink.drawImage(source, 0, 0, canvas.width, canvas.height);
      ink.strokeStyle = '#5eead4';
      ink.lineWidth = 2;
      const [left, top, wide, high] = region.map((edge) => edge * scale);
      ink.strokeRect(left + 1, top + 1, wide - 2, high - 2);
    };
    const now = regionWithin(whole, spec.region) ?? [0, 0, whole.width, whole.height];
    draw(now);
    let from: [number, number] | null = null;
    let dragged: Region | null = null;
    const at = (event: PointerEvent): [number, number] => {
      const box = canvas.getBoundingClientRect();
      const share = (one: number, start: number, edge: number, pixels: number) => Math.max(0, Math.min(pixels, ((one - start) / edge) * pixels));
      return [share(event.clientX, box.left, box.width, whole.width), share(event.clientY, box.top, box.height, whole.height)];
    };
    canvas.addEventListener('pointerdown', (event) => {
      canvas.setPointerCapture(event.pointerId);
      from = at(event);
    });
    canvas.addEventListener('pointermove', (event) => {
      if (!from) return;
      const to = at(event);
      const [left, top] = [Math.floor(Math.min(from[0], to[0])), Math.floor(Math.min(from[1], to[1]))];
      dragged = [left, top, Math.max(1, Math.ceil(Math.max(from[0], to[0])) - left), Math.max(1, Math.ceil(Math.max(from[1], to[1])) - top)];
      draw(dragged);
    });
    canvas.addEventListener('pointerup', () => {
      from = null;
      if (dragged && dragged[2] > 1 && dragged[3] > 1) put(dragged);
      else draw(now);
      dragged = null;
    });
    canvas.addEventListener('pointercancel', () => {
      from = dragged = null;
      draw(now);
    });
    const numbers = h('input', {
      class: 'as-vk-input as-vk-path', value: now.join(', '), title: 'Left, top, width and height in pixels', 'aria-label': 'Part of the image in pixels',
      onchange: () => {
        const given = numbers.value.split(/[\s,]+/).filter(Boolean).map(Number);
        const region = given.length === 4 && given.every(Number.isFinite) ? regionWithin(whole, given) : null;
        if (region) return put(region);
        this.events.refuse('A part is left, top, width and height in pixels, within the image.');
        numbers.value = now.join(', ');
      },
    });
    const count = h('select', { class: 'as-vk-select', title: 'How many frames stand beside each other', 'aria-label': 'Frames beside each other', onchange: () => list() });
    options(count, ['1', '2', '3', '4', '5', '6', '8'].map((value) => ({ value, label: value === '1' ? 'one frame' : `${value} frames` })), '1');
    const frames = h('span', { class: 'as-vk-segmented' });
    const list = () => {
      const all = Number(count.value);
      fill(frames, all > 1 && Array.from({ length: all }, (_, frame) => button(String(frame + 1), `Frame ${frame + 1} of ${all}`, () => put(frameOf(whole, frame + 1, all)))));
    };
    fill(
      this.sheet,
      canvas,
      h(
        'div',
        { class: 'as-vk-row' },
        numbers,
        count,
        frames,
        button('Trim', 'Up to what is drawn in it', () => {
          const drawn = drawnIn(cropped(whole, now));
          if (drawn) put([now[0] + drawn[0], now[1] + drawn[1], drawn[2], drawn[3]]);
        }),
        button('All of it', 'The whole image', () => put(undefined)),
      ),
    );
  }
}
