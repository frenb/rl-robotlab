"""Score a short random rollout with two reward designs and compare them.

The environment runs under the reference design (or the task's default
rewards when there is none). A second reward manager, built from the
candidate design, is computed inside the environment's own reward step, so
both see exactly the same states, including the last state before a reset.
The result is ``reward_parity.compare`` plus the rollout's settings.

Design files are JSON ``{"name", "version", "code"}``, as the worker writes
them for training.
"""
import argparse
import importlib
import json
import pathlib
import sys
import time

import torch

_RL_AGENT = str(pathlib.Path(__file__).resolve().parents[1])
if _RL_AGENT not in sys.path:
    sys.path.insert(0, _RL_AGENT)

import mjlab.tasks  # noqa: E402,F401
from mjlab.envs import ManagerBasedRlEnv  # noqa: E402
from mjlab.managers.reward_manager import RewardManager  # noqa: E402
from mjlab.tasks.registry import load_env_cfg  # noqa: E402
from mjlab.utils.torch import configure_torch_backends  # noqa: E402

import reward_parity  # noqa: E402


def _load(path):
    return json.loads(pathlib.Path(path).read_text()) if path else None


def env_cfg_for(task_id, design_doc, reward_design, num_envs, seed):
    cfg = load_env_cfg(task_id, play=False)
    cfg.scene.num_envs = num_envs
    cfg.seed = seed
    if design_doc:
        name = design_doc.get("name") or str(design_doc.get("_id"))
        reward_design.apply(reward_design.compile_design(name, design_doc["code"]), cfg)
    return cfg


def _action_dim(env):
    manager = env.action_manager
    for attr in ("total_action_dim", "action_dim"):
        if hasattr(manager, attr):
            return int(getattr(manager, attr))
    return int(manager.action.shape[-1])


_MISSING = object()


class _SplitEnvState:
    """Separate env attributes for the candidate's reward terms.

    Some terms keep state on the env itself (e.g. ``env._prev_neck_actions``);
    computed twice per step, the second manager would see the first one's
    update. Attributes a reward step (re)assigns are swapped in and out so each
    manager only ever sees its own.
    """

    def __init__(self, env):
        self.env, self.cand = env, {}

    def _put(self, values):
        attrs = vars(self.env)
        for key, value in values.items():
            if value is _MISSING:
                attrs.pop(key, None)
            else:
                attrs[key] = value

    def compute_candidate(self, before, compute):
        attrs = vars(self.env)
        after = dict(attrs)
        keys = {k for k in set(before) | set(after) if before.get(k, _MISSING) is not after.get(k, _MISSING)}
        keys |= set(self.cand)
        self._put({k: self.cand.get(k, before.get(k, _MISSING)) for k in keys})
        out = compute()
        keys |= {k for k in set(attrs) | keys if attrs.get(k, _MISSING) is not self.cand.get(k, before.get(k, _MISSING))}
        self.cand = {k: attrs.get(k, _MISSING) for k in keys}
        self._put({k: after.get(k, _MISSING) for k in keys})
        return out


def run(task_id, reference, candidate, reward_design, *, steps, num_envs, seed, device):
    configure_torch_backends()
    torch.manual_seed(seed)
    env = ManagerBasedRlEnv(cfg=env_cfg_for(task_id, reference, reward_design, num_envs, seed), device=device)
    cand_cfg = env_cfg_for(task_id, candidate, reward_design, num_envs, seed)
    ref_mgr = env.reward_manager
    cand_mgr = RewardManager(cand_cfg.rewards, env)

    rows = {"ref": [], "cand": [], "ref_terms": {}, "cand_terms": {}}
    compute, reset = ref_mgr.compute, ref_mgr.reset

    def record(mgr, key, total):
        rows[key].extend(total.detach().float().cpu().tolist())
        step = mgr._step_reward.detach().float().cpu()
        for i, name in enumerate(mgr._term_names):
            rows[f"{key}_terms"].setdefault(name, []).extend(step[:, i].tolist())

    split = _SplitEnvState(env)

    def both_compute(dt):
        before = dict(vars(env))
        out = compute(dt)
        record(ref_mgr, "ref", out)
        record(cand_mgr, "cand", split.compute_candidate(before, lambda: cand_mgr.compute(dt)))
        return out

    def both_reset(*args, **kwargs):
        cand_mgr.reset(*args, **kwargs)
        return reset(*args, **kwargs)

    ref_mgr.compute, ref_mgr.reset = both_compute, both_reset
    start = time.time()
    env.reset()
    dim = _action_dim(env)
    with torch.inference_mode():
        for _ in range(steps):
            env.step(torch.rand(num_envs, dim, device=device) * 2 - 1)
    env.close()
    comparison = reward_parity.compare(rows["ref"], rows["cand"], ref_terms=rows["ref_terms"],
                                       cand_terms=rows["cand_terms"], episodes=num_envs)
    return {
        "task_id": task_id,
        "steps": steps,
        "num_envs": num_envs,
        "seed": seed,
        "actions": "uniform random in [-1, 1]",
        "reference": {"name": reference.get("name"), "version": reference.get("version")} if reference
        else {"name": "task default rewards", "version": None},
        "candidate": {"name": candidate.get("name"), "version": candidate.get("version")},
        **comparison,
        "wall_seconds": round(time.time() - start, 1),
    }


def main(register_modules=(), reward_design_module=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("task_id")
    parser.add_argument("--candidate", required=True, help="candidate design JSON")
    parser.add_argument("--reference", help="reference design JSON (default: the task's own rewards)")
    parser.add_argument("--steps", type=int, default=100)
    parser.add_argument("--num-envs", type=int, default=16)
    parser.add_argument("--seed", type=int, default=0)
    parser.add_argument("--out", required=True)
    parser.add_argument("--device", default="cuda:0" if torch.cuda.is_available() else "cpu")
    parser.add_argument("--register", nargs="*", default=list(register_modules))
    parser.add_argument("--reward-design-module", default=reward_design_module)
    args = parser.parse_args()
    for mod in args.register:
        importlib.import_module(mod)
    reward_design = importlib.import_module(args.reward_design_module)
    result = run(args.task_id, _load(args.reference), _load(args.candidate), reward_design,
                 steps=args.steps, num_envs=args.num_envs, seed=args.seed, device=args.device)
    pathlib.Path(args.out).write_text(json.dumps(result, indent=2))
    print(json.dumps({k: result[k] for k in ("passed", "problems", "correlation", "total_diff")}))


if __name__ == "__main__":
    main()
