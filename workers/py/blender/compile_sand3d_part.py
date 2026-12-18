#!/usr/bin/env python3
"""Quarantined headless Blender compiler: compiles `*.sand3d.py` part scripts into
low-poly `.glb` + `parabot-part/1` `.part.json` modules.

Stateless, typed-I/O compute kernel (no CMS, no HTTP server).

Usage:
  PYTHONPATH=/home/agent/.local/lib/sand3d-py313 \\
    blender --background --python-use-system-env --python workers/py/blender/compile_sand3d_part.py -- \\
      --script path/to/part.sand3d.py --out-dir path/to/out [--json]

  PYTHONPATH=/home/agent/.local/lib/sand3d-py313 \\
    blender --background --python-use-system-env --python workers/py/blender/compile_sand3d_part.py -- \\
      --batch path/to/sources_dir --out-dir path/to/out [--index path/to/out/index.json] [--json]
"""

from __future__ import annotations

import argparse
import importlib.util
import json
import math
import os
import re
import sys
from pathlib import Path
from typing import Any

import bmesh
import bpy
from mathutils import Matrix, Vector

try:
    import sand3d as s3d
except ImportError as exc:
    raise SystemExit(
        "compile_sand3d_part.py requires sand3d on PYTHONPATH "
        "(run Blender with --python-use-system-env)"
    ) from exc


SNAKE_RE = re.compile(r"^[a-z][a-z0-9_]*$")
SLUG_RE = re.compile(r"^[a-z0-9][a-z0-9_-]*$")

VALID_ZONES = {
    "primaryArmor",
    "secondaryTrim",
    "frameJoints",
    "emissiveOptics",
    "dorsalChitin",
    "ventralPlates",
    "jointMembrane",
    "emissiveAccents",
    "stumpInterior",
}

DEFAULT_ZONE_LOOKS: dict[str, dict[str, Any]] = {
    "primaryArmor": {"color": "#c88a2e", "metalness": 0.45, "roughness": 0.48, "emissive": None},
    "secondaryTrim": {"color": "#3d444d", "metalness": 0.55, "roughness": 0.42, "emissive": None},
    "frameJoints": {"color": "#252930", "metalness": 0.85, "roughness": 0.36, "emissive": None},
    "emissiveOptics": {"color": "#64e8ff", "metalness": 0.05, "roughness": 0.18, "emissive": "#4fd8ff", "emissiveIntensity": 2.4},
    "dorsalChitin": {"color": "#2e6b4f", "metalness": 0.12, "roughness": 0.28, "emissive": None},
    "ventralPlates": {"color": "#7b6c4a", "metalness": 0.04, "roughness": 0.56, "emissive": None},
    "jointMembrane": {"color": "#2d2822", "metalness": 0.0, "roughness": 0.78, "emissive": None},
    "emissiveAccents": {"color": "#a8ff4a", "metalness": 0.05, "roughness": 0.22, "emissive": "#9cff3a", "emissiveIntensity": 2.2},
    "stumpInterior": {"color": "#2a2320", "metalness": 0.65, "roughness": 0.52, "emissive": None},
}


def _hex_to_linear_rgb(hex_str: str) -> tuple[float, float, float]:
    h = hex_str.lstrip("#")
    r, g, b = (int(h[i : i + 2], 16) / 255.0 for i in (0, 2, 4))

    def srgb_to_lin(c: float) -> float:
        return c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4

    return (srgb_to_lin(r), srgb_to_lin(g), srgb_to_lin(b))


def _round3(v: tuple[float, float, float] | list[float] | Vector) -> list[float]:
    return [round(float(v[0]), 6) + 0.0, round(float(v[1]), 6) + 0.0, round(float(v[2]), 6) + 0.0]


def _blender_to_gltf_vec(v: Vector | tuple[float, float, float] | list[float]) -> list[float]:
    """Convert Blender Z-up (`+X` left, `-Y` forward, `+Z` up) to glTF Y-up (`+X` left, `+Y` up, `+Z` forward)."""
    return _round3((float(v[0]), float(v[2]), -float(v[1])))


def _slug_to_snake(slug: str) -> str:
    s = re.sub(r"[^a-z0-9]+", "_", slug.lower()).strip("_")
    if not s or not s[0].isalpha():
        s = "part_" + s
    return s


def _reset_scene() -> None:
    bpy.ops.wm.read_factory_settings(use_empty=True)
    # Clear sand3d material caches between batch runs
    if hasattr(s3d, "materials"):
        if hasattr(s3d.materials, "FUNCTIONS"):
            s3d.materials.FUNCTIONS.clear()
    s3d.units("m")
    s3d.facets(10)


def tag_zone(obj: Any, zone_name: str) -> Any:
    """Tag a sand3d Object, Handle, or nested list/tuple of objects with a canonical Parabot material zone."""
    if zone_name not in VALID_ZONES:
        raise ValueError(f"Unknown Parabot material zone {zone_name!r}; expected one of {sorted(VALID_ZONES)}")
    if isinstance(obj, s3d.Handle):
        obj = obj.root
    if isinstance(obj, (list, tuple)):
        for item in obj:
            tag_zone(item, zone_name)
        return obj
    if isinstance(obj, bpy.types.Object):
        obj["parabot_zone"] = zone_name
    return obj


def _get_or_create_zone_material(zone_name: str) -> bpy.types.Material:
    mat_name = f"zone:{zone_name}"
    existing = bpy.data.materials.get(mat_name)
    if existing is not None:
        return existing
    mat = bpy.data.materials.new(name=mat_name)
    if mat.node_tree is None:
        mat.use_nodes = True
    nt = mat.node_tree
    bsdf = next((n for n in nt.nodes if n.type == "BSDF_PRINCIPLED"), None)
    if bsdf is None:
        bsdf = nt.nodes.new("ShaderNodeBsdfPrincipled")
    look = DEFAULT_ZONE_LOOKS.get(zone_name, DEFAULT_ZONE_LOOKS["primaryArmor"])
    r, g, b = _hex_to_linear_rgb(look["color"])
    bsdf.inputs["Base Color"].default_value = (r, g, b, 1.0)
    bsdf.inputs["Metallic"].default_value = float(look["metalness"])
    bsdf.inputs["Roughness"].default_value = float(look["roughness"])
    if look.get("emissive"):
        er, eg, eb = _hex_to_linear_rgb(look["emissive"])
        if "Emission Color" in bsdf.inputs:
            bsdf.inputs["Emission Color"].default_value = (er, eg, eb, 1.0)
        if "Emission Strength" in bsdf.inputs:
            bsdf.inputs["Emission Strength"].default_value = float(look.get("emissiveIntensity", 2.0))
    return mat


def _get_or_create_textured_material(
    mat_name: str,
    image_path: Path,
    roughness: float = 0.45,
    metalness: float = 0.25,
) -> bpy.types.Material:
    existing = bpy.data.materials.get(mat_name)
    if existing is not None:
        return existing
    mat = bpy.data.materials.new(name=mat_name)
    if mat.node_tree is None:
        mat.use_nodes = True
    nt = mat.node_tree
    bsdf = next((n for n in nt.nodes if n.type == "BSDF_PRINCIPLED"), None)
    if bsdf is None:
        bsdf = nt.nodes.new("ShaderNodeBsdfPrincipled")
    tex_node = nt.nodes.new("ShaderNodeTexImage")
    img = bpy.data.images.load(str(image_path.resolve()), check_existing=True)
    try:
        img.colorspace_settings.name = "sRGB"
    except Exception:
        pass
    img.pack()
    tex_node.image = img
    nt.links.new(tex_node.outputs["Color"], bsdf.inputs["Base Color"])
    bsdf.inputs["Metallic"].default_value = float(metalness)
    bsdf.inputs["Roughness"].default_value = float(roughness)
    return mat


def _find_inherited_zone(obj: bpy.types.Object) -> str | None:
    cur: bpy.types.Object | None = obj
    while cur is not None:
        z = cur.get("parabot_zone")
        if isinstance(z, str) and z in VALID_ZONES:
            return z
        cur = cur.parent
    return None


def _collect_mesh_objects(root_obj: Any) -> list[bpy.types.Object]:
    if isinstance(root_obj, s3d.Handle):
        root_obj = root_obj.root
    if isinstance(root_obj, (list, tuple)):
        out: list[bpy.types.Object] = []
        for item in root_obj:
            out.extend(_collect_mesh_objects(item))
        return out
    if not isinstance(root_obj, bpy.types.Object):
        raise ValueError(f"Expected bpy.types.Object or s3d.Handle, got {type(root_obj).__name__}")
    out = []
    if root_obj.type == "MESH":
        out.append(root_obj)
    for child in root_obj.children_recursive:
        if child.type == "MESH":
            out.append(child)
    return out


def _bake_vertex_wear(bm: bmesh.types.BMesh) -> None:
    """Compute crisp hard-surface edge-wear / cavity grayscale factor into vertex-corner attribute `Col`."""
    bm.verts.ensure_lookup_table()
    bm.edges.ensure_lookup_table()
    bm.faces.ensure_lookup_table()
    bm.normal_update()

    vert_factor: list[float] = [0.82] * len(bm.verts)
    for v in bm.verts:
        if not v.link_edges:
            continue
        convex_acc = 0.0
        count = 0
        for e in v.link_edges:
            if len(e.link_faces) == 2:
                f0, f1 = e.link_faces[0], e.link_faces[1]
                n0, n1 = f0.normal, f1.normal
                dot = max(-1.0, min(1.0, n0.dot(n1)))
                angle = math.acos(dot)
                if angle > 1e-3:
                    # Signed convexity: vector from face0 center to face1 center dotted with n0
                    c0 = f0.calc_center_median()
                    c1 = f1.calc_center_median()
                    sign = -1.0 if (c1 - c0).dot(n0) > 0.0 else 1.0
                    convex_acc += sign * (angle / math.pi)
                    count += 1
        if count > 0:
            avg = convex_acc / count
            # Convex edges -> up to 1.0 highlight; concave creases -> down to 0.56 shadow
            val = max(0.55, min(1.0, 0.82 + avg * 0.45))
            vert_factor[v.index] = val

    color_layer = bm.loops.layers.float_color.get("Col")
    if color_layer is None:
        color_layer = bm.loops.layers.float_color.new("Col")

    for face in bm.faces:
        for loop in face.loops:
            c = vert_factor[loop.vert.index]
            loop[color_layer] = (c, c, c, 1.0)


C_BLENDER_TO_GLTF = Matrix.Rotation(-math.pi / 2.0, 4, "X")
C_GLTF_TO_BLENDER = C_BLENDER_TO_GLTF.inverted()


def _extract_frame_matrix_blender(val: Any) -> Matrix:
    if val is None:
        return Matrix.Identity(4)
    if isinstance(val, s3d.Frame):
        return val.matrix.copy()
    if isinstance(val, Matrix):
        return val.copy()
    if isinstance(val, Vector):
        return Matrix.Translation(val)
    if isinstance(val, (list, tuple)) and len(val) == 3:
        return Matrix.Translation(Vector((float(val[0]), float(val[1]), float(val[2]))))
    raise ValueError(f"Unsupported frame/origin value: {val!r}")


def _relative_frame_to_gltf_pos_rot(
    sock_mat_b: Matrix,
    mount_inv_b: Matrix,
) -> tuple[list[float], list[float] | None]:
    """Convert a child socket's full 4x4 Blender frame relative to `MOUNT` into glTF Y-up position & Euler deg.

    Uses Blender's extrinsic `ZYX` (`Rx(x) @ Ry(y) @ Rz(z)`), which matches Three.js intrinsic `Euler(x, y, z, 'XYZ')`.
    """
    rel_b = mount_inv_b @ sock_mat_b
    rel_g = C_BLENDER_TO_GLTF @ rel_b @ C_GLTF_TO_BLENDER
    pos_g = _round3(rel_g.to_translation())
    euler = rel_g.to_3x3().to_euler("ZYX")
    rot_deg = [
        round(math.degrees(float(euler.x)), 4) + 0.0,
        round(math.degrees(float(euler.y)), 4) + 0.0,
        round(math.degrees(float(euler.z)), 4) + 0.0,
    ]
    has_rot = any(abs(a) > 1e-4 for a in rot_deg)
    return pos_g, (rot_deg if has_rot else None)


def _resolve_socket_entry(name: str, spec: Any, mount_inv_b: Matrix) -> dict[str, Any]:
    if not SNAKE_RE.match(name):
        raise ValueError(f"Socket name {name!r} violates lowercase snake_case contract (no dots)")
    if isinstance(spec, s3d.Frame):
        pos, rot_deg = _relative_frame_to_gltf_pos_rot(spec.matrix, mount_inv_b)
        out: dict[str, Any] = {"position": pos, "role": "structural"}
        if rot_deg is not None:
            out["rotationDeg"] = rot_deg
        return out
    if isinstance(spec, (list, tuple)) and len(spec) == 3:
        pos, _ = _relative_frame_to_gltf_pos_rot(
            Matrix.Translation(Vector((float(spec[0]), float(spec[1]), float(spec[2])))),
            mount_inv_b,
        )
        return {"position": pos, "role": "structural"}
    if isinstance(spec, dict):
        space = spec.get("space", "blender")
        derived_rot: list[float] | None = None
        if "frame" in spec:
            sock_mat_b = _extract_frame_matrix_blender(spec["frame"])
            pos, derived_rot = _relative_frame_to_gltf_pos_rot(sock_mat_b, mount_inv_b)
        elif "position" in spec:
            p = spec["position"]
            if space == "gltf":
                pos = _round3(p)
            else:
                sock_mat_b = Matrix.Translation(Vector((float(p[0]), float(p[1]), float(p[2]))))
                pos, derived_rot = _relative_frame_to_gltf_pos_rot(sock_mat_b, mount_inv_b)
        else:
            raise ValueError(f"Socket {name!r} dict must specify 'frame' or 'position'")
        out = {
            "position": pos,
            "role": spec.get("role", "structural"),
        }
        if spec.get("rotationDeg") is not None:
            out["rotationDeg"] = [round(float(a), 4) + 0.0 for a in spec["rotationDeg"]]
        elif derived_rot is not None:
            out["rotationDeg"] = derived_rot
        for key in ("jointStyle", "jointRadiusM", "targetBone", "axisLimitsDeg"):
            if key in spec and spec[key] is not None:
                out[key] = spec[key]
        return out
    raise ValueError(f"Unsupported socket definition for {name!r}: {spec!r}")


def compile_script(
    script_path: Path,
    out_dir: Path,
    *,
    repo_root: Path | None = None,
    uri_prefix: str = "",
    id_prefix: str = "",
    texture_overrides: dict[str, tuple[str, Path, float, float]] | None = None,
    uv_scale_override: float | None = None,
) -> dict[str, Any]:
    _reset_scene()

    spec = importlib.util.spec_from_file_location(f"sand3d_part_{script_path.stem}", str(script_path))
    if spec is None or spec.loader is None:
        raise RuntimeError(f"Failed to load script module: {script_path}")
    mod = importlib.util.module_from_spec(spec)
    # Inject convenience helper `tag_zone` into the module namespace
    setattr(mod, "tag_zone", tag_zone)
    spec.loader.exec_module(mod)

    meta = getattr(mod, "PART_META", None)
    if not isinstance(meta, dict):
        raise ValueError(f"{script_path}: must define dict PART_META")

    build_fn = getattr(mod, "BUILD", None) or getattr(mod, "build", None)
    if not callable(build_fn):
        raise ValueError(f"{script_path}: must define callable BUILD() or build()")

    built = build_fn()
    if isinstance(built, dict):
        root_obj = built["root"]
        mount_val = built.get("mount", getattr(mod, "MOUNT", None))
        sockets_val = built.get("sockets", getattr(mod, "SOCKETS", {}))
    else:
        root_obj = built
        mount_val = getattr(mod, "MOUNT", None)
        sockets_val = getattr(mod, "SOCKETS", {})

    part_id = f"{id_prefix}{meta['id']}"
    if not SLUG_RE.match(part_id):
        raise ValueError(f"{script_path}: invalid part id {part_id!r}")
    slot = str(meta["slot"])
    if not SNAKE_RE.match(slot):
        raise ValueError(f"{script_path}: invalid slot {slot!r}")
    attach_to = meta.get("attachTo")
    if attach_to is not None and not SNAKE_RE.match(str(attach_to)):
        raise ValueError(f"{script_path}: invalid attachTo {attach_to!r}")

    node_name = str(meta.get("nodeName") or _slug_to_snake(part_id))
    if not SNAKE_RE.match(node_name):
        raise ValueError(f"{script_path}: invalid nodeName {node_name!r}")

    mount_mat_b = _extract_frame_matrix_blender(mount_val)
    mount_inv_b = mount_mat_b.inverted()

    # Resolve any sand3d materials before merging
    if hasattr(s3d, "materials") and hasattr(s3d.materials, "resolve"):
        s3d.materials.resolve()

    mesh_objs = _collect_mesh_objects(root_obj)
    if not mesh_objs:
        raise ValueError(f"{script_path}: BUILD() produced no mesh objects")

    bpy.context.view_layer.update()

    # Build a single merged BMesh in Blender space shifted by -mount_origin_b,
    # preserving distinct `zone:<name>` materials per source object/face.
    merged_bm = bmesh.new()
    merged_materials: list[bpy.types.Material] = []
    mat_index_by_name: dict[str, int] = {}
    zone_map: dict[str, str] = dict((meta.get("materials") or {}).get("zoneMap") or {})

    default_zone = "dorsalChitin" if meta.get("domain") == "bug" else "primaryArmor"

    def ensure_mat_slot(mat: bpy.types.Material) -> int:
        idx = mat_index_by_name.get(mat.name)
        if idx is not None:
            return idx
        idx = len(merged_materials)
        merged_materials.append(mat)
        mat_index_by_name[mat.name] = idx
        if mat.name.startswith("zone:"):
            z = mat.name[len("zone:") :]
            if z in VALID_ZONES:
                zone_map[mat.name] = z
        return idx

    depsgraph = bpy.context.evaluated_depsgraph_get()

    def resolve_zone_mat(zone_name: str) -> bpy.types.Material:
        if texture_overrides and zone_name in texture_overrides:
            t_name, t_path, t_rough, t_metal = texture_overrides[zone_name]
            return _get_or_create_textured_material(t_name, t_path, t_rough, t_metal)
        return _get_or_create_zone_material(zone_name)

    for obj in mesh_objs:
        inherited_zone = _find_inherited_zone(obj)
        eval_obj = obj.evaluated_get(depsgraph)
        eval_mesh = eval_obj.to_mesh()
        try:
            temp_bm = bmesh.new()
            temp_bm.from_mesh(eval_mesh)
            world_m = mount_inv_b @ obj.matrix_world
            bmesh.ops.transform(temp_bm, matrix=world_m, verts=temp_bm.verts)
            bmesh.ops.triangulate(temp_bm, faces=temp_bm.faces)

            # Map face material indices to merged material slots
            slot_remap: dict[int, int] = {}
            if inherited_zone is not None:
                zmat = resolve_zone_mat(inherited_zone)
                target_idx = ensure_mat_slot(zmat)
                for f in temp_bm.faces:
                    f.material_index = target_idx
            elif len(eval_mesh.materials) > 0:
                for orig_i, m in enumerate(eval_mesh.materials):
                    if m is None:
                        m = resolve_zone_mat(default_zone)
                    slot_remap[orig_i] = ensure_mat_slot(m)
                for f in temp_bm.faces:
                    f.material_index = slot_remap.get(f.material_index, ensure_mat_slot(resolve_zone_mat(default_zone)))
            else:
                zmat = resolve_zone_mat(default_zone)
                target_idx = ensure_mat_slot(zmat)
                for f in temp_bm.faces:
                    f.material_index = target_idx

            # Copy faces/verts into merged_bm
            tmp_mesh = bpy.data.meshes.new("_parabot_tmp")
            temp_bm.to_mesh(tmp_mesh)
            temp_bm.free()
            # Ensure clean triplanar cubic-box UV layer exists for textured PBR materials
            if not tmp_mesh.uv_layers:
                uv_layer = tmp_mesh.uv_layers.new(name="UVMap")
                uv_scale = float(
                    uv_scale_override
                    if uv_scale_override is not None
                    else (meta.get("materials") or {}).get("uvScale", 2.0)
                )
                for poly in tmp_mesh.polygons:
                    n = poly.normal
                    ax, ay, az = abs(n.x), abs(n.y), abs(n.z)
                    for li in poly.loop_indices:
                        v = tmp_mesh.vertices[tmp_mesh.loops[li].vertex_index].co
                        if az >= ax and az >= ay:
                            uv_layer.data[li].uv = (v.x * uv_scale + 0.5, v.y * uv_scale + 0.5)
                        elif ay >= ax:
                            uv_layer.data[li].uv = (v.x * uv_scale + 0.5, v.z * uv_scale + 0.5)
                        else:
                            uv_layer.data[li].uv = (v.y * uv_scale + 0.5, v.z * uv_scale + 0.5)
            merged_bm.from_mesh(tmp_mesh)
            bpy.data.meshes.remove(tmp_mesh)
        finally:
            eval_obj.to_mesh_clear()

    bmesh.ops.recalc_face_normals(merged_bm, faces=merged_bm.faces)

    supports_wear = (meta.get("materials") or {}).get("supportsVertexWear", True)
    if supports_wear:
        _bake_vertex_wear(merged_bm)

    # Compute exact glTF Y-up bounding box across all merged vertices
    min_g = [float("inf"), float("inf"), float("inf")]
    max_g = [float("-inf"), float("-inf"), float("-inf")]
    for v in merged_bm.verts:
        gx, gy, gz = float(v.co.x), float(v.co.z), -float(v.co.y)
        if gx < min_g[0]:
            min_g[0] = gx
        if gy < min_g[1]:
            min_g[1] = gy
        if gz < min_g[2]:
            min_g[2] = gz
        if gx > max_g[0]:
            max_g[0] = gx
        if gy > max_g[1]:
            max_g[1] = gy
        if gz > max_g[2]:
            max_g[2] = gz

    vert_count = len(merged_bm.verts)
    tri_count = len(merged_bm.faces)

    # Create final clean Blender mesh object in an isolated export collection
    final_mesh = bpy.data.meshes.new(node_name)
    merged_bm.to_mesh(final_mesh)
    merged_bm.free()
    for m in merged_materials:
        final_mesh.materials.append(m)

    if supports_wear and "Col" in final_mesh.color_attributes:
        final_mesh.color_attributes.active_color = final_mesh.color_attributes["Col"]
        final_mesh.color_attributes.render_color_index = final_mesh.color_attributes.find("Col")

    export_coll = bpy.data.collections.new("parabot_export")
    bpy.context.scene.collection.children.link(export_coll)
    final_obj = bpy.data.objects.new(node_name, final_mesh)
    export_coll.objects.link(final_obj)

    out_dir.mkdir(parents=True, exist_ok=True)
    glb_path = out_dir / f"{part_id}.glb"

    export_kwargs: dict[str, Any] = {
        "filepath": str(glb_path),
        "export_format": "GLB",
        "collection": export_coll.name,
        "export_yup": True,
        "export_materials": "EXPORT",
        "export_extras": True,
        "export_animations": False,
    }
    if supports_wear:
        export_kwargs["export_vertex_color"] = "NAME"
        export_kwargs["export_vertex_color_name"] = "Col"
    else:
        export_kwargs["export_vertex_color"] = "NONE"

    bpy.ops.export_scene.gltf(**export_kwargs)

    # Build childSockets dict in glTF Y-up space preserving full relative frame rotations
    child_sockets: dict[str, Any] = {}
    if isinstance(sockets_val, dict):
        for s_name, s_spec in sockets_val.items():
            child_sockets[s_name] = _resolve_socket_entry(s_name, s_spec, mount_inv_b)

    # Preserve explicitly authored bone-local collider & debrisPivotLocal verbatim;
    # omit when unauthored so the assembler derives exact canonical bone-local bounds & pivots.
    collider = meta.get("collider")
    damage = json.loads(json.dumps(meta["damage"]))

    source_script_rel = str(script_path)
    if repo_root is not None:
        try:
            source_script_rel = str(script_path.resolve().relative_to(repo_root.resolve())).replace("\\", "/")
        except ValueError:
            source_script_rel = script_path.name

    glb_uri = f"{uri_prefix}{part_id}.glb"
    materials_meta = dict(meta.get("materials") or {})
    has_textured = bool(texture_overrides and any(m.name.startswith("tex:") or m.name.startswith("shared:") for m in merged_materials))
    materials_block: dict[str, Any] = {
        "preserveAuthoredMaterials": bool(materials_meta.get("preserveAuthoredMaterials", False) or has_textured),
        "supportsVertexWear": bool(supports_wear),
        "zoneMap": zone_map,
    }

    part_doc: dict[str, Any] = {
        "schema": "parabot-part/1",
        "id": part_id,
        "label": str(meta["label"]),
        "domain": str(meta["domain"]),
        "families": list(meta["families"]),
        "slot": slot,
        "attachTo": attach_to,
        "source": {
            "kind": "glb",
            "uri": glb_uri,
            "nodeName": node_name,
            "sourceScript": source_script_rel,
            "compiler": "sand3d",
            "facets": int(meta.get("facets", 10)),
        },
        "mountTransform": meta.get("mountTransform") or {"position": [0, 0, 0]},
        "childSockets": child_sockets,
        "materials": materials_block,
        "damage": damage,
        "budget": {
            "vertices": int(vert_count),
            "triangles": int(tri_count),
        },
    }
    if collider is not None:
        part_doc["collider"] = collider

    for optional_key in ("mirrorable", "mirrorOf", "owningBoneLocal", "passThroughBones", "provenance"):
        if optional_key in meta and meta[optional_key] is not None:
            part_doc[optional_key] = meta[optional_key]

    part_json_path = out_dir / f"{part_id}.part.json"
    part_json_path.write_text(json.dumps(part_doc, indent=2) + "\n", encoding="utf-8")

    return {
        "id": part_id,
        "slot": slot,
        "glb": str(glb_path),
        "partJson": str(part_json_path),
        "vertices": vert_count,
        "triangles": tri_count,
        "zones": sorted(set(zone_map.values())),
        "childSockets": sorted(child_sockets.keys()),
    }


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(description="Compile *.sand3d.py part scripts to .glb + .part.json")
    group = parser.add_mutually_exclusive_group(required=True)
    group.add_argument("--script", type=Path, help="Single *.sand3d.py script to compile")
    group.add_argument("--batch", type=Path, help="Directory of *.sand3d.py scripts to compile")
    parser.add_argument("--out-dir", type=Path, required=True, help="Output directory for .glb and .part.json files")
    parser.add_argument("--repo-root", type=Path, default=None, help="Repository root for relative sourceScript paths")
    parser.add_argument("--uri-prefix", type=str, default="", help="Optional prefix for source.uri in .part.json")
    parser.add_argument("--index", type=Path, default=None, help="Optional kit index.json path to write in batch mode")
    parser.add_argument("--id-prefix", type=str, default="", help="Optional prefix for compiled part IDs (e.g. 'tex-')")
    parser.add_argument(
        "--texture-override",
        action="append",
        default=[],
        help="Repeatable zone texture binding: <zone>=<mat_name>:<image_path>[:<roughness>[:<metalness>]]",
    )
    parser.add_argument("--uv-scale", type=float, default=None, help="Optional triplanar UV scale override (cycles/metre)")
    parser.add_argument("--json", action="store_true", help="Emit machine-readable JSON summary to stdout")
    args = parser.parse_args(argv)

    tex_overrides: dict[str, tuple[str, Path, float, float]] = {}
    for raw in args.texture_override:
        if "=" not in raw:
            raise SystemExit(f"Invalid --texture-override {raw!r}: expected zone=mat_name:image_path[:rough:metal]")
        z_name, rest = raw.split("=", 1)
        parts_r = rest.split(":")
        if len(parts_r) < 2:
            raise SystemExit(f"Invalid --texture-override {raw!r}: expected mat_name:image_path")
        # Support mat_name with 'tex:' or 'shared:' prefix (e.g. tex:mecha_armor:/path/img.png:0.4:0.3)
        if parts_r[0] in ("tex", "shared") and len(parts_r) >= 3:
            mat_name = f"{parts_r[0]}:{parts_r[1]}"
            img_path = Path(parts_r[2])
            rough = float(parts_r[3]) if len(parts_r) > 3 and parts_r[3] else 0.45
            metal = float(parts_r[4]) if len(parts_r) > 4 and parts_r[4] else 0.25
        else:
            mat_name = parts_r[0]
            img_path = Path(parts_r[1])
            rough = float(parts_r[2]) if len(parts_r) > 2 and parts_r[2] else 0.45
            metal = float(parts_r[3]) if len(parts_r) > 3 and parts_r[3] else 0.25
        tex_overrides[z_name.strip()] = (mat_name.strip(), img_path, rough, metal)

    repo_root = args.repo_root
    if repo_root is None:
        # Infer repo root (workers/py/blender/compile_sand3d_part.py -> 3 levels up)
        candidate = Path(__file__).resolve().parents[3]
        if (candidate / "packages").is_dir():
            repo_root = candidate

    results: list[dict[str, Any]] = []
    if args.script is not None:
        results.append(
            compile_script(
                args.script.resolve(),
                args.out_dir.resolve(),
                repo_root=repo_root,
                uri_prefix=args.uri_prefix,
                id_prefix=args.id_prefix,
                texture_overrides=tex_overrides or None,
                uv_scale_override=args.uv_scale,
            )
        )
    else:
        scripts = sorted(args.batch.resolve().glob("*.sand3d.py"))
        if not scripts:
            raise SystemExit(f"No *.sand3d.py scripts found in {args.batch}")
        for sp in scripts:
            results.append(
                compile_script(
                    sp,
                    args.out_dir.resolve(),
                    repo_root=repo_root,
                    uri_prefix=args.uri_prefix,
                    id_prefix=args.id_prefix,
                    texture_overrides=tex_overrides or None,
                    uv_scale_override=args.uv_scale,
                )
            )
        if args.index is not None:
            index_doc = {
                "schema": "parabot-kit-index/1",
                "parts": [f"{r['id']}.part.json" for r in results],
            }
            args.index.resolve().write_text(json.dumps(index_doc, indent=2) + "\n", encoding="utf-8")

    summary = {"ok": True, "count": len(results), "parts": results}
    if args.json:
        print(json.dumps(summary, indent=2))
    else:
        for r in results:
            print(
                f"compiled {r['id']} ({r['slot']}): {r['vertices']}v / {r['triangles']}t, "
                f"zones={r['zones']}, sockets={r['childSockets']}"
            )
    return 0


if __name__ == "__main__":
    # Blender passes its own args before `--`
    raw_argv = sys.argv
    script_argv = raw_argv[raw_argv.index("--") + 1 :] if "--" in raw_argv else raw_argv[1:]
    raise SystemExit(main(script_argv))
