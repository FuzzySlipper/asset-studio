#!/usr/bin/env bash
# run_phase2_11893.sh: Colab T4/L4 runner for Phase 2 (#11893):
#   - Arm `stability`: Direct BBSplat (6144 x 16x16) comparing L1 (VDTM post-stabilized legacy)
#                      and L2 (NB3 3D-projected re-conditioning + VDTM stabilized) against L0 Track B.
#   - Arm `hybrid`   : Selective Hybrid (2K mipmapped PBR body mesh + targeted 2048-3072 BBSplat accents)
#                      evaluated head-to-head against Full-Body 6k BBSplat (heldout, geometry, critic
#                      sheet, deferred dungeon-torch relighting + MP4, and 80-frame motion shimmer + MP4).
#
# Pulls results incrementally after every subject/arm and always auto-stops Colab on exit.
#
# Usage:
#   run_phase2_11893.sh --out OUT_DIR --source-root DIR --hybrid-bodies DIR
#       [--chars-root DIR] [--synthetic-root DIR] [--arms stability,hybrid]
#       [--gpu T4|L4] [--session phase2-11893-t4] [--steps 7000] [--hybrid-steps 5000]
set -euo pipefail

HERE=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
REPO="${ASSET_STUDIO_ROOT:-$(cd "$HERE/../../../../.." && pwd)}"
BENCH="$REPO/workers/py/gsplat_suite/bench"
BBSPLAT_DIR="$REPO/workers/py/bbsplat"
COLAB_BIN="${COLAB_BIN:-$HOME/.local/bin/colab}"
SSH_KEY="${COLAB_SSH_KEY:-$HOME/.ssh/colab_ed25519}"

ARMS="stability,hybrid"
GPU="T4"
SESSION="phase2-11893-t4"
OUT_DIR=""
SOURCE_ROOT=""
HYBRID_BODIES=""
CHARS_ROOT="${ASSET_STUDIO_CHARS_ROOT:-${DAGGER_CHAR_ROOT:-}}"
SYNTH_ROOT="$REPO/workspace/splat-bench/synthetic-gt"
STEPS=7000
HYBRID_STEPS=5000
RENDER_SIZE=768
KEEP_ALIVE=0

while [ $# -gt 0 ]; do
    case "$1" in
        --arms) ARMS="$2"; shift 2 ;;
        --gpu) GPU="$2"; shift 2 ;;
        --session) SESSION="$2"; shift 2 ;;
        --out) OUT_DIR=$(realpath -m "$2"); shift 2 ;;
        --source-root) SOURCE_ROOT=$(realpath -m "$2"); shift 2 ;;
        --hybrid-bodies) HYBRID_BODIES=$(realpath -m "$2"); shift 2 ;;
        --chars-root) CHARS_ROOT=$(realpath -m "$2"); shift 2 ;;
        --synthetic-root) SYNTH_ROOT=$(realpath -m "$2"); shift 2 ;;
        --steps) STEPS="$2"; shift 2 ;;
        --hybrid-steps) HYBRID_STEPS="$2"; shift 2 ;;
        --size) RENDER_SIZE="$2"; shift 2 ;;
        --keep-alive) KEEP_ALIVE=1; shift ;;
        -h|--help) sed -n '2,18p' "$0"; exit 0 ;;
        *) echo "run_phase2_11893.sh: unknown option $1" >&2; exit 2 ;;
    esac
done

[ -n "$OUT_DIR" ] || { echo "run_phase2_11893.sh: --out is required" >&2; exit 2; }
[ -n "$SOURCE_ROOT" ] || { echo "run_phase2_11893.sh: --source-root is required" >&2; exit 2; }
[ -n "$HYBRID_BODIES" ] || { echo "run_phase2_11893.sh: --hybrid-bodies is required" >&2; exit 2; }

mkdir -p "$OUT_DIR/logs" "$OUT_DIR/stage" "$OUT_DIR/results"

# 1) Stage compact datasets, heldouts, portraits, transforms, and pre-baked 2K hybrid body bundles
echo "== staging Phase 2 (#11893) datasets and hybrid body bundles into $OUT_DIR/stage"
python3 - "$BENCH" "$CHARS_ROOT" "$SYNTH_ROOT" "$SOURCE_ROOT" "$HYBRID_BODIES" "$OUT_DIR/stage" "$RENDER_SIZE" <<'PY'
import json, shutil, sys
from pathlib import Path
from PIL import Image
import numpy as np

bench_dir, chars_root, synth_root, src_root, hyb_root, stage_root, rsz = sys.argv[1:8]
rsz = int(rsz)
sys.path.insert(0, bench_dir)
import eval_splat as ES
import panel as P

src_root = Path(src_root)
hyb_root = Path(hyb_root)
stage = Path(stage_root)
_, subjects = P.load_panel("core")
subj_by_id = {e["id"]: e for e in subjects}

def copy_f(src, dst):
    dst.parent.mkdir(parents=True, exist_ok=True)
    if dst.exists() or dst.is_symlink():
        dst.unlink()
    shutil.copy2(src, dst)

def stage_dataset(src_dir: Path, dst_dir: Path, max_size: int = 768, init_fallback: Path | None = None):
    if dst_dir.exists():
        shutil.rmtree(dst_dir)
    (dst_dir / "images").mkdir(parents=True, exist_ok=True)
    meta = json.loads((src_dir / "views.json").read_text())
    cams = np.load(src_dir / "cameras.npz")
    files = sorted((src_dir / "images").iterdir(), key=lambda f: (len(f.name), f.name))

    keep = [i for i, v in enumerate(meta["views"]) if v.get("role", "anchor") != "heldout"]
    if not keep:
        keep = list(range(len(meta["views"])))

    new_vms, new_ks, new_views = [], [], []
    tsz = max_size
    for ni, oi in enumerate(keep):
        im = Image.open(files[oi]).convert("RGBA")
        ow, oh = im.size
        tsz = min(max_size, ow)
        if ow != tsz or oh != tsz:
            im = im.resize((tsz, tsz), Image.Resampling.LANCZOS)
        im.save(dst_dir / "images" / f"{ni:03d}.png")
        K = cams["Ks"][oi].astype(np.float32).copy()
        K[0, :] *= tsz / ow
        K[1, :] *= tsz / oh
        new_vms.append(cams["viewmats"][oi])
        new_ks.append(K)
        vc = dict(meta["views"][oi])
        vc["index"] = ni
        new_views.append(vc)

    np.savez_compressed(dst_dir / "cameras.npz", viewmats=np.array(new_vms, np.float32), Ks=np.array(new_ks, np.float32))
    (dst_dir / "views.json").write_text(json.dumps({"size": tsz, "views": new_views}, indent=1) + "\n")

    init_src = src_dir / "init_points.npz"
    if not init_src.exists() and init_fallback is not None and init_fallback.exists():
        init_src = init_fallback
    if init_src.exists():
        ip = np.load(init_src)
        pts, cols, sp = ip["points"], ip["colors"], float(ip["spacing"])
        if len(pts) > 32000:
            rng = np.random.default_rng(0)
            sel = rng.choice(len(pts), 32000, replace=False)
            sp = sp * float(np.sqrt(len(pts) / len(sel)))
            pts, cols = pts[sel], cols[sel]
        np.savez_compressed(dst_dir / "init_points.npz", points=pts.astype(np.float32), colors=cols.astype(np.float32), spacing=np.float64(sp))

def stage_heldout_from_dir(src_dir: Path, dst_dir: Path):
    if dst_dir.exists():
        shutil.rmtree(dst_dir)
    (dst_dir / "images").mkdir(parents=True, exist_ok=True)
    meta = json.loads((src_dir / "views.json").read_text())
    cams = np.load(src_dir / "cameras.npz")
    for idx, v in enumerate(meta["views"]):
        copy_f(src_dir / "images" / f"{idx:03d}.png", dst_dir / "images" / f"{idx:03d}.png")
    np.savez_compressed(dst_dir / "cameras.npz", viewmats=cams["viewmats"], Ks=cams["Ks"])
    (dst_dir / "views.json").write_text(json.dumps(meta, indent=1) + "\n")

for cid in ("synthetic-gt", "454", "npc-022"):
    subj = P.resolve_subject(subj_by_id[cid], chars_root or None, synth_root or None)
    sdir = stage / cid
    sdir.mkdir(parents=True, exist_ok=True)
    for vk in ("front", "back"):
        if vk in subj["portraits"]:
            copy_f(subj["portraits"][vk], sdir / "portraits" / f"{vk}.png")
    if subj["transform"]:
        copy_f(subj["transform"], sdir / "transform.json")

    # Standard heldout (exact clean-check on synthetic-gt; legacy check-data on 454 & npc-022)
    held = ES.collect_heldout_views(subj, max_views=12)
    if held:
        hdir = sdir / "heldout-legacy"
        (hdir / "images").mkdir(parents=True, exist_ok=True)
        vms, ks, views = [], [], []
        for idx, v in enumerate(held):
            copy_f(v["image_path"], hdir / "images" / f"{idx:03d}.png")
            if v.get("depth_path"):
                copy_f(v["depth_path"], hdir / "depth" / f"{idx:03d}.npy")
            if v.get("normal_path"):
                copy_f(v["normal_path"], hdir / "normals" / f"{idx:03d}.npy")
            vms.append(v["viewmat"])
            ks.append(v["K"])
            views.append({"index": idx, "name": v["name"], "role": v["role"], "background": v.get("background", [122, 122, 122])})
        np.savez_compressed(hdir / "cameras.npz", viewmats=np.array(vms, np.float32), Ks=np.array(ks, np.float32))
        (hdir / "views.json").write_text(json.dumps({"views": views}, indent=1) + "\n")

    # Locate canonical init_points.npz fallback
    init_fb = None
    if subj["kind"] == "synthetic":
        cand = Path(synth_root) / "gt/jittered/init_points.npz"
        if cand.exists():
            init_fb = cand
    else:
        for rel in ("bound/bound-data/init_points.npz", "bake/pv-data/init_points.npz", "bake/r1-data/init_points.npz"):
            if subj.get("train_data"):
                c = subj["train_data"].parent.parent / rel
                if c.exists():
                    init_fb = c
                    break

    # Stage L1 VDTM-stabilized dataset
    l1_name = "synthetic-gt-jittered" if cid == "synthetic-gt" else f"{cid}-pv-data"
    l1_src = src_root / "l1-stabilized" / l1_name
    if (l1_src / "views.json").exists():
        stage_dataset(l1_src, sdir / "train-l1", max_size=rsz, init_fallback=init_fb)

    # Stage L2 NB3 re-conditioned + VDTM-stabilized dataset & its heldout check grid
    l2_src = src_root / "l2-stabilized" / f"{cid}-pv-data"
    if (l2_src / "views.json").exists():
        stage_dataset(l2_src, sdir / "train-l2", max_size=rsz, init_fallback=init_fb)
    rid = "454" if cid == "454" else ("022" if cid == "npc-022" else "")
    if rid:
        chk_l2 = src_root / cid / f"work/{rid}/A/painted/check-data"
        if (chk_l2 / "views.json").exists():
            stage_heldout_from_dir(chk_l2, sdir / "heldout-l2")

    # Stage pre-baked 2K Selective Hybrid body bundle
    h_name = "synthetic-gt-jittered" if cid == "synthetic-gt" else cid
    h_src = hyb_root / h_name
    if (h_src / "body_mesh.npz").exists() and (h_src / "body_albedo.png").exists():
        copy_f(h_src / "body_mesh.npz", sdir / "hybrid-body/body_mesh.npz")
        copy_f(h_src / "body_albedo.png", sdir / "hybrid-body/body_albedo.png")
        if (h_src / "bundle_meta.json").exists():
            copy_f(h_src / "bundle_meta.json", sdir / "hybrid-body/bundle_meta.json")

print("STAGING_OK")
PY

# 2) Provision Colab GPU with ControlMaster + guaranteed auto-stop trap
CTRL_SOCK="$HOME/.ssh/cm-colab-p2-${SESSION}"
PROXY_CMD="$COLAB_BIN ssh --proxy-mode -s $SESSION --gpu $GPU -i ${SSH_KEY}.pub"
SSH_OPTS=(
    -o "ProxyCommand=$PROXY_CMD"
    -o "IdentityFile=$SSH_KEY"
    -o "IdentitiesOnly=yes"
    -o "StrictHostKeyChecking=no"
    -o "UserKnownHostsFile=/dev/null"
    -o "ControlMaster=auto"
    -o "ControlPath=$CTRL_SOCK"
    -o "ControlPersist=30m"
    -o "ServerAliveInterval=30"
    -o "LogLevel=ERROR"
)
TARGET="root@colab-${SESSION}"

KA_PID=""
cleanup() {
    local rc=$?
    set +e
    [ -n "$KA_PID" ] && kill "$KA_PID" >/dev/null 2>&1 || true
    ssh -O exit -o "ControlPath=$CTRL_SOCK" "$TARGET" >/dev/null 2>&1 || true
    rm -f "$CTRL_SOCK"
    if [ "$KEEP_ALIVE" -eq 0 ] || [ "$rc" -ne 0 ]; then
        echo "== stopping Colab session $SESSION (credits guard, rc=$rc)"
        "$COLAB_BIN" stop -s "$SESSION" >/dev/null 2>&1 || true
    fi
}
trap cleanup EXIT

echo "== connecting to Colab $GPU session '$SESSION'..."
ssh "${SSH_OPTS[@]}" "$TARGET" "nvidia-smi --query-gpu=name,memory.total,compute_cap --format=csv,noheader"
(while sleep 45; do ssh -S "$CTRL_SOCK" -o BatchMode=yes "$TARGET" true >/dev/null 2>&1 || break; done) &
KA_PID=$!

RDIR="/workspace/splat-phase2"
ssh "${SSH_OPTS[@]}" "$TARGET" "mkdir -p $RDIR/code/gsplat_suite $RDIR/code/bbsplat $RDIR/stage $RDIR/results"

echo "== syncing benchmark code, BBSplat + Selective Hybrid source, and staged inputs..."
RSYNC_SSH="ssh -S $CTRL_SOCK -o BatchMode=yes -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null"
rsync -az -e "$RSYNC_SSH" "$REPO/workers/py/gsplat_suite/bench/" "$TARGET:$RDIR/code/gsplat_suite/bench/"
rsync -az -e "$RSYNC_SSH" "$REPO/workers/py/gsplat_suite/painted/painted_views.py" "$TARGET:$RDIR/code/gsplat_suite/painted/"
rsync -az -e "$RSYNC_SSH" \
    "$REPO/workers/py/gsplat_suite/gsplat/vsplat_to_glb.py" \
    "$REPO/workers/py/gsplat_suite/gsplat/humanoid_splat_rig.py" \
    "$REPO/workers/py/gsplat_suite/gsplat/make_skinned_vsplat.py" \
    "$TARGET:$RDIR/code/gsplat_suite/gsplat/"
rsync -az -e "$RSYNC_SSH" "$HERE/setup_bench.sh" "$TARGET:$RDIR/code/setup_bench.sh"
rsync -az --exclude 'build' --exclude '*.egg-info' --exclude '__pycache__' --exclude '*.so' \
    -e "$RSYNC_SSH" "$BBSPLAT_DIR/" "$TARGET:$RDIR/code/bbsplat/"
rsync -az -e "$RSYNC_SSH" "$OUT_DIR/stage/" "$TARGET:$RDIR/stage/"

echo "== installing Colab GPU env + Open3D + compiling _bbsplat_gsplat_C..."
bash "$HERE/setup_bench.sh" "$TARGET" "${SSH_OPTS[@]}"
ssh "${SSH_OPTS[@]}" "$TARGET" bash -s -- "$RDIR" <<'BUILD_EOF'
set -euo pipefail
RDIR="$1"
PY="/workspace/asset-gpu/venv/bin/python"
export PATH="$HOME/.local/bin:/usr/local/bin:/usr/local/cuda/bin:$PATH"
if ! "$PY" -c "import open3d" >/dev/null 2>&1; then
    echo "== installing open3d CPU wheel for MipmappedBodyRenderer..."
    uv pip install --python "$PY" --quiet open3d
fi
CAP=$(nvidia-smi --query-gpu=compute_cap --format=csv,noheader | head -n1 | tr -d '[:space:]')
if ! "$PY" -c "import torch, bbsplat_gsplat._C" >/dev/null 2>&1; then
    echo "== building bbsplat_gsplat._C for CUDA arch ${CAP}..."
    uv pip install --python "$PY" --quiet setuptools wheel ninja
    TORCH_CUDA_ARCH_LIST="$CAP" MAX_JOBS=4 uv pip install --python "$PY" --no-build-isolation --no-deps -e "$RDIR/code/bbsplat"
fi
"$PY" -c "import torch, open3d, bbsplat_gsplat._C; print('PHASE2_ENV_OK', torch.cuda.get_device_name(0), 'o3d', open3d.__version__)"
"$PY" -m unittest discover -s "$RDIR/code/bbsplat/tests" -p "test_selective_hybrid.py" -v
BUILD_EOF

pull_results() {
    echo "== pulling incremental Phase 2 results -> $OUT_DIR/results"
    rsync -az -e "$RSYNC_SSH" "$TARGET:$RDIR/results/" "$OUT_DIR/results/"
}

has_arm() { [[ ",$ARMS," == *",$1,"* ]]; }

run_remote_bbsplat() {
    local sub_id="$1"
    local tag="$2"
    local train_rel="$3"
    local held_rel="$4"
    local extra_held_rel="$5"

    ssh "${SSH_OPTS[@]}" "$TARGET" bash -s -- \
        "$RDIR" "$sub_id" "$tag" "$train_rel" "$held_rel" "$extra_held_rel" "$STEPS" "$RENDER_SIZE" <<'RUN_BB'
set -euo pipefail
RDIR="$1"; SUB="$2"; TAG="$3"; TREL="$4"; HREL="$5"; EHREL="$6"; STEPS="$7"; RSZ="$8"
PY="/workspace/asset-gpu/venv/bin/python"
export PYTHONPATH="$RDIR/code/bbsplat:$RDIR/code/gsplat_suite/bench:$RDIR/code/gsplat_suite/painted:$RDIR/code/gsplat_suite/gsplat"

SDIR="$RDIR/stage/$SUB"
OUT="$RDIR/results/$TAG"
mkdir -p "$OUT/fit" "$OUT/eval"

if [ ! -f "$OUT/fit/model_exact.npz" ]; then
    echo "== Direct BBSplat train: $TAG (sub=$SUB, steps=$STEPS)"
    "$PY" -m bbsplat_gsplat.train \
        --data "$SDIR/$TREL" \
        --out "$OUT/fit" \
        --cap-max 6144 \
        --tex-size 16 \
        --steps "$STEPS" \
        --max-image-size "$RSZ" \
        --quad-bound 1.0 \
        --clamp-rgb \
        --bbox-crop \
        --bilagrid \
        --robust-loss spotless \
        --face-view-weight 2.5 \
        --max-scale 0.14 \
        --max-aniso 6.0 \
        --log-every 1000
fi

if [ ! -f "$OUT/eval/benchmark_score.json" ]; then
    EXTRA=()
    [ -d "$SDIR/$HREL" ] && EXTRA+=(--heldout "$SDIR/$HREL")
    [ -d "$SDIR/portraits" ] && EXTRA+=(--portraits "$SDIR/portraits")
    [ -f "$SDIR/transform.json" ] && EXTRA+=(--transform "$SDIR/transform.json")
    "$PY" -m bbsplat_gsplat.eval_bbsplat \
        --subject "$SUB" \
        --model "$OUT/fit/model_exact.npz" \
        --out "$OUT/eval" \
        --label "$TAG" \
        --size "$RSZ" \
        --quad-bound 1.0 \
        --no-mp4 \
        "${EXTRA[@]}"
fi

if [ "$EHREL" != "none" ] && [ -d "$SDIR/$EHREL" ] && [ ! -f "$OUT/eval-cross/benchmark_score.json" ]; then
    EXTRA=()
    [ -d "$SDIR/portraits" ] && EXTRA+=(--portraits "$SDIR/portraits")
    [ -f "$SDIR/transform.json" ] && EXTRA+=(--transform "$SDIR/transform.json")
    "$PY" -m bbsplat_gsplat.eval_bbsplat \
        --subject "$SUB" \
        --model "$OUT/fit/model_exact.npz" \
        --out "$OUT/eval-cross" \
        --heldout "$SDIR/$EHREL" \
        --label "${TAG}-cross" \
        --size "$RSZ" \
        --quad-bound 1.0 \
        --no-relight \
        --no-motion \
        --no-mp4 \
        "${EXTRA[@]}"
fi
RUN_BB
    pull_results
}

run_remote_hybrid() {
    local sub_id="$1"
    local tag="$2"
    local train_rel="$3"
    local held_rel="$4"
    local cap="$5"

    ssh "${SSH_OPTS[@]}" "$TARGET" bash -s -- \
        "$RDIR" "$sub_id" "$tag" "$train_rel" "$held_rel" "$cap" "$HYBRID_STEPS" "$RENDER_SIZE" <<'RUN_HYB'
set -euo pipefail
RDIR="$1"; SUB="$2"; TAG="$3"; TREL="$4"; HREL="$5"; CAP="$6"; STEPS="$7"; RSZ="$8"
PY="/workspace/asset-gpu/venv/bin/python"
export PYTHONPATH="$RDIR/code/bbsplat:$RDIR/code/gsplat_suite/bench:$RDIR/code/gsplat_suite/painted:$RDIR/code/gsplat_suite/gsplat"

SDIR="$RDIR/stage/$SUB"
OUT="$RDIR/results/$TAG"
mkdir -p "$OUT/fit" "$OUT/eval"

if [ ! -f "$OUT/fit/accent_model_exact.npz" ]; then
    echo "== Selective Hybrid train: $TAG (sub=$SUB, accent_cap=$CAP, steps=$STEPS)"
    "$PY" -m bbsplat_gsplat.selective_hybrid train \
        --body "$SDIR/hybrid-body" \
        --data "$SDIR/$TREL" \
        --out "$OUT/fit" \
        --cap-max "$CAP" \
        --tex-size 16 \
        --steps "$STEPS" \
        --max-image-size "$RSZ"
fi

if [ ! -f "$OUT/eval/benchmark_score.json" ]; then
    EXTRA=()
    [ -d "$SDIR/$HREL" ] && EXTRA+=(--heldout "$SDIR/$HREL")
    [ -d "$SDIR/portraits" ] && EXTRA+=(--portraits "$SDIR/portraits")
    [ -f "$SDIR/transform.json" ] && EXTRA+=(--transform "$SDIR/transform.json")
    "$PY" -m bbsplat_gsplat.selective_hybrid eval \
        --subject "$SUB" \
        --body "$SDIR/hybrid-body" \
        --model "$OUT/fit/accent_model_exact.npz" \
        --out "$OUT/eval" \
        --label "$TAG" \
        --size "$RSZ" \
        "${EXTRA[@]}"
fi
RUN_HYB
    pull_results
}

if has_arm "stability"; then
    echo "================ ARM P2-A: Source Stability A/B (L1 VDTM vs L2 Re-Conditioned+VDTM) ================"
    [ -d "$OUT_DIR/stage/synthetic-gt/train-l1" ] && \
        run_remote_bbsplat "synthetic-gt" "l1-vdtm/synthetic-gt-jittered" "train-l1" "heldout-legacy" "none"
    [ -d "$OUT_DIR/stage/454/train-l1" ] && \
        run_remote_bbsplat "454" "l1-vdtm/454" "train-l1" "heldout-legacy" "none"
    [ -d "$OUT_DIR/stage/npc-022/train-l1" ] && \
        run_remote_bbsplat "npc-022" "l1-vdtm/npc-022" "train-l1" "heldout-legacy" "none"
    [ -d "$OUT_DIR/stage/454/train-l2" ] && \
        run_remote_bbsplat "454" "l2-recond-vdtm/454" "train-l2" "heldout-l2" "heldout-legacy"
    [ -d "$OUT_DIR/stage/npc-022/train-l2" ] && \
        run_remote_bbsplat "npc-022" "l2-recond-vdtm/npc-022" "train-l2" "heldout-l2" "heldout-legacy"
fi

if has_arm "hybrid"; then
    echo "================ ARM P2-B: Selective Hybrid (2K Mipmapped PBR Mesh + 2k-3k BBSplat Accents) ================"
    [ -d "$OUT_DIR/stage/synthetic-gt/hybrid-body" ] && \
        run_remote_hybrid "synthetic-gt" "selective-hybrid/synthetic-gt-jittered" "train-l1" "heldout-legacy" 2048
    [ -d "$OUT_DIR/stage/454/hybrid-body" ] && \
        run_remote_hybrid "454" "selective-hybrid/454" "train-l2" "heldout-l2" 2048
    [ -d "$OUT_DIR/stage/npc-022/hybrid-body" ] && \
        run_remote_hybrid "npc-022" "selective-hybrid/npc-022" "train-l2" "heldout-l2" 3072
fi

echo "== Phase 2 (#11893) Colab run complete -> $OUT_DIR/results"
