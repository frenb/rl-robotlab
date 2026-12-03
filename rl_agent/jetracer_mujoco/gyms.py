"""Registers JetRacer (MuJoCo)'s mjlab tasks as ``gyms`` documents (``jetracer_mujoco:<task_id>``)."""
import pathlib
import sys

_RL_AGENT = str(pathlib.Path(__file__).resolve().parents[1])
if _RL_AGENT not in sys.path:
    sys.path.insert(0, _RL_AGENT)

from mjlab_core.gyms import TaskGyms  # noqa: E402

TASK_PATTERN = r"-JetRacer$"
TASK_TITLES = {
    "Mjlab-Real2SimFences-Flat-JetRacer": "real2sim2026.11.15-fences-MuJoCo-v13 (JetRacer · flat)",
    "Mjlab-TrackOval-Flat-JetRacer": "JetRacer (MuJoCo) · TrackOval · flat",
    "Mjlab-TrackChicane-Flat-JetRacer": "JetRacer (MuJoCo) · TrackChicane · flat",
}
TASK_DESCRIPTIONS = {
    "Mjlab-Real2SimFences-Flat-JetRacer": (
        "MuJoCo recreation of real2sim2026.11.15-fences-Unity6.6-v13-lockstep-0.4s: "
        "sim2real-JetRacer-v1 3D visual model, 17-deg parallel steering, 29-ray 2D lidar at 137.6 mm, "
        "IMX219 CSI camera pose, and Real2Sim fence-wrapped home mat with inset interior fences."
    ),
}


class _JetRacerGyms(TaskGyms):
    def gym_doc(self, task):
        doc = super().gym_doc(task)
        if doc is None:
            return None
        tid = doc["task_id"]
        if "-Flat-" in tid:
            doc["terrain"] = "flat"
        if tid in TASK_TITLES:
            doc["name"] = TASK_TITLES[tid]
        if tid in TASK_DESCRIPTIONS:
            doc["description"] = TASK_DESCRIPTIONS[tid]
        return doc


GYMS = _JetRacerGyms("jetracer_mujoco", "JetRacer (MuJoCo)", TASK_PATTERN)
