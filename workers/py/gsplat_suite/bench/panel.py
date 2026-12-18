#!/usr/bin/env python3
"""Load the splat benchmark panel manifest and resolve per-subject files dynamically.

Zero hardcoded sibling-repo paths: pass --chars-root or set ASSET_STUDIO_CHARS_ROOT / DAGGER_CHAR_ROOT.
"""
import json
import os
from pathlib import Path

BENCH_DIR = Path(__file__).resolve().parent
PANEL_PATH = BENCH_DIR / 'panel.json'


def load_panel(suite='core'):
    """Return panel metadata and the selected list of subjects ('core', 'extended', or 'all')."""
    doc = json.loads(PANEL_PATH.read_text())
    if suite == 'core':
        subjects = list(doc['core'])
    elif suite == 'extended':
        subjects = list(doc['extended'])
    elif suite == 'all':
        subjects = list(doc['core']) + list(doc['extended'])
    else:
        raise ValueError(f'unknown benchmark suite {suite!r} (expected core, extended, or all)')
    return doc, subjects


def default_chars_root():
    for env in ('ASSET_STUDIO_CHARS_ROOT', 'DAGGER_CHAR_ROOT'):
        val = os.environ.get(env)
        if val:
            return Path(val).expanduser().resolve()
    return None


def _pick_first(paths):
    for p in paths:
        if p is not None and p.exists():
            return p
    return None


def resolve_subject(entry, chars_root=None, synthetic_root=None):
    """Locate a subject's scaffold, datasets, held-out views, baseline splats/GLBs, clips, and approved portraits."""
    cid = entry['id']
    if entry.get('kind') == 'synthetic':
        base = Path(synthetic_root).expanduser().resolve() if synthetic_root else (BENCH_DIR.parents[3] / 'workspace/splat-bench/synthetic-gt')
    else:
        root = Path(chars_root).expanduser().resolve() if chars_root else default_chars_root()
        if root is None:
            raise ValueError(f'{cid}: pass --chars-root or set ASSET_STUDIO_CHARS_ROOT / DAGGER_CHAR_ROOT')
        base = root / cid

    rid = ('sgt' if entry.get('kind') == 'synthetic'
           else ('c' + cid.removeprefix('creature-') if cid.startswith('creature-') else cid.removeprefix('npc-')))
    run_dir = base / 'work' / rid / 'A'
    if not run_dir.exists() and (base / 'work').exists():
        found = sorted((base / 'work').glob('*/A'))
        if found:
            run_dir = found[0]

    ap_dir = base / '01-concept/approved'
    portraits = {}
    if ap_dir.exists():
        for view in ('front', 'back', 'left', 'right'):
            p = _pick_first([ap_dir / f'{view}.png', ap_dir / f'{view}-key.png'])
            if p:
                portraits[view] = p

    pv_data = _pick_first([base / 'gt/clean', run_dir / 'bake/pv-data'])
    jittered_data = _pick_first([base / 'gt/jittered'])
    r1_data = _pick_first([run_dir / 'bake/r1-data'])
    check_data = _pick_first([base / 'gt/clean-check', run_dir / 'painted/check-data'])

    # If painted/views/check-0.png exists without check-data yet, note painted_dir so evaluator can read/build it.
    painted_dir = run_dir / 'painted' if (run_dir / 'painted/clay/plan.json').exists() else None
    pref = entry.get('preferred_dataset', 'pv-data')
    train_data = (pv_data if pref == 'pv-data' else r1_data) or pv_data or r1_data

    fin_dir = base / '09-game/bound/final'
    baseline_glb = None
    baseline_vsplat = None
    surface_json = None
    if fin_dir.exists():
        baseline_glb = _pick_first([fin_dir / f'{cid}.glb', fin_dir / f'{cid}-cards.glb'])
        vsplats = sorted(fin_dir.glob('*.vsplat'))
        if vsplats:
            baseline_vsplat = vsplats[0]
        surface_json = _pick_first([fin_dir / f'{cid}-surface.json', *sorted(fin_dir.glob('*surface*.json'))])

    # Prefer cleaned/distilled bound splat.npz when available, else full bound or r1 splat.npz.
    size_npzs = sorted((run_dir / 'bound/sizes').glob('*/splat.npz')) if (run_dir / 'bound/sizes').exists() else []
    preferred_size = next((p for p in size_npzs if 'tidy' in p.parent.name or 'skirt' in p.parent.name), None)
    if preferred_size is None:
        preferred_size = next((p for p in size_npzs if 'cleaned' in p.parent.name), size_npzs[0] if size_npzs else None)
    full_npz = _pick_first([run_dir / 'bound/bound-cleaned/splat.npz', run_dir / 'bound/bound/splat.npz', run_dir / 'bake/r1/splat.npz'])

    clip_dirs = []
    for rel in ('bound/clips/renders/body/walking', 'bound/clips/renders/body/around',
                'bound/idle/renders/body/idle', 'bound/idle/renders/body/look'):
        cd = run_dir / rel
        if cd.exists() and any(cd.glob('*.jpg')) or (cd.exists() and any(cd.glob('*.png'))):
            clip_dirs.append(cd)

    scaffold = _pick_first([base / '02-guide/scaffold/scaffold.glb', fin_dir / 'scaffold.glb'])
    transform = _pick_first([run_dir / 'bound/score/transform.json', base / '02-guide/scaffold/transform.json'])

    return {
        **entry,
        'base_dir': base,
        'run_dir': run_dir,
        'exists': base.exists(),
        'scaffold': scaffold,
        'transform': transform,
        'portraits': portraits,
        'train_data': train_data,
        'pv_data': pv_data,
        'jittered_data': jittered_data,
        'r1_data': r1_data,
        'check_data': check_data,
        'painted_dir': painted_dir,
        'baseline_splat_npz': preferred_size or full_npz,
        'baseline_full_npz': full_npz,
        'baseline_vsplat': baseline_vsplat,
        'baseline_glb': baseline_glb,
        'surface_json': surface_json,
        'clip_dirs': clip_dirs,
    }


def main():
    import argparse
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument('--suite', choices=('core', 'extended', 'all'), default='core')
    ap.add_argument('--chars-root', type=Path)
    ap.add_argument('--synthetic-root', type=Path)
    a = ap.parse_args()
    _, subjects = load_panel(a.suite)
    out = []
    for s in subjects:
        r = resolve_subject(s, a.chars_root, a.synthetic_root)
        out.append({k: (str(v) if isinstance(v, Path) else
                        {pk: str(pv) for pk, pv in v.items()} if isinstance(v, dict) else
                        [str(x) for x in v] if isinstance(v, list) else v)
                    for k, v in r.items()})
    print(json.dumps(out, indent=2))


if __name__ == '__main__':
    main()
