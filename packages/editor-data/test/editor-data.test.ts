import { describe, expect, it, beforeEach } from 'vitest';
import {
  buildFieldDescriptors,
  detectJsoncString,
  extractDocHeader,
  formatFieldLabel,
  getCollectionEditor,
  getPropertyDrawer,
  inferUnitFromName,
  registerCollectionEditor,
  registerPropertyDrawer,
  resetDataEditorRegistry,
  setValueAtPath,
  tokenizeWithLinkifiers,
} from '../src/index.js';

describe('@asset-studio/editor-data', () => {
  beforeEach(() => {
    resetDataEditorRegistry();
  });

  it('infers units and readable labels from conventional field suffixes', () => {
    expect(inferUnitFromName('speedMetres')).toBe('m');
    expect(inferUnitFromName('cooldownSeconds')).toBe('s');
    expect(inferUnitFromName('activeHours')).toBe('h');
    expect(inferUnitFromName('fovDegrees')).toBe('°');
    expect(inferUnitFromName('chancePercent')).toBe('%');
    expect(inferUnitFromName('id')).toBeUndefined();
    expect(formatFieldLabel('speedMetres')).toBe('Speed Metres');
    expect(formatFieldLabel('spawn_rate_pct')).toBe('Spawn rate pct');
  });

  it('builds field descriptors merging inferred types, UI hints, and fieldOrigins', () => {
    const rec = {
      id: 'civilian',
      hp: 12,
      speedMetres: 4.2,
      tint: '#c8a040',
      tags: ['town', 'peaceful'],
      bio: 'Line one\nLine two',
      active: true,
    };
    const fields = buildFieldDescriptors(
      rec,
      [
        { path: 'id', readOnly: true },
        { path: 'creatureAsset', widget: 'assetRef', category: 'creatures' },
      ],
      { hp: 'humanoid', speedMetres: 'local' },
    );
    const byKey = Object.fromEntries(fields.map((f) => [f.key, f]));
    expect(byKey.id.readOnly).toBe(true);
    expect(byKey.hp.origin).toBe('humanoid');
    expect(byKey.speedMetres.unit).toBe('m');
    expect(byKey.tint.widget).toBe('color');
    expect(byKey.tags.widget).toBe('tags');
    expect(byKey.bio.widget).toBe('multiline');
    expect(byKey.active.widget).toBe('boolean');
    expect(byKey.creatureAsset.widget).toBe('assetRef');
  });

  it('registers and resolves Unity-style PropertyDrawers and CollectionEditors', () => {
    const drawer = () => {};
    registerPropertyDrawer('dagger:classicSprite', drawer);
    expect(getPropertyDrawer('dagger:classicSprite')).toBe(drawer);

    const headerStrip = () => {};
    const headerActions = () => {};
    registerCollectionEditor('people', { renderHeaderStrip: headerStrip });
    registerCollectionEditor('people', { renderHeaderActions: headerActions });
    expect(getCollectionEditor('people')?.renderHeaderStrip).toBe(headerStrip);
    expect(getCollectionEditor('people')?.renderHeaderActions).toBe(headerActions);
  });

  it('tokenizes Den tasks and wiki decisions safely without raw HTML injection', () => {
    const tokens = tokenizeWithLinkifiers('See #10567 and DEC-04 (and CNT-012) for <notes>', [
      { name: 'Den', pattern: '#(\\d+)', url: 'den://task/$1' },
      { name: 'Decisions', pattern: '(DEC-\\d+)', url: 'https://wiki.local/decisions#$1' },
      { name: 'Bad', pattern: '(CNT-\\d+)', url: 'javascript:alert(1)' },
    ]);
    const links = tokens.filter((t) => t.kind === 'link');
    expect(links).toHaveLength(2);
    expect(links[0]).toMatchObject({ text: '#10567', href: 'den://task/10567' });
    expect(links[1]).toMatchObject({ text: 'DEC-04', href: 'https://wiki.local/decisions#DEC-04' });
    // Unsafe javascript: scheme stays plain text
    expect(tokens.some((t) => t.kind === 'text' && t.text.includes('CNT-012'))).toBe(true);
  });

  it('detects JSONC comments accurately and extracts doc headers', () => {
    expect(detectJsoncString('// header\n{"a": 1}')).toBe(true);
    expect(detectJsoncString('{"url": "https://foo.bar//baz"}')).toBe(false);
    expect(extractDocHeader({ $comment: 'Hello', about: 'World', count: 3 })).toEqual({
      $comment: 'Hello',
      about: 'World',
    });
  });

  it('updates nested paths immutably via setValueAtPath', () => {
    const orig = { a: { b: 1, c: 2 }, top: 'x' };
    const next = setValueAtPath(orig, 'a.b', 42);
    expect(next).toEqual({ a: { b: 42, c: 2 }, top: 'x' });
    expect(orig.a.b).toBe(1);
  });
});
