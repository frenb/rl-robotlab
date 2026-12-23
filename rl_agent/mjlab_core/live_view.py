"""Live 3D view of one mjlab TRAIN job, served with viser on ``--port``.

Started and stopped by ``mjlab_core.worker`` (``MjlabWorker.live_view_loop``)
while the dashboard's Live view is open on a run, with the same experiment
design and stage-settings environment as the job's checkpoint clips:

    python /python_ws/src/mjlab_core/live_view.py --robot g1 --job-id ID \\
        --task Mjlab-Stairs-Flat-Unitree-G1 --run-dirs-field g1_run_dirs --register g1.tasks

Loads every checkpoint the job saves as it appears, so the robots on screen
improve as PPO does; untick "Follow newest checkpoint" to stay on an older one.
Reports ``waiting`` / ``ready`` and the checkpoint shown in ``db.live_views``.
"""
import argparse
import datetime
import importlib
import os
import sys
import threading
import time
from dataclasses import asdict
from pathlib import Path

import torch
import viser
from bson import ObjectId
from pymongo import MongoClient

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from mjlab_core import launch as core_launch  # noqa: E402
from mjlab_core import stage_settings  # noqa: E402

POLL_S = 10
FRAME_RATE = 30.0
IDLE_SLEEP_S = 0.25
COLLECTION = "live_views"


def now():
    return datetime.datetime.now(datetime.timezone.utc)


def tolerate_gui_errors(term):
    """Skip a command's viewer controls when mjlab can't build them.

    A velocity axis fixed at 0 (the stairs tasks) gives a "Max" slider below
    its 0.1 floor and viser raises. The joystick then stays off and the
    command runs as in training.
    """
    build = term.create_gui

    def create_gui(name, *args, **kwargs):
        try:
            build(name, *args, **kwargs)
        except ValueError as exc:
            print(f"[live-view] no {name} controls: {exc}", flush=True)

    term.create_gui = create_gui


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--robot", required=True)
    parser.add_argument("--job-id", required=True)
    parser.add_argument("--task", required=True, help="mjlab task id (a Unity task's mjlab twin)")
    parser.add_argument("--run-dirs-field", required=True)
    parser.add_argument("--register", nargs="*", default=[])
    parser.add_argument("--num-envs", type=int, default=2)
    parser.add_argument("--port", type=int, default=8080)
    args = parser.parse_args()

    db = MongoClient(os.environ.get("MONGO_URL", "mongodb://root:example@mongo:27017/"))[
        os.environ.get("DATABASE_NAME", "robotaxi")]
    job_filter = {"_id": ObjectId(args.job_id) if ObjectId.is_valid(args.job_id) else args.job_id}

    def report(**fields):
        db[COLLECTION].update_one({"_id": args.robot, "showing": args.job_id},
                                  {"$set": {**fields, "updated_at": now()}})

    def job_checkpoints():
        job = db.jobs.find_one(job_filter, {args.run_dirs_field: 1, "name": 1, "status": 1}) or {}
        return job, {p.name: p for _, p in core_launch.checkpoints(job.get(args.run_dirs_field) or [])}

    for mod in args.register:
        importlib.import_module(mod)
    import mjlab.tasks  # noqa: F401  (populates the task registry)
    from mjlab.envs import ManagerBasedRlEnv
    from mjlab.rl import MjlabOnPolicyRunner, RslRlVecEnvWrapper
    from mjlab.tasks.registry import load_env_cfg, load_rl_cfg, load_runner_cls
    from mjlab.utils.torch import configure_torch_backends
    from mjlab.viewer import ViserPlayViewer
    from mjlab.viewer.viser.viewer import CheckpointManager, format_time_ago

    class LiveViewer(ViserPlayViewer):
        """Play viewer that stops simulating while no browser is connected.

        It shares the GPU with training, so with nobody watching it only
        drains queued actions (checkpoint loads) and sleeps.
        """

        def tick(self):
            if self._server.get_clients():
                return super().tick()
            self._process_actions()
            self._last_tick_time = time.perf_counter()
            time.sleep(IDLE_SLEEP_S)
            return False

    server = viser.ViserServer(host="0.0.0.0", port=args.port, label=args.robot)
    job, paths = job_checkpoints()
    if not paths:
        report(status="waiting")
        note = server.gui.add_markdown("Waiting for this run's first checkpoint...")
        while not paths:
            time.sleep(POLL_S)
            job, paths = job_checkpoints()
        note.remove()

    def caption(job, name):
        return (f"**{job.get('name') or 'training run'}** ({job.get('status')})  \n"
                f"`{args.job_id}` · {args.task} · {name}")

    device = "cuda:0" if torch.cuda.is_available() else "cpu"
    configure_torch_backends()
    env_cfg = load_env_cfg(args.task, play=True)
    train_cfg = load_env_cfg(args.task)
    core_launch.match_training_intervals(env_cfg, train_cfg)
    stage_settings.apply(env_cfg, stage_settings.from_env(), train_cfg)
    env_cfg.scene.num_envs = args.num_envs
    agent_cfg = load_rl_cfg(args.task)
    raw_env = ManagerBasedRlEnv(cfg=env_cfg, device=device)
    for term in raw_env.command_manager._terms.values():
        tolerate_gui_errors(term)
    env = RslRlVecEnvWrapper(raw_env, clip_actions=agent_cfg.clip_actions)
    runner = (load_runner_cls(args.task) or MjlabOnPolicyRunner)(env, asdict(agent_cfg), device=device)

    state = {"paths": paths}
    newest = max(paths, key=core_launch.checkpoint_iteration)
    info = server.gui.add_markdown(caption(job, newest))
    follow = server.gui.add_checkbox("Follow newest checkpoint", initial_value=True)

    def load(name):
        runner.load(str(state["paths"][name]), load_cfg={"actor": True}, strict=True, map_location=device)
        info.content = caption(job, name)
        report(checkpoint=name)
        return runner.get_inference_policy(device=device)

    def available():
        stamp = time.time()
        return [(name, format_time_ago(int(stamp - path.stat().st_mtime)))
                for name, path in sorted(state["paths"].items(), key=lambda kv: core_launch.checkpoint_iteration(kv[0]))]

    manager = CheckpointManager(current_name=newest, fetch_available=available, load_checkpoint=load,
                                run_name=args.job_id)
    viewer = LiveViewer(env, load(newest), frame_rate=FRAME_RATE, viser_server=server, checkpoint_manager=manager)

    def watch():
        nonlocal job
        while True:
            time.sleep(POLL_S)
            try:
                job, state["paths"] = job_checkpoints()
            except Exception as exc:  # noqa: BLE001 - a Mongo blip must not end the view
                print(f"[live-view] job lookup failed: {exc}", flush=True)
                continue
            latest = max(state["paths"], key=core_launch.checkpoint_iteration, default=None)
            if follow.value and latest and latest != manager.current_name:
                viewer.request_action("FETCH_CHECKPOINT", "latest")

    threading.Thread(target=watch, daemon=True).start()
    report(status="ready")
    print(f"[live-view] {args.robot} job {args.job_id} ({args.task}) from {newest} on :{args.port}", flush=True)
    viewer.run()
    env.close()
    server.stop()


if __name__ == "__main__":
    main()
