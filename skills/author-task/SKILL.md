---
name: author-task
description: Writes a first mjlab training task for a robot that only has a MuJoCo model - velocity tracking on flat and rough ground for quadrupeds and humanoids, or end-effector reaching for fixed-base arms. Fetches the model, prepares it for mjlab, scaffolds the task package from a template and checks that the robot holds its pose, stays finite and learns in a short run. Use when the user wants to train a robot that has an MJCF model but no mjlab task, e.g. a model_only robot in skills/import-robot/robot-index.yaml, or asks to create, write or author a task, environment or MDP for a robot.
---

# Author a task

Uses the `roboracer-console` MCP tools `fetch_robot_model`, `scaffold_task` and
`check_task`. The output is an mjlab task package, `rl_agent/<id>/tasks/`. The
import-robot skill then turns it into a lab robot (worker, gyms, designs,
clips, export).

| template | robots | registers | based on |
|---|---|---|---|
| `quadruped_velocity` | floating base, four legs, a collision sphere per foot | `Mjlab-Velocity-Rough-<Name>`, `Mjlab-Velocity-Flat-<Name>` | mjlab's Unitree Go1 velocity task |
| `humanoid_velocity` | floating base, two legs, feet that are bodies (boxes or meshes) | the same two | mjlab's Unitree G1 velocity task |
| `arm_reach` | fixed base, a serial arm (gripper optional) | `Mjlab-Reach-<Name>` | mjlab's lift-cube settings; command and reward in `mjlab_core/reach.py` |

The raw model is prepared at load time by `rl_agent/mjlab_core/mjcf_prep.py`,
not edited: it removes the floor, lights, motors, sensors and keyframes, zeroes
contact margins and names collision geoms `<body>_collision<n>`. For legged
robots it adds the IMU sensors the velocity task reads and names the feet:
`<foot>_foot_collision` (quadruped: the foot's lowest sphere) or
`<foot><n>_collision` (humanoid: every collision geom of the foot body), each
with a `<foot>` site. For arms it keeps (or adds) the end-effector site.
Actuator gains come from the armature (`natural_hz`, damping ratio 2, as mjlab
does for Go1 and G1), the starting height from the default pose, and an arm's
reach targets are sampled in a box around its end effector's home position.

## Workflow

```
- [ ] 1. Pick the robot and the template
- [ ] 2. Fetch the model
- [ ] 3. Read the model: names, limits, a default pose
- [ ] 4. Scaffold (dry run, then write)
- [ ] 5. Check: holds its pose, stays finite, learns
- [ ] 6. Import it (import-robot skill)
```

**1. Pick the robot and the template.** `model_only` robots in
`skills/import-robot/robot-index.yaml` give the model's repository and folder.
Stop and say so if no template fits (wheeled robots, hands, a quadruped without
foot spheres). Prefer models whose mesh folder is small: the assets are
committed with the robot, and `fetch_robot_model` refuses more than 60 MB.
Pick:
- **id**: lowercase Python identifier; names `rl_agent/<id>/` and the package `<id>.tasks`.
- **task_name**: the task id suffix, e.g. `Unitree-Aliengo`.

**2. Fetch the model.** `fetch_robot_model` with the GitHub `repo`, a commit
SHA as `ref` (pin it; `robot_descriptions.py` lists the commit it uses), and
the model `folder`. It downloads XML, meshes and textures (not preview images
beside the XML) with the license and a `SOURCE.txt`, and refuses a folder
without a license file. Note the license for the report; a non-commercial or
unclear license is the user's call.

**3. Read the model.** Open the main XML (`read_file`) and find, for every template:
- `base_body`: the body with the free joint, or an arm's root body;
- torque limits: the motor `ctrlrange`/`forcerange` or the URDF's `<limit effort>`;
- armature (reflected rotor inertia, rotor inertia × gear ratio²). If the model only has a generic joint `armature`, use it and say so; if it has none, an arm can use 0.1 (Menagerie's UR5e value) with `natural_hz` tuned by the check;
- a default pose inside the joint ranges: the model's `home` keyframe if it has one (map its `qpos` to joint names in tree order), else the vendor's SDK or a training project for the robot.

Then per template:
- **quadruped_velocity**: `feet` (foot name -> body holding its contact sphere), `thigh_bodies`, joint regexes for hips and thighs (`upper_joints`) and knees (`lower_joints`), and `effort_limit`/`armature` as `{upper, lower}`. Pose: hips splayed slightly outward (`.*R_hip_joint` and `.*L_hip_joint` of opposite sign).
- **humanoid_velocity**: `feet` (foot name -> the foot body, e.g. the ankle roll link), `torso_body` (kept upright; the base if there is no separate torso), `imu_site` if the model has one, `actuator_groups` (one per motor type: joint regexes, effort limit, armature; every actuated joint in exactly one group, heads and arms included), and `pose_std_walking` (joint regex -> tolerance, using mjlab's G1 values listed in the tool's schema). Pose: knees slightly bent.
- **arm_reach**: `ee_site` (an existing tool/attachment site, or a new name with `ee_body` and `ee_offset`), `actuator_groups`, and `reach_half_extent` (default ±0.15, 0.25, 0.15 m around the home position, base frame; shrink it for small arms).

**4. Scaffold.** `scaffold_task` with `template` and `dry_run: true`; read
`constants.py` in the result. Then call it again without `dry_run`. It refuses
to replace files; `overwrite: true` is for re-scaffolding the same robot.

**5. Check.** `check_task` with the robot runs the package in a trainer
container (32 environments, a few minutes on the shared GPU). Every check must
pass:
- **registers**: every task id loads. If not, the detail shows the import error.
- **zero actions: finite**, and one of:
  - **stands** (quadrupeds): the default pose held by the actuators, without pushes. At most a quarter of the robots fall (half on rough terrain) and the base stays above 60% of its starting height. Falling or sinking means weak gains (raise `natural_hz`), a pose outside the joint ranges, or the wrong feet.
  - **holds up** (humanoids, `BALANCE = "dynamic"`): held joints can't balance a biped, so the median time to the first fall must be at least 1 s (mjlab's G1: 1.4 s). Sooner means gains far too soft or stiff, a bad pose or a wrong spawn height.
  - **holds pose** (arms): no joint drifts more than 0.2 rad from the default pose on average under gravity. More means weak gains: raise `natural_hz` or the armature.
- **random actions: finite**: no NaN under random actions. NaN usually means an unstable contact (huge armature, a missing collision geom).

Then `check_task` with `train_iterations: 60` (and `tasks` set to the flat
task for legged robots): a short PPO run must raise the mean episode reward.
If it doesn't, compare with mjlab's own robot (`check_task` can't run mjlab's
tasks; run `mjlab_core/task_check.py --task Mjlab-Velocity-Flat-Unitree-Go1`,
or `-G1 --balance dynamic`, in a trainer container) before changing anything.

Change the spec and re-scaffold (`overwrite: true`) for robot facts (gains,
pose, names). Change a template or `mjcf_prep.py` only when the templates
can't express the robot, as its own change, and re-run the bench cases.

**6. Import it.** Follow the import-robot skill with `register_modules:
["<id>.tasks"]`, `task_pattern` and `default_task` from `scaffold_task`'s
result, and the image `check_task` ran in (`beni_trainer`).

Report: the checks, the spec values and where each came from (XML, URDF,
SDK or a guess), the license, and what the template left out (gait-specific
reward weights, terrain curriculum tuning, grasping, a real training run).

## Rules

- Don't fetch a model without a license file, or vendor more than the model folder.
- Training jobs share one GPU queue; `check_task` runs beside it, so keep `train_envs` at 1024 or less and don't pause other jobs.
- Benchmark cases are in `bench/` (one per template); a change to this skill, its templates or `mjcf_prep.py` should keep them passing.
