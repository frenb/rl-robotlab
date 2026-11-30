"""Unitree Aliengo for mjlab: the raw MJCF in assets/, prepared by
mjlab_core.mjcf_prep, with position actuators, a standing keyframe and
collision settings. Written by the author-task skill."""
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

XML = Path(__file__).resolve().parent / "assets" / "xml/aliengo.xml"
BASE_BODY = "trunk"
# Foot name -> the body holding its contact sphere. The foot names name the
# foot sites and the <foot>_foot_collision geoms.
FEET = {"FR": "FR_calf", "FL": "FL_calf", "RR": "RR_calf", "RL": "RL_calf"}
THIGH_BODIES = ("FR_thigh", "FL_thigh", "RR_thigh", "RL_thigh")
CALF_BODIES = tuple(FEET.values())

UPPER_JOINTS = (".*_hip_joint", ".*_thigh_joint")
LOWER_JOINTS = (".*_calf_joint",)
EFFORT_LIMIT = {"upper": 44.4, "lower": 44.4}
ARMATURE = {"upper": 0.01, "lower": 0.01}
# PD gains put each joint at this natural frequency (damping ratio 2).
NATURAL_HZ = 14
DEFAULT_POSE = {".*_thigh_joint": 0.8, ".*_calf_joint": -1.5, ".*R_hip_joint": 0.1, ".*L_hip_joint": -0.1}


def get_spec() -> mujoco.MjSpec:
    return mjcf_prep.prepare_legged(mujoco.MjSpec.from_file(str(XML)), feet=FEET, base_body=BASE_BODY)


def _actuator(joints, group):
    stiffness, damping = mjcf_prep.pd_gains(ARMATURE[group], NATURAL_HZ)
    return BuiltinPositionActuatorCfg(
        target_names_expr=joints, stiffness=stiffness, damping=damping,
        effort_limit=EFFORT_LIMIT[group], armature=ARMATURE[group],
    )


ACTUATORS = (_actuator(UPPER_JOINTS, "upper"), _actuator(LOWER_JOINTS, "lower"))
ARTICULATION = EntityArticulationInfoCfg(actuators=ACTUATORS, soft_joint_pos_limit_factor=0.9)

_spec = get_spec()
FOOT_GEOMS = tuple(f"{foot}{mjcf_prep.FOOT_SUFFIX}" for foot in FEET)
THIGH_GEOMS = mjcf_prep.collision_geoms(_spec, THIGH_BODIES)
CALF_GEOMS = mjcf_prep.collision_geoms(_spec, CALF_BODIES)
BASE_GEOMS = mjcf_prep.collision_geoms(_spec, (BASE_BODY,))
INIT_HEIGHT = mjcf_prep.standing_height(_spec, DEFAULT_POSE, FOOT_GEOMS)
del _spec

INIT_STATE = EntityCfg.InitialStateCfg(
    pos=(0.0, 0.0, INIT_HEIGHT), joint_pos=DEFAULT_POSE, joint_vel={".*": 0.0},
)

_foot_regex = "^(" + "|".join(FEET) + ")_foot_collision$"
_collision_regex = r".*_collision\d*"

FULL_COLLISION = CollisionCfg(
    geom_names_expr=(_collision_regex,),
    contype=1,
    conaffinity=1,
    solref=(0.01, 1),
    condim={_foot_regex: 6, _collision_regex: 1},
    priority={_foot_regex: 1, ".*": 0},
    friction={_foot_regex: (1, 5e-3, 5e-4)},
)


def get_robot_cfg() -> EntityCfg:
    """A fresh EntityCfg each call, so task configs can't share mutations."""
    return EntityCfg(init_state=INIT_STATE, collisions=(FULL_COLLISION,), spec_fn=get_spec,
                     articulation=ARTICULATION)


ACTION_SCALE: dict[str, float] = {}
for _a in ACTUATORS:
    for _name in _a.target_names_expr:
        ACTION_SCALE[_name] = 0.25 * _a.effort_limit / _a.stiffness
