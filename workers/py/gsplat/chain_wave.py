"""Blender: give a rigged creature a looping move clip made of travelling waves along its bone chains (creature batch 9, 2026-11-30).

    blender -b -P chain_wave.py -- RIG.glb WAVES.json OUT.glb

For bodies that neither walk nor beat wings: the slaughterfish swims (a side-to-side wave down its spine), the lamia slithers (the
same wave down her tail, the upper body swaying over it), the dreugh floats (its crab legs paddle, its tentacles trail and curl).
RIG.glb is hand_rig.py's output (mesh and armature, no clip); the skeleton comes from there, the motion from here.

WAVES.json:

    {"frame": "gltf",                  # axes as the GLB stores them (y up, the face +z); or "blender" (z up, face -y)
     "frames": 24, "cycles": 2,        # frames per cycle (24 fps) and cycles in the clip; the last frame equals the first
     "name": "walking",                # the clip name (creature_playable's --clip OLD=walking)
     "bob": [0, 0.02, 0],              # optional: the root bone moves this far (metres) and back, once per cycle
     "waves": [
       {"bones": ["Spine1", "Spine2", ...],   # a chain, root first
        "axis": [0, 1, 0],             # the world axis each bone turns about at rest (here: up, a side-to-side swing)
        "amp": 8,                      # degrees on the first bone
        "grow": 3,                     # the last bone swings grow x amp (linear along the chain)
        "lag": 0.15,                   # each bone is this fraction of a cycle behind the one before (a travelling wave)
        "phase": 0,                    # cycle fraction added to the whole chain
        "freq": 1,                     # whole waves per cycle (an integer keeps the loop seamless)
        "mirror": true,                # also the Left<->Right / _L<->_R chain, turning the mirrored way (both sides together)
        "mirror_phase": 0.5}]}         # the mirrored chain's extra phase (0.5: alternate, as paddling legs)

Each bone's angle is amp_i * sin(2 pi (freq t - lag i + phase)). The axis is taken in each bone's rest frame, so a chain bent at
rest still swings about the same world direction. Waves on the same bone add. OUT.glb holds the mesh, armature and the clip.
"""
import bpy, sys, json, math, re
from mathutils import Quaternion, Vector

a = sys.argv[sys.argv.index('--') + 1:]
src, wf, out = a[0], a[1], a[2]
W = json.load(open(wf))
conv = (lambda p: Vector((p[0], -p[2], p[1]))) if W.get('frame', 'blender') == 'gltf' else (lambda p: Vector(p))
F, CYC, NAME = int(W.get('frames', 24)), int(W.get('cycles', 2)), W.get('name', 'walking')
mirror = lambda n: re.sub(r'_L$', '_R', n.replace('Left', 'Right')) if ('Left' in n or n.endswith('_L')) else \
    re.sub(r'_R$', '_L', n.replace('Right', 'Left'))

bpy.ops.wm.read_factory_settings(use_empty=True); bpy.ops.import_scene.gltf(filepath=src)
sc = bpy.context.scene
arm = [o for o in sc.objects if o.type == 'ARMATURE'][0]; meshes = [o for o in sc.objects if o.type == 'MESH']
for ac in list(bpy.data.actions):
    bpy.data.actions.remove(ac)
B = arm.data.bones; AW = arm.matrix_world.to_3x3()

waves = []
for w in W['waves']:
    ax = conv(w['axis']).normalized()
    waves.append(dict(w, axis=ax))
    if w.get('mirror'):
        m = [mirror(n) for n in w['bones']]
        if m != w['bones']:   # a reflection x -> -x turns an axial vector (x, y, z) into (x, -y, -z)
            waves.append(dict(w, bones=m, axis=Vector((ax.x, -ax.y, -ax.z)), phase=w.get('phase', 0) + w.get('mirror_phase', 0)))
missing = sorted({n for w in waves for n in w['bones'] if n not in B})
if missing:
    raise SystemExit(f'chain_wave: no such bones {missing}; the rig has {[b.name for b in B]}')

local = {}   # (bone, axis) -> the axis in the bone's rest frame
def laxis(name, ax):
    k = (name, tuple(ax))
    if k not in local:
        local[k] = ((AW @ B[name].matrix_local.to_3x3()).inverted() @ ax).normalized()
    return local[k]

act = bpy.data.actions.new(NAME); arm.animation_data_create(); arm.animation_data.action = act
used = sorted({n for w in waves for n in w['bones']})
root = [b for b in B if b.parent is None][0]
for n in used + [root.name]:
    arm.pose.bones[n].rotation_mode = 'QUATERNION'
bob = conv(W['bob']) if W.get('bob') else None
total = F * CYC
for f in range(total + 1):
    t = (f % total) / F
    rot = {n: Quaternion() for n in used}
    for w in waves:
        k = len(w['bones'])
        for i, n in enumerate(w['bones']):
            amp = w['amp'] * (1 + (w.get('grow', 1) - 1) * (i / (k - 1) if k > 1 else 0))
            ang = math.radians(amp) * math.sin(2 * math.pi * (w.get('freq', 1) * t - w.get('lag', 0) * i + w.get('phase', 0)))
            rot[n] = rot[n] @ Quaternion(laxis(n, w['axis']), ang)
    for n, q in rot.items():
        pb = arm.pose.bones[n]; pb.rotation_quaternion = q; pb.keyframe_insert('rotation_quaternion', frame=f + 1)
    if bob is not None:
        rp = arm.pose.bones[root.name]
        rp.location = (AW @ root.matrix_local.to_3x3()).inverted() @ (bob * math.sin(2 * math.pi * t))
        rp.keyframe_insert('location', frame=f + 1)
sc.frame_start, sc.frame_end = 1, total + 1
sc.render.fps = 24
print('chain_wave:', len(waves), 'waves on', len(used), 'bones,', total + 1, 'frames')
bpy.ops.object.select_all(action='DESELECT'); arm.select_set(True)
for o in meshes:
    o.select_set(True)
bpy.ops.export_scene.gltf(filepath=out, export_format='GLB', use_selection=True, export_animations=True, export_animation_mode='ACTIONS')
print('chain_wave: wrote', out)
