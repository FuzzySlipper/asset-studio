/**
 * `@asset-studio/paracritter` — Species-pluggable creature framework.
 *
 * Browser-safe zero-server entry point (Node filesystem loaders live in `@asset-studio/paracritter/node`).
 * Standalone sibling package to `@asset-studio/parahuman`; imports `@asset-studio/motion` directly.
 */

export * from './params.js';
export * from './recipes.js';
export * from './kernel/index.js';
export * from './critter.js';
export * from './export.js';
export * from './pack/index.js';
export * from './utils/index.js';
export * from './warp/index.js';
export * from './life/index.js';
export * from './coat/index.js';
export * from './tack/index.js';
export * from './adoption/index.js';
