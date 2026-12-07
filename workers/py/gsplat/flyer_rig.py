"""Blender: rig a hovering flyer (bat, harpy, dragonling) from hand-placed joints and give it a wing-beat cycle, in place.

    blender -b -P flyer_rig.py -- MESH.glb JOINTS.json OUT.glb [--frames 20] [--cycles 2] [--amp 45] [--mid -30]
                                  [--bob 0.03] [--tail 10] [--legs 8] [--name walking] [--decimate 30000]

Batch 7 (2026-11-29): the four flyers are painted hovering, wings spread, so their move clip is a wing beat rather than the
imp's walk. Tripo's auto rig has no wing template and anymove reads walks only, so the skeleton is placed by hand.

JOINTS.json, in the mesh's own frame as Blender imports it (z up, the face towards -y), or with "frame": "gltf" as the GLB
stores it (y up, the face towards +z), mesh units:

    {"spine": [[pelvis], [chest], [neck], [head], [head_end]],      # body chain, root first
     "wing_L": [[shoulder], [elbow], [wrist], [tip]],                # left = +x; wing_R mirrors it when absent
     "leg_L": [[hip], [knee], [ankle], [toe]],                       # optional; leg_R mirrors
     "arm_L": [[shoulder], [elbow], [wrist], [hand]],                # optional (dragon forelegs); arm_R mirrors
     "tail": [[base], ..., [tip]]}                                   # optional, from the pelvis back

Wings, legs and arms hang from the spine bone nearest their first joint; the tail from the first spine bone.
Weights: Blender's bone heat, then any vertex it left unweighted goes wholly to its nearest bone; when bone heat fails on more
than a fifth of the mesh (many loose pieces, such as the harpy's feathers), every vertex blends its nearest four bones by distance.

The beat: each wing turns about the body's long axis at the shoulder, mid + amp*cos(phase) degrees from its rest (positive
raises it), with the elbow and wrist following at 0.5 and 0.4 of the swing, a sixth and a third of a beat later (a travelling
wave). The downstroke takes 40% of the beat. The body rises --bob metres on the downstroke, the tail undulates --tail degrees
per bone, legs and arms dangle --legs degrees. OUT.glb holds the mesh, the armature and one clip, --name (default "walking",
the move clip name the playable set expects).
"""
import bpy, sys, math, json
from mathutils import Matrix, Vector

a = sys.argv[sys.argv.index('--') + 1:]
src, jf, out = a[0], a[1], a[2]
opt = lambda k, d: type(d)(a[a.index(k) + 1]) if k in a else d
N, CYC = opt('--frames', 20), opt('--cycles', 2)
AMP, MID = math.radians(opt('--amp', 45.0)), math.radians(opt('--mid', -30.0))
BOB, TAIL, LEGS = opt('--bob', 0.03), math.radians(opt('--tail', 10.0)), math.radians(opt('--legs', 8.0))
NAME, DEC = opt('--name', 'walking'), opt('--decimate', 30000)
J = json.load(open(jf))
if J.pop('frame', 'blender') == 'gltf':   # joints read off the GLB (y up, face +z): to Blender's (x, -z, y)
    J = {k: [[p[0], -p[2], p[1]] for p in v] for k, v in J.items()}
mir = lambda pts: [[-p[0], p[1], p[2]] for p in pts]
for part in ('wing', 'leg', 'arm'):
    if part + '_L' in J and part + '_R' not in J:
        J[part + '_R'] = mir(J[part + '_L'])

bpy.ops.wm.read_factory_settings(use_empty=True); bpy.ops.import_scene.gltf(filepath=src)
sc = bpy.context.scene
for o in list(sc.objects):
    if o.type == 'ARMATURE':
        bpy.data.objects.remove(o)
meshes = [o for o in sc.objects if o.type == 'MESH']
bpy.ops.object.select_all(action='DESELECT')
for o in meshes:
    o.select_set(True)
bpy.context.view_layer.objects.active = meshes[0]
for o in meshes:   # bake parent transforms in, drop the empties
    o.parent and bpy.ops.object.parent_clear(type='CLEAR_KEEP_TRANSFORM')
bpy.ops.object.transform_apply(location=True, rotation=True, scale=True)
if len(meshes) > 1:
    bpy.ops.object.join()
me = bpy.context.view_layer.objects.active
for o in list(sc.objects):
    if o.type == 'EMPTY':
        bpy.data.objects.remove(o)
for vg in list(me.vertex_groups):
    me.vertex_groups.remove(vg)
if DEC and len(me.data.polygons) > DEC:
    m = me.modifiers.new('dec', 'DECIMATE'); m.ratio = DEC / len(me.data.polygons)
    bpy.ops.object.modifier_apply(modifier=m.name)
bpy.ops.object.mode_set(mode='EDIT'); bpy.ops.mesh.select_all(action='SELECT'); bpy.ops.mesh.remove_doubles(threshold=1e-4)
bpy.ops.object.mode_set(mode='OBJECT')
print('flyer_rig: mesh', me.name, len(me.data.vertices), 'verts', len(me.data.polygons), 'faces')

# --- armature
ad = bpy.data.armatures.new('flyer'); arm = bpy.data.objects.new('flyer', ad); sc.collection.objects.link(arm)
bpy.context.view_layer.objects.active = arm; bpy.ops.object.mode_set(mode='EDIT')
E = ad.edit_bones; chains = {}


def build(key, pts, parent, names):
    bs = []
    for i in range(len(pts) - 1):
        b = E.new(names[i] if i < len(names) else f'{key}_{i}')
        b.head, b.tail = Vector(pts[i]), Vector(pts[i + 1])
        if (b.tail - b.head).length < 1e-3:
            b.tail = b.head + Vector((0, 0, 0.01))
        b.parent = bs[-1] if bs else parent
        b.use_connect = bool(bs)
        bs.append(b)
    chains[key] = [b.name for b in bs]
    return bs


sp = J['spine']
spn = ['pelvis', 'spine', 'chest', 'neck', 'head'] if len(sp) == 6 else ['pelvis', 'chest', 'neck', 'head'] if len(sp) == 5 else []
if len(sp) - 1 > len(spn):
    spn = [f'spine_{i}' for i in range(len(sp) - 2)] + ['head']
spine = build('spine', sp, None, spn)


def nearest_spine(p):
    p = Vector(p)
    return min(spine, key=lambda b: (p - (b.head + b.tail) / 2).length)


for part, nm in (('wing', ['shoulder', 'forewing', 'hand', 'tip']), ('leg', ['thigh', 'shin', 'foot', 'toe']), ('arm', ['upperarm', 'forearm', 'paw', 'claw'])):
    for s in 'LR':
        k = f'{part}_{s}'
        if k in J:
            build(k, J[k], nearest_spine(J[k][0]) if part != 'leg' else spine[0], [f'{x}_{s}' for x in nm])
if 'tail' in J:
    build('tail', J['tail'], spine[0], [f'tail_{i}' for i in range(len(J['tail']) - 1)])
bpy.ops.object.mode_set(mode='OBJECT')
print('flyer_rig: bones', {k: len(v) for k, v in chains.items()})

# --- weights
bpy.ops.object.select_all(action='DESELECT'); me.select_set(True); arm.select_set(True); bpy.context.view_layer.objects.active = arm
bpy.ops.object.parent_set(type='ARMATURE_AUTO')
segs = [(b.name, b.head_local.copy(), b.tail_local.copy()) for b in ad.bones]
for nm, _, _ in segs:
    if nm not in me.vertex_groups:
        me.vertex_groups.new(name=nm)
import numpy as np
X = np.array([v.co[:] for v in me.data.vertices]); nv = len(X)
H = np.array([h[:] for _, h, _ in segs]); T = np.array([t[:] for _, _, t in segs]); AB = T - H
u = np.clip(np.einsum('vbk,bk->vb', X[:, None] - H[None], AB) / np.maximum((AB * AB).sum(1), 1e-12), 0, 1)
D = np.linalg.norm(X[:, None] - (H[None] + u[..., None] * AB[None]), axis=2)          # vertex to bone segment
heat = np.array([sum(g.weight for g in v.groups) > 1e-3 for v in me.data.vertices])
loose = int((~heat).sum())
if loose > 0.2 * nv:   # bone heat failed (loose feathers: the harpy): soft blend of the nearest bones by distance, everywhere
    sig = 0.03 * float(np.ptp(X, 0).max()); W = np.exp(-((D - D.min(1, keepdims=True)) / sig) ** 2)
    keep = np.argsort(-W, 1)[:, :4]; W4 = np.take_along_axis(W, keep, 1); W4 /= W4.sum(1, keepdims=True)
    for vg in me.vertex_groups:
        vg.remove(list(range(nv)))
    for i in range(nv):
        for b, w in zip(keep[i], W4[i]):
            if w > 1e-3:
                me.vertex_groups[segs[b][0]].add([i], float(w), 'REPLACE')
    print('flyer_rig: bone heat failed on', loose, 'vertices: soft distance weights for all, sigma', round(sig, 4))
else:
    for i in np.where(~heat)[0]:
        me.vertex_groups[segs[int(D[i].argmin())][0]].add([int(i)], 1.0, 'REPLACE')
    print('flyer_rig: bone heat left', loose, 'of', len(me.data.vertices), 'vertices unweighted -> nearest bone')

# --- the beat
act = bpy.data.actions.new(NAME); arm.animation_data_create(); arm.animation_data.action = act
P = arm.pose.bones
for pb in P:
    pb.rotation_mode = 'QUATERNION'


def turn(pb, axis, ang):
    h = pb.head.copy()
    pb.matrix = Matrix.Translation(h) @ Matrix.Rotation(ang, 4, axis) @ Matrix.Translation(-h) @ pb.matrix
    bpy.context.view_layer.update()


def tipz(pb):
    return (pb.matrix @ Matrix.Translation((0, pb.length, 0))).translation.z


fwd = (Vector(sp[1]) - Vector(sp[0])); fwd.z = 0
fwd = fwd.normalized() if fwd.length > 1e-6 else Vector((0, -1, 0))   # the body's long axis, level
signs = {}


def raise_sign(pb, axis):
    """+1 if turning pb about axis by a small positive angle lifts its tip, else -1 (found once, at rest)."""
    if pb.name not in signs:
        z0 = tipz(pb); turn(pb, axis, 0.05); z1 = tipz(pb); turn(pb, axis, -0.05)
        signs[pb.name] = 1 if z1 > z0 else -1
    return signs[pb.name]


def warp(ph):
    """beat phase 0..2pi with the downstroke (cos falling from +1 to -1) taking 40% of the beat."""
    f = (ph / (2 * math.pi)) % 1.0
    return math.pi * f / 0.4 if f < 0.4 else math.pi + math.pi * (f - 0.4) / 0.6


total = N * CYC
root = P[chains['spine'][0]]
for f in range(total + 1):
    for pb in P:
        pb.rotation_quaternion = (1, 0, 0, 0); pb.location = (0, 0, 0)
    bpy.context.view_layer.update()
    ph = 2 * math.pi * f / N
    for s in 'LR':
        ch = chains.get(f'wing_{s}', [])
        for i, (nm, gain, lag) in enumerate(zip(ch, (1.0, 0.5, 0.4), (0.0, math.pi / 3, 2 * math.pi / 3))):
            pb = P[nm]; ang = (MID if i == 0 else 0.0) + gain * AMP * math.cos(warp(ph - lag))
            turn(pb, fwd, raise_sign(pb, fwd) * ang)
        for part in ('leg', 'arm'):
            for i, nm in enumerate(chains.get(f'{part}_{s}', [])[:2]):
                side = Vector((1, 0, 0)); turn(P[nm], side, LEGS * (0.6 if i else 1.0) * math.sin(warp(ph) - 0.8 - 0.5 * i))
    for i, nm in enumerate(chains.get('tail', [])):
        side = fwd.cross(Vector((0, 0, 1)))
        turn(P[nm], side, TAIL * math.sin(warp(ph) - 1.0 - 0.6 * i))
    hd = chains['spine'][-1]; turn(P[hd], fwd.cross(Vector((0, 0, 1))), 0.3 * TAIL * math.sin(warp(ph) + 0.5))
    z = BOB * -math.cos(warp(ph) - 0.6)   # low at the top of the stroke, rising through the downstroke
    root.location = root.bone.matrix_local.to_3x3().inverted() @ Vector((0, 0, z))
    for pb in P:
        pb.keyframe_insert('rotation_quaternion', frame=f + 1)
    root.keyframe_insert('location', frame=f + 1)
sc.frame_start, sc.frame_end = 1, total + 1
bpy.ops.object.select_all(action='DESELECT'); arm.select_set(True); me.select_set(True)
bpy.ops.export_scene.gltf(filepath=out, export_format='GLB', use_selection=True, export_animations=True, export_animation_mode='ACTIONS')
print('flyer_rig: wrote', out, 'frames', total + 1, 'signs', signs)
