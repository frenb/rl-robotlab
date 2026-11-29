"""Registers {{display_name}}'s mjlab tasks: {{rough_task}} and {{flat_task}}.
Import this package (MJLAB_REGISTER / the worker's register_modules) before
loading them. Written by the author-task skill."""
from mjlab.tasks.registry import register_mjlab_task
from mjlab.tasks.velocity.rl import VelocityOnPolicyRunner

from .env_cfgs import flat_env_cfg, rough_env_cfg
from .rl_cfg import ppo_runner_cfg

register_mjlab_task(
    task_id="{{rough_task}}",
    env_cfg=rough_env_cfg(),
    play_env_cfg=rough_env_cfg(play=True),
    rl_cfg=ppo_runner_cfg(),
    runner_cls=VelocityOnPolicyRunner,
)

register_mjlab_task(
    task_id="{{flat_task}}",
    env_cfg=flat_env_cfg(),
    play_env_cfg=flat_env_cfg(play=True),
    rl_cfg=ppo_runner_cfg(),
    runner_cls=VelocityOnPolicyRunner,
)
