"""Runs ``robot="{{id}}"`` jobs from the shared ``jobs`` queue.

Configured wrapper around ``mjlab_core.worker.MjlabWorker``.
"""
import os
import pathlib
import sys

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))
from mjlab_core import worker as _core  # noqa: E402
from {{id}} import experiment_design, gyms, launch, reward_design  # noqa: E402

ROBOT = "{{id}}"
HERE = pathlib.Path(__file__).resolve().parent
WORKDIR = pathlib.Path(os.environ.get("{{ID}}_RL_DIR", "{{workdir}}"))
SHARED_LOG = pathlib.Path(os.environ.get("{{ID}}_SHARED_LOG", "/shared_tmp/{{id}}_trainer.log"))
DEPLOY_SHAPE = {{deploy_shapes_py}}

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
    run_dirs_field="{{id}}_run_dirs",
    checkpoint_field="{{id}}_checkpoint",
    iteration_field="{{id}}_iteration",
    log_prefix="{{id}}-worker",
    reward_design_module="{{id}}.reward_design",
    register_modules={{register_tuple}},
)


def main():
    _core.MjlabWorker(CONFIG).run_forever()


if __name__ == "__main__":
    main()
