"""Registers LimX TRON1's mjlab tasks as ``gyms`` documents (``tron1:<task_id>``)."""
import pathlib
import sys

_RL_AGENT = str(pathlib.Path(__file__).resolve().parents[1])
if _RL_AGENT not in sys.path:
    sys.path.insert(0, _RL_AGENT)

from mjlab_core.gyms import TaskGyms  # noqa: E402

TASK_PATTERN = r"-LimX-TRON1$"
GYMS = TaskGyms("tron1", "LimX TRON1", TASK_PATTERN)
