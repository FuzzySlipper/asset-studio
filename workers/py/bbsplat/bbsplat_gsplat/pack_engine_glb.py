#!/usr/bin/env python3
"""Pack a Studio Hub BBSplat hybrid bundle (.bbsplat.json + _core.glb + .bbbin + _atlas.png)
into a single Rusty Engine hybrid GLB (splatBaseMesh TRIANGLES + splatKind="billboard" POINTS)
matching rusty-engine/docs/splat-characters.md and asset-import/src/splat_glb.rs.

Optionally exports each embedded animation clip from _core.glb as a standalone clip-pack GLB
(skeleton + single clip, no mesh) so Engine's AssociateAnimationClipPackByJointNames binds it.
"""
from __future__ import annotations

import argparse
import json
import struct
import sys
from pathlib import Path
from typing import Dict, List, Optional, Tuple

import numpy as np
from PIL import Image
from scipy.spatial import cKDTree
from scipy.spatial.transform import Rotation

from bbsplat_gsplat.export_atlas import BBBIN_DTYPE, BBBIN_MAGIC
from bbsplat_gsplat.rig_hybrid import _read_accessor, _read_glb


PARAHUMAN_TO_MIXAMO: Dict[str, str] = {
    "Root": "Hips",
    "pelvis": "Hips",
    "spine_01": "Spine",
    "spine_02": "Spine1",
    "spine_03": "Spine2",
    "neck_01": "Neck",
    "head": "Head",
    "clavicle_l": "LeftShoulder",
    "upperarm_l": "LeftArm",
    "lowerarm_l": "LeftForeArm",
    "hand_l": "LeftHand",
    "thigh_l": "LeftUpLeg",
    "calf_l": "LeftLeg",
    "foot_l": "LeftFoot",
    "ball_l": "LeftToeBase",
    "clavicle_r": "RightShoulder",
    "upperarm_r": "RightArm",
    "lowerarm_r": "RightForeArm",
    "hand_r": "RightHand",
    "thigh_r": "RightUpLeg",
    "calf_r": "RightLeg",
    "foot_r": "RightFoot",
    "ball_r": "RightToeBase",
    # 5-bone static idle fallback
    "Pelvis": "Hips",
    "Torso": "Spine1",
    "Head": "Head",
}

MIXAMO_ANCHOR_CANDIDATES: Dict[str, List[str]] = {
    "Hips": ["pelvis", "Pelvis", "Hips", "mixamorig:Hips"],
    "Spine": ["spine_01", "Torso", "Spine", "mixamorig:Spine"],
    "Spine1": ["spine_02", "Torso", "Spine1", "mixamorig:Spine1"],
    "Spine2": ["spine_03", "Torso", "Spine2", "mixamorig:Spine2"],
    "Neck": ["neck_01", "Head", "Neck", "mixamorig:Neck"],
    "Head": ["head", "Head", "mixamorig:Head"],
    "LeftShoulder": ["clavicle_l", "LeftShoulder", "mixamorig:LeftShoulder"],
    "LeftArm": ["upperarm_l", "LeftArm", "mixamorig:LeftArm"],
    "LeftForeArm": ["lowerarm_l", "LeftForeArm", "mixamorig:LeftForeArm"],
    "LeftHand": ["hand_l", "LeftHand", "mixamorig:LeftHand"],
    "LeftUpLeg": ["thigh_l", "LeftUpLeg", "mixamorig:LeftUpLeg"],
    "LeftLeg": ["calf_l", "LeftLeg", "mixamorig:LeftLeg"],
    "LeftFoot": ["foot_l", "LeftFoot", "mixamorig:LeftFoot"],
    "LeftToeBase": ["ball_l", "LeftToeBase", "mixamorig:LeftToeBase"],
    "RightShoulder": ["clavicle_r", "RightShoulder", "mixamorig:RightShoulder"],
    "RightArm": ["upperarm_r", "RightArm", "mixamorig:RightArm"],
    "RightForeArm": ["lowerarm_r", "RightForeArm", "mixamorig:RightForeArm"],
    "RightHand": ["hand_r", "RightHand", "mixamorig:RightHand"],
    "RightUpLeg": ["thigh_r", "RightUpLeg", "mixamorig:RightUpLeg"],
    "RightLeg": ["calf_r", "RightLeg", "mixamorig:RightLeg"],
    "RightFoot": ["foot_r", "RightFoot", "mixamorig:RightFoot"],
    "RightToeBase": ["ball_r", "RightToeBase", "mixamorig:RightToeBase"],
}


def _collapse_weights_u8(joints: np.ndarray, weights_u8: np.ndarray, lut: np.ndarray) -> Tuple[np.ndarray, np.ndarray]:
    """Remap (N, 4) joint indices through lut, merge duplicate slots, sort descending, normalize to sum 255."""
    W = weights_u8.astype(np.int64).copy()
    M = np.where(W > 0, lut[joints.astype(np.int64)], -1)
    for i in range(4):
        for k in range(i + 1, 4):
            same = (M[:, k] == M[:, i]) & (M[:, i] >= 0)
            W[:, i] += np.where(same, W[:, k], 0)
            W[:, k] = np.where(same, 0, W[:, k])
            M[:, k] = np.where(same, -1, M[:, k])
    order = np.argsort(-W, axis=1, kind="stable")
    W = np.take_along_axis(W, order, 1)
    M = np.take_along_axis(M, order, 1)
    # Normalize rows to sum to 255
    s = W.sum(axis=1)
    zero = s <= 0
    W[zero] = np.array([255, 0, 0, 0], dtype=np.int64)
    M[zero] = np.array([0, -1, -1, -1], dtype=np.int64)
    nonzero = ~zero
    if np.any(nonzero):
        diff = 255 - s[nonzero]
        W[nonzero, 0] = np.maximum(0, W[nonzero, 0] + diff)
    J_out = np.where(W > 0, np.maximum(M, 0), 0).astype(np.uint8)
    W_out = np.clip(W, 0, 255).astype(np.uint8)
    return J_out, W_out


def _remap_gltf_to_mixamo(
    gltf: dict,
    bin_buf: bytearray,
    mixamo_ref: Path,
    card_bones: np.ndarray,
    card_weights: np.ndarray,
) -> Tuple[np.ndarray, np.ndarray]:
    """Replace the core GLB's skin & skeleton nodes with the canonical 22-bone Mixamo rig
    (using vsplat_to_glb.mixamo_frames on this character's own bind joint positions) and
    remap both base-mesh and card skinning weights onto those 22 joints."""
    gsplat_dir = Path(__file__).resolve().parents[2] / "gsplat_suite" / "gsplat"
    if str(gsplat_dir) not in sys.path:
        sys.path.insert(0, str(gsplat_dir))
    import vsplat_to_glb as V

    blob_orig = bytes(bin_buf)
    skin = gltf["skins"][0]
    old_joints = skin["joints"]
    old_names = [gltf["nodes"][j].get("name", f"joint_{i}") for i, j in enumerate(old_joints)]
    old_ibms = _read_accessor(gltf, blob_orig, skin["inverseBindMatrices"]).reshape(-1, 4, 4).transpose(0, 2, 1)
    old_world_pos = {old_names[i]: np.linalg.inv(old_ibms[i])[:3, 3] for i in range(len(old_joints))}

    # Parent map in old node tree so every unmapped child (fingers, twists, breasts, eyes) inherits its nearest mapped ancestor
    parent_node: Dict[int, int] = {}
    for ni, nd in enumerate(gltf["nodes"]):
        for ch in nd.get("children", []):
            parent_node[ch] = ni

    mix_order = [m[0] for m in V.MIXAMO]
    mix_index = {n: i for i, n in enumerate(mix_order)}

    # Build 22 target world positions from character's own bind skeleton (falling back to scaled reference for static rigs)
    ref_worlds = V.glb_node_worlds(str(mixamo_ref))
    ref_pos = {n: ref_worlds[V.PREFIX + n][:3, 3] for n in mix_order}
    pos: Dict[str, np.ndarray] = {}
    for m in mix_order:
        for cand in MIXAMO_ANCHOR_CANDIDATES[m]:
            if cand in old_world_pos:
                pos[m] = old_world_pos[cand].copy()
                break
        if m not in pos:
            pos[m] = ref_pos[m].copy()
    # Guard against coincident spine/neck positions on 5-bone static idle rigs (where Spine/Spine1/Spine2 share Torso)
    if np.linalg.norm(pos["Spine1"] - pos["Spine"]) < 1e-4 or np.linalg.norm(pos["Spine2"] - pos["Spine1"]) < 1e-4:
        hips_p = pos["Hips"]
        head_p = pos["Head"]
        for m, t in [("Spine", 0.22), ("Spine1", 0.44), ("Spine2", 0.66), ("Neck", 0.85)]:
            pos[m] = (1.0 - t) * hips_p + t * head_p
    # For static rigs without leg/arm bones, anchor unweighted reference limbs relative to character Hips height
    if "thigh_l" not in old_world_pos and "LeftUpLeg" not in old_world_pos and "mixamorig:LeftUpLeg" not in old_world_pos:
        scale_y = float(pos["Hips"][1] / max(ref_pos["Hips"][1], 1e-4))
        for m in mix_order:
            if m not in ("Hips", "Spine", "Spine1", "Spine2", "Neck", "Head"):
                pos[m] = ref_pos[m] * scale_y

    order, index, translation, rotation, world, _ = V.mixamo_frames(pos, str(mixamo_ref))
    mix_names = [V.PREFIX + n for n in order]
    mix_parents = [index[p] if p else -1 for _, p, *_ in V.MIXAMO]

    # Map every old joint index -> one of the 22 Mixamo indices
    lut = np.zeros(len(old_joints), dtype=np.int64)
    for oi, ni in enumerate(old_joints):
        cur = ni
        mapped = 0
        while cur is not None:
            nm = gltf["nodes"][cur].get("name", "")
            if nm in PARAHUMAN_TO_MIXAMO:
                mapped = mix_index[PARAHUMAN_TO_MIXAMO[nm]]
                break
            cur = parent_node.get(cur)
        lut[oi] = mapped

    # Remap base mesh JOINTS_0 / WEIGHTS_0
    base_prim = gltf["meshes"][0]["primitives"][0]
    base_j = _read_accessor(gltf, blob_orig, base_prim["attributes"]["JOINTS_0"])
    base_w = _read_accessor(gltf, blob_orig, base_prim["attributes"]["WEIGHTS_0"])
    if base_w.dtype != np.uint8:
        bw = np.clip(base_w.astype(np.float64), 0.0, 1.0)
        bw /= np.maximum(bw.sum(axis=1, keepdims=True), 1e-8)
        base_w_u8 = np.round(bw * 255.0).astype(np.uint8)
    else:
        base_w_u8 = base_w.astype(np.uint8)
    new_bj, new_bw = _collapse_weights_u8(base_j, base_w_u8, lut)
    base_prim["attributes"]["JOINTS_0"] = _append_accessor(gltf, bin_buf, new_bj, 5121, "VEC4")
    base_prim["attributes"]["WEIGHTS_0"] = _append_accessor(gltf, bin_buf, new_bw, 5121, "VEC4", normalized=True)

    # Remap card bones / weights
    new_cj, new_cw = _collapse_weights_u8(card_bones, card_weights, lut)

    # Rebuild nodes & skin cleanly (matching shipped rusty-dagger hybrid GLB layout)
    # Node 0: character (root parent of mixamorig:Hips), Node 1: body (mesh 0, skin 0), Nodes 2..23: 22 Mixamo joints
    joint_nodes = []
    for ji in range(len(mix_names)):
        children = [2 + ci for ci, pi in enumerate(mix_parents) if pi == ji]
        nd: dict = {
            "name": mix_names[ji],
            "translation": [float(x) for x in translation[ji]],
            "rotation": [float(x) for x in rotation[ji]],
        }
        if children:
            nd["children"] = children
        joint_nodes.append(nd)

    gltf["nodes"] = [
        {"name": "character", "children": [2]},
        {"name": "body", "mesh": 0, "skin": 0},
        *joint_nodes,
    ]
    gltf["scene"] = 0
    gltf["scenes"] = [{"nodes": [0, 1]}]

    # Compute inverse bind matrices (col-major float32 for glTF)
    ibms_col = np.stack([np.linalg.inv(w).T for w in world], axis=0).astype(np.float32)
    ibm_acc = _append_accessor(gltf, bin_buf, ibms_col, 5126, "MAT4")
    gltf["skins"] = [{
        "joints": [2 + ji for ji in range(len(mix_names))],
        "inverseBindMatrices": ibm_acc,
        "skeleton": 2,
    }]
    return new_cj, new_cw


def _write_glb(path: Path, gltf: dict, bin_bytes: bytes) -> None:
    json_bytes = json.dumps(gltf, separators=(",", ":")).encode("utf-8")
    while len(json_bytes) % 4:
        json_bytes += b" "
    bin_pad = bytearray(bin_bytes)
    while len(bin_pad) % 4:
        bin_pad.append(0)
    total = 12 + 8 + len(json_bytes) + 8 + len(bin_pad)
    with Path(path).open("wb") as f:
        f.write(struct.pack("<4sII", b"glTF", 2, total))
        f.write(struct.pack("<I4s", len(json_bytes), b"JSON"))
        f.write(json_bytes)
        f.write(struct.pack("<I4s", len(bin_pad), b"BIN\x00"))
        f.write(bin_pad)


def _read_bbbin(path: Path) -> Tuple[dict, np.ndarray, List[str]]:
    raw = path.read_bytes()
    if len(raw) < 32:
        raise ValueError(f"{path}: truncated .bbbin header")
    magic, version, count, tile_px, atlas_w, atlas_h, flags, names_len = struct.unpack_from("<4s7I", raw, 0)
    if magic != BBBIN_MAGIC:
        raise ValueError(f"{path}: bad .bbbin magic {magic!r}")
    off = 32
    joint_names: List[str] = []
    if names_len:
        joint_names = json.loads(raw[off : off + names_len].decode("utf-8").strip())
        off += names_len
    recs = np.frombuffer(raw, dtype=BBBIN_DTYPE, count=count, offset=off).copy()
    hdr = {
        "version": version,
        "count": count,
        "tile_px": tile_px,
        "atlas_w": atlas_w,
        "atlas_h": atlas_h,
        "flags": flags,
    }
    return hdr, recs, joint_names


def _rotmat_to_quat_xyzw(R: np.ndarray) -> np.ndarray:
    """Convert batch of (N, 3, 3) proper rotation matrices to unit quaternions (N, 4) xyzw."""
    N = R.shape[0]
    q = np.zeros((N, 4), dtype=np.float64)
    tr = R[:, 0, 0] + R[:, 1, 1] + R[:, 2, 2]

    m0 = tr > 0.0
    if np.any(m0):
        s = np.sqrt(np.maximum(tr[m0] + 1.0, 1e-12)) * 2.0
        q[m0, 3] = 0.25 * s
        q[m0, 0] = (R[m0, 2, 1] - R[m0, 1, 2]) / s
        q[m0, 1] = (R[m0, 0, 2] - R[m0, 2, 0]) / s
        q[m0, 2] = (R[m0, 1, 0] - R[m0, 0, 1]) / s

    m1 = (~m0) & (R[:, 0, 0] >= R[:, 1, 1]) & (R[:, 0, 0] >= R[:, 2, 2])
    if np.any(m1):
        s = np.sqrt(np.maximum(1.0 + R[m1, 0, 0] - R[m1, 1, 1] - R[m1, 2, 2], 1e-12)) * 2.0
        q[m1, 3] = (R[m1, 2, 1] - R[m1, 1, 2]) / s
        q[m1, 0] = 0.25 * s
        q[m1, 1] = (R[m1, 0, 1] + R[m1, 1, 0]) / s
        q[m1, 2] = (R[m1, 0, 2] + R[m1, 2, 0]) / s

    m2 = (~m0) & (~m1) & (R[:, 1, 1] >= R[:, 2, 2])
    if np.any(m2):
        s = np.sqrt(np.maximum(1.0 + R[m2, 1, 1] - R[m2, 0, 0] - R[m2, 2, 2], 1e-12)) * 2.0
        q[m2, 3] = (R[m2, 0, 2] - R[m2, 2, 0]) / s
        q[m2, 0] = (R[m2, 0, 1] + R[m2, 1, 0]) / s
        q[m2, 1] = 0.25 * s
        q[m2, 2] = (R[m2, 1, 2] + R[m2, 2, 1]) / s

    m3 = (~m0) & (~m1) & (~m2)
    if np.any(m3):
        s = np.sqrt(np.maximum(1.0 + R[m3, 2, 2] - R[m3, 0, 0] - R[m3, 1, 1], 1e-12)) * 2.0
        q[m3, 3] = (R[m3, 1, 0] - R[m3, 0, 1]) / s
        q[m3, 0] = (R[m3, 0, 2] + R[m3, 2, 0]) / s
        q[m3, 1] = (R[m3, 1, 2] + R[m3, 2, 1]) / s
        q[m3, 2] = 0.25 * s

    norm = np.linalg.norm(q, axis=1, keepdims=True)
    q = np.where(norm > 1e-12, q / np.maximum(norm, 1e-12), np.array([0.0, 0.0, 0.0, 1.0]))
    return q.astype(np.float32)


def _tangent_vectors_to_rot_scale(tu: np.ndarray, tv: np.ndarray) -> Tuple[np.ndarray, np.ndarray]:
    """Convert card half-axes (tu, tv) to Engine _ROTATION (xyzw) and _SCALE (sx, sy)."""
    tu64 = np.asarray(tu, dtype=np.float64)
    tv64 = np.asarray(tv, dtype=np.float64)
    sx = np.linalg.norm(tu64, axis=1)
    sy = np.linalg.norm(tv64, axis=1)
    ux = tu64 / np.maximum(sx[:, None], 1e-9)
    # Gram-Schmidt orthogonalize vy against ux so frame is strictly orthonormal
    proj = np.sum(tv64 * ux, axis=1, keepdims=True) * ux
    vy_orth = tv64 - proj
    vy_len = np.linalg.norm(vy_orth, axis=1, keepdims=True)
    fallback = np.where(np.abs(ux[:, :1]) < 0.9, np.array([[1.0, 0.0, 0.0]]), np.array([[0.0, 1.0, 0.0]]))
    vy_fb = np.cross(ux, fallback)
    vy_fb /= np.maximum(np.linalg.norm(vy_fb, axis=1, keepdims=True), 1e-9)
    uy = np.where(vy_len > 1e-9, vy_orth / np.maximum(vy_len, 1e-9), vy_fb)
    uz = np.cross(ux, uy)
    uz /= np.maximum(np.linalg.norm(uz, axis=1, keepdims=True), 1e-9)
    R = np.stack([ux, uy, uz], axis=2)  # columns [ux, uy, uz]
    rot = _rotmat_to_quat_xyzw(R)
    scale = np.stack([np.maximum(sx, 1e-5), np.maximum(sy, 1e-5)], axis=1).astype(np.float32)
    return rot, scale


def _append_accessor(
    gltf: dict,
    bin_buf: bytearray,
    arr: np.ndarray,
    component_type: int,
    acc_type: str,
    normalized: bool = False,
    with_bounds: bool = False,
) -> int:
    while len(bin_buf) % 4:
        bin_buf.append(0)
    raw = np.ascontiguousarray(arr).tobytes()
    bv_idx = len(gltf["bufferViews"])
    gltf["bufferViews"].append({"buffer": 0, "byteOffset": len(bin_buf), "byteLength": len(raw)})
    bin_buf.extend(raw)
    acc: dict = {
        "bufferView": bv_idx,
        "componentType": component_type,
        "count": int(arr.shape[0]),
        "type": acc_type,
    }
    if normalized:
        acc["normalized"] = True
    if with_bounds:
        acc["min"] = [float(x) for x in arr.min(axis=0)]
        acc["max"] = [float(x) for x in arr.max(axis=0)]
    acc_idx = len(gltf["accessors"])
    gltf["accessors"].append(acc)
    return acc_idx


def _append_png_texture(gltf: dict, bin_buf: bytearray, png_bytes: bytes) -> int:
    while len(bin_buf) % 4:
        bin_buf.append(0)
    bv_idx = len(gltf["bufferViews"])
    gltf["bufferViews"].append({"buffer": 0, "byteOffset": len(bin_buf), "byteLength": len(png_bytes)})
    bin_buf.extend(png_bytes)
    img_idx = len(gltf.setdefault("images", []))
    gltf["images"].append({"bufferView": bv_idx, "mimeType": "image/png"})
    samplers = gltf.setdefault("samplers", [])
    if not samplers:
        samplers.append({"magFilter": 9729, "minFilter": 9987, "wrapS": 33071, "wrapT": 33071})
    tex_idx = len(gltf.setdefault("textures", []))
    gltf["textures"].append({"source": img_idx, "sampler": 0})
    return tex_idx


def _export_clip_packs(core_glb: Path, out_dir: Path) -> List[Path]:
    """Export every animation clip in core_glb as a standalone mesh-free Engine clip-pack GLB
    (keeps skeleton nodes, skin + inverseBindMatrices, and one named clip, matching splat-people.py)."""
    gltf, blob = _read_glb(core_glb)
    anims = gltf.get("animations") or []
    skins = gltf.get("skins") or []
    if not anims or not skins:
        return []
    skin = skins[0]
    out_dir.mkdir(parents=True, exist_ok=True)
    written: List[Path] = []

    for anim in anims:
        name = str(anim.get("name") or "clip")
        safe_name = "".join(c if (c.isalnum() or c in "-_") else "_" for c in name)
        used_accs = set()
        if "inverseBindMatrices" in skin:
            used_accs.add(skin["inverseBindMatrices"])
        for s in anim.get("samplers", []):
            used_accs.add(s["input"])
            used_accs.add(s["output"])
        acc_map: Dict[int, int] = {}
        new_accs = []
        new_bvs = []
        new_bin = bytearray()
        for old_idx in sorted(used_accs):
            acc = gltf["accessors"][old_idx]
            bv = gltf["bufferViews"][acc["bufferView"]]
            off = bv.get("byteOffset", 0)
            ln = bv["byteLength"]
            while len(new_bin) % 4:
                new_bin.append(0)
            new_bv_idx = len(new_bvs)
            new_bvs.append({"buffer": 0, "byteOffset": len(new_bin), "byteLength": ln})
            new_bin.extend(blob[off : off + ln])
            new_acc = dict(acc)
            new_acc["bufferView"] = new_bv_idx
            acc_map[old_idx] = len(new_accs)
            new_accs.append(new_acc)

        new_anim = {
            "name": name,
            "channels": anim["channels"],
            "samplers": [
                {
                    "input": acc_map[s["input"]],
                    "output": acc_map[s["output"]],
                    **({"interpolation": s["interpolation"]} if "interpolation" in s else {}),
                }
                for s in anim["samplers"]
            ],
        }
        new_nodes = [
            {k: v for k, v in nd.items() if k not in ("mesh", "skin")}
            for nd in gltf.get("nodes", [])
        ]
        scene_idx = gltf.get("scene", 0)
        scene_nodes = [
            idx
            for idx in gltf["scenes"][scene_idx]["nodes"]
            if "mesh" not in gltf["nodes"][idx]
        ]
        new_skin = dict(skin)
        if "inverseBindMatrices" in skin:
            new_skin["inverseBindMatrices"] = acc_map[skin["inverseBindMatrices"]]
        clip_doc = {
            "asset": {"version": "2.0", "generator": "asset-studio pack_engine_glb"},
            "scene": 0,
            "scenes": [{"nodes": scene_nodes}],
            "nodes": new_nodes,
            "skins": [new_skin],
            "animations": [new_anim],
            "accessors": new_accs,
            "bufferViews": new_bvs,
            "buffers": [{"byteLength": len(new_bin)}],
        }
        dst = out_dir / f"{safe_name}.glb"
        _write_glb(dst, clip_doc, bytes(new_bin))
        written.append(dst)
    return written


def pack_bbsplat_to_engine_glb(
    manifest_path: Path,
    out_glb: Path,
    out_clips_dir: Optional[Path] = None,
    set_albedo_atlas: bool = True,
    mixamo_ref: Optional[Path] = None,
) -> dict:
    manifest_path = Path(manifest_path)
    base_dir = manifest_path.parent
    manifest = json.loads(manifest_path.read_text())

    core_name = manifest.get("core") or manifest.get("core_mesh")
    body_name = manifest.get("body") or manifest.get("billboards")
    atlas_name = manifest.get("atlas")
    if not (core_name and body_name and atlas_name):
        raise ValueError(f"{manifest_path}: manifest must specify core, body, and atlas")

    core_glb = base_dir / core_name
    bbbin_path = base_dir / body_name
    atlas_path = base_dir / atlas_name

    clip_files: List[Path] = []
    if out_clips_dir is not None:
        clip_files = _export_clip_packs(core_glb, out_clips_dir)

    gltf, blob = _read_glb(core_glb)
    bin_buf = bytearray(blob)

    # Engine splat_glb.rs refuses GLBs that carry animations beside splat primitives.
    gltf.pop("animations", None)

    hdr, recs, bbbin_joints = _read_bbbin(bbbin_path)
    atlas_bytes = atlas_path.read_bytes()
    with Image.open(atlas_path) as im:
        atlas_w, atlas_h = im.size

    # Locate primary mesh & mark all triangle primitives (body + any bundled weapon/prop meshes)
    mesh = gltf["meshes"][0]
    base_prim = mesh["primitives"][0]
    for prim in mesh["primitives"]:
        prim.setdefault("extras", {})["splatBaseMesh"] = True

    # Ensure base mesh material is double-sided, non-metallic matte paint for Engine lighting
    for mat in gltf.get("materials", []):
        mat["doubleSided"] = True
        pbr = mat.setdefault("pbrMetallicRoughness", {})
        pbr.setdefault("metallicFactor", 0.0)
        pbr.setdefault("roughnessFactor", 0.85)

    # Read base mesh vertices & normals for per-card surface normals (Engine lighting)
    base_pos = _read_accessor(gltf, blob, base_prim["attributes"]["POSITION"]).astype(np.float32)
    if "NORMAL" in base_prim["attributes"]:
        base_nrm = _read_accessor(gltf, blob, base_prim["attributes"]["NORMAL"]).astype(np.float32)
    else:
        base_nrm = np.tile(np.array([0.0, 0.0, 1.0], dtype=np.float32), (len(base_pos), 1))

    # Align card skinning joints to the core GLB's skin joints
    skin = (gltf.get("skins") or [None])[0]
    core_joint_names = [gltf["nodes"][j].get("name", f"joint_{i}") for i, j in enumerate(skin["joints"])] if skin else []

    xyz = np.asarray(recs["xyz"], dtype=np.float32)
    rot, scale = _tangent_vectors_to_rot_scale(recs["tu"], recs["tv"])
    tile_xy = np.asarray(recs["tile_xy"], dtype=np.uint16)

    # Compute nearest base-mesh surface normal for each card (points out of figure for Engine lighting)
    _, nn_idx = cKDTree(base_pos).query(xyz)
    card_nrm = base_nrm[nn_idx].astype(np.float32)
    card_nrm_len = np.linalg.norm(card_nrm, axis=1, keepdims=True)
    card_nrm = np.where(card_nrm_len > 1e-6, card_nrm / np.maximum(card_nrm_len, 1e-6), np.array([0.0, 0.0, 1.0], dtype=np.float32))

    # Build card attributes
    pos_acc = _append_accessor(gltf, bin_buf, xyz, 5126, "VEC3", with_bounds=True)
    rot_acc = _append_accessor(gltf, bin_buf, rot, 5126, "VEC4")
    scl_acc = _append_accessor(gltf, bin_buf, scale, 5126, "VEC2")
    tile_acc = _append_accessor(gltf, bin_buf, tile_xy, 5123, "VEC2")
    nrm_acc = _append_accessor(gltf, bin_buf, card_nrm, 5126, "VEC3")

    card_attrs: Dict[str, int] = {
        "POSITION": pos_acc,
        "_ROTATION": rot_acc,
        "_SCALE": scl_acc,
        "_TILE_ORIGIN": tile_acc,
        "_NORMAL": nrm_acc,
    }

    if skin is not None:
        has_bbbin_skin = bool(hdr["flags"] & 1) and len(bbbin_joints) > 0
        if has_bbbin_skin and bbbin_joints == core_joint_names:
            bones = np.asarray(recs["bones"], dtype=np.uint8)
            weights = np.asarray(recs["weights"], dtype=np.uint8)
        elif has_bbbin_skin and set(bbbin_joints).issubset(set(core_joint_names)):
            name_to_core = {n: i for i, n in enumerate(core_joint_names)}
            remap = np.array([name_to_core[n] for n in bbbin_joints], dtype=np.uint8)
            bones = remap[np.asarray(recs["bones"], dtype=np.int32)]
            weights = np.asarray(recs["weights"], dtype=np.uint8)
        else:
            # Fallback: copy skinning from nearest base-mesh vertex
            base_j = _read_accessor(gltf, blob, base_prim["attributes"]["JOINTS_0"])
            base_w = _read_accessor(gltf, blob, base_prim["attributes"]["WEIGHTS_0"])
            bones = np.asarray(base_j[nn_idx], dtype=np.uint8)
            if base_w.dtype == np.uint8:
                weights = np.asarray(base_w[nn_idx], dtype=np.uint8)
            else:
                w = np.clip(base_w[nn_idx].astype(np.float64), 0.0, 1.0)
                w /= np.maximum(w.sum(axis=1, keepdims=True), 1e-8)
                weights = np.round(w * 255.0).astype(np.uint8)

        if mixamo_ref is not None:
            bones, weights = _remap_gltf_to_mixamo(gltf, bin_buf, Path(mixamo_ref), bones, weights)
            core_joint_names = [gltf["nodes"][j].get("name", f"joint_{i}") for i, j in enumerate(gltf["skins"][0]["joints"])]

        # If core has >255 joints (unlikely), use uint16; for Parahuman 125 / Mixamo 22 / static 5 uint8 is exact.
        j_acc = _append_accessor(gltf, bin_buf, bones.astype(np.uint8), 5121, "VEC4")
        w_acc = _append_accessor(gltf, bin_buf, weights.astype(np.uint8), 5121, "VEC4", normalized=True)
        card_attrs["JOINTS_0"] = j_acc
        card_attrs["WEIGHTS_0"] = w_acc

    atlas_tex_idx = _append_png_texture(gltf, bin_buf, atlas_bytes)
    bbsplat_extras: dict = {
        "tilePx": int(hdr["tile_px"]),
        "atlasW": int(atlas_w),
        "atlasH": int(atlas_h),
        "atlasTexture": int(atlas_tex_idx),
    }
    if set_albedo_atlas:
        # Our painted 44-view textures are already soft ambient-lit diffuse paint; pointing albedoTexture
        # at the same atlas lets Engine's lit shader light cards cleanly alongside the PBR base mesh.
        bbsplat_extras["albedoTexture"] = int(atlas_tex_idx)

    card_prim = {
        "mode": 0,
        "attributes": card_attrs,
        "extras": {
            "splatKind": "billboard",
            "bbsplat": bbsplat_extras,
        },
    }
    mesh["primitives"].append(card_prim)

    # Update buffer length & write
    gltf["buffers"][0]["byteLength"] = len(bin_buf)
    out_glb = Path(out_glb)
    out_glb.parent.mkdir(parents=True, exist_ok=True)
    _write_glb(out_glb, gltf, bytes(bin_buf))

    return {
        "out_glb": str(out_glb),
        "bytes": out_glb.stat().st_size,
        "cards": int(len(xyz)),
        "joints": int(len(core_joint_names)),
        "tile_px": int(hdr["tile_px"]),
        "atlas_wh": [int(atlas_w), int(atlas_h)],
        "clips_exported": [str(p) for p in clip_files],
    }


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("manifest", type=Path, help="Path to *.bbsplat.json")
    ap.add_argument("out_glb", type=Path, help="Output Engine-native hybrid GLB path")
    ap.add_argument("--clips-dir", type=Path, default=None, help="Optional directory to export standalone clip-pack GLBs")
    ap.add_argument("--no-albedo-atlas", action="store_true", help="Omit extras.bbsplat.albedoTexture")
    ap.add_argument("--mixamo-ref", type=Path, default=None, help="Remap skeleton onto 22 Mixamo body bones using this reference GLB (e.g. shipped 393.glb)")
    args = ap.parse_args()

    info = pack_bbsplat_to_engine_glb(
        args.manifest,
        args.out_glb,
        out_clips_dir=args.clips_dir,
        set_albedo_atlas=not args.no_albedo_atlas,
        mixamo_ref=args.mixamo_ref,
    )
    print(json.dumps(info, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
