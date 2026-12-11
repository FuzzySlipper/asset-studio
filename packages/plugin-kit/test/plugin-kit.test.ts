import { describe, expect, it, beforeEach } from 'vitest';
import {
  ScopeReviews,
  attachApiBase,
  bindMasterDetailKeys,
  clearScopeReviewsCache,
  createSessionStore,
  link,
  projectReview,
  rebaseMountStrings,
  targetOfHref,
} from '../src/index.js';

describe('@asset-studio/plugin-kit', () => {
  beforeEach(() => {
    clearScopeReviewsCache();
  });

  it('rebases mount-prefixed strings recursively without double-rebasing', () => {
    const extBase = '/api/v1/p/rusty-wandering/ext/world';
    const prefixes = ['/media/golden/', '/media/content/'];
    const input = {
      img: '/media/golden/map.png',
      already: `${extBase}/media/golden/map.png`,
      nested: [{ path: '/media/content/tree.glb' }, '/other/untouched.png'],
    };
    const out = rebaseMountStrings(input, extBase, prefixes);
    expect(out.img).toBe(`${extBase}/media/golden/map.png`);
    expect(out.already).toBe(`${extBase}/media/golden/map.png`);
    expect((out.nested[0] as { path: string }).path).toBe(`${extBase}/media/content/tree.glb`);
    expect(out.nested[1]).toBe('/other/untouched.png');
  });

  it('attaches API base probing /api/mounts cleanly', async () => {
    const mockFetch = async () =>
      new Response(JSON.stringify({ mounts: ['/media/golden/', '/plugin/'] }), { status: 200 });
    const prefixes = await attachApiBase('/api/v1/p/demo/ext/world/', '/api/v1/p/demo/', {
      fetchImpl: mockFetch as typeof fetch,
    });
    expect(prefixes).toEqual(['/media/golden/', '/plugin/']);
  });

  it('preserves both p and wt query parameters in generated plugin links', () => {
    const href = link('towns', '/town-blocks/inn', '?p=rusty-wandering&wt=cms-wt-1&tab=plugin:world&view=/atlas');
    expect(href).toContain('p=rusty-wandering');
    expect(href).toContain('wt=cms-wt-1');
    expect(href).toContain('tab=plugin%3Atowns');
    expect(href).toContain('view=%2Ftown-blocks%2Finn');
    expect(targetOfHref(href)).toEqual({ pluginId: 'towns', view: '/town-blocks/inn' });
  });

  it('handles session storage functional updates and quota errors safely', () => {
    const backing = new Map<string, string>();
    const fakeStorage = {
      getItem: (k: string) => backing.get(k) ?? null,
      setItem: (k: string, v: string) => {
        if (v.length > 500) throw new Error('QuotaExceededError');
        backing.set(k, v);
      },
      removeItem: (k: string) => backing.delete(k),
      clear: () => backing.clear(),
      key: () => null,
      length: 0,
    } as unknown as Storage;

    const store = createSessionStore('wandering', fakeStorage);
    expect(store.get('zoom', 1)).toBe(1);
    expect(store.set('zoom', (n) => n + 2, 1)).toBe(3);
    expect(store.get('zoom', 1)).toBe(3);
    // Quota error must not throw
    expect(() => store.set('big', 'x'.repeat(600), '')).not.toThrow();
  });

  it('projects stale reviews and only sends contentHash on rating updates', () => {
    const stale = projectReview({ scope: 'golden', assetId: 'town-1', rating: 'good', contentHash: 'fp-old' }, 'fp-new');
    expect(stale.stale).toBe(true);
    expect(stale.rating).toBe('');
    expect(stale.previousRating).toBe('good');

    const sr = new ScopeReviews('golden', 'fp-new');
    // Saving note MUST omit contentHash so a stale rating stays stale!
    const notePayload = sr.buildSavePayload('town-1', { note: 'check bridge' });
    expect(notePayload).toEqual({ scope: 'golden', assetId: 'town-1', note: 'check bridge' });
    expect('contentHash' in notePayload).toBe(false);

    // Saving rating includes contentHash to refresh revision
    const ratingPayload = sr.buildSavePayload('town-1', { rating: 'good' });
    expect(ratingPayload).toEqual({ scope: 'golden', assetId: 'town-1', rating: 'good', contentHash: 'fp-new' });
  });

  it('navigates master-detail items with ArrowLeft/ArrowRight and j/k', () => {
    const listeners = new Map<string, Array<(e: Event) => void>>();
    const target = {
      addEventListener: (t: string, cb: (e: Event) => void) => listeners.set(t, [...(listeners.get(t) ?? []), cb]),
      removeEventListener: (t: string, cb: (e: Event) => void) =>
        listeners.set(t, (listeners.get(t) ?? []).filter((x) => x !== cb)),
      dispatchEvent: (e: Event) => {
        for (const cb of listeners.get(e.type) ?? []) cb(e);
        return true;
      },
    } as unknown as EventTarget;

    let active = 'a';
    const dispose = bindMasterDetailKeys({
      getItems: () => ['a', 'b', 'c'],
      getActiveId: () => active,
      onSelect: (id) => {
        active = id;
      },
      target,
    });
    const fire = (key: string) =>
      target.dispatchEvent({ type: 'keydown', key, preventDefault: () => {} } as unknown as Event);
    fire('j');
    expect(active).toBe('b');
    fire('ArrowDown');
    expect(active).toBe('c');
    fire('ArrowUp');
    expect(active).toBe('b');
    fire('ArrowRight');
    expect(active).toBe('c');
    fire('k');
    expect(active).toBe('b');
    dispose();
  });
});
