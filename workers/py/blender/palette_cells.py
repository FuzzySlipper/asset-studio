"""Repaint a mesh's base colour with sprite palettes on a 3D "sprite pixel" grid (Blender batch).

Projecting directional sprites straight onto a reconstructed mesh drags their
baked shading, outlines and view-to-view disagreements onto the surface. This
tool keeps the mesh generator's coherent colour *layout* and replaces its
*colours*:

  1. every texel of each target material is rasterised to its rest-pose
     position and normal;
  2. texels are grouped into world cells about one sprite pixel wide, split by
     dominant normal direction so thin shells do not share a cell;
  3. each cell samples the reference (generator) colour at the nearest
     reference surface point and is classified into a named region by nearest
     generator seed colour, optionally constrained by object, vertex group or
     height, then majority-smoothed against its neighbours;
  4. each region gets a luminance ramp of *actual* sprite colours harvested
     from the supplied sprite PNGs, and a cell picks a ramp step from its
     generator luminance, a soft top light and an ordered dither.

Cells live in rest pose, so the pattern deforms with skinning and never swims;
it ignores UV seams because neighbours are found in 3D. No image model runs.

  blender -b -noaudio --factory-startup --python-exit-code 1 \\
      --python legacy/experiments/detail-separated-prop/blender_driver.py -- \\
      tools/texture-edit/palette_cells.py SPEC.json OUT_DIR

SPEC keys (paths relative to the spec file unless absolute):
  reference_glb      mesh with the coherent generator colours (same world frame)
  reference_color    optional PNG overriding that GLB's base-colour image
  target_glb         rest-pose mesh(es) to repaint (may be skinned/animated)
  sprites            list of RGBA PNGs to harvest palettes from
  sprite_ignore      optional [[r,g,b],...] sprite colours no region may harvest
  sprite_height_px   sprite pixels covering the model height (sets cell size);
                     or cell_size in world units
  targets            {material name: {"size": 2048, "out": "name.png"}}
  regions            ordered list; each {"name", "generator": [[r,g,b],...],
                     "sprite": [[r,g,b],...] or "palette_from": other region,
                     "steps": 4, "objects": [...], "group": name ("a|b" sums groups),
                     "exclude_group": name, "z": [lo, hi], "shade": [lo, hi]}
                     Accent regions instead give "project": {"cameras": view_paint
                     cameras.json, "view": index, "facing": .2, "depth_tolerance": .02,
                     "match": 20 (CIELAB), "over": [regions it may replace],
                     "min_neighbours": 3, "close": passes, "fill_neighbours": 9,
                     "keep_neighbours": 6, "toward": {"point": [x,y,z], "min": 0}} and no
                     generator seeds; see the projected-accents comment below.
                     Or "border": {"of": [regions], "over": [regions], "width_cells": 2,
                     "of_z": [lo, hi], "facing": {"direction": [x,y,z], "min": m},
                     "close"/"fill_neighbours"/"keep_neighbours" as for projection}
                     paints a fixed-width band where `over` meets `of`.
  light              {"direction": [x,y,z], "weight": .35, "generator_weight": .65,
                      "dither": .5}
  smooth_passes      neighbour majority passes over region labels (default 1)
  (per region)       "light": {"generator_weight", "weight", "dither"} overrides the
                     global shading mix; "shade_smooth": N averages generator
                     luminance over same-region lattice neighbours N times

Known limits: reference UVs are clamped, not wrapped; when several objects
share one output canvas, a later object's texels win where their UVs overlap.

Writes one PNG per target material, plus OUT_DIR/palette-cells.json with
palettes, region coverage and cell counts. Swap the PNGs into a GLB with
tools/texture-edit/glb_images.py; geometry, UVs, skins and clips stay intact.
"""
import json
import math
import sys
from collections import Counter
from pathlib import Path

import bpy
import numpy as np
from mathutils import Vector
from mathutils.bvhtree import BVHTree

argv = sys.argv[sys.argv.index("--") + 1:]
SPEC_PATH = Path(argv[0]).resolve()
OUT = Path(argv[1]).resolve()
OUT.mkdir(parents=True, exist_ok=True)
SPEC = json.loads(SPEC_PATH.read_text())


def path(value):
    p = Path(value)
    return p if p.is_absolute() else (SPEC_PATH.parent / p).resolve()


def srgb_luma(rgb):
    rgb = np.asarray(rgb, dtype=float)
    return rgb[..., 0] * .299 + rgb[..., 1] * .587 + rgb[..., 2] * .114


def lab(rgb):
    """sRGB 0-255 to CIELAB, enough for nearest-colour classification."""
    c = np.asarray(rgb, dtype=float) / 255
    c = np.where(c > .04045, ((c + .055) / 1.055) ** 2.4, c / 12.92)
    m = np.array([[.4124, .3576, .1805], [.2126, .7152, .0722], [.0193, .1192, .9505]])
    xyz = c @ m.T / np.array([.9505, 1., 1.089])
    f = np.where(xyz > .008856, np.cbrt(xyz), 7.787 * xyz + 16 / 116)
    return np.stack([116 * f[..., 1] - 16, 500 * (f[..., 0] - f[..., 1]), 200 * (f[..., 1] - f[..., 2])], -1)


def srgb_pixels(image):
    """RGBA rows bottom-up, in sRGB 0-1. Byte images are already sRGB; float
    images (16-bit PNG, EXR) load linear and are encoded here."""
    w, h = image.size
    px = np.empty(w * h * 4, dtype=np.float32)
    image.pixels.foreach_get(px)
    px = px.reshape(h, w, 4)
    if image.is_float:
        c = np.clip(px[..., :3], 0, 1)
        px[..., :3] = np.where(c > .0031308, 1.055 * c ** (1 / 2.4) - .055, 12.92 * c)
    return px


def image_pixels(image):
    # Blender rows are bottom-up; flip to top-down like PNG/glTF.
    return (srgb_pixels(image)[::-1, :, :3] * 255).astype(np.float32)


def import_glb(filepath):
    before = set(bpy.data.objects)
    bpy.ops.import_scene.gltf(filepath=str(filepath))
    return [o for o in bpy.data.objects if o not in before]


def mesh_arrays(obj):
    """World-space rest positions, triangles, per-corner UVs, vertex normals."""
    mesh = obj.data
    mesh.calc_loop_triangles()
    m = obj.matrix_world
    co = np.array([m @ v.co for v in mesh.vertices], dtype=np.float64)
    nm = np.array([(m.to_3x3() @ v.normal).normalized() for v in mesh.vertices], dtype=np.float64)
    tris = np.array([t.vertices[:] for t in mesh.loop_triangles], dtype=np.int64)
    loops = np.array([t.loops[:] for t in mesh.loop_triangles], dtype=np.int64)
    mats = np.array([t.material_index for t in mesh.loop_triangles], dtype=np.int64)
    uv_layer = mesh.uv_layers.active.data
    uv = np.array([uv_layer[i].uv[:] for i in range(len(uv_layer))], dtype=np.float64)
    return co, nm, tris, uv[loops], mats


def group_weights(obj, name):
    if name and "|" in name:
        # "a|b|c": summed weight of several groups (e.g. both upper arms)
        return sum(group_weights(obj, n) for n in name.split("|"))
    if not name or name not in obj.vertex_groups:
        return np.zeros(len(obj.data.vertices))
    index = obj.vertex_groups[name].index
    out = np.zeros(len(obj.data.vertices))
    for v in obj.data.vertices:
        for g in v.groups:
            if g.group == index:
                out[v.index] = g.weight
    return out


def rasterise(tri_uv, size):
    """Yield (triangle, rows, cols, barycentrics) for every texel centre inside each UV triangle."""
    px = tri_uv[..., 0] * size - .5
    py = (1 - tri_uv[..., 1]) * size - .5
    for t in range(len(tri_uv)):
        x, y = px[t], py[t]
        x0, x1 = max(int(math.floor(x.min())), 0), min(int(math.ceil(x.max())), size - 1)
        y0, y1 = max(int(math.floor(y.min())), 0), min(int(math.ceil(y.max())), size - 1)
        if x1 < x0 or y1 < y0:
            continue
        gx, gy = np.meshgrid(np.arange(x0, x1 + 1), np.arange(y0, y1 + 1))
        gx, gy = gx.ravel().astype(float), gy.ravel().astype(float)
        d = (y[1] - y[2]) * (x[0] - x[2]) + (x[2] - x[1]) * (y[0] - y[2])
        if abs(d) < 1e-12:
            continue
        a = ((y[1] - y[2]) * (gx - x[2]) + (x[2] - x[1]) * (gy - y[2])) / d
        b = ((y[2] - y[0]) * (gx - x[2]) + (x[0] - x[2]) * (gy - y[2])) / d
        c = 1 - a - b
        inside = (a >= -1e-6) & (b >= -1e-6) & (c >= -1e-6)
        if inside.any():
            yield t, gy[inside].astype(int), gx[inside].astype(int), np.stack([a[inside], b[inside], c[inside]], 1)


def dilate(rgb, filled, passes):
    """Bleed painted texels outward so filtering and mips never reach unpainted gutters."""
    rgb, filled = rgb.copy(), filled.copy()
    for _ in range(passes):
        acc = np.zeros_like(rgb)
        cnt = np.zeros(filled.shape)
        for dy, dx in ((-1, 0), (1, 0), (0, -1), (0, 1)):
            s = np.roll(np.roll(filled, dy, 0), dx, 1)
            acc += np.roll(np.roll(rgb, dy, 0), dx, 1) * s[..., None]
            cnt += s
        grow = (~filled) & (cnt > 0)
        if not grow.any():
            break
        rgb[grow] = acc[grow] / cnt[grow][:, None]
        filled |= grow
    return rgb, filled


BAYER4 = np.array([[0, 8, 2, 10], [12, 4, 14, 6], [3, 11, 1, 9], [15, 7, 13, 5]], dtype=float) / 16 - 15 / 32


# ---------------------------------------------------------------- palettes
regions = SPEC["regions"]
names = [r["name"] for r in regions]
sprite_pixels = []
for p in SPEC["sprites"]:
    px = srgb_pixels(bpy.data.images.load(str(path(p)))).reshape(-1, 4)
    sprite_pixels.append(np.round(px[px[:, 3] > .5, :3] * 255))
sprite_pixels = np.concatenate(sprite_pixels)

seed_rgb, seed_owner = [], []
for i, r in enumerate(regions):
    for s in r.get("sprite", []):
        seed_rgb.append(s)
        seed_owner.append(i)
for s in SPEC.get("sprite_ignore", []):
    seed_rgb.append(s)  # absorbs outline/accent pixels so no ramp harvests them
    seed_owner.append(-1)
seed_lab = lab(np.array(seed_rgb))
pix_lab = lab(sprite_pixels)
nearest = ((pix_lab[:, None] - seed_lab[None]) ** 2).sum(2)
owner = np.array(seed_owner)[nearest.argmin(1)]
owner[np.sqrt(nearest.min(1)) > SPEC.get("sprite_match_distance", 18)] = -1

palettes = {}
for i, r in enumerate(regions):
    if "sprite" not in r:
        continue
    picked = sprite_pixels[owner == i]
    steps = r.get("steps", 4)
    if len(picked) == 0:
        raise SystemExit(f"region {r['name']} harvested no sprite pixels")
    counts = Counter(map(tuple, picked.astype(int)))
    colours = np.array(list(counts))
    weights = np.array([counts[tuple(c)] for c in colours], dtype=float)
    order = np.argsort(srgb_luma(colours))
    colours, weights = colours[order], weights[order]
    lo, hi = r.get("shade", [0, 1])
    cum = np.cumsum(weights) / weights.sum()
    keep = (cum >= lo - 1e-9) & (cum - weights / weights.sum() <= hi + 1e-9)
    colours, weights = colours[keep], weights[keep]
    cum = (np.cumsum(weights) - weights / 2) / weights.sum()
    ramp = []
    for k in range(steps):
        sel = (cum >= k / steps) & (cum < (k + 1) / steps)
        if not sel.any():
            sel = np.zeros(len(cum), bool)
            sel[np.abs(cum - (k + .5) / steps).argmin()] = True
        ramp.append(colours[sel][weights[sel].argmax()].tolist())
    palettes[r["name"]] = ramp
for r in regions:
    if "palette_from" in r:
        src = palettes[r["palette_from"]]
        lo, hi = r.get("shade", [0, 1])
        steps = r.get("steps", len(src))
        idx = np.round(np.linspace(lo * (len(src) - 1), hi * (len(src) - 1), steps)).astype(int)
        palettes[r["name"]] = [src[i] for i in idx]

# ---------------------------------------------------------------- reference
bpy.ops.wm.read_factory_settings(use_empty=True)
ref_objects = [o for o in import_glb(path(SPEC["reference_glb"])) if o.type == "MESH"]
if not ref_objects:
    raise SystemExit("reference_glb has no mesh")
parts = [mesh_arrays(o) for o in ref_objects]
offsets = np.cumsum([0] + [len(p[0]) for p in parts[:-1]])
r_co = np.concatenate([p[0] for p in parts])
r_tris = np.concatenate([p[2] + off for p, off in zip(parts, offsets)])
r_uv = np.concatenate([p[3] for p in parts])
ref = ref_objects[0]
ref_materials = {s.material.name for o in ref_objects for s in o.material_slots if s.material}
if "reference_color" not in SPEC and len(ref_materials) > 1:
    raise SystemExit(f"reference has {len(ref_materials)} materials; give reference_color (one shared atlas)")
if "reference_color" in SPEC:
    ref_img = image_pixels(bpy.data.images.load(str(path(SPEC["reference_color"]))))
else:
    node = next(n for n in ref.active_material.node_tree.nodes if n.type == "TEX_IMAGE"
                and any(l.to_socket.name == "Base Color" for l in n.outputs[0].links))
    ref_img = image_pixels(node.image)
bvh = BVHTree.FromPolygons([Vector(v) for v in r_co], r_tris.tolist())
for o in ref_objects:
    bpy.data.objects.remove(o)
for m in list(bpy.data.materials):
    bpy.data.materials.remove(m)  # keep target material names free of .001 suffixes


def reference_colour(points):
    out = np.zeros((len(points), 3))
    hit = np.zeros(len(points), bool)
    rh, rw = ref_img.shape[:2]
    for i, p in enumerate(points):
        loc, _, face, _ = bvh.find_nearest(Vector(p))
        if face is None:
            continue
        a, b, c = (r_co[j] for j in r_tris[face])
        v0, v1, v2 = b - a, c - a, np.asarray(loc) - a
        d00, d01, d11 = v0 @ v0, v0 @ v1, v1 @ v1
        d20, d21 = v2 @ v0, v2 @ v1
        den = d00 * d11 - d01 * d01 or 1e-12
        wb = (d11 * d20 - d01 * d21) / den
        wc = (d00 * d21 - d01 * d20) / den
        bary = np.clip(np.array([1 - wb - wc, wb, wc]), 0, 1)
        # Pull slightly toward the centroid so chart-edge gutters are not sampled.
        bary = .85 * bary / bary.sum() + .05
        uv = bary @ r_uv[face]
        x = int(np.clip(uv[0] * rw, 0, rw - 1))
        y = int(np.clip((1 - uv[1]) * rh, 0, rh - 1))
        out[i] = ref_img[y, x]
        hit[i] = True
    return out, hit


# ---------------------------------------------------------------- target texels
targets = SPEC["targets"]
tgt_objects = [o for o in import_glb(path(SPEC["target_glb"])) if o.type == "MESH"
               and any(s.material and s.material.name in targets for s in o.material_slots)]
if not tgt_objects:
    raise SystemExit(f"no target object uses any of {sorted(targets)}")
z_all = np.concatenate([mesh_arrays(o)[0][:, 2] for o in tgt_objects])
height = z_all.max() - z_all.min()
cell = SPEC.get("cell_size") or height / SPEC["sprite_height_px"]

records = []  # per material: dict of arrays
for obj in tgt_objects:
    co, nm, tris, tuv, mats = mesh_arrays(obj)
    vgroups = {}
    for r in regions:
        for key in ("group", "exclude_group"):
            g = r.get(key)
            if g and g not in vgroups:
                vgroups[g] = group_weights(obj, g)
    for mi, slot in enumerate(obj.material_slots):
        if not slot.material or slot.material.name not in targets:
            continue
        conf = targets[slot.material.name]
        size = conf.get("size", 2048)
        sel = np.where(mats == mi)[0]
        if not len(sel):
            continue
        rows, cols, pos, nrm, grp = [], [], [], [], {g: [] for g in vgroups}
        for t, ry, rx, bary in rasterise(tuv[sel], size):
            tri = tris[sel[t]]
            rows.append(ry)
            cols.append(rx)
            pos.append(bary @ co[tri])
            nrm.append(bary @ nm[tri])
            for g, wv in vgroups.items():
                grp[g].append(bary @ wv[tri])
        rec = dict(object=obj.name, material=slot.material.name, size=size, out=conf.get("out"),
                   rows=np.concatenate(rows), cols=np.concatenate(cols), pos=np.concatenate(pos),
                   nrm=np.concatenate(nrm), groups={g: np.concatenate(v) for g, v in grp.items()})
        nn = np.linalg.norm(rec["nrm"], axis=1, keepdims=True)
        rec["nrm"] = rec["nrm"] / np.maximum(nn, 1e-9)
        records.append(rec)
        print(f"rasterised {obj.name}/{slot.material.name}: {len(rec['rows'])} texels", flush=True)

if not records:
    raise SystemExit("target materials have no faces")
# ---------------------------------------------------------------- cells
allpos = np.concatenate([r["pos"] for r in records])
allnrm = np.concatenate([r["nrm"] for r in records])
allobj = np.concatenate([[k] * len(r["pos"]) for k, r in enumerate(records)])
object_names = sorted({r["object"] for r in records})
object_id = np.array([object_names.index(r["object"]) for r in records])
axis = np.abs(allnrm).argmax(1)
sign = (allnrm[np.arange(len(allnrm)), axis] > 0).astype(int)
ijk = np.floor(allpos / cell).astype(np.int64)
# Cells never span objects (a boot and the robe hem must not share a colour).
keys = np.stack([ijk[:, 0], ijk[:, 1], ijk[:, 2], axis * 2 + sign + 6 * object_id[allobj]], 1)
ucells, inverse = np.unique(keys, axis=0, return_inverse=True)
inverse = inverse.ravel()
ncell = len(ucells)
cnt = np.bincount(inverse, minlength=ncell).astype(float)
cpos = np.stack([np.bincount(inverse, allpos[:, k], ncell) for k in range(3)], 1) / cnt[:, None]
cnrm = np.stack([np.bincount(inverse, allnrm[:, k], ncell) for k in range(3)], 1)
cnrm /= np.maximum(np.linalg.norm(cnrm, axis=1, keepdims=True), 1e-9)
print(f"cell {cell:.5f} world units, {ncell} cells", flush=True)

ccol, chit = reference_colour(cpos)
clab = lab(ccol)

# constraints per cell
allowed = np.ones((ncell, len(regions)), bool)
cell_obj = np.full(ncell, -1)
cell_obj[inverse] = allobj  # any texel's record is representative
claimed = {o for r in regions for o in r.get("objects", [])}
for ri, r in enumerate(regions):
    # A region naming objects owns them exclusively; others never paint there.
    mine = set(r.get("objects", [])) if "objects" in r else {rec["object"] for rec in records} - claimed
    ok = np.array([records[k]["object"] in mine for k in range(len(records))])
    allowed[:, ri] &= ok[cell_obj]
    if "z" in r:
        allowed[:, ri] &= (cpos[:, 2] >= r["z"][0]) & (cpos[:, 2] <= r["z"][1])
    for key, want in (("group", True), ("exclude_group", False)):
        g = r.get(key)
        if not g:
            continue
        wsum = np.zeros(ncell)
        for k, rec in enumerate(records):
            m = allobj == k
            wsum += np.bincount(inverse[m], rec["groups"][g], ncell)
        heavy = wsum / cnt > .5
        allowed[:, ri] &= heavy if want else ~heavy
seed_cost = np.full((ncell, len(regions)), np.inf)
for ri, r in enumerate(regions):
    if not r.get("generator"):
        continue  # projected accent regions are assigned below, never by seed
    s = lab(np.array(r["generator"]))
    seed_cost[:, ri] = np.sqrt(((clab[:, None] - s[None]) ** 2).sum(2)).min(1)
seed_cost[~allowed] = np.inf
label = seed_cost.argmin(1)
# A cell no region may take falls back to its nearest colour seed, ignoring
# constraints, and is counted so a spec gap is visible rather than silent.
unconstrained = ~np.isfinite(seed_cost).any(1)
if unconstrained.any():
    free = np.full((ncell, len(regions)), np.inf)
    for ri, r in enumerate(regions):
        if not r.get("generator"):
            continue
        free[:, ri] = np.sqrt(((clab[:, None] - lab(np.array(r["generator"]))[None]) ** 2).sum(2)).min(1)
    label[unconstrained] = free[unconstrained].argmin(1)

# majority smoothing on the 3D cell lattice (same normal class)
lookup = {tuple(k): i for i, k in enumerate(ucells.tolist())}
offsets = [(dx, dy, dz) for dx in (-1, 0, 1) for dy in (-1, 0, 1) for dz in (-1, 0, 1) if (dx, dy, dz) != (0, 0, 0)]
neigh = [[lookup.get((k[0] + dx, k[1] + dy, k[2] + dz, k[3])) for dx, dy, dz in offsets] for k in ucells.tolist()]
for _ in range(SPEC.get("smooth_passes", 1)):
    new = label.copy()
    for i, ns in enumerate(neigh):
        votes = Counter(label[j] for j in ns if j is not None)
        if not votes:
            continue
        best, n = votes.most_common(1)[0]
        if best != label[i] and n >= 5 and allowed[i, best]:
            new[i] = best
    label = new

# projected accents: sprite-only features (a hood lining, a face) that the
# generator layout has no region for. A cell joins the accent where a
# registered sprite view (view_paint.py render + project) shows one of the
# accent's colours on that very surface: it must face the camera and match
# the view's saved world-position pass, so hidden or occluded cells never take it.
accent_cells = {}
from mathutils.kdtree import KDTree  # noqa: E402


def close_accent(hit, candidate, conf):
    """Fill holes from `candidate` cells with many accent neighbours, then trim fringe."""
    for _ in range(conf.get("close", 0)):
        count = np.array([sum(1 for j in ns if j is not None and hit[j]) for ns in neigh])
        hit = hit | (candidate & (count >= conf.get("fill_neighbours", 9)))
        count = np.array([sum(1 for j in ns if j is not None and hit[j]) for ns in neigh])
        hit = hit & (count >= conf.get("keep_neighbours", 6))
    return hit


for ri, r in enumerate(regions):
    bd = r.get("border")
    if not bd:
        continue
    # Border accents: a band of fixed width along where `over` regions meet
    # the `of` region (e.g. a lining along a hood opening). Purely geometric,
    # so it traces the edge cleanly from every view.
    of = np.isin(label, [names.index(n) for n in bd["of"]])
    if "of_z" in bd:
        of &= (cpos[:, 2] >= bd["of_z"][0]) & (cpos[:, 2] <= bd["of_z"][1])
    tree = KDTree(int(of.sum()))
    for k, p in enumerate(cpos[of]):
        tree.insert(p, k)
    tree.balance()
    band = np.isin(label, [names.index(n) for n in bd["over"]]) & allowed[:, ri]
    width = bd.get("width_cells", 2) * cell
    near = np.array([b and tree.find(p)[2] <= width for b, p in zip(band, cpos)]) if of.any() else band & False
    if "facing" in bd:
        d = np.array(bd["facing"]["direction"], float)
        near &= cnrm @ (d / np.linalg.norm(d)) >= bd["facing"].get("min", 0)
    near = close_accent(near, band, bd)  # fill within `over` only; never take `of` cells
    label[near] = ri
    accent_cells[r["name"]] = int(near.sum())
for ri, r in enumerate(regions):
    pr = r.get("project")
    if not pr:
        continue
    cams_path = path(pr["cameras"])
    cam = json.loads(cams_path.read_text())["cameras"][pr.get("view", 0)]
    M = np.array(cam["matrix_world"])
    Mi = np.linalg.inv(M)
    size, ortho = cam["size"], cam["ortho_scale"]
    edit = srgb_pixels(bpy.data.images.load(str(cams_path.parent / cam["edit"])))[::-1]
    pos_img = bpy.data.images.load(str(cams_path.parent / cam["position"]))
    pw, ph = pos_img.size
    pos = np.empty(pw * ph * 4, np.float32)
    pos_img.pixels.foreach_get(pos)
    pos = pos.reshape(ph, pw, 4)[::-1]
    local = cpos @ Mi[:3, :3].T + Mi[:3, 3]
    px = np.floor((local[:, 0] / ortho + .5) * size).astype(int)
    py = np.floor((.5 - local[:, 1] / ortho) * size).astype(int)
    inside = (px >= 0) & (px < size) & (py >= 0) & (py < size)
    px, py = np.clip(px, 0, size - 1), np.clip(py, 0, size - 1)
    forward = -M[:3, 2]  # camera looks down its -Z
    facing = -(cnrm @ forward) >= pr.get("facing", .2)
    seen = np.linalg.norm(pos[py, px, :3] - cpos, axis=1) <= pr.get("depth_tolerance", .02)
    colour = edit[py, px]
    opaque = colour[:, 3] > .5
    dist = np.sqrt(((lab(colour[:, :3] * 255)[:, None] - lab(np.array(r["sprite"]))[None]) ** 2).sum(2)).min(1)
    hit = inside & facing & seen & opaque & (dist <= pr.get("match", 20))
    if "toward" in pr:
        # Inner surfaces only (e.g. a hood lining): the normal must point at a
        # given world point, which rejects the outer rim seen from the front.
        to = np.array(pr["toward"]["point"]) - cpos
        to /= np.maximum(np.linalg.norm(to, axis=1, keepdims=True), 1e-9)
        hit &= (cnrm * to).sum(1) >= pr["toward"].get("min", 0)
    if "over" in pr:
        hit &= np.isin(label, [names.index(n) for n in pr["over"]])
    hit &= allowed[:, ri]  # objects/group/z constraints apply to accents too
    # Drop isolated hits (sprite highlight pixels along an unrelated edge).
    need = pr.get("min_neighbours", 3)
    for _ in range(2):
        hit = np.array([h and sum(1 for j in ns if j is not None and hit[j]) >= need
                        for h, ns in zip(hit, neigh)])
    # Optional closing: candidate cells (same constraints, any colour) with many
    # accent neighbours join, then ragged fringe cells leave, so an accent reads
    # as one painted shape rather than registration noise.
    candidate = inside & facing & seen & opaque & allowed[:, ri]
    if "over" in pr:
        candidate &= np.isin(label, [names.index(n) for n in pr["over"]])
    hit = close_accent(hit, candidate, pr)
    label[hit] = ri
    accent_cells[r["name"]] = int(hit.sum())

# shade
light = SPEC.get("light", {})
ldir = np.array(light.get("direction", [0, -.35, 1.0]), float)
ldir /= np.linalg.norm(ldir)
lw, gw, damp = light.get("weight", .35), light.get("generator_weight", .65), light.get("dither", .5)
lum = srgb_luma(ccol)
lam = np.clip(cnrm @ ldir, -1, 1) * .5 + .5
bayer = BAYER4[(ucells[:, 0] + ucells[:, 2]) % 4, (ucells[:, 1] + ucells[:, 2]) % 4]
cell_rgb = np.zeros((ncell, 3))
coverage = {}
for ri, r in enumerate(regions):
    m = label == ri
    coverage[r["name"]] = int(m.sum())
    if not m.any():
        continue
    ramp = np.array(palettes[r["name"]], float)
    # Per-region overrides: painted creases in the generator colour (e.g. on a
    # gauntlet) become hard ramp bands that read as folds; a region can lean
    # on the lattice light instead, and/or blur generator shading over its cells.
    shade = {**light, **r.get("light", {})}
    rgw, rlw, rdamp = shade.get("generator_weight", gw), shade.get("weight", lw), shade.get("dither", damp)
    rl = lum.copy()
    for _ in range(r.get("shade_smooth", 0)):
        nxt = rl.copy()
        for i in np.nonzero(m)[0]:
            js = [j for j in neigh[i] if j is not None and label[j] == ri]
            if js:
                nxt[i] = (rl[i] + rl[js].sum()) / (1 + len(js))
        rl = nxt
    lo, hi = np.percentile(rl[m], [5, 95])
    g = np.clip((rl[m] - lo) / max(hi - lo, 1e-6), 0, 1)
    t = rgw * g + rlw * lam[m]
    t = t / max(rgw + rlw, 1e-6)
    steps = len(ramp)
    idx = np.clip(np.floor(t * steps + bayer[m] * rdamp), 0, steps - 1).astype(int)
    cell_rgb[m] = ramp[idx]

# ---------------------------------------------------------------- write
outputs = []
start = 0
centre_xy = np.median(allpos[:, :2], axis=0)


def save_png(rgb, out_path):
    h, w = rgb.shape[:2]
    img = bpy.data.images.new(out_path.stem, w, h, alpha=False)
    flat = np.concatenate([np.clip(rgb, 0, 255)[::-1] / 255, np.ones((h, w, 1))], 2).astype(np.float32)
    img.pixels.foreach_set(flat.ravel())
    img.filepath_raw = str(out_path)
    img.file_format = "PNG"
    img.save()
    bpy.data.images.remove(img)

canvases = {}  # one canvas per output PNG; several objects may share a material image
for rec in records:
    n = len(rec["rows"])
    sl = inverse[start:start + n]
    start += n
    size = rec["size"]
    name = rec["out"] or f"{rec['material']}.png"
    rgb, filled, writes = canvases.setdefault(name, (np.zeros((size, size, 3)), np.zeros((size, size), bool), []))
    # Overlapping UVs (e.g. a garment's inner and outer faces sharing a chart):
    # write innermost first so the outermost surface owns the shared texel.
    radius = np.linalg.norm(rec["pos"][:, :2] - centre_xy, axis=1)
    order = np.argsort(radius, kind="stable")
    rgb[rec["rows"][order], rec["cols"][order]] = cell_rgb[sl][order]
    flat_index = rec["rows"] * size + rec["cols"]
    shared = n - len(np.unique(flat_index))
    filled[rec["rows"], rec["cols"]] = True
    writes.append({"object": rec["object"], "material": rec["material"], "png": str(OUT / name), "texels": n,
                   "texels_sharing_uv": int(shared)})
for name, (rgb, filled, writes) in canvases.items():
    rgb, _ = dilate(rgb, filled, SPEC.get("dilate", 8))
    save_png(np.round(rgb), OUT / name)
    outputs.extend(writes)

(OUT / "palette-cells.json").write_text(json.dumps({
    "spec": str(SPEC_PATH), "cell_size": cell, "cells": ncell, "model_height": height,
    "palettes": palettes, "region_cells": coverage, "outputs": outputs,
    "reference_misses": int((~chit).sum()), "accent_cells": accent_cells, "cells_without_allowed_region": int(unconstrained.sum()),
    "inputs": {"reference_glb": str(path(SPEC["reference_glb"])), "target_glb": str(path(SPEC["target_glb"])),
               "reference_color": str(path(SPEC["reference_color"])) if "reference_color" in SPEC else None,
               "sprites": [str(path(p)) for p in SPEC["sprites"]]},
}, indent=2) + "\n")
print(json.dumps({"palettes": palettes, "region_cells": coverage}), flush=True)
