"""Unit tests for workers/py/gsplat_suite/hybrid/meshy_hybrid_pipeline.py."""
from __future__ import annotations

import importlib.util
from pathlib import Path
import pytest

_MOD_PATH = Path(__file__).resolve().parents[1] / "hybrid" / "meshy_hybrid_pipeline.py"
_SPEC = importlib.util.spec_from_file_location("meshy_hybrid_pipeline", _MOD_PATH)
_MOD = importlib.util.module_from_spec(_SPEC)
assert _SPEC and _SPEC.loader
_SPEC.loader.exec_module(_MOD)


def test_select_stages_full_and_slice():
    assert _MOD.select_stages("fetch", "publish") == list(_MOD.STAGES)
    assert _MOD.select_stages("clay", "body") == ["clay", "mesh", "paint", "body"]
    assert _MOD.select_stages("rig-export", "rig-export") == ["rig-export"]
    with pytest.raises(ValueError):
        _MOD.select_stages("publish", "fetch")


def test_build_clay_prompts_covers_all_four_orthographic_views():
    prompts = _MOD.build_clay_prompts("athletic warrior woman")
    assert set(prompts.keys()) == {"front", "back", "left", "right"}
    for k, text in prompts.items():
        assert "athletic warrior woman" in text
        assert "neutral" in text and "clay" in text
        assert "NO color" in text


def test_build_parahuman_donor_recipe_defaults():
    rec = _MOD.build_parahuman_donor_recipe(preset="mpfb-valkyrie", height_m=1.78, shoulder_width=0.78, arms_deg=-29.0)
    assert rec["preset"] == "mpfb-valkyrie"
    assert rec["surface"] == "styled"
    assert rec["mittenHands"] is False
    assert rec["params"]["outfit.top"] == "none"
    assert rec["params"]["style.hairStyle"] == "bald"
    assert rec["params"]["body.shoulderWidth"] == 0.78
    assert rec["pose"]["portrait"]["arms"] == -29.0
