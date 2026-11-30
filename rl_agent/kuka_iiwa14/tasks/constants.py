"""KUKA LBR iiwa 14 for mjlab: the raw MJCF in assets/, prepared by
mjlab_core.mjcf_prep (fixed-base arm), with position actuators per motor
group, a home pose and collision settings. Written by the author-task skill."""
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

XML = Path(__file__).resolve().parent / "assets" / "iiwa14.xml"
BASE_BODY = "base"
EE_SITE = "attachment_site"
# Where to add EE_SITE if the model has no such site (None: it must exist).
EE_BODY = None
EE_OFFSET = (0, 0, 0)

# Motor groups: joint-name regexes, torque limit (N·m), reflected inertia (kg·m²).
ACTUATOR_GROUPS = [
    {"joints": ("joint1", "joint2"), "effort_limit": 320, "armature": 0.1},
    {"joints": ("joint3", "joint4"), "effort_limit": 176, "armature": 0.1},
    {"joints": ("joint5",), "effort_limit": 110, "armature": 0.1},
    {"joints": ("joint6", "joint7"), "effort_limit": 40, "armature": 0.1},
]
# PD gains put each joint at this natural frequency (damping ratio 2).
NATURAL_HZ = 10
DEFAULT_POSE = {"joint2": 0.785398, "joint4": -1.5708}
# Targets are sampled within +/- this (m) of the end effector's home position, in the base frame.
REACH_HALF_EXTENT = (0.15, 0.25, 0.15)


def get_spec() -> mujoco.MjSpec:
    return mjcf_prep.prepare_arm(mujoco.MjSpec.from_file(str(XML)), ee_site=EE_SITE, ee_body=EE_BODY,
                                 ee_offset=EE_OFFSET)


def _actuator(group):
    stiffness, damping = mjcf_prep.pd_gains(group["armature"], NATURAL_HZ)
    return BuiltinPositionActuatorCfg(
        target_names_expr=tuple(group["joints"]), stiffness=stiffness, damping=damping,
        effort_limit=group["effort_limit"], armature=group["armature"],
    )


ACTUATORS = tuple(_actuator(g) for g in ACTUATOR_GROUPS)
ARTICULATION = EntityArticulationInfoCfg(actuators=ACTUATORS, soft_joint_pos_limit_factor=0.9)

REACH_CENTER = mjcf_prep.site_position(get_spec(), DEFAULT_POSE, EE_SITE)

INIT_STATE = EntityCfg.InitialStateCfg(pos=(0.0, 0.0, 0.0), joint_pos=DEFAULT_POSE, joint_vel={".*": 0.0})

# Collisions with the floor and between non-adjacent links.
COLLISION = CollisionCfg(geom_names_expr=(r".*_collision\d*",), contype=1, conaffinity=1, condim=1, priority=0)


def get_robot_cfg() -> EntityCfg:
    """A fresh EntityCfg each call, so task configs can't share mutations."""
    return EntityCfg(init_state=INIT_STATE, collisions=(COLLISION,), spec_fn=get_spec, articulation=ARTICULATION)


ACTION_SCALE: dict[str, float] = {}
for _a in ACTUATORS:
    for _name in _a.target_names_expr:
        ACTION_SCALE[_name] = 0.25 * _a.effort_limit / _a.stiffness
