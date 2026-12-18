#!/usr/bin/env bash
# run_bench.sh: One-command Colab L4 (default) / T4 fallback splat benchmark runner (#11889).
#
# Runs non-circular evaluation (gsplat-cuda + LPIPS + DINOv2 + exact synthetic-gt depth/normals)
# on Colab L4/T4, pulls results back locally, runs animated clip flicker + gemini-4-hydrogen (medium)
# visual critic locally (API keys never leave the local host), and auto-stops the Colab runtime on exit.
#
# Usage:
#   run_bench.sh --out OUT_DIR [--chars-root DIR] [--synthetic-root DIR]
#       [--mode baseline|train-eval] [--suite core|extended|all] [--subjects id1,id2]
#       [--gpu L4|T4] [--session bench-l4] [--label baseline]
#       [--size 768] [--critic] [--keep-alive]
#       [--train-args "--steps 6000 --cap 16000"]
set -euo pipefail

HERE=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
REPO="${ASSET_STUDIO_ROOT:-$(cd "$HERE/../../../../.." && pwd)}"
BENCH="$REPO/workers/py/gsplat_suite/bench"
COLAB_BIN="${COLAB_BIN:-$HOME/.local/bin/colab}"
SSH_KEY="${COLAB_SSH_KEY:-$HOME/.ssh/colab_ed25519}"

MODE="baseline"
SUITE="core"
GPU="L4"
SESSION="bench-l4"
LABEL="baseline"
OUT_DIR=""
CHARS_ROOT="${ASSET_STUDIO_CHARS_ROOT:-${DAGGER_CHAR_ROOT:-}}"
SYNTH_ROOT="$REPO/workspace/splat-bench/synthetic-gt"
SYNTH_GLB=""
SUBJECTS_CSV=""
RENDER_SIZE=768
RUN_CRITIC=0
KEEP_ALIVE=0
TRAIN_ARGS="--steps 6000 --cap 16000 --ring 0 --freeze-poses --opacity-reg 0"
SYNTH_STEPS=6000

while [ $# -gt 0 ]; do
    case "$1" in
        --mode) MODE="$2"; shift 2 ;;
        --suite) SUITE="$2"; shift 2 ;;
        --gpu) GPU="$2"; shift 2 ;;
        --session) SESSION="$2"; shift 2 ;;
        --label) LABEL="$2"; shift 2 ;;
        --out) OUT_DIR=$(realpath -m "$2"); shift 2 ;;
        --chars-root) CHARS_ROOT=$(realpath -m "$2"); shift 2 ;;
        --synthetic-root) SYNTH_ROOT=$(realpath -m "$2"); shift 2 ;;
        --synthetic-glb) SYNTH_GLB=$(realpath -m "$2"); shift 2 ;;
        --subjects) SUBJECTS_CSV="$2"; shift 2 ;;
        --size) RENDER_SIZE="$2"; shift 2 ;;
        --critic) RUN_CRITIC=1; shift ;;
        --keep-alive) KEEP_ALIVE=1; shift ;;
        --train-args) TRAIN_ARGS="$2"; shift 2 ;;
        --synth-steps) SYNTH_STEPS="$2"; shift 2 ;;
        -h|--help)
            sed -n '2,18p' "$0"
            exit 0
            ;;
        *) echo "run_bench.sh: unknown option $1" >&2; exit 2 ;;
    esac
done

[ -n "$OUT_DIR" ] || { echo "run_bench.sh: --out OUT_DIR is required" >&2; exit 2; }
mkdir -p "$OUT_DIR/logs" "$OUT_DIR/stage"

# Ensure synthetic-gt exists if selected
if [ -z "$SUBJECTS_CSV" ] || [[ ",$SUBJECTS_CSV," == *",synthetic-gt,"* ]]; then
    if [ ! -f "$SYNTH_ROOT/gt/clean/views.json" ]; then
        echo "== building synthetic-gt into $SYNTH_ROOT"
        PY_O3D="$REPO/.runtime/tools/splat-mesh/bin/python"
        [ -x "$PY_O3D" ] || PY_O3D=python3
        GLB_ARGS=(); [ -n "$SYNTH_GLB" ] && GLB_ARGS=(--glb "$SYNTH_GLB")
        "$PY_O3D" "$BENCH/build_synthetic_gt.py" "$SYNTH_ROOT" "${GLB_ARGS[@]}" --size 1024
    fi
fi

# 1) Build compact local staging bundles (only artifacts + held-out views + optional train sets)
echo "== staging benchmark inputs into $OUT_DIR/stage"
python3 - "$BENCH" "$SUITE" "$CHARS_ROOT" "$SYNTH_ROOT" "$SUBJECTS_CSV" "$MODE" "$OUT_DIR/stage" <<'PY'
import json, os, shutil, sys
from pathlib import Path

bench_dir, suite, chars_root, synth_root, subj_csv, mode, stage_root = sys.argv[1:8]
sys.path.insert(0, bench_dir)
import panel as P

_, subjects = P.load_panel(suite)
wanted = {s.strip() for s in subj_csv.split(',') if s.strip()} if subj_csv else None
stage = Path(stage_root)
manifest = []

def link_or_copy(src, dst):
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
        print(f'WARN: skipping missing subject {cid} ({subj["base_dir"]})', file=sys.stderr)
        continue
    sdir = stage / cid
    sdir.mkdir(parents=True, exist_ok=True)

    rec = {'id': cid, 'kind': subj['kind'], 'archetype': subj['archetype'], 'focus_notes': subj['focus_notes'],
           'target_budget': subj.get('target_budget', 16000), 'has_train': False, 'artifacts': []}

    # Stage portraits (front/back)
    for vk in ('front', 'back'):
        if vk in subj['portraits']:
            link_or_copy(subj['portraits'][vk], sdir / 'portraits' / f'{vk}.png')

    # Stage transform & surface json
    if subj['transform']:
        link_or_copy(subj['transform'], sdir / 'transform.json')
    if subj['surface_json']:
        link_or_copy(subj['surface_json'], sdir / 'surface.json')

    # Stage held-out evaluation views cleanly into sdir/heldout/
    sys.path.insert(0, bench_dir)
    import eval_splat as ES
    import numpy as np
    held = ES.collect_heldout_views(subj, max_views=12)
    if held:
        hdir = sdir / 'heldout'
        (hdir / 'images').mkdir(parents=True, exist_ok=True)
        vms, ks, views = [], [], []
        for idx, v in enumerate(held):
            link_or_copy(v['image_path'], hdir / 'images' / f'{idx:03d}.png')
            if v.get('depth_path'):
                link_or_copy(v['depth_path'], hdir / 'depth' / f'{idx:03d}.npy')
            if v.get('normal_path'):
                link_or_copy(v['normal_path'], hdir / 'normals' / f'{idx:03d}.npy')
            vms.append(v['viewmat'])
            ks.append(v['K'])
            views.append({'index': idx, 'name': v['name'], 'role': v['role'], 'background': v.get('background', [122, 122, 122])})
        np.savez_compressed(hdir / 'cameras.npz', viewmats=np.array(vms, np.float32), Ks=np.array(ks, np.float32))
        (hdir / 'views.json').write_text(json.dumps({'views': views}, indent=1) + '\n')

    # Stage synthetic-gt clean + jittered training data (always small & needed for synthetic baseline)
    if subj['kind'] == 'synthetic':
        for tag, src_d in (('clean', subj['pv_data']), ('jittered', subj['jittered_data'])):
            if src_d and (src_d / 'views.json').exists():
                dst_d = sdir / f'train-{tag}'
                if dst_d.exists():
                    shutil.rmtree(dst_d)
                shutil.copytree(src_d, dst_d, ignore=shutil.ignore_patterns('albedo', 'depth', 'normals'))
                rec['has_train'] = True
    elif mode == 'baseline':
        # Stage existing shipped baseline Gaussian splat artifact (.vsplat or .npz or POINTS .glb)
        art = subj['baseline_vsplat'] or subj['baseline_splat_npz'] or subj['baseline_glb']
        if art:
            dst_art = sdir / ('baseline' + art.suffix)
            link_or_copy(art, dst_art)
            rec['artifacts'].append({'label': 'baseline', 'file': dst_art.name})
    elif mode == 'train-eval' and subj['train_data']:
        dst_d = sdir / 'train'
        if dst_d.exists():
            shutil.rmtree(dst_d)
        shutil.copytree(subj['train_data'], dst_d, ignore=shutil.ignore_patterns('*.mp4'))
        rec['has_train'] = True

    manifest.append(rec)

(stage / 'manifest.json').write_text(json.dumps(manifest, indent=2) + '\n')
print(f'staged {len(manifest)} subjects: {[m["id"] for m in manifest]}')
PY

# 2) Connect to Colab L4 / T4 via ssh --proxy-mode with automatic ControlMaster + cleanup trap
CTRL_SOCK="$HOME/.ssh/cm-colab-bench-${SESSION}"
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

# Keepalive ping every 4 minutes so Colab never reclaims idle SSH session
( while sleep 240; do ssh -o BatchMode=yes "${SSH_OPTS[@]}" "$TARGET" true < /dev/null > /dev/null 2>&1 || true; done ) &
KA_PID=$!

# 3) Push benchmark code + staged inputs to Colab /workspace/asset-gpu/bench
RDIR="/workspace/asset-gpu/bench/run"
echo "== uploading benchmark tools & staged inputs to Colab ($SESSION)"
ssh -o BatchMode=yes "${SSH_OPTS[@]}" "$TARGET" "rm -rf $RDIR && mkdir -p $RDIR/code/bench $RDIR/code/gsplat $RDIR/code/painted $RDIR/code/scaffold $RDIR/stage $RDIR/out"
tar czf - -C "$REPO/workers/py/gsplat_suite" bench gsplat/train_loop_splat.py gsplat/vsplat_to_glb.py gsplat/make_skinned_vsplat.py gsplat/humanoid_splat_rig.py painted/painted_views.py scaffold/retarget_clip.py scaffold/score_outline.py \
    | ssh -o BatchMode=yes "${SSH_OPTS[@]}" "$TARGET" "tar xzf - --no-same-owner -C $RDIR/code"
tar czf - -C "$OUT_DIR/stage" . | ssh -o BatchMode=yes "${SSH_OPTS[@]}" "$TARGET" "tar xzf - --no-same-owner -C $RDIR/stage"

# 4) Execute GPU benchmark on Colab
echo "== running GPU benchmark (mode=$MODE, size=$RENDER_SIZE) on Colab $GPU"
ssh -o BatchMode=yes "${SSH_OPTS[@]}" "$TARGET" "RDIR=$RDIR MODE=$MODE LABEL='$LABEL' RENDER_SIZE=$RENDER_SIZE SYNTH_STEPS=$SYNTH_STEPS TRAIN_ARGS='$TRAIN_ARGS' /workspace/asset-gpu/venv/bin/python -u -" <<'PY' | tee "$OUT_DIR/logs/gpu_eval.log"
import json, os, shlex, subprocess, sys
from pathlib import Path

RDIR = Path(os.environ['RDIR'])
MODE = os.environ['MODE']
LABEL = os.environ['LABEL']
RENDER_SIZE = int(os.environ['RENDER_SIZE'])
SYNTH_STEPS = int(os.environ['SYNTH_STEPS'])
TRAIN_ARGS = shlex.split(os.environ.get('TRAIN_ARGS', ''))
PY = sys.executable

sys.path.insert(0, str(RDIR / 'code/bench'))
import eval_splat as ES

manifest = json.loads((RDIR / 'stage/manifest.json').read_text())
out_root = RDIR / 'out'

for item in manifest:
    cid = item['id']
    sdir = RDIR / 'stage' / cid
    subj = {
        'id': cid, 'kind': item['kind'], 'archetype': item['archetype'], 'focus_notes': item['focus_notes'],
        'transform': sdir / 'transform.json' if (sdir / 'transform.json').exists() else None,
        'surface_json': sdir / 'surface.json' if (sdir / 'surface.json').exists() else None,
        'check_data': sdir / 'heldout' if (sdir / 'heldout/views.json').exists() else None,
        'portraits': {k: sdir / 'portraits' / f'{k}.png' for k in ('front', 'back') if (sdir / 'portraits' / f'{k}.png').exists()},
        'clip_dirs': [],
    }

    if item['kind'] == 'synthetic':
        import numpy as np
        for variant in ('clean', 'jittered'):
            tdir = sdir / f'train-{variant}'
            if not tdir.exists():
                continue
            # Ensure init_points <= target_budget // 2 so MCMCStrategy actively densifies up to cap
            ip_path = tdir / 'init_points.npz'
            if ip_path.exists():
                ip = dict(np.load(ip_path))
                max_init = max(4000, item['target_budget'] // 2)
                if len(ip['points']) > max_init:
                    rng = np.random.default_rng(0)
                    sel = rng.choice(len(ip['points']), max_init, replace=False)
                    scale_sp = (len(ip['points']) / max_init) ** 0.5
                    np.savez_compressed(ip_path, points=ip['points'][sel], colors=ip['colors'][sel],
                                        spacing=float(ip['spacing']) * scale_sp)
            fit_out = out_root / f'{cid}-{variant}' / 'fit'
            cmd = [PY, '-u', str(RDIR / 'code/gsplat/train_loop_splat.py'), str(tdir), str(fit_out),
                   '--steps', str(SYNTH_STEPS), '--cap', str(item['target_budget']),
                   '--ring', '0', '--freeze-poses', '--opacity-reg', '0']
            print(f'== training {cid} ({variant}) ...', flush=True)
            subprocess.run(cmd, check=True)
            res = ES.evaluate_subject(
                {**subj, 'id': f'{cid}-{variant}'},
                fit_out / 'splat.npz',
                out_root / f'{cid}-{variant}',
                label=f'{LABEL}-{variant}',
                render_size=RENDER_SIZE,
                run_critic=False,
                cpu_ok=False,
            )
            print(f'EVAL {cid}-{variant}: heldout={res["heldout"]} geom={res["geometry_gt"]}', flush=True)
    elif MODE == 'baseline':
        for art in item['artifacts']:
            alabel = art['label']
            apath = sdir / art['file']
            sub_out = out_root / (cid if alabel == 'baseline' else f'{cid}-{alabel}')
            print(f'== evaluating {cid} ({alabel}) from {art["file"]} ...', flush=True)
            res = ES.evaluate_subject(
                subj, apath, sub_out,
                label=alabel if LABEL == 'baseline' else f'{LABEL}-{alabel}',
                render_size=RENDER_SIZE,
                run_critic=False,
                cpu_ok=False,
            )
            print(f'EVAL {cid} ({alabel}): heldout={res["heldout"]}', flush=True)
    elif MODE == 'train-eval' and (sdir / 'train').exists():
        fit_out = out_root / cid / 'fit'
        cmd = [PY, '-u', str(RDIR / 'code/gsplat/train_loop_splat.py'), str(sdir / 'train'), str(fit_out)] + TRAIN_ARGS
        print(f'== training {cid} ({LABEL}) ...', flush=True)
        subprocess.run(cmd, check=True)
        res = ES.evaluate_subject(
            subj, fit_out / 'splat.npz', out_root / cid,
            label=LABEL, render_size=RENDER_SIZE, run_critic=False, cpu_ok=False,
        )
        print(f'EVAL {cid} ({LABEL}): heldout={res["heldout"]}', flush=True)
PY

# 5) Pull results back locally (sheets + benchmark_score.json, skip large raw fit checkpoints unless needed)
echo "== pulling benchmark outputs back to $OUT_DIR/results"
mkdir -p "$OUT_DIR/results"
ssh -o BatchMode=yes "${SSH_OPTS[@]}" "$TARGET" "tar czf - --exclude='fit/ring' -C $RDIR/out ." | tar xzf - -C "$OUT_DIR/results"

# 6) Stop Colab BEFORE running local clip-flicker & gemini-4-hydrogen visual critic (saves compute units!)
if [ "$KEEP_ALIVE" != 1 ]; then
    echo "== releasing Colab $SESSION early before local visual critic"
    [ -n "$KA_PID" ] && kill "$KA_PID" 2>/dev/null || true
    KA_PID=""
    "$COLAB_BIN" stop -s "$SESSION" >> "$OUT_DIR/logs/colab.log" 2>&1 || true
    ssh "${SSH_OPTS[@]}" -O exit "$TARGET" >> "$OUT_DIR/logs/colab.log" 2>&1 || true
    KEEP_ALIVE=1  # already stopped
fi

# 7) Local clip stability + gemini-4-hydrogen (medium) visual critic + Markdown summary
echo "== finalizing clip flicker, visual critic (enabled=$RUN_CRITIC), and summary"
python3 - "$BENCH" "$SUITE" "$CHARS_ROOT" "$SYNTH_ROOT" "$OUT_DIR/results" "$RUN_CRITIC" <<'PY'
import json, sys
from pathlib import Path

bench_dir, suite, chars_root, synth_root, res_root, run_critic_s = sys.argv[1:7]
run_critic = run_critic_s == '1'
sys.path.insert(0, bench_dir)
import eval_splat as ES
import metrics as M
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

    # Local animated clip temporal stability (if clip renders exist locally)
    if subj and subj.get('clip_dirs') and not doc.get('clip_stability'):
        clip_rep = {}
        strip = None
        for cdir in subj['clip_dirs']:
            frames = sorted(list(cdir.glob('*.jpg')) + list(cdir.glob('*.png')))
            if len(frames) >= 3:
                clip_rep[cdir.name] = M.score_clip_sequence(frames)
                if strip is None:
                    strip = M.make_motion_strip(frames, sdir / f'motion_{cdir.name}.png')
        if clip_rep:
            doc['clip_stability'] = clip_rep
            if strip:
                doc.setdefault('sheets', {})['motion_strip'] = str(strip)

    # Local gemini-4-hydrogen (medium) perceptual visual critic
    sheet = sdir / 'critic_sheet.png'
    if run_critic and sheet.exists():
        refs = [p for k, p in (subj or {}).get('portraits', {}).items() if k in ('front', 'back') and p]
        print(f'== visual critic (gemini-4-hydrogen medium) -> {sid} ({doc.get("label")}) ...', flush=True)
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
echo "== benchmark complete: $OUT_DIR/results/summary.md"
