"""Stateless cotangent-Laplacian harmonic skinning kernel (scipy.sparse).

Reads a triangulated mesh (JSON `{vertices: [[x,y,z]...], faces: [[a,b,c]...]}` or GLB)
and skeleton bone segments (`bones: [{name, parent, head:[x,y,z], tail:[x,y,z]}]`),
solves harmonic bone-heat weights via sparse linear system `(L + alpha*I) W = alpha*W0`,
and writes top-4 normalized bone indices & weights to `rig_weights.npz` + `rig.json`.
"""
from __future__ import annotations

import argparse
import json
import struct
from pathlib import Path
from typing import Any

import numpy as np
from scipy import sparse
from scipy.sparse.linalg import spsolve


def load_glb_mesh(path: Path) -> tuple[np.ndarray, np.ndarray]:
    """Minimal zero-dependency GLB triangle mesh loader (first primitive POSITION + indices)."""
    raw = path.read_bytes()
    if len(raw) < 20 or raw[:4] != b"glTF":
        raise ValueError(f"Not a valid GLB file: {path}")
    json_len = struct.unpack_from("<I", raw, 12)[0]
    doc = json.loads(raw[20 : 20 + json_len].decode("utf-8"))
    bin_off = 20 + json_len
    bin_chunk = b""
    if bin_off + 8 <= len(raw):
        bin_len = struct.unpack_from("<I", raw, bin_off)[0]
        bin_chunk = raw[bin_off + 8 : bin_off + 8 + bin_len]

    def read_accessor(idx: int) -> np.ndarray:
        acc = doc["accessors"][idx]
        bv = doc["bufferViews"][acc["bufferView"]]
        offset = bv.get("byteOffset", 0) + acc.get("byteOffset", 0)
        count = acc["count"]
        comp_map = {5120: np.int8, 5121: np.uint8, 5122: np.int16, 5123: np.uint16, 5125: np.uint32, 5126: np.float32}
        type_dims = {"SCALAR": 1, "VEC2": 2, "VEC3": 3, "VEC4": 4}
        dt = np.dtype(comp_map[acc["componentType"]])
        dims = type_dims[acc["type"]]
        arr = np.frombuffer(bin_chunk, dtype=dt, count=count * dims, offset=offset)
        return arr.reshape((count, dims)) if dims > 1 else arr

    prim = doc["meshes"][0]["primitives"][0]
    verts = read_accessor(prim["attributes"]["POSITION"]).astype(np.float64)
    if "indices" in prim:
        faces = read_accessor(prim["indices"]).astype(np.int32).reshape(-1, 3)
    else:
        faces = np.arange(len(verts), dtype=np.int32).reshape(-1, 3)
    return verts, faces


def build_cotangent_laplacian(verts: np.ndarray, faces: np.ndarray) -> sparse.csc_matrix:
    """Assemble symmetric graph/cotangent Laplacian matrix on mesh vertices."""
    n = len(verts)
    i0, i1, i2 = faces[:, 0], faces[:, 1], faces[:, 2]
    v0, v1, v2 = verts[i0], verts[i1], verts[i2]

    def cot_angle(a: np.ndarray, b: np.ndarray) -> np.ndarray:
        dot = np.sum(a * b, axis=1)
        cross = np.linalg.norm(np.cross(a, b), axis=1)
        return np.clip(dot / np.maximum(cross, 1e-8), 0.0, 1e4)

    c0 = 0.5 * cot_angle(v1 - v0, v2 - v0)
    c1 = 0.5 * cot_angle(v2 - v1, v0 - v1)
    c2 = 0.5 * cot_angle(v0 - v2, v1 - v2)

    rows = np.concatenate([i1, i2, i2, i0, i0, i1])
    cols = np.concatenate([i2, i1, i0, i2, i1, i0])
    vals = np.concatenate([c0, c0, c1, c1, c2, c2])
    adj = sparse.coo_matrix((vals, (rows, cols)), shape=(n, n)).tocsc()
    deg = np.asarray(adj.sum(axis=1)).ravel()
    return sparse.diags(deg, format="csc") - adj


def point_to_segment_dist2(pts: np.ndarray, a: np.ndarray, b: np.ndarray) -> np.ndarray:
    ab = b - a
    ab_len2 = float(np.dot(ab, ab))
    if ab_len2 < 1e-10:
        diff = pts - a[None, :]
        return np.sum(diff * diff, axis=1)
    t = np.clip(np.sum((pts - a[None, :]) * ab[None, :], axis=1) / ab_len2, 0.0, 1.0)
    proj = a[None, :] + t[:, None] * ab[None, :]
    diff = pts - proj
    return np.sum(diff * diff, axis=1)


def solve_harmonic_weights(
    verts: np.ndarray,
    faces: np.ndarray,
    bones: list[dict[str, Any]],
    alpha: float = 2.0,
) -> tuple[np.ndarray, np.ndarray]:
    """Compute smooth top-4 skinning bone indices and weights via sparse Laplacian diffusion."""
    n = len(verts)
    b_count = len(bones)
    dists2 = np.zeros((n, b_count), dtype=np.float64)
    for bi, bone in enumerate(bones):
        a = np.asarray(bone["head"], dtype=np.float64)
        b = np.asarray(bone["tail"], dtype=np.float64)
        dists2[:, bi] = point_to_segment_dist2(verts, a, b)

    nearest = np.argmin(dists2, axis=1)
    w0 = np.zeros((n, b_count), dtype=np.float64)
    w0[np.arange(n), nearest] = 1.0

    lap = build_cotangent_laplacian(verts, faces)
    diag_conf = alpha / np.maximum(np.min(dists2, axis=1) + 1e-4, 1e-4)
    sys_mat = lap + sparse.diags(diag_conf, format="csc")

    weights = np.zeros((n, b_count), dtype=np.float64)
    for bi in range(b_count):
        rhs = diag_conf * w0[:, bi]
        weights[:, bi] = np.clip(spsolve(sys_mat, rhs), 0.0, 1.0)

    top_k = min(4, b_count)
    idx_sorted = np.argsort(-weights, axis=1)[:, :top_k]
    w_top = np.take_along_axis(weights, idx_sorted, axis=1)
    row_sums = np.maximum(w_top.sum(axis=1, keepdims=True), 1e-8)
    w_top = (w_top / row_sums).astype(np.float32)

    out_idx = np.zeros((n, 4), dtype=np.uint16)
    out_w = np.zeros((n, 4), dtype=np.float32)
    out_idx[:, :top_k] = idx_sorted.astype(np.uint16)
    out_w[:, :top_k] = w_top
    return out_idx, out_w


def main() -> None:
    p = argparse.ArgumentParser(description="Stateless scipy Laplacian skinning weight solver")
    p.add_argument("--mesh", help="Input mesh (.glb or .json)")
    p.add_argument("--skeleton", help="Skeleton JSON with {bones: [{name, parent, head, tail}]}")
    p.add_argument("--asset-dir", help="Asset directory (auto-locates orbit/vdtm/proxy.glb & skeleton.json)")
    p.add_argument("--out-npz", help="Output rig_weights.npz path")
    p.add_argument("--out-json", help="Output rig.json summary path")
    p.add_argument("--alpha", type=float, default=2.0)
    args = p.parse_args()

    asset_dir = Path(args.asset_dir) if args.asset_dir else Path(".")
    mesh_path = Path(args.mesh) if args.mesh else asset_dir / "orbit" / "vdtm" / "proxy.glb"
    skel_path = Path(args.skeleton) if args.skeleton else asset_dir / "orbit" / "vdtm" / "skeleton.json"
    out_npz = Path(args.out_npz) if args.out_npz else asset_dir / "orbit" / "vdtm" / "rig_weights.npz"
    out_json = Path(args.out_json) if args.out_json else asset_dir / "orbit" / "vdtm" / "rig.json"

    if mesh_path.suffix.lower() == ".glb":
        verts, faces = load_glb_mesh(mesh_path)
    else:
        doc = json.loads(mesh_path.read_text(encoding="utf-8"))
        verts = np.asarray(doc["vertices"], dtype=np.float64)
        faces = np.asarray(doc["faces"], dtype=np.int32)

    skel = json.loads(skel_path.read_text(encoding="utf-8"))
    bones = skel["bones"]
    bone_idx, bone_w = solve_harmonic_weights(verts, faces, bones, alpha=args.alpha)

    out_npz.parent.mkdir(parents=True, exist_ok=True)
    np.savez_compressed(out_npz, bone_indices=bone_idx, bone_weights=bone_w)
    summary = {
        "schema": "asset-studio/rig/1",
        "vertex_count": int(len(verts)),
        "triangle_count": int(len(faces)),
        "bone_count": len(bones),
        "bone_names": [b["name"] for b in bones],
        "weights_file": out_npz.name,
    }
    out_json.write_text(json.dumps(summary, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(summary))


if __name__ == "__main__":
    main()
