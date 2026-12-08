#!/usr/bin/env python3
"""Recolour one garment on a baked splat character, with no rebake. Experiment (Patch's modular-variety question, 2026-11-29).

    garment_recolour.py masks   RUN --data R1_DATA --prompt "light blue blouse" [--views anchors,exact] [--tag sam3]
    garment_recolour.py key     RUN --data R1_DATA --ref R,G,B [--dist 0.08] [--views ...] [--tag key]
    garment_recolour.py vote    RUN --splat SPLAT.npz --data R1_DATA [--masks sam3] [--res 960] [--min-share 0.5]
    garment_recolour.py cluster RUN --splat SPLAT.npz --transform transform.json --ref R,G,B [--k 8] [--y-range A,B] [--x-range A,B]
    garment_recolour.py check   RUN --splat SPLAT.npz --data R1_DATA --label vote [--masks sam3] [--views heldout]
    garment_recolour.py recolour RUN --body BODY_DIR --label vote --name NAME (--hue DEG | --to-hue DEG) [--chroma X] [--L-shift D]
                                 [--L-scale S] [--keep-trim DEG] [--feather]
    garment_recolour.py preview RUN --data R1_DATA --body ORIGINAL_BODY_DIR --names original,NAME,... [--views 0,15,36] [--res 900]
    garment_recolour.py playable RUN --char CHAR_DIR --names NAME,... [--with-original]
    garment_recolour.py publish RUN --name NAME --title T --notes N --still PNG --id-stem town392-blouse-NAME --subject town392

RUN is the experiment folder (live-evidence/garment-recolour-...). The bake's training views (r1-data: images/NNN.png RGBA cut-outs,
cameras.npz viewmats+Ks in the bake frame, views.json roles) are what the garment is found in:

- masks: SAM3.1 (text prompt) on the lab ComfyUI, one shared graph; RUN/masks/TAG/NNN.png. The lab queue is shared: submit and wait.
- key:   a 2D colour key in OKLab on the same views (distance to --ref under --dist), an alternative to SAM3 (not used on 392).
- vote:  every Gaussian is splatted front to back into each masked view (numba EWA rasteriser, the bake's own cameras); its visible
         weight T*alpha per pixel, summed with and without the mask, gives a per-Gaussian share inside the garment. Label = share >
         --min-share among Gaussians seen; never-seen (interior) ones take the majority of their 8 nearest seen neighbours.
         RUN/labels/vote.npz (label, share, seen).
- cluster: k-means in OKLab on the Gaussians' own colours, the cluster nearest --ref, kept inside a box in the scaffold frame
         (y up, metres; adopt_weights.py's frame). RUN/labels/cluster.npz.
- check: renders each label as a mask into views not used for voting (held-out by default) and scores it against that view's SAM3
         mask: precision, recall, IoU, and what the leaks are (coloured by the bake's colour: skin, hair, hood, sash...).
- recolour: OKLCH edit of the labelled Gaussians only: hue rotated (or set), chroma scaled, lightness kept unless --L-shift/--L-scale
         ask; --feather blends the edit over the label's edge by the share. --keep-trim leaves saturated details of another hue (lacing) alone.
         Writes RUN/bodies/NAME/{splat,binding}.npz (binding copied). Results and limits: docs/splat-garment-recolour.md.
- preview: CPU renders (same rasteriser) of bodies at the bake's own camera views, side by side; RUN/preview/*.png.
- playable/publish: the character's own route (rusty-dagger clip_compare.py prep + export_workbench.py, then `asset import`), with
         the same scaffold, transform, metres and clips as its published full-bake set.
"""
import argparse
import hashlib
import json
import shutil
import subprocess
import sys
import time
import urllib.parse
import urllib.request
import uuid
from pathlib import Path

import numpy as np
from numba import njit, prange
from PIL import Image
from scipy.spatial import cKDTree

LAB = 'http://192.168.1.20:8188'
RD = Path(__file__).resolve().parent
AP = Path(__file__).resolve().parent
T = Path(__file__).resolve().parents[1] / 'gsplat_suite' / 'scaffold'
WB = 'http://192.168.1.10:8960/#?root=active-evidence&id=import%3A'
trip = lambda s: tuple(float(v) for v in s.split(','))


# ---------------------------------------------------------------- colour

def srgb_to_linear(c):
    c = np.clip(c, 0, 1)
    return np.where(c <= 0.04045, c / 12.92, ((c + 0.055) / 1.055) ** 2.4)


def linear_to_srgb(c):
    c = np.clip(c, 0, 1)
    return np.where(c <= 0.0031308, 12.92 * c, 1.055 * np.power(c, 1 / 2.4) - 0.055)


M1 = np.array([[0.4122214708, 0.5363325363, 0.0514459929], [0.2119034982, 0.6806995451, 0.1073969566], [0.0883024619, 0.2817188376, 0.6299787005]])
M2 = np.array([[0.2104542553, 0.7936177850, -0.0040720468], [1.9779984951, -2.4285922050, 0.4505937099], [0.0259040371, 0.7827717662, -0.8086757660]])


def rgb_to_oklab(rgb):
    lms = srgb_to_linear(np.asarray(rgb, float)) @ M1.T
    return np.cbrt(lms) @ M2.T


def oklab_to_rgb(lab):
    lms = (np.asarray(lab, float) @ np.linalg.inv(M2).T) ** 3
    return linear_to_srgb(lms @ np.linalg.inv(M1).T)


def oklch(lab):
    return lab[..., 0], np.hypot(lab[..., 1], lab[..., 2]), np.degrees(np.arctan2(lab[..., 2], lab[..., 1])) % 360


# ---------------------------------------------------------------- data

def load_data(d):
    d = Path(d); cams = np.load(d / 'cameras.npz'); views = json.loads((d / 'views.json').read_text())['views']
    return cams['viewmats'].astype(np.float64), cams['Ks'].astype(np.float64), views


def pick_views(views, spec):
    out = []
    for part in spec.split(','):
        if part in ('anchors', 'anchor'):
            out += [v['index'] for v in views if v['role'] == 'anchor']
        elif part in ('exact', 'heldout', 'ring'):
            out += [v['index'] for v in views if v['role'] == part]
        elif part.startswith('anchors/'):
            step = int(part.split('/')[1]); out += [v['index'] for v in views if v['role'] == 'anchor'][::step]
        else:
            out.append(int(part))
    return sorted(set(out))


def view_image(data, i):
    """The training cut-out over its own background colour (what SAM sees), and its alpha."""
    im = Image.open(Path(data) / 'images' / f'{i:03d}.png').convert('RGBA')
    a = np.asarray(im, float) / 255
    bg = np.array([0.5, 0.5, 0.5])
    rgb = a[..., :3] * a[..., 3:] + bg * (1 - a[..., 3:])
    return rgb, a[..., 3]


def load_splat(path):
    sp = np.load(path)
    return {k: sp[k] for k in sp.files}


# ---------------------------------------------------------------- rasteriser

def project(sp, vm, K, scale):
    """2D means, inverse 2D covariances (conics), radii, depths, for one camera (OpenCV: x right, y down, z forward)."""
    R, t = vm[:3, :3], vm[:3, 3]
    p = sp['means'].astype(np.float64) @ R.T + t; z = p[:, 2]
    fx, fy, cx, cy = K[0, 0] * scale, K[1, 1] * scale, K[0, 2] * scale, K[1, 2] * scale
    q = sp['quats'].astype(np.float64); q = q / np.linalg.norm(q, axis=1, keepdims=True); w, x, y, zq = q.T
    Rq = np.stack([1 - 2 * (y * y + zq * zq), 2 * (x * y - w * zq), 2 * (x * zq + w * y),
                   2 * (x * y + w * zq), 1 - 2 * (x * x + zq * zq), 2 * (y * zq - w * x),
                   2 * (x * zq - w * y), 2 * (y * zq + w * x), 1 - 2 * (x * x + y * y)], 1).reshape(-1, 3, 3)
    S = np.exp(sp['scales'].astype(np.float64))
    M = R[None] @ Rq * S[:, None, :]
    cov = M @ M.transpose(0, 2, 1)
    zs = np.maximum(z, 1e-6)
    J = np.zeros((len(z), 2, 3)); J[:, 0, 0] = fx / zs; J[:, 0, 2] = -fx * p[:, 0] / zs ** 2; J[:, 1, 1] = fy / zs; J[:, 1, 2] = -fy * p[:, 1] / zs ** 2
    c2 = J @ cov @ J.transpose(0, 2, 1); c2[:, 0, 0] += 0.3; c2[:, 1, 1] += 0.3
    det = c2[:, 0, 0] * c2[:, 1, 1] - c2[:, 0, 1] ** 2
    conic = np.stack([c2[:, 1, 1] / det, -c2[:, 0, 1] / det, c2[:, 0, 0] / det], 1)
    mid = 0.5 * (c2[:, 0, 0] + c2[:, 1, 1]); lam = mid + np.sqrt(np.maximum(0.1, mid * mid - det))
    rad = np.minimum(np.ceil(3 * np.sqrt(lam)), 64)
    uv = np.stack([fx * p[:, 0] / zs + cx, fy * p[:, 1] / zs + cy], 1)
    return uv, conic, rad, z


@njit(cache=True)
def _raster(order, uv, conic, rad, op, col, H, W, mask, img, Tbuf, wsum, msum):
    for k in range(order.shape[0]):
        i = order[k]
        u, v, r = uv[i, 0], uv[i, 1], int(rad[i])
        x0, x1 = max(0, int(u) - r), min(W - 1, int(u) + r); y0, y1 = max(0, int(v) - r), min(H - 1, int(v) + r)
        a_, b_, c_ = conic[i, 0], conic[i, 1], conic[i, 2]
        for y in range(y0, y1 + 1):
            dy = y + 0.5 - v
            for x in range(x0, x1 + 1):
                Tp = Tbuf[y, x]
                if Tp < 1e-4:
                    continue
                dx = x + 0.5 - u
                pw = -0.5 * (a_ * dx * dx + c_ * dy * dy) - b_ * dx * dy
                if pw > 0:
                    continue
                al = min(0.99, op[i] * np.exp(pw))
                if al < 1.0 / 255:
                    continue
                w = Tp * al
                for ch in range(col.shape[1]):
                    img[y, x, ch] += w * col[i, ch]
                wsum[i] += w
                msum[i] += w * mask[y, x]
                Tbuf[y, x] = Tp * (1 - al)


def render(sp, vm, K, size, scale, colours=None, mask=None):
    """Front-to-back alpha compositing of every Gaussian (3DGS style). Returns image (H,W,C), alpha, per-Gaussian visible weight and
    mask-weighted weight."""
    uv, conic, rad, z = project(sp, vm, K, scale)
    H = W = size
    ok = (z > 1e-3) & (uv[:, 0] + rad >= 0) & (uv[:, 0] - rad < W) & (uv[:, 1] + rad >= 0) & (uv[:, 1] - rad < H)
    order = np.where(ok)[0]; order = order[np.argsort(z[order], kind='stable')]
    op = 1 / (1 + np.exp(-sp['opacities'].astype(np.float64)))
    col = np.ascontiguousarray(sp['rgb'] if colours is None else colours, dtype=np.float64)
    if col.ndim == 1:
        col = col[:, None]
    img = np.zeros((H, W, col.shape[1])); Tb = np.ones((H, W)); ws = np.zeros(len(z)); ms = np.zeros(len(z))
    m = np.zeros((H, W)) if mask is None else np.ascontiguousarray(mask, dtype=np.float64)
    _raster(order.astype(np.int64), uv, conic, rad, op, col, H, W, m, img, Tb, ws, ms)
    return img, 1 - Tb, ws, ms


# ---------------------------------------------------------------- lab ComfyUI (SAM3)

def _get(path):
    return urllib.request.urlopen(LAB + path, timeout=120).read()


def _post(path, body, ctype='application/json'):
    req = urllib.request.Request(LAB + path, data=body, headers={'Content-Type': ctype})
    return json.loads(urllib.request.urlopen(req, timeout=300).read() or b'{}')


def _upload(png_bytes, stem):
    name = f'{stem}-{hashlib.sha256(png_bytes).hexdigest()[:12]}.png'; b = uuid.uuid4().hex
    body = (f'--{b}\r\nContent-Disposition: form-data; name="image"; filename="{name}"\r\nContent-Type: image/png\r\n\r\n').encode() + png_bytes + f'\r\n--{b}--\r\n'.encode()
    return _post('/upload/image', body, f'multipart/form-data; boundary={b}')['name']


def cmd_masks(a):
    run = Path(a.run); out = run / 'masks' / a.tag; out.mkdir(parents=True, exist_ok=True)
    _, _, views = load_data(a.data); ids = pick_views(views, a.views)
    g = {'1': {'class_type': 'CheckpointLoaderSimple', 'inputs': {'ckpt_name': 'sam3.1_multiplex_fp16.safetensors'}},
         '2': {'class_type': 'CLIPTextEncode', 'inputs': {'clip': ['1', 1], 'text': a.prompt}}}
    for i in ids:
        rgb, _ = view_image(a.data, i); import io; buf = io.BytesIO(); Image.fromarray((rgb * 255 + 0.5).astype(np.uint8)).save(buf, 'PNG')
        n = 10 + 10 * i
        g[str(n)] = {'class_type': 'LoadImage', 'inputs': {'image': _upload(buf.getvalue(), f'garment-{i:03d}')}}
        g[str(n + 1)] = {'class_type': 'SAM3_Detect', 'inputs': {'model': ['1', 0], 'image': [str(n), 0], 'conditioning': ['2', 0], 'threshold': a.threshold,
                                                                 'refine_iterations': 2, 'individual_masks': False}}
        g[str(n + 2)] = {'class_type': 'MaskToImage', 'inputs': {'mask': [str(n + 1), 0]}}
        g[str(n + 3)] = {'class_type': 'SaveImage', 'inputs': {'images': [str(n + 2), 0], 'filename_prefix': f'garment-recolour/{run.name}-{a.tag}-{i:03d}'}}
    (out / 'graph.json').write_text(json.dumps(g, indent=1))
    t0 = time.time(); p = _post('/prompt', json.dumps({'prompt': g, 'client_id': 'garment-recolour'}).encode())
    if p.get('node_errors') or not p.get('prompt_id'):
        raise SystemExit(f'graph rejected: {p}')
    pid = p['prompt_id']; print('queued', pid, len(ids), 'views', flush=True)
    while True:
        h = json.loads(_get('/history/' + pid)).get(pid)
        if h and h.get('status', {}).get('completed') is not None:
            break
        time.sleep(3)
    if h['status'].get('status_str') != 'success':
        raise SystemExit(f"lab run failed: {json.dumps(h['status'])[:800]}")
    for i in ids:
        for o in h['outputs'].get(str(10 + 10 * i + 3), {}).get('images', []):
            (out / f'{i:03d}.png').write_bytes(_get('/view?' + urllib.parse.urlencode(o)))
    (out / 'run.json').write_text(json.dumps({'prompt': a.prompt, 'threshold': a.threshold, 'views': ids, 'prompt_id': pid,
                                              'seconds': round(time.time() - t0, 1), 'checkpoint': 'sam3.1_multiplex_fp16.safetensors'}, indent=1))
    print(f'{len(ids)} masks in {time.time() - t0:.0f} s -> {out}')


def cmd_key(a):
    run = Path(a.run); out = run / 'masks' / a.tag; out.mkdir(parents=True, exist_ok=True)
    _, _, views = load_data(a.data); ids = pick_views(views, a.views); ref = rgb_to_oklab(np.array(a.ref))
    for i in ids:
        rgb, al = view_image(a.data, i)
        lab = rgb_to_oklab(rgb); d = np.linalg.norm((lab - ref) * np.array([a.l_weight, 1, 1]), axis=-1)
        m = (d < a.dist) & (al > 0.5)
        Image.fromarray((m * 255).astype(np.uint8)).save(out / f'{i:03d}.png')
    (out / 'run.json').write_text(json.dumps({'ref': a.ref, 'dist': a.dist, 'l_weight': a.l_weight, 'views': ids}, indent=1))
    print(f'{len(ids)} key masks -> {out}')


def load_mask(run, tag, i, size):
    m = Image.open(Path(run) / 'masks' / tag / f'{i:03d}.png').convert('L').resize((size, size), Image.BILINEAR)
    return np.asarray(m, float) / 255


# ---------------------------------------------------------------- labels

def cmd_vote(a):
    run = Path(a.run); sp = load_splat(a.splat); vms, Ks, views = load_data(a.data)
    ids = sorted(int(p.stem) for p in (run / 'masks' / a.masks).glob('[0-9]*.png'))
    if a.views:
        ids = [i for i in ids if i in set(pick_views(views, a.views))]
    n = len(sp['means']); W = np.zeros(n); M = np.zeros(n); t0 = time.time()
    full = Image.open(Path(a.data) / 'images' / f'{ids[0]:03d}.png').size[0]; sc = a.res / full
    for i in ids:
        _, _, ws, ms = render(sp, vms[i], Ks[i], a.res, sc, colours=np.zeros((n, 1)), mask=load_mask(run, a.masks, i, a.res))
        W += ws; M += ms
    share = np.where(W > 0, M / np.maximum(W, 1e-12), 0); seen = W > a.min_weight
    label = seen & (share > a.min_share)
    if (~seen).any():   # interior Gaussians: the majority of their nearest seen neighbours
        tr = cKDTree(sp['means'][seen]); _, nb = tr.query(sp['means'][~seen], k=8)
        share_un = share[seen][nb].mean(1); share = share.copy(); share[~seen] = share_un; label[~seen] = share_un > a.min_share
    (run / 'labels').mkdir(parents=True, exist_ok=True)
    np.savez(run / 'labels' / f'{a.out}.npz', label=label, share=share.astype(np.float32), seen=seen, weight=W.astype(np.float32))
    rep = {'method': f'SAM3 masks "{a.masks}" on {len(ids)} views, visible-weight vote, share > {a.min_share}', 'views': ids, 'res': a.res,
           'gaussians': n, 'labelled': int(label.sum()), 'seen': int(seen.sum()), 'unseen_labelled_by_neighbours': int((label & ~seen).sum()),
           'ambiguous_0.3_0.7': int(((share > 0.3) & (share < 0.7) & seen).sum()), 'seconds': round(time.time() - t0, 1)}
    (run / 'labels' / f'{a.out}.json').write_text(json.dumps(rep, indent=1)); print(json.dumps(rep))


def kmeans(X, k, iters=30, seed=0):
    rng = np.random.default_rng(seed); C = X[rng.choice(len(X), k, replace=False)]
    for _ in range(iters):
        d = ((X[:, None, :] - C[None]) ** 2).sum(-1); lab = d.argmin(1)
        C = np.array([X[lab == j].mean(0) if (lab == j).any() else C[j] for j in range(k)])
    return lab, C


def cmd_cluster(a):
    run = Path(a.run); sp = load_splat(a.splat); tr = json.loads(Path(a.transform).read_text())
    s, R, t = tr['scale'], np.array(tr['rotation']), np.array(tr['translation'])
    P = (sp['means'].astype(np.float64) - t) @ R / s
    lab = rgb_to_oklab(sp['rgb']); op = 1 / (1 + np.exp(-sp['opacities']))
    fit = op > 0.3
    sub = np.where(fit)[0][::max(1, fit.sum() // 60000)]
    _, C = kmeans(lab[sub], a.k)
    d = ((lab[:, None, :] - C[None]) ** 2).sum(-1); cl = d.argmin(1)
    ref = rgb_to_oklab(np.array(a.ref)); pick = int(np.argmin(((C - ref) ** 2).sum(1)))
    box = np.ones(len(P), bool)
    for i, rg in enumerate((a.x_range, a.y_range, a.z_range)):
        box &= (P[:, i] > rg[0]) & (P[:, i] < rg[1])
    label = (cl == pick) & box
    (run / 'labels').mkdir(parents=True, exist_ok=True)
    np.savez(run / 'labels' / f'{a.out}.npz', label=label, share=label.astype(np.float32), cluster=cl, centres=C)
    rep = {'method': f'k-means k={a.k} in OKLab, cluster nearest {a.ref}, scaffold box x{a.x_range} y{a.y_range} z{a.z_range}',
           'centres_rgb': np.round(oklab_to_rgb(C), 3).tolist(), 'picked': pick, 'labelled': int(label.sum()), 'cluster_size': int((cl == pick).sum()),
           'scaffold_y_extent': [round(float(P[:, 1].min()), 3), round(float(P[:, 1].max()), 3)]}
    (run / 'labels' / f'{a.out}.json').write_text(json.dumps(rep, indent=1)); print(json.dumps(rep))


def cmd_check(a):
    """Score labels against masks on views they were not voted on. Leaks reported by the colour of what leaked."""
    run = Path(a.run); sp = load_splat(a.splat); vms, Ks, views = load_data(a.data)
    ids = pick_views(views, a.views); full = Image.open(Path(a.data) / 'images' / f'{ids[0]:03d}.png').size[0]; sc = a.res / full
    out = run / 'check'; out.mkdir(parents=True, exist_ok=True); rep = {}
    labels = {name: np.load(run / 'labels' / f'{name}.npz')['label'] for name in a.label.split(',')}
    sheet = []
    for name, lb in labels.items():
        tp = fp = fn = 0; rows = []
        for i in ids:
            gt = load_mask(run, a.masks, i, a.res) > 0.5
            img, al, _, _ = render(sp, vms[i], Ks[i], a.res, sc)
            cov, _, _, _ = render(sp, vms[i], Ks[i], a.res, sc, colours=lb.astype(float))
            pr = (cov[..., 0] / np.maximum(al, 1e-6) > 0.5) & (al > 0.5)
            tp += (pr & gt).sum(); fp += (pr & ~gt).sum(); fn += (~pr & gt & (al > 0.5)).sum()
            vis = img.copy(); vis[pr & gt] = vis[pr & gt] * 0.4 + np.array([0, 0.6, 0]); vis[pr & ~gt] = [1, 0, 1]; vis[~pr & gt] = [1, 1, 0]
            rows.append(np.concatenate([img, vis], 1))
        per = 3; rows += [np.zeros_like(rows[0])] * (-len(rows) % per)   # three view pairs to a row
        sheet.append(np.concatenate([np.concatenate(rows[j:j + per], 1) for j in range(0, len(rows), per)], 0))
        rep[name] = {'views': ids, 'precision': round(tp / max(tp + fp, 1), 4), 'recall': round(tp / max(tp + fn, 1), 4), 'iou': round(tp / max(tp + fp + fn, 1), 4),
                     'labelled': int(lb.sum())}
        print(name, json.dumps(rep[name]))
    for name, s in zip(labels, sheet):
        Image.fromarray((np.clip(s, 0, 1) * 255).astype(np.uint8)).save(out / f'{name}-{a.masks}-{a.views.replace(",", "+").replace("/", "")}.jpg', quality=90)
    (out / f'check-{a.label.replace(",", "+")}-{a.masks}-{a.views.replace(",", "+").replace("/", "")}.json').write_text(json.dumps(rep, indent=1))


def leak_table(sp, label, P=None):
    """What the label holds, by colour family (OKLCH): a rough breakdown so leaks onto skin, hair and other garments show as counts."""
    L, C, h = oklch(rgb_to_oklab(sp['rgb'][label]))
    return {'n': int(label.sum()), 'L_mean': round(float(L.mean()), 3), 'C_mean': round(float(C.mean()), 3),
            'blue_h180_280': int(((h > 180) & (h < 280) & (C > 0.03)).sum()), 'warm_h20_100_skin_hair_sash': int(((h > 20) & (h < 100) & (C > 0.04)).sum()),
            'red_h0_40': int((((h < 40) | (h > 340)) & (C > 0.08)).sum()), 'grey_C_lt_0.03': int((C < 0.03).sum()), 'dark_L_lt_0.35': int((L < 0.35).sum())}


# ---------------------------------------------------------------- recolour

def cmd_recolour(a):
    run = Path(a.run); body = Path(a.body); sp = load_splat(body / 'splat.npz')
    lb = np.load(run / 'labels' / f'{a.label}.npz'); label, share = lb['label'], lb['share'].astype(float)
    lab = rgb_to_oklab(sp['rgb']); L, C, h = oklch(lab)
    sel = label.copy()
    if a.feather:   # blend weight: 1 well inside, falling to 0 across the share band near the threshold
        wgt = np.clip((share - a.feather_lo) / max(a.feather_hi - a.feather_lo, 1e-6), 0, 1); sel = wgt > 0
    else:
        wgt = label.astype(float)
    trims = 0
    if a.keep_trim:   # leave saturated details of another hue inside the garment (392's red lacing) as they are
        hm = float(np.degrees(np.arctan2(np.median(lab[label, 2]), np.median(lab[label, 1]))) % 360)
        off = (np.abs((h - hm + 180) % 360 - 180) > a.keep_trim) & (C > 0.06) & sel
        wgt = np.where(off, 0, wgt); sel &= ~off; trims = int(off.sum())
    L2, C2, h2 = L.copy(), C.copy(), h.copy()
    if a.to_hue is not None:
        h2[sel] = a.to_hue
    elif a.hue:
        h2[sel] = (h[sel] + a.hue) % 360
    if a.chroma_to is not None:   # set chroma by the garment's mean, keeping each Gaussian's variation
        mc = float(np.average(C[label], weights=None)); C2[sel] = C[sel] * (a.chroma_to / max(mc, 1e-4))
    else:
        C2[sel] = C[sel] * a.chroma
    if a.L_scale != 1 or a.L_shift:   # light/dark change: about the garment's mean lightness, so shading contrast is kept (scaled)
        mL = float(L[label].mean()); L2[sel] = mL + a.L_shift + (L[sel] - mL) * a.L_scale * (1 if not a.L_contrast else a.L_contrast)
    lab2 = np.stack([L2, C2 * np.cos(np.radians(h2)), C2 * np.sin(np.radians(h2))], -1)
    rgb2 = oklab_to_rgb(lab2)
    lin = ((lab2 @ np.linalg.inv(M2).T) ** 3) @ np.linalg.inv(M1).T   # before the clip: how many edited Gaussians leave the sRGB gamut
    clipped = int(((lin < -0.01) | (lin > 1.01)).any(1)[sel].sum())
    new = sp['rgb'].astype(float) * (1 - wgt[:, None]) + rgb2 * wgt[:, None]
    out = run / 'bodies' / a.name; out.mkdir(parents=True, exist_ok=True)
    np.savez(out / 'splat.npz', **{**sp, 'rgb': np.clip(new, 0, 1).astype(np.float32)})
    shutil.copyfile(body / 'binding.npz', out / 'binding.npz')
    rep = {'from': str(body), 'label': a.label, 'edit': {k: getattr(a, k) for k in ('hue', 'to_hue', 'chroma', 'chroma_to', 'L_shift', 'L_scale', 'L_contrast', 'feather', 'keep_trim')},
           'gaussians_changed': int(sel.sum()), 'trim_kept': trims, 'out_of_gamut_clipped': clipped,
           'garment_before': {'L': round(float(L[label].mean()), 3), 'C': round(float(C[label].mean()), 3), 'h': round(float(np.degrees(np.arctan2(lab[label, 2].mean(), lab[label, 1].mean())) % 360), 1)},
           'garment_after': {'L': round(float(L2[label].mean()), 3), 'C': round(float(C2[label].mean()), 3), 'h': round(float(np.degrees(np.arctan2(lab2[label, 2].mean(), lab2[label, 1].mean())) % 360), 1)}}
    (out / 'recolour.json').write_text(json.dumps(rep, indent=1)); print(a.name, json.dumps(rep))


def cmd_preview(a):
    run = Path(a.run); vms, Ks, views = load_data(a.data); ids = pick_views(views, a.views)
    full = Image.open(Path(a.data) / 'images' / f'{ids[0]:03d}.png').size[0]; sc = a.res / full
    from PIL import ImageDraw, ImageFont
    font = ImageFont.truetype('/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf', max(16, a.res // 30))
    cols = []
    for name in a.names.split(','):
        sp = load_splat(Path(a.body) / 'splat.npz' if name == 'original' else run / 'bodies' / name / 'splat.npz')
        tiles = []
        for i in ids:
            img, al, _, _ = render(sp, vms[i], Ks[i], a.res, sc)
            img = img + (1 - al[..., None]) * np.array([0.21, 0.23, 0.26])
            c0, c1 = int(a.res * a.crop[0]), int(a.res * a.crop[1])
            tiles.append(img[:, c0:c1])
        col = np.concatenate(tiles, 0); im = Image.fromarray((np.clip(col, 0, 1) * 255).astype(np.uint8))
        ImageDraw.Draw(im).text((8, 6), name, fill=(255, 255, 255), font=font); cols.append(np.asarray(im))
    out = run / 'preview'; out.mkdir(parents=True, exist_ok=True)
    path = out / f'{a.out}.png'; Image.fromarray(np.concatenate(cols, 1)).save(path); print(path)


# ---------------------------------------------------------------- playable and publish (the character's own route)

def char_route(char):
    char = Path(char); log = (char / '08-final/wip/bound-playable.log').read_text().splitlines()
    prep = [l for l in log if l.startswith('== ') and 'clip_compare.py prep' in l][-1].split()
    args = prep[prep.index('prep') + 2:]
    metres = float(args[args.index('--metres') + 1])
    clips = [args[i + 1] for i, x in enumerate(args) if x == '--clip']
    bound = args[args.index('--bound') + 1].split('=', 1)[1].split(':')
    old = str(AP / 'outputs/dagger-characters'); new = str(char.parent)   # the character tree moved to rusty-dagger (2026-11-23)
    fix = lambda s: s.replace(old, new)
    return metres, [fix(c) for c in clips], fix(bound[2]), fix(bound[3])


def cmd_playable(a):
    """One Workbench set per variant: the variant (full bake) first, then the original full bake and, when RUN/bodies/NAME-16k exists,
    the same edit on the 16k runtime body, so the set's Preview member flips between them."""
    run = Path(a.run); metres, clips, scaffold, transform = char_route(a.char)
    names = a.names.split(','); prep = run / 'playable-prep'; shutil.rmtree(prep, ignore_errors=True)
    small = {n: f'{n}-16k' for n in names if (run / 'bodies' / f'{n}-16k' / 'splat.npz').exists()}
    tags = list(dict.fromkeys(names + (['original'] if a.with_original else []) + list(small.values())))
    bodies = [(n, run / 'bodies' / n if n != 'original' else Path(a.char) / '08-final/bound') for n in tags]
    cmd = ['python3', str(T / 'clip_compare.py'), 'prep', str(prep), '--metres', str(metres), '--views', 'quarter']
    for n, d in bodies:
        cmd += ['--bound', f'{n}={d / "splat.npz"}:{d / "binding.npz"}:{scaffold}:{transform}']
    for c in clips:
        cmd += ['--clip', c]
    subprocess.run(cmd, check=True, cwd=RD, stdout=subprocess.DEVNULL)
    for n in names:
        out = run / 'playable' / n; shutil.rmtree(out, ignore_errors=True)
        ex = ['python3', str(T / 'export_workbench.py'), scaffold, transform, str(prep), str(out), '--body', f'{n}-400k={n}']
        if a.with_original and n != 'original':
            ex += ['--body', 'original-400k=original']
        if n in small:
            ex += ['--body', f'{small[n]}={small[n]}']
        subprocess.run(ex, check=True, cwd=RD)
        print(out, json.loads((out / 'character.json').read_text())['variants'])


def member(mid, p, roles, root, media=None):
    mt = media or {'.vsplat': 'application/octet-stream', '.glb': 'model/gltf-binary', '.png': 'image/png', '.jpg': 'image/jpeg', '.json': 'application/json'}[p.suffix]
    return {'id': mid, 'roles': roles, 'publishedPath': p.name if mid != 'still' else 'still' + p.suffix,
            'source': {'path': str(p.relative_to(root)), 'mediaType': mt, 'byteSize': p.stat().st_size, 'sha256': hashlib.sha256(p.read_bytes()).hexdigest()}}


def cmd_publish(a):
    run = Path(a.run).resolve(); out = run / 'playable' / a.name; man = json.loads((out / 'character.json').read_text())
    root = AP; pubs = AP / 'live-evidence/publications'; day = time.strftime('%Y%m%d'); n = 1
    while (pubs / 'imports' / f'{a.id_stem}-{day}-r{n:02d}').exists():
        n += 1
    rid = f'{a.id_stem}-{day}-r{n:02d}'; still = Path(a.still).resolve()
    ms = [member('character', out / 'character.json', ['primary'], root, 'application/vnd.viggle.splat-character+json'),
          member('scaffold', out / man['rig'], ['rig', 'animation'], root), member('still', still, ['image', 'representative'], root)]
    ms += [member(Path(b).stem, out / b, ['model'], root) for b in [man['body']] + list(man.get('variants', {}).values())]
    req = {'schemaVersion': 1, 'id': rid, 'kind': 'splat-character', 'title': a.title, 'primary': 'character', 'representative': 'still', 'members': ms,
           'comparison': {'runFamily': a.family, 'subjectId': a.subject, 'variantId': rid},
           'provenance': {'producer': 'garment-recolour', 'settings': {'tool': 'asset-pipeline tools/splat-rig/garment_recolour.py',
                                                                      'recolour': json.loads((run / 'bodies' / a.name / 'recolour.json').read_text())['edit'] if a.name != 'original' else {}}},
           'properties': {'notes': a.notes, 'evidenceRoot': str(run) + '/'}}
    w = run / 'publish' / a.name; w.mkdir(parents=True, exist_ok=True); (w / 'import-request.json').write_text(json.dumps(req, indent=1))
    rev = subprocess.run(['git', '-C', str(AP), 'rev-parse', 'HEAD'], capture_output=True, text=True).stdout.strip()
    x = subprocess.run([str(AP / 'legacy/tools/asset-cli/target/debug/asset'), 'import', '--source-root', str(root), '--workspace', str(w / f'ws-{rid}'),
                        '--request', str(w / 'import-request.json'), '--run-id', rid, '--importer-revision', rev, '--gallery-root', str(pubs)], capture_output=True, text=True)
    if x.returncode:
        raise SystemExit(f'publish {rid} failed: {x.stdout[-800:]} {x.stderr[-800:]}')
    (w / f'receipt-{rid}.json').write_text(x.stdout); print(rid, WB + rid)


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest='cmd', required=True)
    p = sub.add_parser('masks'); p.add_argument('run'); p.add_argument('--data', required=True); p.add_argument('--prompt', required=True)
    p.add_argument('--views', default='anchors,exact,heldout'); p.add_argument('--tag', default='sam3'); p.add_argument('--threshold', type=float, default=0.5)
    p = sub.add_parser('key'); p.add_argument('run'); p.add_argument('--data', required=True); p.add_argument('--ref', type=trip, required=True)
    p.add_argument('--dist', type=float, default=0.08); p.add_argument('--l-weight', type=float, default=1.0)
    p.add_argument('--views', default='anchors,exact,heldout'); p.add_argument('--tag', default='key')
    p = sub.add_parser('vote'); p.add_argument('run'); p.add_argument('--splat', required=True); p.add_argument('--data', required=True)
    p.add_argument('--masks', default='sam3'); p.add_argument('--views', default='anchors,exact'); p.add_argument('--res', type=int, default=960)
    p.add_argument('--min-share', type=float, default=0.5); p.add_argument('--min-weight', type=float, default=0.02); p.add_argument('--out', default='vote')
    p = sub.add_parser('cluster'); p.add_argument('run'); p.add_argument('--splat', required=True); p.add_argument('--transform', required=True)
    p.add_argument('--ref', type=trip, required=True); p.add_argument('--k', type=int, default=8)
    p.add_argument('--x-range', type=trip, default=(-9, 9)); p.add_argument('--y-range', type=trip, default=(-9, 9)); p.add_argument('--z-range', type=trip, default=(-9, 9))
    p.add_argument('--out', default='cluster')
    p = sub.add_parser('check'); p.add_argument('run'); p.add_argument('--splat', required=True); p.add_argument('--data', required=True)
    p.add_argument('--label', default='vote'); p.add_argument('--masks', default='sam3'); p.add_argument('--views', default='heldout'); p.add_argument('--res', type=int, default=640)
    p = sub.add_parser('recolour'); p.add_argument('run'); p.add_argument('--body', required=True); p.add_argument('--label', default='vote'); p.add_argument('--name', required=True)
    p.add_argument('--hue', type=float, default=0); p.add_argument('--to-hue', type=float); p.add_argument('--chroma', type=float, default=1.0); p.add_argument('--chroma-to', type=float)
    p.add_argument('--L-shift', type=float, default=0); p.add_argument('--L-scale', type=float, default=1.0); p.add_argument('--L-contrast', type=float)
    p.add_argument('--keep-trim', type=float, help='DEG: leave label Gaussians more than DEG of hue from the garment (chroma > 0.06)'); p.add_argument('--feather', action='store_true'); p.add_argument('--feather-lo', type=float, default=0.35); p.add_argument('--feather-hi', type=float, default=0.65)
    p = sub.add_parser('preview'); p.add_argument('run'); p.add_argument('--data', required=True); p.add_argument('--body', required=True)
    p.add_argument('--names', required=True); p.add_argument('--views', default='0,15,36'); p.add_argument('--res', type=int, default=900)
    p.add_argument('--crop', type=trip, default=(0.25, 0.75)); p.add_argument('--out', default='variants')
    p = sub.add_parser('playable'); p.add_argument('run'); p.add_argument('--char', required=True); p.add_argument('--names', required=True)
    p.add_argument('--with-original', action='store_true')
    p = sub.add_parser('publish'); p.add_argument('run'); p.add_argument('--name', required=True); p.add_argument('--title', required=True)
    p.add_argument('--notes', required=True); p.add_argument('--still', required=True); p.add_argument('--id-stem', required=True)
    p.add_argument('--family', default='garment-recolour'); p.add_argument('--subject', required=True)
    a = ap.parse_args()
    {'masks': cmd_masks, 'key': cmd_key, 'vote': cmd_vote, 'cluster': cmd_cluster, 'check': cmd_check, 'recolour': cmd_recolour,
     'preview': cmd_preview, 'playable': cmd_playable, 'publish': cmd_publish}[a.cmd](a)


if __name__ == '__main__':
    main()
