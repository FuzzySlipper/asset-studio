#!/usr/bin/env python3
"""Build the deterministic rigged synthetic ground-truth benchmark asset (`synthetic-gt`).

Supports two mesh sources:
  1. **Parahuman / external textured rigged GLB (`--glb PATH`, recommended):**
     Consumes any multi-material rigged GLB with embedded PBR baseColor textures
     (e.g. exported from `rusty-parahuman` or `studio parahuman export-glb`) so
     `synthetic-gt` has real humanoid face/hand anatomy, real draped cloth, and
     Mixamo-22 skinning.
  2. **Procedural Blender fallback (default when `--glb` is omitted):**
     Builds a procedural 22-bone rigged fantasy sentinel in Blender 5.x.

Produces exact flat PBR albedo, `float32` world-space depth, exact outward normals,
40 `painted_views`-matched train cameras + 4 held-out `check` cameras, canonical
portraits, and a controlled `jittered` training twin simulating generative multi-view drift.

Usage:
    .runtime/tools/splat-mesh/bin/python workers/py/gsplat_suite/bench/build_synthetic_gt.py \\
        workspace/splat-bench/synthetic-gt --glb /path/to/parahuman.glb [--size 1024] [--warp-px 3.5]
"""
import argparse
import io
import json
import math
import os
import shutil
import struct
import subprocess
import sys
from pathlib import Path

import numpy as np

SUITE = Path(__file__).resolve().parents[1]
REPO = SUITE.parents[2]
DEFAULT_OPEN3D_PY = REPO / '.runtime/tools/splat-mesh/bin/python'

# 22 Mixamo-compatible humanoid joints in Blender coordinates (+Z up, facing -Y, left = +X).
# Exported with glTF Y-up: (x, y, z)_blender -> (x, z, -y)_gltf (+Y up, facing +Z, left = +X).
BONES = [
    ('Hips', None, (0.0, 0.0, 0.92), (0.0, 0.0, 1.02)),
    ('Spine', 'Hips', (0.0, 0.0, 1.02), (0.0, 0.0, 1.15)),
    ('Spine1', 'Spine', (0.0, 0.0, 1.15), (0.0, 0.0, 1.28)),
    ('Spine2', 'Spine1', (0.0, 0.0, 1.28), (0.0, 0.0, 1.43)),
    ('Neck', 'Spine2', (0.0, 0.0, 1.43), (0.0, 0.0, 1.52)),
    ('Head', 'Neck', (0.0, 0.0, 1.52), (0.0, 0.0, 1.72)),
    ('LeftShoulder', 'Spine2', (0.05, 0.0, 1.40), (0.16, 0.0, 1.41)),
    ('LeftArm', 'LeftShoulder', (0.18, 0.0, 1.40), (0.34, 0.01, 1.18)),
    ('LeftForeArm', 'LeftArm', (0.34, 0.01, 1.18), (0.46, -0.02, 0.96)),
    ('LeftHand', 'LeftForeArm', (0.46, -0.02, 0.96), (0.53, -0.03, 0.85)),
    ('RightShoulder', 'Spine2', (-0.05, 0.0, 1.40), (-0.16, 0.0, 1.41)),
    ('RightArm', 'RightShoulder', (-0.18, 0.0, 1.40), (-0.34, 0.01, 1.18)),
    ('RightForeArm', 'RightArm', (-0.34, 0.01, 1.18), (-0.46, -0.02, 0.96)),
    ('RightHand', 'RightForeArm', (-0.46, -0.02, 0.96), (-0.53, -0.03, 0.85)),
    ('LeftUpLeg', 'Hips', (0.10, 0.0, 0.90), (0.11, 0.0, 0.49)),
    ('LeftLeg', 'LeftUpLeg', (0.11, 0.0, 0.49), (0.11, 0.02, 0.09)),
    ('LeftFoot', 'LeftLeg', (0.11, 0.02, 0.09), (0.11, -0.09, 0.02)),
    ('LeftToeBase', 'LeftFoot', (0.11, -0.09, 0.02), (0.11, -0.17, 0.01)),
    ('RightUpLeg', 'Hips', (-0.10, 0.0, 0.90), (-0.11, 0.0, 0.49)),
    ('RightLeg', 'RightUpLeg', (-0.11, 0.0, 0.49), (-0.11, 0.02, 0.09)),
    ('RightFoot', 'RightLeg', (-0.11, 0.02, 0.09), (-0.11, -0.09, 0.02)),
    ('RightToeBase', 'RightFoot', (-0.11, -0.09, 0.02), (-0.11, -0.17, 0.01)),
]

# UV atlas quadrant boxes (u0, v0, u1, v1) in standard glTF UV [0, 1]^2 (v=0 top in PIL, v=1 bottom -> flipped on sample).
UV_BOXES = {
    'head': (0.02, 0.52, 0.48, 0.98),       # top-left quadrant: crisp high-res painted face + hair
    'surcoat': (0.52, 0.52, 0.98, 0.98),    # top-right: heraldic navy/gold surcoat + tunic skirt
    'cloak': (0.02, 0.02, 0.48, 0.48),      # bottom-left: crimson cloak + fur shoulder mantle
    'gear': (0.52, 0.02, 0.98, 0.48),       # bottom-right: steel armor, leather belt/boots, skin hands, iron staff
}


def build_albedo_atlas(path, size=2048):
    """Paint a crisp, hand-painted fantasy RPG albedo atlas with distinct facial features, ink contours & fabric grain."""
    from PIL import Image, ImageDraw, ImageFilter

    rng = np.random.default_rng(11889)
    # Base canvas with subtle painterly canvas/brushstroke grain.
    yy, xx = np.mgrid[0:size, 0:size].astype(np.float32) / size
    grain = (
        0.025 * np.sin(xx * 220.0 + np.sin(yy * 45.0) * 1.5)
        + 0.020 * np.cos(yy * 180.0 - np.cos(xx * 38.0) * 1.3)
        + rng.normal(0.0, 0.012, (size, size)).astype(np.float32)
    )
    img = Image.new('RGB', (size, size), (120, 115, 110))
    draw = ImageDraw.Draw(img)

    def box_px(key):
        u0, v0, u1, v1 = UV_BOXES[key]
        # glTF v=1 is top of image (y=0), v=0 is bottom (y=size)
        return int(u0 * size), int((1.0 - v1) * size), int(u1 * size), int((1.0 - v0) * size)

    # --- 1) HEAD QUADRANT: cylindrical azimuth u in [0,1] (0.5 = front center), elevation v in [0,1] (0=chin, 1=crown)
    hx0, hy0, hx1, hy1 = box_px('head')
    hw, hh = hx1 - hx0, hy1 - hy0
    # Skin base
    draw.rectangle([hx0, hy0, hx1, hy1], fill=(214, 166, 134))
    # Back & sides hair wrap (u < 0.27 or u > 0.73, and crown top v > 0.70)
    hair_dark = (68, 43, 28)
    hair_mid = (96, 62, 38)
    hair_hi = (132, 89, 54)
    draw.rectangle([hx0, hy0, hx0 + int(hw * 0.28), hy1], fill=hair_dark)
    draw.rectangle([hx0 + int(hw * 0.72), hy0, hx1, hy1], fill=hair_dark)
    draw.rectangle([hx0, hy0, hx1, hy0 + int(hh * 0.30)], fill=hair_dark)
    # Hair fringe & swept bangs with painterly strands
    for k in range(42):
        fx = hx0 + int(hw * (k / 41.0))
        col = hair_hi if k % 3 == 0 else (hair_mid if k % 2 == 0 else hair_dark)
        fringe_y = hy0 + int(hh * (0.28 + 0.07 * math.sin(k * 0.65)))
        if 0.28 < k / 41.0 < 0.72:
            draw.line([(fx, hy0), (fx + int(math.sin(k) * 8), fringe_y)], fill=col, width=max(3, hw // 90))
        else:
            draw.line([(fx, hy0), (fx, hy1)], fill=col, width=max(4, hw // 70))
    # Gold circlet across forehead (y ~ 0.26..0.32 from top)
    cy0, cy1 = hy0 + int(hh * 0.24), hy0 + int(hh * 0.30)
    draw.rectangle([hx0, cy0, hx1, cy1], fill=(198, 154, 58))
    draw.line([(hx0, cy0), (hx1, cy0)], fill=(72, 48, 18), width=4)
    draw.line([(hx0, cy1), (hx1, cy1)], fill=(72, 48, 18), width=4)
    # Center sapphire gem on circlet
    gcx, gcy = hx0 + hw // 2, (cy0 + cy1) // 2
    draw.polygon([(gcx, gcy - 24), (gcx + 20, gcy), (gcx, gcy + 24), (gcx - 20, gcy)], fill=(48, 112, 206), outline=(58, 38, 14))
    draw.ellipse([gcx - 6, gcy - 10, gcx + 2, gcy - 2], fill=(195, 228, 255))

    # Warm cheek & nose-bridge painting on the face center (u around 0.5)
    fcx = hx0 + hw // 2
    # Subtle warm cheeks
    for sx in (-1, 1):
        cx = fcx + int(sx * hw * 0.09)
        cy = hy0 + int(hh * 0.57)
        draw.ellipse([cx - 34, cy - 22, cx + 34, cy + 22], fill=(208, 146, 122))
    # Eyebrows (crisp expressive arches)
    for sx in (-1, 1):
        ex = fcx + int(sx * hw * 0.075)
        ey = hy0 + int(hh * 0.43)
        pts = [(ex - int(sx * 36), ey + 4), (ex, ey - 10), (ex + int(sx * 36), ey + 10)]
        draw.line(pts, fill=(56, 34, 22), width=11)
        # Eyes: crisp almond outline, bright sclera, teal-blue iris, jet pupil, catchlight
        eye_y = hy0 + int(hh * 0.49)
        draw.ellipse([ex - 30, eye_y - 16, ex + 30, eye_y + 16], fill=(238, 232, 224), outline=(42, 26, 20), width=5)
        draw.ellipse([ex - 14, eye_y - 14, ex + 14, eye_y + 14], fill=(54, 126, 152), outline=(28, 52, 68), width=3)
        draw.ellipse([ex - 6, eye_y - 6, ex + 6, eye_y + 6], fill=(18, 16, 18))
        draw.ellipse([ex - 9, eye_y - 9, ex - 2, eye_y - 2], fill=(252, 252, 255))
        # Upper eyelid ink crease
        draw.arc([ex - 34, eye_y - 24, ex + 34, eye_y + 12], start=200, end=340, fill=(48, 30, 22), width=4)
    # Nose bridge highlight + nostrils + ink contour
    ny_top, ny_tip = hy0 + int(hh * 0.47), hy0 + int(hh * 0.62)
    draw.line([(fcx - 10, ny_top), (fcx - 14, ny_tip - 4), (fcx, ny_tip + 6), (fcx + 14, ny_tip - 4)], fill=(154, 102, 78), width=5)
    draw.line([(fcx, ny_top + 4), (fcx, ny_tip - 4)], fill=(236, 196, 166), width=8)
    draw.ellipse([fcx - 16, ny_tip - 2, fcx - 6, ny_tip + 6], fill=(108, 62, 48))
    draw.ellipse([fcx + 6, ny_tip - 2, fcx + 16, ny_tip + 6], fill=(108, 62, 48))
    # Mouth / lips (upper & lower lip + corner ink)
    my = hy0 + int(hh * 0.71)
    draw.polygon([(fcx - 36, my), (fcx - 12, my - 10), (fcx, my - 5), (fcx + 12, my - 10), (fcx + 36, my),
                  (fcx + 16, my + 12), (fcx - 16, my + 12)], fill=(166, 86, 78))
    draw.line([(fcx - 38, my), (fcx, my + 2), (fcx + 38, my)], fill=(78, 36, 34), width=5)
    draw.line([(fcx - 14, my + 13), (fcx + 14, my + 13)], fill=(124, 72, 60), width=3)
    # Chin shadow / neckline ink
    draw.line([(hx0 + int(hw * 0.30), hy0 + int(hh * 0.86)), (hx0 + int(hw * 0.70), hy0 + int(hh * 0.86))], fill=(142, 98, 76), width=6)

    # --- 2) SURCOAT QUADRANT: deep royal navy fabric + crisp gold diamond/fleur heraldry + vertical pleats + gold hem
    sx0, sy0, sx1, sy1 = box_px('surcoat')
    sw, sh = sx1 - sx0, sy1 - sy0
    draw.rectangle([sx0, sy0, sx1, sy1], fill=(34, 58, 108))
    # Subtle vertical cloth fold stripes + ink crease lines
    for k in range(16):
        px = sx0 + int(sw * (k + 0.5) / 16.0)
        col = (24, 42, 82) if k % 2 == 0 else (46, 76, 134)
        draw.line([(px, sy0), (px, sy1)], fill=col, width=max(4, sw // 48))
    # Gold border along collar (top) and hem (bottom)
    draw.rectangle([sx0, sy0, sx1, sy0 + int(sh * 0.08)], fill=(198, 152, 54))
    draw.rectangle([sx0, sy1 - int(sh * 0.11), sx1, sy1], fill=(198, 152, 54))
    draw.rectangle([sx0, sy1 - int(sh * 0.09), sx1, sy1 - int(sh * 0.075)], fill=(52, 34, 16))
    # Front-center heraldic sunburst/diamond motif (u ~ 0.5, upper torso y ~ 0.16..0.52)
    scx, scy = sx0 + sw // 2, sy0 + int(sh * 0.34)
    draw.polygon([(scx, scy - 120), (scx + 86, scy), (scx, scy + 120), (scx - 86, scy)],
                 fill=(212, 168, 62), outline=(36, 24, 12))
    draw.polygon([(scx, scy - 78), (scx + 54, scy), (scx, scy + 78), (scx - 54, scy)],
                 fill=(146, 36, 34), outline=(44, 24, 14))
    draw.polygon([(scx, scy - 36), (scx + 26, scy), (scx, scy + 36), (scx - 26, scy)],
                 fill=(228, 188, 84))
    # Crisp dark ink trim borders
    for yline in (sy0 + int(sh * 0.08), sy1 - int(sh * 0.11)):
        draw.line([(sx0, yline), (sx1, yline)], fill=(22, 18, 22), width=6)

    # --- 3) CLOAK & FUR MANTLE QUADRANT: upper 35% textured auburn fur, lower 65% crimson wool cloak + gold trim
    cx0, cy0, cx1, cy1 = box_px('cloak')
    cw, ch = cx1 - cx0, cy1 - cy0
    fur_h = int(ch * 0.36)
    draw.rectangle([cx0, cy0, cx1, cy0 + fur_h], fill=(138, 76, 38))
    # Fur tufts
    for _ in range(900):
        fx = int(rng.integers(cx0 + 6, cx1 - 6))
        fy = int(rng.integers(cy0 + 6, cy0 + fur_h - 10))
        dx = int(rng.integers(-6, 7))
        dy = int(rng.integers(10, 26))
        c = [(92, 46, 22), (168, 98, 48), (196, 128, 68), (64, 32, 16)][int(rng.integers(0, 4))]
        draw.line([(fx, fy), (fx + dx, fy + dy)], fill=c, width=3)
    # Crimson cloak lower panel
    draw.rectangle([cx0, cy0 + fur_h, cx1, cy1], fill=(134, 34, 36))
    for k in range(14):
        px = cx0 + int(cw * (k + 0.5) / 14.0)
        col = (98, 22, 26) if k % 2 == 0 else (158, 46, 44)
        draw.line([(px, cy0 + fur_h), (px, cy1)], fill=col, width=max(5, cw // 36))
    draw.rectangle([cx0, cy1 - int(ch * 0.08), cx1, cy1], fill=(192, 146, 52))
    draw.line([(cx0, cy1 - int(ch * 0.08)), (cx1, cy1 - int(ch * 0.08))], fill=(44, 24, 16), width=5)

    # --- 4) GEAR QUADRANT: subdivided into 4 material strips: steel (top), leather (upper-mid), skin/hands (lower-mid), iron/wood staff (bottom)
    gx0, gy0, gx1, gy1 = box_px('gear')
    gw, gh = gx1 - gx0, gy1 - gy0
    s1, s2, s3 = gy0 + gh // 4, gy0 + gh // 2, gy0 + (3 * gh) // 4
    # Steel armor with riveted trim
    draw.rectangle([gx0, gy0, gx1, s1], fill=(156, 166, 178))
    for k in range(10):
        px = gx0 + int(gw * (k + 0.5) / 10.0)
        draw.line([(px, gy0), (px, s1)], fill=(124, 134, 148), width=4)
        draw.ellipse([px - 7, gy0 + 18, px + 7, gy0 + 32], fill=(214, 220, 228), outline=(58, 64, 74), width=2)
    draw.rectangle([gx0, s1 - 24, gx1, s1], fill=(196, 152, 56))
    # Warm leather belt/boots with stitching
    draw.rectangle([gx0, s1, gx1, s2], fill=(96, 58, 34))
    for k in range(0, gw, 26):
        draw.line([(gx0 + k, s1 + 18), (gx0 + k + 12, s1 + 18)], fill=(184, 144, 88), width=4)
        draw.line([(gx0 + k, s2 - 18), (gx0 + k + 12, s2 - 18)], fill=(184, 144, 88), width=4)
    # Brass belt buckle center patch
    draw.rectangle([gx0 + gw // 2 - 44, s1 + 28, gx0 + gw // 2 + 44, s2 - 28], fill=(208, 164, 60), outline=(44, 28, 12), width=6)
    # Hands / skin + sleeve cuff
    draw.rectangle([gx0, s2, gx1, s3], fill=(208, 158, 126))
    draw.rectangle([gx0, s2, gx1, s2 + 34], fill=(134, 38, 36))
    # Staff dark wood & iron finial
    draw.rectangle([gx0, s3, gx1, gy1], fill=(78, 52, 34))
    draw.rectangle([gx0, s3, gx1, s3 + (gy1 - s3) // 3], fill=(138, 148, 162))
    draw.rectangle([gx0, s3 + (gy1 - s3) // 3 - 10, gx1, s3 + (gy1 - s3) // 3 + 10], fill=(202, 158, 56))

    # Apply crisp painterly grain (keeping ink/eye contrast clean)
    img = img.filter(ImageFilter.GaussianBlur(radius=0.6))
    arr = np.asarray(img, dtype=np.float32) / 255.0
    arr = np.clip(arr * (1.0 + grain[..., None]), 0.0, 1.0)
    Path(path).parent.mkdir(parents=True, exist_ok=True)
    Image.fromarray((arr * 255).round().astype(np.uint8), 'RGB').save(path)


def stage_mesh(out_dir):
    """Blender stage: construct rigged fantasy sentinel GLB with clean multi-island UVs."""
    import bmesh
    import bpy
    from mathutils import Matrix, Vector

    out = Path(out_dir).resolve()
    (out / '02-guide/scaffold').mkdir(parents=True, exist_ok=True)
    (out / 'gt').mkdir(parents=True, exist_ok=True)

    bpy.ops.wm.read_factory_settings(use_empty=True)
    scene = bpy.context.scene

    bm = bmesh.new()
    uv_layer = bm.loops.layers.uv.new('UVMap')
    part_layer = bm.faces.layers.int.new('part_id')

    def assign_part_uv(faces, part_id, box_key, mode='cyl', center=(0.0, 0.0, 0.0), z_range=(0.0, 1.0), r_scale=1.0):
        u0, v0, u1, v1 = UV_BOXES[box_key]
        cx, cy, cz = center
        z0, z1 = z_range
        zspan = max(z1 - z0, 1e-5)
        for f in faces:
            f[part_layer] = part_id
            for loop in f.loops:
                p = loop.vert.co
                if mode == 'head':
                    # Front (-Y) maps to u_local = 0.5, left (+X) -> 0.75, right (-X) -> 0.25, back (+Y) -> 0/1
                    ang = math.atan2(p.x - cx, -(p.y - cy))  # 0 at front (-Y), +pi/2 at +X, -pi/2 at -X
                    u_loc = 0.5 + ang / (2.0 * math.pi)
                    v_loc = max(0.0, min(1.0, (p.z - z0) / zspan))
                elif mode == 'cyl':
                    ang = math.atan2(p.x - cx, -(p.y - cy))
                    u_loc = (0.5 + ang / (2.0 * math.pi)) % 1.0
                    v_loc = max(0.0, min(1.0, (p.z - z0) / zspan))
                elif mode == 'strip':
                    # Map vertical sub-strip inside gear quadrant (r_scale picks strip 0..3 from top)
                    ang = math.atan2(p.x - cx, -(p.y - cy))
                    u_loc = (0.5 + ang / (2.0 * math.pi)) % 1.0
                    sub = max(0.02, min(0.98, (p.z - z0) / zspan))
                    strip_idx = int(r_scale)
                    v_top = 1.0 - strip_idx * 0.25
                    v_bot = 1.0 - (strip_idx + 1) * 0.25
                    v_loc = v_bot + 0.03 + (v_top - v_bot - 0.06) * sub
                else:
                    u_loc = max(0.0, min(1.0, 0.5 + (p.x - cx) / max(r_scale, 1e-4)))
                    v_loc = max(0.0, min(1.0, (p.z - z0) / zspan))
                loop[uv_layer].uv = (u0 + (u1 - u0) * u_loc, v0 + (v1 - v0) * v_loc)

    def add_uv_sphere(center, radii, segs=32, rings=20, deform=None):
        res = bmesh.ops.create_uvsphere(bm, u_segments=segs, v_segments=rings, radius=1.0)
        verts = res['verts']
        cx, cy, cz = center
        rx, ry, rz = radii
        for v in verts:
            x, y, z = v.co.x, v.co.y, v.co.z
            if deform:
                x, y, z = deform(x, y, z)
            v.co = Vector((cx + x * rx, cy + y * ry, cz + z * rz))
        faces = list({f for v in verts for f in v.link_faces})
        return verts, faces

    def add_loft(rings_pts, closed_bottom=True, closed_top=True):
        """Create a smooth lofted tube from a list of [(x,y,z), ...] rings of equal length."""
        ring_verts = [[bm.verts.new(p) for p in ring] for ring in rings_pts]
        n = len(ring_verts[0])
        faces = []
        for r0, r1 in zip(ring_verts[:-1], ring_verts[1:]):
            for i in range(n):
                j = (i + 1) % n
                faces.append(bm.faces.new((r0[i], r0[j], r1[j], r1[i])))
        if closed_bottom:
            c = bm.verts.new(np.mean(rings_pts[0], axis=0))
            for i in range(n):
                j = (i + 1) % n
                faces.append(bm.faces.new((ring_verts[0][j], ring_verts[0][i], c)))
        if closed_top:
            c = bm.verts.new(np.mean(rings_pts[-1], axis=0))
            for i in range(n):
                j = (i + 1) % n
                faces.append(bm.faces.new((ring_verts[-1][i], ring_verts[-1][j], c)))
        return faces

    def ellipse_ring(cx, cy, z, rx, ry, n=28, front_push=0.0, back_push=0.0):
        pts = []
        for i in range(n):
            a = 2.0 * math.pi * i / n
            sx, sy = math.sin(a), -math.cos(a)  # i=0 is front (-Y)
            r_y = ry + (front_push if sy < 0 else back_push) * abs(sy)
            pts.append((cx + sx * rx, cy + sy * r_y, z))
        return pts

    # 1) Sculpted Head (subtle brow, nose protrusion, tapered jaw, cheekbones)
    def head_deform(x, y, z):
        # y < 0 is front of face
        front = max(0.0, -y)
        # Taper chin when z < 0
        if z < 0:
            taper = 1.0 - 0.24 * (-z)
            x *= taper
            y *= 1.0 - 0.14 * (-z)
        # Nose bridge & tip protrusion around x ~ 0, z in [-0.22, 0.20]
        nose = math.exp(-((x / 0.18) ** 2) - (((z + 0.04) / 0.24) ** 2)) * (front ** 2)
        y -= 0.18 * nose
        # Brow ridge
        brow = math.exp(-(((z - 0.24) / 0.12) ** 2)) * (front ** 1.5) * math.exp(-((x / 0.65) ** 2))
        y -= 0.06 * brow
        # Subtle eye socket recess
        for sx in (-0.34, 0.34):
            sock = math.exp(-(((x - sx) / 0.16) ** 2) - (((z - 0.08) / 0.12) ** 2)) * (front ** 2)
            y += 0.05 * sock
        return x, y, z

    _, head_faces = add_uv_sphere((0.0, -0.01, 1.60), (0.095, 0.108, 0.122), segs=40, rings=26, deform=head_deform)
    assign_part_uv(head_faces, 1, 'head', mode='head', center=(0.0, -0.01, 1.60), z_range=(1.478, 1.722))

    # Swept hair volume cap behind & atop the head (slightly proud of skull for silhouette depth)
    def hair_deform(x, y, z):
        if y < -0.15 and z < 0.35:
            return x * 0.90, y * 0.90, z * 0.90  # tuck inside forehead/face
        return x * (1.08 + 0.04 * math.sin(z * 14.0)), y * 1.10 + 0.015, z * 1.06 + 0.008

    _, hair_faces = add_uv_sphere((0.0, 0.012, 1.615), (0.098, 0.108, 0.116), segs=30, rings=18, deform=hair_deform)
    assign_part_uv(hair_faces, 1, 'head', mode='head', center=(0.0, 0.012, 1.615), z_range=(1.49, 1.74))

    # Neck cylinder
    neck_faces = add_loft([ellipse_ring(0.0, 0.0, z, 0.052, 0.052, 20) for z in (1.41, 1.47, 1.52)])
    assign_part_uv(neck_faces, 1, 'head', mode='head', center=(0.0, 0.0, 1.47), z_range=(1.40, 1.55))

    # 2) Torso + Heraldic Surcoat + Flared Tunic Skirt (z = 0.56 .. 1.44)
    torso_spec = [
        (0.56, 0.225, 0.175, 0.01, 0.02),
        (0.72, 0.195, 0.150, 0.01, 0.01),
        (0.90, 0.165, 0.125, 0.00, 0.00),
        (1.02, 0.150, 0.115, 0.00, 0.00),
        (1.16, 0.178, 0.132, 0.015, 0.00),
        (1.30, 0.205, 0.142, 0.020, 0.00),
        (1.42, 0.185, 0.120, 0.00, 0.00),
        (1.45, 0.075, 0.070, 0.00, 0.00),
    ]
    torso_faces = add_loft([ellipse_ring(0.0, 0.0, z, rx, ry, 32, fp, bp) for z, rx, ry, fp, bp in torso_spec])
    assign_part_uv(torso_faces, 2, 'surcoat', mode='cyl', center=(0.0, 0.0, 1.0), z_range=(0.56, 1.45))

    # 3) Thick Fur Shoulder Mantle + Hanging Back Cloak
    mantle_rings = [
        ellipse_ring(0.0, 0.015, 1.32, 0.238, 0.165, 28, 0.0, 0.03),
        ellipse_ring(0.0, 0.015, 1.38, 0.245, 0.172, 28, 0.0, 0.03),
        ellipse_ring(0.0, 0.010, 1.44, 0.210, 0.150, 28, -0.02, 0.02),
        ellipse_ring(0.0, 0.005, 1.48, 0.110, 0.105, 28, -0.02, 0.01),
    ]
    mantle_faces = add_loft(mantle_rings)
    assign_part_uv(mantle_faces, 3, 'cloak', mode='cyl', center=(0.0, 0.01, 1.40), z_range=(1.12, 1.50))

    # Draped back cloak (open curved sheet with thickness behind shoulders down to z=0.22)
    cloak_levels = [
        (1.38, 0.20, 0.155, 0.018),
        (1.15, 0.23, 0.185, 0.018),
        (0.85, 0.26, 0.215, 0.018),
        (0.52, 0.30, 0.245, 0.018),
        (0.22, 0.33, 0.275, 0.016),
    ]
    c_segs = 14
    cloak_rings = []
    for z, w, y_back, thick in cloak_levels:
        ring = []
        # Outer back arc
        for i in range(c_segs):
            t = i / (c_segs - 1)  # 0..1
            ang = math.radians(-70.0 + 140.0 * t)
            pleat = 0.014 * math.sin(t * 5.0 * math.pi)
            ring.append((w * math.sin(ang), y_back * math.cos(ang) + pleat + thick, z))
        # Inner back arc reversed
        for i in range(c_segs - 1, -1, -1):
            t = i / (c_segs - 1)
            ang = math.radians(-70.0 + 140.0 * t)
            pleat = 0.014 * math.sin(t * 5.0 * math.pi)
            ring.append((w * math.sin(ang) * 0.96, y_back * math.cos(ang) + pleat, z))
        cloak_rings.append(ring)
    cloak_faces = add_loft(cloak_rings)
    assign_part_uv(cloak_faces, 3, 'cloak', mode='planar', center=(0.0, 0.2, 0.8), z_range=(0.22, 1.90), r_scale=0.72)

    # 4) Leather Belt + Brass Buckle + Side Pouch
    belt_faces = add_loft([
        ellipse_ring(0.0, 0.0, 0.96, 0.168, 0.134, 28),
        ellipse_ring(0.0, 0.0, 1.00, 0.166, 0.132, 28),
        ellipse_ring(0.0, 0.0, 1.04, 0.168, 0.134, 28),
    ])
    assign_part_uv(belt_faces, 4, 'gear', mode='strip', center=(0.0, 0.0, 1.0), z_range=(0.95, 1.05), r_scale=1)
    _, pouch_faces = add_uv_sphere((0.17, -0.05, 0.92), (0.042, 0.052, 0.062), segs=16, rings=12)
    assign_part_uv(pouch_faces, 4, 'gear', mode='strip', center=(0.17, -0.05, 0.92), z_range=(0.85, 0.99), r_scale=1)

    # 5) Arms: Steel Pauldrons + Sleeves + Steel Bracers + Hands with Thumb & Fingers
    for sx in (1.0, -1.0):
        # Pauldron dome
        _, pfaces = add_uv_sphere((sx * 0.22, 0.0, 1.38), (0.092, 0.088, 0.082), segs=20, rings=14)
        assign_part_uv(pfaces, 4, 'gear', mode='strip', center=(sx * 0.22, 0.0, 1.38), z_range=(1.29, 1.47), r_scale=0)
        # Upper arm + forearm tube along bone chain
        arm_pts = [
            (sx * 0.20, 0.00, 1.38, 0.064),
            (sx * 0.27, 0.005, 1.28, 0.056),
            (sx * 0.34, 0.01, 1.18, 0.050),
            (sx * 0.40, -0.005, 1.07, 0.048),
            (sx * 0.46, -0.02, 0.96, 0.040),
        ]
        # Build oriented rings perpendicular to arm axis
        arm_rings = []
        for idx, (ax, ay, az, rad) in enumerate(arm_pts):
            p0 = Vector((ax, ay, az))
            p_next = Vector(arm_pts[min(idx + 1, len(arm_pts) - 1)][:3])
            p_prev = Vector(arm_pts[max(idx - 1, 0)][:3])
            tang = (p_next - p_prev).normalized()
            ref = Vector((0.0, 1.0, 0.0))
            u_ax = tang.cross(ref).normalized()
            v_ax = tang.cross(u_ax).normalized()
            ring = []
            for k in range(20):
                a = 2.0 * math.pi * k / 20
                pt = p0 + (u_ax * math.cos(a) + v_ax * math.sin(a)) * rad
                ring.append((pt.x, pt.y, pt.z))
            arm_rings.append(ring)
        arm_faces = add_loft(arm_rings)
        assign_part_uv(arm_faces, 2, 'surcoat', mode='cyl', center=(sx * 0.33, 0.0, 1.17), z_range=(0.95, 1.40))
        # Armored bracer over lower forearm
        bracer_rings = arm_rings[2:]
        bracer_rings_out = [[(p[0] + (p[0] - arm_pts[2 + i][0]) * 0.14,
                              p[1] + (p[1] - arm_pts[2 + i][1]) * 0.14,
                              p[2] + (p[2] - arm_pts[2 + i][2]) * 0.14) for p in r] for i, r in enumerate(bracer_rings)]
        br_faces = add_loft(bracer_rings_out)
        assign_part_uv(br_faces, 4, 'gear', mode='strip', center=(sx * 0.41, -0.01, 1.05), z_range=(0.95, 1.19), r_scale=0)
        # Hand palm + thumb + 4 finger lobes (open-hand silhouette)
        hx, hy, hz = sx * 0.49, -0.025, 0.905
        _, palm_faces = add_uv_sphere((hx, hy, hz), (0.036, 0.022, 0.048), segs=16, rings=12)
        assign_part_uv(palm_faces, 4, 'gear', mode='strip', center=(hx, hy, hz), z_range=(0.84, 0.96), r_scale=2)
        # Thumb pointing slightly forward-inward
        _, th_faces = add_uv_sphere((hx - sx * 0.018, hy - 0.030, hz - 0.012), (0.013, 0.022, 0.024), segs=10, rings=8)
        assign_part_uv(th_faces, 4, 'gear', mode='strip', center=(hx, hy, hz), z_range=(0.84, 0.96), r_scale=2)
        for fi, off_y in enumerate((-0.022, -0.007, 0.008, 0.022)):
            flen = 0.036 if fi in (1, 2) else 0.029
            _, ff_faces = add_uv_sphere((hx + sx * 0.016, hy + off_y, hz - 0.052 - flen * 0.35), (0.010, 0.009, flen), segs=10, rings=8)
            assign_part_uv(ff_faces, 4, 'gear', mode='strip', center=(hx, hy, hz), z_range=(0.80, 0.95), r_scale=2)

    # 6) Legs & Cuffed Leather Boots (soles strictly resting on z = 0.0)
    for sx in (1.0, -1.0):
        lx = sx * 0.11
        leg_spec = [
            (0.00, lx, -0.04, 0.056, 0.115),   # boot sole flat on ground
            (0.05, lx, -0.03, 0.056, 0.110),
            (0.11, lx, 0.01, 0.056, 0.062),
            (0.32, lx, 0.01, 0.068, 0.072),
            (0.45, lx, 0.00, 0.076, 0.078),    # boot cuff
            (0.49, lx, 0.00, 0.066, 0.068),
            (0.70, lx, 0.00, 0.082, 0.084),
            (0.90, lx, 0.00, 0.092, 0.092),
        ]
        leg_faces = add_loft([ellipse_ring(cx, cy, z, rx, ry, 22) for z, cx, cy, rx, ry in leg_spec])
        assign_part_uv(leg_faces, 4, 'gear', mode='strip', center=(lx, 0.0, 0.45), z_range=(0.0, 0.90), r_scale=1)

    # 7) Tall Held Iron-Capped Staff on Right Side (thin prop stress test)
    st_x, st_y = -0.52, -0.05
    staff_rings = [ellipse_ring(st_x, st_y, z, 0.018, 0.018, 14) for z in (0.01, 0.55, 1.10, 1.56, 1.66)]
    staff_faces = add_loft(staff_rings)
    assign_part_uv(staff_faces, 4, 'gear', mode='strip', center=(st_x, st_y, 0.85), z_range=(0.0, 1.70), r_scale=3)
    # Ornate ringed lantern/finial atop staff
    _, fin_faces = add_uv_sphere((st_x, st_y, 1.71), (0.052, 0.052, 0.068), segs=18, rings=12)
    assign_part_uv(fin_faces, 4, 'gear', mode='strip', center=(st_x, st_y, 1.71), z_range=(1.62, 1.80), r_scale=0)

    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    mesh = bpy.data.meshes.new('SyntheticSentinelMesh')
    bm.to_mesh(mesh)
    bm.free()
    # Smooth shading for clean normals
    mesh.polygons.foreach_set('use_smooth', [True] * len(mesh.polygons))
    mesh.update()

    obj = bpy.data.objects.new('SyntheticSentinel', mesh)
    scene.collection.objects.link(obj)

    # Build 22-bone armature
    arm_data = bpy.data.armatures.new('SentinelRig')
    arm_obj = bpy.data.objects.new('SentinelRig', arm_data)
    scene.collection.objects.link(arm_obj)
    bpy.context.view_layer.objects.active = arm_obj
    bpy.ops.object.mode_set(mode='EDIT')
    ebones = {}
    for bname, parent, head, tail in BONES:
        eb = arm_data.edit_bones.new(bname)
        eb.head = Vector(head)
        eb.tail = Vector(tail)
        if parent:
            eb.parent = ebones[parent]
        ebones[bname] = eb
    bpy.ops.object.mode_set(mode='OBJECT')

    # Assign clean deterministic capsule-distance skin weights (top 4 bones per vertex).
    # Staff vertices (x < -0.495 and y < -0.02 or z > 1.50 on right side) bind rigidly to RightHand.
    vgroups = {bname: obj.vertex_groups.new(name=bname) for bname, _, _, _ in BONES}
    segs = [(bname, np.array(head, float), np.array(tail, float)) for bname, _, head, tail in BONES]

    def pt_seg_dist(p, a, b):
        ab = b - a
        t = np.clip(np.dot(p - a, ab) / max(np.dot(ab, ab), 1e-8), 0.0, 1.0)
        return float(np.linalg.norm(p - (a + t * ab)))

    for v in mesh.vertices:
        p = np.array([v.co.x, v.co.y, v.co.z], dtype=float)
        # Rigid staff assignment to RightHand
        if abs(p[0] - st_x) < 0.065 and abs(p[1] - st_y) < 0.065 and (p[2] > 1.02 or p[2] < 0.80):
            vgroups['RightHand'].add([v.index], 1.0, 'REPLACE')
            continue
        # Keep arm bones from grabbing torso/cloak and vice versa
        in_torso = abs(p[0]) < 0.16 and p[2] > 0.55 and p[2] < 1.48
        dists = []
        for bname, a, b in segs:
            d = pt_seg_dist(p, a, b)
            if in_torso and ('Arm' in bname or 'Hand' in bname):
                d += 0.35
            if p[0] > 0.03 and bname.startswith('Right'):
                d += 0.35
            if p[0] < -0.03 and bname.startswith('Left'):
                d += 0.35
            if p[2] > 1.49 and bname != 'Head' and bname != 'Neck':
                d += 0.25
            dists.append((d, bname))
        dists.sort(key=lambda x: x[0])
        top = dists[:4]
        ws = [1.0 / ((d + 0.015) ** 3) for d, _ in top]
        s_w = sum(ws)
        for (_, bname), w in zip(top, ws):
            if w / s_w > 0.01:
                vgroups[bname].add([v.index], w / s_w, 'REPLACE')

    obj.parent = arm_obj
    mod = obj.modifiers.new(name='Armature', type='ARMATURE')
    mod.object = arm_obj

    # Attach flat-albedo material so the exported GLB also previews cleanly in any viewer
    albedo_path = out / 'gt/albedo.png'
    mat = bpy.data.materials.new('SentinelPaintedMat')
    mat.use_nodes = True
    nt = mat.node_tree
    bsdf = next(n for n in nt.nodes if n.type == 'BSDF_PRINCIPLED')
    bsdf.inputs['Roughness'].default_value = 0.85
    if albedo_path.exists():
        tex = nt.nodes.new('ShaderNodeTexImage')
        tex.image = bpy.data.images.load(str(albedo_path))
        nt.links.new(tex.outputs['Color'], bsdf.inputs['Base Color'])
    obj.data.materials.append(mat)

    glb_path = out / '02-guide/scaffold/scaffold.glb'
    bpy.ops.export_scene.gltf(
        filepath=str(glb_path),
        export_format='GLB',
        export_yup=True,
        export_texcoords=True,
        export_normals=True,
        export_skins=True,
        export_materials='EXPORT',
    )
    print(f'wrote {glb_path}: {len(mesh.vertices)} verts, {len(mesh.polygons)} tris, {len(BONES)} bones')


def _lin_to_srgb(c):
    c = np.clip(np.asarray(c, dtype=np.float32), 0.0, 1.0)
    return np.where(c <= 0.0031308, c * 12.92, 1.055 * (c ** (1.0 / 2.4)) - 0.055)


def read_glb_textured(path, fallback_albedo_path=None):
    """Read multi-mesh, multi-material GLB with embedded baseColorTextures and vertex colors.

    Returns (V, N, F, UV, VCOL, MAT_ID, MATERIALS) where:
      - V, N: (Nv, 3) float64 in bind/world metres (+Y up, +Z forward)
      - F: (Nf, 3) int64
      - UV: (Nv, 2) float64
      - VCOL: (Nv, 3) float32 sRGB multiplier (ones when COLOR_0 absent)
      - MAT_ID: (Nf,) int32 index into MATERIALS
      - MATERIALS: list of dicts {'name': str, 'tex': (H,W,3) float32 sRGB or None, 'factor': (3,) float32 sRGB}
    """
    from PIL import Image

    CT = {5120: np.int8, 5121: np.uint8, 5122: np.int16, 5123: np.uint16, 5125: np.uint32, 5126: np.float32}
    NC = {'SCALAR': 1, 'VEC2': 2, 'VEC3': 3, 'VEC4': 4, 'MAT4': 16}
    raw = Path(path).read_bytes()
    jl = struct.unpack_from('<I', raw, 12)[0]
    g = json.loads(raw[20:20 + jl])
    blob = raw[20 + jl + 8:]

    def acc(i):
        a = g['accessors'][i]
        bv = g['bufferViews'][a['bufferView']]
        n, dt = NC[a['type']], np.dtype(CT[a['componentType']])
        off = bv.get('byteOffset', 0) + a.get('byteOffset', 0)
        stride = bv.get('byteStride') or n * dt.itemsize
        if stride == n * dt.itemsize:
            arr = np.frombuffer(blob, dt, a['count'] * n, off).reshape(a['count'], n).copy()
        else:
            arr = np.stack([np.frombuffer(blob, dt, n, off + k * stride) for k in range(a['count'])])
        if a.get('normalized'):
            arr = arr.astype(np.float64) / np.iinfo(dt).max
        return arr

    # Decode embedded GLB images once
    decoded_images = {}
    for idx, im_meta in enumerate(g.get('images', [])):
        if 'bufferView' in im_meta:
            bv = g['bufferViews'][im_meta['bufferView']]
            off = bv.get('byteOffset', 0)
            img_bytes = blob[off:off + bv['byteLength']]
            im = Image.open(io.BytesIO(img_bytes)).convert('RGB')
            decoded_images[idx] = np.asarray(im, dtype=np.float32) / 255.0

    # Decode materials (baseColorTexture in sRGB, baseColorFactor converted linear -> sRGB)
    materials = []
    for m_meta in g.get('materials', []):
        pbr = m_meta.get('pbrMetallicRoughness', {})
        fac_lin = np.array(pbr.get('baseColorFactor', [1.0, 1.0, 1.0, 1.0])[:3], dtype=np.float32)
        tex = None
        if 'baseColorTexture' in pbr:
            t_idx = pbr['baseColorTexture']['index']
            src_idx = g['textures'][t_idx]['source']
            tex = decoded_images.get(src_idx)
            # When texture is present, glTF multiplies tex_lin * factor_lin; approximate in sRGB with factor_srgb
            fac = _lin_to_srgb(fac_lin) if not np.allclose(fac_lin, 1.0) else np.ones(3, np.float32)
        else:
            fac = _lin_to_srgb(fac_lin)
        materials.append({'name': m_meta.get('name') or f'mat_{len(materials)}', 'tex': tex, 'factor': fac})

    if not materials:
        fb_tex = None
        if fallback_albedo_path and Path(fallback_albedo_path).exists():
            fb_tex = np.asarray(Image.open(fallback_albedo_path).convert('RGB'), dtype=np.float32) / 255.0
        materials.append({'name': 'default', 'tex': fb_tex, 'factor': np.ones(3, np.float32)})
    elif all(m['tex'] is None for m in materials) and fallback_albedo_path and Path(fallback_albedo_path).exists():
        fb_tex = np.asarray(Image.open(fallback_albedo_path).convert('RGB'), dtype=np.float32) / 255.0
        for m in materials:
            m['tex'] = fb_tex

    def local_mat(nd):
        if 'matrix' in nd:
            return np.array(nd['matrix'], float).reshape(4, 4).T
        m = np.eye(4)
        x, y, z, w = nd.get('rotation', [0, 0, 0, 1])
        R = np.array([
            [1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w)],
            [2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w)],
            [2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y)],
        ])
        m[:3, :3] = R * np.array(nd.get('scale', [1, 1, 1]), float)[None, :]
        m[:3, 3] = nd.get('translation', [0, 0, 0])
        return m

    V_all, N_all, UV_all, VC_all, F_all, MID_all = [], [], [], [], [], []
    base = 0

    def walk(ni, parent):
        nonlocal base
        nd = g['nodes'][ni]
        M = parent @ local_mat(nd)
        if 'mesh' in nd:
            skinned = 'skin' in nd
            R_n = np.linalg.inv(M[:3, :3]).T if not skinned else np.eye(3)
            for pr in g['meshes'][nd['mesh']]['primitives']:
                at = pr['attributes']
                v = acc(at['POSITION']).astype(np.float64)
                n = acc(at['NORMAL']).astype(np.float64) if 'NORMAL' in at else np.zeros_like(v)
                if not skinned:
                    v = v @ M[:3, :3].T + M[:3, 3]
                    n = n @ R_n.T
                n /= np.maximum(np.linalg.norm(n, axis=1, keepdims=True), 1e-12)
                uv = acc(at['TEXCOORD_0']).astype(np.float64) if 'TEXCOORD_0' in at else np.zeros((len(v), 2), np.float64)
                if 'COLOR_0' in at:
                    vc = acc(at['COLOR_0']).astype(np.float32)[:, :3]
                    vc = _lin_to_srgb(vc)
                else:
                    vc = np.ones((len(v), 3), dtype=np.float32)
                f = acc(pr['indices']).astype(np.int64).reshape(-1, 3) + base if 'indices' in pr else np.arange(len(v)).reshape(-1, 3) + base
                mid = int(pr.get('material', 0)) if pr.get('material') is not None else 0
                V_all.append(v); N_all.append(n); UV_all.append(uv); VC_all.append(vc)
                F_all.append(f); MID_all.append(np.full(len(f), mid, dtype=np.int32))
                base += len(v)
        for ch in nd.get('children', []):
            walk(ch, M)

    for root in g['scenes'][g.get('scene', 0)]['nodes']:
        walk(root, np.eye(4))

    return (np.concatenate(V_all), np.concatenate(N_all), np.concatenate(F_all),
            np.concatenate(UV_all), np.concatenate(VC_all), np.concatenate(MID_all), materials)


def read_glb_mesh_uv(path):
    """Backwards-compatible wrapper returning (V, N, F, UV)."""
    V, N, F, UV, _, _, _ = read_glb_textured(path)
    return V, N, F, UV


def sample_materials(materials, mat_ids, uv, vcol=None):
    """Sample per-point/pixel sRGB albedo from multi-material embedded textures + factors + optional vertex colors."""
    shape = mat_ids.shape
    m_flat = mat_ids.reshape(-1)
    uv_flat = uv.reshape(-1, 2)
    out = np.zeros((len(m_flat), 3), dtype=np.float32)
    for mid, mat in enumerate(materials):
        sel = m_flat == mid
        if not sel.any():
            continue
        if mat['tex'] is not None:
            # Wrap/clamp UVs cleanly (glTF default wrap = REPEAT; clamp near [0,1] avoids edge seams)
            u = np.where((uv_flat[sel, 0] >= 0) & (uv_flat[sel, 0] <= 1), uv_flat[sel, 0], np.mod(uv_flat[sel, 0], 1.0))
            v = np.where((uv_flat[sel, 1] >= 0) & (uv_flat[sel, 1] <= 1), uv_flat[sel, 1], np.mod(uv_flat[sel, 1], 1.0))
            col = bilinear_sample(mat['tex'], u, v) * mat['factor'][None, :]
        else:
            col = np.broadcast_to(mat['factor'], (int(sel.sum()), 3))
        out[sel] = col
    if vcol is not None:
        out *= vcol.reshape(-1, 3)
    return np.clip(out.reshape(shape + (3,)), 0.0, 1.0)


def bilinear_sample(img, u, v):
    """Sample RGB image (H, W, 3) float32 at glTF UV coordinates (u in [0,1], v=0 bottom or top)."""
    H, W = img.shape[:2]
    # Blender exports glTF TEXCOORD_0 with v=0 at top of image (standard glTF V-down).
    x = np.clip(u, 0.0, 1.0) * (W - 1)
    y = np.clip(v, 0.0, 1.0) * (H - 1)
    x0 = np.clip(np.floor(x).astype(int), 0, W - 2)
    y0 = np.clip(np.floor(y).astype(int), 0, H - 2)
    fx = (x - x0)[..., None]
    fy = (y - y0)[..., None]
    return (
        (img[y0, x0] * (1.0 - fx) + img[y0, x0 + 1] * fx) * (1.0 - fy)
        + (img[y0 + 1, x0] * (1.0 - fx) + img[y0 + 1, x0 + 1] * fx) * fy
    )


def apply_generative_jitter(rgba, view_idx, warp_px=3.5, exposure_std=0.05, chroma_std=0.035, edge_px=1.5):
    """Apply deterministic smooth non-rigid warp, per-view exposure/WB drift, and subtle edge jitter."""
    from scipy import ndimage

    H, W = rgba.shape[:2]
    rng = np.random.default_rng(1000 + view_idx * 97)
    yy, xx = np.mgrid[0:H, 0:W].astype(np.float32)
    xn, yn = xx / max(W, 1), yy / max(H, 1)

    # Smooth 2-octave sinusoidal displacement field (mimics localized generative pose/cloth drift)
    dx = np.zeros((H, W), dtype=np.float32)
    dy = np.zeros((H, W), dtype=np.float32)
    for freq, amp in ((1.5, 0.65 * warp_px), (3.5, 0.35 * warp_px)):
        ph = rng.uniform(0, 2 * math.pi, 4)
        dx += amp * np.sin(2 * math.pi * freq * yn + ph[0]) * np.cos(2 * math.pi * freq * xn + ph[1])
        dy += amp * np.cos(2 * math.pi * freq * xn + ph[2]) * np.sin(2 * math.pi * freq * yn + ph[3])

    src = rgba.astype(np.float32) / 255.0
    coords = np.array([np.clip(yy + dy, 0, H - 1), np.clip(xx + dx, 0, W - 1)])
    warped = np.stack([ndimage.map_coordinates(src[..., c], coords, order=1, mode='nearest') for c in range(4)], -1)

    # Mild exposure & channel white-balance shift (typical cross-grid Nano Banana / VACE drift)
    exp_gain = float(np.clip(1.0 + rng.normal(0.0, exposure_std), 0.88, 1.12))
    wb_gain = np.clip(1.0 + rng.normal(0.0, chroma_std, 3), 0.92, 1.08).astype(np.float32)
    wb_gain /= wb_gain.mean()
    total_gain = exp_gain * wb_gain
    warped[..., :3] = np.clip(warped[..., :3] * total_gain[None, None, :], 0.0, 1.0)

    # Subtle silhouette radius jitter along boundary
    if edge_px > 0:
        a_mask = warped[..., 3] > 0.5
        if a_mask.any():
            dist_out = ndimage.distance_transform_edt(~a_mask)
            dist_in = ndimage.distance_transform_edt(a_mask)
            sdf = dist_out - dist_in
            ph = rng.uniform(0, 2 * math.pi, 2)
            edge_shift = edge_px * np.sin(2 * math.pi * 2.5 * yn + ph[0]) * np.cos(2 * math.pi * 2.0 * xn + ph[1])
            soft = np.clip(0.5 - (sdf + edge_shift) / 1.5, 0.0, 1.0)
            # Blend near silhouette boundary only
            near_edge = np.abs(sdf) <= (edge_px + 2.5)
            warped[..., 3] = np.where(near_edge, soft, warped[..., 3])

    out = np.clip(np.rint(warped * 255.0), 0, 255).astype(np.uint8)
    meta = {
        'warp_px': round(float(warp_px), 3),
        'exposure_gain': round(exp_gain, 4),
        'wb_gain': [round(float(x), 4) for x in wb_gain],
        'edge_px': round(float(edge_px), 3),
    }
    return out, meta


def stage_render(out_dir, size=1024, ss=2, warp_px=3.5, source_label='procedural-blender'):
    """Open3D stage: exact raycasted flat albedo, float32 depth, normals, clean & jittered datasets, and portraits."""
    import open3d as o3d
    from PIL import Image

    sys.path.insert(0, str(SUITE / 'painted'))
    import painted_views as pv

    out = Path(out_dir).resolve()
    glb_path = out / '02-guide/scaffold/scaffold.glb'
    albedo_path = out / 'gt/albedo.png'
    if not glb_path.exists():
        raise SystemExit(f'missing {glb_path}: run --stage mesh or pass --glb PATH first')

    V_m, N_m, F, UV, VCOL, MAT_ID, MATERIALS = read_glb_textured(glb_path, fallback_albedo_path=albedo_path if albedo_path.exists() else None)
    lo, hi = V_m.min(0), V_m.max(0)
    scale = 1.0 / float(hi[1] - lo[1])
    trans = (-scale * (lo + hi) / 2.0)
    T = {
        'scale': float(scale),
        'rotation': np.eye(3).tolist(),
        'translation': trans.tolist(),
        'start_scale': float(scale),
        'yaw_deg': 0.0,
        'after_icp': {'scale': float(scale), 'rotation': np.eye(3).tolist(), 'translation': trans.tolist()},
        'source': f'build_synthetic_gt.py ({source_label})',
    }
    tr_path = out / 'work/sgt/A/bound/score/transform.json'
    tr_path.parent.mkdir(parents=True, exist_ok=True)
    tr_path.write_text(json.dumps(T, indent=1) + '\n')
    (out / '02-guide/scaffold/transform.json').write_text(json.dumps(T, indent=1) + '\n')

    # Write minimal npc.json + painted.json so existing tools recognize synthetic-gt seamlessly.
    (out / '00-brief').mkdir(parents=True, exist_ok=True)
    (out / '00-brief/npc.json').write_text(json.dumps({
        'name': f'Synthetic GT ({source_label})',
        'shell_m': 0.025,
        'loose': 'Head,LeftHand,RightHand',
        'loose_factor': 2.0,
    }, indent=1) + '\n')
    (out / '00-brief/painted.json').write_text(json.dumps({
        'who': f'a rigged fantasy RPG character ({source_label}) with painted facial features, hair, tunic, armor, and boots',
    }, indent=1) + '\n')

    V_bake = (scale * V_m + trans).astype(np.float32)
    N_bake = (N_m / np.maximum(np.linalg.norm(N_m, axis=1, keepdims=True), 1e-12)).astype(np.float32)

    scene = o3d.t.geometry.RaycastingScene()
    scene.add_triangles(o3d.core.Tensor(V_bake), o3d.core.Tensor(F.astype(np.uint32)))
    ao = pv.occlusion(scene, V_bake, N_bake, rays=64, reach=0.28)

    # Sample 8k exact surface init points with ground-truth albedo colors (active MCMC grows cleanly to 16k/32k cap).
    rng = np.random.default_rng(0)
    a_v, b_v, c_v = V_bake[F[:, 0]], V_bake[F[:, 1]], V_bake[F[:, 2]]
    area = 0.5 * np.linalg.norm(np.cross(b_v - a_v, c_v - a_v), axis=1)
    n_init = 8000
    ti_idx = rng.choice(len(F), n_init, p=area / area.sum())
    u_r, w_r = rng.random(n_init), rng.random(n_init)
    s_r = np.sqrt(u_r)
    b0, b1, b2 = 1.0 - s_r, s_r * (1.0 - w_r), s_r * w_r
    init_pts = (a_v[ti_idx] * b0[:, None] + b_v[ti_idx] * b1[:, None] + c_v[ti_idx] * b2[:, None]).astype(np.float32)
    init_uv = UV[F[ti_idx, 0]] * b0[:, None] + UV[F[ti_idx, 1]] * b1[:, None] + UV[F[ti_idx, 2]] * b2[:, None]
    init_vc = VCOL[F[ti_idx, 0]] * b0[:, None] + VCOL[F[ti_idx, 1]] * b1[:, None] + VCOL[F[ti_idx, 2]] * b2[:, None]
    init_cols = sample_materials(MATERIALS, MAT_ID[ti_idx], init_uv, init_vc).astype(np.float32)
    spacing = float(math.sqrt(float(area.sum()) / n_init))

    grids = pv.plan(V_bake)
    S = size * ss

    def raycast_view(t):
        vm, K = pv.camera(t['az'], t['el'], t['dist'], t['fov'], t['target'], size=size)
        Rm, tv = vm[:3, :3].astype(np.float64), vm[:3, 3].astype(np.float64)
        cam_pos = -Rm.T @ tv
        u_px = (np.arange(S) + 0.5) / ss
        x = (u_px - K[0, 2]) / K[0, 0]
        y = (u_px - K[1, 2]) / K[1, 1]
        d = np.stack(np.broadcast_arrays(x[None, :], y[:, None], np.ones((S, S))), -1) @ Rm
        d /= np.linalg.norm(d, axis=-1, keepdims=True)
        rays = np.concatenate([np.broadcast_to(cam_pos, d.shape), d], -1).astype(np.float32)
        ans = scene.cast_rays(o3d.core.Tensor(rays))
        t_hit = ans['t_hit'].numpy()
        hit = np.isfinite(t_hit)
        pid = ans['primitive_ids'].numpy()
        puv = ans['primitive_uvs'].numpy()
        safe_pid = np.where(hit, pid, 0)
        tri = F[safe_pid]
        bary = np.stack([1.0 - puv[..., 0] - puv[..., 1], puv[..., 0], puv[..., 1]], -1)

        # Interpolated UV & vertex color -> exact multi-material flat albedo
        uv_hit = (UV[tri] * bary[..., None]).sum(-2)
        vc_hit = (VCOL[tri] * bary[..., None]).sum(-2).astype(np.float32)
        hit_mat = np.where(hit, MAT_ID[safe_pid], -1)
        alb_hi = sample_materials(MATERIALS, hit_mat, uv_hit, vc_hit)
        # Subtle ambient crease (12%) for natural studio RGB; pure albedo kept separately.
        ao_hi = (ao[tri] * bary).sum(-1)
        studio_hi = np.clip(alb_hi * (0.88 + 0.12 * ao_hi)[..., None], 0.0, 1.0)
        # World outward normal
        n_hi = (N_bake[tri] * bary[..., None]).sum(-2)
        n_hi /= np.maximum(np.linalg.norm(n_hi, axis=-1, keepdims=True), 1e-9)
        n_hi = np.where(((n_hi * d).sum(-1) > 0)[..., None], -n_hi, n_hi)
        # Camera-space Z depth along optical axis (float32 avoids float16 normal discretization!)
        w_pts = cam_pos + d * np.where(hit, t_hit, 0.0)[..., None]
        z_cam = ((w_pts - cam_pos) @ Rm[2]) * hit

        # Downsample SS -> 1 (premultiplied alpha for crisp anti-aliased silhouettes)
        cov = hit.reshape(size, ss, size, ss).mean((1, 3))
        cov_safe = np.maximum(cov, 1e-6)
        studio = (studio_hi * hit[..., None]).reshape(size, ss, size, ss, 3).mean((1, 3)) / cov_safe[..., None]
        alb = (alb_hi * hit[..., None]).reshape(size, ss, size, ss, 3).mean((1, 3)) / cov_safe[..., None]
        studio = np.where((cov > 1e-4)[..., None], studio, 122.0 / 255.0)
        alb = np.where((cov > 1e-4)[..., None], alb, 122.0 / 255.0)

        nrm = (n_hi * hit[..., None]).reshape(size, ss, size, ss, 3).mean((1, 3))
        nrm_len = np.linalg.norm(nrm, axis=-1, keepdims=True)
        nrm = np.where(nrm_len > 1e-6, nrm / np.maximum(nrm_len, 1e-6), 0.0)
        depth = (z_cam * hit).reshape(size, ss, size, ss).mean((1, 3)) / cov_safe
        depth = np.where(cov > 0.5, depth, 0.0)

        rgba = np.concatenate([np.clip(studio * 255, 0, 255), np.clip(cov * 255, 0, 255)[..., None]], -1).round().astype(np.uint8)
        alb_u8 = np.clip(alb * 255, 0, 255).round().astype(np.uint8)
        return vm, K, rgba, alb_u8, depth.astype(np.float32), nrm.astype(np.float16)

    clean_dir = out / 'gt/clean'
    check_dir = out / 'gt/clean-check'
    jit_dir = out / 'gt/jittered'
    for d in (clean_dir, check_dir, jit_dir):
        shutil.rmtree(d, ignore_errors=True)
        (d / 'images').mkdir(parents=True, exist_ok=True)
    for d in (clean_dir, check_dir):
        (d / 'albedo').mkdir(parents=True, exist_ok=True)
        (d / 'depth').mkdir(parents=True, exist_ok=True)
        (d / 'normals').mkdir(parents=True, exist_ok=True)

    ap_dir = out / '01-concept/approved'
    ap_dir.mkdir(parents=True, exist_ok=True)
    cardinal_names = {0: 'front', 1: 'left', 2: 'back', 3: 'right'}

    tr_vms, tr_Ks, tr_meta, jit_log = [], [], [], []
    ck_vms, ck_Ks, ck_meta = [], [], []
    scaled_warp = warp_px * (size / 1024.0)

    for g in grids:
        is_check = g['name'] == 'check'
        for ti, t in enumerate(g['tiles']):
            vm, K, rgba, alb_u8, depth, nrm = raycast_view(t)
            name = f"{g['name']}-{ti}.png"
            if g['name'] == 'cardinal' and ti in cardinal_names:
                Image.fromarray(rgba, 'RGBA').save(ap_dir / f'{cardinal_names[ti]}.png')
            if is_check:
                idx = len(ck_vms)
                Image.fromarray(rgba, 'RGBA').save(check_dir / 'images' / f'{idx:03d}.png')
                Image.fromarray(alb_u8, 'RGB').save(check_dir / 'albedo' / f'{idx:03d}.png')
                np.save(check_dir / 'depth' / f'{idx:03d}.npy', depth)
                np.save(check_dir / 'normals' / f'{idx:03d}.npy', nrm)
                ck_vms.append(vm); ck_Ks.append(K)
                ck_meta.append({'index': idx, 'name': name, 'role': 'heldout', 'background': [122, 122, 122],
                                'azimuth': t['az'], 'elevation': t['el']})
            else:
                idx = len(tr_vms)
                Image.fromarray(rgba, 'RGBA').save(clean_dir / 'images' / f'{idx:03d}.png')
                Image.fromarray(alb_u8, 'RGB').save(clean_dir / 'albedo' / f'{idx:03d}.png')
                np.save(clean_dir / 'depth' / f'{idx:03d}.npy', depth)
                np.save(clean_dir / 'normals' / f'{idx:03d}.npy', nrm)
                jit_rgba, jmeta = apply_generative_jitter(rgba, idx, warp_px=scaled_warp, edge_px=1.5 * (size / 1024.0))
                Image.fromarray(jit_rgba, 'RGBA').save(jit_dir / 'images' / f'{idx:03d}.png')
                jit_log.append({'index': idx, 'name': name, **jmeta})
                tr_vms.append(vm); tr_Ks.append(K)
                tr_meta.append({'index': idx, 'name': name, 'role': 'anchor', 'background': [122, 122, 122],
                                'azimuth': t['az'], 'elevation': t['el']})

    for d, vms, Ks, meta, src_tag in (
        (clean_dir, tr_vms, tr_Ks, tr_meta, 'build_synthetic_gt.py (clean)'),
        (jit_dir, tr_vms, tr_Ks, tr_meta, 'build_synthetic_gt.py (jittered)'),
        (check_dir, ck_vms, ck_Ks, ck_meta, 'build_synthetic_gt.py (check-gt)'),
    ):
        np.savez_compressed(d / 'cameras.npz', viewmats=np.array(vms, np.float32), Ks=np.array(Ks, np.float32))
        (d / 'views.json').write_text(json.dumps({'size': size, 'source': src_tag, 'views': meta}, indent=1) + '\n')
        np.savez_compressed(d / 'init_points.npz', points=init_pts, colors=init_cols, spacing=spacing)

    (jit_dir / 'jitter_manifest.json').write_text(json.dumps({'size': size, 'warp_px': scaled_warp, 'views': jit_log}, indent=1) + '\n')
    summary = {
        'out': str(out),
        'source': source_label,
        'size': size,
        'train_views': len(tr_meta),
        'check_views': len(ck_meta),
        'scaffold_verts': int(len(V_m)),
        'scaffold_tris': int(len(F)),
        'materials': [m['name'] for m in MATERIALS],
        'height_m': round(float(hi[1] - lo[1]), 4),
        'scale_units_per_m': round(float(scale), 4),
        'jitter_warp_px': round(float(scaled_warp), 3),
    }
    (out / 'gt/summary.json').write_text(json.dumps(summary, indent=1) + '\n')
    print(json.dumps(summary))


def main():
    # Strip Blender's own args before '--' when invoked via `blender -b -P ... -- ...`
    argv = sys.argv[sys.argv.index('--') + 1:] if '--' in sys.argv else sys.argv[1:]
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('out', type=Path)
    ap.add_argument('--glb', type=Path, help='use an existing rigged textured GLB (e.g. Parahuman export) instead of building in Blender')
    ap.add_argument('--source-label', default='', help='label recorded in summary.json (default: basename of --glb or procedural-blender)')
    ap.add_argument('--stage', choices=('all', 'mesh', 'render'), default='all')
    ap.add_argument('--size', type=int, default=1024, help='render resolution (square px; default 1024)')
    ap.add_argument('--ss', type=int, default=2, help='supersampling factor for Open3D GT renders')
    ap.add_argument('--warp-px', type=float, default=3.5, help='non-rigid warp amplitude at 1024px for jittered twin')
    ap.add_argument('--blender', default=shutil.which('blender') or 'blender')
    a = ap.parse_args(argv)

    src_label = a.source_label or (f'parahuman:{a.glb.stem}' if a.glb else 'procedural-blender')
    if a.stage == 'mesh':
        stage_mesh(a.out)
    elif a.stage == 'render':
        stage_render(a.out, size=a.size, ss=a.ss, warp_px=a.warp_px, source_label=src_label)
    else:
        out = a.out.resolve()
        if a.glb:
            scaf = out / '02-guide/scaffold/scaffold.glb'
            scaf.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(a.glb.resolve(), scaf)
            # Clear stale procedural albedo so embedded GLB textures take priority
            old_alb = out / 'gt/albedo.png'
            if old_alb.exists():
                old_alb.unlink()
        else:
            albedo_path = out / 'gt/albedo.png'
            build_albedo_atlas(albedo_path)
            cmd_mesh = [a.blender, '-b', '-P', str(Path(__file__).resolve()), '--', '--stage', 'mesh', str(out)]
            subprocess.run(cmd_mesh, check=True)
        o3d_py = str(DEFAULT_OPEN3D_PY) if DEFAULT_OPEN3D_PY.exists() else sys.executable
        cmd_ren = [o3d_py, str(Path(__file__).resolve()), str(out), '--stage', 'render',
                   '--source-label', src_label,
                   '--size', str(a.size), '--ss', str(a.ss), '--warp-px', str(a.warp_px)]
        subprocess.run(cmd_ren, check=True)


if __name__ == '__main__':
    main()
