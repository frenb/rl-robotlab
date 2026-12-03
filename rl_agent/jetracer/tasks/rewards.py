"""Reward functions and track centerline queries for JetRacer track driving."""
from __future__ import annotations

import math
from typing import TYPE_CHECKING

import numpy as np
import torch

from mjlab.entity import Entity
from mjlab.sensor import RayCastSensor
from mjlab.utils.lab_api.math import quat_apply

from .track_terrain import HomeTrackTerrainCfg, TrackLoopTerrainCfg, centerline_tangents

if TYPE_CHECKING:
    from mjlab.envs import ManagerBasedRlEnv


def _ensure_track_cache(env: ManagerBasedRlEnv) -> tuple[torch.Tensor, torch.Tensor, torch.Tensor]:
    """Build per-env world-frame centerline ``[B, P, 2]``, unit tangents ``[B, P, 2]``,
    and corridor half-width ``[B]``."""
    cache = getattr(env, "_jetracer_track_cache", None)
    if cache is not None:
        return cache

    terrain = env.scene.terrain
    assert terrain is not None and terrain.cfg.terrain_generator is not None
    gen_cfg = terrain.cfg.terrain_generator
    sub_cfgs = list(gen_cfg.sub_terrains.values())
    num_rows, num_cols = terrain.terrain_origins.shape[:2]

    origins_rc = terrain.terrain_origins  # [R, C, 3]
    pts_grid = []
    tang_grid = []
    halfw_grid = []
    lower, upper = gen_cfg.difficulty_range
    for r in range(num_rows):
        row_pts = []
        row_tang = []
        row_hw = []
        t = r / max(num_rows - 1, 1)
        diff = lower + (upper - lower) * t
        for c in range(num_cols):
            sub_cfg = sub_cfgs[c]
            assert isinstance(sub_cfg, (TrackLoopTerrainCfg, HomeTrackTerrainCfg))
            local_pts = sub_cfg.centerline_local(diff)
            local_origin = sub_cfg.spawn_origin_local()[:2]
            rel_pts = local_pts - local_origin
            world_origin = origins_rc[r, c, :2].cpu().numpy()
            w_pts = rel_pts + world_origin
            corridor_w = sub_cfg.corridor_width_range[0] + float(diff) * (
                sub_cfg.corridor_width_range[1] - sub_cfg.corridor_width_range[0]
            )
            row_pts.append(w_pts)
            row_tang.append(centerline_tangents(w_pts))
            row_hw.append(0.5 * corridor_w)
        pts_grid.append(row_pts)
        tang_grid.append(row_tang)
        halfw_grid.append(row_hw)

    pts_t = torch.tensor(np.array(pts_grid), device=env.device, dtype=torch.float32)
    tang_t = torch.tensor(np.array(tang_grid), device=env.device, dtype=torch.float32)
    hw_t = torch.tensor(np.array(halfw_grid), device=env.device, dtype=torch.float32)
    env_pts = pts_t[terrain.terrain_levels, terrain.terrain_types]
    env_tang = tang_t[terrain.terrain_levels, terrain.terrain_types]
    env_hw = hw_t[terrain.terrain_levels, terrain.terrain_types]
    cache = (env_pts, env_tang, env_hw)
    setattr(env, "_jetracer_track_cache", cache)
    return cache


def _nearest_centerline(env: ManagerBasedRlEnv) -> tuple[torch.Tensor, torch.Tensor, torch.Tensor]:
    """Return ``(nearest_tangent [B, 2], lateral_dist [B], corridor_half_w [B])``."""
    env_pts, env_tang, env_hw = _ensure_track_cache(env)
    robot: Entity = env.scene["robot"]
    pos_xy = robot.data.root_link_pos_w[:, :2]
    diff = env_pts - pos_xy.unsqueeze(1)
    dist_sq = (diff * diff).sum(dim=-1)
    idx = dist_sq.argmin(dim=-1)
    batch = torch.arange(env.num_envs, device=env.device)
    tang = env_tang[batch, idx]
    lat_dist = torch.sqrt(dist_sq[batch, idx].clamp(min=0.0))
    return tang, lat_dist, env_hw


def track_progress_vel(env: ManagerBasedRlEnv, target_speed: float = 1.5) -> torch.Tensor:
    """Reward forward velocity projected onto the track centerline tangent (capped)."""
    robot: Entity = env.scene["robot"]
    tang, _, _ = _nearest_centerline(env)
    vel_xy = robot.data.root_link_lin_vel_w[:, :2]
    v_along = (vel_xy * tang).sum(dim=-1)
    return torch.clamp(v_along, min=-0.5, max=target_speed) / max(target_speed, 1e-3)


def track_heading_alignment(env: ManagerBasedRlEnv) -> torch.Tensor:
    """Cosine alignment of car +X axis with the track centerline tangent in [0, 1]."""
    robot: Entity = env.scene["robot"]
    tang, _, _ = _nearest_centerline(env)
    x_unit = torch.tensor([1.0, 0.0, 0.0], device=env.device).expand(env.num_envs, 3)
    fwd_w = quat_apply(robot.data.root_link_quat_w, x_unit)[:, :2]
    fwd_w = fwd_w / fwd_w.norm(dim=-1, keepdim=True).clamp(min=1e-6)
    cos_err = (fwd_w * tang).sum(dim=-1)
    return torch.clamp(cos_err, min=0.0)


def centerline_offset_l2(env: ManagerBasedRlEnv) -> torch.Tensor:
    """Squared lateral distance from track centerline."""
    _, lat_dist, _ = _nearest_centerline(env)
    return lat_dist * lat_dist


def wall_clearance_penalty(
    env: ManagerBasedRlEnv, sensor_name: str = "lidar", margin_m: float = 0.22
) -> torch.Tensor:
    """Smooth penalty when the nearest lidar ray is closer than ``margin_m``."""
    sensor: RayCastSensor = env.scene[sensor_name]
    dist = sensor.data.distances
    valid = torch.where(dist < 0, torch.full_like(dist, sensor.cfg.max_distance), dist)
    min_d = valid.min(dim=-1).values
    return torch.clamp(margin_m - min_d, min=0.0) / max(margin_m, 1e-3)
