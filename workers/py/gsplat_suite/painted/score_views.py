#!/usr/bin/env python3
"""Score a finished bake on views it was not trained on (GPU host).

    score_views.py SPLAT.npz DATA [--shift 12] [--sheet OUT.png]

DATA holds images/NNN.png (RGBA), cameras.npz and views.json as the trainer reads them. Each view is rendered from its camera on
the data's background and scored as train_loop_splat.py scores (psnr over the picture, subject_psnr over where the picture or
the render has the figure). The trainer fits a held-out view's pose before scoring it; here the picture may instead slide up
to --shift pixels each way (the best whole-pixel offset by subject error), since a painted tile sits a few pixels off its
camera. Prints one JSON line: per view and the means, raw and slid.
"""
import argparse, json, math, os
import numpy as np, torch
from PIL import Image
from gsplat import rasterization

a = argparse.ArgumentParser(); a.add_argument('splat'); a.add_argument('data'); a.add_argument('--shift', type=int, default=12); a.add_argument('--sheet')
a = a.parse_args()
with np.load(a.splat) as s:
    sp = {k: torch.from_numpy(s[k]).float().cuda() for k in s.files}
meta = json.load(open(a.data + '/views.json')); cams = np.load(a.data + '/cameras.npz')
bg = torch.tensor(np.array(meta['views'][0].get('background', [122, 122, 122])) / 255, dtype=torch.float32, device='cuda')
files = sorted(os.listdir(a.data + '/images'), key=lambda f: (len(f), f))


def psnr(x, y, mask=None):
    e = (x - y) ** 2
    e = e.mean() if mask is None else (e * mask).sum() / (mask.sum() * 3).clamp_min(1)
    return round(float(-10 * math.log10(float(e) + 1e-12)), 3)


rows, tiles = [], []
with torch.no_grad():
    for i, f in enumerate(files):
        im = torch.from_numpy(np.asarray(Image.open(f'{a.data}/images/{f}').convert('RGBA'))).cuda().float().div(255).permute(2, 0, 1)
        H, W = im.shape[1:]
        out = rasterization(sp['means'], torch.nn.functional.normalize(sp['quats'], dim=-1), sp['scales'].exp(), sp['opacities'].sigmoid(), sp['rgb'],
                            torch.from_numpy(cams['viewmats'][i:i + 1]).float().cuda(), torch.from_numpy(cams['Ks'][i:i + 1]).float().cuda(), W, H,
                            sh_degree=None, packed=False, near_plane=0.01, far_plane=50.0, backgrounds=bg[None])
        r = out[0][0].permute(2, 0, 1).clamp(0, 1); alpha = out[1][0].permute(2, 0, 1)

        def at(dx, dy):
            t = torch.roll(im, (dy, dx), (1, 2)); tc = t[:3] * t[3:] + bg[:, None, None] * (1 - t[3:])
            union = ((t[3:] + alpha) > 0.1).float()
            return psnr(r, tc), psnr(r, tc, union), tc
        p0, s0, t0 = at(0, 0)
        best = (s0, p0, 0, 0, t0)
        # coarse to fine whole-pixel slide
        for step in (4, 1):
            cx, cy = best[2], best[3]
            for dy in range(cy - (a.shift if step == 4 else 3), cy + (a.shift if step == 4 else 3) + 1, step):
                for dx in range(cx - (a.shift if step == 4 else 3), cx + (a.shift if step == 4 else 3) + 1, step):
                    p, s, t = at(dx, dy)
                    if s > best[0]:
                        best = (s, p, dx, dy, t)
        rows.append({'name': meta['views'][i]['name'], 'role': meta['views'][i]['role'], 'psnr': p0, 'subject_psnr': s0,
                     'slid': {'psnr': best[1], 'subject_psnr': best[0], 'dx': best[2], 'dy': best[3]}})
        tiles.append(torch.cat([best[4], r], 2))
if a.sheet:
    Image.fromarray(torch.cat(tiles, 1).permute(1, 2, 0).mul(255).byte().cpu().numpy()).resize((W, H // 2 * len(tiles))).save(a.sheet)
m = lambda k, sl=False: round(float(np.mean([(r['slid'] if sl else r)[k] for r in rows])), 3)
print(json.dumps({'views': rows, 'mean': {'psnr': m('psnr'), 'subject_psnr': m('subject_psnr')},
                  'mean_slid': {'psnr': m('psnr', True), 'subject_psnr': m('subject_psnr', True)}}))
