"""Score a JetRacer (MuJoCo) checkpoint headlessly and write metrics as JSON."""
import pathlib
import sys

_RL_AGENT = str(pathlib.Path(__file__).resolve().parents[1])
if _RL_AGENT not in sys.path:
    sys.path.insert(0, _RL_AGENT)

from mjlab_core.evaluate import main as _core_main  # noqa: E402

if __name__ == "__main__":
    _core_main(register_modules=("jetracer.tasks",))
