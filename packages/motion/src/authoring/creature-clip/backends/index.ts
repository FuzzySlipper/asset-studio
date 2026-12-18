/**
 * Single backend registration point for Paracritter `CreatureClipGenerator` backends.
 *
 * Silo invariant: removing `backends/procedural-animals/` requires deleting ONLY the single
 * side-effect import line below — zero other files reference or depend on it.
 */
import './declarative-gait/index.js';
import './procedural-animals/index.js';

export function ensureBuiltinCreatureClipBackends(): void {
  // Built-in backends self-register on module import above.
}
