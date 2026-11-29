"""ONNX export for any mjlab + rsl_rl task, for robots without their own exporter.

``mjlab_core.launch.export_command`` invokes it as::

    python -m mjlab_core.export <task_id> --checkpoint <model_N.pt> --onnx-file <path>

It builds the task's play env with one environment, loads the checkpoint into
the task's runner and writes the policy with the runner's ONNX exporter.
"""
from __future__ import annotations

import argparse
import importlib
import os
import sys
from dataclasses import asdict
from pathlib import Path

# Task packages written into rl_agent/ (rl_agent/<id>/tasks) import from here.
_RL_AGENT = str(Path(__file__).resolve().parents[1])
if _RL_AGENT not in sys.path:
    sys.path.insert(0, _RL_AGENT)


def export(task_id, checkpoint, onnx_file, register_modules=(), device="cpu"):
    import mjlab.tasks  # noqa: F401
    from mjlab.envs import ManagerBasedRlEnv
    from mjlab.rl import RslRlVecEnvWrapper
    from mjlab.tasks.registry import load_env_cfg, load_rl_cfg, load_runner_cls
    from rsl_rl.runners import OnPolicyRunner

    for mod in register_modules:
        importlib.import_module(mod)
    env_cfg = load_env_cfg(task_id, play=True)
    env_cfg.scene.num_envs = 1
    agent_cfg = load_rl_cfg(task_id)
    env = RslRlVecEnvWrapper(ManagerBasedRlEnv(cfg=env_cfg, device=device), clip_actions=agent_cfg.clip_actions)
    try:
        runner = (load_runner_cls(task_id) or OnPolicyRunner)(env, asdict(agent_cfg), device=device)
        runner.load(str(checkpoint), map_location=device)
        onnx_file = Path(onnx_file)
        onnx_file.parent.mkdir(parents=True, exist_ok=True)
        runner.export_policy_to_onnx(str(onnx_file.parent), onnx_file.name)
    finally:
        env.close()
    print(f"Exported ONNX -> {onnx_file}", flush=True)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("task_id")
    parser.add_argument("--checkpoint", required=True, type=Path)
    parser.add_argument("--onnx-file", required=True, type=Path)
    parser.add_argument("--device", default="cpu")
    parser.add_argument("--register", nargs="*",
                        default=[m for m in os.environ.get("MJLAB_REGISTER", "").split(",") if m])
    args = parser.parse_args()
    export(args.task_id, args.checkpoint.expanduser().resolve(), args.onnx_file.expanduser().resolve(),
           register_modules=args.register, device=args.device)


if __name__ == "__main__":
    main()
