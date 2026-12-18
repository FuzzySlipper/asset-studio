import sand3d as s3d

PART_META = {
    "id": "pelvis-industrial",
    "label": "Industrial Pelvis Block",
    "domain": "robot",
    "families": ["biped-bot"],
    "slot": "pelvis",
    "attachTo": None,
    "facets": 8,
    "damage": {
        "detachable": False,
        "roleTag": "chassis",
        "armorTier": "heavy",
        "hpRatio": 0.25,
        "cascadeChildren": False,
        "debrisMode": "whole-subtree",
        "massKg": 18.0,
    },
}


def BUILD():
    s3d.units("m")
    s3d.facets(8)
    core = s3d.chamfer(s3d.box("pelvis_core", 0.24, 0.18, 0.14), 0.018)
    s3d.at(core, z=-0.06)
    tag_zone(core, "primaryArmor")

    crotch = s3d.chamfer(s3d.box("pelvis_keel", 0.10, 0.19, 0.11), 0.012)
    s3d.at(crotch, z=-0.10)
    tag_zone(crotch, "secondaryTrim")

    axle = s3d.cylinder("hip_axle", 0.065, 0.22)
    s3d.at(axle, x=-0.11, z=-0.04, ry=90)
    tag_zone(axle, "frameJoints")

    waist_ring = s3d.cylinder("waist_collar", 0.14, 0.03)
    s3d.at(waist_ring, z=0.065)
    tag_zone(waist_ring, "frameJoints")

    root = s3d.group("pelvis_industrial", core, crotch, axle, waist_ring)
    return {
        "root": root,
        "mount": s3d.Frame((0, 0, 0)),
        "sockets": {
            "waist": {"frame": s3d.Frame((0.0, 0.0, 0.08)), "role": "structural", "jointStyle": "corrugated-sleeve", "jointRadiusM": 0.068},
            "hip_l": {"frame": s3d.Frame((0.10, 0.0, -0.04)), "role": "structural", "jointStyle": "ball-gimbal", "jointRadiusM": 0.055},
            "hip_r": {"frame": s3d.Frame((-0.10, 0.0, -0.04)), "role": "structural", "jointStyle": "ball-gimbal", "jointRadiusM": 0.055},
        },
    }
