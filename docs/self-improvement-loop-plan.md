# Self-improvement loop: experiments for every kind of change

Status: **phase 2a built** (the experiment engine for design arms, see
Phases); the rest is a plan. Phase 2 of the in-app assistant work (phase 1,
the chat panel and agent bridge in `agent/`, is done).

## Goal

A loop that improves the lab with evidence rather than opinion:

1. A change is proposed: by you, the in-app assistant, or SMART-E.
2. It is built on a branch, or as a new design version.
3. An experiment compares it with the current version (the control), and
   optionally with other variants, on metrics fixed before it runs.
4. The result is one of three:
   - **Rejected:** no real improvement. The result is still recorded so the
     same idea isn't retried blindly.
   - **Proposed:** an improvement you accept or reject.
   - **Applied automatically:** a large, clear improvement to a kind of change
     allowed to auto-apply. You are notified and can revert in one click.

Two priorities sit beside the loop itself. One is code changes that make new
robots, and their robot-specific needs, easy to add. The other is skills, the
written procedures the assistant follows, for that and for the loop's other
recurring jobs.

## Decisions already made

| Decision | Choice |
|---|---|
| Changes that may auto-apply | Reward, curriculum and experiment **design versions**, and **skills**. Metrics, robot code and UI changes are always proposed. |
| GPU time for automated experiments | Only when the job queue is otherwise idle. Your jobs always go first. |
| First build | The experiment engine with design and training arms, plus robot extension points. |
| Model provider | Anthropic API (`ANTHROPIC_API_KEY`), as for the bridge and SMART-E. No Cursor dependency. |
| Where code edits happen | A git worktree and branch per session, never the live checkout. |
| How accepted code reaches `main` | As a GitHub pull request in the lab repo, `frenb/rl-robotlab` (`LAB_REPO`, see "Code changes become pull requests"). Nothing in git is changed on `main` directly. |

## What exists to build on

- **SMART-E** (`rl_agent/madscientist/`) has the proposal life cycle
  that runs the loop. A researcher writes proposals with `experiment_arms` and
  `success_criteria`, a judge scores them against a rubric, and the user
  decides through the dashboard Lab page or email. The orchestrator queues
  arms × seeds as TRAIN jobs, and the outcome ingester turns finished jobs
  into verdicts. Limits: arms only vary the car's experiment-design settings,
  and the code-change path depends on Cursor and has never run end to end
  (see `madscientist-autonomous-codegen.md`).
- **Statistics:** `/api/v1` arm stats with `n_trials`, mean, median, standard
  deviation and a 95% confidence interval, and `compare_models` with Welch's
  t-test.
- **Curricula** (`rl_agent/curriculum/`): stages, gates on eval metrics,
  versioned definitions, and a run copy that each run keeps.
- **Design versioning:** reward and experiment designs are versioned, and jobs
  record the version they used.
- **Robot manifests** (`robots/<id>/robot.yaml`): engine, supported features,
  job types, curriculum carry rules, gate metrics and stage settings.
- **The agent bridge** (`agent/`): an Anthropic loop over the 68 console MCP
  tools, with approval cards for anything that isn't read-only, and a chat
  panel on every app page. `review_media` lets it look at clips.

## Architecture

```mermaid
flowchart TB
  subgraph Proposers
    You[You]
    Assistant[In-app assistant]
    MS[SMART-E researcher]
  end
  Proposers --> Change["Change<br/>(branch + commit, or design version)"]
  Change --> Experiment["Experiment<br/>control + arms, pre-registered plan"]
  Experiment --> Engine["Experiment engine<br/>(Python service, Mongo)"]
  Engine -->|"training arms"| Queue["Job queue<br/>(idle-only priority)"]
  Engine -->|"replay, agent tasks"| Evaluators
  Queue --> Workers["Workers<br/>(run each job at its arm's commit)"]
  Workers --> Results[(eval results, metrics)]
  Evaluators --> Results
  Results --> Decide["Decision<br/>effect, confidence interval, guardrails"]
  Decide -->|reject| Notes[Research notes]
  Decide -->|propose| Inbox["Lab page: accept / reject"]
  Decide -->|"auto-apply"| Apply["Apply + notify<br/>one-click revert"]
  Inbox --> Apply
```

- **Experiment engine:** a new Python service next to the curriculum runner
  (`rl_agent/experiments/`). It reads and writes Mongo and queues jobs through
  the existing queue. It computes nothing on the GPU itself.
- **Code-writing** stays in the host-side agent bridge, because it needs git
  worktrees, builds and docker on the host.
- **Applying** a change is done by a host-side applier. It runs in the bridge
  at first and can become its own watcher later.

## Data model

### `experiments` collection

```text
_id, title, robot, kind            # kind: design | robot_code | metric | ux | skill | skill_meta
hypothesis                         # one sentence, written before running
control:  { label, change }
arms:     [{ label, change }]      # 1..N
change:   { git_sha?, branch?, reward_design?: {id, version}, curriculum?: {id, version},
            experiment_design?: {id, version}, skill?: {name, version}, metric?: {name, version},
            stage_settings?: {...}, gym?, init_checkpoint? }
plan:                               # fixed before the first job is queued
  primary_metric, direction         # e.g. jump_landing_rate, higher
  min_effect                        # smallest change that counts, in metric units
  auto_threshold                    # min_effect for auto-apply (lower CI bound must clear it)
  guardrails: [{ metric, max_regression }]
  seeds, eval_trials, budget_updates, early_stop
  evaluator                         # train_eval | replay | agent_tasks | skill_bench
status:  draft -> queued -> running -> analyzing -> rejected | proposed | applied | reverted | failed
         # changes in git: proposed -> accepted -> pr_open -> merged -> deployed  (or pr_closed)
pr:      { repo, number, url, branch, head_sha, state, checks, merged_sha?, opened_at, merged_at? }
jobs:    [{ arm, seed, job_id, role }]
results: { per_arm: {...stats}, effects: [{ arm, delta, ci_low, ci_high, p }], guardrails: [...] }
decision: { verdict, reason, decided_by: auto|user, at }
apply:   { actions: [...], revert: [...], applied_sha?, notified_at? }
origin:  { by: user|assistant|madscientist, proposal_id?, session_id? }
```

SMART-E's `proposals` keep their research and judge role. An
approved proposal creates an experiment, and the experiment's outcome flows
back into the proposal and its research notes.

### Re-using control results

Training is expensive, so a control arm whose change matches a finished run
can reuse that run's eval results instead of retraining. A match means the
same commit, design versions, gym, stage settings and seed count. The engine
looks for matches before queueing.

## Running arms at different code versions

The trainers run straight from the bind-mounted `rl_agent/` folder, so today
every job runs whatever is checked out.

- Jobs get a `code_ref` (git sha). The MuJoCo-based workers (MicroDuck,
  OpenBeni) already start training as a separate process
  (`mjlab_core/worker.py`, `python <train_entry>` with a working folder). For a
  job with a `code_ref`, the worker:
  1. creates or reuses `/shared_tmp/worktrees/<sha>` (`git worktree add`);
  2. runs the trainer from there, with `PYTHONPATH` pointing at the
     worktree's `rl_agent`.
- Third-party robot packages installed in the image (for example `beni_rl`)
  have to come from the worktree too: put the worktree's
  `third_party/<robot>/python` first on `PYTHONPATH`. Changes to Python
  dependencies are out of scope for experiment arms: they need an image rebuild.
- The car trainer runs everything in one process, so car arms that change code
  run one at a time on a restarted trainer, or wait for a later phase.
  Design-only car arms work immediately.
- Each job records the sha it ran, so a result can always be traced to its code.

## Evaluators, by kind of change

| Kind | Evaluator | Primary metrics | Guardrails |
|---|---|---|---|
| Reward, curriculum, experiment design | `train_eval`: each arm × seeds trains, then is evaluated with a fixed number of trials | the robot's gate metrics (for example `fall_rate`, `jump_landing_rate`, the car's score) | time to reach the gate, other gate metrics |
| Robot integration code | Automated tests first; then `train_eval` on a short budget against that robot's baseline | the baseline's main metric | tests, export still works, clip and eval jobs still run |
| New metric | `replay`: re-score finished models and evals; no training | separates known good and bad models; steady across seeds (low spread for the same model); agrees with your labels where you've given them | cost to compute |
| UI change | `agent_tasks`: the assistant does scripted tasks in a browser on each arm's preview build | task success, steps, time | screenshot diffs on key pages, accessibility check, build size |
| Skill | `skill_bench`: run the assistant on the skill's benchmark cases with version A, then B | share of cases passing automated checks; downstream metric where there is one | tokens and time per case |
| Skill for improving skills | `skill_bench` one level up | average gain it produces on other skills' benchmarks | — |

UI changes and metrics are always proposed, never auto-applied. For UI, an
experiment can also show you both versions side by side and record your pick
as a preference result.

## Deciding

Fixed before the first job runs:

1. **Effect:** each arm minus the control on the primary metric, with a 95%
   confidence interval: Welch's t-test across seeds, or a bootstrap when there
   are few seeds.
2. **Verdict:**
   - **Rejected:** the interval includes zero, or the improvement is below
     `min_effect`.
   - **Proposed:** the lower end of the interval clears `min_effect`, and every
     guardrail is within its allowed regression.
   - **Auto-apply:** proposed, and the lower end also clears `auto_threshold`,
     and the kind is allowed to auto-apply (design versions, skills), and
     nothing is training on the parts it changes.
3. **More than one arm:** the threshold for each comparison with the control
   is adjusted (Holm), so running many arms doesn't create false wins.
4. **Early stopping:** budget checkpoints (for example 25%, 50%, 100%) drop
   arms that are clearly worse. Arms are never promoted early.

Thresholds per robot and kind live in `robot.yaml` under `experiments:`, with
global defaults. They are deliberately left to be decided per metric.

## Applying and reverting

| Kind | Apply | Revert |
|---|---|---|
| Design version | Make it the default for its gym or curriculum; future jobs use it | Restore the previous default |
| Skill | Open a pull request for the new version with auto-merge on green checks | A revert pull request |
| Code (robot, metric, UI) | Open a pull request when you accept; deploy after you merge it | A revert pull request, then deploy |

Every apply records its revert actions before it runs.

### Code changes become pull requests

When you accept a change that lives in git (robot integration code, a metric,
a UI change, a skill), the applier opens a pull request in the lab repo
instead of merging anything itself. Importing a new robot is the typical case:
the import's code is proven by its experiment, and accepting it opens one
pull request with the robot's folder, manifest and any shared-code changes.

1. **Accept** on the Lab page (or in chat), or auto-apply for a skill.
2. **Push** the arm's worktree branch to `LAB_REPO` as
   `lab/<experiment id>/<slug>`, rebased on the current `main`. A rebase
   conflict stops here and marks the experiment `pr_conflict` with the files
   involved, so the assistant can rework it.
3. **Open the pull request** through the GitHub REST API with `GITHUB_TOKEN`
   from `.env`, or the host's `gh` login. No Cursor dependency.
   - Title: the experiment title.
   - Body: hypothesis, arms, the results table with confidence intervals,
     guardrails, links to the experiment, run and compare pages, test results,
     and the revert plan.
   - Labels: `lab`, `kind:<kind>`, `robot:<id>`.
   - Skills only: auto-merge turned on, so the pull request merges when its
     checks pass.
4. **Track** it. A watcher polls open lab pull requests and mirrors their
   state (checks, review, merged or closed) onto the experiment and the Lab
   page, which links to the pull request.
5. **Deploy** after merge. Once training is idle, the host pulls `main`,
   rebuilds the app or images if their files changed, and restarts the
   affected services, then marks the experiment `deployed` with the merged
   sha. This is the deploy watcher from `madscientist-autonomous-codegen.md`
   phase 1.
6. **Closed without merging:** the experiment becomes `pr_closed` and nothing
   is applied; the branch is kept for reference.

The pull request is the record of every code change the loop makes. A
required check runs the tests and refuses changes to the forbidden paths (the
experiment engine, the applier, the deploy watcher, secrets). Auto-applies send a
notification (the Lab page and email, through SMART-E's
`email_bridge`) with the evidence and a revert link. Nothing restarts while a
job is running.

## Robot extension points (first priority)

The OpenBeni jump work (Nov 21) needed stage settings, a clip-renderer change,
a status reader and a run-page row, and each landed in shared code. Make these
standard slots that a robot fills in:

| Slot | Where | Status |
|---|---|---|
| Stage settings | `robot.yaml` `curriculum.stage_settings`, applied by `mjlab_core/stage_settings.py` | exists; split per-robot keys into robot-owned handlers |
| Gate metrics | `robot.yaml` `curriculum.gate_metrics`, computed by the robot's eval hook | exists |
| Metric plugins | `rl_agent/<robot>/metrics.py` registering named metrics computed from eval rollouts or run files | new |
| Clip director | `director(raw_env, checkpoint)` in `rl_agent/<robot>/` | exists |
| Run status readers | a per-robot reader on the server (for example OpenBeni's jump status) behind a generic `robot_status` field | new; move `jumpStatus` there |
| UI panels | `dashboard/app/src/robots/<id>/`, registered by slot (run-page rows and tabs, model cards, launch fields), declared in `robot.yaml` `ui:` | new |
| Worker hooks | `rl_agent/<robot>/hooks.py`: before and after training, extra job types | partly (`cfg_hook.py`) |

An importer adds a folder with these files and a manifest; the shared pages
read the manifest and never name a robot.

## Skills

Skills live in `skills/<name>/SKILL.md` in the repo, are versioned in git, and
are loaded by the agent bridge (and readable by Cursor). Each has a
`bench/` folder of cases: a starting state, a request, and automated checks.
(Cursor-only workflow skills — `diagnose-training-run`,
`sim-real-observation-gap`, and `deploy-policy-to-jetracer` — live separately
under `.cursor/skills/` and are not part of `skill_bench`.)

First set:

| Skill | Status | Benchmark cases check |
|---|---|---|
| `analytic-gates` | built (`wcourse_gates` case) | Unity Goal-N → SI `goals.json`; visual-only geoms; signed-distance crossing with reset seeding; `goal_reached` / `goal_time_cost` wired; finite under zero/random actions |
| `import-robot` | built (`go1` case; 6 robots imported) | manifest validates; tasks register; a short training run starts, exports and records clips |
| `import-gym` | built (`list_parkour`, `runnable_wcourse` cases) | catalog listing has environment and task copy; Gyms collection groups by task; listed gyms do not train; runnable gyms select on launch |
| `author-task` | built (`aliengo`, `booster_t1`, `kuka_iiwa14` cases) | the model is fetched with its license; tasks register; the robot holds up under zero actions (stands for quadrupeds, ≥ 1 s for dynamic bipeds, holds pose for arms); no NaNs under random actions; a short run raises the reward |
| `develop-curriculum` | built (`go1_push_curriculum`, `openbeni_jump_curriculum` cases) | capabilities and baselines checked; same-task/atomic carry and non-cap length gates respected; `dry_run` passes; saved without auto-starting |
| `design-reward` | built (`aliengo_bounce`, `openbeni_jump_roll` cases) | design lints; a short run trains without NaNs; it changes the intended terms only |
| `change-ui` | built (`app_ui_change`, `fullstack_robot_panel` cases; browser automation `agent_tasks` in phase 2e) | type check and build pass; robot-agnostic + theme rules respected; route renders cleanly |
| `create-metric` | built (`mjlab_rollout_metric`, `robot_extra_metric` cases; `replay` evaluator in phase 2e) | finite output & edge cases tested; `gate_metrics` & direction registered; separates weak vs strong checkpoints |
| `create-skill`, `improve-skill` | built (`new_repo_skill`, `fix_skill_regression` cases; automated `skill_bench` runner in phase 2d) | overlap/evidence checked; single-line front matter & grounded refs; `bench/` cases & `skills.test.js` pass without regression |
| `deploy-sentis-gym` | built (`home_track_sentis` case) | clone of a gym scene; ROS stripped only on the `-sentis` copy; 31×2 ONNX and `.sentis` bound; source scene stays on ros-server |

**Built (Nov 23, expanded Nov 29): `import-robot`, `go1` case + 6 robots imported.**

- `skills/README.md` indexes the set; the bridge lists each
  `skills/<name>/SKILL.md` in its prompt from the front matter and reads the
  file when a request matches (`skillLines` in `agent/src/agent.js`).
- `skills/import-robot/`: `SKILL.md` (the procedure), `templates/mjlab/` (the
  manifest, compose overlay and worker plugin, about fifteen small files with
  `{{placeholders}}`), `robot-index.yaml`, and `bench/go1.yaml`.
- Shared code the templates sit on, all new files in `rl_agent/mjlab_core/`:
  `train_entry.py` (mjlab's own `train` with the reward and experiment design
  hooks), `export.py` (ONNX for any mjlab task), `task_listing.py` (what a
  worker's `list_tasks.py` prints) and `gyms.py` (`TaskGyms`, gym sync by a
  task-id pattern). Manifests gained `default_task` and `task_pattern`.
- MCP tools (`mcp/console/src/tools/robots.js`): `scaffold_robot` (render and
  write, dry run, refuses to overwrite, validates the manifest after writing),
  `start_robot_worker`, `run_robot_tests`, `check_robot` (manifest, plugin files,
  worker heartbeat, gyms, seeded designs, then the smoke job's finish, ONNX,
  export check and clips on disk) and `start_robot_smoke` (a 30-iteration,
  512-env TRAIN job with clips).
- Shared code that named robots now reads the manifests: MCP media roots,
  the reward-spec tool's robot list, the dashboard's worker logs and spec
  default task, and the registry tests. `curriculum-runner` and
  `experiment-engine` also reload manifests each tick without needing a restart.
- Imported robots: six mjlab robots now run in the lab on `beni_trainer` —
  Unitree Go1 (`go1`, 48 obs / 12 act), Unitree G1 (`g1`), Unitree Aliengo
  (`aliengo`), Pupper V3 (`pupper`), Unitree Qmini (`qmini`), and LimX TRON1
  (`tron1`, 36 obs / 8 act) — each with `robots/<id>/robot.yaml`,
  `rl_agent/<id>/`, and `compose/<id>.yml`. All six passed plugin tests, smoke
  training, ONNX export + validation, clip recording, and trained policies
  (`go1`, `g1`, `pupper`, `qmini` passed curricula; `tron1` and `aliengo`
  trained and rendered progression clips).

Not yet: the automated `skill_bench` runner (phase 2d), templates for
non-mjlab robots, and `Start-Stack.ps1` picking up imported robots' overlays
(workers are started with `start_robot_worker` or `-f compose/<id>.yml`).

**Built (Nov 23, expanded Nov 29): `author-task`, 3 templates, 3 bench cases.**
`import-robot` needs tasks that already exist; most robots with public MuJoCo
models (`model_only` in `skills/import-robot/robot-index.yaml`) have none. This
skill writes them.

- `skills/author-task/`: `SKILL.md`, three templates (`quadruped_velocity`,
  `humanoid_velocity`, `arm_reach`), and bench cases `bench/aliengo.yaml`,
  `bench/booster_t1.yaml`, and `bench/kuka_iiwa14.yaml`.
- Shared code, new files in `rl_agent/mjlab_core/`: `mjcf_prep.py` prepares a
  raw model at load time (floor, motors and sensors removed; the IMU sensors
  the velocity task reads added; margins zeroed; collision geoms and feet
  named; PD gains from armature and a natural frequency; standing height from
  the default pose), `reach.py` (arm target command and reward), and
  `task_check.py` (judges standing by balance type: quadrupeds must stand,
  dynamic bipeds `BALANCE = "dynamic"` must stay up a median 1 s under held
  joints, arms must hold pose; includes tracebacks on failure). `train_entry.py`
  and `export.py` put `rl_agent/` on the import path so packages written into
  `rl_agent/<id>/tasks` load.
- MCP tools (`mcp/console/src/tools/tasks.js`): `fetch_robot_model` (a model
  folder from GitHub at a pinned commit, with its license and a
  `SOURCE.txt`), `scaffold_task` (dry run, refuses to overwrite, emits float
  default poses so `reset_joints_by_offset` doesn't hit Long/Float errors) and
  `check_task` (in a running `beni_trainer` container, never OpenBeni's).
- Authored and imported into the lab: Unitree Aliengo (`rl_agent/aliengo/tasks`,
  `quadruped_velocity`, 14 Hz gains), Pupper V3 (`rl_agent/pupper/tasks`,
  `quadruped_velocity`), Unitree Qmini (`rl_agent/qmini/tasks`,
  `humanoid_velocity`), and LimX TRON1 (`rl_agent/tron1/tasks`,
  `humanoid_velocity`, 18 Hz gains).
- Authored as unimported bench packages: Booster T1 (`rl_agent/booster_t1/tasks`,
  Menagerie, Apache-2.0; up 2.0 s, reward -3.6 to -1.0 in 60 iterations) and
  KUKA iiwa 14 (`rl_agent/kuka_iiwa14/tasks`, Menagerie, BSD-3; joint2 sags
  0.15 rad, reward 1.9 to 17.1).

Still to come: a lift/grasp template for arms with grippers, and importing
Booster T1 and KUKA iiwa 14.

**Built (Nov 24): `design-reward`, cases Aliengo and OpenBeni.** A design for
an mjlab robot (a `TERMS` delta on a task's reward) from a behaviour and its
evidence: write down the intended terms first, then check the design against
them.

- `skills/design-reward/`: `SKILL.md` and `bench/aliengo_bounce.yaml` (a
  custom vertical-bounce term plus a stronger `foot_clearance`) and
  `bench/openbeni_jump_roll.yaml` (two roll weights doubled on the 35-term
  jump task, without restating the rest).
- `reward_design.lint` returns the `plan` (drop / override / add) when it
  knows the task's terms, so `lint_reward_design` shows what a design changes.
- `task_check.py --reward-design --design-plugin` applies a design through
  the robot's own `reward_design.py` and checks that it applies (with each
  touched term's weight and params before and after), that every term stays
  finite under random actions (with each term's mean weighted value), that
  custom terms never raise (in training they'd silently give 0), and that a
  short run stays finite. The standing checks are skipped: they test the model.
- MCP: `check_reward_design` (saved design or unsaved code; any mjlab robot,
  OpenBeni's in another `beni_trainer` container) and
  `get_reward_term_catalog` for any mjlab robot, not just MicroDuck.
- Found while running the cases: OpenBeni's jump reward falls from scratch
  (-31 to -82 in 60 iterations on its own terms), so a design's short run is
  judged on staying finite and its trend is compared against `TERMS = {}`;
  and a JSON list against a task's tuple is not an edit.
- Also used in ongoing locomotion tuning (e.g. `tron1-straighter-walk`,
  `qmini-straighter-walk`, `g1-clearer-gait`).

Not yet: automated `skill_bench` execution (phase 2d), and running the
proposed experiment end-to-end inside the bench cases.

**Built (Nov 30): `develop-curriculum`, cases Go1 and OpenBeni.** Designs,
validates and launches multi-stage performance-gated curricula over the
existing `curricula.js` MCP tools (`get_curriculum_capabilities`,
`create_curriculum`, `start_curriculum_run`).

- `skills/develop-curriculum/`: `SKILL.md` plus `bench/go1_push_curriculum.yaml`
  (2-stage flat walk → push hardening) and `bench/openbeni_jump_curriculum.yaml`
  (2-stage `Beni-Jump-Flat` balance/recovery → jumping with
  `jump_start_by_update: 1` and `jump_landing_rate` gate).
- Captures the curriculum validator rules (`carry_same_task`, `carry_atomic`,
  inherited `gym`/designs/`budget`, merged `settings`, `early_stop: false`)
  and lessons from TRON1/Qmini (e.g., never setting `mean_episode_length`
  at the episode cap `1000`, checking `get_leaderboard`/`list_models` before
  picking gate values, and using `design-reward` rather than blind retries
  when a stage plateaus).
- `create_curriculum` (`mcp/console/src/tools/curricula.js`) references
  `skills/develop-curriculum/SKILL.md` so Cursor discovers it alongside the
  bridge (`skillLines`).

**Built (Nov 30): `change-ui`, cases `app_ui_change` and `fullstack_robot_panel`.**
Plans, implements, builds and verifies changes to `dashboard/app/src/` and
`dashboard/src/` over `build_dashboard` (`mcp/console/src/tools/dashboard.js`).

- `skills/change-ui/`: `SKILL.md` plus `bench/app_ui_change.yaml`
  (frontend-only change built with `target: "app"` without bouncing the
  container) and `bench/fullstack_robot_panel.yaml` (robot plugin slots
  `dashboard/src/robots/<id>.ts` + `dashboard/app/src/robots/<id>/index.tsx`
  built with `target: "both"`).
- Encodes the dashboard rules: robot-agnostic shared pages (`useRobots()`,
  `robotUi()`), light/dark CSS tokens (`index.css`), strict TypeScript, server
  unit tests (`dashboard/test/`), and browser/API verification after build.
- `build_dashboard` (`mcp/console/src/tools/dashboard.js`) references
  `skills/change-ui/SKILL.md` alongside the bridge (`skillLines`).

**Built (Nov 30): `create-metric`, cases `mjlab_rollout_metric` and `robot_extra_metric`.**
Adds an evaluation metric end-to-end across `mjlab_core/evaluate.py` (or a
robot's `extra_metrics` in `rl_agent/<id>/evaluate.py`), `robots/<id>/robot.yaml`
(`curriculum.gate_metrics`), `rl_agent/experiments/model.py` (`LOWER_IS_BETTER`),
and `dashboard/src/api/{models,compare}.ts` (`MJLAB_METRICS`, `AGGREGATE_METRICS`),
verified with unit tests and weak-vs-strong checkpoint separation.

- `skills/create-metric/`: `SKILL.md` plus `bench/mjlab_rollout_metric.yaml`
  and `bench/robot_extra_metric.yaml`.

**Built (Nov 30): `create-skill` and `improve-skill`, completing the first skill set.**

- `skills/create-skill/`: `SKILL.md` plus `bench/new_repo_skill.yaml` (overlap
  check, grounded MCP/code inspection, single-line front matter for
  `skillLines()`, `bench/` case authoring, `skills/README.md` +
  `agent/test/skills.test.js` wiring).
- `skills/improve-skill/`: `SKILL.md` plus `bench/fix_skill_regression.yaml`
  (separate skill defects from code bugs, add `bench/` regression check first,
  keep rules general rather than overfitting, verify all existing bench cases).

Not yet: automated `skill_bench` execution (phase 2d), the `agent_tasks`
browser evaluator (phase 2e), and the `replay` evaluator over stored
rollouts (phase 2e).

## Phases

### Phase 2a: experiment engine for design arms

- `rl_agent/experiments/`: the data model, the engine loop, the `train_eval`
  evaluator, statistics, the decision rules and control reuse.
- The queue gets an `idle-only` priority for experiment jobs.
- MCP tools: `create_experiment`, `list_experiments`, `get_experiment`,
  `decide_experiment`, `revert_experiment`.
- App: an Experiments view in the Lab page, with arms, effect and confidence
  interval charts, guardrails, and accept, reject and revert buttons.
- Applying and auto-applying for design versions.

Acceptance:
- An experiment with two OpenBeni curriculum arms (for example
  `jump_start_by_update` 1 against 9000) runs on a short budget, produces a
  verdict with a confidence interval, and applies or proposes correctly.
- A guardrail regression blocks the apply.
- Control reuse skips retraining when a matching run exists.

**Built (Nov 22).** What exists and how it behaves:

- `rl_agent/experiments/`: `model.py` (document shape, statuses, the run
  fingerprint), `stats.py` (Welch interval and Holm, pure Python),
  `decide.py` (effects, guardrails, verdict), `engine.py` (the state machine),
  `store.py` (Mongo) and `service.py`, run as the `experiment-engine` compose
  service on the curriculum runner's image. Tests: `test_experiments.py`
  (stats, decisions, the full queue → eval → decide → accept → apply → revert
  path, auto-apply, guardrail block, control reuse, cancel, failed seeds).
- Kinds and robots: `kind: design` on mjlab robots (MicroDuck, OpenBeni). An
  arm's change is any of `reward_design_id`, `experiment_design_id`,
  `stage_settings`, `init_checkpoint`; design versions are frozen when the
  experiment starts, and a run that trained on another version counts as a
  failed seed.
- Each arm × seed is a TRAIN job (`seed` 1..n, the same seeds in every arm)
  and an EVAL of its checkpoint; the eval's `eval_results` are the sample. An
  arm needs 2 finished seeds or the experiment fails.
- Deciding: intervals at the Bonferroni level `1 - alpha / arms` with
  Holm-adjusted p-values; an arm is a candidate when adjusted p < alpha, the
  lower end clears `min_effect`, and every guardrail's mean worsening is
  within `max_regression`. The best candidate is proposed, or applied when its
  lower end also clears `auto_threshold`.
- Idle priority: `priority: "idle"` jobs sort after every other job
  (`job_queue.queue_order`), and wait 90 s after any job ends so the
  curriculum runner and the engine can queue follow-ups first. A running idle
  job is not preempted.
- Control reuse: any arm whose fingerprint (robot, gym, task, budget, frozen
  design versions, stage settings, warm start, eval options) and seed match
  a finished experiment run reuses its TRAIN and EVAL. Not yet keyed on code
  version (needs `code_ref`, phase 2b).
- Applying a design arm writes the gym's `default_reward_design_id`,
  `default_experiment_design_id`, `default_init_checkpoint` and the new
  `default_stage_settings`, for whatever the arms varied, plus
  `defaults_from`. The launch form preselects them and new mjlab TRAIN jobs
  on that gym get the default stage settings (`use_gym_defaults: false`
  opts out). Revert restores the recorded previous values, and refuses when
  `defaults_from` shows a later change.
- API: `GET/POST /api/v1/experiments`, `GET /api/v1/experiments/:id`,
  `POST /api/v1/experiments/:id/action` (start, cancel, accept, reject,
  revert, delete). MCP: the five tools above. App: Lab → Experiments, and
  `/lab/experiments/<id>` with the plan, effect chart, arms with per-seed
  values, guardrails, what was applied, and the jobs grid.

Not yet: early stopping at budget checkpoints, per-robot thresholds under
`robot.yaml` `experiments:`, auto-apply notifications (Lab page and email),
car (SAC) arms, and a create form in the app (experiments are created from
chat or the API).

### Phase 2b: robot extension points

- Metric plugins, run status readers, UI panel slots and worker hooks, with
  OpenBeni moved onto them (jump status, the clip director, stage settings) as
  the proof.
- `code_ref` jobs: the per-commit worktree runner for the MuJoCo-based workers.

Acceptance:
- OpenBeni's jump-specific code lives only under its robot folders, and the
  shared pages and worker name no robot.
- Two arms at different commits train at the same time and record their sha.

### Phase 2c: workspace tools and branch preview in the bridge

- File, search, edit and command tools (allowlisted, repo-scoped, `.env` and
  secrets blocked), a worktree per session, and a preview Vite server.
- Accepting a change opens a pull request in `LAB_REPO`; the pull request
  watcher, the deploy-after-merge step, and revert pull requests.
- A required GitHub check: tests plus the forbidden-path check.
- Guardrails: a bridge access token and a monthly spend cap.

Acceptance:
- From the chat, a UI change is made on a branch and previewed. Accepting it
  opens a pull request with the evidence in its body. Merging it on GitHub
  deploys it once idle. A revert pull request undoes it. `/app` is never broken.

### Phase 2d: skills and skill benchmarks

- The skill registry and runner (`skill_bench`), the first skill set and their
  cases, and auto-apply for skills.

**Built (`agent/src/skill_bench.js`): registry, static grounding, and sandboxed `skill_bench` runner.**
- `listAllSkills()` / `inspectSkill()` validate front matter, `.cursor/rules/skills.mdc` sync, repo path and tool references, and parse every `skills/*/bench/*.yaml` via a zero-dependency YAML parser (`parseYaml`).
- `runSkillBench()` executes `bench/*.yaml` cases in a sandboxed dry-run harness (`createBenchSandbox()`: overrides `read_file` for candidate `SKILL.md`, forces `dry_run: true` on `create_*`/`scaffold_*`, simulates mutating calls) and evaluates deterministic trace invariants (`evaluateBenchTrace()`), supporting single-arm and A/B `control` vs `candidate_text` scoring.
- Exposed in the agent bridge Toolbox (`agent/src/server.js`) as `list_skills`, `check_skill`, and `bench_skill`. Tests: `agent/test/skill_bench.test.js`.

Acceptance:
- An `improve-skill` run on `design-reward` produces a new version whose
  benchmark score is measured against the old one, and it is applied or
  rejected by the decision rules.

### Phase 2e: metric and UI evaluators

- The `replay` evaluator for metrics, and the `agent_tasks` evaluator with
  scripted browser tasks, screenshot diffs and side-by-side preference.

Acceptance:
- A new metric is checked on stored evals and proposed with its evidence.
- A UI change is compared on scripted tasks and proposed.

### Phase 2f: connect SMART-E

- Approved proposals create experiments; outcomes and verdicts feed research
  notes; the researcher can propose any kind of change, not just car settings.

## Risks

- **GPU time.** OpenBeni runs at about 10 s per update; a 3-arm × 3-seed
  experiment can take days on one machine. Mitigations: idle-only scheduling,
  short proxy budgets before full runs, early stopping, control reuse. Remote
  GPUs (robot-ingestion plan phases R2 and R3) would help most.
- **Noisy metrics with few seeds.** Pre-registered thresholds and adjusting for
  multiple arms keep false wins down; some changes will need more seeds than
  the budget allows and should come back as "not enough evidence".
- **Auto-applied skills changing behaviour broadly.** A skill's benchmark only
  covers its cases. Keep the cases growing from real sessions, and record each
  skill version in every session that uses it.
- **Self-modification breaking the loop.** Code changes always go through a
  branch, tests and preview; the experiment engine and the applier are on the
  forbidden list for automatic edits.

## Open questions

- `min_effect` and `auto_threshold` per metric and robot.
- How many seeds a design experiment needs before it can auto-apply.
- Whether experiments may use remote GPUs, and with what spend cap.
- Which scripted UI tasks make up the first UI benchmark.
