"""Crash-recovery and Pause/Resume state for Roboracer DEMO collection jobs.

``collect_expert_demos`` flushes whole completed episodes to numbered TFRecord
files every ``flush_every_n_steps`` steps under ``/tfrecords/job_<id>/``.
Without resume support, a trainer restart or Pause/Resume cycle re-ran from
``sub_batch = 0`` and ``step = 0``, overwriting those flushed files and losing
the step counter.

State file convention: ``/tfrecords/job_<id>.state.json`` sits BESIDE the
TFRecords directory, never inside it, because ``collect_training_data`` and
``demos_registry`` treat every file inside ``/tfrecords/job_<id>/`` as a
TFRecord.
"""

import json
import os
import re
import shutil
import threading

import demos_registry

TFRECORD_NAME_RE = re.compile(r"^(\d{6})(?:_g(\d+)_(\d+))?trajectories\.tfrecord$")
_STATE_LOCK = threading.Lock()


def state_path_for_dir(tfrecords_dir):
    return tfrecords_dir.rstrip("/\\") + ".state.json"


def scan_tfrecords(tfrecords_dir):
    """Return ``{(batch_number, gym_index): [(sub_batch, full_path), ...]}``."""
    grouped = {}
    if not tfrecords_dir or not os.path.isdir(tfrecords_dir):
        return grouped
    for name in sorted(os.listdir(tfrecords_dir)):
        full = os.path.join(tfrecords_dir, name)
        if not os.path.isfile(full):
            continue
        m = TFRECORD_NAME_RE.match(name)
        if not m:
            continue
        batch = int(m.group(1))
        gym_idx = int(m.group(2)) if m.group(2) is not None else 0
        sub_batch = int(m.group(3)) if m.group(3) is not None else 0
        grouped.setdefault((batch, gym_idx), []).append((sub_batch, full))
    for entries in grouped.values():
        entries.sort(key=lambda pair: pair[0])
    return grouped


def has_demo_data(tfrecords_dir):
    return bool(scan_tfrecords(tfrecords_dir))


def detect_resume_for_demo_job(job, tfrecords_dir=None):
    """True when a DEMO pickup should resume saved TFRecords instead of restarting.

    Mirrors ``_detect_resume_for_train_job``:
      1. Explicit resume: ``paused_at_step`` is set on the job doc.
      2. Crash recovery: job was ``IN_PROGRESS`` at pickup and saved TFRecord
         files already exist on disk for this job.
    """
    if job.get("paused_at_step") is not None:
        return True
    if job.get("status") == "IN_PROGRESS":
        root = tfrecords_dir or demos_registry.tfrecords_dir_for_job(job["_id"])
        return has_demo_data(root)
    return False


def load_state(tfrecords_dir):
    path = state_path_for_dir(tfrecords_dir)
    if not os.path.isfile(path):
        return {}
    try:
        with open(path, "r", encoding="utf-8") as f:
            data = json.load(f)
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def save_state(tfrecords_dir, state):
    path = state_path_for_dir(tfrecords_dir)
    parent = os.path.dirname(path)
    if parent:
        os.makedirs(parent, exist_ok=True)
    tmp = f"{path}.tmp.{os.getpid()}.{threading.get_ident()}"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(state, f, indent=2)
    os.replace(tmp, path)


def record_batch(tfrecords_dir, batch_number, gym_index, episodes, steps, goals,
                 next_sub_batch, done=False, returns=None, lengths=None):
    key = f"{int(batch_number)}_{int(gym_index)}"
    with _STATE_LOCK:
        state = load_state(tfrecords_dir)
        batches = state.setdefault("batches", {})
        batches[key] = {
            "episodes": int(episodes),
            "steps": int(steps),
            "goals": int(goals),
            "next_sub_batch": int(next_sub_batch),
            "done": bool(done),
        }
        if returns is not None:
            state["returns"] = [float(x) for x in returns]
        if lengths is not None:
            state["lengths"] = [int(x) for x in lengths]
        save_state(tfrecords_dir, state)


def batch_resume_info(tfrecords_dir, batch_number, gym_index=0, count_fn=None):
    """Compute restore counters for ``(batch_number, gym_index)`` from disk + sidecar."""
    counter = count_fn or demos_registry.count_demos_files
    grouped = scan_tfrecords(tfrecords_dir)
    entries = grouped.get((int(batch_number), int(gym_index)), [])
    files = [p for _, p in entries]
    next_sub_batch = (max(sb for sb, _ in entries) + 1) if entries else 0
    disk_episodes, disk_steps = counter(files) if files else (0, 0)

    state = load_state(tfrecords_dir)
    saved = (state.get("batches") or {}).get(f"{int(batch_number)}_{int(gym_index)}") or {}
    later_batch_exists = any(b > int(batch_number) for b, g in grouped if g == int(gym_index))
    done = bool(saved.get("done")) or later_batch_exists
    goals = int(saved.get("goals") or 0)
    next_sub_batch = max(next_sub_batch, int(saved.get("next_sub_batch") or 0))
    return {
        "episodes": int(disk_episodes),
        "steps": int(disk_steps),
        "goals": goals,
        "next_sub_batch": next_sub_batch,
        "done": done,
    }


def total_saved_steps(tfrecords_dir, gym_index=0, count_fn=None):
    """Total saved transition steps across all batches for ``gym_index``."""
    counter = count_fn or demos_registry.count_demos_files
    grouped = scan_tfrecords(tfrecords_dir)
    files = [
        p
        for (_batch, gi), entries in sorted(grouped.items())
        if gi == int(gym_index)
        for _sb, p in entries
    ]
    if not files:
        return 0
    _episodes, steps = counter(files)
    return int(steps)


def clear_demo_artifacts(tfrecords_dir, clips_dir=None, active_demo_dir=None):
    """Remove prior DEMO files on an explicit fresh start / Restart."""
    if tfrecords_dir and os.path.isdir(tfrecords_dir):
        shutil.rmtree(tfrecords_dir, ignore_errors=True)
    state_path = state_path_for_dir(tfrecords_dir) if tfrecords_dir else None
    if state_path and os.path.isfile(state_path):
        try:
            os.remove(state_path)
        except OSError:
            pass
    if clips_dir and os.path.isdir(clips_dir):
        shutil.rmtree(clips_dir, ignore_errors=True)
    if active_demo_dir and os.path.isdir(active_demo_dir):
        shutil.rmtree(active_demo_dir, ignore_errors=True)


def discard_episode_slice(trajectories, ep_start_idx, num_trajectories,
                          ep_start_steps, episode_idx,
                          step_counter=None, ep_start_counter=0):
    """Roll back the current episode's buffered transitions and counters.

    Used both when a DEMO job pauses mid-episode (dropping the incomplete tail)
    and when ``skip_crashed_episodes`` drops a crashed episode so only clean
    demonstrations are flushed to TFRecords.

    Returns ``(trajectories, num_trajectories, episode_idx, dropped_steps)``.
    """
    dropped_steps = max(0, len(trajectories) - int(ep_start_idx))
    if ep_start_idx < len(trajectories) or num_trajectories != ep_start_steps:
        trajectories = trajectories[:ep_start_idx]
        num_trajectories = ep_start_steps
        episode_idx = max(0, int(episode_idx) - 1)
        if step_counter is not None:
            step_counter[0] = ep_start_counter
    return trajectories, num_trajectories, episode_idx, dropped_steps
