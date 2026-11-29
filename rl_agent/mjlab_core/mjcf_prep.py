"""Turns a robot's raw MJCF into the form mjlab task configs expect.

Models from Menagerie, robot vendors or URDF converters come with a floor,
lights, motors and sensors, and with unnamed collision geoms. mjlab adds its
own terrain, actuators and sensors, and its task configs find collision geoms,
feet and end effectors by name. The ``prepare_*`` functions edit a loaded
``MjSpec`` in place. All of them:

- remove worldbody geoms, lights and cameras, and every actuator, sensor and
  keyframe, and reset the model's own solver options and sizes;
- drop collision geoms smaller than ``tiny`` (placeholder boxes some
  exporters leave behind) and zero geom margins and gaps;
- name the remaining unnamed collision geoms ``<body>_collision`` (one per
  body) or ``<body>_collision<n>`` (n from 1).

``prepare_legged`` (quadrupeds: one contact sphere per foot) names each foot's
lowest collision sphere ``<foot>_foot_collision`` with a ``<foot>`` site at its
center. ``prepare_biped`` (humanoids: a foot is a body with boxes or meshes)
names every collision geom of each foot body ``<foot><n>_collision`` and adds a
``<foot>`` site at the middle of the sole. Both add the IMU sensors mjlab's
velocity task reads (imu_ang_vel, imu_lin_vel, imu_lin_acc, imu_upvector,
root_angmom) on the IMU site, adding an ``imu`` site at the base body's origin
if the model has none, and name an unnamed free joint ``floating_base_joint``.
``prepare_arm`` (fixed base) adds an end-effector site if asked to.

Used by task packages written with the author-task skill.
"""
from __future__ import annotations

import math
import os
import re
import tempfile
from pathlib import Path

import mujoco
import numpy as np

FOOT_SUFFIX = "_foot_collision"


def load_spec(path) -> mujoco.MjSpec:
    """Load an MJCF or URDF file as MjSpec.

    MjSpec only parses MJCF; URDFs (including ones with a ``<mujoco>`` compiler
    block) are compiled via ``MjModel.from_xml_path`` and re-parsed from the
    MJCF that ``mj_saveLastXML`` dumps.
    """
    path = Path(path)
    if path.suffix.lower() != ".urdf":
        return mujoco.MjSpec.from_file(str(path))
    model = mujoco.MjModel.from_xml_path(str(path))
    fd, tmp = tempfile.mkstemp(suffix=".xml")
    os.close(fd)
    try:
        mujoco.mj_saveLastXML(tmp, model)
        return mujoco.MjSpec.from_file(tmp)
    finally:
        os.unlink(tmp)


def is_collision(geom) -> bool:
    return geom.contype != 0 or geom.conaffinity != 0


def _robot_bodies(spec):
    return [b for b in spec.bodies if b.name != "world"]


def _too_small(geom, tiny: float) -> bool:
    if geom.type == mujoco.mjtGeom.mjGEOM_MESH:
        return False
    size = [s for s in geom.size if s > 0]
    return bool(size) and max(size) < tiny


def _strip(spec, tiny: float) -> None:
    wb = spec.worldbody
    for elem in [*wb.geoms, *wb.lights, *wb.cameras, *spec.actuators, *spec.sensors, *spec.keys]:
        spec.delete(elem)
    # The scene sets solver options and sizes; mjlab only warns about a robot's own.
    spec.option.gravity = [0.0, 0.0, -9.81]
    spec.option.iterations = 100
    spec.option.integrator = mujoco.mjtIntegrator.mjINT_EULER
    spec.njmax = -1
    spec.nconmax = -1
    for body in _robot_bodies(spec):
        for geom in [g for g in body.geoms if is_collision(g) and _too_small(g, tiny)]:
            spec.delete(geom)
        # mjlab's multi-contact collision (MULTICCD) rejects geoms with a margin.
        for geom in body.geoms:
            geom.margin = 0.0
            geom.gap = 0.0


def _name_collisions(spec) -> None:
    for body in _robot_bodies(spec):
        unnamed = [g for g in body.geoms if is_collision(g) and not g.name]
        named = [g for g in body.geoms if is_collision(g) and g.name.endswith("_collision")
                 and not g.name.endswith(FOOT_SUFFIX)]
        if len(unnamed) == 1 and not named:
            unnamed[0].name = f"{body.name}_collision"
        else:
            for i, geom in enumerate(unnamed, start=1):
                geom.name = f"{body.name}_collision{i}"


def _floating_base(spec, base_body: str, imu_site: str) -> None:
    """The sensors mjlab's velocity task reads (robot/imu_lin_vel, ...), as
    mjlab's own robot models declare them, and a named free joint."""
    if spec.site(imu_site) is None:
        body = spec.body(base_body)
        if body is None:
            raise ValueError(f"base body {base_body!r} not in the model")
        body.add_site(name=imu_site, pos=[0, 0, 0], group=5)
    T, O = mujoco.mjtSensor, mujoco.mjtObj
    for name, kind in (("imu_ang_vel", T.mjSENS_GYRO), ("imu_lin_vel", T.mjSENS_VELOCIMETER),
                       ("imu_lin_acc", T.mjSENS_ACCELEROMETER)):
        spec.add_sensor(name=name, type=kind, objtype=O.mjOBJ_SITE, objname=imu_site)
    spec.add_sensor(name="imu_upvector", type=T.mjSENS_FRAMEZAXIS, objtype=O.mjOBJ_BODY, objname="world",
                    reftype=O.mjOBJ_SITE, refname=imu_site)
    spec.add_sensor(name="root_angmom", type=T.mjSENS_SUBTREEANGMOM, objtype=O.mjOBJ_BODY, objname=base_body)
    for joint in spec.joints:
        if joint.type == mujoco.mjtJoint.mjJNT_FREE and not joint.name:
            joint.name = "floating_base_joint"


def _body(spec, name):
    body = spec.body(name)
    if body is None:
        raise ValueError(f"body {name!r} not in the model")
    return body


def prepare_legged(spec, feet: dict[str, str], base_body: str, imu_site: str = "imu", tiny: float = 1e-3):
    """Quadruped: ``feet`` maps foot name -> body holding its contact sphere."""
    _strip(spec, tiny)
    _floating_base(spec, base_body, imu_site)
    for foot, body_name in feet.items():
        body = _body(spec, body_name)
        spheres = [g for g in body.geoms if is_collision(g) and g.type == mujoco.mjtGeom.mjGEOM_SPHERE]
        if not spheres:
            raise ValueError(f"foot body {body_name!r} has no collision sphere to use as the foot")
        geom = min(spheres, key=lambda g: g.pos[2])
        geom.name = f"{foot}{FOOT_SUFFIX}"
        body.add_site(name=foot, pos=list(geom.pos), size=[geom.size[0], 0, 0],
                      type=mujoco.mjtGeom.mjGEOM_SPHERE, group=5)
    _name_collisions(spec)
    return spec


def prepare_biped(spec, feet: dict[str, str], base_body: str, imu_site: str = "imu", tiny: float = 1e-3):
    """Humanoid or biped: ``feet`` maps foot name -> foot body; every collision
    geom of that body is part of the foot."""
    _strip(spec, tiny)
    _floating_base(spec, base_body, imu_site)
    for foot, body_name in feet.items():
        geoms = [g for g in _body(spec, body_name).geoms if is_collision(g)]
        if not geoms:
            raise ValueError(f"foot body {body_name!r} has no collision geoms")
        for i, geom in enumerate(geoms, start=1):
            geom.name = f"{foot}{i}_collision"
    _name_collisions(spec)
    model = spec.copy().compile()
    for foot, body_name in feet.items():
        b = mujoco.mj_name2id(model, mujoco.mjtObj.mjOBJ_BODY, body_name)
        pts = np.concatenate([_body_frame_points(model, g) for g in range(model.ngeom)
                              if model.geom_bodyid[g] == b and model.geom_contype[g] | model.geom_conaffinity[g]])
        lo, hi = pts.min(axis=0), pts.max(axis=0)
        _body(spec, body_name).add_site(name=foot, pos=[(lo[0] + hi[0]) / 2, (lo[1] + hi[1]) / 2, lo[2]],
                                        size=[0.01, 0, 0], type=mujoco.mjtGeom.mjGEOM_SPHERE, group=5)
    return spec


def prepare_arm(spec, ee_site: str, ee_body: str | None = None, ee_offset=(0.0, 0.0, 0.0), tiny: float = 1e-3):
    """Fixed-base arm: keeps ``ee_site`` if the model has it, else adds it to
    ``ee_body`` at ``ee_offset``."""
    _strip(spec, tiny)
    _name_collisions(spec)
    if spec.site(ee_site) is None:
        if not ee_body:
            raise ValueError(f"site {ee_site!r} not in the model; give ee_body (and ee_offset) to add it")
        _body(spec, ee_body).add_site(name=ee_site, pos=list(ee_offset), size=[0.01, 0, 0], group=5)
    return spec


def collision_geoms(spec, body_names, include_feet: bool = False) -> tuple[str, ...]:
    """Names of the collision geoms on these bodies, in model order."""
    wanted = set(body_names)
    return tuple(
        g.name for b in _robot_bodies(spec) if b.name in wanted for g in b.geoms
        if is_collision(g) and g.name and (include_feet or not g.name.endswith(FOOT_SUFFIX))
    )


def pd_gains(armature: float, natural_hz: float = 10.0, damping_ratio: float = 2.0) -> tuple[float, float]:
    """Stiffness and damping that put a joint of this reflected inertia at the
    given natural frequency and damping ratio (mjlab's Go1 and G1 recipe)."""
    w = natural_hz * 2.0 * math.pi
    return armature * w**2, 2.0 * damping_ratio * armature * w


def _local_points(model, g) -> np.ndarray:
    """Points bounding geom g, in the geom's frame: mesh vertices, or the
    corners of the primitive's box."""
    t = model.geom_type[g]
    if t == mujoco.mjtGeom.mjGEOM_MESH:
        m = model.geom_dataid[g]
        adr, num = model.mesh_vertadr[m], model.mesh_vertnum[m]
        return model.mesh_vert[adr:adr + num].astype(float)
    s = model.geom_size[g]
    G = mujoco.mjtGeom
    half = {G.mjGEOM_SPHERE: (s[0], s[0], s[0]), G.mjGEOM_CAPSULE: (s[0], s[0], s[1] + s[0]),
            G.mjGEOM_CYLINDER: (s[0], s[0], s[1]), G.mjGEOM_ELLIPSOID: tuple(s), G.mjGEOM_BOX: tuple(s)}.get(t)
    if half is None:
        return np.zeros((1, 3))
    return np.array([[x, y, z] for x in (-half[0], half[0]) for y in (-half[1], half[1]) for z in (-half[2], half[2])])


def _body_frame_points(model, g) -> np.ndarray:
    rot = np.zeros(9)
    mujoco.mju_quat2Mat(rot, model.geom_quat[g])
    return model.geom_pos[g] + _local_points(model, g) @ rot.reshape(3, 3).T


def standing_height(spec, joint_pos: dict[str, float], foot_geoms, clearance: float = 0.002) -> float:
    """Base height at which the lowest foot geom just touches z=0 in the given
    pose. ``joint_pos`` maps joint-name regexes to angles (first match wins, as
    in mjlab's InitialStateCfg)."""
    model = spec.copy().compile()
    data = mujoco.MjData(model)
    for j in range(model.njnt):
        if model.jnt_type[j] not in (mujoco.mjtJoint.mjJNT_HINGE, mujoco.mjtJoint.mjJNT_SLIDE):
            continue
        name = mujoco.mj_id2name(model, mujoco.mjtObj.mjOBJ_JOINT, j)
        for pattern, value in joint_pos.items():
            if re.fullmatch(pattern, name):
                data.qpos[model.jnt_qposadr[j]] = value
                break
    mujoco.mj_kinematics(model, data)
    lowest = math.inf
    for name in foot_geoms:
        g = mujoco.mj_name2id(model, mujoco.mjtObj.mjOBJ_GEOM, name)
        if g < 0:
            raise ValueError(f"foot geom {name!r} not in the model")
        lowest = min(lowest, _lowest_z(model, data, g))
    return float(data.qpos[2] - lowest + clearance)


def _lowest_z(model, data, g) -> float:
    center, rot, size = data.geom_xpos[g], data.geom_xmat[g].reshape(3, 3), model.geom_size[g]
    if model.geom_type[g] == mujoco.mjtGeom.mjGEOM_SPHERE:
        return float(center[2] - size[0])
    if model.geom_type[g] == mujoco.mjtGeom.mjGEOM_CAPSULE:
        return float(center[2] - abs(rot[2, 2]) * size[1] - size[0])
    return float((center + _local_points(model, g) @ rot.T)[:, 2].min())


def site_position(spec, joint_pos: dict[str, float], site: str) -> tuple[float, float, float]:
    """World position of a site in the given pose, for a fixed-base robot at the origin."""
    model = spec.copy().compile()
    data = mujoco.MjData(model)
    for j in range(model.njnt):
        name = mujoco.mj_id2name(model, mujoco.mjtObj.mjOBJ_JOINT, j)
        for pattern, value in joint_pos.items():
            if re.fullmatch(pattern, name):
                data.qpos[model.jnt_qposadr[j]] = value
                break
    mujoco.mj_kinematics(model, data)
    return tuple(float(v) for v in data.site_xpos[mujoco.mj_name2id(model, mujoco.mjtObj.mjOBJ_SITE, site)])
