#!/usr/bin/env bash
# run_track_b.sh: One-command Colab L4/T4 Track B Bake-Off runner — Direct-Trained BBSplat (#11891).
#
# Trains BBSplat textured 2D billboards DIRECTLY on exact painted_views.py / multi-view inputs
# (zero 400k 3DGS teacher!) with foreground bbox crop, per-view bilagrid, SpotLess outlier loss,
# and native face/head view weighting.
#
# Arms (--arms core,ablation,baseline-motion):
#   - core            : 6,144 cards x 16x16 tiles across all 6 core benchmark subjects (7 datasets:
#                       synthetic-gt clean & jittered, 454, npc-022, npc-553, npc-468, creature-015),
#                       including held-out metrics, 8-panel critic sheet, deferred planar-normal
#                       dungeon-torch relighting (+ MP4), animated orbit sort-popping & zoom-out
#                       minification shimmer (+ MP4), and RGBA8 atlas + .bbbin export.
#   - ablation        : Budget & tile-size sweep (4096x16, 6144x24, 8192x16) on synthetic-gt-jittered
#                       and 454 (with full metrics, relighting, and motion shimmer).
#   - baseline-motion : Runs the identical 48-frame orbit sort-popping + 32-frame zoom shimmer
#                       benchmark on Baseline 3DGS artifacts for apples-to-apples motion comparison.
#
# Pulls results incrementally after every subject/arm and always auto-stops the Colab runtime on exit.
#
# Usage:
#   run_track_b.sh --out OUT_DIR [--arms core,ablation,baseline-motion]
#       [--chars-root DIR] [--synthetic-root DIR] [--baseline-results DIR]
#       [--subjects id1,id2] [--steps 7000] [--gpu T4|L4] [--session track-b-t4] [--size 768]
set -euo pipefail

HERE=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
REPO="${ASSET_STUDIO_ROOT:-$(cd "$HERE/../../../../.." && pwd)}"
BENCH="$REPO/workers/py/gsplat_suite/bench"
BBSPLAT_DIR="$REPO/workers/py/bbsplat"
COLAB_BIN="${COLAB_BIN:-$HOME/.local/bin/colab}"
SSH_KEY="${COLAB_SSH_KEY:-$HOME/.ssh/colab_ed25519}"

ARMS="core,ablation,baseline-motion"
GPU="T4"
SESSION="track-b-t4"
OUT_DIR=""
CHARS_ROOT="${ASSET_STUDIO_CHARS_ROOT:-${DAGGER_CHAR_ROOT:-}}"
SYNTH_ROOT="$REPO/workspace/splat-bench/synthetic-gt"
BASELINE_RES="$REPO/workspace/splat-bench/runs/baseline-2026-12-17/results"
SUBJECTS_CSV=""
ABLATION_SUBJECTS="synthetic-gt,454"
MOTION_SUBJECTS="synthetic-gt,454,npc-022,creature-015"
STEPS=7000
RENDER_SIZE=768
KEEP_ALIVE=0

while [ $# -gt 0 ]; do
    case "$1" in
        --arms) ARMS="$2"; shift 2 ;;
        --gpu) GPU="$2"; shift 2 ;;
        --session) SESSION="$2"; shift 2 ;;
        --out) OUT_DIR=$(realpath -m "$2"); shift 2 ;;
        --chars-root) CHARS_ROOT=$(realpath -m "$2"); shift 2 ;;
        --synthetic-root) SYNTH_ROOT=$(realpath -m "$2"); shift 2 ;;
        --baseline-results) BASELINE_RES=$(realpath -m "$2"); shift 2 ;;
        --subjects) SUBJECTS_CSV="$2"; shift 2 ;;
        --ablation-subjects) ABLATION_SUBJECTS="$2"; shift 2 ;;
        --motion-subjects) MOTION_SUBJECTS="$2"; shift 2 ;;
        --steps) STEPS="$2"; shift 2 ;;
        --size) RENDER_SIZE="$2"; shift 2 ;;
        --keep-alive) KEEP_ALIVE=1; shift ;;
        -h|--help) sed -n '2,24p' "$0"; exit 0 ;;
        *) echo "run_track_b.sh: unknown option $1" >&2; exit 2 ;;
    esac
done

[ -n "$OUT_DIR" ] || { echo "run_track_b.sh: --out OUT_DIR is required" >&2; exit 2; }
mkdir -p "$OUT_DIR/logs" "$OUT_DIR/stage" "$OUT_DIR/results"

# 1) Stage compact local training datasets + heldout + portraits + baselines
echo "== staging Track B (BBSplat) inputs (arms=$ARMS) into $OUT_DIR/stage"
python3 - "$BENCH" "$CHARS_ROOT" "$SYNTH_ROOT" "$BASELINE_RES" "$SUBJECTS_CSV" "$OUT_DIR/stage" <<'PY'
import json, shutil, sys
from pathlib import Path
from PIL import Image
import numpy as np

bench_dir, chars_root, synth_root, base_res, subj_csv, stage_root = sys.argv[1:7]
sys.path.insert(0, bench_dir)
import eval_splat as ES
import panel as P

wanted = {s.strip() for s in subj_csv.split(',') if s.strip()} if subj_csv else None
_, subjects = P.load_panel('core')
stage = Path(stage_root)
base_root = Path(base_res) if base_res else None
manifest = []

def copy_f(src, dst):
    dst.parent.mkdir(parents=True, exist_ok=True)
    if dst.exists() or dst.is_symlink():
        dst.unlink()
    shutil.copy2(src, dst)

def stage_train_dataset(src_dir, dst_dir, max_rings=36, max_size=768):
    if dst_dir.exists():
        shutil.rmtree(dst_dir)
    (dst_dir / 'images').mkdir(parents=True, exist_ok=True)
    meta = json.loads((src_dir / 'views.json').read_text())
    cams = np.load(src_dir / 'cameras.npz')
    files = sorted((src_dir / 'images').iterdir(), key=lambda f: (len(f.name), f.name))

    anchors = [i for i, v in enumerate(meta['views']) if v.get('role') == 'anchor']
    rings = [i for i, v in enumerate(meta['views']) if v.get('role') == 'ring']
    keep = list(anchors)
    if rings:
        sel = np.linspace(0, len(rings) - 1, min(max_rings, len(rings))).round().astype(int)
        keep += [rings[k] for k in sel]
    keep = sorted(set(keep))

    new_vms, new_ks, new_views = [], [], []
    has_ign = (src_dir / 'ignore').is_dir()
    if has_ign:
        (dst_dir / 'ignore').mkdir(parents=True, exist_ok=True)

    for ni, oi in enumerate(keep):
        im = Image.open(files[oi]).convert('RGBA')
        ow, oh = im.size
        tsz = min(max_size, ow)
        if ow != tsz or oh != tsz:
            im = im.resize((tsz, tsz), Image.Resampling.LANCZOS)
        im.save(dst_dir / 'images' / f'{ni:03d}.png')
        if has_ign and (src_dir / 'ignore' / files[oi].name).exists():
            ig = Image.open(src_dir / 'ignore' / files[oi].name).convert('L')
            if ig.size != (tsz, tsz):
                ig = ig.resize((tsz, tsz), Image.Resampling.NEAREST)
            ig.save(dst_dir / 'ignore' / f'{ni:03d}.png')
        K = cams['Ks'][oi].astype(np.float32).copy()
        K[0, :] *= tsz / ow
        K[1, :] *= tsz / oh
        new_vms.append(cams['viewmats'][oi])
        new_ks.append(K)
        vcopy = dict(meta['views'][oi])
        vcopy['index'] = ni
        new_views.append(vcopy)

    np.savez_compressed(dst_dir / 'cameras.npz', viewmats=np.array(new_vms, np.float32), Ks=np.array(new_ks, np.float32))
    (dst_dir / 'views.json').write_text(json.dumps({'size': tsz, 'views': new_views}, indent=1) + '\n')
    init_src = src_dir / 'init_points.npz'
    if not init_src.exists():
        for cand in (
            src_dir.parent.parent / 'bound/bound-data/init_points.npz',
            src_dir.parent / 'r1-data/init_points.npz',
            src_dir.parent / 'data/init_points.npz',
        ):
            if cand.exists():
                init_src = cand
                break
    if init_src.exists():
        ip = np.load(init_src)
        pts, cols, sp = ip['points'], ip['colors'], float(ip['spacing'])
        if len(pts) > 32000:
            rng = np.random.default_rng(0)
            sel = rng.choice(len(pts), 32000, replace=False)
            sp = sp * float(np.sqrt(len(pts) / len(sel)))
            pts, cols = pts[sel], cols[sel]
        np.savez_compressed(dst_dir / 'init_points.npz', points=pts.astype(np.float32), colors=cols.astype(np.float32), spacing=np.float64(sp))

for entry in subjects:
    if wanted is not None and entry['id'] not in wanted:
        continue
    subj = P.resolve_subject(entry, chars_root or None, synth_root or None)
    cid = subj['id']
    if not subj['exists']:
        print(f'WARN: skipping missing subject {cid}', file=sys.stderr)
        continue
    sdir = stage / cid
    sdir.mkdir(parents=True, exist_ok=True)
    rec = {
        'id': cid, 'kind': subj['kind'], 'archetype': subj['archetype'],
        'focus_notes': subj['focus_notes'],
        'is_painted_views': bool(subj.get('train_data') and subj['train_data'].name == 'pv-data'),
    }
    for vk in ('front', 'back'):
        if vk in subj['portraits']:
            copy_f(subj['portraits'][vk], sdir / 'portraits' / f'{vk}.png')
    if subj['transform']:
        copy_f(subj['transform'], sdir / 'transform.json')
    if subj['surface_json']:
        copy_f(subj['surface_json'], sdir / 'surface.json')

    held = ES.collect_heldout_views(subj, max_views=12)
    if held:
        hdir = sdir / 'heldout'
        (hdir / 'images').mkdir(parents=True, exist_ok=True)
        vms, ks, views = [], [], []
        for idx, v in enumerate(held):
            copy_f(v['image_path'], hdir / 'images' / f'{idx:03d}.png')
            if v.get('depth_path'):
                copy_f(v['depth_path'], hdir / 'depth' / f'{idx:03d}.npy')
            if v.get('normal_path'):
                copy_f(v['normal_path'], hdir / 'normals' / f'{idx:03d}.npy')
            vms.append(v['viewmat'])
            ks.append(v['K'])
            views.append({'index': idx, 'name': v['name'], 'role': v['role'], 'background': v.get('background', [122, 122, 122])})
        np.savez_compressed(hdir / 'cameras.npz', viewmats=np.array(vms, np.float32), Ks=np.array(ks, np.float32))
        (hdir / 'views.json').write_text(json.dumps({'views': views}, indent=1) + '\n')

    if subj['kind'] == 'synthetic':
        for tag, src_d in (('clean', subj['pv_data']), ('jittered', subj['jittered_data'])):
            if src_d and (src_d / 'views.json').exists():
                stage_train_dataset(src_d, sdir / f'train-{tag}', max_rings=36, max_size=768)
        if base_root and (base_root / 'synthetic-gt-jittered/fit/splat.npz').exists():
            copy_f(base_root / 'synthetic-gt-jittered/fit/splat.npz', sdir / 'baseline-jittered.npz')
            rec['baseline_file'] = 'baseline-jittered.npz'
    else:
        if subj['train_data'] and (subj['train_data'] / 'views.json').exists():
            stage_train_dataset(subj['train_data'], sdir / 'train', max_rings=36, max_size=768)
        art = subj['baseline_vsplat'] or subj['baseline_splat_npz'] or subj['baseline_glb']
        if art:
            copy_f(art, sdir / ('baseline' + art.suffix))
            rec['baseline_file'] = 'baseline' + art.suffix

    manifest.append(rec)

(stage / 'manifest.json').write_text(json.dumps(manifest, indent=2) + '\n')
print(f'staged {len(manifest)} subjects: {[m["id"] for m in manifest]}')
PY

# 2) Provision Colab GPU with dedicated ControlMaster + guaranteed auto-stop trap
CTRL_SOCK="$HOME/.ssh/cm-colab-trackb-${SESSION}"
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

RDIR="/workspace/splat-track-b"
ssh "${SSH_OPTS[@]}" "$TARGET" "mkdir -p $RDIR/code/gsplat_suite $RDIR/code/bbsplat $RDIR/stage $RDIR/results"

echo "== syncing benchmark code, BBSplat CUDA source, and staged inputs..."
# Reuse the open ControlMaster socket (zero ProxyCommand quoting issues in rsync -e!)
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

echo "== installing Colab GPU environment + compiling _bbsplat_gsplat_C..."
bash "$HERE/setup_bench.sh" "$TARGET" "${SSH_OPTS[@]}"
ssh "${SSH_OPTS[@]}" "$TARGET" bash -s -- "$RDIR" <<'BUILD_EOF'
set -euo pipefail
RDIR="$1"
PY="/workspace/asset-gpu/venv/bin/python"
export PATH="$HOME/.local/bin:/usr/local/bin:/usr/local/cuda/bin:$PATH"
CAP=$(nvidia-smi --query-gpu=compute_cap --format=csv,noheader | head -n1 | tr -d '[:space:]')
if ! "$PY" -c "import torch, bbsplat_gsplat._C" >/dev/null 2>&1; then
    echo "== building bbsplat_gsplat._C for CUDA arch ${CAP}..."
    uv pip install --python "$PY" --quiet setuptools wheel ninja
    TORCH_CUDA_ARCH_LIST="$CAP" MAX_JOBS=4 uv pip install --python "$PY" --no-build-isolation --no-deps -e "$RDIR/code/bbsplat"
else
    echo "== reusing prebuilt bbsplat_gsplat._C on warm session"
fi
echo "== running BBSplat CUDA + direct robustness unit tests..."
"$PY" -c "import torch, bbsplat_gsplat._C; print('bbsplat_gsplat._C loaded OK on', torch.cuda.get_device_name(0))"
"$PY" "$RDIR/code/bbsplat/tests/test_rocm_nan_guard.py"
"$PY" "$RDIR/code/bbsplat/tests/test_datasets_and_shell.py"
"$PY" "$RDIR/code/bbsplat/tests/test_export_bbbin.py"
"$PY" -m unittest discover -s "$RDIR/code/bbsplat/tests" -p "test_direct_robust.py" -v
"$PY" "$RDIR/code/bbsplat/tests/test_gradcheck.py"
BUILD_EOF

pull_results() {
    echo "== pulling incremental Track B results -> $OUT_DIR/results"
    rsync -az -e "$RSYNC_SSH" "$TARGET:$RDIR/results/" "$OUT_DIR/results/"
}

has_arm() {
    [[ ",$ARMS," == *",$1,"* ]]
}

# Helper to run one direct-trained BBSplat subject/config + full eval + atlas export on remote GPU
run_remote_bbsplat() {
    local sub_id="$1"
    local tag="$2"
    local train_rel="$3"
    local cap="$4"
    local tsz="$5"
    local steps="$6"
    local do_mp4="$7"

    ssh "${SSH_OPTS[@]}" "$TARGET" bash -s -- \
        "$RDIR" "$sub_id" "$tag" "$train_rel" "$cap" "$tsz" "$steps" "$RENDER_SIZE" "$do_mp4" <<'RUN_ONE'
set -euo pipefail
RDIR="$1"; SUB="$2"; TAG="$3"; TREL="$4"; CAP="$5"; TSZ="$6"; STEPS="$7"; RSZ="$8"; DO_MP4="$9"
PY="/workspace/asset-gpu/venv/bin/python"
export PYTHONPATH="$RDIR/code/bbsplat:$RDIR/code/gsplat_suite/bench:$RDIR/code/gsplat_suite/painted:$RDIR/code/gsplat_suite/gsplat"

SDIR="$RDIR/stage/$SUB"
OUT="$RDIR/results/$TAG"
mkdir -p "$OUT/fit" "$OUT/eval" "$OUT/atlas"

if [ ! -f "$OUT/fit/model_exact.npz" ]; then
    echo "== BBSplat direct train: $TAG (sub=$SUB, cap=$CAP, T=$TSZ, steps=$STEPS)"
    "$PY" -m bbsplat_gsplat.train \
        --data "$SDIR/$TREL" \
        --out "$OUT/fit" \
        --cap-max "$CAP" \
        --tex-size "$TSZ" \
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

if [ ! -f "$OUT/atlas/atlas_rgba8.png" ]; then
    TF_ARG=()
    [ -f "$SDIR/transform.json" ] && TF_ARG=(--transform "$SDIR/transform.json")
    "$PY" -m bbsplat_gsplat.export_atlas "$OUT/fit/model_exact.npz" "$OUT/atlas" "${TF_ARG[@]}" >/dev/null
fi

if [ ! -f "$OUT/eval/benchmark_score.json" ]; then
    EXTRA=()
    [ -d "$SDIR/heldout" ] && EXTRA+=(--heldout "$SDIR/heldout")
    [ -d "$SDIR/portraits" ] && EXTRA+=(--portraits "$SDIR/portraits")
    [ -f "$SDIR/transform.json" ] && EXTRA+=(--transform "$SDIR/transform.json")
    [ "$DO_MP4" = "0" ] && EXTRA+=(--no-mp4)
    "$PY" -m bbsplat_gsplat.eval_bbsplat \
        --subject "$SUB" \
        --model "$OUT/fit/model_exact.npz" \
        --out "$OUT/eval" \
        --label "$TAG" \
        --size "$RSZ" \
        --quad-bound 1.0 \
        "${EXTRA[@]}"
fi
RUN_ONE
    pull_results
}

# Read staged manifest locally so we iterate and pull incrementally per subject!
mapfile -t MANIFEST_LINES < <(python3 - "$OUT_DIR/stage/manifest.json" <<'PY'
import json, sys
for m in json.loads(open(sys.argv[1]).read()):
    print(f"{m['id']}|{m['kind']}|{m.get('baseline_file','')}")
PY
)

if has_arm "core"; then
    echo "================ ARM B1: Direct BBSplat Core (6144 x 16x16, steps=$STEPS) ================"
    for line in "${MANIFEST_LINES[@]}"; do
        IFS='|' read -r cid kind bfile <<< "$line"
        if [ "$kind" = "synthetic" ]; then
            [ -d "$OUT_DIR/stage/$cid/train-clean" ] && \
                run_remote_bbsplat "$cid" "bbsplat-6k-16/${cid}-clean" "train-clean" 6144 16 "$STEPS" 0
            [ -d "$OUT_DIR/stage/$cid/train-jittered" ] && \
                run_remote_bbsplat "$cid" "bbsplat-6k-16/${cid}-jittered" "train-jittered" 6144 16 "$STEPS" 1
        else
            mp4_flag=0
            [[ ",$MOTION_SUBJECTS," == *",$cid,"* ]] && mp4_flag=1
            [ -d "$OUT_DIR/stage/$cid/train" ] && \
                run_remote_bbsplat "$cid" "bbsplat-6k-16/${cid}" "train" 6144 16 "$STEPS" "$mp4_flag"
        fi
    done
fi

if has_arm "ablation"; then
    echo "================ ARM B2: Budget & Tile Ablation (4k-16, 6k-24, 8k-16) ================"
    for line in "${MANIFEST_LINES[@]}"; do
        IFS='|' read -r cid kind bfile <<< "$line"
        [[ ",$ABLATION_SUBJECTS," == *",$cid,"* ]] || continue
        trel="train"
        tname="$cid"
        if [ "$kind" = "synthetic" ]; then
            trel="train-jittered"
            tname="${cid}-jittered"
        fi
        [ -d "$OUT_DIR/stage/$cid/$trel" ] || continue
        run_remote_bbsplat "$cid" "ablation-4k-16/${tname}" "$trel" 4096 16 "$STEPS" 1
        run_remote_bbsplat "$cid" "ablation-6k-24/${tname}" "$trel" 6144 24 "$STEPS" 1
        run_remote_bbsplat "$cid" "ablation-8k-16/${tname}" "$trel" 8192 16 "$STEPS" 1
    done
fi

if has_arm "baseline-motion"; then
    echo "================ ARM B3: Baseline 3DGS Motion Sort-Popping & Shimmer Comparison ================"
    for line in "${MANIFEST_LINES[@]}"; do
        IFS='|' read -r cid kind bfile <<< "$line"
        [[ ",$MOTION_SUBJECTS," == *",$cid,"* ]] || continue
        [ -n "$bfile" ] || continue
        ssh "${SSH_OPTS[@]}" "$TARGET" bash -s -- "$RDIR" "$cid" "$bfile" <<'BASE_MOT'
set -euo pipefail
RDIR="$1"; SUB="$2"; BFILE="$3"
PY="/workspace/asset-gpu/venv/bin/python"
export PYTHONPATH="$RDIR/code/bbsplat:$RDIR/code/gsplat_suite/bench:$RDIR/code/gsplat_suite/painted:$RDIR/code/gsplat_suite/gsplat"
SDIR="$RDIR/stage/$SUB"
OUT="$RDIR/results/baseline-motion/$SUB"
if [ ! -f "$OUT/motion_shimmer.json" ]; then
    TF_ARG=()
    [ -f "$SDIR/transform.json" ] && TF_ARG=(--transform "$SDIR/transform.json")
    "$PY" -m bbsplat_gsplat.eval_bbsplat \
        --subject "$SUB" \
        --splat-motion-only "$SDIR/$BFILE" \
        --out "$OUT" \
        --label "baseline-3dgs" \
        "${TF_ARG[@]}"
fi
BASE_MOT
        pull_results
    done
fi

echo "== Track B complete -> $OUT_DIR/results"
