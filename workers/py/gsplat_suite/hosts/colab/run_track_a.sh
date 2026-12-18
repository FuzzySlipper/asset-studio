#!/usr/bin/env bash
# run_track_a.sh: One-command Colab L4/T4 Track A Bake-Off runner (#11890).
#
# Runs the full Track A ablation matrix head-to-head against the #11889 baseline:
#   - A1 (robust-3dgs): Direct budgeted Robust 3DGS (Mip-Splatting antialiased + bbox-crop +
#                       per-view bilagrid + SpotLess outlier loss + active MCMC + SelectiveAdam +
#                       anisotropy/scale bounds + opacity firming) across all 6 core subjects.
#   - A2 (true-2dgs)  : Direct budgeted True 2DGS (gsplat rasterization_2dgs + distloss +
#                       normal_loss + analytic outward surfel normals) across all 6 core subjects.
#   - A3 (pup-3dgs)   : Dense 120k Robust 3DGS -> PUP-3DGS second-order importance pruning
#                       (preserving learned scales/quats/opacities, 3x face boost) + 2.5k fine-tune
#                       on real views (synthetic-gt-jittered, 454, npc-022, creature-015).
#   - A4 (difix-final): Optional 42s Difix3D+ finalizer on Track A winners (synthetic-gt-jittered,
#                       454, npc-022, creature-015).
#   - relight         : Dynamic dungeon-torch relighting sheets + looping torch-orbit MP4s comparing
#                       Baseline vs Robust 3DGS vs True 2DGS (analytic normals!).
#
# Always auto-stops the Colab runtime on exit (before any local visual critic runs).
#
# Usage:
#   run_track_a.sh --out OUT_DIR [--arms robust-3dgs,true-2dgs,pup-3dgs,difix-final,relight]
#       [--chars-root DIR] [--synthetic-root DIR] [--baseline-results DIR]
#       [--subjects id1,id2] [--steps 6000] [--gpu L4|T4] [--session track-a] [--size 768]
set -euo pipefail

HERE=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
REPO="${ASSET_STUDIO_ROOT:-$(cd "$HERE/../../../../.." && pwd)}"
BENCH="$REPO/workers/py/gsplat_suite/bench"
COLAB_BIN="${COLAB_BIN:-$HOME/.local/bin/colab}"
SSH_KEY="${COLAB_SSH_KEY:-$HOME/.ssh/colab_ed25519}"

ARMS="robust-3dgs,true-2dgs,pup-3dgs,difix-final,relight"
GPU="L4"
SESSION="track-a"
OUT_DIR=""
CHARS_ROOT="${ASSET_STUDIO_CHARS_ROOT:-${DAGGER_CHAR_ROOT:-}}"
SYNTH_ROOT="$REPO/workspace/splat-bench/synthetic-gt"
BASELINE_RES="$REPO/workspace/splat-bench/runs/baseline-2026-12-17/results"
PREV_RES=""
SUBJECTS_CSV=""
PUP_SUBJECTS="synthetic-gt,454,npc-022,creature-015"
RELIGHT_SUBJECTS="synthetic-gt,454,npc-022,creature-015"
STEPS=6000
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
        --prev-results) PREV_RES=$(realpath -m "$2"); shift 2 ;;
        --subjects) SUBJECTS_CSV="$2"; shift 2 ;;
        --pup-subjects) PUP_SUBJECTS="$2"; shift 2 ;;
        --relight-subjects) RELIGHT_SUBJECTS="$2"; shift 2 ;;
        --steps) STEPS="$2"; shift 2 ;;
        --size) RENDER_SIZE="$2"; shift 2 ;;
        --keep-alive) KEEP_ALIVE=1; shift ;;
        -h|--help) sed -n '2,23p' "$0"; exit 0 ;;
        *) echo "run_track_a.sh: unknown option $1" >&2; exit 2 ;;
    esac
done

[ -n "$OUT_DIR" ] || { echo "run_track_a.sh: --out OUT_DIR is required" >&2; exit 2; }
mkdir -p "$OUT_DIR/logs" "$OUT_DIR/stage" "$OUT_DIR/results"

# 1) Stage compact local training datasets (all anchors + up to 36 ring views downscaled <=768px) + heldout + portraits + baselines
echo "== staging Track A inputs (arms=$ARMS) into $OUT_DIR/stage"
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
        # painted_views.py datasets (bake/pv-data) keep their scaffold seed in sibling bound/bound-data/init_points.npz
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
        if len(pts) > 64000:
            rng = np.random.default_rng(0)
            sel = rng.choice(len(pts), 64000, replace=False)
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
        'focus_notes': subj['focus_notes'], 'target_budget': int(subj.get('target_budget', 16000)),
        'is_painted_views': bool(subj.get('train_data') and subj['train_data'].name == 'pv-data'),
    }

    for vk in ('front', 'back'):
        if vk in subj['portraits']:
            copy_f(subj['portraits'][vk], sdir / 'portraits' / f'{vk}.png')
    if subj['transform']:
        copy_f(subj['transform'], sdir / 'transform.json')
    if subj['surface_json']:
        copy_f(subj['surface_json'], sdir / 'surface.json')

    # Stage held-out evaluation views cleanly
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

# 2) Provision Colab L4/T4 with ControlMaster + guaranteed auto-stop trap
CTRL_SOCK="$HOME/.ssh/cm-colab-tracka-${SESSION}"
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
    [ -n "$KA_PID" ] && kill "$KA_PID" 2>/dev/null || true
    if [ "$KEEP_ALIVE" != 1 ]; then
        echo "== stopping Colab session $SESSION"
        "$COLAB_BIN" stop -s "$SESSION" >> "$OUT_DIR/logs/colab.log" 2>&1 || true
        ssh "${SSH_OPTS[@]}" -O exit "$TARGET" >> "$OUT_DIR/logs/colab.log" 2>&1 || true
    fi
    "$COLAB_BIN" usage >> "$OUT_DIR/logs/colab.log" 2>&1 || true
    exit "$rc"
}
trap cleanup EXIT

echo "== provisioning Colab $GPU session '$SESSION'"
timeout 600 bash -c "$PROXY_CMD" < /dev/null > /dev/null 2>> "$OUT_DIR/logs/colab.log" || true
for try in 1 2 3; do
    if "$HERE/setup_bench.sh" "$TARGET" "${SSH_OPTS[@]}" >> "$OUT_DIR/logs/setup.log" 2>&1; then
        tail -n 1 "$OUT_DIR/logs/setup.log"
        break
    fi
    echo "!! setup try $try failed (see $OUT_DIR/logs/setup.log)" >&2
    ssh "${SSH_OPTS[@]}" -O exit "$TARGET" 2>/dev/null || true
    [ "$try" = 3 ] && exit 1
    sleep 30
done

( while sleep 240; do ssh -o BatchMode=yes "${SSH_OPTS[@]}" "$TARGET" true < /dev/null > /dev/null 2>&1 || true; done ) &
KA_PID=$!

# 3) Push suite code + staged inputs to Colab
RDIR="/workspace/asset-gpu/track-a"
echo "== uploading code & staged inputs to Colab ($SESSION)"
ssh -o BatchMode=yes "${SSH_OPTS[@]}" "$TARGET" "rm -rf $RDIR && mkdir -p $RDIR/code/bench $RDIR/code/sota $RDIR/code/gsplat $RDIR/code/painted $RDIR/code/scaffold $RDIR/stage $RDIR/out"
tar czf - -C "$REPO/workers/py/gsplat_suite" bench sota tests/test_track_a.py gsplat/train_robust_splat.py gsplat/train_loop_splat.py gsplat/vsplat_to_glb.py gsplat/make_skinned_vsplat.py gsplat/humanoid_splat_rig.py painted/painted_views.py scaffold/score_outline.py \
    | ssh -o BatchMode=yes "${SSH_OPTS[@]}" "$TARGET" "tar xzf - --no-same-owner -C $RDIR/code"
ssh -o BatchMode=yes "${SSH_OPTS[@]}" "$TARGET" "/workspace/asset-gpu/venv/bin/python -m unittest discover -s $RDIR/code/tests -p test_track_a.py -v"
tar czf - -C "$OUT_DIR/stage" . | ssh -o BatchMode=yes "${SSH_OPTS[@]}" "$TARGET" "tar xzf - --no-same-owner -C $RDIR/stage"

# 4) Setup Difix3D+ side-packages if difix-final arm is enabled
if [[ ",$ARMS," == *",difix-final,"* ]]; then
    echo "== setting up Difix3D+ isolated packages for Track A finalizer"
    ssh -o BatchMode=yes "${SSH_OPTS[@]}" "$TARGET" bash -s <<'REMOTE_DIFIX' 2>&1 | tee "$OUT_DIR/logs/difix_setup.log"
set -euo pipefail
export PATH="$HOME/.local/bin:/workspace/asset-gpu/venv/bin:$PATH"
PY="/workspace/asset-gpu/venv/bin/python"
ROOT="/workspace/asset-gpu"
uv pip install -q --python "$PY" huggingface_hub safetensors tqdm einops requests psutil regex importlib-metadata
[ -d "$ROOT/Difix3D" ] || git clone --depth 1 https://github.com/nv-tlabs/Difix3D.git "$ROOT/Difix3D"
if [ ! -d "$ROOT/difix_pkgs/diffusers" ]; then
    rm -rf "$ROOT/difix_pkgs" && mkdir -p "$ROOT/difix_pkgs"
    uv pip install -q --python "$PY" --no-deps --target "$ROOT/difix_pkgs" \
        diffusers==0.25.1 peft==0.9.0 transformers==4.38.0 huggingface-hub==0.25.1 \
        accelerate==0.28.0 tokenizers==0.15.2
fi
PYTHONPATH="$ROOT/difix_pkgs:$ROOT/Difix3D/src" "$PY" -c "from pipeline_difix import DifixPipeline; print('Difix3D+ ready')"
REMOTE_DIFIX
fi

# 5) Execute each Track A arm one at a time and pull results incrementally (resilient to long-session SSH drops!)
IFS=',' read -r -a ARM_LIST <<< "$ARMS"

# If --prev-results is provided (e.g. Run 2 loading A1/A2 outputs for difix-final & relight), upload only the splat.npz files needed!
if [ -n "$PREV_RES" ] && [ -d "$PREV_RES" ]; then
    echo "== uploading prior arm splat.npz checkpoints from $PREV_RES"
    (cd "$PREV_RES" && find . -maxdepth 3 -path '*/fit/splat.npz' -o -path '*/splat.npz' | tar czf - -T -) \
        | ssh -o BatchMode=yes "${SSH_OPTS[@]}" "$TARGET" "tar xzf - --no-same-owner -C $RDIR/out" || true
fi

for CUR_ARM in "${ARM_LIST[@]}"; do
    CUR_ARM=$(echo "$CUR_ARM" | xargs)
    [ -n "$CUR_ARM" ] || continue
    echo "== running Track A arm '$CUR_ARM' (steps=$STEPS, size=$RENDER_SIZE) on Colab $GPU"
    ssh -o BatchMode=yes "${SSH_OPTS[@]}" "$TARGET" \
        "RDIR=$RDIR ARMS='$CUR_ARM' PUP_SUBJECTS='$PUP_SUBJECTS' RELIGHT_SUBJECTS='$RELIGHT_SUBJECTS' STEPS=$STEPS RENDER_SIZE=$RENDER_SIZE /workspace/asset-gpu/venv/bin/python -u -" <<'REMOTE_RUN' | tee -a "$OUT_DIR/logs/track_a_run.log"
import json, os, shutil, sys, time, traceback
from pathlib import Path

RDIR = Path(os.environ['RDIR'])
ARMS = {a.strip() for a in os.environ['ARMS'].split(',') if a.strip()}
PUP_SUBJ = {s.strip() for s in os.environ['PUP_SUBJECTS'].split(',') if s.strip()}
RELIGHT_SUBJ = {s.strip() for s in os.environ['RELIGHT_SUBJECTS'].split(',') if s.strip()}
STEPS = int(os.environ['STEPS'])
RENDER_SIZE = int(os.environ['RENDER_SIZE'])

for p in (RDIR / 'code/bench', RDIR / 'code/gsplat', RDIR / 'code/sota', RDIR / 'code/painted'):
    sys.path.insert(0, str(p))

import difix_distill as DX
import eval_splat as ES
import relight_proof as RP
import train_robust_splat as TRS

manifest = json.loads((RDIR / 'stage/manifest.json').read_text())
stage_root = RDIR / 'stage'
out_root = RDIR / 'out'
errors = {}

def make_subj(item, eval_id, sdir):
    return {
        'id': eval_id, 'kind': item['kind'], 'archetype': item['archetype'], 'focus_notes': item['focus_notes'],
        'transform': sdir / 'transform.json' if (sdir / 'transform.json').exists() else None,
        'surface_json': None,
        'check_data': sdir / 'heldout' if (sdir / 'heldout/views.json').exists() else None,
        'portraits': {k: sdir / 'portraits' / f'{k}.png' for k in ('front', 'back') if (sdir / 'portraits' / f'{k}.png').exists()},
        'clip_dirs': [],
    }

def expand_jobs(item):
    cid = item['id']
    sdir = stage_root / cid
    if item['kind'] == 'synthetic':
        out = []
        for var in ('clean', 'jittered'):
            if (sdir / f'train-{var}/views.json').exists():
                out.append((f'{cid}-{var}', sdir / f'train-{var}', True))
        return out
    if (sdir / 'train/views.json').exists():
        return [(cid, sdir / 'train', bool(item.get('is_painted_views', True)))]
    return []

# --- ARM A1: Robust 3DGS (Direct Budgeted) ---
if 'robust-3dgs' in ARMS:
    print('\n========== ARM A1: ROBUST 3DGS (DIRECT BUDGETED) ==========', flush=True)
    for item in manifest:
        cid = item['id']
        sdir = stage_root / cid
        budget = int(item['target_budget'])
        for eval_id, tdir, freeze_p in expand_jobs(item):
            try:
                sub_out = out_root / f'{eval_id}-robust-3dgs'
                fit_dir = sub_out / 'fit'
                print(f'== A1 robust-3dgs -> {eval_id} (cap={budget}, freeze_poses={freeze_p}) ...', flush=True)
                npz_p, trep = TRS.train_robust(
                    tdir, fit_dir, mode='3dgs', steps=STEPS, cap=budget,
                    antialiased=True, bbox_crop=True, bilagrid=True, robust_loss='spotless',
                    freeze_poses=freeze_p, opacity_reg=0.004, scale_reg=0.004,
                    min_log_scale=-8.5, max_log_scale=-1.0, max_aniso=8.0,
                    firm=0.02, firm_from=0.65, init_face_share=0.25,
                )
                res = ES.evaluate_subject(
                    make_subj(item, eval_id, sdir), npz_p, sub_out,
                    label='robust-3dgs', render_size=RENDER_SIZE, run_critic=False, cpu_ok=False,
                )
                res['track_a_meta'] = trep
                (sub_out / 'benchmark_score.json').write_text(json.dumps(res, indent=2) + '\n')
                print(f'EVAL {eval_id} (robust-3dgs): heldout={res["heldout"]} geom={res["geometry_gt"]}', flush=True)
            except Exception as e:
                errors[f'A1:{eval_id}'] = traceback.format_exc()
                print(f'ERROR A1 {eval_id}: {e}', flush=True)

# --- ARM A2: True 2DGS (Direct Budgeted, analytic outward surfel normals!) ---
if 'true-2dgs' in ARMS:
    print('\n========== ARM A2: TRUE 2DGS (DIRECT BUDGETED) ==========', flush=True)
    for item in manifest:
        cid = item['id']
        sdir = stage_root / cid
        budget = int(item['target_budget'])
        for eval_id, tdir, freeze_p in expand_jobs(item):
            try:
                sub_out = out_root / f'{eval_id}-true-2dgs'
                fit_dir = sub_out / 'fit'
                print(f'== A2 true-2dgs -> {eval_id} (cap={budget}, freeze_poses={freeze_p}) ...', flush=True)
                npz_p, trep = TRS.train_robust(
                    tdir, fit_dir, mode='2dgs', steps=STEPS, cap=budget,
                    antialiased=False, bbox_crop=True, bilagrid=True, robust_loss='spotless',
                    freeze_poses=freeze_p, opacity_reg=0.004, scale_reg=0.004,
                    min_log_scale=-8.5, max_log_scale=-1.0, max_aniso=8.0,
                    firm=0.02, firm_from=0.65, dist_lambda=0.01, normal_lambda=0.05,
                    init_face_share=0.25,
                )
                res = ES.evaluate_subject(
                    make_subj(item, eval_id, sdir), npz_p, sub_out,
                    label='true-2dgs', render_size=RENDER_SIZE, run_critic=False, cpu_ok=False,
                )
                res['track_a_meta'] = trep
                (sub_out / 'benchmark_score.json').write_text(json.dumps(res, indent=2) + '\n')
                print(f'EVAL {eval_id} (true-2dgs): heldout={res["heldout"]} geom={res["geometry_gt"]}', flush=True)
            except Exception as e:
                errors[f'A2:{eval_id}'] = traceback.format_exc()
                print(f'ERROR A2 {eval_id}: {e}', flush=True)

# --- ARM A3: Dense 120k -> Second-Order PUP-3DGS Pruning + 2.5k Fine-Tune on Real Views ---
if 'pup-3dgs' in ARMS:
    print('\n========== ARM A3: PUP-3DGS SENSITIVITY PRUNING (120k -> BUDGET) ==========', flush=True)
    for item in manifest:
        cid = item['id']
        if cid not in PUP_SUBJ:
            continue
        sdir = stage_root / cid
        budget = int(item['target_budget'])
        jobs = [(f'{cid}-jittered', sdir / 'train-jittered', True)] if item['kind'] == 'synthetic' else expand_jobs(item)
        for eval_id, tdir, freeze_p in jobs:
            try:
                sub_out = out_root / f'{eval_id}-pup-3dgs'
                fit_dir = sub_out / 'fit'
                print(f'== A3 pup-3dgs -> {eval_id} (120k -> {budget} + 2.5k ft) ...', flush=True)
                npz_p, trep = TRS.train_robust(
                    tdir, fit_dir, mode='3dgs', steps=3500, cap=120000,
                    antialiased=True, bbox_crop=True, bilagrid=True, robust_loss='spotless',
                    freeze_poses=freeze_p, opacity_reg=0.004, scale_reg=0.004,
                    min_log_scale=-8.5, max_log_scale=-1.0, max_aniso=8.0,
                    firm=0.02, firm_from=0.65,
                    prune_to=budget, prune_steps=2500, face_boost=3.0, init_face_share=0.25,
                )
                res = ES.evaluate_subject(
                    make_subj(item, eval_id, sdir), npz_p, sub_out,
                    label='pup-3dgs', render_size=RENDER_SIZE, run_critic=False, cpu_ok=False,
                )
                res['track_a_meta'] = trep
                (sub_out / 'benchmark_score.json').write_text(json.dumps(res, indent=2) + '\n')
                print(f'EVAL {eval_id} (pup-3dgs): heldout={res["heldout"]} geom={res["geometry_gt"]}', flush=True)
            except Exception as e:
                errors[f'A3:{eval_id}'] = traceback.format_exc()
                print(f'ERROR A3 {eval_id}: {e}', flush=True)

# --- ARM A4: Track A + Difix3D+ Finalizer (on Robust-3DGS & True-2DGS for key subjects) ---
if 'difix-final' in ARMS:
    print('\n========== ARM A4: TRACK A + DIFIX3D+ FINALIZER ==========', flush=True)
    for item in manifest:
        cid = item['id']
        if cid not in PUP_SUBJ:
            continue
        sdir = stage_root / cid
        eval_id = f'{cid}-jittered' if item['kind'] == 'synthetic' else cid
        tdir = sdir / ('train-jittered' if item['kind'] == 'synthetic' else 'train')
        for base_arm in ('pup-3dgs', 'true-2dgs'):
            src_npz = out_root / f'{eval_id}-{base_arm}/fit/splat.npz'
            if not src_npz.exists() or not tdir.exists():
                continue
            try:
                sub_out = out_root / f'{eval_id}-{base_arm}-difix'
                print(f'== A4 {base_arm}+difix -> {eval_id} ...', flush=True)
                t0 = time.time()
                ref_npz = DX.run_full(
                    src_npz, tdir, sub_out / 'fit',
                    transform_path=None, portraits_dir=sdir / 'portraits',
                    size=512, steps=1500,
                )
                if base_arm == 'true-2dgs':
                    import numpy as np, torch
                    z = dict(np.load(ref_npz))
                    q_t = torch.from_numpy(z['quats']).float().cuda()
                    m_t = torch.from_numpy(z['means']).float().cuda()
                    cams = np.load(tdir / 'cameras.npz')['viewmats']
                    n_raw = TRS._quat_wxyz_to_normal_z(q_t)
                    n_out = TRS._orient_surfel_normals_outward(m_t, n_raw, torch.from_numpy(cams).float().cuda())
                    z['normals'] = n_out.cpu().numpy().astype(np.float32)
                    np.savez_compressed(ref_npz, **z)
                strip_p = sub_out / 'fit/difix_2d_strip.png'
                if strip_p.exists():
                    shutil.copy2(strip_p, sub_out / 'difix_2d_strip.png')
                res = ES.evaluate_subject(
                    make_subj(item, eval_id, sdir), ref_npz, sub_out,
                    label=f'{base_arm}+difix', render_size=RENDER_SIZE, run_critic=False, cpu_ok=False,
                )
                res['track_a_meta'] = {'base_arm': base_arm, 'difix_seconds': round(time.time() - t0, 1)}
                (sub_out / 'benchmark_score.json').write_text(json.dumps(res, indent=2) + '\n')
                print(f'EVAL {eval_id} ({base_arm}+difix): heldout={res["heldout"]} geom={res["geometry_gt"]}', flush=True)
            except Exception as e:
                errors[f'A4:{eval_id}:{base_arm}'] = traceback.format_exc()
                print(f'ERROR A4 {eval_id} {base_arm}: {e}', flush=True)

# --- Dynamic Dungeon-Torch Relighting Proofs & Orbit MP4s (Baseline vs Robust-3DGS vs True-2DGS) ---
if 'relight' in ARMS:
    print('\n========== DYNAMIC TORCH RELIGHTING PROOFS ==========', flush=True)
    rl_root = out_root / 'relight'
    rl_root.mkdir(parents=True, exist_ok=True)
    for item in manifest:
        cid = item['id']
        if cid not in RELIGHT_SUBJ:
            continue
        sdir = stage_root / cid
        eval_id = f'{cid}-jittered' if item['kind'] == 'synthetic' else cid
        tr_p = sdir / 'transform.json' if (sdir / 'transform.json').exists() else None
        candidates = []
        if item.get('baseline_file') and (sdir / item['baseline_file']).exists():
            bf = sdir / item['baseline_file']
            candidates.append(('baseline', bf, tr_p if bf.suffix != '.npz' else None))
        for arm in ('robust-3dgs', 'pup-3dgs', 'true-2dgs', 'true-2dgs-difix'):
            p_arm = out_root / f'{eval_id}-{arm}/fit/splat.npz'
            if p_arm.exists():
                candidates.append((arm, p_arm, None))
        for cname, apath, tp in candidates:
            try:
                stats = RP.generate_relight_proof(
                    apath, rl_root / f'{eval_id}-{cname}',
                    transform_path=tp, label=f'{eval_id} ({cname})',
                    size=448, make_mp4=(cid in ('454', 'npc-022', 'creature-015')), cpu_ok=False,
                )
                print(f'RELIGHT {eval_id} ({cname}): src={stats["normal_source"]} nn_med={stats["med_nn_deg"]}° mp4={bool(stats["torch_orbit_mp4"])}', flush=True)
            except Exception as e:
                errors[f'relight:{eval_id}:{cname}'] = traceback.format_exc()
                print(f'ERROR relight {eval_id} {cname}: {e}', flush=True)

if errors:
    err_f = out_root / 'track_a_errors.json'
    prev_e = json.loads(err_f.read_text()) if err_f.exists() else {}
    prev_e.update(errors)
    err_f.write_text(json.dumps(prev_e, indent=2) + '\n')
    print(f'ARM {list(ARMS)} ERRORS: {list(errors.keys())}', flush=True)
REMOTE_RUN

    # Pull completed arm outputs back immediately so nothing is ever lost on SSH timeout
    echo "== pulling outputs after arm '$CUR_ARM' -> $OUT_DIR/results"
    ssh -o BatchMode=yes "${SSH_OPTS[@]}" "$TARGET" \
        "tar czf - --exclude='difix_work' -C $RDIR/out ." \
        | tar xzf - -C "$OUT_DIR/results"
done

# 7) Release Colab immediately before local visual critic
if [ "$KEEP_ALIVE" != 1 ]; then
    echo "== releasing Colab $SESSION early before local visual critic"
    [ -n "$KA_PID" ] && kill "$KA_PID" 2>/dev/null || true
    KA_PID=""
    "$COLAB_BIN" stop -s "$SESSION" >> "$OUT_DIR/logs/colab.log" 2>&1 || true
    ssh "${SSH_OPTS[@]}" -O exit "$TARGET" >> "$OUT_DIR/logs/colab.log" 2>&1 || true
    KEEP_ALIVE=1
fi

# 8) Local Markdown summary
python3 - "$BENCH" "$OUT_DIR/results" <<'PY'
import sys
sys.path.insert(0, sys.argv[1])
import eval_splat as ES
print(ES.summarize_run(sys.argv[2]))
PY
echo "== Track A Colab run complete: $OUT_DIR/results/summary.md"
