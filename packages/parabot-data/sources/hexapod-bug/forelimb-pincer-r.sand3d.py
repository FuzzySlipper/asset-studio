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

    # Extends forward (-Y Blender -> +Z glTF) and outward (-X for R side)
    # Note: rx=+82 tilts +Z -> -Y; rz=-18 tilts -Y -> -X.
    arm = s3d.cylinder("pincer_arm", 0.058, 0.165)
    s3d.at(arm, x=0.0, y=0.0, z=-0.01, rx=82, rz=-18)
    tag_zone(arm, "dorsalChitin")

    # Palm centered right around arm tip (~(-0.050, -0.155, 0.013))
    palm = s3d.sphere("pincer_palm", 0.115)
    s3d.at(palm, x=-0.052, y=-0.175, z=-0.035, scale=(0.88, 1.32, 0.76))
    tag_zone(palm, "dorsalChitin")

    outer_claw = s3d.cone("pincer_outer", 0.048, 0.14, d2=0.01)
    s3d.at(outer_claw, x=-0.080, y=-0.215, z=0.012, rx=90, rz=-14)
    tag_zone(outer_claw, "ventralPlates")

    inner_claw = s3d.cone("pincer_inner", 0.040, 0.12, d2=0.01)
    s3d.at(inner_claw, x=-0.028, y=-0.215, z=0.012, rx=90, rz=18)
    tag_zone(inner_claw, "ventralPlates")

    root = s3d.group("forelimb_pincer_r", arm, palm, outer_claw, inner_claw)
    return {"root": root, "mount": s3d.Frame((0, 0, 0)), "sockets": {}}
