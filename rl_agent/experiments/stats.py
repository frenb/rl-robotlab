"""Arm statistics: Welch's t interval for a difference in means, and Holm's
correction across arms. Pure Python (the engine's image has no scipy)."""
import math


def summary(values):
    """``{n, mean, sd, min, max}`` of a list of numbers (sd is the sample sd)."""
    n = len(values)
    if not n:
        return {"n": 0, "mean": None, "sd": None, "min": None, "max": None}
    mean = sum(values) / n
    sd = math.sqrt(sum((v - mean) ** 2 for v in values) / (n - 1)) if n > 1 else None
    return {"n": n, "mean": mean, "sd": sd, "min": min(values), "max": max(values)}


def _betacf(a, b, x):
    """Continued fraction for the regularized incomplete beta (Numerical Recipes)."""
    tiny, qab, qap, qam = 1e-300, a + b, a + 1.0, a - 1.0
    c, d = 1.0, 1.0 - qab * x / qap
    d = 1.0 / (d if abs(d) > tiny else tiny)
    h = d
    for m in range(1, 300):
        m2 = 2 * m
        aa = m * (b - m) * x / ((qam + m2) * (a + m2))
        d = 1.0 + aa * d
        d = 1.0 / (d if abs(d) > tiny else tiny)
        c = 1.0 + aa / c
        c = c if abs(c) > tiny else tiny
        h *= d * c
        aa = -(a + m) * (qab + m) * x / ((a + m2) * (qap + m2))
        d = 1.0 + aa * d
        d = 1.0 / (d if abs(d) > tiny else tiny)
        c = 1.0 + aa / c
        c = c if abs(c) > tiny else tiny
        delta = d * c
        h *= delta
        if abs(delta - 1.0) < 3e-14:
            break
    return h


def _betainc(a, b, x):
    if x <= 0.0:
        return 0.0
    if x >= 1.0:
        return 1.0
    front = math.exp(math.lgamma(a + b) - math.lgamma(a) - math.lgamma(b)
                     + a * math.log(x) + b * math.log(1.0 - x))
    if x < (a + 1.0) / (a + b + 2.0):
        return front * _betacf(a, b, x) / a
    return 1.0 - front * _betacf(b, a, 1.0 - x) / b


def t_sf2(t, df):
    """Two-sided p-value of Student's t with ``df`` degrees of freedom."""
    return _betainc(df / 2.0, 0.5, df / (df + t * t))


def t_quantile(p, df):
    """The ``p`` quantile (p > 0.5) of Student's t, by bisection."""
    target = 2.0 * (1.0 - p)
    lo, hi = 0.0, 1.0
    while t_sf2(hi, df) > target:
        hi *= 2.0
    for _ in range(200):
        mid = (lo + hi) / 2.0
        if t_sf2(mid, df) > target:
            lo = mid
        else:
            hi = mid
    return (lo + hi) / 2.0


def welch(arm, control, confidence=0.95):
    """``arm - control`` on means, with Welch's t interval and two-sided p.

    Returns None when either side has fewer than two values."""
    a, c = summary(arm), summary(control)
    if a["n"] < 2 or c["n"] < 2:
        return None
    delta = a["mean"] - c["mean"]
    va, vc = a["sd"] ** 2 / a["n"], c["sd"] ** 2 / c["n"]
    se = math.sqrt(va + vc)
    if se == 0.0:
        return {"delta": delta, "ci_low": delta, "ci_high": delta, "p": 0.0 if delta else 1.0,
                "df": None, "se": 0.0}
    df = (va + vc) ** 2 / (va ** 2 / (a["n"] - 1) + vc ** 2 / (c["n"] - 1))
    half = t_quantile(1.0 - (1.0 - confidence) / 2.0, df) * se
    return {"delta": delta, "ci_low": delta - half, "ci_high": delta + half,
            "p": t_sf2(delta / se, df), "df": df, "se": se}


def holm(pvalues):
    """Holm-adjusted p-values, in the input order."""
    m = len(pvalues)
    order = sorted(range(m), key=lambda i: pvalues[i])
    out, running = [0.0] * m, 0.0
    for rank, i in enumerate(order):
        running = max(running, min(1.0, (m - rank) * pvalues[i]))
        out[i] = running
    return out
