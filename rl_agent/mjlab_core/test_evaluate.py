"""Unit tests for streaming eval progress parsing and worker job updates."""
import json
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


def test_parse_eval_progress_reads_prefixed_json():
    payload = {
        "phase": "rollout",
        "step": 250,
        "steps": 1001,
        "percent_complete": 25.0,
        "results": {"episodes": 4, "falls": 1, "fall_rate": 0.25, "mean_return": 12.5, "mean_episode_length": 210.0},
    }
    line = f"\x1b[0mEVAL_PROGRESS {json.dumps(payload)}\n"
    assert core_launch.parse_eval_progress(line) == payload
    assert core_launch.parse_eval_progress("Actor Model: RNNModel(...)\n") is None
    assert core_launch.parse_eval_progress("EVAL_PROGRESS {not json}\n") is None


def test_run_eval_streams_partial_results_before_completion(tmp_path):
    db = _FakeDb()
    ckpt = tmp_path / "model_10.pt"
    ckpt.write_text("stub")
    lcfg = core_launch.LaunchConfig(
        default_task="Task-Flat",
        defaults={"eval_num_envs": 16, "eval_steps": 1000},
        steps_per_iteration=24,
    )
    cfg = MjlabRobotConfig(
        robot="openbeni",
        workdir=tmp_path,
        shared_log=tmp_path / "shared.log",
        launch_cfg=lcfg,
        evaluate_script=tmp_path / "evaluate.py",
        render_progress_script=tmp_path / "render.py",
        list_tasks_script=tmp_path / "list_tasks.py",
        gym_id_fn=lambda t: f"openbeni:{t}",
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

    partial = {
        "phase": "extra_metrics",
        "step": 1001,
        "steps": 1001,
        "percent_complete": 50.0,
        "results": {
            "episodes": 256,
            "falls": 3,
            "fall_rate": 3 / 256,
            "mean_return": 42.125,
            "mean_episode_length": 980.5,
        },
    }
    final = {**partial["results"], "jump_trials": 64, "jump_takeoff_rate": 0.75}

    def fake_run_process(job_id, argv, log, extra_env=None, on_line=None, on_tick=None):
        out_json = pathlib.Path(argv[argv.index("--out") + 1])
        on_line(f"EVAL_PROGRESS {json.dumps(partial)}\n")
        on_tick()
        out_json.parent.mkdir(parents=True, exist_ok=True)
        out_json.write_text(json.dumps(final))
        return "finished", 0, ""

    worker.run_process = fake_run_process
    log = type("Log", (), {"write": lambda self, _s: None})()
    worker.run_eval({"_id": "job1", "task_id": "Task-Flat", "checkpoint": str(ckpt)}, log)

    # First update is the live partial update (50%), last job update is final (100%).
    assert len(db.jobs.updates) >= 2
    _, first = db.jobs.updates[0]
    assert first["percent_complete"] == 50.0
    assert first["mean_reward"] == 42.125
    assert first["mean_episode_length"] == 980.5
    assert first["eval_results"]["phase"] == "extra_metrics"
    assert first["eval_results"]["episodes"] == 256

    _, last = db.jobs.updates[-1]
    assert last["percent_complete"] == 100
    assert last["eval_results"]["jump_trials"] == 64
    assert db.models.updates[-1][1]["eval_results"]["jump_takeoff_rate"] == 0.75
