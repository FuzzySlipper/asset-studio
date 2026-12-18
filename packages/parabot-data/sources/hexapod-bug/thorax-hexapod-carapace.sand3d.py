import sand3d as s3d

PART_META = {
    "id": "thorax-hexapod-carapace",
    "label": "Hexapod Armored Thorax",
    "domain": "bug",
    "families": ["hexapod-bug"],
    "slot": "thorax",
    "attachTo": None,
    "facets": 10,
    "damage": {
        "detachable": False,
        "roleTag": "chassis",
        "armorTier": "heavy",
        "hpRatio": 0.42,
        "cascadeChildren": False,
        "debrisMode": "whole-subtree",
        "massKg": 26.0,
        "exposeWeakpoint": {
            "id": "core_thorax_sac",
            "protectedBySockets": ["carapace_dorsal"],
            "damageMultiplier": 2.4,
            "style": "biolum-sac",
            "localPosition": [0.0, 0.11, 0.0],
            "collider": {"shape": "sphere", "center": [0.0, 0.11, 0.0], "radius": 0.07},
            "vfxTag": "ichor_biolum_burst",
        },
    },
}


def BUILD():
    s3d.units("m")
    s3d.facets(10)

    # Ventral sternum hull (centered at z=0 in Blender -> y=0 in glTF; thorax bone at origin)
    sternum = s3d.chamfer(s3d.box("thorax_sternum", 0.28, 0.34, 0.11), 0.022)
    s3d.at(sternum, z=-0.06)
    tag_zone(sternum, "ventralPlates")

    # Dorsal chitin base shell
    dorsal = s3d.dome("thorax_shell", 0.30, 0.11)
    s3d.at(dorsal, z=0.02, scale=(0.95, 1.18, 1.0))
    tag_zone(dorsal, "dorsalChitin")

    # Recessed glowing bioluminescent sac underneath carapace_dorsal
    sac = s3d.dome("thorax_biolum_sac", 0.15, 0.065)
    s3d.at(sac, z=0.08, scale=(0.88, 1.25, 1.0))
    tag_zone(sac, "emissiveAccents")

    # Hip socket collars along the flanks
    collars = []
    for sx in (1.0, -1.0):
        for idx, yb in enumerate((-0.11, 0.0, 0.11)):
            c = s3d.cylinder(f"coxa_cup_{idx}_{'l' if sx > 0 else 'r'}", 0.068, 0.04)
            s3d.at(c, x=sx * 0.135, y=yb, z=-0.02, ry=sx * 90)
            tag_zone(c, "jointMembrane")
            collars.append(c)

    root = s3d.group("thorax_hexapod_carapace", sternum, dorsal, sac, *collars)
    # Remember Blender -> glTF: (x, y, z)_b -> (x, z, -y)_g (so Blender -Y = glTF +Z forward!)
    return {
        "root": root,
        "mount": s3d.Frame((0, 0, 0)),
        "sockets": {
            "neck": {"frame": s3d.Frame((0.0, -0.18, 0.01)), "role": "structural", "jointStyle": "socket-condyle", "jointRadiusM": 0.05},
            "thorax_back": {"frame": s3d.Frame((0.0, 0.17, 0.01)), "role": "structural", "jointStyle": "chitin-overlap-collar", "jointRadiusM": 0.065},
            "pedipalp_l": {"frame": s3d.Frame((0.10, -0.15, -0.02)), "role": "weapon", "jointStyle": "chitin-overlap-collar", "jointRadiusM": 0.036},
            "pedipalp_r": {"frame": s3d.Frame((-0.10, -0.15, -0.02)), "role": "weapon", "jointStyle": "chitin-overlap-collar", "jointRadiusM": 0.036},
            "leg_01_hip_l": {"frame": s3d.Frame((0.14, -0.11, -0.02)), "role": "structural", "jointStyle": "chitin-overlap-collar", "jointRadiusM": 0.042},
            "leg_01_hip_r": {"frame": s3d.Frame((-0.14, -0.11, -0.02)), "role": "structural", "jointStyle": "chitin-overlap-collar", "jointRadiusM": 0.042},
            "leg_02_hip_l": {"frame": s3d.Frame((0.15, 0.0, -0.02)), "role": "structural", "jointStyle": "chitin-overlap-collar", "jointRadiusM": 0.042},
            "leg_02_hip_r": {"frame": s3d.Frame((-0.15, 0.0, -0.02)), "role": "structural", "jointStyle": "chitin-overlap-collar", "jointRadiusM": 0.042},
            "leg_03_hip_l": {"frame": s3d.Frame((0.14, 0.11, -0.02)), "role": "structural", "jointStyle": "chitin-overlap-collar", "jointRadiusM": 0.042},
            "leg_03_hip_r": {"frame": s3d.Frame((-0.14, 0.11, -0.02)), "role": "structural", "jointStyle": "chitin-overlap-collar", "jointRadiusM": 0.042},
            "carapace_dorsal": {"frame": s3d.Frame((0.0, 0.0, 0.125)), "role": "armor"},
            "wing_mount_l": {"frame": s3d.Frame((0.08, 0.04, 0.10)), "role": "hardpoint", "jointStyle": "socket-condyle", "jointRadiusM": 0.03},
            "wing_mount_r": {"frame": s3d.Frame((-0.08, 0.04, 0.10)), "role": "hardpoint", "jointStyle": "socket-condyle", "jointRadiusM": 0.03},
        },
    }
