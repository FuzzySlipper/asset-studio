import sys
from pathlib import Path
import sand3d as s3d

sys.path.insert(0, str(Path(__file__).resolve().parent))
from _bug_leg_helper import build_bug_leg_segment

PART_META = {
    "id": "bug-leg-03-tarsus-l",
    "label": "Rear Bug Tarsus Claw (L)",
    "domain": "bug",
    "families": ["hexapod-bug"],
    "slot": "leg_03_foot_l",
    "attachTo": "leg_03_ankle_l",
    "mirrorable": True,
    "facets": 8,
    "passThroughBones": {"leg_03_tip_l": [0.06, -0.22, -0.05]},
    "damage": {
        "detachable": False,
        "roleTag": "mobility",
        "armorTier": "light",
        "hpRatio": 0.05,
        "cascadeChildren": False,
        "debrisMode": "whole-subtree",
        "massKg": 0.8,
    },
}


def BUILD():
    root, _ = build_bug_leg_segment("bug_leg_03_tarsus_l", (0.06, -0.22, -0.05), 0.032, 0.010, zone="ventralPlates", trim_zone="jointMembrane")
    return {"root": root, "mount": s3d.Frame((0, 0, 0)), "sockets": {}}
