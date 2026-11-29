"""{{display_name}} velocity tasks (rough and flat), following mjlab's Unitree
Go1 velocity configs with this robot's bodies, feet and collision geoms.
Written by the author-task skill."""
import math

from mjlab.envs import ManagerBasedRlEnvCfg
from mjlab.envs import mdp as envs_mdp
from mjlab.envs.mdp.actions import JointPositionActionCfg
from mjlab.managers import TerminationTermCfg
from mjlab.managers.event_manager import EventTermCfg
from mjlab.managers.reward_manager import RewardTermCfg
from mjlab.managers.scene_entity_config import SceneEntityCfg
from mjlab.sensor import (
    ContactMatch,
    ContactSensorCfg,
    ObjRef,
    RayCastSensorCfg,
    RingPatternCfg,
    TerrainHeightSensorCfg,
)
from mjlab.tasks.velocity import mdp
from mjlab.tasks.velocity.mdp import UniformVelocityCommandCfg
from mjlab.tasks.velocity.velocity_env_cfg import make_velocity_env_cfg

from . import constants as robot

_UPPER = "(" + "|".join(j.replace(".*", "") for j in robot.UPPER_JOINTS) + ")"
_LOWER = "(" + "|".join(j.replace(".*", "") for j in robot.LOWER_JOINTS) + ")"


def _touch_sensor(name, geoms):
    return ContactSensorCfg(
        name=name,
        primary=ContactMatch(mode="geom", entity="robot", pattern=geoms),
        secondary=ContactMatch(mode="body", pattern="terrain"),
        fields=("found", "force"),
        reduce="none",
        num_slots=1,
        history_length=4,
    )


def rough_env_cfg(play: bool = False) -> ManagerBasedRlEnvCfg:
    cfg = make_velocity_env_cfg()

    cfg.sim.mujoco.ccd_iterations = 500
    cfg.sim.mujoco.impratio = 10
    cfg.sim.mujoco.cone = "elliptic"
    cfg.sim.contact_sensor_maxmatch = 500

    cfg.scene.entities = {"robot": robot.get_robot_cfg()}

    for sensor in cfg.scene.sensors or ():
        if sensor.name == "terrain_scan":
            assert isinstance(sensor, RayCastSensorCfg) and isinstance(sensor.frame, ObjRef)
            sensor.frame.name = robot.BASE_BODY
        if sensor.name == "foot_height_scan":
            assert isinstance(sensor, TerrainHeightSensorCfg)
            sensor.frame = tuple(ObjRef(type="site", name=f, entity="robot") for f in robot.FEET)
            sensor.pattern = RingPatternCfg.single_ring(radius=0.04, num_samples=4)

    feet_ground_cfg = ContactSensorCfg(
        name="feet_ground_contact",
        primary=ContactMatch(mode="geom", pattern=robot.FOOT_GEOMS, entity="robot"),
        secondary=ContactMatch(mode="body", pattern="terrain"),
        fields=("found", "force"),
        reduce="netforce",
        num_slots=1,
        track_air_time=True,
    )
    self_collision_cfg = ContactSensorCfg(
        name="self_collision",
        primary=ContactMatch(mode="subtree", pattern=robot.BASE_BODY, entity="robot"),
        secondary=ContactMatch(mode="subtree", pattern=robot.BASE_BODY, entity="robot"),
        fields=("found", "force"),
        reduce="none",
        num_slots=1,
        history_length=4,
    )
    thigh_ground_cfg = _touch_sensor("thigh_ground_touch", robot.THIGH_GEOMS)
    # Skip touch sensors whose geom list is empty (e.g. no base collision, or
    # calf spheres renamed to feet by prepare_legged) — empty patterns crash build.
    extra_sensors = [feet_ground_cfg, self_collision_cfg, thigh_ground_cfg]
    collision_rewards = [("self_collisions", self_collision_cfg)]
    if robot.CALF_GEOMS:
        shank_ground_cfg = _touch_sensor("shank_ground_touch", robot.CALF_GEOMS)
        extra_sensors.append(shank_ground_cfg)
        collision_rewards.append(("shank_collision", shank_ground_cfg))
    if robot.BASE_GEOMS:
        base_ground_cfg = _touch_sensor("trunk_ground_touch", robot.BASE_GEOMS)
        extra_sensors.append(base_ground_cfg)
        collision_rewards.append(("trunk_head_collision", base_ground_cfg))
    cfg.scene.sensors = (cfg.scene.sensors or ()) + tuple(extra_sensors)

    if cfg.scene.terrain is not None and cfg.scene.terrain.terrain_generator is not None:
        cfg.scene.terrain.terrain_generator.curriculum = True

    joint_pos_action = cfg.actions["joint_pos"]
    assert isinstance(joint_pos_action, JointPositionActionCfg)
    joint_pos_action.scale = robot.ACTION_SCALE

    cfg.viewer.body_name = robot.BASE_BODY
    cfg.viewer.distance = 1.5
    cfg.viewer.elevation = -10.0

    # Per-axis foot friction for the feet's condim 6 contacts.
    del cfg.events["foot_friction"]
    for axis, name, extra in (
        (0, "foot_friction_slide", {"ranges": (0.3, 1.5)}),
        (1, "foot_friction_spin", {"distribution": "log_uniform", "ranges": (1e-4, 2e-2)}),
        (2, "foot_friction_roll", {"distribution": "log_uniform", "ranges": (1e-5, 5e-3)}),
    ):
        cfg.events[name] = EventTermCfg(
            mode="startup",
            func=envs_mdp.dr.geom_friction,
            params={"asset_cfg": SceneEntityCfg("robot", geom_names=robot.FOOT_GEOMS),
                    "operation": "abs", "axes": [axis], "shared_random": True, **extra},
        )
    cfg.events["base_com"].params["asset_cfg"].body_names = (robot.BASE_BODY,)

    cfg.rewards["pose"].params["std_standing"] = {rf".*{_UPPER}.*": 0.05, rf".*{_LOWER}.*": 0.1}
    cfg.rewards["pose"].params["std_walking"] = {rf".*{_UPPER}.*": 0.3, rf".*{_LOWER}.*": 0.6}
    cfg.rewards["pose"].params["std_running"] = {rf".*{_UPPER}.*": 0.3, rf".*{_LOWER}.*": 0.6}

    cfg.rewards["upright"].params["asset_cfg"].body_names = (robot.BASE_BODY,)
    cfg.rewards["upright"].params["terrain_sensor_names"] = ("terrain_scan",)
    cfg.rewards["body_ang_vel"].params["asset_cfg"].body_names = (robot.BASE_BODY,)
    for reward_name in ("foot_clearance", "foot_slip"):
        cfg.rewards[reward_name].params["asset_cfg"].site_names = tuple(robot.FEET)

    cfg.rewards["body_ang_vel"].weight = 0.0
    cfg.rewards["angular_momentum"].weight = 0.0
    cfg.rewards["air_time"].weight = 0.0

    for name, sensor in collision_rewards:
        cfg.rewards[name] = RewardTermCfg(func=mdp.self_collision_cost, weight=-0.1,
                                          params={"sensor_name": sensor.name})

    # Rough terrain tilts the robot a lot; out_of_terrain_bounds handles resets.
    cfg.terminations.pop("fell_over", None)
    cfg.terminations["illegal_contact"] = TerminationTermCfg(
        func=mdp.illegal_contact, params={"sensor_name": thigh_ground_cfg.name},
    )

    if play:
        cfg.episode_length_s = int(1e9)
        cfg.observations["actor"].enable_corruption = False
        cfg.events.pop("push_robot", None)
        cfg.terminations.pop("out_of_terrain_bounds", None)
        cfg.curriculum = {}
        cfg.events["randomize_terrain"] = EventTermCfg(func=envs_mdp.randomize_terrain, mode="reset", params={})
        if cfg.scene.terrain is not None and cfg.scene.terrain.terrain_generator is not None:
            gen = cfg.scene.terrain.terrain_generator
            gen.curriculum = False
            gen.num_cols = 5
            gen.num_rows = 5
            gen.border_width = 10.0

    return cfg


def flat_env_cfg(play: bool = False) -> ManagerBasedRlEnvCfg:
    cfg = rough_env_cfg(play=play)

    cfg.sim.njmax = 300
    cfg.sim.mujoco.ccd_iterations = 50
    cfg.sim.contact_sensor_maxmatch = 64
    cfg.sim.nconmax = None

    assert cfg.scene.terrain is not None
    cfg.scene.terrain.terrain_type = "plane"
    cfg.scene.terrain.terrain_generator = None

    drop = {"terrain_scan", "self_collision", "thigh_ground_touch", "shank_ground_touch", "trunk_ground_touch"}
    cfg.scene.sensors = tuple(s for s in (cfg.scene.sensors or ()) if s.name not in drop)
    del cfg.observations["actor"].terms["height_scan"]
    del cfg.observations["critic"].terms["height_scan"]
    cfg.rewards["upright"].params.pop("terrain_sensor_names", None)
    for key in ("self_collisions", "shank_collision", "trunk_head_collision"):
        cfg.rewards.pop(key, None)

    cfg.terminations.pop("illegal_contact", None)
    cfg.terminations.pop("out_of_terrain_bounds", None)
    cfg.terminations["fell_over"] = TerminationTermCfg(
        func=mdp.bad_orientation, params={"limit_angle": math.radians(70.0)},
    )
    cfg.curriculum.pop("terrain_levels", None)

    if play:
        twist_cmd = cfg.commands["twist"]
        assert isinstance(twist_cmd, UniformVelocityCommandCfg)
        twist_cmd.ranges.lin_vel_x = (-1.5, 2.0)
        twist_cmd.ranges.ang_vel_z = (-0.7, 0.7)

    return cfg
