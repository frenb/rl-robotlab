"""Pupper V3 for mjlab: the raw MJCF in assets/, prepared by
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

XML = Path(__file__).resolve().parent / "assets" / "xmls/pupper_v3.xml"
BASE_BODY = "base_link"
# Foot name -> the body holding its contact sphere. The foot names name the
# foot sites and the <foot>_foot_collision geoms.
FEET = {"FR": "leg_front_r_3", "FL": "leg_front_l_3", "RR": "leg_back_r_3", "RL": "leg_back_l_3"}
THIGH_BODIES = ("leg_front_r_2", "leg_front_l_2", "leg_back_r_2", "leg_back_l_2")
CALF_BODIES = tuple(FEET.values())

UPPER_JOINTS = (".*_1", ".*_2")
LOWER_JOINTS = (".*_3",)
EFFORT_LIMIT = {"upper": 3, "lower": 3}
ARMATURE = {"upper": 0.0016, "lower": 0.0016}
# PD gains put each joint at this natural frequency (damping ratio 2).
NATURAL_HZ = 14
DEFAULT_POSE = {"leg_.*_r_1": 0.1, "leg_.*_l_1": -0.1}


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


# Fixed 0.25 rad per unit action. The template's 0.25 * effort / stiffness
# gives ~0.06 rad here (3 N·m over ~12.4 N·m/rad at 14 Hz), too little for the
# policy to step: flat runs 6b093487 / 6b09cd01 learned a motionless crouch.
ACTION_SCALE: dict[str, float] = {}
for _a in ACTUATORS:
    for _name in _a.target_names_expr:
        ACTION_SCALE[_name] = 0.25
