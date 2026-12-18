import sand3d as s3d

PART_META = {
    "id": "foot-tread-l",
    "label": "Armored Tread Foot (L)",
    "domain": "robot",
    "families": ["biped-bot"],
    "slot": "foot_l",
    "attachTo": "ankle_l",
    "mirrorable": True,
    "facets": 8,
    "passThroughBones": {
        "mixamorig:LeftToeBase": [0.0, -0.08, 0.105],
    },
    "damage": {
        "detachable": False,
        "roleTag": "mobility",
        "armorTier": "heavy",
        "hpRatio": 0.08,
        "cascadeChildren": False,
        "debrisMode": "whole-subtree",
        "massKg": 3.5,
    },
}


def BUILD():
    s3d.units("m")
    s3d.facets(8)

    # Ankle is at z=0, sole sits flat on z=-0.08 m (glTF y=-0.08 m -> grounded at Y=0)
    # Forward is -Y in Blender (+Z in glTF)
    sole = s3d.chamfer(s3d.box("foot_sole", 0.125, 0.24, 0.042), 0.008)
    s3d.at(sole, y=-0.045, z=-0.08)
    tag_zone(sole, "secondaryTrim")

    bridge = s3d.chamfer(s3d.box("foot_bridge", 0.11, 0.14, 0.052), 0.01)
    s3d.at(bridge, y=-0.025, z=-0.05)
    tag_zone(bridge, "primaryArmor")

    toe_cap = s3d.chamfer(s3d.box("foot_toe", 0.115, 0.075, 0.036), 0.008)
    s3d.at(toe_cap, y=-0.125, z=-0.078)
    tag_zone(toe_cap, "primaryArmor")

    root = s3d.group("foot_tread_l", sole, bridge, toe_cap)
    return {"root": root, "mount": s3d.Frame((0, 0, 0)), "sockets": {}}
