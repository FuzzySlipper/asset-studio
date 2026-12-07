"""Rig a mesher's humanoid by fitting a known skeleton to it (Blender, headless; experiment, npc-468 2026-11-24).

    blender -b -P fit_rig.py -- MESH.glb TEMPLATE_JOINTS.json OUT.glb [--height 1.78] [--report OUT.json] [--rigid-prop Right|Left]
        [--template-arm Right,Left] [--min-arm 0.7]

An arm the slices cannot follow (a shield over it, an axe hanging from it, a cloak round it, an open ribcage beside it:
creature-015, 024, 030, 2026-11-27) takes the template's arm from the fitted shoulder, with a WARNING, and --template-arm forces
that for a side whose trace ends early (fit.json scale_vs_template well under 1). A traced arm under --min-arm (0.7; 036's full arms trace at 0.79-0.81) of the
template's length is extended along its traced direction to the template's length (creature-029, 2026-11-28: arms close to the
body and the hair traced at 0.34/0.64; the template's A-pose spread put her hands outside the body).

Why: Meshy's rigging API refused npc-468's second mesh twice ("Fail to invoke pose estimation"), most likely because the
pose-locked painting (arms hanging relaxed beside an ankle-length robe, the legs hidden) is far from the T/A-pose its estimator
expects; MIA and UniRig run only on the GPU lab. A pose-locked concept was painted to a known skeleton
(live-evidence/animated-rest-pose-20261123-r01/joints.json: Mixamo names, Blender frame, +Z up, facing -Y), so the rig can be
that skeleton, scaled and then fitted to the mesh's own geometry:

- the whole template is scaled to the mesh's height (sole to crown) and centred on it;
- each arm's centreline is traced in 1 cm horizontal slices wherever the arm stands clear of the body (the outermost cluster of
  points on that side, followed slice to slice); the shoulder joint stays at the template's (scaled to the mesh's shoulder
  width), and the elbow, wrist and fingertips are placed along that traced line by the template's own segment lengths, so the
  joints follow this figure's arms, not the template's;
- the ankles and toes sit on the shoes (the two clusters of points within 8 cm of the floor), the hips above them as in the
  template, the knees between;
- the spine keeps the template's (scaled) heights, centred in x and moved in y onto the mesh's chest; the neck and head go to the
  figure's own chin and base of the neck, found on the front profile, when it shows them clearly (since 2026-12-02: on 029, 015, 021,
  030, 035, 036, 037 and npc-467 the template's Head sat 5-10 cm below the chin and the Neck 8-12 cm below the base of the neck),
  and the clavicles and shoulder joints move with the neck;

Joint names and hierarchy are Meshy's rig (24 joints: Hips, Spine02, Spine01, Spine, neck, Head, head_end, headfront, shoulders,
arms, forearms, hands, legs, feet, toes), so transplant_hands.py and the rest of the walker route take it as they take a Meshy
rig. Weights are Blender's automatic weights (bone heat); vertices it leaves unweighted take the nearest bone's. The mesh is
scaled to --height metres (Meshy's rig default, 1.78) with its soles at 0. OUT.json reports the joints and the arm trace.

--rigid-prop SIDE (npc-467, 2026-11-25: a staff held upright beside her, painted into the figure): a long straight prop in that
hand. Without it the arm trace followed the staff down to mid-thigh and put the hand there, and bone heat gave the staff's top to
the upper arm. The prop's axis is a line through the outermost cluster of that side's slices low down (beside the legs) and high
up (beside the head); points within 3.5 cm of it (10 cm above the shoulders, for a head-piece such as an orb) are left out of the
shoulder width and the arm trace, and after the weights every mesh vertex there is bound wholly to that hand.
"""
import bpy, bmesh, json, math, os, sys
import numpy as np
from mathutils import Vector

argv = sys.argv[sys.argv.index('--') + 1:]
src, tmpl_path, out = argv[0], argv[1], argv[2]
opt = lambda n, d: type(d)(argv[argv.index(n) + 1]) if n in argv else d
HEIGHT = opt('--height', 1.78); REPORT = opt('--report', '')

bpy.ops.wm.read_factory_settings(use_empty=True)
bpy.ops.import_scene.gltf(filepath=src)
meshes = [o for o in bpy.data.objects if o.type == 'MESH']
for o in bpy.data.objects:
    o.select_set(o.type == 'MESH')
bpy.context.view_layer.objects.active = meshes[0]
if len(meshes) > 1:
    bpy.ops.object.join()
mesh = bpy.context.view_layer.objects.active
for o in [o for o in bpy.data.objects if o.type != 'MESH']:
    bpy.data.objects.remove(o)
mesh.parent = None
bpy.ops.object.transform_apply(location=True, rotation=True, scale=True)
V = np.array([v.co[:] for v in mesh.data.vertices])
z0, z1 = V[:, 2].min(), V[:, 2].max(); s = HEIGHT / (z1 - z0)
cx, cy = (V[:, 0].min() + V[:, 0].max()) / 2, np.median(V[:, 1])
V = (V - [cx, cy, z0]) * s
for v, p in zip(mesh.data.vertices, V):
    v.co = p
mesh.data.update()
# a dense area-weighted sampling of the surface for the slices (a mesher's remesh has too few vertices per centimetre)
mesh.data.calc_loop_triangles()
TRI = np.array([t.vertices[:] for t in mesh.data.loop_triangles]); P3 = V[TRI]
area = np.linalg.norm(np.cross(P3[:, 1] - P3[:, 0], P3[:, 2] - P3[:, 0]), axis=1) / 2
rng = np.random.default_rng(468); pick = rng.choice(len(TRI), 600000, p=area / area.sum())
u, w = rng.random(len(pick)), rng.random(len(pick)); f = u + w > 1; u[f], w[f] = 1 - u[f], 1 - w[f]
SP = P3[pick, 0] + u[:, None] * (P3[pick, 1] - P3[pick, 0]) + w[:, None] * (P3[pick, 2] - P3[pick, 0])
# the body's axis in x: the head band's median, not the bounding box (creature-015's shield on one side and axe on the other put
# the hips and spine 10 cm off the body, so the walk leaned; Patch 2026-11-28). A prop at head height is only a thin shaft there.
hb = SP[(SP[:, 2] > 0.85 * HEIGHT) & (SP[:, 2] < 0.95 * HEIGHT)]
hx = float(np.median(hb[:, 0])) if len(hb) > 200 else 0.0
if abs(hx) > 0.01:
    V[:, 0] -= hx; SP[:, 0] -= hx; P3[..., 0] -= hx
    for v, p in zip(mesh.data.vertices, V):
        v.co = p
    mesh.data.update()
    print(f'fit_rig: centred on the head band, {hx * 100:+.1f} cm from the bounding box middle')

PROP = opt('--rigid-prop', '')
prop_of = None
if PROP:
    psg = -1 if PROP == 'Right' else 1
    def outer(z_from, z_to):
        out = []
        for z in np.arange(z_from, z_to, 0.01):
            pts = SP[(np.abs(SP[:, 2] - z) < 0.005) & (psg * SP[:, 0] > 0.05)]
            if len(pts) < 6:
                continue
            o = np.sort(psg * pts[:, 0]); cuts = np.where(np.diff(o) > 0.015)[0]
            lo = o[cuts[-1] + 1] if len(cuts) else None
            if lo is None:
                continue
            a = pts[psg * pts[:, 0] >= lo]
            if np.ptp(a[:, 0]) < 0.12:
                out.append([a[:, 0].mean(), a[:, 1].mean(), z])
        return np.array(out)
    low, high = outer(0.05, 0.30 * HEIGHT), outer(0.80 * HEIGHT, HEIGHT)
    if len(low) >= 5 and len(high) >= 3:
        Q = np.r_[low, high]; A = np.c_[Q[:, 2], np.ones(len(Q))]
        cx_, _, _, _ = np.linalg.lstsq(A, Q[:, 0], rcond=None); cy_, _, _, _ = np.linalg.lstsq(A, Q[:, 1], rcond=None)
        ztop = min(float(high[:, 2].max()) + 0.10, HEIGHT); zsh = 0.80 * HEIGHT   # the orb's finial narrows above the last clear slice
        def prop_of(P):
            ax = np.c_[P[:, 2] * cx_[0] + cx_[1], P[:, 2] * cy_[0] + cy_[1]]
            d = np.linalg.norm(P[:, :2] - ax, axis=1)
            return (d < np.where(P[:, 2] > zsh, 0.10, 0.035)) & (P[:, 2] <= ztop)
        keep = ~prop_of(SP)
        rep_prop = {'side': PROP, 'axis_x': [float(v) for v in cx_], 'axis_y': [float(v) for v in cy_], 'top_z': ztop,
                    'samples_removed': int((~keep).sum()), 'low_slices': len(low), 'high_slices': len(high)}
        SPALL = SP; SP = SP[keep]
        print('fit_rig: rigid prop', json.dumps(rep_prop))
    else:
        rep_prop = {'side': PROP, 'found': False, 'low_slices': len(low), 'high_slices': len(high)}
        print('fit_rig: --rigid-prop found no straight prop on that side', rep_prop)

# the template, scaled to this height and centred
T = {k: np.array(v, float) for k, v in json.load(open(tmpl_path)).items()}
tz0 = 0.0; tz1 = T['HeadTop_End'][2] * 1.08          # pose_xbot joints: floor at 0; the crown a little above HeadTop_End
ts = HEIGHT / tz1
T = {k: v * ts for k, v in T.items()}
J = {}
# chest: the mesh's y centre at the template's Spine2 height moves every torso joint in y
zc = T['Spine2'][2]; band = SP[np.abs(SP[:, 2] - zc) < 0.01]
dy = float(np.median(band[:, 1])) - T['Spine2'][1] if len(band) else 0.0
for a, b in (('Hips', 'Hips'), ('Spine02', 'Spine'), ('Spine01', 'Spine1'), ('Spine', 'Spine2'), ('neck', 'Neck'), ('Head', 'Head'), ('head_end', 'HeadTop_End')):
    J[a] = np.array([0.0, T[b][1] + dy, T[b][2]])
J['head_end'][2] = HEIGHT * 0.995
J['headfront'] = J['Head'] + [0, -0.09, 0.06]
rep = {'scale_mesh': s, 'template_scale': ts, 'chest_dy': dy, 'head_band_dx': round(hx, 4)}
if PROP:
    rep['rigid_prop'] = rep_prop

# neck and head from the figure's own front profile (creature-029, 2026-12-02: the template's heights put her Head joint 10 cm below
# the chin and the Neck at her cleavage, so the neck rode the head and the upper chest the neck; Patch: "still shifting weirdly between
# chest and head"). Down the centre column (|x| < 4 cm) the front of the face stands out; at the chin it steps back to the neck, and
# at the top of the sternum it comes forward again. Chin: the largest step back within 2 cm between 78% and 93% of the height; the
# base of the neck: the first slice below the neck's front minimum (within 10 cm) that is 2 cm further forward. The Head joint goes
# 1 cm above the chin, the Neck at the base, and the clavicles and shoulder joints move by the Neck's change. Kept only when the step
# is at least 3 cm, the neck 4-14 cm long and the Head within 15 cm of the template's; otherwise the template's heights stay
# (a helmet, a high collar or a beard hides the chin).
dzn = 0.0
col = SP[np.abs(SP[:, 0]) < 0.04]
zz = np.arange(0.70 * HEIGHT, 0.95 * HEIGHT, 0.01); fr = []
for z in zz:
    b = col[np.abs(col[:, 2] - z) < 0.005]; fr.append(-np.percentile(b[:, 1], 3) if len(b) >= 8 else np.nan)   # facing -Y: forward is -y
fr = np.array(fr); neck_fit = {'used': False}
steps = [(fr[i + 2] - fr[i], i) for i in range(len(zz) - 2) if 0.78 * HEIGHT <= zz[i] <= 0.93 * HEIGHT and not np.isnan(fr[i]) and not np.isnan(fr[i + 2])]
if steps:
    st, i = max(steps); zchin = zz[i + 1]
    below = [j for j in range(i, max(i - 10, -1), -1) if not np.isnan(fr[j])]
    if below:
        jm = min(below, key=lambda j: fr[j]); jb = next((j for j in range(jm - 1, max(jm - 12, -1), -1) if not np.isnan(fr[j]) and fr[j] >= fr[jm] + 0.02), None)
        if jb is not None:
            zhead, zneck = zchin + 0.01, float(zz[jb])
            neck_fit = {'used': False, 'chin_z': round(float(zchin), 3), 'step_m': round(float(st), 3), 'neck_base_z': round(zneck, 3), 'head_z': round(float(zhead), 3),
                        'template_head_z': round(float(J['Head'][2]), 3), 'template_neck_z': round(float(J['neck'][2]), 3)}
            if st >= 0.03 and 0.04 <= zhead - zneck <= 0.14 and abs(zhead - J['Head'][2]) < 0.15:
                dzn = zneck - J['neck'][2]; J['Head'][2] = zhead; J['neck'][2] = zneck; neck_fit['used'] = True
rep['neck_fit'] = neck_fit
if neck_fit['used']:
    J['headfront'] = J['Head'] + [0, -0.09, 0.06]
    print('fit_rig: neck and head from the front profile', json.dumps(neck_fit))

# shoulders: the template's, scaled to the mesh's width at the shoulder joint's height (deltoid flesh beyond the joint ~ 5 cm)
zs = T['LeftArm'][2] + dzn; sl = SP[np.abs(SP[:, 2] - zs) < 0.01]
# only the body's depth: a weapon crossing shoulder height well in front (creature-031's raised sword, 2026-11-28) widened the
# slice and became the "deltoid", putting the shoulder joint 30 cm forward on the blade
core = sl[np.abs(sl[:, 1] - np.median(sl[:, 1])) < 0.2]
if len(core) > 50 and len(core) < len(sl):
    rep['shoulder_slice_dropped'] = int(len(sl) - len(core)); sl = core
half =(np.percentile(sl[:, 0], 99.5) - np.percentile(sl[:, 0], 0.5)) / 2
kx = max(half - 0.05, 0.08) / abs(T['LeftArm'][0]); rep['shoulder_half_width'] = half
for side, sg in (('Left', 1), ('Right', -1)):
    dl = sl[sg * sl[:, 0] > half - 0.08]                       # the deltoid: the outer 8 cm of the shoulder slice
    ya = float(np.median(dl[:, 1])) if len(dl) > 20 else T[side + 'Arm'][1] + dy
    J[side + 'Arm'] = np.array([sg * abs(T[side + 'Arm'][0]) * kx, ya, T[side + 'Arm'][2] + dzn])
    J[side + 'Shoulder'] = np.array([sg * abs(T[side + 'Shoulder'][0]) * kx, T[side + 'Shoulder'][1] + dy, T[side + 'Shoulder'][2] + dzn])

# arms: trace the centreline where the arm stands clear of the body
def clusters(xs, gap=0.015):
    o = np.sort(xs); cuts = np.where(np.diff(o) > gap)[0]
    starts = np.r_[0, cuts + 1]; ends = np.r_[cuts, len(o) - 1]
    return [(o[a], o[b]) for a, b in zip(starts, ends)]

def trace(sg, z_from, z_to, step, prev):
    """Follow the arm's outermost clear cluster slice by slice from z_from toward z_to; stop after 3 slices with no arm near."""
    out = []; miss = 0
    for z in np.arange(z_from, z_to, step):
        pts = SP[(np.abs(SP[:, 2] - z) < 0.005) & (sg * SP[:, 0] > 0.05)]
        c = None
        if len(pts) >= 6:
            cl = clusters(sg * pts[:, 0])
            if len(cl) >= 2:
                lo, hi = cl[-1]; a = pts[(sg * pts[:, 0] >= lo) & (sg * pts[:, 0] <= hi)]; c = a[:, :2].mean(0)
                if prev is not None and np.linalg.norm(c - prev) > 0.03:
                    c = None
        if c is None:
            miss += 1
            if miss >= 3 and out:
                break
            continue
        miss = 0; prev = c; out.append((float(z), float(c[0]), float(c[1]), float(np.ptp(a[:, 0]))))
    return out


def grip_arm(side, sg):
    """The arm holding a rigid prop (--rigid-prop): the hand's tip at the grip, where the body's surface meets the prop's axis between
    60% and 82% of the height (the fist; nothing else is that close to a prop held out beside the body); the wrist a hand's length
    back toward the shoulder; the elbow by two-bone IK with the template's segment lengths, bending down, a little out and back."""
    P = SPALL[(SPALL[:, 2] > 0.40 * HEIGHT) & (SPALL[:, 2] < 0.80 * HEIGHT)]
    ax = np.c_[P[:, 2] * rep_prop['axis_x'][0] + rep_prop['axis_x'][1], P[:, 2] * rep_prop['axis_y'][0] + rep_prop['axis_y'][1]]
    d = np.linalg.norm(P[:, :2] - ax, axis=1)
    near = P[(d > 0.045) & (d < 0.12) & (sg * (P[:, 0] - ax[:, 0]) < 0.02)]   # round the prop, not out past it (the body's side)
    if len(near) < 50:
        raise SystemExit(f'fit_rig: no {side} fist on the prop ({len(near)} samples)')
    hist, edges = np.histogram(near[:, 2], bins=np.arange(0.40 * HEIGHT, 0.80 * HEIGHT + 0.02, 0.02))
    zf = edges[np.argmax(hist)] + 0.01                                       # the fist: the height with the most surface round the prop
    fist = near[np.abs(near[:, 2] - zf) < 0.05]
    G = np.median(fist, 0)
    tl = lambda a, b: np.linalg.norm(T[b] - T[a])
    up, fo = tl(side + 'Arm', side + 'ForeArm'), tl(side + 'ForeArm', side + 'Hand')
    hl = tl(side + 'Hand', side + 'HandMiddle4') if side + 'HandMiddle4' in T else tl(side + 'Hand', side + 'HandMiddle3') * 1.2
    S = J[side + 'Arm']; v = G - S; W = G - v / np.linalg.norm(v) * hl * 0.6
    w = W - S; dd = np.linalg.norm(w); u = w / dd
    pole = np.array([sg * 0.4, 0.5, -1.0]); pole = pole - (pole @ u) * u; pole /= np.linalg.norm(pole)   # the elbow down, a little out and back
    if dd >= up + fo:
        E = S + u * up
    else:
        a = (up * up - fo * fo + dd * dd) / (2 * dd); h = np.sqrt(max(up * up - a * a, 0)); E = S + u * a + pole * h
    J[side + 'ForeArm'], J[side + 'Hand'], J[side + 'HandTip'] = E, W, G
    rep[side + '_arm'] = {'grip': [round(float(x), 3) for x in G], 'fist_samples': int(len(fist)), 'reach_m': round(float(dd), 3),
                          'arm_m': round(float(up + fo), 3), 'wrist': 'a hand back from the grip on the prop'}


def template_arm(side, why):
    """An arm the slices cannot follow (a shield held over it, an axe hanging from it, a cloak round it: creature-015, 024, 030,
    2026-11-27): the elbow, wrist and fingertips at the template's own offsets from the fitted shoulder. The template is a relaxed
    arms-down rest, which these paintings share; bone heat still weights the mesh's own arm to the bones."""
    for j in ('ForeArm', 'Hand', 'HandTip'):
        src = T.get(side + j) if side + j in T else T.get(side + 'HandMiddle4', T[side + 'Hand'])
        J[side + j] = J[side + 'Arm'] + (src - T[side + 'Arm'])
    print(f'fit_rig: WARNING {side} arm not traced ({why}); the template arm from the shoulder instead')
    rep[side + '_arm'] = {'template': True, 'why': why}


TEMPLATE_ARMS = [x for x in opt('--template-arm', '').split(',') if x]   # --template-arm Right[,Left]: skip the trace (creature-015's open ribcage)
MIN_ARM = float(opt('--min-arm', '0.7'))   # a traced arm shorter than this share of the template's takes the template arm (2026-11-28)
for side, sg in (('Left', 1), ('Right', -1)):
    if PROP == side and prop_of is not None:
        grip_arm(side, sg); continue
    if side in TEMPLATE_ARMS:
        template_arm(side, '--template-arm'); continue
    zt = T[side + 'ForeArm'][2]
    for off in (0.0, 0.05, 0.10, 0.15):   # find the arm at the template's elbow height, or a little round it (a bent arm on a staff)
        seed = trace(sg, zt + 0.02 + off, zt - 0.03 - off, -0.01, None)
        if seed:
            break
    if not seed:
        template_arm(side, 'no arm clear of the body near the elbow'); continue
    p0 = np.array(seed[0][1:3])
    tr = trace(sg, seed[0][0], J[side + 'Arm'][2] - 0.04, 0.01, p0)[::-1] + trace(sg, seed[0][0] - 0.01, 0.3, -0.01, p0)
    tr = [t for t in tr]
    tr.sort(key=lambda t: -t[0])
    if len(tr) < 10:
        template_arm(side, f'{len(tr)} slices clear of the body'); continue
    # the tip: the lowest slice still on the arm
    line = [J[side + 'Arm']] + [np.array([t[1], t[2], t[0]]) for t in tr]
    line = np.array(line)
    if len(line) > 7:   # a 5-slice moving average of the traced centres (the shoulder joint and the tip kept)
        sm = line.copy(); ker = np.ones(5) / 5
        for i in range(3):
            sm[3:-2, i] = np.convolve(line[1:, i], ker, mode='same')[2:-2]
        line = sm
    seg = np.linalg.norm(np.diff(line, axis=0), axis=1); arc = np.r_[0, np.cumsum(seg)]
    tl = lambda a, b: np.linalg.norm(T[b] - T[a])
    up, fo = tl(side + 'Arm', side + 'ForeArm'), tl(side + 'ForeArm', side + 'Hand')
    hand = tl(side + 'Hand', side + 'HandMiddle4') if side + 'HandMiddle4' in T else tl(side + 'Hand', side + 'HandMiddle3') * 1.2
    k = arc[-1] / (up + fo + hand)
    if k < MIN_ARM:   # the trace lost the arm against the body or the hair (creature-029: 0.34 and 0.64; 015's right at the axe 0.72):
        # keep the traced direction (an arm hanging close to the body is not the template's A-pose spread) at the template's length
        d = line[-1] - J[side + 'Arm']; d = d / max(np.linalg.norm(d), 1e-6)
        J[side + 'ForeArm'] = J[side + 'Arm'] + d * up; J[side + 'Hand'] = J[side + 'Arm'] + d * (up + fo)
        J[side + 'HandTip'] = J[side + 'Arm'] + d * (up + fo + hand)
        print(f'fit_rig: WARNING {side} arm traced only {k:.2f} of the template ({len(tr)} slices): extended along the trace to the template length')
        rep[side + '_arm'] = {'slices': len(tr), 'scale_vs_template': round(float(k), 3), 'extended': True, 'direction': [round(float(x), 3) for x in d]}
        continue
    at = lambda d: np.array([np.interp(d, arc, line[:, i]) for i in range(3)])
    # the wrist: where the arm's width (across x) falls hardest going down, in the lowest 40% of the traced arm (a cuff, a
    # bracer's flare or the forearm ending at the hand); without a clear drop, the template's proportion
    wz = np.array([t[0] for t in tr]); ww = np.array([t[3] for t in tr]); zlo = wz[-1] + 0.4 * (wz[0] - wz[-1])
    drops = [(ww[i - 1] - ww[i], i) for i in range(1, len(tr)) if wz[i] <= zlo and wz[i] > wz[-1] + 0.05]
    d, i = max(drops) if drops else (0, None)
    # a spread arm (wide A: across more than 0.8 of its fall) with a bare hand has no drop at the wrist: the forearm widens into
    # the palm and thumb there, and the hardest drop is below the thumb, mid-palm (creature-029 v3, 2026-12-02: the wrist joint
    # 11.5 cm out, the thumb left on the forearm). There the wrist is the narrowest slice (3-slice mean) above the hand's widest,
    # both in the lowest 60%, when the hand is at least 40% wider than it and that wrist lies above the drop.
    spread = abs(line[-1, 0] - line[0, 0]) / max(line[0, 2] - line[-1, 2], 1e-6); rise = False
    if spread > 0.8 and len(tr) > 6:
        ws = np.convolve(ww, np.ones(3) / 3, mode='same'); zlo2 = wz[-1] + 0.6 * (wz[0] - wz[-1])
        win = [j for j in range(1, len(tr) - 1) if wz[j] <= zlo2 and wz[j] > wz[-1] + 0.03]
        if win:
            jh = max(win, key=lambda j: ws[j]); above = [j for j in win if wz[j] > wz[jh]]
            jw = min(above, key=lambda j: ws[j]) if above else None
            if os.environ.get('FIT_DEBUG'):
                print('fit_rig: DEBUG', side, 'spread', round(spread, 2), 'hand', round(wz[jh], 3), round(ws[jh], 3), 'wrist', jw and (round(wz[jw], 3), round(ws[jw], 3)),
                      'drop', round(d, 3), 'at', i and round(wz[i], 3))
            if jw is not None and ws[jh] >= 1.4 * ws[jw] and (i is None or d < 0.25 * ww[i - 1] or wz[jw] > wz[i]):
                d, i, rise = ws[jh] - ws[jw], jw, True
    if i is not None and rise:
        zw = wz[i]
        aw = float(np.interp(-zw, -line[:, 2], arc))
        J[side + 'Hand'] = at(aw); J[side + 'ForeArm'] = at(aw * up / (up + fo)); how = f'narrowest above the hand at z {zw:.3f}, the hand {d * 100:.1f} cm wider (spread arm {spread:.2f})'
    elif i is not None and d >= 0.25 * ww[i - 1]:
        zw = (wz[i - 1] + wz[i]) / 2
        aw = float(np.interp(-zw, -line[:, 2], arc))          # arc length at that height (z falls along the line)
        J[side + 'Hand'] = at(aw); J[side + 'ForeArm'] = at(aw * up / (up + fo)); how = f'width drop {d * 100:.1f} cm at z {zw:.3f}'
    else:
        J[side + 'ForeArm'] = at(up * k); J[side + 'Hand'] = at((up + fo) * k); how = 'template proportion'
    J[side + 'HandTip'] = line[-1]
    rep[side + '_arm'] = {'slices': len(tr), 'length_m': round(float(arc[-1]), 3), 'scale_vs_template': round(float(k), 3),
                          'top_z': tr[0][0], 'tip_z': tr[-1][0], 'wrist': how}

# feet: the two clusters near the floor; the ankle over the back third of the shoe, the toe base two thirds forward
low = SP[SP[:, 2] < 0.08]
for side, sg in (('Left', 1), ('Right', -1)):
    f = low[sg * low[:, 0] > 0.02]
    if len(f) < 20:
        raise SystemExit(f'fit_rig: no {side} shoe near the floor')
    back, front = np.percentile(f[:, 1], 95), np.percentile(f[:, 1], 3)    # the figure faces -y
    x = float(np.median(f[:, 0]))
    J[side + 'Foot'] = np.array([x, back + (front - back) * 0.3, T[side + 'Foot'][2]])
    J[side + 'ToeBase'] = np.array([x, back + (front - back) * 0.72, max(T[side + 'ToeBase'][2], 0.03)])
    J[side + 'ToeEnd'] = np.array([x, front, 0.02])
    J[side + 'UpLeg'] = np.array([sg * max(abs(T[side + 'UpLeg'][0]), 0.06), T[side + 'UpLeg'][1] + dy, T[side + 'UpLeg'][2]])
    r = (T[side + 'UpLeg'][2] - T[side + 'Leg'][2]) / (T[side + 'UpLeg'][2] - T[side + 'Foot'][2])
    J[side + 'Leg'] = J[side + 'UpLeg'] + (J[side + 'Foot'] - J[side + 'UpLeg']) * r + [0, -0.015, 0]   # knee a touch forward

# the armature, Meshy's names and hierarchy
arm_data = bpy.data.armatures.new('Armature'); arm = bpy.data.objects.new('Armature', arm_data)
bpy.context.scene.collection.objects.link(arm); bpy.context.view_layer.objects.active = arm
bpy.ops.object.mode_set(mode='EDIT')
EB = arm_data.edit_bones
spec = [('Hips', None, 'Hips', 'Spine02'), ('Spine02', 'Hips', 'Spine02', 'Spine01'), ('Spine01', 'Spine02', 'Spine01', 'Spine'),
        ('Spine', 'Spine01', 'Spine', 'neck'), ('neck', 'Spine', 'neck', 'Head'), ('Head', 'neck', 'Head', 'head_end'),
        ('head_end', 'Head', 'head_end', None), ('headfront', 'Head', 'headfront', None)]
for sd in ('Left', 'Right'):
    spec += [(sd + 'Shoulder', 'Spine', sd + 'Shoulder', sd + 'Arm'), (sd + 'Arm', sd + 'Shoulder', sd + 'Arm', sd + 'ForeArm'),
             (sd + 'ForeArm', sd + 'Arm', sd + 'ForeArm', sd + 'Hand'), (sd + 'Hand', sd + 'ForeArm', sd + 'Hand', sd + 'HandTip'),
             (sd + 'UpLeg', 'Hips', sd + 'UpLeg', sd + 'Leg'), (sd + 'Leg', sd + 'UpLeg', sd + 'Leg', sd + 'Foot'),
             (sd + 'Foot', sd + 'Leg', sd + 'Foot', sd + 'ToeBase'), (sd + 'ToeBase', sd + 'Foot', sd + 'ToeBase', sd + 'ToeEnd')]
for name, parent, h, t in spec:
    b = EB.new(name); b.head = Vector(J[h])
    b.tail = Vector(J[t]) if t else Vector(J[h]) + Vector((0, 0, 0.05))
    if (b.tail - b.head).length < 1e-3:
        b.tail = b.head + Vector((0, 0, 0.03))
    if parent:
        b.parent = EB[parent]
        b.use_connect = False
bpy.ops.object.mode_set(mode='OBJECT')
for b in ('head_end', 'headfront', 'LeftToeBase', 'RightToeBase'):
    arm_data.bones[b].use_deform = b in ('LeftToeBase', 'RightToeBase')
# automatic weights
bpy.ops.object.select_all(action='DESELECT'); mesh.select_set(True); arm.select_set(True); bpy.context.view_layer.objects.active = arm
# bone heat on a watertight proxy (voxel remesh, decimated), then the weights carried to the mesh by nearest-face interpolation:
# heat fails outright on a mesher's non-manifold surface (npc-468: 0 of 40,831 vertices weighted)
proxy = mesh.copy(); proxy.data = mesh.data.copy(); bpy.context.scene.collection.objects.link(proxy)
for m in list(proxy.modifiers):
    proxy.modifiers.remove(m)
rm = proxy.modifiers.new('vox', 'REMESH'); rm.mode = 'VOXEL'; rm.voxel_size = opt('--voxel', 0.008)
dc = proxy.modifiers.new('dec', 'DECIMATE'); dc.ratio = 1.0
bpy.ops.object.select_all(action='DESELECT'); proxy.select_set(True); bpy.context.view_layer.objects.active = proxy
bpy.ops.object.modifier_apply(modifier='vox')
nf = len(proxy.data.polygons); dc.ratio = min(1.0, 60000 / max(nf, 1)); bpy.ops.object.modifier_apply(modifier='dec')
rep['proxy_faces'] = [nf, len(proxy.data.polygons)]
bpy.ops.object.select_all(action='DESELECT'); proxy.select_set(True); arm.select_set(True); bpy.context.view_layer.objects.active = arm
bpy.ops.object.parent_set(type='ARMATURE_AUTO')
rep['proxy_unweighted'] = sum(1 for v in proxy.data.vertices if not any(g.weight > 1e-4 for g in v.groups))
bpy.ops.object.select_all(action='DESELECT'); mesh.select_set(True); arm.select_set(True); bpy.context.view_layer.objects.active = arm
bpy.ops.object.parent_set(type='ARMATURE_NAME')   # empty groups named for the bones, and the armature modifier
dt = mesh.modifiers.new('dt', 'DATA_TRANSFER'); dt.object = proxy; dt.use_vert_data = True
dt.data_types_verts = {'VGROUP_WEIGHTS'}; dt.vert_mapping = 'POLYINTERP_NEAREST'; dt.layers_vgroup_select_src = 'ALL'; dt.layers_vgroup_select_dst = 'NAME'
bpy.ops.object.select_all(action='DESELECT'); mesh.select_set(True); bpy.context.view_layer.objects.active = mesh
bpy.ops.object.modifier_move_to_index(modifier='dt', index=0)
bpy.ops.object.modifier_apply(modifier='dt')
bpy.data.objects.remove(proxy)
groups = {g.index: g.name for g in mesh.vertex_groups}
unw = [v.index for v in mesh.data.vertices if not any(g.weight > 1e-4 for g in v.groups)]
rep['unweighted_after_heat'] = len(unw)
if unw:   # the nearest deforming bone's segment
    segs = [(b.name, np.array(b.head_local), np.array(b.tail_local)) for b in arm_data.bones if b.use_deform]
    for vi in unw:
        p = np.array(mesh.data.vertices[vi].co)
        def dist(sg):
            a, c = sg[1], sg[2]; d = c - a; t = np.clip((p - a) @ d / max(d @ d, 1e-9), 0, 1); return np.linalg.norm(p - (a + t * d))
        nb = min(segs, key=dist)[0]
        g = mesh.vertex_groups.get(nb) or mesh.vertex_groups.new(name=nb); g.add([vi], 1.0, 'REPLACE')
if prop_of is not None:   # the prop wholly on its hand
    PV = np.array([v.co[:] for v in mesh.data.vertices]); pv = np.where(prop_of(PV))[0].tolist()
    for g in mesh.vertex_groups:
        g.remove(pv)
    hg = mesh.vertex_groups.get(PROP + 'Hand') or mesh.vertex_groups.new(name=PROP + 'Hand'); hg.add(pv, 1.0, 'REPLACE')
    rep['rigid_prop']['vertices'] = len(pv)
rep['vertices'] = len(mesh.data.vertices); rep['joints'] = {k: [round(float(x), 4) for x in v] for k, v in J.items()}
bpy.ops.object.select_all(action='DESELECT'); mesh.select_set(True); arm.select_set(True)
bpy.ops.export_scene.gltf(filepath=out, export_format='GLB', use_selection=True, export_animations=False, export_skins=True)
if REPORT:
    json.dump(rep, open(REPORT, 'w'), indent=1)
print('fit_rig:', json.dumps({k: v for k, v in rep.items() if k != 'joints'}))
