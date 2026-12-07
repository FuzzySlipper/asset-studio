"""Headless Blender turntable orbit renderer (shaded + camera metadata).

Usage:
  blender -b -P workers/py/blender/render_orbit.py -- --mesh model.glb --out-dir orbit_guide [--frames 24] [--size 1024]
"""
from __future__ import annotations

import argparse
import json
import math
import os
import sys
import bpy
from mathutils import Vector


def parse_args() -> argparse.Namespace:
    argv = sys.argv[sys.argv.index("--") + 1 :] if "--" in sys.argv else []
    p = argparse.ArgumentParser(description="Stateless Blender orbit guide renderer")
    p.add_argument("--mesh", required=True)
    p.add_argument("--out-dir", required=True)
    p.add_argument("--frames", type=int, default=24)
    p.add_argument("--size", type=int, default=1024)
    p.add_argument("--pitch-deg", type=float, default=0.0)
    return p.parse_args(argv)


def main() -> None:
    args = parse_args()
    os.makedirs(args.out_dir, exist_ok=True)
    bpy.ops.wm.read_factory_settings(use_empty=True)
    bpy.ops.import_scene.gltf(filepath=args.mesh)

    meshes = [o for o in bpy.context.scene.objects if o.type == "MESH"]
    if not meshes:
        raise RuntimeError(f"No mesh objects found in {args.mesh}")

    # Compute combined world bounding box
    mins = Vector((1e9, 1e9, 1e9))
    maxs = Vector((-1e9, -1e9, -1e9))
    for obj in meshes:
        for corner in obj.bound_box:
            wc = obj.matrix_world @ Vector(corner)
            mins.x, mins.y, mins.z = min(mins.x, wc.x), min(mins.y, wc.y), min(mins.z, wc.z)
            maxs.x, maxs.y, maxs.z = max(maxs.x, wc.x), max(maxs.y, wc.y), max(maxs.z, wc.z)
    center = (mins + maxs) * 0.5
    extent = max((maxs - mins).length, 0.5)
    dist = extent * 2.2

    cam_data = bpy.data.cameras.new("OrbitCam")
    cam_data.type = "ORTHO"
    cam_data.ortho_scale = max(maxs.z - mins.z, maxs.x - mins.x, maxs.y - mins.y) * 1.18
    cam_obj = bpy.data.objects.new("OrbitCam", cam_data)
    bpy.context.collection.objects.link(cam_obj)
    bpy.context.scene.camera = cam_obj

    light_data = bpy.data.lights.new("KeyLight", type="SUN")
    light_data.energy = 3.0
    light_obj = bpy.data.objects.new("KeyLight", light_data)
    light_obj.location = (center.x + 2.0, center.y - 2.0, center.z + 3.0)
    bpy.context.collection.objects.link(light_obj)

    scene = bpy.context.scene
    scene.render.engine = "BLENDER_EEVEE_NEXT" if "BLENDER_EEVEE_NEXT" in dir(bpy.types) else "CYCLES"
    scene.render.resolution_x = args.size
    scene.render.resolution_y = args.size
    scene.render.film_transparent = True
    scene.render.image_settings.file_format = "PNG"

    cameras = []
    pitch_rad = math.radians(args.pitch_deg)
    for i in range(args.frames):
        az_deg = (360.0 * i) / float(args.frames)
        az_rad = math.radians(az_deg)
        offset = Vector((
            dist * math.cos(pitch_rad) * math.sin(az_rad),
            -dist * math.cos(pitch_rad) * math.cos(az_rad),
            dist * math.sin(pitch_rad),
        ))
        cam_obj.location = center + offset
        direction = (center - cam_obj.location).normalized()
        cam_obj.rotation_euler = direction.to_track_quat("-Z", "Y").to_euler()
        out_png = os.path.join(args.out_dir, f"frame_{i:03d}.png")
        scene.render.filepath = out_png
        bpy.ops.render.render(write_still=True)
        cameras.append({"frame": i, "azimuth_deg": az_deg, "pitch_deg": args.pitch_deg, "file": os.path.basename(out_png)})

    with open(os.path.join(args.out_dir, "guide.json"), "w", encoding="utf-8") as f:
        json.dump({"size": args.size, "ortho_scale": cam_data.ortho_scale, "center": list(center), "cameras": cameras}, f, indent=2)


if __name__ == "__main__":
    main()
