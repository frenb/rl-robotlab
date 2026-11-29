"""{{display_name}} for mjlab: the raw MJCF in assets/, prepared by
mjlab_core.mjcf_prep (biped feet), with position actuators per motor group, a
standing keyframe and collision settings. Written by the author-task skill."""
from pathlib import Path
import sys

import mujoco

_RL_AGENT = str(Path(__file__).resolve().parents[2])
if _RL_AGENT not in sys.path:
    sys.path.insert(0, _RL_AGENT)

from mjlab.actuator import BuiltinPositionActuatorCfg  # noqa: E402
from mjlab.entity import EntityArticulationInfoCfg, EntityCfg  # noqa: E402
from mjlab.utils.spec_config import CollisionCfg  # noqa: E402
from mjlab_core import mjcf_prep  # noqa: E402

XML = Path(__file__).resolve().parent / "assets" / "{{xml}}"
BASE_BODY = "{{base_body}}"
# Upright reward, angular-velocity penalty, COM randomization and the camera.
TORSO_BODY = "{{torso_body}}"
IMU_SITE = "{{imu_site}}"
# Foot name -> foot body. Every collision geom of the body is part of the foot
# (named <foot><n>_collision); the <foot> site sits at the middle of its sole.
FEET = {{feet}}

# Motor groups: joint-name regexes, torque limit (N·m), reflected inertia (kg·m²).
ACTUATOR_GROUPS = {{actuator_groups}}
# PD gains put each joint at this natural frequency (damping ratio 2).
NATURAL_HZ = {{natural_hz}}
DEFAULT_POSE = {{default_pose}}
# Pose reward tolerance (rad) per joint regex while walking; running is 1.5x.
POSE_STD_WALKING = {{pose_std_walking}}
# Read by mjlab_core/task_check.py: held joints can't keep a biped upright.
BALANCE = "dynamic"


def get_spec() -> mujoco.MjSpec:
    return mjcf_prep.prepare_biped(mjcf_prep.load_spec(XML), feet=FEET, base_body=BASE_BODY,
                                   imu_site=IMU_SITE)


def _actuator(group):
    stiffness, damping = mjcf_prep.pd_gains(group["armature"], NATURAL_HZ)
    return BuiltinPositionActuatorCfg(
        target_names_expr=tuple(group["joints"]), stiffness=stiffness, damping=damping,
        effort_limit=group["effort_limit"], armature=group["armature"],
    )


ACTUATORS = tuple(_actuator(g) for g in ACTUATOR_GROUPS)
ARTICULATION = EntityArticulationInfoCfg(actuators=ACTUATORS, soft_joint_pos_limit_factor=0.9)

_spec = get_spec()
FOOT_GEOMS = tuple(n for foot, body in FEET.items() for n in mjcf_prep.collision_geoms(_spec, (body,)))
INIT_HEIGHT = mjcf_prep.standing_height(_spec, DEFAULT_POSE, FOOT_GEOMS)
del _spec

INIT_STATE = EntityCfg.InitialStateCfg(
    pos=(0.0, 0.0, INIT_HEIGHT), joint_pos=DEFAULT_POSE, joint_vel={".*": 0.0},
)

FOOT_REGEX = "^(" + "|".join(FEET) + r")\d+_collision$"
_collision_regex = r".*_collision\d*"

# All collisions on, self collisions included; feet get condim 3 and friction.
FULL_COLLISION = CollisionCfg(
    geom_names_expr=(_collision_regex,),
    contype=1,
    conaffinity=1,
    condim={FOOT_REGEX: 3, _collision_regex: 1},
    priority={FOOT_REGEX: 1, ".*": 0},
    friction={FOOT_REGEX: (0.6,)},
)


def get_robot_cfg() -> EntityCfg:
    """A fresh EntityCfg each call, so task configs can't share mutations."""
    return EntityCfg(init_state=INIT_STATE, collisions=(FULL_COLLISION,), spec_fn=get_spec,
                     articulation=ARTICULATION)


ACTION_SCALE: dict[str, float] = {}
for _a in ACTUATORS:
    for _name in _a.target_names_expr:
        ACTION_SCALE[_name] = 0.25 * _a.effort_limit / _a.stiffness
