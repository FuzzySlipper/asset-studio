"""Blender: retarget a Mixamo clip onto a rig whose rest is not upright (Tripo's werewolf crouch), relative to the clip's mean pose.

    blender -b -P retarget_rest.py -- TARGET.fbx|glb SOURCE.glb OUT.glb [--frames A:B] [--name walk] [--damp UpLeg,Leg,Foot,Toe:0.25]

Each bone's world rotation is the target's rest turned by the source's turn away from its own mean pose over the clip, so the
target's rest stands for the clip's average stride and the hunch stays. The hips keep the clip's bob and sway, scaled by hip
height; the forward travel is dropped (in place). Bones are matched by name."""
import bpy, sys
from mathutils import Quaternion, Vector, Matrix
a = sys.argv[sys.argv.index('--') + 1:]
tgt, src, out = a[:3]
name = a[a.index('--name') + 1] if '--name' in a else 'walk'
damp = {}   # --damp UpLeg,Leg,Foot,Toe:0.25 keeps that share of the swing on bones whose names contain a pattern (the ghost glides)
for spec in [a[i + 1] for i, x in enumerate(a) if x == '--damp']:
    pats, share = spec.rsplit(':', 1); damp.update({p: float(share) for p in pats.split(',')})
bpy.ops.wm.read_factory_settings(use_empty=True)
(bpy.ops.import_scene.fbx(filepath=tgt, automatic_bone_orientation=False) if tgt.endswith('.fbx') else bpy.ops.import_scene.gltf(filepath=tgt))
sc = bpy.context.scene
T = [o for o in sc.objects if o.type == 'ARMATURE'][0]; tmesh = [o for o in sc.objects if o.type == 'MESH']
for ac in list(bpy.data.actions): bpy.data.actions.remove(ac)
before = set(sc.objects)
bpy.ops.import_scene.gltf(filepath=src)
new = [o for o in sc.objects if o not in before]
Sa = [o for o in new if o.type == 'ARMATURE'][0]; sact = Sa.animation_data.action
f0, f1 = (int(round(sact.frame_range[0])), int(sact.frame_range[1]))
if '--frames' in a: f0, f1 = map(int, a[a.index('--frames') + 1].split(':'))
bones = [b.name for b in T.data.bones if b.name in Sa.pose.bones]   # parents come before children
H = 'mixamorig:Hips'
sw = Sa.matrix_world.to_quaternion(); tw = T.matrix_world.to_quaternion()
W, P = {}, {}
for f in range(f0, f1 + 1):
    sc.frame_set(f)
    W[f] = {b: sw @ Sa.pose.bones[b].matrix.to_quaternion() for b in bones}
    P[f] = Sa.matrix_world @ Sa.pose.bones[H].head
def qmean(qs):
    r = qs[0].copy(); acc = Vector((0, 0, 0, 0))
    for q in qs:
        v = Vector(q[:]); acc += v if v.dot(Vector(r[:])) >= 0 else -v
    return Quaternion(tuple(acc)).normalized()   # Vector.normalized() leaves a 4D vector's 4th component alone
frames = list(range(f0, f1 + 1))
M = {b: qmean([W[f][b] for f in frames]) for b in bones}
pm = sum((P[f] for f in frames), Vector()) / len(frames)
tr = P[f1] - P[f0]; tr.z = 0                        # the clip's walking direction, turned onto the target's facing (-y)
C = tr.normalized().rotation_difference(Vector((0, -1, 0))) if tr.length > 0.2 else Quaternion()
print('retarget_rest: clip travel', [round(v, 2) for v in tr], 'turned', round(C.angle * 57.3), 'deg')
W = {f: {b: C @ q for b, q in W[f].items()} for f in W}; P = {f: C @ v for f, v in P.items()}
M = {b: C @ q for b, q in M.items()}; pm = C @ pm
Rt = {b: tw @ T.data.bones[b].matrix_local.to_quaternion() for b in bones}      # target rest, world
Rl = {b: T.data.bones[b].matrix_local.to_quaternion() for b in bones}            # armature space
th = (T.matrix_world @ T.data.bones[H].head_local).z; sh = pm.z
k = th / sh if sh > 0.05 else 1.0
print('retarget_rest: frames', f0, f1, 'hip scale', round(k, 3), 'bones', len(bones))
for o in new: bpy.data.objects.remove(o, do_unlink=True)
for ac in list(bpy.data.actions): bpy.data.actions.remove(ac)   # else the GLB export carries the source clip too (same bone names)
act = bpy.data.actions.new(name); T.animation_data_create(); T.animation_data.action = act
for pb in T.pose.bones: pb.rotation_mode = 'QUATERNION'
for f in frames:
    Wa = {}
    for b in bones:
        D = W[f][b] @ M[b].inverted()
        k_ = next((v for p_, v in damp.items() if p_ in b), None)
        if k_ is not None:
            D = Quaternion().slerp(D, k_)
        Wt = D @ Rt[b]
        Wa[b] = tw.inverted() @ Wt                       # armature space
    for b in bones:
        bone = T.data.bones[b]; pb = T.pose.bones[b]
        if bone.parent and bone.parent.name in Wa:
            q = Rl[b].inverted() @ Rl[bone.parent.name] @ Wa[bone.parent.name].inverted() @ Wa[b]
        else:
            q = Rl[b].inverted() @ Wa[b]
        pb.rotation_quaternion = q; pb.keyframe_insert('rotation_quaternion', frame=f - f0 + 1)
    d = (P[f] - pm) * k; d.y = 0                        # in place: no forward travel (both face -y)
    dl = T.matrix_world.to_3x3().inverted() @ d
    pb = T.pose.bones[H]; pb.location = T.data.bones[H].matrix_local.to_3x3().inverted() @ dl
    pb.keyframe_insert('location', frame=f - f0 + 1)
sc.frame_start, sc.frame_end = 1, f1 - f0 + 1
bpy.ops.object.select_all(action='DESELECT'); T.select_set(True)
for m in tmesh: m.select_set(True)
bpy.ops.export_scene.gltf(filepath=out, export_format='GLB', use_selection=True, export_animations=True, export_animation_mode='ACTIONS')
print('retarget_rest: wrote', out)
