import sand3d as s3d

PART_META = {
    "id": "forelimb-scythe-l",
    "label": "Raptorial Mantis Scythe (L)",
    "domain": "bug",
    "families": ["hexapod-bug"],
    "slot": "forelimb_l",
    "attachTo": "pedipalp_l",
    "mirrorable": True,
    "facets": 8,
    "damage": {
        "detachable": True,
        "roleTag": "weapon",
        "armorTier": "medium",
        "hpRatio": 0.14,
        "cascadeChildren": True,
        "debrisMode": "whole-subtree",
        "massKg": 3.2,
        "vfxTag": "chitin_shatter_small",
        "sfxTag": "chitin_crack_medium",
        "stumpCap": {
            "kind": "procedural",
            "style": "sealed-chitin-cup",
            "recessedDepthM": 0.014,
        },
    },
}


def BUILD():
    s3d.units("m")
    s3d.facets(8)

    # Extends forward (-Y Blender -> +Z glTF) and outward (+X for L side)
    # Note: sand3d cylinder/cone span z=0..h; rx=+78 tilts +Z -> -Y, rz=+18 tilts -Y -> +X.
    arm = s3d.cylinder("scythe_arm", 0.052, 0.18)
    s3d.at(arm, x=0.0, y=0.0, z=-0.01, rx=78, rz=18)
    tag_zone(arm, "dorsalChitin")

    # Elbow knuckle bridging arm tip (~(0.054, -0.167, 0.027)) into scythe blade
    knuckle = s3d.sphere("scythe_knuckle", 0.062)
    s3d.at(knuckle, x=0.052, y=-0.162, z=-0.004)
    tag_zone(knuckle, "jointMembrane")

    blade = s3d.cone("scythe_blade", 0.062, 0.23, d2=0.008)
    s3d.at(blade, x=0.052, y=-0.152, z=0.032, rx=126, rz=-8, scale=(0.48, 1.0, 1.0))
    tag_zone(blade, "ventralPlates")

    # Glowing serrated inner ridge embedded directly along the scythe blade
    edge = s3d.box("scythe_glow", 0.016, 0.024, 0.12)
    s3d.at(edge, x=0.044, y=-0.205, z=-0.010, rx=126, rz=-8)
    tag_zone(edge, "emissiveAccents")

    root = s3d.group("forelimb_scythe_l", arm, knuckle, blade, edge)
    return {"root": root, "mount": s3d.Frame((0, 0, 0)), "sockets": {}}
