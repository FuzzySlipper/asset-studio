/** The drawing tools above a painter, the same for reliefs and pieces. */
import { button, h, options, segmented } from './dom.js';
import type { GridPainter, PaintTool } from './painter.js';
import type { Symmetry } from './picture.js';

const TOOLS: { id: PaintTool; label: string; key: string }[] = [
  { id: 'brush', label: 'Brush', key: 'b' },
  { id: 'line', label: 'Line', key: 'l' },
  { id: 'box', label: 'Box', key: 'o' },
  { id: 'filled', label: 'Filled box', key: 'f' },
];

const SYMMETRIES: { id: Symmetry; label: string; title: string }[] = [
  { id: 'none', label: 'Off', title: 'Draw only where the pointer is' },
  { id: 'horizontal', label: '↔', title: 'Mirror from left to right' },
  { id: 'vertical', label: '↕', title: 'Mirror from top to bottom' },
  { id: 'both', label: '4-way', title: 'Mirror both ways' },
];

/** `mirror` false leaves the symmetry to whoever has the painter. */
export function paintTools(painter: GridPainter, mirror = true): { element: HTMLElement; key: (event: KeyboardEvent) => boolean } {
  const tools = segmented(
    'Tool',
    TOOLS.map((tool) => ({ ...tool, title: `${tool.label} (${tool.key.toUpperCase()})` })),
    (id) => {
      painter.picking = false;
      painter.tool = id;
      painter.draw();
    },
  );
  tools.set(painter.tool);
  const symmetry = segmented('Symmetry', SYMMETRIES, (id) => {
    painter.symmetry = id;
    painter.draw();
  });
  symmetry.set(painter.symmetry);
  const size = h('select', { class: 'as-vk-select', title: 'Brush size', onchange: () => (painter.size = Number(size.value)) });
  options(size, ['1', '2', '3', '4', '6'], '1');
  const pick = button('Pick', 'Click a cell to draw with what it has (I, or Alt and a click)', () => (painter.picking = !painter.picking));
  const told = (on: boolean) => pick.setAttribute('aria-pressed', String(on));
  told(painter.picking);
  painter.watchers.push(told);
  return {
    element: h(
      'div',
      { class: 'as-vk-row' },
      tools.element,
      pick,
      h('label', { class: 'as-vk-field' }, 'Size', size),
      mirror && h('span', { class: 'as-vk-field' }, 'Mirror', symmetry.element),
    ),
    key: (event) => {
      if (event.key === 'Escape') {
        if (!painter.picking) return painter.cancel();
        painter.picking = false;
        return true;
      }
      if (event.key.toLowerCase() === 'i') {
        painter.picking = !painter.picking;
        return true;
      }
      const tool = TOOLS.find((one) => one.key === event.key.toLowerCase());
      if (!tool) return false;
      painter.picking = false;
      painter.tool = tool.id;
      tools.set(tool.id);
      painter.draw();
      return true;
    },
  };
}
