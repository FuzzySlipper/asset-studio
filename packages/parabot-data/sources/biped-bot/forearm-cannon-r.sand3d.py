import sand3d as s3d

PART_META = {
    "id": "forearm-cannon-r",
    "label": "Heavy Plasma Forearm Cannon (R)",
    "domain": "robot",
    "families": ["biped-bot"],
    "slot": "arm_lower_r",
    "attachTo": "elbow_r",
    "mirrorable": False,
    "facets": 10,
    "damage": {
        "detachable": True,
        "roleTag": "weapon",
        "armorTier": "medium",
        "hpRatio": 0.16,
        "cascadeChildren": True,
        "debrisMode": "whole-subtree",
        "massKg": 7.4,
        "vfxTag": "sparks_medium",
        "sfxTag": "metal_snap_heavy",
        "stumpCap": {
            "kind": "procedural",
            "style": "sparking-hydraulic-port",
            "recessedDepthM": 0.016,
        },
    },
}


def BUILD():
    s3d.units("m")
    s3d.facets(10)

    # Extends along -X (right arm in Mixamo T-pose)
    yoke = s3d.cylinder("cannon_yoke", 0.072, 0.12)
    s3d.at(yoke, x=0.0, ry=-90)
    tag_zone(yoke, "frameJoints")

    shroud = s3d.chamfer(s3d.box("cannon_shroud", 0.25, 0.125, 0.13), 0.015)
    s3d.at(shroud, x=-0.16, z=-0.065)
    tag_zone(shroud, "primaryArmor")

    barrel = s3d.cylinder("cannon_barrel", 0.064, 0.15)
    s3d.at(barrel, x=-0.20, ry=-90)
    tag_zone(barrel, "secondaryTrim")

    coil1 = s3d.cylinder("plasma_coil_a", 0.074, 0.024)
    s3d.at(coil1, x=-0.25, ry=-90)
    tag_zone(coil1, "emissiveOptics")

    coil2 = s3d.cylinder("plasma_coil_b", 0.074, 0.024)
    s3d.at(coil2, x=-0.30, ry=-90)
    tag_zone(coil2, "emissiveOptics")

    root = s3d.group("forearm_cannon_r", yoke, shroud, barrel, coil1, coil2)
    return {
        "root": root,
        "mount": s3d.Frame((0, 0, 0)),
        "sockets": {},
    }
