"""Mongo access for the experiment engine (the only part that needs pymongo)."""
import datetime

from bson import ObjectId

import job_queue

from . import model


def _id_filter(value):
    value = str(value)
    return {"_id": {"$in": [ObjectId(value), value]}} if ObjectId.is_valid(value) else {"_id": value}


class MongoStore:
    def __init__(self, db):
        self.db = db

    @staticmethod
    def now():
        return datetime.datetime.now(datetime.timezone.utc)

    def active_experiments(self):
        return list(self.db.experiments.find({"status": {"$in": list(model.ACTIVE)}}).sort("created_at", 1))

    def get_experiment(self, exp_id):
        return self.db.experiments.find_one(_id_filter(exp_id))

    def update_experiment(self, exp_id, fields, push_jobs=None):
        update = {"$set": {**fields, "updated_at": self.now()}}
        if push_jobs:
            update["$push"] = {"jobs": {"$each": list(push_jobs)}}
        self.db.experiments.update_one(_id_filter(exp_id), update)

    def get_job(self, job_id):
        return self.db.jobs.find_one(_id_filter(job_id), {"reward_design_code": 0, "videos": 0})

    def find_job_by_key(self, key):
        return self.db.jobs.find_one({"experiment_key": key}, {"_id": 1})

    def insert_job(self, doc):
        return str(self.db.jobs.insert_one(doc).inserted_id)

    def cancel_jobs(self, exp_id, only_from):
        r = self.db.jobs.update_many({"experiment_id": exp_id, "status": {"$in": list(only_from)}},
                                     {"$set": {"status": "CANCELLED"}})
        return r.modified_count

    def find_reusable(self, fingerprint, seed, exclude_exp_id):
        """A finished ``(train_job, eval_job)`` with this fingerprint and seed
        from another experiment, or None."""
        for train in self.db.jobs.find(
                {"experiment_hash": fingerprint, "seed": seed, "job_type": "TRAIN", "status": "DONE",
                 "experiment_id": {"$ne": exclude_exp_id}},
                {"_id": 1, "experiment_id": 1}).sort("_id", -1):
            ev = self.db.jobs.find_one(
                {"job_type": "EVAL", "status": "DONE", "source_job_id": str(train["_id"]),
                 "experiment_hash": fingerprint, "eval_results": {"$exists": True}},
                {"_id": 1, "experiment_id": 1})
            if ev:
                return train, ev
        return None

    def outdated_workers(self):
        return job_queue.outdated_workers(self.db)

    def get_gym(self, gym_id):
        return self.db.gyms.find_one({"_id": str(gym_id)})

    def set_gym_fields(self, gym_id, fields):
        """Set ``fields`` on the gym; None or empty values are removed."""
        sets = {k: v for k, v in fields.items() if v not in (None, {}, "")}
        unsets = {k: "" for k in fields if k not in sets}
        update = {**({"$set": sets} if sets else {}), **({"$unset": unsets} if unsets else {})}
        if update:
            self.db.gyms.update_one({"_id": str(gym_id)}, update)

    def get_design(self, collection, design_id):
        return self.db[collection].find_one(_id_filter(design_id), {"version": 1, "robot": 1, "name": 1})
