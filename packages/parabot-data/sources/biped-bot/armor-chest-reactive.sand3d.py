import sand3d as s3d

PART_META = {
    "id": "armor-chest-reactive",
    "label": "Reactive Chest Armor Plate",
    "domain": "robot",
    "families": ["biped-bot"],
    "slot": "armor_chest_front",
    "attachTo": "armor_chest_front",
    "facets": 8,
    "damage": {
        "detachable": True,
        "roleTag": "armor",
        "armorTier": "heavy",
        "hpRatio": 0.18,
        "cascadeChildren": False,
        "debrisMode": "whole-subtree",
        "massKg": 6.8,
        "vfxTag": "armor_plate_blast",
        "sfxTag": "plate_shear_heavy",
    },
}


def BUILD():
    s3d.units("m")
    s3d.facets(8)

    main_plate = s3d.chamfer(s3d.box("chest_plate", 0.28, 0.045, 0.22), 0.012)
    s3d.at(main_plate, y=-0.02, z=-0.11)
    tag_zone(main_plate, "primaryArmor")

    center_rib = s3d.chamfer(s3d.box("chest_rib", 0.12, 0.03, 0.16), 0.008)
    s3d.at(center_rib, y=-0.04, z=-0.08)
    tag_zone(center_rib, "secondaryTrim")

    root = s3d.group("armor_chest_reactive", main_plate, center_rib)
    return {"root": root, "mount": s3d.Frame((0, 0, 0)), "sockets": {}}
