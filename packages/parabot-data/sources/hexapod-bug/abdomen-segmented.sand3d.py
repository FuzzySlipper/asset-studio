import sand3d as s3d

PART_META = {
    "id": "abdomen-segmented",
    "label": "Segmented Armored Abdomen",
    "domain": "bug",
    "families": ["hexapod-bug"],
    "slot": "abdomen",
    "attachTo": "thorax_back",
    "facets": 10,
    "damage": {
        "detachable": True,
        "roleTag": "appendage",
        "armorTier": "heavy",
        "hpRatio": 0.22,
        "cascadeChildren": True,
        "debrisMode": "whole-subtree",
        "massKg": 12.0,
        "vfxTag": "chitin_shatter_large",
        "sfxTag": "chitin_crack_heavy",
        "stumpCap": {
            "kind": "procedural",
            "style": "luminescent-chitin-vent",
            "recessedDepthM": 0.018,
        },
    },
}


def BUILD():
    s3d.units("m")
    s3d.facets(10)

    # Extends rearward along +Y in Blender (-Z in glTF)
    seg1 = s3d.sphere("abdomen_seg1", 0.24)
    s3d.at(seg1, y=0.11, z=-0.09, scale=(1.05, 1.15, 0.92))
    tag_zone(seg1, "dorsalChitin")

    seg2 = s3d.sphere("abdomen_seg2", 0.28)
    s3d.at(seg2, y=0.25, z=-0.10, scale=(1.08, 1.25, 0.94))
    tag_zone(seg2, "dorsalChitin")

    tail_tip = s3d.cone("abdomen_stinger", 0.17, 0.20, d2=0.025)
    s3d.at(tail_tip, y=0.31, z=0.025, rx=-82)
    tag_zone(tail_tip, "ventralPlates")

    vent_a = s3d.cylinder("biolum_band_a", 0.255, 0.032)
    s3d.at(vent_a, y=0.175, z=0.02, rx=90)
    tag_zone(vent_a, "emissiveAccents")

    vent_b = s3d.cylinder("biolum_band_b", 0.295, 0.032)
    s3d.at(vent_b, y=0.285, z=0.025, rx=90)
    tag_zone(vent_b, "emissiveAccents")

    root = s3d.group("abdomen_segmented", seg1, seg2, tail_tip, vent_a, vent_b)
    return {
        "root": root,
        "mount": s3d.Frame((0, 0, 0)),
        "sockets": {
            "carapace_abdomen": {"frame": s3d.Frame((0.0, 0.24, 0.14)), "role": "armor"},
        },
    }
