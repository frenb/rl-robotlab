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

## The stack is currently down

It was deliberately parked on 2026-11-22 and **all of its images were deleted**.
`docker compose up -d` is not enough — reactivation needs a full build first,
roughly 90 minutes, and the Python 3.8 / TF 2.7 pins have broken once before.
Irreplaceable data (Mongo contents, demo TFRecords, the last Unity gym build)
is parked at `G:\My Drive\Archive\rl-roboracer-2026-11-22\` with a `RESTORE.md`
manifest. Check with the user before rebuilding anything.

When it is running, the lifecycle is PowerShell, not raw compose:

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

Both Python and Node tests need a toolchain this host does not have, so expect
to verify via CI on a pull request rather than locally.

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
- **The WSL VM gets 7.5 GB** and OOM-kills camera-observation training
  (`donut_camera` needs ~6.6 GB) with no traceback. Vector courses fit. Raising
  it means editing `.wslconfig` and `wsl --shutdown`, which stops every
  container — ask first.
- **`secrets/` is an empty placeholder**, bind-mounted read-only into the
  madscientist container for Gmail OAuth tokens and similar. Its own
  `.gitignore` excludes everything but itself — do not weaken that, and never
  read a credential out of it into a reply. Its note is worth heeding: a secret
  removed from git is still in the history, so rotation is the only fix.
