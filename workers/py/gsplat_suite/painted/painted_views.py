#!/usr/bin/env python3
"""painted_views.py: a bound bake's training views painted by Nano Banana 3 over clay renders of the character's scaffold at
exact cameras (rusty-dagger #11801, shipped for npc-022 and villager 454 in #11811; Patch 2026-12-16: "It does look a lot more
stable"). The paintings take the place of the orbit clip, its cut-outs, the camera solve, the first fit and the repaint rings:
the cameras are the ones the clay was rendered from, and the outline is the scaffold's.

  painted_views.py frame   CHAR_DIR             a character with no bake yet: place its scaffold in the bake's frame
                                                -> RUN/bound/score/transform.json (left alone when it exists)
  painted_views.py render  CHAR_DIR [GRID ...]  clay tiles, masks, cameras and 2x2 grids  -> RUN/painted/clay/
  painted_views.py check-scaffold CHAR_DIR [--min-iou 0.88] [--max-aspect-err 0.06] [--critic] [--strict]
                                                pre-paint gate: measure clay silhouette vs approved concept art
                                                -> RUN/painted/clay/concept_fit_gate.{json,png}
  painted_views.py project CHAR_DIR [GRID ...]  3D-project painted anchors onto target grids -> RUN/painted/projected/
  painted_views.py paint   CHAR_DIR [--recondition] [--force] [--input-resolution ...] [--thinking-level ...] [GRID ...]
                                                Nano Banana 3 paints each grid (gemini-api image, 4K) -> RUN/painted/painted/
  painted_views.py split   CHAR_DIR             tiles cut to the shell's reach, outline scores against the clay
                                                -> RUN/painted/views/, RUN/painted/split.json, RUN/bound/score/scores.json and overlay.png
  painted_views.py data    CHAR_DIR [heldout|check] [--stabilize]
                                                the trainer's dataset -> RUN/bake/pv-data (check: RUN/painted/check-data)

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
import fcntl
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
    # Seated / compact characters (W/H > 0.65) have proportionally taller heads relative to H:
    # keep standing humanoids (W/H <= 0.65) untouched while framing seated faces + beards cleanly.
    head_scale = float(np.clip(((hi[0] - lo[0]) / max(H, 1e-6)) / 0.65, 1.0, 1.55))
    top = p[p[:, 1] > hi[1] - 0.13 * head_scale * H]
    head = [float(top[:, 0].mean()), float(hi[1] - 0.082 * head_scale * H), float(top[:, 2].mean())]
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
    face = dict(el=4, dist=0.56 * head_scale * H, fov=27, target=head, frame='a close-up of the head and shoulders')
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
    old = {g['name']: g for g in json.loads((out / 'plan.json').read_text())['grids']} if (names and (out / 'plan.json').exists()) else {}
    p, f = scaffold(c)
    scene = o3d.t.geometry.RaycastingScene()
    scene.add_triangles(o3d.core.Tensor(p), o3d.core.Tensor(f.astype(np.uint32)))
    n = vertex_normals(p.astype(np.float64), f).astype(np.float32)
    ao = occlusion(scene, p, n)
    grids = plan(p)
    S = SIZE * SS
    for gi, g in enumerate(grids):
        if names and g['name'] not in names:     # render GRID...: only these, preserving any previously rendered plan entries
            if g['name'] in old:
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
    # Automatically evaluate scaffold-vs-concept fit whenever cardinal clay & approved refs exist
    if (out / 'cardinal-0-mask.png').exists() and c.get('refs'):
        try:
            rep = cmd_check_scaffold(c, [])
            status = 'PASS' if rep['passed'] else 'FAIL'
            f_iou = rep['front']['iou']
            b_str = f" back_iou={rep['back']['iou']:.4f}" if rep.get('back') else ''
            print(f"concept-fit gate: {status} front_iou={f_iou:.4f}{b_str} aspect_err={rep['front']['aspect_err']*100:.1f}% -> {rep.get('proof_png')}", flush=True)
        except Exception as exc:
            print(f"concept-fit gate skipped: {exc}", flush=True)


SCAFFOLD_BANDS = (
    ('head', 0.00, 0.16),
    ('shoulders_chest', 0.16, 0.34),
    ('mid_torso_arms', 0.34, 0.54),
    ('hem_hips', 0.54, 0.74),
    ('legs_boots', 0.74, 1.00),
)


def _normalize_mask_height(mask_bool, sz=512, pad=16):
    """Crop mask to tight bbox and scale cleanly to common height `sz - 2*pad` centered horizontally."""
    ys, xs = np.nonzero(mask_bool)
    if len(ys) == 0:
        return np.zeros((sz, sz), dtype=bool), 0.0, (0, 0, 1, 1)
    y0, y1, x0, x1 = int(ys.min()), int(ys.max()) + 1, int(xs.min()), int(xs.max()) + 1
    crop = mask_bool[y0:y1, x0:x1]
    ch, cw = crop.shape
    target_h = sz - 2 * pad
    sc = target_h / max(ch, 1)
    nw = min(sz - 4, max(1, int(round(cw * sc))))
    nh = min(target_h, max(1, int(round(ch * sc))))
    im = Image.fromarray((crop.astype(np.uint8) * 255)).resize((nw, nh), Image.Resampling.NEAREST)
    canvas = np.zeros((sz, sz), dtype=bool)
    ox, oy = (sz - nw) // 2, (sz - nh) // 2
    canvas[oy:oy + nh, ox:ox + nw] = np.asarray(im) > 127
    return canvas, float(cw) / max(float(ch), 1.0), (x0, y0, x1, y1)


def _fit_rgb_to_box(img_path, bbox, sz=512, pad=16, bg=(128, 128, 128)):
    im = Image.open(img_path).convert('RGBA')
    x0, y0, x1, y1 = bbox
    crop = im.crop((x0, y0, x1, y1))
    cw, ch = crop.size
    target_h = sz - 2 * pad
    sc = target_h / max(ch, 1)
    nw = min(sz - 4, max(1, int(round(cw * sc))))
    nh = min(target_h, max(1, int(round(ch * sc))))
    crop_r = crop.resize((nw, nh), Image.Resampling.LANCZOS)
    canvas = Image.new('RGBA', (sz, sz), (*bg, 255))
    ox, oy = (sz - nw) // 2, (sz - nh) // 2
    canvas.alpha_composite(crop_r, (ox, oy))
    return canvas.convert('RGB')


def _score_mask_pair(ref_mask, clay_mask, sz=512, pad=16):
    c_ref, ar_ref, box_ref = _normalize_mask_height(ref_mask, sz=sz, pad=pad)
    c_clay, ar_clay, box_clay = _normalize_mask_height(clay_mask, sz=sz, pad=pad)
    inter = int((c_ref & c_clay).sum())
    union = max(1, int((c_ref | c_clay).sum()))
    ref_n = max(1, int(c_ref.sum()))
    clay_n = max(1, int(c_clay.sum()))
    iou = float(inter) / union
    concept_only = float((c_ref & ~c_clay).sum()) / ref_n
    clay_only = float((c_clay & ~c_ref).sum()) / clay_n
    aspect_err = abs(ar_clay - ar_ref) / max(ar_ref, 1e-4)

    # Height-band breakdown over [pad .. sz - pad]
    bands = {}
    h_span = sz - 2 * pad
    for bname, f0, f1 in SCAFFOLD_BANDS:
        ry0 = pad + int(round(f0 * h_span))
        ry1 = pad + int(round(f1 * h_span))
        rb = c_ref[ry0:ry1]
        cb = c_clay[ry0:ry1]
        b_inter = int((rb & cb).sum())
        b_union = max(1, int((rb | cb).sum()))
        # Median horizontal span per row in this band
        r_spans = [int(np.nonzero(row)[0][-1] - np.nonzero(row)[0][0] + 1) for row in rb if row.any()]
        c_spans = [int(np.nonzero(row)[0][-1] - np.nonzero(row)[0][0] + 1) for row in cb if row.any()]
        r_w = float(np.median(r_spans)) if r_spans else 0.0
        c_w = float(np.median(c_spans)) if c_spans else 0.0
        bands[bname] = {
            'iou': round(float(b_inter) / b_union, 4),
            'width_ratio': round(c_w / max(r_w, 1.0), 3) if r_w > 0 else 0.0,
        }

    # Red/Cyan diff visualization: Green=match, Red=concept missing in clay, Cyan=extra clay
    diff = np.full((sz, sz, 3), 32, dtype=np.uint8)
    diff[c_ref & c_clay] = (70, 195, 95)
    diff[c_ref & ~c_clay] = (230, 68, 68)
    diff[c_clay & ~c_ref] = (64, 196, 235)
    return {
        'iou': round(iou, 4),
        'concept_only_frac': round(concept_only, 4),
        'clay_only_frac': round(clay_only, 4),
        'aspect_ref': round(ar_ref, 4),
        'aspect_clay': round(ar_clay, 4),
        'aspect_err': round(aspect_err, 4),
        'bands': bands,
        '_box_ref': box_ref,
        '_box_clay': box_clay,
        '_diff_rgb': diff,
    }


def evaluate_scaffold_vs_concept(
    concept_front,
    clay_front_mask,
    concept_back=None,
    clay_back_mask=None,
    *,
    clay_front_rgb=None,
    clay_back_rgb=None,
    min_iou=0.88,
    max_aspect_err=0.06,
    out_png=None,
):
    """Hard pre-paint gate measuring clay scaffold alignment directly against approved concept art."""
    f_ref = np.asarray(Image.open(concept_front).convert('RGBA'))[..., 3] > 20
    f_clay = np.asarray(Image.open(clay_front_mask).convert('L')) > 127
    front = _score_mask_pair(f_ref, f_clay)

    back = None
    if concept_back is not None and clay_back_mask is not None and Path(concept_back).exists() and Path(clay_back_mask).exists():
        b_ref = np.asarray(Image.open(concept_back).convert('RGBA'))[..., 3] > 20
        b_clay = np.asarray(Image.open(clay_back_mask).convert('L')) > 127
        back = _score_mask_pair(b_ref, b_clay)

    reasons = []
    for side_lbl, st in (('front', front), ('back', back)):
        if st is None:
            continue
        if st['iou'] < min_iou:
            reasons.append(f"{side_lbl} silhouette IoU {st['iou']:.4f} < {min_iou:.2f} (missing={st['concept_only_frac']*100:.1f}%, extra_clay={st['clay_only_frac']*100:.1f}%)")
        if st['aspect_err'] > max_aspect_err:
            reasons.append(f"{side_lbl} aspect ratio drift {st['aspect_err']*100:.1f}% > {max_aspect_err*100:.1f}% (ref={st['aspect_ref']:.3f} vs clay={st['aspect_clay']:.3f})")
        for bname, bst in st['bands'].items():
            if bst['iou'] < 0.72:
                reasons.append(f"{side_lbl}.{bname} band IoU {bst['iou']:.3f} < 0.72 (width_ratio={bst['width_ratio']:.2f}x)")

    passed = len(reasons) == 0

    if out_png is not None:
        sz = 512
        rows = 2 if back is not None else 1
        hdr_h = 56
        sheet = Image.new('RGB', (sz * 3, hdr_h + sz * rows), (24, 26, 30))
        draw = ImageDraw.Draw(sheet)
        status_txt = 'PASS' if passed else 'FAIL'
        status_col = (95, 225, 120) if passed else (245, 95, 85)
        b_sum = f" | Back IoU={back['iou']:.3f} AspErr={back['aspect_err']*100:.1f}%" if back else ''
        draw.text((14, 10), f"Pre-Paint Scaffold-vs-Concept Gate: {status_txt} | Front IoU={front['iou']:.3f} AspErr={front['aspect_err']*100:.1f}%{b_sum}", fill=status_col)
        draw.text((14, 32), "Diff Legend: Green=Match | Red=Missing from Clay | Cyan=Extra Clay beyond Concept", fill=(205, 210, 218))

        def paste_row(row_idx, lbl, ref_p, clay_p, st):
            y0 = hdr_h + row_idx * sz
            ref_im = _fit_rgb_to_box(ref_p, st['_box_ref'], sz=sz)
            clay_im = _fit_rgb_to_box(clay_p, st['_box_clay'], sz=sz) if (clay_p and Path(clay_p).exists()) else Image.fromarray(st['_diff_rgb'])
            diff_im = Image.fromarray(st['_diff_rgb'])
            sheet.paste(ref_im, (0, y0))
            sheet.paste(clay_im, (sz, y0))
            sheet.paste(diff_im, (sz * 2, y0))
            draw.text((10, y0 + 8), f"Approved Concept ({lbl})", fill=(240, 240, 240))
            draw.text((sz + 10, y0 + 8), f"Scaffold Clay ({lbl})", fill=(240, 240, 240))
            draw.text((sz * 2 + 10, y0 + 8), f"Overlay IoU={st['iou']:.3f} (ref={st['aspect_ref']:.2f} clay={st['aspect_clay']:.2f})", fill=(240, 240, 240))

        paste_row(0, 'Front', concept_front, clay_front_rgb, front)
        if back is not None:
            paste_row(1, 'Back', concept_back, clay_back_rgb, back)
        Path(out_png).parent.mkdir(parents=True, exist_ok=True)
        sheet.save(out_png)

    def _clean(st):
        if st is None:
            return None
        return {k: v for k, v in st.items() if not k.startswith('_')}

    return {
        'passed': passed,
        'thresholds': {'min_iou': min_iou, 'max_aspect_err': max_aspect_err},
        'reasons': reasons,
        'front': _clean(front),
        'back': _clean(back),
        'proof_png': str(out_png) if out_png is not None else None,
    }


def _run_scaffold_visual_critic(proof_png, who=''):
    """Fast gemini-4-helium qualitative fit audit on concept_fit_gate.png before painting."""
    sys.path.insert(0, str(STUDIO / 'bench'))
    import visual_critic as VC
    schema = {
        'type': 'object',
        'properties': {
            'silhouette_match_score': {'type': 'number'},
            'proportions_match_score': {'type': 'number'},
            'costume_structure_score': {'type': 'number'},
            'ready_for_paint': {'type': 'boolean'},
            'mismatches': {'type': 'array', 'items': {'type': 'string'}},
            'summary': {'type': 'string'},
        },
        'required': ['silhouette_match_score', 'proportions_match_score', 'costume_structure_score', 'ready_for_paint', 'mismatches', 'summary'],
    }
    prompt = (
        f"Audit this pre-paint 3D scaffold fit proof for character ({who or 'humanoid'}). "
        "Each row shows: LEFT = Approved Concept Art, MIDDLE = 3D Clay Scaffold, RIGHT = Silhouette Diff Overlay "
        "(Green = match, Red = missing from clay, Cyan = extra clay sticking out). "
        "Be strict and specific: check head/hat shape, neck/shoulder/torso proportions, arm pose angle, sleeve length and cuffs, "
        "collar/neckline/capelet structure, coat hem length, trouser fit, and boot shape/bulk. "
        "Set ready_for_paint=false if NB3 would have to warp the character's design to fit the clay. Score 0..10."
    )
    parsed, _ = VC._call_gemini_structured(prompt, [proof_png], schema, model=VC.DEFAULT_MODEL, thinking_level='medium')
    return parsed


def cmd_check_scaffold(c, raw_args=()):
    min_iou, max_aspect_err, use_critic, strict = 0.88, 0.06, False, False
    i = 0
    while i < len(raw_args):
        a = raw_args[i]
        if a == '--min-iou' and i + 1 < len(raw_args):
            min_iou = float(raw_args[i + 1]); i += 2
        elif a == '--max-aspect-err' and i + 1 < len(raw_args):
            max_aspect_err = float(raw_args[i + 1]); i += 2
        elif a == '--critic':
            use_critic = True; i += 1
        elif a == '--strict':
            strict = True; i += 1
        else:
            i += 1

    clay = c['out'] / 'clay'
    f_mask = clay / 'cardinal-0-mask.png'
    b_mask = clay / 'cardinal-2-mask.png'
    if not f_mask.exists():
        raise SystemExit(f'{f_mask} is missing: run `painted_views.py render {c["ch"]} cardinal` first')
    if not c.get('refs'):
        raise SystemExit(f'approved concept art missing in {c["ch"]}/01-concept/approved')

    c_front = c['refs'][0]
    c_back = c['refs'][1] if len(c['refs']) > 1 else None
    out_png = clay / 'concept_fit_gate.png'
    rep = evaluate_scaffold_vs_concept(
        c_front, f_mask, c_back, b_mask if b_mask.exists() else None,
        clay_front_rgb=clay / 'cardinal-0.png',
        clay_back_rgb=clay / 'cardinal-2.png',
        min_iou=min_iou, max_aspect_err=max_aspect_err, out_png=out_png,
    )
    if use_critic:
        crit = _run_scaffold_visual_critic(out_png, who=c.get('who') or '')
        rep['critic'] = crit
        if not crit.get('ready_for_paint', False):
            rep['passed'] = False
            rep['reasons'].append(f"helium critic rejected scaffold fit: {crit.get('summary', '')}")
    out_json = clay / 'concept_fit_gate.json'
    out_json.write_text(json.dumps(rep, indent=2) + '\n')
    print(json.dumps(rep, indent=2), flush=True)
    if strict and not rep['passed']:
        raise SystemExit(f"Scaffold failed concept-fit gate ({len(rep['reasons'])} issue(s)); inspect {out_png}")
    return rep


RULES = (' PLACEMENT LOCK: every figure keeps the exact position, scale, pose, proportions and viewing angle of its clay tile; do not move, '
         'resize, turn or re-pose anything, and keep the 2x2 layout exactly. The clay is only a rough blockout of the same character: paint '
         'the finished character over it with real facial features, hair strands, fur tufts, separate fingers, cloth edges, stitching and folds; '
         'fine edge detail such as fur, hair and ragged cloth may reach a little past the clay outline, but every large shape stays on its clay. '
         'All four tiles show ONE character at ONE instant: the same clothing, colours, patterns and small details seen from each side, each item '
         'on the same side of the body as in the paintings, nothing mirrored, added or dropped. LIGHT: soft even ambient studio light from '
         'all directions, identical in every tile, with gentle shading only inside folds and creases; no directional light, no highlights that '
         'move with the viewer, no cast shadows, no ground. No text, labels, borders or grid lines. Fully transparent background.')
ORDER = ('top-left', 'top-right', 'bottom-left', 'bottom-right')


VALID_THINKING_LEVELS = ('minimal', 'medium', 'high')
VALID_INPUT_RESOLUTIONS = ('low', 'medium', 'high', 'ultra_high')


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


def prompt_for_recondition(c, g, n_refs, has_anchor_grid, source_names):
    """Prompt for coarse-to-fine 3D projective re-conditioning over a colored scaffold proxy grid."""
    tiles = '; '.join(f"{o}: {t['frame']}, {side(t['az'])}" for o, t in zip(ORDER, g['tiles']))
    parts = []
    if n_refs == 1:
        parts.append(f"Image 1 is the approved concept painting of one character ({c['who']}).")
    elif n_refs >= 2:
        ref_list = ', '.join(str(i + 1) for i in range(n_refs))
        parts.append(f"Images {ref_list} are the approved concept paintings of one character ({c['who']}).")
    idx = n_refs + 1
    if has_anchor_grid:
        parts.append(
            f'Image {idx} is the ALREADY-PAINTED canonical 2x2 turnaround grid of this exact character — keep its exact identity, '
            'face, hair, colours, garment patterns, exposure, and painted brushwork.'
        )
        idx += 1
    src_desc = '+'.join(source_names) if source_names else 'cardinal'
    parts.append(
        f'Image {idx} is a 2x2 grid of four target views ({tiles}) where regions visible in {src_desc} have ALREADY been '
        '3D-projected onto the exact character geometry in colour, while unseen angles and crevices remain matte grey clay. '
        'PROJECTION LOCK: preserve the exact colours, garment seams, motif positions, facial proportions and silhouette already '
        'projected on the coloured surfaces—refine only minor 3D-projection stretch or seam softness into crisp brushwork matching '
        'the approved style without shifting features or changing exposure. Complete all matte grey clay regions seamlessly in the '
        'exact same painted medium, colours and flat ambient studio lighting, without smoothing toward glossy 3D rendering.'
    )
    return ' '.join(parts) + RULES + c['note']


def select_projection_sources(grid_name, painted_dir):
    """Choose already-painted anchor grids to 3D-project onto `grid_name` (coarse-to-fine)."""
    if grid_name == 'cardinal':
        return []
    if grid_name == 'diagonal':
        order = ('cardinal',)
    elif grid_name == 'face':
        order = ('cardinal', 'diagonal', 'upper')
    elif grid_name == 'head':
        order = ('cardinal', 'diagonal', 'upper', 'face')
    else:
        order = ('cardinal', 'diagonal')
    return [nm for nm in order if (Path(painted_dir) / f'grid-{nm}.png').exists()]


def build_gemini_cmd(
    prompt,
    inputs,
    out,
    previous=None,
    *,
    input_resolution=None,
    thinking_level=None,
    output_mime_type='image/png',
    mask=None,
    image_size=None,
):
    """Build exact `gemini-api image` CLI command with validated Nano Banana 3 controls."""
    img_sz = image_size or os.environ.get('NB3_IMAGE_SIZE') or '4K'
    cmd = ['gemini-api', 'image', prompt, '--background', 'transparent', '--aspect-ratio', '1:1', '--image-size', str(img_sz),
           '--out', str(out), '--output-format', 'json']
    if output_mime_type:
        cmd += ['--output-mime-type', str(output_mime_type)]
    if thinking_level:
        tl = str(thinking_level).lower()
        if tl not in VALID_THINKING_LEVELS:
            raise ValueError(f'Invalid thinking_level {thinking_level!r}: must be one of {VALID_THINKING_LEVELS}')
        cmd += ['--thinking-level', tl]
    if previous:
        cmd += ['--previous-interaction-id', previous]
    if mask:
        cmd += ['--mask', str(mask)]
    in_list = [str(i) for i in (inputs or [])]
    for i in in_list:
        cmd += ['--input', i]
    # gemini-api CLI requires at least one --input when --input-resolution is supplied
    if input_resolution and in_list:
        ir = str(input_resolution).lower()
        if ir not in VALID_INPUT_RESOLUTIONS:
            raise ValueError(f'Invalid input_resolution {input_resolution!r}: must be one of {VALID_INPUT_RESOLUTIONS}')
        cmd += ['--input-resolution', ir]
    return cmd


def gemini(
    prompt,
    inputs,
    out,
    previous=None,
    *,
    input_resolution=None,
    thinking_level=None,
    output_mime_type='image/png',
    mask=None,
    image_size=None,
):
    cmd = build_gemini_cmd(
        prompt,
        inputs,
        out,
        previous=previous,
        input_resolution=input_resolution,
        thinking_level=thinking_level,
        output_mime_type=output_mime_type,
        mask=mask,
        image_size=image_size,
    )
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


def _load_painted_source_views(c, grids_by_name, source_names):
    """Extract cleaned RGBA source tiles from already-painted 2x2 grids for 3D projection."""
    painted = c['out'] / 'painted'
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    import stabilize_views as SV

    sources = []
    for sname in source_names:
        gpath = painted / f'grid-{sname}.png'
        if not gpath.exists() or sname not in grids_by_name:
            continue
        im = Image.open(gpath).convert('RGBA')
        if im.size != (SIZE * 2, SIZE * 2):
            im = im.resize((SIZE * 2, SIZE * 2), Image.Resampling.LANCZOS)
        # Weight cardinal slightly higher as primary anchor; upper/face higher on close-up detail
        wt = 1.15 if sname == 'cardinal' else (1.25 if sname in ('upper', 'face') else 1.0)
        for ti, t in enumerate(grids_by_name[sname]['tiles']):
            ox, oy = (ti % 2) * SIZE, (ti // 2) * SIZE
            tile = np.asarray(im.crop((ox, oy, ox + SIZE, oy + SIZE)), dtype=np.uint8)
            sources.append(SV.prepare_source_view(tile, t['viewmat'], t['K'], name=f'{sname}-{ti}', weight=wt))
    return sources


def cmd_project(c, names=(), source_grids=None):
    """Project already-painted anchor grids onto target grids via exact 3D scaffold raycasting."""
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    import stabilize_views as SV

    clay = c['out'] / 'clay'
    painted = c['out'] / 'painted'
    out = c['out'] / 'projected'
    out.mkdir(parents=True, exist_ok=True)
    plan_doc = json.loads((clay / 'plan.json').read_text())
    grids = plan_doc['grids']
    grids_by_name = {g['name']: g for g in grids}

    p, f = scaffold(c)
    scene = SV.build_raycast_scene(p, f)
    n = SV.vertex_normals(p, f)
    ao = SV.compute_vertex_ao(scene, p, n, rays=64)

    rep_path = out / 'project_report.json'
    report = json.loads(rep_path.read_text()) if rep_path.exists() else {}
    cached_sources = {}

    targets = [g for g in grids if (names and g['name'] in names) or (not names and g['name'] != 'cardinal')]
    for g in targets:
        gname = g['name']
        src_names = list(source_grids) if source_grids else select_projection_sources(gname, painted)
        if not src_names:
            print(f'project {gname}: skipped (no painted anchor grids found in {painted})', flush=True)
            continue
        key = tuple(src_names)
        if key not in cached_sources:
            cached_sources[key] = _load_painted_source_views(c, grids_by_name, src_names)
        src_views = cached_sources[key]
        if not src_views:
            continue
        sheet, mask_sheet, tile_stats = SV.project_views_onto_grid(scene, p, f, n, ao, src_views, g, size=SIZE)
        Image.fromarray(sheet, 'RGB').save(out / f'grid-{gname}.png')
        Image.fromarray(mask_sheet, 'L').save(out / f'grid-{gname}-unseen-mask.png')
        report[gname] = {'sources': src_names, 'tiles': tile_stats}
        rep_path.write_text(json.dumps(report, indent=1) + '\n')
        seen = [st['seen_frac'] for st in tile_stats]
        print(f'project {gname} <- {src_names} seen={seen}', flush=True)
    return report


def _resolve_nb3_controls(grid_name, input_res_arg=None, thinking_arg=None):
    ir = input_res_arg or os.environ.get('NB3_INPUT_RES') or 'auto'
    if ir == 'auto':
        ir = 'ultra_high' if grid_name in ('cardinal', 'face') else 'high'
    elif ir == 'none':
        ir = None
    tl = thinking_arg or os.environ.get('NB3_THINKING') or 'auto'
    if tl == 'auto':
        tl = 'high' if grid_name in ('cardinal', 'diagonal', 'upper', 'face', 'head', 'check') else 'medium'
    elif tl == 'none':
        tl = None
    return ir, tl


def _parse_paint_args(raw_args):
    recondition = os.environ.get('NB3_RECONDITION', '0') == '1'
    recondition_explicit = False
    use_mask = False
    chain = False
    force = False
    input_res = None
    thinking = None
    names = []
    i = 0
    while i < len(raw_args):
        a = raw_args[i]
        if a == '--recondition':
            recondition = True; recondition_explicit = True; i += 1
        elif a == '--no-recondition':
            recondition = False; recondition_explicit = True; i += 1
        elif a == '--use-mask':
            use_mask = True; i += 1
        elif a == '--chain':
            chain = True; i += 1
        elif a == '--force':
            force = True; i += 1
        elif a == '--input-resolution' and i + 1 < len(raw_args):
            input_res = raw_args[i + 1]; i += 2
        elif a == '--thinking-level' and i + 1 < len(raw_args):
            thinking = raw_args[i + 1]; i += 2
        else:
            names.append(a); i += 1
    return {'recondition': recondition, 'recondition_explicit': recondition_explicit, 'use_mask': use_mask,
            'chain': chain, 'force': force, 'input_resolution': input_res, 'thinking_level': thinking, 'names': names}


def _prepare_inline_anchor(png_path, cache_dir, max_bytes=3_200_000):
    """Ensure an inline reference/anchor image stays comfortably below gemini-api's 20 MB base64 cap."""
    p = Path(png_path)
    if p.stat().st_size <= max_bytes:
        return p
    cache_dir = Path(cache_dir)
    cache_dir.mkdir(parents=True, exist_ok=True)
    # Include parent folder tag so identically named files from different dirs never collide
    tag = f'{p.parent.name}-{p.stem}'
    cached = cache_dir / f'{tag}-inline.png'
    if cached.exists() and cached.stat().st_mtime >= p.stat().st_mtime and cached.stat().st_size <= max_bytes:
        return cached
    im = Image.open(p).convert('RGBA')
    bg = Image.new('RGBA', im.size, (GREY, GREY, GREY, 255))
    comp = Image.alpha_composite(bg, im).convert('RGB')
    comp.save(cached, format='PNG', optimize=True)
    if cached.stat().st_size > max_bytes:
        w, h = comp.size
        scale = min(2048.0 / max(w, h), 1.0)
        comp2 = comp.resize((max(1, int(round(w * scale))), max(1, int(round(h * scale)))), Image.Resampling.LANCZOS)
        comp2.save(cached, format='PNG', optimize=True)
        if cached.stat().st_size > max_bytes:
            jpg = cache_dir / f'{tag}-inline.jpg'
            comp2.save(jpg, format='JPEG', quality=94, optimize=True)
            cached.unlink(missing_ok=True)
            return jpg
    return cached


def _needs_project(proj_dir, gname, src_names, painted_dir):
    """Check whether projected/grid-{gname}.png needs to be regenerated for src_names."""
    proj_img = proj_dir / f'grid-{gname}.png'
    rep_path = proj_dir / 'project_report.json'
    if not proj_img.exists() or not rep_path.exists():
        return True
    try:
        rep = json.loads(rep_path.read_text())
    except Exception:
        return True
    entry = rep.get(gname)
    if not entry or entry.get('sources') != list(src_names):
        return True
    proj_mtime = proj_img.stat().st_mtime
    for s in src_names:
        sp = painted_dir / f'grid-{s}.png'
        if not sp.exists() or sp.stat().st_mtime > proj_mtime:
            return True
    return False


def cmd_paint(c, raw_args):
    opts = _parse_paint_args(raw_args)
    names = opts['names']
    recondition = opts['recondition']
    if not c['who'] or not c['refs']:
        raise SystemExit(f"paint needs 00-brief/painted.json with \"who\" and the approved paintings in 01-concept/approved ({c['ch']})")
    clay = c['out'] / 'clay'; out = c['out'] / 'painted'; out.mkdir(parents=True, exist_ok=True)
    gate_f = clay / 'concept_fit_gate.json'
    if gate_f.exists() and not opts.get('force'):
        gate = json.loads(gate_f.read_text())
        if not gate.get('passed', True):
            reasons = '; '.join(gate.get('reasons', []))
            raise SystemExit(
                f"paint blocked by pre-paint scaffold-vs-concept gate ({gate_f}): {reasons}. "
                f"Inspect {gate.get('proof_png')} and improve scaffold fit (or pass --force to override)."
            )
    proj_dir = c['out'] / 'projected'
    grids = json.loads((clay / 'plan.json').read_text())['grids']
    logf = out / 'calls.json'; log = json.loads(logf.read_text()) if logf.exists() else {}

    # Coarse-to-fine ordering in recondition mode: cardinal -> diagonal -> upper -> face -> head -> rest
    if recondition:
        priority = {'cardinal': 0, 'diagonal': 1, 'upper': 2, 'face': 3, 'head': 4, 'lower': 5,
                    'between-a': 6, 'between-b': 7, 'high': 8, 'low': 9, 'check': 10}
        grids = sorted(grids, key=lambda g: priority.get(g['name'], 99))

    for g in grids:
        gname = g['name']
        if (names and gname not in names) or (not names and gname == 'check'):   # the check grid only when named
            continue
        first = gname == 'cardinal'
        ir, tl = _resolve_nb3_controls(gname, opts['input_resolution'], opts['thinking_level'])
        dst = out / f"grid-{gname}.png"
        mask_path = None
        src_names = []

        ref_inputs = [_prepare_inline_anchor(r, proj_dir, max_bytes=3_200_000) for r in c['refs']]
        # Close-up face/head grids MUST default to 3D reconditioning once cardinal+diagonal exist so
        # Nano Banana 3 never shrinks/shifts face-0 relative to the 3D clay eyes/mouth (unless --no-recondition).
        use_recond = recondition
        if (not use_recond) and (not opts.get('recondition_explicit')) and gname in ('face', 'head'):
            if (out / 'grid-cardinal.png').exists() and (out / 'grid-diagonal.png').exists():
                use_recond = True
                print(f'auto-enabling --recondition for close-up grid {gname} (locks eye/mouth geometry to 3D projection)', flush=True)
        if use_recond and not first:
            src_names = select_projection_sources(gname, out)
            if not src_names:
                raise SystemExit('paint --recondition needs painted/grid-cardinal.png first')
            # Project fresh anchor views onto this target grid before calling Nano Banana 3
            if _needs_project(proj_dir, gname, src_names, out):
                cmd_project(c, names=[gname], source_grids=src_names)
            proj_grid = _prepare_inline_anchor(proj_dir / f'grid-{gname}.png', proj_dir, max_bytes=4_500_000)
            anchor_grid = out / 'grid-cardinal.png'
            anchor_inputs = [_prepare_inline_anchor(anchor_grid, proj_dir, max_bytes=3_200_000)] if anchor_grid.exists() else []
            inputs = ref_inputs + anchor_inputs + [proj_grid]
            prompt = prompt_for_recondition(c, g, len(c['refs']), bool(anchor_inputs), src_names)
            prev = select_prev_grid(gname, log) if (opts['chain'] and 'cardinal' in log) else None
            if opts['use_mask'] and (proj_dir / f'grid-{gname}-unseen-mask.png').exists():
                mask_path = proj_dir / f'grid-{gname}-unseen-mask.png'
        else:
            if not first and 'cardinal' not in log:
                raise SystemExit('paint the cardinal grid first: every other grid continues from its turn')
            prev = select_prev_grid(gname, log)
            prompt = prompt_for(c, g, first)
            clay_grid = _prepare_inline_anchor(clay / f"grid-{gname}.png", proj_dir, max_bytes=4_500_000)
            inputs = (ref_inputs if first else []) + [clay_grid]

        res = gemini(prompt, inputs, dst, previous=prev, input_resolution=ir, thinking_level=tl, mask=mask_path)
        got = Path(res.get('path') or dst)
        if got != dst:
            got.replace(dst)
        entry = {
            'response_id': res.get('response_id'),
            'previous': prev,
            'recondition': bool(use_recond and not first),
            'projection_sources': src_names,
            'input_resolution': ir,
            'thinking_level': tl,
            'mask': str(mask_path) if mask_path else None,
            'prompt': prompt,
            'usage': res.get('usage'),
            'model': res.get('model'),
        }
        lockf = out / '.calls.lock'
        with open(lockf, 'w') as lf:
            fcntl.flock(lf.fileno(), fcntl.LOCK_EX)
            cur = json.loads(logf.read_text()) if logf.exists() else {}
            cur[gname] = entry
            logf.write_text(json.dumps(cur, indent=1))
            log[gname] = entry
        print(gname, Image.open(dst).size, Image.open(dst).mode, f'ir={ir} tl={tl} recond={bool(use_recond and not first)}',
              res.get('response_id', '')[:24], flush=True)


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
    drifted = [
        r for r in rows
        if (r.get('dx') is not None and abs(r['dx']) > 25.0)
        or (r.get('dy') is not None and abs(r['dy']) > 25.0)
        or r['iou'] < 0.85
    ]
    if drifted:
        summary = ', '.join(f"{r['view']}(iou={r['iou']:.3f},dx={r['dx']},dy={r['dy']})" for r in drifted)
        print(f"ALIGN_WARN {len(drifted)} tile(s) exceeded alignment thresholds (|dx|,|dy|>25px or iou<0.85): {summary}", flush=True)


def _parse_data_args(raw_args):
    if isinstance(raw_args, str):
        raw_args = [raw_args] if raw_args else []
    mode = ''
    stabilize = False
    rim_clean = True
    overlap_gains = True
    face_tps = True
    sh1_delight = True
    for a in raw_args:
        if a in ('heldout', 'check'):
            mode = a
        elif a == '--stabilize':
            stabilize = True
        elif a == '--no-rim-clean':
            rim_clean = False
        elif a == '--no-overlap-gains':
            overlap_gains = False
        elif a == '--no-face-tps':
            face_tps = False
        elif a == '--no-delight':
            sh1_delight = False
    return {
        'mode': mode,
        'stabilize': stabilize,
        'rim_clean': rim_clean,
        'overlap_gains': overlap_gains,
        'face_tps': face_tps,
        'sh1_delight': sh1_delight,
    }


def cmd_data(c, raw_args=''):
    """data: the trained views. data heldout: those and the check grid as heldout (the trainer scores it, never trains on it).
    data check: the check grid alone -> RUN/painted/check-data, for score_views.py on a bake that never had it.
    Pass --stabilize to run VDTM rim clean + perspective overlap RGB gains + 3D face TPS lock + R^2-gated SH1 delighting."""
    opts = _parse_data_args(raw_args)
    mode = opts['mode']
    clay = c['out'] / 'clay'; views = c['out'] / 'views'; out = c['out'] / 'check-data' if mode == 'check' else c['run'] / 'bake/pv-data'
    subprocess.run(['rm', '-rf', str(out)]); (out / 'images').mkdir(parents=True, exist_ok=True)
    grids = json.loads((clay / 'plan.json').read_text())['grids']
    vms, Ks, meta, loaded = [], [], [], []
    for g in grids:
        if (g['name'] == 'check') != (mode == 'check') and not (g['name'] == 'check' and mode == 'heldout'):
            continue
        for ti, t in enumerate(g['tiles']):
            src = views / f"{g['name']}-{ti}.png"
            if not src.exists():
                continue
            i = len(vms)
            arr = np.asarray(Image.open(src).convert('RGBA'), dtype=np.uint8)
            vms.append(t['viewmat']); Ks.append(t['K'])
            # every view an anchor: trained, its pose refined by the bake's tiny --pose-lr (the paint sits within a pixel or two of the clay)
            rec = {'index': i, 'name': f"{g['name']}-{ti}.png", 'role': 'heldout' if g['name'] == 'check' else 'anchor',
                   'background': [122, 122, 122], 'azimuth': t['az'], 'elevation': t['el']}
            meta.append(rec)
            loaded.append({**rec, 'viewmat': t['viewmat'], 'K': t['K'], 'rgba': arr})

    if opts['stabilize'] and loaded:
        sys.path.insert(0, str(Path(__file__).resolve().parent))
        import stabilize_views as SV
        p, f = scaffold(c)
        rep = SV.stabilize_views_in_memory(
            p, f, loaded,
            do_rim_clean=opts['rim_clean'],
            do_overlap_gains=opts['overlap_gains'],
            do_face_tps=opts['face_tps'],
            do_sh1_delight=opts['sh1_delight'],
        )
        (out / 'stabilize_report.json').write_text(json.dumps(rep, indent=2) + '\n')
        print('stabilized:', json.dumps({'before': rep['before'], 'after': rep['after']}), flush=True)

    for i, item in enumerate(loaded):
        Image.fromarray(item['rgba'], 'RGBA').save(out / 'images' / f'{i:03d}.png')

    np.savez_compressed(out / 'cameras.npz', viewmats=np.array(vms, np.float32), Ks=np.array(Ks, np.float32))
    (out / 'views.json').write_text(json.dumps({'size': SIZE, 'source': 'painted_views.py', 'stabilized': opts['stabilize'],
                                                'views': meta}, indent=1))
    print('wrote', len(meta), 'views ->', out)


if __name__ == '__main__':
    if len(sys.argv) < 3 or sys.argv[1] not in ('frame', 'render', 'check-scaffold', 'project', 'paint', 'split', 'data'):
        raise SystemExit(__doc__)
    cmd, c = sys.argv[1], character(sys.argv[2])
    {'frame': lambda: cmd_frame(c), 'render': lambda: cmd_render(c, sys.argv[3:]),
     'check-scaffold': lambda: cmd_check_scaffold(c, sys.argv[3:]),
     'project': lambda: cmd_project(c, sys.argv[3:]), 'paint': lambda: cmd_paint(c, sys.argv[3:]),
     'split': lambda: cmd_split(c), 'data': lambda: cmd_data(c, sys.argv[3:])}[cmd]()
