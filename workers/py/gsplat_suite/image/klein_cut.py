#!/usr/bin/env python3
"""Cut a painted figure off its background with AlphaAnything (Klein 9B, 4 steps) on a Halo's ComfyUI.

  python3 klein_cut.py PAINTING OUT.png --description 'The complete gargoyle, including both wings, ...'
        [--comfy http://192.168.1.24:8188] [--seed 42] [--tolerance 9] [--open-holes N]

Writes the same thing as `flood_cut.py cut`: an RGBA cut-out cropped to the figure, binary alpha, the painting's own RGB.
AlphaAnything generates an RGBA layer from the image and the description; only its alpha is used, put on the painting's
pixels (resized to the painting's canvas), cut at 128, specks under --speck px dropped. The generated picture can move or
redraw the figure, so the script checks the two agree: the mean RGB difference inside the alpha (DIFF, 0-255), and the IoU
with flood_cut's mask of the same painting (--tolerance, --open-holes, as npc.json gives them). It fails when DIFF is over
--max-diff. A low IoU is not a failure by itself (the flood cut is the one that fails on grey skin) but says to look.

Why (creature batch 8, 2026-11-30): the gargoyle's grey skin highlights matched the painting's grey ground, so the flood cut's
--open-holes cut them as holes and H3 painted them as glowing runes. Klein cut both views cleanly with no tuning, about 45 s a
painting on den-m5 (asset-pipeline docs/alphaanything.md). The graph is asset-pipeline's tools/alphaanything/cutout.py
(Klein only); the node and adapter are in the Strix Halo `main` ComfyUI spec. Writes OUT.png.json (prompt, seed, checks).
"""
import argparse
import json
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from pathlib import Path

import numpy as np
from PIL import Image, ImageOps
from scipy import ndimage

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'mesh-splat'))
from flood_cut import figure_mask  # noqa: E402

PREFIX = 'Extract the object described by the text, preserving fine details and transparency: '


def node(kind, **inputs):
    return {'class_type': kind, 'inputs': inputs}


def graph(image_name, prompt, seed, megapixels=1.0, steps=4):
    return {
        'image': node('LoadImage', image=image_name),
        'scale': node('ImageScaleToTotalPixels', image=['image', 0], upscale_method='lanczos', megapixels=megapixels, resolution_steps=16),
        'size': node('GetImageSize', image=['scale', 0]),
        'unet': node('UNETLoader', unet_name='flux-2-klein-9b.safetensors', weight_dtype='default'),
        'clip': node('CLIPLoader', clip_name='qwen_3_8b_fp8mixed.safetensors', type='flux2', device='default'),
        'vae': node('VAELoader', vae_name='flux2-vae.safetensors'),
        'alpha': node('AlphaAnythingLoRALoader', model=['unet', 0], adapter='flux2_klein_base_9b_i2rgba', strength=1.0),
        'text': node('CLIPTextEncode', clip=['clip', 0], text=prompt),
        'reference': node('VAEEncode', pixels=['scale', 0], vae=['vae', 0]),
        'positive': node('ReferenceLatent', conditioning=['text', 0], latent=['reference', 0]),
        'negative': node('ConditioningZeroOut', conditioning=['positive', 0]),
        'latent': node('EmptyFlux2LatentImage', width=['size', 0], height=['size', 1], batch_size=1),
        'sigmas': node('Flux2Scheduler', steps=steps, width=['size', 0], height=['size', 1]),
        'guider': node('CFGGuider', model=['alpha', 0], positive=['positive', 0], negative=['negative', 0], cfg=1.0),
        'noise': node('RandomNoise', noise_seed=seed),
        'sampler': node('KSamplerSelect', sampler_name='euler'),
        'sample': node('SamplerCustomAdvanced', noise=['noise', 0], guider=['guider', 0], sampler=['sampler', 0],
                       sigmas=['sigmas', 0], latent_image=['latent', 0]),
        'decode': node('AlphaAnythingVaeDecode', samples=['sample', 0], vae=['vae', 0], alpha=['alpha', 1]),
        'save': node('SaveImage', images=['decode', 0], filename_prefix='alphaanything/klein-cut'),
    }


def request(url, data=None, ctype=None):
    req = urllib.request.Request(url, data=data, headers={'Content-Type': ctype} if ctype else {})
    try:
        with urllib.request.urlopen(req, timeout=120) as r:
            return r.read()
    except urllib.error.HTTPError as e:
        raise RuntimeError(f'{url}: HTTP {e.code}: {e.read().decode(errors="replace")}') from e


def run(url, painting, prompt, seed):
    """Queue the graph, wait for it, return the generated RGBA as a PIL image and the prompt id."""
    b = uuid.uuid4().hex
    body = (f'--{b}\r\nContent-Disposition: form-data; name="image"; filename="klein-cut-{uuid.uuid4().hex}.png"\r\n'
            'Content-Type: application/octet-stream\r\n\r\n').encode() + painting.read_bytes() + f'\r\n--{b}--\r\n'.encode()
    name = json.loads(request(url + '/upload/image', body, f'multipart/form-data; boundary={b}'))['name']
    r = json.loads(request(url + '/prompt', json.dumps({'prompt': graph(name, prompt, seed), 'client_id': 'klein-cut-' + b}).encode(),
                           'application/json'))
    if r.get('node_errors') or not r.get('prompt_id'):
        raise SystemExit(f'ComfyUI rejected the graph (is the AlphaAnything node installed on {url}?): {r}')
    pid, missing = r['prompt_id'], 0
    while True:
        h = json.loads(request(f'{url}/history/{pid}'))
        if pid in h:
            if h[pid]['status']['status_str'] == 'error':
                raise SystemExit(f'ComfyUI job {pid} failed: {json.dumps(h[pid]["status"])[-800:]}')
            if h[pid]['status'].get('completed'):
                break
        else:
            q = json.loads(request(url + '/queue'))
            missing = 0 if any(j[1] == pid for j in q['queue_running'] + q['queue_pending']) else missing + 1
            if missing >= 3:   # a ComfyUI restart drops the job; don't wait for ever
                raise SystemExit(f'ComfyUI no longer knows job {pid}; it may have restarted')
        time.sleep(2)
    o = h[pid]['outputs']['save']['images'][0]
    data = request(url + '/view?' + urllib.parse.urlencode({k: o[k] for k in ('filename', 'subfolder', 'type')}))
    import io
    return Image.open(io.BytesIO(data)).convert('RGBA'), pid


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('painting', type=Path); ap.add_argument('out', type=Path)
    ap.add_argument('--description', required=True, help='the whole figure, naming its thin or detached parts (wings, tail, weapon)')
    ap.add_argument('--comfy', default='http://192.168.1.24:8188', help='a ComfyUI with the AlphaAnything node (default den-m5)')
    ap.add_argument('--seed', type=int, default=42)
    ap.add_argument('--speck', type=int, default=400, help='drop separate alpha regions smaller than this (px, painting canvas)')
    ap.add_argument('--max-diff', type=float, default=40, help='fail when the generated RGB differs from the painting by more than this inside the alpha')
    ap.add_argument('--tolerance', type=int, default=9, help="flood_cut's tolerance, for the IoU check")
    ap.add_argument('--open-holes', type=int, default=0, help="flood_cut's --open-holes, for the IoU check")
    a = ap.parse_args()
    t0 = time.monotonic(); prompt = PREFIX + a.description.strip()
    src = ImageOps.exif_transpose(Image.open(a.painting)).convert('RGBA')
    gen, pid = run(a.comfy.rstrip('/'), a.painting, prompt, a.seed)
    gen = gen.resize(src.size, Image.Resampling.LANCZOS) if gen.size != src.size else gen
    alpha = np.asarray(gen.getchannel('A')) >= 128
    lab, k = ndimage.label(alpha)
    if k:
        sizes = ndimage.sum(alpha, lab, range(1, k + 1)); alpha = np.isin(lab, 1 + np.flatnonzero(sizes >= a.speck))
    if not alpha.any():
        raise SystemExit(f'{a.painting}: Klein returned an empty alpha')
    s, g = np.asarray(src)[..., :3].astype(float), np.asarray(gen)[..., :3].astype(float)
    diff = float(np.abs(s - g)[alpha].mean())
    out = np.asarray(src).copy(); out[..., 3] = np.where(alpha, out[..., 3], 0)
    im = Image.fromarray(out); box = im.getchannel('A').getbbox(); a.out.parent.mkdir(parents=True, exist_ok=True)
    im.crop(box).save(a.out)
    rep = {'painting': str(a.painting), 'out': str(a.out), 'prompt': prompt, 'seed': a.seed, 'comfy': a.comfy, 'prompt_id': pid,
           'box': box, 'figure_px': int(alpha.sum()), 'rgb_diff_inside': round(diff, 1), 'seconds': round(time.monotonic() - t0, 1)}
    flood = figure_mask(np.asarray(src.convert('RGB')), a.tolerance, open_holes=a.open_holes)
    rep['iou_with_flood'] = round(float((flood & alpha).sum() / max((flood | alpha).sum(), 1)), 3)
    Path(str(a.out) + '.json').write_text(json.dumps(rep, indent=1) + '\n')
    print(f"klein_cut: {a.out.name} {rep['figure_px']} px, RGB diff {diff:.1f}"
          + f", IoU with the flood cut {rep['iou_with_flood']}, {rep['seconds']} s")
    if diff > a.max_diff:
        raise SystemExit(f'{a.painting}: Klein moved or redrew the figure (mean RGB diff {diff:.1f} > {a.max_diff}); use the flood cut (npc.json "cutter": "flood")')


if __name__ == '__main__':
    main()
