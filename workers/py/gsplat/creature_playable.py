#!/usr/bin/env python3
"""A creature's free-fit bake on its own rig (Tripo's, or any skinned GLB with clips) as a Workbench playable (creature-009, 2026-11-26).

    creature_playable.py SPLAT.npz BINDING.npz RIG.glb TRANSFORM.json OUT_DIR [--height 1.6] [--clip walk=walking ...]
                         [--publish ID --still PNG --title TEXT --notes TEXT]

The bound route (bound.py) is humanoid-only: it trains the bake against a fitted Mixamo scaffold and plays retargeted Mixamo clips.
A creature keeps its round-1 free fit, bound after the fact: score_outline.py places RIG.glb's mesh in the bake (TRANSFORM.json) and
export_bound.py --binding gives each Gaussian the skin weights of its nearest point on that mesh (BINDING.npz). The rig must be in the
pose the bake was painted in (Tripo rigs the mesh as uploaded). This writes OUT_DIR/full-bake.vsplat, scaffold.glb (RIG.glb scaled
to --height metres tall at rest, its clips renamed by --clip) and character.json, as export_workbench.py does for the bound route.
--publish imports the set into the Workbench under ID-creature-playable-DAY-rNN (bound.py's publish, one set).
"""
import argparse, datetime, hashlib, json, struct, subprocess, sys
from pathlib import Path
import numpy as np
from scipy.spatial.transform import Rotation

REPO = Path(__file__).resolve().parent
SUITE_SCAFFOLD = Path(__file__).resolve().parents[1] / 'gsplat_suite' / 'scaffold'
sys.path.insert(0, str(REPO)); sys.path.insert(0, str(SUITE_SCAFFOLD))
from retarget_clip import read_glb   # noqa: E402
from make_skinned_vsplat import write_vsplat   # noqa: E402
from export_workbench import joint_order   # noqa: E402

AP = Path(__file__).resolve().parent; WB = 'http://192.168.1.10:8960/#?root=active-evidence&id=import%3A'


def scaled_rig(src, dst, k, renames):
    """RIG.glb with every length times k (mesh positions, node and clip translations, inverse binds) and clips renamed."""
    raw = Path(src).read_bytes(); jl, = struct.unpack_from('<I', raw, 12)
    doc = json.loads(raw[20:20 + jl]); binoff = 20 + jl + 8; blob = bytearray(raw[binoff:])

    def scale_acc(i, fn):
        a = doc['accessors'][i]; v = doc['bufferViews'][a['bufferView']]; n = {'VEC3': 3, 'MAT4': 16}[a['type']]
        st = v.get('byteStride') or 4 * n; base = v.get('byteOffset', 0) + a.get('byteOffset', 0)
        for r in range(a['count']):
            o = base + r * st; x = np.frombuffer(bytes(blob[o:o + 4 * n]), '<f4').copy(); x = fn(x); blob[o:o + 4 * n] = x.astype('<f4').tobytes()
        if 'min' in a and n == 3:
            a['min'] = [float(v) * k for v in a['min']]; a['max'] = [float(v) * k for v in a['max']]
    pos = {p['attributes']['POSITION'] for m in doc['meshes'] for p in m['primitives']}
    trans = {s['output'] for an in doc.get('animations', []) for c in an['channels'] if c['target']['path'] == 'translation' for s in [an['samplers'][c['sampler']]]}
    ibm = {sk['inverseBindMatrices'] for sk in doc.get('skins', [])}
    for i in pos | trans:
        scale_acc(i, lambda x: x * k)

    def fix_ibm(x):   # column-major 4x4: inverse(bind with its translation times k) = ibm with its translation times k
        m = x.reshape(4, 4).T; m[:3, 3] *= k; return m.T.reshape(-1)
    for i in ibm:
        scale_acc(i, fix_ibm)
    for nd in doc['nodes']:
        if 'translation' in nd:
            nd['translation'] = [v * k for v in nd['translation']]
        if 'matrix' in nd:
            m = np.array(nd['matrix']).reshape(4, 4).T; m[:3, 3] *= k; nd['matrix'] = m.T.reshape(-1).tolist()
    for an in doc.get('animations', []):
        an['name'] = renames.get(an['name'], an['name'])
    enc = json.dumps(doc, separators=(',', ':')).encode(); enc += b' ' * (-len(enc) % 4); blob += b'\0' * (-len(blob) % 4)
    Path(dst).write_bytes(struct.pack('<III', 0x46546C67, 2, 28 + len(enc) + len(blob)) + struct.pack('<II', len(enc), 0x4E4F534A) + enc
                          + struct.pack('<II', len(blob), 0x004E4942) + bytes(blob))
    return [an['name'] for an in doc.get('animations', [])]


def member(mid, p, roles, root, media=None):
    p = Path(p); mt = media or {'.vsplat': 'application/octet-stream', '.glb': 'model/gltf-binary', '.png': 'image/png', '.json': 'application/json'}[p.suffix]
    return {'id': mid, 'roles': roles, 'publishedPath': p.name if mid != 'still' else 'still.png',
            'source': {'path': str(p.relative_to(root)), 'mediaType': mt, 'byteSize': p.stat().st_size, 'sha256': hashlib.sha256(p.read_bytes()).hexdigest()}}


def publish(cid, out, still, title, notes):
    """Stop cleanly inside the character folder (no writes into game packs) and optionally notify Asset Studio Hub."""
    day = datetime.date.today().strftime('%Y%m%d')
    rid = f'{cid}-creature-playable-{day}-r01'
    man = json.loads((out / 'character.json').read_text())
    receipt = {
        'schemaVersion': 1,
        'id': rid,
        'subject': cid,
        'title': title or f'{cid} creature playable',
        'notes': notes,
        'still': str(still) if still else '',
        'character': man,
        'outDir': str(out.resolve()),
    }
    (out / 'playable-receipt.json').write_text(json.dumps(receipt, indent=2) + '\n')
    studio_bin = shutil.which('studio') if 'shutil' in globals() else None
    if not studio_bin:
        import shutil as _sh
        studio_bin = _sh.which('studio')
    if studio_bin:
        req = {'title': receipt['title'], 'description': notes, 'dir': str(out.resolve())}
        req_path = out / '.hub-review-req.json'
        req_path.write_text(json.dumps(req))
        r = subprocess.run([studio_bin, 'review', 'create', '--request', str(req_path)], capture_output=True, text=True)
        req_path.unlink(missing_ok=True)
        if r.returncode == 0 and r.stdout.strip():
            print(r.stdout.strip())
            return
    print(json.dumps(receipt))


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('splat'); ap.add_argument('binding'); ap.add_argument('rig'); ap.add_argument('transform'); ap.add_argument('out', type=Path)
    ap.add_argument('--height', type=float, help='metres tall at rest (default: the rig as it is)')
    ap.add_argument('--clip', action='append', default=[], help='OLD=NEW clip name in RIG.glb')
    ap.add_argument('--min-opacity', type=float, default=0.02)
    ap.add_argument('--publish'); ap.add_argument('--still'); ap.add_argument('--title'); ap.add_argument('--notes', default='')
    a = ap.parse_args()
    out = a.out; out.mkdir(parents=True, exist_ok=True)
    doc, acc = read_glb(a.rig)
    body = next(nd for nd in doc['nodes'] if nd.get('skin') is not None)
    pos = acc(doc['meshes'][body['mesh']]['primitives'][0]['attributes']['POSITION']).astype(np.float64)
    k = a.height / float(np.ptp(pos[:, 1])) if a.height else 1.0
    clips = scaled_rig(a.rig, out / 'scaffold.glb', k, dict(c.split('=', 1) for c in a.clip))
    doc, acc = read_glb(out / 'scaffold.glb'); skin = doc['skins'][0]; joints = skin['joints']
    bind = np.linalg.inv(acc(skin['inverseBindMatrices']).reshape(-1, 4, 4).transpose(0, 2, 1))
    order = joint_order(doc, joints); palette = np.argsort(order).tolist()
    T = json.loads(Path(a.transform).read_text()); s, R, t = T['scale'], np.array(T['rotation']), np.array(T['translation'])
    sp = np.load(a.splat); bd = np.load(a.binding)
    op = 1 / (1 + np.exp(-sp['opacities'].reshape(-1))); keep = op >= a.min_opacity
    means = k * ((sp['means'].astype(np.float64) - t) @ R) / s                           # bake -> rig rest, metres
    rot = Rotation.from_matrix(R.T) * Rotation.from_quat(sp['quats'][:, [1, 2, 3, 0]])
    scales = sp['scales'] + np.log(k / s)
    write_vsplat(out / 'full-bake.vsplat', means[keep].astype(np.float32), scales[keep].astype(np.float32), rot.as_quat()[keep][:, [3, 0, 1, 2]].astype(np.float32),
                 sp['opacities'].reshape(-1)[keep], sp['rgb'][keep], bd['bones'][keep], bd['weights'][keep], palette, bind[order, :3, 3])
    man = {'body': 'full-bake.vsplat', 'rig': 'scaffold.glb', 'variants': {},
           'clips': {c: {'file': 'scaffold.glb', 'animation': c, 'label': c.replace('-', ' ').title()} for c in clips}}
    (out / 'character.json').write_text(json.dumps(man, indent=2) + '\n')
    rep = {'gaussians': int(keep.sum()), 'scale': round(k, 4), 'height_m': round(k * float(np.ptp(pos[:, 1])), 3), 'clips': clips, 'joints': len(joints)}
    (out / 'creature_playable.json').write_text(json.dumps(rep, indent=1) + '\n'); print('creature_playable:', json.dumps(rep))
    if a.publish:
        publish(a.publish, out.resolve(), Path(a.still).resolve(), a.title or f'{a.publish}: creature bake on its rig, playable', a.notes)


if __name__ == '__main__':
    main()
