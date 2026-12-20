#!/usr/bin/env python3
"""Locked Asset Studio production pipeline: Concept -> 4-View NB3 Clay -> Meshy 50K
-> 40-View L2 Re-Conditioned NB3 Paint -> Selective Hybrid (2K Body + 3K BBSplat Accents)
-> Canonical 125-Bone Parahuman Skeleton (or optional 24-Bone Meshy Rig) & Live Animated WebGL2 Hub Bundle.

Proven on npc-247 (rd-2stage-txt-final_00032_):
  - Pre-paint scaffold-vs-concept IoU: 0.9481 (1.05% aspect err)
  - 44-view painted split mean IoU:    0.9835 (0 alignment warnings)
  - Held-out Selective Hybrid metrics: PSNR 25.25 dB, SSIM 0.8214, LPIPS 0.0427,
                                       Face DINOv2 0.9327, Halo 0.0008, Helium 70.5/100
  - Canonical 125-bone Parahuman rig:  57/57 mpfb-123 joints (0 errors), breast_l/r + h_glute_l/r
                                       + 30 articulated finger bones, verified 6/6 live in Chrome

Stages (idempotent & resumable via --from / --to or explicit stage list):
  1. fetch       Pull approved concept from Studio Concepts API (+ clean alpha cutout)
  2. clay        Generate 4 orthographic matte-grey NB3 clay views (front/back/left/right)
  3. mesh        Meshy 4-view reconstruction -> 50K 1.78m scaffold.glb (+ optional Meshy 24-bone rig)
  4. paint       44 clay cameras -> concept-fit gate -> 40-view L2 3D-projected NB3 paint
                 -> split alignment check -> L1 --stabilize pv-data & check-data
  5. body        Bake 2K UV-packed body albedo & partition solid body vs BBSplat accents
  6. bake        Train Selective Hybrid (3072x16x16 accents) on cached Colab GPU (+ Helium critic)
  7. rig-export  Transfer canonical 125-bone Parahuman skeleton (breast/glute/30 finger bones +
                 native mpfb-123 clips + surgical armpit separation) or Meshy 24-bone rig onto
                 2K body GLB + skinned .bbbin accent cards -> live .bbsplat.json bundle
  8. publish     Publish live animated WebGL2 bundle to Asset Studio Hub and verify HTTP 200
"""
from __future__ import annotations

import argparse
import concurrent.futures
import json
import os
import shutil
import subprocess
import sys
import urllib.request
from pathlib import Path
from typing import Dict, List, Optional, Sequence, Tuple

import numpy as np
from PIL import Image


STAGES = ("fetch", "clay", "mesh", "paint", "body", "bake", "rig-export", "publish")
REPO = Path(__file__).resolve().parents[4]
OPEN3D_PY = REPO / ".runtime/tools/splat-mesh/bin/python"
PAINTED_VIEWS = REPO / "workers/py/gsplat_suite/painted/painted_views.py"
MESHY_MV = REPO / "workers/py/gsplat_suite/mesh/meshy_multiview.py"
MESHY_RIG = REPO / "workers/py/gsplat_suite/mesh/meshy_rig.py"
FLOOD_CUT = REPO / "workers/py/gsplat_suite/mesh-splat/flood_cut.py"
COLAB_RUNNER = REPO / "workers/py/gsplat_suite/hosts/colab/run_humanoid_trial.sh"
VISUAL_CRITIC = REPO / "workers/py/gsplat_suite/bench/visual_critic.py"


def _run(cmd: Sequence[str], *, cwd: Path = REPO, env: Optional[Dict[str, str]] = None) -> None:
    full_env = os.environ.copy()
    if env:
        full_env.update(env)
    print(f"+ {' '.join(str(c) for c in cmd)}", flush=True)
    subprocess.run([str(c) for c in cmd], cwd=str(cwd), env=full_env, check=True)


def _py_open3d() -> str:
    return str(OPEN3D_PY) if OPEN3D_PY.exists() else sys.executable


def _run_dir(workspace: Path) -> Path:
    stem = workspace.name
    for prefix in ("npc-", "creature-"):
        if stem.startswith(prefix):
            stem = stem[len(prefix) :]
            break
    return workspace / "work" / stem / "A"


def fetch_approved_concept(
    subject: str,
    project: str,
    hub_url: str,
    out_raw: Path,
    out_cut: Path,
    concept_front: Optional[Path] = None,
    cut_tolerance: int = 12,
) -> dict:
    """Pull the approved front concept from Asset Studio's Concepts API (or explicit path)."""
    out_raw.parent.mkdir(parents=True, exist_ok=True)
    out_cut.parent.mkdir(parents=True, exist_ok=True)

    meta: dict = {"subject": subject, "project": project}
    if concept_front is not None:
        if not concept_front.exists():
            raise FileNotFoundError(f"Explicit concept front not found: {concept_front}")
        shutil.copy2(concept_front, out_raw)
        meta["source"] = str(concept_front)
    else:
        api = f"{hub_url.rstrip('/')}/api/v1/p/{project}/concepts?subject={subject}"
        with urllib.request.urlopen(api, timeout=30) as resp:
            listing = json.loads(resp.read().decode("utf-8"))
        approvals = [a for a in listing.get("approvals", []) if a.get("view") == "front"]
        if not approvals:
            raise RuntimeError(
                f"No approved 'front' concept found in {api} for subject '{subject}'. "
                "Approve one in Asset Studio Hub or pass --concept-front."
            )
        cand_id = approvals[0]["candidateId"]
        cand = next((c for c in listing.get("candidates", []) if c.get("id") == cand_id), None)
        if cand is None:
            raise RuntimeError(f"Approved candidateId {cand_id} missing from candidates list for '{subject}'")
        img_url = f"{hub_url.rstrip('/')}/api/v1/p/{project}/concept-images/{cand['file']}"
        with urllib.request.urlopen(img_url, timeout=60) as resp:
            out_raw.write_bytes(resp.read())
        meta.update({
            "source": img_url,
            "candidateId": cand_id,
            "candidateName": cand.get("name"),
            "approvedAt": approvals[0].get("approvedAt"),
        })

    _run([sys.executable, str(FLOOD_CUT), "cut", str(out_raw), str(out_cut), "--tolerance", str(cut_tolerance)])
    return meta


def build_clay_prompts(who: str) -> Dict[str, str]:
    """Return canonical 4-view orthographic clay maquette prompts for NB3."""
    common_mat = (
        "ONE uniform neutral medium-light grey matte digital clay material with NO color, "
        "NO painted texture, NO ink outlines, and NO skin shading pigments. Broad clean sculpted "
        "clay forms with soft even diffuse studio lighting, no hard shadows, no glossy highlights. "
        "Flat darker neutral mid-grey background (RGB 105,105,105), no floor, no cast shadow."
    )
    return {
        "front": (
            f"Turn this painted character ({who}) into a plain uniform neutral light-grey matte digital "
            "clay maquette for 3D modelling. Keep the EXACT same pose, proportions, placement, and "
            "silhouette pixel-for-pixel: standing straight facing the viewer in the exact same A-pose, "
            f"plain sculpted clay eyes with no painted pupils or makeup. Render the ENTIRE figure in {common_mat} "
            "The whole figure stays in frame at the exact same size and position."
        ),
        "back": (
            f"Exact orthographic back view (180 degrees from behind) of this exact same grey clay "
            f"digital 3D sculpture maquette ({who}). Keep the EXACT same total height, exact same A-pose "
            "arm angle, exact same leg spacing, and exact vertical alignment of crown, shoulders, waist, "
            f"hips, hems, knees, boot cuffs, and soles. {common_mat}"
        ),
        "left": (
            f"Exact orthographic left side profile view (90 degrees, character facing left) of this exact "
            f"same grey clay digital 3D sculpture maquette ({who}). Keep the EXACT same total height, "
            "exact same upright A-pose posture, and exact vertical alignment of crown, chin, shoulders, "
            f"waist, hips, hems, knees, boot cuffs, and soles. {common_mat}"
        ),
        "right": (
            f"Exact orthographic right side profile view (90 degrees, character facing right) of this exact "
            f"same grey clay digital 3D sculpture maquette ({who}). Keep the EXACT same total height, "
            "exact same upright A-pose posture, and exact vertical alignment of crown, chin, shoulders, "
            f"waist, hips, hems, knees, boot cuffs, and soles. {common_mat}"
        ),
    }


def _ensure_rgb_png_and_measure_height(path: Path) -> Tuple[int, int]:
    im = Image.open(path).convert("RGB")
    im.save(path, "PNG")
    arr = np.asarray(im, dtype=np.float32)
    bg = arr[10, 10]
    diff = np.linalg.norm(arr - bg, axis=2)
    ys = np.where(diff > 18)[0]
    if len(ys) == 0:
        return 0, im.height
    return int(ys.max() - ys.min()), im.height


def stage_clay(workspace: Path, who: str, *, force: bool = False, max_height_spread: float = 0.06) -> dict:
    """Generate 4 orthographic NB3 clay maquette views and verify vertical height consistency."""
    clay_dir = workspace / "02-clay"
    clay_dir.mkdir(parents=True, exist_ok=True)
    front_concept = workspace / "01-concept/front.png"
    prompts = build_clay_prompts(who)

    front_clay = clay_dir / "front.png"
    if force or not front_clay.exists():
        _run([
            "gemini-api", "image", prompts["front"],
            "--input", str(front_concept),
            "--aspect-ratio", "2:3", "--image-size", "2K",
            "--out", str(front_clay),
        ])
    _ensure_rgb_png_and_measure_height(front_clay)

    def _gen_side(view: str) -> None:
        out_p = clay_dir / f"{view}.png"
        if force or not out_p.exists():
            _run([
                "gemini-api", "image", prompts[view],
                "--input", str(front_clay),
                "--aspect-ratio", "2:3", "--image-size", "2K",
                "--out", str(out_p),
            ])

    with concurrent.futures.ThreadPoolExecutor(max_workers=3) as pool:
        futs = [pool.submit(_gen_side, v) for v in ("back", "left", "right")]
        for f in futs:
            f.result()

    heights: Dict[str, float] = {}
    for v in ("front", "back", "left", "right"):
        h_px, img_h = _ensure_rgb_png_and_measure_height(clay_dir / f"{v}.png")
        heights[v] = round(h_px / max(img_h, 1), 4)

    spread = max(heights.values()) - min(heights.values())
    report = {"heights_frac": heights, "spread": round(spread, 4), "max_spread": max_height_spread}
    if spread > max_height_spread:
        print(f"WARN: 4-view clay height spread {spread:.4f} > {max_height_spread:.4f}: {heights}", flush=True)
    return report


def decimate_normalize_scaffold(raw_glb: Path, out_glb: Path, target_tris: int = 50000, height_m: float = 1.78) -> None:
    """Decimate Meshy raw GLB to target_tris and normalize to Y-up/Z-up exact height_m with feet at 0."""
    out_glb.parent.mkdir(parents=True, exist_ok=True)
    py_expr = f"""
import bpy
bpy.ops.wm.read_factory_settings(use_empty=True)
bpy.ops.import_scene.gltf(filepath={str(raw_glb)!r})
meshes = [o for o in bpy.data.objects if o.type == "MESH"]
bpy.ops.object.select_all(action="DESELECT")
for o in meshes:
    o.select_set(True)
bpy.context.view_layer.objects.active = meshes[0]
if len(meshes) > 1:
    bpy.ops.object.join()
obj = bpy.context.view_layer.objects.active
bpy.ops.object.transform_apply(location=True, rotation=True, scale=True)

xs = [v.co.x for v in obj.data.vertices]
ys = [v.co.y for v in obj.data.vertices]
zs = [v.co.z for v in obj.data.vertices]
h = max(zs) - min(zs)
scale = {float(height_m)} / max(h, 1e-6)
cx = 0.5 * (min(xs) + max(xs))
cy = 0.5 * (min(ys) + max(ys))
z0 = min(zs)
for v in obj.data.vertices:
    v.co.x = (v.co.x - cx) * scale
    v.co.y = (v.co.y - cy) * scale
    v.co.z = (v.co.z - z0) * scale
obj.data.update()

tri_mod = obj.modifiers.new("Tri", "TRIANGULATE")
bpy.ops.object.modifier_apply(modifier=tri_mod.name)
cur_tris = len(obj.data.polygons)
if cur_tris > {int(target_tris)}:
    dec = obj.modifiers.new("Decimate", "DECIMATE")
    dec.ratio = float({int(target_tris)}) / float(cur_tris)
    dec.use_collapse_triangulate = True
    bpy.ops.object.modifier_apply(modifier=dec.name)

mat = bpy.data.materials.new("Clay")
mat.use_nodes = True
bsdf = mat.node_tree.nodes.get("Principled BSDF")
if bsdf:
    bsdf.inputs["Base Color"].default_value = (0.55, 0.55, 0.55, 1.0)
    bsdf.inputs["Roughness"].default_value = 0.85
obj.data.materials.clear()
obj.data.materials.append(mat)
obj.name = "meshy_scaffold"
bpy.ops.export_scene.gltf(filepath={str(out_glb)!r}, export_format="GLB", export_apply=True)
print(f"SCAFFOLD_OK tris={{len(obj.data.polygons)}} verts={{len(obj.data.vertices)}}")
"""
    _run(["blender", "--background", "--python-expr", py_expr])


def stage_mesh(
    workspace: Path,
    *,
    target_tris: int = 50000,
    height_m: float = 1.78,
    run_rig: bool = True,
    rig_polycount: int = 40000,
    force: bool = False,
) -> None:
    """Submit 4-view clay to Meshy, decimate to 50K scaffold.glb, and optionally auto-rig."""
    meshy_dir = workspace / "03-meshy"
    clay_dir = workspace / "02-clay"
    raw_glb = meshy_dir / "model.glb"
    if force or not raw_glb.exists():
        _run([
            sys.executable, str(MESHY_MV), str(meshy_dir),
            str(clay_dir / "front.png"), str(clay_dir / "back.png"),
            str(clay_dir / "left.png"), str(clay_dir / "right.png"),
            "--pose", "", "--no-texture",
        ])

    scaffold_glb = workspace / "02-guide/scaffold/scaffold.glb"
    if force or not scaffold_glb.exists():
        decimate_normalize_scaffold(raw_glb, scaffold_glb, target_tris=target_tris, height_m=height_m)

    if run_rig:
        rig_dir = workspace / "06-rig"
        if force or not (rig_dir / "rigged-glb.glb").exists():
            _run([
                sys.executable, str(MESHY_RIG), str(meshy_dir), str(rig_dir),
                "--polycount", str(rig_polycount), "--height", str(height_m),
            ])


def stage_paint(
    workspace: Path,
    who: str,
    note: str,
    *,
    min_iou: float = 0.88,
    max_aspect_err: float = 0.06,
    allow_gate_fail: bool = False,
    force: bool = False,
) -> None:
    """Render 44 clay cameras, gate scaffold-vs-concept IoU, paint 40 L2 views + 4 check, stabilize."""
    brief_dir = workspace / "00-brief"
    brief_dir.mkdir(parents=True, exist_ok=True)
    painted_json = brief_dir / "painted.json"
    if force or not painted_json.exists():
        painted_json.write_text(json.dumps({
            "who": who,
            "note": note,
            "refs": ["01-concept/approved/front.png"],
        }, indent=2) + "\n", encoding="utf-8")

    py = _py_open3d()
    _run([py, str(PAINTED_VIEWS), "frame", str(workspace)])
    all_grids = ["cardinal", "diagonal", "between-a", "between-b", "high", "low", "upper", "lower", "face", "head", "check"]
    _run([py, str(PAINTED_VIEWS), "render", str(workspace), *all_grids])

    gate_cmd = [
        py, str(PAINTED_VIEWS), "check-scaffold", str(workspace),
        "--min-iou", str(min_iou), "--max-aspect-err", str(max_aspect_err),
    ]
    if not allow_gate_fail:
        gate_cmd.append("--strict")
    _run(gate_cmd)

    # Paint 8 anchor views (cardinal + diagonal)
    anchor_cmd = [py, str(PAINTED_VIEWS), "paint", str(workspace), "cardinal", "diagonal"]
    if force:
        anchor_cmd.append("--force")
    _run(anchor_cmd)

    # 3D-project anchors onto all 9 follow-up grids
    followup = ["between-a", "between-b", "high", "low", "upper", "lower", "face", "head", "check"]
    _run([py, str(PAINTED_VIEWS), "project", str(workspace), *followup])

    # Paint remaining 9 grids in 3 parallel groups with L2 --recondition
    groups = [
        ["between-a", "between-b", "high"],
        ["low", "upper", "lower"],
        ["face", "head", "check"],
    ]

    def _paint_group(g: List[str]) -> None:
        cmd = [py, str(PAINTED_VIEWS), "paint", str(workspace), "--recondition", *g]
        if force:
            cmd.append("--force")
        _run(cmd)

    with concurrent.futures.ThreadPoolExecutor(max_workers=3) as pool:
        futs = [pool.submit(_paint_group, g) for g in groups]
        for f in futs:
            f.result()

    _run([py, str(PAINTED_VIEWS), "split", str(workspace)])
    _run([py, str(PAINTED_VIEWS), "data", str(workspace), "--stabilize"])
    _run([py, str(PAINTED_VIEWS), "data", str(workspace), "check"])


def stage_body(workspace: Path, *, preset: str = "hair-and-hem", tex_size: int = 2048) -> None:
    """Partition 50K Meshy scaffold and bake 2K UV-packed body albedo."""
    rdir = _run_dir(workspace)
    env = {"PYTHONPATH": str(REPO / "workers/py/bbsplat")}
    _run([
        _py_open3d(), "-m", "bbsplat_gsplat.body_mesh_bake",
        "--scaffold", str(workspace / "02-guide/scaffold/scaffold.glb"),
        "--transform", str(rdir / "bound/score/transform.json"),
        "--data", str(rdir / "bake/pv-data"),
        "--out", str(workspace / "05-colab/hybrid-body"),
        "--preset", preset,
        "--tex-size", str(tex_size),
    ], env=env)


def stage_bake(
    workspace: Path,
    subject: str,
    *,
    gpu: str = "T4",
    accent_cap: int = 3072,
    hybrid_steps: int = 5000,
    with_full_6k: bool = False,
) -> None:
    """Train Selective Hybrid on Colab (cached CUDA wheels, auto-stops on exit)."""
    rdir = _run_dir(workspace)
    portraits = workspace / "05-colab/portraits"
    portraits.mkdir(parents=True, exist_ok=True)
    # Square-pad approved front concept so critic_sheet canonical ref never stretches
    im = Image.open(workspace / "01-concept/front.png").convert("RGB")
    side = max(im.size)
    sq = Image.new("RGB", (side, side), im.getpixel((10, 10)))
    sq.paste(im, ((side - im.width) // 2, (side - im.height) // 2))
    sq.save(portraits / "front.png")

    cmd = [
        "bash", str(COLAB_RUNNER),
        "--subject", subject,
        "--train-data", str(rdir / "bake/pv-data"),
        "--heldout-data", str(rdir / "painted/check-data"),
        "--hybrid-body", str(workspace / "05-colab/hybrid-body"),
        "--portraits", str(portraits),
        "--transform", str(rdir / "bound/score/transform.json"),
        "--out", str(workspace / "05-colab/results"),
        "--gpu", gpu,
        "--session", f"{subject}-hybrid",
        "--accent-cap", str(accent_cap),
        "--hybrid-steps", str(hybrid_steps),
    ]
    if not with_full_6k:
        cmd.append("--hybrid-only")
    _run(cmd)


def build_parahuman_donor_recipe(
    *,
    preset: str = "mpfb-valkyrie",
    height_m: float = 1.78,
    shoulder_width: float = 0.78,
    arms_deg: float = -29.0,
    elbow_flex_deg: float = -28.0,
    gender: float = 0.0,
) -> dict:
    """Build a bare, bald styled Parahuman donor recipe matched to a Meshy character's A-pose."""
    return {
        "preset": preset,
        "quality": "medium",
        "surface": "styled",
        "pose": {
            "name": "match-meshy-a-pose",
            "portrait": {
                "arms": float(arms_deg),
                "legs": -5.5,
                "forearms": 0.0,
                "armPitch": 0.0,
                "elbowFlex": float(elbow_flex_deg),
                "palmFacing": 10.0,
                "toeOut": 4.0,
                "handCurl": 0.04,
            },
        },
        "mittenHands": False,
        "params": {
            "frame.basis": "mpfb",
            "frame.height": float(height_m),
            "body.gender": float(gender),
            "body.shoulderWidth": float(shoulder_width),
            "outfit.top": "none",
            "outfit.bottom": "none",
            "outfit.shoes": "none",
            "outfit.belt": "none",
            "outfit.cloak": "none",
            "outfit.armor": "none",
            "style.hairStyle": "bald",
        },
    }


def _studio_bin() -> str:
    b = REPO / "bin/studio"
    return str(b) if b.exists() else "studio"


def stage_rig_export(
    workspace: Path,
    subject: str,
    *,
    rig_mode: str = "parahuman",
    parahuman_recipe: Optional[Path] = None,
    parahuman_preset: str = "mpfb-valkyrie",
    shoulder_width: float = 0.78,
    arms_deg: float = -29.0,
    display_name: Optional[str] = None,
) -> Path:
    """Build rigged, animated Selective Hybrid bundle (2K SkinnedMesh GLB + skinned .bbbin).

    - `rig_mode == "parahuman"` (canonical default): transfers Asset Studio's 125-bone Parahuman
      skeleton (`breast_l/r`, `h_glute_l/r`, 30 finger bones, `h_armpit/h_pec/h_deltoid` + twist
      bones) and bakes native `mpfb-123` authored clips (`Standing-Idle`, `Walk`, `Wave`, `Jump`).
    - `rig_mode == "meshy"`: transfers the 24-bone Meshy auto-rig GLB + Walk/Run clips.
    """
    rdir = _run_dir(workspace)
    out_dir = workspace / "07-bundle"
    accent_npz = workspace / "05-colab/results/results/selective-hybrid/fit/accent_model_exact.npz"
    transform_json = workspace / "05-colab/results/stage" / workspace.name / "transform.json"
    if not transform_json.exists():
        transform_json = rdir / "bound/score/transform.json"
    env = {"PYTHONPATH": str(REPO / "workers/py/bbsplat")}

    if rig_mode == "parahuman":
        pr_dir = workspace / "06-parahuman-rig"
        pr_dir.mkdir(parents=True, exist_ok=True)
        studio = _studio_bin()
        recipe_path = parahuman_recipe or (pr_dir / "donor_recipe.json")
        if not recipe_path.exists():
            base_rec = build_parahuman_donor_recipe(
                preset=parahuman_preset,
                shoulder_width=shoulder_width,
                arms_deg=arms_deg,
            )
            body_dir = workspace / "05-colab/hybrid-body"
            if (body_dir / "body_mesh.npz").exists():
                sys.path.insert(0, str(REPO / "workers/py/bbsplat"))
                from bbsplat_gsplat.parahuman_rig import fit_donor_recipe_to_meshy
                base_rec, fit_rep = fit_donor_recipe_to_meshy(
                    body_dir=body_dir,
                    transform_json=transform_json,
                    base_recipe=base_rec,
                    studio_bin=studio,
                    work_dir=pr_dir,
                )
                print(f"[rig-export] auto-fit donor pose to Meshy mesh: {fit_rep}")
            recipe_path.write_text(json.dumps(base_rec, indent=2) + "\n", encoding="utf-8")
        donor_posed = pr_dir / "parahuman_donor_styled.glb"
        donor_rest = pr_dir / "parahuman_donor_rest.glb"
        clips_glb = pr_dir / "parahuman_authored_clips.glb"

        _run([studio, "parahuman", "export-glb", "--recipe", str(recipe_path), "--surface", "styled", "--out", str(donor_posed)])
        _run([studio, "parahuman", "export-glb", "--recipe", str(recipe_path), "--pose", "a-pose", "--surface", "styled", "--out", str(donor_rest)])

        authored = REPO / "packages/motion-data/packs/authored"
        clip_list = ",".join(
            str(authored / f)
            for f in ("Standing-Idle.motion.json", "Walk.motion.json", "Wave.motion.json", "Jump.motion.json")
            if (authored / f).exists()
        )
        if clip_list:
            _run([
                studio, "motion", "bake",
                "--clips", clip_list,
                "--rig", "mpfb-123",
                "--reference-rig", str(donor_rest),
                "--skeleton-only",
                "--out", str(clips_glb),
            ])

        stem = f"{subject}-parahuman-125"
        cmd = [
            _py_open3d(), "-m", "bbsplat_gsplat.parahuman_rig",
            "--body-dir", str(workspace / "05-colab/hybrid-body"),
            "--accent-npz", str(accent_npz),
            "--donor-posed", str(donor_posed),
            "--donor-rest", str(donor_rest),
            "--transform", str(transform_json),
            "--out-dir", str(out_dir),
            "--stem", stem,
            "--name", display_name or f"{subject} — Animated Selective Hybrid (Parahuman 125-Bone Rig)",
        ]
        if clips_glb.exists():
            cmd.extend(["--clip-pack", str(clips_glb)])
        _run(cmd, env=env)
        return out_dir / f"{stem}.bbsplat.json"

    if rig_mode in ("seated-idle", "static"):
        static_only = (rig_mode == "static")
        stem = f"{subject}-static" if static_only else f"{subject}-seated-idle"
        cmd = [
            _py_open3d(), "-m", "bbsplat_gsplat.seated_rig",
            "--body-dir", str(workspace / "05-colab/hybrid-body"),
            "--accent-npz", str(accent_npz),
            "--transform", str(transform_json),
            "--out-dir", str(out_dir),
            "--stem", stem,
            "--name", display_name or (
                f"{subject} — Static Selective Hybrid (2K Mesh + 3K BBSplat)"
                if static_only
                else f"{subject} — Seated Selective Hybrid (3-Bone Idle)"
            ),
        ]
        if static_only:
            cmd.append("--static")
        _run(cmd, env=env)
        return out_dir / f"{stem}.bbsplat.json"

    rig_dir = workspace / "06-rig"
    rig_glb = rig_dir / "rigged-glb.glb"
    if rig_glb.exists():
        cmd = [
            _py_open3d(), "-m", "bbsplat_gsplat.rig_hybrid",
            "--body-dir", str(workspace / "05-colab/hybrid-body"),
            "--accent-npz", str(accent_npz),
            "--rig-glb", str(rig_glb),
            "--transform", str(transform_json),
            "--out-dir", str(out_dir),
            "--stem", f"{subject}-hybrid-animated",
            "--name", display_name or f"{subject} — Animated Selective Hybrid (Meshy 50K + 3K BBSplat)",
        ]
        for cname, fname in (("Walk", "walking_glb.glb"), ("Run", "running_glb.glb")):
            cp = rig_dir / fname
            if cp.exists():
                cmd.extend(["--clip", f"{cname}={cp}"])
        _run(cmd, env=env)
        return out_dir / f"{subject}-hybrid-animated.bbsplat.json"

    raise FileNotFoundError(f"Rigged GLB not found at {rig_glb}; run 'mesh' stage with --rig-mode meshy.")


def stage_publish(
    manifest_path: Path,
    subject: str,
    *,
    hub_url: str = "http://127.0.0.1:7860",
    project: str = "studio-demo",
    title: Optional[str] = None,
) -> dict:
    """Publish live WebGL2 animated Selective Hybrid bundle to Asset Studio Hub and verify HTTP 200."""
    payload = {
        "project": project,
        "title": title or f"{subject} — Animated Selective Hybrid (Parahuman 125-Bone Rig)",
        "description": "Locked Meshy Selective Hybrid production pipeline output (2K 50K SkinnedMesh + skinned 3K BBSplat accents on canonical 125-bone Parahuman skeleton).",
        "mode": "single",
        "paths": [str(manifest_path.resolve())],
    }
    req = urllib.request.Request(
        f"{hub_url.rstrip('/')}/api/v1/review-batches",
        data=json.dumps(payload).encode("utf-8"),
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=30) as resp:
        res = json.loads(resp.read().decode("utf-8"))
    bid = res.get("id") or res["batch"]["id"]

    # Verify HTTP 200 on manifest + all companion files
    checked = 0
    items = res.get("items") or res.get("batch", {}).get("items") or [{"name": manifest_path.name}]
    for item in items:
        rel = item["name"]
        u = f"{hub_url.rstrip('/')}/api/v1/review-batches/{bid}/media/{rel}"
        with urllib.request.urlopen(u, timeout=10) as r:
            assert r.status == 200
            mf = json.loads(r.read().decode("utf-8"))
            checked += 1
        base = u.rsplit("/", 1)[0]
        for k in ("body", "atlas", "core"):
            if mf.get(k):
                req_h = urllib.request.Request(f"{base}/{mf[k]}", method="HEAD")
                with urllib.request.urlopen(req_h, timeout=10) as r2:
                    assert r2.status == 200
                    checked += 1
    out = {
        "batch_id": bid,
        "verified_urls": checked,
        "hub_url": f"https://asset-studio.dragonden.stream/?p={project}&tab=feed&batch={bid}",
        "sidecar_pill": f"[{payload['title']}](sidecar://art-proof-viewer/feed/feed/{bid}?p={project})",
    }
    print(json.dumps(out, indent=2))
    return out


def select_stages(from_stage: str, to_stage: str) -> List[str]:
    i0 = STAGES.index(from_stage)
    i1 = STAGES.index(to_stage)
    if i0 > i1:
        raise ValueError(f"--from ({from_stage}) comes after --to ({to_stage})")
    return list(STAGES[i0 : i1 + 1])


def main() -> None:
    ap = argparse.ArgumentParser(description="Locked Meshy 4-View Clay -> 40-View L2 -> Selective Hybrid Pipeline")
    ap.add_argument("--subject", required=True, help="Character id (e.g. npc-247)")
    ap.add_argument("--workspace", type=Path, required=True, help="Character workspace root directory")
    ap.add_argument("--who", default="", help="One-sentence character description for clay & paint prompts")
    ap.add_argument(
        "--note",
        default="Keep exact painterly brushwork and diffuse studio lighting from the approved front concept art; paint tightly inside the clay silhouette with zero drift.",
        help="Style/painting guidance note for painted.json",
    )
    ap.add_argument("--project", default="rusty-dagger", help="Source project for Concepts API fetch")
    ap.add_argument("--publish-project", default="studio-demo", help="Target Hub project for review batch publish")
    ap.add_argument("--hub-url", default="http://127.0.0.1:7860", help="Asset Studio Hub base URL")
    ap.add_argument("--concept-front", type=Path, default=None, help="Optional explicit front concept PNG path")
    ap.add_argument("--from", dest="from_stage", choices=STAGES, default="fetch")
    ap.add_argument("--to", dest="to_stage", choices=STAGES, default="publish")
    ap.add_argument("--preset", default="hair-and-hem", choices=("auto", "material", "hair-and-hem", "knight-fur-cloak", "seated-fur-beard"))
    ap.add_argument("--gpu", default="T4", choices=("T4", "L4"))
    ap.add_argument("--with-full-6k", action="store_true", help="Also train Full BBSplat 6K comparison arm on Colab")
    ap.add_argument("--rig-mode", default="parahuman", choices=("parahuman", "meshy", "seated-idle", "static"), help="Skeleton target: canonical 125-bone Parahuman (default), 3-bone seated-idle, static (no rig), or legacy 24-bone Meshy auto-rig")
    ap.add_argument("--parahuman-recipe", type=Path, default=None, help="Optional explicit Parahuman donor recipe JSON")
    ap.add_argument("--parahuman-preset", default="mpfb-valkyrie", help="Parahuman donor preset when auto-generating recipe")
    ap.add_argument("--shoulder-width", type=float, default=0.78, help="Donor body.shoulderWidth matching character shoulders")
    ap.add_argument("--arm-spread", type=float, default=-29.0, help="Donor portrait arm spread (deg) matching character A-pose")
    ap.add_argument("--no-rig", action="store_true", help="Skip Meshy auto-rigging even in --rig-mode meshy")
    ap.add_argument("--allow-gate-fail", action="store_true", help="Warn instead of aborting if check-scaffold IoU < 0.88")
    ap.add_argument("--force", action="store_true", help="Force regeneration of existing stage outputs")
    args = ap.parse_args()

    ws = args.workspace.resolve()
    ws.mkdir(parents=True, exist_ok=True)
    stages = select_stages(args.from_stage, args.to_stage)
    who = args.who or f"fantasy RPG character {args.subject}"
    stem_map = {
        "parahuman": f"{args.subject}-parahuman-125",
        "meshy": f"{args.subject}-hybrid-animated",
        "seated-idle": f"{args.subject}-seated-idle",
        "static": f"{args.subject}-static",
    }
    default_stem = stem_map[args.rig_mode]
    manifest_path = ws / "07-bundle" / f"{default_stem}.bbsplat.json"

    for st in stages:
        print(f"\n================ STAGE: {st} ({args.subject}) ================", flush=True)
        if st == "fetch":
            fetch_approved_concept(
                args.subject, args.project, args.hub_url,
                ws / "01-concept/front.png", ws / "01-concept/approved/front.png",
                concept_front=args.concept_front,
            )
        elif st == "clay":
            stage_clay(ws, who, force=args.force)
        elif st == "mesh":
            run_meshy_rig = (args.rig_mode == "meshy") and (not args.no_rig)
            stage_mesh(ws, run_rig=run_meshy_rig, force=args.force)
        elif st == "paint":
            stage_paint(ws, who, args.note, allow_gate_fail=args.allow_gate_fail, force=args.force)
        elif st == "body":
            stage_body(ws, preset=args.preset)
        elif st == "bake":
            stage_bake(ws, args.subject, gpu=args.gpu, with_full_6k=args.with_full_6k)
        elif st == "rig-export":
            manifest_path = stage_rig_export(
                ws, args.subject,
                rig_mode=args.rig_mode,
                parahuman_recipe=args.parahuman_recipe,
                parahuman_preset=args.parahuman_preset,
                shoulder_width=args.shoulder_width,
                arms_deg=args.arm_spread,
            )
        elif st == "publish":
            stage_publish(manifest_path, args.subject, hub_url=args.hub_url, project=args.publish_project)


if __name__ == "__main__":
    main()
