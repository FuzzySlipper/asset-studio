import sand3d as s3d

PART_META = {
    "id": "arm-upper-heavy-l",
    "label": "Heavy Upper Arm (L)",
    "domain": "robot",
    "families": ["biped-bot"],
    "slot": "arm_upper_l",
    "attachTo": "shoulder_l",
    "mirrorable": True,
    "facets": 8,
    "passThroughBones": {
        "mixamorig:LeftShoulder": [-0.09, 0.005, 0.015],
    },
    "damage": {
        "detachable": True,
        "roleTag": "weapon",
        "armorTier": "medium",
        "hpRatio": 0.16,
        "cascadeChildren": True,
        "debrisMode": "whole-subtree",
        "massKg": 6.0,
        "vfxTag": "sparks_medium",
        "sfxTag": "limb_shear_heavy",
        "stumpCap": {
            "kind": "procedural",
            "style": "sheared-conduit-servo",
            "recessedDepthM": 0.016,
        },
    },
}


def BUILD():
    s3d.units("m")
    s3d.facets(8)

    strut = s3d.cylinder("arm_strut", 0.068, 0.27)
    s3d.at(strut, x=0.005, ry=90)
    tag_zone(strut, "frameJoints")

    sleeve = s3d.chamfer(s3d.box("arm_casing", 0.20, 0.11, 0.115), 0.014)
    s3d.at(sleeve, x=0.14, z=-0.0575)
    tag_zone(sleeve, "primaryArmor")

    band = s3d.chamfer(s3d.box("arm_band", 0.06, 0.12, 0.122), 0.008)
    s3d.at(band, x=0.07, z=-0.061)
    tag_zone(band, "secondaryTrim")

    root = s3d.group("arm_upper_heavy_l", strut, sleeve, band)
    return {
        "root": root,
        "mount": s3d.Frame((0, 0, 0)),
        "sockets": {
            "elbow_l": {"frame": s3d.Frame((0.28, 0.0, 0.0)), "role": "structural", "jointStyle": "clevis-hinge", "jointRadiusM": 0.046},
            "pauldron_l": {"frame": s3d.Frame((0.05, 0.0, 0.065)), "role": "armor"},
        },
    }
