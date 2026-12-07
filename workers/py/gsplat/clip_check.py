#!/usr/bin/env python3
"""CPU check of a creature playable before publishing (creature splats batch 5, 2026-11-29).

    clip_check.py SPLAT.npz BINDING.npz RIG.glb TRANSFORM.json OUT.png [--frames 0,10,20,30] [--size 700] [--anim 0]

Skins the bake's Gaussian centres with RIG.glb's own animation (the rig creature_playable.py ships; in the rig's mesh space, bake =
s R x + t from upright_fit.py's transform.json) and draws a side view (the rig's longer horizontal axis across) as small discs, back
to front, one tile per frame. Enough to see a leg tear, a stride that skates or a body that folds; no GPU, no gsplat.
"""
# bake = s R x + t) and draw a side view (the rig's longest horizontal axis across) as discs, back to front.
import argparse, sys, json, numpy as np
from pathlib import Path
from PIL import Image, ImageDraw
from scipy.spatial.transform import Rotation as Rot
sys.path.insert(0, str(Path(__file__).resolve().parent))
from retarget_clip import read_glb
ap = argparse.ArgumentParser(); [ap.add_argument(k) for k in ('splat', 'binding', 'rig', 'transform', 'out')]
ap.add_argument('--frames', default='0,10,20,30'); ap.add_argument('--size', type=int, default=700); ap.add_argument('--anim', type=int, default=0)
ap.add_argument('--top', action='store_true', help='look down from above instead of from the side')
a = ap.parse_args()
doc, acc = read_glb(a.rig); nodes = doc['nodes']; skin = doc['skins'][0]; jn = skin['joints']
ibm = acc(skin['inverseBindMatrices']).astype(np.float64).reshape(-1, 4, 4).transpose(0, 2, 1)
parent = {c: i for i, nd in enumerate(nodes) for c in nd.get('children', [])}
an = doc['animations'][a.anim]; ch = {}
for c in an['channels']:
    s = an['samplers'][c['sampler']]; ch[(c['target']['node'], c['target']['path'])] = (acc(s['input']).ravel(), acc(s['output']).astype(np.float64))
times = max((v[0] for v in ch.values()), key=len)   # the longest channel: a bone left at rest exports two keys (chain_wave, 042)
def local(i, t):
    nd = nodes[i]; T = np.array(nd.get('translation', [0, 0, 0]), float); Q = np.array(nd.get('rotation', [0, 0, 0, 1]), float); S = np.array(nd.get('scale', [1, 1, 1]), float)
    if 'matrix' in nd: return np.array(nd['matrix'], float).reshape(4, 4).T
    for path in ('translation', 'rotation', 'scale'):
        if (i, path) in ch:
            ts, v = ch[(i, path)]; k = int(np.clip(np.searchsorted(ts, t), 0, len(ts) - 1))
            val = v[k]
            if path == 'translation': T = val
            elif path == 'rotation': Q = val / np.linalg.norm(val)
            else: S = val
    M = np.eye(4); M[:3, :3] = Rot.from_quat(Q).as_matrix() * S; M[:3, 3] = T; return M
def glob(i, t, memo):
    if i not in memo: memo[i] = (glob(parent[i], t, memo) if i in parent else np.eye(4)) @ local(i, t)
    return memo[i]
body = next(i for i, nd in enumerate(nodes) if nd.get('skin') is not None)
sp = np.load(a.splat); bd = np.load(a.binding); tr = json.loads(Path(a.transform).read_text())
s, R, t0 = tr['scale'], np.array(tr['rotation']), np.array(tr['translation'])
X = (sp['means'].astype(np.float64) - t0) @ R / s; n = len(X)
rgb = np.clip(sp['rgb'].astype(float), 0, 1); op = 1 / (1 + np.exp(-sp['opacities'].reshape(-1)))
B, W = bd['bones'].astype(int), bd['weights'].astype(float)
m = op > 0.25; ext = np.ptp(X[m], 0); hor = 0 if ext[0] > ext[2] else 2; dep = 2 - hor
ver = dep if a.top else 1   # --top: looking down, the depth axis runs up the image (a swim or slither is side to side)
lo, hi = X[m].min(0), X[m].max(0); span = max(ext[hor], ext[ver]) * 1.25; cx, cy = (lo[hor] + hi[hor]) / 2, (lo[ver] + hi[ver]) / 2
tiles = []
for f in [int(v) for v in a.frames.split(',')]:
    tt = times[min(f, len(times) - 1)]; memo = {}
    Mb = np.linalg.inv(glob(body, tt, {}))   # skinning: inv(mesh node global) @ joint global @ ibm
    Sk = np.array([Mb @ glob(j, tt, memo) @ ibm[k] for k, j in enumerate(jn)])
    Mf = np.einsum('nk,nkij->nij', W, Sk[B]); P = np.einsum('nij,nj->ni', Mf, np.c_[X, np.ones(n)])[:, :3]
    img = Image.new('RGB', (a.size, a.size), (122, 122, 122)); d = ImageDraw.Draw(img, 'RGBA'); k = a.size / span
    u = (P[:, hor] - cx) * k + a.size / 2; v = a.size / 2 - (P[:, ver] - cy) * k
    for i in (np.argsort(P[:, 1]) if a.top else np.argsort(P[:, dep] * (1 if hor == 0 else -1))):
        if op[i] < 0.25: continue
        c = tuple(int(255 * x) for x in rgb[i]) + (int(255 * min(1, op[i])),); d.ellipse([u[i] - 1.3, v[i] - 1.3, u[i] + 1.3, v[i] + 1.3], fill=c)
    d.text((8, 8), f'frame {f}', fill=(255, 255, 255)); tiles.append(img)
out = Image.new('RGB', (a.size * len(tiles), a.size))
for i, tl in enumerate(tiles): out.paste(tl, (i * a.size, 0))
out.save(a.out); print('wrote', a.out, 'frames', len(times), ('top' if a.top else 'side') + ' axis', 'xz'[hor // 2])
