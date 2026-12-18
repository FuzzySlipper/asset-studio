/**
 * Single backend registration point for Paracritter `CreatureClipGenerator` backends.
 *
 * Silo invariant: removing `backends/procedural-animals/` requires deleting ONLY its single
 * import and registration line below — zero other files reference it.
 */
import { registerCreatureClipGenerator } from '../registry.js';
import { createDeclarativeGaitBackend } from './declarative-gait/index.js';
import { createProceduralAnimalsBackend } from './procedural-animals/index.js';

let registered = false;

export function ensureBuiltinCreatureClipBackends(): void {
  if (registered) return;
  registered = true;
  registerCreatureClipGenerator(createDeclarativeGaitBackend());
  registerCreatureClipGenerator(createProceduralAnimalsBackend());
}

// Auto-register built-in backends on module load
ensureBuiltinCreatureClipBackends();
