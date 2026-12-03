"""Runs ``robot="jetracer_mujoco"`` jobs from the shared ``jobs`` queue.

Configured wrapper around ``mjlab_core.worker.MjlabWorker``.
"""
import os
import pathlib
import sys

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))
from mjlab_core import worker as _core  # noqa: E402
from jetracer_mujoco import experiment_design, gyms, launch, reward_design  # noqa: E402

ROBOT = "jetracer_mujoco"
HERE = pathlib.Path(__file__).resolve().parent
WORKDIR = pathlib.Path(os.environ.get("JETRACER_MUJOCO_RL_DIR", "/jetracer_mujoco_rl"))
SHARED_LOG = pathlib.Path(os.environ.get("JETRACER_MUJOCO_SHARED_LOG", "/shared_tmp/jetracer_mujoco_trainer.log"))
DEPLOY_SHAPE = {"Mjlab-Real2SimFences-Flat-JetRacer": (34, 2)}

CONFIG = _core.MjlabRobotConfig(
    robot=ROBOT,
    workdir=WORKDIR,
    shared_log=SHARED_LOG,
    launch_cfg=launch.CONFIG,
    evaluate_script=HERE / "evaluate.py",
    render_progress_script=HERE / "render_progress.py",
    list_tasks_script=HERE / "list_tasks.py",
    gym_id_fn=gyms.GYMS.gym_id,
    task_for_job_fn=gyms.GYMS.task_for_job,
    sync_gyms_fn=gyms.GYMS.sync,
    lint_reward_fn=reward_design.lint,
    seed_reward_fn=reward_design.seed,
    validate_experiment_fn=experiment_design.validate,
    effective_job_fn=experiment_design.effective_job,
    check_warm_start_fn=experiment_design.check_warm_start,
    seed_experiment_fn=experiment_design.seed,
    experiment_error_cls=experiment_design.ExperimentDesignError,
    deploy_shapes=DEPLOY_SHAPE,
    run_dirs_field="jetracer_mujoco_run_dirs",
    checkpoint_field="jetracer_mujoco_checkpoint",
    iteration_field="jetracer_mujoco_iteration",
    log_prefix="jetracer_mujoco-worker",
    reward_design_module="jetracer_mujoco.reward_design",
    register_modules=("jetracer.tasks",),
)


def main():
    _core.MjlabWorker(CONFIG).run_forever()


if __name__ == "__main__":
    main()
