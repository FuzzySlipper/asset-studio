import fs from 'node:fs';
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { buildFpsStarterTemplate, isWeaponIkLayer, offsetWeaponKeys, type MotionSpec, type WeaponIkLayer } from '@asset-studio/motion';
import { createHuman, presetParams, type HumanModel } from '@asset-studio/parahuman';
import { initMpfbPacksFromDir } from '../../parahuman/src/node.js';
import { MotionAuthorPanel, type MotionAuthorHost } from '../src/motion-author-panel.js';
import { MotionSpecHistory } from '../src/motion-spec-history.js';

const spec = (name: string) => ({ schema: 'motion-spec/1', name, duration: 1, layers: [] }) as unknown as MotionSpec;

describe('MotionSpecHistory', () => {
  it('steps back and forward, and forgets redo after a new edit', () => {
    const h = new MotionSpecHistory(spec('a'));
    expect(h.canUndo).toBe(false);
    h.record(spec('a'));
    expect(h.canUndo).toBe(false);
    h.record(spec('b'));
    h.record(spec('c'));
    expect(h.undo()!.name).toBe('b');
    expect(h.undo()!.name).toBe('a');
    expect(h.undo()).toBeNull();
    expect(h.redo()!.name).toBe('b');
    h.record(spec('d'));
    expect(h.canRedo).toBe(false);
    expect(h.undo()!.name).toBe('b');
  });

  it('starts over with another clip', () => {
    const h = new MotionSpecHistory(spec('a'));
    h.record(spec('b'));
    h.reset(spec('z'));
    expect(h.canUndo).toBe(false);
  });
});

const PACKS = path.resolve(process.cwd(), 'packages/parahuman-data/packs');
const hasPacks = fs.existsSync(path.join(PACKS, 'mesh.aspack'));

// Each edit solves the whole clip again, which takes seconds on a busy machine.
describe.skipIf(!hasPacks)('editing the open clip', { timeout: 30_000 }, () => {
  let human: HumanModel;
  beforeAll(async () => {
    await initMpfbPacksFromDir(PACKS);
    human = createHuman({ params: presetParams('average'), surfaceMode: 'stick', quality: 'low' });
  }, 30_000);

  const open = () => {
    const panel = new MotionAuthorPanel({ getHuman: () => human, setStatus: () => {} } as unknown as MotionAuthorHost);
    panel.syncRig();
    panel.loadSpec(buildFpsStarterTemplate('fps_melee_slash', { inlineAnchor: true }));
    return panel;
  };
  const moved = (from: MotionSpec, right: number): MotionSpec => ({
    ...from,
    layers: from.layers.map((l) => (isWeaponIkLayer(l) ? offsetWeaponKeys(l, [1], { pos: [right, 0, 0] }) : l)),
  });
  const rightOf = (p: MotionAuthorPanel) => (p.peekSpec().layers.find(isWeaponIkLayer) as WeaponIkLayer).keys[1].pos![0];

  it('keeps the playhead, and makes a whole drag one undo step', () => {
    const panel = open();
    expect(panel.canUndo).toBe(false);
    const before = rightOf(panel);
    panel.seek(0.075);
    const start = panel.peekSpec();
    for (const by of [1, 2, 3]) panel.previewSpec(moved(start, by));
    expect(panel.canUndo).toBe(false);
    panel.replaceSpec(panel.peekSpec());
    expect(panel.getCurrentTime()).toBeCloseTo(0.075);
    expect(rightOf(panel)).toBe(before + 3);
    expect(panel.undo()).toBe(true);
    expect(rightOf(panel)).toBe(before);
    expect(panel.canUndo).toBe(false);
    expect(panel.redo()).toBe(true);
    expect(rightOf(panel)).toBe(before + 3);
  });

  it('moves the arm while an edit is still going on', () => {
    const panel = open();
    panel.seek(0.3);
    const arm = () => Object.entries(panel.getCurrentValues()).filter(([k]) => k.startsWith('R.')).map(([, v]) => v);
    const still = arm();
    const s = panel.peekSpec();
    panel.previewSpec({
      ...s,
      layers: s.layers.map((l) => (isWeaponIkLayer(l) ? offsetWeaponKeys(l, l.keys.map((_, i) => i), { pos: [-6, 4, 0] }) : l)),
    });
    expect(arm().some((v, i) => Math.abs(v - still[i]) > 0.5)).toBe(true);
    expect(panel.getWeaponSolve('R')).not.toBeNull();
    expect(panel.getWeaponSolve('L')).toBeNull();
  });

  it('repeats a clip that does not loop, at the preview speed, without changing the spec', () => {
    const panel = open();
    const before = JSON.stringify(panel.peekSpec());
    panel.playbackRate = 0.5;
    panel.seek(0.6);
    panel.setPlaying(true);
    panel.tick(0.2);
    expect(panel.isPlaying()).toBe(false);
    expect(panel.getCurrentTime()).toBeCloseTo(0.65);
    panel.repeat = true;
    panel.seek(0.6);
    panel.setPlaying(true);
    panel.tick(0.2);
    expect(panel.isPlaying()).toBe(true);
    expect(panel.getCurrentTime()).toBeCloseTo(0.05);
    expect(JSON.stringify(panel.peekSpec())).toBe(before);
  });
});
