"""{{display_name}} reach task: move the end-effector site to a target sampled
around its home position. Simulation and PPO settings follow mjlab's lift-cube
task; the command, observation and reward are mjlab_core.reach. Written by the
author-task skill."""
from mjlab.envs import ManagerBasedRlEnvCfg
from mjlab.envs.mdp.actions import JointPositionActionCfg
from mjlab.managers.event_manager import EventTermCfg
from mjlab.managers.observation_manager import ObservationGroupCfg, ObservationTermCfg
from mjlab.managers.reward_manager import RewardTermCfg
from mjlab.managers.scene_entity_config import SceneEntityCfg
from mjlab.managers.termination_manager import TerminationTermCfg
from mjlab.scene import SceneCfg
from mjlab.sim import MujocoCfg, SimulationCfg
from mjlab.tasks.velocity import mdp
from mjlab.terrains import TerrainEntityCfg
from mjlab.utils.noise import UniformNoiseCfg as Unoise
from mjlab.viewer import ViewerConfig

from . import constants as robot  # puts rl_agent/ on sys.path for mjlab_core
from mjlab_core import reach  # noqa: E402


def reach_env_cfg(play: bool = False) -> ManagerBasedRlEnvCfg:
    actor_terms = {
        "joint_pos": ObservationTermCfg(func=mdp.joint_pos_rel, noise=Unoise(n_min=-0.01, n_max=0.01)),
        "joint_vel": ObservationTermCfg(func=mdp.joint_vel_rel, noise=Unoise(n_min=-0.5, n_max=0.5)),
        "ee_to_target": ObservationTermCfg(func=reach.ee_to_target, noise=Unoise(n_min=-0.005, n_max=0.005)),
        "actions": ObservationTermCfg(func=mdp.last_action),
    }
    all_joints = SceneEntityCfg("robot", joint_names=(".*",))
    cfg = ManagerBasedRlEnvCfg(
        scene=SceneCfg(
            terrain=TerrainEntityCfg(terrain_type="plane"),
            num_envs=1,
            env_spacing=2.0,
            entities={"robot": robot.get_robot_cfg()},
        ),
        observations={
            "actor": ObservationGroupCfg(actor_terms, enable_corruption=not play),
            "critic": ObservationGroupCfg({**actor_terms}, enable_corruption=False),
        },
        actions={
            "joint_pos": JointPositionActionCfg(
                entity_name="robot", actuator_names=(".*",), scale=robot.ACTION_SCALE, use_default_offset=True,
            )
        },
        commands={
            "reach": reach.ReachCommandCfg(
                site_name=robot.EE_SITE,
                center=robot.REACH_CENTER,
                half_extent=robot.REACH_HALF_EXTENT,
                resampling_time_range=(4.0, 6.0),
            )
        },
        events={
            "reset_robot_joints": EventTermCfg(
                func=mdp.reset_joints_by_offset,
                mode="reset",
                params={"position_range": (-0.2, 0.2), "velocity_range": (0.0, 0.0), "asset_cfg": all_joints},
            ),
        },
        rewards={
            "reach": RewardTermCfg(func=reach.reach_reward, weight=1.0, params={"std": 0.3}),
            "reach_precise": RewardTermCfg(func=reach.reach_reward, weight=1.0, params={"std": 0.05}),
            "action_rate_l2": RewardTermCfg(func=mdp.action_rate_l2, weight=-0.01),
            "joint_vel_l2": RewardTermCfg(func=mdp.joint_vel_l2, weight=-1e-3, params={"asset_cfg": all_joints}),
            "joint_pos_limits": RewardTermCfg(func=mdp.joint_pos_limits, weight=-10.0,
                                              params={"asset_cfg": all_joints}),
        },
        terminations={"time_out": TerminationTermCfg(func=mdp.time_out, time_out=True)},
        viewer=ViewerConfig(
            origin_type=ViewerConfig.OriginType.ASSET_BODY,
            entity_name="robot",
            body_name=robot.BASE_BODY,
            distance=2.0,
            elevation=-20.0,
            azimuth=135.0,
        ),
        sim=SimulationCfg(
            nconmax=55,
            njmax=600,
            mujoco=MujocoCfg(timestep=0.005, iterations=10, ls_iterations=20),
        ),
        decimation=4,
        episode_length_s=12.0,
    )
    if play:
        cfg.episode_length_s = int(1e9)
    return cfg
