#!/usr/bin/env python3
"""
Thin Google Colab batch runner for `motion-job/1` bundles created by:
  studio motion generate <choreo.json|dir> --colab-out <bundle-dir> --seeds 1,2,3,4,5,6,7,8

Upload <bundle-dir> (or tar.gz) to Colab / Google Drive, then run in one Colab cell:
  !python colab_runner.py --bundle /content/drive/MyDrive/kimodo_jobs/blacksmith_01 --model kimodo-soma-rp

Download the finished `output/` directory (contains `result.json` + `candidates/*.bvh`) and run:
  ./bin/studio motion generate <choreo.json> --ingest-result <output-dir> --reference-rig <body.glb> --out <winner.glb>
"""
from __future__ import annotations

import argparse
import os
import subprocess
import sys
from pathlib import Path


def main() -> int:
    parser = argparse.ArgumentParser(description="Colab runner for Asset Studio motion-job/1 manifests")
    parser.add_argument("--bundle", required=True, help="Directory containing job.json and run_job.py")
    parser.add_argument("--model", default="", help="Optional model override (kimodo-soma-rp | kimodo-soma-seed)")
    parser.add_argument("--text-encoder-device", default="cuda", choices=["cuda", "cpu"])
    parser.add_argument("--skip-install", action="store_true", help="Skip cloning/installing nv-tlabs/kimodo")
    args = parser.parse_args()

    bundle = Path(args.bundle).resolve()
    manifest = bundle / "job.json"
    if not manifest.is_file():
        print(f"ERROR: {manifest} not found", file=sys.stderr)
        return 2

    if not args.skip_install:
        repo = Path("/content/kimodo")
        if not repo.exists():
            subprocess.run(["git", "clone", "--depth", "1", "https://github.com/nv-tlabs/kimodo.git", str(repo)], check=True)
        subprocess.run([sys.executable, "-m", "pip", "install", "-q", "-e", str(repo)], check=True)

    run_job = bundle / "run_job.py"
    if not run_job.is_file():
        run_job = Path(__file__).resolve().parent / "run_job.py"

    out_dir = bundle / "output"
    cmd = [
        sys.executable,
        str(run_job),
        "--manifest",
        str(manifest),
        "--out-dir",
        str(out_dir),
        "--text-encoder-device",
        args.text_encoder_device,
    ]
    if args.model:
        cmd.extend(["--model", args.model])
    env = dict(os.environ)
    env["TEXT_ENCODER_DEVICE"] = args.text_encoder_device
    return subprocess.call(cmd, env=env)


if __name__ == "__main__":
    raise SystemExit(main())
