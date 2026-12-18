import sand3d as s3d

PART_META = {
    "id": "chassis-scout",
    "label": "Recon Scout Chassis",
    "domain": "robot",
    "families": ["biped-bot"],
    "slot": "chassis",
    "attachTo": "waist",
    "facets": 8,
    "owningBoneLocal": [0.0, 0.25, -0.01],
    "passThroughBones": {
        "mixamorig:Spine": [0.0, 0.06, 0.0],
        "mixamorig:Spine1": [0.0, 0.16, -0.005],
    },
    "damage": {
        "detachable": False,
        "roleTag": "chassis",
        "armorTier": "medium",
        "hpRatio": 0.4,
        "cascadeChildren": False,
        "debrisMode": "whole-subtree",
        "massKg": 30.0,
        "exposeWeakpoint": {
            "id": "core_chest",
            "protectedBySockets": ["armor_chest_front"],
            "damageMultiplier": 2.5,
            "style": "reactor-core",
            "localPosition": [0.0, 0.0, 0.115],
            "collider": {"shape": "sphere", "center": [0.0, 0.0, 0.115], "radius": 0.055},
            "vfxTag": "plasma_core_crit",
        },
    },
}


def BUILD():
    s3d.units("m")
    s3d.facets(8)

    spine_col = s3d.cylinder("scout_spine", 0.15, 0.17)
    tag_zone(spine_col, "frameJoints")

    prow = s3d.chamfer(s3d.box("scout_chest", 0.32, 0.21, 0.27), 0.028)
    s3d.at(prow, z=0.15)
    tag_zone(prow, "primaryArmor")

    fins = s3d.chamfer(s3d.box("scout_pack", 0.20, 0.09, 0.22), 0.015)
    s3d.at(fins, y=0.13, z=0.19)
    tag_zone(fins, "secondaryTrim")

    core_glow = s3d.cylinder("scout_core", 0.07, 0.02)
    s3d.at(core_glow, y=-0.098, z=0.25, rx=90)
    tag_zone(core_glow, "emissiveOptics")

    root = s3d.group("chassis_scout", spine_col, prow, fins, core_glow)
    return {
        "root": root,
        "mount": s3d.Frame((0, 0, 0)),
        "sockets": {
            "neck": {"frame": s3d.Frame((0.0, 0.01, 0.44)), "role": "structural", "jointStyle": "turret-ring", "jointRadiusM": 0.05},
            "shoulder_l": {"frame": s3d.Frame((0.18, 0.02, 0.34)), "role": "structural", "jointStyle": "ball-gimbal", "jointRadiusM": 0.05},
            "shoulder_r": {"frame": s3d.Frame((-0.18, 0.02, 0.34)), "role": "structural", "jointStyle": "ball-gimbal", "jointRadiusM": 0.05},
            "armor_chest_front": {"frame": s3d.Frame((0.0, -0.12, 0.25)), "role": "armor"},
            "armor_chest_back": {"frame": s3d.Frame((0.0, 0.175, 0.28)), "role": "armor"},
            "hardpoint_shoulder_l": {"frame": s3d.Frame((0.14, 0.02, 0.43)), "role": "hardpoint", "jointStyle": "turret-ring", "jointRadiusM": 0.036},
            "hardpoint_shoulder_r": {"frame": s3d.Frame((-0.14, 0.02, 0.43)), "role": "hardpoint", "jointStyle": "turret-ring", "jointRadiusM": 0.036},
        },
    }
