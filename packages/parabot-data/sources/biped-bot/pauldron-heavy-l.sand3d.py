import sand3d as s3d

PART_META = {
    "id": "pauldron-heavy-l",
    "label": "Heavy Sloped Pauldron (L)",
    "domain": "robot",
    "families": ["biped-bot"],
    "slot": "pauldron_l",
    "attachTo": "pauldron_l",
    "mirrorable": True,
    "facets": 8,
    "damage": {
        "detachable": True,
        "roleTag": "armor",
        "armorTier": "heavy",
        "hpRatio": 0.12,
        "cascadeChildren": False,
        "debrisMode": "whole-subtree",
        "massKg": 3.8,
        "vfxTag": "armor_plate_blast",
        "sfxTag": "plate_shear_medium",
    },
}


def BUILD():
    s3d.units("m")
    s3d.facets(8)

    cap = s3d.chamfer(s3d.box("pauldron_cap", 0.17, 0.18, 0.075), 0.016)
    s3d.at(cap, x=0.02, z=-0.01, ry=16)
    tag_zone(cap, "primaryArmor")

    trim = s3d.chamfer(s3d.box("pauldron_lip", 0.15, 0.19, 0.028), 0.006)
    s3d.at(trim, x=0.03, z=0.048, ry=16)
    tag_zone(trim, "secondaryTrim")

    root = s3d.group("pauldron_heavy_l", cap, trim)
    return {"root": root, "mount": s3d.Frame((0, 0, 0)), "sockets": {}}
