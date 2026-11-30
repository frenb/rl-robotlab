"""Experiment engine tests (no Mongo, no GPU): ``python -m pytest experiments``."""
import copy
import datetime
import itertools
import pathlib
import sys

import pytest

_RL_AGENT = str(pathlib.Path(__file__).resolve().parents[1])
if _RL_AGENT not in sys.path:
    sys.path.insert(0, _RL_AGENT)

from experiments import decide, model, stats  # noqa: E402
from experiments.engine import Engine  # noqa: E402

T0 = datetime.datetime(2026, 1, 1, tzinfo=datetime.timezone.utc)
ROBOTS = {"openbeni": {"id": "openbeni", "engine": "mjlab_rsl_rl", "curriculum": {
    "budget_field": "max_iterations", "checkpoint_field": "openbeni_checkpoint"}}}


# ---- stats -----------------------------------------------------------------

def test_t_quantile_matches_tables():
    assert stats.t_quantile(0.975, 10) == pytest.approx(2.2281, abs=1e-3)
    assert stats.t_quantile(0.975, 2) == pytest.approx(4.3027, abs=1e-3)
    assert stats.t_sf2(2.2281, 10) == pytest.approx(0.05, abs=1e-3)


def test_welch_interval():
    w = stats.welch([5.0, 6.0, 7.0], [1.0, 2.0, 3.0])
    assert w["delta"] == pytest.approx(4.0)
    assert w["df"] == pytest.approx(4.0)
    half = stats.t_quantile(0.975, 4.0) * (2 / 3) ** 0.5
    assert (w["ci_low"], w["ci_high"]) == pytest.approx((4 - half, 4 + half))
    assert stats.welch([1.0], [1.0, 2.0]) is None


def test_holm_adjusts_in_input_order():
    assert stats.holm([0.01, 0.04, 0.03]) == pytest.approx([0.03, 0.06, 0.06])


# ---- decisions ---------------------------------------------------------------

def _exp(**plan):
    return {"kind": "design", "control": {"label": "control"}, "arms": [{"label": "early jumps"}],
            "plan": {"primary_metric": "jump_landing_rate", "min_effect": 0.05, **plan}}


def _samples(values, **extra):
    return [{"jump_landing_rate": v, **extra} for v in values]


CONTROL = _samples([0.10, 0.12, 0.11], fall_rate=0.02)
BETTER = _samples([0.40, 0.42, 0.41], fall_rate=0.03)


def test_clear_win_is_proposed():
    results, d = decide.analyze(_exp(), [CONTROL, BETTER])
    assert d["verdict"] == "proposed" and d["arm"] == 1
    eff = results["effects"][0]
    assert eff["ci_low"] > 0.05 and eff["delta"] == pytest.approx(0.3)


def test_auto_threshold_applies():
    assert decide.analyze(_exp(auto_threshold=0.1), [CONTROL, BETTER])[1]["verdict"] == "applied"
    assert decide.analyze(_exp(auto_threshold=0.5), [CONTROL, BETTER])[1]["verdict"] == "proposed"


def test_guardrail_regression_blocks():
    plan = {"guardrails": [{"metric": "fall_rate", "max_regression": 0.005}], "auto_threshold": 0.1}
    results, d = decide.analyze(_exp(**plan), [CONTROL, BETTER])
    assert d["verdict"] == "rejected"
    assert "guardrail" in d["reason"]
    assert results["guardrails"][0]["checks"][0]["regression"] == pytest.approx(0.01)


def test_noise_is_rejected():
    noisy = _samples([0.05, 0.30, 0.12])
    assert decide.analyze(_exp(), [CONTROL, noisy])[1]["verdict"] == "rejected"


def test_lower_is_better_flips_the_sign():
    exp = _exp(primary_metric="fall_rate", min_effect=0.01)
    ctl = [{"fall_rate": v} for v in (0.20, 0.21, 0.22)]
    arm = [{"fall_rate": v} for v in (0.05, 0.06, 0.07)]
    results, d = decide.analyze(exp, [ctl, arm])
    assert d["verdict"] == "proposed"
    assert results["effects"][0]["delta"] == pytest.approx(0.15)


# ---- engine ------------------------------------------------------------------

class FakeStore:
    def __init__(self):
        self.exps, self.jobs, self.clock = {}, {}, itertools.count()
        self.gyms = {"openbeni:Beni-Jump-Flat": {"_id": "openbeni:Beni-Jump-Flat", "task_id": "Beni-Jump-Flat",
                                                 "name": "Beni jump"}}
        self.designs = {"rd1": {"_id": "rd1", "version": 3}}
        self.ids = itertools.count(1)
        self.outdated = []

    def outdated_workers(self):
        return list(self.outdated)

    def now(self):
        return T0 + datetime.timedelta(seconds=next(self.clock))

    def active_experiments(self):
        return [copy.deepcopy(e) for e in self.exps.values() if e["status"] in model.ACTIVE]

    def get_experiment(self, exp_id):
        return copy.deepcopy(self.exps.get(exp_id))

    def update_experiment(self, exp_id, fields, push_jobs=None):
        exp = self.exps[exp_id]
        for k, v in fields.items():
            if "." in k:
                head, tail = k.split(".", 1)
                exp.setdefault(head, {})[tail] = v
            else:
                exp[k] = copy.deepcopy(v)
        if push_jobs:
            exp.setdefault("jobs", []).extend(copy.deepcopy(push_jobs))

    def get_job(self, job_id):
        return copy.deepcopy(self.jobs.get(job_id))

    def find_job_by_key(self, key):
        return next((j for j in self.jobs.values() if j.get("experiment_key") == key), None)

    def insert_job(self, doc):
        job_id = f"j{next(self.ids)}"
        self.jobs[job_id] = {**copy.deepcopy(doc), "_id": job_id}
        return job_id

    def cancel_jobs(self, exp_id, only_from):
        n = 0
        for j in self.jobs.values():
            if j.get("experiment_id") == exp_id and j["status"] in only_from:
                j["status"], n = "CANCELLED", n + 1
        return n

    def find_reusable(self, fingerprint, seed, exclude):
        for t in self.jobs.values():
            if (t.get("experiment_hash") == fingerprint and t.get("seed") == seed and t["job_type"] == "TRAIN"
                    and t["status"] == "DONE" and t.get("experiment_id") != exclude):
                ev = next((e for e in self.jobs.values() if e["job_type"] == "EVAL" and e["status"] == "DONE"
                           and e.get("source_job_id") == t["_id"]), None)
                if ev:
                    return t, ev
        return None

    def get_gym(self, gym_id):
        return copy.deepcopy(self.gyms.get(gym_id))

    def set_gym_fields(self, gym_id, fields):
        for k, v in fields.items():
            if v in (None, {}, ""):
                self.gyms[gym_id].pop(k, None)
            else:
                self.gyms[gym_id][k] = copy.deepcopy(v)

    def get_design(self, collection, design_id):
        return self.designs.get(design_id)


def _new(store, exp_id="e1", **over):
    store.exps[exp_id] = {
        "_id": exp_id, "title": "early jumps", "robot": "openbeni", "kind": "design", "status": "queued",
        "gym_id": "openbeni:Beni-Jump-Flat", "budget": 300, "seeds": 2,
        "control": {"label": "control", "change": {"stage_settings": {"jump_start_by_update": 9000}}},
        "arms": [{"label": "early", "change": {"stage_settings": {"jump_start_by_update": 1},
                                               "reward_design_id": "rd1"}}],
        "plan": {"primary_metric": "jump_landing_rate", "min_effect": 0.05}, **over}
    return Engine(store, ROBOTS, log=lambda m: None)


def _finish(store, landing, role):
    """Finish every active ``role`` job; ``landing`` maps arm label -> per-seed values."""
    for j in store.jobs.values():
        if j["status"] != "NOT_STARTED" or j["job_type"] != role.upper():
            continue
        j["status"] = "DONE"
        if role == "train":
            j["openbeni_checkpoint"] = f"/ckpt/{j['_id']}.pt"
            j["reward_design_version"] = 3 if j.get("reward_design_id") else None
        else:
            j["eval_results"] = {"jump_landing_rate": landing[j["experiment_arm"]][j["seed"] - 1], "fall_rate": 0.02}


WIN = {"control": [0.10, 0.12], "early": [0.50, 0.52]}


def _run(store, eng, landing=WIN):
    eng.tick()
    _finish(store, landing, "train")
    eng.tick()
    _finish(store, landing, "eval")
    eng.tick()


def test_queues_idle_train_jobs_then_evals_then_proposes():
    store = FakeStore()
    eng = _new(store)
    eng.tick()
    exp = store.exps["e1"]
    assert exp["status"] == "running"
    assert exp["resolved"][1]["reward_design_version"] == 3
    trains = [j for j in store.jobs.values() if j["job_type"] == "TRAIN"]
    assert len(trains) == 4
    assert all(j["priority"] == "idle" and j["max_iterations"] == 300 for j in trains)
    assert {j["jump_start_by_update"] for j in trains} == {1, 9000}
    assert {j["task_id"] for j in trains} == {"Beni-Jump-Flat"}

    _finish(store, WIN, "train")
    eng.tick()
    evals = [j for j in store.jobs.values() if j["job_type"] == "EVAL"]
    assert len(evals) == 4 and all(e["priority"] == "idle" and e["checkpoint"] for e in evals)
    assert all(e["create_date"] > store.jobs[e["source_job_id"]]["create_date"] for e in evals)

    _finish(store, WIN, "eval")
    eng.tick()
    assert exp["status"] == "proposed", exp.get("error")
    assert exp["decision"]["arm"] == 1
    assert [r["n"] for r in exp["results"]["per_arm"]] == [2, 2]


def test_accept_applies_and_revert_restores():
    store = FakeStore()
    gym = store.gyms["openbeni:Beni-Jump-Flat"]
    gym.update(default_reward_design_id="old", default_experiment_design_id="keep")
    eng = _new(store)
    _run(store, eng)
    store.exps["e1"]["status"] = "apply_requested"
    eng.tick()
    exp = store.exps["e1"]
    assert exp["status"] == "applied" and exp["decision"]["decided_by"] == "user"
    assert gym["default_stage_settings"] == {"jump_start_by_update": 1}
    assert gym["default_reward_design_id"] == "rd1"
    assert gym["default_experiment_design_id"] == "keep"  # no arm varied it
    assert gym["defaults_from"]["experiment_id"] == "e1"

    exp["status"] = "revert_requested"
    eng.tick()
    assert exp["status"] == "reverted"
    assert gym["default_reward_design_id"] == "old"
    assert "default_stage_settings" not in gym and "defaults_from" not in gym


def test_revert_refuses_when_defaults_changed_since():
    store = FakeStore()
    eng = _new(store, plan={"primary_metric": "jump_landing_rate", "min_effect": 0.05, "auto_threshold": 0.1})
    _run(store, eng)
    store.gyms["openbeni:Beni-Jump-Flat"]["defaults_from"] = {"experiment_id": "e9"}
    store.exps["e1"]["status"] = "revert_requested"
    eng.tick()
    assert store.exps["e1"]["status"] == "applied" and "e9" in store.exps["e1"]["error"]


def test_auto_apply():
    store = FakeStore()
    eng = _new(store, plan={"primary_metric": "jump_landing_rate", "min_effect": 0.05, "auto_threshold": 0.1})
    _run(store, eng)
    assert store.exps["e1"]["status"] == "applied"
    assert store.exps["e1"]["apply"]["by"] == "auto"
    assert store.gyms["openbeni:Beni-Jump-Flat"]["defaults_from"]["arm_label"] == "early"


def test_guardrail_blocks_auto_apply():
    store = FakeStore()
    eng = _new(store, plan={"primary_metric": "jump_landing_rate", "min_effect": 0.05, "auto_threshold": 0.1,
                            "guardrails": [{"metric": "mean_return", "max_regression": 1}]})
    _run(store, eng)
    assert store.exps["e1"]["status"] == "rejected"
    assert "defaults_from" not in store.gyms["openbeni:Beni-Jump-Flat"]


def test_control_reuse_skips_retraining():
    store = FakeStore()
    _run(store, _new(store))
    trains_before = sum(j["job_type"] == "TRAIN" for j in store.jobs.values())
    eng = _new(store, exp_id="e2", arms=[{"label": "mid", "change": {"stage_settings": {"jump_start_by_update": 3000}}}])
    eng.tick()
    exp = store.exps["e2"]
    reused = [j for j in exp["jobs"] if j.get("reused_from") == "e1"]
    assert {(j["arm"], j["role"]) for j in reused} == {(0, "train"), (0, "eval")}
    assert len(reused) == 4
    assert sum(j["job_type"] == "TRAIN" for j in store.jobs.values()) == trains_before + 2


def test_failed_seeds_fail_the_experiment():
    store = FakeStore()
    eng = _new(store)
    eng.tick()
    for j in store.jobs.values():
        if j["experiment_arm"] == "early":
            j["status"], j["eval_error"] = "FAILED", "boom"
    _finish(store, WIN, "train")
    eng.tick()
    _finish(store, WIN, "eval")
    eng.tick()
    exp = store.exps["e1"]
    assert exp["status"] == "failed" and "early" in exp["error"] and "boom" in exp["error"]


def test_cancel_cancels_active_jobs():
    store = FakeStore()
    eng = _new(store)
    eng.tick()
    store.exps["e1"]["status"] = "cancel_requested"
    eng.tick()
    assert store.exps["e1"]["status"] == "cancelled"
    assert {j["status"] for j in store.jobs.values()} == {"CANCELLED"}


def test_waits_for_workers_on_old_queue_code():
    store = FakeStore()
    store.outdated = ["openbeni"]
    eng = _new(store)
    eng.tick()
    exp = store.exps["e1"]
    assert exp["status"] == "queued" and "openbeni" in exp["waiting"] and not store.jobs
    store.outdated = []
    eng.tick()
    assert exp["status"] == "running" and exp["waiting"] is None and len(store.jobs) == 4


def test_restart_does_not_requeue():
    store = FakeStore()
    eng = _new(store)
    eng.tick()
    store.exps["e1"]["jobs"] = []  # lost the push, jobs still exist
    eng.tick()
    assert len(store.jobs) == 4
