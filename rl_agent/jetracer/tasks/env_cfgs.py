"""JetRacer track-driving task configurations for mjlab."""
from __future__ import annotations

import math

from mjlab.envs import ManagerBasedRlEnvCfg
from mjlab.envs import mdp as envs_mdp
from mjlab.managers import (
    EventTermCfg,
    ObservationGroupCfg,
    ObservationTermCfg,
    RewardTermCfg,
    SceneEntityCfg,
    TerminationTermCfg,
)
from mjlab.scene import SceneCfg
from mjlab.sensor import ContactMatch, ContactSensorCfg, ObjRef, RayCastSensorCfg
from mjlab.sim import MujocoCfg, SimulationCfg
from mjlab.tasks.velocity import mdp as vel_mdp
from mjlab.terrains import TerrainEntityCfg, TerrainGeneratorCfg
from mjlab.utils.noise import UniformNoiseCfg as Unoise
from mjlab.viewer import ViewerConfig

from . import constants as robot
from . import mdp
from .track_terrain import HomeTrackTerrainCfg, TrackLoopTerrainCfg


def _make_terrain_cfg(max_chicane_amp: float, corridor_width_range: tuple[float, float]) -> TerrainEntityCfg:
    return TerrainEntityCfg(
        terrain_type="generator",
        terrain_generator=TerrainGeneratorCfg(
            seed=42,
            curriculum=True,
            size=(12.0, 8.0),
            border_width=1.0,
            border_height=0.5,
            num_rows=4,
            num_cols=1,
            color_scheme="height",
            sub_terrains={
                "track": TrackLoopTerrainCfg(
                    proportion=1.0,
                    corridor_width_range=corridor_width_range,
                    half_straight=2.6,
                    turn_radius=1.6,
                    max_chicane_amp=max_chicane_amp,
                )
            },
        ),
    )


def _base_env_cfg(
    *,
    max_chicane_amp: float,
    corridor_width_range: tuple[float, float],
    play: bool = False,
) -> ManagerBasedRlEnvCfg:
    lidar = RayCastSensorCfg(
        name="lidar",
        frame=ObjRef(type="body", name=robot.LIDAR_BODY, entity="robot"),
        ray_alignment="yaw",
        pattern=mdp.Lidar2DPatternCfg(),
        max_distance=10.0,
        exclude_parent_body=True,
        include_geom_groups=(0,),
        debug_vis=False,
    )

    wall_contact = ContactSensorCfg(
        name="wall_contact",
        primary=ContactMatch(mode="geom", entity="robot", pattern=robot.BODY_COLLISIONS),
        secondary=ContactMatch(mode="body", pattern="terrain"),
        fields=("found", "force"),
        reduce="none",
        num_slots=1,
        history_length=2,
    )

    def noise(mag: float):
        return None if play else Unoise(n_min=-mag, n_max=mag)

    actor_terms = {
        "speed": ObservationTermCfg(func=mdp.car_speed, noise=noise(0.05)),
        "sideslip": ObservationTermCfg(func=mdp.car_sideslip, noise=noise(0.02)),
        "yaw_rate": ObservationTermCfg(func=mdp.car_yaw_rate, noise=noise(0.05)),
        "lidar": ObservationTermCfg(
            func=mdp.lidar_scan,
            params={"sensor_name": "lidar"},
            noise=noise(0.01),
        ),
        "actions": ObservationTermCfg(func=envs_mdp.last_action),
    }

    cfg = ManagerBasedRlEnvCfg(
        scene=SceneCfg(
            terrain=_make_terrain_cfg(max_chicane_amp, corridor_width_range),
            entities={"robot": robot.get_robot_cfg()},
            sensors=(lidar, wall_contact),
            num_envs=1,
            extent=6.0,
        ),
        observations={
            "actor": ObservationGroupCfg(actor_terms, enable_corruption=not play),
            "critic": ObservationGroupCfg({**actor_terms}, enable_corruption=False),
        },
        actions={
            "throttle": mdp.SharedDriveActionCfg(
                entity_name="robot",
                actuator_names=robot.DRIVE_JOINTS,
                scale=50.0,
                offset=0.0,
                clip=(-10.0, 50.0),
            ),
            "steer": mdp.SharedSteerActionCfg(
                entity_name="robot",
                actuator_names=robot.STEER_JOINTS,
                scale=robot.MAX_STEER_RAD,
                offset=0.0,
                clip=(-robot.MAX_STEER_RAD, robot.MAX_STEER_RAD),
            ),
        },
        events={
            "reset_base": EventTermCfg(
                func=envs_mdp.reset_root_state_uniform,
                mode="reset",
                params={
                    "pose_range": {"x": (-0.15, 0.15), "y": (-0.15, 0.15), "yaw": (-0.15, 0.15)},
                    "velocity_range": {},
                },
            ),
            "reset_robot_joints": EventTermCfg(
                func=envs_mdp.reset_joints_by_offset,
                mode="reset",
                params={
                    "position_range": (0.0, 0.0),
                    "velocity_range": (0.0, 0.0),
                    "asset_cfg": SceneEntityCfg("robot", joint_names=(".*",)),
                },
            ),
        },
        rewards={
            "track_progress": RewardTermCfg(
                func=mdp.track_progress_vel,
                weight=2.0,
                params={"target_speed": 1.5},
            ),
            "heading_alignment": RewardTermCfg(func=mdp.track_heading_alignment, weight=0.4),
            "centerline_offset": RewardTermCfg(func=mdp.centerline_offset_l2, weight=-0.8),
            "wall_clearance": RewardTermCfg(
                func=mdp.wall_clearance_penalty,
                weight=-1.5,
                params={"sensor_name": "lidar", "margin_m": 0.22},
            ),
            "action_rate_l2": RewardTermCfg(func=envs_mdp.action_rate_l2, weight=-0.05),
            "termination_penalty": RewardTermCfg(func=envs_mdp.is_terminated, weight=-10.0),
        },
        terminations={
            "time_out": TerminationTermCfg(func=envs_mdp.time_out, time_out=True),
            "wall_crash": TerminationTermCfg(
                func=vel_mdp.illegal_contact,
                params={"sensor_name": "wall_contact", "force_threshold": 0.5},
            ),
            "track_boundary": TerminationTermCfg(
                func=mdp.track_boundary_crash,
                params={"car_margin_m": 0.09},
            ),
            "fell_over": TerminationTermCfg(
                func=envs_mdp.bad_orientation,
                params={"limit_angle": math.radians(60.0)},
            ),
        },
        viewer=ViewerConfig(
            origin_type=ViewerConfig.OriginType.ASSET_BODY,
            entity_name="robot",
            body_name=robot.BASE_BODY,
            distance=1.2,
            elevation=-25.0,
            azimuth=180.0,
        ),
        sim=SimulationCfg(
            nconmax=64,
            njmax=300,
            mujoco=MujocoCfg(timestep=0.005, iterations=10, ls_iterations=20),
        ),
        decimation=4,  # 50 Hz control (dt = 0.02 s)
        episode_length_s=20.0,
    )

    if play:
        cfg.episode_length_s = int(1e9)
        cfg.events["randomize_terrain"] = EventTermCfg(
            func=envs_mdp.randomize_terrain, mode="reset", params={}
        )
    return cfg


def oval_env_cfg(play: bool = False) -> ManagerBasedRlEnvCfg:
    return _base_env_cfg(max_chicane_amp=0.0, corridor_width_range=(1.20, 0.90), play=play)


def chicane_env_cfg(play: bool = False) -> ManagerBasedRlEnvCfg:
    return _base_env_cfg(max_chicane_amp=0.55, corridor_width_range=(1.10, 0.80), play=play)


def home_env_cfg(play: bool = False) -> ManagerBasedRlEnvCfg:
    cfg = _base_env_cfg(max_chicane_amp=0.0, corridor_width_range=(0.58, 0.58), play=play)
    cfg.scene.terrain = TerrainEntityCfg(
        terrain_type="generator",
        terrain_generator=TerrainGeneratorCfg(
            seed=42,
            curriculum=False,
            size=(4.70, 4.30),
            border_width=0.0,
            num_rows=1,
            num_cols=1,
            color_scheme="height",
            sub_terrains={"home": HomeTrackTerrainCfg(proportion=1.0)},
        ),
    )
    cfg.scene.extent = 4.0
    cfg.events["reset_base"].params["pose_range"] = {
        "x": (-0.06, 0.06),
        "y": (-0.08, 0.08),
        "yaw": (0.5 * math.pi - 0.10, 0.5 * math.pi + 0.10),
    }
    cfg.rewards["track_progress"].params["target_speed"] = 1.2
    cfg.rewards["wall_clearance"].params["margin_m"] = 0.14
    cfg.terminations["track_boundary"].params["car_margin_m"] = 0.095
    # ~7 car lengths follow camera matching Unity6.6 v4-followcam.
    cfg.viewer = ViewerConfig(
        origin_type=ViewerConfig.OriginType.ASSET_BODY,
        entity_name="robot",
        body_name=robot.BASE_BODY,
        distance=1.7,
        elevation=-45.0,
        azimuth=180.0,
    )
    return cfg


real2sim_fences_env_cfg = home_env_cfg
