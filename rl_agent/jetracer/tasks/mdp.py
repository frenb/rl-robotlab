"""Custom MDP components for JetRacer: 29-ray 2D lidar, shared throttle/steer
actions, centerline track geometry queries, observations, and dense rewards."""
from __future__ import annotations

from dataclasses import dataclass
import math
from typing import TYPE_CHECKING

import mujoco
import torch

from mjlab.entity import Entity
from mjlab.managers.action_manager import ActionTerm, ActionTermCfg
from mjlab.sensor import RayCastSensor

from .rewards import (
    _ensure_track_cache,
    _nearest_centerline,
    centerline_offset_l2,
    track_heading_alignment,
    track_progress_vel,
    wall_clearance_penalty,
)

if TYPE_CHECKING:
    from mjlab.envs import ManagerBasedRlEnv


# Exact 29 horizontal angles matching Unity CarController.cs (deg, left -> right).
LIDAR_ANGLES_DEG: tuple[float, ...] = (
    -90.0, -60.0, -30.0,
    -27.5, -25.0, -22.5, -20.0, -17.5, -15.0, -12.5, -10.0, -7.5, -5.0, -2.5,
    0.0,
    2.5, 5.0, 7.5, 10.0, 12.5, 15.0, 17.5, 20.0, 22.5, 25.0, 27.5,
    30.0, 60.0, 90.0,
)


@dataclass
class Lidar2DPatternCfg:
    """Horizontal 2D lidar ray pattern in the frame's XY plane (+X forward)."""

    angles_deg: tuple[float, ...] = LIDAR_ANGLES_DEG

    def generate_rays(
        self, mj_model: mujoco.MjModel | None, device: str
    ) -> tuple[torch.Tensor, torch.Tensor]:
        del mj_model
        # In MuJoCo (+X forward, +Y left), left = +yaw, right = -yaw.
        yaws = torch.tensor([-math.radians(a) for a in self.angles_deg], device=device, dtype=torch.float32)
        dirs = torch.stack([torch.cos(yaws), torch.sin(yaws), torch.zeros_like(yaws)], dim=-1)
        offsets = torch.zeros_like(dirs)
        return offsets, dirs


# ---------------------------------------------------------------------------
# 2-D Car Actions (1 throttle + 1 steer -> 2 joints each)
# ---------------------------------------------------------------------------

class _SharedJointAction(ActionTerm):
    """Broadcast a 1-D policy action to a group of symmetric joints."""

    _entity: Entity

    def __init__(self, cfg: _SharedJointActionCfg, env: ManagerBasedRlEnv):
        super().__init__(cfg=cfg, env=env)
        target_ids, target_names = self._entity.find_joints_by_actuator_names(cfg.actuator_names)
        if not target_ids:
            raise ValueError(f"No joints matched actuator_names={cfg.actuator_names!r}")
        self._target_ids = torch.tensor(target_ids, device=self.device, dtype=torch.long)
        self._target_names = target_names
        self._raw_actions = torch.zeros(self.num_envs, 1, device=self.device)
        self._processed = torch.zeros(self.num_envs, 1, device=self.device)

    @property
    def action_dim(self) -> int:
        return 1

    @property
    def raw_action(self) -> torch.Tensor:
        return self._raw_actions

    def process_actions(self, actions: torch.Tensor) -> None:
        self._raw_actions[:] = actions
        val = self._raw_actions * self.cfg.scale + self.cfg.offset
        if self.cfg.clip is not None:
            val = torch.clamp(val, min=self.cfg.clip[0], max=self.cfg.clip[1])
        self._processed[:] = val

    def reset(self, env_ids: torch.Tensor | slice | None = None) -> None:
        self._raw_actions[env_ids] = 0.0


@dataclass(kw_only=True)
class _SharedJointActionCfg(ActionTermCfg):
    actuator_names: tuple[str, ...]
    scale: float = 1.0
    offset: float = 0.0
    clip: tuple[float, float] | None = None


@dataclass(kw_only=True)
class SharedSteerActionCfg(_SharedJointActionCfg):
    def build(self, env: ManagerBasedRlEnv) -> SharedSteerAction:
        return SharedSteerAction(self, env)


class SharedSteerAction(_SharedJointAction):
    def apply_actions(self) -> None:
        targets = self._processed.expand(-1, len(self._target_ids))
        self._entity.set_joint_position_target(targets, joint_ids=self._target_ids)


@dataclass(kw_only=True)
class SharedDriveActionCfg(_SharedJointActionCfg):
    def build(self, env: ManagerBasedRlEnv) -> SharedDriveAction:
        return SharedDriveAction(self, env)


class SharedDriveAction(_SharedJointAction):
    def apply_actions(self) -> None:
        targets = self._processed.expand(-1, len(self._target_ids))
        self._entity.set_joint_velocity_target(targets, joint_ids=self._target_ids)


# ---------------------------------------------------------------------------
# Observations
# ---------------------------------------------------------------------------

def car_speed(env: ManagerBasedRlEnv) -> torch.Tensor:
    """Planar forward speed (m/s) in body frame, shape [B, 1]."""
    robot: Entity = env.scene["robot"]
    return robot.data.root_link_lin_vel_b[:, 0:1]


def car_sideslip(env: ManagerBasedRlEnv) -> torch.Tensor:
    """Normalized sideslip angle atan2(vy, vx) / pi in [-1, 1], shape [B, 1]."""
    robot: Entity = env.scene["robot"]
    v_b = robot.data.root_link_lin_vel_b
    speed_xy = torch.hypot(v_b[:, 0], v_b[:, 1])
    angle = torch.atan2(v_b[:, 1], v_b[:, 0].clamp(min=1e-3)) / math.pi
    return torch.where(speed_xy > 0.05, angle, torch.zeros_like(angle)).unsqueeze(-1)


def car_yaw_rate(env: ManagerBasedRlEnv) -> torch.Tensor:
    """Body-frame yaw rate (rad/s), shape [B, 1]."""
    robot: Entity = env.scene["robot"]
    return robot.data.root_link_ang_vel_b[:, 2:3]


def lidar_scan(env: ManagerBasedRlEnv, sensor_name: str = "lidar") -> torch.Tensor:
    """Normalized lidar distances in [0, 1], shape [B, 29]. Misses become 1.0."""
    sensor: RayCastSensor = env.scene[sensor_name]
    dist = sensor.data.distances
    max_d = sensor.cfg.max_distance
    filled = torch.where(dist < 0, torch.full_like(dist, max_d), dist)
    return (filled / max_d).clamp(0.0, 1.0)


def track_boundary_crash(env: ManagerBasedRlEnv, car_margin_m: float = 0.09) -> torch.Tensor:
    """Terminate when car center enters within ``car_margin_m`` of the track wall."""
    _, lat_dist, half_w = _nearest_centerline(env)
    return lat_dist >= (half_w - car_margin_m)


__all__ = [
    "LIDAR_ANGLES_DEG",
    "Lidar2DPatternCfg",
    "SharedDriveAction",
    "SharedDriveActionCfg",
    "SharedSteerAction",
    "SharedSteerActionCfg",
    "_ensure_track_cache",
    "_nearest_centerline",
    "car_sideslip",
    "car_speed",
    "car_yaw_rate",
    "centerline_offset_l2",
    "lidar_scan",
    "track_boundary_crash",
    "track_heading_alignment",
    "track_progress_vel",
    "wall_clearance_penalty",
]
