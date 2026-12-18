"""Shared helper for tapered arthropod leg segments aligned strictly along their glTF Y-up bone vectors."""

from __future__ import annotations

import math
import sand3d as s3d
from mathutils import Vector


def _gltf_to_blender(v: tuple[float, float, float]) -> Vector:
    """Inverse of (x, y, z)_b -> (x, z, -y)_g: (gx, gy, gz) -> (gx, -gz, gy)_b."""
    return Vector((float(v[0]), -float(v[2]), float(v[1])))


def build_bug_leg_segment(
    name: str,
    end_gltf: tuple[float, float, float],
    d_start: float,
    d_end: float,
    *,
    zone: str = "dorsalChitin",
    trim_zone: str = "ventralPlates",
    add_spur: bool = False,
):
    s3d.units("m")
    s3d.facets(8)

    end_b = _gltf_to_blender(end_gltf)
    length = end_b.length
    direction = end_b.normalized()
    # Compute Blender rotation aligning +Z axis onto `direction`
    quat = Vector((0.0, 0.0, 1.0)).rotation_difference(direction)
    euler_deg = tuple(math.degrees(a) for a in quat.to_euler("XYZ"))

    shaft = s3d.cone(f"{name}_shaft", d_start, length, d2=d_end)
    s3d.at(shaft, rx=euler_deg[0], ry=euler_deg[1], rz=euler_deg[2])
    shaft["parabot_zone"] = zone

    # Overlapping chitin collar ring near proximal base
    collar = s3d.cylinder(f"{name}_collar", d_start * 1.12, min(0.032, length * 0.22))
    s3d.at(collar, rx=euler_deg[0], ry=euler_deg[1], rz=euler_deg[2])
    collar["parabot_zone"] = trim_zone

    parts = [shaft, collar]
    if add_spur:
        mid_b = end_b * 0.55
        spur = s3d.cone(f"{name}_spur", d_start * 0.55, 0.045, d2=0.008)
        s3d.at(spur, x=mid_b.x, y=mid_b.y, z=mid_b.z, rx=euler_deg[0] + 35, ry=euler_deg[1], rz=euler_deg[2])
        spur["parabot_zone"] = trim_zone
        parts.append(spur)

    root = s3d.group(name, *parts)
    return root, end_b
