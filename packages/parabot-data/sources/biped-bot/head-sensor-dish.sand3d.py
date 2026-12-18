import sand3d as s3d

PART_META = {
    "id": "head-sensor-dish",
    "label": "Cyclops Sensor Head",
    "domain": "robot",
    "families": ["biped-bot"],
    "slot": "head",
    "attachTo": "neck",
    "facets": 10,
    "owningBoneLocal": [0.0, 0.06, 0.005],
    "passThroughBones": {
        "mixamorig:Neck": [0.0, 0.0, 0.0],
    },
    "damage": {
        "detachable": True,
        "roleTag": "sensor",
        "armorTier": "light",
        "hpRatio": 0.12,
        "cascadeChildren": True,
        "debrisMode": "whole-subtree",
        "massKg": 3.5,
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
    s3d.facets(10)

    post = s3d.cylinder("neck_stem", 0.07, 0.06)
    tag_zone(post, "frameJoints")

    dome_top = s3d.dome("sensor_dome", 0.19, 0.14)
    s3d.at(dome_top, z=0.07)
    tag_zone(dome_top, "primaryArmor")

    chin = s3d.cylinder("sensor_base", 0.18, 0.04)
    s3d.at(chin, z=0.045)
    tag_zone(chin, "secondaryTrim")

    eye_bezel = s3d.cylinder("optic_bezel", 0.072, 0.03)
    s3d.at(eye_bezel, y=-0.08, z=0.135, rx=90)
    tag_zone(eye_bezel, "frameJoints")

    lens = s3d.cylinder("optic_lens", 0.052, 0.025)
    s3d.at(lens, y=-0.09, z=0.135, rx=90)
    tag_zone(lens, "emissiveOptics")

    root = s3d.group("head_sensor_dish", post, dome_top, chin, eye_bezel, lens)
    return {"root": root, "mount": s3d.Frame((0, 0, 0)), "sockets": {}}
