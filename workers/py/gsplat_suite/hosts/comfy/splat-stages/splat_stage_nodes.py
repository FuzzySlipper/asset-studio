"""ComfyUI nodes that run the splat bake's GPU stages as queue jobs (bake.sh's Halo route since 2026-11-28).

Each node frees ComfyUI's own models and cached VRAM, then runs an existing tool as a child process in the host's
gsplat environment and blocks ComfyUI's queue until it ends. The prompt names only a work folder (under a configured
root) and options; the interpreter, tool folder and environment come from the host's config.json (else the shipped
config.default.json, the Strix Halo values), so an API prompt cannot pick an arbitrary program.

  Splat bake stage script  runs bash lab-STAGE.sh in WORK_DIR: the script bake.sh's lab() already writes and stages
                           (r0, r1, cams, rings, final, resid). PY / SPY / SOLV3R / SOLV3R_W come from config.
  Splat train round        runs train_loop_splat.py DATA OUT --steps ... directly (for the UI or a one-off round).
  Splat free ComfyUI memory  sets the worker's unload_models / free_memory flags; queued as its own prompt just before a
                           stage, it makes ComfyUI drop its output cache (the models it keeps in RAM) between the two.

Progress: the trainer prints "step N" every 1000 steps into its log; the node follows that log (r0.log for the r0
script, its own log for the train node) and drives ComfyUI's progress bar. Interrupt (the UI's Cancel, /interrupt,
/api/jobs/ID/cancel) kills the child's process group, SIGTERM then SIGKILL. The child gets oom_score_adj 1000, so a
host OOM takes it rather than ComfyUI.
"""
import json, os, re, shlex, signal, subprocess, threading, time

import comfy.model_management as mm
import comfy.utils

HERE = os.path.dirname(os.path.abspath(__file__))
STATUS = {}          # prompt-independent: last progress line per work dir, for GET /splat-stages/status
_lock = threading.Lock()


def config():
    p = os.environ.get('COMFY_SPLAT_CONFIG') or next(
        (q for q in (os.path.join(HERE, 'config.json'), os.path.join(HERE, 'config.default.json')) if os.path.exists(q)), '')
    if not os.path.exists(p):
        raise RuntimeError(f'splat-stages: no config ({p or "config.json / config.default.json"} beside the node)')
    with open(p) as f:
        c = json.load(f)
    c['work_roots'] = [os.path.realpath(os.path.expanduser(r)) for r in c['work_roots']]
    return c


def resolve_work_dir(c, wd):
    """WORK_DIR absolute or relative to the first root; it must lie under one of the roots and exist."""
    p = os.path.realpath(os.path.expanduser(wd if os.path.isabs(os.path.expanduser(wd)) else os.path.join(c['work_roots'][0], wd)))
    if not any(p == r or p.startswith(r + os.sep) for r in c['work_roots']):
        raise RuntimeError(f'splat-stages: {p} is not under a configured work root {c["work_roots"]}')
    if not os.path.isdir(p):
        raise RuntimeError(f'splat-stages: no folder {p}')
    return p


def free_comfy_memory():
    """Drop ComfyUI's loaded models and cached allocator blocks; report free VRAM before and after."""
    def free():
        try:
            import torch
            if torch.cuda.is_available():
                return round(torch.cuda.mem_get_info()[0] / 2 ** 30, 2)
        except Exception:
            pass
        return None
    before, rss0 = free(), rss_gib()
    mm.unload_all_models()
    mm.soft_empty_cache(True)
    import gc; gc.collect()
    mm.soft_empty_cache(True)
    return {'vram_free_gib_before': before, 'vram_free_gib_after': free(), 'comfy_rss_gib_before': rss0,
            'comfy_rss_gib_after': rss_gib()}


def rss_gib():
    try:
        with open('/proc/self/status') as f:
            for line in f:
                if line.startswith('VmRSS:'):
                    return round(int(line.split()[1]) / 2 ** 20, 2)
    except OSError:
        pass
    return None


class SplatFreeMemory:
    """Ask ComfyUI's worker to drop its output cache and models after this prompt (POST /free from inside the queue).

    unload_all_models() alone moves weights from VRAM to system RAM, where the executor's cache keeps them; only the
    worker's free_memory flag (handled between prompts) releases that RAM. The client queues this node as its own prompt
    right before a stage, so the flag is handled just before the stage starts, after whatever prompt came first."""
    CATEGORY = 'splat bake'
    RETURN_TYPES = ('STRING',)
    RETURN_NAMES = ('status',)
    FUNCTION = 'run'
    OUTPUT_NODE = True

    @classmethod
    def INPUT_TYPES(cls):
        return {'required': {}}

    @classmethod
    def IS_CHANGED(cls, **kw):
        return float('nan')

    def run(self):
        from server import PromptServer
        q = PromptServer.instance.prompt_queue
        q.set_flag('unload_models', True); q.set_flag('free_memory', True)
        s = json.dumps({'free_memory': 'flagged', 'comfy_rss_gib': rss_gib()})
        return {'ui': {'text': [s]}, 'result': (s,)}


STEP = re.compile(r'^step (\d+) ')


def run_child(argv, cwd, env, log_path, progress_log, total, label, timeout_min=0, nice=0):
    """Run argv (no shell) in cwd with its output in log_path; follow progress_log for 'step N' lines; stop on interrupt."""
    c_env = dict(os.environ); c_env.update(env)
    niced = ['nice', '-n', str(int(nice))] if nice else []
    wrapped = ['/bin/sh', '-c', 'echo 1000 > /proc/self/oom_score_adj 2>/dev/null; exec "$@"', 'sh'] + niced + argv
    pbar = comfy.utils.ProgressBar(max(total, 1))
    t0 = time.time(); done = 0; last = ''
    with open(log_path, 'ab') as log:
        log.write(f'\n# splat-stages {time.strftime("%Y-%m-%d %H:%M:%S")} {shlex.join(argv)}\n'.encode()); log.flush()
        proc = subprocess.Popen(wrapped, cwd=cwd, env=c_env, stdout=log, stderr=subprocess.STDOUT,
                                stdin=subprocess.DEVNULL, start_new_session=True)
        pos = 0; stopped = None
        while True:
            rc = proc.poll()
            # follow the progress log (may be the same file as log_path, or one the script writes)
            try:
                with open(progress_log, 'rb') as f:
                    if os.path.getsize(progress_log) < pos:
                        pos = 0
                    f.seek(pos); chunk = f.read(); pos = f.tell()
                for line in chunk.decode('utf-8', 'replace').splitlines():
                    m = STEP.match(line)
                    if m:
                        done = int(m.group(1)); last = line.strip()
                    elif line.startswith('SCORE') or line.startswith('saved'):
                        last = line.strip()[:300]
            except FileNotFoundError:
                pass
            pbar.update_absolute(min(done, total), total)
            with _lock:
                STATUS[cwd] = {'label': label, 'pid': proc.pid, 'step': done, 'total': total, 'last': last,
                               'seconds': round(time.time() - t0), 'running': rc is None}
            if rc is not None:
                break
            if mm.processing_interrupted():
                stopped = 'interrupted'
            elif timeout_min and time.time() - t0 > timeout_min * 60:
                stopped = f'timeout after {timeout_min} min'
            if stopped:
                kill_group(proc)
                log.write(f'# splat-stages: {stopped}, process group {proc.pid} killed\n'.encode())
                break
            time.sleep(1.0)
    if stopped == 'interrupted':
        mm.throw_exception_if_processing_interrupted()   # raises InterruptProcessingException (and clears the flag)
    if stopped:
        raise RuntimeError(f'splat-stages: {label} {stopped}')
    pbar.update_absolute(total, total)
    return proc.returncode, round(time.time() - t0, 1)


def kill_group(proc):
    for sig, wait in ((signal.SIGTERM, 20), (signal.SIGKILL, 10)):
        try:
            os.killpg(proc.pid, sig)
        except ProcessLookupError:
            return
        try:
            proc.wait(wait); return
        except subprocess.TimeoutExpired:
            continue


def tail_score(path):
    try:
        with open(path, encoding='utf-8', errors='replace') as f:
            lines = f.read().splitlines()
    except FileNotFoundError:
        return None
    for line in reversed(lines):
        if line.startswith('SCORE '):
            try:
                return json.loads(line[6:])
            except ValueError:
                return line[6:]
    return None


def stage_env(c):
    env = {k: str(v) for k, v in c.get('env', {}).items()}
    for k in ('python', 'solv3r', 'solv3r_weights'):
        if c.get(k):
            env[{'python': 'PY', 'solv3r': 'SOLV3R', 'solv3r_weights': 'SOLV3R_W'}[k]] = os.path.expanduser(c[k])
    env.setdefault('SPY', env.get('PY', 'python'))
    return env


class SplatBakeStage:
    """bash lab-STAGE.sh in WORK_DIR, as bake.sh's lab() runs it over ssh today."""
    CATEGORY = 'splat bake'
    RETURN_TYPES = ('STRING',)
    RETURN_NAMES = ('status',)
    FUNCTION = 'run'
    OUTPUT_NODE = True

    @classmethod
    def INPUT_TYPES(cls):
        return {'required': {
            'work_dir': ('STRING', {'default': 'BATCH/ID', 'tooltip': 'the bake folder on this host (absolute, or relative to the first work root)'}),
            'stage': ('STRING', {'default': 'r0', 'tooltip': 'runs lab-STAGE.sh in work_dir (r0, r1, cams, rings, final, resid)'}),
        }, 'optional': {
            'timeout_minutes': ('INT', {'default': 0, 'min': 0, 'max': 1440}),
            'free_comfy_models': ('BOOLEAN', {'default': True}),
        }}

    @classmethod
    def IS_CHANGED(cls, **kw):
        return float('nan')   # always run: the inputs name files whose content changes

    def run(self, work_dir, stage, timeout_minutes=0, free_comfy_models=True):
        if not re.fullmatch(r'[a-z0-9][a-z0-9_-]*', stage):
            raise RuntimeError(f'splat-stages: bad stage name {stage!r}')
        c = config(); wd = resolve_work_dir(c, work_dir)
        script = os.path.join(wd, f'lab-{stage}.sh')
        if not os.path.isfile(script):
            raise RuntimeError(f'splat-stages: no {script} (bake.sh lab() writes and stages it)')
        text = open(script, encoding='utf-8', errors='replace').read()
        m = re.search(r'--steps (\d+)', text); total = int(m.group(1)) if m else 1
        m = re.search(r'> (\S+\.log) 2>&1', text); plog = os.path.join(wd, m.group(1)) if m else os.path.join(wd, f'comfy-{stage}.log')
        mem = free_comfy_memory() if free_comfy_models else {}
        log = os.path.join(wd, f'comfy-{stage}.log')
        rc, secs = run_child(['bash', f'lab-{stage}.sh'], wd, stage_env(c), log, plog, total, f'lab-{stage}.sh', timeout_minutes, c.get('nice', 0))
        status = {'stage': stage, 'work_dir': wd, 'rc': rc, 'seconds': secs, 'log': log, 'memory': mem,
                  'score': tail_score(plog)}
        s = json.dumps(status)
        return {'ui': {'text': [s]}, 'result': (s,)}


class SplatTrainRound:
    """train_loop_splat.py DATA OUT with the bake's round options, from the host's tool folder."""
    CATEGORY = 'splat bake'
    RETURN_TYPES = ('STRING',)
    RETURN_NAMES = ('status',)
    FUNCTION = 'run'
    OUTPUT_NODE = True

    @classmethod
    def INPUT_TYPES(cls):
        return {'required': {
            'work_dir': ('STRING', {'default': 'BATCH/ID'}),
            'data': ('STRING', {'default': 'data', 'tooltip': 'training set folder, relative to work_dir (data, r1-data)'}),
            'out': ('STRING', {'default': 'r0', 'tooltip': 'output folder, relative to work_dir'}),
            'steps': ('INT', {'default': 15000, 'min': 1, 'max': 200000}),
            'cap': ('INT', {'default': 400000, 'min': 1000, 'max': 4000000}),
            'ring': ('INT', {'default': 0, 'min': 0, 'max': 360}),
            'pose_lr': ('FLOAT', {'default': 2e-5, 'min': 0.0, 'max': 1.0, 'step': 1e-6}),
            'opacity_reg': ('FLOAT', {'default': 0.0, 'min': 0.0, 'max': 1.0, 'step': 1e-4}),
            'anchor_weight': ('FLOAT', {'default': 3.0, 'min': 0.0, 'max': 100.0, 'step': 0.5}),
            'seed': ('INT', {'default': 0, 'min': 0, 'max': 2 ** 31 - 1}),
        }, 'optional': {
            'extra_args': ('STRING', {'default': '', 'tooltip': 'further trainer options, e.g. --shell bound.npz --shell-reach 0.015'}),
            'timeout_minutes': ('INT', {'default': 0, 'min': 0, 'max': 1440}),
            'free_comfy_models': ('BOOLEAN', {'default': True}),
        }}

    @classmethod
    def IS_CHANGED(cls, **kw):
        return float('nan')

    def run(self, work_dir, data, out, steps, cap, ring, pose_lr, opacity_reg, anchor_weight, seed,
            extra_args='', timeout_minutes=0, free_comfy_models=True):
        c = config(); wd = resolve_work_dir(c, work_dir)
        for p in (data, out):
            if os.path.isabs(p) or '..' in p.split('/'):
                raise RuntimeError(f'splat-stages: {p!r} must be a folder inside work_dir')
        extra = shlex.split(extra_args)
        if any(not a.startswith('--') and not re.fullmatch(r'[\w.,:/+-]+', a) for a in extra):
            raise RuntimeError(f'splat-stages: unexpected extra_args {extra_args!r}')
        env = stage_env(c)
        trainer = os.path.join(os.path.expanduser(c['tools_dir']), 'train_loop_splat.py')
        argv = [env['PY'], '-u', trainer, data, out, '--steps', str(steps), '--cap', str(cap), '--ring', str(ring),
                '--pose-lr', repr(pose_lr), '--opacity-reg', repr(opacity_reg), '--anchor-weight', repr(anchor_weight),
                '--seed', str(seed)] + extra
        mem = free_comfy_memory() if free_comfy_models else {}
        log = os.path.join(wd, f'{out}.log')
        open(log, 'w').close()   # as bake.sh's "> r0.log": a fresh log per round
        rc, secs = run_child(argv, wd, env, log, log, steps, f'train {data} -> {out}', timeout_minutes, c.get('nice', 0))
        status = {'stage': f'train {out}', 'work_dir': wd, 'rc': rc, 'seconds': secs, 'log': log, 'memory': mem,
                  'score': tail_score(log)}
        if rc != 0:
            raise RuntimeError(f'splat-stages: trainer exit {rc}; see {log}')
        s = json.dumps(status)
        return {'ui': {'text': [s]}, 'result': (s,)}


def _routes():
    try:
        from aiohttp import web
        from server import PromptServer
    except Exception:
        return

    @PromptServer.instance.routes.get('/splat-stages/status')
    async def status(request):
        with _lock:
            return web.json_response(dict(STATUS))


_routes()

NODE_CLASS_MAPPINGS = {'SplatBakeStage': SplatBakeStage, 'SplatTrainRound': SplatTrainRound, 'SplatFreeMemory': SplatFreeMemory}
NODE_DISPLAY_NAME_MAPPINGS = {'SplatBakeStage': 'Splat bake stage script', 'SplatTrainRound': 'Splat train round',
                              'SplatFreeMemory': 'Splat free ComfyUI memory'}
