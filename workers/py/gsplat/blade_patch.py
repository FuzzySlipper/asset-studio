#!/usr/bin/env python3
"""Replace a held blade that baked badly with a clean painted-steel blade of Gaussians, wholly on the hand (npc-461, 2026-11-26).

    blade_patch.py BODY_DIR OUT_DIR --rig SCAFFOLD.glb --transform transform.json --base X,Y,Z --dir DX,DY,DZ --length 0.46
                   [--width 0.05] [--up 0,1,0] [--bone RightHand] [--clear 0.045] [--step 0.006] [--colour R,G,B]

Patch (2026-11-26): 461's sword "didn't get baked entirely ... it doesn't have to be restoring its exact weapon just some kinda weapon".
The sword was painted pointing at the viewer in the front views, so the bake has only a short streaked stub past the crossguard.
This leaves the bake alone and edits a bound body (splat.npz + binding.npz, bake units): Gaussians inside the blade's box (from just
past --base to past the tip, --clear across) go, and flat steel Gaussians tile a tapered blade on both faces, bound to --bone at 1.0.
Geometry is given in the scaffold frame (metres, y up; transform.json maps it to the bake: bake = s R x + t). --base is where the
blade leaves the crossguard, --dir points to the tip, --up is the blade's width direction (the flat faces look along dir x up).
The other files in BODY_DIR are copied; OUT_DIR is written fresh (hard links into the character folder stay untouched).
"""
import argparse, json, shutil, sys
from pathlib import Path
import numpy as np
from scipy.spatial.transform import Rotation as Rot

sys.path.insert(0, str(Path(__file__).resolve().parent))
from retarget_clip import load_rig   # noqa: E402

vec = lambda s: np.array([float(v) for v in s.split(',')])


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('body'); ap.add_argument('out')
    ap.add_argument('--rig', required=True); ap.add_argument('--transform', required=True)
    ap.add_argument('--base', type=vec, required=True); ap.add_argument('--dir', type=vec, required=True); ap.add_argument('--up', type=vec, default=np.array([0., 1, 0]))
    ap.add_argument('--length', type=float, required=True); ap.add_argument('--width', type=float, default=0.05); ap.add_argument('--thickness', type=float, default=0.008)
    ap.add_argument('--point', type=float, default=0.07, help='length of the taper to the tip')
    ap.add_argument('--bone', default='RightHand'); ap.add_argument('--clear', type=float, default=0.045); ap.add_argument('--step', type=float, default=0.006)
    ap.add_argument('--colour', type=vec, help='steel colour (sRGB 0-1); default: the bright Gaussians already in the blade box')
    a = ap.parse_args()
    B, O = Path(a.body), Path(a.out)
    rig = load_rig(a.rig); bone = rig['names'].index(a.bone)
    T = json.loads(Path(a.transform).read_text()); s, R, t = T['scale'], np.array(T['rotation']), np.array(T['translation'])
    sp = dict(np.load(B / 'splat.npz')); bd = dict(np.load(B / 'binding.npz'))
    P = (sp['means'].astype(np.float64) - t) @ R / s                     # scaffold frame
    d = a.dir / np.linalg.norm(a.dir); u = a.up - (a.up @ d) * d; u /= np.linalg.norm(u); n = np.cross(d, u)
    q = P - a.base; along, across, depth = q @ d, q @ u, q @ n
    box = (along > 0.004) & (along < a.length + 0.05) & (np.abs(across) < a.clear) & (np.abs(depth) < a.clear * 0.8)
    rgb = np.clip(sp['rgb'], 0, 1)
    if a.colour is None:
        lum = rgb[box].mean(1); sel = rgb[box][lum > np.percentile(lum, 60)] if box.sum() > 10 else np.array([[0.72, 0.75, 0.8]])
        a.colour = float(np.median(sel.mean(1))) * np.array([0.95, 0.98, 1.04])   # its brightness only, on a neutral steel tint: 472's blade box held magenta key spill
    # the new blade: rows along its length, columns across its width, both faces
    st = a.step; L = np.arange(st / 2, a.length, st)
    pts, cols = [], []
    for x in L:
        half = a.width / 2 * min(1.0, (a.length - x) / a.point)        # straight, then tapering to the point
        if half < st * 0.3:
            half = st * 0.3
        for y in np.arange(-half + st / 2, half, st * 0.85) if half > st else [0.0]:
            edge = abs(y) / max(half, 1e-6)
            c = a.colour * (0.82 + 0.3 * edge)                         # a darker fuller down the middle, bright bevelled edges
            if abs(y) < st * 0.6:
                c = a.colour * 0.7
            for side in (-1, 1):
                pts.append(a.base + d * x + u * y + n * side * a.thickness / 2); cols.append(np.clip(c * (1.0 if side > 0 else 0.92), 0, 1))
    pts, cols = np.array(pts), np.array(cols)
    k = len(pts)
    axes = R @ np.c_[d, u, n]                                           # Gaussian frame in the bake: long axis d, then u, normal n
    if np.linalg.det(axes) < 0:
        axes[:, 2] *= -1
    xyzw = Rot.from_matrix(axes).as_quat(); wxyz = np.r_[xyzw[3], xyzw[:3]]
    sc = np.log(np.array([st * 0.75, st * 0.6, a.thickness * 0.25]) * s)
    keep = ~box
    out = {'means': np.r_[sp['means'][keep], (s * pts @ R.T + t).astype(sp['means'].dtype)],
           'scales': np.r_[sp['scales'][keep], np.tile(sc, (k, 1)).astype(sp['scales'].dtype)],
           'quats': np.r_[sp['quats'][keep], np.tile(wxyz, (k, 1)).astype(sp['quats'].dtype)],
           'opacities': np.r_[sp['opacities'][keep].reshape(-1), np.full(k, 3.5, sp['opacities'].dtype)].reshape((-1,) + sp['opacities'].shape[1:]),
           'rgb': np.r_[sp['rgb'][keep], cols.astype(sp['rgb'].dtype)]}
    for key in sp:
        if key not in out:
            raise SystemExit(f'blade_patch: splat.npz has {key}, which this does not know how to extend')
    nb = np.zeros((k, bd['bones'].shape[1]), bd['bones'].dtype); nb[:, 0] = bone
    nw = np.zeros((k, bd['weights'].shape[1]), bd['weights'].dtype); nw[:, 0] = 1
    bout = {'bones': np.r_[bd['bones'][keep], nb], 'weights': np.r_[bd['weights'][keep], nw]}
    for key in bd:
        if key not in bout:
            raise SystemExit(f'blade_patch: binding.npz has {key}, which this does not know how to extend')
    if O.exists():
        shutil.rmtree(O)
    O.mkdir(parents=True)
    for f in B.iterdir():
        if f.name not in ('splat.npz', 'binding.npz') and f.is_file():
            shutil.copy(f, O / f.name)
    np.savez(O / 'splat.npz', **out); np.savez(O / 'binding.npz', **bout)
    rep = {'removed': int(box.sum()), 'added': k, 'gaussians': int(keep.sum() + k), 'colour': [round(float(v), 3) for v in a.colour],
           'base': a.base.tolist(), 'dir': d.round(4).tolist(), 'length': a.length, 'width': a.width, 'bone': a.bone}
    (O / 'blade_patch.json').write_text(json.dumps(rep, indent=1) + '\n')
    print('blade_patch:', json.dumps(rep))


if __name__ == '__main__':
    main()
