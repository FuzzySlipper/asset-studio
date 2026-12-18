import sand3d as s3d

PART_META = {
    "id": "leg-upper-armored-l",
    "label": "Armored Thigh Assembly (L)",
    "domain": "robot",
    "families": ["biped-bot"],
    "slot": "leg_upper_l",
    "attachTo": "hip_l",
    "mirrorable": True,
    "facets": 8,
    "damage": {
        "detachable": True,
        "roleTag": "mobility",
        "armorTier": "heavy",
        "hpRatio": 0.18,
        "cascadeChildren": True,
        "debrisMode": "whole-subtree",
        "massKg": 9.5,
        "vfxTag": "sparks_medium",
        "sfxTag": "limb_shear_heavy",
        "stumpCap": {
            "kind": "procedural",
            "style": "sparking-hydraulic-port",
            "recessedDepthM": 0.018,
        },
    },
}


def BUILD():
    s3d.units("m")
    s3d.facets(8)

    # Extends downward along -Z in Blender (-Y in glTF)
    femur = s3d.cylinder("thigh_strut", 0.082, 0.43)
    s3d.at(femur, z=-0.435)
    tag_zone(femur, "frameJoints")

    plate = s3d.chamfer(s3d.box("thigh_armor", 0.145, 0.16, 0.34), 0.018)
    s3d.at(plate, z=-0.39)
    tag_zone(plate, "primaryArmor")

    knee_guard = s3d.chamfer(s3d.box("knee_bumper", 0.12, 0.06, 0.10), 0.01)
    s3d.at(knee_guard, y=-0.075, z=-0.43)
    tag_zone(knee_guard, "secondaryTrim")

    root = s3d.group("leg_upper_armored_l", femur, plate, knee_guard)
    return {
        "root": root,
        "mount": s3d.Frame((0, 0, 0)),
        "sockets": {
            "knee_l": {"frame": s3d.Frame((0.0, 0.0, -0.44)), "role": "structural", "jointStyle": "clevis-hinge", "jointRadiusM": 0.056},
        },
    }
