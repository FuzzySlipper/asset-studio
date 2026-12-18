#!/usr/bin/env python3
"""painted_views.py: a bound bake's training views painted by Nano Banana 3 over clay renders of the character's scaffold at
exact cameras (rusty-dagger #11801, shipped for npc-022 and villager 454 in #11811; Patch 2026-12-16: "It does look a lot more
stable"). The paintings take the place of the orbit clip, its cut-outs, the camera solve, the first fit and the repaint rings:
the cameras are the ones the clay was rendered from, and the outline is the scaffold's.

  painted_views.py frame  CHAR_DIR             a character with no bake yet: place its scaffold in the bake's frame
                                               -> RUN/bound/score/transform.json (left alone when it exists)
  painted_views.py render CHAR_DIR [GRID ...]  clay tiles, masks, cameras and 2x2 grids  -> RUN/painted/clay/
  painted_views.py paint  CHAR_DIR [GRID ...]  Nano Banana 3 paints each grid (gemini-api image, 4K) -> RUN/painted/painted/
  painted_views.py split  CHAR_DIR             tiles cut to the shell's reach, outline scores against the clay
                                               -> RUN/painted/views/, RUN/painted/split.json, RUN/bound/score/scores.json and overlay.png
  painted_views.py data   CHAR_DIR [heldout|check]   the trainer's dataset -> RUN/bake/pv-data (check: RUN/painted/check-data)

CHAR_DIR is the character's folder (02-guide/scaffold/scaffold.glb, 01-concept/approved) and RUN its work/NNN/A, as static-npc
names it. 00-brief/painted.json holds what the painter is told: "who" (one sentence naming the hair, every garment and what is
worn on which side), and optionally "note" (a correction added to every prompt, e.g. a lump of the clay that is not a second
satchel) and "refs" (the approved paintings, default 01-concept/approved/front.png and back.png, or their -key.png). The bake's
reach from the scaffold is read as bound_run.sh reads it: SHELL_M, else 00-brief/npc.json's "shell_m", else 0.025 metres.

Then bake as any bound run, on a Strix Halo GPU, naming the data and the views that colour the start points:
  BOUND_DATA=pv-data BIND_VIEWS=0:40:1 GPU=den-m5 scaffold/bound_run.sh CHAR_DIR/work NNN-A bound
  GPU=den-m5 scaffold/bound_run.sh CHAR_DIR/work NNN-A distil 16000 0.25     (a static NPC: distil 32000 0.35)
  scaffold/bound_run.sh CHAR_DIR/work NNN-A clean 16k-face-share             (the size distil made: 32k-face-share; then skirt, clips, ...)

Run with Asset Studio's Open3D python (.runtime/tools/splat-mesh/bin/python). Everything is in the bake's frame (y up, the
figure facing +z, about 1 unit tall), where RUN/bound/score/transform.json places the scaffold, so the shell, the binding and
the review views apply unchanged. The grids: cardinal, diagonal, between-a, between-b (the whole figure every 22.5 degrees), high,
low, upper, lower, face, head, and check: four views between the trained ones that no bake trains on unless `data heldout` adds
them as held back (paint it by name: `paint CHAR_DIR check`).
"""
import json
import math
import os
import subprocess
import sys
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw

STUDIO = Path(__file__).resolve().parents[1]
SIZE = 1920
GREY = 128
SS = 2          # supersampling of the clay render


def character(char_dir):
    ch = Path(char_dir).resolve(); rid = 'c' + ch.name.removeprefix('creature-') if ch.name.startswith('creature-') else ch.name.removeprefix('npc-')
    run = ch / 'work' / rid / 'A'; brief = ch / '00-brief'
    cfg = json.loads((brief / 'painted.json').read_text()) if (brief / 'painted.json').exists() else {}
    npc = json.loads((brief / 'npc.json').read_text()) if (brief / 'npc.json').exists() else {}
    ap = ch / '01-concept/approved'
    refs = [ch / r for r in cfg['refs']] if cfg.get('refs') else \
        [next((ap / f for f in (f'{v}.png', f'{v}-key.png') if (ap / f).exists()), None) for v in ('front', 'back')]
    loose_raw = os.environ.get('LOOSE')
    if loose_raw is None:
        loose_raw = npc.get('loose', 'LeftHand,RightHand')
    loose_bones = [b.strip() for b in str(loose_raw).split(',') if b.strip()] if loose_raw else []
    loose_factor = float(os.environ.get('LOOSE_FACTOR') or npc.get('loose_factor', 2.4))
    return {'ch': ch, 'run': run, 'out': run / 'painted', 'scaffold': ch / '02-guide/scaffold/scaffold.glb', 'refs': [r for r in refs if r],
            'who': cfg.get('who'), 'note': (' ' + cfg['note'].strip()) if cfg.get('note') else '',
            'shell_m': float(os.environ.get('SHELL_M') or npc.get('shell_m', 0.025)),
            'loose_bones': loose_bones, 'loose_factor': loose_factor}


def transform(c):
    f = c['run'] / 'bound/score/transform.json'
    if not f.exists():
        raise SystemExit(f'{f} is missing: run `painted_views.py frame {c["ch"]}` first')
    return json.loads(f.read_text())


def cmd_frame(c):
    """The bake's frame for a character no orbit bake has placed: the scaffold as it stands (it was meshed from the front painting,
    so it faces +z), one unit tall, its box centred on the origin. A character that has a transform keeps it: its shell and
    binding were made in that frame."""
    sys.path.insert(0, str(STUDIO / 'scaffold'))
    from score_outline import load_glb
    f = c['run'] / 'bound/score/transform.json'
    if f.exists():
        print(f'{f} exists: kept'); return
    v, _ = load_glb(c['scaffold']); v = np.asarray(v, float); lo, hi = v.min(0), v.max(0)
    s = 1.0 / float(hi[1] - lo[1]); t = (-s * (lo + hi) / 2).tolist()
    f.parent.mkdir(parents=True, exist_ok=True)
    f.write_text(json.dumps({'scale': s, 'rotation': np.eye(3).tolist(), 'translation': t, 'start_scale': s, 'yaw_deg': 0.0,
                             'after_icp': {'scale': s, 'rotation': np.eye(3).tolist(), 'translation': t}, 'source': 'painted_views.py frame'}, indent=1))
    print(f'wrote {f}: scale {s:.4f} ({1 / s:.3f} m tall)')


def scaffold(c):
    sys.path.insert(0, str(STUDIO / 'scaffold'))
    from score_outline import load_glb
    v, f = load_glb(c['scaffold'])
    T = transform(c)
    p = T['scale'] * np.asarray(v, float) @ np.array(T['rotation']).T + np.array(T['translation'])
    return p.astype(np.float32), np.asarray(f, np.int64)


def camera(az, el, dist, fov, target, size=SIZE):
    """train_loop_splat.ring_cameras' camera (OpenCV axes: x right, y down, z forward), looking at target."""
    e, a = math.radians(el), math.radians(az)
    pos = dist * np.array([math.cos(e) * math.sin(a), math.sin(e), math.cos(e) * math.cos(a)])
    fwd = -pos / np.linalg.norm(pos)
    right = np.cross(fwd, [0.0, 1.0, 0.0]); right /= np.linalg.norm(right)
    R = np.stack([right, np.cross(fwd, right), fwd], 1)
    M = np.eye(4); M[:3, :3] = R.T; M[:3, 3] = -R.T @ pos
    shift = np.eye(4); shift[:3, 3] = -np.asarray(target, float)
    f = (size / 2) / math.tan(math.radians(fov / 2))
    K = np.array([[f, 0, size / 2], [0, f, size / 2], [0, 0, 1]])
    return (M @ shift).astype(np.float32), K.astype(np.float32)


def side(az):
    """What a tile shows, in words the painter can check against the clay."""
    az = az % 360
    names = {0: 'the FRONT view', 180: 'the BACK view (the figure faces away from us)',
             90: "the figure's LEFT side in profile (it faces the left edge of its tile)",
             270: "the figure's RIGHT side in profile (it faces the right edge of its tile)"}
    if az in names:
        return names[az]
    if az < 90:
        return f"a three-quarter FRONT view from the figure's left, {az:g} degrees round from the front (it faces toward the left of its tile)"
    if az < 180:
        return f"a three-quarter BACK view from the figure's left, {az:g} degrees round from the front (it faces away, toward the left of its tile)"
    if az < 270:
        return f"a three-quarter BACK view from the figure's right, {360 - az:g} degrees round from the front the other way (it faces away, toward the right of its tile)"
    return f"a three-quarter FRONT view from the figure's right, {360 - az:g} degrees round from the front the other way (it faces toward the right of its tile)"


def plan(p):
    lo, hi = p.min(0), p.max(0); H = float(hi[1] - lo[1]); yc = float((hi[1] + lo[1]) / 2)
    top = p[p[:, 1] > hi[1] - 0.13 * H]
    head = [float(top[:, 0].mean()), float(hi[1] - 0.075 * H), float(top[:, 2].mean())]
    body = [0.0, yc, 0.0]
    full = dict(el=3, dist=2.6 * H, fov=27, target=body, frame='the whole figure')
    grids = []
    for name, azs in (('cardinal', (0, 90, 180, 270)), ('diagonal', (45, 135, 225, 315)), ('between-a', (22.5, 112.5, 202.5, 292.5)),
                      ('between-b', (67.5, 157.5, 247.5, 337.5))):
        grids.append({'name': name, 'tiles': [dict(full, az=a) for a in azs]})
    high = dict(el=50, dist=2.1 * H, fov=27, target=[0.0, yc + 0.10 * H, 0.0], frame='the whole figure seen from high above, looking steeply down')
    low = dict(el=-38, dist=2.1 * H, fov=27, target=[0.0, yc - 0.12 * H, 0.0], frame="the whole figure seen from low near the ground, looking steeply up (a worm's-eye view)")
    upper = dict(el=5, dist=1.35 * H, fov=27, target=[0.0, yc + 0.22 * H, 0.0], frame='a closer view of the upper half of the figure, from the waist to above the head')
    lower = dict(el=0, dist=1.35 * H, fov=27, target=[0.0, yc - 0.24 * H, 0.0], frame='a closer view of the lower half of the figure, from the waist down to the feet')
    for name, base in (('high', high), ('low', low), ('upper', upper), ('lower', lower)):
        grids.append({'name': name, 'tiles': [dict(base, az=a) for a in (0, 90, 180, 270)]})
    face = dict(el=4, dist=0.56 * H, fov=27, target=head, frame='a close-up of the head and shoulders')
    grids.append({'name': 'face', 'tiles': [dict(face, az=0), dict(face, az=40), dict(face, az=320),
                                            dict(face, az=0, el=32, frame='a close-up of the head and shoulders seen from above')]})
    grids.append({'name': 'head', 'tiles': [dict(face, az=90), dict(face, az=270), dict(face, az=180),
                                            dict(face, az=0, el=-26, frame='a close-up of the head and shoulders seen from below the chin')]})
    # four views no bake trains on, each between the trained ones in turn and in height: the test of whether the painted set agrees with itself
    grids.append({'name': 'check', 'tiles': [dict(full, az=11.25, el=20), dict(full, az=101.25, el=-12), dict(full, az=191.25, el=25),
                                             dict(full, az=281.25, el=12)]})
    return grids


def vertex_normals(p, f):
    fn = np.cross(p[f[:, 1]] - p[f[:, 0]], p[f[:, 2]] - p[f[:, 0]])
    n = np.zeros_like(p)
    for k in range(3):
        np.add.at(n, f[:, k], fn)
    return n / np.maximum(np.linalg.norm(n, axis=1, keepdims=True), 1e-12)


def occlusion(scene, p, n, rays=96, reach=0.3):
    """Per-vertex ambient occlusion: the share of a cosine-weighted hemisphere that leaves the mesh within reach. The same from every view."""
    import open3d as o3d
    rng = np.random.default_rng(7)
    open_ = np.zeros(len(p), np.float32)
    for _ in range(rays):
        d = rng.normal(size=p.shape).astype(np.float32); d /= np.linalg.norm(d, axis=1, keepdims=True)
        d = n + d; d /= np.maximum(np.linalg.norm(d, axis=1, keepdims=True), 1e-9)          # cosine-weighted about n
        r = np.concatenate([p + n * 2e-3, d], 1).astype(np.float32)
        t = scene.cast_rays(o3d.core.Tensor(r))['t_hit'].numpy()
        open_ += (t > reach)
    return open_ / rays


def cmd_render(c, names=()):
    import open3d as o3d
    out = c['out'] / 'clay'; out.mkdir(parents=True, exist_ok=True)
    old = {g['name']: g for g in json.loads((out / 'plan.json').read_text())['grids']} if names else {}
    p, f = scaffold(c)
    scene = o3d.t.geometry.RaycastingScene()
    scene.add_triangles(o3d.core.Tensor(p), o3d.core.Tensor(f.astype(np.uint32)))
    n = vertex_normals(p.astype(np.float64), f).astype(np.float32)
    ao = occlusion(scene, p, n)
    grids = plan(p)
    S = SIZE * SS
    for gi, g in enumerate(grids):
        if names and g['name'] not in names:     # render GRID...: only these, the rest of the plan as it was rendered
            grids[gi] = old[g['name']]
            continue
        sheet = np.full((SIZE * 2, SIZE * 2, 3), GREY, np.uint8)
        for ti, t in enumerate(g['tiles']):
            vm, K = camera(t['az'], t['el'], t['dist'], t['fov'], t['target'])
            Rm, tv = vm[:3, :3].astype(np.float64), vm[:3, 3].astype(np.float64)
            pos = -Rm.T @ tv
            u = (np.arange(S) + 0.5) / SS
            x = (u - K[0, 2]) / K[0, 0]; y = (u - K[1, 2]) / K[1, 1]
            d = np.stack(np.broadcast_arrays(x[None, :], y[:, None], np.ones((S, S))), -1) @ Rm      # camera -> world: d_w = R^T d_c
            d /= np.linalg.norm(d, axis=-1, keepdims=True)
            rays = np.concatenate([np.broadcast_to(pos, d.shape), d], -1).astype(np.float32)
            ans = scene.cast_rays(o3d.core.Tensor(rays))
            hit = np.isfinite(ans['t_hit'].numpy())
            pid = ans['primitive_ids'].numpy(); uv = ans['primitive_uvs'].numpy()
            tri = f[np.where(hit, pid, 0)]
            b = np.stack([1 - uv[..., 0] - uv[..., 1], uv[..., 0], uv[..., 1]], -1)
            nn = (n[tri] * b[..., None]).sum(-2); nn /= np.maximum(np.linalg.norm(nn, axis=-1, keepdims=True), 1e-9)
            nn = np.where(((nn * d).sum(-1) > 0)[..., None], -nn, nn)                                  # thin cloth seen from its inside
            a = (ao[tri] * b).sum(-1)
            # view-independent clay: sky light by the normal's height, darkened by occlusion; nothing follows the camera
            shade = 0.80 * (0.30 + 0.70 * a) * (0.72 + 0.28 * (0.5 + 0.5 * nn[..., 1]))
            img = np.where(hit, shade, GREY / 255)
            img = img.reshape(SIZE, SS, SIZE, SS).mean((1, 3))
            cover = hit.reshape(SIZE, SS, SIZE, SS).mean((1, 3))
            rgb = np.repeat((np.clip(img, 0, 1) * 255).round().astype(np.uint8)[..., None], 3, -1)
            ox, oy = (ti % 2) * SIZE, (ti // 2) * SIZE
            sheet[oy:oy + SIZE, ox:ox + SIZE] = rgb
            Image.fromarray(rgb).save(out / f"{g['name']}-{ti}.png")
            Image.fromarray((cover * 255).round().astype(np.uint8)).save(out / f"{g['name']}-{ti}-mask.png")
            t['viewmat'] = vm.tolist(); t['K'] = K.tolist(); t['cover'] = round(float((cover > 0.5).mean()), 4)
        Image.fromarray(sheet).save(out / f"grid-{g['name']}.png")
        print(g['name'], [t['cover'] for t in g['tiles']], flush=True)
    (out / 'plan.json').write_text(json.dumps({'size': SIZE, 'grids': grids}, indent=1))


RULES = (' PLACEMENT LOCK: every figure keeps the exact position, scale, pose, proportions and viewing angle of its clay tile; do not move, '
         'resize, turn or re-pose anything, and keep the 2x2 layout exactly. The clay is only a rough blockout of the same character: paint '
         'the finished character over it with real facial features, hair strands, fur tufts, separate fingers, cloth edges, stitching and folds; '
         'fine edge detail such as fur, hair and ragged cloth may reach a little past the clay outline, but every large shape stays on its clay. '
         'All four tiles show ONE character at ONE instant: the same clothing, colours, patterns and small details seen from each side, each item '
         'on the same side of the body as in the paintings, nothing mirrored, added or dropped. LIGHT: soft even ambient studio light from '
         'all directions, identical in every tile, with gentle shading only inside folds and creases; no directional light, no highlights that '
         'move with the viewer, no cast shadows, no ground. No text, labels, borders or grid lines. Fully transparent background.')
ORDER = ('top-left', 'top-right', 'bottom-left', 'bottom-right')


def prompt_for(c, g, first):
    tiles = '; '.join(f"{o}: {t['frame']}, {side(t['az'])}" for o, t in zip(ORDER, g['tiles']))
    if first:
        return (f"Images 1 and 2 are the approved front and back paintings of one character ({c['who']}). They are the LOCKED CHARACTER DESIGN "
                'AND ART STYLE: identity, face, hair, every garment, colour and motif, and the exact painted medium, brushwork, line and texture. '
                f'Image 3 is a 2x2 grid of four grey clay sculpt views of that same character ({tiles}). Repaint the grid as four finished '
                'paintings of the character in exactly the style of Images 1 and 2, without smoothing toward glossy 3D rendering.'
                + RULES + c['note'])
    return ('Now repaint this next 2x2 grid of grey clay sculpt views of the EXACT same character as the previous turn, with the same face, hair, '
            f'clothing, colours, small details and the same painted style and brushwork ({tiles}).' + RULES + c['note'])


def gemini(prompt, inputs, out, previous=None):
    cmd = ['gemini-api', 'image', prompt, '--background', 'transparent', '--aspect-ratio', '1:1', '--image-size', '4K', '--out', str(out),
           '--output-format', 'json']
    if previous:
        cmd += ['--previous-interaction-id', previous]
    for i in inputs:
        cmd += ['--input', str(i)]
    r = subprocess.run(cmd, capture_output=True, text=True, timeout=1500)
    if r.returncode:
        raise SystemExit(f'gemini-api failed ({r.returncode}): {r.stdout[-1500:]} {r.stderr[-1500:]}')
    return json.loads(r.stdout)


def select_prev_grid(name, log):
    """Choose which earlier painted grid this turn continues from (cardinal -> upper -> face -> head)."""
    if name == 'cardinal':
        return None
    if name == 'face' and 'upper' in log:
        return log['upper']['response_id']
    if name == 'head':
        if 'face' in log:
            return log['face']['response_id']
        if 'upper' in log:
            return log['upper']['response_id']
    return log['cardinal']['response_id']


def load_loose_triangles(c, T):
    """Return (V_bake, F_loose) for loose_bones present on the rigged scaffold, or (None, None)."""
    bones = c.get('loose_bones') or []
    if not bones or c.get('loose_factor', 1.0) <= 1.0 or not c['scaffold'].exists():
        return None, None
    sys.path.insert(0, str(STUDIO / 'scaffold'))
    from retarget_clip import read_glb
    from transplant_hands import led_by, rig
    doc, acc = read_glb(c['scaffold'])
    if not doc.get('skins'):
        return None, None
    names, _, _ = rig(doc, acc)
    present = [b for b in bones if (b[:-1] if b.endswith('=') else b) in names]
    if not present:
        return None, None
    V, F, led = led_by(c['scaffold'], present)
    if not led.any():
        return None, None
    V_bake = T['scale'] * np.asarray(V, np.float64) @ np.array(T['rotation'], np.float64).T + np.array(T['translation'], np.float64)
    return V_bake, np.asarray(F[led], np.int64)


def project_loose_mask(V_bake, F_loose, vm, K, size=SIZE):
    """Rasterize loose-bone triangles into a boolean (size, size) mask in this tile's camera."""
    vm = np.asarray(vm, np.float64); K = np.asarray(K, np.float64)
    cam = V_bake @ vm[:3, :3].T + vm[:3, 3]
    z = cam[:, 2]
    ok = (z[F_loose] > 1e-4).all(1)
    if not ok.any():
        return np.zeros((size, size), bool)
    f_ok = F_loose[ok]
    inv_z = 1.0 / np.maximum(z, 1e-6)
    uv = np.stack([K[0, 0] * cam[:, 0] * inv_z + K[0, 2], K[1, 1] * cam[:, 1] * inv_z + K[1, 2]], 1)
    tri = uv[f_ok]
    in_view = (tri[..., 0].max(1) >= 0) & (tri[..., 0].min(1) < size) & (tri[..., 1].max(1) >= 0) & (tri[..., 1].min(1) < size)
    im = Image.new('L', (size, size), 0)
    draw = ImageDraw.Draw(im)
    for t in tri[in_view]:
        draw.polygon([(float(t[0, 0]), float(t[0, 1])), (float(t[1, 0]), float(t[1, 1])), (float(t[2, 0]), float(t[2, 1]))], fill=255)
    return np.asarray(im) > 0


def compute_keep_mask(gt, reach_px, loose_mask=None, loose_factor=1.0):
    """Soft alpha multiplier keeping paint within reach_px of gt, or reach_px * loose_factor of loose_mask."""
    from scipy import ndimage
    far = ndimage.distance_transform_edt(~gt)
    keep = np.clip((reach_px + 1.5 - far) / 3, 0, 1)
    if loose_mask is not None and loose_factor > 1.0 and loose_mask.any():
        far_loose = ndimage.distance_transform_edt(~loose_mask)
        keep = np.maximum(keep, np.clip((reach_px * loose_factor + 1.5 - far_loose) / 3, 0, 1))
    return keep


def cmd_paint(c, names):
    if not c['who'] or not c['refs']:
        raise SystemExit(f"paint needs 00-brief/painted.json with \"who\" and the approved paintings in 01-concept/approved ({c['ch']})")
    clay = c['out'] / 'clay'; out = c['out'] / 'painted'; out.mkdir(parents=True, exist_ok=True)
    grids = json.loads((clay / 'plan.json').read_text())['grids']
    logf = out / 'calls.json'; log = json.loads(logf.read_text()) if logf.exists() else {}
    for g in grids:
        if (names and g['name'] not in names) or (not names and g['name'] == 'check'):   # the check grid only when named
            continue
        first = g['name'] == 'cardinal'
        if not first and 'cardinal' not in log:
            raise SystemExit('paint the cardinal grid first: every other grid continues from its turn')
        # the face grid continues from upper when present; head continues from face (else upper, else cardinal)
        prev = select_prev_grid(g['name'], log)
        prompt = prompt_for(c, g, first)
        dst = out / f"grid-{g['name']}.png"
        res = gemini(prompt, (c['refs'] if first else []) + [clay / f"grid-{g['name']}.png"], dst, prev)
        got = Path(res.get('path') or dst)
        if got != dst:
            got.replace(dst)
        log[g['name']] = {'response_id': res.get('response_id'), 'previous': prev, 'prompt': prompt,
                          'usage': res.get('usage'), 'model': res.get('model')}
        logf.write_text(json.dumps(log, indent=1))
        print(g['name'], Image.open(dst).size, Image.open(dst).mode, res.get('response_id', '')[:24], flush=True)


def cmd_split(c):
    """Tiles from the painted grids. Paint farther from the clay than the bound bake's shell reach is cut away (alpha): the bake
    holds every Gaussian within that reach of the scaffold (or reach * loose_factor around loose bones such as Head/Hands), so
    it could only smear toward it ('reach' is each bake's own, in its bound.log). The scores are of the paint as it came, before the cut."""
    clay = c['out'] / 'clay'; painted = c['out'] / 'painted'; out = c['out'] / 'views'; out.mkdir(parents=True, exist_ok=True)
    grids = json.loads((clay / 'plan.json').read_text())['grids']
    T = transform(c)
    reach = c['shell_m'] * T['scale']   # bound_run.sh's reach: the shell in the bake's units
    loose_V, loose_F = load_loose_triangles(c, T)
    loose_factor = c.get('loose_factor', 1.0) if loose_V is not None else 1.0
    rows = []; marks = []
    for g in grids:
        src = painted / f"grid-{g['name']}.png"
        if not src.exists():
            continue
        im = Image.open(src).convert('RGBA')
        if im.size != (SIZE * 2, SIZE * 2):
            im = im.resize((SIZE * 2, SIZE * 2), Image.Resampling.LANCZOS)
        for ti, t in enumerate(g['tiles']):
            ox, oy = (ti % 2) * SIZE, (ti // 2) * SIZE
            tile = np.asarray(im.crop((ox, oy, ox + SIZE, oy + SIZE))).copy()
            pa = tile[..., 3] > 128
            gt = np.asarray(Image.open(clay / f"{g['name']}-{ti}-mask.png")) > 128
            py, px = np.where(pa); gy, gx = np.where(gt)
            reach_px = reach * t['K'][0][0] / t['dist'] + 2
            loose_mask = project_loose_mask(loose_V, loose_F, t['viewmat'], t['K'], SIZE) if loose_V is not None else None
            keep = compute_keep_mask(gt, reach_px, loose_mask, loose_factor)
            cut = float((tile[..., 3] / 255 * (1 - keep)).sum() / max(1.0, (tile[..., 3] / 255).sum()))
            tile[..., 3] = (tile[..., 3] * keep).round().astype(np.uint8)
            row = {'view': f"{g['name']}-{ti}", 'az': t['az'], 'el': t['el'],
                   'iou': round(float((pa & gt).sum() / max(1, (pa | gt).sum())), 4),
                   'covered': round(float((pa & gt).sum() / max(1, gt.sum())), 4),      # share of the clay the paint covers
                   'spill': round(float((pa & ~gt).sum() / max(1, pa.sum())), 4),       # share of the paint outside the clay
                   'cut': round(cut, 4), 'reach_px': round(reach_px, 1),                # share of the paint beyond the shell reach, cut away
                   **({'loose_reach_px': round(reach_px * loose_factor, 1)} if loose_V is not None else {}),
                   'dx': round(float(px.mean() - gx.mean()), 2) if len(px) else None,
                   'dy': round(float(py.mean() - gy.mean()), 2) if len(py) else None}
            Image.fromarray(tile, 'RGBA').save(out / f"{g['name']}-{ti}.png")
            rows.append(row); print(row, flush=True)
            if g['name'] in ('cardinal', 'diagonal', 'face'):   # the overlay: clay grey, paint beyond the clay red, clay the paint left bare blue
                o = np.full(pa.shape + (3,), 255, np.uint8); o[gt & pa] = (150, 150, 150); o[pa & ~gt] = (220, 40, 40); o[gt & ~pa] = (40, 80, 220)
                marks.append(Image.fromarray(o).resize((480, 480), Image.Resampling.BOX))
    (c['out'] / 'split.json').write_text(json.dumps(rows, indent=1))
    # what dagger-char's bound adopt files as the scaffold's outline score: here the clay's outline against the paint's, not a bake's cut-outs
    sc = c['run'] / 'bound/score'; mean = lambda k: round(float(np.mean([r[k] for r in rows])), 4)
    if (sc / 'scores.json').exists() and 'painted_views' not in json.loads((sc / 'scores.json').read_text()).get('source', ''):
        return   # an orbit bake's score of this scaffold against its cut-outs stays
    (sc / 'scores.json').write_text(json.dumps({'source': 'painted_views.py split: the clay outline against the painted outline, every painted view',
                                                'mean': {'mesh': {'iou': mean('iou'), 'covered': mean('covered'), 'spill': mean('spill')}, 'splat': {'iou': None}},
                                                'per_view': rows}, indent=1))
    sheet = Image.new('RGB', (480 * 4, 480 * max(1, -(-len(marks) // 4))), 'white')
    for i, m in enumerate(marks):
        sheet.paste(m, ((i % 4) * 480, (i // 4) * 480))
    sheet.save(sc / 'overlay.png')
    print('mean iou', round(float(np.mean([r['iou'] for r in rows])), 4), 'min', min(r['iou'] for r in rows),
          'mean cut', round(float(np.mean([r['cut'] for r in rows])), 4))


def cmd_data(c, mode=''):
    """data: the trained views. data heldout: those and the check grid as heldout (the trainer scores it, never trains on it).
    data check: the check grid alone -> RUN/painted/check-data, for score_views.py on a bake that never had it."""
    clay = c['out'] / 'clay'; views = c['out'] / 'views'; out = c['out'] / 'check-data' if mode == 'check' else c['run'] / 'bake/pv-data'
    subprocess.run(['rm', '-rf', str(out)]); (out / 'images').mkdir(parents=True, exist_ok=True)
    grids = json.loads((clay / 'plan.json').read_text())['grids']
    vms, Ks, meta = [], [], []
    for g in grids:
        if (g['name'] == 'check') != (mode == 'check') and not (g['name'] == 'check' and mode == 'heldout'):
            continue
        for ti, t in enumerate(g['tiles']):
            src = views / f"{g['name']}-{ti}.png"
            if not src.exists():
                continue
            i = len(vms)
            Image.open(src).convert('RGBA').save(out / 'images' / f'{i:03d}.png')
            vms.append(t['viewmat']); Ks.append(t['K'])
            # every view an anchor: trained, its pose refined by the bake's tiny --pose-lr (the paint sits within a pixel or two of the clay)
            meta.append({'index': i, 'name': f"{g['name']}-{ti}.png", 'role': 'heldout' if g['name'] == 'check' else 'anchor', 'background': [122, 122, 122],
                         'azimuth': t['az'], 'elevation': t['el']})
    np.savez_compressed(out / 'cameras.npz', viewmats=np.array(vms, np.float32), Ks=np.array(Ks, np.float32))
    (out / 'views.json').write_text(json.dumps({'size': SIZE, 'source': 'painted_views.py', 'views': meta}, indent=1))
    print('wrote', len(meta), 'views ->', out)


if __name__ == '__main__':
    if len(sys.argv) < 3 or sys.argv[1] not in ('frame', 'render', 'paint', 'split', 'data'):
        raise SystemExit(__doc__)
    cmd, c = sys.argv[1], character(sys.argv[2])
    {'frame': lambda: cmd_frame(c), 'render': lambda: cmd_render(c, sys.argv[3:]), 'paint': lambda: cmd_paint(c, sys.argv[3:]),
     'split': lambda: cmd_split(c), 'data': lambda: cmd_data(c, (sys.argv[3:] or [''])[0])}[cmd]()
