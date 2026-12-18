import sand3d as s3d

PART_META = {
    "id": "arm-lower-manipulator-l",
    "label": "Armored Forearm (L)",
    "domain": "robot",
    "families": ["biped-bot"],
    "slot": "arm_lower_l",
    "attachTo": "elbow_l",
    "mirrorable": True,
    "facets": 8,
    "damage": {
        "detachable": True,
        "roleTag": "weapon",
        "armorTier": "medium",
        "hpRatio": 0.14,
        "cascadeChildren": True,
        "debrisMode": "whole-subtree",
        "massKg": 4.8,
        "vfxTag": "sparks_medium",
        "sfxTag": "limb_shear_medium",
        "stumpCap": {
            "kind": "procedural",
            "style": "sheared-conduit-servo",
            "recessedDepthM": 0.014,
        },
    },
}


def BUILD():
    s3d.units("m")
    s3d.facets(8)

    core = s3d.cylinder("forearm_core", 0.058, 0.26)
    s3d.at(core, x=0.005, ry=90)
    tag_zone(core, "frameJoints")

    bracer = s3d.chamfer(s3d.box("forearm_bracer", 0.21, 0.10, 0.105), 0.014)
    s3d.at(bracer, x=0.135, z=-0.0525)
    tag_zone(bracer, "primaryArmor")

    guard = s3d.chamfer(s3d.box("forearm_guard", 0.16, 0.04, 0.115), 0.008)
    s3d.at(guard, x=0.145, y=-0.045, z=-0.0575)
    tag_zone(guard, "secondaryTrim")

    root = s3d.group("arm_lower_manipulator_l", core, bracer, guard)
    return {
        "root": root,
        "mount": s3d.Frame((0, 0, 0)),
        "sockets": {
            "wrist_l": {"frame": s3d.Frame((0.27, 0.0, 0.0)), "role": "structural", "jointStyle": "ball-gimbal", "jointRadiusM": 0.036},
        },
    }
