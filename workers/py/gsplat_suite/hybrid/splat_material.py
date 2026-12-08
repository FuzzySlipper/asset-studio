#!/usr/bin/env python3
"""Per-Gaussian occlusion, roughness and metalness for a lit hybrid figure, in its _ALBEDO alpha byte (rusty-engine #11211
visual round, experiment; read by the Engine when SplatAppearance.material is on).

    splat_material.py HYBRID.glb BASE_DIR OUT.glb [--rays 64] [--reach 0.30] [--ao-floor 0.2] [--metal steel|none]
                      [--skin-rough 0.55] [--cloth-rough 0.9] [--leather-rough 0.6] [--metal-rough 0.35]

- Occlusion: rays from each Gaussian, 3 mm out along its _NORMAL, over a cosine hemisphere, at the base mesh (BASE_DIR/base.npz);
  a hit within --reach occludes by (1 - distance / reach). Kept above --ao-floor.
- Material by albedo colour (HSV): skin (warm hue, mid saturation), leather (brown, darker), cloth (the rest), and with
  --metal steel the low-saturation greys of mid value as steel (metal, --metal-rough).
The byte: occlusion in the high nibble (0..15), roughness in bits 3..1 (0.15 + 0.85 * k / 7), metal in bit 0.
Writes OUT.glb and OUT.glb.json (the class shares).
"""
import argparse
import colorsys
import json
import struct
import os
import sys
from pathlib import Path

import numpy as np
import open3d as o3d

sys.path.insert(0, os.environ.get('SPLAT_SCAFFOLD_TOOLS', str(Path(__file__).resolve().parent.parent / 'scaffold')))
from core_extract import pack  # noqa: E402

CT = {5126: np.float32, 5125: np.uint32, 5123: np.uint16, 5121: np.uint8}
NC = {'SCALAR': 1, 'VEC2': 2, 'VEC3': 3, 'VEC4': 4, 'MAT4': 16}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('glb'); ap.add_argument('base', type=Path); ap.add_argument('out', type=Path)
    ap.add_argument('--rays', type=int, default=64); ap.add_argument('--reach', type=float, default=0.30)
    ap.add_argument('--ao-floor', type=float, default=0.2); ap.add_argument('--metal', default='none')
    ap.add_argument('--skin-rough', type=float, default=0.55); ap.add_argument('--cloth-rough', type=float, default=0.9)
    ap.add_argument('--leather-rough', type=float, default=0.6); ap.add_argument('--metal-rough', type=float, default=0.35)
    a = ap.parse_args()
    d = Path(a.glb).read_bytes(); n = struct.unpack_from('<I', d, 12)[0]
    g = json.loads(d[20:20 + n]); blob = bytearray(d[20 + n + 8:])

    def view(i):
        acc = g['accessors'][i]; v = g['bufferViews'][acc['bufferView']]; dt = np.dtype(CT[acc['componentType']]); w = NC[acc['type']]
        off = v.get('byteOffset', 0) + acc.get('byteOffset', 0)
        return off, np.frombuffer(bytes(blob[off:off + acc['count'] * w * dt.itemsize]), dt).reshape(acc['count'], w).copy()

    splat = next(p for m in g['meshes'] for p in m['primitives'] if p.get('mode') == 0)
    if '_ALBEDO' not in splat['attributes']:
        # an unlit figure (a creature on its own rig, rusty-dagger #11392) draws its baked _COLOR: no material to pack
        Path(a.out).write_bytes(d)
        print('no _ALBEDO: an unlit figure keeps its baked colour, written unchanged')
        return
    _, P = view(splat['attributes']['POSITION']); _, Nn = view(splat['attributes']['_NORMAL'])
    aoff, alb = view(splat['attributes']['_ALBEDO'])
    P = P.astype(np.float64); Nn = Nn.astype(np.float64)
    B = np.load(a.base / 'base.npz')
    m = o3d.t.geometry.TriangleMesh(); m.vertex.positions = o3d.core.Tensor(B['V'].astype(np.float32))
    m.triangle.indices = o3d.core.Tensor(B['F'].astype(np.int32))
    scene = o3d.t.geometry.RaycastingScene(); scene.add_triangles(m)
    from ambient_occlusion import occlusion
    ao = np.maximum(occlusion(scene, P + 0.001 * Nn, Nn, a.rays, a.reach, np.random.default_rng(1)), a.ao_floor)
    rgb = alb[:, :3].astype(np.float64) / 255
    hsv = np.array([colorsys.rgb_to_hsv(*c) for c in rgb])
    h, s, v = hsv[:, 0] * 360, hsv[:, 1], hsv[:, 2]
    skin = ((h < 35) | (h > 345)) & (s > 0.22) & (s < 0.65) & (v > 0.35)
    leather = ((h >= 15) & (h < 50)) & (s > 0.3) & (v <= 0.45) & ~skin
    steel = np.zeros(len(P), bool)
    if a.metal == 'steel':
        steel = (s < 0.16) & (v > 0.18) & (v < 0.75)
    rough = np.full(len(P), a.cloth_rough); rough[leather] = a.leather_rough; rough[skin] = a.skin_rough; rough[steel] = a.metal_rough
    k = np.clip(np.rint((rough - 0.15) / 0.85 * 7), 0, 7).astype(np.int64)
    byte = (np.clip(np.rint(ao * 15), 0, 15).astype(np.int64) << 4) | (k << 1) | steel.astype(np.int64)
    alb[:, 3] = byte.astype(np.uint8)
    blob[aoff:aoff + alb.nbytes] = alb.tobytes()
    g['asset'].setdefault('extras', {}).setdefault('hybrid', {})['material'] = {
        'albedo_alpha': 'occlusion<<4 | roughness<<1 | metal', 'metal': a.metal}
    pack(a.out, g, blob)
    rep = {'gaussians': int(len(P)), 'ao_mean': round(float(ao.mean()), 3), 'ao_p10': round(float(np.percentile(ao, 10)), 3),
           'skin': round(float(skin.mean()), 3), 'leather': round(float(leather.mean()), 3), 'steel': round(float(steel.mean()), 3)}
    Path(str(a.out) + '.json').write_text(json.dumps(rep, indent=1) + '\n'); print(rep)


if __name__ == '__main__':
    main()
