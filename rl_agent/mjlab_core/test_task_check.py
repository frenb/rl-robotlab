from types import SimpleNamespace

from task_check import _term_edits


def term(weight, params):
    return SimpleNamespace(weight=weight, params=params)


def test_term_edits_lists_only_real_changes():
    before = {
        "same": (-0.5, {"indices": (4, 5)}),
        "retuned": (1.0, {"std": 0.5}),
        "reweighted": (2.0, {}),
        "gone": (3.0, {}),
    }
    after = {
        "same": term(-0.5, {"indices": [4, 5]}),
        "retuned": term(1.0, {"std": 0.3}),
        "reweighted": term(4.0, {}),
        "new": term(-1.0, {"k": 1}),
    }
    assert _term_edits(before, after) == {
        "gone": {"dropped": True, "weight": 3.0},
        "new": {"added": True, "weight": -1.0, "params": ["k"]},
        "retuned": {"weight": [1.0, 1.0], "params": ["std"]},
        "reweighted": {"weight": [2.0, 4.0], "params": []},
    }
