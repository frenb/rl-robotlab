"""G1 HumanoidBench stairs task constants.

The robot is mjlab's Unitree G1. BALANCE is read by mjlab_core/task_check.py:
held joints cannot keep a biped upright.
"""

TASK_ID = "Mjlab-Stairs-Flat-Unitree-G1"
BALANCE = "dynamic"
WALK_SPEED = 1.0
EPISODE_S = 30.0
