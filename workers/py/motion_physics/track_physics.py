#!/usr/bin/env python3
"""
Step 3 Controlled Physics-Tracking Kernel (`motion-physics/1`).

Tracks a kinematic SOMA-77 / SOMA-30 / Kimodo motion through a closed-loop physics
simulator and writes back a physically grounded motion with articulated finger
re-composition:

Modes:
  - `protomotions` (primary): converts the input motion into ProtoMotions `anatomic_soma`
    (52 serial hinges, 53 bodies) via exact analytical `canonical_soma_poses` + `hinge_seed`,
    runs NVIDIA's MuJoCo-verified domain-randomized `anatomic_soma_bones_fsq` PPO/FSQ tracker
    inside CPU MuJoCo 3.x, records every physically simulated semantic body pose, transforms
    back with exact machine-precision inverse into Y-up SOMA-23, and optionally splices the
    original Kimodo SOMA-77 articulated finger tracks back onto `LeftHand` / `RightHand`.
  - `mujoco-pd` (fallback): lightweight pure-MuJoCo 3.x closed-loop PD trajectory tracker
    with ground contact + optional station box colliders (no pretrained checkpoint required).

Strictly stateless compute kernel per AGENTS.md: typed CLI -> tracked files + JSON report.
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import tempfile
import time
from pathlib import Path
from typing import Any

import mujoco
import numpy as np
from scipy.spatial.transform import Rotation

from motion_io import (
    CanonicalSoma23Clip,
    SOMA23_NAMES,
    SOMA23_PARENTS,
    SOMASKEL77_NAMES,
    _local_from_global,
    _normalize_quats,
    load_any_motion,
    write_bvh_with_preserved_fingers,
    write_soma23_as_soma_json,
)

# Exact ProtoMotions SOMA Y-up <-> Z-up basis pair (from `convert_soma23_to_proto.py`)
_ROT1 = Rotation.from_euler("xyz", np.array([-np.pi / 2.0, 0.0, 0.0]), degrees=False)
_ROT2 = Rotation.from_euler("xyz", np.array([-np.pi / 2.0, np.pi, 0.0]), degrees=False)
_ROT1_INV = _ROT1.inv()
_ROT2_INV = _ROT2.inv()

# ProtoMotions SOMA23 (-Y fwd, +Z up) <-> Anatomic SOMA (+X fwd, +Y left, +Z up)
_SOMA_TO_CANONICAL = np.array(
    [[0.0, -1.0, 0.0], [1.0, 0.0, 0.0], [0.0, 0.0, 1.0]],
    dtype=np.float64,
)

# Exact MJCF semantic body order in `soma23_humanoid.xml` / `anatomic_soma.xml`
PROTO_MJCF_NAMES: list[str] = [
    "Hips", "Spine1", "Spine2", "Chest",
    "Neck1", "Neck2", "Head",
    "RightShoulder", "RightArm", "RightForeArm", "RightHand",
    "LeftShoulder", "LeftArm", "LeftForeArm", "LeftHand",
    "RightLeg", "RightShin", "RightFoot", "RightToeBase",
    "LeftLeg", "LeftShin", "LeftFoot", "LeftToeBase",
]


def _default_protomotions_root() -> Path | None:
    env_p = os.environ.get("PROTOMOTIONS_REPO") or os.environ.get("PROTOMOTIONS_ROOT")
    if env_p and Path(env_p).is_dir():
        return Path(env_p).resolve()
    candidates = [
        Path.home() / ".cache" / "asset-studio" / "motion-physics" / "ProtoMotions",
        Path("/mnt/den-nas-dev/gpu-lab/motion-physics/ProtoMotions"),
    ]
    for c in candidates:
        if c.is_dir():
            return c
    return None


def _yup_soma23_to_proto_anatomic_pt(
    clip: CanonicalSoma23Clip,
    proto_root: Path,
    out_pt: Path,
    source_npz: Path | None = None,
    source_bvh: Path | None = None,
) -> dict[str, Any]:
    """
    Converts a Y-up CanonicalSoma23Clip (or Kimodo `.npz` / SOMA-77 `.bvh`) directly into a
    packed `anatomic_soma` `.pt` MotionLib ready for `anatomic_soma_bones_fsq` in MuJoCo.
    """
    import torch

    if str(proto_root) not in sys.path:
        sys.path.insert(0, str(proto_root))
    scripts_dir = proto_root / "data" / "scripts"
    anat_dir = scripts_dir / "from_soma_to_anatomical_soma"
    for d in (scripts_dir, anat_dir):
        if str(d) not in sys.path:
            sys.path.insert(0, str(d))

    from protomotions.components.pose_lib import (
        compute_cartesian_velocity,
        extract_kinematic_info,
        fk_batch_mjcf_with_velocities,
    )
    from soma23_to_anatomical_soma_retargeting import (
        canonical_soma_poses,
        hinge_seed,
        quality_metrics,
        semantic_names,
    )

    soma23_xml = proto_root / "protomotions/data/assets/mjcf/soma23_humanoid.xml"
    anat_xml = proto_root / "protomotions/data/assets/mjcf/anatomic_soma.xml"
    soma_kin = extract_kinematic_info(str(soma23_xml))
    anat_kin = extract_kinematic_info(str(anat_xml))
    sem_names = semantic_names(anat_xml)
    semantic_ids = [anat_kin.body_names.index(n) for n in sem_names]

    T = clip.global_pos.shape[0]
    fps = float(clip.fps)
    dt = 1.0 / max(1.0, fps)

    tpose_offsets_used: np.ndarray | None = None

    # Prefer official Kimodo NPZ path when available so FK matches ProtoMotions bit-for-bit
    if source_npz is not None and source_npz.is_file():
        from convert_soma23_to_proto import (
            SOMASKEL77_TO_MJCF_INDICES,
            create_motion_from_soma23_data,
        )

        raw = np.load(source_npz, allow_pickle=True)
        local_rot_mats = np.asarray(raw["local_rot_mats"], dtype=np.float32)
        posed_joints = np.asarray(raw["posed_joints"], dtype=np.float32)
        if local_rot_mats.ndim == 5:
            local_rot_mats = local_rot_mats[0]
        if posed_joints.ndim == 4:
            posed_joints = posed_joints[0]
        # Subselect 77 -> 23 in ProtoMotions MJCF order
        sel_rot = torch.from_numpy(local_rot_mats[:, SOMASKEL77_TO_MJCF_INDICES, :, :])
        root_pos_t = torch.from_numpy(posed_joints[:, 0, :])
        soma_motion = create_motion_from_soma23_data(
            local_rot_mats=sel_rot,
            root_pos=root_pos_t,
            kinematic_info=soma_kin,
            fps=int(round(fps)),
        )
        p_soma = soma_motion.rigid_body_pos.cpu().numpy().astype(np.float64)
        r_soma = soma_motion.rigid_body_rot.cpu().numpy().astype(np.float64)
        T = p_soma.shape[0]
        # Auto-detect whether companion BVH uses non-T-pose bone-axis zero-pose or standard T-pose
        tpose_path = proto_root / "data/soma/standard_t_pose_global_offsets_rots.p"
        if source_bvh is not None and source_bvh.is_file() and tpose_path.is_file():
            try:
                from bvh import SkeletonBvh, change_tpose, load_bvh_animation

                bvh_sk = SkeletonBvh()
                bvh_sk.load_from_bvh(str(source_bvh), exclude_bones={"Root"})
                rt_b, lr_b = load_bvh_animation(str(source_bvh), bvh_sk)
                if lr_b.shape[1] == 77:
                    if float(np.median(np.abs(rt_b[:, 1]))) > 5.0:
                        rt_b = rt_b * 0.01
                    tpose_off_t = torch.load(tpose_path, weights_only=False).float()
                    lr_bt = torch.tensor(lr_b[:1], dtype=torch.float32)
                    rt_bt = torch.tensor(rt_b[:1], dtype=torch.float32)
                    m_r = create_motion_from_soma23_data(
                        lr_bt[:, SOMASKEL77_TO_MJCF_INDICES, :, :], rt_bt, soma_kin, int(round(fps))
                    )
                    chg_bt, _ = change_tpose(lr_bt, tpose_off_t, bvh_sk.get_parent_indices())
                    m_c = create_motion_from_soma23_data(
                        chg_bt[:, SOMASKEL77_TO_MJCF_INDICES, :, :], rt_bt, soma_kin, int(round(fps))
                    )
                    hi, lfi, rfi = sem_names.index("Head"), sem_names.index("LeftFoot"), sem_names.index("RightFoot")
                    score_r = float(m_r.rigid_body_pos[0, hi, 2] - min(m_r.rigid_body_pos[0, lfi, 2], m_r.rigid_body_pos[0, rfi, 2]))
                    score_c = float(m_c.rigid_body_pos[0, hi, 2] - min(m_c.rigid_body_pos[0, lfi, 2], m_c.rigid_body_pos[0, rfi, 2]))
                    if score_c > score_r:
                        tpose_offsets_used = tpose_off_t.cpu().numpy().astype(np.float64)
            except Exception:
                tpose_offsets_used = None
    elif source_bvh is not None and source_bvh.is_file() and (proto_root / "data/soma/standard_t_pose_global_offsets_rots.p").is_file():
        # Official ProtoMotions SOMA-77 BVH -> standard T-pose -> soma23 MJCF FK pipeline
        from bvh import SkeletonBvh, change_tpose, load_bvh_animation
        from convert_soma23_to_proto import (
            SOMASKEL77_TO_MJCF_INDICES,
            create_motion_from_soma23_data,
        )

        bvh_skel = SkeletonBvh()
        bvh_skel.load_from_bvh(str(source_bvh), exclude_bones={"Root"})
        root_trans, bvh_local_rots = load_bvh_animation(str(source_bvh), bvh_skel)
        if bvh_local_rots.shape[1] == 77:
            # Auto-detect cm vs m
            if float(np.median(np.abs(root_trans[:, 1]))) > 5.0:
                root_trans = root_trans * 0.01
            tpose_offsets_t = torch.load(
                proto_root / "data/soma/standard_t_pose_global_offsets_rots.p",
                weights_only=False,
            )
            raw_local_t = torch.tensor(bvh_local_rots, dtype=torch.float32)
            root_t = torch.tensor(root_trans, dtype=torch.float32)

            # Auto-detect whether this SOMA-77 BVH was exported with `standard_tpose=True`
            # (Kimodo demo exports) or `standard_tpose=False` (BONES-SEED bone-axis zero-pose)
            # by comparing upright torso/foot geometry after MJCF FK.
            m_raw = create_motion_from_soma23_data(
                local_rot_mats=raw_local_t[:, SOMASKEL77_TO_MJCF_INDICES, :, :],
                root_pos=root_t,
                kinematic_info=soma_kin,
                fps=int(round(fps)),
            )
            chg_local_t, _ = change_tpose(
                raw_local_t,
                tpose_offsets_t.to(dtype=torch.float32),
                bvh_skel.get_parent_indices(),
            )
            m_chg = create_motion_from_soma23_data(
                local_rot_mats=chg_local_t[:, SOMASKEL77_TO_MJCF_INDICES, :, :],
                root_pos=root_t,
                kinematic_info=soma_kin,
                fps=int(round(fps)),
            )
            head_i = sem_names.index("Head")
            lfoot_i = sem_names.index("LeftFoot")
            rfoot_i = sem_names.index("RightFoot")

            def _upright_score(mot) -> float:
                pos0 = mot.rigid_body_pos[0].cpu().numpy()
                head_above = float(pos0[head_i, 2] - pos0[0, 2])
                feet_below = float(pos0[0, 2] - min(pos0[lfoot_i, 2], pos0[rfoot_i, 2]))
                return head_above + feet_below

            if _upright_score(m_chg) > _upright_score(m_raw):
                soma_motion = m_chg
                tpose_offsets_used = tpose_offsets_t.cpu().numpy().astype(np.float64)
            else:
                soma_motion = m_raw
                tpose_offsets_used = None
            p_soma = soma_motion.rigid_body_pos.cpu().numpy().astype(np.float64)
            r_soma = soma_motion.rigid_body_rot.cpu().numpy().astype(np.float64)
            T = p_soma.shape[0]
        else:
            name_to_ci = {n: i for i, n in enumerate(clip.joint_names)}
            idx_order = [name_to_ci[n] for n in sem_names]
            p_yup = clip.global_pos[:, idx_order, :]
            q_yup = clip.global_quats_xyzw[:, idx_order, :]
            p_soma = _ROT2.apply(p_yup.reshape(-1, 3)).reshape(T, 23, 3)
            r_yup = Rotation.from_quat(q_yup.reshape(-1, 4))
            r_soma = (_ROT2 * r_yup * _ROT1).as_quat().reshape(T, 23, 4)
    else:
        # Convert CanonicalSoma23Clip (Y-up, SOMA23_NAMES order) -> ProtoMotions soma23 (Z-up, sem_names order)
        name_to_ci = {n: i for i, n in enumerate(clip.joint_names)}
        idx_order = [name_to_ci[n] for n in sem_names]
        p_yup = clip.global_pos[:, idx_order, :]              # (T, 23, 3)
        q_yup = clip.global_quats_xyzw[:, idx_order, :]       # (T, 23, 4)

        p_soma = _ROT2.apply(p_yup.reshape(-1, 3)).reshape(T, 23, 3)
        r_yup = Rotation.from_quat(q_yup.reshape(-1, 4))
        r_soma = (_ROT2 * r_yup * _ROT1).as_quat().reshape(T, 23, 4)

    # Compute heuristic floor contacts in soma23 Z-up frame (for contact-aware rewards)
    foot_sem_idxs = [sem_names.index(n) for n in ("LeftFoot", "LeftToeBase", "RightFoot", "RightToeBase")]
    min_foot_z = float(np.percentile(p_soma[:, foot_sem_idxs, 2], 5))
    contacts_sem = np.zeros((T, len(sem_names)), dtype=bool)
    for fi in foot_sem_idxs:
        h = p_soma[:, fi, 2] - max(0.0, min(0.08, min_foot_z))
        vel = np.zeros(T, dtype=np.float64)
        if T > 1:
            vel[1:] = np.linalg.norm(np.diff(p_soma[:, fi], axis=0), axis=-1) / dt
            vel[0] = vel[1]
        contacts_sem[:, fi] = (h <= 0.045) & (vel <= 0.45)

    # Transform soma23 (-Y fwd, Z up) -> anatomic_soma canonical (+X fwd, +Y left, +Z up)
    p_can, r_can = canonical_soma_poses(p_soma, r_soma)

    # Shift floor contact baseline cleanly so feet rest at z >= 0.01 m in MuJoCo
    # (prevents initial-step floor penetration explosion on reset)
    foot_z_min = float(np.min(p_can[0, foot_sem_idxs, 2]))
    z_lift = 0.0
    if foot_z_min < 0.035:
        z_lift = 0.04 - foot_z_min
        p_can[:, :, 2] += z_lift

    # Analytical bounded 52-hinge decomposition (`hinge_seed`)
    seed_q, dof_names = hinge_seed(anat_xml, r_can)
    if dof_names != anat_kin.dof_names:
        raise RuntimeError("anatomic_soma hinge_seed DOF order mismatch with MJCF")

    qpos = torch.tensor(
        np.concatenate((p_can[:, 0], r_can[:, 0, [3, 0, 1, 2]], seed_q), axis=1),
        dtype=torch.float32,
    )
    state = fk_batch_mjcf_with_velocities(anat_kin, qpos, fps=1.0 / dt, velocity_max_horizon=1)
    fit_metrics = quality_metrics(
        p_can,
        r_can,
        state.rigid_body_pos[:, semantic_ids].numpy(),
        state.rigid_body_rot[:, semantic_ids].numpy(),
        seed_q,
        sem_names,
    )

    mapped_contacts = torch.zeros((T, anat_kin.num_bodies), dtype=torch.bool)
    mapped_contacts[:, semantic_ids] = torch.from_numpy(contacts_sem)

    dps = torch.tensor(seed_q, dtype=torch.float32)
    dvs = (
        compute_cartesian_velocity(dps, 1.0 / dt, velocity_max_horizon=1)
        if T > 1
        else torch.zeros_like(dps)
    )

    packed = {
        "gts": state.rigid_body_pos,
        "grs": state.rigid_body_rot,
        "gvs": state.rigid_body_vel if T > 1 else torch.zeros_like(state.rigid_body_pos),
        "gavs": state.rigid_body_ang_vel if T > 1 else torch.zeros_like(state.rigid_body_pos),
        "dps": dps,
        "dvs": dvs,
        "contacts": mapped_contacts,
        "lrs": None,
        "motion_num_frames": torch.tensor([T], dtype=torch.long),
        "motion_dt": torch.tensor([dt], dtype=torch.float32),
        "motion_lengths": torch.tensor([(T - 1) * dt], dtype=torch.float32),
        "motion_weights": torch.tensor([1.0], dtype=torch.float32),
        "motion_files": (f"{clip.name}.motion",),
        "length_starts": torch.tensor([0], dtype=torch.long),
    }
    out_pt.parent.mkdir(parents=True, exist_ok=True)
    torch.save(packed, out_pt)

    return {
        "frames": T,
        "fps": fps,
        "dt": dt,
        "zLiftM": round(z_lift, 4),
        "semNames": sem_names,
        "semanticIds": semantic_ids,
        "hingeSeedPosMeanMm": round(float(fit_metrics.get("position_mean_m", 0.0)) * 1000.0, 2),
        "hingeSeedPosMaxMm": round(float(fit_metrics.get("position_max_m", 0.0)) * 1000.0, 2),
        "hingeSeedRotMeanDeg": round(float(fit_metrics.get("rotation_mean_deg", fit_metrics.get("orientation_mean_deg", 0.0))), 2),
        "hingeSeedMetrics": {k: (round(float(v), 4) if isinstance(v, (int, float, np.floating, np.integer)) else v) for k, v in fit_metrics.items() if not isinstance(v, (dict, list))},
        "refCanonicalPos": p_can,
        "refCanonicalRot": r_can,
        "tposeOffsets77": tpose_offsets_used,
    }


def _proto_anatomic_to_yup_soma23(
    sim_pos_can: np.ndarray,     # (T, 23, 3) in sem_names order, +X fwd +Z up
    sim_rot_can: np.ndarray,     # (T, 23, 4) xyzw in sem_names order, +X fwd +Z up
    sem_names: list[str],
    z_lift_m: float,
    template_clip: CanonicalSoma23Clip,
    sim_fps: float,
    contacts_4: np.ndarray | None = None,
) -> CanonicalSoma23Clip:
    """Exact analytical inverse from `anatomic_soma` MuJoCo rollout -> Y-up CanonicalSoma23Clip."""
    T = sim_pos_can.shape[0]
    p_can = sim_pos_can.copy()
    p_can[:, :, 2] -= z_lift_m

    # Inverse of canonical_soma_poses: C^T @ R @ C and p @ C
    basis = _SOMA_TO_CANONICAL
    p_soma = p_can @ basis
    mats_can = Rotation.from_quat(sim_rot_can.reshape(-1, 4)).as_matrix()
    mats_soma = basis.T @ mats_can @ basis
    r_soma = Rotation.from_matrix(mats_soma)

    # Inverse of convert_soma23_to_proto: p_yup = rot2^-1(p_soma), q_yup = rot2^-1 * q_soma * rot1^-1
    p_yup_sem = _ROT2_INV.apply(p_soma.reshape(-1, 3)).reshape(T, 23, 3)
    q_yup_sem = (_ROT2_INV * r_soma * _ROT1_INV).as_quat().reshape(T, 23, 4)

    # Reorder from PROTO_MJCF_NAMES (sem_names) -> SOMA23_NAMES
    sem_idx = {n: i for i, n in enumerate(sem_names)}
    order = [sem_idx[n] for n in SOMA23_NAMES]
    g_pos = p_yup_sem[:, order, :]
    g_quat = _normalize_quats(q_yup_sem[:, order, :])

    # Compensate static vertical sole-thickness offset between `anatomic_soma.xml`'s capsule feet
    # and the source SOMA clip's floor baseline (pure constant Y shift; preserves all simulated
    # vertical weight shifts, bounces, and flight phases verbatim!).
    foot_idxs = [SOMA23_NAMES.index(n) for n in ("LeftFoot", "LeftToeBase", "RightFoot", "RightToeBase")]
    src_base_y = float(np.percentile(template_clip.global_pos[:, foot_idxs, 1], 5))
    sim_base_y = float(np.percentile(g_pos[:, foot_idxs, 1], 5))
    g_pos[:, :, 1] += (src_base_y - sim_base_y)

    l_quat = _local_from_global(g_quat, SOMA23_PARENTS)

    return CanonicalSoma23Clip(
        name=f"{template_clip.name}_physics",
        fps=sim_fps,
        source_format="protomotions-mujoco",
        joint_names=list(SOMA23_NAMES),
        parents=list(SOMA23_PARENTS),
        rest_offsets=template_clip.rest_offsets.copy(),
        global_pos=g_pos,
        global_quats_xyzw=g_quat,
        local_quats_xyzw=l_quat,
        foot_contacts=contacts_4,
    )


def run_protomotions_tracking(
    clip: CanonicalSoma23Clip,
    proto_root: Path,
    checkpoint_path: Path,
    source_npz: Path | None = None,
    source_bvh: Path | None = None,
) -> tuple[CanonicalSoma23Clip, dict[str, Any], np.ndarray | None]:
    """
    Runs NVIDIA's pretrained `anatomic_soma_bones_fsq` PPO/FSQ tracker inside CPU MuJoCo
    on the input motion, recording every simulated semantic body frame!
    """
    t0 = time.perf_counter()
    if str(proto_root) not in sys.path:
        sys.path.insert(0, str(proto_root))

    # ProtoMotions requires importing the simulator before torch/lightning utilities
    os.environ.setdefault("MUJOCO_GL", "osmesa")
    orig_cwd = os.getcwd()
    os.chdir(str(proto_root))
    try:
        from protomotions.utils.simulator_imports import import_simulator_before_torch

        import_simulator_before_torch("mujoco")

        import torch

        # PyTorch >= 2.16 removed `torch.jit.script`; provide an eager identity shim so
        # ProtoMotions `@torch.jit.script` math helpers run cleanly on modern PyTorch.
        if not hasattr(torch.jit, "script"):
            def _eager_jit_script(obj=None, *args, **kwargs):
                if obj is None:
                    return lambda f: f
                return obj
            torch.jit.script = _eager_jit_script  # type: ignore[attr-defined]
        if not hasattr(torch.jit, "ScriptModule"):
            torch.jit.ScriptModule = torch.nn.Module  # type: ignore[attr-defined]
        if not hasattr(torch.jit, "script_method"):
            torch.jit.script_method = lambda fn: fn  # type: ignore[attr-defined]

        from lightning.fabric import Fabric
        from protomotions.utils.experiment_configs import load_experiment_configs_from_checkpoint
        from protomotions.simulator.factory import update_simulator_config_for_test
        from protomotions.utils.inference_utils import derive_inference_configs, recipe_hooks
        from protomotions.utils.component_builder import build_env_from_configs
        from protomotions.utils.hydra_replacement import get_class
        from protomotions.utils.fabric_config import FabricConfig

        with tempfile.TemporaryDirectory(prefix="proto-track-") as tmpdir:
            motion_pt = Path(tmpdir) / f"{clip.name}.pt"
            prep = _yup_soma23_to_proto_anatomic_pt(
                clip, proto_root, motion_pt, source_npz=source_npz, source_bvh=source_bvh
            )
            sem_names: list[str] = prep["semNames"]
            semantic_ids: list[int] = prep["semanticIds"]
            T_ref = int(prep["frames"])
            dt_ref = float(prep["dt"])
            dur_ref = max(dt_ref, (T_ref - 1) * dt_ref)

            training = load_experiment_configs_from_checkpoint(checkpoint_path)
            training.simulator = update_simulator_config_for_test(
                current_simulator_config=training.simulator,
                new_simulator="mujoco",
                robot_config=training.robot,
            )

            # Build lightweight argparse namespace matching inference_agent defaults
            ns = argparse.Namespace(
                checkpoint=str(checkpoint_path),
                full_eval=False,
                headless=True,
                simulator="mujoco",
                num_envs=1,
                motion_file=str(motion_pt),
                scenes_file=None,
                overrides=[],
                inference_config=None,
            )
            overrides = {
                "simulator.num_envs": 1,
                "simulator.headless": True,
                "motion_lib.motion_file": str(motion_pt),
                "motion_lib.motion_file_shard_indices": None,
            }
            view = derive_inference_configs(
                training,
                ns,
                overrides,
                recipe_hooks(checkpoint_path.parent, None),
            )
            view.scene_lib.scene_file = None
            view.scene_lib.asset_root = None

            # Disable early termination so we can capture the full clip trajectory and measure
            # exact tracking accuracy / recovery behavior across every frame!
            if hasattr(view.env, "max_episode_length"):
                view.env.max_episode_length = max(1000, T_ref * 4)

            # Use a compact flat terrain patch for single-env MuJoCo tracking (avoids meshing an
            # 8.6M-vertex multi-level training heightfield, speeding startup from ~60s -> ~5s).
            if hasattr(view, "terrain") and view.terrain is not None:
                for attr, val in (("map_length", 20.0), ("map_width", 20.0), ("num_levels", 1), ("num_terrains", 1)):
                    if hasattr(view.terrain, attr):
                        setattr(view.terrain, attr, val)

            fabric = Fabric(
                **FabricConfig(
                    accelerator="cpu",
                    devices=1,
                    num_nodes=1,
                    loggers=[],
                    callbacks=[],
                ).as_kwargs()
            )
            fabric.launch()

            env = build_env_from_configs(view, fabric.device)
            AgentClass = get_class(view.agent._target_)
            agent = AgentClass(
                config=view.agent,
                env=env,
                fabric=fabric,
                root_dir=checkpoint_path.parent,
            )
            agent.setup(training=False)
            agent.load(
                str(checkpoint_path),
                load_env=False,
                load_training_state=False,
                for_inference=True,
            )
            agent.eval()

            # Read simulator control dt (typically 50 Hz = 0.02 s for anatomic_soma_bones_fsq!)
            ctrl_dt = float(getattr(env, "dt", dt_ref))
            n_steps = max(2, int(round(dur_ref / ctrl_dt)))

            # Force clip start at t = 0.0 (deterministic full-clip rollout from frame 0)
            if hasattr(env, "motion_manager") and hasattr(env.motion_manager, "config"):
                if hasattr(env.motion_manager.config, "init_start_prob"):
                    env.motion_manager.config.init_start_prob = 1.0

            sim_pos_list: list[np.ndarray] = []
            sim_rot_list: list[np.ndarray] = []
            sim_times: list[float] = []
            pos_err_m_list: list[float] = []
            terminated_early = False
            early_term_time: float | None = None

            try:
                with torch.no_grad():
                    obs, _ = env.reset(torch.tensor([0], dtype=torch.long, device=fabric.device))
                    # Record initial reset state at t = 0
                    st0 = env.simulator.get_robot_state()
                    sim_pos_list.append(st0.rigid_body_pos[0, semantic_ids].cpu().numpy().astype(np.float64))
                    sim_rot_list.append(st0.rigid_body_rot[0, semantic_ids].cpu().numpy().astype(np.float64))
                    sim_times.append(0.0)

                    for step in range(n_steps):
                        agent.pre_collect_step(step)
                        obs_in = agent.add_agent_info_to_obs(obs)
                        obs_td = agent.obs_dict_to_tensordict(obs_in)
                        action = agent.evaluator._policy_action(obs_td)
                        obs, _, dones, _, extras = env.step(action)

                        st = env.simulator.get_robot_state()
                        cur_pos = st.rigid_body_pos[0, semantic_ids].cpu().numpy().astype(np.float64)
                        cur_rot = st.rigid_body_rot[0, semantic_ids].cpu().numpy().astype(np.float64)
                        t_cur = (step + 1) * ctrl_dt
                        sim_pos_list.append(cur_pos)
                        sim_rot_list.append(cur_rot)
                        sim_times.append(t_cur)

                        # Compare against reference canonical semantic body positions at t_cur
                        ref_f = min(T_ref - 1, max(0, int(round(t_cur / dt_ref))))
                        err_m = float(np.mean(np.linalg.norm(cur_pos - prep["refCanonicalPos"][ref_f], axis=-1)))
                        pos_err_m_list.append(err_m)

                        if bool(dones[0].item()) and not terminated_early and t_cur < dur_ref - ctrl_dt * 2:
                            terminated_early = True
                            early_term_time = round(t_cur, 3)
                            # Keep stepping without resetting only if env didn't auto-reset; break cleanly if reset occurred
                            break
            finally:
                if hasattr(env.simulator, "shutdown"):
                    env.simulator.shutdown()

            sim_pos_raw = np.stack(sim_pos_list, axis=0)   # (N_sim, 23, 3)
            sim_rot_raw = np.stack(sim_rot_list, axis=0)   # (N_sim, 23, 4)
            t_sim_arr = np.asarray(sim_times, dtype=np.float64)

            # ProtoMotions spawns env 0 on a flat terrain tile at an arbitrary horizontal offset
            # (e.g. [127.8, 75.2]). Subtract that constant XY spawn origin so the tracked trajectory
            # aligns with the reference clip's world origin without altering any relative motion!
            spawn_xy = sim_pos_raw[0, 0, :2] - prep["refCanonicalPos"][0, 0, :2]
            sim_pos_raw[:, :, 0] -= spawn_xy[0]
            sim_pos_raw[:, :, 1] -= spawn_xy[1]

            # Resample cleanly back onto the source clip's exact frame grid (`T_ref` frames at `clip.fps`)
            # so finger re-composition & A/B frame-by-frame comparisons stay 1:1 synchronized!
            t_target = np.arange(T_ref, dtype=np.float64) * dt_ref
            # Clamp to simulated horizon if early termination occurred
            t_clamped = np.clip(t_target, 0.0, t_sim_arr[-1])
            sim_pos_resamp = np.zeros((T_ref, 23, 3), dtype=np.float64)
            sim_rot_resamp = np.zeros((T_ref, 23, 4), dtype=np.float64)
            for j in range(23):
                for k in range(3):
                    sim_pos_resamp[:, j, k] = np.interp(t_clamped, t_sim_arr, sim_pos_raw[:, j, k])
                # Slerp/Nlerp quaternions along simulated timeline
                qs = sim_rot_raw[:, j].copy()
                for s in range(1, len(qs)):
                    if np.dot(qs[s], qs[s - 1]) < 0:
                        qs[s] *= -1.0
                idx = np.clip(np.searchsorted(t_sim_arr, t_clamped, side="right") - 1, 0, max(0, len(t_sim_arr) - 2))
                for i_t, tv in enumerate(t_clamped):
                    if len(t_sim_arr) == 1 or tv <= t_sim_arr[0]:
                        sim_rot_resamp[i_t, j] = qs[0]
                    elif tv >= t_sim_arr[-1]:
                        sim_rot_resamp[i_t, j] = qs[-1]
                    else:
                        k0 = int(idx[i_t])
                        t0s, t1s = t_sim_arr[k0], t_sim_arr[k0 + 1]
                        a = 0.0 if t1s <= t0s else (tv - t0s) / (t1s - t0s)
                        qv = (1.0 - a) * qs[k0] + a * qs[k0 + 1]
                        nrm = np.linalg.norm(qv)
                        sim_rot_resamp[i_t, j] = qv / nrm if nrm > 1e-12 else qs[k0]

            tracked_clip = _proto_anatomic_to_yup_soma23(
                sim_pos_can=sim_pos_resamp,
                sim_rot_can=sim_rot_resamp,
                sem_names=sem_names,
                z_lift_m=float(prep["zLiftM"]),
                template_clip=clip,
                sim_fps=float(clip.fps),
                contacts_4=clip.foot_contacts,
            )

            # Final body-level tracking accuracy across the full resampled clip
            per_frame_err_mm = np.linalg.norm(sim_pos_resamp - prep["refCanonicalPos"], axis=-1) * 1000.0
            elapsed = round(time.perf_counter() - t0, 3)

            metrics = {
                "mode": "protomotions",
                "checkpoint": str(checkpoint_path.name),
                "simulator": "mujoco",
                "mujocoVersion": mujoco.__version__,
                "controlHz": round(1.0 / ctrl_dt, 1),
                "sourceFps": round(float(clip.fps), 2),
                "frames": T_ref,
                "simulatedSteps": len(sim_pos_list) - 1,
                "completedFullClip": not terminated_early,
                "earlyTerminationSec": early_term_time,
                "hingeSeedPosMeanMm": prep["hingeSeedPosMeanMm"],
                "hingeSeedPosMaxMm": prep["hingeSeedPosMaxMm"],
                "hingeSeedRotMeanDeg": prep["hingeSeedRotMeanDeg"],
                "meanBodyTrackingErrMm": round(float(np.mean(per_frame_err_mm)), 1),
                "p95BodyTrackingErrMm": round(float(np.percentile(per_frame_err_mm, 95)), 1),
                "maxBodyTrackingErrMm": round(float(np.max(per_frame_err_mm)), 1),
                "rootTrackingErrMeanMm": round(float(np.mean(per_frame_err_mm[:, 0])), 1),
                "elapsedSec": elapsed,
            }
            return tracked_clip, metrics, prep.get("tposeOffsets77")
    finally:
        os.chdir(orig_cwd)


def run_mujoco_pd_fallback(
    clip: CanonicalSoma23Clip,
    *,
    kp: float = 180.0,
    kd: float = 18.0,
) -> tuple[CanonicalSoma23Clip, dict[str, Any]]:
    """
    Lightweight pure-MuJoCo PD contact-stabilization fallback (no pretrained weights required).
    Simulates the 23-body Parahuman MJCF with floor friction and soft joint PD tracking.
    """
    from inv_dynamics import YUP_TO_MJ, _yup_quat_to_mj_wxyz, _yup_vec_to_mj, build_parahuman_mjcf_xml

    t0 = time.perf_counter()
    base_xml = build_parahuman_mjcf_xml(clip.rest_offsets, total_mass_kg=75.0)
    # Re-enable contacts & add floor for forward PD rollout
    sim_xml = base_xml.replace('<flag contact="disable"/>', "").replace(
        "<worldbody>",
        '<worldbody>\n    <geom name="floor" type="plane" size="25 25 0.1" friction="1.0 0.02 0.01"/>',
    )
    model = mujoco.MjModel.from_xml_string(sim_xml)
    data = mujoco.MjData(model)

    T = clip.global_pos.shape[0]
    fps = float(clip.fps)
    dt = 1.0 / max(1.0, fps)
    substeps = max(2, int(round(dt / 0.004)))
    model.opt.timestep = dt / substeps

    root_mj = _yup_vec_to_mj(clip.global_pos[:, 0])
    l_mj_wxyz = _yup_quat_to_mj_wxyz(clip.local_quats_xyzw)
    for j in range(23):
        for t in range(1, T):
            if np.dot(l_mj_wxyz[t, j], l_mj_wxyz[t - 1, j]) < 0:
                l_mj_wxyz[t, j] *= -1.0

    # Initialize qpos at frame 0 (lift slightly if foot geom starts under floor)
    data.qpos[0:3] = root_mj[0]
    data.qpos[3:7] = l_mj_wxyz[0, 0]
    for j in range(1, 23):
        data.qpos[7 + (j - 1) * 4 : 7 + j * 4] = l_mj_wxyz[0, j]
    mujoco.mj_forward(model, data)

    # Use MuJoCo's actual joint-space mass matrix diagonal `M_ii` to compute critically damped
    # per-DOF gains (`kp = wn^2 * M_ii`, `kd = 2 * zeta * wn * M_ii`) so light distal segments
    # (hands/toes) never blow up while legs/spine track smoothly under real floor contacts.
    qM_dense = np.zeros((model.nv, model.nv), dtype=np.float64)
    try:
        mujoco.mj_fullM(model, data, qM_dense)
    except TypeError:
        mujoco.mj_fullM(model, qM_dense, data.qM)
    m_diag = np.maximum(np.diag(qM_dense), 0.02)
    wn = 26.0
    zeta = 0.92
    kp_vec = (wn * wn) * m_diag
    kd_vec = (2.0 * zeta * wn) * m_diag
    # Softer root vertical/horizontal stabilization so floor contact forces carry real weight
    kp_vec[0:3] = (14.0 * 14.0) * m_diag[0:3]
    kd_vec[0:3] = (2.0 * 0.95 * 14.0) * m_diag[0:3]
    kp_vec[3:6] = (18.0 * 18.0) * m_diag[3:6]
    kd_vec[3:6] = (2.0 * 0.95 * 18.0) * m_diag[3:6]

    out_g_pos_mj = np.zeros((T, 23, 3), dtype=np.float64)
    out_g_quat_mj = np.zeros((T, 23, 4), dtype=np.float64)
    body_ids = [mujoco.mj_name2id(model, mujoco.mjtObj.mjOBJ_BODY, n) for n in SOMA23_NAMES]

    qpos_target = np.zeros(model.nq, dtype=np.float64)
    qerr = np.zeros(model.nv, dtype=np.float64)

    for t in range(T):
        qpos_target[0:3] = root_mj[t]
        qpos_target[3:7] = l_mj_wxyz[t, 0]
        for j in range(1, 23):
            qpos_target[7 + (j - 1) * 4 : 7 + j * 4] = l_mj_wxyz[t, j]

        if t > 0:
            for _ in range(substeps):
                mujoco.mj_differentiatePos(model, qerr, 1.0, data.qpos, qpos_target)
                tau = data.qfrc_bias + kp_vec * qerr - kd_vec * data.qvel
                tau[0:3] = np.clip(tau[0:3], -800.0, 800.0)
                tau[3:6] = np.clip(tau[3:6], -250.0, 250.0)
                tau[6:] = np.clip(tau[6:], -220.0, 220.0)
                data.qfrc_applied[:] = tau
                mujoco.mj_step(model, data)

        for j, bid in enumerate(body_ids):
            out_g_pos_mj[t, j] = data.xpos[bid]
            wxyz = data.xquat[bid]
            out_g_quat_mj[t, j] = [wxyz[1], wxyz[2], wxyz[3], wxyz[0]]

    # Transform back from MuJoCo Z-up -> Y-up
    g_pos = out_g_pos_mj @ YUP_TO_MJ
    mats_mj = Rotation.from_quat(out_g_quat_mj.reshape(-1, 4)).as_matrix()
    mats_yup = YUP_TO_MJ.T @ mats_mj @ YUP_TO_MJ
    g_quat = _normalize_quats(Rotation.from_matrix(mats_yup).as_quat().reshape(T, 23, 4))
    l_quat = _local_from_global(g_quat, SOMA23_PARENTS)

    err_mm = np.linalg.norm(g_pos - clip.global_pos, axis=-1) * 1000.0
    tracked = CanonicalSoma23Clip(
        name=f"{clip.name}_physics",
        fps=fps,
        source_format="mujoco-pd",
        joint_names=list(SOMA23_NAMES),
        parents=list(SOMA23_PARENTS),
        rest_offsets=clip.rest_offsets.copy(),
        global_pos=g_pos,
        global_quats_xyzw=g_quat,
        local_quats_xyzw=l_quat,
        foot_contacts=clip.foot_contacts,
    )
    metrics = {
        "mode": "mujoco-pd",
        "simulator": "mujoco",
        "mujocoVersion": mujoco.__version__,
        "frames": T,
        "completedFullClip": True,
        "meanBodyTrackingErrMm": round(float(np.mean(err_mm)), 1),
        "p95BodyTrackingErrMm": round(float(np.percentile(err_mm, 95)), 1),
        "maxBodyTrackingErrMm": round(float(np.max(err_mm)), 1),
        "elapsedSec": round(time.perf_counter() - t0, 3),
    }
    return tracked, metrics


def _smooth_wrist_rotations(
    clip: CanonicalSoma23Clip,
    cutoff_hz: float = 5.0,
) -> None:
    """
    Applies a gentle zero-phase Butterworth low-pass filter ONLY to the left/right wrist
    local rotations (`LeftHand`, `RightHand`) in place, removing the ~4-7°/frame buzz from
    ProtoMotions' weak 6 N·m wrist actuators without touching torso, arm, or leg physics.
    """
    T = clip.local_quats_xyzw.shape[0]
    if cutoff_hz <= 0.0 or T < 12 or clip.fps <= cutoff_hz * 2.2:
        return
    try:
        from scipy.signal import butter, filtfilt
    except Exception:
        return

    b, a = butter(2, cutoff_hz / (0.5 * clip.fps), btype="low")
    for wrist_name, parent_name in (("LeftHand", "LeftForeArm"), ("RightHand", "RightForeArm")):
        wi = SOMA23_NAMES.index(wrist_name)
        pi = SOMA23_NAMES.index(parent_name)
        lq = clip.local_quats_xyzw[:, wi].copy()
        for t in range(1, T):
            if np.dot(lq[t], lq[t - 1]) < 0:
                lq[t] *= -1.0
        padlen = min(T - 1, 9)
        sm = np.empty_like(lq)
        for k in range(4):
            sm[:, k] = filtfilt(b, a, lq[:, k], padlen=padlen)
        norms = np.linalg.norm(sm, axis=-1, keepdims=True)
        sm = sm / np.where(norms < 1e-12, 1.0, norms)
        clip.local_quats_xyzw[:, wi] = sm
        rp = Rotation.from_quat(clip.global_quats_xyzw[:, pi])
        clip.global_quats_xyzw[:, wi] = (rp * Rotation.from_quat(sm)).as_quat()


def main() -> int:
    parser = argparse.ArgumentParser(description="Step 3 physics-grounded motion tracking kernel")
    parser.add_argument("input", help="Input motion (.npz, .bvh, .soma.json, or .glb)")
    parser.add_argument("--out-dir", required=True, help="Output directory for tracked.soma.json, tracked.bvh, metrics.json")
    parser.add_argument(
        "--mode",
        default="protomotions",
        choices=["protomotions", "mujoco-pd"],
        help="Physics tracker backend (default: protomotions anatomic_soma_bones_fsq on MuJoCo)",
    )
    parser.add_argument("--source-bvh", default="", help="Optional Kimodo SOMA-77 .bvh for articulated finger re-composition")
    parser.add_argument("--source-npz", default="", help="Optional Kimodo SOMA-77 .npz (auto-detected if input is .npz)")
    parser.add_argument("--protomotions-root", default="", help="Path to NVlabs/ProtoMotions checkout")
    parser.add_argument("--checkpoint", default="", help="Path to ProtoMotions tracker checkpoint (.ckpt)")
    parser.add_argument("--wrist-smooth-hz", type=float, default=5.0, help="Zero-phase wrist low-pass cutoff Hz (0 disables; default: 5.0)")
    parser.add_argument("--fps", type=float, default=30.0, help="Fallback FPS for NPZ/GLB")
    args = parser.parse_args()

    in_path = Path(args.input).resolve()
    out_dir = Path(args.out_dir).resolve()
    out_dir.mkdir(parents=True, exist_ok=True)

    clip = load_any_motion(in_path, fps=args.fps)

    # Auto-pair sibling .npz / .bvh if user passed one of a Kimodo candidate pair
    src_npz = Path(args.source_npz).resolve() if args.source_npz else (in_path if in_path.suffix.lower() == ".npz" else None)
    if src_npz is None and in_path.with_suffix(".npz").is_file():
        src_npz = in_path.with_suffix(".npz")
    src_bvh = Path(args.source_bvh).resolve() if args.source_bvh else (in_path if in_path.suffix.lower() == ".bvh" else None)
    if src_bvh is None and in_path.with_suffix(".bvh").is_file():
        src_bvh = in_path.with_suffix(".bvh")

    tpose_offsets_77: np.ndarray | None = None
    if args.mode == "protomotions":
        proto_root = Path(args.protomotions_root).resolve() if args.protomotions_root else _default_protomotions_root()
        if proto_root is None or not proto_root.is_dir():
            raise RuntimeError(
                "ProtoMotions checkout not found. Run `bash workers/py/motion_physics/setup.sh` first or pass --mode mujoco-pd."
            )
        ckpt = (
            Path(args.checkpoint).resolve()
            if args.checkpoint
            else proto_root / "data/pretrained_models/motion_tracker/anatomic_soma_bones_fsq/inference_last.ckpt"
        )
        if not ckpt.is_file():
            raise RuntimeError(f"ProtoMotions checkpoint not found: {ckpt}")
        tracked, track_metrics, tpose_offsets_77 = run_protomotions_tracking(
            clip, proto_root, ckpt, source_npz=src_npz, source_bvh=src_bvh
        )
    else:
        tracked, track_metrics = run_mujoco_pd_fallback(clip)

    if args.wrist_smooth_hz > 0:
        _smooth_wrist_rotations(tracked, cutoff_hz=args.wrist_smooth_hz)

    soma_out = out_dir / f"{clip.name}_physics.soma.json"
    write_soma23_as_soma_json(tracked, soma_out, source_meta=f"motion-physics:{args.mode}")

    finger_report = None
    bvh_out: Path | None = None
    if src_bvh is not None and src_bvh.is_file():
        bvh_out = out_dir / f"{clip.name}_physics.bvh"
        finger_report = write_bvh_with_preserved_fingers(
            src_bvh, tracked, bvh_out, tpose_global_offsets_77=tpose_offsets_77
        )

    result = {
        "schema": "motion-physics/1",
        "ok": True,
        "input": str(in_path),
        "mode": args.mode,
        "trackedSomaJson": str(soma_out),
        "trackedBvh": str(bvh_out) if bvh_out else None,
        "fingerRecomposition": finger_report,
        "tracking": track_metrics,
    }
    res_path = out_dir / "physics_result.json"
    res_path.write_text(json.dumps(result, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(result, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
