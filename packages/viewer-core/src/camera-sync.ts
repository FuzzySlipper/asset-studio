import type { CameraState, ViewportHandle } from './types.js';

/**
 * In-process bidirectional camera synchronization across two or more ViewportHandles
 * (e.g. `<as-vdtm-viewer>` + `<as-mesh-viewer>`, replacing legacy nested iframes).
 */
export class CameraSyncGroup {
  private readonly members = new Map<ViewportHandle, () => void>();
  private enabled = true;
  private syncing = false;

  add(handle: ViewportHandle): () => void {
    if (this.members.has(handle)) {
      return () => this.remove(handle);
    }
    const unsub = handle.onCameraChange((state) => {
      if (!this.enabled || this.syncing) return;
      this.broadcast(handle, state);
    });
    this.members.set(handle, unsub);
    return () => this.remove(handle);
  }

  remove(handle: ViewportHandle): void {
    const unsub = this.members.get(handle);
    if (unsub) {
      unsub();
      this.members.delete(handle);
    }
  }

  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  syncFrom(source: ViewportHandle): void {
    if (!this.enabled || this.syncing) return;
    this.broadcast(source, source.getCamera());
  }

  private broadcast(source: ViewportHandle, state: CameraState): void {
    this.syncing = true;
    try {
      for (const peer of this.members.keys()) {
        if (peer !== source) {
          peer.setCamera(state);
        }
      }
    } finally {
      this.syncing = false;
    }
  }

  get size(): number {
    return this.members.size;
  }

  dispose(): void {
    for (const unsub of this.members.values()) {
      unsub();
    }
    this.members.clear();
  }
}
