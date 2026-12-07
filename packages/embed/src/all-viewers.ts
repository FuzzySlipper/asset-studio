import { defineVdtmViewerElement } from '@asset-studio/viewer-vdtm';
import { defineMeshViewerElement } from '@asset-studio/viewer-mesh';
import { defineSplatViewerElement } from '@asset-studio/viewer-splat';
import { defineAllMediaElements } from '@asset-studio/viewer-media';

defineVdtmViewerElement();
defineMeshViewerElement();
defineSplatViewerElement();
defineAllMediaElements();

export * from '@asset-studio/viewer-core';
export * from '@asset-studio/viewer-vdtm';
export * from '@asset-studio/viewer-mesh';
export * from '@asset-studio/viewer-splat';
export * from '@asset-studio/viewer-media';
export { extractComfyMetadata, inspectGlb, parseRvdtmContainer, resolveEngineVdtmBundle } from '@asset-studio/core';
