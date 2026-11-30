"""Experiments: a control and one or more arms, compared on a metric fixed
before anything runs.

Experiment documents (``experiments``)::

    title, robot, kind, hypothesis
    gym_id, budget, seeds           shared by every arm (budget in the robot's budget_field)
    control, arms                   {label, change}; change = {reward_design_id?,
                                    experiment_design_id?, stage_settings?, init_checkpoint?}
    plan                            {primary_metric, direction, min_effect, auto_threshold,
                                     guardrails: [{metric, direction, max_regression}],
                                     alpha, eval: {fallen_probability?}}
    status                          see STATUSES
    resolved                        per arm: the change with design versions frozen at start
    jobs                            [{arm, seed, role: train | eval, job_id, reused_from?}]
    results, decision, apply, origin, error

Arm 0 is the control; arms[i] is arm i + 1.
"""
import hashlib
import json

STATUSES = ("draft", "queued", "running", "analyzing", "rejected", "proposed", "applied",
            "reverted", "failed", "cancelled",
            # requests the engine carries out on its next tick
            "cancel_requested", "apply_requested", "revert_requested")
ACTIVE = ("queued", "running", "analyzing", "cancel_requested", "apply_requested", "revert_requested")
FINAL = ("rejected", "proposed", "applied", "reverted", "failed", "cancelled")
KINDS = ("design",)
AUTO_APPLY_KINDS = ("design", "skill")
EVALUATORS = ("train_eval",)
CHANGE_KEYS = ("reward_design_id", "experiment_design_id", "stage_settings", "init_checkpoint")
# Where applying an arm writes each key on its gym (the launch form and
# create_job read them).
GYM_DEFAULT_FIELDS = {
    "reward_design_id": "default_reward_design_id",
    "experiment_design_id": "default_experiment_design_id",
    "stage_settings": "default_stage_settings",
    "init_checkpoint": "default_init_checkpoint",
}

# Metrics where lower is better; everything else defaults to higher.
LOWER_IS_BETTER = {"fall_rate"}

DEFAULT_SEEDS = 3
DEFAULT_ALPHA = 0.05
MIN_SEEDS_PER_ARM = 2


def all_arms(exp):
    return [exp["control"], *exp.get("arms", [])]


def arm_label(exp, index):
    arm = all_arms(exp)[index]
    return arm.get("label") or ("control" if index == 0 else f"arm {index}")


def seeds(exp):
    return list(range(1, int(exp.get("seeds") or DEFAULT_SEEDS) + 1))


def direction(metric, given=None):
    if given in ("higher", "lower"):
        return given
    return "lower" if metric in LOWER_IS_BETTER else "higher"


def fingerprint(robot, gym_id, task_id, budget, resolved, eval_opts):
    """Hash of everything that decides a run's result except its seed; runs
    with the same fingerprint and seed are interchangeable (control reuse)."""
    blob = json.dumps({
        "robot": robot, "gym": gym_id, "task": task_id, "budget": budget,
        "change": {k: resolved.get(k) for k in sorted(resolved)}, "eval": eval_opts or {},
    }, sort_keys=True, default=str)
    return hashlib.sha1(blob.encode()).hexdigest()[:16]


def job_key(exp_id, arm, seed, role):
    return f"exp:{exp_id}:{arm}:{seed}:{role}"
