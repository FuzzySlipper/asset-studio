#!/usr/bin/env python3
"""The Engine splat GLB with a base mesh as a splatBaseMesh primitive on its skin (rusty-engine #11211 visual round, experiment).

    write_hybrid.py ID.glb BASE_DIR OUT.glb [--texture albedo|colour] [--roughness 0.85] [--normals-from-mesh BLEND]
                    [--splat-ao STRENGTH] [--drop-splats] [--hide-weapon 0.14 [--weapon-hand RightHand]]

BASE_DIR is base_mesh.py's output (base.npz, albedo.png, colour.png, optional normal.png and occlusion.png).

- --normals-from-mesh BLEND: each Gaussian's _NORMAL turns toward the normal of the nearest base-mesh point by BLEND (0..1).
- --splat-ao STRENGTH: each Gaussian's _ALBEDO darkens by the base mesh's ambient occlusion at it (base.npz 'ao' at the nearest
  vertex, from ambient_occlusion.py), mixed in at STRENGTH. A stand-in until the Engine reads occlusion per Gaussian.
- --drop-splats: the base mesh alone on the same skin (to see the mesh by itself).
- --hide-weapon R: Gaussians skinned mostly to the --weapon-hand and farther than R metres from it (a weapon rigid_weapon.py
  bound to the hand, past the fist) draw at opacity 0, so the weapon draws as the base mesh trim_base.py --keep-weapon R kept, painted, not as its few
  small Gaussians, which read fuzzy.
"""
import argparse
import json
import struct
import os
import sys
from pathlib import Path

import numpy as np
from scipy.spatial import cKDTree

sys.path.insert(0, os.environ.get('SPLAT_SCAFFOLD_TOOLS', str(Path(__file__).resolve().parent.parent / 'scaffold')))
from core_extract import pack, scaffold_joints, tidy  # noqa: E402

CT = {5126: np.float32, 5125: np.uint32, 5123: np.uint16, 5121: np.uint8}
NC = {'SCALAR': 1, 'VEC2': 2, 'VEC3': 3, 'VEC4': 4, 'MAT4': 16}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('glb'); ap.add_argument('base', type=Path); ap.add_argument('out', type=Path)
    ap.add_argument('--texture', default='albedo'); ap.add_argument('--roughness', type=float, default=0.85)
    ap.add_argument('--normals-from-mesh', type=float, default=0.0); ap.add_argument('--splat-ao', type=float, default=0.0)
    ap.add_argument('--unseen-dark', type=float, default=1.0,
                    help='texels no painting saw (BASE_DIR/seen.png) darken by (occlusion / --open) to this power, at least --unseen-floor (0: off)')
    ap.add_argument('--open', type=float, default=0.7); ap.add_argument('--unseen-floor', type=float, default=0.35)
    ap.add_argument('--drop-splats', action='store_true')
    ap.add_argument('--hide-weapon', type=float, default=0.0, help='hide the Gaussians on the weapon hand farther than this from it')
    ap.add_argument('--weapon-hand', default='RightHand')
    ap.add_argument('--detail-normals', type=float, default=0.0,
                    help='tilt each normal by the slope of the Gaussians\' height above the mesh round it, times this')
    ap.add_argument('--detail-radius', type=float, default=0.018)
    ap.add_argument('--vertex-colour', action='store_true', help='colour the mesh by base.npz vcol (bake_texture.py --per-vertex)')
    ap.add_argument('--under-colour', type=float, default=0.0,
                    help='colour the mesh by vertex from the opaque Gaussians within this many metres (a broad average, '
                         'the underlayer idea) instead of the baked texture')
    a = ap.parse_args()
    d = Path(a.glb).read_bytes(); n = struct.unpack_from('<I', d, 12)[0]
    g = json.loads(d[20:20 + n]); blob = bytearray(d[20 + n + 8:])
    B = np.load(a.base / 'base.npz')

    def read(i):
        acc = g['accessors'][i]; v = g['bufferViews'][acc['bufferView']]; dt = np.dtype(CT[acc['componentType']]); w = NC[acc['type']]
        off = v.get('byteOffset', 0) + acc.get('byteOffset', 0)
        return np.frombuffer(bytes(blob[off:off + acc['count'] * w * dt.itemsize]), dt).reshape(acc['count'], w).copy()

    def write(i, arr):
        acc = g['accessors'][i]; v = g['bufferViews'][acc['bufferView']]
        off = v.get('byteOffset', 0) + acc.get('byteOffset', 0); raw = np.ascontiguousarray(arr).tobytes()
        blob[off:off + len(raw)] = raw

    def add(arr, ct_, kind, target=None, bounds=False, norm=False):
        while len(blob) % 4: blob.append(0)
        raw = np.ascontiguousarray(arr).tobytes()
        g['bufferViews'].append({'buffer': 0, 'byteOffset': len(blob), 'byteLength': len(raw), **({'target': target} if target else {})})
        blob.extend(raw); acc = {'bufferView': len(g['bufferViews']) - 1, 'componentType': ct_, 'count': len(arr), 'type': kind}
        if bounds: acc['min'] = [float(x) for x in arr.min(0)]; acc['max'] = [float(x) for x in arr.max(0)]
        if norm: acc['normalized'] = True
        g['accessors'].append(acc); return len(g['accessors']) - 1

    def add_image(path, raw=None):
        while len(blob) % 4: blob.append(0)
        raw = path.read_bytes() if raw is None else raw; g['bufferViews'].append({'buffer': 0, 'byteOffset': len(blob), 'byteLength': len(raw)}); blob.extend(raw)
        g.setdefault('images', []).append({'bufferView': len(g['bufferViews']) - 1, 'mimeType': 'image/png'})
        g.setdefault('textures', []).append({'source': len(g['images']) - 1, 'sampler': 0})
        g.setdefault('samplers', [{'magFilter': 9729, 'minFilter': 9987, 'wrapS': 33071, 'wrapT': 33071}])
        return len(g['textures']) - 1

    def unseen_darkened(path):
        """The texture with the texels no painting saw (seen.png 0) darkened by the mesh's occlusion in linear light:
        (occlusion / --open)^--unseen-dark, at least --unseen-floor. A hood's or skirt's inside is unseen and enclosed; at
        the full power of 2 and no floor it went black and showed through thin splats as a hole (383-A, 2026-11-28)."""
        seen, occ = a.base / 'seen.png', a.base / 'occlusion.png'
        if not a.unseen_dark or not seen.exists() or not occ.exists():
            return None
        from io import BytesIO
        from PIL import Image
        img = np.asarray(Image.open(path).convert('RGBA'), np.float64) / 255.0
        size = img.shape[1], img.shape[0]
        unseen = np.asarray(Image.open(seen).convert('L').resize(size), np.float64) < 128
        ao = np.asarray(Image.open(occ).convert('L').resize(size), np.float64) / 255.0
        k = np.maximum(a.unseen_floor, np.clip(ao / a.open, 0, 1) ** a.unseen_dark)
        lin = np.where(img[..., :3] <= 0.04045, img[..., :3] / 12.92, ((img[..., :3] + 0.055) / 1.055) ** 2.4)
        lin[unseen] *= k[unseen, None]
        img[..., :3] = np.where(lin <= 0.0031308, lin * 12.92, 1.055 * np.clip(lin, 0, 1) ** (1 / 2.4) - 0.055)
        out = BytesIO(); Image.fromarray(np.clip(img * 255 + 0.5, 0, 255).astype(np.uint8), 'RGBA').save(out, 'PNG')
        return out.getvalue()

    body = next(m for m in g['meshes'] if any(p.get('mode') == 0 for p in m['primitives']))
    splat = next(p for p in body['primitives'] if p.get('mode') == 0)
    V, N = B['V'], B['N']
    if a.normals_from_mesh > 0 or a.splat_ao > 0 or a.detail_normals > 0:
        P = read(splat['attributes']['POSITION']).astype(np.float64)
        _, j = cKDTree(V).query(P)
        if a.normals_from_mesh > 0:
            old = read(splat['attributes']['_NORMAL']).astype(np.float64)
            new = (1 - a.normals_from_mesh) * old + a.normals_from_mesh * N[j]
            new /= np.maximum(np.linalg.norm(new, axis=1, keepdims=True), 1e-9)
            write(splat['attributes']['_NORMAL'], new.astype(np.float32))
        if a.detail_normals > 0:
            # height above the mesh along its normal at the nearest vertex; the slope of that height over the Gaussians
            # within --detail-radius (a weighted plane fit in the vertex's tangent plane) tilts the normal: folds and
            # creases the 2 cm smoothed _NORMAL leaves out
            base_n = N[j]; h = np.einsum('ij,ij->i', P - V[j], base_n)
            cur = read(splat['attributes']['_NORMAL']).astype(np.float64)
            tree = cKDTree(P); out = cur.copy()
            Ad = read(splat['attributes']['_COLOR'])[:, 3].astype(np.float64) / 255
            for i, nb in enumerate(tree.query_ball_point(P, a.detail_radius)):
                if len(nb) < 6:
                    continue
                nb = np.array(nb); n0 = base_n[i]
                t = np.cross(n0, [0, 1, 0] if abs(n0[1]) < 0.9 else [1, 0, 0]); t /= np.linalg.norm(t); b = np.cross(n0, t)
                d = P[nb] - P[i]; x = np.stack([d @ t, d @ b, np.ones(len(nb))], 1)
                w = Ad[nb] * np.exp(-0.5 * (np.linalg.norm(d, axis=1) / (0.5 * a.detail_radius)) ** 2)
                coef, *_ = np.linalg.lstsq(x * w[:, None], h[nb] * w, rcond=None)
                grad = np.clip(coef[:2], -1.5, 1.5) * a.detail_normals
                v = cur[i] - grad[0] * t - grad[1] * b
                out[i] = v / max(np.linalg.norm(v), 1e-9)
            write(splat['attributes']['_NORMAL'], out.astype(np.float32))
        if a.splat_ao > 0:
            ao = B['ao'][j]
            alb = read(splat['attributes']['_ALBEDO']).astype(np.float64) / 255
            lin = np.where(alb[:, :3] <= 0.04045, alb[:, :3] / 12.92, ((alb[:, :3] + 0.055) / 1.055) ** 2.4)
            lin *= (1 - a.splat_ao + a.splat_ao * ao)[:, None]
            s = np.where(lin <= 0.0031308, lin * 12.92, 1.055 * lin ** (1 / 2.4) - 0.055)
            alb[:, :3] = s
            write(splat['attributes']['_ALBEDO'], np.clip(np.rint(alb * 255), 0, 255).astype(np.uint8))
    hidden = 0
    if a.hide_weapon > 0:
        P = read(splat['attributes']['POSITION']).astype(np.float64)
        Js = read(splat['attributes']['JOINTS_0']).astype(np.int64); Ws = read(splat['attributes']['WEIGHTS_0']).astype(np.float64)
        Ws /= np.maximum(Ws.sum(1, keepdims=True), 1e-9)
        joints = scaffold_joints(a.glb); weapon = np.zeros(len(P), bool)
        for j, (name, bind, _) in enumerate(joints):
            if name == a.weapon_hand:
                weapon |= (np.where(Js == j, Ws, 0).sum(1) > 0.6) & (np.linalg.norm(P - bind[:3, 3], axis=1) > a.hide_weapon)
        colour = read(splat['attributes']['_COLOR']); colour[weapon, 3] = 0
        write(splat['attributes']['_COLOR'], colour); hidden = int(weapon.sum())
    pbr = {'metallicFactor': 0.0, 'roughnessFactor': a.roughness}
    colour0 = None
    if a.vertex_colour:
        sc = B['vcol'].astype(np.float64)
        col = np.where(sc <= 0.04045, sc / 12.92, ((sc + 0.055) / 1.055) ** 2.4)
        colour0 = np.column_stack([col, np.ones(len(V))]).astype('<f4')
    elif a.under_colour > 0:
        P = read(splat['attributes']['POSITION']).astype(np.float64)
        Al = read(splat['attributes'].get('_ALBEDO', splat['attributes']['_COLOR']))[:, :3].astype(np.float64) / 255   # an unlit figure's baked colour
        Al = np.where(Al <= 0.04045, Al / 12.92, ((Al + 0.055) / 1.055) ** 2.4)
        Op = read(splat['attributes']['_COLOR'])[:, 3].astype(np.float64) / 255
        keep = Op > 0.3; tree = cKDTree(P[keep]); col = np.zeros((len(V), 3))
        for i, nb in enumerate(tree.query_ball_point(V, a.under_colour)):
            if not nb:
                nb = [tree.query(V[i])[1]]
            nb = np.array(nb); d = np.linalg.norm(P[keep][nb] - V[i], axis=1)
            w = Op[keep][nb] * np.exp(-0.5 * (d / (0.5 * a.under_colour)) ** 2) + 1e-9
            col[i] = (Al[keep][nb] * w[:, None]).sum(0) / w.sum()
        colour0 = np.column_stack([col, np.ones(len(V))]).astype('<f4')
    else:
        pbr['baseColorTexture'] = {'index': add_image(a.base / f'{a.texture}.png', unseen_darkened(a.base / f'{a.texture}.png'))}
    material = {'name': 'hybrid base', 'doubleSided': True, 'pbrMetallicRoughness': pbr}
    if (a.base / 'normal.png').exists():
        material['normalTexture'] = {'index': add_image(a.base / 'normal.png')}
    if (a.base / 'occlusion.png').exists():
        material['occlusionTexture'] = {'index': add_image(a.base / 'occlusion.png')}
    g.setdefault('materials', []).append(material)
    top, w8 = tidy(B['J'].astype(np.int64), B['W'].astype(np.float64))
    prim = {'attributes': {'POSITION': add(V.astype('<f4'), 5126, 'VEC3', 34962, True),
                           'NORMAL': add(N.astype('<f4'), 5126, 'VEC3', 34962),
                           'TEXCOORD_0': add(B['UV'].astype('<f4'), 5126, 'VEC2', 34962),
                           **({'COLOR_0': add(colour0, 5126, 'VEC4', 34962)} if colour0 is not None else {}),
                           'JOINTS_0': add(top.astype(np.uint8), 5121, 'VEC4', 34962),
                           'WEIGHTS_0': add(w8, 5121, 'VEC4', 34962, norm=True)},
            'indices': add(B['F'].astype('<u4').ravel(), 5125, 'SCALAR', 34963), 'mode': 4,
            'material': len(g['materials']) - 1, 'extras': {'splatBaseMesh': True}}
    if a.drop_splats:
        body['primitives'] = [prim]
    else:
        body['primitives'].insert(0, prim)
    while len(blob) % 4: blob.append(0)
    g['buffers'][0]['byteLength'] = len(blob)
    g['asset'].setdefault('extras', {})['hybrid'] = {'base_vertices': int(len(V)), 'base_triangles': int(len(B['F'])),
                                                     'texture': a.texture, 'normals_from_mesh': a.normals_from_mesh,
                                                     'splat_ao': a.splat_ao, 'weapon_hidden': hidden,
                                                     'tool': 'asset-pipeline tools/splat-hybrid (#11211)'}
    a.out.parent.mkdir(parents=True, exist_ok=True)
    pack(a.out, g, blob)
    print(a.out, a.out.stat().st_size, f'weapon Gaussians hidden: {hidden}' if a.hide_weapon > 0 else '')


if __name__ == '__main__':
    main()
