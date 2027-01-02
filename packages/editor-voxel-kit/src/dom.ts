/** Small helpers to build the lab's elements with. */
export type Child = Node | string | null | undefined | false;

/** An element with its properties, listeners (`onclick`, …) and children. What is no property becomes an attribute. */
export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  properties: Record<string, unknown> = {},
  ...children: (Child | Child[])[]
): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  for (const [name, value] of Object.entries(properties)) {
    if (value === undefined || value === null) continue;
    if (name === 'class') element.className = String(value);
    else if (name.startsWith('on')) element.addEventListener(name.slice(2), value as EventListener);
    else if (name in element && name !== 'list' && !name.includes('-')) (element as unknown as Record<string, unknown>)[name] = value;
    else element.setAttribute(name, String(value));
  }
  fill(element, ...children);
  return element;
}

export function fill(element: HTMLElement, ...children: (Child | Child[])[]): void {
  element.replaceChildren(...children.flat().filter((child): child is Node | string => Boolean(child)));
}

export function button(label: string, title: string, onclick: () => void, extra = ''): HTMLButtonElement {
  return h('button', { type: 'button', class: `as-vk-btn ${extra}`.trim(), title, onclick }, label);
}

/** Buttons of which one is pressed. */
export function segmented<T extends string>(
  label: string,
  choices: readonly { id: T; label: string; title?: string }[],
  onpick: (id: T) => void,
): { element: HTMLElement; set: (id: T) => void; allow: (allowed: (id: T) => boolean) => void } {
  const buttons = choices.map((choice) =>
    h('button', { type: 'button', class: 'as-vk-btn', title: choice.title ?? choice.label, onclick: () => pick(choice.id) }, choice.label),
  );
  const set = (id: T) => buttons.forEach((one, at) => one.setAttribute('aria-pressed', String(choices[at].id === id)));
  const pick = (id: T) => {
    set(id);
    onpick(id);
  };
  const allow = (allowed: (id: T) => boolean) => buttons.forEach((one, at) => (one.disabled = !allowed(choices[at].id)));
  return { element: h('div', { class: 'as-vk-segmented', role: 'group', 'aria-label': label }, buttons), set, allow };
}

export function check(label: string, title: string, checked: boolean, onpick: (on: boolean) => void): HTMLLabelElement {
  const box = h('input', { type: 'checkbox', checked, onchange: () => onpick(box.checked) });
  return h('label', { class: 'as-vk-check', title }, box, label);
}

export function options(select: HTMLSelectElement, names: readonly (string | { value: string; label: string; disabled?: boolean })[], value: string): void {
  fill(
    select,
    names.map((name) => (typeof name === 'string' ? h('option', { value: name }, name) : h('option', { value: name.value, disabled: name.disabled ?? false }, name.label))),
  );
  select.value = value;
}

/** Populates a `<select>` with top-level options and `<optgroup>` sections. */
export function groupedOptions(
  select: HTMLSelectElement,
  items: readonly ({ value: string; label: string; disabled?: boolean } | { label: string; options: readonly { value: string; label: string; disabled?: boolean }[] })[],
  value: string,
): void {
  fill(
    select,
    items.map((item) =>
      'options' in item
        ? h(
            'optgroup',
            { label: item.label },
            item.options.map((opt) => h('option', { value: opt.value, disabled: opt.disabled ?? false }, opt.label)),
          )
        : h('option', { value: item.value, disabled: item.disabled ?? false }, item.label),
    ),
  );
  select.value = value;
}

/** Sets a field's text, unless it is that already: setting it would move the caret to its end. */
export function keepText(field: HTMLTextAreaElement, text: string): void {
  if (field.value !== text) field.value = text;
}

/** Builds part of the page anew, with the focus back on the element of the same `data-key` as had it. */
export function rebuilt(root: HTMLElement, build: () => void): void {
  const active = root.ownerDocument.activeElement as HTMLElement | null;
  const key = active && root.contains(active) ? active.dataset.key : undefined;
  build();
  if (key) root.querySelector<HTMLElement>(`[data-key="${CSS.escape(key)}"]`)?.focus();
}

/** Runs `work` once in the next frame however often it is asked for, and never twice at a time. */
export function coalesced(work: () => Promise<void> | void): { ask: () => void; stop: () => void } {
  let [asked, busy, stopped] = [false, false, false];
  const run = async () => {
    if (stopped) return;
    asked = false;
    busy = true;
    try {
      await work();
    } catch (error) {
      console.error('[voxel-kit]', error);
    } finally {
      busy = false;
      if (asked) requestAnimationFrame(() => void run());
    }
  };
  return {
    ask: () => {
      if (asked) return;
      asked = true;
      if (!busy) requestAnimationFrame(() => void run());
    },
    stop: () => {
      stopped = true;
    },
  };
}

/** Hands a file to whoever is at the page. */
export function download(name: string, content: BlobPart, type: string): void {
  const url = URL.createObjectURL(new Blob([content], { type }));
  h('a', { href: url, download: name }).click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}
