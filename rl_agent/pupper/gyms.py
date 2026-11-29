"""Registers Pupper V3's mjlab tasks as ``gyms`` documents (``pupper:<task_id>``)."""
import pathlib
import sys

_RL_AGENT = str(pathlib.Path(__file__).resolve().parents[1])
if _RL_AGENT not in sys.path:
    sys.path.insert(0, _RL_AGENT)

from mjlab_core.gyms import TaskGyms  # noqa: E402

TASK_PATTERN = r"-Pupper-V3$"
GYMS = TaskGyms("pupper", "Pupper V3", TASK_PATTERN)
