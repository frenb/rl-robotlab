"""Unit tests for DEMO collection resume, crash recovery, and clip seeding."""
import pathlib
import sys

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))

import car_clips  # noqa: E402
import demo_resume  # noqa: E402


def _fake_count(per_file):
    def count(files):
        eps = sum(per_file[pathlib.Path(f).name][0] for f in files)
        steps = sum(per_file[pathlib.Path(f).name][1] for f in files)
        return eps, steps
    return count


def test_detect_resume_matches_train_rules(tmp_path):
    tf_dir = tmp_path / "job_123"
    tf_dir.mkdir()
    # Fresh pickup (explicit Restart): NOT_STARTED + no paused_at_step -> False even with files on disk.
    (tf_dir / "000000_g0_0000trajectories.tfrecord").write_bytes(b"x")
    assert demo_resume.detect_resume_for_demo_job({"_id": "123", "status": "NOT_STARTED"}, tf_dir) is False

    # Explicit Pause/Resume: paused_at_step is set -> True.
    assert demo_resume.detect_resume_for_demo_job(
        {"_id": "123", "status": "NOT_STARTED", "paused_at_step": 5000}, tf_dir) is True

    # Crash recovery: IN_PROGRESS at pickup with existing TFRecords -> True.
    assert demo_resume.detect_resume_for_demo_job({"_id": "123", "status": "IN_PROGRESS"}, tf_dir) is True

    # IN_PROGRESS with no TFRecords on disk -> False.
    empty_dir = tmp_path / "job_empty"
    assert demo_resume.detect_resume_for_demo_job({"_id": "empty", "status": "IN_PROGRESS"}, empty_dir) is False


def test_state_file_lives_beside_tfrecords_dir(tmp_path):
    tf_dir = tmp_path / "job_abc"
    tf_dir.mkdir()
    (tf_dir / "000000_g0_0000trajectories.tfrecord").write_bytes(b"a")
    demo_resume.record_batch(
        str(tf_dir), batch_number=0, gym_index=0, episodes=42, steps=5000,
        goals=17, next_sub_batch=1, done=False, returns=[10.5, 12.0], lengths=[110, 120])

    # Crucial: nothing non-TFRecord may enter tf_dir itself.
    assert [p.name for p in tf_dir.iterdir()] == ["000000_g0_0000trajectories.tfrecord"]
    sidecar = pathlib.Path(demo_resume.state_path_for_dir(str(tf_dir)))
    assert sidecar.is_file() and sidecar.parent == tmp_path


def test_batch_resume_info_and_total_steps_without_and_with_state(tmp_path):
    tf_dir = tmp_path / "job_456"
    tf_dir.mkdir()
    (tf_dir / "000000_g0_0000trajectories.tfrecord").write_bytes(b"a")
    (tf_dir / "000000_g0_0001trajectories.tfrecord").write_bytes(b"b")
    (tf_dir / "000000_g1_0000trajectories.tfrecord").write_bytes(b"c")

    counter = _fake_count({
        "000000_g0_0000trajectories.tfrecord": (30, 5000),
        "000000_g0_0001trajectories.tfrecord": (28, 5000),
        "000000_g1_0000trajectories.tfrecord": (25, 5000),
    })

    # Crash recovery even with no sidecar JSON yet:
    info0 = demo_resume.batch_resume_info(str(tf_dir), batch_number=0, gym_index=0, count_fn=counter)
    assert info0 == {"episodes": 58, "steps": 10000, "goals": 0, "next_sub_batch": 2, "done": False}
    assert demo_resume.total_saved_steps(str(tf_dir), gym_index=0, count_fn=counter) == 10000

    # With sidecar state (multi-stage curriculum goals + done flag):
    demo_resume.record_batch(str(tf_dir), 0, 0, episodes=58, steps=10000, goals=100, next_sub_batch=2, done=True)
    info0_done = demo_resume.batch_resume_info(str(tf_dir), batch_number=0, gym_index=0, count_fn=counter)
    assert info0_done["done"] is True
    assert info0_done["goals"] == 100

    # Batch 1 starts fresh at sub_batch 0, while total_saved_steps keeps batch 0's 10,000:
    info1 = demo_resume.batch_resume_info(str(tf_dir), batch_number=1, gym_index=0, count_fn=counter)
    assert info1 == {"episodes": 0, "steps": 0, "goals": 0, "next_sub_batch": 0, "done": False}


def test_clear_demo_artifacts_wipes_prior_run(tmp_path):
    tf_dir = tmp_path / "tfrecords" / "job_1"
    clips_dir = tmp_path / "clips" / "job_1"
    active_dir = tmp_path / "active" / "job_1" / "demo"
    for d in (tf_dir, clips_dir, active_dir):
        d.mkdir(parents=True)
        (d / "dummy").write_text("x")
    demo_resume.record_batch(str(tf_dir), 0, 0, 1, 100, 1, 1)

    demo_resume.clear_demo_artifacts(str(tf_dir), clips_dir=str(clips_dir), active_demo_dir=str(active_dir))
    assert not tf_dir.exists()
    assert not pathlib.Path(demo_resume.state_path_for_dir(str(tf_dir))).exists()
    assert not clips_dir.exists()
    assert not active_dir.exists()


def test_car_clips_seed_existing_advances_schedule(tmp_path, monkeypatch):
    monkeypatch.setenv("SAVED_MODELS_DIR", str(tmp_path))
    clip_dir = tmp_path / "robotaxi" / "clips" / "job1"
    clip_dir.mkdir(parents=True)
    (clip_dir / "clip_200.mp4").write_bytes(b"1")
    (clip_dir / "clip_1200.mp4").write_bytes(b"2")

    class _FakeJobs:
        def find_one(self, *_args, **_kwargs):
            return {"video": True, "progress_video": True, "clip_interval": 200}

    db = type("DB", (), {"jobs": _FakeJobs()})()
    clips = car_clips.CarClips(env=None, job_id="job1", db=db)
    clips.seed_existing(1350)
    assert clips._saved_steps == {200, 1200}
    assert clips._next_clip_step == 1400
    assert not clips.due(1350)
    assert clips.due(1400)


def test_discard_episode_slice_rolls_back_only_current_episode():
    # Two clean steps from episode 1 + three steps from a crashed episode 2.
    trajs = ["ep1_s0", "ep1_s1", "ep2_s0", "ep2_s1", "ep2_s2"]
    counter = [105]
    kept, steps, ep_idx, dropped = demo_resume.discard_episode_slice(
        trajs,
        ep_start_idx=2,
        num_trajectories=5,
        ep_start_steps=2,
        episode_idx=2,
        step_counter=counter,
        ep_start_counter=102,
    )
    assert kept == ["ep1_s0", "ep1_s1"]
    assert steps == 2
    assert ep_idx == 1
    assert dropped == 3
    assert counter == [102]


def test_discard_episode_slice_noop_when_nothing_buffered():
    trajs = ["ep1_s0", "ep1_s1"]
    counter = [50]
    kept, steps, ep_idx, dropped = demo_resume.discard_episode_slice(
        trajs,
        ep_start_idx=2,
        num_trajectories=2,
        ep_start_steps=2,
        episode_idx=1,
        step_counter=counter,
        ep_start_counter=50,
    )
    assert kept == ["ep1_s0", "ep1_s1"]
    assert steps == 2
    assert ep_idx == 1
    assert dropped == 0
    assert counter == [50]
