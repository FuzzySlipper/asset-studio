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
    "kimodo-soma-rp": "Kimodo-SOMA-RP-v1",
    "kimodo-soma-rp-v1": "Kimodo-SOMA-RP-v1",
    "kimodo-soma-seed": "Kimodo-SOMA-SEED-v1",
    "kimodo-soma-seed-v1": "Kimodo-SOMA-SEED-v1",
    "kimodo-smplx-rp": "Kimodo-SMPLX-RP-v1",
}


def resolve_soma_joint(name: str) -> str:
    return JOINT_TO_SOMA77.get(name.strip().lower(), name.strip())


def configure_cache_env(cache_dir: str | None) -> str | None:
    if cache_dir:
        chosen = Path(cache_dir).expanduser().resolve()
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

    # Live NVIDIA Kimodo inference
    os.environ["TEXT_ENCODER_DEVICE"] = text_encoder_device
    try:
        import torch
        from kimodo.model.load_model import load_model
        from kimodo.constraints import Root2DConstraintSet, EndEffectorConstraintSet
        from kimodo.exports.bvh import save_motion_bvh
    except Exception as exc:
        raise RuntimeError(
            f"Kimodo Python package not available in current environment ({exc}). "
            "Run `bash workers/py/motion_kimodo/setup.sh` on gpu-lab or Colab first."
        ) from exc

    device = "cuda" if torch.cuda.is_available() else "cpu"
    model = load_model(modelname=resolved_model, device=device)
    skeleton = getattr(model, "skeleton", None)

    candidates: list[dict[str, Any]] = []
    errors: list[str] = []

    for item in items:
        item_id = str(item.get("id") or "clip")
        texts, frame_counts, duration = build_prompt_schedule(item, fps)
        constraints_info = collect_constraints_summary(item, stations, fps)
        total_frames = sum(frame_counts)

        # Build Kimodo constraint list when waypoints or end-effector pins are supplied
        constraint_lst: list[Any] = []
        if constraints_info["waypoints"] and skeleton is not None:
            wp_frames = torch.tensor([w["frame"] for w in constraints_info["waypoints"]], dtype=torch.long, device=device)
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
            for pin in constraints_info["endEffectorPins"]:
                try:
                    p_frame = torch.tensor([min(total_frames - 1, pin["frame"])], dtype=torch.long, device=device)
                    p_pos = torch.tensor([pin["position"]], dtype=torch.float32, device=device)
                    constraint_lst.append(EndEffectorConstraintSet(skeleton, pin["joint"], p_frame, p_pos))
                except Exception as c_exc:
                    errors.append(f"{item_id}: ee pin {pin['joint']} skipped ({c_exc})")

        for seed in seeds:
            t0 = time.perf_counter()
            try:
                torch.manual_seed(seed)
                if torch.cuda.is_available():
                    torch.cuda.manual_seed_all(seed)

                output = model(
                    prompts=texts,
                    num_frames=frame_counts if len(frame_counts) > 1 else total_frames,
                    constraint_lst=constraint_lst,
                    num_samples=1,
                    seed=seed,
                )

                dst_bvh = cand_dir / f"{item_id}_seed{seed}.bvh"
                dst_npz = cand_dir / f"{item_id}_seed{seed}.npz"

                # Export SOMA-77 BVH (primary handoff to `@asset-studio/motion` canonical bridge)
                save_motion_bvh(output, str(dst_bvh), fps=fps)

                # Save compact NPZ sidecar when tensor outputs are present
                try:
                    import numpy as np

                    npz_dict = {}
                    if isinstance(output, dict):
                        for k, v in output.items():
                            if hasattr(v, "detach"):
                                npz_dict[k] = v.detach().cpu().numpy()
                    if npz_dict:
                        np.savez_compressed(dst_npz, **npz_dict)
                except Exception:
                    dst_npz = None

                elapsed = round(time.perf_counter() - t0, 3)
                cand_entry: dict[str, Any] = {
                    "itemId": item_id,
                    "seed": seed,
                    "bvhPath": str(dst_bvh.relative_to(out_dir)),
                    "durationSec": round(total_frames / fps, 3),
                    "elapsedSec": elapsed,
                    "model": resolved_model,
                }
                if dst_npz is not None and dst_npz.exists():
                    cand_entry["npzPath"] = str(dst_npz.relative_to(out_dir))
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
                        "model": resolved_model,
                        "error": str(run_exc),
                    }
                )

    ok = any(not c.get("error") for c in candidates)
    return {
        "schema": "motion-job-result/1",
        "jobId": str(manifest.get("jobId") or "kimodo-job"),
        "backend": "kimodo",
        "model": resolved_model,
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
