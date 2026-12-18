import sand3d as s3d

PART_META = {
    "id": "head-visor-box",
    "label": "Armored Visor Head",
    "domain": "robot",
    "families": ["biped-bot"],
    "slot": "head",
    "attachTo": "neck",
    "facets": 8,
    "owningBoneLocal": [0.0, 0.06, 0.005],
    "passThroughBones": {
        "mixamorig:Neck": [0.0, 0.0, 0.0],
    },
    "damage": {
        "detachable": True,
        "roleTag": "sensor",
        "armorTier": "medium",
        "hpRatio": 0.14,
        "cascadeChildren": True,
        "debrisMode": "whole-subtree",
        "massKg": 4.2,
        "vfxTag": "sparks_small",
        "sfxTag": "metal_snap_small",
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

    neck_post = s3d.cylinder("neck_post", 0.075, 0.06)
    tag_zone(neck_post, "frameJoints")

    cranium = s3d.chamfer(s3d.box("cranium", 0.17, 0.20, 0.17), 0.018)
    s3d.at(cranium, z=0.05)
    tag_zone(cranium, "primaryArmor")

    brow = s3d.chamfer(s3d.box("brow_hood", 0.18, 0.10, 0.04), 0.008)
    s3d.at(brow, y=-0.07, z=0.175)
    tag_zone(brow, "secondaryTrim")

    visor = s3d.box("visor_strip", 0.14, 0.025, 0.042)
    s3d.at(visor, y=-0.095, z=0.125)
    tag_zone(visor, "emissiveOptics")

    ant = s3d.cylinder("antenna_l", 0.012, 0.11)
    s3d.at(ant, x=0.088, y=0.04, z=0.18)
    tag_zone(ant, "secondaryTrim")

    root = s3d.group("head_visor_box", neck_post, cranium, brow, visor, ant)
    return {"root": root, "mount": s3d.Frame((0, 0, 0)), "sockets": {}}
