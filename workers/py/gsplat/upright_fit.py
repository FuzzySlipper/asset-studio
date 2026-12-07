#!/usr/bin/env python3
"""Fit a rig's mesh to a bake whose frame is not y-up (creatures, 2026-11-26), then write the transform in the bake's own frame.

    upright_fit.py MESH.glb FIT_DATA SPLAT.npz OUT_DIR [--yaw DEG] [--flip]

score_outline.py takes the fit frame as y up and facing +z, as a humanoid bake is. The rat, sabertooth and spider bakes came out with
their long axis on y (the mesh fitted at IoU 0.3-0.6). The orbit says where up is: the cameras circle the creature, so the normal of
the plane through their centres is up (--flip turns it over), and camera 0 (the front painting) gives +z. This writes OUT_DIR/upright
(the fit data's cameras and the splat turned into that frame, images linked), runs score_outline.py there, and writes
OUT_DIR/score/transform.json mapping the mesh into the bake's original frame (bake = s R x + t), plus the upright run's scores.
"""
import argparse, json, os, subprocess, sys
from pathlib import Path
import numpy as np
from scipy.spatial.transform import Rotation

SO = str(Path(__file__).resolve().parent / 'score_outline.py')


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('mesh'); ap.add_argument('fit', type=Path); ap.add_argument('splat'); ap.add_argument('out', type=Path)
    ap.add_argument('--yaw', default='0'); ap.add_argument('--flip', action='store_true')
    a = ap.parse_args()
    cams = np.load(a.fit / 'cameras.npz'); V = cams['viewmats']
    C = np.array([-v[:3, :3].T @ v[:3, 3] for v in V])                # camera centres
    sp = dict(np.load(a.splat)); ctr = np.median(sp['means'], 0)
    u, s_, vt = np.linalg.svd(C - C.mean(0)); up = vt[2]
    look = np.array([v[:3, :3].T @ np.array([0, -1.0, 0]) for v in V]).mean(0)   # camera "up" (OpenCV y is down): pick the normal on that side
    if up @ look < 0:
        up = -up
    if a.flip:
        up = -up
    f = C[0] - ctr; f -= (f @ up) * up; f /= np.linalg.norm(f); x = np.cross(up, f)
    Q = np.stack([x, up, f])                                            # rows: bake -> upright (upright = Q (p - ctr))
    U = a.out / 'upright'; (U / 'images').parent.mkdir(parents=True, exist_ok=True)
    if not (U / 'images').exists():
        os.symlink((a.fit / 'images').resolve(), U / 'images')
    Vn = V.copy()
    for i, v in enumerate(V):                                           # x_cam = Rv p + tv, p = Q^T q + ctr
        Rv, tv = v[:3, :3], v[:3, 3]; Vn[i, :3, :3] = Rv @ Q.T; Vn[i, :3, 3] = Rv @ ctr + tv
    np.savez(U / 'cameras.npz', viewmats=Vn, Ks=cams['Ks'])
    rq = Rotation.from_matrix(Q) * Rotation.from_quat(sp['quats'][:, [1, 2, 3, 0]])
    np.savez(U / 'splat.npz', **{**sp, 'means': ((sp['means'] - ctr) @ Q.T).astype(np.float32), 'quats': rq.as_quat()[:, [3, 0, 1, 2]].astype(np.float32)})
    r = subprocess.run([sys.executable, SO, a.mesh, U, U / 'splat.npz', a.out / 'score-upright', '--yaw', a.yaw], capture_output=True, text=True)
    (a.out / 'score.log').write_text(r.stdout + r.stderr)
    if r.returncode:
        raise SystemExit(f'score_outline failed: {r.stderr[-600:]}')
    T = json.loads((a.out / 'score-upright/transform.json').read_text())
    R0, t0 = np.array(T['rotation']), np.array(T['translation'])          # upright = s R0 x + t0  ->  bake = Q^T upright + ctr
    (a.out / 'score').mkdir(exist_ok=True)
    out = {'scale': T['scale'], 'rotation': (Q.T @ R0).tolist(), 'translation': (Q.T @ t0 + ctr).tolist(),
           'upright': {'Q': Q.tolist(), 'centre': ctr.tolist(), 'orbit_flatness': float(s_[2] / s_[0])}, 'upright_fit': T}
    (a.out / 'score/transform.json').write_text(json.dumps(out, indent=1) + '\n')
    print('upright_fit:', r.stdout.strip().splitlines()[-1][:220])


if __name__ == '__main__':
    main()
