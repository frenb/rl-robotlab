"""Waveshare JetRacer (1/18-scale rover) robot definition for mjlab.

Prepared from ``assets/jetracer.xml`` (converted from
``robots/jetracer/jetracer.urdf``) with:
- IMU sensors on ``imu`` site + ``floating_base_joint``;
- position PD actuators on the front steering knuckles (+/-17 deg);
- velocity actuators on the rear driven wheels (up to 35 rad/s);
- high-grip tire contact parameters on all four wheel collision geoms.
"""
from __future__ import annotations

from pathlib import Path
import sys

import mujoco

_RL_AGENT = str(Path(__file__).resolve().parents[2])
if _RL_AGENT not in sys.path:
    sys.path.insert(0, _RL_AGENT)

from mjlab.actuator import BuiltinPositionActuatorCfg, BuiltinVelocityActuatorCfg  # noqa: E402
from mjlab.entity import EntityArticulationInfoCfg, EntityCfg  # noqa: E402
from mjlab.utils.spec_config import CollisionCfg  # noqa: E402
from mjlab_core import mjcf_prep  # noqa: E402

XML = Path(__file__).resolve().parent / "assets" / "jetracer.xml"
BASE_BODY = "base_link"
LIDAR_BODY = "laser_link"

STEER_JOINTS = ("front_left_steering_joint", "front_right_steering_joint")
DRIVE_JOINTS = ("rear_left_wheel_joint", "rear_right_wheel_joint")
ALL_WHEEL_COLLISIONS = (
    "rear_left_wheel_collision",
    "rear_right_wheel_collision",
    "front_left_wheel_collision",
    "front_right_wheel_collision",
)
BODY_COLLISIONS = ("chassis_link_collision", "laser_link_collision")

WHEEL_RADIUS = 0.03175
MAX_STEER_RAD = 0.2967  # 17 deg, from Waveshare teb_local_planner_params.yaml
MAX_WHEEL_VEL = 35.0    # ~333 rpm no-load (1:30 encoder gearmotors)
INIT_HEIGHT = WHEEL_RADIUS + 0.002

# MG996R steering servo (~0.9 N*m) and rear gearmotors (~1.0 N*m).
STEER_ARMATURE = 0.002
STEER_STIFFNESS, STEER_DAMPING = mjcf_prep.pd_gains(STEER_ARMATURE, natural_hz=12.0, damping_ratio=1.5)
DRIVE_ARMATURE = 0.0005
DRIVE_DAMPING = 0.08


def get_spec() -> mujoco.MjSpec:
    spec = mujoco.MjSpec.from_file(str(XML))
    mjcf_prep._strip(spec, tiny=1e-4)
    mjcf_prep._floating_base(spec, base_body=BASE_BODY, imu_site="imu")
    mjcf_prep._name_collisions(spec)
    return spec


ACTUATORS = (
    BuiltinPositionActuatorCfg(
        target_names_expr=STEER_JOINTS,
        stiffness=STEER_STIFFNESS,
        damping=STEER_DAMPING,
        effort_limit=0.9,
        armature=STEER_ARMATURE,
    ),
    BuiltinVelocityActuatorCfg(
        target_names_expr=DRIVE_JOINTS,
        damping=DRIVE_DAMPING,
        effort_limit=1.0,
        armature=DRIVE_ARMATURE,
    ),
)

ARTICULATION = EntityArticulationInfoCfg(
    actuators=ACTUATORS,
    soft_joint_pos_limit_factor=0.95,
)

INIT_STATE = EntityCfg.InitialStateCfg(
    pos=(0.0, 0.0, INIT_HEIGHT),
    joint_pos={".*": 0.0},
    joint_vel={".*": 0.0},
)

_WHEEL_REGEX = r".*_wheel_collision$"
_COLLISION_REGEX = r".*_collision\d*$"

FULL_COLLISION = CollisionCfg(
    geom_names_expr=(_COLLISION_REGEX,),
    contype=1,
    conaffinity=1,
    solref=(0.01, 1),
    condim={_WHEEL_REGEX: 3, _COLLISION_REGEX: 1},
    priority={_WHEEL_REGEX: 1, ".*": 0},
    friction={_WHEEL_REGEX: (1.2, 0.005, 0.0001), _COLLISION_REGEX: (0.3, 0.005, 0.0001)},
)


def get_robot_cfg() -> EntityCfg:
    """Return a fresh EntityCfg so task configs cannot share mutations."""
    return EntityCfg(
        init_state=INIT_STATE,
        collisions=(FULL_COLLISION,),
        spec_fn=get_spec,
        articulation=ARTICULATION,
    )
