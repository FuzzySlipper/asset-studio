#!/usr/bin/env python3
"""A non-humanoid creature's runtime body: its round-1 bake distilled to N Gaussians and bound to its own rig (2026-12-01).

    creature_size.py prep FINAL_DIR ROUTE_DIR OUT_DIR
    creature_size.py finish FINAL_DIR SIZE_DIR NAME

The bound route's sizes (bound_run.sh distil) are distilled from the bound bake in the bake frame and held to the scaffold's
shell. A creature's final (static-npc ship) is its free round-1 fit placed on its own rig by creature_playable.py: the rig in
metres, the Gaussians moved into it by the fit's transform (ROUTE_DIR/score/transform.json, ROUTE_DIR = work/cNNN/A/bound-ROUTE)
and the playable's scale k. bound_run.sh csize runs the steps; this file is its two local ends.

prep: ROUTE_DIR/r1-hull.npz (or, with none, the round-1 splat it was made from) in the final's frame (+Y up, metres, floor 0, facing +Z), with the playable's opacity cut (0.02), as
OUT_DIR/src/splat.npz; OUT_DIR/dist.json, the distil cameras' target (the centre of the opaque Gaussians) and distance (their
bounding sphere fills 90% of a 30 degree view); OUT_DIR/identity.json, the transform export_bound.py takes for a splat already in
the rig's frame.

finish: SIZE_DIR holds the distilled splat.npz and export_bound.py's binding.npz on FINAL_DIR/scaffold.glb. Writes SIZE_DIR/NAME.vsplat
(the rig's joint palette, as creature_playable.py writes its full bake), links the final's scaffold.glb and full-bake.vsplat beside
it, and character.json with NAME as the body and the full bake as a variant (a Workbench playable, and what creature_to_glb.py reads).
"""
import json
import math
import os
import sys
from pathlib import Path

import numpy as np
from scipy.spatial.transform import Rotation

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE)); sys.path.insert(0, str(HERE.parent / 'gsplat'))
from retarget_clip import read_glb             # noqa: E402
from make_skinned_vsplat import write_vsplat    # noqa: E402
from export_workbench import joint_order        # noqa: E402

MIN_OPACITY = 0.02   # creature_playable.py's default


def link(src, dst):
    if dst.exists() or dst.is_symlink():
        dst.unlink()
    try:
        os.link(src, dst)
    except OSError:
        import shutil; shutil.copy2(src, dst)


def prep(final, route, out):
    k = json.loads((final / 'creature_playable.json').read_text())['scale']
    T = json.loads((route / 'score/transform.json').read_text()); s, R, t = T['scale'], np.array(T['rotation']), np.array(T['translation'])
    src = route / 'r1-hull.npz'
    if not src.exists():   # the first creatures (009, 2026-11-26) were made before hull_filter.py: their playable is the round-1 splat
        src = route.parent / 'bake/r1/splat.npz'
    sp = np.load(src)
    op = 1 / (1 + np.exp(-sp['opacities'].reshape(-1))); keep = op >= MIN_OPACITY
    means = k * ((sp['means'].astype(np.float64) - t) @ R) / s
    rot = (Rotation.from_matrix(R.T) * Rotation.from_quat(sp['quats'][:, [1, 2, 3, 0]])).as_quat()[:, [3, 0, 1, 2]]
    scales = sp['scales'] + np.log(k / s)
    (out / 'src').mkdir(parents=True, exist_ok=True)
    np.savez(out / 'src/splat.npz', means=means[keep].astype(np.float32), scales=scales[keep].astype(np.float32),
             quats=rot[keep].astype(np.float32), opacities=sp['opacities'].reshape(-1)[keep].astype(np.float32), rgb=sp['rgb'][keep].astype(np.float32))
    solid = means[keep & (op >= 0.25)]
    lo, hi = solid.min(0), solid.max(0); centre = (lo + hi) / 2; radius = 0.5 * float(np.linalg.norm(hi - lo))
    distance = radius / math.tan(math.radians(15)) / 0.9
    rep = {'target': [round(float(x), 4) for x in centre], 'distance': round(distance, 4), 'radius_m': round(radius, 4),
           'gaussians': int(keep.sum()), 'k': k, 'extent_m': [round(float(x), 3) for x in hi - lo]}
    (out / 'dist.json').write_text(json.dumps(rep, indent=1) + '\n')
    (out / 'identity.json').write_text(json.dumps({'scale': 1.0, 'rotation': np.eye(3).tolist(), 'translation': [0.0, 0.0, 0.0]}) + '\n')
    print(json.dumps(rep))


def finish(final, size, name):
    doc, acc = read_glb(final / 'scaffold.glb'); skin = doc['skins'][0]; joints = skin['joints']
    bind = np.linalg.inv(acc(skin['inverseBindMatrices']).reshape(-1, 4, 4).transpose(0, 2, 1))
    order = joint_order(doc, joints); palette = np.argsort(order).tolist()
    sp = np.load(size / 'splat.npz'); bd = np.load(size / 'binding.npz')
    if len(bd['bones']) != len(sp['means']):
        raise SystemExit(f'{size}: binding for {len(bd["bones"])} Gaussians, splat {len(sp["means"])}')
    write_vsplat(size / f'{name}.vsplat', sp['means'].astype(np.float32), sp['scales'].astype(np.float32), sp['quats'].astype(np.float32),
                 sp['opacities'].reshape(-1), sp['rgb'], bd['bones'], bd['weights'], palette, bind[order, :3, 3])
    link(final / 'scaffold.glb', size / 'scaffold.glb')
    full = json.loads((final / 'character.json').read_text())
    src_body = full.get('variants', {}).get('full-bake') or full['body']
    if not (size / 'full-bake.vsplat').exists():
        link(final / src_body, size / 'full-bake.vsplat')
    man = {'body': f'{name}.vsplat', 'rig': 'scaffold.glb', 'variants': {'full-bake': 'full-bake.vsplat'}, 'clips': full['clips']}
    (size / 'character.json').write_text(json.dumps(man, indent=2) + '\n')
    rep = {'name': name, 'gaussians': int(len(sp['means'])), 'joints': len(joints)}
    score = size / 'score.json'
    if score.exists():
        rep['score'] = json.loads(score.read_text())
    (size / 'creature_size.json').write_text(json.dumps(rep, indent=1) + '\n'); print(json.dumps(rep)[:400])


if __name__ == '__main__':
    cmd, *rest = sys.argv[1:]
    if cmd == 'prep':
        prep(*(Path(x) for x in rest))
    elif cmd == 'finish':
        finish(Path(rest[0]), Path(rest[1]), rest[2])
    else:
        raise SystemExit(__doc__)
