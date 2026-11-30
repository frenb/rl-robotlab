"""Registers Unitree Aliengo's mjlab tasks as ``gyms`` documents (``aliengo:<task_id>``)."""
import pathlib
import sys

_RL_AGENT = str(pathlib.Path(__file__).resolve().parents[1])
if _RL_AGENT not in sys.path:
    sys.path.insert(0, _RL_AGENT)

from mjlab_core.gyms import TaskGyms  # noqa: E402

TASK_PATTERN = r"-Unitree-Aliengo$"
GYMS = TaskGyms("aliengo", "Unitree Aliengo", TASK_PATTERN)
