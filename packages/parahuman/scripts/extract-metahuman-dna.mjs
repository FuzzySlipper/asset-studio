#!/usr/bin/env node
/**
 * Extract a local Unreal Engine MetaHuman `.dna` archetype (e.g. `body_head_combined.dna`)
 * into a compact, gitignored `@asset-studio/parahuman` external body pack (`bases/metahuman.aspack`).
 *
 * Pure Node/ESM — requires no running Unreal Editor or Python. Never commit the generated
 * `.aspack` file to a public repository; `packages/parahuman-data/packs/` is gitignored.
 *
 * Usage:
 *   node packages/parahuman/scripts/extract-metahuman-dna.mjs \
 *     [--dna /path/to/body_head_combined.dna] \
 *     [--face-dna /path/to/SKM_Face.dna] \
 *     [--lod 1] \
 *     [--out packages/parahuman-data/packs/bases/metahuman.aspack]
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import * as THREE from 'three';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const DEG = Math.PI / 180;

// ── CLI arg parsing ──────────────────────────────────────────────────────────
function parseArgs(argv) {
  const args = { dna: '', faceDna: '', lod: 1, out: '' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dna' && argv[i + 1]) args.dna = argv[++i];
    else if (a === '--face-dna' && argv[i + 1]) args.faceDna = argv[++i];
    else if (a === '--lod' && argv[i + 1]) args.lod = Number(argv[++i]);
    else if (a === '--out' && argv[i + 1]) args.out = argv[++i];
  }
  return args;
}

function discoverDefaultDna() {
  if (process.env.METAHUMAN_DNA_PATH && fs.existsSync(process.env.METAHUMAN_DNA_PATH)) {
    return process.env.METAHUMAN_DNA_PATH;
  }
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
      const cand = path.join(
        base,
        v,
        'Engine/Plugins/MetaHuman/MetaHumanCoreTechLib/Content/ArchetypeDNA/body_head_combined.dna',
      );
      if (fs.existsSync(cand)) return cand;
    }
  }
  return '';
}

// ── Binary DNA v2.x reader (desc + defn + geom) ──────────────────────────────
function parseDnaBinary(buf, { readGeom = true, targetMeshIndex = 1 } = {}) {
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

  // Descriptor
  off = descSec.offset;
  const name = str();
  const archetype = u16();
  const gender = u16();
  const age = u16();
  vec(() => [str(), str()]); // metadata
  const translationUnit = u16(); // 0 = cm, 1 = m
  const rotationUnit = u16(); // 0 = degrees, 1 = radians
  const cs = { x: u16(), y: u16(), z: u16() };
  const lodCount = u16();
  const maxLOD = u16();
  const complexity = str();
  const dbName = str();

  // Definition
  off = defnSec.offset;
  const lodMap = () => ({ lods: vec(u16), indices: vec(() => vec(u16)) });
  lodMap(); // lodJointMapping
  lodMap(); // lodBlendShapeMapping
  lodMap(); // lodAnimatedMapMapping
  const lodMesh = lodMap();
  vec(str); // guiControlNames
  vec(str); // rawControlNames
  const jointNames = vec(str);
  vec(str); // blendShapeChannelNames
  vec(str); // animatedMapNames
  const meshNames = vec(str);
  u16vec(); // meshBlendShapeChannelMapping.from
  u16vec(); // meshBlendShapeChannelMapping.to
  const jointHierarchy = u16vec();
  const jtx = fvec();
  const jty = fvec();
  const jtz = fvec();
  const jrx = fvec();
  const jry = fvec();
  const jrz = fvec();

  const unitScale = translationUnit === 0 ? 0.01 : 1.0;
  const rotScale = rotationUnit === 0 ? DEG : 1.0;

  // Compose neutral world rest matrices in Y-up metres (DNA uses intrinsic ZYX Euler)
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

  let mesh = null;
  if (readGeom && geomSec) {
    off = geomSec.offset;
    const meshCount = u32();
    const chosen = Math.max(0, Math.min(meshCount - 1, targetMeshIndex));
    for (let m = 0; m < meshCount; m++) {
      const mSize = u32();
      const start = off;
      if (m === chosen) {
        const px = fvec();
        const py = fvec();
        const pz = fvec();
        const tu = fvec();
        const tv = fvec();
        fvec();
        fvec();
        fvec(); // normals (we recompute welded normals downstream)
        const lp = u32vec();
        const lt = u32vec();
        u32vec(); // ln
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
        mesh = {
          name: meshNames[m] || `mesh_${m}`,
          px,
          py,
          pz,
          tu,
          tv,
          lp,
          lt,
          faces,
          maxInf,
          skinWeights,
        };
        break;
      }
      off = start + mSize;
    }
  }

  return {
    gen,
    ver,
    name,
    archetype,
    gender,
    age,
    unitScale,
    cs,
    lodCount,
    complexity,
    dbName,
    lodMesh,
    jointNames,
    jointHierarchy,
    worldMats,
    meshNames,
    mesh,
  };
}

// ── Skeleton pruning & corrective-bone weight folding ────────────────────────
const CORRECTIVE_RE =
  /(corrective|bulge|half|side_|palmMid|palm_|_in_|_out_|_fwd_|_bck_|_med_|_lat_|_top_|_bot_|_mcp_|_pip_|_dip_|_knee|_ankle|_twist|pec_|latissimus|gluteus|thigh_out|thigh_in|calf_knee|upperarm_tricep|upperarm_bicep|clavicle_out|clavicle_pec|clavicle_scap|spine_0[1-5]_|_slide_|wrist_inner|wrist_outer)/i;

function keepBoneName(name) {
  return !CORRECTIVE_RE.test(name);
}

function canonicalBoneName(name) {
  return name === 'root' ? 'Root' : name;
}

// Map kept anatomical bone name -> Parahuman RegionId (0..10)
function regionForBoneName(name) {
  const n = name.toLowerCase();
  if (n === 'head' || n.startsWith('facial_')) return 1; // head
  if (n.startsWith('neck_')) return 2; // neck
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
    return isL ? 5 : isR ? 6 : 0; // handL / handR
  }
  if (n.startsWith('upperarm_') || n.startsWith('lowerarm_')) {
    return isL ? 3 : isR ? 4 : 0; // armL / armR
  }
  if (n.startsWith('foot_') || n.startsWith('ball_') || n.includes('toe_')) {
    return isL ? 9 : isR ? 10 : 0; // footL / footR
  }
  if (n.startsWith('thigh_') || n.startsWith('calf_')) {
    return isL ? 7 : isR ? 8 : 0; // legL / legR
  }
  return 0; // torso (root, pelvis, spine_*, clavicle_*)
}

// ── .aspack v1 writer (exact mirror of parseAspack in pack-reader.ts) ────────
function writeAspack(outPath, meta, chunkBuffers) {
  const chunks = {};
  const parts = [];
  let cursor = 0;
  for (const [key, view] of Object.entries(chunkBuffers)) {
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

// ── Main ─────────────────────────────────────────────────────────────────────
const args = parseArgs(process.argv.slice(2));
const dnaPath = args.dna || discoverDefaultDna();
if (!dnaPath || !fs.existsSync(dnaPath)) {
  console.error(
    'MetaHuman DNA file not found. Pass --dna /path/to/body_head_combined.dna or set METAHUMAN_DNA_PATH.',
  );
  process.exit(1);
}

const outPath =
  args.out || path.join(REPO_ROOT, 'packages', 'parahuman-data', 'packs', 'bases', 'metahuman.aspack');
const faceDnaPath =
  args.faceDna || path.join(path.dirname(dnaPath), 'SKM_Face.dna');

console.log(`[metahuman] reading ${dnaPath} (LOD ${args.lod})...`);
const dna = parseDnaBinary(fs.readFileSync(dnaPath), { readGeom: true, targetMeshIndex: args.lod });
if (!dna.mesh) throw new Error(`Mesh index ${args.lod} not found in ${dnaPath}`);

// Optional sibling SKM_Face.dna for exact eye/jaw/nose joint coordinates
let faceJointPos = new Map();
if (fs.existsSync(faceDnaPath)) {
  const faceDna = parseDnaBinary(fs.readFileSync(faceDnaPath), { readGeom: false });
  for (let i = 0; i < faceDna.jointNames.length; i++) {
    const p = new THREE.Vector3().setFromMatrixPosition(faceDna.worldMats[i]);
    faceJointPos.set(faceDna.jointNames[i], [p.x, p.y, p.z]);
  }
}

// 1. Prune corrective/helper bones and fold every dropped joint to its nearest kept ancestor
const keptOldIndices = [];
const oldToNewBone = new Int32Array(dna.jointNames.length).fill(-1);
for (let i = 0; i < dna.jointNames.length; i++) {
  if (i === 0 || keepBoneName(dna.jointNames[i])) {
    oldToNewBone[i] = keptOldIndices.length;
    keptOldIndices.push(i);
  }
}
const foldOldToNew = new Int32Array(dna.jointNames.length);
for (let i = 0; i < dna.jointNames.length; i++) {
  let cur = i;
  while (oldToNewBone[cur] < 0 && cur > 0 && dna.jointHierarchy[cur] !== cur) {
    cur = dna.jointHierarchy[cur];
  }
  foldOldToNew[i] = Math.max(0, oldToNewBone[cur]);
}

const bones = keptOldIndices.map((oldIdx, newIdx) => {
  let pOld = dna.jointHierarchy[oldIdx];
  let parentNew = -1;
  if (newIdx > 0 && pOld !== oldIdx) {
    parentNew = foldOldToNew[pOld];
  }
  const name = canonicalBoneName(dna.jointNames[oldIdx]);
  return {
    name,
    parent: parentNew,
    kind: 'main',
    world: Array.from(dna.worldMats[oldIdx].elements),
  };
});

// 2. Build welded skin mesh positions (in metres, grounded so minY = 0)
const m = dna.mesh;
const skinVerts = m.px.length;
const basePositions = new Float32Array(skinVerts * 3);
let minY = Infinity;
let maxY = -Infinity;
for (let i = 0; i < skinVerts; i++) {
  const x = m.px[i] * dna.unitScale;
  const y = m.py[i] * dna.unitScale;
  const z = m.pz[i] * dna.unitScale;
  basePositions[i * 3] = x;
  basePositions[i * 3 + 1] = y;
  basePositions[i * 3 + 2] = z;
  if (y < minY) minY = y;
  if (y > maxY) maxY = y;
}
for (let i = 0; i < skinVerts; i++) basePositions[i * 3 + 1] -= minY;
for (const b of bones) b.world[13] -= minY;

// 3. Fold & normalize per-skin-vertex 8-bone skinning weights + anatomical region classification
const skinIdx8 = new Uint16Array(skinVerts * 8);
const skinW8 = new Float32Array(skinVerts * 8);
const regions = new Uint8Array(skinVerts);

for (let v = 0; v < skinVerts; v++) {
  const sw = m.skinWeights[v];
  const acc = new Map();
  for (let k = 0; k < sw.jointIndices.length; k++) {
    const w = sw.weights[k];
    if (w <= 1e-6) continue;
    const nb = foldOldToNew[sw.jointIndices[k]];
    acc.set(nb, (acc.get(nb) || 0) + w);
  }
  const sorted = [...acc.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8);
  let sum = 0;
  for (const [, w] of sorted) sum += w;
  if (sum <= 1e-6) {
    skinIdx8[v * 8] = 1; // pelvis fallback
    skinW8[v * 8] = 1;
    regions[v] = 0;
  } else {
    for (let k = 0; k < sorted.length; k++) {
      skinIdx8[v * 8 + k] = sorted[k][0];
      skinW8[v * 8 + k] = sorted[k][1] / sum;
    }
    regions[v] = regionForBoneName(bones[sorted[0][0]].name);
  }
}

// 4. Deduplicate render vertices by (posIdx, uvIdx) and triangulate faces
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
    // Pack UDIM tiles (e.g. head tile 1001 + body tile 1002) cleanly into [0..1]x[0..1]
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
const uvMap = new Uint16Array(uvMapList);
const uv = new Float32Array(uvList);
const tri = new Uint16Array(triList);
const skinTri = new Uint16Array(skinTriList);

// 5. Measure canonical landmarks from grounded skeleton + surface bounds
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

const eyeFromFace = (name, fallback) => {
  const p = faceJointPos.get(name);
  return p ? [p[0], p[1] - minY, p[2]] : fallback;
};
const eyeLCenter = eyeFromFace('FACIAL_L_Eye', [0.0305, headPos[1] + 0.059, headPos[2] + 0.081]);
const eyeRCenter = eyeFromFace('FACIAL_R_Eye', [-0.0305, headPos[1] + 0.059, headPos[2] + 0.081]);
const noseTipPos = eyeFromFace('FACIAL_C_NoseTip', [0, headPos[1] + 0.025, headPos[2] + 0.117]);

// Measure chin/jaw bottom from head region front vertices
let chinY = headPos[1] - 0.04;
let chinZ = headPos[2] + 0.085;
for (let v = 0; v < skinVerts; v++) {
  if (regions[v] !== 1) continue;
  const x = basePositions[v * 3];
  const y = basePositions[v * 3 + 1];
  const z = basePositions[v * 3 + 2];
  if (Math.abs(x) < 0.02 && z > headPos[2] + 0.05 && y < chinY) {
    chinY = y;
    chinZ = z;
  }
}

const heightM = maxY - minY;
const shoulderHalfW = Math.abs(shL[0] - shR[0]) * 0.5;
const landmarks = {
  pelvis: pelvisPos,
  spine: spinePos,
  chest: chestPos,
  neck: neckPos,
  head: [0, (headPos[1] + heightM) * 0.5, headPos[2]],
  jaw: [0, chinY, chinZ],
  crown: [0, heightM, headPos[2]],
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
  breastL: [shoulderHalfW * 0.52, chestPos[1] + 0.03, chestPos[2] + 0.11],
  breastR: [-shoulderHalfW * 0.52, chestPos[1] + 0.03, chestPos[2] + 0.11],
};

const meta = {
  format: 'parahuman-external-body/1',
  id: 'metahuman',
  label: 'MetaHuman Base (Archetype LOD1)',
  description: `Extracted from ${path.basename(dnaPath)} (${m.name}, ${skinVerts} verts, ${bones.length} bones).`,
  rigProfile: `parahuman-metahuman-${bones.length}-v1`,
  skinStrategy: 'solid-palette',
  skinVerts,
  renderVerts,
  triangles: tri.length / 3,
  uTiles,
  eyeL: { center: eyeLCenter, radius: 0.012 },
  eyeR: { center: eyeRCenter, radius: 0.012 },
  landmarks,
  bones,
};

const stats = writeAspack(outPath, meta, {
  basePositions,
  uvMap,
  uv,
  tri,
  skinTri,
  regions,
  skinIdx8,
  skinW8,
});

console.log(
  `[metahuman] wrote ${outPath} (${(stats.packedBytes / 1024).toFixed(1)} KB compressed from ${(stats.rawBytes / 1024).toFixed(1)} KB)`,
);
console.log(
  `[metahuman] skinVerts=${skinVerts}, renderVerts=${renderVerts}, tris=${tri.length / 3}, bones=${bones.length}, height=${heightM.toFixed(3)}m, uTiles=${uTiles}`,
);
