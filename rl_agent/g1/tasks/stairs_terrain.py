"""HumanoidBench repeating stairs as one mjlab terrain patch.

Geometry follows humanoid_bench/assets/locomotion/generated_xml_stairs.xml:
four pyramid blocks, five stacked boxes each, 0.18 m rise, 0.60 m tread,
peak 0.90 m, walled lane. The robot spawns on the flat before the first climb.
"""
from __future__ import annotations

from dataclasses import dataclass

import mujoco
import numpy as np

from mjlab.terrains.terrain_generator import SubTerrainCfg, TerrainGeometry, TerrainOutput
from mjlab.terrains.utils import make_plane

# generated_xml_stairs.xml: parent body at x=0.2, pyramids at local x 3, 9, 15, 21.
PYRAMID_X = (3.2, 9.2, 15.2, 21.2)
LAYER_HALF_X = (2.7, 2.1, 1.5, 0.9, 0.3)
LAYER_Z = (0.09, 0.27, 0.45, 0.63, 0.81)
HALF_RISE = 0.09
HALF_WIDTH = 5.0
STAIR_RGBA = (0.8, 0.8, 0.83, 1.0)
WALL_RGBA = (0.55, 0.56, 0.58, 1.0)
FLOOR_RGBA = (0.35, 0.36, 0.38, 1.0)
# Geom group the clip cameras don't draw (viewer geom_group renders 0-2). The side
# walls go here: they still collide, but a side camera that ends up behind one
# (robot drifted near it; eval clip 6b1f2e4b at step 500 was all wall) sees through.
# The terrain ray-cast sensors only hit group 0, so this also keeps them off the scans.
HIDDEN_GROUP = 3

# Shift the XML course into a patch whose origin is the near corner.
OFFSET_X = 4.0
OFFSET_Y = 7.0
PATCH_SIZE = (32.0, 14.0)


def _box(body, name, pos, size, rgba, group=None):
    geom = body.add_geom(
        name=name,
        type=mujoco.mjtGeom.mjGEOM_BOX,
        size=size,
        pos=pos,
    )
    if group is not None:
        geom.group = group
    return TerrainGeometry(geom=geom, color=rgba)


def stair_boxes(rise_scale: float = 1.0):
    """(pyramid, layer, center z, half height) of each stair box at ``rise_scale``.

    Scales every riser by ``rise_scale`` (1.0 = HumanoidBench's 0.18 m, 0.5 =
    0.09 m). Below 0.01 there are no boxes: a flat lane for curriculum stages
    that learn to stand and walk on the same task (same observations).
    """
    if not 0.0 <= rise_scale <= 1.0:
        raise ValueError(f"rise_scale must be in [0, 1], got {rise_scale!r}")
    if rise_scale < 0.01:
        return []
    half = HALF_RISE * rise_scale
    return [(i, layer, z * rise_scale, half)
            for i in range(len(PYRAMID_X))
            for layer, z in enumerate(LAYER_Z)]


@dataclass(kw_only=True)
class HumanoidBenchStairsTerrainCfg(SubTerrainCfg):
    """One HumanoidBench stairs lane inside a TerrainGenerator patch."""

    size: tuple[float, float] = PATCH_SIZE
    # Curriculum stage setting stair_rise_scale (mjlab_core/stage_settings.py).
    rise_scale: float = 1.0

    def spawn_origin_local(self) -> np.ndarray:
        return np.array([OFFSET_X, OFFSET_Y, 0.0], dtype=np.float64)

    def function(
        self, difficulty: float, spec: mujoco.MjSpec, rng: np.random.Generator
    ) -> TerrainOutput:
        del difficulty, rng
        body = spec.body("terrain")
        geometries: list[TerrainGeometry] = []
        for box in make_plane(body, self.size, 0.0, center_zero=False):
            geometries.append(TerrainGeometry(geom=box, color=FLOOR_RGBA))

        for i, layer, z, half_rise in stair_boxes(self.rise_scale):
            geometries.append(_box(
                body,
                f"hb_stair_{i}_{layer}",
                (OFFSET_X + PYRAMID_X[i], OFFSET_Y, z),
                (LAYER_HALF_X[layer], HALF_WIDTH, half_rise),
                STAIR_RGBA,
            ))

        # Lane walls from the same XML: sides at y = +/-5.05, back wall at x = -2.1.
        geometries.append(_box(
            body, "hb_stair_wall_left",
            (OFFSET_X + 13.5, OFFSET_Y - 5.05, 2.0),
            (15.5, 0.1, 2.0), WALL_RGBA, group=HIDDEN_GROUP,
        ))
        geometries.append(_box(
            body, "hb_stair_wall_right",
            (OFFSET_X + 13.5, OFFSET_Y + 5.05, 2.0),
            (15.5, 0.1, 2.0), WALL_RGBA, group=HIDDEN_GROUP,
        ))
        geometries.append(_box(
            body, "hb_stair_wall_back",
            (OFFSET_X - 2.1, OFFSET_Y, 2.0),
            (0.1, 7.25, 2.0), WALL_RGBA,
        ))
        return TerrainOutput(origin=self.spawn_origin_local(), geometries=geometries)
