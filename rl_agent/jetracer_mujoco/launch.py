"""Builds JetRacer (MuJoCo) command lines from job documents (delegates to mjlab_core.launch)."""
from pathlib import Path
import sys

_RL_AGENT = Path(__file__).resolve().parents[1]
if str(_RL_AGENT) not in sys.path:
    sys.path.insert(0, str(_RL_AGENT))

from mjlab_core import launch as _core  # noqa: E402

DEFAULT_TASK = "Mjlab-Real2SimFences-Flat-JetRacer"
DEFAULTS = {
    "num_envs": 4096,
    "max_iterations": 1000,
    "save_interval": 100,
    "eval_num_envs": 256,
    "eval_steps": 1000,
    "video": True,
    "video_checkpoints": 10,
    "seconds_per_checkpoint": 5,
}
STEPS_PER_ITERATION = 24
CAMERA = {"distance": 1.7, "elevation": -45}
CLIP_SIZE = (640, 480)
CLIP_DIR = "clips"

CONFIG = _core.LaunchConfig(
    default_task=DEFAULT_TASK,
    defaults=DEFAULTS,
    steps_per_iteration=STEPS_PER_ITERATION,
    clip_dir=CLIP_DIR,
    train_argv=("python", str(_RL_AGENT / "mjlab_core" / "train_entry.py")),
    export_argv=("python", str(_RL_AGENT / "mjlab_core" / "export.py")),
    export_ckpt_flag="--checkpoint",
    export_onnx_flag="--onnx-file",
    cfg_hook=Path(__file__).resolve().parent / "cfg_hook.py",
)
