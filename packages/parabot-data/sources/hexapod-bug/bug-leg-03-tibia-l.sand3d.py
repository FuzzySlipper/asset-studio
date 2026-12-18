import sys
from pathlib import Path
import sand3d as s3d

sys.path.insert(0, str(Path(__file__).resolve().parent))
from _bug_leg_helper import build_bug_leg_segment

PART_META = {
    "id": "bug-leg-03-tibia-l",
    "label": "Rear Bug Tibia (L)",
    "domain": "bug",
    "families": ["hexapod-bug"],
    "slot": "leg_03_lower_l",
    "attachTo": "leg_03_knee_l",
    "mirrorable": True,
    "facets": 8,
    "damage": {
        "detachable": True,
        "roleTag": "mobility",
        "armorTier": "light",
        "hpRatio": 0.09,
        "cascadeChildren": True,
        "debrisMode": "whole-subtree",
        "massKg": 1.8,
        "vfxTag": "chitin_shatter_small",
        "sfxTag": "chitin_crack_small",
        "stumpCap": {"kind": "procedural", "style": "sealed-chitin-cup", "recessedDepthM": 0.012},
    },
}


def BUILD():
    root, end_b = build_bug_leg_segment("bug_leg_03_tibia_l", (0.16, -0.30, -0.11), 0.052, 0.034, add_spur=True)
    return {
        "root": root,
        "mount": s3d.Frame((0, 0, 0)),
        "sockets": {
            "leg_03_ankle_l": {"frame": s3d.Frame(tuple(end_b)), "role": "structural", "jointStyle": "socket-condyle", "jointRadiusM": 0.022},
        },
    }
