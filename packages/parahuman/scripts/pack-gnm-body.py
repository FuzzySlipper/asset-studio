#!/usr/bin/env python3
"""
Pack Apache-2.0 Google GNM Body v4.0 (`gnm_body.npz`) into a `@asset-studio/parahuman`
external body pack (`parahuman-external-body/1`):
  - `packages/parahuman-data/packs/bases/gnm.aspack`

Extracts:
  - Exterior `skin` mesh (31,750 logical verts, 63,496 tris) with UV-split render vertices
    so Parahuman renders its own eyes/brows/garments cleanly with zero eyeball z-fighting.
  - 66 canonical MPFB/Unreal-named skeleton bones (`Root`, `pelvis`, `spine_01..04`,
    `neck_01`, `head`, `eye_l/r`, `clavicle_l/r`, `upperarm_l/r`, `lowerarm_l/r`,
    `hand_l/r`, 40 finger joints, `thigh_l/r`, `calf_l/r`, `foot_l/r`, `ball_l/r`) with
    top-8 normalized skinning weights.
  - 2x3 scanned GNM PCA macro grid (`gender`, `fat_f`, `fat_m`, `slim_f`, `slim_m`)
    plus matching bone deltas and eye-center deltas so `body.gender` and `body.fat`
    deform via GNM's real statistical body space while keeping eyeballs locked in sockets.
  - Exact anatomical landmarks (including female breast apexes, jaw, crown, noseTip)
    and brow-ridge vertex chains.

Optionally accepts `--identity-json <gnm_fit.json>` to bake a fitted 352-dim GNM
body + face identity directly into a standalone `.aspack` for custom characters.
"""
from __future__ import annotations

import argparse
import json
import struct
import urllib.request
import zlib
from pathlib import Path

import numpy as np


DEFAULT_GNM_NPZ = Path.home() / ".cache" / "gnm" / "models" / "v4_0" / "gnm_body.npz"
DEFAULT_OUT_PATH = (
    Path(__file__).resolve().parents[2] / "parahuman-data" / "packs" / "bases" / "gnm.aspack"
)
GNM_HF_URL = "https://huggingface.co/google/gnm-body-v4/resolve/main/v4_0/gnm_body.npz"

MACRO_UNIT = 0.0001  # 0.1 mm Int16 quantization step
NORM_HEIGHT_M = 1.70

# Canonical GNM joint name -> Parahuman / Unreal / MPFB2 canonical bone name
GNM_TO_CANONICAL_BONE: dict[str, str] = {
    "hips": "pelvis",
    "spine_1": "spine_01",
    "spine_2": "spine_02",
    "spine_3": "spine_03",
    "neck": "neck_01",
    "head": "head",
    "left_eye": "eye_l",
    "right_eye": "eye_r",
    "left_shoulder": "clavicle_l",
    "right_shoulder": "clavicle_r",
    "left_arm": "upperarm_l",
    "right_arm": "upperarm_r",
    "left_elbow": "lowerarm_l",
    "right_elbow": "lowerarm_r",
    "left_hand": "hand_l",
    "right_hand": "hand_r",
    "left_leg": "thigh_l",
    "right_leg": "thigh_r",
    "left_knee": "calf_l",
    "right_knee": "calf_r",
    "left_foot": "foot_l",
    "right_foot": "foot_r",
    "left_toe_base": "ball_l",
    "right_toe_base": "ball_r",
}
for _side, _suf in (("left", "l"), ("right", "r")):
    for _finger in ("thumb", "index", "middle", "ring", "pinky"):
        for _seg in (1, 2, 3, 4):
            GNM_TO_CANONICAL_BONE[f"{_side}_hand_{_finger}_{_seg}"] = f"{_finger}_0{_seg}_{_suf}"

# Six calibrated GNM Body v4.0 archetypes covering gender x (slim, neutral, heavy)
# Using GNM's real correlated skeletal PCA (z_skel) + soft-tissue PCA (z_body)
MACRO_ARCHETYPES: dict[str, tuple[dict[int, float], dict[int, float]]] = {
    "f_nrw": ({1: -0.45, 4: 0.55},           {0: -0.35, 1: 1.65, 4: 0.15}),
    "m_nrw": ({1: 0.90,  4: -0.45},          {0: 0.05,  1: -1.85, 4: -0.15}),
    "f_ovw": ({1: -0.40, 4: 1.35},           {0: 2.55,  1: 2.05, 4: 0.90}),
    "m_ovw": ({1: 1.55,  2: 1.30, 4: -0.40}, {0: 2.75,  1: -2.20, 4: -0.35}),
    "f_unw": ({1: -0.85, 4: 0.15},           {0: -2.20, 1: 1.35, 4: -0.35}),
    "m_unw": ({1: 0.40,  2: -0.60, 4: -0.55},{0: -2.20, 1: -1.75, 4: -0.40}),
}


def ensure_gnm_npz(npz_path: Path) -> Path:
    if npz_path.is_file():
        return npz_path
    npz_path.parent.mkdir(parents=True, exist_ok=True)
    print(f"[gnm] downloading GNM Body v4.0 -> {npz_path} ...")
    urllib.request.urlretrieve(GNM_HF_URL, str(npz_path))
    return npz_path


def build_identity_vector(
    skel_pca: np.ndarray,
    mirror_pairs: list[tuple[int, int]],
    skel_d: dict[int, float],
    body_d: dict[int, float],
    base_identity: np.ndarray | None = None,
) -> np.ndarray:
    ident = np.zeros(352, dtype=np.float32) if base_identity is None else base_identity.astype(np.float32).copy()
    zs = np.zeros(61, dtype=np.float32)
    for k, v in skel_d.items():
        zs[k] = float(v)
    skel = zs @ skel_pca
    for li, ri in mirror_pairs:
        avg = 0.5 * (skel[li] + skel[ri])
        skel[li] = avg
        skel[ri] = avg
    ident[:61] += skel
    for k, v in body_d.items():
        ident[61 + k] += float(v)
    return ident


def region_for_bone_name(name: str) -> int:
    n = name.lower()
    if n == "head" or n.startswith("eye_"):
        return 1
    if n.startswith("neck"):
        return 2
    is_l = n.endswith("_l")
    is_r = n.endswith("_r")
    if any(n.startswith(p) for p in ("hand_", "thumb_", "index_", "middle_", "ring_", "pinky_")):
        return 5 if is_l else 6 if is_r else 0
    if n.startswith("upperarm_") or n.startswith("lowerarm_"):
        return 3 if is_l else 4 if is_r else 0
    if n.startswith("foot_") or n.startswith("ball_"):
        return 9 if is_l else 10 if is_r else 0
    if n.startswith("thigh_") or n.startswith("calf_"):
        return 7 if is_l else 8 if is_r else 0
    return 0


def write_aspack(out_path: Path, meta: dict, chunk_arrays: dict[str, np.ndarray | None]) -> tuple[int, int]:
    chunks: dict[str, dict[str, int]] = {}
    parts: list[bytes] = []
    cursor = 0
    for key, arr in chunk_arrays.items():
        if arr is None:
            continue
        pad = (4 - (cursor % 4)) % 4
        if pad:
            parts.append(b"\x00" * pad)
            cursor += pad
        raw_bytes = np.ascontiguousarray(arr).tobytes()
        chunks[key] = {"offset": cursor, "length": len(raw_bytes)}
        parts.append(raw_bytes)
        cursor += len(raw_bytes)

    raw = b"".join(parts)
    compressed = zlib.compress(raw, level=9)
    header_json = json.dumps({"chunks": chunks, "meta": meta}, separators=(",", ":")).encode("utf-8")
    prefix = b"ASPK" + bytes([1, 0, 0, 0]) + struct.pack("<II", len(header_json), len(compressed))

    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_bytes(prefix + header_json + compressed)
    return len(raw), len(prefix) + len(header_json) + len(compressed)


def quantize_macro_deltas(delta_list: list[np.ndarray]) -> np.ndarray:
    inv = 1.0 / MACRO_UNIT
    stacked = np.stack(delta_list, axis=0)  # (5, V*3)
    q = np.rint(stacked * inv)
    return np.clip(q, -32767, 32767).astype("<i2").reshape(-1)


def pick_brow_chain(pos: np.ndarray, mask: np.ndarray, side: str, eye_y: float, n_pts: int = 6) -> list[int]:
    """Select an ordered 6-vertex chain along GNM's left/right brow ridge strictly above the upper eyelid."""
    idxs = np.flatnonzero(mask & (pos[:, 1] >= eye_y + 0.015))
    if len(idxs) < n_pts:
        idxs = np.flatnonzero(mask)
    if len(idxs) < n_pts:
        return []
    pts = pos[idxs]
    # Keep frontmost brow-ridge vertices (top 35% in +Z)
    z_thr = np.percentile(pts[:, 2], 65)
    front = idxs[pts[:, 2] >= z_thr]
    if len(front) < n_pts:
        front = idxs
    fpts = pos[front]
    # Sort medial -> lateral along X
    order = np.argsort(fpts[:, 0]) if side == "left" else np.argsort(-fpts[:, 0])
    ordered = front[order]
    bins = np.array_split(ordered, n_pts)
    chain: list[int] = []
    for b in bins:
        if len(b) == 0:
            continue
        best = int(b[np.argmax(pos[b, 2])])
        if best not in chain:
            chain.append(best)
    return chain


def pack_gnm_body(
    npz_path: Path,
    out_path: Path,
    pack_id: str = "gnm",
    label: str = "GNM Body v4.0",
    identity_override: np.ndarray | None = None,
) -> None:
    data = np.load(str(npz_path), allow_pickle=True)
    V0 = data["template_vertex_positions"].astype(np.float32)  # (37105, 3)
    J0 = data["template_joint_positions"].astype(np.float32)   # (64, 3)
    V_basis = data["vertex_identity_basis"].astype(np.float32) # (352, 37105, 3)
    J_basis = data["joint_identity_basis"].astype(np.float32)  # (352, 64, 3)
    skel_pca = data["skeletal_pca_mapping"].astype(np.float32) # (61, 61)
    W_gnm = data["skinning_weights"].astype(np.float32)        # (64, 37105)
    T_all = data["triangles"].astype(np.int32)                 # (74000, 3)
    UV_tri = data["triangle_uvs"].astype(np.float32)           # (74000, 3, 2)
    joint_names = [str(n) for n in data["joint_names"]]
    parents = [int(p) for p in data["joint_parent_indices"]]
    vg_names = [str(n) for n in data["vertex_group_names"]]
    vg_idx = {n: i for i, n in enumerate(vg_names)}
    vgroups = data["vertex_groups"].astype(np.float32)
    id_names = [str(n) for n in data["identity_names"]]

    # Mirror pairs for skeletal symmetry
    skel_name_to_i = {n: i for i, n in enumerate(id_names[:61])}
    mirror_pairs: list[tuple[int, int]] = []
    for n, i in skel_name_to_i.items():
        if "left_" in n:
            rn = n.replace("left_", "right_")
            if rn in skel_name_to_i:
                mirror_pairs.append((i, skel_name_to_i[rn]))

    # 1. Extract exterior skin submesh (31,750 logical verts, 63,496 tris) — no interior eyeballs/teeth
    skin_mask = vgroups[vg_idx["skin"]] > 0.5
    tri_keep = skin_mask[T_all].all(axis=1)
    T_skin_full = T_all[tri_keep]
    UV_skin_tri = UV_tri[tri_keep]

    skin_old_ids = np.unique(T_skin_full)
    skin_verts = int(len(skin_old_ids))
    old_to_skin = np.full(len(V0), -1, dtype=np.int32)
    old_to_skin[skin_old_ids] = np.arange(skin_verts, dtype=np.int32)
    skin_tri = old_to_skin[T_skin_full].astype(np.uint32)

    # 2. Build UV-split render vertices so UV seams render cleanly with welded skin normals
    render_key_to_idx: dict[tuple[int, int, int], int] = {}
    uv_map_list: list[int] = []
    uv_list: list[tuple[float, float]] = []
    render_tri = np.empty_like(skin_tri)
    for ti in range(len(skin_tri)):
        for c in range(3):
            sv = int(skin_tri[ti, c])
            u = float(UV_skin_tri[ti, c, 0])
            v = float(UV_skin_tri[ti, c, 1])
            key = (sv, int(round(u * 100000.0)), int(round(v * 100000.0)))
            ri = render_key_to_idx.get(key)
            if ri is None:
                ri = len(uv_map_list)
                render_key_to_idx[key] = ri
                uv_map_list.append(sv)
                uv_list.append((u, v))
            render_tri[ti, c] = ri

    render_verts = len(uv_map_list)
    use_u32_tri = render_verts > 65535 or skin_verts > 65535
    uv_map_arr = np.asarray(uv_map_list, dtype="<u4" if skin_verts > 65535 else "<u2")
    uv_arr = np.asarray(uv_list, dtype="<f4").reshape(-1)
    tri_arr = render_tri.reshape(-1).astype("<u4" if use_u32_tri else "<u2")
    skin_tri_arr = skin_tri.reshape(-1).astype("<u4" if use_u32_tri else "<u2")

    # 3. Build 66-bone canonical Parahuman skeleton (Root + 64 GNM joints + synthetic spine_04)
    #    Parent-before-child topological ordering!
    #    Insert spine_04 as a child of spine_03 (midpoint spine_3..neck) and reparent neck/clavicles under spine_04
    #    so both spine_03 (garments/armor) and spine_04 (chest landmark/rig) work seamlessly.
    bone_entries: list[dict] = [{"name": "Root", "gnm_idx": -1, "parent_name": None, "kind": "main"}]
    for gi, gname in enumerate(joint_names):
        cname = GNM_TO_CANONICAL_BONE[gname]
        p_gi = parents[gi]
        p_name = "Root" if p_gi < 0 else GNM_TO_CANONICAL_BONE[joint_names[p_gi]]
        if cname in ("neck_01", "clavicle_l", "clavicle_r"):
            p_name = "spine_04"
        kind = "eye" if cname in ("eye_l", "eye_r") else "main"
        bone_entries.append({"name": cname, "gnm_idx": gi, "parent_name": p_name, "kind": kind})
        if cname == "spine_03":
            bone_entries.append({"name": "spine_04", "gnm_idx": -2, "parent_name": "spine_03", "kind": "main"})

    bone_name_to_new: dict[str, int] = {b["name"]: i for i, b in enumerate(bone_entries)}
    gnm_to_new_bone = np.zeros(len(joint_names), dtype=np.int32)
    for i, b in enumerate(bone_entries):
        if b["gnm_idx"] >= 0:
            gnm_to_new_bone[b["gnm_idx"]] = i

    num_bones = len(bone_entries)
    gnm_idx_spine3 = joint_names.index("spine_3")
    gnm_idx_neck = joint_names.index("neck")

    def eval_gnm_state(ident: np.ndarray) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
        """Evaluate full mesh + 66 canonical bone positions + left/right eye centers, normalized to 1.70m Y-up."""
        V_full = V0 + np.tensordot(ident, V_basis, axes=(0, 0))  # (37105, 3)
        J_full = J0 + np.tensordot(ident, J_basis, axes=(0, 0))  # (64, 3)
        V_skin = V_full[skin_old_ids]
        min_y = float(V_skin[:, 1].min())
        max_y = float(V_skin[:, 1].max())
        sc = NORM_HEIGHT_M / max(0.5, max_y - min_y)

        V_norm = V_skin.copy()
        V_norm[:, 0] *= sc
        V_norm[:, 1] = (V_norm[:, 1] - min_y) * sc
        V_norm[:, 2] *= sc

        B_pos = np.zeros((num_bones, 3), dtype=np.float32)
        for bi, b in enumerate(bone_entries):
            gi = b["gnm_idx"]
            if gi == -1:
                B_pos[bi] = [0.0, 0.0, 0.0]
            elif gi == -2:
                raw = 0.55 * J_full[gnm_idx_spine3] + 0.45 * J_full[gnm_idx_neck]
                B_pos[bi] = [raw[0] * sc, (raw[1] - min_y) * sc, raw[2] * sc]
            else:
                raw = J_full[gi]
                B_pos[bi] = [raw[0] * sc, (raw[1] - min_y) * sc, raw[2] * sc]

        # Use true sphere bounding center (midpoint of min/max) rather than cornea-biased mean so eyeball fills lid opening cleanly!
        eye_l_v = V_full[vgroups[vg_idx["left_eye"]] > 0.5]
        eye_r_v = V_full[vgroups[vg_idx["right_eye"]] > 0.5]
        el = 0.5 * (eye_l_v.min(axis=0) + eye_l_v.max(axis=0))
        er = 0.5 * (eye_r_v.min(axis=0) + eye_r_v.max(axis=0))
        # Shift forward by 1.2mm so Parahuman iris sits cleanly flush behind GNM's eyelid aperture
        eye_l = np.array([el[0] * sc, (el[1] - min_y) * sc, (el[2] + 0.0012) * sc], dtype=np.float32)
        eye_r = np.array([er[0] * sc, (er[1] - min_y) * sc, (er[2] + 0.0012) * sc], dtype=np.float32)
        return V_norm, B_pos, eye_l, eye_r

    # 4. Evaluate 6 macro archetypes (or single custom fitted identity + small macro deltas)
    arch_states: dict[str, tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]] = {}
    if identity_override is not None:
        base_pos, base_bones, eye_l_ctr, eye_r_ctr = eval_gnm_state(identity_override)
        has_macro = False
        f_chest_pos = base_pos
        macro_deltas_q = None
        macro_bone_deltas = None
        macro_eye_deltas = None
    else:
        for key, (sd, bd) in MACRO_ARCHETYPES.items():
            ident = build_identity_vector(skel_pca, mirror_pairs, sd, bd)
            arch_states[key] = eval_gnm_state(ident)
        has_macro = True
        f_nrw_v, f_nrw_b, f_nrw_el, f_nrw_er = arch_states["f_nrw"]
        m_nrw_v, m_nrw_b, m_nrw_el, m_nrw_er = arch_states["m_nrw"]
        f_ovw_v, f_ovw_b, f_ovw_el, f_ovw_er = arch_states["f_ovw"]
        m_ovw_v, m_ovw_b, m_ovw_el, m_ovw_er = arch_states["m_ovw"]
        f_unw_v, f_unw_b, f_unw_el, f_unw_er = arch_states["f_unw"]
        m_unw_v, m_unw_b, m_unw_el, m_unw_er = arch_states["m_unw"]

        base_pos = 0.5 * (f_nrw_v + m_nrw_v)
        base_bones = 0.5 * (f_nrw_b + m_nrw_b)
        eye_l_ctr = 0.5 * (f_nrw_el + m_nrw_el)
        eye_r_ctr = 0.5 * (f_nrw_er + m_nrw_er)
        f_chest_pos = f_nrw_v

        macro_deltas_q = quantize_macro_deltas([
            (m_nrw_v - f_nrw_v).reshape(-1),
            (f_ovw_v - f_nrw_v).reshape(-1),
            (m_ovw_v - m_nrw_v).reshape(-1),
            (f_unw_v - f_nrw_v).reshape(-1),
            (m_unw_v - m_nrw_v).reshape(-1),
        ])
        macro_bone_deltas = np.concatenate([
            (m_nrw_b - f_nrw_b).reshape(-1),
            (f_ovw_b - f_nrw_b).reshape(-1),
            (m_ovw_b - m_nrw_b).reshape(-1),
            (f_unw_b - f_nrw_b).reshape(-1),
            (m_unw_b - m_nrw_b).reshape(-1),
        ]).astype("<f4")
        macro_eye_deltas = {
            "left": [
                (m_nrw_el - f_nrw_el).tolist(),
                (f_ovw_el - f_nrw_el).tolist(),
                (m_ovw_el - m_nrw_el).tolist(),
                (f_unw_el - f_nrw_el).tolist(),
                (m_unw_el - m_nrw_el).tolist(),
            ],
            "right": [
                (m_nrw_er - f_nrw_er).tolist(),
                (f_ovw_er - f_nrw_er).tolist(),
                (m_ovw_er - m_nrw_er).tolist(),
                (f_unw_er - f_nrw_er).tolist(),
                (m_unw_er - m_nrw_er).tolist(),
            ],
        }

    # Measure true eyeball sphere radius from GNM template left_eye bounding span (matches eyelid aperture!)
    el_raw = V0[vgroups[vg_idx["left_eye"]] > 0.5]
    raw_h = float(V0[skin_old_ids, 1].max() - V0[skin_old_ids, 1].min())
    eye_radius = float(0.5 * (el_raw[:, 2].max() - el_raw[:, 2].min()) * 0.94 * (NORM_HEIGHT_M / raw_h))

    # 5. Top-8 skinning weights & anatomical RegionId (0..10) per logical skin vertex
    W_skin = W_gnm[:, skin_old_ids].T  # (skin_verts, 64)
    skin_idx8 = np.zeros((skin_verts, 8), dtype="<u2")
    skin_w8 = np.zeros((skin_verts, 8), dtype="<f4")
    regions = np.zeros(skin_verts, dtype=np.uint8)

    head_vg_skin = vgroups[vg_idx["head"], skin_old_ids] > 0.5
    hand_l_vg_skin = vgroups[vg_idx["left_hand"], skin_old_ids] > 0.5
    hand_r_vg_skin = vgroups[vg_idx["right_hand"], skin_old_ids] > 0.5

    for v in range(skin_verts):
        row = W_skin[v]
        top_g = np.argpartition(row, -8)[-8:]
        top_g = top_g[np.argsort(-row[top_g])]
        ws = row[top_g]
        s = float(ws.sum())
        if s > 1e-6:
            ws = ws / s
        else:
            top_g[0] = 0
            ws[:] = 0.0
            ws[0] = 1.0
        for k in range(8):
            skin_idx8[v, k] = int(gnm_to_new_bone[top_g[k]]) if ws[k] > 1e-6 else 0
            skin_w8[v, k] = float(ws[k]) if ws[k] > 1e-6 else 0.0

        dom_name = bone_entries[int(skin_idx8[v, 0])]["name"]
        reg = region_for_bone_name(dom_name)
        if head_vg_skin[v] and reg not in (2,):
            reg = 1
        elif hand_l_vg_skin[v]:
            reg = 5
        elif hand_r_vg_skin[v]:
            reg = 6
        regions[v] = reg

    # 6. Build ExternalBoneSpec list with column-major 4x4 identity-rotated world matrices
    bones_meta: list[dict] = []
    for bi, b in enumerate(bone_entries):
        p_idx = -1 if b["parent_name"] is None else bone_name_to_new[b["parent_name"]]
        tx, ty, tz = [float(x) for x in base_bones[bi]]
        world = [
            1.0, 0.0, 0.0, 0.0,
            0.0, 1.0, 0.0, 0.0,
            0.0, 0.0, 1.0, 0.0,
            tx, ty, tz, 1.0,
        ]
        bones_meta.append({
            "name": b["name"],
            "parent": p_idx,
            "kind": b["kind"],
            "world": world,
        })

    def bpos(name: str) -> list[float]:
        return [float(x) for x in base_bones[bone_name_to_new[name]]]

    # 7. Exact landmarks & brow vertex chains
    head_p = bpos("head")
    neck_p = bpos("neck_01")
    chest_p = bpos("spine_04")
    sh_l = bpos("upperarm_l")
    sh_r = bpos("upperarm_r")

    nose_vg = vgroups[vg_idx["nose_region"], skin_old_ids] > 0.5
    nose_pts = base_pos[nose_vg]
    nose_tip = [float(x) for x in nose_pts[np.argmax(nose_pts[:, 2])]] if len(nose_pts) else [0.0, head_p[1] + 0.03, head_p[2] + 0.12]

    chin_vg = vgroups[vg_idx["chin_region"], skin_old_ids] > 0.5
    chin_pts = base_pos[chin_vg]
    if len(chin_pts):
        mid_chin = chin_pts[np.abs(chin_pts[:, 0]) < 0.015]
        cp = mid_chin if len(mid_chin) else chin_pts
        jaw_p = [0.0, float(cp[:, 1].min()), float(cp[np.argmin(cp[:, 1]), 2])]
    else:
        jaw_p = [0.0, head_p[1] - 0.04, head_p[2] + 0.085]

    # Measure true female breast apex on f_nrw chest surface
    chest_cand = (
        (f_chest_pos[:, 0] > 0.045)
        & (f_chest_pos[:, 0] < 0.135)
        & (f_chest_pos[:, 1] > chest_p[1] - 0.08)
        & (f_chest_pos[:, 1] < sh_l[1] - 0.04)
    )
    if chest_cand.any():
        cpts = f_chest_pos[chest_cand]
        apex = cpts[np.argmax(cpts[:, 2])]
        breast_l = [float(apex[0]), float(apex[1]), float(apex[2])]
    else:
        breast_l = [0.085, chest_p[1] - 0.03, chest_p[2] + 0.11]
    breast_r = [-breast_l[0], breast_l[1], breast_l[2]]

    crown_y = float(base_pos[:, 1].max())
    landmarks = {
        "pelvis": bpos("pelvis"),
        "spine": bpos("spine_02"),
        "chest": chest_p,
        "neck": neck_p,
        "head": [0.0, 0.5 * (head_p[1] + crown_y), head_p[2]],
        "jaw": jaw_p,
        "crown": [0.0, crown_y, head_p[2]],
        "noseTip": nose_tip,
        "shoulderL": sh_l,
        "shoulderR": sh_r,
        "elbowL": bpos("lowerarm_l"),
        "elbowR": bpos("lowerarm_r"),
        "wristL": bpos("hand_l"),
        "wristR": bpos("hand_r"),
        "hipL": bpos("thigh_l"),
        "hipR": bpos("thigh_r"),
        "kneeL": bpos("calf_l"),
        "kneeR": bpos("calf_r"),
        "ankleL": bpos("foot_l"),
        "ankleR": bpos("foot_r"),
        "toeL": bpos("ball_l"),
        "toeR": bpos("ball_r"),
        "breastL": breast_l,
        "breastR": breast_r,
    }

    # Omit browVerts so Parahuman uses its smooth surface-snapped geometric brow arc (same as MetaHuman)
    meta: dict = {
        "format": "parahuman-external-body/1",
        "id": pack_id,
        "label": label,
        "description": (
            f"Apache-2.0 Google GNM Body v4.0 ({skin_verts} verts, {len(skin_tri)} tris, "
            f"{num_bones} bones{', 6 statistical gender×fat archetypes' if has_macro else ', fitted identity'})."
        ),
        "rigProfile": f"parahuman-gnm-{num_bones}-v1",
        "skinStrategy": "solid-palette",
        "skinVerts": skin_verts,
        "renderVerts": render_verts,
        "triangles": int(len(skin_tri)),
        "eyeL": {"center": [float(x) for x in eye_l_ctr], "radius": round(eye_radius, 5)},
        "eyeR": {"center": [float(x) for x in eye_r_ctr], "radius": round(eye_radius, 5)},
        "landmarks": landmarks,
        "bones": bones_meta,
    }
    if has_macro:
        meta["macroGrid"] = {
            "names": ["gender", "fat_f", "fat_m", "slim_f", "slim_m"],
            "unit": MACRO_UNIT,
            "eyeDeltas": macro_eye_deltas,
        }

    raw_b, packed_b = write_aspack(
        out_path,
        meta,
        {
            "basePositions": base_pos.astype("<f4").reshape(-1),
            "uvMap": uv_map_arr,
            "uv": uv_arr,
            "tri": tri_arr,
            "skinTri": skin_tri_arr,
            "regions": regions,
            "skinIdx8": skin_idx8.reshape(-1),
            "skinW8": skin_w8.reshape(-1),
            "macroDeltasQ": macro_deltas_q,
            "macroBoneDeltas": macro_bone_deltas,
        },
    )
    print(
        f"[gnm] packed {out_path} — {skin_verts} skin verts ({render_verts} render verts), "
        f"{len(skin_tri)} tris, {num_bones} bones, eyeR={eye_radius:.4f}m, "
        f"{packed_b / 1024:.1f} KB (raw {raw_b / 1024:.1f} KB)"
    )


def main() -> None:
    ap = argparse.ArgumentParser(description="Pack Apache-2.0 GNM Body v4.0 into a Parahuman .aspack.")
    ap.add_argument("--gnm-npz", default=str(DEFAULT_GNM_NPZ), help="Path to gnm_body.npz (auto-downloaded if missing)")
    ap.add_argument("--out", default=str(DEFAULT_OUT_PATH), help="Output .aspack path")
    ap.add_argument("--id", default="gnm", help="BodyKernel id (default: gnm)")
    ap.add_argument("--label", default="GNM Body v4.0", help="Human-readable kernel label")
    ap.add_argument("--identity-json", default=None, help="Optional gnm_fit JSON with gnmIdentity[352] to bake")
    args = ap.parse_args()

    npz_path = ensure_gnm_npz(Path(args.gnm_npz))
    ident = None
    if args.identity_json:
        meta = json.loads(Path(args.identity_json).read_text(encoding="utf-8"))
        ident = np.asarray(meta["gnmIdentity"], dtype=np.float32)
    pack_gnm_body(npz_path, Path(args.out), pack_id=args.id, label=args.label, identity_override=ident)


if __name__ == "__main__":
    main()
