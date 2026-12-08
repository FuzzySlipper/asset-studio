#!/usr/bin/env python3
"""Align a dense generator mesh (raw Meshy) to the scaffold's GLB bind frame by scaled ICP, decimate, write a plain GLB
(POSITION, NORMAL, indices) for base_mesh.py --source direct --dense (#11211 visual round, experiment).

    align_dense.py DENSE.glb SCAFFOLD.glb OUT.glb [--tris 120000]
"""
import argparse, json, os, sys
from pathlib import Path
import numpy as np, open3d as o3d
sys.path.insert(0, os.environ.get('SPLAT_SCAFFOLD_TOOLS', str(Path(__file__).resolve().parent.parent / 'scaffold')))
from core_extract import mesh_of, pack


def main():
    ap = argparse.ArgumentParser(); ap.add_argument('dense'); ap.add_argument('scaffold'); ap.add_argument('out')
    ap.add_argument('--tris', type=int, default=120000); a = ap.parse_args()
    DV, DF = mesh_of(a.dense); SV, SF = mesh_of(a.scaffold)
    s0 = (SV[:, 1].max() - SV[:, 1].min()) / (DV[:, 1].max() - DV[:, 1].min())
    T0 = np.eye(4); T0[:3, :3] *= s0
    T0[:3, 3] = SV.mean(0) - s0 * DV.mean(0)
    src = o3d.geometry.PointCloud(o3d.utility.Vector3dVector(DV[::7])); dst = o3d.geometry.PointCloud(o3d.utility.Vector3dVector(SV))
    T = T0
    for dist in (0.05, 0.02, 0.008):
        r = o3d.pipelines.registration.registration_icp(src, dst, dist, T,
            o3d.pipelines.registration.TransformationEstimationPointToPoint(with_scaling=True),
            o3d.pipelines.registration.ICPConvergenceCriteria(max_iteration=80))
        T = r.transformation; print(f'icp {dist}: fitness {r.fitness:.3f} rmse {1000 * r.inlier_rmse:.1f} mm')
    V = (np.c_[DV, np.ones(len(DV))] @ T.T)[:, :3]
    m = o3d.geometry.TriangleMesh(o3d.utility.Vector3dVector(V), o3d.utility.Vector3iVector(DF))
    m.merge_close_vertices(1e-6); m.remove_degenerate_triangles()
    m = m.simplify_quadric_decimation(target_number_of_triangles=a.tris); m.remove_unreferenced_vertices(); m.compute_vertex_normals()
    V = np.asarray(m.vertices).astype('<f4'); N = np.asarray(m.vertex_normals).astype('<f4'); F = np.asarray(m.triangles).astype('<u4')
    blob = bytearray(); views = []; accs = []
    for arr, ct, kind, tgt in ((V, 5126, 'VEC3', 34962), (N, 5126, 'VEC3', 34962), (F.ravel(), 5125, 'SCALAR', 34963)):
        raw = arr.tobytes(); views.append({'buffer': 0, 'byteOffset': len(blob), 'byteLength': len(raw), 'target': tgt}); blob.extend(raw)
        acc = {'bufferView': len(views) - 1, 'componentType': ct, 'count': len(arr), 'type': kind}
        if kind == 'VEC3' and len(accs) == 0: acc['min'] = V.min(0).tolist(); acc['max'] = V.max(0).tolist()
        accs.append(acc)
    doc = {'asset': {'version': '2.0', 'generator': 'splat-hybrid align_dense.py'}, 'scene': 0, 'scenes': [{'nodes': [0]}],
           'nodes': [{'mesh': 0}], 'meshes': [{'primitives': [{'attributes': {'POSITION': 0, 'NORMAL': 1}, 'indices': 2, 'mode': 4}]}],
           'buffers': [{'byteLength': len(blob)}], 'bufferViews': views, 'accessors': accs}
    pack(a.out, doc, blob); print(a.out, len(V), 'vertices', len(F), 'triangles')


if __name__ == '__main__':
    main()
