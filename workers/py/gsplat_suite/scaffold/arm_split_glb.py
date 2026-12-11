#!/usr/bin/env python3
"""arm_split on a skinned splat GLB that is already shipped (rusty-dagger #11531, the older characters).

    arm_split_glb.py GLB [GLB ...] [--dry-run] [--suffix .pre-split]

The route now splits arm from body weights when it binds (arm_split.py, in export_bound.py, clip_compare.py prep and
hybrid/base_mesh.py), but the characters shipped before 2026-12-11 were made on the older dagger-char route, which the
studio tool no longer runs (it takes them for statics). Patch (2026-12-11), on the older characters: "Fix them all". This
applies the same rule to the files the game takes, in place: for every skinned primitive of each GLB,
  - the splats (points with _COLOR): split_arms with their centres and colours, then strip_islands (metres), as the prep does;
  - a base mesh, a core or the cards: split_arms on the weights alone, as base_mesh.py does.
Only JOINTS_0 and WEIGHTS_0 change, written back in their own types (normalised u8 weights sum to 255 again), so the file
keeps its size and every other byte. A non-humanoid rig (a creature's own) is left alone. The first run keeps
GLB with --suffix before .glb (ID.pre-split.glb); the new file is written beside and moved into place.
Prints, per file and primitive, the blends (arm and body weight both above 1.5/255) before and after.
"""
import argparse, json, os, shutil, struct, sys
from pathlib import Path
import numpy as np
sys.path.insert(0, str(Path(__file__).resolve().parent))
import arm_split   # noqa: E402

CT = {5121: np.uint8, 5123: np.uint16, 5125: np.uint32, 5126: np.float32}
NC = {'SCALAR': 1, 'VEC2': 2, 'VEC3': 3, 'VEC4': 4}


def blends(J, W, names):
    out = {}
    for side in ('Left', 'Right'):
        arm = np.array([arm_split._bare(n).startswith((side + 'Arm', side + 'ForeArm', side + 'Hand')) for n in names])
        sh = np.array([arm_split._bare(n) == side + 'Shoulder' for n in names])
        am = (W * arm[J]).sum(1); rm = (W * ~(arm | sh)[J]).sum(1)
        out[side] = int(((am > 1.5 / 255) & (rm > 1.5 / 255)).sum())
    return out


def quantise(W, dtype, normalized):
    if dtype == np.float32:
        return W.astype(np.float32)
    top = float(np.iinfo(dtype).max) if normalized else 1.0
    q = np.floor(W * top + 0.5)
    short = top - q.sum(1)                                  # put the rounding remainder on each row's largest weight
    k = np.argmax(W, 1); q[np.arange(len(q)), k] += short
    return np.clip(q, 0, top).astype(dtype)


def fix(path, dry, suffix):
    d = bytearray(Path(path).read_bytes())
    jl = struct.unpack_from('<I', d, 12)[0]; g = json.loads(bytes(d[20:20 + jl])); b0 = 20 + jl + 8
    if not g.get('skins'):
        return {'file': str(path), 'skipped': 'no skin'}
    names = [g['nodes'][j].get('name', '') for j in g['skins'][0]['joints']]
    have = {arm_split._bare(n) for n in names}
    if not arm_split.HUMANOID <= have:
        return {'file': str(path), 'skipped': 'not a humanoid rig'}

    def view(i):
        a = g['accessors'][i]; v = g['bufferViews'][a['bufferView']]
        off = b0 + v.get('byteOffset', 0) + a.get('byteOffset', 0); nc = NC[a['type']]; dt = CT[a['componentType']]
        stride = v.get('byteStride', 0)
        if stride and stride != nc * np.dtype(dt).itemsize:
            raise SystemExit(f'{path}: interleaved accessor {i}, not handled')
        return a, off, nc, dt

    def read(i):
        a, off, nc, dt = view(i)
        arr = np.frombuffer(bytes(d[off:off + a['count'] * nc * np.dtype(dt).itemsize]), dt).reshape(a['count'], nc)
        return arr

    rep = {'file': str(path), 'prims': []}
    for mi, m in enumerate(g['meshes']):
        for pi, p in enumerate(m['primitives']):
            at = p['attributes']
            if 'JOINTS_0' not in at or 'WEIGHTS_0' not in at:
                continue
            J = read(at['JOINTS_0']).astype(np.int64); wa = g['accessors'][at['WEIGHTS_0']]; Wr = read(at['WEIGHTS_0'])
            norm = bool(wa.get('normalized'))
            W = Wr.astype(np.float64) / (np.iinfo(Wr.dtype).max if norm else 1.0)
            W = W / np.maximum(W.sum(1, keepdims=True), 1e-12)
            splats = p.get('mode', 4) == 0 and '_COLOR' in at
            if splats:
                P = read(at['POSITION']).astype(np.float64); C = read(at['_COLOR'])[:, :3].astype(np.float64) / 255
                J2, W2, st = arm_split.split_arms(J, W, names, P, C, 1.0)
            else:
                J2, W2, st = arm_split.split_arms(J, W, names)
            before, after = blends(J, W, names), blends(J2, W2, names)
            rep['prims'].append({'mesh': mi, 'prim': pi, 'kind': 'splats' if splats else ('points' if p.get('mode', 4) == 0 else 'mesh'),
                                 'n': int(len(J)), 'before': before, 'after': after, 'islands': st.get('islands', {})})
            ja, joff, _, jdt = view(at['JOINTS_0']); wa_, woff, _, wdt = view(at['WEIGHTS_0'])
            if J2.max() > np.iinfo(jdt).max:
                raise SystemExit(f'{path}: joint index past {jdt}')
            jb = J2.astype(jdt).tobytes(); wb = quantise(W2, wdt, norm).tobytes()
            d[joff:joff + len(jb)] = jb; d[woff:woff + len(wb)] = wb
    if dry or not rep['prims']:
        return rep
    pre = Path(str(path)[:-4] + suffix + '.glb')
    if not pre.exists():
        shutil.copy2(path, pre)
    tmp = Path(str(path) + '.arm-split-tmp')
    tmp.write_bytes(bytes(d)); os.replace(tmp, path)
    rep['kept'] = str(pre)
    return rep


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('glb', nargs='+'); ap.add_argument('--dry-run', action='store_true'); ap.add_argument('--suffix', default='.pre-split')
    a = ap.parse_args()
    for f in a.glb:
        print(json.dumps(fix(f, a.dry_run, a.suffix)))


if __name__ == '__main__':
    main()
