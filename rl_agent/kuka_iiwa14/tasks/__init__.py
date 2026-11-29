"""Registers KUKA LBR iiwa 14's mjlab task: Mjlab-Reach-Kuka-Iiwa14.
Import this package (MJLAB_REGISTER / the worker's register_modules) before
loading it. Written by the author-task skill."""
from mjlab.tasks.manipulation.rl import ManipulationOnPolicyRunner
from mjlab.tasks.registry import register_mjlab_task

from .env_cfgs import reach_env_cfg
from .rl_cfg import ppo_runner_cfg

register_mjlab_task(
    task_id="Mjlab-Reach-Kuka-Iiwa14",
    env_cfg=reach_env_cfg(),
    play_env_cfg=reach_env_cfg(play=True),
    rl_cfg=ppo_runner_cfg(),
    runner_cls=ManipulationOnPolicyRunner,
)
