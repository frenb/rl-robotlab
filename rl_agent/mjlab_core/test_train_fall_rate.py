"""Training-time fall rate parsed from the trainer's Episode_Termination/* lines."""
import pathlib
import sys

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))
from mjlab_core import launch  # noqa: E402

# Shape of an rsl_rl/mjlab iteration block (ANSI header included).
BLOCK = """\x1b[1m                          Learning iteration {it}/5997                          \x1b[0m
                    Mean episode length: 1364.44
Episode_Termination/out_of_terrain_bounds: {oob}
          Episode_Termination/fell_over: {fell}
           Episode_Termination/time_out: {timeout}
"""


def feed(tracker, text):
    for line in text.splitlines():
        tracker.feed(launch.parse_progress(line))


def test_parse_progress_reads_termination_lines():
    assert launch.parse_progress("          Episode_Termination/fell_over: 1.6250") == {
        "termination": ("fell_over", 1.625)}
    # The config table at the end of a log is not a termination line.
    assert launch.parse_progress("|   1   | fell_over |  False   |") == {}


def test_rate_is_non_timeout_share_and_lags_one_iteration():
    t = launch.TrainFallRate()
    feed(t, BLOCK.format(it=1, oob=0.0, fell=1.0, timeout=3.0))
    assert t.value() is None  # block 1 is not complete until the next header
    feed(t, BLOCK.format(it=2, oob=0.0417, fell=1.625, timeout=1.5))
    assert t.value() == 0.25
    feed(t, "\x1b[1m Learning iteration 3/5997 \x1b[0m")
    # Leaving the terrain is a time-out (mjlab time_out=True), not a fall:
    # (1 + 1.625) / (4 + 3.1667)
    assert abs(t.value() - 2.625 / 7.1667) < 1e-4


def test_walking_off_the_lane_is_not_a_fall():
    t = launch.TrainFallRate()
    feed(t, BLOCK.format(it=1, oob=2.0, fell=0.0, timeout=2.0))
    feed(t, "Learning iteration 2/10")
    assert t.value() == 0.0


def test_window_drops_old_iterations():
    t = launch.TrainFallRate(window=2)
    feed(t, BLOCK.format(it=1, oob=0, fell=4, timeout=0))   # all falls
    feed(t, BLOCK.format(it=2, oob=0, fell=0, timeout=4))
    feed(t, BLOCK.format(it=3, oob=0, fell=0, timeout=4))
    feed(t, "Learning iteration 4/10")
    assert t.value() == 0.0


def test_no_terminations_yet_reports_nothing():
    t = launch.TrainFallRate()
    feed(t, "Learning iteration 1/10\nMean reward: 3.0\nLearning iteration 2/10")
    assert t.value() is None
    assert t.drain() == []


def test_points_carry_the_completed_iteration_and_drain_once():
    t = launch.TrainFallRate()
    feed(t, BLOCK.format(it=4600, oob=0, fell=1, timeout=3))
    feed(t, BLOCK.format(it=4601, oob=0, fell=0, timeout=4))
    feed(t, "Learning iteration 4602/5997")
    assert t.drain() == [(4600, 0.25), (4601, 0.125)]
    assert t.drain() == []


LAB_BLOCK = BLOCK + """                              Lab/falls: {falls}
                           Lab/episodes: {episodes}
"""


def test_lab_counts_win_over_term_counts():
    t = launch.TrainFallRate()
    # Term counts say 1 of 4 fell, but one episode ended by fell_over and a time-out
    # at once: the EVAL counts it as a time-out, and so do the Lab counts.
    feed(t, LAB_BLOCK.format(it=1, oob=0, fell=1, timeout=3, falls=0, episodes=3))
    feed(t, LAB_BLOCK.format(it=2, oob=0, fell=2, timeout=2, falls=2, episodes=4))
    feed(t, "Learning iteration 3/10")
    assert t.value() == 2 / 7
    assert launch.parse_progress("                              Lab/falls: 2.5000") == {"lab_count": ("falls", 2.5)}


def test_term_counts_are_the_fallback_without_lab_lines():
    t = launch.TrainFallRate()
    feed(t, BLOCK.format(it=1, oob=0, fell=1, timeout=3))
    feed(t, "Learning iteration 2/10")
    assert t.value() == 0.25


def test_install_fall_counts_uses_the_eval_rule():
    torch = __import__("pytest").importorskip("torch")
    from mjlab_core import train_entry

    class FakeManager:
        def __init__(self):
            # env 0 fell, env 1 timed out, env 2 fell and timed out at once, env 3 runs on
            self._terminated_buf = torch.tensor([True, False, True, False])
            self._truncated_buf = torch.tensor([False, True, True, False])

        def reset(self, env_ids=None):
            return {"Episode_Termination/fell_over": 2}

    train_entry.install_fall_counts(FakeManager)
    train_entry.install_fall_counts(FakeManager)  # idempotent
    out = FakeManager().reset(torch.tensor([0, 1, 2, 3]))
    assert out[train_entry.FALLS_KEY] == 1
    assert out[train_entry.EPISODES_KEY] == 3
    assert out["Episode_Termination/fell_over"] == 2


def test_scalar_log_writes_an_event_file_the_dashboard_reads(tmp_path):
    pytest = __import__("pytest")
    pytest.importorskip("torch.utils.tensorboard")
    log = launch.ScalarLog(tmp_path)
    log.add("Train/fall_rate", [(10, 0.5), (11, 0.25)])
    log.close()
    files = [p.name for p in tmp_path.iterdir()]
    # dashboard/src/api/runs.ts EVENT_FILE: /^events\.out\.tfevents\./ at the run folder's top.
    assert any(f.startswith("events.out.tfevents.") and f.endswith(".lab") for f in files)
