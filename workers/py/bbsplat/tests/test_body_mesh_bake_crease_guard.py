"""Unit tests for systemic inner-limb/crease occlusion guarding & geodesic defect repair."""
from __future__ import annotations

import numpy as np

from bbsplat_gsplat.body_mesh_bake import _geodesic_harmonic_fill
from bbsplat_gsplat.repair_defects import repair_body_albedo_from_tickets


def _make_grid_patch(x_offset: float, n: int = 8) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
    """Create a clean n x n planar mesh patch at x = x_offset, facing +X."""
    ys = np.linspace(0.0, 0.2, n, dtype=np.float32)
    zs = np.linspace(0.0, 0.2, n, dtype=np.float32)
    gy, gz = np.meshgrid(ys, zs, indexing="ij")
    V = np.stack([np.full_like(gy, x_offset), gy, gz], axis=-1).reshape(-1, 3)
    N = np.tile(np.array([[1.0, 0.0, 0.0]], dtype=np.float32), (len(V), 1))
    u = np.linspace(0.05, 0.45, n, dtype=np.float32)
    v = np.linspace(0.05, 0.95, n, dtype=np.float32)
    gu, gv = np.meshgrid(u, v, indexing="ij")
    UV = np.stack([gu, gv], axis=-1).reshape(-1, 2)
    tris = []
    for i in range(n - 1):
        for j in range(n - 1):
            a = i * n + j
            b = a + 1
            c = a + n
            d = c + 1
            tris.append([a, b, d])
            tris.append([a, d, c])
    return V, N, np.asarray(tris, dtype=np.int32), UV


def test_geodesic_fill_never_jumps_across_air_gap():
    """Two parallel sheets separated by a 1cm air gap (skin arm vs blue shirt):
    unseen center of the skin sheet must inherit warm skin from its own connected border,
    NEVER blue from the closer adjacent shirt across empty space!
    """
    V_arm, N_arm, F_arm, _ = _make_grid_patch(0.0, n=7)
    V_shirt, N_shirt, F_shirt, _ = _make_grid_patch(0.01, n=7)  # 1cm air gap!
    V = np.vstack([V_arm, V_shirt])
    N = np.vstack([N_arm, N_shirt])
    F = np.vstack([F_arm, F_shirt + len(V_arm)])

    skin = np.array([0.82, 0.58, 0.42], dtype=np.float64)
    blue = np.array([0.08, 0.28, 0.46], dtype=np.float64)

    anchor_rgb = np.zeros((len(V), 3), dtype=np.float64)
    anchor_w = np.zeros(len(V), dtype=np.float64)

    # Outer border of arm is seen skin; interior of arm is UNSEEN (anchor_w = 0)
    n = 7
    for i in range(n):
        for j in range(n):
            idx = i * n + j
            if i in (0, n - 1) or j in (0, n - 1):
                anchor_rgb[idx] = skin
                anchor_w[idx] = 1.0

    # Entire adjacent shirt sheet (only 1cm away!) is seen BLUE
    anchor_rgb[len(V_arm):] = blue
    anchor_w[len(V_arm):] = 1.0

    solved = _geodesic_harmonic_fill(V, N, F, anchor_rgb, anchor_w)
    # Center vertex of the arm must be pure skin, NOT blue!
    center_arm = 3 * n + 3
    err_skin = float(np.linalg.norm(solved[center_arm] - skin))
    err_blue = float(np.linalg.norm(solved[center_arm] - blue))
    assert err_skin < 0.02, f"expected pure skin fill, got {solved[center_arm]} (err={err_skin})"
    assert err_blue > 0.5, f"geodesic fill leaked blue across air gap: {solved[center_arm]}"


def test_repair_defects_heals_red_only_smear_without_touching_adjacent_surface():
    """Red-only color_smear ticket heals a blue smear on the skin sheet back to skin
    without pulling blue from an adjacent shirt sheet 1cm away."""
    V_arm, N_arm, F_arm, UV_arm = _make_grid_patch(0.0, n=7)
    V_shirt, N_shirt, F_shirt, UV_shirt = _make_grid_patch(0.01, n=7)
    UV_shirt = UV_shirt.copy()
    UV_shirt[:, 0] += 0.50  # Separate UV half

    V = np.vstack([V_arm, V_shirt])
    N = np.vstack([N_arm, N_shirt])
    F = np.vstack([F_arm, F_shirt + len(V_arm)])
    UV = np.vstack([UV_arm, UV_shirt])

    S = 128
    albedo = np.zeros((S, S, 3), dtype=np.uint8)
    albedo[:, : S // 2] = [215, 160, 120]  # warm skin on left UV half
    albedo[:, S // 2 :] = [20, 75, 125]    # blue shirt on right UV half
    # Paint a bright blue smear defect right in the middle of the skin patch!
    albedo[48:80, 22:44] = [20, 75, 125]

    center_tri = 3 * 6 * 2 + 6  # triangle near center of arm
    center_pos = V[F[center_tri]].mean(axis=0).tolist()
    tickets = [{
        "id": "df-test-1",
        "kind": "color_smear",
        "payload": {
            "anchors": [{
                "kind": "defect",
                "faceIndex": center_tri,
                "restWorld": center_pos,
                "normal": [1.0, 0.0, 0.0],
                "radius": 0.055,
            }],
        },
    }]

    repaired, rep = repair_body_albedo_from_tickets(V, N, F, UV, albedo, tickets)
    assert rep["repaired_texels"] > 50
    mid_rgb = repaired[64, 32].astype(float)
    # Center of smear should now be warm skin (R > 180, B < 145), no longer blue!
    assert mid_rgb[0] > 180 and mid_rgb[2] < 145, f"smear was not healed: {mid_rgb}"
    # Adjacent blue shirt half must remain untouched blue!
    shirt_rgb = repaired[64, 96].astype(float)
    assert shirt_rgb[2] > 100 and shirt_rgb[0] < 40, f"shirt was altered: {shirt_rgb}"


def test_repair_defects_handles_scaled_prefix_core_glb_and_seam_smoothing():
    """Handles seated_rig-style core_glb (scaled 1.9x + appended eyelid verts) and seam smoothing."""
    V, N, F, UV = _make_grid_patch(0.0, n=9)
    # Simulate seated_rig scaling body vertices by 1.9x and appending 4 extra eyelid vertices
    core_V = np.vstack([V * 1.9 + np.array([0.0, 0.5, 0.0]), np.zeros((4, 3), dtype=np.float32)])
    core_UV = np.vstack([UV, np.zeros((4, 2), dtype=np.float32)])
    core_F = np.vstack([F, np.array([[len(V), len(V) + 1, len(V) + 2]], dtype=np.int32)])

    S = 128
    albedo = np.full((S, S, 3), [180, 140, 110], dtype=np.uint8)
    # Create a harsh bright-to-dark step right across the center seam
    albedo[:, :32] = [220, 175, 140]
    albedo[:, 32:] = [140, 100, 75]
    orig_step = abs(float(albedo[64, 30, 0]) - float(albedo[64, 34, 0]))

    center_tri = 4 * 8 * 2 + 8
    center_pos = core_V[core_F[center_tri]].mean(axis=0).tolist()
    tickets = [{
        "id": "df-seam-1",
        "kind": "seam",
        "payload": {
            "anchors": [{
                "kind": "defect",
                "faceIndex": center_tri,
                "restWorld": center_pos,
                "normal": [1.0, 0.0, 0.0],
                "radius": 0.12,
            }],
        },
    }]

    repaired, rep = repair_body_albedo_from_tickets(
        V, N, F, UV, albedo, tickets,
        core_V=core_V, core_F=core_F, core_UV=core_UV,
    )
    assert rep["repaired_texels"] > 50
    assert rep["tickets"][0]["mode"] == "geodesic_smooth"
    new_step = abs(float(repaired[64, 30, 0]) - float(repaired[64, 34, 0]))
    assert new_step < orig_step * 0.75, f"expected seam step to soften ({orig_step} -> {new_step})"
