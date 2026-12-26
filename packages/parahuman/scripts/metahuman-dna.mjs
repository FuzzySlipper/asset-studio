// Shared reader for the body packs and the separate MetaHuman head.
import fs from 'node:fs';
import path from 'node:path';
import * as THREE from 'three';
import { readBodyBehavior, readJointBehavior } from './read-metahuman-behavior.mjs';

const DEG = Math.PI / 180;

export function discoverUeRoot() {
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
export function parseDnaBinary(buf, { meshIndices = [], positionsOnly = false, bodyBehavior = true, faceBehavior = false } = {}) {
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
  const behavior = bodyBehavior && !positionsOnly && wantSet.size
    ? readBodyBehavior({ section, raw, joints: jointNames, lodMap, f32, u16, u32, str, vec, u16vec, fvec, rotScale })
    : undefined;
  const face = faceBehavior ? {
    ...readJointBehavior({ section, u16, u16vec, fvec, vec }),
    raw, jrx, jry, jrz, rotScale,
  } : undefined;
  return { gen, ver, unitScale, jointNames, jointHierarchy, worldMats, meshNames, meshes, behavior, face };
}
