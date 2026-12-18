import sys
from pathlib import Path
import sand3d as s3d

sys.path.insert(0, str(Path(__file__).resolve().parent))
from _bug_leg_helper import build_bug_leg_segment

PART_META = {
    "id": "bug-leg-03-femur-l",
    "label": "Rear Bug Femur (L)",
    "domain": "bug",
    "families": ["hexapod-bug"],
    "slot": "leg_03_upper_l",
    "attachTo": "leg_03_hip_l",
    "mirrorable": True,
    "facets": 8,
    "owningBoneLocal": [0.05, 0.04, -0.03],
    "passThroughBones": {"leg_03_coxa_l": [0.0, 0.0, 0.0]},
    "damage": {
        "detachable": True,
        "roleTag": "mobility",
        "armorTier": "medium",
        "hpRatio": 0.11,
        "cascadeChildren": True,
        "debrisMode": "whole-subtree",
        "massKg": 2.4,
        "vfxTag": "chitin_shatter_small",
        "sfxTag": "chitin_crack_medium",
        "stumpCap": {"kind": "procedural", "style": "sealed-chitin-cup", "recessedDepthM": 0.014},
    },
}


def BUILD():
    root, end_b = build_bug_leg_segment("bug_leg_03_femur_l", (0.18, 0.20, -0.12), 0.068, 0.052)
    return {
        "root": root,
        "mount": s3d.Frame((0, 0, 0)),
        "sockets": {
            "leg_03_knee_l": {"frame": s3d.Frame(tuple(end_b)), "role": "structural", "jointStyle": "segmented-membrane-bellows", "jointRadiusM": 0.032},
        },
    }
