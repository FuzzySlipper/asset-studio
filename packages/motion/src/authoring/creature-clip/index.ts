/**
 * Paracritter B2 clip authoring barrel (`creature-clip-spec/1`).
 */
import './backends/index.js';

export * from './types.js';
export * from './support.js';
export * from './registry.js';
export { ensureBuiltinCreatureClipBackends } from './backends/index.js';
