"""Stair-climbing gate metrics for Mjlab-Stairs-Flat-Unitree-G1.

Plugged into the shared evaluator as an episode tracker (mjlab_core/evaluate.py
``make_trackers``), so it reads the same 512-env gate rollout, with the same
stage settings, as fall_rate:

- ``stair_treads_mean``: mean over finished episodes of the highest tread the
  robot stood on while standing tall (pelvis at least ``TALL_GAP`` above its
  lower foot). 0..5 on HumanoidBench's pyramids.
- ``stair_climb_rate``: share of finished episodes that reached tread 1 or
  higher while standing tall.

Sitting or kneeling on a tread (the split seen in runs 6b1e53d9 / 6b1e5c52)
scores nothing. Tasks without a stair terrain, and flat lanes
(stair_rise_scale below 0.01), report no stair metrics.
"""
import torch

RISE_M = 0.18          # full-scale riser (tasks/stairs_terrain.py: 2 x HALF_RISE)
LEVELS = 5             # boxes per pyramid
FOOT_OFFSET_M = 0.03   # foot site height above the surface it stands on
TALL_GAP = 0.65        # pelvis above lower foot when standing tall (measured 0.68-0.75)


def tread_levels(low_foot_z, gap, rise, tall_gap=TALL_GAP):
    """Tread each env stands on (0 = floor), or 0 when not standing tall."""
    level = torch.floor((low_foot_z - FOOT_OFFSET_M) / rise + 0.5).clamp(0, LEVELS)
    return torch.where(gap >= tall_gap, level, torch.zeros_like(level))


class StairTracker:
    """Highest standing-tall tread per episode.

    ``read()`` returns ``(low_foot_z, gap)``: the lower foot's height above
    the env's floor and the pelvis height above that foot, each Tensor[num_envs].
    mjlab resets finished envs inside ``env.step``, so on a done step the state
    is the new episode's spawn; it is skipped and the stored best is final.
    """

    def __init__(self, rise, read, num_envs, device="cpu"):
        self.rise = float(rise)
        self.read = read
        self.best = torch.zeros(num_envs, device=device)
        self.finished = []

    def step(self, done):
        low, gap = self.read()
        level = tread_levels(low, gap, self.rise)
        live = ~done
        self.best = torch.where(live, torch.maximum(self.best, level), self.best)
        if bool(done.any()):
            self.finished += self.best[done].detach().cpu().tolist()
            self.best = torch.where(done, torch.zeros_like(self.best), self.best)

    def summary(self):
        if not self.finished:
            return {}
        n = len(self.finished)
        return {
            "stair_treads_mean": sum(self.finished) / n,
            "stair_climb_rate": sum(1 for v in self.finished if v >= 1) / n,
        }


def _rise_scale(raw_env):
    cfg = getattr(raw_env, "cfg", None)
    terrain = getattr(getattr(cfg, "scene", None), "terrain", None)
    generator = getattr(terrain, "terrain_generator", None)
    for sub in (getattr(generator, "sub_terrains", None) or {}).values():
        if hasattr(sub, "rise_scale"):
            return float(sub.rise_scale)
    return None


def stair_tracker(raw_env):
    """Episode-tracker factory for mjlab_core.evaluate; None off the stairs."""
    scale = _rise_scale(raw_env)
    if scale is None or scale < 0.01:
        return None
    robot = raw_env.scene["robot"]
    ids = list(robot.find_sites("left_foot|right_foot")[0])
    origins_z = raw_env.scene.env_origins[:, 2]

    def read():
        feet_z = robot.data.site_pos_w[:, ids, 2]
        low_world = feet_z.min(dim=1).values
        gap = robot.data.root_link_pos_w[:, 2] - low_world
        return low_world - origins_z, gap

    return StairTracker(RISE_M * scale, read, raw_env.num_envs, device=raw_env.device)
