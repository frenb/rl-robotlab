"""Score a Unitree G1 checkpoint headlessly and write metrics as JSON.

On the stairs task the rollout also reports stair_treads_mean and
stair_climb_rate (g1/stair_metrics.py).
"""
import pathlib
import sys

_RL_AGENT = str(pathlib.Path(__file__).resolve().parents[1])
if _RL_AGENT not in sys.path:
    sys.path.insert(0, _RL_AGENT)

from mjlab_core.evaluate import main as _core_main  # noqa: E402
from g1.stair_metrics import stair_tracker  # noqa: E402

if __name__ == "__main__":
    _core_main(register_modules=("g1.tasks",), episode_trackers=(stair_tracker,))
