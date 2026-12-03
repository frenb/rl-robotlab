"""Print JetRacer (MuJoCo)'s registered tasks and reward library as JSON (run in the trainer image)."""
import pathlib
import sys

_HERE = pathlib.Path(__file__).resolve().parent
sys.path[:0] = [str(_HERE), str(_HERE.parent)]

import reward_design  # noqa: E402
from gyms import TASK_PATTERN  # noqa: E402
from mjlab_core.task_listing import print_listing  # noqa: E402

REGISTER_MODULES = ("jetracer.tasks",)

if __name__ == "__main__":
    print_listing(TASK_PATTERN, reward_design.function_catalog, REGISTER_MODULES)
