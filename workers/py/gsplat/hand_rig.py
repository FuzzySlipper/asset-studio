"""Blender: a skeleton built from hand-placed joint chains, skinned to a mesh, no animation (creature batch 8, 2026-11-30).

    blender -b -P hand_rig.py -- MESH.glb JOINTS.json OUT.glb [--decimate 30000]

For creatures whose motion comes from elsewhere: Mixamo-named chains for retarget_rest.py (a hunched wereboar or gargoyle, a
legless wraith: no Tripo auto rig needed), or a body with eight leg chains of four bones for spider_gait.py (the scorpion).

JOINTS.json:

    {"frame": "gltf",                       # joints as the GLB stores them (y up, the face +z); or "blender" (z up, face -y)
     "chains": [
       {"names": ["mixamorig:Hips", "mixamorig:Spine", ...], "points": [[x,y,z], ...]},   # len(points) = len(names) + 1
       {"names": ["mixamorig:LeftUpLeg", ...], "points": [...], "parent": "mixamorig:Hips"},
       ...]}

Each chain's bones join consecutive points; a chain hangs from "parent" (default: the first chain's first bone, or none for the
first chain). A chain whose names hold "Left" or end "_L" is mirrored (x -> -x, Left -> Right, _L -> _R) unless the right one is
given too. Weights: Blender's bone heat; when it fails on more than a fifth of the mesh, every vertex blends its nearest four
bones by distance (flyer_rig.py's fallback), else the few it misses go to their nearest bone. OUT.glb: the mesh and armature.
"""
import bpy, sys, json, re
import numpy as np
from mathutils import Vector

a = sys.argv[sys.argv.index('--') + 1:]
src, jf, out = a[0], a[1], a[2]
DEC = int(a[a.index('--decimate') + 1]) if '--decimate' in a else 30000
J = json.load(open(jf))
conv = (lambda p: [p[0], -p[2], p[1]]) if J.get('frame', 'blender') == 'gltf' else (lambda p: list(p))
chains = [dict(c, points=[conv(p) for p in c['points']]) for c in J['chains']]
names = {n for c in chains for n in c['names']}
mirror = lambda n: re.sub(r'_L$', '_R', n.replace('Left', 'Right'))
for c in list(chains):
    m = [mirror(n) for n in c['names']]
    if m != c['names'] and not set(m) & names:
        chains.append(dict(c, names=m, points=[[-p[0], p[1], p[2]] for p in c['points']],
                           parent=mirror(c['parent']) if c.get('parent') else None))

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
bpy.ops.object.parent_clear(type='CLEAR_KEEP_TRANSFORM')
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
print('hand_rig: mesh', len(me.data.vertices), 'verts', len(me.data.polygons), 'faces')

ad = bpy.data.armatures.new('rig'); arm = bpy.data.objects.new('rig', ad); sc.collection.objects.link(arm)
bpy.context.view_layer.objects.active = arm; bpy.ops.object.mode_set(mode='EDIT')
E = ad.edit_bones; root = chains[0]['names'][0]
for k, c in enumerate(chains):
    prev = E.get(c['parent']) if c.get('parent') else (None if k == 0 else E.get(root))
    for i, nm in enumerate(c['names']):
        b = E.new(nm); b.head, b.tail = Vector(c['points'][i]), Vector(c['points'][i + 1])
        if (b.tail - b.head).length < 1e-3:
            b.tail = b.head + Vector((0, 0, 0.01))
        b.parent = prev; b.use_connect = i > 0; prev = b
bpy.ops.object.mode_set(mode='OBJECT')
print('hand_rig: bones', len(ad.bones))

bpy.ops.object.select_all(action='DESELECT'); me.select_set(True); arm.select_set(True); bpy.context.view_layer.objects.active = arm
bpy.ops.object.parent_set(type='ARMATURE_AUTO')
segs = [(b.name, b.head_local.copy(), b.tail_local.copy()) for b in ad.bones]
for nm, _, _ in segs:
    if nm not in me.vertex_groups:
        me.vertex_groups.new(name=nm)
X = np.array([v.co[:] for v in me.data.vertices]); nv = len(X)
H = np.array([h[:] for _, h, _ in segs]); T = np.array([t[:] for _, _, t in segs]); AB = T - H
u = np.clip(np.einsum('vbk,bk->vb', X[:, None] - H[None], AB) / np.maximum((AB * AB).sum(1), 1e-12), 0, 1)
D = np.linalg.norm(X[:, None] - (H[None] + u[..., None] * AB[None]), axis=2)
heat = np.array([sum(g.weight for g in v.groups) > 1e-3 for v in me.data.vertices]); loose = int((~heat).sum())
if loose > 0.2 * nv:
    sig = 0.03 * float(np.ptp(X, 0).max()); W = np.exp(-((D - D.min(1, keepdims=True)) / sig) ** 2)
    keep = np.argsort(-W, 1)[:, :4]; W4 = np.take_along_axis(W, keep, 1); W4 /= W4.sum(1, keepdims=True)
    for vg in me.vertex_groups:
        vg.remove(list(range(nv)))
    for i in range(nv):
        for b, w in zip(keep[i], W4[i]):
            if w > 1e-3:
                me.vertex_groups[segs[b][0]].add([i], float(w), 'REPLACE')
    print('hand_rig: bone heat failed on', loose, 'vertices: soft distance weights for all, sigma', round(sig, 4))
else:
    for i in np.where(~heat)[0]:
        me.vertex_groups[segs[int(D[i].argmin())][0]].add([int(i)], 1.0, 'REPLACE')
    print('hand_rig: bone heat left', loose, 'of', nv, 'vertices unweighted -> nearest bone')
bpy.ops.object.select_all(action='DESELECT'); arm.select_set(True); me.select_set(True)
bpy.ops.export_scene.gltf(filepath=out, export_format='GLB', use_selection=True, export_animations=False)
print('hand_rig: wrote', out)
