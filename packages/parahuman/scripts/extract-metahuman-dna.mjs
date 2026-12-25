#!/usr/bin/env node
/**
 * Extract local Unreal Engine MetaHuman `.dna` archetypes into gitignored
 * `@asset-studio/parahuman` external body packs:
 *   - `bases/metahuman.aspack`      (Medium = LOD1, 13,575 verts / 27,146 tris + skeleton + landmarks + 5 macro targets)
 *   - `bases/metahuman-low.aspack`  (Low    = LOD2,  4,597 verts /  9,190 tris + 5 macro targets)
 *   - `bases/metahuman-high.aspack` (High   = LOD0, 54,412 verts / 108,820 tris + 5 macro targets)
 *
 * When UE's `FixedCompatibility/{f,m}_med_{unw,nrw,ovw}.dna` archetypes are present,
 * extracts the exact 2x3 scanned MetaHuman macro grid (`gender` x `fat/slim`) for all
 * 3 LODs, all body joints, all landmarks, and eye centers so male/female/slim/heavy bodies
 * deform via real Epic-scanned anatomy rather than analytic approximations.
 *
 * --archetype m_med_nrw selects one FixedCompatibility DNA with its own native weights,
 * bind axes and pose corrections. The regular pack uses body_head_combined.dna for behavior.
 * Pure Node/ESM — requires no running Unreal Editor or Python. Never commit generated
 * `.aspack` files to a public repository; `packages/parahuman-data/packs/` is gitignored.
 */
import { readBodyBehavior } from './read-metahuman-behavior.mjs';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import * as THREE from 'three';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const DEG = Math.PI / 180;
const MACRO_UNIT = 0.0001; // 0.1 mm quantization for Int16 macro deltas
const NORM_HEIGHT_M = 1.70; // Common base stature before frame.height scaling

// ── CLI arg parsing ──────────────────────────────────────────────────────────
function parseArgs(argv) {
  const args = { archetype: '', dna: '', faceDna: '', fixedDir: '', outDir: '' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--archetype' && argv[i + 1]) args.archetype = argv[++i];
    else if (a === '--dna' && argv[i + 1]) args.dna = argv[++i];
    else if (a === '--face-dna' && argv[i + 1]) args.faceDna = argv[++i];
    else if (a === '--fixed-dir' && argv[i + 1]) args.fixedDir = argv[++i];
    else if (a === '--out-dir' && argv[i + 1]) args.outDir = argv[++i];
  }
  return args;
}

function discoverUeRoot() {
  const ueBases = ['/data/apps/unreal-engine', '/opt/unreal-engine', path.join(process.env.HOME || '', 'UnrealEngine')];
  for (const base of ueBases) {
    if (!fs.existsSync(base)) continue;
    let versions = [];
    try {
      versions = fs.readdirSync(base).sort().reverse();
    } catch {
      continue;
    }
    for (const v of versions) {
      const root = path.join(base, v);
      const cand = path.join(root, 'Engine/Plugins/MetaHuman/MetaHumanCoreTechLib/Content/ArchetypeDNA/body_head_combined.dna');
      if (fs.existsSync(cand)) return root;
    }
  }
  return '';
}

// ── Binary DNA v2.x reader (desc + defn + selected geom meshes) ──────────────
function parseDnaBinary(buf, { meshIndices = [], positionsOnly = false } = {}) {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let off = 0;
  const u16 = () => {
    const v = dv.getUint16(off, false);
    off += 2;
    return v;
  };
  const u32 = () => {
    const v = dv.getUint32(off, false);
    off += 4;
    return v;
  };
  const f32 = () => {
    const v = dv.getFloat32(off, false);
    off += 4;
    return v;
  };
  const str = () => {
    const n = u32();
    const s = buf.subarray(off, off + n).toString('utf8');
    off += n;
    return s;
  };
  const vec = (fn) => {
    const n = u32();
    const out = new Array(n);
    for (let i = 0; i < n; i++) out[i] = fn();
    return out;
  };
  const fvec = () => {
    const n = u32();
    const out = new Float32Array(n);
    for (let i = 0; i < n; i++) out[i] = f32();
    return out;
  };
  const u32vec = () => {
    const n = u32();
    const out = new Uint32Array(n);
    for (let i = 0; i < n; i++) out[i] = u32();
    return out;
  };
  const u16vec = () => {
    const n = u32();
    const out = new Uint16Array(n);
    for (let i = 0; i < n; i++) out[i] = u16();
    return out;
  };

  const magic = buf.subarray(0, 3).toString('ascii');
  if (magic !== 'DNA') throw new Error(`Not a binary DNA file (magic="${magic}")`);
  off = 3;
  const gen = u16();
  const ver = u16();
  const entries = vec(() => {
    const id = buf.subarray(off, off + 4).toString('ascii');
    off += 4;
    return { id, version: u32(), offset: u32(), size: u32() };
  });

  const descSec = entries.find((e) => e.id === 'desc');
  const defnSec = entries.find((e) => e.id === 'defn');
  const geomSec = entries.find((e) => e.id === 'geom');
  if (!descSec || !defnSec) throw new Error('DNA file missing desc or defn section');

  off = descSec.offset;
  str(); // name
  u16(); u16(); u16();
  vec(() => [str(), str()]);
  const translationUnit = u16();
  const rotationUnit = u16();

  off = defnSec.offset;
  const lodMap = () => ({ lods: vec(u16), indices: vec(() => vec(u16)) });
  lodMap(); lodMap(); lodMap(); lodMap();
  vec(str);
  const raw = vec(str);
  const jointNames = vec(str);
  vec(str); vec(str);
  const meshNames = vec(str);
  u16vec(); u16vec();
  const jointHierarchy = u16vec();
  const jtx = fvec();
  const jty = fvec();
  const jtz = fvec();
  const jrx = fvec();
  const jry = fvec();
  const jrz = fvec();

  const unitScale = translationUnit === 0 ? 0.01 : 1.0;
  const rotScale = rotationUnit === 0 ? DEG : 1.0;

  const worldMats = new Array(jointNames.length);
  for (let i = 0; i < jointNames.length; i++) {
    const m = new THREE.Matrix4().compose(
      new THREE.Vector3(jtx[i] * unitScale, jty[i] * unitScale, jtz[i] * unitScale),
      new THREE.Quaternion().setFromEuler(
        new THREE.Euler(jrx[i] * rotScale, jry[i] * rotScale, jrz[i] * rotScale, 'ZYX'),
      ),
      new THREE.Vector3(1, 1, 1),
    );
    if (i > 0 && jointHierarchy[i] !== i) {
      m.premultiply(worldMats[jointHierarchy[i]]);
    }
    worldMats[i] = m;
  }

  const wantSet = new Set(meshIndices);
  const meshes = new Map();
  if (wantSet.size > 0 && geomSec) {
    off = geomSec.offset;
    const meshCount = u32();
    for (let m = 0; m < meshCount; m++) {
      const mSize = u32();
      const start = off;
      if (wantSet.has(m)) {
        const px = fvec();
        const py = fvec();
        const pz = fvec();
        if (positionsOnly) {
          meshes.set(m, { name: meshNames[m] || `mesh_${m}`, px, py, pz });
        } else {
          const tu = fvec();
          const tv = fvec();
          fvec(); fvec(); fvec();
          const lp = u32vec();
          const lt = u32vec();
          u32vec();
          const faceCount = u32();
          const faces = new Array(faceCount);
          for (let f = 0; f < faceCount; f++) {
            const n = u32();
            const fIdx = new Uint32Array(n);
            for (let k = 0; k < n; k++) fIdx[k] = u32();
            faces[f] = fIdx;
          }
          const maxInf = u16();
          const swCount = u32();
          const skinWeights = new Array(swCount);
          for (let i = 0; i < swCount; i++) {
            const weights = fvec();
            const jointIndices = u16vec();
            skinWeights[i] = { weights, jointIndices };
          }
          meshes.set(m, {
            name: meshNames[m] || `mesh_${m}`,
            px, py, pz, tu, tv, lp, lt, faces, maxInf, skinWeights,
          });
        }
      }
      off = start + mSize;
    }
  }

  const section = (name) => {
    const entry = entries.find(e => e.id === name);
    if (entry) off = entry.offset;
    return Boolean(entry);
  };
  const behavior = !positionsOnly && wantSet.size
    ? readBodyBehavior({ section, raw, joints: jointNames, lodMap, f32, u16, u32, str, vec, u16vec, fvec, rotScale })
    : undefined;
  return { gen, ver, unitScale, jointNames, jointHierarchy, worldMats, meshNames, meshes, behavior };
}

const canonicalBoneName = (name) => (name === 'root' ? 'Root' : name);

function regionForBoneName(name) {
  const n = name.toLowerCase();
  if (n === 'head' || n.startsWith('facial_')) return 1;
  if (n.startsWith('neck_')) return 2;
  const isL = n.endsWith('_l');
  const isR = n.endsWith('_r');
  if (
    n.startsWith('hand_') ||
    n.startsWith('thumb_') ||
    n.startsWith('index_') ||
    n.startsWith('middle_') ||
    n.startsWith('ring_') ||
    n.startsWith('pinky_')
  ) {
    return isL ? 5 : isR ? 6 : 0;
  }
  if (n.startsWith('upperarm_') || n.startsWith('lowerarm_')) return isL ? 3 : isR ? 4 : 0;
  if (n.startsWith('foot_') || n.startsWith('ball_') || n.includes('toe_')) return isL ? 9 : isR ? 10 : 0;
  if (n.startsWith('thigh_') || n.startsWith('calf_')) return isL ? 7 : isR ? 8 : 0;
  return 0;
}

function writeAspack(outPath, meta, chunkBuffers) {
  const chunks = {};
  const parts = [];
  let cursor = 0;
  for (const [key, view] of Object.entries(chunkBuffers)) {
    if (!view) continue;
    const pad = (4 - (cursor % 4)) % 4;
    if (pad > 0) {
      parts.push(Buffer.alloc(pad));
      cursor += pad;
    }
    const bytes = Buffer.from(view.buffer, view.byteOffset, view.byteLength);
    chunks[key] = { offset: cursor, length: bytes.byteLength };
    parts.push(bytes);
    cursor += bytes.byteLength;
  }
  const raw = Buffer.concat(parts);
  const compressed = zlib.deflateSync(raw, { level: 9 });
  const headerJson = Buffer.from(JSON.stringify({ chunks, meta }), 'utf8');
  const prefix = Buffer.alloc(16);
  prefix.write('ASPK', 0, 'ascii');
  prefix[4] = 1;
  prefix[5] = 0;
  prefix[6] = 0;
  prefix[7] = 0;
  prefix.writeUInt32LE(headerJson.byteLength, 8);
  prefix.writeUInt32LE(compressed.byteLength, 12);

  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, Buffer.concat([prefix, headerJson, compressed]));
  return { rawBytes: raw.byteLength, packedBytes: 16 + headerJson.byteLength + compressed.byteLength };
}

function extractNormalizedPositions(m, unitScale, minY, scale) {
  const n = m.px.length;
  const out = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) {
    out[i * 3] = m.px[i] * unitScale * scale;
    out[i * 3 + 1] = (m.py[i] * unitScale - minY) * scale;
    out[i * 3 + 2] = m.pz[i] * unitScale * scale;
  }
  return out;
}

function quantizeMacroDeltas(deltaArrays) {
  const nTargets = deltaArrays.length;
  const nFloats = deltaArrays[0].length;
  const out = new Int16Array(nTargets * nFloats);
  const inv = 1 / MACRO_UNIT;
  for (let t = 0; t < nTargets; t++) {
    const src = deltaArrays[t];
    const base = t * nFloats;
    for (let i = 0; i < nFloats; i++) {
      const q = Math.round(src[i] * inv);
      out[base + i] = q < -32767 ? -32767 : q > 32767 ? 32767 : q;
    }
  }
  return out;
}

function subArrays(a, b) {
  const out = new Float32Array(a.length);
  for (let i = 0; i < a.length; i++) out[i] = a[i] - b[i];
  return out;
}

function avgArrays(a, b) {
  const out = new Float32Array(a.length);
  for (let i = 0; i < a.length; i++) out[i] = (a[i] + b[i]) * 0.5;
  return out;
}

function buildTopologyAndSkin(m, bones) {
  const skinVerts = m.px.length;
  const skinIdx8 = new Uint16Array(skinVerts * 8);
  const skinW8 = new Float32Array(skinVerts * 8);
  const regions = new Uint8Array(skinVerts);
  const primary = bones.map((_, i) => {
    while (bones[i].kind !== 'main' && bones[i].parent >= 0) i = bones[i].parent;
    return i;
  });
  // Keep the complete LOD0 weights as well as the normalized Studio top eight.
  const extra = m.maxInf > 8 ? {
    skinIdx12: new Uint16Array(skinVerts * 12),
    skinW12: new Float32Array(skinVerts * 12),
  } : null;

  for (let v = 0; v < skinVerts; v++) {
    const sw = m.skinWeights[v];
    const order = Array.from(sw.weights.keys()).sort((a, b) => sw.weights[b] - sw.weights[a]);
    const regionVotes = new Map();
    for (const [slot, k] of order.entries()) {
      const idx = sw.jointIndices[k];
      if (extra) {
        extra.skinIdx12[v * 12 + slot] = idx;
        extra.skinW12[v * 12 + slot] = sw.weights[k];
      }
      const owner = primary[idx];
      regionVotes.set(owner, (regionVotes.get(owner) ?? 0) + sw.weights[k]);
    }
    const sorted = order.slice(0, 8).map(k => [sw.jointIndices[k], sw.weights[k]]);
    let sum = 0;
    for (const [, w] of sorted) sum += w;
    if (sum <= 1e-6) {
      skinIdx8[v * 8] = 1;
      skinW8[v * 8] = 1;
      regions[v] = 0;
    } else {
      for (let k = 0; k < sorted.length; k++) {
        skinIdx8[v * 8 + k] = sorted[k][0];
        skinW8[v * 8 + k] = sorted[k][1] / sum;
      }
      const owner = [...regionVotes].sort((a, b) => b[1] - a[1])[0][0];
      regions[v] = regionForBoneName(bones[owner].name);
    }
  }

  let maxU = 1;
  for (let i = 0; i < m.tu.length; i++) if (m.tu[i] > maxU) maxU = m.tu[i];
  const uTiles = Math.max(1, Math.ceil(maxU - 1e-4));

  const renderVertKeyToIdx = new Map();
  const uvMapList = [];
  const uvList = [];
  const layoutToRender = new Uint32Array(m.lp.length);
  for (let l = 0; l < m.lp.length; l++) {
    const pIdx = m.lp[l];
    const tIdx = m.lt[l];
    const key = `${pIdx}:${tIdx}`;
    let rIdx = renderVertKeyToIdx.get(key);
    if (rIdx === undefined) {
      rIdx = uvMapList.length;
      renderVertKeyToIdx.set(key, rIdx);
      uvMapList.push(pIdx);
      uvList.push(m.tu[tIdx] / uTiles, m.tv[tIdx]);
    }
    layoutToRender[l] = rIdx;
  }

  const triList = [];
  const skinTriList = [];
  for (const face of m.faces) {
    for (let k = 1; k + 1 < face.length; k++) {
      const r0 = layoutToRender[face[0]];
      const r1 = layoutToRender[face[k]];
      const r2 = layoutToRender[face[k + 1]];
      triList.push(r0, r1, r2);
      skinTriList.push(uvMapList[r0], uvMapList[r1], uvMapList[r2]);
    }
  }

  const renderVerts = uvMapList.length;
  const IdxCtor = renderVerts > 65535 || skinVerts > 65535 ? Uint32Array : Uint16Array;
  return {
    skinVerts,
    renderVerts,
    triangles: triList.length / 3,
    uTiles,
    uvMap: new IdxCtor(uvMapList),
    uv: new Float32Array(uvList),
    tri: new IdxCtor(triList),
    skinTri: new IdxCtor(skinTriList),
    regions,
    skinIdx8,
    skinW8,
    ...extra,
  };
}

function measureMinMaxY(m, unitScale) {
  let minY = Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < m.py.length; i++) {
    const y = m.py[i] * unitScale;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }
  return { minY, maxY, height: maxY - minY };
}

function computeCentroid(positions, indices) {
  let x = 0, y = 0, z = 0;
  for (const v of indices) {
    x += positions[v * 3];
    y += positions[v * 3 + 1];
    z += positions[v * 3 + 2];
  }
  const inv = 1 / Math.max(1, indices.length);
  return [x * inv, y * inv, z * inv];
}

// ── Main ─────────────────────────────────────────────────────────────────────
const args = parseArgs(process.argv.slice(2));
const ueRoot = discoverUeRoot();
const fixedDir =
  args.fixedDir ||
  (ueRoot
    ? path.join(ueRoot, 'Engine/Plugins/MetaHuman/MetaHumanCharacter/Content/Optional/Body/FixedCompatibility')
    : '');

const dnaPath =
  (args.archetype && path.join(fixedDir, args.archetype + '.dna')) ||
  args.dna ||
  process.env.METAHUMAN_DNA_PATH ||
  (ueRoot
    ? path.join(ueRoot, 'Engine/Plugins/MetaHuman/MetaHumanCoreTechLib/Content/ArchetypeDNA/body_head_combined.dna')
    : '');
if (!dnaPath || !fs.existsSync(dnaPath)) {
  console.error(dnaPath ? 'MetaHuman DNA file not found at ' + dnaPath : 'Pass --dna /path/to/body_head_combined.dna or set METAHUMAN_DNA_PATH.');
  process.exit(1);
}

const outDir = args.outDir || path.join(REPO_ROOT, 'packages', 'parahuman-data', 'packs', 'bases');
const faceDnaPath = args.faceDna || path.join(path.dirname(dnaPath), 'SKM_Face.dna');

console.log(`[metahuman] reading topology from ${dnaPath} (LOD0=high, LOD1=medium, LOD2=low)...`);
const baseDna = parseDnaBinary(fs.readFileSync(dnaPath), { meshIndices: [0, 1, 2] });
const medRaw = baseDna.meshes.get(1);
if (!medRaw) throw new Error(`LOD1 mesh not found in ${dnaPath}`);

// The 5.8.4 medium lean female LOD0 assigns parts of both hands to the
// pelvis. Those vertices stay behind when the wrist moves. Replace just
// the affected bindings from the short lean body on the same topology.
if (path.basename(dnaPath) === 'f_med_unw.dna') {
  const donorPath = path.join(path.dirname(dnaPath), 'f_srt_unw.dna');
  const high = baseDna.meshes.get(0);
  const donor = fs.existsSync(donorPath) && parseDnaBinary(fs.readFileSync(donorPath), { meshIndices: [0] });
  const weights = donor && donor.meshes.get(0)?.skinWeights;
  if (high && weights?.length === high.skinWeights.length &&
      donor.jointNames.every((name, i) => name === baseDna.jointNames[i])) {
    const pelvis = baseDna.jointNames.indexOf('pelvis');
    let repaired = 0;
    high.skinWeights.forEach((sw, i) => {
      if (!sw.jointIndices.some((j, k) => j === pelvis && sw.weights[k] > 0)) return;
      const other = weights[i];
      const main = other.jointIndices[other.weights.indexOf(Math.max(...other.weights))];
      if (![5, 6].includes(regionForBoneName(baseDna.jointNames[main]))) return;
      high.skinWeights[i] = other;
      repaired++;
    });
    if (repaired) console.log('[metahuman] repaired hand bindings:', repaired);
  } else {
    console.warn('[metahuman] No matching f_srt_unw.dna. Check the hands in a bent pose.');
  }
}

// Read optional sibling SKM_Face.dna for exact eye/nose anchor offsets relative to f_med_nrw
let faceJointPos = new Map();
if (fs.existsSync(faceDnaPath)) {
  const faceDna = parseDnaBinary(fs.readFileSync(faceDnaPath), { meshIndices: [] });
  for (let i = 0; i < faceDna.jointNames.length; i++) {
    const p = new THREE.Vector3().setFromMatrixPosition(faceDna.worldMats[i]);
    faceJointPos.set(faceDna.jointNames[i], [p.x, p.y, p.z]);
  }
}

// Preserve the original joint indices in every LOD. Helpers can carry
// most of a vertex's weight, even when its anatomical region is a main bone.
const kinds = new Map();
const behavior = baseDna.behavior;
if (behavior) {
  for (const rule of [...behavior.rbf, ...behavior.swings]) for (const joint of rule.outputs) kinds.set(joint, 'helper');
  for (const rule of behavior.twists) for (const joint of rule.outputs) kinds.set(joint, 'twist');
  console.log('[metahuman]', behavior.rbf.length, 'pose solvers,', behavior.twists.length, 'twist and', behavior.swings.length, 'swing chains');
}

// Check if all 6 official MetaHuman FixedCompatibility archetypes are available
const MACRO_ARCHETYPE_FILES = {
  f_unw: 'f_med_unw.dna',
  f_nrw: 'f_med_nrw.dna',
  f_ovw: 'f_med_ovw.dna',
  m_unw: 'm_med_unw.dna',
  m_nrw: 'm_med_nrw.dna',
  m_ovw: 'm_med_ovw.dna',
};
const hasMacroGrid =
  !args.archetype && Boolean(fixedDir) &&
  Object.values(MACRO_ARCHETYPE_FILES).every((f) => fs.existsSync(path.join(fixedDir, f)));

// Load all 6 archetypes normalized to NORM_HEIGHT_M (1.70m) so gender & fat vary cleanly at constant stature
const archetypes = {};
if (hasMacroGrid) {
  console.log(`[metahuman] loading 6 scanned FixedCompatibility archetypes from ${fixedDir}...`);
  for (const [key, file] of Object.entries(MACRO_ARCHETYPE_FILES)) {
    const d = parseDnaBinary(fs.readFileSync(path.join(fixedDir, file)), {
      meshIndices: [0, 1, 2],
      positionsOnly: true,
    });
    const st = measureMinMaxY(d.meshes.get(1), d.unitScale);
    const scale = NORM_HEIGHT_M / st.height;
    const bonePosFlat = new Float32Array(baseDna.jointNames.length * 3);
    for (let bi = 0; bi < baseDna.jointNames.length; bi++) {
      const mat = d.worldMats[bi].elements;
      bonePosFlat[bi * 3] = mat[12] * scale;
      bonePosFlat[bi * 3 + 1] = (mat[13] - st.minY) * scale;
      bonePosFlat[bi * 3 + 2] = mat[14] * scale;
    }
    archetypes[key] = {
      minY: st.minY,
      scale,
      bonePosFlat,
      lodPos: {
        0: extractNormalizedPositions(d.meshes.get(0), d.unitScale, st.minY, scale),
        1: extractNormalizedPositions(d.meshes.get(1), d.unitScale, st.minY, scale),
        2: extractNormalizedPositions(d.meshes.get(2), d.unitScale, st.minY, scale),
      },
      worldMats: d.worldMats,
    };
  }
}

const baseSt = measureMinMaxY(medRaw, baseDna.unitScale);
const baseScale = NORM_HEIGHT_M / baseSt.height;

// Build skeleton rest matrices (using neutral midpoint of f_nrw & m_nrw when macro grid is present)
const bones = baseDna.jointNames.map((jointName, i) => {
  const parent = baseDna.jointHierarchy[i];
  const world = Array.from(baseDna.worldMats[i].elements);
  if (hasMacroGrid) {
    world[12] = (archetypes.f_nrw.bonePosFlat[i * 3] + archetypes.m_nrw.bonePosFlat[i * 3]) * 0.5;
    world[13] = (archetypes.f_nrw.bonePosFlat[i * 3 + 1] + archetypes.m_nrw.bonePosFlat[i * 3 + 1]) * 0.5;
    world[14] = (archetypes.f_nrw.bonePosFlat[i * 3 + 2] + archetypes.m_nrw.bonePosFlat[i * 3 + 2]) * 0.5;
  } else {
    world[12] *= baseScale;
    world[13] = (world[13] - baseSt.minY) * baseScale;
    world[14] *= baseScale;
  }
  return {
    name: canonicalBoneName(jointName),
    parent: i > 0 && parent !== i ? parent : -1,
    kind: kinds.get(jointName) ?? 'main',
    world,
  };
});

// Helper: compute neutral positions & 5 quantized macro deltas for any LOD mesh index (0, 1, 2)
function buildLodPositionsAndMacro(meshIdx) {
  if (!hasMacroGrid) {
    return {
      basePositions: extractNormalizedPositions(baseDna.meshes.get(meshIdx), baseDna.unitScale, baseSt.minY, baseScale),
      macroDeltasQ: null,
    };
  }
  const fNrw = archetypes.f_nrw.lodPos[meshIdx];
  const mNrw = archetypes.m_nrw.lodPos[meshIdx];
  const neutral = avgArrays(fNrw, mNrw);
  const deltas = [
    subArrays(mNrw, fNrw), // 0: gender (-0.5=f_nrw, +0.5=m_nrw)
    subArrays(archetypes.f_ovw.lodPos[meshIdx], fNrw), // 1: fat_f
    subArrays(archetypes.m_ovw.lodPos[meshIdx], mNrw), // 2: fat_m
    subArrays(archetypes.f_unw.lodPos[meshIdx], fNrw), // 3: slim_f
    subArrays(archetypes.m_unw.lodPos[meshIdx], mNrw), // 4: slim_m
  ];
  return {
    basePositions: neutral,
    macroDeltasQ: quantizeMacroDeltas(deltas),
  };
}

// Compute bone position deltas for the 5 macro targets (5 * bones.length * 3 floats)
let macroBoneDeltas = null;
if (hasMacroGrid) {
  const dBones = [
    subArrays(archetypes.m_nrw.bonePosFlat, archetypes.f_nrw.bonePosFlat),
    subArrays(archetypes.f_ovw.bonePosFlat, archetypes.f_nrw.bonePosFlat),
    subArrays(archetypes.m_ovw.bonePosFlat, archetypes.m_nrw.bonePosFlat),
    subArrays(archetypes.f_unw.bonePosFlat, archetypes.f_nrw.bonePosFlat),
    subArrays(archetypes.m_unw.bonePosFlat, archetypes.m_nrw.bonePosFlat),
  ];
  macroBoneDeltas = new Float32Array(5 * bones.length * 3);
  for (let t = 0; t < 5; t++) macroBoneDeltas.set(dBones[t], t * bones.length * 3);
}

// Build primary Medium (LOD1) geometry & landmarks
const medTopo = buildTopologyAndSkin(medRaw, bones);
const medData = buildLodPositionsAndMacro(1);

// Measure exact eye centers across all 6 archetypes via eye-socket vertex ring tracking!
const baseFNrwUnscaled = extractNormalizedPositions(medRaw, baseDna.unitScale, baseSt.minY, 1.0);
const rawEyeL = faceJointPos.get('FACIAL_L_Eye')
  ? [faceJointPos.get('FACIAL_L_Eye')[0], faceJointPos.get('FACIAL_L_Eye')[1] - baseSt.minY, faceJointPos.get('FACIAL_L_Eye')[2]]
  : [0.0301, 1.4929 - baseSt.minY, 0.0827];
const rawEyeR = faceJointPos.get('FACIAL_R_Eye')
  ? [faceJointPos.get('FACIAL_R_Eye')[0], faceJointPos.get('FACIAL_R_Eye')[1] - baseSt.minY, faceJointPos.get('FACIAL_R_Eye')[2]]
  : [-0.0302, 1.4928 - baseSt.minY, 0.0824];
const rawNoseTip = faceJointPos.get('FACIAL_C_NoseTip')
  ? [faceJointPos.get('FACIAL_C_NoseTip')[0], faceJointPos.get('FACIAL_C_NoseTip')[1] - baseSt.minY, faceJointPos.get('FACIAL_C_NoseTip')[2]]
  : [0, 1.4581 - baseSt.minY, 0.1186];

const eyeLAnchors = [];
const eyeRAnchors = [];
const noseAnchors = [];
for (let v = 0; v < medTopo.skinVerts; v++) {
  const x = baseFNrwUnscaled[v * 3], y = baseFNrwUnscaled[v * 3 + 1], z = baseFNrwUnscaled[v * 3 + 2];
  if (Math.hypot(x - rawEyeL[0], y - rawEyeL[1], z - (rawEyeL[2] + 0.012)) < 0.016) eyeLAnchors.push(v);
  if (Math.hypot(x - rawEyeR[0], y - rawEyeR[1], z - (rawEyeR[2] + 0.012)) < 0.016) eyeRAnchors.push(v);
  if (Math.hypot(x - rawNoseTip[0], y - rawNoseTip[1], z - rawNoseTip[2]) < 0.012) noseAnchors.push(v);
}

const fRefEyeLAnchor = computeCentroid(baseFNrwUnscaled, eyeLAnchors);
const fRefEyeRAnchor = computeCentroid(baseFNrwUnscaled, eyeRAnchors);
const eyeLRelOff = [rawEyeL[0] - fRefEyeLAnchor[0], rawEyeL[1] - fRefEyeLAnchor[1], rawEyeL[2] - fRefEyeLAnchor[2]];
const eyeRRelOff = [rawEyeR[0] - fRefEyeRAnchor[0], rawEyeR[1] - fRefEyeRAnchor[1], rawEyeR[2] - fRefEyeRAnchor[2]];

function eyeCenterOn(pos, scaleFactor, anchors, relOff) {
  const c = computeCentroid(pos, anchors);
  return [c[0] + relOff[0] * scaleFactor, c[1] + relOff[1] * scaleFactor, c[2] + relOff[2] * scaleFactor];
}

let eyeLCenter;
let eyeRCenter;
let macroEyeDeltas = undefined;
if (hasMacroGrid) {
  const eyeLBy = {};
  const eyeRBy = {};
  for (const key of Object.keys(MACRO_ARCHETYPE_FILES)) {
    const a = archetypes[key];
    eyeLBy[key] = eyeCenterOn(a.lodPos[1], a.scale, eyeLAnchors, eyeLRelOff);
    eyeRBy[key] = eyeCenterOn(a.lodPos[1], a.scale, eyeRAnchors, eyeRRelOff);
  }
  const avg3 = (a, b) => [(a[0] + b[0]) * 0.5, (a[1] + b[1]) * 0.5, (a[2] + b[2]) * 0.5];
  const sub3 = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
  eyeLCenter = avg3(eyeLBy.f_nrw, eyeLBy.m_nrw);
  eyeRCenter = avg3(eyeRBy.f_nrw, eyeRBy.m_nrw);
  macroEyeDeltas = {
    left: [
      sub3(eyeLBy.m_nrw, eyeLBy.f_nrw),
      sub3(eyeLBy.f_ovw, eyeLBy.f_nrw),
      sub3(eyeLBy.m_ovw, eyeLBy.m_nrw),
      sub3(eyeLBy.f_unw, eyeLBy.f_nrw),
      sub3(eyeLBy.m_unw, eyeLBy.m_nrw),
    ],
    right: [
      sub3(eyeRBy.m_nrw, eyeRBy.f_nrw),
      sub3(eyeRBy.f_ovw, eyeRBy.f_nrw),
      sub3(eyeRBy.m_ovw, eyeRBy.m_nrw),
      sub3(eyeRBy.f_unw, eyeRBy.f_nrw),
      sub3(eyeRBy.m_unw, eyeRBy.m_nrw),
    ],
  };
} else {
  eyeLCenter = eyeCenterOn(medData.basePositions, baseScale, eyeLAnchors, eyeLRelOff);
  eyeRCenter = eyeCenterOn(medData.basePositions, baseScale, eyeRAnchors, eyeRRelOff);
}

const bonePos = (name) => {
  const b = bones.find((x) => x.name === name);
  return b ? [b.world[12], b.world[13], b.world[14]] : [0, 0, 0];
};
const headPos = bonePos('head');
const neckPos = bonePos('neck_01');
const pelvisPos = bonePos('pelvis');
const spinePos = bonePos('spine_02');
const chestPos = bonePos('spine_04');
const shL = bonePos('upperarm_l');
const shR = bonePos('upperarm_r');
const noseTipPos = noseAnchors.length
  ? computeCentroid(medData.basePositions, noseAnchors)
  : [0, headPos[1] + 0.025 * baseScale, headPos[2] + 0.117 * baseScale];

let chinY = headPos[1] - 0.04;
let chinZ = headPos[2] + 0.085;
for (let v = 0; v < medTopo.skinVerts; v++) {
  if (medTopo.regions[v] !== 1) continue;
  const x = medData.basePositions[v * 3];
  const y = medData.basePositions[v * 3 + 1];
  const z = medData.basePositions[v * 3 + 2];
  if (Math.abs(x) < 0.02 && z > headPos[2] + 0.05 && y < chinY) {
    chinY = y;
    chinZ = z;
  }
}

const shoulderHalfW = Math.abs(shL[0] - shR[0]) * 0.5;
// Measure true female breast apex directly from f_med_nrw front chest surface (instead of spine_04 guess!)
const fChestPos = hasMacroGrid ? archetypes.f_nrw.lodPos[1] : medData.basePositions;
let bestBreastZ = -Infinity;
let breastApexL = [shoulderHalfW * 0.42, chestPos[1] + 0.09, chestPos[2] + 0.11];
for (let v = 0; v < medTopo.skinVerts; v++) {
  const x = fChestPos[v * 3];
  const y = fChestPos[v * 3 + 1];
  const z = fChestPos[v * 3 + 2];
  if (x > 0.045 && x < 0.135 && y > chestPos[1] + 0.01 && y < shL[1] - 0.03 && z > bestBreastZ) {
    bestBreastZ = z;
    breastApexL = [x, y, z];
  }
}
const breastApexR = [-breastApexL[0], breastApexL[1], breastApexL[2]];

const landmarks = {
  pelvis: pelvisPos,
  spine: spinePos,
  chest: chestPos,
  neck: neckPos,
  head: [0, (headPos[1] + NORM_HEIGHT_M) * 0.5, headPos[2]],
  jaw: [0, chinY, chinZ],
  crown: [0, NORM_HEIGHT_M, headPos[2]],
  noseTip: noseTipPos,
  shoulderL: shL,
  shoulderR: shR,
  elbowL: bonePos('lowerarm_l'),
  elbowR: bonePos('lowerarm_r'),
  wristL: bonePos('hand_l'),
  wristR: bonePos('hand_r'),
  hipL: bonePos('thigh_l'),
  hipR: bonePos('thigh_r'),
  kneeL: bonePos('calf_l'),
  kneeR: bonePos('calf_r'),
  ankleL: bonePos('foot_l'),
  ankleR: bonePos('foot_r'),
  toeL: bonePos('ball_l'),
  toeR: bonePos('ball_r'),
  breastL: breastApexL,
  breastR: breastApexR,
};

const medOut = path.join(outDir, 'metahuman.aspack');
const medMeta = {
  sourceHeightM: !hasMacroGrid ? baseSt.height : undefined,
  format: 'parahuman-external-body/1',
  id: 'metahuman',
  label: 'MetaHuman Base (Archetype LOD0–2)',
  description: `Extracted from MetaHuman DNA (${medTopo.skinVerts} verts, ${bones.length} bones${hasMacroGrid ? ', 6 scanned gender×fat archetypes' : ''}).`,
  rigProfile: `parahuman-metahuman-${bones.length}-v1`,
  skinStrategy: 'solid-palette',
  skinVerts: medTopo.skinVerts,
  renderVerts: medTopo.renderVerts,
  triangles: medTopo.triangles,
  uTiles: medTopo.uTiles,
  eyeL: { center: eyeLCenter, radius: 0.0124 },
  eyeR: { center: eyeRCenter, radius: 0.0124 },
  landmarks,
  bones,
  dnaBehavior: behavior && { ...behavior, translationScale: baseDna.unitScale * baseScale },
  macroGrid: hasMacroGrid
    ? {
        names: ['gender', 'fat_f', 'fat_m', 'slim_f', 'slim_m'],
        unit: MACRO_UNIT,
        eyeDeltas: macroEyeDeltas,
      }
    : undefined,
};
const medStats = writeAspack(medOut, medMeta, {
  basePositions: medData.basePositions,
  uvMap: medTopo.uvMap,
  uv: medTopo.uv,
  tri: medTopo.tri,
  skinTri: medTopo.skinTri,
  regions: medTopo.regions,
  skinIdx8: medTopo.skinIdx8,
  skinW8: medTopo.skinW8,
  macroDeltasQ: medData.macroDeltasQ,
  macroBoneDeltas,
});
console.log(
  `[metahuman] medium (LOD1): ${medOut} — ${medTopo.skinVerts} verts, ${medTopo.triangles} tris, ${(medStats.packedBytes / 1024).toFixed(1)} KB`,
);

// Build Low (LOD2) and High (LOD0 cinema 54.4k verts / 108.8k tris) companion LOD packs
for (const { meshIdx, quality, file } of [
  { meshIdx: 2, quality: 'low', file: 'metahuman-low.aspack' },
  { meshIdx: 0, quality: 'high', file: 'metahuman-high.aspack' },
]) {
  const raw = baseDna.meshes.get(meshIdx);
  if (!raw) continue;
  const topo = buildTopologyAndSkin(raw, bones);
  const data = buildLodPositionsAndMacro(meshIdx);
  const lodOut = path.join(outDir, file);
  const lodMeta = {
    format: 'parahuman-external-lod/1',
    id: 'metahuman',
    quality,
    meshName: raw.name,
    skinVerts: topo.skinVerts,
    renderVerts: topo.renderVerts,
    triangles: topo.triangles,
    uTiles: topo.uTiles,
    macroGrid: hasMacroGrid
      ? {
          names: ['gender', 'fat_f', 'fat_m', 'slim_f', 'slim_m'],
          unit: MACRO_UNIT,
        }
      : undefined,
  };
  const lodStats = writeAspack(lodOut, lodMeta, {
    basePositions: data.basePositions,
    uvMap: topo.uvMap,
    uv: topo.uv,
    tri: topo.tri,
    skinTri: topo.skinTri,
    regions: topo.regions,
    skinIdx8: topo.skinIdx8,
    skinW8: topo.skinW8,
    skinIdx12: topo.skinIdx12,
    skinW12: topo.skinW12,
    macroDeltasQ: data.macroDeltasQ,
  });
  console.log(
    `[metahuman] ${quality.padEnd(6)} (${raw.name}): ${lodOut} — ${topo.skinVerts} verts, ${topo.triangles} tris, ${(lodStats.packedBytes / 1024).toFixed(1)} KB`,
  );
}
