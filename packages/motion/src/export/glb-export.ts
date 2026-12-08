import { type AnimationClip, type Object3D, Scene, type SkinnedMesh } from 'three';
import { GLTFExporter } from 'three/examples/jsm/exporters/GLTFExporter.js';
import { BoneNamingStructure, ExportContents } from '../types.js';
import { ExportBoneNamingService } from './ExportBoneNamingService.js';
import { ExportHierarchyService } from './ExportHierarchyService.js';
import { ExportAnimationCleanupService } from './ExportAnimationCleanupService.js';
import { GlbSkinCleanupService } from './GlbSkinCleanupService.js';
import { AnimationUtility } from '../animations/AnimationUtility.js';

export interface ExportRiggedGlbOptions {
  boneNaming?: BoneNamingStructure;
  contents?: ExportContents;
  mirrorClips?: boolean;
  includeBothMirrored?: boolean;
  stripMissingTrackBones?: boolean;
}

function ensureFileReaderForNode(): void {
  if (typeof globalThis.FileReader !== 'undefined') return;
  class NodeBlobFileReader {
    result: ArrayBuffer | string | null = null;
    onloadend: (() => void) | null = null;
    onerror: ((err: unknown) => void) | null = null;
    readAsArrayBuffer(blob: Blob): void {
      blob
        .arrayBuffer()
        .then((buf) => {
          this.result = buf;
          this.onloadend?.();
        })
        .catch((err) => {
          this.onerror?.(err);
        });
    }
    readAsDataURL(blob: Blob): void {
      blob
        .arrayBuffer()
        .then((buf) => {
          const b64 = Buffer.from(buf).toString('base64');
          this.result = `data:${blob.type || 'application/octet-stream'};base64,${b64}`;
          this.onloadend?.();
        })
        .catch((err) => {
          this.onerror?.(err);
        });
    }
  }
  (globalThis as unknown as { FileReader: unknown }).FileReader = NodeBlobFileReader;
}

/**
 * Headlessly exports skinned meshes + animation clips to a binary GLB ArrayBuffer
 * using Mesh2Motion's hierarchy, bone-naming, skin-cleanup, and animation-cleanup services.
 */
export async function exportRiggedGlb(
  skinnedMeshes: SkinnedMesh[],
  clips: AnimationClip[],
  options: ExportRiggedGlbOptions = {},
): Promise<ArrayBuffer> {
  ensureFileReaderForNode();
  if (skinnedMeshes.length === 0) {
    throw new Error('exportRiggedGlb: at least one SkinnedMesh is required');
  }

  const boneNaming = options.boneNaming ?? BoneNamingStructure.Default;
  const contents = options.contents ?? ExportContents.Full;

  const preparedClips: AnimationClip[] = [];
  for (const clip of clips) {
    if (options.includeBothMirrored) {
      const base = clip.clone();
      base.name = base.name.replace(/\s+/g, '_');
      preparedClips.push(base);
      const mirrored = AnimationUtility.create_mirrored_clip(clip);
      mirrored.name = mirrored.name.replace(/\s+/g, '_');
      preparedClips.push(mirrored);
    } else if (options.mirrorClips) {
      const mirrored = AnimationUtility.create_mirrored_clip(clip);
      mirrored.name = mirrored.name.replace(/\s+/g, '_');
      preparedClips.push(mirrored);
    } else {
      const cloned = clip.clone();
      cloned.name = cloned.name.replace(/\s+/g, '_');
      preparedClips.push(cloned);
    }
  }

  const restoreBoneNames = ExportBoneNamingService.apply_download_settings(
    skinnedMeshes,
    preparedClips,
    boneNaming,
  );

  // Temporarily reparent export roots into an isolated export scene, then restore
  const exportScene = new Scene();
  exportScene.name = 'MotionExportScene';
  const objectsToExport = ExportHierarchyService.collect_objects_to_export(
    skinnedMeshes,
    contents === ExportContents.Skeleton,
  );
  const originalParents = new Map<Object3D, Object3D | null>();

  try {
    for (const obj of objectsToExport) {
      originalParents.set(obj, obj.parent);
      exportScene.add(obj);
    }

    if (options.stripMissingTrackBones !== false) {
      ExportAnimationCleanupService.clean_clips_for_export(preparedClips, objectsToExport);
    }

    const exporter = new GLTFExporter();
    const rawBuffer = await new Promise<ArrayBuffer>((resolve, reject) => {
      exporter.parse(
        exportScene,
        (result) => {
          if (result instanceof ArrayBuffer) {
            resolve(result);
          } else {
            const json = JSON.stringify(result);
            const bytes = new TextEncoder().encode(json);
            resolve(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
          }
        },
        (err) => {
          reject(err instanceof Error ? err : new Error(String(err)));
        },
        {
          binary: true,
          animations: preparedClips,
          onlyVisible: false,
        },
      );
    });

    return GlbSkinCleanupService.remove_skin_skeleton_properties(rawBuffer);
  } finally {
    for (const [obj, prevParent] of originalParents) {
      if (prevParent) {
        prevParent.add(obj);
      } else {
        exportScene.remove(obj);
      }
    }
    restoreBoneNames();
  }
}
