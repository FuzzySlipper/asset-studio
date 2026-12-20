#!/usr/bin/env python3
"""Transfer a rigged GLB skeleton, skin weights, and animation clips onto a
2K-textured Selective Hybrid body mesh + skinned BBSplat accent cards.

Produces a live animated Selective Hybrid bundle ready for Asset Studio Hub
(`viewer-splat`) and runtime engines:
  - `<stem>_core.glb`      Skinned glTF 2.0 body mesh (2K albedo, full skeleton, merged clips)
  - `<stem>.bbbin`         Skinned BBSplat accent cards bound to the exact same joint palette
  - `<stem>_atlas.png`     Packed RGBA8 billboard texture atlas
  - `<stem>.bbsplat.json`  Live WebGL2 preview manifest referencing all three

Coordinate frames:
  - Selective Hybrid training runs in normalized bake units (`transform.json`).
  - `rig_hybrid.py` converts both the 2K body mesh and the BBSplat accent cards back
    to scaffold metres via `(p_bake - t) / s @ R` so they share the exact rest-pose
    coordinate frame of the rigged Meshy/humanoid GLB (`y in [0, H]`, feet on `y = 0`).
"""
from __future__ import annotations

import argparse
import json
import struct
from pathlib import Path
from typing import Dict, List, Optional, Sequence, Tuple

import numpy as np
from scipy.sparse import csr_matrix
from scipy.sparse.csgraph import connected_components
from scipy.spatial import cKDTree

from .export_atlas import export_atlas, read_scaffold_skin


_CT_MAP = {
    5120: np.int8,
    5121: np.uint8,
    5122: np.int16,
    5123: np.uint16,
    5125: np.uint32,
    5126: np.float32,
}
_NC_MAP = {"SCALAR": 1, "VEC2": 2, "VEC3": 3, "VEC4": 4, "MAT4": 16}


def _read_glb(path: Path) -> Tuple[dict, bytes]:
    raw = path.read_bytes()
    if len(raw) < 20 or raw[:4] != b"glTF":
        raise ValueError(f"Not a valid GLB file: {path}")
    json_len = struct.unpack_from("<I", raw, 12)[0]
    doc = json.loads(raw[20 : 20 + json_len].decode("utf-8"))
    bin_off = 20 + json_len
    if bin_off + 8 <= len(raw):
        bin_len = struct.unpack_from("<I", raw, bin_off)[0]
        blob = raw[bin_off + 8 : bin_off + 8 + bin_len]
    else:
        blob = b""
    return doc, blob


def _read_accessor(doc: dict, blob: bytes, idx: int) -> np.ndarray:
    ac = doc["accessors"][idx]
    bv = doc["bufferViews"][ac["bufferView"]]
    nc = _NC_MAP[ac["type"]]
    dt = np.dtype(_CT_MAP[ac["componentType"]])
    off = bv.get("byteOffset", 0) + ac.get("byteOffset", 0)
    stride = bv.get("byteStride") or (nc * dt.itemsize)
    if stride == nc * dt.itemsize:
        arr = np.frombuffer(blob, dt, ac["count"] * nc, off).copy()
        arr = arr.reshape((ac["count"],) if nc == 1 else (ac["count"], nc))
    else:
        rows = [np.frombuffer(blob, dt, nc, off + k * stride).copy() for k in range(ac["count"])]
        arr = np.stack(rows, axis=0)
        if nc == 1:
            arr = arr.reshape(-1)
    return arr


def _bake_to_scaffold_metres(
    pts: np.ndarray,
    nrm: Optional[np.ndarray],
    transform_json: Optional[Path],
) -> Tuple[np.ndarray, Optional[np.ndarray]]:
    """Invert `p_bake = s * (R @ p_m) + t` back to scaffold metres."""
    if transform_json is None or not transform_json.exists():
        return pts.astype(np.float32), (nrm.astype(np.float32) if nrm is not None else None)
    tr = json.loads(transform_json.read_text(encoding="utf-8"))
    s = float(tr["scale"])
    R = np.asarray(tr["rotation"], dtype=np.float64)
    t = np.asarray(tr["translation"], dtype=np.float64)
    pts_m = ((pts.astype(np.float64) - t) / s) @ R
    nrm_m = None
    if nrm is not None:
        nrm_m = nrm.astype(np.float64) @ R
        nl = np.linalg.norm(nrm_m, axis=1, keepdims=True)
        nrm_m = (nrm_m / np.maximum(nl, 1e-8)).astype(np.float32)
    return pts_m.astype(np.float32), nrm_m


def transfer_skin_weights(
    target_v: np.ndarray,
    rig_glb: Path,
    k: int = 4,
    rigid_head_above_joint: bool = True,
) -> Tuple[np.ndarray, np.ndarray, List[str]]:
    """Smooth k=4 IDW bone-weight transfer from a rigged GLB onto target mesh vertices."""
    sv, sb, sw, joint_names = read_scaffold_skin(rig_glb)
    n_bones = len(joint_names)

    dists, nn = cKDTree(sv).query(target_v.astype(np.float64), k=k)
    if k == 1:
        dists = dists[:, None]
        nn = nn[:, None]
    inv_w = 1.0 / np.maximum(dists, 1e-4)
    inv_w /= inv_w.sum(axis=1, keepdims=True)

    dense = np.zeros((len(target_v), n_bones), dtype=np.float64)
    idx_all = np.arange(len(target_v))
    for ki in range(k):
        idx_k = nn[:, ki]
        wk = inv_w[:, ki]
        for slot in range(4):
            np.add.at(dense, (idx_all, sb[idx_k, slot]), wk * sw[idx_k, slot])

    top4 = np.argsort(-dense, axis=1)[:, :4].astype(np.uint16)
    w4 = np.take_along_axis(dense, top4.astype(np.int64), axis=1).astype(np.float32)
    w_sum = w4.sum(axis=1, keepdims=True)
    bad = w_sum[:, 0] <= 1e-8
    w4[~bad] /= w_sum[~bad]
    if np.any(bad):
        top4[bad] = 0
        w4[bad] = 0.0
        w4[bad, 0] = 1.0

    if rigid_head_above_joint:
        head_idx = next((i for i, n in enumerate(joint_names) if n in ("Head", "mixamorig:Head")), None)
        if head_idx is not None:
            head_verts = sv[(sb[:, 0] == head_idx) & (sw[:, 0] > 0.7)]
            if len(head_verts) > 0:
                hy_min = float(np.percentile(head_verts[:, 1], 18))
                hx_rad = float(np.percentile(np.abs(head_verts[:, 0]), 92))
                hz_min = float(np.percentile(head_verts[:, 2], 25))
                face_mask = (
                    (target_v[:, 1] > hy_min)
                    & (np.abs(target_v[:, 0]) < hx_rad)
                    & (target_v[:, 2] > hz_min)
                )
                top4[face_mask] = 0
                top4[face_mask, 0] = head_idx
                w4[face_mask] = 0.0
                w4[face_mask, 0] = 1.0

    return top4, w4, joint_names


def clean_arm_torso_bleed(
    v_m: np.ndarray,
    faces: np.ndarray,
    joints: np.ndarray,
    weights: np.ndarray,
    joint_names: Sequence[str],
    ibm_gltf: np.ndarray,
) -> Tuple[np.ndarray, np.ndarray, dict]:
    """Remove cross-gap skinning bleed between hanging arms/hands and torso/skirt/hips.

    Slices the mesh triangle graph horizontally just below armpit level using the
    rest-pose shoulder joints inferred from `inverseBindMatrices`. Below that slice,
    hanging arms/hands and the torso/skirt/legs form separate connected components:
      - Torso/skirt/leg vertices have all Arm/ForeArm/Hand weights stripped.
      - Arm/hand vertices have all Hips/Spine/Leg weights stripped.
    """
    name_to_j = {n: i for i, n in enumerate(joint_names)}
    arm_l = next((name_to_j[n] for n in ("LeftArm", "mixamorig:LeftArm") if n in name_to_j), None)
    arm_r = next((name_to_j[n] for n in ("RightArm", "mixamorig:RightArm") if n in name_to_j), None)
    hand_l = next((name_to_j[n] for n in ("LeftHand", "mixamorig:LeftHand") if n in name_to_j), None)
    hand_r = next((name_to_j[n] for n in ("RightHand", "mixamorig:RightHand") if n in name_to_j), None)
    hips_j = next((name_to_j[n] for n in ("Hips", "mixamorig:Hips") if n in name_to_j), 0)

    if arm_l is None or arm_r is None or hand_l is None or hand_r is None:
        return joints, weights, {"applied": False, "reason": "missing_arm_joints"}

    # glTF IBMs are stored column-major; transpose each 4x4 to row-major before inverting
    ibms = ibm_gltf.reshape(-1, 4, 4).transpose(0, 2, 1).astype(np.float64)
    try:
        rest_world = np.linalg.inv(ibms)[:, :3, 3]
    except np.linalg.LinAlgError:
        return joints, weights, {"applied": False, "reason": "singular_ibm"}

    height = float(v_m[:, 1].max() - v_m[:, 1].min())
    y_arm = min(float(rest_world[arm_l, 1]), float(rest_world[arm_r, 1]))

    # Weld UV-split vertices by 3D position (~0.1 mm tolerance) so UV seams never split
    # skirt/hip edges or fingers into separate components that escape bleed cleanup!
    v_quant = np.round(v_m.astype(np.float64) * 1e4).astype(np.int64)
    _, unique_idx, inv = np.unique(v_quant, axis=0, return_index=True, return_inverse=True)
    v_weld = v_m[unique_idx]
    n_w = len(v_weld)
    f_weld = inv[faces]

    # Automatically scan downward from armpit until both arms separate cleanly from torso/skirt
    chosen = None
    for drop_frac in (0.055, 0.075, 0.095, 0.115, 0.14):
        y_cut = y_arm - drop_frac * height
        lower_w = v_weld[:, 1] < y_cut
        f_low = f_weld[lower_w[f_weld[:, 0]] & lower_w[f_weld[:, 1]] & lower_w[f_weld[:, 2]]]
        if len(f_low) == 0:
            continue
        e0 = np.concatenate([f_low[:, 0], f_low[:, 1], f_low[:, 2]])
        e1 = np.concatenate([f_low[:, 1], f_low[:, 2], f_low[:, 0]])
        rows = np.concatenate([e0, e1])
        cols = np.concatenate([e1, e0])
        adj = csr_matrix((np.ones(len(rows), dtype=np.int8), (rows, cols)), shape=(n_w, n_w))
        _, labels_w = connected_components(adj, directed=False)
        labels = labels_w[inv]
        lower = v_m[:, 1] < y_cut
        lower_idx = np.where(lower)[0]
        if len(lower_idx) == 0:
            continue
        tree_low = cKDTree(v_m[lower_idx])
        hips_comp = int(labels[lower_idx[tree_low.query(rest_world[hips_j])[1]]])
        lh_comp = int(labels[lower_idx[tree_low.query(rest_world[hand_l])[1]]])
        rh_comp = int(labels[lower_idx[tree_low.query(rest_world[hand_r])[1]]])
        if lh_comp != hips_comp and rh_comp != hips_comp:
            chosen = (y_cut, lower, labels, hips_comp, lh_comp, rh_comp)
            break

    if chosen is None:
        return joints, weights, {
            "applied": False,
            "reason": "arms_connected_to_torso_below_armpit",
            "y_cut_m": round(y_arm - 0.14 * height, 4),
        }

    y_cut, lower, labels, hips_comp, lh_comp, rh_comp = chosen

    arm_bones = {
        name_to_j[n]
        for n in (
            "LeftArm", "LeftForeArm", "LeftHand",
            "RightArm", "RightForeArm", "RightHand",
            "mixamorig:LeftArm", "mixamorig:LeftForeArm", "mixamorig:LeftHand",
            "mixamorig:RightArm", "mixamorig:RightForeArm", "mixamorig:RightHand",
        )
        if n in name_to_j
    }
    body_bones = {
        name_to_j[n]
        for n in (
            "Hips", "Spine", "Spine01", "Spine02",
            "LeftUpLeg", "LeftLeg", "LeftFoot", "LeftToeBase",
            "RightUpLeg", "RightLeg", "RightFoot", "RightToeBase",
            "mixamorig:Hips", "mixamorig:Spine", "mixamorig:Spine1", "mixamorig:Spine2",
            "mixamorig:LeftUpLeg", "mixamorig:LeftLeg", "mixamorig:LeftFoot",
            "mixamorig:RightUpLeg", "mixamorig:RightLeg", "mixamorig:RightFoot",
        )
        if n in name_to_j
    }

    out_j = joints.copy()
    out_w = weights.copy()
    torso_cleaned = 0
    arm_cleaned = 0

    def _strip_bones(mask_v: np.ndarray, forbidden: set, fallback_bone: int) -> int:
        idxs = np.where(mask_v)[0]
        if len(idxs) == 0:
            return 0
        sub_j = out_j[idxs]
        sub_w = out_w[idxs]
        bad = np.isin(sub_j, list(forbidden)) & (sub_w > 0.0)
        affected = bad.any(axis=1)
        if not np.any(affected):
            return 0
        sub_w[bad] = 0.0
        sums = sub_w.sum(axis=1, keepdims=True)
        empty = sums[:, 0] <= 1e-6
        sub_w[~empty] /= sums[~empty]
        if np.any(empty):
            sub_j[empty] = 0
            sub_j[empty, 0] = fallback_bone
            sub_w[empty] = 0.0
            sub_w[empty, 0] = 1.0
        out_j[idxs] = sub_j
        out_w[idxs] = sub_w
        return int(affected.sum())

    if lh_comp != hips_comp and rh_comp != hips_comp:
        torso_mask = lower & (labels == hips_comp)
        torso_cleaned = _strip_bones(torso_mask, arm_bones, hips_j)
        arm_cleaned += _strip_bones(lower & (labels == lh_comp), body_bones, hand_l)
        arm_cleaned += _strip_bones(lower & (labels == rh_comp), body_bones, hand_r)
        return out_j, out_w, {
            "applied": True,
            "y_cut_m": round(y_cut, 4),
            "torso_verts_cleaned": torso_cleaned,
            "arm_verts_cleaned": arm_cleaned,
        }

    return out_j, out_w, {
        "applied": False,
        "reason": "arms_connected_to_torso_below_armpit",
        "y_cut_m": round(y_cut, 4),
    }


def _extract_skeleton_subgraph(rig_doc: dict, rig_blob: bytes) -> dict:
    """Extract the skeleton node tree (excluding original mesh nodes) and IBM bytes."""
    skin0 = rig_doc["skins"][0]
    joint_old_indices: List[int] = list(skin0["joints"])
    orig_nodes = rig_doc["nodes"]

    # Collect all ancestors of joint nodes (e.g. Armature root with scale [0.01,0.01,0.01])
    parent_of: Dict[int, int] = {}
    for pi, nd in enumerate(orig_nodes):
        for ci in nd.get("children", []):
            parent_of[ci] = pi

    keep_set = set(joint_old_indices)
    if "skeleton" in skin0:
        keep_set.add(skin0["skeleton"])
    for j in list(keep_set):
        cur = j
        while cur in parent_of:
            cur = parent_of[cur]
            keep_set.add(cur)

    # Preserve deterministic order
    keep_sorted = sorted(keep_set)
    old_to_new = {old_i: new_i for new_i, old_i in enumerate(keep_sorted)}

    new_nodes: List[dict] = []
    name_to_new: Dict[str, int] = {}
    for old_i in keep_sorted:
        src = orig_nodes[old_i]
        nd: dict = {}
        for k in ("name", "translation", "rotation", "scale", "matrix"):
            if k in src:
                nd[k] = src[k]
        kids = [old_to_new[c] for c in src.get("children", []) if c in old_to_new]
        if kids:
            nd["children"] = kids
        new_i = len(new_nodes)
        new_nodes.append(nd)
        if "name" in nd:
            name_to_new[nd["name"]] = new_i

    # Root skeleton nodes (kept nodes whose parent was not kept)
    skel_roots = [old_to_new[i] for i in keep_sorted if parent_of.get(i) not in keep_set]
    new_joints = [old_to_new[j] for j in joint_old_indices]
    ibm_arr = _read_accessor(rig_doc, rig_blob, skin0["inverseBindMatrices"]).astype(np.float32)

    return {
        "nodes": new_nodes,
        "roots": skel_roots,
        "joints": new_joints,
        "name_to_new": name_to_new,
        "skeleton_root": old_to_new[skin0["skeleton"]] if "skeleton" in skin0 and skin0["skeleton"] in old_to_new else skel_roots[0],
        "ibm": ibm_arr,
        "joint_names": [orig_nodes[j].get("name", f"joint_{k}") for k, j in enumerate(joint_old_indices)],
    }


def _synthesize_idle_clip(skel: dict, duration_s: float = 3.2, fps: int = 24) -> Optional[dict]:
    """Synthesize a gentle, natural breathing & subtle head-sway Idle clip on the extracted skeleton."""
    name_to_idx = skel["name_to_new"]
    nodes = skel["nodes"]
    spine_i = next((name_to_idx[n] for n in ("Spine01", "Spine02", "Spine") if n in name_to_idx), None)
    head_i = next((name_to_idx[n] for n in ("Head", "mixamorig:Head") if n in name_to_idx), None)
    if spine_i is None and head_i is None:
        return None

    n_frames = max(2, int(round(duration_s * fps)) + 1)
    times = np.linspace(0.0, duration_s, n_frames, dtype=np.float32)
    phase = 2.0 * np.pi * (times / duration_s)

    def quat_mul(q1: np.ndarray, q2: np.ndarray) -> np.ndarray:
        x1, y1, z1, w1 = q1
        x2, y2, z2, w2 = q2
        return np.array([
            w1 * x2 + x1 * w2 + y1 * z2 - z1 * y2,
            w1 * y2 - x1 * z2 + y1 * w2 + z1 * x2,
            w1 * z2 + x1 * y2 - y1 * x2 + z1 * w2,
            w1 * w2 - x1 * x2 - y1 * y2 - z1 * z2,
        ], dtype=np.float32)

    def axis_quat(ax: Tuple[float, float, float], ang: float) -> np.ndarray:
        s = np.sin(0.5 * ang)
        c = np.cos(0.5 * ang)
        return np.array([ax[0] * s, ax[1] * s, ax[2] * s, c], dtype=np.float32)

    channels: List[dict] = []
    hips_i = next((name_to_idx[n] for n in ("Hips", "mixamorig:Hips") if n in name_to_idx), None)
    if hips_i is not None:
        base_t = np.asarray(nodes[hips_i].get("translation", [0.0, 0.0, 0.0]), dtype=np.float32)
        base_q = np.asarray(nodes[hips_i].get("rotation", [0.0, 0.0, 0.0, 1.0]), dtype=np.float32)
        t_vals = np.tile(base_t[None, :], (n_frames, 1)).astype(np.float32)
        q_vals = np.tile(base_q[None, :], (n_frames, 1)).astype(np.float32)
        channels.append({"node": hips_i, "path": "translation", "times": times, "values": t_vals})
        channels.append({"node": hips_i, "path": "rotation", "times": times, "values": q_vals})

    if spine_i is not None:
        base_q = np.asarray(nodes[spine_i].get("rotation", [0.0, 0.0, 0.0, 1.0]), dtype=np.float32)
        rots = np.stack([
            quat_mul(base_q, axis_quat((1.0, 0.0, 0.0), float(0.022 * np.sin(p))))
            for p in phase
        ], axis=0).astype(np.float32)
        channels.append({"node": spine_i, "path": "rotation", "times": times, "values": rots})

    if head_i is not None:
        base_q = np.asarray(nodes[head_i].get("rotation", [0.0, 0.0, 0.0, 1.0]), dtype=np.float32)
        rots = np.stack([
            quat_mul(
                quat_mul(base_q, axis_quat((0.0, 1.0, 0.0), float(0.055 * np.sin(p)))),
                axis_quat((1.0, 0.0, 0.0), float(0.015 * np.sin(2.0 * p))),
            )
            for p in phase
        ], axis=0).astype(np.float32)
        channels.append({"node": head_i, "path": "rotation", "times": times, "values": rots})

    return {"name": "Idle", "channels": channels}


def _extract_clips_from_glb(
    clip_glb: Path,
    clip_name: str,
    target_name_to_idx: Dict[str, int],
) -> List[dict]:
    """Read animations from a clip GLB and remap channel target nodes by joint name."""
    doc, blob = _read_glb(clip_glb)
    src_nodes = doc.get("nodes", [])
    out: List[dict] = []
    for ai, anim in enumerate(doc.get("animations", [])):
        name = clip_name if len(doc.get("animations", [])) == 1 else f"{clip_name}_{ai}"
        channels = []
        for ch in anim.get("channels", []):
            tgt = ch.get("target", {})
            src_ni = tgt.get("node")
            path = tgt.get("path")
            if src_ni is None or path not in ("translation", "rotation", "scale"):
                continue
            jname = src_nodes[src_ni].get("name")
            if jname not in target_name_to_idx:
                continue
            samp = anim["samplers"][ch["sampler"]]
            times = _read_accessor(doc, blob, samp["input"]).astype(np.float32).reshape(-1)
            vals = _read_accessor(doc, blob, samp["output"]).astype(np.float32)
            channels.append({
                "node": target_name_to_idx[jname],
                "path": path,
                "interpolation": samp.get("interpolation", "LINEAR"),
                "times": times,
                "values": vals,
            })
        if channels:
            out.append({"name": name, "channels": channels})
    return out


def build_rigged_core_glb(
    body_dir: Path,
    rig_glb: Path,
    transform_json: Optional[Path],
    out_glb: Path,
    clip_specs: Sequence[Tuple[str, Path]] = (),
    add_idle: bool = True,
) -> dict:
    """Build a skinned, animated glTF 2.0 core GLB from `body_mesh.npz` + `body_albedo.png`."""
    d = np.load(body_dir / "body_mesh.npz")
    V_m, N_m = _bake_to_scaffold_metres(d["body_V"], d["body_N"], transform_json)
    F = d["body_F"].astype(np.uint32)
    UV = d["body_UV"].astype(np.float32)
    tex_bytes = (body_dir / "body_albedo.png").read_bytes()

    joints_u16, weights_f32, joint_names = transfer_skin_weights(V_m, rig_glb, k=4)
    rig_doc, rig_blob = _read_glb(rig_glb)
    skel = _extract_skeleton_subgraph(rig_doc, rig_blob)
    joints_u16, weights_f32, bleed_report = clean_arm_torso_bleed(
        V_m, F, joints_u16, weights_f32, joint_names, skel["ibm"]
    )

    # Mirror the source rig's hierarchy: attach the SkinnedMesh node as a child of the
    # skeleton root (e.g. Armature) so Blender, Three.js, and Rusty Engine all evaluate
    # the exact same bind frame in rest pose AND animated clips!
    nodes = [dict(n) for n in skel["nodes"]]
    mesh_node_idx = len(nodes)
    nodes.append({"name": "selective_hybrid_body", "mesh": 0, "skin": 0})
    root_idx = skel["roots"][0]
    root_kids = list(nodes[root_idx].get("children", []))
    root_kids.append(mesh_node_idx)
    nodes[root_idx]["children"] = root_kids
    scene_nodes = list(skel["roots"])

    # Collect animations (Idle + requested clips)
    raw_clips: List[dict] = []
    if add_idle:
        idle = _synthesize_idle_clip(skel)
        if idle is not None:
            raw_clips.append(idle)
    for cname, cpath in clip_specs:
        if cpath.exists():
            raw_clips.extend(_extract_clips_from_glb(cpath, cname, skel["name_to_new"]))

    # Binary buffer packer (4-byte aligned)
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

    def add_acc(
        arr: np.ndarray,
        comp_type: int,
        acc_type: str,
        target: Optional[int] = None,
        with_minmax: bool = False,
    ) -> int:
        bv_i = add_view(np.ascontiguousarray(arr).tobytes(), target=target)
        ac: dict = {
            "bufferView": bv_i,
            "componentType": comp_type,
            "count": int(arr.shape[0]),
            "type": acc_type,
        }
        if with_minmax:
            if arr.ndim == 1:
                ac["min"] = [float(arr.min())]
                ac["max"] = [float(arr.max())]
            else:
                ac["min"] = [float(x) for x in arr.min(axis=0)]
                ac["max"] = [float(x) for x in arr.max(axis=0)]
        idx = len(accessors)
        accessors.append(ac)
        return idx

    acc_pos = add_acc(V_m, 5126, "VEC3", target=34962, with_minmax=True)
    acc_nrm = add_acc(N_m, 5126, "VEC3", target=34962)
    acc_uv = add_acc(UV, 5126, "VEC2", target=34962)
    acc_jnt = add_acc(joints_u16, 5123, "VEC4", target=34962)
    acc_wgt = add_acc(weights_f32, 5126, "VEC4", target=34962)
    acc_idx = add_acc(F.reshape(-1), 5125, "SCALAR", target=34963)
    acc_ibm = add_acc(skel["ibm"].astype(np.float32), 5126, "MAT4")
    bv_img = add_view(tex_bytes, target=None)

    animations: List[dict] = []
    for clip in raw_clips:
        samplers = []
        channels = []
        for ch in clip["channels"]:
            t_acc = add_acc(ch["times"].astype(np.float32), 5126, "SCALAR", with_minmax=True)
            v = ch["values"].astype(np.float32)
            v_type = "VEC4" if ch["path"] == "rotation" else "VEC3"
            v_acc = add_acc(v, 5126, v_type)
            s_idx = len(samplers)
            samplers.append({
                "input": t_acc,
                "output": v_acc,
                "interpolation": ch.get("interpolation", "LINEAR"),
            })
            channels.append({
                "sampler": s_idx,
                "target": {"node": int(ch["node"]), "path": ch["path"]},
            })
        animations.append({"name": clip["name"], "samplers": samplers, "channels": channels})

    bin_blob = b"".join(parts)
    gltf = {
        "asset": {"version": "2.0", "generator": "asset-studio-selective-hybrid-rig"},
        "scene": 0,
        "scenes": [{"name": "Scene", "nodes": scene_nodes}],
        "nodes": nodes,
        "meshes": [{
            "name": "selective_hybrid_body",
            "primitives": [{
                "attributes": {
                    "POSITION": acc_pos,
                    "NORMAL": acc_nrm,
                    "TEXCOORD_0": acc_uv,
                    "JOINTS_0": acc_jnt,
                    "WEIGHTS_0": acc_wgt,
                },
                "indices": acc_idx,
                "material": 0,
            }],
        }],
        "skins": [{
            "name": "Armature",
            "joints": skel["joints"],
            "inverseBindMatrices": acc_ibm,
        }],
        "materials": [{
            "name": "baked_2k_pbr",
            "doubleSided": False,
            "pbrMetallicRoughness": {
                "baseColorTexture": {"index": 0},
                "metallicFactor": 0.0,
                "roughnessFactor": 0.9,
            },
        }],
        "textures": [{"sampler": 0, "source": 0}],
        "samplers": [{"magFilter": 9729, "minFilter": 9987, "wrapS": 33071, "wrapT": 33071}],
        "images": [{"bufferView": bv_img, "mimeType": "image/png"}],
        "accessors": accessors,
        "bufferViews": buffer_views,
        "buffers": [{"byteLength": len(bin_blob)}],
    }
    if animations:
        gltf["animations"] = animations

    json_bytes = json.dumps(gltf, separators=(",", ":")).encode("utf-8")
    jpad = (4 - (len(json_bytes) % 4)) % 4
    json_bytes += b" " * jpad
    total_len = 12 + 8 + len(json_bytes) + 8 + len(bin_blob)
    glb = (
        struct.pack("<III", 0x46546C67, 2, total_len)
        + struct.pack("<II", len(json_bytes), 0x4E4F534A)
        + json_bytes
        + struct.pack("<II", len(bin_blob), 0x004E4942)
        + bin_blob
    )
    out_glb.parent.mkdir(parents=True, exist_ok=True)
    out_glb.write_bytes(glb)

    return {
        "core_glb": str(out_glb),
        "bytes": len(glb),
        "vertices": int(len(V_m)),
        "triangles": int(len(F)),
        "joints": len(joint_names),
        "joint_names": joint_names,
        "clips": [a["name"] for a in animations],
        "height_m": round(float(V_m[:, 1].max() - V_m[:, 1].min()), 4),
        "bleed_cleanup": bleed_report,
    }


def export_rigged_selective_hybrid(
    body_dir: Path,
    accent_npz: Path,
    rig_glb: Path,
    transform_json: Optional[Path],
    out_dir: Path,
    stem: str,
    display_name: str,
    clip_specs: Sequence[Tuple[str, Path]] = (),
    add_idle: bool = True,
) -> dict:
    """Export a complete rigged, animated Selective Hybrid preview & runtime bundle."""
    out_dir.mkdir(parents=True, exist_ok=True)

    # 1. Build skinned, animated 2K body core GLB in scaffold metres
    core_name = f"{stem}_core.glb"
    core_meta = build_rigged_core_glb(
        body_dir=body_dir,
        rig_glb=rig_glb,
        transform_json=transform_json,
        out_glb=out_dir / core_name,
        clip_specs=clip_specs,
        add_idle=add_idle,
    )

    # 2. Export skinned BBSplat accent cards (.bbbin + atlas) bound to the exact same skeleton
    raw_bb_dir = out_dir / "_bb_tmp"
    bb_meta = export_atlas(
        accent_npz,
        raw_bb_dir,
        scaffold_glb=rig_glb,
        transform_json=transform_json,
        save_f16=False,
    )
    body_bin_name = f"{stem}.bbbin"
    atlas_name = f"{stem}_atlas.png"
    (raw_bb_dir / "billboards.bbbin").replace(out_dir / body_bin_name)
    (raw_bb_dir / "atlas_rgba8.png").replace(out_dir / atlas_name)
    # Clean temporary folder
    for leftover in raw_bb_dir.iterdir():
        leftover.unlink()
    raw_bb_dir.rmdir()

    # 3. Write live bbsplat-preview-v1 manifest
    manifest_name = f"{stem}.bbsplat.json"
    manifest = {
        "format": "bbsplat-preview-v1",
        "name": display_name,
        "body": body_bin_name,
        "atlas": atlas_name,
        "tile_px": int(bb_meta["tile_px"]),
        "grid_wh": list(bb_meta["grid_wh"]),
        "core": core_name,
        "rigged": True,
        "joints": core_meta["joints"],
        "clips": core_meta["clips"],
    }
    (out_dir / manifest_name).write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")

    return {
        "manifest": str(out_dir / manifest_name),
        "core": core_meta,
        "billboards": {
            "num_billboards": bb_meta["num_billboards"],
            "atlas_wh": bb_meta["atlas_wh"],
            "skinned": True,
            "head_rigid_count": bb_meta.get("skinning", {}).get("head_rigid_count", 0),
        },
    }


def _parse_clip_arg(raw: str) -> Tuple[str, Path]:
    if "=" not in raw:
        p = Path(raw)
        return p.stem, p
    name, path = raw.split("=", 1)
    return name.strip(), Path(path.strip())


def main() -> None:
    ap = argparse.ArgumentParser(description="Rig a Selective Hybrid 2K body + BBSplat accent bundle")
    ap.add_argument("--body-dir", type=Path, required=True, help="Directory holding body_mesh.npz & body_albedo.png")
    ap.add_argument("--accent-npz", type=Path, required=True, help="Trained accent_model_exact.npz")
    ap.add_argument("--rig-glb", type=Path, required=True, help="Rigged humanoid GLB (e.g. Meshy rigged-glb.glb)")
    ap.add_argument("--transform", type=Path, default=None, help="Optional transform.json mapping bake units -> metres")
    ap.add_argument("--out-dir", type=Path, required=True, help="Output bundle directory")
    ap.add_argument("--stem", default="character-animated", help="Output filename stem")
    ap.add_argument("--name", default="Animated Selective Hybrid", help="Human display name in .bbsplat.json")
    ap.add_argument("--clip", action="append", default=[], help="Clip spec NAME=PATH.glb (repeatable)")
    ap.add_argument("--no-idle", action="store_true", help="Do not synthesize default breathing Idle clip")
    args = ap.parse_args()

    clips = [_parse_clip_arg(c) for c in args.clip]
    res = export_rigged_selective_hybrid(
        body_dir=args.body_dir,
        accent_npz=args.accent_npz,
        rig_glb=args.rig_glb,
        transform_json=args.transform,
        out_dir=args.out_dir,
        stem=args.stem,
        display_name=args.name,
        clip_specs=clips,
        add_idle=not args.no_idle,
    )
    print(json.dumps(res, indent=2))


if __name__ == "__main__":
    main()
