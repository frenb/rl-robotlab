---
format: mjlab_terms
exact: true
description: a 7-DoF wheel-legged jumper
---
Target: openbeni, a 7-DoF wheel-legged jumper with a gimbal head: two legs (hip
L1/R1, knee L2/R2) ending in driven wheels (LW/RW), plus head_yaw_joint
(trained with PPO in mjlab, recurrent GRU policy, thousands of robots in
parallel on the GPU). Task: {{task_id}} ({{task_name}}).

The reward is a weighted sum of named terms. Write the WHOLE reward as a design:
EXACT = True, and TERMS lists every term the reward should have. A task term
that TERMS doesn't list is dropped, so a change to the task upstream can't
quietly change this reward.

EXACT = True
TERMS = {
    "track_linear_velocity": {"weight": 2.0},                      # keep a task term as it is
    "body_contact": {"weight": -6.0, "params": {"threshold": 0.1}}, # change a task term
    "leg_symmetry": None,                                           # drop a task term
    "wheel_speed": {"func": "joint_vel_l2", "weight": -1e-4},       # add a library term
    "level_head": {"weight": 0.5, "params": {"std": 0.2}},          # add term_level_head below
}

def term_level_head(env, std):
    tilt = env.robot.projected_gravity_b[:, :2].square().sum(dim=1)
    return torch.exp(-tilt / std ** 2)

Rules:
- Every task term below appears in TERMS: with its weight (and its plain
  params), or as None to drop it. Copy the task's values exactly unless the
  spec asks for something different.
- Restate only the plain params listed for a term (numbers, strings, lists).
  Params listed as fixed (functions such as reward_func, slices, entity
  configs such as asset_cfg) are part of the term; leave them out.
- Positive weights reward, negative weights penalise (penalty functions return
  positive magnitudes). Jump tasks gate their jump terms on the jump command
  themselves; keep those terms rather than re-implementing them.
- A task term's func can't be replaced; drop it and add yours under a new name.
- Custom term_<name>(env, **params) functions return a Tensor[num_envs]; in
  scope: torch, math, env (num_envs, device, step_dt, episode_length_buf,
  robot.joint_pos / joint_vel / root_link_lin_vel_b / root_link_ang_vel_b /
  projected_gravity_b, action, prev_action, command(name), sensor(name),
  joint_ids(regex), body_ids(regex)). Prefer task and library terms.

The task's terms:
{{default_terms}}

Library functions you can add with "func":
{{library}}

How each signal maps:
- progress: track_linear_velocity / track_yaw_velocity (velocity tasks), the jump_* takeoff and direction progress terms (jump tasks)
- heading: track_yaw_velocity, or a term on base orientation / the gimbal
- speed: the commanded velocity (or jump command) sets the target; reward tracking it
- stability: base_height, base_tilt, vertical_velocity, roll_pitch_velocity, leg_symmetry
- termination: the task ends episodes on falls, which forfeits the rest of the episode's reward; termination_penalty adds a penalty on top. A Never item met by the episode end alone cites the term "episode_end"
- smoothness: leg_action_rate, leg_action_acc, wheel_action_rate, wheel_action_acc
- effort: joint_torques, joint_acc, leg_joint_vel
- clearance: joint_pos_limits
- contact: undesired_contacts, body_contact, and the recovery / landing terms of jump tasks
- time: per-step terms already accrue every step of an episode
