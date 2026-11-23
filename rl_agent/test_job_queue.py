"""Tests for cross-robot FIFO ordering in job_queue.

Needs a Mongo server (MONGO_URL); uses a throwaway database, never ``robotaxi``.
"""
import datetime
import os
import pathlib
import sys

import pytest
from bson import ObjectId
from pymongo import MongoClient

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
import job_queue  # noqa: E402

T0 = datetime.datetime(2026, 1, 1, tzinfo=datetime.timezone.utc)
NOW = T0 + datetime.timedelta(hours=1)


@pytest.fixture
def db():
    client = MongoClient(os.environ.get("MONGO_URL", "mongodb://root:example@localhost:27017/"),
                         serverSelectionTimeoutMS=5000)
    database = client["job_queue_test"]
    client.drop_database(database.name)
    yield database
    client.drop_database(database.name)


def add_job(db, minute, status="NOT_STARTED", robot=None, priority=None):
    doc = {"status": status, "create_date": T0 + datetime.timedelta(minutes=minute)}
    if robot is not None:
        doc["robot"] = robot
    if priority is not None:
        doc["priority"] = priority
    return db.jobs.insert_one(doc).inserted_id


def alive(db, *robots, age_s=0):
    for r in robots:
        db.workers.update_one(
            {"_id": r},
            {"$set": {"last_seen": NOW - datetime.timedelta(seconds=age_s)}},
            upsert=True)


def claim(db, robot):
    return job_queue.may_claim(db, robot, now=NOW)[0]


def test_empty_queue_allows_both(db):
    alive(db, "roboracer", "microduck")
    assert claim(db, "roboracer")
    assert claim(db, "microduck")


def test_oldest_job_wins(db):
    alive(db, "roboracer", "microduck")
    add_job(db, 1, robot="microduck")
    add_job(db, 2)
    assert claim(db, "microduck")
    assert not claim(db, "roboracer")


def test_idle_job_waits_for_every_normal_job(db):
    alive(db, "roboracer", "microduck")
    add_job(db, 1, robot="microduck", priority=job_queue.IDLE)
    add_job(db, 2)
    assert claim(db, "roboracer")
    assert not claim(db, "microduck")


def test_idle_job_waits_for_follow_ups_after_a_job_ends(db):
    alive(db, "microduck")
    add_job(db, 1, robot="microduck", priority=job_queue.IDLE)
    done = add_job(db, 0, status="DONE", robot="openbeni")
    db.jobs.update_one({"_id": done}, {"$set": {"ended_at": NOW - datetime.timedelta(seconds=30)}})
    assert not claim(db, "microduck")
    db.jobs.update_one({"_id": done}, {"$set": {"ended_at": NOW - datetime.timedelta(seconds=job_queue.IDLE_SETTLE_S + 1)}})
    assert claim(db, "microduck")


def test_own_normal_job_runs_before_own_older_idle_job(db):
    idle = add_job(db, 1, robot="microduck", priority=job_queue.IDLE)
    normal = add_job(db, 2, robot="microduck")
    mine = {"status": "NOT_STARTED", **job_queue.robot_filter("microduck")}
    assert job_queue.oldest(db, mine)["_id"] == normal
    db.jobs.delete_one({"_id": normal})
    assert job_queue.oldest(db, mine)["_id"] == idle


def test_outdated_workers_lists_live_workers_without_the_current_queue_version(db):
    alive(db, "roboracer", "microduck")
    alive(db, "openbeni", age_s=job_queue.HEARTBEAT_TTL_S + 5)
    db.workers.update_one({"_id": "microduck"}, {"$set": {"queue_version": job_queue.QUEUE_VERSION}})
    assert job_queue.outdated_workers(db, now=NOW) == ["roboracer"]
    job_queue.beat(db, "roboracer")
    assert job_queue.outdated_workers(db) == []


def test_queue_order_puts_idle_last():
    early_idle = {"priority": "idle", "create_date": T0}
    late = {"create_date": NOW}
    assert sorted([early_idle, late], key=job_queue.queue_order) == [late, early_idle]


def test_legacy_job_without_robot_is_roboracer(db):
    alive(db, "roboracer", "microduck")
    add_job(db, 1)
    add_job(db, 2, robot="microduck")
    assert claim(db, "roboracer")
    assert not claim(db, "microduck")


def test_running_job_blocks_other_robot_even_if_its_job_is_older(db):
    alive(db, "roboracer", "microduck")
    add_job(db, 1, robot="microduck")
    add_job(db, 2, status="IN_PROGRESS", robot="roboracer")
    assert claim(db, "roboracer")
    assert not claim(db, "microduck")


def test_dead_workers_running_job_still_blocks(db):
    alive(db, "roboracer")
    alive(db, "microduck", age_s=job_queue.HEARTBEAT_TTL_S + 1)
    add_job(db, 1, status="IN_PROGRESS", robot="microduck")
    add_job(db, 2)
    allowed, reason = job_queue.may_claim(db, "roboracer", now=NOW)
    assert not allowed
    assert "microduck worker is offline" in reason


def test_dead_workers_queued_job_keeps_its_place(db):
    alive(db, "roboracer")
    alive(db, "microduck", age_s=job_queue.HEARTBEAT_TTL_S + 1)
    add_job(db, 1, robot="microduck")
    add_job(db, 2)
    assert not claim(db, "roboracer")


def test_unknown_workers_queued_job_keeps_its_place(db):
    alive(db, "roboracer")
    add_job(db, 1, robot="microduck")
    add_job(db, 2)
    assert not claim(db, "roboracer")


def test_cancelled_jobs_do_not_hold_the_queue(db):
    alive(db, "roboracer")
    add_job(db, 1, status="CANCELLED", robot="microduck")
    add_job(db, 2)
    assert claim(db, "roboracer")


def test_paused_jobs_do_not_hold_the_queue(db):
    alive(db, "roboracer", "microduck")
    add_job(db, 1, status="PAUSED", robot="microduck")
    add_job(db, 2)
    assert claim(db, "roboracer")


def test_string_dated_job_does_not_jump_a_date_dated_one(db):
    # Mongo sorts strings before dates whatever they say.
    alive(db, "roboracer", "microduck")
    add_job(db, 1, robot="microduck")
    db.jobs.insert_one({"status": "NOT_STARTED",
                        "create_date": (T0 + datetime.timedelta(minutes=2)).isoformat()})
    assert claim(db, "microduck")
    assert not claim(db, "roboracer")


def test_undated_job_is_ordered_by_its_object_id(db):
    # Dashboard jobs carry no create_date; Mongo sorts missing first.
    alive(db, "roboracer", "microduck")
    add_job(db, 1, robot="microduck")
    db.jobs.insert_one({"_id": ObjectId.from_datetime(T0 + datetime.timedelta(minutes=2)),
                        "status": "NOT_STARTED"})
    assert claim(db, "microduck")
    assert not claim(db, "roboracer")


def test_created_at_formats():
    oid = ObjectId.from_datetime(T0)
    assert job_queue.created_at({"create_date": T0}) == T0
    assert job_queue.created_at({"create_date": T0.replace(tzinfo=None)}) == T0
    assert job_queue.created_at({"create_date": "2026-01-01T00:00:00.000Z"}) == T0
    assert job_queue.created_at({"create_date": "not a date", "_id": oid}) == T0
    assert job_queue.created_at({"_id": str(oid)}) == T0


def test_beat_marks_worker_live(db):
    job_queue.beat(db, "microduck")
    assert "microduck" in job_queue.live_robots(db)
