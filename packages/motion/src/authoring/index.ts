export * from './types.js';
export { expandProfile, lookupTable, mirrorAxisToken } from './profile.js';
export {
  createControlRig,
  createSpecRig,
  decomposeOrdered,
  twistAngle,
  type ClampReport,
  type ControlRig,
  type ControlRigOptions,
  type SpecRig,
  type ProfileDescription,
} from './control-rig.js';
export { PARAHUMAN_MPFB_123_V1 } from './profiles/parahuman-mpfb-123-v1.js';
export * from './spec.js';
export * from './seat-fit.js';
export * from './collision.js';
export * from './run.js';
export * from './weapon-track.js';
export * from './weapon-keys.js';
export * from './arms-bake.js';
export * from './arms-clip.js';
export * from './wrist-strain.js';
export * from './preview.js';
export * from './extract.js';
export * from './fps.js';
export * from './fps-framing.js';
export * from './fps-templates.js';
export * from './fps-rig.js';
export * from './mixamo-rig.js';
export * from './rig-registry.js';
export * from './creature-audit.js';
export * from './creature-clip/index.js';
export * from './foundry-schemas.js';
export * from './pack-schemas.js';
export * from './bank-schemas.js';
export * from './humanoid-audit.js';
export * from './additive-layer.js';
export * from './sequence.js';
export * from './hand-intent.js';
export * from './prop-handoff.js';
export {
  groundDistance,
  bearing,
  angleDelta,
  inFrame,
  segmentDistance as groundSegmentDistance,
  separateRoutes,
  marketNavigation,
  planRendezvous,
  type GroundPoint,
  type GroundPose,
  type WalkerStart,
  type RoundObstacle,
  type WalkArea,
  type Path,
  type Pair,
  type MeetingPlan,
  type MeetingNavigation,
  type MeetingRequest,
} from './rendezvous.js';
export * from './hand-intent-audit.js';
export * from './prop-audit.js';
export * from './audit-glb.js';
export * from './grip-reference.js';
export * from './grip-solver.js';
export * from './grip-contact.js';
export * from './hand-layer.js';
export * from './weapon-rig.js';
export * from './weapon-gizmo.js';
export { BUILTIN_PARAHUMAN_SPECS } from './builtin-specs.js';

import { PARAHUMAN_MPFB_123_V1 } from './profiles/parahuman-mpfb-123-v1.js';
import { expandProfile } from './profile.js';
import type { ControlProfile } from './types.js';

const BUILTIN = { [PARAHUMAN_MPFB_123_V1.id]: PARAHUMAN_MPFB_123_V1 };
const cache = new Map<string, ControlProfile>();

/** Load a bundled control profile by id (e.g. `parahuman-mpfb-123-v1`). */
export function loadControlProfile(id: string): ControlProfile {
  const hit = cache.get(id);
  if (hit) return hit;
  const def = BUILTIN[id];
  if (!def) throw new Error(`unknown control profile ${id} (available: ${Object.keys(BUILTIN).join(', ')})`);
  const profile = expandProfile(def);
  cache.set(id, profile);
  return profile;
}

export const CONTROL_PROFILE_IDS: readonly string[] = Object.keys(BUILTIN);
