"""Registers the Unitree G1 HumanoidBench stairs task.

Import this package (MJLAB_REGISTER / the worker's register_modules) before
loading Mjlab-Stairs-Flat-Unitree-G1. mjlab's own G1 velocity and tracking
tasks stay registered by mjlab.tasks.
"""
from mjlab.tasks.registry import register_mjlab_task
from mjlab.tasks.velocity.rl import VelocityOnPolicyRunner

from .constants import TASK_ID
from .env_cfgs import stairs_env_cfg
from .rl_cfg import ppo_runner_cfg

register_mjlab_task(
    task_id=TASK_ID,
    env_cfg=stairs_env_cfg(),
    play_env_cfg=stairs_env_cfg(play=True),
    rl_cfg=ppo_runner_cfg(),
    runner_cls=VelocityOnPolicyRunner,
)
