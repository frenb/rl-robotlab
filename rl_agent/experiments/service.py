"""experiment-engine service: ticks every active experiment.

    python -u -m experiments.service      (cwd = rl_agent, as in the container)
"""
import os
import pathlib
import signal
import sys
import threading

_RL_AGENT = str(pathlib.Path(__file__).resolve().parents[1])
if _RL_AGENT not in sys.path:
    sys.path.insert(0, _RL_AGENT)

from pymongo import MongoClient  # noqa: E402

import robots_registry  # noqa: E402
from experiments.engine import Engine  # noqa: E402
from experiments.store import MongoStore  # noqa: E402

POLL_S = float(os.environ.get("EXPERIMENTS_POLL_S", "15"))
SERVICE_ID = "experiment-engine"


def refresh_robots(engine):
    """Re-read the manifests so a newly imported robot needs no restart."""
    robots, error = robots_registry.reload_manifests(engine.robots)
    if error:
        print(f"[experiments] manifest reload failed, keeping the previous set: {type(error).__name__}: {error}", flush=True)
        return
    if sorted(robots) != sorted(engine.robots):
        print(f"[experiments] robots now {sorted(robots)}", flush=True)
    engine.robots = robots


def main():
    db = MongoClient(os.environ.get("MONGO_URL", "mongodb://root:example@mongo:27017/"))[
        os.environ.get("DATABASE_NAME", "robotaxi")]
    store = MongoStore(db)
    robots = robots_registry.load_manifests()
    print(f"[experiments] engine up for {sorted(robots)}; polling every {POLL_S:g}s", flush=True)
    stopping = threading.Event()
    signal.signal(signal.SIGTERM, lambda *_: stopping.set())
    engine = Engine(store, robots, log=lambda m: print(m, flush=True))
    while not stopping.is_set():
        try:
            refresh_robots(engine)
            engine.tick()
            db.services.update_one({"_id": SERVICE_ID}, {"$set": {"last_seen": store.now()}}, upsert=True)
        except Exception as exc:  # noqa: BLE001 - Mongo blips must not kill the loop
            print(f"[experiments] tick failed: {type(exc).__name__}: {exc}", flush=True)
        stopping.wait(POLL_S)


if __name__ == "__main__":
    main()
