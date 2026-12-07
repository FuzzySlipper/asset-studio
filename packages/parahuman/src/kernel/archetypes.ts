/**
 * Shared-topology retro-heroic & diverse RPG archetypes on the 13,380-vert MPFB2 skin mesh.
 *
 * Calibrated visually and quantitatively against the reference bodies in `examples/bodies/`:
 *   - `heroic-warrior`  <- `m_warrior character 3d model.glb` (hyper-muscular barbarian)
 *   - `stout-innkeeper` <- `m_innkeeper_scaffold.glb` (barrel-chested heavy belly)
 *   - `soldier`         <- `m_soldier.glb` / `m_town_scaffold.glb` (sturdy athletic RPG male)
 *   - `heroic-dancer`   <- `f_dancer_full.glb` / `f_dancer.glb` (natural heavy bust, athletic thighs)
 *   - `heroic-fae`      <- `f_fae_scaffold.glb` (dramatic lifted hourglass fantasy female)
 *   - `agile-rogue`     <- `f_rogue_scaffold.glb` (sleek lean agile fantasy female)
 *
 * Uses smooth C1 continuous 3D fields, radial expansion around limb axes (preventing flat limbs),
 * and MPFB2's anatomical breast mask so every archetype stays watertight, shares canonical UVs,
 * and fits the 123-bone rig cleanly.
 */
import { loadMpfbMesh, loadMpfbSkeleton } from './pack-reader';
import { registerArchetype } from './morph';
import { MPFB_SKIN_VERTS, type ArchetypeDelta } from './types';

const smoothstep = (e0: number, e1: number, x: number): number => {
  const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0)));
  return t * t * (3 - 2 * t);
};
const gaussian = (x: number, sigma: number): number => Math.exp(-(x * x) / (2 * sigma * sigma));

type V3 = [number, number, number];

interface SegmentProjection {
  /** Normalized parameter t along segment a->b (clamped 0..1). */
  t: number;
  /** Radial unit vector pointing outward from segment centerline to point p. */
  rx: number;
  ry: number;
  rz: number;
  /** Perpendicular distance from point p to segment centerline, in metres. */
  dist: number;
}

function projectToSegment(px: number, py: number, pz: number, a: V3, b: V3): SegmentProjection {
  const abx = b[0] - a[0], aby = b[1] - a[1], abz = b[2] - a[2];
  const len2 = abx * abx + aby * aby + abz * abz || 1e-8;
  const tRaw = ((px - a[0]) * abx + (py - a[1]) * aby + (pz - a[2]) * abz) / len2;
  const t = Math.min(1, Math.max(0, tRaw));
  const cx = a[0] + abx * t, cy = a[1] + aby * t, cz = a[2] + abz * t;
  const dx = px - cx, dy = py - cy, dz = pz - cz;
  const dist = Math.hypot(dx, dy, dz);
  const inv = dist > 1e-6 ? 1 / dist : 0;
  return { t, rx: dx * inv, ry: dy * inv, rz: dz * inv, dist };
}

interface BaseContext {
  P: Float32Array;
  regions: Uint8Array;
  y0: number;
  h: number;
  breastMask: Float32Array;
  lm: Record<string, V3>;
}

function getBaseContext(): BaseContext {
  const mesh = loadMpfbMesh();
  const skel = loadMpfbSkeleton();
  const P = mesh.base;
  let y0 = Infinity, y1 = -Infinity;
  for (let i = 0; i < MPFB_SKIN_VERTS; i++) {
    const y = P[i * 3 + 1];
    if (y < y0) y0 = y;
    if (y > y1) y1 = y;
  }
  const breastMask = new Float32Array(MPFB_SKIN_VERTS);
  for (const [vi, w] of skel.breastL) breastMask[vi] = w;
  for (const [vi, w] of skel.breastR) breastMask[vi] = w;

  const lm: Record<string, V3> = {};
  for (const [k, indices] of Object.entries(mesh.landmarks)) {
    let x = 0, y = 0, z = 0;
    for (const i of indices) { x += P[i * 3]; y += P[i * 3 + 1]; z += P[i * 3 + 2]; }
    const n = Math.max(1, indices.length);
    lm[k] = [x / n, y / n, z / n];
  }
  return { P, regions: mesh.regions, y0, h: Math.max(0.1, y1 - y0), breastMask, lm };
}

function buildArchetype(
  ctx: BaseContext,
  id: string,
  label: string,
  source: string,
  fn: (i: number, x: number, y: number, z: number, region: number, yNorm: number) => V3,
): ArchetypeDelta {
  const idxList: number[] = [];
  const dList: number[] = [];
  for (let i = 0; i < MPFB_SKIN_VERTS; i++) {
    const x = ctx.P[i * 3], y = ctx.P[i * 3 + 1], z = ctx.P[i * 3 + 2];
    const yn = (y - ctx.y0) / ctx.h;
    const [dx, dy, dz] = fn(i, x, y, z, ctx.regions[i], yn);
    if (Math.hypot(dx, dy, dz) > 1e-5) {
      idxList.push(i);
      dList.push(dx, dy, dz);
    }
  }
  return {
    id,
    label,
    source,
    indices: Uint16Array.from(idxList),
    deltas: Float32Array.from(dList),
  };
}

let initialized = false;

/** Lazily compute and register all 6 built-in calibrated archetypes on the 13,380 topology. */
export function ensureBuiltinArchetypes(): void {
  if (initialized) return;
  initialized = true;

  const ctx = getBaseContext();
  const { lm, breastMask } = ctx;

  // Helper to apply smooth radial muscle/volume swelling around both left and right limb segments
  const limbRadial = (
    x: number, y: number, z: number,
    aL: V3, bL: V3, aR: V3, bR: V3,
    maxDist: number,
    profile: (t: number) => number,
  ): V3 => {
    const seg = x >= 0 ? projectToSegment(x, y, z, aL, bL) : projectToSegment(x, y, z, aR, bR);
    if (seg.dist > maxDist || seg.dist < 0.005) return [0, 0, 0];
    const env = 1 - smoothstep(maxDist * 0.55, maxDist, seg.dist);
    const amp = profile(seg.t) * env;
    return [seg.rx * amp, seg.ry * amp, seg.rz * amp];
  };

  // ── 1. HEROIC WARRIOR (m_warrior character 3d model.glb) ─────────────────
  // Hyper-muscular Conan barbarian: massive rounded deltoid caps, steep heavy traps,
  // deep thick pecs & lats (chest depth ~19%), thick muscular biceps/forearms/quads/calves,
  // strong V-taper waist.
  registerArchetype(
    buildArchetype(
      ctx,
      'heroic-warrior',
      'Heroic warrior (barbarian)',
      'examples/bodies/m_warrior character 3d model.glb',
      (_i, x, y, z, region, yn) => {
        if (region === 1 || region === 5 || region === 6 || region === 9 || region === 10) return [0, 0, 0];
        const sx = Math.sign(x);
        const ax = Math.abs(x);
        let dx = 0, dy = 0, dz = 0;

        // Broaden shoulder/upper-chest frame smoothly (carries arms cleanly outward)
        const latFade = smoothstep(0.03, 0.21, ax);
        const upperBand = smoothstep(0.55, 0.74, yn) * (1 - smoothstep(0.84, 0.90, yn));
        dx += sx * 0.017 * latFade * upperBand;

        const torsoMask = 1 - smoothstep(0.16, 0.25, ax);
        // Thick sculpted ribcage & pectoral depth + broad upper back / lats
        const chestBand = gaussian(yn - 0.745, 0.062) * torsoMask;
        dz += (z >= 0 ? 0.030 : -0.022) * chestBand * smoothstep(0.0, 0.05, Math.abs(z) + 0.02);
        // Extra anterior pec shelf
        const pec = gaussian(yn - 0.74, 0.042) * smoothstep(0.012, 0.085, ax) * smoothstep(0.0, 0.06, z) * torsoMask;
        dz += 0.018 * pec;
        // Lats flaring out below the armpits
        const lat = gaussian(yn - 0.71, 0.055) * smoothstep(0.06, 0.16, ax) * torsoMask;
        dx += sx * 0.016 * lat;
        dz -= smoothstep(0.01, -0.05, z) * 0.014 * lat;
        // Steep heroic trapezius rise from neck to outer delts
        const trap = gaussian(yn - 0.822, 0.036) * smoothstep(0.025, 0.11, ax) * (1 - smoothstep(0.16, 0.26, ax));
        dy += 0.020 * trap;
        dz -= smoothstep(0.02, -0.05, z) * 0.012 * trap;
        // Muscular neck thickening
        const neck = gaussian(yn - 0.855, 0.028) * (1 - smoothstep(0.06, 0.11, ax));
        dx += sx * 0.010 * neck;
        dz += Math.sign(z) * 0.008 * neck;
        // Ripped V-taper waist + anterior abs depth
        const waist = gaussian(yn - 0.605, 0.055) * torsoMask;
        dx -= sx * ax * 0.040 * waist;
        dz += smoothstep(0.01, 0.07, z) * 0.018 * waist;

        // Radial deltoid cap + thick bicep/tricep + strong forearm (round 3D muscle!)
        if (region === 0 || region === 3 || region === 4) {
          const ua = limbRadial(x, y, z, lm.shoulderL, lm.elbowL, lm.shoulderR, lm.elbowR, 0.15, (t) => {
            // Bulbous deltoid cap at t~0.10 + thick bicep/tricep belly at t~0.55
            const delt = 0.028 * gaussian(t - 0.10, 0.22);
            const bicep = 0.026 * gaussian(t - 0.56, 0.30);
            return (delt + bicep) * (1 - smoothstep(0.88, 1.0, t) * 0.4);
          });
          dx += ua[0]; dy += ua[1]; dz += ua[2];
        }
        if (region === 3 || region === 4) {
          const fa = limbRadial(x, y, z, lm.elbowL, lm.wristL, lm.elbowR, lm.wristR, 0.11, (t) => {
            return 0.021 * gaussian(t - 0.30, 0.34) * (1 - smoothstep(0.75, 0.98, t));
          });
          dx += fa[0]; dy += fa[1]; dz += fa[2];
        }

        // Heavy sculpted quads & calves (radial around femur & tibia)
        if (region === 7 || region === 8) {
          const th = limbRadial(x, y, z, lm.hipL, lm.kneeL, lm.hipR, lm.kneeR, 0.17, (t) => {
            return 0.028 * gaussian(t - 0.45, 0.34) * smoothstep(0.0, 0.12, t) * (1 - smoothstep(0.82, 1.0, t) * 0.55);
          });
          const cf = limbRadial(x, y, z, lm.kneeL, lm.ankleL, lm.kneeR, lm.ankleR, 0.13, (t) => {
            return 0.019 * gaussian(t - 0.32, 0.30) * smoothstep(0.05, 0.16, t) * (1 - smoothstep(0.72, 0.96, t));
          });
          dx += th[0] + cf[0]; dy += th[1] + cf[1]; dz += th[2] + cf[2];
        }
        return [dx, dy, dz];
      },
    ),
  );

  // ── 2. STOUT INNKEEPER (m_innkeeper_scaffold.glb) ────────────────────────
  // Stocky barrel-chested tavern keeper: prominent rounded overhanging belly (depth ~24%),
  // wide solid ribcage & flanks, thick neck/jowls, heavy solid limbs.
  registerArchetype(
    buildArchetype(
      ctx,
      'stout-innkeeper',
      'Stout innkeeper (barrel-chested)',
      'examples/bodies/m_innkeeper_scaffold.glb',
      (_i, x, y, z, region, yn) => {
        if (region === 5 || region === 6 || region === 9 || region === 10) return [0, 0, 0];
        const sx = Math.sign(x);
        const ax = Math.abs(x);
        let dx = 0, dy = 0, dz = 0;

        // Keep arms clear of torso belly expansion
        const trunkMask = 1 - smoothstep(0.17, 0.25, ax);
        // Full barrel torso breadth & depth (ribcage down through hips)
        const barrel = smoothstep(0.44, 0.56, yn) * (1 - smoothstep(0.78, 0.86, yn)) * trunkMask;
        dx += sx * 0.030 * smoothstep(0.02, 0.14, ax) * barrel;
        dz += (z >= 0 ? 0.028 : -0.020) * barrel;

        // Prominent rounded overhanging gut centered around yNorm ~ 0.61
        const bellyFwd = gaussian(yn - 0.61, 0.082) * smoothstep(-0.02, 0.06, z) * (1 - smoothstep(0.12, 0.22, ax)) * trunkMask;
        dz += 0.064 * bellyFwd;
        // Slight natural gravity sag on the lower belly
        dy -= 0.012 * gaussian(yn - 0.575, 0.048) * smoothstep(0.02, 0.08, z) * (1 - smoothstep(0.10, 0.19, ax));

        // Carry arms slightly wider so they clear the barrel flanks cleanly
        if (region === 3 || region === 4) {
          dx += sx * 0.024 * smoothstep(0.42, 0.78, yn);
        }

        // Fuller neck and lower jaw/jowls
        const neck = gaussian(yn - 0.85, 0.032) * (1 - smoothstep(0.06, 0.12, ax));
        dx += sx * 0.014 * neck;
        dz += (z >= 0 ? 0.012 : -0.008) * neck;
        if (region === 1) {
          const jowl = gaussian(yn - 0.885, 0.022) * smoothstep(0.02, 0.07, ax);
          dx += sx * 0.008 * jowl;
          dz += smoothstep(0.01, 0.07, z) * 0.006 * jowl;
        }

        // Thick sturdy arms & legs
        if (region === 3 || region === 4) {
          const ua = limbRadial(x, y, z, lm.shoulderL, lm.elbowL, lm.shoulderR, lm.elbowR, 0.14, (t) => 0.017 * gaussian(t - 0.45, 0.45));
          const fa = limbRadial(x, y, z, lm.elbowL, lm.wristL, lm.elbowR, lm.wristR, 0.11, (t) => 0.013 * (1 - smoothstep(0.68, 0.96, t)));
          dx += ua[0] + fa[0]; dy += ua[1] + fa[1]; dz += ua[2] + fa[2];
        }
        if (region === 7 || region === 8) {
          const th = limbRadial(x, y, z, lm.hipL, lm.kneeL, lm.hipR, lm.kneeR, 0.17, (t) => 0.022 * gaussian(t - 0.42, 0.44));
          const cf = limbRadial(x, y, z, lm.kneeL, lm.ankleL, lm.kneeR, lm.ankleR, 0.13, (t) => 0.017 * gaussian(t - 0.35, 0.36) * (1 - smoothstep(0.75, 0.96, t)));
          dx += th[0] + cf[0]; dy += th[1] + cf[1]; dz += th[2] + cf[2];
        }
        return [dx, dy, dz];
      },
    ),
  );

  // ── 3. SOLDIER (m_soldier.glb / m_town_scaffold.glb) ─────────────────────
  // Sturdy, practical athletic RPG male: square shoulders, healthy 3D ribcage/torso depth
  // (~16.5%), balanced waist, solid athletic limbs (neither skinny nor comic-book barbarian).
  registerArchetype(
    buildArchetype(
      ctx,
      'soldier',
      'Soldier (sturdy athletic)',
      'examples/bodies/m_soldier.glb',
      (_i, x, y, z, region, yn) => {
        if (region === 1 || region === 5 || region === 6 || region === 9 || region === 10) return [0, 0, 0];
        const sx = Math.sign(x);
        const ax = Math.abs(x);
        let dx = 0, dy = 0, dz = 0;

        const torsoMask = 1 - smoothstep(0.16, 0.24, ax);
        // Solid 3D chest/back depth (fixes MakeHuman's slightly flat default profile)
        const chest = gaussian(yn - 0.73, 0.075) * torsoMask;
        dz += (z >= 0 ? 0.014 : -0.012) * chest;
        // Square athletic shoulders
        const sh = smoothstep(0.62, 0.78, yn) * (1 - smoothstep(0.84, 0.89, yn)) * smoothstep(0.04, 0.20, ax);
        dx += sx * 0.010 * sh;
        // Sturdy balanced waist/midsection
        const mid = gaussian(yn - 0.61, 0.065) * torsoMask;
        dz += (z >= 0 ? 0.010 : -0.006) * mid;

        if (region === 3 || region === 4) {
          const ua = limbRadial(x, y, z, lm.shoulderL, lm.elbowL, lm.shoulderR, lm.elbowR, 0.12, (t) => 0.009 * gaussian(t - 0.45, 0.40));
          const fa = limbRadial(x, y, z, lm.elbowL, lm.wristL, lm.elbowR, lm.wristR, 0.09, (t) => 0.007 * (1 - smoothstep(0.70, 0.96, t)));
          dx += ua[0] + fa[0]; dy += ua[1] + fa[1]; dz += ua[2] + fa[2];
        }
        if (region === 7 || region === 8) {
          const th = limbRadial(x, y, z, lm.hipL, lm.kneeL, lm.hipR, lm.kneeR, 0.15, (t) => 0.010 * gaussian(t - 0.45, 0.36));
          dx += th[0]; dy += th[1]; dz += th[2];
        }
        return [dx, dy, dz];
      },
    ),
  );

  // ── 4. HEROIC DANCER (f_dancer_full.glb / f_dancer.glb) ──────────────────
  // Curvy athletic dancer: full natural gravity-draped heavy bust (matching f_dancer_full's
  // ~21% bust depth), athletic defined waist, strong sculpted thighs & rounded glutes.
  registerArchetype(
    buildArchetype(
      ctx,
      'heroic-dancer',
      'Heroic dancer (natural curvy athletic)',
      'examples/bodies/f_dancer_full.glb',
      (i, x, y, z, region, yn) => {
        if (region === 1 || region === 5 || region === 6 || region === 9 || region === 10) return [0, 0, 0];
        const sx = Math.sign(x);
        const ax = Math.abs(x);
        let dx = 0, dy = 0, dz = 0;

        // Full natural heavy bust over MPFB2's exact breast vertex mask:
        // forward projection + gentle gravity drop + soft natural outward fullness
        const bm = breastMask[i];
        if (bm > 0.001) {
          dz += 0.036 * bm;
          dy -= 0.018 * bm;
          dx += sx * 0.008 * bm;
        }

        const trunkMask = 1 - smoothstep(0.16, 0.24, ax);
        // Defined athletic waist (natural curve, not wasp-thin)
        const waist = gaussian(yn - 0.625, 0.052) * trunkMask;
        dx -= sx * ax * 0.055 * waist;
        // Full rounded hips & glutes (athletic dancer sweep, not pear-shaped)
        const hip = gaussian(yn - 0.50, 0.062) * smoothstep(0.03, 0.13, ax) * trunkMask;
        dx += sx * 0.009 * hip;
        const glute = gaussian(yn - 0.505, 0.055) * smoothstep(0.01, -0.06, z) * trunkMask;
        dz -= 0.016 * glute;

        // Strong athletic dancer thighs & calves
        if (region === 7 || region === 8) {
          const th = limbRadial(x, y, z, lm.hipL, lm.kneeL, lm.hipR, lm.kneeR, 0.16, (t) => {
            return 0.017 * gaussian(t - 0.44, 0.35) * smoothstep(0.0, 0.12, t) * (1 - smoothstep(0.82, 1.0, t) * 0.55);
          });
          const cf = limbRadial(x, y, z, lm.kneeL, lm.ankleL, lm.kneeR, lm.ankleR, 0.12, (t) => {
            return 0.009 * gaussian(t - 0.32, 0.28) * (1 - smoothstep(0.70, 0.96, t));
          });
          dx += th[0] + cf[0]; dy += th[1] + cf[1]; dz += th[2] + cf[2];
        }
        return [dx, dy, dz];
      },
    ),
  );

  // ── 5. HEROIC FAE (f_fae_scaffold.glb) ───────────────────────────────────
  // Dramatic stylized fantasy hourglass: high-set firm rounded full bust, very slender
  // sculpted waist, generous sweeping hips, graceful slender arms & long tapered legs.
  registerArchetype(
    buildArchetype(
      ctx,
      'heroic-fae',
      'Heroic fae (stylized hourglass)',
      'examples/bodies/f_fae_scaffold.glb',
      (i, x, y, z, region, yn) => {
        if (region === 1 || region === 5 || region === 6 || region === 9 || region === 10) return [0, 0, 0];
        const sx = Math.sign(x);
        const ax = Math.abs(x);
        let dx = 0, dy = 0, dz = 0;

        // Full, rounded, lifted bust over MPFB2's exact breast vertex mask (using smooth
        // concave-free sqrt fullness so upper & lower slopes stay round, never conical!)
        const bm = breastMask[i];
        if (bm > 0.001) {
          const round = Math.pow(bm, 0.65);
          dz += 0.032 * round;
          dy += 0.006 * bm;
          dx += sx * 0.008 * round;
        }

        const trunkMask = 1 - smoothstep(0.16, 0.23, ax);
        // Dramatic slender fantasy waist
        const waist = gaussian(yn - 0.63, 0.050) * trunkMask;
        dx -= sx * ax * 0.115 * waist;
        dz -= z * 0.06 * waist;

        // Generous sweeping hips & glutes
        const hip = gaussian(yn - 0.495, 0.062) * smoothstep(0.03, 0.13, ax) * trunkMask;
        dx += sx * 0.018 * hip;
        const glute = gaussian(yn - 0.50, 0.052) * smoothstep(0.01, -0.06, z) * trunkMask;
        dz -= 0.018 * glute;

        // Delicate slender arms
        if (region === 3 || region === 4) {
          const ua = limbRadial(x, y, z, lm.shoulderL, lm.elbowL, lm.shoulderR, lm.elbowR, 0.10, (t) => -0.005 * gaussian(t - 0.5, 0.40));
          const fa = limbRadial(x, y, z, lm.elbowL, lm.wristL, lm.elbowR, lm.wristR, 0.08, (t) => -0.004 * (1 - smoothstep(0.75, 0.98, t)));
          dx += ua[0] + fa[0]; dy += ua[1] + fa[1]; dz += ua[2] + fa[2];
        }
        return [dx, dy, dz];
      },
    ),
  );

  // ── 6. AGILE ROGUE (f_rogue_scaffold.glb) ────────────────────────────────
  // Sleek, lithe RPG fighter/rogue: lean waist, moderate lifted bust, trim athletic hips,
  // long slender limbs without heavy voluptuous exaggeration.
  registerArchetype(
    buildArchetype(
      ctx,
      'agile-rogue',
      'Agile rogue (sleek athletic)',
      'examples/bodies/f_rogue_scaffold.glb',
      (i, x, y, z, region, yn) => {
        if (region === 1 || region === 5 || region === 6 || region === 9 || region === 10) return [0, 0, 0];
        const sx = Math.sign(x);
        const ax = Math.abs(x);
        let dx = 0, dy = 0, dz = 0;

        // Moderate firm athletic bust
        const bm = breastMask[i];
        if (bm > 0.001) {
          dz += 0.012 * bm;
          dy += 0.008 * bm;
        }

        const trunkMask = 1 - smoothstep(0.16, 0.23, ax);
        // Taut lean waist
        const waist = gaussian(yn - 0.625, 0.055) * trunkMask;
        dx -= sx * ax * 0.065 * waist;
        dz -= z * 0.05 * waist;
        // Trim sleek hips (slightly narrower than voluptuous dancer/fae)
        const hip = gaussian(yn - 0.50, 0.06) * smoothstep(0.05, 0.14, ax) * trunkMask;
        dx -= sx * 0.006 * hip;

        // Slender agile arms & legs
        if (region === 3 || region === 4) {
          const ua = limbRadial(x, y, z, lm.shoulderL, lm.elbowL, lm.shoulderR, lm.elbowR, 0.10, (t) => -0.004 * gaussian(t - 0.5, 0.4));
          dx += ua[0]; dy += ua[1]; dz += ua[2];
        }
        if (region === 7 || region === 8) {
          const th = limbRadial(x, y, z, lm.hipL, lm.kneeL, lm.hipR, lm.kneeR, 0.13, (t) => -0.005 * gaussian(t - 0.45, 0.35));
          dx += th[0]; dy += th[1]; dz += th[2];
        }
        return [dx, dy, dz];
      },
    ),
  );
}
