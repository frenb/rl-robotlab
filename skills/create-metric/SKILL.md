---
name: create-metric
description: Adds a new evaluation metric across the trainer evaluator, robot manifest gate_metrics, experiment direction registry, and dashboard leaderboard/compare APIs, then verifies it with unit tests and checkpoint separation checks. Use when the user asks to track, add, register or expose a new evaluation metric, score, or curriculum gate metric.
---

# Create a metric

Uses the codebase tools (`read_file`, `edit_file`, `grep`), `roboracer-console`
MCP tools (`list_models`, `get_model`, `eval_models`, `get_curriculum_capabilities`,
`build_dashboard`), and unit tests. Automated `replay` scoring over stored
rollouts is Phase 2e (`docs/self-improvement-loop-plan.md`), so today a new
metric is computed during evaluation and verified against known weak vs. strong
checkpoints.

## Workflow

```
- [ ] 1. Define the metric: name, scope, formula, direction, edge cases
- [ ] 2. Implement the computation in the evaluator
- [ ] 3. Register it in manifests, experiments and dashboard APIs
- [ ] 4. Write unit tests (edge cases + non-matching tasks)
- [ ] 5. Verify tests, build_dashboard and checkpoint separation
```

**1. Define the metric.** Pin down before writing code:
- **Exact snake_case key** (e.g. `mean_vel_error`, `jump_landing_rate`) and whether it is **shared** across all mjlab robots, **robot-specific** (one robot/task family), or **car (`roboracer`)** per-trial.
- **Direction:** `higher` is better, `lower` is better (e.g. `fall_rate`, errors), or `null` (neutral diagnostic).
- **Exact mathematical definition and units**, including edge cases: 0 finished episodes (`None` or `{}` rather than `ZeroDivisionError` / `NaN`), non-matching tasks (return `{}` cleanly), and finite JSON numbers (`float` / `int`, never `NaN`, `inf`, or `torch.Tensor`).

**2. Implement the computation.**
- **Shared mjlab rollout metric** (all mjlab robots): compute it inside `rl_agent/mjlab_core/evaluate.py` (`summarize()` / `_rollout_payload()` and `evaluate()`), so `eval_results` receives it automatically on every `EVAL` and gate eval.
- **Robot-specific mjlab metric:** implement a pure helper or `extra_metrics(env_cfg, runner, device) -> dict` function in `rl_agent/<id>/` (following `rl_agent/openbeni/jumps.py:jump_metrics`) and wire it into `rl_agent/<id>/evaluate.py` via `_core_main(..., extra_metrics=...)`. Return `{}` when the loaded task lacks the expected command/sensor/term so other tasks of that robot still evaluate cleanly.
- **Car (`roboracer`) trial metric:** compute per-trial values in `rl_agent/robotaxi.py` (`leaderboard_scores`) and list it in `TRIAL_METRICS` (`dashboard/src/api/compare.ts`) and `CAR_METRICS` (`dashboard/src/api/models.ts`).

**3. Register the metric everywhere it is read or validated.** Check each consumer:
- **Curriculum gates (`robots/<id>/robot.yaml`):** add the key to `curriculum.gate_metrics` for every robot that reports it (`rl_agent/curriculum/model.py` rejects any gate metric absent from `gate_metrics`). Wait for or restart `curriculum-runner` / worker only if needed—`curriculum-runner` reloads manifests each tick, and `robot.yaml` changes affect `test_robots_registry.py`.
- **Experiment direction (`rl_agent/experiments/model.py`):** if lower is better, **add the key to `LOWER_IS_BETTER`** (default direction is `"higher"`!).
- **Dashboard (`dashboard/src/api/` and `dashboard/app/src/`):**
  - Shared mjlab ranking / summary: add to `MJLAB_METRICS` in `dashboard/src/api/models.ts` (and `AGGREGATE_METRICS` in `dashboard/src/api/compare.ts` if shown in Compare).
  - Robot-specific UI display: show it via the robot plugin (`dashboard/app/src/robots/<id>/index.tsx`) or `EvalResultsCard` (`RunPage.tsx`) when it belongs to one robot's task, keeping shared pages free of hardcoded robot branches.

**4. Write unit tests.**
- Add tests alongside the implementation (`rl_agent/mjlab_core/test_evaluate.py`, `rl_agent/<id>/test_*.py`, `dashboard/test/models.test.js`) covering:
  - expected numerical output on synthetic inputs;
  - empty / zero-episode edge cases (no `NaN`, no `ZeroDivisionError`);
  - unrelated tasks returning `{}` when using `extra_metrics`.

**5. Verify tests, build and checkpoint separation.**
- Run Python tests (`rl_agent/test_robots_registry.py`, `rl_agent/curriculum/test_curriculum.py`, `rl_agent/experiments/test_experiments.py`, and your new metric tests) and `npm test` in `dashboard/` if `dashboard/src/` changed.
- If `dashboard/` changed, call `build_dashboard` (`target: "server"`, `"app"`, or `"both"` per `skills/change-ui/SKILL.md`).
- **Separation check:** find at least one weak/early checkpoint and one strong/promoted checkpoint (`list_models` / `get_leaderboard`), run `eval_models` (or `evaluate.py` in the robot's trainer container), and confirm the new metric is finite in `eval_results`, matches its unit/direction, and separates the strong model from the weak one.

## Rules

- Never emit `NaN`, `inf`, or non-JSON types into `eval_results` (MongoDB / dashboard / Welch stats ignore or break on them).
- Never forget `LOWER_IS_BETTER` in `rl_agent/experiments/model.py` for lower-is-better metrics; otherwise `create_experiment` treats higher values as improvements.
- Never add a metric to `robots/<id>/robot.yaml` `curriculum.gate_metrics` unless that robot's `evaluate.py` actually populates it on `eval_results`.
- Benchmark cases are in `bench/`; changes to this skill should keep them passing.
