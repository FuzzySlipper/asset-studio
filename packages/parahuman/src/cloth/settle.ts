/** Settles every soft garment on a posed character with NeDO, in a browser or in Node. */
import { garmentLayerOrder, weldPatternMesh } from '../kernel/cloth-constraints';
import {
  PointGrid,
  SurfaceGrid,
  boundaryVertices,
  compact,
  meanEdge,
  pieces,
  relaxCreases,
  restTriangles,
  singleSheet,
  subdivide,
  subdividePoints,
  vertexNormals,
  weldSurface,
  type Points,
  type Triangles,
} from './geometry';
import { clearGuard, heldBy, isGuard } from './guards';
import { isTailoredPiece } from './pieces';
import { tailorsForm } from '../kernel/tailors-form';
import { cutSpare, findOpenings, nudge, sleeveWeights, type Spare } from './loose';
import { SOLVER, solveCloth, type ClothFold, type ClothMaterialSpec, type ClothSpring, type ClothTack, type SolveContext } from './solver';
import {
  clearBootCuffs,
  clearHardware,
  drawUnder,
  UNDER_BELT,
  wrapStrap,
  clearInnerLayers,
  contactSurface,
  countLayerContacts,
  coveredBy,
  easeShoulderGap,
  followCap,
  liftOver,
  hemHeights,
  outerFaces,
  mergeSurfaces,
  relaxCoatFolds,
  seatCoatShoulders,
  yRange,
  type ContactSurface,
  partLegs,
} from './tailoring';
import type { ClothFabric, ClothPart, ClothScene, ClothSettleOptions, ClothSettleResult } from './types';

interface Fabric extends ClothMaterialSpec {
  strainDamping: number;
  bodiceSpring: number;
  /** Bending stiffness of a loose cut. Its finer mesh and spare cloth would crumple at the fitted value. */
  looseBend: number;
}

/** SI units. Shared by the settle, the batch stage and the Cloth Lab. */
export const CLOTH_FABRICS: Record<ClothFabric, Fabric> = {
  tailored: { density: 0.36, stretch: 42, area: 84, bend: 1e-3, bodyFriction: 0.65, clothFriction: 0.58, strainDamping: 0.0028, bodiceSpring: 120, looseBend: 5e-3 },
  linen: { density: 0.2, stretch: 26, area: 52, bend: 1.6e-4, bodyFriction: 0.55, clothFriction: 0.5, strainDamping: 0.0018, bodiceSpring: 0, looseBend: 3.2e-3 },
  cotton: { density: 0.18, stretch: 22, area: 44, bend: 1.2e-4, bodyFriction: 0.55, clothFriction: 0.48, strainDamping: 0.0015, bodiceSpring: 0, looseBend: 2.4e-3 },
  wool: { density: 0.3, stretch: 30, area: 60, bend: 4.2e-4, bodyFriction: 0.65, clothFriction: 0.6, strainDamping: 0.0022, bodiceSpring: 60, looseBend: 5e-3 },
  leather: { density: 0.42, stretch: 45, area: 90, bend: 1.4e-3, bodyFriction: 0.65, clothFriction: 0.55, strainDamping: 0.0032, bodiceSpring: 90, looseBend: 8e-3 },
  silk: { density: 0.11, stretch: 18, area: 36, bend: 3.5e-5, bodyFriction: 0.35, clothFriction: 0.3, strainDamping: 0.0022, bodiceSpring: 0, looseBend: 8e-4 },
};

export const CLOTH_GARMENTS: ReadonlySet<string> = new Set(['top', 'bottom', 'coat', 'waistcoat', 'cloak', 'tabard', 'poncho', 'apron']);

/** A loose garment is split until its edges are as near this long as halving gets them: short enough to
 * hold a fold, and no shorter, because fine cloth takes more iterations to firm up and stretches meanwhile. */
const LOOSE_EDGE_M = 0.013;

const SKIRT = /skirt|kilt|loincloth/;
/** Garments whose hem hangs outside the boots. */
const OVER_BOOTS = /garment\.(coat|skirt|kilt|robe)$/;
/** Worn over the armour. */
const OUTERWEAR = new Set(['cloak', 'coat', 'poncho']);
/** A tabard is cut to lie over the pauldrons, though the belt goes around it. */
const overPlates = (garment: string) => OUTERWEAR.has(garment) || garment === 'tabard';

const clamp = (v: number, lo = 0, hi = 1) => Math.min(hi, Math.max(lo, v));

interface Garment {
  part: ClothPart;
  layer: number;
  /** Render mesh at solve density. The garment's own vertices come first. */
  before: Points;
  tris: Triangles;
  subdivisions: number;
  toSim: Uint32Array;
  /** Solve vertices that belong to a sleeve. */
  sleeves: Float32Array;
  start: number;
  count: number;
  report: ClothSettleResult['report']['parts'][number];
}

const slice = (a: Float32Array, start: number, count: number) => a.slice(start * 3, (start + count) * 3);

function partMesh(scene: ClothScene, part: ClothPart): { points: Points; tris: Triangles } {
  return {
    points: slice(scene.positions, part.vertStart, part.vertCount),
    tris: scene.indices.slice(part.triStart * 3, (part.triStart + part.triCount) * 3).map((v) => v - part.vertStart),
  };
}

function joinPoints(scene: ClothScene, parts: ClothPart[]): Points | null {
  const lists = parts.filter((p) => p.vertCount > 0).map((p) => slice(scene.positions, p.vertStart, p.vertCount));
  if (!lists.length) return null;
  const out = new Float32Array(lists.reduce((n, l) => n + l.length, 0));
  let o = 0;
  for (const l of lists) {
    out.set(l, o);
    o += l.length;
  }
  return out;
}

export async function settleCloth(scene: ClothScene, options: ClothSettleOptions, context: SolveContext & { device: GPUDevice; deviceName?: string }): Promise<ClothSettleResult> {
  const loose = (options.fit ?? 'loose') === 'loose';
  const fabric = options.fabric ?? (loose ? 'linen' : 'tailored');
  const preset = CLOTH_FABRICS[fabric];
  if (!preset) throw new Error(`Unknown fabric "${fabric}". Use ${Object.keys(CLOTH_FABRICS).join(', ')}.`);
  const looseness = loose ? clamp(options.looseness ?? 1, 0, 2) : 0;
  const layerOf = (p: ClothPart) => p.clothConstraints?.layerOrder ?? garmentLayerOrder(p.garmentName);
  const worn = scene.parts.filter((p) => CLOTH_GARMENTS.has(p.garmentName) && !isTailoredPiece(p.name) && p.triCount > 0).sort((a, b) => layerOf(a) - layerOf(b));
  if (!worn.length) throw new Error('There is no soft garment to settle.');

  const skin = scene.parts.find((p) => p.name === 'body.skin');
  if (!scene.body && !skin) throw new Error('The cloth settle needs the body skin.');
  const body = scene.body ? weldSurface(scene.body.positions, scene.body.indices) : weldSurface(scene.positions, partSlice(scene, skin!));
  const [low, high] = yRange(body.points);
  const height = high - low;
  // Trousers hang over a smooth form of the body, as they did when they were cut. Jeans show the body.
  const legwear = worn.find((p) => /^garment\.(trousers|breeches|shorts)$/.test(p.name));
  let fork = Infinity;
  if (loose && legwear) {
    const { points } = partMesh(scene, legwear);
    for (let i = 0; i < points.length; i += 3) if (Math.abs(points[i]) < 0.01) fork = Math.min(fork, points[i + 1]);
    if (Number.isFinite(fork)) body.points = tailorsForm(body.points, body.tris, fork, height);
  }
  const named = (name: string) => scene.parts.filter((p) => p.garmentName === name);
  const boots = joinPoints(scene, named('boots'));
  const beltPoints = joinPoints(scene, named('belt'));
  // Loose cloth settles as if it wore no belt, which would only make it heap up. Afterwards the strap draws in what is under it.
  const belt = beltPoints && yRange(beltPoints);
  const armour = named('armor').filter((p) => !isGuard(p.name));
  const plates = joinPoints(scene, armour);
  // Guards bend with the body, and the cloth under them was laid flat when they were put on. It stays there.
  const guards = named('armor').filter((p) => isGuard(p.name) && !p.name.endsWith('.lining') && p.triCount > 0).map((p) => {
    const { points, tris } = partMesh(scene, p);
    return new SurfaceGrid(points, tris, 0.05);
  });
  const holds = new Map<ClothPart, Float32Array>();
  // Bracers and greaves sit inside sleeves and boots, where there is no room to push cloth out.
  const torso = armour.filter((p) => !/bracer|greave/i.test(p.name));
  const torsoPlates = joinPoints(scene, torso);
  const hardware = joinPoints(scene, armour.filter((p) => /pauldron/i.test(p.name)));

  const garments: Garment[] = [];
  const rest: number[] = [], tris: number[] = [], pins: number[] = [];
  const springs: ClothSpring[] = [], folds: ClothFold[] = [], tacks: ClothTack[] = [];
  const cuts: { from: number; spare: Spare }[] = [];
  let edgeSum = 0;

  const posedLayers: { layer: number; surface: ContactSurface }[] = [];
  for (const part of worn) {
    const layer = layerOf(part);
    const garment = part.garmentName, spec = part.clothConstraints;
    const mesh = partMesh(scene, part);
    let before = mesh.points;
    const sleeveless = garment === 'waistcoat';
    const posed = Float32Array.from(before);
    if (garment === 'coat' || sleeveless) {
      relaxCoatFolds(posed, mesh.tris, height, sleeveless);
      for (const top of named('top')) seatCoatShoulders(posed, partMesh(scene, top).points, height, sleeveless);
    }
    const overBoots = boots && (OVER_BOOTS.test(part.name) || garment === 'cloak');
    if (loose) {
      // Contact keeps layers on the side they start on, so sort them out before the solve.
      const inner = posedLayers.filter((l) => l.layer < layer).map((l) => l.surface);
      if (inner.length && garment !== 'top') clearInnerLayers(posed, mesh.tris, mergeSurfaces(inner), 0.005, true);
      if (torsoPlates && overPlates(garment)) liftOver(posed, mesh.tris, torsoPlates, 0.01);
      if (overBoots) clearBootCuffs(posed, boots, 0.012, 0.12);
      posedLayers.push({ layer, surface: contactSurface(posed, mesh.tris) });
    }
    const weld = weldPatternMesh(posed, mesh.tris, { seamPairs: spec?.seamPairs });
    let points: Points = weld.simPositions, faces = mesh.tris, toSim: Uint32Array = weld.renderToSim;
    let foldList: ClothFold[] = [];
    if (options.preserveFolds !== false && options.foldStiffness !== 0) {
      // Loose cloth makes its own folds. Only collars and lapels are really pressed in.
      foldList = (spec?.folds ?? []).filter(() => !loose || garment === 'coat' || garment === 'waistcoat').map((f) => ({
        edge: [toSim[f.e0], toSim[f.e1]] as [number, number],
        opposite: [toSim[f.opp0], toSim[f.opp1]] as [number, number],
        angle: f.restAngleRad,
        stiffness: f.stiffness * (options.foldStiffness ?? 1),
      })).filter((f) => new Set([...f.edge, ...f.opposite]).size === 4);
    }
    // Split the render mesh and the welded mesh together, so both keep matching vertices.
    let subdivisions = 0;
    while (loose && subdivisions < 2 && meanEdge(points, faces.map((v) => toSim[v])) > LOOSE_EDGE_M * Math.SQRT2) {
      const simFaces = faces.map((v) => toSim[v]);
      const render = subdivide(before.length / 3, faces), sim = subdivide(points.length / 3, simFaces);
      const mids = new Map<number, number>();
      const n = points.length / 3;
      for (let m = 0; m < sim.parents.length; m += 2) mids.set(sim.parents[m] * n + sim.parents[m + 1], n + m / 2);
      const mid = (a: number, b: number) => mids.get(Math.min(a, b) * n + Math.max(a, b))!;
      const next = new Uint32Array(before.length / 3 + render.parents.length / 2);
      next.set(toSim);
      for (let m = 0; m < render.parents.length; m += 2) next[before.length / 3 + m / 2] = mid(toSim[render.parents[m]], toSim[render.parents[m + 1]]);
      foldList = foldList.flatMap(({ edge: [a, b], opposite: [c, d], angle, stiffness }) => {
        const m = mid(a, b);
        // The hinge beside each half now reaches the middle of the old outer edges.
        return [
          { edge: [a, m], opposite: [mid(a, c), mid(a, d)], angle, stiffness },
          { edge: [m, b], opposite: [mid(b, c), mid(b, d)], angle, stiffness },
        ] as ClothFold[];
      });
      before = subdividePoints(before, render.parents);
      points = subdividePoints(points, sim.parents);
      faces = render.tris;
      toSim = next;
      subdivisions++;
    }
    const simFaces = faces.map((v) => toSim[v]);
    const { points: solidPoints, tris: solid, remap } = compact(points, restTriangles(points, simFaces, loose ? 4e-7 : 1e-12));
    points = solidPoints;
    toSim = toSim.map((v) => remap[v]);
    if (loose && garment !== 'coat' && garment !== 'waistcoat') {
      // The first drape leaves small lumps in the pattern, which spare cloth would exaggerate.
      relaxCreases(points, solid, boundaryVertices(points.length / 3, solid).map((b) => (b ? 0 : 1)), 6);
    }
    const renumber = ([a, b]: [number, number]): [number, number] => [remap[a], remap[b]];
    foldList = foldList.map((f) => ({ ...f, edge: renumber(f.edge), opposite: renumber(f.opposite) }));
    const count = points.length / 3, from = rest.length / 3;
    const openings = findOpenings(points, solid, garment);
    const sleeves = garment === 'top' || garment === 'coat' ? sleeveWeights(points, solid, openings) : new Float32Array(count);

    const pin = new Uint8Array(count).fill(1);
    for (const v of solid) pin[v] = 0;
    const [yMin, yMax] = yRange(points);
    const y = (v: number) => points[v * 3 + 1];
    const hold = (test: (y: number, v: number) => boolean) => {
      for (let v = 0; v < count; v++) if (test(y(v), v)) pin[v] = 1;
    };
    if (garment === 'bottom') {
      hold((h) => h >= yMax - 0.018);
      // A skirt hangs outside the boots. Pinning everything below the boot top freezes the
      // lower panel and buckles the fabric above it.
      if (boots && !SKIRT.test(part.name)) hold((h) => h <= yRange(boots)[1] - 0.015);
    } else if (garment === 'top' || garment === 'coat' || garment === 'waistcoat') {
      hold((h) => h >= yMax - (loose && garment === 'top' ? 0.012 : 0.02));
      if (spec?.holdNeck) {
        const edge = boundaryVertices(count, solid);
        hold((h, v) => Boolean(edge[v]) && h >= yMax - 0.055 * height && Math.abs(points[v * 3]) < 0.078 * height);
      }
      if (belt && !loose && garment === 'top') hold((h, v) => h >= belt[0] - 0.004 && h <= belt[1] + 0.004 && sleeves[v] < 0.5);
    } else if (garment === 'poncho' || (loose && garment === 'tabard')) {
      // Pin only the central neckline so the shoulders and upper arms round softly.
      hold((h, v) => h >= yMax - 0.022 && Math.abs(points[v * 3]) <= (garment === 'poncho' ? 0.13 : 0.09));
    } else if (loose && garment === 'apron') {
      // Neck and waist ties are separate pieces that hold nothing up. Keep them in place and
      // hang the apron itself from the top of its bib.
      const piece = pieces(count, solid);
      let low = 0;
      for (let v = 1; v < count; v++) if (y(v) < y(low)) low = v;
      let bib = -Infinity;
      for (let v = 0; v < count; v++) if (piece[v] === piece[low]) bib = Math.max(bib, y(v));
      hold((h, v) => piece[v] !== piece[low] || h >= bib - 0.02);
    } else {
      hold((h) => h >= yMax - 0.025);
    }
    if (garment === 'tabard' || garment === 'apron') {
      if (belt) hold((h) => h >= belt[0] - 0.008 && h <= belt[1] + 0.008);
    }

    // A plate hides the cloth beneath it. Hold that cloth still, so it cannot come through.
    const held = loose && plates && !overPlates(garment) ? coveredBy(points, solid, plates) : undefined;
    held?.forEach((h, v) => (pin[v] ||= h));
    for (const guard of guards) {
      const hold = heldBy(before, faces, guard);
      if (!hold) continue;
      const all = holds.get(part);
      holds.set(part, all ? all.map((h, v) => Math.max(h, hold[v])) : hold);
      hold.forEach((h, v) => {
        if (h < 1) return;
        pin[toSim[v]] = 1;
        points.set(before.subarray(v * 3, v * 3 + 3), toSim[v] * 3);
      });
    }

    // Hold a fitted bodice without hard pins, fading to nothing in the skirts.
    const tailored = garment === 'coat' || garment === 'waistcoat';
    // Spare cloth has to slide to fold. Held in place, it crumples into fine ripples instead.
    const stiffness = (options.bodiceSpring ?? (loose ? 0 : preset.bodiceSpring)) / 4 ** subdivisions;
    const springsBefore = springs.length;
    if (stiffness > 0 && garment !== 'cloak' && garment !== 'poncho') {
      const band = 0.022;
      let fade = Math.max(0.05, yMax - yMin) * clamp(options.bodiceFeather ?? 0.42, 0.05, 0.85);
      if (belt && (garment === 'top' || tailored)) fade = Math.max(band + 0.05, Math.min(fade, Math.max(0.08, yMax - belt[0])));
      for (let v = 0; v < count; v++) {
        const drop = yMax - y(v);
        if (pin[v] || drop <= band || drop >= fade) continue;
        const w = (1 - (drop - band) / Math.max(1e-4, fade - band)) ** 3;
        if (w >= 0.03) springs.push({ vertex: from + v, stiffness: stiffness * w });
      }
    }

    const tacksBefore = tacks.length;
    if (options.tackStiffness !== 0) {
      for (const t of spec?.tacks ?? []) {
        const a = toSim[t.vA], b = toSim[t.vB];
        if (a === b) continue;
        tacks.push({ ...closestOnEdges(points, solid, a, b), vertex: from + a, stiffness: t.stiffness * (options.tackStiffness ?? 1) });
        const last = tacks[tacks.length - 1];
        last.edge = [last.edge[0] + from, last.edge[1] + from];
      }
    }
    if (loose) cuts.push({ from: tris.length / 3, spare: cutSpare(points, solid, { garment, name: part.name, belt, sleeves, covered: named('coat').length > 0, held }, looseness) });
    edgeSum += meanEdge(points, solid) * solid.length;
    for (const v of points) rest.push(v);
    for (const v of solid) tris.push(v + from);
    for (const v of pin) pins.push(v);
    for (const f of foldList) folds.push({ ...f, edge: [f.edge[0] + from, f.edge[1] + from], opposite: [f.opposite[0] + from, f.opposite[1] + from] });
    garments.push({
      part, layer, before, tris: faces, subdivisions, toSim, sleeves, start: from, count,
      report: {
        name: part.name, garmentName: garment, layerOrder: layer, verts: part.vertCount, simVerts: count, tris: part.triCount,
        collapsedTriangles: (simFaces.length - solid.length) / 3, weldedSeams: weld.weldedSeams, blockedFoldWelds: weld.blockedFoldWelds,
        foldHinges: foldList.length, tacks: tacks.length - tacksBefore, bodiceSprings: springs.length - springsBefore,
        pinned: pin.reduce((n, v) => n + v, 0), subdivisions,
      },
    });
  }
  const clothVerts = rest.length / 3, clothFaces = tris.length / 3;
  const edge = edgeSum / Math.max(1, tris.length);

  // Loose cloth swings against the boots, so they join the solve as cloth that never moves. Armour often starts out touching the cloth and would trap it, so outerwear
  // meets it the way it meets the body.
  const bootTop = boots ? yRange(boots)[1] : -Infinity;
  const swings = garments.some((g) => (OVER_BOOTS.test(g.part.name) || g.part.garmentName === 'cloak') && yRange(g.before)[0] < bootTop + 0.12);
  if (loose) {
    for (const part of swings ? named('boots') : []) {
      const mesh = partMesh(scene, part);
      const weld = weldPatternMesh(mesh.points, mesh.tris);
      const from = rest.length / 3;
      for (const v of weld.simPositions) rest.push(v);
      for (const v of singleSheet(restTriangles(weld.simPositions, weld.simTriangles, 1e-9))) tris.push(v + from);
      for (let i = 0; i < weld.simPositions.length / 3; i++) pins.push(1);
    }
  }

  let armor: { points: Points; tris: Triangles } | null = null;
  if (loose && torsoPlates && garments.some((g) => overPlates(g.part.garmentName))) {
    const welded = weldSurface(scene.positions, Uint32Array.from(torso.flatMap((p) => [...partSlice(scene, p)])));
    // The plate pushes any cloth outward, so leave out faces beside a shirt that is free to move.
    const inner = garments.filter((g) => !overPlates(g.part.garmentName)).flatMap((g) => {
      const free: number[] = [];
      for (let v = 0; v < g.count; v++) if (!pins[g.start + v]) for (let c = 0; c < 3; c++) free.push(rest[(g.start + v) * 3 + c]);
      return free;
    });
    armor = { points: welded.points, tris: outerFaces(welded.points, welded.tris, body.points, Float32Array.from(inner)) };
  }

  const problem = {
    rest: Float32Array.from(rest),
    tris: Uint32Array.from(tris),
    pinned: Uint8Array.from(pins),
  };
  const spare = loose ? joinSpare(cuts, tris.length / 3, problem.rest, problem.tris) : null;
  // Long outerwear is still swinging when a tunic has settled.
  const long = garments.some((g) => g.part.garmentName === 'coat' || g.part.garmentName === 'cloak');
  // NeDO predicts each iteration with a network, whose errors add up to a steady push along world x that is no
  // force at all. At 12 iterations it swung a free skirt 9 cm aside, and a mirrored figure's skirt the same way.
  // Shorter steps need fewer iterations for the same firmness, and leave a quarter of that push.
  const rate = loose ? 300 : 150;
  const steps = options.steps ?? (loose ? (long ? 760 : 440) : 120), iterations = options.iterations ?? (loose ? 5 : 12);
  const contactRadius = loose ? Math.min(0.0045, 0.38 * edge) : 0.0045;
  const solved = await solveCloth({
    ...problem,
    start: loose ? nudge(problem.rest, vertexNormals(problem.rest, problem.tris), problem.pinned) : problem.rest,
    springs, folds, tacks, spare, body, plates: armor,
    flat: loose,
    material: { ...preset, bend: loose ? preset.looseBend : preset.bend },
    steps,
    ramp: Math.min(0.6 * rate, steps * 0.5),
    rate,
    iterations,
    damping: options.damping ?? (fabric === 'tailored' && !loose ? 3.2 : 2),
    strainDamping: options.strainDamping ?? (loose ? 0 : preset.strainDamping),
    contactRadius,
    queryRadius: loose ? Math.min(0.012, 1.1 * edge) : 0.012,
    filterRings: loose ? 2 : 1,
  }, context);

  // Measure the raw solve before the finishing passes hide anything.
  const surface = new SurfaceGrid(body.points, body.tris);
  let bodyDepth = 0;
  for (let v = 0; v < clothVerts; v++) {
    if (pins[v]) continue;
    const hit = surface.query(solved.points[v * 3], solved.points[v * 3 + 1], solved.points[v * 3 + 2]);
    if (hit) bodyDepth = Math.max(bodyDepth, -hit.distance);
  }

  const cut = garments.find((g) => g.part === legwear);
  if (cut && Number.isFinite(fork)) {
    const [from, to] = [cut.start, cut.start + cut.count];
    partLegs(solved.points.subarray(from * 3, to * 3), cut.tris.map((v) => cut.toSim[v]), problem.rest.subarray(from * 3, to * 3), fork, height, pins.slice(from, to));
  }

  const settled = new Map<Garment, Points>();
  for (const g of garments) {
    const name = g.part.garmentName;
    const points = new Float32Array(g.toSim.length * 3);
    g.toSim.forEach((s, i) => points.set(solved.points.subarray((g.start + s) * 3, (g.start + s) * 3 + 3), i * 3));
    if (!loose && fabric === 'tailored' && (name === 'top' || name === 'bottom' || name === 'coat' || name === 'waistcoat')) {
      // Keep hems and seams anchored so they stay crisp.
      const edges = boundaryVertices(points.length / 3, g.tris);
      relaxCreases(points, g.tris, edges.map((b, i) => (b || pins[g.start + g.toSim[i]] ? 0 : 1)));
    }
    if (hardware && !loose && OUTERWEAR.has(name)) clearHardware(points, g.tris, hardware);
    if (boots && !loose && OVER_BOOTS.test(g.part.name)) clearBootCuffs(points, boots);
    settled.set(g, points);
  }

  if (loose && beltPoints) for (const g of garments) {
    if (g.part.garmentName === 'top') drawUnder(settled.get(g)!, beltPoints, Uint8Array.from(g.toSim, (v) => (g.sleeves[v] > 0.2 ? 1 : 0)));
  }

  const clearance = Math.max(0.003, (options.layerClearanceMm ?? 7) / 1000);
  const ordered = [...garments].sort((a, b) => a.layer - b.layer);
  const under = (g: Garment) => ordered.filter((o) => o.layer < g.layer);
  const surfaceOf = (g: Garment) => contactSurface(settled.get(g)!, g.tris);
  const contacts = () => ordered.reduce(([count, worst], g) => {
    const inner = under(g);
    if (!inner.length) return [count, worst];
    const [n, w] = countLayerContacts(settled.get(g)!, g.tris, mergeSurfaces(inner.map(surfaceOf)), clearance * 0.65);
    return [count + n, Math.max(worst, w)];
  }, [0, 0]);
  const [contactsBefore, worstBefore] = contacts();

  // Draw the hidden upper trousers or skirt in under a top, from a little above the top's own hem.
  const tops = garments.filter((g) => g.part.garmentName === 'top');
  if (tops.length) {
    const ranges = tops.map((g) => yRange(settled.get(g)!));
    const hem = hemHeights(tops.flatMap((g) => {
      // Find the hem on the sewn mesh, whose only open edges are real ones. Cuffs can hang lower than it.
      const sewn = solved.points.subarray(g.start * 3, (g.start + g.count) * 3), faces: number[] = [];
      for (let t = 0; t < g.tris.length; t += 3) {
        const [a, b, c] = [g.toSim[g.tris[t]], g.toSim[g.tris[t + 1]], g.toSim[g.tris[t + 2]]];
        if (a !== b && b !== c && c !== a) faces.push(a, b, c);
      }
      return findOpenings(sewn, Uint32Array.from(faces), 'top').hems.map((v) => [sewn[v * 3], sewn[v * 3 + 1], sewn[v * 3 + 2]]);
    }), Math.min(...ranges.map((r) => r[0])));
    const to = Math.max(...ranges.map((r) => r[1]));
    for (const g of garments) {
      if (g.part.garmentName !== 'bottom') continue;
      const p = settled.get(g)!;
      for (let i = 0; i < p.length; i += 3) {
        if (p[i + 1] > to) continue;
        const r = Math.max(1e-6, Math.hypot(p[i], p[i + 2]));
        const scale = 1 - (0.006 * clamp((p[i + 1] - hem(p[i], p[i + 2]) - 0.015) / 0.045)) / r;
        p[i] *= scale;
        p[i + 2] *= scale;
      }
    }
  }
  const ride = (piece: ClothPart, g: Garment): Points => {
    const points = slice(scene.positions, piece.vertStart, piece.vertCount);
    followCap(points, g.tris, g.before, settled.get(g)!, 4);
    return points;
  };
  const piecesOf = (g: Garment) => scene.parts.filter((p) => p.vertCount && isTailoredPiece(p.name) && p.name.startsWith(`${g.part.name}.`));
  // The collar and flaps of a waistcoat lie under the coat too. Only their outsides count.
  const laidOn = (g: Garment): ContactSurface[] => (g.part.garmentName === 'waistcoat' ? piecesOf(g) : []).filter((p) => !/\.(buttons|lining)$/.test(p.name)).map((p) => {
    const top = contactSurface(ride(p, g), partMesh(scene, p).tris), cloth = surfaceOf(g), grid = new PointGrid(cloth.points), keep: number[] = [];
    for (let i = 0; i < top.points.length; i += 3) {
      const [hit] = grid.closest(top.points[i], top.points[i + 1], top.points[i + 2], 0.05);
      if (hit && [0, 1, 2].reduce((d, c) => d + top.normals[i + c] * cloth.normals[hit.id * 3 + c], 0) > 0.5) keep.push(i, i + 1, i + 2);
    }
    return { points: Float32Array.from(keep, (i) => top.points[i]), normals: Float32Array.from(keep, (i) => top.normals[i]) };
  });
  for (const g of ordered) {
    const inner = under(g);
    if (!inner.length) continue;
    const name = g.part.garmentName, points = settled.get(g)!;
    const surfaces: ContactSurface[] = inner.map(surfaceOf);
    if (name === 'waistcoat' || name === 'coat') {
      inner.forEach((i, k) => {
        if (i.part.garmentName === 'top') easeShoulderGap(points, surfaces[k].points, surfaces[k].normals, height, clearance, name === 'waistcoat');
      });
    }
    clearInnerLayers(points, g.tris, mergeSurfaces([...surfaces, ...inner.flatMap(laidOn)]), clearance, name === 'coat' || loose, 4 ** g.subdivisions);
  }
  if (loose && beltPoints) {
    // The belt goes on over the settled clothes, and a waistcoat or coat over the belt.
    const belted = garments.filter((g) => UNDER_BELT.has(g.part.garmentName)).map((g) => ({ points: settled.get(g)!, tris: g.tris }));
    // A strap can have points along its two rims only, and the coat would dip in between.
    let wrapped = wrapStrap(beltPoints, belted), faces: Triangles = Uint32Array.from(named('belt').flatMap((p, k, all) => {
      const from = all.slice(0, k).reduce((n, q) => n + q.vertCount, 0);
      return [...partMesh(scene, p).tris].map((v) => v + from);
    }));
    for (let n = 0; n < 3 && meanEdge(wrapped, faces) > 0.008; n++) {
      const finer = subdivide(wrapped.length / 3, faces);
      wrapped = subdividePoints(wrapped, finer.parents);
      faces = finer.tris;
    }
    for (const g of garments) if (OUTERWEAR.has(g.part.garmentName) || g.part.garmentName === 'waistcoat') clearHardware(settled.get(g)!, g.tris, wrapped, 0.004);
  }
  for (const g of guards.length ? garments : []) {
    const points = settled.get(g)!, hold = holds.get(g.part);
    hold?.forEach((h, v) => {
      for (let c = v * 3; h && c < v * 3 + 3; c++) points[c] += h * (g.before[c] - points[c]);
    });
    for (const guard of guards) if (!heldBy(g.before, g.tris, guard)) clearGuard(points, g.tris, guard, 0.006);
  }
  for (const g of garments) closeSeams(settled.get(g)!, g.toSim);
  const [contactsAfter, worstAfter] = contacts();

  const result: ClothSettleResult['garments'] = {};
  for (const g of garments) result[g.part.name] = { positions: settled.get(g)!, subdivisions: g.subdivisions };
  let caps = 0;
  for (const cap of named('garment_cap')) {
    const g = garments.find((x) => `${x.part.name}.cap` === cap.name);
    if (!g || !cap.vertCount) continue;
    const points = slice(scene.positions, cap.vertStart, cap.vertCount);
    followCap(points, g.tris, g.before, settled.get(g)!);
    result[cap.name] = { positions: points, subdivisions: 0 };
    caps++;
  }
  for (const g of garments) for (const piece of piecesOf(g)) result[piece.name] = { positions: ride(piece, g), subdivisions: 0 };

  const sum = (k: 'weldedSeams' | 'blockedFoldWelds') => garments.reduce((n, g) => n + g.report[k], 0);
  const mm = (v: number) => Number((v * 1000).toFixed(2));
  return {
    garments: result,
    report: {
      device: context.deviceName ?? 'WebGPU',
      solver: SOLVER,
      fit: loose ? 'loose' : 'fitted',
      fabric, looseness, steps, iterations, clothVerts, clothTris: clothFaces,
      meanEdgeMm: mm(edge),
      weldedSeams: sum('weldedSeams'),
      blockedFoldWelds: sum('blockedFoldWelds'),
      foldHinges: folds.length,
      tackConstraints: tacks.length,
      bodiceSprings: springs.length,
      layerPenetrationsBefore: contactsBefore,
      layerPenetrationsAfter: contactsAfter,
      layerMaxPenMmBefore: mm(worstBefore),
      layerMaxPenMmAfter: mm(worstAfter),
      edgeP99After: stretchP99(problem.rest, solved.points, problem.tris.subarray(0, clothFaces * 3)),
      bodyMaxDepthMm: mm(bodyDepth),
      droppedContacts: solved.droppedContacts,
      capsUpdated: caps,
      simSeconds: Number(solved.seconds.toFixed(2)),
      parts: garments.map((g) => g.report),
    },
  };
}

function partSlice(scene: ClothScene, part: ClothPart): Triangles {
  return scene.indices.slice(part.triStart * 3, (part.triStart + part.triCount) * 3);
}

/** A button holds the point under it, not the nearest mesh corner. */
function closestOnEdges(points: Points, tris: Triangles, a: number, b: number): Pick<ClothTack, 'edge' | 'ratio'> {
  let best = Infinity, edge: [number, number] = [b, b], ratio = 0;
  for (let t = 0; t < tris.length; t += 3) {
    const face = [tris[t], tris[t + 1], tris[t + 2]];
    if (!face.includes(b) || face.includes(a)) continue;
    for (let k = 0; k < 3; k++) {
      const i = face[k], j = face[(k + 1) % 3];
      let dd = 0, dp = 0;
      for (let c = 0; c < 3; c++) {
        const d = points[j * 3 + c] - points[i * 3 + c];
        dd += d * d;
        dp += d * (points[a * 3 + c] - points[i * 3 + c]);
      }
      const r = clamp(dp / Math.max(1e-12, dd));
      let distance = 0;
      for (let c = 0; c < 3; c++) distance += (points[a * 3 + c] - points[i * 3 + c] - r * (points[j * 3 + c] - points[i * 3 + c])) ** 2;
      if (distance < best) {
        best = distance;
        edge = [i, j];
        ratio = r;
      }
    }
  }
  return { edge, ratio };
}

/** One rest cut for the whole stack. Hardware after the garments keeps its own size. */
function joinSpare(cuts: { from: number; spare: Spare }[], faces: number, points: Points, tris: Triangles): Spare {
  const edges = new Float32Array(faces * 4), along = new Float32Array(faces).fill(1), around = new Float32Array(faces).fill(1);
  let covered = 0;
  for (const { from, spare } of cuts) {
    edges.set(spare.edges, from * 4);
    along.set(spare.along, from);
    around.set(spare.around, from);
    covered = from + spare.along.length;
  }
  for (let f = covered; f < faces; f++) {
    const [i, j, k] = tris.subarray(f * 3, f * 3 + 3);
    const a = [0, 1, 2].map((c) => points[j * 3 + c] - points[i * 3 + c]);
    const b = [0, 1, 2].map((c) => points[k * 3 + c] - points[i * 3 + c]);
    const l = Math.hypot(a[0], a[1], a[2]);
    const x = (a[0] * b[0] + a[1] * b[1] + a[2] * b[2]) / l;
    edges.set([l, 0, x, Math.sqrt(Math.max(0, b[0] ** 2 + b[1] ** 2 + b[2] ** 2 - x * x))], f * 4);
  }
  return { edges, along, around };
}

/** Bring UV copies of one sewn point back together after the finishing passes. */
function closeSeams(points: Points, toSim: Uint32Array): void {
  const sum = new Map<number, [number, number, number, number]>();
  toSim.forEach((s, i) => {
    const m = sum.get(s) ?? sum.set(s, [0, 0, 0, 0]).get(s)!;
    for (let c = 0; c < 3; c++) m[c] += points[i * 3 + c];
    m[3]++;
  });
  toSim.forEach((s, i) => {
    const m = sum.get(s)!;
    if (m[3] > 1) for (let c = 0; c < 3; c++) points[i * 3 + c] = m[c] / m[3];
  });
}

function stretchP99(before: Points, after: Points, tris: Triangles): number {
  const ratios: number[] = [];
  for (let t = 0; t < tris.length; t++) {
    const a = tris[t] * 3, b = tris[t % 3 === 2 ? t - 2 : t + 1] * 3;
    const l = (p: Points) => Math.hypot(p[a] - p[b], p[a + 1] - p[b + 1], p[a + 2] - p[b + 2]);
    ratios.push(l(after) / Math.max(1e-9, l(before)));
  }
  ratios.sort((a, b) => a - b);
  return Number((ratios[Math.floor(ratios.length * 0.99)] ?? 1).toFixed(4));
}
