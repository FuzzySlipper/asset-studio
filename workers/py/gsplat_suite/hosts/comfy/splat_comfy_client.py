#!/usr/bin/env python3
"""Submit one splat bake stage to a ComfyUI queue and wait for it (stdlib only).

  splat_comfy_client.py --comfy http://192.168.1.24:8188 --work-dir BATCH/ID stage r0
  splat_comfy_client.py --comfy URL --work-dir BATCH/ID train --data data --out r0 --steps 500 [--extra '--shell ...']

`stage NAME` queues the "Splat bake stage script" node (bash lab-NAME.sh in the work dir, the script bake.sh's lab()
writes and stages); `train` queues "Splat train round". WORK_DIR is a path on the ComfyUI host, absolute or relative
to its first configured work root. Prints queue position while waiting, the trainer's step lines while running
(GET /splat-stages/status), then the node's status JSON. Exit: the stage's own exit code; 3 ComfyUI refused or failed
the prompt; 4 interrupted; 5 the job vanished (in neither queue nor history for LOST_S seconds: ComfyUI restarted
or crashed mid-stage, which takes the stage's process with it); 130 this client was stopped (the job is cancelled on ComfyUI first, so a dropped bake.sh
lock never leaves a job behind).
"""
import argparse, json, signal, sys, time, urllib.request, uuid


def call(url, path, body=None, timeout=30):
    req = urllib.request.Request(url + path, data=None if body is None else json.dumps(body).encode(),
                                 headers={'Content-Type': 'application/json'})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        raw = r.read()
    return json.loads(raw) if raw else None


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--comfy', required=True)
    ap.add_argument('--work-dir', required=True)
    ap.add_argument('--timeout-minutes', type=int, default=0)
    ap.add_argument('--keep-models', action='store_true', help="don't unload ComfyUI's models first")
    ap.add_argument('--client-id', default='splat-stage-' + uuid.uuid4().hex[:8])
    ap.add_argument('--poll', type=float, default=5.0)
    ap.add_argument('--lost-seconds', type=float, default=120.0, help='give up (exit 5) when the job is in neither queue nor history this long')
    sub = ap.add_subparsers(dest='kind', required=True)
    s = sub.add_parser('stage'); s.add_argument('name')
    t = sub.add_parser('train')
    t.add_argument('--data', default='data'); t.add_argument('--out', default='r0')
    t.add_argument('--steps', type=int, default=15000); t.add_argument('--cap', type=int, default=400000)
    t.add_argument('--ring', type=int, default=0); t.add_argument('--pose-lr', type=float, default=2e-5)
    t.add_argument('--opacity-reg', type=float, default=0.0); t.add_argument('--anchor-weight', type=float, default=3.0)
    t.add_argument('--seed', type=int, default=0); t.add_argument('--extra', default='')
    a = ap.parse_args()
    url = a.comfy.rstrip('/')

    common = {'work_dir': a.work_dir, 'timeout_minutes': a.timeout_minutes, 'free_comfy_models': not a.keep_models}
    if a.kind == 'stage':
        node = {'class_type': 'SplatBakeStage', 'inputs': dict(common, stage=a.name)}
    else:
        node = {'class_type': 'SplatTrainRound', 'inputs': dict(common, data=a.data, out=a.out, steps=a.steps, cap=a.cap,
                ring=a.ring, pose_lr=a.pose_lr, opacity_reg=a.opacity_reg, anchor_weight=a.anchor_weight, seed=a.seed,
                extra_args=a.extra)}
    ids = []
    try:
        # the free prompt first, as its own prompt: ComfyUI drops its output cache (models held in RAM) between the two
        if not a.keep_models:
            ids.append(call(url, '/prompt', {'prompt': {'1': {'class_type': 'SplatFreeMemory', 'inputs': {}}},
                                             'client_id': a.client_id})['prompt_id'])
        ids.append(call(url, '/prompt', {'prompt': {'1': node}, 'client_id': a.client_id})['prompt_id'])
    except urllib.error.HTTPError as e:
        print('ComfyUI refused the prompt:', e.read().decode()[:2000], file=sys.stderr); return 3
    pid = ids[-1]
    print(f'queued {pid} on {url} ({node["class_type"]} {a.work_dir}){" after free-memory " + ids[0] if len(ids) > 1 else ""}', flush=True)

    def cancel(*_):
        for i in ids:
            try:
                call(url, f'/api/jobs/{i}/cancel', {}, timeout=10)
            except Exception:
                try:   # older ComfyUI
                    call(url, '/queue', {'delete': [i]}, timeout=10); call(url, '/interrupt', {'prompt_id': i}, timeout=10)
                except Exception as e:
                    print('could not cancel', i, e, file=sys.stderr)
        print(f'cancelled {pid}', file=sys.stderr); sys.exit(130)
    signal.signal(signal.SIGTERM, cancel); signal.signal(signal.SIGINT, cancel); signal.signal(signal.SIGHUP, cancel)

    said = None; said_at = t0 = time.time(); gone_since = None
    while True:
        try:
            h = call(url, f'/history/{pid}')
            if pid in h:   # ComfyUI writes history when a prompt ends (success, error or interrupt)
                break
            q = call(url, '/queue')
            running = [x[1] for x in q.get('queue_running', [])]
            pending = sorted(q.get('queue_pending', []), key=lambda x: x[0])
            if pid in running:
                st = call(url, '/splat-stages/status') or {}
                mine = [v for k, v in st.items() if v.get('running')]
                msg = f'running: {mine[0]["last"] or "started"}' if mine else 'running'
            elif pid in [x[1] for x in pending]:
                ahead = [x[1] for x in pending].index(pid) + len(running)
                msg = f'waiting: {ahead} prompt(s) ahead'
            else:
                msg = 'between queue and history'
                gone_since = gone_since or time.time()
                if time.time() - gone_since > a.lost_seconds:
                    print(f'job {pid} is in neither the queue nor the history after {a.lost_seconds:.0f} s '
                          '(ComfyUI restarted or crashed?)', file=sys.stderr); return 5
            if msg != 'between queue and history':
                gone_since = None
        except (OSError, ValueError) as e:
            msg = f'ComfyUI not answering ({e.__class__.__name__}); still waiting'
        if msg != said or time.time() - said_at > 60:
            print(f'{time.time() - t0:7.0f} s  {msg}', flush=True); said = msg; said_at = time.time()
        time.sleep(a.poll)

    item = h[pid]; st = item.get('status', {})
    out = (item.get('outputs', {}).get('1', {}).get('text') or [None])[0]
    if st.get('status_str') != 'success':
        msgs = [m for m in st.get('messages', []) if m[0] in ('execution_error', 'execution_interrupted')]
        for kind, m in msgs:
            print(kind, m.get('exception_message', '').strip()[:2000], file=sys.stderr)
        return 4 if any(k == 'execution_interrupted' for k, _ in msgs) else 3
    print(out, flush=True)
    try:
        return int(json.loads(out).get('rc', 0))
    except (TypeError, ValueError):
        return 0


if __name__ == '__main__':
    sys.exit(main())
