"""Runs experiments as jobs on the shared queue (the ``train_eval`` evaluator).

Each arm x seed is one idle-priority TRAIN job followed by an EVAL of its
checkpoint; the eval's ``eval_results`` are that seed's sample. Like the
curriculum runner, the engine keeps no state of its own: every job carries an
``experiment_key`` and is looked up before being queued again, so it can be
restarted at any point.

Before queueing a TRAIN job the engine looks for a finished run with the
same fingerprint (robot, gym, budget, frozen design versions, settings, eval
options) and seed, and reuses its TRAIN and EVAL instead of retraining.

Applying a design arm makes its change the default for the experiment's gym
(the gym's ``default_*`` fields, for whatever the arms varied, and
``defaults_from``); the previous values are recorded as the revert before
anything is written.
"""
import datetime

from . import decide, model

ACTIVE_JOB = ("NOT_STARTED", "IN_PROGRESS", "PAUSE_REQUESTED", "PAUSED")
MAX_STEPS_PER_TICK = 6
EVAL_OFFSET = datetime.timedelta(milliseconds=1)


def _strip_prefix(robot, task):
    task = str(task or "")
    return task[len(robot) + 1:] if task.startswith(f"{robot}:") else task


class Engine:
    """``store`` is MongoStore or a test fake; ``robots`` maps id -> manifest."""

    def __init__(self, store, robots, log=print):
        self.store = store
        self.robots = robots
        self.log = log

    def tick(self):
        changed = 0
        for exp in self.store.active_experiments():
            for _ in range(MAX_STEPS_PER_TICK):
                try:
                    progressed = self.step(exp)
                except Exception as exc:  # noqa: BLE001 - one bad experiment must not stall the others
                    self.log(f"[experiments] {exp['_id']}: {type(exc).__name__}: {exc}")
                    self._finish(exp, "failed", error=f"engine error: {type(exc).__name__}: {exc}")
                    progressed = True
                if not progressed:
                    break
                changed += 1
                exp = self.store.get_experiment(exp["_id"])
                if exp is None or exp.get("status") not in model.ACTIVE:
                    break
        return changed

    def step(self, exp):
        """Advance ``exp`` by one transition; True when something changed."""
        status = exp.get("status")
        if status == "cancel_requested":
            n = self.store.cancel_jobs(str(exp["_id"]), ACTIVE_JOB)
            self._finish(exp, "cancelled", note=f"cancelled {n} queued or running job(s)")
            return True
        if status == "queued":
            return self._start(exp)
        if status == "running":
            return self._advance(exp)
        if status == "analyzing":
            return self._analyze(exp)
        if status == "apply_requested":
            return self._apply(exp, (exp.get("decision") or {}).get("arm"), by="user")
        if status == "revert_requested":
            return self._revert(exp)
        return False

    # ---- start: freeze the arms -------------------------------------------

    def _caps(self, exp):
        robot = self.robots.get(exp.get("robot"))
        if robot is None:
            raise RuntimeError(f"unknown robot {exp.get('robot')}")
        if robot.get("engine") != "mjlab_rsl_rl":
            raise RuntimeError(f"{robot['id']} ({robot.get('engine')}) can't run train_eval experiments yet")
        cap = robot.get("curriculum") or {}
        if not cap.get("budget_field") or not cap.get("checkpoint_field"):
            raise RuntimeError(f"{robot['id']}'s manifest has no budget_field / checkpoint_field")
        return robot, cap

    def _start(self, exp):
        robot, _ = self._caps(exp)
        outdated = self.store.outdated_workers()
        if outdated:
            note = (f"waiting for the {', '.join(outdated)} worker(s) to restart onto queue code with idle "
                    "priority; until then experiment jobs could run ahead of yours")
            if exp.get("waiting") != note:
                self.store.update_experiment(exp["_id"], {"waiting": note})
                self.log(f"[experiments] {exp['_id']}: {note}")
            return False
        gym = self.store.get_gym(exp["gym_id"])
        if gym is None:
            raise RuntimeError(f"gym {exp['gym_id']} not found")
        task_id = _strip_prefix(robot["id"], gym.get("task_id") or exp["gym_id"])
        eval_opts = (exp.get("plan") or {}).get("eval") or {}
        resolved = []
        for i, arm in enumerate(model.all_arms(exp)):
            change = arm.get("change") or {}
            out = {"stage_settings": dict(change.get("stage_settings") or {})}
            for key, coll in (("reward_design_id", "reward_designs"),
                              ("experiment_design_id", "experiment_designs")):
                if change.get(key):
                    design = self.store.get_design(coll, change[key])
                    if design is None:
                        raise RuntimeError(f"{model.arm_label(exp, i)}: {key} {change[key]} not found")
                    out[key] = str(design["_id"])
                    out[key.replace("_id", "_version")] = design.get("version") or 1
            if change.get("init_checkpoint"):
                out["init_checkpoint"] = change["init_checkpoint"]
            out["fingerprint"] = model.fingerprint(robot["id"], exp["gym_id"], task_id, exp["budget"],
                                                   out, eval_opts)
            resolved.append(out)
        self.store.update_experiment(exp["_id"], {
            "status": "running", "resolved": resolved, "task_id": task_id, "waiting": None,
            "gym_name": gym.get("name") or "", "started_at": self.store.now()})
        self.log(f"[experiments] {exp['_id']} started: {len(resolved)} arms x {len(model.seeds(exp))} seeds")
        return True

    # ---- running: queue, reuse and collect --------------------------------

    def _advance(self, exp):
        _, cap = self._caps(exp)
        exp_id = str(exp["_id"])
        have = {(j["arm"], j["seed"], j["role"]): j for j in exp.get("jobs") or []}
        new, slots, waiting = [], [], False
        for arm in range(len(model.all_arms(exp))):
            resolved = exp["resolved"][arm]
            for seed in model.seeds(exp):
                train = have.get((arm, seed, "train"))
                if train is None:
                    reused = self.store.find_reusable(resolved["fingerprint"], seed, exp_id)
                    if reused:
                        t, e = reused
                        new += [{"arm": arm, "seed": seed, "role": "train", "job_id": str(t["_id"]),
                                 "reused_from": t.get("experiment_id")},
                                {"arm": arm, "seed": seed, "role": "eval", "job_id": str(e["_id"]),
                                 "reused_from": e.get("experiment_id")}]
                        self.log(f"[experiments] {exp_id} {model.arm_label(exp, arm)} seed {seed}: "
                                 f"reusing run {t['_id']}")
                    else:
                        new.append({"arm": arm, "seed": seed, "role": "train",
                                    "job_id": self._queue_train(exp, cap, arm, seed)})
                    waiting = True
                    continue
                slot = self._slot(exp, cap, arm, seed, train, have.get((arm, seed, "eval")), new)
                if slot is None:
                    waiting = True
                else:
                    slots.append(slot)
        if new:
            self.store.update_experiment(exp["_id"], {}, push_jobs=new)
            return True
        if waiting:
            return False
        return self._collected(exp, slots)

    def _slot(self, exp, cap, arm, seed, train, ev, new):
        """The finished slot ``{arm, seed, metrics | error}``, or None while it runs."""
        base = {"arm": arm, "seed": seed, "train_job_id": train["job_id"],
                "reused": bool(train.get("reused_from"))}
        tj = self.store.get_job(train["job_id"])
        if tj is None:
            return {**base, "error": "train job was deleted"}
        if tj.get("status") in ACTIVE_JOB:
            return None
        if tj.get("status") != "DONE":
            return {**base, "error": f"train job {tj.get('status', '?').lower()}: {tj.get('eval_error') or ''}".strip()}
        resolved = exp["resolved"][arm]
        for key in ("reward_design", "experiment_design"):
            want, got = resolved.get(f"{key}_version"), tj.get(f"{key}_version")
            if want is not None and got is not None and got != want:
                return {**base, "error": f"{key.replace('_', ' ')} changed mid-experiment (v{got}, frozen v{want})"}
        if ev is None:
            checkpoint = tj.get(cap["checkpoint_field"])
            if not checkpoint:
                return {**base, "error": "train job finished without a checkpoint"}
            new.append({"arm": arm, "seed": seed, "role": "eval",
                        "job_id": self._queue_eval(exp, arm, seed, tj, checkpoint)})
            return None
        ej = self.store.get_job(ev["job_id"])
        base["eval_job_id"] = ev["job_id"]
        if ej is None:
            return {**base, "error": "eval job was deleted"}
        if ej.get("status") in ACTIVE_JOB:
            return None
        if ej.get("status") != "DONE" or not ej.get("eval_results"):
            return {**base, "error": f"eval job {ej.get('status', '?').lower()}: {ej.get('eval_error') or 'no results'}"}
        return {**base, "metrics": ej["eval_results"]}

    def _collected(self, exp, slots):
        n_arms = len(model.all_arms(exp))
        ok = [[s for s in slots if s["arm"] == a and "metrics" in s] for a in range(n_arms)]
        failed = [s for s in slots if "error" in s]
        short = [model.arm_label(exp, a) for a in range(n_arms) if len(ok[a]) < model.MIN_SEEDS_PER_ARM]
        seeds = [{k: s.get(k) for k in ("arm", "seed", "train_job_id", "eval_job_id", "reused", "error")}
                 for s in slots]
        if short:
            errors = "; ".join(f"{model.arm_label(exp, s['arm'])} seed {s['seed']}: {s['error']}" for s in failed)
            self.store.update_experiment(exp["_id"], {"results": {"seeds": seeds}})
            self._finish(exp, "failed", error=f"too few finished seeds for {', '.join(short)}"
                                              + (f" ({errors})" if errors else ""))
            return True
        self.store.update_experiment(exp["_id"], {
            "status": "analyzing", "samples": [[{"seed": s["seed"], **s["metrics"]} for s in arm] for arm in ok],
            "results": {"seeds": seeds}})
        return True

    # ---- analyzing: decide ------------------------------------------------

    def _analyze(self, exp):
        results, decision = decide.analyze(exp, exp.get("samples") or [])
        for row in results["per_arm"]:
            row["seeds"] = [{"seed": s["seed"], "value": s.get(results["metric"])}
                            for s in (exp.get("samples") or [])[row["arm"]]]
        results["seeds"] = (exp.get("results") or {}).get("seeds") or []
        verdict = decision["verdict"]
        decision.update(decided_by="auto", at=self.store.now())
        self.store.update_experiment(exp["_id"], {"results": results, "decision": decision})
        self.log(f"[experiments] {exp['_id']}: {verdict}: {decision['reason']}")
        if verdict == "applied":
            exp = self.store.get_experiment(exp["_id"])
            return self._apply(exp, decision["arm"], by="auto")
        self._finish(exp, verdict)
        return True

    # ---- apply and revert -------------------------------------------------

    def _apply(self, exp, arm, by):
        if not isinstance(arm, int) or not 1 <= arm < len(model.all_arms(exp)):
            self._finish(exp, "failed", error=f"no arm to apply (decision arm {arm!r})")
            return True
        if exp.get("kind", "design") != "design":
            raise RuntimeError(f"applying {exp.get('kind')} changes isn't supported yet")
        gym = self.store.get_gym(exp["gym_id"])
        if gym is None:
            raise RuntimeError(f"gym {exp['gym_id']} not found")
        resolved = exp["resolved"][arm]
        varied = [k for k in model.CHANGE_KEYS if any(r.get(k) for r in exp["resolved"])]
        fields = {model.GYM_DEFAULT_FIELDS[k]: resolved.get(k) or None for k in varied}
        fields["defaults_from"] = {"experiment_id": str(exp["_id"]), "title": exp.get("title"),
                                   "arm_label": model.arm_label(exp, arm), "applied_at": self.store.now()}
        action = {"type": "gym_defaults", "gym_id": exp["gym_id"]}
        apply = {"by": by, "arm": arm, "actions": [{**action, "fields": fields}],
                 "revert": [{**action, "fields": {k: gym.get(k) for k in fields}}]}
        self.store.update_experiment(exp["_id"], {"apply": apply})
        self.store.set_gym_fields(exp["gym_id"], fields)
        decision = dict(exp.get("decision") or {})
        if by == "user":
            decision.update(verdict="applied", arm=arm, decided_by="user", at=self.store.now())
        self.store.update_experiment(exp["_id"], {"decision": decision, "apply.applied_at": self.store.now()})
        self._finish(exp, "applied", note=f"{model.arm_label(exp, arm)} is now the default for {exp['gym_id']}")
        return True

    def _revert(self, exp):
        apply = exp.get("apply") or {}
        for act in apply.get("revert") or []:
            if act["type"] != "gym_defaults":
                raise RuntimeError(f"unknown revert action {act['type']}")
            source = ((self.store.get_gym(act["gym_id"]) or {}).get("defaults_from") or {}).get("experiment_id")
            if source != str(exp["_id"]):
                self.store.update_experiment(exp["_id"], {
                    "status": "applied",
                    "error": f"not reverted: {act['gym_id']}'s defaults were changed since "
                             + (f"by experiment {source}; revert that one first" if source else "by hand")})
                return True
            self.store.set_gym_fields(act["gym_id"], act["fields"])
        self.store.update_experiment(exp["_id"], {"apply.reverted_at": self.store.now()})
        self._finish(exp, "reverted")
        return True

    # ---- jobs ---------------------------------------------------------------

    def _tags(self, exp, arm, seed, role, fingerprint):
        return {"priority": "idle", "experiment_id": str(exp["_id"]),
                "experiment_key": model.job_key(exp["_id"], arm, seed, role),
                "experiment_arm": model.arm_label(exp, arm), "experiment_role": role,
                "experiment_hash": fingerprint, "seed": seed}

    def _insert(self, doc):
        existing = self.store.find_job_by_key(doc["experiment_key"])
        return str(existing["_id"]) if existing else self.store.insert_job(doc)

    def _queue_train(self, exp, cap, arm, seed):
        r = exp["resolved"][arm]
        settings = dict(r.get("stage_settings") or {})
        doc = {
            "robot": exp["robot"], "job_type": "TRAIN", "status": "NOT_STARTED",
            "create_date": self.store.now(),
            "name": f"{exp.get('title') or 'experiment'} · {model.arm_label(exp, arm)} · seed {seed}",
            "gym_id": exp["gym_id"], "task_id": exp["task_id"], "gym_name": exp.get("gym_name") or "",
            cap["budget_field"]: exp["budget"], "video": False, "progress_video": False,
            "stage_settings": settings, **settings,
            **self._tags(exp, arm, seed, "train", r["fingerprint"]),
        }
        for key in ("reward_design_id", "experiment_design_id", "init_checkpoint"):
            if r.get(key):
                doc[key] = r[key]
        return self._insert(doc)

    def _queue_eval(self, exp, arm, seed, train_job, checkpoint):
        r = exp["resolved"][arm]
        created = train_job.get("create_date")
        doc = {
            "robot": exp["robot"], "job_type": "EVAL", "status": "NOT_STARTED",
            # right behind its own TRAIN job, ahead of the experiment's later ones
            "create_date": created + EVAL_OFFSET if isinstance(created, datetime.datetime) else self.store.now(),
            "name": f"{exp.get('title') or 'experiment'} · {model.arm_label(exp, arm)} · seed {seed} · eval",
            "task_id": train_job.get("task_id"), "source_job_id": str(train_job["_id"]),
            "checkpoint": checkpoint, "stage_settings": dict(r.get("stage_settings") or {}),
            **self._tags(exp, arm, seed, "eval", r["fingerprint"]),
        }
        fallen = ((exp.get("plan") or {}).get("eval") or {}).get("fallen_probability")
        if fallen is not None:
            doc["eval_fallen_probability"] = fallen
        return self._insert(doc)

    def _finish(self, exp, status, error=None, note=None):
        fields = {"status": status}
        if status in model.FINAL:
            fields["ended_at"] = self.store.now()
        if error:
            fields["error"] = error
        self.store.update_experiment(exp["_id"], fields)
        self.log(f"[experiments] {exp['_id']} -> {status}" + (f": {error or note}" if error or note else ""))
