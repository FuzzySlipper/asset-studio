/**
 * Offline extractor for the MPFB2 (CC0) + MeshTailor (MIT) morph kernel.
 *
 * Reads the MPFB2 base mesh and `.target.gz` morph targets plus the MeshTailor
 * game skeleton, and writes the intermediate `mpfb-*.json` files that
 * `pack-mpfb-data.mjs` turns into `.aspack` containers. Which upstream targets
 * ship, and under what ids, is decided by `detailSpecs` below.
 *
 * Usage (Node 23.6+ runs the TypeScript directly):
 *   node scripts/extract-mpfb-kernel.ts --mpfb <mpfb2/src/mpfb/data> [--meshtailor <dir>] [--out <json-dir>]
 *
 * `--mpfb` falls back to MPFB2_DATA_DIR. `--meshtailor` falls back to MESHTAILOR_DIR,
 * then to `packages/parahuman-data/sources/meshtailor`.
 * `--out` defaults to `.mpfb-json/` in this package (gitignored).
 */
import { gunzipSync, unzlibSync, zlibSync } from 'fflate';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const N_SKIN = 13380;
const UNIT = 5e-5; // 0.05 mm quantization for int16 sparse deltas

interface SparseTarget {
  idx: Uint16Array;
  d: Int16Array;
  maxMm: number;
}

interface ManifestTarget {
  id: string;
  group: 'macro' | 'breast-macro' | 'detail';
  sources: string[];
  license: 'CC0-1.0';
  vertices: number;
  maxDisplacementMm: number;
}

function packTyped(arr: ArrayBufferView): string {
  const bytes = new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength);
  return Buffer.from(zlibSync(bytes, { level: 9 })).toString('base64');
}

function parseTargetGz(filePath: string): Map<number, [number, number, number]> {
  const gz = readFileSync(filePath);
  const text = new TextDecoder().decode(gunzipSync(new Uint8Array(gz.buffer, gz.byteOffset, gz.byteLength)));
  const out = new Map<number, [number, number, number]>();
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const parts = line.split(/\s+/);
    if (parts.length < 4) continue;
    const idx = Number.parseInt(parts[0], 10);
    if (idx < 0 || idx >= N_SKIN) continue;
    // MPFB2 target offsets are in decimetres -> metres
    const dx = Number.parseFloat(parts[1]) * 0.1;
    const dy = Number.parseFloat(parts[2]) * 0.1;
    const dz = Number.parseFloat(parts[3]) * 0.1;
    out.set(idx, [dx, dy, dz]);
  }
  return out;
}

function mergeTargetMaps(
  maps: Array<{ map: Map<number, [number, number, number]>; scale: number }>,
): Map<number, [number, number, number]> {
  const acc = new Map<number, [number, number, number]>();
  for (const { map, scale } of maps) {
    for (const [idx, [dx, dy, dz]] of map) {
      const cur = acc.get(idx);
      if (cur) {
        cur[0] += dx * scale;
        cur[1] += dy * scale;
        cur[2] += dz * scale;
      } else {
        acc.set(idx, [dx * scale, dy * scale, dz * scale]);
      }
    }
  }
  return acc;
}

function quantizeTarget(name: string, map: Map<number, [number, number, number]>): SparseTarget {
  const keys = [...map.keys()].sort((a, b) => a - b);
  const idxList: number[] = [];
  const dList: number[] = [];
  let maxAbs = 0;
  for (const k of keys) {
    const [dx, dy, dz] = map.get(k)!;
    const qx = Math.round(dx / UNIT);
    const qy = Math.round(dy / UNIT);
    const qz = Math.round(dz / UNIT);
    if (qx === 0 && qy === 0 && qz === 0) continue;
    if (Math.abs(qx) >= 32767 || Math.abs(qy) >= 32767 || Math.abs(qz) >= 32767) {
      throw new Error(`target ${name} exceeds int16 range at vertex ${k}: (${dx}, ${dy}, ${dz})`);
    }
    idxList.push(k);
    dList.push(qx, qy, qz);
    const mag = Math.hypot(dx, dy, dz);
    if (mag > maxAbs) maxAbs = mag;
  }
  return {
    idx: Uint16Array.from(idxList),
    d: Int16Array.from(dList),
    maxMm: Number((maxAbs * 1000).toFixed(2)),
  };
}

function concatUint16(parts: Uint16Array[]): Uint16Array {
  const total = parts.reduce((sum, a) => sum + a.length, 0);
  const out = new Uint16Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

function concatInt16(parts: Int16Array[]): Int16Array {
  const total = parts.reduce((sum, a) => sum + a.length, 0);
  const out = new Int16Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

interface ParsedBaseObj {
  skinPos: Float32Array;
  uvMap: Uint16Array;
  uv: Float32Array;
  tri: Uint16Array;
  skinTri: Uint16Array;
  jointCenters: Record<string, [number, number, number]>;
  eyeL: { center: [number, number, number]; radius: number; anchors: number[]; offset: [number, number, number] };
  eyeR: { center: [number, number, number]; radius: number; anchors: number[]; offset: [number, number, number] };
}

function parseBaseObj(baseObjPath: string, vgroupsPath: string): ParsedBaseObj {
  const text = readFileSync(baseObjPath, 'utf8');
  const allV: [number, number, number][] = [];
  const allVT: [number, number][] = [];
  const bodyFaces: [number, number][][] = [];
  let group = '';

  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith('v ')) {
      const p = line.split(/\s+/);
      allV.push([Number(p[1]) * 0.1, Number(p[2]) * 0.1, Number(p[3]) * 0.1]);
    } else if (line.startsWith('vt ')) {
      const p = line.split(/\s+/);
      allVT.push([Number(p[1]), Number(p[2])]);
    } else if (line.startsWith('g ')) {
      group = line.slice(2).trim();
    } else if (line.startsWith('f ') && group === 'body') {
      const toks = line.split(/\s+/).slice(1);
      const face: [number, number][] = toks.map((t) => {
        const [vs, vts] = t.split('/');
        return [Number(vs) - 1, Number(vts) - 1];
      });
      bodyFaces.push(face);
    }
  }

  if (allV.length < N_SKIN) throw new Error(`Expected >= ${N_SKIN} vertices in base.obj, found ${allV.length}`);
  const skinPos = new Float32Array(N_SKIN * 3);
  for (let i = 0; i < N_SKIN; i++) {
    skinPos[i * 3] = allV[i][0];
    skinPos[i * 3 + 1] = allV[i][1];
    skinPos[i * 3 + 2] = allV[i][2];
  }

  // Build UV-preserving render vertices: unique (skinVertex, vtIndex) pairs
  const pairToRender = new Map<string, number>();
  const uvMapList: number[] = [];
  const uvList: number[] = [];
  const triList: number[] = [];
  const skinTriList: number[] = [];

  const getRenderIndex = (vi: number, vti: number): number => {
    const key = `${vi}:${vti}`;
    const existing = pairToRender.get(key);
    if (existing !== undefined) return existing;
    const id = uvMapList.length;
    pairToRender.set(key, id);
    uvMapList.push(vi);
    const uvPair = allVT[vti] ?? [0, 0];
    uvList.push(uvPair[0], uvPair[1]);
    return id;
  };

  for (const face of bodyFaces) {
    if (face.length < 3) continue;
    const [v0, vt0] = face[0];
    const r0 = getRenderIndex(v0, vt0);
    for (let k = 1; k + 1 < face.length; k++) {
      const [v1, vt1] = face[k];
      const [v2, vt2] = face[k + 1];
      const r1 = getRenderIndex(v1, vt1);
      const r2 = getRenderIndex(v2, vt2);
      triList.push(r0, r1, r2);
      skinTriList.push(v0, v1, v2);
    }
  }

  // Extract joint cube centers & eye socket anchors from basemesh_vertex_groups.json
  const vgroups = JSON.parse(readFileSync(vgroupsPath, 'utf8')) as Record<string, [number, number][]>;
  const expandRange = (ranges: [number, number][]): number[] => {
    const out: number[] = [];
    for (const [lo, hi] of ranges) for (let i = lo; i <= hi; i++) out.push(i);
    return out;
  };
  const centroidOf = (indices: number[]): [number, number, number] => {
    let x = 0, y = 0, z = 0;
    for (const i of indices) {
      x += allV[i][0];
      y += allV[i][1];
      z += allV[i][2];
    }
    const n = Math.max(1, indices.length);
    return [x / n, y / n, z / n];
  };

  const jointCenters: Record<string, [number, number, number]> = {};
  for (const [name, ranges] of Object.entries(vgroups)) {
    if (name.startsWith('joint-')) {
      jointCenters[name] = centroidOf(expandRange(ranges));
    }
  }

  const buildEyeAnchor = (helperName: string) => {
    const eyeIdx = expandRange(vgroups[helperName]);
    const center = centroidOf(eyeIdx);
    let rSum = 0;
    for (const i of eyeIdx) {
      rSum += Math.hypot(allV[i][0] - center[0], allV[i][1] - center[1], allV[i][2] - center[2]);
    }
    const radius = rSum / Math.max(1, eyeIdx.length);
    // Find the 16 closest skin vertices (0..N_SKIN-1) around the eye socket
    const dists: Array<[number, number]> = [];
    for (let i = 0; i < N_SKIN; i++) {
      const d = Math.hypot(allV[i][0] - center[0], allV[i][1] - center[1], allV[i][2] - center[2]);
      dists.push([d, i]);
    }
    dists.sort((a, b) => a[0] - b[0]);
    const anchors = dists.slice(0, 16).map((e) => e[1]);
    const ac = centroidOf(anchors);
    const offset: [number, number, number] = [
      Number((center[0] - ac[0]).toFixed(6)),
      Number((center[1] - ac[1]).toFixed(6)),
      Number((center[2] - ac[2]).toFixed(6)),
    ];
    return {
      center: center.map((v) => Number(v.toFixed(6))) as [number, number, number],
      radius: Number(radius.toFixed(6)),
      anchors,
      offset,
    };
  };

  return {
    skinPos,
    uvMap: Uint16Array.from(uvMapList),
    uv: Float32Array.from(uvList),
    tri: Uint16Array.from(triList),
    skinTri: Uint16Array.from(skinTriList),
    jointCenters,
    eyeL: buildEyeAnchor('helper-l-eye'),
    eyeR: buildEyeAnchor('helper-r-eye'),
  };
}

function nearestSkinVerts(skinPos: Float32Array, target: [number, number, number], count = 8): number[] {
  const best: Array<[number, number]> = [];
  for (let i = 0; i < N_SKIN; i++) {
    const dx = skinPos[i * 3] - target[0];
    const dy = skinPos[i * 3 + 1] - target[1];
    const dz = skinPos[i * 3 + 2] - target[2];
    const d2 = dx * dx + dy * dy + dz * dz;
    if (best.length < count || d2 < best[best.length - 1][0]) {
      best.push([d2, i]);
      best.sort((a, b) => a[0] - b[0]);
      if (best.length > count) best.pop();
    }
  }
  return best.map((e) => e[1]);
}

function argValue(flag: string, fallback: string): string {
  const i = process.argv.indexOf(flag);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

function requiredDir(flag: string, envName: string, what: string, fallback = ''): string {
  const value = argValue(flag, process.env[envName] ?? fallback);
  if (!value) {
    console.error(`Missing ${what}: pass ${flag} <dir> or set ${envName}.`);
    process.exit(1);
  }
  const dir = resolve(value);
  if (!existsSync(dir)) {
    console.error(`${what} not found at ${dir}`);
    process.exit(1);
  }
  return dir;
}

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const sourcesRoot = resolve(packageRoot, '..', 'parahuman-data', 'sources');

function main() {
  const mpfbRoot = requiredDir('--mpfb', 'MPFB2_DATA_DIR', 'MPFB2 data directory (mpfb2/src/mpfb/data)');
  const mtRoot = requiredDir(
    '--meshtailor',
    'MESHTAILOR_DIR',
    'MeshTailor directory (game_skeleton.js, skeleton_rules.json)',
    join(sourcesRoot, 'meshtailor'),
  );
  const outDir = resolve(argValue('--out', join(packageRoot, '.mpfb-json')));
  mkdirSync(outDir, { recursive: true });

  console.log(`Packing MPFB2 from: ${mpfbRoot}`);
  console.log(`Packing MeshTailor skeleton from: ${mtRoot}`);

  // 1. Parse base.obj + UVs + eye anchors
  const base = parseBaseObj(
    join(mpfbRoot, '3dobjs/base.obj'),
    join(mpfbRoot, 'mesh_metadata/basemesh_vertex_groups.json'),
  );
  console.log(
    `Base mesh: ${N_SKIN} skin verts, ${base.uvMap.length} UV-split verts, ${base.tri.length / 3} tris`,
  );

  // 2. Pack Macro targets (universal + race + height + proportions)
  const manifestTargets: ManifestTarget[] = [];

  const macroEntries: [string, number][] = [];
  const macroIdxParts: Uint16Array[] = [];
  const macroDParts: Int16Array[] = [];
  const addMacro = (id: string, sources: string[], map: Map<number, [number, number, number]>) => {
    const q = quantizeTarget(id, map);
    macroEntries.push([id, q.idx.length]);
    macroIdxParts.push(q.idx);
    macroDParts.push(q.d);
    manifestTargets.push({
      id,
      group: 'macro',
      sources,
      license: 'CC0-1.0',
      vertices: q.idx.length,
      maxDisplacementMm: q.maxMm,
    });
  };

  const genders = ['female', 'male'] as const;
  const ages = ['child', 'young', 'old'] as const;
  const muscles = ['minmuscle', 'averagemuscle', 'maxmuscle'] as const;
  const weights = ['minweight', 'averageweight', 'maxweight'] as const;
  const heights = ['minheight', 'maxheight'] as const;
  const props = ['idealproportions', 'uncommonproportions'] as const;

  for (const g of genders) {
    for (const ag of ages) {
      const raceFiles = ['african', 'asian', 'caucasian'].map((r) => `macrodetails/${r}-${g}-${ag}.target.gz`);
      const mergedRace = mergeTargetMaps(
        raceFiles.map((f) => ({ map: parseTargetGz(join(mpfbRoot, 'targets', f)), scale: 1 / 3 })),
      );
      addMacro(`race-${g}-${ag}`, raceFiles, mergedRace);

      for (const m of muscles) {
        for (const w of weights) {
          const uFile = `macrodetails/universal-${g}-${ag}-${m}-${w}.target.gz`;
          addMacro(`universal-${g}-${ag}-${m}-${w}`, [uFile], parseTargetGz(join(mpfbRoot, 'targets', uFile)));

          for (const h of heights) {
            const hFile = `macrodetails/height/${g}-${ag}-${m}-${w}-${h}.target.gz`;
            addMacro(`height-${g}-${ag}-${m}-${w}-${h}`, [hFile], parseTargetGz(join(mpfbRoot, 'targets', hFile)));
          }
          for (const pr of props) {
            const pFile = `macrodetails/proportions/${g}-${ag}-${m}-${w}-${pr}.target.gz`;
            addMacro(
              `proportions-${g}-${ag}-${m}-${w}-${pr}`,
              [pFile],
              parseTargetGz(join(mpfbRoot, 'targets', pFile)),
            );
          }
        }
      }
    }
  }

  // 3. Pack Breast macro grid (young/old) + Curated local anatomical & facial detail targets
  const detailEntries: [string, number][] = [];
  const detailIdxParts: Uint16Array[] = [];
  const detailDParts: Int16Array[] = [];
  const addDetail = (
    id: string,
    group: 'breast-macro' | 'detail',
    sources: string[],
    map: Map<number, [number, number, number]>,
  ) => {
    const q = quantizeTarget(id, map);
    detailEntries.push([id, q.idx.length]);
    detailIdxParts.push(q.idx);
    detailDParts.push(q.d);
    manifestTargets.push({
      id,
      group,
      sources,
      license: 'CC0-1.0',
      vertices: q.idx.length,
      maxDisplacementMm: q.maxMm,
    });
  };

  // Macro-conditioned breast cup x firmness (young + old)
  const cups = ['mincup', 'averagecup', 'maxcup'] as const;
  const firms = ['minfirmness', 'averagefirmness', 'maxfirmness'] as const;
  let refBreastMap: Map<number, [number, number, number]> | null = null;
  for (const ag of ['young', 'old'] as const) {
    for (const m of muscles) {
      for (const w of weights) {
        for (const cup of cups) {
          for (const firm of firms) {
            if (cup === 'averagecup' && firm === 'averagefirmness') continue;
            const file = `breast/female-${ag}-${m}-${w}-${cup}-${firm}.target.gz`;
            const map = parseTargetGz(join(mpfbRoot, 'targets', file));
            if (ag === 'young' && m === 'averagemuscle' && w === 'averageweight' && cup === 'maxcup' && firm === 'maxfirmness') {
              refBreastMap = map;
            }
            addDetail(`breast-${ag}-${m}-${w}-${cup}-${firm}`, 'breast-macro', [file], map);
          }
        }
      }
    }
  }

  // Spec helpers: `{s}` in a stem expands to the l- and r- files, which are merged into one target.
  const sides = (stems: string[]): string[] =>
    stems.flatMap((stem) => ['l', 'r'].map((s) => `${stem.replace('{s}', s)}.target.gz`));
  const single = (id: string, stem: string): Array<[string, string[]]> => [
    [`${id}.decr`, [`${stem}-decr.target.gz`]],
    [`${id}.incr`, [`${stem}-incr.target.gz`]],
  ];
  const bilateral = (id: string, stem: string): Array<[string, string[]]> => [
    [`${id}.decr`, sides([`${stem}-decr`])],
    [`${id}.incr`, sides([`${stem}-incr`])],
  ];

  // Curated local anatomical & facial detail targets (pairs merged when bilateral l-/r-)
  const detailSpecs: Array<[string, string[]]> = [
    // Local breast shaping
    ['breast.dist.decr', ['breast/breast-dist-decr.target.gz']],
    ['breast.dist.incr', ['breast/breast-dist-incr.target.gz']],
    ['breast.point.decr', ['breast/breast-point-decr.target.gz']],
    ['breast.point.incr', ['breast/breast-point-incr.target.gz']],
    ['breast.lift.down', ['breast/breast-trans-down.target.gz']],
    ['breast.lift.up', ['breast/breast-trans-up.target.gz']],
    ['breast.volumeVert.down', ['breast/breast-volume-vert-down.target.gz']],
    ['breast.volumeVert.up', ['breast/breast-volume-vert-up.target.gz']],
    ['breast.nipplePoint.decr', ['breast/nipple-point-decr.target.gz']],
    ['breast.nipplePoint.incr', ['breast/nipple-point-incr.target.gz']],

    // Torso & Heroic build
    ['torso.shoulderWidth.decr', ['torso/measure-shoulder-dist-decr.target.gz']],
    ['torso.shoulderWidth.incr', ['torso/measure-shoulder-dist-incr.target.gz']],
    ['torso.chestWidth.decr', ['torso/torso-scale-horiz-decr.target.gz']],
    ['torso.chestWidth.incr', ['torso/torso-scale-horiz-incr.target.gz']],
    ['torso.chestDepth.decr', ['torso/torso-scale-depth-decr.target.gz']],
    ['torso.chestDepth.incr', ['torso/torso-scale-depth-incr.target.gz']],
    ['torso.pectorals.decr', ['torso/torso-muscle-pectoral-decr.target.gz']],
    ['torso.pectorals.incr', ['torso/torso-muscle-pectoral-incr.target.gz']],
    ['torso.lats.decr', ['torso/torso-muscle-dorsi-decr.target.gz']],
    ['torso.lats.incr', ['torso/torso-muscle-dorsi-incr.target.gz']],
    ['torso.vShape.decr', ['torso/torso-vshape-decr.target.gz']],
    ['torso.vShape.incr', ['torso/torso-vshape-incr.target.gz']],
    ['torso.waistWidth.decr', ['torso/measure-waist-circ-decr.target.gz']],
    ['torso.waistWidth.incr', ['torso/measure-waist-circ-incr.target.gz']],
    ['torso.hipWidth.decr', ['hip/hip-scale-horiz-decr.target.gz']],
    ['torso.hipWidth.incr', ['hip/hip-scale-horiz-incr.target.gz']],
    ['torso.hipDepth.decr', ['hip/hip-scale-depth-decr.target.gz']],
    ['torso.hipDepth.incr', ['hip/hip-scale-depth-incr.target.gz']],
    ['torso.hipCirc.decr', ['torso/measure-hips-circ-decr.target.gz']],
    ['torso.hipCirc.incr', ['torso/measure-hips-circ-incr.target.gz']],
    ['torso.length.decr', ['torso/torso-scale-vert-decr.target.gz']],
    ['torso.length.incr', ['torso/torso-scale-vert-incr.target.gz']],
    ['torso.belly.decr', ['stomach/stomach-pregnant-decr.target.gz']],
    ['torso.belly.incr', ['stomach/stomach-pregnant-incr.target.gz']],
    ['torso.stomachTone.decr', ['stomach/stomach-tone-decr.target.gz']],
    ['torso.stomachTone.incr', ['stomach/stomach-tone-incr.target.gz']],
    ['torso.glutes.decr', ['buttocks/buttocks-volume-decr.target.gz']],
    ['torso.glutes.incr', ['buttocks/buttocks-volume-incr.target.gz']],
    ['neck.girth.decr', ['neck/measure-neck-circ-decr.target.gz']],
    ['neck.girth.incr', ['neck/measure-neck-circ-incr.target.gz']],

    // Arms & Shoulders (symmetric merged)
    ['arm.deltoid.decr', ['arms/l-upperarm-shoulder-muscle-decr.target.gz', 'arms/r-upperarm-shoulder-muscle-decr.target.gz']],
    ['arm.deltoid.incr', ['arms/l-upperarm-shoulder-muscle-incr.target.gz', 'arms/r-upperarm-shoulder-muscle-incr.target.gz']],
    ['arm.upperMuscle.decr', ['arms/l-upperarm-muscle-decr.target.gz', 'arms/r-upperarm-muscle-decr.target.gz']],
    ['arm.upperMuscle.incr', ['arms/l-upperarm-muscle-incr.target.gz', 'arms/r-upperarm-muscle-incr.target.gz']],
    ['arm.lowerMuscle.decr', ['arms/l-lowerarm-muscle-decr.target.gz', 'arms/r-lowerarm-muscle-decr.target.gz']],
    ['arm.lowerMuscle.incr', ['arms/l-lowerarm-muscle-incr.target.gz', 'arms/r-lowerarm-muscle-incr.target.gz']],
    ['arm.girth.decr', ['arms/measure-upperarm-circ-decr.target.gz']],
    ['arm.girth.incr', ['arms/measure-upperarm-circ-incr.target.gz']],
    ['arm.length.decr', ['arms/measure-upperarm-length-decr.target.gz', 'arms/measure-lowerarm-length-decr.target.gz']],
    ['arm.length.incr', ['arms/measure-upperarm-length-incr.target.gz', 'arms/measure-lowerarm-length-incr.target.gz']],

    // Legs (symmetric merged)
    ['leg.upperMuscle.decr', ['legs/l-upperleg-muscle-decr.target.gz', 'legs/r-upperleg-muscle-decr.target.gz']],
    ['leg.upperMuscle.incr', ['legs/l-upperleg-muscle-incr.target.gz', 'legs/r-upperleg-muscle-incr.target.gz']],
    ['leg.lowerMuscle.decr', ['legs/l-lowerleg-muscle-decr.target.gz', 'legs/r-lowerleg-muscle-decr.target.gz']],
    ['leg.lowerMuscle.incr', ['legs/l-lowerleg-muscle-incr.target.gz', 'legs/r-lowerleg-muscle-incr.target.gz']],
    ['leg.girth.decr', ['legs/measure-thigh-circ-decr.target.gz', 'legs/measure-calf-circ-decr.target.gz']],
    ['leg.girth.incr', ['legs/measure-thigh-circ-incr.target.gz', 'legs/measure-calf-circ-incr.target.gz']],
    ['leg.length.decr', ['legs/upperlegs-height-decr.target.gz', 'legs/lowerlegs-height-decr.target.gz']],
    ['leg.length.incr', ['legs/upperlegs-height-incr.target.gz', 'legs/lowerlegs-height-incr.target.gz']],

    // Head & Face
    ['head.width.decr', ['head/head-scale-horiz-decr.target.gz']],
    ['head.width.incr', ['head/head-scale-horiz-incr.target.gz']],
    ['head.height.decr', ['head/head-scale-vert-decr.target.gz']],
    ['head.height.incr', ['head/head-scale-vert-incr.target.gz']],
    ['head.depth.decr', ['head/head-scale-depth-decr.target.gz']],
    ['head.depth.incr', ['head/head-scale-depth-incr.target.gz']],
    ['head.jawWidth.decr', ['chin/chin-width-decr.target.gz', 'head/head-angle-in.target.gz']],
    ['head.jawWidth.incr', ['chin/chin-width-incr.target.gz', 'head/head-angle-out.target.gz']],
    ['head.chin.decr', ['chin/chin-prominent-decr.target.gz']],
    ['head.chin.incr', ['chin/chin-prominent-incr.target.gz']],
    ['head.cheekbones.decr', ['cheek/l-cheek-bones-decr.target.gz', 'cheek/r-cheek-bones-decr.target.gz']],
    ['head.cheekbones.incr', ['cheek/l-cheek-bones-incr.target.gz', 'cheek/r-cheek-bones-incr.target.gz']],
    ['head.brow.decr', ['forehead/forehead-trans-backward.target.gz']],
    ['head.brow.incr', ['forehead/forehead-trans-forward.target.gz']],
    ['head.noseWidth.decr', ['nose/nose-scale-horiz-decr.target.gz']],
    ['head.noseWidth.incr', ['nose/nose-scale-horiz-incr.target.gz']],
    ['head.noseLength.decr', ['nose/nose-scale-vert-decr.target.gz']],
    ['head.noseLength.incr', ['nose/nose-scale-vert-incr.target.gz']],
    ['head.noseTip.down', ['nose/nose-point-down.target.gz']],
    ['head.noseTip.up', ['nose/nose-point-up.target.gz']],
    ['head.eyeSize.decr', ['eyes/l-eye-scale-decr.target.gz', 'eyes/r-eye-scale-decr.target.gz']],
    ['head.eyeSize.incr', ['eyes/l-eye-scale-incr.target.gz', 'eyes/r-eye-scale-incr.target.gz']],
    ['head.eyeSpacing.in', ['eyes/l-eye-trans-in.target.gz', 'eyes/r-eye-trans-in.target.gz']],
    ['head.eyeSpacing.out', ['eyes/l-eye-trans-out.target.gz', 'eyes/r-eye-trans-out.target.gz']],
    ['head.eyeTilt.down', ['eyes/l-eye-corner2-down.target.gz', 'eyes/r-eye-corner2-down.target.gz']],
    ['head.eyeTilt.up', ['eyes/l-eye-corner2-up.target.gz', 'eyes/r-eye-corner2-up.target.gz']],
    ['head.mouthWidth.decr', ['mouth/mouth-scale-horiz-decr.target.gz']],
    ['head.mouthWidth.incr', ['mouth/mouth-scale-horiz-incr.target.gz']],
    ['head.lipThickness.decr', ['mouth/mouth-upperlip-volume-decr.target.gz', 'mouth/mouth-lowerlip-volume-decr.target.gz']],
    ['head.lipThickness.incr', ['mouth/mouth-upperlip-volume-incr.target.gz', 'mouth/mouth-lowerlip-volume-incr.target.gz']],
    ['head.earSize.decr', ['ears/l-ear-scale-decr.target.gz', 'ears/r-ear-scale-decr.target.gz']],
    ['head.earSize.incr', ['ears/l-ear-scale-incr.target.gz', 'ears/r-ear-scale-incr.target.gz']],
    ['head.earPointed', ['ears/l-ear-shape-pointed.target.gz', 'ears/r-ear-shape-pointed.target.gz']],

    // Hands, feet, neck, head shape, and limbs and torso by segment
    ...bilateral('hand.scale', 'hands/{s}-hand-scale'),
    ...bilateral('hand.fingerLength', 'hands/{s}-hand-fingers-length'),
    ...bilateral('hand.fingerGirth', 'hands/{s}-hand-fingers-diameter'),
    ...single('arm.wristGirth', 'hands/measure-wrist-circ'),
    ...bilateral('foot.scale', 'feet/{s}-foot-scale'),
    ...bilateral('foot.width', 'feet/{s}-foot-scale-horiz'),
    ...bilateral('foot.length', 'feet/{s}-foot-scale-depth'),
    ...single('leg.ankleGirth', 'feet/measure-ankle-circ'),

    ...single('neck.length', 'neck/neck-scale-vert'),
    ...single('neck.width', 'neck/neck-scale-horiz'),
    ...single('neck.depth', 'neck/neck-scale-depth'),
    ...single('neck.nape', 'neck/neck-back-scale-depth'),
    ...single('neck.doubleChin', 'neck/neck-double'),

    ['head.shape.round', ['head/head-round.target.gz']],
    ['head.shape.square', ['head/head-square.target.gz']],
    ['head.shape.oval', ['head/head-oval.target.gz']],
    ['head.shape.rectangular', ['head/head-rectangular.target.gz']],
    ['head.shape.triangular', ['head/head-triangular.target.gz']],
    ['head.shape.invertedTriangular', ['head/head-invertedtriangular.target.gz']],
    ['head.shape.diamond', ['head/head-diamond.target.gz']],
    ...single('head.fat', 'head/head-fat'),
    ...single('head.age', 'head/head-age'),
    ...single('head.backDepth', 'head/head-back-scale-depth'),

    ...single('arm.upperLength', 'arms/measure-upperarm-length'),
    ...single('arm.lowerLength', 'arms/measure-lowerarm-length'),
    ...bilateral('arm.upperFat', 'arms/{s}-upperarm-fat'),
    ...bilateral('arm.lowerFat', 'arms/{s}-lowerarm-fat'),

    ...single('leg.upperLength', 'legs/upperlegs-height'),
    ...single('leg.lowerLength', 'legs/lowerlegs-height'),
    ...single('leg.thighGirth', 'legs/measure-thigh-circ'),
    ...single('leg.calfGirth', 'legs/measure-calf-circ'),
    ...single('leg.kneeGirth', 'legs/measure-knee-circ'),
    ...bilateral('leg.valgus', 'legs/{s}-leg-valgus'),
    ...bilateral('leg.upperFat', 'legs/{s}-upperleg-fat'),
    ...bilateral('leg.lowerFat', 'legs/{s}-lowerleg-fat'),

    ...single('torso.upperLength', 'torso/measure-napetowaist-dist'),
    ...single('torso.lowerLength', 'torso/measure-waisttohip-dist'),
    ...single('torso.pelvisHeight', 'hip/hip-scale-vert'),
    ['torso.waistHeight.down', ['hip/hip-waist-down.target.gz']],
    ['torso.waistHeight.up', ['hip/hip-waist-up.target.gz']],
  ];

  for (const [id, files] of detailSpecs) {
    const merged = mergeTargetMaps(
      files.map((f) => ({ map: parseTargetGz(join(mpfbRoot, 'targets', f)), scale: 1 })),
    );
    addDetail(id, 'detail', files, merged);
  }

  // 4. Derive smooth anatomical breast vertex weights (for breast_l / breast_r bones)
  // directly from MPFB2's maxcup-maxfirmness target displacement magnitudes.
  if (!refBreastMap) throw new Error('Reference breast target missing');
  let maxBreastDisp = 0;
  for (const [, [dx, dy, dz]] of refBreastMap) {
    const m = Math.hypot(dx, dy, dz);
    if (m > maxBreastDisp) maxBreastDisp = m;
  }
  const breastL: Array<[number, number]> = [];
  const breastR: Array<[number, number]> = [];
  for (const [vi, [dx, dy, dz]] of refBreastMap) {
    const x = base.skinPos[vi * 3];
    if (Math.abs(x) < 0.008) continue; // keep clear of sternum midline
    const norm = Math.hypot(dx, dy, dz) / Math.max(1e-6, maxBreastDisp);
    if (norm < 0.12) continue;
    const t = Math.min(1, (norm - 0.12) / 0.65);
    const weight = Number((t * t * (3 - 2 * t)).toFixed(4));
    if (weight > 0.01) {
      if (x > 0) breastL.push([vi, weight]);
      else breastR.push([vi, weight]);
    }
  }
  // Breast root anchor vertices: high-weight vertices near the ribcage side
  const breastAnchors = (list: Array<[number, number]>) =>
    list
      .slice()
      .sort((a, b) => b[1] - a[1])
      .slice(0, 12)
      .map((e) => e[0]);

  // 5. Landmark vertex clusters on the 13,380 skin mesh
  const jc = base.jointCenters;
  const pick = (name: string) => nearestSkinVerts(base.skinPos, jc[name], 8);
  // Crown = highest Y skin vertices
  const byY = Array.from({ length: N_SKIN }, (_, i) => i).sort((a, b) => base.skinPos[b * 3 + 1] - base.skinPos[a * 3 + 1]);
  const landmarks: Record<string, number[]> = {
    crown: byY.slice(0, 8),
    head: pick('joint-head'),
    neck: pick('joint-neck'),
    jaw: pick('joint-jaw'),
    pelvis: pick('joint-pelvis'),
    spine: pick('joint-spine-2'),
    chest: pick('joint-spine-4'),
    shoulderL: pick('joint-l-shoulder'),
    shoulderR: pick('joint-r-shoulder'),
    elbowL: pick('joint-l-elbow'),
    elbowR: pick('joint-r-elbow'),
    wristL: pick('joint-l-hand'),
    wristR: pick('joint-r-hand'),
    hipL: pick('joint-l-upper-leg'),
    hipR: pick('joint-r-upper-leg'),
    kneeL: pick('joint-l-knee'),
    kneeR: pick('joint-r-knee'),
    ankleL: pick('joint-l-ankle'),
    ankleR: pick('joint-r-ankle'),
    footL: pick('joint-l-foot-1'),
    footR: pick('joint-r-foot-1'),
    toeL: pick('joint-l-toe-2-4'),
    toeR: pick('joint-r-toe-2-4'),
    breastL: breastAnchors(breastL),
    breastR: breastAnchors(breastR),
  };

  // 6. Read MeshTailor MIT skeleton + rules
  const skelJs = readFileSync(join(mtRoot, 'game_skeleton.js'), 'utf8');
  const skelJsonStr = skelJs.slice(skelJs.indexOf('{')).replace(/;\s*$/, '');
  const mtSkel = JSON.parse(skelJsonStr) as {
    bones: Array<{ name: string; parent: number; kind: 'main' | 'twist' | 'helper'; world: number[] }>;
    k: number;
    idx: string;
    w: string;
    points: string;
    tri: string;
  };
  const mtRules = JSON.parse(readFileSync(join(mtRoot, 'skeleton_rules.json'), 'utf8'));

  // Build per-vertex anatomical region mask from MeshTailor's primary bone weight
  // 0=torso, 1=head, 2=neck, 3=armL, 4=armR, 5=handL, 6=handR, 7=legL, 8=legR, 9=footL, 10=footR
  const idxRaw = zlibDecompressB64(mtSkel.idx);
  const wRaw = zlibDecompressB64(mtSkel.w);
  const bIdx = new Uint8Array(idxRaw.buffer, idxRaw.byteOffset, idxRaw.byteLength);
  const bW = new Uint16Array(wRaw.buffer, wRaw.byteOffset, wRaw.byteLength / 2);
  const boneRegion = mtSkel.bones.map((b): number => {
    const n = b.name.toLowerCase();
    if (n === 'head') return 1;
    if (n.includes('neck')) return 2;
    const isL = n.endsWith('_l');
    const isR = n.endsWith('_r');
    if (
      n.includes('hand') || n.includes('thumb') || n.includes('index') ||
      n.includes('middle') || n.includes('ring') || n.includes('pinky')
    ) return isL ? 5 : isR ? 6 : 0;
    if (
      n.includes('upperarm') || n.includes('lowerarm') || n.includes('elbow') ||
      n.includes('bicep') || n.includes('forearm') || n.includes('armtop')
    ) return isL ? 3 : isR ? 4 : 0;
    if (n.includes('foot') || n.includes('ball')) return isL ? 9 : isR ? 10 : 0;
    if (n.includes('thigh') || n.includes('calf') || n.includes('knee') || n.includes('hamstring')) {
      return isL ? 7 : isR ? 8 : 0;
    }
    return 0;
  });
  const regions = new Uint8Array(N_SKIN);
  for (let i = 0; i < N_SKIN; i++) {
    let bestB = 0;
    let bestW = -1;
    for (let k = 0; k < mtSkel.k; k++) {
      const wt = bW[i * mtSkel.k + k];
      if (wt > bestW) {
        bestW = wt;
        bestB = bIdx[i * mtSkel.k + k];
      }
    }
    regions[i] = boneRegion[bestB] ?? 0;
  }

  // 7. Write self-contained kernel packs
  const meshPack = {
    format: 'parahuman-mpfb-mesh/1',
    source: 'MakeHuman / MPFB2 base.obj (CC0-1.0)',
    skinVerts: N_SKIN,
    renderVerts: base.uvMap.length,
    triangles: base.tri.length / 3,
    base: packTyped(base.skinPos),
    uvMap: packTyped(base.uvMap),
    uv: packTyped(base.uv),
    tri: packTyped(base.tri),
    skinTri: packTyped(base.skinTri),
    regions: packTyped(regions),
    eyeL: base.eyeL,
    eyeR: base.eyeR,
    landmarks,
  };

  const macroPack = {
    format: 'parahuman-mpfb-targets/1',
    group: 'macro',
    unit: UNIT,
    targets: macroEntries,
    idx: packTyped(concatUint16(macroIdxParts)),
    d: packTyped(concatInt16(macroDParts)),
  };

  const detailPack = {
    format: 'parahuman-mpfb-targets/1',
    group: 'detail',
    unit: UNIT,
    targets: detailEntries,
    idx: packTyped(concatUint16(detailIdxParts)),
    d: packTyped(concatInt16(detailDParts)),
  };

  const skelPack = {
    format: 'parahuman-mpfb-skeleton/1',
    source: 'MeshTailor game_skeleton + skeleton_rules (MIT) + structural breast_l/r',
    bones: mtSkel.bones,
    k: mtSkel.k,
    idx: mtSkel.idx,
    w: mtSkel.w,
    points: mtSkel.points,
    breastL,
    breastR,
    rules: {
      twist_rule: mtRules.twist_rule,
      helpers: mtRules.helpers,
      bones: mtRules.bones,
      tscale: mtRules.tscale,
      reference_height_m: mtRules.reference_height_m,
    },
  };

  const manifest = {
    format: 'parahuman-mpfb-manifest/1',
    generatedAt: new Date().toISOString(),
    sources: {
      mpfb2: { path: 'makehumancommunity/mpfb2', license: 'CC0-1.0' },
      meshTailor: { path: 'khelevaster-ship-it/MeshTailor', license: 'MIT' },
    },
    counts: {
      skinVerts: N_SKIN,
      renderVerts: base.uvMap.length,
      triangles: base.tri.length / 3,
      macroTargets: macroEntries.length,
      detailTargets: detailEntries.length,
      bonesBase: mtSkel.bones.length,
      bonesTotal: mtSkel.bones.length + 2,
      breastVertsL: breastL.length,
      breastVertsR: breastR.length,
    },
    targets: manifestTargets,
  };

  const write = (name: string, obj: unknown, pretty = false) => {
    const file = join(outDir, name);
    const data = pretty ? JSON.stringify(obj, null, 2) + '\n' : JSON.stringify(obj);
    writeFileSync(file, data);
    console.log(`Wrote ${name}: ${(Buffer.byteLength(data) / 1024).toFixed(1)} KB`);
  };

  write('mpfb-mesh.json', meshPack);
  write('mpfb-targets-macro.json', macroPack);
  write('mpfb-targets-detail.json', detailPack);
  write('mpfb-skeleton.json', skelPack);
  write('mpfb-manifest.json', manifest, true);
}

function zlibDecompressB64(b64: string): Uint8Array {
  const buf = Buffer.from(b64, 'base64');
  return unzlibSync(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength));
}

main();
