import { Matrix4, Vector3 } from 'three';
import { evaluate as bodySurface, type Frame as BodyFrame, type Surface } from '../gnm-anatomy/model';
import {
  blank as bodyDefaults,
  examples,
  templates,
  describeFrame,
  bodyKey,
  type Recipe as BodyRecipe,
} from '../gnm-anatomy/recipes';
import { joint } from '../gnm-anatomy/geometry';
import { keys, pads, targets, loadSettings, type Frame, type Mesh, type Pad, type Recipe } from './model';

export interface Build {
  frame: string;
  name: string;
  key: string;
  recipe: BodyRecipe;
}
export interface Registration {
  transforms: Record<string, number[]>;
  blend: [number, number][];
}
export interface Comparison {
  first: string;
  second: string;
  recipe: Recipe;
  automatic: Pad[];
  bodies: (Build | null)[];
  texturing: boolean;
}

export function saveComparison(data: Comparison) {
  return JSON.stringify({ format: 'studio-character/1', ...data }, null, 2);
}

export function loadComparison(text: string, names: string[], registration: Registration): Comparison | undefined {
  const saved = JSON.parse(text);
  const assembled = saved.format === 'studio-character/1';
  const data = loadSettings(assembled ? JSON.stringify({ ...saved, format: 'studio-face-study/2' }) : text, names);
  if (!data) return;
  // Head-only recipes must not silently acquire body-driven tissue.
  if (!assembled) return { ...data, bodies: [null, null], automatic: [], texturing: false };
  if (!Array.isArray(saved.bodies) || saved.bodies.length !== 2 || !Array.isArray(saved.automatic)) return;
  for (const b of saved.bodies) {
    if (b === null) continue;
    if (
      !b.recipe ||
      !registration.transforms[b.frame] ||
      !keys(bodyDefaults).every((k) => typeof b.recipe[k] === typeof bodyDefaults[k])
    )
      return;
  }
  return {
    ...data,
    bodies: saved.bodies,
    automatic: keys(pads).filter((k) => saved.automatic.includes(k)),
    texturing: saved.texturing !== false,
  };
}
export function library(frames: string[]): Build[] {
  return frames.flatMap((frame) =>
    Object.entries({ ...examples, ...templates }).map(([name, recipe]) => ({
      key: bodyKey(frame, name),
      name,
      frame,
      recipe,
    })),
  );
}
export const bodyLabel = (build: Build) =>
  build.name +
  ' · ' +
  describeFrame(build.frame).replace('Female', 'F').replace('Male', 'M').replace('Medium', 'Med');

// Starting amounts for a character, not estimates of body fat percentage.
// Local neck cover dominates the transition, general cover the cheeks.
// Jaw muscle responds separately to upper-body and neck development.
export function startingTissue(build: Build): Record<Pad, number> {
  const r = build.recipe;
  const weight = build.frame.endsWith('_ovw') ? 0.42 : build.frame.endsWith('_unw') ? -0.2 : 0;
  const cover =
    weight +
    0.26 * r.waistFat +
    0.2 * r.chestFat +
    0.12 * r.backFat +
    0.1 * r.cover +
    0.12 * r.neckFat +
    0.08 * r.hipFat +
    0.03 * r.litres;
  const throat = 0.62 * cover + 0.38 * (weight + r.neckFat);
  const strength = 0.45 * r.neck + 0.23 * r.traps + 0.28 * r.upperMass + 0.18 * r.biceps;
  const amounts = {
    masseter: strength * 11,
    neckPad: throat * 22,
    submental: throat * 16,
    malar: cover * 5,
    buccal: cover * 10,
    jowl: throat * 7,
    temple: cover * 3,
    underEye: cover * 1.2,
    browPad: cover * 1.5,
  };
  for (const k of keys(pads)) {
    const step = k === 'underEye' ? 0.1 : 0.5;
    amounts[k] = Number(
      Math.min(targets[k], Math.max(-Math.round(targets[k] / 2), Math.round(amounts[k] / step) * step)).toFixed(1),
    );
  }
  return amounts;
}

export function resolveTissue(shared: Recipe, automatic: ReadonlySet<Pad>, build: Build): Recipe {
  const recipe = { ...shared },
    seed = startingTissue(build);
  for (const k of automatic) recipe[k] = seed[k];
  return recipe;
}

export interface Body {
  build: Build;
  frame: BodyFrame;
  surface: Surface;
  local: Float32Array;
  world: Matrix4;
  coverage: Float32Array;
  top: number;
  foot: number;
}

export function bodyFor(frame: BodyFrame, build: Build, registration: Registration): Body {
  const surface = bodySurface(frame, build.recipe);
  const world = new Matrix4()
    .fromArray(registration.transforms[build.frame])
    .premultiply(new Matrix4().makeScale(0.001, 0.001, 0.001));
  const inverse = world.clone().invert(),
    v = new Vector3();
  const local = surface.points.slice();
  for (let i = 0; i < local.length; i += 3) v.fromArray(surface.points, i).applyMatrix4(inverse).toArray(local, i);

  // A neutral tank and shorts in the character preview only. Interpolate
  // signed distance to the hems, not a per-triangle material index.
  const hip = joint(frame.pack, 'thigh_r').y,
    shoulder = joint(frame.pack, 'upperarm_r');
  const rise = shoulder.y - hip,
    thigh = hip - joint(frame.pack, 'calf_r').y;
  const arm = joint(frame.pack, 'lowerarm_r').sub(shoulder),
    sleeveLength = 0.46 * arm.length();
  arm.normalize();
  const coverage = Float32Array.from(frame.pack.regions, (reg, i) => {
    const p = frame.pack.basePositions,
      x = Math.abs(p[i * 3]),
      y = p[i * 3 + 1],
      z = p[i * 3 + 2];
    if (reg === 5 || reg === 6 || reg === 1) return -0.03;
    const collar = hip + 0.95 * rise - y + Math.min(0.34 * rise, (4 * x * x) / rise) - 0.36 * (z - shoulder.z);
    const sleeve = sleeveLength - ((x + shoulder.x) * -arm.x + (y - shoulder.y) * arm.y + (z - shoulder.z) * arm.z);
    return Math.min(y - hip + 0.55 * thigh, collar, Math.max(0.12 * (0.5 - frame.anchors.mask[3 * i]), sleeve));
  });
  return {
    build,
    frame,
    surface,
    local,
    world,
    coverage,
    top: v.set(0, frame.height, 0).applyMatrix4(inverse).y,
    foot: v.set(0, 0, 0).applyMatrix4(inverse).y,
  };
}

// MetaHuman's combined LOD0 begins with the entire head in the original
// vertex order. Interpolate the unedited identity toward the selected
// body. Then measure and apply tissue on that fitted surface. Blending
// after the edit would discard volume around the throat.
export function fitted(face: Frame, body: Body, registration: Registration, head: Mesh): Frame {
  const base = face.base.slice();
  for (const [i, w] of registration.blend) {
    const b = 3 * i,
      j = 3 * head.offset + b;
    for (let d = 0; d < 3; d++) base[j + d] += w * (body.local[b + d] - base[j + d]);
  }
  return { ...face, base };
}

// Write directly into the existing welded body, retaining its native
// weights and bind pose. The 92 common boundary vertices stay body-owned.
export function joined(body: Body, head: Mesh, points: Float32Array): Surface {
  const surface = body.surface.points.slice();
  const v = new Vector3(),
    seam = new Set(head.anatomy!.seam);
  for (let i = 0; i < head.count; i++) {
    if (seam.has(i)) continue;
    v.fromArray(points, 3 * (head.offset + i))
      .applyMatrix4(body.world)
      .toArray(surface, 3 * i);
  }
  return { points: surface, bones: body.surface.bones };
}
