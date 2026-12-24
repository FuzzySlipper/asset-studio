#!/usr/bin/env python3
"""Transfer Asset Studio's canonical 125-bone Parahuman skeleton (including full
5-finger articulated hands, `breast_l/r`, `h_glute_l/r`, `h_armpit_l/r`,
`h_deltoid_l/r`, `h_pec_l/r`, and limb twist bones) onto a 50K Meshy Selective
Hybrid body mesh + skinned BBSplat accent cards.

How it works:
  1. Takes a bare Parahuman donor GLB (`--donor-posed`) exported in an A-pose matching
     the Meshy character's stance (`studio parahuman export-glb --surface styled`), plus
     the exact same recipe exported in standard bind pose (`--donor-rest --pose rest`).
  2. Evaluates the donor's posed anatomical skin mesh (`body.skin`) using all 8 skin
     influences (`JOINTS_0/1`, `WEIGHTS_0/1`) and aligns the Meshy 50K mesh onto it.
  3. Transfers 125-bone skin weights strictly within matching anatomical partitions
     (3D-welded connected components below armpit + explicit anterior chest/breast
     isolation zone so `breast_l/r` and `h_pec_l/r` never pick up `upperarm` bleed,
     and `h_glute_l/r` + `pelvis` never pick up `hand`/`forearm` bleed!).
  4. Applies exact inverse-LBS (`v_bind = inv(M_skin) @ v_posed`) to both the 50K body
     mesh AND the 3K BBSplat accent cards so the character sits cleanly in Parahuman's
     standard 41.8° bind pose and plays every native 125-bone Parahuman clip
     (`Standing-Idle`, `Walk`, `Wave`, `Jump`, `studio motion`, `weaponIk`) with zero
     retargeting offset — while also embedding a 1-frame `Concept-Pose` clip that
     reproduces the exact original Meshy A-pose to 0.000 mm!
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

from .export_atlas import export_atlas, write_billboard_bin
from .rig_hybrid import _bake_to_scaffold_metres, _read_accessor, _read_glb


_LEFT_ARM_BONES = {
    "upperarm_l", "lowerarm_l", "hand_l",
    "upperarm_twist_01_l", "upperarm_twist_02_l",
    "lowerarm_twist_01_l", "lowerarm_twist_02_l",
    "h_elbow_l", "h_bicep_l", "h_forearm_l", "h_armtop_l",
    "index_01_l", "index_02_l", "index_03_l",
    "middle_01_l", "middle_02_l", "middle_03_l",
    "pinky_01_l", "pinky_02_l", "pinky_03_l",
    "ring_01_l", "ring_02_l", "ring_03_l",
    "thumb_01_l", "thumb_02_l", "thumb_03_l",
}
_RIGHT_ARM_BONES = {n[:-2] + "_r" for n in _LEFT_ARM_BONES}
_ALL_ARM_BONES = _LEFT_ARM_BONES | _RIGHT_ARM_BONES
_FINGER_BONES = {
    f"{f}_{seg}_{s}"
    for f in ("index", "middle", "ring", "pinky", "thumb")
    for seg in ("01", "02", "03")
    for s in ("l", "r")
}
_MESHY_TO_PARAHUMAN = {
    "Hips": "pelvis",
    "Spine": "spine_01",
    "Spine01": "spine_02",
    "Spine02": "spine_03",
    "neck": "neck_01",
    "Head": "head",
    "LeftShoulder": "clavicle_l",
    "LeftArm": "upperarm_l",
    "LeftForeArm": "lowerarm_l",
    "LeftHand": "hand_l",
    "RightShoulder": "clavicle_r",
    "RightArm": "upperarm_r",
    "RightForeArm": "lowerarm_r",
    "RightHand": "hand_r",
    "LeftUpLeg": "thigh_l",
    "LeftLeg": "calf_l",
    "LeftFoot": "foot_l",
    "LeftToeBase": "ball_l",
    "RightUpLeg": "thigh_r",
    "RightLeg": "calf_r",
    "RightFoot": "foot_r",
    "RightToeBase": "ball_r",
}
_SHOULDER_DEFORM_BONES = {
    "upperarm_l", "lowerarm_l", "hand_l", "upperarm_twist_01_l", "upperarm_twist_02_l",
    "h_deltoid_l", "h_deltfront_l", "h_deltrear_l", "h_armtop_l", "h_armpit_l",
    "upperarm_r", "lowerarm_r", "hand_r", "upperarm_twist_01_r", "upperarm_twist_02_r",
    "h_deltoid_r", "h_deltfront_r", "h_deltrear_r", "h_armtop_r", "h_armpit_r",
}


def _node_local_mat(nd: dict) -> np.ndarray:
    if "matrix" in nd:
        return np.asarray(nd["matrix"], dtype=np.float64).reshape(4, 4).T
    t = np.asarray(nd.get("translation", [0.0, 0.0, 0.0]), dtype=np.float64)
    q = np.asarray(nd.get("rotation", [0.0, 0.0, 0.0, 1.0]), dtype=np.float64)
    s = np.asarray(nd.get("scale", [1.0, 1.0, 1.0]), dtype=np.float64)
    x, y, z, w = q
    R = np.array([
        [1.0 - 2.0 * (y * y + z * z), 2.0 * (x * y - z * w), 2.0 * (x * z + y * w)],
        [2.0 * (x * y + z * w), 1.0 - 2.0 * (x * x + z * z), 2.0 * (y * z - x * w)],
        [2.0 * (x * z - y * w), 2.0 * (y * z + x * w), 1.0 - 2.0 * (x * x + y * y)],
    ], dtype=np.float64)
    M = np.eye(4, dtype=np.float64)
    M[:3, :3] = R * s[None, :]
    M[:3, 3] = t
    return M


def _extract_world_rot3(world_mat: np.ndarray) -> np.ndarray:
    """Extract an orthonormal 3x3 world rotation matrix from a 4x4 transform."""
    u, _, vt = np.linalg.svd(world_mat[:3, :3].astype(np.float64))
    R = u @ vt
    if np.linalg.det(R) < 0.0:
        u[:, -1] *= -1.0
        R = u @ vt
    return R


def _retarget_clip_channel(
    path: str,
    vals: np.ndarray,
    src_rest_t: np.ndarray,
    dst_rest_t: np.ndarray,
    W_src_parent: np.ndarray,
    W_src_joint: np.ndarray,
    W_dst_parent: np.ndarray,
    W_dst_joint: np.ndarray,
    height_ratio: float,
) -> np.ndarray:
    """Retarget a glTF animation channel between two skeletons sharing rest pose
    but potentially different local bone axes (e.g. MPFB-123 -> UE MetaHuman-84).

    When W_src == W_dst (identical skeleton bases), rotations pass through untouched
    and translations reduce to proportional rest-offset delta scaling.
    """
    from scipy.spatial.transform import Rotation

    P = W_dst_parent.T @ W_src_parent
    if path == "translation":
        delta_src = (vals.astype(np.float64) - src_rest_t[None, :]) * float(height_ratio)
        return (dst_rest_t[None, :] + (delta_src @ P.T)).astype(np.float32)

    if path == "rotation":
        C = W_src_joint.T @ W_dst_joint
        if np.allclose(P, np.eye(3), atol=1e-5) and np.allclose(C, np.eye(3), atol=1e-5):
            return vals.astype(np.float32)
        R_src = Rotation.from_quat(vals.astype(np.float64)).as_matrix()
        R_dst = np.einsum("ij,tjk,kl->til", P, R_src, C)
        q_dst = Rotation.from_matrix(R_dst).as_quat()
        for i in range(1, len(q_dst)):
            if float(np.dot(q_dst[i - 1], q_dst[i])) < 0.0:
                q_dst[i] = -q_dst[i]
        return q_dst.astype(np.float32)

    return vals.astype(np.float32)


def _compute_world_mats(doc: dict) -> List[np.ndarray]:
    nodes = doc["nodes"]
    parent: Dict[int, int] = {}
    for pi, nd in enumerate(nodes):
        for ci in nd.get("children", []):
            parent[ci] = pi
    cache: Dict[int, np.ndarray] = {}

    def get_w(i: int) -> np.ndarray:
        if i in cache:
            return cache[i]
        M = _node_local_mat(nodes[i])
        if i in parent:
            M = get_w(parent[i]) @ M
        cache[i] = M
        return M

    return [get_w(i) for i in range(len(nodes))]


def _read_parahuman_donor(donor_glb: Path) -> dict:
    """Read `body.skin` bind vertices, 8-bone skin weights, 125 joints, IBMs, and posed world transforms."""
    doc, blob = _read_glb(donor_glb)
    nodes = doc["nodes"]

    # Pick `body.skin` node if present; otherwise largest skinned mesh node
    skin_node = None
    best_v = -1
    for nd in nodes:
        if "mesh" in nd and "skin" in nd:
            m = doc["meshes"][nd["mesh"]]
            vc = doc["accessors"][m["primitives"][0]["attributes"]["POSITION"]]["count"]
            if nd.get("name") == "body.skin":
                skin_node = nd
                break
            if vc > best_v:
                best_v = vc
                skin_node = nd
    if skin_node is None:
        raise ValueError(f"No skinned mesh found in Parahuman donor GLB: {donor_glb}")

    skin = doc["skins"][skin_node["skin"]]
    joint_node_ids: List[int] = list(skin["joints"])
    joint_names = [nodes[ni].get("name", f"joint_{k}") for k, ni in enumerate(joint_node_ids)]

    prim = doc["meshes"][skin_node["mesh"]]["primitives"][0]
    attrs = prim["attributes"]
    v_bind = _read_accessor(doc, blob, attrs["POSITION"]).astype(np.float64)
    j0 = _read_accessor(doc, blob, attrs["JOINTS_0"]).astype(np.int32)
    w0 = _read_accessor(doc, blob, attrs["WEIGHTS_0"]).astype(np.float64)
    if "JOINTS_1" in attrs and "WEIGHTS_1" in attrs:
        j1 = _read_accessor(doc, blob, attrs["JOINTS_1"]).astype(np.int32)
        w1 = _read_accessor(doc, blob, attrs["WEIGHTS_1"]).astype(np.float64)
        j_all = np.concatenate([j0, j1], axis=1)
        w_all = np.concatenate([w0, w1], axis=1)
    else:
        j_all, w_all = j0, w0
    w_sum = np.maximum(w_all.sum(axis=1, keepdims=True), 1e-8)
    w_all = w_all / w_sum

    # glTF IBMs are column-major -> transpose to row-major 4x4
    ibm_gltf = _read_accessor(doc, blob, skin["inverseBindMatrices"]).astype(np.float32)
    ibms = ibm_gltf.reshape(-1, 4, 4).transpose(0, 2, 1).astype(np.float64)
    world_mats = _compute_world_mats(doc)
    posed_joint_world = np.stack([world_mats[ni] for ni in joint_node_ids], axis=0)
    t_pose = np.einsum("nij,njk->nik", posed_joint_world, ibms)  # [J, 4, 4]

    # Evaluate posed donor skin surface
    v_h = np.concatenate([v_bind, np.ones((len(v_bind), 1), dtype=np.float64)], axis=1)
    v_posed = np.zeros((len(v_bind), 3), dtype=np.float64)
    for k in range(j_all.shape[1]):
        wk = w_all[:, k]
        mask = wk > 0.0
        if not np.any(mask):
            continue
        Tk = t_pose[j_all[mask, k]]  # [M, 4, 4]
        pk = np.einsum("mij,mj->mi", Tk[:, :3, :], v_h[mask])
        v_posed[mask] += wk[mask, None] * pk

    return {
        "doc": doc,
        "blob": blob,
        "v_bind": v_bind,
        "v_posed": v_posed,
        "j_all": j_all,
        "w_all": w_all,
        "joint_names": joint_names,
        "joint_node_ids": joint_node_ids,
        "ibm_gltf": ibm_gltf,
        "posed_joint_world": posed_joint_world,
        "t_pose": t_pose,
    }


def _idw_transfer(
    query_pts: np.ndarray,
    src_pts: np.ndarray,
    src_j: np.ndarray,
    src_w: np.ndarray,
    n_bones: int,
    k: int = 6,
    max_influences: int = 8,
) -> Tuple[np.ndarray, np.ndarray]:
    """Smooth k-NN IDW bone-weight transfer returning top-M (joints_u16, weights_f32)."""
    k_eff = min(k, len(src_pts))
    dists, nn = cKDTree(src_pts).query(query_pts.astype(np.float64), k=k_eff)
    if k_eff == 1:
        dists = dists[:, None]
        nn = nn[:, None]
    inv_w = 1.0 / np.maximum(dists, 1e-4)
    inv_w /= inv_w.sum(axis=1, keepdims=True)

    dense = np.zeros((len(query_pts), n_bones), dtype=np.float64)
    idx_all = np.arange(len(query_pts))
    n_slots = src_j.shape[1]
    for ki in range(k_eff):
        idx_k = nn[:, ki]
        wk = inv_w[:, ki]
        for slot in range(n_slots):
            np.add.at(dense, (idx_all, src_j[idx_k, slot]), wk * src_w[idx_k, slot])

    m_inf = min(max_influences, n_bones)
    topm = np.argsort(-dense, axis=1)[:, :m_inf].astype(np.uint16)
    wm = np.take_along_axis(dense, topm.astype(np.int64), axis=1).astype(np.float32)
    if m_inf < max_influences:
        pad = max_influences - m_inf
        topm = np.pad(topm, ((0, 0), (0, pad)), constant_values=0)
        wm = np.pad(wm, ((0, 0), (0, pad)), constant_values=0.0)
    ws = wm.sum(axis=1, keepdims=True)
    bad = ws[:, 0] <= 1e-8
    wm[~bad] /= ws[~bad]
    if np.any(bad):
        topm[bad] = 0
        wm[bad] = 0.0
        wm[bad, 0] = 1.0
    return topm, wm


def _inverse_lbs_points(
    pts: np.ndarray,
    nrms: Optional[np.ndarray],
    joints: np.ndarray,
    weights: np.ndarray,
    t_pose: np.ndarray,
) -> Tuple[np.ndarray, Optional[np.ndarray]]:
    """Apply exact inverse-LBS `inv(sum_k w_k * T_pose[j_k])` to move posed vertices into standard bind pose."""
    n = len(pts)
    M = np.zeros((n, 4, 4), dtype=np.float64)
    for k in range(joints.shape[1]):
        M += weights[:, k : k + 1, None].astype(np.float64) * t_pose[joints[:, k]]
    M[:, 3, :] = [0.0, 0.0, 0.0, 1.0]
    M_inv = np.linalg.inv(M)
    pts_h = np.concatenate([pts.astype(np.float64), np.ones((n, 1), dtype=np.float64)], axis=1)
    pts_bind = np.einsum("nij,nj->ni", M_inv[:, :3, :], pts_h).astype(np.float32)
    nrms_bind = None
    if nrms is not None:
        # Normal transforms by inverse-transpose of M_inv[:3,:3] == M[:3,:3].T
        nb = np.einsum("nji,nj->ni", M[:, :3, :3], nrms.astype(np.float64))
        nl = np.linalg.norm(nb, axis=1, keepdims=True)
        nrms_bind = (nb / np.maximum(nl, 1e-8)).astype(np.float32)
    return pts_bind, nrms_bind


def _inverse_lbs_billboards(
    xyz: np.ndarray,
    tu: np.ndarray,
    tv: np.ndarray,
    joints: np.ndarray,
    weights: np.ndarray,
    t_pose: np.ndarray,
) -> Tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Un-deform posed billboard centers & tangent axes back into Parahuman standard bind pose."""
    n = len(xyz)
    M = np.zeros((n, 4, 4), dtype=np.float64)
    for k in range(joints.shape[1]):
        M += weights[:, k : k + 1, None].astype(np.float64) * t_pose[joints[:, k]]
    M[:, 3, :] = [0.0, 0.0, 0.0, 1.0]
    M_inv = np.linalg.inv(M)
    xyz_h = np.concatenate([xyz.astype(np.float64), np.ones((n, 1), dtype=np.float64)], axis=1)
    xyz_b = np.einsum("nij,nj->ni", M_inv[:, :3, :], xyz_h).astype(np.float32)
    tu_b = np.einsum("nij,nj->ni", M_inv[:, :3, :3], tu.astype(np.float64)).astype(np.float32)
    tv_b = np.einsum("nij,nj->ni", M_inv[:, :3, :3], tv.astype(np.float64)).astype(np.float32)
    return xyz_b, tu_b, tv_b


def _separate_fused_armpits(
    v_a: np.ndarray,
    n_a: np.ndarray,
    uv: np.ndarray,
    faces: np.ndarray,
    donor: dict,
) -> Tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray, dict]:
    """Detect & surgically separate Meshy-fused armpit bridges below the anatomical armpit.

    When a character's concept art has tight-hanging arms (~12° A-pose), marching-cubes
    reconstruction often fuses the inner bicep to the lateral ribcage 6-10 cm below the
    real anatomical armpit (`h_armpit_l/r`), producing a "batwing" skin web whenever the
    arm lifts in `Rest`, `Wave`, or `Jump`.

    This helper only activates when the natural arm/torso separation `y_cut` sits more than
    3 cm below `y_pit_target = y_armpit - 0.02 m`. It removes only the ~30-40 hidden bridge
    triangles per side straddling `|x| = x_cut` behind the anterior chest (`z < z_sh + 0.06`),
    and caps both the lateral ribcage and inner upper-arm rims watertight with skin-UV fan
    vertices so there are zero holes from any angle.
    """
    jnames: List[str] = donor["joint_names"]
    name_to_j = {n: i for i, n in enumerate(jnames)}
    p_world = donor["posed_joint_world"][:, :3, 3]
    for req in ("upperarm_l", "upperarm_r", "hand_l", "hand_r", "pelvis"):
        if req not in name_to_j:
            return v_a, n_a, uv, faces, {"armpit_slit": False}

    ua_l, ua_r = name_to_j["upperarm_l"], name_to_j["upperarm_r"]
    ha_l, ha_r = name_to_j["hand_l"], name_to_j["hand_r"]
    pelvis_j = name_to_j["pelvis"]

    y_sh = 0.5 * (float(p_world[ua_l, 1]) + float(p_world[ua_r, 1]))
    x_sh = 0.5 * (abs(float(p_world[ua_l, 0])) + abs(float(p_world[ua_r, 0])))
    z_sh = 0.5 * (float(p_world[ua_l, 2]) + float(p_world[ua_r, 2]))
    if "h_armpit_l" in name_to_j and "h_armpit_r" in name_to_j:
        y_pit = 0.5 * (float(p_world[name_to_j["h_armpit_l"], 1]) + float(p_world[name_to_j["h_armpit_r"], 1]))
        x_pit = 0.5 * (abs(float(p_world[name_to_j["h_armpit_l"], 0])) + abs(float(p_world[name_to_j["h_armpit_r"], 0])))
    else:
        y_pit = y_sh - 0.06
        x_pit = x_sh - 0.04
    y_top = y_pit - 0.02

    # Build 3D-welded graph to check whether arms already separate cleanly near y_top
    v_quant = np.round(v_a.astype(np.float64) * 1e4).astype(np.int64)
    _, uidx, inv = np.unique(v_quant, axis=0, return_index=True, return_inverse=True)
    v_weld = v_a[uidx]
    f_weld = inv[faces]

    def _is_separated(f_sub: np.ndarray, y_thr: float) -> bool:
        lw = v_weld[:, 1] < y_thr
        fl = f_sub[lw[f_sub[:, 0]] & lw[f_sub[:, 1]] & lw[f_sub[:, 2]]]
        if len(fl) == 0:
            return False
        e0 = np.concatenate([fl[:, 0], fl[:, 1], fl[:, 2]])
        e1 = np.concatenate([fl[:, 1], fl[:, 2], fl[:, 0]])
        adj = csr_matrix(
            (np.ones(len(e0) * 2, dtype=np.int8), (np.concatenate([e0, e1]), np.concatenate([e1, e0]))),
            shape=(len(v_weld), len(v_weld)),
        )
        _, lab = connected_components(adj, directed=False)
        li = np.where(lw)[0]
        t = cKDTree(v_weld[li])
        ch = int(lab[li[t.query(p_world[pelvis_j])[1]]])
        cl = int(lab[li[t.query(p_world[ha_l])[1]]])
        cr = int(lab[li[t.query(p_world[ha_r])[1]]])
        return cl != ch and cr != ch

    if _is_separated(f_weld, y_top - 0.025):
        return v_a, n_a, uv, faces, {"armpit_slit": False, "reason": "already_separated"}

    # Scan candidate vertical slit planes between x_pit and x_sh behind the anterior breasts
    fx = v_weld[f_weld][:, :, 0]
    fy = v_weld[f_weld][:, :, 1]
    fz = v_weld[f_weld][:, :, 2]
    z_max = z_sh + 0.06
    y_min_band = y_sh - 0.25

    chosen_x = None
    chosen_mask = None
    # Single-plane cut right through the hidden armpit bridge valley (`|x| = x_cut`) behind
    # the anterior chest (`z < z_sh + 0.06`): removes only ~30-35 fused crease triangles per
    # side while keeping 100% of the upper-arm bicep cylinder and ribcage wall intact!
    for x_cut in np.linspace(x_pit + 0.015, max(x_pit + 0.016, x_sh - 0.008), 8):
        in_y = (fy.min(axis=1) < y_top) & (fy.max(axis=1) > y_min_band)
        in_z = fz.mean(axis=1) < z_max
        cl = in_y & in_z & (fx.min(axis=1) < x_cut) & (fx.max(axis=1) > x_cut)
        cr = in_y & in_z & (fx.min(axis=1) < -x_cut) & (fx.max(axis=1) > -x_cut)
        rem = cl | cr
        if int(rem.sum()) == 0:
            continue
        if _is_separated(f_weld[~rem], y_top):
            chosen_x = float(x_cut)
            chosen_mask = rem
            break

    if chosen_x is None or chosen_mask is None:
        return v_a, n_a, uv, faces, {"armpit_slit": False, "reason": "no_clean_slit"}

    kept_f = faces[~chosen_mask]
    rem_f = faces[chosen_mask]

    # Drop any tiny orphaned sliver components (< 40 welded verts) severed loose by the slit so
    # zero dark floating splinters can hang off the upper arm when raised!
    kept_w0 = inv[kept_f]
    e0_full = np.concatenate([kept_w0[:, 0], kept_w0[:, 1], kept_w0[:, 2]])
    e1_full = np.concatenate([kept_w0[:, 1], kept_w0[:, 2], kept_w0[:, 0]])
    adj_full = csr_matrix(
        (np.ones(len(e0_full) * 2, dtype=np.int8), (np.concatenate([e0_full, e1_full]), np.concatenate([e1_full, e0_full]))),
        shape=(len(v_weld), len(v_weld)),
    )
    _, lab_full = connected_components(adj_full, directed=False)
    cc_sizes = np.bincount(lab_full)
    keep_tri_cc = cc_sizes[lab_full[kept_w0[:, 0]]] >= 40
    if not np.all(keep_tri_cc):
        rem_f = np.concatenate([rem_f, kept_f[~keep_tri_cc]], axis=0)
        kept_f = kept_f[keep_tri_cc]

    # Collect EVERY directed half-edge present in `kept_f` (in 3D-welded space)
    kept_w = inv[kept_f]
    kept_edges = set()
    for a, b, c in kept_w.tolist():
        kept_edges.add((a, b))
        kept_edges.add((b, c))
        kept_edges.add((c, a))

    # Collect ALL newly opened boundary half-edges `(u, w)` on `kept_f` whose reverse `(inv[w], inv[u])`
    # was removed in `rem_f` (NEVER skip edges straddling `y_top` — skipping them leaves an open
    # see-through hole straight through the armpit/torso whenever the arm lifts!).
    rem_edges_w = set()
    for a, b, c in inv[rem_f].tolist():
        rem_edges_w.add((a, b))
        rem_edges_w.add((b, c))
        rem_edges_w.add((c, a))

    # Map welded directed open edge (wu, ww) -> original vertex indices (u, w) on `kept_f`
    # For a kept face edge (a, b) with no reverse (b, a) in kept_edges, the cap triangle needs (b, a, c)
    # so the cap's boundary half-edge runs (b -> a), matching the open half-edge (a -> b) watertightly!
    open_by_w: Dict[Tuple[int, int], Tuple[int, int]] = {}
    for a, b, c in kept_f.tolist():
        for u, w in ((a, b), (b, c), (c, a)):
            wu, ww = int(inv[u]), int(inv[w])
            if wu == ww:
                continue
            if (ww, wu) not in kept_edges and (ww, wu) in rem_edges_w:
                # Cap edge runs (w -> u) to seal kept edge (u -> w)
                open_by_w[(ww, wu)] = (w, u)

    # Trace directed cap edges (ww -> wu) into connected boundary loops so EVERY single opened hole
    # (torso wall AND inner upper-arm wall on both R and L sides, including the top armpit arch!)
    # gets its own dedicated watertight UV-local fan cap.
    out_adj: Dict[int, List[int]] = {}
    for wa, wb in open_by_w:
        out_adj.setdefault(wa, []).append(wb)
    used_edges = set()
    loops: List[List[Tuple[int, int]]] = []
    for wa, wb in list(open_by_w.keys()):
        if (wa, wb) in used_edges:
            continue
        cur_loop: List[Tuple[int, int]] = [open_by_w[(wa, wb)]]
        used_edges.add((wa, wb))
        cur = wb
        while cur in out_adj:
            nxt = next((x for x in out_adj[cur] if (cur, x) not in used_edges), None)
            if nxt is None:
                break
            used_edges.add((cur, nxt))
            cur_loop.append(open_by_w[(cur, nxt)])
            cur = nxt
            if cur == wa:
                break
        loops.append(cur_loop)

    v_list = [v_a]
    n_list = [n_a]
    uv_list = [uv]
    cap_faces: List[Tuple[int, int, int]] = []
    next_v = len(v_a)

    for loop_edges in loops:
        if len(loop_edges) < 3:
            continue
        bverts = np.unique(np.asarray(loop_edges, dtype=np.int64).reshape(-1))
        pts_l = v_a[bverts]
        c_pos = pts_l.mean(axis=0).copy()
        sgn = 1.0 if float(c_pos[0]) >= 0.0 else -1.0
        is_arm = abs(float(c_pos[0])) > chosen_x
        x_nudge = (+0.005 * sgn) if is_arm else (-0.004 * sgn)
        if is_arm:
            x_med = float(np.median(pts_l[:, 0] * sgn))
            moved_w = set()
            for bv in bverts:
                wb = int(inv[bv])
                if wb in moved_w:
                    continue
                if v_a[bv, 0] * sgn < x_med and v_a[bv, 1] < y_top:
                    new_x = sgn * (0.35 * (v_a[bv, 0] * sgn) + 0.65 * (x_med + 0.004))
                    v_a[inv == wb, 0] = new_x
                    moved_w.add(wb)
            c_pos = v_a[bverts].mean(axis=0).copy()
        c_pos[0] += x_nudge
        nrm_x = -sgn if is_arm else sgn
        c_nrm = np.array([nrm_x, -0.25, 0.0], dtype=np.float32)
        c_nrm /= max(float(np.linalg.norm(c_nrm)), 1e-6)
        # Choose ONE clean cloth UV from the boundary loop's medoid vertex (minimizing median UV
        # distance to other loop vertices) and give every cap triangle 3 dedicated vertices at that
        # UV so NO closing-cap face can EVER span across unrelated UV islands on the 2K atlas!
        b_uvs = uv[bverts]
        dmat = np.linalg.norm(b_uvs[:, None, :] - b_uvs[None, :, :], axis=2)
        med_idx = int(np.argmin(np.median(dmat, axis=1)))
        cap_uv = b_uvs[med_idx].astype(np.float32)
        for u, w in loop_edges:
            v_list.append(np.stack([v_a[u], v_a[w], c_pos], axis=0))
            n_list.append(np.stack([c_nrm, c_nrm, c_nrm], axis=0))
            uv_list.append(np.stack([cap_uv, cap_uv, cap_uv], axis=0))
            # Half-edge (u -> w) is already opposite to the kept face edge (w -> u), so (u, w, c)
            # preserves exact manifold winding with zero inverted cap faces and zero UV stretch!
            cap_faces.append((next_v, next_v + 1, next_v + 2))
            next_v += 3

    v_out = np.concatenate(v_list, axis=0)
    n_out = np.concatenate(n_list, axis=0).astype(np.float32)
    uv_out = np.concatenate(uv_list, axis=0).astype(np.float32)
    if cap_faces:
        f_out = np.concatenate([kept_f, np.asarray(cap_faces, dtype=faces.dtype)], axis=0)
    else:
        f_out = kept_f

    return v_out, n_out, uv_out, f_out, {
        "armpit_slit": True,
        "y_top_m": round(y_top, 4),
        "x_cut_m": round(chosen_x, 4),
        "removed_bridge_tris": int(len(rem_f)),
        "cap_tris": len(cap_faces),
        "capped_loops": len(loops),
    }


def transfer_parahuman_weights(
    v_m: np.ndarray,
    faces: np.ndarray,
    donor: dict,
    k: int = 6,
    rigid_hands: bool = True,
    allow_held_weapon: bool = False,
) -> Tuple[np.ndarray, np.ndarray, dict]:
    """Partitioned anatomical 125-bone skin-weight transfer with chest/breast & glute isolation."""
    jnames: List[str] = donor["joint_names"]
    name_to_j = {n: i for i, n in enumerate(jnames)}
    n_bones = len(jnames)
    v_para = donor["v_posed"]
    j_para = donor["j_all"]
    w_para = donor["w_all"]
    p_world = donor["posed_joint_world"][:, :3, 3]

    # Classify Parahuman donor vertices by their dominant native bone
    dom_j = j_para[np.arange(len(j_para)), np.argmax(w_para, axis=1)]
    la_ids = {name_to_j[n] for n in _LEFT_ARM_BONES if n in name_to_j}
    ra_ids = {name_to_j[n] for n in _RIGHT_ARM_BONES if n in name_to_j}
    para_la = np.isin(dom_j, list(la_ids))
    para_ra = np.isin(dom_j, list(ra_ids))
    para_torso = ~(para_la | para_ra)

    # 3D-welded connected components on Meshy mesh below armpit (auto-scan y_cut downward)
    ua_l = name_to_j["upperarm_l"]
    ua_r = name_to_j["upperarm_r"]
    ha_l = name_to_j["hand_l"]
    ha_r = name_to_j["hand_r"]
    pelvis_j = name_to_j["pelvis"]
    clav_l = name_to_j["clavicle_l"]
    head_j = name_to_j["head"]

    height = float(v_m[:, 1].max() - v_m[:, 1].min())
    y_arm = min(float(p_world[ua_l, 1]), float(p_world[ua_r, 1]))

    v_quant = np.round(v_m.astype(np.float64) * 1e4).astype(np.int64)
    _, uidx, inv = np.unique(v_quant, axis=0, return_index=True, return_inverse=True)
    v_weld = v_m[uidx]
    f_weld = inv[faces]

    chosen = None
    for drop_frac in (0.042, 0.055, 0.075, 0.095, 0.115, 0.14):
        y_cut = y_arm - drop_frac * height
        lw = v_weld[:, 1] < y_cut
        fl = f_weld[lw[f_weld[:, 0]] & lw[f_weld[:, 1]] & lw[f_weld[:, 2]]]
        if len(fl) == 0:
            continue
        e0 = np.concatenate([fl[:, 0], fl[:, 1], fl[:, 2]])
        e1 = np.concatenate([fl[:, 1], fl[:, 2], fl[:, 0]])
        adj = csr_matrix(
            (np.ones(len(e0) * 2, dtype=np.int8), (np.concatenate([e0, e1]), np.concatenate([e1, e0]))),
            shape=(len(v_weld), len(v_weld)),
        )
        _, lab_w = connected_components(adj, directed=False)
        labels = lab_w[inv]
        lower = v_m[:, 1] < y_cut
        # Filter to major connected components (>= 80 verts) so tiny floating specks or xatlas
        # micro-islands near the hand/pelvis can never hijack c_hips, c_lh, or c_rh.
        comp_sizes = np.bincount(labels[lower], minlength=int(labels.max()) + 1)
        major_l = lower & (comp_sizes[labels] >= 80)
        l_idx = np.where(major_l if np.any(major_l) else lower)[0]
        if len(l_idx) == 0:
            continue
        tree_l = cKDTree(v_m[l_idx])
        c_hips = int(labels[l_idx[tree_l.query(p_world[pelvis_j])[1]]])
        c_lh = int(labels[l_idx[tree_l.query(p_world[ha_l])[1]]])
        c_rh = int(labels[l_idx[tree_l.query(p_world[ha_r])[1]]])
        if c_lh != c_hips and c_rh != c_hips:
            chosen = (y_cut, lower, labels, c_hips, c_lh, c_rh)
            break

    joints = np.zeros((len(v_m), 4), dtype=np.uint16)
    weights = np.zeros((len(v_m), 4), dtype=np.float32)

    if chosen is not None:
        y_cut, lower, labels, c_hips, c_lh, c_rh = chosen
        torso_low = lower & (labels == c_hips)
        la_low = lower & (labels == c_lh)
        ra_low = lower & (labels == c_rh)
        upper = ~(torso_low | la_low | ra_low)

        # 1. Torso / skirt / glutes / legs below armpit -> ONLY non-arm Parahuman skin!
        if np.any(torso_low):
            j_t, w_t = _idw_transfer(v_m[torso_low], v_para[para_torso], j_para[para_torso], w_para[para_torso], n_bones, k=k, max_influences=4)
            joints[torso_low], weights[torso_low] = j_t, w_t

        # 2. Left & right hanging arms/hands -> ONLY matching Parahuman arm/hand, with strict
        #    sleeve-vs-finger isolation so wide hanging medieval sleeve cuffs NEVER grab thumb/finger
        #    weights (which would rip the cuff open when fingers uncurl in rest pose!).
        finger_ids = {name_to_j[n] for n in _FINGER_BONES if n in name_to_j}
        is_para_finger = np.isin(dom_j, list(finger_ids))
        for arm_mask, para_arm_mask, hand_j, fore_name, upper_name, sgn in (
            (la_low, para_la, ha_l, "lowerarm_l", "upperarm_l", 1.0),
            (ra_low, para_ra, ha_r, "lowerarm_r", "upperarm_r", -1.0),
        ):
            if not np.any(arm_mask):
                continue
            pts_raw = v_m[arm_mask]
            wrist_p = p_world[hand_j]
            fore_j = name_to_j.get(fore_name)
            upper_j = name_to_j.get(upper_name)
            if fore_j is not None:
                u_arm = wrist_p - p_world[fore_j]
                u_arm = u_arm / max(float(np.linalg.norm(u_arm)), 1e-6)
            else:
                u_arm = np.array([0.0, -1.0, 0.0], dtype=np.float64)

            rel = pts_raw - wrist_p[None, :]
            along = rel @ u_arm
            para_side_fingers = para_arm_mask & is_para_finger
            if np.any(para_side_fingers):
                d_fing, _ = cKDTree(v_para[para_side_fingers]).query(pts_raw)
            else:
                d_fing = np.full(len(pts_raw), 1.0, dtype=np.float64)

            # Distal fingers/palm: past the wrist plane, within anatomical hand envelope (so NO
            # splayed thumb or fingertip ever falls back onto lowerarm_twist_02!), while still
            # keeping wide medial hanging medieval sleeves on the forearm.
            perp = np.linalg.norm(rel - along[:, None] * u_arm[None, :], axis=1)
            is_distal_hand = (
                (along >= 0.004)
                & (along <= 0.28)
                & (perp <= 0.16)
                & (sgn * (pts_raw[:, 0] - wrist_p[0]) >= -0.09)
            )
            # Rigid held-weapon detector: vertices protruding > 9.0 cm outside the ENTIRE arm
            # polyline (upperarm -> elbow -> wrist) AND past the elbow toward the hand must stay
            # 100% rigid on hand_j without EVER touching the bicep/upper arm!
            if fore_j is not None:
                el_p = p_world[fore_j]
                seg = wrist_p - el_p
                seg_l2 = max(float(np.dot(seg, seg)), 1e-8)
                t_fa = np.clip(np.sum((pts_raw - el_p[None, :]) * seg[None, :], axis=1) / seg_l2, 0.0, 1.0)
                d_fa = np.linalg.norm(pts_raw - (el_p[None, :] + t_fa[:, None] * seg[None, :]), axis=1)
                if upper_j is not None:
                    sh_p = p_world[upper_j]
                    seg_u = el_p - sh_p
                    seg_ul2 = max(float(np.dot(seg_u, seg_u)), 1e-8)
                    t_ua = np.clip(np.sum((pts_raw - sh_p[None, :]) * seg_u[None, :], axis=1) / seg_ul2, 0.0, 1.0)
                    d_ua = np.linalg.norm(pts_raw - (sh_p[None, :] + t_ua[:, None] * seg_u[None, :]), axis=1)
                    d_arm = np.minimum(d_fa, d_ua)
                else:
                    d_arm = d_fa
            else:
                d_arm = np.linalg.norm(rel, axis=1)
            d_wr = np.linalg.norm(rel, axis=1)
            if allow_held_weapon:
                is_held_weapon = (d_arm > 0.095) & (d_fing > 0.075) & ((d_wr > 0.14) | (along >= -0.02)) & (pts_raw[:, 1] < wrist_p[1] + 0.14)
            else:
                # Empty-hand green path: NEVER misclassify muscular rolled sleeves, leather bracers,
                # or chunky elbows as a "held weapon" welded onto hand_r/hand_l (caused 16-23cm
                # bracer/elbow splinters on npc-466!).
                is_held_weapon = np.zeros(len(pts_raw), dtype=bool)
            is_distal_hand = is_distal_hand & (~is_held_weapon)
            is_sleeve_arm = (~is_distal_hand) & (~is_held_weapon)

            # Keep sleeve cuffs strictly on forearm/upperarm bones (no finger/thumb bleed!)
            para_sleeve_pool = para_arm_mask & (~is_para_finger) & (dom_j != hand_j)
            if not np.any(para_sleeve_pool):
                para_sleeve_pool = para_arm_mask & (~is_para_finger)
            if not np.any(para_sleeve_pool):
                para_sleeve_pool = para_arm_mask

            arm_idx = np.where(arm_mask)[0]
            if np.any(is_sleeve_arm):
                j_s, w_s = _idw_transfer(
                    pts_raw[is_sleeve_arm],
                    v_para[para_sleeve_pool],
                    j_para[para_sleeve_pool],
                    w_para[para_sleeve_pool],
                    n_bones,
                    k=k,
                    max_influences=4,
                )
                joints[arm_idx[is_sleeve_arm]], weights[arm_idx[is_sleeve_arm]] = j_s, w_s

            if np.any(is_distal_hand):
                dh_idx = arm_idx[is_distal_hand]
                if rigid_hands:
                    # Keep the sculpted 5-finger hand rock-solid on hand_l/hand_r with a smooth
                    # wrist transition (along 4..26 mm) so mismatched Meshy-vs-MPFB2 finger splay
                    # can NEVER shear/origami fingers during bind-pose uncurl or animation clips.
                    a_dh = along[is_distal_hand]
                    t_hand = np.clip((a_dh - 0.004) / 0.022, 0.0, 1.0)
                    j_dh = np.zeros((len(dh_idx), 4), dtype=np.uint16)
                    w_dh = np.zeros((len(dh_idx), 4), dtype=np.float32)
                    full_h = t_hand >= 0.999
                    if np.any(full_h):
                        j_dh[full_h, 0] = hand_j
                        w_dh[full_h, 0] = 1.0
                    trans_h = ~full_h
                    if np.any(trans_h):
                        j_ws, w_ws = _idw_transfer(
                            pts_raw[is_distal_hand][trans_h],
                            v_para[para_sleeve_pool],
                            j_para[para_sleeve_pool],
                            w_para[para_sleeve_pool],
                            n_bones,
                            k=k,
                            max_influences=3,
                        )
                        th = t_hand[trans_h].astype(np.float32)
                        j_dh[trans_h, 0] = hand_j
                        w_dh[trans_h, 0] = th
                        j_dh[trans_h, 1:4] = j_ws[:, :3]
                        w_dh[trans_h, 1:4] = w_ws[:, :3] * (1.0 - th)[:, None]
                        w_sum = np.maximum(w_dh[trans_h].sum(axis=1, keepdims=True), 1e-8)
                        w_dh[trans_h] /= w_sum
                    joints[dh_idx], weights[dh_idx] = j_dh, w_dh
                else:
                    pts_h = pts_raw[is_distal_hand].copy()
                    para_rel = v_para[para_arm_mask] - wrist_p[None, :]
                    para_along = para_rel @ u_arm
                    in_hand_p_idx = np.where(para_arm_mask)[0][para_along >= 0.014]
                    in_hand_m_local = along[is_distal_hand] >= 0.014
                    if len(in_hand_p_idx) > 0 and np.any(in_hand_m_local):
                        h_shift = v_para[in_hand_p_idx].mean(axis=0) - pts_h[in_hand_m_local].mean(axis=0)
                        t_blend = np.clip((along[is_distal_hand] - 0.008) / 0.025, 0.0, 1.0)[:, None]
                        pts_h = pts_h + t_blend * h_shift[None, :]
                    j_h, w_h = _idw_transfer(
                        pts_h,
                        v_para[para_arm_mask],
                        j_para[para_arm_mask],
                        w_para[para_arm_mask],
                        n_bones,
                        k=k,
                        max_influences=4,
                    )
                    joints[dh_idx], weights[dh_idx] = j_h, w_h

            if np.any(is_held_weapon):
                hw_idx = arm_idx[is_held_weapon]
                joints[hw_idx] = 0
                joints[hw_idx, 0] = hand_j
                weights[hw_idx] = 0.0
                weights[hw_idx, 0] = 1.0

        # 3. Upper band (shoulders, armpits, chest/breasts, neck, head):
        #    Isolate the anterior & medial chest/breast envelope STRICTLY to non-arm torso/breast bones!
        z_sh = 0.5 * (float(p_world[ua_l, 2]) + float(p_world[ua_r, 2]))
        x_sh = 0.5 * (abs(float(p_world[ua_l, 0])) + abs(float(p_world[ua_r, 0])))
        y_clav = float(p_world[clav_l, 1])

        chest_iso = (
            upper
            & (v_m[:, 1] <= y_clav + 0.01)
            & (v_m[:, 2] >= z_sh + 0.008)
            & (np.abs(v_m[:, 0]) <= x_sh - 0.012)
        )
        # Also isolate rear upper-back/shoulder-blade medial band from arm bleed
        back_iso = (
            upper
            & (v_m[:, 1] <= y_clav)
            & (v_m[:, 2] <= z_sh - 0.015)
            & (np.abs(v_m[:, 0]) <= x_sh - 0.022)
        )
        torso_upper = chest_iso | back_iso
        shoulder_head = upper & (~torso_upper)

        if np.any(torso_upper):
            # Exclude shoulder/arm deform bones from the chest/breast donor pool
            sh_ids = {name_to_j[n] for n in _SHOULDER_DEFORM_BONES if n in name_to_j}
            para_chest_pure = para_torso & (~np.isin(dom_j, list(sh_ids)))
            j_c, w_c = _idw_transfer(v_m[torso_upper], v_para[para_chest_pure], j_para[para_chest_pure], w_para[para_chest_pure], n_bones, k=k, max_influences=4)
            joints[torso_upper], weights[torso_upper] = j_c, w_c

        if np.any(shoulder_head):
            j_u, w_u = _idw_transfer(v_m[shoulder_head], v_para, j_para, w_para, n_bones, k=k, max_influences=4)
            joints[shoulder_head], weights[shoulder_head] = j_u, w_u

        # 4. Gentle 2-iteration topology-aware smoothing STRICTLY on the upper deltoid dome
        #    above y_cut + 0.006 (NEVER smearing clavicle/spine_03 down onto the arm rim or cap!).
        smooth_band = (
            upper
            & (v_m[:, 1] >= y_cut + 0.006)
            & (v_m[:, 1] <= y_arm + 0.045)
            & (np.abs(v_m[:, 0]) >= x_sh - 0.035)
            & (~torso_upper)
        )
        if np.any(smooth_band):
            e0 = np.concatenate([f_weld[:, 0], f_weld[:, 1], f_weld[:, 2]])
            e1 = np.concatenate([f_weld[:, 1], f_weld[:, 2], f_weld[:, 0]])
            n_w = len(v_weld)
            adj = csr_matrix(
                (np.ones(len(e0) * 2, dtype=np.float32), (np.concatenate([e0, e1]), np.concatenate([e1, e0]))),
                shape=(n_w, n_w),
            )
            adj.data[:] = 1.0
            deg = np.maximum(np.asarray(adj.sum(axis=1)).ravel(), 1.0)
            dense_w = np.zeros((n_w, n_bones), dtype=np.float32)
            cnt_w = np.zeros(n_w, dtype=np.float32)
            np.add.at(cnt_w, inv, 1.0)
            for slot in range(4):
                np.add.at(dense_w, (inv, joints[:, slot]), weights[:, slot])
            dense_w /= np.maximum(cnt_w[:, None], 1.0)

            sb_w = np.zeros(n_w, dtype=bool)
            sb_w[inv[smooth_band]] = True
            for _ in range(2):
                nbr = (adj @ dense_w) / deg[:, None]
                dense_w[sb_w] = 0.6 * dense_w[sb_w] + 0.4 * nbr[sb_w]

            sb_idx = np.where(smooth_band)[0]
            dw_sb = dense_w[inv[sb_idx]]
            top4 = np.argsort(-dw_sb, axis=1)[:, :4].astype(np.uint16)
            w4 = np.take_along_axis(dw_sb, top4.astype(np.int64), axis=1).astype(np.float32)
            ws = np.maximum(w4.sum(axis=1, keepdims=True), 1e-8)
            joints[sb_idx] = top4
            weights[sb_idx] = w4 / ws

        report = {
            "partitioned": True,
            "y_cut_m": round(y_cut, 4),
            "torso_low_verts": int(torso_low.sum()),
            "left_arm_verts": int(la_low.sum()),
            "right_arm_verts": int(ra_low.sum()),
            "chest_back_isolated_verts": int(torso_upper.sum()),
            "shoulder_head_verts": int(shoulder_head.sum()),
            "shoulder_smoothed_verts": int(smooth_band.sum()),
        }
    else:
        joints, weights = _idw_transfer(v_m, v_para, j_para, w_para, n_bones, k=k, max_influences=4)
        report = {"partitioned": False, "reason": "arms_connected_to_torso"}

    # Rigid-lock front face window to `head` so eyes/mouth never shear
    head_pos = p_world[head_j]
    face_mask = (
        (v_m[:, 1] > head_pos[1] - 0.045)
        & (np.abs(v_m[:, 0] - head_pos[0]) < 0.095)
        & (v_m[:, 2] > head_pos[2] + 0.015)
    )
    if np.any(face_mask):
        joints[face_mask] = 0
        joints[face_mask, 0] = head_j
        weights[face_mask] = 0.0
        weights[face_mask, 0] = 1.0
    report["face_rigid_verts"] = int(face_mask.sum())

    if rigid_hands:
        for side_sfx, hj in (("_l", ha_l), ("_r", ha_r)):
            f_ids = [name_to_j[n] for n in _FINGER_BONES if n.endswith(side_sfx) and n in name_to_j]
            if f_ids:
                m = np.isin(joints, f_ids)
                if np.any(m):
                    joints[m] = hj

    # Count breast & glute & finger coverage for verification
    for tag, bnames in (
        ("breast_verts", ("breast_l", "breast_r")),
        ("glute_verts", ("h_glute_l", "h_glute_r", "h_glutelow_l", "h_glutelow_r")),
        ("finger_verts", tuple(n for n in jnames if any(n.startswith(f) for f in ("thumb_", "index_", "middle_", "ring_", "pinky_")))),
    ):
        ids = [name_to_j[n] for n in bnames if n in name_to_j]
        report[tag] = int((np.isin(joints, ids) & (weights > 0.05)).any(axis=1).sum())

    return joints, weights, report


def _extract_rest_skeleton_and_pose_clip(
    rest_glb: Path,
    posed_donor: dict,
    clip_pack_glbs: Sequence[Path],
    meshy_clip_glbs: Sequence[Tuple[str, Path]] = (),
) -> Tuple[dict, List[dict]]:
    """Build the clean 125-bone Parahuman rest skeleton from `rest_glb`, add a 1-frame
    `Concept-Pose` clip matching the posed donor, and adapt all clips from `clip_pack_glbs`."""
    rest_doc, rest_blob = _read_glb(rest_glb)
    orig_nodes = rest_doc["nodes"]

    # Pick body.skin's skin (125 joints)
    skin_node = next((nd for nd in orig_nodes if nd.get("name") == "body.skin" and "skin" in nd), None)
    skin0 = rest_doc["skins"][skin_node["skin"]] if skin_node else rest_doc["skins"][0]
    joint_old_ids: List[int] = list(skin0["joints"])

    parent_of: Dict[int, int] = {}
    for pi, nd in enumerate(orig_nodes):
        for ci in nd.get("children", []):
            parent_of[ci] = pi

    keep = set(joint_old_ids)
    # Also keep weapon sockets (socket.hand.L / R) if present!
    for i, nd in enumerate(orig_nodes):
        if str(nd.get("name", "")).startswith("socket."):
            keep.add(i)
    for j in list(keep):
        cur = j
        while cur in parent_of:
            cur = parent_of[cur]
            keep.add(cur)

    keep_sorted = sorted(keep)
    old_to_new = {oi: ni for ni, oi in enumerate(keep_sorted)}

    new_nodes: List[dict] = []
    name_to_new: Dict[str, int] = {}
    for oi in keep_sorted:
        src = orig_nodes[oi]
        nd: dict = {}
        for k in ("name", "translation", "rotation", "scale", "matrix"):
            if k in src:
                nd[k] = src[k]
        kids = [old_to_new[c] for c in src.get("children", []) if c in old_to_new]
        if kids:
            nd["children"] = kids
        ni = len(new_nodes)
        new_nodes.append(nd)
        if "name" in nd:
            name_to_new[nd["name"]] = ni

    skel_roots = [old_to_new[i] for i in keep_sorted if parent_of.get(i) not in keep]
    new_joints = [old_to_new[j] for j in joint_old_ids]
    ibm_arr = _read_accessor(rest_doc, rest_blob, skin0["inverseBindMatrices"]).astype(np.float32)
    joint_names = [orig_nodes[j].get("name", f"joint_{k}") for k, j in enumerate(joint_old_ids)]

    # Compute target rest pelvis Y for proportional root-translation scaling of clips
    rest_worlds = _compute_world_mats(rest_doc)
    pelvis_old = next(j for j in joint_old_ids if orig_nodes[j].get("name") == "pelvis")
    target_pelvis_y = float(rest_worlds[pelvis_old][1, 3])

    skel = {
        "nodes": new_nodes,
        "roots": skel_roots,
        "joints": new_joints,
        "name_to_new": name_to_new,
        "ibm": ibm_arr,
        "joint_names": joint_names,
    }

    clips: List[dict] = []

    # 1. Synthesize 1-frame `Concept-Pose` clip from posed donor's exact bone transforms
    donor_nodes = posed_donor["doc"]["nodes"]
    donor_by_name = {nd.get("name"): nd for nd in donor_nodes if nd.get("name")}
    t2 = np.array([0.0, 0.5], dtype=np.float32)
    cp_channels = []
    for jn in joint_names:
        if jn not in donor_by_name or jn not in name_to_new:
            continue
        dnd = donor_by_name[jn]
        tgt_i = name_to_new[jn]
        if "rotation" in dnd:
            q = np.asarray(dnd["rotation"], dtype=np.float32)
            cp_channels.append({"node": tgt_i, "path": "rotation", "times": t2, "values": np.stack([q, q], axis=0)})
        if "translation" in dnd:
            tr = np.asarray(dnd["translation"], dtype=np.float32)
            cp_channels.append({"node": tgt_i, "path": "translation", "times": t2, "values": np.stack([tr, tr], axis=0)})
    if cp_channels:
        clips.append({"name": "Concept-Pose", "channels": cp_channels})

    # Precompute target rest-skeleton world rotations & parent map for cross-rig retargeting
    dst_worlds = _compute_world_mats({"nodes": new_nodes})
    dst_world_rot = [_extract_world_rot3(m) for m in dst_worlds]
    dst_parent: Dict[int, int] = {}
    for pi, nd in enumerate(new_nodes):
        for ci in nd.get("children", []):
            dst_parent[ci] = pi

    # 2. Extract and rest-basis-retarget all clips from clip_pack_glbs (e.g. Standing-Idle, Walk, Wave, Jump)
    for pack_glb in clip_pack_glbs:
        if not pack_glb.exists():
            continue
        cdoc, cblob = _read_glb(pack_glb)
        cnodes = cdoc.get("nodes", [])
        cworlds = _compute_world_mats(cdoc)
        cworld_rot = [_extract_world_rot3(m) for m in cworlds]
        cparent: Dict[int, int] = {}
        for pi, nd in enumerate(cnodes):
            for ci in nd.get("children", []):
                cparent[ci] = pi
        cpelvis_i = next((i for i, n in enumerate(cnodes) if n.get("name") == "pelvis"), None)
        clip_pelvis_y = float(cworlds[cpelvis_i][1, 3]) if cpelvis_i is not None else target_pelvis_y
        height_ratio = target_pelvis_y / max(clip_pelvis_y, 1e-4)

        for anim in cdoc.get("animations", []):
            cname = anim.get("name") or pack_glb.stem
            channels = []
            for ch in anim.get("channels", []):
                tgt = ch.get("target", {})
                src_ni = tgt.get("node")
                path = tgt.get("path")
                if src_ni is None or path not in ("translation", "rotation", "scale"):
                    continue
                jn = cnodes[src_ni].get("name")
                if jn not in name_to_new:
                    continue
                samp = anim["samplers"][ch["sampler"]]
                times = _read_accessor(cdoc, cblob, samp["input"]).astype(np.float32).reshape(-1)
                vals = _read_accessor(cdoc, cblob, samp["output"]).astype(np.float32)
                dst_ni = name_to_new[jn]
                src_rest_t = np.asarray(cnodes[src_ni].get("translation", [0.0, 0.0, 0.0]), dtype=np.float64)
                dst_rest_t = np.asarray(new_nodes[dst_ni].get("translation", [0.0, 0.0, 0.0]), dtype=np.float64)
                W_src_p = cworld_rot[cparent[src_ni]] if src_ni in cparent else np.eye(3, dtype=np.float64)
                W_src_j = cworld_rot[src_ni]
                W_dst_p = dst_world_rot[dst_parent[dst_ni]] if dst_ni in dst_parent else np.eye(3, dtype=np.float64)
                W_dst_j = dst_world_rot[dst_ni]
                vals = _retarget_clip_channel(
                    path,
                    vals,
                    src_rest_t,
                    dst_rest_t,
                    W_src_p,
                    W_src_j,
                    W_dst_p,
                    W_dst_j,
                    height_ratio,
                )
                channels.append({
                    "node": dst_ni,
                    "path": path,
                    "interpolation": samp.get("interpolation", "LINEAR"),
                    "times": times,
                    "values": vals.astype(np.float32),
                })
            if channels:
                clips.append({"name": cname, "channels": channels})

    # 3. Retarget optional Meshy 24-bone clips (e.g. Meshy-Walk, Meshy-Run) directly onto the
    #    125-bone Parahuman skeleton using Concept-Pose (posed_donor) as the world rest reference,
    #    holding unmapped finger/helper bones cleanly in Concept-Pose!
    if meshy_clip_glbs:
        posed_worlds = _compute_world_mats(posed_donor["doc"])
        posed_rot_by_name: Dict[str, np.ndarray] = {}
        posed_parent_rot_by_name: Dict[str, np.ndarray] = {}
        posed_parent: Dict[int, int] = {}
        for pi, nd in enumerate(donor_nodes):
            for ci in nd.get("children", []):
                posed_parent[ci] = pi
        for i, nd in enumerate(donor_nodes):
            nm = nd.get("name")
            if nm:
                posed_rot_by_name[nm] = _extract_world_rot3(posed_worlds[i])
                posed_parent_rot_by_name[nm] = (
                    _extract_world_rot3(posed_worlds[posed_parent[i]])
                    if i in posed_parent else np.eye(3, dtype=np.float64)
                )

        for clip_label, mpath in meshy_clip_glbs:
            if not mpath.exists():
                continue
            mdoc, mblob = _read_glb(mpath)
            mnodes = mdoc.get("nodes", [])
            mworlds = _compute_world_mats(mdoc)
            mworld_rot = [_extract_world_rot3(m) for m in mworlds]
            mparent: Dict[int, int] = {}
            for pi, nd in enumerate(mnodes):
                for ci in nd.get("children", []):
                    mparent[ci] = pi
            mhips_i = next((i for i, n in enumerate(mnodes) if n.get("name") == "Hips"), None)
            m_hips_y = float(mworlds[mhips_i][1, 3]) if mhips_i is not None else target_pelvis_y
            m_height_ratio = target_pelvis_y / max(m_hips_y, 1e-4)

            for anim in mdoc.get("animations", []):
                channels = []
                driven_dst: set = set()
                t_max = 0.5
                for ch in anim.get("channels", []):
                    tgt = ch.get("target", {})
                    src_ni = tgt.get("node")
                    path = tgt.get("path")
                    if src_ni is None or path not in ("translation", "rotation"):
                        continue
                    mname = mnodes[src_ni].get("name")
                    p_name = _MESHY_TO_PARAHUMAN.get(mname)
                    if not p_name or p_name not in name_to_new:
                        continue
                    # Only retarget root translation (pelvis); preserve Parahuman limb bone lengths!
                    if path == "translation" and p_name != "pelvis":
                        continue
                    samp = anim["samplers"][ch["sampler"]]
                    times = _read_accessor(mdoc, mblob, samp["input"]).astype(np.float32).reshape(-1)
                    vals = _read_accessor(mdoc, mblob, samp["output"]).astype(np.float32)
                    if len(times) > 0:
                        t_max = max(t_max, float(times[-1]))
                    dst_ni = name_to_new[p_name]
                    src_rest_t = np.asarray(mnodes[src_ni].get("translation", [0.0, 0.0, 0.0]), dtype=np.float64)
                    dst_posed_nd = donor_by_name.get(p_name, new_nodes[dst_ni])
                    dst_rest_t = np.asarray(dst_posed_nd.get("translation", [0.0, 0.0, 0.0]), dtype=np.float64)
                    W_src_p = mworld_rot[mparent[src_ni]] if src_ni in mparent else np.eye(3, dtype=np.float64)
                    W_src_j = mworld_rot[src_ni]
                    W_dst_p = posed_parent_rot_by_name.get(p_name, np.eye(3, dtype=np.float64))
                    W_dst_j = posed_rot_by_name.get(p_name, np.eye(3, dtype=np.float64))
                    src_p_scale = float(np.linalg.norm(mworlds[mparent[src_ni]][:3, 0])) if src_ni in mparent else 1.0
                    dst_p_idx = posed_parent.get(next((i for i, n in enumerate(donor_nodes) if n.get("name") == p_name), -1))
                    dst_p_scale = float(np.linalg.norm(posed_worlds[dst_p_idx][:3, 0])) if dst_p_idx is not None else 1.0
                    trans_scale = m_height_ratio * (src_p_scale / max(dst_p_scale, 1e-6))
                    vals = _retarget_clip_channel(
                        path,
                        vals,
                        src_rest_t,
                        dst_rest_t,
                        W_src_p,
                        W_src_j,
                        W_dst_p,
                        W_dst_j,
                        trans_scale,
                    )
                    channels.append({
                        "node": dst_ni,
                        "path": path,
                        "interpolation": samp.get("interpolation", "LINEAR"),
                        "times": times,
                        "values": vals.astype(np.float32),
                    })
                    driven_dst.add((dst_ni, path))

                # Hold unmapped Parahuman joints (fingers, twist/helper bones) in Concept-Pose
                t_hold = np.array([0.0, float(t_max)], dtype=np.float32)
                for jn in joint_names:
                    if jn not in donor_by_name or jn not in name_to_new:
                        continue
                    dst_ni = name_to_new[jn]
                    if (dst_ni, "rotation") not in driven_dst and "rotation" in donor_by_name[jn]:
                        q = np.asarray(donor_by_name[jn]["rotation"], dtype=np.float32)
                        channels.append({"node": dst_ni, "path": "rotation", "times": t_hold, "values": np.stack([q, q], axis=0)})
                if channels:
                    clips.append({"name": clip_label, "channels": channels})
                    break

    return skel, clips


def compute_pelvis_core_shift(v_para: np.ndarray, v_m: np.ndarray) -> np.ndarray:
    """Compute translation aligning a Meshy body mesh (`v_m`) onto a bare Parahuman donor
    (`v_para`), anchoring X/Z on the central pelvis/waist column (0.38–0.62 h) so bulky
    upper-body hoods, cowls, capes, high-density faces, and flared boots never bias Z."""
    h_p = float(v_para[:, 1].max() - v_para[:, 1].min())
    h_m = float(v_m[:, 1].max() - v_m[:, 1].min())
    y0_p = float(v_para[:, 1].min())
    y0_m = float(v_m[:, 1].min())
    # Restrict X to the narrow inner pelvis/torso column (0.08 * h, ~14 cm) so held weapons,
    # shields, hanging tools, or forearms at hip height NEVER skew pelvis Z alignment!
    core_p = (v_para[:, 1] > y0_p + 0.38 * h_p) & (v_para[:, 1] < y0_p + 0.62 * h_p) & (np.abs(v_para[:, 0]) < 0.08 * h_p)
    core_m = (v_m[:, 1] > y0_m + 0.38 * h_m) & (v_m[:, 1] < y0_m + 0.62 * h_m) & (np.abs(v_m[:, 0]) < 0.08 * h_m)

    def _mid(arr: np.ndarray) -> float:
        return 0.5 * (float(np.percentile(arr, 5)) + float(np.percentile(arr, 95)))

    z_p = _mid(v_para[core_p, 2]) if np.any(core_p) else _mid(v_para[:, 2])
    z_m = _mid(v_m[core_m, 2]) if np.any(core_m) else _mid(v_m[:, 2])
    x_p = _mid(v_para[core_p, 0]) if np.any(core_p) else _mid(v_para[:, 0])
    x_m = _mid(v_m[core_m, 0]) if np.any(core_m) else _mid(v_m[:, 0])
    return np.array([x_p - x_m, y0_p - y0_m, z_p - z_m], dtype=np.float64)


def measure_meshy_rig_landmarks(v_m: np.ndarray) -> dict:
    """Measure symmetrized 3D foot/ankle/hand landmarks directly from a Meshy body mesh
    in scaffold metres so Parahuman donor fitting matches actual boot yaw and hanging hands."""
    y0 = float(v_m[:, 1].min())
    h = max(float(v_m[:, 1].max() - y0), 1e-4)

    # 1. Symmetrized boot turnout (heel -> toe yaw) & ankle center
    yaws, ankles_x, ankles_z = [], [], []
    for sign in (1.0, -1.0):
        side_mask = (v_m[:, 0] > 0.02 * h) if sign > 0 else (v_m[:, 0] < -0.02 * h)
        fv = v_m[side_mask & (v_m[:, 1] < y0 + 0.085 * h)]
        if len(fv) >= 16:
            hz = float(np.percentile(fv[:, 2], 8))
            tz = float(np.percentile(fv[:, 2], 92))
            heel = fv[fv[:, 2] <= hz + 0.025 * h].mean(axis=0)
            toe = fv[fv[:, 2] >= tz - 0.025 * h].mean(axis=0)
            dv = toe - heel
            if dv[2] > 0.03:
                yaws.append(float(np.degrees(np.arctan2(sign * dv[0], dv[2]))))
        av = v_m[side_mask & (v_m[:, 1] >= y0 + 0.035 * h) & (v_m[:, 1] <= y0 + 0.075 * h)]
        if len(av) >= 8:
            ankles_x.append(float(np.median(sign * av[:, 0])))
            ankles_z.append(float(np.median(av[:, 2])))

    foot_yaw_deg = float(np.mean(yaws)) if yaws else 10.0
    ankle_l = np.array([
        float(np.mean(ankles_x)) if ankles_x else 0.095 * h,
        y0 + 0.047 * h,
        float(np.mean(ankles_z)) if ankles_z else 0.0,
    ], dtype=np.float64)

    # 2. Symmetrized outer hand region (wrist top & fingertip bottom in mid-height band)
    hand_band = v_m[(v_m[:, 1] >= y0 + 0.42 * h) & (v_m[:, 1] <= y0 + 0.64 * h)]
    max_x = float(np.percentile(np.abs(hand_band[:, 0]), 99.5)) if len(hand_band) >= 16 else 0.30 * h
    wrists, tips = [], []
    for sign in (1.0, -1.0):
        hv = hand_band[(sign * hand_band[:, 0]) >= 0.76 * max_x]
        if len(hv) >= 16:
            w_pt = hv[hv[:, 1] >= float(np.percentile(hv[:, 1], 86))].mean(axis=0)
            t_pt = hv[hv[:, 1] <= float(np.percentile(hv[:, 1], 14))].mean(axis=0)
            wrists.append(np.array([sign * w_pt[0], w_pt[1], w_pt[2]], dtype=np.float64))
            tips.append(np.array([sign * t_pt[0], t_pt[1], t_pt[2]], dtype=np.float64))

    wrist_l = np.mean(wrists, axis=0) if wrists else np.array([0.26 * h, y0 + 0.56 * h, 0.0], dtype=np.float64)
    tips_l = np.mean(tips, axis=0) if tips else np.array([0.28 * h, y0 + 0.47 * h, 0.0], dtype=np.float64)
    return {
        "height_m": h,
        "foot_yaw_deg": float(np.clip(foot_yaw_deg, -5.0, 28.0)),
        "ankle_l": ankle_l,
        "wrist_l": wrist_l,
        "tips_l": tips_l,
    }


def fit_donor_recipe_to_meshy(
    body_dir: Path,
    transform_json: Optional[Path],
    base_recipe: dict,
    studio_bin: str,
    work_dir: Path,
) -> Tuple[dict, dict]:
    """Refine a bare Parahuman donor recipe (`toeOut`, `legs`, `frame.armLength`, `arms`,
    `forearms`, `armPitch`, `elbowFlex`) against a Meshy body mesh's measured 3D hand and
    foot landmarks so finger bones sit inside Meshy's fingers and boots walk straight."""
    import copy
    import subprocess

    d = np.load(body_dir / "body_mesh.npz")
    v_m, _ = _bake_to_scaffold_metres(d["body_V"], d["body_N"], transform_json)
    lm = measure_meshy_rig_landmarks(v_m)
    work_dir.mkdir(parents=True, exist_ok=True)
    probe_rec = work_dir / "_autofit_recipe.json"
    probe_glb = work_dir / "_autofit_donor.glb"

    rec = copy.deepcopy(base_recipe)
    rec.setdefault("params", {})
    rec.setdefault("pose", {}).setdefault("portrait", {})
    port = rec["pose"]["portrait"]
    # Analytic initialization from measured boot turnout & straight-hanging Meshy hands
    port["toeOut"] = round(float(np.clip(lm["foot_yaw_deg"] - 1.8, 0.0, 24.0)), 1)
    port.setdefault("palmFacing", 0.0)
    port.setdefault("handCurl", 0.26)
    port.setdefault("fingerSpread", 0.20)

    state = {
        "legs": float(port.get("legs", -3.0)),
        "armLength": float(rec["params"].get("frame.armLength", 0.92)),
        "arms": float(port.get("arms", -8.0)),
        "forearms": float(port.get("forearms", 8.0)),
        "armPitch": float(port.get("armPitch", 8.0)),
        "elbowFlex": float(port.get("elbowFlex", -36.0)),
    }
    bounds = {
        "legs": (-8.0, 10.0),
        "armLength": (0.88, 1.10),
        "arms": (-38.0, 10.0),
        "forearms": (-18.0, 20.0),
        "armPitch": (-16.0, 20.0),
        "elbowFlex": (-44.0, 5.0),
    }

    def _eval(st: dict) -> Tuple[float, dict]:
        cand = copy.deepcopy(rec)
        cand["params"]["frame.armLength"] = round(st["armLength"], 3)
        p = cand["pose"]["portrait"]
        p["legs"] = round(st["legs"], 2)
        p["arms"] = round(st["arms"], 2)
        p["forearms"] = round(st["forearms"], 2)
        p["armPitch"] = round(st["armPitch"], 2)
        p["elbowFlex"] = round(st["elbowFlex"], 2)
        probe_rec.write_text(json.dumps(cand, indent=2) + "\n", encoding="utf-8")
        subprocess.run(
            [studio_bin, "parahuman", "export-glb", "--recipe", str(probe_rec), "--surface", "styled", "--out", str(probe_glb)],
            check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        )
        donor = _read_parahuman_donor(probe_glb)
        shift = compute_pelvis_core_shift(donor["v_posed"], v_m)
        dw = _compute_world_mats(donor["doc"])
        dn = {n.get("name"): i for i, n in enumerate(donor["doc"]["nodes"]) if n.get("name")}
        hl = dw[dn["hand_l"]][:3, 3]
        ml = dw[dn["middle_03_l"]][:3, 3]
        fl = dw[dn["foot_l"]][:3, 3]
        ew = float(np.linalg.norm(hl - (lm["wrist_l"] + shift)))
        et = float(np.linalg.norm(ml - (lm["tips_l"] + shift)))
        ef_x = abs(float(fl[0] - (lm["ankle_l"][0] + shift[0])))
        loss = ew + 0.85 * et + 1.5 * ef_x
        return loss, {"wrist_mm": round(ew * 1000, 1), "tips_mm": round(et * 1000, 1), "ankle_x_mm": round(ef_x * 1000, 1)}

    best_loss, best_diag = _eval(state)
    steps = {"legs": 2.0, "armLength": 0.04, "arms": 5.0, "forearms": 5.0, "armPitch": 5.0, "elbowFlex": 6.0}
    for _pass in range(2):
        for k, step in steps.items():
            lo, hi = bounds[k]
            for sgn in (1.0, -1.0):
                trial = dict(state)
                trial[k] = float(np.clip(state[k] + sgn * step, lo, hi))
                if trial[k] == state[k]:
                    continue
                l, diag = _eval(trial)
                if l < best_loss - 1e-4:
                    best_loss, best_diag, state = l, diag, trial
                    break
        steps = {k: v * 0.5 for k, v in steps.items()}

    rec["params"]["frame.armLength"] = round(state["armLength"], 3)
    port["legs"] = round(state["legs"], 2)
    port["arms"] = round(state["arms"], 2)
    port["forearms"] = round(state["forearms"], 2)
    port["armPitch"] = round(state["armPitch"], 2)
    port["elbowFlex"] = round(state["elbowFlex"], 2)
    for tmp in (probe_rec, probe_glb):
        if tmp.exists():
            tmp.unlink()
    report = {"foot_yaw_deg": round(lm["foot_yaw_deg"], 1), "toeOut": port["toeOut"], **best_diag}
    return rec, report


def export_parahuman_rigged_selective_hybrid(
    body_dir: Path,
    accent_npz: Path,
    donor_posed_glb: Path,
    donor_rest_glb: Path,
    transform_json: Optional[Path],
    out_dir: Path,
    stem: str,
    display_name: str,
    clip_pack_glbs: Sequence[Path] = (),
    meshy_clip_glbs: Sequence[Tuple[str, Path]] = (),
    rigid_hands: bool = True,
) -> dict:
    """Export a 125-bone Parahuman-rigged animated Selective Hybrid bundle."""
    out_dir.mkdir(parents=True, exist_ok=True)
    # Guard against accidentally passing a `studio parahuman export-glb` default `portrait`-pose
    # donor as `donor_rest_glb` (missing `--pose a-pose` twists lowerarm_r/hand_r ~35 deg and
    # breaks canonical hand-socket weapon grips!).
    _dr_doc, _ = _read_glb(donor_rest_glb)
    _dr_nmd = {nd.get("name", ""): i for i, nd in enumerate(_dr_doc.get("nodes", []))}
    if "lowerarm_r" in _dr_nmd and "hand_r" in _dr_nmd:
        _dr_w = _compute_world_mats(_dr_doc)
        _la_q = _dr_doc["nodes"][_dr_nmd["lowerarm_r"]].get("rotation", [0.0, 0.0, 0.0, 1.0])
        _hr_r00 = float(_dr_w[_dr_nmd["hand_r"]][0, 0])
        if float(_la_q[1]) > 0.05 and _hr_r00 < -0.30:
            raise ValueError(
                f"donor_rest_glb ({donor_rest_glb}) appears to be exported in Parahuman's default "
                f"'portrait' pose (lowerarm_r.q.y={_la_q[1]:.3f}, hand_r.R[0,0]={_hr_r00:.2f}) instead of "
                f"canonical 'a-pose'. Re-export with `studio parahuman export-glb --pose a-pose`."
            )
    donor = _read_parahuman_donor(donor_posed_glb)
    jnames: List[str] = donor["joint_names"]
    name_to_j = {n: i for i, n in enumerate(jnames)}

    # 1. Load 50K body mesh in scaffold metres and align onto posed Parahuman donor
    d = np.load(body_dir / "body_mesh.npz")
    v_m, n_m = _bake_to_scaffold_metres(d["body_V"], d["body_N"], transform_json)
    F = d["body_F"].astype(np.uint32)
    UV = d["body_UV"].astype(np.float32)
    tex_bytes = (body_dir / "body_albedo.png").read_bytes()

    v_para = donor["v_posed"]
    shift = compute_pelvis_core_shift(v_para, v_m)
    v_aligned = v_m.astype(np.float64) + shift[None, :]

    # 2. Surgically separate & cap any Meshy-fused armpit web below the anatomical armpit
    v_aligned, n_m, UV, F, slit_report = _separate_fused_armpits(v_aligned, n_m, UV, F, donor)

    # 3. Partitioned 125-bone skin-weight transfer + chest/breast & glute isolation + shoulder smoothing
    joints_u16, weights_f32, xfer_report = transfer_parahuman_weights(v_aligned, F, donor, k=6, rigid_hands=rigid_hands)
    xfer_report.update(slit_report)

    # 3b. Protect separately draped garment shells (skirt/cloak connected components) from arm/leg
    # weight contamination BEFORE inverse-LBS un-deformation into bind pose, so raising arms from
    # Concept-Pose -> Parahuman A-pose never pulls cloak sides into triangular "bat-wing" fins!
    try:
        from collections import deque as _deque
        _keys = np.round(v_aligned / 1e-4).astype(np.int64)
        _, _inv = np.unique(_keys, axis=0, return_inverse=True)
        _nu = int(_inv.max()) + 1
        _adj: List[set] = [set() for _ in range(_nu)]
        for _a, _b, _c in _inv[F]:
            _ia, _ib, _ic = int(_a), int(_b), int(_c)
            _adj[_ia].add(_ib); _adj[_ia].add(_ic)
            _adj[_ib].add(_ia); _adj[_ib].add(_ic)
            _adj[_ic].add(_ia); _adj[_ic].add(_ib)
        _comp = -np.ones(_nu, dtype=np.int32)
        _cid = 0
        for _s in range(_nu):
            if _comp[_s] != -1:
                continue
            _q = _deque([_s]); _comp[_s] = _cid
            while _q:
                _u = _q.popleft()
                for _nb in _adj[_u]:
                    if _comp[_nb] == -1:
                        _comp[_nb] = _cid; _q.append(_nb)
            _cid += 1
        _vc = _comp[_inv]
        _n2i = {n: i for i, n in enumerate(jnames)}
        _pw = donor["posed_joint_world"][:, :3, 3]
        _sh_y = float(0.5 * (_pw[_n2i["upperarm_l"], 1] + _pw[_n2i["upperarm_r"], 1]))
        _pel_y = float(_pw[_n2i["pelvis"], 1])
        _draped_mask = np.zeros(len(v_aligned), dtype=bool)
        for _c in range(_cid):
            _m = _vc == _c
            if int(_m.sum()) < 800:
                continue
            _ymin, _ymax = float(v_aligned[_m, 1].min()), float(v_aligned[_m, 1].max())
            # Not the main ground-to-head body shell -> separate draped skirt / cloak shell!
            if not (_ymin < 0.08 and _ymax > _sh_y):
                _draped_mask |= _m
        if np.any(_draped_mask):
            _pel_i = _n2i["pelvis"]
            _s2_i = _n2i["spine_02"]
            _s3_i = _n2i["spine_03"]
            _ys = v_aligned[_draped_mask, 1]
            _t = np.clip((_ys - _pel_y) / max(_sh_y - _pel_y, 0.2), 0.0, 1.0)
            _w3 = np.clip((_t - 0.55) / 0.45, 0.0, 1.0)
            _w2 = np.clip(1.0 - np.abs(_t - 0.55) * 2.4, 0.0, 1.0)
            _wp = np.clip((0.55 - _t) / 0.55, 0.0, 1.0)
            _ws = np.stack([_wp, _w2, _w3, np.zeros_like(_wp)], axis=1).astype(np.float32)
            _ws /= np.maximum(_ws.sum(axis=1, keepdims=True), 1e-8)
            joints_u16[_draped_mask] = np.array([_pel_i, _s2_i, _s3_i, 0], dtype=np.uint16)
            weights_f32[_draped_mask] = _ws
            xfer_report["draped_shells_isolated_verts"] = int(_draped_mask.sum())
    except Exception:
        pass

    # 3c. Exact inverse-LBS un-deformation into Parahuman standard bind pose!
    v_bind, n_bind = _inverse_lbs_points(v_aligned, n_m, joints_u16, weights_f32, donor["t_pose"])

    # 4. Build 125-bone glTF 2.0 core GLB with Parahuman rest skeleton + Concept-Pose + native clips
    skel, raw_clips = _extract_rest_skeleton_and_pose_clip(donor_rest_glb, donor, clip_pack_glbs, meshy_clip_glbs)
    nodes = [dict(nd) for nd in skel["nodes"]]
    mesh_node_idx = len(nodes)
    nodes.append({"name": "selective_hybrid_body", "mesh": 0, "skin": 0})
    root_idx = skel["roots"][0]
    root_kids = list(nodes[root_idx].get("children", []))
    root_kids.append(mesh_node_idx)
    nodes[root_idx]["children"] = root_kids
    scene_nodes = list(skel["roots"])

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

    acc_pos = add_acc(v_bind, 5126, "VEC3", target=34962, with_minmax=True)
    acc_nrm = add_acc(n_bind, 5126, "VEC3", target=34962)
    acc_uv = add_acc(UV, 5126, "VEC2", target=34962)
    acc_jnt = add_acc(joints_u16, 5123, "VEC4", target=34962)
    acc_wgt = add_acc(weights_f32, 5126, "VEC4", target=34962)
    acc_idx = add_acc(F.reshape(-1), 5125, "SCALAR", target=34963)
    acc_ibm = add_acc(skel["ibm"].astype(np.float32), 5126, "MAT4")
    bv_img = add_view(tex_bytes, target=None)

    animations: List[dict] = []
    for clip in raw_clips:
        samplers, channels = [], []
        for ch in clip["channels"]:
            t_acc = add_acc(ch["times"].astype(np.float32), 5126, "SCALAR", with_minmax=True)
            v = ch["values"].astype(np.float32)
            v_type = "VEC4" if ch["path"] == "rotation" else "VEC3"
            v_acc = add_acc(v, 5126, v_type)
            s_idx = len(samplers)
            samplers.append({"input": t_acc, "output": v_acc, "interpolation": ch.get("interpolation", "LINEAR")})
            channels.append({"sampler": s_idx, "target": {"node": int(ch["node"]), "path": ch["path"]}})
        animations.append({"name": clip["name"], "samplers": samplers, "channels": channels})

    bin_blob = b"".join(parts)
    gltf = {
        "asset": {"version": "2.0", "generator": "asset-studio-parahuman-125-hybrid"},
        "scene": 0,
        "scenes": [{"name": "Scene", "nodes": scene_nodes}],
        "nodes": nodes,
        "meshes": [{
            "name": "selective_hybrid_body",
            "primitives": [{
                "attributes": {
                    "POSITION": acc_pos, "NORMAL": acc_nrm, "TEXCOORD_0": acc_uv,
                    "JOINTS_0": acc_jnt, "WEIGHTS_0": acc_wgt,
                },
                "indices": acc_idx,
                "material": 0,
            }],
        }],
        "skins": [{
            "name": "Parahuman",
            "joints": skel["joints"],
            "inverseBindMatrices": acc_ibm,
        }],
        "materials": [{
            "name": "baked_2k_pbr",
            "doubleSided": True,
            "pbrMetallicRoughness": {"baseColorTexture": {"index": 0}, "metallicFactor": 0.0, "roughnessFactor": 0.9},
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
    json_bytes += b" " * ((4 - len(json_bytes) % 4) % 4)
    total_len = 12 + 8 + len(json_bytes) + 8 + len(bin_blob)
    glb = (
        struct.pack("<III", 0x46546C67, 2, total_len)
        + struct.pack("<II", len(json_bytes), 0x4E4F534A) + json_bytes
        + struct.pack("<II", len(bin_blob), 0x004E4942) + bin_blob
    )
    core_name = f"{stem}_core.glb"
    (out_dir / core_name).write_bytes(glb)

    # 5. Export RGBA8 atlas + 125-bone Parahuman-skinned .bbbin accent cards (inverse-LBS'd into bind pose!)
    tmp_bb = out_dir / "_bb_tmp"
    bb_meta = export_atlas(accent_npz, tmp_bb, scaffold_glb=None, transform_json=transform_json, save_f16=False)
    # Read unskinned posed billboards in metres, shift by `shift`, bind to Parahuman torso/head/neck, and un-deform!
    raw_bin = (tmp_bb / "billboards.bbbin").read_bytes()
    header = struct.unpack_from("<4s7I", raw_bin, 0)
    _magic, _ver, n_bb, tile_px, aw, ah, _flags, jlen = header
    from .export_atlas import BBBIN_DTYPE
    recs = np.frombuffer(raw_bin, dtype=BBBIN_DTYPE, count=n_bb, offset=32 + jlen)
    xyz_m = recs["xyz"].astype(np.float64) + shift[None, :]
    tu_m = recs["tu"].astype(np.float64)
    tv_m = recs["tv"].astype(np.float64)
    tile_xy = recs["tile_xy"].copy()

    # Bind accent cards strictly to non-arm Parahuman vertices so hair/hems never stick to swinging arms
    dom_j = donor["j_all"][np.arange(len(donor["j_all"])), np.argmax(donor["w_all"], axis=1)]
    arm_ids = {name_to_j[n] for n in _ALL_ARM_BONES if n in name_to_j}
    non_arm = ~np.isin(dom_j, list(arm_ids))
    bb_j, bb_w = _idw_transfer(xyz_m, v_para[non_arm], donor["j_all"][non_arm], donor["w_all"][non_arm], len(jnames), k=4, max_influences=4)
    xyz_b, tu_b, tv_b = _inverse_lbs_billboards(xyz_m, tu_m, tv_m, bb_j, bb_w, donor["t_pose"])

    body_bin_name = f"{stem}.bbbin"
    atlas_name = f"{stem}_atlas.png"
    write_billboard_bin(
        out_dir / body_bin_name,
        xyz_b, tu_b, tv_b, tile_xy,
        tile_px=tile_px, atlas_wh=(aw, ah),
        bones=bb_j, weights=bb_w, joint_names=jnames,
    )
    (tmp_bb / "atlas_rgba8.png").replace(out_dir / atlas_name)
    for leftover in tmp_bb.iterdir():
        leftover.unlink()
    tmp_bb.rmdir()

    manifest_name = f"{stem}.bbsplat.json"
    manifest = {
        "format": "bbsplat-preview-v1",
        "name": display_name,
        "body": body_bin_name,
        "atlas": atlas_name,
        "tile_px": int(tile_px),
        "grid_wh": list(bb_meta["grid_wh"]),
        "core": core_name,
        "rigged": True,
        "skeleton": "parahuman-mpfb-125",
        "joints": len(jnames),
        "clips": [a["name"] for a in animations],
    }
    (out_dir / manifest_name).write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")

    return {
        "manifest": str(out_dir / manifest_name),
        "core_glb": str(out_dir / core_name),
        "bytes": len(glb),
        "skeleton": "parahuman-mpfb-125",
        "joints": len(jnames),
        "clips": [a["name"] for a in animations],
        "shift_m": [round(float(x), 4) for x in shift],
        "transfer": xfer_report,
        "billboards": {"num_billboards": int(n_bb), "skinned": True},
    }


def main() -> None:
    ap = argparse.ArgumentParser(description="Bind a Meshy Selective Hybrid bundle onto the canonical 125-bone Parahuman skeleton")
    ap.add_argument("--body-dir", type=Path, required=True)
    ap.add_argument("--accent-npz", type=Path, required=True)
    ap.add_argument("--donor-posed", type=Path, required=True, help="Bare styled Parahuman GLB posed to match character A-pose")
    ap.add_argument("--donor-rest", type=Path, required=True, help="Same Parahuman recipe exported with --pose a-pose")
    ap.add_argument("--transform", type=Path, default=None)
    ap.add_argument("--clip-pack", type=Path, action="append", default=[], help="Parahuman mpfb-123 clip pack GLB (repeatable)")
    ap.add_argument("--meshy-clip", action="append", default=[], help="Optional Meshy 24-bone clip as Name=/path/to/clip.glb (retargeted onto 125-bone skeleton)")
    ap.add_argument("--out-dir", type=Path, required=True)
    ap.add_argument("--stem", default="character-parahuman-125")
    ap.add_argument("--name", default="Animated Selective Hybrid (Parahuman 125-Bone Rig)")
    ap.add_argument("--articulated-fingers", action="store_true", help="Transfer per-finger donor bone weights instead of rigid hand_l/hand_r wrist-blended hands")
    ap.add_argument("--target-height-m", type=float, default=1.80, help="Canonical standing height in metres (0 disables scaling; default 1.80 m per #12171)")
    ap.add_argument("--no-eyelid-blinks", action="store_true", help="Disable automatic conforming Eyelid_R/Eyelid_L shutter meshes + blink clips (#12170)")
    ap.add_argument("--blink-seed", type=int, default=None, help="Deterministic PRNG seed for irregular blink timing (defaults to digits in --stem)")
    args = ap.parse_args()

    meshy_clips: List[Tuple[str, Path]] = []
    for spec in args.meshy_clip:
        if "=" in spec:
            cname, cpath = spec.split("=", 1)
            meshy_clips.append((cname.strip(), Path(cpath.strip())))
        else:
            p = Path(spec)
            meshy_clips.append((p.stem, p))

    res = export_parahuman_rigged_selective_hybrid(
        body_dir=args.body_dir,
        accent_npz=args.accent_npz,
        donor_posed_glb=args.donor_posed,
        donor_rest_glb=args.donor_rest,
        transform_json=args.transform,
        out_dir=args.out_dir,
        stem=args.stem,
        display_name=args.name,
        clip_pack_glbs=args.clip_pack,
        meshy_clip_glbs=meshy_clips,
        rigid_hands=not args.articulated_fingers,
    )
    manifest_p = Path(res["manifest"])
    if args.target_height_m and args.target_height_m > 0.0:
        from .hybrid_post import scale_hybrid_bundle
        res["height_scale"] = scale_hybrid_bundle(manifest_p, target_height_m=float(args.target_height_m))
    if not args.no_eyelid_blinks:
        import re
        from .hybrid_post import add_eyelid_blinks_to_bundle
        m_dig = re.search(r"\d+", args.stem)
        seed = int(args.blink_seed) if args.blink_seed is not None else (int(m_dig.group(0)) if m_dig else 156)
        res["eyelid_blinks"] = add_eyelid_blinks_to_bundle(manifest_p, blink_seed=seed)
        res["joints"] = res["eyelid_blinks"]["joints"]
    print(json.dumps(res, indent=2))


if __name__ == "__main__":
    main()
