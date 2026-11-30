---
name: import-robot
description: Adds a new mjlab robot to the lab - manifest, job worker, gyms, designs, clips and ONNX export - from the skill's templates, then proves it with the acceptance checks (manifest validates, tasks register, a short training run exports and records clips). Use when the user wants to import, add, onboard or integrate a robot, or asks why an imported robot doesn't train.
---

# Import a robot

Uses the `roboracer-console` MCP tools `scaffold_robot`, `start_robot_worker`,
`run_robot_tests`, `check_robot` and `start_robot_smoke`, plus the usual job and media tools. The templates in
`templates/mjlab/` turn a robot into about fifteen small files over the shared
mjlab code (`rl_agent/mjlab_core/`); nothing shared names the robot.

## Workflow

```
- [ ] 1. Pin down the robot
- [ ] 2. Make its tasks load in a trainer image
- [ ] 3. Scaffold (dry run, then write)
- [ ] 4. Start the worker and run the plugin tests
- [ ] 5. Check: manifest, worker, tasks, designs
- [ ] 6. Smoke test: short train, export, clips
- [ ] 7. Lock the deploy shape and report
```

**1. Pin down the robot.** You need:
- **Engine.** The templates cover mjlab tasks trained with rsl_rl PPO. A Unity, Isaac or other simulator robot isn't covered: stop and say so.
- **Where its tasks come from.** mjlab's own robots (Unitree Go1 and G1) are already registered. Otherwise a Python package that registers them through the `mjlab.tasks` entry point, normally a git submodule under `third_party/<name>`, or a package the author-task skill wrote in `rl_agent/<id>/tasks` (pass `register_modules: ["<id>.tasks"]`). A robot with only a MuJoCo model and no task: follow `skills/author-task/SKILL.md` first.
- **Task ids** and which one is the default; a regular expression that matches exactly the robot's tasks (`task_pattern`, e.g. `-Unitree-Go1$`).
- **id** (lowercase Python identifier; it names `rl_agent/<id>/`), display name, morphology.

Ask for whatever the user hasn't said; recommend `id` and `task_pattern` from the task ids. `robot-index.yaml` lists robots with public MuJoCo code: which project trains each one, whether that package registers its tasks through the `mjlab.tasks` entry point, which of our images its mjlab version fits, and its code license. Use it to say how much work a robot is, or to suggest one.

**2. Make its tasks load in a trainer image.** An existing image works when its mjlab version suits the package: `beni_trainer` has mjlab 1.6, `duck_trainer` mjlab 1.3. List what an image registers:

```
docker exec rl-roboracer-beni-trainer-1 python -c "import mjlab.tasks; from mjlab.tasks.registry import list_tasks; print(sorted(list_tasks()))"
```

A package that isn't installed in any image needs its own image: copy `docker/beni_trainer/Dockerfile` (it installs the package with uv and adds `pymongo`, `onnx`, `imageio-ffmpeg`) and pass `build` instead of `image`. Building an image is the user's call; say how long it takes (the torch layer is several GB).

**3. Scaffold.** Call `scaffold_robot` with `dry_run: true` and read the manifest and `worker.py` it would write. Leave `deploy_shape` out for now. Then call it again without `dry_run`. It refuses to replace files; `overwrite: true` is for re-scaffolding the same robot. It validates the manifest after writing: an invalid `robot.yaml` stops **every** robot's manifest from loading, so fix it at once if it says so.

**4. Start the worker and run the plugin tests.** `start_robot_worker` starts the container from `compose/<id>.yml` and waits for its heartbeat; `run_robot_tests` runs `pytest /python_ws/src/<id>` inside it and returns the summary. If the worker doesn't come online, `tail_trainer_log` with the robot shows why. The equivalent commands, for a user without the console:

```
docker compose -f docker-compose.yml -f compose/scale.yml -f compose/<id>.yml up -d <id>-trainer
docker compose -f docker-compose.yml -f compose/scale.yml -f compose/<id>.yml exec <id>-trainer python -m pytest /python_ws/src/<id> -q
```

On start the worker publishes the manifest, registers one gym per matching task, and seeds the reward library, a passthrough reward design and a default experiment design.

**5. Check.** `check_robot` with the robot. Every check except the smoke test should pass now. If one fails, its `detail` says what to look at:
- worker offline: the container isn't running or crashed at import; `tail_trainer_log` with the robot shows its output.
- no tasks registered: `task_pattern` matches nothing in that image, or `register_modules` is missing the package.
- designs not seeded: the reward library modules failed to import; check `library_modules`.

**6. Smoke test.** `start_robot_smoke` queues a 30-iteration TRAIN job with clips on the default task. It waits for the queue like any job; say what is ahead of it. When it has finished, call `check_robot` again: training finished, ONNX exported and validated, and clips on disk. Then look at a clip with `review_media` and describe what the robot does (after 30 iterations it is expected to flail; the point is that it renders).

**7. Lock the deploy shape and report.** `check_robot` reports the export's observation and action counts. Re-run `scaffold_robot` with the same arguments plus `deploy_shape: [observations, actions]` and `overwrite: true`, so later exports with a different shape fail loudly. Restart the worker (`start_robot_worker` with `restart: true`). Report:
- the checks table from `check_robot` (all passing, or what failed and why);
- the files written, for the pull request;
- what's left for this robot: a reward target for specs (`robots/<id>/reward_target.md`), curriculum stage settings, robot-specific metrics or UI panels (the robot extension points), and a real training run.

## Rules

- Don't edit OpenBeni's or MicroDuck's folders, or existing files in `rl_agent/mjlab_core/`, for an import. If the templates can't express the robot, say what is missing; the fix belongs in the templates or `mjlab_core`, as its own change.
- Training jobs share one GPU queue. Don't pause or cancel other jobs to get the smoke test through.
- Benchmark cases are in `bench/`; a change to this skill should keep them passing.
