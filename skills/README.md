# Skills

Written procedures the Robot Lab assistant follows for the lab's recurring
jobs (see "Skills" in `docs/self-improvement-loop-plan.md`). The agent bridge
lists every `skills/<name>/SKILL.md` in its prompt from the file's front
matter (`name`, `description`) and reads the whole file when a request matches.
Cursor can read them too.

Each skill has a `bench/` folder of cases: a starting state, a request, and the
automated checks that decide whether the skill worked. Cases are run by hand
for now; the `skill_bench` runner that has the assistant run them and scores
the result is phase 2d.

| Skill | Status | Benchmark cases check |
|---|---|---|
| [`import-robot`](import-robot/SKILL.md) | written; case `go1` | manifest validates; tasks register; a short training run starts, exports and records clips |
| [`author-task`](author-task/SKILL.md) | written; cases `aliengo`, `booster_t1`, `kuka_iiwa14` | model fetched with its license; tasks register; robot holds up under zero actions; no NaNs under random actions; a short run raises the reward |
| `develop-curriculum` | planned | curriculum validates; stages warm-start; gates use available metrics |
| [`design-reward`](design-reward/SKILL.md) | written; cases `aliengo_bounce`, `openbeni_jump_roll` | design lints; it changes the intended terms only; every term stays finite; a short run trains without NaNs |
| `change-ui` | planned | type check and build pass; scripted browser task succeeds |
| `create-metric` | planned | the metric registers, computes on stored evals, and passes the replay checks |
| `create-skill`, `improve-skill` | planned | the new or edited skill's own benchmark score |

A new skill is a folder with a `SKILL.md` (front matter `name` and
`description`: what it does and when to use it) and at least one `bench/` case.
