"""Stage 3 multi-view UV texture baker for `@asset-studio/paracritter` creature bodies (#11912).

Strictly stateless, typed-I/O compute kernel reusing the calibrated orthographic projection,
UV G-buffer rasterizer, visibility depth check, view-gain normalization, harmonic inpainting,
SH1 delighting, and EDT gutter dilation from `orbit_guide.py` and `uv_texture_bake.py` —
without assuming a 14-bone human proxy layout.

Outputs straight RGBA8 sRGB PNG paint in glTF UV coordinates (v=0 top-left) ready to feed
directly into Workstream E's coat layers (`studio paracritter paint pattern/young/recolor`,
`CritterModel.setBasePaintPng`, and `<as-paracritter-editor>`).
"""
from __future__ import annotations

import argparse
import json
import math
import struct
import time
from pathlib import Path
from typing import Any

import numpy as np
from PIL import Image, ImageDraw

from orbit_guide import (
    build_contact_sheet,
    compute_vertex_normals,
    make_ortho_camera,
    rasterize_ortho,
)
from uv_texture_bake import (
    _rasterize_textured_ortho,
    accumulate_multiview_albedo,
    delight_sh1_per_part,
    dilate_rgb_with_mask,
    inpaint_unseen_per_part,
    linear_to_srgb,
    rasterize_uv_gbuffer,
)


def _quat_to_mat3(q: list[float]) -> np.ndarray:
    x, y, z, w = [float(v) for v in q]
    xx, yy, zz = x * x, y * y, z * z
    xy, xz, yz = x * y, x * z, y * z
    wx, wy, wz = w * x, w * y, w * z
    return np.array(
        [
            [1.0 - 2.0 * (yy + zz), 2.0 * (xy - wz), 2.0 * (xz + wy)],
            [2.0 * (xy + wz), 1.0 - 2.0 * (xx + zz), 2.0 * (yz - wx)],
            [2.0 * (xz - wy), 2.0 * (yz + wx), 1.0 - 2.0 * (xx + yy)],
        ],
        dtype=np.float64,
    )


def _node_local_matrix(node: dict[str, Any]) -> np.ndarray:
    if "matrix" in node:
        return np.asarray(node["matrix"], dtype=np.float64).reshape((4, 4), order="F")
    m = np.eye(4, dtype=np.float64)
    if "scale" in node:
        sx, sy, sz = [float(v) for v in node["scale"]]
        m = m @ np.diag([sx, sy, sz, 1.0])
    if "rotation" in node:
        r = np.eye(4, dtype=np.float64)
        r[:3, :3] = _quat_to_mat3(node["rotation"])
        m = r @ m
    if "translation" in node:
        t = np.eye(4, dtype=np.float64)
        t[:3, 3] = [float(v) for v in node["translation"]]
        m = t @ m
    return m


def _compute_world_matrices(doc: dict[str, Any]) -> list[np.ndarray]:
    nodes = doc.get("nodes", [])
    n = len(nodes)
    locals_m = [_node_local_matrix(nd) for nd in nodes]
    parent = [-1] * n
    for idx, nd in enumerate(nodes):
        for ch in nd.get("children", []):
            if 0 <= ch < n:
                parent[ch] = idx
    worlds: list[np.ndarray | None] = [None] * n

    def resolve(i: int) -> np.ndarray:
        if worlds[i] is not None:
            return worlds[i]  # type: ignore[return-value]
        if parent[i] >= 0:
            worlds[i] = resolve(parent[i]) @ locals_m[i]
        else:
            worlds[i] = locals_m[i]
        return worlds[i]  # type: ignore[return-value]

    for i in range(n):
        resolve(i)
    return [w if w is not None else np.eye(4) for w in worlds]


def load_creature_body_mesh(path: Path) -> dict[str, Any]:
    """Load the primary UV-mapped creature body mesh from any conformant or adopted GLB."""
    raw = path.read_bytes()
    if len(raw) < 20 or raw[:4] != b"glTF":
        raise ValueError(f"Not a valid GLB file: {path}")
    json_len = struct.unpack_from("<I", raw, 12)[0]
    doc = json.loads(raw[20 : 20 + json_len].decode("utf-8"))
    bin_off = 20 + json_len
    bin_chunk = b""
    if bin_off + 8 <= len(raw):
        bin_len = struct.unpack_from("<I", raw, bin_off)[0]
        bin_chunk = raw[bin_off + 8 : bin_off + 8 + bin_len]

    comp_map = {
        5120: np.int8,
        5121: np.uint8,
        5122: np.int16,
        5123: np.uint16,
        5125: np.uint32,
        5126: np.float32,
    }
    type_dims = {"SCALAR": 1, "VEC2": 2, "VEC3": 3, "VEC4": 4}

    def read_acc(idx: int) -> np.ndarray:
        acc = doc["accessors"][idx]
        bv = doc["bufferViews"][acc["bufferView"]]
        offset = bv.get("byteOffset", 0) + acc.get("byteOffset", 0)
        count = acc["count"]
        dt = np.dtype(comp_map[acc["componentType"]])
        dims = type_dims[acc["type"]]
        stride = bv.get("byteStride", 0)
        elem_bytes = dt.itemsize * dims
        if stride and stride != elem_bytes:
            out = np.empty((count, dims), dtype=dt)
            for i in range(count):
                o = offset + i * stride
                out[i] = np.frombuffer(bin_chunk, dtype=dt, count=dims, offset=o)
            return out if dims > 1 else out[:, 0]
        arr = np.frombuffer(bin_chunk, dtype=dt, count=count * dims, offset=offset).copy()
        return arr.reshape((count, dims)) if dims > 1 else arr

    worlds = _compute_world_matrices(doc)
    mesh_node_world: dict[int, tuple[str, np.ndarray]] = {}
    for ni, nd in enumerate(doc.get("nodes", [])):
        if "mesh" in nd:
            mi = int(nd["mesh"])
            # Skinned meshes in glTF ignore ancestor node transforms per spec; use identity if skinned.
            w = np.eye(4, dtype=np.float64) if "skin" in nd else worlds[ni]
            mesh_node_world[mi] = (str(nd.get("name", "")), w)

    best_score = -1
    best_mesh: dict[str, Any] | None = None
    materials = doc.get("materials", [])
    for mi, mesh in enumerate(doc.get("meshes", [])):
        mesh_name = str(mesh.get("name", "") or "")
        node_name, world_m = mesh_node_world.get(mi, (mesh_name, np.eye(4)))
        effective_name = node_name or mesh_name
        is_body_named = effective_name.lower() in ("body.skin", "body", "skin") or "body" in effective_name.lower()
        for pi, prim in enumerate(mesh.get("primitives", [])):
            attrs = prim.get("attributes", {})
            if "POSITION" not in attrs or "TEXCOORD_0" not in attrs:
                continue
            pos = read_acc(attrs["POSITION"]).astype(np.float32)
            idx = (
                read_acc(prim["indices"]).astype(np.int32).reshape(-1, 3)
                if "indices" in prim
                else np.arange(len(pos), dtype=np.int32).reshape(-1, 3)
            )
            score = len(idx) + (1_000_000 if is_body_named else 0)
            if score <= best_score:
                continue
            best_score = score
            rot_m = world_m[:3, :3]
            pos_w = (pos.astype(np.float64) @ rot_m.T + world_m[:3, 3]).astype(np.float32)
            if "NORMAL" in attrs:
                norm = read_acc(attrs["NORMAL"]).astype(np.float32)
                inv_t = np.linalg.inv(rot_m).T if abs(np.linalg.det(rot_m)) > 1e-8 else np.eye(3)
                norm_w = (norm.astype(np.float64) @ inv_t.T).astype(np.float32)
                ln = np.linalg.norm(norm_w, axis=1, keepdims=True)
                norm_w = norm_w / np.maximum(ln, 1e-8)
            else:
                norm_w = compute_vertex_normals(pos_w, idx)
            if "COLOR_0" in attrs:
                col = read_acc(attrs["COLOR_0"]).astype(np.float32)
                if col.max() > 1.5:
                    col = col / 255.0
                col = col[:, :3]
            else:
                col = np.full((len(pos_w), 3), 0.72, dtype=np.float32)
            uvs = read_acc(attrs["TEXCOORD_0"]).astype(np.float32)
            raw_mat_idx = prim.get("material", None)
            mat_idx = int(raw_mat_idx) if isinstance(raw_mat_idx, (int, float)) else -1
            mat_name = ""
            if 0 <= mat_idx < len(materials) and isinstance(materials[mat_idx], dict):
                mat_name = str(materials[mat_idx].get("name", "") or "")
            best_mesh = {
                "name": node_name or f"mesh_{mi}",
                "meshIndex": mi,
                "primitiveIndex": pi,
                "materialIndex": mat_idx,
                "materialName": mat_name,
                "positions": pos_w,
                "normals": norm_w,
                "colors": col,
                "indices": idx,
                "uvs": uvs,
            }

    if best_mesh is None:
        raise ValueError(f"GLB {path} contains no UV-mapped triangle primitive (POSITION + TEXCOORD_0)")
    return best_mesh


def compute_creature_ortho_framing(positions: np.ndarray, margin: float = 1.18) -> tuple[np.ndarray, float]:
    """Compute tight orthographic target and scale for any creature aspect ratio (quadruped, avian, serpent)."""
    bmin = positions.min(axis=0)
    bmax = positions.max(axis=0)
    center = 0.5 * (bmin + bmax)
    ext = bmax - bmin
    # Use full bounding sphere diameter so elongated quadrupeds never clip at side or 3/4 angles
    radius = float(np.linalg.norm(ext) * 0.5)
    ortho_scale = max(0.35, radius * 2.0 * margin)
    return center.astype(np.float64), ortho_scale


def render_creature_guide(
    glb_path: Path,
    guide_dir: Path,
    num_views: int = 8,
    view_size: int = 512,
    pitch_deg: float = 8.0,
) -> dict[str, Any]:
    """Render calibrated orthographic multi-view turnaround + 16-bit depth buffers for a creature GLB."""
    mesh = load_creature_body_mesh(glb_path)
    pos, norm, col, faces = mesh["positions"], mesh["normals"], mesh["colors"], mesh["indices"]
    target, ortho_scale = compute_creature_ortho_framing(pos)

    shaded_dir = guide_dir / "views"
    depth16_dir = guide_dir / "depth16"
    shaded_dir.mkdir(parents=True, exist_ok=True)
    depth16_dir.mkdir(parents=True, exist_ok=True)

    # Compute global symmetric depth range [-r, +r] around target across all views
    dist = max(4.0, ortho_scale * 2.5)
    cams = [
        make_ortho_camera(target, ortho_scale, (360.0 * i) / num_views, pitch_deg, dist=dist)
        for i in range(num_views)
    ]
    max_r = float(np.linalg.norm(pos.astype(np.float64) - target[None, :], axis=1).max())
    z_min = -max(0.25, max_r * 1.08)
    z_max = max(0.25, max_r * 1.08)

    cam_entries: list[dict[str, Any]] = []
    view_entries: list[dict[str, Any]] = []
    view_paths: list[Path] = []
    for i, cam in enumerate(cams):
        rgb, _d8, d16 = rasterize_ortho(
            pos,
            norm,
            col,
            faces,
            cam,
            size=view_size,
            z_min=z_min,
            z_max=z_max,
            bg_rgb=(0, 0, 0),
        )
        hit = d16 > 0
        rgba = np.zeros((view_size, view_size, 4), dtype=np.uint8)
        rgba[:, :, :3] = rgb
        rgba[:, :, 3] = np.where(hit, 255, 0).astype(np.uint8)
        v_rel = f"views/v_{i:03d}.png"
        d_rel = f"depth16/d_{i:03d}.png"
        Image.fromarray(rgba, mode="RGBA").save(guide_dir / v_rel)
        Image.fromarray(d16, mode="I;16").save(guide_dir / d_rel)

        cam_entries.append({**cam, "frame": i, "depth16_file": d_rel})
        view_entries.append({"frame": i, "file": v_rel, "yaw_deg": cam["yaw_deg"], "pitch_deg": cam["pitch_deg"]})
        view_paths.append(guide_dir / v_rel)

    guide_doc = {
        "schema": "paracritter-orbit-guide/1",
        "glb": str(glb_path),
        "meshName": mesh["name"],
        "size": view_size,
        "ortho_scale": ortho_scale,
        "target": target.tolist(),
        "z_min": z_min,
        "z_max": z_max,
        "cameras": cam_entries,
    }
    bank_doc = {
        "schema": "paracritter-orbit-bank/1",
        "generator": "paracritter-ortho-guide",
        "views": view_entries,
    }
    (guide_dir / "guide.json").write_text(json.dumps(guide_doc, indent=2) + "\n")
    (guide_dir / "manifest.json").write_text(json.dumps(bank_doc, indent=2) + "\n")
    build_contact_sheet(view_paths, guide_dir / "contact_sheet.png", thumb=256, cols=min(4, num_views))
    return {
        "ok": True,
        "guideDir": str(guide_dir),
        "views": num_views,
        "viewSize": view_size,
        "orthoScale": round(ortho_scale, 4),
    }


def _ensure_depth16_for_guide(
    mesh: dict[str, Any],
    guide: dict[str, Any],
    guide_dir: Path,
) -> dict[str, Any]:
    """Ensure every camera in `guide.json` has a valid 16-bit rest-depth PNG on disk."""
    missing = False
    for cam in guide.get("cameras", []):
        fi = int(cam["frame"])
        d_rel = cam.get("depth16_file") or cam.get("depth16") or f"depth16/d_{fi:03d}.png"
        if not (guide_dir / d_rel).is_file():
            missing = True
            break
    if not missing and "z_min" in guide and "z_max" in guide:
        return guide

    pos, norm, col, faces = mesh["positions"], mesh["normals"], mesh["colors"], mesh["indices"]
    view_size = int(guide.get("size", 512))
    depth_dir = guide_dir / "depth16"
    depth_dir.mkdir(parents=True, exist_ok=True)
    target = np.asarray(guide.get("target", pos.mean(axis=0).tolist()), dtype=np.float64)
    max_r = float(np.linalg.norm(pos.astype(np.float64) - target[None, :], axis=1).max())
    z_min = float(guide.get("z_min", -max(0.25, max_r * 1.08)))
    z_max = float(guide.get("z_max", max(0.25, max_r * 1.08)))
    for cam in guide["cameras"]:
        fi = int(cam["frame"])
        _rgb, _d8, d16 = rasterize_ortho(
            pos, norm, col, faces, cam, size=view_size, z_min=z_min, z_max=z_max, bg_rgb=(0, 0, 0)
        )
        Image.fromarray(d16, mode="I;16").save(depth_dir / f"d_{fi:03d}.png")
    patched = dict(guide)
    patched["z_min"] = z_min
    patched["z_max"] = z_max
    return patched


def bake_creature_stage3_paint(
    glb_path: Path,
    views_dir: Path,
    out_paint: Path,
    guide_dir: Path | None = None,
    tex_size: int = 512,
    delight_strength: float = 0.65,
    erode_px: int = 2,
    blend_power: float = 12.0,
    proof_out: Path | None = None,
) -> dict[str, Any]:
    """Bake calibrated multi-view creature paintings onto the creature's canonical UV atlas."""
    t0 = time.perf_counter()
    mesh = load_creature_body_mesh(glb_path)
    pos, norm, col, faces, uvs = (
        mesh["positions"],
        mesh["normals"],
        mesh["colors"],
        mesh["indices"],
        mesh["uvs"],
    )

    g_dir = guide_dir if guide_dir is not None else views_dir
    guide_path = g_dir / "guide.json"
    bank_path = views_dir / "manifest.json"
    if not guide_path.is_file():
        raise FileNotFoundError(f"Missing guide.json in {g_dir}")
    if not bank_path.is_file():
        raise FileNotFoundError(f"Missing manifest.json in {views_dir}")

    guide = _ensure_depth16_for_guide(mesh, json.loads(guide_path.read_text()), g_dir)
    bank = json.loads(bank_path.read_text())

    tri_part_idx = np.zeros((len(faces),), dtype=np.int16)
    world_pos, world_nrm, part_map, valid = rasterize_uv_gbuffer(
        pos, norm, uvs, faces, tri_part_idx, size=tex_size
    )

    lin_atlas, seen_mask = accumulate_multiview_albedo(
        world_pos=world_pos,
        world_nrm=world_nrm,
        valid=valid,
        guide=guide,
        bank=bank,
        guide_dir=g_dir,
        bank_dir=views_dir,
        erode_px=erode_px,
        blend_power=blend_power,
        face_blend_power=blend_power,
        head_y=None,
    )

    part_ranges = [{"name": mesh["name"], "vertStart": 0, "vertCount": len(pos)}]
    lin_filled, _ao = inpaint_unseen_per_part(
        lin_atlas, seen_mask, valid, part_map, part_ranges, col
    )
    if delight_strength > 0.0:
        lin_delit, delight_meta = delight_sh1_per_part(
            lin_filled, world_nrm, seen_mask, valid, part_map, strength=delight_strength
        )
    else:
        lin_delit = lin_filled
        delight_meta = {"strength": 0.0}

    srgb = np.clip(linear_to_srgb(lin_delit), 0.0, 1.0)
    rgb_u8 = np.clip(np.round(srgb * 255.0), 0, 255).astype(np.uint8)
    dilated_rgb = dilate_rgb_with_mask(rgb_u8, valid, max_radius=max(12, tex_size // 24))

    rgba_out = np.empty((tex_size, tex_size, 4), dtype=np.uint8)
    rgba_out[:, :, :3] = dilated_rgb
    rgba_out[:, :, 3] = 255

    out_paint.parent.mkdir(parents=True, exist_ok=True)
    Image.fromarray(rgba_out, mode="RGBA").save(out_paint)

    if proof_out is not None:
        proof_out.parent.mkdir(parents=True, exist_ok=True)
        target, ortho_scale = compute_creature_ortho_framing(pos, margin=1.12)
        dist = max(4.0, ortho_scale * 2.5)
        tile = 384
        panels: list[tuple[str, Image.Image]] = [
            ("UV Paint Atlas", Image.fromarray(dilated_rgb, mode="RGB").resize((tile, tile), Image.Resampling.BILINEAR)),
        ]
        for label, yaw, pitch in (
            ("Side (90°)", 90.0, 6.0),
            ("3/4 Front (42°)", 42.0, 14.0),
            ("Front (0°)", 0.0, 8.0),
            ("3/4 Back (222°)", 222.0, 14.0),
        ):
            cam = make_ortho_camera(target, ortho_scale, yaw, pitch, dist=dist)
            ren = _rasterize_textured_ortho(pos, norm, uvs, faces, dilated_rgb, cam, size=tile)
            panels.append((label, Image.fromarray(ren, mode="RGB")))
        sheet = Image.new("RGB", (tile * len(panels), tile + 30), (24, 28, 36))
        draw = ImageDraw.Draw(sheet)
        for idx_p, (lbl, im) in enumerate(panels):
            x0 = idx_p * tile
            sheet.paste(im, (x0, 0))
            draw.text((x0 + 10, tile + 8), lbl, fill=(225, 232, 242))
        sheet.save(proof_out)

    valid_count = int(valid.sum())
    seen_count = int((valid & seen_mask).sum())
    atlas_fill = float(valid_count) / float(tex_size * tex_size)
    seen_ratio = float(seen_count) / float(max(valid_count, 1))
    elapsed = time.perf_counter() - t0

    return {
        "ok": True,
        "glb": str(glb_path),
        "viewsDir": str(views_dir),
        "outPaint": str(out_paint),
        **({"proofOut": str(proof_out)} if proof_out is not None else {}),
        "meshName": mesh["name"],
        "meshIndex": int(mesh.get("meshIndex", 0)),
        "primitiveIndex": int(mesh.get("primitiveIndex", 0)),
        "materialIndex": int(mesh.get("materialIndex", -1)),
        "materialName": str(mesh.get("materialName", "")),
        "width": tex_size,
        "height": tex_size,
        "format": "rgba8",
        "viewsUsed": len(bank.get("views", [])),
        "atlasFill": round(atlas_fill, 4),
        "seenCoverage": round(seen_ratio, 4),
        "delight": delight_meta,
        "elapsedS": round(elapsed, 3),
    }


def main() -> None:
    p = argparse.ArgumentParser(description="Stage 3 multi-view creature body UV texture baker (#11912)")
    p.add_argument("--glb", help="Path to creature GLB (conformant or adopted)")
    p.add_argument("--asset-dir", help="Pipeline asset directory mode (reads creature.glb + orbit/guide + orbit/bank)")
    p.add_argument("--render-guide", help="Optional directory to render calibrated orthographic creature guide views")
    p.add_argument("--views", type=int, default=8, help="Number of turnaround guide views (default 8)")
    p.add_argument("--view-size", type=int, default=512, help="Guide view resolution (default 512)")
    p.add_argument("--views-dir", help="Directory containing calibrated multi-view manifest.json + views/")
    p.add_argument("--guide-dir", help="Optional directory containing guide.json + depth16/ (defaults to --views-dir)")
    p.add_argument("--out", help="Output RGBA8 PNG paint path (ready for Workstream E coat layers)")
    p.add_argument("--proof-out", help="Optional 5-panel visual proof PNG path")
    p.add_argument("--size", type=int, default=512, help="Baked UV paint resolution (default 512)")
    p.add_argument("--delight", type=float, default=0.65, help="SH1 directional delighting strength [0..1]")
    p.add_argument("--erode-px", type=int, default=2, help="Silhouette rim erosion pixels (default 2)")
    p.add_argument("--blend-power", type=float, default=12.0, help="Multi-view facing blend sharpness (default 12)")
    args = p.parse_args()

    if args.asset_dir:
        asset_dir = Path(args.asset_dir)
        glb_path = (
            Path(args.glb)
            if args.glb
            else next(
                (
                    cand
                    for cand in (
                        asset_dir / "creature.glb",
                        asset_dir / "orbit" / "vdtm" / "proxy.glb",
                        *sorted(asset_dir.glob("*.glb")),
                    )
                    if cand.is_file()
                ),
                asset_dir / "creature.glb",
            )
        )
        guide_dir = Path(args.guide_dir) if args.guide_dir else (asset_dir / "orbit" / "guide")
        views_dir = Path(args.views_dir) if args.views_dir else (asset_dir / "orbit" / "bank")
        out_paint = Path(args.out) if args.out else (asset_dir / "orbit" / "vdtm" / "creature_paint.png")
        proof_out = Path(args.proof_out) if args.proof_out else (asset_dir / "orbit" / "vdtm" / "creature_paint_proof.png")
        res = bake_creature_stage3_paint(
            glb_path=glb_path,
            views_dir=views_dir,
            out_paint=out_paint,
            guide_dir=guide_dir,
            tex_size=args.size,
            delight_strength=args.delight,
            erode_px=args.erode_px,
            blend_power=args.blend_power,
            proof_out=proof_out,
        )
        print(json.dumps(res))
        return

    if not args.glb:
        raise SystemExit("critter_texture_bake.py requires --glb or --asset-dir")
    glb_path = Path(args.glb)

    if args.render_guide:
        res = render_creature_guide(
            glb_path=glb_path,
            guide_dir=Path(args.render_guide),
            num_views=args.views,
            view_size=args.view_size,
        )
        if not args.views_dir and not args.out:
            print(json.dumps(res))
            return

    if not args.views_dir or not args.out:
        raise SystemExit("Baking requires --views-dir and --out (or --render-guide alone)")

    res = bake_creature_stage3_paint(
        glb_path=glb_path,
        views_dir=Path(args.views_dir),
        out_paint=Path(args.out),
        guide_dir=Path(args.guide_dir) if args.guide_dir else None,
        tex_size=args.size,
        delight_strength=args.delight,
        erode_px=args.erode_px,
        blend_power=args.blend_power,
        proof_out=Path(args.proof_out) if args.proof_out else None,
    )
    print(json.dumps(res))


if __name__ == "__main__":
    main()
