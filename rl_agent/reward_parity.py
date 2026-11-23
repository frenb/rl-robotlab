"""Compare two reward functions scored on the same simulator steps.

A reward test drives a robot for a short rollout (100 steps) under a
reference reward design and scores every step a second time with a candidate,
usually a reward spec's freshly compiled code. ``compare`` turns the two
reward streams into a verdict: the candidate passes when it tracks the
reference step by step (correlation) and over the rollout (total return).

Terms that never fire in a short random rollout (goal bonuses, crash
penalties) are reported as notes, not failures. Without a reference the
candidate is compared with itself, which still checks that it loads, runs,
stays finite and is not zero everywhere.

Stdlib only, so the dashboard, the car trainer and the mjlab workers can all
import it.
"""
import math

MIN_CORRELATION = 0.95
MAX_TOTAL_DIFF = 0.10


def _mean(xs):
    return sum(xs) / len(xs) if xs else 0.0


def correlation(a, b):
    """Pearson correlation, or None when either stream is constant."""
    ma, mb = _mean(a), _mean(b)
    va = sum((x - ma) ** 2 for x in a)
    vb = sum((y - mb) ** 2 for y in b)
    if va <= 1e-18 or vb <= 1e-18:
        return None
    return sum((x - ma) * (y - mb) for x, y in zip(a, b)) / math.sqrt(va * vb)


def _terms(ref_terms, cand_terms):
    out = []
    for name in sorted(set(ref_terms) | set(cand_terms)):
        r, c = ref_terms.get(name), cand_terms.get(name)
        row = {"term": name, "in_reference": r is not None, "in_candidate": c is not None}
        for side, xs in (("reference", r), ("candidate", c)):
            if xs is not None:
                row[f"{side}_mean"] = _mean(xs)
                row[f"{side}_fired"] = sum(1 for x in xs if abs(x) > 1e-12) / len(xs) if xs else 0.0
        out.append(row)
    return out


def compare(reference, candidate, *, ref_terms=None, cand_terms=None, episodes=1,
            min_correlation=MIN_CORRELATION, max_total_diff=MAX_TOTAL_DIFF):
    """Verdict for two equal-length reward streams scored on the same steps.

    ``reference`` / ``candidate``: per-sample rewards (steps x envs, flattened).
    ``ref_terms`` / ``cand_terms``: ``{term name: per-sample values}`` (optional).
    ``episodes``: how many parallel rollouts the samples come from, so totals
    are per rollout.
    """
    if len(reference) != len(candidate):
        raise ValueError(f"{len(reference)} reference samples vs {len(candidate)} candidate samples")
    problems, notes = [], []
    if not reference:
        return {"passed": False, "problems": ["the rollout produced no steps"], "notes": [], "samples": 0}
    finite = all(math.isfinite(x) for x in reference) and all(math.isfinite(x) for x in candidate)
    if not finite:
        problems.append("rewards are not all finite (NaN or infinity)")
    ref = [x if math.isfinite(x) else 0.0 for x in reference]
    cand = [x if math.isfinite(x) else 0.0 for x in candidate]
    diffs = [abs(c - r) for r, c in zip(ref, cand)]
    scale = _mean([abs(x) for x in ref]) or 1e-12
    corr = correlation(ref, cand)
    ref_total, cand_total = sum(ref) / episodes, sum(cand) / episodes
    total_diff = abs(cand_total - ref_total) / max(abs(ref_total), scale * len(ref) / episodes, 1e-12)
    mad = _mean(diffs)
    identical = max(diffs) <= 1e-9 + 1e-6 * scale

    if all(x == 0 for x in cand):
        problems.append("the candidate's reward is zero on every step")
    if not identical:
        if corr is None:
            if mad > 0.05 * scale:
                problems.append(f"the rewards differ by {mad:.4g} per step on average and one of them is constant")
        elif corr < min_correlation:
            problems.append(f"step-by-step correlation {corr:.3f} is below {min_correlation}")
        if total_diff > max_total_diff:
            problems.append(f"total reward {cand_total:.4g} differs from the reference's {ref_total:.4g} "
                            f"by {total_diff:.0%} (limit {max_total_diff:.0%})")

    terms = _terms(ref_terms or {}, cand_terms or {})
    for row in terms:
        name = row["term"]
        ref_fired, cand_fired = row.get("reference_fired"), row.get("candidate_fired")
        if row["in_reference"] and row["in_candidate"]:
            r, c = row["reference_mean"], row["candidate_mean"]
            row["diff"] = abs(c - r) / max(abs(r), 1e-12) if r or c else 0.0
            if row["diff"] > max_total_diff:
                problems.append(f"term {name} averages {c:.4g} per step vs the reference's {r:.4g}")
        elif row["in_reference"]:
            (problems if ref_fired else notes).append(
                f"term {name} is in the reference but not the candidate")
        else:
            (problems if cand_fired else notes).append(f"term {name} is new in the candidate")
        if row["in_candidate"] and not cand_fired and (ref_fired is None or not ref_fired):
            notes.append(f"term {name} never fired in this rollout")

    return {
        "passed": not problems,
        "problems": problems,
        "notes": notes,
        "samples": len(ref),
        "identical": identical,
        "correlation": corr,
        "mean_abs_diff": mad,
        "max_abs_diff": max(diffs),
        "reference_total": ref_total,
        "candidate_total": cand_total,
        "total_diff": total_diff,
        "thresholds": {"min_correlation": min_correlation, "max_total_diff": max_total_diff},
        "terms": terms,
    }
