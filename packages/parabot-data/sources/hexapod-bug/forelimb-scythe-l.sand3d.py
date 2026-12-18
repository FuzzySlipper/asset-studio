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

    # Extends forward (-Y Blender -> +Z glTF) and slightly outward (+X)
    arm = s3d.cylinder("scythe_arm", 0.048, 0.18)
    s3d.at(arm, x=0.02, y=-0.02, z=-0.01, rx=75, rz=-15)
    tag_zone(arm, "dorsalChitin")

    blade = s3d.cone("scythe_blade", 0.056, 0.22, d2=0.008)
    s3d.at(blade, x=0.055, y=-0.18, z=0.03, rx=125, rz=12, scale=(0.45, 1.0, 1.0))
    tag_zone(blade, "ventralPlates")

    edge = s3d.box("scythe_glow", 0.012, 0.11, 0.018)
    s3d.at(edge, x=0.055, y=-0.22, z=-0.02, rx=-35)
    tag_zone(edge, "emissiveAccents")

    root = s3d.group("forelimb_scythe_l", arm, blade, edge)
    return {"root": root, "mount": s3d.Frame((0, 0, 0)), "sockets": {}}
