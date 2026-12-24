#!/usr/bin/env python3
"""Attach a hand-painted weapon GLB onto a Parahuman 125-bone `hand_r` (or `hand_l`)
socket inside a Selective Hybrid `_core.glb` using `studio motion grip` as the single
canonical solver (annotated weapon-rig + skinned-hand surface contact fit).

Workflow:
  1. Annotate the weapon once (`studio motion weapon-init <weapon.glb> --recipe <r> -o <meta.json>`).
  2. Call `attach_weapon(..., weapon_meta=<meta.json>, recipe=<r>)` OR pass a pre-solved
     `grip_json` from `studio motion grip --rig-glb <skinned_core.glb> --out-grip <grip.json>`.
  3. Fits & LBS-skins the character's 15 Parahuman finger bones onto their actual 5-finger
     painted hand mesh (`fit_and_skin_parahuman_fingers`), mounts the weapon rigidly at
     `grip.handLocal` (position, quaternion, scale), and applies `grip.fingerQuaternions`
     across the rest pose and every embedded animation clip.
"""
from __future__ import annotations

import argparse
import copy
import json
import shutil
import struct
import subprocess
import tempfile
from pathlib import Path
from typing import Optional, Tuple

import numpy as np


def _read_glb(path: Path) -> Tuple[dict, bytes]:
    raw = path.read_bytes()
    pos = 12
    jdata = None
    bdata = b""
    while pos < len(raw):
        clen, ctype = struct.unpack_from("<II", raw, pos)
        pos += 8
        chunk = raw[pos : pos + clen]
        pos += clen
        if ctype == 0x4E4F534A:
            jdata = json.loads(chunk.decode("utf-8"))
        elif ctype == 0x004E4942:
            bdata = chunk
    assert jdata is not None
    return jdata, bdata


def _read_acc(jdata: dict, bdata: bytes, idx: int) -> np.ndarray:
    acc = jdata["accessors"][idx]
    bv = jdata["bufferViews"][acc["bufferView"]]
    off = bv.get("byteOffset", 0) + acc.get("byteOffset", 0)
    dt = {5120: np.int8, 5121: np.uint8, 5122: np.int16, 5123: np.uint16, 5125: np.uint32, 5126: np.float32}[acc["componentType"]]
    nc = {"SCALAR": 1, "VEC2": 2, "VEC3": 3, "VEC4": 4, "MAT4": 16}[acc["type"]]
    arr = np.frombuffer(bdata, dtype=dt, count=acc["count"] * nc, offset=off).copy()
    return arr.reshape(-1, nc) if nc > 1 else arr


def _write_glb(path: Path, jdata: dict, bdata: bytes) -> None:
    jb = json.dumps(jdata, separators=(",", ":")).encode("utf-8")
    while len(jb) % 4:
        jb += b" "
    bb = bytearray(bdata)
    while len(bb) % 4:
        bb.append(0)
    total = 12 + 8 + len(jb) + 8 + len(bb)
    out = bytearray()
    out += struct.pack("<4sII", b"glTF", 2, total)
    out += struct.pack("<II", len(jb), 0x4E4F534A) + jb
    out += struct.pack("<II", len(bb), 0x004E4942) + bb
    path.write_bytes(bytes(out))


def _world_mats(jdata: dict):
    nodes = jdata["nodes"]
    parent = [-1] * len(nodes)
    for pi, nd in enumerate(nodes):
        for ch in nd.get("children", []):
            parent[ch] = pi

    def nloc(nd):
        if "matrix" in nd:
            return np.array(nd["matrix"], float).reshape(4, 4).T
        M = np.eye(4)
        s = nd.get("scale", [1, 1, 1])
        r = nd.get("rotation", [0, 0, 0, 1])
        t = nd.get("translation", [0, 0, 0])
        x, y, z, w = r
        R = np.array([
            [1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w)],
            [2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w)],
            [2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y)],
        ])
        M[:3, :3] = R * np.array(s)[None, :]
        M[:3, 3] = t
        return M

    W = [None] * len(nodes)

    def gw(i):
        if W[i] is None:
            W[i] = gw(parent[i]) @ nloc(nodes[i]) if parent[i] >= 0 else nloc(nodes[i])
        return W[i]

    for i in range(len(nodes)):
        gw(i)
    return W


def solve_grip_with_studio(
    body_core_glb: Path,
    weapon_glb: Path,
    *,
    weapon_rig: Path,
    recipe: str,
    hand: str = "R",
    weapon_scale: float = 1.0,
    out_grip: Path,
    out_weapon_rig: Optional[Path] = None,
    proof_png: Optional[Path] = None,
    extra_args: Optional[list[str]] = None,
) -> dict:
    """Invoke `studio motion grip --rig-glb` on a finger-skinned body GLB and return the solved grip dict."""
    cmd = [
        "studio",
        "motion",
        "grip",
        str(weapon_glb),
        "--recipe",
        recipe,
        "--hand",
        hand,
        "--weapon-rig",
        str(weapon_rig),
        "--rig-glb",
        str(body_core_glb),
        "--weapon-scale",
        str(weapon_scale),
        "--out-grip",
        str(out_grip),
        "--json",
    ]
    if out_weapon_rig is not None:
        cmd.extend(["--out-weapon-rig", str(out_weapon_rig)])
    if proof_png is not None:
        cmd.extend(["--proof", str(proof_png), "--weapon-gizmos"])
    if extra_args:
        cmd.extend(extra_args)

    proc = subprocess.run(cmd, capture_output=True, text=True)
    if proc.returncode != 0:
        raise RuntimeError(
            f"studio motion grip failed (rc={proc.returncode}):\n{proc.stderr[:1000]}\n{proc.stdout[:1000]}"
        )
    return json.loads(out_grip.read_text())


def attach_weapon(
    manifest_path: Path,
    weapon_glb: Path,
    out_dir: Path,
    stem: str,
    *,
    grip_json: Optional[Path] = None,
    weapon_rig: Optional[Path] = None,
    recipe: Optional[str] = None,
    hand: str = "R",
    weapon_scale: float = 1.0,
    proof_png: Optional[Path] = None,
    extra_grip_args: Optional[list[str]] = None,
    skin_fingers: bool = True,
    require_surface_fit: bool = True,
    display_name: str = "",
) -> Path:
    """Attach a weapon GLB to a Selective Hybrid bundle using `studio motion grip` socket +
    solved finger bone quaternions (the single canonical gripping route).
    """
    from .hybrid_post import fit_and_skin_parahuman_fingers

    manifest_path = Path(manifest_path)
    weapon_glb = Path(weapon_glb)
    out_dir = Path(out_dir)
    man = json.loads(manifest_path.read_text())
    src_dir = manifest_path.parent
    core_src = src_dir / man["core"]
    bb_src = src_dir / man["body"]
    atlas_src = src_dir / man["atlas"]

    out_dir.mkdir(parents=True, exist_ok=True)
    shutil.copy2(bb_src, out_dir / f"{stem}.bbbin")
    shutil.copy2(atlas_src, out_dir / f"{stem}_atlas.png")

    out_core = out_dir / f"{stem}_core.glb"
    if skin_fingers:
        sf_res = fit_and_skin_parahuman_fingers(core_src, out_core)
        print(f"fit_and_skin_parahuman_fingers -> { {k: v.get('skinned') for k, v in sf_res['hands'].items()} }")
    else:
        shutil.copy2(core_src, out_core)

    if grip_json is None:
        if weapon_rig is None or recipe is None:
            raise ValueError("attach_weapon requires either `grip_json` or (`weapon_rig` + `recipe`) for studio motion grip.")
        solved_grip_path = out_dir / f"{stem}.grip.json"
        solved_wrig_path = out_dir / f"{stem}.weapon-rig.json"
        grip_doc = solve_grip_with_studio(
            out_core,
            weapon_glb,
            weapon_rig=Path(weapon_rig),
            recipe=recipe,
            hand=hand,
            weapon_scale=weapon_scale,
            out_grip=solved_grip_path,
            out_weapon_rig=solved_wrig_path,
            proof_png=proof_png,
            extra_args=extra_grip_args,
        )
    else:
        grip_doc = json.loads(Path(grip_json).read_text())

    if "handLocal" not in grip_doc or "handBone" not in grip_doc:
        raise ValueError("grip_json is missing required `handLocal` / `handBone` fields from `studio motion grip`.")

    fit = grip_doc.get("fit") or {}
    if require_surface_fit and not fit.get("surfaceFit"):
        raise RuntimeError(f"studio motion grip did not achieve surfaceFit=true: {json.dumps(fit)}")
    if fit.get("warnings"):
        print(f"WARNING studio motion grip warnings: {fit['warnings']}")

    out_man = dict(man)
    out_man["name"] = display_name or f"{man.get('name', stem)} + {weapon_glb.stem}"
    out_man["body"] = f"{stem}.bbbin"
    out_man["atlas"] = f"{stem}_atlas.png"
    out_man["core"] = f"{stem}_core.glb"
    out_man_path = out_dir / f"{stem}.bbsplat.json"
    out_man_path.write_text(json.dumps(out_man, indent=2) + "\n")

    j, b = _read_glb(out_core)
    W = _world_mats(j)
    skin = j["skins"][0]
    jnames = [j["nodes"][ji].get("name", "") for ji in skin["joints"]]
    hand_bone = grip_doc["handBone"]
    hand_ji = jnames.index(hand_bone)
    hand_node_idx = skin["joints"][hand_ji]

    # Exact `studio motion grip` solved socket in hand-bone local space
    hl = grip_doc["handLocal"]
    qx, qy, qz, qw = [float(v) for v in hl["quaternion"]]
    R_loc = np.array([
        [1 - 2 * (qy * qy + qz * qz), 2 * (qx * qy - qz * qw), 2 * (qx * qz + qy * qw)],
        [2 * (qx * qy + qz * qw), 1 - 2 * (qx * qx + qz * qz), 2 * (qy * qz - qx * qw)],
        [2 * (qx * qz - qy * qw), 2 * (qy * qz + qx * qw), 1 - 2 * (qx * qx + qy * qy)],
    ], dtype=np.float64)
    t_loc = np.array([float(v) for v in hl["position"]], dtype=np.float64)
    s_wpn = float(hl.get("scale", 1.0))
    M_loc = np.eye(4, dtype=np.float64)
    M_loc[:3, :3] = R_loc
    M_loc[:3, 3] = t_loc
    M_wpn_world = W[hand_node_idx] @ M_loc
    R_wpn = M_wpn_world[:3, :3]
    grip_pos = M_wpn_world[:3, 3]

    wj, wb = _read_glb(weapon_glb)
    bb = bytearray(b)

    def pad4():
        while len(bb) % 4:
            bb.append(0)

    def append_bv(data: bytes, target=None) -> int:
        pad4()
        off = len(bb)
        bb.extend(data)
        idx = len(j["bufferViews"])
        bv = {"buffer": 0, "byteOffset": off, "byteLength": len(data)}
        if target is not None:
            bv["target"] = target
        j["bufferViews"].append(bv)
        return idx

    def append_acc(arr: np.ndarray, ctype: int, atype: str, target=None, minmax: bool = False) -> int:
        bvi = append_bv(np.ascontiguousarray(arr).tobytes(), target=target)
        ac = {"bufferView": bvi, "componentType": ctype, "count": int(arr.shape[0]), "type": atype}
        if minmax:
            ac["min"] = [float(arr.min())] if arr.ndim == 1 else [float(x) for x in arr.min(axis=0)]
            ac["max"] = [float(arr.max())] if arr.ndim == 1 else [float(x) for x in arr.max(axis=0)]
        idx = len(j["accessors"])
        j["accessors"].append(ac)
        return idx

    w_img_map = {}
    for ii, imd in enumerate(wj.get("images", [])):
        wbv = wj["bufferViews"][imd["bufferView"]]
        img_bytes = wb[wbv.get("byteOffset", 0) : wbv.get("byteOffset", 0) + wbv["byteLength"]]
        new_bvi = append_bv(img_bytes)
        new_ii = len(j["images"])
        j["images"].append({"bufferView": new_bvi, "mimeType": imd.get("mimeType", "image/png")})
        w_img_map[ii] = new_ii

    w_tex_map = {}
    for ti, td in enumerate(wj.get("textures", [])):
        new_ti = len(j["textures"])
        nt = dict(td)
        nt["source"] = w_img_map[td["source"]]
        if "sampler" in nt:
            nt["sampler"] = 0
        j["textures"].append(nt)
        w_tex_map[ti] = new_ti

    w_mat_map = {}
    for mi, md in enumerate(wj.get("materials", [])):
        new_mi = len(j["materials"])
        nm = copy.deepcopy(md)
        pmr = nm.setdefault("pbrMetallicRoughness", {})
        if "baseColorTexture" in pmr:
            pmr["baseColorTexture"]["index"] = w_tex_map[pmr["baseColorTexture"]["index"]]
        pmr.pop("metallicRoughnessTexture", None)
        pmr["metallicFactor"] = 0.0
        pmr["roughnessFactor"] = 0.85
        for extra_k in ("normalTexture", "occlusionTexture", "emissiveTexture"):
            if extra_k in nm and isinstance(nm[extra_k], dict) and "index" in nm[extra_k]:
                nm[extra_k]["index"] = w_tex_map[nm[extra_k]["index"]]
        j["materials"].append(nm)
        w_mat_map[mi] = new_mi

    # Honor weapon GLB node transforms (in case weapon meshes live under child nodes)
    w_worlds = _world_mats(wj) if wj.get("nodes") else []
    mesh_node_world = {}
    for wni, wnd in enumerate(wj.get("nodes", [])):
        if "mesh" in wnd:
            mesh_node_world.setdefault(wnd["mesh"], w_worlds[wni])

    for wmi, wm in enumerate(wj["meshes"]):
        M_wm = mesh_node_world.get(wmi, np.eye(4, dtype=np.float64))
        R_wm = M_wm[:3, :3]
        t_wm = M_wm[:3, 3]
        for wpr in wm["primitives"]:
            wv = _read_acc(wj, wb, wpr["attributes"]["POSITION"]).astype(np.float64)
            wv = wv @ R_wm.T + t_wm[None, :]
            wn = _read_acc(wj, wb, wpr["attributes"]["NORMAL"]).astype(np.float64)
            wn = wn @ R_wm.T
            wuv = _read_acc(wj, wb, wpr["attributes"]["TEXCOORD_0"]).astype(np.float32)
            wf = _read_acc(wj, wb, wpr["indices"]).astype(np.uint32).reshape(-1)

            wv_world = (wv * s_wpn) @ R_wpn.T + grip_pos[None, :]
            wn_world = wn @ R_wpn.T
            wn_world /= np.maximum(np.linalg.norm(wn_world, axis=1, keepdims=True), 1e-9)

            nv = len(wv_world)
            wjnt = np.zeros((nv, 4), dtype=np.uint16)
            wjnt[:, 0] = hand_ji
            wwgt = np.zeros((nv, 4), dtype=np.float32)
            wwgt[:, 0] = 1.0

            j["meshes"][0]["primitives"].append({
                "attributes": {
                    "POSITION": append_acc(wv_world.astype(np.float32), 5126, "VEC3", target=34962, minmax=True),
                    "NORMAL": append_acc(wn_world.astype(np.float32), 5126, "VEC3", target=34962),
                    "TEXCOORD_0": append_acc(wuv, 5126, "VEC2", target=34962),
                    "JOINTS_0": append_acc(wjnt, 5123, "VEC4", target=34962),
                    "WEIGHTS_0": append_acc(wwgt, 5126, "VEC4", target=34962),
                },
                "indices": append_acc(wf, 5125, "SCALAR", target=34963),
                "material": w_mat_map[wpr["material"]],
            })

    # Apply solved 15 finger bone local quaternions to rest pose AND every embedded animation clip!
    fquats = grip_doc.get("fingerQuaternions") or {}
    if fquats:
        node_by_name = {nd.get("name", ""): ni for ni, nd in enumerate(j.get("nodes", []))}
        applied = 0
        for bname, q in fquats.items():
            ni = node_by_name.get(bname)
            if ni is None:
                continue
            qn = np.asarray(q, dtype=np.float32)
            qn /= max(float(np.linalg.norm(qn)), 1e-8)
            j["nodes"][ni]["rotation"] = [float(x) for x in qn]
            applied += 1

        for anim in j.get("animations", []):
            t_max = 1.0
            if anim.get("samplers"):
                t_arr = _read_acc(j, bytes(bb), anim["samplers"][0]["input"])
                if len(t_arr) > 0:
                    t_max = max(float(t_arr[-1]), 0.033)
            in_acc = append_acc(np.array([0.0, t_max], dtype=np.float32), 5126, "SCALAR", minmax=True)
            grip_nis = {node_by_name[bn] for bn in fquats if bn in node_by_name}
            anim["channels"] = [
                ch for ch in anim.get("channels", [])
                if not (ch.get("target", {}).get("path") == "rotation" and ch.get("target", {}).get("node") in grip_nis)
            ]
            for bname, q in fquats.items():
                ni = node_by_name.get(bname)
                if ni is None:
                    continue
                qn = np.asarray(q, dtype=np.float32)
                qn /= max(float(np.linalg.norm(qn)), 1e-8)
                out_acc = append_acc(np.stack([qn, qn], axis=0), 5126, "VEC4")
                si = len(anim["samplers"])
                anim["samplers"].append({"input": in_acc, "interpolation": "LINEAR", "output": out_acc})
                anim["channels"].append({"sampler": si, "target": {"node": ni, "path": "rotation"}})
        # Relax any localized inter-finger webbing / knuckle-crease skin tears (> 2.2x stretch)
        # under the solved grip pose by blending ONLY the stretched edge endpoints' bone weights
        # with their welded 1-ring neighbors (zero impact on bone pose, weapon, or healthy fingers).
        prim0 = j["meshes"][0]["primitives"][0]
        if "JOINTS_0" in prim0["attributes"] and "WEIGHTS_0" in prim0["attributes"] and j.get("skins"):
            skin0 = j["skins"][0]
            jnames0 = [j["nodes"][ni].get("name", "") for ni in skin0["joints"]]
            sfx0 = "_r" if hand_bone.endswith("_r") else "_l"
            hand_jis0 = {jnames0.index(hand_bone)} if hand_bone in jnames0 else set()
            for fn0 in ("thumb", "index", "middle", "ring", "pinky"):
                for k0 in (1, 2, 3):
                    bn0 = f"{fn0}_0{k0}{sfx0}"
                    if bn0 in jnames0:
                        hand_jis0.add(jnames0.index(bn0))
            v0 = _read_acc(j, bytes(bb), prim0["attributes"]["POSITION"]).astype(np.float64)
            f0 = _read_acc(j, bytes(bb), prim0["indices"]).reshape(-1, 3).astype(np.int64)
            j0 = _read_acc(j, bytes(bb), prim0["attributes"]["JOINTS_0"]).copy()
            w0_raw = _read_acc(j, bytes(bb), prim0["attributes"]["WEIGHTS_0"]).copy()
            w0_u8 = w0_raw.dtype == np.uint8
            w0 = (w0_raw.astype(np.float64) / 255.0) if w0_u8 else w0_raw.astype(np.float64)
            ibms0 = _read_acc(j, bytes(bb), skin0["inverseBindMatrices"]).astype(np.float64).reshape(-1, 4, 4).transpose(0, 2, 1)
            W_grip = _world_mats(j)
            Ms0 = np.stack([W_grip[ni] @ ibms0[ji] for ji, ni in enumerate(skin0["joints"])], axis=0)

            h_mask = np.isin(j0[:, 0], list(hand_jis0))
            h_tris = f0[h_mask[f0].all(axis=1)]
            if len(h_tris) > 0:
                q0 = np.round(v0, 4)
                _, u0_idx, inv0 = np.unique(q0, axis=0, return_index=True, return_inverse=True)
                ht_w = inv0[h_tris]
                h_adj0: dict[int, set[int]] = {}
                for a0, b0, c0 in ht_w.tolist():
                    h_adj0.setdefault(a0, set()).update((b0, c0))
                    h_adj0.setdefault(b0, set()).update((a0, c0))
                    h_adj0.setdefault(c0, set()).update((a0, b0))
                w_to_orig: dict[int, list[int]] = {}
                for oi in np.unique(h_tris.reshape(-1)).tolist():
                    w_to_orig.setdefault(int(inv0[oi]), []).append(oi)
                ep0 = np.vstack([h_tris[:, [0, 1]], h_tris[:, [1, 2]], h_tris[:, [2, 0]]])
                bind_l0 = np.linalg.norm(v0[ep0[:, 0]] - v0[ep0[:, 1]], axis=1)
                valid0 = bind_l0 >= 0.0025
                ep0, bind_l0 = ep0[valid0], bind_l0[valid0]
                relaxed_total = 0
                for _it in range(48):
                    vp0 = np.zeros_like(v0)
                    for kk in range(4):
                        wkk = w0[:, kk : kk + 1]
                        if not np.any(wkk > 1e-6):
                            continue
                        Mkk = Ms0[j0[:, kk]]
                        vp0 += wkk * (np.einsum("nij,nj->ni", Mkk[:, :3, :3], v0) + Mkk[:, :3, 3])
                    posed_l0 = np.linalg.norm(vp0[ep0[:, 0]] - vp0[ep0[:, 1]], axis=1)
                    rat0 = posed_l0 / bind_l0
                    bad_e = np.where((rat0 > 2.2) & ((posed_l0 >= 0.018) | (rat0 > 3.1)))[0]
                    if len(bad_e) == 0:
                        break
                    bad_ws = set()
                    bad_pairs: dict[int, set[int]] = {}
                    for bi in bad_e.tolist():
                        wa, wb = int(inv0[ep0[bi, 0]]), int(inv0[ep0[bi, 1]])
                        bad_ws.add(wa)
                        bad_ws.add(wb)
                        bad_pairs.setdefault(wa, set()).add(wb)
                        bad_pairs.setdefault(wb, set()).add(wa)
                    # Include immediate 1-ring neighbors on later iterations so localized high-stretch
                    # bridges between touching fingertips converge smoothly across 2 rings.
                    if _it >= 8:
                        for wi_b in list(bad_ws):
                            bad_ws.update(h_adj0.get(wi_b, ()))
                    relaxed_total = max(relaxed_total, len(bad_ws))
                    updates = {}
                    for wi in bad_ws:
                        nbs = [nb for nb in h_adj0.get(wi, ()) if nb in w_to_orig]
                        if not nbs:
                            continue
                        acc_w: dict[int, float] = {}
                        oi_rep = w_to_orig[wi][0]
                        bp = [nb for nb in bad_pairs.get(wi, ()) if nb in w_to_orig]
                        if bp:
                            # Pull directly stretched endpoints strongly toward each other + neighbors
                            for ji_k, wv_k in zip(j0[oi_rep].tolist(), w0[oi_rep].tolist()):
                                if wv_k > 0:
                                    acc_w[ji_k] = acc_w.get(ji_k, 0.0) + 0.35 * wv_k
                            sh_bp = 0.45 / len(bp)
                            for nb in bp:
                                onb = w_to_orig[nb][0]
                                for ji_k, wv_k in zip(j0[onb].tolist(), w0[onb].tolist()):
                                    if wv_k > 0:
                                        acc_w[ji_k] = acc_w.get(ji_k, 0.0) + sh_bp * wv_k
                            sh = 0.20 / len(nbs)
                        else:
                            for ji_k, wv_k in zip(j0[oi_rep].tolist(), w0[oi_rep].tolist()):
                                if wv_k > 0:
                                    acc_w[ji_k] = acc_w.get(ji_k, 0.0) + 0.45 * wv_k
                            sh = 0.55 / len(nbs)
                        for nb in nbs:
                            onb = w_to_orig[nb][0]
                            for ji_k, wv_k in zip(j0[onb].tolist(), w0[onb].tolist()):
                                if wv_k > 0:
                                    acc_w[ji_k] = acc_w.get(ji_k, 0.0) + sh * wv_k
                        top4 = sorted(acc_w.items(), key=lambda kv: -kv[1])[:4]
                        while len(top4) < 4:
                            top4.append((0, 0.0))
                        tot4 = sum(w for _, w in top4) or 1.0
                        updates[wi] = ([ji for ji, _ in top4], [w / tot4 for _, w in top4])
                    for wi, (jn_u, wn_u) in updates.items():
                        for oi in w_to_orig[wi]:
                            j0[oi] = jn_u
                            w0[oi] = wn_u
                if relaxed_total > 0:
                    j_acc = j["accessors"][prim0["attributes"]["JOINTS_0"]]
                    j_bv = j["bufferViews"][j_acc["bufferView"]]
                    j_off = j_bv.get("byteOffset", 0) + j_acc.get("byteOffset", 0)
                    raw_j0 = np.ascontiguousarray(j0).tobytes()
                    bb[j_off : j_off + len(raw_j0)] = raw_j0
                    w_acc = j["accessors"][prim0["attributes"]["WEIGHTS_0"]]
                    w_bv = j["bufferViews"][w_acc["bufferView"]]
                    w_off = w_bv.get("byteOffset", 0) + w_acc.get("byteOffset", 0)
                    if w0_u8:
                        w_out = np.clip(np.round(w0 * 255.0), 0, 255).astype(np.uint8)
                        w_out[:, 0] = np.clip(w_out[:, 0].astype(np.int32) + (255 - w_out.sum(axis=1)), 0, 255).astype(np.uint8)
                    else:
                        w_out = w0.astype(np.float32)
                    raw_w0 = np.ascontiguousarray(w_out).tobytes()
                    bb[w_off : w_off + len(raw_w0)] = raw_w0
                    print(f"Relaxed {relaxed_total} stretched hand webbing vertices ({hand_bone})")

        print(
            f"Applied studio motion grip ({hand_bone}, scale={s_wpn}, score={fit.get('score')}, "
            f"surfaceFit={fit.get('surfaceFit')}) to {applied} finger bones across rest + {len(j.get('animations', []))} clips"
        )

    j["buffers"][0]["byteLength"] = len(bb)
    _write_glb(out_core, j, bytes(bb))
    print(f"ATTACH_WEAPON_OK {out_man_path} ({out_core.stat().st_size / 1e6:.2f} MB)")
    return out_man_path


def main() -> None:
    ap = argparse.ArgumentParser(description="Attach a weapon using `studio motion grip` socket + skinned fingers.")
    ap.add_argument("--manifest", type=Path, required=True)
    ap.add_argument("--weapon-glb", type=Path, required=True)
    ap.add_argument("--out-dir", type=Path, required=True)
    ap.add_argument("--stem", required=True)
    ap.add_argument("--grip-json", type=Path, default=None, help="Pre-solved `studio motion grip --out-grip` JSON")
    ap.add_argument("--weapon-rig", type=Path, default=None, help="Annotated `studio motion weapon-init` meta JSON")
    ap.add_argument("--recipe", default=None, help="Grip recipe when solving inline (dagger|sword|axe|staff)")
    ap.add_argument("--hand", default="R", help="Hand side R|L")
    ap.add_argument("--weapon-scale", type=float, default=1.0)
    ap.add_argument("--proof", type=Path, default=None)
    ap.add_argument("--no-skin-fingers", action="store_true")
    ap.add_argument("--allow-non-surface-fit", action="store_true")
    ap.add_argument("--display-name", default="")
    args = ap.parse_args()
    attach_weapon(
        args.manifest,
        args.weapon_glb,
        args.out_dir,
        args.stem,
        grip_json=args.grip_json,
        weapon_rig=args.weapon_rig,
        recipe=args.recipe,
        hand=args.hand,
        weapon_scale=args.weapon_scale,
        proof_png=args.proof,
        skin_fingers=not args.no_skin_fingers,
        require_surface_fit=not args.allow_non_surface_fit,
        display_name=args.display_name,
    )


if __name__ == "__main__":
    main()
