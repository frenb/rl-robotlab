"""Registers a robot's mjlab tasks as ``gyms`` documents.

Shared by imported robots: one gym per registered task whose id matches the
robot's pattern, keyed ``<robot>:<task_id>``. The skill is the word after the
engine prefix (``Mjlab-Velocity-Flat-Unitree-Go1`` -> ``Velocity``) and the
terrain comes from the task's config. Pure apart from ``sync``.
"""
import datetime
import re


class TaskGyms:
    def __init__(self, robot, display_name, task_pattern, skill_labels=None, managed_by=None):
        self.robot = robot
        self.display_name = display_name
        self.task_re = re.compile(task_pattern)
        self.skill_labels = skill_labels or {}
        self.managed_by = managed_by or f"{robot}-worker"

    def gym_id(self, task_id):
        return f"{self.robot}:{task_id}"

    def matches(self, task_id):
        return isinstance(task_id, str) and bool(self.task_re.search(task_id))

    def parse_task_id(self, task_id):
        """``{skill}`` for one of this robot's task ids, else None."""
        if not self.matches(task_id):
            return None
        parts = task_id.split("-")
        skill = parts[1] if len(parts) > 1 and parts[0] in ("Mjlab", "Unity") else parts[0]
        return {"skill": skill}

    def gym_doc(self, task):
        """Gym fields for one task as listed by list_tasks.py, or None if it isn't this robot's."""
        parsed = self.parse_task_id(task["task_id"])
        if parsed is None:
            return None
        terrain = "rough" if task.get("terrain_type") == "generator" else "flat"
        skill = self.skill_labels.get(parsed["skill"], parsed["skill"])
        return {
            "robot": self.robot,
            "task_id": task["task_id"],
            "name": f"{self.display_name} · {skill} · {terrain}",
            "engine": "mjlab",
            "skill": parsed["skill"],
            "terrain": terrain,
            "episode_s": task.get("episode_s"),
            "reward_terms": task.get("reward_terms") or [],
            "reward_defaults": task.get("reward_defaults") or [],
            "file_path": "",
            "description": f"mjlab task {task['task_id']}",
            "managed_by": self.managed_by,
        }

    def sync(self, db, tasks, now=None):
        """Upsert a gym per matching task; archive managed gyms whose task is gone."""
        now = now or datetime.datetime.now(datetime.timezone.utc)
        seen = []
        for task in tasks:
            doc = self.gym_doc(task)
            if doc is None:
                continue
            _id = self.gym_id(doc["task_id"])
            seen.append(_id)
            db.gyms.update_one(
                {"_id": _id},
                {"$set": {**doc, "updated_at": now},
                 "$setOnInsert": {"created_at": now, "archived": False}},
                upsert=True)
        gone = db.gyms.update_many(
            {"robot": self.robot, "managed_by": self.managed_by, "_id": {"$nin": seen}, "archived": {"$ne": True}},
            {"$set": {"archived": True, "updated_at": now}})
        return len(seen), gone.modified_count

    def task_for_job(self, db, job):
        """The task a job runs: its own ``task_id``, else its gym's."""
        if job.get("task_id"):
            return job["task_id"]
        gid = job.get("gym_id")
        if not gid:
            return None
        gym = db.gyms.find_one({"_id": str(gid)}, {"robot": 1, "task_id": 1})
        if gym and gym.get("robot") == self.robot:
            return gym.get("task_id")
        return None
