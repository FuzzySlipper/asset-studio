import sand3d as s3d

PART_META = {
    "id": "leg-lower-scout-l",
    "label": "Lightweight Scout Shin (L)",
    "domain": "robot",
    "families": ["biped-bot"],
    "slot": "leg_lower_l",
    "attachTo": "knee_l",
    "mirrorable": True,
    "facets": 8,
    "damage": {
        "detachable": True,
        "roleTag": "mobility",
        "armorTier": "light",
        "hpRatio": 0.13,
        "cascadeChildren": True,
        "debrisMode": "whole-subtree",
        "massKg": 5.2,
        "vfxTag": "sparks_medium",
        "sfxTag": "limb_shear_medium",
        "stumpCap": {
            "kind": "procedural",
            "style": "sheared-conduit-servo",
            "recessedDepthM": 0.015,
        },
    },
}


def BUILD():
    s3d.units("m")
    s3d.facets(8)

    strut = s3d.cylinder("scout_shin_rod", 0.056, 0.43)
    s3d.at(strut, z=-0.435)
    tag_zone(strut, "frameJoints")

    fairing = s3d.chamfer(s3d.box("scout_fairing", 0.095, 0.115, 0.30), 0.014)
    s3d.at(fairing, y=-0.015, z=-0.35)
    tag_zone(fairing, "primaryArmor")

    root = s3d.group("leg_lower_scout_l", strut, fairing)
    return {
        "root": root,
        "mount": s3d.Frame((0, 0, 0)),
        "sockets": {
            "ankle_l": {"frame": s3d.Frame((0.0, 0.01, -0.44)), "role": "structural", "jointStyle": "clevis-hinge", "jointRadiusM": 0.04},
        },
    }
