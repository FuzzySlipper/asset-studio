#!/usr/bin/env python3
"""
Stateless, typed-I/O Kimodo motion generation kernel (`motion-job/1` -> `motion-job-result/1`).

Runs identically on:
  - `gpu-lab` (RTX 5090 via SSH + rsync, caching HuggingFace weights on `/mnt/den-nas-dev`)
  - Local CUDA workstations
  - Google Colab (A100 / L4 / H100 bursts via `colab_runner.py`)

Inputs:
  --manifest <path/to/job.json>   (`motion-job/1` manifest with items, seeds, model, stations)
  --out-dir  <path/to/output>     (writes `candidates/*.bvh`, `candidates/*.npz`, `result.json`)

Strictly stateless compute kernel per AGENTS.md: no HTTP server, no CMS, no sibling-repo paths.
"""
from __future__ import annotations

import argparse
import json
import os
import shutil
import sys
import time
from pathlib import Path
from typing import Any


# Map Parahuman / generic joint names used in `motion-choreo/1` & `station-spec/1` to SOMA-77 names
JOINT_TO_SOMA77 = {
    "pelvis": "Hips",
    "hips": "Hips",
    "spine_01": "Spine1",
    "spine_02": "Spine2",
    "spine_03": "Chest",
    "spine_04": "Chest",
    "neck_01": "Neck1",
    "head": "Head",
    "hand_l": "LeftHand",
    "left_hand": "LeftHand",
    "lefthand": "LeftHand",
    "hand_r": "RightHand",
    "right_hand": "RightHand",
    "righthand": "RightHand",
    "foot_l": "LeftFoot",
    "left_foot": "LeftFoot",
    "leftfoot": "LeftFoot",
    "foot_r": "RightFoot",
    "right_foot": "RightFoot",
    "rightfoot": "RightFoot",
    "ball_l": "LeftToeBase",
    "ball_r": "RightToeBase",
}

MODEL_ALIASES = {
    "kimodo-soma-rp": "Kimodo-SOMA-RP-v1.2",
    "kimodo-soma-rp-v1.2": "Kimodo-SOMA-RP-v1.2",
    "kimodo-soma-rp-v1.1": "Kimodo-SOMA-RP-v1.1",
    "kimodo-soma-rp-v1": "Kimodo-SOMA-RP-v1.2",
    "kimodo-soma-seed": "Kimodo-SOMA-SEED-v1.1",
    "kimodo-soma-seed-v1.1": "Kimodo-SOMA-SEED-v1.1",
    "kimodo-soma-seed-v1": "Kimodo-SOMA-SEED-v1.1",
    "kimodo-smplx-rp": "Kimodo-SMPLX-RP-v1",
}


def resolve_soma_joint(name: str) -> str:
    return JOINT_TO_SOMA77.get(name.strip().lower(), name.strip())


def configure_cache_env(cache_dir: str | None) -> str | None:
    # Preserve HuggingFace token from ~/.cache/huggingface/token when redirecting HF_HOME
    if not os.environ.get("HF_TOKEN") and not os.environ.get("HF_TOKEN_PATH"):
        default_tok = Path.home() / ".cache" / "huggingface" / "token"
        if default_tok.is_file():
            os.environ["HF_TOKEN_PATH"] = str(default_tok)

    if cache_dir:
        chosen = Path(cache_dir).expanduser().resolve()
    elif Path("/mnt/e/Dev/gpu-lab/outputs/kimodo/cache").is_dir():
        chosen = Path("/mnt/e/Dev/gpu-lab/outputs/kimodo/cache")
    elif Path("/mnt/den-nas-dev/gpu-lab").is_dir():
        chosen = Path("/mnt/den-nas-dev/gpu-lab/kimodo-cache")
    else:
        return None
    chosen.mkdir(parents=True, exist_ok=True)
    os.environ.setdefault("HF_HOME", str(chosen / "hf"))
    os.environ.setdefault("TORCH_HOME", str(chosen / "torch"))
    os.environ.setdefault("XDG_CACHE_HOME", str(chosen / "xdg"))
    return str(chosen)


def build_prompt_schedule(item: dict[str, Any], fps: int) -> tuple[list[str], list[int], float]:
    prompts_raw = item.get("prompts") or []
    duration = float(item.get("duration") or 3.0)
    if not prompts_raw:
        return [str(item.get("name") or "standing idle")], [max(15, round(duration * fps))], duration

    texts: list[str] = []
    frame_counts: list[int] = []
    for seg in prompts_raw:
        text = str(seg.get("text") or "").strip()
        if not text:
            continue
        seg_dur = max(0.2, float(seg.get("end", duration)) - float(seg.get("start", 0.0)))
        texts.append(text)
        frame_counts.append(max(6, round(seg_dur * fps)))
    if not texts:
        texts = [str(item.get("name") or "standing idle")]
        frame_counts = [max(15, round(duration * fps))]
    return texts, frame_counts, duration


def collect_constraints_summary(
    item: dict[str, Any],
    stations: dict[str, Any],
    fps: int,
) -> dict[str, Any]:
    """Extracts root waypoints and sparse end-effector pins (including station contacts)."""
    waypoints = []
    for wp in item.get("rootPath") or []:
        waypoints.append(
            {
                "frame": max(0, round(float(wp.get("t", 0.0)) * fps)),
                "x": float(wp.get("x", 0.0)),
                "z": float(wp.get("z", 0.0)),
                "yawDeg": wp.get("yawDeg"),
            }
        )

    ee_pins = []
    for pin in item.get("endEffectorPins") or []:
        pos = pin.get("position") or [0.0, 0.0, 0.0]
        ee_pins.append(
            {
                "frame": max(0, round(float(pin.get("t", 0.0)) * fps)),
                "joint": resolve_soma_joint(str(pin.get("joint", "RightHand"))),
                "position": [float(pos[0]), float(pos[1]), float(pos[2])],
                "weight": float(pin.get("weight", 1.0)),
            }
        )

    # Pull station contact pins if choreo references a station and has explicit impact/grab marks
    st_id = item.get("stationId")
    station = stations.get(st_id) if isinstance(st_id, str) else None
    marks = item.get("marks") or {}
    if isinstance(station, dict) and station.get("objectLocalContacts") and not ee_pins:
        for contact in station["objectLocalContacts"]:
            phase = str(contact.get("phase") or "")
            t_mark = marks.get(phase) or (marks.get("strike") if phase == "impact" else None)
            if isinstance(t_mark, (int, float)):
                pos = contact.get("position") or [0.0, 0.0, 0.0]
                ee_pins.append(
                    {
                        "frame": max(0, round(float(t_mark) * fps)),
                        "joint": resolve_soma_joint(str(contact.get("bodyPart", "hand_r"))),
                        "position": [float(pos[0]), float(pos[1]), float(pos[2])],
                        "weight": 1.0,
                        "fromStation": st_id,
                    }
                )

    return {
        "loop": bool(item.get("loop", False)),
        "pinStartPose": bool(item.get("pinStartPose", False)),
        "pinEndPose": bool(item.get("pinEndPose", False)),
        "hubIn": item.get("hubIn"),
        "hubOut": item.get("hubOut"),
        "waypoints": waypoints,
        "endEffectorPins": ee_pins,
    }


def run_kimodo_inference(
    manifest: dict[str, Any],
    out_dir: Path,
    model_name: str,
    text_encoder_device: str,
    demo_bvh_dir: Path | None = None,
) -> dict[str, Any]:
    cand_dir = out_dir / "candidates"
    cand_dir.mkdir(parents=True, exist_ok=True)

    fps = int(manifest.get("fps") or 30)
    seeds = [int(s) for s in (manifest.get("seeds") or [1, 2, 3, 4])]
    items = manifest.get("items") or []
    stations = manifest.get("stations") or {}
    resolved_model = MODEL_ALIASES.get(model_name.strip().lower(), model_name.strip())

    # Offline deterministic smoke/fixture mode (`--demo-bvh-dir`) for CI and pipeline wiring verification
    if demo_bvh_dir is not None:
        bvh_files = sorted(demo_bvh_dir.glob("*.bvh"))
        if not bvh_files:
            raise RuntimeError(f"--demo-bvh-dir {demo_bvh_dir} contains no .bvh files")
        candidates = []
        for item in items:
            item_id = str(item.get("id") or "clip")
            _, _, dur = build_prompt_schedule(item, fps)
            for idx, seed in enumerate(seeds):
                src_bvh = bvh_files[idx % len(bvh_files)]
                dst_bvh = cand_dir / f"{item_id}_seed{seed}.bvh"
                shutil.copy2(src_bvh, dst_bvh)
                candidates.append(
                    {
                        "itemId": item_id,
                        "seed": seed,
                        "bvhPath": str(dst_bvh.relative_to(out_dir)),
                        "durationSec": dur,
                        "elapsedSec": 0.01,
                        "model": f"{resolved_model} (demo-bvh)",
                    }
                )
        return {
            "schema": "motion-job-result/1",
            "jobId": str(manifest.get("jobId") or "demo"),
            "backend": "kimodo",
            "model": resolved_model,
            "host": os.uname().nodename,
            "ok": True,
            "candidates": candidates,
        }

    # Live NVIDIA Kimodo inference (matches upstream nv-tlabs/kimodo v1.2 API)
    os.environ["TEXT_ENCODER_DEVICE"] = text_encoder_device
    for cand_repo in (
        Path("/mnt/e/Dev/gpu-lab/outputs/kimodo/repo"),
        Path("/mnt/den-nas-dev/gpu-lab/kimodo/repo"),
        Path.home() / ".cache" / "asset-studio" / "kimodo" / "repo",
    ):
        if (cand_repo / "kimodo").is_dir() and str(cand_repo) not in sys.path:
            sys.path.insert(0, str(cand_repo))
        mc_py = cand_repo / "MotionCorrection" / "python"
        if (mc_py / "motion_correction").is_dir() and str(mc_py) not in sys.path:
            sys.path.insert(0, str(mc_py))
    try:
        import numpy as np
        import torch

        # PyTorch >= 2.16 removed `torch.jit.script`; shim as eager decorator so Kimodo's
        # `@torch.jit.script` kinematics helpers run cleanly on Blackwell cu132 / Torch 2.16+.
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

        from kimodo import load_model
        from kimodo.constraints import EndEffectorConstraintSet, Root2DConstraintSet
        from kimodo.exports.bvh import save_motion_bvh
        from kimodo.exports.motion_io import save_kimodo_npz
        from kimodo.skeleton import SOMASkeleton30, global_rots_to_local_rots
        from kimodo.tools import seed_everything
    except Exception as exc:
        raise RuntimeError(
            f"Kimodo Python package not available in current environment ({exc}). "
            "Run `bash workers/py/motion_kimodo/setup.sh` on gpu-lab or Colab first."
        ) from exc

    device = "cuda:0" if torch.cuda.is_available() else "cpu"
    model, loaded_model_name = load_model(
        resolved_model,
        device=device,
        default_family="Kimodo",
        return_resolved_name=True,
    )
    skeleton = getattr(model, "skeleton", None)
    model_fps = int(round(float(getattr(model, "fps", fps))))
    diffusion_steps = int(manifest.get("diffusionSteps") or 50)

    candidates: list[dict[str, Any]] = []
    errors: list[str] = []

    for item in items:
        item_id = str(item.get("id") or "clip")
        texts, frame_counts, duration = build_prompt_schedule(item, model_fps)
        constraints_info = collect_constraints_summary(item, stations, model_fps)
        total_frames = sum(frame_counts)

        # Build Kimodo constraint list when waypoints or end-effector pins are supplied
        constraint_lst: list[Any] = []
        if constraints_info["waypoints"] and skeleton is not None:
            wp_frames = torch.tensor(
                [min(total_frames - 1, w["frame"]) for w in constraints_info["waypoints"]],
                dtype=torch.long,
                device=device,
            )
            wp_xz = torch.tensor(
                [[w["x"], w["z"]] for w in constraints_info["waypoints"]],
                dtype=torch.float32,
                device=device,
            )
            try:
                constraint_lst.append(Root2DConstraintSet(skeleton, wp_frames, wp_xz))
            except Exception as c_exc:
                errors.append(f"{item_id}: root waypoint constraint skipped ({c_exc})")

        if constraints_info["endEffectorPins"] and skeleton is not None:
            # Note: Kimodo's EndEffectorConstraintSet always enforces BOTH global position and global
            # rotation. Only attach it when an explicit target rotation is supplied; position-only
            # station/prop pins are solved downstream by `studio motion finish` (position-only 2-bone
            # arm IK) so natural wrist orientations are never forced into T-pose eye(3).
            neutral_j = getattr(skeleton, "neutral_joints", None)
            bone_index = getattr(skeleton, "bone_index", None)
            if neutral_j is not None and isinstance(bone_index, dict):
                neutral_t = (
                    neutral_j.to(device=device, dtype=torch.float32)
                    if torch.is_tensor(neutral_j)
                    else torch.tensor(neutral_j, device=device, dtype=torch.float32)
                )
                if neutral_t.ndim == 3:
                    neutral_t = neutral_t[0]
                num_j = int(neutral_t.shape[0])
                for pin in constraints_info["endEffectorPins"]:
                    if not pin.get("rotation"):
                        continue
                    jname = pin["joint"]
                    if jname not in bone_index:
                        continue
                    try:
                        p_frame = torch.tensor(
                            [min(total_frames - 1, pin["frame"])], dtype=torch.long, device=device
                        )
                        g_pos = neutral_t.unsqueeze(0).clone()
                        g_pos[0, bone_index[jname], :] = torch.tensor(
                            pin["position"], dtype=torch.float32, device=device
                        )
                        g_rot = (
                            torch.eye(3, dtype=torch.float32, device=device)
                            .view(1, 1, 3, 3)
                            .repeat(1, num_j, 1, 1)
                        )
                        constraint_lst.append(
                            EndEffectorConstraintSet(
                                skeleton,
                                p_frame,
                                g_pos,
                                g_rot,
                                smooth_root_2d=None,
                                joint_names=[jname],
                            )
                        )
                    except Exception as c_exc:
                        errors.append(f"{item_id}: ee pin {jname} skipped ({c_exc})")

        has_motion_correction = False
        try:
            import motion_correction  # noqa: F401
            has_motion_correction = True
        except Exception:
            has_motion_correction = False

        for seed in seeds:
            t0 = time.perf_counter()
            try:
                seed_everything(seed)
                output = model(
                    texts,
                    frame_counts,
                    constraint_lst=constraint_lst,
                    num_denoising_steps=diffusion_steps,
                    num_samples=1,
                    multi_prompt=True,
                    num_transition_frames=5,
                    post_processing=has_motion_correction,
                    return_numpy=True,
                )

                dst_bvh = cand_dir / f"{item_id}_seed{seed}.bvh"
                dst_npz = cand_dir / f"{item_id}_seed{seed}.npz"

                # Save Kimodo NPZ (exact format expected by ProtoMotions convert_soma23_npz_to_proto.py!)
                n_samples = int(output["posed_joints"].shape[0])
                single = {
                    k: (v[0] if hasattr(v, "shape") and len(v.shape) > 0 and v.shape[0] == n_samples else v)
                    for k, v in output.items()
                }
                save_kimodo_npz(str(dst_npz), single)

                # Export SOMA-77 BVH (primary handoff to `@asset-studio/motion` canonical bridge)
                skel_out = skeleton
                if isinstance(skel_out, SOMASkeleton30):
                    skel_out = skel_out.somaskel77.to(device)
                joints_pos = torch.from_numpy(np.asarray(output["posed_joints"][0])).to(device)
                joints_rot = torch.from_numpy(np.asarray(output["global_rot_mats"][0])).to(device)
                local_rot_mats = global_rots_to_local_rots(joints_rot, skel_out)
                root_positions = joints_pos[:, skel_out.root_idx, :]
                save_motion_bvh(
                    str(dst_bvh),
                    local_rot_mats,
                    root_positions,
                    skeleton=skel_out,
                    fps=model_fps,
                    standard_tpose=True,
                )

                elapsed = round(time.perf_counter() - t0, 3)
                cand_entry: dict[str, Any] = {
                    "itemId": item_id,
                    "seed": seed,
                    "bvhPath": str(dst_bvh.relative_to(out_dir)),
                    "npzPath": str(dst_npz.relative_to(out_dir)),
                    "durationSec": round(total_frames / model_fps, 3),
                    "elapsedSec": elapsed,
                    "model": loaded_model_name,
                }
                candidates.append(cand_entry)
            except Exception as run_exc:
                msg = f"{item_id} seed={seed}: {run_exc}"
                errors.append(msg)
                candidates.append(
                    {
                        "itemId": item_id,
                        "seed": seed,
                        "durationSec": duration,
                        "elapsedSec": round(time.perf_counter() - t0, 3),
                        "model": loaded_model_name,
                        "error": str(run_exc),
                    }
                )

    ok = any(not c.get("error") for c in candidates)
    return {
        "schema": "motion-job-result/1",
        "jobId": str(manifest.get("jobId") or "kimodo-job"),
        "backend": "kimodo",
        "model": loaded_model_name,
        "host": os.uname().nodename,
        "ok": ok,
        "candidates": candidates,
        **({"errors": errors} if errors else {}),
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Stateless Kimodo motion-job/1 worker")
    parser.add_argument("--manifest", required=True, help="Path to motion-job/1 JSON manifest")
    parser.add_argument("--out-dir", required=True, help="Output directory for candidates and result.json")
    parser.add_argument("--model", default="", help="Override model checkpoint (kimodo-soma-rp | kimodo-soma-seed)")
    parser.add_argument(
        "--text-encoder-device",
        default=os.environ.get("TEXT_ENCODER_DEVICE", "cpu"),
        choices=["cpu", "cuda"],
        help="Device for Llama-3 text encoder (default: cpu to conserve VRAM)",
    )
    parser.add_argument("--cache-dir", default="", help="HF/Torch cache root (defaults to /mnt/den-nas-dev/gpu-lab/kimodo-cache if present)")
    parser.add_argument("--demo-bvh-dir", default="", help="Optional directory of SOMA-77 .bvh files for offline pipeline verification")
    parser.add_argument("--dry-run", action="store_true", help="Validate manifest and print constraint summary without GPU inference")
    args = parser.parse_args()

    manifest_path = Path(args.manifest).resolve()
    out_dir = Path(args.out_dir).resolve()
    out_dir.mkdir(parents=True, exist_ok=True)

    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    if manifest.get("schema") != "motion-job/1":
        print(f"ERROR: expected schema motion-job/1, got {manifest.get('schema')!r}", file=sys.stderr)
        return 2

    cache_used = configure_cache_env(args.cache_dir or None)
    model_name = args.model or str(manifest.get("model") or "kimodo-soma-rp")
    fps = int(manifest.get("fps") or 30)
    stations = manifest.get("stations") or {}

    if args.dry_run:
        plan = []
        for item in manifest.get("items") or []:
            texts, frames, dur = build_prompt_schedule(item, fps)
            plan.append(
                {
                    "id": item.get("id"),
                    "prompts": texts,
                    "frameCounts": frames,
                    "durationSec": dur,
                    "constraints": collect_constraints_summary(item, stations, fps),
                }
            )
        summary = {
            "schema": "motion-job-dryrun/1",
            "ok": True,
            "model": MODEL_ALIASES.get(model_name.lower(), model_name),
            "textEncoderDevice": args.text_encoder_device,
            "cacheDir": cache_used,
            "seeds": manifest.get("seeds") or [1, 2, 3, 4],
            "items": plan,
        }
        print(json.dumps(summary, indent=2))
        return 0

    demo_dir = Path(args.demo_bvh_dir).resolve() if args.demo_bvh_dir else None
    result = run_kimodo_inference(
        manifest=manifest,
        out_dir=out_dir,
        model_name=model_name,
        text_encoder_device=args.text_encoder_device,
        demo_bvh_dir=demo_dir,
    )
    res_path = out_dir / "result.json"
    res_path.write_text(json.dumps(result, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(result, indent=2))
    return 0 if result.get("ok") else 1


if __name__ == "__main__":
    raise SystemExit(main())
