/**
 * Silo boundary for the `procedural-animals` quadruped kinematics backend.
 * Exports ONLY the factory returning a backend-agnostic `CreatureClipGenerator`.
 */
export { createProceduralAnimalsBackend } from './adapter.js';
