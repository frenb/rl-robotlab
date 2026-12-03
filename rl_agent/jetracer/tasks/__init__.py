"""Registers JetRacer's mjlab track-driving tasks."""
from mjlab.rl.runner import MjlabOnPolicyRunner
from mjlab.tasks.registry import register_mjlab_task

from .env_cfgs import chicane_env_cfg, oval_env_cfg, real2sim_fences_env_cfg
from .rl_cfg import ppo_runner_cfg

register_mjlab_task(
    task_id="Mjlab-Real2SimFences-Flat-JetRacer",
    env_cfg=real2sim_fences_env_cfg(),
    play_env_cfg=real2sim_fences_env_cfg(play=True),
    rl_cfg=ppo_runner_cfg(),
    runner_cls=MjlabOnPolicyRunner,
)

register_mjlab_task(
    task_id="Mjlab-TrackOval-Flat-JetRacer",
    env_cfg=oval_env_cfg(),
    play_env_cfg=oval_env_cfg(play=True),
    rl_cfg=ppo_runner_cfg(),
    runner_cls=MjlabOnPolicyRunner,
)

register_mjlab_task(
    task_id="Mjlab-TrackChicane-Flat-JetRacer",
    env_cfg=chicane_env_cfg(),
    play_env_cfg=chicane_env_cfg(play=True),
    rl_cfg=ppo_runner_cfg(),
    runner_cls=MjlabOnPolicyRunner,
)
