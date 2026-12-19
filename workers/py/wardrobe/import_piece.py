#!/usr/bin/env python3
"""Headless Blender compute kernel: import, watertight-remesh, decimate, Smart-UV-unwrap,
and EMIT-bake a raw 3D wardrobe piece (e.g. BLIP-3D, Meshy, Tripo, artist GLB/OBJ) into
the shared Parahuman wardrobe library (`packages/parahuman-data/wardrobe/`).

Usage:
  blender --background --python workers/py/wardrobe/import_piece.py -- \
      --src raw.glb --slot boots --id riding-cuffed --out-dir packages/parahuman-data/wardrobe
"""
import argparse
import datetime
import json
import math
import pathlib
import sys
import bpy
import bmesh

VALID_SLOTS = (
    "boots", "pauldrons", "bracers", "belt", "helmet", "hat", "horns", "hair", "beard",
    "neck", "pack", "satchel", "bandolier", "eyewear", "wings", "tail",
)

GENERIC_SLOT_DEFAULT = {
    "target_tris": 2400,
    "voxel_size": 0.007,
    "mirror": False,
    "fit": {
        "rotDeg": [0.0, 0.0, 0.0],
        "scaleMult": [1.0, 1.0, 1.0],
        "offsetM": [0.0, 0.0, 0.0],
    },
    "attach": {
        "mode": "bone-box",
        "bone": "chest",
        "boxMinM": [-0.14, -0.14, -0.14],
        "boxMaxM": [0.14, 0.14, 0.14],
    },
}

SLOT_DEFAULTS = {
    "boots": {
        "target_tris": 2400,
        "voxel_size": 0.006,
        "mirror": True,
        "fit": {
            "rotDeg": [0.0, 0.0, 0.0],
            "targetHeightM": 0.375,
            "targetWidthM": 0.168,
            "targetLengthM": 0.300,
            "offsetM": [0.0, 0.0005, 0.0],
            "cuffFlare": 0.14,
            "tuckMaxRadM": 0.036,
        },
    },
    "pauldrons": {
        "target_tris": 2200,
        "voxel_size": 0.008,
        "mirror": True,
        "fit": {
            "rotDeg": [0.0, -90.0, -16.0],
            "scaleMult": [1.06, 1.15, 1.06],
            "offsetM": [0.002, -0.004, 0.0],
        },
    },
    "bracers": {
        "target_tris": 1800,
        "voxel_size": 0.008,
        "mirror": True,
        "fit": {
            "rotDeg": [0.0, 0.0, 0.0],
            "scaleMult": [1.05, 1.05, 1.05],
            "offsetM": [0.0, 0.0, 0.0],
        },
    },
    "belt": {
        "target_tris": 1800,
        "voxel_size": 0.008,
        "mirror": False,
        "fit": {
            "rotDeg": [0.0, 0.0, 0.0],
            "scaleMult": [1.03, 1.03, 1.03],
            "offsetM": [0.0, 0.0, 0.0],
        },
    },
    "helmet": {
        "target_tris": 2800,
        "voxel_size": 0.007,
        "mirror": False,
        "fit": {
            "rotDeg": [0.0, 0.0, 0.0],
            "scaleMult": [1.08, 1.08, 1.08],
            "offsetM": [0.0, 0.01, 0.0],
        },
    },
    "hair": {
        "target_tris": 3400,
        "voxel_size": 0.006,
        "mirror": False,
        "fit": {
            "rotDeg": [0.0, 0.0, 0.0],
            "scaleMult": [1.04, 1.04, 1.04],
            "offsetM": [0.0, 0.005, -0.004],
        },
    },
    "beard": {
        "target_tris": 4200,
        "voxel_size": 0.005,
        "mirror": False,
        "fit": {
            "rotDeg": [0.0, 0.0, 0.0],
            "scaleMult": [1.0, 1.0, 1.0],
            "offsetM": [0.0, 0.0, 0.0],
            "tintable": True,
        },
    },
    "hat": {
        "target_tris": 2600,
        "voxel_size": 0.007,
        "mirror": False,
        "fit": {
            "rotDeg": [0.0, 0.0, 0.0],
            "scaleMult": [1.04, 1.04, 1.04],
            "offsetM": [0.0, 0.0, 0.0],
            "hairPolicy": "tuck-crown",
        },
        "attach": {
            "mode": "bone-box",
            "bone": "head",
            "boxMinM": [-0.145, 0.075, -0.155],
            "boxMaxM": [0.145, 0.245, 0.155],
            "hairPolicy": "tuck-crown",
            "tuckCrownYM": 0.095,
            "tuckCrownScale": 0.78,
        },
    },
    "neck": {
        "target_tris": 1800,
        "voxel_size": 0.007,
        "mirror": False,
        "fit": {"rotDeg": [0.0, 0.0, 0.0], "scaleMult": [1.0, 1.0, 1.0], "offsetM": [0.0, 0.0, 0.0]},
        "attach": {"mode": "bone-box", "bone": "neck", "boxMinM": [-0.11, -0.095, -0.095], "boxMaxM": [0.11, 0.045, 0.115]},
    },
    "pack": {
        "target_tris": 2800,
        "voxel_size": 0.008,
        "mirror": False,
        "fit": {"rotDeg": [0.0, 0.0, 0.0], "scaleMult": [1.0, 1.0, 1.0], "offsetM": [0.0, 0.0, 0.0]},
        "attach": {"mode": "bone-box", "bone": "chest", "boxMinM": [-0.16, -0.22, -0.26], "boxMaxM": [0.16, 0.14, -0.07]},
    },
    "satchel": {
        "target_tris": 2200,
        "voxel_size": 0.008,
        "mirror": False,
        "fit": {"rotDeg": [0.0, 0.0, 0.0], "scaleMult": [1.0, 1.0, 1.0], "offsetM": [0.0, 0.0, 0.0]},
        "attach": {"mode": "bone-box", "bone": "hips", "boxMinM": [0.11, -0.18, -0.11], "boxMaxM": [0.27, 0.04, 0.11]},
    },
    "bandolier": {
        "target_tris": 2200,
        "voxel_size": 0.008,
        "mirror": False,
        "fit": {"rotDeg": [0.0, 0.0, 0.0], "scaleMult": [1.0, 1.0, 1.0], "offsetM": [0.0, 0.0, 0.0]},
        "attach": {"mode": "bone-box", "bone": "chest", "boxMinM": [-0.18, -0.22, -0.15], "boxMaxM": [0.18, 0.18, 0.16]},
    },
    "eyewear": {
        "target_tris": 1400,
        "voxel_size": 0.005,
        "mirror": False,
        "fit": {"rotDeg": [0.0, 0.0, 0.0], "scaleMult": [1.0, 1.0, 1.0], "offsetM": [0.0, 0.0, 0.0]},
        "attach": {"mode": "bone-box", "bone": "head", "boxMinM": [-0.078, 0.018, 0.045], "boxMaxM": [0.078, 0.068, 0.125]},
    },
    "horns": {
        "target_tris": 2400,
        "voxel_size": 0.007,
        "mirror": False,
        "fit": {
            "rotDeg": [0.0, 0.0, 0.0],
            "scaleMult": [1.0, 1.0, 1.0],
            "offsetM": [0.0, 0.0, 0.0],
            "hairPolicy": "keep",
            "tintable": True,
        },
        "attach": {
            "mode": "bone-box",
            "bone": "head",
            "boxMinM": [-0.22, 0.085, -0.14],
            "boxMaxM": [0.22, 0.34, 0.14],
            "hairPolicy": "keep",
        },
    },
    "wings": {
        "target_tris": 4200,
        "voxel_size": 0.010,
        "mirror": False,
        "fit": {
            "rotDeg": [0.0, 0.0, 0.0],
            "scaleMult": [1.0, 1.0, 1.0],
            "offsetM": [0.0, 0.0, 0.0],
            "tintable": True,
        },
        "attach": {
            "mode": "bone-box",
            "bone": "chest",
            "boxMinM": [-0.68, -0.34, -0.46],
            "boxMaxM": [0.68, 0.44, -0.08],
        },
    },
    "tail": {
        "target_tris": 2400,
        "voxel_size": 0.008,
        "mirror": False,
        "fit": {
            "rotDeg": [0.0, 0.0, 0.0],
            "scaleMult": [1.0, 1.0, 1.0],
            "offsetM": [0.0, 0.0, 0.0],
            "tintable": True,
        },
        "attach": {
            "mode": "bone-box",
            "bone": "hips",
            "boxMinM": [-0.14, -0.52, -0.62],
            "boxMaxM": [0.14, 0.08, -0.07],
        },
    },
}


def parse_args() -> argparse.Namespace:
    argv = sys.argv
    if "--" in argv:
        argv = argv[argv.index("--") + 1 :]
    else:
        argv = []
    p = argparse.ArgumentParser(description="Import and decimate a wardrobe mesh into Parahuman wardrobe library")
    p.add_argument("--src", required=True, help="Source .glb/.gltf/.obj mesh")
    p.add_argument("--slot", required=True, help="Wardrobe slot name (built-in or custom product slug)")
    p.add_argument("--id", required=True, help="Catalog piece ID (e.g. riding-cuffed)")
    p.add_argument("--out-dir", required=True, help="Wardrobe library root directory")
    p.add_argument("--label", default="", help="Human-readable label")
    p.add_argument("--tags", default="", help="Comma-separated tags")
    p.add_argument("--source", default="manual", help="Provenance tag (blip3d-text, blip3d-image, meshy, tripo, manual)")
    p.add_argument("--prompt", default="", help="Optional generation prompt")
    p.add_argument("--target-tris", type=int, default=0, help="Target triangles (0 = slot default)")
    p.add_argument("--voxel-size", type=float, default=0.0, help="Voxel remesh size in normalized mesh units (0 = slot default)")
    p.add_argument("--uv-angle", type=float, default=78.0, help="Smart UV Project angle limit in degrees")
    p.add_argument("--tex-size", type=int, default=1024, help="Baked standalone albedo PNG resolution")
    p.add_argument("--no-remesh", action="store_true", help="Skip voxel remesh (use for already-clean manifold meshes)")
    p.add_argument("--no-bake", action="store_true", help="Skip Cycles EMIT base-color bake")
    p.add_argument("--source-side", choices=("L", "R"), default="L", help="Which body side the source mesh represents (L or R)")
    p.add_argument("--rot-x", type=float, default=None)
    p.add_argument("--rot-y", type=float, default=None)
    p.add_argument("--rot-z", type=float, default=None)
    p.add_argument("--scale-x", type=float, default=None)
    p.add_argument("--scale-y", type=float, default=None)
    p.add_argument("--scale-z", type=float, default=None)
    p.add_argument("--offset-x", type=float, default=None)
    p.add_argument("--offset-y", type=float, default=None)
    p.add_argument("--offset-z", type=float, default=None)
    return p.parse_args(argv)


def count_uv_islands(mesh_data) -> int:
    uv_layer = mesh_data.uv_layers.active
    if not uv_layer:
        return 0
    # Group face loops sharing exact quantized UV coordinates into connected components
    uv_data = uv_layer.data
    polys = mesh_data.polygons
    n_p = len(polys)
    if n_p == 0:
        return 0
    parent = list(range(n_p))

    def find(a: int) -> int:
        while parent[a] != a:
            parent[a] = parent[parent[a]]
            a = parent[a]
        return a

    def union(a: int, b: int) -> None:
        ra, rb = find(a), find(b)
        if ra != rb:
            parent[rb] = ra

    edge_owner: dict[tuple[tuple[int, int], tuple[int, int]], int] = {}
    for pi, poly in enumerate(polys):
        lids = list(poly.loop_indices)
        k = len(lids)
        qpts = []
        for li in lids:
            u, v = uv_data[li].uv
            qpts.append((int(round(u * 10000)), int(round(v * 10000))))
        for i in range(k):
            a, b = qpts[i], qpts[(i + 1) % k]
            key = (a, b) if a <= b else (b, a)
            prev = edge_owner.get(key)
            if prev is None:
                edge_owner[key] = pi
            else:
                union(prev, pi)
    return len({find(i) for i in range(n_p)})


def keep_largest_island(obj) -> None:
    bpy.ops.object.mode_set(mode="EDIT")
    bm = bmesh.from_edit_mesh(obj.data)
    bm.faces.ensure_lookup_table()
    visited = set()
    comps = []
    for f in bm.faces:
        if f.index in visited:
            continue
        stack = [f]
        comp = []
        visited.add(f.index)
        while stack:
            cur = stack.pop()
            comp.append(cur)
            for e in cur.edges:
                for nf in e.link_faces:
                    if nf.index not in visited:
                        visited.add(nf.index)
                        stack.append(nf)
        comps.append(comp)
    comps.sort(key=len, reverse=True)
    if len(comps) > 1:
        bmesh.ops.delete(bm, geom=[f for c in comps[1:] for f in c], context="FACES")
    bmesh.update_edit_mesh(obj.data)
    bpy.ops.object.mode_set(mode="OBJECT")


def import_source_mesh(src_path: pathlib.Path):
    ext = src_path.suffix.lower()
    if ext in (".glb", ".gltf"):
        bpy.ops.import_scene.gltf(filepath=str(src_path))
    elif ext == ".obj":
        bpy.ops.wm.obj_import(filepath=str(src_path))
    else:
        raise ValueError(f"Unsupported wardrobe source extension {ext!r} (want .glb, .gltf, or .obj)")
    meshes = [o for o in bpy.context.scene.objects if o.type == "MESH"]
    if not meshes:
        raise RuntimeError(f"No mesh objects found in {src_path}")
    bpy.ops.object.select_all(action="DESELECT")
    for m in meshes:
        m.select_set(True)
    bpy.context.view_layer.objects.active = meshes[0]
    if len(meshes) > 1:
        bpy.ops.object.join()
    obj = bpy.context.view_layer.objects.active
    bpy.ops.object.transform_apply(location=True, rotation=True, scale=True)
    return obj


def main():
    args = parse_args()
    src_path = pathlib.Path(args.src).resolve()
    out_root = pathlib.Path(args.out_dir).resolve()
    slot_dir = out_root / args.slot
    slot_dir.mkdir(parents=True, exist_ok=True)

    defaults = SLOT_DEFAULTS.get(args.slot, GENERIC_SLOT_DEFAULT)
    target_tris = args.target_tris if args.target_tris > 0 else defaults["target_tris"]
    voxel_size = args.voxel_size if args.voxel_size > 0 else defaults["voxel_size"]

    bpy.ops.wm.read_factory_settings(use_empty=True)
    hi = import_source_mesh(src_path)

    # Drop secondary translucent material slots (e.g. BLIP-3D material 1 alpha-blend cards)
    if len(hi.data.materials) > 1:
        bpy.ops.object.mode_set(mode="EDIT")
        bm = bmesh.from_edit_mesh(hi.data)
        to_del = [f for f in bm.faces if f.material_index > 0]
        if to_del and len(to_del) < len(bm.faces):
            bmesh.ops.delete(bm, geom=to_del, context="FACES")
        bmesh.update_edit_mesh(hi.data)
        bpy.ops.object.mode_set(mode="OBJECT")

    raw_tris = sum(len(p.vertices) - 2 for p in hi.data.polygons)

    lo = hi.copy()
    lo.data = hi.data.copy()
    lo.name = f"{args.slot}_{args.id}"
    bpy.context.collection.objects.link(lo)

    bpy.ops.object.select_all(action="DESELECT")
    lo.select_set(True)
    bpy.context.view_layer.objects.active = lo

    # Weld exact xatlas UV seam splits only (1e-5, not 1e-3 which collapses fine 1M-tri Hunyuan faces!)
    bpy.ops.object.mode_set(mode="EDIT")
    bpy.ops.mesh.select_all(action="SELECT")
    bpy.ops.mesh.remove_doubles(threshold=1e-5)
    bpy.ops.mesh.dissolve_degenerate(threshold=1e-5)
    bpy.ops.mesh.delete_loose()
    bpy.ops.object.mode_set(mode="OBJECT")

    # Check whether --no-remesh input has heavy non-manifold / internal web geometry (common in
    # raw Hunyuan3D marching-cubes meshes) that causes Blender's COLLAPSE decimate to either stall
    # or crumple thin shells. When detected, run a thin Solidify + fine watertight Voxel Remesh so
    # razor-thin cloth walls stay solid (no swiss-cheese holes) while hollow openings survive.
    raw_non_manifold = False
    if args.no_remesh:
        bpy.ops.object.mode_set(mode="EDIT")
        bm_nm = bmesh.from_edit_mesh(lo.data)
        nm_edges = sum(1 for e in bm_nm.edges if not e.is_manifold and not e.is_boundary)
        total_edges = max(1, len(bm_nm.edges))
        raw_non_manifold = (nm_edges / total_edges) > 0.003
        bpy.ops.object.mode_set(mode="OBJECT")

    if not args.no_remesh or raw_non_manifold:
        # Scale solidify & voxel size relative to mesh largest extent so it's scale-invariant
        dims = lo.dimensions
        max_dim = max(float(dims.x), float(dims.y), float(dims.z), 1e-3)
        if raw_non_manifold:
            sol = lo.modifiers.new(name="ThinShellSolidify", type="SOLIDIFY")
            sol.thickness = 0.014 * max_dim
            sol.offset = 0.0
            bpy.ops.object.modifier_apply(modifier=sol.name)
            eff_voxel = 0.0045 * max_dim
        else:
            eff_voxel = voxel_size * max_dim
        rm = lo.modifiers.new(name="Remesh", type="REMESH")
        rm.mode = "VOXEL"
        rm.voxel_size = eff_voxel
        rm.use_smooth_shade = True
        bpy.ops.object.modifier_apply(modifier=rm.name)
    keep_largest_island(lo)

    # Triangulate before collapse decimation so dense surface-net quad meshes (e.g. Hunyuan3D 500k)
    # collapse cleanly all the way down to target_tris without stalling.
    bpy.ops.object.mode_set(mode="EDIT")
    bpy.ops.mesh.select_all(action="SELECT")
    bpy.ops.mesh.quads_convert_to_tris()
    bpy.ops.object.mode_set(mode="OBJECT")

    for pass_i in range(3):
        cur_tris = len(lo.data.polygons)
        if cur_tris <= int(target_tris * 1.05):
            break
        dec = lo.modifiers.new(name=f"Decimate_{pass_i}", type="DECIMATE")
        dec.decimate_type = "COLLAPSE"
        dec.ratio = min(1.0, max(0.001, target_tris / max(1, cur_tris)))
        dec.use_collapse_triangulate = True
        bpy.ops.object.modifier_apply(modifier=dec.name)
        new_tris = len(lo.data.polygons)
        if new_tris >= int(cur_tris * 0.95):
            # Weld tiny micro-edges so another collapse pass can make progress
            max_dim = max(float(lo.dimensions.x), float(lo.dimensions.y), float(lo.dimensions.z), 1e-3)
            bpy.ops.object.mode_set(mode="EDIT")
            bpy.ops.mesh.select_all(action="SELECT")
            bpy.ops.mesh.remove_doubles(threshold=0.004 * max_dim)
            bpy.ops.mesh.quads_convert_to_tris()
            bpy.ops.object.mode_set(mode="OBJECT")

    # Safety net: if --no-remesh decimation still stalled above 1.5x target_tris, solidify + remesh.
    if args.no_remesh and not raw_non_manifold and len(lo.data.polygons) > int(target_tris * 1.5):
        max_dim = max(float(lo.dimensions.x), float(lo.dimensions.y), float(lo.dimensions.z), 1e-3)
        sol = lo.modifiers.new(name="FallbackSolidify", type="SOLIDIFY")
        sol.thickness = 0.014 * max_dim
        sol.offset = 0.0
        bpy.ops.object.modifier_apply(modifier=sol.name)
        rm = lo.modifiers.new(name="FallbackRemesh", type="REMESH")
        rm.mode = "VOXEL"
        rm.voxel_size = 0.0045 * max_dim
        rm.use_smooth_shade = True
        bpy.ops.object.modifier_apply(modifier=rm.name)
        keep_largest_island(lo)
        bpy.ops.object.mode_set(mode="EDIT")
        bpy.ops.mesh.select_all(action="SELECT")
        bpy.ops.mesh.quads_convert_to_tris()
        bpy.ops.object.mode_set(mode="OBJECT")
        cur_tris = len(lo.data.polygons)
        if cur_tris > int(target_tris * 1.05):
            dec = lo.modifiers.new(name="Decimate_Fallback", type="DECIMATE")
            dec.decimate_type = "COLLAPSE"
            dec.ratio = min(1.0, max(0.001, target_tris / max(1, cur_tris)))
            dec.use_collapse_triangulate = True
            bpy.ops.object.modifier_apply(modifier=dec.name)

    bpy.ops.object.mode_set(mode="EDIT")
    bpy.ops.mesh.select_all(action="SELECT")
    bpy.ops.mesh.quads_convert_to_tris()
    bpy.ops.mesh.dissolve_degenerate(threshold=1e-5)
    bpy.ops.mesh.normals_make_consistent(inside=False)
    # Verify outward winding via signed volume on the final decimated mesh; if negative (e.g.
    # thin open/non-manifold shells where Blender's heuristic picked inward), flip all faces.
    bm_chk = bmesh.from_edit_mesh(lo.data)
    bm_chk.verts.ensure_lookup_table()
    bm_chk.faces.ensure_lookup_table()
    signed_vol = 0.0
    for f in bm_chk.faces:
        if len(f.verts) >= 3:
            v0, v1, v2 = f.verts[0].co, f.verts[1].co, f.verts[2].co
            signed_vol += v0.dot(v1.cross(v2)) / 6.0
    if signed_vol < -1e-7:
        bmesh.ops.reverse_faces(bm_chk, faces=list(bm_chk.faces))
        bmesh.update_edit_mesh(lo.data)
    bpy.ops.uv.smart_project(
        angle_limit=math.radians(args.uv_angle),
        island_margin=0.025,
        area_weight=0.0,
        correct_aspect=True,
        scale_to_bounds=True,
    )
    bpy.ops.object.mode_set(mode="OBJECT")
    # Clear stale custom split normals from upstream AI-3D GLBs before smooth shading so
    # decimated --no-remesh surfaces do not export inverted/pinched shading terminators.
    if hasattr(lo.data, "has_custom_normals") and lo.data.has_custom_normals:
        bpy.ops.mesh.customdata_custom_splitnormals_clear()
    lo.data.validate(verbose=False)
    bpy.ops.object.shade_smooth()

    final_tris = len(lo.data.polygons)
    final_verts = len(lo.data.vertices)
    uv_islands = count_uv_islands(lo.data)

    # Bake hi-poly Base Color onto clean flat UV charts via EMIT (preserves metallic albedo!)
    if not args.no_bake:
        bpy.context.scene.render.engine = "CYCLES"
        bpy.context.scene.cycles.device = "CPU"
        bpy.context.scene.cycles.samples = 1
        bpy.context.scene.cycles.use_denoising = False

        for hmat in hi.data.materials:
            if not hmat or not hmat.node_tree:
                continue
            hnt = hmat.node_tree
            hout = next((n for n in hnt.nodes if n.type == "OUTPUT_MATERIAL"), None)
            hbsdf = next((n for n in hnt.nodes if n.type == "BSDF_PRINCIPLED"), None)
            if hout and hbsdf:
                emit_n = hnt.nodes.new("ShaderNodeEmission")
                bc_in = hbsdf.inputs["Base Color"]
                if bc_in.is_linked:
                    hnt.links.new(bc_in.links[0].from_socket, emit_n.inputs["Color"])
                else:
                    emit_n.inputs["Color"].default_value = bc_in.default_value
                hnt.links.new(emit_n.outputs["Emission"], hout.inputs["Surface"])

        baked_img = bpy.data.images.new(name=f"{args.id}_albedo", width=args.tex_size, height=args.tex_size, alpha=False)
        mat = bpy.data.materials.new(name=f"{args.id}_mat")
        nt = mat.node_tree
        nt.nodes.clear()
        out_n = nt.nodes.new("ShaderNodeOutputMaterial")
        bsdf = nt.nodes.new("ShaderNodeBsdfPrincipled")
        tex_n = nt.nodes.new("ShaderNodeTexImage")
        tex_n.image = baked_img
        nt.links.new(bsdf.outputs["BSDF"], out_n.inputs["Surface"])
        nt.nodes.active = tex_n
        lo.data.materials.clear()
        lo.data.materials.append(mat)

        max_dim = max(float(lo.dimensions.x), float(lo.dimensions.y), float(lo.dimensions.z), 1e-3)
        bpy.ops.object.select_all(action="DESELECT")
        hi.select_set(True)
        lo.select_set(True)
        bpy.context.view_layer.objects.active = lo
        bpy.context.scene.render.bake.use_selected_to_active = True
        bpy.context.scene.render.bake.cage_extrusion = 0.04 * max_dim
        bpy.context.scene.render.bake.max_ray_distance = 0.10 * max_dim
        bpy.context.scene.render.bake.margin = 16
        bpy.ops.object.bake(type="EMIT")

        nt.links.new(tex_n.outputs["Color"], bsdf.inputs["Base Color"])
        bsdf.inputs["Roughness"].default_value = 0.65
        if args.slot in ("pauldrons", "bracers", "helmet"):
            bsdf.inputs["Metallic"].default_value = 0.35
    elif len(lo.data.materials) == 0:
        # Shape-only backends (e.g. hunyuan-mv): assign clean neutral clay PBR so previews look crisp before VDTM paint
        mat = bpy.data.materials.new(name=f"{args.id}_clay")
        nt = mat.node_tree
        bsdf = next((n for n in nt.nodes if n.type == "BSDF_PRINCIPLED"), None)
        if bsdf:
            bsdf.inputs["Base Color"].default_value = (0.55, 0.56, 0.59, 1.0)
            bsdf.inputs["Roughness"].default_value = 0.55
            bsdf.inputs["Metallic"].default_value = 0.15 if args.slot in ("pauldrons", "bracers", "helmet") else 0.0
        lo.data.materials.append(mat)

    out_glb = slot_dir / f"{args.id}.glb"
    bpy.ops.object.select_all(action="DESELECT")
    lo.select_set(True)
    bpy.context.view_layer.objects.active = lo
    bpy.ops.export_scene.gltf(
        filepath=str(out_glb),
        export_format="GLB",
        use_selection=True,
        export_texcoords=True,
        export_normals=True,
        export_materials="EXPORT",
    )

    # Compute local bounds after export
    xs = [v.co.x for v in lo.data.vertices]
    ys = [v.co.y for v in lo.data.vertices]
    zs = [v.co.z for v in lo.data.vertices]
    fit = json.loads(json.dumps(defaults["fit"]))
    if defaults["mirror"]:
        fit["sourceSide"] = args.source_side
    rot = list(fit.get("rotDeg", [0.0, 0.0, 0.0]))
    if args.rot_x is not None: rot[0] = args.rot_x
    if args.rot_y is not None: rot[1] = args.rot_y
    if args.rot_z is not None: rot[2] = args.rot_z
    fit["rotDeg"] = rot
    if "scaleMult" in fit:
        sc = list(fit["scaleMult"])
        if args.scale_x is not None: sc[0] = args.scale_x
        if args.scale_y is not None: sc[1] = args.scale_y
        if args.scale_z is not None: sc[2] = args.scale_z
        fit["scaleMult"] = sc
    off = list(fit.get("offsetM", [0.0, 0.0, 0.0]))
    if args.offset_x is not None: off[0] = args.offset_x
    if args.offset_y is not None: off[1] = args.offset_y
    if args.offset_z is not None: off[2] = args.offset_z
    fit["offsetM"] = off

    label = args.label.strip() or args.id.replace("-", " ").title()
    tags = [t.strip() for t in args.tags.split(",") if t.strip()]
    now_iso = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    rel_file = f"{args.slot}/{args.id}.glb"

    piece_meta = {
        "schema": "parahuman-wardrobe-piece/1",
        "id": args.id,
        "slot": args.slot,
        "label": label,
        "tags": tags,
        "file": rel_file,
        "mirror": defaults["mirror"],
        "source": args.source,
        "prompt": args.prompt,
        "rawTris": int(raw_tris),
        "tris": int(final_tris),
        "verts": int(final_verts),
        "uvIslands": int(uv_islands),
        "glbBytes": int(out_glb.stat().st_size),
        "boundsMin": [round(min(xs), 4), round(min(ys), 4), round(min(zs), 4)],
        "boundsMax": [round(max(xs), 4), round(max(ys), 4), round(max(zs), 4)],
        "fit": fit,
        **({"attach": json.loads(json.dumps(defaults["attach"]))} if "attach" in defaults else {}),
        "updatedAt": now_iso,
    }
    meta_path = slot_dir / f"{args.id}.json"
    meta_path.write_text(json.dumps(piece_meta, indent=2) + "\n", encoding="utf-8")

    # Update index.json cleanly
    idx_path = out_root / "index.json"
    if idx_path.exists():
        idx_doc = json.loads(idx_path.read_text(encoding="utf-8"))
    else:
        idx_doc = {"schema": "parahuman-wardrobe-index/1", "pieces": []}
    pieces = [p for p in idx_doc.get("pieces", []) if not (p.get("slot") == args.slot and p.get("id") == args.id)]
    pieces.append({
        "id": args.id,
        "slot": args.slot,
        "label": label,
        "tags": tags,
        "file": rel_file,
        "meta": f"{args.slot}/{args.id}.json",
        "mirror": defaults["mirror"],
        "tris": int(final_tris),
        "uvIslands": int(uv_islands),
        "glbBytes": int(out_glb.stat().st_size),
        "source": args.source,
        "updatedAt": now_iso,
    })
    pieces.sort(key=lambda p: (p["slot"], p["id"]))
    idx_doc["schema"] = "parahuman-wardrobe-index/1"
    idx_doc["pieces"] = pieces
    idx_path.write_text(json.dumps(idx_doc, indent=2) + "\n", encoding="utf-8")

    print("WARDROBE_IMPORT_JSON:" + json.dumps(piece_meta), flush=True)


if __name__ == "__main__":
    main()
