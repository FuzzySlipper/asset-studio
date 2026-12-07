import { GLTFExporter } from 'three/examples/jsm/exporters/GLTFExporter.js';
import type { AnimationClip, Object3D } from 'three';

export interface GLBExportOptions {
  animations?: AnimationClip[];
  /** Export only visible objects. Defaults to false so hidden helper meshes are omitted by name. */
  onlyVisible?: boolean;
  /** Embed materials and geometry as one binary GLB. */
  binary?: boolean;
}

/** Browser-side GLB export for the current rig, pose and garments. */
export function exportGLB(root: Object3D, options: GLBExportOptions = {}): Promise<ArrayBuffer> {
  return new Promise((resolve, reject) => {
    const exporter = new GLTFExporter();
    exporter.parse(
      root,
      (result) => {
        if (result instanceof ArrayBuffer) resolve(result);
        else reject(new Error('GLB export returned JSON; binary export was expected.'));
      },
      (error) => reject(error instanceof Error ? error : new Error(String(error))),
      { binary: true, onlyVisible: options.onlyVisible ?? false, animations: options.animations ?? [] },
    );
  });
}
