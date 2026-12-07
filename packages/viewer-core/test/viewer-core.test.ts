import { describe, expect, it } from 'vitest';
import { CameraSyncGroup, GenerationGate, type CameraState, type ViewportHandle } from '../src/index.js';

function makeFakeViewport(initial: CameraState): ViewportHandle & { emit(s: CameraState): void; setCalls: number } {
  let state = { ...initial };
  const listeners = new Set<(s: CameraState) => void>();
  const vp = {
    setCalls: 0,
    fit() {},
    setCamera(next: Partial<CameraState>) {
      vp.setCalls++;
      state = { ...state, ...next };
      // Simulate real viewers that emit onCameraChange when updated
      for (const cb of listeners) cb(state);
    },
    getCamera() {
      return { ...state };
    },
    onCameraChange(cb: (s: CameraState) => void) {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    async captureFrame() {
      return null;
    },
    dispose() {
      listeners.clear();
    },
    emit(next: CameraState) {
      state = { ...next };
      for (const cb of listeners) cb(state);
    },
  };
  return vp;
}

describe('@asset-studio/viewer-core', () => {
  it('synchronizes camera states across peers without infinite recursion', () => {
    const base: CameraState = {
      azimuthDeg: 0,
      pitchDeg: 10,
      distance: 3,
      target: [0, 0.9, 0],
      projection: 'perspective',
    };
    const a = makeFakeViewport(base);
    const b = makeFakeViewport(base);
    const c = makeFakeViewport(base);

    const group = new CameraSyncGroup();
    group.add(a);
    group.add(b);
    group.add(c);

    a.emit({ ...base, azimuthDeg: 45, pitchDeg: 22 });
    expect(b.getCamera().azimuthDeg).toBe(45);
    expect(c.getCamera().pitchDeg).toBe(22);
    expect(a.setCalls).toBe(0);
    expect(b.setCalls).toBe(1);
    expect(c.setCalls).toBe(1);

    group.setEnabled(false);
    b.emit({ ...base, azimuthDeg: 120 });
    expect(a.getCamera().azimuthDeg).toBe(45);
    group.dispose();
  });

  it('tracks monotonic generation tokens to cancel stale async loads', () => {
    const gate = new GenerationGate();
    const t1 = gate.next();
    expect(gate.isCurrent(t1)).toBe(true);
    const t2 = gate.next();
    expect(gate.isCurrent(t1)).toBe(false);
    expect(gate.isCurrent(t2)).toBe(true);
    gate.invalidate();
    expect(gate.isCurrent(t2)).toBe(false);
  });
});
