---
name: design-reward
description: Writes a reward design for an mjlab robot (OpenBeni, MicroDuck, Go1, G1, Aliengo and other imported robots) that changes a task's reward to fix one behaviour - reweighting, retuning, dropping or adding terms - then lints it, checks that it applies, touches only the intended terms, stays finite and trains, and saves it for an experiment. Use when the user wants the robot to do something differently through its reward (jumps tip over, feet drag, too jerky, ignores a command), asks to create, write, tune or change a reward or reward design, or a diagnosis points at the reward.
---

# Design a reward

Uses the `roboracer-console` MCP tools `get_gym`, `get_reward_term_catalog`,
`list_reward_designs`, `get_reward_design`, `lint_reward_design`,
`check_reward_design` and `create_reward_design`, then `create_experiment` to
test the design against the current one.

An mjlab design is Python with a top-level `TERMS` dict that edits the task's
default reward terms; the worker applies it at job start
(`rl_agent/mjlab_core/reward_design.py`):

```python
TERMS = {
    "foot_clearance": {"weight": -4.0},                    # reweight a default term
    "pose": {"params": {"std_walking": {".*": 0.4}}},      # retune its params
    "soft_landing": None,                                  # drop it
    "calm_joints": {"func": "joint_vel_l2", "weight": -1e-4},   # add a library term
    "base_bounce": {"weight": -0.5},                       # add term_base_bounce below
}

def term_base_bounce(env):
    return env.robot.root_link_lin_vel_b[:, 2] ** 2       # Tensor[num_envs]
```

Car (roboracer) designs are reward functions, not `TERMS`; this skill doesn't
cover them. Say so and stop.

## Workflow

```
- [ ] 1. Pin down the change: behaviour, evidence, intended terms
- [ ] 2. Read the task's reward and the design it trains with
- [ ] 3. Write the smallest TERMS that does it
- [ ] 4. Lint: the plan matches the intended terms
- [ ] 5. Check: applies, finite, trains
- [ ] 6. Save, and propose an experiment
```

**1. Pin down the change.** Get the robot, the task id (`list_gyms`), the
behaviour to change and the evidence for it (the user's description, an
eval's metrics, clips, `compare_models`). Then write down the **intended
terms** before any code: which terms get stronger, weaker, retuned, dropped
or added, and one line on why each moves the behaviour. Everything after this
is checked against that list. One behaviour per design; if the request is
several, make several designs.

**2. Read the reward.** `get_gym` gives the task's `reward_defaults`: each
term's name, function, weight and params. `get_reward_term_catalog` with the
robot lists the library functions a design can add. The design the gym trains
with now is its `default_reward_design_id` (none: the task's defaults); start
from it, since a new design replaces it rather than stacking on it. If the
robot has reward specs, `<task> reward` (`list_reward_designs`) restates the
whole reward with `EXACT = True`; read it, but don't copy it as a base.

To see magnitudes, run `check_reward_design` with `code: "TERMS = {}"`: under
random actions it returns each term's mean weighted per-step value. A term
much smaller than the tracking terms barely shapes the policy; one much
larger takes it over.

**3. Write the smallest TERMS.** Only the intended terms; leave out
everything else (don't set `EXACT`). Guidelines:
- Change weights by factors (×2, ×0.5) and say why; an order of magnitude needs a reason from step 2's magnitudes.
- Penalties are negative weights; keep the sign of a default term.
- A default term's function can't be swapped: drop it (`None`) and add your version under a new name.
- Params: only the keys you change. Nested configs (e.g. `asset_cfg`) take a dict of the fields to change: `{"asset_cfg": {"body_names": ["trunk"]}}`.
- Prefer a library function over a custom term. A custom `term_<name>(env, **params)` returns a `Tensor[num_envs]` and gets a read-only view: `env.robot.<data field>` (e.g. `root_link_lin_vel_b`, `joint_pos`, `joint_vel`), `env.command(name)`, `env.sensor(name)`, `env.joint_ids(regex)`, `env.body_ids(regex)`, `env.action`, `env.prev_action`, `env.step_dt`, `env.episode_length_buf`, with `torch` and `math`. No imports.
- Overriding the weight or a scheduled param of a term a reward curriculum ramps removes that curriculum (the plan lists it under `removed_curricula`). Say so if it happens.

Name the design after the behaviour (`aliengo-less-bounce`, not
`aliengo-v2`), and put the evidence and intended terms in its description.

**4. Lint.** `lint_reward_design` with `code`, `robot` and `task`. It must be
`ok`, and its `plan` (drop / override / add) must be exactly the intended
terms. Fix the code, not the list, unless the list was wrong.

**5. Check.** `check_reward_design` with `robot`, `task`, the `code` and
`train_iterations: 60` (a few minutes on the shared GPU in a trainer
container, never OpenBeni's worker). Every check must pass:
- **reward design applies**: `edits` shows each touched term's weight before -> after and the params that changed. Only the intended terms appear.
- **zero actions: finite**, **random actions: finite**: no NaN or inf in observations, rewards or any term (`terms` has each term's mean weighted value; a new term should be on the scale you intended).
- **custom terms run** (with custom terms): a term that raises after its first call contributes 0 silently in training; here it fails.
- **short training: finite**: 60 PPO iterations on the design without a NaN or inf mean reward. The detail gives the reward's first -> last trend; it isn't a pass condition, because some tasks' totals fall from scratch whatever the design (OpenBeni's jump: -31 -> -82 on its own reward). To judge a trend, run the same check with `code: "TERMS = {}"` and compare. Totals from different designs are on different scales, so compare trends, not values.

**6. Save and propose.** `create_reward_design` with the name, `robot`,
`task`, the code and the description. Then propose testing it:
`create_experiment` with two arms on the same gym (the current design as
control, the new one as treatment), the metric the evidence was about as the
primary metric and the others as guardrails. Don't set it as the gym's
default yourself; an accepted experiment does that.

Report: the behaviour and evidence, the intended terms and the final
`edits`, the per-term magnitudes that guided the weights, the check results,
the saved design's id, and the experiment (or the command to create it).

## Rules

- A design changes the reward only; observations, terminations, commands and gains are the task's (author-task) or an experiment design's.
- Never edit a design a model has trained on in place when its change is a new idea; create a new design. `update_reward_design` is for fixing the one you just made.
- Training jobs share one GPU queue; checks run beside it, so keep `train_envs` at 1024 or less.
- Benchmark cases are in `bench/`; a change to this skill, `reward_design.py` or `task_check.py` should keep them passing.
