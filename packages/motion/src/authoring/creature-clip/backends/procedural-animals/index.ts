/**
 * Silo boundary for the `procedural-animals` quadruped kinematics backend.
 * Self-registers its backend-agnostic `CreatureClipGenerator` when imported.
 */
import { registerCreatureClipGenerator } from '../../registry.js';
import { createProceduralAnimalsBackend } from './adapter.js';

export { createProceduralAnimalsBackend } from './adapter.js';

registerCreatureClipGenerator(createProceduralAnimalsBackend());
