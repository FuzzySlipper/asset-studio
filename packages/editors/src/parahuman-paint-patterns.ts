import type { HumanModel } from '@asset-studio/parahuman';
import {
  paintedGarments, PRINTS, TRIMS, usualInks,
  type GarmentPaint, type PaintSettings, type Print, type Trim, type TrimEdge,
} from '@asset-studio/parahuman/paint';

const EDGES: readonly [TrimEdge, string][] = [
  ['all', 'All edges'], ['neck', 'Neckline'], ['front', 'Front opening'], ['cuff', 'Cuffs'], ['hem', 'Hem'],
  ['waist', 'Waist'], ['lapel', 'Lapels and collar'], ['pocket', 'Pocket flaps'],
];

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text = ''): HTMLElementTagNameMap[K] => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
};

function row(label: string, title: string, ...controls: HTMLElement[]): HTMLElement {
  const line = el('div', 'as-ed-row'), wrap = el('div', 'as-ed-range-wrap');
  line.title = title;
  wrap.append(...controls);
  line.append(el('span', 'as-ed-label', label), wrap);
  return line;
}

function choice(options: readonly (readonly [string, string])[], value: string, label: string, pick: (value: string) => void): HTMLSelectElement {
  const select = el('select', 'as-ed-select');
  select.setAttribute('aria-label', label);
  for (const [id, text] of options) select.append(new Option(text, id, false, id === value));
  select.onchange = () => pick(select.value);
  return select;
}

function millimetres(value: number, min: number, max: number, label: string, change: (value: number) => void): HTMLElement[] {
  const input = el('input'), out = el('span', 'as-ed-val', `${Math.round(value)} mm`);
  Object.assign(input, { type: 'range', min: String(min), max: String(max), step: '1' });
  input.value = String(value);
  input.setAttribute('aria-label', label);
  input.oninput = () => {
    out.textContent = `${input.value} mm`;
    change(input.valueAsNumber);
  };
  return [input, out];
}

function colour(value: string, label: string, change: (value: string) => void): HTMLInputElement {
  const input = el('input');
  input.type = 'color';
  input.value = value;
  input.title = label;
  input.setAttribute('aria-label', label);
  input.oninput = () => change(input.value);
  return input;
}

/**
 * Prints and trims for each thing the figure wears. A pattern is a stencil on the cloth: its edges
 * stay crisp while the brushwork inside it is as loose as the style.
 */
export function patternSection(human: HumanModel, settings: () => PaintSettings, open: Set<string>, change: (settings: PaintSettings, redraw: boolean) => void): HTMLElement {
  const section = el('details', 'as-ed-section'), body = el('div', 'as-ed-section-body');
  section.dataset.role = 'paint-patterns';
  section.open = open.has('patterns');
  section.ontoggle = () => (section.open ? open.add('patterns') : open.delete('patterns'));
  const title = el('summary', 'as-ed-section-title', 'Patterns and trims');
  title.title = 'Printed cloth and painted bands. Each keeps a crisp edge, with loose brushwork inside it.';
  section.append(title, body);

  const garments = paintedGarments(human);
  if (!garments.length) body.append(el('p', 'as-ed-meta', 'Dress the figure to add patterns.'));
  for (const { slot, label, color } of garments) {
    const read = (): GarmentPaint => settings().garments?.[slot] ?? {};
    const write = (next: GarmentPaint, redraw: boolean): void => {
      const now = settings(), rest = { ...now.garments };
      if (next.print || next.trims?.length) rest[slot] = next;
      else delete rest[slot];
      const { garments: _, ...plain } = now;
      change(Object.keys(rest).length ? { ...plain, garments: rest } : plain, redraw);
    };
    const { print, trims = [] } = read();
    const box = el('div');
    box.dataset.garment = slot;
    box.style.cssText = 'padding:6px 0;border-top:1px solid rgba(128,128,128,.25)';

    // Colours left alone follow the cloth and the pattern's usual inks.
    const setPrint = (patch: Partial<Print>, redraw = false): void => write({ ...read(), print: { ...read().print!, ...patch } }, redraw);
    const kind = choice([['', 'Plain cloth'], ...PRINTS.map((p) => [p.id, p.label] as const)], print?.motif ?? '', `${label} pattern`, (motif) => {
      const { print: _, ...rest } = read();
      write(motif ? { ...rest, print: { motif } } : rest, true);
    });
    kind.dataset.role = 'print';
    box.append(row(label, 'Pattern printed on or woven into the cloth', kind));
    if (print) {
      const def = PRINTS.find((p) => p.id === print.motif)!, [first, second] = usualInks(def, print, color);
      const inks = [colour(first, `${label} pattern colour`, (c) => setPrint({ color: c }))];
      if (def.inks.some((i) => i.from === 'second')) inks.push(colour(second, `${label} second colour`, (c) => setPrint({ second: c })));
      box.append(row('Colours', 'Colours of the pattern. The cloth keeps its own colour', ...inks));
      box.append(row('Repeat', 'Size of one repeat of the pattern', ...millimetres(print.size ?? def.mm, 8, 240, `${label} pattern size`, (size) => setPrint({ size }))));
    }

    trims.forEach((trim, i) => {
      const def = TRIMS.find((t) => t.id === trim.motif)!;
      const set = (patch: Partial<Trim>, redraw = false): void => write({ ...read(), trims: (read().trims ?? []).map((t, j) => (j === i ? { ...t, ...patch } : t)) }, redraw);
      const motif = choice(TRIMS.map((t) => [t.id, t.label] as const), trim.motif, `${label} trim ${i + 1}`, (id) => set({ motif: id, width: undefined }, true));
      const drop = el('button', 'as-ed-btn', '×');
      drop.type = 'button';
      drop.title = 'Remove this trim';
      drop.setAttribute('aria-label', `Remove ${label} trim ${i + 1}`);
      drop.onclick = () => write({ ...read(), trims: (read().trims ?? []).filter((_, j) => j !== i) }, true);
      box.append(row(`Trim ${i + 1}`, 'A painted band that follows the edges of the garment', motif, drop));

      const where = el('div');
      where.style.cssText = 'display:flex;flex-wrap:wrap;gap:4px;margin:2px 0 4px';
      for (const [edge, text] of EDGES) {
        if (edge === 'pocket' && !['coat', 'waistcoat'].includes(slot)) continue;
        if (edge === 'lapel' && !['coat', 'waistcoat', 'top'].includes(slot)) continue;
        if (edge === 'waist' && slot !== 'bottom') continue;
        const on = trim.edges.includes(edge), b = el('button', `as-ed-btn ${on ? 'active' : ''}`, text);
        b.type = 'button';
        b.setAttribute('aria-pressed', String(on));
        b.onclick = () => {
          const kept: TrimEdge[] = edge === 'all' ? ['all'] : on ? trim.edges.filter((e) => e !== edge) : [...trim.edges.filter((e) => e !== 'all'), edge];
          set({ edges: kept.length ? kept : ['all'] }, true);
        };
        where.append(b);
      }
      const [first, second] = usualInks(def, trim, color);
      const inks = [colour(first, `${label} trim ${i + 1} colour`, (c) => set({ color: c }))];
      if (def.inks.some((k) => k.from === 'second')) inks.push(colour(second, `${label} trim ${i + 1} second colour`, (c) => set({ second: c })));
      box.append(where, row('Colours', 'Colours of the trim', ...inks));
      box.append(row('Width', 'How wide the band is', ...millimetres(trim.width ?? def.mm, 4, 120, `${label} trim ${i + 1} width`, (width) => set({ width }))));
      box.append(row('Inset', 'How far in from the edge it starts', ...millimetres(trim.inset ?? 0, 0, 160, `${label} trim ${i + 1} inset`, (inset) => set({ inset }))));
    });
    if (trims.length < 8) {
      const add = el('button', 'as-ed-btn', 'Add trim');
      add.type = 'button';
      add.dataset.role = 'add-trim';
      add.onclick = () => write({ ...read(), trims: [...(read().trims ?? []), { motif: 'plain', edges: [slot === 'bottom' ? 'hem' : 'all'] }] }, true);
      box.append(add);
    }
    body.append(box);
  }
  return section;
}
