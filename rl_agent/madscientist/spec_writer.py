"""Write reward specs for mjlab tasks' built-in rewards on request.

The dashboard (``POST /write_task_reward_spec``, the MCP tool
``write_task_reward_spec``) inserts a ``spec_writes`` document::

    {robot, task_id, redo, publish, status: queued|running|done|error,
     log: [str], spec_id, result: {published, comparison, reward_test}, error}

This loop claims one at a time and runs ``convert_designs.convert`` for the
task: the LLM describes the task's reward as a spec, the spec compiler (its own
thread) compiles it with the robot's template, the dashboard's 100-step reward
test compares it with the task's reward, and a passing compile is published
unless ``publish`` is false.
"""
from __future__ import annotations

import datetime
import time
import traceback

from . import convert_designs, researcher, spec_compiler

DEFAULT_POLL_INTERVAL_SECONDS = 10


def _now():
    return datetime.datetime.now(datetime.timezone.utc)


def _claim(db):
    return db.spec_writes.find_one_and_update(
        {"status": "queued"}, {"$set": {"status": "running", "started_at": _now()}},
        sort=[("created_at", 1)], return_document=True)


def run_once(db, client, *, monthly_budget_usd, call=None):
    """Process one queued spec write. Returns True when there was one."""
    req = _claim(db)
    if not req:
        return False

    def log(msg):
        print(f"spec_writer: {msg}", flush=True)
        db.spec_writes.update_one({"_id": req["_id"]}, {"$push": {"log": f"{_now():%H:%M:%S} {msg}"}})

    try:
        budget = researcher.fetch_budget_status(db, monthly_budget_usd=monthly_budget_usd, max_proposals_per_day=0)
        if budget["remaining_this_month_usd"] <= 0:
            raise ValueError(f"SMART-E's monthly budget (${monthly_budget_usd:.0f}) is spent")
        design = convert_designs.task_design(db, req["robot"], req["task_id"])
        out = convert_designs.convert(db, client, call or spec_compiler.default_call(), design,
                                      redo=bool(req.get("redo")), task_id=req["task_id"],
                                      publish=req.get("publish", True), log=log)
        conv = out["conversion"]
        update = {"status": "done", "spec_id": str(out["spec_id"]),
                  "result": {"published": out["published"], "compile_ok": conv["compile_ok"],
                             "compile_problems": conv["compile_problems"], "comparison": conv["comparison"],
                             "reward_test": conv["reward_test"]}}
    except Exception as e:  # noqa: BLE001
        traceback.print_exc()
        update = {"status": "error", "error": f"{type(e).__name__}: {e}"}
    db.spec_writes.update_one({"_id": req["_id"]}, {"$set": {**update, "finished_at": _now()}})
    return True


def write_loop(db, anthropic_client, *, monthly_budget_usd,
               poll_interval_seconds=DEFAULT_POLL_INTERVAL_SECONDS, should_stop_fn=lambda: False):
    print(f"spec_writer: polling every {poll_interval_seconds}s", flush=True)
    db.spec_writes.update_many({"status": "running"}, {"$set": {"status": "queued"}})
    while not should_stop_fn():
        try:
            busy = run_once(db, anthropic_client, monthly_budget_usd=monthly_budget_usd)
        except Exception:  # noqa: BLE001
            traceback.print_exc()
            busy = False
        if not busy:
            for _ in range(poll_interval_seconds):
                if should_stop_fn():
                    return
                time.sleep(1)
