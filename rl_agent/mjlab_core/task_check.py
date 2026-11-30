"""Checks that a newly written mjlab task trains before it is imported.

Run in a trainer image:

  python task_check.py --register aliengo.tasks --task Mjlab-Velocity-Flat-Unitree-Aliengo \
      [--train-iterations 40]

For each task: it registers; with zero actions (the default pose held by the
PD actuators) nothing turns NaN and the robot stays up: for static balance
(quadrupeds) few episodes end early and the base stays near its starting
height, for dynamic balance (bipeds, constants.BALANCE = "dynamic") the median
time to the first fall is at least a second, and a fixed-base arm keeps its
joints near the default pose; with random actions nothing turns NaN. The rollouts
leave out interval events (pushes): they test the model, not a policy. With
--train-iterations, a short PPO run must raise the mean episode reward. Prints
one JSON line: {"ok": bool, "tasks": [{"task": ..., "checks": [...]}]}.
"""
from __future__ import annotations

import argparse
import contextlib
import importlib
import importlib.util
import io
import json
import re
import sys
import tempfile
from dataclasses import asdict
from pathlib import Path

_RL_AGENT = str(Path(__file__).resolve().parents[1])
if _RL_AGENT not in sys.path:
    sys.path.insert(0, _RL_AGENT)

MEAN_REWARD = re.compile(r"Mean reward:\s*(-?[\d.]+(?:e[-+]?\d+)?)")
NAN_REWARD = re.compile(r"Mean reward:\s*-?(nan|inf)", re.IGNORECASE)


def design_hook(path, plugin_dir):
    """A cfg hook applying the reward design in ``path`` (JSON with name and
    code) through the robot's plugin ``reward_design`` module, as its worker
    does at job start. Returns the plan (drop / override / add)."""
    if plugin_dir not in sys.path:
        sys.path.insert(0, plugin_dir)
    reward_design = importlib.import_module("reward_design")
    doc = json.loads(Path(path).read_text())
    design = reward_design.compile_design(doc.get("name") or "design", doc["code"])
    return lambda cfg: reward_design.apply(design, cfg)


def check(name, ok, detail, **extra):
    return {"name": name, "ok": bool(ok), "detail": detail, **extra}


def _base_height(env):
    return env.scene["robot"].data.root_link_pos_w[:, 2]


def _term_edits(before, rewards):
    """Per term the design touched: weight before -> after, and the params it changed."""
    def plain(v):
        # Designs are JSON, so a task's tuple comes back from them as a list.
        return [plain(x) for x in v] if isinstance(v, (list, tuple)) else v

    def differs(a, b):
        try:
            return bool(plain(a) != plain(b))
        except Exception:  # noqa: BLE001 - tensors have no single truth value
            return True

    edits = {}
    for name in sorted(set(before) | set(rewards)):
        term = rewards.get(name)
        if name not in before:
            edits[name] = {"added": True, "weight": term.weight, "params": sorted(term.params or {})}
        elif term is None:
            edits[name] = {"dropped": True, "weight": before[name][0]}
        else:
            weight, params = before[name]
            new = term.params or {}
            keys = sorted(k for k in set(params) | set(new) if differs(params.get(k), new.get(k)))
            if weight != term.weight or keys:
                edits[name] = {"weight": [weight, term.weight], "params": keys}
    return edits


def rollout(env, steps, action_fn, terms=None):
    """Run steps; returns (all finite, early terminations, final mean base height,
    each env's first early-termination step, or steps if none). With ``terms``
    (a dict), fills it with each reward term's mean weighted per-step value and
    whether it stayed finite."""
    import torch

    finite = True
    early = 0
    first_fall = torch.full((env.num_envs,), steps, device=env.device)
    manager = env.reward_manager
    term_sum = torch.zeros(len(manager.active_terms), device=env.device)
    term_finite = torch.ones(len(manager.active_terms), dtype=torch.bool, device=env.device)
    env.reset()
    for step in range(steps):
        obs, rew, terminated, truncated, _ = env.step(action_fn())
        tensors = [rew, *(v for v in (obs.values() if isinstance(obs, dict) else [obs]) if torch.is_tensor(v))]
        finite = finite and all(bool(torch.isfinite(t).all()) for t in tensors)
        fell = terminated & ~truncated
        early += int(fell.sum())
        first_fall = torch.where(fell & (first_fall == steps), step, first_fall)
        if terms is not None:
            step_reward = manager._step_reward
            term_finite &= torch.isfinite(step_reward).all(dim=0)
            term_sum += torch.nan_to_num(step_reward).mean(dim=0)
    if terms is not None:
        for i, name in enumerate(manager.active_terms):
            terms[name] = {"mean": round(float(term_sum[i]) / steps, 5), "finite": bool(term_finite[i])}
    return finite, early, float(_base_height(env).mean()), first_fall


def check_rollouts(task_id, num_envs, steps, device, balance="static", design=None):
    """With ``design`` (a cfg hook returning the reward design's plan), checks
    the design instead of the robot: it applies, and every reward term stays
    finite; the standing checks are skipped."""
    import torch
    from mjlab.envs import ManagerBasedRlEnv
    from mjlab.tasks.registry import load_env_cfg

    cfg = load_env_cfg(task_id)
    cfg.scene.num_envs = num_envs
    out = []
    if design is not None:
        before = {k: (v.weight, dict(v.params or {})) for k, v in cfg.rewards.items() if v is not None}
        try:
            plan = design(cfg)
        except Exception as exc:  # noqa: BLE001
            return [check("reward design applies", False, f"{type(exc).__name__}: {exc}")]
        changed = {k: sorted(v) for k, v in plan.items() if v}
        out.append(check("reward design applies", True,
                         "; ".join(f"{k} {', '.join(v)}" for k, v in changed.items()) or "no changes (passthrough)",
                         plan=changed, default_terms=sorted(before), terms=sorted(cfg.rewards),
                         edits=_term_edits(before, cfg.rewards)))
    # Pushes topple a robot that only holds its pose; standing is what's checked here.
    cfg.events = {k: v for k, v in cfg.events.items() if getattr(v, "mode", None) != "interval"}
    # Robots spawned on slopes and steps fall over without a policy now and then.
    rough = cfg.scene.terrain is not None and cfg.scene.terrain.terrain_generator is not None
    env = ManagerBasedRlEnv(cfg=cfg, device=device)
    try:
        shape = env.action_space.shape
        robot = env.scene["robot"]
        env.reset()
        start = float(_base_height(env).mean())
        finite, early, height, first_fall = rollout(env, steps, lambda: torch.zeros(shape, device=env.device))
        episodes = num_envs
        out.append(check("zero actions: finite", finite, "observations and rewards stay finite" if finite else "NaN or inf appeared"))
        if design is not None:
            terms = {}
            finite, early, _, _ = rollout(env, steps, lambda: 2 * torch.rand(shape, device=env.device) - 1, terms)
            bad = sorted(k for k, v in terms.items() if not v["finite"])
            out.append(check("random actions: finite", finite and not bad,
                             f"finite; {early} early terminations in {steps} steps" if finite and not bad
                             else f"NaN or inf appeared{' in ' + ', '.join(bad) if bad else ''}", terms=terms))
            # A custom term that raises after its first call contributes 0 instead of failing the run.
            custom = {k: v.func for k, v in cfg.rewards.items() if hasattr(v.func, "failures")}
            if custom:
                failing = {k: f.failures for k, f in custom.items() if f.failures}
                out.append(check("custom terms run", not failing,
                                 ", ".join(f"{k}: {f.calls} calls" for k, f in custom.items()) if not failing
                                 else "raised and contributed 0: " + ", ".join(f"{k} ({n} of {custom[k].calls} calls)"
                                                                               for k, n in failing.items()),
                                 calls={k: f.calls for k, f in custom.items()}))
            return out
        if robot.is_fixed_base:
            # Resets offset the joints a little; the PD hold should still keep each near its default under gravity.
            sag = (robot.data.joint_pos - robot.data.default_joint_pos).abs().mean(dim=0)
            worst = int(sag.argmax())
            out.append(check("zero actions: holds pose", early == 0 and float(sag.max()) < 0.2,
                             f"{early} early terminations in {steps} steps; largest mean joint offset from the "
                             f"default pose {float(sag.max()):.3f} rad ({robot.joint_names[worst]}; under 0.2 "
                             f"allowed)", max_offset=float(sag.max())))
        elif balance == "dynamic":
            # Held joints can't balance a biped (mjlab's own G1 tips over in ~1.5 s);
            # bad gains or a bad spawn height collapse it far sooner.
            upright_s = float(first_fall.float().median()) * env.step_dt
            out.append(check("zero actions: holds up", upright_s >= 1.0,
                             f"median time to first fall {upright_s:.2f} s with joints held at the default pose "
                             f"(1.0 s needed; a biped can't balance without a policy); {early} falls in {steps} "
                             f"steps; base started at {start:.3f} m", upright_s=upright_s, falls=early))
        else:
            allowed = episodes // 2 if rough else episodes // 4
            out.append(check("zero actions: stands", early <= allowed and height > 0.6 * start,
                             f"{early} of {episodes} robots fell in {steps} steps (up to {allowed} allowed"
                             f"{' on rough terrain' if rough else ''}); base height {height:.3f} m "
                             f"(started at {start:.3f} m)", start_height=start, end_height=height, falls=early))
        finite, early, height, _ = rollout(env, steps, lambda: 2 * torch.rand(shape, device=env.device) - 1)
        out.append(check("random actions: finite", finite,
                         f"finite; {early} early terminations in {steps} steps" if finite else "NaN or inf appeared"))
    finally:
        env.close()
    return out


def check_training(task_id, iterations, num_envs, device, design=None):
    from mjlab.envs import ManagerBasedRlEnv
    from mjlab.rl import RslRlVecEnvWrapper
    from mjlab.tasks.registry import load_env_cfg, load_rl_cfg, load_runner_cls
    from rsl_rl.runners import OnPolicyRunner

    cfg = load_env_cfg(task_id)
    cfg.scene.num_envs = num_envs
    if design is not None:
        design(cfg)
    agent_cfg = load_rl_cfg(task_id)
    agent_cfg.logger = "tensorboard"
    env = RslRlVecEnvWrapper(ManagerBasedRlEnv(cfg=cfg, device=device), clip_actions=agent_cfg.clip_actions)
    buf = io.StringIO()
    try:
        with tempfile.TemporaryDirectory() as log_dir:
            runner = (load_runner_cls(task_id) or OnPolicyRunner)(env, asdict(agent_cfg), log_dir=log_dir, device=device)
            with contextlib.redirect_stdout(buf):
                runner.learn(num_learning_iterations=iterations, init_at_random_ep_len=True)
    finally:
        env.close()
    # A new task must learn; a design only has to train cleanly, since some tasks'
    # totals fall from scratch whatever the design (OpenBeni's jump: -31 -> -82).
    name = "short training: finite" if design is not None else "short training: reward rises"
    if NAN_REWARD.search(buf.getvalue()):
        return [check(name, False, "the mean episode reward became NaN or inf")]
    rewards = [float(m) for m in MEAN_REWARD.findall(buf.getvalue())]
    if len(rewards) < 4:
        return [check(name, False, f"only {len(rewards)} mean-reward readings in the log")]
    k = max(1, len(rewards) // 4)
    first, last = sum(rewards[:k]) / k, sum(rewards[-k:]) / k
    return [check(name, design is not None or last > first,
                  f"mean episode reward {first:.2f} over the first {k} iterations -> {last:.2f} over the last {k} "
                  f"({iterations} iterations, {num_envs} envs)", first=first, last=last)]


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--register", nargs="*", default=[])
    parser.add_argument("--task", nargs="+", required=True)
    parser.add_argument("--num-envs", type=int, default=32)
    parser.add_argument("--steps", type=int, default=250)
    parser.add_argument("--train-iterations", type=int, default=0)
    parser.add_argument("--train-envs", type=int, default=1024)
    parser.add_argument("--device", default="cuda:0")
    parser.add_argument("--balance", choices=("static", "dynamic"),
                        help="Default: the package's constants.BALANCE, else static.")
    parser.add_argument("--reward-design", help="JSON file with a reward design's name and code: check the "
                        "design on each task instead of the task itself.")
    parser.add_argument("--design-plugin", help="The robot's plugin folder holding reward_design.py "
                        "(e.g. /python_ws/src/openbeni); required with --reward-design.")
    args = parser.parse_args()

    import mjlab.tasks  # noqa: F401
    from mjlab.tasks.registry import list_tasks

    results = []
    for mod in args.register:
        try:
            importlib.import_module(mod)
        except Exception as exc:  # noqa: BLE001
            print(json.dumps({"ok": False, "error": f"importing {mod} failed: {type(exc).__name__}: {exc}"}))
            return 1
    balance = args.balance
    for mod in args.register:
        if balance is None and importlib.util.find_spec(f"{mod}.constants") is not None:
            balance = getattr(importlib.import_module(f"{mod}.constants"), "BALANCE", None)
    balance = balance or "static"
    design = None
    if args.reward_design:
        if not args.design_plugin:
            parser.error("--reward-design needs --design-plugin")
        try:
            design = design_hook(args.reward_design, args.design_plugin)
        except Exception as exc:  # noqa: BLE001
            print(json.dumps({"ok": False, "error": f"the reward design doesn't compile: {type(exc).__name__}: {exc}"}))
            return 1
    registered = set(list_tasks())
    for task_id in args.task:
        checks = [check("registers", task_id in registered,
                        "registered" if task_id in registered else f"not registered; matching: "
                        f"{sorted(t for t in registered if t.split('-')[-1] in task_id)}")]
        if checks[0]["ok"]:
            try:
                checks += check_rollouts(task_id, args.num_envs, args.steps, args.device, balance, design)
                if args.train_iterations and all(c["ok"] for c in checks):
                    checks += check_training(task_id, args.train_iterations, args.train_envs, args.device, design)
            except Exception as exc:  # noqa: BLE001
                import traceback
                checks.append(check("builds and steps", False,
                                    f"{type(exc).__name__}: {exc}\n{traceback.format_exc()}"))
        results.append({"task": task_id, "checks": checks})
    ok = all(c["ok"] for r in results for c in r["checks"])
    print(json.dumps({"ok": ok, "tasks": results}))
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
