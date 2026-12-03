"""CPU-only checks for the JetRacer (MuJoCo) plugin: gyms, commands and designs."""
import pathlib
import sys

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))

import pytest  # noqa: E402

from jetracer_mujoco import experiment_design, gyms, launch, reward_design  # noqa: E402


def test_default_task_is_one_of_the_robots():
    assert gyms.GYMS.matches(launch.DEFAULT_TASK)


def test_gym_doc():
    doc = gyms.GYMS.gym_doc({"task_id": launch.DEFAULT_TASK, "terrain_type": "plane", "episode_s": 20.0})
    assert doc["robot"] == "jetracer_mujoco" and doc["terrain"] == "flat"
    assert gyms.GYMS.gym_id(launch.DEFAULT_TASK) == "jetracer_mujoco:" + launch.DEFAULT_TASK
    assert gyms.GYMS.gym_doc({"task_id": "Not-This-Robot"}) is None


def test_train_command_uses_shared_entry():
    argv, env = launch._core.train_command({"_id": "j1", "max_iterations": 10, "seed": 3}, 0, launch.CONFIG)
    assert argv[1].endswith("mjlab_core/train_entry.py") and argv[2] == launch.DEFAULT_TASK
    assert argv[argv.index("--agent.max-iterations") + 1] == "10"
    assert env == {}


def test_reward_design_passthrough_lints():
    assert reward_design.lint(reward_design.PASSTHROUGH_DESIGN_CODE)["ok"]


def test_experiment_design_checks_ranges():
    assert experiment_design.validate({"gamma": 0.98}) == {"gamma": 0.98}
    with pytest.raises(experiment_design.ExperimentDesignError):
        experiment_design.validate({"gamma": 2.0})
