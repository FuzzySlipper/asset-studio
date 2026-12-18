import sand3d as s3d

PART_META = {
    "id": "forelimb-pincer-r",
    "label": "Heavy Crusher Pincer (R)",
    "domain": "bug",
    "families": ["hexapod-bug"],
    "slot": "forelimb_r",
    "attachTo": "pedipalp_r",
    "mirrorable": False,
    "facets": 8,
    "damage": {
        "detachable": True,
        "roleTag": "weapon",
        "armorTier": "heavy",
        "hpRatio": 0.16,
        "cascadeChildren": True,
        "debrisMode": "whole-subtree",
        "massKg": 4.4,
        "vfxTag": "chitin_shatter_medium",
        "sfxTag": "chitin_crack_heavy",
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

    arm = s3d.cylinder("pincer_arm", 0.056, 0.16)
    s3d.at(arm, x=-0.02, y=-0.01, z=-0.01, rx=82, rz=15)
    tag_zone(arm, "dorsalChitin")

    palm = s3d.sphere("pincer_palm", 0.11)
    s3d.at(palm, x=-0.06, y=-0.18, z=-0.06, scale=(0.85, 1.35, 0.72))
    tag_zone(palm, "dorsalChitin")

    outer_claw = s3d.cone("pincer_outer", 0.044, 0.13, d2=0.01)
    s3d.at(outer_claw, x=-0.088, y=-0.22, z=-0.01, rx=90, rz=-14)
    tag_zone(outer_claw, "ventralPlates")

    inner_claw = s3d.cone("pincer_inner", 0.036, 0.11, d2=0.01)
    s3d.at(inner_claw, x=-0.032, y=-0.22, z=-0.01, rx=90, rz=18)
    tag_zone(inner_claw, "ventralPlates")

    root = s3d.group("forelimb_pincer_r", arm, palm, outer_claw, inner_claw)
    return {"root": root, "mount": s3d.Frame((0, 0, 0)), "sockets": {}}
