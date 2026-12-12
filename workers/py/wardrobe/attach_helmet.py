#!/usr/bin/env python3
"""Attach a standalone textured wardrobe helmet onto an already-textured character GLB.

Keeps helmets 100% separate from body/face texture baking (zero helmet-rim bleed on cheeks)
by appending the fitted helmet as its own independent skinned mesh primitive with its own
embedded material & baseColor texture bound rigidly to the character's `head` bone.
"""
from __future__ import annotations

import argparse
import io
import json
import math
import struct
from pathlib import Path

import numpy as np
from PIL import Image

from fit_wardrobe import fit_to_target_bounds, load_piece, recompute_normals, resolve_hair_policy, resolve_piece_paths


def _read_glb(path: Path) -> tuple[dict, bytes]:
    raw = path.read_bytes()
    if len(raw) < 20 or raw[:4] != b"glTF":
        raise ValueError(f"Invalid GLB: {path}")
    jlen = struct.unpack_from("<I", raw, 12)[0]
    doc = json.loads(raw[20 : 20 + jlen].decode("utf-8"))
    boff = 20 + jlen
    blen = struct.unpack_from("<I", raw, boff)[0]
    return doc, raw[boff + 8 : boff + 8 + blen]


def _extract_first_image(doc: dict, bin_bytes: bytes) -> tuple[bytes, str] | None:
    imgs = doc.get("images") or []
    if not imgs:
        return None
    img_idx = 0
    mats = doc.get("materials") or []
    if mats:
        bct = mats[0].get("pbrMetallicRoughness", {}).get("baseColorTexture")
        if isinstance(bct, dict) and "index" in bct:
            ti = int(bct["index"])
            img_idx = int(doc["textures"][ti]["source"])
    img = imgs[img_idx]
    bv_idx = img.get("bufferView")
    if bv_idx is None:
        return None
    bv = doc["bufferViews"][int(bv_idx)]
    off = int(bv.get("byteOffset", 0))
    ln = int(bv["byteLength"])
    return bin_bytes[off : off + ln], str(img.get("mimeType", "image/png"))


def _tint_image_bytes(img_info: tuple[bytes, str] | None, tint_hex: str) -> tuple[bytes, str] | None:
    if img_info is None:
        return None
    s = (tint_hex or "").strip().lstrip("#")
    if len(s) != 6 or s.lower() == "ffffff":
        return img_info
    try:
        tr, tg, tb = int(s[0:2], 16) / 255.0, int(s[2:4], 16) / 255.0, int(s[4:6], 16) / 255.0
    except ValueError:
        return img_info
    im = Image.open(io.BytesIO(img_info[0])).convert("RGBA")
    arr = np.asarray(im, dtype=np.float32)
    # Normalize neutral silver-white beard luminance (~0.78 mid-peak) so tint matches target hair swatch accurately
    lum = (0.299 * arr[..., 0] + 0.587 * arr[..., 1] + 0.114 * arr[..., 2]) / 255.0
    gain = np.clip(lum / 0.78, 0.0, 1.35)[..., None]
    tint = np.array([tr * 255.0, tg * 255.0, tb * 255.0], dtype=np.float32)
    arr[..., :3] = np.clip(gain * tint[None, None, :], 0.0, 255.0)
    out = io.BytesIO()
    Image.fromarray(arr.astype(np.uint8), "RGBA").save(out, format="PNG")
    return out.getvalue(), "image/png"


def _read_accessor_vec3(doc: dict, bin_bytes: bytes, acc_idx: int) -> np.ndarray:
    acc = doc["accessors"][acc_idx]
    bv = doc["bufferViews"][acc["bufferView"]]
    off = int(bv.get("byteOffset", 0)) + int(acc.get("byteOffset", 0))
    cnt = int(acc["count"])
    return np.frombuffer(bin_bytes, dtype=np.float32, count=cnt * 3, offset=off).reshape(cnt, 3)


def _measure_face_anchors_glb(doc: dict, bin_bytes: bytes, parts_doc: dict, head_j: np.ndarray, height_scale: float) -> dict:
    """Measure exact noseTip, mouthSlit, jaw, and cheek bounds directly from body.skin in the GLB."""
    prim0 = doc["meshes"][0]["primitives"][0]
    all_pos = _read_accessor_vec3(doc, bin_bytes, prim0["attributes"]["POSITION"])
    by_name = {pr["name"]: pr for pr in parts_doc.get("part_ranges", [])}

    def part_pts(name: str) -> np.ndarray | None:
        pr = by_name.get(name)
        if not pr:
            return None
        v0 = int(pr.get("vertStart", pr.get("vert_start", 0)))
        vc = int(pr.get("vertCount", pr.get("vert_count", 0)))
        if vc <= 0 or v0 + vc > len(all_pos):
            return None
        return all_pos[v0 : v0 + vc]

    skin = part_pts("body.skin")
    if skin is None:
        skin = all_pos

    eye_l = part_pts("iris.L")
    eye_r = part_pts("iris.R")
    if eye_l is not None and eye_r is not None:
        el_c = eye_l.mean(axis=0)
        er_c = eye_r.mean(axis=0)
        eye_y = float(0.5 * (el_c[1] + er_c[1]))
        eye_x = float(max(0.024, 0.5 * (abs(el_c[0]) + abs(er_c[0]))))
        eye_z = float(0.5 * (el_c[2] + er_c[2]))
    else:
        eye_y = None
        eye_x = float(0.032 * height_scale)
        eye_z = float(head_j[2] + 0.085 * height_scale)

    head_skin = skin[
        (skin[:, 1] >= head_j[1] - 0.14 * height_scale)
        & (skin[:, 1] <= head_j[1] + 0.30 * height_scale)
        & (np.abs(skin[:, 0] - head_j[0]) <= 0.18 * height_scale)
    ]
    crown_y = float(head_skin[:, 1].max()) if len(head_skin) else float(head_j[1] + 0.185 * height_scale)
    if eye_y is None:
        eye_y = float(crown_y - 0.104 * height_scale)

    chin_band = head_skin[(np.abs(head_skin[:, 0] - head_j[0]) < 0.025) & (head_skin[:, 1] < eye_y - 0.055) & (head_skin[:, 2] > eye_z - 0.035)]
    jaw_y = float(chin_band[:, 1].min()) if len(chin_band) else float(eye_y - 0.115 * height_scale)
    head_h = max(0.15, min(0.30, crown_y - jaw_y))

    # Measure real cranial width & depth directly on body.skin so hair, helmets, and hats
    # stay seated on the scalp across any body.proportions / frame.headSize / body.age.
    cran = head_skin[head_skin[:, 1] >= eye_y - 0.015 * height_scale]
    brow = head_skin[head_skin[:, 1] >= eye_y + 0.015 * height_scale]
    if len(cran) >= 12:
        skull_cx = float(np.median(cran[:, 0]))
        skull_half_x = float(np.clip(np.percentile(np.abs(cran[:, 0] - skull_cx), 98), 0.055, 0.130))
        skull_back_z = float(np.percentile(cran[:, 2], 1))
    else:
        skull_cx = float(head_j[0])
        skull_half_x = float(0.084 * (head_h / 0.226))
        skull_back_z = float(head_j[2] - 0.091 * (head_h / 0.226))
    if len(brow) >= 8:
        skull_front_z = float(np.percentile(brow[:, 2], 99))
    else:
        skull_front_z = float(head_j[2] + 0.102 * (head_h / 0.226))
    skull_half_z = max(0.070, 0.5 * (skull_front_z - skull_back_z))
    skull_cz = 0.5 * (skull_back_z + skull_front_z)
    skull_scale = head_h / 0.226
    skull_origin = [skull_cx, crown_y - 0.855 * head_h, skull_cz]

    nose_band = head_skin[(np.abs(head_skin[:, 0]) < 0.008) & (head_skin[:, 1] < eye_y - 0.010) & (head_skin[:, 1] > eye_y - 0.065)]
    if len(nose_band):
        ni = int(np.argmax(nose_band[:, 2]))
        nose_tip_y = float(nose_band[ni, 1])
    else:
        nose_tip_y = float(eye_y - 0.145 * head_h)

    y_hi = nose_tip_y - 0.012
    y_lo = max(jaw_y + 0.012, nose_tip_y - 0.068)
    mid = head_skin[(np.abs(head_skin[:, 0]) < 0.006) & (head_skin[:, 1] >= y_lo) & (head_skin[:, 1] <= y_hi) & (head_skin[:, 2] > eye_z - 0.018)]
    upper_y = nose_tip_y - 0.022
    upper_z = eye_z + 0.018
    lower_y = upper_y - 0.016
    mouth_z = upper_z
    mouth_slit_y = 0.5 * (upper_y + lower_y)
    if len(mid):
        up_m = mid[mid[:, 1] >= nose_tip_y - 0.032]
        if len(up_m):
            ui = int(np.argmax(up_m[:, 2]))
            upper_y, upper_z = float(up_m[ui, 1]), float(up_m[ui, 2])
        lo_m = mid[(mid[:, 1] <= upper_y - 0.008) & (mid[:, 1] >= upper_y - 0.026)]
        if len(lo_m):
            li = int(np.argmax(lo_m[:, 2]))
            lower_y = float(lo_m[li, 1])
            mouth_z = max(upper_z, float(lo_m[li, 2]))
        mouth_slit_y = 0.5 * (upper_y + lower_y)

    jaw_side = head_skin[(head_skin[:, 1] >= jaw_y + 0.010) & (head_skin[:, 1] <= eye_y - 0.020) & (head_skin[:, 2] >= head_j[2] - 0.025)]
    jaw_half_w = float(np.percentile(np.abs(jaw_side[:, 0]), 98)) if len(jaw_side) else float(eye_x * 2.25)

    return {
        "eyeX": eye_x,
        "eyeY": eye_y,
        "eyeZ": eye_z,
        "headH": head_h,
        "crownY": crown_y,
        "jawY": jaw_y,
        "skullCx": skull_cx,
        "skullHalfX": skull_half_x,
        "skullBackZ": skull_back_z,
        "skullFrontZ": skull_front_z,
        "skullCz": skull_cz,
        "skullHalfZ": skull_half_z,
        "skullScale": skull_scale,
        "skullOrigin": skull_origin,
        "noseTipY": nose_tip_y,
        "upperLipY": upper_y,
        "lowerLipY": lower_y,
        "mouthSlitY": mouth_slit_y,
        "mouthZ": mouth_z,
        "mouthHalfW": eye_x * 0.84,
        "jawHalfW": jaw_half_w,
        "tmjY": eye_y - 0.13 * head_h,
        "tmjZ": eye_z - 0.34 * head_h,
    }


def _build_beard_morph_deltas(pos: np.ndarray, anchors: dict, target_names: list[str]) -> list[np.ndarray]:
    """Compute per-target relative POSITION deltas for a 3D beard matching MPFB2 facial blendshapes."""
    deltas: list[np.ndarray] = []
    x = pos[:, 0]
    y = pos[:, 1]
    z = pos[:, 2]
    ax = np.abs(x)
    jaw_span_x = anchors["eyeX"] * 2.45
    y_slit = anchors["mouthSlitY"]
    m_half_w = max(0.012, anchors["mouthHalfW"])
    tmj_y = anchors["tmjY"]
    tmj_z = anchors["tmjZ"]
    mouth_z = anchors["mouthZ"]

    def smoothstep(e0, e1, v: np.ndarray) -> np.ndarray:
        diff = e1 - e0
        denom = np.where(np.abs(diff) > 1e-6, diff, 1e-6)
        t = np.clip((v - e0) / denom, 0.0, 1.0)
        return t * t * (3.0 - 2.0 * t)

    def jaw_delta(deg: float, pucker: bool = False) -> np.ndarray:
        d = np.zeros_like(pos, dtype=np.float32)
        x_norm = np.clip(ax / m_half_w, 0.0, 1.4)
        local_slit = y_slit + 0.0014 * x_norm * x_norm
        below_slit = smoothstep(local_slit + 0.002, local_slit - 0.004, y)
        front_mask = smoothstep(tmj_z, mouth_z - 0.055, z)
        lat_falloff = 1.0 - smoothstep(m_half_w * 0.85, jaw_span_x, ax)
        jaw_w = below_slit * front_mask * (0.35 + 0.65 * lat_falloff)
        ang = math.radians(deg) * jaw_w
        ca = np.cos(ang)
        sa = np.sin(ang)
        ry = y - tmj_y
        rz = z - tmj_z
        ny = tmj_y + ry * ca - rz * sa
        nz = tmj_z + ry * sa + rz * ca
        d[:, 1] = ny - y
        d[:, 2] = nz - z
        up_must = (
            smoothstep(local_slit - 0.001, local_slit + 0.003, y)
            * (1.0 - smoothstep(local_slit + 0.008, local_slit + 0.020, y))
            * (1.0 - smoothstep(m_half_w * 0.55, m_half_w * 1.25, ax))
        )
        d[:, 1] += (0.0012 if pucker else 0.0022) * up_must
        d[:, 2] += (0.0028 if pucker else 0.0008) * up_must
        if pucker:
            ring = (1.0 - smoothstep(0.004, 0.024, np.abs(y - local_slit))) * (1.0 - smoothstep(m_half_w * 0.55, m_half_w * 1.3, ax))
            d[:, 0] += -0.14 * x * ring
            d[:, 2] += 0.0038 * ring
        return d

    for name in target_names:
        if name == "mouth_open":
            deltas.append(jaw_delta(11.8, pucker=False))
        elif name == "mouth_oh":
            deltas.append(jaw_delta(8.2, pucker=True))
        elif name in ("mouth_smile", "mouth_frown"):
            sgn = 1.0 if name == "mouth_smile" else -1.0
            d = jaw_delta(2.0 if sgn < 0 else 0.0, pucker=False)
            cx = (ax - m_half_w * 0.92) / 0.022
            cy = (y - y_slit) / 0.018
            w = np.exp(-0.5 * (cx * cx + cy * cy))
            d[:, 0] += np.sign(x) * (0.003 if sgn > 0 else -0.0012) * w
            d[:, 1] += (0.0045 if sgn > 0 else -0.004) * w
            d[:, 2] += (-0.0015 if sgn > 0 else 0.001) * w
            deltas.append(d)
        else:
            deltas.append(np.zeros_like(pos, dtype=np.float32))
    return deltas


def _append_head_attachment(
    doc: dict,
    buf: bytearray,
    slot: str,
    piece_id: str,
    pos: np.ndarray,
    faces: np.ndarray,
    uv: np.ndarray,
    joints: np.ndarray,
    weights: np.ndarray,
    img_info: tuple[bytes, str] | None,
    metallic: float,
    roughness: float,
    morph_deltas: list[np.ndarray] | None = None,
) -> int:
    norm = recompute_normals(pos, faces).astype(np.float32)

    def append_bytes(data: bytes, target: int | None = None) -> int:
        while len(buf) % 4:
            buf.append(0)
        off = len(buf)
        buf.extend(data)
        bv = {"buffer": 0, "byteOffset": off, "byteLength": len(data)}
        if target is not None:
            bv["target"] = target
        bv_idx = len(doc["bufferViews"])
        doc["bufferViews"].append(bv)
        return bv_idx

    def add_accessor(arr: np.ndarray, comp_type: int, acc_type: str, target: int | None = None, with_minmax: bool = False) -> int:
        raw = np.ascontiguousarray(arr).tobytes()
        bv_idx = append_bytes(raw, target=target)
        acc = {
            "bufferView": bv_idx,
            "componentType": comp_type,
            "count": int(arr.size if acc_type == "SCALAR" else len(arr)),
            "type": acc_type,
        }
        if with_minmax:
            acc["min"] = [float(x) for x in arr.min(axis=0)]
            acc["max"] = [float(x) for x in arr.max(axis=0)]
        idx = len(doc["accessors"])
        doc["accessors"].append(acc)
        return idx

    pos_acc = add_accessor(pos.astype(np.float32), 5126, "VEC3", target=34962, with_minmax=True)
    nrm_acc = add_accessor(norm, 5126, "VEC3", target=34962)
    uv_acc = add_accessor(uv.astype(np.float32), 5126, "VEC2", target=34962)
    jnt_acc = add_accessor(joints.astype(np.uint16), 5123, "VEC4", target=34962)
    wgt_acc = add_accessor(weights.astype(np.float32), 5126, "VEC4", target=34962)
    idx_acc = add_accessor(faces.reshape(-1).astype(np.uint32), 5125, "SCALAR", target=34963)

    mat_idx = len(doc.setdefault("materials", []))
    mat_def: dict = {
        "name": f"wardrobe_{slot}_{piece_id}",
        "pbrMetallicRoughness": {"metallicFactor": metallic, "roughnessFactor": roughness},
        "doubleSided": True,
    }
    if img_info is not None:
        img_bytes, mime = img_info
        img_bv = append_bytes(img_bytes, target=None)
        img_idx = len(doc.setdefault("images", []))
        doc["images"].append({"bufferView": img_bv, "mimeType": mime})
        tex_idx = len(doc.setdefault("textures", []))
        tex_entry: dict = {"source": img_idx}
        if doc.get("samplers"):
            tex_entry["sampler"] = 0
        doc["textures"].append(tex_entry)
        mat_def["pbrMetallicRoughness"]["baseColorTexture"] = {"index": tex_idx}
    doc["materials"].append(mat_def)

    prim_entry: dict = {
        "attributes": {
            "POSITION": pos_acc,
            "NORMAL": nrm_acc,
            "TEXCOORD_0": uv_acc,
            "JOINTS_0": jnt_acc,
            "WEIGHTS_0": wgt_acc,
        },
        "indices": idx_acc,
        "material": mat_idx,
    }
    existing_targets = doc["meshes"][0]["primitives"][0].get("targets")
    if existing_targets:
        n_t = len(existing_targets)
        prim_targets = []
        for ti in range(n_t):
            d_arr = morph_deltas[ti] if (morph_deltas and ti < len(morph_deltas)) else np.zeros_like(pos, dtype=np.float32)
            t_acc = add_accessor(d_arr.astype(np.float32), 5126, "VEC3", target=34962, with_minmax=True)
            prim_targets.append({"POSITION": t_acc})
        prim_entry["targets"] = prim_targets

    doc["meshes"][0]["primitives"].append(prim_entry)
    return int(len(faces))


def _apply_hat_crown_tuck(
    pos: np.ndarray,
    head_j: np.ndarray,
    height_scale: float,
    tuck_start_y_m: float = 0.095,
    tuck_scale: float = 0.78,
) -> np.ndarray:
    """Softly compress hair vertices above the hatband radially inward & slightly downward
    so hair remains cleanly visible around ears, temples, and nape without poking through hat crowns."""
    out = pos.copy()
    y_start = float(head_j[1] + tuck_start_y_m * height_scale)
    band_h = max(1e-4, 0.048 * height_scale)
    s_clamp = max(0.55, min(0.98, float(tuck_scale)))
    t = np.clip((out[:, 1] - y_start) / band_h, 0.0, 1.0)
    w = t * t * (3.0 - 2.0 * t)
    s = 1.0 - (1.0 - s_clamp) * w
    out[:, 0] = head_j[0] + (out[:, 0] - head_j[0]) * s
    out[:, 2] = head_j[2] + (out[:, 2] - head_j[2]) * s
    dy = np.maximum(0.0, out[:, 1] - y_start) * (1.0 - s_clamp) * 0.45 * w
    out[:, 1] = out[:, 1] - dy
    return out


def attach_headgear(
    asset_dir: Path,
    wardrobe_dir: Path,
    in_glb: Path,
    out_glb: Path,
    helmet_id: str = "",
    hat_id: str = "",
    hair_id: str = "",
    beard_id: str = "",
    hair_color: str = "#ffffff",
    beard_color: str = "#ffffff",
    overlay_dirs: list[Path] | None = None,
) -> dict:
    if not helmet_id and not hat_id and not hair_id and not beard_id:
        raise ValueError("Provide at least one of --helmet, --hat, --hair, or --beard")

    wardrobe_dirs = [wardrobe_dir] + list(overlay_dirs or [])
    parts_doc = json.loads((asset_dir / "orbit" / "vdtm" / "parametric_parts.json").read_text(encoding="utf-8"))
    bone_names = list(parts_doc["bone_names"])
    head_bone_idx = bone_names.index("head") if "head" in bone_names else 0
    neck_bone_idx = bone_names.index("neck_01") if "neck_01" in bone_names else (bone_names.index("spine_03") if "spine_03" in bone_names else head_bone_idx)
    spine_bone_idx = bone_names.index("spine_03") if "spine_03" in bone_names else neck_bone_idx
    height_m = float(parts_doc.get("height_m", 1.70))
    height_scale = height_m / 1.68
    head_j = np.asarray(parts_doc["joints"].get("head", [0.0, height_m * 0.89, 0.0]), dtype=np.float32)

    doc, bin_raw = _read_glb(in_glb)
    buf = bytearray(bin_raw)
    attached: dict[str, dict] = {}
    anchors = _measure_face_anchors_glb(doc, bin_raw, parts_doc, head_j, height_scale)
    crown_y = float(anchors["crownY"])
    jaw_y = float(anchors["jawY"])
    head_h = float(anchors["headH"])
    skull_cx = float(anchors["skullCx"])
    skull_hx = float(anchors["skullHalfX"])
    skull_bz = float(anchors["skullBackZ"])
    skull_fz = float(anchors["skullFrontZ"])
    skull_hz = float(anchors["skullHalfZ"])
    skull_scale = float(anchors["skullScale"])
    skull_origin = np.asarray(anchors["skullOrigin"], dtype=np.float32)

    helmet_pos = None
    helmet_pack = None
    hat_pack = None
    hair_policy = "keep"
    tuck_start_y_m = 0.095
    tuck_scale = 0.78

    if helmet_id:
        meta, hm = load_piece(wardrobe_dirs, "helmet", helmet_id)
        fit = meta.get("fit", {})
        tmin = np.array([skull_cx - skull_hx * 1.25, jaw_y - 0.030 * head_h, skull_bz - 0.26 * skull_hz], np.float32)
        tmax = np.array([skull_cx + skull_hx * 1.25, crown_y - 0.015 * head_h, skull_fz + 0.14 * skull_hz], np.float32)
        helmet_pos = fit_to_target_bounds(hm["positions"], fit, tmin, tmax, skull_scale).astype(np.float32)
        h_faces = hm["indices"].reshape(-1, 3).astype(np.uint32)
        h_uv = hm["uvs"].astype(np.float32)
        n_v = len(helmet_pos)
        h_joints = np.zeros((n_v, 4), dtype=np.uint16)
        h_joints[:, 0] = head_bone_idx
        h_weights = np.zeros((n_v, 4), dtype=np.float32)
        h_weights[:, 0] = 1.0
        _, h_glb_path, _ = resolve_piece_paths(wardrobe_dirs, "helmet", helmet_id)
        h_doc, h_bin = _read_glb(h_glb_path)
        h_img = _extract_first_image(h_doc, h_bin)
        helmet_pack = (helmet_id, helmet_pos, h_faces, h_uv, h_joints, h_weights, h_img)
        pol = resolve_hair_policy("helmet", meta)
        if pol == "hide":
            hair_policy = "hide"
        elif pol == "tuck-crown" and hair_policy != "hide":
            hair_policy = "tuck-crown"
            tuck_start_y_m = float((meta.get("attach") or {}).get("tuckCrownYM", fit.get("tuckCrownYM", tuck_start_y_m)))
            tuck_scale = float((meta.get("attach") or {}).get("tuckCrownScale", fit.get("tuckCrownScale", tuck_scale)))

    if hat_id:
        hat_meta, hat_m = load_piece(wardrobe_dirs, "hat", hat_id)
        hat_fit = hat_meta.get("fit", {})
        hat_attach = hat_meta.get("attach") or {}
        bmin = np.asarray(hat_attach.get("boxMinM") or [-0.145, 0.075, -0.155], dtype=np.float32)
        bmax = np.asarray(hat_attach.get("boxMaxM") or [0.145, 0.245, 0.155], dtype=np.float32)
        tmin = skull_origin + bmin * skull_scale
        tmax = skull_origin + bmax * skull_scale
        hat_pos = fit_to_target_bounds(hat_m["positions"], hat_fit, tmin, tmax, skull_scale).astype(np.float32)
        hat_faces = hat_m["indices"].reshape(-1, 3).astype(np.uint32)
        hat_uv = hat_m["uvs"].astype(np.float32)
        n_v = len(hat_pos)
        hat_joints = np.zeros((n_v, 4), dtype=np.uint16)
        hat_joints[:, 0] = head_bone_idx
        hat_weights = np.zeros((n_v, 4), dtype=np.float32)
        hat_weights[:, 0] = 1.0
        _, hat_glb_path, _ = resolve_piece_paths(wardrobe_dirs, "hat", hat_id)
        hat_doc, hat_bin = _read_glb(hat_glb_path)
        hat_img = _extract_first_image(hat_doc, hat_bin)
        hat_pack = (hat_id, hat_pos, hat_faces, hat_uv, hat_joints, hat_weights, hat_img)
        pol = resolve_hair_policy("hat", hat_meta)
        if pol == "hide":
            hair_policy = "hide"
        elif pol == "tuck-crown" and hair_policy != "hide":
            hair_policy = "tuck-crown"
            tuck_start_y_m = float(hat_attach.get("tuckCrownYM", hat_fit.get("tuckCrownYM", tuck_start_y_m)))
            tuck_scale = float(hat_attach.get("tuckCrownScale", hat_fit.get("tuckCrownScale", tuck_scale)))

    if hair_id and hair_policy != "hide":
        wmeta, wm = load_piece(wardrobe_dirs, "hair", hair_id)
        wfit = wmeta.get("fit", {})
        wmin = np.array([skull_cx - skull_hx * 1.33, jaw_y - 0.145 * head_h, skull_bz - 0.36 * skull_hz], np.float32)
        wmax = np.array([skull_cx + skull_hx * 1.33, crown_y + 0.012 * head_h, skull_fz + 0.10 * skull_hz], np.float32)
        w_pos = fit_to_target_bounds(wm["positions"], wfit, wmin, wmax, skull_scale).astype(np.float32)
        w_faces = wm["indices"].reshape(-1, 3).astype(np.uint32)
        w_uv = wm["uvs"].astype(np.float32)

        if hair_policy == "tuck-crown":
            w_pos = _apply_hat_crown_tuck(w_pos, skull_origin, skull_scale, tuck_start_y_m, tuck_scale)
        elif helmet_pos is not None:
            hc = np.array([skull_cx, skull_origin[1] + 0.065 * skull_scale, skull_origin[2] - 0.005 * skull_scale], dtype=np.float32)
            h_y_min = float(helmet_pos[:, 1].min())
            tuck_start_y = h_y_min + 0.020 * skull_scale
            tuck_full_y = h_y_min + 0.065 * skull_scale
            t = np.clip((w_pos[:, 1] - tuck_start_y) / max(tuck_full_y - tuck_start_y, 1e-4), 0.0, 1.0)
            shrink = (1.0 - 0.18 * t)[:, None]
            w_pos = hc[None, :] + (w_pos - hc[None, :]) * shrink

        # Smooth height-blended skinning (head -> neck_01 -> spine_03) for chin/shoulder-length locks
        n_v = len(w_pos)
        w_joints = np.zeros((n_v, 4), dtype=np.uint16)
        w_weights = np.zeros((n_v, 4), dtype=np.float32)
        w_joints[:, 0] = head_bone_idx
        w_joints[:, 1] = neck_bone_idx
        w_joints[:, 2] = spine_bone_idx
        drop = np.clip((jaw_y + 0.015 * skull_scale - w_pos[:, 1]) / (0.14 * height_scale), 0.0, 1.0)
        torso_w = 0.55 * (drop * drop * (3.0 - 2.0 * drop))
        w_weights[:, 0] = 1.0 - torso_w
        w_weights[:, 1] = torso_w * 0.65
        w_weights[:, 2] = torso_w * 0.35

        _, w_glb_path, _ = resolve_piece_paths(wardrobe_dirs, "hair", hair_id)
        w_doc, w_bin = _read_glb(w_glb_path)
        w_img = _extract_first_image(w_doc, w_bin)
        if wfit.get("tintable", False) and hair_color and hair_color.lower() != "#ffffff":
            w_img = _tint_image_bytes(w_img, hair_color)
        w_tris = _append_head_attachment(
            doc, buf, "hair", hair_id, w_pos, w_faces, w_uv, w_joints, w_weights, w_img, metallic=0.0, roughness=0.72
        )
        attached["hair"] = {
            "id": hair_id,
            "tris": w_tris,
            "hairPolicy": hair_policy,
            "crownY": round(crown_y, 4),
            "headH": round(head_h, 4),
            "hairColor": hair_color if wfit.get("tintable", False) else None,
        }

    if hat_pack is not None:
        htid, ht_pos, ht_faces, ht_uv, ht_joints, ht_weights, ht_img = hat_pack
        ht_tris = _append_head_attachment(
            doc, buf, "hat", htid, ht_pos, ht_faces, ht_uv, ht_joints, ht_weights, ht_img, metallic=0.0, roughness=0.78
        )
        attached["hat"] = {"id": htid, "tris": ht_tris, "hairPolicy": hair_policy}

    if helmet_pack is not None:
        hid, h_pos, h_faces, h_uv, h_joints, h_weights, h_img = helmet_pack
        h_tris = _append_head_attachment(
            doc, buf, "helmet", hid, h_pos, h_faces, h_uv, h_joints, h_weights, h_img, metallic=0.45, roughness=0.55
        )
        attached["helmet"] = {"id": hid, "tris": h_tris, "hairPolicy": hair_policy}

    if beard_id:
        bmeta, bm = load_piece(wardrobe_dirs, "beard", beard_id)
        bfit = bmeta.get("fit", {})
        jaw_hw = anchors["jawHalfW"]
        bmin = np.array([
            -jaw_hw * 1.04,
            anchors["jawY"] - 0.028 * height_scale,
            head_j[2] - 0.008 * height_scale,
        ], dtype=np.float32)
        bmax = np.array([
            +jaw_hw * 1.04,
            anchors["eyeY"] - 0.018 * height_scale,
            anchors["mouthZ"] + 0.015 * height_scale,
        ], dtype=np.float32)
        b_pos = fit_to_target_bounds(bm["positions"], bfit, bmin, bmax, height_scale).astype(np.float32)
        b_faces = bm["indices"].reshape(-1, 3).astype(np.uint32)
        b_uv = bm["uvs"].astype(np.float32)
        n_v = len(b_pos)
        b_joints = np.zeros((n_v, 4), dtype=np.uint16)
        b_joints[:, 0] = head_bone_idx
        b_weights = np.zeros((n_v, 4), dtype=np.float32)
        b_weights[:, 0] = 1.0
        _, b_glb_path, _ = resolve_piece_paths(wardrobe_dirs, "beard", beard_id)
        b_doc, b_bin = _read_glb(b_glb_path)
        b_img = _extract_first_image(b_doc, b_bin)
        if bfit.get("tintable", False) and beard_color and beard_color.lower() != "#ffffff":
            b_img = _tint_image_bytes(b_img, beard_color)
        target_names = list(doc["meshes"][0].get("extras", {}).get("targetNames", []))
        b_deltas = _build_beard_morph_deltas(b_pos, anchors, target_names) if target_names else None
        b_tris = _append_head_attachment(
            doc, buf, "beard", beard_id, b_pos, b_faces, b_uv, b_joints, b_weights, b_img,
            metallic=0.0, roughness=0.76, morph_deltas=b_deltas,
        )
        attached["beard"] = {
            "id": beard_id,
            "tris": b_tris,
            "noseTipY": round(anchors["noseTipY"], 4),
            "mouthSlitY": round(anchors["mouthSlitY"], 4),
            "jawY": round(anchors["jawY"], 4),
            "beardColor": beard_color,
        }

    while len(buf) % 4:
        buf.append(0)
    doc["buffers"][0]["byteLength"] = len(buf)
    jbytes = json.dumps(doc, separators=(",", ":")).encode("utf-8")
    while len(jbytes) % 4:
        jbytes += b" "
    total = 12 + 8 + len(jbytes) + 8 + len(buf)
    out_glb.write_bytes(
        struct.pack("<4sII", b"glTF", 2, total)
        + struct.pack("<I4s", len(jbytes), b"JSON") + jbytes
        + struct.pack("<I4s", len(buf), b"BIN\x00") + bytes(buf)
    )
    return {
        "ok": True,
        "attached": attached,
        "helmet": helmet_id or None,
        "hat": hat_id or None,
        "hair": hair_id or None,
        "beard": beard_id or None,
        "hairPolicy": hair_policy,
        "outGlb": str(out_glb),
        "glbBytes": int(out_glb.stat().st_size),
    }


def main() -> None:
    p = argparse.ArgumentParser(description="Post-bake attach standalone textured wardrobe hair wigs, hats, beards, and/or helmets to textured.glb")
    p.add_argument("--asset-dir", required=True)
    p.add_argument("--helmet", default="")
    p.add_argument("--hat", default="")
    p.add_argument("--hair", default="")
    p.add_argument("--beard", default="")
    p.add_argument("--hair-color", default="#ffffff")
    p.add_argument("--beard-color", default="#ffffff")
    p.add_argument("--wardrobe-dir", default="packages/parahuman-data/wardrobe")
    p.add_argument("--overlay-dir", action="append", default=[])
    p.add_argument("--in-glb", default="")
    p.add_argument("--out-glb", default="")
    args = p.parse_args()
    asset_dir = Path(args.asset_dir).resolve()
    in_glb = Path(args.in_glb).resolve() if args.in_glb else (asset_dir / "orbit" / "vdtm" / "textured.glb")
    default_out = "textured_with_helmet.glb" if args.helmet else "textured.glb"
    out_glb = Path(args.out_glb).resolve() if args.out_glb else (asset_dir / "orbit" / "vdtm" / default_out)
    res = attach_headgear(
        asset_dir,
        Path(args.wardrobe_dir).resolve(),
        in_glb,
        out_glb,
        helmet_id=args.helmet,
        hat_id=args.hat,
        hair_id=args.hair,
        beard_id=args.beard,
        hair_color=args.hair_color,
        beard_color=args.beard_color,
        overlay_dirs=[Path(d).resolve() for d in args.overlay_dir if d.strip()],
    )
    print(json.dumps(res))


if __name__ == "__main__":
    main()
