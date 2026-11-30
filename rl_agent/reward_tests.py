"""The ``reward_tests`` queue: short reward-parity rollouts outside ``jobs``.

A reward test scores a 100-step rollout with a reference reward design and
a candidate (a reward spec's compiled code) and compares the two
(``reward_parity``). Tests live in their own collection so they never take
a place in the shared FIFO job queue: the mjlab workers run them on a side
thread next to training, and the car trainer between jobs.

Document::

    {robot, status: queued | running | done | error, task_id,
     reference: {design_id, name, version, code} | None,   # None: task default
     candidate: {name, version, code},
     spec_id, spec_field,      # where the verdict goes on design_specs
     steps, result, error, created_at, started_at, ended_at}

``spec_field`` is a dotted path on the spec (``compile.<robot>.test`` for a
compile waiting for review, ``published_test.<robot>`` for accepted code).
The verdict is only written while that field still names this test, so a
newer test is never overwritten by an older one.
"""
import datetime
import traceback

COLLECTION = "reward_tests"
STEPS = 100


def now():
    return datetime.datetime.now(datetime.timezone.utc)


def requeue_interrupted(db, robot):
    """Put tests a crashed or restarted worker left running back in the queue."""
    return db[COLLECTION].update_many({"robot": robot, "status": "running"},
                                      {"$set": {"status": "queued", "started_at": None}}).modified_count


def claim(db, robot):
    return db[COLLECTION].find_one_and_update(
        {"robot": robot, "status": "queued"},
        {"$set": {"status": "running", "started_at": now()}},
        sort=[("created_at", 1)], return_document=True)


def summary(test_id, result=None, error=None):
    out = {"test_id": str(test_id), "ended_at": now()}
    if error:
        return {**out, "state": "error", "passed": False, "problems": [error]}
    keep = ("passed", "problems", "notes", "correlation", "mean_abs_diff", "total_diff",
            "reference_total", "candidate_total", "identical", "samples", "steps", "task_id")
    return {**out, "state": "passed" if result.get("passed") else "failed",
            **{k: result.get(k) for k in keep}, "reference": result.get("reference")}


def finish(db, test, result=None, error=None):
    status = "error" if error else "done"
    db[COLLECTION].update_one({"_id": test["_id"]}, {"$set": {
        "status": status, "result": result, "error": error, "ended_at": now()}})
    if test.get("spec_id") and test.get("spec_field"):
        field = test["spec_field"]
        filt = {"_id": _spec_id(test["spec_id"]), f"{field}.test_id": str(test["_id"])}
        db.design_specs.update_one(filt, {"$set": {field: summary(test["_id"], result, error)}})


def run_one(db, robot, runner, log=print):
    """Claim and run the oldest queued test for ``robot``; False when none."""
    test = claim(db, robot)
    if test is None:
        return False
    log(f"[reward-test] {test['_id']}: {test['candidate'].get('name')} vs "
        f"{(test.get('reference') or {}).get('name') or 'task default'} on {test.get('task_id') or robot}")
    try:
        result = runner(test)
    except Exception as exc:  # noqa: BLE001
        log(traceback.format_exc())
        finish(db, test, error=f"{type(exc).__name__}: {exc}"[:2000])
        return True
    finish(db, test, result=result)
    log(f"[reward-test] {test['_id']}: {'passed' if result.get('passed') else 'failed'} "
        f"{'; '.join(result.get('problems') or [])}")
    return True


def _spec_id(value):
    try:
        from bson import ObjectId
        return ObjectId(str(value))
    except Exception:  # noqa: BLE001
        return value
