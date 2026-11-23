"""Run one robot's reward-test side lane on its own, e.g. next to a training
job that predates it, without restarting the worker.

    python mjlab_core/reward_test_lane.py openbeni
"""
import importlib
import pathlib
import sys

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))

from mjlab_core.worker import MjlabWorker  # noqa: E402

if __name__ == "__main__":
    robot = sys.argv[1]
    package = {"microduck": "duck"}.get(robot, robot)
    MjlabWorker(importlib.import_module(f"{package}.worker").CONFIG).reward_test_loop()
