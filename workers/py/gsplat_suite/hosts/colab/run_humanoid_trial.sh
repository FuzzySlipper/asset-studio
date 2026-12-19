#!/usr/bin/env bash
# run_humanoid_trial.sh: Colab L4/T4 runner for end-to-end humanoid production-path trials.
#
# Given one character workspace with stabilized training views (pv-data), heldout check-data,
# concept portraits, transform.json, and a pre-baked Selective Hybrid 2K body bundle:
#   1. Trains & evaluates Selective Hybrid (2K mipmapped PBR body + targeted BBSplat accents,
#      default 3,072 x 16x16, 5,000 steps) with turnaround, heldout, deferred dungeon-torch
#      relighting + torch_orbit.mp4, and 80-frame motion shimmer + orbit_zoom.mp4.
#   2. Trains & evaluates Full-Body Direct BBSplat (6,144 x 16x16, 7,000 steps) on the exact
#      same dataset with full eval + torch_orbit.mp4 + orbit_zoom.mp4 + .bbbin export.
#   3. Pulls incremental results after each arm and ALWAYS auto-stops Colab on exit.
#
# Usage:
#   run_humanoid_trial.sh --subject ID --train-data DIR --heldout-data DIR \
#       --hybrid-body DIR --out OUT_DIR [--portraits DIR] [--transform FILE] \
#       [--gpu L4|T4] [--session SESSION] [--accent-cap 3072] [--steps 7000] [--hybrid-steps 5000]
set -euo pipefail

HERE=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
REPO="${ASSET_STUDIO_ROOT:-$(cd "$HERE/../../../../.." && pwd)}"
BBSPLAT_DIR="$REPO/workers/py/bbsplat"
COLAB_BIN="${COLAB_BIN:-$HOME/.local/bin/colab}"
SSH_KEY="${COLAB_SSH_KEY:-$HOME/.ssh/colab_ed25519}"

SUBJECT=""
TRAIN_DATA=""
HELDOUT_DATA=""
HYBRID_BODY=""
PORTRAITS_DIR=""
TRANSFORM_JSON=""
OUT_DIR=""
GPU="L4"
SESSION="humanoid-trial"
ACCENT_CAP=3072
FULL_CAP=6144
STEPS=7000
HYBRID_STEPS=5000
RENDER_SIZE=768
KEEP_ALIVE=0
HYBRID_ONLY=0

while [ $# -gt 0 ]; do
    case "$1" in
        --subject) SUBJECT="$2"; shift 2 ;;
        --train-data) TRAIN_DATA=$(realpath -m "$2"); shift 2 ;;
        --heldout-data) HELDOUT_DATA=$(realpath -m "$2"); shift 2 ;;
        --hybrid-body) HYBRID_BODY=$(realpath -m "$2"); shift 2 ;;
        --portraits) PORTRAITS_DIR=$(realpath -m "$2"); shift 2 ;;
        --transform) TRANSFORM_JSON=$(realpath -m "$2"); shift 2 ;;
        --out) OUT_DIR=$(realpath -m "$2"); shift 2 ;;
        --gpu) GPU="$2"; shift 2 ;;
        --session) SESSION="$2"; shift 2 ;;
        --accent-cap) ACCENT_CAP="$2"; shift 2 ;;
        --full-cap) FULL_CAP="$2"; shift 2 ;;
        --steps) STEPS="$2"; shift 2 ;;
        --hybrid-steps) HYBRID_STEPS="$2"; shift 2 ;;
        --size) RENDER_SIZE="$2"; shift 2 ;;
        --keep-alive) KEEP_ALIVE=1; shift ;;
        --hybrid-only) HYBRID_ONLY=1; shift ;;
        -h|--help) sed -n '2,18p' "$0"; exit 0 ;;
        *) echo "run_humanoid_trial.sh: unknown option $1" >&2; exit 2 ;;
    esac
done

[ -n "$SUBJECT" ] || { echo "run_humanoid_trial.sh: --subject is required" >&2; exit 2; }
[ -n "$TRAIN_DATA" ] || { echo "run_humanoid_trial.sh: --train-data is required" >&2; exit 2; }
[ -n "$HYBRID_BODY" ] || { echo "run_humanoid_trial.sh: --hybrid-body is required" >&2; exit 2; }
[ -n "$OUT_DIR" ] || { echo "run_humanoid_trial.sh: --out is required" >&2; exit 2; }

mkdir -p "$OUT_DIR/logs" "$OUT_DIR/stage" "$OUT_DIR/results"

# 1) Stage compact training dataset (resized to RENDER_SIZE), heldout, portraits, transform & hybrid body
echo "== staging $SUBJECT trial payload into $OUT_DIR/stage"
python3 - "$TRAIN_DATA" "$HELDOUT_DATA" "$HYBRID_BODY" "$PORTRAITS_DIR" "$TRANSFORM_JSON" "$OUT_DIR/stage/$SUBJECT" "$RENDER_SIZE" <<'PY'
import json, shutil, sys
from pathlib import Path
from PIL import Image
import numpy as np

train_src, held_src, hyb_src, port_src, tf_src, dst_root, rsz = sys.argv[1:8]
rsz = int(rsz)
sdir = Path(dst_root)
if sdir.exists():
    shutil.rmtree(sdir)
sdir.mkdir(parents=True, exist_ok=True)

def copy_f(src: Path, dst: Path):
    dst.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(src, dst)

# Training dataset (non-heldout views only, resized cleanly to rsz with scaled K)
ts = Path(train_src)
td = sdir / "train"
(td / "images").mkdir(parents=True, exist_ok=True)
meta = json.loads((ts / "views.json").read_text())
cams = np.load(ts / "cameras.npz")
files = sorted((ts / "images").iterdir(), key=lambda f: (len(f.name), f.name))
keep = [i for i, v in enumerate(meta["views"]) if v.get("role", "anchor") != "heldout"]
if not keep:
    keep = list(range(len(meta["views"])))

new_vms, new_ks, new_views = [], [], []
out_sz = rsz
for ni, oi in enumerate(keep):
    im = Image.open(files[oi]).convert("RGBA")
    ow, oh = im.size
    out_sz = min(rsz, ow)
    if ow != out_sz or oh != out_sz:
        im = im.resize((out_sz, out_sz), Image.Resampling.LANCZOS)
    im.save(td / "images" / f"{ni:03d}.png")
    K = cams["Ks"][oi].astype(np.float32).copy()
    K[0, :] *= out_sz / ow
    K[1, :] *= out_sz / oh
    new_vms.append(cams["viewmats"][oi])
    new_ks.append(K)
    vc = dict(meta["views"][oi])
    vc["index"] = ni
    new_views.append(vc)

np.savez_compressed(td / "cameras.npz", viewmats=np.array(new_vms, np.float32), Ks=np.array(new_ks, np.float32))
(td / "views.json").write_text(json.dumps({"size": out_sz, "views": new_views}, indent=1) + "\n")

init_src = ts / "init_points.npz"
if init_src.exists():
    ip = np.load(init_src)
    pts, cols, sp = ip["points"], ip["colors"], float(ip["spacing"])
    if len(pts) > 32000:
        rng = np.random.default_rng(0)
        sel = rng.choice(len(pts), 32000, replace=False)
        sp = sp * float(np.sqrt(len(pts) / len(sel)))
        pts, cols = pts[sel], cols[sel]
    np.savez_compressed(td / "init_points.npz", points=pts.astype(np.float32), colors=cols.astype(np.float32), spacing=np.float64(sp))
else:
    # Fresh character with no legacy orbit bake: synthesize surface-accurate colored init_points.npz
    # from the pre-baked Selective Hybrid 2K body mesh + albedo + accent init points!
    hb_p = Path(hyb_src)
    bm = np.load(hb_p / "body_mesh.npz")
    alb = np.asarray(Image.open(hb_p / "body_albedo.png").convert("RGB"), dtype=np.float32) / 255.0
    bV, bF, bUV = bm["body_V"].astype(np.float64), bm["body_F"].astype(np.int64), bm["body_UV"].astype(np.float64)
    rng = np.random.default_rng(42)
    areas = 0.5 * np.linalg.norm(np.cross(bV[bF[:, 1]] - bV[bF[:, 0]], bV[bF[:, 2]] - bV[bF[:, 0]]), axis=1)
    probs = areas / max(float(areas.sum()), 1e-12)
    n_body = 24000
    fidx = rng.choice(len(bF), size=n_body, p=probs)
    r1 = np.sqrt(rng.random(n_body))
    r2 = rng.random(n_body)
    w0, w1, w2 = 1.0 - r1, r1 * (1.0 - r2), r1 * r2
    tri = bF[fidx]
    pts_b = w0[:, None] * bV[tri[:, 0]] + w1[:, None] * bV[tri[:, 1]] + w2[:, None] * bV[tri[:, 2]]
    uv_b = w0[:, None] * bUV[tri[:, 0]] + w1[:, None] * bUV[tri[:, 1]] + w2[:, None] * bUV[tri[:, 2]]
    ah, aw = alb.shape[:2]
    px = np.clip(np.rint(uv_b[:, 0] * (aw - 1)).astype(np.int32), 0, aw - 1)
    py = np.clip(np.rint(uv_b[:, 1] * (ah - 1)).astype(np.int32), 0, ah - 1)
    cols_b = alb[py, px]
    acc_pts = bm["accent_init_pts"].astype(np.float64)
    acc_cols = bm["accent_init_cols"].astype(np.float32)
    if len(acc_pts):
        pts = np.concatenate([pts_b, acc_pts], axis=0)
        cols = np.concatenate([cols_b, acc_cols], axis=0)
    else:
        pts, cols = pts_b, cols_b
    sp = float(np.sqrt(float(areas.sum()) / max(len(pts), 1)))
    np.savez_compressed(td / "init_points.npz", points=pts.astype(np.float32), colors=np.clip(cols, 0.0, 1.0).astype(np.float32), spacing=np.float64(sp))
    print(f"Synthesized {len(pts)} surface init_points (spacing={sp:.5f}) from hybrid_bundle!", flush=True)

# Heldout check dataset
if held_src and Path(held_src).exists():
    hs = Path(held_src)
    hd = sdir / "heldout"
    (hd / "images").mkdir(parents=True, exist_ok=True)
    hmeta = json.loads((hs / "views.json").read_text())
    hcams = np.load(hs / "cameras.npz")
    for idx, _ in enumerate(hmeta["views"]):
        im = Image.open(hs / "images" / f"{idx:03d}.png").convert("RGBA")
        ow, oh = im.size
        hsz = min(rsz, ow)
        if ow != hsz or oh != hsz:
            im = im.resize((hsz, hsz), Image.Resampling.LANCZOS)
        im.save(hd / "images" / f"{idx:03d}.png")
    hk = hcams["Ks"].astype(np.float32).copy()
    if ow != hsz:
        hk[:, 0, :] *= hsz / ow
        hk[:, 1, :] *= hsz / oh
    np.savez_compressed(hd / "cameras.npz", viewmats=hcams["viewmats"].astype(np.float32), Ks=hk)
    (hd / "views.json").write_text(json.dumps(hmeta, indent=1) + "\n")

# Portraits
if port_src and Path(port_src).exists():
    ps = Path(port_src)
    (sdir / "portraits").mkdir(parents=True, exist_ok=True)
    for vk in ("front", "back"):
        cand = ps / f"{vk}.png"
        if cand.exists():
            im = Image.open(cand).convert("RGBA")
            if max(im.size) > 1024:
                im.resize((1024, 1024), Image.Resampling.LANCZOS).save(sdir / "portraits" / f"{vk}.png")
            else:
                copy_f(cand, sdir / "portraits" / f"{vk}.png")

# Transform
if tf_src and Path(tf_src).exists():
    copy_f(Path(tf_src), sdir / "transform.json")

# Pre-baked 2K Selective Hybrid body bundle
hb = Path(hyb_src)
for fn in ("body_mesh.npz", "body_albedo.png", "bundle_meta.json"):
    if (hb / fn).exists():
        copy_f(hb / fn, sdir / "hybrid-body" / fn)

print("STAGING_OK", len(new_views), "train views")
PY

# 2) Provision Colab GPU with ControlMaster + guaranteed auto-stop trap
CTRL_SOCK="$HOME/.ssh/cm-colab-trial-${SESSION}"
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

RDIR="/workspace/humanoid-trial"
ssh "${SSH_OPTS[@]}" "$TARGET" "mkdir -p $RDIR/code/gsplat_suite $RDIR/code/bbsplat $RDIR/stage $RDIR/results"

echo "== syncing code and staged $SUBJECT payload..."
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

echo "== installing Colab GPU env + Open3D + restoring/compiling _bbsplat_gsplat_C..."
bash "$HERE/setup_bench.sh" "$TARGET" "${SSH_OPTS[@]}"
WHEEL_CACHE="${COLAB_WHEEL_CACHE:-$HOME/.cache/asset-studio/colab-wheels}"
REMOTE_ABI=$(ssh "${SSH_OPTS[@]}" "$TARGET" "/workspace/asset-gpu/venv/bin/python -c 'import sys, torch; print(f\"cp{sys.version_info.major}{sys.version_info.minor}_torch{torch.__version__}_sm\" + \"\".join(map(str, torch.cuda.get_device_capability())))'" | tail -n 1 | tr -d '[:space:]')
CSRC_SHA=$(find "$BBSPLAT_DIR/csrc" "$BBSPLAT_DIR/setup.py" -type f 2>/dev/null | sort | xargs sha256sum 2>/dev/null | sha256sum | cut -c1-12)
SO_CACHE_DIR="$WHEEL_CACHE/$REMOTE_ABI"
SO_CACHE_PATH="$SO_CACHE_DIR/_C_${CSRC_SHA}.so"
SO_LEGACY_PATH="$SO_CACHE_DIR/_C.cpython-312-x86_64-linux-gnu.so"
mkdir -p "$SO_CACHE_DIR"
if [ -f "$SO_CACHE_PATH" ]; then
    echo "== restoring cached bbsplat_gsplat._C ($REMOTE_ABI, $CSRC_SHA)..."
    scp -q "${SSH_OPTS[@]}" "$SO_CACHE_PATH" "$TARGET:$RDIR/code/bbsplat/bbsplat_gsplat/_C.cpython-312-x86_64-linux-gnu.so"
elif [ -f "$SO_LEGACY_PATH" ]; then
    echo "== restoring cached bbsplat_gsplat._C ($REMOTE_ABI)..."
    scp -q "${SSH_OPTS[@]}" "$SO_LEGACY_PATH" "$TARGET:$RDIR/code/bbsplat/bbsplat_gsplat/_C.cpython-312-x86_64-linux-gnu.so"
fi

BUILT_C=$(ssh "${SSH_OPTS[@]}" "$TARGET" bash -s -- "$RDIR" <<'BUILD_EOF'
set -euo pipefail
RDIR="$1"
PY="/workspace/asset-gpu/venv/bin/python"
export PATH="$HOME/.local/bin:/usr/local/bin:/usr/local/cuda/bin:$PATH"
if ! "$PY" -c "import open3d" >/dev/null 2>&1; then
    echo "== installing open3d CPU wheel..." >&2
    uv pip install --python "$PY" --quiet open3d
fi
CAP=$(nvidia-smi --query-gpu=compute_cap --format=csv,noheader | head -n1 | tr -d '[:space:]')
BUILT=0
if ! PYTHONPATH="$RDIR/code/bbsplat" "$PY" -c "import torch, bbsplat_gsplat._C" >/dev/null 2>&1; then
    echo "== building bbsplat_gsplat._C for CUDA arch ${CAP}..." >&2
    uv pip install --python "$PY" --quiet setuptools wheel ninja
    TORCH_CUDA_ARCH_LIST="$CAP" MAX_JOBS=8 uv pip install --python "$PY" --no-build-isolation --no-deps -e "$RDIR/code/bbsplat" >&2
    BUILT=1
fi
PYTHONPATH="$RDIR/code/bbsplat" "$PY" -c "import torch, open3d, bbsplat_gsplat._C; print('TRIAL_ENV_OK', torch.cuda.get_device_name(0), 'o3d', open3d.__version__)" >&2
echo "$BUILT"
BUILD_EOF
)
if [ "$(echo "$BUILT_C" | tail -n 1 | tr -d '[:space:]')" = "1" ] || [ ! -f "$SO_CACHE_PATH" ]; then
    REMOTE_SO=$(ssh "${SSH_OPTS[@]}" "$TARGET" "PYTHONPATH='$RDIR/code/bbsplat' /workspace/asset-gpu/venv/bin/python -c 'import torch, bbsplat_gsplat._C as c; print(c.__file__)'" | tail -n 1 | tr -d '[:space:]')
    if [ -n "$REMOTE_SO" ]; then
        echo "== caching compiled bbsplat_gsplat._C -> $SO_CACHE_PATH"
        scp -q "${SSH_OPTS[@]}" "$TARGET:$REMOTE_SO" "$SO_CACHE_PATH" || true
    fi
fi

pull_results() {
    echo "== pulling results -> $OUT_DIR/results"
    rsync -az -e "$RSYNC_SSH" "$TARGET:$RDIR/results/" "$OUT_DIR/results/"
}

echo "================ ARM 1: Selective Hybrid ($SUBJECT, 2K PBR body + ${ACCENT_CAP}x16x16 accents) ================"
ssh "${SSH_OPTS[@]}" "$TARGET" bash -s -- \
    "$RDIR" "$SUBJECT" "$ACCENT_CAP" "$HYBRID_STEPS" "$RENDER_SIZE" <<'RUN_HYB'
set -euo pipefail
RDIR="$1"; SUB="$2"; CAP="$3"; STEPS="$4"; RSZ="$5"
PY="/workspace/asset-gpu/venv/bin/python"
export PYTHONPATH="$RDIR/code/bbsplat:$RDIR/code/gsplat_suite/bench:$RDIR/code/gsplat_suite/painted:$RDIR/code/gsplat_suite/gsplat"

SDIR="$RDIR/stage/$SUB"
OUT="$RDIR/results/selective-hybrid"
mkdir -p "$OUT/fit" "$OUT/eval"

"$PY" -m bbsplat_gsplat.selective_hybrid train \
    --body "$SDIR/hybrid-body" \
    --data "$SDIR/train" \
    --out "$OUT/fit" \
    --cap-max "$CAP" \
    --tex-size 16 \
    --steps "$STEPS" \
    --max-image-size "$RSZ"

EXTRA=()
[ -d "$SDIR/heldout" ] && EXTRA+=(--heldout "$SDIR/heldout")
[ -d "$SDIR/portraits" ] && EXTRA+=(--portraits "$SDIR/portraits")
[ -f "$SDIR/transform.json" ] && EXTRA+=(--transform "$SDIR/transform.json")
"$PY" -m bbsplat_gsplat.selective_hybrid eval \
    --subject "$SUB" \
    --body "$SDIR/hybrid-body" \
    --model "$OUT/fit/accent_model_exact.npz" \
    --out "$OUT/eval" \
    --label "${SUB}-selective-hybrid" \
    --size "$RSZ" \
    "${EXTRA[@]}"
RUN_HYB
pull_results

if [ "$HYBRID_ONLY" -eq 1 ]; then
    echo "== Humanoid trial ($SUBJECT, hybrid-only) complete -> $OUT_DIR/results"
    exit 0
fi

echo "================ ARM 2: Full-Body Direct BBSplat ($SUBJECT, ${FULL_CAP}x16x16) ================"
ssh "${SSH_OPTS[@]}" "$TARGET" bash -s -- \
    "$RDIR" "$SUBJECT" "$FULL_CAP" "$STEPS" "$RENDER_SIZE" <<'RUN_BB'
set -euo pipefail
RDIR="$1"; SUB="$2"; CAP="$3"; STEPS="$4"; RSZ="$5"
PY="/workspace/asset-gpu/venv/bin/python"
export PYTHONPATH="$RDIR/code/bbsplat:$RDIR/code/gsplat_suite/bench:$RDIR/code/gsplat_suite/painted:$RDIR/code/gsplat_suite/gsplat"

SDIR="$RDIR/stage/$SUB"
OUT="$RDIR/results/full-bbsplat-6k"
mkdir -p "$OUT/fit" "$OUT/eval"

"$PY" -m bbsplat_gsplat.train \
    --data "$SDIR/train" \
    --out "$OUT/fit" \
    --cap-max "$CAP" \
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

EXTRA=()
[ -d "$SDIR/heldout" ] && EXTRA+=(--heldout "$SDIR/heldout")
[ -d "$SDIR/portraits" ] && EXTRA+=(--portraits "$SDIR/portraits")
[ -f "$SDIR/transform.json" ] && EXTRA+=(--transform "$SDIR/transform.json")
"$PY" -m bbsplat_gsplat.eval_bbsplat \
    --subject "$SUB" \
    --model "$OUT/fit/model_exact.npz" \
    --out "$OUT/eval" \
    --label "${SUB}-full-bbsplat-6k" \
    --size "$RSZ" \
    --quad-bound 1.0 \
    "${EXTRA[@]}"
RUN_BB
pull_results

echo "== Humanoid trial ($SUBJECT) complete -> $OUT_DIR/results"
