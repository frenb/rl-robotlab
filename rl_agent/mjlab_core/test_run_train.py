"""Unit tests for MjlabWorker.run_train run-dir bookkeeping."""
import pathlib
import sys

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))

from mjlab_core import launch as core_launch  # noqa: E402
from mjlab_core.worker import MjlabRobotConfig, MjlabWorker  # noqa: E402


class _FakeCol:
    def __init__(self):
        self.updates = []

    def update_one(self, flt, update):
        self.updates.append((flt, update["$set"]))

    def update_many(self, flt, update):
        self.updates.append((flt, update["$set"]))

    def find_one(self, *_args, **_kwargs):
        return None


class _FakeDb:
    def __init__(self):
        self.jobs = _FakeCol()
        self.models = _FakeCol()


def _worker(tmp_path, db):
    lcfg = core_launch.LaunchConfig(
        default_task="Task-Flat",
        defaults={"max_iterations": 100, "num_envs": 4096, "save_interval": 100, "video": False},
        steps_per_iteration=24,
    )
    cfg = MjlabRobotConfig(
        robot="jetracer_mujoco",
        workdir=tmp_path,
        shared_log=tmp_path / "shared.log",
        launch_cfg=lcfg,
        evaluate_script=tmp_path / "evaluate.py",
        render_progress_script=tmp_path / "render.py",
        list_tasks_script=tmp_path / "list_tasks.py",
        gym_id_fn=lambda t: f"jetracer_mujoco:{t}",
        task_for_job_fn=lambda _d, _j: "Task-Flat",
        sync_gyms_fn=lambda _db, _t: ([], []),
        lint_reward_fn=lambda *_a: {"ok": True},
        seed_reward_fn=lambda *_a: None,
        validate_experiment_fn=lambda j: j,
        effective_job_fn=lambda j: j,
        check_warm_start_fn=lambda *_a: None,
        seed_experiment_fn=lambda *_a: None,
        progress_write_s=0.0,
    )
    worker = MjlabWorker(cfg, db=db)
    worker.job_experiment_design = lambda *_a: None
    worker.job_reward_design = lambda *_a: None
    worker.upsert_model = lambda *_a, **_k: None
    worker.export_checkpoint = lambda *_a: ("finished", None)
    return worker


def test_fresh_restart_does_not_reuse_a_crashed_attempts_run_dir(tmp_path):
    # A crashed first attempt left job_<id>_0 with only model_0.pt.
    job_id = "6b26a1837e1193b7c8064b94"
    stale = tmp_path / "logs" / "rsl_rl" / "jetracer_track" / f"2026-12-19_15-24-15_job_{job_id}_0"
    stale.mkdir(parents=True)
    (stale / "model_0.pt").write_text("untrained")

    db = _FakeDb()
    worker = _worker(tmp_path, db)
    launched = {}

    def fake_run_process(_job_id, argv, _log, _env=None, _on_line=None, on_tick=None):
        name = argv[argv.index("--agent.run-name") + 1]
        launched["name"] = name
        on_tick()  # the worker polls before training has created its run dir
        fresh = tmp_path / "logs" / "rsl_rl" / "jetracer_track" / f"2026-12-19_15-42-09_{name}"
        fresh.mkdir(parents=True)
        (fresh / "model_0.pt").write_text("start")
        (fresh / "model_99.pt").write_text("trained")
        on_tick()
        return "finished", 0, ""

    worker.run_process = fake_run_process
    log = type("Log", (), {"write": lambda self, _s: None})()
    # A dashboard restart is a fresh run: the job's run_dirs are cleared.
    worker.run_train({"_id": job_id, "task_id": "Task-Flat", "max_iterations": 100}, False, log)

    assert launched["name"] == f"job_{job_id}_1"
    final = [u for _, u in db.jobs.updates if u.get("percent_complete") == 100][-1]
    assert final["checkpoint_path"].endswith(f"_job_{job_id}_1/model_99.pt") or \
        final["checkpoint_path"].endswith(f"_job_{job_id}_1\\model_99.pt")
    assert final["training_steps"] == 99
    dirs = [u["run_dirs"] for _, u in db.jobs.updates if u.get("run_dirs")]
    assert dirs and all(str(stale) not in d for d in dirs)
