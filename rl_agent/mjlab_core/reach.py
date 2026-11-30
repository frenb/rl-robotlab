"""Reaching: move an end-effector site to a sampled target position.

mjlab ships manipulation tasks that need a gripper and an object (lift cube);
any arm can reach. Used by the author-task skill's arm_reach template:

- ``ReachCommandCfg``: samples a target in a box (``center`` +/-
  ``half_extent``, in the robot base frame) every ``resampling_time_range``
  seconds; metrics ``position_error`` and ``at_goal``.
- ``ee_to_target``: target minus end-effector position, in the base frame.
- ``reach_reward``: ``exp(-(distance / std)^2)``.
"""
from __future__ import annotations

from dataclasses import dataclass, field
from typing import TYPE_CHECKING

import torch

from mjlab.managers.command_manager import CommandTerm, CommandTermCfg
from mjlab.utils.lab_api.math import quat_apply, quat_inv, sample_uniform

if TYPE_CHECKING:
    from mjlab.envs.manager_based_rl_env import ManagerBasedRlEnv
    from mjlab.viewer.debug_visualizer import DebugVisualizer


class ReachCommand(CommandTerm):
    cfg: ReachCommandCfg

    def __init__(self, cfg: ReachCommandCfg, env: ManagerBasedRlEnv):
        super().__init__(cfg, env)
        self.robot = env.scene[cfg.entity_name]
        self.site_id = self.robot.find_sites(cfg.site_name)[0][0]
        self.target_pos = torch.zeros(self.num_envs, 3, device=self.device)
        self._lo = torch.tensor([c - h for c, h in zip(cfg.center, cfg.half_extent)], device=self.device)
        self._hi = torch.tensor([c + h for c, h in zip(cfg.center, cfg.half_extent)], device=self.device)
        self.metrics["position_error"] = torch.zeros(self.num_envs, device=self.device)
        self.metrics["at_goal"] = torch.zeros(self.num_envs, device=self.device)

    @property
    def command(self) -> torch.Tensor:
        return self.target_pos

    def ee_pos_w(self) -> torch.Tensor:
        return self.robot.data.site_pos_w[:, self.site_id]

    def _update_metrics(self) -> None:
        error = torch.norm(self.target_pos - self.ee_pos_w(), dim=-1)
        self.metrics["position_error"] = error
        self.metrics["at_goal"] = (error < self.cfg.success_threshold).float()

    def _resample_command(self, env_ids: torch.Tensor) -> None:
        local = sample_uniform(self._lo, self._hi, (len(env_ids), 3), device=self.device)
        base_pos = self.robot.data.root_link_pos_w[env_ids]
        base_quat = self.robot.data.root_link_quat_w[env_ids]
        self.target_pos[env_ids] = base_pos + quat_apply(base_quat, local)

    def _update_command(self, env_ids: torch.Tensor | None = None) -> None:
        del env_ids

    def _debug_vis_impl(self, visualizer: DebugVisualizer) -> None:
        for batch in visualizer.get_env_indices(self.num_envs) or ():
            visualizer.add_sphere(center=self.target_pos[batch].cpu().numpy(), radius=0.02,
                                  color=self.cfg.target_color, label=f"reach_target_{batch}")


@dataclass(kw_only=True)
class ReachCommandCfg(CommandTermCfg):
    entity_name: str = "robot"
    site_name: str
    center: tuple[float, float, float]
    half_extent: tuple[float, float, float]
    success_threshold: float = 0.03
    target_color: tuple[float, float, float, float] = (1.0, 0.5, 0.0, 0.5)
    resampling_time_range: tuple[float, float] = (4.0, 6.0)
    debug_vis: bool = field(default=True)

    def build(self, env: ManagerBasedRlEnv) -> ReachCommand:
        return ReachCommand(self, env)


def _error_b(env: ManagerBasedRlEnv, command_name: str) -> torch.Tensor:
    term: ReachCommand = env.command_manager.get_term(command_name)
    error_w = term.target_pos - term.ee_pos_w()
    return quat_apply(quat_inv(term.robot.data.root_link_quat_w), error_w)


def ee_to_target(env: ManagerBasedRlEnv, command_name: str = "reach") -> torch.Tensor:
    return _error_b(env, command_name)


def reach_reward(env: ManagerBasedRlEnv, std: float, command_name: str = "reach") -> torch.Tensor:
    distance = torch.norm(_error_b(env, command_name), dim=-1)
    return torch.exp(-((distance / std) ** 2))
