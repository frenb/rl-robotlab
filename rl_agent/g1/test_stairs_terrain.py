"""Stair riser scaling for the curriculum stage setting stair_rise_scale."""
import pathlib
import sys

import pytest

pytest.importorskip("mjlab")
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
from tasks import stairs_terrain as st  # noqa: E402


def test_full_scale_matches_humanoidbench():
    boxes = st.stair_boxes(1.0)
    assert len(boxes) == len(st.PYRAMID_X) * len(st.LAYER_Z)
    first = boxes[0]
    assert first[2] == pytest.approx(0.09) and first[3] == pytest.approx(0.09)
    # Top of the first riser is 0.18 m, the peak 0.90 m.
    assert first[2] + first[3] == pytest.approx(0.18)
    assert max(z + h for _, _, z, h in boxes) == pytest.approx(0.90)


def test_half_scale_halves_every_riser():
    boxes = st.stair_boxes(0.5)
    assert boxes[0][2] + boxes[0][3] == pytest.approx(0.09)
    assert max(z + h for _, _, z, h in boxes) == pytest.approx(0.45)


def test_zero_is_a_flat_lane_and_out_of_range_raises():
    assert st.stair_boxes(0.0) == []
    with pytest.raises(ValueError):
        st.stair_boxes(1.2)


def test_cfg_defaults_to_full_steps():
    assert st.HumanoidBenchStairsTerrainCfg().rise_scale == 1.0
