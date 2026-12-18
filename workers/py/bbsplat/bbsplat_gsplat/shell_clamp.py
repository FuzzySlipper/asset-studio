"""Core inner-exclusion SDF clamp + optional outer scaffold reach clamp.

Two roles:
1. CPU precomputation (`python -m bbsplat_gsplat.shell_clamp build ...`):
   Builds a compact signed-distance grid `core_sdf.npz` from either a pre-extracted
   inset core GLB (e.g. inset-core-whole.glb / ID-core.glb) or a watertight
   scaffold.glb eroded inward by `--erode` metres (default 0.024 m). Uses Open3D
   RaycastingScene when available (runs in `.runtime/tools/splat-mesh/bin/python`
   on den-agents so GPU training venvs never need open3d).
2. GPU runtime clamp (`ShellClamp`):
   Samples `core_sdf.npz` (and optional `bound_data.py` outer `shell.npz`) via
   `F.grid_sample` after each optimizer / MCMC step, keeping billboard centers
   (and optionally all 4 quad corners) strictly outside the inset core.
"""
from __future__ import annotations

import argparse
import json
import math
import struct
from pathlib import Path
from typing import Any, Dict, Optional, Tuple

import numpy as np

try:
    import torch
    import torch.nn as nn
    import torch.nn.functional as F
except ImportError:  # CPU-only Open3D SDF precomputation does not require PyTorch
    torch = None  # type: ignore[assignment]
    nn = None  # type: ignore[assignment]
    F = None  # type: ignore[assignment]


def read_glb_mesh(path: str | Path, primitive_filter: Optional[str] = None) -> Tuple[np.ndarray, np.ndarray]:
    """Zero-dependency GLB triangle mesh loader returning (verts [V,3], tris [F,3])."""
    raw = Path(path).read_bytes()
    json_len = struct.unpack_from("<I", raw, 12)[0]
    doc = json.loads(raw[20 : 20 + json_len])
    blob = raw[20 + json_len + 8 :]

    ct_map = {5120: np.int8, 5121: np.uint8, 5122: np.int16, 5123: np.uint16, 5125: np.uint32, 5126: np.float32}
    nc_map = {"SCALAR": 1, "VEC2": 2, "VEC3": 3, "VEC4": 4, "MAT4": 16}

    def read_acc(idx: int) -> np.ndarray:
        ac = doc["accessors"][idx]
        bv = doc["bufferViews"][ac["bufferView"]]
        n = nc_map[ac["type"]]
        dt = np.dtype(ct_map[ac["componentType"]])
        off = bv.get("byteOffset", 0) + ac.get("byteOffset", 0)
        stride = bv.get("byteStride") or n * dt.itemsize
        if stride == n * dt.itemsize:
            arr = np.frombuffer(blob, dt, ac["count"] * n, off).reshape(ac["count"], n)
        else:
            arr = np.stack([np.frombuffer(blob, dt, n, off + k * stride) for k in range(ac["count"])])
        if ac.get("normalized"):
            arr = arr.astype(np.float32) / np.iinfo(dt).max
        return arr

    verts_all = []
    tris_all = []
    v_offset = 0
    for mesh in doc.get("meshes", []):
        for prim in mesh.get("primitives", []):
            mode = prim.get("mode", 4)
            if mode != 4:  # TRIANGLES only
                continue
            if primitive_filter == "splatCore" and not prim.get("extras", {}).get("splatCore"):
                continue
            pos = read_acc(prim["attributes"]["POSITION"]).astype(np.float32)
            if "indices" in prim:
                tri = read_acc(prim["indices"]).astype(np.int32).reshape(-1, 3)
            else:
                tri = np.arange(len(pos), dtype=np.int32).reshape(-1, 3)
            verts_all.append(pos)
            tris_all.append(tri + v_offset)
            v_offset += len(pos)

    if not verts_all:
        raise ValueError(f"No triangle primitives found in {path} (filter={primitive_filter})")
    return np.concatenate(verts_all, axis=0), np.concatenate(tris_all, axis=0)


def build_core_sdf_npz(
    glb_path: str | Path,
    out_npz: str | Path,
    erode_m: float = 0.0,
    voxel_m: float = 0.005,
    margin_m: float = 0.12,
    transform_json: Optional[str | Path] = None,
    primitive_filter: Optional[str] = None,
) -> Dict[str, object]:
    """Compute signed distance grid [Z, Y, X] on CPU via Open3D and save to NPZ."""
    import open3d as o3d

    verts, tris = read_glb_mesh(glb_path, primitive_filter=primitive_filter)
    scale_factor = 1.0
    if transform_json is not None:
        tf = json.loads(Path(transform_json).read_text())
        s = float(tf["scale"])
        R = np.asarray(tf["rotation"], dtype=np.float64)
        t = np.asarray(tf["translation"], dtype=np.float64)
        verts = (s * verts.astype(np.float64) @ R.T + t).astype(np.float32)
        scale_factor = s

    voxel = float(voxel_m * scale_factor)
    margin = float(margin_m * scale_factor)
    erode = float(erode_m * scale_factor)

    lo = verts.min(axis=0) - margin
    hi = verts.max(axis=0) + margin
    dims_xyz = np.ceil((hi - lo) / voxel).astype(int) + 1  # [X, Y, Z]

    xs = lo[0] + np.arange(dims_xyz[0], dtype=np.float32) * voxel
    ys = lo[1] + np.arange(dims_xyz[1], dtype=np.float32) * voxel
    zs = lo[2] + np.arange(dims_xyz[2], dtype=np.float32) * voxel
    zz, yy, xx = np.meshgrid(zs, ys, xs, indexing="ij")  # [Z, Y, X]
    pts = np.stack([xx, yy, zz], axis=-1).reshape(-1, 3).astype(np.float32)

    scene = o3d.t.geometry.RaycastingScene()
    scene.add_triangles(
        o3d.core.Tensor(verts, dtype=o3d.core.Dtype.Float32),
        o3d.core.Tensor(tris.astype(np.uint32), dtype=o3d.core.Dtype.UInt32),
    )

    # Chunk queries to keep peak CPU RAM bounded
    sdf_flat = np.empty(len(pts), dtype=np.float32)
    chunk = 500_000
    for start in range(0, len(pts), chunk):
        end = min(start + chunk, len(pts))
        q = o3d.core.Tensor(pts[start:end], dtype=o3d.core.Dtype.Float32)
        sdf_flat[start:end] = scene.compute_signed_distance(q).numpy()

    # Positive outside core, negative inside core.
    # If input is outer scaffold.glb eroded inward by `erode`, core surface is sdf_scaffold == -erode,
    # so sdf_core = sdf_scaffold + erode.
    sdf = (sdf_flat + erode).reshape(dims_xyz[2], dims_xyz[1], dims_xyz[0]).astype(np.float32)

    out_path = Path(out_npz)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    np.savez_compressed(
        out_path,
        sdf=sdf.astype(np.float16),
        origin=lo.astype(np.float32),
        voxel=np.float32(voxel),
        erode_m=np.float32(erode_m),
        scale_factor=np.float32(scale_factor),
    )
    info = {
        "out": str(out_path),
        "source_glb": str(glb_path),
        "verts": int(len(verts)),
        "tris": int(len(tris)),
        "grid_zyx": [int(x) for x in sdf.shape],
        "voxel": round(voxel, 5),
        "erode_m": erode_m,
        "sdf_min": round(float(sdf.min()), 4),
        "sdf_max": round(float(sdf.max()), 4),
    }
    return info


def _quat_to_rotmat(quats: Any) -> Any:
    """(w, x, y, z) normalized quaternion -> [N, 3, 3] rotation matrix matching gsplat."""
    q = F.normalize(quats, dim=-1)
    w, x, y, z = q[:, 0], q[:, 1], q[:, 2], q[:, 3]
    r00 = 1.0 - 2.0 * (y * y + z * z)
    r10 = 2.0 * (x * y + w * z)
    r20 = 2.0 * (x * z - w * y)
    r01 = 2.0 * (x * y - w * z)
    r11 = 1.0 - 2.0 * (x * x + z * z)
    r21 = 2.0 * (y * z + w * x)
    r02 = 2.0 * (x * z + w * y)
    r12 = 2.0 * (y * z - w * x)
    r22 = 1.0 - 2.0 * (x * x + y * y)
    col0 = torch.stack([r00, r10, r20], dim=-1)
    col1 = torch.stack([r01, r11, r21], dim=-1)
    col2 = torch.stack([r02, r12, r22], dim=-1)
    return torch.stack([col0, col1, col2], dim=-1)


class _VoxelField:
    def __init__(self, field_zyx: np.ndarray, origin: np.ndarray, voxel: float, device: Any) -> None:
        dist = torch.from_numpy(field_zyx.astype(np.float32)).to(device)
        gz, gy, gx = torch.gradient(dist, spacing=float(voxel))
        grad = F.normalize(torch.stack([gx, gy, gz], dim=0), dim=0, eps=1e-6)
        self.vol = torch.cat([dist.unsqueeze(0), grad], dim=0).unsqueeze(0).contiguous()  # [1, 4, Z, Y, X]
        self.origin = torch.from_numpy(origin.astype(np.float32)).to(device)
        self.voxel = float(voxel)
        self.dims_xyz = torch.tensor(dist.shape[::-1], dtype=torch.float32, device=device)

    def query(self, pts: Any) -> Tuple[Any, Any]:
        with torch.no_grad():
            g = ((pts - self.origin) / self.voxel / (self.dims_xyz - 1.0) * 2.0 - 1.0).clamp(-1.0, 1.0)
            v = F.grid_sample(
                self.vol,
                g.view(1, 1, 1, -1, 3),
                mode="bilinear",
                padding_mode="border",
                align_corners=True,
            )[0, :, 0, 0]  # [4, M]
            return v[0], v[1:].T


class ShellClamp:
    """Enforces inner inset-core exclusion, optional 4-corner check, max scale, and optional outer scaffold reach."""

    def __init__(
        self,
        core_sdf_npz: Optional[str | Path] = None,
        core_margin: float = 0.004,
        clamp_corners: bool = False,
        corner_margin: float = 0.001,
        max_scale: Optional[float] = None,
        outer_shell_npz: Optional[str | Path] = None,
        outer_reach: float = 0.025,
        device: Any = "cuda",
    ) -> None:
        if torch is None:
            raise RuntimeError("ShellClamp requires PyTorch")
        dev = torch.device(device)
        self.core_margin = float(core_margin)
        self.clamp_corners = bool(clamp_corners)
        self.corner_margin = float(corner_margin)
        self.max_scale = float(max_scale) if max_scale is not None and max_scale > 0 else None
        self.outer_reach = float(outer_reach)

        self.core_field: Optional[_VoxelField] = None
        if core_sdf_npz is not None:
            z = np.load(core_sdf_npz)
            self.core_field = _VoxelField(z["sdf"], z["origin"], float(z["voxel"]), dev)

        self.outer_field: Optional[_VoxelField] = None
        if outer_shell_npz is not None:
            z = np.load(outer_shell_npz)
            self.outer_field = _VoxelField(z["dist"], z["origin"], float(z["voxel"]), dev)

    def apply_(self, params: Any, passes: int = 1) -> None:
        with torch.no_grad():
            if self.max_scale is not None:
                max_log = math.log(self.max_scale)
                params["scales"].data[:, :2].clamp_(max=max_log)

            for _ in range(passes):
                if self.core_field is not None:
                    d, g = self.core_field.query(params["means"].data)
                    push = (self.core_margin - d).clamp(min=0.0)
                    if (push > 0).any():
                        params["means"].data.add_(g * push[:, None])

                    if self.clamp_corners:
                        R = _quat_to_rotmat(params["quats"].data)
                        sc = torch.exp(params["scales"].data[:, :2].clamp(min=-12.0, max=2.0))
                        tu = R[:, :, 0] * sc[:, 0:1]
                        tv = R[:, :, 1] * sc[:, 1:2]
                        c = params["means"].data
                        corners = torch.stack(
                            [c + tu + tv, c + tu - tv, c - tu + tv, c - tu - tv], dim=1
                        )  # [N, 4, 3]
                        dc, gc = self.core_field.query(corners.reshape(-1, 3))
                        dc = dc.view(-1, 4)
                        gc = gc.view(-1, 4, 3)
                        min_d, worst_idx = dc.min(dim=1)
                        pen = (self.corner_margin - min_d).clamp(min=0.0, max=0.04)
                        if (pen > 0).any():
                            g_worst = gc.gather(1, worst_idx[:, None, None].expand(-1, 1, 3)).squeeze(1)
                            params["means"].data.add_(g_worst * pen[:, None])

                if self.outer_field is not None:
                    d_out, g_out = self.outer_field.query(params["means"].data)
                    pull = (d_out - self.outer_reach).clamp(min=0.0)
                    if (pull > 0).any():
                        params["means"].data.sub_(g_out * pull[:, None])

    def stats(self, params: Any) -> Dict[str, object]:
        out: Dict[str, object] = {}
        with torch.no_grad():
            if self.core_field is not None:
                d, _ = self.core_field.query(params["means"].data)
                out["core_center_sdf_mm"] = {
                    "min": round(float(d.min()) * 1000.0, 2),
                    "p05": round(float(d.quantile(0.05)) * 1000.0, 2),
                    "median": round(float(d.median()) * 1000.0, 2),
                    "below_0": int((d < 0.0).sum()),
                    "below_margin": int((d < self.core_margin - 1e-4).sum()),
                }
                R = _quat_to_rotmat(params["quats"].data)
                sc = torch.exp(params["scales"].data[:, :2].clamp(min=-12.0, max=2.0))
                tu = R[:, :, 0] * sc[:, 0:1]
                tv = R[:, :, 1] * sc[:, 1:2]
                c = params["means"].data
                corners = torch.stack([c + tu + tv, c + tu - tv, c - tu + tv, c - tu - tv], dim=1)
                dc, _ = self.core_field.query(corners.reshape(-1, 3))
                dc_min = dc.view(-1, 4).min(dim=1).values
                out["core_corner_min_sdf_mm"] = {
                    "min": round(float(dc_min.min()) * 1000.0, 2),
                    "p05": round(float(dc_min.quantile(0.05)) * 1000.0, 2),
                    "below_0": int((dc_min < 0.0).sum()),
                }
            if self.outer_field is not None:
                d_out, _ = self.outer_field.query(params["means"].data)
                out["outer_shell_dist"] = {
                    "reach": self.outer_reach,
                    "median": round(float(d_out.median()), 5),
                    "p99": round(float(d_out.quantile(0.99)), 5),
                    "max": round(float(d_out.max()), 5),
                }
        return out


def main() -> None:
    ap = argparse.ArgumentParser(description="Build core_sdf.npz from a core GLB or eroded scaffold GLB.")
    sub = ap.add_subparsers(dest="cmd", required=True)
    b = sub.add_parser("build", help="Precompute core signed-distance voxel grid on CPU (Open3D).")
    b.add_argument("glb", type=Path, help="Inset core GLB (erode=0) or scaffold GLB (erode=0.024)")
    b.add_argument("out", type=Path, help="Output core_sdf.npz path")
    b.add_argument("--erode", type=float, default=0.0, help="Inward erosion in metres (0 for inset-core GLB, 0.024 for scaffold.glb)")
    b.add_argument("--voxel", type=float, default=0.005, help="Voxel size in metres (default 5 mm)")
    b.add_argument("--margin", type=float, default=0.12, help="Grid padding around mesh in metres")
    b.add_argument("--transform", type=Path, default=None, help="Optional scaffold transform.json (to build grid in bake units)")
    b.add_argument("--splat-core-only", action="store_true", help="Only load primitives tagged extras.splatCore=true")
    args = ap.parse_args()

    if args.cmd == "build":
        info = build_core_sdf_npz(
            args.glb,
            args.out,
            erode_m=args.erode,
            voxel_m=args.voxel,
            margin_m=args.margin,
            transform_json=args.transform,
            primitive_filter="splatCore" if args.splat_core_only else None,
        )
        print(json.dumps(info, indent=2))


if __name__ == "__main__":
    main()
