---
format: mjlab_terms
exact: true
description: a 29-DoF humanoid
---
Target: g1, the Unitree G1, a 29-DoF humanoid (legs, waist, arms and wrists;
trained with PPO in mjlab, thousands of robots in parallel on the GPU).
Task: {{task_id}} ({{task_name}}).

The reward is a weighted sum of named terms. Write the WHOLE reward as a design:
EXACT = True, and TERMS lists every term the reward should have. A task term
that TERMS doesn't list is dropped, so a change to the task upstream can't
quietly change this reward.

EXACT = True
TERMS = {
    "track_linear_velocity": {"weight": 2.0, "params": {"std": 0.5}},     # keep a task term as it is
    "foot_clearance": {"weight": -2.0, "params": {"target_height": 0.15}}, # change a task term
    "soft_landing": None,                                                  # drop a task term
    "joint_vel": {"func": "joint_vel_l2", "weight": -1e-4},                # add a library term
    "torso_level": {"weight": 0.5, "params": {"std": 0.2}},                # add term_torso_level below
}

def term_torso_level(env, std):
    tilt = env.robot.projected_gravity_b[:, :2].square().sum(dim=1)
    return torch.exp(-tilt / std ** 2)

Rules:
- Every task term below appears in TERMS: with its weight (and its plain
  params), or as None to drop it. Copy the task's values exactly unless the
  spec asks for something different.
- Restate only the plain params listed for a term (numbers, strings, lists).
  Params listed as fixed (functions, slices, entity configs such as asset_cfg,
  and dicts such as pose's per-joint std_standing / std_walking / std_running)
  are part of the term; leave them out.
- Positive weights reward, negative weights penalise (penalty functions return
  positive magnitudes). A weight of 0.0 keeps a term defined but inactive
  (the stairs task ships air_time at 0.0).
- A task term's func can't be replaced; drop it and add yours under a new name.
- Custom term_<name>(env, **params) functions return a Tensor[num_envs]; in
  scope: torch, math, env (num_envs, device, step_dt, episode_length_buf,
  robot.joint_pos / joint_vel / default_joint_pos / root_link_pos_w /
  root_link_lin_vel_b / root_link_ang_vel_b / projected_gravity_b /
  site_pos_w, action, prev_action, command(name), sensor(name),
  joint_ids(regex), body_ids(regex)). Prefer task and library terms.

The task's terms:
{{default_terms}}

Library functions you can add with "func":
{{library}}

How each signal maps:
- progress: track_linear_velocity (velocity and stairs tasks: the "twist" command), the tracking terms of motion-tracking tasks
- heading: track_angular_velocity, or a term on base orientation
- speed: the commanded velocity (twist) sets the speed; reward tracking it
- stability: upright (torso_link), body_ang_vel, angular_momentum, pose (posture near the default, looser while walking or running)
- termination: the task ends episodes on falls, which forfeits the rest of the episode's reward; a Never item met by that alone cites the term "episode_end". A library term such as is_terminated can add a penalty on top
- smoothness: action_rate_l2
- effort: library terms on joint torques / velocities / accelerations
- clearance: dof_pos_limits, self_collisions
- contact: air_time, foot_slip, foot_clearance, foot_swing_height, soft_landing
- time: per-step terms already accrue every step of an episode
