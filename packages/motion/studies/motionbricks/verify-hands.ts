// Independent review of the reloaded body + pack. No contact targets,
// solver heights or predicted fingertip offsets enter the measurements.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { AnimationMixer, LoopOnce, Ray, Triangle, Vector3 as V, type SkinnedMesh } from 'three';
import { loadGlbAsset } from '../../src/pack-loader.ts';

const load = (path: string) => loadGlbAsset(new Uint8Array(readFileSync(path)).buffer);
const fps = 30;
const mm = (m: number) => Math.round(m * 10000) / 10;
const round = (n: number) => Math.round(n * 100) / 100;
function probe(mesh: SkinnedMesh) {
  const { skinIndex, position } = mesh.geometry.attributes;
  const indices = mesh.geometry.index!.array;
  const which = Array.from({ length: position.count }, (_, i) => mesh.skeleton.bones[skinIndex.getX(i)].name);
  const p = which.map(() => new V());
  const lap = which.map((n) => n.includes('thigh'));
  const hand = which.map((n) => /^(?:hand|(?:index|middle|ring|pinky|thumb|palm)_\d+)_[lr]$/.test(n));
  const palm = which.map((n) => n.startsWith('hand_'));
  const vertices = new Set<number>();
  const hands = ['l', 'r'].map((s) => {
    const points = [...new Set(indices)].filter((i) => hand[i] && which[i].endsWith(s));
    const edges = new Map<number, [number, number]>();
    for (let i = 0; i < indices.length; i += 3)
      for (let j = 0; j < 3; j++) {
        const a = indices[i + j],
          b = indices[i + ((j + 1) % 3)];
        if (hand[a] && hand[b] && which[a].endsWith(s) && which[b].endsWith(s))
          edges.set(Math.min(a, b) * position.count + Math.max(a, b), [a, b]);
      }
    for (const i of points) vertices.add(i);
    return { points, edges: [...edges.values()] };
  });
  const faces: { tri: Triangle; min: V; max: V }[] = [];
  const fingerFaces: [typeof faces, typeof faces] = [[], []];
  for (let i = 0; i < indices.length; i += 3) {
    const a = indices[i],
      b = indices[i + 1],
      c = indices[i + 2];
    if (hand[a] && hand[b] && hand[c]) {
      const side = which[a].endsWith('_l') ? 0 : 1;
      fingerFaces[side].push({ tri: new Triangle(p[a], p[b], p[c]), min: new V(), max: new V() });
    }
    if (lap[a] && lap[b] && lap[c]) {
      vertices.add(a);
      vertices.add(b);
      vertices.add(c);
      faces.push({ tri: new Triangle(p[a], p[b], p[c]), min: new V(), max: new V() });
    }
  }
  const grid = new Map<number, typeof faces>();
  const bin = (x: number) => Math.floor(x / 0.025);
  function refresh() {
    for (const i of vertices) mesh.getVertexPosition(i, p[i]);
    indexFaces(faces);
  }
  function indexFaces(target: typeof faces) {
    grid.clear();
    for (const f of target) {
      const {
        tri: { a, b, c },
        min,
        max,
      } = f;
      min.copy(a).min(b).min(c);
      max.copy(a).max(b).max(c);
      for (let x = bin(min.x); x <= bin(max.x); x++)
        for (let z = bin(min.z); z <= bin(max.z); z++) {
          const key = x * 1024 + z;
          const list = grid.get(key);
          if (list) list.push(f);
          else grid.set(key, [f]);
        }
    }
  }
  const ray = new Ray(),
    hit = new V();
  function intersects(a: V, b: V) {
    const len = a.distanceTo(b);
    if (len < 0.0004) return false;
    ray.origin.copy(a);
    ray.direction.subVectors(b, a).normalize();
    for (let x = bin(Math.min(a.x, b.x)); x <= bin(Math.max(a.x, b.x)); x++)
      for (let z = bin(Math.min(a.z, b.z)); z <= bin(Math.max(a.z, b.z)); z++) {
        const candidates = grid.get(x * 1024 + z);
        if (!candidates) continue;
        for (const { tri, min, max } of candidates) {
          if (
            (a.x < min.x && b.x < min.x) ||
            (a.x > max.x && b.x > max.x) ||
            (a.y < min.y && b.y < min.y) ||
            (a.y > max.y && b.y > max.y) ||
            (a.z < min.z && b.z < min.z) ||
            (a.z > max.z && b.z > max.z)
          )
            continue;
          if (ray.intersectTriangle(tri.a, tri.b, tri.c, false, hit)) {
            const d = a.distanceTo(hit);
            if (d > 0.0002 && d < len - 0.0002) return true;
          }
        }
      }
    return false;
  }
  function crossing(k: number) {
    let palmHit = false,
      digitHit = false;
    for (const [i, j] of hands[k].edges) {
      const strict = palm[i] && palm[j];
      if ((strict ? palmHit : digitHit) || !intersects(p[i], p[j])) continue;
      if (strict) palmHit = true;
      else digitHit = true;
      if (palmHit && digitHit) break;
    }
    return { palmHit, digitHit };
  }
  // Hands can overlap in the front view while remaining separated in
  // depth. Check both sets of edges against the opposite hand after lift.
  function otherHand(refreshHands: boolean) {
    const boxes = hands.map((h) => {
      const min = new V(Infinity, Infinity, Infinity),
        max = new V(-Infinity, -Infinity, -Infinity);
      for (const i of h.points) {
        if (refreshHands) mesh.getVertexPosition(i, p[i]);
        min.min(p[i]);
        max.max(p[i]);
      }
      return { min, max };
    });
    for (const axis of ['x', 'y', 'z'] as const) {
      if (boxes[0].min[axis] > boxes[1].max[axis] || boxes[1].min[axis] > boxes[0].max[axis]) return false;
    }
    for (let k = 0; k < 2; k++) {
      indexFaces(fingerFaces[1 - k]);
      if (hands[k].edges.some(([i, j]) => intersects(p[i], p[j]))) return true;
    }
    return false;
  }
  // Nearest unsigned vertex-to-triangle gaps. Track the SAME pair of
  // material points over time rather than swapping to a closer face.
  function distances(k: number) {
    let base = Infinity,
      tip = Infinity;
    let pair: (() => V) | undefined;
    for (const i of hands[k].points) {
      if (!palm[i] && !which[i].includes('_03_')) continue;
      const v = p[i];
      for (const { tri, min, max } of faces) {
        const d = palm[i] ? base : tip;
        if (
          v.x < min.x - d ||
          v.x > max.x + d ||
          v.y < min.y - d ||
          v.y > max.y + d ||
          v.z < min.z - d ||
          v.z > max.z + d
        )
          continue;
        const gap = tri.closestPointToPoint(v, hit).distanceTo(v);
        if (gap >= d) continue;
        if (!palm[i]) {
          tip = gap;
          continue;
        }
        base = gap;
        const w = tri.getBarycoord(hit, new V());
        if (w)
          pair = () =>
            v.clone().addScaledVector(tri.a, -w.x).addScaledVector(tri.b, -w.y).addScaledVector(tri.c, -w.z);
      }
    }
    const initial = pair?.();
    return { palmMm: mm(base), tipMm: mm(tip), drift: () => (initial ? mm(pair!().distanceTo(initial)) : NaN) };
  }
  return { refresh, crossing, distances, otherHand };
}
const [people, bank, ids = 'man,keeper,maid,woman', rate = '120', mode] = process.argv.slice(2);
const transitions = mode === 'transitions';
const entryFrames = transitions ? 60 : 24,
  exitFrames = transitions ? 66 : 19;
const report = [];
for (const id of ids.split(',')) {
  const {
    scene,
    skinnedMeshes: [mesh],
  } = await load(resolve(people, id + '.glb'));
  const { animations } = await load(resolve(bank, id + '.motions.glb'));
  const rows = JSON.parse(readFileSync(resolve(bank, id + '.motions.marks.json'), 'utf8')).clips;
  const skin = probe(mesh);
  for (const clip of animations) {
    const events = rows.find((r: { name: string }) => r.name === clip.name).events;
    const at = (name: string) => Math.round(events.find((e: { name: string }) => e.name === name).time * fps);
    const start = at('seated'),
      end = at('lean');
    const mixer = new AnimationMixer(scene);
    const action = mixer.clipAction(clip).setLoop(LoopOnce, 1);
    action.clampWhenFinished = true;
    action.play();
    const sides = ['l', 'r'].map((side) => {
      const wrist = mesh.skeleton.getBoneByName('hand_' + side)!;
      const joints = mesh.skeleton.bones.filter(
        (b) => /^(index|middle|ring|pinky|thumb)_/.test(b.name) && b.name.endsWith(side),
      );
      const rotations = [wrist, ...joints].map((b) => b.quaternion.clone());
      const path: V[] = [];
      const result = {
        id,
        clip: clip.name,
        side,
        samples: [] as { frame: number; palmHit: boolean; digitHit: boolean; palmMm: number; tipMm: number }[],
        checked: 0,
        palmFrames: [] as number[],
        digitFrames: [] as number[],
        otherHandFrames: [] as number[],
        driftMm: 0,
        wristStepDeg: 0,
        fingerStepDeg: 0,
        wristAccel: 0,
        peakFrame: 0,
      };
      function track(i: number) {
        [wrist, ...joints].forEach((b, j) => {
          const q = b.quaternion.clone().normalize();
          const key = j === 0 ? 'wristStepDeg' : 'fingerStepDeg';
          if (i > 0) result[key] = Math.max(result[key], round((rotations[j].angleTo(q) * 180) / Math.PI));
          rotations[j].copy(q);
        });
        path.push(wrist.getWorldPosition(new V()));
        if (i >= start - entryFrames && i <= end + exitFrames && i >= 2) {
          const a =
            path[i]
              .clone()
              .addScaledVector(path[i - 1], -2)
              .add(path[i - 2])
              .length() *
            fps *
            fps;
          if (round(a) > result.wristAccel) {
            result.wristAccel = round(a);
            result.peakFrame = i - 1;
          }
        }
      }
      return { result, track, drift: (): number => 0 };
    });
    const sampleFrames = transitions ? [] : Array.from({ length: 5 }, (_, j) => start + ((end - start) * j) / 4);
    const frames = new Set(Array.from({ length: Math.round(clip.duration * fps) + 1 }, (_, i) => i));
    // Keep velocity and acceleration on the original 30 Hz clock. Also
    // probe sub-frame skin between exported keys throughout the rest.
    const substeps = Math.max(1, Math.round(Number(rate) / fps));
    for (let i = (start - entryFrames) * substeps; i <= (end + Math.max(exitFrames, 36)) * substeps; i++)
      frames.add(i / substeps);
    for (const i of sampleFrames) frames.add(i);
    for (const i of [...frames].sort((a, b) => a - b)) {
      mixer.setTime(i / fps);
      scene.updateMatrixWorld(true);
      if (Number.isInteger(i)) for (const s of sides) s.track(i);
      if (i < start - entryFrames || i > end + Math.max(exitFrames, 36)) continue;
      // Held-object actions intentionally leave the lap. In transition
      // mode only inspect approach-to-seat and release-to-stand contacts.
      if (transitions && i > start && i < end) continue;
      if (i > end + exitFrames) {
        if (skin.otherHand(true)) for (const s of sides) s.result.otherHandFrames.push(i);
        continue;
      }
      skin.refresh();
      for (const [k, s] of sides.entries()) {
        const hit = skin.crossing(k);
        const r = s.result;
        r.checked++;
        if (hit.palmHit) r.palmFrames.push(i);
        if (hit.digitHit) r.digitFrames.push(i);
        if (sampleFrames.includes(i)) {
          const { palmMm, tipMm, drift } = skin.distances(k);
          r.samples.push({ frame: i, ...hit, palmMm, tipMm });
          if (i === start) s.drift = drift;
        }
        if (!transitions && i >= start && i <= end) r.driftMm = Math.max(r.driftMm, s.drift());
      }
      if (i >= end && skin.otherHand(false)) for (const s of sides) s.result.otherHandFrames.push(i);
    }
    report.push(...sides.map((s) => s.result));
    mixer.stopAllAction();
  }
  console.error(id, animations.length, 'clips');
}
process.stdout.write(JSON.stringify(report, null, 2) + '\n');
