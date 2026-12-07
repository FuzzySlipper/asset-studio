import {
  parseGlb,
  readGlbAccessorAsFloat32,
  readGlbIndices,
  resolveEngineVdtmBundle,
  type EngineVdtmManifest,
} from '@asset-studio/core';
import { decodePng16ToRg8, decodePngRgba } from './engine/vdtm-viewport.js';

function sliceGridTiles(
  atlas: Uint8Array,
  atlasW: number,
  atlasH: number,
  cols: number,
  rows: number,
  viewCount: number,
  bytesPerPixel: number,
): { tiles: Uint8Array[]; tileW: number; tileH: number } {
  const tileW = Math.floor(atlasW / cols);
  const tileH = Math.floor(atlasH / rows);
  const tiles: Uint8Array[] = [];
  for (let v = 0; v < viewCount; v++) {
    const c = v % cols;
    const r = Math.floor(v / cols);
    const tile = new Uint8Array(tileW * tileH * bytesPerPixel);
    for (let y = 0; y < tileH; y++) {
      const srcOff = ((r * tileH + y) * atlasW + c * tileW) * bytesPerPixel;
      const dstOff = y * tileW * bytesPerPixel;
      tile.set(atlas.subarray(srcOff, srcOff + tileW * bytesPerPixel), dstOff);
    }
    tiles.push(tile);
  }
  return { tiles, tileW, tileH };
}

function readPngDimensions(bytes: Uint8Array): [number, number] {
  if (bytes.byteLength < 24) throw new Error('PNG buffer too short');
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return [dv.getUint32(16, false), dv.getUint32(20, false)];
}

/**
 * Loads an `rvdtm-engine-v1` bundle (`.vdtm` JSON + `.vdtm.glb` + 6x4 color/depth PNG atlases,
 * as shipped in `rusty-tales` modules) into the exact parsed structure rendered by `VdtmViewport`.
 */
export async function loadEngineVdtmBundle(manifestUrl: string): Promise<Record<string, unknown>> {
  const resp = await fetch(manifestUrl);
  if (!resp.ok) throw new Error(`HTTP ${resp.status} loading ${manifestUrl}`);
  const manifest = (await resp.json()) as EngineVdtmManifest;
  const bundle = resolveEngineVdtmBundle(manifest, new URL(manifestUrl, globalThis.location?.href ?? 'http://localhost/').href);

  const [meshResp, colorResp, depthResp] = await Promise.all([
    fetch(bundle.meshUrl),
    fetch(bundle.colorUrl),
    fetch(bundle.depthUrl),
  ]);
  if (!meshResp.ok) throw new Error(`HTTP ${meshResp.status} loading ${bundle.meshUrl}`);
  if (!colorResp.ok) throw new Error(`HTTP ${colorResp.status} loading ${bundle.colorUrl}`);
  if (!depthResp.ok) throw new Error(`HTTP ${depthResp.status} loading ${bundle.depthUrl}`);

  const [meshBuf, colorBuf, depthBuf] = await Promise.all([
    meshResp.arrayBuffer(),
    colorResp.arrayBuffer(),
    depthResp.arrayBuffer(),
  ]);

  const glb = parseGlb(meshBuf);
  const prims = (glb.json.meshes ?? []).flatMap((m) => m.primitives);
  if (!prims.length) throw new Error('rvdtm-engine-v1 GLB contains no primitives');

  // Merge all primitives into the 32-byte interleaved RvdtmVertex buffer
  let totalVerts = 0;
  let totalIndices = 0;
  const extracted = prims.map((prim) => {
    const pos = readGlbAccessorAsFloat32(glb, prim.attributes.POSITION);
    const count = pos.length / 3;
    const norm =
      prim.attributes.NORMAL !== undefined
        ? readGlbAccessorAsFloat32(glb, prim.attributes.NORMAL)
        : new Float32Array(count * 3);
    const joints =
      prim.attributes.JOINTS_0 !== undefined
        ? readGlbAccessorAsFloat32(glb, prim.attributes.JOINTS_0)
        : new Float32Array(count * 4);
    const weights =
      prim.attributes.WEIGHTS_0 !== undefined
        ? readGlbAccessorAsFloat32(glb, prim.attributes.WEIGHTS_0)
        : new Float32Array(count * 4);
    const idx =
      prim.indices !== undefined
        ? readGlbIndices(glb, prim.indices)
        : Uint32Array.from({ length: count }, (_, i) => i);
    const baseVertex = totalVerts;
    totalVerts += count;
    totalIndices += idx.length;
    return { pos, norm, joints, weights, idx, count, baseVertex };
  });

  const vertexBytes = new Uint8Array(totalVerts * 32);
  const vdv = new DataView(vertexBytes.buffer);
  const indices = new Uint16Array(totalIndices);
  let idxWrite = 0;
  let vWrite = 0;

  for (const p of extracted) {
    for (let i = 0; i < p.count; i++) {
      const off = vWrite * 32;
      vdv.setFloat32(off + 0, p.pos[i * 3 + 0], true);
      vdv.setFloat32(off + 4, p.pos[i * 3 + 1], true);
      vdv.setFloat32(off + 8, p.pos[i * 3 + 2], true);
      const nx = p.norm[i * 3 + 0] || 0;
      const ny = p.norm[i * 3 + 1] || 0;
      const nz = p.norm[i * 3 + 2] || 1;
      vdv.setFloat32(off + 12, nx, true);
      vdv.setFloat32(off + 16, ny, true);
      vdv.setFloat32(off + 20, nz, true);

      const b0 = Math.min(31, Math.max(0, Math.round(p.joints[i * 4 + 0] ?? 0)));
      const b1 = Math.min(31, Math.max(0, Math.round(p.joints[i * 4 + 1] ?? 0)));
      const b2 = Math.min(31, Math.max(0, Math.round(p.joints[i * 4 + 2] ?? 0)));
      const b3 = Math.min(31, Math.max(0, Math.round(p.joints[i * 4 + 3] ?? 0)));
      vertexBytes[off + 24] = b0;
      vertexBytes[off + 25] = b1;
      vertexBytes[off + 26] = b2;
      vertexBytes[off + 27] = b3;

      const w0 = p.weights[i * 4 + 0] ?? 1;
      const w1 = p.weights[i * 4 + 1] ?? 0;
      const w2 = p.weights[i * 4 + 2] ?? 0;
      const w3 = p.weights[i * 4 + 3] ?? 0;
      const wSum = w0 + w1 + w2 + w3 || 1;
      vertexBytes[off + 28] = Math.round((w0 / wSum) * 255);
      vertexBytes[off + 29] = Math.round((w1 / wSum) * 255);
      vertexBytes[off + 30] = Math.round((w2 / wSum) * 255);
      vertexBytes[off + 31] = Math.round((w3 / wSum) * 255);
      vWrite++;
    }
    for (let k = 0; k < p.idx.length; k++) {
      indices[idxWrite++] = p.baseVertex + p.idx[k];
    }
  }

  const colorPngBytes = new Uint8Array(colorBuf);
  const depthPngBytes = new Uint8Array(depthBuf);
  const [colorW, colorH] = readPngDimensions(colorPngBytes);
  const [depthW, depthH] = readPngDimensions(depthPngBytes);

  const [colorAtlas, depthAtlas] = await Promise.all([
    decodePngRgba(colorPngBytes, colorW, colorH) as Promise<Uint8Array>,
    decodePng16ToRg8(depthPngBytes, depthW, depthH) as Promise<Uint8Array>,
  ]);

  const [cols, rows] = manifest.grid;
  const viewCount = manifest.views;
  const { tiles: colorRgbas, tileW: texWidth, tileH: texHeight } = sliceGridTiles(
    colorAtlas,
    colorW,
    colorH,
    cols,
    rows,
    viewCount,
    4,
  );
  const { tiles: depthRg8s, tileW: depthWidth, tileH: depthHeight } = sliceGridTiles(
    depthAtlas,
    depthW,
    depthH,
    cols,
    rows,
    viewCount,
    2,
  );

  // Reconstruct calibrated view cameras matching rvdtm-engine-v1 turntable math
  const pitchRad = (manifest.pitch_deg * Math.PI) / 180;
  const cp = Math.cos(pitchRad);
  const sp = Math.sin(pitchRad);
  const views = [];
  for (let i = 0; i < viewCount; i++) {
    const yawDeg = manifest.yaw0_deg + i * manifest.yaw_step_deg;
    const yawRad = (yawDeg * Math.PI) / 180;
    const sy = Math.sin(yawRad);
    const cy = Math.cos(yawRad);
    const vToCam: [number, number, number] = [sy * cp, sp, cy * cp];
    const right: [number, number, number] = [cy, 0, -sy];
    const up: [number, number, number] = [-sy * sp, cp, -cy * sp];
    const location: [number, number, number] = [
      manifest.target[0] + vToCam[0] * 3.0,
      manifest.target[1] + vToCam[1] * 3.0,
      manifest.target[2] + vToCam[2] * 3.0,
    ];
    views.push({
      azimuth_deg: yawDeg,
      pitch_deg: manifest.pitch_deg,
      v_to_cam: vToCam,
      right,
      up,
      location,
      target: manifest.target,
      ortho_scale: manifest.ortho_scale,
      uv_min: manifest.uv_min,
      uv_max: manifest.uv_max,
    });
  }

  const boneNames = (glb.json.skins?.[0]?.joints ?? []).map(
    (jIdx) => glb.json.nodes?.[jIdx]?.name || `bone_${jIdx}`,
  );
  const fallbackBytes = new Uint8Array(totalVerts * 4);
  for (let i = 0; i < totalVerts; i++) {
    fallbackBytes[i * 4 + 0] = 128;
    fallbackBytes[i * 4 + 1] = 128;
    fallbackBytes[i * 4 + 2] = 128;
    fallbackBytes[i * 4 + 3] = 255;
  }

  const header = {
    name: manifestUrl.split('/').pop()?.replace(/\.vdtm$/i, '') || 'vdtm',
    vertex_count: totalVerts,
    index_count: totalIndices,
    body_only_indices: totalIndices,
    collar_end_index: totalIndices,
    tex_width: texWidth,
    tex_height: texHeight,
    depth_width: depthWidth,
    depth_height: depthHeight,
    z_min: manifest.z_min,
    z_max: manifest.z_max,
    target: manifest.target,
    ortho_scale: manifest.ortho_scale,
    pitch_deg: manifest.pitch_deg,
    bbox_min: manifest.bbox_min,
    bbox_max: manifest.bbox_max,
    bone_names: boneNames.length ? boneNames : undefined,
    unified_body: true,
    views,
  };

  return {
    header,
    diskBytes: meshBuf.byteLength + colorBuf.byteLength + depthBuf.byteLength,
    vramBytes:
      vertexBytes.byteLength +
      fallbackBytes.byteLength +
      indices.byteLength +
      viewCount * texWidth * texHeight * 4 +
      viewCount * depthWidth * depthHeight * 2,
    vertexBytes,
    fallbackBytes,
    indices,
    colorRgbas,
    depthRg8s,
    face: null,
    handParts: null,
    clips: {},
    wardrobe: bundle.wardrobe,
  };
}
