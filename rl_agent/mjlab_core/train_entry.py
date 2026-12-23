"""Train entry for robots that train with mjlab's own ``train`` script.

``mjlab_core.launch`` invokes it as ``python -m mjlab_core.train_entry <task> ...``
(through ``LaunchConfig.train_argv``). Before handing over to
``mjlab.scripts.train`` it imports the robot's task packages and installs the
reward and experiment design hooks named by ``MJLAB_CFG_HOOK`` and
``MJLAB_RL_CFG_HOOK`` (``path.py:function``), the same contract as OpenBeni's
and MicroDuck's train entries. ``MJLAB_REGISTER`` lists the packages to
import, comma-separated.
"""
from __future__ import annotations

import importlib
import importlib.util
import os
import sys
from pathlib import Path

# Task packages written into rl_agent/ (rl_agent/<id>/tasks) import from here.
_RL_AGENT = str(Path(__file__).resolve().parents[1])
if _RL_AGENT not in sys.path:
    sys.path.insert(0, _RL_AGENT)

CFG_HOOK_ENV = "MJLAB_CFG_HOOK"
RL_CFG_HOOK_ENV = "MJLAB_RL_CFG_HOOK"
REGISTER_ENV = "MJLAB_REGISTER"


def load_hook(spec: str):
    path, _, name = spec.partition(":")
    if not path or not name:
        raise SystemExit(f"cfg hook must be path.py:function, got {spec!r}")
    mod_name = f"_mjlab_hook_{abs(hash(path))}"
    spec_obj = importlib.util.spec_from_file_location(mod_name, path)
    if spec_obj is None or spec_obj.loader is None:
        raise SystemExit(f"cannot load cfg hook module {path!r}")
    mod = importlib.util.module_from_spec(spec_obj)
    sys.modules[mod_name] = mod
    spec_obj.loader.exec_module(mod)
    fn = getattr(mod, name, None)
    if not callable(fn):
        raise SystemExit(f"cfg hook {spec!r}: {name!r} is not callable")
    return fn


def install_hooks(modules=()) -> None:
    """Wrap ``load_env_cfg`` / ``load_rl_cfg`` in the registry and in every
    already-imported module that bound them by name."""
    env_hook = os.environ.get(CFG_HOOK_ENV)
    rl_hook = os.environ.get(RL_CFG_HOOK_ENV)
    if not env_hook and not rl_hook:
        return
    import mjlab.tasks.registry as registry

    env_fn = load_hook(env_hook) if env_hook else None
    rl_fn = load_hook(rl_hook) if rl_hook else None
    orig_env = registry.load_env_cfg
    orig_rl = registry.load_rl_cfg

    def load_env_cfg(task_id, *args, **kwargs):
        cfg = orig_env(task_id, *args, **kwargs)
        play = bool(kwargs.get("play", args[0] if args and isinstance(args[0], bool) else False))
        env_fn(task_id, cfg, play)
        return cfg

    def load_rl_cfg(task_id, *args, **kwargs):
        cfg = orig_rl(task_id, *args, **kwargs)
        rl_fn(task_id, cfg)
        return cfg

    for mod in (registry, *modules):
        if env_fn and hasattr(mod, "load_env_cfg"):
            mod.load_env_cfg = load_env_cfg
        if rl_fn and hasattr(mod, "load_rl_cfg"):
            mod.load_rl_cfg = load_rl_cfg


FALLS_KEY = "Lab/falls"
EPISODES_KEY = "Lab/episodes"


def install_fall_counts(manager_cls=None) -> None:
    """Log per-reset fall and episode counts with the EVAL's rule.

    mjlab_core/evaluate.py counts a fall as ``done & ~time_outs``: an episode that
    ended without any ``time_out=True`` term. ``time_outs`` is the termination
    manager's truncated buffer, so a fall here is ``terminated & ~truncated`` and
    an episode is ``terminated | truncated``, read at reset, before the next
    ``compute()`` clears them. The keys go into extras["log"] beside
    ``Episode_Termination/*``; the worker's TrainFallRate sums them.
    """
    if manager_cls is None:
        from mjlab.managers.termination_manager import TerminationManager as manager_cls
    if getattr(manager_cls.reset, "_lab_fall_counts", False):
        return
    orig = manager_cls.reset

    def reset(self, env_ids=None):
        extras = orig(self, env_ids)
        ids = slice(None) if env_ids is None else env_ids
        terminated = self._terminated_buf[ids]
        truncated = self._truncated_buf[ids]
        extras[FALLS_KEY] = int((terminated & ~truncated).sum().item())
        extras[EPISODES_KEY] = int((terminated | truncated).sum().item())
        return extras

    reset._lab_fall_counts = True
    manager_cls.reset = reset


def main() -> None:
    import mjlab.tasks  # noqa: F401

    for name in filter(None, os.environ.get(REGISTER_ENV, "").split(",")):
        importlib.import_module(name.strip())
    import mjlab.scripts.train as train

    install_hooks((train,))
    install_fall_counts()
    train.main()


if __name__ == "__main__":
    main()
