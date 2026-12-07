#!/usr/bin/env python3
"""Drop a free fit's floaters: keep the Gaussians whose centres fall inside the cut-outs (creatures, 2026-11-26).

    hull_filter.py SPLAT.npz FIT_DATA OUT.npz [--share 0.9] [--grow 4] [--every 2]

FIT_DATA is the bake's fit folder (cameras.npz viewmats/Ks, images/NNN.png with the cut-out in alpha). A Gaussian is kept when its
centre lands on the cut-out (alpha over half, grown by --grow pixels) in at least --share of the views that see it. The round-1 free
fits of the rat, sabertooth and spider carry floaters far above and below the figure, which made score_outline.py scale the Tripo
mesh to the floaters (IoU 0.28-0.61). OUT.npz holds the kept Gaussians and `kept`, their indices in SPLAT.npz.
"""
import argparse
from pathlib import Path
import numpy as np
from PIL import Image, ImageFilter


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('splat'); ap.add_argument('fit', type=Path); ap.add_argument('out')
    ap.add_argument('--share', type=float, default=0.9); ap.add_argument('--grow', type=int, default=4); ap.add_argument('--every', type=int, default=2)
    a = ap.parse_args()
    sp = dict(np.load(a.splat)); P = sp['means'].astype(np.float64); cams = np.load(a.fit / 'cameras.npz')
    seen = np.zeros(len(P)); inside = np.zeros(len(P))
    for i in range(0, len(cams['viewmats']), a.every):
        f = a.fit / 'images' / f'{i:03d}.png'
        if not f.exists():
            continue
        al = Image.open(f).getchannel('A').point(lambda v: 255 if v > 127 else 0)
        if a.grow:
            al = al.filter(ImageFilter.MaxFilter(2 * a.grow + 1))
        m = np.asarray(al) > 0; H, W = m.shape
        vm, k = cams['viewmats'][i], cams['Ks'][i]
        c = P @ vm[:3, :3].T + vm[:3, 3]; z = c[:, 2]
        u = k[0, 0] * c[:, 0] / np.maximum(z, 1e-6) + k[0, 2]; v = k[1, 1] * c[:, 1] / np.maximum(z, 1e-6) + k[1, 2]
        ok = (z > 0) & (u >= 0) & (u < W) & (v >= 0) & (v < H)
        seen += ok
        hit = np.zeros(len(P), bool); hit[ok] = m[v[ok].astype(int), u[ok].astype(int)]
        inside += hit
    keep = (seen > 0) & (inside >= a.share * seen)
    np.savez(a.out, **{k: v[keep] for k, v in sp.items()}, kept=np.where(keep)[0])
    print(f'hull_filter: kept {keep.sum()} of {len(P)}; bbox', P[keep].min(0).round(3), P[keep].max(0).round(3))


if __name__ == '__main__':
    main()
