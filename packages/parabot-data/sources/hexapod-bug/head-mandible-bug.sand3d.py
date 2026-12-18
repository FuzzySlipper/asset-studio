import sand3d as s3d

PART_META = {
    "id": "head-mandible-bug",
    "label": "Armored Mandible Bug Head",
    "domain": "bug",
    "families": ["hexapod-bug"],
    "slot": "head",
    "attachTo": "neck",
    "facets": 10,
    "damage": {
        "detachable": True,
        "roleTag": "sensor",
        "armorTier": "medium",
        "hpRatio": 0.15,
        "cascadeChildren": True,
        "debrisMode": "whole-subtree",
        "massKg": 3.4,
        "vfxTag": "chitin_shatter_small",
        "sfxTag": "chitin_crack_small",
        "stumpCap": {
            "kind": "procedural",
            "style": "sealed-chitin-cup",
            "recessedDepthM": 0.015,
        },
    },
}


def BUILD():
    s3d.units("m")
    s3d.facets(10)

    # Extends forward along -Y in Blender (+Z in glTF)
    neck_ring = s3d.cylinder("head_neck", 0.085, 0.04)
    s3d.at(neck_ring, y=-0.01, rx=90)
    tag_zone(neck_ring, "jointMembrane")

    skull = s3d.dome("head_crest", 0.19, 0.12)
    s3d.at(skull, y=-0.085, z=-0.04, scale=(0.9, 1.1, 1.0))
    tag_zone(skull, "dorsalChitin")

    jaw_plate = s3d.chamfer(s3d.box("jaw_base", 0.14, 0.12, 0.06), 0.012)
    s3d.at(jaw_plate, y=-0.10, z=-0.06)
    tag_zone(jaw_plate, "ventralPlates")

    eye_l = s3d.sphere("compound_eye_l", 0.056)
    s3d.at(eye_l, x=0.072, y=-0.115, z=-0.01)
    tag_zone(eye_l, "emissiveAccents")

    eye_r = s3d.sphere("compound_eye_r", 0.056)
    s3d.at(eye_r, x=-0.072, y=-0.115, z=-0.01)
    tag_zone(eye_r, "emissiveAccents")

    mand_l = s3d.cone("mandible_l", 0.036, 0.10, d2=0.008)
    s3d.at(mand_l, x=0.048, y=-0.14, z=-0.04, rx=90, rz=-18)
    tag_zone(mand_l, "ventralPlates")

    mand_r = s3d.cone("mandible_r", 0.036, 0.10, d2=0.008)
    s3d.at(mand_r, x=-0.048, y=-0.14, z=-0.04, rx=90, rz=18)
    tag_zone(mand_r, "ventralPlates")

    root = s3d.group("head_mandible_bug", neck_ring, skull, jaw_plate, eye_l, eye_r, mand_l, mand_r)
    return {"root": root, "mount": s3d.Frame((0, 0, 0)), "sockets": {}}
