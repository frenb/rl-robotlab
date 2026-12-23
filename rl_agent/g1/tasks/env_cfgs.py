"""Unitree G1 HumanoidBench stairs task.

Starts from mjlab's G1 rough velocity config so the actor keeps the terrain
height scan, then replaces the generated rough ground with the HumanoidBench
stairs lane. The command is a 1 m/s walk along the lane.
"""
from mjlab.envs import ManagerBasedRlEnvCfg
from mjlab.tasks.velocity.config.g1.env_cfgs import unitree_g1_rough_env_cfg
from mjlab.tasks.velocity.mdp import UniformVelocityCommandCfg
from mjlab.terrains import TerrainEntityCfg, TerrainGeneratorCfg

from . import constants as task
from .stairs_terrain import HumanoidBenchStairsTerrainCfg, PATCH_SIZE


def stairs_env_cfg(play: bool = False) -> ManagerBasedRlEnvCfg:
    cfg = unitree_g1_rough_env_cfg(play=play)

    cfg.sim.nconmax = 200
    cfg.sim.contact_sensor_maxmatch = 200
    cfg.sim.mujoco.ccd_iterations = 200

    cfg.scene.terrain = TerrainEntityCfg(
        terrain_type="generator",
        terrain_generator=TerrainGeneratorCfg(
            seed=42,
            curriculum=False,
            size=PATCH_SIZE,
            border_width=1.0,
            num_rows=1,
            num_cols=1,
            color_scheme="height",
            sub_terrains={"stairs": HumanoidBenchStairsTerrainCfg(proportion=1.0)},
        ),
        max_init_terrain_level=0,
    )
    cfg.scene.extent = 8.0
    cfg.episode_length_s = task.EPISODE_S

    twist = cfg.commands["twist"]
    assert isinstance(twist, UniformVelocityCommandCfg)
    twist.heading_command = False
    twist.rel_standing_envs = 0.0
    twist.rel_heading_envs = 0.0
    twist.rel_forward_envs = 1.0
    twist.ranges.lin_vel_x = (task.WALK_SPEED, task.WALK_SPEED)
    twist.ranges.lin_vel_y = (0.0, 0.0)
    twist.ranges.ang_vel_z = (0.0, 0.0)
    twist.ranges.heading = None

    # Spawn faces +X, just before the first 0.18 m step. A full yaw reset would
    # walk the robot into the lane walls.
    cfg.events["reset_base"].params["pose_range"] = {
        "x": (-0.10, 0.15),
        "y": (-0.25, 0.25),
        "z": (0.01, 0.05),
        "yaw": (-0.08, 0.08),
    }

    # End the episode as a time-out before the far end of the floor. The 1 m
    # border isn't walkable, so with mjlab's 0.3 m margin a robot that walked the
    # whole lane stepped off the 32 m patch and fell (fell_over) 0.4 m before the
    # bounds check: run 6b1f5ca6 model_5100 "fell" in 128/128 episodes, all at
    # 28.3 m from spawn. 1.5 m stops it 27.5 m from spawn, ~0.5 m before the
    # edge; sideways the limit (6.5 m) stays outside the walls (5.05 m).
    # (The play config has no such term.)
    if "out_of_terrain_bounds" in cfg.terminations:
        cfg.terminations["out_of_terrain_bounds"].params["margin"] = 1.5

    cfg.curriculum.pop("terrain_levels", None)
    cfg.curriculum.pop("command_vel", None)
    if play:
        cfg.curriculum = {}
        cfg.episode_length_s = int(1e9)
    return cfg
