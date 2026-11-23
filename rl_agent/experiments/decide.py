"""Turns per-seed eval metrics into effects, guardrail checks and a verdict.

For each arm against the control, on the primary metric:
  * effect = arm mean - control mean, with a Welch interval at the Bonferroni
    level 1 - alpha / arms (so it agrees with Holm's first step) and a
    Holm-adjusted p-value;
  * effects are reported as improvements (sign flipped for lower-is-better);
  * an arm is a candidate when its adjusted p is below alpha, the interval's
    lower end clears ``min_effect``, and every guardrail is within its
    allowed regression of the control.
The best candidate (largest mean improvement) is proposed; it is applied
automatically when its lower end also clears ``auto_threshold`` and the kind
of change may auto-apply. No candidate rejects the experiment.
"""
from . import model, stats


def _values(samples, metric):
    return [s[metric] for s in samples
            if isinstance(s.get(metric), (int, float)) and not isinstance(s.get(metric), bool)]


def analyze(exp, samples_by_arm):
    """``(results, decision)`` for ``samples_by_arm[i]`` = list of eval metric dicts."""
    plan = exp["plan"]
    metric = plan["primary_metric"]
    sign = 1.0 if model.direction(metric, plan.get("direction")) == "higher" else -1.0
    alpha = float(plan.get("alpha") or model.DEFAULT_ALPHA)
    min_effect = float(plan.get("min_effect") or 0.0)
    auto = plan.get("auto_threshold")
    n_arms = len(samples_by_arm) - 1
    confidence = 1.0 - alpha / max(n_arms, 1)

    per_arm = []
    for i, samples in enumerate(samples_by_arm):
        row = {"arm": i, "label": model.arm_label(exp, i), **stats.summary(_values(samples, metric))}
        row["guardrails"] = {g["metric"]: stats.summary(_values(samples, g["metric"]))["mean"]
                             for g in plan.get("guardrails") or []}
        per_arm.append(row)

    control = _values(samples_by_arm[0], metric)
    raw = [stats.welch(_values(s, metric), control, confidence) for s in samples_by_arm[1:]]
    adjusted = stats.holm([w["p"] for w in raw if w]) if any(raw) else []
    adj_iter = iter(adjusted)

    effects, guardrails = [], []
    for i, w in enumerate(raw, start=1):
        if w is None:
            effects.append({"arm": i, "label": per_arm[i]["label"], "delta": None, "ci_low": None,
                            "ci_high": None, "p": None, "p_adj": None, "candidate": False,
                            "reason": f"needs at least {model.MIN_SEEDS_PER_ARM} finished seeds on both sides"})
            continue
        lo, hi = sorted((sign * w["ci_low"], sign * w["ci_high"]))
        eff = {"arm": i, "label": per_arm[i]["label"], "delta": sign * w["delta"], "ci_low": lo,
               "ci_high": hi, "p": w["p"], "p_adj": next(adj_iter), "df": w["df"]}
        checks = [_guardrail(g, per_arm[i], per_arm[0]) for g in plan.get("guardrails") or []]
        guardrails.append({"arm": i, "label": eff["label"], "checks": checks})
        broken = [c["metric"] for c in checks if not c["passed"]]
        if eff["p_adj"] >= alpha:
            eff["reason"] = f"not significant (adjusted p {eff['p_adj']:.3g} >= {alpha:g})"
        elif lo < min_effect:
            eff["reason"] = f"lower end {lo:.4g} is below the minimum effect {min_effect:g}"
        elif broken:
            eff["reason"] = "guardrail regression: " + ", ".join(broken)
        else:
            eff["reason"] = "clears the minimum effect with every guardrail in bounds"
        eff["candidate"] = eff["reason"].startswith("clears")
        effects.append(eff)

    results = {"metric": metric, "direction": "higher" if sign > 0 else "lower",
               "confidence": confidence, "alpha": alpha, "per_arm": per_arm,
               "effects": effects, "guardrails": guardrails}
    winners = sorted((e for e in effects if e["candidate"]), key=lambda e: -e["delta"])
    if not winners:
        best = max((e for e in effects if e["delta"] is not None), key=lambda e: e["delta"], default=None)
        reason = (f"no arm beat the control: {best['label']} {best['reason']}" if best
                  else "no arm had enough finished seeds to compare")
        return results, {"verdict": "rejected", "arm": None, "reason": reason}
    win = winners[0]
    can_auto = (auto is not None and exp.get("kind", "design") in model.AUTO_APPLY_KINDS
                and win["ci_low"] >= float(auto))
    reason = (f"{win['label']} improves {metric} by {win['delta']:.4g} "
              f"(CI {win['ci_low']:.4g} to {win['ci_high']:.4g})")
    if can_auto:
        return results, {"verdict": "applied", "arm": win["arm"],
                         "reason": reason + f"; the lower end clears the auto-apply threshold {float(auto):g}"}
    return results, {"verdict": "proposed", "arm": win["arm"], "reason": reason}


def _guardrail(g, arm, control):
    metric = g["metric"]
    a, c = arm["guardrails"].get(metric), control["guardrails"].get(metric)
    limit = float(g.get("max_regression") or 0.0)
    if a is None or c is None:
        return {"metric": metric, "control": c, "arm": a, "regression": None, "max_regression": limit,
                "passed": False, "reason": "not reported by every arm's evals"}
    worse = (c - a) if model.direction(metric, g.get("direction")) == "higher" else (a - c)
    return {"metric": metric, "control": c, "arm": a, "regression": worse, "max_regression": limit,
            "passed": worse <= limit}
