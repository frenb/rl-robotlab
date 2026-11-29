"""Booster T1 for mjlab: the raw MJCF in assets/, prepared by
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

XML = Path(__file__).resolve().parent / "assets" / "t1.xml"
BASE_BODY = "Trunk"
# Upright reward, angular-velocity penalty, COM randomization and the camera.
TORSO_BODY = "Trunk"
IMU_SITE = "imu"
# Foot name -> foot body. Every collision geom of the body is part of the foot
# (named <foot><n>_collision); the <foot> site sits at the middle of its sole.
FEET = {"left_foot": "left_foot_link", "right_foot": "right_foot_link"}

# Motor groups: joint-name regexes, torque limit (N·m), reflected inertia (kg·m²).
ACTUATOR_GROUPS = [
    {"joints": ("AAHead_yaw", "Head_pitch"), "effort_limit": 7, "armature": 0.005},
    {"joints": (".*_Shoulder_Pitch", ".*_Shoulder_Roll", ".*_Elbow_Pitch", ".*_Elbow_Yaw"), "effort_limit": 18, "armature": 0.005},
    {"joints": ("Waist", ".*_Hip_Roll", ".*_Hip_Yaw"), "effort_limit": 30, "armature": 0.005},
    {"joints": (".*_Hip_Pitch",), "effort_limit": 45, "armature": 0.005},
    {"joints": (".*_Knee_Pitch",), "effort_limit": 60, "armature": 0.005},
    {"joints": (".*_Ankle_Pitch",), "effort_limit": 20, "armature": 0.005},
    {"joints": (".*_Ankle_Roll",), "effort_limit": 15, "armature": 0.005},
]
# PD gains put each joint at this natural frequency (damping ratio 2).
NATURAL_HZ = 20
DEFAULT_POSE = {"Left_Shoulder_Roll": -1.4, "Right_Shoulder_Roll": 1.4, "Left_Elbow_Yaw": -0.4, "Right_Elbow_Yaw": 0.4, ".*_Hip_Pitch": -0.2, ".*_Knee_Pitch": 0.4, ".*_Ankle_Pitch": -0.2}
# Pose reward tolerance (rad) per joint regex while walking; running is 1.5x.
POSE_STD_WALKING = {".*_Hip_Pitch": 0.3, ".*_Hip_Roll": 0.15, ".*_Hip_Yaw": 0.15, ".*_Knee_Pitch": 0.35, ".*_Ankle_Pitch": 0.25, ".*_Ankle_Roll": 0.1, "Waist": 0.2, ".*_Shoulder_.*": 0.15, ".*_Elbow_.*": 0.15, "AAHead_yaw|Head_pitch": 0.1}
# Read by mjlab_core/task_check.py: held joints can't keep a biped upright.
BALANCE = "dynamic"


def get_spec() -> mujoco.MjSpec:
    return mjcf_prep.prepare_biped(mujoco.MjSpec.from_file(str(XML)), feet=FEET, base_body=BASE_BODY,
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
