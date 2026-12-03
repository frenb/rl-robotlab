"""Checkpoint clips and progression videos for JetRacer (MuJoCo) training runs."""
from pathlib import Path
import sys

_RL_AGENT = str(Path(__file__).resolve().parents[1])
if _RL_AGENT not in sys.path:
    sys.path.insert(0, _RL_AGENT)

from mjlab_core import render_progress as _core  # noqa: E402
from jetracer_mujoco import launch  # noqa: E402

if __name__ == "__main__":
    _core.run_cli(
        camera=launch.CAMERA, clip_size=launch.CLIP_SIZE, clip_dir=launch.CLIP_DIR,
        default_seconds=launch.DEFAULTS["seconds_per_checkpoint"],
        register_modules=("jetracer.tasks",),
    )
