import sand3d as s3d

PART_META = {
    "id": "chassis-industrial",
    "label": "Industrial Heavy Chassis",
    "domain": "robot",
    "families": ["biped-bot"],
    "slot": "chassis",
    "attachTo": "waist",
    "facets": 8,
    "owningBoneLocal": [0.0, 0.25, -0.01],
    "passThroughBones": {
        "mixamorig:Spine": [0.0, 0.06, 0.0],
        "mixamorig:Spine1": [0.0, 0.16, -0.005],
    },
    "damage": {
        "detachable": False,
        "roleTag": "chassis",
        "armorTier": "heavy",
        "hpRatio": 0.45,
        "cascadeChildren": False,
        "debrisMode": "whole-subtree",
        "massKg": 42.0,
        "exposeWeakpoint": {
            "id": "core_chest",
            "protectedBySockets": ["armor_chest_front"],
            "damageMultiplier": 2.5,
            "style": "reactor-core",
            "localPosition": [0.0, 0.0, 0.125],
            "collider": {"shape": "sphere", "center": [0.0, 0.0, 0.125], "radius": 0.06},
            "vfxTag": "plasma_core_crit",
        },
    },
}


def BUILD():
    s3d.units("m")
    s3d.facets(8)

    abdomen = s3d.chamfer(s3d.box("abdomen_block", 0.22, 0.17, 0.14), 0.014)
    s3d.at(abdomen, z=0.0)
    tag_zone(abdomen, "frameJoints")

    chest = s3d.chamfer(s3d.box("chest_hull", 0.36, 0.24, 0.30), 0.024)
    s3d.at(chest, z=0.13)
    tag_zone(chest, "primaryArmor")

    collar = s3d.chamfer(s3d.box("collar_guard", 0.22, 0.18, 0.05), 0.01)
    s3d.at(collar, z=0.41)
    tag_zone(collar, "secondaryTrim")

    backpack = s3d.chamfer(s3d.box("reactor_pack", 0.24, 0.10, 0.24), 0.015)
    s3d.at(backpack, y=0.15, z=0.17)
    tag_zone(backpack, "secondaryTrim")

    # Recessed reactor core glowing bezel on front (-Y in Blender = +Z in glTF)
    core_housing = s3d.cylinder("core_bezel", 0.11, 0.025)
    s3d.at(core_housing, y=-0.105, z=0.25, rx=90)
    tag_zone(core_housing, "frameJoints")

    core_cell = s3d.cylinder("core_glow", 0.075, 0.02)
    s3d.at(core_cell, y=-0.112, z=0.25, rx=90)
    tag_zone(core_cell, "emissiveOptics")

    root = s3d.group("chassis_industrial", abdomen, chest, collar, backpack, core_housing, core_cell)
    return {
        "root": root,
        "mount": s3d.Frame((0, 0, 0)),
        "sockets": {
            "neck": {"frame": s3d.Frame((0.0, 0.01, 0.44)), "role": "structural", "jointStyle": "turret-ring", "jointRadiusM": 0.055},
            "shoulder_l": {"frame": s3d.Frame((0.19, 0.02, 0.34)), "role": "structural", "jointStyle": "ball-gimbal", "jointRadiusM": 0.058},
            "shoulder_r": {"frame": s3d.Frame((-0.19, 0.02, 0.34)), "role": "structural", "jointStyle": "ball-gimbal", "jointRadiusM": 0.058},
            "armor_chest_front": {"frame": s3d.Frame((0.0, -0.135, 0.25)), "role": "armor"},
            "armor_chest_back": {"frame": s3d.Frame((0.0, 0.20, 0.28)), "role": "armor"},
            "hardpoint_shoulder_l": {"frame": s3d.Frame((0.15, 0.02, 0.44)), "role": "hardpoint", "jointStyle": "turret-ring", "jointRadiusM": 0.04},
            "hardpoint_shoulder_r": {"frame": s3d.Frame((-0.15, 0.02, 0.44)), "role": "hardpoint", "jointStyle": "turret-ring", "jointRadiusM": 0.04},
        },
    }
