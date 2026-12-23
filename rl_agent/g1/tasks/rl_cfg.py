"""PPO settings for the G1 HumanoidBench stairs task (mjlab G1 velocity values)."""
from mjlab.tasks.velocity.config.g1.rl_cfg import unitree_g1_ppo_runner_cfg


def ppo_runner_cfg():
    cfg = unitree_g1_ppo_runner_cfg()
    cfg.experiment_name = "g1_stairs"
    return cfg
