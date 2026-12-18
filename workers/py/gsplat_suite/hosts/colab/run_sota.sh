#!/usr/bin/env bash
# run_sota.sh: One-command Colab L4/T4 license-unlocked SOTA splat trial runner (#11892).
#
# Runs modular SOTA trials head-to-head against the #11889 benchmark baseline:
#   - mesh2gs     : Analytic tangent-aligned Mesh2GS (0-step + 1.5k refine on clean & jittered synthetic-gt)
#   - triposplat  : VAST-AI/TripoSplat (MIT) single-image feed-forward 3DGS (16k-pruned, 32k, 131k)
#   - difix3d     : NVIDIA Difix3D+ (nvidia/difix_ref, CVPR 2025 Oral) 2D cleanup + 3DGS distillation
#   - worldmirror : Tencent-Hunyuan WorldMirror 2.0 (tencent/HY-World-2.0) multi-view feed-forward 3DGS
#   - sharp       : apple/ml-sharp (AMLR) <1s single-image metric 3DGS
#
# Always auto-stops the Colab runtime on exit (and before local gemini-4-hydrogen medium visual critic!).
#
# Usage:
#   run_sota.sh --out OUT_DIR --trials mesh2gs,triposplat,difix3d
#       [--chars-root DIR] [--synthetic-root DIR] [--baseline-results DIR]
#       [--subjects id1,id2] [--difix-subjects synthetic-gt,454,npc-022,creature-015]
#       [--gpu L4|T4] [--session sota-l4] [--size 768] [--critic] [--keep-alive]
set -euo pipefail

HERE=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
REPO="${ASSET_STUDIO_ROOT:-$(cd "$HERE/../../../../.." && pwd)}"
BENCH="$REPO/workers/py/gsplat_suite/bench"
SOTA="$REPO/workers/py/gsplat_suite/sota"
COLAB_BIN="${COLAB_BIN:-$HOME/.local/bin/colab}"
SSH_KEY="${COLAB_SSH_KEY:-$HOME/.ssh/colab_ed25519}"

TRIALS="mesh2gs,triposplat,difix3d"
GPU="L4"
SESSION="sota-l4"
OUT_DIR=""
CHARS_ROOT="${ASSET_STUDIO_CHARS_ROOT:-${DAGGER_CHAR_ROOT:-}}"
SYNTH_ROOT="$REPO/workspace/splat-bench/synthetic-gt"
BASELINE_RES="$REPO/workspace/splat-bench/runs/baseline-2026-12-17/results"
SUBJECTS_CSV=""
REVAL_DIR=""
DIFIX_SUBJECTS="synthetic-gt,454,npc-022,creature-015"
WM_SUBJECTS="synthetic-gt,454,npc-022"
SHARP_SUBJECTS="454,npc-022,creature-015"
RENDER_SIZE=768
RUN_CRITIC=0
KEEP_ALIVE=0

while [ $# -gt 0 ]; do
    case "$1" in
        --trials) TRIALS="$2"; shift 2 ;;
        --gpu) GPU="$2"; shift 2 ;;
        --session) SESSION="$2"; shift 2 ;;
        --out) OUT_DIR=$(realpath -m "$2"); shift 2 ;;
        --chars-root) CHARS_ROOT=$(realpath -m "$2"); shift 2 ;;
        --synthetic-root) SYNTH_ROOT=$(realpath -m "$2"); shift 2 ;;
        --baseline-results) BASELINE_RES=$(realpath -m "$2"); shift 2 ;;
        --subjects) SUBJECTS_CSV="$2"; shift 2 ;;
        --reval-dir) REVAL_DIR=$(realpath -m "$2"); shift 2 ;;
        --difix-subjects) DIFIX_SUBJECTS="$2"; shift 2 ;;
        --wm-subjects) WM_SUBJECTS="$2"; shift 2 ;;
        --sharp-subjects) SHARP_SUBJECTS="$2"; shift 2 ;;
        --size) RENDER_SIZE="$2"; shift 2 ;;
        --critic) RUN_CRITIC=1; shift ;;
        --keep-alive) KEEP_ALIVE=1; shift ;;
        -h|--help) sed -n '2,20p' "$0"; exit 0 ;;
        *) echo "run_sota.sh: unknown option $1" >&2; exit 2 ;;
    esac
done

[ -n "$OUT_DIR" ] || { echo "run_sota.sh: --out OUT_DIR is required" >&2; exit 2; }
mkdir -p "$OUT_DIR/logs" "$OUT_DIR/stage" "$OUT_DIR/results"

has_trial() { [[ ",$TRIALS," == *",$1,"* ]]; }

# 1) Stage compact local inputs needed by the selected trials
echo "== staging SOTA trial inputs (trials=$TRIALS) into $OUT_DIR/stage"
python3 - "$BENCH" "$CHARS_ROOT" "$SYNTH_ROOT" "$BASELINE_RES" "$SUBJECTS_CSV" "$TRIALS" "$DIFIX_SUBJECTS" "$WM_SUBJECTS" "$OUT_DIR/stage" "$REVAL_DIR" <<'PY'
import json, shutil, sys
from pathlib import Path

bench_dir, chars_root, synth_root, base_res, subj_csv, trials_s, difix_s, wm_s, stage_root, reval_dir = sys.argv[1:11]
sys.path.insert(0, bench_dir)
sys.path.insert(0, str(Path(bench_dir).parent / 'sota'))
import eval_splat as ES
import numpy as np
import panel as P
import ply_io as PIO
import triposplat_eval as TE

trials = {t.strip() for t in trials_s.split(',') if t.strip()}
difix_wanted = {s.strip() for s in difix_s.split(',') if s.strip()}
wm_wanted = {s.strip() for s in wm_s.split(',') if s.strip()}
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
        'focus_notes': subj['focus_notes'], 'target_budget': subj.get('target_budget', 16000),
    }

    for vk in ('front', 'back', 'left', 'right'):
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

    # Mesh2GS needs scaffold.glb + synthetic clean/jittered train datasets
    if subj['kind'] == 'synthetic':
        scaf = subj['base_dir'] / '02-guide/scaffold/scaffold.glb'
        if scaf.exists() and 'mesh2gs' in trials:
            copy_f(scaf, sdir / 'scaffold.glb')
        need_train = bool({'mesh2gs', 'difix3d', 'worldmirror'} & trials)
        if need_train:
            for tag, src_d in (('clean', subj['pv_data']), ('jittered', subj['jittered_data'])):
                if src_d and (src_d / 'views.json').exists():
                    dst_d = sdir / f'train-{tag}'
                    if dst_d.exists():
                        shutil.rmtree(dst_d)
                    shutil.copytree(src_d, dst_d, ignore=shutil.ignore_patterns('albedo', 'depth', 'normals'))
        # Stage baseline synthetic-gt-jittered splat.npz (and optional mesh2gs-refine-jittered) for Difix3D+
        if 'difix3d' in trials and cid in difix_wanted and base_root:
            for cand in (
                base_root / 'synthetic-gt-jittered/fit/splat.npz',
                base_root.parent.parent / 'parahuman-gt-baseline-2026-12-17/results/synthetic-gt-jittered/fit/splat.npz',
            ):
                if cand.exists():
                    copy_f(cand, sdir / 'baseline-jittered.npz')
                    rec['baseline_jittered'] = 'baseline-jittered.npz'
                    break
            if reval_dir:
                m2g_jit = Path(reval_dir) / 'synthetic-gt-jittered-mesh2gs-refine/fit/splat.npz'
                if m2g_jit.exists():
                    copy_f(m2g_jit, sdir / 'mesh2gs-jittered.npz')
                    rec['mesh2gs_jittered'] = 'mesh2gs-jittered.npz'
    else:
        need_difix = ('difix3d' in trials and cid in difix_wanted)
        need_wm = ('worldmirror' in trials and cid in wm_wanted)
        if need_difix:
            art = subj['baseline_vsplat'] or subj['baseline_splat_npz'] or subj['baseline_glb']
            if art:
                copy_f(art, sdir / ('baseline' + art.suffix))
                rec['baseline_file'] = 'baseline' + art.suffix
        if (need_difix or need_wm) and subj['train_data'] and (subj['train_data'] / 'views.json').exists():
            # Stage compact subset of training views (downscaled to 768 max if huge) so upload stays fast!
            td = subj['train_data']
            dst_d = sdir / 'train'
            if dst_d.exists():
                shutil.rmtree(dst_d)
            (dst_d / 'images').mkdir(parents=True, exist_ok=True)
            meta = json.loads((td / 'views.json').read_text())
            cams = np.load(td / 'cameras.npz')
            files = sorted((td / 'images').iterdir(), key=lambda f: (len(f.name), f.name))
            # Keep all anchors + up to 24 evenly spaced ring frames (enough for Difix3D+ & WorldMirror!)
            keep_idx = [i for i, v in enumerate(meta['views']) if v.get('role') == 'anchor']
            rings = [i for i, v in enumerate(meta['views']) if v.get('role') == 'ring']
            if rings:
                sel = np.linspace(0, len(rings) - 1, min(24, len(rings))).round().astype(int)
                keep_idx += [rings[k] for k in sel]
            keep_idx = sorted(set(keep_idx))
            from PIL import Image
            new_vms, new_ks, new_views = [], [], []
            for ni, oi in enumerate(keep_idx):
                im = Image.open(files[oi]).convert('RGBA')
                ow, oh = im.size
                tsz = min(768, ow)
                if ow != tsz or oh != tsz:
                    im = im.resize((tsz, tsz), Image.Resampling.LANCZOS)
                im.save(dst_d / 'images' / f'{ni:03d}.png')
                K = cams['Ks'][oi].astype(np.float32).copy()
                K[0, :] *= tsz / ow
                K[1, :] *= tsz / oh
                new_vms.append(cams['viewmats'][oi])
                new_ks.append(K)
                vcopy = dict(meta['views'][oi])
                vcopy['index'] = ni
                new_views.append(vcopy)
            np.savez_compressed(dst_d / 'cameras.npz', viewmats=np.array(new_vms, np.float32), Ks=np.array(new_ks, np.float32))
            (dst_d / 'views.json').write_text(json.dumps({'size': tsz, 'views': new_views}, indent=1) + '\n')

    # Optional re-orientation & staging of prior TripoSplat .npz outputs into exact bake frame (+Y up, +Z front)
    if 'triposplat-reval' in trials and reval_dir:
        reval_items = []
        for sub in sorted(Path(reval_dir).glob(f'{cid}-triposplat-*')):
            sf = sub / 'benchmark_score.json'
            nf = sub / 'splat.npz'
            if not (sf.exists() and nf.exists()):
                continue
            doc = json.loads(sf.read_text())
            meta_s = doc.get('sota_meta') or {}
            old_o = meta_s.get('orientation', 'opencv_ydown_yaw270')
            R_old = TE.orient_matrix_from_name(old_o)
            R_fix = TE.TRIPOSPLAT_TO_BAKE_R @ R_old.T
            sp = ES.load_renderable_splat(nf)
            sp_fix = PIO.normalize_unit_height(PIO.transform_splat(sp, R_fix))
            dst_npz = sdir / 'reval' / f'{sub.name}.npz'
            PIO.save_splat_npz(sp_fix, dst_npz)
            reval_items.append({
                'name': sub.name, 'label': doc.get('label', sub.name),
                'file': f'reval/{sub.name}.npz', 'sota_meta': {**meta_s, 'orientation': 'opencv_ydown_yaw270'},
            })
        if reval_items:
            rec['reval_items'] = reval_items

    # Optional pre-baked upright TripoSplat .npz for tripo-difix portrait-only hybrid
    if 'tripo-difix' in trials and reval_dir:
        for cand_tag in ('triposplat-128k', 'triposplat-32k'):
            nf = Path(reval_dir) / f'{cid}-{cand_tag}' / 'splat.npz'
            if nf.exists():
                copy_f(nf, sdir / 'triposplat_init.npz')
                rec['triposplat_init'] = 'triposplat_init.npz'
                rec['triposplat_src'] = cand_tag
                break

    manifest.append(rec)

(stage / 'manifest.json').write_text(json.dumps(manifest, indent=2) + '\n')
print(f'staged {len(manifest)} subjects: {[m["id"] for m in manifest]}')
PY

# 2) Provision Colab L4/T4 with ControlMaster + guaranteed auto-stop trap
CTRL_SOCK="$HOME/.ssh/cm-colab-sota-${SESSION}"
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
RDIR="/workspace/asset-gpu/sota-run"
echo "== uploading code & staged inputs to Colab ($SESSION)"
ssh -o BatchMode=yes "${SSH_OPTS[@]}" "$TARGET" "rm -rf $RDIR && mkdir -p $RDIR/code/bench $RDIR/code/sota $RDIR/code/gsplat $RDIR/code/painted $RDIR/code/scaffold $RDIR/stage $RDIR/out"
tar czf - -C "$REPO/workers/py/gsplat_suite" bench sota gsplat/train_loop_splat.py gsplat/vsplat_to_glb.py gsplat/make_skinned_vsplat.py gsplat/humanoid_splat_rig.py painted/painted_views.py scaffold/score_outline.py \
    | ssh -o BatchMode=yes "${SSH_OPTS[@]}" "$TARGET" "tar xzf - --no-same-owner -C $RDIR/code"
tar czf - -C "$OUT_DIR/stage" . | ssh -o BatchMode=yes "${SSH_OPTS[@]}" "$TARGET" "tar xzf - --no-same-owner -C $RDIR/stage"

# 4) Install selected SOTA model repos & weights on Colab (using uv + isolated packages where needed)
echo "== installing selected SOTA dependencies on Colab ($TRIALS)"
ssh -o BatchMode=yes "${SSH_OPTS[@]}" "$TARGET" "TRIALS='$TRIALS' bash -s" <<'REMOTE_SETUP' 2>&1 | tee "$OUT_DIR/logs/sota_setup.log"
set -euo pipefail
export PATH="$HOME/.local/bin:/workspace/asset-gpu/venv/bin:$PATH"
export UV_HTTP_TIMEOUT=600
PY="/workspace/asset-gpu/venv/bin/python"
ROOT="/workspace/asset-gpu"
has() { [[ ",$TRIALS," == *",$1,"* ]]; }

uv pip install -q --python "$PY" huggingface_hub safetensors tqdm einops requests psutil regex importlib-metadata

if has triposplat; then
    (
        echo "== setup TripoSplat"
        [ -d "$ROOT/TripoSplat" ] || git clone --depth 1 https://github.com/VAST-AI-Research/TripoSplat.git "$ROOT/TripoSplat"
        mkdir -p "$ROOT/cache/triposplat"
        "$PY" -c "from huggingface_hub import snapshot_download; snapshot_download('VAST-AI/TripoSplat', local_dir='$ROOT/cache/triposplat', ignore_patterns=['*.md', '*.webp', 'static/*', '*vae_encoder*'])"
        echo "TripoSplat weights ready"
    ) || echo "WARN: TripoSplat setup failed"
fi

if has difix3d || has tripo-difix; then
    (
        echo "== setup Difix3D+ (isolated diffusers==0.25.1 side-packages)"
        [ -d "$ROOT/Difix3D" ] || git clone --depth 1 https://github.com/nv-tlabs/Difix3D.git "$ROOT/Difix3D"
        rm -rf "$ROOT/difix_pkgs" && mkdir -p "$ROOT/difix_pkgs"
        uv pip install -q --python "$PY" --no-deps --target "$ROOT/difix_pkgs" \
            diffusers==0.25.1 peft==0.9.0 transformers==4.38.0 huggingface-hub==0.25.1 \
            accelerate==0.28.0 tokenizers==0.15.2
        PYTHONPATH="$ROOT/difix_pkgs:$ROOT/Difix3D/src" "$PY" -c "import diffusers, peft, transformers; from pipeline_difix import DifixPipeline; print('Difix3D+ import OK:', diffusers.__version__, peft.__version__, transformers.__version__)"
    ) || echo "WARN: Difix3D+ setup failed"
fi

if has sharp; then
    (
        echo "== setup apple/ml-sharp"
        [ -d "$ROOT/ml-sharp" ] || git clone --depth 1 https://github.com/apple/ml-sharp.git "$ROOT/ml-sharp"
        uv pip install -q --python "$PY" click imageio imageio-ffmpeg plyfile matplotlib pillow-heif
        uv pip install -q --python "$PY" --no-deps -e "$ROOT/ml-sharp"
        /workspace/asset-gpu/venv/bin/sharp --help | head -n 5
    ) || echo "WARN: apple/ml-sharp setup failed"
fi

if has worldmirror; then
    (
        echo "== setup WorldMirror 2.0 (HY-World-2.0)"
        [ -d "$ROOT/HY-World-2.0" ] || git clone --depth 1 https://github.com/Tencent-Hunyuan/HY-World-2.0.git "$ROOT/HY-World-2.0"
        uv pip install -q --python "$PY" omegaconf kornia easydict plyfile opencv-python-headless scikit-image loguru imageio trimesh matplotlib
        "$PY" -c "import sys; sys.path.insert(0, '$RDIR/code/sota'); import worldmirror_eval as W; W._install_flash_attn_sdpa_shim(); sys.path.insert(0, '$ROOT/HY-World-2.0'); from hyworld2.worldrecon.pipeline import WorldMirrorPipeline; print('WorldMirror import OK (SDPA shim)')"
    ) || echo "WARN: WorldMirror setup failed"
fi
echo "SOTA setup complete"
REMOTE_SETUP

# 5) Run selected SOTA trials on GPU (fault-isolated per trial so completed trials always return cleanly)
echo "== running SOTA GPU trials ($TRIALS) on Colab $GPU"
ssh -o BatchMode=yes "${SSH_OPTS[@]}" "$TARGET" \
    "RDIR=$RDIR TRIALS='$TRIALS' DIFIX_SUBJECTS='$DIFIX_SUBJECTS' WM_SUBJECTS='$WM_SUBJECTS' SHARP_SUBJECTS='$SHARP_SUBJECTS' RENDER_SIZE=$RENDER_SIZE /workspace/asset-gpu/venv/bin/python -u -" <<'REMOTE_RUN' | tee "$OUT_DIR/logs/sota_run.log"
import json, os, subprocess, sys, time, traceback
from pathlib import Path

RDIR = Path(os.environ['RDIR'])
TRIALS = {t.strip() for t in os.environ['TRIALS'].split(',') if t.strip()}
DIFIX_SUBJ = {s.strip() for s in os.environ['DIFIX_SUBJECTS'].split(',') if s.strip()}
WM_SUBJ = os.environ['WM_SUBJECTS']
SHARP_SUBJ = os.environ['SHARP_SUBJECTS']
RENDER_SIZE = int(os.environ['RENDER_SIZE'])
PY = sys.executable

sys.path.insert(0, str(RDIR / 'code/bench'))
sys.path.insert(0, str(RDIR / 'code/sota'))
import eval_splat as ES
import mesh2gs as M2G
import difix_distill as DX
import ply_io as PIO
import tripo_difix_hybrid as TDH

manifest = json.loads((RDIR / 'stage/manifest.json').read_text())
out_root = RDIR / 'out'
stage_root = RDIR / 'stage'
errors = {}

# --- Trial S3: Analytic Mesh2GS (0-step + 1.5k refine on synthetic-gt clean & jittered) ---
if 'mesh2gs' in TRIALS:
    print('\n========== TRIAL S3: ANALYTIC MESH2GS ==========', flush=True)
    try:
        for item in manifest:
            if item['kind'] != 'synthetic':
                continue
            cid = item['id']
            sdir = stage_root / cid
            glb = sdir / 'scaffold.glb'
            if not glb.exists():
                print(f'WARN: missing scaffold.glb for {cid}', flush=True)
                continue
            subj = {
                'id': cid, 'kind': 'synthetic', 'archetype': item['archetype'], 'focus_notes': item['focus_notes'],
                'transform': sdir / 'transform.json' if (sdir / 'transform.json').exists() else None, 'surface_json': None,
                'check_data': sdir / 'heldout' if (sdir / 'heldout/views.json').exists() else None,
                'portraits': {k: sdir / 'portraits' / f'{k}.png' for k in ('front', 'back') if (sdir / 'portraits' / f'{k}.png').exists()},
                'clip_dirs': [],
            }

            # S3a: 0-step pure analytic Mesh2GS (16k, 25% face share)
            t0 = time.time()
            sp0, meta0 = M2G.build_analytic_mesh2gs(glb, transform_path=sdir / 'transform.json', budget=16000, face_share=0.25)
            init_s = time.time() - t0
            out_0 = out_root / f'{cid}-mesh2gs-0step'
            npz_0 = PIO.save_splat_npz(sp0, out_0 / 'splat.npz')
            res0 = ES.evaluate_subject(
                {**subj, 'id': f'{cid}-clean'}, npz_0, out_0,
                label='mesh2gs-0step-16k', render_size=RENDER_SIZE, run_critic=False, cpu_ok=False,
            )
            res0['sota_meta'] = {**meta0, 'init_seconds': round(init_s, 2)}
            (out_0 / 'benchmark_score.json').write_text(json.dumps(res0, indent=2) + '\n')
            print(f'EVAL {cid} (mesh2gs-0step-16k): heldout={res0["heldout"]} geom={res0["geometry_gt"]}', flush=True)

            # S3b: Mesh2GS + 1.5k-step surface-preserving refinement on BOTH clean and jittered!
            for variant in ('clean', 'jittered'):
                tdir = sdir / f'train-{variant}'
                if not tdir.exists():
                    continue
                out_v = out_root / f'{cid}-{variant}-mesh2gs-refine'
                fit_dir = out_v / 'fit'
                ref_npz = M2G.refine_from_splat(npz_0, tdir, fit_dir, steps=1500, flat_reg=0.05)
                res_v = ES.evaluate_subject(
                    {**subj, 'id': f'{cid}-{variant}'}, ref_npz, out_v,
                    label=f'mesh2gs-refine-{variant}', render_size=RENDER_SIZE, run_critic=False, cpu_ok=False,
                )
                res_v['sota_meta'] = {**meta0, 'variant': variant, 'refine_steps': 1500}
                (out_v / 'benchmark_score.json').write_text(json.dumps(res_v, indent=2) + '\n')
                print(f'EVAL {cid}-{variant} (mesh2gs-refine): heldout={res_v["heldout"]} geom={res_v["geometry_gt"]}', flush=True)
    except Exception as e:
        errors['mesh2gs'] = traceback.format_exc()
        print(f'ERROR mesh2gs: {e}\n{errors["mesh2gs"]}', flush=True)

# --- Trial S1: VAST-AI/TripoSplat ---
if 'triposplat' in TRIALS:
    print('\n========== TRIAL S1: VAST-AI/TRIPOSPLAT ==========', flush=True)
    try:
        subprocess.run([
            PY, '-u', str(RDIR / 'code/sota/triposplat_eval.py'),
            str(stage_root / 'manifest.json'), str(out_root),
            '--repo', '/workspace/asset-gpu/TripoSplat',
            '--ckpts', '/workspace/asset-gpu/cache/triposplat',
            '--steps', '25', '--size', str(RENDER_SIZE),
        ], check=True)
    except Exception as e:
        errors['triposplat'] = traceback.format_exc()
        print(f'ERROR triposplat: {e}\n{errors["triposplat"]}', flush=True)

# --- Fast Re-Evaluation of Pre-Baked TripoSplat .npz with Exact Orientation ---
if 'triposplat-reval' in TRIALS:
    print('\n========== RE-EVALUATING TRIPOSPLAT (EXACT ORIENTATION) ==========', flush=True)
    try:
        for item in manifest:
            cid = item['id']
            sdir = stage_root / cid
            subj = {
                'id': cid, 'kind': item['kind'], 'archetype': item['archetype'], 'focus_notes': item['focus_notes'],
                'transform': sdir / 'transform.json' if (sdir / 'transform.json').exists() else None, 'surface_json': None,
                'check_data': sdir / 'heldout' if (sdir / 'heldout/views.json').exists() else None,
                'portraits': {k: sdir / 'portraits' / f'{k}.png' for k in ('front', 'back') if (sdir / 'portraits' / f'{k}.png').exists()},
                'clip_dirs': [],
            }
            for rv in item.get('reval_items', []):
                sub_out = out_root / rv['name']
                sub_out.mkdir(parents=True, exist_ok=True)
                import shutil
                npz_dst = sub_out / 'splat.npz'
                shutil.copy2(sdir / rv['file'], npz_dst)
                res = ES.evaluate_subject(
                    subj, npz_dst, sub_out,
                    label=rv['label'], render_size=RENDER_SIZE, run_critic=False, cpu_ok=False,
                )
                res['sota_meta'] = rv.get('sota_meta', {})
                (sub_out / 'benchmark_score.json').write_text(json.dumps(res, indent=2) + '\n')
                print(f'EVAL {rv["name"]}: heldout={res["heldout"]} geom={res["geometry_gt"]}', flush=True)
    except Exception as e:
        errors['triposplat-reval'] = traceback.format_exc()
        print(f'ERROR triposplat-reval: {e}\n{errors["triposplat-reval"]}', flush=True)

# --- Trial S2: NVIDIA Difix3D+ (nvidia/difix_ref) 2D cleanup + 3D distillation ---
if 'difix3d' in TRIALS:
    print('\n========== TRIAL S2: NVIDIA DIFIX3D+ ==========', flush=True)
    try:
        for item in manifest:
            cid = item['id']
            if cid not in DIFIX_SUBJ:
                continue
            sdir = stage_root / cid
            jobs = []
            if item['kind'] == 'synthetic':
                if item.get('mesh2gs_jittered'):
                    jobs.append((f'{cid}-jittered-mesh2gs', sdir / item['mesh2gs_jittered'], sdir / 'train-jittered', None, 'mesh2gs+difix3d'))
                elif item.get('baseline_jittered'):
                    jobs.append((f'{cid}-jittered', sdir / item['baseline_jittered'], sdir / 'train-jittered', None, 'difix3d-distill'))
            else:
                if item.get('baseline_file'):
                    tr_p = sdir / 'transform.json' if (sdir / 'transform.json').exists() else None
                    jobs.append((cid, sdir / item['baseline_file'], sdir / 'train', tr_p, 'difix3d-distill'))

            for eval_id, art, tdir, tr_p, lbl in jobs:
                if not art or not art.exists() or not tdir.exists():
                    print(f'WARN: skipping Difix3D+ for {eval_id} (art={art}, train={tdir})', flush=True)
                    continue
                out_dx = out_root / f'{eval_id}-difix3d'
                print(f'== Difix3D+ on {eval_id} from {art.name} ...', flush=True)
                t0 = time.time()
                ref_npz = DX.run_full(
                    art, tdir, out_dx / 'fit',
                    transform_path=tr_p,
                    portraits_dir=sdir / 'portraits',
                    size=512,
                    steps=1500,
                )
                strip_p = out_dx / 'fit/difix_2d_strip.png'
                if strip_p.exists():
                    import shutil
                    shutil.copy2(strip_p, out_dx / 'difix_2d_strip.png')

                subj = {
                    'id': eval_id, 'kind': item['kind'], 'archetype': item['archetype'], 'focus_notes': item['focus_notes'],
                    'transform': sdir / 'transform.json' if (sdir / 'transform.json').exists() else None, 'surface_json': None,
                    'check_data': sdir / 'heldout' if (sdir / 'heldout/views.json').exists() else None,
                    'portraits': {k: sdir / 'portraits' / f'{k}.png' for k in ('front', 'back') if (sdir / 'portraits' / f'{k}.png').exists()},
                    'clip_dirs': [],
                }
                res_dx = ES.evaluate_subject(
                    subj, ref_npz, out_dx,
                    label=lbl, render_size=RENDER_SIZE, run_critic=False, cpu_ok=False,
                )
                res_dx['sota_meta'] = {
                    'method': 'Difix3D+', 'model': 'nvidia/difix_ref',
                    'total_seconds': round(time.time() - t0, 2), 'distill_steps': 1500,
                }
                if (out_dx / 'difix_2d_strip.png').exists():
                    res_dx['sheets']['difix_2d_strip'] = str(out_dx / 'difix_2d_strip.png')
                (out_dx / 'benchmark_score.json').write_text(json.dumps(res_dx, indent=2) + '\n')
                print(f'EVAL {eval_id} ({lbl}): heldout={res_dx["heldout"]} geom={res_dx["geometry_gt"]}', flush=True)
    except Exception as e:
        errors['difix3d'] = traceback.format_exc()
        print(f'ERROR difix3d: {e}\n{errors["difix3d"]}', flush=True)

# --- Trial S5: apple/ml-sharp (super fast <1s/image) ---
if 'sharp' in TRIALS:
    print('\n========== TRIAL S5: APPLE/ML-SHARP ==========', flush=True)
    try:
        subprocess.run([
            PY, '-u', str(RDIR / 'code/sota/worldmirror_eval.py'), 'sharp',
            str(stage_root / 'manifest.json'), str(out_root),
            '--sharp-bin', '/workspace/asset-gpu/venv/bin/sharp',
            '--size', str(RENDER_SIZE), '--subjects', SHARP_SUBJ,
        ], check=True)
    except Exception as e:
        errors['sharp'] = traceback.format_exc()
        print(f'ERROR sharp: {e}\n{errors["sharp"]}', flush=True)

# --- Trial S4: WorldMirror 2.0 ---
if 'worldmirror' in TRIALS:
    print('\n========== TRIAL S4: WORLDMIRROR 2.0 ==========', flush=True)
    try:
        subprocess.run([
            PY, '-u', str(RDIR / 'code/sota/worldmirror_eval.py'), 'worldmirror',
            str(stage_root / 'manifest.json'), str(out_root),
            '--repo', '/workspace/asset-gpu/HY-World-2.0',
            '--max-views', '16', '--target-size', '518',
            '--size', str(RENDER_SIZE), '--subjects', WM_SUBJ,
        ], check=True)
    except Exception as e:
        errors['worldmirror'] = traceback.format_exc()
        print(f'ERROR worldmirror: {e}\n{errors["worldmirror"]}', flush=True)

# --- Trial S6: TripoSplat + Iterative Difix3D+ Portrait-Only Hybrid ---
if 'tripo-difix' in TRIALS:
    print('\n========== TRIAL S6: TRIPOSPLAT + ITERATIVE DIFIX3D+ HYBRID ==========', flush=True)
    try:
        for item in manifest:
            cid = item['id']
            sdir = stage_root / cid
            init_f = sdir / item['triposplat_init'] if item.get('triposplat_init') else None
            if not init_f or not init_f.exists():
                print(f'WARN: skipping tripo-difix for {cid} (missing triposplat_init.npz)', flush=True)
                continue
            budget = max(24000, int(item.get('target_budget', 24000)))
            out_hyb = out_root / f'{cid}-tripo-difix-hybrid'
            print(f'== TripoSplat+Difix3D+ hybrid on {cid} (src={item.get("triposplat_src")}, budget={budget}) ...', flush=True)
            ref_npz, hmeta = TDH.run_hybrid(
                init_f, sdir / 'portraits', out_hyb / 'fit',
                budget=budget, min_head_splats=4500, passes=2, size=512,
            )
            import shutil
            for p_i in (1, 2):
                sp_img = out_hyb / f'fit/hybrid_pass{p_i}_2d_strip.png'
                if sp_img.exists():
                    shutil.copy2(sp_img, out_hyb / f'hybrid_pass{p_i}_2d_strip.png')

            subj = {
                'id': cid, 'kind': item['kind'], 'archetype': item['archetype'], 'focus_notes': item['focus_notes'],
                'transform': sdir / 'transform.json' if (sdir / 'transform.json').exists() else None, 'surface_json': None,
                'check_data': sdir / 'heldout' if (sdir / 'heldout/views.json').exists() else None,
                'portraits': {k: sdir / 'portraits' / f'{k}.png' for k in ('front', 'back') if (sdir / 'portraits' / f'{k}.png').exists()},
                'clip_dirs': [],
            }
            res_h = ES.evaluate_subject(
                subj, ref_npz, out_hyb,
                label=f'tripo-difix-{budget // 1000}k', render_size=RENDER_SIZE, run_critic=False, cpu_ok=False,
            )
            res_h['sota_meta'] = {**hmeta, 'triposplat_src': item.get('triposplat_src')}
            for p_i in (1, 2):
                if (out_hyb / f'hybrid_pass{p_i}_2d_strip.png').exists():
                    res_h['sheets'][f'hybrid_pass{p_i}_2d_strip'] = str(out_hyb / f'hybrid_pass{p_i}_2d_strip.png')
            (out_hyb / 'benchmark_score.json').write_text(json.dumps(res_h, indent=2) + '\n')
            print(f'EVAL {cid} (tripo-difix-hybrid): heldout={res_h["heldout"]} meta={hmeta}', flush=True)
    except Exception as e:
        errors['tripo-difix'] = traceback.format_exc()
        print(f'ERROR tripo-difix: {e}\n{errors["tripo-difix"]}', flush=True)

if errors:
    (out_root / 'trial_errors.json').write_text(json.dumps(errors, indent=2) + '\n')
    print(f'COMPLETED WITH PARTIAL ERRORS in: {list(errors.keys())}', flush=True)
REMOTE_RUN

# 6) Pull outputs back locally (skip giant raw .ply / _work caches to keep download fast; keep splat.npz & sheets!)
echo "== pulling SOTA trial outputs back to $OUT_DIR/results"
ssh -o BatchMode=yes "${SSH_OPTS[@]}" "$TARGET" \
    "tar czf - --exclude='_raw' --exclude='_work' --exclude='difix_work' --exclude='hybrid_work' -C $RDIR/out ." \
    | tar xzf - -C "$OUT_DIR/results"

# 7) Release Colab early BEFORE running local gemini-4-hydrogen visual critic
if [ "$KEEP_ALIVE" != 1 ]; then
    echo "== releasing Colab $SESSION early before local visual critic"
    [ -n "$KA_PID" ] && kill "$KA_PID" 2>/dev/null || true
    KA_PID=""
    "$COLAB_BIN" stop -s "$SESSION" >> "$OUT_DIR/logs/colab.log" 2>&1 || true
    ssh "${SSH_OPTS[@]}" -O exit "$TARGET" >> "$OUT_DIR/logs/colab.log" 2>&1 || true
    KEEP_ALIVE=1
fi

# 8) Optional local visual critic + Markdown summary
echo "== summarizing SOTA run (critic=$RUN_CRITIC)"
python3 - "$BENCH" "$CHARS_ROOT" "$SYNTH_ROOT" "$OUT_DIR/results" "$RUN_CRITIC" <<'PY'
import json, sys
from pathlib import Path

bench_dir, chars_root, synth_root, res_root, run_critic_s = sys.argv[1:6]
run_critic = run_critic_s == '1'
sys.path.insert(0, bench_dir)
import eval_splat as ES
import panel as P
import visual_critic as VC

_, subjects = P.load_panel('all')
by_id = {}
for s in subjects:
    try:
        by_id[s['id']] = P.resolve_subject(s, chars_root or None, synth_root or None)
    except ValueError:
        pass

for score_file in sorted(Path(res_root).glob('*/benchmark_score.json')):
    doc = json.loads(score_file.read_text())
    sid = doc['subject_id']
    base_sid = 'synthetic-gt' if sid.startswith('synthetic-gt') else sid
    subj = by_id.get(base_sid)
    sdir = score_file.parent
    sheet = sdir / 'critic_sheet.png'
    if run_critic and sheet.exists():
        refs = [p for k, p in (subj or {}).get('portraits', {}).items() if k in ('front', 'back') and p]
        print(f'== visual critic (gemini-4-hydrogen medium) -> {sdir.name} ...', flush=True)
        doc['visual_critic'] = VC.score_candidate(
            sheet, sid,
            archetype=(subj or {}).get('archetype', doc.get('archetype', '')),
            focus_notes=(subj or {}).get('focus_notes', ''),
            ref_paths=refs,
        )
        score_file.write_text(json.dumps(doc, indent=2) + '\n')

md = ES.summarize_run(res_root)
print(md)
PY
echo "== SOTA run complete: $OUT_DIR/results/summary.md"
