/** Fields that several panels have. */
import { h } from './dom.js';

export const SIDES = ['East', 'South', 'Up'];

/** Fields for a list of three numbers. */
export function triple(key: string, titles: readonly string[], value: readonly number[], step: number, put: (value: number[]) => void): HTMLElement[] {
  return value.map((part, axis) => {
    const field = h('input', {
      type: 'number',
      class: 'as-vk-number',
      step: String(step),
      value: String(part),
      title: titles[axis],
      'aria-label': titles[axis],
      'data-key': `${key}/${axis}`,
      onchange: () => {
        const given = Number(field.value);
        if (field.value.trim() && Number.isFinite(given)) put(value.map((one, at) => (at === axis ? given : one)));
        else field.value = String(part);
      },
    });
    return field;
  });
}
