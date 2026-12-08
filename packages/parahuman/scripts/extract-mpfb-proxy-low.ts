/**
 * Offline extractor for the official CC0 MakeHuman / MPFB2 low-poly proxy
 * topologies (`male1591` and `female1605` from `makehuman_system_assets_cc0.zip`).
 *
 * Writes `mpfb-proxy-low.json` next to the files from `extract-mpfb-kernel.ts`,
 * whose `mpfb-mesh.json` it reads for the region mask, so run that one first.
 *
 * Usage (Node 23.6+ runs the TypeScript directly):
 *   node scripts/extract-mpfb-proxy-low.ts --mpfb <mpfb2/src/mpfb/data> [--proxies <dir-with-male1591-and-female1605>] [--out <json-dir>]
 *
 * `--mpfb` falls back to MPFB2_DATA_DIR. `--proxies` falls back to MH_PROXYMESHES_DIR,
 * then to `packages/parahuman-data/sources/proxymeshes`.
 * `--out` defaults to `.mpfb-json/` in this package (gitignored).
 */
import { unzlibSync, zlibSync } from 'fflate';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const N_SKIN = 13380;

function packTyped(arr: ArrayBufferView): string {
  const bytes = new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength);
  return Buffer.from(zlibSync(bytes, { level: 9 })).toString('base64');
}

function unpackUint8(b64: string): Uint8Array {
  const raw = unzlibSync(Uint8Array.from(Buffer.from(b64, 'base64')));
  const copy = new Uint8Array(raw.byteLength);
  copy.set(raw);
  return copy;
}

interface ClosestTriHit {
  a: number;
  b: number;
  c: number;
  w0: number;
  w1: number;
  w2: number;
  px: number;
  py: number;
  pz: number;
  dist2: number;
}

/** Exact closest point + barycentric coords on a 3D triangle (Ericson, Real-Time Collision Detection). */
function closestPointOnTriangle(
  qx: number, qy: number, qz: number,
  ax: number, ay: number, az: number,
  bx: number, by: number, bz: number,
  cx: number, cy: number, cz: number,
): [number, number, number, number, number, number] {
  const abx = bx - ax, aby = by - ay, abz = bz - az;
  const acx = cx - ax, acy = cy - ay, acz = cz - az;
  const apx = qx - ax, apy = qy - ay, apz = qz - az;
  const d1 = abx * apx + aby * apy + abz * apz;
  const d2 = acx * apx + acy * apy + acz * apz;
  if (d1 <= 0 && d2 <= 0) return [1, 0, 0, ax, ay, az];

  const bpx = qx - bx, bpy = qy - by, bpz = qz - bz;
  const d3 = abx * bpx + aby * bpy + abz * bpz;
  const d4 = acx * bpx + acy * bpy + acz * bpz;
  if (d3 >= 0 && d4 <= d3) return [0, 1, 0, bx, by, bz];

  const vc = d1 * d4 - d3 * d2;
  if (vc <= 0 && d1 >= 0 && d3 <= 0) {
    const v = d1 / (d1 - d3);
    return [1 - v, v, 0, ax + v * abx, ay + v * aby, az + v * abz];
  }

  const cpx = qx - cx, cpy = qy - cy, cpz = qz - cz;
  const d5 = abx * cpx + aby * cpy + abz * cpz;
  const d6 = acx * cpx + acy * cpy + acz * cpz;
  if (d6 >= 0 && d5 <= d6) return [0, 0, 1, cx, cy, cz];

  const vb = d5 * d2 - d1 * d6;
  if (vb <= 0 && d2 >= 0 && d6 <= 0) {
    const w = d2 / (d2 - d6);
    return [1 - w, 0, w, ax + w * acx, ay + w * acy, az + w * acz];
  }

  const va = d3 * d6 - d5 * d4;
  if (va <= 0 && (d4 - d3) >= 0 && (d5 - d6) >= 0) {
    const w = (d4 - d3) / ((d4 - d3) + (d5 - d6));
    return [0, 1 - w, w, bx + w * (cx - bx), by + w * (cy - by), bz + w * (cz - bz)];
  }

  const denom = 1 / (va + vb + vc);
  const v = vb * denom;
  const w = vc * denom;
  const u = 1 - v - w;
  return [u, v, w, ax + abx * v + acx * w, ay + aby * v + acy * w, az + abz * v + acz * w];
}

function parseAllBaseObj(baseObjPath: string): {
  allV: [number, number, number][];
  bodyTris: [number, number, number][];
} {
  const text = readFileSync(baseObjPath, 'utf8');
  const allV: [number, number, number][] = [];
  const bodyTris: [number, number, number][] = [];
  let group = '';
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith('v ')) {
      const p = line.split(/\s+/);
      allV.push([Number(p[1]) * 0.1, Number(p[2]) * 0.1, Number(p[3]) * 0.1]);
    } else if (line.startsWith('g ')) {
      group = line.slice(2).trim();
    } else if (line.startsWith('f ') && group === 'body') {
      const idx = line.split(/\s+/).slice(1).map((t) => Number(t.split('/')[0]) - 1);
      for (let k = 1; k + 1 < idx.length; k++) {
        bodyTris.push([idx[0], idx[k], idx[k + 1]]);
      }
    }
  }
  return { allV, bodyTris };
}

interface ScaleTriple {
  v0: number;
  v1: number;
  refM: number;
}

interface PackedProxyVariant {
  id: string;
  license: 'CC0-1.0';
  source: string;
  skinVerts: number;
  renderVerts: number;
  triangles: number;
  xScale: [number, number, number];
  yScale: [number, number, number];
  zScale: [number, number, number];
  uvMap: string;
  uv: string;
  tri: string;
  skinTri: string;
  srcV: string;
  srcW: string;
  offset: string;
  regions: string;
}

function packProxyVariant(
  id: string,
  objPath: string,
  proxyPath: string,
  allBaseV: [number, number, number][],
  bodyTris: [number, number, number][],
  baseRegions: Uint8Array,
): PackedProxyVariant {
  // 1. Parse proxy OBJ for UV-split render topology
  const objText = readFileSync(objPath, 'utf8');
  const rawVCount = objText.split(/\r?\n/).filter((l) => l.trim().startsWith('v ')).length;
  const allVT: [number, number][] = [];
  const faces: [number, number][][] = [];
  for (const raw of objText.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith('vt ')) {
      const p = line.split(/\s+/);
      allVT.push([Number(p[1]), Number(p[2])]);
    } else if (line.startsWith('f ')) {
      const toks = line.split(/\s+/).slice(1);
      const face: [number, number][] = toks.map((t) => {
        const [vs, vts] = t.split('/');
        return [Number(vs) - 1, vts ? Number(vts) - 1 : 0];
      });
      faces.push(face);
    }
  }

  const pairToRender = new Map<string, number>();
  const uvMapList: number[] = [];
  const uvList: number[] = [];
  const triList: number[] = [];
  const skinTriList: number[] = [];

  const getRenderIdx = (vi: number, vti: number): number => {
    const key = `${vi}:${vti}`;
    const existing = pairToRender.get(key);
    if (existing !== undefined) return existing;
    const rid = uvMapList.length;
    pairToRender.set(key, rid);
    uvMapList.push(vi);
    const uvPair = allVT[vti] ?? [0, 0];
    uvList.push(uvPair[0], uvPair[1]);
    return rid;
  };

  for (const face of faces) {
    if (face.length < 3) continue;
    const [v0, vt0] = face[0];
    const r0 = getRenderIdx(v0, vt0);
    for (let k = 1; k + 1 < face.length; k++) {
      const [v1, vt1] = face[k];
      const [v2, vt2] = face[k + 1];
      const r1 = getRenderIdx(v1, vt1);
      const r2 = getRenderIdx(v2, vt2);
      triList.push(r0, r1, r2);
      skinTriList.push(v0, v1, v2);
    }
  }

  // 2. Parse .proxy barycentric binding file
  const prxLines = readFileSync(proxyPath, 'utf8').split(/\r?\n/);
  let xScale: ScaleTriple = { v0: 5399, v1: 11998, refM: 0.1398 };
  let yScale: ScaleTriple = { v0: 791, v1: 881, refM: 0.22048 };
  let zScale: ScaleTriple = { v0: 962, v1: 5320, refM: 0.18461 };
  let vertsStart = -1;
  for (let i = 0; i < prxLines.length; i++) {
    const line = prxLines[i].trim();
    if (!line || line.startsWith('#')) continue;
    const p = line.split(/\s+/);
    if (p[0] === 'x_scale') xScale = { v0: Number(p[1]), v1: Number(p[2]), refM: Number(p[3]) * 0.1 };
    else if (p[0] === 'y_scale') yScale = { v0: Number(p[1]), v1: Number(p[2]), refM: Number(p[3]) * 0.1 };
    else if (p[0] === 'z_scale') zScale = { v0: Number(p[1]), v1: Number(p[2]), refM: Number(p[3]) * 0.1 };
    else if (p[0] === 'verts' && p[1] === '0') {
      vertsStart = i + 1;
      break;
    }
  }
  if (vertsStart < 0) throw new Error(`No 'verts 0' section found in ${proxyPath}`);

  // Scale ratios on neutral base.obj (in metres)
  const baseXSize = Math.abs(allBaseV[xScale.v0][0] - allBaseV[xScale.v1][0]) / xScale.refM;
  const baseYSize = Math.abs(allBaseV[yScale.v0][1] - allBaseV[yScale.v1][1]) / yScale.refM;
  const baseZSize = Math.abs(allBaseV[zScale.v0][2] - allBaseV[zScale.v1][2]) / zScale.refM;

  const srcV = new Uint16Array(rawVCount * 3);
  const srcW = new Float32Array(rawVCount * 3);
  const offset = new Float32Array(rawVCount * 3);
  const regions = new Uint8Array(rawVCount);
  const evalBasePos = new Float32Array(rawVCount * 3);

  let vi = 0;
  let reprojected = 0;
  for (let i = vertsStart; i < prxLines.length && vi < rawVCount; i++) {
    const line = prxLines[i].trim();
    if (!line || line.startsWith('#')) continue;
    const p = line.split(/\s+/);
    let a: number, b: number, c: number;
    let w0: number, w1: number, w2: number;
    let oxM: number, oyM: number, ozM: number;

    if (p.length === 1 && /^\d+$/.test(p[0])) {
      a = b = c = Number(p[0]);
      w0 = 1; w1 = 0; w2 = 0;
      oxM = oyM = ozM = 0;
    } else if (p.length >= 9) {
      a = Number(p[0]); b = Number(p[1]); c = Number(p[2]);
      w0 = Number(p[3]); w1 = Number(p[4]); w2 = Number(p[5]);
      // .proxy offsets are in MakeHuman decimetres -> metres
      oxM = Number(p[6]) * 0.1;
      oyM = Number(p[7]) * 0.1;
      ozM = Number(p[8]) * 0.1;
    } else {
      break;
    }

    // Evaluate exact position on neutral base.obj (including helper-tongue verts if >= N_SKIN)
    const va = allBaseV[a], vb = allBaseV[b], vc = allBaseV[c];
    const px = w0 * va[0] + w1 * vb[0] + w2 * vc[0] + oxM * baseXSize;
    const py = w0 * va[1] + w1 * vb[1] + w2 * vc[1] + oyM * baseYSize;
    const pz = w0 * va[2] + w1 * vb[2] + w2 * vc[2] + ozM * baseZSize;

    if (a >= N_SKIN || b >= N_SKIN || c >= N_SKIN) {
      // Re-project onto closest triangle of the 13,380-vert body mesh so 100% of refs stay in [0, N_SKIN)
      let best: ClosestTriHit = { a: 0, b: 0, c: 0, w0: 1, w1: 0, w2: 0, px: 0, py: 0, pz: 0, dist2: Infinity };
      for (let t = 0; t < bodyTris.length; t++) {
        const [ta, tb, tc] = bodyTris[t];
        const pta = allBaseV[ta], ptb = allBaseV[tb], ptc = allBaseV[tc];
        const [bu, bv, bw, cx, cy, cz] = closestPointOnTriangle(
          px, py, pz,
          pta[0], pta[1], pta[2],
          ptb[0], ptb[1], ptb[2],
          ptc[0], ptc[1], ptc[2],
        );
        const dx = px - cx, dy = py - cy, dz = pz - cz;
        const d2 = dx * dx + dy * dy + dz * dz;
        if (d2 < best.dist2) {
          best = { a: ta, b: tb, c: tc, w0: bu, w1: bv, w2: bw, px: cx, py: cy, pz: cz, dist2: d2 };
        }
      }
      a = best.a; b = best.b; c = best.c;
      w0 = best.w0; w1 = best.w1; w2 = best.w2;
      oxM = (px - best.px) / baseXSize;
      oyM = (py - best.py) / baseYSize;
      ozM = (pz - best.pz) / baseZSize;
      reprojected++;
    }

    // Normalize weights to exact sum 1.0
    const wSum = w0 + w1 + w2;
    if (wSum > 1e-8) {
      w0 /= wSum; w1 /= wSum; w2 /= wSum;
    } else {
      w0 = 1; w1 = 0; w2 = 0;
    }

    srcV[vi * 3] = a;
    srcV[vi * 3 + 1] = b;
    srcV[vi * 3 + 2] = c;
    srcW[vi * 3] = w0;
    srcW[vi * 3 + 1] = w1;
    srcW[vi * 3 + 2] = w2;
    offset[vi * 3] = oxM;
    offset[vi * 3 + 1] = oyM;
    offset[vi * 3 + 2] = ozM;

    const domV = w0 >= w1 && w0 >= w2 ? a : w1 >= w2 ? b : c;
    regions[vi] = baseRegions[domV] ?? 0;

    evalBasePos[vi * 3] = px;
    evalBasePos[vi * 3 + 1] = py;
    evalBasePos[vi * 3 + 2] = pz;
    vi++;
  }

  if (vi !== rawVCount) {
    throw new Error(`${id}: expected ${rawVCount} proxy vertex mappings, parsed ${vi}`);
  }

  // Verify signed volume (positive = outward CCW winding)
  let signedVol6 = 0;
  for (let t = 0; t < skinTriList.length; t += 3) {
    const i0 = skinTriList[t] * 3;
    const i1 = skinTriList[t + 1] * 3;
    const i2 = skinTriList[t + 2] * 3;
    const ax = evalBasePos[i0], ay = evalBasePos[i0 + 1], az = evalBasePos[i0 + 2];
    const bx = evalBasePos[i1], by = evalBasePos[i1 + 1], bz = evalBasePos[i1 + 2];
    const cx = evalBasePos[i2], cy = evalBasePos[i2 + 1], cz = evalBasePos[i2 + 2];
    signedVol6 += ax * (by * cz - bz * cy) + ay * (bz * cx - bx * cz) + az * (bx * cy - by * cx);
  }
  const volLiters = (signedVol6 / 6) * 1000;
  console.log(
    `[extract-proxy-low] ${id}: skinVerts=${rawVCount}, renderVerts=${uvMapList.length}, tris=${triList.length / 3}, reprojected=${reprojected}, vol=${volLiters.toFixed(2)} L`,
  );
  if (volLiters <= 0) {
    throw new Error(`${id}: inverted winding detected (signed volume ${volLiters.toFixed(2)} L <= 0)`);
  }

  return {
    id,
    license: 'CC0-1.0',
    source: `makehuman_system_assets_cc0/proxymeshes/${id}`,
    skinVerts: rawVCount,
    renderVerts: uvMapList.length,
    triangles: triList.length / 3,
    xScale: [xScale.v0, xScale.v1, xScale.refM],
    yScale: [yScale.v0, yScale.v1, yScale.refM],
    zScale: [zScale.v0, zScale.v1, zScale.refM],
    uvMap: packTyped(Uint16Array.from(uvMapList)),
    uv: packTyped(Float32Array.from(uvList)),
    tri: packTyped(Uint16Array.from(triList)),
    skinTri: packTyped(Uint16Array.from(skinTriList)),
    srcV: packTyped(srcV),
    srcW: packTyped(srcW),
    offset: packTyped(offset),
    regions: packTyped(regions),
  };
}

function main(): void {
  const args = process.argv.slice(2);
  const getArg = (flag: string, fallback: string): string => {
    const i = args.indexOf(flag);
    return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
  };

  const requiredDir = (flag: string, envName: string, what: string, fallback = ''): string => {
    const value = getArg(flag, process.env[envName] ?? fallback);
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
  };

  const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const mpfbRoot = requiredDir('--mpfb', 'MPFB2_DATA_DIR', 'MPFB2 data directory (mpfb2/src/mpfb/data)');
  const proxiesDir = requiredDir(
    '--proxies',
    'MH_PROXYMESHES_DIR',
    'MakeHuman proxymeshes directory',
    resolve(packageRoot, '..', 'parahuman-data', 'sources', 'proxymeshes'),
  );
  const basePath = join(mpfbRoot, '3dobjs', 'base.obj');
  const jsonDir = resolve(getArg('--out', join(packageRoot, '.mpfb-json')));
  const outPath = join(jsonDir, 'mpfb-proxy-low.json');
  const meshJsonPath = join(jsonDir, 'mpfb-mesh.json');
  if (!existsSync(meshJsonPath)) {
    console.error(`${meshJsonPath} not found. Run extract-mpfb-kernel.ts into the same --out directory first.`);
    process.exit(1);
  }

  const meshJson = JSON.parse(readFileSync(meshJsonPath, 'utf8')) as { regions: string };
  const baseRegions = unpackUint8(meshJson.regions);
  const { allV, bodyTris } = parseAllBaseObj(basePath);

  const male = packProxyVariant(
    'male1591',
    join(proxiesDir, 'male1591', 'male1591.obj'),
    join(proxiesDir, 'male1591', 'male1591.proxy'),
    allV,
    bodyTris,
    baseRegions,
  );
  const female = packProxyVariant(
    'female1605',
    join(proxiesDir, 'female1605', 'female1605.obj'),
    join(proxiesDir, 'female1605', 'female1605.proxy'),
    allV,
    bodyTris,
    baseRegions,
  );

  const payload = {
    format: 'parahuman-mpfb-proxy-low/1',
    license: 'CC0-1.0',
    variants: {
      male: male,
      female: female,
    },
  };

  mkdirSync(dirname(outPath), { recursive: true });
  const serialized = JSON.stringify(payload);
  writeFileSync(outPath, serialized);
  console.log(`[extract-proxy-low] wrote ${outPath} (${(serialized.length / 1024).toFixed(1)} KiB)`);
}

main();
