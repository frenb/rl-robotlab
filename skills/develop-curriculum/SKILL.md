---
name: develop-curriculum
description: Designs, validates and launches a multi-stage performance-gated curriculum for a robot using the curriculum MCP tools - grounding stage progression, carry rules, stage settings, budgets and gate thresholds in the robot's capabilities and measured evals. Use when the user asks to create, build, design, tune or fix a curriculum or multi-stage training plan, or asks why a curriculum run failed a gate or validation.
---

# Develop a curriculum

Uses the `roboracer-console` MCP tools `get_curriculum_capabilities`,
`list_gyms`, `list_models`, `get_leaderboard`, `list_reward_designs`,
`list_experiment_designs`, `list_curricula`, `get_curriculum`,
`create_curriculum`, `update_curriculum`, `start_curriculum_run`,
`list_curriculum_runs`, `get_curriculum_run`, `list_jobs` and `review_media`.

A curriculum is an ordered list of `stages` for one robot (`rl_agent/curriculum/model.py`).
Each stage runs as a `TRAIN` job followed by a gate `EVAL` job (when `gate` is set),
and advances only when the evaluation passes all gate conditions.

## Workflow

```
- [ ] 1. Check capabilities and existing baselines
- [ ] 2. Plan the stages, carry and settings
- [ ] 3. Ground gate thresholds in real eval numbers
- [ ] 4. Validate with dry_run: true and inspect resolved stages
- [ ] 5. Save (and start only if asked)
- [ ] 6. Monitor stage clips and diagnose failures
```

**1. Check capabilities and existing baselines.** Before designing stages, call:
- `get_curriculum_capabilities`: verify `enabled: true` for the robot (if `false`, e.g. `roboracer`, stop and say so), and read its `budget_field`, `carry`, `carry_atomic`, `carry_same_task`, `early_stop`, `gate_metrics` and `stage_settings`.
- `list_gyms` and `list_curricula` for the robot: see valid gym ids, task ids, and any existing curricula to match conventions or avoid duplicating.
- `get_leaderboard` / `list_models`: see what baseline scores (`mean_return`, `fall_rate`, `mean_episode_length`, `jump_*`) look like on this task and whether a promoted or baseline model already exists to start from (`init: "model:<id>"`).
- `list_reward_designs` / `list_experiment_designs` if the stages use custom rewards or training hyperparameters.

**2. Plan the stages, carry and settings.** Respect the validator's rules (`rl_agent/curriculum/model.py`):
- **Inheritance:** `gym`, `reward_design_id`, `experiment_design_id` and `budget` inherit from the previous stage when omitted. `settings` **merges** over the previous stage's `settings` — if an earlier stage sets e.g. `push_force_max: 40`, later stages keep `40` unless you override it. `eval` (`fallen_probability`) does **not** inherit.
- **Same-task warm starts (`carry_same_task: true`):** for all current `mjlab` robots, `init: "previous"` only works when the previous stage trained the **exact same `task_id`**. You cannot warm-start `Rough` from `Flat`, or `Beni-Jump-Flat` from `Beni-Velocity-Flat`; cross-task stages must use `init: "none"` (or separate curricula).
- **Atomic carry (`carry_atomic: true`):** `rsl_rl` resumes the full runner state (`--agent.resume`), so `carry` must be omitted (all supported items: `[weights, optimizer, entropy, normalizer]`) or `[]` (when `init: "none"`). Never pass a partial subset when `carry_atomic` is true.
- **First stage `init`:** stage 1 cannot use `"previous"`; use `"none"` (or omit) to train from scratch, or `"model:<model id>"` to refine an existing checkpoint.
- **Cumulative `stage_settings` (OpenBeni):** `jump_start_by_update` is a *total* update counter that carries across warm-started stages. Setting `jump_start_by_update: 1` turns jump training on immediately from the start of that stage; omitting it keeps the task default (`9000`) or the previous stage's value.
- **Budgets and retries (`on_fail`):**
  - Only set `on_fail.retries > 0` on gated stages (retries without a gate fail validation).
  - Set `on_fail.extra_budget` explicitly (often smaller than `budget`, e.g. `1000`–`2000` iterations) so a near-miss retry continues briefly instead of repeating a full 5000-iteration budget.
  - Note that `early_stop: false` on current robots means `gate.consecutive` must be `1` (or omitted): each stage trains its full `budget` before running one gate `EVAL`.

Common stage patterns:
- **2-stage flat locomotion + hardening:** Stage 1 (`Walk`, `init: "none"`, e.g. 2000–3000 iters) learns stable walking -> Stage 2 (`Disturbance / Refine`, `init: "previous"`, e.g. 1500–3000 iters) adds `push_force_max` (or refines with a tighter `fall_rate` gate and optionally a lower-LR `experiment_design_id`). Watch out for over-refining long flat runs where standing reward causes gait crouch/drift; prefer shorter refine budgets if Stage 1 already walks well.
- **OpenBeni jumping (`Beni-Jump-Flat`):** Stage 1 (`Balance & Recovery`, `init: "none"`, `push_force_max` modest, default `jump_start_by_update` or high threshold so it masters balance/recovery first) -> Stage 2 (`Jumping`, `init: "previous"`, `settings: {jump_start_by_update: 1}`, gated on `fall_rate` and `jump_landing_rate`).

**3. Ground gate thresholds in real eval numbers.**
- Only use metrics listed in `gate_metrics` for that robot from `get_curriculum_capabilities` (e.g., `jump_*` metrics only exist for `openbeni` on `Beni-Jump-Flat`, never on velocity tasks).
- **Never set `mean_episode_length >= <episode_cap>`** (e.g. `>= 1000` on a 1000-step task). Because surviving episodes time out at `1000` and only falls end early, `>= 1000` requires **zero falls across all 256 eval episodes** and silently overrides a looser `fall_rate` gate (e.g. `fall_rate <= 0.05`). Use `fall_rate` directly (e.g. `<= 0.05` early, `<= 0.02` final) and keep any length guard strictly below the cap (e.g. `>= 500` early, `<= 995` or omitted on final stages).
- Anchor `mean_return` gates to measured leaderboard/baseline values on that gym and reward design—don't guess arbitrary returns, since custom rewards change total return scale.

**4. Validate with `dry_run: true`.** Always call `create_curriculum` with `dry_run: true` first. Read the returned `resolved_stages` line by line and verify:
- every inherited `gym`, `reward_design_id`, `experiment_design_id`, and `budget` is what you intended;
- merged `settings` didn't accidentally carry an unwanted disturbance into a later stage;
- `carry`, `init`, `gate`, and `on_fail` match the plan.

**5. Save (and start only if asked).**
- Call `create_curriculum` without `dry_run` (or `update_curriculum` if fixing an existing curriculum; remember running runs keep a snapshot of the stages they started with).
- **Wait for user confirmation** (or explicit instruction in the request) before calling `start_curriculum_run`—training queues GPU jobs. Note `priority: "front"` (default) vs `"normal"` when other jobs are queued.

**6. Monitor stage clips and diagnose failures.**
- Track progress via `get_curriculum_run` and `list_jobs(curriculum_run: <run_id>)`.
- Inspect stage checkpoint clips with `review_media` to verify the gait/skill visually, not just the gate numbers.
- If a stage ends `FAILED_GATE` after retries, inspect the stage eval metrics and clips before adding more retries: if the policy plateaued or drifted into crouching/circling, fix the reward (`design-reward` skill) or training hyperparameters (`experiment_design_id`) rather than burning GPU hours retrying the same setup.

## Rules

- Always check `get_curriculum_capabilities` before authoring stages; never guess supported `gate_metrics`, `stage_settings`, or `carry` rules.
- Always run `create_curriculum` with `dry_run: true` before saving.
- Never start a curriculum run unasked, and never bypass `FAILED_GATE` by dropping gates just to make a run say `PASSED` unless the user explicitly wants an ungated run.
- Benchmark cases are in `bench/`; changes to this skill should keep them passing.
