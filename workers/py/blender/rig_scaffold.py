"""Headless Blender automatic bone-heat rig scaffold kernel.

Usage:
  blender -b -P workers/py/blender/rig_scaffold.py -- --mesh proxy.glb --joints joints.json --out scaffold.glb
"""
from __future__ import annotations

import argparse
import json
import sys
import bpy
from mathutils import Vector


def parse_args() -> argparse.Namespace:
    argv = sys.argv[sys.argv.index("--") + 1 :] if "--" in sys.argv else []
    p = argparse.ArgumentParser(description="Stateless Blender armature bone-heat scaffold kernel")
    p.add_argument("--mesh", required=True)
    p.add_argument("--joints", required=True, help="JSON list of {name, head:[x,y,z], tail:[x,y,z], parent?:str}")
    p.add_argument("--out", required=True)
    return p.parse_args(argv)


def main() -> None:
    args = parse_args()
    bpy.ops.wm.read_factory_settings(use_empty=True)
    bpy.ops.import_scene.gltf(filepath=args.mesh)

    meshes = [o for o in bpy.context.scene.objects if o.type == "MESH"]
    if not meshes:
        raise RuntimeError(f"No mesh objects found in {args.mesh}")

    with open(args.joints, "r", encoding="utf-8") as f:
        joint_specs = json.load(f)

    arm_data = bpy.data.armatures.new("ScaffoldArmature")
    arm_obj = bpy.data.objects.new("ScaffoldArmature", arm_data)
    bpy.context.collection.objects.link(arm_obj)
    bpy.context.view_layer.objects.active = arm_obj
    bpy.ops.object.mode_set(mode="EDIT")

    created = {}
    for spec in joint_specs:
        eb = arm_data.edit_bones.new(spec["name"])
        eb.head = Vector(spec["head"])
        eb.tail = Vector(spec["tail"])
        created[spec["name"]] = eb
    for spec in joint_specs:
        parent_name = spec.get("parent")
        if parent_name and parent_name in created:
            created[spec["name"]].parent = created[parent_name]

    bpy.ops.object.mode_set(mode="OBJECT")
    bpy.ops.object.select_all(action="DESELECT")
    for m in meshes:
        m.select_set(True)
    arm_obj.select_set(True)
    bpy.context.view_layer.objects.active = arm_obj
    bpy.ops.object.parent_set(type="ARMATURE_AUTO")

    bpy.ops.export_scene.gltf(filepath=args.out, export_format="GLB", export_skins=True)


if __name__ == "__main__":
    main()
