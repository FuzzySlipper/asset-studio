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
