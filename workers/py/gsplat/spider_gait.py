"""Blender: an alternating eight-leg walk, in place, on a spider rig (Tripo's octopod rig, creature-006, 2026-11-26).

    blender -b -P spider_gait.py -- RIG.glb OUT.glb [--sweep 16] [--lift 24] [--frames 32] [--cycles 2] [--bob 0.01] [--name walking]

Patch (2026-11-26): the spider's Tripo octopod walk has its "limbs all over the place", and anymove cannot fit eight-legged walking.
Legs are found as the chains of four or more bones leaving the body sideways (|x| > 5 cm at the chain's end), ordered front to
back on each side; the body faces -y (Blender, z up). Two groups alternate (left 0, right 1, left 2, right 3 and the rest), each
leg sweeping forward at its first bone about the vertical while its second bone lifts it, then pushing back on the ground.
Any clip already in RIG.glb is dropped; OUT.glb carries the rig and mesh with one clip, --name.
"""
import bpy, sys, math
from mathutils import Matrix, Vector

a = sys.argv[sys.argv.index('--') + 1:]
src, out = a[0], a[1]
opt = lambda k, d: type(d)(a[a.index(k) + 1]) if k in a else d
SWEEP, LIFT, N, CYC, BOB, NAME = math.radians(opt('--sweep', 16.0)), math.radians(opt('--lift', 24.0)), opt('--frames', 32), opt('--cycles', 2), opt('--bob', 0.01), opt('--name', 'walking')
bpy.ops.wm.read_factory_settings(use_empty=True); bpy.ops.import_scene.gltf(filepath=src)
sc = bpy.context.scene
for o in list(sc.objects):
    if o.type == 'MESH' and o.name.startswith('Icosphere'):
        bpy.data.objects.remove(o)
arm = [o for o in sc.objects if o.type == 'ARMATURE'][0]
for ac in list(bpy.data.actions):
    bpy.data.actions.remove(ac)
B = arm.data.bones


def chain(b):
    c = [b]
    while len(c[-1].children) == 1:
        c.append(c[-1].children[0])
    return c


body = max(B, key=lambda b: len(b.children))                                  # the bone the legs hang from
legs = [c for c in (chain(k) for k in body.children) if len(c) >= 4 and abs(c[-1].tail_local.x) > 0.05 and abs(c[-1].tail_local.x) > abs(c[0].head_local.x) + 0.1]
L = sorted([c for c in legs if c[-1].tail_local.x > 0], key=lambda c: c[0].head_local.y)
R = sorted([c for c in legs if c[-1].tail_local.x < 0], key=lambda c: c[0].head_local.y)
print('spider_gait: body', body.name, 'legs left', [c[0].name for c in L], 'right', [c[0].name for c in R])
plan = [(c, -1, k % 2) for k, c in enumerate(L)] + [(c, 1, (k + 1) % 2) for k, c in enumerate(R)]
root = [b for b in B if b.parent is None][0]
act = bpy.data.actions.new(NAME); arm.animation_data_create(); arm.animation_data.action = act
for pb in arm.pose.bones:
    pb.rotation_mode = 'QUATERNION'


def turn(pb, axis, ang):
    h = pb.head.copy()                                                          # armature space (armature at identity)
    pb.matrix = Matrix.Translation(h) @ Matrix.Rotation(ang, 4, axis) @ Matrix.Translation(-h) @ pb.matrix
    bpy.context.view_layer.update()


total = N * CYC
for f in range(total + 1):
    for pb in arm.pose.bones:
        pb.rotation_quaternion = (1, 0, 0, 0); pb.location = (0, 0, 0)
    bpy.context.view_layer.update()
    ph = 2 * math.pi * f / N
    for c, side, grp in plan:
        p = ph + grp * math.pi
        c0, c1 = arm.pose.bones[c[0].name], arm.pose.bones[c[1].name]
        turn(c0, Vector((0, 0, 1)), side * SWEEP * math.sin(p))               # forward (-y) while lifted, back on the ground
        out_ = (c[-1].tail_local - c[0].head_local); out_.z = 0; out_.normalize()
        ax = Vector((0, 0, 1)).cross(out_)
        lift = LIFT * max(0.0, math.cos(p))
        tip0 = (c1.matrix @ Matrix.Translation((0, c1.length, 0))).translation.z
        turn(c1, ax, -lift)
        if (c1.matrix @ Matrix.Translation((0, c1.length, 0))).translation.z < tip0 - 1e-6:   # wrong way: lift the other way
            turn(c1, ax, 2 * lift)
        for pb in (c0, c1):
            pb.keyframe_insert('rotation_quaternion', frame=f + 1)
    rp = arm.pose.bones[root.name]
    rp.location = rp.bone.matrix_local.to_3x3().inverted() @ Vector((0, 0, BOB * math.cos(2 * ph)))
    rp.keyframe_insert('location', frame=f + 1)
sc.frame_start, sc.frame_end = 1, total + 1
bpy.ops.object.select_all(action='DESELECT'); arm.select_set(True)
for o in sc.objects:
    if o.type == 'MESH':
        o.select_set(True)
bpy.ops.export_scene.gltf(filepath=out, export_format='GLB', use_selection=True, export_animations=True, export_animation_mode='ACTIONS')
print('spider_gait: wrote', out, 'frames', total + 1)
