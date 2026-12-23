#!/usr/bin/env python3
"""Sync finalized BBSplat NPC bundles to rusty-dagger runtime media + NAS finals store,
and offload giant authoring intermediates from local SSD to NAS workspace.

Destinations:
  - Runtime copy (4 runtime files only):
      /home/agent/dev/rusty-dagger/content/worldrpg/packs/daggerfall.art-replacements/media/splat-people/bbsplat/<npc-id>/
  - NAS finals backup (4 runtime files + FINAL.json + top-level MANIFEST.json + SHA256SUMS):
      /mnt/den-nas-backup/data/rusty-dagger/assets/splat-people-finals/<npc-id>/
  - NAS authoring workspace (intermediates moved off local SSD):
      /mnt/den-nas-dev/assets/dagger-splat-workspace/<dir>/
"""
from __future__ import annotations

import argparse
import datetime as dt
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
from pathlib import Path

BENCH_ROOT = Path("/home/agent/dev/asset-studio/workspace/splat-bench")
DAGGER_RUNTIME_ROOT = Path(
    "/home/agent/dev/rusty-dagger/content/worldrpg/packs/daggerfall.art-replacements/media/splat-people/bbsplat"
)
NAS_FINALS_ROOT = Path("/mnt/den-nas-backup/data/rusty-dagger/assets/splat-people-finals")
NAS_WORKSPACE_ROOT = Path("/mnt/den-nas-dev/assets/dagger-splat-workspace")


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def canonical_npc_id(folder: Path, meta: dict) -> str:
    raw = str(meta.get("character") or meta.get("npc") or folder.name)
    m = re.match(r"^(npc-\d+)", raw)
    if m:
        return m.group(1)
    m = re.match(r"^(npc-\d+)", folder.name)
    if m:
        return m.group(1)
    return raw


def runtime_files_from_final(final_dir: Path, npc_id: str | None = None) -> list[Path]:
    manifests = sorted(final_dir.glob("*.bbsplat.json"))
    if not manifests:
        raise FileNotFoundError(f"No *.bbsplat.json found in {final_dir}")
    manifest = manifests[0]
    data = json.loads(manifest.read_text())
    files: list[Path] = [manifest]
    for key in ("core", "core_mesh", "body", "billboards", "atlas"):
        val = data.get(key)
        if isinstance(val, str) and val:
            p = final_dir / val
            if not p.is_file():
                raise FileNotFoundError(f"Manifest {manifest} references missing {key}={val}")
            if p not in files:
                files.append(p)
    if npc_id:
        packed = final_dir / f"{npc_id}.glb"
        if packed.is_file() and packed not in files:
            files.append(packed)
    return files


def sync_one_final(folder: Path, dry_run: bool = False) -> dict:
    meta_path = folder / "FINAL.json"
    final_dir = folder / "final"
    if not meta_path.is_file() or not final_dir.is_dir():
        raise FileNotFoundError(f"Missing FINAL.json or final/ in {folder}")

    meta = json.loads(meta_path.read_text())
    npc_id = canonical_npc_id(folder, meta)
    packed_glb = final_dir / f"{npc_id}.glb"
    manifests = sorted(final_dir.glob("*.bbsplat.json"))
    if not dry_run and manifests and not packed_glb.is_file():
        env = dict(os.environ, PYTHONPATH="/home/agent/dev/asset-studio/workers/py/bbsplat")
        subprocess.run(
            [
                "/home/agent/dev/asset-studio/workers/py/nedo_drape/.venv/bin/python",
                "-m",
                "bbsplat_gsplat.pack_engine_glb",
                str(manifests[0]),
                str(packed_glb),
            ],
            check=True,
            env=env,
        )
    rt_files = runtime_files_from_final(final_dir, npc_id=npc_id)

    dagger_dst = DAGGER_RUNTIME_ROOT / npc_id
    nas_dst = NAS_FINALS_ROOT / npc_id

    if not dry_run:
        # Clean destination so renamed stems never leave stale runtime copies behind.
        if dagger_dst.exists():
            shutil.rmtree(dagger_dst)
        dagger_dst.mkdir(parents=True, exist_ok=True)
        for src in rt_files:
            shutil.copy2(src, dagger_dst / src.name)

        if nas_dst.exists():
            shutil.rmtree(nas_dst)
        nas_dst.mkdir(parents=True, exist_ok=True)
        for src in rt_files:
            shutil.copy2(src, nas_dst / src.name)
        shutil.copy2(meta_path, nas_dst / "FINAL.json")

    total_bytes = sum(p.stat().st_size for p in rt_files)
    return {
        "npc_id": npc_id,
        "source_dir": folder.name,
        "mode": meta.get("mode") or meta.get("pipeline") or "",
        "hub_batch": meta.get("hub_batch", ""),
        "approved_at": meta.get("approved_at", ""),
        "runtime_files": [p.name for p in rt_files],
        "runtime_bytes": total_bytes,
        "notes": meta.get("notes", ""),
    }


def rebuild_nas_manifest_and_sums(dry_run: bool = False) -> None:
    if dry_run or not NAS_FINALS_ROOT.is_dir():
        return
    entries = []
    sum_lines = []
    for npc_dir in sorted(p for p in NAS_FINALS_ROOT.iterdir() if p.is_dir()):
        meta_path = npc_dir / "FINAL.json"
        if not meta_path.is_file():
            continue
        meta = json.loads(meta_path.read_text())
        rt_files = runtime_files_from_final(npc_dir, npc_id=npc_dir.name)
        entries.append(
            {
                "npc_id": npc_dir.name,
                "mode": meta.get("mode") or meta.get("pipeline") or "",
                "hub_batch": meta.get("hub_batch", ""),
                "approved_at": meta.get("approved_at", ""),
                "runtime_files": [p.name for p in rt_files],
                "runtime_bytes": sum(p.stat().st_size for p in rt_files),
            }
        )
        for p in sorted(npc_dir.iterdir()):
            if p.is_file():
                rel = p.relative_to(NAS_FINALS_ROOT).as_posix()
                sum_lines.append(f"{sha256_file(p)}  {rel}")

    manifest = {
        "updated_at": dt.datetime.now(dt.timezone.utc).isoformat(),
        "count": len(entries),
        "total_runtime_bytes": sum(e["runtime_bytes"] for e in entries),
        "characters": entries,
    }
    (NAS_FINALS_ROOT / "MANIFEST.json").write_text(json.dumps(manifest, indent=2) + "\n")
    (NAS_FINALS_ROOT / "SHA256SUMS").write_text("\n".join(sum_lines) + ("\n" if sum_lines else ""))


def move_dir_to_nas_workspace(folder: Path, dry_run: bool = False) -> tuple[int, int]:
    """Rsync folder to NAS_WORKSPACE_ROOT/<folder.name>, verify with --checksum, then remove local dir."""
    dst = NAS_WORKSPACE_ROOT / folder.name
    if dry_run:
        return (0, 0)
    dst.mkdir(parents=True, exist_ok=True)
    # Pass 1: copy all files faithfully
    subprocess.run(
        ["rsync", "-rlt", "--info=stats1", f"{folder}/", f"{dst}/"],
        check=True,
    )
    # Pass 2: checksum-verify zero diffs before deleting local copy
    verify = subprocess.run(
        ["rsync", "-rltc", "--itemize-changes", "--dry-run", f"{folder}/", f"{dst}/"],
        check=True,
        capture_output=True,
        text=True,
    )
    # Ignore directory timestamp-only lines (e.g. ".d..t......")
    diffs = [
        ln for ln in verify.stdout.splitlines()
        if ln.strip() and not ln.startswith(".d") and not ln.startswith("cd")
    ]
    if diffs:
        raise RuntimeError(f"Checksum verify found differences for {folder.name}: {diffs[:10]}")
    # Count files & bytes being reclaimed
    nfiles = 0
    nbytes = 0
    for root, _, files in os.walk(folder):
        for fn in files:
            p = Path(root) / fn
            if not p.is_symlink():
                nbytes += p.stat().st_size
            nfiles += 1
    shutil.rmtree(folder)
    return (nfiles, nbytes)


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument(
        "dirs",
        nargs="*",
        help="Specific splat-bench subdirectory names to process (default: all finalized dirs for --sync-finals)",
    )
    ap.add_argument("--sync-finals", action="store_true", help="Copy runtime files to rusty-dagger + NAS finals store")
    ap.add_argument("--move-workspace", action="store_true", help="Rsync + verify + delete local splat-bench dir(s) to NAS workspace")
    ap.add_argument("--all-bench", action="store_true", help="With --move-workspace, move every directory under splat-bench/")
    ap.add_argument("--dry-run", action="store_true")
    args = ap.parse_args()

    if not args.sync_finals and not args.move_workspace:
        args.sync_finals = True

    if args.dirs:
        targets = [BENCH_ROOT / d for d in args.dirs]
    elif args.all_bench:
        targets = sorted(p for p in BENCH_ROOT.iterdir() if p.is_dir())
    else:
        targets = sorted(p.parent for p in BENCH_ROOT.glob("*/FINAL.json"))

    if args.sync_finals:
        synced = []
        for folder in targets:
            if not (folder / "FINAL.json").is_file():
                continue
            info = sync_one_final(folder, dry_run=args.dry_run)
            synced.append(info)
            print(
                f"[finals] {info['npc_id']:8s} ({info['runtime_bytes']/1e6:5.1f} MB) -> rusty-dagger + NAS finals"
            )
        rebuild_nas_manifest_and_sums(dry_run=args.dry_run)
        print(
            f"[finals] Done: {len(synced)} characters synced, "
            f"{sum(x['runtime_bytes'] for x in synced)/1e6:.1f} MB runtime total."
        )

    if args.move_workspace:
        total_files = 0
        total_bytes = 0
        for folder in targets:
            if not folder.is_dir():
                continue
            nf, nb = move_dir_to_nas_workspace(folder, dry_run=args.dry_run)
            total_files += nf
            total_bytes += nb
            print(f"[workspace] Moved {folder.name} ({nf} files, {nb/1e9:.2f} GB) -> {NAS_WORKSPACE_ROOT / folder.name}")
        print(f"[workspace] Total reclaimed from local SSD: {total_files} files, {total_bytes/1e9:.2f} GB.")

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
