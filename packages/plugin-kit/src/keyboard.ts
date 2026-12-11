export interface MasterDetailKeyOptions {
  /** Ordered list of selectable item IDs. */
  getItems: () => readonly string[];
  /** Currently selected item ID. */
  getActiveId: () => string;
  /** Called with the next/prev item ID on ArrowLeft/ArrowRight/ArrowUp/ArrowDown or j/k. */
  onSelect: (id: string) => void;
  /** Enable ArrowUp/ArrowDown in addition to ArrowLeft/ArrowRight/j/k (default true). */
  vertical?: boolean;
  /** Optional wrap-around behavior (default false). */
  wrap?: boolean;
  /** Event target (default window). */
  target?: EventTarget;
}

/**
 * Binds `ArrowLeft`/`ArrowRight`, `ArrowUp`/`ArrowDown` (when `vertical !== false`),
 * and `j`/`k` master-detail flicking while ignoring keystrokes inside text inputs,
 * textareas, selects, contentEditable regions, or modified chords.
 */
export function bindMasterDetailKeys(opts: MasterDetailKeyOptions): () => void {
  const target = opts.target ?? (typeof window !== 'undefined' ? window : null);
  if (!target) return () => {};
  const allowVertical = opts.vertical !== false;

  const onKeyDown = (ev: Event) => {
    const e = ev as KeyboardEvent;
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const el = e.target as HTMLElement | null;
    const tag = el?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el?.isContentEditable) return;

    let delta = 0;
    if (e.key === 'ArrowRight' || e.key === 'j' || (allowVertical && e.key === 'ArrowDown')) delta = 1;
    else if (e.key === 'ArrowLeft' || e.key === 'k' || (allowVertical && e.key === 'ArrowUp')) delta = -1;
    else return;

    const items = opts.getItems();
    if (items.length <= 1) return;
    const idx = items.indexOf(opts.getActiveId());
    if (idx < 0) return;

    let nextIdx = idx + delta;
    if (opts.wrap) {
      nextIdx = (nextIdx + items.length) % items.length;
    } else {
      nextIdx = Math.max(0, Math.min(items.length - 1, nextIdx));
    }
    if (nextIdx !== idx) {
      e.preventDefault();
      opts.onSelect(items[nextIdx]);
    }
  };

  target.addEventListener('keydown', onKeyDown);
  return () => target.removeEventListener('keydown', onKeyDown);
}
