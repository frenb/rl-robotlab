# Skills

Written procedures the Robot Lab assistant follows for the lab's recurring
jobs (see "Skills" in `docs/self-improvement-loop-plan.md`). The agent bridge
lists every `skills/<name>/SKILL.md` in its prompt from the file's front
matter (`name`, `description`) and reads the whole file when a request matches.
Cursor can read them too.

Each skill has a `bench/` folder of cases: a starting state, a request, and the
automated checks that decide whether the skill worked. Use `list_skills` and
`check_skill` for static grounding/YAML checks, and `bench_skill` (`agent/src/skill_bench.js`,
Phase 2d) to run bench cases in a sandboxed dry-run harness or A/B compare a
candidate `SKILL.md` against the current one.

| Skill | Status | Benchmark cases check |
|---|---|---|
| [`analytic-gates`](analytic-gates/SKILL.md) | built; case `wcourse_gates` | `goals.json` ordered SI layout; visual-only geoms; signed-distance crossing with reset seeding; `goal_reached` / `goal_time_cost` wired; finite under zero/random actions |
| [`import-robot`](import-robot/SKILL.md) | built; case `go1` (6 robots imported: `go1`, `g1`, `aliengo`, `pupper`, `qmini`, `tron1`) | manifest validates; tasks register; a short training run starts, exports and records clips |
| [`import-gym`](import-gym/SKILL.md) | built; cases `list_parkour`, `runnable_wcourse` | catalog row has environment and task copy; collection groups by task; listed gyms stay untrained; runnable gyms open launch with that gym |
| [`author-task`](author-task/SKILL.md) | built; cases `aliengo`, `booster_t1`, `kuka_iiwa14` (also authored `pupper`, `qmini`, `tron1`) | model fetched with its license; tasks register; robot holds up under zero actions (stands / ≥ 1 s biped / holds pose); no NaNs under random actions; a short run raises the reward |
| [`develop-curriculum`](develop-curriculum/SKILL.md) | built; cases `go1_push_curriculum`, `openbeni_jump_curriculum` | capabilities and baselines checked; same-task/atomic carry and non-cap length gates respected; `dry_run` passes; saved without auto-starting |
| [`design-reward`](design-reward/SKILL.md) | built; cases `aliengo_bounce`, `openbeni_jump_roll` | design lints; it changes the intended terms only; every term stays finite; a short run trains without NaNs |
| [`change-ui`](change-ui/SKILL.md) | built; cases `app_ui_change`, `fullstack_robot_panel` | robot-agnostic + theme rules respected; `build_dashboard` passes; rendered `/app` route & API respond cleanly |
| [`create-metric`](create-metric/SKILL.md) | built; cases `mjlab_rollout_metric`, `robot_extra_metric` | finite output & edge cases tested; `gate_metrics` & `LOWER_IS_BETTER` updated; dashboard builds; separates weak vs strong checkpoints |
| [`create-skill`](create-skill/SKILL.md) | built; case `new_repo_skill` | overlap checked; tool/file refs verified; single-line front matter valid; `bench/` + `skills.test.js` added |
| [`deploy-sentis-gym`](deploy-sentis-gym/SKILL.md) | built; case `home_track_sentis` | scene cloned; RosNode stripped only on the copy; 31×2 ONNX + `.sentis` bound; source scene still lockstep |
| [`improve-skill`](improve-skill/SKILL.md) | built; case `fix_skill_regression` | root-cause evidence separated from code bugs; `bench/` regression added; all cases & `skills.test.js` pass |

A new skill is a folder with a `SKILL.md` (front matter `name` and
`description`: what it does and when to use it) and at least one `bench/` case.

Cursor-only workflow skills (`diagnose-training-run`, `sim-real-observation-gap`,
and `deploy-policy-to-jetracer`) live separately under [`.cursor/skills/`](../.cursor/skills/)
and are not part of `skill_bench`.
