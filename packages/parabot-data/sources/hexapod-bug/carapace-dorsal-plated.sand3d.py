import sand3d as s3d

PART_META = {
    "id": "carapace-dorsal-plated",
    "label": "Ridged Dorsal Carapace Plate",
    "domain": "bug",
    "families": ["hexapod-bug"],
    "slot": "carapace_dorsal",
    "attachTo": "carapace_dorsal",
    "facets": 10,
    "damage": {
        "detachable": True,
        "roleTag": "armor",
        "armorTier": "heavy",
        "hpRatio": 0.18,
        "cascadeChildren": False,
        "debrisMode": "whole-subtree",
        "massKg": 5.5,
        "vfxTag": "chitin_plate_shatter",
        "sfxTag": "chitin_crack_heavy",
    },
}


def BUILD():
    s3d.units("m")
    s3d.facets(10)

    shell = s3d.dome("dorsal_plate", 0.29, 0.09)
    s3d.at(shell, z=-0.025, scale=(0.95, 1.24, 1.0))
    tag_zone(shell, "dorsalChitin")

    crest = s3d.chamfer(s3d.box("dorsal_crest", 0.055, 0.28, 0.042), 0.012)
    s3d.at(crest, z=0.045)
    tag_zone(crest, "ventralPlates")

    root = s3d.group("carapace_dorsal_plated", shell, crest)
    return {"root": root, "mount": s3d.Frame((0, 0, 0)), "sockets": {}}
