import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import {
  GenerationGuard,
  UndoStack,
  constrainPlacementTransform,
  snapScalar,
} from '../src/index.js';

describe('@asset-studio/viewer-block', () => {
  it('snaps coordinates, clamps bounds, strips pitch/roll drift, and compensates yOffset', () => {
    expect(snapScalar(1.38, 0.25)).toBe(1.5);
    expect(snapScalar(22, 15)).toBe(15);

    const eulerWithDrift = new THREE.Euler(0.4, (92 * Math.PI) / 180, -0.3, 'XYZ');
    const out = constrainPlacementTransform(
      [35.2, 2.45, -2.1],
      eulerWithDrift,
      {
        gridSnapM: 0.5,
        yawSnapDeg: 15,
        planeOnlyXZ: true,
        bounds: { min: [0, 0, 0], max: [32, 10, 32] },
      },
      { yOffset: 0.95, baseY: 0 },
    );
    expect(out.position).toEqual([32, 0, 0]);
    expect(out.yawDeg).toBe(90);

    // Non-plane-locked Y compensates yOffset cleanly (Dagger people sprites)
    const lifted = constrainPlacementTransform([4.1, 1.95, 6.2], { x: 0, y: 0, z: 0 }, { gridSnapM: 0.25 }, { yOffset: 0.95 });
    expect(lifted.position).toEqual([4, 1, 6.25]);
  });

  it('tracks undo/redo history and dirty state in UndoStack', () => {
    const stack = new UndoStack({ x: 1, y: 2 });
    expect(stack.dirty).toBe(false);
    expect(stack.canUndo).toBe(false);

    stack.push({ x: 4, y: 2 });
    expect(stack.dirty).toBe(true);
    expect(stack.canUndo).toBe(true);
    expect(stack.current).toEqual({ x: 4, y: 2 });

    expect(stack.undo()).toEqual({ x: 1, y: 2 });
    expect(stack.dirty).toBe(false);
    expect(stack.canRedo).toBe(true);

    expect(stack.redo()).toEqual({ x: 4, y: 2 });
    stack.markSaved();
    expect(stack.dirty).toBe(false);
  });

  it('invalidates older async tokens with GenerationGuard', () => {
    const g = new GenerationGuard();
    const t1 = g.next();
    expect(g.isCurrent(t1)).toBe(true);
    const t2 = g.next();
    expect(g.isCurrent(t1)).toBe(false);
    expect(g.isCurrent(t2)).toBe(true);
  });
});
