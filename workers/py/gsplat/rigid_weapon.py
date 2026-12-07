#!/usr/bin/env python3
"""Bind a held weapon's Gaussians wholly to the holding hand in a bound body, so it stays rigid in the walk (2026-11-26).

    rigid_weapon.py BODY_DIR OUT_DIR --rig SCAFFOLD.glb --transform transform.json [--side Right] [--beyond 0.26]
                    [--wrist-y 0.93] [--arm-z 0.0] [--arm-clear 0.12] [--y-range 0.45,1.1] [--z-range -0.6,0.7] [--plot SEL.png]

Patch (2026-11-26): 459, 460, 399 and 469 "look good but the bones around the weapon should be adjusted since the weapon wiggles
during a walk instead of staying rigid (470 ... stays rigid)". Meshy's rig traced those arms along the weapon, putting the hand bone
out at the weapon's head, so the haft's Gaussians are shared between the hand, forearm, arm, hips and legs, and the far end swings with
the body. 470's weapon sits on the hand alone. This edits only binding.npz: every Gaussian on the weapon's side beyond --beyond metres
from the middle (scaffold frame, y up, the right side at -x), inside --y-range/--z-range, and not on the arm (above --wrist-y within
--arm-clear of --arm-z) goes wholly to SIDE+Hand, the gripping hand with it. splat.npz is copied unchanged; OUT_DIR is written fresh.
--plot draws the selection from the front and the side for a look before it is used.
"""
import argparse, json, shutil, sys
from pathlib import Path
import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))
from retarget_clip import load_rig   # noqa: E402

rng = lambda s: tuple(float(v) for v in s.split(','))


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('body'); ap.add_argument('out')
    ap.add_argument('--rig', required=True); ap.add_argument('--transform', required=True)
    ap.add_argument('--side', default='Right', choices=['Right', 'Left']); ap.add_argument('--bone', help='default SIDE+Hand')
    ap.add_argument('--beyond', type=float, default=0.26); ap.add_argument('--wrist-y', type=float, default=0.93)
    ap.add_argument('--arm-z', type=float, default=0.0); ap.add_argument('--arm-clear', type=float, default=0.12)
    ap.add_argument('--y-range', type=rng, default=(0.45, 1.1)); ap.add_argument('--z-range', type=rng, default=(-0.6, 0.7))
    ap.add_argument('--plot')
    a = ap.parse_args()
    B, O = Path(a.body), Path(a.out)
    rig = load_rig(a.rig); bone = rig['names'].index(a.bone or a.side + 'Hand')
    T = json.loads(Path(a.transform).read_text()); s, R, t = T['scale'], np.array(T['rotation']), np.array(T['translation'])
    sp = np.load(B / 'splat.npz'); bd = dict(np.load(B / 'binding.npz'))
    P = (sp['means'].astype(np.float64) - t) @ R / s
    sg = -1 if a.side == 'Right' else 1
    arm = (P[:, 1] > a.wrist_y) & (np.abs(P[:, 2] - a.arm_z) < a.arm_clear)
    sel = (sg * P[:, 0] > a.beyond) & (P[:, 1] > a.y_range[0]) & (P[:, 1] < a.y_range[1]) & (P[:, 2] > a.z_range[0]) & (P[:, 2] < a.z_range[1]) & ~arm
    w, b = bd['weights'], bd['bones']
    before = float((w[sel] * (b[sel] == bone)).sum(1).mean()) if sel.any() else 0.0
    b = b.copy(); w = w.copy(); b[sel] = 0; b[sel, 0] = bone; w[sel] = 0; w[sel, 0] = 1
    if a.plot:
        import matplotlib; matplotlib.use('Agg'); import matplotlib.pyplot as plt
        op = 1 / (1 + np.exp(-sp['opacities'].reshape(-1))); k = op > 0.2
        fig, ax = plt.subplots(1, 2, figsize=(14, 7), facecolor='k')
        for A, i, nm in ((ax[0], 0, 'front x-y'), (ax[1], 2, 'side z-y')):
            A.scatter(P[k & ~sel, i], P[k & ~sel, 1], c=np.clip(sp['rgb'][k & ~sel], 0, 1), s=1, alpha=0.35)
            A.scatter(P[k & sel, i], P[k & sel, 1], c='lime', s=1)
            A.set_facecolor('k'); A.set_aspect('equal'); A.tick_params(colors='w'); A.set_ylim(0.3, 1.4); A.set_title(f'{B.name} {nm}: green = on {rig["names"][bone]}', color='w')
        plt.tight_layout(); plt.savefig(a.plot, dpi=60)
    if O.exists():
        shutil.rmtree(O)
    O.mkdir(parents=True)
    for f in B.iterdir():
        if f.name != 'binding.npz' and f.is_file():
            shutil.copy(f, O / f.name)
    np.savez(O / 'binding.npz', **{**bd, 'bones': b, 'weights': w})
    rep = {'gaussians': int(sel.sum()), 'bone': rig['names'][bone], 'mean_weight_on_bone_before': round(before, 3),
           'beyond': a.beyond, 'wrist_y': a.wrist_y, 'arm_z': a.arm_z, 'arm_clear': a.arm_clear, 'y_range': a.y_range, 'z_range': a.z_range}
    (O / 'rigid_weapon.json').write_text(json.dumps(rep, indent=1) + '\n')
    print('rigid_weapon:', json.dumps(rep))


if __name__ == '__main__':
    main()
