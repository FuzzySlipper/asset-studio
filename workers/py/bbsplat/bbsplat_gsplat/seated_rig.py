#!/usr/bin/env python3
"""Export a seated/clutter/prop-coupled Selective Hybrid character (e.g. seated scholar
reading a book on a stool, lute player on a bench, blacksmith at an anvil) as either:

  - `seated-idle` (default): lightweight 3-bone hierarchical rig (`Root` -> `Torso` -> `Head`)
    with smoothstep anatomical weighting (bolting the stool/legs/prop base rigidly to the
    floor while giving the upper body a gentle 8s breathing rise/sway and the head/hair/beard
    a calm reading scan/nod), driving BOTH the 2K 50K body mesh and the 3K BBSplat accents!
  - `static`: unrigged static 2K 50K body mesh + 3K BBSplat accents (for rigid props/statues).

Produces a standard Asset Studio Hub (`viewer-splat`) and engine-ready `.bbsplat.json` bundle:
  - `<stem>_core.glb`      glTF 2.0 body mesh (2K albedo, optional 3-bone skin + Seated-Idle clip)
  - `<stem>.bbbin`         BBSplat accent cards (skinned to the same 3 joints in `seated-idle` mode)
  - `<stem>_atlas.png`     Packed RGBA8 billboard texture atlas
  - `<stem>.bbsplat.json`  Live WebGL2 preview manifest
"""
from __future__ import annotations

import argparse
import json
import struct
from pathlib import Path
from typing import Dict, List, Optional, Tuple

import numpy as np

from .export_atlas import export_atlas, write_billboard_bin
from .rig_hybrid import _bake_to_scaffold_metres


def _smoothstep(edge0: float, edge1: float, x: np.ndarray) -> np.ndarray:
    t = np.clip((x - edge0) / max(edge1 - edge0, 1e-6), 0.0, 1.0)
    return t * t * (3.0 - 2.0 * t)


def _euler_xyz_to_quat(rx: float, ry: float, rz: float) -> np.ndarray:
    """Return unit quaternion [x, y, z, w] for intrinsic/extrinsic small Euler angles (rad)."""
    cx, sx = np.cos(rx * 0.5), np.sin(rx * 0.5)
    cy, sy = np.cos(ry * 0.5), np.sin(ry * 0.5)
    cz, sz = np.cos(rz * 0.5), np.sin(rz * 0.5)
    w = cx * cy * cz + sx * sy * sz
    x = sx * cy * cz - cx * sy * sz
    y = cx * sy * cz + sx * cy * sz
    z = cx * cy * sz - sx * sy * cz
    q = np.array([x, y, z, w], dtype=np.float32)
    q /= max(float(np.linalg.norm(q)), 1e-8)
    return q


def compute_seated_rig_layout(v_m: np.ndarray) -> dict:
    """Derive 3-bone (`Root`, `Torso`, `Head`) joint pivots from a seated character's 3D bounds."""
    y0 = float(v_m[:, 1].min())
    y1 = float(v_m[:, 1].max())
    h = max(y1 - y0, 1e-4)

    # Torso pivot sits around lower-rib / waist level (~46% of seated height)
    torso_band = v_m[(v_m[:, 1] >= y0 + 0.40 * h) & (v_m[:, 1] <= y0 + 0.56 * h)]
    z_torso = float(np.median(torso_band[:, 2])) if len(torso_band) >= 8 else float(np.median(v_m[:, 2]))
    x_torso = float(np.median(torso_band[:, 0])) if len(torso_band) >= 8 else 0.0

    # Head/neck pivot sits centered beneath the upper skull (~76% of seated height)
    head_band = v_m[v_m[:, 1] >= y0 + 0.78 * h]
    x_head = float(np.median(head_band[:, 0])) if len(head_band) >= 8 else x_torso
    z_head = float(np.median(head_band[:, 2])) if len(head_band) >= 8 else z_torso

    root_pos = np.array([0.0, y0, 0.0], dtype=np.float64)
    torso_pos = np.array([x_torso, y0 + 0.46 * h, z_torso], dtype=np.float64)
    head_pos = np.array([x_head, y0 + 0.76 * h, z_head], dtype=np.float64)
    return {
        "y0": y0,
        "height": h,
        "joint_names": ["Root", "Torso", "Head"],
        "positions": np.stack([root_pos, torso_pos, head_pos], axis=0),
    }


def compute_seated_weights(pts: np.ndarray, layout: dict) -> Tuple[np.ndarray, np.ndarray]:
    """Compute smoothstep 3-bone (`Root=0, Torso=1, Head=2`) weights for vertices or splats.

    - Below `0.40 h`: 100% `Root` (stool/barrel, boots, shins, thighs stay bolted to the floor).
    - `0.40 h .. 0.58 h`: smooth blend from `Root` -> `Torso` (lower robe/lap transitions cleanly).
    - `0.72 h .. 0.82 h` inside the head/beard radial envelope (`r_xz <= 0.28 h`): smooth blend
      from `Torso` -> `Head` so the skull, flowing hair, and beard follow head nods/scans while
      wide shoulder drapery remains smoothly attached to `Torso`.
    """
    y0 = float(layout["y0"])
    h = float(layout["height"])
    head_pos = layout["positions"][2]

    yn = (pts[:, 1].astype(np.float64) - y0) / max(h, 1e-6)
    w_upper = _smoothstep(0.40, 0.58, yn)

    # Head/beard radial envelope centered on the neck/head axis
    dx = pts[:, 0].astype(np.float64) - float(head_pos[0])
    dz = pts[:, 2].astype(np.float64) - float(head_pos[2])
    r_xz = np.hypot(dx, dz) / max(h, 1e-6)
    head_y = _smoothstep(0.71, 0.82, yn)
    head_r = 1.0 - _smoothstep(0.20, 0.32, r_xz)
    w_head = w_upper * head_y * head_r

    w_torso = np.clip(w_upper - w_head, 0.0, 1.0)
    w_root = np.clip(1.0 - w_torso - w_head, 0.0, 1.0)

    w_mat = np.stack([w_root, w_torso, w_head, np.zeros_like(w_root)], axis=1).astype(np.float32)
    w_sum = np.maximum(w_mat.sum(axis=1, keepdims=True), 1e-8)
    w_mat /= w_sum

    j_mat = np.tile(np.array([[0, 1, 2, 0]], dtype=np.uint16), (len(pts), 1))
    return j_mat, w_mat


def build_seated_idle_clips(layout: dict, duration_s: float = 8.0, fps: int = 30) -> List[dict]:
    """Generate seamless looping `Seated-Idle` (breathing + reading scan/nod) and `Rest` clips."""
    n_frames = int(round(duration_s * fps)) + 1
    times = np.linspace(0.0, duration_s, n_frames, dtype=np.float32)
    phase = 2.0 * np.pi * (times / duration_s)

    h = float(layout["height"])
    pos = layout["positions"]
    torso_local_t = (pos[1] - pos[0]).astype(np.float32)

    # Torso (node 1): 2 slow calm breaths per 8s loop + tiny lateral shift
    breath = 0.5 * (1.0 - np.cos(2.0 * phase))  # 0 -> 1 -> 0 smoothly twice per loop
    sway = np.sin(phase)
    torso_t = np.tile(torso_local_t[None, :], (n_frames, 1))
    torso_t[:, 1] += (0.0045 * h * breath).astype(np.float32)

    torso_q = np.zeros((n_frames, 4), dtype=np.float32)
    head_q = np.zeros((n_frames, 4), dtype=np.float32)
    for i in range(n_frames):
        th = float(phase[i])
        br = float(breath[i])
        sw = float(sway[i])
        # Gentle chest expansion pitch (-X leans subtly back on inhale) & tiny roll
        torso_rx = np.radians(-1.1 * br)
        torso_ry = np.radians(0.7 * sw)
        torso_rz = np.radians(0.45 * sw)
        torso_q[i] = _euler_xyz_to_quat(torso_rx, torso_ry, torso_rz)

        # Calm reading eye/head scan across book pages + occasional thoughtful nod
        head_yaw = np.radians(4.2 * np.sin(th) + 1.6 * np.sin(2.0 * th))
        head_pitch = np.radians(2.2 * np.sin(2.0 * th - 0.5) - 1.5 * np.sin(th))
        head_roll = np.radians(1.1 * np.sin(th + 0.6))
        head_q[i] = _euler_xyz_to_quat(head_pitch, head_yaw, head_roll)

    # Enforce shortest-arc hemisphere continuity
    for arr in (torso_q, head_q):
        for i in range(1, len(arr)):
            if float(np.dot(arr[i - 1], arr[i])) < 0.0:
                arr[i] = -arr[i]

    idle_clip = {
        "name": "Seated-Idle",
        "channels": [
            {"node": 1, "path": "translation", "times": times, "values": torso_t},
            {"node": 1, "path": "rotation", "times": times, "values": torso_q},
            {"node": 2, "path": "rotation", "times": times, "values": head_q},
        ],
    }

    # Viewer already supplies a built-in `Rest` option for bind pose, so emit only `Seated-Idle`.
    return [idle_clip]


def export_seated_selective_hybrid(
    body_dir: Path,
    accent_npz: Path,
    transform_json: Optional[Path],
    out_dir: Path,
    stem: str,
    display_name: str,
    *,
    static_only: bool = False,
) -> dict:
    """Export a seated-idle (3-bone) or static Selective Hybrid `.bbsplat.json` bundle."""
    out_dir.mkdir(parents=True, exist_ok=True)
    d = np.load(body_dir / "body_mesh.npz")
    v_m, n_m = _bake_to_scaffold_metres(d["body_V"], d["body_N"], transform_json)
    v_m = v_m.astype(np.float32)
    n_m = n_m.astype(np.float32)
    F = d["body_F"].astype(np.uint32)
    UV = d["body_UV"].astype(np.float32)
    tex_bytes = (body_dir / "body_albedo.png").read_bytes()

    layout = compute_seated_rig_layout(v_m)
    pos = layout["positions"]

    parts: List[bytes] = []
    buffer_views: List[dict] = []
    accessors: List[dict] = []
    offset = 0

    def add_view(data: bytes, target: Optional[int] = None) -> int:
        nonlocal offset
        pad = (4 - (len(data) % 4)) % 4
        idx = len(buffer_views)
        bv = {"buffer": 0, "byteOffset": offset, "byteLength": len(data)}
        if target is not None:
            bv["target"] = target
        buffer_views.append(bv)
        parts.append(data + b"\x00" * pad)
        offset += len(data) + pad
        return idx

    def add_acc(arr: np.ndarray, comp_type: int, acc_type: str, target=None, with_minmax: bool = False) -> int:
        bv_i = add_view(np.ascontiguousarray(arr).tobytes(), target=target)
        ac: dict = {"bufferView": bv_i, "componentType": comp_type, "count": int(arr.shape[0]), "type": acc_type}
        if with_minmax:
            ac["min"] = [float(arr.min())] if arr.ndim == 1 else [float(x) for x in arr.min(axis=0)]
            ac["max"] = [float(arr.max())] if arr.ndim == 1 else [float(x) for x in arr.max(axis=0)]
        idx = len(accessors)
        accessors.append(ac)
        return idx

    acc_pos = add_acc(v_m, 5126, "VEC3", target=34962, with_minmax=True)
    acc_nrm = add_acc(n_m, 5126, "VEC3", target=34962)
    acc_uv = add_acc(UV, 5126, "VEC2", target=34962)
    acc_idx = add_acc(F.reshape(-1), 5125, "SCALAR", target=34963)
    bv_img = add_view(tex_bytes, target=None)

    attrs: Dict[str, int] = {"POSITION": acc_pos, "NORMAL": acc_nrm, "TEXCOORD_0": acc_uv}
    skins: List[dict] = []
    animations: List[dict] = []
    clip_names: List[str] = []

    if static_only:
        nodes = [{"name": "selective_hybrid_body", "mesh": 0}]
        scene_nodes = [0]
    else:
        j_u16, w_f32 = compute_seated_weights(v_m, layout)
        attrs["JOINTS_0"] = add_acc(j_u16, 5123, "VEC4", target=34962)
        attrs["WEIGHTS_0"] = add_acc(w_f32, 5126, "VEC4", target=34962)

        # Column-major inverse bind matrices (pure translation -pos[k])
        ibms = []
        for k in range(3):
            M = np.eye(4, dtype=np.float32)
            M[:3, 3] = -pos[k].astype(np.float32)
            ibms.append(M.T)
        acc_ibm = add_acc(np.stack(ibms, axis=0), 5126, "MAT4")

        nodes = [
            {"name": "Root", "translation": [float(x) for x in pos[0]], "children": [1, 3]},
            {"name": "Torso", "translation": [float(x) for x in (pos[1] - pos[0])], "children": [2]},
            {"name": "Head", "translation": [float(x) for x in (pos[2] - pos[1])]},
            {"name": "selective_hybrid_body", "mesh": 0, "skin": 0},
        ]
        scene_nodes = [0]
        skins = [{"name": "SeatedIdle", "joints": [0, 1, 2], "inverseBindMatrices": acc_ibm, "skeleton": 0}]

        for clip in build_seated_idle_clips(layout):
            samplers, channels = [], []
            for ch in clip["channels"]:
                t_acc = add_acc(ch["times"].astype(np.float32), 5126, "SCALAR", with_minmax=True)
                v = ch["values"].astype(np.float32)
                v_type = "VEC4" if ch["path"] == "rotation" else "VEC3"
                v_acc = add_acc(v, 5126, v_type)
                s_idx = len(samplers)
                samplers.append({"input": t_acc, "output": v_acc, "interpolation": "LINEAR"})
                channels.append({"sampler": s_idx, "target": {"node": int(ch["node"]), "path": ch["path"]}})
            animations.append({"name": clip["name"], "samplers": samplers, "channels": channels})
            clip_names.append(clip["name"])

    bin_blob = b"".join(parts)
    gltf: dict = {
        "asset": {"version": "2.0", "generator": "asset-studio-seated-hybrid"},
        "scene": 0,
        "scenes": [{"name": "Scene", "nodes": scene_nodes}],
        "nodes": nodes,
        "meshes": [{
            "name": "selective_hybrid_body",
            "primitives": [{"attributes": attrs, "indices": acc_idx, "material": 0}],
        }],
        "materials": [{
            "name": "body_albedo",
            "pbrMetallicRoughness": {
                "baseColorTexture": {"index": 0},
                "metallicFactor": 0.0,
                "roughnessFactor": 0.88,
            },
            "doubleSided": True,
        }],
        "textures": [{"sampler": 0, "source": 0}],
        "samplers": [{"magFilter": 9729, "minFilter": 9987, "wrapS": 33071, "wrapT": 33071}],
        "images": [{"bufferView": bv_img, "mimeType": "image/png"}],
        "accessors": accessors,
        "bufferViews": buffer_views,
        "buffers": [{"byteLength": len(bin_blob)}],
    }
    if skins:
        gltf["skins"] = skins
    if animations:
        gltf["animations"] = animations

    jbytes = json.dumps(gltf, separators=(",", ":")).encode("utf-8")
    jbytes += b" " * ((4 - len(jbytes) % 4) % 4)
    bpad = b"\x00" * ((4 - len(bin_blob) % 4) % 4)
    bin_chunk = bin_blob + bpad
    total_len = 12 + 8 + len(jbytes) + 8 + len(bin_chunk)
    glb = (
        struct.pack("<4sII", b"glTF", 2, total_len)
        + struct.pack("<I4s", len(jbytes), b"JSON") + jbytes
        + struct.pack("<I4s", len(bin_chunk), b"BIN\x00") + bin_chunk
    )
    core_name = f"{stem}_core.glb"
    (out_dir / core_name).write_bytes(glb)

    # Export RGBA8 atlas + 3-bone seated-idle (or static) .bbbin accent cards
    tmp_bb = out_dir / "_bb_tmp"
    bb_meta = export_atlas(accent_npz, tmp_bb, scaffold_glb=None, transform_json=transform_json, save_f16=False)
    raw_bin = (tmp_bb / "billboards.bbbin").read_bytes()
    header = struct.unpack_from("<4s7I", raw_bin, 0)
    _magic, _ver, n_bb, tile_px, aw, ah, _flags, jlen = header
    from .export_atlas import BBBIN_DTYPE
    recs = np.frombuffer(raw_bin, dtype=BBBIN_DTYPE, count=n_bb, offset=32 + jlen)
    xyz_m = recs["xyz"].astype(np.float64)
    tu_m = recs["tu"].astype(np.float64)
    tv_m = recs["tv"].astype(np.float64)
    tile_xy = recs["tile_xy"].copy()

    body_bin_name = f"{stem}.bbbin"
    atlas_name = f"{stem}_atlas.png"
    if static_only:
        write_billboard_bin(
            out_dir / body_bin_name,
            xyz_m.astype(np.float32),
            tu_m.astype(np.float32),
            tv_m.astype(np.float32),
            tile_xy,
            tile_px=tile_px,
            atlas_wh=(aw, ah),
        )
    else:
        bb_j, bb_w = compute_seated_weights(xyz_m, layout)
        write_billboard_bin(
            out_dir / body_bin_name,
            xyz_m.astype(np.float32),
            tu_m.astype(np.float32),
            tv_m.astype(np.float32),
            tile_xy,
            tile_px=tile_px,
            atlas_wh=(aw, ah),
            bones=bb_j,
            weights=bb_w,
            joint_names=layout["joint_names"],
        )
    (tmp_bb / "atlas_rgba8.png").replace(out_dir / atlas_name)
    for leftover in tmp_bb.iterdir():
        leftover.unlink()
    tmp_bb.rmdir()

    manifest = {
        "format": "bbsplat-preview-v1",
        "name": display_name,
        "body": body_bin_name,
        "atlas": atlas_name,
        "tile_px": int(tile_px),
        "grid_wh": list(bb_meta["grid_wh"]),
        "core": core_name,
        "rigged": not static_only,
        "skeleton": "static" if static_only else "seated-idle-3",
        "joints": 0 if static_only else 3,
        "clips": clip_names,
    }
    manifest_name = f"{stem}.bbsplat.json"
    (out_dir / manifest_name).write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")

    return {
        "manifest": str(out_dir / manifest_name),
        "core_glb": str(out_dir / core_name),
        "bytes": len(glb),
        "skeleton": manifest["skeleton"],
        "joints": manifest["joints"],
        "clips": clip_names,
        "height_m": round(float(layout["height"]), 4),
        "billboards": {"num_billboards": int(n_bb), "skinned": not static_only},
    }


def main() -> None:
    ap = argparse.ArgumentParser(description="Export a seated-idle (3-bone) or static Selective Hybrid bundle")
    ap.add_argument("--body-dir", type=Path, required=True)
    ap.add_argument("--accent-npz", type=Path, required=True)
    ap.add_argument("--transform", type=Path, default=None)
    ap.add_argument("--out-dir", type=Path, required=True)
    ap.add_argument("--stem", default="character-seated")
    ap.add_argument("--name", default="Seated Selective Hybrid (3-Bone Idle)")
    ap.add_argument("--static", action="store_true", help="Export unrigged static bundle instead of 3-bone seated-idle")
    args = ap.parse_args()

    res = export_seated_selective_hybrid(
        body_dir=args.body_dir,
        accent_npz=args.accent_npz,
        transform_json=args.transform,
        out_dir=args.out_dir,
        stem=args.stem,
        display_name=args.name,
        static_only=args.static,
    )
    print(json.dumps(res, indent=2))


if __name__ == "__main__":
    main()
