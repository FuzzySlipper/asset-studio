import sand3d as s3d

PART_META = {
    "id": "leg-lower-hydraulic-l",
    "label": "Hydraulic Armored Shin (L)",
    "domain": "robot",
    "families": ["biped-bot"],
    "slot": "leg_lower_l",
    "attachTo": "knee_l",
    "mirrorable": True,
    "facets": 8,
    "damage": {
        "detachable": True,
        "roleTag": "mobility",
        "armorTier": "heavy",
        "hpRatio": 0.16,
        "cascadeChildren": True,
        "debrisMode": "whole-subtree",
        "massKg": 8.2,
        "vfxTag": "sparks_medium",
        "sfxTag": "limb_shear_heavy",
        "stumpCap": {
            "kind": "procedural",
            "style": "sparking-hydraulic-port",
            "recessedDepthM": 0.016,
        },
    },
}


def BUILD():
    s3d.units("m")
    s3d.facets(8)

    strut = s3d.cylinder("shin_strut", 0.068, 0.43)
    s3d.at(strut, z=-0.435)
    tag_zone(strut, "frameJoints")

    greave = s3d.chamfer(s3d.box("shin_greave", 0.13, 0.145, 0.34), 0.016)
    s3d.at(greave, y=-0.01, z=-0.39)
    tag_zone(greave, "primaryArmor")

    piston = s3d.cylinder("calf_piston", 0.036, 0.32)
    s3d.at(piston, y=0.065, z=-0.38)
    tag_zone(piston, "secondaryTrim")

    root = s3d.group("leg_lower_hydraulic_l", strut, greave, piston)
    return {
        "root": root,
        "mount": s3d.Frame((0, 0, 0)),
        "sockets": {
            "ankle_l": {"frame": s3d.Frame((0.0, 0.01, -0.44)), "role": "structural", "jointStyle": "clevis-hinge", "jointRadiusM": 0.044},
        },
    }
