"""Stair gate metrics: tread counting, standing-tall gate, reset handling, hook."""
import pathlib
import sys
from types import SimpleNamespace

import pytest

torch = pytest.importorskip("torch")
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))
from g1 import stair_metrics as sm  # noqa: E402

RISE = 0.18
TALL = 0.72   # standing pelvis-over-foot gap
SPLIT = 0.20  # sitting in a split on a tread


def tracker(frames):
    """A tracker that replays (low_foot_z, gap) frames, one per step."""
    it = iter(frames)

    def read():
        low, gap = next(it)
        return torch.tensor(low), torch.tensor(gap)

    return sm.StairTracker(RISE, read, num_envs=len(frames[0][0]))


def test_tread_levels_counts_treads_and_needs_a_tall_stance():
    low = torch.tensor([0.03, 0.21, 0.39, 0.93, 0.21])
    gap = torch.tensor([TALL, TALL, TALL, TALL, SPLIT])
    assert sm.tread_levels(low, gap, RISE).tolist() == [0, 1, 2, 5, 0]


def test_highest_tall_tread_per_episode_and_the_split_scores_zero():
    no = torch.tensor([False, False])
    t = tracker([
        ([0.03, 0.03], [TALL, TALL]),
        ([0.21, 0.21], [TALL, SPLIT]),   # env 0 stands on tread 1, env 1 sits on it
        ([0.39, 0.21], [TALL, SPLIT]),   # env 0 reaches tread 2
        ([0.03, 0.03], [TALL, TALL]),    # both reset (spawn state, skipped)
    ])
    t.step(no)
    t.step(no)
    t.step(no)
    t.step(torch.tensor([True, True]))
    assert t.finished == [2.0, 0.0]
    assert t.summary() == {"stair_treads_mean": 1.0, "stair_climb_rate": 0.5}


def test_best_resets_between_episodes():
    t = tracker([
        ([0.21], [TALL]),
        ([0.03], [TALL]),   # done: first episode's best (1) is final
        ([0.03], [TALL]),
        ([0.03], [TALL]),   # done: second episode never climbed
    ])
    t.step(torch.tensor([False]))
    t.step(torch.tensor([True]))
    t.step(torch.tensor([False]))
    t.step(torch.tensor([True]))
    assert t.finished == [1.0, 0.0]


def test_no_finished_episodes_reports_nothing():
    t = tracker([([0.21], [TALL])])
    t.step(torch.tensor([False]))
    assert t.summary() == {}


def stairs_env(scale):
    sub = SimpleNamespace(rise_scale=scale)
    gen = SimpleNamespace(sub_terrains={"stairs": sub})
    return SimpleNamespace(cfg=SimpleNamespace(scene=SimpleNamespace(terrain=SimpleNamespace(terrain_generator=gen))))


def test_factory_skips_flat_lanes_and_other_tasks():
    assert sm.stair_tracker(stairs_env(0.0)) is None
    assert sm.stair_tracker(SimpleNamespace(cfg=SimpleNamespace(scene=SimpleNamespace(terrain=None)))) is None


def test_evaluator_hook_builds_trackers_and_drops_non_finite_values():
    from mjlab_core import evaluate as ev
    good = SimpleNamespace(summary=lambda: {"a": 1.5, "b": float("nan"), "c": "x"})
    assert ev.make_trackers(object(), (lambda env: None, lambda env: good)) == [good]
    assert ev.tracker_summary([good]) == {"a": 1.5}
    assert ev.make_trackers(object(), None) == []
