"""{{display_name}} for mjlab: the raw MJCF in assets/, prepared by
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

XML = Path(__file__).resolve().parent / "assets" / "{{xml}}"
BASE_BODY = "{{base_body}}"
EE_SITE = "{{ee_site}}"
# Where to add EE_SITE if the model has no such site (None: it must exist).
EE_BODY = {{ee_body}}
EE_OFFSET = {{ee_offset}}

# Motor groups: joint-name regexes, torque limit (N·m), reflected inertia (kg·m²).
ACTUATOR_GROUPS = {{actuator_groups}}
# PD gains put each joint at this natural frequency (damping ratio 2).
NATURAL_HZ = {{natural_hz}}
DEFAULT_POSE = {{default_pose}}
# Targets are sampled within +/- this (m) of the end effector's home position, in the base frame.
REACH_HALF_EXTENT = {{reach_half_extent}}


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
