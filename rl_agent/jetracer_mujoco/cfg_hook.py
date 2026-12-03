"""Cfg hooks the jetracer_mujoco worker hands to mjlab_core.train_entry.

``apply`` is installed as ``MJLAB_CFG_HOOK`` on TRAIN jobs with a reward
design, experiment design or stage settings; ``apply_agent`` as
``MJLAB_RL_CFG_HOOK`` whenever an experiment design is attached.
"""
import json
import os
import pathlib
import sys

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))
import experiment_design  # noqa: E402
import reward_design  # noqa: E402
from mjlab_core import stage_settings  # noqa: E402

DESIGN_ENV = "MJLAB_REWARD_DESIGN"
EXPERIMENT_ENV = "MJLAB_EXPERIMENT_DESIGN"
_compiled = None
_experiment = None


def _design():
    global _compiled
    if _compiled is None:
        doc = json.loads(pathlib.Path(os.environ[DESIGN_ENV]).read_text())
        _compiled = reward_design.compile_design(doc.get("name") or str(doc.get("_id")), doc["code"]), doc
    return _compiled


def _experiment_design():
    global _experiment
    if _experiment is None:
        doc = json.loads(pathlib.Path(os.environ[EXPERIMENT_ENV]).read_text())
        _experiment = experiment_design.validate(doc["fields"]), doc
    return _experiment


def apply(task_id, env_cfg, play=False):
    if os.environ.get(DESIGN_ENV):
        design, doc = _design()
        plan = reward_design.apply(design, env_cfg)
        if not play:
            summary = ", ".join(f"{kind} {sorted(names)}" for kind, names in plan.items() if names)
            print(f"[reward_design] {task_id}: applied {design.name!r} v{doc.get('version')}: "
                  f"{summary or 'no changes'}", flush=True)
    if os.environ.get(EXPERIMENT_ENV) and not play:
        fields, doc = _experiment_design()
        changed = experiment_design.apply_env(fields, env_cfg)
        print(f"[experiment_design] {task_id}: env from {doc.get('name')!r} v{doc.get('version')}: "
              f"{', '.join(changed) or 'no changes'}", flush=True)
    settings = stage_settings.from_env()
    if settings and not play:
        changed = stage_settings.apply(env_cfg, settings)
        print(f"[stage_settings] {task_id}: {', '.join(changed) or 'no changes'}", flush=True)


def apply_agent(task_id, agent_cfg):
    if not os.environ.get(EXPERIMENT_ENV):
        return
    fields, doc = _experiment_design()
    changed = experiment_design.apply_agent(fields, agent_cfg)
    print(f"[experiment_design] {task_id}: agent from {doc.get('name')!r} v{doc.get('version')}: "
          f"{', '.join(changed) or 'no changes'}", flush=True)
