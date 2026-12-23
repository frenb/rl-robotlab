# RL Robot Lab

[![CI](https://github.com/frenb/rl-robotlab/actions/workflows/ci.yml/badge.svg)](https://github.com/frenb/rl-robotlab/actions/workflows/ci.yml)

**A multi-robot reinforcement learning lab: onboard any simulated robot, iterate on rewards and gated curricula, run controlled experiments, and train policies toward real hardware with an embedded AI research assistant.**

From a 1/18-scale autonomous car in Unity 6.6 to bipeds, wheel-legged jumpers, quadrupeds, and humanoids in MuJoCo Warp (`mjlab`), RL Robot Lab turns RL training into a repeatable engineering loop with live progression clips, MongoDB-backed experiment tracking, and full MCP + in-app agent control.

---

## Watch Robots Learn: Iteration 0 to N

Every training run automatically renders labeled checkpoint clips (`clip_<N>.mp4` / `.gif`) and stitches training progressions from random initialization at iteration `0` through multi-stage curricula up to iteration `N`:

<table>
  <tr>
    <td width="50%" align="center" valign="top">
      <img src="docs/images/progress/openbeni-jump-0-to-19499.gif" width="400" alt="OpenBeni learning from balance at iteration 0 through shove recovery to jumping at iteration 19,499">
      <br>
      <b>OpenBeni — Jumping Curriculum (<code>0 → 19,499</code>)</b>
      <br>
      <sub>7-DoF wheel-legged jumper · <code>mjlab + PPO (GRU-512)</code> · 3-stage gated curriculum (Balance → Shove Recovery → Jumping) · <b>0% fall rate</b>, 84.9 mean return</sub>
    </td>
    <td width="50%" align="center" valign="top">
      <img src="docs/images/progress/roboracer-10-to-45587.gif" width="400" alt="Roboracer car learning from step 10 wall collisions to full laps at step 45,587">
      <br>
      <b>Roboracer (JetRacer) — Autonomous Driving (<code>10 → 45,587</code>)</b>
      <br>
      <sub>1/18-scale car · <code>Unity 6.6 + TF-Agents SAC / AWAC</code> · 29 lidar rays + speed + sideslip · return <b>23.4 → 78.1</b> (100 goals/ep on <code>donut</code>, 60.1 on <code>donut_no_hint</code>)</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center" valign="top">
      <img src="docs/images/progress/g1-0-to-7998.gif" width="400" alt="Unitree G1 humanoid learning from falling at iteration 0 to walking upright at iteration 7,998">
      <br>
      <b>Unitree G1 — Humanoid Locomotion (<code>0 → 7,998</code>)</b>
      <br>
      <sub>29-DoF humanoid · <code>mjlab 1.6 + PPO</code> · 2-stage curriculum (Flat walk → Flat refine) · <b>0% fall rate</b>, 96.4 mean return</sub>
    </td>
    <td width="50%" align="center" valign="top">
      <img src="docs/images/progress/tron1-0-to-11996.gif" width="400" alt="LimX TRON1 biped learning from iteration 0 to iteration 11,996">
      <br>
      <b>LimX TRON1 — Point-Foot Biped (<code>0 → 11,996</code>)</b>
      <br>
      <sub>8-DoF sole-foot biped · <code>mjlab + PPO</code> · 4-stage curriculum · <b>0% fall rate</b>, 93.4 mean return</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center" valign="top">
      <img src="docs/images/progress/qmini-0-to-13995.gif" width="400" alt="Unitree Qmini biped learning from iteration 0 to iteration 13,995">
      <br>
      <b>Unitree Qmini — 3D-Printable Biped (<code>0 → 13,995</code>)</b>
      <br>
      <sub>10-DoF biped · <code>mjlab + PPO</code> · 5-stage curriculum · <b>0% fall rate</b>, 63.6 mean return</sub>
    </td>
    <td width="50%" align="center" valign="top">
      <img src="docs/images/progress/go1-0-to-9997.gif" width="400" alt="Unitree Go1 quadruped learning from iteration 0 to iteration 9,997">
      <br>
      <b>Unitree Go1 — Quadruped Trot (<code>0 → 9,997</code>)</b>
      <br>
      <sub>12-DoF quadruped · <code>mjlab 1.6 + PPO</code> · 3-stage curriculum · <b>0% fall rate</b>, 89.4 mean return</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center" valign="top">
      <img src="docs/images/progress/openbeni-walk-0-to-3999.gif" width="400" alt="OpenBeni wheel-legged robot learning balance and shove recovery from iteration 0 to 3,999">
      <br>
      <b>OpenBeni — Walk &amp; Shove Recovery (<code>0 → 3,999</code>)</b>
      <br>
      <sub>7-DoF wheel-legged · <code>mjlab + PPO (GRU-512)</code> · Balance → Shove Recovery · <b>0% fall rate</b>, 93.5 mean return</sub>
    </td>
    <td width="50%" align="center" valign="top">
      <img src="docs/images/progress/pupper-0-to-4498.gif" width="400" alt="Pupper V3 quadruped learning from iteration 0 to iteration 4,498">
      <br>
      <b>Pupper V3 — Open-Source Quadruped (<code>0 → 4,498</code>)</b>
      <br>
      <sub>12-DoF quadruped · <code>mjlab + PPO</code> · 2-stage curriculum · <b>0% fall rate</b>, 52.6 mean return</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center" valign="top">
      <img src="docs/images/progress/microduck-0-to-1999.gif" width="400" alt="MicroDuck miniature biped learning to walk from iteration 0 to iteration 1,999">
      <br>
      <b>MicroDuck — Miniature Biped (<code>0 → 1,999</code>)</b>
      <br>
      <sub>14-DoF biped · <code>mjlab + PPO</code> · <b>0.98% fall rate</b> (rollers) / 3.0% (flat), 65.6 mean return</sub>
    </td>
    <td width="50%" align="center" valign="top">
      <img src="docs/images/progress/aliengo-0-to-499.gif" width="400" alt="Unitree Aliengo quadruped early training from iteration 0 to iteration 499">
      <br>
      <b>Unitree Aliengo — Authored Task (<code>0 → 499</code>)</b>
      <br>
      <sub>12-DoF quadruped · <code>mjlab + PPO</code> · task authored &amp; imported via <code>author-task</code> + <code>import-robot</code> skills</sub>
    </td>
  </tr>
</table>

<details>
<summary><b>Trained Roboracer SAC Policy Full Lap (3× speed)</b></summary>
<p align="center">
  <img src="docs/images/sac-lap.gif" width="640" alt="A trained SAC policy driving a full lap of the donut course in the Unity gym, with its ray sensors drawn in green">
  <br>
  <sub>Policy <code>7573_step_87314</code> driving a full lap of <code>donut_no_hint</code> in Unity from 29 lidar rays, speed, and sideslip only.</sub>
</p>
</details>

---

## Value Proposition

Most RL robotics codebases are fragile piles of single-robot scripts: changing a reward means editing training code by hand, checking if a policy learned means digging through TensorBoard scalars, and adding a second robot means duplicating the stack.

**RL Robot Lab turns RL engineering into an inspectable, multi-robot lab:**

- **Onboard any new robot or MuJoCo model without boilerplate.** Point SMART-E or Cursor at a GitHub model folder (quadruped, humanoid, or fixed-base arm) or an existing `mjlab` task, and the `author-task` + `import-robot` skills fetch the assets and license, prepare sensors/contacts/PD gains at load time, verify stability and a 60-iteration PPO rise, scaffold the manifest and worker, and queue a smoke run—without editing shared queue, curriculum, experiment, or UI code.
- **One shared console across every robot and physics engine.** Wheeled cars in Unity 6.6 and legged, wheel-legged, and manipulator robots in GPU-accelerated MuJoCo Warp (`mjlab`) share one job queue, one model registry, one curriculum runner, and one web UI driven declaratively from `robots/<id>/robot.yaml`.
- **Visual proof at every checkpoint.** You never guess whether high reward came from reward hacking—every checkpoint records MP4/GIF clips and progression timelapses visible in the Robot Hangar and inspectable by AI agents.
- **Safe, fast iteration before spending GPU hours.** Reward designs lint cleanly, preview exact term diffs (`drop` / `override` / `add`), and pass finite-value and short-PPO sanity checks in simulation before entering the queue.
- **Agent-native operations.** An embedded multi-model assistant (**SMART-E**) and the `roboracer-console` MCP server can import a new robot, author a new task, queue runs, visually inspect clips, diagnose crashes, restart stale workers, and run controlled A/B experiments.

---

## Features & How They Are Used

| Feature | What It Does | How You Use It |
|---|---|---|
| **Robot Hangar & Watch-It-Learn** | Aggregates per-robot skills, maturity stages (*Imported → Smoke test → Trained → Evaluated → Curriculum passed*), active jobs, hero clips, and multi-stage learning strips (`GET /api/v1/hangar`). | Open the **Home** tab (`http://localhost`) for a live fleet overview; click a robot to inspect its full learning timelapse or pin any checkpoint clip as its hero. |
| **Multi-Robot Manifests & Shared Core** | Each robot is declared in [`robots/<id>/robot.yaml`](robots/) with a Compose worker overlay in [`compose/`](compose/) and shared `mjlab_core` training, export, MJCF prep, and clip rendering. | Switch robots in the sidebar or pass `robot` to MCP tools. Onboard a new robot with `skills/import-robot` (`scaffold_robot` → `check_robot` → `start_robot_smoke`). |
| **Performance-Gated Curricula** | Chains `TRAIN → EVAL` stages (`rl_agent/curriculum/`), carrying weights, optimizer, entropy, and observation normalizers via `--agent.resume`, advancing only when evaluation passes metric gates (e.g., `fall_rate`, `mean_return`, `jump_landing_rate`) with per-stage physics settings (`push_force_max`, etc.). | Build or launch multi-stage curricula in the **Curricula** tab or via `create_curriculum` / `start_curriculum_run`; track `Queued` / `Running` / `Paused` / `Passed` / `Missed gate` live. |
| **Versioned Reward & Experiment Designs** | Stores reward overrides (`TERMS` dicts), task reward specs, and trainer hyperparameters in MongoDB with version history, linting, and parity tests (`rl_agent/reward_parity.py`). | Edit designs in the **Design** tab or via `create_reward_design`. Call `lint_reward_design` to preview term changes and `check_reward_design` to verify zero/random rollouts and a short PPO probe before full training. |
| **Controlled Multi-Seed Experiments** | Phase 2a experiment engine (`rl_agent/experiments/`) runs control vs. candidate arms across multiple seeds at idle priority and grades outcomes with confidence intervals. | Launch an experiment in the **Lab** tab or via `create_experiment`, inspect statistical results in **Compare**, and accept or revert changes. |
| **In-App SMART-E Assistant (`Ctrl+/`)** | Multi-model chat panel (`agent/`) supporting Anthropic, OpenAI, Gemini, xAI, and Cursor's catalog (`@cursor/sdk`), with live job-queue sync (`<job_updates>` + live status chips), repo read/grep/edit tools, and `review_media` clip inspection. | Press `Ctrl+/` in the dashboard, ask about any run or model on the current page, request code or reward edits (each edit waits for your diff approval), and monitor job transitions inline. |
| **Autonomous Researcher & Judge** | Background **SMART-E** reads arXiv and the codebase to draft experiment proposals; **JUDG-E** scores them against a rubric before queuing ([`docs/madscientist.md`](docs/madscientist.md)). | Review and approve/reject proposals in the **Lab** tab or via `list_proposals` / `decide_proposal`. |
| **MCP Console (`roboracer-console`)** | Full MCP toolset ([`mcp/console/`](mcp/console/README.md)) covering jobs, models, curricula, experiments, reward designs, weakness maps, gym releases, stack service restarts (`restart_services`), robot/task scaffolding, and `build_dashboard`. | Configured automatically in `.cursor/mcp.json` for Cursor, or run `node mcp/console/src/index.js` from any MCP-compatible client. |
| **Task Authoring & Skill Benchmarks** | Written procedures in [`skills/`](skills/README.md) (`analytic-gates`, `import-robot`, `import-gym`, `author-task`, `develop-curriculum`, `design-reward`, `change-ui`, `create-metric`, `create-skill`, `improve-skill`, `deploy-sentis-gym`) and [`.cursor/skills/`](.cursor/skills/) (`diagnose-training-run`, `sim-real-observation-gap`, `deploy-policy-to-jetracer`). | Invoke the skill workflow or let SMART-E / Cursor follow `SKILL.md` using `scaffold_task` and `check_task` to bring up new robots like Unitree Aliengo, Booster T1, and KUKA iiwa14. Gyms are listed and grouped by task on **Gyms** (`/app/gyms`). |
| **Demo-Guided RL, Weakness Map & Real2Sim** | For `roboracer`: SAC + AWAC with a demo-protected replay buffer across up to 4 parallel Unity 6.6 clients, per-gate crash heatmaps (**Insights**), Gemini phone-video track reconstruction ([`scripts/real2sim/`](scripts/real2sim/)), and an experimental *Drosophila* connectome driver ([`docs/fly-brain.md`](docs/fly-brain.md)). | Record demos, inspect crash hotspots on the **Insights** map, query `get_difficult_sections` / `suggest_start_gates`, and export policies (`ONNX`, `MNN`, `SavedModel`) for physical deployment. |

---

## Onboarding New Robots & MuJoCo Models

Adding a new robot no longer means duplicating trainer scripts, reward pipelines, or UI pages. Everything shared reads [`robots/<id>/robot.yaml`](robots/) dynamically—the job queue, curriculum runner, experiment engine, Robot Hangar, Design tab, and ONNX exporter pick up new robots with zero core code edits.

| Starting Point | Automated Flow (MCP + Skills) | What You Get |
|---|---|---|
| **Raw MuJoCo model only** (MJCF / URDF from GitHub, Menagerie, or `robot_descriptions`) | [`author-task`](skills/author-task/SKILL.md): `fetch_robot_model` → `scaffold_task` (`quadruped_velocity`, `humanoid_velocity`, or `arm_reach`) → `check_task` | Model + license vendored cleanly; `mjcf_prep.py` strips floors/old actuators and adds IMUs, foot sites, contact naming, and armature-derived PD gains at load time; verified to hold pose, stay NaN-free, and raise reward in 60 PPO iterations. |
| **Existing `mjlab` task** (built-in, `third_party/`, or output of `author-task`) | [`import-robot`](skills/import-robot/SKILL.md): `scaffold_robot` → `start_robot_worker` → `run_robot_tests` → `check_robot` → `start_robot_smoke` | Generates `robots/<id>/robot.yaml`, `compose/<id>.yml`, and a thin `rl_agent/<id>/` plugin over `mjlab_core/`; registers gyms & default designs; runs a 30-iter smoke train, validates ONNX export shape, and renders checkpoint clips. |

> **Example:** *"Import Unitree Aliengo from `unitreerobotics/unitree_mujoco` and prove it trains, exports ONNX, and records clips."*  
> Unitree Go1, Unitree G1, Unitree Aliengo, Pupper V3, Unitree Qmini, and LimX TRON1 were all onboarded through this pipeline (with Booster T1 and KUKA iiwa 14 task packages already authored as bench cases). Browse [`skills/import-robot/robot-index.yaml`](skills/import-robot/robot-index.yaml) for public MuJoCo models ranked by readiness.

---

## How It Fits Together

![Architecture: Unity gyms and mjlab workers, Docker Compose stack with ROS bridge, trainers, fly brain, MongoDB, dashboard and SMART-E](docs/images/readme-architecture.png)

- **Simulation & Training Workers:**
  - **`roboracer` (car):** Up to four parallel Unity 6.6 clients on the Windows host connect via ROS-TCP to containerized ROS Noetic bridges, driven over gRPC by the TF-Agents SAC/AWAC trainer (`rl_agent/robotaxi.py`).
  - **Legged & wheel-legged robots (`microduck`, `openbeni`, `go1`, `g1`, `pupper`, `qmini`, `tron1`, `aliengo`):** GPU-accelerated MuJoCo Warp (`mjlab`) + `rsl_rl` PPO workers declared via `compose/<robot>.yml` and `robots/<robot>/robot.yaml`.
- **Orchestration & Storage:** MongoDB stores jobs, models, metrics, trajectories, reward/experiment designs, curricula, and experiment arms. The curriculum runner (`rl_agent/curriculum/service.py`) and experiment engine (`rl_agent/experiments/service.py`) reload robot manifests dynamically with zero downtime.
- **Dashboard & Agent Bridge:** An Express + React web console (`dashboard/`, served on `http://localhost`) streams live MongoDB changes over WebSocket (`/api/v1/live`), while the bridge (`agent/`, port `8790`, the compose `agent` service; see [docs/lab-runner-plan.md](docs/lab-runner-plan.md)) powers the embedded SMART-E assistant and bridges to `mcp/console`.

The [platform overview diagram](docs/images/readme-platform-overview.png) walks through the full user journey.

---

## Results & Diagnostics

### Multi-Robot Locomotion & Manipulation Benchmarks

| Robot | Morphology | Engine | Best Evaluated Task | Key Metric | Mean Return | Curriculum |
|---|---|---|---|---|---|---|
| **OpenBeni** | 7-DoF wheel-legged | `mjlab` + PPO (GRU-512) | `Beni-Velocity-Flat` / `Beni-Jump-Flat` | **0%** fall rate | **93.5** / **84.9** | Passed |
| **Unitree G1** | 29-DoF humanoid | `mjlab 1.6` + PPO | `Mjlab-Velocity-Flat-Unitree-G1` | **0%** fall rate | **96.4** | Passed |
| **LimX TRON1** | 8-DoF sole-foot biped | `mjlab` + PPO | `Mjlab-Velocity-Flat-LimX-TRON1` | **0%** fall rate | **93.4** | Active |
| **Unitree Go1** | 12-DoF quadruped | `mjlab 1.6` + PPO | `Mjlab-Velocity-Flat-Unitree-Go1` | **0%** fall rate | **89.4** | Passed |
| **Unitree Qmini** | 10-DoF biped | `mjlab` + PPO | `Mjlab-Velocity-Flat-Unitree-Qmini` | **0%** fall rate | **63.6** | Passed |
| **Pupper V3** | 12-DoF quadruped | `mjlab` + PPO | `Mjlab-Velocity-Flat-Pupper-V3` | **0%** fall rate | **52.6** | Passed |
| **MicroDuck** | 14-DoF biped | `mjlab` + PPO | `Mjlab-Velocity-Flat-MicroDuck-Rollers` | **0.98%** fall rate | **65.6** | — |
| **Roboracer** | 1/18-scale car | Unity 6.6 + SAC/AWAC | `donut` / `donut_no_hint` | **100** / **60.1** goals/ep | **75.7** (`donut_no_hint`) | — |

### Roboracer Drivers & Track Weakness Map

Average evaluation return on the `donut_no_hint` autonomous driving course ([`docs/fly-brain.md`](docs/fly-brain.md)):

| Policy | Average Return |
|---|---|
| Random | ~1.0 |
| Frozen *Drosophila* connectome (166,700 neurons) + ridge readout | 6.87 |
| SAC (`7573_step_87314`) | **75.7** |

The **Insights** tab maps per-gate crash rate, slowness, and pre-crash risk across logged trajectories—powering `get_difficult_sections` and `suggest_start_gates` for targeted curriculum starts:

![Insights page for a training run: the track coloured by crashes per visit, with crash hotspots numbered in red and goal gates ringed](docs/images/insights-crash-map.png)

---

## Quickstart

**Requirements:** Windows 10 or 11, an NVIDIA GPU with a current driver, ~85 GB free disk (~65 GB with `-NoSnapshot`), and 30–60 minutes for the first build.

Install via [InstallZero](https://github.com/InstallZero/installzero) (an agentic installer that diagnoses its own failures): download [installzero.exe](https://github.com/frenb/rl-robotlab/releases/latest/download/installzero.exe) from the latest release and open it, or run in PowerShell (non-admin):

```powershell
irm https://raw.githubusercontent.com/frenb/rl-robotlab/main/install.ps1 | iex
```

InstallZero follows [`install.md`](install.md): checks WSL 2, Git, and Docker Desktop, builds the images (including the mjlab trainers from the `third_party` submodules), starts the stack, restores the shared lab snapshot (runs, models, gyms, designs, curricula and training clips), starts the MuJoCo robot workers (jetracer_mujoco, g1, openduck, microduck), and queues a short first training job on jetracer_mujoco. The Unity car stack (ros-server, the car trainer, fly-brain, Unity gyms, expert demos and a Unity client on this PC) is opt-in: set `$env:RL_UNITY = '1'` before installing, or run `scripts/install/Install.ps1 -Unity`.

When it finishes:

- **Dashboard & Hangar:** http://localhost
- **Runs & Live Curves:** http://localhost/app/runs
- **Model Comparison:** http://localhost/app/compare
- **In-App SMART-E Assistant:** press `Ctrl+/` (runs in the `agent` container; it needs one model key in the repo's `.env`: `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GOOGLE_GEMINI_API_KEY`, `XAI_API_KEY` or `CURSOR_API_KEY`, then `docker compose restart agent`. `Install.ps1` offers to save one during the install)

### Day-to-Day Commands

- **Installer flags:** `--model google --skip firstjob`, `--plan` (preview), `--agent <model>`, or `%LOCALAPPDATA%\installzero\bin\installzero.exe install` to resume/repair. Manual script: `scripts/install/Install.ps1` (`-Unity`, `-Unity -Clients N`, `-DryRun`).
- **Uninstall:** `installzero uninstall rl-robotlab` (`--keep-packages`, `--data`), or `irm https://raw.githubusercontent.com/frenb/rl-robotlab/main/uninstall.ps1 | iex`.
- **Sharing the lab:** `scripts\Publish-LabSnapshot.ps1` publishes this machine's runs, models, gyms, designs, curricula, leaderboard and training clips, plus the Unity builds its active gyms use (~19 GB), to the public `lab-snapshot` release; it uploads only archives that changed and refuses fields that look like credentials or name a path on this machine. Collaborators get it at install, or later with `scripts\Restore-LabSnapshot.ps1` (re-run for newer snapshots; `-Robot g1,go1`, `-SkipMedia` or `-SkipGyms` to fetch less).
- **Where things go:** data (`saved_models`, `mongodb`, `tfrecords`) sits next to the repo clone; Unity gym builds are per-user programs in `%LOCALAPPDATA%\Programs\rl-robotlab\gyms\<build>`. Gym documents store that path with `%LOCALAPPDATA%` unexpanded, and the client wrapper and runner expand it on each machine. Left out: checkpoints, per-step training telemetry (so the car's weakness map starts empty), SMART-E chats and research, and the installer's first job and smoke tests with their models and clips.
- **Manual setup & operations:** [`docs/setup.md`](docs/setup.md) and [`docs/operations.md`](docs/operations.md).
- **Adding a new robot or MuJoCo model:** ask SMART-E or Cursor to import a robot or point it at a public MuJoCo repo from [`skills/import-robot/robot-index.yaml`](skills/import-robot/robot-index.yaml) (follows [`skills/author-task/SKILL.md`](skills/author-task/SKILL.md) and [`skills/import-robot/SKILL.md`](skills/import-robot/SKILL.md))—it fetches the model, validates pose stability and a 60-iter PPO rise with `check_task`, scaffolds the manifest/worker with `scaffold_robot`, checks everything via `check_robot`, and queues a smoke test automatically.

**No Windows GPU machine?** Browse the [platform overview](docs/images/readme-platform-overview.png) and the [documentation index](docs/README.md).

---

## Repository Layout

```
rl-robotlab/
├── rl_agent/
│   ├── robotaxi.py              # TF-Agents SAC / AWAC / RLPD car trainer & Unity driver
│   ├── mjlab_core/              # Shared mjlab gyms, export (ONNX/MNN), MJCF prep, task_check, clips
│   ├── curriculum/              # Performance-gated multi-stage curriculum runner
│   ├── experiments/             # Phase 2a multi-seed controlled A/B experiment engine
│   ├── madscientist/            # Autonomous SMART-E researcher & JUDG-E evaluator
│   ├── duck/, openbeni/, go1/,  # Per-robot mjlab plugins, workers, and task definitions
│   │   g1/, pupper/, qmini/,
│   │   tron1/, aliengo/, ...
│   └── fly_brain/               # Frozen Drosophila connectome driver client
├── robots/<id>/robot.yaml       # Declarative robot manifests (engine, metrics, curriculum, assets)
├── compose/<id>.yml             # Per-robot Docker Compose trainer overlays
├── dashboard/
│   ├── src/                     # Express server, MongoDB live stream (/api/v1/live), Hangar API
│   └── app/                     # React + Vite web console (Home, Runs, Compare, Curricula, Design, Insights, Lab, System)
├── agent/                       # Host-side multi-model SMART-E bridge + codebase tools + job ledger
├── mcp/console/                 # MCP server (roboracer-console) for coding agents & SMART-E
├── skills/                      # Benchmarked agent skills (import-robot, import-gym, author-task, develop-curriculum, design-reward, change-ui, create-metric, create-skill, improve-skill)
├── .cursor/skills/              # Workflow skills (diagnose-training-run, sim-real-observation-gap, deploy)
├── unity6.6/ & unity/           # Unity simulator projects and gym builds
├── docker/                      # Container definitions (ROS bridge, trainers, fly brain, SMART-E)
├── protos/                      # gRPC contracts between trainer, ROS bridge, and fly brain
├── scripts/                     # Stack lifecycle, installer, Unity build, and real2sim pipeline
└── docs/                        # Guides, architecture notes, and plans (index: docs/README.md)
```

---

## Status

- **In daily use:** Manifest-driven multi-robot `mjlab` + `rsl_rl` PPO workers and Unity 6.6 + TF-Agents SAC/AWAC car training; automated checkpoint clips & progression videos; Robot Hangar & Watch-It-Learn; gated curricula; versioned reward/experiment designs with simulation pre-checks; controlled multi-seed experiments; real-to-sim track generation; fly-brain driver; `roboracer-console` MCP console; embedded multi-model SMART-E assistant; and lab skills (`import-robot`, `import-gym`, `author-task`, `develop-curriculum`, `design-reward`, `change-ui`, `create-metric`, `create-skill`, `improve-skill`).
- **Experimental / in progress:** Camera-observation driving (`donut_camera`), autonomous SMART-E background codegen, and physical hardware deployment bridges ([JetRacer deployment plan](docs/jetracer-deployment-plan.md)).

## License

MIT, see [LICENSE](LICENSE). Some Unity assets and vendored robot models carry their own licenses; see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) and each robot's `tasks/assets/LICENSE`.

Built by Ben Frenkel.
