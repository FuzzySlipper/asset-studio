"""Headless Blender remesh & decimate kernel.

Usage:
  blender -b -P workers/py/blender/remesh.py -- --in input.glb --out output.glb [--voxel-size 0.015] [--target-tris 12000]
"""
from __future__ import annotations

import argparse
import sys
import bpy


def parse_args() -> argparse.Namespace:
    argv = sys.argv[sys.argv.index("--") + 1 :] if "--" in sys.argv else []
    p = argparse.ArgumentParser(description="Stateless Blender voxel remesh + decimate kernel")
    p.add_argument("--in", dest="in_path", required=True)
    p.add_argument("--out", dest="out_path", required=True)
    p.add_argument("--voxel-size", type=float, default=0.015)
    p.add_argument("--target-tris", type=int, default=12000)
    return p.parse_args(argv)


def main() -> None:
    args = parse_args()
    bpy.ops.wm.read_factory_settings(use_empty=True)
    bpy.ops.import_scene.gltf(filepath=args.in_path)

    meshes = [obj for obj in bpy.context.scene.objects if obj.type == "MESH"]
    if not meshes:
        raise RuntimeError(f"No mesh objects found in {args.in_path}")

    bpy.ops.object.select_all(action="DESELECT")
    for obj in meshes:
        obj.select_set(True)
    bpy.context.view_layer.objects.active = meshes[0]
    if len(meshes) > 1:
        bpy.ops.object.join()

    obj = bpy.context.view_layer.objects.active
    remesh = obj.modifiers.new(name="Remesh", type="REMESH")
    remesh.mode = "VOXEL"
    remesh.voxel_size = args.voxel_size
    remesh.use_smooth_shade = True
    bpy.ops.object.modifier_apply(modifier=remesh.name)

    tri_count = sum(max(1, len(p.vertices) - 2) for p in obj.data.polygons)
    if args.target_tris > 0 and tri_count > args.target_tris:
        dec = obj.modifiers.new(name="Decimate", type="DECIMATE")
        dec.ratio = max(0.02, min(1.0, args.target_tris / float(tri_count)))
        bpy.ops.object.modifier_apply(modifier=dec.name)

    bpy.ops.export_scene.gltf(filepath=args.out_path, export_format="GLB", use_selection=True)


if __name__ == "__main__":
    main()
