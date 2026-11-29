"""Unit tests for mjlab_core.gyms (CPU only, no mjlab)."""
import pathlib
import sys

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))

from mjlab_core.gyms import TaskGyms  # noqa: E402

GYMS = TaskGyms("go1", "Unitree Go1", r"-Unitree-Go1$")


class FakeCol:
    def __init__(self, docs=None):
        self.docs = {d["_id"]: d for d in (docs or [])}

    def update_one(self, flt, update, upsert=False):
        doc = self.docs.setdefault(flt["_id"], {"_id": flt["_id"], **update.get("$setOnInsert", {})})
        doc.update(update["$set"])

    def update_many(self, flt, update):
        hits = [d for d in self.docs.values()
                if d.get("robot") == flt["robot"] and d.get("managed_by") == flt["managed_by"]
                and d["_id"] not in flt["_id"]["$nin"] and not d.get("archived")]
        for d in hits:
            d.update(update["$set"])
        return type("R", (), {"modified_count": len(hits)})()

    def find_one(self, flt, _proj=None):
        return self.docs.get(flt["_id"])


class FakeDb:
    def __init__(self, gyms=None):
        self.gyms = FakeCol(gyms)


def test_gym_doc_names_skill_and_terrain():
    flat = GYMS.gym_doc({"task_id": "Mjlab-Velocity-Flat-Unitree-Go1", "terrain_type": "plane", "episode_s": 20.0})
    assert flat["name"] == "Unitree Go1 · Velocity · flat"
    assert (flat["robot"], flat["skill"], flat["managed_by"]) == ("go1", "Velocity", "go1-worker")
    rough = GYMS.gym_doc({"task_id": "Mjlab-Velocity-Rough-Unitree-Go1", "terrain_type": "generator"})
    assert rough["terrain"] == "rough"
    assert GYMS.gym_doc({"task_id": "Mjlab-Velocity-Flat-Unitree-G1"}) is None


def test_sync_upserts_and_archives_only_its_own():
    db = FakeDb([
        {"_id": "go1:Old-Unitree-Go1", "robot": "go1", "managed_by": "go1-worker"},
        {"_id": "openbeni:Beni-Jump-Flat", "robot": "openbeni", "managed_by": "beni-worker"},
    ])
    tasks = [{"task_id": "Mjlab-Velocity-Flat-Unitree-Go1"}, {"task_id": "Beni-Jump-Flat"}]
    assert GYMS.sync(db, tasks) == (1, 1)
    assert db.gyms.docs["go1:Mjlab-Velocity-Flat-Unitree-Go1"]["archived"] is False
    assert db.gyms.docs["go1:Old-Unitree-Go1"]["archived"] is True
    assert "archived" not in db.gyms.docs["openbeni:Beni-Jump-Flat"]


def test_task_for_job():
    db = FakeDb([{"_id": "go1:Mjlab-Velocity-Flat-Unitree-Go1", "robot": "go1", "task_id": "Mjlab-Velocity-Flat-Unitree-Go1"},
                 {"_id": "openbeni:Beni-Jump-Flat", "robot": "openbeni", "task_id": "Beni-Jump-Flat"}])
    assert GYMS.task_for_job(db, {"task_id": "X"}) == "X"
    assert GYMS.task_for_job(db, {"gym_id": "go1:Mjlab-Velocity-Flat-Unitree-Go1"}) == "Mjlab-Velocity-Flat-Unitree-Go1"
    assert GYMS.task_for_job(db, {"gym_id": "openbeni:Beni-Jump-Flat"}) is None
