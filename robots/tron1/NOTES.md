# LimX TRON1: import and first training notes

Record of how TRON1 was brought into the lab (2026-11-28/29), what broke, and
how the first flat-velocity curriculum turned out. Ids are MongoDB ids as the
console shows them.

## Robot

- **Variant:** sole-foot **SF_TRON1A** (8 DoF: `abad`, `hip`, `knee`, `ankle`
  per leg). The point-foot (PF) and wheel-foot (WF) variants were left out:
  they don't fit the author-task `humanoid_velocity` template (it needs sole
  feet with ankles).
- **Source:** `limxdynamics/tron1-robot-description` @
  `5b97add1f3b461c9ed26ff2ff2f5025cc6ee4316`, folder `pointfoot/SF_TRON1A`
  (Apache-2.0). Copied into `rl_agent/tron1/tasks/assets/` with its license
  and `SOURCE.txt`; main model `xml/robot.xml`.
- **Bodies:** base `base_Link`; feet `ankle_L_Link` / `ankle_R_Link`.
- **Motors:** legs 80 N·m, ankles 20 N·m, armature 0.01 kg·m² (from the MJCF).

## Task (author-task skill)

Scaffolded from `humanoid_velocity` into `rl_agent/tron1/tasks/`, registering
`Mjlab-Velocity-Flat-LimX-TRON1` (default) and `Mjlab-Velocity-Rough-LimX-TRON1`.

Fixes needed before `check_task` passed:

1. **Integer default pose crashed reset.** `DEFAULT_POSE` was written with
   integer `0` values, so mjlab built a Long `joint_pos` tensor and
   `reset_joints_by_offset` failed on `env.reset()` with
   `RuntimeError: result type Float can't be cast to the desired output type Long`.
   Fixed in `tasks/constants.py` (all `0.0`) and at the source in
   `mcp/console/src/taskScaffold.js` (integer pose values are now emitted as
   `<n>.0`). `rl_agent/mjlab_core/task_check.py` now includes the traceback in
   "builds and steps" failures, which is how this was found.
2. **Too soft to stand.** With the default `NATURAL_HZ = 10` the robot held up
   about 0.68 s under zero actions; 15 Hz gave 0.98 s; **18 Hz** gave ≥ 1.0 s
   (flat about 1.02-1.04 s), which passes the biped hold-up check.

`check_task` then passed: registers, finite under zero and random actions,
holds up, and a 60-iteration / 1024-env PPO run raised mean reward 0.12 → 7.72.

## Import (import-robot skill)

`scaffold_robot` wrote `robots/tron1/robot.yaml`, `compose/tron1.yml` and the
plugin in `rl_agent/tron1/`. Worker `tron1-trainer` online, plugin tests 5/5,
2 gyms, seeded `tron1-passthrough`, `tron1-experiment-default` and 11 library
reward functions. `curriculum-runner` had to be restarted to pick up tron1.

Smoke test `6b0b327b89bee459aeaf464d` (30 iterations, 512 envs, flat): DONE,
ONNX exported and validated (**36 observations → 8 actions**), 4 clips.
`check_robot`: **14/14**.

## Reward design

`tron1-straighter-walk` (`6b0b329289bee459aeaf464e`), same pattern as
`qmini-straighter-walk` / `g1-clearer-gait`, to avoid the circle-walking local
optimum of the passthrough reward:

| Term | Default | Design |
|---|---|---|
| `track_linear_velocity` | 2.0 | 4.0 |
| `air_time` | 0.0 | 1.0 |
| `upright` | 1.0 | 2.0 |

`check_reward_design` on flat: applies only those three overrides, finite under
zero and random actions, 60-iteration run raised mean reward 1.13 → 10.12.

## Curriculum: LimX TRON1: flat velocity (`6b0b32a789bee459aeaf464f`)

Run `6b0b42ab89bee459aeaf4650` (curriculum v1): walk 3000 iterations from
scratch, then refine 5000 continuing from walk (full carry), retries +2000.
Gates: walk fall_rate ≤ 0.1 and mean_episode_length ≥ 500; refine
fall_rate ≤ 0.05 and mean_episode_length ≥ 1000.

All gate evals are 256 episodes of 1000 steps (20 s at 50 Hz).

| Stage / attempt | Train job | Checkpoint | Falls | Mean length | Mean return | Gate |
|---|---|---|---|---|---|---|
| Walk | `6b0b42b29215b0de81c2b530` | `model_2999` | 0 | 1000.0 | 93.1 | pass |
| Refine 0 | `6b0b72499215b0de81c2b534` | `model_7998` | 2 | 994.7 | 85.5 | fail (length) |
| Refine 1 | `6b0ba00e9215b0de81c2b536` | `model_9997` | 11 | 975.5 | 77.8 | fail (length) |
| Refine 2 | `6b0bdfb89215b0de81c2b538` | `model_11996` | 4 | 994.8 | 79.7 | fail (length) |

The run ended **FAILED_GATE** and is kept as the record of these attempts.

**What went wrong in refine:** every refine checkpoint scored a lower return
than walk and fell more. The refine clips show the gait drifting from
alternating steps (iteration 3000) to a low near-stationary stance (5500) to a
deep crouch close to the ground (7998). The cause wasn't isolated; candidates
are the reward paying for standing when commands are small, and too long a
refine at the default learning rate / entropy.

## Promoted model

Walk `model_2999`, model **`6b0b42e4e10c0f48a21e17f0`**, promoted 2026-11-29.
Three evals: gate eval `6b0b5eac9215b0de81c2b532` (0 falls),
`6b0bd4c489bee459aeaf4651` (1 fall, length 999.7),
`6b0bf54889bee459aeaf4652` (0 falls): **1 fall in 768 episodes**, return
about 93.4. ONNX: `policy_2999.onnx` next to the checkpoint.

## Lesson: a length gate at the episode cap means zero falls

The evaluator (`rl_agent/mjlab_core/evaluate.py`) runs at least one full
episode; an episode that survives times out at exactly `max_episode_length`
(1000), and only falls end early. So `mean_episode_length ≥ 1000` passes only
with no falls at all, which overrides the `fall_rate ≤ 0.05` condition (about
12 falls allowed in 256). Even the promoted model measured 999.7 on one eval
because of a single fall. Raising `eval_steps` doesn't help: episodes can't run
past the task's own limit. Qmini's curriculum hit the same thing.

Curriculum v2 lowered the refine length gate to **995** (about 2 falls in 256);
v3 only added the outcome note to the description. Runs keep the stages they
started with, so the change applies to new runs only.

## Possible next steps

- If refining again: start from `model:6b0b42e4…`, a short budget
  (about 1000-1500 iterations) with a lower learning rate or entropy, and
  compare to walk on return as well as falls.
- Consider making fall_rate the real refine gate (for example ≤ 0.02) and
  dropping the length condition.
- Rough terrain (`Mjlab-Velocity-Rough-LimX-TRON1`) is untrained; it can't
  warm-start from flat in a curriculum (`carry_same_task`).
