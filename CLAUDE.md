# CLAUDE.md

Guidance for Claude Code working in this repository. `README.md` covers what the
lab is and what it can do — read it for orientation. This file covers what is
not in it: how to actually run things on this machine, where changes belong, and
the traps.

## What this is, in one paragraph

A multi-robot reinforcement-learning lab. Eleven robots train against a shared
MongoDB-backed job queue, a curriculum runner and an experiment engine, all
driven by declarative manifests. A Dockerised stack provides the storage,
trainers and a React dashboard; Unity runs on the Windows host for the car.
Upstream is `frenb/rl-robotlab` (renamed from `rl-roboracer` on 2026-11-21).

## Two engines, and which one matters

This is the most important thing to know before touching training code.

| | Engine | Robots |
|---|---|---|
| **The present** | `mjlab_rsl_rl` — MuJoCo Warp + `rsl_rl` PPO | 10 of 11: `aliengo`, `g1`, `go1`, `jetracer_mujoco`, `microduck`, `openbeni`, `openduck`, `pupper`, `qmini`, `tron1` |
| **Being retired** | `tf_agents_unity` — Unity + TF-Agents SAC/AWAC | `jetracer` only |

The car is mid-port from Unity to MuJoCo. `docs/jetracer-mjlab-parity-plan.md`
states the intent plainly: *"Unity kept for games/interactive after `roboracer`
TRAIN deprecates."* New training work goes to mjlab. Do not invest in the
Unity TRAIN path, `rl_agent/robotaxi.py`, or Unity vehicle-physics tuning
unless explicitly asked — that work is on the way out.

Unity itself survives for interactive and game-facing use, and `unity6.6/` is
where the real2sim fence gyms come from.

## Where changes belong

Shared services read `robots/<id>/robot.yaml` at runtime — the job queue, the
curriculum runner, the experiment engine, the Hangar, the Design tab and the
ONNX exporter all pick up a new robot with no core edits. So:

- **Adding a robot or task** is a manifest plus a thin `rl_agent/<id>/` plugin
  over `rl_agent/mjlab_core/`. Follow `skills/import-robot/SKILL.md` and
  `skills/author-task/SKILL.md` rather than inventing a path.
- **Rewards and curricula** are versioned design documents, not code —
  `rl_agent/reward_designs.py`, `rl_agent/curriculum/`, and the specs under
  `rl_agent/specs/`.
- **Editing core files to special-case one robot is the wrong move.** If a
  manifest field cannot express what you need, say so rather than branching on
  robot id.

`skills/` holds ten benchmarked skills — `import-robot`, `author-task`,
`design-reward`, `develop-curriculum`, `create-metric`, `change-ui`,
`create-skill`, `improve-skill`, `analytic-gates`, `deploy-sentis-gym`. They
encode how the maintainer wants each kind of change made. Read the relevant
`SKILL.md` before that kind of work. Note these live at `skills/`, not
`.claude/skills/`, so Claude Code does not auto-load them.

## This machine has no host Python and no host Node

Only `docker` and `git` are on PATH. `python`, `python3`, `node` and `npm` are
all absent — `python` hits the Microsoft Store alias stub. Anything needing a
Python or Node toolchain runs inside a container, or not at all. Do not suggest
`pip install` or `npm ci` as a local step.

Docker Desktop also lives off the standard path:
`C:\Users\micha\AppData\Local\Programs\DockerDesktop\resources\bin\docker.exe`.
A PATH miss shows up as `docker-credential-desktop not found` on pull.

## The mjlab stack runs; the car stack is still parked

The whole stack was parked on 2026-11-22 with **all of its images deleted**.
The mjlab half was brought back on 2026-12-18; the Unity car half was not.

- **Running:** `mongo`, `dashboard`, `curriculum-runner`, `experiment-engine`,
  and the `go1-trainer` and `jetracer-mujoco-trainer` workers. All have restart
  policies, so they return with Docker Desktop until `docker compose down`.
  Check `docker ps` rather than trusting this list.
- **Built:** `beni_trainer:latest` (14.4 GB, ~10 minutes). It serves every
  mjlab robot except `microduck`, which needs `duck_trainer`.
- **Not built:** the car images — `sim_controller` (Python 3.8 / TF 2.7),
  `ros-server`, `fly_brain`. Roughly 90 minutes, and those pins have broken
  once before. Check with the user before building them.

**Always name services on `docker compose up`.** A bare `up -d` builds the car
images. A robot worker is its overlay plus its service; create
`..\saved_models\<id>` first, since the overlay bind-mounts it:

```powershell
docker compose -f docker-compose.yml -f compose/scale.yml -f compose/go1.yml up -d go1-trainer
```

"Works" is defined by the MCP console's `check_robot` and `start_robot_smoke`
(30 iterations, 512 envs). Both `go1` and `jetracer_mujoco` pass 14 of 14 here.
With no host Node, run `node src/index.js --http` from `mcp/console` in a
`node:22` container on the `rl-robotlab_default` network, with
`ROBORACER_DASHBOARD_URL=http://dashboard` and `..\saved_models` mounted at
`/saved_models` — without that mount the clip check reports 0 on disk.

The GPU is shared with other desktop use. Check `nvidia-smi` before starting a
GPU job; clip rendering slows several-fold under contention. A stopped worker
leaves its job `IN_PROGRESS` and resumes it from the last checkpoint on restart.

Irreplaceable data from the parked stack (Mongo contents, demo TFRecords, the
last Unity gym build) is at `G:\My Drive\Archive\rl-roboracer-2026-11-22\`
with a `RESTORE.md` manifest. A fresh clone also needs `dashboard/app` built
(`npm ci && npm run build`); `dist` is git-ignored and `/app` returns 503
without it.

For the full car stack, once its images exist, the lifecycle is PowerShell,
not raw compose:

```powershell
.\scripts\Start-Stack.ps1      # compose up + scale overlay + 4 supervised Unity clients
.\scripts\Stop-Stack.ps1       # supervisors, then Unity, then compose down
.\scripts\Restart-Stack.ps1    # for compose/network/command changes
```

`rl_agent/` is bind-mounted into the container, so pure Python edits need no
restart — just re-run the trainer. Dashboard at `http://localhost`, Mongo on
27017, mongo-express on 8081; full service map in `docs/operations.md`.

**The folder was renamed.** This checkout is `rl-robotlab/`, and Compose derives
its project name from the directory, so containers, networks and volumes now
come back as `rl-robotlab-*`. The surviving `rl-roboracer_tmpdata` volume will
not be picked up automatically — pass `-p rl-roboracer` or set
`COMPOSE_PROJECT_NAME` to keep the old identity. Any hard-coded
`rl-roboracer-*` container name in older docs is stale.

## Tests

CI (`.github/workflows/ci.yml`) is the contract. Four jobs: a Python job
running `scripts/ci/run_madscientist_tests.py` plus a fixed pytest list against
a real Mongo service, and three Node 22 jobs (`dashboard` → `npm test`,
`dashboard/app` → `npm run build`, `mcp/console` → `npm test`).

There are 54 `test_*.py` files under `rl_agent/` but **CI runs only 16 of
them**. If you change something covered by one of those 16, it must pass. The
pytest list in `ci.yml` is the authoritative set — read it there rather than
assuming.

Neither toolchain is on the host, but all four jobs run locally in containers
(`python:3.11-slim`, `node:22`, repo bind-mounted). Two things to know first:

- **`scripts/ci/run_madscientist_tests.py` drops the `robotaxi` database** and
  defaults to `localhost:27017` — the stack's own Mongo. Run the Python job
  only against a throwaway `mongo:6.0` on its own Docker network.
- **`mcp/console` `npm test` fails on this checkout.** `core.autocrlf=true`
  checks the skill templates out as CRLF, and `test/robots.js` and
  `test/tasks.js` compare them against `\n`. An LF export (`git archive`) of
  the same commit passes, so it is a checkout artefact, not a defect.

## Conventions

- **Never push to `origin`.** Upstream is read-only here. Work on a branch,
  push to the `fork` remote (`mgucwa/rl-roboracer` — GitHub does not rename
  forks, so the old name is correct), and open a pull request. Upstream's own
  `docs/self-improvement-loop-plan.md` states the same rule: accepted code
  reaches `main` only as a PR.
- **The fork predates a history rewrite.** Upstream rewrote its history before
  2026-11; the merge-base between any pre-rewrite ref and `origin/main` is the
  2021 initial commit. Comparing or merging the fork against `origin/main`
  shows ~3,800 phantom changed files. Rebase `--onto origin/main` from a
  branch's real base; never merge pre-rewrite history.
- **`.sh` and `.patch` files are LF, enforced by `.gitattributes`.** They are
  bind-mounted into Linux containers, where a CRLF shebang fails with a bare
  `\r` error that reads like a missing file. Do not undo this.
- **Three submodules** (`third_party/microduck`, `microduck_rl`, `open-beni`).
  Clones and pulls need `--recurse-submodules`.
- **`docs/` is where plans live**, one Markdown file per initiative with a
  status line. Check the relevant plan before building something adjacent to
  it — most in-flight work is described there before it is written.

## Traps

- **`scripts\Build-UnityClient.ps1` defaults to `-UnityProject unity`** (Unity
  2020.3), while the README leads with Unity 6.6. Both projects are live and
  the docs and the script disagree. Confirm which one a task means before
  building.
- **Unity `-batchmode` does not work on this host.** 2020.3.11f1 predates Unity
  Hub 3.x and cannot verify its licensing-client signature, so a batchmode
  build hangs forever at ~46 MB RSS. Omit `-batchmode` and keep
  `-executeMethod`; a player takes about 3.5 minutes.
- **No `.env` exists**, only `.env.example`. Every compose variable is
  `${VAR:-default}`, so the stack runs without one, but the SMART-E assistant
  needs at least one LLM API key set there.
- **The WSL VM is capped at 9 GB** by `.wslconfig` (Docker sees ~8.7 GiB).
  The 7.5 GB default OOM-killed camera-observation training (`donut_camera`
  needs ~6.6 GB) with no traceback — `docker inspect` `.State.OOMKilled` is the
  only tell. mjlab smoke jobs fit; camera courses are untested at 9 GB.
  Changing it means editing `.wslconfig` and `wsl --shutdown`, which stops
  every container — ask first.
- **`secrets/` is an empty placeholder**, bind-mounted read-only into the
  madscientist container for Gmail OAuth tokens and similar. Its own
  `.gitignore` excludes everything but itself — do not weaken that, and never
  read a credential out of it into a reply. Its note is worth heeding: a secret
  removed from git is still in the history, so rotation is the only fix.
