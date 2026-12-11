#!/usr/bin/env python3
"""Isolated per-layer Nano Banana 3 texturing & zero-bleed layer composition.

Subcommands:
  garment  -- Paint a single isolated recipe garment (e.g. `garment.tunic`) from a character's
              `proxy.glb` using 1 NB3 2x2 clay-grid call grounded on a concept/style image,
              and bake it into a reusable canonical [0,1]^2 garment texture PNG + JSON.
  wardrobe -- Paint a standalone discrete 3D wardrobe mesh (`boots`, `pauldrons`, `bracers`,
              `belt`, `helmet`) using 1 NB3 2x2 clay-grid call grounded on a concept/style image,
              and write a reusable styled wardrobe GLB + JSON (or texture PNG).
  compose  -- Composite per-layer textures (isolated garment PNGs, procedural cloth PNGs,
              standalone wardrobe GLB textures, and existing base/face atlas) cleanly into
              each part's exact non-overlapping UV rect on `orbit/vdtm/texture.png` & `textured.glb`
              with ZERO cross-part bleeding.
"""
from __future__ import annotations

import argparse
import json
import os
import shutil
import struct
import subprocess
from pathlib import Path

import numpy as np
from PIL import Image
from scipy.ndimage import distance_transform_edt

import orbit_guide


VIEW_YAWS = [0.0, 90.0, 180.0, 270.0]


def _resolve_gemini_bin() -> str:
    p = shutil.which("gemini-api")
    if p:
        return p
    cand = Path.home() / ".local" / "bin" / "gemini-api"
    if cand.is_file():
        return str(cand)
    raise FileNotFoundError("gemini-api CLI not found on PATH or ~/.local/bin/gemini-api")


def _render_4view_clay_grid(
    pos: np.ndarray,
    nrm: np.ndarray,
    faces: np.ndarray,
    tile_sz: int = 1024,
) -> tuple[Image.Image, list[dict], list[np.ndarray], float, float]:
    """Render an isolated 2x2 studio clay grid (0°, 90°, 180°, 270°) for a single mesh/garment."""
    lo = pos.min(axis=0)
    hi = pos.max(axis=0)
    center = (lo + hi) * 0.5
    ext = hi - lo
    span = float(max(ext[0], ext[1], ext[2], 0.05))
    ortho_scale = span * 1.24
    dist = max(2.0, span * 3.5)
    # orbit_guide.rasterize_ortho stores z = (pos @ v_to_cam) - (target @ v_to_cam), higher = closer to camera
    z_min, z_max = -span * 1.2, span * 1.2

    clay_col = np.full((len(pos), 3), 0.78, dtype=np.float32)
    grid = Image.new("RGB", (tile_sz * 2, tile_sz * 2), (128, 128, 128))
    coords = [(0, 0), (tile_sz, 0), (0, tile_sz), (tile_sz, tile_sz)]
    cams: list[dict] = []
    masks: list[np.ndarray] = []

    for yaw, (ox, oy) in zip(VIEW_YAWS, coords):
        cam = orbit_guide.make_ortho_camera(center, ortho_scale, yaw, 0.0, dist)
        rgb, _, d16 = orbit_guide.rasterize_ortho(pos, nrm, clay_col, faces, cam, tile_sz, z_min, z_max, bg_rgb=(128, 128, 128))
        grid.paste(Image.fromarray(rgb, "RGB"), (ox, oy))
        cams.append(cam)
        masks.append(d16 > 0)
    return grid, cams, masks, z_min, z_max


def _call_nb3_paint(
    concept_path: Path,
    clay_grid_path: Path,
    out_painted_path: Path,
    prompt: str,
    style_refs: list[Path] | None = None,
    image_size: str = "2K",
) -> str:
    gemini = _resolve_gemini_bin()
    cmd = [
        gemini,
        "image",
        prompt,
        "--background", "transparent",
        "--aspect-ratio", "1:1",
        "--image-size", image_size,
        "--out", str(out_painted_path),
        "--output-format", "json",
        "--input", str(concept_path),
    ]
    for sr in (style_refs or []):
        cmd.extend(["--input", str(sr)])
    cmd.extend(["--input", str(clay_grid_path)])

    proc = subprocess.run(cmd, capture_output=True, text=True, check=False)
    if proc.returncode != 0:
        raise RuntimeError(f"gemini-api failed: {proc.stderr or proc.stdout}")
    resp = json.loads(proc.stdout)
    return str(resp.get("response_id", ""))


def _split_and_align_4views(
    painted_grid_path: Path,
    clay_masks: list[np.ndarray],
    tile_sz: int = 1024,
) -> tuple[list[np.ndarray], list[np.ndarray], list[float]]:
    """Split a 2x2 painted RGBA grid into 4 exact-aligned (H,W,3) RGB + (H,W) alpha arrays."""
    im = Image.open(painted_grid_path).convert("RGBA")
    if im.size != (tile_sz * 2, tile_sz * 2):
        im = im.resize((tile_sz * 2, tile_sz * 2), Image.LANCZOS)
    coords = [(0, 0), (tile_sz, 0), (0, tile_sz), (tile_sz, tile_sz)]
    rgbs: list[np.ndarray] = []
    alphas: list[np.ndarray] = []
    ious: list[float] = []

    for (ox, oy), cmask in zip(coords, clay_masks):
        tile = np.asarray(im.crop((ox, oy, ox + tile_sz, oy + tile_sz)))
        pmask = tile[:, :, 3] > 24
        # Sub-pixel / bbox alignment onto exact clay mask
        if pmask.any() and cmask.any():
            py, px = np.nonzero(pmask)
            cy, cx = np.nonzero(cmask)
            p_h = max(1, py.max() - py.min() + 1)
            c_h = max(1, cy.max() - cy.min() + 1)
            p_w = max(1, px.max() - px.min() + 1)
            c_w = max(1, cx.max() - cx.min() + 1)
            # Only shift/scale if noticeably offset (> 1.5px)
            dy = float(cy.mean() - py.mean())
            dx = float(cx.mean() - px.mean())
            scale = float(c_h) / float(p_h)
            if abs(dx) > 1.5 or abs(dy) > 1.5 or abs(scale - 1.0) > 0.015:
                crop = Image.fromarray(tile[py.min() : py.max() + 1, px.min() : px.max() + 1], "RGBA")
                nw = max(1, int(round(p_w * (c_w / p_w))))
                nh = max(1, int(round(c_h)))
                crop = crop.resize((nw, nh), Image.LANCZOS)
                canvas = Image.new("RGBA", (tile_sz, tile_sz), (0, 0, 0, 0))
                canvas.paste(crop, (int(cx.min()), int(cy.min())))
                tile = np.asarray(canvas)
                pmask = tile[:, :, 3] > 24

        inter = int((pmask & cmask).sum())
        union = int((pmask | cmask).sum())
        ious.append(round(inter / max(union, 1), 4))
        rgbs.append(tile[:, :, :3].astype(np.float32) / 255.0)
        alphas.append((tile[:, :, 3].astype(np.float32) / 255.0) * cmask.astype(np.float32))
    return rgbs, alphas, ious


def _bake_4view_to_uv(
    pos: np.ndarray,
    nrm: np.ndarray,
    uv: np.ndarray,
    faces: np.ndarray,
    cams: list[dict],
    rgbs: list[np.ndarray],
    alphas: list[np.ndarray],
    z_min: float,
    z_max: float,
    tex_size: int = 1024,
    blend_power: float = 16.0,
) -> tuple[np.ndarray, float]:
    """Orthographic 4-view visibility-tested projection onto canonical [0,1]^2 UVs."""
    tile_sz = rgbs[0].shape[0]
    # Pre-rasterize depth buffer per view for exact occlusion visibility testing
    clay_col = np.full((len(pos), 3), 0.5, dtype=np.float32)
    zbufs: list[np.ndarray] = []
    for cam in cams:
        _, _, d16 = orbit_guide.rasterize_ortho(pos, nrm, clay_col, faces, cam, tile_sz, z_min, z_max, bg_rgb=(0, 0, 0))
        zbufs.append(d16.astype(np.float32) / 65535.0 * (z_max - z_min) + z_min)

    # Rasterize world pos & normal into UV space.
    # For double-walled solidified shells (e.g., armor.cuirass) whose inner & outer walls share UVs,
    # prefer the outward-facing wall (higher radial alignment from mesh centroid) so inner walls
    # never overwrite outer-shell normals/positions.
    mesh_center = pos.mean(axis=0)
    uv_pos = np.zeros((tex_size, tex_size, 3), dtype=np.float32)
    uv_nrm = np.zeros((tex_size, tex_size, 3), dtype=np.float32)
    uv_valid = np.zeros((tex_size, tex_size), dtype=bool)
    uv_outward = np.full((tex_size, tex_size), -1e9, dtype=np.float32)
    px = uv[:, 0] * (tex_size - 1)
    py = uv[:, 1] * (tex_size - 1)

    for f in faces:
        i0, i1, i2 = int(f[0]), int(f[1]), int(f[2])
        x0, y0 = px[i0], py[i0]
        x1, y1 = px[i1], py[i1]
        x2, y2 = px[i2], py[i2]
        area = (x1 - x0) * (y2 - y0) - (y1 - y0) * (x2 - x0)
        if abs(area) < 1e-4:
            continue
        mx0 = max(0, int(np.floor(min(x0, x1, x2))))
        mx1 = min(tex_size - 1, int(np.ceil(max(x0, x1, x2))))
        my0 = max(0, int(np.floor(min(y0, y1, y2))))
        my1 = min(tex_size - 1, int(np.ceil(max(y0, y1, y2))))
        if mx1 < mx0 or my1 < my0:
            continue
        xs = np.arange(mx0, mx1 + 1, dtype=np.float32)[None, :]
        ys = np.arange(my0, my1 + 1, dtype=np.float32)[:, None]
        ia = 1.0 / area
        w0 = ((x1 - xs) * (y2 - ys) - (y1 - ys) * (x2 - xs)) * ia
        w1 = ((x2 - xs) * (y0 - ys) - (y2 - ys) * (x0 - xs)) * ia
        w2 = 1.0 - w0 - w1
        ins = (w0 >= -1e-3) & (w1 >= -1e-3) & (w2 >= -1e-3)
        if not np.any(ins):
            continue
        tri_c = (pos[i0] + pos[i1] + pos[i2]) / 3.0
        rad_v = tri_c - mesh_center
        rad_len = float(np.linalg.norm(rad_v)) + 1e-8
        tri_n = np.cross(pos[i1] - pos[i0], pos[i2] - pos[i0])
        tn_len = float(np.linalg.norm(tri_n)) + 1e-8
        out_score = float(np.dot(tri_n / tn_len, rad_v / rad_len))

        sub_out = uv_outward[my0 : my1 + 1, mx0 : mx1 + 1]
        win = ins & (out_score >= sub_out - 0.05)
        if not np.any(win):
            continue
        sub_out[win] = out_score
        uv_pos[my0 : my1 + 1, mx0 : mx1 + 1][win] = (
            w0[win, None] * pos[i0] + w1[win, None] * pos[i1] + w2[win, None] * pos[i2]
        )
        nn = w0[win, None] * nrm[i0] + w1[win, None] * nrm[i1] + w2[win, None] * nrm[i2]
        nn /= np.maximum(np.linalg.norm(nn, axis=1, keepdims=True), 1e-8)
        uv_nrm[my0 : my1 + 1, mx0 : mx1 + 1][win] = nn
        uv_valid[my0 : my1 + 1, mx0 : mx1 + 1][win] = True

    vy, vx = np.nonzero(uv_valid)
    P = uv_pos[vy, vx]
    N = uv_nrm[vy, vx]
    accum_rgb = np.zeros((len(vy), 3), dtype=np.float32)
    accum_w = np.zeros(len(vy), dtype=np.float32)

    eps_depth = max(0.012, (z_max - z_min) * 0.015)
    for cam, rgb, alpha, zbuf in zip(cams, rgbs, alphas, zbufs):
        loc = np.asarray(cam["location"], dtype=np.float32)
        tgt = np.asarray(cam["target"], dtype=np.float32)
        right = np.asarray(cam["right"], dtype=np.float32)
        up = np.asarray(cam["up"], dtype=np.float32)
        v_dir = np.asarray(cam["v_to_cam"], dtype=np.float32)
        ortho = float(cam["ortho_scale"])

        # Facing cosine
        ndotv = N @ v_dir
        vis = ndotv > 0.06
        if not np.any(vis):
            continue
        u_px = (((P[vis] @ right) - float(loc @ right)) / ortho + 0.5) * tile_sz - 0.5
        v_px = (0.5 - ((P[vis] @ up) - float(loc @ up)) / ortho) * tile_sz - 0.5
        pz = (P[vis] @ v_dir) - float(tgt @ v_dir)

        ix = np.clip(np.round(u_px).astype(np.int32), 0, tile_sz - 1)
        iy = np.clip(np.round(v_px).astype(np.int32), 0, tile_sz - 1)
        z_ref = zbuf[iy, ix]
        a_ref = alpha[iy, ix]
        # Higher pz = closer to camera (matching orbit_guide.rasterize_ortho)
        ok = (a_ref > 0.25) & (pz >= z_ref - eps_depth)
        if not np.any(ok):
            continue
        w = (ndotv[vis][ok] ** blend_power) * a_ref[ok]
        vis_idx = np.nonzero(vis)[0][ok]
        accum_rgb[vis_idx] += rgb[iy[ok], ix[ok]] * w[:, None]
        accum_w[vis_idx] += w

    out = np.zeros((tex_size, tex_size, 3), dtype=np.float32)
    seen = accum_w > 1e-6
    if np.any(seen):
        out[vy[seen], vx[seen]] = accum_rgb[seen] / accum_w[seen, None]

    # Nearest-neighbor fill for unseen crease/inner-seam texels + UV gutter dilation
    seen_mask = np.zeros((tex_size, tex_size), dtype=bool)
    seen_mask[vy[seen], vx[seen]] = True
    if seen_mask.any() and not seen_mask.all():
        _, indices = distance_transform_edt(~seen_mask, return_indices=True)
        out = np.where(seen_mask[:, :, None], out, out[indices[0], indices[1]])

    seen_pct = float(seen.mean()) if len(vy) > 0 else 0.0
    return np.clip(np.round(out * 255.0), 0, 255).astype(np.uint8), seen_pct


def _replace_glb_base_color_png(src_glb: Path, out_glb: Path, png_bytes: bytes) -> int:
    """Write a copy of a single-material GLB with its baseColorTexture replaced by `png_bytes`."""
    raw = src_glb.read_bytes()
    jlen = struct.unpack_from("<I", raw, 12)[0]
    doc = json.loads(raw[20 : 20 + jlen].decode("utf-8"))
    boff = 20 + jlen
    blen = struct.unpack_from("<I", raw, boff)[0]
    buf = bytearray(raw[boff + 8 : boff + 8 + blen])

    while len(buf) % 4:
        buf.append(0)
    img_off = len(buf)
    buf.extend(png_bytes)
    while len(buf) % 4:
        buf.append(0)

    bv_idx = len(doc.setdefault("bufferViews", []))
    doc["bufferViews"].append({"buffer": 0, "byteOffset": img_off, "byteLength": len(png_bytes)})
    img_idx = len(doc.setdefault("images", []))
    doc["images"].append({"bufferView": bv_idx, "mimeType": "image/png"})
    tex_idx = len(doc.setdefault("textures", []))
    tex_entry: dict = {"source": img_idx}
    if doc.get("samplers"):
        tex_entry["sampler"] = 0
    doc["textures"].append(tex_entry)

    mats = doc.setdefault("materials", [])
    if not mats:
        mats.append({"name": "Material", "pbrMetallicRoughness": {}})
    pbr = mats[0].setdefault("pbrMetallicRoughness", {})
    pbr["baseColorTexture"] = {"index": tex_idx}
    pbr.pop("baseColorFactor", None)

    doc["buffers"][0]["byteLength"] = len(buf)
    jbytes = json.dumps(doc, separators=(",", ":")).encode("utf-8")
    while len(jbytes) % 4:
        jbytes += b" "
    total = 12 + 8 + len(jbytes) + 8 + len(buf)
    out_glb.parent.mkdir(parents=True, exist_ok=True)
    out_glb.write_bytes(
        struct.pack("<4sII", b"glTF", 2, total)
        + struct.pack("<I4s", len(jbytes), b"JSON") + jbytes
        + struct.pack("<I4s", len(buf), b"BIN\x00") + bytes(buf)
    )
    return int(out_glb.stat().st_size)


def cmd_garment(args: argparse.Namespace) -> None:
    asset_dir = Path(args.asset_dir).resolve()
    parts_doc = json.loads((asset_dir / "orbit" / "vdtm" / "parametric_parts.json").read_text(encoding="utf-8"))
    mesh = orbit_guide.load_glb_full(asset_dir / "orbit" / "vdtm" / "proxy.glb")

    pr = next((p for p in parts_doc["part_ranges"] if p["name"] == args.part), None)
    if pr is None:
        raise ValueError(f"Part {args.part!r} not found in parametric_parts.json")

    vs, vc = int(pr["vertStart"]), int(pr["vertCount"])
    ts, tc = int(pr["triStart"]), int(pr["triCount"])
    g_pos = mesh["positions"][vs : vs + vc]
    g_nrm = mesh["normals"][vs : vs + vc]
    g_uv_atlas = mesh["uvs"][vs : vs + vc]
    g_faces = mesh["indices"][ts : ts + tc] - vs

    uv_rect = pr.get("uvRect", [0.0, 0.0, 1.0, 1.0])
    uv_src = pr.get("uvSource", [0.0, 0.0, 1.0, 1.0])
    u0, v0, u1, v1 = [float(x) for x in uv_rect]
    su0, sv0, su1, sv1 = [float(x) for x in uv_src]
    g_uv = np.empty_like(g_uv_atlas, dtype=np.float32)
    g_uv[:, 0] = np.clip((g_uv_atlas[:, 0] - u0) / max(u1 - u0, 1e-6), 0.0, 1.0) * (su1 - su0) + su0
    g_uv[:, 1] = np.clip((g_uv_atlas[:, 1] - v0) / max(v1 - v0, 1e-6), 0.0, 1.0) * (sv1 - sv0) + sv0

    work_dir = Path(args.work_dir).resolve() if args.work_dir else (asset_dir / "orbit" / "layers" / args.part.replace(".", "_"))
    work_dir.mkdir(parents=True, exist_ok=True)
    clay_grid, cams, clay_masks, z_min, z_max = _render_4view_clay_grid(g_pos, g_nrm, g_faces, tile_sz=1024)
    clay_path = work_dir / "clay_4view.png"
    clay_grid.save(clay_path)

    concept_path = Path(args.concept).resolve()
    style_refs = [Path(p).resolve() for p in args.style_ref] if args.style_ref else []
    clay_idx = 2 + len(style_refs)
    prompt = (
        f"Image 1 is the LOCKED CHARACTER CONCEPT AND ART STYLE GROUNDING. "
        f"Repaint the isolated 2x2 grid of four 3D grey clay garment views in Image {clay_idx} "
        f"(top-left Front 0°, top-right Right Side 90°, bottom-left Back 180°, bottom-right Left Side 270°) "
        f"with ONLY the {args.garment_desc} texture, colors, embroidery, and EXACT artistic rendering style from Image 1. "
        f"{args.prompt} "
        f"ISOLATED GARMENT RULE: paint 100% continuous garment fabric all the way to the exact hem, collar, and sleeve edges of Image {clay_idx} — "
        f"NEVER paint trousers, belts, armor, skin, arms, or pouches onto this garment! "
        f"STRICT GEOMETRY LOCK: preserve the exact 2x2 grid layout and keep EVERY pixel of all four silhouettes, folds, and edges 100% identical to Image {clay_idx}. "
        f"Even flat studio lighting, zero cast shadows, zero text, fully transparent background."
    )
    painted_path = work_dir / "painted_4view.png"
    if args.reuse_painted and painted_path.is_file():
        resp_id = "reused"
    else:
        resp_id = _call_nb3_paint(concept_path, clay_path, painted_path, prompt, style_refs=style_refs, image_size=args.image_size)
    rgbs, alphas, ious = _split_and_align_4views(painted_path, clay_masks, tile_sz=1024)
    tex_u8, seen_pct = _bake_4view_to_uv(g_pos, g_nrm, g_uv, g_faces, cams, rgbs, alphas, z_min, z_max, tex_size=args.tex_size)

    out_png = Path(args.out).resolve()
    out_png.parent.mkdir(parents=True, exist_ok=True)
    Image.fromarray(tex_u8, "RGB").save(out_png)
    print(json.dumps({
        "ok": True,
        "mode": "garment",
        "part": args.part,
        "out": str(out_png),
        "paintedGrid": str(painted_path),
        "responseId": resp_id,
        "ious": ious,
        "meanIou": round(float(np.mean(ious)), 4),
        "seenPct": round(seen_pct * 100.0, 2),
    }))


def cmd_wardrobe(args: argparse.Namespace) -> None:
    in_glb = Path(args.glb).resolve()
    mesh = orbit_guide.load_glb_full(in_glb)
    pos, nrm, uv, faces = mesh["positions"], mesh["normals"], mesh["uvs"], mesh["indices"]

    work_dir = Path(args.work_dir).resolve()
    work_dir.mkdir(parents=True, exist_ok=True)
    clay_grid, cams, clay_masks, z_min, z_max = _render_4view_clay_grid(pos, nrm, faces, tile_sz=1024)
    clay_path = work_dir / "clay_4view.png"
    clay_grid.save(clay_path)

    concept_path = Path(args.concept).resolve()
    style_refs = [Path(p).resolve() for p in args.style_ref] if args.style_ref else []
    clay_idx = 2 + len(style_refs)
    prompt = (
        f"Image 1 is the LOCKED CONCEPT AND ART STYLE GROUNDING. "
        f"Repaint the isolated 2x2 grid of four 3D grey clay equipment views in Image {clay_idx} "
        f"(top-left Front 0°, top-right Right Side 90°, bottom-left Back 180°, bottom-right Left Side 270°) "
        f"to match the exact material, colors, rivets/wear, and EXACT artistic rendering style (brushwork, pixel dithering, stepped shading) of the {args.item_desc} in Image 1. "
        f"{args.prompt} "
        f"STRICT GEOMETRY LOCK: preserve the exact 2x2 grid layout and keep EVERY pixel of all four silhouettes and 3D sculpted details 100% identical to Image {clay_idx}. "
        f"Even flat studio lighting, zero cast shadows, zero text, fully transparent background."
    )
    painted_path = work_dir / "painted_4view.png"
    if args.reuse_painted and painted_path.is_file():
        resp_id = "reused"
    else:
        resp_id = _call_nb3_paint(concept_path, clay_path, painted_path, prompt, style_refs=style_refs, image_size=args.image_size)
    rgbs, alphas, ious = _split_and_align_4views(painted_path, clay_masks, tile_sz=1024)
    tex_u8, seen_pct = _bake_4view_to_uv(pos, nrm, uv, faces, cams, rgbs, alphas, z_min, z_max, tex_size=args.tex_size)

    tex_path = work_dir / "baked_texture.png"
    Image.fromarray(tex_u8, "RGB").save(tex_path)
    out_glb = Path(args.out_glb).resolve()
    glb_bytes = _replace_glb_base_color_png(in_glb, out_glb, tex_path.read_bytes())
    print(json.dumps({
        "ok": True,
        "mode": "wardrobe",
        "inGlb": str(in_glb),
        "outGlb": str(out_glb),
        "texturePng": str(tex_path),
        "paintedGrid": str(painted_path),
        "responseId": resp_id,
        "ious": ious,
        "meanIou": round(float(np.mean(ious)), 4),
        "seenPct": round(seen_pct * 100.0, 2),
        "glbBytes": glb_bytes,
    }))


def _extract_glb_texture_image(glb_path: Path) -> Image.Image:
    raw = glb_path.read_bytes()
    jlen = struct.unpack_from("<I", raw, 12)[0]
    doc = json.loads(raw[20 : 20 + jlen].decode("utf-8"))
    boff = 20 + jlen
    blen = struct.unpack_from("<I", raw, boff)[0]
    bin_bytes = raw[boff + 8 : boff + 8 + blen]
    img_idx = 0
    mats = doc.get("materials") or []
    if mats:
        bct = mats[0].get("pbrMetallicRoughness", {}).get("baseColorTexture")
        if isinstance(bct, dict) and "index" in bct:
            ti = int(bct["index"])
            img_idx = int(doc["textures"][ti]["source"])
    img = doc["images"][img_idx]
    bv = doc["bufferViews"][int(img["bufferView"])]
    off = int(bv.get("byteOffset", 0))
    ln = int(bv["byteLength"])
    import io
    return Image.open(io.BytesIO(bin_bytes[off : off + ln])).convert("RGB")


def _strip_glb_parts(src_glb: Path, dst_glb: Path, parts_doc: dict, drop_names: set[str]) -> None:
    """Copy a proxy GLB to dst_glb, removing `drop_names` triangles and stripping proxy vertex colors (`COLOR_0`)
    so baked per-layer baseColorTexture colors render at pure sRGB without multiplying by flat proxy swatches."""
    raw = src_glb.read_bytes()
    jlen = struct.unpack_from("<I", raw, 12)[0]
    gltf = json.loads(raw[20 : 20 + jlen].decode("utf-8"))
    boff = 20 + jlen
    blen = struct.unpack_from("<I", raw, boff)[0]
    bin_bytes = raw[boff + 8 : boff + 8 + blen]
    # Strip COLOR_0 vertex colors on every primitive so flat proxy colors never tint layered textures
    for mesh in gltf.get("meshes", []):
        for p in mesh.get("primitives", []):
            p.get("attributes", {}).pop("COLOR_0", None)
    ranges_to_drop = []
    for pr in parts_doc.get("part_ranges", []):
        if pr.get("name") in drop_names:
            t0 = int(pr.get("triStart", pr.get("firstTri", 0)))
            ranges_to_drop.append((t0, t0 + int(pr["triCount"])))
    prim = gltf["meshes"][0]["primitives"][0]
    new_bin = bytearray(bin_bytes)
    if ranges_to_drop:
        idx_acc = gltf["accessors"][prim["indices"]]
        bv = gltf["bufferViews"][idx_acc["bufferView"]]
        off = int(bv.get("byteOffset", 0)) + int(idx_acc.get("byteOffset", 0))
        comp = int(idx_acc["componentType"])
        dtype = np.uint32 if comp == 5125 else np.uint16
        cnt = int(idx_acc["count"])
        idx_arr = np.frombuffer(bin_bytes, dtype=dtype, count=cnt, offset=off).reshape(-1, 3).copy()
        keep = np.ones(len(idx_arr), dtype=bool)
        for t0, t1 in ranges_to_drop:
            keep[max(0, t0):min(len(idx_arr), t1)] = False
        kept = idx_arr[keep].reshape(-1)
        kept_bytes = kept.tobytes()
        while len(new_bin) % 4:
            new_bin.append(0)
        new_bv_idx = len(gltf["bufferViews"])
        gltf["bufferViews"].append({
            "buffer": 0,
            "byteOffset": len(new_bin),
            "byteLength": len(kept_bytes),
            "target": 34963,
        })
        new_bin.extend(kept_bytes)
        while len(new_bin) % 4:
            new_bin.append(0)
        idx_acc["bufferView"] = new_bv_idx
        idx_acc["byteOffset"] = 0
        idx_acc["count"] = int(kept.size)
        gltf["buffers"][0]["byteLength"] = len(new_bin)
    jbytes = json.dumps(gltf, separators=(",", ":")).encode("utf-8")
    while len(jbytes) % 4:
        jbytes += b" "
    total = 12 + 8 + len(jbytes) + 8 + len(new_bin)
    dst_glb.parent.mkdir(parents=True, exist_ok=True)
    dst_glb.write_bytes(
        struct.pack("<4sII", b"glTF", 2, total)
        + struct.pack("<I4s", len(jbytes), b"JSON") + jbytes
        + struct.pack("<I4s", len(new_bin), b"BIN\x00") + bytes(new_bin)
    )


def cmd_compose(args: argparse.Namespace) -> None:
    asset_dir = Path(args.asset_dir).resolve()
    parts_doc = json.loads((asset_dir / "orbit" / "vdtm" / "parametric_parts.json").read_text(encoding="utf-8"))
    proxy_glb = asset_dir / "orbit" / "vdtm" / "proxy.glb"
    tex_png = asset_dir / "orbit" / "vdtm" / "texture.png"
    tex_glb = asset_dir / "orbit" / "vdtm" / "textured.glb"
    drop_names = {s.strip() for s in str(getattr(args, "drop_parts", "") or "").split(",") if s.strip()}

    if not tex_glb.is_file() or bool(getattr(args, "from_proxy", False)):
        if not proxy_glb.is_file():
            raise FileNotFoundError(f"proxy.glb not found at {proxy_glb}")
        _strip_glb_parts(proxy_glb, tex_glb, parts_doc, drop_names)

    base_tex = Path(args.base_texture).resolve() if getattr(args, "base_texture", "") else tex_png
    if base_tex.is_file():
        atlas = Image.open(base_tex).convert("RGB")
    else:
        atlas = Image.new("RGB", (2048, 2048), (128, 128, 128))
    aw, ah = atlas.size
    by_name = {pr["name"]: pr for pr in parts_doc["part_ranges"]}
    resample = Image.NEAREST if args.nearest else Image.LANCZOS
    applied: list[str] = []

    # Ensure mouth.interior tile is deep dark matte maroon-black if present
    mi_pr = by_name.get("mouth.interior")
    if mi_pr is not None:
        mu0, mv0, mu1, mv1 = [float(x) for x in mi_pr["uvRect"]]
        atlas.paste(
            Image.new("RGB", (max(1, int(round((mu1 - mu0) * aw))), max(1, int(round((mv1 - mv0) * ah)))), (22, 6, 8)),
            (int(round(mu0 * aw)), int(round(mv0 * ah))),
        )

    for spec in args.layer:
        # Format: <part_name>=<png_or_glb_path>
        if "=" not in spec:
            raise ValueError(f"Expected --layer part=path, got {spec!r}")
        part_name, src_str = spec.split("=", 1)
        src_path = Path(src_str).resolve()
        if part_name not in by_name:
            raise ValueError(f"Part {part_name!r} not in parametric_parts.json")
        pr = by_name[part_name]
        u0, v0, u1, v1 = [float(x) for x in pr["uvRect"]]
        su0, sv0, su1, sv1 = [float(x) for x in pr.get("uvSource", [0.0, 0.0, 1.0, 1.0])]

        src_im = _extract_glb_texture_image(src_path) if src_path.suffix.lower() == ".glb" else Image.open(src_path).convert("RGB")

        if part_name == "garment.boots":
            # Boots map left + right mirrored into two side-by-side halves of uvRect
            mid_u = 0.5 * (u0 + u1)
            for ru0, ru1 in ((u0, mid_u - 0.002), (mid_u + 0.002, u1)):
                px0, py0 = int(round(ru0 * aw)), int(round(v0 * ah))
                px1, py1 = max(px0 + 1, int(round(ru1 * aw))), max(py0 + 1, int(round(v1 * ah)))
                atlas.paste(src_im.resize((px1 - px0, py1 - py0), resample), (px0, py0))
        else:
            cx0 = int(round(su0 * src_im.width))
            cy0 = int(round(sv0 * src_im.height))
            cx1 = max(cx0 + 1, int(round(su1 * src_im.width)))
            cy1 = max(cy0 + 1, int(round(sv1 * src_im.height)))
            cropped = src_im.crop((cx0, cy0, cx1, cy1))
            px0, py0 = int(round(u0 * aw)), int(round(v0 * ah))
            px1, py1 = max(px0 + 1, int(round(u1 * aw))), max(py0 + 1, int(round(v1 * ah)))
            atlas.paste(cropped.resize((px1 - px0, py1 - py0), resample), (px0, py0))
            # Also tint matching `<part>.cap` inner hem lining with a darkened shade of the parent fabric
            cap_pr = by_name.get(f"{part_name}.cap")
            if cap_pr is not None:
                cu0, cv0, cu1, cv1 = [float(x) for x in cap_pr["uvRect"]]
                cpx0, cpy0 = int(round(cu0 * aw)), int(round(cv0 * ah))
                cpx1, cpy1 = max(cpx0 + 1, int(round(cu1 * aw))), max(cpy0 + 1, int(round(cv1 * ah)))
                arr_c = np.asarray(cropped, dtype=np.float32)
                med = np.median(arr_c.reshape(-1, 3), axis=0) * 0.42
                fill_rgb = tuple(int(np.clip(round(v), 0, 255)) for v in med)
                atlas.paste(Image.new("RGB", (cpx1 - cpx0, cpy1 - cpy0), fill_rgb), (cpx0, cpy0))
                applied.append(f"{part_name}.cap")
        applied.append(part_name)

    atlas.save(tex_png)
    glb_bytes = _replace_glb_base_color_png(tex_glb, tex_glb, tex_png.read_bytes())
    print(json.dumps({"ok": True, "mode": "compose", "applied": applied, "texturePng": str(tex_png), "glbBytes": glb_bytes}))


def main() -> None:
    p = argparse.ArgumentParser(description="Isolated per-layer NB3 texturing & zero-bleed layer composition")
    sub = p.add_subparsers(dest="cmd", required=True)

    pg = sub.add_parser("garment")
    pg.add_argument("--asset-dir", required=True)
    pg.add_argument("--part", required=True)
    pg.add_argument("--garment-desc", required=True)
    pg.add_argument("--concept", required=True)
    pg.add_argument("--style-ref", action="append", default=[])
    pg.add_argument("--prompt", default="")
    pg.add_argument("--image-size", default="2K")
    pg.add_argument("--tex-size", type=int, default=1024)
    pg.add_argument("--work-dir", default="")
    pg.add_argument("--reuse-painted", action="store_true")
    pg.add_argument("--out", required=True)

    pw = sub.add_parser("wardrobe")
    pw.add_argument("--glb", required=True)
    pw.add_argument("--item-desc", required=True)
    pw.add_argument("--concept", required=True)
    pw.add_argument("--style-ref", action="append", default=[])
    pw.add_argument("--prompt", default="")
    pw.add_argument("--image-size", default="2K")
    pw.add_argument("--tex-size", type=int, default=1024)
    pw.add_argument("--work-dir", required=True)
    pw.add_argument("--reuse-painted", action="store_true")
    pw.add_argument("--out-glb", required=True)

    pc = sub.add_parser("compose")
    pc.add_argument("--asset-dir", required=True)
    pc.add_argument("--base-texture", default="", help="Optional base atlas PNG (e.g. orbit/skin/skin_texture.png)")
    pc.add_argument("--from-proxy", action="store_true", help="Initialize textured.glb fresh from orbit/vdtm/proxy.glb")
    pc.add_argument("--drop-parts", default="", help="Comma-separated part names to drop from proxy.glb (e.g. hair.eyebrows,hair.beard)")
    pc.add_argument("--layer", action="append", required=True, help="<part_name>=<png_or_glb_path>")
    pc.add_argument("--nearest", action="store_true")

    args = p.parse_args()
    if args.cmd == "garment":
        cmd_garment(args)
    elif args.cmd == "wardrobe":
        cmd_wardrobe(args)
    elif args.cmd == "compose":
        cmd_compose(args)


if __name__ == "__main__":
    main()
