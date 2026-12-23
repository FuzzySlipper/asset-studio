#!/usr/bin/env python3
"""Replace Meshy's hands inside a Parahuman-125 Selective Hybrid `_core.glb` with
anatomically exact 5-finger Parahuman donor hands (carrying native 15-bone finger skin
weights so `studio motion grip` can curl all 5 fingers tightly around any weapon!).

Workflow:
  1. Removes Meshy hand triangles distal to the wrist plane (tucked cleanly inside a
     wrist cuff/bracer or blended right at the wrist), while auto-sampling the character's
     real painted forearm/hand skin color from `_core.glb`'s embedded 2K albedo PNG.
  2. Extracts left and/or right 5-finger hands (`body.skin` distal to the wrist stub) from
     `parahuman_donor_rest.glb` (which shares the exact same 125-bone bind pose!).
  3. Paints a subtle, matte, curvature/cavity-shaded skin texture (metallic=0, roughness=0.85)
     matching the character's exact sampled arm skin tone (no plastic specular, seamless color!).
  4. Appends the 5-finger hand primitive(s) onto `meshes[0]` with exact native Parahuman
     `JOINTS_0` / `WEIGHTS_0` (re-indexed to `_core.glb`'s skin joints!).
"""
from __future__ import annotations

import argparse
import io
import json
import shutil
from pathlib import Path
from typing import Dict, List, Optional, Sequence, Tuple

import numpy as np
from PIL import Image

from bbsplat_gsplat.attach_weapon import _read_acc, _read_glb, _world_mats, _write_glb

_FINGER_PREFIXES = ("thumb_", "index_", "middle_", "ring_", "pinky_")


def _sample_skin_rgb_from_core(
    j: dict,
    b: bytes,
    V: np.ndarray,
    UV: np.ndarray,
    sample_mask: np.ndarray,
) -> np.ndarray:
    """Sample median skin RGB [0..255] from `_core.glb`'s primary albedo PNG at `sample_mask`."""
    img_idx = j["textures"][j["materials"][0]["pbrMetallicRoughness"]["baseColorTexture"]["index"]]["source"]
    imd = j["images"][img_idx]
    bv = j["bufferViews"][imd["bufferView"]]
    raw = b[bv.get("byteOffset", 0) : bv.get("byteOffset", 0) + bv["byteLength"]]
    im = np.asarray(Image.open(io.BytesIO(raw)).convert("RGB"), dtype=np.float32)
    H, W, _ = im.shape
    uvs = UV[sample_mask]
    if len(uvs) == 0:
        return np.array([212.0, 162.0, 134.0], dtype=np.float32)
    px = np.clip((uvs[:, 0] * W).astype(np.int32), 0, W - 1)
    py = np.clip((uvs[:, 1] * H).astype(np.int32), 0, H - 1)
    cols = im[py, px]
    # Filter out very dark shadow/cuff pixels (keep warm skin tones: R > G > B and luma > 90)
    luma = 0.299 * cols[:, 0] + 0.587 * cols[:, 1] + 0.114 * cols[:, 2]
    warm = (cols[:, 0] > cols[:, 1] + 8) & (cols[:, 1] > cols[:, 2] + 4) & (luma > 95) & (luma < 235)
    if warm.sum() >= 20:
        return np.median(cols[warm], axis=0).astype(np.float32)
    return np.median(cols, axis=0).astype(np.float32)


def _compute_hand_vertex_ao(V: np.ndarray, N: np.ndarray, F: np.ndarray) -> np.ndarray:
    """Fast local cavity/crease AO in [0.76, 1.04] so grafted fingers have natural crease depth."""
    n_v = len(V)
    # Accumulate neighbor positions via triangle edges
    e0 = np.concatenate([F[:, 0], F[:, 1], F[:, 2]])
    e1 = np.concatenate([F[:, 1], F[:, 2], F[:, 0]])
    nbr_sum = np.zeros((n_v, 3), dtype=np.float64)
    nbr_cnt = np.zeros(n_v, dtype=np.float64)
    np.add.at(nbr_sum, e0, V[e1])
    np.add.at(nbr_cnt, e0, 1.0)
    np.add.at(nbr_sum, e1, V[e0])
    np.add.at(nbr_cnt, e1, 1.0)
    nbr_mean = nbr_sum / np.maximum(nbr_cnt[:, None], 1.0)
    # Laplacian convexity along normal: concave creases (between fingers, palm lines) -> negative
    conv = np.sum((V - nbr_mean) * N, axis=1)
    # Scale gently: typical inter-finger crease is ~ -0.001..-0.003 m
    ao = np.clip(1.0 + conv * 90.0, 0.78, 1.04)
    # Smooth AO 2 iterations
    for _ in range(2):
        s = np.zeros(n_v, dtype=np.float64)
        np.add.at(s, e0, ao[e1])
        np.add.at(s, e1, ao[e0])
        ao = 0.5 * ao + 0.5 * (s / np.maximum(nbr_cnt, 1.0))
    return ao.astype(np.float32)


def _make_shaded_skin_png(base_rgb: np.ndarray) -> bytes:
    """Build a 256x256 vertical shade-ramp PNG keyed by U=0.5, V=shade in [0..1] (0.72x..1.08x),
    with warm subtle subsurface reddening in darker crevices (painterly RPG skin!)."""
    H, W = 256, 64
    t = np.linspace(0.0, 1.0, H, dtype=np.float32)[:, None, None]  # 0=dark crease, 1=lit highlight
    # Map t -> shade factor [0.70 .. 1.08]
    shade = 0.70 + 0.38 * t
    # Subtle warm subsurface shift in shadowed creases (slightly richer R, slightly lower B)
    warm_shift = (1.0 - t) * np.array([[[1.05, 0.94, 0.88]]], dtype=np.float32) + t * 1.0
    rgb = np.clip(base_rgb[None, None, :] * shade * warm_shift, 0, 255).astype(np.uint8)
    img = np.broadcast_to(rgb, (H, W, 3)).copy()
    buf = io.BytesIO()
    Image.fromarray(img, "RGB").save(buf, format="PNG")
    return buf.getvalue()


def graft_parahuman_hands(
    manifest_path: Path,
    donor_rest_glb: Path,
    out_dir: Path,
    stem: str,
    *,
    sides: Sequence[str] = ("l", "r"),
    wrist_cut_m: float = -0.006,
    stub_proximal_m: float = 0.022,
    hand_scale: float = 1.0,
    skin_rgb_override: Optional[Tuple[float, float, float]] = None,
    display_name: str = "",
) -> Path:
    out_dir.mkdir(parents=True, exist_ok=True)
    src_dir = manifest_path.parent
    man = json.loads(manifest_path.read_text())
    src_core = src_dir / man["core"]
    bb_key = "body" if "body" in man else "billboards"
    src_bb = src_dir / man[bb_key]
    src_atlas = src_dir / man["atlas"]

    shutil.copy2(src_bb, out_dir / f"{stem}.bbbin")
    shutil.copy2(src_atlas, out_dir / f"{stem}_atlas.png")
    out_man = dict(man)
    out_man["name"] = display_name or f"{man.get('name', stem)} (5-Finger Parahuman Hands)"
    out_man["core"] = f"{stem}_core.glb"
    out_man[bb_key] = f"{stem}.bbbin"
    out_man["atlas"] = f"{stem}_atlas.png"
    out_man_path = out_dir / f"{stem}.bbsplat.json"
    out_man_path.write_text(json.dumps(out_man, indent=2) + "\n")

    j, b = _read_glb(src_core)
    W_core = _world_mats(j)
    skin = j["skins"][0]
    jnames_core = [j["nodes"][ji].get("name", "") for ji in skin["joints"]]
    core_name_to_ji = {n: i for i, n in enumerate(jnames_core)}

    prim0 = j["meshes"][0]["primitives"][0]
    V_core = _read_acc(j, b, prim0["attributes"]["POSITION"]).astype(np.float64)
    UV_core = _read_acc(j, b, prim0["attributes"]["TEXCOORD_0"]).astype(np.float32)
    F_core = _read_acc(j, b, prim0["indices"]).astype(np.uint32).reshape(-1, 3)

    # 1. Remove Meshy hand triangles past wrist_cut_m on requested sides & sample skin RGB!
    drop_v = np.zeros(len(V_core), dtype=bool)
    sample_v = np.zeros(len(V_core), dtype=bool)
    for sfx in sides:
        hj = core_name_to_ji[f"hand_{sfx}"]
        fj = core_name_to_ji[f"lowerarm_{sfx}"]
        hp = W_core[skin["joints"][hj]][:3, 3]
        fp = W_core[skin["joints"][fj]][:3, 3]
        u = hp - fp
        u = u / max(float(np.linalg.norm(u)), 1e-6)
        rel = V_core - hp[None, :]
        along = rel @ u
        perp = np.linalg.norm(rel - along[:, None] * u[None, :], axis=1)
        in_hand = (along >= wrist_cut_m) & (along <= 0.24) & (perp <= 0.13)
        drop_v |= in_hand
        # Sample clean bare-skin hand vertices (palm/back of hand) to match skin tone!
        sample_v |= (along >= 0.015) & (along <= 0.12) & (perp <= 0.08)

    keep_f = ~drop_v[F_core].any(axis=1)
    F_kept = F_core[keep_f].reshape(-1).astype(np.uint32)
    removed_tris = int((~keep_f).sum())

    if skin_rgb_override is not None:
        skin_rgb = np.array(skin_rgb_override, dtype=np.float32)
    else:
        skin_rgb = _sample_skin_rgb_from_core(j, b, V_core, UV_core, sample_v)
    print(f"Graft hands: removed {removed_tris} Meshy hand tris, sampled skin RGB={skin_rgb.round(1).tolist()}")

    # 2. Extract donor 5-finger hands from parahuman_donor_rest.glb
    dj, db = _read_glb(donor_rest_glb)
    W_don = _world_mats(dj)
    dskin = dj["skins"][0]
    jnames_don = [dj["nodes"][ji].get("name", "") for ji in dskin["joints"]]
    don_to_core = np.array([core_name_to_ji.get(n, 0) for n in jnames_don], dtype=np.uint16)

    sn = next(nd for nd in dj["nodes"] if nd.get("name") == "body.skin")
    dpr = dj["meshes"][sn["mesh"]]["primitives"][0]
    Vd = _read_acc(dj, db, dpr["attributes"]["POSITION"]).astype(np.float64)
    Nd = _read_acc(dj, db, dpr["attributes"]["NORMAL"]).astype(np.float64)
    Fd = _read_acc(dj, db, dpr["indices"]).astype(np.uint32).reshape(-1, 3)
    J0d = _read_acc(dj, db, dpr["attributes"]["JOINTS_0"]).astype(np.int32)
    W0d = _read_acc(dj, db, dpr["attributes"]["WEIGHTS_0"]).astype(np.float32)
    if "JOINTS_1" in dpr["attributes"] and "WEIGHTS_1" in dpr["attributes"]:
        J1d = _read_acc(dj, db, dpr["attributes"]["JOINTS_1"]).astype(np.int32)
        W1d = _read_acc(dj, db, dpr["attributes"]["WEIGHTS_1"]).astype(np.float32)
        Jd_all = np.concatenate([J0d, J1d], axis=1)
        Wd_all = np.concatenate([W0d, W1d], axis=1)
    else:
        Jd_all, Wd_all = J0d, W0d

    bb = bytearray(b)

    def pad4():
        while len(bb) % 4:
            bb.append(0)

    def append_bv(data: bytes, target=None) -> int:
        pad4()
        off = len(bb)
        bb.extend(data)
        idx = len(j["bufferViews"])
        bv = {"buffer": 0, "byteOffset": off, "byteLength": len(data)}
        if target is not None:
            bv["target"] = target
        j["bufferViews"].append(bv)
        return idx

    def append_acc(arr: np.ndarray, ctype: int, atype: str, target=None, minmax: bool = False) -> int:
        bvi = append_bv(np.ascontiguousarray(arr).tobytes(), target=target)
        ac = {"bufferView": bvi, "componentType": ctype, "count": int(arr.shape[0]), "type": atype}
        if minmax:
            ac["min"] = [float(arr.min())] if arr.ndim == 1 else [float(x) for x in arr.min(axis=0)]
            ac["max"] = [float(arr.max())] if arr.ndim == 1 else [float(x) for x in arr.max(axis=0)]
        idx = len(j["accessors"])
        j["accessors"].append(ac)
        return idx

    # Replace prim0 indices with hand-clipped indices
    prim0["indices"] = append_acc(F_kept, 5125, "SCALAR", target=34963)

    # Create shaded skin material matching sampled skin_rgb
    skin_png = _make_shaded_skin_png(skin_rgb)
    skin_img_i = len(j["images"])
    j["images"].append({"bufferView": append_bv(skin_png), "mimeType": "image/png"})
    skin_tex_i = len(j["textures"])
    j["textures"].append({"source": skin_img_i, "sampler": 0})
    skin_mat_i = len(j["materials"])
    j["materials"].append({
        "name": "grafted_parahuman_hands_skin",
        "doubleSided": True,
        "pbrMetallicRoughness": {
            "baseColorTexture": {"index": skin_tex_i},
            "metallicFactor": 0.0,
            "roughnessFactor": 0.85,
        },
    })

    total_graft_tris = 0
    for sfx in sides:
        hj_d = jnames_don.index(f"hand_{sfx}")
        fj_d = jnames_don.index(f"lowerarm_{sfx}")
        hp_d = W_don[dskin["joints"][hj_d]][:3, 3]
        fp_d = W_don[dskin["joints"][fj_d]][:3, 3]
        u_d = hp_d - fp_d
        u_d = u_d / max(float(np.linalg.norm(u_d)), 1e-6)

        hj_c = core_name_to_ji[f"hand_{sfx}"]
        hp_c = W_core[skin["joints"][hj_c]][:3, 3]

        h_ids = [
            i for i, n in enumerate(jnames_don)
            if n == f"hand_{sfx}" or (n.endswith(f"_{sfx}") and any(n.startswith(p) for p in _FINGER_PREFIXES))
        ]
        # Select hand + fingers + short proximal wrist stub tucked neatly inside the cuff!
        rel_d = Vd - hp_d[None, :]
        along_d = rel_d @ u_d
        perp_d = np.linalg.norm(rel_d - along_d[:, None] * u_d[None, :], axis=1)
        is_hw = (np.isin(Jd_all, h_ids) * Wd_all).sum(axis=1) > 0.01
        is_stub = (along_d >= -stub_proximal_m) & (along_d <= 0.03) & (perp_d <= 0.055)
        keep_vd = is_hw | is_stub
        keep_fd = keep_vd[Fd].all(axis=1)
        sub_F = Fd[keep_fd]
        used_v, inv_f = np.unique(sub_F.reshape(-1), return_inverse=True)
        sub_F_local = inv_f.reshape(-1, 3).astype(np.uint32)

        sub_V = Vd[used_v].copy()
        # Gently taper the hidden proximal wrist stub radially inward (along < 0.0) so it seats
        # cleanly inside tight bracers/sleeves without EVER poking through the cuff wall!
        sub_rel = sub_V - hp_d[None, :]
        sub_along = sub_rel @ u_d
        t_stub = np.clip(-sub_along / max(stub_proximal_m, 1e-4), 0.0, 1.0)
        radial = sub_rel - sub_along[:, None] * u_d[None, :]
        sub_rel_tapered = sub_along[:, None] * u_d[None, :] + radial * (1.0 - 0.28 * t_stub)[:, None]
        # Scale around wrist joint if hand_scale != 1.0, and align donor wrist to core wrist
        sub_V = sub_rel_tapered * hand_scale + hp_c[None, :]
        sub_N = Nd[used_v].copy()
        sub_N /= np.maximum(np.linalg.norm(sub_N, axis=1, keepdims=True), 1e-9)

        # Keep top-4 normalized native Parahuman weights mapped into core skin joint indices
        sub_J_raw = Jd_all[used_v]
        sub_W_raw = Wd_all[used_v]
        order = np.argsort(-sub_W_raw, axis=1)[:, :4]
        j4_don = np.take_along_axis(sub_J_raw, order, axis=1)
        w4 = np.take_along_axis(sub_W_raw, order, axis=1).astype(np.float32)
        w4 /= np.maximum(w4.sum(axis=1, keepdims=True), 1e-8)
        j4_core = don_to_core[j4_don].astype(np.uint16)

        # Procedural cavity/crease shading mapped into our vertical skin shade-ramp PNG
        ao = _compute_hand_vertex_ao(sub_V, sub_N, sub_F_local)
        # Map ao in [0.70..1.08] -> V in [0..1]
        v_coord = np.clip((ao - 0.70) / 0.38, 0.02, 0.98).astype(np.float32)
        # Note: PIL row 0 is top (V=0 in glTF), row H-1 is bottom (V=1)
        sub_UV = np.column_stack([np.full(len(sub_V), 0.5, dtype=np.float32), v_coord])

        j["meshes"][0]["primitives"].append({
            "attributes": {
                "POSITION": append_acc(sub_V.astype(np.float32), 5126, "VEC3", target=34962, minmax=True),
                "NORMAL": append_acc(sub_N.astype(np.float32), 5126, "VEC3", target=34962),
                "TEXCOORD_0": append_acc(sub_UV.astype(np.float32), 5126, "VEC2", target=34962),
                "JOINTS_0": append_acc(j4_core, 5123, "VEC4", target=34962),
                "WEIGHTS_0": append_acc(w4, 5126, "VEC4", target=34962),
            },
            "indices": append_acc(sub_F_local.reshape(-1), 5125, "SCALAR", target=34963),
            "material": skin_mat_i,
        })
        total_graft_tris += len(sub_F_local)

    j["buffers"][0]["byteLength"] = len(bb)
    _write_glb(out_dir / f"{stem}_core.glb", j, bytes(bb))
    print(f"GRAFT_HANDS_OK {out_man_path} (+{total_graft_tris} Parahuman 5-finger hand tris, {(out_dir / f'{stem}_core.glb').stat().st_size / 1e6:.2f} MB)")
    return out_man_path


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--manifest", type=Path, required=True)
    ap.add_argument("--donor-rest", type=Path, required=True)
    ap.add_argument("--out-dir", type=Path, required=True)
    ap.add_argument("--stem", required=True)
    ap.add_argument("--sides", default="l,r", help="Comma-separated hand sides to graft (l,r)")
    ap.add_argument("--wrist-cut", type=float, default=-0.006)
    ap.add_argument("--stub-proximal", type=float, default=0.022)
    ap.add_argument("--hand-scale", type=float, default=1.0)
    ap.add_argument("--name", default="")
    args = ap.parse_args()
    sides = [s.strip() for s in args.sides.split(",") if s.strip()]
    graft_parahuman_hands(
        args.manifest,
        args.donor_rest,
        args.out_dir,
        args.stem,
        sides=sides,
        wrist_cut_m=args.wrist_cut,
        stub_proximal_m=args.stub_proximal,
        hand_scale=args.hand_scale,
        display_name=args.name,
    )


if __name__ == "__main__":
    main()
