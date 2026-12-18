import sand3d as s3d

PART_META = {
    "id": "hand-clamp-l",
    "label": "Industrial Manipulator Clamp (L)",
    "domain": "robot",
    "families": ["biped-bot"],
    "slot": "hand_l",
    "attachTo": "wrist_l",
    "mirrorable": True,
    "facets": 8,
    "damage": {
        "detachable": True,
        "roleTag": "weapon",
        "armorTier": "light",
        "hpRatio": 0.08,
        "cascadeChildren": True,
        "debrisMode": "whole-subtree",
        "massKg": 1.6,
        "vfxTag": "sparks_small",
        "sfxTag": "metal_snap_small",
        "stumpCap": {
            "kind": "procedural",
            "style": "sheared-conduit-servo",
            "recessedDepthM": 0.012,
        },
    },
}


def BUILD():
    s3d.units("m")
    s3d.facets(8)

    palm = s3d.chamfer(s3d.box("clamp_palm", 0.065, 0.075, 0.055), 0.008)
    s3d.at(palm, x=0.032, z=-0.0275)
    tag_zone(palm, "secondaryTrim")

    jaw_a = s3d.chamfer(s3d.box("clamp_jaw_front", 0.075, 0.024, 0.032), 0.005)
    s3d.at(jaw_a, x=0.092, y=-0.024, z=-0.016)
    tag_zone(jaw_a, "frameJoints")

    jaw_b = s3d.chamfer(s3d.box("clamp_jaw_back", 0.075, 0.024, 0.032), 0.005)
    s3d.at(jaw_b, x=0.092, y=0.024, z=-0.016)
    tag_zone(jaw_b, "frameJoints")

    root = s3d.group("hand_clamp_l", palm, jaw_a, jaw_b)
    return {"root": root, "mount": s3d.Frame((0, 0, 0)), "sockets": {}}
