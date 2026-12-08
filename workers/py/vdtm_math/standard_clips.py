"""Standard humanoid motion-capture clip loader & T-pose-to-A-pose retargeter.

Reads self-contained reference motion clips (`idle`, `walk`, `jog`) from
`packages/parahuman-data/animations/standard_clips.json` (zero sibling-repo dependencies)
and retargets them onto any 14-bone VDTM runtime skeleton regardless of its rest A-pose.

Can also import/update clips from any standard UAL/Mixamo GLB via `--import-glb <path>`.
"""
from __future__ import annotations

import argparse
import json
import math
import struct
from pathlib import Path
from typing import Any

import numpy as np

DEFAULT_BONES = (
    "pelvis",
    "spine1",
    "spine2",
    "head",
    "upperarm_r",
    "forearm_r",
    "upperarm_l",
    "forearm_l",
    "thigh_r",
    "shin_r",
    "foot_r",
    "thigh_l",
    "shin_l",
    "foot_l",
)
DEFAULT_PARENTS = (-1, 0, 1, 2, 2, 4, 2, 6, 0, 8, 9, 0, 11, 12)

UAL_BONE_MAP = {
    "pelvis": "pelvis",
    "spine1": "spine_01",
    "spine2": "spine_03",
    "head": "Head",
    "upperarm_r": "upperarm_r",
    "forearm_r": "lowerarm_r",
    "upperarm_l": "upperarm_l",
    "forearm_l": "lowerarm_l",
    "thigh_r": "thigh_r",
    "shin_r": "calf_r",
    "foot_r": "foot_r",
    "thigh_l": "thigh_l",
    "shin_l": "calf_l",
    "foot_l": "foot_l",
}

# Canonical T-pose limb bone directions (Y-up, +Z forward, +X left)
TPOSE_LIMB_DIRS: dict[str, tuple[float, float, float]] = {
    "upperarm_l": (1.0, 0.0, 0.0),
    "forearm_l": (1.0, 0.0, 0.0),
    "upperarm_r": (-1.0, 0.0, 0.0),
    "forearm_r": (-1.0, 0.0, 0.0),
    "thigh_l": (0.0, -1.0, 0.0),
    "shin_l": (0.0, -1.0, 0.0),
    "thigh_r": (0.0, -1.0, 0.0),
    "shin_r": (0.0, -1.0, 0.0),
}


def q_xyzw_to_mat(q: np.ndarray) -> np.ndarray:
    n = float(np.linalg.norm(q))
    x, y, z, w = (q / n) if n > 1e-12 else (0.0, 0.0, 0.0, 1.0)
    return np.array(
        [
            [1.0 - 2.0 * (y * y + z * z), 2.0 * (x * y - z * w), 2.0 * (x * z + y * w)],
            [2.0 * (x * y + z * w), 1.0 - 2.0 * (x * x + z * z), 2.0 * (y * z - x * w)],
            [2.0 * (x * z - y * w), 2.0 * (y * z + x * w), 1.0 - 2.0 * (x * x + y * y)],
        ],
        dtype=np.float64,
    )


def mat_to_q_wxyz(R: np.ndarray) -> np.ndarray:
    tr = float(R[0, 0] + R[1, 1] + R[2, 2])
    if tr > 0.0:
        s = math.sqrt(tr + 1.0) * 2.0
        q = np.array([0.25 * s, (R[2, 1] - R[1, 2]) / s, (R[0, 2] - R[2, 0]) / s, (R[1, 0] - R[0, 1]) / s])
    elif R[0, 0] > R[1, 1] and R[0, 0] > R[2, 2]:
        s = math.sqrt(max(1.0 + R[0, 0] - R[1, 1] - R[2, 2], 1e-12)) * 2.0
        q = np.array([(R[2, 1] - R[1, 2]) / s, 0.25 * s, (R[0, 1] + R[1, 0]) / s, (R[0, 2] + R[2, 0]) / s])
    elif R[1, 1] > R[2, 2]:
        s = math.sqrt(max(1.0 + R[1, 1] - R[0, 0] - R[2, 2], 1e-12)) * 2.0
        q = np.array([(R[0, 2] - R[2, 0]) / s, (R[0, 1] + R[1, 0]) / s, 0.25 * s, (R[1, 2] + R[2, 1]) / s])
    else:
        s = math.sqrt(max(1.0 + R[2, 2] - R[0, 0] - R[1, 1], 1e-12)) * 2.0
        q = np.array([(R[1, 0] - R[0, 1]) / s, (R[0, 2] + R[2, 0]) / s, (R[1, 2] + R[2, 1]) / s, 0.25 * s])
    return q / max(float(np.linalg.norm(q)), 1e-12)


def mat_to_q_xyzw(R: np.ndarray) -> np.ndarray:
    wxyz = mat_to_q_wxyz(R)
    return np.array([wxyz[1], wxyz[2], wxyz[3], wxyz[0]], dtype=np.float64)


def rot_between(u: np.ndarray, v: np.ndarray) -> np.ndarray:
    """Shortest-arc 3x3 rotation matrix rotating unit vector u onto unit vector v."""
    u = u / max(float(np.linalg.norm(u)), 1e-12)
    v = v / max(float(np.linalg.norm(v)), 1e-12)
    c = float(np.clip(np.dot(u, v), -1.0, 1.0))
    if c > 1.0 - 1e-8:
        return np.eye(3, dtype=np.float64)
    if c < -1.0 + 1e-8:
        axis = np.cross(u, np.array([0.0, 0.0, 1.0]))
        if np.linalg.norm(axis) < 1e-4:
            axis = np.cross(u, np.array([0.0, 1.0, 0.0]))
        axis /= np.linalg.norm(axis)
        return -np.eye(3) + 2.0 * np.outer(axis, axis)
    k = np.cross(u, v)
    K = np.array([[0.0, -k[2], k[1]], [k[2], 0.0, -k[0]], [-k[1], k[0], 0.0]], dtype=np.float64)
    return np.eye(3, dtype=np.float64) + K + (K @ K) * (1.0 / (1.0 + c))


def default_clips_path() -> Path:
    repo_root = Path(__file__).resolve().parents[3]
    return repo_root / "packages" / "parahuman-data" / "animations" / "standard_clips.json"


def load_standard_clips(path: Path | None = None) -> dict[str, Any]:
    clip_path = path or default_clips_path()
    if not clip_path.is_file():
        raise FileNotFoundError(f"Standard animation library not found: {clip_path}")
    return json.loads(clip_path.read_text(encoding="utf-8"))


def _arm_tpose_to_rest_frame(vec: np.ndarray, side: int) -> np.ndarray:
    """Compute anatomical T-pose -> rest-pose rotation for an arm bone without spurious axial twist.

    In canonical T-pose, the left arm (+X, side=+1) or right arm (-X, side=-1) has its palm facing
    down (-Y) and thumb forward (+Z). In a relaxed A-pose (arms lowered and elbows angled forward),
    the palm faces smoothly inward toward the torso (-side*X, slightly -Y) while the thumb stays
    forward/up. Building the orthonormal frame [bone, thumb, palm] eliminates the ~110 deg axial roll
    introduced by raw shortest-arc `rot_between` on elbow-bent A-poses.
    """
    b_r = vec / max(float(np.linalg.norm(vec)), 1e-12)
    drop = float(np.clip((-b_r[1] - 0.15) / 0.55, 0.0, 1.0))
    p_hint = np.array([-0.88 * side * drop, -(1.0 - 0.55 * drop), 0.15 * drop], dtype=np.float64)
    p_r = p_hint - float(np.dot(p_hint, b_r)) * b_r
    p_len = float(np.linalg.norm(p_r))
    if p_len < 1e-6:
        return rot_between(np.array([float(side), 0.0, 0.0], dtype=np.float64), b_r)
    p_r /= p_len
    if side > 0:  # left arm (+X)
        t_r = np.cross(p_r, b_r)
        t_r /= max(float(np.linalg.norm(t_r)), 1e-12)
        F_r = np.column_stack([b_r, t_r, p_r])
        F_t = np.column_stack([[1.0, 0.0, 0.0], [0.0, 0.0, 1.0], [0.0, -1.0, 0.0]])
    else:  # right arm (-X)
        t_r = np.cross(b_r, p_r)
        t_r /= max(float(np.linalg.norm(t_r)), 1e-12)
        F_r = np.column_stack([b_r, p_r, t_r])
        F_t = np.column_stack([[-1.0, 0.0, 0.0], [0.0, -1.0, 0.0], [0.0, 0.0, 1.0]])
    return F_r @ F_t.T


def _slerp_mat(R_a: np.ndarray, R_b: np.ndarray, alpha: float) -> np.ndarray:
    """Geodesic interpolation from rotation matrix R_a toward R_b by fraction alpha in [0, 1]."""
    R_rel = R_a.T @ R_b
    tr = float(np.clip((np.trace(R_rel) - 1.0) * 0.5, -1.0, 1.0))
    ang = math.acos(tr)
    if ang < 1e-6:
        return R_a
    axis = np.array(
        [R_rel[2, 1] - R_rel[1, 2], R_rel[0, 2] - R_rel[2, 0], R_rel[1, 0] - R_rel[0, 1]],
        dtype=np.float64,
    ) / (2.0 * math.sin(ang))
    K = np.array([[0.0, -axis[2], axis[1]], [axis[2], 0.0, -axis[0]], [-axis[1], axis[0], 0.0]], dtype=np.float64)
    t = ang * alpha
    R_step = np.eye(3, dtype=np.float64) + math.sin(t) * K + (1.0 - math.cos(t)) * (K @ K)
    return R_a @ R_step


def _compute_target_rest_deltas(
    rest_pivots: np.ndarray,
    joints: dict[str, list[float]] | None,
    bone_names: list[str],
) -> list[np.ndarray]:
    """Compute R_tpose_to_rest(b) mapping canonical T-pose limb axes onto the target's actual rest A-pose."""
    nb = len(bone_names)
    idx_of = {n: i for i, n in enumerate(bone_names)}
    joints = joints or {}

    def jpt(jname: str, bname: str) -> np.ndarray | None:
        if jname in joints:
            return np.asarray(joints[jname], dtype=np.float64)
        if bname in idx_of:
            return rest_pivots[idx_of[bname]].astype(np.float64)
        return None

    # Limb segment endpoints in target rest pose
    limb_segs: dict[str, tuple[np.ndarray | None, np.ndarray | None]] = {
        "upperarm_l": (jpt("l_shoulder", "upperarm_l"), jpt("l_elbow", "forearm_l")),
        "forearm_l": (jpt("l_elbow", "forearm_l"), jpt("l_wrist", "forearm_l") if "l_wrist" in joints else None),
        "upperarm_r": (jpt("r_shoulder", "upperarm_r"), jpt("r_elbow", "forearm_r")),
        "forearm_r": (jpt("r_elbow", "forearm_r"), jpt("r_wrist", "forearm_r") if "r_wrist" in joints else None),
        "thigh_l": (jpt("l_hip", "thigh_l"), jpt("l_knee", "shin_l")),
        "shin_l": (jpt("l_knee", "shin_l"), jpt("l_ankle", "foot_l")),
        "thigh_r": (jpt("r_hip", "thigh_r"), jpt("r_knee", "shin_r")),
        "shin_r": (jpt("r_knee", "shin_r"), jpt("r_ankle", "foot_r")),
    }

    rest_deltas: list[np.ndarray] = [np.eye(3, dtype=np.float64) for _ in range(nb)]
    for bname, tdir in TPOSE_LIMB_DIRS.items():
        if bname not in idx_of:
            continue
        p0, p1 = limb_segs.get(bname, (None, None))
        if p0 is None or p1 is None:
            continue
        vec = p1 - p0
        if float(np.linalg.norm(vec)) < 0.04:
            continue
        if bname in ("upperarm_l", "forearm_l"):
            rest_deltas[idx_of[bname]] = _arm_tpose_to_rest_frame(vec, +1)
        elif bname in ("upperarm_r", "forearm_r"):
            rest_deltas[idx_of[bname]] = _arm_tpose_to_rest_frame(vec, -1)
        else:
            rest_deltas[idx_of[bname]] = rot_between(np.asarray(tdir, dtype=np.float64), vec)
    return rest_deltas


def retarget_standard_clips(
    rest_pivots: np.ndarray,
    joints: dict[str, list[float]] | None = None,
    bone_names: list[str] | None = None,
    parents: tuple[int, ...] | list[int] = DEFAULT_PARENTS,
    clip_names: tuple[str, ...] = ("idle", "walk", "jog"),
    library_path: Path | None = None,
) -> list[dict[str, Any]]:
    """Retarget UAL standard mocap clips onto a target 14-bone skeleton.

    Returns a list of clip dicts containing BOTH:
      - `R_world`: (nf, nb, 3, 3) float64 world rotations (p_live = R_world @ p_rest + t_world)
      - `t_world`: (nf, nb, 3) float64 world translations (for `.rvdtm` dual-quat packing)
      - `local_quats_xyzw`: (nb, nf, 4) float32 local bone quaternions (for glTF 2.0 `animations`)
      - `pelvis_trans`: (nf, 3) float32 local pelvis positions (for glTF 2.0 `animations`)
      - `times`: (nf,) float32 timestamps in seconds
      - `fps`, `frame_count`, `name`
    """
    lib = load_standard_clips(library_path)
    bnames = list(bone_names or DEFAULT_BONES)
    nb = len(bnames)
    lib_bones = list(lib["bones"])
    lib_idx = {b: i for i, b in enumerate(lib_bones)}

    rest_deltas = _compute_target_rest_deltas(rest_pivots, joints, bnames)
    target_pelvis_y = float(rest_pivots[0, 1]) if len(rest_pivots) else 0.90
    src_pelvis_y = float(lib.get("source_pelvis_y", 0.9167))
    hip_scale = target_pelvis_y / max(src_pelvis_y, 0.25)

    out_clips: list[dict[str, Any]] = []
    for cname in clip_names:
        c = lib["clips"].get(cname)
        if not c:
            continue
        times = np.asarray(c["times"], dtype=np.float32)
        nf = len(times)
        fps = float(c.get("fps", 30.0))
        q_deltas = np.asarray(c["world_delta_quats_xyzw"], dtype=np.float64)  # (nf, lib_nb, 4)
        p_offs = np.asarray(c["pelvis_offset_norm"], dtype=np.float64)  # (nf, 3)

        R_world = np.zeros((nf, nb, 3, 3), dtype=np.float64)
        t_world = np.zeros((nf, nb, 3), dtype=np.float64)
        local_quats = np.zeros((nb, nf, 4), dtype=np.float32)
        pelvis_trans = np.zeros((nf, 3), dtype=np.float32)

        for fi in range(nf):
            # Target world rotations: apply UAL T-pose world delta after un-rotating target A-pose rest delta
            for bi, bname in enumerate(bnames):
                li = lib_idx.get(bname)
                R_ual = q_xyzw_to_mat(q_deltas[fi, li]) if li is not None else np.eye(3, dtype=np.float64)
                R_world[fi, bi] = R_ual @ rest_deltas[bi].T

            # On `walk`, gently relax UAL's brisk 45-deg elbow curl so rigid A-pose hands hang neutrally at the sides
            if cname == "walk":
                for ua_name, fa_name in (("upperarm_l", "forearm_l"), ("upperarm_r", "forearm_r")):
                    if ua_name in bnames and fa_name in bnames:
                        ui, fi_b = bnames.index(ua_name), bnames.index(fa_name)
                        R_world[fi, fi_b] = _slerp_mat(R_world[fi, fi_b], R_world[fi, ui], 0.35)

            # World translations for rigid FK skinning (`p_live = R_world[bi] @ p_rest + t_world[bi]`)
            root_off = p_offs[fi] * target_pelvis_y
            # Clamp vertical drop slightly so short-legged builds never sink below floor
            root_off[1] = float(np.clip(root_off[1], -0.14 * hip_scale, 0.14 * hip_scale))
            pelvis_trans[fi] = (rest_pivots[0] + root_off).astype(np.float32)

            for bi in range(nb):
                par = int(parents[bi])
                p_rest = rest_pivots[bi]
                if par < 0:
                    t_world[fi, bi] = (p_rest + root_off) - R_world[fi, bi] @ p_rest
                    R_loc = R_world[fi, bi]
                else:
                    p_live = R_world[fi, par] @ p_rest + t_world[fi, par]
                    t_world[fi, bi] = p_live - R_world[fi, bi] @ p_rest
                    R_loc = R_world[fi, par].T @ R_world[fi, bi]
                q = mat_to_q_xyzw(R_loc).astype(np.float32)
                if fi > 0 and float(np.dot(local_quats[bi, fi - 1], q)) < 0.0:
                    q = -q
                local_quats[bi, fi] = q

        out_clips.append(
            {
                "name": cname,
                "fps": fps,
                "frame_count": nf,
                "times": times,
                "R_world": R_world,
                "t_world": t_world,
                "local_quats_xyzw": local_quats,
                "pelvis_trans": pelvis_trans,
            }
        )
    return out_clips


# ── One-off UAL GLB extractor -> packages/parahuman-data/animations/standard_clips.json ──

def import_ual_glb(
    glb_path: Path,
    out_path: Path,
    clip_map: dict[str, str] | None = None,
) -> dict[str, Any]:
    """Extract canonical T-pose world-space delta clips from a UAL/UE5-named GLB."""
    clip_map = clip_map or {
        "idle": "Idle_Loop",
        "walk": "Walk_Loop",
        "jog": "Jog_Fwd_Loop",
    }
    raw = glb_path.read_bytes()
    jlen = struct.unpack_from("<I", raw, 12)[0]
    doc = json.loads(raw[20 : 20 + jlen].decode("utf-8"))
    bin_off = 20 + jlen
    bin_len = struct.unpack_from("<I", raw, bin_off)[0]
    blob = raw[bin_off + 8 : bin_off + 8 + bin_len]

    comp_map = {5120: np.int8, 5121: np.uint8, 5122: np.int16, 5123: np.uint16, 5125: np.uint32, 5126: np.float32}
    type_dims = {"SCALAR": 1, "VEC2": 2, "VEC3": 3, "VEC4": 4, "MAT4": 16}

    def read_acc(i: int) -> np.ndarray:
        a = doc["accessors"][i]
        bv = doc["bufferViews"][a["bufferView"]]
        off = bv.get("byteOffset", 0) + a.get("byteOffset", 0)
        dims = type_dims[a["type"]]
        dt = np.dtype(comp_map[a["componentType"]])
        arr = np.frombuffer(blob, dtype=dt, count=a["count"] * dims, offset=off).copy()
        return arr.reshape((a["count"], dims)) if dims > 1 else arr

    nodes = doc["nodes"]
    parent_of: dict[int, int] = {}
    for ni, n in enumerate(nodes):
        for ch in n.get("children", []):
            parent_of[int(ch)] = ni
    by_name = {str(n.get("name", "")): ni for ni, n in enumerate(nodes)}

    def eval_world(tracks: dict[tuple[int, str], np.ndarray], fi: int | None) -> dict[int, np.ndarray]:
        W: dict[int, np.ndarray] = {}

        def get(ni: int) -> np.ndarray:
            if ni in W:
                return W[ni]
            n = nodes[ni]
            t = np.array(n.get("translation", [0.0, 0.0, 0.0]), dtype=np.float64)
            q = np.array(n.get("rotation", [0.0, 0.0, 0.0, 1.0]), dtype=np.float64)
            s = np.array(n.get("scale", [1.0, 1.0, 1.0]), dtype=np.float64)
            if fi is not None:
                if (ni, "translation") in tracks:
                    arr = tracks[(ni, "translation")]
                    t = arr[min(fi, len(arr) - 1)].astype(np.float64)
                if (ni, "rotation") in tracks:
                    arr = tracks[(ni, "rotation")]
                    q = arr[min(fi, len(arr) - 1)].astype(np.float64)
                if (ni, "scale") in tracks:
                    arr = tracks[(ni, "scale")]
                    s = arr[min(fi, len(arr) - 1)].astype(np.float64)
            M = np.eye(4, dtype=np.float64)
            M[:3, :3] = q_xyzw_to_mat(q) * s[None, :]
            M[:3, 3] = t
            if ni in parent_of:
                M = get(parent_of[ni]) @ M
            W[ni] = M
            return M

        for ni in range(len(nodes)):
            get(ni)
        return W

    W_rest = eval_world({}, None)
    pelvis_ni = by_name["pelvis"]
    rest_pelvis = W_rest[pelvis_ni][:3, 3].copy()
    src_pelvis_y = float(rest_pelvis[1])

    # Extract pure rotation part of rest world matrices
    R_rest: dict[str, np.ndarray] = {}
    for bname, ual_name in UAL_BONE_MAP.items():
        M = W_rest[by_name[ual_name]][:3, :3]
        # Polar orthonormalization removes any uniform node scale
        U, _, Vt = np.linalg.svd(M)
        R = U @ Vt
        if np.linalg.det(R) < 0:
            U[:, -1] *= -1
            R = U @ Vt
        R_rest[bname] = R

    anims_by_name = {str(a.get("name", "")): a for a in doc.get("animations", [])}
    out_clips: dict[str, Any] = {}

    for dst_name, src_name in clip_map.items():
        anim = anims_by_name.get(src_name)
        if anim is None:
            raise ValueError(f"Clip {src_name!r} not found in {glb_path}")
        tracks: dict[tuple[int, str], np.ndarray] = {}
        times: np.ndarray | None = None
        for ch in anim["channels"]:
            s = anim["samplers"][ch["sampler"]]
            t_arr = read_acc(s["input"]).astype(np.float64)
            if times is None or len(t_arr) > len(times):
                times = t_arr
            tracks[(int(ch["target"]["node"]), str(ch["target"]["path"]))] = read_acc(s["output"])
        assert times is not None and len(times) >= 2
        times = times - times[0]
        nf = len(times)
        fps = round(float((nf - 1) / max(times[-1], 1e-4)), 3)

        world_delta_quats: list[list[list[float]]] = []
        pelvis_offs: list[list[float]] = []

        # Measure raw pelvis world positions across frames so we strip any linear Z drift cleanly
        raw_pelvis = np.zeros((nf, 3), dtype=np.float64)
        W_frames: list[dict[int, np.ndarray]] = []
        for fi in range(nf):
            Wf = eval_world(tracks, fi)
            W_frames.append(Wf)
            raw_pelvis[fi] = Wf[pelvis_ni][:3, 3]

        # Strip linear forward/lateral drift while keeping natural cyclic bob & hip sway
        frac = np.linspace(0.0, 1.0, nf)
        drift_x = raw_pelvis[0, 0] + frac * (raw_pelvis[-1, 0] - raw_pelvis[0, 0])
        drift_z = raw_pelvis[0, 2] + frac * (raw_pelvis[-1, 2] - raw_pelvis[0, 2])
        pelvis_rel = raw_pelvis - rest_pelvis[None, :]
        pelvis_rel[:, 0] = (raw_pelvis[:, 0] - drift_x) + (raw_pelvis[0, 0] - rest_pelvis[0])
        pelvis_rel[:, 2] = (raw_pelvis[:, 2] - drift_z)
        pelvis_rel[:, 2] -= float(pelvis_rel[:, 2].mean())

        prev_q: list[np.ndarray | None] = [None] * len(DEFAULT_BONES)
        for fi in range(nf):
            Wf = W_frames[fi]
            frame_qs: list[list[float]] = []
            for bi, bname in enumerate(DEFAULT_BONES):
                M = Wf[by_name[UAL_BONE_MAP[bname]]][:3, :3]
                U, _, Vt = np.linalg.svd(M)
                R_live = U @ Vt
                if np.linalg.det(R_live) < 0:
                    U[:, -1] *= -1
                    R_live = U @ Vt
                R_delta = R_live @ R_rest[bname].T
                q = mat_to_q_xyzw(R_delta)
                if prev_q[bi] is not None and float(np.dot(prev_q[bi], q)) < 0.0:
                    q = -q
                prev_q[bi] = q
                frame_qs.append([round(float(v), 5) for v in q])
            world_delta_quats.append(frame_qs)
            pelvis_offs.append([round(float(v / src_pelvis_y), 5) for v in pelvis_rel[fi]])

        out_clips[dst_name] = {
            "source_clip": src_name,
            "fps": fps,
            "frame_count": nf,
            "times": [round(float(t), 5) for t in times],
            "pelvis_offset_norm": pelvis_offs,
            "world_delta_quats_xyzw": world_delta_quats,
        }

    payload = {
        "schema": "parahuman-standard-clips/1",
        "source": glb_path.name,
        "source_pelvis_y": round(src_pelvis_y, 5),
        "bones": list(DEFAULT_BONES),
        "clips": out_clips,
    }
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(payload, separators=(",", ":")), encoding="utf-8")
    return {
        "ok": True,
        "out": str(out_path),
        "bytes": out_path.stat().st_size,
        "clips": {k: {"frames": v["frame_count"], "fps": v["fps"]} for k, v in out_clips.items()},
    }


def main() -> None:
    p = argparse.ArgumentParser(description="Import UAL/Mixamo standard clips into packages/parahuman-data/animations/")
    p.add_argument("--import-glb", type=Path, required=True, help="Source UAL/UE5 GLB with Idle_Loop/Walk_Loop/Jog_Fwd_Loop")
    p.add_argument("--out", type=Path, default=default_clips_path(), help="Output JSON clip library path")
    args = p.parse_args()
    print(json.dumps(import_ual_glb(args.import_glb, args.out)))


if __name__ == "__main__":
    main()
