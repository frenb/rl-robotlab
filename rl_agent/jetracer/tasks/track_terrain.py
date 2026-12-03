"""Closed-loop racetrack sub-terrain generator for JetRacer in mjlab.

Generates stadium / rounded-rectangle walled tracks at 1:1 SI scale inside
``mjlab.terrains.TerrainGeneratorCfg`` sub-terrain patches, with optional
interior chicanes controlled by ``difficulty`` in [0, 1].
"""
from __future__ import annotations

from dataclasses import dataclass
from functools import lru_cache
import itertools
import json
import math
from pathlib import Path

import mujoco
import numpy as np

from mjlab.terrains.terrain_generator import SubTerrainCfg, TerrainGeometry, TerrainOutput
from mjlab.terrains.utils import make_plane

_ROAD_RGBA = (0.22, 0.22, 0.25, 1.0)
_WALL_RGBA = (0.72, 0.25, 0.22, 1.0)
_HOME_FLOOR_RGBA = (0.58, 0.48, 0.38, 1.0)
_FENCE_PANEL_RGBA = (0.64, 0.65, 0.67, 0.45)
_FENCE_POST_RGBA = (0.06, 0.06, 0.07, 1.0)
_WALL_SEQ = itertools.count()
_HOME_ASSETS_DIR = Path(__file__).resolve().parent / "assets" / "home_track"


@lru_cache(maxsize=2)
def _load_home_layout(path: str) -> dict:
    with open(path, "r", encoding="utf-8") as f:
        return json.load(f)


def build_oval_centerline(
    half_straight: float,
    turn_radius: float,
    chicane_amp: float = 0.0,
    samples_per_segment: int = 24,
) -> np.ndarray:
    """Return a closed CCW centerline polyline ``(N, 2)`` centered at (0, 0).

    The bottom straight stays flat (``y = -turn_radius``) so the car spawns
    aligned with ``+X``; any chicane sits smoothly on the top straight.
    """
    pts: list[np.ndarray] = []

    # Bottom straight: x from -L to +L, y = -R (flat launch straight)
    xs = np.linspace(-half_straight, half_straight, samples_per_segment, endpoint=False)
    for x in xs:
        pts.append(np.array([x, -turn_radius], dtype=np.float64))

    # Right U-turn: center (+L, 0), angle -pi/2 -> +pi/2
    angs = np.linspace(-0.5 * math.pi, 0.5 * math.pi, samples_per_segment, endpoint=False)
    for a in angs:
        pts.append(np.array([half_straight + turn_radius * math.cos(a), turn_radius * math.sin(a)], dtype=np.float64))

    # Top straight: x from +L to -L, y = +R (with optional smooth S-chicane)
    xs_top = np.linspace(half_straight, -half_straight, samples_per_segment, endpoint=False)
    for x in xs_top:
        u = (half_straight - x) / max(2.0 * half_straight, 1e-6)
        dy = chicane_amp * math.sin(2.0 * math.pi * u) * (math.sin(math.pi * u) ** 2)
        pts.append(np.array([x, turn_radius + dy], dtype=np.float64))

    # Left U-turn: center (-L, 0), angle +pi/2 -> +3pi/2
    angs_left = np.linspace(0.5 * math.pi, 1.5 * math.pi, samples_per_segment, endpoint=False)
    for a in angs_left:
        pts.append(np.array([-half_straight + turn_radius * math.cos(a), turn_radius * math.sin(a)], dtype=np.float64))

    return np.stack(pts, axis=0)


def _offset_closed_polyline(centerline: np.ndarray, offset: float) -> np.ndarray:
    """Offset a closed CCW polyline by ``offset`` (+ = inward left normal, - = outward)."""
    prev_pts = np.roll(centerline, 1, axis=0)
    next_pts = np.roll(centerline, -1, axis=0)
    tang = next_pts - prev_pts
    tang_norm = np.linalg.norm(tang, axis=-1, keepdims=True).clip(min=1e-8)
    tang = tang / tang_norm
    normal = np.stack([-tang[:, 1], tang[:, 0]], axis=-1)
    return centerline + offset * normal


def centerline_tangents(centerline: np.ndarray) -> np.ndarray:
    prev_pts = np.roll(centerline, 1, axis=0)
    next_pts = np.roll(centerline, -1, axis=0)
    tang = next_pts - prev_pts
    return tang / np.linalg.norm(tang, axis=-1, keepdims=True).clip(min=1e-8)


def _add_wall_loop(
    body: mujoco.MjsBody,
    loop_pts: np.ndarray,
    wall_height: float,
    wall_thickness: float,
    rgba: tuple[float, float, float, float],
) -> list[TerrainGeometry]:
    geoms: list[TerrainGeometry] = []
    n = len(loop_pts)
    for i in range(n):
        p0 = loop_pts[i]
        p1 = loop_pts[(i + 1) % n]
        seg = p1 - p0
        length = float(np.linalg.norm(seg))
        if length < 1e-4:
            continue
        mid = 0.5 * (p0 + p1)
        yaw = math.atan2(float(seg[1]), float(seg[0]))
        half_yaw = 0.5 * yaw
        geom = body.add_geom(
            name=f"wall_{next(_WALL_SEQ)}",
            type=mujoco.mjtGeom.mjGEOM_BOX,
            size=(0.5 * length + 0.5 * wall_thickness, 0.5 * wall_thickness, 0.5 * wall_height),
            pos=(float(mid[0]), float(mid[1]), 0.5 * wall_height),
            quat=(math.cos(half_yaw), 0.0, 0.0, math.sin(half_yaw)),
        )
        geoms.append(TerrainGeometry(geom=geom, color=rgba))
    return geoms


@dataclass(kw_only=True)
class TrackLoopTerrainCfg(SubTerrainCfg):
    """Walled closed-loop track patch inside a TerrainGenerator grid."""

    corridor_width_range: tuple[float, float] = (1.20, 0.85)
    half_straight: float = 2.6
    turn_radius: float = 1.6
    max_chicane_amp: float = 0.55
    wall_height: float = 0.25
    wall_thickness: float = 0.08
    samples_per_segment: int = 20

    def centerline_local(self, difficulty: float) -> np.ndarray:
        center = np.array([0.5 * self.size[0], 0.5 * self.size[1]], dtype=np.float64)
        chicane = float(difficulty) * self.max_chicane_amp
        return build_oval_centerline(
            half_straight=self.half_straight,
            turn_radius=self.turn_radius,
            chicane_amp=chicane,
            samples_per_segment=self.samples_per_segment,
        ) + center

    def spawn_origin_local(self) -> np.ndarray:
        center = np.array([0.5 * self.size[0], 0.5 * self.size[1]], dtype=np.float64)
        # Middle of the flat bottom straight, heading +X
        return np.array([center[0] - 0.3 * self.half_straight, center[1] - self.turn_radius, 0.0], dtype=np.float64)

    def function(
        self, difficulty: float, spec: mujoco.MjSpec, rng: np.random.Generator
    ) -> TerrainOutput:
        del rng
        body = spec.body("terrain")
        geometries: list[TerrainGeometry] = []

        for box in make_plane(body, self.size, 0.0, center_zero=False):
            geometries.append(TerrainGeometry(geom=box, color=_ROAD_RGBA))

        corridor_w = self.corridor_width_range[0] + float(difficulty) * (
            self.corridor_width_range[1] - self.corridor_width_range[0]
        )
        half_w = 0.5 * corridor_w

        centerline = self.centerline_local(difficulty)
        inner_wall = _offset_closed_polyline(centerline, +half_w)
        outer_wall = _offset_closed_polyline(centerline, -half_w)

        geometries.extend(_add_wall_loop(body, inner_wall, self.wall_height, self.wall_thickness, _WALL_RGBA))
        geometries.extend(_add_wall_loop(body, outer_wall, self.wall_height, self.wall_thickness, _WALL_RGBA))

        return TerrainOutput(origin=self.spawn_origin_local(), geometries=geometries)


@dataclass(kw_only=True)
class HomeTrackTerrainCfg(SubTerrainCfg):
    """Real2Sim fence-wrapped home track (layout-v2.json + mat.png) at 1:1 SI scale."""

    layout_path: str = str(_HOME_ASSETS_DIR / "layout-v2.json")
    mat_texture_path: str = str(_HOME_ASSETS_DIR / "mat.png")
    mat_mesh_path: str = str(_HOME_ASSETS_DIR / "mat_quad.obj")
    mat_offset: tuple[float, float] = (0.75, 0.75)
    # Inset inner fence ring inside the island yellow corner curves so the
    # curved yellow borders remain clearly visible outside the interior fences.
    inner_barrier_bounds: tuple[float, float, float, float] = (0.63, 0.63, 2.57, 2.17)
    inner_edge_margin: float = 0.15
    corridor_width_range: tuple[float, float] = (0.58, 0.58)
    wall_thickness: float = 0.015

    def _layout(self) -> dict:
        return _load_home_layout(self.layout_path)

    def _partition_panels(self) -> tuple[list[dict], list[dict], tuple[float, float, float, float]]:
        layout = self._layout()
        w = float(layout["mat"]["width"])
        l = float(layout["mat"]["length"])
        m = self.inner_edge_margin

        def is_inside(x: float, y: float) -> bool:
            return m < x < (w - m) and m < y < (l - m)

        inner_raw: list[dict] = []
        outer: list[dict] = []
        for p in layout.get("fence_panels", []):
            x1, y1, x2, y2 = float(p["x1"]), float(p["y1"]), float(p["x2"]), float(p["y2"])
            if is_inside(x1, y1) and is_inside(x2, y2):
                inner_raw.append(dict(p))
            else:
                outer.append(dict(p))

        if not inner_raw:
            return outer, [], (0.025, 0.05, 3.175, 2.75)

        ib_x0 = min(min(float(p["x1"]), float(p["x2"])) for p in inner_raw)
        ib_x1 = max(max(float(p["x1"]), float(p["x2"])) for p in inner_raw)
        ib_y0 = min(min(float(p["y1"]), float(p["y2"])) for p in inner_raw)
        ib_y1 = max(max(float(p["y1"]), float(p["y2"])) for p in inner_raw)
        tx0, ty0, tx1, ty1 = self.inner_barrier_bounds
        inner_mapped: list[dict] = []
        for p in inner_raw:
            q = dict(p)
            q["x1"] = tx0 + (float(p["x1"]) - ib_x0) * (tx1 - tx0) / max(ib_x1 - ib_x0, 1e-6)
            q["x2"] = tx0 + (float(p["x2"]) - ib_x0) * (tx1 - tx0) / max(ib_x1 - ib_x0, 1e-6)
            q["y1"] = ty0 + (float(p["y1"]) - ib_y0) * (ty1 - ty0) / max(ib_y1 - ib_y0, 1e-6)
            q["y2"] = ty0 + (float(p["y2"]) - ib_y0) * (ty1 - ty0) / max(ib_y1 - ib_y0, 1e-6)
            inner_mapped.append(q)

        ob_x0 = min(min(float(p["x1"]), float(p["x2"])) for p in outer)
        ob_x1 = max(max(float(p["x1"]), float(p["x2"])) for p in outer)
        ob_y0 = min(min(float(p["y1"]), float(p["y2"])) for p in outer)
        ob_y1 = max(max(float(p["y1"]), float(p["y2"])) for p in outer)
        return outer, inner_mapped, (ob_x0, ob_y0, ob_x1, ob_y1)

    def centerline_local(self, difficulty: float = 0.0) -> np.ndarray:
        del difficulty
        _, _, (ob_x0, ob_y0, ob_x1, ob_y1) = self._partition_panels()
        ib_x0, ib_y0, ib_x1, ib_y1 = self.inner_barrier_bounds
        x_l = 0.5 * (ob_x0 + ib_x0)
        x_r = 0.5 * (ob_x1 + ib_x1)
        y_b = 0.5 * (ob_y0 + ib_y0)
        y_t = 0.5 * (ob_y1 + ib_y1)

        # Clockwise loop (matching layout-v2.json): left straight +Y -> top +X -> right -Y -> bottom -X
        arc_segs = 10
        raw_pts: list[np.ndarray] = []

        def add_arc(cx: float, cy: float, rx: float, ry: float, from_deg: float, to_deg: float) -> None:
            for s in range(arc_segs + 1):
                a = math.radians(from_deg + (to_deg - from_deg) * (s / arc_segs))
                raw_pts.append(np.array([cx + rx * math.cos(a), cy + ry * math.sin(a)], dtype=np.float64))

        add_arc(ib_x0, ib_y0, ib_x0 - x_l, ib_y0 - y_b, 270.0, 180.0)
        add_arc(ib_x0, ib_y1, ib_x0 - x_l, y_t - ib_y1, 180.0, 90.0)
        add_arc(ib_x1, ib_y1, x_r - ib_x1, y_t - ib_y1, 90.0, 0.0)
        add_arc(ib_x1, ib_y0, x_r - ib_x1, ib_y0 - y_b, 0.0, -90.0)

        raw = np.stack(raw_pts, axis=0)
        # Resample closed polyline densely (~0.04 m spacing) so nearest-vertex queries
        # match true lateral distance along long straight segments.
        dense: list[np.ndarray] = []
        n = len(raw)
        for i in range(n):
            p0 = raw[i]
            p1 = raw[(i + 1) % n]
            seg_len = float(np.linalg.norm(p1 - p0))
            if seg_len < 1e-5:
                continue
            steps = max(1, int(math.ceil(seg_len / 0.04)))
            for s in range(steps):
                dense.append(p0 + (s / steps) * (p1 - p0))
        return np.stack(dense, axis=0) + np.array(self.mat_offset, dtype=np.float64)

    def spawn_origin_local(self) -> np.ndarray:
        layout = self._layout()
        start = layout["start"]
        _, _, (ob_x0, _, _, _) = self._partition_panels()
        x_l = 0.5 * (ob_x0 + self.inner_barrier_bounds[0])
        return np.array(
            [x_l + self.mat_offset[0], float(start["y"]) + self.mat_offset[1], 0.0],
            dtype=np.float64,
        )

    def function(
        self, difficulty: float, spec: mujoco.MjSpec, rng: np.random.Generator
    ) -> TerrainOutput:
        del difficulty, rng
        body = spec.body("terrain")
        geometries: list[TerrainGeometry] = []
        ox, oy = self.mat_offset

        # Floor box covering the entire patch (wood-tan surround around the 3.20 x 2.80 m mat).
        for box in make_plane(body, self.size, 0.0, center_zero=False):
            geometries.append(TerrainGeometry(geom=box, color=_HOME_FLOOR_RGBA))

        # Printed home-track mat quad (visual only; wheel contact uses the flat floor box).
        if not any(t.type == mujoco.mjtTexture.mjTEXTURE_SKYBOX for t in spec.textures):
            spec.add_texture(
                name="home_skybox",
                type=mujoco.mjtTexture.mjTEXTURE_SKYBOX,
                builtin=mujoco.mjtBuiltin.mjBUILTIN_GRADIENT,
                rgb1=(0.82, 0.85, 0.89),
                rgb2=(0.68, 0.72, 0.78),
                width=256,
                height=256,
            )
        if not any(m.name == "home_mat_mesh" for m in spec.meshes):
            spec.add_texture(
                name="home_mat_tex",
                type=mujoco.mjtTexture.mjTEXTURE_2D,
                file=self.mat_texture_path,
            )
            mat = spec.add_material(name="home_mat_mat")
            mat.textures[mujoco.mjtTextureRole.mjTEXROLE_RGB.value] = "home_mat_tex"
            spec.add_mesh(name="home_mat_mesh", file=self.mat_mesh_path)

        mat_geom = body.add_geom(
            name=f"home_mat_{next(_WALL_SEQ)}",
            type=mujoco.mjtGeom.mjGEOM_MESH,
            meshname="home_mat_mesh",
            material="home_mat_mat",
            pos=(ox, oy, 0.0),
            contype=0,
            conaffinity=0,
            group=1,
        )
        geometries.append(TerrainGeometry(geom=mat_geom, color=None))

        # Modular fence panels (group=0 so lidar and bumper contacts hit them) + dark posts (group=1).
        outer, inner, _ = self._partition_panels()
        posts: dict[tuple[float, float], float] = {}
        for panel in [*outer, *inner]:
            x1, y1 = float(panel["x1"]) + ox, float(panel["y1"]) + oy
            x2, y2 = float(panel["x2"]) + ox, float(panel["y2"]) + oy
            h = float(panel.get("height", 0.35))
            dx, dy = x2 - x1, y2 - y1
            length = math.hypot(dx, dy)
            if length < 1e-4:
                continue
            yaw = math.atan2(dy, dx)
            half_yaw = 0.5 * yaw
            geom = body.add_geom(
                name=f"fence_panel_{next(_WALL_SEQ)}",
                type=mujoco.mjtGeom.mjGEOM_BOX,
                size=(0.5 * length, 0.5 * self.wall_thickness, 0.5 * h),
                pos=(0.5 * (x1 + x2), 0.5 * (y1 + y2), 0.5 * h),
                quat=(math.cos(half_yaw), 0.0, 0.0, math.sin(half_yaw)),
            )
            geometries.append(TerrainGeometry(geom=geom, color=_FENCE_PANEL_RGBA))
            posts[(round(x1, 3), round(y1, 3))] = max(posts.get((round(x1, 3), round(y1, 3)), 0.0), h)
            posts[(round(x2, 3), round(y2, 3))] = max(posts.get((round(x2, 3), round(y2, 3)), 0.0), h)

        for (px, py), ph in posts.items():
            post_h = ph + 0.02
            post_geom = body.add_geom(
                name=f"fence_post_{next(_WALL_SEQ)}",
                type=mujoco.mjtGeom.mjGEOM_BOX,
                size=(0.009, 0.009, 0.5 * post_h),
                pos=(px, py, 0.5 * post_h),
                contype=0,
                conaffinity=0,
                group=1,
            )
            geometries.append(TerrainGeometry(geom=post_geom, color=_FENCE_POST_RGBA))
            cap_geom = body.add_geom(
                name=f"fence_cap_{next(_WALL_SEQ)}",
                type=mujoco.mjtGeom.mjGEOM_BOX,
                size=(0.012, 0.012, 0.011),
                pos=(px, py, post_h),
                contype=0,
                conaffinity=0,
                group=1,
            )
            geometries.append(TerrainGeometry(geom=cap_geom, color=_FENCE_POST_RGBA))

        return TerrainOutput(origin=self.spawn_origin_local(), geometries=geometries)
